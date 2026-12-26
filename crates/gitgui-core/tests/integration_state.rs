mod support;

use gitgui_core::git::integration::{
    inspect, push_rewrite, recover, review, review_rewrite_push, start, start_with_stash,
    with_temporary_stash, IntegrationAction, IntegrationKind, RecoveryAction,
};
use std::{fs, path::Path};
use support::{git, output};

#[test]
fn rewrite_push_requires_fresh_remote_review() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("repo");
    let remote = dir.path().join("remote.git");
    fs::create_dir(&root).unwrap();
    fs::create_dir(&remote).unwrap();
    git(&remote, &["init", "--bare", "-q"]);
    fixture(&root);
    git(
        &root,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );
    git(&root, &["push", "-qu", "origin", "other"]);
    let old = git(&root, &["rev-parse", "HEAD"]);
    git(&root, &["commit", "--amend", "-qm", "rewritten"]);
    let review = review_rewrite_push(root.to_str().unwrap()).unwrap();
    assert_eq!(review.remote_oid, old);
    let previous = git(&root, &["rev-parse", "HEAD~1"]);
    git(&remote, &["update-ref", "refs/heads/other", &previous]);
    assert!(push_rewrite(root.to_str().unwrap(), &review).is_err());
    let updated = review_rewrite_push(root.to_str().unwrap()).unwrap();
    push_rewrite(root.to_str().unwrap(), &updated).unwrap();
    assert_eq!(
        git(&remote, &["rev-parse", "refs/heads/other"]),
        updated.local_oid
    );
}

#[test]
fn merge_fast_forwards_and_rejects_dirty_worktree() {
    let dir = repository();
    let root = dir.path();
    let target_ref = conflicting_target(root);
    git(root, &["reset", "--hard", "HEAD~1"]);
    let root_str = root.to_str().unwrap();
    let reviewed = review(root_str, &target_ref).unwrap();
    fs::write(root.join("conflict file.txt"), "local changes\n").unwrap();
    assert!(start(root_str, &reviewed, IntegrationAction::Merge).is_err());
    assert_eq!(git(root, &["rev-parse", "HEAD"]), reviewed.head_oid);
    git(root, &["restore", "conflict file.txt"]);
    let result = start(root_str, &reviewed, IntegrationAction::Merge).unwrap();
    assert!(result.failure.is_none());
    assert!(result.state.is_none());
    assert_eq!(git(root, &["rev-parse", "HEAD"]), reviewed.target_oid);
}

#[test]
fn merge_commit_uses_the_branch_name_without_conflicts() {
    let dir = repository();
    let root = dir.path();
    git(root, &["switch", "-qc", "clean-feature", "HEAD~1"]);
    fs::write(root.join("feature.txt"), "feature\n").unwrap();
    git(root, &["add", "feature.txt"]);
    git(root, &["commit", "-qm", "feature"]);
    git(root, &["switch", "-q", "other"]);
    let reviewed = review(root.to_str().unwrap(), "refs/heads/clean-feature").unwrap();
    let outcome = start(root.to_str().unwrap(), &reviewed, IntegrationAction::Merge).unwrap();
    assert!(outcome.failure.is_none(), "{:?}", outcome.failure);
    assert_eq!(
        git(root, &["log", "-1", "--format=%s"]),
        "Merge branch 'clean-feature'"
    );
}

#[test]
fn skip_rebase_conflict_drops_only_the_current_replayed_commit() {
    let dir = repository();
    let root = dir.path();
    let target_ref = conflicting_target(root);
    let root_str = root.to_str().unwrap();
    let reviewed = review(root_str, &target_ref).unwrap();
    let started = start(root_str, &reviewed, IntegrationAction::Rebase).unwrap();
    assert_eq!(started.state.unwrap().kind, IntegrationKind::Rebase);
    let skipped = recover(root_str, IntegrationKind::Rebase, RecoveryAction::Skip).unwrap();
    assert!(skipped.failure.is_none(), "{:?}", skipped.failure);
    assert!(skipped.state.is_none());
    assert_eq!(git(root, &["rev-parse", "HEAD"]), reviewed.target_oid);
}

