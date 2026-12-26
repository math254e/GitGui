// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, tick, unmount } from "svelte";
import Harness from "./Component.test-harness.svelte";
import DeleteBranchDialog from "./DeleteBranchDialog.svelte";
import DeleteTagDialog from "./DeleteTagDialog.svelte";
import GitNameDialog from "./GitNameDialog.svelte";
import RemoveWorktreeDialog from "./RemoveWorktreeDialog.svelte";
import StashReviewDialog from "./StashReviewDialog.svelte";

vi.mock("@lucide/svelte", () => ({ X: () => {} }));

let component: ReturnType<typeof mount> | undefined;
afterEach(async () => {
  if (component) await unmount(component);
  component = undefined;
  document.body.replaceChildren();
});

function button(label: string) {
  return [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)!;
}

function description(dialog: HTMLDialogElement) {
  return dialog.getAttribute("aria-describedby")!.split(" ").map((id) => document.getElementById(id)!.textContent).join(" ");
}

describe("repository dialogs", () => {
  it.each([
    { view: DeleteBranchDialog, props: { branchName: "topic", force: false }, force: { force: true }, confirm: "Delete branch", forced: "Delete anyway" },
    { view: RemoveWorktreeDialog, props: { path: "/checkout", branch: "topic", deleteBranch: true, forceBranchDeletion: false },
      force: { forceBranchDeletion: true }, confirm: "Remove and delete branch", forced: "Remove and delete anyway" },
  ])("returns focus to Cancel and describes the unmerged commits before $forced", async ({ view, props, force, confirm, forced }) => {
    const onConfirm = vi.fn();
    const harness = mount(Harness, { target: document.body, props: { component: view, initialProps: {
      ...props, open: true, loading: false, error: "", onCancel: vi.fn(), onConfirm,
    } } });
    component = harness;
    flushSync();
    await tick();
    const dialog = document.querySelector("dialog")!;
    expect(document.activeElement).toBe(button("Cancel"));
    expect(description(dialog)).not.toContain("Unmerged commits");
    button(confirm).focus();
    harness.update(force);
    flushSync();
    await tick();
    expect(description(dialog)).toContain("Unmerged commits may become difficult to recover.");
    expect(description(dialog)).toContain("a worktree pointing to a deleted branch");
    expect(document.activeElement).toBe(button("Cancel"));
    button(forced).click();
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("preserves the worktree stash option and blocks changes while removing", () => {
    const onStashChange = vi.fn();
    const harness = mount(Harness, { target: document.body, props: { component: RemoveWorktreeDialog, initialProps: {
      open: true, path: "/checkout", branch: "topic", deleteBranch: false, forceBranchDeletion: false, canStash: true,
      onStashChange, loading: false, error: "", onCancel: vi.fn(), onConfirm: vi.fn(),
    } } });
    component = harness;
    flushSync();
    const dialog = document.querySelector("dialog")!;
    expect(description(dialog)).toBe("/checkout");
    const stash = dialog.querySelector<HTMLInputElement>('[type="checkbox"]')!;
    stash.click();
    expect(onStashChange).toHaveBeenCalledExactlyOnceWith(true);
    harness.update({ stashBefore: true, loading: true });
    flushSync();
    expect(stash.disabled).toBe(true);
    expect(dialog.textContent).toContain("Removal stops if Git finds ignored files");
    expect(button("Removing…").disabled).toBe(true);
  });

  it("keeps a pending tag deletion modal and lets the user cancel after failure", async () => {
    const onCancel = vi.fn(), onConfirm = vi.fn();
    const harness = mount(Harness, { target: document.body, props: { component: DeleteTagDialog, initialProps: {
      open: false, tagName: "v1", loading: false, error: "", onCancel, onConfirm,
    } } });
    component = harness;
    flushSync();
    const dialog = document.querySelector("dialog")!;
    expect(dialog.open).toBe(false);
    harness.update({ open: true });
    flushSync();
    await tick();
    expect(dialog.open).toBe(true);
    expect(description(dialog)).toBe("v1");
    expect(document.activeElement).toBe(button("Cancel"));
    button("Delete tag").click();
    expect(onConfirm).toHaveBeenCalledOnce();
    harness.update({ loading: true });
    flushSync();
    const event = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(button("Deleting…").disabled).toBe(true);
    expect(button("Cancel").disabled).toBe(true);
    const close = dialog.querySelector<HTMLButtonElement>('[aria-label="Close delete tag dialog"]')!;
    expect(close.disabled).toBe(true);
    expect(onCancel).not.toHaveBeenCalled();
    harness.update({ loading: false, error: "Tag changed" });
    flushSync();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("Tag changed");
    close.click();
    expect(onCancel).toHaveBeenCalledOnce();
    harness.update({ open: false });
    flushSync();
    expect(dialog.open).toBe(false);
  });

  it("selects the branch name after the persistent dialog opens", async () => {
    component = mount(GitNameDialog, { target: document.body, props: {
      open: true, kind: "renameBranch", value: "topic", onValueChange: vi.fn(), onSubmit: vi.fn(), onCancel: vi.fn(),
    } });
    flushSync();
    await tick();
    const input = document.querySelector("input")!;
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
  });

  it("focuses Cancel ahead of the optional stash message and restores the opener", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const onCancel = vi.fn(), onSubmit = vi.fn();
    component = mount(StashReviewDialog, { target: document.body, props: {
      review: { action: "selected", source: "staged", paths: ["file"], context: { environmentId: "env", repositoryId: "repo" } },
      onCancel, onSubmit,
    } });
    flushSync();
    await Promise.resolve();
    expect(document.querySelector("input")).not.toBeNull();
    expect(document.activeElement).toBe(button("Cancel"));
    button("Cancel").click();
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    await unmount(component);
    component = undefined;
    await Promise.resolve();
    expect(document.activeElement).toBe(opener);
  });
});
