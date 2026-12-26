use super::*;
use crate::git::operations::{before_next_branch_transaction, rename_branch};

#[test]
fn moved_tip_after_review_survives_rename_safe_force_and_worktree_removal() {
    for action in ["rename", "safe", "force", "remove", "remove-force"] {
        let (_dir, root, linked, tip) = setup();
        let path = Path::new(&root);
        let removing = action.starts_with("remove");
        if !removing {
            git(Path::new(&linked), &["switch", "--detach"]);
        }
        git(path, &["config", "branch.feature.description", "keep me"]);
        git(path, &["commit", "--allow-empty", "-qm", "replacement"]);
        let replacement = git(path, &["rev-parse", "HEAD"]);
        let writer = path.to_owned();
        let target = Path::new(&linked).to_owned();
        before_next_branch_transaction(move || {
            assert_eq!(target.exists(), !removing);
            git(&writer, &["update-ref", "refs/heads/feature", "HEAD"]);
        });
        match action {
            "rename" => {
                assert!(rename_branch(&root, "feature", "other", &tip).is_err());
                assert!(git(path, &["branch", "--list", "other"]).is_empty());
            }
            "safe" | "force" => {
                assert!(delete_branch(&root, "feature", &tip, action == "force").is_err());
            }
            _ => {
                let outcome = remove(
                    &root,
                    &linked,
                    &tip,
                    Some("feature"),
                    true,
                    action == "remove-force",
                )
                .unwrap();
                assert!(matches!(
                    outcome,
                    RemoveOutcome::Removed {
                        branch_deleted: false,
                        warning: Some(_)
                    }
                ));
            }
        }
        assert_eq!(
            git(path, &["rev-parse", "feature"]),
            replacement,
            "{action}"
        );
        assert_eq!(git(path, &["rev-parse", "feature@{1}"]), tip);
        assert_eq!(
            git(path, &["config", "branch.feature.description"]),
            "keep me"
        );
    }
}

#[test]
fn linked_checkout_in_prepared_hook_aborts_deletion_and_keeps_metadata() {
    for force in [false, true] {
        let (_dir, root, linked, tip) = setup();
        let path = Path::new(&root);
        git(path, &["branch", "topic"]);
        git(path, &["config", "branch.topic.description", "keep me"]);
        git(path, &["pack-refs", "--all"]);
        install_reference_hook(
            &root,
            r#"#!/bin/sh
test "$1" = prepared || exit 0
while read old new ref; do
    if test "$ref" = refs/heads/topic; then
        unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX
        git -c core.hooksPath=/dev/null -C '../linked tree [æ]' switch topic || exit 1
    fi
done
"#,
        );
        let err = delete_branch(&root, "topic", &tip, force).unwrap_err();
        assert!(err.message.contains("checked out"), "{err:?}");
        assert_eq!(
            git(Path::new(&linked), &["symbolic-ref", "HEAD"]),
            "refs/heads/topic"
        );
        assert_eq!(git(Path::new(&linked), &["rev-parse", "HEAD"]), tip);
        assert_eq!(git(path, &["rev-parse", "topic@{0}"]), tip);
        assert_eq!(
            git(path, &["config", "branch.topic.description"]),
            "keep me"
        );
    }
}

#[test]
fn rename_retargets_linked_head_preserves_history_and_cleans_only_source_config() {
    let (_dir, root, linked, _) = setup();
    let path = Path::new(&root);
    let linked = Path::new(&linked);
    git(linked, &["commit", "--allow-empty", "-qm", "linked change"]);
    let tip = git(linked, &["rev-parse", "HEAD"]);
    let log = git(linked, &["reflog", "show", "--format=%H %gs", "feature"]);
    git(
        path,
        &["config", "branch.feature.description", "description"],
    );
    git(
        path,
        &["config", "branch.feature.more.description", "unrelated"],
    );
    git(path, &["pack-refs", "--all"]);
    rename_branch(&root, "feature", "new/name", &tip).unwrap();
    assert_eq!(
        git(linked, &["symbolic-ref", "HEAD"]),
        "refs/heads/new/name"
    );
    assert_eq!(git(linked, &["rev-parse", "HEAD"]), tip);
    assert_eq!(git(path, &["branch", "--show-current"]), "main");
    assert!(git(path, &["branch", "--list", "feature"]).is_empty());
    assert!(git(path, &["reflog", "show", "--format=%H %gs", "new/name"]).ends_with(&log));
    assert_eq!(
        git(path, &["config", "branch.new/name.description"]),
        "description"
    );
    assert!(GitCommand::run(
        &["config", "--get", "branch.feature.description"],
        Some(path)
    )
    .is_err());
    git(linked, &["switch", "--detach"]);
    assert_eq!(
        delete_branch(&root, "new/name", &tip, true).unwrap(),
        BranchDeleteOutcome::Deleted
    );
    assert!(GitCommand::run(&["reflog", "exists", "refs/heads/new/name"], Some(path)).is_err());
    assert!(GitCommand::run(
        &["config", "--get", "branch.new/name.description"],
        Some(path)
    )
    .is_err());
    assert_eq!(
        git(path, &["config", "branch.feature.more.description"]),
        "unrelated"
    );
}

