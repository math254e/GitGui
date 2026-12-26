// This file is generated. Do not edit it by hand.
// Source: crates/gitgui-protocol/src/lib.rs
// Generate with: npm run protocol:generate

/** Any JSON value accepted by the GitGui wire protocol. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export const SSH_HOST_VERSION = 1;
export const SSH_HOST_MAX_FRAME_BYTES = 16384;

export const CAPABILITY_RPC_CANCEL = "rpc.cancel";

/// Every method the WebSocket RPC surface accepts.
export const WS_METHOD_NAMES = [
  "server.get_info",
  "server.get_status",
  "repositories.list",
  "repositories.open",
  "repositories.create",
  "repositories.remove",
  "repositories.get_snapshot",
  "repositories.get_graph",
  "repositories.refresh",
  "git.status",
  "git.commit_files",
  "git.commit_working_tree_files",
  "git.commit_working_tree_file_diff",
  "git.commit_file_diff",
  "git.working_tree_file_diff",
  "git.prefetch_commit_files",
  "git.prefetch_commit_diffs",
  "git.stage",
  "git.unstage",
  "git.commit",
  "git.conflict.review",
  "git.conflict.resolve",
  "git.hunk_preview",
  "git.apply_hunks",
  "git.discard_preview",
  "git.discard",
  "git.amend_info",
  "git.amend",
  "git.fetch",
  "git.pull",
  "git.push",
  "git.branch.pull",
  "git.branch.push",
  "git.integration.inspect",
  "git.integration.review",
  "git.integration.start",
  "git.integration.recover",
  "git.rewrite_push.review",
  "git.rewrite_push.execute",
  "git.branch.list",
  "git.branch.create",
  "git.tag.create",
  "git.tag.delete",
  "git.tag.checkout",
  "git.tag.push",
  "git.tag.details",
  "git.tag.apply_fetch",
  "git.branch.switch",
  "git.commit.checkout",
  "git.branch.rename",
  "git.branch.delete",
  "git.branch.restore",
  "git.worktree.remove",
  "git.worktree.create",
  "git.stash.push",
  "git.stash.pop",
  "git.stash.push_selected",
  "git.stash.apply",
  "git.stash.pop_target",
  "git.stash.drop",
  "git.stash.branch",
  "git.stash.files",
  "git.stash.file_diff",
] as const;

/// Accepted stash method subset; availability still requires advertised capabilities.
export const STASH_FEATURE_METHOD_NAMES = [
  "git.stash.push_selected",
  "git.stash.apply",
  "git.stash.pop_target",
  "git.stash.drop",
  "git.stash.branch",
  "git.stash.files",
  "git.stash.file_diff",
] as const;

export type GitIntegrationKind = "merge" | "rebase" | "cherryPick" | "revert" | "unknown";

export type GitIntegrationState = { kind: GitIntegrationKind, unresolvedPaths: Array<string>, };

export type GitIntegrationReview = { currentRef: string, headOid: string,
/**
 * Literal branch ref or full commit object ID for a commit action.
 */
targetRef: string, targetOid: string, };

export type GitIntegrationAction = "merge" | "rebase" | "cherryPick" | "revert";

export type GitIntegrationRecovery = "continue" | "abort" | "skip";

export type GitIntegrationReviewParams = { repositoryId: string,
/**
 * Literal branch ref or full commit object ID for a commit action.
 */
targetRef: string, };

export type GitIntegrationStartParams = { repositoryId: string, review: GitIntegrationReview, action: GitIntegrationAction, autoStash?: boolean, };

export type GitIntegrationRecoverParams = { repositoryId: string, kind: GitIntegrationKind, action: GitIntegrationRecovery, };

export type GitIntegrationFailure = { message: string, stderr: string, status: number | null, };

export type GitIntegrationOutcome = { state: GitIntegrationState | null, failure: GitIntegrationFailure | null, stashIssue?: string, };

export type GitRewritePushReview = { currentRef: string, localOid: string, remote: string, destinationRef: string, remoteOid: string, destinationFingerprint: string, commitsRemoved: number | null, };

