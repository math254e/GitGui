use gitgui_core::git::{
    command::GitCommand,
    conflict::{resolve, review},
    integration::{inspect, recover, IntegrationKind, RecoveryAction},
    operations::stage,
};
use std::fs;
use tempfile::TempDir;

const FILE: &str = "folder/-literal[x].txt";

struct Repo(TempDir);

impl Repo {
    fn new() -> Self {
        let r = Self(tempfile::tempdir().unwrap());
        r.git(&["init", "-q", "-b", "main"]);
        for (key, value) in [
            ("user.name", "Merge tests"),
            ("user.email", "merge@example.invalid"),
            ("core.autocrlf", "false"),
            ("commit.gpgsign", "false"),
            ("rerere.enabled", "false"),
        ] {
            r.git(&["config", key, value]);
        }
        fs::create_dir(r.0.path().join("folder")).unwrap();
        r
    }

    fn git(&self, args: &[&str]) -> String {
        GitCommand::run(args, Some(self.0.path()))
            .unwrap()
            .trim()
            .to_owned()
    }
    fn root(&self) -> &str {
        self.0.path().to_str().unwrap()
    }
    fn put(&self, path: &str, data: &[u8]) {
        fs::write(self.0.path().join(path), data).unwrap();
    }
    fn replace_stage(&self, side: u8, mode: &str, oid: &str) {
        GitCommand::run_with_stdin(
            &["update-index", "-z", "--index-info"],
            Some(self.0.path()),
            format!("{mode} {oid} {side}\t{FILE}\0").as_bytes(),
        )
        .unwrap();
    }
    #[cfg(unix)]
    fn on_index_change(&self, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        self.git(&["config", "core.hooksPath", ".git/hooks"]);
        fs::create_dir_all(self.0.path().join(".git/hooks")).unwrap();
        let hook = self.0.path().join(".git/hooks/post-index-change");
        fs::write(&hook, format!("#!/bin/sh\nset -eu\n{body}\n")).unwrap();
        fs::set_permissions(hook, fs::Permissions::from_mode(0o755)).unwrap();
    }
    fn commit(&self, msg: &str) {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-qm", msg]);
    }
    fn conflicted(ours: Option<&[u8]>, theirs: Option<&[u8]>) -> Self {
        let r = Self::new();
        r.put(".gitattributes", b"*.txt conflict-marker-size=9\n");
        r.put(FILE, b"base\n");
        r.put("folder/-literalx.txt", b"base\n");
        r.put("independent", b"base\n");
        r.commit("base");
        r.git(&["switch", "-c", "side"]);
        if let Some(text) = theirs {
            r.put(FILE, text);
        } else {
            fs::remove_file(r.0.path().join(FILE)).unwrap();
        }
        r.put("folder/-literalx.txt", b"theirs\n");
        r.commit("side");
        r.git(&["switch", "main"]);
        if let Some(text) = ours {
            r.put(FILE, text);
        } else {
            fs::remove_file(r.0.path().join(FILE)).unwrap();
        }
        r.put("folder/-literalx.txt", b"ours\n");
        r.commit("main");
        r.merge_side();
        r
    }
    fn merge_side(&self) {
        assert_eq!(
            GitCommand::run(&["merge", "--no-edit", "side"], Some(self.0.path()))
                .unwrap_err()
                .status,
            Some(1)
        );
    }
    fn text() -> Self {
        Self::conflicted(Some(b"ours\n"), Some(b"theirs\n"))
    }
}

