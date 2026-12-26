// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount, type ComponentProps } from "svelte";
import type { CommitRef, GitIntegrationState, RepositorySnapshot } from "@gitgui/contracts";
import type { ContextMenuItem } from "$lib/contextMenu";
import GitGraph from "./GitGraph.svelte";
import Harness from "./Component.test-harness.svelte";

const menu = vi.hoisted(() => ({ show: vi.fn(async (_items: readonly ContextMenuItem[]) => "continue"), dismiss: vi.fn() }));
vi.mock("$lib/contextMenu", () => ({ showContextMenu: menu.show, dismissContextMenu: menu.dismiss }));
vi.mock("@lucide/svelte", () => ({ Cloud: () => {}, Monitor: () => {}, Tag: () => {} }));

let component: ReturnType<typeof mount> | undefined;
afterEach(async () => {
  if (component) await unmount(component);
  component = undefined;
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const hash = "a".repeat(40);

function singleRow(refs: CommitRef[] = [], message = "Commit"): RepositorySnapshot {
  return {
    info: { path: "/repo", root: "/repo" },
    status: { currentBranch: "main", headOid: "b".repeat(40), ahead: 0, behind: 0, changedFiles: [] },
    commits: [{ hash, parents: [], author: "Author", timestamp: 1, message }], refs, stashes: [], worktrees: [],
    graph: { commits: [{ hash, row: 1, lane: 0 }], edges: [], headLane: 0, width: 1 },
  };
}

function graphProps(snapshot: RepositorySnapshot) {
  return {
    snapshot, repositoryId: "repo", getRestoredScrollTop: () => 0, selectedCommit: null,
    changesSelected: false, scrollToCommit: null, onScrollTopChange: vi.fn(), onScrollCommandHandled: vi.fn(),
    onSelectChanges: vi.fn(), onSelectCommit: vi.fn(), onCompareCommitToWorkingTree: vi.fn(),
  };
}

function renderGraph(snapshot: RepositorySnapshot, overrides: Partial<ComponentProps<typeof GitGraph>> = {}) {
  component = mount(GitGraph, { target: document.body, props: { ...graphProps(snapshot), ...overrides } });
  flushSync();
}

function openCommitMenu(target = hash) {
  const row = document.querySelector<HTMLButtonElement>(`[data-commit-hash="${target}"]`);
  expect(row).not.toBeNull();
  row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  return menu.show.mock.calls[0][0];
}

function chooseAction(action: string) {
  menu.show.mockImplementationOnce((items) => {
    if (action.startsWith("checkout-")) {
      const checkout = items.find((item) => item.id === "checkout");
      expect(checkout).toMatchObject({ disabled: false });
      items = checkout?.children ?? [];
    }
    expect(items.find((item) => item.id === action)).toMatchObject({ disabled: false });
    return Promise.resolve(action);
  });
}

describe("history column resizing", () => {
  function refsColumn() {
    renderGraph(singleRow());
    const handle = document.querySelector<HTMLButtonElement>('[aria-label="Resize Refs column"]')!;
    const header = handle.parentElement!.parentElement!;
    return { handle, width: () => parseFloat(header.style.gridTemplateColumns) };
  }

  function pointer(target: EventTarget, type: string, clientX: number, pointerId = 7) {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX, pointerId }));
    flushSync();
  }

  it("uses in-memory widths when access to storage is denied", () => {
    vi.stubGlobal("localStorage", undefined);
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("blocked"); } });
    const { handle, width } = refsColumn();
    expect(width()).toBe(118);
    pointer(handle, "pointerdown", 10);
    pointer(window, "pointermove", 30);
    pointer(window, "pointerup", 30);
    pointer(window, "pointermove", 80);
    expect(width()).toBe(138);
  });

  it("uses default widths if a malformed setting cannot be removed", () => {
    const removeItem = vi.fn(() => { throw new Error("blocked"); });
    vi.stubGlobal("localStorage", { getItem: () => "{", removeItem });
    expect(refsColumn().width()).toBe(118);
    expect(removeItem).toHaveBeenCalledExactlyOnceWith("gitgui.historyColumns.v1");
  });

  it("restores widths and ends a drag even if saving fails", () => {
    const setItem = vi.fn(() => { throw new Error("quota"); });
    vi.stubGlobal("localStorage", { getItem: () => '{"branch":170}', setItem });
    const { handle, width } = refsColumn();
    expect(width()).toBe(170);
    pointer(handle, "pointerdown", 10);
    pointer(window, "pointermove", 30);
    pointer(window, "pointerup", 30);
    pointer(window, "pointermove", 80);
    expect(width()).toBe(190);
    expect(setItem).toHaveBeenCalledOnce();
  });

  it("cancels without saving, then tracks only the next drag's pointer", () => {
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem });
    const { handle, width } = refsColumn();
    pointer(handle, "pointerdown", 10);
    pointer(window, "pointermove", 30);
    const beforeCancel = width();
    pointer(window, "pointercancel", 30);
    pointer(window, "pointermove", 80);
    pointer(window, "pointerup", 80);
    expect(width()).toBe(beforeCancel);
    expect(setItem).not.toHaveBeenCalled();
    pointer(handle, "pointerdown", 10);
    pointer(window, "pointermove", 50, 8);
    pointer(window, "pointerup", 50, 8);
    expect(width()).toBe(beforeCancel);
    pointer(window, "pointermove", 20);
    pointer(window, "pointerup", 20);
    expect(setItem).toHaveBeenCalledExactlyOnceWith("gitgui.historyColumns.v1",
      JSON.stringify({ branch: beforeCancel + 10, graph: 92, message: 520 }));
  });

  it("does not save a destroyed graph's widths on a later release", async () => {
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem });
    const { handle } = refsColumn();
    pointer(handle, "pointerdown", 10);
    pointer(window, "pointermove", 30);
    await unmount(component!);
    component = undefined;
    pointer(window, "pointerup", 30);
    expect(setItem).not.toHaveBeenCalled();
  });
});

