// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import type { CommitFileDiff, CommitInfo, GitHunkPreview, RepositorySnapshot } from "@gitgui/contracts";
import Harness from "./Component.test-harness.svelte";
import CommitDetailsPanel from "./CommitDetailsPanel.svelte";
import CommitFileDiffViewer from "./CommitFileDiffViewer.svelte";
import { parseDiffInWorker } from "$lib/diff/parser";

vi.mock("@lucide/svelte", () => ({ CalendarDays: () => {}, FilePenLine: () => {}, GitBranch: () => {}, GitCommitHorizontal: () => {}, Minus: () => {}, Pencil: () => {}, Plus: () => {}, UserRound: () => {}, X: () => {} }));
vi.mock("@pierre/trees", () => ({ FileTree: class {
  render() {}
  resetPaths() {}
  setGitStatus() {}
  cleanUp() {}
  getVisibleCount() { return 0; }
  getVisibleRows() { return []; }
  getSelectedPaths() { return []; }
} }));
vi.mock("$lib/theme/useTheme", () => ({ themeStore: {
  getSnapshot: () => ({ resolvedAppearance: "light" }), subscribe: () => () => {},
} }));
const parseReady = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("$lib/diff/parser", () => ({ parseDiffInWorker: vi.fn(async () => {
  await parseReady();
  return { durationMs: 0, metadata: {
    cacheKey: "parsed", hunks: [{ additionCount: 1, additionStart: 1, deletionCount: 1, deletionStart: 1 }],
  } };
}) }));
const renderer = vi.hoisted(() => ({
  acquire: vi.fn(() => Promise.resolve()), release: vi.fn(), setup: vi.fn(), setOptions: vi.fn(), setItems: vi.fn(), cleanUp: vi.fn(),
}));
vi.mock("$lib/diff/renderer", () => {
  const library = {
    getLineAnnotationName: () => "hunk",
    CodeView: class {
      host!: HTMLElement;
      options!: { onPostRender: (node: HTMLElement) => void };
      setup(host: HTMLElement) { this.host = host; renderer.setup(host); }
      setOptions(options: typeof this.options) { this.options = options; renderer.setOptions(options); }
      setItems(items: Array<{ annotations?: unknown[] }>) {
        renderer.setItems(items);
        this.host.replaceChildren();
        if (items[0]?.annotations?.length) {
          const node = document.createElement("div");
          node.attachShadow({ mode: "open" }).innerHTML = '<slot name="hunk"></slot>';
          this.host.append(node);
          this.options.onPostRender(node);
        }
      }
      cleanUp() { renderer.cleanUp(); }
    },
  };
  return { acquireDiffRenderer: () => ({
    release: renderer.release,
    ready: renderer.acquire().then(() => ({ workers: {}, library })),
  }) };
});

const commit: CommitInfo = { hash: "commit", parents: ["parent"], author: "A", timestamp: 0, message: "Selected commit" };
const snapshot: RepositorySnapshot = { info: { path: "/repo", root: "/repo" }, status: {
  currentBranch: "main", headOid: "commit", ahead: 0, behind: 0, changedFiles: [],
}, commits: [commit], refs: [], stashes: [], worktrees: [], graph: { commits: [], edges: [], headLane: null, width: 1 } };
const diff: CommitFileDiff = { originalPath: "file.ts", modifiedPath: "file.ts", originalContent: "old\n", modifiedContent: "new\n", patch: "patch", isBinary: false, message: null };
const preview: GitHunkPreview = { filePath: "file.ts", staged: false, revision: "review", patch: "patch", hunks: [{ id: 0, header: "@@ -1 +1 @@", patch: "patch" }], unavailableReason: null };
let component: ReturnType<typeof mount> | undefined;
beforeEach(() => { vi.clearAllMocks(); vi.spyOn(console, "debug").mockImplementation(() => {}); });
afterEach(async () => { await closeReader(); document.body.replaceChildren(); vi.restoreAllMocks(); });
const settle = async () => { await Promise.resolve(); flushSync(); };
async function closeReader() {
  if (component) await unmount(component);
  component = undefined;
}

function mountReader(reader: typeof CommitFileDiffViewer | typeof CommitDetailsPanel, props: Record<string, unknown>) {
  const harness = mount(Harness, { target: document.body, props: { component: reader, initialProps: {
    repositoryId: "same", snapshot, selectedCommit: commit, environmentGeneration: 1, ...props,
  } } });
  component = harness;
  flushSync();
  return harness;
}

function mountDetails(client: Record<string, unknown>, props: Record<string, unknown> = {}) {
  return mountReader(CommitDetailsPanel, { client, selectedFile: null, onSelectFile() {}, ...props });
}