export type GitRewritePushParams = { repositoryId: string, pushReview: GitRewritePushReview, };

export type SshEnvironmentLocator = { "kind": "default" } | { "kind": "directory", path: string, environmentId: string, } | { "kind": "legacy", stateKey: string, environmentId: string, };

export type SshHostRequest = { version: number,
/**
 * Reserved by the desktop before starting SSH; a UUID, never reused.
 */
acquisitionId: string, locator: SshEnvironmentLocator, expectedEnvironmentId: string | null,
/**
 * Required by claim/release. Cancellation can run before any result is received.
 */
instanceId: string | null, };

export type SshHostOutcome = "ready" | "claimed" | "cancelled" | "released" | "stopped" | "retained" | "cleanup-pending" | "not-running" | "unsupported" | "invalid-request" | "incompatible" | "identity-mismatch" | "ambiguous" | "failed";

export type SshHostOwnership = "managed" | "external";

export type SshHostResponse = { version: number, acquisitionId: string, outcome: SshHostOutcome, instanceId: string | null, environmentId: string | null,
/**
 * Canonical host directory. Persist only after identity/auth/RPC validation.
 */
remoteDataDirectory: string | null,
/**
 * The only endpoint result: an actual loopback listener port. Never a URL/command/PID.
 */
port: number | null, ownership: SshHostOwnership | null, expiresAtUnixMs: number | null,
/**
 * Static diagnostic, never raw command output or credentials.
 */
message: string | null,
/**
 * Only the separate pairing operation returns this secret; never lifecycle metadata.
 */
pairing: PairingCredentialResponse | null, };

export type RequestEnvelope = {
/**
 * Client-chosen identifier echoed by the response.
 */
id: string,
/**
 * Canonical method name.
 */
method: string,
/**
 * Method-specific parameters. An omitted `params` field is treated as `{}`.
 */
params: JsonValue, };

export type CancelRequest = { "type": "cancel",
/**
 * Identifier of the original request.
 */
id: string, };

export type ProtocolError = {
/**
 * Stable machine-readable error code.
 */
code: string,
/**
 * Safe human-readable explanation.
 */
message: string,
/**
 * Optional structured context. This must never contain secrets.
 */
details?: JsonValue | null, };

export type ResponseSuccessEnvelope = {
/**
 * Envelope discriminator.
 */
type: "response",
/**
 * Identifier from the corresponding request.
 */
id: string,
/**
 * Successful response discriminator.
 */
ok: true,
/**
 * Method result payload.
 */
result: JsonValue, };

export type ResponseErrorEnvelope = {
/**
 * Envelope discriminator.
 */
type: "response",
/**
 * Identifier from the corresponding request.
 */
id: string,
/**
 * Error response discriminator.
 */
ok: false,
/**
 * Structured protocol error.
 */
error: ProtocolError, };

export type ResponseEnvelope = ResponseSuccessEnvelope | ResponseErrorEnvelope;

export type WelcomePayload = {
/**
 * Deprecated compatibility alias for `environment_id`.
 */
server_id: string,
/**
 * Stable identity persisted by the backend environment.
 */
environment_id: string,
/**
 * Public protocol version understood by this server.
 */
protocol_version: number,
/**
 * Server capabilities available to the client.
 */
capabilities: Array<string>, };

export type WelcomeMessage = {
/**
 * Envelope discriminator.
 */
type: "welcome",
/**
 * Deprecated compatibility alias for `environment_id`.
 */
server_id: string,
/**
 * Stable identity persisted by the backend environment.
 */
environment_id: string,
/**
 * Public protocol version understood by this server.
 */
protocol_version: number,
/**
 * Server capabilities available to the client.
 */
capabilities: Array<string>, };

export type OrderedEventEnvelope = {
/**
 * Envelope discriminator.
 */
type: "event",
/**
 * Monotonic event sequence number.
 */
sequence: number,
/**
 * Canonical event name.
 */
event: string,
/**
 * Event-specific payload.
 */
payload: JsonValue, };

export type RepositoryChangeKind = "status" | "snapshot";

