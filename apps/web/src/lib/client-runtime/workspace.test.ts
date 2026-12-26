import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitGuiClient } from "@gitgui/client-runtime";
import type { OrderedEventEnvelope, RepositorySnapshot, RepositorySummary } from "@gitgui/contracts";
import { ClientWorkspace, fileContentRevision } from "./workspace";
import { InMemoryWorkspaceMetadataAdapter } from "./metadata";

afterEach(() => vi.useRealTimers());

function setup(tabOwnership: "legacy" | "external", environmentId = "one", watching = true, missing = false) {
  vi.useFakeTimers();
  const repository: RepositorySummary = { id: "repo-one", name: "One", path: "/one", root: "/one", isWorktree: false, ...(missing ? { missing: true } : {}) };
  const snapshot: RepositorySnapshot = {
    info: { path: "/one", root: "/one" },
    status: { currentBranch: "main", headOid: "a", ahead: 0, behind: 0, changedFiles: [] },
    commits: [], graph: { commits: [], edges: [], headLane: null, width: 1 }, refs: [], stashes: [], worktrees: [],
  };
  let event: ((event: OrderedEventEnvelope) => void) | undefined;
  let gap: (() => void) | undefined;
  const client = {
    serverWelcome: { capabilities: watching ? ["repositories.watch"] : [] },
    on: vi.fn((_name, listener) => { event = listener; return () => { event = undefined; }; }),
    onSequenceGap: vi.fn((listener) => { gap = listener; return () => { gap = undefined; }; }),
    listRepositories: vi.fn(async () => [repository]),
    refreshRepositories: vi.fn(async (_ids?: string[], _signal?: AbortSignal) => ({ repositories: [{ repositoryId: repository.id, repository, snapshot }] })),
    getGitStatus: vi.fn(async (_id?: string, _signal?: AbortSignal) => ({ repository, status: { ...snapshot.status } })),
    prefetchCommitFiles: vi.fn(async (_id: string, _hashes: string[], _signal: AbortSignal) => {}),
  };
  const metadata = new InMemoryWorkspaceMetadataAdapter([{ identity: { environmentId }, metadata: {
    schemaVersion: 1, openRepositoryIds: [repository.id], activeRepositoryId: repository.id,
    recentRepositories: [{ repositoryId: repository.id, order: 0, lastOpenedAt: 1 }],
  } }]);
  const workspace = new ClientWorkspace({ client: client as unknown as GitGuiClient, identity: { environmentId }, metadataAdapter: metadata, tabOwnership });
  return { workspace, client, snapshot, repository, metadata, emit(kind: "status" | "snapshot", repositoryId = repository.id, paths?: string[]) {
    event?.({ type: "event", sequence: 1, event: "repository.changed", payload: { repositoryId, kind, ...(paths ? { paths } : {}) } });
  }, gap: () => gap?.() };
}

async function fixture(environmentId = "one", watching = true, missing = false) {
  const f = setup("legacy", environmentId, watching, missing);
  f.workspace.startUpdates();
  await f.workspace.restore();
  if (missing) expect(f.client.refreshRepositories).not.toHaveBeenCalled();
  f.client.refreshRepositories.mockClear();
  return f;
}

