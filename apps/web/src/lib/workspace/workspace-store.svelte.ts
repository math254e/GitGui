/**
 * The root Svelte adapter projects ApplicationWorkspace tabs and the active
 * environment's data. It owns UI selections, pending actions and local drafts.
 * Routes own the displayed URL. The connection runtime owns session lifetime.
 */
import { beforeNavigate, goto } from "$app/navigation";
import { page } from "$app/state";
import { browser } from "$app/environment";
import { toast } from "svelte-sonner";
import { untrack } from "svelte";
import type { GitGuiClient } from "@gitgui/client-runtime";
import { sameRepository, scopedRepositoryKey, type RepositoryTabs, type ScopedRepositoryRef } from "@gitgui/client-runtime/workspace";
import { ApplicationWorkspace, sameHostPath } from "$lib/client-runtime/application-workspace";
import { integrationNames } from "./integration-menu";
import { isUnmerged } from "$lib/client-runtime/file-selection";
import { displayHostPath } from "$lib/display-host-path";
import type {
  ChangedFile,
  CommitFile,
  CommitInfo,
  CommitRef,
  DeletedBranch,
  GitAmendInfo,
  GitApplyHunksParams,
  GitConflictChoice,
  GitDiscardFile,
  GitDiscardResult,
  GitFetchResult,
  GitIntegrationAction,
  GitIntegrationOutcome,
  GitIntegrationRecovery,
  GitIntegrationReview,
  GitIntegrationState,
  GitPullResult,
  GitPushResult,
  GitRewritePushReview,
  GitStashPushResult,
  GitTagDetails,
  GitWorktreeRemoveResult,
  RepositorySnapshot,
  RepositorySummary,
  StashInfo,
  WorktreeInfo,
} from "@gitgui/contracts";
import { type ClientWorkspace, type ClientWorkspaceState } from "$lib/client-runtime";
import { readDesktopBridge } from "$lib/connection/platform";
import type { WebApplicationRuntime, WebApplicationRuntimeState } from "$lib/connection/runtime";
import type { EnvironmentEntryView, EnvironmentRepositoryCatalogView } from "$lib/connection/runtime";
import type { EnvironmentWorkspaceView } from "$lib/connection/environment-workspace";
import type { RepositoryGroup, ScopedRepositorySummary } from "@gitgui/client-runtime/workspace";
import type { GroupedRepository } from "$lib/components/GroupedRepositoriesHome.svelte";
import { repositoryLocations } from "$lib/components/repository-locations";
import { repositoryManagementAvailability, type RepositoryManagementAction } from "$lib/connection/repository-availability";
import { readBranchSwitchMergePreference, readProjectsLocationPreference } from "$lib/preferences";
import { graphRefKey, isCurrentBranchRef } from "$lib/types/branch-visibility";
import { tagName, tagNameError } from "$lib/types/tags";
import { graphTargets } from "$lib/git-graph/targets";
import { parseTagConflicts, type TagFetchReview } from "./tag-sync";
import { removableWorktree } from "./worktree-menu";
import { captureStashActionContext, reconcileSelectedStash } from "./stash-selection";
import { reconcileRepositorySelection } from "./repository-selection";
import { performStashOperation, selectedStashPaths, stashContextIsCurrent, stashMethods, type StashAction, type StashDialog, type StashReceipt } from "./stash-operations";
import type { RepoTab } from "$lib/components/TopMenu.svelte";
import type { ResizablePane } from "$lib/components/ResizablePaneGroup.svelte";
import type {
  CommitMessageDraft,
  WorkingTreeDiffSource,
  WorkingTreeDraftState,
} from "$lib/components/WorkingTreePanel.svelte";
import { formatError, isConnectionError, refusedLocalChanges, summarizeGitError } from "./errors";
import { discardFailureNotice, validateDiscardReceipt } from "./discard-operations";
import {
  persistHiddenGraphRefKeys,
  persistLayoutPreferences,
  readHiddenGraphRefKeys,
  readLayoutPreferences,
} from "./preferences";
import { HOME_ROUTE_ID, NEW_REPOSITORY_ROUTE_ID, scopedRepositoryPath, settingsPath } from "./routes";
import { resolveDeepLinkTarget } from "./deep-links";
import type {
  FilteredGraphView,
  GitActionRequest,
  PendingGitAction,
  RepositoryListItem,
  SelectedGraphItem,
  WorkspaceRepo,
} from "./types";

const initialPrefetchCommitCount = 20;
const sidebarLimits = { default: 230, min: 180, max: 420 };
const detailsLimits = { default: 430, min: 300, max: 620 };

const emptyDraft = (): WorkingTreeDraftState => ({
  normal: { summary: "", description: "" },
  amend: { summary: "", description: "" },
  amendMode: false,
  amendHead: null,
});

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Math.round(value)));

export class WorkspaceStore {
  changeReview = $state.raw<{
    environmentId: string; repositoryId: string; client: GitGuiClient;
    branch: string | null; head: string; count: number;
    operation: "switch" | GitIntegrationAction | "pull"; target: string;
    request: GitActionRequest;
    blocked?: boolean;
  } | null>(null);
  integrationState = $state<GitIntegrationState | null>(null);
  integrationError = $state("");
  integrationRecoveryDialog = $state<{ repositoryId: string; environmentId: string; kind: GitIntegrationState["kind"]; action: "abort" | "skip" } | null>(null);
  rewritePushReview = $state<{ repositoryId: string; environmentId: string; review: GitRewritePushReview } | null>(null);
  rewritePushReviewPending = $state(false);
  private integrationReadSequence = 0;
  private integrationScopeKey: string | null = null;
  get canIntegrate(): boolean { return !this.gitActionPending && (this.client?.serverWelcome.capabilities.includes("git.integration.start") ?? false); }
  get canStartIntegration(): boolean { return !this.gitUiActionPending && (this.client?.serverWelcome.capabilities.includes("git.integration.start") ?? false) && Boolean(this.snapshot?.status.currentBranch && this.snapshot?.status.headOid); }
  get canApplyCommit(): boolean {
    return this.canStartIntegration && !this.integrationError && !this.integrationState &&
      (this.client?.serverWelcome.capabilities.includes("git.integration.commit_actions") ?? false);
  }
  get canRebaseCommit(): boolean { return this.canStartIntegration && (this.client?.serverWelcome.capabilities.includes("git.integration.commit_target") ?? false); }

  async refreshIntegration(): Promise<void> {
    const client = this.client, repositoryId = this.activeRepositoryId, environmentId = this.workspaceState?.environmentId;
    const sequence = ++this.integrationReadSequence;
    if (this.rewritePushReview && (this.rewritePushReview.repositoryId !== repositoryId || this.rewritePushReview.environmentId !== environmentId)) this.rewritePushReview = null;
    const scopeKey = repositoryId && environmentId ? JSON.stringify([environmentId, repositoryId]) : null;
    if (scopeKey !== this.integrationScopeKey) {
      this.integrationScopeKey = scopeKey;
      this.integrationState = null;
      this.integrationError = "";
      this.integrationRecoveryDialog = null;
    }
    if (!client || !repositoryId || !environmentId || !client.serverWelcome.capabilities.includes("git.integration.inspect")) {
      this.integrationState = null; this.integrationError = ""; return;
    }
    try {
      const state = await client.inspectIntegration(repositoryId);
      if (sequence === this.integrationReadSequence && this.client === client && this.activeRepositoryId === repositoryId && this.workspaceState?.environmentId === environmentId) {
        this.integrationState = state;
        if (this.integrationRecoveryDialog && this.integrationRecoveryDialog.kind !== state?.kind) this.integrationRecoveryDialog = null;
        this.integrationError = "";
      }
    } catch (error) {
      if (sequence === this.integrationReadSequence) {
        this.integrationState = null;
        this.integrationRecoveryDialog = null;
        this.integrationError = summarizeGitError(error);
      }
    }
  }

  async openIntegrationReview(targetRef: string, action: GitIntegrationAction, expectedTarget?: string): Promise<void> {
    const client = this.client, repositoryId = this.activeRepositoryId, environmentId = this.workspaceState?.environmentId;
    if (this.blockDuringIntegration()) return;
    if ((action === "cherryPick" || action === "revert") && !this.canApplyCommit) return;
    if (!client || !repositoryId || !environmentId || !this.canStartIntegration || (action === "rebase" && !this.canRebaseCommit) || this.integrationError || this.integrationState) return;
    try {
      const review = await client.reviewIntegration({ repositoryId, targetRef });
      if (this.client === client && this.activeRepositoryId === repositoryId && this.workspaceState?.environmentId === environmentId) {
        if (expectedTarget && review.targetOid !== expectedTarget) throw new Error("The selected branch moved; refresh and try again.");
        if (this.gitActionPending || !this.canStartIntegration || this.integrationError || this.integrationState) return;
        this.startReviewedIntegration(review, action);
      }
    } catch (error) { toast.error("Could not review operation", { description: summarizeGitError(error) }); }
  }