#[test]
fn review_requires_literal_other_branch_and_a_normal_checkout() {
    let dir = repository();
    let root = dir.path();
    let target_ref = conflicting_target(root);
    let original = target_ref.strip_prefix("refs/heads/").unwrap();
    let result = review(root.to_str().unwrap(), &target_ref).unwrap();
    assert_eq!(result.current_ref, "refs/heads/other");
    assert_eq!(result.target_oid, git(root, &["rev-parse", &target_ref]));
    assert!(review(root.to_str().unwrap(), original).is_err());
    assert!(review(root.to_str().unwrap(), "refs/heads/other").is_err());
    git(root, &["switch", "--detach", "-q"]);
    assert!(review(root.to_str().unwrap(), &target_ref).is_err());
}

#[test]
fn review_never_substitutes_a_tag_for_a_missing_branch() {
    let dir = repository();
    let root = dir.path();
    let repo = root.to_str().unwrap();
    let target = "refs/heads/topic";
    git(root, &["branch", "topic", "HEAD~1"]);
    let reviewed = review(repo, target).unwrap();
    git(root, &["branch", "--move", "topic", "renamed"]);
    for missing in [target, "refs/remotes/origin/topic"] {
        git(root, &["tag", missing, &reviewed.target_oid]);
        // A revision lookup still succeeds and returns the reviewed commit.
        assert_eq!(
            git(
                root,
                &["rev-parse", "--verify", &format!("{missing}^{{commit}}")]
            ),
            reviewed.target_oid
        );
        assert!(review(repo, missing).is_err());
    }
    assert!(start(repo, &reviewed, IntegrationAction::Merge).is_err());
    assert_eq!(git(root, &["rev-parse", "HEAD"]), reviewed.head_oid);
}

#[test]
fn rebase_accepts_a_full_commit_id_but_merge_still_requires_a_branch() {
    let dir = repository();
    let root = dir.path();
    let root_str = root.to_str().unwrap();
    let target = git(root, &["rev-parse", "HEAD~1"]);
    let reviewed = review(root_str, &target).unwrap();
    assert_eq!(reviewed.target_oid, target);
    assert!(start(root_str, &reviewed, IntegrationAction::Merge).is_err());
    let outcome = start(root_str, &reviewed, IntegrationAction::Rebase).unwrap();
    assert!(outcome.failure.is_none());
    assert!(outcome.state.is_none());
    git(root, &["tag", "-a", "object-tag", "-m", "tag"]);
    let tag_oid = git(root, &["rev-parse", "refs/tags/object-tag"]);
    assert!(review(root_str, &tag_oid).is_err());
}

#[test]
fn start_merge_and_continue_after_external_resolution() {
    let dir = repository();
    let root = dir.path();
    let target_ref = conflicting_target(root);
    let root_str = root.to_str().unwrap();
    let reviewed = review(root_str, &target_ref).unwrap();
    let outcome = start(root_str, &reviewed, IntegrationAction::Merge).unwrap();
    assert!(outcome.failure.is_some());
    assert_eq!(outcome.state.unwrap().kind, IntegrationKind::Merge);
    assert!(recover(root_str, IntegrationKind::Merge, RecoveryAction::Continue).is_err());
    fs::write(root.join("conflict file.txt"), "resolved\n").unwrap();
    git(root, &["add", "conflict file.txt"]);
    let outcome = recover(root_str, IntegrationKind::Merge, RecoveryAction::Continue).unwrap();
    assert!(outcome.failure.is_none(), "{:?}", outcome.failure);
    assert!(outcome.state.is_none());
    assert_eq!(
        git(root, &["rev-list", "--parents", "-n", "1", "HEAD"])
            .split_whitespace()
            .count(),
        3
    );
    let original = target_ref.strip_prefix("refs/heads/").unwrap();
    let message = git(root, &["log", "-1", "--format=%s"]);
    assert!(
        message.starts_with(&format!("Merge branch '{original}'")),
        "unexpected merge message: {message}"
    );
    assert!(
        !message.contains(&reviewed.target_oid),
        "unexpected merge message: {message}"
    );
}

