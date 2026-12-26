import type {
  RepositoryRefreshItem,
  RepositorySnapshot,
  RepositorySummary,
  RepositoryChangeKind,
} from "@gitgui/contracts";
import { assertRepositoryId, GitGuiClient } from "@gitgui/client-runtime";
import { CheckoutAlreadyOpenError } from "@gitgui/client-runtime/workspace";
import {
  createEmptyWorkspaceMetadata,
  isWorkspaceId,
  type WorkspaceMetadata,
  type WorkspaceMetadataAdapter,
  type WorkspaceMetadataIdentity,
  type WorkspaceRecentMetadata,
} from "./metadata";
import type { Unsubscribe } from "@gitgui/client-runtime";

const DEFAULT_RECENT_LIMIT = 50;

export interface WorkspaceRepositoryState {
  repository: RepositorySummary;
  snapshot?: RepositorySnapshot;
  error?: WorkspaceRepositoryError;
  loading: boolean;
  refreshing: boolean;
}

export interface PreparedWorkspaceRepository {
  readonly repository: RepositorySummary;
  readonly snapshot: RepositorySnapshot;
}

export interface WorkspaceRepositoryError {
  code?: string;
  message: string;
}

export interface ClientWorkspaceState {
  environmentId: string;
  openRepositoryIds: string[];
  recentRepositories: WorkspaceRecentMetadata[];
  activeRepositoryId: string | null;
  repositories: Record<string, WorkspaceRepositoryState>;
  fileContentRevisions: Record<string, Record<string, number>>;
  fileContentEpochs?: Record<string, number>;
  restoring: boolean;
  opening: boolean;
  refreshing: boolean;
  error?: WorkspaceRepositoryError;
}

/** An unfiltered index/working tree event invalidates even a preview whose
 * status letters stayed the same. Targeted edits still leave other files alone. */
export function fileContentRevision(state: ClientWorkspaceState | null, id: string, path: string): number {
  const revision = state?.fileContentRevisions[id]?.[path];
  const epoch = state?.fileContentEpochs?.[id];
  return (typeof epoch === "number" ? epoch : 0) + (typeof revision === "number" ? revision : 0);
}

export interface ClientWorkspaceOptions {
  client: GitGuiClient;
  identity: WorkspaceMetadataIdentity;
  metadataAdapter: WorkspaceMetadataAdapter;
  recentLimit?: number;
  /** External mode projects the application coordinator's reads; it never writes tabs. */
  tabOwnership?: "legacy" | "external";
}

/** A receipt may reconcile only the repository view that submitted its review. */
export interface DiscardCheckpoint {
  readonly repositoryId: string;
  readonly generation: number;
  readonly lifecycle: number;
  readonly snapshot?: RepositorySnapshot;
}

/** Per-environment client-owned tabs, recents, and hydrated repository state. */
export class ClientWorkspace {
  readonly environmentId: string;
  private readonly client: GitGuiClient;
  private readonly identity: WorkspaceMetadataIdentity;
  private readonly metadataAdapter: WorkspaceMetadataAdapter;
  private readonly recentLimit: number;
  private readonly tabOwnership: "legacy" | "external";
  private readonly listeners = new Set<(state: ClientWorkspaceState) => void>();
  private readonly requestGenerations = new Map<string, number>();
  private metadataWrite: Promise<void> = Promise.resolve();
  private metadataLoad?: Promise<WorkspaceMetadata>;
  private metadata?: WorkspaceMetadata;
  private stateOperation: Promise<void> = Promise.resolve();
  private lifecycleGeneration = 0;
  private readRequests = new AbortController();
  private nextRequestGeneration = 0;
  private readonly pendingChanges = new Map<string, RepositoryChangeKind>();
  // null means a broad invalidation and dominates any coalesced path hints.
  private readonly pendingStatusPaths = new Map<string, Set<string> | null>();
  private nextContentRevision = 0;
  private readonly discardCheckpoints = new Map<string, DiscardCheckpoint>();
  private readonly statusRefreshErrors = new Map<string, (error: WorkspaceRepositoryError) => void>();
  private readonly metadataRevisions = new Map<string, number>();
  private updateSubscriptions: Unsubscribe[] = [];
  private updateTimer?: ReturnType<typeof setTimeout>;
  private recoveryTimer?: ReturnType<typeof setInterval>;
  private applyingChanges = false;
  private disposed = false;
  private cachedSummaries = new Map<string, RepositorySummary>();
  private _state: ClientWorkspaceState;

  constructor(options: ClientWorkspaceOptions) {
    if (!options.identity.environmentId.trim()) throw new TypeError("Workspace environmentId cannot be empty");
    this.client = options.client;
    this.identity = { ...options.identity };
    this.environmentId = options.identity.environmentId;
    this.metadataAdapter = options.metadataAdapter;
    this.recentLimit = options.recentLimit ?? DEFAULT_RECENT_LIMIT;
    this.tabOwnership = options.tabOwnership ?? "legacy";
    if (!Number.isInteger(this.recentLimit) || this.recentLimit <= 0) throw new RangeError("recentLimit must be positive");
    this._state = {
      environmentId: this.environmentId,
      openRepositoryIds: [],
      recentRepositories: [],
      activeRepositoryId: null,
      repositories: Object.create(null),
      fileContentRevisions: Object.create(null),
      restoring: false,
      opening: false,
      refreshing: false,
    };
  }

  get state(): ClientWorkspaceState {
    return cloneState(this._state);
  }