#[test]
fn failed_config_cleanup_after_worktree_removal_reports_completed_deletion() {
    let (_dir, root, linked, tip) = setup();
    let path = Path::new(&root);
    git(
        path,
        &["config", "branch.feature.description", "description"],
    );
    fs::write(path.join(".git/config.lock"), "busy").unwrap();
    let result = remove(&root, &linked, &tip, Some("feature"), true, false).unwrap();
    assert!(
        matches!(result, RemoveOutcome::Removed { branch_deleted: true, warning: Some(w) } if w.contains("configuration"))
    );
    assert!(!Path::new(&linked).exists());
    assert!(git(path, &["branch", "--list", "feature"]).is_empty());
    assert_eq!(
        git(path, &["config", "branch.feature.description"]),
        "description"
    );
}

#[test]
fn a_new_source_tip_after_copy_is_never_deleted_or_rolled_back() {
    let (_dir, root, linked, tip) = setup();
    let path = Path::new(&root);
    git(Path::new(&linked), &["switch", "--detach"]);
    git(path, &["commit", "--allow-empty", "-qm", "new main"]);
    let writer = path.to_owned();
    before_next_branch_transaction(move || {
        before_next_branch_transaction(move || {
            git(&writer, &["update-ref", "refs/heads/feature", "HEAD"]);
        });
    });
    let failure = rename_branch(&root, "feature", "copied", &tip).unwrap_err();
    assert!(failure.message.contains("copy"), "{failure:?}");
    assert_eq!(
        git(path, &["rev-parse", "feature"]),
        git(path, &["rev-parse", "HEAD"])
    );
    assert_eq!(git(path, &["rev-parse", "copied"]), tip);
}

#[test]
fn detached_worktree_operation_and_symbolic_refs_remain_protected() {
    let (_dir, root, linked, tip) = setup();
    let path = Path::new(&root);
    git(Path::new(&linked), &["bisect", "start"]);
    git(Path::new(&linked), &["switch", "--detach"]);
    assert!(delete_branch(&root, "feature", &tip, true).is_err());
    git(
        path,
        &["symbolic-ref", "refs/heads/alias", "refs/heads/main"],
    );
    assert!(delete_branch(&root, "alias", &tip, true).is_err());
    assert!(rename_branch(&root, "alias", "other", &tip).is_err());
    assert_eq!(
        git(path, &["symbolic-ref", "refs/heads/alias"]),
        "refs/heads/main"
    );
    assert_eq!(git(path, &["rev-parse", "main"]), tip);
}

#[test]
fn checkout_visible_only_after_commit_reports_the_recovery_oid_without_recreating() {
    let (_dir, root, linked, tip) = setup();
    let path = Path::new(&root);
    git(path, &["branch", "topic"]);
    git(path, &["config", "branch.topic.description", "keep me"]);
    // Model a switch that already resolved the commit and writes HEAD after
    // GitGui's last validation. Ordinary switch wouldn't resolve a deleted name.
    install_reference_hook(
        &root,
        r#"#!/bin/sh
test "$1" = committed || exit 0
while read old new ref; do
    if test "$ref" = refs/heads/topic; then
        unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX
        git -c core.hooksPath=/dev/null -C '../linked tree [æ]' symbolic-ref HEAD refs/heads/topic
    fi
done
"#,
    );
    let outcome = delete_branch(&root, "topic", &tip, true).unwrap();
    assert!(matches!(outcome, BranchDeleteOutcome::DeletedWithWarning(w) if w.contains(&tip)));
    assert_eq!(
        git(Path::new(&linked), &["symbolic-ref", "HEAD"]),
        "refs/heads/topic"
    );
    assert!(git(path, &["branch", "--list", "topic"]).is_empty());
    assert_eq!(
        git(path, &["config", "branch.topic.description"]),
        "keep me"
    );
}

