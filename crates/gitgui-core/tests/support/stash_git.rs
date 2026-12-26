//! Installed-Git plumbing for the action and encoding fixtures.
use gitgui_core::git::command::git_command;
use std::{
    fs,
    io::Write,
    path::Path,
    process::{Output, Stdio},
};
use tempfile::TempDir;

#[path = "stash_commit.rs"]
mod stash_commit;

pub(super) struct Repo(pub(super) TempDir);

impl Repo {
    pub(super) fn write(&self, path: &str, value: &str) {
        fs::write(self.0.path().join(path), value).unwrap();
    }

    pub(super) fn output(
        &self,
        args: &[&str],
        input: Option<&[u8]>,
        index: Option<&Path>,
    ) -> Output {
        // Clear inherited repository selectors before selecting a fixture index.
        let mut command = git_command();
        command
            .current_dir(self.0.path())
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", self.0.path().join("no-global-config"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(index) = index {
            command.env("GIT_INDEX_FILE", index);
        }
        let mut child = command.spawn().unwrap();
        if let Some(input) = input {
            child.stdin.take().unwrap().write_all(input).unwrap();
        }
        child.wait_with_output().unwrap()
    }

    pub(super) fn git_input(
        &self,
        args: &[&str],
        input: Option<&[u8]>,
        index: Option<&Path>,
    ) -> String {
        let output = self.output(args, input, index);
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim_end().into()
    }

    pub(super) fn git(&self, args: &[&str]) -> String {
        self.git_input(args, None, None)
    }

    pub(super) fn commit(
        &self,
        tree: &str,
        parents: &[&str],
        header: Option<&str>,
        message: &str,
    ) -> String {
        let raw = stash_commit::raw_commit(tree, parents, header, message);
        self.git_input(
            &["hash-object", "-w", "-t", "commit", "--stdin"],
            Some(raw.as_bytes()),
            None,
        )
    }

    // Build snapshots from their base without importing unrelated staged files.
    pub(super) fn tree(&self, base: &str, changes: &[(&str, Option<(&str, &str)>)]) -> String {
        let directory = tempfile::tempdir().unwrap();
        let index = directory.path().join("index");
        let run = |args: &[&str]| self.git_input(args, None, Some(&index));
        run(&["read-tree", base]);
        for (path, entry) in changes {
            if let Some((mode, value)) = entry {
                let blob = self.git_input(
                    &["hash-object", "-w", "--stdin"],
                    Some(value.as_bytes()),
                    None,
                );
                run(&["update-index", "--add", "--cacheinfo", mode, &blob, path]);
            } else {
                run(&["update-index", "--force-remove", "--", path]);
            }
        }
        run(&["write-tree"])
    }
}
