use super::command::{error, git_command, GitCommand, GitError};
use super::integration::{merge_args, rebase_args};
pub use super::tag_operations::{fetch, push};
use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
};

pub fn init_repository(
    root: &str,
    initial_branch: Option<&str>,
    initialize_lfs: bool,
) -> Result<(), GitError> {
    let mut init_args = vec!["init".to_string()];
    if let Some(initial_branch) = initial_branch {
        init_args.push("--initial-branch".to_string());
        init_args.push(initial_branch.to_string());
    }
    GitCommand::run_owned(&init_args, Some(Path::new(root)))?;

    if initialize_lfs {
        GitCommand::run(&["lfs", "install", "--local"], Some(Path::new(root)))?;
    }

    Ok(())
}

fn update_index_paths(
    root: &Path,
    command: &[&str],
    status: &super::repository::RepositoryStatus,
    paths: &[String],
    unstage: bool,
) -> Result<(), GitError> {
    use std::collections::HashSet;
    let mut requested = paths.iter().map(String::as_str).collect::<HashSet<_>>();
    let mut selected = HashSet::new();
    let mut skipped = HashSet::new();
    for file in &status.changed_files {
        let side = if unstage {
            &file.index_status
        } else {
            &file.worktree_status
        };
        if side == "." {
            continue;
        }
        let path = file.path.as_str();
        let target =
            if !(unstage && file.is_unmerged()) && (paths.is_empty() || requested.remove(path)) {
                if !unstage && file.is_unmerged() {
                    super::conflict::check_before_staging(root, path)?;
                }
                &mut selected
            } else {
                &mut skipped
            };
        target.insert(path);
        // Restoring just the destination leaves a deletion staged.
        if unstage && file.index_status == "R" {
            if let Some(from) = &file.original_path {
                target.insert(from.as_str());
            }
        }
    }
    // A previous queued mutation can already have staged or stashed a file.
    // Only accept exact index entries as no-ops, never pass them to git add.
    if !unstage && !requested.is_empty() {
        let tracked = GitCommand::run_strict(&["ls-files", "--cached", "-z"], root)?;
        for path in tracked.split_terminator('\0') {
            requested.remove(path);
        }
        if selected.is_empty() && requested.is_empty() {
            return Ok(());
        }
    }
    if selected.is_empty() || !requested.is_empty() {
        return Err(error(
            "The selected changes moved. Refresh and select the files again.",
        ));
    }
    // Even a literal pathspec recursively matches descendants. A file replaced
    // by a directory must never include an unselected file in the next commit.
    let overlaps = |path: &str, paths: &HashSet<&str>| {
        path.match_indices('/')
            .any(|(i, _)| paths.contains(&path[..i]))
    };
    if skipped.iter().any(|path| overlaps(path, &selected))
        || selected.iter().any(|path| overlaps(path, &skipped))
    {
        return Err(error(
            "Select the replaced file and its nested changes together.",
        ));
    }

    // One literal, NUL-delimited request also works for selections too large
    // for Windows argv. Never split one selection into partial mutations.
    let mut args = vec!["--literal-pathspecs"];
    args.extend_from_slice(command);
    args.extend(["--pathspec-from-file=-", "--pathspec-file-nul"]);
    // A selected ancestor already covers the descendants. Passing both can
    // cause restore to reject a child after matching its parent in HEAD.
    let input = selected
        .iter()
        .filter(|path| !overlaps(path, &selected))
        .flat_map(|path| path.bytes().chain([0]))
        .collect::<Vec<_>>();
    GitCommand::run_with_stdin(&args, Some(root), &input).map(|_| ())
}

pub fn stage(root: &str, paths: &[String]) -> Result<(), GitError> {
    let path = Path::new(root);
    if paths.is_empty() {
        if !GitCommand::run(&["ls-files", "--unmerged", "-z"], Some(path))?.is_empty() {
            return Err(error(
                "Review and stage resolved files individually before staging all changes.",
            ));
        }
        return GitCommand::run(&["add", "--all"], Some(path)).map(|_| ());
    }
    let status = super::repository::load_repository_status_from_root(root)?;
    update_index_paths(path, &["add"], &status, paths, false)
}

pub fn unstage(root: &str, paths: &[String]) -> Result<(), GitError> {
    let root = Path::new(root);
    let status = super::repository::tracked_status(root)?;
    let command: &[&str] = if status.head_oid.is_some() {
        &["restore", "--staged"]
    } else {
        &["rm", "--cached", "--force"]
    };
    update_index_paths(root, command, &status, paths, true)
}

/// The explicit shortcut must never expand an existing partial selection.
pub fn stage_all_and_commit(root: &str, message: &str) -> Result<(), GitError> {
    if super::integration::inspect(root)?.is_some() {
        return Err(error(
            "Finish the current Git operation before committing all changes.",
        ));
    }
    let status = super::repository::tracked_status(Path::new(root))?;
    if status
        .changed_files
        .iter()
        .any(|file| file.index_status != ".")
    {
        return Err(error(
            "The staged selection changed. Review it before committing.",
        ));
    }
    stage(root, &[])?;
    commit(root, message).map_err(|mut error| {
        error.message =
            "Git staged your changes but could not commit them. Review the staged files.".into();
        error
    })
}

pub fn commit(root: &str, message: &str) -> Result<(), GitError> {
    GitCommand::run_with_stdin(
        &["commit", "--file=-"],
        Some(Path::new(root)),
        message.as_bytes(),
    )
    .map(|_| ())
}

fn fetch_upstream(path: &Path, remote: &str, refspec: &str) -> Result<(), GitError> {
    GitCommand::run(
        &[
            "fetch",
            "--no-tags",
            "--no-prune",
            "--no-recurse-submodules",
            "--",
            remote,
            refspec,
        ],
        Some(path),
    )
    .map(|_| ())
}

