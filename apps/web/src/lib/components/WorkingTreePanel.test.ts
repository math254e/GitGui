// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, tick, unmount } from "svelte";
import Harness from "./Component.test-harness.svelte";
import DiscardChangesDialog from "./DiscardChangesDialog.svelte";
import WorkingTreePanel from "./WorkingTreePanel.svelte";

vi.mock("@lucide/svelte", () => ({
  Check: () => {}, LoaderCircle: () => {}, Trash2: () => {}, Plus: () => {}, Minus: () => {},
}));

let component: { update(value: Record<string, unknown>): void };
afterEach(async () => {
  await unmount(component);
  document.body.replaceChildren();
});

const snapshot = (...codes: string[]) => ({
  status: {
    currentBranch: "main", headOid: "tip",
    changedFiles: codes.map(([indexStatus, worktreeStatus], i) => ({
      path: `file-${i}`, indexStatus, worktreeStatus, originalPath: null,
    })),
  },
});
const draft = {
  amendMode: false, amendHead: null,
  normal: { summary: " Add changes ", description: "Notes" },
  amend: { summary: "Rewrite", description: "" },
};
const button = (label: string) => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
const commit = () => document.querySelector<HTMLButtonElement>("form button")!;
function treeRows(action = "Stage") {
  const tree = document.querySelector(`[aria-label="${action} files"]`)!.firstElementChild!.shadowRoot!;
  return [...tree.querySelectorAll<HTMLElement>('[role="treeitem"]')];
}

function setup(...codes: string[]) {
  const handlers = {
    onCommit: vi.fn(), onDiscardPaths: vi.fn(), onSelectFile: vi.fn(),
    onStageFile: vi.fn(), onStagePaths: vi.fn(), onStageAll: vi.fn(),
    onUnstageFile: vi.fn(), onUnstagePaths: vi.fn(), onUnstageAll: vi.fn(),
    onSelectionPathsChange: vi.fn((selectedPaths: string[], selectedPathsSource: string) =>
      component.update({ selectedPaths, selectedPathsSource })),
  };
  component = mount(Harness, { target: document.body, props: { component: WorkingTreePanel, initialProps: {
    snapshot: snapshot(...codes), draft, canStageAllAndCommit: true, ...handlers,
    selectedPaths: [], selectedPathsSource: "workingTree",
    amendInfo: { headOid: "tip", blockedReason: null, summary: "Rewrite", description: "" },
    onDraftChange: vi.fn(), onAmendToggle: vi.fn(),
  } } });
  flushSync();
  return handlers;
}

