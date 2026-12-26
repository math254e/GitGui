use serde::Serialize;
use std::{
    io::{self, Write},
    path::Path,
    process::{Command, Output, Stdio},
    time::Instant,
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Clone, Debug, Serialize)]
pub struct GitError {
    pub message: String,
    pub stderr: String,
    pub status: Option<i32>,
}

pub(crate) fn error(message: impl ToString) -> GitError {
    GitError {
        message: message.to_string(),
        stderr: String::new(),
        status: None,
    }
}

/// Keep spawn, wait, and input errors separate so each caller can preserve
/// Git's diagnostics or supply its own without exposing command arguments.
pub(super) fn run_raw(
    mut command: Command,
    stdin: Option<&[u8]>,
) -> io::Result<(io::Result<Output>, io::Result<()>)> {
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    if stdin.is_some() {
        command.stdin(Stdio::piped());
    }
    let mut child = command.spawn()?;
    let Some(bytes) = stdin else {
        return Ok((child.wait_with_output(), Ok(())));
    };

    // Batch commands can fill stdout before consuming all of stdin.
    // Drain both outputs while writing, and reap Git even on broken pipes.
    let mut input = child.stdin.take().expect("piped Git stdin");
    Ok(std::thread::scope(|scope| {
        let writer =
            std::thread::Builder::new().spawn_scoped(scope, move || input.write_all(bytes));
        let output = child.wait_with_output();
        let written = writer.and_then(|task| {
            task.join()
                .map_err(|_| io::Error::other("Git input writer stopped"))?
        });
        (output, written)
    }))
}

pub struct GitCommand;

impl GitCommand {
    pub fn run(args: &[&str], cwd: Option<&Path>) -> Result<String, GitError> {
        Self::run_command(git_command(), args, cwd, None, false, false, false)
    }

    /// `diff --no-index` uses exit code 1 for a successfully produced diff.
    pub fn run_diff(args: &[&str], cwd: &Path) -> Result<String, GitError> {
        Self::run_command(git_command(), args, Some(cwd), None, true, true, false)
    }

    /// Reads whose output identifies paths must never replace invalid UTF-8.
    pub fn run_strict(args: &[&str], cwd: &Path) -> Result<String, GitError> {
        Self::run_command(git_command(), args, Some(cwd), None, false, true, false)
    }

    pub(super) fn run_with_index(
        args: &[&str],
        cwd: &Path,
        index: &Path,
    ) -> Result<String, GitError> {
        let mut command = git_command();
        command.env("GIT_INDEX_FILE", index);
        Self::run_command(command, args, Some(cwd), None, false, true, false)
    }

    /// Integration commands must never open an editor in the server process.
    pub fn run_integration(args: &[&str], cwd: &Path) -> Result<String, GitError> {
        Self::run_command(git_command(), args, Some(cwd), None, false, false, true)
    }

    pub fn run_owned(args: &[String], cwd: Option<&Path>) -> Result<String, GitError> {
        let args = args.iter().map(String::as_str).collect::<Vec<_>>();
        Self::run(&args, cwd)
    }

    pub fn run_with_stdin(
        args: &[&str],
        cwd: Option<&Path>,
        stdin: &[u8],
    ) -> Result<String, GitError> {
        Self::run_command(git_command(), args, cwd, Some(stdin), false, false, false)
    }

