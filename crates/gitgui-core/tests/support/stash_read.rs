use super::*;
use crate::git::{
    command::{test_metrics, GitCommand},
    stash::STASH_ENCODING_HEADER,
};
use tempfile::TempDir;

mod stash_objects;

const SUBJECT: &str = "On main: fast fixture";

struct Repo {
    dir: TempDir,
}

impl Repo {
    fn new(format: &str) -> Self {
        let repo = Self {
            dir: tempfile::tempdir().unwrap(),
        };
        repo.git(&["init", "-q", &format!("--object-format={format}")]);
        repo
    }

    fn tree(&self, entries: &[(&str, &str, &str)]) -> String {
        let records = entries
            .iter()
            .map(|(path, mode, oid)| {
                format!(
                    "{mode} {} {oid}\t{path}\0",
                    if *mode == "160000" { "commit" } else { "blob" }
                )
            })
            .collect::<String>();
        self.input(&["mktree", "-z", "--missing"], records.as_bytes())
    }

    fn native(&self, before: &str, after: &str, untracked: Option<&str>) -> String {
        let h = self.commit(before, &[], None, "saved");
        let i = self.commit(before, &[&h], None, "saved");
        let mut parents = vec![h.as_str(), i.as_str()];
        let u = untracked.map(|tree| self.commit(tree, &[], None, "saved"));
        if let Some(u) = &u {
            parents.push(u);
        }
        self.commit(after, &parents, None, "saved")
    }

    fn inverse(&self) -> (String, String, String, String) {
        let a_tree = self.tree(&[("file", "100644", &self.blob(b"A\n"))]);
        let b_tree = self.tree(&[("file", "100644", &self.blob(b"B\n"))]);
        let h = self.commit(&a_tree, &[], None, "saved");
        let p = self.commit(&b_tree, &[&h], None, "saved");
        let i = self.commit(&b_tree, &[&p], None, "saved");
        let w = self.commit(&a_tree, &[&p, &i], Some(STASH_ENCODING_HEADER), "saved");
        (a_tree, b_tree, h, w)
    }
}

#[test]
fn native_raw_records_preserve_rename_deletion_type_binary_untracked_and_metadata() {
    let repo = Repo::new("sha1");
    let before = repo.blob(b"before\n");
    let after = repo.blob(b"after\n");
    let renamed = repo.blob(b"distinct renamed content\n");
    let binary = repo.blob(b"before\0binary");
    let binary_after = repo.blob(b"after\0binary");
    let target_text = repo.blob(b"target");
    let base = repo.tree(&[
        ("a.txt", "100644", &before),
        ("deleted.txt", "100644", &before),
        ("old.txt", "100644", &renamed),
        ("binary", "100644", &binary),
        ("kind", "100644", &target_text),
    ]);
    let saved = repo.tree(&[
        ("a.txt", "100644", &after),
        ("new.txt", "100644", &renamed),
        ("binary", "100644", &binary_after),
        ("kind", "120000", &target_text),
    ]);
    let u = repo.tree(&[("new\tline\n.txt", "100644", &after)]);
    let oid = repo.native(&base, &saved, Some(&u));
    let target = repo.store(&oid, SUBJECT);
    test_metrics::take();
    let plan = StashReadPlan::load_oid(repo.root(), &oid).unwrap();
    assert_eq!(test_metrics::take().0, 4);
    assert_eq!(plan.files.len(), 6);
    assert_eq!(
        plan.info(repo.root(), &target).unwrap().message,
        "fast fixture"
    );
    let renamed = plan
        .files
        .iter()
        .find(|file| file.path == "new.txt")
        .unwrap();
    assert_eq!(renamed.original_path.as_deref(), Some("old.txt"));
    assert_eq!(renamed.status, "R100");
    assert!(plan
        .files
        .iter()
        .any(|file| file.path == "kind" && file.status == "T"));
    let diff = plan.diff(repo.root(), "a.txt").unwrap();
    assert_eq!(diff.original_content, "before\n");
    assert_eq!(diff.modified_content, "after\n");
    assert_eq!(
        plan.diff(repo.root(), "new.txt")
            .unwrap()
            .original_path
            .as_deref(),
        Some("old.txt")
    );
    assert!(plan.diff(repo.root(), "binary").unwrap().is_binary);
    assert!(plan
        .diff(repo.root(), "deleted.txt")
        .unwrap()
        .modified_content
        .is_empty());
    assert_eq!(
        plan.diff(repo.root(), "kind").unwrap().modified_content,
        "target"
    );
    assert_eq!(
        plan.diff(repo.root(), "new\tline\n.txt")
            .unwrap()
            .modified_content,
        "after\n"
    );
    assert!(plan.diff(repo.root(), "../a.txt").is_err());
    assert!(plan.diff(repo.root(), "not-saved").is_err());
    repo.git(&["update-ref", "-d", "refs/stash"]);
    assert!(matches!(
        plan.info(repo.root(), &target),
        Err(StashError::TargetChanged) | Err(StashError::Invalid(_))
    ));
}