#[test]
fn rejects_stale_review_and_aborts_rebase() {
    let dir = repository();
    let root = dir.path();
    let target_ref = conflicting_target(root);
    let root_str = root.to_str().unwrap();
    let mut reviewed = review(root_str, &target_ref).unwrap();
    let correct = reviewed.head_oid.clone();
    reviewed.head_oid = reviewed.target_oid.clone();
    assert!(start(root_str, &reviewed, IntegrationAction::Rebase).is_err());
    reviewed.head_oid = correct;
    let target = reviewed.target_oid.clone();
    reviewed.target_oid = reviewed.head_oid.clone();
    assert!(start(root_str, &reviewed, IntegrationAction::Rebase).is_err());
    reviewed.target_oid = target;
    let outcome = start(root_str, &reviewed, IntegrationAction::Rebase).unwrap();
    assert_eq!(outcome.state.unwrap().kind, IntegrationKind::Rebase);
    let outcome = recover(root_str, IntegrationKind::Rebase, RecoveryAction::Abort).unwrap();
    assert!(outcome.failure.is_none());
    assert!(outcome.state.is_none());
    assert_eq!(git(root, &["rev-parse", "HEAD"]), reviewed.head_oid);
}

fn repository() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    fixture(dir.path());
    dir
}

fn fixture(root: &Path) {
    git(root, &["init", "-q"]);
    git(root, &["config", "user.name", "Test"]);
    git(root, &["config", "user.email", "test@example.invalid"]);
    git(root, &["config", "commit.gpgsign", "false"]);
    fs::write(root.join("conflict file.txt"), "base\n").unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "base"]);
    git(root, &["branch", "other"]);
    fs::write(root.join("conflict file.txt"), "current\n").unwrap();
    git(root, &["commit", "-qam", "current"]);
    git(root, &["switch", "-q", "other"]);
    fs::write(root.join("conflict file.txt"), "other\n").unwrap();
    git(root, &["commit", "-qam", "other"]);
}

#[test]
fn detects_merge_and_external_resolution() {
    let dir = repository();
    let root = dir.path();
    assert!(inspect(root.to_str().unwrap()).unwrap().is_none());
    let target_ref = conflicting_target(root);
    assert!(!output(root, &["merge", "--no-edit", &target_ref])
        .status
        .success());
    let state = inspect(root.to_str().unwrap()).unwrap().unwrap();
    assert_eq!(state.kind, IntegrationKind::Merge);
    assert_eq!(state.unresolved_paths, ["conflict file.txt"]);
    fs::write(root.join("conflict file.txt"), "resolved\n").unwrap();
    git(root, &["add", "conflict file.txt"]);
    assert!(inspect(root.to_str().unwrap())
        .unwrap()
        .unwrap()
        .unresolved_paths
        .is_empty());
    git(root, &["merge", "--abort"]);
    assert!(inspect(root.to_str().unwrap()).unwrap().is_none());
}

#[test]
fn detects_rebase_in_linked_worktree() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("main");
    let linked = dir.path().join("linked");
    fs::create_dir(&root).unwrap();
    fixture(&root);
    let target_ref = conflicting_target(&root);
    git(
        &root,
        &[
            "worktree",
            "add",
            "-qb",
            "linked",
            linked.to_str().unwrap(),
            &target_ref,
        ],
    );
    assert!(!output(&linked, &["rebase", "other"]).status.success());
    let state = inspect(linked.to_str().unwrap()).unwrap().unwrap();
    assert_eq!(state.kind, IntegrationKind::Rebase);
    assert_eq!(state.unresolved_paths, ["conflict file.txt"]);
    assert!(inspect(root.to_str().unwrap()).unwrap().is_none());
    git(&linked, &["rebase", "--abort"]);
    assert!(inspect(linked.to_str().unwrap()).unwrap().is_none());
}

#[test]
fn does_not_treat_git_am_as_a_rebase() {
    let dir = repository();
    let path = dir.path().join(".git/rebase-apply");
    fs::create_dir_all(&path).unwrap();
    fs::write(path.join("applying"), "").unwrap();
    assert_eq!(
        inspect(dir.path().to_str().unwrap()).unwrap().unwrap().kind,
        IntegrationKind::Unknown
    );
}

