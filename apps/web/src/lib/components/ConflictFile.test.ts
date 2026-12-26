// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { fromStore, writable } from "svelte/store";
import type { GitConflictReview } from "@gitgui/contracts";
import { choose, conflictButton, findButton as button } from "./__tests__/pierre-actions";
import Harness from "./Component.test-harness.svelte";
import ConflictFile from "./ConflictFile.svelte";

vi.mock("@lucide/svelte", () => ({
  Check: () => {}, ChevronDown: () => {}, ChevronUp: () => {}, GitMerge: () => {}, Undo2: () => {}, X: () => {},
}));

let component: { update(value: Record<string, unknown>): void };
afterEach(async () => {
  await unmount(component);
  document.body.replaceChildren();
});

const review: GitConflictReview = {
  revision: "new", base: "initial\n", ours: "a\n", theirs: "b\n", worktree: "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> topic\n",
  hasOurs: true, hasTheirs: true, binary: false, markerSize: 7,
};

function setup(reviewConflict: ReturnType<typeof vi.fn>, conflictDraft?: { revision: string; value: string }) {
  const draft = fromStore(writable<typeof conflictDraft>(conflictDraft));
  const generation = fromStore(writable(1));
  const disconnected = fromStore(writable(false));
  const workspace = fromStore(writable({ fileContentRevisions: { repo: { file: 0 }, other: { file: 0 } } }));
  const snapshot = fromStore(writable({ status: {
    headOid: "tip", currentBranch: "main",
    changedFiles: [{ path: "file", indexStatus: "U", worktreeStatus: "U", originalPath: null }],
  } }));
  const store = {
    client: { reviewConflict }, activeRepositoryId: "repo",
    get activeEnvironmentGeneration() { return generation.current; },
    get repositoryDisconnected() { return disconnected.current; },
    get workspaceState() { return workspace.current; },
    get snapshot() { return snapshot.current; },
    get activeConflict() { return snapshot.current.status.changedFiles[0]; },
    integrationState: { kind: "merge" }, gitActionPending: false, get conflictDraft() { return draft.current; },
    editConflict: vi.fn((_path: string, revision: string, value: string) => { draft.current = { revision, value }; }),
    clearConflictDraft: vi.fn(() => { draft.current = undefined; }),
    resolveConflict: vi.fn(), closeDiff: vi.fn(),
  };
  component = mount(Harness, { target: document.body, props: { component: ConflictFile, initialProps: { store, path: "file" } } });
  flushSync();
  return { store, generation, disconnected, workspace, snapshot };
}

describe("loading a conflicted file", () => {
  it("ignores an older session's reply and submits the edited result with the displayed revision", async () => {
    let finish!: (value: GitConflictReview) => void;
    const read = vi.fn().mockReturnValueOnce(new Promise<GitConflictReview>((resolve) => { finish = resolve; })).mockResolvedValue(review);
    const { store, generation } = setup(read);
    expect(read.mock.calls[0][0]).toEqual({ repositoryId: "repo", filePath: "file" });
    generation.current = 2;
    flushSync();
    expect(read.mock.calls[0][1].aborted).toBe(true);
    await vi.waitFor(() => expect(conflictButton("both")).toBeTruthy());
    finish({ ...review, revision: "old", worktree: "wrong" });
    await Promise.resolve();
    flushSync();
    await choose("both");
    flushSync();
    expect(store.editConflict).toHaveBeenCalledWith("file", "new", "a\nb\n");
    expect(read).toHaveBeenCalledTimes(2);
    button("Stage resolution")!.click();
    expect(store.resolveConflict).toHaveBeenCalledExactlyOnceWith("file", "new", "edited", "a\nb\n");
  });

  it("leaves a draft editable across unrelated publications but rechecks a changed file", async () => {
    const read = vi.fn().mockResolvedValue(review);
    const { workspace, snapshot } = setup(read);
    await vi.waitFor(() => expect(button("Result")).toBeDefined());
    button("Result")!.click();
    flushSync();
    const editor = document.querySelector("textarea")!;
    editor.focus();
    editor.value = "draft";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();

    workspace.current = { fileContentRevisions: { repo: { file: 0 }, other: { file: 1 } } };
    snapshot.current = structuredClone(snapshot.current);
    flushSync();
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0][1].aborted).toBe(false);
    expect(document.activeElement).toBe(editor);
    expect(editor.readOnly).toBe(false);
    expect(editor.value).toBe("draft");

    workspace.current = { fileContentRevisions: { repo: { file: 1 }, other: { file: 1 } } };
    flushSync();
    expect(read.mock.calls[0][1].aborted).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(editor.readOnly).toBe(true);
    await vi.waitFor(() => expect(editor.readOnly).toBe(false));
    expect(editor.value).toBe("draft");
  });

  it("rechecks the conflict when its status changes or the same session reconnects", () => {
    const read = vi.fn(() => new Promise<GitConflictReview>(() => {}));
    const { snapshot, disconnected } = setup(read);
    const { status } = snapshot.current;
    snapshot.current = { status: { ...status, changedFiles: [{ ...status.changedFiles[0], worktreeStatus: "D" }] } };
    flushSync();
    expect(read).toHaveBeenCalledTimes(2);
    disconnected.current = true;
    flushSync();
    expect(read).toHaveBeenCalledTimes(2);
    disconnected.current = false;
    flushSync();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("keeps a stale draft available to copy across a failed read and retry", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("Cannot read")).mockResolvedValue(review);
    const { store } = setup(read, { revision: "old", value: "private draft" });
    await vi.waitFor(() => expect(button("Retry")).toBeDefined());
    button("Retry")!.click();
    await vi.waitFor(() => expect(button("Discard draft and reload")).toBeDefined());
    const draft = document.querySelector("textarea")!;
    expect(draft.readOnly).toBe(true);
    expect(draft.value).toBe("private draft");
    expect(button("Stage resolution")).toBeUndefined();
    button("Discard draft and reload")!.click();
    flushSync();
    await vi.waitFor(() => expect(conflictButton("both")).toBeTruthy());
    expect(store.resolveConflict).not.toHaveBeenCalled();
  });
});
