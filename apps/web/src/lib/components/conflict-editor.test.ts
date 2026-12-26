// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, tick, unmount } from "svelte";
import type { GitConflictReview } from "@gitgui/contracts";
import { choose, conflictButton, findButton } from "./__tests__/pierre-actions";
import Harness from "./Component.test-harness.svelte";
import ConflictEditor from "./ConflictEditor.svelte";

vi.mock("@lucide/svelte", () => ({
  Check: () => {}, ChevronDown: () => {}, ChevronUp: () => {}, GitMerge: () => {}, Undo2: () => {}, X: () => {},
}));

let component: { update(value: Record<string, unknown>): void };
afterEach(async () => {
  await unmount(component);
  document.body.replaceChildren();
});

const first = "<<<<<<< HEAD\nours\n||||||| common\nbase\n=======\ntheirs\n>>>>>>> topic\n";
const second = "<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> topic\n";
const worktree = "before\n" + first + "middle\n" + second + "end\n";

function setup(overrides: Partial<GitConflictReview> = {}, operation = "merge") {
  const review = {
    revision: "id", base: "initial\n", ours: "a\n", theirs: "b\n", worktree,
    hasOurs: true, hasTheirs: true, binary: false, markerSize: 7, ...overrides,
  };
  const handlers = {
    onChange: vi.fn((value: string) => component.update({ value })),
    onResolve: vi.fn(), onClose: vi.fn(),
  };
  component = mount(Harness, { target: document.body, props: { component: ConflictEditor, initialProps: {
    review, filePath: "src/hello.ts", operation, value: review.worktree ?? "", disabled: false, ...handlers,
  } } });
  flushSync();
  return handlers;
}

function button(label: string) {
  const match = findButton(label);
  if (!match) throw new Error(`Missing button ${label}`);
  return match;
}

const editor = () => document.querySelector("textarea")!;
async function click(label: string) {
  button(label).click();
  flushSync();
  await tick();
}

