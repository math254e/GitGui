// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
// @ts-expect-error Svelte's compiler runtime has no public module declarations.
import { effect_root, flush } from "svelte/internal/client";
import { GitGuiClientError } from "@gitgui/client-runtime";
import type { RepositorySnapshot, RepositorySummary } from "@gitgui/contracts";
import type { WebApplicationRuntime, WebApplicationRuntimeState } from "$lib/connection/runtime";
import type { ApplicationWorkspace } from "$lib/client-runtime/application-workspace";
import { WorkspaceStore } from "./workspace-store.svelte";
import { repository, snapshot, workspaceState } from "./workspace.test-support";
import NewRepositoryPage from "../../routes/new/+page.svelte";

const navigation = vi.hoisted(() => ({ goto: vi.fn(async () => {}), hooks: [] as Array<() => void> }));
const route = vi.hoisted(() => ({ store: null as WorkspaceStore | null }));
const notifications = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), info: vi.fn(), error: vi.fn() }));
vi.mock("$app/navigation", () => ({ goto: navigation.goto, beforeNavigate: (hook: () => void) => navigation.hooks.push(hook) }));
vi.mock("$app/environment", () => ({ browser: true }));
vi.mock("$lib/workspace", () => ({ useWorkspaceStore: () => route.store }));
vi.mock("svelte-sonner", () => ({ toast: notifications }));
vi.mock("$lib/connection/platform", () => ({ readDesktopBridge: () => null }));
vi.mock("$lib/preferences", () => ({ readProjectsLocationPreference: vi.fn(() => "D:/projects"), readBranchSwitchMergePreference: () => false }));
vi.mock("@lucide/svelte", () => ({ Cloud: () => {}, FolderPlus: () => {}, GitBranch: () => {}, HardDriveDownload: () => {}, Monitor: () => {}, X: () => {} }));

const cleanups: Array<() => void> = [];
let component: ReturnType<typeof mount> | undefined;
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

async function setup(isDesktop = false, startupRoute?: "/" | "/settings/general") {
  localStorage.clear();
  if (startupRoute) {
    localStorage.setItem("gitgui.applicationWorkspace.v1", JSON.stringify({
      schemaVersion: 1, activeTabId: "a",
      tabs: ["a", "b"].map((id) => ({ tabId: id, target: { environmentId: id, repositoryId: "same" } })),
    }));
  }
  const service = (environmentId: string) => {
    const state = workspaceState(environmentId);
    const client = {
      serverWelcome: { environment_id: environmentId, capabilities: ["repositories.open", "repositories.create", "repositories.remove", "git.worktree.remove", "git.branch.delete"] },
      getRepositorySnapshot: vi.fn(async (id: string) => ({ repository: repository(id), snapshot: snapshot() })),
      openRepository: vi.fn(async (_path: string) => ({ repository: repository("linked"), snapshot: snapshot() })),
      createRepository: vi.fn(async (_parent: string, _name: string, _options: unknown) => ({ repository: repository("created"), snapshot: snapshot() })),
      removeRepository: vi.fn(async (_id: string) => {}), removeWorktree: vi.fn(), restoreBranch: vi.fn(), deleteBranch: vi.fn(),
      getAmendInfo: vi.fn(async () => ({})), stage: vi.fn(async (_id: string) => {}), unstage: vi.fn(async (_id: string) => {}),
    };
    const workspace = { state, refreshRepository: vi.fn(async (_id: string) => state), refreshRepositoryStatus: vi.fn(async (_id: string) => state),
      applyMutationSnapshot: vi.fn(async (_id: string, _repository: RepositorySummary, _snapshot: RepositorySnapshot) => state),
      invalidateFileContent: vi.fn(), prefetchCommitFiles: vi.fn(async () => {}), forgetRepository: vi.fn(async () => {}) };
    return { client, workspace, workspaceState: state, sessionScopes: ["repository:read", "repository:operate", "repository:manage"] as readonly string[] | null, generation: 1, state: { generation: 1 }, welcome: client.serverWelcome as typeof client.serverWelcome | null, setRepositoryTargets: vi.fn(async () => {}), loading: false, error: "" };
  };
  const services = { a: service("a"), b: service("b") };
  const entries = ["a", "b"].map((id) => ({ registration: { environmentId: id, displayName: id === "a" ? "Local" : "Remote", target: { kind: id === "a" ? "primary" : "bearer" } }, connection: { phase: "connected", lastFailure: null } }));
  const state = { registry: { entries, selectedEnvironmentId: "b" }, catalogs: {}, environmentWorkspaces: services, repositoryGroups: [],
    client: services.b.client, workspace: services.b.workspace, workspaceState: services.b.workspaceState, loading: false, error: "", connection: null };
  const runtime = { isDesktop, tabOwnership: "external", state, environmentWorkspaces: services,
    getEnvironmentWorkspace: (id: string) => services[id as "a" | "b"], refreshEnvironmentCatalog: vi.fn(async (_id: string) => {}), retry: vi.fn(async (_id: string) => {}),
    subscribe: (fn: (value: WebApplicationRuntimeState) => void) => { fn(state as unknown as WebApplicationRuntimeState); return () => {}; },
  };
  let store!: WorkspaceStore;
  cleanups.push(effect_root(() => { store = new WorkspaceStore(runtime as unknown as WebApplicationRuntime); }));
  const internals = store as unknown as { applicationWorkspace: ApplicationWorkspace; applyApplicationRuntimeState(state: WebApplicationRuntimeState): void };
  if (startupRoute) store.currentRouteId = startupRoute;
  store.start();
  cleanups.push(() => store.dispose());
  await vi.waitFor(() => expect(store.applicationReady).toBe(true), { interval: 2 });
  expect(store.startError).toBe("");
  const application = internals.applicationWorkspace;
  const project = () => { internals.applyApplicationRuntimeState(state as unknown as WebApplicationRuntimeState); flush(); };
  project();
  const display = async (environmentId: "a" | "b", repositoryId = "same") => {
    const data = services[environmentId];
    data.workspaceState.activeRepositoryId = repositoryId;
    data.workspaceState.repositories[repositoryId] ??= { repository: repository(repositoryId), snapshot: snapshot(), loading: false, refreshing: false };
    data.workspaceState.openRepositoryIds = Object.keys(data.workspaceState.repositories);
    await application.activate({ environmentId, repositoryId }, new AbortController().signal);
    project();
  };
  return { store, application, services, runtime, state, display, project };
}

beforeEach(() => { vi.clearAllMocks(); navigation.hooks.length = 0; });
afterEach(async () => {
  if (component) await unmount(component);
  component = undefined;
  cleanups.splice(0).reverse().forEach((cleanup) => cleanup());
  document.body.replaceChildren();
});

describe("branch recovery", () => {
  it("loads the recovery list when deletion commits with a warning and never repeats deletion", async () => {
    const { store, services, display } = await setup();
    await display("a");
    const { client, workspace } = services.a;
    client.deleteBranch.mockRejectedValueOnce({ message: "Review worktree HEADs", details: { mutationSucceeded: true } });
    store.openDeleteBranchDialog({ name: "refs/heads/topic", shortName: "topic", refType: "localBranch", target: "a".repeat(40) });
    store.confirmDeleteBranch();
    await vi.waitFor(() => expect(notifications.warning).toHaveBeenCalledWith(
      "Branch deletion needs attention", expect.objectContaining({ description: "Review worktree HEADs" })));
    expect(client.deleteBranch).toHaveBeenCalledOnce();
    expect(workspace.refreshRepository).toHaveBeenCalledWith("same");
  });

  it("requires the capability and the current scoped snapshot, and never retries a restore", async () => {
    const { store, services, display, project } = await setup();
    const recovery = { name: "topic", target: "b".repeat(40), deletedAtMs: 1700000000000, worktreePaths: [] };
    const { workspaceState, workspace, client } = services.a;
    workspaceState.repositories.same!.snapshot = { ...snapshot(), deletedBranches: [recovery] };
    await display("a");
    store.restoreBranch(store.snapshot!.deletedBranches![0]!);
    expect(client.restoreBranch).not.toHaveBeenCalled();
    client.serverWelcome.capabilities.push("git.branch.restore");
    await display("b");
    await display("a");
    project();
    workspace.refreshRepository.mockRejectedValueOnce(new Error("refresh failed"));
    const reviewed = store.snapshot!.deletedBranches![0]!;
    store.restoreBranch(reviewed);
    await vi.waitFor(() => expect(notifications.warning).toHaveBeenCalled());
    expect(client.restoreBranch).toHaveBeenCalledExactlyOnceWith({ repositoryId: "same", recovery });
    notifications.warning.mock.calls.at(-1)?.[1].action.onClick();
    expect(client.restoreBranch).toHaveBeenCalledTimes(1);
    await display("b");
    store.restoreBranch(reviewed);
    expect(services.b.client.restoreBranch).not.toHaveBeenCalled();
  });
});