#[test]
fn unmerged_index_without_operation_is_unknown() {
    let dir = repository();
    let root = dir.path();
    let target_ref = conflicting_target(root);
    assert!(!output(root, &["merge", "--no-edit", &target_ref])
        .status
        .success());
    fs::remove_file(root.join(".git/MERGE_HEAD")).unwrap();
    let state = inspect(root.to_str().unwrap()).unwrap().unwrap();
    assert_eq!(state.kind, IntegrationKind::Unknown);
    assert_eq!(state.unresolved_paths, ["conflict file.txt"]);
}

fn conflicting_target(root: &Path) -> String {
    git(root, &["for-each-ref", "--format=%(refname)", "refs/heads"])
        .lines()
        .find(|name| *name != "refs/heads/other")
        .unwrap()
        .to_owned()
}

fn dirty_checkout(root: &Path) {
    fs::write(root.join("local file"), "in index\n").unwrap();
    git(root, &["add", "local file"]);
    fs::write(root.join("local file"), "in worktree\n").unwrap();
    fs::write(root.join("untracked file"), "untracked\n").unwrap();
}

fn assert_restored(root: &Path) {
    assert_eq!(git(root, &["show", ":local file"]), "in index");
    assert_eq!(
        fs::read_to_string(root.join("local file")).unwrap(),
        "in worktree\n"
    );
    assert_eq!(
        fs::read_to_string(root.join("untracked file")).unwrap(),
        "untracked\n"
    );
    assert!(!output(root, &["show", ":untracked file"]).status.success());
}

#[test]
fn temporary_stash_preserves_the_index_untracked_files_and_older_stashes() {
    for action in [IntegrationAction::Merge, IntegrationAction::Rebase] {
        let dir = repository();
        let root = dir.path();
        let repo = root.to_str().unwrap();
        let target = conflicting_target(root);
        git(root, &["reset", "--hard", "HEAD~1"]);
        fs::write(root.join("older"), "unrelated").unwrap();
        git(root, &["stash", "push", "-u", "-m", "unrelated"]);
        let previous = git(root, &["rev-parse", "refs/stash"]);
        dirty_checkout(root);
        let reviewed = review(repo, &target).unwrap();
        let result = start_with_stash(repo, &reviewed, action, true).unwrap();
        assert!(result.failure.is_none(), "{result:?}");
        assert!(
            result.state.is_none() && result.stash_issue.is_none(),
            "{result:?}"
        );
        assert_eq!(git(root, &["rev-parse", "HEAD"]), reviewed.target_oid);
        assert_restored(root);
        assert_eq!(git(root, &["stash", "list", "--format=%H"]), previous);
    }
}

#[test]
fn paused_operation_restores_only_its_stash_after_continue_skip_or_abort() {
    for (action, kind) in [
        (IntegrationAction::CherryPick, IntegrationKind::CherryPick),
        (IntegrationAction::Revert, IntegrationKind::Revert),
        (IntegrationAction::Merge, IntegrationKind::Merge),
        (IntegrationAction::Rebase, IntegrationKind::Rebase),
    ] {
        let skip = (kind == IntegrationKind::Rebase).then_some(RecoveryAction::Skip);
        for recovery in [RecoveryAction::Continue, RecoveryAction::Abort]
            .into_iter()
            .chain(skip)
        {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("repo");
            let linked = dir.path().join("linked");
            fs::create_dir(&root).unwrap();
            fixture(&root);
            let target = conflicting_target(&root);
            git(
                &root,
                &["worktree", "add", "-qb", "linked", linked.to_str().unwrap()],
            );
            let repo = linked.to_str().unwrap();
            dirty_checkout(&linked);
            let target = if matches!(kind, IntegrationKind::CherryPick | IntegrationKind::Revert) {
                git(&root, &["rev-parse", &target])
            } else {
                target
            };
            let reviewed = review(repo, &target).unwrap();
            let stopped = start_with_stash(repo, &reviewed, action, true).unwrap();
            assert_eq!(stopped.state.as_ref().unwrap().kind, kind);
            if kind != IntegrationKind::Rebase {
                assert!(recover(repo, kind.clone(), RecoveryAction::Skip).is_err());
            }
            assert!(recover(repo, kind.clone(), RecoveryAction::Continue).is_err());
            assert!(stopped.stash_issue.is_none(), "{stopped:?}");
            assert!(!linked.join("local file").exists());
            assert!(!linked.join("untracked file").exists());
            assert!(git(&linked, &["stash", "list"]).contains("GitGui: "));
            fs::write(root.join("other-worktree"), "unrelated").unwrap();
            git(&root, &["stash", "push", "-u", "-m", "other-worktree"]);
            let unrelated = git(&root, &["rev-parse", "refs/stash"]);
            if recovery == RecoveryAction::Continue {
                fs::write(linked.join("conflict file.txt"), "resolved\n").unwrap();
                git(&linked, &["add", "conflict file.txt"]);
            }
            let outcome = recover(repo, kind.clone(), recovery).unwrap();
            assert!(
                outcome.failure.is_none() && outcome.state.is_none(),
                "{outcome:?}"
            );
            assert!(outcome.stash_issue.is_none(), "{outcome:?}");
            assert_restored(&linked);
            assert_eq!(git(&root, &["stash", "list", "--format=%H"]), unrelated);
            assert!(!linked.join("other-worktree").exists());
        }
    }
}