export type RepositoryChanged = { repositoryId: string, kind: RepositoryChangeKind,
/**
 * Worktree paths affected by a status invalidation when the watcher can identify them.
 * Missing paths means the invalidation is broad or originated outside the worktree.
 */
paths?: Array<string> | null, };

export type ServerLifecycle = "starting" | "ready" | "stopping" | "stopped" | "failed";

export type ServerInfo = {
/**
 * Deprecated compatibility alias for `environment_id`.
 */
server_id: string,
/**
 * Stable identity of the backend environment.
 */
environment_id: string,
/**
 * Public protocol version.
 */
protocol_version: number,
/**
 * GitGui server package version.
 */
server_version: string,
/**
 * Address selected by the server after binding, including an ephemeral port.
 */
bind_address: string,
/**
 * Methods and features understood by this server.
 */
capabilities: Array<string>, };

export type ServerReadiness = {
/**
 * Whether a client may begin a session.
 */
ready: boolean,
/**
 * Current lifecycle state.
 */
lifecycle: ServerLifecycle,
/**
 * Server identity for correlating readiness with a process.
 */
server_id: string,
/**
 * Stable backend environment identity.
 */
environment_id: string,
/**
 * Protocol version exposed by the server.
 */
protocol_version: number, };

export type ServerStatus = {
/**
 * Current lifecycle state.
 */
lifecycle: ServerLifecycle,
/**
 * Whether the server is currently ready.
 */
ready: boolean,
/**
 * Stable server identity.
 */
server_id: string,
/**
 * Stable backend environment identity.
 */
environment_id: string,
/**
 * Public protocol version.
 */
protocol_version: number,
/**
 * Whole seconds since the server entered its running state.
 */
uptime_seconds: number, };

export type AdvertisedEndpoint = {
/**
 * Stable provider-specific key; unlike the URL this may survive network changes.
 */
key: string,
/**
 * HTTP base URL used for discovery, authentication, and other HTTP APIs.
 */
httpUrl: string,
/**
 * WebSocket base URL used for the GitGui RPC session.
 */
websocketUrl: string,
/**
 * Whether the server recommends this route when it is reachable.
 */
isDefault: boolean,
/**
 * Reachability hint such as `loopback`, `lan`, `private`, `public`, or `tunnel`.
 */
reachability: string, };

export type EnvironmentAuthPolicy = {
/**
 * Whether an authenticated session is required for WebSocket RPC.
 */
required: boolean,
/**
 * Supported bootstrap/pairing exchange mechanisms.
 */
bootstrapMethods: Array<string>,
/**
 * Supported authenticated session mechanisms.
 */
sessionMethods: Array<string>, };

export type EnvironmentDescriptor = {
/**
 * Descriptor schema version, independent of the RPC protocol version.
 */
schemaVersion: number,
/**
 * Stable identity persisted in the backend state directory.
 */
environmentId: string,
/**
 * User-facing default label for this environment.
 */
label: string,
/**
 * GitGui server package version.
 */
serverVersion: string,
/**
 * Public RPC protocol version.
 */
protocolVersion: number,
/**
 * Server operating-system family.
 */
platform: string,
/**
 * Server CPU architecture.
 */
architecture: string,
/**
 * Available protocol methods and server features.
 */
capabilities: Array<string>,
/**
 * Authentication policy for this server.
 */
auth: EnvironmentAuthPolicy,
/**
 * Candidate routes authored by this server or its desktop host.
 */
endpoints: Array<AdvertisedEndpoint>, };

export type TokenExchangeResponse = { access_token: string, issued_token_type: string, token_type: string, expires_in: number, scope: string, };

export type AuthSession = { sessionId: string, environmentId: string, scopes: Array<string>, expiresAtUnixMs: number, };

export type WebSocketTicketResponse = { ticket: string, expiresIn: number, };

export type PairingCredentialResponse = { credential: string, expiresIn: number, scopes: Array<string>, };

export type RepositoryIdentity = {
/**
 * Credential-free canonical Git remote comparison key.
 */
canonicalKey: string, };

export type RepositoryWorktreeFamily = {
/**
 * Opaque host-local family key, not a path or cross-host identity.
 */
id: string,
/**
 * Canonical main worktree path on this host, if known.
 */
mainRoot?: string, };

