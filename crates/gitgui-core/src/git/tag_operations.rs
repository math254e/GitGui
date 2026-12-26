use super::command::{error as invalid, git_command, GitCommand, GitError};
use super::operations::{change_tag_refs, object_id_len, symbolic_head};
use super::stash::{is_oid, read_git};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagFetchConflict {
    pub name: String,
    pub local_object_id: String,
    pub remote_object_id: String,
}
pub struct TagFetchOutcome {
    pub remote: String,
    pub conflicts: Vec<TagFetchConflict>,
}
pub struct PushOutcome {
    pub rejected_upstream: Option<String>,
    pub tag_error: Option<String>,
}
pub struct TagDetails {
    pub annotated: bool,
    pub message: Option<String>,
    pub tagger: Option<String>,
    pub timestamp: Option<i64>,
    pub has_signature: bool,
}

fn git(root: &str, args: &[&str]) -> Result<String, GitError> {
    GitCommand::run(args, Some(Path::new(root)))
}

/// One config read and one HEAD read per sync, regardless of the tag count.
struct SyncConfig {
    values: HashMap<String, Vec<String>>,
    branch: Option<String>,
    remote: String,
}
impl SyncConfig {
    fn load(root: &str, pushing: bool) -> Result<Self, GitError> {
        let raw = git(root, &["config", "--null", "--list"])?;
        let mut values: HashMap<String, Vec<String>> = HashMap::new();
        for entry in raw.split('\0').filter(|entry| !entry.is_empty()) {
            let (key, value) = entry.split_once('\n').unwrap_or((entry, "true"));
            if key.starts_with("remote.") || key.starts_with("branch.") || key.starts_with("push.")
            {
                values
                    .entry(key.to_owned())
                    .or_default()
                    .push(value.to_owned());
            }
        }
        let branch = symbolic_head(Path::new(root))?
            .as_deref()
            .and_then(|reference| reference.strip_prefix("refs/heads/"))
            .map(str::to_owned);
        let mut config = Self {
            values,
            branch,
            remote: String::new(),
        };
        let names = config
            .values
            .keys()
            .filter_map(|key| key.strip_prefix("remote.")?.strip_suffix(".url"))
            .collect::<Vec<_>>();
        let fetch_remote = config
            .branch
            .as_ref()
            .and_then(|branch| config.get(&format!("branch.{branch}.remote")));
        let selected = if pushing {
            config
                .branch
                .as_ref()
                .and_then(|branch| config.get(&format!("branch.{branch}.pushremote")))
                .or_else(|| config.get("remote.pushdefault"))
                .or(fetch_remote)
        } else {
            fetch_remote
        };
        let remote = selected
            .or_else(|| names.contains(&"origin").then_some("origin"))
            .or_else(|| (names.len() == 1).then(|| names[0]))
            .ok_or_else(|| {
                invalid(
                    "Add a remote or choose a default remote for this repository before syncing",
                )
            })?;
        if !names.contains(&remote) {
            return Err(invalid("The configured remote is not a named Git remote"));
        }
        config.remote = remote.to_owned();
        Ok(config)
    }
    fn all(&self, key: &str) -> &[String] {
        self.values.get(key).map(Vec::as_slice).unwrap_or_default()
    }
    fn get(&self, key: &str) -> Option<&str> {
        self.all(key).last().map(String::as_str)
    }
    fn specs(&self, kind: &str) -> &[String] {
        self.all(&format!("remote.{}.{kind}", self.remote))
    }
    fn push_specs(&self) -> Result<(Vec<String>, bool), GitError> {
        let Some(branch) = &self.branch else {
            return Ok((vec![], false));
        };
        let configured = self.specs("push");
        if !configured.is_empty() {
            return Ok((configured.to_vec(), false));
        }
        let mode = self.get("push.default").unwrap_or("simple");
        let source = format!("refs/heads/{branch}");
        let upstreams = self.all(&format!("branch.{branch}.merge"));
        let triangular = self
            .get(&format!("branch.{branch}.remote"))
            .is_some_and(|remote| remote != self.remote);
        if !triangular && matches!(mode, "simple" | "upstream" | "tracking") && upstreams.len() > 1
        {
            return Err(invalid("The current branch has multiple upstream branches"));
        }
        let upstream = upstreams.first().map(String::as_str);
        // A first Push publishes this branch and establishes tracking. Respect
        // an explicit opt-out, custom push mappings and triangular workflows.
        let auto =
            self.get("push.autosetupremote")
                .map_or(mode == "simple" && !triangular, |value| {
                    matches!(
                        value.to_ascii_lowercase().as_str(),
                        "true" | "yes" | "on" | "1"
                    )
                });
        let dest = match mode {
            "matching" => return Ok((vec![":".to_owned()], false)),
            "nothing" => return Ok((vec![], false)),
            "current" => source.as_str(),
            "upstream" | "tracking" if !triangular => upstream
                .or(auto.then_some(source.as_str()))
                .ok_or_else(|| invalid("The current branch has no upstream"))?,
            "simple" if triangular => source.as_str(),
            "simple" if upstream == Some(source.as_str()) || (upstream.is_none() && auto) => {
                source.as_str()
            }
            _ => {
                return Err(invalid(
                    "Configure a matching upstream for the current branch before pushing",
                ))
            }
        };
        Ok((vec![format!("{source}:{dest}")], auto && upstream.is_none()))
    }
}

