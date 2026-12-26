//! Linux executable tests use isolated per-user state and only owned children.
#![cfg(target_os = "linux")]
mod support;

use gitgui_protocol::{
    SshEnvironmentLocator, SshHostOutcome, SshHostRequest, SshHostResponse,
    SSH_HOST_MAX_FRAME_BYTES,
};
use std::{
    fs,
    io::{self, Read, Write},
    net::TcpStream,
    os::unix::process::ExitStatusExt,
    path::Path,
    process::{ChildStdin, Command, Stdio},
    sync::mpsc,
    time::{Duration, Instant},
};
use support::TestChild;

// Borrow the disposable root so teardown always has access to the journal,
// even if a test unwinds after a detached launch or loses the claim reply.
struct Acquisition<'a> {
    root: &'a Path,
    request: SshHostRequest,
}
impl<'a> Acquisition<'a> {
    fn new(root: &'a Path) -> Self {
        Self {
            root,
            request: SshHostRequest {
                version: 1,
                acquisition_id: uuid::Uuid::new_v4().to_string(),
                locator: SshEnvironmentLocator::Default,
                expected_environment_id: None,
                instance_id: None,
            },
        }
    }

    fn pin(&mut self, ready: &SshHostResponse) {
        self.request.instance_id = ready.instance_id.clone();
        self.request.expected_environment_id = ready.environment_id.clone();
    }

    fn start(&self, operation: &str) -> io::Result<Helper> {
        let mut child = TestChild(
            Command::new(env!("CARGO_BIN_EXE_gitgui-server"))
                .args(["ssh", operation, "--json"])
                .env("XDG_STATE_HOME", self.root)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?,
        );
        let mut input = child.0.stdin.take().unwrap();
        serde_json::to_writer(&mut input, &self.request)?;
        writeln!(input)?;
        input.flush()?;
        let stdout = child.0.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new().spawn(move || {
            let mut bytes = Vec::new();
            let result = stdout
                .take(SSH_HOST_MAX_FRAME_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
                .map(|_| bytes);
            let _ = tx.send(result);
        })?;
        Ok(Helper {
            child,
            input: Some(input),
            output: rx,
        })
    }

    fn run(&self, operation: &str) -> SshHostResponse {
        self.start(operation).unwrap().result().unwrap()
    }
}
impl Drop for Acquisition<'_> {
    fn drop(&mut self) {
        // Both operations are idempotent. Only release the exact instance
        // learned before claim, otherwise cancel by the pre-reserved UUID.
        let operation = if self.request.instance_id.is_some() {
            "release"
        } else {
            "cancel"
        };
        for _ in 0..2 {
            if self
                .start(operation)
                .and_then(Helper::result)
                .is_ok_and(|reply| {
                    matches!(
                        reply.outcome,
                        SshHostOutcome::Stopped
                            | SshHostOutcome::Released
                            | SshHostOutcome::Retained
                            | SshHostOutcome::Cancelled
                    )
                })
            {
                return;
            }
        }
        eprintln!("test acquisition cleanup could not be confirmed");
    }
}

