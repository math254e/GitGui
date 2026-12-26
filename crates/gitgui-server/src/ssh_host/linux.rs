//! Linux adaptation of T3 Code 70cd258d's SSH lifecycle. Rust serializes
//! ownership and checks the live listener for the v1 IPv4 loopback forward.
use super::*;
use crate::auth::{read_existing_identity as identity, unix_millis};
use crate::{ServerConfig, ServerState, local_control::WorkGate};
use fs2::FileExt;
use gitgui_protocol::{SshEnvironmentLocator, SshHostOwnership};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{BufReader, Read},
    net::{IpAddr, Ipv4Addr, SocketAddr},
    os::unix::{
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
        net::UnixStream,
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
    time::{Duration, SystemTime},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixListener,
};

const START_MS: u64 = 60_000;
// A permitted 3-minute SSH pairing prompt plus HTTP/RPC/save/claim must fit.
const UNCLAIMED_MS: u64 = 300_000;
const MAX_RECORD_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ACQUISITIONS: usize = 4096;
const DRAIN_BUDGET: Duration = Duration::from_secs(10);

fn now() -> u64 {
    unix_millis(SystemTime::now())
}
fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}
fn uid() -> u32 {
    unsafe { libc::geteuid() }
}

fn private_directory(path: &Path) -> io::Result<()> {
    match fs::DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() || meta.uid() != uid() || meta.mode() & 0o077 != 0 {
        return Err(invalid(
            "host runtime directory must be private and owned by this user",
        ));
    }
    Ok(())
}

fn private_file(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.uid() != uid() || meta.mode() & 0o077 != 0 {
        return Err(invalid("unsafe host runtime file"));
    }
    Ok(file)
}