// Ask Git to expand URL rewrites only after a candidate upstream rejection.
// The URLs may contain credentials, so never return them or Git's diagnostics.
fn same_push_and_fetch_url(root: &str, remote: &str) -> bool {
    let path = Path::new(root);
    let Ok(push) = GitCommand::run_strict(
        &["remote", "get-url", "--push", "--all", "--", remote],
        path,
    ) else {
        return false;
    };
    push.lines().count() == 1
        && !push.trim().is_empty()
        && GitCommand::run_strict(&["remote", "get-url", "--all", "--", remote], path)
            .is_ok_and(|fetch| fetch == push)
}

fn capture(root: &str, args: &[String]) -> Result<(bool, String), GitError> {
    let output = git_command()
        .env("LC_ALL", "C")
        .current_dir(root)
        .args(args)
        .output()
        .map_err(|_| invalid("Could not start Git sync"))?;
    Ok((
        output.status.success(),
        String::from_utf8_lossy(&output.stdout).into_owned(),
    ))
}

fn literal_name(name: &str) -> Result<String, GitError> {
    if name.is_empty()
        || name.starts_with('-')
        || name.len() > 1024
        || name
            .bytes()
            .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return Err(invalid("Invalid tag name"));
    }
    Ok(format!("refs/tags/{name}"))
}

fn reviewed_tag(root: &str, name: &str, expected: &str) -> Result<String, GitError> {
    if !is_oid(expected) {
        return Err(invalid("The reviewed tag must have a full object ID"));
    }
    let reference = literal_name(name)?;
    let actual = git(
        root,
        &[
            "for-each-ref",
            "--format=%(refname)%09%(objectname)",
            &reference,
        ],
    )?;
    if !actual
        .lines()
        .any(|line| line.split_once('\t') == Some((reference.as_str(), expected)))
    {
        return Err(invalid(
            "This tag changed. Close the action and review it again.",
        ));
    }
    Ok(reference)
}

pub fn checkout(root: &str, name: &str, expected: &str) -> Result<(), GitError> {
    reviewed_tag(root, name, expected)?;
    let commit = git(
        root,
        &[
            "--no-replace-objects",
            "rev-parse",
            "--verify",
            &format!("{expected}^{{commit}}"),
        ],
    )?;
    if !is_oid(commit.trim()) {
        return Err(invalid("This tag does not point to a commit"));
    }
    git(
        root,
        &["switch", "--no-overwrite-ignore", "--detach", commit.trim()],
    )
    .map(|_| ())
}

