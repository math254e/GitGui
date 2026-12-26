//! Inspection of Git's per-worktree integration state.
//!
//! Git, including Git invoked outside the server, is the source of truth.

#[path = "temporary_stash.rs"]
mod temporary_stash;
pub use temporary_stash::with_temporary_stash;
use temporary_stash::TemporaryStash;

use super::{
    command::{error, GitCommand, GitError},
    operations::{exact_ref_oid, is_full_oid, is_literal_commit, symbolic_head, upstream_setting},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IntegrationKind {
    Merge,
    Rebase,
    CherryPick,
    Revert,
    /// Another sequencer operation, or unmerged entries without known metadata.
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationState {
    pub kind: IntegrationKind,
    pub unresolved_paths: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationReview {
    pub current_ref: String,
    pub head_oid: String,
    pub target_ref: String,
    pub target_oid: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IntegrationAction {
    Merge,
    Rebase,
    CherryPick,
    Revert,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RecoveryAction {
    Continue,
    Abort,
    Skip,
}

/// A command failure can still leave an operation in progress.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationOutcome {
    pub state: Option<IntegrationState>,
    pub failure: Option<GitError>,
    /// Stash restoration can fail independently of the integration.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stash_issue: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewritePushReview {
    pub current_ref: String,
    pub local_oid: String,
    pub remote: String,
    pub destination_ref: String,
    pub remote_oid: String,
    pub destination_fingerprint: String,
    pub commits_removed: Option<u32>,
}

pub(super) fn checkout(path: &Path) -> Result<String, GitError> {
    GitCommand::run_strict(&["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"], path)
}

/// Read a single path at a time so embedded newlines remain part of the name.
pub(super) fn git_path(root: &Path, args: &[&str]) -> Result<PathBuf, GitError> {
    let path = GitCommand::run_strict(args, root)?;
    let path = path.strip_suffix('\n').unwrap_or(&path);
    #[cfg(windows)]
    let path = path.strip_suffix('\r').unwrap_or(path);
    Ok(PathBuf::from(path))
}

fn git_dir(root: &Path) -> Result<PathBuf, GitError> {
    git_path(root, &["rev-parse", "--absolute-git-dir"])
}

fn metadata_exists(git_dir: &Path, name: &str) -> Result<bool, GitError> {
    match fs::symlink_metadata(git_dir.join(name)) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            Err(error("Git operation metadata is a symbolic link"))
        }
        Ok(_) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(error(format!("Cannot inspect Git operation metadata: {e}"))),
    }
}

fn operation_markers(directory: &Path) -> Result<[bool; 6], GitError> {
    Ok([
        metadata_exists(directory, "MERGE_HEAD")?,
        metadata_exists(directory, "CHERRY_PICK_HEAD")?,
        metadata_exists(directory, "REVERT_HEAD")?,
        metadata_exists(directory, "rebase-merge")?,
        metadata_exists(directory, "rebase-apply")?,
        metadata_exists(directory, "sequencer")?,
    ])
}

/// Amend and stash check operation markers independently of unmerged index entries.
pub(super) fn has_operation_marker(root: &Path, include_bisect: bool) -> Result<bool, GitError> {
    let directory = git_dir(root)?;
    Ok(operation_markers(&directory)?.contains(&true)
        || (include_bisect && metadata_exists(&directory, "BISECT_START")?))
}

/// Inspect the selected checkout, not the shared Git directory of its family.
pub fn inspect(root: &str) -> Result<Option<IntegrationState>, GitError> {
    let root = Path::new(root);
    let directory = git_dir(root)?;
    let [merge, cherry_pick, revert, rebase_merge, rebase_apply, sequencer] =
        operation_markers(&directory)?;
    let exists = |name| metadata_exists(&directory, name);
    let applying = rebase_apply && exists("rebase-apply/applying")?;
    let rebasing = rebase_apply && exists("rebase-apply/rebasing")?;
    let rebase = rebase_merge || (rebasing && !applying);
    let other = (rebase_merge && rebase_apply)
        // A sequencer directory may contain an external list of commits.
        // Never advance the entire list from a single-commit recovery action.
        || sequencer
        || (rebase_apply && !rebasing)
        || applying;
    let output = GitCommand::run_strict(&["ls-files", "--unmerged", "-z"], root)?;
    let mut unresolved_paths = Vec::new();
    for record in output.split('\0').filter(|record| !record.is_empty()) {
        let (_, path) = record
            .split_once('\t')
            .ok_or_else(|| error("Malformed unmerged index entry"))?;
        // Git emits each path's index stages consecutively.
        if unresolved_paths.last().map(String::as_str) != Some(path) {
            unresolved_paths.push(path.to_owned());
        }
    }
    let kind = match (merge, rebase, cherry_pick, revert) {
        _ if other => IntegrationKind::Unknown,
        (false, false, false, false) if unresolved_paths.is_empty() => return Ok(None),
        (true, false, false, false) => IntegrationKind::Merge,
        (false, true, false, false) => IntegrationKind::Rebase,
        (false, false, true, false) => IntegrationKind::CherryPick,
        (false, false, false, true) => IntegrationKind::Revert,
        _ => IntegrationKind::Unknown,
    };
    Ok(Some(IntegrationState {
        kind,
        unresolved_paths,
    }))
}

/// Resolve a literal branch ref or a full commit ID; this does not mutate the checkout.
pub fn review(root: &str, target_ref: &str) -> Result<IntegrationReview, GitError> {
    let path = Path::new(root);
    let is_commit = is_full_oid(root, target_ref)?;
    if is_commit {
        if !is_literal_commit(root, target_ref)? {
            return Err(error("The target must be a commit"));
        }
    } else if target_ref.starts_with("refs/heads/") || target_ref.starts_with("refs/remotes/") {
        GitCommand::run(&["check-ref-format", target_ref], Some(path))?;
    } else {
        return Err(error("Select a branch or a full commit object ID"));
    }
    if inspect(root)?.is_some() {
        return Err(error("Finish the current Git operation first"));
    }
    let current_ref = symbolic_head(path)?
        .filter(|reference| reference.starts_with("refs/heads/"))
        .ok_or_else(|| error("The current checkout is not on a local branch"))?;
    if current_ref == target_ref {
        return Err(error("Select a different branch"));
    }
    let head_oid = GitCommand::run_strict(&["rev-parse", "--verify", "HEAD^{commit}"], path)?
        .trim()
        .to_owned();
    let target_oid = if is_commit {
        target_ref.to_ascii_lowercase()
    } else {
        // Peel the exact object, never resolve the branch name as a revision.
        let oid = exact_ref_oid(path, target_ref)?;
        GitCommand::run_strict(
            &["rev-parse", "--verify", &format!("{oid}^{{commit}}")],
            path,
        )?
        .trim()
        .to_owned()
    };
    Ok(IntegrationReview {
        current_ref,
        head_oid,
        target_ref: target_ref.to_owned(),
        target_oid,
    })
}

/// Cherry-pick and revert require an explicit mainline for merges. Inspect the
/// actual commit header because shallow boundaries hide parents in rev-list.
fn validate_single_commit(root: &str, review: &IntegrationReview) -> Result<(), GitError> {
    if !super::stash::is_oid(&review.target_ref)
        || !review.target_oid.eq_ignore_ascii_case(&review.target_ref)
    {
        return Err(error("Select one commit by its full object ID."));
    }
    let raw = super::stash::read_git(
        root,
        &["cat-file", "commit", &review.target_oid],
        1024 * 1024,
    )
    .map_err(|_| error("Could not inspect the selected commit."))?;
    let mut parents = raw
        .split(|byte| *byte == b'\n')
        .take_while(|line| !line.is_empty())
        .filter_map(|line| line.strip_prefix(b"parent "));
    if let Some(parent) = parents.next() {
        if parents.next().is_some() {
            return Err(error(
                "Select a non-merge commit. Merge commits require a mainline parent.",
            ));
        }
        let resolved = GitCommand::run_strict(
            &[
                "--no-replace-objects",
                "rev-parse",
                "--verify",
                &format!("{}^1", review.target_oid),
            ],
            Path::new(root),
        );
        if !resolved.is_ok_and(|oid| oid.trim().as_bytes() == parent) {
            return Err(error(
                "Fetch the parent history before applying this commit.",
            ));
        }
    }
    Ok(())
}

/// Git skips ignored paths during stash capture, but can delete them when
/// resetting tracked paths to HEAD. Check both the index and staged deletions.
pub(super) fn check_stash_collisions(root: &str) -> Result<(), GitError> {
    let path = Path::new(root);
    let killed = GitCommand::run_strict(&["ls-files", "--killed", "--directory", "-z"], path)?;
    if !killed.is_empty() {
        return Err(error(
            "A file and directory have swapped places. Move the replacement aside before stashing to avoid losing files.",
        ));
    }
    let restored = GitCommand::run_strict(
        &[
            "--no-replace-objects",
            "diff",
            "--cached",
            "--name-only",
            "--no-renames",
            "--diff-filter=D",
            "-z",
            "--",
        ],
        path,
    )?;
    check_ignored_paths(path, &restored)
}

/// Even with --no-overwrite-ignore Git protects fast-forward checkouts only.
/// A three-way merge can silently overwrite an ignored file introduced upstream.
pub(super) fn check_ignored_collisions(
    root: &str,
    head_oid: &str,
    target_oid: &str,
) -> Result<(), GitError> {
    let path = Path::new(root);
    let additions = GitCommand::run_strict(
        &[
            "--no-replace-objects",
            "diff-tree",
            "-r",
            "--name-only",
            "--no-renames",
            "--diff-filter=A",
            "-z",
            head_oid,
            target_oid,
            "--",
        ],
        path,
    )?;
    check_ignored_paths(path, &additions)
}

fn check_ignored_paths(root: &Path, changes: &str) -> Result<(), GitError> {
    if changes.is_empty() {
        return Ok(());
    }
    // Ask Git which paths are ignored. --directory avoids enumerating large
    // dependency trees. A sibling beneath such a directory is not a collision.
    let mut listing = GitCommand::run_strict(
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
        ],
        root,
    )?;
    if listing.is_empty() {
        return Ok(());
    }
    let case_insensitive = GitCommand::run_strict(
        &[
            "config",
            "--type=bool",
            "--default=false",
            "--get",
            "core.ignorecase",
        ],
        root,
    )?
    .trim()
        == "true";
    if case_insensitive {
        listing.make_ascii_lowercase();
    }
    let ignored: BTreeSet<_> = listing.split_terminator('\0').collect();
    for path in changes.split_terminator('\0') {
        let folded;
        let key = if case_insensitive {
            folded = path.to_ascii_lowercase();
            folded.as_str()
        } else {
            path
        };
        let prefix = format!("{key}/");
        let overlaps = ignored.contains(key)
            || ignored.range(prefix.as_str()..).next().is_some_and(|candidate| candidate.starts_with(&prefix))
            || key.match_indices('/').any(|(index, _)| {
                ignored.contains(&key[..index])
                    || (ignored.contains(&key[..=index])
                        && !matches!(fs::symlink_metadata(root.join(path)), Err(e) if e.kind() == ErrorKind::NotFound))
            });
        if overlaps {
            return Err(error(format!(
                "An ignored file would be overwritten at {path}. Move it aside before continuing."
            )));
        }
    }
    Ok(())
}

pub(super) fn check_rebase_collisions(
    root: &str,
    head_oid: &str,
    target_oid: &str,
) -> Result<(), GitError> {
    let path = Path::new(root);
    check_ignored_collisions(root, head_oid, target_oid)?;
    // A replay can temporarily add a file later local commits delete.
    // Limit the history read, since even two small tips can be far apart.
    let replay = super::stash::read_git(
        root,
        &[
            "log",
            "--no-show-signature",
            "--format=",
            "--no-renames",
            "--no-merges",
            "--name-only",
            "--diff-filter=A",
            "-z",
            &format!("{target_oid}..{head_oid}"),
            "--",
        ],
        32 * 1024 * 1024,
    )
    .map_err(|_| error("Could not check the files that would be replayed by this rebase."))?;
    check_ignored_paths(
        path,
        std::str::from_utf8(&replay)
            .map_err(|_| error("A replayed file path is not valid UTF-8."))?,
    )
}

fn protect_ignored_files(
    root: &str,
    review: &IntegrationReview,
    action: IntegrationAction,
) -> Result<(), GitError> {
    let path = Path::new(root);
    let changes = match action {
        IntegrationAction::Merge => {
            return check_ignored_collisions(root, &review.head_oid, &review.target_oid)
        }
        IntegrationAction::Rebase => {
            return check_rebase_collisions(root, &review.head_oid, &review.target_oid)
        }
        IntegrationAction::CherryPick | IntegrationAction::Revert => {
            let filter = if action == IntegrationAction::CherryPick {
                "--diff-filter=A"
            } else {
                "--diff-filter=D"
            };
            GitCommand::run_strict(
                &[
                    "--no-replace-objects",
                    "diff-tree",
                    "--root",
                    "--no-commit-id",
                    "-r",
                    "--name-only",
                    "--no-renames",
                    filter,
                    "-z",
                    &review.target_oid,
                    "--",
                ],
                path,
            )?
        }
    };
    check_ignored_paths(path, &changes)
}

pub(super) fn merge_args<'a>(ff: &'a str, message: &'a str, target: &'a str) -> [&'a str; 9] {
    [
        "merge",
        ff,
        "--no-edit",
        "--no-squash",
        "--no-overwrite-ignore",
        "--no-autostash",
        "-m",
        message,
        target,
    ]
}