struct Helper {
    child: TestChild,
    input: Option<ChildStdin>,
    output: mpsc::Receiver<io::Result<Vec<u8>>>,
}
impl Helper {
    fn result(mut self) -> io::Result<SshHostResponse> {
        let bytes = self
            .output
            .recv_timeout(Duration::from_secs(20))
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "missing helper output"))??;
        let frame = bytes
            .strip_suffix(b"\n")
            .filter(|line| bytes.len() <= SSH_HOST_MAX_FRAME_BYTES && !line.contains(&b'\n'))
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "expected one bounded helper frame",
                )
            })?;
        self.input.take();
        if !self.child.wait_for_exit()?.success() {
            return Err(io::Error::other("helper exited unsuccessfully"));
        }
        serde_json::from_slice(frame).map_err(Into::into)
    }
}
fn wait_record(root: &Path, condition: impl Fn(&serde_json::Value) -> bool) -> serde_json::Value {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Ok(bytes) = fs::read(root.join("gitgui/.ssh-host/state.json")) {
            if let Ok(value) = serde_json::from_slice(&bytes) {
                if condition(&value) {
                    return value;
                }
            }
        }
        assert!(
            Instant::now() < deadline,
            "bounded runtime record transition"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn lost_result_competing_helpers_claim_release_and_two_environments() {
    let first = tempfile::tempdir().unwrap();
    let second = tempfile::tempdir().unwrap();
    let mut a = Acquisition::new(first.path());
    let mut b = Acquisition::new(first.path());
    let mut c = Acquisition::new(second.path());
    let helper_a = a.start("ensure").unwrap();
    let helper_b = b.start("ensure").unwrap();
    let ready_a = helper_a.result().unwrap();
    let ready_b = helper_b.result().unwrap();
    assert_eq!(ready_a.outcome, SshHostOutcome::Ready);
    assert_eq!(ready_b.outcome, SshHostOutcome::Ready);
    assert_eq!(ready_a.instance_id, ready_b.instance_id);
    assert_eq!(
        ready_a.remote_data_directory.as_deref(),
        first.path().join("gitgui").to_str()
    );
    let ready_c = c.run("ensure");
    assert_eq!(ready_c.outcome, SshHostOutcome::Ready);
    assert_ne!(ready_a.environment_id, ready_c.environment_id);
    for (request, reply) in [(&mut a, &ready_a), (&mut b, &ready_b), (&mut c, &ready_c)] {
        request.pin(reply);
    }
    assert_eq!(b.run("claim").outcome, SshHostOutcome::Claimed);
    assert_eq!(c.run("claim").outcome, SshHostOutcome::Claimed);
    // Treat a's ready output as lost. Cancellation by the pre-reserved ID cannot
    // stop b's independently claimed use or the other environment.
    a.request.instance_id = None;
    assert_eq!(a.run("cancel").outcome, SshHostOutcome::Retained);
    assert_eq!(b.run("probe").outcome, SshHostOutcome::Ready);
    assert_eq!(c.run("probe").outcome, SshHostOutcome::Ready);
    assert_eq!(b.run("release").outcome, SshHostOutcome::Stopped);
    assert_eq!(c.run("probe").outcome, SshHostOutcome::Ready);
    assert_eq!(c.run("release").outcome, SshHostOutcome::Stopped);
}

fn http(port: u16, method: &str, path: &str, body: &str) -> (u16, serde_json::Value) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    write!(stream, "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut bytes = Vec::new();
    stream.take(64 * 1024).read_to_end(&mut bytes).unwrap();
    let text = std::str::from_utf8(&bytes).unwrap();
    let (headers, body) = text.split_once("\r\n\r\n").unwrap();
    let status = headers.split_whitespace().nth(1).unwrap().parse().unwrap();
    (status, serde_json::from_str(body).unwrap())
}

#[test]
fn managed_startup_requires_durable_auth_and_owner_pairing_is_consumed_once() {
    let root = tempfile::tempdir().unwrap();
    let mut acquisition = Acquisition::new(root.path());
    let ready = acquisition.run("ensure");
    assert_eq!(ready.outcome, SshHostOutcome::Ready);
    acquisition.pin(&ready);
    let descriptor = http(
        ready.port.unwrap(),
        "GET",
        "/.well-known/gitgui/environment",
        "",
    );
    assert_eq!(descriptor.0, 200);
    assert_eq!(descriptor.1["auth"]["required"], true);
    let pairing = acquisition.run("pairing");
    assert_eq!(pairing.outcome, SshHostOutcome::Ready);
    let pairing = pairing.pairing.unwrap();
    assert!(pairing.scopes.iter().any(|s| s == "repository:manage"));
    assert!(!pairing.scopes.iter().any(|s| s == "access:write"));
    let body = format!(
        "grant_type=urn:ietf:params:oauth:grant-type:token-exchange&subject_token={}",
        pairing.credential
    );
    let first = http(ready.port.unwrap(), "POST", "/oauth/token", &body);
    assert_eq!(first.0, 200);
    assert!(first.1["access_token"].as_str().is_some());
    assert_eq!(
        http(ready.port.unwrap(), "POST", "/oauth/token", &body).0,
        401
    );
    let metadata = fs::read_to_string(root.path().join("gitgui/.ssh-host/state.json")).unwrap();
    assert!(!metadata.contains(&pairing.credential));
    assert!(!metadata.contains(first.1["access_token"].as_str().unwrap()));
    assert_eq!(acquisition.run("cancel").outcome, SshHostOutcome::Stopped);
}

#[test]
fn killed_setup_helper_leaves_known_acquisition_cleanup() {
    for _ in 0..3 {
        let root = tempfile::tempdir().unwrap();
        let acquisition = Acquisition::new(root.path());
        let mut helper = acquisition.start("ensure").unwrap();
        wait_record(root.path(), |r| r["instance"]["pid"].is_u64());
        // Only kill the exact helper child. A published PID outlives a fast
        // helper, so retry the entire isolated case if it exited normally.
        if helper.child.0.try_wait().unwrap().is_none() {
            helper.child.0.kill().unwrap();
        }
        let status = helper.child.wait_for_exit().unwrap();
        let result = acquisition.run("cancel");
        assert!(matches!(
            result.outcome,
            SshHostOutcome::Stopped | SshHostOutcome::Cancelled
        ));
        wait_record(root.path(), |r| r["instance"]["phase"] == "stopped");
        assert_eq!(acquisition.run("ensure").outcome, SshHostOutcome::Cancelled);
        if status.signal() == Some(libc::SIGKILL) {
            return;
        }
        assert!(status.success(), "unexpected helper status {status}");
    }
    panic!("setup helper exited normally on every attempt");
}

#[test]
fn eof_cancels_the_setup_acquisition() {
    let root = tempfile::tempdir().unwrap();
    let acquisition = Acquisition::new(root.path());
    let mut helper = acquisition.start("ensure").unwrap();
    helper.input.take();
    let reply = helper.result().unwrap();
    assert!(matches!(
        reply.outcome,
        SshHostOutcome::Stopped | SshHostOutcome::Cancelled
    ));
    assert_eq!(acquisition.run("ensure").outcome, SshHostOutcome::Cancelled);
}

#[test]
fn dropping_acquisitions_cancels_pending_and_releases_only_their_own_claims() {
    let root = tempfile::tempdir().unwrap();
    let mut claimed = Acquisition::new(root.path());
    let ready = claimed.run("ensure");
    assert_eq!(ready.outcome, SshHostOutcome::Ready);
    claimed.pin(&ready);
    assert_eq!(claimed.run("claim").outcome, SshHostOutcome::Claimed);
    let pending = Acquisition::new(root.path());
    assert_eq!(pending.run("ensure").outcome, SshHostOutcome::Ready);
    drop(pending);
    assert_eq!(claimed.run("probe").outcome, SshHostOutcome::Ready);
    drop(claimed);
    wait_record(root.path(), |r| r["instance"]["phase"] == "stopped");
}

#[test]
fn deep_existing_absolute_locator_uses_bounded_private_socket() {
    let root = tempfile::tempdir().unwrap();
    let deep = root
        .path()
        .join("long-home-path".repeat(10))
        .join("legacy-locator".repeat(8));
    fs::create_dir_all(&deep).unwrap();
    let first = Acquisition::new(&deep);
    let ready = first.run("ensure");
    assert_eq!(ready.outcome, SshHostOutcome::Ready);
    let data_dir = ready.remote_data_directory.clone().unwrap();
    assert!(data_dir.len() > 108);
    assert_eq!(
        Path::new(&data_dir),
        fs::canonicalize(deep.join("gitgui")).unwrap()
    );
    let mut attached = Acquisition::new(&deep);
    attached.request.locator = SshEnvironmentLocator::Directory {
        path: data_dir.clone(),
        environment_id: ready.environment_id.clone().unwrap(),
    };
    attached.request.expected_environment_id = ready.environment_id.clone();
    let reused = attached.run("ensure");
    assert_eq!(reused.outcome, SshHostOutcome::Ready);
    assert_eq!(
        reused.remote_data_directory.as_deref(),
        Some(data_dir.as_str())
    );
    assert_eq!(reused.instance_id, ready.instance_id);
    // Probe succeeds through the exact-instance owner socket despite the data
    // directory being much longer than Linux sockaddr_un.sun_path permits.
    attached.request.instance_id = ready.instance_id;
    assert_eq!(attached.run("probe").outcome, SshHostOutcome::Ready);
    assert_eq!(attached.run("cancel").outcome, SshHostOutcome::Retained);
    assert_eq!(first.run("cancel").outcome, SshHostOutcome::Stopped);
}
