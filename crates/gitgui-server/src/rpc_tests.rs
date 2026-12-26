use super::*;
use tokio_tungstenite::{
    connect_async, tungstenite::Message as ClientMessage, MaybeTlsStream, WebSocketStream,
};

pub(super) type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

// These are fixture completion bounds, not responsiveness requirements. A real
// selected stash exceeded 30s and stage/refresh exceeded the 10s receive bound
// when the default-concurrency suite ran many Git processes on Windows. Keep
// control/transport waits short; allow real Git integration work up to two minutes.
pub(super) const GIT_FIXTURE_DEADLINE: Duration = Duration::from_secs(120);

#[tokio::test]
async fn commit_checkout_is_scoped_validated_and_preserves_conflicting_changes() {
    let root = repository();
    git(root.path(), &["restore", "file.txt"]);
    let old = git(root.path(), &["rev-parse", "HEAD"]);
    fs::write(root.path().join("file.txt"), "new committed contents\n").unwrap();
    git(root.path(), &["commit", "-am", "new contents"]);
    let tip = git(root.path(), &["rev-parse", "HEAD"]);
    let state = state(root.path());
    assert!(state.info.capabilities.iter().any(|item| item == gitgui_protocol::METHOD_GIT_COMMIT_CHECKOUT));
    let id = state.repositories.read().await[0].summary.id.clone();
    let method = gitgui_protocol::METHOD_GIT_COMMIT_CHECKOUT;
    let (mut reader, _, reader_server) =
        socket(state.clone(), vec![SCOPE_REPOSITORY_READ.into()]).await;
    send(
        &mut reader,
        "denied",
        method,
        json!({"repositoryId": id, "commitHash": old}),
    )
    .await;
    expect_rpc_error(&mut reader, error_codes::FORBIDDEN).await;
    close_socket(reader, reader_server).await;
    let (mut client, _, server) = socket(state, vec![SCOPE_REPOSITORY_OPERATE.into()]).await;
    send(&mut client, "invalid", method, json!({"repositoryId": id, "commitHash": "HEAD~1"})).await;
    expect_rpc_error(&mut client, error_codes::INVALID_PARAMS).await;
    assert_eq!(git(root.path(), &["rev-parse", "HEAD"]), tip);
    fs::write(root.path().join("file.txt"), "uncommitted contents\n").unwrap();
    send(&mut client, "dirty", method, json!({"repositoryId": id, "commitHash": old})).await;
    assert_eq!(receive(&mut client).await["ok"], false);
    assert_eq!(git(root.path(), &["rev-parse", "HEAD"]), tip);
    assert_eq!(fs::read_to_string(root.path().join("file.txt")).unwrap(), "uncommitted contents\n");
    git(root.path(), &["restore", "file.txt"]);
    send(&mut client, "checkout", method, json!({"repositoryId": id, "commitHash": old})).await;
    let result = receive(&mut client).await;
    assert_eq!(result["ok"], true, "{result}");
    assert!(result["result"]["snapshot"]["status"]["currentBranch"].is_null());
    assert_eq!(git(root.path(), &["rev-parse", "HEAD"]), old);
    assert_eq!(git(root.path(), &["rev-parse", "refs/heads/main"]), tip);
    close_socket(client, server).await;
}

#[tokio::test]
async fn integration_rebase_replays_a_clean_branch_over_the_websocket() {
    let root = repository();
    git(root.path(), &["restore", "file.txt"]);
    git(root.path(), &["switch", "-c", "feature"]);
    fs::write(root.path().join("feature.txt"), "feature\n").unwrap();
    git(root.path(), &["add", "feature.txt"]);
    git(root.path(), &["commit", "-m", "feature"]);
    git(root.path(), &["switch", "main"]);
    fs::write(root.path().join("main.txt"), "main\n").unwrap();
    git(root.path(), &["add", "main.txt"]);
    git(root.path(), &["commit", "-m", "main"]);
    let main_tip = git(root.path(), &["rev-parse", "HEAD"]);
    git(root.path(), &["switch", "feature"]);
    let state = state(root.path());
    assert!(state
        .info
        .capabilities
        .iter()
        .any(|item| item == gitgui_protocol::CAPABILITY_GIT_INTEGRATION_COMMIT_TARGET));
    let id = state.repositories.read().await[0].summary.id.clone();
    let (mut client, _, server) = socket(
        state,
        vec![
            SCOPE_REPOSITORY_READ.into(),
            SCOPE_REPOSITORY_OPERATE.into(),
        ],
    )
    .await;
    send(
        &mut client,
        "review",
        gitgui_protocol::METHOD_GIT_INTEGRATION_REVIEW,
        json!({"repositoryId": id, "targetRef": main_tip}),
    )
    .await;
    let reviewed = receive(&mut client).await;
    assert_eq!(reviewed["ok"], true, "{reviewed}");
    send(
        &mut client,
        "start",
        gitgui_protocol::METHOD_GIT_INTEGRATION_START,
        json!({"repositoryId": id, "review": reviewed["result"], "action": "rebase"}),
    )
    .await;
    let result = receive(&mut client).await;
    assert_eq!(result["ok"], true, "{result}");
    assert!(result["result"]["failure"].is_null(), "{result}");
    assert!(result["result"]["state"].is_null(), "{result}");
    assert_eq!(git(root.path(), &["rev-parse", "HEAD^"]), main_tip);
    close_socket(client, server).await;
}

#[tokio::test]
async fn integration_review_and_mutations_enforce_scopes() {
    let root = repository();
    git(root.path(), &["restore", "file.txt"]);
    git(root.path(), &["branch", "feature"]);
    let state = state(root.path());
    let id = state.repositories.read().await[0].summary.id.clone();
    let (mut reader, _, reader_server) =
        socket(state.clone(), vec![SCOPE_REPOSITORY_READ.into()]).await;
    send(
        &mut reader,
        "review",
        gitgui_protocol::METHOD_GIT_INTEGRATION_REVIEW,
        json!({"repositoryId": id, "targetRef": "refs/heads/feature"}),
    )
    .await;
    let reviewed = receive(&mut reader).await;
    assert_eq!(reviewed["ok"], true, "{reviewed}");
    let review = reviewed["result"].clone();
    let params = json!({"repositoryId": id, "review": review, "action": "merge"});
    send(
        &mut reader,
        "denied",
        gitgui_protocol::METHOD_GIT_INTEGRATION_START,
        params.clone(),
    )
    .await;
    expect_rpc_error(&mut reader, error_codes::FORBIDDEN).await;
    close_socket(reader, reader_server).await;

    let (mut operator, _, server) = socket(state, vec![SCOPE_REPOSITORY_OPERATE.into()]).await;
    send(
        &mut operator,
        "start",
        gitgui_protocol::METHOD_GIT_INTEGRATION_START,
        params,
    )
    .await;
    let result = receive(&mut operator).await;
    assert_eq!(result["ok"], true, "{result}");
    assert!(result["result"]["failure"].is_null());
    assert!(result["result"]["state"].is_null());
    close_socket(operator, server).await;
}