  private startReviewedIntegration(review: GitIntegrationReview, action: GitIntegrationAction): void {
    const inputReview = { ...review };
    this.requestGitAction({ kind: "integration", label: { merge: "Merging", rebase: "Rebasing", cherryPick: "Cherry-picking", revert: "Reverting" }[action],
      protect: { operation: action, target: inputReview.targetRef.replace(/^refs\/(heads|remotes)\//, "") },
      action: (repositoryId, client, stashBefore) => client.startIntegration({
        repositoryId, review: inputReview, action, ...(stashBefore && { autoStash: true }),
      }),
      onApplied: () => this.refreshIntegration(),
      onSucceeded: (value) => this.handleIntegrationOutcome(value as GitIntegrationOutcome),
      onFailed: () => { void this.refreshIntegration(); return false; },
    });
  }

  recoverIntegration(action: GitIntegrationRecovery): void {
    const state = this.integrationState;
    if (!state || state.kind === "unknown" || !this.canIntegrate) return;
    this.requestGitAction({ kind: "integration", label: `${action} ${integrationNames[state.kind].toLowerCase()}`,
      action: (repositoryId, client) => client.recoverIntegration({ repositoryId, kind: state.kind, action }),
      onApplied: () => { void this.refreshIntegration(); },
      onSucceeded: (value) => this.handleIntegrationOutcome(value as GitIntegrationOutcome),
      onFailed: () => { void this.refreshIntegration(); return false; },
    });
  }

  requestIntegrationRecovery(action: GitIntegrationRecovery): void {
    const state = this.integrationState, repositoryId = this.activeRepositoryId, environmentId = this.workspaceState?.environmentId;
    if (!state || state.kind === "unknown" || !repositoryId || !environmentId || !this.canIntegrate || this.integrationError) return;
    if (action === "continue") { if (!state.unresolvedPaths.length) this.recoverIntegration(action); return; }
    if (action === "skip" && state.kind !== "rebase") return;
    this.integrationRecoveryDialog = { repositoryId, environmentId, kind: state.kind, action };
  }

  confirmIntegrationRecovery(): void {
    const dialog = this.integrationRecoveryDialog;
    if (!dialog) return;
    if (dialog.repositoryId !== this.activeRepositoryId || dialog.environmentId !== this.workspaceState?.environmentId || dialog.kind !== this.integrationState?.kind) {
      this.integrationRecoveryDialog = null;
      return;
    }
    if (this.integrationError || !this.canIntegrate) return;
    this.integrationRecoveryDialog = null;
    this.recoverIntegration(dialog.action);
  }

  private handleIntegrationOutcome(outcome: GitIntegrationOutcome): void {
    void this.refreshIntegration();
    if (outcome.stashIssue) {
      toast.warning("Check your saved changes", { description: outcome.stashIssue, duration: 12000 });
      if (!outcome.failure) return;
    }
    if (outcome.failure && outcome.state?.unresolvedPaths.length) toast.warning("Git stopped for conflicts", { description: "Resolve and stage the conflicted files, then continue." });
    else if (outcome.failure) toast.error("Git operation stopped", { description: outcome.failure.stderr || outcome.failure.message });
    else if (outcome.state) toast.warning("Git operation is still in progress");
    else toast.success("Git operation completed");
  }

  async openRewritePushReview(): Promise<void> {
    const client = this.client, repositoryId = this.activeRepositoryId, environmentId = this.workspaceState?.environmentId;
    if (!client || !repositoryId || !environmentId || !this.canIntegrate || this.integrationState || this.integrationError || this.rewritePushReviewPending || !client.serverWelcome.capabilities.includes("git.rewrite_push.execute")) return;
    this.rewritePushReviewPending = true;
    try {
      const review = await client.reviewRewritePush(repositoryId);
      if (this.client === client && this.activeRepositoryId === repositoryId && this.workspaceState?.environmentId === environmentId) this.rewritePushReview = { repositoryId, environmentId, review };
    } catch (error) { toast.error("Could not review push", { description: summarizeGitError(error) }); }
    finally { this.rewritePushReviewPending = false; }
  }

  confirmRewritePush(): void {
    const pending = this.rewritePushReview;
    if (!pending || pending.repositoryId !== this.activeRepositoryId || pending.environmentId !== this.workspaceState?.environmentId || !this.canIntegrate) return;
    const pushReview = { ...pending.review };
    this.rewritePushReview = null;
    this.requestGitAction({ kind: "push", label: "Pushing rewritten branch", successMessage: "Pushed rewritten branch",
      action: (repositoryId, client) => client.pushRewrite({ repositoryId, pushReview }),
    });
  }
  tagFetchReview = $state<TagFetchReview | null>(null);
  private readonly tagDetailsCache = new Map<string, Promise<GitTagDetails>>();
  private tagDetailsEnvironment: string | null = null;
  /* ---------------------------------------------------------------------- */
  /* Connection runtime projection                                            */
  /* ---------------------------------------------------------------------- */

  readonly isDesktop: boolean = false;
  client = $state<GitGuiClient | null>(null);
  workspace = $state<ClientWorkspace | null>(null);
  workspaceState = $state<ClientWorkspaceState | null>(null);
  bootstrapping = $state(false);
  connectionError = $state(false);
  startError = $state("");
  repositoryPathPending = $state(false);
  private pendingCreateEnvironments = $state<Record<string, boolean>>({});
  applicationReady = $state(false);
  private connectionEnvironmentId = $state<string | null>(null);

  /* ---------------------------------------------------------------------- */
  /* Repositories                                                            */
  /* ---------------------------------------------------------------------- */

  repositoryCatalog = $state<RepositorySummary[]>([]);
  applicationTabs = $state<RepositoryTabs>({ tabs: [], activeTabId: null });
  environmentViews = $state<Readonly<Record<string, EnvironmentWorkspaceView>>>({});
  environmentEntries = $state<readonly EnvironmentEntryView[]>([]);
  environmentCatalogs = $state<Readonly<Record<string, EnvironmentRepositoryCatalogView>>>({});
  repositoryGroups = $state<readonly RepositoryGroup<ScopedRepositorySummary>[]>([]);
  openRepos = $state<WorkspaceRepo[]>([]);
  activeRepositoryId = $state<string | null>(null);
  private activeRepositoryKey = $derived(this.connectionEnvironmentId && this.activeRepositoryId
    ? scopedRepositoryKey({ environmentId: this.connectionEnvironmentId, repositoryId: this.activeRepositoryId }) : null);
  stashContextKey = $derived(this.connectionEnvironmentId && this.activeRepositoryId ? `${this.connectionEnvironmentId}:${this.activeRepositoryId}` : null);

  /* ---------------------------------------------------------------------- */
  /* Git actions                                                             */
  /* ---------------------------------------------------------------------- */

  private pendingGitActions = $state.raw<Record<string, { environmentId: string; repositoryId: string; kind: string; label: string }>>({});
  gitAction = $derived(this.activeRepositoryKey ? this.pendingGitActions[this.activeRepositoryKey] ?? null : null);
  // Entries retain their captured client/workspace and drain independently by checkout.
  queuedGitActions = $state<PendingGitAction[]>([]);
  commitDrafts = $state<Record<string, WorkingTreeDraftState>>({});
  amendInfo = $state<GitAmendInfo | null>(null);
  amendLoading = $state(false);

  /* ---------------------------------------------------------------------- */
  /* Graph                                                                   */
  /* ---------------------------------------------------------------------- */

  hiddenGraphRefKeys = $state<Set<string>>(new Set());
  filteredGraphViews = $state<Map<string, FilteredGraphView>>(new Map());
  scrollToCommit = $state<{ id: number; repositoryId: string; hash: string } | null>(null);
  /** The repository whose branch visibility preference is loaded. */
  private loadedBranchVisibilityKey = $state<string | null | undefined>(undefined);

  /* ---------------------------------------------------------------------- */
  /* Layout                                                                  */
  /* ---------------------------------------------------------------------- */

  sidebarWidth = $state(sidebarLimits.default);
  detailsWidth = $state(detailsLimits.default);
  largeScreen = $state(false);

  /* ---------------------------------------------------------------------- */
  /* Dialogs                                                                 */
  /* ---------------------------------------------------------------------- */

  discardDialog = $state<{
    repositoryId: string;
    environmentId: string;
    generation: number;
    files: GitDiscardFile[];
    loading: boolean;
    client: GitGuiClient;
    workspace: ClientWorkspace;
  } | null>(null);
  repositoryPathDialogOpen = $state(false);
  repositoryPathEnvironmentId = $state<string | null>(null);
  stashReview = $state<StashDialog | null>(null);
  repositoryPathValue = $state("");
  repositoryPathError = $state("");
  gitNameDialogKind = $state<"branch" | "renameBranch" | "tag" | "stash" | null>(null);
  gitNameDialogValue = $state("");
  gitNameDialogError = $state("");
  gitNameDialogCheckout = $state(true);
  gitNameDialogContext = $state<{
    repositoryId: string;
    environmentId: string;
    startPoint?: string;
    branch?: CommitRef;
  } | null>(null);
  deleteBranchDialog = $state<{
    repositoryId: string;
    environmentId: string;
    branch: CommitRef;
    force: boolean;
    error: string;
  } | null>(null);
  deleteTagDialog = $state<{
    repositoryId: string;
    environmentId: string;
    tag: CommitRef;
    error: string;
  } | null>(null);
  removeWorktreeDialog = $state<{
    repositoryId: string;
    environmentId: string;
    worktree: WorktreeInfo;
    deleteBranch: boolean;
    forceBranchDeletion: boolean;
    stashBefore: boolean;
    error: string;
  } | null>(null);

  /* ---------------------------------------------------------------------- */
  /* Create repository                                                       */
  /* ---------------------------------------------------------------------- */

  createRepositoryParentPath = $state("");
  createRepositoryEnvironmentId = $state<string | null>(null);
  createRepositoryPending = $derived(Boolean(this.createRepositoryEnvironmentId && this.pendingCreateEnvironments[this.createRepositoryEnvironmentId]));
  createRepositoryName = $state("");
  createRepositoryInitialBranch = $state("");
  createRepositoryInitializeLfs = $state(false);
  createRepositoryError = $state("");
  /** True once the create form has been filled with its defaults. */
  createRepositoryPrepared = $state(false);

  /* ---------------------------------------------------------------------- */
  /* Route state                                                             */
  /* ---------------------------------------------------------------------- */

  currentRouteId = $derived(page.route.id);

  /* ---------------------------------------------------------------------- */
  /* Derived state                                                           */
  /* ---------------------------------------------------------------------- */

  activeRepository = $derived(
    this.openRepos.find((repo) => repo.id === this.activeRepositoryId) ?? null,
  );
  canOpenActiveRepositoryLocally = $derived(this.isDesktop && this.environmentEntries.some(
    (entry) => entry.registration.environmentId === this.workspaceState?.environmentId && entry.registration.target.kind === "primary",
  ));
  snapshot = $derived(this.activeRepository?.snapshot ?? null);
  repositoryDisconnected = $derived(Boolean(this.connectionEnvironmentId) &&
    this.environmentEntries.find((entry) => entry.registration.environmentId === this.connectionEnvironmentId)?.connection.phase !== "connected");
  activeEnvironmentGeneration = $derived.by(() => {
    const view = this.connectionEnvironmentId ? this.environmentViews[this.connectionEnvironmentId] : undefined;
    // Invalidate on loss, then revalidate once replacement capabilities are installed.
    // The stable client briefly carries an offline welcome during activation.
    return view?.welcome ? view.generation : 0;
  });
  repositoryAvailability = $derived.by(() => {
    const id = this.connectionEnvironmentId;
    const entry = this.environmentEntries.find((item) => item.registration.environmentId === id);
    const view = id ? this.environmentViews[id] : undefined;
    const phase = entry?.connection.phase;
    const environmentLabel = entry?.registration.displayName ?? id ?? "Environment";
    const failure = this.activeRepository?.error || view?.error || entry?.connection.lastFailure?.detail;
    if (phase === "offline") return { environmentLabel, title: "Environment offline", detail: failure || "Reconnect to load this repository.", canRetry: true };
    if (phase === "backoff") return {
      environmentLabel, title: "Reconnecting to environment", detail: failure || "The connection will retry automatically.", canRetry: true,
    };
    if (phase === "blocked" || phase === "available" || !entry) return {
      environmentLabel, title: "Environment unavailable", detail: failure || "Connect to this environment to load the repository.", canRetry: Boolean(entry),
    };
    // A restored placeholder has no snapshot until connection and hydration finish.
    if (view?.loading || this.activeRepository?.loading || phase !== "connected") return {
      environmentLabel, title: "Loading repository…", detail: "Waiting for the environment and repository snapshot.", canRetry: false,
    };
    return failure
      ? { environmentLabel, title: "Repository unavailable", detail: failure, canRetry: true }
      : { environmentLabel, title: "Loading repository…", detail: "Waiting for the repository snapshot.", canRetry: false };
  });
  private graphSource = $derived(this.snapshot?.graph);
  private graphSourceRefs = $derived(this.snapshot?.refs ?? []);
  private graphSourceCommits = $derived(this.snapshot?.commits ?? []);
  private graphCurrentBranch = $derived(this.snapshot?.status.currentBranch);
  private graphHeadOid = $derived(this.snapshot?.status.headOid);
  repositoryCanOperate = $derived(Boolean(this.connectionEnvironmentId && this.environmentViews[this.connectionEnvironmentId]?.sessionScopes?.includes("repository:operate")));
  gitActionPending = $derived(this.gitAction !== null || this.repositoryDisconnected || !this.repositoryCanOperate);
  gitUiActionPending = $derived((this.gitAction !== null && this.gitAction.label !== "Merging") || this.repositoryDisconnected || !this.repositoryCanOperate);
  canRenameBranch = $derived(!this.gitUiActionPending && (this.client?.serverWelcome.capabilities.includes("git.branch.rename") ?? false));
  canRestoreBranch = $derived(!this.gitActionPending && (this.client?.serverWelcome.capabilities.includes("git.branch.restore") ?? false));
  canDeleteBranch = $derived(!this.gitUiActionPending && (this.client?.serverWelcome.capabilities.includes("git.branch.delete") ?? false));
  canCreateTag = $derived(!this.gitUiActionPending && (this.client?.serverWelcome.capabilities.includes("git.tag.create") ?? false));
  canDeleteTag = $derived(!this.gitUiActionPending && (this.client?.serverWelcome.capabilities.includes("git.tag.delete") ?? false));
  canCheckoutTag = $derived(!this.gitUiActionPending && (this.client?.serverWelcome.capabilities.includes("git.tag.checkout") ?? false));
  canPushTag = $derived(!this.gitUiActionPending && (this.client?.serverWelcome.capabilities.includes("git.tag.push") ?? false));
  canRemoveWorktree = $derived(!this.gitUiActionPending && (this.client?.serverWelcome.capabilities.includes("git.worktree.remove") ?? false));
  stashCapabilities = $derived({
    selected: this.supportsStash("selected"), apply: this.supportsStash("apply"),
    pop: this.supportsStash("pop"), drop: this.supportsStash("drop"), branch: this.supportsStash("branch"),
  });
  canPopStash = $derived(this.stashCapabilities.pop && Boolean(this.snapshot?.stashes.length));
  commitPending = $derived(
    this.gitAction?.kind === "commit" || this.gitAction?.kind === "amend",
  );
  stageActionRunning = $derived(
    this.gitAction?.kind === "stage" || this.gitAction?.kind === "unstage",
  );
  queuedStageAction = $derived(
    this.queuedGitActions.find(
      (action) =>
        action.repositoryId === this.activeRepositoryId && action.environmentId === this.connectionEnvironmentId &&
        (action.kind === "stage" || action.kind === "unstage"),
    ) ?? null,
  );
  stageQueueWaiting = $derived(
    this.gitAction !== null && this.queuedStageAction !== null && !this.stageActionRunning,
  );
  stageQueueLabel = $derived(this.queuedStageAction?.label ?? null);

  /** Identifies the per-environment, per-repository selection and drafts. */
  sidebarStateKey = $derived(
    this.workspaceState?.environmentId && this.activeRepositoryId
      ? `${this.workspaceState.environmentId}:${this.activeRepositoryId}`
      : null,
  );
  activeCommitDraft = $derived(this.commitDrafts[this.sidebarStateKey ?? ""] ?? emptyDraft());

  private graphFilterFailed = $state(false);
  private graphFilterRetry = $state(0);
  graphVisibilityReady = $derived(
    !this.activeRepositoryId ||
      (this.sidebarStateKey !== null && this.loadedBranchVisibilityKey === this.sidebarStateKey),
  );
  visibleGraphRefs = $derived(
    this.graphSourceRefs.filter(
      (ref) =>
        isCurrentBranchRef(ref, this.graphCurrentBranch) ||
        !this.hiddenGraphRefKeys.has(graphRefKey(ref)),
    ),
  );
  visibleGraphRefKeys = $derived(new Set((this.graphFilterFailed ? this.graphSourceRefs : this.visibleGraphRefs).map(graphRefKey)));
  graphHasHiddenRefs = $derived(
    this.graphSourceRefs.some((ref) =>
      !isCurrentBranchRef(ref, this.graphCurrentBranch) && this.hiddenGraphRefKeys.has(graphRefKey(ref)),
    ),
  );
  graphTargetCommitHashes = $derived(this.graphHasHiddenRefs ? graphTargets(this.graphSourceCommits, [
      ...(this.graphHeadOid ? [this.graphHeadOid] : []),
      ...this.visibleGraphRefs.map((ref) => ref.target),
  ]) : []);
  graphTargetKey = $derived(
    this.activeRepositoryId && this.snapshot
      ? `${this.activeRepositoryId}\0${this.visibleGraphRefs
          .map((ref) => `${graphRefKey(ref)}\0${ref.target}`)
          .join("\0")}\0${this.graphTargetCommitHashes.join("\0")}`
      : null,
  );
  filteredGraphView = $derived(
    this.activeRepositoryKey ? this.filteredGraphViews.get(this.activeRepositoryKey) ?? null : null,
  );
  graphSnapshot = $derived(
    !this.snapshot || !this.graphVisibilityReady
      ? null
      : this.graphFilterFailed ? this.snapshot : {
          ...this.snapshot,
          ...(this.filteredGraphView && this.graphHasHiddenRefs && this.filteredGraphView.sourceGraph === this.snapshot.graph
            ? { commits: this.filteredGraphView.commits, graph: this.filteredGraphView.graph }
            : {}),
          // Badges update immediately while the server prepares filtered lanes.
          refs: this.graphHasHiddenRefs ? this.visibleGraphRefs : this.snapshot.refs,
        },
  );

  selectedGraphItem = $derived(this.activeRepository?.selectedGraphItem ?? null);
  selectedFile = $derived(this.activeRepository?.selectedFile ?? null);
  selectedFileSource = $derived(this.activeRepository?.selectedFileSource ?? "workingTree");
  private comparisonHashes = $state<Record<string, string>>({});
  comparingCommitToWorkingTreeHash = $derived(this.activeRepositoryKey ? this.comparisonHashes[this.activeRepositoryKey] ?? null : null);
  selectedChangePaths = $derived(this.activeRepository?.selectedChangePaths ?? []);
  selectedChangeSource = $derived(this.activeRepository?.selectedChangeSource ?? "workingTree");
  selectedCommit = $derived(
    this.selectedGraphItem?.type === "commit" ? this.selectedGraphItem.commit : null,
  );
  selectedStash = $derived(
    this.selectedGraphItem?.type === "stash" ? this.selectedGraphItem.stash : null,
  );
  comparingCommitToWorkingTree = $derived(this.comparingCommitToWorkingTreeHash === this.selectedCommit?.hash);
  changesSelected = $derived(this.selectedGraphItem?.type === "changes");

  repoTabs = $derived.by<RepoTab[]>(() => {
    const tabs: RepoTab[] = this.applicationTabs.tabs.map((tab) => {
      const view = this.environmentViews[tab.target.environmentId];
      const repository = view?.workspaceState.repositories[tab.target.repositoryId];
      const summary = repository?.repository;
      const entry = this.environmentEntries.find((item) => item.registration.environmentId === tab.target.environmentId);
      const title = summary?.name || tab.target.repositoryId;
      const branch = repository?.snapshot?.status.currentBranch;
      const label = this.isDesktop && entry?.registration.target.kind === "primary" ? "" : entry?.registration.displayName ?? tab.target.environmentId;
      return { id: tab.tabId, title, root: summary?.root || "", isWorktree: summary?.isWorktree ?? false,
        branch: [label, branch && branch !== title ? branch : ""].filter(Boolean).join(" · "), error: repository?.error?.message ?? "" };
    });
    return tabs.map((tab) => {
      const duplicate = tabs.some((other) => other.id !== tab.id && other.title === tab.title && other.branch === tab.branch);
      return duplicate && tab.root ? { ...tab, branch: [tab.branch, displayHostPath(tab.root)].filter(Boolean).join(" · ") } : tab;
    });
  });

  loading = $derived(
    !this.applicationReady || this.bootstrapping ||
      this.workspaceState?.restoring === true ||
      this.workspaceState?.opening === true,
  );

  detailsPane = $derived<ResizablePane>({
    id: "details",
    minWidth: detailsLimits.min,
    maxWidth: detailsLimits.max,
    width: this.detailsWidth,
  });
  graphPanes = $derived<ResizablePane[]>([
    {
      id: "sidebar",
      minWidth: sidebarLimits.min,
      maxWidth: sidebarLimits.max,
      width: this.sidebarWidth,
    },
    {
      id: "graph",
      minWidth: 320,
      flexible: true,
    },
    this.detailsPane,
  ]);
  largeScreenPanes = $derived<ResizablePane[]>(
    this.selectedFile && (this.selectedCommit || this.selectedStash || this.changesSelected)
      ? [
          {
            id: "diff",
            minWidth: 420,
            flexible: true,
          },
          {
            id: "graph",
            minWidth: 0,
            maxWidth: 0,
            width: 0,
          },
          this.detailsPane,
        ]
      : this.graphPanes,
  );

  homeRepositories = $derived<RepositoryListItem[]>(
    this.repositoryCatalog
      .filter((repository) => repository.isWorktree !== true || repository.missing)
      .map((repository) => ({
        repositoryId: repository.id,
        root: repository.root,
        title: this.repositoryTitle(repository),
        missing: repository.missing,
      })),
  );

  groupedHomeRepositories = $derived<GroupedRepository[]>(this.repositoryGroups.map((group) => {
    const families = new Map<string, ScopedRepositorySummary>();
    for (const member of group.members) {
      const key = JSON.stringify([member.ref.environmentId, member.worktreeFamilyKey ?? member.ref.repositoryId]);
      const previous = families.get(key);
      if (!previous || (previous.repository.isWorktree && !member.repository.isWorktree)) families.set(key, member);
    }
    return { groupId: group.key, title: group.members[0]?.repository.name || "Repository",
    locations: [...families.values()].map((member) => {
      const entry = this.environmentEntries.find((candidate) => candidate.registration.environmentId === member.ref.environmentId);
      return { target: member.ref, environmentLabel: entry?.registration.displayName ?? member.ref.environmentId,
        local: this.isDesktop && entry?.registration.target.kind === "primary",
        removeAvailability: this.repositoryActionAvailability(member.ref.environmentId, "remove"),
        environmentStatus: entry?.connection.phase, path: member.repository.root, missing: member.repository.missing };
    }),
  }; }).filter((group) => group.locations.length > 0));

  operationEnvironments = $derived(this.environmentEntries.map((entry) => ({
    id: entry.registration.environmentId, label: entry.registration.displayName,
    primary: this.isDesktop && entry.registration.target.kind === "primary",
    canOpen: this.repositoryActionAvailability(entry.registration.environmentId, "open").allowed,
    openReason: this.repositoryActionAvailability(entry.registration.environmentId, "open").reason,
    canCreate: this.repositoryActionAvailability(entry.registration.environmentId, "create").allowed,
    createReason: this.repositoryActionAvailability(entry.registration.environmentId, "create").reason,
  })));
  homeEnvironmentCatalogs = $derived(this.environmentEntries.map((entry) => {
    const id = entry.registration.environmentId;
    const catalog = this.environmentCatalogs[id];
    return {
      id, label: entry.registration.displayName,
      loading: catalog?.status === "syncing" || (!catalog?.hasSnapshot && !catalog?.error && (entry.connection.phase === "connected" || entry.connection.phase === "connecting")),
      error: catalog?.error || entry.connection.lastFailure?.detail || "",
      connectionStatus: entry.connection.phase,
    };
  }));
  createEnvironmentLabel = $derived(this.environmentEntries.find((entry) => entry.registration.environmentId === this.createRepositoryEnvironmentId)?.registration.displayName ?? "");
  selectedRepositoryActions = $derived({
    open: this.repositoryActionAvailability(this.connectionEnvironmentId, "open"),
    create: this.repositoryActionAvailability(this.connectionEnvironmentId, "create"),
    remove: this.repositoryActionAvailability(this.connectionEnvironmentId, "remove"),
  });
  createAvailability = $derived(this.repositoryActionAvailability(this.createRepositoryEnvironmentId, "create"));
  pathOpenAvailability = $derived(this.repositoryActionAvailability(this.repositoryPathEnvironmentId ?? this.connectionEnvironmentId, "open"));
  canBrowseCreateLocation = $derived(this.isDesktop && this.environmentEntries.some((entry) => entry.registration.environmentId === this.createRepositoryEnvironmentId && entry.registration.target.kind === "primary"));
  activeApplicationTab = $derived(this.applicationTabs.tabs.find((tab) => tab.tabId === this.applicationTabs.activeTabId) ?? null);
  activeRepositoryEnvironments = $derived(this.activeApplicationTab ? repositoryLocations(
    this.repositoryGroups.find((group) => group.members.some((member) => sameRepository(member.ref, this.activeApplicationTab!.target))),
    this.environmentEntries, this.activeApplicationTab.target, this.isDesktop,
  ) : []);

  /* ---------------------------------------------------------------------- */
  /* Internals                                                               */
  /* ---------------------------------------------------------------------- */

  private readonly runtime: WebApplicationRuntime;
  private applicationWorkspace: ApplicationWorkspace | null = null;
  private unsubscribeApplicationWorkspace: (() => void) | null = null;
  private unsubscribeRuntime: (() => void) | null = null;
  private unsubscribeDeepLink: (() => void) | null = null;
  private largeScreenMediaQuery: MediaQueryList | null = null;
  private pendingRepositorySwitch: AbortController | null = null;
  private pendingPathRequest: AbortController | null = null;
  private amendRequest = 0;
  private amendSnapshotGraph: RepositorySnapshot["graph"] | undefined;
  private amendMetadataRevision = 0;
  private amendRefreshGeneration = $state(0);
  private nextScrollCommandId = 0;
  private readonly graphScrollPositions = new Map<string, number>();
  private readonly prefetchedInitialCommits = new Map<string, string>();
  private readonly repositorySelections = new Map<string, WorkspaceRepo>();

  constructor(runtime: WebApplicationRuntime) {
    this.runtime = runtime;
    this.isDesktop = runtime.isDesktop;
    // Browser history and links can navigate without going through store actions.
    if (browser) beforeNavigate(() => this.cancelRepositorySwitch());

    $effect(() => {
      const client = this.client;
      const repositoryId = this.activeRepositoryId;
      // Status-only row reconciliation must not enqueue another lock-taking
      // amend review ahead of the next interactive mutation. Full snapshots and
      // unfiltered metadata observations still revalidate workflow blockers.
      this.amendRefreshGeneration;
      const currentSnapshot = untrack(() => this.snapshot);
      const key = this.sidebarStateKey;
      const request = ++this.amendRequest;
      this.amendInfo = null;
      this.amendLoading = Boolean(client && repositoryId && currentSnapshot && key);
      if (!client || !repositoryId || !currentSnapshot || !key) return;
      void client
        .getAmendInfo(repositoryId)
        .then((info) => {
          if (request === this.amendRequest) this.amendInfo = info;
        })
        .catch((error) => {
          if (request === this.amendRequest) {
            this.amendInfo = {
              headOid: null,
              summary: "",
              description: "",
              blockedReason: summarizeGitError(error),
            };
          }
        })
        .finally(() => {
          if (request === this.amendRequest) this.amendLoading = false;
        });
    });

    $effect(() => {
      // A cached checkout can outlive write access. Dismiss idle reviews
      // while keeping in-flight controls locked until their action settles.
      const unavailable = !this.gitAction && (this.repositoryDisconnected || !this.repositoryCanOperate);
      const environmentId = this.workspaceState?.environmentId ?? null;
      const stale = (scope: ScopedRepositoryRef) => unavailable ||
        scope.environmentId !== environmentId || scope.repositoryId !== this.activeRepositoryId;
      if (this.changeReview && (stale(this.changeReview) || this.changeReview.client !== this.client)) this.changeReview = null;
      if (this.stashReview && stale(this.stashReview.context)) this.stashReview = null;
      if (this.discardDialog && (unavailable || !this.isCurrentDiscard(this.discardDialog))) this.discardDialog = null;
      if (this.gitNameDialogContext && stale(this.gitNameDialogContext)) this.clearGitNameDialog();
      if (this.deleteBranchDialog && stale(this.deleteBranchDialog)) this.deleteBranchDialog = null;
      if (this.deleteTagDialog && stale(this.deleteTagDialog)) this.deleteTagDialog = null;
      if (this.tagFetchReview && stale(this.tagFetchReview)) this.tagFetchReview = null;
      if (this.removeWorktreeDialog && stale(this.removeWorktreeDialog)) this.removeWorktreeDialog = null;
      if (this.integrationRecoveryDialog && stale(this.integrationRecoveryDialog)) this.integrationRecoveryDialog = null;
      if (this.rewritePushReview && stale(this.rewritePushReview)) this.rewritePushReview = null;
      if (environmentId !== this.tagDetailsEnvironment) {
        this.tagDetailsCache.clear();
        this.tagDetailsEnvironment = environmentId;
      }
    });

    $effect(() => {
      const key = this.sidebarStateKey;
      if (key === this.loadedBranchVisibilityKey) {
        return;
      }

      this.hiddenGraphRefKeys = readHiddenGraphRefKeys(key);
      this.loadedBranchVisibilityKey = key;
    });

    $effect(() => {
      const scroll = this.scrollToCommit;
      if (scroll?.repositoryId && scroll.repositoryId !== this.activeRepositoryId) {
        this.scrollToCommit = null;
      }
    });

    $effect(() => {
      const client = this.client;
      const repositoryId = this.activeRepositoryId;
      const scope = this.activeRepositoryKey;
      const key = this.graphTargetKey;
      const sourceGraph = this.graphSource;
      this.graphFilterRetry;
      this.graphFilterFailed = false;
      if (!this.graphVisibilityReady || !this.graphHasHiddenRefs || !client || !repositoryId || !scope || !sourceGraph || !key) return;
      if (this.filteredGraphView?.key === key && this.filteredGraphView.sourceGraph === sourceGraph) return;

      // A filter change or tab switch retires both the result and its retry.
      let current = true;
      const targetCommits = untrack(() => this.graphTargetCommitHashes);
      void client.getRepositoryGraph({ repositoryId, targetCommits }).then((result) => {
        if (!current) return;
        this.filteredGraphViews = new Map(this.filteredGraphViews).set(scope, {
          key, commits: result.commits, graph: result.graph, sourceGraph,
        });
      }).catch((error) => {
        if (!current) return;
        this.graphFilterFailed = true;
        toast.warning("Could not filter history", {
          description: `Showing all refs. ${summarizeGitError(error)}`,
          action: { label: "Retry filter", onClick: () => { if (current) this.graphFilterRetry += 1; } },
        });
      });
      return () => { current = false; };
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Lifecycle                                                               */
  /* ---------------------------------------------------------------------- */

  start(): void {
    this.restoreLayout();
    this.largeScreenMediaQuery = window.matchMedia("(min-width: 1024px)");
    this.largeScreen = this.largeScreenMediaQuery.matches;
    this.largeScreenMediaQuery.addEventListener("change", this.updateLargeScreen);
    this.unsubscribeRuntime = this.runtime.subscribe((state) =>
      this.applyApplicationRuntimeState(state),
    );
    const application = new ApplicationWorkspace(this.runtime, localStorage);
    this.applicationWorkspace = application;
    void application.start().then(() => {
      if (this.applicationWorkspace !== application) return;
      this.applicationReady = true;
      // subscribe publishes the restored tabs immediately. Only that first
      // publication may resume a tab, even if a later one arrives on Home.
      let initial = true;
      this.unsubscribeApplicationWorkspace = application.subscribe((tabs) => {
        this.applicationTabs = tabs;
        this.applyApplicationRuntimeState(this.runtime.state);
        if (!initial) return;
        initial = false;
        if (this.currentRouteId === HOME_ROUTE_ID) void this.navigateToActiveTab(tabs, { replaceState: true });
      });
    }).catch((error) => {
      if (this.applicationWorkspace !== application) return;
      this.applicationReady = true;
      this.startError = formatError(error);
    });
    this.unsubscribeDeepLink = readDesktopBridge()?.onDeepLink((url) => {
      const target = resolveDeepLinkTarget(url);
      if (target) void this.navigateTo(target);
    }) ?? null;
  }

  dispose(): void {
    this.cancelRepositorySwitch();
    this.unsubscribeApplicationWorkspace?.();
    this.unsubscribeApplicationWorkspace = null;
    this.applicationWorkspace?.dispose();
    this.applicationWorkspace = null;
    this.largeScreenMediaQuery?.removeEventListener("change", this.updateLargeScreen);
    this.largeScreenMediaQuery = null;
    this.unsubscribeRuntime?.();
    this.unsubscribeRuntime = null;
    this.unsubscribeDeepLink?.();
    this.unsubscribeDeepLink = null;
  }

  private updateLargeScreen = (event: MediaQueryListEvent): void => {
    this.largeScreen = event.matches;
  };

  /* ---------------------------------------------------------------------- */
  /* Navigation                                                              */
  /* ---------------------------------------------------------------------- */

  /**
   * Navigate to an application path.
   *
   * The query string is preserved so a reload keeps the endpoint the client
   * was started with.
   */
  async navigateTo(path: string, options: { replaceState?: boolean } = {}): Promise<void> {
    this.cancelRepositorySwitch();
    if (!browser) return;
    const target = new URL(path, page.url);
    target.search = page.url.search;
    if (target.pathname === page.url.pathname && target.search === page.url.search) return;
    await goto(`${target.pathname}${target.search}`, options);
  }

  async showStartView(): Promise<void> {
    await this.navigateTo(HOME_ROUTE_ID);
  }

  async showSettingsView(): Promise<void> {
    await this.navigateTo(settingsPath("general"));
  }

  private async navigateToActiveTab(tabs: RepositoryTabs, options?: { replaceState?: boolean }): Promise<void> {
    const target = tabs.tabs.find((tab) => tab.tabId === tabs.activeTabId)?.target;
    if (target) await this.navigateTo(scopedRepositoryPath(target.environmentId, target.repositoryId), options);
  }

  private cancelRepositorySwitch(): void {
    this.pendingRepositorySwitch?.abort();
    if (this.pendingPathRequest && this.pendingPathRequest === this.pendingRepositorySwitch) {
      this.pendingPathRequest = null;
      this.repositoryPathPending = false;
      this.repositoryPathDialogOpen = false;
      this.repositoryPathError = "";
    }
    this.pendingRepositorySwitch = null;
  }

  private beginRepositorySwitch(): AbortController {
    this.cancelRepositorySwitch();
    const request = new AbortController();
    this.pendingRepositorySwitch = request;
    return request;
  }

  /* ---------------------------------------------------------------------- */
  /* Runtime state                                                           */
  /* ---------------------------------------------------------------------- */

  private applyApplicationRuntimeState(state: WebApplicationRuntimeState): void {
    this.environmentViews = state.environmentWorkspaces ?? {};
    this.environmentEntries = state.registry.entries;
    this.environmentCatalogs = state.catalogs;
    this.repositoryGroups = state.repositoryGroups ?? [];
    const environmentId = this.activeApplicationTab?.target.environmentId ?? null;
    const connection = state.registry.entries.find((entry) => entry.registration.environmentId === environmentId)?.connection;
    const view = connection && environmentId ? state.environmentWorkspaces?.[environmentId] : undefined;
    if (this.connectionEnvironmentId !== environmentId) {
      this.stashReview = null;
      this.scrollToCommit = null;
    }
    this.connectionEnvironmentId = environmentId;
    this.client = view?.client ?? null;
    this.workspace = view?.workspace ?? null;
    this.bootstrapping = Boolean(environmentId && (!view || view.loading));
    this.connectionError = connection?.phase === "blocked" || connection?.phase === "offline";
    this.startError = view?.error ?? "";
    this.repositoryCatalog = [...(environmentId ? state.catalogs[environmentId]?.repositories ?? [] : [])];

    // Registrations survive disconnects. Their removal is the signal to
    // release environment-owned drafts, matching the runtime's cache lifetime.
    const registeredEnvironments = new Set(
      state.registry.entries.map((entry) => entry.registration.environmentId),
    );
    this.queuedGitActions = this.queuedGitActions.filter((action) => registeredEnvironments.has(action.environmentId));
    for (const key of Object.keys(this.conflictDrafts)) {
      if (!registeredEnvironments.has(key.slice(0, key.indexOf(":")))) delete this.conflictDrafts[key];
    }
    for (const key of Object.keys(this.commitDrafts)) {
      if (!registeredEnvironments.has(key.slice(0, key.indexOf(":")))) delete this.commitDrafts[key];
    }
    if (view) {
      this.applyWorkspaceState(view.workspaceState);
    } else {
      this.workspaceState = null;
      this.amendSnapshotGraph = undefined;
      this.activeRepositoryId = null;
      this.openRepos = [];
    }
    if (this.discardDialog && !this.isCurrentDiscard(this.discardDialog)) this.discardDialog = null;
    this.pruneClosedTabs(registeredEnvironments);
  }

  private pruneClosedTabs(registered: ReadonlySet<string>): void {
    // The data service can still publish its old targets while a tab change
    // propagates. Only committed tabs on registered hosts retain view state.
    const open = new Set(this.applicationTabs.tabs
      .filter(({ target }) => registered.has(target.environmentId))
      .map(({ target }) => scopedRepositoryKey(target)));
    for (const cache of [this.repositorySelections, this.graphScrollPositions, this.prefetchedInitialCommits]) {
      for (const key of cache.keys()) if (!open.has(key)) cache.delete(key);
    }
    for (const key of Object.keys(this.comparisonHashes)) if (!open.has(key)) delete this.comparisonHashes[key];
    if ([...this.filteredGraphViews.keys()].some((key) => !open.has(key))) {
      this.filteredGraphViews = new Map([...this.filteredGraphViews].filter(([key]) => open.has(key)));
    }
  }

  private applyWorkspaceState(state: ClientWorkspaceState): void {
    const graph = state.activeRepositoryId ? state.repositories[state.activeRepositoryId]?.snapshot?.graph : undefined;
    const metadataRevision = state.activeRepositoryId && this.workspace?.environmentId === state.environmentId
      ? this.workspace.repositoryMetadataRevision?.(state.activeRepositoryId) ?? 0 : 0;
    if (graph !== this.amendSnapshotGraph || metadataRevision !== this.amendMetadataRevision) {
      this.amendSnapshotGraph = graph;
      this.amendMetadataRevision = metadataRevision;
      this.amendRefreshGeneration += 1;
    }
    this.workspaceState = state;
    this.repositoryCatalog = this.mergeRepositoryCatalog(this.repositoryCatalog, state);
    this.activeRepositoryId = state.activeRepositoryId;
    this.openRepos = state.openRepositoryIds.flatMap((repositoryId) => {
      const repositoryState = state.repositories[repositoryId];

      if (!repositoryState) {
        return [];
      }

      const snapshot = repositoryState.snapshot;
      // Abort, skip and external staging can remove conflicts without using this editor.
      if (snapshot) this.forgetConflictDrafts(`${state.environmentId}:${repositoryId}`, snapshot.status.changedFiles);
      const previousRepo = this.repositorySelections.get(scopedRepositoryKey({ environmentId: state.environmentId, repositoryId }));

      return [
        {
          id: repositoryState.repository.id,
          title: this.repositoryTitle(repositoryState.repository),
          root: repositoryState.repository.root,
          isWorktree: repositoryState.repository.isWorktree === true,
          snapshot,
          error: repositoryState.error?.message ?? null,
          loading: repositoryState.loading || repositoryState.refreshing,
          ...reconcileRepositorySelection(previousRepo, snapshot),
        },
      ];
    });
    for (const repository of this.openRepos) {
      this.repositorySelections.set(scopedRepositoryKey({ environmentId: state.environmentId, repositoryId: repository.id }), repository);
    }
    this.prefetchInitialCommitFiles(this.openRepos);

    if (state.error) {
      this.startError = state.error.message;
    }
  }

  private mergeRepositoryCatalog(
    repositories: RepositorySummary[],
    state: ClientWorkspaceState | null,
  ): RepositorySummary[] {
    const merged = new Map(
      repositories
        .filter((repository) => repository.isWorktree !== true || repository.missing)
        .map((repository) => [repository.id, repository]),
    );

    for (const repositoryState of state ? Object.values(state.repositories) : []) {
      if (repositoryState.repository.isWorktree !== true || repositoryState.repository.missing) {
        const catalogEntry = merged.get(repositoryState.repository.id);
        merged.set(repositoryState.repository.id, catalogEntry ?? repositoryState.repository);
      }
    }

    return [...merged.values()];
  }

  repositoryTitle(repository: RepositorySummary): string {
    if (repository.name) {
      return repository.name;
    }

    const normalizedRoot = repository.root.replace(/[\\/]+$/, "");
    const separator = Math.max(normalizedRoot.lastIndexOf("/"), normalizedRoot.lastIndexOf("\\"));
    return normalizedRoot.slice(separator + 1) || repository.root;
  }

  /* ---------------------------------------------------------------------- */
  /* Repository commands                                                     */
  /* ---------------------------------------------------------------------- */

  async retryLocalConnection(): Promise<void> {
    const environmentId = this.connectionEnvironmentId;
    if (this.bootstrapping || !environmentId) return;
    this.connectionError = true;
    this.startError = "Retrying the GitGui connection…";
    try {
      await this.runtime.retry(environmentId);
    } catch (caught) {
      this.startError = formatError(caught);
    }
  }

  async retryEnvironmentCatalog(environmentId: string): Promise<void> {
    const entry = this.environmentEntries.find((item) => item.registration.environmentId === environmentId);
    if (!entry) return;
    try {
      if (entry.connection.phase === "connected") await this.runtime.refreshEnvironmentCatalog(environmentId);
      else await this.runtime.retry(environmentId);
    } catch (error) {
      toast.error(`Could not retry ${entry.registration.displayName}`, { description: formatError(error) });
    }
  }

  async retryActiveRepository(): Promise<void> {
    const environmentId = this.connectionEnvironmentId, repositoryId = this.activeRepositoryId;
    if (!environmentId || !repositoryId) return;
    const entry = this.environmentEntries.find((item) => item.registration.environmentId === environmentId);
    if (!entry) return;
    try {
      if (entry.connection.phase === "connected") {
        await this.runtime.getEnvironmentWorkspace(environmentId)?.workspace.refreshRepository(repositoryId);
      } else await this.runtime.retry(environmentId);
    } catch (error) {
      toast.error(`Could not reload repository on ${entry.registration.displayName}`, { description: formatError(error) });
    }
  }

  async chooseRepository(): Promise<void> {
    if (!this.connectionEnvironmentId) {
      this.startError = this.selectedRepositoryActions.open.reason;
      return;
    }
    await this.chooseRepositoryForEnvironment(this.connectionEnvironmentId);
  }

  async chooseRepositoryForEnvironment(environmentId: string): Promise<void> {
    const availability = this.repositoryActionAvailability(environmentId, "open");
    if (!availability.allowed) { this.startError = availability.reason; return; }
    const entry = this.environmentEntries.find((candidate) => candidate.registration.environmentId === environmentId);
    if (!entry || !this.applicationWorkspace) return;
    if (!this.isDesktop || entry.registration.target.kind !== "primary") {
      this.cancelRepositorySwitch();
      this.repositoryPathEnvironmentId = environmentId;
      this.repositoryPathValue = "";
      this.repositoryPathError = "";
      this.repositoryPathDialogOpen = true;
      return;
    }
    const request = this.beginRepositorySwitch();
    try {
      const path = await this.runtime.pickFolder();
      if (!path || request.signal.aborted) return;
      await this.applicationWorkspace.openPath(environmentId, path, undefined, request.signal);
      if (request.signal.aborted) return;
      await this.navigateToActiveTab(this.applicationWorkspace.state);
    } catch (error) { if (!request.signal.aborted) toast.error("Could not open repository", { description: formatError(error) }); }
    finally { if (this.pendingRepositorySwitch === request) this.pendingRepositorySwitch = null; }
  }

  async openRepository(repositoryId: string): Promise<boolean> {
    const environmentId = this.connectionEnvironmentId;
    return environmentId ? this.openScopedRepository({ environmentId, repositoryId }) : false;
  }

  async removeRepository(repositoryId: string): Promise<void> {
    const environmentId = this.connectionEnvironmentId;
    if (!environmentId) {
      toast.error("Could not remove repository", { description: this.selectedRepositoryActions.remove.reason });
      return;
    }
    await this.removeScopedRepository({ environmentId, repositoryId });
  }

  async moveRepositoryTab(tabId: string, targetId: string, side: "before" | "after"): Promise<void> {
    if (!this.applicationWorkspace) return;
    try { await this.applicationWorkspace.move(tabId, targetId, side); }
    catch (error) { toast.error("Could not reorder repository", { description: formatError(error) }); }
  }

  async switchWorktree(path: string): Promise<void> {
    const source = this.activeApplicationTab;
    if (!source || !this.applicationWorkspace) return;
    const request = this.beginRepositorySwitch();
    try {
      await this.applicationWorkspace.switchPath(source.tabId, path, source.target, request.signal);
      if (request.signal.aborted) return;
      const target = this.applicationWorkspace.state.tabs.find((tab) => tab.tabId === source.tabId)?.target;
      if (target) await this.navigateTo(scopedRepositoryPath(target.environmentId, target.repositoryId));
    } catch (error) { if (!request.signal.aborted) toast.error("Could not switch worktree", { description: formatError(error) }); }
    finally { if (this.pendingRepositorySwitch === request) this.pendingRepositorySwitch = null; }
  }

  async openWorktreeInNewTab(path: string): Promise<void> {
    const source = this.activeApplicationTab;
    if (!source || !this.applicationWorkspace) {
      this.cancelRepositorySwitch();
      return;
    }
    const request = this.beginRepositorySwitch();
    try {
      await this.applicationWorkspace.openPath(source.target.environmentId, path, source, request.signal);
      if (request.signal.aborted) return;
      await this.navigateToActiveTab(this.applicationWorkspace.state);
    } catch (error) { if (!request.signal.aborted) toast.error("Could not open worktree", { description: formatError(error) }); }
    finally { if (this.pendingRepositorySwitch === request) this.pendingRepositorySwitch = null; }
  }

  async openScopedRepository(target: ScopedRepositoryRef, source?: { tabId: string; target: ScopedRepositoryRef }): Promise<boolean> {
    if (!this.applicationWorkspace) return false;
    const request = this.beginRepositorySwitch();
    try {
      await this.applicationWorkspace.open(target, source, request.signal);
      if (request.signal.aborted) return false;
      await this.navigateTo(scopedRepositoryPath(target.environmentId, target.repositoryId));
      return true;
    } catch (error) { if (!request.signal.aborted) toast.error("Could not open repository", { description: formatError(error) }); return false; }
    finally { if (this.pendingRepositorySwitch === request) this.pendingRepositorySwitch = null; }
  }

  async activateRouteRepository(target: ScopedRepositoryRef, signal: AbortSignal): Promise<void> {
    this.cancelRepositorySwitch();
    if (!this.applicationWorkspace) throw new Error("Application workspace is not ready.");
    await this.applicationWorkspace.activate(target, signal);
  }

  async removeScopedRepository(target: ScopedRepositoryRef): Promise<void> {
    const availability = this.repositoryActionAvailability(target.environmentId, "remove");
    if (!availability.allowed) { toast.error("Could not remove repository", { description: availability.reason }); return; }
    this.cancelRepositorySwitch();
    const application = this.applicationWorkspace;
    const data = this.runtime.getEnvironmentWorkspace(target.environmentId);
    if (!application || !data) return;
    const existing = application.state.tabs.find((tab) => sameRepository(tab.target, target));
    let removed = false;
    try {
      await data.client.removeRepository(target.repositoryId);
      removed = true;
      this.forgetRepositoryDrafts(target);
      if (existing) await application.closeIfMatches(existing.tabId, target);
      // The repository route observes the resulting active tab and owns URL
      // replacement. Home/settings must survive a late removal unchanged.
    } catch (error) {
      if (removed) toast.warning("Repository removed; the tab could not be closed", { description: formatError(error) });
      else toast.error("Could not remove repository", { description: formatError(error) });
    } finally { if (removed) void this.runtime.refreshEnvironmentCatalog(target.environmentId); }
  }

  async selectApplicationTab(tabId: string): Promise<void> {
    this.cancelRepositorySwitch();
    if (!this.applicationWorkspace) return;
    try {
      await this.applicationWorkspace.select(tabId);
      const target = this.applicationWorkspace.state.tabs.find((tab) => tab.tabId === tabId)?.target;
      if (target) await this.navigateTo(scopedRepositoryPath(target.environmentId, target.repositoryId));
    } catch (error) { toast.error("Could not select repository", { description: formatError(error) }); }
  }

  async closeApplicationTab(tabId: string): Promise<void> {
    this.cancelRepositorySwitch();
    if (!this.applicationWorkspace) return;
    try {
      await this.applicationWorkspace.close(tabId);
    } catch (error) { toast.error("Could not close repository", { description: formatError(error) }); }
  }

  async switchScopedRepository(target: ScopedRepositoryRef, source: { tabId: string; target: ScopedRepositoryRef }): Promise<void> {
    if (!this.applicationWorkspace) return;
    const request = this.beginRepositorySwitch();
    try {
      await this.applicationWorkspace.switch(source.tabId, target, source.target, request.signal);
      if (request.signal.aborted) return;
      await this.navigateTo(scopedRepositoryPath(target.environmentId, target.repositoryId));
    } catch (error) { if (!request.signal.aborted) toast.error("Could not switch repository", { description: formatError(error) }); }
    finally { if (this.pendingRepositorySwitch === request) this.pendingRepositorySwitch = null; }
  }

  closeRepositoryPathDialog(): void {
    if (this.repositoryPathPending) this.cancelRepositorySwitch();
    this.repositoryPathDialogOpen = false;
    this.repositoryPathError = "";
  }

  async submitRepositoryPath(): Promise<void> {
    if (!this.pathOpenAvailability.allowed) { this.repositoryPathError = this.pathOpenAvailability.reason; return; }
    const path = this.repositoryPathValue.trim();
    if (!path) {
      this.repositoryPathError = "Enter a repository path on the connected host.";
      return;
    }

    const environmentId = this.repositoryPathEnvironmentId;
    if (!environmentId || !this.applicationWorkspace || this.repositoryPathPending) return;
    this.repositoryPathPending = true;
    const request = this.beginRepositorySwitch();
    this.pendingPathRequest = request;
    try {
      await this.applicationWorkspace.openPath(environmentId, path, undefined, request.signal);
      if (request.signal.aborted) return;
      this.repositoryPathDialogOpen = false;
      await this.navigateToActiveTab(this.applicationWorkspace.state);
    } catch (error) { if (!request.signal.aborted) this.repositoryPathError = formatError(error); }
    finally { if (this.pendingPathRequest === request) { this.repositoryPathPending = false; this.pendingPathRequest = null; } if (this.pendingRepositorySwitch === request) this.pendingRepositorySwitch = null; }
  }

  /* ---------------------------------------------------------------------- */
  /* Create repository                                                       */
  /* ---------------------------------------------------------------------- */

  /**
   * Reset the create form to its defaults.
   *
   * The form is prepared before the page is shown, so the default project
   * location is already in place when the page appears.
   */
  prepareCreateRepository(environmentId?: string): void {
    const registered = (id: string | null | undefined) => this.environmentEntries.some((entry) => entry.registration.environmentId === id) ? id : undefined;
    this.createRepositoryEnvironmentId = environmentId ?? registered(this.connectionEnvironmentId) ?? registered(this.runtime.state.registry.selectedEnvironmentId)
      ?? this.operationEnvironments.find((entry) => entry.primary)?.id ?? this.operationEnvironments[0]?.id ?? null;
    this.createRepositoryParentPath = this.canBrowseCreateLocation ? readProjectsLocationPreference() : "";
    this.createRepositoryName = "";
    this.createRepositoryInitialBranch = "";
    this.createRepositoryInitializeLfs = false;
    this.createRepositoryError = !this.createRepositoryEnvironmentId ? "No environment is available. Add a connection before creating a repository." : "";
    this.createRepositoryPrepared = true;
  }

  async beginCreateRepository(environmentId?: string): Promise<void> {
    this.cancelRepositorySwitch();
    this.prepareCreateRepository(environmentId);
    await this.navigateTo(NEW_REPOSITORY_ROUTE_ID);
  }

  async submitCreateRepository(): Promise<void> {
    if (!this.createAvailability.allowed) { this.createRepositoryError = this.createAvailability.reason; return; }
    const name = this.createRepositoryName.trim();
    if (!name) {
      this.createRepositoryError = "Enter a repository name to continue.";
      return;
    }
    if (name === "." || name === ".." || /[\\/:]/.test(name)) {
      this.createRepositoryError = "Use a single folder name without slashes or a drive prefix.";
      return;
    }

    this.createRepositoryError = "";
    const environmentId = this.createRepositoryEnvironmentId;
    if (!environmentId) return;
    if (!this.applicationWorkspace || !this.applicationReady) {
      this.createRepositoryError = "The workspace is still starting. Try again when it is ready.";
      return;
    }
    if (this.createRepositoryPending) return;
    this.pendingCreateEnvironments[environmentId] = true;
    const request = this.beginRepositorySwitch();
    try {
      const opened = await this.applicationWorkspace.create(environmentId, this.createRepositoryParentPath.trim(), name, {
        ...(this.createRepositoryInitialBranch.trim() ? { initialBranch: this.createRepositoryInitialBranch.trim() } : {}),
        initializeLfs: this.createRepositoryInitializeLfs,
      }, request.signal);
      if (!opened || request.signal.aborted) { if (!opened) toast.success("Repository created", { description: "Open it from Repositories when you are ready." }); return; }
      await this.navigateToActiveTab(this.applicationWorkspace.state);
    } catch (error) {
      if (!request.signal.aborted) this.createRepositoryError = formatError(error);
      else toast.warning("Could not confirm repository creation", { description: "Check Repositories on the selected environment before retrying." });
    }
    finally { delete this.pendingCreateEnvironments[environmentId]; if (this.pendingRepositorySwitch === request) this.pendingRepositorySwitch = null; }
  }

  async browseCreateRepositoryLocation(): Promise<void> {
    if (!this.createAvailability.allowed) { this.createRepositoryError = this.createAvailability.reason; return; }
    if (!this.canBrowseCreateLocation) {
      return;
    }

    try {
      const selectedPath = await this.runtime.pickFolder();
      if (typeof selectedPath === "string") {
        this.createRepositoryParentPath = selectedPath;
        this.createRepositoryError = "";
      }
    } catch (caught) {
      this.createRepositoryError = formatError(caught);
    }
  }

  async closeCreateRepositoryView(): Promise<void> {
    if (!this.createRepositoryPending) {
      this.createRepositoryError = "";
      this.createRepositoryPrepared = false;
      await this.showStartView();
    }
  }

  repositoryActionAvailability(environmentId: string | null, action: RepositoryManagementAction) {
    const entry = this.environmentEntries.find((candidate) => candidate.registration.environmentId === environmentId);
    if (!entry) return { allowed: false, reason: "The selected environment is unavailable. Return to Repositories and choose a connection." };
    const view = environmentId ? this.environmentViews[environmentId] : undefined;
    return repositoryManagementAvailability(action, entry?.connection.phase === "connected", view?.sessionScopes, view?.welcome?.capabilities);
  }

  /* ---------------------------------------------------------------------- */
  /* Selection                                                               */
  /* ---------------------------------------------------------------------- */

  private updateActiveRepository(update: (repo: WorkspaceRepo) => WorkspaceRepo): void {
    if (!this.activeRepositoryId) {
      return;
    }

    this.openRepos = this.openRepos.map((repo) =>
      repo.id === this.activeRepositoryId ? update(repo) : repo,
    );
    if (this.activeRepositoryKey && this.activeRepository) {
      this.repositorySelections.set(this.activeRepositoryKey, this.activeRepository);
    }
  }

  selectCommit(commit: CommitInfo): void {
    this.selectGraphItem({ type: "commit", commit });
  }

  private selectGraphItem(selectedGraphItem: SelectedGraphItem): void {
    this.setComparisonHash(null);
    this.updateActiveRepository((repo) => ({
      ...repo,
      selectedGraphItem,
      selectedFile: null,
      selectedFileSource: null,
      selectedChangePaths: [],
      selectedChangeSource: null,
    }));
  }

  compareCommitToWorkingTree(commit: CommitInfo): void {
    this.selectCommit(commit);
    this.setComparisonHash(commit.hash);
  }

  reconcileComparisonFiles(hash: string, files: readonly CommitFile[]): void {
    const selected = this.selectedFile;
    if (!selected || !this.comparingCommitToWorkingTree || this.selectedCommit?.hash !== hash) return;
    const current = files.find((file) => file.path === selected.path);
    if (!current) this.closeDiff();
    else if (current.status !== selected.status || current.originalPath !== selected.originalPath) {
      this.selectFile(current, "commitWorkingTree");
    }
  }

  private setComparisonHash(hash: string | null): void {
    const key = this.activeRepositoryKey;
    if (!key) return;
    if (hash === null) delete this.comparisonHashes[key];
    else this.comparisonHashes[key] = hash;
  }

  /** Sidebar and graph share a real stash selection, never a fabricated commit. */
  selectStash(stash: StashInfo): void {
    const selected = reconcileSelectedStash(stash, this.snapshot?.stashes ?? []);
    if (selected) this.selectGraphItem({ type: "stash", stash: selected });
  }

  selectRef(ref: CommitRef): void {
    const commit = this.snapshot?.commits.find((candidate) => candidate.hash === ref.target);
    if (commit && this.activeRepositoryId) {
      if (ref.refType === "tag" && this.hiddenGraphRefKeys.has(graphRefKey(ref))) this.toggleGraphRefs([ref], true);
      this.scrollToCommit = {
        id: ++this.nextScrollCommandId,
        repositoryId: this.activeRepositoryId,
        hash: commit.hash,
      };
      this.selectCommit(commit);
    }
  }

  selectChanges(): void {
    this.selectGraphItem({ type: "changes" });
  }

  selectFile(file: CommitFile, source: WorkingTreeDiffSource = "workingTree"): void {
    this.updateActiveRepository((repo) => ({
      ...repo,
      selectedFile: file,
      selectedFileSource: source,
      selectedChangeSource:
        repo.selectedGraphItem?.type === "changes" ? source : repo.selectedChangeSource,
    }));
  }

  selectChangePaths(paths: string[], source: WorkingTreeDiffSource): void {
    this.updateActiveRepository((repo) => ({
      ...repo,
      selectedChangePaths: paths,
      selectedChangeSource: source,
    }));
  }

  closeDiff(): void {
    this.updateActiveRepository((repo) => ({
      ...repo,
      selectedFile: null,
      selectedFileSource: null,
      selectedChangePaths: [],
      selectedChangeSource: null,
    }));
  }

  /* ---------------------------------------------------------------------- */
  /* Graph visibility and scrolling                                          */
  /* ---------------------------------------------------------------------- */

  toggleGraphRefs(refs: CommitRef[], visible: boolean): void {
    const nextHidden = new Set(this.graphFilterFailed ? [] : this.hiddenGraphRefKeys);
    if (this.graphFilterFailed) this.graphFilterRetry += 1;
    const currentBranch = this.snapshot?.status.currentBranch;

    for (const ref of refs) {
      if (visible || isCurrentBranchRef(ref, currentBranch)) {
        nextHidden.delete(graphRefKey(ref));
      } else {
        nextHidden.add(graphRefKey(ref));
      }
    }

    this.hiddenGraphRefKeys = nextHidden;
    persistHiddenGraphRefKeys(this.sidebarStateKey, nextHidden);
  }

  rememberGraphScrollTop(repositoryId: string, scrollTop: number): void {
    const key = this.repositoryStateKey(repositoryId);
    if (this.repositorySelections.has(key)) this.graphScrollPositions.set(key, scrollTop);
  }

  graphScrollTopFor(repositoryId: string): number {
    return this.graphScrollPositions.get(this.repositoryStateKey(repositoryId)) ?? 0;
  }

  private repositoryStateKey(repositoryId: string): string {
    return this.connectionEnvironmentId
      ? scopedRepositoryKey({ environmentId: this.connectionEnvironmentId, repositoryId })
      : repositoryId;
  }

  finishScrollToCommit(commandId: number): void {
    if (this.scrollToCommit?.id === commandId) {
      this.scrollToCommit = null;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Prefetching                                                             */
  /* ---------------------------------------------------------------------- */

  private prefetchInitialCommitFiles(repos: WorkspaceRepo[]): void {
    for (const repo of repos) {
      if (!repo.snapshot || !this.workspace) {
        continue;
      }

      const commitHashes = repo.snapshot.commits
        .slice(0, initialPrefetchCommitCount)
        .map((commit) => commit.hash);

      if (!commitHashes.length) {
        continue;
      }

      const signature = commitHashes.join(":");

      const key = this.repositoryStateKey(repo.id);
      if (this.prefetchedInitialCommits.get(key) === signature) {
        continue;
      }

      this.prefetchedInitialCommits.set(key, signature);
      void this.workspace.prefetchCommitFiles(repo.id, commitHashes).catch(() => {
        if (this.prefetchedInitialCommits.get(key) === signature) this.prefetchedInitialCommits.delete(key);
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Git actions                                                             */
  /* ---------------------------------------------------------------------- */

  private blockDuringIntegration(): boolean {
    const kind = this.integrationState?.kind ?? (this.gitAction?.label === "Merging" ? "merge" : null);
    if (!kind) return false;
    const label = integrationNames[kind];
    toast.warning(`${label} in progress`, { description: kind === "unknown"
      ? "Resolve outstanding conflicts or finish the current Git operation first."
      : `Finish or abort the ${label.toLowerCase()} before running this action.` });
    return true;
  }

  confirmChangeReview(stash: boolean): void {
    const review = this.changeReview;
    if (!review) return;
    this.changeReview = null;
    if (this.client !== review.client || review.repositoryId !== this.activeRepositoryId ||
      review.environmentId !== this.connectionEnvironmentId || this.snapshot?.status.headOid !== review.head ||
      this.snapshot.status.currentBranch !== review.branch || this.gitActionPending) {
      toast.warning("The checkout changed. Review your changes and try again.");
      return;
    }
    if (this.blockDuringIntegration()) return;
    const { request } = review;
    if (!stash) {
      if (review.operation !== "switch" || review.blocked || !this.workspace) return;
      void this.runGitAction({ ...request, client: review.client, workspace: this.workspace,
        repositoryId: review.repositoryId, environmentId: review.environmentId });
      return;
    }
    const stashBefore = { expectedHead: review.head, expectedBranch: review.branch };
    this.requestGitAction({
      ...request, protect: undefined,
      action: (repositoryId, client) => request.action(repositoryId, client, stashBefore),
    });
  }

  private requestGitAction(request: GitActionRequest, queueWhenBusy = false): void {
    if (["switchBranch", "pull", "checkoutTag", "amend", "stash"].includes(request.kind) && this.blockDuringIntegration()) return;
    if (this.repositoryDisconnected || !this.repositoryCanOperate) return;
    const repositoryId = this.activeRepositoryId;
    const client = this.client, workspace = this.workspace, environmentId = this.connectionEnvironmentId;
    if (!repositoryId || !client || !workspace || !environmentId) {
      return;
    }

    if (this.gitAction) {
      if (this.gitAction.label === "Merging") { this.blockDuringIntegration(); return; }
      if (queueWhenBusy) {
        this.queuedGitActions = [...this.queuedGitActions, { ...request, repositoryId, environmentId, client, workspace }];
      }
      return;
    }

    const status = this.snapshot?.status;
    if (request.protect && status?.headOid && status.changedFiles.length &&
        client.serverWelcome.capabilities.includes("git.stash_before")) {
      this.changeReview = {
        ...request.protect, request, repositoryId, environmentId, client,
        head: status.headOid, branch: status.currentBranch, count: new Set(status.changedFiles.map((file) => file.path)).size,
      };
      return;
    }
    void this.runGitAction({ ...request, repositoryId, environmentId, client, workspace });
  }

  private async runGitAction(request: PendingGitAction): Promise<void> {
    const workspace = request.workspace;
    const action = this.beginGitAction(request, request.kind, request.label);

    const source = this.snapshot?.status;
    let applied = false;
    let mutationResult: unknown;
    try {
      mutationResult = await request.action(request.repositoryId, request.client);
      applied = true;
      if (request.affectedPaths?.length) workspace.invalidateFileContent(request.repositoryId, request.affectedPaths);
      await request.onApplied?.(mutationResult);
      const refreshedState = await this.refreshAfterMutation(workspace, request.repositoryId, request.kind, mutationResult);
      // End pending UI before publishing the result, including custom toasts.
      this.releaseGitAction(action);
      const conflicts = this.hasUnmergedFiles(request.repositoryId, refreshedState);
      if (conflicts && ["switchBranch", "integration", "pull"].includes(request.kind) &&
          this.activeRepositoryId === request.repositoryId && this.connectionEnvironmentId === request.environmentId) this.selectChanges();
      if (request.kind === "switchBranch" && conflicts) {
        toast.warning("Switched with conflicts", { description: "Resolve the highlighted conflicts." });
      } else if (request.onSucceeded) {
        request.onSucceeded(mutationResult);
      } else if (request.successMessage) {
        toast.success(request.successMessage);
      }
    } catch (caught) {
      const details = typeof caught === "object" && caught && "details" in caught ? caught.details : null;
      const serverApplied =
        typeof details === "object" &&
        details &&
        "mutationSucceeded" in details &&
        details.mutationSucceeded === true;
      if (serverApplied && request.kind === "deleteBranch") {
        // Deletion can commit before checkout detection or config cleanup
        // reports a warning. Fetch the recovery entry without replaying it.
        try {
          await this.refreshAfterMutation(workspace, request.repositoryId, request.kind);
          this.releaseGitAction(action);
          toast.warning("Branch deletion needs attention", { description: formatError(caught), duration: 15000 });
          return;
        } catch {
          // The existing refresh-only retry preserves the server's warning.
        }
      }
      if (applied || serverApplied) {
        if (!applied) {
          if (request.affectedPaths?.length) workspace.invalidateFileContent(request.repositoryId, request.affectedPaths);
          await request.onApplied?.();
        }
        this.releaseGitAction(action);
        if ((request.kind === "integration" && mutationResult) ||
            (request.kind === "pull" && (mutationResult as GitPullResult | undefined)?.stashIssue)) {
          request.onSucceeded?.(mutationResult);
        }
        toast.warning("Could not refresh after the operation", {
          description: summarizeGitError(caught),
          action: {
            label: "Retry refresh",
            onClick: () => {
              void this.refreshAfterMutation(workspace, request.repositoryId, request.kind).catch((error) =>
                toast.error("Refresh failed", { description: summarizeGitError(error) }),
              );
            },
          },
        });
      } else {
        const refreshed = await workspace.refreshRepository(request.repositoryId).catch(() => undefined);
        this.releaseGitAction(action);
        const current = this.activeRepositoryId === request.repositoryId &&
          this.connectionEnvironmentId === request.environmentId && this.client === request.client;
        const status = refreshed?.repositories[request.repositoryId]?.snapshot?.status;
        if (current && request.protect && refusedLocalChanges(caught) &&
            !this.integrationState && !this.integrationError && !refreshed?.repositories[request.repositoryId]?.error &&
            request.client.serverWelcome.capabilities.includes("git.stash_before") &&
            status?.headOid && status.headOid === source?.headOid && status.currentBranch === source.currentBranch &&
            status.changedFiles.length && !status.changedFiles.some(isUnmerged) && !this.changeReview) {
          this.changeReview = {
            ...request.protect, request, repositoryId: request.repositoryId, environmentId: request.environmentId,
            client: request.client, head: status.headOid, branch: status.currentBranch, blocked: request.protect.operation === "switch",
            count: new Set(status.changedFiles.map((file) => file.path)).size,
          };
        } else if (current && request.kind === "pull" && refreshed && this.hasUnmergedFiles(request.repositoryId, refreshed)) {
          this.selectChanges();
          await this.refreshIntegration();
          if (this.integrationState?.kind === "merge" || this.integrationState?.kind === "rebase") {
            toast.warning("Pull stopped for conflicts", { description: "Resolve and stage the highlighted files, then continue." });
          } else {
            toast.warning("Check your local changes", { description: formatError(caught), duration: 12000 });
          }
        } else if (!request.onFailed?.(caught)) {
          toast.error(`${request.label} failed`, { description: summarizeGitError(caught) });
        }
      }
    } finally {
      this.releaseGitAction(action);
      this.runNextGitAction(request);
    }
  }

  private beginGitAction(context: ScopedRepositoryRef, kind: string, label: string) {
    const action = { environmentId: context.environmentId, repositoryId: context.repositoryId, kind, label };
    this.pendingGitActions = { ...this.pendingGitActions, [scopedRepositoryKey(context)]: action };
    return action;
  }

  private releaseGitAction(action: NonNullable<WorkspaceStore["gitAction"]>): void {
    const key = scopedRepositoryKey(action);
    if (this.pendingGitActions[key] !== action) return;
    const next = { ...this.pendingGitActions };
    delete next[key];
    this.pendingGitActions = next;
  }

  private runNextGitAction(context: ScopedRepositoryRef): void {
    if (this.pendingGitActions[scopedRepositoryKey(context)]) return;
    const index = this.queuedGitActions.findIndex((action) => sameRepository(action, context));
    if (index < 0) return;
    const next = this.queuedGitActions[index];
    this.queuedGitActions = this.queuedGitActions.filter((_, position) => position !== index);
    void this.runGitAction(next);
  }

  private async refreshAfterMutation(
    workspace: ClientWorkspace,
    repositoryId: string,
    kind?: GitActionRequest["kind"],
    mutationResult?: unknown,
  ): Promise<ClientWorkspaceState> {
    const state = isMutationSnapshotResult(mutationResult, repositoryId)
      ? await workspace.applyMutationSnapshot(repositoryId, mutationResult.repository, mutationResult.snapshot)
      : kind === "stage" || kind === "unstage"
        ? await workspace.refreshRepositoryStatus(repositoryId)
        : await workspace.refreshRepository(repositoryId);
    const repository = state.repositories[repositoryId];
    if (repository?.error) throw new Error(repository.error.message);
    return state;
  }

  private hasUnmergedFiles(repositoryId: string, state: ClientWorkspaceState): boolean {
    const snapshot = state.repositories[repositoryId]?.snapshot;
    return (
      snapshot?.status.changedFiles.some(isUnmerged) ?? false
    );
  }

  changeCommitDraft(draft: WorkingTreeDraftState): void {
    if (this.sidebarStateKey) this.commitDrafts[this.sidebarStateKey] = draft;
  }

  toggleAmend(enabled: boolean): void {
    const key = this.sidebarStateKey;
    if (!key) return;
    const draft = this.commitDrafts[key] ?? emptyDraft();
    if (!enabled) {
      this.commitDrafts[key] = { ...draft, amendMode: false };
      return;
    }
    if (!this.amendInfo?.headOid || this.amendInfo.blockedReason || this.amendLoading) return;
    this.commitDrafts[key] = {
      ...draft,
      amendMode: true,
      amendHead: this.amendInfo.headOid,
      amend:
        draft.amendHead === this.amendInfo.headOid
          ? draft.amend
          : { summary: this.amendInfo.summary, description: this.amendInfo.description },
    };
  }

  switchBranch(branchName: string): void {
    this.requestGitAction({
      kind: "switchBranch",
      label: `Switching to ${branchName}`,
      successMessage: `Switched to ${branchName}`,
      protect: { operation: "switch", target: branchName },
      action: (repositoryId, client, stashBefore) =>
        client.switchBranch({
          repositoryId,
          name: branchName,
          merge: !stashBefore && readBranchSwitchMergePreference(),
          ...(stashBefore && { stashBefore }),
        }),
    });
  }

  checkoutCommit(commit: CommitInfo): void {
    const client = this.client;
    if (!client?.serverWelcome.capabilities.includes("git.commit.checkout") || this.gitActionPending || !this.activeRepositoryId || this.blockDuringIntegration()) return;
    this.requestGitAction({ kind: "switchBranch", label: "Checking out commit",
      successMessage: `Checked out ${commit.hash.slice(0, 8)} (detached HEAD)`,
      protect: { operation: "switch", target: commit.hash.slice(0, 10) },
      action: (repositoryId, activeClient, stashBefore) => activeClient.checkoutCommit({ repositoryId, commitHash: commit.hash, ...(stashBefore && { stashBefore }) }) });
  }

  fetchRepository(): void {
    const client = this.client, repositoryId = this.activeRepositoryId, environmentId = this.workspaceState?.environmentId;
    if (!client || !repositoryId || !environmentId) return;
    const environment = this.environmentEntries.find((entry) => entry.registration.environmentId === environmentId);
    const source = `${this.activeRepository?.root || repositoryId} on ${environment?.registration.displayName || environmentId}`;
    this.requestGitAction({
      kind: "fetch",
      label: "Fetching",
      action: (repositoryId) => client.fetch(repositoryId),
      onSucceeded: (result) => {
        const receipt = result as GitFetchResult;
        const conflicts = parseTagConflicts(receipt.tagConflicts);
        if (conflicts === null) { toast.warning("Fetch completed; tag conflict details were invalid"); return; }
        if (!conflicts.length) { toast.success("Fetched branches and tags"); return; }
        if (repositoryId !== this.activeRepositoryId || environmentId !== this.workspaceState?.environmentId ||
            client !== this.client || this.repositoryDisconnected || !this.repositoryCanOperate) {
          toast.warning(`Fetch kept ${conflicts.length} conflicting local ${conflicts.length === 1 ? "tag" : "tags"}`, {
            description: `Fetch again in ${source} to review the skipped updates.`,
          });
          return;
        }
        this.tagFetchReview = { repositoryId, environmentId, remote: receipt.remote ?? "remote", conflicts, selectedNames: new Set(conflicts.map((conflict) => conflict.name)), error: "" };
      },
    });
  }

  pullRepository(expectedBranch?: string): void {
    if (expectedBranch && this.snapshot?.status.currentBranch !== expectedBranch) {
      toast.error("The current branch changed. Open the menu again.");
      return;
    }
    this.requestGitAction({
      kind: "pull",
      label: "Pulling",
      onSucceeded: (result) => {
        const issue = (result as GitPullResult | undefined)?.stashIssue;
        if (issue) toast.warning("Pulled changes. Check your stash", { description: issue, duration: 12000 });
        else toast.success("Pulled from remote");
      },
      protect: { operation: "pull", target: this.snapshot?.status.currentBranch ?? "HEAD" },
      action: (repositoryId, client, stashBefore) => stashBefore ? client.pull(repositoryId, stashBefore) : client.pull(repositoryId),
      onFailed: () => { void this.refreshIntegration(); return false; },
    });
  }

  pullSelectedBranch(branch: CommitRef): void {
    this.syncSelectedBranch("pull", branch);
  }

  pushSelectedBranch(branch: CommitRef): void {
    this.syncSelectedBranch("push", branch);
  }

  private syncSelectedBranch(kind: "pull" | "push", branch: CommitRef): void {
    if (kind === "pull" && this.blockDuringIntegration()) return;
    if (!this.branchSyncTargetIsCurrent(branch)) return;
    if (branch.shortName === this.snapshot?.status.currentBranch) {
      if (kind === "pull") this.pullRepository(branch.shortName);
      else this.pushRepository(branch.shortName);
      return;
    }
    const client = this.client;
    if (!client) return;
    if (!client.serverWelcome.capabilities.includes(`git.branch.${kind}`)) {
      toast.error(`This server cannot ${kind} a different branch.`);
      return;
    }
    const verb = kind === "pull" ? "Pull" : "Push";
    const target = { branchRef: branch.name, expectedOid: branch.target };
    this.requestGitAction({
      kind, label: `${verb}ing ${branch.shortName}`, successMessage: `${verb}ed ${branch.shortName}`,
      action: (repositoryId, activeClient) => kind === "pull"
        ? activeClient.pullBranch({ repositoryId, ...target })
        : activeClient.pushBranch({ repositoryId, ...target }),
    });
  }

  private branchSyncTargetIsCurrent(branch: CommitRef): boolean {
    if (branch.refType !== "localBranch" || !this.snapshot?.refs.some((ref) => ref.refType === "localBranch" && ref.name === branch.name && ref.target === branch.target)) {
      toast.error("The selected branch changed. Open the menu again.");
      return false;
    }
    return true;
  }

  pushRepository(expectedBranch?: string): void {
    if (expectedBranch && this.snapshot?.status.currentBranch !== expectedBranch) {
      toast.error("The current branch changed. Open the menu again.");
      return;
    }
    const repositoryId = this.activeRepositoryId, client = this.client;
    const environmentId = this.connectionEnvironmentId;
    this.requestGitAction({
      kind: "push",
      label: "Pushing",
      action: (repositoryId, client) => client.push(repositoryId),
      onSucceeded: (result) => {
        const receipt = result as GitPushResult;
        const branch = receipt.rejectedUpstream;
        if (branch) {
          toast.warning(`Push to the upstream of ${branch} was rejected`, {
            description: receipt.tagError,
            duration: 12000,
            action: {
              label: "Pull",
              onClick: () => {
                if (this.client !== client || this.activeRepositoryId !== repositoryId ||
                    this.connectionEnvironmentId !== environmentId || this.snapshot?.status.currentBranch !== branch) {
                  toast.warning("The checkout changed. Review the current branch before pulling.");
                  return;
                }
                this.pullRepository(branch);
              },
            },
          });
        } else if (typeof receipt.tagError === "string" && receipt.tagError) toast.warning("Push completed with rejected refs", { description: receipt.tagError });
        else toast.success("Pushed branches and tags");
      },
    });
  }

  checkoutTag(tag: CommitRef): void {
    if (!this.canCheckoutTag || !tag.objectId) return;
    const params = { name: tagName(tag), expectedObjectId: tag.objectId };
    this.requestGitAction({ kind: "checkoutTag", label: `Checking out ${params.name}`, successMessage: `Checked out ${params.name} (detached HEAD)`,
      protect: { operation: "switch", target: params.name },
      action: (repositoryId, activeClient, stashBefore) => activeClient.checkoutTag({ repositoryId, ...params, ...(stashBefore && { stashBefore }) }) });
  }

  pushTag(tag: CommitRef): void {
    const client = this.client;
    if (!client || !this.canPushTag || !tag.objectId) return;
    const params = { name: tagName(tag), expectedObjectId: tag.objectId };
    this.requestGitAction({ kind: "pushTag", label: `Pushing tag ${params.name}`, successMessage: `Pushed tag ${params.name}`,
      action: (repositoryId) => client.pushTag({ repositoryId, ...params }) });
  }

  loadTagDetails(tag: CommitRef): Promise<GitTagDetails> {
    const client = this.client, repositoryId = this.activeRepositoryId, environmentId = this.workspaceState?.environmentId;
    if (!client || !repositoryId || !environmentId || !tag.objectId) return Promise.reject(new Error("Tag details unavailable"));
    if (tag.objectId === tag.target) return Promise.resolve({ annotated: false, message: null, tagger: null, timestamp: null, hasSignature: false });
    if (!client.serverWelcome.capabilities.includes("git.tag.details")) return Promise.reject(new Error("Annotation details are unavailable on this server"));
    const key = `${environmentId}\0${repositoryId}\0${tag.name}\0${tag.objectId}`;
    const cached = this.tagDetailsCache.get(key);
    if (cached) return cached;
    const promise = client.getTagDetails({ repositoryId, name: tagName(tag), expectedObjectId: tag.objectId }).catch((error) => { this.tagDetailsCache.delete(key); throw error; });
    if (this.tagDetailsCache.size >= 64) this.tagDetailsCache.delete(this.tagDetailsCache.keys().next().value!);
    this.tagDetailsCache.set(key, promise);
    return promise;
  }

  toggleFetchedTag(name: string, selected: boolean): void {
    if (!this.tagFetchReview || this.gitActionPending) return;
    const next = new Set(this.tagFetchReview.selectedNames);
    if (selected) next.add(name); else next.delete(name);
    this.tagFetchReview.selectedNames = next;
  }

  confirmFetchedTags(): void {
    const review = this.tagFetchReview, client = this.client;
    if (!review || !client || this.gitActionPending || review.repositoryId !== this.activeRepositoryId || review.environmentId !== this.workspaceState?.environmentId) return;
    if (!client.serverWelcome.capabilities.includes("git.tag.apply_fetch")) { review.error = "This server cannot apply reviewed tag replacements."; return; }
    const conflicts = review.conflicts.filter((conflict) => review.selectedNames.has(conflict.name))
      .map(({ name, localObjectId, remoteObjectId }) => ({ name, localObjectId, remoteObjectId }));
    if (!conflicts.length) return;
    this.requestGitAction({ kind: "replaceFetchedTags", label: "Updating fetched tags", successMessage: `Updated ${conflicts.length} local tags`,
      action: (repositoryId) => client.applyFetchedTags({ repositoryId, conflicts }),
      onApplied: () => { if (this.tagFetchReview === review) this.tagFetchReview = null; },
      onFailed: (error) => { if (this.tagFetchReview !== review) return false; review.error = summarizeGitError(error); return true; },
    });
  }

  stageFile(file: ChangedFile): void {
    this.stagePaths([file.path]);
  }

  stagePaths(paths: string[]): void {
    this.queueStaging("stage", paths);
  }

  unstageFile(file: ChangedFile): void {
    this.unstagePaths([file.path]);
  }

  unstagePaths(paths: string[]): void {
    this.queueStaging("unstage", paths);
  }

  stageAll(): void {
    this.queueStaging("stage");
  }

  unstageAll(): void {
    this.queueStaging("unstage");
  }

  private queueStaging(kind: "stage" | "unstage", paths?: string[]): void {
    if (paths && !paths.length) return;
    if (kind === "stage") {
      const prefix = this.sidebarStateKey + "\0";
      const draftPath = paths
        ? paths.find((path) => this.conflictDrafts[prefix + path])
        : Object.keys(this.conflictDrafts).find((key) => key.startsWith(prefix))?.slice(prefix.length);
      if (draftPath) {
        this.openConflict(draftPath);
        toast.info("This file has unsaved edits", { description: "Use Stage resolution in the conflict editor to include your edits." });
        return;
      }
    }
    this.requestGitAction({
      kind,
      label: kind === "stage" ? "Staging" : "Unstaging",
      affectedPaths: paths,
      action: (repositoryId, client) => paths ? client[kind](repositoryId, paths) : client[kind](repositoryId),
    }, true);
  }

  commitChanges(draft: CommitMessageDraft): void {
    const client = this.client;
    const key = this.sidebarStateKey;
    if (!client || !key) return;
    this.requestGitAction({
      kind: draft.amend ? "amend" : "commit",
      label: draft.amend ? "Amending" : "Committing",
      successMessage: draft.amend ? "Last commit amended" : "Changes committed",
      action: (repositoryId) =>
        draft.amend
          ? client.amend({
              repositoryId,
              expectedHead: draft.expectedHead ?? "",
              summary: draft.summary,
              ...(draft.description ? { description: draft.description } : {}),
            })
          : client.commit({
              repositoryId,
              ...(draft.stageAll && { stageAll: true }),
              summary: draft.summary,
              ...(draft.description ? { description: draft.description } : {}),
            }),
      onApplied: () => {
        const state = this.commitDrafts[key] ?? emptyDraft();
        this.commitDrafts[key] = draft.amend
          ? { ...state, amendMode: false, amendHead: null, amend: { summary: "", description: "" } }
          : { ...state, normal: { summary: "", description: "" } };
      },
    });
  }

  private isCurrentDiscard(dialog: NonNullable<WorkspaceStore["discardDialog"]>): boolean {
    return dialog === this.discardDialog && dialog.client === this.client && dialog.workspace === this.workspace &&
      dialog.repositoryId === this.activeRepositoryId && dialog.environmentId === this.workspaceState?.environmentId &&
      dialog.generation === this.activeEnvironmentGeneration;
  }

  async openDiscard(paths: string[]): Promise<void> {
    const client = this.client;
    const repositoryId = this.activeRepositoryId;
    const environmentId = this.workspaceState?.environmentId;
    const workspace = this.workspace;
    if (!client || !workspace || !repositoryId || !environmentId || this.gitActionPending || !paths.length) return;
    this.discardDialog = { repositoryId, environmentId, generation: this.activeEnvironmentGeneration,
      client, workspace, files: [], loading: true };
    const dialog = this.discardDialog;
    try {
      const files = await client.previewDiscard(repositoryId, paths);
      if (!this.isCurrentDiscard(dialog)) return;
      dialog.files = files;
      dialog.loading = false;
    } catch (caught) {
      if (!this.isCurrentDiscard(dialog)) return;
      this.discardDialog = null;
      toast.error("Could not review changes", { description: summarizeGitError(caught) });
    }
  }

  confirmDiscard(files: GitDiscardFile[], deleteUntracked: boolean): void {
    const dialog = this.discardDialog;
    if (!dialog || dialog.loading || this.gitActionPending || !files.length ||
      !this.isCurrentDiscard(dialog) ||
      new Set(files.map((file) => file.path)).size !== files.length ||
      files.some((file) => !dialog.files.some((reviewed) => reviewed.path === file.path && reviewed.revision === file.revision && reviewed.untracked === file.untracked)) ||
      files.some((file) => file.untracked) && !deleteUntracked) return;
    this.discardDialog = null;
    void this.runDiscard(dialog, files.map((file) => ({ ...file })), deleteUntracked);
  }

  private async runDiscard(dialog: NonNullable<WorkspaceStore["discardDialog"]>, files: GitDiscardFile[], deleteUntracked: boolean): Promise<void> {
    const { workspace, client, environmentId, repositoryId } = dialog;
    const checkpoint = workspace.beginDiscard(repositoryId);
    const paths = files.map((file) => file.path);
    const submittedAction = this.beginGitAction({ environmentId, repositoryId }, "discard", "Discarding");
    let outcome: GitDiscardResult | undefined;
    let failure: unknown;
    try {
      outcome = validateDiscardReceipt(files, await client.discard({ repositoryId, files, deleteUntracked }));
    } catch (error) {
      failure = error;
    }
    workspace.reconcileDiscard(checkpoint, paths, outcome?.completedPaths ?? []);
    // Selection can change while the original RPC is running. Release exactly
    // its pending action, even if another environment is now on screen.
    this.releaseGitAction(submittedAction);
    if (outcome) {
        if (outcome.error) {
          toast.error("Discard stopped", {
            description: `${outcome.error}\nChanged: ${outcome.completedPaths.join(", ") || "none"}\nRemaining: ${outcome.remainingPaths.join(", ")}`,
          });
        } else {
          const count = outcome.completedPaths.length;
          toast.success(`Discarded changes in ${count} ${count === 1 ? "file" : "files"}`);
        }
    } else {
      const notice = discardFailureNotice(failure);
      toast[notice.uncertain ? "warning" : "error"](notice.title, { description: notice.description });
    }
    // The existing watcher scheduler deduplicates this with filesystem events.
    // It runs after interactive work and never owns or repeats the mutation.
    workspace.queueRepositoryStatusRefresh(repositoryId, (error) => {
      toast.warning("Discard status refresh failed", {
        description: error.message,
        action: { label: "Retry refresh", onClick: () => workspace.queueRepositoryStatusRefresh(repositoryId) },
      });
    });
    this.runNextGitAction({ environmentId, repositoryId });
  }

  // Draft text is private to the checkout and never goes into saved workspace metadata.
  private conflictDrafts = $state<Record<string, { revision: string; value: string }>>({});
  canEditConflicts = $derived.by(() => {
    const capabilities = this.connectionEnvironmentId ? this.environmentViews[this.connectionEnvironmentId]?.welcome?.capabilities : undefined;
    return !this.repositoryDisconnected && Boolean(capabilities?.includes("git.conflict.review") && capabilities.includes("git.conflict.resolve"));
  });
  activeConflict = $derived(this.canEditConflicts && this.changesSelected && this.selectedFileSource === "workingTree"
    ? this.snapshot?.status.changedFiles.find((file) => file.path === this.selectedFile?.path && isUnmerged(file)) : undefined);
  private conflictKey = $derived(this.sidebarStateKey && this.activeConflict
    ? this.sidebarStateKey + "\0" + this.activeConflict.path : null);
  conflictDraft = $derived(this.conflictKey ? this.conflictDrafts[this.conflictKey] : undefined);

  openConflict(path?: string): void {
    const file = this.snapshot?.status.changedFiles.find((file) => isUnmerged(file) && (!path || file.path === path));
    this.selectChanges();
    if (file && this.canEditConflicts) {
      this.selectFile({ path: file.path, originalPath: file.originalPath, status: file.indexStatus + file.worktreeStatus });
      this.selectChangePaths([file.path], "workingTree");
    }
  }

  editConflict(path: string, revision: string, value: string): void {
    if (this.conflictKey && this.activeConflict?.path === path) {
      this.conflictDrafts[this.conflictKey] = { revision, value };
    }
  }

  private forgetRepositoryDrafts({ environmentId, repositoryId }: ScopedRepositoryRef): void {
    const key = `${environmentId}:${repositoryId}`;
    delete this.commitDrafts[key];
    this.forgetConflictDrafts(key);
  }

  private forgetConflictDrafts(scope: string, remaining?: ChangedFile[]): void {
    for (const key of Object.keys(this.conflictDrafts)) {
      if (!key.startsWith(scope + "\0")) continue;
      const path = key.slice(scope.length + 1);
      if (!remaining?.some((file) => file.path === path && isUnmerged(file))) delete this.conflictDrafts[key];
    }
  }

  clearConflictDraft(): void {
    if (this.conflictKey) delete this.conflictDrafts[this.conflictKey];
  }

  resolveConflict(path: string, revision: string, choice: GitConflictChoice, content?: string): void {
    const key = this.conflictKey, scope = this.sidebarStateKey;
    if (!key || this.activeConflict?.path !== path || this.gitActionPending ||
        (this.conflictDraft && this.conflictDraft.revision !== revision)) return;
    this.requestGitAction({
      kind: "resolveConflict", label: "Resolving conflict", affectedPaths: [path],
      action: (repositoryId, client) => client.resolveConflict({
        repositoryId, filePath: path, revision, choice, ...(choice === "edited" && { content }),
      }),
      onApplied: () => {
        delete this.conflictDrafts[key];
        if (scope === this.sidebarStateKey) return this.refreshIntegration();
      },
      onSucceeded: () => {
        if (scope !== this.sidebarStateKey || !this.changesSelected ||
            (this.selectedFile && this.selectedFile.path !== path)) return;
        const remaining = this.snapshot?.status.changedFiles.filter(isUnmerged) ?? [];
        if (remaining.length && !remaining.some((file) => file.path === path)) this.openConflict();
        else if (!remaining.length) this.closeDiff();
        toast.success("Resolution staged", { description: path });
      },
      onFailed: () => { if (scope === this.sidebarStateKey) void this.refreshIntegration(); return false; },
    });
  }

  applySelectedHunks(params: GitApplyHunksParams): void {
    const client = this.client;
    if (!client || this.gitActionPending) return;
    this.requestGitAction({
      kind: params.staged ? "unstage" : "stage",
      label: params.staged ? "Unstaging hunks" : "Staging hunks",
      affectedPaths: [params.filePath],
      action: () => client.applyHunks(params),
    });
  }

  private prepareGitNameDialog(kind: "branch" | "renameBranch" | "tag" | "stash"): boolean {
    if ((kind === "branch" || kind === "stash" || this.gitAction?.label === "Merging") && this.blockDuringIntegration()) return false;
    const repositoryId = this.activeRepositoryId;
    const environmentId = this.workspaceState?.environmentId;
    if (!repositoryId || !environmentId || !this.client || this.gitActionPending) return false;
    this.gitNameDialogContext = { repositoryId, environmentId };
    this.gitNameDialogKind = kind;
    this.gitNameDialogValue = "";
    this.gitNameDialogError = "";
    this.gitNameDialogCheckout = true;
    return true;
  }

  openBranchDialog(commit?: CommitInfo): void {
    if (this.prepareGitNameDialog("branch") && commit) {
      this.gitNameDialogContext = { ...this.gitNameDialogContext!, startPoint: commit.hash };
    }
  }

  openRemoteBranchDialog(branch: CommitRef, createWorktree = false): void {
    if (branch.refType !== "remoteBranch" || !branch.name.startsWith("refs/remotes/")) return;
    const client = this.client;
    let name = branch.shortName.split("/").slice(1).join("/");
    if (!name || !client?.serverWelcome.capabilities.includes(createWorktree ? "git.worktree.create" : "git.branch.create")) return;
    if (this.blockDuringIntegration() || this.gitActionPending || !this.activeRepositoryId) return;
    const locals = this.snapshot?.refs.filter((ref) => ref.refType === "localBranch") ?? [];
    const matching = locals.filter((ref) => ref.upstream === branch.name);
    const tracked = matching.find((ref) => ref.shortName === name) ?? (matching.length === 1 ? matching[0] : null);
    if (tracked) {
      const checkout = this.snapshot?.worktrees.find((tree) => tree.branch === tracked.shortName);
      if (!createWorktree) {
        if (checkout?.current || this.snapshot?.status.currentBranch === tracked.shortName) {
          toast.info(`Already on ${tracked.shortName}`);
        } else if (checkout) {
          void this.openWorktreeInNewTab(checkout.path);
        } else {
          this.switchBranch(tracked.shortName);
        }
        return;
      }
      if (!checkout && this.snapshot?.status.currentBranch !== tracked.shortName) {
        this.createGraphWorktree(tracked);
        return;
      }
    }
    if (locals.some((ref) => ref.shortName === name)) {
      const base = name;
      let suffix = 2;
      while (locals.some((ref) => ref.shortName === name)) name = `${base}-${suffix++}`;
      if (!createWorktree) {
        if (this.prepareGitNameDialog("branch")) {
          this.gitNameDialogContext = { ...this.gitNameDialogContext!, startPoint: branch.name };
          this.gitNameDialogValue = name;
          this.gitNameDialogError = `A local branch named ${base} already exists. Choose a different name to track ${branch.shortName}.`;
        }
        return;
      }
    }
    this.requestGitAction({
      kind: "createBranch", label: createWorktree ? "Creating worktree" : "Checking out branch",
      successMessage: createWorktree ? `Created worktree for ${name}` : `Checked out ${name}`,
      protect: createWorktree ? undefined : { operation: "switch", target: name },
      action: (repositoryId, _, stashBefore) => createWorktree
        ? client.createWorktree({ repositoryId, name, source: branch.name })
        : client.createBranch({ repositoryId, name, startPoint: branch.name, checkout: true, ...(stashBefore && { stashBefore }) }),
    });
  }

  createGraphWorktree(source: CommitRef | CommitInfo): void {
    const client = this.client;
    if (!client?.serverWelcome.capabilities.includes("git.worktree.create") || this.gitActionPending || !this.activeRepositoryId || this.blockDuringIntegration()) return;
    const isBranch = "refType" in source;
    if (isBranch && source.refType === "remoteBranch") {
      this.openRemoteBranchDialog(source, true);
      return;
    }
    if (isBranch && source.refType !== "localBranch") return;
    const target = isBranch ? source.name : source.hash;
    this.requestGitAction({ kind: "createBranch", label: "Creating worktree", successMessage: "Worktree created",
      action: (repositoryId) => client.createWorktree({ repositoryId, source: target }) });
  }

  openRenameBranchDialog(branch: CommitRef): void {
    if (!this.canRenameBranch || branch.refType !== "localBranch") return;
    if (this.prepareGitNameDialog("renameBranch")) {
      this.gitNameDialogContext = { ...this.gitNameDialogContext!, branch };
      this.gitNameDialogValue = branch.shortName;
    }
  }

  openTagDialog(commit: CommitInfo): void {
    if (this.canCreateTag && this.prepareGitNameDialog("tag")) {
      this.gitNameDialogContext = { ...this.gitNameDialogContext!, startPoint: commit.hash };
    }
  }

  openStashDialog(): void {
    if (!this.snapshot?.status.changedFiles.length) { toast.info("No changes to stash"); return; }
    if (!this.snapshot.status.headOid) { toast.info("Make your first commit before stashing changes."); return; }
    this.prepareGitNameDialog("stash");
  }

  private clearGitNameDialog(): void {
    this.gitNameDialogKind = null;
    this.gitNameDialogContext = null;
    this.gitNameDialogValue = "";
    this.gitNameDialogError = "";
  }

  closeGitNameDialog(): void {
    if (!this.gitAction) this.clearGitNameDialog();
  }

  submitGitNameDialog(): void {
    const context = this.gitNameDialogContext;
    const name = this.gitNameDialogValue.trim();
    const client = this.client;
    if (!context || !client || this.gitActionPending || context.repositoryId !== this.activeRepositoryId || context.environmentId !== this.workspaceState?.environmentId) return;

    if (this.gitNameDialogKind === "tag") {
      if (!this.canCreateTag || !context.startPoint) return;
      const error = tagNameError(name);
      if (error || this.snapshot?.refs.some((ref) => ref.name === `refs/tags/${name}`)) {
        this.gitNameDialogError = error ?? "A tag with this name already exists.";
        return;
      }
      const target = context.startPoint;
      this.requestGitAction({
        kind: "createTag",
        label: "Creating tag",
        successMessage: `Created tag ${name}`,
        action: (repositoryId) => client.createTag({ repositoryId, name, target }),
        onApplied: () => {
          if (this.gitNameDialogContext === context) {
            this.toggleGraphRefs([{ name: `refs/tags/${name}`, shortName: name, target, refType: "tag" }], true);
            this.clearGitNameDialog();
          }
        },
        onFailed: (caught) => {
          if (this.gitNameDialogContext !== context) return false;
          this.gitNameDialogError = summarizeGitError(caught);
          return true;
        },
      });
      return;
    }

    if (this.gitNameDialogKind === "branch" || this.gitNameDialogKind === "renameBranch") {
      if (!name) {
        this.gitNameDialogError = "Enter a branch name to continue.";
        return;
      }

      const branch = context.branch;
      const checkout = this.gitNameDialogCheckout;
      this.clearGitNameDialog();
      this.requestGitAction({
        kind: branch ? "renameBranch" : "createBranch",
        label: branch ? "Renaming branch" : "Creating branch",
        successMessage: branch ? `Renamed ${branch.shortName} to ${name}` : checkout ? `Created and switched to ${name}` : `Created branch ${name}`,
        protect: !branch && checkout && context.startPoint && context.startPoint !== this.snapshot?.status.headOid
          ? { operation: "switch", target: name } : undefined,
        action: (repositoryId, _, stashBefore) => branch
          ? client.renameBranch({ repositoryId, name: branch.shortName, newName: name, expectedTarget: branch.target })
          : client.createBranch({ repositoryId, name, startPoint: context.startPoint, checkout, ...(stashBefore && { stashBefore }) }),
      });
      return;
    }

    this.closeGitNameDialog();
    this.requestGitAction({
      kind: "stash",
      label: "Stashing",
      action: (repositoryId) =>
        client.stashPush({
          repositoryId,
          message: name || undefined,
          includeUntracked: true,
        }),
      onSucceeded: (result) => {
        const { snapshot, noChanges } = result as GitStashPushResult;
        if (snapshot.status.changedFiles.length) {
          toast.warning("Changes remain after stashing", {
            description: "Review Working Tree for remaining changes and Stashes for saved changes.",
          });
        } else if (noChanges) {
          toast.info("No changes to stash");
        } else {
          toast.success("Changes stashed");
        }
      },
    });
  }

  openDeleteTagDialog(tag: CommitRef): void {
    const repositoryId = this.activeRepositoryId;
    const environmentId = this.workspaceState?.environmentId;
    if (!repositoryId || !environmentId || !this.canDeleteTag || tag.refType !== "tag" || !tag.objectId) return;
    this.deleteTagDialog = { repositoryId, environmentId, tag: { ...tag }, error: "" };
  }

  confirmDeleteTag(): void {
    const dialog = this.deleteTagDialog;
    const client = this.client;
    const expectedObjectId = dialog?.tag.objectId;
    if (!dialog || !client || !expectedObjectId || !this.canDeleteTag || dialog.repositoryId !== this.activeRepositoryId || dialog.environmentId !== this.workspaceState?.environmentId) return;
    const name = tagName(dialog.tag);
    this.requestGitAction({
      kind: "deleteTag",
      label: "Deleting tag",
      successMessage: `Deleted tag ${name}`,
      action: (repositoryId) => client.deleteTag({ repositoryId, name, expectedObjectId }),
      onApplied: () => { if (this.deleteTagDialog === dialog) this.deleteTagDialog = null; },
      onFailed: (error) => {
        if (this.deleteTagDialog !== dialog) return false;
        dialog.error = summarizeGitError(error);
        return true;
      },
    });
  }

  restoreBranch(recovery: DeletedBranch): void {
    if (!this.canRestoreBranch || !this.snapshot?.deletedBranches?.includes(recovery)) return;
    this.requestGitAction({
      kind: "restoreBranch",
      label: "Restoring branch",
      successMessage: `Restored ${recovery.name} at ${recovery.target.slice(0, 8)}`,
      action: (repositoryId, client) => client.restoreBranch({ repositoryId, recovery }),
    });
  }

  openDeleteBranchDialog(branch: CommitRef): void {
    const repositoryId = this.activeRepositoryId;
    const environmentId = this.workspaceState?.environmentId;
    if (!repositoryId || !environmentId || !this.canDeleteBranch || branch.refType !== "localBranch") return;
    if (this.snapshot?.status.currentBranch === branch.shortName || this.snapshot?.worktrees.some((worktree) => worktree.branch === branch.shortName)) return;
    this.deleteBranchDialog = { repositoryId, environmentId, branch, force: false, error: "" };
  }

  confirmDeleteBranch(): void {
    const dialog = this.deleteBranchDialog;
    const client = this.client;
    if (!dialog || !client || this.gitActionPending || dialog.repositoryId !== this.activeRepositoryId || dialog.environmentId !== this.workspaceState?.environmentId) return;
    this.deleteBranchDialog = null;
    this.requestGitAction({
      kind: "deleteBranch",
      label: "Deleting branch",
      successMessage: `Deleted branch ${dialog.branch.shortName}`,
      action: (repositoryId) => client.deleteBranch({ repositoryId, name: dialog.branch.shortName, expectedTarget: dialog.branch.target, force: dialog.force }),
      onFailed: (error) => this.offerUnmergedDeletionReview(error, dialog, () => {
        this.deleteBranchDialog = { ...dialog, force: true, error: "" };
      }),
    });
  }

  openRenameWorktreeBranchDialog(worktree: WorktreeInfo): void {
    const branch = this.snapshot?.refs.find((ref) => ref.refType === "localBranch" && ref.shortName === worktree.branch);
    if (branch) this.openRenameBranchDialog(branch);
  }

  openRemoveWorktreeDialog(worktree: WorktreeInfo, deleteBranch: boolean): void {
    const repositoryId = this.activeRepositoryId;
    const environmentId = this.workspaceState?.environmentId;
    if (!repositoryId || !environmentId || !this.canRemoveWorktree || !removableWorktree(worktree)) return;
    if (deleteBranch && (!worktree.branch || !this.canDeleteBranch)) return;
    this.removeWorktreeDialog = { repositoryId, environmentId, worktree, deleteBranch, forceBranchDeletion: false, stashBefore: false, error: "" };
  }

  confirmRemoveWorktree(): void {
    const dialog = this.removeWorktreeDialog;
    const client = this.client;
    const workspace = this.workspace;
    if (!dialog || !client || !workspace || this.gitActionPending || dialog.repositoryId !== this.activeRepositoryId || dialog.environmentId !== this.workspaceState?.environmentId) return;
    this.removeWorktreeDialog = null;
    this.requestGitAction({
      kind: "removeWorktree",
      label: "Removing worktree",
      action: (repositoryId) => client.removeWorktree({
        repositoryId,
        worktreePath: dialog.worktree.path,
        expectedHead: dialog.worktree.headOid!,
        expectedBranch: dialog.worktree.branch,
        deleteBranch: dialog.deleteBranch,
        forceBranchDeletion: dialog.forceBranchDeletion,
        ...(dialog.stashBefore && { stashBefore: true }),
      }),
      onApplied: async (result) => {
        const outcome = result as GitWorktreeRemoveResult | undefined;
        if (!outcome) return;
        for (const id of outcome.removedRepositoryIds) {
          this.forgetRepositoryDrafts({ environmentId: dialog.environmentId, repositoryId: id });
          if (this.workspace === workspace) this.repositoryCatalog = this.repositoryCatalog.filter((repo) => repo.id !== id);
          if (this.applicationWorkspace) {
            const tab = this.applicationWorkspace.state.tabs.find((item) => item.target.environmentId === dialog.environmentId && item.target.repositoryId === id);
            if (tab) await this.applicationWorkspace.closeIfMatches(tab.tabId, { environmentId: dialog.environmentId, repositoryId: id });
            void this.runtime.refreshEnvironmentCatalog(dialog.environmentId);
          }
        }
      },
      onSucceeded: (result) => {
        const outcome = result as GitWorktreeRemoveResult;
        if (outcome.warning) toast.warning("Worktree removal needs attention", { description: outcome.warning });
        else toast.success(outcome.branchDeleted ? "Worktree and branch removed" : "Worktree removed");
      },
      onFailed: (error) => {
        if (this.offerUnmergedDeletionReview(error, dialog, () => {
          this.removeWorktreeDialog = { ...dialog, forceBranchDeletion: true, error: "" };
        })) return true;
        if (typeof error === "object" && error && "code" in error && typeof error.code === "string" &&
            ["transport", "session_closed", "request_timeout", "environment_unavailable", "disconnected", "client_error", "invalid_response"].includes(error.code)) {
          toast.warning("Worktree removal completion is unknown", {
            description: `Refresh and inspect ${dialog.worktree.path} and its branch before reviewing removal again.`,
          });
          return true;
        }
        if (dialog.repositoryId !== this.activeRepositoryId || dialog.environmentId !== this.connectionEnvironmentId ||
            isConnectionError(error) || this.removeWorktreeDialog) return false;
        this.removeWorktreeDialog = { ...dialog, error: summarizeGitError(error) };
        return true;
      },
    });
  }

  private offerUnmergedDeletionReview(
    error: unknown,
    context: { repositoryId: string; environmentId: string },
    onReview: () => void,
  ): boolean {
    if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "branch_not_merged") return false;
    toast.warning("Branch has unmerged commits", {
      description: "Nothing was removed. Review the warning before choosing Delete anyway.",
      duration: 15000,
      action: {
        label: "Review deletion",
        onClick: () => {
          if (context.repositoryId !== this.activeRepositoryId || context.environmentId !== this.workspaceState?.environmentId) {
            toast.error("Open the original repository to review deletion.");
          } else if (this.gitActionPending || this.gitNameDialogKind || this.deleteBranchDialog || this.deleteTagDialog || this.tagFetchReview || this.removeWorktreeDialog || this.discardDialog || this.repositoryPathDialogOpen) {
            toast.error("Finish the current action before reviewing deletion.");
          } else {
            onReview();
          }
        },
      },
    });
    return true;
  }

  popStash(): void {
    const latest = this.snapshot?.stashes[0];
    if (latest && this.canPopStash) this.openStashAction("pop", latest);
  }

  private supportsStash(action: keyof typeof stashMethods): boolean {
    return !this.gitUiActionPending && this.client?.serverWelcome.environment_id === this.connectionEnvironmentId &&
      (this.client?.serverWelcome.capabilities.includes(stashMethods[action]) ?? false);
  }

  openSelectedStash(source: "staged" | "unstaged", files: ChangedFile[]): void {
    if (this.blockDuringIntegration()) return;
    const environmentId = this.workspaceState?.environmentId;
    const repositoryId = this.activeRepositoryId;
    const paths = selectedStashPaths(files);
    if (!environmentId || !repositoryId || !paths.length || !this.supportsStash("selected")) return;
    this.stashReview = { action: "selected", context: { environmentId, repositoryId }, source, paths };
  }

  openStashAction(action: StashAction, stash: StashInfo): void {
    if (action !== "drop" && this.blockDuringIntegration()) return;
    const environmentId = this.workspaceState?.environmentId;
    const repositoryId = this.activeRepositoryId;
    if (!environmentId || !repositoryId || !this.supportsStash(action) || !reconcileSelectedStash(stash, this.snapshot?.stashes ?? [])) return;
    const context = captureStashActionContext(environmentId, repositoryId, stash);
    if (action === "apply") {
      void this.executeStash(action, context, (client) => client.stashApply({ repositoryId, target: { ...context.target } }));
    } else {
      this.stashReview = { action, context, stash: { ...stash }, destination: this.snapshot?.status.currentBranch ?? "Detached HEAD", destinationHead: this.snapshot?.status.headOid ?? null };
    }
  }

  submitStashReview(value: string): void {
    const review = this.stashReview;
    if (!review || this.gitActionPending) return;
    this.stashReview = null;
    if (review.action !== "selected" && review.action !== "drop" &&
      (review.destination !== (this.snapshot?.status.currentBranch ?? "Detached HEAD") || review.destinationHead !== (this.snapshot?.status.headOid ?? null))) {
      toast.error("The destination changed", { description: "Open the stash action again to review the current branch." });
      return;
    }
    const { repositoryId } = review.context;
    if (review.action === "selected") {
      const paths = [...review.paths];
      if (!paths.length) return;
      void this.executeStash("selected", review.context, (client) => client.stashPushSelected({ repositoryId, source: review.source, paths, ...(value.trim() ? { message: value.trim() } : {}) }));
    } else {
      const params = { repositoryId, target: { ...review.context.target } };
      void this.executeStash(review.action, review.context, (client) => review.action === "branch"
        ? client.stashBranch({ ...params, name: value.trim() })
        : review.action === "pop" ? client.stashPopTarget(params) : client.stashDrop(params), value.trim());
    }
  }

  private async executeStash(
    action: StashAction | "selected",
    context: { environmentId: string; repositoryId: string; target?: { selector: string; expectedOid: string } },
    mutate: (client: GitGuiClient) => Promise<StashReceipt>,
    branchName = "",
  ): Promise<void> {
    if (action !== "drop" && this.blockDuringIntegration()) return;
    // Resolve the current projected session once at execution, then retain that
    // environment's client/workspace across every await. Never route late work
    // through this.client after an environment switch.
    const client = this.client;
    const workspace = this.workspace;
    if (!client || !workspace || this.gitActionPending ||
      client.serverWelcome.environment_id !== context.environmentId ||
      !stashContextIsCurrent(context, this.workspaceState?.environmentId, this.activeRepositoryId, this.snapshot?.stashes ?? [])) {
      toast.error("Stash review is no longer current", { description: "Open the action again in the original repository." });
      return;
    }
    if (!client.serverWelcome.capabilities.includes(stashMethods[action])) {
      toast.error("This server does not support that stash action");
      return;
    }
    const refresh = () => this.refreshAfterMutation(workspace, context.repositoryId);
    // Linked worktrees share refs/stash. Use only server-reported membership
    // within this environment, never path/name guesses across hosts.
    const sourceRepo = this.openRepos.find((repo) => repo.id === context.repositoryId);
    const stashRoots = new Set([sourceRepo?.root, ...(sourceRepo?.snapshot?.worktrees.map((entry) => entry.path) ?? [])]);
    const retryRefresh = async () => {
      const retryWorkspace = this.runtime.getEnvironmentWorkspace(context.environmentId)?.workspace;
      if (!retryWorkspace) {
        throw new Error("Select and reconnect to the original environment before refreshing this repository.");
      }
      await this.refreshAfterMutation(retryWorkspace, context.repositoryId);
    };
    const submittedAction = this.beginGitAction(context, action === "pop" ? "stashPop" : "stash", action === "selected" ? "Stashing selected changes" : "Updating stash");
    const request = action === "selected" ? { action, repositoryId: context.repositoryId } : action === "branch"
      ? { action, repositoryId: context.repositoryId, target: { ...context.target! }, name: branchName }
      : { action, repositoryId: context.repositoryId, target: { ...context.target! } };
    const result = await performStashOperation(request, () => mutate(client), refresh, (receipt) => {
      if (action !== "selected" && "stashState" in receipt && receipt.stashState === "removed") {
        const removedIndex = stashSelectorIndex(receipt.target.selector);
        const invalidate = (repo: WorkspaceRepo): WorkspaceRepo => {
          const selected = repo.selectedGraphItem;
          const sharesStashes = repo.id === context.repositoryId || [...stashRoots].some((root) => root && sameHostPath(root, repo.root)) ||
            (sourceRepo && repo.snapshot?.worktrees.some((entry) => sameHostPath(entry.path, sourceRepo.root)));
          if (!sharesStashes || selected?.type !== "stash") return repo;
          const selectedIndex = stashSelectorIndex(selected.stash.selector);
          // Removal shifts every older selector, even when its OID is unchanged
          // or duplicates another entry. Never follow an entry by OID alone.
          const shifted = removedIndex !== null && selectedIndex !== null && selectedIndex >= removedIndex;
          const removed = selected.stash.selector === receipt.target.selector && selected.stash.hash === receipt.target.expectedOid;
          return shifted || removed
            ? { ...repo, selectionInitialized: true, selectedGraphItem: null, selectedFile: null, selectedFileSource: null }
            : repo;
        };
        for (const [key, repo] of this.repositorySelections) {
          if (key === scopedRepositoryKey({ environmentId: context.environmentId, repositoryId: repo.id })) this.repositorySelections.set(key, invalidate(repo));
        }
        if (this.workspaceState?.environmentId === context.environmentId) this.openRepos = this.openRepos.map(invalidate);
      }
    });
    this.releaseGitAction(submittedAction);
    if (result.receipt && (result.notice.conflicts || this.hasUnmergedFiles(context.repositoryId, workspace.state)) &&
      this.workspaceState?.environmentId === context.environmentId && this.activeRepositoryId === context.repositoryId) this.selectChanges();
    const { tone, title, description } = result.notice;
    toast[tone](result.refreshError ? `${title}; refresh failed` : title, {
      description: result.refreshError ? `${description} ${summarizeGitError(result.refreshError)}` : description,
      ...(result.refreshError ? {
        action: {
          label: "Retry refresh",
          onClick: () => { void retryRefresh().catch((error) => toast.error("Refresh failed", { description: summarizeGitError(error) })); },
        },
      } : {}),
    });
    this.runNextGitAction(context);
  }

  /* ---------------------------------------------------------------------- */
  /* Layout                                                                  */
  /* ---------------------------------------------------------------------- */

  private restoreLayout(): void {
    const stored = readLayoutPreferences();

    if (typeof stored.sidebarWidth === "number") {
      this.sidebarWidth = clamp(stored.sidebarWidth, sidebarLimits.min, sidebarLimits.max);
    }

    if (typeof stored.detailsWidth === "number") {
      this.detailsWidth = clamp(stored.detailsWidth, detailsLimits.min, detailsLimits.max);
    }
  }

  resizePane(id: string, width: number): void {
    if (id === "sidebar") {
      this.sidebarWidth = clamp(width, sidebarLimits.min, sidebarLimits.max);
    }

    if (id === "details") {
      this.detailsWidth = clamp(width, detailsLimits.min, detailsLimits.max);
    }

    persistLayoutPreferences({
      sidebarWidth: this.sidebarWidth,
      detailsWidth: this.detailsWidth,
    });
  }
}

function stashSelectorIndex(selector: string): number | null {
  const match = /^stash@\{(0|[1-9]\d*)\}$/.exec(selector);
  if (!match) return null;
  const index = Number(match[1]);
  return Number.isSafeInteger(index) ? index : null;
}

function isMutationSnapshotResult(
  value: unknown,
  repositoryId: string,
): value is { repository: RepositorySummary; snapshot: RepositorySnapshot } {
  if (typeof value !== "object" || value === null) return false;
  const { repository, snapshot } = value as Partial<{ repository: RepositorySummary; snapshot: RepositorySnapshot }>;
  return repository?.id === repositoryId && typeof repository.root === "string" &&
    Array.isArray(snapshot?.status?.changedFiles) && Array.isArray(snapshot?.commits) &&
    Array.isArray(snapshot?.refs) && Array.isArray(snapshot?.stashes) && Array.isArray(snapshot?.worktrees) &&
    Array.isArray(snapshot?.graph?.commits) && Array.isArray(snapshot?.graph?.edges);
}
