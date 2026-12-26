use super::command::{test_git as run, test_metrics, GitCommand};
use super::tag_operations::*;
use std::{
    fs,
    path::{Path, PathBuf},
};

struct Fixture {
    dir: tempfile::TempDir,
    local: PathBuf,
    peer: PathBuf,
    remote: PathBuf,
}
fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let remote = dir.path().join("remote.git");
    let local = dir.path().join("local");
    let peer = dir.path().join("peer");
    run(
        dir.path(),
        &["init", "--bare", "-b", "main", remote.to_str().unwrap()],
    );
    let clone_and_configure = |path: &Path| {
        run(
            dir.path(),
            &["clone", remote.to_str().unwrap(), path.to_str().unwrap()],
        );
        run(path, &["config", "user.name", "Tag Test"]);
        run(path, &["config", "user.email", "tags@example.test"]);
        run(path, &["config", "tag.gpgSign", "false"]);
    };
    clone_and_configure(&local);
    fs::write(local.join("file"), "base").unwrap();
    run(&local, &["add", "."]);
    run(&local, &["commit", "-m", "base"]);
    run(&local, &["push", "-u", "origin", "main"]);
    clone_and_configure(&peer);
    Fixture {
        dir,
        local,
        peer,
        remote,
    }
}

#[test]
fn main_push_sends_branch_and_lightweight_tags_with_one_network_command() {
    let f = fixture();
    let root = f.local.to_str().unwrap();
    run(&f.local, &["commit", "--allow-empty", "-m", "next"]);
    run(&f.local, &["tag", "release"]);
    test_metrics::take();
    assert!(push(root).unwrap().tag_error.is_none());
    assert_eq!(test_metrics::take().0, 3);
    let head = run(&f.local, &["rev-parse", "HEAD"]);
    assert_eq!(run(&f.remote, &["rev-parse", "refs/heads/main"]), head);
    assert_eq!(run(&f.remote, &["rev-parse", "refs/tags/release"]), head);
}

#[test]
fn detached_push_ignores_configured_branch_mappings() {
    let f = fixture();
    let root = f.local.to_str().unwrap();
    let base = run(&f.remote, &["rev-parse", "refs/heads/main"]);
    run(&f.local, &["commit", "--allow-empty", "-m", "unpublished"]);
    let next = run(&f.local, &["rev-parse", "HEAD"]);
    run(
        &f.local,
        &[
            "config",
            "remote.origin.push",
            "refs/heads/main:refs/heads/main",
        ],
    );
    run(&f.local, &["switch", "--detach"]);
    run(&f.local, &["tag", "detached"]);
    assert!(push(root).unwrap().tag_error.is_none());
    assert_eq!(run(&f.remote, &["rev-parse", "refs/tags/detached"]), next);
    assert_eq!(run(&f.remote, &["rev-parse", "refs/heads/main"]), base);
    run(&f.local, &["switch", "main"]);
    run(&f.local, &["config", "push.default", "nothing"]);
    push(root).unwrap();
    assert_eq!(run(&f.remote, &["rev-parse", "refs/heads/main"]), next);
}

#[test]
fn push_refuses_ambiguous_upstreams_before_publishing_any_ref() {
    let f = fixture();
    let root = f.local.to_str().unwrap();
    let base = run(&f.local, &["rev-parse", "HEAD"]);
    run(&f.local, &["commit", "--allow-empty", "-m", "local"]);
    run(&f.local, &["tag", "local"]);
    // The last value matches the current name, so even simple mode could
    // publish if it silently selected that value.
    run(
        &f.local,
        &["config", "branch.main.merge", "refs/heads/other"],
    );
    run(
        &f.local,
        &["config", "--add", "branch.main.merge", "refs/heads/main"],
    );
    for mode in ["upstream", "tracking", "simple"] {
        run(&f.local, &["config", "push.default", mode]);
        assert!(push(root).is_err(), "{mode}");
    }
    assert_eq!(
        run(&f.remote, &["show-ref"]),
        format!("{base} refs/heads/main")
    );
    run(&f.local, &["config", "push.default", "upstream"]);
    run(
        &f.local,
        &[
            "config",
            "--replace-all",
            "branch.main.merge",
            "refs/heads/other",
        ],
    );
    push(root).unwrap();
    assert_eq!(
        run(&f.remote, &["rev-parse", "refs/heads/other"]),
        run(&f.local, &["rev-parse", "HEAD"])
    );
    assert_eq!(run(&f.remote, &["rev-parse", "refs/heads/main"]), base);
}