export type RepositorySummary = {
/**
 * Stable host-local repository identifier.
 */
id: string,
/**
 * Display name of the main repository, shared by its linked worktrees.
 */
name: string,
/**
 * Canonical path used to perform operations.
 */
path: string,
/**
 * Canonical Git repository root.
 */
root: string,
/**
 * Whether this entry is a linked Git worktree rather than the main worktree.
 */
isWorktree: boolean,
/**
 * The configured directory was not present when the catalog was checked.
 */
missing?: boolean,
/**
 * Best-effort matching identity; older servers omit this field.
 */
repositoryIdentity?: RepositoryIdentity,
/**
 * Host-local relationship to linked worktrees, when available.
 */
worktreeFamily?: RepositoryWorktreeFamily,
/**
 * Metadata could not be refreshed; any grouping hints are last-known only.
 */
metadataStale?: boolean, };

export type RepositoriesListResult = {
/**
 * Configured repositories. This is empty when the host has no entries.
 */
repositories: Array<RepositorySummary>, };

export type RepositoriesOpenParams = {
/**
 * Path on the server host to resolve as a Git repository.
 */
path: string, };

export type RepositoriesOpenResult = {
/**
 * Server-owned repository catalog entry.
 */
repository: RepositorySummary,
/**
 * Fresh snapshot computed for the calling client.
 */
snapshot: RepositorySnapshot, };

export type RepositoriesCreateParams = {
/**
 * Existing directory on the server host where the repository folder is created.
 */
parentPath: string,
/**
 * Single folder name for the new repository.
 */
name: string,
/**
 * Optional initial branch name. Git's configured default is used when omitted.
 */
initialBranch?: string | null,
/**
 * Whether to configure Git LFS hooks and filters in the new repository.
 */
initializeLfs: boolean, };

export type RepositoriesCreateResult = {
/**
 * Server-owned repository catalog entry.
 */
repository: RepositorySummary,
/**
 * Fresh snapshot computed for the new repository.
 */
snapshot: RepositorySnapshot, };

export type RepositoriesRemoveParams = {
/**
 * Stable ID from the host's configured repository catalog.
 */
repositoryId: string, };

export type RepositoriesRemoveResult = {
/**
 * Stable ID removed from the host's configured repository catalog.
 */
repositoryId: string, };

export type RepositorySnapshotParams = {
/**
 * Stable ID from the host's configured repository catalog.
 */
repositoryId: string, };

export type RepositorySnapshotResult = {
/**
 * Server-owned repository catalog entry.
 */
repository: RepositorySummary,
/**
 * Fresh repository snapshot.
 */
snapshot: RepositorySnapshot, };

export type RepositoryGraphParams = {
/**
 * Stable ID from the host's configured repository catalog.
 */
repositoryId: string,
/**
 * Commit IDs whose ancestors should be included in the graph.
 */
targetCommits: Array<string>, };

export type RepositoryGraphResult = {
/**
 * Server-owned repository catalog entry.
 */
repository: RepositorySummary,
/**
 * Commits reachable from the requested targets.
 */
commits: Array<CommitInfo>,
/**
 * Graph layout for the returned commits.
 */
graph: CommitGraph, };

export type RepositoriesRefreshParams = {
/**
 * Stable IDs from the host's configured repository catalog.
 */
repositoryIds: Array<string>, };

export type RepositoryRefreshItem = {
/**
 * Stable ID requested by the client.
 */
repositoryId: string,
/**
 * Repository catalog entry on success.
 */
repository?: RepositorySummary,
/**
 * Fresh snapshot on success.
 */
snapshot?: RepositorySnapshot,
/**
 * Per-repository failure on error.
 */
error?: ProtocolError, };

export type RepositoriesRefreshResult = {
/**
 * One independent success or failure item per requested repository ID.
 */
repositories: Array<RepositoryRefreshItem>, };

export type GitStatusParams = {
/**
 * Stable ID from the host's configured repository catalog.
 */
repositoryId: string, };