describe("conflict resolution", () => {
  async function conflicts() {
    const f = await setup();
    for (const service of Object.values(f.services)) {
      service.client.serverWelcome.capabilities.push("git.conflict.review", "git.conflict.resolve");
      service.workspaceState.repositories.same.snapshot!.status.changedFiles = ["first", "second"].map((path) =>
        ({ path, originalPath: null, indexStatus: "U", worktreeStatus: "U" }));
    }
    const resolveConflict = vi.fn(async () => {});
    Object.assign(f.services.a.client, { resolveConflict });
    await f.display("a");
    f.store.openConflict();
    return { ...f, resolveConflict };
  }

  it("keeps edits per file and environment and redirects regular staging to the draft", async () => {
    const { store, services, display } = await conflicts();
    expect(store.activeConflict?.path).toBe("first");
    store.editConflict("first", "revision", "local edits");
    store.selectFile({ path: "second", originalPath: null, status: "UU" });
    expect(store.conflictDraft).toBeUndefined();
    store.stagePaths(["second", "first"]);
    expect(services.a.client.stage).not.toHaveBeenCalled();
    expect(store.activeConflict?.path).toBe("first");
    expect(store.conflictDraft?.value).toBe("local edits");
    await display("b");
    store.openConflict();
    expect(store.conflictDraft).toBeUndefined();
    await display("a");
    store.openConflict();
    expect(store.conflictDraft?.value).toBe("local edits");
  });

  it("follows conflict capabilities when the same environment reconnects", async () => {
    const { store, services, project } = await conflicts();
    expect(store.canEditConflicts).toBe(true);
    services.a.welcome = null;
    project();
    expect(store.canEditConflicts).toBe(false);
    services.a.generation++;
    services.a.welcome = { environment_id: "a", capabilities: ["git.conflict.review"] };
    project();
    expect(store.canEditConflicts).toBe(false);
    services.a.welcome = services.a.client.serverWelcome;
    project();
    expect(store.canEditConflicts).toBe(true);
  });

  it("clears both drafts after catalog removal even if persisting the tab close fails", async () => {
    const { store, application, services, display } = await conflicts();
    store.editConflict("first", "revision", "local edits");
    store.changeCommitDraft({ ...store.activeCommitDraft, normal: { summary: "local", description: "" } });
    await display("b");
    store.openConflict();
    store.editConflict("first", "revision", "remote edits");
    store.changeCommitDraft({ ...store.activeCommitDraft, normal: { summary: "remote", description: "" } });
    await display("a");
    store.openConflict();
    vi.spyOn(application, "closeIfMatches").mockRejectedValueOnce(new Error("Cannot write tabs"));
    services.a.client.removeRepository.mockRejectedValueOnce(new Error("Cannot remove"));
    await store.removeRepository("same");
    expect(store.activeCommitDraft.normal.summary).toBe("local");
    expect(store.conflictDraft?.value).toBe("local edits");
    await store.removeRepository("same");
    expect(services.a.client.removeRepository).toHaveBeenCalledTimes(2);
    expect(services.b.client.removeRepository).not.toHaveBeenCalled();
    expect(store.activeCommitDraft.normal.summary).toBe("");
    expect(store.conflictDraft).toBeUndefined();
    expect(notifications.warning).toHaveBeenCalledOnce();
    await display("b");
    store.openConflict();
    expect(store.activeCommitDraft.normal.summary).toBe("remote");
    expect(store.conflictDraft?.value).toBe("remote edits");
  });

  it("rejects empty path sets and guards conflict drafts even when staging all", async () => {
    const { store, services } = await conflicts();
    const { client, workspace } = services.a;
    store.editConflict("first", "revision", "local edits");
    store.stagePaths([]);
    store.unstagePaths([]);
    store.stageAll();
    expect(client.stage).not.toHaveBeenCalled();
    expect(client.unstage).not.toHaveBeenCalled();
    store.unstageFile(store.snapshot!.status.changedFiles[0]);
    await vi.waitFor(() => expect(store.gitActionPending).toBe(false));
    expect(client.unstage).toHaveBeenCalledExactlyOnceWith("same", ["first"]);
    expect(workspace.invalidateFileContent).toHaveBeenCalledExactlyOnceWith("same", ["first"]);
  });

  it("submits only the reviewed version once and retains the draft on failure", async () => {
    const { store, resolveConflict } = await conflicts();
    store.editConflict("first", "revision", "merged");
    store.resolveConflict("first", "stale", "edited", "merged");
    expect(resolveConflict).not.toHaveBeenCalled();
    resolveConflict.mockRejectedValueOnce(new Error("Cannot write index"));
    store.resolveConflict("first", "revision", "edited", "merged");
    store.resolveConflict("first", "revision", "edited", "merged");
    expect(resolveConflict).toHaveBeenCalledExactlyOnceWith({
      repositoryId: "same", filePath: "first", revision: "revision", choice: "edited", content: "merged",
    });
    await vi.waitFor(() => expect(store.gitActionPending).toBe(false));
    expect(store.conflictDraft?.value).toBe("merged");
  });

  it("clears the staged draft and advances to the next unresolved file", async () => {
    const { store, resolveConflict, services, project } = await conflicts();
    store.editConflict("first", "revision", "merged");
    const original = services.a.workspaceState.repositories.same.snapshot!;
    resolveConflict.mockImplementationOnce(async () => {
      const repo = services.a.workspaceState.repositories.same;
      repo.snapshot = { ...repo.snapshot!, status: { ...repo.snapshot!.status, changedFiles: repo.snapshot!.status.changedFiles.slice(1) } };
      project();
    });
    store.resolveConflict("first", "revision", "edited", "merged");
    await vi.waitFor(() => expect(store.activeConflict?.path).toBe("second"));
    expect(store.conflictDraft).toBeUndefined();
    services.a.workspaceState.repositories.same.snapshot = original;
    project();
    store.openConflict("first");
    expect(store.activeConflict?.path).toBe("first");
    expect(store.conflictDraft).toBeUndefined();
  });
});

