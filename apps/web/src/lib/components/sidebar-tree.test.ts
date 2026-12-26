// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushSync, mount, tick, unmount } from "svelte";
import type { CommitRef, WorktreeInfo } from "@gitgui/contracts";
import { dismissContextMenu, isContextMenuOpen } from "$lib/contextMenu";
import { graphRefKey } from "$lib/types/branch-visibility";
import BranchTree from "./BranchTree.svelte";
import WorktreeTree from "./WorktreeTree.svelte";
import Harness from "./Component.test-harness.svelte";

const hash = "a".repeat(40);
function branch(shortName: string): CommitRef {
  return { name: `refs/heads/${shortName}`, shortName, refType: "localBranch", target: hash };
}
function worktree(path: string, branch: string | null): WorktreeInfo {
  return { path, branch, headOid: hash, current: false, isMain: false };
}

let component: ReturnType<typeof mount> | undefined;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(async () => {
  if (component) await unmount(component);
  component = undefined;
  dismissContextMenu();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function setup(tree: typeof BranchTree | typeof WorktreeTree, props: Record<string, unknown>) {
  const harness = mount(Harness, { target: document.body, props: {
    component: tree, initialProps: { treeId: "sidebar-tree", ...props },
  } });
  component = harness;
  flushSync(); await tick();
  const host = document.querySelector<HTMLElement>('[role="group"]')!;
  const root = host.shadowRoot!;
  const file = (path: string) => root.querySelector<HTMLElement>(`[data-item-type="file"][data-item-path="${path}"]`)!;
  return { host, root, file, update: harness.update };
}

const eventOptions = { bubbles: true, composed: true, cancelable: true };
function press(element: HTMLElement, button = 0) {
  element.dispatchEvent(new PointerEvent("pointerdown", { ...eventOptions, button }));
}
function doubleClick(row: HTMLElement, button = 0) {
  row.querySelector('[data-item-section="content"]')!.dispatchEvent(new MouseEvent("dblclick", { ...eventOptions, button }));
}

it("shows and hides only toggleable siblings of the current branch and ignores secondary presses", async () => {
  const current = branch("feature/a"), sibling = branch("feature/b");
  const onToggleRefs = vi.fn();
  const { root, file, update } = await setup(BranchTree, {
    refs: [current, sibling], refType: "localBranch", currentBranch: current.shortName,
    visibleRefKeys: new Set([graphRefKey(current)]), onToggleRefs,
  });
  const folderEye = () => root.querySelector<HTMLElement>('[data-item-type="folder"] [data-item-section="decoration"] > span')!;
  const siblingEye = file(sibling.shortName).querySelector<HTMLElement>('[data-item-section="decoration"] > span')!;
  press(siblingEye, 2);
  press(folderEye(), 1);
  expect(onToggleRefs).not.toHaveBeenCalled();
  expect(folderEye().title).toBe("Show in graph");
  press(folderEye());
  expect(onToggleRefs).toHaveBeenCalledExactlyOnceWith([sibling], true);
  update({ visibleRefKeys: new Set([current, sibling].map(graphRefKey)) }); await tick();
  expect(folderEye().title).toBe("Hide from graph");
  press(folderEye());
  expect(onToggleRefs).toHaveBeenLastCalledWith([sibling], false);
  update({ refs: [current] }); await tick();
  expect(folderEye()).toBeNull();
});

it("keeps checkout protection independent from selecting branches at the same commit", async () => {
  const [current, busy, free] = ["main", "busy", "free"].map(branch);
  const first = worktree("/one", busy.shortName);
  const onSwitchBranch = vi.fn(), onSelectRef = vi.fn(), onRemoveWorktree = vi.fn();
  const { file } = await setup(BranchTree, {
    refs: [current, busy, free], refType: "localBranch", currentBranch: current.shortName,
    worktrees: [first, worktree("/two", busy.shortName), worktree("/three", null)],
    selectedCommitHash: hash, canSwitchBranch: true, canRemoveWorktree: true, onSwitchBranch, onSelectRef, onRemoveWorktree,
  });
  expect(onSelectRef).not.toHaveBeenCalled();
  file(free.shortName).querySelector('[data-item-section="content"]')!.dispatchEvent(new MouseEvent("click", eventOptions));
  expect(onSelectRef).toHaveBeenCalledExactlyOnceWith(free);
  doubleClick(file(current.shortName));
  doubleClick(file(busy.shortName));
  doubleClick(file(free.shortName), 2);
  doubleClick(file(free.shortName));
  expect(onSwitchBranch).toHaveBeenCalledExactlyOnceWith(free.shortName);
  file(busy.shortName).dispatchEvent(new MouseEvent("contextmenu", eventOptions));
  const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === label)!;
  expect(menuItem("Checkout branch").getAttribute("aria-disabled")).toBe("true");
  menuItem("Remove worktree…").click(); await tick();
  expect(onRemoveWorktree).toHaveBeenCalledExactlyOnceWith(first, false);
});

it("leaves native remote menus alone when there is no remote action", async () => {
  const remote = { ...branch("origin/main"), name: "refs/remotes/origin/main", refType: "remoteBranch" };
  const { file } = await setup(BranchTree, { refs: [remote], refType: "remoteBranch" });
  const row = file(remote.shortName);
  expect(row.dispatchEvent(new MouseEvent("contextmenu", eventOptions))).toBe(true);
  expect(row.dispatchEvent(new KeyboardEvent("keydown", { ...eventOptions, key: "ContextMenu" }))).toBe(true);
  expect(isContextMenuOpen()).toBe(false);
});

it("separates detached HEADs from real branch prefixes on mount and refresh", async () => {
  const real = worktree("/main", "detached");
  const trial = worktree("/one/trial", null), duplicate = worktree("/two/trial", null);
  const onSwitchWorktree = vi.fn();
  const { host, root, file, update } = await setup(WorktreeTree, { worktrees: [real, trial], onSwitchWorktree });
  expect(host.style.height).toBe("78px");
  doubleClick(file("detached"));
  doubleClick(file("detached-2/trial"));
  expect(onSwitchWorktree.mock.calls).toEqual([[real.path], [trial.path]]);
  const nested = worktree("/nested", "detached-2/trial");
  update({ worktrees: [trial, duplicate, nested, real] }); await tick();
  expect(host.style.height).toBe("156px");
  doubleClick(root.querySelector<HTMLElement>('[data-item-type="folder"]')!);
  doubleClick(file("detached-3/trial"), 2);
  doubleClick(file("detached-3/trial"));
  doubleClick(file("detached-3/trial (2)"));
  doubleClick(file(nested.branch!));
  expect(onSwitchWorktree.mock.calls.slice(2)).toEqual([[trial.path], [duplicate.path], [nested.path]]);
  update({ worktrees: [] }); await tick();
  expect(host.style.height).toBe("26px");
  expect(root.querySelector('[data-type="item"]')).toBeNull();
});
