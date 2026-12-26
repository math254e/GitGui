//! Foreground stash inspection: commit metadata and changed objects only.
//!
//! Strict whole-layout validation remains in `stash` for mutations and background
//! verification. A file list must not first walk every unchanged saved tree/blob.
use super::{
    command::GitError,
    repository::{file_diff, CommitFile, CommitFileDiff, FileContent, StashInfo},
    stash::{
        invalid, is_oid, metadata_layout, parse_commit, read_git, read_git_input,
        read_stash_listing, read_stash_metadata, reflog_records, stash_info, tree_record,
        validate_saved_path, Commit, StashEncoding, StashError, StashLayout, StashTarget,
        TreeEntry, COMMIT_LIMIT, METADATA_LIMIT, TREE_DEPTH_LIMIT,
    },
    stash_inspection::saved_content,
};
use std::collections::{BTreeMap, BTreeSet};

/// Repository display metadata is read in bounded commit batches. Saved trees
/// are verified later; opening a repository must not audit every stash's blobs.
pub fn list_stashes_for_display(root: &str) -> Result<Vec<(StashInfo, StashLayout)>, GitError> {
    let raw = read_stash_listing(root)?;
    let mut entries = Vec::new();
    for record in reflog_records(nul_fields(&raw)?) {
        let record = record?;
        if !is_oid(record.oid) {
            return Err(invalid("Invalid stash reflog object ID"));
        }
        entries.push(record);
    }
    let mut objects = BTreeMap::new();
    read_commits_into(
        root,
        entries.iter().map(|record| record.oid.to_owned()),
        &mut objects,
    );
    let parents = objects
        .values()
        .filter(|w| (2..=3).contains(&w.parents.len()))
        .flat_map(|w| w.parents.iter().cloned())
        .collect::<BTreeSet<_>>();
    read_commits_into(root, parents.into_iter(), &mut objects);
    let heads = entries
        .iter()
        .filter_map(|record| {
            let w = objects.get(record.oid)?;
            if w.encoding != StashEncoding::SelectedUnstagedV1 {
                return None;
            }
            let p = objects.get(w.parents.first()?)?;
            (p.parents.len() == 1).then(|| p.parents[0].clone())
        })
        .collect::<BTreeSet<_>>();
    read_commits_into(root, heads.into_iter(), &mut objects);
    let mut stashes = Vec::new();
    for record in entries {
        let Some(w) = objects.get(record.oid) else {
            continue;
        };
        let Some(parents) = w
            .parents
            .iter()
            .map(|oid| objects.get(oid))
            .collect::<Option<Vec<_>>>()
        else {
            continue;
        };
        if let Ok(layout) = metadata_layout(record.oid, w, &parents) {
            if objects.contains_key(&layout.original_head_oid) {
                stashes.push((
                    stash_info(record.selector, &layout, w.timestamp, record.subject),
                    layout,
                ));
            }
        }
    }
    Ok(stashes)
}

fn read_commits_into(
    root: &str,
    oids: impl Iterator<Item = String>,
    objects: &mut BTreeMap<String, Commit>,
) {
    let missing = oids
        .filter(|oid| !objects.contains_key(oid))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    for batch in missing.chunks(16) {
        let ids = batch.iter().map(String::as_str).collect::<Vec<_>>();
        let results = commit_batch(root, &ids).unwrap_or_else(|_| {
            // A single oversized/corrupt object must not suppress healthy stash
            // entries in its batch. Exceptional reads retry separately, still
            // bounded to one commit's limit, without penalizing normal batches.
            ids.iter()
                .map(|oid| commit_batch(root, &[*oid]).and_then(|mut results| results.remove(0)))
                .collect()
        });
        for (oid, object) in batch.iter().zip(results) {
            if let Ok(object) = object {
                objects.insert(oid.clone(), object);
            }
        }
    }
}

struct Change {
    before: Option<TreeEntry>,
    after: Option<TreeEntry>,
}

pub(crate) struct StashReadPlan {
    pub layout: StashLayout,
    pub files: Vec<CommitFile>,
    changes: BTreeMap<String, Change>,
    timestamp: i64,
}