it("orders history by graph row and shows the nearest named descendant at a fork", () => {
  const topic = "b".repeat(40), root = "c".repeat(40);
  const snapshot = singleRow([
    { name: "refs/heads/main", shortName: "main", refType: "localBranch", target: hash },
    { name: "refs/tags/v1", shortName: "v1", refType: "tag", target: hash },
    { name: "refs/remotes/origin/topic", shortName: "origin/topic", refType: "remoteBranch", target: topic },
  ]);
  snapshot.status.headOid = hash;
  snapshot.commits = [
    { hash, parents: [root], author: "Author", timestamp: 3, message: "Main" },
    { hash: topic, parents: [root], author: "Author", timestamp: 2, message: "Topic" },
    { hash: root, parents: [], author: "Author", timestamp: 1, message: "Root" },
  ];
  snapshot.graph.width = 2;
  snapshot.graph.commits = [{ hash: root, row: 3, lane: 0 }, { hash, row: 1, lane: 0 }, { hash: topic, row: 2, lane: 1 }];
  renderGraph(snapshot);
  const rows = [...document.querySelectorAll<HTMLButtonElement>("[data-commit-hash]")];
  expect(rows.map((row) => row.dataset.commitHash)).toEqual([hash, topic, root]);
  expect(rows[0].querySelector("[data-tag]")?.getAttribute("title")).toBe("Tag: v1");
  expect(rows[1].querySelector("[data-branch-ref]")?.getAttribute("title")).toBe("refs/remotes/origin/topic");
  rows[2].dispatchEvent(new PointerEvent("pointerenter"));
  flushSync();
  expect(rows[2].querySelector(".border-dashed")?.textContent?.trim()).toBe("topic");
  expect(rows[2].querySelector("[data-branch-ref], [data-tag]")).toBeNull();
  rows[2].dispatchEvent(new PointerEvent("pointerleave"));
  flushSync();
  expect(rows[2].querySelector(".border-dashed")).toBeNull();
});