describe("protecting local changes", () => {
  const head = "a".repeat(40);
  const guard = { expectedBranch: "main", expectedHead: head };
  async function dirtyCheckout() {
    const f = await setup();
    const { workspaceState, client } = f.services.a;
    const current = workspaceState.repositories.same.snapshot!;
    current.status.headOid = head;
    current.status.changedFiles = [
      { path: "recreated", originalPath: null, indexStatus: "D", worktreeStatus: "." },
      { path: "recreated", originalPath: null, indexStatus: "?", worktreeStatus: "?" },
      { path: "other", originalPath: null, indexStatus: "M", worktreeStatus: "M" },
    ];
    client.serverWelcome.capabilities.push("git.stash_before", "git.branch.switch", "git.pull");
    const switchBranch = vi.fn(), pull = vi.fn(), stashPush = vi.fn();
    Object.assign(client, { switchBranch, pull, stashPush });
    await f.display("a");
    return { ...f, current, client, switchBranch, pull, stashPush };
  }

  it.each([true, false])("reviews unique files and switches only once with stash=%s", async (stash) => {
    const { store, switchBranch, stashPush } = await dirtyCheckout();
    store.switchBranch("topic");
    expect(store.changeReview).toMatchObject({ operation: "switch", branch: "main", target: "topic", count: 2 });
    expect(switchBranch).not.toHaveBeenCalled();
    store.confirmChangeReview(stash);
    store.confirmChangeReview(stash);
    expect(store.changeReview).toBeNull();
    expect(switchBranch).toHaveBeenCalledExactlyOnceWith({
      repositoryId: "same", name: "topic", merge: false, ...(stash && { stashBefore: guard }),
    });
    expect(stashPush).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(store.gitActionPending).toBe(false));
  });

  it("offers a guarded stash retry only after Git refuses to bring changes", async () => {
    const { store, switchBranch, stashPush } = await dirtyCheckout();
    switchBranch.mockRejectedValueOnce({
      message: "git switch failed",
      details: { stderr: "error: Your local changes to the following files would be overwritten by checkout:\n\tother" },
    });
    store.switchBranch("topic");
    store.confirmChangeReview(false);
    await vi.waitFor(() => expect(store.changeReview).toMatchObject({
      operation: "switch", blocked: true, branch: "main", target: "topic", count: 2,
    }));
    expect(switchBranch).toHaveBeenCalledExactlyOnceWith({ repositoryId: "same", name: "topic", merge: false });
    expect(notifications.error).not.toHaveBeenCalled();
    store.confirmChangeReview(true);
    await vi.waitFor(() => expect(store.gitActionPending).toBe(false));
    expect(switchBranch).toHaveBeenCalledTimes(2);
    expect(switchBranch).toHaveBeenLastCalledWith({ repositoryId: "same", name: "topic", merge: false, stashBefore: guard });
    expect(stashPush).not.toHaveBeenCalled();
    expect(store.changeReview).toBeNull();
  });

  it("does not offer to stash on a different checkout after a failed switch", async () => {
    const { store, switchBranch, services } = await dirtyCheckout();
    const changed = workspaceState("a");
    changed.repositories.same.snapshot!.status.currentBranch = "other";
    changed.repositories.same.snapshot!.status.headOid = head;
    changed.repositories.same.snapshot!.status.changedFiles = [{ path: "other", originalPath: null, indexStatus: "M", worktreeStatus: "." }];
    services.a.workspace.refreshRepository.mockResolvedValueOnce(changed);
    switchBranch.mockRejectedValueOnce(new Error("Local changes would be overwritten by switch"));
    store.switchBranch("topic");
    store.confirmChangeReview(false);
    await vi.waitFor(() => expect(notifications.error).toHaveBeenCalledOnce());
    expect(store.changeReview).toBeNull();
    expect(switchBranch).toHaveBeenCalledOnce();
  });

  it.each(["same", "other"] as const)("offers a scoped Pull after an upstream rejection on the %s checkout", async (scope) => {
    const { store, client, display, pull } = await dirtyCheckout();
    const push = vi.fn(async () => ({ rejectedUpstream: "main", tagError: "Pull upstream changes." }));
    Object.assign(client, { push });
    store.pushRepository();
    await vi.waitFor(() => expect(notifications.warning).toHaveBeenCalledOnce());
    const { action } = notifications.warning.mock.calls[0][1];
    expect(action.label).toBe("Pull");
    expect(pull).not.toHaveBeenCalled();
    if (scope === "other") await display("b");
    action.onClick();
    if (scope === "other") {
      expect(store.changeReview).toBeNull();
      expect(pull).not.toHaveBeenCalled();
    } else {
      expect(store.changeReview?.operation).toBe("pull");
      store.confirmChangeReview(true);
      await vi.waitFor(() => expect(pull).toHaveBeenCalledExactlyOnceWith("same", guard));
    }
    expect(push).toHaveBeenCalledOnce();
  });

  it.each(["pull", "merge"] as const)("offers a fresh stash review when edits appear before %s starts", async (operation) => {
    const { store, client, current, pull, services } = await dirtyCheckout();
    const changes = current.status.changedFiles;
    current.status.changedFiles = [];
    services.a.workspace.refreshRepository.mockImplementationOnce(async () => {
      current.status.changedFiles = changes;
      return services.a.workspaceState;
    });
    const targetRef = "refs/heads/topic";
    const review = { currentRef: "refs/heads/main", headOid: head, targetRef, targetOid: "b".repeat(40) };
    const startIntegration = vi.fn()
      .mockRejectedValueOnce(new Error("Commit or stash tracked changes before starting"))
      .mockResolvedValueOnce({ state: null, failure: null });
    Object.assign(client, { reviewIntegration: vi.fn(async () => review), startIntegration });
    client.serverWelcome.capabilities.push("git.integration.start");
    pull.mockRejectedValueOnce(new Error("Your local changes would be overwritten by merge"));
    if (operation === "merge") await store.openIntegrationReview(targetRef, "merge");
    else store.pullRepository();
    await vi.waitFor(() => expect(store.changeReview).toMatchObject({ operation, count: 2 }));
    const command = operation === "merge" ? startIntegration : pull;
    expect(command).toHaveBeenCalledOnce();
    store.confirmChangeReview(true);
    await vi.waitFor(() => expect(command).toHaveBeenCalledTimes(2));
    if (operation === "merge") {
      expect(startIntegration).toHaveBeenLastCalledWith({ repositoryId: "same", action: "merge", review, autoStash: true });
    } else {
      expect(pull).toHaveBeenLastCalledWith("same", guard);
    }
    expect(notifications.error).not.toHaveBeenCalled();
  });

  it("distinguishes a completed pull with a retained stash from an unsuccessful pull", async () => {
    const { store, pull } = await dirtyCheckout();
    const stashIssue = "Pull completed. GitGui stash aabbeeff11 could not be restored.";
    pull.mockResolvedValueOnce({ stashIssue });
    store.pullRepository();
    store.confirmChangeReview(true);
    await vi.waitFor(() => expect(notifications.warning).toHaveBeenCalledWith(
      "Pulled changes. Check your stash", expect.objectContaining({ description: stashIssue }),
    ));
    expect(notifications.success).not.toHaveBeenCalled();
    expect(notifications.error).not.toHaveBeenCalled();
    expect(pull).toHaveBeenCalledOnce();
  });

  it("binds a protected pull to the original checkout and never replays a completed mutation", async () => {
    const { store, pull, stashPush, services } = await dirtyCheckout();
    pull.mockRejectedValueOnce({ message: "Refresh failed", details: { mutationSucceeded: true } });
    store.pullRepository();
    expect(store.changeReview?.operation).toBe("pull");
    expect(pull).not.toHaveBeenCalled();
    store.confirmChangeReview(true);
    await vi.waitFor(() => expect(notifications.warning).toHaveBeenCalledOnce());
    const options = notifications.warning.mock.calls[0][1];
    expect(options.action.label).toBe("Retry refresh");
    options.action.onClick();
    expect(services.a.workspace.refreshRepository).toHaveBeenCalledExactlyOnceWith("same");
    expect(pull).toHaveBeenCalledExactlyOnceWith("same", guard);
    expect(stashPush).not.toHaveBeenCalled();
  });

  it.each(["branch", "head", "environment"] as const)("rejects a stale confirmation after a %s change", async (changed) => {
    const { store, current, display, project, switchBranch, services } = await dirtyCheckout();
    const otherSwitch = vi.fn();
    Object.assign(services.b.client, { switchBranch: otherSwitch });
    store.switchBranch("topic");
    expect(store.changeReview).not.toBeNull();
    if (changed === "environment") {
      await display("b");
      expect(store.changeReview).toBeNull();
    } else {
      if (changed === "branch") current.status.currentBranch = "other";
      else current.status.headOid = "c".repeat(40);
      project();
    }
    store.confirmChangeReview(true);
    expect(switchBranch).not.toHaveBeenCalled();
    expect(otherSwitch).not.toHaveBeenCalled();
    expect(store.changeReview).toBeNull();
  });

  it.each(["merge", "rebase", "cherryPick", "revert"] as const)("sends the original %s review with a temporary stash", async (action) => {
    const { store, client, stashPush } = await dirtyCheckout();
    client.serverWelcome.capabilities.push("git.integration.start", "git.integration.commit_target", "git.integration.commit_actions");
    const targetOid = "b".repeat(40);
    const targetRef = action === "merge" ? "refs/heads/topic" : targetOid;
    const review = { currentRef: "refs/heads/main", headOid: head, targetRef, targetOid };
    const startIntegration = vi.fn(async () => ({ state: null, failure: null, stashIssue: "Saved changes remain in Stashes." }));
    Object.assign(client, { reviewIntegration: vi.fn(async () => review), startIntegration });
    await store.openIntegrationReview(targetRef, action);
    expect(store.changeReview?.operation).toBe(action);
    expect(startIntegration).not.toHaveBeenCalled();
    store.confirmChangeReview(true);
    await vi.waitFor(() => expect(notifications.warning).toHaveBeenCalledWith(
      "Check your saved changes", expect.objectContaining({ description: "Saved changes remain in Stashes." }),
    ));
    expect(startIntegration).toHaveBeenCalledExactlyOnceWith({ repositoryId: "same", action, review, autoStash: true });
    expect(notifications.success).not.toHaveBeenCalled();
    expect(stashPush).not.toHaveBeenCalled();
  });

  it("sends stage-all and commit as one explicit mutation and preserves the draft on failure", async () => {
    const f = await setup();
    const { client } = f.services.a;
    client.serverWelcome.capabilities.push("git.commit.stage_all");
    const commit = vi.fn().mockRejectedValueOnce(new Error("Commit hook declined the message")).mockResolvedValueOnce(undefined);
    Object.assign(client, { commit });
    await f.display("a");
    const normal = { summary: "Save progress", description: "Notes" };
    f.store.changeCommitDraft({ ...f.store.activeCommitDraft, normal });
    f.store.commitChanges({ ...normal, stageAll: true });
    await vi.waitFor(() => expect(f.store.gitActionPending).toBe(false));
    expect(commit).toHaveBeenCalledExactlyOnceWith({ repositoryId: "same", ...normal, stageAll: true });
    expect(client.stage).not.toHaveBeenCalled();
    expect(f.store.activeCommitDraft.normal).toEqual(normal);
    f.store.commitChanges(normal);
    await vi.waitFor(() => expect(f.store.gitActionPending).toBe(false));
    expect(commit).toHaveBeenLastCalledWith({ repositoryId: "same", ...normal });
    expect(f.store.activeCommitDraft.normal.summary).toBe("");
  });
});

describe("checking out a remote branch", () => {
  const remote = { name: "refs/remotes/origin/feature/ui", shortName: "origin/feature/ui", refType: "remoteBranch" as const, target: "a".repeat(40) };
  const tracked = { name: "refs/heads/local-ui", shortName: "local-ui", refType: "localBranch" as const, target: "b".repeat(40), upstream: remote.name };

  it.each([false, true])("reuses the tracking branch or its linked worktree (linked=%s)", async (linked) => {
    const f = await setup();
    const { client, workspaceState } = f.services.a;
    client.serverWelcome.capabilities.push("git.branch.create", "git.branch.switch");
    const createBranch = vi.fn(), switchBranch = vi.fn();
    Object.assign(client, { createBranch, switchBranch });
    const current = workspaceState.repositories.same.snapshot!;
    current.refs.push(remote, tracked);
    if (linked) current.worktrees.push({ path: "/linked", branch: tracked.shortName, current: false, isMain: false, headOid: tracked.target });
    await f.display("a");
    const open = vi.spyOn(f.store, "openWorktreeInNewTab").mockResolvedValue(undefined);
    f.store.openRemoteBranchDialog(remote);
    if (linked) {
      expect(open).toHaveBeenCalledExactlyOnceWith("/linked");
      expect(switchBranch).not.toHaveBeenCalled();
    } else {
      expect(switchBranch).toHaveBeenCalledExactlyOnceWith({ repositoryId: "same", name: "local-ui", merge: false });
      expect(open).not.toHaveBeenCalled();
    }
    expect(createBranch).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.store.gitActionPending).toBe(false));
  });

  it("offers a free local name when the existing branch tracks another remote", async () => {
    const f = await setup();
    const { client, workspaceState } = f.services.a;
    client.serverWelcome.capabilities.push("git.branch.create");
    const createBranch = vi.fn();
    Object.assign(client, { createBranch });
    const refs = workspaceState.repositories.same.snapshot!.refs;
    for (const shortName of ["feature/ui", "feature/ui-2"]) {
      refs.push({ ...tracked, name: `refs/heads/${shortName}`, shortName, upstream: "refs/remotes/other/feature/ui" });
    }
    await f.display("a");
    f.store.openRemoteBranchDialog(remote);
    expect(createBranch).not.toHaveBeenCalled();
    expect(f.store.gitNameDialogValue).toBe("feature/ui-3");
    f.store.submitGitNameDialog();
    expect(createBranch).toHaveBeenCalledExactlyOnceWith({
      repositoryId: "same", name: "feature/ui-3", startPoint: remote.name, checkout: true,
    });
    await vi.waitFor(() => expect(f.store.gitActionPending).toBe(false));
  });
});