#[test]
fn custom_inverse_uses_synthetic_baseline_and_original_head_for_metadata() {
    let repo = Repo::new("sha256");
    let (_, _, h, w) = repo.inverse();
    let target = repo.store(&w, SUBJECT);
    test_metrics::take();
    let plan = StashReadPlan::load_oid(repo.root(), &w).unwrap();
    assert_eq!(test_metrics::take().0, 4);
    assert_eq!(plan.layout.original_head_oid, h);
    assert_eq!(plan.info(repo.root(), &target).unwrap().base_hash, h);
    assert_eq!(plan.files.len(), 1);
    let diff = plan.diff(repo.root(), "file").unwrap();
    assert_eq!(diff.original_content, "B\n");
    assert_eq!(diff.modified_content, "A\n");
}

#[test]
fn foreground_cost_is_independent_of_unchanged_files_and_blobs_are_not_audited() {
    let repo = Repo::new("sha1");
    let unchanged = repo.blob(b"unchanged\n");
    let before = repo.blob(b"before\n");
    let after = repo.blob(b"after\n");
    for count in [0, 1000] {
        let names = (0..count)
            .map(|n| format!("unchanged-{n:04}"))
            .collect::<Vec<_>>();
        let mut entries = names
            .iter()
            .map(|name| (name.as_str(), "100644", unchanged.as_str()))
            .collect::<Vec<_>>();
        entries.push(("selected", "100644", &before));
        let base = repo.tree(&entries);
        entries.last_mut().unwrap().2 = &after;
        let saved = repo.tree(&entries);
        let oid = repo.native(&base, &saved, None);
        if count > 0 {
            std::fs::remove_file(repo.loose_object_path(&unchanged)).unwrap();
        }
        test_metrics::take();
        let plan = StashReadPlan::load_oid(repo.root(), &oid).unwrap();
        assert_eq!(test_metrics::take().0, 3);
        assert_eq!(plan.files.len(), 1);
        assert_eq!(
            plan.diff(repo.root(), "selected").unwrap().modified_content,
            "after\n"
        );
        assert!(plan.retained_bytes() < 4096);
    }
}

#[test]
fn malformed_records_and_literal_noncommit_stashes_are_rejected() {
    let oid = "1".repeat(40);
    let zero = "0".repeat(40);
    for raw in [
        format!(":000000 100644 {zero} {oid} A\0../escape\0"),
        format!(":000000 100644 {zero} {oid} A\0file"),
        format!(":000000 100644 {zero} {oid} Z\0file\0"),
        format!(":000000 100644 {zero} {oid} A\0file\0:000000 100644 {zero} {oid} A\0file\0"),
        format!(":100644 100644 {oid} {oid} R101\0old\0new\0"),
    ] {
        assert!(parse_changes(raw.as_bytes(), 40).is_err(), "{raw:?}");
    }
    let repo = Repo::new("sha1");
    let tree = repo.tree(&[]);
    let commit = repo.commit(&tree, &[], None, "saved");
    assert!(StashReadPlan::load_oid(repo.root(), &commit).is_err());
    let valid = repo.native(&tree, &tree, None);
    StashReadPlan::load_oid(repo.root(), &valid).unwrap();
    let tag = repo.input(
        &["hash-object", "-w", "-t", "tag", "--stdin"],
        format!("object {valid}\ntype commit\ntag saved\ntagger Test <test@example.invalid> 1234567890 +0000\n\ntag\n").as_bytes(),
    );
    assert!(StashReadPlan::load_oid(repo.root(), &tag).is_err());
}

#[test]
fn saved_gitlinks_do_not_read_external_commit_objects() {
    let repo = Repo::new("sha1");
    let old = "1".repeat(40);
    let new = "2".repeat(40);
    let base = repo.tree(&[("sub", "160000", &old)]);
    let saved = repo.tree(&[("sub", "160000", &new)]);
    let oid = repo.native(&base, &saved, None);
    repo.git(&["config", "diff.ignoreSubmodules", "all"]);
    let plan = StashReadPlan::load_oid(repo.root(), &oid).unwrap();
    let diff = plan.diff(repo.root(), "sub").unwrap();
    assert!(diff.message.unwrap().contains("Submodule"));
}