impl StashReadPlan {
    pub fn load_oid(root: &str, oid: &str) -> Result<Self, StashError> {
        let w = commits(root, &[oid])?.remove(0);
        if !(2..=3).contains(&w.parents.len()) {
            return Err(invalid("Stash must have two or three ordered parents").into());
        }
        let parent_oids = w.parents.iter().map(String::as_str).collect::<Vec<_>>();
        let parents = commits(root, &parent_oids)?;
        let layout = metadata_layout(oid, &w, &parents)?;
        if w.encoding == StashEncoding::SelectedUnstagedV1 {
            // Read the literal original commit without walking its tree.
            commits(root, &[&layout.original_head_oid])?;
        }
        let raw = read_git(
            root,
            &[
                "diff-tree",
                "--no-commit-id",
                "-r",
                "-z",
                "--raw",
                "--no-abbrev",
                "--find-renames",
                "--no-ext-diff",
                "--no-textconv",
                "--ignore-submodules=none",
                "--no-relative",
                "--no-color",
                &layout.baseline_oid,
                &layout.stash_oid,
                "--",
            ],
            METADATA_LIMIT,
        )?;
        let (mut files, mut changes) = parse_changes(&raw, oid.len())?;
        if let Some(u) = layout.untracked_oid.as_deref() {
            let raw = read_git(
                root,
                &["ls-tree", "-r", "-z", "--full-tree", u],
                METADATA_LIMIT,
            )?;
            let mut untracked = parse_untracked(&raw, oid.len())?;
            let mut replacements = Vec::new();
            for file in &files {
                let Some(entry) = untracked.remove(&file.path) else {
                    continue;
                };
                // The raw comparison supplies P and W at this exact path,
                // except that a rename or copy's old side names another path.
                let change = &changes[&file.path];
                if file.original_path.is_some()
                    || !layout.matches_native_replacement(
                        change.before.as_ref(),
                        change.after.as_ref(),
                        &entry,
                    )
                {
                    return Err(invalid("Saved untracked and changed tracked paths overlap").into());
                }
                replacements.push(file.path.as_str());
            }
            check_replacement_index(root, &parents[1].tree, &replacements)?;
            for (path, entry) in untracked {
                files.push(CommitFile {
                    path: path.clone(),
                    original_path: None,
                    status: "A".into(),
                });
                changes.insert(
                    path,
                    Change {
                        before: None,
                        after: Some(entry),
                    },
                );
            }
        }
        Ok(Self {
            layout,
            files,
            changes,
            timestamp: w.timestamp,
        })
    }

    pub fn info(&self, root: &str, target: &StashTarget) -> Result<StashInfo, StashError> {
        read_stash_metadata(root, target, &self.layout, self.timestamp)
    }

    pub fn diff(&self, root: &str, path: &str) -> Result<CommitFileDiff, StashError> {
        validate_saved_path(path)?;
        let change = self
            .changes
            .get(path)
            .ok_or_else(|| invalid("Path is not a saved stash change"))?;
        let file = self
            .files
            .iter()
            .find(|file| file.path == path)
            .expect("change has file metadata");
        let original = content(root, change.before.as_ref())?;
        let modified = content(root, change.after.as_ref())?;
        Ok(file_diff(
            change
                .before
                .as_ref()
                .map(|_| file.original_path.as_deref().unwrap_or(path).into()),
            path.into(),
            original,
            modified,
        )?)
    }

    pub fn retained_bytes(&self) -> usize {
        1024 + self
            .files
            .iter()
            .map(|file| {
                256 + file.path.len()
                    + file.original_path.as_ref().map_or(0, String::len)
                    + file.status.len()
            })
            .sum::<usize>()
            + self
                .changes
                .iter()
                .map(|(path, _)| path.len() + 512)
                .sum::<usize>()
    }
}

// `--batch` returns the literal object type, unlike `cat-file commit`, which
// peels tags. Two batches read W, then its parents, independent of tree size.
fn commits(root: &str, oids: &[&str]) -> Result<Vec<Commit>, StashError> {
    Ok(commit_batch(root, oids)?
        .into_iter()
        .collect::<Result<Vec<_>, _>>()?)
}