export type ChangedFile = { path: string, originalPath: string | null, indexStatus: string, worktreeStatus: string, };

export type RepositoryStatus = { currentBranch: string | null, headOid: string | null, ahead: number, behind: number, changedFiles: Array<ChangedFile>, };

export type GitStatusResult = { repository: RepositorySummary, status: RepositoryStatus, };

export type GitPathsParams = {
/**
 * Stable ID from the host's configured repository catalog.
 */
repositoryId: string,
/**
 * Repository-relative paths. An empty list means all working-tree paths.
 */
paths: Array<string>, };

export type GitStageResult = { repository: RepositorySummary, snapshot: RepositorySnapshot, };

export type GitUnstageResult = { repository: RepositorySummary, snapshot: RepositorySnapshot, };

export type GitCommitParams = {
/**
 * Stable ID from the host's configured repository catalog.
 */
repositoryId: string,
/**
 * Explicit shortcut, only when the index has no staged changes.
 */
stageAll?: boolean,
/**
 * The commit title or summary line.
 */
summary: string,
/**
 * Optional commit description following the summary line.
 */
description?: string, };

export type GitCommitResult = { repository: RepositorySummary, snapshot: RepositorySnapshot,
/**
 * Object ID of the newly created commit.
 */
commitHash: string, };

export type GitConflictChoice = "edited" | "ours" | "theirs" | "delete";

export type GitConflictReviewParams = { repositoryId: string, filePath: string, };

export type GitConflictReview = { revision: string, base: string | null, ours: string | null, theirs: string | null, worktree: string | null, binary: boolean, hasOurs: boolean, hasTheirs: boolean, markerSize: number, };

export type GitConflictResolveParams = { repositoryId: string, filePath: string, revision: string, choice: GitConflictChoice, content?: string, };

export type GitHunk = { id: number, header: string, patch: string, };

export type GitHunkPreviewParams = { repositoryId: string, filePath: string, staged: boolean,
/**
 * Optional continuation from the file-content request. A cache miss loads fresh state.
 */
contextId?: string, };

export type GitHunkPreview = { filePath: string, staged: boolean, revision: string,
/**
 * Display-only patch. Mutations accept IDs, never client-supplied patches.
 */
patch: string, hunks: Array<GitHunk>, unavailableReason: string | null, };

export type GitApplyHunksParams = { repositoryId: string, filePath: string, staged: boolean, revision: string, hunkIds: Array<number>, };

export type GitDiscardFile = { path: string, untracked: boolean, revision: string, };

export type GitDiscardParams = { repositoryId: string,
/**
 * Explicit targets from the confirmation preview; empty never means all.
 */
files: Array<GitDiscardFile>, deleteUntracked: boolean, };

export type GitDiscardResult = { completedPaths: Array<string>, remainingPaths: Array<string>, error: string | null, };

export type GitAmendInfo = { headOid: string | null, summary: string, description: string, blockedReason: string | null, };

export type GitAmendParams = { repositoryId: string, expectedHead: string, summary: string, description?: string, };

export type GitRepositoryParams = {
/**
 * Stable ID from the host's configured repository catalog.
 */
repositoryId: string, };

export type GitBranchSyncParams = { repositoryId: string, branchRef: string, expectedOid: string, };

export type GitFetchResult = { repository: RepositorySummary, snapshot: RepositorySnapshot, remote?: string, tagConflicts?: Array<GitTagFetchConflict>, };

export type GitStashBefore = { expectedHead: string, expectedBranch: string | null, };

export type GitPullParams = { repositoryId: string, stashBefore?: GitStashBefore, };

export type GitCommitCheckoutParams = { repositoryId: string, commitHash: string, stashBefore?: GitStashBefore, };

export type GitPullResult = { repository: RepositorySummary, snapshot: RepositorySnapshot,
/**
 * Pull completed, but restoring the temporary stash requires attention.
 */
stashIssue?: string, };

export type GitPushResult = { repository: RepositorySummary, snapshot: RepositorySnapshot, tagError?: string,
/**
 * Local branch rejected because the configured upstream has new commits.
 */
rejectedUpstream?: string, };