pub fn push_tag(root: &str, name: &str, expected: &str) -> Result<(), GitError> {
    let reference = reviewed_tag(root, name, expected)?;
    let config = SyncConfig::load(root, true)?;
    let args = vec![
        "push".to_owned(),
        "--no-follow-tags".to_owned(),
        "--".to_owned(),
        config.remote,
        format!("{expected}:{reference}"),
    ];
    if capture(root, &args)?.0 {
        Ok(())
    } else {
        Err(invalid("Tag push failed. Check the remote connection and whether the remote already has a different tag."))
    }
}

pub fn push(root: &str) -> Result<PushOutcome, GitError> {
    let config = SyncConfig::load(root, true)?;
    let (specs, set_upstream) = config.push_specs()?;
    let mut args = vec![
        "push".to_owned(),
        "--porcelain".to_owned(),
        "--tags".to_owned(),
    ];
    if set_upstream {
        args.push("--set-upstream".to_owned());
    }
    args.extend(["--".to_owned(), config.remote.clone()]);
    args.extend(specs);
    let (success, output) = capture(root, &args)?;
    if success {
        return Ok(PushOutcome {
            tag_error: None,
            rejected_upstream: None,
        });
    }
    // Porcelain gives a tab-separated status for each ref. Offer Pull only
    // when it would integrate the exact upstream that refused this branch.
    let rejected_upstream = config
        .branch
        .as_ref()
        .filter(|branch| {
            let [destination] = config.all(&format!("branch.{branch}.merge")) else {
                return false;
            };
            let [remote] = config.all(&format!("branch.{branch}.remote")) else {
                return false;
            };
            if remote != &config.remote
                || config.get(&format!("remote.{remote}.pushurl")).is_some()
                || !config.specs("push").is_empty()
            {
                return false;
            }
            let refs = format!("refs/heads/{branch}:{destination}");
            output.lines().any(|line| {
                let mut fields = line.split('\t');
                fields.next() == Some("!")
                    && fields.next() == Some(refs.as_str())
                    && matches!(
                        fields.next(),
                        Some("[rejected] (fetch first)" | "[rejected] (non-fast-forward)")
                    )
            }) && same_push_and_fetch_url(root, remote)
        })
        .cloned();
    let partial = output.lines().any(|line| {
        line.as_bytes().get(1) == Some(&b'\t') && line.starts_with(['*', '+', ' ', '-'])
    });
    let warning = match (rejected_upstream.is_some(), partial) {
        (true, true) => "Some refs were pushed. Pull the upstream changes before pushing this branch again.",
        (true, false) => "Pull the upstream changes before pushing this branch again.",
        (false, true) => "Some refs were pushed, but other refs were rejected. Existing remote tags were not overwritten.",
        (false, false) => return Err(invalid("Push failed. Check the remote connection and whether remote refs reject your changes.")),
    };
    Ok(PushOutcome {
        rejected_upstream,
        tag_error: Some(warning.to_owned()),
    })
}

fn fetch_writes_local_tags(spec: &str) -> bool {
    let Some((_, destination)) = spec.split_once(':') else {
        return false;
    };
    // A wildcard can consume slashes and complete the namespace, even in
    // "refs/*ags/v1". Git also accepts the shorthand "tags/v1".
    ["refs/tags/", "tags/"].iter().any(|namespace| {
        destination.starts_with(namespace)
            || destination
                .split_once('*')
                .is_some_and(|(prefix, _)| namespace.starts_with(prefix))
    })
}

