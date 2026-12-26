//! Object plumbing shared by the inspection and read-plan fixtures.
use super::{GitCommand, Repo, StashTarget};
use std::path::PathBuf;

#[path = "stash_commit.rs"]
mod stash_commit;

impl Repo {
    pub(super) fn root(&self) -> &str {
        self.dir.path().to_str().unwrap()
    }

    pub(super) fn git(&self, args: &[&str]) -> String {
        GitCommand::run(args, Some(self.dir.path()))
            .unwrap()
            .trim_end()
            .into()
    }

    pub(super) fn input(&self, args: &[&str], bytes: &[u8]) -> String {
        GitCommand::run_with_stdin(args, Some(self.dir.path()), bytes)
            .unwrap()
            .trim_end()
            .into()
    }

    pub(super) fn blob(&self, bytes: &[u8]) -> String {
        self.input(&["hash-object", "-w", "--stdin"], bytes)
    }

    pub(super) fn loose_object_path(&self, oid: &str) -> PathBuf {
        let (fanout, name) = oid.split_at(2);
        self.dir.path().join(".git/objects").join(fanout).join(name)
    }

    pub(super) fn commit(
        &self,
        tree: &str,
        parents: &[&str],
        header: Option<&str>,
        message: &str,
    ) -> String {
        let raw = stash_commit::raw_commit(tree, parents, header, message);
        self.input(
            &["hash-object", "-w", "-t", "commit", "--stdin"],
            raw.as_bytes(),
        )
    }

    pub(super) fn store(&self, oid: &str, subject: &str) -> StashTarget {
        self.git(&[
            "update-ref",
            "--create-reflog",
            "-m",
            subject,
            "refs/stash",
            oid,
        ]);
        StashTarget {
            selector: "stash@{0}".into(),
            expected_oid: oid.into(),
        }
    }
}
