use super::*;
use gitgui_core::git::integration::{
    self, IntegrationAction, IntegrationKind, IntegrationReview, RecoveryAction, RewritePushReview,
};
use gitgui_protocol::{
    GitIntegrationReviewParams, METHOD_GIT_INTEGRATION_INSPECT, METHOD_GIT_INTEGRATION_RECOVER,
    METHOD_GIT_INTEGRATION_REVIEW, METHOD_GIT_INTEGRATION_START, METHOD_GIT_REWRITE_PUSH_EXECUTE,
    METHOD_GIT_REWRITE_PUSH_REVIEW,
};
use serde::Deserialize;

// Decode the method-specific action and review into core types before taking
// either lock. A malformed request must never invalidate linked worktrees.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartParams {
    repository_id: String,
    review: IntegrationReview,
    action: IntegrationAction,
    #[serde(default)]
    auto_stash: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoverParams {
    repository_id: String,
    kind: IntegrationKind,
    action: RecoveryAction,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RewritePushParams {
    repository_id: String,
    push_review: RewritePushReview,
}

async fn execute<T, F>(
    state: &ServerState,
    repository_id: &str,
    touches_stash: bool,
    operation: F,
) -> Result<Value, ProtocolError>
where
    T: Serialize + Send + 'static,
    F: FnOnce(&str) -> Result<T, GitError> + Send + 'static,
{
    let result = if touches_stash {
        stash::mutate(state, repository_id, move |root| {
            operation(root).map_err(git_operation_error)
        })
        .await
    } else {
        reviewed_git_operation(state, repository_id, operation).await
    };
    result.and_then(serialize_workflow_result)
}

pub(super) async fn dispatch(
    id: String,
    method: &str,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let result = async {
        match method {
            METHOD_GIT_INTEGRATION_INSPECT => {
                let p = parse_params::<GitRepositoryParams>(params, method)?;
                execute(state, &p.repository_id, false, integration::inspect).await
            }
            METHOD_GIT_INTEGRATION_REVIEW => {
                let p = parse_params::<GitIntegrationReviewParams>(params, method)?;
                execute(state, &p.repository_id, false, move |root| {
                    integration::review(root, &p.target_ref)
                })
                .await
            }
            METHOD_GIT_INTEGRATION_START => {
                let p = parse_params::<StartParams>(params, method)?;
                execute(state, &p.repository_id, p.auto_stash, move |root| {
                    integration::start_with_stash(root, &p.review, p.action, p.auto_stash)
                })
                .await
            }
            METHOD_GIT_INTEGRATION_RECOVER => {
                let p = parse_params::<RecoverParams>(params, method)?;
                execute(state, &p.repository_id, true, move |root| {
                    integration::recover(root, p.kind, p.action)
                })
                .await
            }
            METHOD_GIT_REWRITE_PUSH_REVIEW => {
                let p = parse_params::<GitRepositoryParams>(params, method)?;
                execute(
                    state,
                    &p.repository_id,
                    false,
                    integration::review_rewrite_push,
                )
                .await
            }
            METHOD_GIT_REWRITE_PUSH_EXECUTE => {
                let p = parse_params::<RewritePushParams>(params, method)?;
                execute(state, &p.repository_id, false, move |root| {
                    integration::push_rewrite(root, &p.push_review)
                })
                .await
            }
            _ => unreachable!("integration dispatch is restricted to accepted methods"),
        }
    }
    .await;
    match result {
        Ok(value) => response_success(id, value),
        Err(error) => ResponseEnvelope::error(id, error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc_tests::{git, repository, state};

    #[tokio::test]
    async fn malformed_requests_fail_before_admission_or_stash_invalidation() {
        let root = repository();
        let state = state(root.path());
        let id = state.repositories.read().await[0].summary.id.clone();
        let mut events = state.repository_events.subscribe();
        git(root.path(), &["branch", "topic"]);
        let review =
            integration::review(root.path().to_str().unwrap(), "refs/heads/topic").unwrap();
        for (method, mut params) in [
            (METHOD_GIT_INTEGRATION_REVIEW, json!({})),
            (
                METHOD_GIT_INTEGRATION_START,
                json!({"autoStash":true,"action":"merge"}),
            ),
            (
                METHOD_GIT_INTEGRATION_START,
                json!({"autoStash":true,"review":review,"action":"abort"}),
            ),
            (METHOD_GIT_INTEGRATION_RECOVER, json!({"action":"abort"})),
            (
                METHOD_GIT_INTEGRATION_RECOVER,
                json!({"kind":"rebase","action":"merge"}),
            ),
            (METHOD_GIT_REWRITE_PUSH_EXECUTE, json!({})),
        ] {
            params["repositoryId"] = json!(id);
            let result = dispatch("invalid".into(), method, params, &state).await;
            let ResponseEnvelope::Error(response) = result else {
                panic!("{method} accepted invalid params")
            };
            assert_eq!(response.error.code, error_codes::INVALID_PARAMS, "{method}");
        }
        assert!(events.try_recv().is_err());
        assert!(state.common_mutation_locks.lock().await.is_empty());
    }
}