export type GitBranchListParams = { repositoryId: string, };

export type GitBranch = { name: string, current: boolean, };

export type GitBranchListResult = { repository: RepositorySummary, branches: Array<GitBranch>, snapshot: RepositorySnapshot, };

export type GitBranchCreateParams = { repositoryId: string,
/**
 * New local branch name.
 */
name: string,
/**
 * Optional starting ref or object ID. Defaults to the current HEAD.
 */
startPoint?: string,
/**
 * Whether to switch to the new branch after creating it.
 */
checkout: boolean, stashBefore?: GitStashBefore, };

export type GitBranchCreateResult = { repository: RepositorySummary, snapshot: RepositorySnapshot, };

export type GitTagCreateParams = { repositoryId: string, name: string,
/**
 * Full commit object ID captured when opening the graph action.
 */
target: string, };

export type GitTagCreateResult = { repository: RepositorySummary, snapshot: RepositorySnapshot, };

export type GitTagDeleteParams = { repositoryId: string, name: string, expectedObjectId: string, };

export type GitTagDeleteResult = { repository: RepositorySummary, snapshot: RepositorySnapshot, };

export type GitTagTargetParams = { repositoryId: string, name: string, expectedObjectId: string, stashBefore?: GitStashBefore, };

export type GitTagMutationResult = { repository: RepositorySummary, snapshot: RepositorySnapshot, };

export type GitTagFetchConflict = { name: string, localObjectId: string, remoteObjectId: string, };

export type GitTagApplyFetchParams = { repositoryId: string, conflicts: Array<GitTagFetchConflict>, };

export type GitTagDetails = { annotated: boolean, message: string | null, tagger: string | null, timestamp: number | null, hasSignature: boolean, };

export type GitBranchSwitchParams = { repositoryId: string, name: string,
/**
 * Attempt to carry local changes across the branch switch.
 */
merge: boolean, stashBefore?: GitStashBefore, };

export type GitBranchSwitchResult = { repository: RepositorySummary, snapshot: RepositorySnapshot, };

export type GitBranchRenameParams = { repositoryId: string, name: string, newName: string, expectedTarget: string, };

export type GitBranchDeleteParams = { repositoryId: string, name: string, expectedTarget: string,
/**
 * Requires an explicit second confirmation after safe deletion is refused.
 */
force: boolean, };

export type DeletedBranch = { name: string, target: string, deletedAtMs: number, worktreePaths: Array<string>, };

export type GitBranchRestoreParams = { repositoryId: string, recovery: DeletedBranch, };

export type GitWorktreeRemoveParams = { repositoryId: string, worktreePath: string, expectedHead: string, expectedBranch: string | null, deleteBranch: boolean,
/**
 * Permits unmerged branch deletion, never forced worktree removal.
 */
forceBranchDeletion: boolean,
/**
 * Save staged, unstaged and untracked changes before non-forced removal.
 */
stashBefore?: boolean, };

export type GitWorktreeCreateParams = { repositoryId: string,
/**
 * A full local or remote branch ref, or a full commit object ID.
 */
source: string,
/**
 * Local tracking branch name, required for remote refs.
 */
name?: string, };

export type GitWorktreeRemoveResult = { branchDeleted: boolean, removedRepositoryIds: Array<string>, warning: string | null, };

export type GitStashPushParams = { repositoryId: string,
/**
 * Optional stash message.
 */
message?: string,
/**
 * Include untracked files in the stash. Defaults to true.
 */
includeUntracked: boolean, };

export type GitStashPushResult = { noChanges?: boolean, repository: RepositorySummary, snapshot: RepositorySnapshot, };

export type GitStashPopParams = { repositoryId: string, };

export type GitStashPopResult = { repository: RepositorySummary, snapshot: RepositorySnapshot, };

export type GitStashTarget = { selector: string, expectedOid: string, };

export type GitStashSelectionSource = "staged" | "unstaged";

export type GitStashPushSelectedParams = { repositoryId: string, source: GitStashSelectionSource, paths: Array<string>, message?: string, };

export type GitStashPushSelectedOutcome = "success" | "noChanges" | "partial";

