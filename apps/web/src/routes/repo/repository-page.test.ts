// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import Harness from "$lib/components/Component.test-harness.svelte";
import type { HistoryToolbarProps } from "$lib/components/HistoryToolbar.svelte";
import RepositoryPage from "./RepositoryPage.svelte";
import type { RepositoryPageModel } from "$lib/workspace/repository-routing";

const readers = vi.hoisted(() => ({
  conflict: [] as Record<string, unknown>[],
  details: [] as { environmentGeneration: number; onComparisonFiles: RepositoryPageModel["reconcileComparisonFiles"] }[],
  diff: [] as Record<string, unknown>[],
  sidebar: [] as { canRewritePush?: boolean; onRewritePush(): void }[],
  toolbar: [] as HistoryToolbarProps[],
  desktop: vi.fn(() => ({})),
}));
vi.mock("$lib/updates/context.svelte", () => ({ getDesktopUi: readers.desktop }));
vi.mock("$lib/diff/renderer", () => ({ acquireDiffRenderer: () => ({ ready: Promise.resolve({}), release() {} }) }));
vi.mock("$lib/components/CommitDetailsPanel.svelte", () => ({ default: (_anchor: unknown, props: typeof readers.details[number]) => {
  readers.details.push(props);
} }));
vi.mock("$lib/components/ConflictFile.svelte", () => ({ default: (_anchor: unknown, props: Record<string, unknown>) => { readers.conflict.push(props); } }));
vi.mock("$lib/components/CommitFileDiffViewer.svelte", () => ({ default: (_anchor: unknown, props: Record<string, unknown>) => { readers.diff.push(props); } }));
vi.mock("$lib/components/StashDetailsPanel.svelte", () => ({ default: () => {} }));
vi.mock("$lib/components/StashReviewDialog.svelte", () => ({ default: () => {} }));
vi.mock("$lib/components/GitGraph.svelte", () => ({ default: () => {} }));
vi.mock("$lib/components/HistoryToolbar.svelte", () => ({ default: (_anchor: unknown, props: HistoryToolbarProps) => { readers.toolbar.push(props); } }));
vi.mock("$lib/components/RepositoryDetailsPanel.svelte", () => ({ default: () => {} }));
vi.mock("$lib/components/Sidebar.svelte", () => ({ default: (_anchor: unknown, props: typeof readers.sidebar[number]) => { readers.sidebar.push(props); } }));
vi.mock("$lib/components/StartView.svelte", () => ({ default: () => {} }));
vi.mock("$lib/components/WorkingTreePanel.svelte", () => ({ default: () => {} }));

let component: { update(value: Record<string, unknown>): void } | undefined;
afterEach(async () => {
  if (component) await unmount(component);
  component = undefined;
  document.body.replaceChildren();
  for (const list of [readers.details, readers.diff, readers.conflict, readers.sidebar, readers.toolbar]) list.length = 0;
  vi.clearAllMocks();
});

function model(largeScreen: boolean, offline = false) {
  return {
    activeRepository: { title: "Restored repository" }, activeRepositoryId: "same", snapshot: null,
    largeScreen, stashReview: null, activeEnvironmentGeneration: 1,
    repositoryDisconnected: offline,
    repositoryAvailability: { environmentLabel: "Remote host", title: offline ? "Environment offline" : "Loading repository…",
      detail: offline ? "Reconnect to load this repository." : "Waiting for the repository snapshot.", canRetry: offline },
    retryActiveRepository: vi.fn(),
    largeScreenPanes: [{ id: "sidebar", minWidth: 180 }, { id: "graph", minWidth: 200, flexible: true }, { id: "details", minWidth: 300 }],
  } as unknown as RepositoryPageModel;
}