pub fn pull(root: &str) -> Result<(), GitError> {
    let path = Path::new(root);
    let status = super::repository::tracked_status(path)?;
    let branch = status
        .current_branch
        .as_deref()
        .ok_or_else(|| error("Switch to a local branch before pulling."))?;
    let head = status
        .head_oid
        .as_deref()
        .ok_or_else(|| error("Check out a remote branch to start from its history."))?;
    if super::integration::inspect(root)?.is_some() {
        return Err(error("Finish the current Git operation before pulling."));
    }
    let (remote, upstream) = branch_sync_config(root, &format!("refs/heads/{branch}"), head)?;
    let config = |key: &str| match GitCommand::run_strict(&["config", "--get", key], path) {
        Ok(value) => Ok(Some(value.trim().to_ascii_lowercase())),
        Err(error) if error.status == Some(1) => Ok(None),
        Err(error) => Err(error),
    };
    let rebase = match config(&format!("branch.{branch}.rebase"))? {
        Some(value) => Some(value),
        None => config("pull.rebase")?,
    };
    let rebase_mode = match rebase.as_deref() {
        None | Some("false" | "no" | "off" | "0") => None,
        Some("true" | "yes" | "on" | "1" | "") => Some("--no-rebase-merges"),
        Some("merges" | "m") => Some("--rebase-merges"),
        _ => {
            return Err(error(
                "This pull strategy requires an interactive Git session.",
            ))
        }
    };
    let fast_forward = match config("pull.ff")? {
        None if rebase_mode.is_none() => config("merge.ff")?,
        configured => configured,
    };
    let ff = match fast_forward.as_deref() {
        Some("only") => "--ff-only",
        Some("false" | "no" | "off" | "0") => "--no-ff",
        None | Some("true" | "yes" | "on" | "1" | "") => "--ff",
        _ => {
            return Err(error(
                "Check the pull.ff and merge.ff settings for this repository.",
            ))
        }
    };

    // Fetch once, then check the exact tree before Git can write ignored files.
    // The branch can change while a remote fetch waits for credentials.
    fetch_upstream(path, &remote, &upstream).map_err(|_| {
        error("Could not fetch the upstream branch. Check the remote, branch name and credentials.")
    })?;
    let fetched = GitCommand::run_strict(&["rev-parse", "--verify", "FETCH_HEAD^{commit}"], path)?;
    let target = fetched.trim();
    if !super::stash::is_oid(target) {
        return Err(error("Could not verify the fetched commit."));
    }
    verify_checkout(root, head, Some(branch))?;
    // Even when the upstream is already contained in HEAD, a plain rebase
    // can flatten local merges. A pull with nothing incoming must be a no-op.
    if head == target || is_ancestor(path, target, head)? {
        return Ok(());
    }
    if let Some(mode) = rebase_mode.filter(|_| ff != "--ff-only") {
        super::integration::check_rebase_collisions(root, head, target)?;
        return GitCommand::run_integration(&rebase_args(mode, target), path).map(|_| ());
    }
    super::integration::check_ignored_collisions(root, head, target)?;
    let name = upstream.strip_prefix("refs/heads/").unwrap_or(&upstream);
    let message = format!("Merge branch '{name}' from {remote} into {branch}");
    GitCommand::run_integration(&merge_args(ff, &message, target), path).map(|_| ())
}

pub(super) fn symbolic_head(path: &Path) -> Result<Option<String>, GitError> {
    match GitCommand::run_strict(&["symbolic-ref", "--quiet", "HEAD"], path) {
        Ok(reference) => Ok(Some(reference.trim_end_matches(['\r', '\n']).to_owned())),
        Err(error) if error.status == Some(1) => Ok(None),
        Err(error) => Err(error),
    }
}

/// A delayed stash confirmation must never move edits from a different checkout.
pub fn verify_checkout(
    root: &str,
    expected_head: &str,
    expected_branch: Option<&str>,
) -> Result<(), GitError> {
    let path = Path::new(root);
    let current = symbolic_head(path)?;
    let head = GitCommand::run_strict(&["rev-parse", "--verify", "HEAD"], path)?;
    if current != expected_branch.map(|name| format!("refs/heads/{name}"))
        || head.trim() != expected_head
    {
        return Err(error(
            "The checkout changed. Review your changes and try again.",
        ));
    }
    Ok(())
}

/// Revision parsing can resolve an absent refs/heads/foo via refs/tags/refs/heads/foo.
pub(super) fn exact_ref_oid(path: &Path, reference: &str) -> Result<String, GitError> {
    let oid = GitCommand::run_strict(&["show-ref", "--verify", "--hash", "--", reference], path)?;
    let oid = oid.trim_end_matches(['\r', '\n']);
    if !super::stash::is_oid(oid) {
        return Err(error("Git returned an invalid reference target."));
    }
    Ok(oid.to_owned())
}

pub(super) fn upstream_setting(path: &Path, name: &str, suffix: &str) -> Result<String, GitError> {
    let key = format!("branch.{name}.{suffix}");
    let raw =
        GitCommand::run_strict(&["config", "--null", "--get-all", &key], path).map_err(|_| {
            error("This branch has no upstream. Push it first or check out a remote branch.")
        })?;
    raw.strip_suffix('\0')
        .filter(|value| !value.is_empty() && !value.contains(['\0', '\r', '\n']))
        .map(str::to_owned)
        .ok_or_else(|| error("The branch upstream configuration is ambiguous."))
}