fn commit_batch(root: &str, oids: &[&str]) -> Result<Vec<Result<Commit, GitError>>, GitError> {
    if oids.is_empty() || oids.len() > 16 || oids.iter().any(|oid| !is_oid(oid)) {
        return Err(invalid("Expected bounded full commit object IDs").into());
    }
    let input = format!("{}\n", oids.join("\n"));
    let raw = read_git_input(
        root,
        &["cat-file", "--batch"],
        oids.len() * (COMMIT_LIMIT + 256),
        Some(input.as_bytes()),
    )?;
    let mut remaining = raw.as_slice();
    let mut result = Vec::with_capacity(oids.len());
    for oid in oids {
        let end = remaining
            .iter()
            .position(|byte| *byte == b'\n')
            .ok_or_else(|| invalid("Malformed saved commit batch"))?;
        let header = std::str::from_utf8(&remaining[..end])
            .map_err(|_| invalid("Invalid saved commit batch header"))?;
        let fields = header.split(' ').collect::<Vec<_>>();
        remaining = &remaining[end + 1..];
        if fields.len() == 2 && fields[0].eq_ignore_ascii_case(oid) && fields[1] == "missing" {
            result.push(Err(invalid("Missing saved commit object")));
            continue;
        }
        if fields.len() != 3 || !fields[0].eq_ignore_ascii_case(oid) {
            return Err(invalid("Malformed saved object batch identity"));
        }
        let size = fields[2]
            .parse::<usize>()
            .ok()
            .filter(|size| *size <= COMMIT_LIMIT)
            .ok_or_else(|| invalid("Saved commit exceeds inspection limit"))?;
        if remaining.len() <= size || remaining[size] != b'\n' {
            return Err(invalid("Truncated saved commit batch").into());
        }
        result.push(if fields[1] == "commit" {
            parse_commit(oid, &remaining[..size])
        } else {
            Err(invalid("Expected literal saved commit object"))
        });
        remaining = &remaining[size + 1..];
    }
    if !remaining.is_empty() {
        return Err(invalid("Unexpected saved commit batch output").into());
    }
    Ok(result)
}

fn path(raw: &[u8]) -> Result<String, StashError> {
    let path =
        std::str::from_utf8(raw).map_err(|_| invalid("Non-UTF-8 saved Git path is unsupported"))?;
    validate_saved_path(path)?;
    Ok(path.into())
}

fn entry(mode: &str, oid: &str, oid_len: usize) -> Result<Option<TreeEntry>, StashError> {
    if oid.len() != oid_len || !is_oid(oid) {
        return Err(invalid("Invalid saved change object ID").into());
    }
    if mode == "000000" && oid.bytes().all(|byte| byte == b'0') {
        return Ok(None);
    }
    if !matches!(mode, "100644" | "100755" | "120000" | "160000")
        || oid.bytes().all(|byte| byte == b'0')
    {
        return Err(invalid("Invalid saved change mode or object ID").into());
    }
    Ok(Some(TreeEntry {
        mode: mode.into(),
        oid: oid.into(),
    }))
}

fn nul_fields(raw: &[u8]) -> Result<impl Iterator<Item = &[u8]>, GitError> {
    let raw = if raw.is_empty() {
        raw
    } else {
        raw.strip_suffix(&[0])
            .ok_or_else(|| invalid("Unterminated saved file record"))?
    };
    Ok(raw
        .split(|byte| *byte == 0)
        .take(if raw.is_empty() { 0 } else { usize::MAX }))
}

fn parse_changes(
    raw: &[u8],
    oid_len: usize,
) -> Result<(Vec<CommitFile>, BTreeMap<String, Change>), StashError> {
    let mut fields = nul_fields(raw)?;
    let mut files = Vec::new();
    let mut changes = BTreeMap::new();
    while let Some(header) = fields.next() {
        let header =
            std::str::from_utf8(header).map_err(|_| invalid("Invalid saved change header"))?;
        let header = header
            .strip_prefix(':')
            .ok_or_else(|| invalid("Malformed raw saved change"))?;
        let columns = header.split(' ').collect::<Vec<_>>();
        if columns.len() != 5 {
            return Err(invalid("Malformed raw saved change fields").into());
        }
        let status = columns[4];
        let kind = status
            .as_bytes()
            .first()
            .copied()
            .ok_or_else(|| invalid("Missing saved change status"))?;
        let scored = matches!(kind, b'R' | b'C' | b'M');
        if !matches!(kind, b'A' | b'M' | b'D' | b'R' | b'C' | b'T')
            || (status.len() > 1
                && (!scored
                    || !status[1..].bytes().all(|b| b.is_ascii_digit())
                    || status[1..].parse::<u16>().map_or(true, |score| score > 100)))
            || (matches!(kind, b'R' | b'C') && status.len() == 1)
        {
            return Err(invalid("Unsupported saved change status").into());
        }
        let before = entry(columns[0], columns[2], oid_len)?;
        let after = entry(columns[1], columns[3], oid_len)?;
        if !matches!(
            (kind, before.is_some(), after.is_some()),
            (b'A', false, true) | (b'D', true, false) | (b'M' | b'R' | b'C' | b'T', true, true)
        ) {
            return Err(invalid("Inconsistent saved change sides").into());
        }
        let first = path(
            fields
                .next()
                .ok_or_else(|| invalid("Missing saved change path"))?,
        )?;
        let (path, original_path) = if matches!(kind, b'R' | b'C') {
            (
                path(
                    fields
                        .next()
                        .ok_or_else(|| invalid("Missing saved rename path"))?,
                )?,
                Some(first),
            )
        } else {
            (first, None)
        };
        if changes
            .insert(path.clone(), Change { before, after })
            .is_some()
        {
            return Err(invalid("Duplicate saved change path").into());
        }
        files.push(CommitFile {
            path,
            original_path,
            status: status.into(),
        });
    }
    Ok((files, changes))
}

