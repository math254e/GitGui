//! Reviewed removal of registered linked worktrees. Git authorizes removal;
//! native cleanup completes partial filesystem deletion after unregistration.
//! Branch force never implies permission to discard worktree contents.
use super::{
    command::{error as invalid, GitCommand, GitError},
    integration::{git_path, inspect, with_temporary_stash},
    operations::{
        branch_is_merged, delete_branch, reviewed_branch, verify_checkout, BranchDeleteOutcome,
    },
    stash_selected::is_reparse,
};
use std::{fs, io, path::Path, thread, time::Duration};

#[derive(Debug)]
pub enum RemoveOutcome {
    NotMerged,
    Removed {
        branch_deleted: bool,
        warning: Option<String>,
    },
}

fn filesystem_error(error: io::Error) -> GitError {
    invalid(format!("Could not prepare worktree removal: {error}"))
}

fn is_link(metadata: &fs::Metadata) -> bool {
    // Junctions are reparse points too, even when not reported as symlinks.
    metadata.file_type().is_symlink() || is_reparse(metadata)
}

// A nested repository inside a tracked directory may be completely invisible
// to Git status. Never follow links while looking for its metadata.
fn inspect_directories(target: &Path, saving: bool) -> Result<(), GitError> {
    #[cfg(windows)]
    use std::os::windows::fs::MetadataExt;
    #[cfg(not(windows))]
    let _ = saving;

    let mut directories = vec![target.to_path_buf()];
    #[cfg(windows)]
    let mut junctions = Vec::new();
    while let Some(directory) = directories.pop() {
        for entry in fs::read_dir(&directory).map_err(filesystem_error)? {
            let entry = entry.map_err(filesystem_error)?;
            if entry.file_name().eq_ignore_ascii_case(".git") {
                if directory != target {
                    return Err(invalid(
                        "Move the nested repository out of this worktree before removing it.",
                    ));
                }
                continue;
            }
            #[cfg(not(windows))]
            if entry.file_type().map_err(filesystem_error)?.is_dir() {
                directories.push(entry.path());
            }
            #[cfg(windows)]
            let metadata = fs::symlink_metadata(entry.path()).map_err(filesystem_error)?;
            #[cfg(windows)]
            if is_link(&metadata) {
                // Directory junctions can report as symlinks in Rust while
                // Git follows them as directories. Handle every directory
                // reparse point without opening or traversing its target.
                if metadata.file_attributes() & 0x10 != 0 {
                    if saving {
                        return Err(invalid("Remove the directory link before stashing changes for worktree removal."));
                    }
                    let path = entry.path();
                    let relative = path
                        .strip_prefix(target)
                        .ok()
                        .and_then(Path::to_str)
                        .ok_or_else(|| {
                            invalid("The worktree contains an unsupported junction path.")
                        })?
                        .replace('\\', "/");
                    junctions.push((path, relative));
                }
            } else if metadata.is_dir() {
                directories.push(entry.path());
            }
        }
    }
    #[cfg(windows)]
    if !junctions.is_empty() {
        prepare_junctions_for_removal(target, junctions)?;
    }
    Ok(())
}

