//! Worktree operations can opt in to parking changes in a normal, visible
//! stash. Never pop by position alone. Other worktrees share the stash stack.
use super::{
    checkout, error, git_dir, inspect, metadata_exists, IntegrationKind, IntegrationState,
};
use crate::git::{
    command::{GitCommand, GitError},
    stash::{is_oid, read_stash_reflog, read_stash_reflog_entry, selector_number, StashTarget},
    stash_actions::{pop_stash, StashMutationOutcome},
};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

/// The caller owns the worktree and common-directory mutation locks.
/// Use keep_on_success for an explicit "stash and switch" request.
/// A completed operation can still have a separate stash restoration warning.
pub fn with_temporary_stash<T>(
    root: &str,
    operation: &str,
    keep_on_success: bool,
    run: impl FnOnce() -> Result<T, GitError>,
) -> Result<(T, Option<String>), GitError> {
    if inspect(root)?.is_some() {
        return Err(error("Finish the current Git operation first."));
    }
    let Some(stash) = TemporaryStash::save(root, operation)? else {
        return run().map(|value| (value, None));
    };
    let result = run();
    if keep_on_success && result.is_ok() {
        return result.map(|value| (value, None));
    }
    let state = inspect(root).map_err(|_| {
        error(format!("{operation} ran, but Git's state could not be read. Check the GitGui stash before continuing."))
    })?;
    let issue = stash.finish(root, operation, state.as_ref(), result.is_ok()).err();
    match result {
        Ok(value) => Ok((value, issue)),
        Err(failure) => Err(issue.map(error).unwrap_or(failure)),
    }
}

pub(super) struct TemporaryStash {
    oid: String,
    marker: Option<PathBuf>,
    original_checkout: Option<String>,
}

fn dirty(root: &Path) -> Result<bool, GitError> {
    GitCommand::run_strict(
        &[
            "status",
            "--porcelain=v1",
            "--untracked-files=normal",
            "--ignore-submodules=none",
        ],
        root,
    )
    .map(|status| !status.is_empty())
}

impl TemporaryStash {
    pub(super) fn save(root: &str, operation: &str) -> Result<Option<Self>, GitError> {
        let path = Path::new(root);
        if !dirty(path)? {
            return Ok(None);
        }
        if metadata_exists(&git_dir(path)?, "BISECT_START")? {
            return Err(error(
                "Finish the bisect before stashing changes for this operation.",
            ));
        }
        let original_checkout = checkout(path)
            .map_err(|_| error("A first commit is needed before Git can stash changes."))?;
        super::check_stash_collisions(root)?;
        // A no-op stash push also exits successfully. Verify the freshly
        // generated subject before trusting an OID from the shared stack.
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let label = format!("GitGui: {operation} [{nonce:x}]");
        GitCommand::run(
            &["--no-replace-objects", "stash", "push", "--include-untracked", "--message", &label],
            Some(path),
        ).map_err(|_| error(format!(
            "{operation} did not start. Git could not stash all changes. Check the worktree and Stashes."
        )))?;
        let verify = || {
            error(format!(
                "{operation} did not start. Check the worktree and Stashes for “{label}”."
            ))
        };
        let latest = read_stash_reflog_entry(root, "refs/stash").map_err(|_| verify())?;
        let (oid, subject) = std::str::from_utf8(&latest)
            .ok()
            .and_then(|entry| entry.strip_suffix('\0'))
            .and_then(|entry| entry.split_once('\0'))
            .ok_or_else(verify)?;
        if !is_oid(oid) || !subject.ends_with(&label) || dirty(path).map_err(|_| verify())? {
            return Err(verify());
        }
        Ok(Some(Self {
            oid: oid.to_owned(),
            marker: None,
            original_checkout: Some(original_checkout),
        }))
    }