#[test]
fn display_metadata_batches_native_and_custom_entries_without_reading_saved_trees() {
    let repo = Repo::new("sha1");
    assert!(list_stashes_for_display(repo.root()).unwrap().is_empty());
    let (a_tree, b_tree, h, custom) = repo.inverse();
    let native = repo.native(&a_tree, &b_tree, None);
    repo.store(&native, SUBJECT);
    repo.store(&custom, SUBJECT);
    let invalid = repo.commit(&a_tree, &[&h], None, "saved");
    repo.store(&invalid, SUBJECT);
    // Missing saved trees are deliberately left to background verification.
    std::fs::remove_file(repo.loose_object_path(&a_tree)).unwrap();
    test_metrics::take();
    let entries = list_stashes_for_display(repo.root()).unwrap();
    assert_eq!(test_metrics::take().0, 4);
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].0.selector, "stash@{1}");
    assert_eq!(entries[0].0.hash, custom);
    assert_eq!(entries[0].0.base_hash, h);
    assert_eq!(entries[1].0.selector, "stash@{2}");
    assert_eq!(entries[1].0.hash, native);
}

#[test]
fn stale_reindexed_metadata_is_rejected_and_display_omits_wrong_parent_types() {
    let repo = Repo::new("sha1");
    let blob = repo.blob(b"content\n");
    let tree = repo.tree(&[("file", "100644", &blob)]);
    let oid = repo.native(&tree, &tree, None);
    let target = repo.store(&oid, SUBJECT);
    let plan = StashReadPlan::load_oid(repo.root(), &oid).unwrap();
    let h = repo.git(&["rev-parse", &format!("{oid}^1")]);
    // Keep the valid index commit bytes intact, including the final newline.
    let index = GitCommand::run(
        &["cat-file", "commit", &format!("{oid}^2")],
        Some(repo.dir.path()),
    )
    .unwrap();
    let wrong_type = repo.blob(index.as_bytes());
    let bad = repo.commit(&tree, &[&h, &wrong_type], None, "saved");
    repo.store(&bad, SUBJECT);
    assert!(matches!(
        plan.info(repo.root(), &target),
        Err(StashError::TargetChanged)
    ));
    assert!(StashReadPlan::load_oid(repo.root(), &bad).is_err());
    let listed = list_stashes_for_display(repo.root()).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].0.hash, oid);
    assert_eq!(listed[0].0.selector, "stash@{1}");
}

#[test]
fn display_isolates_oversized_commit_and_wrong_type_parent_from_healthy_entries() {
    let repo = Repo::new("sha1");
    let blob = repo.blob(b"content\n");
    let tree = repo.tree(&[("file", "100644", &blob)]);
    let h = repo.commit(&tree, &[], None, "saved");
    let i = repo.commit(&tree, &[&h], None, "saved");
    repo.git(&["symbolic-ref", "HEAD", "refs/heads/main"]);
    repo.git(&["update-ref", "refs/heads/main", &h]);
    let healthy = repo.native(&tree, &tree, None);
    repo.store(&healthy, SUBJECT);
    let mut oversized = format!("tree {tree}\nparent {h}\nparent {i}\nauthor Test <test@example.invalid> 1234567890 +0000\ncommitter Test <test@example.invalid> 1234567890 +0000\n\n").into_bytes();
    oversized.resize(4 * COMMIT_LIMIT, b'x');
    let oversized = repo.input(
        &["hash-object", "-w", "-t", "commit", "--stdin"],
        &oversized,
    );
    repo.store(&oversized, SUBJECT);
    let wrong_type = repo.blob(&vec![b'x'; 2 * COMMIT_LIMIT]);
    let wrong_parent = repo.commit(&tree, &[&h, &wrong_type], None, "saved");
    repo.store(&wrong_parent, SUBJECT);
    let listed = list_stashes_for_display(repo.root()).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].0.hash, healthy);
    assert_eq!(listed[0].0.selector, "stash@{2}");
    let snapshot = crate::git::repository::load_repository_for_display(repo.root()).unwrap();
    assert_eq!(snapshot.stashes.len(), 1);
    assert_eq!(snapshot.stashes[0].hash, healthy);
    assert_eq!(snapshot.stashes[0].selector, "stash@{2}");
}