pub(super) fn rebase_args<'a>(mode: &'a str, target: &'a str) -> [&'a str; 8] {
    [
        "-c",
        "rebase.updateRefs=false",
        "rebase",
        mode,
        "--no-autostash",
        "--no-autosquash",
        "--no-fork-point",
        target,
    ]
}

/// Recheck the reviewed refs, then let Git integrate the selected branch or commit.
pub fn start(
    root: &str,
    expected: &IntegrationReview,
    action: IntegrationAction,
) -> Result<IntegrationOutcome, GitError> {
    start_with_stash(root, expected, action, false)
}

/// The caller must also hold the common-directory stash lock when opting in.
pub fn start_with_stash(
    root: &str,
    expected: &IntegrationReview,
    action: IntegrationAction,
    auto_stash: bool,
) -> Result<IntegrationOutcome, GitError> {
    if action == IntegrationAction::Merge && super::stash::is_oid(&expected.target_ref) {
        return Err(error("Select a branch to merge"));
    }
    let current = review(root, &expected.target_ref)?;
    if current != *expected {
        return Err(error(
            "The reviewed branches changed; review the operation again",
        ));
    }
    if matches!(
        action,
        IntegrationAction::CherryPick | IntegrationAction::Revert
    ) {
        validate_single_commit(root, expected)?;
    }
    protect_ignored_files(root, expected, action)?;
    let path = Path::new(root);
    let operation = match action {
        IntegrationAction::Merge => "Merge",
        IntegrationAction::Rebase => "Rebase",
        IntegrationAction::CherryPick => "Cherry-pick",
        IntegrationAction::Revert => "Revert",
    };
    let stash = if auto_stash {
        TemporaryStash::save(root, operation)?
    } else {
        let dirty =
            GitCommand::run_strict(&["status", "--porcelain=v1", "--untracked-files=no"], path)?;
        if !dirty.is_empty() {
            return Err(error("Commit or stash tracked changes before starting"));
        }
        None
    };
    // Keep the branch name in the merge commit instead of the raw object ID.
    let merge_message = if let Some(name) = expected.target_ref.strip_prefix("refs/heads/") {
        format!("Merge branch '{name}'")
    } else if let Some(name) = expected.target_ref.strip_prefix("refs/remotes/") {
        format!("Merge remote-tracking branch '{name}'")
    } else {
        String::new()
    };
    let args: &[&str] = match action {
        IntegrationAction::CherryPick | IntegrationAction::Revert => &[
            "--no-replace-objects",
            if action == IntegrationAction::CherryPick {
                "cherry-pick"
            } else {
                "revert"
            },
            "--no-edit",
            &expected.target_oid,
        ],
        IntegrationAction::Merge => &merge_args("--ff", &merge_message, &expected.target_oid),
        IntegrationAction::Rebase => &rebase_args("--no-rebase-merges", &expected.target_oid),
    };
    let run = || {
        if stash.is_some() && review(root, &expected.target_ref)? != *expected {
            return Err(error(
                "The reviewed branches changed while stashing. Review the operation again.",
            ));
        }
        GitCommand::run_integration(args, path).map(|_| ())
    };
    let failure = run().err();
    finish(root, operation, failure, stash)
}