  subscribe(listener: (state: ClientWorkspaceState) => void): Unsubscribe {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  /** Session-scoped invalidations share the same serialization as tab changes. */
  startUpdates(): void {
    if (this.updateSubscriptions.length || this.disposed) return;
    if (this.tabOwnership === "external" && !this._state.openRepositoryIds.length) return;
    this.updateSubscriptions = [
      this.client.on("repository.changed", ({ payload }) => {
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
        const { repositoryId, kind, paths } = payload;
        if (typeof repositoryId === "string" && (kind === "status" || kind === "snapshot")) {
          if (this.disposed || !this._state.openRepositoryIds.includes(repositoryId)) return;
          const targeted = Array.isArray(paths) && paths.length > 0
            && paths.every((path): path is string => typeof path === "string" && path.length > 0);
          // Unfiltered status events also cover index and merge/rebase metadata.
          // A targeted worktree edit must not enqueue a passive amend review.
          if (kind === "status" && !targeted) {
            this.metadataRevisions.set(repositoryId, this.repositoryMetadataRevision(repositoryId) + 1);
          }
          this.invalidate(repositoryId, kind, targeted ? paths : null);
        }
      }),
      this.client.onSequenceGap(() => this.revalidate()),
    ];
    const watching = this.client.serverWelcome?.capabilities.includes("repositories.watch");
    // Recovery for missed OS notifications; older servers retain their polling cadence.
    this.recoveryTimer = setInterval(() => this.revalidate(), watching ? 120_000 : 30_000);
  }

  revalidate(): void {
    if (!this.updateSubscriptions.length) return;
    for (const id of this._state.openRepositoryIds) {
      if (!this._state.repositories[id]?.repository.missing) this.invalidate(id, "snapshot", null);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.stopUpdates();
  }

  stopUpdates(): void {
    this.lifecycleGeneration += 1;
    this.readRequests.abort();
    this.readRequests = new AbortController();
    for (const unsubscribe of this.updateSubscriptions) unsubscribe();
    this.updateSubscriptions = [];
    clearTimeout(this.updateTimer);
    this.updateTimer = undefined;
    clearInterval(this.recoveryTimer);
    this.requestGenerations.clear();
    this.pendingChanges.clear();
    this.pendingStatusPaths.clear();
    this.discardCheckpoints.clear();
    this.statusRefreshErrors.clear();
    this.metadataRevisions.clear();
    // Interrupted reads belong to the old session. They must not keep a new
    // generation behind a hung Promise or leave its loading indicators set.
    this.stateOperation = Promise.resolve();
    this.applyingChanges = false;
    this.updateRepositories(this._state.openRepositoryIds, (repository) => ({ ...repository, loading: false, refreshing: false }));
    this.replace({ opening: false, refreshing: false, restoring: false });
  }

  /** Restore local placeholders before any network access, including while offline. */
  async restorePlaceholders(catalog: readonly RepositorySummary[] = []): Promise<void> {
    const summaries = new Map(catalog.map((repository) => [repository.id, repository]));
    this.cachedSummaries = summaries;
    const metadata = await this.loadMetadata();
    if (this.disposed) return;
    const ids = this.tabOwnership === "legacy" ? uniqueValidIds(metadata.openRepositoryIds) : this._state.openRepositoryIds;
    this.replace({
      openRepositoryIds: ids,
      activeRepositoryId: this.tabOwnership === "legacy"
        ? (metadata.activeRepositoryId && ids.includes(metadata.activeRepositoryId) ? metadata.activeRepositoryId : ids[0] ?? null)
        : this._state.activeRepositoryId,
      recentRepositories: metadata.recentRepositories.map((recent) => ({ ...recent })),
      repositories: indexById(ids, (id) => this._state.repositories[id] ?? {
        repository: summaries.get(id) ?? { id, name: id, path: "", root: "", isWorktree: false },
        loading: false, refreshing: false,
      }),
    });
  }

  /** Attach data readers for the global tab owner without persisting another tab list. */
  setRepositoryTargets(repositoryIds: readonly string[], activeRepositoryId: string | null = null, prepared: readonly PreparedWorkspaceRepository[] = []): boolean {
    if (this.tabOwnership !== "external") throw new Error("Repository targets require external tab ownership.");
    if (this.disposed) throw new Error("Workspace is disposed.");
    const ids = uniqueValidIds(repositoryIds);
    const activeId = activeRepositoryId && ids.includes(activeRepositoryId) ? activeRepositoryId : null;
    const current = this._state.openRepositoryIds;
    if (ids.length === current.length && ids.every((id) => Object.hasOwn(this._state.repositories, id))) {
      // Reordering or selecting the same readers must preserve in-flight work.
      if (activeId !== this._state.activeRepositoryId || ids.some((id, index) => id !== current[index])) {
        this.replace({ openRepositoryIds: ids, activeRepositoryId: activeId });
      }
      return false;
    }
    this.stopUpdates();
    const preparedById = new Map(prepared.map((item) => [item.repository.id, item]));
    const repositories = indexById(ids, (id) => {
      const existing = this._state.repositories[id];
      if (existing) return existing;
      const item = preparedById.get(id);
      if (item) return { repository: item.repository, snapshot: item.snapshot, loading: false, refreshing: false };
      return {
        repository: this.cachedSummaries.get(id) ?? { id, name: id, path: "", root: "", isWorktree: false }, loading: false, refreshing: false,
      };
    });
    this.replace({ openRepositoryIds: ids, repositories,
      fileContentRevisions: indexById(ids, (id) => this._state.fileContentRevisions[id] ?? Object.create(null)),
      fileContentEpochs: indexById(ids, (id) => this._state.fileContentEpochs?.[id] ?? 0),
      activeRepositoryId: activeId });
    return true;
  }

  /** Revalidate this generation without replacing cached data or its tab placeholders. */
  hydrate(): Promise<ClientWorkspaceState> {
    return this.serializeSessionRefresh(async (signal) => {
      const catalog = await this.client.listRepositories(signal);
      if (signal.aborted) return this.state;
      const summaries = new Map(catalog.map((repository) => [repository.id, repository]));
      this.updateRepositories(this._state.openRepositoryIds, (state) => {
        const repository = summaries.get(state.repository.id);
        return repository ? { ...state, repository, error: repository.missing ? { message: "Repository directory is missing." } : undefined }
          : { ...state, error: { code: "repository_not_found", message: "Repository is no longer in this environment's catalog." } };
      });
      const availableIds = this._state.openRepositoryIds.filter((id) => summaries.has(id) && !summaries.get(id)?.missing);
      return signal.aborted ? this.state : this.refreshRepositories(availableIds);
    });
  }

  private invalidate(repositoryId: string, kind: RepositoryChangeKind, paths: string[] | null,
    onError?: (error: WorkspaceRepositoryError) => void): void {
    if (this.disposed || !this.updateSubscriptions.length || !this._state.openRepositoryIds.includes(repositoryId) || this._state.repositories[repositoryId]?.repository.missing) return;
    // An observation arriving during a read makes that read stale, even when
    // the file retains the same M/M status. Keep the follow-up invalidation.
    this.beginRequest(repositoryId);
    if (onError) this.statusRefreshErrors.set(repositoryId, onError);
    this.pendingChanges.set(repositoryId, this.pendingChanges.get(repositoryId) === "snapshot" ? "snapshot" : kind);
    this.mergeStatusPaths(repositoryId, paths);
    this.scheduleChanges();
  }

  private mergeStatusPaths(id: string, paths: string[] | null): void {
    const pending = this.pendingStatusPaths.get(id);
    if (pending === null) return;
    if (paths === null) {
      this.pendingStatusPaths.set(id, null);
      return;
    }
    const combined = pending ?? new Set<string>();
    for (const path of paths) combined.add(path);
    this.pendingStatusPaths.set(id, combined);
  }

  private scheduleChanges(): void {
    if (this.disposed || this.applyingChanges || this.updateTimer || !this.pendingChanges.size) return;
    if (![...this.pendingChanges.keys()].some((id) => !this.discardCheckpoints.has(id))) return;
    // A disconnected session can still have an outstanding read. Its batch
    // must neither hold up a replacement session nor drain the new events.
    const { signal } = this.readRequests;
    this.updateTimer = setTimeout(() => {
      this.updateTimer = undefined;
      this.applyingChanges = true;
      void this.serializeStateOperation(async () => {
        if (signal.aborted) return;
        // Consume each checkout only when its read starts. Events for a later
        // checkout can still merge while an earlier one waits for the server.
        for (const id of [...this.pendingChanges.keys()]) {
          if (signal.aborted) return;
          if (this.discardCheckpoints.has(id)) continue;
          const kind = this.pendingChanges.get(id);
          if (!kind) continue;
          this.bumpFileContentRevisions(id, this.clearPendingChange(id));
          if (signal.aborted) return;
          if (!this._state.openRepositoryIds.includes(id)) continue;
          const error = kind === "snapshot" || !this._state.repositories[id]?.snapshot
            ? (await this.refreshRepositories([id])).repositories[id]?.error
            : await this.refreshStatus(id);
          this.settleStatusRefresh(id, signal, error);
        }
      }).catch(() => undefined).finally(() => {
        if (signal.aborted) return;
        this.applyingChanges = false;
        this.scheduleChanges();
      });
    }, 75);
  }

  private async refreshStatus(id: string): Promise<WorkspaceRepositoryError | undefined> {
    const lifecycle = this.lifecycleGeneration;
    const generation = this.beginRequest(id);
    try {
      const result = await this.client.getGitStatus(id, this.readRequests.signal);
      if (!this.isCurrentRequest(id, generation, lifecycle)) return;
      if (result.repository?.id !== id) return this.setRepositoryError(id, repositoryMismatch());
      const snapshot = this._state.repositories[id]?.snapshot;
      if (!snapshot || snapshot.status.headOid !== result.status.headOid || snapshot.status.currentBranch !== result.status.currentBranch) {
        return (await this.refreshRepositories([id])).repositories[id]?.error;
      }
      // Keep history identity stable while replacing the status view.
      this.updateRepository(id, (repository) => ({
        ...repository, repository: result.repository, snapshot: { ...snapshot, status: result.status }, error: undefined, loading: false, refreshing: false,
      }));
    } catch (error) {
      if (this.isCurrentRequest(id, generation, lifecycle)) return this.setRepositoryError(id, toWorkspaceError(error));
    }
  }

  /** Invalidates a mutable file preview after a local operation such as partial staging. */
  invalidateFileContent(repositoryId: string, paths: string[]): void {
    this.bumpFileContentRevisions(repositoryId, paths);
  }

  repositoryMetadataRevision(repositoryId: string): number {
    return this.metadataRevisions.get(repositoryId) ?? 0;
  }

  beginDiscard(repositoryId: string): DiscardCheckpoint {
    const id = assertRepositoryId(repositoryId);
    if (this._state.repositories[id]?.refreshing) this.pendingChanges.set(id, "snapshot");
    const checkpoint = {
      repositoryId: id, generation: this.beginRequest(id), lifecycle: this.lifecycleGeneration,
      snapshot: this._state.repositories[id]?.snapshot,
    };
    this.discardCheckpoints.set(id, checkpoint);
    return checkpoint;
  }

  /** Apply only confirmed paths, preserving the index side of overlapping rows.
   * Watcher observations and newer requests supersede this local projection;
   * they reconcile through the existing bounded status scheduler instead. */
  reconcileDiscard(checkpoint: DiscardCheckpoint, affectedPaths: string[], completedPaths: string[]): void {
    const id = checkpoint.repositoryId;
    if (this.discardCheckpoints.get(id) !== checkpoint) return;
    this.discardCheckpoints.delete(id);
    if (this.disposed || checkpoint.lifecycle !== this.lifecycleGeneration || !this._state.openRepositoryIds.includes(id)) return;
    const snapshot = this._state.repositories[id]?.snapshot;
    if (snapshot && snapshot === checkpoint.snapshot && this.isCurrentRequest(id, checkpoint.generation, checkpoint.lifecycle)) {
      const completed = new Set(completedPaths);
      const changedFiles = snapshot.status.changedFiles.flatMap((file) => {
        if (!completed.has(file.path)) return [file];
        if (["?", ".", " ", ""].includes(file.indexStatus)) return [];
        return [{ ...file, worktreeStatus: "." }];
      });
      this.updateRepository(id, (repository) => ({ ...repository, snapshot: { ...snapshot, status: { ...snapshot.status, changedFiles } } }));
    }
    this.bumpFileContentRevisions(id, affectedPaths);
    this.scheduleChanges();
  }

  /** One coalesced, delayed read per repository; never retries a mutation. */
  queueRepositoryStatusRefresh(repositoryId: string, onError?: (error: WorkspaceRepositoryError) => void): void {
    this.invalidate(repositoryId, "status", [], onError);
  }

  private bumpFileContentRevisions(repositoryId: string, paths: string[] | Set<string> | null | undefined): void {
    if (paths === undefined || this.disposed || !Object.hasOwn(this._state.repositories, repositoryId)) return;
    const changed = paths === null ? null : new Set(paths);
    if (changed?.size === 0) return;
    this.nextContentRevision += 1;
    if (changed === null) {
      // The counter advances at least as fast as any path's revision. This
      // lets a coarse refresh retire all old path entries without reusing keys.
      this.replace({
        fileContentEpochs: copyRecord(this._state.fileContentEpochs, { [repositoryId]: this.nextContentRevision }),
        fileContentRevisions: copyRecord(this._state.fileContentRevisions, { [repositoryId]: Object.create(null) }),
      });
      return;
    }
    // A Git path may be "__proto__" or "constructor".
    const revisions = copyRecord(this._state.fileContentRevisions[repositoryId]);
    for (const path of changed) revisions[path] = (revisions[path] ?? 0) + 1;
    this.replace({ fileContentRevisions: copyRecord(this._state.fileContentRevisions, { [repositoryId]: revisions }) });
  }

  restore(): Promise<ClientWorkspaceState> {
    this.assertLegacyTabOwnership();
    return this.serializeStateOperation(() => this.restoreWorkspace());
  }

  private async restoreWorkspace(): Promise<ClientWorkspaceState> {
    const lifecycle = ++this.lifecycleGeneration;
    this.replace({ restoring: true, error: undefined });

    try {
      const metadata = await this.loadMetadata();
      if (lifecycle !== this.lifecycleGeneration) return this.state;
      const repositories = await this.client.listRepositories(this.readRequests.signal);
      if (lifecycle !== this.lifecycleGeneration) return this.state;

      const catalog = new Map(repositories.filter((repository) => isRepositorySummary(repository)).map((repository) => [repository.id, repository]));
      const openIds = uniqueValidIds(metadata.openRepositoryIds).filter((id) => catalog.has(id));
      const recentRepositories = metadata.recentRepositories
        .filter((recent) => catalog.has(recent.repositoryId))
        .sort(compareRecents)
        .slice(0, this.recentLimit);
      const activeRepositoryId = metadata.activeRepositoryId && openIds.includes(metadata.activeRepositoryId)
        ? metadata.activeRepositoryId
        : openIds[0] ?? null;

      const repositoryStates: Record<string, WorkspaceRepositoryState> = Object.create(null);
      for (const id of openIds) {
        const repository = catalog.get(id)!;
        repositoryStates[id] = {
          repository,
          error: repository.missing ? { message: "Repository directory is missing. Restore it and open the repository to retry." } : undefined,
          loading: !repository.missing,
          refreshing: !repository.missing,
        };
      }
      this.replace({
        openRepositoryIds: openIds,
        recentRepositories,
        activeRepositoryId,
        repositories: repositoryStates,
        restoring: true,
        opening: false,
        refreshing: false,
        error: undefined,
      });

      const availableIds = openIds.filter((id) => !catalog.get(id)?.missing);
      if (lifecycle !== this.lifecycleGeneration) return this.state;
      if (availableIds.length) await this.refreshRepositories(availableIds);
      if (lifecycle !== this.lifecycleGeneration) return this.state;
      this.replace({ restoring: false });
      await this.persist();
      return this.state;
    } catch (error) {
      if (lifecycle === this.lifecycleGeneration) {
        this.replace({ restoring: false, error: toWorkspaceError(error) });
      }
      throw error;
    }
  }

  async openRepositoryPath(path: string): Promise<ClientWorkspaceState> {
    this.assertLegacyTabOwnership();
    if (!path.trim()) throw new TypeError("Repository path cannot be empty");
    return this.serializeStateOperation(() => this.openRepositoryPathOperation(path));
  }

  /** Open a worktree as a distinct tab, rejecting an existing canonical target. */
  async openRepositoryPathInNewTab(path: string): Promise<ClientWorkspaceState> {
    this.assertLegacyTabOwnership();
    if (!path.trim()) throw new TypeError("Repository path cannot be empty");
    return this.serializeStateOperation(() => this.openRepositoryPathOperation(path, true));
  }

  /** Replace one open tab with another repository path without adding a tab. */
  async switchRepositoryPath(path: string, repositoryId: string): Promise<ClientWorkspaceState> {
    this.assertLegacyTabOwnership();
    if (!path.trim()) throw new TypeError("Repository path cannot be empty");
    return this.serializeStateOperation(() => this.switchRepositoryPathOperation(path, repositoryId));
  }

  async createRepository(
    parentPath: string,
    name: string,
    options: { initialBranch?: string; initializeLfs?: boolean } = {},
  ): Promise<ClientWorkspaceState> {
    this.assertLegacyTabOwnership();
    if (!parentPath.trim()) throw new TypeError("Repository parent path cannot be empty");
    if (!name.trim()) throw new TypeError("Repository name cannot be empty");
    return this.serializeStateOperation(() => this.createRepositoryOperation(parentPath, name, options));
  }

  private async createRepositoryOperation(
    parentPath: string,
    name: string,
    options: { initialBranch?: string; initializeLfs?: boolean },
  ): Promise<ClientWorkspaceState> {
    const lifecycle = this.lifecycleGeneration;
    this.replace({ opening: true, error: undefined });
    try {
      const result = await this.client.createRepository(parentPath, name, options);
      if (lifecycle !== this.lifecycleGeneration) return this.state;
      this.addHydratedRepository(result.repository, result.snapshot);
      await this.persist();
      return this.state;
    } catch (error) {
      if (lifecycle === this.lifecycleGeneration) this.replace({ error: toWorkspaceError(error) });
      throw error;
    } finally {
      if (lifecycle === this.lifecycleGeneration) this.replace({ opening: false });
    }
  }

  private async openRepositoryPathOperation(path: string, requireNew = false): Promise<ClientWorkspaceState> {
    const lifecycle = this.lifecycleGeneration;
    this.replace({ opening: true, error: undefined });
    try {
      const result = await this.client.openRepository(path);
      if (lifecycle !== this.lifecycleGeneration) return this.state;
      if (requireNew && this._state.openRepositoryIds.includes(assertRepositoryId(result.repository.id))) {
        throw new CheckoutAlreadyOpenError();
      }
      this.addHydratedRepository(result.repository, result.snapshot);
      await this.persist();
      return this.state;
    } catch (error) {
      if (lifecycle === this.lifecycleGeneration) this.replace({ error: toWorkspaceError(error) });
      throw error;
    } finally {
      if (lifecycle === this.lifecycleGeneration) this.replace({ opening: false });
    }
  }

  private async switchRepositoryPathOperation(path: string, repositoryId: string): Promise<ClientWorkspaceState> {
    const replacedId = assertRepositoryId(repositoryId);
    if (!this._state.openRepositoryIds.includes(replacedId)) {
      throw new Error(`Repository is not open: ${replacedId}`);
    }

    const lifecycle = this.lifecycleGeneration;
    this.replace({ opening: true, error: undefined });
    try {
      const result = await this.client.openRepository(path);
      if (lifecycle !== this.lifecycleGeneration) return this.state;

      const replacementId = assertRepositoryId(result.repository.id);
      if (replacementId !== replacedId && this._state.openRepositoryIds.includes(replacementId)) {
        throw new CheckoutAlreadyOpenError();
      }
      const replacedIndex = this._state.openRepositoryIds.indexOf(replacedId);
      const openRepositoryIds = this._state.openRepositoryIds.filter(
        (id) => id !== replacedId && id !== replacementId,
      );
      openRepositoryIds.splice(Math.max(0, Math.min(replacedIndex, openRepositoryIds.length)), 0, replacementId);

      const retained = replacementId === replacedId
        ? { repositories: copyRecord(this._state.repositories) }
        : this.releaseRepository(replacedId);
      retained.repositories[replacementId] = {
        repository: result.repository, snapshot: result.snapshot, loading: false, refreshing: false,
      };

      this.replace({
        openRepositoryIds,
        ...retained,
        activeRepositoryId: replacementId,
        recentRepositories: touchRecent(this._state.recentRepositories, replacementId, this.recentLimit),
      });
      await this.persist();
      return this.state;
    } catch (error) {
      if (lifecycle === this.lifecycleGeneration) this.replace({ error: toWorkspaceError(error) });
      throw error;
    } finally {
      if (lifecycle === this.lifecycleGeneration) this.replace({ opening: false });
    }
  }

  async openKnownRepository(repositoryId: string): Promise<ClientWorkspaceState> {
    this.assertLegacyTabOwnership();
    return this.serializeStateOperation(() => this.openKnownRepositoryOperation(repositoryId));
  }

  private async openKnownRepositoryOperation(repositoryId: string): Promise<ClientWorkspaceState> {
    const id = assertRepositoryId(repositoryId);
    const generation = this.beginRequest(id);
    const lifecycle = this.lifecycleGeneration;
    this.replace({ opening: true, error: undefined });
    try {
      const result = await this.client.getRepositorySnapshot(id, this.readRequests.signal);
      if (!this.isCurrentGeneration(id, generation, lifecycle)) return this.state;
      if (result.repository?.id !== id) throw new Error(repositoryMismatch().message);
      this.addHydratedRepository(result.repository, result.snapshot);
      await this.persist();
      return this.state;
    } catch (error) {
      if (this.isCurrentGeneration(id, generation, lifecycle)) this.replace({ error: toWorkspaceError(error) });
      throw error;
    } finally {
      if (lifecycle === this.lifecycleGeneration) this.replace({ opening: false });
    }
  }

  selectRepository(repositoryId: string): Promise<void> {
    this.assertLegacyTabOwnership();
    return this.serializeStateOperation(async () => {
      const id = assertRepositoryId(repositoryId);
      if (!this._state.openRepositoryIds.includes(id)) throw new Error(`Repository is not open: ${id}`);
      this.replace({ activeRepositoryId: id });
      await this.persist();
    });
  }

  closeRepository(repositoryId: string): Promise<void> {
    this.assertLegacyTabOwnership();
    return this.serializeStateOperation(async () => {
      const id = assertRepositoryId(repositoryId);
      if (!this._state.openRepositoryIds.includes(id)) return;
      this.lifecycleGeneration += 1;
      const openRepositoryIds = this._state.openRepositoryIds.filter((candidate) => candidate !== id);
      const activeRepositoryId = this._state.activeRepositoryId === id ? openRepositoryIds[0] ?? null : this._state.activeRepositoryId;
      this.replace({ ...this.releaseRepository(id), openRepositoryIds, activeRepositoryId, opening: false, refreshing: false, restoring: false });
      await this.persist();
    });
  }

  async removeRepository(repositoryId: string): Promise<ClientWorkspaceState> {
    this.assertLegacyTabOwnership();
    return this.serializeStateOperation(() => this.removeRepositoryOperation(repositoryId));
  }

  private async removeRepositoryOperation(repositoryId: string): Promise<ClientWorkspaceState> {
    const id = assertRepositoryId(repositoryId);
    const lifecycle = this.lifecycleGeneration;
    this.replace({ opening: true, error: undefined });

    try {
      await this.client.removeRepository(id);
      if (lifecycle !== this.lifecycleGeneration) return this.state;
      return await this.forgetRepositoryOperation(id);
    } catch (error) {
      if (lifecycle === this.lifecycleGeneration) this.replace({ error: toWorkspaceError(error) });
      throw error;
    } finally {
      if (lifecycle === this.lifecycleGeneration) this.replace({ opening: false });
    }
  }

  /** The server already removed this catalog entry with its worktree. */
  forgetRepository(repositoryId: string): Promise<ClientWorkspaceState> {
    this.assertLegacyTabOwnership();
    return this.serializeStateOperation(() => this.forgetRepositoryOperation(assertRepositoryId(repositoryId)));
  }

  private releaseRepository(id: string) {
    this.requestGenerations.delete(id);
    this.discardCheckpoints.delete(id);
    this.statusRefreshErrors.delete(id);
    this.metadataRevisions.delete(id);
    this.clearPendingChange(id);

    const repositories = copyRecord(this._state.repositories);
    const fileContentRevisions = copyRecord(this._state.fileContentRevisions);
    const fileContentEpochs = copyRecord(this._state.fileContentEpochs);
    delete repositories[id];
    delete fileContentRevisions[id];
    delete fileContentEpochs[id];
    return { repositories, fileContentRevisions, fileContentEpochs };
  }

  private async forgetRepositoryOperation(id: string): Promise<ClientWorkspaceState> {
    this.lifecycleGeneration += 1;
    const openRepositoryIds = this._state.openRepositoryIds.filter((candidate) => candidate !== id);
    const recentRepositories = this._state.recentRepositories.filter((recent) => recent.repositoryId !== id);
    const activeRepositoryId = this._state.activeRepositoryId === id
      ? openRepositoryIds[0] ?? null
      : this._state.activeRepositoryId;

    this.replace({
      ...this.releaseRepository(id),
      openRepositoryIds,
      recentRepositories,
      activeRepositoryId,
      opening: false,
      refreshing: false,
      restoring: false,
    });
    await this.persist();
    return this.state;
  }

  removeRecentRepository(repositoryId: string): Promise<void> {
    return this.serializeStateOperation(async () => {
      const id = assertRepositoryId(repositoryId);
      this.replace({ recentRepositories: this._state.recentRepositories.filter((recent) => recent.repositoryId !== id) });
      await this.persist();
    });
  }

  async refreshRepository(repositoryId: string): Promise<ClientWorkspaceState> {
    return this.serializeSessionRefresh(() => this.refreshRepositories([assertRepositoryId(repositoryId)]));
  }

  /** Refresh working-tree state without reloading history when a mutation cannot return a snapshot. */
  async refreshRepositoryStatus(repositoryId: string): Promise<ClientWorkspaceState> {
    return this.serializeSessionRefresh(async (signal) => {
      const id = assertRepositoryId(repositoryId);
      if (this._state.openRepositoryIds.includes(id)) {
        if (this.pendingChanges.get(id) === "status") this.bumpFileContentRevisions(id, this.clearPendingChange(id));
        if (signal.aborted) return this.state;
        const error = await this.refreshStatus(id);
        this.settleStatusRefresh(id, signal, error);
      }
      return this.state;
    });
  }

  /** Adopt a snapshot computed under the server's mutation lock. */
  async applyMutationSnapshot(
    repositoryId: string,
    repository: RepositorySummary,
    snapshot: RepositorySnapshot,
  ): Promise<ClientWorkspaceState> {
    return this.serializeSessionRefresh(async () => {
      const id = assertRepositoryId(repositoryId);
      if (!this._state.openRepositoryIds.includes(id)) return this.state;
      // The mutation already ran. A mismatched receipt requires a scoped read.
      if (repository?.id !== id) return this.refreshRepositories([id]);

      // The server snapshot has no observation watermark. An external change
      // may have been observed and refreshed after capture but before this
      // response, so neither queued nor already-drained events prove freshness.
      this.beginRequest(id);
      this.pendingChanges.set(id, "snapshot");
      this.updateRepository(id, () => ({ repository, snapshot, loading: false, refreshing: false }));
      this.scheduleChanges();
      return this.state;
    });
  }

  private clearPendingChange(id: string): Set<string> | null | undefined {
    this.pendingChanges.delete(id);
    const paths = this.pendingStatusPaths.get(id);
    this.pendingStatusPaths.delete(id);
    if (!this.pendingChanges.size) {
      clearTimeout(this.updateTimer);
      this.updateTimer = undefined;
    }
    return paths;
  }

  private settleStatusRefresh(id: string, signal: AbortSignal, error: WorkspaceRepositoryError | undefined): void {
    if (signal.aborted || this.pendingChanges.has(id)) return;
    const notify = this.statusRefreshErrors.get(id);
    this.statusRefreshErrors.delete(id);
    if (error) notify?.(error);
  }

  private serializeSessionRefresh(operation: (signal: AbortSignal) => Promise<ClientWorkspaceState>): Promise<ClientWorkspaceState> {
    // Capture the session at queue time. Old requests may finish after a reconnect.
    const { signal } = this.readRequests;
    return this.serializeStateOperation(async () => signal.aborted ? this.state : operation(signal));
  }

  async prefetchCommitFiles(repositoryId: string, commitHashes: string[]): Promise<void> {
    if (this.disposed) throw new Error("Workspace is disposed.");
    await this.client.prefetchCommitFiles(assertRepositoryId(repositoryId), commitHashes, this.readRequests.signal);
  }

  private async refreshRepositories(repositoryIds: string[]): Promise<ClientWorkspaceState> {
    const ids = uniqueValidIds(repositoryIds).filter((id) => this._state.openRepositoryIds.includes(id));
    if (!ids.length) return this.state;
    const lifecycle = this.lifecycleGeneration;
    const { signal } = this.readRequests;
    const generations = new Map(ids.map((id) => [id, this.beginRequest(id)]));
    this.updateRepositories(ids, (repository) => ({ ...repository, refreshing: true, loading: !repository.snapshot }));
    if (signal.aborted) return this.state;
    this.replace({ refreshing: true, error: undefined });
    if (signal.aborted) return this.state;

    try {
      const result = await this.client.refreshRepositories(ids, signal);
      const returned = new Map(result.repositories.map((item) => [item.repositoryId, item]));
      for (const id of ids) {
        const generation = generations.get(id)!;
        if (!this.isCurrentRequest(id, generation, lifecycle)) continue;
        const item = returned.get(id);
        this.applyRefreshItem(id, item);
      }
    } catch (error) {
      for (const id of ids) {
        const generation = generations.get(id)!;
        if (this.isCurrentRequest(id, generation, lifecycle)) this.setRepositoryError(id, toWorkspaceError(error));
      }
    } finally {
      for (const id of ids) {
        const generation = generations.get(id)!;
        // Reads are serialized here. A watcher or receipt can supersede their
        // data generation while they own the loading flags; settle those flags
        // and retain the full refresh demand for refs/stashes, not only status.
        if (lifecycle === this.lifecycleGeneration && this._state.openRepositoryIds.includes(id)) {
          if (!this.isCurrentRequest(id, generation, lifecycle)) this.pendingChanges.set(id, "snapshot");
          this.updateRepository(id, (repository) => ({ ...repository, loading: false, refreshing: false }));
        }
      }
      if (lifecycle === this.lifecycleGeneration) this.replace({ refreshing: false });
      this.scheduleChanges();
    }

    return this.state;
  }

  private applyRefreshItem(repositoryId: string, item: RepositoryRefreshItem | undefined): void {
    if (!item) {
      this.setRepositoryError(repositoryId, { code: "missing_refresh_result", message: "The server did not return a refresh result" });
      return;
    }
    if (item.error) {
      this.setRepositoryError(repositoryId, toWorkspaceError(item.error));
      return;
    }
    if (!item.repository || !item.snapshot) {
      this.setRepositoryError(repositoryId, { code: "invalid_refresh_result", message: "The server returned an incomplete repository refresh" });
      return;
    }
    if (item.repository.id !== repositoryId) {
      this.setRepositoryError(repositoryId, repositoryMismatch());
      return;
    }
    this.updateRepository(repositoryId, () => ({ repository: item.repository!, snapshot: item.snapshot, loading: false, refreshing: false }));
  }

  private addHydratedRepository(repository: RepositorySummary, snapshot: RepositorySnapshot): void {
    const id = assertRepositoryId(repository.id);
    const openRepositoryIds = this._state.openRepositoryIds.includes(id)
      ? [...this._state.openRepositoryIds]
      : [...this._state.openRepositoryIds, id];
    const repositories = copyRecord(this._state.repositories, {
      [id]: { repository, snapshot, loading: false, refreshing: false },
    });
    this.replace({
      openRepositoryIds,
      repositories,
      activeRepositoryId: id,
      recentRepositories: touchRecent(this._state.recentRepositories, id, this.recentLimit),
    });
  }

  private updateRepositories(ids: string[], update: (repository: WorkspaceRepositoryState) => WorkspaceRepositoryState): void {
    const repositories = copyRecord(this._state.repositories);
    for (const id of ids) {
      if (repositories[id]) repositories[id] = update(repositories[id]);
    }
    this.replace({ repositories });
  }

  private updateRepository(id: string, update: (repository: WorkspaceRepositoryState) => WorkspaceRepositoryState): void {
    const repository = this._state.repositories[id];
    if (!repository) return;
    this.replace({ repositories: copyRecord(this._state.repositories, { [id]: update(repository) }) });
  }

  private setRepositoryError(id: string, error: WorkspaceRepositoryError): WorkspaceRepositoryError {
    this.updateRepository(id, (repository) => ({ ...repository, error, loading: false, refreshing: false }));
    return error;
  }

  private beginRequest(repositoryId: string): number {
    const generation = ++this.nextRequestGeneration;
    this.requestGenerations.set(repositoryId, generation);
    return generation;
  }

  private isCurrentRequest(repositoryId: string, generation: number, lifecycle = this.lifecycleGeneration): boolean {
    return this.isCurrentGeneration(repositoryId, generation, lifecycle) && this._state.openRepositoryIds.includes(repositoryId);
  }

  private isCurrentGeneration(repositoryId: string, generation: number, lifecycle: number): boolean {
    return lifecycle === this.lifecycleGeneration && this.requestGenerations.get(repositoryId) === generation;
  }

  private replace(partial: Partial<ClientWorkspaceState>): void {
    this._state = { ...this._state, ...partial };
    this.notify();
  }

  private notify(): void {
    const state = this.state;
    for (const listener of this.listeners) listener(state);
  }

  private async persist(): Promise<void> {
    this.metadataWrite = this.metadataWrite.catch(() => undefined).then(async () => {
      if (this.disposed) return;
      const previous = await this.loadMetadata();
      if (this.disposed) return;
      const metadata = stateToMetadata(this._state);
      if (this.tabOwnership === "external") {
        metadata.openRepositoryIds = [...previous.openRepositoryIds];
        metadata.activeRepositoryId = previous.activeRepositoryId;
      }
      await this.metadataAdapter.save(this.identity, metadata);
      this.metadata = metadata;
    });
    return this.metadataWrite;
  }

  private assertLegacyTabOwnership(): void {
    if (this.tabOwnership !== "legacy") throw new Error("Application tabs are owned by the external coordinator.");
  }

  private serializeStateOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.stateOperation.then(() => {
      if (this.disposed) throw new Error("Workspace is disposed.");
      return operation();
    });
    this.stateOperation = result.then(() => undefined, () => undefined);
    return result;
  }

  private async loadMetadata(): Promise<WorkspaceMetadata> {
    if (this.metadata) return this.metadata;
    if (!this.metadataLoad) {
      this.metadataLoad = this.metadataAdapter.load(this.identity).then(normalizeMetadata);
      this.metadataLoad.then(
        (metadata) => {
          this.metadata = metadata;
          this.metadataLoad = undefined;
        },
        () => {
          this.metadataLoad = undefined;
        },
      );
    }
    return this.metadataLoad;
  }
}

function normalizeMetadata(metadata: WorkspaceMetadata | null): WorkspaceMetadata {
  return metadata ?? createEmptyWorkspaceMetadata();
}

function stateToMetadata(state: ClientWorkspaceState): WorkspaceMetadata {
  return {
    schemaVersion: 1,
    openRepositoryIds: [...state.openRepositoryIds],
    recentRepositories: state.recentRepositories.map((recent) => ({ ...recent })),
    activeRepositoryId: state.activeRepositoryId,
  };
}

function touchRecent(recents: WorkspaceRecentMetadata[], repositoryId: string, limit: number): WorkspaceRecentMetadata[] {
  const now = Date.now();
  return [
    { repositoryId, lastOpenedAt: now, order: 0 },
    ...recents.filter((recent) => recent.repositoryId !== repositoryId).map((recent, index) => ({ ...recent, order: index + 1 })),
  ].slice(0, limit);
}

function compareRecents(left: WorkspaceRecentMetadata, right: WorkspaceRecentMetadata): number {
  return left.order - right.order || right.lastOpenedAt - left.lastOpenedAt;
}

function uniqueValidIds(ids: readonly string[]): string[] {
  return [...new Set(ids.filter(isWorkspaceId))];
}

// Repository IDs and paths can be "__proto__" or "constructor". Keep those
// ordinary keys through projections, updates, and copies for subscribers.
function copyRecord<T>(source?: Record<string, T>, changes?: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null), source, changes);
}