describe("working tree actions", () => {
  it("requires explicit consent before including unstaged and untracked files", () => {
    const { onCommit } = setup(".M", "??");
    expect(commit().textContent).toContain("Stage all & commit");
    expect(commit().type).toBe("button");
    expect(document.body.textContent).toContain("1 untracked");
    document.querySelector("form")!.dispatchEvent(new SubmitEvent("submit", { cancelable: true }));
    expect(onCommit).not.toHaveBeenCalled();
    commit().click();
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({ summary: "Add changes", description: "Notes", amend: false, stageAll: true });
    component.update({ canStageAllAndCommit: false });
    flushSync();
    expect(commit().disabled).toBe(true);
    expect(commit().textContent).toContain("Commit staged files");
  });

  it("never adds unstaged changes to partial commits or message-only amendments", () => {
    const { onCommit } = setup("MM", "??");
    commit().click();
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({ summary: "Add changes", description: "Notes", amend: false });
    component.update({ snapshot: snapshot(".M"), draft: { ...draft, amendMode: true, amendHead: "tip" } });
    flushSync();
    commit().click();
    expect(onCommit).toHaveBeenLastCalledWith({ summary: "Rewrite", description: "", amend: true, expectedHead: "tip" });
  });

  it("keeps conflict resolution explicit even with other staged files", () => {
    const { onStageFile } = setup("AA", "DD", "UU", "M.");
    expect(document.body.textContent).toContain("3 conflicts");
    expect(button("Stage all changes").disabled).toBe(true);
    expect(button("Discard all unstaged changes").disabled).toBe(true);
    expect(commit().disabled).toBe(true);
    expect(button("Unstage file-0")).toBeNull();
    button("Stage resolution for file-0").click();
    expect(onStageFile).toHaveBeenCalledWith(expect.objectContaining({ path: "file-0" }));
  });

  it("directs an active merge or rebase to Continue without replacing the commit draft", () => {
    setup("M.");
    component.update({ integrationPending: true });
    flushSync();
    expect(document.querySelector("form")).toBeNull();
    expect(document.body.textContent).toContain("Continue in the Git graph");
    component.update({ integrationPending: false });
    flushSync();
    expect(document.querySelector<HTMLInputElement>("#commit-summary")?.value).toBe(draft.normal.summary);
  });

  it("reviews only the current selection or all unstaged files when selection is clear", () => {
    const { onDiscardPaths } = setup("MM", "??", "M.");
    component.update({ selectedPaths: ["file-1"] });
    flushSync();
    button("Discard selected changes").click();
    expect(onDiscardPaths).toHaveBeenCalledWith(["file-1"]);
    component.update({ selectedPaths: [] });
    flushSync();
    button("Discard all unstaged changes").click();
    expect(onDiscardPaths).toHaveBeenLastCalledWith(["file-0", "file-1"]);
  });

  it.each([
    ["Stage", "workingTree", "Stage selected changes"],
    ["Unstage", "staged", "Unstage selected files"],
  ])("keeps %s limited to the selected path when an earlier file appears", async (action, source, label) => {
    const code = action === "Stage" ? ".M" : "M.";
    const handlers = setup(code, code);
    const selected = treeRows(action)[1];
    selected.click();
    await tick();
    expect(handlers.onSelectFile).toHaveBeenCalledExactlyOnceWith(
      { path: "file-1", originalPath: null, status: code }, source,
    );
    const next = snapshot(code, code);
    next.status.changedFiles.unshift({ ...next.status.changedFiles[0], path: "a" });
    component.update({ snapshot: next });
    await tick();
    expect(handlers.onSelectionPathsChange).toHaveBeenCalledExactlyOnceWith(["file-1"], source);
    const selectedRows = treeRows(action).filter((row) => row.getAttribute("aria-selected") === "true");
    expect(selectedRows.map((row) => row.getAttribute("aria-label"))).toEqual(["file-1"]);
    expect(handlers.onSelectFile).toHaveBeenCalledOnce();
    if (action === "Stage") {
      button("Discard selected changes").click();
      expect(handlers.onDiscardPaths).toHaveBeenCalledExactlyOnceWith(["file-1"]);
    }
    button(label).click();
    const apply = action === "Stage" ? handlers.onStagePaths : handlers.onUnstagePaths;
    expect(apply).toHaveBeenCalledExactlyOnceWith(["file-1"]);
    expect(handlers.onSelectionPathsChange).toHaveBeenLastCalledWith([], source);
    expect(handlers.onStageAll).not.toHaveBeenCalled();
    expect(handlers.onUnstageAll).not.toHaveBeenCalled();
  });

  it("keeps overlapping staged and unstaged rows scoped to their own section", async () => {
    const handlers = setup("MM");
    component.update({ selectedPaths: ["file-0"], selectedPathsSource: "staged" });
    await tick();
    expect(treeRows("Stage")[0].getAttribute("aria-selected")).toBe("false");
    expect(treeRows("Unstage")[0].getAttribute("aria-selected")).toBe("true");
    button("Stage file-0").click();
    expect(handlers.onStageFile).toHaveBeenCalledExactlyOnceWith(snapshot("MM").status.changedFiles[0]);
    expect(handlers.onSelectionPathsChange).not.toHaveBeenCalled();
    button("Unstage file-0").click();
    expect(handlers.onUnstageFile).toHaveBeenCalledExactlyOnceWith(snapshot("MM").status.changedFiles[0]);
    expect(handlers.onSelectionPathsChange).toHaveBeenCalledExactlyOnceWith([], "staged");
  });

  it("uses only surviving paths after a partial refresh and still accepts the next user selection", async () => {
    const handlers = setup(".M", ".M", ".M");
    component.update({ selectedPaths: ["file-0", "file-2"] });
    await tick();
    const next = snapshot(".M", ".M", ".M");
    next.status.changedFiles.shift();
    component.update({ snapshot: next });
    await tick();
    expect(handlers.onSelectionPathsChange).not.toHaveBeenCalled();
    button("Discard selected changes").click();
    expect(handlers.onDiscardPaths).toHaveBeenCalledExactlyOnceWith(["file-2"]);
    treeRows()[0].click();
    await tick();
    expect(handlers.onSelectionPathsChange).toHaveBeenCalledExactlyOnceWith(["file-1"], "workingTree");
    button("Stage selected changes").click();
    expect(handlers.onStagePaths).toHaveBeenCalledExactlyOnceWith(["file-1"]);
  });

  it("announces Git paths and conflicts on refreshed rows and retains the original path on activation", async () => {
    const { onSelectFile } = setup(".M");
    expect(treeRows()[0].getAttribute("aria-label")).toBe("file-0");
    const file = { path: "src/git.ts", originalPath: "old.ts", indexStatus: "U", worktreeStatus: "U" };
    component.update({ snapshot: { status: { changedFiles: [file] } } });
    await vi.waitFor(() => expect(treeRows()[0].getAttribute("aria-label")).toBe("Conflict · src/git.ts"));
    const row = treeRows()[0];
    expect(row.querySelector('[data-item-section="decoration"]')?.textContent).toBe("Conflict · src/git.ts");
    expect(row.closest('[data-file-tree-colored-icons="true"]')).not.toBeNull();
    expect(row.querySelector('[data-icon-token="typescript"]')).not.toBeNull();
    row.click();
    expect(onSelectFile).toHaveBeenCalledExactlyOnceWith(
      { path: "src/git.ts", originalPath: "old.ts", status: "UU" }, "workingTree",
    );
    component.update({ snapshot: { status: { changedFiles: [{ ...file, indexStatus: ".", worktreeStatus: "M" }] } } });
    await vi.waitFor(() => expect(treeRows()[0].getAttribute("aria-label")).toBe("src/git.ts"));
    expect(treeRows()[0].querySelector('[data-item-section="decoration"]')?.textContent).toBe("src/git.ts");
  });

  it("labels new conflict rows as they scroll into the virtualized viewport", async () => {
    const codes = Array<string>(80).fill(".M");
    codes[50] = "UU";
    setup(...codes);
    const conflict = () => treeRows().find((row) => row.textContent?.includes("Conflict · file-50"));
    expect(conflict()).toBeUndefined();
    const scroll = treeRows()[0].closest<HTMLElement>("[data-file-tree-virtualized-scroll]")!;
    scroll.scrollTop = 48 * 28;
    scroll.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(conflict()?.getAttribute("aria-label")).toBe("Conflict · file-50"));
  });

  it("uses the unstaged selection or the clicked singleton for keyboard and pointer discard", async () => {
    const { onDiscardPaths } = setup("MM", "??", ".M");
    component.update({ selectedPaths: ["file-0", "file-1"] });
    await tick();
    const menuItem = () => document.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
    const keyboard = new KeyboardEvent("keydown", {
      key: "F10", shiftKey: true, bubbles: true, composed: true, cancelable: true,
    });
    treeRows()[0].dispatchEvent(keyboard);
    expect(keyboard.defaultPrevented).toBe(true);
    expect(menuItem().textContent).toBe("Discard selected");
    menuItem().click();
    await tick();
    expect(onDiscardPaths).toHaveBeenCalledExactlyOnceWith(["file-0", "file-1"]);
    const pointer = new MouseEvent("contextmenu", { bubbles: true, composed: true, cancelable: true });
    treeRows()[2].dispatchEvent(pointer);
    expect(pointer.defaultPrevented).toBe(true);
    expect(menuItem().textContent).toBe("Discard changes");
    menuItem().click();
    await tick();
    expect(onDiscardPaths).toHaveBeenLastCalledWith(["file-2"]);
  });

  it("focuses Cancel and allows dismissal while a discard preview is pending", async () => {
    const onCancel = vi.fn(() => component.update({ open: false }));
    const onConfirm = vi.fn();
    component = mount(Harness, { target: document.body, props: {
      component: DiscardChangesDialog, initialProps: { open: true, files: [], loading: true, onCancel, onConfirm },
    } });
    flushSync();
    await tick();
    const [cancel, confirm] = document.querySelectorAll<HTMLButtonElement>("dialog button");
    expect(document.activeElement).toBe(cancel);
    expect(confirm.disabled).toBe(true);
    cancel.click();
    await tick();
    expect(document.querySelector("dialog")?.open).toBe(false);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("honors the queue and busy guards and keeps bulk actions available for collapsed sections", async () => {
    const handlers = setup("MM");
    component.update({ stageQueueWaiting: true });
    await tick();
    expect(button("Stage all changes").disabled).toBe(true);
    expect(button("Unstage all files").disabled).toBe(true);
    expect(button("Discard all unstaged changes").disabled).toBe(true);
    expect(commit().disabled).toBe(true);
    component.update({ stageQueueWaiting: false, commitPending: true });
    await tick();
    expect(commit().disabled).toBe(true);
    component.update({ commitPending: false, disabled: true });
    await tick();
    expect(button("Stage all changes").disabled).toBe(true);
    expect(button("Discard all unstaged changes").disabled).toBe(true);
    expect(commit().disabled).toBe(true);
    component.update({ disabled: false });
    document.querySelector<HTMLButtonElement>('[aria-controls="unstaged-files-list"]')!.click();
    await tick();
    expect(document.getElementById("unstaged-files-list")).toBeNull();
    expect(document.getElementById("staged-files-list")).not.toBeNull();
    button("Stage all changes").click();
    button("Unstage all files").click();
    expect(handlers.onStageAll).toHaveBeenCalledOnce();
    expect(handlers.onUnstageAll).toHaveBeenCalledOnce();
    expect(handlers.onStagePaths).not.toHaveBeenCalled();
    expect(handlers.onUnstagePaths).not.toHaveBeenCalled();
  });
});