#[test]
fn restoring_after_fast_forward_conflicts_keeps_the_stash_and_reports_completed_merge() {
    let dir = repository();
    let root = dir.path();
    let repo = root.to_str().unwrap();
    let target = conflicting_target(root);
    git(root, &["reset", "--hard", "HEAD~1"]);
    fs::write(root.join("conflict file.txt"), "locally edited\n").unwrap();
    let reviewed = review(repo, &target).unwrap();
    let outcome = start_with_stash(repo, &reviewed, IntegrationAction::Merge, true).unwrap();
    assert!(outcome.failure.is_none(), "{outcome:?}");
    assert_eq!(git(root, &["rev-parse", "HEAD"]), reviewed.target_oid);
    assert_eq!(outcome.state.unwrap().kind, IntegrationKind::Unknown);
    assert!(outcome.stash_issue.unwrap().contains("Merge completed"));
    assert_eq!(
        git(root, &["show", "refs/stash:conflict file.txt"]),
        "locally edited"
    );
}

#[test]
fn missing_temporary_stash_never_pops_an_unrelated_stash() {
    let dir = repository();
    let root = dir.path();
    let repo = root.to_str().unwrap();
    fs::write(root.join("unrelated"), "older").unwrap();
    git(root, &["stash", "push", "-u", "-m", "older"]);
    let older = git(root, &["rev-parse", "refs/stash"]);
    dirty_checkout(root);
    let reviewed = review(repo, &conflicting_target(root)).unwrap();
    let outcome = start_with_stash(repo, &reviewed, IntegrationAction::Merge, true).unwrap();
    assert_eq!(outcome.state.unwrap().kind, IntegrationKind::Merge);
    git(root, &["stash", "drop"]);
    let outcome = recover(repo, IntegrationKind::Merge, RecoveryAction::Abort).unwrap();
    assert!(
        outcome.failure.is_none() && outcome.stash_issue.is_some(),
        "{outcome:?}"
    );
    assert!(!root.join("unrelated").exists());
    assert_eq!(git(root, &["rev-parse", "refs/stash"]), older);
}

#[test]
fn kept_checkout_stash_is_restored_on_failure_and_retained_on_success() {
    let dir = repository();
    let root = dir.path();
    let repo = root.to_str().unwrap();
    dirty_checkout(root);
    let result = with_temporary_stash(repo, "Switch", true, || {
        assert_eq!(git(root, &["status", "--porcelain"]), "");
        gitgui_core::git::operations::switch_branch(repo, "missing-branch", false)
    });
    assert!(result.is_err());
    assert_restored(root);
    assert_eq!(git(root, &["stash", "list"]), "");
    with_temporary_stash(repo, "Switch", true, || {
        gitgui_core::git::operations::checkout_commit(repo, &git(root, &["rev-parse", "HEAD~1"]))
    })
    .unwrap();
    assert_eq!(git(root, &["status", "--porcelain"]), "");
    assert_eq!(git(root, &["show", "refs/stash^2:local file"]), "in index");
    assert_eq!(git(root, &["show", "refs/stash:local file"]), "in worktree");
    assert_eq!(
        git(root, &["show", "refs/stash^3:untracked file"]),
        "untracked"
    );
}