#[test]
fn edit_one_conflict_and_finish_with_the_existing_recovery_flow() {
    let r = Repo::text();
    let root = r.root();
    r.put("independent", b"staged\n");
    r.git(&["add", "independent"]);
    r.put("independent", b"working\n");
    let other = "folder/-literalx.txt";
    let before = r.git(&["ls-files", "-u", "--", other]);
    let v = review(root, FILE).unwrap();
    assert_eq!(v.marker_size, 9);
    assert_eq!(v.ours.as_deref(), Some("ours\n"));
    assert_eq!(v.theirs.as_deref(), Some("theirs\n"));
    assert_eq!(v.base.as_deref(), Some("base\n"));
    assert!(v.worktree.unwrap().contains("<<<<<<<<< HEAD"));
    assert!(stage(root, &[FILE.into()])
        .unwrap_err()
        .message
        .contains("markers"));
    for marker in ["<<<<<<<<< current", "||||||||| base", ">>>>>>>>> other"] {
        let text = format!("line\n{marker}\n");
        assert!(resolve(root, FILE, &v.revision, "edited", Some(&text))
            .unwrap_err()
            .message
            .contains("markers"));
    }
    resolve(root, FILE, &v.revision, "edited", Some("ours\ntheirs")).unwrap();
    assert_eq!(fs::read(r.0.path().join(FILE)).unwrap(), b"ours\ntheirs");
    assert_eq!(r.git(&["show", &format!(":{FILE}")]), "ours\ntheirs");
    assert_eq!(r.git(&["ls-files", "-u", "--", other]), before);
    assert_eq!(r.git(&["show", ":independent"]), "staged");
    assert_eq!(
        fs::read(r.0.path().join("independent")).unwrap(),
        b"working\n"
    );
    assert!(review(root, FILE).is_err());
    let remaining = inspect(root).unwrap().unwrap();
    assert_eq!(remaining.unresolved_paths, vec![other]);
    let v = review(root, other).unwrap();
    resolve(root, other, &v.revision, "theirs", None).unwrap();
    assert_eq!(r.git(&["show", &format!(":{other}")]), "theirs");
    let outcome = recover(root, IntegrationKind::Merge, RecoveryAction::Continue).unwrap();
    assert!(
        outcome.state.is_none() && outcome.failure.is_none(),
        "{outcome:?}"
    );
}

#[test]
fn deleted_side_must_be_explicit_and_surviving_side_or_deletion_can_be_staged() {
    for choice in ["delete", "theirs", "edited"] {
        let r = Repo::conflicted(None, Some(b"theirs\n"));
        let root = r.root();
        let v = review(root, FILE).unwrap();
        assert!(!v.has_ours && v.has_theirs);
        assert!(resolve(root, FILE, &v.revision, "ours", None).is_err());
        resolve(
            root,
            FILE,
            &v.revision,
            choice,
            (choice == "edited").then_some("custom\n"),
        )
        .unwrap();
        assert!(!r.git(&["ls-files", "-u"]).contains(FILE));
        if choice == "delete" {
            assert!(!r.0.path().join(FILE).exists());
            assert!(!r.git(&["ls-files"]).contains(FILE));
        } else {
            assert_eq!(
                r.git(&["show", &format!(":{FILE}")]),
                if choice == "edited" {
                    "custom"
                } else {
                    "theirs"
                }
            );
        }
    }
}

#[test]
fn binary_side_resolution_is_exact_and_cannot_be_edited() {
    let r = Repo::conflicted(Some(b"a\0\xff"), Some(b"b\0\xfe"));
    let v = review(r.root(), FILE).unwrap();
    assert!(v.binary && v.has_ours && v.has_theirs);
    assert!(v.ours.is_none() && v.theirs.is_none() && v.worktree.is_none());
    assert!(resolve(r.root(), FILE, &v.revision, "edited", Some("lossy")).is_err());
    let expected = r.git(&["rev-parse", &format!(":3:{FILE}")]);
    resolve(r.root(), FILE, &v.revision, "theirs", None).unwrap();
    assert_eq!(fs::read(r.0.path().join(FILE)).unwrap(), b"b\0\xfe");
    assert_eq!(r.git(&["rev-parse", &format!(":{FILE}")]), expected);
}

#[test]
fn invalid_utf8_without_nul_on_any_side_hides_all_text_and_prevents_edits() {
    for side in [1, 2, 3, 0] {
        let r = Repo::text();
        if side == 0 {
            r.put(FILE, b"bad\xff\n");
        } else {
            let oid = GitCommand::run_with_stdin(
                &["hash-object", "-w", "--stdin"],
                Some(r.0.path()),
                b"bad\xff\n",
            )
            .unwrap();
            r.replace_stage(side, "100644", oid.trim());
        }
        let v = review(r.root(), FILE).unwrap();
        assert!(v.binary && v.has_ours && v.has_theirs);
        assert!(v.base.is_none() && v.ours.is_none() && v.theirs.is_none() && v.worktree.is_none());
        assert!(resolve(r.root(), FILE, &v.revision, "edited", Some("lossy")).is_err());
        if side == 1 {
            // A binary base must not allow review to skip a later broken blob.
            r.replace_stage(
                3,
                "100644",
                &"f".repeat(r.git(&["rev-parse", "HEAD"]).len()),
            );
            assert!(review(r.root(), FILE).is_err());
        }
    }
}