fn finish(
    root: &str,
    operation: &str,
    failure: Option<GitError>,
    stash: Option<TemporaryStash>,
) -> Result<IntegrationOutcome, GitError> {
    let mut state = inspect(root).map_err(|_| {
        error(if stash.is_some() {
            "Git ran, but its state could not be read. Check the GitGui stash before continuing."
        } else {
            "Git ran, but its resulting state could not be read. Refresh before continuing."
        })
    })?;
    let stash_issue = if let Some(stash) = stash {
        let issue = stash
            .finish(root, operation, state.as_ref(), failure.is_none())
            .err();
        if issue.is_some() && state.is_none() {
            // Stash conflicts belong to the worktree, not a finished merge/rebase.
            state = inspect(root)?;
        }
        issue
    } else {
        None
    };
    Ok(IntegrationOutcome {
        state,
        failure,
        stash_issue,
    })
}

/// Recover only the kind of operation observed by the user.
pub fn recover(
    root: &str,
    expected: IntegrationKind,
    action: RecoveryAction,
) -> Result<IntegrationOutcome, GitError> {
    let state = inspect(root)?.ok_or_else(|| error("No integration operation is in progress"))?;
    if state.kind != expected || expected == IntegrationKind::Unknown {
        return Err(error(
            "The Git operation changed; refresh and review it again",
        ));
    }
    if action == RecoveryAction::Continue && !state.unresolved_paths.is_empty() {
        return Err(error(
            "Resolve and stage all conflicted files before continuing",
        ));
    }
    let (verb, label) = match expected {
        IntegrationKind::Merge => ("merge", "Merge"),
        IntegrationKind::Rebase => ("rebase", "Rebase"),
        IntegrationKind::CherryPick => ("cherry-pick", "Cherry-pick"),
        IntegrationKind::Revert => ("revert", "Revert"),
        IntegrationKind::Unknown => unreachable!(),
    };
    let option = match action {
        RecoveryAction::Continue => "--continue",
        RecoveryAction::Abort => "--abort",
        RecoveryAction::Skip if expected == IntegrationKind::Rebase => "--skip",
        RecoveryAction::Skip => return Err(error("Skip is only available during a rebase")),
    };
    // Git removes operation metadata on success. Capture ownership first.
    let (stash, issue) = match TemporaryStash::pending(root, &expected) {
        Ok(stash) => (stash, None),
        Err(issue) => (None, Some(issue)),
    };
    let failure = GitCommand::run_integration(&[verb, option], Path::new(root)).err();
    let operation = if action == RecoveryAction::Abort {
        "Abort"
    } else {
        label
    };
    let mut outcome = finish(root, operation, failure, stash)?;
    outcome.stash_issue = outcome.stash_issue.or(issue);
    Ok(outcome)
}