#[test]
fn an_external_abort_does_not_bind_an_old_stash_to_a_new_merge() {
    let dir = repository();
    let root = dir.path();
    let repo = root.to_str().unwrap();
    dirty_checkout(root);
    let target = conflicting_target(root);
    let reviewed = review(repo, &target).unwrap();
    let stopped = start_with_stash(repo, &reviewed, IntegrationAction::Merge, true).unwrap();
    assert_eq!(stopped.state.unwrap().kind, IntegrationKind::Merge);
    let original = git(root, &["rev-parse", "refs/stash"]);
    git(root, &["merge", "--abort"]);
    assert!(!output(root, &["merge", "--no-edit", &target])
        .status
        .success());
    let outcome = recover(repo, IntegrationKind::Merge, RecoveryAction::Abort).unwrap();
    assert!(outcome.failure.is_none(), "{outcome:?}");
    assert_eq!(git(root, &["rev-parse", "refs/stash"]), original);
    assert_eq!(git(root, &["status", "--porcelain"]), "");
}

#[test]
fn failure_after_a_checkout_keeps_local_edits_off_the_new_branch() {
    let dir = repository();
    let root = dir.path();
    let repo = root.to_str().unwrap();
    dirty_checkout(root);
    let result = with_temporary_stash(repo, "Checkout", true, || {
        git(root, &["switch", "-qc", "already-switched"]);
        Err::<(), _>(gitgui_core::git::command::GitError {
            message: "post-checkout failed".into(),
            status: Some(1),
            stderr: String::new(),
        })
    });
    assert!(result.unwrap_err().message.contains("retained"));
    assert_eq!(git(root, &["status", "--porcelain"]), "");
    assert_eq!(git(root, &["show", "refs/stash:local file"]), "in worktree");
}

#[test]
fn stale_review_never_stashes_the_current_checkout() {
    let dir = repository();
    let root = dir.path();
    let repo = root.to_str().unwrap();
    dirty_checkout(root);
    let mut reviewed = review(repo, &conflicting_target(root)).unwrap();
    reviewed.head_oid = reviewed.target_oid.clone();
    assert!(start_with_stash(repo, &reviewed, IntegrationAction::Rebase, true).is_err());
    assert_restored(root);
    assert_eq!(git(root, &["stash", "list"]), "");
}

#[test]
fn pull_conflicts_defer_restoration_until_recovery() {
    let dir = repository();
    let root = dir.path();
    let repo = root.to_str().unwrap();
    let target = conflicting_target(root);
    git(root, &["config", "branch.other.remote", "."]);
    git(root, &["config", "branch.other.merge", &target]);
    git(root, &["config", "pull.rebase", "false"]);
    dirty_checkout(root);
    let pulled = with_temporary_stash(repo, "Pull", false, || {
        gitgui_core::git::operations::pull(repo)
    });
    assert!(pulled.is_err());
    assert_eq!(inspect(repo).unwrap().unwrap().kind, IntegrationKind::Merge);
    assert!(!root.join("local file").exists());
    let outcome = recover(repo, IntegrationKind::Merge, RecoveryAction::Abort).unwrap();
    assert!(
        outcome.stash_issue.is_none() && outcome.failure.is_none(),
        "{outcome:?}"
    );
    assert_restored(root);
    assert_eq!(git(root, &["stash", "list"]), "");
}