fn branch_sync_config(
    root: &str,
    branch_ref: &str,
    expected_oid: &str,
) -> Result<(String, String), GitError> {
    let path = Path::new(root);
    let name = branch_ref
        .strip_prefix("refs/heads/")
        .filter(|name| !name.is_empty())
        .ok_or_else(|| error("Select a local branch."))?;
    GitCommand::run(&["check-ref-format", branch_ref], Some(path))?;
    if !super::stash::is_oid(expected_oid) {
        return Err(error("Invalid branch commit."));
    }
    match GitCommand::run(&["symbolic-ref", "--quiet", branch_ref], Some(path)) {
        Ok(_) => return Err(error("Symbolic branch refs are not supported.")),
        Err(error) if error.status == Some(1) => {}
        Err(error) => return Err(error),
    }
    if exact_ref_oid(path, branch_ref)? != expected_oid {
        return Err(error("The selected branch moved. Refresh and try again."));
    }
    if !is_literal_commit(root, expected_oid)? {
        return Err(error("Invalid branch commit."));
    }
    let remote = upstream_setting(path, name, "remote")?;
    let upstream = upstream_setting(path, name, "merge")?;
    if !upstream.starts_with("refs/heads/")
        || GitCommand::run(&["check-ref-format", &upstream], Some(path)).is_err()
    {
        return Err(error("The branch upstream is not a valid branch."));
    }
    if remote != "."
        && !GitCommand::run_strict(&["remote"], path)?
            .lines()
            .any(|value| value == remote)
    {
        return Err(error("The configured upstream remote does not exist."));
    }
    Ok((remote, upstream))
}

pub fn pull_branch(root: &str, branch_ref: &str, expected_oid: &str) -> Result<(), GitError> {
    let (remote, upstream) = branch_sync_config(root, branch_ref, expected_oid)?;
    let path = Path::new(root);
    if symbolic_head(path)?.as_deref() == Some(branch_ref) {
        return Err(error(
            "The selected branch is now checked out. Refresh and try again.",
        ));
    }
    // Git checks all worktrees and rejects non-fast-forward updates to this ref.
    let refspec = format!("{upstream}:{branch_ref}");
    fetch_upstream(path, &remote, &refspec)
}

pub fn push_branch(root: &str, branch_ref: &str, expected_oid: &str) -> Result<(), GitError> {
    let (remote, upstream) = branch_sync_config(root, branch_ref, expected_oid)?;
    let refspec = format!("{expected_oid}:{upstream}");
    GitCommand::run(
        &[
            "push",
            "--porcelain",
            "--no-follow-tags",
            "--",
            &remote,
            &refspec,
        ],
        Some(Path::new(root)),
    )
    .map(|_| ())
}

pub fn list_local_branches(root: &str) -> Result<Vec<String>, GitError> {
    let output = GitCommand::run_strict(
        &["for-each-ref", "--format=%(refname:strip=2)", "refs/heads"],
        Path::new(root),
    )?;
    Ok(output
        .lines()
        .filter(|name| !name.is_empty())
        .map(ToOwned::to_owned)
        .collect())
}

pub fn validate_branch_name(root: &str, name: &str) -> Result<(), GitError> {
    let literal = GitCommand::run_strict(&["check-ref-format", "--branch", name], Path::new(root))?;
    if literal.trim_end_matches(['\r', '\n']) != name {
        return Err(error("Use a literal branch name, not a checkout alias."));
    }
    Ok(())
}

pub fn create_branch(
    root: &str,
    name: &str,
    start_point: Option<&str>,
    checkout: bool,
) -> Result<(), GitError> {
    validate_branch_name(root, name)?;
    let mut args = if checkout {
        vec![
            "switch".to_string(),
            "--no-overwrite-ignore".to_string(),
            "--create".to_string(),
            name.to_string(),
        ]
    } else {
        vec!["branch".to_string(), name.to_string()]
    };
    if let Some(start_point) = start_point {
        // A remote-tracking ref is selected specifically to establish its upstream,
        // even when branch.autoSetupMerge is disabled in the user's Git config.
        if start_point.starts_with("refs/remotes/") {
            args.insert(1, "--track".to_string());
        }
        args.push(start_point.to_string());
    }
    GitCommand::run_owned(&args, Some(Path::new(root))).map(|_| ())
}

pub fn switch_branch(root: &str, name: &str, merge: bool) -> Result<(), GitError> {
    validate_branch_name(root, name)?;
    let mut args = vec![
        "switch".to_string(),
        "--no-overwrite-ignore".to_string(),
        "--no-guess".to_string(),
    ];
    if merge {
        args.push("--merge".to_string());
    }
    args.push(name.to_string());
    GitCommand::run_owned(&args, Some(Path::new(root))).map(|_| ())
}

pub(super) fn object_id_len(root: &str) -> Result<usize, GitError> {
    let format = GitCommand::run_strict(&["rev-parse", "--show-object-format"], Path::new(root))?;
    match format.trim_end_matches(['\r', '\n']) {
        "sha1" => Ok(40),
        "sha256" => Ok(64),
        _ => Err(error("Unknown Git object format.")),
    }
}

// Git accepts a 40-digit abbreviation in a SHA-256 repository.
pub(super) fn is_full_oid(root: &str, oid: &str) -> Result<bool, GitError> {
    Ok(super::stash::is_oid(oid)
        && oid.bytes().any(|byte| byte != b'0')
        && oid.len() == object_id_len(root)?)
}

pub(super) fn is_literal_commit(root: &str, oid: &str) -> Result<bool, GitError> {
    let kind = GitCommand::run_strict(
        &["--no-replace-objects", "cat-file", "-t", oid],
        Path::new(root),
    )?;
    Ok(kind.trim_end_matches(['\r', '\n']) == "commit")
}

pub fn checkout_commit(root: &str, commit: &str) -> Result<(), GitError> {
    if !is_full_oid(root, commit)? {
        return Err(error("A full commit object ID is required"));
    }
    if !is_literal_commit(root, commit)? {
        return Err(error("The selected object is not a commit"));
    }
    GitCommand::run(
        &["switch", "--no-overwrite-ignore", "--detach", commit],
        Some(Path::new(root)),
    )
    .map(|_| ())
}