#[test]
fn safe_delete_checks_the_literal_branch_even_with_an_ambiguous_revision() {
    let (_dir, root, linked, _) = setup();
    let path = Path::new(&root);
    let linked = Path::new(&linked);
    git(linked, &["commit", "--allow-empty", "-qm", "unmerged"]);
    let tip = git(linked, &["rev-parse", "HEAD"]);
    git(linked, &["switch", "--detach"]);
    git(path, &["tag", "refs/heads/feature", "main"]);
    assert_eq!(
        delete_branch(&root, "feature", &tip, false).unwrap(),
        BranchDeleteOutcome::NotMerged
    );
    assert_eq!(git(path, &["rev-parse", "feature"]), tip);
}

#[test]
fn destination_created_before_copy_and_destination_moved_after_copy_survive() {
    for after_copy in [false, true] {
        let (_dir, root, linked, tip) = setup();
        let path = Path::new(&root);
        git(Path::new(&linked), &["switch", "--detach"]);
        git(path, &["commit", "--allow-empty", "-qm", "external"]);
        let writer = path.to_owned();
        let change = move || {
            git(&writer, &["update-ref", "refs/heads/another", "HEAD"]);
        };
        if after_copy {
            before_next_branch_transaction(move || before_next_branch_transaction(change));
        } else {
            before_next_branch_transaction(change);
        }
        assert!(rename_branch(&root, "feature", "another", &tip).is_err());
        assert_eq!(git(path, &["rev-parse", "feature"]), tip);
        assert_eq!(
            git(path, &["rev-parse", "another"]),
            git(path, &["rev-parse", "HEAD"])
        );
    }
}

#[test]
fn external_switch_to_an_equal_tip_is_not_undone_by_rename() {
    let (_dir, root, linked, tip) = setup();
    let path = Path::new(&root);
    git(path, &["branch", "external"]);
    let writer = Path::new(&linked).to_owned();
    before_next_branch_transaction(move || {
        git(&writer, &["switch", "external"]);
    });
    let failure = rename_branch(&root, "feature", "copy", &tip).unwrap_err();
    assert!(failure.message.contains("copy"), "{failure:?}");
    assert_eq!(
        git(Path::new(&linked), &["branch", "--show-current"]),
        "external"
    );
    assert_eq!(git(path, &["rev-parse", "feature"]), tip);
    assert_eq!(git(path, &["rev-parse", "copy"]), tip);
}

#[test]
fn detached_linked_rebase_protects_the_branch_and_pending_update_refs() {
    let (_dir, root, linked, _) = setup();
    let path = Path::new(&root);
    let linked = Path::new(&linked);
    for (tree, contents) in [(path, "main"), (linked, "feature")] {
        fs::write(tree.join("conflict"), contents).unwrap();
        git(tree, &["add", "conflict"]);
        git(tree, &["commit", "-qm", contents]);
    }
    let tip = git(linked, &["rev-parse", "HEAD"]);
    git(linked, &["branch", "pending"]);
    assert!(GitCommand::run(&["rebase", "--update-refs", "main"], Some(linked)).is_err());
    assert_eq!(git(linked, &["branch", "--show-current"]), "");
    for name in ["feature", "pending"] {
        let err = delete_branch(&root, name, &tip, true).unwrap_err();
        assert!(err.message.contains("rebase"), "{err:?}");
        assert_eq!(git(path, &["rev-parse", name]), tip);
    }
    git(linked, &["rebase", "--abort"]);
    assert_eq!(git(linked, &["branch", "--show-current"]), "feature");
}

#[test]
fn active_linked_checkout_locks_after_preflight_abort_before_either_ref_changes() {
    for lock_name in ["index.lock", "HEAD.lock"] {
        let (_dir, root, linked, tip) = setup();
        let path = Path::new(&root);
        git(path, &["branch", "topic"]);
        let lock_path = git_path(
            Path::new(&linked),
            &[
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                lock_name,
            ],
        )
        .unwrap();
        let lock = lock_path.clone();
        before_next_branch_transaction(move || fs::write(lock, "external work").unwrap());
        let failure = delete_branch(&root, "topic", &tip, true).unwrap_err();
        assert!(failure.message.contains(lock_name), "{failure:?}");
        assert_eq!(fs::read_to_string(lock_path).unwrap(), "external work");
        assert_eq!(git(path, &["rev-parse", "topic"]), tip);
        assert!(git(path, &["for-each-ref", "refs/gitgui"]).is_empty());
    }
}