#[cfg(windows)]
fn prepare_junctions_for_removal(
    target: &Path,
    junctions: Vec<(std::path::PathBuf, String)>,
) -> Result<(), GitError> {
    use std::{collections::HashSet, os::windows::fs::MetadataExt};
    // Check before changing even ignored links. Git repeats its own clean,
    // registration, lock, and submodule checks in the subsequent removal.
    let status = GitCommand::run(
        &[
            "status",
            "--porcelain",
            "-z",
            "--untracked-files=all",
            "--ignore-submodules=none",
        ],
        Some(target),
    )?;
    if !status.is_empty() {
        return Err(invalid("This worktree contains modified or untracked files. Commit or stash them before removing it."));
    }
    let index = GitCommand::run(&["ls-files", "--stage", "-z"], Some(target))?;
    let git_dir = git_path(target, &["rev-parse", "--absolute-git-dir"])?;
    if index.split('\0').any(|entry| entry.starts_with("160000 "))
        || git_dir.join("modules").is_dir()
    {
        // Avoid changing links in submodules or handing their junctions to
        // Git's unsafe directory walk, including uninitialized gitlinks.
        return Err(invalid("Worktrees containing submodules and directory links cannot be removed. Remove the submodules before removing this worktree."));
    }
    let mut input = Vec::new();
    for (_, relative) in &junctions {
        input.extend_from_slice(relative.as_bytes());
        input.push(0);
    }
    let ignored = match GitCommand::run_with_stdin(
        &["check-ignore", "--stdin", "-z"],
        Some(target),
        &input,
    ) {
        Ok(output) => output,
        Err(error) if error.status == Some(1) => String::new(),
        Err(error) => return Err(error),
    };
    let ignored: HashSet<_> = ignored
        .split('\0')
        .filter(|path| !path.is_empty())
        .collect();
    if junctions
        .iter()
        .any(|(_, relative)| !ignored.contains(relative.as_str()))
    {
        return Err(invalid("This worktree contains a junction that is not ignored by Git. Remove that link before removing the worktree."));
    }
    for (path, _) in junctions {
        let parent = path
            .parent()
            .ok_or_else(|| invalid("Invalid worktree junction path."))?;
        let metadata = fs::symlink_metadata(&path).map_err(filesystem_error)?;
        if !is_link(&metadata)
            || metadata.file_attributes() & 0x10 == 0
            || !fs::canonicalize(parent)
                .map_err(filesystem_error)?
                .starts_with(target)
        {
            return Err(invalid(
                "A worktree junction changed. Review the worktree before removing it.",
            ));
        }
        // RemoveDirectoryW unlinks the junction itself, never its target.
        fs::remove_dir(&path).map_err(filesystem_error)?;
    }
    Ok(())
}

fn finish_directory_removal(path: &Path, reviewed_target: &Path) -> io::Result<()> {
    for attempt in 0..3 {
        let metadata = match fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };
        if is_link(&metadata) || fs::canonicalize(path)? != reviewed_target {
            return Err(io::Error::other("The worktree directory was replaced."));
        }
        match fs::symlink_metadata(path.join(".git")) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
            Ok(_) => return Err(io::Error::other("The folder still contains Git metadata.")),
        }
        // Native removal handles dangling junctions without following their
        // targets after Git's recursive directory walk could not finish.
        match fs::remove_dir_all(reviewed_target) {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error)
                if attempt < 2
                    && matches!(
                        error.kind(),
                        io::ErrorKind::DirectoryNotEmpty | io::ErrorKind::PermissionDenied
                    ) =>
            {
                thread::sleep(Duration::from_millis(100 * (attempt + 1)));
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!()
}

pub fn remove(
    root: &str,
    path: &str,
    expected_head: &str,
    expected_branch: Option<&str>,
    delete_branch_after: bool,
    force_branch: bool,
) -> Result<RemoveOutcome, GitError> {
    remove_with_stash(
        root,
        path,
        expected_head,
        expected_branch,
        delete_branch_after,
        force_branch,
        false,
    )
}