pub fn create_worktree(root: &str, source: &str, name: Option<&str>) -> Result<(), GitError> {
    let remote = source.starts_with("refs/remotes/");
    let local = source.strip_prefix("refs/heads/");
    let suffix = if remote {
        let name = name.ok_or_else(|| error("A local branch name is required"))?;
        validate_branch_name(root, name)?;
        name
    } else if let Some(branch) = local {
        validate_branch_name(root, branch)?;
        branch
    } else if is_full_oid(root, source)? {
        &source[..8]
    } else {
        return Err(error("A branch ref or full commit ID is required"));
    };
    if local.is_some() || remote {
        GitCommand::run(
            &["show-ref", "--verify", "--quiet", source],
            Some(Path::new(root)),
        )?;
    } else if !is_literal_commit(root, source)? {
        return Err(error("The selected object is not a commit"));
    }
    let metadata = super::repository_identity::resolve_repository_metadata(Path::new(root))
        .map_err(|_| error("Could not determine the main repository location"))?;
    let main = metadata
        .main_root
        .ok_or_else(|| error("The main repository location is unavailable"))?;
    let parent = main
        .parent()
        .ok_or_else(|| error("The main repository has no parent directory"))?;
    let mut folder = main
        .file_name()
        .ok_or_else(|| error("The main repository has no folder name"))?
        .to_os_string();
    let suffix: String = suffix
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    folder.push(format!("-{suffix}"));
    // Distinct names such as feature/a and feature-a sanitize to the same folder.
    // Treat dangling links as occupied too. Git owns creation and the final check.
    let mut path = parent.join(&folder);
    let mut number = 2;
    loop {
        match std::fs::symlink_metadata(&path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
            Err(_) => return Err(error("Could not inspect the worktree destination")),
            Ok(_) => {
                let mut next = folder.clone();
                next.push(format!("-{number}"));
                path = parent.join(next);
                number += 1;
            }
        }
    }
    let path = path
        .to_str()
        .ok_or_else(|| error("The worktree path is not valid UTF-8"))?;
    // Windows canonicalization yields verbatim paths, which Git for Windows
    // does not consistently accept when creating a worktree.
    #[cfg(windows)]
    let git_path = if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        path.strip_prefix(r"\\?\").unwrap_or(path).to_owned()
    };
    #[cfg(not(windows))]
    let git_path = path.to_owned();
    let path = git_path.as_str();
    let args = if remote {
        vec!["worktree", "add", "--track", "-b", name.expect("validated name"), "--", path, source]
    } else if let Some(branch) = local {
        vec!["worktree", "add", "--", path, branch]
    } else {
        vec!["worktree", "add", "--detach", "--", path, source]
    };
    GitCommand::run(&args, Some(Path::new(root))).map(|_| ())
}

/// Create a lightweight tag at the exact commit reviewed in the graph.
pub fn create_tag(root: &str, name: &str, target: &str) -> Result<(), GitError> {
    if !is_full_oid(root, target)? {
        return Err(error("A tag target must be a full commit object ID"));
    }
    let reference = tag_reference(root, name)?;
    if !is_literal_commit(root, target)? {
        return Err(error("A graph tag must point directly to a commit"));
    }
    change_tag_refs(
        root,
        std::slice::from_ref(&reference),
        &format!("create {reference} {target}"),
        "create",
    )
}

/// Delete the exact unpeeled tag object reviewed by the client, atomically.
pub fn delete_tag(root: &str, name: &str, expected_object_id: &str) -> Result<(), GitError> {
    if !is_full_oid(root, expected_object_id)? {
        return Err(error("The reviewed tag must have a full object ID"));
    }
    let reference = tag_reference(root, name)?;
    change_tag_refs(
        root,
        std::slice::from_ref(&reference),
        &format!("delete {reference} {expected_object_id}"),
        "delete",
    )
}

fn tag_reference(root: &str, name: &str) -> Result<String, GitError> {
    if name.is_empty() || name.starts_with('-') || name.len() > 1024 {
        return Err(error("Invalid tag name"));
    }
    let reference = format!("refs/tags/{name}");
    GitCommand::run(&["check-ref-format", &reference], Some(Path::new(root)))?;
    Ok(reference)
}

pub(super) fn change_tag_refs(
    root: &str,
    references: &[String],
    command: &str,
    operation: &str,
) -> Result<(), GitError> {
    let invalid = |message: &str| error(format!("Could not {operation} tag: {message}"));
    let mut git = git_command();
    git.current_dir(root)
        .args(["update-ref", "--no-deref", "--stdin"]);
    update_refs(&mut git, command, invalid, || {
        if references.len() > 1 {
            // These batch replacements compare nonzero old IDs, so dangling
            // symrefs cannot pass prepare. Inspect other symrefs in one read.
            let refs = GitCommand::run(
                &[
                    "for-each-ref",
                    "--format=%(refname)%09%(symref)",
                    "refs/tags/",
                ],
                Some(Path::new(root)),
            )?;
            let names = references
                .iter()
                .map(String::as_str)
                .collect::<std::collections::HashSet<_>>();
            if refs
                .lines()
                .filter_map(|line| line.split_once('\t'))
                .any(|(name, target)| !target.is_empty() && names.contains(name))
            {
                return Err(invalid("symbolic tag refs cannot be modified"));
            }
        } else {
            for reference in references {
                match GitCommand::run(
                    &["symbolic-ref", "--quiet", "--no-recurse", reference],
                    Some(Path::new(root)),
                ) {
                    Ok(_) => return Err(invalid("symbolic tag refs cannot be modified")),
                    Err(error) if error.status == Some(1) => {}
                    Err(error) => return Err(error),
                }
            }
        }
        Ok(())
    })
}

