use super::command::{error as content_error, git_command, GitCommand, GitError};
use super::graph::{build_commit_graph, index_commits, sort_commits};
pub use super::graph::{CommitGraph, GraphCommit, GraphEdge, GraphEdgeType};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::io::Read;
use std::path::Path;
use std::process::Stdio;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryInfo {
    pub path: String,
    pub root: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositorySnapshot {
    pub info: RepositoryInfo,
    pub status: RepositoryStatus,
    pub commits: Vec<CommitInfo>,
    pub graph: CommitGraph,
    pub refs: Vec<CommitRef>,
    pub stashes: Vec<StashInfo>,
    pub worktrees: Vec<WorktreeInfo>,
    #[serde(default)]
    pub deleted_branches: Vec<super::operations::DeletedBranch>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryGraph {
    pub commits: Vec<CommitInfo>,
    pub graph: CommitGraph,
}

/// Lightweight repository result for server status requests.
///
/// This deliberately contains no commit history, graph, or ref data.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryStatusSnapshot {
    pub info: RepositoryInfo,
    pub status: RepositoryStatus,
}

#[derive(Clone, Debug, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryStatus {
    pub current_branch: Option<String>,
    pub head_oid: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub changed_files: Vec<ChangedFile>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    pub path: String,
    pub original_path: Option<String>,
    pub index_status: String,
    pub worktree_status: String,
}

impl RepositoryStatus {
    pub fn file_for_diff(&self, path: &str, staged: bool) -> Option<&ChangedFile> {
        // A staged deletion and its untracked replacement are separate status
        // records. A recreated rename source also wins over an alias match.
        self.changed_files
            .iter()
            .filter(|file| file.path == path || file.original_path.as_deref() == Some(path))
            .min_by_key(|file| (file.changed_side(staged).is_none(), file.path != path))
    }
}

impl ChangedFile {
    pub(super) fn changed_side(&self, staged: bool) -> Option<&str> {
        let side = if staged {
            self.index_status.as_str()
        } else {
            self.worktree_status.as_str()
        };
        match side {
            "." | " " => None,
            "?" if staged => None,
            _ => Some(side),
        }
    }

