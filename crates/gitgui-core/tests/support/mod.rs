use gitgui_core::git::command::git_command;
use std::{path::Path, process::Output};

pub fn output(root: &Path, args: &[&str]) -> Output {
    git_command()
        .current_dir(root)
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", root.join("missing-global-config"))
        .output()
        .unwrap()
}

pub fn git(root: &Path, args: &[&str]) -> String {
    let result = output(root, args);
    assert!(
        result.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout)
        .unwrap()
        .trim_end_matches(['\r', '\n'])
        .to_owned()
}
