// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import DeletedBranches from "./DeletedBranches.svelte";
import Harness from "./Component.test-harness.svelte";

const saved = { name: "topic/æ", target: "a".repeat(40), deletedAtMs: 1700000000000, worktreePaths: [] };
let view: ReturnType<typeof mount> | undefined;
afterEach(async () => {
  if (view) await unmount(view);
  document.body.replaceChildren();
});

describe("deleted branches", () => {
  it("expands for a late checkout and restores the exact record ahead of ordinary entries", () => {
    const onRestoreBranch = vi.fn();
    const harness = mount(Harness, { target: document.body, props: { component: DeletedBranches,
      initialProps: { entries: [saved], canRestoreBranch: true, onRestoreBranch } } });
    view = harness;
    flushSync();
    expect(document.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
    const affected = { ...saved, name: "linked", worktreePaths: ["/work/linked"] };
    harness.update({ entries: [saved, affected] });
    flushSync();
    expect(document.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
    expect(document.body.textContent).toContain("Missing branch in /work/linked");
    const button = document.querySelector<HTMLButtonElement>("button[aria-label^=Restore]")!;
    expect(button.getAttribute("aria-label")).toBe("Restore linked at aaaaaaaa");
    button.click();
    expect(onRestoreBranch).toHaveBeenCalledExactlyOnceWith(affected);
  });

  it("keeps the recovery list readable without operate permission", () => {
    const onRestoreBranch = vi.fn();
    view = mount(DeletedBranches, { target: document.body, props: { entries: [saved], canRestoreBranch: false, onRestoreBranch } });
    flushSync();
    document.querySelector("button")!.click();
    flushSync();
    expect(document.body.textContent).toContain(saved.name);
    const button = document.querySelector<HTMLButtonElement>("button[aria-label^=Restore]")!;
    expect(button.disabled).toBe(true);
    button.click();
    expect(onRestoreBranch).not.toHaveBeenCalled();
  });
});