    /// The operation may have paused before a restart. Read the association
    /// before Git removes its own metadata on continue, skip, or abort.
    pub(super) fn pending(root: &str, kind: &IntegrationKind) -> Result<Option<Self>, String> {
        let invalid = || {
            "Could not verify the temporary stash. Check Stashes before restoring changes."
                .to_owned()
        };
        let marker = marker_path(root, kind).map_err(|_| invalid())?;
        match fs::symlink_metadata(&marker) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Ok(meta) if meta.is_file() && matches!(meta.len(), 40 | 64) => {}
            _ => return Err(invalid()),
        }
        let oid = fs::read_to_string(&marker).map_err(|_| invalid())?;
        if !is_oid(&oid) {
            return Err(invalid());
        }
        Ok(Some(Self {
            oid,
            marker: Some(marker),
            original_checkout: None,
        }))
    }

    pub(super) fn finish(
        self,
        root: &str,
        operation: &str,
        state: Option<&IntegrationState>,
        succeeded: bool,
    ) -> Result<(), String> {
        let short = &self.oid[..10];
        if let Some(state) = state {
            if self.marker.is_some() {
                return Ok(());
            }
            let record = || -> Result<(), GitError> {
                let marker = marker_path(root, &state.kind)?;
                fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(marker)
                    .and_then(|mut file| file.write_all(self.oid.as_bytes()))
                    .map_err(|e| error(e.to_string()))
            };
            return record().map_err(|_| {
                format!(
                    "{operation} paused. Restore GitGui stash {short} manually after finishing."
                )
            });
        }
        if let Some(marker) = self.marker {
            // A rebase usually already removed its own directory.
            let _ = fs::remove_file(marker);
        }

        let status = if succeeded { "completed" } else { "stopped" };
        let prefix = format!("{operation} {status}. GitGui stash {short}");
        // A failed post-checkout hook can still leave us on a new branch.
        // Never put edits there after the user chose to leave them behind.
        if !succeeded
            && self.original_checkout.is_some()
            && checkout(Path::new(root)).ok() != self.original_checkout
        {
            return Err(format!(
                "{prefix} was retained because the checkout changed. Check Stashes."
            ));
        }
        let target = find_stash(root, &self.oid).ok_or_else(|| {
            format!("{prefix} could not be verified. No other stash was applied. Check Stashes.")
        })?;
        let receipt = pop_stash(root, &target).map_err(|_| {
            format!("{prefix} could not be restored. Check Stashes and the worktree.")
        })?;
        if receipt.outcome == StashMutationOutcome::Success {
            return Ok(());
        }
        let reason = receipt
            .error
            .map(|failure| failure.message())
            .unwrap_or("Check the worktree.");
        Err(format!("{prefix}. {reason}"))
    }
}

// Git cleans up a rebase directory when it finishes. For other operations,
// tie the sidecar to the checkout and exact Git marker. A later external
// operation must not inherit an older stash.
fn marker_path(root: &str, kind: &IntegrationKind) -> Result<PathBuf, GitError> {
    let dir = git_dir(Path::new(root))?;
    match kind {
        IntegrationKind::Rebase => {
            for name in ["rebase-merge", "rebase-apply"] {
                if metadata_exists(&dir, name)? {
                    return Ok(dir.join(name).join("gitgui-temporary-stash"));
                }
            }
        }
        IntegrationKind::Merge | IntegrationKind::CherryPick | IntegrationKind::Revert => {
            let name = match kind {
                IntegrationKind::Merge => "MERGE_HEAD",
                IntegrationKind::CherryPick => "CHERRY_PICK_HEAD",
                _ => "REVERT_HEAD",
            };
            let path = dir.join(name);
            let metadata = fs::symlink_metadata(&path).map_err(|e| error(e.to_string()))?;
            if metadata.is_file() && metadata.len() <= 4096 {
                let modified = metadata
                    .modified()
                    .map_err(|e| error(e.to_string()))?
                    .duration_since(UNIX_EPOCH)
                    .map_err(|e| error(e.to_string()))?;
                let mut key = Sha256::new();
                key.update(name);
                key.update(modified.as_nanos().to_le_bytes());
                key.update(checkout(Path::new(root))?);
                key.update(fs::read(path).map_err(|e| error(e.to_string()))?);
                return Ok(dir.join(format!("gitgui-temporary-stash-{:x}", key.finalize())));
            }
        }
        IntegrationKind::Unknown => {}
    }
    Err(error("Cannot identify the paused Git operation"))
}

fn find_stash(root: &str, expected: &str) -> Option<StashTarget> {
    let listing = read_stash_reflog(root).ok()?;
    let mut fields = listing.split(|b| *b == 0);
    while let Some(selector) = fields.next() {
        let oid = fields.next()?;
        let subject = fields.next()?;
        if oid != expected.as_bytes() || !String::from_utf8_lossy(subject).contains(": GitGui: ") {
            continue;
        }
        let selector = std::str::from_utf8(selector).ok()?.strip_prefix("refs/")?;
        selector_number(selector)?;
        return Some(StashTarget {
            selector: selector.into(),
            expected_oid: expected.into(),
        });
    }
    None
}