// Git treats dangling symrefs as absent even for a no-deref create. Validate
// under the prepared ref locks before committing. Closing stdin aborts on any
// early return, and we must reap Git even if the validation failed.
pub(super) fn update_refs(
    git: &mut Command,
    command: &str,
    invalid: impl Fn(&'static str) -> GitError,
    validate: impl FnOnce() -> Result<(), GitError>,
) -> Result<(), GitError> {
    let mut child = git
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| invalid("could not start Git"))?;
    let result = (|| {
        let mut input = child
            .stdin
            .take()
            .ok_or_else(|| invalid("Git input is unavailable"))?;
        let mut output = BufReader::new(
            child
                .stdout
                .take()
                .ok_or_else(|| invalid("Git output is unavailable"))?,
        );
        let mut progress = |expected: &str, failure| {
            let mut line = String::new();
            output
                .read_line(&mut line)
                .map_err(|_| invalid("could not read Git progress"))?;
            if line != expected {
                return Err(invalid(failure));
            }
            Ok(())
        };
        writeln!(input, "start\n{command}\nprepare")
            .map_err(|_| invalid("could not prepare the ref transaction"))?;
        let stale = "the ref changed, already exists, or is locked. Refresh and try again.";
        progress("start: ok\n", stale)?;
        progress("prepare: ok\n", stale)?;
        validate()?;
        let failed = "could not commit the ref transaction";
        input.write_all(b"commit\n").map_err(|_| invalid(failed))?;
        progress("commit: ok\n", failed)
    })();
    let status = child.wait().map_err(|_| invalid("could not finish Git"))?;
    result?;
    if !status.success() {
        return Err(invalid("the ref transaction failed"));
    }
    Ok(())
}

/// Use a literal full ref: `check-ref-format --branch` accepts checkout aliases
/// such as @{-1}, which must never retarget a reviewed rename or deletion.
fn local_branch_ref(root: &str, name: &str) -> Result<String, GitError> {
    let reference = format!("refs/heads/{name}");
    if name.starts_with('-') {
        return Err(error("Invalid local branch name"));
    }
    GitCommand::run(&["check-ref-format", &reference], Some(Path::new(root)))?;
    Ok(reference)
}

fn verify_branch_tip(root: &str, reference: &str, expected_target: &str) -> Result<(), GitError> {
    if exact_ref_oid(Path::new(root), reference)? != expected_target {
        return Err(error(
            "This branch changed. Close the dialog and review it again.",
        ));
    }
    Ok(())
}

pub(super) fn reviewed_branch(
    root: &str,
    name: &str,
    expected_target: &str,
) -> Result<String, GitError> {
    let reference = local_branch_ref(root, name)?;
    verify_branch_tip(root, &reference, expected_target)?;
    Ok(reference)
}

mod branch_mutation;
pub(super) mod branch_recovery;
pub use branch_recovery::{restore_branch, DeletedBranch};
pub use branch_mutation::{delete_branch, rename_branch, BranchDeleteOutcome};
#[cfg(test)]
pub(super) use branch_mutation::before_next_branch_transaction;

pub(super) fn branch_is_merged(root: &str, reference: &str) -> Result<bool, GitError> {
    // Match Git's safe-delete rule: the resolved upstream, otherwise HEAD.
    // Exit status, rather than translated stderr, identifies ancestry.
    let path = Path::new(root);
    let upstream = GitCommand::run_strict(
        &["for-each-ref", "--format=%(upstream)", reference],
        path,
    )?;
    let upstream = upstream.trim_end_matches(['\r', '\n']);
    // Resolve literal refs before passing revisions to merge-base. Even a tag
    // named refs/heads/topic must never stand in for the branch being deleted.
    let tip = exact_ref_oid(path, reference)?;
    let base = if upstream.is_empty() {
        exact_ref_oid(path, "HEAD")?
    } else {
        match GitCommand::run(&["show-ref", "--verify", "--quiet", "--", upstream], Some(path)) {
            Ok(_) => exact_ref_oid(path, upstream)?,
            Err(e) if e.status == Some(1) => exact_ref_oid(path, "HEAD")?,
            Err(e) => return Err(e),
        }
    };
    is_ancestor(path, &tip, &base)
}

fn is_ancestor(root: &Path, reference: &str, base: &str) -> Result<bool, GitError> {
    match GitCommand::run(
        &["merge-base", "--is-ancestor", reference, base],
        Some(root),
    ) {
        Ok(_) => Ok(true),
        Err(error) if error.status == Some(1) => Ok(false),
        Err(error) => Err(error),
    }
}

pub fn stash_push(
    root: &str,
    message: Option<&str>,
    include_untracked: bool,
) -> Result<bool, GitError> {
    let paths = if include_untracked {
        "--untracked-files=normal"
    } else {
        "--untracked-files=no"
    };
    // A watcher snapshot can be stale by the time the dialog is submitted.
    if GitCommand::run(&["status", "--porcelain=v1", paths], Some(Path::new(root)))?.is_empty() {
        return Ok(false);
    }
    super::integration::check_stash_collisions(root)?;
    let mut args = vec!["stash".to_string(), "push".to_string()];
    if include_untracked {
        args.push("--include-untracked".to_string());
    }
    if let Some(message) = message {
        args.push("--message".to_string());
        args.push(message.to_string());
    }
    GitCommand::run_owned(&args, Some(Path::new(root))).map(|_| true)
}

pub fn stash_pop(root: &str) -> Result<(), GitError> {
    GitCommand::run(&["stash", "pop"], Some(Path::new(root))).map(|_| ())
}

#[cfg(test)]
mod branch_tests {
    use super::*;
    use crate::git::command::{test_git as git, test_repository};

    fn repository() -> tempfile::TempDir {
        let dir = test_repository("GitGui Test", "test@example.com");
        git(dir.path(), &["commit", "--allow-empty", "-qm", "base"]);
        dir
    }

    #[test]
    fn sha256_operations_reject_an_unambiguous_forty_digit_prefix() {
        let sandbox = tempfile::tempdir().unwrap();
        let repo = sandbox.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(
            &repo,
            &["init", "-q", "-b", "main", "--object-format=sha256"],
        );
        git(&repo, &["config", "user.name", "GitGui Test"]);
        git(&repo, &["config", "user.email", "test@example.com"]);
        git(&repo, &["commit", "--allow-empty", "-qm", "base"]);
        let root = repo.to_str().unwrap();
        let head = git(&repo, &["rev-parse", "HEAD"]);
        assert_eq!(head.len(), 64);
        let short = &head[..40];
        assert_eq!(git(&repo, &["rev-parse", "--verify", short]), head);
        assert!(checkout_commit(root, short).is_err());
        assert!(create_worktree(root, short, None).is_err());
        assert!(crate::git::integration::review(root, short).is_err());
        assert!(create_tag(root, "short", short).is_err());
        create_tag(root, "full", &head).unwrap();
        assert!(delete_tag(root, "full", short).is_err());
        assert_eq!(git(&repo, &["tag", "--list"]), "full");
        assert_eq!(git(&repo, &["branch", "--show-current"]), "main");
        assert!(!sandbox.path().join(format!("repo-{}", &head[..8])).exists());
        assert_eq!(
            crate::git::integration::review(root, &head)
                .unwrap()
                .target_oid,
            head
        );
        delete_tag(root, "full", &head).unwrap();
    }