describe("repository page scoped availability and read identity", () => {
  it("shows an offline status while retaining a previously loaded snapshot", () => {
    const store = { ...model(false, true), snapshot: {}, gitActionPending: true };
    component = mount(Harness, { target: document.body, props: { component: RepositoryPage, initialProps: { store } } });
    flushSync();
    expect(document.body.textContent).toContain("Environment offline. Showing saved data.");
    document.querySelector<HTMLButtonElement>("button")!.click();
    expect(store.retryActiveRepository).toHaveBeenCalledOnce();
  });
  it("offers a retry for a missing checkout on a connected host until the snapshot recovers", () => {
    const loaded = { ...model(true), snapshot: {} };
    const store = { ...loaded, activeRepository: { ...loaded.activeRepository, error: "Folder missing" },
      repositoryAvailability: { ...loaded.repositoryAvailability, title: "Repository unavailable", detail: "Folder missing", canRetry: true } };
    component = mount(Harness, { target: document.body, props: { component: RepositoryPage, initialProps: { store } } });
    flushSync();
    expect(document.body.textContent).toContain("Repository unavailable. Showing saved data.");
    document.querySelector<HTMLButtonElement>('[role="status"] button')!.click();
    expect(store.retryActiveRepository).toHaveBeenCalledOnce();
    component.update({ store: loaded });
    flushSync();
    expect(document.body.textContent).not.toContain("Showing saved data.");
    expect(document.querySelector('[role="status"] button')).toBeNull();
    expect(readers.toolbar).toHaveLength(1);
  });

  it.each([false, true])("shows a scoped restored-tab retry and a temporary loading state (large: %s)", (largeScreen) => {
    const store = model(largeScreen, true);
    component = mount(Harness, { target: document.body, props: { component: RepositoryPage, initialProps: { store } } });
    flushSync();
    expect(document.body.textContent).toContain("Remote host · Restored repository");
    expect(document.body.textContent).toContain("Environment offline");
    document.querySelector<HTMLButtonElement>("button")!.click();
    expect(store.retryActiveRepository).toHaveBeenCalledOnce();
    component.update({ store: model(largeScreen) }); flushSync();
    expect(document.body.textContent).toContain("Loading repository…");
    expect(document.body.textContent).not.toContain("Environment offline");
    expect(document.querySelector("button")).toBeNull();
  });

  it.each([false, true])("disables rewrite push while a merge is unresolved (large: %s)", (largeScreen) => {
    const store = { ...model(largeScreen), snapshot: { status: { currentBranch: "main", headOid: "tip" } },
      client: { serverWelcome: { capabilities: ["git.integration.start", "git.rewrite_push.execute"] } },
      canStartIntegration: true, canIntegrate: true, integrationState: { kind: "merge" }, openRewritePushReview: vi.fn() };
    component = mount(Harness, { target: document.body, props: { component: RepositoryPage, initialProps: { store } } });
    flushSync();
    const [sidebar] = readers.sidebar;
    expect(sidebar.canRewritePush).toBe(false);
    component.update({ store: { ...store, integrationState: null } });
    flushSync();
    expect(sidebar.canRewritePush).toBe(true);
    sidebar.onRewritePush();
    expect(store.openRewritePushReview).toHaveBeenCalledOnce();
    component.update({ store: { ...store, client: { serverWelcome: { capabilities: [] } } } });
    flushSync();
    expect(sidebar.canRewritePush).toBeUndefined();
  });

  it("uses the supplied desktop openers and rechecks the active host and path", async () => {
    const openRepositoryInVSCode = vi.fn(), openRepositoryInExplorer = vi.fn();
    readers.desktop.mockReturnValueOnce({ openRepositoryInVSCode, openRepositoryInExplorer });
    const store = { ...model(false), snapshot: {}, canOpenActiveRepositoryLocally: true, activeRepository: { root: "/my checkout" } };
    component = mount(Harness, { target: document.body, props: { component: RepositoryPage, initialProps: { store } } });
    flushSync();
    const [toolbar] = readers.toolbar;
    await toolbar.onOpenInVSCode();
    await toolbar.onOpenInExplorer();
    component.update({ store: { ...store, canOpenActiveRepositoryLocally: false } });
    flushSync();
    expect(toolbar.canOpenRepositoryLocally).toBe(false);
    await expect(toolbar.onOpenInVSCode()).rejects.toThrow("Only local repositories");
    component.update({ store: { ...store, activeRepository: { root: "" } } });
    flushSync();
    await expect(toolbar.onOpenInExplorer()).rejects.toThrow("folder is unavailable");
    expect(openRepositoryInVSCode).toHaveBeenCalledExactlyOnceWith("/my checkout");
    expect(openRepositoryInExplorer).toHaveBeenCalledExactlyOnceWith("/my checkout");
  });

  it("explains how to restore a missing desktop launcher", async () => {
    const store = { ...model(false), snapshot: {}, canOpenActiveRepositoryLocally: true, activeRepository: { root: "/repo" } };
    component = mount(Harness, { target: document.body, props: { component: RepositoryPage, initialProps: { store } } });
    flushSync();
    await expect(readers.toolbar[0].onOpenInVSCode()).rejects.toThrow("Restart GitGui");
  });

  it.each([false, true])("opens a scoped editor for unmerged files in the changes view (large: %s)", (largeScreen) => {
    const file = { path: "conflicted.ts" };
    const store = { ...model(largeScreen), snapshot: {}, selectedFile: file, activeConflict: file,
      sidebarStateKey: "a:same", client: {}, changesSelected: true };
    component = mount(Harness, { target: document.body, props: { component: RepositoryPage, initialProps: { store } } });
    flushSync();
    expect(readers.conflict).toHaveLength(1);
    expect(readers.conflict[0].path).toBe(file.path);
    expect(readers.diff).toHaveLength(0);
    component.update({ store: { ...store, sidebarStateKey: "b:same" } });
    flushSync();
    expect(readers.conflict).toHaveLength(2);
    component.update({ store: { ...store, activeConflict: undefined } });
    flushSync();
    expect(readers.diff).toHaveLength(1);
  });

  it.each([false, true])("passes replacement generations to both mounted detail readers (large: %s)", (largeScreen) => {
    const store = { ...model(largeScreen), snapshot: {}, selectedCommit: { hash: "commit" }, selectedFile: { path: "file.ts" },
      client: {}, selectedStash: null, changesSelected: false, comparingCommitToWorkingTree: true, reconcileComparisonFiles: vi.fn() };
    component = mount(Harness, { target: document.body, props: { component: RepositoryPage, initialProps: { store } } });
    flushSync();
    expect(readers.details).toHaveLength(1); expect(readers.diff).toHaveLength(1);
    expect(readers.details[0].environmentGeneration).toBe(1); expect(readers.diff[0].environmentGeneration).toBe(1);
    component.update({ store: { ...store, activeEnvironmentGeneration: 2 } }); flushSync();
    expect(readers.details[0].environmentGeneration).toBe(2); expect(readers.diff[0].environmentGeneration).toBe(2);
    expect(readers.details).toHaveLength(1); expect(readers.diff).toHaveLength(1);
    expect(document.body.textContent).not.toContain("Environment offline");
    const files = [{ path: "file.ts", status: "D", originalPath: null }];
    readers.details[0].onComparisonFiles("commit", files);
    expect(store.reconcileComparisonFiles).toHaveBeenCalledExactlyOnceWith("commit", files);
    expect(readers.toolbar).toHaveLength(0);
    if (largeScreen) expect(document.querySelectorAll(".resizable-pane")[1].childElementCount).toBe(0);
    component.update({ store: { ...store, snapshot: null } });
    flushSync();
    expect(document.body.textContent).toContain("Loading repository…");
    expect(document.querySelector(".resizable-pane, .compact-workspace")).toBeNull();
    component.update({ store });
    flushSync();
    expect(readers.details).toHaveLength(2);
    expect(readers.diff).toHaveLength(2);
  });
});