    pub(super) fn is_unmerged(&self) -> bool {
        matches!(
            (self.index_status.as_str(), self.worktree_status.as_str()),
            ("U", _) | (_, "U") | ("A", "A") | ("D", "D")
        )
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[cfg_attr(test, derive(PartialEq))]
#[serde(rename_all = "camelCase")]
pub struct CommitInfo {
    pub hash: String,
    pub parents: Vec<String>,
    pub author: String,
    pub timestamp: i64,
    pub message: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashInfo {
    pub hash: String,
    pub selector: String,
    pub base_hash: String,
    pub index_hash: Option<String>,
    pub branch: Option<String>,
    pub message: String,
    pub timestamp: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub path: String,
    pub head_oid: Option<String>,
    pub branch: Option<String>,
    pub current: bool,
    pub is_main: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommitRef {
    pub name: String,
    pub short_name: String,
    pub target: String,
    /// Full upstream ref, so a client can reuse an existing tracking branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    /// Literal tag object ID before peeling, used to review destructive actions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub object_id: Option<String>,
    pub ref_type: CommitRefType,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CommitRefType {
    LocalBranch,
    RemoteBranch,
    Tag,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitFile {
    pub path: String,
    pub original_path: Option<String>,
    pub status: String,
}

impl CommitFile {
    fn original_side_path(&self) -> Option<&str> {
        (!self.status.starts_with('A'))
            .then_some(self.original_path.as_deref().unwrap_or(&self.path))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitFileDiff {
    pub original_path: Option<String>,
    pub modified_path: String,
    pub original_content: String,
    pub modified_content: String,
    pub is_binary: bool,
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patch: Option<String>,
}

pub fn load_repository(path: &str) -> Result<RepositorySnapshot, GitError> {
    load_repository_impl(path, false)
}

/// Interactive snapshots read stash metadata without auditing every saved tree.
/// The server verifies immutable saved content separately in its preparation queue.
pub fn load_repository_for_display(path: &str) -> Result<RepositorySnapshot, GitError> {
    load_repository_impl(path, true)
}

// The common, fully prepared repository data is shared by both snapshot and
// filtered-graph readers. Only the former needs a layout of the full history.
struct PreparedRepository {
    info: RepositoryInfo,
    status: RepositoryStatus,
    commits: Vec<CommitInfo>,
    refs: Vec<CommitRef>,
    stashes: Vec<StashInfo>,
    worktrees: Vec<WorktreeInfo>,
}

fn load_repository_impl(path: &str, display: bool) -> Result<RepositorySnapshot, GitError> {
    let prepared = prepare_repository(path, display)?;
    let graph = build_commit_graph(&prepared.commits, prepared.status.head_oid.as_deref());
    // A recovery catalog read failure must not make the checkout inaccessible.
    let deleted_branches = super::operations::branch_recovery::available(
        &prepared.info.root, &prepared.refs, &prepared.worktrees,
    ).unwrap_or_default();
    Ok(RepositorySnapshot {
        deleted_branches,
        info: prepared.info,
        status: prepared.status,
        commits: prepared.commits,
        graph,
        refs: prepared.refs,
        stashes: prepared.stashes,
        worktrees: prepared.worktrees,
    })
}

fn prepare_repository(path: &str, display: bool) -> Result<PreparedRepository, GitError> {
    let info = resolve_repository(path)?;
    let root = Path::new(&info.root);
    let status = repository_status(root)?;
    // A stash is user-facing history; its synthetic baseline, index and
    // untracked parents are helpers. Project a synthetic first-parent edge onto
    // original HEAD before laying out the visible graph.
    // A failed listing is not evidence that the repository has no stashes.
    // Returning an error preserves the distinction for snapshot consumers.
    let (stashes, mut stash_helper_hashes) = load_stashes(&info.root, display)?;
    let worktrees = load_worktrees(root)?;
    let refs = load_refs(root)?;
    let history = load_commits(root, status.head_oid.as_deref(), &stashes, &worktrees)?;
    // A helper adopted by a branch, tag, detached HEAD/worktree, or a later
    // stash's original HEAD is ordinary history, together with its ancestry.
    // Walk the unprojected graph so hiding another helper cannot break it.
    if !stash_helper_hashes.is_empty() {
        let mut ordinary_roots = status
            .head_oid
            .iter()
            .cloned()
            .chain(
                worktrees
                    .iter()
                    .filter_map(|worktree| worktree.head_oid.clone()),
            )
            .chain(stashes.iter().map(|stash| stash.base_hash.clone()))
            .collect::<Vec<_>>();
        let history_hashes = history
            .iter()
            .map(|commit| commit.hash.as_str())
            .collect::<HashSet<_>>();
        for reference in &refs {
            let target = if history_hashes.contains(reference.target.as_str()) {
                reference.target.clone()
            } else {
                // Trees/blobs are valid tag targets, but contribute no commit
                // history roots. Check the literal object's fully peeled type.
                // Saved stash objects themselves are never peeled this way.
                let raw = super::stash::read_git(
                    &info.root,
                    &[
                        "rev-parse",
                        "--verify",
                        &format!("{}^{{}}", reference.target),
                    ],
                    256,
                )?;
                let oid = std::str::from_utf8(&raw).map_err(content_error)?.trim();
                if !super::stash::is_oid(oid) {
                    return Err(content_error("Malformed Git history root"));
                }
                match super::stash::read_git(&info.root, &["cat-file", "-t", oid], 32)?.as_slice() {
                    b"commit\n" => {}
                    b"tree\n" | b"blob\n" => continue,
                    _ => return Err(content_error("Invalid Git history root type")),
                }
                oid.to_owned()
            };
            ordinary_roots.push(target);
        }
        for commit in reachable_commits(&history, &ordinary_roots) {
            stash_helper_hashes.remove(&commit.hash);
        }
    }
    let commits = sort_commits(
        history
            .into_iter()
            .filter(|commit| !stash_helper_hashes.contains(&commit.hash))
            .map(|mut commit| {
                if let Some(stash) = stashes.iter().find(|stash| stash.hash == commit.hash) {
                    if let Some(parent) = commit.parents.first_mut() {
                        if stash_helper_hashes.contains(parent) {
                            *parent = stash.base_hash.clone();
                        }
                    }
                }
                commit
            })
            .collect(),
    );
    Ok(PreparedRepository {
        status,
        refs,
        stashes,
        worktrees,
        commits,
        info,
    })
}

/// Reads and sorts the visible history, then returns and lays out only commits
/// reachable from the requested targets. Target hashes are untrusted lookups.
/// Unknown targets simply contribute no commits.
pub fn load_repository_graph(
    path: &str,
    target_hashes: &[String],
) -> Result<RepositoryGraph, GitError> {
    let prepared = prepare_repository(path, false)?;
    let commits = reachable_commits(&prepared.commits, target_hashes);
    let graph = build_commit_graph(&commits, prepared.status.head_oid.as_deref());

    Ok(RepositoryGraph { commits, graph })
}

fn reachable_commits(commits: &[CommitInfo], target_hashes: &[String]) -> Vec<CommitInfo> {
    let commit_by_hash = index_commits(commits);
    let mut pending = target_hashes.to_vec();
    let mut reachable = HashSet::new();

    while let Some(hash) = pending.pop() {
        if !reachable.insert(hash.clone()) {
            continue;
        }

        if let Some(commit) = commit_by_hash.get(hash.as_str()) {
            pending.extend(commit.parents.iter().cloned());
        }
    }

    commits
        .iter()
        .filter(|commit| reachable.contains(&commit.hash))
        .cloned()
        .collect()
}

/// Resolves a path to its Git repository without loading history or status.
pub fn resolve_repository(path: &str) -> Result<RepositoryInfo, GitError> {
    let selected_path = Path::new(path);
    let root = GitCommand::run_strict(&["rev-parse", "--show-toplevel"], selected_path)?;

    Ok(RepositoryInfo {
        path: selected_path.display().to_string(),
        root: root.strip_suffix('\n').unwrap_or(&root).to_string(),
    })
}

/// Resolves a repository and loads only its current working-tree status.
pub fn load_repository_status(path: &str) -> Result<RepositoryStatusSnapshot, GitError> {
    let info = resolve_repository(path)?;
    let status = repository_status(Path::new(&info.root))?;

    Ok(RepositoryStatusSnapshot { info, status })
}

/// Read status after the caller has already resolved and validated this root.
pub fn load_repository_status_from_root(root: &str) -> Result<RepositoryStatus, GitError> {
    repository_status(Path::new(root))
}

pub fn load_commit_files_from_root(
    repo_root: &str,
    commit_hash: &str,
) -> Result<Vec<CommitFile>, GitError> {
    let root = Path::new(repo_root);
    // Merge commits have more than one possible comparison base. Keep the
    // file list aligned with the commit diff viewer by comparing to the first
    // parent, which presents the merge as one ordinary two-way change.
    let output = GitCommand::run_strict(
        &[
            "--no-replace-objects",
            "show",
            "--name-status",
            "-z",
            "--format=",
            "--find-renames",
            "--diff-merges=first-parent",
            commit_hash,
        ],
        root,
    )?;

    parse_comparison_files(&output)
}

/// Lists paths that differ between a commit and the current working directory.
pub fn load_commit_working_tree_files(
    repo_root: &str,
    commit_hash: &str,
) -> Result<Vec<CommitFile>, GitError> {
    let root = Path::new(repo_root);
    let output = GitCommand::run_strict(
        &[
            "--no-replace-objects",
            "diff",
            "--name-status",
            "-z",
            "--find-renames",
            commit_hash,
            "--",
        ],
        root,
    )?;
    let mut files = parse_comparison_files(&output)?;
    let untracked = GitCommand::run_strict(
        &["ls-files", "--others", "--exclude-standard", "-z", "--"],
        root,
    )?;
    let mut untracked: BTreeSet<&str> = untracked
        .split_terminator('\0')
        .filter(|path| !path.ends_with('/'))
        .collect();

    // Git uses the index to discover paths. A staged removal or rename can
    // leave an untracked file at the old path, which still exists on disk.
    let mut restored = HashSet::new();
    files.retain_mut(|file| {
        if file.status == "D" && untracked.remove(file.path.as_str()) {
            restored.insert(file.path.clone());
            return false;
        }
        if file.status.starts_with('R') {
            if let Some(path) = &file.original_path {
                if untracked.remove(path.as_str()) {
                    restored.insert(path.clone());
                    file.original_path = None;
                    file.status = "A".into();
                }
            }
        }
        true
    });
    if !restored.is_empty() {
        // Compare these paths using the selected commit's index entries so Git
        // can check both content and mode, including unchanged replacements.
        // Use a private index so the comparison cannot modify staging.
        let temporary = tempfile::tempdir().map_err(content_error)?;
        let index = temporary.path().join("index");
        GitCommand::run_with_index(
            &[
                "--no-replace-objects",
                "-c",
                "core.splitIndex=false",
                "read-tree",
                commit_hash,
            ],
            root,
            &index,
        )?;
        let output = GitCommand::run_with_index(
            &[
                "--no-replace-objects",
                "diff",
                "--name-status",
                "-z",
                "--no-renames",
                commit_hash,
                "--",
            ],
            root,
            &index,
        )?;
        files.extend(
            parse_comparison_files(&output)?
                .into_iter()
                .filter(|file| restored.contains(&file.path)),
        );
    }

    let listed: HashSet<_> = files.iter().map(|file| file.path.as_str()).collect();
    let added: Vec<_> = untracked
        .into_iter()
        .filter(|path| !listed.contains(path))
        .map(|path| CommitFile {
            path: path.into(),
            original_path: None,
            status: "A".into(),
        })
        .collect();
    files.extend(added);
    Ok(files)
}

pub(super) fn parse_comparison_files(output: &str) -> Result<Vec<CommitFile>, GitError> {
    let mut fields = output.split_terminator('\0');
    let mut files = Vec::new();
    let missing_path = || content_error("Git returned an incomplete comparison path");
    while let Some(status) = fields.next() {
        let first = fields
            .next()
            .filter(|path| !path.is_empty())
            .ok_or_else(missing_path)?;
        let (path, original_path) = if status.starts_with(['R', 'C']) {
            let second = fields
                .next()
                .filter(|path| !path.is_empty())
                .ok_or_else(missing_path)?;
            (second, Some(first.into()))
        } else {
            (first, None)
        };
        files.push(CommitFile {
            path: path.into(),
            original_path,
            status: status.into(),
        });
    }
    Ok(files)
}

/// Loads one file's contents from a commit and the current working directory.
pub fn load_commit_working_tree_file_diff(
    repo_root: &str,
    commit_hash: &str,
    file: &CommitFile,
) -> Result<CommitFileDiff, GitError> {
    let root = Path::new(repo_root);
    let original_path = file.original_side_path();
    let original_content = match original_path {
        Some(path) => load_file_at_revision(root, commit_hash, path)?,
        None => FileContent::Text(String::new()),
    };
    let mut modified_content = if file.status.starts_with('D') {
        FileContent::Text(String::new())
    } else {
        super::working_tree::safe_path(root, &file.path)?;
        load_file_from_working_tree(root, &file.path)?
    };
    if original_path.is_some() {
        if let (FileContent::Text(_), FileContent::Text(worktree)) =
            (&original_content, &mut modified_content)
        {
            normalize_comparison_line_endings(root, &file.path, worktree);
        }
    }
    file_diff(
        original_path.map(str::to_owned),
        file.path.clone(),
        original_content,
        modified_content,
    )
}

fn normalize_comparison_line_endings(root: &Path, path: &str, worktree: &mut String) {
    if !worktree.contains("\r\n") {
        return;
    }
    // The commit blob already uses Git's stored representation. Normalize the
    // captured worktree text only when Git confirms that CRLF conversion alone
    // produces the content it would store for this path.
    let Ok(repo_hash) = GitCommand::run_with_stdin(
        &["hash-object", "--path", path, "--stdin"],
        Some(root),
        worktree.as_bytes(),
    ) else {
        return;
    };
    let normalized = worktree.replace("\r\n", "\n");
    if GitCommand::run_with_stdin(
        &["hash-object", "--no-filters", "--stdin"],
        Some(root),
        normalized.as_bytes(),
    )
    .is_ok_and(|hash| hash == repo_hash)
    {
        *worktree = normalized;
    }
}

pub fn load_commit_file_diff(
    repo_root: &str,
    commit_hash: &str,
    parent_hash: Option<&str>,
    file: &CommitFile,
) -> Result<CommitFileDiff, GitError> {
    let root = Path::new(repo_root);
    let original_path = file.original_side_path();
    let original_content = match parent_hash.zip(original_path) {
        Some((parent, path)) => load_file_at_revision(root, parent, path)?,
        None => FileContent::Text(String::new()),
    };

    let modified_content = if file.status.starts_with('D') {
        FileContent::Text(String::new())
    } else {
        load_file_at_revision(root, commit_hash, &file.path)?
    };

    file_diff(
        original_path.map(str::to_owned),
        file.path.clone(),
        original_content,
        modified_content,
    )
}

pub fn load_working_tree_file_diff(
    repo_root: &str,
    head_hash: Option<&str>,
    file: &CommitFile,
    staged: bool,
) -> Result<CommitFileDiff, GitError> {
    load_working_tree_file_diff_with_content(repo_root, head_hash, file, staged, None)
}

pub(crate) fn load_working_tree_file_diff_with_content(
    repo_root: &str,
    head_hash: Option<&str>,
    file: &CommitFile,
    staged: bool,
    worktree_content: Option<Vec<u8>>,
) -> Result<CommitFileDiff, GitError> {
    let root = Path::new(repo_root);
    super::working_tree::safe_path(root, &file.path)?;
    if let Some(path) = &file.original_path {
        super::working_tree::safe_path(root, path)?;
    }
    let index_status = file.status.chars().next().unwrap_or('.');
    let worktree_status = file.status.chars().nth(1).unwrap_or('.');
    let status = if staged {
        index_status
    } else {
        worktree_status
    };
    let original_path = file.original_path.as_deref().unwrap_or(&file.path);

    let conflict = matches!(
        file.status.as_str(),
        "DD" | "AU" | "UD" | "UA" | "DU" | "AA" | "UU"
    );
    let original_content = if conflict {
        // Unmerged paths have no stage zero. Compare the user's resolution
        // (including any markers) against Git's stage-two checkout side.
        if matches!(file.status.as_str(), "DD" | "UA" | "DU") {
            FileContent::Text(String::new())
        } else {
            load_file_from_git_spec(root, &format!(":2:{}", file.path), &[])?
        }
    } else if staged {
        // This is the base of Git's ordinary staged diff, which follows HEAD
        // replacements just like status and the hunk preview.
        match head_hash {
            Some(head) if !matches!(index_status, '?' | 'A') => {
                load_file_from_git_spec(root, &format!("{head}:{original_path}"), &[])?
            }
            _ => FileContent::Text(String::new()),
        }
    } else if worktree_status == '?' {
        FileContent::Text(String::new())
    } else {
        // The index is also the unstaged base before the first commit.
        load_file_from_index(root, &file.path)?
    };

    let modified_content = if (!conflict && status == 'D')
        || (conflict
            && fs::symlink_metadata(root.join(&file.path))
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound))
    {
        FileContent::Text(String::new())
    } else if staged && !conflict {
        load_file_from_index(root, &file.path)?
    } else if let Some(bytes) = worktree_content {
        classify_content(bytes)
    } else {
        load_file_from_working_tree(root, &file.path)?
    };

    file_diff(
        if conflict {
            Some(file.path.clone())
        } else if status == '?' || status == 'A' {
            None
        } else if !staged && status_is_present(index_status) && index_status != '?' {
            Some(file.path.clone())
        } else {
            Some(original_path.to_string())
        },
        file.path.clone(),
        original_content,
        modified_content,
    )
}

pub(crate) fn file_diff(
    original_path: Option<String>,
    modified_path: String,
    original: FileContent,
    modified: FileContent,
) -> Result<CommitFileDiff, GitError> {
    let is_binary = original.is_binary() || modified.is_binary();
    let message = if is_binary {
        Some("Binary file content cannot be displayed.".to_string())
    } else {
        original
            .message()
            .or_else(|| modified.message())
            .map(ToString::to_string)
    };
    let original_content = original.into_text();
    let modified_content = modified.into_text();
    // Git computes the patch from the exact content snapshot sent to the client.
    // This avoids a second read racing with edits and the browser's quadratic
    // JavaScript diff algorithm on files with many changed lines.
    let patch = if is_binary || message.is_some() {
        None
    } else if original_content == modified_content {
        Some(String::new())
    } else {
        let directory = tempfile::tempdir().map_err(content_error)?;
        fs::write(directory.path().join("original"), &original_content).map_err(content_error)?;
        fs::write(directory.path().join("modified"), &modified_content).map_err(content_error)?;
        Some(GitCommand::run_diff(
            &[
                "-c",
                "core.autocrlf=false",
                "diff",
                "--no-index",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "--text",
                "--unified=3",
                "--inter-hunk-context=0",
                "--diff-algorithm=myers",
                "--no-indent-heuristic",
                "--src-prefix=a/",
                "--dst-prefix=b/",
                "--",
                "original",
                "modified",
            ],
            directory.path(),
        )?)
    };
    Ok(CommitFileDiff {
        original_path,
        modified_path,
        original_content,
        modified_content,
        is_binary,
        message,
        patch,
    })
}

fn repository_status(root: &Path) -> Result<RepositoryStatus, GitError> {
    read_status(root, "--untracked-files=all")
}

pub(super) fn tracked_status(root: &Path) -> Result<RepositoryStatus, GitError> {
    read_status(root, "--untracked-files=no")
}

fn read_status(root: &Path, untracked: &str) -> Result<RepositoryStatus, GitError> {
    // Paths feed back into mutations. Never unquote or replace invalid bytes
    // with another filename that might also exist in the repository.
    let output = GitCommand::run_strict(
        &["status", "--porcelain=v2", "-z", "--branch", untracked],
        root,
    )?;
    parse_status(&output)
}

fn parse_status(output: &str) -> Result<RepositoryStatus, GitError> {
    let mut status = RepositoryStatus::default();
    let mut saw_head = false;
    let mut records = output.split_terminator('\0');
    while let Some(line) = records.next() {
        if let Some(branch) = line.strip_prefix("# branch.head ") {
            if branch != "(detached)" {
                status.current_branch = Some(branch.to_string());
            }
            continue;
        }

        if let Some(oid) = line.strip_prefix("# branch.oid ") {
            saw_head = true;
            if oid != "(initial)" {
                if !super::stash::is_oid(oid) {
                    return Err(content_error("Invalid HEAD in Git status"));
                }
                status.head_oid = Some(oid.to_string());
            }
            continue;
        }

        if let Some(upstream) = line.strip_prefix("# branch.ab ") {
            for part in upstream.split_whitespace() {
                if let Some(value) = part.strip_prefix('+') {
                    status.ahead = value.parse().unwrap_or(0);
                } else if let Some(value) = part.strip_prefix('-') {
                    status.behind = value.parse().unwrap_or(0);
                }
            }
            continue;
        }

        if line.starts_with("# ") {
            continue;
        }
        let mut file = parse_changed_file(line)
            .ok_or_else(|| content_error("Incomplete Git status record"))?;
        if line.starts_with("2 ") {
            let from = records
                .next()
                .filter(|path| !path.is_empty())
                .ok_or_else(|| content_error("Missing rename source in Git status"))?;
            file.original_path = Some(from.into());
        }
        status.changed_files.push(file);
    }
    if !saw_head {
        return Err(content_error("Missing HEAD in Git status"));
    }
    Ok(status)
}

fn parse_changed_file(line: &str) -> Option<ChangedFile> {
    let (kind, fields) = line.split_once(' ')?;
    let (status, path) = match kind {
        "1" | "2" | "u" => {
            let count = match kind {
                "1" => 8,
                "2" => 9,
                _ => 10,
            };
            let mut fields = fields.splitn(count, ' ');
            let status = fields.next()?;
            if !status.is_ascii() || status.len() != 2 {
                return None;
            }
            (status, fields.nth(count - 2)?)
        }
        "?" => ("??", fields),
        _ => return None,
    };
    (!path.is_empty()).then(|| ChangedFile {
        path: path.into(),
        original_path: None,
        index_status: status[..1].into(),
        worktree_status: status[1..].into(),
    })
}

fn load_commits(
    root: &Path,
    head_hash: Option<&str>,
    stashes: &[StashInfo],
    worktrees: &[WorktreeInfo],
) -> Result<Vec<CommitInfo>, GitError> {
    // Only user-facing history roots belong in the graph. Private tool refs
    // (including checkpoint refs in future namespaces) must not seed traversal.
    // Detached worktree heads and older stashes have no branch or tag ref.
    let additional_roots = head_hash
        .into_iter()
        .chain(
            worktrees
                .iter()
                .filter_map(|worktree| worktree.head_oid.as_deref()),
        )
        .chain(stashes.iter().map(|stash| stash.hash.as_str()))
        // Git reports an all-zero HEAD for an unborn worktree.
        .filter(|hash| !hash.is_empty() && !hash.bytes().all(|byte| byte == b'0'))
        .map(|hash| format!("{hash}\n"))
        .collect::<String>();
    let output = GitCommand::run_with_stdin(
        &[
            "--no-replace-objects",
            "log",
            "--branches",
            "--remotes",
            "--tags",
            "--stdin",
            "-z",
            "--format=%H%x00%P%x00%an%x00%at%x00%s",
        ],
        Some(root),
        additional_roots.as_bytes(),
    )?;

    let fields: Vec<_> = output
        .strip_suffix('\0')
        .unwrap_or(&output)
        .split('\0')
        .collect();
    if output.is_empty() {
        return Ok(Vec::new());
    }
    if fields.len() % 5 != 0 {
        return Err(content_error("Malformed Git history metadata"));
    }
    fields
        .chunks_exact(5)
        .map(|fields| {
            let parents: Vec<String> = fields[1].split_whitespace().map(str::to_owned).collect();
            if !super::stash::is_oid(fields[0]) || parents.iter().any(|p| !super::stash::is_oid(p))
            {
                return Err(content_error("Malformed Git history identity"));
            }
            Ok(CommitInfo {
                hash: fields[0].into(),
                parents,
                author: fields[2].into(),
                timestamp: fields[3].parse().unwrap_or(0),
                message: fields[4].into(),
            })
        })
        .collect()
}

fn load_stashes(root: &str, display: bool) -> Result<(Vec<StashInfo>, HashSet<String>), GitError> {
    let mut stashes = Vec::new();
    let mut helpers = HashSet::new();
    let records = if display {
        super::stash_read::list_stashes_for_display(root)?
    } else {
        super::stash::list_stashes_with_layout(root)?
    };
    for (stash, layout) in records {
        helpers.insert(layout.index_oid);
        helpers.extend(layout.untracked_oid);
        if layout.encoding == super::stash::StashEncoding::SelectedUnstagedV1 {
            helpers.insert(layout.baseline_oid);
        }
        stashes.push(stash);
    }
    Ok((stashes, helpers))
}

pub(crate) fn parse_stash_subject(subject: &str) -> (Option<String>, String) {
    let Some((prefix, message)) = subject.split_once(": ") else {
        return (None, subject.to_string());
    };

    let branch = prefix
        .strip_prefix("WIP on ")
        .or_else(|| prefix.strip_prefix("On "))
        .map(ToOwned::to_owned);

    if branch.is_some() {
        (branch, message.to_string())
    } else {
        (None, subject.to_string())
    }
}

fn load_refs(root: &Path) -> Result<Vec<CommitRef>, GitError> {
    let output = GitCommand::run_strict(
        &[
            "for-each-ref",
            "--format=%(refname)%09%(upstream)%09%(objectname)%09%(*objectname)%09%(*objecttype)%09%(symref)",
            "refs/heads",
            "refs/remotes",
            "refs/tags",
        ],
        root,
    )?;

    let mut refs = Vec::new();
    let mut nested = Vec::new();
    for line in output.lines() {
        if let Some(reference) = parse_commit_ref(line) {
            if reference.ref_type == CommitRefType::Tag && line.split('\t').nth(4) == Some("tag") {
                nested.push(refs.len());
            }
            refs.push(reference);
        }
    }
    if !nested.is_empty() {
        // for-each-ref peels one layer. Fully peel nested tags together so even
        // a large tag catalog never launches one Git process per tag.
        let targets = nested
            .iter()
            .map(|&index| format!("{}^{{}}\n", refs[index].target))
            .collect::<String>();
        let peeled = GitCommand::run_with_stdin(
            &[
                "--no-replace-objects",
                "cat-file",
                "--batch-check=%(objectname) %(objecttype)",
            ],
            Some(root),
            targets.as_bytes(),
        )?;
        let lines = peeled.lines().collect::<Vec<_>>();
        if lines.len() != nested.len() {
            return Err(content_error("Malformed nested tag targets"));
        }
        for (index, line) in nested.into_iter().zip(lines) {
            let fields = line.split_whitespace().collect::<Vec<_>>();
            if fields.len() != 2
                || !super::stash::is_oid(fields[0])
                || !matches!(fields[1], "commit" | "tree" | "blob")
            {
                return Err(content_error("Invalid nested tag target"));
            }
            refs[index].target = fields[0].to_owned();
        }
    }
    Ok(refs)
}

fn load_worktrees(root: &Path) -> Result<Vec<WorktreeInfo>, GitError> {
    let output = GitCommand::run_strict(&["worktree", "list", "--porcelain", "-z"], root)?;
    Ok(parse_worktrees(&output, root))
}

fn parse_worktrees(output: &str, current_root: &Path) -> Vec<WorktreeInfo> {
    let mut worktrees = Vec::new();
    let mut current: Option<WorktreeInfo> = None;

    for line in output.split('\0').chain(std::iter::once("")) {
        let start = line.strip_prefix("worktree ");
        if line.is_empty() || start.is_some() {
            if let Some(worktree) = current.take() {
                worktrees.push(worktree);
            }
        }

        if let Some(path) = start {
            let path = path.to_string();
            current = (!path.is_empty()).then(|| WorktreeInfo {
                current: same_path(Path::new(&path), current_root),
                path,
                head_oid: None,
                branch: None,
                is_main: worktrees.is_empty(),
            });
            continue;
        }

        let Some(worktree) = current.as_mut() else {
            continue;
        };

        if let Some(head_oid) = line.strip_prefix("HEAD ") {
            let head_oid = head_oid.trim();
            if !head_oid.is_empty() {
                worktree.head_oid = Some(head_oid.to_string());
            }
        } else if let Some(branch) = line.strip_prefix("branch ") {
            let branch = branch.strip_prefix("refs/heads/").unwrap_or(branch);
            if !branch.is_empty() {
                worktree.branch = Some(branch.to_string());
            }
        }
    }

    worktrees
}

fn same_path(left: &Path, right: &Path) -> bool {
    let left = fs::canonicalize(left).unwrap_or_else(|_| left.to_path_buf());
    let right = fs::canonicalize(right).unwrap_or_else(|_| right.to_path_buf());

    #[cfg(windows)]
    {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    }

    #[cfg(not(windows))]
    {
        left == right
    }
}

fn parse_commit_ref(line: &str) -> Option<CommitRef> {
    let mut parts = line.split('\t');
    let name = parts.next()?.trim();
    let upstream = parts.next()?;
    let object_name = parts.next()?.trim();
    let peeled_object_name = parts.next().unwrap_or_default().trim();
    let symref = parts.next_back().unwrap_or_default();
    let target = if peeled_object_name.is_empty() {
        object_name
    } else {
        peeled_object_name
    };

    if target.is_empty() {
        return None;
    }

    // %(refname:short) disambiguates a branch named like a tag as heads/name.
    // Operations need the literal branch suffix, including when names collide.
    let (ref_type, short_name) = if let Some(local) = name.strip_prefix("refs/heads/") {
        (CommitRefType::LocalBranch, local)
    } else if let Some(remote) = name.strip_prefix("refs/remotes/") {
        if remote.ends_with("/HEAD") && !symref.is_empty() {
            return None;
        }
        (CommitRefType::RemoteBranch, remote)
    } else {
        (CommitRefType::Tag, name.strip_prefix("refs/tags/")?)
    };
    if short_name.is_empty() {
        return None;
    }
    Some(CommitRef {
        name: name.to_string(),
        short_name: short_name.to_string(),
        target: target.to_string(),
        upstream: (ref_type == CommitRefType::LocalBranch && !upstream.is_empty())
            .then(|| upstream.to_owned()),
        object_id: (ref_type == CommitRefType::Tag).then(|| object_name.to_string()),
        ref_type,
    })
}

pub(crate) enum FileContent {
    Text(String),
    Binary,
    Missing(String),
}

impl FileContent {
    fn message(&self) -> Option<&str> {
        if let Self::Missing(message) = self {
            Some(message)
        } else {
            None
        }
    }
    fn is_binary(&self) -> bool {
        matches!(self, Self::Binary)
    }
    fn into_text(self) -> String {
        match self {
            Self::Text(content) => content,
            _ => String::new(),
        }
    }
}

fn read_content(mut reader: impl Read) -> Result<Vec<u8>, GitError> {
    let mut bytes = Vec::new();
    let mut buffer = [0; 65536];
    loop {
        let count = reader
            .read(&mut buffer)
            .map_err(|e| content_error(format!("Failed to read file content: {e}")))?;
        if count == 0 {
            break;
        }
        bytes.extend_from_slice(&buffer[..count]);
        // Stop binary reads early; text files remain available in full.
        if buffer[..count].contains(&0) {
            break;
        }
    }
    Ok(bytes)
}

pub(crate) fn classify_content(bytes: Vec<u8>) -> FileContent {
    if bytes.contains(&0) {
        return FileContent::Binary;
    }
    match String::from_utf8(bytes) {
        Ok(text) => FileContent::Text(text),
        Err(_) => FileContent::Binary,
    }
}

fn status_is_present(status: char) -> bool {
    status != '.' && status != ' '
}

fn load_file_at_revision(
    root: &Path,
    revision: &str,
    file_path: &str,
) -> Result<FileContent, GitError> {
    // History and comparisons must show the exact objects named by the graph.
    load_file_from_git_spec(
        root,
        &format!("{revision}:{file_path}"),
        &["--no-replace-objects"],
    )
}

fn load_file_from_index(root: &Path, file_path: &str) -> Result<FileContent, GitError> {
    load_file_from_git_spec(root, &format!(":{file_path}"), &[])
}

fn load_file_from_git_spec(
    root: &Path,
    spec: &str,
    git_options: &[&str],
) -> Result<FileContent, GitError> {
    let started = std::time::Instant::now();
    // cat-file emits raw blob bytes, without textconv or external diff helpers.
    // Stderr is not captured; failures use a path-scoped diagnostic below.
    let mut child = git_command()
        .args(git_options)
        .args(["cat-file", "blob", spec])
        .current_dir(root)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| content_error(format!("Failed to execute git: {e}")))?;
    let result = read_content(child.stdout.take().expect("piped stdout"));
    if result.as_ref().map_or(true, |bytes| bytes.contains(&0)) {
        // This is the exact child owned by this read; reap it even on read errors.
        let _ = child.kill();
    }
    let status = child
        .wait()
        .map_err(|e| content_error(format!("Failed to wait for git: {e}")))?;
    let bytes = result?;
    let binary = bytes.contains(&0);
    tracing::info!(target: "gitgui::git_command", category = "cat-file",
        elapsed_ms = started.elapsed().as_secs_f64() * 1000.0,
        stdout_bytes = bytes.len(), binary, exit_code = status.code(),
        "Git subprocess completed");
    if !binary && !status.success() {
        return Err(content_error(format!(
            "Could not read Git blob {spec}; refresh and try again."
        )));
    }
    Ok(classify_content(bytes))
}

fn load_file_from_working_tree(root: &Path, file_path: &str) -> Result<FileContent, GitError> {
    let full_path = root.join(file_path);
    if fs::symlink_metadata(&full_path).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Ok(FileContent::Missing(
            "Symlinks use whole-file actions.".to_string(),
        ));
    }
    let file = fs::File::open(&full_path)
        .map_err(|e| content_error(format!("Failed to open {file_path}: {e}")))?;
    let bytes = read_content(file)?;
    #[cfg(test)]
    super::command::test_metrics::read(bytes.len());
    Ok(classify_content(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::command::{test_git_raw as run_test_git, test_repository};
    use crate::git::graph::commit;

    #[test]
    fn text_contents_have_no_size_or_shape_cutoff_and_binary_reads_stop_early() {
        for text in [
            "x\n".repeat(100_000),
            "x".repeat(256 * 1024),
            "const value = \"\u{20ac}\";\n".repeat(10_000),
        ] {
            let bytes = read_content(text.as_bytes()).unwrap();
            assert_eq!(classify_content(bytes).into_text(), text);
        }
        let binary = read_content(std::io::repeat(0)).unwrap();
        assert!(binary.len() <= 65536);
        assert!(matches!(classify_content(binary), FileContent::Binary));
        assert!(matches!(classify_content(vec![0xff]), FileContent::Binary));
    }

    #[test]
    fn snapshot_patch_preserves_line_endings_and_missing_final_newlines() {
        let diff = file_diff(
            Some("file.ts".into()),
            "file.ts".into(),
            FileContent::Text("old\r\nlast".into()),
            FileContent::Text("new\r\nlast".into()),
        )
        .unwrap();
        let patch = diff.patch.unwrap();
        assert!(patch.contains("-old\r\n+new\r\n"));
        assert!(patch.contains("\\ No newline at end of file"));
        assert_eq!(diff.modified_content, "new\r\nlast");
    }

    #[test]
    fn large_content_is_complete_for_worktree_index_commit_rename_and_deletion() {
        let repository = initialized_repository();
        let root = repository.path();
        let path = "large [file] ü.txt";
        let large = "a normal line\n".repeat(100_000);
        fs::write(root.join(path), &large).unwrap();
        let mut file = CommitFile {
            path: path.to_string(),
            original_path: None,
            status: "??".to_string(),
        };
        let assert_complete = |diff: CommitFileDiff| {
            assert!(!diff.is_binary);
            assert!(diff.original_content == large || diff.modified_content == large);
            assert!(diff.patch.is_some());
        };
        assert_complete(
            load_working_tree_file_diff(root.to_str().unwrap(), None, &file, false).unwrap(),
        );
        run_test_git(root, &["add", "--", path]);
        file.status = "A.".to_string();
        assert_complete(
            load_working_tree_file_diff(root.to_str().unwrap(), None, &file, true).unwrap(),
        );
        run_test_git(root, &["commit", "-q", "-m", "large"]);
        let first = run_test_git(root, &["rev-parse", "HEAD"])
            .trim()
            .to_string();
        file.status = "A".to_string();
        assert_complete(
            load_commit_file_diff(root.to_str().unwrap(), &first, None, &file).unwrap(),
        );
        assert_complete(
            load_commit_working_tree_file_diff(root.to_str().unwrap(), &first, &file).unwrap(),
        );
        let renamed = "renamed large.txt";
        run_test_git(root, &["mv", "--", path, renamed]);
        run_test_git(root, &["commit", "-q", "-m", "rename"]);
        let second = run_test_git(root, &["rev-parse", "HEAD"])
            .trim()
            .to_string();
        file = CommitFile {
            path: renamed.to_string(),
            original_path: Some(path.to_string()),
            status: "R100".to_string(),
        };
        let rename =
            load_commit_file_diff(root.to_str().unwrap(), &second, Some(&first), &file).unwrap();
        assert!(!rename.is_binary);
        assert_eq!(rename.original_path.as_deref(), Some(path));
        assert_eq!(rename.original_content, large);
        assert_eq!(rename.modified_content, large);
        assert_eq!(rename.patch.as_deref(), Some(""));
        fs::remove_file(root.join(renamed)).unwrap();
        file.original_path = None;
        file.status = ".D".to_string();
        assert_complete(
            load_working_tree_file_diff(root.to_str().unwrap(), Some(&second), &file, false)
                .unwrap(),
        );
        assert!(load_file_at_revision(root, "HEAD", "missing").is_err());
        assert!(load_file_from_working_tree(root, "missing").is_err());
    }

    #[test]
    fn normal_and_binary_content_keep_the_existing_contract() {
        let repository = tempfile::tempdir().unwrap();
        let root = repository.path();
        let file = CommitFile {
            path: "file.txt".to_string(),
            original_path: None,
            status: "??".to_string(),
        };
        fs::write(root.join(&file.path), "normal\n").unwrap();
        let normal =
            load_working_tree_file_diff(root.to_str().unwrap(), None, &file, false).unwrap();
        assert_eq!(normal.modified_content, "normal\n");
        assert!(normal.patch.as_ref().unwrap().contains("+normal"));
        fs::write(root.join(&file.path), vec![0; 1024 * 1024]).unwrap();
        let binary =
            load_working_tree_file_diff(root.to_str().unwrap(), None, &file, false).unwrap();
        assert!(binary.is_binary);
        assert!(binary.patch.is_none());
        assert!(binary.modified_content.is_empty());
    }

    fn initialized_repository() -> tempfile::TempDir {
        test_repository("GitGui Test", "test@example.com")
    }

    fn assert_filtered_matches_snapshot(
        root: &Path,
        snapshot: &RepositorySnapshot,
        targets: &[String],
    ) -> RepositoryGraph {
        // This is the previous filtered-graph algorithm: load the complete
        // snapshot, select its reachable commits, and lay out that selection.
        let expected = reachable_commits(&snapshot.commits, targets);
        let graph = build_commit_graph(&expected, snapshot.status.head_oid.as_deref());
        let actual = load_repository_graph(root.to_str().unwrap(), targets).unwrap();
        assert_eq!(actual.commits, expected);
        assert_eq!(actual.graph, graph);
        actual
    }

    #[test]
    fn graph_history_uses_public_refs_and_detached_worktree_heads() {
        let repository = initialized_repository();
        let root = repository.path();
        run_test_git(root, &["commit", "-q", "--allow-empty", "-m", "base"]);
        let base = run_test_git(root, &["rev-parse", "HEAD"])
            .trim()
            .to_string();
        let tree = run_test_git(root, &["rev-parse", "HEAD^{tree}"])
            .trim()
            .to_string();
        let sibling = |message: &str| {
            run_test_git(root, &["commit-tree", &tree, "-p", &base, "-m", message])
                .trim()
                .to_string()
        };

        // A real branch commit with a checkpoint-looking subject must survive.
        let branch = sibling("t3 checkpoint ref=refs/t3/checkpoints/legitimate-commit");
        run_test_git(root, &["update-ref", "refs/heads/feature", &branch]);
        let remote = sibling("remote only");
        let remote_ref = "refs/remotes/origin/feature/HEAD";
        run_test_git(root, &["update-ref", remote_ref, &remote]);
        run_test_git(
            root,
            &["symbolic-ref", "refs/remotes/origin/HEAD", remote_ref],
        );
        let tag = sibling("lightweight tag only");
        run_test_git(root, &["tag", "lightweight", &tag]);
        let annotated_tag = sibling("annotated tag only");
        run_test_git(
            root,
            &["tag", "-a", "annotated", "-m", "release", &annotated_tag],
        );
        run_test_git(
            root,
            &[
                "tag",
                "-a",
                "nested",
                "-m",
                "nested release",
                "refs/tags/annotated",
            ],
        );
        run_test_git(root, &["tag", "tree-tag", &tree]);

        for name in [
            "refs/t3/checkpoints/test/turn/0",
            "refs/t3/orchestration-v2/checkpoints/test/ordinal/0",
            "refs/codex/turn-diffs/checkpoints/test",
            "refs/future-tool/snapshots/test",
        ] {
            let checkpoint = sibling(name);
            run_test_git(root, &["update-ref", name, &checkpoint]);
        }

        let detached = sibling("detached HEAD");
        run_test_git(root, &["switch", "-q", "--detach", &detached]);
        let linked_head = sibling("detached linked worktree");
        let linked_path = root.join("linked worktree");
        run_test_git(
            root,
            &[
                "worktree",
                "add",
                "-q",
                "--detach",
                linked_path.to_str().unwrap(),
                &linked_head,
            ],
        );

        let snapshot = load_repository(root.to_str().unwrap()).unwrap();
        assert_eq!(
            snapshot
                .refs
                .iter()
                .filter(|reference| reference.ref_type == CommitRefType::RemoteBranch)
                .map(|reference| (reference.short_name.as_str(), &reference.target))
                .collect::<Vec<_>>(),
            [("origin/feature/HEAD", &remote)]
        );
        for name in ["refs/tags/annotated", "refs/tags/nested"] {
            assert_eq!(
                snapshot
                    .refs
                    .iter()
                    .find(|reference| reference.name == name)
                    .unwrap()
                    .target,
                annotated_tag
            );
        }
        // Separate visible branch, detached HEAD, and detached linked worktree
        // roots should retain the same history and graph as the full snapshot.
        for target in [&branch, &remote, &detached, &linked_head] {
            let filtered = assert_filtered_matches_snapshot(root, &snapshot, &[target.clone()]);
            assert_eq!(filtered.commits.len(), 2);
        }
        let filtered =
            assert_filtered_matches_snapshot(root, &snapshot, &[branch.clone(), remote.clone()]);
        assert_eq!(filtered.commits.len(), 3);
        assert!(
            assert_filtered_matches_snapshot(root, &snapshot, &["not-a-known-object".into()])
                .commits
                .is_empty()
        );
        assert!(assert_filtered_matches_snapshot(root, &snapshot, &[])
            .commits
            .is_empty());
        let actual: HashSet<String> = snapshot
            .commits
            .iter()
            .map(|commit| commit.hash.clone())
            .collect();
        let expected: HashSet<String> = [
            base,
            branch,
            remote,
            tag,
            annotated_tag,
            detached,
            linked_head,
        ]
        .into_iter()
        .collect();
        assert_eq!(actual, expected);
        assert_eq!(snapshot.graph.commits.len(), expected.len());
    }

    #[test]
    fn graph_history_keeps_all_stashes_without_helper_commits() {
        let repository = initialized_repository();
        let root = repository.path();
        std::fs::write(root.join("file.txt"), "base\n").unwrap();
        run_test_git(root, &["add", "file.txt"]);
        run_test_git(root, &["commit", "-q", "-m", "base"]);
        let base = run_test_git(root, &["rev-parse", "HEAD"])
            .trim()
            .to_string();

        for contents in ["first stash\n", "second stash\n"] {
            std::fs::write(root.join("file.txt"), contents).unwrap();
            run_test_git(root, &["stash", "push", "-q", "-m", contents.trim()]);
        }

        let snapshot = load_repository(root.to_str().unwrap()).unwrap();
        assert_eq!(snapshot.stashes.len(), 2);
        for stash in &snapshot.stashes {
            let filtered = assert_filtered_matches_snapshot(root, &snapshot, &[stash.hash.clone()]);
            let hashes: HashSet<_> = filtered
                .commits
                .iter()
                .map(|commit| commit.hash.as_str())
                .collect();
            assert_eq!(hashes, HashSet::from([base.as_str(), stash.hash.as_str()]));
        }
        let actual: HashSet<&str> = snapshot
            .commits
            .iter()
            .map(|commit| commit.hash.as_str())
            .collect();
        let expected: HashSet<&str> = std::iter::once(base.as_str())
            .chain(snapshot.stashes.iter().map(|stash| stash.hash.as_str()))
            .collect();
        assert_eq!(actual, expected);
        assert_eq!(snapshot.graph.commits.len(), expected.len());

        // A later stash can be the only ordinary history root for a helper.
        let adopted = snapshot.stashes[0].index_hash.as_deref().unwrap();
        run_test_git(root, &["switch", "-q", "--detach", adopted]);
        fs::write(root.join("file.txt"), "stash from index\n").unwrap();
        run_test_git(root, &["stash", "push", "-q"]);
        run_test_git(root, &["switch", "-q", "main"]);
        let updated = load_repository(root.to_str().unwrap()).unwrap();
        assert!(updated
            .stashes
            .iter()
            .any(|stash| stash.base_hash == adopted));
        assert!(updated.commits.iter().any(|commit| commit.hash == adopted));
    }

    #[test]
    fn graph_history_handles_an_unborn_repository() {
        let repository = tempfile::tempdir().unwrap();
        let root = repository.path();
        run_test_git(root, &["init", "-q", "-b", "main"]);

        let snapshot = load_repository(root.to_str().unwrap()).unwrap();
        assert!(snapshot.status.head_oid.is_none());
        assert!(snapshot.commits.is_empty());
        assert!(snapshot.graph.commits.is_empty());
        let graph = assert_filtered_matches_snapshot(root, &snapshot, &["unknown".into()]);
        assert!(graph.commits.is_empty());
        assert!(load_repository_graph(root.join("missing").to_str().unwrap(), &[]).is_err());
    }

    #[test]
    fn parses_ordinary_modified_file() {
        let file = parse_changed_file("1 .M N... 100644 100644 100644 1234567 1234567 src/main.rs")
            .unwrap();

        assert_eq!(file.path, "src/main.rs");
        assert_eq!(file.original_path, None);
        assert_eq!(file.index_status, ".");
        assert_eq!(file.worktree_status, "M");
    }

    #[test]
    fn lists_merge_files_against_first_parent() {
        let repository = initialized_repository();
        let root = repository.path();

        std::fs::write(root.join("base.txt"), "base\n").unwrap();
        run_test_git(root, &["add", "base.txt"]);
        run_test_git(root, &["commit", "-q", "-m", "base"]);

        run_test_git(root, &["switch", "-q", "-c", "feature"]);
        std::fs::write(root.join("feature.txt"), "feature\n").unwrap();
        run_test_git(root, &["add", "feature.txt"]);
        run_test_git(root, &["commit", "-q", "-m", "feature"]);

        run_test_git(root, &["switch", "-q", "main"]);
        std::fs::write(root.join("main.txt"), "main\n").unwrap();
        run_test_git(root, &["add", "main.txt"]);
        run_test_git(root, &["commit", "-q", "-m", "main"]);
        run_test_git(root, &["merge", "--no-ff", "-q", "feature", "-m", "merge"]);

        let merge_hash = run_test_git(root, &["rev-parse", "HEAD"]);
        let files = load_commit_files_from_root(root.to_str().unwrap(), merge_hash.trim()).unwrap();

        assert_eq!(
            files
                .into_iter()
                .map(|file| (file.path, file.original_path, file.status))
                .collect::<Vec<_>>(),
            vec![("feature.txt".to_string(), None, "A".to_string())]
        );
    }

    #[test]
    fn parses_staged_added_file_with_spaces() {
        let file =
            parse_changed_file("1 A. N... 000000 100644 100644 0000000 89abcde docs/new file.md")
                .unwrap();

        assert_eq!(file.path, "docs/new file.md");
        assert_eq!(file.index_status, "A");
        assert_eq!(file.worktree_status, ".");
    }

    #[test]
    fn loads_staged_and_unstaged_file_sides_separately() {
        let repository = initialized_repository();
        let root = repository.path();

        std::fs::write(root.join("split.txt"), "base\n").unwrap();
        run_test_git(root, &["add", "split.txt"]);
        run_test_git(root, &["commit", "-q", "-m", "base"]);

        std::fs::write(root.join("split.txt"), "staged\n").unwrap();
        run_test_git(root, &["add", "split.txt"]);
        std::fs::write(root.join("split.txt"), "staged\nunstaged\n").unwrap();

        let head_hash = run_test_git(root, &["rev-parse", "HEAD"]);
        let file = CommitFile {
            path: "split.txt".to_string(),
            original_path: None,
            status: "MM".to_string(),
        };

        let staged = load_working_tree_file_diff(
            root.to_str().unwrap(),
            Some(head_hash.trim()),
            &file,
            true,
        )
        .unwrap();
        assert_eq!(staged.original_content, "base\n");
        assert_eq!(staged.modified_content, "staged\n");

        let unstaged = load_working_tree_file_diff(
            root.to_str().unwrap(),
            Some(head_hash.trim()),
            &file,
            false,
        )
        .unwrap();
        assert_eq!(unstaged.original_content, "staged\n");
        assert_eq!(unstaged.modified_content, "staged\nunstaged\n");
    }

    #[test]
    fn parses_renamed_file_with_original_path() {
        let status = parse_status(
            "# branch.oid (initial)\x002 R. N... 100644 100644 100644 1234567 89abcde R100 src/new name.rs\0src/old name.rs\0",
        )
        .unwrap();
        let file = &status.changed_files[0];

        assert_eq!(file.path, "src/new name.rs");
        assert_eq!(file.original_path, Some("src/old name.rs".to_string()));
        assert_eq!(file.index_status, "R");
        assert_eq!(file.worktree_status, ".");
    }

    #[test]
    fn parses_unmerged_conflict_file() {
        let file = parse_changed_file(
            "u UU N... 100644 100644 100644 100644 1111111 2222222 3333333 src/conflict.txt",
        )
        .unwrap();

        assert_eq!(file.path, "src/conflict.txt");
        assert_eq!(file.original_path, None);
        assert_eq!(file.index_status, "U");
        assert_eq!(file.worktree_status, "U");
    }

    #[test]
    fn parses_untracked_file() {
        let untracked = parse_changed_file("? untracked file.txt").unwrap();

        assert_eq!(untracked.path, "untracked file.txt");
        assert_eq!(untracked.index_status, "?");
        assert_eq!(untracked.worktree_status, "?");
    }

    #[test]
    fn status_keeps_literal_tabs_and_quotes_and_rejects_truncated_records() {
        let path = "src/\"quoted\" and\ttab.rs";
        let file = parse_changed_file(&format!(
            "1 .M N... 100644 100644 100644 1234567 1234567 {path}"
        ))
        .unwrap();
        assert_eq!(file.path, path);
        assert!(parse_status(
            "# branch.oid (initial)\x002 R. N... 100644 100644 100644 1234567 89abcde R100 new\0"
        )
        .is_err());
        assert!(parse_status("# branch.oid (initial)\x001 M. incomplete\0").is_err());
        assert!(parse_status("").is_err());
    }

    #[test]
    fn parses_local_branch_ref() {
        let parsed =
            parse_commit_ref("refs/heads/main\trefs/remotes/origin/main\tabc123\t").unwrap();

        assert_eq!(parsed.name, "refs/heads/main");
        assert_eq!(parsed.short_name, "main");
        assert_eq!(parsed.upstream.as_deref(), Some("refs/remotes/origin/main"));
        assert_eq!(parsed.target, "abc123");
        assert_eq!(parsed.ref_type, CommitRefType::LocalBranch);
    }

    #[test]
    fn parses_remote_branch_ref() {
        let parsed = parse_commit_ref("refs/remotes/origin/main\torigin/main\tabc123\t").unwrap();

        assert_eq!(parsed.short_name, "origin/main");
        assert_eq!(parsed.ref_type, CommitRefType::RemoteBranch);
    }

    #[test]
    fn parses_tag_ref() {
        let parsed = parse_commit_ref("refs/tags/v1.0.0\tv1.0.0\tabc123\t").unwrap();

        assert_eq!(parsed.short_name, "v1.0.0");
        assert_eq!(parsed.target, "abc123");
        assert_eq!(parsed.ref_type, CommitRefType::Tag);
    }

    #[test]
    fn parses_worktree_porcelain_output() {
        let parsed = parse_worktrees(
            "worktree /repo\0HEAD abc123\0branch refs/heads/main\0\0worktree /repo-\nfeature \0HEAD def456\0detached\0\0",
            Path::new("/repo"),
        );

        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].path, "/repo");
        assert_eq!(parsed[0].head_oid.as_deref(), Some("abc123"));
        assert_eq!(parsed[0].branch.as_deref(), Some("main"));
        assert!(parsed[0].current);
        assert_eq!(parsed[1].path, "/repo-\nfeature ");
        assert_eq!(parsed[1].head_oid.as_deref(), Some("def456"));
        assert_eq!(parsed[1].branch, None);
        assert!(!parsed[1].current);
    }

    #[test]
    fn worktree_starts_and_end_of_input_also_flush_records() {
        let parsed = parse_worktrees(
            "worktree /first\0worktree /second \0HEAD abc123",
            Path::new("/first"),
        );
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].path, "/first");
        assert_eq!(parsed[1].path, "/second ");
        assert_eq!(parsed[1].head_oid.as_deref(), Some("abc123"));
    }

    #[test]
    fn parses_peeled_tag_target_when_available() {
        let parsed =
            parse_commit_ref("refs/tags/v1.0.0\tv1.0.0\ttag-object\tcommit-object").unwrap();

        assert_eq!(parsed.target, "commit-object");
        assert_eq!(parsed.object_id.as_deref(), Some("tag-object"));
        assert_eq!(parsed.ref_type, CommitRefType::Tag);
    }

    #[test]
    fn ignores_malformed_refs_and_symbolic_remote_head() {
        assert_eq!(parse_commit_ref("refs/heads/main\tmain").is_none(), true);
        assert!(parse_commit_ref(
            "refs/remotes/origin/HEAD\t\tabc123\t\t\trefs/remotes/origin/main"
        )
        .is_none());
        assert_eq!(
            parse_commit_ref("refs/notes/test\ttest\tabc123\t").is_none(),
            true
        );
    }

    #[test]
    fn parses_stash_subject_with_generated_branch_prefix() {
        assert_eq!(
            parse_stash_subject("WIP on dev: preserve local changes"),
            (
                Some("dev".to_string()),
                "preserve local changes".to_string()
            )
        );
        assert_eq!(
            parse_stash_subject("On main: quick fix"),
            (Some("main".to_string()), "quick fix".to_string())
        );
    }

    #[test]
    fn keeps_custom_stash_subject_without_branch_metadata() {
        assert_eq!(
            parse_stash_subject("release preparation"),
            (None, "release preparation".to_string())
        );
    }

    #[test]
    fn identifies_all_internal_stash_parent_commits() {
        let repository = initialized_repository();
        let root = repository.path();
        fs::write(root.join("tracked.txt"), "base\n").unwrap();
        run_test_git(root, &["add", "tracked.txt"]);
        run_test_git(root, &["commit", "-qm", "base"]);
        fs::write(root.join("tracked.txt"), "saved\n").unwrap();
        fs::write(root.join("new.txt"), "untracked\n").unwrap();
        run_test_git(root, &["stash", "push", "-qu"]);
        let (stashes, helpers) = load_stashes(root.to_str().unwrap(), false).unwrap();
        assert_eq!(stashes.len(), 1);
        let layout =
            super::super::stash::decode_stash(root.to_str().unwrap(), &stashes[0].hash).unwrap();
        assert_eq!(stashes[0].base_hash, layout.original_head_oid);
        assert!(helpers.contains(&layout.index_oid));
        assert!(helpers.contains(layout.untracked_oid.as_ref().unwrap()));
        assert!(!helpers.contains(&layout.original_head_oid));
    }

    #[test]
    fn reachable_commits_keep_only_selected_history() {
        let commits = vec![
            commit("feature-tip", &["feature-base"], 0),
            commit("other-tip", &["root"], 0),
            commit("feature-base", &["root"], 0),
            commit("root", &[], 0),
        ];

        let selected = reachable_commits(&commits, &["feature-tip".to_string()]);

        assert_eq!(
            selected
                .into_iter()
                .map(|commit| commit.hash)
                .collect::<Vec<_>>(),
            vec!["feature-tip", "feature-base", "root"]
        );
    }

    #[test]
    fn commit_views_follow_literal_history_even_with_replacement_refs() {
        let repository = initialized_repository();
        let root = repository.path();
        let path = root.to_str().unwrap();
        fs::write(root.join("tracked.txt"), "base\n").unwrap();
        run_test_git(root, &["add", "tracked.txt"]);
        run_test_git(root, &["commit", "-qm", "base"]);
        fs::write(root.join("tracked.txt"), "original\n").unwrap();
        fs::write(root.join("restored.txt"), "committed\n").unwrap();
        run_test_git(root, &["add", "."]);
        run_test_git(root, &["commit", "-qm", "original"]);
        run_test_git(root, &["replace", "HEAD", "HEAD^"]);

        let snapshot = load_repository(path).unwrap();
        let commit = &snapshot.commits[0];
        assert_eq!(commit.message, "original");
        let files = load_commit_files_from_root(path, &commit.hash).unwrap();
        assert_eq!(
            files
                .iter()
                .map(|file| (file.path.as_str(), file.status.as_str()))
                .collect::<Vec<_>>(),
            [("restored.txt", "A"), ("tracked.txt", "M")]
        );
        let diff =
            load_commit_file_diff(path, &commit.hash, Some(&commit.parents[0]), &files[1]).unwrap();
        assert_eq!(diff.original_content, "base\n");
        assert_eq!(diff.modified_content, "original\n");
        assert!(load_commit_working_tree_files(path, &commit.hash)
            .unwrap()
            .is_empty());

        let (staged, _) =
            crate::git::working_tree::load_working_tree_file_view(path, None, "tracked.txt", true)
                .unwrap();
        assert_eq!(
            staged.original_content,
            run_test_git(root, &["show", "HEAD:tracked.txt"])
        );
        assert_eq!(staged.modified_content, "original\n");

        // A path missing from the index is rechecked using a private index.
        run_test_git(root, &["rm", "--cached", "restored.txt"]);
        assert!(load_commit_working_tree_files(path, &commit.hash)
            .unwrap()
            .is_empty());
        fs::write(root.join("restored.txt"), "changed\n").unwrap();
        let files = load_commit_working_tree_files(path, &commit.hash).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "restored.txt");
        assert_eq!(files[0].status, "M");
        let diff = load_commit_working_tree_file_diff(path, &commit.hash, &files[0]).unwrap();
        assert_eq!(diff.original_content, "committed\n");
        assert_eq!(diff.modified_content, "changed\n");
    }

    #[test]
    fn commit_to_working_tree_comparison_includes_staged_unstaged_and_untracked_files() {
        let repository = initialized_repository();
        let root = repository.path();
        std::fs::write(root.join("tracked.txt"), "base\n").unwrap();
        run_test_git(root, &["add", "tracked.txt"]);
        run_test_git(root, &["commit", "-q", "-m", "base"]);
        let base = run_test_git(root, &["rev-parse", "HEAD"])
            .trim()
            .to_string();
        std::fs::write(root.join("tracked.txt"), "staged\n").unwrap();
        run_test_git(root, &["add", "tracked.txt"]);
        std::fs::write(root.join("tracked.txt"), "working\n").unwrap();
        std::fs::write(root.join("new.txt"), "untracked\n").unwrap();

        let files = load_commit_working_tree_files(root.to_str().unwrap(), &base).unwrap();
        assert!(files
            .iter()
            .any(|file| file.path == "new.txt" && file.status == "A"));
        let tracked = files
            .iter()
            .find(|file| file.path == "tracked.txt")
            .expect("tracked.txt should differ from the selected commit");
        let diff =
            load_commit_working_tree_file_diff(root.to_str().unwrap(), &base, tracked).unwrap();
        assert_eq!(diff.original_content, "base\n");
        assert_eq!(diff.modified_content, "working\n");
        let added = files.iter().find(|file| file.path == "new.txt").unwrap();
        let diff =
            load_commit_working_tree_file_diff(root.to_str().unwrap(), &base, added).unwrap();
        assert_eq!(diff.original_path, None);
        assert_eq!(diff.original_content, "");
        assert_eq!(diff.modified_content, "untracked\n");
    }

    #[test]
    fn commit_to_working_tree_comparison_preserves_paths_and_checks_files_removed_from_index() {
        let repository = initialized_repository();
        let root = repository.path();
        run_test_git(root, &["config", "core.quotePath", "true"]);
        for path in [
            "café file.txt",
            "restored.txt",
            "unchanged.txt",
            "deleted.txt",
            "old café.txt",
            "old copy.txt",
        ] {
            std::fs::write(root.join(path), format!("original {path}\n")).unwrap();
        }
        std::fs::write(root.join(".gitignore"), "ignored.txt\n").unwrap();
        run_test_git(root, &["add", "."]);
        run_test_git(root, &["commit", "-qm", "base"]);
        let base = run_test_git(root, &["rev-parse", "HEAD"]);
        let base = base.trim();
        run_test_git(root, &["rm", "--cached", "restored.txt", "unchanged.txt"]);
        run_test_git(root, &["mv", "old café.txt", "new café.txt"]);
        run_test_git(root, &["mv", "old copy.txt", "new copy.txt"]);
        std::fs::write(root.join("old copy.txt"), "original old copy.txt\n").unwrap();
        std::fs::write(root.join("restored.txt"), "still on disk\n").unwrap();
        std::fs::write(root.join("café file.txt"), "updated\n").unwrap();
        std::fs::write(root.join("new naïve.txt"), "untracked\n").unwrap();
        std::fs::write(root.join("ignored.txt"), "ignored\n").unwrap();
        std::fs::remove_file(root.join("deleted.txt")).unwrap();
        let index = std::fs::read(root.join(".git/index")).unwrap();

        let root_path = root.to_str().unwrap();
        let files = load_commit_working_tree_files(root_path, base).unwrap();
        let changes: BTreeSet<_> = files
            .iter()
            .map(|file| {
                (
                    file.path.as_str(),
                    file.status.as_str(),
                    file.original_path.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            changes,
            BTreeSet::from([
                ("café file.txt", "M", None),
                ("deleted.txt", "D", None),
                ("new café.txt", "R100", Some("old café.txt")),
                ("new copy.txt", "A", None),
                ("new naïve.txt", "A", None),
                ("restored.txt", "M", None),
            ])
        );
        for (path, original, modified) in [
            ("café file.txt", "original café file.txt\n", "updated\n"),
            (
                "new café.txt",
                "original old café.txt\n",
                "original old café.txt\n",
            ),
            ("restored.txt", "original restored.txt\n", "still on disk\n"),
        ] {
            let file = files.iter().find(|file| file.path == path).unwrap();
            let diff = load_commit_working_tree_file_diff(root_path, base, file).unwrap();
            assert_eq!(diff.original_content, original);
            assert_eq!(diff.modified_content, modified);
        }
        assert_eq!(std::fs::read(root.join(".git/index")).unwrap(), index);
    }

    #[test]
    fn commit_to_working_tree_patch_respects_git_line_ending_conversion() {
        let repository = initialized_repository();
        let root = repository.path();
        run_test_git(root, &["config", "core.autocrlf", "true"]);
        fs::write(
            root.join(".gitattributes"),
            ".gitattributes text eol=lf\ncheckout.txt text eol=crlf\nliteral.txt -text\n",
        )
        .unwrap();
        let original = "first context\nsecond context\ncommit line\nfourth context\nlast context\n";
        let edited = original.replace("commit line", "worktree line");
        let edited_crlf = edited.replace('\n', "\r\n");
        let paths = ["checkout.txt", "autocrlf.txt", "literal.txt"];
        for path in paths {
            fs::write(root.join(path), original).unwrap();
        }
        run_test_git(root, &["add", "."]);
        run_test_git(root, &["commit", "-qm", "base"]);
        let base = run_test_git(root, &["rev-parse", "HEAD"]);
        let base = base.trim();
        for path in paths {
            fs::write(root.join(path), &edited_crlf).unwrap();
        }

        let root_path = root.to_str().unwrap();
        let files = load_commit_working_tree_files(root_path, base).unwrap();
        for path in paths {
            let file = files.iter().find(|file| file.path == path).unwrap();
            let diff = load_commit_working_tree_file_diff(root_path, base, file).unwrap();
            let patch = diff.patch.unwrap();
            let native = run_test_git(root, &["diff", "--no-color", base, "--", path]);
            let (_, hunks) = patch.split_once("\n@@ ").unwrap();
            let (_, native_hunks) = native.split_once("\n@@ ").unwrap();
            assert_eq!(hunks, native_hunks, "{path}");
            assert_eq!(diff.original_content, original);
            if path == "literal.txt" {
                assert_eq!(diff.modified_content, edited_crlf);
            } else {
                assert_eq!(diff.modified_content, edited);
                assert_eq!(
                    hunks.lines().skip(1).collect::<Vec<_>>(),
                    [
                        " first context",
                        " second context",
                        "-commit line",
                        "+worktree line",
                        " fourth context",
                        " last context",
                    ]
                );
            }
        }
    }
}