    fn run_command(
        mut command: Command,
        args: &[&str],
        cwd: Option<&Path>,
        stdin: Option<&[u8]>,
        diff_exit_code: bool,
        strict_utf8: bool,
        integration: bool,
    ) -> Result<String, GitError> {
        let started = Instant::now();
        if integration {
            command.env("GIT_EDITOR", "true");
            command.env("GIT_SEQUENCE_EDITOR", "false");
            command.env("GIT_MERGE_AUTOEDIT", "no");
        }
        command.args(args);
        if let Some(cwd) = cwd {
            command.current_dir(cwd);
        }

        let (output, written) =
            run_raw(command, stdin).map_err(|e| error(format!("Failed to execute git: {e}")))?;
        let output = output.map_err(|e| error(format!("Failed to wait for git: {e}")))?;

        // Record only a coarse verb, elapsed time, byte counts, and exit code.
        // Arguments can contain repository paths or user supplied values.
        let category = match args.first().copied() {
            Some("status") => "status",
            Some("diff") => "diff",
            Some("show") => "show",
            Some("rev-parse") => "rev-parse",
            Some("hash-object") => "hash-object",
            Some("ls-files") => "ls-files",
            Some("cat-file") => "cat-file",
            Some("apply") => "apply",
            Some("add") => "add",
            Some("reset") => "reset",
            Some("commit") => "commit",
            Some("branch") => "branch",
            Some("worktree") => "worktree",
            Some("stash") => "stash",
            Some("fetch") => "fetch",
            Some("pull") => "pull",
            Some("push") => "push",
            Some("remote") => "remote",
            Some("config") => "config",
            Some("merge-base") => "merge-base",
            Some("for-each-ref") => "for-each-ref",
            Some("tag") => "tag",
            Some("init") => "init",
            _ => "other",
        };
        tracing::info!(
            target: "gitgui::git_command",
            category,
            elapsed_ms = started.elapsed().as_secs_f64() * 1000.0,
            stdout_bytes = output.stdout.len().min(u32::MAX as usize),
            stderr_bytes = output.stderr.len().min(u32::MAX as usize),
            exit_code = output.status.code(),
            "Git subprocess completed"
        );

        if !output.status.success() && !(diff_exit_code && output.status.code() == Some(1)) {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let diagnostic = match (stderr.is_empty(), stdout.is_empty()) {
                (true, true) => String::new(),
                (false, true) => stderr,
                (true, false) => stdout,
                (false, false) => format!("{stderr}\n{stdout}"),
            };

            return Err(GitError {
                message: if category == "other" {
                    "Git command failed".into()
                } else {
                    format!("git {category} failed")
                },
                stderr: diagnostic,
                status: output.status.code(),
            });
        }

        written.map_err(|e| error(format!("Failed to write to git standard input: {e}")))?;

        if strict_utf8 {
            String::from_utf8(output.stdout).map_err(|_| {
                error(if diff_exit_code {
                    "Non-UTF-8 files use whole-file actions"
                } else {
                    "Git returned non-UTF-8 output"
                })
            })
        } else {
            Ok(String::from_utf8_lossy(&output.stdout).to_string())
        }
    }
}

pub fn git_command() -> Command {
    let mut command = Command::new("git");
    #[cfg(test)]
    {
        test_metrics::git();
        // Isolate both fixture setup and the operations exercised by unit tests.
        command
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .env_remove("GIT_CONFIG_COUNT")
            .env_remove("GIT_CONFIG_PARAMETERS");
    }
    // A standalone server may receive its bootstrap credential through the
    // environment. Git, hooks and credential helpers have no use for it.
    command.env_remove("GITGUI_SERVER_BOOTSTRAP_TOKEN");
    // A server launched from a hook or another checkout can inherit that
    // checkout's index, refs and object store. Each call selects its own root
    // and may explicitly install a temporary index afterwards.
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        // GIT_CONFIG redirects even a plain `git config` lookup to one file.
        // Keep the user's global and system config locations intact.
        "GIT_CONFIG",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_PREFIX",
        "GIT_IMPLICIT_WORK_TREE",
        "GIT_GRAFT_FILE",
        "GIT_SHALLOW_FILE",
        "GIT_REPLACE_REF_BASE",
    ] {
        command.env_remove(key);
    }
    // The desktop server keeps stdin open for its private control channel.
    // Git must never inherit that handle: on Windows the Git launcher can
    // wait on it indefinitely, and children must not consume control input.
    // Commands that need input explicitly replace this with Stdio::piped().
    command.stdin(Stdio::null());

    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);

    // Remote operations must fail cleanly instead of hanging on a terminal
    // credential prompt that the desktop client cannot display or answer.
    command.env("GIT_TERMINAL_PROMPT", "0");
    // Read operations must not rewrite the index and trigger another watch
    // invalidation. Required locks for mutations are unaffected.
    command.env("GIT_OPTIONAL_LOCKS", "0");

    command
}

#[cfg(test)]
pub(super) fn test_git_raw(root: &Path, args: &[&str]) -> String {
    GitCommand::run(args, Some(root)).unwrap()
}