#[derive(Clone)]
struct Store {
    data_dir: PathBuf,
    root: PathBuf,
}
impl Store {
    fn open(data_dir: &Path) -> io::Result<Self> {
        fs::create_dir_all(data_dir)?;
        let data_dir = fs::canonicalize(data_dir)?;
        if data_dir.to_str().is_none() {
            return Err(invalid("environment path is not UTF-8"));
        }
        let root = data_dir.join(".ssh-host");
        private_directory(&root)?;
        Ok(Self { data_dir, root })
    }
    // No readiness, prompts, socket I/O or draining inside a transaction.
    fn transaction<T>(&self, f: impl FnOnce(&mut Record) -> io::Result<T>) -> io::Result<T> {
        let lock = private_file(&self.root.join("state.lock"))?;
        lock.lock_exclusive()?;
        let path = self.root.join("state.json");
        let mut record = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&path)
        {
            Ok(file) => {
                if file.metadata()?.len() > MAX_RECORD_BYTES {
                    return Err(invalid("oversized host record"));
                }
                let reader = BufReader::new(file.take(MAX_RECORD_BYTES));
                let record: Record = serde_json::from_reader(reader).map_err(|error| {
                    if error.is_eof() {
                        invalid("truncated host record")
                    } else {
                        error.into()
                    }
                })?;
                record.validate(&self.data_dir)?;
                record
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Record::new(&self.data_dir),
            Err(e) => return Err(e),
        };
        // A probe or idle tick can still expire another lease. Compare the
        // entire record under the lock, independently of the caller's result.
        let previous = record.clone();
        let result = f(&mut record)?;
        if record == previous {
            return Ok(result);
        }
        let next = self.root.join(format!("next-{}", uuid::Uuid::new_v4()));
        let write = (|| {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&next)?;
            serde_json::to_writer(&mut file, &record)?;
            file.sync_all()?;
            fs::rename(&next, path)?;
            File::open(&self.root)?.sync_all()
        })();
        if write.is_err() {
            let _ = fs::remove_file(&next);
        }
        write?;
        Ok(result)
    }
    // Both process admission and liveness probes take this lock under state.lock.
    fn process_lock(&self) -> io::Result<File> {
        let file = private_file(&self.root.join("process.lock"))?;
        file.try_lock_exclusive()?;
        Ok(file)
    }
    fn running(&self) -> io::Result<bool> {
        match self.process_lock() {
            Ok(file) => {
                FileExt::unlock(&file)?;
                Ok(false)
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => Ok(true),
            Err(e) => Err(e),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum LeaseState {
    Pending,
    Claimed,
    Cancelled,
    Released,
    Expired,
}
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Lease {
    instance: Option<String>,
    state: LeaseState,
    deadline: u64,
}
#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Phase {
    Starting,
    Ready,
    CleanupPending,
    Stopping,
    Stopped,
}
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Instance {
    id: String,
    environment_id: Option<String>,
    port: Option<u16>,
    ownership: SshHostOwnership,
    phase: Phase,
    startup_deadline: u64,
    // Diagnostic only. Socket challenge + held process lock are ownership proof.
    pid: Option<u32>,
}
impl Instance {
    fn starting(data_dir: &Path, ownership: SshHostOwnership) -> io::Result<Self> {
        Ok(Self {
            id: uuid::Uuid::new_v4().to_string(),
            environment_id: identity(data_dir)?,
            port: None,
            ownership,
            phase: Phase::Starting,
            startup_deadline: now() + START_MS,
            pid: None,
        })
    }
}
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Record {
    version: u32,
    data_dir: PathBuf,
    instance: Option<Instance>,
    leases: BTreeMap<String, Lease>,
}
impl Record {
    fn new(data_dir: &Path) -> Self {
        Self {
            version: 1,
            data_dir: data_dir.into(),
            instance: None,
            leases: BTreeMap::new(),
        }
    }
    fn validate(&self, data_dir: &Path) -> io::Result<()> {
        if self.version != 1
            || self.data_dir != data_dir
            || self.leases.len() > MAX_ACQUISITIONS
            || self.leases.keys().any(|id| !super::valid_ownership_id(id))
            || self.leases.values().any(|lease| {
                lease
                    .instance
                    .as_ref()
                    .is_some_and(|id| !super::valid_ownership_id(id))
            })
            || self.instance.as_ref().is_some_and(|i| {
                !super::valid_ownership_id(&i.id)
                    || i.environment_id
                        .as_ref()
                        .is_some_and(|id| !crate::is_valid_environment_id(id))
                    || i.port == Some(0)
            })
        {
            return Err(invalid("invalid or incompatible host record"));
        }
        Ok(())
    }
    fn expire(&mut self, time: u64) {
        for lease in self.leases.values_mut() {
            if lease.state == LeaseState::Pending && lease.deadline <= time {
                lease.state = LeaseState::Expired;
            }
        }
    }
    fn terminal_lease(&self, id: &str) -> bool {
        self.leases
            .get(id)
            .is_some_and(|lease| !matches!(lease.state, LeaseState::Pending | LeaseState::Claimed))
    }
    fn used(&self, instance: &str) -> bool {
        self.leases.values().any(|lease| {
            lease.instance.as_deref() == Some(instance)
                && matches!(lease.state, LeaseState::Pending | LeaseState::Claimed)
        })
    }
    fn room(&self, id: &str) -> io::Result<()> {
        if !self.leases.contains_key(id) && self.leases.len() >= MAX_ACQUISITIONS {
            return Err(invalid("acquisition journal is full"));
        }
        Ok(())
    }
}

fn locate(request: &SshHostRequest) -> Result<Store, SshHostOutcome> {
    let expected = request.expected_environment_id.as_deref();
    let (path, pin) = match &request.locator {
        SshEnvironmentLocator::Default => (
            crate::default_server_data_dir().ok_or(SshHostOutcome::InvalidRequest)?,
            None,
        ),
        SshEnvironmentLocator::Directory {
            path,
            environment_id,
        } => {
            let path = PathBuf::from(path);
            if !path.is_absolute()
                || !path.is_dir()
                || !crate::is_valid_environment_id(environment_id)
            {
                return Err(SshHostOutcome::InvalidRequest);
            }
            (path, Some(environment_id.as_str()))
        }
        SshEnvironmentLocator::Legacy {
            state_key,
            environment_id,
        } => {
            let home = std::env::var_os("HOME")
                .map(PathBuf::from)
                .ok_or(SshHostOutcome::InvalidRequest)?;
            let default = crate::default_server_data_dir().ok_or(SshHostOutcome::InvalidRequest)?;
            let path = legacy_directory(&home, &default, state_key, environment_id, expected)?;
            (path, Some(environment_id.as_str()))
        }
    };
    let existing = identity(&path).map_err(|_| SshHostOutcome::Ambiguous)?;
    if pin.is_some_and(|id| existing.as_deref() != Some(id))
        || expected.is_some_and(|id| existing.as_deref() != Some(id))
    {
        return Err(SshHostOutcome::IdentityMismatch);
    }
    Store::open(&path).map_err(|_| SshHostOutcome::Ambiguous)
}

fn legacy_directory(
    home: &Path,
    default: &Path,
    key: &str,
    expected: &str,
    request_expected: Option<&str>,
) -> Result<PathBuf, SshHostOutcome> {
    if key.is_empty()
        || key.len() > 48
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        || !crate::is_valid_environment_id(expected)
    {
        return Err(SshHostOutcome::InvalidRequest);
    }
    if request_expected.is_some_and(|id| id != expected) {
        return Err(SshHostOutcome::IdentityMismatch);
    }
    let path = home.join(".gitgui/environments").join(key);
    let default_id = identity(default).map_err(|_| SshHostOutcome::Ambiguous)?;
    match fs::symlink_metadata(&path) {
        Ok(_) => {
            if identity(&path)
                .map_err(|_| SshHostOutcome::Ambiguous)?
                .as_deref()
                != Some(expected)
            {
                return Err(SshHostOutcome::IdentityMismatch);
            }
            if default_id.as_deref() == Some(expected)
                && fs::canonicalize(&path).ok() != fs::canonicalize(default).ok()
            {
                return Err(SshHostOutcome::Ambiguous);
            }
            Ok(path)
        }
        Err(e)
            if e.kind() == io::ErrorKind::NotFound && default_id.as_deref() == Some(expected) =>
        {
            Ok(default.into())
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Err(SshHostOutcome::IdentityMismatch),
        Err(_) => Err(SshHostOutcome::Ambiguous),
    }
}

fn snapshot(request: &SshHostRequest, outcome: SshHostOutcome, record: &Record) -> SshHostResponse {
    let mut reply = response(&request.acquisition_id, outcome);
    reply.remote_data_directory = record.data_dir.to_str().map(str::to_string);
    if let Some(i) = &record.instance {
        reply.instance_id = Some(i.id.clone());
        reply.environment_id = i.environment_id.clone();
        reply.port = i.port;
        reply.ownership = Some(i.ownership);
        reply.expires_at_unix_ms = record
            .leases
            .get(&request.acquisition_id)
            .filter(|lease| lease.state == LeaseState::Pending)
            .map(|lease| lease.deadline);
    }
    reply
}

fn reserve(
    store: &Store,
    request: &SshHostRequest,
    spawn: impl FnOnce(&str) -> io::Result<()>,
) -> io::Result<SshHostResponse> {
    store
        .transaction(|record| {
            record.expire(now());
            record.room(&request.acquisition_id)?;
            if let Some(lease) = record.leases.get(&request.acquisition_id) {
                if !matches!(lease.state, LeaseState::Pending | LeaseState::Claimed)
                    || record.instance.as_ref().map(|i| &i.id) != lease.instance.as_ref()
                    || record
                        .instance
                        .as_ref()
                        .is_some_and(|i| matches!(i.phase, Phase::Stopped | Phase::Stopping))
                {
                    return Ok((
                        snapshot(request, SshHostOutcome::Cancelled, record),
                        false,
                        String::new(),
                    ));
                }
            }
            if record.instance.is_none() && store.running()? {
                return Err(invalid("unverifiable running instance"));
            }
            if record.instance.is_none() && identity(&store.data_dir)?.is_some() {
                // A pre-helper server cannot prove its process lock/ownership.
                // Require an explicit foreground restart with the new binary rather
                // than risk opening the same legacy catalog in two processes.
                return Ok((
                    snapshot(request, SshHostOutcome::Ambiguous, record),
                    false,
                    String::new(),
                ));
            }
            let replace = match &record.instance {
                None => true,
                Some(i) if i.phase == Phase::Starting && i.startup_deadline > now() => false,
                Some(_) => !store.running()?,
            };
            if replace {
                // The reservation is committed BEFORE spawning (below). A child must
                // re-check it under this same lock before doing any server startup.
                record.instance = Some(Instance::starting(
                    &store.data_dir,
                    SshHostOwnership::Managed,
                )?);
            }
            let instance = record
                .instance
                .as_ref()
                .ok_or_else(|| invalid("missing instance"))?;
            if matches!(
                instance.phase,
                Phase::Stopping | Phase::Stopped | Phase::CleanupPending
            ) {
                return Ok((
                    snapshot(request, SshHostOutcome::CleanupPending, record),
                    false,
                    String::new(),
                ));
            }
            let instance_id = instance.id.clone();
            let deadline = now()
                + if instance.phase == Phase::Ready {
                    UNCLAIMED_MS
                } else {
                    START_MS
                };
            record
                .leases
                .entry(request.acquisition_id.clone())
                .or_insert(Lease {
                    instance: Some(instance_id.clone()),
                    state: LeaseState::Pending,
                    deadline,
                });
            let result = snapshot(request, SshHostOutcome::Ready, record);
            Ok((result, replace, instance_id))
        })
        .and_then(|(reply, launch, instance)| {
            if launch {
                // Re-check cancellation at the spawn decision. Spawn is a short OS
                // operation inside the transaction, never a readiness wait.
                store.transaction(|record| {
                    record.expire(now());
                    if record
                        .instance
                        .as_ref()
                        .is_some_and(|i| i.id == instance && i.phase == Phase::Starting)
                        && record.used(&instance)
                    {
                        spawn(&instance)?;
                    }
                    Ok(())
                })?;
            }
            Ok(reply)
        })
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Child {
    data_dir: PathBuf,
    instance: String,
}

fn detach(store: &Store, instance: &str) -> io::Result<()> {
    let mut command = Command::new(std::env::current_exe()?);
    command
        .arg("ssh-serve")
        .env_remove(crate::BOOTSTRAP_STDIN_ENV)
        .env_remove(crate::local_control::DESKTOP_CONTROL_ENV)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // setsid is async-signal-safe; no allocation or inherited SSH terminal remains.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() < 0 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut child = command.spawn()?;
    let mut pipe = child
        .stdin
        .take()
        .ok_or_else(|| invalid("missing child input"))?;
    serde_json::to_writer(
        &mut pipe,
        &Child {
            data_dir: store.data_dir.clone(),
            instance: instance.to_owned(),
        },
    )?;
    writeln!(pipe)?;
    // Do not kill/reap by PID. The detached process owns the lock and expiry.
    Ok(())
}

pub(super) async fn command(operation: &str, request: &SshHostRequest) -> SshHostResponse {
    let store = match locate(request) {
        Ok(s) => s,
        Err(outcome) => return response(&request.acquisition_id, outcome),
    };
    let result = match operation {
        "ensure" => {
            let (eof_tx, eof_rx) = tokio::sync::oneshot::channel();
            std::thread::spawn(move || {
                let mut byte = [0u8];
                // EOF or trailing input before result ends the setup lease.
                let _ = io::stdin().lock().read(&mut byte);
                let _ = eof_tx.send(());
            });
            tokio::select! {
                result = ensure(&store, request) => result,
                _ = eof_rx => cancel(&store, request, false).await,
            }
        }
        "claim" => claim(&store, request),
        "pairing" => owner_pairing(&store, request).await,
        "cancel" | "release" => cancel(&store, request, operation == "release").await,
        "probe" => probe(&store, request).await,
        _ => return response(&request.acquisition_id, SshHostOutcome::InvalidRequest),
    };
    result.unwrap_or_else(|error| {
        let outcome = match error.kind() {
            io::ErrorKind::InvalidData | io::ErrorKind::PermissionDenied => {
                SshHostOutcome::Ambiguous
            }
            _ => SshHostOutcome::Failed,
        };
        let mut reply = response(&request.acquisition_id, outcome);
        reply.message = Some("Host lifecycle state could not be safely resolved".into());
        reply
    })
}

async fn owner_pairing(store: &Store, request: &SshHostRequest) -> io::Result<SshHostResponse> {
    if request.expected_environment_id.is_none() || request.instance_id.is_none() {
        return Ok(response(
            &request.acquisition_id,
            SshHostOutcome::InvalidRequest,
        ));
    }
    let mut reply = probe(store, request).await?;
    if reply.outcome != SshHostOutcome::Ready {
        return Ok(reply);
    }
    if !store.data_dir.join("auth.sqlite3").is_file() {
        // Helper-less external servers cannot consume cross-process grants.
        reply.outcome = SshHostOutcome::Unsupported;
        return Ok(reply);
    }
    match crate::auth::AuthStore::issue_owner_pairing(
        &store.data_dir,
        request.expected_environment_id.as_deref().unwrap(),
    )
    .await
    {
        Ok(pairing) => reply.pairing = Some(pairing),
        Err(crate::auth::AuthError::IdentityMismatch) => {
            reply.outcome = SshHostOutcome::IdentityMismatch
        }
        Err(_) => reply.outcome = SshHostOutcome::Failed,
    }
    Ok(reply)
}

async fn ensure(store: &Store, request: &SshHostRequest) -> io::Result<SshHostResponse> {
    let first = reserve(store, request, |id| detach(store, id))?;
    if first.outcome != SshHostOutcome::Ready {
        return Ok(first);
    }
    let deadline = tokio::time::Instant::now() + Duration::from_millis(START_MS);
    loop {
        let reply = probe(store, request).await?;
        if reply.outcome != SshHostOutcome::NotRunning {
            return Ok(reply);
        }
        if tokio::time::Instant::now() >= deadline {
            return cancel(store, request, false).await;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn claim(store: &Store, request: &SshHostRequest) -> io::Result<SshHostResponse> {
    if request.instance_id.is_none() || request.expected_environment_id.is_none() {
        return Ok(response(
            &request.acquisition_id,
            SshHostOutcome::InvalidRequest,
        ));
    }
    store.transaction(|record| {
        record.expire(now());
        let Some(instance) = &record.instance else {
            return Ok(response(
                &request.acquisition_id,
                SshHostOutcome::NotRunning,
            ));
        };
        if request.instance_id.as_ref() != Some(&instance.id) {
            return Ok(snapshot(request, SshHostOutcome::Cancelled, record));
        }
        if request.expected_environment_id != instance.environment_id {
            return Ok(snapshot(request, SshHostOutcome::IdentityMismatch, record));
        }
        let Some(lease) = record.leases.get_mut(&request.acquisition_id) else {
            return Ok(snapshot(request, SshHostOutcome::Cancelled, record));
        };
        if !matches!(lease.state, LeaseState::Pending | LeaseState::Claimed)
            || lease.instance.as_ref() != request.instance_id.as_ref()
        {
            return Ok(snapshot(request, SshHostOutcome::Cancelled, record));
        }
        if instance.phase != Phase::Ready || !store.running()? {
            return Ok(snapshot(request, SshHostOutcome::CleanupPending, record));
        }
        if instance.port.is_none() {
            return Ok(snapshot(request, SshHostOutcome::Unsupported, record));
        }
        lease.state = LeaseState::Claimed;
        Ok(snapshot(request, SshHostOutcome::Claimed, record))
    })
}

async fn cancel(
    store: &Store,
    request: &SshHostRequest,
    release: bool,
) -> io::Result<SshHostResponse> {
    if release && request.instance_id.is_none() {
        return Ok(response(
            &request.acquisition_id,
            SshHostOutcome::InvalidRequest,
        ));
    }
    let reply = store.transaction(|record| {
        record.expire(now());
        record.room(&request.acquisition_id)?;
        if let Some(lease) = record.leases.get(&request.acquisition_id) {
            if release && lease.instance != request.instance_id {
                return Ok(snapshot(request, SshHostOutcome::Cancelled, record));
            }
            if !release && lease.state == LeaseState::Claimed {
                return Ok(snapshot(request, SshHostOutcome::Retained, record));
            }
        }
        // Unknown-result cancellation is durable even if reserve has not run.
        let instance = record
            .leases
            .get(&request.acquisition_id)
            .and_then(|l| l.instance.clone());
        record.leases.insert(
            request.acquisition_id.clone(),
            Lease {
                instance,
                state: if release {
                    LeaseState::Released
                } else {
                    LeaseState::Cancelled
                },
                deadline: 0,
            },
        );
        let Some(i) = &record.instance else {
            return Ok(snapshot(request, SshHostOutcome::Cancelled, record));
        };
        if record
            .leases
            .get(&request.acquisition_id)
            .and_then(|l| l.instance.as_deref())
            != Some(i.id.as_str())
        {
            return Ok(snapshot(
                request,
                if release {
                    SshHostOutcome::Released
                } else {
                    SshHostOutcome::Cancelled
                },
                record,
            ));
        }
        if record.used(&i.id) || i.ownership == SshHostOwnership::External {
            return Ok(snapshot(request, SshHostOutcome::Retained, record));
        }
        if !store.running()? {
            // Invalidate BEFORE a delayed child can acquire its process lock.
            record.instance.as_mut().unwrap().phase = Phase::Stopped;
            return Ok(snapshot(request, SshHostOutcome::Stopped, record));
        }
        record.instance.as_mut().unwrap().phase = Phase::CleanupPending;
        Ok(snapshot(request, SshHostOutcome::CleanupPending, record))
    })?;
    if reply.outcome != SshHostOutcome::CleanupPending {
        return Ok(reply);
    }
    let Some(instance) = reply.instance_id.as_deref() else {
        return Ok(reply);
    };
    let result = control(instance, ControlOp::Reconcile).await;
    if result
        .as_ref()
        .is_ok_and(|r| r.outcome == SshHostOutcome::Retained)
    {
        return Ok(SshHostResponse {
            outcome: SshHostOutcome::Retained,
            ..reply
        });
    }
    // Acknowledging shutdown is not proof of observed exit. The held process
    // lock must be released before reporting stopped.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        let stopped = store.transaction(|record| {
            if store.running()? {
                return Ok(false);
            }
            if let Some(current) = record.instance.as_mut().filter(|i| i.id == instance) {
                // A child can exit before constructing HostGuard. Commit
                // the observed exit here, without changing a newer instance.
                current.phase = Phase::Stopped;
            }
            Ok(true)
        })?;
        if stopped {
            return Ok(SshHostResponse {
                outcome: SshHostOutcome::Stopped,
                ..reply
            });
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    Ok(reply)
}

async fn probe(store: &Store, request: &SshHostRequest) -> io::Result<SshHostResponse> {
    let reply = store.transaction(|record| {
        record.expire(now());
        if record.terminal_lease(&request.acquisition_id) {
            return Ok(snapshot(request, SshHostOutcome::Cancelled, record));
        }
        let outcome = match &record.instance {
            Some(i) if request.instance_id.as_ref().is_some_and(|id| id != &i.id) => {
                SshHostOutcome::Cancelled
            }
            Some(i)
                if request.expected_environment_id.as_ref().is_some_and(|id| {
                    i.environment_id.as_ref().is_some_and(|actual| actual != id)
                }) =>
            {
                SshHostOutcome::IdentityMismatch
            }
            Some(i) if i.phase == Phase::Ready && store.running()? => SshHostOutcome::Ready,
            Some(i) if i.phase == Phase::CleanupPending || i.phase == Phase::Stopping => {
                SshHostOutcome::CleanupPending
            }
            _ => SshHostOutcome::NotRunning,
        };
        Ok(snapshot(request, outcome, record))
    })?;
    if reply.outcome == SshHostOutcome::Ready {
        let Some(id) = reply.instance_id.as_deref() else {
            return Err(invalid("missing instance"));
        };
        match control(id, ControlOp::Probe).await {
            Ok(control)
                if matches!(
                    control.outcome,
                    SshHostOutcome::Ready | SshHostOutcome::Unsupported
                ) && control.instance_id.as_ref() == reply.instance_id.as_ref()
                    && control.environment_id == reply.environment_id
                    && control.port == reply.port
                    && control.ownership == reply.ownership =>
            {
                // Linearize success after the socket roundtrip, against cancel.
                return store.transaction(|record| {
                    record.expire(now());
                    if record.terminal_lease(&request.acquisition_id) {
                        return Ok(snapshot(request, SshHostOutcome::Cancelled, record));
                    }
                    if record.instance.as_ref().is_none_or(|i| {
                        Some(&i.id) != control.instance_id.as_ref()
                            || i.phase != Phase::Ready
                            || i.environment_id != control.environment_id
                            || i.port != control.port
                            || Some(i.ownership) != control.ownership
                    }) {
                        return Ok(snapshot(request, SshHostOutcome::CleanupPending, record));
                    }
                    Ok(snapshot(request, control.outcome, record))
                });
            }
            _ => {
                return Ok(SshHostResponse {
                    outcome: SshHostOutcome::CleanupPending,
                    ..reply
                });
            }
        }
    }
    Ok(reply)
}

fn socket_path(instance: &str) -> io::Result<PathBuf> {
    if !super::valid_ownership_id(instance) {
        return Err(invalid("invalid instance"));
    }
    // Bounded path length, independent of long repository/legacy data paths.
    let root = PathBuf::from("/tmp").join(format!("gitgui-owner-{}", uid()));
    private_directory(&root)?;
    Ok(root.join(format!("{instance}.sock")))
}
#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum ControlOp {
    Probe,
    Reconcile,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Control {
    version: u32,
    instance: String,
    operation: ControlOp,
}

async fn control(instance: &str, operation: ControlOp) -> io::Result<SshHostResponse> {
    let instance = instance.to_string();
    tokio::task::spawn_blocking(move || {
        let mut stream = UnixStream::connect(socket_path(&instance)?)?;
        stream.set_read_timeout(Some(DRAIN_BUDGET + Duration::from_secs(1)))?;
        stream.set_write_timeout(Some(Duration::from_secs(1)))?;
        serde_json::to_writer(
            &mut stream,
            &Control {
                version: 1,
                instance,
                operation,
            },
        )?;
        writeln!(stream)?;
        let line =
            crate::local_control::read_line(&mut BufReader::new(stream), SSH_HOST_MAX_FRAME_BYTES)?
                .ok_or_else(|| invalid("empty owner response"))?;
        serde_json::from_slice(&line).map_err(Into::into)
    })
    .await
    .map_err(|_| invalid("owner request worker failed"))?
}

// The v1 tunnel always connects to 127.0.0.1. A foreground server may
// legitimately listen elsewhere, but cannot offer that port for forwarding.
fn forward_port(state: &ServerState) -> io::Result<Option<u16>> {
    let address: SocketAddr = state
        .info
        .bind_address
        .parse()
        .map_err(|_| invalid("invalid bound address"))?;
    Ok(match address.ip().to_canonical() {
        IpAddr::V4(Ipv4Addr::LOCALHOST | Ipv4Addr::UNSPECIFIED) => Some(address.port()),
        _ => None,
    })
}

pub(crate) struct HostGuard {
    store: Store,
    instance: String,
    managed: bool,
    _process_lock: File,
    listener: UnixListener,
    socket: PathBuf,
}
impl HostGuard {
    fn validate_live(
        &self,
        state: &ServerState,
        record: &Record,
    ) -> io::Result<(Option<u16>, SshHostOwnership)> {
        let instance = record
            .instance
            .as_ref()
            .ok_or_else(|| invalid("missing live instance"))?;
        let port = forward_port(state)?;
        let ownership = if self.managed {
            SshHostOwnership::Managed
        } else {
            SshHostOwnership::External
        };
        if instance.id != self.instance
            || instance.environment_id.as_deref() != Some(state.info.environment_id.as_str())
            || instance.port != port
            || instance.ownership != ownership
        {
            return Err(invalid("journal disagrees with live process"));
        }
        Ok((port, ownership))
    }
    pub(crate) fn begin(
        config: &ServerConfig,
        managed_instance: Option<&str>,
    ) -> io::Result<Option<Self>> {
        let Some(path) = &config.data_dir else {
            return Ok(None);
        };
        let store = Store::open(path)?;
        let (instance, process_lock) = store.transaction(|record| {
            // A probe may briefly own process.lock. Serialize with it, but
            // still fail immediately if another server holds the lock.
            let process_lock = store.process_lock()?;
            record.expire(now());
            if let Some(id) = managed_instance {
                let instance = record
                    .instance
                    .as_ref()
                    .ok_or_else(|| invalid("missing launch reservation"))?;
                if instance.id != id
                    || instance.ownership != SshHostOwnership::Managed
                    || instance.phase != Phase::Starting
                    || !record.used(id)
                {
                    return Err(invalid("launch reservation was cancelled or replaced"));
                }
            } else {
                if record
                    .instance
                    .as_ref()
                    .is_some_and(|i| i.phase == Phase::Starting && i.startup_deadline > now())
                {
                    return Err(invalid("another launch is reserved"));
                }
                record.instance = Some(Instance::starting(
                    &store.data_dir,
                    SshHostOwnership::External,
                )?);
            }
            let instance = record.instance.as_mut().unwrap();
            instance.pid = Some(std::process::id());
            Ok((instance.id.clone(), process_lock))
        })?;
        let socket = socket_path(&instance)?;
        // Never unlink a socket on failed bind. An existing endpoint is not ours.
        let listener = UnixListener::bind(&socket)?;
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o600))?;
        Ok(Some(Self {
            store,
            instance,
            managed: managed_instance.is_some(),
            _process_lock: process_lock,
            listener,
            socket,
        }))
    }
    pub(crate) fn ready(&self, state: &ServerState) -> io::Result<()> {
        self.store.transaction(|record| {
            record.expire(now());
            let instance = record
                .instance
                .as_ref()
                .ok_or_else(|| invalid("missing instance"))?;
            if instance.id != self.instance
                || instance.phase != Phase::Starting
                || (instance.ownership == SshHostOwnership::Managed) != self.managed
                || (instance.ownership == SshHostOwnership::Managed && !record.used(&self.instance))
            {
                return Err(invalid("instance cancelled during startup"));
            }
            let instance = record.instance.as_mut().unwrap();
            instance.environment_id = Some(state.info.environment_id.clone());
            instance.port = forward_port(state)?;
            instance.phase = Phase::Ready;
            for lease in record.leases.values_mut() {
                if lease.instance.as_deref() == Some(&self.instance)
                    && lease.state == LeaseState::Pending
                {
                    lease.deadline = now() + UNCLAIMED_MS;
                }
            }
            Ok(())
        })
    }
    async fn reconcile(&self, state: &ServerState) -> io::Result<bool> {
        // On-disk metadata cannot silently adopt a foreground/external process.
        // Ownership is fixed when this exact process accepts its reservation.
        if !self.managed {
            return Ok(false);
        }
        let advance_if_unused = |phase| {
            self.store.transaction(|record| {
                self.validate_live(state, record)?;
                record.expire(now());
                if record.used(&self.instance) {
                    return Ok(false);
                }
                record.instance.as_mut().unwrap().phase = phase;
                Ok(true)
            })
        };
        if !advance_if_unused(Phase::CleanupPending)? {
            return Ok(false);
        }
        if !cooperative_drain(&state.work, &state.sockets, DRAIN_BUDGET).await {
            return Ok(false);
        }
        // Claim/ensure cannot race a successful drain: cleanup-pending blocks
        // acquisition, and this last transaction checks every surviving handle.
        let stopped = advance_if_unused(Phase::Stopping);
        if !matches!(stopped, Ok(true)) {
            state.work.resume();
            state.sockets.resume();
        }
        stopped
    }
    pub(crate) async fn run(&self, state: &ServerState) {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        loop {
            tokio::select! {
                _ = interval.tick() => {
                    if self.reconcile(state).await.unwrap_or(false) { return; }
                },
                accepted = self.listener.accept() => {
                    let Ok((mut stream, _)) = accepted else { continue; };
                    if stream.peer_cred().map(|c| c.uid()).ok() != Some(uid()) { continue; }
                    let frame = tokio::time::timeout(Duration::from_secs(1), async {
                        let mut bytes = Vec::new();
                        loop {
                            let byte = stream.read_u8().await?;
                            bytes.push(byte);
                            if bytes.len() > SSH_HOST_MAX_FRAME_BYTES { return Err(invalid("oversized owner frame")); }
                            if byte == b'\n' { return Ok(bytes); }
                        }
                    }).await;
                    let Ok(Ok(bytes)) = frame else { continue; };
                    let Ok(input) = serde_json::from_slice::<Control>(&bytes) else { continue; };
                    if input.version != 1 || input.instance != self.instance { continue; }
                    let stop = matches!(input.operation, ControlOp::Reconcile) && self.reconcile(state).await.unwrap_or(false);
                    if let Ok(reply) = self.store.transaction(|record| {
                        let (port, ownership) = self.validate_live(state, record)?;
                        let outcome = match input.operation {
                            ControlOp::Probe if port.is_none() => SshHostOutcome::Unsupported,
                            ControlOp::Probe => SshHostOutcome::Ready,
                            ControlOp::Reconcile if stop => SshHostOutcome::CleanupPending,
                            ControlOp::Reconcile => SshHostOutcome::Retained,
                        };
                        // Proof is from this live guard and listener, never an
                        // echo of the journal that the caller is validating.
                        let mut reply = response("", outcome);
                        reply.instance_id = Some(self.instance.clone());
                        reply.environment_id = Some(state.info.environment_id.clone());
                        reply.port = port;
                        reply.ownership = Some(ownership);
                        reply.remote_data_directory = Some(self.store.data_dir.to_string_lossy().into_owned());
                        Ok(reply)
                    }) {
                        if let Ok(mut bytes) = serde_json::to_vec(&reply) {
                            bytes.push(b'\n');
                            let _ = tokio::time::timeout(Duration::from_secs(1), stream.write_all(&bytes)).await;
                        }
                    }
                    if stop { return; }
                }
            }
        }
    }
}
impl Drop for HostGuard {
    fn drop(&mut self) {
        // Holding the instance process lock proves this generation has exited
        // service. Never remove another generation's record or socket.
        let _ = self.store.transaction(|record| {
            if let Some(i) = record.instance.as_mut().filter(|i| i.id == self.instance) {
                i.phase = Phase::Stopped;
            }
            Ok(())
        });
        let _ = fs::remove_file(&self.socket);
        // A concurrent fork can briefly retain the open file description even
        // with close-on-exec. Explicitly unlock before returning from shutdown.
        let _ = FileExt::unlock(&self._process_lock);
    }
}

async fn cooperative_drain(
    work: &Arc<WorkGate>,
    sockets: &Arc<WorkGate>,
    budget: Duration,
) -> bool {
    if !sockets.pause_if_idle() {
        return false;
    }
    work.pause();
    if tokio::time::timeout(budget, work.drained()).await.is_err() {
        work.resume();
        sockets.resume();
        return false;
    }
    true
}

pub(super) async fn serve_child() -> Result<(), crate::ServerError> {
    let line = crate::local_control::read_line(&mut io::stdin().lock(), SSH_HOST_MAX_FRAME_BYTES)?
        .ok_or_else(|| invalid("missing child input"))?;
    let input: Child = serde_json::from_slice(&line).map_err(|_| invalid("invalid child input"))?;
    if !input.data_dir.is_absolute() || !super::valid_ownership_id(&input.instance) {
        return Err(invalid("invalid child locator").into());
    }
    let config = ServerConfig {
        data_dir: Some(input.data_dir),
        ..ServerConfig::default()
    };
    crate::run_internal(config, None, Some(input.instance)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn request() -> SshHostRequest {
        SshHostRequest {
            version: 1,
            acquisition_id: uuid::Uuid::new_v4().to_string(),
            locator: SshEnvironmentLocator::Default,
            expected_environment_id: None,
            instance_id: None,
        }
    }
    fn store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        (dir, store)
    }
    fn state(environment: &str) -> ServerState {
        ServerState::new(
            &ServerConfig {
                server_id: environment.into(),
                ..ServerConfig::default()
            },
            "127.0.0.1:12345".parse().unwrap(),
            vec![],
        )
    }
    fn config(store: &Store) -> ServerConfig {
        ServerConfig {
            data_dir: Some(store.data_dir.clone()),
            ..ServerConfig::default()
        }
    }
    fn managed(store: &Store, request: &SshHostRequest) -> (HostGuard, ServerState) {
        let reserved = reserve(store, request, |_| Ok(())).unwrap();
        start_reserved(store, reserved.instance_id.as_deref().unwrap())
    }
    fn start_reserved(store: &Store, instance: &str) -> (HostGuard, ServerState) {
        let guard = HostGuard::begin(&config(store), Some(instance))
            .unwrap()
            .unwrap();
        let state = state(&uuid::Uuid::new_v4().to_string());
        guard.ready(&state).unwrap();
        (guard, state)
    }

    #[tokio::test]
    async fn starting_child_waits_for_a_liveness_probe_to_release_the_state_lock() {
        let (_dir, store) = store();
        let launch = reserve(&store, &request(), |_| Ok(())).unwrap();
        let config = config(&store);
        // Hold the exact pair of locks a probe owns while checking liveness.
        let lock = private_file(&store.root.join("state.lock")).unwrap();
        lock.lock_exclusive().unwrap();
        let probing = store.process_lock().unwrap();
        let (started, waiting) = tokio::sync::oneshot::channel();
        let mut child = tokio::task::spawn_blocking(move || {
            started.send(()).unwrap();
            HostGuard::begin(&config, launch.instance_id.as_deref())
        });
        waiting.await.unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(100), &mut child)
            .await
            .is_err());
        drop(probing);
        drop(lock);
        let guard = child.await.unwrap().unwrap().unwrap();
        assert!(guard.managed);
    }

    #[tokio::test]
    async fn idle_reconciliation_skips_writes_but_commits_expiry_beside_a_claim() {
        let (_dir, store) = store();
        let mut claimed = request();
        let (guard, state) = managed(&store, &claimed);
        claimed.instance_id = Some(guard.instance.clone());
        claimed.expected_environment_id = Some(state.info.environment_id.clone());
        assert_eq!(
            claim(&store, &claimed).unwrap().outcome,
            SshHostOutcome::Claimed
        );

        let journal = store.root.join("state.json");
        // Keep the old inode open so it cannot be recycled after a rename.
        let original = File::open(&journal).unwrap();
        assert!(!guard.reconcile(&state).await.unwrap());
        assert_eq!(
            fs::metadata(&journal).unwrap().ino(),
            original.metadata().unwrap().ino()
        );

        let pending = request();
        reserve(&store, &pending, |_| panic!()).unwrap();
        store
            .transaction(|record| {
                record
                    .leases
                    .get_mut(&pending.acquisition_id)
                    .unwrap()
                    .deadline = 0;
                Ok(())
            })
            .unwrap();
        assert!(!guard.reconcile(&state).await.unwrap());
        let persisted: Record = serde_json::from_slice(&fs::read(journal).unwrap()).unwrap();
        assert!(persisted.leases[&pending.acquisition_id].state == LeaseState::Expired);
        assert!(persisted.leases[&claimed.acquisition_id].state == LeaseState::Claimed);
    }

    #[tokio::test]
    async fn unknown_result_cancel_tombstone_prevents_future_spawn_and_claim() {
        let (_dir, store) = store();
        let request = request();
        assert_eq!(
            cancel(&store, &request, false).await.unwrap().outcome,
            SshHostOutcome::Cancelled
        );
        let result = reserve(&store, &request, |_| {
            panic!("cancelled ID must never spawn")
        })
        .unwrap();
        assert_eq!(result.outcome, SshHostOutcome::Cancelled);
        let other = self::request();
        let launch = reserve(&store, &other, |_| Ok(())).unwrap();
        cancel(&store, &other, false).await.unwrap();
        assert!(
            HostGuard::begin(&config(&store), launch.instance_id.as_deref()).is_err(),
            "a late child cannot resurrect the cancelled reservation"
        );
    }

    #[tokio::test]
    async fn cancellation_commits_observed_exit_before_host_guard_exists() {
        let (_dir, store) = store();
        let request = request();
        reserve(&store, &request, |_| Ok(())).unwrap();
        // Model a child that acquired its process lock but fails before it can
        // construct HostGuard, whose Drop normally records terminal metadata.
        let process_lock = store.process_lock().unwrap();
        let child_store = store.clone();
        let exiting = tokio::spawn(async move {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            loop {
                let cancelling = child_store
                    .transaction(|record| {
                        Ok(record
                            .instance
                            .as_ref()
                            .is_some_and(|i| i.phase == Phase::CleanupPending))
                    })
                    .unwrap();
                if cancelling {
                    break;
                }
                assert!(tokio::time::Instant::now() < deadline);
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            drop(process_lock);
        });
        assert_eq!(
            cancel(&store, &request, false).await.unwrap().outcome,
            SshHostOutcome::Stopped
        );
        exiting.await.unwrap();
        store
            .transaction(|record| {
                assert!(
                    record
                        .instance
                        .as_ref()
                        .is_some_and(|i| i.phase == Phase::Stopped),
                    "observed stopped reply must persist terminal metadata"
                );
                assert!(
                    record.leases.get(&request.acquisition_id).unwrap().state
                        == LeaseState::Cancelled
                );
                Ok(())
            })
            .unwrap();
        assert_eq!(
            reserve(&store, &request, |_| panic!(
                "cancelled child cannot relaunch"
            ))
            .unwrap()
            .outcome,
            SshHostOutcome::Cancelled
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn two_desktops_reserve_one_instance_and_cancel_cannot_stop_shared_waiter() {
        let (_dir, store) = store();
        let first = request();
        let second = request();
        let launches = Arc::new(AtomicUsize::new(0));
        let mut tasks = Vec::new();
        for request in [first.clone(), second.clone()] {
            let store = store.clone();
            let launches = launches.clone();
            tasks.push(tokio::task::spawn_blocking(move || {
                reserve(&store, &request, |_| {
                    launches.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                })
                .unwrap()
            }));
        }
        let a = tasks.remove(0).await.unwrap();
        let b = tasks.remove(0).await.unwrap();
        assert_eq!(a.instance_id, b.instance_id);
        assert_eq!(launches.load(Ordering::SeqCst), 1);
        assert_eq!(
            cancel(&store, &first, false).await.unwrap().outcome,
            SshHostOutcome::Retained
        );
        let (guard, state) = start_reserved(&store, a.instance_id.as_deref().unwrap());
        let mut claimed = second.clone();
        claimed.instance_id = a.instance_id;
        claimed.expected_environment_id = Some(state.info.environment_id.clone());
        assert_eq!(
            claim(&store, &claimed).unwrap().outcome,
            SshHostOutcome::Claimed
        );
        assert_eq!(
            cancel(&store, &claimed, false).await.unwrap().outcome,
            SshHostOutcome::Retained
        );
        assert!(!guard.reconcile(&state).await.unwrap());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn claim_cancel_linearize_and_never_leave_a_cancelled_claim() {
        for _ in 0..12 {
            let (_dir, store) = store();
            let mut request = request();
            let (guard, state) = managed(&store, &request);
            request.instance_id = Some(guard.instance.clone());
            request.expected_environment_id = Some(state.info.environment_id.clone());
            let claim_store = store.clone();
            let claim_request = request.clone();
            let claiming =
                tokio::task::spawn_blocking(move || claim(&claim_store, &claim_request).unwrap());
            // Keep another handle so the race never waits for a real process exit.
            let waiter = self::request();
            reserve(&store, &waiter, |_| panic!()).unwrap();
            let cancelled = cancel(&store, &request, false).await.unwrap();
            let claimed = claiming.await.unwrap();
            assert_eq!(cancelled.outcome, SshHostOutcome::Retained);
            store
                .transaction(|record| {
                    let lease = record.leases.get(&request.acquisition_id).unwrap();
                    if claimed.outcome == SshHostOutcome::Claimed {
                        assert!(lease.state == LeaseState::Claimed);
                    } else {
                        assert_eq!(claimed.outcome, SshHostOutcome::Cancelled);
                        assert!(lease.state == LeaseState::Cancelled);
                    }
                    Ok(())
                })
                .unwrap();
        }
    }

    #[tokio::test]
    async fn server_expiry_and_busy_git_drain_preserve_clients_then_reconcile() {
        let (_dir, store) = store();
        let request = request();
        let (guard, state) = managed(&store, &request);
        store
            .transaction(|r| {
                let lease = r.leases.get_mut(&request.acquisition_id).unwrap();
                assert!(
                    lease.deadline >= now() + 299_000,
                    "ready budget accommodates the 3-minute pairing prompt"
                );
                lease.deadline = 0;
                Ok(())
            })
            .unwrap();
        let expired_claim = SshHostRequest {
            instance_id: Some(guard.instance.clone()),
            expected_environment_id: Some(state.info.environment_id.clone()),
            ..request.clone()
        };
        assert_eq!(
            claim(&store, &expired_claim).unwrap().outcome,
            SshHostOutcome::Cancelled
        );
        let socket = state.sockets.enter().unwrap();
        assert!(
            !guard.reconcile(&state).await.unwrap(),
            "another RPC client is retained"
        );
        assert!(state.sockets.enter().is_some());
        assert!(state.work.enter().is_some());
        drop(socket);
        let work = state.work.enter().unwrap();
        assert!(!cooperative_drain(&state.work, &state.sockets, Duration::from_millis(10)).await);
        assert!(
            state.work.enter().is_some(),
            "busy timeout resumes admission"
        );
        drop(work);
        assert!(guard.reconcile(&state).await.unwrap());
        assert!(state.work.enter().is_none());
        assert!(state.sockets.enter().is_none());
    }

    #[tokio::test]
    async fn post_drain_changes_resume_both_admission_gates() {
        for change_owner in [false, true] {
            let (_dir, store) = store();
            let request = request();
            let (guard, state) = managed(&store, &request);
            store
                .transaction(|record| {
                    record
                        .leases
                        .get_mut(&request.acquisition_id)
                        .unwrap()
                        .deadline = 0;
                    Ok(())
                })
                .unwrap();
            let work = state.work.enter().unwrap();
            let mut drain = std::pin::pin!(guard.reconcile(&state));
            assert!(futures_util::poll!(&mut drain).is_pending());
            assert!(state.work.enter().is_none() && state.sockets.enter().is_none());
            store
                .transaction(|record| {
                    if change_owner {
                        record.instance.as_mut().unwrap().ownership = SshHostOwnership::External;
                    } else {
                        record
                            .leases
                            .get_mut(&request.acquisition_id)
                            .unwrap()
                            .state = LeaseState::Claimed;
                    }
                    Ok(())
                })
                .unwrap();
            drop(work);
            if change_owner {
                assert_eq!(drain.await.unwrap_err().kind(), io::ErrorKind::InvalidData);
            } else {
                assert!(!drain.await.unwrap());
            }
            assert!(state.work.enter().is_some() && state.sockets.enter().is_some());
        }
    }

    #[tokio::test]
    async fn stale_instance_pid_and_cancel_id_cannot_affect_new_generation_or_other_environment() {
        let (_dir, store) = store();
        let old = request();
        let reserved = reserve(&store, &old, |_| Ok(())).unwrap();
        cancel(&store, &old, false).await.unwrap();
        let current = request();
        let (guard, state) = managed(&store, &current);
        let (_other_dir, other_store) = self::store();
        let other = request();
        let (other_guard, other_state) = managed(&other_store, &other);
        store
            .transaction(|r| {
                r.instance.as_mut().unwrap().pid = Some(1);
                Ok(())
            })
            .unwrap();
        let mut stale = old.clone();
        stale.instance_id = reserved.instance_id;
        stale.expected_environment_id = Some(state.info.environment_id.clone());
        assert_eq!(
            claim(&store, &stale).unwrap().outcome,
            SshHostOutcome::Cancelled
        );
        assert_eq!(
            cancel(&store, &old, false).await.unwrap().outcome,
            SshHostOutcome::Cancelled
        );
        assert!(!guard.reconcile(&state).await.unwrap());
        assert!(!other_guard.reconcile(&other_state).await.unwrap());
        assert_ne!(guard.instance, other_guard.instance);
    }

    #[tokio::test]
    async fn shutdown_unlocks_even_when_a_duplicate_file_description_is_open() {
        let (_dir, store) = store();
        let guard = HostGuard::begin(&config(&store), None).unwrap().unwrap();
        let inherited = guard._process_lock.try_clone().unwrap();
        assert!(store.running().unwrap());
        drop(guard);
        assert!(!store.running().unwrap());
        drop(inherited);
    }

    #[tokio::test]
    async fn external_record_is_attach_only_and_missing_legacy_evidence_blocks() {
        let (_dir, store) = store();
        let config = config(&store);
        let guard = HostGuard::begin(&config, None).unwrap().unwrap();
        let state = state("gitgui-123456-1788413802919117400");
        guard.ready(&state).unwrap();
        let waiter = request();
        let attached = reserve(&store, &waiter, |_| panic!("external never replaced")).unwrap();
        assert_eq!(attached.ownership, Some(SshHostOwnership::External));
        assert_eq!(
            cancel(&store, &waiter, false).await.unwrap().outcome,
            SshHostOutcome::Retained
        );
        assert!(!guard.reconcile(&state).await.unwrap());
        assert!(
            HostGuard::begin(&config, None).is_err(),
            "process lock prevents duplicate server"
        );
        store
            .transaction(|record| {
                record.instance.as_mut().unwrap().ownership = SshHostOwnership::Managed;
                record.instance.as_mut().unwrap().pid = Some(1);
                record.leases.clear();
                Ok(())
            })
            .unwrap();
        assert!(
            !guard.reconcile(&state).await.unwrap(),
            "untrusted metadata cannot adopt an external process"
        );
        let (_legacy_dir, legacy) = self::store();
        fs::write(
            legacy.data_dir.join("server.json"),
            serde_json::to_vec(&crate::PersistedServerIdentity {
                schema_version: 1,
                server_id: uuid::Uuid::new_v4().to_string(),
            })
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            reserve(&legacy, &request(), |_| panic!()).unwrap().outcome,
            SshHostOutcome::Ambiguous
        );
    }

    #[tokio::test]
    async fn external_listener_outside_the_forward_target_is_unsupported() {
        for address in ["[::1]:12345", "127.0.0.2:12345"] {
            let (_dir, store) = store();
            let config = config(&store);
            let guard = HostGuard::begin(&config, None).unwrap().unwrap();
            let state = ServerState::new(&config, address.parse().unwrap(), vec![]);
            guard.ready(&state).unwrap();
            let mut request = request();
            let attach = async {
                let probed = probe(&store, &request).await.unwrap();
                assert_eq!(probed.outcome, SshHostOutcome::Unsupported);
                assert!(probed.port.is_none());
                let result = ensure(&store, &request).await.unwrap();
                assert_eq!(result.outcome, SshHostOutcome::Unsupported);
                assert!(result.port.is_none());
                request.instance_id = result.instance_id;
                request.expected_environment_id = result.environment_id;
                assert_eq!(
                    claim(&store, &request).unwrap().outcome,
                    SshHostOutcome::Unsupported
                );
                assert_eq!(
                    cancel(&store, &request, false).await.unwrap().outcome,
                    SshHostOutcome::Retained
                );
            };
            tokio::select! {
                _ = guard.run(&state) => panic!("foreground server must remain available"),
                result = tokio::time::timeout(Duration::from_secs(3), attach) => result.unwrap(),
            }
            assert!(store.running().unwrap());
        }
    }

    #[tokio::test]
    async fn probe_rechecks_cancellation_after_the_owner_round_trip() {
        let (_dir, store) = store();
        let first = request();
        let (guard, state) = managed(&store, &first);
        reserve(&store, &request(), |_| panic!()).unwrap();
        let mut probing = std::pin::pin!(probe(&store, &first));
        // Defer servicing the socket until after the first transaction.
        assert!(futures_util::poll!(&mut probing).is_pending());
        assert_eq!(
            cancel(&store, &first, false).await.unwrap().outcome,
            SshHostOutcome::Retained
        );
        tokio::select! {
            _ = guard.run(&state) => panic!("another desktop still holds a lease"),
            result = &mut probing => assert_eq!(result.unwrap().outcome, SshHostOutcome::Cancelled),
        }
        assert_eq!(
            probe(&store, &first).await.unwrap().outcome,
            SshHostOutcome::Cancelled
        );
    }

    #[tokio::test]
    async fn private_socket_rejects_wrong_instance_and_proves_exact_live_instance() {
        let (_dir, store) = store();
        let request = request();
        let (guard, state) = managed(&store, &request);
        let instance = guard.instance.clone();
        assert!(guard.socket.as_os_str().len() < 108);
        assert_eq!(
            fs::metadata(guard.socket.parent().unwrap()).unwrap().mode() & 0o777,
            0o700
        );
        assert_eq!(fs::metadata(&guard.socket).unwrap().mode() & 0o777, 0o600);
        let task = tokio::spawn(async move {
            guard.run(&state).await;
        });
        let proof = control(&instance, ControlOp::Probe).await.unwrap();
        assert!(proof.acquisition_id.is_empty());
        assert!(proof.expires_at_unix_ms.is_none());
        assert_eq!(proof.instance_id.as_deref(), Some(instance.as_str()));
        assert!(
            control(&uuid::Uuid::new_v4().to_string(), ControlOp::Reconcile)
                .await
                .is_err()
        );
        // Connect to the real socket but supply another generation's ID.
        let path = socket_path(&instance).unwrap();
        let wrong = tokio::task::spawn_blocking(move || {
            let mut stream = UnixStream::connect(path).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            serde_json::to_writer(
                &mut stream,
                &Control {
                    version: 1,
                    instance: uuid::Uuid::new_v4().to_string(),
                    operation: ControlOp::Reconcile,
                },
            )
            .unwrap();
            writeln!(stream).unwrap();
            let mut byte = [0u8];
            assert_eq!(stream.read(&mut byte).unwrap(), 0);
        });
        wrong.await.unwrap();
        assert_eq!(
            control(&instance, ControlOp::Probe).await.unwrap().outcome,
            SshHostOutcome::Ready
        );
        task.abort();
        let _ = task.await;
    }

    #[tokio::test]
    async fn forged_journal_fields_cannot_become_live_ownership_proof() {
        let (_dir, store) = store();
        let request = request();
        let (guard, state) = managed(&store, &request);
        let instance = guard.instance.clone();
        let original = store
            .transaction(|record| Ok(record.instance.clone().unwrap()))
            .unwrap();
        let task = tokio::spawn(async move {
            guard.run(&state).await;
        });
        for field in ["port", "environment", "ownership", "instance"] {
            store
                .transaction(|record| {
                    let current = record.instance.as_mut().unwrap();
                    match field {
                        "port" => current.port = Some(1),
                        "environment" => {
                            current.environment_id = Some(uuid::Uuid::new_v4().to_string())
                        }
                        "ownership" => current.ownership = SshHostOwnership::External,
                        _ => current.id = uuid::Uuid::new_v4().to_string(),
                    }
                    Ok(())
                })
                .unwrap();
            assert_ne!(
                probe(&store, &request).await.unwrap().outcome,
                SshHostOutcome::Ready,
                "{field}"
            );
            assert!(
                control(&instance, ControlOp::Probe).await.is_err(),
                "{field}"
            );
            store
                .transaction(|record| {
                    record.instance = Some(original.clone());
                    Ok(())
                })
                .unwrap();
            assert_eq!(
                probe(&store, &request).await.unwrap().outcome,
                SshHostOutcome::Ready
            );
        }
        task.abort();
        let _ = task.await;
    }

    #[test]
    fn records_are_bounded_private_and_corrupt_state_fails_closed() {
        let (_dir, store) = store();
        let request = request();
        reserve(&store, &request, |_| Ok(())).unwrap();
        let state = store.root.join("state.json");
        assert_eq!(fs::metadata(&state).unwrap().mode() & 0o077, 0);
        let mut valid = fs::read(&state).unwrap();
        fs::write(&state, b"{broken}").unwrap();
        assert!(reserve(&store, &request, |_| panic!()).is_err());
        valid.resize(MAX_RECORD_BYTES as usize + 1, b' ');
        fs::write(&state, valid).unwrap();
        assert!(store.transaction(|_| Ok(())).is_err());
    }

    #[tokio::test]
    async fn explicit_directory_pins_identity_and_truncated_journals_are_ambiguous() {
        let (_dir, store) = store();
        let mut request = request();
        let id = "gitgui-123456-1788413802919117400";
        request.locator = SshEnvironmentLocator::Directory {
            path: store.data_dir.to_str().unwrap().to_owned(),
            environment_id: id.into(),
        };
        assert!(matches!(
            locate(&request),
            Err(SshHostOutcome::IdentityMismatch)
        ));
        let path = store.data_dir.join(crate::SERVER_ID_FILE);
        fs::write(&path, b"{}").unwrap();
        assert!(matches!(locate(&request), Err(SshHostOutcome::Ambiguous)));
        fs::write(
            &path,
            serde_json::to_vec(&crate::PersistedServerIdentity {
                schema_version: crate::PERSISTENCE_SCHEMA_VERSION,
                server_id: id.into(),
            })
            .unwrap(),
        )
        .unwrap();
        assert_eq!(locate(&request).unwrap().data_dir, store.data_dir);
        request.expected_environment_id = Some(uuid::Uuid::new_v4().to_string());
        assert!(matches!(
            locate(&request),
            Err(SshHostOutcome::IdentityMismatch)
        ));
        request.expected_environment_id = Some(id.into());
        let journal = store.root.join("state.json");
        for truncated in ["", "{", r#"{"version":1,"leases":"#] {
            fs::write(&journal, truncated).unwrap();
            let reply = command("probe", &request).await;
            assert_eq!(reply.outcome, SshHostOutcome::Ambiguous);
            assert_eq!(reply.acquisition_id, request.acquisition_id);
            assert_eq!(fs::read_to_string(&journal).unwrap(), truncated);
        }
        // A genuine read error must keep its I/O classification.
        fs::rename(&journal, store.root.join("truncated.json")).unwrap();
        fs::create_dir(&journal).unwrap();
        assert_eq!(
            command("probe", &request).await.outcome,
            SshHostOutcome::Failed
        );
    }

    #[test]
    fn legacy_locator_selects_only_matching_identity_and_never_changes_catalogs() {
        let root = tempfile::tempdir().unwrap();
        let default = root.path().join("ordinary");
        let legacy = root.path().join(".gitgui/environments/old_key");
        fs::create_dir_all(&legacy).unwrap();
        fs::create_dir_all(&default).unwrap();
        let expected = "gitgui-123456-1788413802919117400".to_string();
        let different = uuid::Uuid::new_v4().to_string();
        let write_identity = |path: &Path, id: &str| {
            fs::write(
                path.join("server.json"),
                serde_json::to_vec(&crate::PersistedServerIdentity {
                    schema_version: 1,
                    server_id: id.into(),
                })
                .unwrap(),
            )
            .unwrap()
        };
        write_identity(&legacy, &expected);
        write_identity(&default, &different);
        fs::write(legacy.join("repositories.json"), b"preserved legacy bytes").unwrap();
        assert_eq!(
            legacy_directory(root.path(), &default, "old_key", &expected, Some(&expected)).unwrap(),
            legacy
        );
        assert_eq!(
            legacy_directory(root.path(), &default, "old_key", &different, None),
            Err(SshHostOutcome::IdentityMismatch)
        );
        assert_eq!(
            legacy_directory(root.path(), &default, "../escape", &expected, None),
            Err(SshHostOutcome::InvalidRequest)
        );
        write_identity(&default, &expected);
        assert_eq!(
            legacy_directory(root.path(), &default, "old_key", &expected, None),
            Err(SshHostOutcome::Ambiguous)
        );
        assert_eq!(
            legacy_directory(root.path(), &default, "absent_key", &expected, None).unwrap(),
            default
        );
        assert_eq!(
            fs::read(legacy.join("repositories.json")).unwrap(),
            b"preserved legacy bytes"
        );
        assert_eq!(
            identity(&legacy).unwrap().as_deref(),
            Some(expected.as_str())
        );
    }
}