    #[test]
    fn branch_and_tag_with_the_same_name_keep_their_literal_names() {
        let repo = repository();
        let root = repo.path().to_str().unwrap();
        git(repo.path(), &["tag", "main"]);
        assert_eq!(list_local_branches(root).unwrap(), vec!["main"]);
        let snapshot = super::super::repository::load_repository(root).unwrap();
        for name in ["refs/heads/main", "refs/tags/main"] {
            let item = snapshot.refs.iter().find(|item| item.name == name).unwrap();
            assert_eq!(item.short_name, "main");
        }
    }

    #[test]
    fn creates_worktrees_for_local_remote_and_commit_targets_beside_main() {
        let sandbox = tempfile::tempdir().unwrap();
        let main = sandbox.path().join("repo with spaces");
        std::fs::create_dir(&main).unwrap();
        git(&main, &["init", "-q", "-b", "main"]);
        git(&main, &["config", "user.name", "GitGui Test"]);
        git(&main, &["config", "user.email", "test@example.com"]);
        git(&main, &["commit", "--allow-empty", "-qm", "base"]);
        let tip = git(&main, &["rev-parse", "HEAD"]);
        let root = main.to_str().unwrap();
        git(&main, &["branch", "local/topic"]);
        create_worktree(root, "refs/heads/local/topic", None).unwrap();
        let local = sandbox.path().join("repo with spaces-local-topic");
        assert_eq!(git(&local, &["branch", "--show-current"]), "local/topic");
        assert!(create_worktree(root, "refs/heads/local/topic", None).is_err());
        git(&main, &["branch", "local-topic"]);
        create_worktree(root, "refs/heads/local-topic", None).unwrap();
        let other = sandbox.path().join("repo with spaces-local-topic-2");
        assert_eq!(git(&other, &["branch", "--show-current"]), "local-topic");
        assert_eq!(git(&local, &["branch", "--show-current"]), "local/topic");
        git(&main, &["remote", "add", "origin", "https://example.invalid/repo.git"]);
        git(&main, &["update-ref", "refs/remotes/origin/remote-topic", &tip]);
        git(&main, &["config", "branch.autoSetupMerge", "false"]);
        create_worktree(local.to_str().unwrap(), "refs/remotes/origin/remote-topic", Some("remote-topic")).unwrap();
        let remote = sandbox.path().join("repo with spaces-remote-topic");
        assert_eq!(git(&remote, &["branch", "--show-current"]), "remote-topic");
        assert_eq!(git(&remote, &["rev-parse", "--abbrev-ref", "@{upstream}"]), "origin/remote-topic");
        create_worktree(root, &tip, None).unwrap();
        let detached = sandbox.path().join(format!("repo with spaces-{}", &tip[..8]));
        assert_eq!(git(&detached, &["rev-parse", "HEAD"]), tip);
        assert_eq!(git(&detached, &["branch", "--show-current"]), "");
        assert!(create_worktree(root, "HEAD~1", None).is_err());
        assert!(create_worktree(root, "refs/heads/main", None).is_err());
    }

    #[test]
    fn checks_out_remote_tracking_branch_and_switches_local_branches() {
        let repo = repository();
        let root = repo.path().to_str().unwrap();
        let tip = git(repo.path(), &["rev-parse", "HEAD"]);
        git(repo.path(), &["remote", "add", "origin", "https://example.invalid/repo.git"]);
        git(repo.path(), &["update-ref", "refs/remotes/origin/feature/topic", &tip]);
        git(repo.path(), &["config", "branch.autoSetupMerge", "false"]);
        create_branch(root, "feature/topic", Some("refs/remotes/origin/feature/topic"), true).unwrap();
        assert_eq!(git(repo.path(), &["branch", "--show-current"]), "feature/topic");
        assert_eq!(git(repo.path(), &["rev-parse", "--abbrev-ref", "@{upstream}"]), "origin/feature/topic");
        switch_branch(root, "main", false).unwrap();
        assert_eq!(git(repo.path(), &["branch", "--show-current"]), "main");
        switch_branch(root, "feature/topic", false).unwrap();
        assert_eq!(git(repo.path(), &["branch", "--show-current"]), "feature/topic");
    }

    #[test]
    fn rename_preserves_tip_and_upstream_and_refuses_existing_names() {
        let repo = repository();
        let root = repo.path().to_str().unwrap();
        git(repo.path(), &["branch", "feature/old"]);
        git(
            repo.path(),
            &["branch", "--set-upstream-to=main", "feature/old"],
        );
        let tip = git(repo.path(), &["rev-parse", "HEAD"]);
        rename_branch(root, "feature/old", "feature/ny-æøå", &tip).unwrap();
        assert_eq!(git(repo.path(), &["rev-parse", "feature/ny-æøå"]), tip);
        assert_eq!(
            git(repo.path(), &["config", "branch.feature/ny-æøå.merge"]),
            "refs/heads/main"
        );
        assert!(rename_branch(root, "feature/ny-æøå", "main", &tip).is_err());
        assert_eq!(git(repo.path(), &["rev-parse", "main"]), tip);
        rename_branch(root, "main", "renamed-main", &tip).unwrap();
        assert_eq!(
            git(repo.path(), &["branch", "--show-current"]),
            "renamed-main"
        );
    }