function indexById<T>(ids: readonly string[], lookup: (id: string) => T): Record<string, T> {
  const entries: Record<string, T> = Object.create(null);
  for (const id of ids) entries[id] = lookup(id);
  return entries;
}

function repositoryMismatch(): WorkspaceRepositoryError {
  return { code: "invalid_refresh_result", message: "Server returned a different repository." };
}

function isRepositorySummary(value: unknown): value is RepositorySummary {
  if (!value || typeof value !== "object") return false;
  const repository = value as Partial<RepositorySummary>;
  return typeof repository.id === "string"
    && typeof repository.path === "string"
    && typeof repository.root === "string";
}

function toWorkspaceError(error: unknown): WorkspaceRepositoryError {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
    return { code, message: error.message };
  }
  return { message: String(error) };
}

function cloneState(state: ClientWorkspaceState): ClientWorkspaceState {
  const repositories: Record<string, WorkspaceRepositoryState> = Object.create(null);
  for (const [id, repository] of Object.entries(state.repositories)) {
    repositories[id] = {
      ...repository,
      repository: { ...repository.repository },
      error: repository.error ? { ...repository.error } : undefined,
    };
  }
  return {
    ...state,
    openRepositoryIds: [...state.openRepositoryIds],
    recentRepositories: state.recentRepositories.map((recent) => ({ ...recent })),
    repositories,
    fileContentRevisions: indexById(Object.keys(state.fileContentRevisions), (id) => copyRecord(state.fileContentRevisions[id])),
    fileContentEpochs: copyRecord(state.fileContentEpochs),
    error: state.error ? { ...state.error } : undefined,
  };
}