#[test]
fn push_preserves_unicode_whitespace_in_the_checked_out_branch() {
    let f = fixture();
    let root = f.local.to_str().unwrap();
    let base = run(&f.local, &["rev-parse", "HEAD"]);
    run(
        &f.local,
        &["commit", "--allow-empty", "-m", "unpublished main"],
    );
    run(&f.local, &["switch", "-c", "main\u{a0}"]);
    run(
        &f.local,
        &["commit", "--allow-empty", "-m", "distinct branch"],
    );
    let head = run(&f.local, &["rev-parse", "HEAD"]);
    push(root).unwrap();
    assert_eq!(run(&f.remote, &["rev-parse", "refs/heads/main"]), base);
    assert_eq!(
        run(&f.remote, &["rev-parse", "refs/heads/main\u{a0}"]),
        head
    );
}

#[test]
fn fetch_rejects_mappings_into_local_tags_including_embedded_wildcards() {
    let f = fixture();
    let root = f.local.to_str().unwrap();
    let old = run(&f.local, &["rev-parse", "HEAD"]);
    run(&f.local, &["tag", "v1"]);
    run(&f.peer, &["commit", "--allow-empty", "-m", "remote"]);
    run(
        &f.peer,
        &[
            "push",
            "origin",
            "HEAD:refs/heads/tags",
            "HEAD:refs/heads/t",
        ],
    );
    for spec in [
        "+refs/heads/*:refs/*/v1",
        "+refs/heads/*:refs/*ags/v1",
        "+refs/heads/*:refs/*",
        "+refs/heads/t:refs/tags/v1",
        "+refs/heads/t:tags/v1",
    ] {
        run(&f.local, &["config", "remote.origin.fetch", spec]);
        test_metrics::take();
        assert!(fetch(root).is_err(), "{spec}");
        assert_eq!(test_metrics::take().0, 2, "{spec} reached git fetch");
        assert_eq!(run(&f.local, &["rev-parse", "refs/tags/v1"]), old);
    }
    run(
        &f.local,
        &[
            "config",
            "remote.origin.fetch",
            "+refs/heads/*:refs/remotes/origin/*",
        ],
    );
    assert!(fetch(root).unwrap().conflicts.is_empty());
    assert_eq!(
        run(&f.local, &["rev-parse", "refs/remotes/origin/tags"]),
        run(&f.peer, &["rev-parse", "HEAD"])
    );
    assert_eq!(run(&f.local, &["rev-parse", "refs/tags/v1"]), old);
}

#[test]
fn fetch_returns_conflicts_without_overwriting_or_pruning_local_tags() {
    let f = fixture();
    let root = f.local.to_str().unwrap();
    let names = ["conflict", "release\u{a0}candidate\u{a0}"];
    for name in names {
        run(&f.local, &["tag", name]);
    }
    run(&f.local, &["tag", "local-only"]);
    let old = run(&f.local, &["rev-parse", "HEAD"]);
    run(
        &f.local,
        &[
            "config",
            "--add",
            "remote.origin.fetch",
            "+refs/tags/*:refs/tags/*",
        ],
    );
    run(&f.local, &["config", "remote.origin.pruneTags", "true"]);
    run(&f.peer, &["commit", "--allow-empty", "-m", "remote next"]);
    for name in names {
        run(&f.peer, &["tag", name]);
    }
    run(&f.peer, &["tag", "new-tag"]);
    run(&f.peer, &["push", "--tags", "origin", "main"]);
    let new = run(&f.peer, &["rev-parse", "HEAD"]);
    test_metrics::take();
    let result = fetch(root).unwrap();
    assert_eq!(test_metrics::take().0, 3);
    assert_eq!(result.conflicts.len(), names.len());
    for name in names {
        let conflict = result.conflicts.iter().find(|c| c.name == name).unwrap();
        assert_eq!(conflict.local_object_id, old);
        assert_eq!(conflict.remote_object_id, new);
        assert_eq!(
            run(&f.local, &["rev-parse", &format!("refs/tags/{name}")]),
            old
        );
    }
    assert_eq!(run(&f.local, &["rev-parse", "refs/tags/local-only"]), old);
    assert_eq!(run(&f.local, &["rev-parse", "refs/tags/new-tag"]), new);
    assert_eq!(
        run(&f.local, &["rev-parse", "refs/remotes/origin/main"]),
        new
    );
    apply_fetched_tags(root, &result.conflicts).unwrap();
    for name in names {
        assert_eq!(
            run(&f.local, &["rev-parse", &format!("refs/tags/{name}")]),
            new
        );
    }
    assert!(apply_fetched_tags(root, &result.conflicts).is_err());
}