describe("integration review RPC inputs", () => {
  it.each(["pull", "push"] as const)("sends the selected non-current branch to %s", async (action) => {
    const f = await setup();
    const branch = { name: "refs/heads/topic", shortName: "topic", refType: "localBranch" as const, target: "a".repeat(40) };
    f.services.a.workspaceState.repositories.same.snapshot!.refs.push(branch);
    f.services.a.client.serverWelcome.capabilities.push(`git.branch.${action}`);
    const receipt = { repository: repository(), snapshot: snapshot() };
    const sync = vi.fn(async () => receipt);
    Object.assign(f.services.a.client, { [`${action}Branch`]: sync });
    await f.display("a");
    if (action === "pull") f.store.pullSelectedBranch(branch);
    else f.store.pushSelectedBranch(branch);
    await vi.waitFor(() => expect(f.store.gitActionPending).toBe(false));
    expect(sync).toHaveBeenCalledExactlyOnceWith({ repositoryId: "same", branchRef: branch.name, expectedOid: branch.target });
    expect(f.services.a.workspace.applyMutationSnapshot).toHaveBeenCalledExactlyOnceWith("same", receipt.repository, receipt.snapshot);
    expect(notifications.success).toHaveBeenCalledExactlyOnceWith(action === "pull" ? "Pulled topic" : "Pushed topic");
    expect(notifications.warning).not.toHaveBeenCalled();
  });

  it.each(["wrong repository", "missing graph"] as const)("refreshes after a mutation with %s without replaying it", async (malformation) => {
    const f = await setup();
    const { client, workspace } = f.services.a;
    const receipt = malformation === "wrong repository"
      ? { repository: repository("other"), snapshot: snapshot() }
      : { repository: repository(), snapshot: { ...snapshot(), graph: null } };
    const switchBranch = vi.fn(async () => receipt);
    Object.assign(client, { switchBranch });
    await f.display("a");
    f.store.switchBranch("topic");
    await vi.waitFor(() => expect(f.store.gitActionPending).toBe(false));
    expect(switchBranch).toHaveBeenCalledOnce();
    expect(workspace.applyMutationSnapshot).not.toHaveBeenCalled();
    expect(workspace.refreshRepository).toHaveBeenCalledExactlyOnceWith("same");
    expect(f.services.b.workspace.refreshRepository).not.toHaveBeenCalled();
  });

  it("does not sync a stale branch selection", async () => {
    const f = await setup();
    const branch = { name: "refs/heads/topic", shortName: "topic", refType: "localBranch" as const, target: "a".repeat(40) };
    f.services.a.workspaceState.repositories.same.snapshot!.refs.push({ ...branch, target: "b".repeat(40) });
    const pullBranch = vi.fn();
    Object.assign(f.services.a.client, { pullBranch });
    f.services.a.client.serverWelcome.capabilities.push("git.branch.pull");
    await f.display("a");
    f.store.pullSelectedBranch(branch);
    expect(pullBranch).not.toHaveBeenCalled();
    expect(notifications.error).toHaveBeenCalledWith("The selected branch changed. Open the menu again.");
  });

  it("keeps integration available during a background state refresh", async () => {
    const f = await setup();
    await f.display("a");
    f.services.a.client.serverWelcome.capabilities.push("git.integration.start", "git.integration.commit_target", "git.integration.inspect");
    const inspection = deferred<null>();
    const target = "b".repeat(40);
    const review = { currentRef: "refs/heads/main", headOid: "a".repeat(40), targetRef: target, targetOid: target };
    const startIntegration = vi.fn(async () => ({ state: null, failure: null }));
    Object.assign(f.services.a.client, {
      inspectIntegration: vi.fn(() => inspection.promise),
      reviewIntegration: vi.fn(async () => review),
      startIntegration,
    });
    const refreshing = f.store.refreshIntegration();
    expect(f.store.integrationError).toBe("");
    expect(f.store.canStartIntegration).toBe(true);
    expect(f.store.canRebaseCommit).toBe(true);
    await f.store.openIntegrationReview(target, "rebase");
    await vi.waitFor(() => expect(startIntegration).toHaveBeenCalledOnce());
    inspection.resolve(null);
    await refreshing;
    await vi.waitFor(() => expect(f.store.gitActionPending).toBe(false));
  });

  it.each(["pullRepository", "pushRepository"] as const)("rejects %s if the selected branch is no longer current", async (method) => {
    const f = await setup();
    await f.display("a");
    f.store[method]("other-branch");
    expect(notifications.error).toHaveBeenCalledWith("The current branch changed. Open the menu again.");
    expect(f.store.gitActionPending).toBe(false);
  });

  it("refuses to merge if the selected branch moved after the menu opened", async () => {
    const f = await setup();
    await f.display("a");
    f.services.a.client.serverWelcome.capabilities.push("git.integration.start");
    const reviewIntegration = vi.fn(async () => ({ currentRef: "refs/heads/main", headOid: "a".repeat(40), targetRef: "refs/heads/topic", targetOid: "c".repeat(40) }));
    Object.assign(f.services.a.client, { reviewIntegration });
    await f.store.openIntegrationReview("refs/heads/topic", "merge", "b".repeat(40));
    expect(notifications.error).toHaveBeenCalledWith("Could not review operation", expect.objectContaining({ description: expect.stringContaining("branch moved") }));
  });

  it.each(["merge", "rebase"] as const)("starts %s immediately after checking it, without opening a dialog", async (action) => {
    const f = await setup();
    await f.display("a");
    f.services.a.client.serverWelcome.capabilities.push("git.integration.start", "git.integration.commit_target");
    const target = "b".repeat(40);
    const review = { currentRef: "refs/heads/main", headOid: "a".repeat(40), targetRef: target, targetOid: target };
    const reviewIntegration = vi.fn(async () => review);
    const startIntegration = vi.fn(async (_input: unknown) => ({ state: null, failure: null }));
    Object.assign(f.services.a.client, { reviewIntegration, startIntegration });
    await f.store.openIntegrationReview(target, action);
    await vi.waitFor(() => expect(f.store.gitActionPending).toBe(false));
    expect(startIntegration).toHaveBeenCalledExactlyOnceWith({ repositoryId: "same", review, action });
    expect(structuredClone(startIntegration.mock.calls[0][0])).toEqual({ repositoryId: "same", review, action });
    expect(notifications.success).toHaveBeenCalledWith("Git operation completed");
    expect(notifications.error).not.toHaveBeenCalled();
  });

  it("requires confirmation before skipping a rebase and scopes the action to the checkout", async () => {
    const f = await setup();
    await f.display("a");
    f.services.a.client.serverWelcome.capabilities.push("git.integration.start");
    const recoverIntegration = vi.fn(async (_input: unknown) => ({ state: null, failure: null }));
    Object.assign(f.services.a.client, { recoverIntegration });
    f.store.integrationState = { kind: "rebase", unresolvedPaths: ["conflict.txt"] };
    f.store.requestIntegrationRecovery("continue");
    expect(recoverIntegration).not.toHaveBeenCalled();
    f.store.requestIntegrationRecovery("skip");
    expect(f.store.integrationRecoveryDialog?.action).toBe("skip");
    expect(recoverIntegration).not.toHaveBeenCalled();
    f.store.confirmIntegrationRecovery();
    await vi.waitFor(() => expect(f.store.gitActionPending).toBe(false));
    expect(recoverIntegration).toHaveBeenCalledExactlyOnceWith({ repositoryId: "same", kind: "rebase", action: "skip" });
    expect(structuredClone(recoverIntegration.mock.calls[0][0])).toEqual({ repositoryId: "same", kind: "rebase", action: "skip" });
    expect(notifications.success).toHaveBeenCalledWith("Git operation completed");
    expect(notifications.error).not.toHaveBeenCalled();
  });

  it("blocks incompatible actions during a merge while allowing files to be staged", async () => {
    const f = await setup();
    await f.display("a");
    f.store.integrationState = { kind: "merge", unresolvedPaths: ["conflict.txt"] };
    const pull = vi.fn();
    Object.assign(f.services.a.client, { pull });
    f.store.pullRepository();
    f.store.switchBranch("topic");
    await f.store.openIntegrationReview("topic", "merge");
    expect(pull).not.toHaveBeenCalled();
    expect(notifications.warning).toHaveBeenCalledTimes(3);
    f.store.stagePaths(["conflict.txt"]);
    await vi.waitFor(() => expect(f.services.a.client.stage).toHaveBeenCalledWith("same", ["conflict.txt"]));
  });

  it("sends a cloneable reviewed rewrite push", async () => {
    const f = await setup();
    await f.display("a");
    f.services.a.client.serverWelcome.capabilities.push("git.integration.start");
    const pushRewrite = vi.fn(async (input: unknown) => { structuredClone(input); return null; });
    Object.assign(f.services.a.client, { pushRewrite });
    const review = { currentRef: "refs/heads/main", localOid: "a".repeat(40), remote: "origin", destinationRef: "refs/heads/main", remoteOid: "b".repeat(40), destinationFingerprint: "c".repeat(64), commitsRemoved: 1 };
    f.store.rewritePushReview = { repositoryId: "same", environmentId: "a", review };
    expect(() => structuredClone(f.store.rewritePushReview!.review)).toThrow();
    f.store.confirmRewritePush();
    await vi.waitFor(() => expect(pushRewrite).toHaveBeenCalledOnce());
    expect(pushRewrite).toHaveBeenCalledWith({ repositoryId: "same", pushReview: review });
    await vi.waitFor(() => expect(f.store.gitActionPending).toBe(false));
    expect(notifications.error).not.toHaveBeenCalled();
  });
});