#[test]
fn repeated_rebase_conflicts_leave_the_stash_until_the_last_step() {
    let dir = repository();
    let root = dir.path();
    let repo = root.to_str().unwrap();
    let target = conflicting_target(root);
    fs::write(root.join("conflict file.txt"), "another edit\n").unwrap();
    git(root, &["commit", "-qam", "second conflict"]);
    dirty_checkout(root);
    let reviewed = review(repo, &target).unwrap();
    let stopped = start_with_stash(repo, &reviewed, IntegrationAction::Rebase, true).unwrap();
    assert_eq!(stopped.state.unwrap().kind, IntegrationKind::Rebase);
    let saved = git(root, &["rev-parse", "refs/stash"]);
    let next = recover(repo, IntegrationKind::Rebase, RecoveryAction::Skip).unwrap();
    assert_eq!(next.state.unwrap().kind, IntegrationKind::Rebase);
    assert_eq!(git(root, &["rev-parse", "refs/stash"]), saved);
    assert!(!root.join("local file").exists());
    let outcome = recover(repo, IntegrationKind::Rebase, RecoveryAction::Abort).unwrap();
    assert!(
        outcome.stash_issue.is_none() && outcome.failure.is_none(),
        "{outcome:?}"
    );
    assert_restored(root);
    assert_eq!(git(root, &["stash", "list"]), "");
}

#[test]
fn cherry_pick_and_revert_commit_the_selected_change_without_local_edits() {
    let dir = repository();
    let root = dir.path();
    let repo = root.to_str().unwrap();
    git(root, &["switch", "-qc", "source", "HEAD~1"]);
    fs::write(root.join("new.txt"), "added\n").unwrap();
    git(root, &["add", "new.txt"]);
    git(root, &["commit", "-qm", "add feature"]);
    let selected = git(root, &["rev-parse", "HEAD"]);
    git(root, &["switch", "-q", "other"]);
    dirty_checkout(root);
    let reviewed = review(repo, &selected).unwrap();
    let picked = start_with_stash(repo, &reviewed, IntegrationAction::CherryPick, true).unwrap();
    assert!(
        picked.failure.is_none() && picked.state.is_none() && picked.stash_issue.is_none(),
        "{picked:?}"
    );
    assert_eq!(git(root, &["log", "-1", "--format=%s"]), "add feature");
    assert_eq!(git(root, &["show", "HEAD:new.txt"]), "added");
    assert!(!output(root, &["show", "HEAD:local file"]).status.success());
    assert_restored(root);
    let reviewed = review(repo, &git(root, &["rev-parse", "HEAD"])).unwrap();
    let reverted = start_with_stash(repo, &reviewed, IntegrationAction::Revert, true).unwrap();
    assert!(
        reverted.failure.is_none() && reverted.state.is_none() && reverted.stash_issue.is_none(),
        "{reverted:?}"
    );
    assert!(!root.join("new.txt").exists());
    assert_eq!(git(root, &["rev-parse", "HEAD^"]), reviewed.head_oid);
    assert_restored(root);
    assert_eq!(git(root, &["stash", "list"]), "");
}

#[test]
fn single_commit_actions_reject_merges_and_refs_before_stashing() {
    let dir = repository();
    let root = dir.path();
    let repo = root.to_str().unwrap();
    let target = conflicting_target(root);
    git(root, &["merge", "-s", "ours", "--no-edit", &target]);
    dirty_checkout(root);
    let merge = review(repo, &git(root, &["rev-parse", "HEAD"])).unwrap();
    let branch = review(repo, &target).unwrap();
    for action in [IntegrationAction::CherryPick, IntegrationAction::Revert] {
        assert!(start_with_stash(repo, &merge, action, true)
            .unwrap_err()
            .message
            .contains("mainline"));
        assert!(start_with_stash(repo, &branch, action, true).is_err());
    }
    assert_eq!(git(root, &["rev-parse", "HEAD"]), merge.head_oid);
    assert_restored(root);
    assert_eq!(git(root, &["stash", "list"]), "");
}

#[test]
fn external_multi_commit_cherry_pick_cannot_be_advanced_or_aborted_as_one_commit() {
    let dir = repository();
    let root = dir.path();
    let repo = root.to_str().unwrap();
    let target = conflicting_target(root);
    assert!(!output(root, &["cherry-pick", &target, "HEAD~1"])
        .status
        .success());
    assert!(root.join(".git/sequencer").is_dir());
    assert_eq!(
        inspect(repo).unwrap().unwrap().kind,
        IntegrationKind::Unknown
    );
    assert!(recover(repo, IntegrationKind::CherryPick, RecoveryAction::Abort).is_err());
    assert!(root.join(".git/sequencer").is_dir());
}