#[test]
fn stale_worktree_and_index_never_get_overwritten() {
    let r = Repo::text();
    let root = r.root();
    let original = review(root, FILE).unwrap();
    r.put(FILE, b"changed outside the editor\r\n");
    assert!(resolve(root, FILE, &original.revision, "ours", None).is_err());
    let changed = review(root, FILE).unwrap();
    let other = r.git(&["rev-parse", "HEAD:independent"]);
    r.replace_stage(2, "100644", &other);
    let restaged = review(root, FILE).unwrap();
    assert_eq!(restaged.ours.as_deref(), Some("base\n"));
    assert_eq!(restaged.worktree, changed.worktree);
    assert!(resolve(root, FILE, &changed.revision, "theirs", None).is_err());
    assert_eq!(r.git(&["rev-parse", &format!(":2:{FILE}")]), other);
    stage(root, &[FILE.into()]).unwrap();
    assert!(resolve(root, FILE, &restaged.revision, "theirs", None).is_err());
    assert_eq!(
        r.git(&["show", &format!(":{FILE}")]),
        "changed outside the editor"
    );
    assert_eq!(
        fs::read(r.0.path().join(FILE)).unwrap(),
        b"changed outside the editor\r\n"
    );
}

#[test]
fn edited_content_preserves_crlf_and_failed_staging_keeps_the_saved_resolution() {
    let r = Repo::text();
    r.put(FILE, b"working\r\n");
    let v = review(r.root(), FILE).unwrap();
    r.put(".git/index.lock", b"locked");
    let error = resolve(r.root(), FILE, &v.revision, "edited", Some("one\ntwo\n")).unwrap_err();
    assert!(error.message.contains("saved"), "{error:?}");
    assert_eq!(fs::read(r.0.path().join(FILE)).unwrap(), b"one\r\ntwo\r\n");
    assert!(r.git(&["ls-files", "-u"]).contains(FILE));
    assert_eq!(
        fs::read(r.0.path().join(".git/index.lock")).unwrap(),
        b"locked"
    );
}

#[test]
fn failed_private_update_releases_only_our_lock_and_keeps_the_resolution() {
    let r = Repo::text();
    let v = review(r.root(), FILE).unwrap();
    let index = r.0.path().join(".git/index");
    let before = fs::read(&index).unwrap();
    r.put(".git/index.lock.lock", b"other owner");
    let error = resolve(r.root(), FILE, &v.revision, "ours", None).unwrap_err();
    assert!(error.message.contains("saved"), "{error:?}");
    assert_eq!(fs::read(r.0.path().join(FILE)).unwrap(), b"ours\n");
    assert_eq!(fs::read(index).unwrap(), before);
    assert!(!r.0.path().join(".git/index.lock").exists());
    assert_eq!(
        fs::read(r.0.path().join(".git/index.lock.lock")).unwrap(),
        b"other owner"
    );
}

#[test]
fn linked_worktree_resolution_uses_its_own_index() {
    let main = Repo::text();
    let linked = Repo(tempfile::tempdir().unwrap());
    main.git(&["worktree", "add", "--detach", linked.root(), "main"]);
    linked.merge_side();
    let before = fs::read(main.0.path().join(".git/index")).unwrap();
    main.put(".git/index.lock", b"main owner");
    let v = review(linked.root(), FILE).unwrap();
    resolve(linked.root(), FILE, &v.revision, "theirs", None).unwrap();
    assert_eq!(linked.git(&["show", &format!(":{FILE}")]), "theirs");
    assert_eq!(fs::read(main.0.path().join(".git/index")).unwrap(), before);
    assert_eq!(
        fs::read(main.0.path().join(".git/index.lock")).unwrap(),
        b"main owner"
    );
}