describe("workspace switch navigation lifetime", () => {
  it("distinguishes same-name, same-branch local clone tabs by their paths", async () => {
    const f = await setup(true); await f.display("a", "same"); await f.display("a", "copy");
    f.services.a.workspaceState.repositories.copy.repository.name = "same";
    f.project();
    const tabs = f.store.repoTabs;
    expect(tabs.map((tab) => tab.title)).toEqual(["same", "same"]);
    expect(tabs[0].branch).toContain("/same");
    expect(tabs[1].branch).toContain("/copy");
    expect(tabs[0].branch).not.toBe(tabs[1].branch);
  });
  it("omits the local environment from tab subtitles and avoids repeating the repository name", async () => {
    const f = await setup(true); await f.display("a"); await f.display("b");
    expect(f.store.repoTabs.find((tab) => tab.id === f.application.state.tabs[1].tabId)?.branch).toBe("Remote · main");
    f.services.b.workspaceState.repositories.same.snapshot!.status.currentBranch = "same";
    f.project();
    expect(f.store.repoTabs.find((tab) => tab.id === f.application.state.tabs[0].tabId)?.branch).toBe("main");
    expect(f.store.repoTabs.find((tab) => tab.id === f.application.state.tabs[1].tabId)?.branch).toBe("Remote");
  });
  it("releases a cancelled path dialog while its original server request is still pending", async () => {
    const f = await setup();
    await f.store.chooseRepositoryForEnvironment("a");
    f.store.repositoryPathValue = "/a/repo";
    const first = deferred<Awaited<ReturnType<typeof f.services.a.client.openRepository>>>();
    const second = deferred<Awaited<ReturnType<typeof f.services.b.client.openRepository>>>();
    f.services.a.client.openRepository.mockReturnValueOnce(first.promise);
    f.services.b.client.openRepository.mockReturnValueOnce(second.promise);
    const old = f.store.submitRepositoryPath();
    await vi.waitFor(() => expect(f.services.a.client.openRepository).toHaveBeenCalled());
    navigation.hooks.forEach((hook) => hook());
    expect(f.store.repositoryPathDialogOpen).toBe(false);
    expect(f.store.repositoryPathPending).toBe(false);
    await f.store.chooseRepositoryForEnvironment("b");
    f.store.repositoryPathValue = "/b/repo";
    const next = f.store.submitRepositoryPath();
    await vi.waitFor(() => expect(f.services.b.client.openRepository).toHaveBeenCalled());
    first.resolve({ repository: repository("a-created"), snapshot: snapshot() });
    await old;
    expect(f.store.repositoryPathPending).toBe(true);
    second.resolve({ repository: repository("b-created"), snapshot: snapshot() });
    await next;
    expect(f.store.repositoryPathPending).toBe(false);
    expect(f.application.state.tabs.map((tab) => tab.target.environmentId)).toEqual(["b"]);
  });
  it("projects offline restored tabs and retries only their environment even during bootstrap", async () => {
    const f = await setup();
    await f.display("b");
    f.services.b.workspaceState.repositories.same.snapshot = undefined;
    f.state.registry.entries[1].connection.phase = "offline";
    f.services.b.loading = true;
    f.project();
    expect(f.store.snapshot).toBeNull();
    expect(f.store.repositoryAvailability).toMatchObject({ environmentLabel: "Remote", title: "Environment offline", canRetry: true });
    await f.store.retryActiveRepository();
    expect(f.runtime.retry).toHaveBeenCalledExactlyOnceWith("b");
    expect(f.services.a.workspace.refreshRepository).not.toHaveBeenCalled();
    expect(f.services.b.workspace.refreshRepository).not.toHaveBeenCalled();
    expect(navigation.goto).not.toHaveBeenCalled();
  });

  it("keeps loading placeholders temporary and scopes repository-error retry on a healthy environment", async () => {
    const f = await setup();
    await f.display("b");
    const repository = f.services.b.workspaceState.repositories.same;
    repository.snapshot = undefined;
    f.services.b.loading = true; f.project();
    expect(f.store.repositoryAvailability).toMatchObject({ title: "Loading repository…", canRetry: false });
    f.services.b.loading = false;
    repository.error = { message: "Repository is inaccessible" }; f.project();
    expect(f.store.repositoryAvailability).toMatchObject({ title: "Repository unavailable", detail: "Repository is inaccessible", canRetry: true });
    await f.store.retryActiveRepository();
    expect(f.services.b.workspace.refreshRepository).toHaveBeenCalledExactlyOnceWith("same");
    expect(f.services.a.workspace.refreshRepository).not.toHaveBeenCalled();
    expect(f.runtime.retry).not.toHaveBeenCalled();
    f.state.registry.entries[1].connection.phase = "blocked"; f.project();
    expect(f.store.repositoryAvailability.title).toBe("Environment unavailable");
    f.state.registry.entries[1].connection.phase = "backoff"; f.project();
    expect(f.store.repositoryAvailability).toMatchObject({ title: "Reconnecting to environment", canRetry: true });
    f.state.registry.entries[1].connection.phase = "connecting"; f.project();
    expect(f.store.repositoryAvailability).toMatchObject({ title: "Loading repository…", canRetry: false });
    f.services.b.generation = 2; f.project();
    expect(f.store.activeEnvironmentGeneration).toBe(2);
    f.services.b.welcome = null; f.project();
    expect(f.store.activeEnvironmentGeneration).toBe(0);
    f.services.b.welcome = f.services.b.client.serverWelcome; f.project();
    expect(f.store.activeEnvironmentGeneration).toBe(2);
    await f.display("a");
    expect(f.store.activeEnvironmentGeneration).toBe(1);
    expect(f.store.repositoryAvailability.environmentLabel).toBe("Local");
  });
  it("does not publish or navigate a delayed open after the user visits settings", async () => {
    const f = await setup();
    const response = deferred<Awaited<ReturnType<typeof f.services.b.client.getRepositorySnapshot>>>();
    f.services.b.client.getRepositorySnapshot.mockReturnValueOnce(response.promise);
    const pending = f.store.openScopedRepository({ environmentId: "b", repositoryId: "other" });
    await vi.waitFor(() => expect(f.services.b.client.getRepositorySnapshot).toHaveBeenCalledWith("other", expect.any(AbortSignal)));
    await f.store.showSettingsView();
    navigation.goto.mockClear();
    response.resolve({ repository: repository("other"), snapshot: snapshot() });
    await pending;
    expect(f.application.state.tabs).toHaveLength(0);
    expect(navigation.goto).not.toHaveBeenCalled();
  });

  it.each(["a", "b"])("stays on Home when closing restored tab %s after starting on settings", async (tabId) => {
    const f = await setup(false, "/settings/general");
    expect(f.store.applicationTabs.tabs).toHaveLength(2);
    expect(navigation.goto).not.toHaveBeenCalled();
    f.store.currentRouteId = "/";
    await f.store.closeApplicationTab(tabId);
    expect(navigation.goto).not.toHaveBeenCalled();
    expect(f.store.applicationTabs.tabs).toHaveLength(1);
  });

  it("resumes a restored tab only on the initial Home publication", async () => {
    const f = await setup(false, "/");
    await f.store.closeApplicationTab("a");
    expect(navigation.goto).toHaveBeenCalledExactlyOnceWith("/repo/a/same", { replaceState: true });
  });

  it("refreshes comparison file metadata by path and closes a vanished file", async () => {
    const f = await setup();
    const commit = { hash: "head", message: "commit", author: "A", timestamp: 0, parents: [] };
    const file = { path: "file", status: "M", originalPath: null };
    f.services.a.workspaceState.repositories.same.snapshot!.commits.push(commit);
    await f.display("a");
    f.store.compareCommitToWorkingTree(commit);
    f.store.selectFile(file, "commitWorkingTree");
    f.project();
    f.store.reconcileComparisonFiles("other", []);
    expect(f.store.selectedFile).toEqual(file);
    const deleted = { ...file, status: "D", originalPath: "previous" };
    f.store.reconcileComparisonFiles(commit.hash, [deleted]);
    expect(f.store.selectedFile).toEqual(deleted);
    expect(f.store.selectedFileSource).toBe("commitWorkingTree");
    f.store.reconcileComparisonFiles(commit.hash, []);
    expect(f.store.selectedFile).toBeNull();
    expect(f.store.comparingCommitToWorkingTree).toBe(true);
    f.store.selectCommit(commit);
    f.store.selectFile(file);
    f.store.reconcileComparisonFiles(commit.hash, []);
    expect(f.store.selectedFile).toEqual(file);
  });

  it.each(["tab", "environment"])("preserves open checkouts through disconnect and clears state on %s removal", async (removed) => {
    const f = await setup();
    const commit = { hash: "head", message: "commit", author: "A", timestamp: 0, parents: [] };
    const current = f.services.a.workspaceState.repositories.same.snapshot!;
    current.commits.push(commit);
    const tag = { name: "refs/tags/v1", shortName: "v1", refType: "tag" as const, target: commit.hash };
    current.refs.push(tag);
    const getRepositoryGraph = vi.fn(async () => ({ commits: [commit], graph: current.graph }));
    Object.assign(f.services.a.client, { getRepositoryGraph });
    await f.display("a");
    const tabId = f.store.applicationTabs.activeTabId!;
    f.store.compareCommitToWorkingTree(commit);
    f.store.selectFile({ path: "file", originalPath: null, status: "M" }, "commitWorkingTree");
    f.store.rememberGraphScrollTop("same", 123);
    f.store.toggleGraphRefs([tag], false);
    await vi.waitFor(() => expect(f.store.filteredGraphViews.size).toBe(1));
    const registration = f.state.registry.entries[0];
    registration.connection.phase = "offline";
    f.project();
    expect(f.store.selectedFile?.path).toBe("file");
    expect(f.store.graphScrollTopFor("same")).toBe(123);
    registration.connection.phase = "connected";
    await f.display("b");
    f.store.rememberGraphScrollTop("same", 456);
    expect(f.store.comparingCommitToWorkingTree).toBe(false);
    if (removed === "tab") await f.store.closeApplicationTab(tabId);
    else {
      f.state.registry.entries.shift();
      f.project();
      f.state.registry.entries.unshift(registration);
    }
    expect(f.store.filteredGraphViews.size).toBe(0);
    expect(f.store.graphScrollTopFor("same")).toBe(456);
    await f.display("a");
    expect(f.store.selectedFile).toBeNull();
    expect(f.store.comparingCommitToWorkingTree).toBe(false);
    expect(f.store.graphScrollTopFor("same")).toBe(0);
    expect(f.services.a.workspace.prefetchCommitFiles).toHaveBeenCalledTimes(2);
  });

  it("keeps comparison mode separate for identical commits on different environments", async () => {
    const f = await setup();
    const commit = { hash: "same-hash", message: "commit", author: "A", timestamp: 0, parents: [] } as import("@gitgui/contracts").CommitInfo;
    f.services.a.workspaceState.repositories.same.snapshot!.commits.push(commit);
    f.services.b.workspaceState.repositories.same.snapshot!.commits.push(commit);
    await f.display("a");
    f.store.compareCommitToWorkingTree(commit);
    flush();
    expect(f.store.comparingCommitToWorkingTree).toBe(true);
    await f.display("b");
    f.store.selectCommit(commit);
    flush();
    expect(f.store.comparingCommitToWorkingTree).toBe(false);
    await f.display("a");
    flush();
    expect(f.store.comparingCommitToWorkingTree).toBe(true);
  });
  it.each(["home", "settings", "navigation", "history", "selection", "route", "close", "dispose"] as const)("cancels a delayed location switch on later %s without publishing a stale tab", async (later) => {
    const f = await setup();
    await f.display("b"); await f.display("a");
    const source = f.application.state.tabs.find((tab) => tab.tabId === f.application.state.activeTabId)!;
    const response = deferred<Awaited<ReturnType<typeof f.services.b.client.getRepositorySnapshot>>>();
    f.services.b.client.getRepositorySnapshot.mockReturnValueOnce(response.promise);
    const switching = f.store.switchScopedRepository({ environmentId: "b", repositoryId: "other" }, source);
    await vi.waitFor(() => expect(f.services.b.client.getRepositorySnapshot).toHaveBeenCalledWith("other", expect.any(AbortSignal)));
    if (later === "home") await f.store.showStartView();
    if (later === "settings") await f.store.showSettingsView();
    if (later === "navigation") await f.store.navigateTo("/new");
    if (later === "history") navigation.hooks.forEach((hook) => hook());
    if (later === "selection") await f.store.selectApplicationTab(f.application.state.tabs[0].tabId);
    if (later === "route") await f.store.activateRouteRepository({ environmentId: "b", repositoryId: "same" }, new AbortController().signal);
    if (later === "close") await f.store.closeApplicationTab(source.tabId);
    if (later === "dispose") f.store.dispose();
    const tabs = f.application.state;
    const persisted = localStorage.getItem("gitgui.applicationWorkspace.v1");
    navigation.goto.mockClear();
    response.resolve({ repository: repository("other"), snapshot: snapshot() });
    await switching;
    expect(f.application.state).toEqual(tabs);
    expect(localStorage.getItem("gitgui.applicationWorkspace.v1")).toBe(persisted);
    expect(navigation.goto).not.toHaveBeenCalled();
    expect(notifications.error).not.toHaveBeenCalled();
  });

  it.each(["home", "selection", "navigation"] as const)("cancels a delayed worktree resolution when later %s wins", async (later) => {
    const f = await setup(); await f.display("b"); await f.display("a");
    const response = deferred<Awaited<ReturnType<typeof f.services.a.client.openRepository>>>();
    f.services.a.client.openRepository.mockReturnValueOnce(response.promise);
    const switching = f.store.switchWorktree("/linked");
    await vi.waitFor(() => expect(f.services.a.client.openRepository).toHaveBeenCalledWith("/linked"));
    if (later === "home") await f.store.showStartView();
    if (later === "selection") await f.store.selectApplicationTab(f.application.state.tabs[0].tabId);
    if (later === "navigation") await f.store.navigateTo("/settings/general");
    const tabs = f.application.state;
    navigation.goto.mockClear();
    response.resolve({ repository: repository("linked"), snapshot: snapshot() });
    await switching;
    expect(f.application.state).toEqual(tabs);
    expect(navigation.goto).not.toHaveBeenCalled();
  });

  it("lets a newer switch publish and navigate exactly once", async () => {
    const f = await setup(); await f.display("a");
    const source = f.application.state.tabs[0];
    const response = deferred<Awaited<ReturnType<typeof f.services.b.client.getRepositorySnapshot>>>();
    f.services.b.client.getRepositorySnapshot.mockReturnValueOnce(response.promise);
    const old = f.store.switchScopedRepository({ environmentId: "b", repositoryId: "old" }, source);
    await vi.waitFor(() => expect(f.services.b.client.getRepositorySnapshot).toHaveBeenCalledWith("old", expect.any(AbortSignal)));
    await f.store.switchScopedRepository({ environmentId: "b", repositoryId: "new" }, source);
    response.resolve({ repository: repository("old"), snapshot: snapshot() }); await old;
    expect(f.application.state.tabs[0].target).toEqual({ environmentId: "b", repositoryId: "new" });
    expect(navigation.goto).toHaveBeenCalledExactlyOnceWith("/repo/b/new", {});
  });
});