    #[test]
    fn delete_requires_separate_force_for_unmerged_commits() {
        let repo = repository();
        let root = repo.path().to_str().unwrap();
        git(repo.path(), &["switch", "-c", "feature/unmerged"]);
        git(repo.path(), &["commit", "--allow-empty", "-qm", "unmerged"]);
        let tip = git(repo.path(), &["rev-parse", "HEAD"]);
        git(repo.path(), &["switch", "main"]);
        assert_eq!(
            delete_branch(root, "feature/unmerged", &tip, false).unwrap(),
            BranchDeleteOutcome::NotMerged
        );
        assert_eq!(git(repo.path(), &["rev-parse", "feature/unmerged"]), tip);
        assert_eq!(
            delete_branch(root, "feature/unmerged", &tip, true).unwrap(),
            BranchDeleteOutcome::Deleted
        );
        assert!(GitCommand::run(
            &["show-ref", "--verify", "refs/heads/feature/unmerged"],
            Some(repo.path())
        )
        .is_err());
        let main = git(repo.path(), &["rev-parse", "main"]);
        git(repo.path(), &["branch", "merged"]);
        assert_eq!(
            delete_branch(root, "merged", &main, false).unwrap(),
            BranchDeleteOutcome::Deleted
        );
    }

    #[test]
    fn deletion_matches_git_upstream_merge_rules() {
        let repo = repository();
        let root = repo.path().to_str().unwrap();
        git(repo.path(), &["switch", "-c", "feature"]);
        git(repo.path(), &["commit", "--allow-empty", "-qm", "new"]);
        let tip = git(repo.path(), &["rev-parse", "HEAD"]);
        git(repo.path(), &["branch", "published", "main"]);
        git(repo.path(), &["branch", "published\u{a0}"]);
        git(
            repo.path(),
            &["branch", "--set-upstream-to=published\u{a0}"],
        );
        git(repo.path(), &["switch", "main"]);
        assert_eq!(
            delete_branch(root, "feature", &tip, false).unwrap(),
            BranchDeleteOutcome::Deleted
        );
        git(repo.path(), &["branch", "feature", &tip]);
        git(repo.path(), &["config", "branch.feature.remote", "."]);
        git(
            repo.path(),
            &["config", "branch.feature.merge", "refs/heads/missing"],
        );
        assert_eq!(
            delete_branch(root, "feature", &tip, false).unwrap(),
            BranchDeleteOutcome::NotMerged
        );
    }

    #[test]
    fn reviewed_actions_reject_stale_tips_aliases_and_invalid_names() {
        let repo = repository();
        let root = repo.path().to_str().unwrap();
        let old = git(repo.path(), &["rev-parse", "HEAD"]);
        git(repo.path(), &["branch", "feature"]);
        let reference = reviewed_branch(root, "feature", &old).unwrap();
        git(repo.path(), &["commit", "--allow-empty", "-qm", "next"]);
        git(repo.path(), &["branch", "-f", "feature", "HEAD"]);
        assert!(verify_branch_tip(root, &reference, &old).is_err());
        assert!(rename_branch(root, "feature", "renamed", &old).is_err());
        assert!(delete_branch(root, "feature", &old, true).is_err());
        let tip = git(repo.path(), &["rev-parse", "feature"]);
        git(repo.path(), &["switch", "feature"]);
        git(repo.path(), &["switch", "main"]);
        assert_eq!(
            git(repo.path(), &["check-ref-format", "--branch", "@{-1}"]),
            "feature"
        );
        assert_eq!(git(repo.path(), &["rev-parse", "@{-1}"]), tip);
        assert!(rename_branch(root, "@{-1}", "renamed", &tip).is_err());
        assert!(rename_branch(root, "feature", "@{-1}", &tip).is_err());
        for name in [
            "@{-1}",
            "--all",
            "refs/remotes/origin/main",
            "bad..name",
            "bad name",
        ] {
            assert!(delete_branch(root, name, &tip, true).is_err());
        }
        assert!(rename_branch(root, "feature", "bad..name", &tip).is_err());
        assert_eq!(git(repo.path(), &["rev-parse", "feature"]), tip);
    }

    #[test]
    fn checked_out_branches_cannot_be_deleted_even_with_force() {
        let repo = repository();
        let root = repo.path().to_str().unwrap();
        let tip = git(repo.path(), &["rev-parse", "HEAD"]);
        assert!(delete_branch(root, "main", &tip, true).is_err());
        let linked = tempfile::tempdir().unwrap();
        let linked_path = linked.path().join("linked");
        git(
            repo.path(),
            &[
                "worktree",
                "add",
                "-b",
                "linked",
                linked_path.to_str().unwrap(),
            ],
        );
        for force in [false, true] {
            assert!(delete_branch(root, "linked", &tip, force).is_err());
        }
        assert_eq!(git(repo.path(), &["rev-parse", "linked"]), tip);
    }

    #[test]
    fn create_from_commit_respects_checkout_and_preserves_dirty_changes() {
        let repo = repository();
        let root = repo.path().to_str().unwrap();
        let base = git(repo.path(), &["rev-parse", "HEAD"]);
        git(repo.path(), &["commit", "--allow-empty", "-qm", "next"]);
        std::fs::write(repo.path().join("untracked.txt"), "keep me").unwrap();
        create_branch(root, "from-base", Some(&base), false).unwrap();
        assert_eq!(git(repo.path(), &["rev-parse", "from-base"]), base);
        assert_eq!(git(repo.path(), &["branch", "--show-current"]), "main");
        create_branch(root, "checkout-base", Some(&base), true).unwrap();
        assert_eq!(
            git(repo.path(), &["branch", "--show-current"]),
            "checkout-base"
        );
        assert_eq!(
            std::fs::read_to_string(repo.path().join("untracked.txt")).unwrap(),
            "keep me"
        );
        assert!(create_branch(root, "from-base", Some(&base), true).is_err());
        assert!(create_branch(root, "bad..name", Some(&base), false).is_err());
    }

