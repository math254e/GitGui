import { afterEach, describe, expect, it, vi } from "vitest";
import { persistLayoutPreferences, readLayoutPreferences } from "./preferences";

afterEach(() => vi.unstubAllGlobals());

describe("workspace layout preferences", () => {
  it("uses defaults on denied access and keeps resizing when storage is full", () => {
    vi.stubGlobal("localStorage", {
      getItem() { throw new Error("Access denied"); },
      setItem() { throw new Error("Quota exceeded"); },
    });
    expect(readLayoutPreferences()).toEqual({});
    expect(() => persistLayoutPreferences({ detailsWidth: 350 })).not.toThrow();
  });

  it("uses defaults even when the browser denies cleanup of corrupt JSON", () => {
    const removeItem = vi.fn(() => { throw new Error("Access denied"); });
    vi.stubGlobal("localStorage", { getItem: () => "{", removeItem });
    expect(readLayoutPreferences()).toEqual({});
    expect(removeItem).toHaveBeenCalledExactlyOnceWith("gitgui.workspaceLayout.v1");
  });
});