#[cfg(unix)]
#[test]
fn competing_git_add_cannot_take_the_real_index_during_resolution() {
    let r = Repo::text();
    let v = review(r.root(), FILE).unwrap();
    r.on_index_change(&format!(
        "unset GIT_INDEX_FILE
         test -f .git/index.lock
         if git -c core.hooksPath=/dev/null --literal-pathspecs add -- '{FILE}'; then
             echo staged >race
         else
             echo blocked >race
         fi"
    ));
    resolve(r.root(), FILE, &v.revision, "theirs", None).unwrap();
    assert_eq!(fs::read(r.0.path().join("race")).unwrap(), b"blocked\n");
    assert_eq!(r.git(&["show", &format!(":{FILE}")]), "theirs");
    assert!(!r.0.path().join(".git/index.lock").exists());
}

#[cfg(unix)]
#[test]
fn replacing_the_live_index_despite_the_lock_cancels_publication() {
    for target in [FILE, "independent"] {
        let r = Repo::text();
        let v = review(r.root(), FILE).unwrap();
        let incoming = r.git(&["rev-parse", &format!(":3:{FILE}")]);
        // Simulate a writer which bypasses Git's real lock with a separate
        // index. Even an unrelated staged change must survive publication.
        r.on_index_change(&format!(
            "cp .git/index .git/other
             GIT_INDEX_FILE=\"$PWD/.git/other\" git -c core.hooksPath=/dev/null update-index --add --cacheinfo 100644 {incoming} '{target}'
             mv .git/other .git/index"
        ));
        let error = resolve(r.root(), FILE, &v.revision, "ours", None).unwrap_err();
        assert!(error.message.contains("changed"), "{error:?}");
        assert_eq!(r.git(&["rev-parse", &format!(":{target}")]), incoming);
        assert_eq!(
            fs::read_to_string(r.0.path().join(FILE)).unwrap(),
            v.worktree.unwrap()
        );
        assert!(!r.0.path().join(".git/index.lock").exists());
    }
}

#[cfg(unix)]
#[test]
fn edits_during_index_preparation_prevent_both_replacement_and_deletion() {
    for (choice, missing) in [("theirs", false), ("delete", false), ("theirs", true)] {
        let r = Repo::conflicted(None, Some(b"theirs\n"));
        if missing {
            fs::remove_file(r.0.path().join(FILE)).unwrap();
        }
        let v = review(r.root(), FILE).unwrap();
        let before = fs::read(r.0.path().join(".git/index")).unwrap();
        r.on_index_change(&format!("echo editor >'{FILE}'"));
        let error = resolve(r.root(), FILE, &v.revision, choice, None).unwrap_err();
        assert!(error.message.contains("changed"), "{error:?}");
        assert_eq!(fs::read(r.0.path().join(FILE)).unwrap(), b"editor\n");
        assert_eq!(fs::read(r.0.path().join(".git/index")).unwrap(), before);
        assert!(!r.0.path().join(".git/index.lock").exists());
    }
}

#[test]
fn refuses_non_conflicts_dangerous_paths_and_oversized_edits() {
    let r = Repo::text();
    for path in [
        "",
        "folder",
        "folder/../independent",
        ".git/config",
        "/tmp/file",
        "independent",
    ] {
        assert!(review(r.root(), path).is_err(), "{path}");
    }
    let v = review(r.root(), FILE).unwrap();
    assert!(resolve(
        r.root(),
        FILE,
        &v.revision,
        "edited",
        Some(&"x".repeat(1024 * 1024 + 1))
    )
    .is_err());
    assert_eq!(review(r.root(), FILE).unwrap().revision, v.revision);
}

#[cfg(unix)]
#[test]
fn linked_files_and_redirected_parents_are_never_followed() {
    use std::os::unix::fs::symlink;
    let r = Repo::text();
    let outside = tempfile::tempdir().unwrap();
    let target = outside.path().join("-literal[x].txt");
    fs::write(&target, b"private\n").unwrap();
    let path = r.0.path().join(FILE);
    fs::remove_file(&path).unwrap();
    fs::hard_link(&target, &path).unwrap();
    assert!(review(r.root(), FILE).is_err());
    fs::remove_file(&path).unwrap();
    symlink(&target, &path).unwrap();
    assert!(review(r.root(), FILE).is_err());
    fs::rename(r.0.path().join("folder"), r.0.path().join("old-folder")).unwrap();
    symlink(outside.path(), r.0.path().join("folder")).unwrap();
    assert!(review(r.root(), FILE).is_err());
    assert_eq!(fs::read(&target).unwrap(), b"private\n");
}