describe("repository targets", () => {
  it("preserves active reads, queued paths and discard checkpoints across reordering", async () => {
    const { workspace, repository, snapshot, client, emit } = setup("external");
    const second = { ...repository, id: "repo-two" };
    const prepared = [{ repository, snapshot }, { repository: second, snapshot }];
    expect(workspace.setRepositoryTargets([repository.id, second.id], repository.id, prepared)).toBe(true);
    workspace.startUpdates();
    const read = Promise.withResolvers<Awaited<ReturnType<typeof client.refreshRepositories>>>();
    client.refreshRepositories.mockReturnValueOnce(read.promise);
    const refreshing = workspace.refreshRepository(repository.id);
    await vi.advanceTimersByTimeAsync(0);
    const signal = client.refreshRepositories.mock.calls[0][1]!;
    emit("status", second.id, ["first"]);
    const checkpoint = workspace.beginDiscard(second.id);
    expect(workspace.setRepositoryTargets([second.id, repository.id], second.id)).toBe(false);
    expect(signal.aborted).toBe(false);
    expect(workspace.state.openRepositoryIds).toEqual([second.id, repository.id]);
    expect(workspace.state.activeRepositoryId).toBe(second.id);
    expect(workspace.state.repositories[repository.id].refreshing).toBe(true);
    emit("status", second.id, ["next"]);
    client.getGitStatus.mockResolvedValueOnce({ repository: second, status: snapshot.status });
    read.resolve({ repositories: [{ repositoryId: repository.id, repository, snapshot }] });
    await refreshing;
    await vi.advanceTimersByTimeAsync(100);
    expect(client.getGitStatus).not.toHaveBeenCalled();
    workspace.reconcileDiscard(checkpoint, ["discarded"], []);
    await vi.advanceTimersByTimeAsync(100);
    expect(client.getGitStatus).toHaveBeenCalledExactlyOnceWith(second.id, signal);
    expect(workspace.state.fileContentRevisions[second.id]).toEqual({ first: 1, next: 1, discarded: 1 });
    expect(client.refreshRepositories).toHaveBeenCalledOnce();
    expect(client.listRepositories).not.toHaveBeenCalled();
    expect(workspace.setRepositoryTargets([second.id])).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(workspace.state.repositories[repository.id]).toBeUndefined();
    workspace.dispose();
  });

  it("keeps the prepared snapshot but no live service or private receipt fields on refresh failure", async () => {
    const { workspace, repository, snapshot, client } = setup("external");
    const receipt = { repository, snapshot, environmentId: "one", generation: 1, service: { workspace } };
    workspace.setRepositoryTargets([repository.id], repository.id, [receipt]);
    client.refreshRepositories.mockRejectedValueOnce(new Error("offline"));
    const state = await workspace.hydrate();
    expect(state.repositories[repository.id]).toEqual({
      repository, snapshot, error: { message: "offline" }, refreshing: false, loading: false,
    });
    expect(state.repositories[repository.id].snapshot).toBe(snapshot);
    expect(() => JSON.stringify(state)).not.toThrow();
    workspace.dispose();
  });

  it("isolates a wrong nested ID in a batch and applies valid replies for the other checkouts", async () => {
    const { workspace, repository, snapshot, client } = setup("external");
    const second = { ...repository, id: "repo-two" };
    const latest = { ...snapshot, status: { ...snapshot.status, currentBranch: "second" } };
    workspace.setRepositoryTargets([repository.id, second.id], repository.id, [{ repository, snapshot }]);
    client.listRepositories.mockResolvedValueOnce([repository, second]);
    client.refreshRepositories.mockResolvedValueOnce({ repositories: [
      { repositoryId: repository.id, repository: second, snapshot: latest },
      { repositoryId: second.id, repository: second, snapshot: latest },
    ] });
    const state = await workspace.hydrate();
    expect(state.repositories[repository.id]).toMatchObject({
      repository, refreshing: false, error: { code: "invalid_refresh_result" },
    });
    expect(state.repositories[repository.id].snapshot).toBe(snapshot);
    expect(state.repositories[second.id].snapshot).toBe(latest);
    expect(state.repositories[second.id].error).toBeUndefined();
    workspace.dispose();
  });

  it("serializes hydration and the invalidating watcher read without a third refresh", async () => {
    const { workspace, client, repository, snapshot, emit } = setup("external");
    workspace.setRepositoryTargets([repository.id]);
    workspace.startUpdates();
    const first = Promise.withResolvers<Awaited<ReturnType<typeof client.refreshRepositories>>>();
    const second = Promise.withResolvers<Awaited<ReturnType<typeof client.refreshRepositories>>>();
    client.refreshRepositories.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const hydration = workspace.hydrate();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.refreshRepositories).toHaveBeenCalledOnce();
    emit("snapshot", repository.id, ["changed"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(client.refreshRepositories).toHaveBeenCalledOnce();
    first.resolve({ repositories: [{ repositoryId: repository.id, repository, snapshot }] });
    await hydration;
    await vi.advanceTimersByTimeAsync(100);
    expect(client.refreshRepositories).toHaveBeenCalledTimes(2);
    expect(workspace.state.refreshing).toBe(true);
    expect(workspace.state.repositories[repository.id]).toMatchObject({ refreshing: true, loading: true });
    expect(workspace.state.repositories[repository.id].snapshot).toBeUndefined();
    const latest = { ...snapshot, status: { ...snapshot.status, currentBranch: "latest" } };
    second.resolve({ repositories: [{ repositoryId: repository.id, repository, snapshot: latest }] });
    await vi.advanceTimersByTimeAsync(500);
    expect(client.refreshRepositories).toHaveBeenCalledTimes(2);
    expect(workspace.state.refreshing).toBe(false);
    expect(workspace.state.repositories[repository.id]).toMatchObject({ refreshing: false, loading: false, snapshot: latest });
    expect(workspace.state.fileContentRevisions[repository.id]).toEqual({ changed: 1 });
    workspace.dispose();
  });

  it("drops closed request tokens and ignores late hydration after reopening the same ID", async () => {
    const { workspace, client, repository, snapshot, emit } = setup("external");
    workspace.setRepositoryTargets([repository.id]);
    workspace.startUpdates();
    const old = Promise.withResolvers<Awaited<ReturnType<typeof client.refreshRepositories>>>();
    client.refreshRepositories.mockReturnValueOnce(old.promise);
    const hydration = workspace.hydrate();
    await vi.advanceTimersByTimeAsync(0);
    const oldSignal = client.refreshRepositories.mock.calls[0][1]!;
    emit("snapshot", repository.id, ["old"]);
    const queued = workspace.hydrate();
    workspace.setRepositoryTargets([]);
    expect(oldSignal.aborted).toBe(true);
    expect(workspace["requestGenerations"].size).toBe(0);
    workspace.invalidateFileContent(repository.id, ["closed"]);
    expect(workspace.state.fileContentRevisions[repository.id]).toBeUndefined();
    workspace.setRepositoryTargets([repository.id]);
    workspace.startUpdates();
    await workspace.hydrate();
    old.resolve({ repositories: [{ repositoryId: repository.id, repository, snapshot: { ...snapshot } }] });
    await Promise.all([hydration, queued]);
    await vi.advanceTimersByTimeAsync(200);
    expect(client.listRepositories).toHaveBeenCalledTimes(2);
    expect(client.refreshRepositories).toHaveBeenCalledTimes(2);
    expect(workspace.state.repositories[repository.id].snapshot).toBe(snapshot);
    expect(workspace.state.fileContentRevisions[repository.id]).toEqual({});
    workspace.dispose();
  });

  it.each(["legacy", "external"] as const)("restores object-property IDs in %s mode without inherited entries", async (mode) => {
    const { workspace, client, metadata, repository, snapshot } = setup(mode);
    const ids = ["constructor", "__proto__", "toString"];
    const catalog = ids.map((id) => ({ ...repository, id, name: id + " cached" }));
    await metadata.save({ environmentId: workspace.environmentId }, {
      schemaVersion: 1, openRepositoryIds: ids, activeRepositoryId: ids[1], recentRepositories: [],
    });
    await workspace.restorePlaceholders(catalog);
    if (mode === "external") workspace.setRepositoryTargets(ids, ids[1]);
    expect(ids.map((id) => workspace.state.repositories[id].repository)).toEqual(catalog);
    client.listRepositories.mockResolvedValueOnce(catalog);
    client.refreshRepositories.mockResolvedValueOnce({ repositories: catalog.map((repository) => ({
      repositoryId: repository.id, repository, snapshot,
    })) });
    if (mode === "external") await workspace.hydrate();
    else await workspace.restore();
    expect(client.refreshRepositories).toHaveBeenCalledExactlyOnceWith(ids, expect.any(AbortSignal));
    for (const id of ids) {
      expect(Object.hasOwn(workspace.state.repositories, id)).toBe(true);
      expect(workspace.state.repositories[id].snapshot).toBe(snapshot);
      expect(fileContentRevision(workspace.state, id, "__proto__")).toBe(0);
      workspace.invalidateFileContent(id, ["__proto__"]);
      expect(fileContentRevision(workspace.state, id, "__proto__")).toBe(1);
    }
    if (mode === "external") workspace.setRepositoryTargets([]);
    else for (const id of ids) await workspace.closeRepository(id);
    for (const id of ids) {
      expect(workspace.state.repositories[id]).toBeUndefined();
      expect(fileContentRevision(workspace.state, id, "__proto__")).toBe(0);
    }
    workspace.dispose();
  });
});

describe("repository invalidations", () => {
  it("keeps the requested checkout on a mismatched status or mutation reply and only reads the requested ID", async () => {
    const { workspace, repository, client, snapshot } = await fixture();
    const wrong = { ...repository, id: "wrong" };
    const unexpected = { ...snapshot, status: { ...snapshot.status, ahead: 3 } };
    client.getGitStatus.mockResolvedValueOnce({ repository: wrong, status: unexpected.status });
    await workspace.refreshRepositoryStatus(repository.id);
    expect(workspace.state.repositories[repository.id].error?.code).toBe("invalid_refresh_result");
    expect(workspace.state.repositories[repository.id].repository).toEqual(repository);
    expect(workspace.state.repositories[repository.id].snapshot).toBe(snapshot);
    expect(client.refreshRepositories).not.toHaveBeenCalled();
    client.refreshRepositories.mockRejectedValueOnce(new Error("offline"));
    await workspace.applyMutationSnapshot(repository.id, wrong, unexpected);
    expect(client.refreshRepositories).toHaveBeenCalledExactlyOnceWith([repository.id], expect.any(AbortSignal));
    expect(workspace.state.repositories[repository.id].error?.message).toBe("offline");
    expect(workspace.state.repositories[repository.id].repository).toEqual(repository);
    expect(workspace.state.repositories[repository.id].snapshot).toBe(snapshot);
    Object.assign(client, { getRepositorySnapshot: async () => ({ repository: wrong, snapshot: unexpected }) });
    await expect(workspace.openKnownRepository("new")).rejects.toThrow("different repository");
    expect(workspace.state.openRepositoryIds).toEqual([repository.id]);
    workspace.dispose();
  });

  it.each(["success", "failure"])("settles a queued discard callback with an explicit status %s", async (outcome) => {
    const { workspace, repository, client, emit } = await fixture();
    const onError = vi.fn();
    workspace.queueRepositoryStatusRefresh(repository.id, onError);
    emit("status", repository.id, ["edited"]);
    if (outcome === "failure") client.getGitStatus.mockRejectedValueOnce(new Error("explicit"));
    await workspace.refreshRepositoryStatus(repository.id);
    expect(workspace.state.fileContentRevisions[repository.id]).toEqual({ edited: 1 });
    if (outcome === "failure") expect(onError).toHaveBeenCalledExactlyOnceWith({ message: "explicit", code: undefined });
    else expect(onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(client.getGitStatus).toHaveBeenCalledOnce();
    client.getGitStatus.mockRejectedValueOnce(new Error("unrelated"));
    emit("status");
    await vi.advanceTimersByTimeAsync(100);
    expect(workspace.state.repositories[repository.id].error?.message).toBe("unrelated");
    expect(onError).toHaveBeenCalledTimes(outcome === "failure" ? 1 : 0);
    workspace.dispose();
  });

  it("keeps the discard callback for a new snapshot invalidation during the explicit status read", async () => {
    const { workspace, repository, client, emit, snapshot } = await fixture();
    const onError = vi.fn();
    const read = Promise.withResolvers<Awaited<ReturnType<typeof client.getGitStatus>>>();
    client.getGitStatus.mockReturnValueOnce(read.promise);
    workspace.queueRepositoryStatusRefresh(repository.id, onError);
    const explicit = workspace.refreshRepositoryStatus(repository.id);
    await vi.advanceTimersByTimeAsync(0);
    emit("snapshot", repository.id, ["changed"]);
    read.resolve({ repository, status: snapshot.status });
    await explicit;
    expect(onError).not.toHaveBeenCalled();
    client.refreshRepositories.mockRejectedValueOnce({ code: "unavailable", message: "follow-up" });
    await vi.advanceTimersByTimeAsync(100);
    expect(onError).toHaveBeenCalledExactlyOnceWith({ code: "unavailable", message: "follow-up" });
    expect(workspace.state.fileContentRevisions[repository.id]).toEqual({ changed: 1 });
    workspace.dispose();
  });

  it("does not report a cached error for a status read superseded by a discard", async () => {
    const { workspace, repository, client, snapshot } = await fixture();
    client.getGitStatus.mockRejectedValueOnce(new Error("previous failure"));
    await workspace.refreshRepositoryStatus(repository.id);
    const onError = vi.fn();
    workspace.queueRepositoryStatusRefresh(repository.id, onError);
    const read = Promise.withResolvers<Awaited<ReturnType<typeof client.getGitStatus>>>();
    client.getGitStatus.mockReturnValueOnce(read.promise);
    const explicit = workspace.refreshRepositoryStatus(repository.id);
    await vi.advanceTimersByTimeAsync(0);
    const checkpoint = workspace.beginDiscard(repository.id);
    read.resolve({ repository, status: snapshot.status });
    await explicit;
    workspace.reconcileDiscard(checkpoint, [], []);
    expect(workspace.state.repositories[repository.id].error?.message).toBe("previous failure");
    expect(onError).not.toHaveBeenCalled();
    workspace.dispose();
  });

  it("does not let a previous session's explicit status settle the next session's callback", async () => {
    const { workspace, repository, client, snapshot } = await fixture();
    const old = Promise.withResolvers<Awaited<ReturnType<typeof client.getGitStatus>>>();
    const current = Promise.withResolvers<Awaited<ReturnType<typeof client.getGitStatus>>>();
    client.getGitStatus.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const oldError = vi.fn();
    const currentError = vi.fn();
    workspace.queueRepositoryStatusRefresh(repository.id, oldError);
    const before = workspace.refreshRepositoryStatus(repository.id);
    await vi.advanceTimersByTimeAsync(0);
    workspace.stopUpdates();
    workspace.startUpdates();
    workspace.queueRepositoryStatusRefresh(repository.id, currentError);
    const after = workspace.refreshRepositoryStatus(repository.id);
    await vi.advanceTimersByTimeAsync(0);
    old.resolve({ repository, status: snapshot.status });
    await before;
    current.reject(new Error("current"));
    await after;
    expect(oldError).not.toHaveBeenCalled();
    expect(currentError).toHaveBeenCalledExactlyOnceWith({ message: "current", code: undefined });
    workspace.dispose();
  });

  it("propagates busy and cancelled file prefetches so the same signature can be retried", async () => {
    const { workspace, client, repository } = await fixture();
    const prefetch = () => workspace.prefetchCommitFiles(repository.id, ["hash"]);
    client.prefetchCommitFiles.mockRejectedValueOnce(new Error("busy"));
    await expect(prefetch()).rejects.toThrow("busy");
    client.prefetchCommitFiles.mockImplementationOnce((_id, _hashes, signal) =>
      new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled")))));
    const pending = prefetch();
    workspace.stopUpdates();
    await expect(pending).rejects.toThrow("cancelled");
    workspace.startUpdates();
    await prefetch();
    expect(client.prefetchCommitFiles).toHaveBeenCalledTimes(3);
    workspace.dispose();
    await expect(prefetch()).rejects.toThrow("disposed");
    expect(client.prefetchCommitFiles).toHaveBeenCalledTimes(3);
  });

  it("refreshes immediately after reconnect and abandons the old batch and queued snapshot", async () => {
    const f = await fixture();
    const repository = f.workspace.state.repositories["repo-one"].repository;
    const second = { ...repository, id: "repo-two", path: "/two", root: "/two" };
    Object.assign(f.client, { getRepositorySnapshot: async () => ({ repository: second, snapshot: f.snapshot }) });
    await f.workspace.openKnownRepository(second.id);
    let finish!: (result: Awaited<ReturnType<typeof f.client.getGitStatus>>) => void;
    f.client.getGitStatus.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    f.emit("status");
    f.emit("status", second.id, ["old"]);
    await vi.advanceTimersByTimeAsync(100);
    const pending = f.workspace.applyMutationSnapshot(repository.id, repository, {
      ...f.snapshot, status: { ...f.snapshot.status, currentBranch: "old" },
    });
    const refreshes = [
      f.workspace.refreshRepositoryStatus(repository.id),
      f.workspace.refreshRepository(repository.id),
      f.workspace.refreshRepository(second.id),
    ];
    f.workspace.stopUpdates();
    f.workspace.startUpdates();
    f.emit("status", repository.id, ["new"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.getGitStatus).toHaveBeenCalledTimes(2);
    finish({ repository, status: f.snapshot.status });
    await Promise.all([pending, ...refreshes]);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.workspace.state.repositories[repository.id].snapshot?.status.currentBranch).toBe("main");
    expect(f.workspace.state.fileContentRevisions[repository.id]).toEqual({ new: 1 });
    expect(f.workspace.state.fileContentRevisions[second.id]).toBeUndefined();
    expect(f.client.getGitStatus).toHaveBeenCalledTimes(2);
    expect(f.client.refreshRepositories).not.toHaveBeenCalled();
    f.workspace.dispose();
  });

  it("tracks file edits even when the path matches an object property", async () => {
    const f = await fixture();
    for (let revision = 1; revision <= 2; revision++) {
      f.emit("status", "repo-one", ["__proto__", "constructor"]);
      await vi.advanceTimersByTimeAsync(100);
      const revisions = f.workspace.state.fileContentRevisions["repo-one"];
      expect(revisions["__proto__"]).toBe(revision);
      expect(revisions["constructor"]).toBe(revision);
    }
    f.workspace.dispose();
  });

  it("clears the opening flag when a watcher supersedes an open request", async () => {
    const f = await fixture();
    const repository = f.workspace.state.repositories["repo-one"].repository;
    Object.assign(f.client, { getRepositorySnapshot: async () => {
      f.emit("status");
      return { repository, snapshot: f.snapshot };
    } });
    await f.workspace.openKnownRepository(repository.id);
    expect(f.workspace.state.opening).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.getGitStatus).toHaveBeenCalledOnce();
    f.workspace.dispose();
  });

  it("opens another worktree in a new tab and rejects its canonical alias", async () => {
    const f = await fixture();
    const first = f.workspace.state.repositories["repo-one"].repository;
    const second = { ...first, id: "repo-two", root: "/two", path: "/two", isWorktree: true };
    Object.assign(f.client, { openRepository: vi.fn(async () => ({ repository: second, snapshot: f.snapshot })) });
    await f.workspace.openRepositoryPathInNewTab("/two");
    await expect(f.workspace.openRepositoryPathInNewTab("/alias-for-two")).rejects.toThrow("already open");
    expect(f.workspace.state.openRepositoryIds).toEqual(["repo-one", "repo-two"]);
    expect(f.workspace.state.activeRepositoryId).toBe("repo-two");
    f.workspace.dispose();
  });
  it("does not collapse open tabs when switching to an already open worktree", async () => {
    const f = await fixture();
    const first = f.workspace.state.repositories["repo-one"].repository;
    const second = { ...first, id: "repo-two", root: "/two", path: "/two", isWorktree: true };
    Object.assign(f.client, {
      getRepositorySnapshot: vi.fn(async () => ({ repository: second, snapshot: f.snapshot })),
      openRepository: vi.fn(async () => ({ repository: second, snapshot: f.snapshot })),
    });
    await f.workspace.openKnownRepository("repo-two");
    await expect(f.workspace.switchRepositoryPath("/two", "repo-one")).rejects.toThrow("already open");
    expect(f.workspace.state.openRepositoryIds).toEqual(["repo-one", "repo-two"]);
    expect(f.workspace.state.activeRepositoryId).toBe("repo-two");
    f.workspace.dispose();
  });
  it("drops queued changes, discard state and file revisions when a standalone tab is switched away and reopened", async () => {
    const { workspace, client, repository, snapshot, emit } = await fixture();
    const second = { ...repository, id: "repo-two", path: "/two", root: "/two" };
    Object.assign(client, {
      openRepository: async () => ({ repository: second, snapshot }),
      getRepositorySnapshot: async () => ({ repository, snapshot }),
    });
    const onError = vi.fn();
    workspace.invalidateFileContent(repository.id, ["old"]);
    emit("status");
    workspace.queueRepositoryStatusRefresh(repository.id, onError);
    const checkpoint = workspace.beginDiscard(repository.id);
    await workspace.switchRepositoryPath(second.path, repository.id);
    await workspace.openKnownRepository(repository.id);
    workspace.reconcileDiscard(checkpoint, ["stale"], []);
    await vi.advanceTimersByTimeAsync(100);
    expect(client.getGitStatus).not.toHaveBeenCalled();
    expect(workspace.repositoryMetadataRevision(repository.id)).toBe(0);
    expect(workspace.state.fileContentRevisions[repository.id]).toBeUndefined();
    client.getGitStatus.mockRejectedValueOnce(new Error("new checkout failure"));
    emit("status", repository.id, ["new"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(client.getGitStatus).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(workspace.state.fileContentRevisions[repository.id]).toEqual({ new: 1 });
    workspace.dispose();
  });
  it("parks a missing open repository until the user explicitly retries it", async () => {
    const f = await fixture("one", true, true);
    expect(f.workspace.state.openRepositoryIds).toEqual(["repo-one"]);
    expect(f.workspace.state.repositories["repo-one"].error?.message).toContain("missing");
    f.emit("snapshot");
    f.gap();
    await vi.advanceTimersByTimeAsync(240_000);
    expect(f.client.refreshRepositories).not.toHaveBeenCalled();
    expect(f.client.getGitStatus).not.toHaveBeenCalled();
    const restored = { ...f.workspace.state.repositories["repo-one"].repository, missing: undefined };
    Object.assign(f.client, { getRepositorySnapshot: vi.fn(async () => ({ repository: restored, snapshot: f.snapshot })) });
    await f.workspace.openKnownRepository("repo-one");
    expect(f.workspace.state.repositories["repo-one"].repository.missing).toBeUndefined();
    expect(f.workspace.state.repositories["repo-one"].error).toBeUndefined();
    f.workspace.dispose();
  });
  it("merges newer snapshot invalidations and paths while another repository's read is pending", async () => {
    const f = await fixture();
    const second = { ...f.workspace.state.repositories["repo-one"].repository, id: "repo-two", root: "/two", path: "/two" };
    Object.assign(f.client, { getRepositorySnapshot: vi.fn(async () => ({ repository: second, snapshot: f.snapshot })) });
    await f.workspace.openKnownRepository("repo-two");
    f.client.refreshRepositories.mockImplementation(async (ids = []) => ({ repositories: ids.map((id) => ({ repositoryId: id, repository: id === second.id ? second : f.workspace.state.repositories[id].repository, snapshot: f.snapshot })) }));
    let resolve!: (value: Awaited<ReturnType<typeof f.client.getGitStatus>>) => void;
    f.client.getGitStatus.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    f.emit("status", "repo-one");
    f.emit("status", "repo-two", ["old"]);
    await vi.advanceTimersByTimeAsync(100);
    const checkpoint = f.workspace.beginDiscard("repo-two");
    f.emit("snapshot", "repo-two", ["new"]);
    resolve({ repository: f.workspace.state.repositories["repo-one"].repository, status: f.snapshot.status });
    await vi.advanceTimersByTimeAsync(0);
    f.workspace.reconcileDiscard(checkpoint, [], []);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.refreshRepositories).toHaveBeenCalledExactlyOnceWith(["repo-two"], expect.any(AbortSignal));
    expect(f.workspace.state.fileContentRevisions["repo-two"]).toEqual({ old: 1, new: 1 });
    f.workspace.dispose();
  });
  it.each(["watcher", "discard"])("settles a full refresh superseded by %s and retains the full refresh demand", async (kind) => {
    const f = await fixture();
    let resolve!: (value: Awaited<ReturnType<typeof f.client.refreshRepositories>>) => void;
    f.client.refreshRepositories.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const refresh = f.workspace.refreshRepository("repo-one");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.workspace.state.repositories["repo-one"].refreshing).toBe(true);
    const checkpoint = kind === "discard" ? f.workspace.beginDiscard("repo-one") : undefined;
    if (kind === "watcher") f.emit("status");
    resolve({ repositories: [{ repositoryId: "repo-one", repository: f.workspace.state.repositories["repo-one"].repository, snapshot: f.snapshot }] });
    await refresh;
    expect(f.workspace.state.repositories["repo-one"].refreshing).toBe(false);
    if (checkpoint) f.workspace.reconcileDiscard(checkpoint, ["one"], ["one"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.refreshRepositories).toHaveBeenCalledTimes(2);
    expect(f.workspace.state.repositories["repo-one"].refreshing).toBe(false);
    expect(f.workspace.state.refreshing).toBe(false);
    f.workspace.dispose();
  });
  it("projects confirmed discard paths immediately while preserving staged rows and history", async () => {
    const f = await fixture();
    const one = { path: "one", originalPath: null, indexStatus: "M", worktreeStatus: "M" };
    const two = { path: "two", originalPath: null, indexStatus: ".", worktreeStatus: "M" };
    const other = { path: "other", originalPath: null, indexStatus: ".", worktreeStatus: "M" };
    f.snapshot.status.changedFiles = [one, two, other];
    const checkpoint = f.workspace.beginDiscard("repo-one");
    expect(f.workspace.state.repositories["repo-one"].snapshot?.status.changedFiles).toEqual([one, two, other]);
    f.workspace.reconcileDiscard(checkpoint, ["one", "two"], ["one", "two"]);
    const next = f.workspace.state.repositories["repo-one"];
    expect(next.snapshot?.status.changedFiles).toEqual([{ ...one, worktreeStatus: "." }, other]);
    expect(next.snapshot?.graph).toBe(f.snapshot.graph);
    expect(next.snapshot?.status.changedFiles[1]).toBe(other);
    expect(next.loading || next.refreshing).toBe(false);
    expect(f.workspace.state.fileContentRevisions["repo-one"]).toEqual({ one: 1, two: 1 });
    expect(f.client.getGitStatus).not.toHaveBeenCalled();
    f.workspace.dispose();
  });

  it("keeps newer edit observations and rejects an in-flight stale status response", async () => {
    const f = await fixture();
    const file = { path: "one", originalPath: null, indexStatus: ".", worktreeStatus: "M" };
    f.snapshot.status.changedFiles = [file];
    let resolve!: (result: Awaited<ReturnType<typeof f.client.getGitStatus>>) => void;
    f.client.getGitStatus.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const refresh = f.workspace.refreshRepositoryStatus("repo-one");
    await vi.advanceTimersByTimeAsync(0);
    const checkpoint = f.workspace.beginDiscard("repo-one");
    f.emit("status", "repo-one", ["one"]);
    f.workspace.reconcileDiscard(checkpoint, ["one"], ["one"]);
    expect(f.workspace.state.repositories["repo-one"].snapshot?.status.changedFiles).toEqual([file]);
    resolve({ repository: f.workspace.state.repositories["repo-one"].repository, status: { ...f.snapshot.status, changedFiles: [] } });
    await refresh;
    expect(f.workspace.state.repositories["repo-one"].snapshot?.status.changedFiles).toEqual([file]);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.getGitStatus).toHaveBeenCalledTimes(2);
    expect(f.workspace.state.repositories["repo-one"].snapshot?.status.changedFiles).toEqual([file]);
    f.workspace.dispose();
  });

  it("retains edits arriving during explicit reconciliation and deduplicates background reads", async () => {
    const f = await fixture();
    let resolve!: (result: Awaited<ReturnType<typeof f.client.getGitStatus>>) => void;
    f.client.getGitStatus.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const refresh = f.workspace.refreshRepositoryStatus("repo-one");
    await vi.advanceTimersByTimeAsync(0);
    const file = { path: "new edit", originalPath: null, indexStatus: ".", worktreeStatus: "M" };
    f.client.getGitStatus.mockResolvedValue({ repository: f.workspace.state.repositories["repo-one"].repository, status: { ...f.snapshot.status, changedFiles: [file] } });
    f.emit("status", "repo-one", [file.path]);
    f.workspace.queueRepositoryStatusRefresh("repo-one");
    f.workspace.queueRepositoryStatusRefresh("repo-one");
    resolve({ repository: f.workspace.state.repositories["repo-one"].repository, status: f.snapshot.status });
    await refresh;
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.getGitStatus).toHaveBeenCalledTimes(2);
    expect(f.workspace.state.repositories["repo-one"].snapshot?.status.changedFiles).toEqual([file]);
    expect(f.workspace.state.fileContentRevisions["repo-one"][file.path]).toBe(1);
    f.workspace.dispose();
  });

  it("bounds background work while discard is active and reports refresh failure without removing cached data", async () => {
    const f = await fixture();
    const checkpoint = f.workspace.beginDiscard("repo-one");
    f.emit("status");
    await vi.advanceTimersByTimeAsync(500);
    expect(f.client.getGitStatus).not.toHaveBeenCalled();
    f.workspace.reconcileDiscard(checkpoint, ["one"], []);
    const onError = vi.fn();
    f.client.getGitStatus.mockRejectedValueOnce(new Error("unavailable"));
    f.workspace.queueRepositoryStatusRefresh("repo-one", onError);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.getGitStatus).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledExactlyOnceWith({ message: "unavailable", code: undefined });
    expect(f.workspace.state.repositories["repo-one"].snapshot).toBe(f.snapshot);
    f.workspace.dispose();
  });

  it("ignores receipts superseded by a newer request, lifecycle, or closed repository", async () => {
    for (const supersede of ["request", "disconnect", "close"] as const) {
      const f = await fixture();
      const file = { path: "one", originalPath: null, indexStatus: ".", worktreeStatus: "M" };
      f.snapshot.status.changedFiles = [file];
      const checkpoint = f.workspace.beginDiscard("repo-one");
      if (supersede === "request") await f.workspace.refreshRepositoryStatus("repo-one");
      else if (supersede === "disconnect") f.workspace.stopUpdates();
      else await f.workspace.closeRepository("repo-one");
      f.workspace.reconcileDiscard(checkpoint, ["one"], ["one"]);
      if (supersede !== "close") expect(f.workspace.state.repositories["repo-one"].snapshot?.status.changedFiles).toEqual([file]);
      else expect(f.workspace.state.repositories["repo-one"]).toBeUndefined();
      f.workspace.dispose();
    }
  });
  it("forgets a server-removed worktree without requesting another catalog deletion", async () => {
    const f = await fixture();
    const remove = vi.fn();
    Object.assign(f.client, { removeRepository: remove });
    expect(f.workspace.state.recentRepositories.map((entry) => entry.repositoryId)).toEqual(["repo-one"]);
    await f.workspace.forgetRepository("repo-one");
    expect(remove).not.toHaveBeenCalled();
    expect(f.workspace.state.openRepositoryIds).toEqual([]);
    expect(f.workspace.state.activeRepositoryId).toBeNull();
    expect(f.workspace.state.repositories["repo-one"]).toBeUndefined();
    expect(f.workspace.state.recentRepositories.some((entry) => entry.repositoryId === "repo-one")).toBe(false);
    f.emit("snapshot");
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.refreshRepositories).not.toHaveBeenCalled();
    f.workspace.dispose();
  });

  it("coalesces edits into status reads and retains history identity", async () => {
    const f = await fixture();
    f.emit("status"); f.emit("status"); f.emit("status", "closed-repo");
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.getGitStatus).toHaveBeenCalledTimes(1);
    expect(f.client.refreshRepositories).not.toHaveBeenCalled();
    expect(f.workspace.state.repositories["repo-one"].snapshot).not.toBe(f.snapshot);
    expect(f.workspace.state.repositories["repo-one"].snapshot?.graph).toBe(f.snapshot.graph);
    f.workspace.dispose();
  });

  it("tracks same-status file invalidations only for affected paths", async () => {
    const f = await fixture();
    f.emit("status", "repo-one", ["src/open.ts"]);
    await vi.advanceTimersByTimeAsync(100);
    const revisions = f.workspace.state.fileContentRevisions["repo-one"];
    expect(revisions).toEqual({ "src/open.ts": 1 });
    f.emit("status", "repo-one", ["src/other.ts"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.workspace.state.fileContentRevisions["repo-one"]).toEqual({ "src/open.ts": 1, "src/other.ts": 1 });
    f.workspace.dispose();
  });

  it("treats a batch with invalid path hints as a possible metadata change", async () => {
    const f = await fixture();
    const previous = f.workspace.repositoryMetadataRevision("repo-one");
    f.emit("status", "repo-one", ["src/valid.ts", ""]);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.workspace.repositoryMetadataRevision("repo-one")).toBeGreaterThan(previous);
    expect(f.workspace.state.fileContentRevisions["repo-one"]).toEqual({});
    f.workspace.dispose();
  });

  it("refreshes a still-open diff after unfiltered index events and missed notifications", async () => {
    const f = await fixture();
    const revision = () => fileContentRevision(f.workspace.state, "repo-one", "open.txt");
    const original = revision();
    f.emit("status", "repo-one", ["open.txt"]);
    await vi.advanceTimersByTimeAsync(100);
    const targeted = revision();
    expect(targeted).toBeGreaterThan(original);
    f.emit("status", "repo-one", ["other.txt"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(revision()).toBe(targeted);
    f.emit("status", "repo-one", ["other.txt"]);
    f.emit("status");
    f.emit("status", "repo-one", ["another.txt"]);
    await f.workspace.refreshRepositoryStatus("repo-one");
    const afterIndex = revision();
    expect(afterIndex).toBeGreaterThan(targeted);
    expect(f.workspace.state.fileContentRevisions["repo-one"]).toEqual({});
    f.gap();
    await vi.advanceTimersByTimeAsync(100);
    const recovered = revision();
    expect(recovered).toBeGreaterThan(afterIndex);
    f.emit("status", "repo-one", ["open.txt"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(revision()).toBeGreaterThan(recovered);
    f.workspace.dispose();
  });

  it("promotes edits to a full refresh on refs or changed HEAD", async () => {
    const f = await fixture();
    f.emit("snapshot"); f.emit("status");
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.refreshRepositories).toHaveBeenCalledTimes(1);
    f.client.getGitStatus.mockResolvedValueOnce({ repository: f.workspace.state.repositories["repo-one"].repository, status: { ...f.snapshot.status, headOid: "b" } });
    f.emit("status");
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.refreshRepositories).toHaveBeenCalledTimes(2);
    f.workspace.dispose();
  });

  it("uses a status-only explicit refresh when history is unchanged", async () => {
    const f = await fixture();
    f.emit("status");
    await f.workspace.refreshRepositoryStatus("repo-one");
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.getGitStatus).toHaveBeenCalledTimes(1);
    expect(f.client.refreshRepositories).not.toHaveBeenCalled();
    expect(f.workspace.state.repositories["repo-one"].snapshot?.graph).toBe(f.snapshot.graph);
    f.workspace.dispose();
  });

  it("revalidates a mutation snapshot when a later filesystem change is observed before its response", async () => {
    const f = await fixture();
    const changed = {
      ...f.snapshot,
      status: { ...f.snapshot.status, changedFiles: [{ path: "staged.txt", originalPath: null, indexStatus: "A", worktreeStatus: "." }] },
    };
    const latest = { ...changed, status: { ...changed.status, changedFiles: [...changed.status.changedFiles, {
      path: "external.txt", originalPath: null, indexStatus: ".", worktreeStatus: "M",
    }] } };
    f.client.refreshRepositories.mockResolvedValueOnce({ repositories: [{
      repositoryId: "repo-one", repository: f.workspace.state.repositories["repo-one"].repository, snapshot: latest,
    }] });
    // The server already captured `changed`; an external edit is reported
    // before the mutation response reaches the workspace.
    f.emit("status", "repo-one", ["external.txt"]);
    await f.workspace.applyMutationSnapshot(
      "repo-one",
      f.workspace.state.repositories["repo-one"].repository,
      changed,
    );
    expect(f.workspace.state.repositories["repo-one"].snapshot).toBe(changed);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.getGitStatus).not.toHaveBeenCalled();
    expect(f.client.refreshRepositories).toHaveBeenCalledTimes(1);
    expect(f.workspace.state.repositories["repo-one"].snapshot).toEqual(latest);
    expect(f.workspace.state.fileContentRevisions["repo-one"]).toEqual({ "external.txt": 1 });
    f.workspace.dispose();
  });

  it("retains full snapshot invalidations across mutation results", async () => {
    const f = await fixture();
    const repository = f.workspace.state.repositories["repo-one"].repository;
    f.emit("snapshot");
    await f.workspace.applyMutationSnapshot("repo-one", repository, { ...f.snapshot });
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.refreshRepositories).toHaveBeenCalledExactlyOnceWith(["repo-one"], expect.any(AbortSignal));
    expect(f.workspace.state.repositories["repo-one"].snapshot).toBe(f.snapshot);
    f.workspace.dispose();
  });

  it("cancels the queued verification when a mutation subscriber disconnects the session", async () => {
    const { workspace, client, repository, snapshot } = await fixture();
    const applied = { ...snapshot };
    const unsubscribe = workspace.subscribe((state) => {
      if (state.repositories[repository.id].snapshot !== applied) return;
      unsubscribe();
      workspace.stopUpdates();
    });
    await workspace.applyMutationSnapshot(repository.id, repository, applied);
    workspace.startUpdates();
    await vi.advanceTimersByTimeAsync(100);
    expect(client.refreshRepositories).not.toHaveBeenCalled();
    expect(workspace.state.repositories[repository.id].snapshot).toBe(applied);
    workspace.dispose();
  });

  it("revalidates after a watcher refresh completed before the mutation response", async () => {
    const f = await fixture();
    const repository = f.workspace.state.repositories["repo-one"].repository;
    const latest = { ...f.snapshot, status: { ...f.snapshot.status, currentBranch: "external" } };
    f.client.refreshRepositories.mockResolvedValue({ repositories: [{ repositoryId: "repo-one", repository, snapshot: latest }] });
    // The external change is refreshed before an older mutation response arrives.
    f.emit("snapshot");
    await vi.advanceTimersByTimeAsync(100);
    expect(f.workspace.state.repositories["repo-one"].snapshot).toBe(latest);
    await f.workspace.applyMutationSnapshot("repo-one", repository, f.snapshot);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.refreshRepositories).toHaveBeenCalledTimes(2);
    expect(f.workspace.state.repositories["repo-one"].snapshot).toBe(latest);
    f.workspace.dispose();
  });

  it("preserves the mutation snapshot and exposes a failed follow-up refresh", async () => {
    const f = await fixture();
    const repository = f.workspace.state.repositories["repo-one"].repository;
    const applied = { ...f.snapshot };
    f.client.refreshRepositories.mockRejectedValueOnce(new Error("refresh unavailable"));
    await f.workspace.applyMutationSnapshot("repo-one", repository, applied);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.workspace.state.repositories["repo-one"].snapshot).toBe(applied);
    expect(f.workspace.state.repositories["repo-one"].error?.message).toContain("refresh unavailable");
    f.workspace.dispose();
  });

  it("retains an invalidation arriving during a read, and preserves cached data on failure", async () => {
    const f = await fixture();
    let resolve!: (result: Awaited<ReturnType<typeof f.client.getGitStatus>>) => void;
    f.client.getGitStatus.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    f.emit("status");
    await vi.advanceTimersByTimeAsync(100);
    f.emit("snapshot");
    resolve({ repository: f.workspace.state.repositories["repo-one"].repository, status: f.snapshot.status });
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.refreshRepositories).toHaveBeenCalledTimes(1);
    f.client.getGitStatus.mockRejectedValueOnce(new Error("temporarily inaccessible"));
    f.emit("status");
    await vi.advanceTimersByTimeAsync(100);
    expect(f.workspace.state.repositories["repo-one"].error?.message).toContain("inaccessible");
    expect(f.workspace.state.repositories["repo-one"].snapshot).toBe(f.snapshot);
    f.workspace.dispose();
  });

  it("recovers sequence gaps and isolates disposal and independent environments", async () => {
    const a = await fixture("a"); const b = await fixture("b");
    a.gap(); b.emit("status");
    await vi.advanceTimersByTimeAsync(100);
    expect(a.client.refreshRepositories).toHaveBeenCalledTimes(1);
    expect(b.client.refreshRepositories).not.toHaveBeenCalled();
    a.emit("snapshot"); a.workspace.dispose();
    await vi.advanceTimersByTimeAsync(120_100);
    expect(a.client.refreshRepositories).toHaveBeenCalledTimes(1);
    expect(b.client.refreshRepositories).toHaveBeenCalledTimes(1);
    b.workspace.dispose();
  });

  it("ignores pending updates after a tab closes", async () => {
    const f = await fixture();
    f.emit("snapshot");
    await f.workspace.closeRepository("repo-one");
    await vi.advanceTimersByTimeAsync(100);
    expect(f.client.refreshRepositories).not.toHaveBeenCalled();
    f.workspace.dispose();
  });

  it("does not dispatch or leave busy state when a subscriber disposes the workspace at refresh start", async () => {
    const { workspace, client, repository } = await fixture();
    workspace.subscribe((state) => {
      if (state.repositories[repository.id].refreshing) workspace.dispose();
    });
    const result = await workspace.refreshRepository(repository.id);
    expect(result.refreshing).toBe(false);
    expect(result.repositories[repository.id].refreshing).toBe(false);
    expect(client.refreshRepositories).not.toHaveBeenCalled();
    expect(workspace["requestGenerations"].size).toBe(0);
  });

  it("drops an old session's in-flight status result on disconnect", async () => {
    const f = await fixture();
    let resolve!: (result: Awaited<ReturnType<typeof f.client.getGitStatus>>) => void;
    f.client.getGitStatus.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    f.emit("status");
    await vi.advanceTimersByTimeAsync(100);
    f.workspace.stopUpdates();
    f.workspace.revalidate();
    resolve({ repository: f.workspace.state.repositories["repo-one"].repository, status: { ...f.snapshot.status, changedFiles: [{ path: "stale", originalPath: null, indexStatus: "M", worktreeStatus: "." }] } });
    await vi.advanceTimersByTimeAsync(100);
    expect(f.workspace.state.repositories["repo-one"].snapshot).toBe(f.snapshot);
    expect(f.client.getGitStatus).toHaveBeenCalledTimes(1);
    expect(f.client.refreshRepositories).not.toHaveBeenCalled();
    f.workspace.dispose();
  });

  it("does not save metadata when a pending load finishes after disposal", async () => {
    let finishLoad!: (value: null) => void;
    const metadata = {
      load: vi.fn(() => new Promise<null>((resolve) => { finishLoad = resolve; })),
      save: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    const workspace = new ClientWorkspace({ client: {} as GitGuiClient, identity: { environmentId: "removed" }, metadataAdapter: metadata });
    const pending = workspace.removeRecentRepository("repo");
    await vi.waitFor(() => expect(metadata.load).toHaveBeenCalledOnce());
    workspace.dispose();
    finishLoad(null);
    await pending;
    expect(metadata.save).not.toHaveBeenCalled();
  });

  it("keeps refreshes independent of storage quota and recovers after a queued metadata write rejects", async () => {
    const { workspace, repository, metadata, snapshot, client } = setup("external");
    const identity = { environmentId: workspace.environmentId };
    const original = await metadata.load(identity);
    await workspace.restorePlaceholders();
    workspace.setRepositoryTargets([repository.id, "another"], "another");
    const save = vi.spyOn(metadata, "save").mockRejectedValueOnce(new Error("quota"));
    const fresh = { ...snapshot, status: { ...snapshot.status, currentBranch: "fresh" } };
    client.refreshRepositories.mockResolvedValueOnce({ repositories: [{ repositoryId: repository.id, repository, snapshot: fresh }] });
    const refreshed = await workspace.refreshRepository(repository.id);
    expect(refreshed.repositories[repository.id].snapshot).toBe(fresh);
    expect(save).not.toHaveBeenCalled();
    const first = workspace.removeRecentRepository(repository.id);
    const retry = workspace.removeRecentRepository(repository.id);
    await expect(first).rejects.toThrow("quota");
    await retry;
    expect(save).toHaveBeenCalledTimes(2);
    expect(await metadata.load(identity)).toEqual({ ...original, recentRepositories: [] });
    workspace.dispose();
  });

  it("shares an outstanding metadata load, retries a failure and caches a successful miss", async () => {
    const { workspace, metadata } = setup("external");
    const load = vi.spyOn(metadata, "load").mockRejectedValueOnce(new Error("read failed")).mockResolvedValueOnce(null);
    const attempts = await Promise.allSettled([workspace.restorePlaceholders(), workspace.restorePlaceholders()]);
    expect(attempts.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(load).toHaveBeenCalledOnce();
    await workspace.restorePlaceholders();
    await workspace.restorePlaceholders();
    expect(workspace.state.recentRepositories).toEqual([]);
    expect(load).toHaveBeenCalledTimes(2);
    workspace.dispose();
  });

  it("keeps the previous polling cadence for servers without watch support", async () => {
    const f = await fixture("legacy", false);
    await vi.advanceTimersByTimeAsync(30_100);
    expect(f.client.refreshRepositories).toHaveBeenCalledTimes(1);
    f.workspace.dispose();
  });
});
