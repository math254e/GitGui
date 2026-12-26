use super::{StashReadPlan, StashTarget};
use crate::git::{
    command::{test_metrics, GitCommand},
    stash_actions::drop_stash,
    stash_inspection_cache::{StashInspectionCache, StashValidation},
};

#[path = "../../tests/support/stash_objects.rs"]
mod stash_objects;

struct Repo {
    dir: tempfile::TempDir,
}

impl Repo {
    fn new(format: &str) -> Self {
        let repo = Self {
            dir: tempfile::tempdir().unwrap(),
        };
        repo.git(&["init", "-q", &format!("--object-format={format}")]);
        repo.git(&["config", "user.name", "Replacement fixture"]);
        repo.git(&["config", "user.email", "fixture@example.invalid"]);
        repo
    }

    fn tree(&self, entries: &str) -> String {
        self.input(&["mktree", "-z"], entries.as_bytes())
    }

    fn nested(&self, entries: &str) -> String {
        let dir = self.tree(entries);
        self.tree(&format!("040000 tree {dir}\tdir\0"))
    }

    fn native(&self, base: &str, index: &str, saved: &str, untracked: &str) -> String {
        let h = self.commit(base, &[], None, "original");
        let i = self.commit(index, &[&h], None, "index");
        let u = self.commit(untracked, &[], None, "untracked");
        self.commit(saved, &[&h, &i, &u], None, "saved")
    }
}

#[test]
fn replacement_list_and_diff_leave_unrelated_blobs_to_strict_verification() {
    for format in ["sha1", "sha256"] {
        let repo = Repo::new(format);
        let old = repo.blob(b"original\n");
        let new = repo.blob(b"replacement\n");
        let unrelated = repo.blob(b"unchanged\n");
        // The index sibling would also match an expanded pathspec.
        let sibling = format!("100644 blob {unrelated}\tx.txt\0");
        let original = format!("100644 blob {old}\t[x].txt\0");
        let replacement = format!("100644 blob {new}\t[x].txt\0");
        let oid = repo.native(
            &repo.nested(&format!("{sibling}{original}")),
            &repo.nested(&sibling),
            &repo.nested(&format!("{sibling}{replacement}")),
            &repo.nested(&replacement),
        );
        let target = repo.store(&oid, "On main: replacement");
        let cache = StashInspectionCache::default();
        cache.files(repo.root(), &target).unwrap();
        assert_eq!(
            cache.validate_cached(repo.root(), &target).unwrap(),
            StashValidation::Verified
        );

        std::fs::remove_file(repo.loose_object_path(&unrelated)).unwrap();
        let cache = StashInspectionCache::default();
        test_metrics::take();
        let (_, files) = cache.files(repo.root(), &target).unwrap();
        // The standard six reads plus a parent directory and one literal path.
        assert_eq!(test_metrics::take().0, 8);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "dir/[x].txt");
        let diff = cache.diff(repo.root(), &target, &files[0].path).unwrap();
        assert_eq!(diff.original_content, "original\n");
        assert_eq!(diff.modified_content, "replacement\n");
        assert_eq!(
            cache.validate_cached(repo.root(), &target).unwrap(),
            StashValidation::Rejected
        );
        assert!(cache.files(repo.root(), &target).is_err());
        assert!(drop_stash(repo.root(), &target).is_err());
        assert_eq!(repo.git(&["rev-parse", "refs/stash"]), oid);
    }
}

#[test]
fn foreground_replacements_require_a_matching_pair_and_no_index_overlap() {
    let repo = Repo::new("sha1");
    let old = repo.blob(b"original\n");
    let new = repo.blob(b"replacement\n");
    let empty = repo.tree("");
    let base = repo.nested(&format!("100644 blob {old}\tfile\0"));
    let saved = repo.nested(&format!("100644 blob {new}\tfile\0"));
    let executable = repo.nested(&format!("100755 blob {new}\tfile\0"));
    let ancestor = repo.tree(&format!("100644 blob {old}\tdir\0"));
    let descendant = repo.nested(&format!("040000 tree {base}\tfile\0"));
    for (base, index, untracked) in [
        (&empty, &empty, &saved),
        (&base, &empty, &base),
        (&base, &empty, &executable),
        (&base, &base, &saved),
        (&base, &ancestor, &saved),
        (&base, &descendant, &saved),
    ] {
        let oid = repo.native(base, index, &saved, untracked);
        assert!(StashReadPlan::load_oid(repo.root(), &oid).is_err());
    }
}