#[cfg(test)]
pub(super) fn test_git(root: &Path, args: &[&str]) -> String {
    test_git_raw(root, args).trim().to_owned()
}

#[cfg(test)]
pub(super) fn test_repository(name: &str, email: &str) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    test_git(dir.path(), &["init", "-q", "-b", "main"]);
    test_git(dir.path(), &["config", "user.name", name]);
    test_git(dir.path(), &["config", "user.email", email]);
    test_git(dir.path(), &["config", "core.autocrlf", "false"]);
    dir
}

#[cfg(test)]
mod tests {
    use super::{git_command, run_raw, GitCommand};

    #[test]
    fn raw_commands_preserve_binary_bytes_and_strict_reads_reject_invalid_utf8() {
        let repo = tempfile::tempdir().unwrap();
        let root = repo.path();
        GitCommand::run(&["init", "-q"], Some(root)).unwrap();
        let bytes = b"data\0\xff\n";
        let oid = GitCommand::run_with_stdin(&["hash-object", "-w", "--stdin"], Some(root), bytes)
            .unwrap();
        let args = ["cat-file", "blob", oid.trim()];
        let mut command = git_command();
        command.current_dir(root).args(args);
        let (output, written) = run_raw(command, None).unwrap();
        written.unwrap();
        let output = output.unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, bytes);
        let error = GitCommand::run_strict(&args, root).unwrap_err();
        assert!(error.message.contains("non-UTF-8"));
        assert!(error.stderr.is_empty());
        assert_eq!(error.status, None);
    }

    #[test]
    fn batch_reads_drain_output_while_writing_large_input() {
        let repo = tempfile::tempdir().unwrap();
        GitCommand::run(&["init", "-q"], Some(repo.path())).unwrap();
        let oid = "a".repeat(40);
        let input = format!("{oid}\n").repeat(32_000);
        let result = GitCommand::run_with_stdin(
            &["cat-file", "--batch-check"],
            Some(repo.path()),
            input.as_bytes(),
        )
        .unwrap();
        assert_eq!(result, format!("{oid} missing\n").repeat(32_000));
    }

    #[test]
    fn early_git_failure_preserves_diagnostics_without_echoing_arguments() {
        let error = GitCommand::run_with_stdin(
            &["hash-object", "--unknown-option", "private-value"],
            None,
            &vec![0; 2_000_000],
        )
        .unwrap_err();
        assert!(error.status.is_some());
        assert!(!error.stderr.is_empty());
        assert!(!error.message.contains("private-value"));
    }

    #[test]
    fn launched_git_does_not_inherit_the_callers_checkout() {
        let command = git_command();
        for key in [
            "GITGUI_SERVER_BOOTSTRAP_TOKEN",
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_COMMON_DIR",
            "GIT_CONFIG",
            "GIT_OBJECT_DIRECTORY",
        ] {
            assert!(command
                .get_envs()
                .any(|(name, value)| name == key && value.is_none()));
        }
    }

    #[test]
    fn explicit_git_input_still_overrides_the_closed_default_stdin() {
        let result = GitCommand::run_with_stdin(&["hash-object", "--stdin"], None, b"hello\n")
            .expect("Git commands with explicit input must retain their own pipe");
        assert_eq!(result.trim(), "ce013625030ba8dba906f756967f9e9ca394464a");
    }
}

// Per-thread counters keep the ignored file-view measurement independent of
// production instrumentation and of concurrently running tests.
#[cfg(test)]
pub(crate) mod test_metrics {
    use std::cell::Cell;
    thread_local! {
        static COUNTS: Cell<(usize, usize, usize)> = const { Cell::new((0, 0, 0)) };
    }
    pub fn git() {
        COUNTS.with(|c| {
            let (g, r, b) = c.get();
            c.set((g + 1, r, b));
        });
    }
    pub fn read(bytes: usize) {
        COUNTS.with(|c| {
            let (g, r, b) = c.get();
            c.set((g, r + 1, b + bytes));
        });
    }
    pub fn take() -> (usize, usize, usize) {
        COUNTS.with(|c| c.replace((0, 0, 0)))
    }
}
