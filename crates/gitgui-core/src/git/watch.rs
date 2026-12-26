//! Git metadata needed by the server's filesystem invalidation service.
use super::command::{GitCommand, GitError};
use super::integration::git_path;
use std::path::{Path, PathBuf};

pub fn metadata_directories(root: &Path) -> Result<(PathBuf, PathBuf), GitError> {
    let directory = |flag| git_path(root, &["rev-parse", "--path-format=absolute", flag]);
    Ok((directory("--git-dir")?, directory("--git-common-dir")?))
}

#[cfg(all(test, unix))]
#[test]
fn metadata_paths_preserve_newlines_and_never_substitute_lossy_names() {
    use std::{ffi::OsStr, fs, os::unix::ffi::OsStrExt};
    let temp = tempfile::tempdir().unwrap();
    let ordinary = temp.path().join("repo\nwith newline");
    let invalid = temp.path().join(OsStr::from_bytes(b"repo\xff"));
    for path in [&ordinary, &invalid] {
        fs::create_dir(path).unwrap();
        GitCommand::run(&["init", "-q"], Some(path)).unwrap();
    }
    let expected = ordinary.canonicalize().unwrap().join(".git");
    assert_eq!(
        metadata_directories(&ordinary).unwrap(),
        (expected.clone(), expected)
    );
    assert!(metadata_directories(&invalid).is_err());
}

/// A conservative optimization: any uncertainty requires a normal status read.
pub fn only_ignored(root: &Path, paths: &[PathBuf]) -> bool {
    if paths.is_empty() {
        return false;
    }
    let mut input = Vec::new();
    for path in paths {
        let Some(path) = path.to_str() else {
            return false;
        };
        if path.is_empty() {
            return false;
        }
        input.extend_from_slice(path.as_bytes());
        input.push(0);
        // Large bursts should use one normal status read directly.
        if input.len() > 2048 {
            return false;
        }
    }
    // Git excludes tracked paths from check-ignore, including files whose
    // containing directory matches an ignore pattern.
    match GitCommand::run_with_stdin(&["check-ignore", "--stdin", "-z"], Some(root), &input) {
        Ok(ignored) => {
            ignored
                .as_bytes()
                .split(|byte| *byte == 0)
                .filter(|path| !path.is_empty())
                .count()
                == paths.len()
        }
        Err(_) => false,
    }
}
