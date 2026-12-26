pub(super) fn raw_commit(
    tree: &str,
    parents: &[&str],
    header: Option<&str>,
    message: &str,
) -> String {
    let mut raw = format!("tree {tree}\n");
    for parent in parents {
        raw.push_str(&format!("parent {parent}\n"));
    }
    raw.push_str("author Stash fixture <stash@example.invalid> 1700000000 +0000\n");
    raw.push_str("committer Stash fixture <stash@example.invalid> 1700000000 +0000\n");
    if let Some(header) = header {
        raw.push_str(header);
        raw.push('\n');
    }
    raw.push_str(&format!("\n{message}\n"));
    raw
}
