// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, tick, unmount } from "svelte";
import type { CommitInfo, CommitRef, RepositorySnapshot } from "@gitgui/contracts";
import { graphRefKey } from "$lib/types/branch-visibility";
import TagTree from "./TagTree.svelte";
import Sidebar from "./Sidebar.svelte";
import Harness from "./Component.test-harness.svelte";
import { dismissContextMenu, isContextMenuOpen } from "$lib/contextMenu";

// Icons have no behavior under test; the app's test compiler excludes dependency Svelte files.
vi.mock("@lucide/svelte", () => ({ Eye: () => {}, EyeOff: () => {}, Tag: () => {} }));

let component: ReturnType<typeof mount> | undefined;
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(260);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  localStorage.clear();
});
afterEach(async () => {
  if (component) await unmount(component);
  component = undefined;
  dismissContextMenu();
  document.body.replaceChildren();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  vi.useRealTimers();
});
const commit: CommitInfo = { hash: "a".repeat(40), parents: [], author: "A", timestamp: 1, message: "Release" };
const commitsByHash = new Map([[commit.hash, commit]]);
function tag(index: number): CommitRef {
  return { name: `refs/tags/releases/v${index}`, shortName: `releases/v${index}`, target: commit.hash, objectId: "b".repeat(40), refType: "tag" };
}

