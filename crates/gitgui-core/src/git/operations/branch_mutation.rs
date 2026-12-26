//! Branch porcelain has no expected-old argument. Keep Git responsible for
//! copying reflogs and config, and use its transaction locks for ref changes.
use super::{branch_is_merged, local_branch_ref, reviewed_branch, update_refs, verify_branch_tip};
use crate::git::command::{error, git_command, GitCommand, GitError};
use crate::git::integration::git_path;
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, PartialEq, Eq)]
pub enum BranchDeleteOutcome {
    Deleted,
    DeletedWithWarning(String),
    NotMerged,
}

#[cfg(test)]
thread_local! {
    static BEFORE_TRANSACTION: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(in crate::git) fn before_next_branch_transaction(callback: impl FnOnce() + 'static) {
    BEFORE_TRANSACTION.set(Some(Box::new(callback)));
}

pub(super) fn transaction(
    root: &str,
    commands: &str,
    validate: impl FnOnce() -> Result<(), GitError>,
) -> Result<(), GitError> {
    let mut git = git_command();
    git.current_dir(root)
        .args(["update-ref", "--no-deref", "--stdin"]);
    #[cfg(test)]
    if let Some(callback) = BEFORE_TRANSACTION.take() {
        callback();
    }
    update_refs(
        &mut git,
        commands,
        |reason| error(format!("Branch transaction failed: {reason}")),
        validate,
    )
}

pub(super) fn reject_symref(root: &str, reference: &str) -> Result<(), GitError> {
    match GitCommand::run(
        &["symbolic-ref", "--quiet", "--no-recurse", reference],
        Some(Path::new(root)),
    ) {
        Err(e) if e.status == Some(1) => Ok(()),
        Err(e) => Err(e),
        Ok(_) => Err(error("Cannot modify a symbolic branch reference.")),
    }
}

// Git protects branches used by detached rebases (including --update-refs)
// and bisects too. These do not appear in worktree list's branch fields.
pub(super) fn check_operation_state(
    root: &Path,
    reference: &str,
    deleting: bool,
) -> Result<(), GitError> {
    let common = git_path(
        root,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )?;
    let unavailable = |_| error("Could not verify worktree operation state.");
    let mut dirs = vec![common.clone()];
    match fs::read_dir(common.join("worktrees")) {
        Ok(entries) => {
            for entry in entries {
                let entry = entry.map_err(unavailable)?;
                if !entry.file_type().map_err(unavailable)?.is_dir() {
                    return Err(error("Unexpected worktree registration."));
                }
                dirs.push(entry.path());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(unavailable(e)),
    }
    let short = reference.strip_prefix("refs/heads/").unwrap();
    for dir in dirs {
        // A switch drops index.lock before updating HEAD. Neither lock covers
        // the entire switch. Check both without creating or removing either.
        // Rename and restore can themselves hold HEAD.lock during prepare.
        if deleting {
            for lock in ["index.lock", "HEAD.lock"] {
                match fs::symlink_metadata(dir.join(lock)) {
                    Ok(_) => {
                        return Err(error(format!(
                            "A worktree has {lock}. Wait for Git and review the branch again."
                        )))
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(unavailable(e)),
                }
            }
        }
        for marker in [
            "rebase-merge/head-name",
            "rebase-apply/head-name",
            "rebase-merge/update-refs",
            "BISECT_START",
        ] {
            let path = dir.join(marker);
            match fs::symlink_metadata(&path) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(unavailable(e)),
                Ok(meta) if meta.is_file() && meta.len() <= 1024 * 1024 => {}
                Ok(_) => return Err(error("Could not verify worktree operation state.")),
            }
            if fs::read_to_string(path)
                .map_err(unavailable)?
                .lines()
                .any(|line| line == reference || line == short)
            {
                return Err(error(
                    "A worktree is using this branch for a rebase or bisect.",
                ));
            }
        }
    }
    Ok(())
}

pub(super) fn checkouts(root: &str, reference: &str) -> Result<Vec<PathBuf>, GitError> {
    let listing =
        GitCommand::run_strict(&["worktree", "list", "--porcelain", "-z"], Path::new(root))?;
    let invalid = || error("Could not verify the registered worktrees.");
    let records = listing.strip_suffix("\0\0").ok_or_else(invalid)?;
    let mut paths = Vec::new();
    for record in records.split("\0\0") {
        let mut fields = record.split('\0');
        let path = fields
            .next()
            .and_then(|f| f.strip_prefix("worktree "))
            .ok_or_else(invalid)?;
        if fields.any(|f| f.strip_prefix("branch ") == Some(reference)) {
            paths.push(PathBuf::from(path));
        }
    }
    Ok(paths)
}

fn check_unused(root: &str, reference: &str, deleting: bool) -> Result<(), GitError> {
    check_operation_state(Path::new(root), reference, deleting)?;
    if !checkouts(root, reference)?.is_empty() {
        return Err(error("This branch is checked out in a worktree. Switch that worktree to another branch first."));
    }
    Ok(())
}

fn clean_config(root: &str, name: &str, reference: &str, oid: &str) -> Result<(), GitError> {
    let cwd = Some(Path::new(root));
    let section = format!("branch.{name}");
    let keys = GitCommand::run(
        &["config", "--local", "--null", "--name-only", "--list"],
        cwd,
    )?;
    if !keys.split('\0').any(|key| {
        key.rsplit_once('.')
            .is_some_and(|(prefix, _)| prefix == section)
    }) {
        return Ok(());
    }
    // Never strip a newly recreated branch's settings. Config itself is
    // separate from the ref transaction and can still fail after deletion.
    transaction(
        root,
        &format!("verify {reference} {}", "0".repeat(oid.len())),
        || {
            reject_symref(root, reference)?;
            GitCommand::run(&["config", "--local", "--remove-section", &section], cwd)?;
            Ok(())
        },
    )
}

fn remove_source(
    root: &str,
    name: &str,
    reference: &str,
    tip: &str,
    destination: Option<&str>,
    force: bool,
) -> Result<BranchDeleteOutcome, GitError> {
    let mut commands = format!("delete {reference} {tip}");
    if let Some(new_ref) = destination {
        commands.push_str(&format!("\nverify {new_ref} {tip}"));
    }
    let recovery = if destination.is_none() {
        let saved = super::branch_recovery::new_ref(name, tip)?;
        commands.push_str(&format!("\ncreate {saved} {tip}"));
        Some(saved)
    } else {
        None
    };
    let mut unmerged = false;
    let result = transaction(root, &commands, || {
        reject_symref(root, reference)?;
        if let Some(saved) = &recovery {
            reject_symref(root, saved)?;
        }
        if let Some(new_ref) = destination {
            reject_symref(root, new_ref)?;
        }
        if !force && !branch_is_merged(root, reference)? {
            unmerged = true;
            return Err(error("The branch is no longer merged."));
        }
        // This runs AFTER the prepared hook, immediately before commit.
        check_unused(root, reference, destination.is_none())
    });
    if unmerged {
        return Ok(BranchDeleteOutcome::NotMerged);
    }
    result?;
    if !checkouts(root, reference).is_ok_and(|paths| paths.is_empty()) {
        return Ok(BranchDeleteOutcome::DeletedWithWarning(format!("Branch deleted, but a worktree may still point to it. Inspect worktree HEADs and recover the reviewed commit {tip} if needed. Branch configuration was kept.")));
    }
    if clean_config(root, name, reference, tip).is_err() {
        return Ok(BranchDeleteOutcome::DeletedWithWarning("Branch deleted, but its configuration could not be safely cleaned up. Inspect the repository before continuing.".into()));
    }
    Ok(BranchDeleteOutcome::Deleted)
}

pub fn delete_branch(
    root: &str,
    name: &str,
    expected_target: &str,
    force: bool,
) -> Result<BranchDeleteOutcome, GitError> {
    let reference = reviewed_branch(root, name, expected_target)?;
    check_unused(root, &reference, true)?;
    if !force && !branch_is_merged(root, &reference)? {
        return Ok(BranchDeleteOutcome::NotMerged);
    }
    let outcome = remove_source(root, name, &reference, expected_target, None, force)?;
    if matches!(outcome, BranchDeleteOutcome::Deleted) {
        let _ = super::branch_recovery::prune(root);
    }
    Ok(outcome)
}

fn checked_out_git_dirs(root: &str, reference: &str) -> Result<Vec<PathBuf>, GitError> {
    let path = Path::new(root);
    let heads = checkouts(root, reference)?;
    if heads.is_empty() {
        return Ok(Vec::new());
    }
    let common_dir = |path: &Path| {
        git_path(
            path,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )?
        .canonicalize()
        .map_err(error)
    };
    let common = common_dir(path)?;
    let mut dirs = Vec::new();
    for head in heads {
        // Pin Git to this registration. A disappearing linked worktree
        // must not redirect an update to its parent checkout.
        let dir = git_path(&head, &["rev-parse", "--absolute-git-dir"])?;
        let canonical = dir.canonicalize().map_err(error)?;
        if canonical != common
            && (canonical.parent() != Some(common.join("worktrees").as_path())
                || common_dir(&head)? != common)
        {
            return Err(error(
                "Worktree registration changed. Review the branch again.",
            ));
        }
        dirs.push(dir);
    }
    // Probe the symref transaction grammar before copying on older Git.
    GitCommand::run_with_stdin(
        &["update-ref", "--no-deref", "--stdin"],
        Some(path),
        format!("start\nsymref-verify HEAD {reference}\nabort\n").as_bytes(),
    )
    .map_err(|_| {
        error("Renaming a checked-out branch requires Git with symref transaction support.")
    })?;
    Ok(dirs)
}

fn retarget_head(
    root: &str,
    dir: &Path,
    reference: &str,
    new_ref: &str,
    expected_target: &str,
) -> Result<(), GitError> {
    let mut git = git_command();
    git.current_dir(root).arg("--git-dir").arg(dir).args([
        "update-ref",
        "--no-deref",
        "--stdin",
        "-m",
        &format!("Branch: renamed {reference} to {new_ref}"),
    ]);
    // Compare the symbolic target itself, even if an external switch
    // selected another branch at exactly the same object ID.
    update_refs(
        &mut git,
        &format!(
            "verify {new_ref} {expected_target}\nsymref-update HEAD {new_ref} ref {reference}"
        ),
        |reason| error(format!("Could not retarget worktree HEAD: {reason}")),
        || {
            reject_symref(root, new_ref)?;
            verify_branch_tip(root, reference, expected_target)
        },
    )
}

pub fn rename_branch(
    root: &str,
    name: &str,
    new_name: &str,
    expected_target: &str,
) -> Result<(), GitError> {
    let new_ref = local_branch_ref(root, new_name)?;
    let reference = reviewed_branch(root, name, expected_target)?;
    if name == new_name {
        return reject_symref(root, &reference);
    }
    let path = Path::new(root);
    check_operation_state(path, &reference, false)?;
    let head_dirs = checked_out_git_dirs(root, &reference)?;

    // Never use --move here: it can move the source log before Git even
    // attempts the old-ref deletion. Copy under a prepared source lease.
    let mut copied = false;
    let copy_result = transaction(
        root,
        &format!("verify {reference} {expected_target}"),
        || {
            reject_symref(root, &reference)?;
            reject_symref(root, &new_ref)?;
            GitCommand::run(&["branch", "--copy", "--", name, new_name], Some(path))
                .map_err(|mut failure| {
                    failure.message = "Git could not finish copying the branch. Inspect the destination and its configuration.".into();
                    failure
                })?;
            copied = true;
            Ok(())
        },
    );
    if !copied {
        return copy_result;
    }

    let finish = || {
        copy_result?;
        for dir in head_dirs {
            retarget_head(root, &dir, &reference, &new_ref, expected_target)?;
        }
        remove_source(
            root,
            name,
            &reference,
            expected_target,
            Some(&new_ref),
            true,
        )
    };
    match finish() {
        Ok(BranchDeleteOutcome::Deleted) => Ok(()),
        Ok(BranchDeleteOutcome::DeletedWithWarning(message)) => {
            Err(error(format!("Rename created the new branch. {message}")))
        }
        Ok(BranchDeleteOutcome::NotMerged) => unreachable!(),
        Err(mut failure) => {
            failure.message = format!("Rename created a copy but did not finish. Inspect both branches and worktree HEADs. {}", failure.message);
            Err(failure)
        }
    }
}