describe("cold create route and operation environment", () => {
  it("warns when creation cannot be confirmed after leaving the form", async () => {
    const f = await setup(); f.store.prepareCreateRepository("b");
    f.store.createRepositoryName = "demo";
    let fail!: (error: Error) => void;
    f.services.b.client.createRepository.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const creating = f.store.submitCreateRepository();
    await vi.waitFor(() => expect(fail).toBeDefined());
    await f.store.showSettingsView();
    fail(new Error("Session disconnected"));
    await creating;
    expect(notifications.warning).toHaveBeenCalledWith("Could not confirm repository creation", expect.anything());
    expect(f.services.b.client.createRepository).toHaveBeenCalledOnce();
  });
  it("gates management by the operation host's grant while retaining registered and known worktree navigation", async () => {
    const f = await setup();
    f.services.b.sessionScopes = ["repository:read", "repository:operate"]; f.project();
    expect(f.store.operationEnvironments.find((entry) => entry.id === "b")).toMatchObject({ canOpen: false, canCreate: false, openReason: expect.stringContaining("repository:manage") });
    expect(f.store.operationEnvironments.find((entry) => entry.id === "a")).toMatchObject({ canOpen: true, canCreate: true });
    await f.store.chooseRepositoryForEnvironment("b");
    expect(f.store.repositoryPathDialogOpen).toBe(false);
    f.store.prepareCreateRepository("b"); f.store.createRepositoryName = "demo";
    await f.store.submitCreateRepository();
    expect(f.store.createRepositoryError).toContain("repository:manage");
    expect(f.services.b.client.createRepository).not.toHaveBeenCalled();
    await f.store.removeScopedRepository({ environmentId: "b", repositoryId: "same" });
    expect(f.services.b.client.removeRepository).not.toHaveBeenCalled();
    await f.store.openScopedRepository({ environmentId: "b", repositoryId: "same" });
    const linked = repository("linked");
    f.state.catalogs = { b: { repositories: [linked] } } as typeof f.state.catalogs;
    await f.store.switchWorktree(linked.root);
    expect(f.services.b.client.getRepositorySnapshot).toHaveBeenCalledWith("linked", expect.any(AbortSignal));
    expect(f.services.b.client.openRepository).not.toHaveBeenCalled();

    f.services.b.sessionScopes = null; f.services.b.generation++; f.project();
    await f.store.submitCreateRepository();
    expect(f.store.createAvailability).toMatchObject({ allowed: false, reason: expect.stringContaining("authorization is unavailable") });
    expect(f.store.operationEnvironments.find((entry) => entry.id === "a")?.canCreate).toBe(true);
  });

  it("rechecks a form's pinned environment after its grant changes", async () => {
    const f = await setup();
    await f.store.chooseRepositoryForEnvironment("b");
    expect(f.store.repositoryPathDialogOpen).toBe(true);
    f.store.repositoryPathValue = "/unregistered";
    f.store.prepareCreateRepository("b"); f.store.createRepositoryName = "demo";
    f.services.b.sessionScopes = ["repository:read"]; f.services.b.generation++; f.project();
    await f.store.submitRepositoryPath(); await f.store.submitCreateRepository();
    expect(f.store.repositoryPathError).toContain("repository:manage");
    expect(f.store.createRepositoryError).toContain("repository:manage");
    expect(f.services.b.client.openRepository).not.toHaveBeenCalled();
    expect(f.services.b.client.createRepository).not.toHaveBeenCalled();
  });

  it("allows another environment to create while a previous host is still responding", async () => {
    const f = await setup();
    f.store.prepareCreateRepository("b");
    f.store.createRepositoryName = "remote";
    const response = deferred<Awaited<ReturnType<typeof f.services.b.client.createRepository>>>();
    f.services.b.client.createRepository.mockReturnValueOnce(response.promise);
    const remote = f.store.submitCreateRepository();
    await vi.waitFor(() => expect(f.services.b.client.createRepository).toHaveBeenCalled());
    await f.store.showStartView();
    f.store.prepareCreateRepository("a");
    f.store.createRepositoryName = "local";
    expect(f.store.createRepositoryPending).toBe(false);
    await f.store.submitCreateRepository();
    expect(f.services.a.client.createRepository).toHaveBeenCalledOnce();
    response.resolve({ repository: repository("created-remote"), snapshot: snapshot() });
    await remote;
    expect(f.application.state.tabs.map((tab) => tab.target.environmentId)).toEqual(["a"]);
  });
  it("does not take over navigation when creation completes after leaving the form", async () => {
    const f = await setup();
    f.store.prepareCreateRepository("b");
    f.store.createRepositoryParentPath = "/srv/projects";
    f.store.createRepositoryName = "demo";
    const response = deferred<Awaited<ReturnType<typeof f.services.b.client.createRepository>>>();
    f.services.b.client.createRepository.mockReturnValueOnce(response.promise);
    const creating = f.store.submitCreateRepository();
    await vi.waitFor(() => expect(f.services.b.client.createRepository).toHaveBeenCalled());
    await f.store.showSettingsView();
    navigation.goto.mockClear();
    response.resolve({ repository: repository("created"), snapshot: snapshot() });
    await creating;
    expect(f.application.state.tabs).toHaveLength(0);
    expect(navigation.goto).not.toHaveBeenCalled();
    expect(notifications.success).toHaveBeenCalledWith("Repository created", expect.anything());
    expect(f.runtime.refreshEnvironmentCatalog).toHaveBeenCalledWith("b");
  });
  it("waits for startup on /new, resolves the selected host, and submits there after selection changes", async () => {
    const f = await setup(true);
    f.store.applicationReady = false;
    f.store.environmentEntries = [];
    route.store = f.store;
    const target = document.createElement("div"); document.body.append(target);
    component = mount(NewRepositoryPage, { target }); flushSync();
    expect(f.store.createRepositoryPrepared).toBe(false);
    f.project(); f.store.applicationReady = true; flushSync();
    await vi.waitFor(() => expect(f.store.createRepositoryPrepared).toBe(true));
    expect(f.store.createRepositoryEnvironmentId).toBe("b");
    expect(f.store.createRepositoryParentPath).toBe("");
    expect(f.store.canBrowseCreateLocation).toBe(false);
    f.store.createRepositoryParentPath = "/srv/projects"; f.store.createRepositoryName = "demo";
    await f.display("a");
    await f.store.submitCreateRepository();
    expect(f.services.b.client.createRepository).toHaveBeenCalledExactlyOnceWith("/srv/projects", "demo", { initializeLfs: false });
    expect(f.services.a.client.createRepository).not.toHaveBeenCalled();
  });

  it("keeps explicitly prepared primary defaults and reports missing environments rather than silently submitting", async () => {
    const f = await setup(true);
    f.store.prepareCreateRepository("a");
    expect(f.store.createRepositoryEnvironmentId).toBe("a");
    expect(f.store.createRepositoryParentPath).toBe("D:/projects");
    f.store.createRepositoryName = "demo";
    f.store.environmentEntries = [];
    await f.store.submitCreateRepository();
    expect(f.store.createRepositoryError).toContain("environment is unavailable");
    expect(f.services.a.client.createRepository).not.toHaveBeenCalled();
  });

  it("reports unavailable startup environments and recovers when a registration arrives", async () => {
    const f = await setup();
    f.store.environmentEntries = [];
    route.store = f.store;
    const target = document.createElement("div"); document.body.append(target);
    component = mount(NewRepositoryPage, { target }); flushSync();
    expect(f.store.createRepositoryError).toContain("No environment is available");
    expect(target.textContent).toContain("No environment is available");
    f.project(); flushSync();
    expect(f.store.createRepositoryEnvironmentId).toBe("b");
    expect(f.store.createRepositoryError).toBe("");
  });
});