describe("tag navigation", () => {
  it("offers checkout and push without changing graph selection", async () => {
    const target = document.createElement("div"); document.body.append(target);
    const entry = tag(1), onCheckoutTag = vi.fn(), onPushTag = vi.fn(), onSelectRef = vi.fn();
    component = mount(TagTree, { target, props: { tags: [entry], commitsByHash, visibleRefKeys: new Set<string>(), contextKey: "env:repo", canCheckoutTag: true, canPushTag: true, onCheckoutTag, onPushTag, onSelectRef } });
    flushSync(); await tick();
    const row = target.querySelector<HTMLButtonElement>("[data-tag-index]")!;
    for (const text of ["Checkout releases/v1", "Push tag"]) {
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      const action = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === text)!;
      expect(action.getAttribute("aria-disabled")).not.toBe("true"); action.click(); await tick();
    }
    expect(onCheckoutTag).toHaveBeenCalledExactlyOnceWith(entry);
    expect(onPushTag).toHaveBeenCalledExactlyOnceWith(entry);
    expect(onSelectRef).not.toHaveBeenCalled();
  });

  it("loads hover details only after the delay and closes the shared card on Escape", async () => {
    vi.useFakeTimers();
    const target = document.createElement("div"); document.body.append(target);
    const entry = tag(1);
    const loadTagDetails = vi.fn(async () => ({ annotated: true, message: "Release notes", tagger: "Tagger", timestamp: 1700000000, hasSignature: false }));
    component = mount(TagTree, { target, props: { tags: [entry], commitsByHash, visibleRefKeys: new Set<string>(), contextKey: "env:repo", loadTagDetails } });
    flushSync(); await tick();
    const row = target.querySelector<HTMLButtonElement>("[data-tag-index]")!;
    row.setAttribute("aria-describedby", "existing");
    row.dispatchEvent(new Event("pointerenter")); await tick();
    await vi.advanceTimersByTimeAsync(200);
    expect(loadTagDetails).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100); await tick(); await tick();
    expect(loadTagDetails).toHaveBeenCalledExactlyOnceWith(entry);
    const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]')!;
    expect(tooltip.textContent).toContain("Release notes");
    expect(row.getAttribute("aria-describedby")).toBe(`existing ${tooltip.id}`);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); await tick();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(row.getAttribute("aria-describedby")).toBe("existing");
  });

  it("uses the current target of a hovered tag across refreshes and closes when it disappears", async () => {
    vi.useFakeTimers();
    const target = document.createElement("div"); document.body.append(target);
    const entry = tag(1), other = tag(2);
    const replacement = { ...entry, target: "c".repeat(40), objectId: "d".repeat(40) };
    const loadTagDetails = vi.fn(async (tag: CommitRef) => ({
      annotated: true, message: `Notes for ${tag.objectId}`, tagger: null, timestamp: null, hasSignature: false,
    }));
    const snapshot = { refs: [entry, other], commits: [commit], worktrees: [], stashes: [] };
    const sidebar = mount(Harness, { target, props: { component: Sidebar, initialProps: {
      snapshot, selectedCommit: null, stateKey: "env:repo", loadTagDetails,
    } } });
    component = sidebar;
    flushSync();
    const row = target.querySelector<HTMLButtonElement>("[data-tag-index]")!;
    row.dispatchEvent(new Event("pointerenter")); await tick();
    await vi.advanceTimersByTimeAsync(100);
    sidebar.update({ snapshot: { ...snapshot, refs: [replacement, other] } }); await tick();
    expect(target.querySelector("[data-tag-index]")).toBe(row);
    await vi.advanceTimersByTimeAsync(200); await tick();
    expect(loadTagDetails).toHaveBeenCalledExactlyOnceWith(replacement);
    const tooltip = () => document.querySelector('[role="tooltip"]');
    expect(tooltip()?.textContent).toContain(replacement.target);
    expect(tooltip()?.textContent).toContain(replacement.objectId);
    sidebar.update({ snapshot }); await tick(); await tick();
    expect(loadTagDetails).toHaveBeenLastCalledWith(entry);
    expect(tooltip()?.textContent).toContain(entry.target);
    expect(tooltip()?.textContent).not.toContain(replacement.objectId);
    sidebar.update({ snapshot: { ...snapshot, refs: [other] } }); await tick();
    expect(tooltip()).toBeNull();
  });

  it("opens sidebar deletion without selecting a commit, including non-commit tags", async () => {
    const target = document.createElement("div"); document.body.append(target);
    const entry = tag(1);
    const snapshot = { refs: [entry], commits: [], worktrees: [], stashes: [] } as unknown as RepositorySnapshot;
    const onDeleteTag = vi.fn(), onSelectRef = vi.fn();
    component = mount(Sidebar, { target, props: { snapshot, selectedCommit: null, stateKey: "env:repo",
      canCheckoutTag: true, onCheckoutTag: vi.fn(), canDeleteTag: true, onDeleteTag, onSelectRef } });
    flushSync(); await tick();
    const row = target.querySelector<HTMLButtonElement>("[data-tag-index]")!;
    row.focus();
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }));
    await tick();
    expect(isContextMenuOpen()).toBe(true);
    const actions = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(actions.find((item) => item.textContent?.startsWith("Checkout"))?.getAttribute("aria-disabled")).toBe("true");
    const action = actions.find((item) => item.textContent?.includes("Delete tag"))!;
    action.click(); await tick();
    expect(onDeleteTag).toHaveBeenCalledExactlyOnceWith(entry);
    expect(onSelectRef).not.toHaveBeenCalled();
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
    expect(isContextMenuOpen()).toBe(true);
    await unmount(component); component = undefined;
    expect(isContextMenuOpen()).toBe(false);
    expect(onDeleteTag).toHaveBeenCalledTimes(1);
  });

  it("keeps deletion disabled without the reviewed object ID", async () => {
    const target = document.createElement("div"); document.body.append(target);
    const entry = { ...tag(1), objectId: undefined };
    const onDeleteTag = vi.fn();
    component = mount(TagTree, { target, props: { tags: [entry], commitsByHash: new Map(), visibleRefKeys: new Set<string>(), contextKey: "env:repo", canDeleteTag: true, onDeleteTag } });
    flushSync(); await tick();
    target.querySelector("[data-tag-index]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    const action = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.includes("Delete tag"))!;
    expect(action.getAttribute("aria-disabled")).toBe("true");
    action.click(); await tick();
    expect(onDeleteTag).not.toHaveBeenCalled();
  });

  it("mounts a bounded window of 10,000 tags and navigates to the last tag with the keyboard", async () => {
    const tags = Array.from({ length: 10_000 }, (_, i) => tag(i));
    const onSelectRef = vi.fn(), onToggleRefs = vi.fn();
    const target = document.createElement("div"); document.body.append(target);
    component = mount(TagTree, { target, props: { tags, commitsByHash, visibleRefKeys: new Set(tags.map(graphRefKey)), contextKey: "env:repo", onSelectRef, onToggleRefs } });
    flushSync(); await tick();
    expect(target.querySelectorAll('[role="listitem"]').length).toBeLessThan(25);
    target.querySelector('[data-tag-index="0"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await tick(); await tick();
    const last = target.querySelector<HTMLButtonElement>('[data-tag-index="9999"]')!;
    expect(last).not.toBeNull();
    expect(document.activeElement).toBe(last);
    last.click();
    expect(onSelectRef).toHaveBeenCalledExactlyOnceWith(tags[9999]);
    target.querySelector<HTMLButtonElement>('[aria-label="Hide tag releases/v9999 from graph"]')!.click();
    expect(onToggleRefs).toHaveBeenCalledExactlyOnceWith([tags[9999]], false);
    expect(onSelectRef).toHaveBeenCalledTimes(1);
    expect(target.querySelectorAll('[role="listitem"]').length).toBeLessThan(25);
  });

  it("keeps unsaved toggles across same-key refreshes and validates the next repository's preferences", async () => {
    const target = document.createElement("div"); document.body.append(target);
    const write = vi.fn(() => { throw new Error("storage full"); });
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => key === "gitgui.sidebarSections.v1:env%3Aother"
        ? JSON.stringify({ Tags: "invalid", RemoteBranches: false }) : null,
      setItem: write,
    });
    const sidebar = mount(Harness, { target, props: { component: Sidebar, initialProps: {
      snapshot: null, selectedCommit: null, stateKey: "env:repo",
    } } });
    component = sidebar;
    flushSync();
    const tags = target.querySelector<HTMLButtonElement>('[aria-controls="gitgui-tags"]')!;
    expect(tags.textContent?.trim()).toBe("Tags");
    tags.click(); await tick();
    expect(write).toHaveBeenCalledOnce();
    sidebar.update({ snapshot: { refs: [tag(1)], commits: [], worktrees: [], stashes: [] } }); await tick();
    expect(tags.textContent?.trim()).toBe("Tags 1");
    expect(tags.getAttribute("aria-expanded")).toBe("false");
    sidebar.update({ stateKey: "env:other" }); await tick();
    expect(tags.getAttribute("aria-expanded")).toBe("true");
    expect(target.querySelector("#gitgui-tags")?.classList.contains("overflow-hidden")).toBe(true);
    expect(target.querySelector('[aria-controls="gitgui-remote-branches-section"]')?.getAttribute("aria-expanded")).toBe("false");
  });

  it("places tags between remote branches and worktrees, sorts versions, and persists collapse state", async () => {
    const target = document.createElement("div"); document.body.append(target);
    const snapshot = { refs: [tag(10), tag(2)], commits: [], worktrees: [], stashes: [] } as unknown as RepositorySnapshot;
    const onSelectRef = vi.fn();
    const props = { snapshot, selectedCommit: null, stateKey: "env:repo", onSelectRef };
    component = mount(Sidebar, { target, props }); flushSync(); await tick();
    const headings = [...target.querySelectorAll("section > button")];
    expect(headings.map((el) => el.textContent?.trim())).toEqual(["Local branches 0", "Remote branches 0", "Tags 2", "Worktrees 0", "Stashes 0"]);
    for (const heading of headings) {
      expect(heading.getAttribute("aria-expanded")).toMatch(/^(true|false)$/);
      const regionId = heading.getAttribute("aria-controls");
      expect(regionId).toBeTruthy();
      expect(target.querySelector(`[id="${regionId}"]`) !== null).toBe(heading.getAttribute("aria-expanded") === "true");
    }
    const rows = [...target.querySelectorAll<HTMLButtonElement>("[data-tag-index]")];
    expect(rows.map((el) => el.getAttribute("aria-label"))).toEqual(["releases/v2", "releases/v10"]);
    expect(rows[0].getAttribute("aria-disabled")).toBe("true");
    rows[0].click(); expect(onSelectRef).not.toHaveBeenCalled();
    (headings[2] as HTMLButtonElement).click(); await tick();
    expect(target.querySelector('[aria-label="Tags"]')).toBeNull();
    await unmount(component); component = undefined;
    component = mount(Sidebar, { target, props }); flushSync(); await tick();
    expect(target.querySelector('[aria-label="Tags"]')).toBeNull();
    expect(target.querySelector('[aria-controls="gitgui-tags"]')?.getAttribute("aria-expanded")).toBe("false");
  });
});