describe("ConflictEditor", () => {
  it("navigates and reviews the ancestor, resolves out of order and stages only on request", async () => {
    const { onResolve, onClose } = setup();
    expect(document.body.textContent).toContain("Conflict 1 of 2");
    expect(button("Stage resolution").disabled).toBe(true);
    await click("Base");
    expect(document.querySelector("pre")?.textContent).toBe("base\n");
    await click("Whole file");
    await click("Base");
    expect(document.querySelector("pre")?.textContent).toBe("initial\n");
    await click("Show conflict base");
    expect(document.querySelector("pre")?.textContent).toBe("base\n");
    await click("Next conflict");
    expect(document.body.textContent).toContain("Conflict 2 of 2");
    await vi.waitFor(() => expect(conflictButton("incoming", 1)?.closest("[data-gitgui-active]")).toBeTruthy());
    await choose("incoming", 1);
    await click("Result");
    expect(editor().value).toBe("before\n" + first + "middle\nright\nend\n");
    await click("Conflict");
    await choose("current");
    expect(editor().value).toBe("before\nours\nmiddle\nright\nend\n");
    expect(button("Stage resolution").disabled).toBe(false);
    await click("Undo choice");
    await click("Result");
    expect(editor().value).toContain(first);
    await click("Conflict");
    await choose("both");
    expect(onResolve).not.toHaveBeenCalled();
    await click("Stage resolution");
    expect(onResolve).toHaveBeenCalledExactlyOnceWith("edited", "before\nours\ntheirs\nmiddle\nright\nend\n");
    await click("Close conflict editor");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("follows the caret into the second conflict and keeps the first block untouched", async () => {
    setup();
    await click("Result");
    const offset = editor().value.indexOf("right");
    editor().setSelectionRange(offset, offset);
    editor().dispatchEvent(new Event("pointerup", { bubbles: true }));
    flushSync();
    expect(document.body.textContent).toContain("Conflict 2 of 2");
    await click("Conflict");
    await choose("current", 1);
    await click("Result");
    expect(editor().value).toBe("before\n" + first + "middle\nleft\nend\n");
  });

  it("can restore the original conflict and undo that reset without writing to disk", async () => {
    const { onResolve } = setup();
    await click("Result");
    editor().value = "manual resolution";
    editor().dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    await click("Reset draft");
    await click("Result");
    expect(editor().value).toBe(worktree);
    expect(button("Stage resolution").disabled).toBe(true);
    await click("Undo reset");
    expect(editor().value).toBe("manual resolution");
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("keeps the original line endings around direct choices and manual edits", async () => {
    const { onResolve } = setup({ worktree: "first\r\n" + second + "end\n" });
    await choose("incoming");
    editor().value = "first\nright!\nend\n";
    editor().dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    await click("Stage resolution");
    expect(onResolve).toHaveBeenCalledExactlyOnceWith("edited", "first\r\nright!\nend\n");
  });

  it("stages an edited modify/delete result without converting its CR-only lines", async () => {
    const { onResolve } = setup({ hasTheirs: false, theirs: null, worktree: "first\rsecond\rlast" });
    expect(editor().value).toBe("first\nsecond\nlast");
    editor().value = "first\nsecond!\nlast";
    editor().dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    await click("Stage resolution");
    expect(onResolve).toHaveBeenCalledExactlyOnceWith("edited", "first\rsecond!\rlast");
  });

  it("keeps F7 and Shift+F7 working from the focused result", async () => {
    setup();
    await click("Result");
    const result = editor();
    result.focus();
    for (const [shiftKey, expected] of [[false, second], [false, first], [true, second]] as const) {
      const event = new KeyboardEvent("keydown", { key: "F7", shiftKey, bubbles: true, cancelable: true });
      document.activeElement!.dispatchEvent(event);
      await tick();
      expect(event.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(result);
      expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe(expected);
    }
  });

  it("supports keyboard navigation and manual edits using the original CRLF convention", async () => {
    const { onChange, onResolve } = setup({ worktree: worktree.replaceAll("\n", "\r\n") });
    button("Next conflict").dispatchEvent(new KeyboardEvent("keydown", { key: "F7", bubbles: true }));
    flushSync();
    expect(document.body.textContent).toContain("Conflict 2 of 2");
    await click("Edit block");
    expect(editor().value.slice(editor().selectionStart, editor().selectionEnd)).toBe(second);
    editor().value = "merged manually\n";
    editor().dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    expect(onChange).toHaveBeenLastCalledWith("merged manually\r\n");
    await click("Stage resolution");
    expect(onResolve).toHaveBeenCalledExactlyOnceWith("edited", "merged manually\r\n");
  });

  it.each([4, 7, 9])("preserves BOM, long diff3 ancestors and adjacent blocks at width %i", async (width) => {
    const start = "<".repeat(width) + " HEAD\r\n";
    const end = ">".repeat(width) + " topic\r\n";
    const separator = "=".repeat(width) + "\r\n";
    const extra = start + separator + "new\r\n" + end;
    const { onChange } = setup({ markerSize: width, worktree: "\uFEFF" + start + "a\r\n" + "|".repeat(width) +
      " base\r\n" + "base\r\n".repeat(20) + separator + "b\r\n" + end + extra + "tail" });
    await choose("both");
    expect(onChange).toHaveBeenLastCalledWith("\uFEFFa\r\nb\r\n" + extra + "tail");
    await choose("incoming");
    expect(onChange).toHaveBeenLastCalledWith("\uFEFFa\r\nb\r\nnew\r\ntail");
  });

  it("ignores actions from a disabled renderer", async () => {
    const { onChange } = setup();
    await vi.waitFor(() => expect(conflictButton("current")).toBeTruthy());
    component.update({ disabled: true });
    flushSync();
    await vi.waitFor(() => expect(conflictButton("current")?.disabled).toBe(true));
    conflictButton("current")!.click();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("makes collapsed context between distant conflicts keyboard accessible", async () => {
    setup({ worktree: first + "context\n".repeat(60) + second });
    await vi.waitFor(() => expect(conflictButton("current", 1)).toBeTruthy());
    const shadow = document.querySelector("diffs-container")!.shadowRoot!;
    const expand = shadow.querySelector<HTMLButtonElement>("[data-gutter] button[data-unmodified-lines]")!;
    expect(expand.tabIndex).toBe(0);
    expand.focus();
    expect(shadow.activeElement).toBe(expand);
    expand.click();
    await vi.waitFor(() => expect(shadow.querySelector("[data-gutter] button[data-unmodified-lines]")).toBeNull());
  });

  it("falls back to manual editing if Pierre cannot safely interpret a Git block", async () => {
    const { onChange } = setup({ worktree: "<<<<<<< HEAD\n=======\n>>>>>>> branch\n" });
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t display"));
    await click("Edit result");
    expect(editor().value).toContain("<<<<<<< HEAD");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("uses explicit rebase labels and requires a separate action to replace a file", async () => {
    const { onResolve } = setup({}, "rebase");
    await click("Whole file");
    expect(document.body.textContent).toContain("Rebased so far");
    expect(document.body.textContent).toContain("Replayed commit");
    await click("Choose Replayed commit file");
    expect(onResolve).not.toHaveBeenCalled();
    await click("Cancel");
    expect(editor().value).toBe(worktree);
    await click("Choose Rebased so far file");
    await click("Replace and stage");
    expect(onResolve).toHaveBeenCalledExactlyOnceWith("ours");
  });

  it.each([["Current", "ours"], ["Incoming", "theirs"]])("stages the binary %s side without inventing text", async (label, choice) => {
    const { onResolve } = setup({ worktree: null, base: null, binary: true, ours: null, theirs: null });
    expect(editor()).toBeNull();
    await click(`Choose ${label} file`);
    await click("Replace and stage");
    expect(onResolve).toHaveBeenCalledExactlyOnceWith(choice);
  });

  it("requires explicit confirmation before deleting a modify/delete conflict", async () => {
    const { onResolve } = setup({ hasOurs: false, ours: null, worktree: "changed" });
    await click("Choose deletion");
    expect(onResolve).not.toHaveBeenCalled();
    await click("Delete and stage");
    expect(onResolve).toHaveBeenCalledExactlyOnceWith("delete");
  });

  it("rejects malformed markers, and disables writing while a save is in progress", async () => {
    const { onResolve } = setup({ worktree: "<<<<<<<\u00a0HEAD\nbroken" });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Incomplete");
    expect(button("Stage resolution").disabled).toBe(true);
    component.update({ value: "manual", disabled: true });
    flushSync();
    expect(editor().readOnly).toBe(true);
    expect(button("Choose Current file").disabled).toBe(true);
    await click("Stage resolution");
    expect(onResolve).not.toHaveBeenCalled();
  });
});
