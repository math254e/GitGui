//! Saved tips are ordinary Git refs outside the branch, tag and remote
//! namespaces. They survive GC without introducing a second persistence store.
use super::branch_mutation::{check_operation_state, checkouts, reject_symref, transaction};
use super::{is_full_oid, is_literal_commit, local_branch_ref};
use crate::git::{
    command::{error, GitError},
    repository::{CommitRef, WorktreeInfo},
    stash::{is_oid, read_git},
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const PREFIX: &str = "refs/gitgui/deleted-branches/v1/";
const RETENTION_MS: u64 = 30 * 24 * 60 * 60 * 1000;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedBranch {
    pub name: String,
    pub target: String,
    pub deleted_at_ms: u64,
    pub worktree_paths: Vec<String>,
}

fn now_ms() -> Result<u64, GitError> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|time| time.as_millis() as u64)
        .map_err(|_| error("Cannot determine the branch recovery period."))
}

fn saved_ref(name: &str, tip: &str, deleted_at_ms: u64) -> String {
    format!("{PREFIX}{deleted_at_ms}/{tip}/{name}")
}

pub(super) fn new_ref(name: &str, tip: &str) -> Result<String, GitError> {
    Ok(saved_ref(name, tip, now_ms()?))
}

fn records(root: &str) -> Result<Vec<DeletedBranch>, GitError> {
    let output = read_git(
        root,
        &[
            "for-each-ref",
            "--sort=-refname",
            "--format=%(refname)%09%(objectname)%09%(symref)",
            PREFIX,
        ],
        8 * 1024 * 1024,
    )?;
    Ok(output
        .split(|byte| *byte == b'\n')
        .filter_map(|line| {
            let line = std::str::from_utf8(line).ok()?;
            let (reference, fields) = line.split_once('\t')?;
            let tip = fields.strip_suffix('\t')?;
            let (time, rest) = reference.strip_prefix(PREFIX)?.split_once('/')?;
            let (expected, name) = rest.split_once('/')?;
            let deleted_at_ms = time.parse::<u64>().ok()?;
            // Never offer or expire a symref, foreign entry or replaced target.
            if !is_oid(tip)
                || tip != expected
                || time != deleted_at_ms.to_string()
                || name.is_empty()
                || name.starts_with('-')
                || name.bytes().any(|b| b <= b' ')
            {
                return None;
            }
            Some(DeletedBranch {
                name: name.into(),
                target: tip.into(),
                deleted_at_ms,
                worktree_paths: Vec::new(),
            })
        })
        .collect())
}

pub(in crate::git) fn available(
    root: &str,
    refs: &[CommitRef],
    worktrees: &[WorktreeInfo],
) -> Result<Vec<DeletedBranch>, GitError> {
    let now = now_ms()?;
    let live = refs
        .iter()
        .filter_map(|r| r.name.strip_prefix("refs/heads/"))
        .collect::<HashSet<_>>();
    let mut saved = records(root)?;
    saved.retain(|entry| !live.contains(entry.name.as_str()) && entry.active(now));
    for entry in &mut saved {
        entry.worktree_paths = worktrees
            .iter()
            .filter(|wt| wt.branch.as_deref() == Some(&entry.name))
            .map(|wt| wt.path.clone())
            .collect();
    }
    Ok(saved)
}

impl DeletedBranch {
    fn active(&self, now: u64) -> bool {
        now.checked_sub(self.deleted_at_ms)
            .is_some_and(|age| age < RETENTION_MS)
    }

    fn reference(&self) -> String {
        saved_ref(&self.name, &self.target, self.deleted_at_ms)
    }
}

// Prune only on the mutation path. Cleanup is independent of the completed
// action, and a conflicting writer must never cause a replay.
pub(super) fn prune(root: &str) -> Result<(), GitError> {
    let now = now_ms()?;
    let expired = records(root)?
        .into_iter()
        .filter(|entry| now.saturating_sub(entry.deleted_at_ms) >= RETENTION_MS)
        .take(32)
        .collect::<Vec<_>>();
    if expired.is_empty() {
        return Ok(());
    }
    let commands = expired
        .iter()
        .map(|entry| format!("delete {} {}", entry.reference(), entry.target))
        .collect::<Vec<_>>()
        .join("\n");
    transaction(root, &commands, || {
        for entry in &expired {
            reject_symref(root, &entry.reference())?;
        }
        Ok(())
    })
}

pub fn restore_branch(root: &str, entry: &DeletedBranch) -> Result<(), GitError> {
    let reference = local_branch_ref(root, &entry.name)?;
    if !entry.active(now_ms()?)
        || !is_full_oid(root, &entry.target)?
        || !is_literal_commit(root, &entry.target)?
    {
        return Err(error(
            "This branch recovery is unavailable. Refresh and review it again.",
        ));
    }
    let saved = entry.reference();
    // Only recreate the literal missing name. Never switch, reset, or alter
    // the index and files of a worktree whose HEAD already points there.
    let commands = format!(
        "create {reference} {}\ndelete {saved} {}",
        entry.target, entry.target
    );
    transaction(root, &commands, || {
        reject_symref(root, &reference)?;
        reject_symref(root, &saved)?;
        check_operation_state(Path::new(root), &reference, false)?;
        let paths = checkouts(root, &reference)?;
        if !paths
            .iter()
            .map(|p| p.as_path())
            .eq(entry.worktree_paths.iter().map(Path::new))
        {
            return Err(error(
                "Worktrees changed. Review the affected worktrees before restoring.",
            ));
        }
        Ok(())
    })?;
    let _ = prune(root);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::command::{test_git as git, test_repository};

    #[test]
    fn expiry_only_prunes_unchanged_owned_refs_and_never_mutates_on_read() {
        let repo = test_repository("Test", "test@example.com");
        let path = repo.path();
        let root = path.to_str().unwrap();
        git(path, &["commit", "--allow-empty", "-qm", "old"]);
        let tip = git(path, &["rev-parse", "HEAD"]);
        git(path, &["commit", "--allow-empty", "-qm", "replacement"]);
        let now = now_ms().unwrap();
        let entry = DeletedBranch {
            name: "expired".into(),
            target: tip.clone(),
            deleted_at_ms: now - RETENTION_MS,
            worktree_paths: vec![],
        };
        assert!(entry.active(now - 1));
        assert!(!entry.active(now));
        let expired = entry.reference();
        let other = saved_ref("other", &tip, entry.deleted_at_ms);
        let alias = saved_ref("alias", &tip, entry.deleted_at_ms);
        git(path, &["update-ref", &expired, &tip]);
        git(path, &["update-ref", &other, "HEAD"]);
        git(path, &["branch", "protected", &tip]);
        git(path, &["symbolic-ref", &alias, "refs/heads/protected"]);
        assert!(available(root, &[], &[]).unwrap().is_empty());
        assert!(restore_branch(root, &entry).is_err());
        assert_eq!(git(path, &["rev-parse", &expired]), tip);
        prune(root).unwrap();
        assert!(git(path, &["for-each-ref", &expired]).is_empty());
        assert_eq!(
            git(path, &["rev-parse", &other]),
            git(path, &["rev-parse", "HEAD"])
        );
        assert_eq!(git(path, &["symbolic-ref", &alias]), "refs/heads/protected");
    }
}