#[test]
fn tag_checkout_is_detached_and_preserves_changes_on_failure() {
    let f = fixture();
    let root = f.local.to_str().unwrap();
    let base = run(&f.local, &["rev-parse", "HEAD"]);
    run(&f.local, &["tag", "release"]);
    fs::write(f.local.join("file"), "next").unwrap();
    run(&f.local, &["commit", "-am", "next"]);
    fs::write(f.local.join("file"), "dirty").unwrap();
    assert!(checkout(root, "release", &base).is_err());
    assert_eq!(fs::read_to_string(f.local.join("file")).unwrap(), "dirty");
    fs::write(f.local.join("file"), "next").unwrap();
    checkout(root, "release", &base).unwrap();
    assert_eq!(run(&f.local, &["rev-parse", "HEAD"]), base);
    assert!(GitCommand::run(&["symbolic-ref", "--quiet", "HEAD"], Some(&f.local)).is_err());
}

#[test]
fn annotation_hover_is_one_bounded_read_and_checks_the_reviewed_object() {
    let f = fixture();
    let root = f.local.to_str().unwrap();
    let message = "Release message\n\nExample -----BEGIN SSH SIGNATURE----- here\nMore detail";
    run(&f.local, &["tag", "-a", "annotated", "-m", message]);
    let object = run(&f.local, &["rev-parse", "refs/tags/annotated"]);
    test_metrics::take();
    let result = details(root, "annotated", &object).unwrap();
    assert_eq!(test_metrics::take().0, 1);
    assert!(result.annotated);
    assert_eq!(result.tagger.as_deref(), Some("Tag Test"));
    assert!(!result.has_signature);
    assert_eq!(result.message.as_deref(), Some(message));
    let head = run(&f.local, &["rev-parse", "HEAD"]);
    assert!(details(root, "annotated", &head).is_err());
    let signed =
        format!("{message}\n\n-----BEGIN SSH SIGNATURE-----\nexample\n-----END SSH SIGNATURE-----");
    run(&f.local, &["tag", "-a", "signed", "-m", &signed]);
    let object = run(&f.local, &["rev-parse", "refs/tags/signed"]);
    let result = details(root, "signed", &object).unwrap();
    assert!(result.has_signature);
    assert_eq!(result.message.as_deref(), Some(message));
}

#[test]
fn selected_tag_push_uses_reviewed_object_and_does_not_push_other_tags() {
    let f = fixture();
    let root = f.local.to_str().unwrap();
    run(&f.local, &["tag", "selected"]);
    run(&f.local, &["tag", "-a", "other", "-m", "other release"]);
    run(&f.local, &["config", "push.followTags", "true"]);
    let object = run(&f.local, &["rev-parse", "HEAD"]);
    push_tag(root, "selected", &object).unwrap();
    assert_eq!(run(&f.remote, &["tag", "--list"]), "selected");
    run(&f.local, &["commit", "--allow-empty", "-m", "next"]);
    run(&f.local, &["tag", "-f", "selected"]);
    assert!(push_tag(root, "selected", &object).is_err());
}

#[test]
fn reviewed_replacement_batch_is_constant_work_and_rejects_stale_local_refs_atomically() {
    let f = fixture();
    let root = f.local.to_str().unwrap();
    let old = run(&f.local, &["rev-parse", "HEAD"]);
    run(&f.local, &["commit", "--allow-empty", "-m", "next"]);
    let new = run(&f.local, &["rev-parse", "HEAD"]);
    let commands = (0..20)
        .map(|i| format!("create refs/tags/t{i} {old}\n"))
        .collect::<String>();
    GitCommand::run_with_stdin(
        &["update-ref", "--stdin"],
        Some(&f.local),
        commands.as_bytes(),
    )
    .unwrap();
    let conflicts = (0..20)
        .map(|i| TagFetchConflict {
            name: format!("t{i}"),
            local_object_id: old.clone(),
            remote_object_id: new.clone(),
        })
        .collect::<Vec<_>>();
    run(&f.local, &["update-ref", "refs/tags/t19", &new]);
    assert!(apply_fetched_tags(root, &conflicts).is_err());
    assert_eq!(run(&f.local, &["rev-parse", "refs/tags/t0"]), old);
    run(&f.local, &["update-ref", "refs/tags/t19", &old]);
    test_metrics::take();
    apply_fetched_tags(root, &conflicts).unwrap();
    assert_eq!(test_metrics::take().0, 3);
    assert_eq!(run(&f.local, &["rev-parse", "refs/tags/t0"]), new);
}

