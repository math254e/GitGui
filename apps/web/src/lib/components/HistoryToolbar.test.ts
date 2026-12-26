// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, tick, unmount } from "svelte";
import Harness from "./Component.test-harness.svelte";
import HistoryToolbar from "./HistoryToolbar.svelte";
import { dismissContextMenu } from "$lib/contextMenu";

vi.mock("@lucide/svelte", () => ({ Archive: () => {}, ArchiveRestore: () => {}, ArrowDownToLine: () => {}, Download: () => {}, LoaderCircle: () => {}, Upload: () => {}, FolderOpen: () => {}, ChevronDown: () => {} }));

let component: { update(value: Record<string, unknown>): void } | undefined;
afterEach(async () => {
  if (component) await unmount(component);
  component = undefined;
  dismissContextMenu();
  localStorage.clear();
  document.body.replaceChildren();
});

describe("repository open action", () => {
  it("reserves space for Open outside the scrollable actions and keeps Pop reachable", () => {
    const actions = [
      ["Fetch from remote", "fetch", vi.fn()],
      ["Pull from remote", "pull", vi.fn()],
      ["Push to remote", "push", vi.fn()],
      ["Manage branches", "switchBranch", vi.fn()],
      ["Stash changes", "stash", vi.fn()],
      ["Pop latest stash", "stashPop", vi.fn()],
    ] as const;
    component = mount(Harness, { target: document.body, props: { component: HistoryToolbar, initialProps: {
      onFetch: actions[0][2], onPull: actions[1][2], onPush: actions[2][2],
      onBranch: actions[3][2], onStash: actions[4][2], onPop: actions[5][2],
      onOpenInVSCode: vi.fn(), onOpenInExplorer: vi.fn(), canOpenRepositoryLocally: true,
    } } });
    flushSync();
    const toolbar = document.querySelector('[role="toolbar"]')!;
    const scroller = toolbar.querySelector(".overflow-x-auto")!;
    const open = toolbar.querySelector(".open-in-control")!.parentElement!;
    expect(scroller.nextElementSibling).toBe(open);
    expect(open.classList.contains("absolute")).toBe(false);
    expect(open.classList.contains("shrink-0")).toBe(true);
    const buttons = [...scroller.querySelectorAll("button")];
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual(actions.map(([name]) => name));
    expect(buttons[5].disabled).toBe(true);
    for (const [index, [, kind, handler]] of actions.entries()) {
      component.update({ canPop: true, pending: false, pendingKind: null });
      flushSync();
      buttons[index].click();
      expect(handler).toHaveBeenCalledOnce();
      component.update({ pending: true, pendingKind: kind });
      flushSync();
      expect(buttons.every((button) => button.disabled)).toBe(true);
      expect(buttons.filter((button) => button.getAttribute("aria-busy") === "true")).toEqual([buttons[index]]);
    }
    component.update({ pendingKind: "createBranch" });
    flushSync();
    expect(buttons[3].getAttribute("aria-busy")).toBe("true");
  });

  it("opens the chosen app and remembers it separately for each repository", async () => {
    const vscode = vi.fn().mockResolvedValue(undefined);
    const explorer = vi.fn().mockResolvedValue(undefined);
    const noop = () => {};
    component = mount(Harness, { target: document.body, props: { component: HistoryToolbar, initialProps: {
      onFetch: noop, onPull: noop, onPush: noop, onBranch: noop, onStash: noop, onPop: noop,
      onOpenInVSCode: vscode, onOpenInExplorer: explorer, canOpenRepositoryLocally: true, repositoryKey: "repo-a",
    } } });
    flushSync();
    document.querySelector<HTMLButtonElement>('[aria-label="Choose where to open repository"]')!.click();
    flushSync();
    const explorerItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent === "Explorer")!;
    explorerItem.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    await tick(); await tick();
    expect(explorer).toHaveBeenCalledOnce();
    expect(document.querySelector('[aria-label="Open in Explorer"]')).not.toBeNull();
    component.update({ repositoryKey: "repo-b" }); flushSync();
    expect(document.querySelector('[aria-label="Open in Visual Studio Code"]')).not.toBeNull();
    component.update({ repositoryKey: "repo-a" }); flushSync();
    document.querySelector<HTMLButtonElement>('[aria-label="Open in Explorer"]')!.click();
    await tick();
    expect(explorer).toHaveBeenCalledTimes(2);
    expect(vscode).not.toHaveBeenCalled();
  });
});
