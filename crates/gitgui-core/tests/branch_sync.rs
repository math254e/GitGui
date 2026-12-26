mod support;

use gitgui_core::git::{
    integration::{push_rewrite, review_rewrite_push},
    operations::{list_local_branches, pull_branch, push_branch, switch_branch, verify_checkout},
};
use std::{
    fs,
    path::{Path, PathBuf},
};
use support::git;

fn setup(root: &Path) -> (PathBuf, PathBuf) {
    let remote = root.join("remote.git");
    let repo = root.join("repo");
    fs::create_dir(&remote).unwrap();
    fs::create_dir(&repo).unwrap();
    git(&remote, &["init", "--bare", "-q"]);
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["config", "user.name", "Test"]);
    git(&repo, &["config", "user.email", "test@example.invalid"]);
    git(&repo, &["config", "commit.gpgsign", "false"]);
    git(&repo, &["commit", "--allow-empty", "-qm", "base"]);
    git(
        &repo,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );
    git(&repo, &["branch", "topic"]);
    git(&repo, &["push", "-qu", "origin", "topic"]);
    (repo, remote)
}

fn advance_remote(root: &Path, remote: &Path, message: &str) -> String {
    let writer = root.join("writer");
    git(
        root,
        &[
            "clone",
            "-q",
            "-b",
            "topic",
            remote.to_str().unwrap(),
            writer.to_str().unwrap(),
        ],
    );
    git(&writer, &["config", "user.name", "Test"]);
    git(&writer, &["config", "user.email", "test@example.invalid"]);
    git(&writer, &["commit", "--allow-empty", "-qm", message]);
    git(&writer, &["push", "-q"]);
    git(&writer, &["rev-parse", "HEAD"])
}

#[test]
fn push_and_fast_forward_a_non_current_branch() {
    let dir = tempfile::tempdir().unwrap();
    let (repo, remote) = setup(dir.path());
    let root = repo.to_str().unwrap();
    git(&repo, &["switch", "-q", "topic"]);
    git(&repo, &["commit", "--allow-empty", "-qm", "topic update"]);
    git(&repo, &["tag", "-a", "local-only", "-m", "private release"]);
    git(&repo, &["config", "push.followTags", "true"]);
    git(&repo, &["switch", "-q", "main"]);
    let topic = git(&repo, &["rev-parse", "refs/heads/topic"]);
    push_branch(root, "refs/heads/topic", &topic).unwrap();
    assert_eq!(git(&remote, &["rev-parse", "refs/heads/topic"]), topic);
    assert!(git(&remote, &["tag", "--list"]).is_empty());
    assert_eq!(git(&repo, &["branch", "--show-current"]), "main");

    let updated = advance_remote(dir.path(), &remote, "remote update");
    assert!(pull_branch(root, "refs/heads/topic", &topic).is_ok());
    assert_eq!(git(&repo, &["rev-parse", "refs/heads/topic"]), updated);
    assert_eq!(
        git(&repo, &["rev-parse", "refs/remotes/origin/topic"]),
        updated
    );
    assert_eq!(git(&repo, &["branch", "--show-current"]), "main");
    assert!(pull_branch(root, "refs/heads/topic", &topic).is_err());
}

#[test]
fn pull_rejects_divergence_and_a_branch_checked_out_elsewhere() {
    let dir = tempfile::tempdir().unwrap();
    let (repo, remote) = setup(dir.path());
    let root = repo.to_str().unwrap();
    let linked = dir.path().join("linked");
    git(
        &repo,
        &["worktree", "add", "-q", linked.to_str().unwrap(), "topic"],
    );
    let original = git(&repo, &["rev-parse", "refs/heads/topic"]);
    assert!(pull_branch(root, "refs/heads/topic", &original).is_err());
    git(&repo, &["worktree", "remove", linked.to_str().unwrap()]);

    advance_remote(dir.path(), &remote, "remote change");
    git(&repo, &["switch", "-q", "topic"]);
    git(&repo, &["commit", "--allow-empty", "-qm", "local change"]);
    git(&repo, &["switch", "-q", "main"]);
    let local = git(&repo, &["rev-parse", "refs/heads/topic"]);
    assert!(pull_branch(root, "refs/heads/topic", &local).is_err());
    assert_eq!(git(&repo, &["rev-parse", "refs/heads/topic"]), local);
    assert!(push_branch(root, "refs/heads/topic", &local).is_err());
    assert!(pull_branch(root, "refs/heads/main", &git(&repo, &["rev-parse", "main"])).is_err());
}

#[test]
fn rewrite_refuses_multiple_merge_entries_even_after_a_valid_review() {
    let dir = tempfile::tempdir().unwrap();
    let (repo, remote) = setup(dir.path());
    let root = repo.to_str().unwrap();
    git(&repo, &["switch", "-q", "topic"]);
    git(&repo, &["commit", "--allow-empty", "-qm", "new tip"]);
    git(&repo, &["config", "push.default", "upstream"]);
    let review = review_rewrite_push(root).unwrap();
    git(
        &repo,
        &[
            "config",
            "--add",
            "branch.topic.merge",
            "refs/heads/another",
        ],
    );
    assert!(review_rewrite_push(root)
        .unwrap_err()
        .message
        .contains("ambiguous"));
    assert!(push_rewrite(root, &review).is_err());
    assert!(push_branch(root, &review.current_ref, &review.local_oid).is_err());
    assert_eq!(
        git(&remote, &["rev-parse", "refs/heads/topic"]),
        review.remote_oid
    );
    assert_eq!(
        git(&remote, &["branch", "--format=%(refname)"]),
        "refs/heads/topic"
    );
}

#[test]
fn checkout_pull_and_rewrite_keep_unicode_whitespace_in_branch_names() {
    let dir = tempfile::tempdir().unwrap();
    let (repo, remote) = setup(dir.path());
    let root = repo.to_str().unwrap();
    let name = "topic\u{a0}";
    let reference = format!("refs/heads/{name}");
    git(&repo, &["branch", name]);
    git(&repo, &["push", "-qu", "origin", name]);
    switch_branch(root, name, false).unwrap();
    let base = git(&repo, &["rev-parse", "HEAD"]);
    assert!(list_local_branches(root)
        .unwrap()
        .contains(&name.to_owned()));
    verify_checkout(root, &base, Some(name)).unwrap();
    assert!(verify_checkout(root, &base, Some("topic")).is_err());
    pull_branch(root, "refs/heads/topic", &base).unwrap();
    assert!(pull_branch(root, &reference, &base)
        .unwrap_err()
        .message
        .contains("checked out"));

    git(&repo, &["commit", "--allow-empty", "-qm", "new tip"]);
    let review = review_rewrite_push(root).unwrap();
    assert_eq!(review.current_ref, reference);
    assert_eq!(review.destination_ref, reference);
    push_rewrite(root, &review).unwrap();
    assert_eq!(git(&remote, &["rev-parse", &reference]), review.local_oid);
    assert_eq!(git(&remote, &["rev-parse", "refs/heads/topic"]), base);
}