    #[test]
    fn create_tag_uses_reviewed_commit_without_signing_checkout_or_overwrite() {
        let repo = repository();
        let root = repo.path().to_str().unwrap();
        let base = git(repo.path(), &["rev-parse", "HEAD"]);
        git(repo.path(), &["commit", "--allow-empty", "-qm", "next"]);
        let head = git(repo.path(), &["rev-parse", "HEAD"]);
        std::fs::write(repo.path().join("dirty file.txt"), "keep me").unwrap();
        let status = git(repo.path(), &["status", "--porcelain"]);
        git(repo.path(), &["config", "tag.gpgSign", "true"]);
        create_tag(root, "releases/v1.0.0", &base).unwrap();
        assert_eq!(
            git(repo.path(), &["rev-parse", "refs/tags/releases/v1.0.0"]),
            base
        );
        assert_eq!(git(repo.path(), &["rev-parse", "HEAD"]), head);
        assert_eq!(git(repo.path(), &["branch", "--show-current"]), "main");
        assert_eq!(git(repo.path(), &["status", "--porcelain"]), status);
        assert!(create_tag(root, "releases/v1.0.0", &head).is_err());
        assert_eq!(
            git(repo.path(), &["rev-parse", "refs/tags/releases/v1.0.0"]),
            base
        );
    }

    #[test]
    fn delete_tag_handles_lightweight_annotated_nested_and_non_commit_tags() {
        let repo = repository();
        let root = repo.path().to_str().unwrap();
        let head = git(repo.path(), &["rev-parse", "HEAD"]);
        git(repo.path(), &["config", "tag.gpgSign", "false"]);
        create_tag(root, "lightweight", &head).unwrap();
        git(
            repo.path(),
            &["tag", "-a", "annotated", "-m", "release", &head],
        );
        git(
            repo.path(),
            &[
                "tag",
                "-a",
                "nested",
                "-m",
                "nested release",
                "refs/tags/annotated",
            ],
        );
        let tree = git(repo.path(), &["rev-parse", "HEAD^{tree}"]);
        git(repo.path(), &["tag", "tree", &tree]);
        let blob = GitCommand::run_with_stdin(
            &["hash-object", "-w", "--stdin"],
            Some(repo.path()),
            b"blob tag",
        )
        .unwrap();
        git(repo.path(), &["tag", "blob", blob.trim()]);
        std::fs::write(repo.path().join("local.txt"), "keep me").unwrap();
        let status = git(repo.path(), &["status", "--porcelain"]);
        for name in ["nested", "annotated", "lightweight", "tree", "blob"] {
            let reference = format!("refs/tags/{name}");
            let object = git(repo.path(), &["rev-parse", &reference]);
            delete_tag(root, name, &object).unwrap();
            assert!(
                GitCommand::run(&["show-ref", "--verify", &reference], Some(repo.path())).is_err()
            );
        }
        assert_eq!(git(repo.path(), &["rev-parse", "HEAD"]), head);
        assert_eq!(git(repo.path(), &["status", "--porcelain"]), status);
        assert_eq!(git(repo.path(), &["branch", "--show-current"]), "main");
    }

    fn assert_symbolic_tags_preserved(repo: &Path, operation: impl Fn() -> Result<(), GitError>) {
        for destination in ["refs/heads/main", "refs/heads/missing"] {
            git(repo, &["symbolic-ref", "refs/tags/alias", destination]);
            assert!(operation().is_err());
            assert_eq!(
                git(repo, &["symbolic-ref", "--no-recurse", "refs/tags/alias"]),
                destination
            );
        }
    }

    #[test]
    fn delete_tag_rejects_replaced_annotations_stale_targets_and_symbolic_refs() {
        let repo = repository();
        let root = repo.path().to_str().unwrap();
        let head = git(repo.path(), &["rev-parse", "HEAD"]);
        git(repo.path(), &["config", "tag.gpgSign", "false"]);
        git(repo.path(), &["tag", "-a", "reviewed", "-m", "old", &head]);
        let reviewed = git(repo.path(), &["rev-parse", "refs/tags/reviewed"]);
        git(
            repo.path(),
            &["tag", "-f", "-a", "reviewed", "-m", "new", &head],
        );
        let replacement = git(repo.path(), &["rev-parse", "refs/tags/reviewed"]);
        assert_ne!(replacement, reviewed);
        for expected in [&reviewed, &head, "HEAD", &"0".repeat(40)] {
            assert!(delete_tag(root, "reviewed", expected).is_err());
            assert_eq!(
                git(repo.path(), &["rev-parse", "refs/tags/reviewed"]),
                replacement
            );
        }
        assert_symbolic_tags_preserved(repo.path(), || delete_tag(root, "alias", &head));
        for name in ["--all", "../heads/main", "bad name"] {
            assert!(delete_tag(root, name, &head).is_err());
        }
        assert_eq!(git(repo.path(), &["rev-parse", "HEAD"]), head);
    }

    #[test]
    fn create_tag_rejects_invalid_names_refs_and_non_commit_objects() {
        let repo = repository();
        let root = repo.path().to_str().unwrap();
        let head = git(repo.path(), &["rev-parse", "HEAD"]);
        for name in [
            "",
            "--force",
            "bad..name",
            "bad name",
            "bad\nname",
            "bad.lock",
            "../heads/main",
        ] {
            assert!(create_tag(root, name, &head).is_err(), "{name:?}");
        }
        let tree = git(repo.path(), &["rev-parse", "HEAD^{tree}"]);
        for target in ["HEAD", &head[..8], &"f".repeat(40), &tree] {
            assert!(
                create_tag(root, "invalid-target", target).is_err(),
                "{target}"
            );
        }
        assert_eq!(git(repo.path(), &["tag", "--list"]), "");
        assert_symbolic_tags_preserved(repo.path(), || create_tag(root, "alias", &head));
        assert!(GitCommand::run(
            &["show-ref", "--verify", "refs/heads/missing"],
            Some(repo.path())
        )
        .is_err());
    }
}