#[test]
fn stash_does_not_delete_a_directory_replacing_a_tracked_file() {
    for staged in [false, true] {
        let dir = repository();
        let root = dir.path();
        let replacement = root.join("conflict file.txt");
        fs::write(root.join(".git/info/exclude"), "conflict file.txt/\n").unwrap();
        if staged {
            git(root, &["rm", "conflict file.txt"]);
        } else {
            fs::remove_file(&replacement).unwrap();
        }
        fs::create_dir(&replacement).unwrap();
        let private = replacement.join("private");
        fs::write(&private, "do not delete").unwrap();
        let result = with_temporary_stash::<()>(root.to_str().unwrap(), "Pull", false, || {
            panic!("must not start the operation")
        });
        assert!(result.is_err());
        assert_eq!(fs::read_to_string(private).unwrap(), "do not delete");
        assert!(git(root, &["stash", "list"]).is_empty());
    }
}

#[test]
fn integrations_preserve_ignored_collisions_but_allow_siblings() {
    for action in [
        IntegrationAction::Merge,
        IntegrationAction::Rebase,
        IntegrationAction::CherryPick,
        IntegrationAction::Revert,
    ] {
        let dir = repository();
        let root = dir.path();
        let repo = root.to_str().unwrap();
        fs::write(root.join(".git/info/exclude"), "private/\n").unwrap();
        let folder = root.join("private");
        fs::create_dir(&folder).unwrap();
        let collision = folder.join("shared");
        fs::write(&collision, "incoming").unwrap();
        git(root, &["add", "-f", "private/shared"]);
        git(root, &["commit", "-qm", "add file"]);
        let incoming = git(root, &["rev-parse", "HEAD"]);
        let target = if action == IntegrationAction::Revert {
            git(root, &["rm", "private/shared"]);
            git(root, &["commit", "-qm", "remove file"]);
            git(root, &["rev-parse", "HEAD"])
        } else {
            git(root, &["branch", "topic"]);
            git(root, &["switch", "-qc", "local", "HEAD~1"]);
            if action == IntegrationAction::Merge {
                git(root, &["commit", "--allow-empty", "-qm", "diverge"]);
                "refs/heads/topic".into()
            } else {
                incoming
            }
        };
        fs::create_dir_all(&folder).unwrap();
        fs::write(&collision, "local").unwrap();
        let reviewed = review(repo, &target).unwrap();
        let blocked = start_with_stash(repo, &reviewed, action, true).unwrap_err();
        assert!(blocked.message.contains("ignored"), "{blocked:?}");
        assert_eq!(fs::read_to_string(&collision).unwrap(), "local");
        assert_eq!(git(root, &["rev-parse", "HEAD"]), reviewed.head_oid);
        let sibling = folder.join("unrelated");
        fs::rename(&collision, &sibling).unwrap();
        let outcome = start_with_stash(repo, &reviewed, action, true).unwrap();
        assert!(outcome.failure.is_none(), "{outcome:?}");
        assert_eq!(fs::read_to_string(&collision).unwrap(), "incoming");
        assert_eq!(fs::read_to_string(sibling).unwrap(), "local");
    }
}

#[test]
fn rebase_will_not_replay_over_an_ignored_file_absent_from_both_tips() {
    let dir = repository();
    let root = dir.path();
    let repo = root.to_str().unwrap();
    fs::write(root.join(".git/info/exclude"), "private\n").unwrap();
    git(root, &["switch", "-qc", "topic"]);
    git(root, &["commit", "--allow-empty", "-qm", "diverge"]);
    git(root, &["switch", "-q", "other"]);
    fs::write(root.join("private"), "old content").unwrap();
    git(root, &["add", "-f", "private"]);
    git(root, &["commit", "-qm", "add old content"]);
    git(root, &["rm", "private"]);
    git(root, &["commit", "-qm", "remove old content"]);
    fs::write(root.join("private"), "local data").unwrap();
    let target = review(repo, "refs/heads/topic").unwrap();
    let error = start(repo, &target, IntegrationAction::Rebase).unwrap_err();
    assert!(error.message.contains("ignored"));
    assert_eq!(
        fs::read_to_string(root.join("private")).unwrap(),
        "local data"
    );
    assert_eq!(git(root, &["rev-parse", "HEAD"]), target.head_oid);
}