function mountDiff(reads: Record<string, unknown>, props: Record<string, unknown> = {}) {
  return mountReader(CommitFileDiffViewer, {
    client: { serverWelcome: { environment_id: "a" }, ...reads },
    diffSource: "commit", selectedFile: { path: "file.ts", status: "M" }, onClose() {}, ...props,
  });
}

describe("file viewer startup", () => {
  it("shares one pending renderer when a failed file read is retried", async () => {
    const startup = Promise.withResolvers<void>();
    renderer.acquire.mockReturnValueOnce(startup.promise);
    const read = vi.fn().mockRejectedValueOnce({ message: "Read failed", details: { stderr: "  unavailable\n" } })
      .mockResolvedValue({ diff });
    mountDiff({ getCommitFileDiff: read });
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Read failed unavailable");
    document.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    expect(renderer.acquire).toHaveBeenCalledOnce();
    expect(renderer.setup).not.toHaveBeenCalled();

    startup.resolve();
    await vi.waitFor(() => {
      flushSync();
      expect(renderer.setItems).toHaveBeenLastCalledWith([expect.objectContaining({ type: "diff" })]);
    });
    expect(renderer.setup).toHaveBeenCalledOnce();
    expect(renderer.release).not.toHaveBeenCalled();
    await closeReader();
    expect(renderer.cleanUp).toHaveBeenCalledOnce();
    expect(renderer.release).toHaveBeenCalledOnce();
  });

  it("releases a failed renderer and starts a fresh one on Retry", async () => {
    renderer.acquire.mockRejectedValueOnce(new Error("Worker startup failed"));
    mountDiff({ getCommitFileDiff: async () => ({ diff }) });
    await vi.waitFor(() => { flushSync(); expect(document.body.textContent).toContain("Worker startup failed"); });
    expect(renderer.release).toHaveBeenCalledOnce();
    document.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
    await vi.waitFor(() => {
      flushSync();
      expect(renderer.setItems).toHaveBeenLastCalledWith([expect.objectContaining({ type: "diff" })]);
    });
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(renderer.acquire).toHaveBeenCalledTimes(2);
    await closeReader();
    expect(renderer.release).toHaveBeenCalledTimes(2);
    expect(renderer.cleanUp).toHaveBeenCalledOnce();
  });

  it("releases a pending renderer on unmount and skips late setup", async () => {
    const startup = Promise.withResolvers<void>();
    renderer.acquire.mockReturnValueOnce(startup.promise);
    mountDiff({ getCommitFileDiff: async () => ({ diff }) });
    await closeReader();
    expect(renderer.release).toHaveBeenCalledOnce();
    startup.resolve();
    await settle();
    expect(renderer.setup).not.toHaveBeenCalled();
    expect(renderer.release).toHaveBeenCalledOnce();
  });
});

it("makes the collapsed context keyboard-accessible only on visible diff rows", async () => {
  mountDiff({ getCommitFileDiff: async () => ({ diff }) });
  document.querySelector<HTMLButtonElement>('[title="Show changes with nearby context"]')!.click();
  await vi.waitFor(() => {
    flushSync();
    expect(renderer.setOptions).toHaveBeenLastCalledWith(expect.objectContaining({ expandUnchanged: false, theme: "pierre-light" }));
  });
  const { onPostRender } = renderer.setOptions.mock.lastCall![0];
  const node = document.createElement("div");
  const shadow = node.attachShadow({ mode: "open" });
  const gutter = '<div data-gutter><div data-expand-index="0"><span data-unmodified-lines>12 lines</span></div></div>';
  for (const phase of ["mount", "update", "unmount"]) {
    shadow.innerHTML = gutter;
    onPostRender(node, null, phase);
    expect(Boolean(shadow.querySelector("button[data-unmodified-lines]"))).toBe(phase !== "unmount");
  }
});

it("stops resizing the commit message when the pointer gesture is cancelled", async () => {
  mountDetails({ getCommitFiles: async () => ({ files: [] }) });
  await settle();
  const slider = document.querySelector('[aria-label="Resize commit message"]')!;
  const height = () => Number(slider.getAttribute("aria-valuenow"));
  const start = height();
  slider.dispatchEvent(new PointerEvent("pointerdown", { clientY: 10, bubbles: true }));
  window.dispatchEvent(new PointerEvent("pointermove", { clientY: 30 }));
  flushSync();
  expect(height()).toBe(start + 20);
  window.dispatchEvent(new PointerEvent("pointercancel"));
  window.dispatchEvent(new PointerEvent("pointermove", { clientY: 60 }));
  flushSync();
  expect(height()).toBe(start + 20);
});