// A literal, recursive lookup detects a file at or below each requested path.
// Git omits file ancestors for a deeper pathspec, so probe those prefixes
// separately, grouped by depth to avoid recursively listing unrelated siblings.
fn check_replacement_index(root: &str, tree: &str, paths: &[&str]) -> Result<(), GitError> {
    let mut paths = paths.iter().copied().peekable();
    while let Some(first) = paths.next() {
        // Bound path arguments even on Windows, allowing room for quoting.
        let mut bytes = first.len() + 1;
        let mut batch = vec![first];
        while let Some(path) = paths.next_if(|path| bytes + path.len() < 12 * 1024) {
            bytes += path.len() + 1;
            batch.push(path);
        }
        let mut ancestors = Vec::<BTreeSet<&str>>::new();
        for path in &batch {
            for (depth, (end, _)) in path.match_indices('/').enumerate() {
                if depth + 1 >= TREE_DEPTH_LIMIT {
                    return Err(invalid("Saved tree exceeds inspection depth limit"));
                }
                if ancestors.len() == depth {
                    ancestors.push(BTreeSet::new());
                }
                ancestors[depth].insert(&path[..end]);
            }
        }
        let mut args = vec!["--literal-pathspecs", "ls-tree", "-z", "--full-tree"];
        let fixed = args.len();
        for level in ancestors {
            args.extend([tree, "--"]);
            args.extend(level);
            let raw = read_git(root, &args, METADATA_LIMIT)?;
            for record in nul_fields(&raw)? {
                let (_, _, kind, _) = tree_record(record, tree.len())?;
                if kind != "tree" {
                    return Err(invalid("Saved untracked and index paths overlap"));
                }
            }
            args.truncate(fixed);
        }
        args.extend(["-r", tree, "--"]);
        args.extend(batch);
        if !read_git(root, &args, METADATA_LIMIT)?.is_empty() {
            return Err(invalid("Saved untracked and index paths overlap"));
        }
    }
    Ok(())
}

fn parse_untracked(raw: &[u8], oid_len: usize) -> Result<BTreeMap<String, TreeEntry>, StashError> {
    let mut entries = BTreeMap::new();
    for record in nul_fields(raw)? {
        let (path, mode, kind, oid) = tree_record(record, oid_len)?;
        validate_saved_path(path)?;
        if kind == "tree" || oid.bytes().all(|b| b == b'0') {
            return Err(invalid("Invalid saved untracked object type").into());
        }
        let entry = TreeEntry {
            mode: mode.into(),
            oid: oid.into(),
        };
        if entries.insert(path.into(), entry).is_some() {
            return Err(invalid("Duplicate saved untracked path").into());
        }
    }
    Ok(entries)
}

fn content(root: &str, entry: Option<&TreeEntry>) -> Result<FileContent, StashError> {
    let Some(entry) = entry else {
        return Ok(FileContent::Text(String::new()));
    };
    saved_content(root, entry)
}

#[cfg(test)]
#[path = "../../tests/support/stash_read.rs"]
mod tests;

#[cfg(test)]
#[path = "stash_replacement_tests.rs"]
mod replacement_tests;
