// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissContextMenu, isContextMenuOpen, showContextMenu } from "./contextMenu";

let frames: FrameRequestCallback[];
beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
});
afterEach(() => { dismissContextMenu(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function key(key: string) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  document.activeElement!.dispatchEvent(event);
  return event;
}
function invoker() {
  const button = document.createElement("button");
  document.body.append(button); button.focus();
  return button;
}
const activeLabel = () => document.activeElement?.textContent;

function simulateTallMenu() {
  vi.stubGlobal("innerHeight", 400);
  vi.stubGlobal("innerWidth", 800);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 240, 800));
}

describe("context menu keyboard ownership", () => {
  it("lays out a tall menu in columns without scrolling and keeps every item keyboard accessible", async () => {
    simulateTallMenu();
    const result = showContextMenu(Array.from({ length: 20 }, (_, index) => ({ id: `item-${index}`, label: `Item ${index}` })));
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
    const inner = menu.firstElementChild as HTMLElement;
    expect(inner.style.overflowY).not.toBe("auto");
    expect(inner.style.display).toBe("grid");
    expect(inner.style.gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))");
    expect(menu.querySelectorAll("button")).toHaveLength(20);
    key("End"); expect(activeLabel()).toBe("Item 19");
    key("Enter"); await expect(result).resolves.toBe("item-19");
  });

  it("keeps oversized menus readable and lets keyboard focus reveal the last action", async () => {
    simulateTallMenu();
    const result = showContextMenu(Array.from({ length: 615 }, (_, index) => ({
      id: `item-${index}`, label: `Rename branch-${index}`, separatorBefore: index % 120 === 0,
      icon: index === 0 ? "pencil" : undefined,
    })));
    const inner = document.querySelector<HTMLElement>('[role="menu"] > div')!;
    const buttons = inner.querySelectorAll("button");
    expect(buttons).toHaveLength(615);
    expect(inner.style.overflowY).toBe("auto");
    expect(parseFloat(inner.style.maxHeight)).toBeLessThanOrEqual(384);
    expect(parseFloat(buttons[0].style.height)).toBeGreaterThanOrEqual(24);
    expect(buttons[0].style.fontSize).toBe("14px");
    expect(buttons[0].querySelector("svg")?.style.width).toBe("16px");
    const last = buttons[buttons.length - 1];
    const focus = vi.spyOn(last, "focus");
    key("End");
    expect(document.activeElement).toBe(last);
    expect(focus).not.toHaveBeenCalledWith({ preventScroll: true });
    key("Enter");
    await expect(result).resolves.toBe("item-614");
  });

  it("highlights only the focused action after moving away from a stationary pointer", async () => {
    const result = showContextMenu([{ id: "one", label: "One" }, { id: "two", label: "Two" }]);
    const [first, second] = document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    first.dispatchEvent(new MouseEvent("mouseenter"));
    const highlight = first.style.backgroundColor;
    expect(highlight).not.toBe(second.style.backgroundColor);
    key("ArrowDown");
    expect(first.style.backgroundColor).toBe("transparent");
    expect(second.style.backgroundColor).toBe(highlight);
    key("Enter");
    await expect(result).resolves.toBe("two");
  });

  it("retains a new owner's menu opened synchronously by focus restoration", async () => {
    const trigger = invoker();
    const oldOwner = {}, newOwner = {};
    const first = showContextMenu([{ id: "first", label: "First" }], undefined, oldOwner);
    let replacement: Promise<string | null> | undefined;
    trigger.addEventListener("focus", () => {
      replacement = showContextMenu([{ id: "second", label: "Second" }], undefined, newOwner);
    }, { once: true });
    dismissContextMenu(oldOwner);
    await expect(first).resolves.toBeNull();
    dismissContextMenu(oldOwner);
    expect(isContextMenuOpen()).toBe(true);
    expect(activeLabel()).toBe("Second");
    dismissContextMenu(newOwner);
    await expect(replacement).resolves.toBeNull();
    expect(isContextMenuOpen()).toBe(false);
  });

  it.each(["pointerdown", "contextmenu"])("guards the first frame and submenu descendants for %s", async (type) => {
    const result = showContextMenu([{ id: "more", label: "More", children: [{ id: "child", label: "Child" }] }]);
    key("ArrowRight");
    const dispatch = (target: EventTarget) => target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
    expect(dispatch(document.body)).toBe(true);
    frames.splice(0).forEach((callback) => callback(0));
    expect(dispatch(document.querySelector('[data-level="1"] button span')!)).toBe(true);
    expect(isContextMenuOpen()).toBe(true);
    expect(dispatch(document.body)).toBe(false);
    await expect(result).resolves.toBeNull();
  });

  it("dismisses the menu when the viewport changes", async () => {
    const result = showContextMenu([{ id: "item", label: "Item" }]);
    window.dispatchEvent(new Event("resize"));
    await expect(result).resolves.toBeNull();
  });
  it("focuses the first enabled item and navigates/wraps over headers, separators, and disabled items without moving the graph", async () => {
    const graphRow = invoker();
    const navigateGraph = vi.fn(); graphRow.addEventListener("keydown", navigateGraph);
    const result = showContextMenu([
      { id: "heading", label: "Saved work", header: true },
      { id: "disabled", label: "Unavailable", disabled: true },
      { id: "apply", label: "Apply", separatorBefore: true },
      { id: "pop", label: "Pop" }, { id: "drop", label: "Delete", separatorBefore: true },
    ]);
    expect(activeLabel()).toBe("Apply");
    expect(document.activeElement?.getAttribute("role")).toBe("menuitem");
    expect(key("ArrowUp").defaultPrevented).toBe(true); expect(activeLabel()).toBe("Delete");
    key("ArrowDown"); expect(activeLabel()).toBe("Apply");
    key("End"); expect(activeLabel()).toBe("Delete");
    key("Home"); key("ArrowDown"); expect(activeLabel()).toBe("Pop");
    // Even if another component steals focus, capture prevents background keys.
    graphRow.focus(); key("ArrowDown"); expect(activeLabel()).toBe("Apply");
    key("ArrowDown");
    // Keyboard activation works immediately, without waiting for the pointer guard's RAF.
    key("Enter");
    await expect(result).resolves.toBe("pop");
    expect(navigateGraph).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(graphRow);
    expect(isContextMenuOpen()).toBe(false);
  });

  it("opens submenus by Right/Enter, navigates their enabled children, and returns to the parent by Left", async () => {
    const trigger = invoker();
    const result = showContextMenu([{ id: "parent", label: "Branches", children: [
      { id: "disabled", label: "Unavailable", disabled: true },
      { id: "rename", label: "Rename" }, { id: "remove", label: "Remove" },
    ] }, { id: "other", label: "Other" }]);
    const parent = document.activeElement!;
    key("ArrowRight"); expect(activeLabel()).toBe("Rename");
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    key("ArrowDown"); expect(activeLabel()).toBe("Remove");
    key("ArrowLeft"); expect(document.activeElement).toBe(parent);
    expect(parent.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);
    key("Enter"); expect(activeLabel()).toBe("Rename");
    key("End"); key(" ");
    await expect(result).resolves.toBe("remove");
    expect(document.activeElement).toBe(trigger);
  });

  it("cancels with Escape and restores focus only while the invoking target still exists", async () => {
    const trigger = invoker();
    const result = showContextMenu([{ id: "apply", label: "Apply" }]);
    key("Escape"); await expect(result).resolves.toBeNull();
    expect(document.activeElement).toBe(trigger);
    const removed = showContextMenu([{ id: "apply", label: "Apply" }]);
    trigger.remove(); const focus = vi.spyOn(trigger, "focus");
    key("Escape"); await expect(removed).resolves.toBeNull();
    expect(focus).not.toHaveBeenCalled();
  });

  it("keeps all-disabled menus keyboard-owned and preserves owner-scoped dismissal", async () => {
    const trigger = invoker(); const owner = {};
    const result = showContextMenu([{ id: "apply", label: "Apply", disabled: true }], undefined, owner);
    expect(document.activeElement?.getAttribute("role")).toBe("menu");
    key("ArrowDown"); key("Enter"); expect(isContextMenuOpen()).toBe(true);
    dismissContextMenu({}); expect(isContextMenuOpen()).toBe(true);
    dismissContextMenu(owner); await expect(result).resolves.toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("shows a hover reason and neutral icon for disabled destructive actions", async () => {
    const result = showContextMenu([{ id: "delete", label: "Delete branch…", icon: "trash", destructive: true, disabled: true, disabledReason: "Branch is checked out." }]);
    const button = document.querySelector<HTMLButtonElement>('button[role="menuitem"]')!;
    expect(button.disabled).toBe(true);
    expect(button.parentElement?.title).toBe("Branch is checked out.");
    expect(button.style.pointerEvents).toBe("none");
    expect(button.querySelector("svg")?.getAttribute("style")).toContain("var(--app-theme-muted-foreground)");
    dismissContextMenu(); await expect(result).resolves.toBeNull();
  });

  it("preserves mouse hover submenus and pointer selection/outside dismissal", async () => {
    invoker();
    const result = showContextMenu([{ id: "parent", label: "Branches", children: [{ id: "rename", label: "Rename" }] }]);
    document.querySelector("button[aria-haspopup]")!.dispatchEvent(new MouseEvent("mouseenter"));
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);
    frames.splice(0).forEach((callback) => callback(0));
    const child = document.querySelector<HTMLButtonElement>('[data-level="1"] button')!;
    child.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
    await expect(result).resolves.toBe("rename");
    const outside = showContextMenu([{ id: "apply", label: "Apply" }]);
    frames.splice(0).forEach((callback) => callback(0));
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    await expect(outside).resolves.toBeNull();
  });
});
