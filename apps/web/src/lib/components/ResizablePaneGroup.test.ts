// @vitest-environment happy-dom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import ResizablePaneGroup, { type ResizablePane } from "./ResizablePaneGroup.svelte";

let component: ReturnType<typeof mount>;

afterEach(async () => {
  await unmount(component);
  document.body.replaceChildren();
});

function render(panes: ResizablePane[]) {
  const onResize = vi.fn();
  component = mount(ResizablePaneGroup, { target: document.body, props: { panes, onResize } });
  flushSync();
  const grid = document.body.querySelector("div")!;
  Object.defineProperty(grid, "clientWidth", { value: 1024 });
  grid.setPointerCapture = vi.fn();
  grid.hasPointerCapture = vi.fn(() => true);
  grid.releasePointerCapture = vi.fn();
  return { grid, handles: grid.querySelectorAll(".cursor-col-resize"), onResize };
}

function pointer(target: EventTarget, type: string, pointerId: number, clientX: number) {
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId, clientX }));
}

const details = { id: "details", minWidth: 280, maxWidth: 700, width: 400 };

describe("resizable repository panes", () => {
  it("resizes details across the collapsed graph while reserving the minimum diff width", () => {
    const { grid, handles, onResize } = render([
      { id: "diff", flexible: true, minWidth: 420 },
      { id: "graph", width: 0, minWidth: 0, maxWidth: 0 },
      details,
    ]);
    expect(grid.querySelectorAll(".resizable-pane")).toHaveLength(3);
    expect(handles).toHaveLength(1);
    pointer(handles[0], "pointerdown", 1, 624);
    pointer(window, "pointermove", 1, 600);
    expect(onResize).toHaveBeenLastCalledWith("details", 424);
    pointer(window, "pointermove", 1, 200);
    expect(onResize).toHaveBeenLastCalledWith("details", 604);
    pointer(window, "pointerup", 1, 200);
    expect(grid.releasePointerCapture).toHaveBeenCalledWith(1);
  });

  it("ignores another pointer until the active drag is cancelled or released", () => {
    const { grid, handles, onResize } = render([
      { id: "sidebar", minWidth: 180, width: 230 },
      { id: "graph", flexible: true, minWidth: 320 },
      details,
    ]);
    expect(handles).toHaveLength(2);
    pointer(handles[0], "pointerdown", 1, 230);
    pointer(handles[1], "pointerdown", 2, 624);
    pointer(window, "pointermove", 2, 50);
    pointer(window, "pointerup", 2, 50);
    expect(onResize).not.toHaveBeenCalled();
    expect(grid.releasePointerCapture).not.toHaveBeenCalled();
    pointer(window, "pointermove", 1, 250);
    expect(onResize).toHaveBeenCalledExactlyOnceWith("sidebar", 250);
    pointer(window, "pointercancel", 1, 250);
    pointer(window, "pointermove", 1, 300);
    expect(onResize).toHaveBeenCalledOnce();
    pointer(handles[1], "pointerdown", 2, 624);
    pointer(window, "pointermove", 2, 644);
    expect(onResize).toHaveBeenLastCalledWith("details", 380);
    pointer(window, "pointerup", 2, 644);
    expect(grid.releasePointerCapture).toHaveBeenLastCalledWith(2);
  });
});