describe("scoped Git action ownership", () => {
  it("disables mutation controls for a connected read-only session", async () => {
    const f = await setup(); await f.display("a");
    f.services.a.client.serverWelcome.capabilities.push("git.branch.rename");
    f.services.a.sessionScopes = ["repository:read"];
    f.project();
    expect(f.store.repositoryCanOperate).toBe(false);
    expect(f.store.canRenameBranch).toBe(false);
    f.store.stageAll();
    expect(f.services.a.client.stage).not.toHaveBeenCalled();
  });
  it("disables and refuses mutations when the displayed environment disconnects with a cached snapshot", async () => {
    const f = await setup(); await f.display("a");
    f.state.registry.entries[0].connection.phase = "offline";
    f.project();
    expect(f.store.snapshot).not.toBeNull();
    expect(f.store.repositoryDisconnected).toBe(true);
    expect(f.store.gitActionPending).toBe(true);
    f.store.stageAll();
    expect(f.services.a.client.stage).not.toHaveBeenCalled();
  });
  it("runs and drains two independent environment queues with scoped pending UI and captured clients", async () => {
    const f = await setup(); await f.display("a");
    const a = deferred<void>(), aQueued = deferred<void>(), b = deferred<void>();
    f.services.a.client.stage.mockReturnValueOnce(a.promise);
    f.services.a.client.unstage.mockReturnValueOnce(aQueued.promise);
    f.services.b.client.stage.mockReturnValueOnce(b.promise);
    f.store.stageAll(); f.store.unstageAll();
    expect(f.services.a.client.stage).toHaveBeenCalledExactlyOnceWith("same");
    expect(f.services.a.client.unstage).not.toHaveBeenCalled();
    expect(f.store.gitAction?.environmentId).toBe("a");
    await f.display("b");
    expect(f.store.gitActionPending).toBe(false);
    f.store.stageAll(); f.store.unstageAll();
    expect(f.services.b.client.stage).toHaveBeenCalledExactlyOnceWith("same");
    expect(f.store.gitAction?.environmentId).toBe("b");
    a.resolve();
    await vi.waitFor(() => expect(f.services.a.client.unstage).toHaveBeenCalledExactlyOnceWith("same"));
    expect(f.services.b.client.unstage).not.toHaveBeenCalled();
    expect(f.store.gitAction?.environmentId).toBe("b");
    aQueued.resolve();
    await vi.waitFor(() => expect(f.services.a.workspace.refreshRepositoryStatus).toHaveBeenCalledTimes(2));
    expect(f.store.gitActionPending).toBe(true);
    b.resolve();
    await vi.waitFor(() => expect(f.services.b.client.unstage).toHaveBeenCalledExactlyOnceWith("same"));
    await vi.waitFor(() => expect(f.store.gitActionPending).toBe(false));
    expect(f.store.queuedGitActions).toEqual([]);
  });

  it.each(["transport", "session_closed", "request_timeout", "environment_unavailable"])("requires fresh inspection when worktree removal loses its response (%s)", async (code) => {
    const f = await setup();
    await f.display("a");
    const { client } = f.services.a;
    client.removeWorktree.mockRejectedValueOnce(new GitGuiClientError("No receipt", { code }));
    f.store.openRemoveWorktreeDialog({ path: "/linked", headOid: "head", branch: "topic", current: false, isMain: false }, true);
    f.store.confirmRemoveWorktree();
    await vi.waitFor(() => expect(notifications.warning).toHaveBeenCalledWith(
      "Worktree removal completion is unknown", { description: expect.stringContaining("/linked") },
    ));
    expect(f.store.removeWorktreeDialog).toBeNull();
    f.store.confirmRemoveWorktree();
    expect(client.removeWorktree).toHaveBeenCalledOnce();
  });

  it.each(["offline", "read-only"])("dismisses idle write reviews after a transition to %s", async (mode) => {
    const f = await setup();
    const { client } = f.services.a;
    client.serverWelcome.capabilities.push("git.tag.delete", "git.tag.apply_fetch");
    const createBranch = vi.fn(), applyFetchedTags = vi.fn();
    const conflict = { name: "v1", localObjectId: "a".repeat(40), remoteObjectId: "b".repeat(40) };
    Object.assign(client, { createBranch, applyFetchedTags, fetch: vi.fn(async () => ({ tagConflicts: [conflict] })) });
    await f.display("a");
    f.store.fetchRepository();
    await vi.waitFor(() => expect(f.store.tagFetchReview?.conflicts).toHaveLength(1));
    f.store.openBranchDialog();
    f.store.gitNameDialogValue = "new-branch";
    f.store.openDeleteBranchDialog({ name: "refs/heads/topic", shortName: "topic", refType: "localBranch", target: "head" });
    f.store.openDeleteTagDialog({ name: "refs/tags/v1", shortName: "v1", refType: "tag", target: "head", objectId: conflict.localObjectId });
    f.store.openRemoveWorktreeDialog({ path: "/linked", headOid: "head", branch: "topic", current: false, isMain: false }, false);
    expect(f.store.gitNameDialogKind).toBe("branch");
    expect(f.store.deleteBranchDialog).not.toBeNull();
    expect(f.store.deleteTagDialog).not.toBeNull();
    expect(f.store.removeWorktreeDialog).not.toBeNull();
    if (mode === "offline") f.state.registry.entries[0].connection.phase = "offline";
    else f.services.a.sessionScopes = ["repository:read"];
    f.project();
    expect(f.store.gitActionPending).toBe(true);
    expect(f.store.gitAction).toBeNull();
    expect(f.store.gitNameDialogKind).toBeNull();
    expect(f.store.deleteBranchDialog).toBeNull();
    expect(f.store.deleteTagDialog).toBeNull();
    expect(f.store.tagFetchReview).toBeNull();
    expect(f.store.removeWorktreeDialog).toBeNull();
    f.store.submitGitNameDialog();
    f.store.confirmFetchedTags();
    f.store.confirmRemoveWorktree();
    expect(createBranch).not.toHaveBeenCalled();
    expect(applyFetchedTags).not.toHaveBeenCalled();
    expect(client.removeWorktree).not.toHaveBeenCalled();
  });

  it("identifies skipped fetched tags in the original repository after a tab switch", async () => {
    const f = await setup();
    const result = deferred<unknown>();
    Object.assign(f.services.a.client, { fetch: vi.fn(() => result.promise) });
    await f.display("a");
    f.store.fetchRepository();
    await f.display("b");
    result.resolve({ tagConflicts: [{ name: "v1", localObjectId: "a".repeat(40), remoteObjectId: "b".repeat(40) }] });
    await vi.waitFor(() => expect(notifications.warning).toHaveBeenCalledWith(
      "Fetch kept 1 conflicting local tag", { description: expect.stringContaining("/same on Local") },
    ));
    expect(f.store.tagFetchReview).toBeNull();
    expect(notifications.success).not.toHaveBeenCalled();
  });

  it("offers stash on a failed worktree removal without forcing deletion or changing the target", async () => {
    const f = await setup();
    const { client } = f.services.a;
    client.serverWelcome.capabilities.push("git.stash_before");
    await f.display("a");
    const worktree = { path: "/linked", headOid: "head", branch: "topic", current: false, isMain: false };
    const request = { repositoryId: "same", worktreePath: worktree.path, expectedHead: worktree.headOid,
      expectedBranch: worktree.branch, deleteBranch: false, forceBranchDeletion: false };
    client.removeWorktree.mockRejectedValueOnce(new Error("Worktree has local modifications"))
      .mockResolvedValueOnce({ removedRepositoryIds: [], branchDeleted: false, warning: "Saved edits in Stashes" });
    f.store.openRemoveWorktreeDialog(worktree, false);
    f.store.confirmRemoveWorktree();
    await vi.waitFor(() => expect(f.store.removeWorktreeDialog).toMatchObject({
      worktree, stashBefore: false, error: "Worktree has local modifications",
    }));
    expect(client.removeWorktree).toHaveBeenCalledExactlyOnceWith(request);
    f.store.removeWorktreeDialog!.stashBefore = true;
    f.store.confirmRemoveWorktree();
    await vi.waitFor(() => expect(notifications.warning).toHaveBeenCalledWith(
      "Worktree removal needs attention", { description: "Saved edits in Stashes" },
    ));
    expect(client.removeWorktree).toHaveBeenLastCalledWith({ ...request, stashBefore: true });
    expect(f.store.removeWorktreeDialog).toBeNull();
  });

  it("closes application-owned worktree tabs only in the displayed environment", async () => {
    const f = await setup();
    await f.display("b", "linked"); await f.display("a", "linked"); await f.display("a");
    f.services.a.client.removeWorktree.mockResolvedValue({ removedRepositoryIds: ["linked"], branchDeleted: false, warning: null });
    f.store.commitDrafts["a:linked"] = { normal: { summary: "draft", description: "" }, amend: { summary: "", description: "" }, amendMode: false, amendHead: null };
    f.store.openRemoveWorktreeDialog({ path: "/linked", headOid: "head", branch: "topic", current: false, isMain: false }, false);
    f.store.confirmRemoveWorktree();
    await vi.waitFor(() => expect(notifications.success).toHaveBeenCalledWith("Worktree removed"));
    expect(f.application.state.tabs.map((tab) => tab.target)).toEqual([{ environmentId: "b", repositoryId: "linked" }, { environmentId: "a", repositoryId: "same" }]);
    expect(f.store.commitDrafts["a:linked"]).toBeUndefined();
    expect(f.services.a.workspace.forgetRepository).not.toHaveBeenCalled();
    expect(f.services.b.client.removeWorktree).not.toHaveBeenCalled();
  });

  it("does not close a switched checkout when server removal completes late", async () => {
    const f = await setup(); await f.display("a");
    const removal = deferred<void>();
    f.services.a.client.removeRepository.mockReturnValueOnce(removal.promise);
    const source = f.application.state.tabs[0];
    const removing = f.store.removeScopedRepository(source.target);
    await f.store.switchScopedRepository({ environmentId: "b", repositoryId: "other" }, source);
    navigation.goto.mockClear();
    removal.resolve(); await removing;
    expect(f.application.state.tabs[0].target).toEqual({ environmentId: "b", repositoryId: "other" });
    expect(navigation.goto).not.toHaveBeenCalled();
    expect(f.runtime.refreshEnvironmentCatalog).toHaveBeenCalledWith("a");
  });

  it("keeps later tab selection and home when an earlier active repository removal finishes", async () => {
    const f = await setup(); await f.display("a"); await f.display("b");
    const source = f.application.state.tabs.find((tab) => tab.target.environmentId === "b")!;
    const removal = deferred<void>(); f.services.b.client.removeRepository.mockReturnValueOnce(removal.promise);
    const removing = f.store.removeScopedRepository(source.target);
    await f.store.selectApplicationTab(f.application.state.tabs[0].tabId);
    await f.store.showStartView(); navigation.goto.mockClear();
    removal.resolve(); await removing;
    expect(f.application.state.tabs).toHaveLength(1);
    expect(f.application.state.tabs[0].target.environmentId).toBe("a");
    expect(f.application.state.activeTabId).toBe(f.application.state.tabs[0].tabId);
    expect(navigation.goto).not.toHaveBeenCalled();
  });
});

describe("home catalog projection", () => {
  it("exposes uncached failures and scoped retry without reconnecting healthy transports", async () => {
    const f = await setup();
    f.store.environmentCatalogs = {
      a: { repositories: [], status: "empty", hasSnapshot: false, error: "Cannot list repositories" },
      b: { repositories: [], status: "syncing", hasSnapshot: false, error: null },
    };
    expect(f.store.homeEnvironmentCatalogs).toMatchObject([
      { id: "a", error: "Cannot list repositories", loading: false }, { id: "b", error: "", loading: true },
    ]);
    await f.store.retryEnvironmentCatalog("a");
    expect(f.runtime.refreshEnvironmentCatalog).toHaveBeenCalledExactlyOnceWith("a");
    expect(f.runtime.retry).not.toHaveBeenCalled();
    f.store.environmentEntries = f.store.environmentEntries.map((entry) => entry.registration.environmentId === "b"
      ? { ...entry, connection: { ...entry.connection, phase: "offline" } } : entry);
    await f.store.retryEnvironmentCatalog("b");
    expect(f.runtime.retry).toHaveBeenCalledExactlyOnceWith("b");
  });
});
