// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, tick, unmount } from "svelte";
import type { CommitFile } from "@gitgui/contracts";
import Harness from "./Component.test-harness.svelte";
import CommitFilesTree from "./CommitFilesTree.svelte";

let component: { update(value: Record<string, unknown>): void };
afterEach(async () => {
  await unmount(component);
  document.body.replaceChildren();
});

const file = (path: string, status = "M", originalPath: string | null = null): CommitFile =>
  ({ path, status, originalPath });

function setup(files: CommitFile[], selectedFile: CommitFile | null = null) {
  const onSelectFile = vi.fn();
  component = mount(Harness, { target: document.body, props: {
    component: CommitFilesTree, initialProps: { files, selectedFile, onSelectFile },
  } });
  flushSync();
  const shadow = document.querySelector('[aria-label="Changed files"]')!.shadowRoot!;
  const rows = () => [...shadow.querySelectorAll<HTMLElement>('[role="treeitem"]')];
  const row = (path: string) => rows().find((item) => item.dataset.itemPath === path);
  return { onSelectFile, rows, row };
}

describe("commit file tree", () => {
  it.each([false, true])("preserves file and directory replacements in either order (child first %s)", async (childFirst) => {
    const parent = file("a", "D");
    const child = file("a/b", "A");
    const files = childFirst ? [child, parent] : [parent, child];
    const { rows, row, onSelectFile } = setup([...files, file("a (file)"), file("a (file 2)/c")], child);
    await tick();
    expect(row(child.path)?.getAttribute("aria-selected")).toBe("true");
    expect(row("a (file)")).toBeDefined();
    expect(row("a (file 2)/c")).toBeDefined();
    const deleted = rows().find((item) => item.dataset.itemGitStatus === "deleted")!;
    expect(deleted.dataset.itemType).toBe("file");
    deleted.click();
    await tick();
    expect(onSelectFile).toHaveBeenCalledExactlyOnceWith(parent);
    row(child.path)!.click();
    expect(onSelectFile).toHaveBeenLastCalledWith(child);
  });

  it("keeps a renamed file selected as the same path becomes a directory and back", async () => {
    const renamed = file("src/a", "R100", "before/a");
    const { rows, row, onSelectFile } = setup([renamed], renamed);
    component.update({ files: [renamed, file("src/a/b", "D")] });
    await tick();
    const selected = rows().filter((item) => item.getAttribute("aria-selected") === "true");
    expect(selected).toHaveLength(1);
    expect(selected[0].dataset.itemGitStatus).toBe("renamed");
    expect(row("src/a/b")).toBeDefined();
    expect(onSelectFile).not.toHaveBeenCalled();
    row("src/a/b")!.click();
    selected[0].click();
    expect(onSelectFile).toHaveBeenLastCalledWith(renamed);
    component.update({ files: [renamed] });
    await tick();
    expect(row("src/a")?.getAttribute("aria-selected")).toBe("true");
    expect(onSelectFile).toHaveBeenCalledTimes(2);
  });

  it("keeps collapsed folders closed while updating an open folder and adding a new one", async () => {
    const files = [file("d/a"), file("e/b")];
    const { row } = setup(files);
    row("d/")!.click();
    await tick();
    expect(row("d/a")).toBeUndefined();
    component.update({ files: [...files, file("d/nested/new"), file("e/c"), file("f/new")] });
    await tick();
    expect(row("d/")?.getAttribute("aria-expanded")).toBe("false");
    expect(row("d/a")).toBeUndefined();
    expect(row("d/nested/new")).toBeUndefined();
    expect(row("e/c")).toBeDefined();
    expect(row("f/new")).toBeDefined();
  });
});