export type GitStashPushSelectedResult = { repositoryId: string, outcome: GitStashPushSelectedOutcome,
/**
 * Saved entry if one was created, including on partial failure.
 */
stash: StashInfo | null,
/**
 * Safe diagnostic for a partial outcome, never a refresh error.
 */
error: ProtocolError | null, };

export type GitStashTargetParams = { repositoryId: string, target: GitStashTarget, };

export type GitStashBranchParams = { repositoryId: string, target: GitStashTarget, name: string, };

export type GitStashMutationOutcome = "success" | "conflicts" | "partial" | "branchCreatedRestoreFailed";

export type GitStashState = "retained" | "removed";

export type GitStashRestoreOutcome = "notAttempted" | "succeeded" | "conflicts" | "failed";

export type GitStashCreatedBranch = { name: string, switched: boolean, };

export type GitStashMutationResult = { repositoryId: string, target: GitStashTarget, outcome: GitStashMutationOutcome, stashState: GitStashState, restore: GitStashRestoreOutcome, branch: GitStashCreatedBranch | null, error: ProtocolError | null, };

export type GitStashFilesResult = { stash: StashInfo, files: Array<CommitFile>, };

export type GitStashFileDiffParams = { repositoryId: string, target: GitStashTarget, filePath: string, };

export type GitStashFileDiffResult = { diff: CommitFileDiff, };

export type CommitFilesParams = {
/**
 * Stable ID from the host's configured repository catalog.
 */
repositoryId: string,
/**
 * Commit object ID to inspect.
 */
commitHash: string, };

export type CommitFilesResult = {
/**
 * Files changed by the requested commit.
 */
files: Array<CommitFile>, };

export type CommitWorkingTreeFilesParams = { repositoryId: string, commitHash: string, };

export type CommitWorkingTreeFileDiffParams = { repositoryId: string, commitHash: string, filePath: string, };

export type CommitFileDiffParams = {
/**
 * Stable ID from the host's configured repository catalog.
 */
repositoryId: string,
/**
 * Commit object ID to inspect.
 */
commitHash: string,
/**
 * Optional explicit parent; the server may otherwise use the first parent.
 */
parentHash?: string,
/**
 * Repository-relative path to inspect.
 */
filePath: string, };

export type WorkingTreeFileDiffParams = {
/**
 * Stable ID from the host's configured repository catalog.
 */
repositoryId: string,
/**
 * Optional head object ID used as the comparison base.
 */
headHash?: string,
/**
 * Repository-relative path to inspect.
 */
filePath: string,
/**
 * When true, compare HEAD with the index; otherwise compare the index with the working tree.
 */
staged: boolean,
/**
 * Prepare a short-lived hunk continuation while reading file contents.
 */
prepareHunks?: boolean, };

export type FileDiffResult = {
/**
 * Structured file diff payload.
 */
diff: CommitFileDiff,
/**
 * Optional server-owned continuation for the separate hunk-preview request.
 */
hunkContextId?: string,
/**
 * Preview failure does not prevent displaying loaded file contents.
 */
hunkError?: string, };

export type PrefetchCommitFilesParams = {
/**
 * Stable ID from the host's configured repository catalog.
 */
repositoryId: string,
/**
 * Commit IDs to prefetch; servers must enforce `MAX_PREFETCH_COMMIT_HASHES`.
 */
commitHashes: Array<string>, };

export type PrefetchCommitFilesResult = {
/**
 * Whether the server accepted the hint for processing.
 */
accepted: boolean,
/**
 * Number of commit hashes processed; may be less than the supplied hint.
 */
count: number, };

export type PrefetchCommitDiffTarget = {
/**
 * Commit object ID to inspect.
 */
commitHash: string,
/**
 * Optional explicit parent; the server may otherwise use the first parent.
 */
parentHash?: string,
/**
 * Repository-relative path to prefetch.
 */
filePath: string, };

export type PrefetchCommitDiffsParams = {
/**
 * Stable ID from the host's configured repository catalog.
 */
repositoryId: string,
/**
 * Typed diff targets; servers must enforce `MAX_PREFETCH_COMMIT_DIFF_TARGETS`.
 */
targets: Array<PrefetchCommitDiffTarget>, };