/// Review the configured upstream as an explicit destination; never infer a
/// destination from a cached remote-tracking tip.
pub fn review_rewrite_push(root: &str) -> Result<RewritePushReview, GitError> {
    let path = Path::new(root);
    if inspect(root)?.is_some() {
        return Err(error("Finish the current Git operation before pushing"));
    }
    let current_ref =
        symbolic_head(path)?.ok_or_else(|| error("The current checkout is not on a branch"))?;
    let name = current_ref
        .strip_prefix("refs/heads/")
        .ok_or_else(|| error("The current checkout is not on a branch"))?;
    let local_oid = GitCommand::run_strict(&["rev-parse", "--verify", "HEAD^{commit}"], path)?
        .trim()
        .to_owned();
    let config = GitCommand::run_strict(
        &[
            "for-each-ref",
            "--format=%(upstream:remotename)%00%(upstream:remoteref)",
            &current_ref,
        ],
        path,
    )?;
    let (remote, destination_ref) = config
        .trim_end_matches(['\r', '\n'])
        .split_once('\0')
        .ok_or_else(|| error("Configure an upstream branch before reviewing a rewrite push"))?;
    // Git's upstream atom reports only the first of multiple merge entries.
    if remote.is_empty()
        || remote.starts_with('-')
        || remote == "."
        || !destination_ref.starts_with("refs/heads/")
        || upstream_setting(path, name, "merge")? != destination_ref
    {
        return Err(error(
            "Configure an unambiguous remote upstream branch before pushing",
        ));
    }
    GitCommand::run(&["check-ref-format", destination_ref], Some(path))?;
    // Never send the URL to the client: it may contain credentials.
    let urls = GitCommand::run_strict(&["remote", "get-url", "--push", "--all", remote], path)
        .map_err(|_| error("Unable to resolve the push destination"))?;
    let urls: Vec<_> = urls.lines().collect();
    if urls.len() != 1 || urls[0].is_empty() {
        return Err(error("The remote must have exactly one push destination"));
    }
    let fetch_urls = GitCommand::run_strict(&["remote", "get-url", "--all", remote], path)
        .map_err(|_| error("Unable to resolve the fetch destination"))?;
    let fetch_urls: Vec<_> = fetch_urls.lines().collect();
    if fetch_urls.len() != 1 || fetch_urls[0] != urls[0] {
        return Err(error(
            "Rewrite push requires matching, unambiguous fetch and push destinations",
        ));
    }
    let destination_fingerprint = format!("{:x}", Sha256::digest(urls[0].as_bytes()));
    let advertised = GitCommand::run_strict(
        &[
            "ls-remote",
            "--refs",
            "--exit-code",
            remote,
            destination_ref,
        ],
        path,
    )
    .map_err(|_| {
        error("Could not read the destination branch; check access and remote configuration")
    })?;
    let mut lines = advertised.lines();
    let (remote_oid, found_ref) = lines
        .next()
        .and_then(|line| line.split_once('\t'))
        .ok_or_else(|| error("The remote branch was not found"))?;
    if lines.next().is_some() || found_ref != destination_ref || !super::stash::is_oid(remote_oid) {
        return Err(error("The remote returned an invalid branch tip"));
    }
    let exclude = format!("^{local_oid}");
    let shallow = GitCommand::run_strict(&["rev-parse", "--is-shallow-repository"], path)?;
    let commits_removed = if shallow.trim() == "false" {
        GitCommand::run_strict(&["rev-list", "--count", remote_oid, &exclude], path)
            .ok()
            .and_then(|count| count.trim().parse::<u32>().ok())
    } else {
        None
    };
    Ok(RewritePushReview {
        current_ref,
        local_oid,
        remote: remote.to_owned(),
        destination_ref: destination_ref.to_owned(),
        remote_oid: remote_oid.to_owned(),
        destination_fingerprint,
        commits_removed,
    })
}

/// Git atomically checks the remote tip against the exact value reviewed.
pub fn push_rewrite(root: &str, expected: &RewritePushReview) -> Result<(), GitError> {
    let current = review_rewrite_push(root)?;
    if current != *expected {
        return Err(error(
            "The branch or push destination changed; review the push again",
        ));
    }
    let lease = format!(
        "--force-with-lease={}:{}",
        expected.destination_ref, expected.remote_oid
    );
    let refspec = format!("{}:{}", expected.local_oid, expected.destination_ref);
    GitCommand::run_integration(
        &[
            "push",
            "--no-mirror",
            "--no-follow-tags",
            "--recurse-submodules=no",
            &lease,
            &expected.remote,
            &refspec,
        ],
        Path::new(root),
    )
    .map(|_| ())
    .map_err(|_| {
        error("Push could not be confirmed; refresh and review the remote before retrying")
    })
}