#[test]
fn fetched_tags_require_full_nonzero_object_ids_in_sha256_repositories() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    let root = path.to_str().unwrap();
    run(path, &["init", "--object-format=sha256", "-b", "main"]);
    let blob = |data: &[u8]| {
        GitCommand::run_with_stdin(&["hash-object", "-w", "--stdin"], Some(path), data)
            .unwrap()
            .trim()
            .to_owned()
    };
    let old = blob(b"old");
    let new = blob(b"new");
    run(path, &["update-ref", "refs/tags/blob", &old]);
    let replace = |local: &str, remote: &str| {
        apply_fetched_tags(
            root,
            &[TagFetchConflict {
                name: "blob".into(),
                local_object_id: local.into(),
                remote_object_id: remote.into(),
            }],
        )
    };
    assert!(replace(&old[..40], &new[..40]).is_err());
    assert!(replace(&old[..40], &new).is_err());
    assert!(replace(&old, &new[..40]).is_err());
    assert!(replace(&old, &"0".repeat(64)).is_err());
    assert_eq!(run(path, &["rev-parse", "refs/tags/blob"]), old);
    replace(&old, &new).unwrap();
    assert_eq!(run(path, &["rev-parse", "refs/tags/blob"]), new);
}

#[test]
fn first_push_sets_tracking_and_does_not_override_an_explicit_opt_out() {
    let f = fixture();
    let root = f.local.to_str().unwrap();
    run(&f.local, &["switch", "-c", "feature/first"]);
    run(&f.local, &["commit", "--allow-empty", "-m", "publish"]);
    push(root).unwrap();
    assert_eq!(
        run(&f.local, &["rev-parse", "--abbrev-ref", "@{upstream}"]),
        "origin/feature/first"
    );
    assert_eq!(
        run(&f.remote, &["rev-parse", "refs/heads/feature/first"]),
        run(&f.local, &["rev-parse", "HEAD"])
    );
    run(&f.local, &["config", "push.autoSetupRemote", "false"]);
    run(&f.local, &["switch", "-c", "manual"]);
    assert!(push(root).is_err());
    assert!(run(&f.remote, &["branch", "--list", "manual"]).is_empty());
}

#[test]
fn pull_fetches_the_upstream_and_respects_the_configured_divergence_strategy() {
    for mode in ["default", "pull.ff", "merge.ff", "rebase"] {
        let f = fixture();
        let root = f.local.to_str().unwrap();
        let pull = || super::operations::pull(root);
        run(&f.peer, &["commit", "--allow-empty", "-m", "remote"]);
        run(&f.peer, &["push"]);
        pull().unwrap();
        let head = run(&f.peer, &["rev-parse", "HEAD"]);
        assert_eq!(run(&f.local, &["rev-parse", "HEAD"]), head);
        assert_eq!(run(&f.local, &["rev-parse", "@{upstream}"]), head);
        fs::write(f.local.join("mine"), "local").unwrap();
        run(&f.local, &["add", "mine"]);
        run(&f.local, &["commit", "-m", "local"]);
        let mine = run(&f.local, &["rev-parse", "HEAD"]);
        run(&f.peer, &["commit", "--allow-empty", "-m", "remote again"]);
        run(&f.peer, &["push"]);
        let theirs = run(&f.peer, &["rev-parse", "HEAD"]);
        match mode {
            "pull.ff" | "merge.ff" => {
                run(&f.local, &["config", mode, "only"]);
                assert!(pull().is_err());
                assert_eq!(run(&f.local, &["rev-parse", "HEAD"]), mine);
            }
            "rebase" => {
                run(&f.local, &["config", "pull.rebase", "false"]);
                run(&f.local, &["config", "branch.main.rebase", "true"]);
                pull().unwrap();
                assert_eq!(run(&f.local, &["rev-parse", "HEAD^"]), theirs);
                assert_eq!(run(&f.local, &["log", "-1", "--format=%s"]), "local");
            }
            _ => {
                pull().unwrap();
                assert_eq!(run(&f.local, &["rev-parse", "HEAD^1"]), mine);
                assert_eq!(run(&f.local, &["rev-parse", "HEAD^2"]), theirs);
            }
        }
        assert_eq!(fs::read_to_string(f.local.join("mine")).unwrap(), "local");
    }
}