describe("integration recovery in the graph", () => {
  it.each(["checkout-commit", "checkout-branch:refs/remotes/origin/topic"])("routes %s to the selected graph target", async (action) => {
    const remote = { name: "refs/remotes/origin/topic", shortName: "origin/topic", refType: "remoteBranch" as const, target: hash };
    const snapshot = singleRow([remote]);
    const onCheckoutCommit = vi.fn(), onCheckoutRemoteBranch = vi.fn();
    chooseAction(action);
    renderGraph(snapshot, {
      canCheckoutCommit: true, canCheckoutRemoteBranch: true, onCheckoutCommit, onCheckoutRemoteBranch,
    });
    openCommitMenu();
    if (action === "checkout-commit") await vi.waitFor(() => expect(onCheckoutCommit).toHaveBeenCalledWith(snapshot.commits[0]));
    else await vi.waitFor(() => expect(onCheckoutRemoteBranch).toHaveBeenCalledWith(remote));
  });
  it.each([
    ["merge-commit", "merge"],
    ["rebase-commit", "rebase"],
    ["checkout-branch:refs/heads/topic", "checkout"],
    ["pull", "pull"],
    ["push", "push"],
  ] as const)("routes %s to the selected branch", async (menuAction, operation) => {
    const branch = { name: "refs/heads/topic", shortName: "topic", refType: "localBranch" as const, target: hash };
    const onIntegrateBranch = vi.fn(), onSwitchBranch = vi.fn(), onPullBranch = vi.fn(), onPushBranch = vi.fn();
    chooseAction(menuAction);
    renderGraph(singleRow([branch]), {
      canIntegrate: true, canRebase: true, canSwitchBranch: true, canPullOtherBranch: true, canPushOtherBranch: true,
      onIntegrateBranch, onSwitchBranch, onPullBranch, onPushBranch,
    });
    openCommitMenu();
    if (operation === "merge" || operation === "rebase") await vi.waitFor(() => expect(onIntegrateBranch).toHaveBeenCalledWith(branch, operation));
    else if (operation === "checkout") await vi.waitFor(() => expect(onSwitchBranch).toHaveBeenCalledWith("topic"));
    else if (operation === "pull") await vi.waitFor(() => expect(onPullBranch).toHaveBeenCalledWith(branch));
    else await vi.waitFor(() => expect(onPushBranch).toHaveBeenCalledWith(branch));
  });

  it.each([
    ["rebase-commit", "rebase"], ["cherry-pick", "cherryPick"], ["revert", "revert"],
  ])("routes %s to a commit without a branch", async (itemId, action) => {
    const snapshot = singleRow([], "Older commit");
    const [commit] = snapshot.commits;
    const onRebaseCommit = vi.fn(), onApplyCommit = vi.fn();
    chooseAction(itemId);
    renderGraph(snapshot, { canIntegrate: true, canRebase: true, onRebaseCommit, onApplyCommit });
    openCommitMenu();
    if (action === "rebase") {
      await vi.waitFor(() => expect(onRebaseCommit).toHaveBeenCalledExactlyOnceWith(commit));
      expect(onApplyCommit).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(onApplyCommit).toHaveBeenCalledExactlyOnceWith(commit, action));
      expect(onRebaseCommit).not.toHaveBeenCalled();
    }
  });

  it("hides integration actions on older commits shown on the current branch", () => {
    const head = "a".repeat(40), old = "b".repeat(40);
    const commits = [
      { hash: head, parents: [old], author: "Author", timestamp: 2, message: "Head" },
      { hash: old, parents: [], author: "Author", timestamp: 1, message: "Older commit" },
    ];
    const snapshot: RepositorySnapshot = {
      info: { path: "/repo", root: "/repo" },
      status: { currentBranch: "main", headOid: head, ahead: 0, behind: 0, changedFiles: [] },
      commits, refs: [{ name: "refs/heads/main", shortName: "main", refType: "localBranch", target: head }], stashes: [], worktrees: [],
      graph: { commits: [{ hash: head, row: 1, lane: 0 }, { hash: old, row: 2, lane: 0 }], edges: [], headLane: 0, width: 1 },
    };
    renderGraph(snapshot, { canIntegrate: true, canRebase: true, onRebaseCommit: vi.fn() });
    const items = openCommitMenu(old);
    expect(items.some((item) => ["merge-commit", "rebase-commit", "interactive-rebase", "squash"].includes(item.id))).toBe(false);
  });

  it("shows branch actions directly and disables integration when the branch is ambiguous", () => {
    const snapshot = singleRow([
      { name: "refs/heads/main", shortName: "main", refType: "localBranch", target: hash },
      { name: "refs/heads/topic", shortName: "topic", refType: "localBranch", target: hash },
    ]);
    renderGraph(snapshot, { canIntegrate: true, canRebase: true, onRebaseCommit: vi.fn() });
    const items = openCommitMenu();
    expect(items.find((item) => item.id === "rebase-commit")).toMatchObject({ label: "Rebase main onto selected branch", disabled: true });
    expect(items.filter((item) => item.id.startsWith("rename:")).map((item) => item.label)).toEqual(["Rename main…", "Rename topic…"]);
    expect(items.find((item) => item.id === "delete:refs/heads/topic")).toBeDefined();
  });

  function renderOperation(integrationState: GitIntegrationState, editor = true, statusReady = true) {
    const snapshot: RepositorySnapshot = {
      info: { path: "/repo", root: "/repo" },
      status: { currentBranch: null, headOid: "a".repeat(40), ahead: 0, behind: 0,
        changedFiles: statusReady ? integrationState.unresolvedPaths.map((path) => ({
          path, originalPath: null, indexStatus: "U", worktreeStatus: "U",
        })) : [] },
      commits: [], refs: [], stashes: [], worktrees: [], graph: { commits: [], edges: [], headLane: null, width: 1 },
    };
    const onRecovery = vi.fn(), onResolveConflicts = vi.fn(), onSelectChanges = vi.fn();
    const harness = mount(Harness, { target: document.body, props: { component: GitGraph, initialProps: {
      ...graphProps(snapshot), onSelectChanges,
      integrationState, canRecoverIntegration: true, onResolveConflicts: editor ? onResolveConflicts : undefined,
      onIntegrationRecovery: onRecovery,
    } } });
    component = harness;
    flushSync();
    const row = document.querySelector<HTMLButtonElement>("[data-working-tree]")!;
    const button = (label: string) => [...row.closest("li")!.querySelectorAll("button")].find((item) =>
      (item.getAttribute("aria-label") ?? item.textContent?.trim()) === label);
    return { row, button, update: harness.update, onRecovery, onResolveConflicts, onSelectChanges };
  }

  it("reveals the merge when changes are selected and preserves later history scrolling", async () => {
    const { row, update } = renderOperation({ kind: "merge", unresolvedPaths: ["one"] });
    await Promise.resolve();
    const viewport = row.closest("ol")!.parentElement!;
    viewport.scrollTop = 320;
    update({ changesSelected: true });
    flushSync();
    expect(viewport.scrollTop).toBe(0);
    viewport.scrollTop = 180;
    update({ integrationState: { kind: "merge", unresolvedPaths: ["one"] } });
    flushSync();
    expect(viewport.scrollTop).toBe(180);
  });

  it("opens the editor or changes from a single merge row and disables continue", () => {
    const { row, button, onResolveConflicts, onSelectChanges } = renderOperation({ kind: "merge", unresolvedPaths: ["a", "b"] });
    expect(row.textContent).toContain("Merge in progress");
    expect(row.textContent).toContain("2 unresolved files");
    button("Resolve conflicts")!.click();
    expect(onResolveConflicts).toHaveBeenCalledOnce();
    expect(onSelectChanges).not.toHaveBeenCalled();
    row.click();
    expect(onSelectChanges).toHaveBeenCalledOnce();
    expect(button("Continue merge")).toBeUndefined();
    menu.show.mockResolvedValueOnce("");
    button("Merge actions")!.click();
    expect(menu.show.mock.calls[0][0]).toMatchObject([{ id: "continue", disabled: true }, { id: "abort" }]);
  });

  it("waits for unmerged index entries before opening the editor", () => {
    const { button, onResolveConflicts } = renderOperation({ kind: "merge", unresolvedPaths: ["one"] }, true, false);
    expect(button("Resolve conflicts")!.disabled).toBe(true);
    button("Resolve conflicts")!.click();
    expect(onResolveConflicts).not.toHaveBeenCalled();
  });

  it("links to files without offering recovery for an unknown operation on an older server", () => {
    const { row, button, onSelectChanges } = renderOperation({ kind: "unknown", unresolvedPaths: ["a"] }, false);
    expect(row.textContent).toContain("Unresolved conflicts");
    expect(row.closest("li")!.querySelector("[aria-haspopup]")).toBeNull();
    button("View files")!.click();
    expect(onSelectChanges).toHaveBeenCalledOnce();
  });

  it.each([["merge", "Merge"], ["cherryPick", "Cherry-pick"], ["revert", "Revert"]] as const)(
    "offers continue and abort without skip for a resolved %s", async (kind, name) => {
      const { button, onRecovery } = renderOperation({ kind, unresolvedPaths: [] });
      button(`Continue ${name.toLowerCase()}`)!.click();
      expect(onRecovery).toHaveBeenCalledExactlyOnceWith("continue");
      menu.show.mockResolvedValueOnce("abort");
      button(`${name} actions`)!.click();
      await vi.waitFor(() => expect(onRecovery).toHaveBeenLastCalledWith("abort"));
      expect(menu.show.mock.calls[0][0]).toMatchObject([{ id: "continue", disabled: false }, { id: "abort" }]);
    },
  );

  it("keeps a keyboard-accessible rebase context menu even with a clean detached worktree", async () => {
    const { row, onRecovery } = renderOperation({ kind: "rebase", unresolvedPaths: [] });
    expect(row?.textContent).toContain("Rebase in progress");
    row!.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true }));
    await vi.waitFor(() => expect(onRecovery).toHaveBeenCalledWith("continue"));
    expect(menu.show.mock.calls[0][0].map((item) => item.id)).toEqual(["continue", "skip", "abort"]);
  });
});