#[test]
fn literal_separator_mixed_endings_and_first_line_bom() {
    let r = Repo::text();
    let root = r.root();
    r.put(FILE, b"one\r\ntwo\n");
    let v = review(root, FILE).unwrap();
    assert!(resolve(root, FILE, &v.revision, "delete", None).is_err());
    let marked = "\u{feff}<<<<<<<<< HEAD\r\n";
    assert!(resolve(root, FILE, &v.revision, "edited", Some(marked)).is_err());
    let text = "Heading\n=========\r\nparagraph\n";
    resolve(root, FILE, &v.revision, "edited", Some(text)).unwrap();
    assert_eq!(fs::read(r.0.path().join(FILE)).unwrap(), text.as_bytes());
}

#[test]
fn rebase_stages_are_the_upstream_and_the_replayed_commit() {
    let r = Repo::new();
    r.put(FILE, b"base\n");
    r.commit("base");
    r.git(&["switch", "-c", "feature"]);
    r.put(FILE, b"feature\n");
    r.commit("feature");
    r.git(&["switch", "main"]);
    r.put(FILE, b"upstream\n");
    r.commit("upstream");
    r.git(&["switch", "feature"]);
    let status = GitCommand::run(&["rebase", "main"], Some(r.0.path()))
        .unwrap_err()
        .status;
    assert!(matches!(status, Some(code) if code != 0));
    let v = review(r.root(), FILE).unwrap();
    assert_eq!(v.ours.as_deref(), Some("upstream\n"));
    assert_eq!(v.theirs.as_deref(), Some("feature\n"));
    resolve(r.root(), FILE, &v.revision, "theirs", None).unwrap();
    let outcome = recover(r.root(), IntegrationKind::Rebase, RecoveryAction::Continue).unwrap();
    assert!(
        outcome.state.is_none() && outcome.failure.is_none(),
        "{outcome:?}"
    );
    assert_eq!(r.git(&["show", &format!("HEAD:{FILE}")]), "feature");
}

#[test]
fn cached_and_live_custom_filters_are_rejected_before_running_a_driver() {
    let r = Repo::text();
    let marker = r.0.path().join("filter-ran");
    r.git(&[
        "config",
        "filter.external.smudge",
        "echo invoked >filter-ran; cat",
    ]);
    r.put(".gitattributes", b"*.txt filter=external\n");
    r.git(&["add", ".gitattributes"]);
    r.put(".gitattributes", b"*.txt conflict-marker-size=9\n");
    assert!(review(r.root(), FILE).is_err());
    assert!(!marker.exists());

    r.git(&["add", ".gitattributes"]);
    r.put(".gitattributes", b"*.txt filter=external\n");
    assert!(review(r.root(), FILE).is_err());
    assert!(!marker.exists());
    // Prove the same filtered blob read used by review would run this driver.
    let oid = r.git(&["rev-parse", &format!(":2:{FILE}")]);
    r.git(&["cat-file", "--filters", &format!("--path={FILE}"), &oid]);
    assert!(marker.exists());
}

#[test]
fn edited_resolution_preserves_git_executable_bit_even_with_filemode_off() {
    for side in [2, 3] {
        let r = Repo::text();
        r.git(&["config", "core.filemode", "false"]);
        let oid = r.git(&["rev-parse", &format!(":{side}:{FILE}")]);
        // Emulate an executable from another platform in the unmerged index.
        r.replace_stage(side, "100755", &oid);
        let v = review(r.root(), FILE).unwrap();
        resolve(r.root(), FILE, &v.revision, "edited", Some("new\n")).unwrap();
        assert!(r
            .git(&["--literal-pathspecs", "ls-files", "-s", "--", FILE])
            .starts_with("100755 "));
    }
}

#[test]
fn indexed_filename_without_a_worktree_file_can_be_recreated() {
    let r = Repo::text();
    fs::remove_file(r.0.path().join(FILE)).unwrap();
    let v = review(r.root(), FILE).unwrap();
    assert!(v.worktree.is_none());
    resolve(r.root(), FILE, &v.revision, "edited", Some("merged\n")).unwrap();
    assert_eq!(r.git(&["show", &format!(":{FILE}")]), "merged");
    assert_eq!(fs::read(r.0.path().join(FILE)).unwrap(), b"merged\n");
}