#[test]
fn pull_preserves_ignored_local_files_even_on_divergence() {
    let f = fixture();
    let root = f.local.to_str().unwrap();
    fs::write(f.local.join(".git/info/exclude"), "/settings\n").unwrap();
    fs::write(f.local.join("settings"), "private").unwrap();
    fs::write(f.peer.join("settings"), "incoming").unwrap();
    run(&f.peer, &["add", "settings"]);
    run(&f.peer, &["commit", "-m", "new settings"]);
    run(&f.peer, &["push"]);
    run(&f.local, &["commit", "--allow-empty", "-m", "local"]);
    let head = run(&f.local, &["rev-parse", "HEAD"]);
    let error = super::operations::pull(root).unwrap_err();
    assert!(error.message.contains("ignored"), "{error:?}");
    assert_eq!(run(&f.local, &["rev-parse", "HEAD"]), head);
    assert_eq!(
        fs::read_to_string(f.local.join("settings")).unwrap(),
        "private"
    );
}

#[test]
fn push_identifies_a_rejected_upstream_even_when_a_tag_was_published() {
    let f = fixture();
    let root = f.local.to_str().unwrap();
    run(&f.peer, &["commit", "--allow-empty", "-m", "remote"]);
    run(&f.peer, &["push"]);
    run(&f.local, &["commit", "--allow-empty", "-m", "local"]);
    let rejected = push(root).unwrap();
    assert_eq!(rejected.rejected_upstream.as_deref(), Some("main"));
    assert!(rejected.tag_error.unwrap().contains("Pull"));
    run(&f.local, &["fetch", "origin"]);
    run(&f.local, &["tag", "published"]);
    let partial = push(root).unwrap();
    assert_eq!(partial.rejected_upstream.as_deref(), Some("main"));
    assert!(partial.tag_error.unwrap().contains("Some refs"));
    assert_eq!(
        run(&f.remote, &["rev-parse", "refs/tags/published"]),
        run(&f.local, &["rev-parse", "HEAD"])
    );
    run(
        &f.local,
        &[
            "config",
            "remote.origin.pushurl",
            f.remote.to_str().unwrap(),
        ],
    );
    assert!(push(root).is_err());
}

#[test]
fn rejected_push_to_a_rewritten_or_additional_url_does_not_offer_pull() {
    for rewrite in [true, false] {
        let f = fixture();
        let root = f.local.to_str().unwrap();
        let other = f.dir.path().join("other.git");
        let url = other.to_str().unwrap();
        run(f.dir.path(), &["init", "--bare", "-b", "main", url]);
        run(&f.peer, &["commit", "--allow-empty", "-m", "remote"]);
        run(&f.peer, &["push", url, "main"]);
        let base = run(&f.local, &["rev-parse", "HEAD"]);
        run(&f.local, &["commit", "--allow-empty", "-m", "local"]);
        let local = run(&f.local, &["rev-parse", "HEAD"]);
        run(&f.local, &["tag", "published"]);
        if rewrite {
            let origin = run(&f.local, &["config", "remote.origin.url"]);
            run(
                &f.local,
                &["config", &format!("url.{url}.pushInsteadOf"), &origin],
            );
        } else {
            run(&f.local, &["config", "--add", "remote.origin.url", url]);
        }

        let result = push(root).unwrap();
        assert!(result.rejected_upstream.is_none());
        assert!(!result.tag_error.unwrap().contains("Pull"));
        assert_eq!(run(&other, &["rev-parse", "refs/tags/published"]), local);
        assert_eq!(
            run(&other, &["rev-parse", "refs/heads/main"]),
            run(&f.peer, &["rev-parse", "HEAD"])
        );
        assert_eq!(
            run(&f.remote, &["rev-parse", "refs/heads/main"]),
            if rewrite { base } else { local }
        );
    }
}

#[test]
fn rebase_pull_with_no_incoming_commits_preserves_local_merges() {
    let f = fixture();
    let root = f.local.to_str().unwrap();
    run(&f.local, &["config", "pull.rebase", "true"]);
    run(&f.local, &["switch", "-c", "side"]);
    run(&f.local, &["commit", "--allow-empty", "-m", "side"]);
    run(&f.local, &["switch", "main"]);
    run(&f.local, &["commit", "--allow-empty", "-m", "local"]);
    run(&f.local, &["merge", "--no-edit", "side"]);
    let head = run(&f.local, &["rev-parse", "HEAD"]);
    super::operations::pull(root).unwrap();
    assert_eq!(run(&f.local, &["rev-parse", "HEAD"]), head);
}