#[test]
fn recovery_and_deletion_are_one_transaction_even_when_a_hook_vetoes_recovery() {
    let (_dir, root, _, tip) = setup();
    let path = Path::new(&root);
    git(path, &["branch", "topic"]);
    install_reference_hook(
        &root,
        r#"#!/bin/sh
test "$1" = prepared || exit 0
while read old new ref; do
    case "$ref" in
        refs/gitgui/deleted-branches/*) exit 1 ;;
    esac
done
"#,
    );
    assert!(delete_branch(&root, "topic", &tip, false).is_err());
    assert_eq!(git(path, &["rev-parse", "topic"]), tip);
    assert!(git(path, &["for-each-ref", "refs/gitgui"]).is_empty());
}

#[test]
fn restore_repairs_a_late_checkout_without_overwriting_local_changes_or_a_new_tip() {
    use crate::git::{operations::restore_branch, repository::load_repository};
    let (_dir, root, linked, tip) = setup();
    let path = Path::new(&root);
    let name = "topic/æ";
    git(path, &["branch", name]);
    assert_eq!(
        delete_branch(&root, name, &tip, false).unwrap(),
        BranchDeleteOutcome::Deleted
    );
    let saved = load_repository(&root)
        .unwrap()
        .deleted_branches
        .pop()
        .unwrap();
    assert!(saved.worktree_paths.is_empty());
    let checkout = Path::new(&linked);
    git(checkout, &["symbolic-ref", "HEAD", "refs/heads/topic/æ"]);
    fs::write(checkout.join("work"), "staged").unwrap();
    git(checkout, &["add", "work"]);
    fs::write(checkout.join("work"), "unstaged").unwrap();
    assert!(restore_branch(&root, &saved)
        .unwrap_err()
        .message
        .contains("Worktrees changed"));
    let changed = load_repository(&linked)
        .unwrap()
        .deleted_branches
        .pop()
        .unwrap();
    assert_eq!(changed.worktree_paths.len(), 1);
    assert_eq!(
        fs::canonicalize(&changed.worktree_paths[0]).unwrap(),
        checkout.canonicalize().unwrap()
    );
    restore_branch(&linked, &changed).unwrap();
    assert_eq!(git(checkout, &["rev-parse", "HEAD"]), tip);
    assert_eq!(git(checkout, &["show", ":work"]), "staged");
    assert_eq!(
        fs::read_to_string(checkout.join("work")).unwrap(),
        "unstaged"
    );
    assert!(git(path, &["for-each-ref", "refs/gitgui"]).is_empty());
    assert!(restore_branch(&root, &changed).is_err());
}

#[test]
fn removal_recovery_survives_gc_and_rejects_replaced_branches_and_saved_refs() {
    use crate::git::{operations::restore_branch, repository::load_repository};
    let (_dir, root, linked, main) = setup();
    let path = Path::new(&root);
    git(
        Path::new(&linked),
        &["commit", "--allow-empty", "-qm", "unmerged"],
    );
    let tip = git(Path::new(&linked), &["rev-parse", "HEAD"]);
    let outcome = remove(&root, &linked, &tip, Some("feature"), true, true).unwrap();
    assert!(matches!(
        outcome,
        RemoveOutcome::Removed {
            branch_deleted: true,
            warning: None
        }
    ));
    git(path, &["reflog", "expire", "--expire=now", "--all"]);
    git(path, &["gc", "--prune=now"]);
    let mut snapshot = load_repository(&root).unwrap();
    assert!(!snapshot.commits.iter().any(|c| c.hash == tip));
    let entry = snapshot.deleted_branches.pop().unwrap();
    assert_eq!(entry.target, tip);
    let saved = git(
        path,
        &["for-each-ref", "--format=%(refname)", "refs/gitgui"],
    );
    let writer = path.to_owned();
    before_next_branch_transaction(move || {
        git(&writer, &["branch", "feature"]);
    });
    assert!(restore_branch(&root, &entry).is_err());
    assert_eq!(git(path, &["rev-parse", "feature"]), main);
    assert_eq!(git(path, &["rev-parse", &saved]), tip);
    assert!(load_repository(&root).unwrap().deleted_branches.is_empty());
    git(path, &["branch", "-d", "feature"]);
    git(path, &["update-ref", &saved, &main]);
    assert!(restore_branch(&root, &entry).is_err());
    assert!(load_repository(&root).unwrap().deleted_branches.is_empty());
    assert!(git(path, &["branch", "--list", "feature"]).is_empty());
    assert_eq!(git(path, &["rev-parse", &saved]), main);
}