pub fn fetch(root: &str) -> Result<TagFetchOutcome, GitError> {
    let config = SyncConfig::load(root, false)?;
    let mut specs = config.specs("fetch").to_vec();
    specs.retain(|spec| {
        !spec
            .trim_start_matches(['+', '^'])
            .starts_with("refs/tags/")
    });
    if specs.iter().any(|spec| fetch_writes_local_tags(spec)) {
        return Err(invalid(
            "Fetch mappings that write local tags require a remote-tracking branch mapping",
        ));
    }
    if specs.is_empty() {
        specs.push("HEAD".to_owned());
    }
    let mut args = vec![
        "fetch".to_owned(),
        "--porcelain".to_owned(),
        "--prune".to_owned(),
        "--no-prune-tags".to_owned(),
        "--tags".to_owned(),
        "--refmap=".to_owned(),
        "--".to_owned(),
        config.remote.clone(),
    ];
    args.extend(specs);
    let (success, output) = capture(root, &args)?;
    let mut conflicts = Vec::new();
    let mut other_rejection = false;
    for line in output.lines().filter(|line| line.starts_with('!')) {
        let parts = line.split_ascii_whitespace().collect::<Vec<_>>();
        if parts.len() == 4
            && parts[3].starts_with("refs/tags/")
            && is_oid(parts[1])
            && is_oid(parts[2])
            && parts[1] != parts[2]
            && parts[1].bytes().any(|b| b != b'0')
        {
            conflicts.push(TagFetchConflict {
                name: parts[3][10..].to_owned(),
                local_object_id: parts[1].to_owned(),
                remote_object_id: parts[2].to_owned(),
            });
        } else {
            other_rejection = true;
        }
    }
    if !success && (conflicts.is_empty() || other_rejection) {
        return Err(invalid(
            "Fetch failed. Check the remote connection and repository configuration.",
        ));
    }
    Ok(TagFetchOutcome {
        remote: config.remote,
        conflicts,
    })
}

pub fn apply_fetched_tags(root: &str, conflicts: &[TagFetchConflict]) -> Result<(), GitError> {
    if conflicts.is_empty() || conflicts.len() > 16_384 {
        return Err(invalid("Select between 1 and 16384 tags"));
    }
    // update-ref also accepts abbreviated object names. Check the storage
    // format once so a 40-digit SHA-256 prefix cannot pass as a SHA-1 ID.
    let width = object_id_len(root)?;
    let valid_id = |id: &str| id.len() == width && is_oid(id) && id.bytes().any(|b| b != b'0');
    let mut names = HashSet::new();
    let mut references = Vec::new();
    let mut commands = String::new();
    for conflict in conflicts {
        if !valid_id(&conflict.local_object_id)
            || !valid_id(&conflict.remote_object_id)
            || !names.insert(&conflict.name)
        {
            return Err(invalid("Invalid reviewed tag replacement"));
        }
        let reference = literal_name(&conflict.name)?;
        commands.push_str(&format!(
            "update {reference} {} {}\n",
            conflict.remote_object_id, conflict.local_object_id
        ));
        references.push(reference);
    }
    change_tag_refs(root, &references, commands.trim_end(), "replace fetched")
}

pub fn details(root: &str, name: &str, expected: &str) -> Result<TagDetails, GitError> {
    let reference = literal_name(name)?;
    if !is_oid(expected) {
        return Err(invalid("Invalid reviewed tag object ID"));
    }
    let raw = read_git(root, &["for-each-ref", "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(taggername)%00%(taggerdate:unix)%00%(contents)", &reference], 65_536)?;
    let text = String::from_utf8_lossy(&raw);
    let fields = text.splitn(6, '\0').collect::<Vec<_>>();
    if fields.len() != 6 || fields[0] != reference || fields[1] != expected {
        return Err(invalid(
            "This tag changed. Hover it again after refreshing.",
        ));
    }
    let annotated = fields[2] == "tag";
    let contents = fields[5];
    let markers = [
        "-----BEGIN PGP SIGNATURE-----",
        "-----BEGIN PGP MESSAGE-----",
        "-----BEGIN SSH SIGNATURE-----",
        "-----BEGIN SIGNED MESSAGE-----",
    ];
    // Git recognizes signature armor only at the beginning of a line.
    let mut message_len = 0;
    for line in contents.split_inclusive('\n') {
        if markers.iter().any(|marker| line.starts_with(marker)) {
            break;
        }
        message_len += line.len();
    }
    Ok(TagDetails {
        annotated,
        message: annotated.then(|| contents[..message_len].trim().to_owned()),
        tagger: (!fields[3].is_empty()).then(|| fields[3].to_owned()),
        timestamp: fields[4].parse().ok(),
        has_signature: annotated && message_len < contents.len(),
    })
}