#[tokio::test]
async fn removed_nested_checkout_cannot_read_or_mutate_its_parent() {
    let parent = repository();
    let path = parent.path();
    git(path, &["stash", "push", "-m", "parent stash"]);
    let stash_oid = git(path, &["rev-parse", "refs/stash"]);
    fs::write(path.join("file.txt"), "staged in parent\n").unwrap();
    git(path, &["add", "file.txt"]);
    let head = git(path, &["rev-parse", "HEAD"]);
    git(path, &["tag", "parent-tag"]);
    let linked_parent = tempfile::tempdir().unwrap();
    let linked = linked_parent.path().join("parent worktree");
    git(
        path,
        &["worktree", "add", "-b", "linked", linked.to_str().unwrap()],
    );
    let child = path.join("nested checkout");
    git(path, &["clone", ".", child.to_str().unwrap()]);
    let state = state(&child);
    let id = state.repositories.read().await[0].summary.id.clone();
    let lock = state.git_mutation_lock(&id).await;
    let (mut client, _, server) = socket(
        state,
        vec![
            SCOPE_REPOSITORY_READ.into(),
            SCOPE_REPOSITORY_OPERATE.into(),
        ],
    )
    .await;

    // Both checkouts have this commit. Even a cache hit must verify the root.
    let diff = json!({"repositoryId":id, "commitHash":head, "filePath":"file.txt"});
    let warmed = action_response(
        &mut client,
        "warm",
        METHOD_GIT_COMMIT_FILE_DIFF,
        diff.clone(),
    )
    .await;
    assert_eq!(warmed["ok"], true, "{warmed}");

    // Lose the nested checkout after the commit is already waiting for its lock.
    let guard = lock.lock().await;
    send(
        &mut client,
        "commit",
        METHOD_GIT_COMMIT,
        json!({"repositoryId":id, "summary":"must not commit the parent"}),
    )
    .await;
    tokio::time::timeout(Duration::from_secs(3), async {
        while Arc::strong_count(&lock) < 3 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("commit did not reach the repository lock");
    fs::rename(child.join(".git"), path.join(".git/retired-child")).unwrap();
    let resolved = git(&child, &["rev-parse", "--show-toplevel"]);
    assert_eq!(
        fs::canonicalize(resolved).unwrap(),
        path.canonicalize().unwrap()
    );
    drop(guard);
    expect_rpc_error(&mut client, error_codes::GIT_OPERATION_FAILED).await;
    assert_eq!(git(path, &["rev-parse", "HEAD"]), head);

    let repository = json!({"repositoryId":id});
    for (method, params) in [
        (METHOD_REPOSITORIES_GET_SNAPSHOT, repository.clone()),
        (
            METHOD_REPOSITORIES_GET_GRAPH,
            json!({"repositoryId": id, "targetCommits": [head]}),
        ),
        (METHOD_GIT_STATUS, repository.clone()),
    ] {
        send(&mut client, method, method, params).await;
        expect_rpc_error(&mut client, error_codes::REPOSITORY_NOT_FOUND).await;
    }
    send(
        &mut client,
        "refresh",
        METHOD_REPOSITORIES_REFRESH,
        json!({"repositoryIds":[id]}),
    )
    .await;
    let refreshed = receive(&mut client).await;
    let item = &refreshed["result"]["repositories"][0];
    assert_eq!(item["repositoryId"], id);
    assert_eq!(item["error"]["code"], error_codes::REPOSITORY_NOT_FOUND);
    assert!(item.get("snapshot").is_none());

    let commit = json!({"repositoryId":id, "commitHash":head});
    let target = json!({"selector":"stash@{0}", "expectedOid":stash_oid});
    for (method, params) in [
        (METHOD_GIT_UNSTAGE, repository.clone()),
        (METHOD_GIT_AMEND_INFO, repository.clone()),
        (
            gitgui_protocol::METHOD_GIT_INTEGRATION_INSPECT,
            repository.clone(),
        ),
        (METHOD_GIT_COMMIT_FILES, commit.clone()),
        (
            gitgui_protocol::METHOD_GIT_COMMIT_WORKING_TREE_FILES,
            commit,
        ),
        (METHOD_GIT_COMMIT_FILE_DIFF, diff.clone()),
        (
            gitgui_protocol::METHOD_GIT_COMMIT_WORKING_TREE_FILE_DIFF,
            diff,
        ),
        (
            METHOD_GIT_WORKING_TREE_FILE_DIFF,
            json!({"repositoryId":id,"filePath":"file.txt"}),
        ),
        (
            METHOD_GIT_WORKING_TREE_FILE_DIFF,
            json!({"repositoryId":id,"filePath":"file.txt","prepareHunks":true}),
        ),
        (
            METHOD_GIT_PREFETCH_COMMIT_FILES,
            json!({"repositoryId":id,"commitHashes":[head]}),
        ),
        (
            METHOD_GIT_TAG_DETAILS,
            json!({"repositoryId":id,"name":"parent-tag","expectedObjectId":head}),
        ),
        (
            METHOD_GIT_STASH_FILES,
            json!({"repositoryId":id,"target":target}),
        ),
        (
            METHOD_GIT_STASH_FILE_DIFF,
            json!({"repositoryId":id,"target":target,"filePath":"file.txt"}),
        ),
    ] {
        send(&mut client, method, method, params).await;
        expect_rpc_error(&mut client, error_codes::GIT_OPERATION_FAILED).await;
    }
    send(
        &mut client,
        "hint",
        METHOD_GIT_PREFETCH_COMMIT_DIFFS,
        json!({"repositoryId":id,"targets":[{"commitHash":head,"filePath":"file.txt"}]}),
    )
    .await;
    assert_eq!(receive(&mut client).await["result"]["count"], 0);
    for save in [false, true] {
        let removal = action_response(
            &mut client,
            "remove",
            METHOD_GIT_WORKTREE_REMOVE,
            json!({"repositoryId":id, "worktreePath":linked, "expectedHead":head,
                "expectedBranch":"linked", "stashBefore":save}),
        )
        .await;
        assert_eq!(
            removal["error"]["code"],
            error_codes::GIT_OPERATION_FAILED,
            "{removal}"
        );
        assert!(linked.exists());
    }
    let stash = action_response(&mut client, "stash", METHOD_GIT_STASH_PUSH, repository).await;
    assert_eq!(
        stash["error"]["code"],
        error_codes::GIT_OPERATION_FAILED,
        "{stash}"
    );
    assert_eq!(git(path, &["rev-parse", "refs/stash"]), stash_oid);
    assert_eq!(git(path, &["diff", "--cached", "--name-only"]), "file.txt");
    close_socket(client, server).await;
}

#[tokio::test]
async fn stash_listing_failure_reports_error_and_preserves_applied_mutation() {
    let root = repository();
    git(root.path(), &["stash", "push", "-m", "saved"]);
    fs::write(root.path().join("file.txt"), "new working tree\n").unwrap();
    let reflog = root.path().join(".git/logs/refs/stash");
    let original = fs::read(&reflog).unwrap();
    assert!(original.ends_with(b"\n"));
    // A real Git reflog over the stash metadata bound must fail as a whole,
    // rather than masquerade as an empty stash list in a successful snapshot.
    let mut oversized = original[..original.len() - 1].to_vec();
    oversized.extend(std::iter::repeat(b'x').take(33 * 1024 * 1024));
    oversized.push(b'\n');
    fs::write(&reflog, oversized).unwrap();
    assert!(gitgui_core::git::repository::load_repository(root.path().to_str().unwrap()).is_err());
    assert!(gitgui_core::git::repository::load_repository_graph(
        root.path().to_str().unwrap(),
        &[]
    )
    .is_err());

    let state = state(root.path());
    let id = state.repositories.read().await[0].summary.id.clone();
    let (mut client, _, server) = socket(
        state,
        vec![
            SCOPE_REPOSITORY_READ.into(),
            SCOPE_REPOSITORY_OPERATE.into(),
        ],
    )
    .await;
    let repository = json!({"repositoryId": id});
    send(
        &mut client,
        "snapshot",
        METHOD_REPOSITORIES_GET_SNAPSHOT,
        repository.clone(),
    )
    .await;
    expect_rpc_error(&mut client, error_codes::GIT_OPERATION_FAILED).await;

    send(
        &mut client,
        "branches",
        METHOD_GIT_BRANCH_LIST,
        repository.clone(),
    )
    .await;
    let listed = receive(&mut client).await;
    assert_eq!(listed["ok"], false, "{listed}");
    assert_eq!(listed["error"]["code"], error_codes::GIT_OPERATION_FAILED);
    assert!(listed["error"]["details"]
        .get("mutationSucceeded")
        .is_none());

    // Status remains independently available, and an operation which succeeds
    // before its snapshot fails is explicitly marked as applied.
    send(&mut client, "status", METHOD_GIT_STATUS, repository.clone()).await;
    assert_eq!(receive(&mut client).await["ok"], true);
    send(
        &mut client,
        "stage",
        METHOD_GIT_STAGE,
        json!({"repositoryId": id, "paths": ["file.txt"]}),
    )
    .await;
    let staged = receive(&mut client).await;
    assert_eq!(staged["ok"], false, "{staged}");
    assert_eq!(staged["error"]["details"]["mutationSucceeded"], true);
    assert_eq!(
        git(root.path(), &["diff", "--cached", "--name-only"]),
        "file.txt"
    );

    fs::write(&reflog, original).unwrap();
    send(
        &mut client,
        "recovered",
        METHOD_REPOSITORIES_GET_SNAPSHOT,
        repository,
    )
    .await;
    let recovered = receive(&mut client).await;
    assert_eq!(recovered["ok"], true, "{recovered}");
    assert_eq!(
        recovered["result"]["snapshot"]["stashes"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    close_socket(client, server).await;
}

#[tokio::test]
async fn tag_creation_requires_operate_scope_and_returns_the_reviewed_tag_snapshot() {
    let root = repository();
    let target = git(root.path(), &["rev-parse", "HEAD"]);
    let state = state(root.path());
    let id = state.repositories.read().await[0].summary.id.clone();
    let params = json!({"repositoryId": id, "name": "releases/v1.0.0", "target": target});
    assert!(state
        .info
        .capabilities
        .iter()
        .any(|value| value == CAPABILITY_GIT_TAG_CREATE));
    let (mut reader, _, reader_server) =
        socket(state.clone(), vec![SCOPE_REPOSITORY_READ.into()]).await;
    send(&mut reader, "denied", METHOD_GIT_TAG_CREATE, params.clone()).await;
    expect_rpc_error(&mut reader, error_codes::FORBIDDEN).await;
    assert!(git(root.path(), &["tag", "--list"]).is_empty());
    close_socket(reader, reader_server).await;

    let (mut client, _, server) = socket(state, vec![SCOPE_REPOSITORY_OPERATE.into()]).await;
    for target in ["HEAD", &target[..8], "--all"] {
        send(
            &mut client,
            "invalid",
            METHOD_GIT_TAG_CREATE,
            json!({"repositoryId": id, "name": "bad", "target": target}),
        )
        .await;
        expect_rpc_error(&mut client, error_codes::INVALID_PARAMS).await;
    }
    send(&mut client, "create", METHOD_GIT_TAG_CREATE, params.clone()).await;
    let response = receive(&mut client).await;
    assert_eq!(response["ok"], true, "{response}");
    let reference = response["result"]["snapshot"]["refs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["name"] == "refs/tags/releases/v1.0.0")
        .unwrap();
    assert_eq!(reference["target"], target);
    assert_eq!(reference["objectId"], target);
    assert_eq!(reference["refType"], "tag");
    send(&mut client, "duplicate", METHOD_GIT_TAG_CREATE, params).await;
    assert_eq!(receive(&mut client).await["ok"], false);
    assert_eq!(
        git(root.path(), &["rev-parse", "refs/tags/releases/v1.0.0"]),
        target
    );
    close_socket(client, server).await;
}

#[tokio::test]
async fn tag_deletion_is_scoped_and_compares_the_unpeeled_reviewed_object() {
    let root = repository();
    let head = git(root.path(), &["rev-parse", "HEAD"]);
    git(root.path(), &["config", "tag.gpgSign", "false"]);
    git(
        root.path(),
        &["tag", "-a", "reviewed", "-m", "first", &head],
    );
    git(root.path(), &["branch", "reviewed"]);
    let reviewed = git(root.path(), &["rev-parse", "refs/tags/reviewed"]);
    let state = state(root.path());
    let id = state.repositories.read().await[0].summary.id.clone();
    assert!(state
        .info
        .capabilities
        .iter()
        .any(|value| value == CAPABILITY_GIT_TAG_DELETE));
    let params = json!({"repositoryId": id, "name": "reviewed", "expectedObjectId": reviewed});
    let (mut reader, _, reader_server) =
        socket(state.clone(), vec![SCOPE_REPOSITORY_READ.into()]).await;
    send(
        &mut reader,
        "snapshot",
        METHOD_REPOSITORIES_GET_SNAPSHOT,
        json!({"repositoryId": id}),
    )
    .await;
    let response = receive(&mut reader).await;
    let reference = response["result"]["snapshot"]["refs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["name"] == "refs/tags/reviewed")
        .unwrap();
    assert_eq!(reference["target"], head);
    assert_eq!(reference["objectId"], reviewed);
    send(&mut reader, "denied", METHOD_GIT_TAG_DELETE, params.clone()).await;
    expect_rpc_error(&mut reader, error_codes::FORBIDDEN).await;
    close_socket(reader, reader_server).await;
    let (mut client, _, server) = socket(state, vec![SCOPE_REPOSITORY_OPERATE.into()]).await;
    send(
        &mut client,
        "invalid",
        METHOD_GIT_TAG_DELETE,
        json!({"repositoryId": id, "name": "reviewed", "expectedObjectId": "HEAD"}),
    )
    .await;
    expect_rpc_error(&mut client, error_codes::INVALID_PARAMS).await;
    git(
        root.path(),
        &["tag", "-f", "-a", "reviewed", "-m", "replacement", &head],
    );
    let replacement = git(root.path(), &["rev-parse", "refs/tags/reviewed"]);
    send(&mut client, "stale", METHOD_GIT_TAG_DELETE, params).await;
    assert_eq!(receive(&mut client).await["ok"], false);
    assert_eq!(
        git(root.path(), &["rev-parse", "refs/tags/reviewed"]),
        replacement
    );
    send(
        &mut client,
        "delete",
        METHOD_GIT_TAG_DELETE,
        json!({"repositoryId": id, "name": "reviewed", "expectedObjectId": replacement}),
    )
    .await;
    let response = receive(&mut client).await;
    assert_eq!(response["ok"], true, "{response}");
    assert!(!response["result"]["snapshot"]["refs"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["name"] == "refs/tags/reviewed"));
    assert_eq!(
        git(root.path(), &["rev-parse", "refs/heads/reviewed"]),
        head
    );
    close_socket(client, server).await;
}

#[tokio::test]
async fn tag_checkout_and_details_use_explicit_scopes_and_reviewed_objects() {
    let root = repository();
    git(
        root.path(),
        &[
            "-c",
            "tag.gpgSign=false",
            "tag",
            "-a",
            "release",
            "-m",
            "Release annotation",
        ],
    );
    let object = git(root.path(), &["rev-parse", "refs/tags/release"]);
    let state = state(root.path());
    let id = state.repositories.read().await[0].summary.id.clone();
    let params = json!({"repositoryId": id, "name": "release", "expectedObjectId": object});
    let (mut reader, _, reader_server) =
        socket(state.clone(), vec![SCOPE_REPOSITORY_READ.into()]).await;
    for method in [
        METHOD_GIT_TAG_CHECKOUT,
        METHOD_GIT_TAG_PUSH,
        METHOD_GIT_TAG_APPLY_FETCH,
    ] {
        send(&mut reader, "denied", method, params.clone()).await;
        expect_rpc_error(&mut reader, error_codes::FORBIDDEN).await;
    }
    send(
        &mut reader,
        "details",
        METHOD_GIT_TAG_DETAILS,
        params.clone(),
    )
    .await;
    let response = receive(&mut reader).await;
    assert_eq!(response["ok"], true, "{response}");
    assert_eq!(response["result"]["message"], "Release annotation");
    assert_eq!(response["result"]["annotated"], true);
    close_socket(reader, reader_server).await;
    let (mut client, _, server) = socket(state, vec![SCOPE_REPOSITORY_OPERATE.into()]).await;
    send(&mut client, "checkout", METHOD_GIT_TAG_CHECKOUT, params).await;
    let response = receive(&mut client).await;
    assert_eq!(response["ok"], true, "{response}");
    assert!(response["result"]["snapshot"]["status"]["currentBranch"].is_null());
    assert_eq!(
        fs::read_to_string(root.path().join("file.txt")).unwrap(),
        "after\n"
    );
    close_socket(client, server).await;
}

#[tokio::test]
async fn worktree_removal_is_scoped_and_cleans_its_catalog_entry() {
    let root = repository();
    // The fixture has a modified tracked file in the main worktree only.
    let linked_parent = tempfile::tempdir().unwrap();
    let linked = linked_parent.path().join("linked tree");
    git(
        root.path(),
        &["worktree", "add", "-b", "linked", linked.to_str().unwrap()],
    );
    let head = git(root.path(), &["rev-parse", "HEAD"]);
    let state = state(root.path());
    let id = state.repositories.read().await[0].summary.id.clone();
    let linked_entry = build_repository_catalog(&[linked.display().to_string()])
        .pop()
        .unwrap();
    let linked_id = linked_entry.summary.id.clone();
    state.upsert_repository(linked_entry).await.unwrap();
    let params = json!({"repositoryId": id, "worktreePath": linked, "expectedHead": head, "expectedBranch": "linked", "deleteBranch": false});
    let (mut reader, _, reader_server) =
        socket(state.clone(), vec![SCOPE_REPOSITORY_READ.into()]).await;
    send(
        &mut reader,
        "denied",
        METHOD_GIT_WORKTREE_REMOVE,
        params.clone(),
    )
    .await;
    expect_rpc_error(&mut reader, error_codes::FORBIDDEN).await;
    assert!(linked.exists());
    close_socket(reader, reader_server).await;

    let (mut client, _, server) =
        socket(state.clone(), vec![SCOPE_REPOSITORY_OPERATE.into()]).await;
    let mut bad = params.clone();
    bad["worktreePath"] = json!("relative/path");
    send(&mut client, "invalid", METHOD_GIT_WORKTREE_REMOVE, bad).await;
    expect_rpc_error(&mut client, error_codes::INVALID_PARAMS).await;
    send(&mut client, "remove", METHOD_GIT_WORKTREE_REMOVE, params).await;
    let response = receive(&mut client).await;
    assert_eq!(response["ok"], true, "{response}");
    assert_eq!(response["result"]["branchDeleted"], false);
    assert_eq!(
        response["result"]["removedRepositoryIds"],
        json!([linked_id])
    );
    assert!(state.repository(&linked_id).await.is_none());
    assert!(state.repository(&id).await.is_some());
    assert!(!linked.exists());
    assert_eq!(git(root.path(), &["rev-parse", "linked"]), head);
    close_socket(client, server).await;
}

#[tokio::test]
async fn deleted_branch_snapshot_requires_operate_to_restore_the_exact_tip_once() {
    let root = repository();
    let path = root.path();
    git(path, &["branch", "topic"]);
    let head = git(path, &["rev-parse", "HEAD"]);
    let state = state(path);
    let id = state.repositories.read().await[0].summary.id.clone();
    assert!(state.info.capabilities.iter().any(|c| c == METHOD_GIT_BRANCH_RESTORE));
    let (mut reader, _, reader_server) =
        socket(state.clone(), vec![SCOPE_REPOSITORY_READ.into()]).await;
    let (mut writer, _, writer_server) = socket(state, vec![SCOPE_REPOSITORY_OPERATE.into()]).await;
    let request = json!({"repositoryId":id, "name":"topic", "expectedTarget":head});
    let result = action_response(&mut writer, "delete", METHOD_GIT_BRANCH_DELETE, request).await;
    assert_eq!(result["ok"], true, "{result}");
    let snapshot = action_response(&mut reader, "review", METHOD_REPOSITORIES_GET_SNAPSHOT,
        json!({"repositoryId":id})).await;
    let entry = &snapshot["result"]["snapshot"]["deletedBranches"][0];
    assert_eq!(entry["name"], "topic", "{snapshot}");
    assert_eq!(entry["target"], head);
    let method = METHOD_GIT_BRANCH_RESTORE;
    let params = json!({"repositoryId":id, "recovery":entry});
    let denied = action_response(&mut reader, "denied", method, params.clone()).await;
    assert_eq!(denied["error"]["code"], error_codes::FORBIDDEN);
    let mut invalid = params.clone();
    invalid["recovery"]["target"] = json!("HEAD");
    let refused = action_response(&mut writer, "invalid", method, invalid).await;
    assert_eq!(refused["error"]["code"], error_codes::INVALID_PARAMS);
    let restored = action_response(&mut writer, "restore", method, params.clone()).await;
    assert_eq!(restored["ok"], true, "{restored}");
    assert!(restored["result"].is_null());
    let repeated = action_response(&mut writer, "repeat", method, params).await;
    assert_eq!(repeated["ok"], false, "{repeated}");
    assert_eq!(git(path, &["rev-parse", "topic"]), head);
    assert_eq!(git(path, &["branch", "--show-current"]), "main");
    close_socket(reader, reader_server).await;
    close_socket(writer, writer_server).await;
}

#[tokio::test]
async fn branch_mutations_are_scoped_reviewed_and_require_explicit_force() {
    let root = repository();
    git(root.path(), &["switch", "-c", "feature"]);
    git(root.path(), &["commit", "-am", "Feature work"]);
    let tip = git(root.path(), &["rev-parse", "HEAD"]);
    git(root.path(), &["switch", "main"]);
    let state = state(root.path());
    let id = state.repositories.read().await[0].summary.id.clone();
    let (mut reader, _, reader_server) =
        socket(state.clone(), vec![SCOPE_REPOSITORY_READ.into()]).await;
    for method in [METHOD_GIT_BRANCH_RENAME, METHOD_GIT_BRANCH_DELETE] {
        send(&mut reader, "denied", method, json!({"repositoryId": id, "name": "feature", "newName": "renamed", "expectedTarget": tip})).await;
        expect_rpc_error(&mut reader, error_codes::FORBIDDEN).await;
    }
    close_socket(reader, reader_server).await;
    let (mut client, _, server) = socket(state, vec![SCOPE_REPOSITORY_OPERATE.into()]).await;
    send(&mut client, "invalid", METHOD_GIT_BRANCH_RENAME, json!({"repositoryId": id, "name": "feature", "newName": "renamed", "expectedTarget": "not-an-oid"})).await;
    expect_rpc_error(&mut client, error_codes::INVALID_PARAMS).await;
    send(
        &mut client,
        "rename",
        METHOD_GIT_BRANCH_RENAME,
        json!({"repositoryId": id, "name": "feature", "newName": "renamed", "expectedTarget": tip}),
    )
    .await;
    assert_eq!(receive(&mut client).await["ok"], true);
    assert_eq!(git(root.path(), &["rev-parse", "renamed"]), tip);
    send(
        &mut client,
        "safe",
        METHOD_GIT_BRANCH_DELETE,
        json!({"repositoryId": id, "name": "renamed", "expectedTarget": tip}),
    )
    .await;
    expect_rpc_error(&mut client, error_codes::BRANCH_NOT_MERGED).await;
    assert_eq!(git(root.path(), &["rev-parse", "renamed"]), tip);
    send(
        &mut client,
        "force",
        METHOD_GIT_BRANCH_DELETE,
        json!({"repositoryId": id, "name": "renamed", "expectedTarget": tip, "force": true}),
    )
    .await;
    assert_eq!(receive(&mut client).await["ok"], true);
    assert!(git(root.path(), &["branch", "--list", "renamed"]).is_empty());
    let main = git(root.path(), &["rev-parse", "main"]);
    send(
        &mut client,
        "current",
        METHOD_GIT_BRANCH_DELETE,
        json!({"repositoryId": id, "name": "main", "expectedTarget": main, "force": true}),
    )
    .await;
    assert_eq!(receive(&mut client).await["ok"], false);
    assert_eq!(git(root.path(), &["branch", "--show-current"]), "main");
    close_socket(client, server).await;
}

pub(super) fn git(root: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .current_dir(root)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

pub(super) fn repository() -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    git(root.path(), &["init", "-b", "main"]);
    git(root.path(), &["config", "user.name", "RPC Test"]);
    git(root.path(), &["config", "user.email", "rpc@example.test"]);
    git(root.path(), &["config", "commit.gpgsign", "false"]);
    fs::write(root.path().join("file.txt"), "before\n").unwrap();
    git(root.path(), &["add", "."]);
    git(root.path(), &["commit", "-m", "Initial"]);
    fs::write(root.path().join("file.txt"), "after\n").unwrap();
    root
}

// Use the production socket loop without filesystem watcher events. Its exit
// signal lets disconnect tests assert cleanup without guessing a sleep delay.
pub(super) async fn socket(
    state: Arc<ServerState>,
    scopes: Vec<String>,
) -> (Client, oneshot::Receiver<()>, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (done, exited) = oneshot::channel();
    let done = Arc::new(Mutex::new(Some(done)));
    let app = Router::new().route(
        "/ws",
        get(move |upgrade: WebSocketUpgrade| {
            let state = state.clone();
            let done = done.clone();
            let session = AuthSession {
                session_id: "test".into(),
                environment_id: state.info.environment_id.clone(),
                scopes: scopes.clone(),
                expires_at_unix_ms: u64::MAX,
            };
            async move {
                upgrade.on_upgrade(move |socket| async move {
                    handle_socket(socket, state, session).await;
                    if let Some(done) = done.lock().await.take() {
                        let _ = done.send(());
                    }
                })
            }
        }),
    );
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let (mut socket, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
    assert_eq!(receive(&mut socket).await["type"], "welcome");
    (socket, exited, server)
}

async fn close_socket(mut client: Client, server: JoinHandle<()>) {
    client.close(None).await.unwrap();
    server.abort();
}

async fn wait_for_exit(exited: oneshot::Receiver<()>) {
    tokio::time::timeout(Duration::from_secs(3), exited)
        .await
        .unwrap()
        .unwrap();
}

async fn expect_rpc_error(client: &mut Client, code: &str) {
    let reply = receive(client).await;
    assert_eq!(reply["ok"], false, "{reply}");
    assert_eq!(reply["error"]["code"], code, "{reply}");
}

async fn probe_status(client: &mut Client) {
    send(client, "probe", METHOD_SERVER_GET_STATUS, json!({})).await;
    let reply = receive(client).await;
    assert_eq!(reply["id"], "probe", "{reply}");
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["result"]["ready"], true, "{reply}");
    assert_eq!(reply["result"]["lifecycle"], "ready", "{reply}");
}

pub(super) fn state(root: &Path) -> Arc<ServerState> {
    let repositories = build_repository_catalog(&[root.display().to_string()]);
    Arc::new(ServerState::new(
        &ServerConfig::default(),
        "127.0.0.1:0".parse().unwrap(),
        repositories,
    ))
}

pub(super) async fn send(socket: &mut Client, id: &str, method: &str, params: Value) {
    socket
        .send(ClientMessage::Text(
            json!({"id": id, "method": method, "params": params})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
}

pub(super) async fn receive(socket: &mut Client) -> Value {
    receive_with_deadline(socket, Duration::from_secs(10)).await
}

async fn receive_with_deadline(socket: &mut Client, deadline: Duration) -> Value {
    tokio::time::timeout(deadline, async {
        loop {
            let message = socket.next().await.unwrap().unwrap();
            if let ClientMessage::Text(text) = message {
                return serde_json::from_str(&text).unwrap();
            }
        }
    })
    .await
    .expect("RPC response deadline")
}

#[tokio::test]
async fn ping_flushes_one_pong_before_the_next_response() {
    let root = repository();
    let (mut client, _, server) =
        socket(state(root.path()), vec![SCOPE_REPOSITORY_READ.into()]).await;
    client
        .send(ClientMessage::Ping(vec![1, 2, 3].into()))
        .await
        .unwrap();
    send(&mut client, "probe", METHOD_SERVER_GET_STATUS, json!({})).await;
    tokio::time::timeout(Duration::from_secs(3), async {
        assert_eq!(
            client.next().await.unwrap().unwrap(),
            ClientMessage::Pong(vec![1, 2, 3].into())
        );
        let ClientMessage::Text(text) = client.next().await.unwrap().unwrap() else {
            panic!("expected status immediately after the pong");
        };
        let response: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(response["id"], "probe");
        assert_eq!(response["ok"], true);
    })
    .await
    .expect("pong and status");
    close_socket(client, server).await;
}

#[tokio::test]
async fn slow_read_does_not_block_responses_errors_or_cancellation() {
    let root = repository();
    let state = state(root.path());
    let id = state.repositories.read().await[0].summary.id.clone();
    let lock = state.git_mutation_lock(&id).await;
    let guard = lock.lock().await;
    let (mut client, exited, server) = socket(state, vec![SCOPE_REPOSITORY_READ.into()]).await;
    send(
        &mut client,
        "slow",
        METHOD_GIT_HUNK_PREVIEW,
        json!({"repositoryId": id, "filePath": "file.txt", "staged": false}),
    )
    .await;
    send(
        &mut client,
        "fast",
        METHOD_GIT_WORKING_TREE_FILE_DIFF,
        json!({"repositoryId": id, "filePath": "file.txt", "staged": false}),
    )
    .await;
    let fast = receive(&mut client).await;
    assert_eq!(fast["id"], "fast");
    assert_eq!(fast["ok"], true);
    send(
        &mut client,
        "denied",
        METHOD_GIT_STAGE,
        json!({"repositoryId": "other", "paths": []}),
    )
    .await;
    expect_rpc_error(&mut client, error_codes::FORBIDDEN).await;
    client
        .send(ClientMessage::Binary(vec![255].into()))
        .await
        .unwrap();
    assert_eq!(receive(&mut client).await["type"], "protocol_error");
    client
        .send(ClientMessage::Text(
            json!({"id": "malformed", "method": 42}).to_string().into(),
        ))
        .await
        .unwrap();
    let error = receive(&mut client).await;
    assert_eq!(error["id"], "malformed");
    assert_eq!(error["error"]["code"], error_codes::INVALID_REQUEST);
    client
        .send(ClientMessage::Text(
            json!({"type": "cancel", "id": "slow"}).to_string().into(),
        ))
        .await
        .unwrap();
    let cancelled = receive(&mut client).await;
    assert_eq!(cancelled["id"], "slow");
    assert_eq!(cancelled["error"]["code"], "request_cancelled");
    drop(guard);
    probe_status(&mut client).await;
    client.close(None).await.unwrap();
    wait_for_exit(exited).await;
    server.abort();
}

#[tokio::test]
async fn same_repository_mutations_keep_wire_order() {
    let root = repository();
    let state = state(root.path());
    let id = state.repositories.read().await[0].summary.id.clone();
    let lock = state.git_mutation_lock(&id).await;
    let guard = lock.lock().await;
    let (mut client, exited, server) = socket(
        state,
        vec![
            SCOPE_REPOSITORY_OPERATE.into(),
            SCOPE_REPOSITORY_READ.into(),
        ],
    )
    .await;
    send(
        &mut client,
        "stage",
        METHOD_GIT_STAGE,
        json!({"repositoryId": id, "paths": ["file.txt"]}),
    )
    .await;
    send(
        &mut client,
        "unstage",
        METHOD_GIT_UNSTAGE,
        json!({"repositoryId": id, "paths": ["file.txt"]}),
    )
    .await;
    probe_status(&mut client).await;
    // A cancellation notification cannot remove a queued mutation.
    client
        .send(ClientMessage::Text(
            json!({"type": "cancel", "id": "unstage"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    drop(guard);
    for id in ["stage", "unstage"] {
        let response = receive_with_deadline(&mut client, GIT_FIXTURE_DEADLINE).await;
        assert_eq!(response["id"], id);
        assert_eq!(response["ok"], true, "{response}");
    }
    assert!(git(root.path(), &["diff", "--cached", "--name-only"]).is_empty());
    client.close(None).await.unwrap();
    wait_for_exit(exited).await;
    server.abort();
}

#[tokio::test]
async fn failed_mutation_releases_its_lane_and_lock() {
    let root = repository();
    let state = state(root.path());
    let id = state.repositories.read().await[0].summary.id.clone();
    let (mut client, exited, server) = socket(state, vec![SCOPE_REPOSITORY_OPERATE.into()]).await;
    send(
        &mut client,
        "failure",
        METHOD_GIT_STAGE,
        json!({"repositoryId": id, "paths": ["missing.txt"]}),
    )
    .await;
    send(
        &mut client,
        "next",
        METHOD_GIT_STAGE,
        json!({"repositoryId": id, "paths": ["file.txt"]}),
    )
    .await;
    let failure = receive(&mut client).await;
    assert_eq!(failure["id"], "failure");
    assert_eq!(failure["error"]["code"], error_codes::GIT_OPERATION_FAILED);
    let next = receive(&mut client).await;
    assert_eq!(next["id"], "next");
    assert_eq!(next["ok"], true);
    assert_eq!(
        git(root.path(), &["diff", "--cached", "--name-only"]),
        "file.txt"
    );
    client.close(None).await.unwrap();
    wait_for_exit(exited).await;
    server.abort();
}

#[tokio::test]
async fn disconnect_drops_queued_mutations_but_retains_active_worker_lock() {
    let root = repository();
    git(root.path(), &["add", "file.txt"]);
    let hook = root.path().join(".git/hooks/pre-commit");
    fs::write(
        &hook,
        r#"#!/bin/sh
touch .git/rpc-entered
remaining=400
while [ ! -f .git/rpc-release ]; do
    [ -d .git ] && [ "$remaining" -gt 0 ] || exit 1
    remaining=$((remaining - 1))
    sleep 0.05
done
"#,
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    }
    // Always release the hook, including when an assertion fails.
    struct Release(PathBuf);
    impl Drop for Release {
        fn drop(&mut self) {
            let _ = fs::write(&self.0, "release");
        }
    }
    let release = Release(root.path().join(".git/rpc-release"));
    let state = state(root.path());
    let id = state.repositories.read().await[0].summary.id.clone();
    let lock = state.git_mutation_lock(&id).await;
    let (mut client, exited, server) = socket(
        state.clone(),
        vec![
            SCOPE_REPOSITORY_OPERATE.into(),
            SCOPE_REPOSITORY_READ.into(),
        ],
    )
    .await;
    send(
        &mut client,
        "commit",
        METHOD_GIT_COMMIT,
        json!({"repositoryId": id, "summary": "Active commit"}),
    )
    .await;
    tokio::time::timeout(Duration::from_secs(10), async {
        while !root.path().join(".git/rpc-entered").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("pre-commit hook started");
    send(
        &mut client,
        "queued",
        METHOD_GIT_BRANCH_CREATE,
        json!({"repositoryId": id, "name": "must-not-run"}),
    )
    .await;
    probe_status(&mut client).await;
    client.close(None).await.unwrap();
    wait_for_exit(exited).await;
    assert!(
        lock.try_lock().is_err(),
        "disconnect must not release a live worker's lock"
    );
    drop(release);
    let _guard = tokio::time::timeout(Duration::from_secs(10), lock.lock())
        .await
        .unwrap();
    assert_eq!(
        git(root.path(), &["log", "-1", "--format=%s"]),
        "Active commit"
    );
    assert!(!git(root.path(), &["branch", "--list"]).contains("must-not-run"));
    server.abort();
}

#[tokio::test]
async fn prefetch_is_bounded_and_validates_the_entire_hint() {
    let root = repository();
    let state = state(root.path());
    let id = state.repositories.read().await[0].summary.id.clone();
    let hash = git(root.path(), &["rev-parse", "HEAD"]);
    let targets =
        vec![json!({"commitHash": hash, "filePath": "file.txt"}); MAX_PREFETCH_COMMIT_DIFF_TARGETS];
    let response = git_prefetch_commit_diffs(
        "prefetch".into(),
        json!({"repositoryId": id, "targets": targets}),
        &state,
    )
    .await;
    let response = serde_json::to_value(response).unwrap();
    assert_eq!(response["result"]["count"], 1);
    let response = git_prefetch_commit_files(
        "files".into(),
        json!({"repositoryId": id, "commitHashes": [hash, hash]}),
        &state,
    )
    .await;
    assert_eq!(
        serde_json::to_value(response).unwrap()["result"]["count"],
        1
    );
    let response = git_prefetch_commit_files(
        "invalid-tail".into(),
        json!({"repositoryId": id, "commitHashes": [hash, "invalid"]}),
        &state,
    )
    .await;
    assert_eq!(
        serde_json::to_value(response).unwrap()["error"]["code"],
        error_codes::INVALID_PARAMS
    );
    for targets in [
        json!([{"commitHash": hash, "filePath": "file.txt"}, {"commitHash": hash, "filePath": "../outside"}]),
        json!([{"commitHash": hash, "filePath": "../outside"}]),
        json!([{"commitHash": hash, "parentHash": "invalid", "filePath": "file.txt"}]),
    ] {
        let response = git_prefetch_commit_diffs(
            "bad".into(),
            json!({"repositoryId": id, "targets": targets}),
            &state,
        )
        .await;
        assert_eq!(
            serde_json::to_value(response).unwrap()["error"]["code"],
            error_codes::INVALID_PARAMS
        );
    }

    // The same lookup miss is a failed interactive request and a skipped hint.
    let response = git_commit_file_diff(
        "direct".into(),
        json!({"repositoryId": id, "commitHash": hash, "filePath": "missing.txt"}),
        &state,
    )
    .await;
    assert_eq!(
        serde_json::to_value(response).unwrap()["error"]["code"],
        error_codes::INVALID_PARAMS
    );
    let response = git_prefetch_commit_diffs(
        "skipped".into(),
        json!({"repositoryId": id, "targets": [{"commitHash": hash, "filePath": "missing.txt"}]}),
        &state,
    )
    .await;
    assert_eq!(
        serde_json::to_value(response).unwrap()["result"],
        json!({"accepted": true, "count": 0})
    );
}

pub(super) async fn action_response(
    client: &mut Client,
    id: &str,
    method: &str,
    params: Value,
) -> Value {
    send(client, id, method, params).await;
    receive_response(client, id, GIT_FIXTURE_DEADLINE).await
}

pub(super) async fn receive_response(client: &mut Client, id: &str, deadline: Duration) -> Value {
    loop {
        let frame = receive_with_deadline(client, deadline).await;
        if frame["id"] == id {
            return frame;
        }
        assert_eq!(frame["type"], "event", "{frame}");
    }
}

#[tokio::test]
async fn removing_a_dirty_worktree_saves_only_its_changes() {
    let root = repository();
    let parent = tempfile::tempdir().unwrap();
    let linked = parent.path().join("linked checkout");
    git(
        root.path(),
        &["worktree", "add", "-b", "linked", linked.to_str().unwrap()],
    );
    let head = git(&linked, &["rev-parse", "HEAD"]);
    fs::write(linked.join("file.txt"), "linked edit").unwrap();
    git(&linked, &["add", "file.txt"]);
    fs::write(linked.join("new"), "untracked").unwrap();
    let state = state(root.path());
    let id = state.repositories.read().await[0].summary.id.clone();
    let (mut client, _, server) = socket(state, vec![SCOPE_REPOSITORY_OPERATE.into()]).await;
    let params = json!({
        "repositoryId": id, "worktreePath": linked, "expectedHead": head,
        "expectedBranch": "linked", "deleteBranch": false, "stashBefore": true
    });
    let result = action_response(&mut client, "remove", METHOD_GIT_WORKTREE_REMOVE, params).await;
    assert_eq!(result["ok"], true, "{result}");
    assert!(!linked.exists());
    assert_eq!(
        git(root.path(), &["show", "refs/stash^2:file.txt"]),
        "linked edit"
    );
    assert_eq!(git(root.path(), &["show", "refs/stash^3:new"]), "untracked");
    assert_eq!(
        fs::read_to_string(root.path().join("file.txt")).unwrap(),
        "after\n"
    );
    close_socket(client, server).await;
}

#[tokio::test]
async fn pull_reports_a_completed_fast_forward_separately_from_restoration_conflicts() {
    let root = repository();
    let path = root.path();
    let parent = tempfile::tempdir().unwrap();
    let upstream = parent.path().join("upstream");
    git(path, &["worktree", "add", "-b", "upstream", upstream.to_str().unwrap()]);
    fs::write(upstream.join("file.txt"), "incoming\n").unwrap();
    git(&upstream, &["commit", "-am", "incoming"]);
    git(path, &["branch", "--set-upstream-to=upstream", "main"]);
    let head = git(path, &["rev-parse", "HEAD"]);
    let target = git(&upstream, &["rev-parse", "HEAD"]);
    let state = state(path);
    let id = state.repositories.read().await[0].summary.id.clone();
    let (mut client, _, server) = socket(state, vec![SCOPE_REPOSITORY_OPERATE.into()]).await;
    let params = json!({
        "repositoryId": id, "stashBefore": { "expectedHead": head, "expectedBranch": "main" }
    });
    let response = action_response(&mut client, "pull", METHOD_GIT_PULL, params).await;
    assert_eq!(response["ok"], true, "{response}");
    assert_eq!(response["result"]["snapshot"]["status"]["headOid"], target);
    let issue = response["result"]["stashIssue"].as_str().unwrap();
    assert!(issue.contains("Pull completed"), "{issue}");
    assert_eq!(git(path, &["show", "refs/stash:file.txt"]), "after");
    assert!(!git(path, &["ls-files", "-u"]).is_empty());
    close_socket(client, server).await;
}

#[tokio::test]
async fn stash_and_switch_checks_the_source_even_when_two_branches_share_a_tip() {
    let root = repository();
    let path = root.path();
    git(path, &["branch", "topic"]);
    git(path, &["add", "file.txt"]);
    fs::write(path.join("new.txt"), "untracked").unwrap();
    let head = git(path, &["rev-parse", "HEAD"]);
    let state = state(path);
    let id = state.repositories.read().await[0].summary.id.clone();
    assert!(state
        .info
        .capabilities
        .iter()
        .any(|c| c == gitgui_protocol::CAPABILITY_GIT_STASH_BEFORE));
    let (mut client, _, server) = socket(state, vec![SCOPE_REPOSITORY_OPERATE.into()]).await;
    let params = |branch: &str| {
        json!({
            "repositoryId": id, "name": "topic", "merge": false,
            "stashBefore": { "expectedHead": head, "expectedBranch": branch }
        })
    };
    let stale = action_response(
        &mut client,
        "stale",
        METHOD_GIT_BRANCH_SWITCH,
        params("topic"),
    )
    .await;
    assert_eq!(stale["ok"], false, "{stale}");
    assert!(git(path, &["stash", "list"]).is_empty());
    assert_eq!(git(path, &["show", ":file.txt"]), "after");
    let switched = action_response(
        &mut client,
        "switch",
        METHOD_GIT_BRANCH_SWITCH,
        params("main"),
    )
    .await;
    assert_eq!(switched["ok"], true, "{switched}");
    assert_eq!(
        switched["result"]["snapshot"]["status"]["currentBranch"],
        "topic"
    );
    assert_eq!(
        switched["result"]["snapshot"]["stashes"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(git(path, &["status", "--porcelain"]).is_empty());
    assert_eq!(git(path, &["show", "stash@{0}^2:file.txt"]), "after");
    assert_eq!(git(path, &["show", "stash@{0}^3:new.txt"]), "untracked");
    let empty = action_response(
        &mut client,
        "noop",
        METHOD_GIT_STASH_PUSH,
        json!({"repositoryId": id}),
    )
    .await;
    assert_eq!(empty["result"]["noChanges"], true, "{empty}");
    assert_eq!(
        empty["result"]["snapshot"]["stashes"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    close_socket(client, server).await;
}

#[tokio::test]
async fn merge_can_stash_temporarily_and_restore_staging_over_rpc() {
    let root = repository();
    let path = root.path();
    git(path, &["switch", "-c", "topic"]);
    fs::write(path.join("topic.txt"), "integrated").unwrap();
    git(path, &["add", "topic.txt"]);
    git(path, &["commit", "-m", "Unrelated change"]);
    let topic = git(path, &["rev-parse", "HEAD"]);
    git(path, &["switch", "main"]);
    git(path, &["add", "file.txt"]);
    fs::write(path.join("file.txt"), "unstaged").unwrap();
    let state = state(path);
    let id = state.repositories.read().await[0].summary.id.clone();
    let (mut client, _, server) = socket(
        state,
        vec![
            SCOPE_REPOSITORY_OPERATE.into(),
            SCOPE_REPOSITORY_READ.into(),
        ],
    )
    .await;
    let review = action_response(
        &mut client,
        "review",
        gitgui_protocol::METHOD_GIT_INTEGRATION_REVIEW,
        json!({"repositoryId": id, "targetRef": "refs/heads/topic"}),
    )
    .await;
    let params = |stash: bool| json!({"repositoryId": id, "review": review["result"], "action": "merge", "autoStash": stash});
    let blocked = action_response(
        &mut client,
        "normal",
        gitgui_protocol::METHOD_GIT_INTEGRATION_START,
        params(false),
    )
    .await;
    assert_eq!(blocked["ok"], false);
    let merged = action_response(
        &mut client,
        "protected",
        gitgui_protocol::METHOD_GIT_INTEGRATION_START,
        params(true),
    )
    .await;
    assert_eq!(merged["ok"], true, "{merged}");
    assert!(merged["result"]["failure"].is_null(), "{merged}");
    assert!(merged["result"]["stashIssue"].is_null(), "{merged}");
    assert_eq!(git(path, &["branch", "--show-current"]), "main");
    assert_eq!(git(path, &["merge-base", "HEAD", &topic]), topic);
    assert_eq!(git(path, &["show", "HEAD:topic.txt"]), "integrated");
    assert!(git(path, &["stash", "list"]).is_empty());
    assert_eq!(git(path, &["show", ":file.txt"]), "after");
    assert_eq!(
        fs::read_to_string(path.join("file.txt")).unwrap(),
        "unstaged"
    );
    close_socket(client, server).await;
}

#[tokio::test]
async fn stage_all_and_commit_refuses_to_expand_a_partial_selection() {
    let root = repository();
    let path = root.path();
    fs::write(path.join("untracked.txt"), "new").unwrap();
    let state = state(path);
    let id = state.repositories.read().await[0].summary.id.clone();
    let (mut client, _, server) = socket(state, vec![SCOPE_REPOSITORY_OPERATE.into()]).await;
    let params = json!({"repositoryId": id, "summary": "Everything", "stageAll": true});
    git(path, &["add", "file.txt"]);
    let refused = action_response(&mut client, "refuse", METHOD_GIT_COMMIT, params.clone()).await;
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(git(path, &["diff", "--cached", "--name-only"]), "file.txt");
    git(path, &["restore", "--staged", "file.txt"]);
    let committed = action_response(&mut client, "commit", METHOD_GIT_COMMIT, params).await;
    assert_eq!(committed["ok"], true, "{committed}");
    assert_eq!(git(path, &["log", "-1", "--format=%s"]), "Everything");
    assert_eq!(git(path, &["show", "HEAD:untracked.txt"]), "new");
    assert!(git(path, &["status", "--porcelain"]).is_empty());
    close_socket(client, server).await;
}

#[tokio::test]
async fn conflict_review_is_read_only_and_resolving_requires_the_current_revision() {
    use gitgui_protocol::{
        METHOD_GIT_CONFLICT_RESOLVE as RESOLVE, METHOD_GIT_CONFLICT_REVIEW as REVIEW,
    };
    let root = repository();
    let path = root.path();
    git(path, &["config", "core.autocrlf", "false"]);
    git(path, &["config", "rerere.enabled", "false"]);
    let parent = tempfile::tempdir().unwrap();
    let other = parent.path().join("other");
    git(
        path,
        &["worktree", "add", "-b", "other", other.to_str().unwrap()],
    );
    fs::write(other.join("file.txt"), "incoming\n").unwrap();
    git(&other, &["commit", "-am", "incoming"]);
    git(path, &["commit", "-am", "local"]);
    fs::write(path.join("draft.txt"), "private draft").unwrap();
    let state = state(path);
    let id = state.repositories.read().await[0].summary.id.clone();
    let (mut client, _, server) = socket(
        state.clone(),
        vec![
            SCOPE_REPOSITORY_OPERATE.into(),
            SCOPE_REPOSITORY_READ.into(),
        ],
    )
    .await;
    let (mut reader, _, reader_server) = socket(state, vec![SCOPE_REPOSITORY_READ.into()]).await;
    let review = action_response(
        &mut client,
        "prepare",
        gitgui_protocol::METHOD_GIT_INTEGRATION_REVIEW,
        json!({"repositoryId": id, "targetRef": "refs/heads/other"}),
    )
    .await;
    let started = action_response(&mut client, "start", gitgui_protocol::METHOD_GIT_INTEGRATION_START,
        json!({"repositoryId": id, "review": review["result"], "action": "merge", "autoStash": true})).await;
    assert_eq!(started["result"]["state"]["kind"], "merge", "{started}");
    assert!(!path.join("draft.txt").exists());
    let params = json!({"repositoryId": id, "filePath": "file.txt"});
    let read = action_response(&mut reader, "review", REVIEW, params.clone()).await;
    assert_eq!(read["ok"], true, "{read}");
    assert_eq!(read["result"]["base"], "before\n");
    assert_eq!(read["result"]["ours"], "after\n");
    assert_eq!(read["result"]["theirs"], "incoming\n");
    assert_eq!(read["result"]["markerSize"], 7);
    let mut resolution = json!({"repositoryId": id, "filePath": "file.txt",
        "revision": read["result"]["revision"], "choice": "edited", "content": "combined\n"});
    let denied = action_response(&mut reader, "deny", RESOLVE, resolution.clone()).await;
    assert_eq!(denied["error"]["code"], error_codes::FORBIDDEN);
    let invalid = action_response(
        &mut client,
        "escape",
        REVIEW,
        json!({"repositoryId":id, "filePath":"../file.txt"}),
    )
    .await;
    assert_eq!(invalid["error"]["code"], error_codes::INVALID_PARAMS);
    fs::write(path.join("file.txt"), "external edit\n").unwrap();
    let stale = action_response(&mut client, "stale", RESOLVE, resolution.clone()).await;
    assert_eq!(stale["ok"], false, "{stale}");
    assert_eq!(
        fs::read_to_string(path.join("file.txt")).unwrap(),
        "external edit\n"
    );
    let fresh = action_response(&mut client, "reload", REVIEW, params).await;
    resolution["revision"] = fresh["result"]["revision"].clone();
    let resolved = action_response(&mut client, "resolve", RESOLVE, resolution.clone()).await;
    assert_eq!(resolved["ok"], true, "{resolved}");
    assert!(git(path, &["ls-files", "-u"]).is_empty());
    assert_eq!(git(path, &["show", ":file.txt"]), "combined");
    let repeated = action_response(&mut client, "duplicate", RESOLVE, resolution).await;
    assert_eq!(repeated["ok"], false);
    let finished = action_response(
        &mut client,
        "continue",
        gitgui_protocol::METHOD_GIT_INTEGRATION_RECOVER,
        json!({"repositoryId": id, "kind":"merge", "action":"continue"}),
    )
    .await;
    assert_eq!(finished["ok"], true, "{finished}");
    assert!(finished["result"]["failure"].is_null(), "{finished}");
    assert_eq!(git(path, &["show", "HEAD:file.txt"]), "combined");
    assert_eq!(
        fs::read_to_string(path.join("draft.txt")).unwrap(),
        "private draft"
    );
    assert!(git(path, &["stash", "list"]).is_empty());
    reader.close(None).await.unwrap();
    client.close(None).await.unwrap();
    reader_server.abort();
    server.abort();
}
