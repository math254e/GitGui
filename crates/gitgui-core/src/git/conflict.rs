//! Review the three unmerged index stages and the actual file being edited.
//! Callers serialize resolutions with the repository's other mutations.
use super::{
    command::{git_command, run_raw, GitCommand, GitError},
    integration::{checkout, git_path},
    stash::{invalid, is_oid, read_git},
    stash_selected::{is_reparse, validate_path},
};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{self, ErrorKind, Read, Write},
    path::Path,
};
use tempfile::TempPath;

const MAX_TEXT: usize = 1024 * 1024;
const MAX_FILE: usize = 16 * MAX_TEXT;
const STALE: &str = "The conflict changed. Reload it and review the current file before resolving.";
const EXTERNAL: &str = "Resolve this conflict in an external editor, then stage the file.";
const NOT_STAGED: &str = "The resolution was saved to the working tree, but Git could not stage it. Review the file and stage it again.";

#[derive(Debug)]
pub struct Review {
    pub revision: String,
    pub base: Option<String>,
    pub ours: Option<String>,
    pub theirs: Option<String>,
    pub worktree: Option<String>,
    pub binary: bool,
    pub has_ours: bool,
    pub has_theirs: bool,
    pub marker_size: usize,
}

struct Stage {
    mode: String,
    oid: String,
}

struct Snapshot {
    revision: String,
    stages: [Option<Stage>; 3],
    file: Option<(Vec<u8>, Metadata)>,
    marker_size: usize,
    binary: bool,
}

// A read handle can still refer to the old file after an editor or another
// index writer has renamed a replacement over the path.
fn check_current(path: &Path, before: &Metadata) -> Result<(), GitError> {
    let now = fs::symlink_metadata(path).map_err(|_| invalid(STALE))?;
    if !now.is_file()
        || is_reparse(&now)
        || now.len() != before.len()
        || now.permissions() != before.permissions()
        || now.modified().ok() != before.modified().ok()
    {
        return Err(invalid(STALE));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if now.dev() != before.dev() || now.ino() != before.ino() || now.nlink() != before.nlink() {
            return Err(invalid(STALE));
        }
    }
    Ok(())
}