describe("detail reads across stable-client session replacement", () => {
  it.each([false, true])("retries the same commit files after cancellation (working-tree comparison: %s)", async (comparisonWithWorkingTree) => {
    const read = vi.fn().mockRejectedValueOnce(new Error("request_cancelled")).mockResolvedValue({ files: [] });
    const client = comparisonWithWorkingTree ? { getCommitWorkingTreeFiles: read } : { getCommitFiles: read };
    const onComparisonFiles = vi.fn();
    const panel = mountDetails(client, { comparisonWithWorkingTree, onComparisonFiles });
    await vi.waitFor(() => { flushSync(); expect(document.body.textContent).toContain("request_cancelled"); });
    expect(onComparisonFiles).not.toHaveBeenCalled();
    panel.update({ environmentGeneration: 2 }); flushSync();
    const emptyMessage = comparisonWithWorkingTree ? "No differences from the working tree" : "This commit does not list file changes";
    await vi.waitFor(() => { flushSync(); expect(document.body.textContent).toContain(emptyMessage); });
    expect(read).toHaveBeenCalledTimes(2);
    expect(onComparisonFiles).toHaveBeenCalledTimes(comparisonWithWorkingTree ? 1 : 0);
    if (comparisonWithWorkingTree) expect(onComparisonFiles).toHaveBeenCalledWith(commit.hash, []);
    expect(document.body.textContent).not.toContain("request_cancelled");
  });

  it("ignores late commit-file failures from the replaced session", async () => {
    const old = Promise.withResolvers<{ files: [] }>();
    const read = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue({ files: [] });
    const panel = mountDetails({ getCommitFiles: read });
    panel.update({ environmentGeneration: 2 }); flushSync(); await settle();
    old.reject(new Error("stale session")); await settle(); await settle();
    expect(read).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).not.toContain("stale session");
    expect(document.body.textContent).toContain("This commit does not list file changes");
  });

  it("retries the same file after cancellation and ignores a late old-session result", async () => {
    const old = Promise.withResolvers<{ diff: CommitFileDiff }>();
    const replacement = { ...diff, modifiedContent: "replacement session text\n" };
    const read = vi.fn().mockRejectedValueOnce(new Error("request_cancelled"))
      .mockReturnValueOnce(old.promise).mockResolvedValue({ diff: replacement });
    const viewer = mountDiff({ getCommitFileDiff: read });
    await vi.waitFor(() => { flushSync(); expect(document.body.textContent).toContain("request_cancelled"); });
    viewer.update({ environmentGeneration: 2 }); flushSync();
    const oldSignal = read.mock.calls[1][1] as AbortSignal;
    viewer.update({ environmentGeneration: 3 }); flushSync();
    await vi.waitFor(() => { flushSync(); expect(read).toHaveBeenCalledTimes(3); expect(document.body.textContent).not.toContain("Loading file"); });
    expect(oldSignal.aborted).toBe(true);
    old.resolve({ diff: { ...diff, isBinary: true, message: "stale binary" } }); await settle(); await settle();
    expect(document.body.textContent).not.toContain("request_cancelled");
    expect(document.body.textContent).not.toContain("stale binary");
    expect(parseDiffInWorker).toHaveBeenCalledWith(expect.objectContaining({ modifiedContent: replacement.modifiedContent }), expect.any(AbortSignal));
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps the replacement file loading when an aborted read rejects late", async () => {
    const old = Promise.withResolvers<{ diff: CommitFileDiff }>();
    const current = Promise.withResolvers<{ diff: CommitFileDiff }>();
    const read = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const viewer = mountDiff({ getCommitFileDiff: read });
    viewer.update({ environmentGeneration: 2 }); flushSync();
    old.reject(new Error("stale failure"));
    await settle();
    expect(document.body.textContent).toContain("Loading file");
    current.resolve({ diff: { ...diff, isBinary: true } });
    await settle();
    expect(document.body.textContent).toContain("Binary file");
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it.each(["success", "failure"])("ignores an aborted preview's late %s", async (outcome) => {
    const old = Promise.withResolvers<GitHunkPreview>();
    const review = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue(preview);
    const apply = vi.fn();
    const viewer = mountDiff({ getWorkingTreeFileDiff: async () => ({ diff }), getHunkPreview: review },
      { diffSource: "workingTree", selectedCommit: null, onApplyHunks: apply });
    await settle();
    const signal = review.mock.calls[0][1] as AbortSignal;
    viewer.update({ contentRevision: 1 }); flushSync();
    const action = () => document.querySelector<HTMLButtonElement>('[aria-label="Stage hunk 1"]');
    await vi.waitFor(() => { flushSync(); expect(action()?.disabled).toBe(false); });
    expect(signal.aborted).toBe(true);
    if (outcome === "success") old.resolve({ ...preview, revision: "stale" });
    else old.reject(new Error("stale failure"));
    await settle(); await settle();
    expect(document.body.textContent).not.toContain("stale failure");
    action()!.click();
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ revision: preview.revision }));
  });

  it("invalidates old hunk controls until the replacement session reviews identical text", async () => {
    const nextReview = Promise.withResolvers<GitHunkPreview>();
    const review = vi.fn().mockResolvedValueOnce(preview).mockReturnValueOnce(nextReview.promise);
    const apply = vi.fn();
    const viewer = mountDiff({ getWorkingTreeFileDiff: async () => ({ diff }), getHunkPreview: review },
      { diffSource: "workingTree", selectedCommit: null, onApplyHunks: apply });
    await vi.waitFor(() => { flushSync(); expect(document.querySelector<HTMLButtonElement>('[aria-label="Stage hunk 1"]')?.disabled).toBe(false); });
    const oldAction = document.querySelector<HTMLButtonElement>('[aria-label="Stage hunk 1"]')!;
    const checkbox = document.querySelector<HTMLInputElement>('[aria-label="Select hunk 1"]')!;
    checkbox.checked = true; checkbox.dispatchEvent(new Event("change")); flushSync();
    expect(document.body.textContent).toContain("1 hunk selected");
    viewer.update({ environmentGeneration: 2 }); flushSync();
    oldAction.click();
    expect(apply).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("1 hunk selected");
    await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(2));
    nextReview.resolve({ ...preview, revision: "replacement-review" });
    await vi.waitFor(() => { flushSync(); expect(document.querySelector<HTMLButtonElement>('[aria-label="Stage hunk 1"]')?.disabled).toBe(false); });
    oldAction.click(); expect(apply).not.toHaveBeenCalled();
    document.querySelector<HTMLButtonElement>('[aria-label="Stage hunk 1"]')!.click();
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ revision: "replacement-review", repositoryId: "same", hunkIds: [0] }));
  });
});