/// The caller must lock both worktrees and then the common directory.
pub fn remove_with_stash(
    root: &str,
    path: &str,
    expected_head: &str,
    expected_branch: Option<&str>,
    delete_branch_after: bool,
    force_branch: bool,
    stash_before: bool,
) -> Result<RemoveOutcome, GitError> {
    remove_reviewed(
        root,
        path,
        expected_head,
        expected_branch,
        delete_branch_after,
        force_branch,
        if stash_before {
            RemovalMode::Stash
        } else {
            RemovalMode::Standard
        },
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RemovalMode {
    Standard,
    Stash,
    VerifySaved,
}

// Git status and worktree remove both overlook edits under these index flags.
// A missing skip-worktree path is normal for a sparse checkout.
fn check_index(path: &Path, saving: bool) -> Result<(), GitError> {
    let index = GitCommand::run_strict(&["ls-files", "-v", "--stage", "-z"], path)?;
    for record in index.split_terminator('\0') {
        let (header, file) = record
            .split_once('\t')
            .ok_or_else(|| invalid("Git returned an incomplete worktree index entry."))?;
        let (flag, details) = header
            .split_once(' ')
            .ok_or_else(|| invalid("Git returned an incomplete worktree index entry."))?;
        if flag == "S" || flag.as_bytes().first().is_some_and(u8::is_ascii_lowercase) {
            if flag == "S"
                && fs::symlink_metadata(path.join(file))
                    .is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
            {
                continue;
            }
            return Err(invalid("Git may be hiding local edits. Review files marked assume-unchanged or skip-worktree before removal."));
        }
        if saving && details.starts_with("160000 ") {
            return Err(invalid(
                "Open this worktree and review its submodules before removing it.",
            ));
        }
    }
    Ok(())
}

// Two detached worktrees can have identical HEADs. Verify that the Git
// directory actually points back at this checkout before changing its index.
fn check_registration(current: &Path, target: &Path) -> Result<(), GitError> {
    let stale = || invalid("This folder is no longer the reviewed linked worktree.");
    let canonical_git_path = |dir: &Path, option: &str| {
        let path = git_path(dir, &["rev-parse", "--path-format=absolute", option])?;
        fs::canonicalize(path).map_err(|_| stale())
    };
    let common = canonical_git_path(current, "--git-common-dir")?;
    let git_dir = canonical_git_path(target, "--absolute-git-dir")?;
    let dot_git = target.join(".git");
    let backlink = git_dir.join("gitdir");
    if !fs::symlink_metadata(&dot_git).is_ok_and(|entry| entry.is_file() && !is_link(&entry))
        || git_dir.parent() != Some(common.join("worktrees").as_path())
        || canonical_git_path(target, "--git-common-dir")? != common
        || canonical_git_path(target, "--show-toplevel")? != target
        || !fs::symlink_metadata(&backlink)
            .is_ok_and(|entry| entry.is_file() && !is_link(&entry) && entry.len() <= 32768)
    {
        return Err(stale());
    }
    let raw = fs::read_to_string(backlink).map_err(|_| stale())?;
    if fs::canonicalize(git_dir.join(raw.trim_end_matches(['\r', '\n']))).map_err(|_| stale())?
        != dot_git
    {
        return Err(stale());
    }
    if git_dir
        .join("BISECT_START")
        .try_exists()
        .map_err(|_| stale())?
    {
        return Err(invalid(
            "Open this worktree and finish its Git operation before removing it.",
        ));
    }
    Ok(())
}

fn remove_reviewed(
    root: &str,
    path: &str,
    expected_head: &str,
    expected_branch: Option<&str>,
    delete_branch_after: bool,
    force_branch: bool,
    mode: RemovalMode,
) -> Result<RemoveOutcome, GitError> {
    if !Path::new(path).is_absolute() {
        return Err(invalid("Select the full path of a linked worktree."));
    }
    let target = fs::canonicalize(path).map_err(|_| {
        invalid("This worktree is no longer available. Review the worktree list again.")
    })?;
    let current =
        fs::canonicalize(root).map_err(|_| invalid("The repository is no longer available."))?;
    if target == current {
        return Err(invalid(
            "Switch to another worktree before removing this one.",
        ));
    }
    if is_link(
        &fs::symlink_metadata(path)
            .map_err(|_| invalid("The worktree path could not be checked."))?,
    ) {
        return Err(invalid(
            "Refusing to remove a worktree through a symbolic link.",
        ));
    }
    // NUL framing preserves spaces, newlines, and Git's unquoted path bytes.
    let listing =
        GitCommand::run_strict(&["worktree", "list", "--porcelain", "-z"], Path::new(root))?;
    let mut registered = None;
    for (index, record) in listing.split("\0\0").enumerate() {
        let fields: Vec<_> = record.split('\0').collect();
        let Some(registered_path) = fields
            .first()
            .and_then(|field| field.strip_prefix("worktree "))
        else {
            continue;
        };
        if fs::canonicalize(registered_path).ok().as_ref() != Some(&target) {
            continue;
        }
        if index == 0 {
            return Err(invalid("The main worktree cannot be removed."));
        }
        if fields
            .iter()
            .any(|field| *field == "locked" || field.starts_with("locked "))
        {
            return Err(invalid(
                "This worktree is locked. Unlock it before removing it.",
            ));
        }
        registered = Some((
            fields.iter().find_map(|field| field.strip_prefix("HEAD ")),
            fields
                .iter()
                .find_map(|field| field.strip_prefix("branch refs/heads/")),
            registered_path,
        ));
        break;
    }
    let Some((head, branch, registered_path)) = registered else {
        return Err(invalid(
            "This path is not a registered linked worktree of this repository.",
        ));
    };
    if head != Some(expected_head) || branch != expected_branch {
        return Err(invalid(
            "This worktree changed. Close the dialog and review it again.",
        ));
    }
    if delete_branch_after {
        let name = branch.ok_or_else(|| invalid("A detached worktree has no branch to delete."))?;
        let reference = reviewed_branch(root, name, expected_head)?;
        if !force_branch && !branch_is_merged(root, &reference)? {
            return Ok(RemoveOutcome::NotMerged);
        }
    }
    check_registration(&current, &target)?;
    verify_checkout(path, expected_head, expected_branch)?;
    if inspect(path)?.is_some() {
        return Err(invalid(
            "Open this worktree and finish or abort its Git operation before removing it.",
        ));
    }
    let status = GitCommand::run_strict(
        &[
            "status",
            "--porcelain=v1",
            "--no-renames",
            "-z",
            "--untracked-files=all",
            "--ignore-submodules=none",
            if mode != RemovalMode::Standard {
                "--ignored=matching"
            } else {
                "--ignored=no"
            },
        ],
        Path::new(path),
    )?;
    check_index(&target, mode == RemovalMode::Stash)?;
    if !status.is_empty() {
        if mode == RemovalMode::Standard {
            return Err(invalid("This worktree has local changes. Select Stash local changes before removing or open the worktree to review them."));
        }
        // Never import ignored credentials or recursively clean another repo.
        for record in status.split('\0') {
            if record.starts_with("!! ") {
                return Err(invalid("Ignored files cannot be stashed safely. Move them out of this worktree before removing it."));
            }
            if record.starts_with("?? ") && record.ends_with('/') {
                return Err(invalid(
                    "Move the nested repository out of this worktree before removing it.",
                ));
            }
        }
        if mode == RemovalMode::VerifySaved {
            return Err(invalid(
                "The worktree changed while stashing. Review the files before removing it.",
            ));
        }
        inspect_directories(&target, true)?;
        return with_temporary_stash(path, "Remove worktree", true, || {
            // Validate everything again after saving the changes. No --force.
            match remove_reviewed(
                root,
                path,
                expected_head,
                expected_branch,
                delete_branch_after,
                force_branch,
                RemovalMode::VerifySaved,
            )? {
                RemoveOutcome::NotMerged => Err(invalid(
                    "The branch merge state changed. Review the worktree again.",
                )),
                removed => Ok(removed),
            }
        })
        .map(|(outcome, _)| outcome);
    }
    inspect_directories(&target, false)?;
    // No --force: Git refuses modified/untracked files, locked worktrees, and
    // submodule cases that require force even after branch force was confirmed.
    if let Err(error) = GitCommand::run(&["worktree", "remove", "--", path], Some(Path::new(root)))
    {
        // Git removes its registration even when directory deletion fails.
        // Finish only the already-reviewed directory once Git accepted removal
        // and unregistered it. Dirty/locked-worktree refusals never reach this.
        let unregistered =
            GitCommand::run_strict(&["worktree", "list", "--porcelain", "-z"], Path::new(root))
                .map(|listing| {
                    !listing.split("\0\0").any(|record| {
                        record
                            .split('\0')
                            .next()
                            .and_then(|field| field.strip_prefix("worktree "))
                            == Some(registered_path)
                    })
                })
                .unwrap_or(false);
        if !unregistered {
            return Err(error);
        }
        if let Err(cleanup_error) = finish_directory_removal(Path::new(path), &target) {
            let branch_note = if branch.is_some() {
                " The branch was kept."
            } else {
                ""
            };
            return Ok(RemoveOutcome::Removed {
                branch_deleted: false,
                warning: Some(format!(
                    "Git unregistered the worktree, but filesystem cleanup did not finish at {path}.{branch_note} Close apps using this folder and review the remaining files before deleting it. {}",
                    cleanup_error
                ).trim().to_string()),
            });
        }
    }
    if !delete_branch_after {
        return Ok(RemoveOutcome::Removed {
            branch_deleted: false,
            warning: None,
        });
    }
    match delete_branch(root, branch.unwrap(), expected_head, force_branch) {
        Ok(BranchDeleteOutcome::Deleted) => Ok(RemoveOutcome::Removed { branch_deleted: true, warning: None }),
        Ok(BranchDeleteOutcome::DeletedWithWarning(message)) => Ok(RemoveOutcome::Removed {
            branch_deleted: true,
            warning: Some(format!("Worktree removed. {message}")),
        }),
        Ok(BranchDeleteOutcome::NotMerged) => Ok(RemoveOutcome::Removed {
            branch_deleted: false,
            warning: Some("Worktree removed; branch kept because its merge state changed. Review the branch before deleting it.".to_string()),
        }),
        Err(error) => Ok(RemoveOutcome::Removed {
            branch_deleted: false,
            warning: Some(format!("Worktree removed; branch deletion failed: {} {}", error.message, error.stderr).trim().to_string()),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::command::test_git as git;

    fn install_reference_hook(root: &str, body: &str) {
        let root = Path::new(root);
        let hooks = root.join(".git/hooks");
        fs::create_dir_all(&hooks).unwrap();
        git(root, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
        let hook = hooks.join("reference-transaction");
        fs::write(&hook, body).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    fn setup() -> (tempfile::TempDir, String, String, String) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("main");
        fs::create_dir(&root).unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        git(&root, &["config", "user.name", "Worktree Test"]);
        git(&root, &["config", "user.email", "worktree@example.test"]);
        git(&root, &["commit", "--allow-empty", "-qm", "base"]);
        let path = dir.path().join("linked tree [æ]");
        git(
            &root,
            &["worktree", "add", "-b", "feature", path.to_str().unwrap()],
        );
        let head = git(&root, &["rev-parse", "HEAD"]);
        (
            dir,
            root.to_str().unwrap().to_string(),
            path.to_str().unwrap().to_string(),
            head,
        )
    }

    mod branch_concurrency;

    #[test]
    fn remove_keeps_branch_unless_explicitly_selected() {
        for delete in [false, true] {
            let (_dir, root, path, head) = setup();
            let outcome = remove(&root, &path, &head, Some("feature"), delete, false).unwrap();
            assert!(
                matches!(outcome, RemoveOutcome::Removed { branch_deleted, warning: None } if branch_deleted == delete)
            );
            assert!(!Path::new(&path).exists());
            assert!(Path::new(&root).exists());
            assert_eq!(
                GitCommand::run(
                    &["show-ref", "--verify", "refs/heads/feature"],
                    Some(Path::new(&root))
                )
                .is_ok(),
                !delete
            );
        }
    }

    #[test]
    fn unmerged_confirmation_precedes_removal_and_branch_force_never_discards_files() {
        let (_dir, root, path, _) = setup();
        git(
            Path::new(&path),
            &["commit", "--allow-empty", "-qm", "unmerged"],
        );
        let head = git(Path::new(&path), &["rev-parse", "HEAD"]);
        assert!(matches!(
            remove(&root, &path, &head, Some("feature"), true, false).unwrap(),
            RemoveOutcome::NotMerged
        ));
        assert!(Path::new(&path).exists());
        let untracked = Path::new(&path).join("keep.txt");
        fs::write(&untracked, "keep me").unwrap();
        assert!(remove(&root, &path, &head, Some("feature"), true, true).is_err());
        assert_eq!(fs::read_to_string(&untracked).unwrap(), "keep me");
        fs::remove_file(&untracked).unwrap();
        assert!(matches!(
            remove(&root, &path, &head, Some("feature"), true, true).unwrap(),
            RemoveOutcome::Removed {
                branch_deleted: true,
                warning: None
            }
        ));
    }

    #[test]
    fn stash_and_remove_preserves_both_index_and_worktree_and_previous_stash() {
        let (_dir, root, path, head) = setup();
        let main = Path::new(&root);
        let linked = Path::new(&path);
        fs::write(main.join("prior"), "earlier changes").unwrap();
        git(main, &["stash", "push", "--include-untracked"]);
        let previous = git(main, &["rev-parse", "refs/stash"]);
        fs::write(main.join("untouched"), "main checkout").unwrap();
        fs::write(linked.join("new.txt"), "staged contents").unwrap();
        git(linked, &["add", "new.txt"]);
        fs::write(linked.join("new.txt"), "worktree contents").unwrap();
        fs::write(linked.join("notes.txt"), "untracked contents").unwrap();
        assert!(matches!(
            remove_with_stash(&root, &path, &head, Some("feature"), true, false, true).unwrap(),
            RemoveOutcome::Removed {
                branch_deleted: true,
                warning: None
            }
        ));
        assert!(!linked.exists());
        assert_eq!(git(main, &["rev-parse", "stash@{1}"]), previous);
        assert!(git(main, &["stash", "list", "-1"]).contains("GitGui: Remove worktree"));
        git(main, &["stash", "apply", "--index", "stash@{0}"]);
        assert_eq!(git(main, &["show", ":new.txt"]), "staged contents");
        assert_eq!(
            fs::read_to_string(main.join("new.txt")).unwrap(),
            "worktree contents"
        );
        assert_eq!(
            fs::read_to_string(main.join("notes.txt")).unwrap(),
            "untracked contents"
        );
        assert_eq!(
            fs::read_to_string(main.join("untouched")).unwrap(),
            "main checkout"
        );
    }

    #[test]
    fn removal_refuses_clean_paused_operations_before_stashing() {
        let (_dir, root, path, head) = setup();
        let linked = Path::new(&path);
        let git_dir = git(linked, &["rev-parse", "--absolute-git-dir"]);
        for marker in [
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "BISECT_START",
        ] {
            let file = Path::new(&git_dir).join(marker);
            fs::write(&file, format!("{head}\n")).unwrap();
            for save in [false, true] {
                let error =
                    remove_with_stash(&root, &path, &head, Some("feature"), false, false, save)
                        .unwrap_err();
                assert!(error.message.contains("Git operation"), "{error:?}");
                assert!(file.exists());
            }
            fs::remove_file(file).unwrap();
        }
        assert!(git(linked, &["stash", "list"]).is_empty());
    }

    #[test]
    fn stash_and_remove_keeps_ignored_files_and_nested_repositories() {
        let (_dir, root, path, head) = setup();
        let linked = Path::new(&path);
        fs::write(Path::new(&root).join(".git/info/exclude"), ".env\n").unwrap();
        fs::write(linked.join(".env"), "private").unwrap();
        fs::write(linked.join("keep.txt"), "work in progress").unwrap();
        let save = || remove_with_stash(&root, &path, &head, Some("feature"), false, false, true);
        let ignored = save().unwrap_err();
        assert!(ignored.message.contains("Ignored files"), "{ignored:?}");
        assert_eq!(fs::read_to_string(linked.join(".env")).unwrap(), "private");
        fs::remove_file(linked.join(".env")).unwrap();
        git(linked, &["init", "-q", "nested"]);
        fs::write(linked.join("nested/note.txt"), "inside").unwrap();
        let nested = save().unwrap_err();
        assert!(nested.message.contains("nested repository"), "{nested:?}");
        assert!(git(linked, &["stash", "list"]).is_empty());
        assert_eq!(
            fs::read_to_string(linked.join("nested/note.txt")).unwrap(),
            "inside"
        );
        assert_eq!(
            fs::read_to_string(linked.join("keep.txt")).unwrap(),
            "work in progress"
        );
    }

    #[test]
    fn a_repository_in_a_tracked_subdirectory_can_be_invisible_to_status() {
        let (_dir, root, path, _) = setup();
        let linked = Path::new(&path);
        fs::create_dir(linked.join("tracked")).unwrap();
        fs::write(linked.join("tracked/file"), "contents").unwrap();
        git(linked, &["add", "tracked"]);
        git(linked, &["commit", "-qm", "add tracked directory"]);
        let head = git(linked, &["rev-parse", "HEAD"]);
        git(linked, &["init", "-q", "tracked"]);
        assert!(git(linked, &["status", "--porcelain"]).is_empty());
        for save in [false, true] {
            let error = remove_with_stash(&root, &path, &head, Some("feature"), false, false, save)
                .unwrap_err();
            assert!(error.message.contains("nested repository"), "{error:?}");
            assert!(linked.join("tracked/.git").is_dir());
        }
    }

    #[test]
    fn hidden_tracked_edits_block_both_removal_modes() {
        for flag in ["--assume-unchanged", "--skip-worktree"] {
            let (_dir, root, path, _) = setup();
            let linked = Path::new(&path);
            fs::write(linked.join("hidden"), "base").unwrap();
            git(linked, &["add", "hidden"]);
            git(linked, &["commit", "-qm", "add tracked file"]);
            let head = git(linked, &["rev-parse", "HEAD"]);
            git(linked, &["update-index", flag, "hidden"]);
            fs::write(linked.join("hidden"), "unsaved work").unwrap();
            assert!(git(linked, &["status", "--porcelain"]).is_empty());
            for save in [false, true] {
                let error =
                    remove_with_stash(&root, &path, &head, Some("feature"), false, false, save)
                        .unwrap_err();
                assert!(error.message.contains("hiding local edits"), "{error:?}");
                assert_eq!(
                    fs::read_to_string(linked.join("hidden")).unwrap(),
                    "unsaved work"
                );
            }
            if flag == "--skip-worktree" {
                fs::remove_file(linked.join("hidden")).unwrap();
                assert!(remove(&root, &path, &head, Some("feature"), false, false).is_ok());
            }
        }
    }

    #[test]
    fn rechecks_ignored_content_after_stashing_and_restores_edits_on_refusal() {
        let (_dir, root, path, head) = setup();
        let linked = Path::new(&path);
        fs::write(Path::new(&root).join(".git/info/exclude"), ".env\n").unwrap();
        fs::write(linked.join("keep"), "unsaved work").unwrap();
        install_reference_hook(
            &root,
            r#"#!/bin/sh
if test "$1" = committed; then
    while read old new ref; do
        if test "$ref" = refs/stash; then echo private > .env; fi
    done
fi
exit 0
"#,
        );
        let error = remove_with_stash(&root, &path, &head, Some("feature"), false, false, true)
            .unwrap_err();
        assert!(error.message.contains("Ignored files"), "{error:?}");
        assert!(linked.join(".env").exists());
        assert_eq!(
            fs::read_to_string(linked.join("keep")).unwrap(),
            "unsaved work"
        );
        assert!(git(linked, &["stash", "list"]).is_empty());
    }

    #[test]
    fn refuses_a_swapped_git_directory_before_stashing_a_detached_worktree() {
        let (dir, root, path, head) = setup();
        let linked = Path::new(&path);
        let other = dir.path().join("another");
        git(linked, &["switch", "--detach"]);
        git(
            Path::new(&root),
            &["worktree", "add", "--detach", other.to_str().unwrap()],
        );
        fs::copy(other.join(".git"), linked.join(".git")).unwrap();
        fs::write(linked.join("untracked"), "work in progress").unwrap();
        let error = remove_with_stash(&root, &path, &head, None, false, false, true).unwrap_err();
        assert!(
            error.message.contains("reviewed linked worktree"),
            "{error:?}"
        );
        assert_eq!(
            fs::read_to_string(linked.join("untracked")).unwrap(),
            "work in progress"
        );
        assert!(git(Path::new(&root), &["stash", "list"]).is_empty());
        assert!(other.join(".git").exists());
    }

    #[test]
    fn protected_worktrees_and_changed_reviews_cannot_be_removed() {
        let (_dir, root, path, head) = setup();
        assert!(remove(&root, &root, &head, Some("main"), false, false).is_err());
        assert!(remove(&path, &root, &head, Some("main"), false, false).is_err());
        assert!(remove(&root, &path, &"0".repeat(40), Some("feature"), false, false).is_err());
        assert!(remove(&root, &path, &head, Some("other"), false, false).is_err());
        git(Path::new(&root), &["worktree", "lock", &path]);
        assert!(remove(&root, &path, &head, Some("feature"), true, true).is_err());
        assert!(Path::new(&path).exists());
    }

    #[test]
    fn unrelated_paths_and_detached_branch_deletion_are_rejected() {
        let (dir, root, path, head) = setup();
        let outside = dir.path().join("unrelated");
        fs::create_dir(&outside).unwrap();
        assert!(remove(&root, outside.to_str().unwrap(), &head, None, false, false).is_err());
        assert!(outside.exists());
        git(Path::new(&path), &["switch", "--detach"]);
        assert!(remove(&root, &path, &head, None, true, true).is_err());
        assert!(matches!(
            remove(&root, &path, &head, None, false, false).unwrap(),
            RemoveOutcome::Removed {
                branch_deleted: false,
                warning: None
            }
        ));
    }

    #[test]
    fn branch_failure_after_removal_reports_partial_success() {
        let (_dir, root, path, head) = setup();
        let zero = "0".repeat(head.len());
        install_reference_hook(
            &root,
            &format!(
                r#"#!/bin/sh
while read old new ref; do
  if [ "$ref" = refs/heads/feature ] && [ "$new" = {zero} ]; then exit 1; fi
done
exit 0
"#
            ),
        );
        let outcome = remove(&root, &path, &head, Some("feature"), true, false).unwrap();
        assert!(matches!(
            outcome,
            RemoveOutcome::Removed {
                branch_deleted: false,
                warning: Some(_)
            }
        ));
        assert!(!Path::new(&path).exists());
        assert_eq!(git(Path::new(&root), &["rev-parse", "feature"]), head);
    }
}