fn regular_file(path: &Path, meta: &Metadata) -> Result<Vec<u8>, GitError> {
    if !meta.is_file() || is_reparse(meta) || meta.len() > MAX_FILE as u64 {
        return Err(invalid(EXTERNAL));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options
        .open(path)
        .map_err(|_| invalid("Cannot open the conflicted file."))?;
    let opened = file.metadata().map_err(|_| invalid(STALE))?;
    if !opened.is_file() || is_reparse(&opened) {
        return Err(invalid(STALE));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.dev() != opened.dev() || meta.ino() != opened.ino() || opened.nlink() != 1 {
            return Err(invalid(
                "Resolve linked files externally and stage the result.",
            ));
        }
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid("Cannot read the conflicted file."))?;
    if bytes.len() as u64 != meta.len() {
        return Err(invalid(STALE));
    }
    Ok(bytes)
}

fn worktree_file(root: &Path, path: &str) -> Result<Option<(Vec<u8>, Metadata)>, GitError> {
    validate_path(root, path)?;
    let full = root.join(path);
    match fs::symlink_metadata(&full) {
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err(invalid("Cannot inspect the conflicted file.")),
        Ok(meta) => Ok(Some((regular_file(&full, &meta)?, meta))),
    }
}

struct Attributes {
    marker_size: usize,
    binary: bool,
    custom: bool,
    raw: String,
}

fn attributes(root: &Path, path: &str, cached: bool) -> Result<Attributes, GitError> {
    let mut args = vec!["--literal-pathspecs", "check-attr", "-z"];
    if cached {
        args.push("--cached");
    }
    args.extend([
        "conflict-marker-size",
        "filter",
        "working-tree-encoding",
        "binary",
        "diff",
        "text",
        "eol",
        "ident",
        "--",
        path,
    ]);
    let raw = GitCommand::run_strict(&args, root)?;
    let fields = raw.split_terminator('\0').collect::<Vec<_>>();
    if fields.len() != 24 || fields.iter().step_by(3).any(|name| *name != path) {
        return Err(invalid("Could not check the file's merge attributes."));
    }
    let marker_size = fields[2]
        .parse::<usize>()
        .ok()
        .filter(|n| *n > 0)
        .unwrap_or(7);
    let custom = [fields[5], fields[8]]
        .iter()
        .any(|v| !matches!(*v, "unspecified" | "unset"));
    Ok(Attributes {
        marker_size,
        binary: fields[11] == "set" || fields[14] == "unset",
        custom,
        raw,
    })
}

fn snapshot(root: &str, path: &str) -> Result<Snapshot, GitError> {
    let dir = Path::new(root);
    validate_path(dir, path)?;
    let index = read_git(
        root,
        &[
            "--literal-pathspecs",
            "ls-files",
            "--stage",
            "-z",
            "--",
            path,
        ],
        256 * 1024,
    )
    .map_err(|_| invalid("Cannot read the conflicted index entry."))?;
    let mut stages = [None, None, None];
    for entry in std::str::from_utf8(&index)
        .map_err(|_| invalid(EXTERNAL))?
        .split_terminator('\0')
    {
        let (header, name) = entry.split_once('\t').ok_or_else(|| invalid(STALE))?;
        let fields = header.split(' ').collect::<Vec<_>>();
        let [mode, oid, stage] = fields.as_slice() else {
            return Err(invalid(STALE));
        };
        // A literal pathspec still matches a directory. Only an exact file is editable.
        if name != path || !is_oid(oid) {
            return Err(invalid(STALE));
        }
        let slot = match *stage {
            "1" => 0,
            "2" => 1,
            "3" => 2,
            _ => return Err(invalid(STALE)),
        };
        if !matches!(*mode, "100644" | "100755") || stages[slot].is_some() {
            return Err(invalid(EXTERNAL));
        }
        stages[slot] = Some(Stage {
            mode: mode.to_string(),
            oid: oid.to_string(),
        });
    }
    if stages.iter().all(Option::is_none) {
        return Err(invalid(STALE));
    }
    // Checkout filters can consult the index even when the working tree has
    // different attributes. Neither side may require a custom content filter.
    let live = attributes(dir, path, false)?;
    let cached = attributes(dir, path, true)?;
    let marker_size = live.marker_size;
    let binary = live.binary || cached.binary;
    if live.custom || cached.custom || marker_size > 4096 {
        return Err(invalid(EXTERNAL));
    }
    let mut hash = Sha256::new();
    hash.update(checkout(dir)?);
    hash.update([0]);
    hash.update(&index);
    hash.update(live.raw);
    hash.update(cached.raw);
    let file = worktree_file(dir, path)?;
    if let Some((bytes, meta)) = &file {
        hash.update(format!("file:{:?}\0", meta.permissions()));
        hash.update(bytes);
    }
    Ok(Snapshot {
        revision: format!("{:x}", hash.finalize()),
        stages,
        file,
        marker_size,
        binary,
    })
}

fn blob(root: &str, path: &str, stage: &Stage) -> Result<Vec<u8>, GitError> {
    // Respect Git's line endings and ident expansion for this exact path.
    read_git(
        root,
        &[
            "cat-file",
            "--filters",
            &format!("--path={path}"),
            &stage.oid,
        ],
        MAX_FILE,
    )
    .map_err(|_| {
        invalid("Cannot read the selected side. Files over 16 MiB require external resolution.")
    })
}

fn fits_editor(bytes: &[u8]) -> bool {
    bytes.len() <= MAX_TEXT && !bytes.contains(&0)
}

fn editor_text(bytes: impl AsRef<[u8]> + Into<Vec<u8>>, binary: &mut bool) -> Option<String> {
    if !*binary && fits_editor(bytes.as_ref()) {
        if let Ok(text) = String::from_utf8(bytes.into()) {
            return Some(text);
        }
    }
    *binary = true;
    None
}

fn review_snapshot(root: &str, path: &str, state: &Snapshot) -> Result<Review, GitError> {
    let [base, ours, theirs] = &state.stages;
    let mut binary = state.binary;
    let mut text = |stage: &Option<Stage>| -> Result<Option<String>, GitError> {
        let Some(stage) = stage else { return Ok(None) };
        // Even after a binary side, check every remaining blob's read limit.
        Ok(editor_text(blob(root, path, stage)?, &mut binary))
    };
    let (base, our_text, their_text) = (text(base)?, text(ours)?, text(theirs)?);
    let worktree = state
        .file
        .as_ref()
        .and_then(|(bytes, _)| editor_text(bytes.as_slice(), &mut binary));
    Ok(Review {
        revision: state.revision.clone(),
        base: if binary { None } else { base },
        ours: if binary { None } else { our_text },
        theirs: if binary { None } else { their_text },
        worktree,
        binary,
        has_ours: ours.is_some(),
        has_theirs: theirs.is_some(),
        marker_size: state.marker_size,
    })
}

pub fn review(root: &str, path: &str) -> Result<Review, GitError> {
    review_snapshot(root, path, &snapshot(root, path)?)
}

fn check_markers(text: &str, size: usize) -> Result<(), GitError> {
    // A standalone run of '=' is also a valid Markdown heading underline.
    // Every actual block includes an opening and a closing marker.
    for line in text.strip_prefix('\u{feff}').unwrap_or(text).lines() {
        let bytes = line.as_bytes();
        if bytes.len() >= size
            && matches!(bytes[0], b'<' | b'>' | b'|')
            && bytes[..size].iter().all(|c| *c == bytes[0])
            && line[size..].chars().next().is_none_or(char::is_whitespace)
        {
            return Err(invalid(
                "Remove all conflict markers before staging the resolution.",
            ));
        }
    }
    Ok(())
}

pub(super) fn check_before_staging(root: &Path, path: &str) -> Result<(), GitError> {
    validate_path(root, path)?;
    let full = root.join(path);
    let meta = match fs::symlink_metadata(&full) {
        Ok(meta) if meta.is_file() && !is_reparse(&meta) && meta.len() <= MAX_FILE as u64 => meta,
        Ok(_) => return Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(invalid("Cannot inspect the conflict before staging.")),
    };
    let attrs = attributes(root, path, false)?;
    if !attrs.binary {
        let bytes = regular_file(&full, &meta)?;
        if !bytes.contains(&0) {
            if let Ok(text) = std::str::from_utf8(&bytes) {
                check_markers(text, attrs.marker_size)?;
            }
        }
    }
    Ok(())
}

fn normalize_newlines(text: &str, file: Option<&[u8]>) -> String {
    let Some(bytes) = file else {
        return text.to_owned();
    };
    let mut endings = bytes
        .iter()
        .enumerate()
        .filter_map(|(i, b)| (*b == b'\n').then_some(i > 0 && bytes[i - 1] == b'\r'));
    let Some(crlf) = endings.next() else {
        return text.to_owned();
    };
    // A mixed-ending file has no single style. Preserve the editor's choices.
    if endings.any(|other| other != crlf) {
        return text.to_owned();
    }
    let lf = text.replace("\r\n", "\n");
    if crlf {
        lf.replace('\n', "\r\n")
    } else {
        lf
    }
}

fn open_index(path: &Path) -> Result<File, GitError> {
    let meta = fs::symlink_metadata(path).map_err(|_| invalid(STALE))?;
    if !meta.is_file() || is_reparse(&meta) {
        return Err(invalid(EXTERNAL));
    }
    File::open(path).map_err(|_| invalid(STALE))
}

fn index_digest(path: &Path) -> Result<[u8; 32], GitError> {
    let mut hash = Sha256::new();
    io::copy(&mut open_index(path)?, &mut hash).map_err(|_| invalid(STALE))?;
    Ok(hash.finalize().into())
}

struct PendingIndex {
    lock: TempPath,
    original: [u8; 32],
    metadata: Metadata,
}

/// Git locks the alternate index as index.lock.lock, so the real index.lock
/// stays in place through revalidation and publication. A failed stage still
/// allows saving the reviewed worktree file, but must never retry unlocked.
fn prepare_index(dir: &Path, index: &Path, entry: &[u8]) -> Result<Option<PendingIndex>, GitError> {
    if !index.is_absolute() || !index.ends_with("index") {
        return Err(invalid("Cannot locate the repository index."));
    }
    let path = index.with_extension("lock");
    let Ok(mut file) = File::create_new(&path) else {
        return Ok(None);
    };
    // Only arm cleanup after exclusive creation. Persist disarms it before a
    // later Git writer can acquire a lock that we might otherwise unlink.
    let lock = TempPath::try_from_path(path).map_err(|_| invalid(STALE))?;
    let mut source = open_index(index)?;
    let metadata = source.metadata().map_err(|_| invalid(STALE))?;
    io::copy(&mut source, &mut file).map_err(|_| invalid("Cannot copy the Git index."))?;
    drop(file);
    let original = index_digest(&lock)?;
    let mut command = git_command();
    command.current_dir(dir).env("GIT_INDEX_FILE", &lock).args([
        "update-index",
        "-z",
        "--index-info",
    ]);
    match run_raw(command, Some(entry)) {
        Ok((Ok(output), Ok(()))) if output.status.success() => Ok(Some(PendingIndex {
            lock,
            original,
            metadata,
        })),
        _ => Ok(None),
    }
}

/// Publish only the reviewed entry. Git's lock protects the index, but cannot
/// exclude editors or make the two filesystem changes a single transaction.
pub fn resolve(
    root: &str,
    path: &str,
    revision: &str,
    choice: &str,
    content: Option<&str>,
) -> Result<(), GitError> {
    let state = snapshot(root, path)?;
    if state.revision != revision {
        return Err(invalid(STALE));
    }
    let dir = Path::new(root);
    let full = dir.join(path);
    let [base, ours, theirs] = &state.stages;
    let (mode, oid, result) = match (choice, content) {
        ("edited", Some(text)) => {
            if !fits_editor(text.as_bytes()) || review_snapshot(root, path, &state)?.binary {
                return Err(invalid(
                    "Use UTF-8 text up to 1 MiB or choose a whole file.",
                ));
            }
            check_markers(text, state.marker_size)?;
            let bytes =
                normalize_newlines(text, state.file.as_ref().map(|(bytes, _)| bytes.as_slice()))
                    .into_bytes();
            if bytes.len() > MAX_TEXT {
                return Err(invalid("The edited file exceeds 1 MiB."));
            }
            let oid = GitCommand::run_with_stdin(
                &[
                    "--no-replace-objects",
                    "hash-object",
                    "-w",
                    &format!("--path={path}"),
                    "--stdin",
                ],
                Some(dir),
                &bytes,
            )?;
            // Git can merge an executable-bit change even when file contents
            // conflict. Keep the changed mode from either side on manual edits.
            let stage = match (base, ours, theirs) {
                (Some(base), Some(ours), Some(theirs)) if base.mode == ours.mode => theirs,
                (_, Some(ours), _) => ours,
                (_, None, Some(theirs)) => theirs,
                (Some(base), None, None) => base,
                _ => return Err(invalid(STALE)),
            };
            (stage.mode.as_str(), oid.trim().to_owned(), Some(bytes))
        }
        ("ours" | "theirs", None) => {
            let side = if choice == "ours" { ours } else { theirs };
            let stage = side
                .as_ref()
                .ok_or_else(|| invalid("This side deleted the file. Choose Delete explicitly."))?;
            (
                stage.mode.as_str(),
                stage.oid.clone(),
                Some(blob(root, path, stage)?),
            )
        }
        ("delete", None) if ours.is_none() || theirs.is_none() => {
            let stage = state
                .stages
                .iter()
                .flatten()
                .next()
                .ok_or_else(|| invalid(STALE))?;
            ("0", "0".repeat(stage.oid.len()), None)
        }
        _ => return Err(invalid("Invalid conflict resolution.")),
    };
    if !is_oid(&oid) {
        return Err(invalid("Cannot verify the resolved Git object."));
    }

    // Use a sibling temporary file instead of truncating the original inode.
    // Even a linked destination can't redirect this write to a different file.
    let pending = if let Some(bytes) = result {
        validate_path(dir, path)?;
        let parent = full.parent().ok_or_else(|| invalid(STALE))?;
        fs::create_dir_all(parent).map_err(|_| invalid("Cannot create the parent folder."))?;
        validate_path(dir, path)?;
        let mut temp = tempfile::NamedTempFile::new_in(parent)
            .map_err(|_| invalid("Cannot create a file here."))?;
        temp.write_all(&bytes).map_err(|_| {
            invalid("Could not save the resolution. The original file is unchanged.")
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let perms = state
                .file
                .as_ref()
                .map(|(_, m)| m.permissions().mode() & 0o666)
                .unwrap_or(0o644);
            let mode_bits = if mode == "100755" {
                perms | ((perms & 0o444) >> 2)
            } else {
                perms
            };
            temp.as_file()
                .set_permissions(fs::Permissions::from_mode(mode_bits))
                .map_err(|_| invalid("Could not preserve file permissions."))?;
        }
        Some(temp)
    } else {
        None
    };
    let index = git_path(
        dir,
        &["rev-parse", "--path-format=absolute", "--git-path", "index"],
    )?;
    let entry = format!("{mode} {oid}\t{path}\0");
    let staged = prepare_index(dir, &index, entry.as_bytes())?;
    if snapshot(root, path)?.revision != revision {
        return Err(invalid(STALE));
    }
    if let Some(staged) = &staged {
        // Also detect a writer that bypassed the lock and changed a different
        // path. The conflict revision covers only the reviewed path.
        if index_digest(&index)? != staged.original {
            return Err(invalid(STALE));
        }
    }
    // Re-read bytes and permissions after all Git and index I/O. An external
    // writer can still race the final check and rename/unlink of an existing
    // file, or ignore index.lock between the digest check and publication.
    match (&state.file, worktree_file(dir, path)?) {
        (None, None) => {}
        (Some((bytes, meta)), Some((now, current)))
            if *bytes == now && meta.permissions() == current.permissions() =>
        {
            check_current(&full, &current)?
        }
        _ => return Err(invalid(STALE)),
    }
    if let Some(temp) = pending {
        if state.file.is_some() {
            temp.persist(&full)
        } else {
            temp.persist_noclobber(&full)
        }
        .map_err(|_| {
            invalid("Could not replace the conflicted file. Check permissions and open editors.")
        })?;
    } else if state.file.is_some() {
        fs::remove_file(&full).map_err(|_| invalid("Could not remove the conflicted file."))?;
    }
    let staged = staged.ok_or_else(|| invalid(NOT_STAGED))?;
    check_current(&index, &staged.metadata).map_err(|_| invalid(NOT_STAGED))?;
    staged.lock.persist(index).map_err(|_| invalid(NOT_STAGED))
}