export type PrefetchCommitDiffsResult = {
/**
 * Whether the server accepted the hint for processing.
 */
accepted: boolean,
/**
 * Number of targets processed; may be less than the supplied hint.
 */
count: number, };

export type RepositoryInfo = {
/**
 * Path originally used to resolve the repository.
 */
path: string,
/**
 * Canonical Git repository root.
 */
root: string, };

export type RepositorySnapshot = {
/**
 * Path and canonical-root metadata.
 */
info: RepositoryInfo,
/**
 * Current working-tree status.
 */
status: RepositoryStatus,
/**
 * Commits included in the snapshot.
 */
commits: Array<CommitInfo>,
/**
 * Renderable commit graph.
 */
graph: CommitGraph,
/**
 * Local branches, remote branches, and tags.
 */
refs: Array<CommitRef>,
/**
 * Local stash metadata for commits included in the history graph.
 */
stashes: Array<StashInfo>,
/**
 * Git worktrees attached to this repository.
 */
worktrees: Array<WorktreeInfo>,
/**
 * Unexpired GitGui deletions with no current branch of the same name.
 */
deletedBranches?: Array<DeletedBranch>, };

export type CommitInfo = { hash: string, parents: Array<string>, author: string, timestamp: number, message: string, };

export type StashInfo = {
/**
 * Commit object referenced by the stash reflog.
 */
hash: string,
/**
 * Reflog selector such as `stash@{0}`.
 */
selector: string,
/**
 * Original `HEAD` when created. For validated selected-unstaged encoding,
 * this is the synthetic first parent's parent, not the patch baseline.
 */
baseHash: string,
/**
 * The optional index commit created as the stash's second parent.
 */
indexHash: string | null,
/**
 * Branch name recorded in the stash subject, when available.
 */
branch: string | null,
/**
 * User-facing stash message without Git's generated branch prefix.
 */
message: string,
/**
 * Unix timestamp of the stash entry.
 */
timestamp: number, };

export type WorktreeInfo = {
/**
 * Filesystem path used to open this worktree.
 */
path: string,
/**
 * Commit currently checked out in this worktree.
 */
headOid: string | null,
/**
 * Local branch checked out in this worktree, if any.
 */
branch: string | null,
/**
 * Whether this is the worktree represented by the current snapshot.
 */
current: boolean,
/**
 * Older servers omit this field and do not advertise worktree removal.
 */
isMain?: boolean, };

export type CommitGraph = { commits: Array<GraphCommit>, edges: Array<GraphEdge>, width: number, headLane: number | null, };

export type GraphCommit = { hash: string, row: number, lane: number, };

export type GraphEdge = { from: string, to: string, edgeType: GraphEdgeType, };

export type GraphEdgeType = "normal" | "merge";

export type CommitRef = { name: string, shortName: string, target: string,
/**
 * Full upstream ref for a local tracking branch.
 */
upstream?: string,
/**
 * Literal tag object ID before peeling. Omitted for branches and older servers.
 */
objectId?: string, refType: CommitRefType, };

export type CommitRefType = "localBranch" | "remoteBranch" | "tag";

export type CommitFile = { path: string, originalPath: string | null, status: string, };

export type CommitFileDiff = { originalPath: string | null, modifiedPath: string, originalContent: string, modifiedContent: string, isBinary: boolean, message: string | null,
/**
 * Git-generated unified patch for these exact contents. Absent on older
 * servers and for binary or unavailable contents; empty for identical text.
 */
patch?: string,
/**
 * Legacy servers may omit both contents. Current servers return full text.
 */
omittedContent?: OmittedDiffContent, };

export type OmittedDiffContent = { reason: string, maxBytesPerSide: number, maxLinesPerSide: number, maxLineBytes: number, originalPreview: string, modifiedPreview: string, };

export type ProtocolErrorMessage = {
/**
 * Envelope discriminator.
 */
type: "protocol_error",
/**
 * Structured protocol error.
 */
error: ProtocolError, };