describe("working tree comparison revalidation", () => {
  it.each([false, true])("reloads only mutable file lists (working-tree comparison: %s)", async (comparisonWithWorkingTree) => {
    const read = vi.fn().mockResolvedValueOnce({ files: [] })
      .mockResolvedValue({ files: [{ path: "file.ts", status: "M" }] });
    const client = comparisonWithWorkingTree ? { getCommitWorkingTreeFiles: read } : { getCommitFiles: read };
    const panel = mountDetails(client, { comparisonWithWorkingTree });
    await settle();
    expect(read).toHaveBeenCalledOnce();

    panel.update({ snapshot: { ...snapshot, status: { ...snapshot.status } } });
    flushSync();
    if (comparisonWithWorkingTree) {
      await vi.waitFor(() => {
        flushSync();
        expect(document.querySelector('[aria-label="Changed files summary"]')?.textContent).toContain("1 modified");
      });
      expect(read).toHaveBeenCalledTimes(2);
    } else {
      expect(read).toHaveBeenCalledOnce();
    }
  });

  it("publishes only current comparison files, including status changes and vanished paths", async () => {
    const original = { path: "file.ts", originalPath: null, status: "M" };
    const deleted = { ...original, status: "D" };
    const stale = Promise.withResolvers<{ files: typeof original[] }>();
    const unmounted = Promise.withResolvers<{ files: typeof original[] }>();
    const read = vi.fn().mockResolvedValueOnce({ files: [original] }).mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ files: [deleted] }).mockResolvedValueOnce({ files: [] }).mockReturnValueOnce(unmounted.promise);
    const onComparisonFiles = vi.fn();
    const panel = mountDetails({ getCommitWorkingTreeFiles: read }, { comparisonWithWorkingTree: true, onComparisonFiles });
    const refresh = () => {
      panel.update({ snapshot: { ...snapshot, status: { ...snapshot.status } } });
      flushSync();
    };
    await settle();
    refresh();
    refresh(); await settle();
    stale.resolve({ files: [original] }); await settle();
    expect(document.querySelector('[aria-label="Changed files summary"]')?.textContent).toContain("1 deleted");
    refresh(); await settle();
    refresh(); await closeReader();
    unmounted.resolve({ files: [original] }); await settle();
    expect(read).toHaveBeenCalledTimes(5);
    expect(onComparisonFiles.mock.calls).toEqual([[commit.hash, [original]], [commit.hash, [deleted]], [commit.hash, []]]);
  });

  it("displays the original contents in File mode when the comparison changes to deleted", async () => {
    const read = vi.fn().mockResolvedValueOnce({ diff }).mockResolvedValue({ diff: { ...diff, modifiedContent: "" } });
    const viewer = mountDiff({ getCommitWorkingTreeFileDiff: read }, { diffSource: "commitWorkingTree" });
    document.querySelector<HTMLButtonElement>('[title="Read the full file contents"]')!.click();
    await vi.waitFor(() => {
      flushSync();
      expect(renderer.setItems).toHaveBeenLastCalledWith([expect.objectContaining({ file: expect.objectContaining({ contents: diff.modifiedContent }) })]);
    });
    viewer.update({ selectedFile: { path: "file.ts", status: "D" } }); flushSync();
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("Original file");
    expect(renderer.setItems).toHaveBeenLastCalledWith([expect.objectContaining({ file: expect.objectContaining({ contents: diff.originalContent }) })]);
  });

  it("preserves expanded text prefixes and focus on an unchanged large-file response", async () => {
    const omitted = { ...diff, originalContent: "", modifiedContent: "", omittedContent: {
      reason: "Too many lines", maxBytesPerSide: 65536, maxLinesPerSide: 500, maxLineBytes: 8192,
      originalPreview: "old", modifiedPreview: "new",
    } };
    const read = vi.fn(async () => ({ diff: structuredClone(omitted) }));
    const viewer = mountDiff({ getCommitWorkingTreeFileDiff: read }, { diffSource: "commitWorkingTree" });
    await settle();
    const details = document.querySelector("details")!;
    details.open = true;
    const prefix = details.querySelector("pre")!;
    prefix.focus();
    prefix.scrollTop = 42;
    viewer.update({ contentRevision: 1 }); flushSync();
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    expect(document.querySelector("details")?.open).toBe(true);
    expect(document.activeElement).toBe(prefix);
    expect(prefix.scrollTop).toBe(42);
  });

  it("keeps the previous display and records no render while a refreshed diff is parsing", async () => {
    const refreshed = Promise.withResolvers<{ diff: CommitFileDiff }>();
    const read = vi.fn().mockResolvedValueOnce({ diff }).mockReturnValueOnce(refreshed.promise);
    const viewer = mountDiff({ getCommitWorkingTreeFileDiff: read }, { diffSource: "commitWorkingTree" });
    await vi.waitFor(() => {
      flushSync();
      expect(renderer.setItems).toHaveBeenLastCalledWith([expect.objectContaining({ type: "diff" })]);
    });
    viewer.update({ contentRevision: 1 }); flushSync();
    // Let the harness finish processing the prop update before the new text arrives.
    await settle(); await settle();
    const parsing = Promise.withResolvers<void>();
    parseReady.mockReturnValueOnce(parsing.promise);
    renderer.setItems.mockClear();
    const diagnostics = vi.mocked(console.debug).mockClear();
    refreshed.resolve({ diff: { ...diff, modifiedContent: "edited" } });
    await settle();
    expect(parseDiffInWorker).toHaveBeenLastCalledWith(expect.objectContaining({ modifiedContent: "edited" }), expect.any(AbortSignal));
    expect(renderer.setItems).not.toHaveBeenCalled();
    expect(diagnostics).not.toHaveBeenCalled();
    parsing.resolve();
    await vi.waitFor(() => { flushSync(); expect(renderer.setItems).toHaveBeenCalledOnce(); });
    expect(diagnostics.mock.calls.map(([, sample]) => sample.phase)).toEqual(["parse", "render"]);
  });

  it("reloads the open comparison diff when Git status letters stay the same", async () => {
    const first = { ...diff, modifiedContent: "first working tree edit\n" };
    const second = { ...diff, modifiedContent: "second working tree edit\n" };
    const read = vi.fn().mockResolvedValueOnce({ diff: first }).mockResolvedValueOnce({ diff: second });
    const viewer = mountDiff({ getCommitWorkingTreeFileDiff: read }, { diffSource: "commitWorkingTree" });
    await vi.waitFor(() => {
      flushSync();
      expect(parseDiffInWorker).toHaveBeenCalledWith(expect.objectContaining({ modifiedContent: first.modifiedContent }), expect.any(AbortSignal));
    });

    viewer.update({ snapshot: { ...snapshot, status: { ...snapshot.status } } });
    await vi.waitFor(() => {
      flushSync();
      expect(parseDiffInWorker).toHaveBeenCalledWith(expect.objectContaining({ modifiedContent: second.modifiedContent }), expect.any(AbortSignal));
    });
    expect(read).toHaveBeenCalledTimes(2);
  });
});
