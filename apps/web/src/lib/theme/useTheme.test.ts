// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import {
  APP_THEME_VARIABLES, CUSTOM_THEMES_STORAGE_KEY, DEFAULT_THEME_ID, getCustomThemes,
  installCustomTheme, invalidateCustomThemes, parseThemeFile, THEME_HALVES_STORAGE_KEY, THEME_STORAGE_KEY,
} from "./themePalette";
import { themeStore } from "./useTheme";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  invalidateCustomThemes();
  themeStore.refreshTheme();
});

it("migrates historical Ember selections without dropping an older library entry", () => {
  const raw = JSON.stringify([{ id: "ember", label: "Local Ember", appearance: "light", colors: { canvas: "#eef" } }]);
  localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, raw);
  localStorage.setItem(THEME_STORAGE_KEY, "ember");
  localStorage.setItem(THEME_HALVES_STORAGE_KEY, '{"dark":"ember"}');
  invalidateCustomThemes();
  themeStore.refreshTheme();
  expect(getCustomThemes()[0].label).toBe("Local Ember");
  expect(localStorage.getItem(CUSTOM_THEMES_STORAGE_KEY)).toBe(raw);
  expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("gitkraken");
  expect(themeStore.getSnapshot().themeHalves).toEqual({ dark: "gitkraken" });
  expect(document.documentElement.dataset.themeId).toBe("gitkraken");
});

it.each([
  ["light", "dark"],
  ["dark", "light"],
] as const)("paints the %s-only base when the requested %s half is unavailable", (available, missing) => {
  const base = installCustomTheme(parseThemeFile({
    version: 1, name: "Local", appearance: available, colors: { canvas: "#123456" },
  }));
  themeStore.setTheme(base.id);
  themeStore.setThemeHalf(available, "ocean");
  expect(themeStore.setThemeHalf(missing, base.id)).toBe(false);
  themeStore.setAppearanceMode(missing);
  const root = document.documentElement;
  expect(themeStore.getSnapshot()).toMatchObject({
    theme: base.id, appearanceMode: missing, resolvedThemeId: base.id, resolvedAppearance: available,
  });
  expect(root.dataset.themeId).toBe(base.id);
  expect(root.dataset.themeAppearance).toBe(available);
  expect(root.style.getPropertyValue(APP_THEME_VARIABLES.canvas)).toBe("#123456");
  themeStore.setAppearanceMode(available);
  expect(root.dataset.themeId).toBe("ocean");
});

it("preserves overrides on base replacement and clears them for whole-theme selection", () => {
  themeStore.setTheme("iris");
  themeStore.setThemeHalf("light", "ocean");
  themeStore.setThemeHalf("dark", "grove");
  const raw = localStorage.getItem(THEME_HALVES_STORAGE_KEY);
  expect(themeStore.setTheme(DEFAULT_THEME_ID, { preserveHalves: true })).toBe(true);
  expect(localStorage.getItem(THEME_HALVES_STORAGE_KEY)).toBe(raw);
  expect(themeStore.getSnapshot().themeHalves).toEqual({ light: "ocean", dark: "grove" });
  themeStore.setThemeHalf("light", null);
  expect(themeStore.getSnapshot().themeHalves).toEqual({ dark: "grove" });
  themeStore.setTheme("iris");
  expect(localStorage.getItem(THEME_HALVES_STORAGE_KEY)).toBeNull();
  expect(themeStore.getSnapshot().themeHalves).toBeNull();
});

it("invalidates the cached library and paints before notifying a storage listener", ({ onTestFinished }) => {
  expect(getCustomThemes()).toEqual([]);
  const listener = vi.fn(() => document.documentElement.style.getPropertyValue(APP_THEME_VARIABLES.canvas));
  onTestFinished(themeStore.subscribe(listener));
  localStorage.setItem(THEME_STORAGE_KEY, "local");
  localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, JSON.stringify([
    { id: "local", label: "Local", appearance: "light", colors: { canvas: "#234567" } },
  ]));
  window.dispatchEvent(new StorageEvent("storage", { key: CUSTOM_THEMES_STORAGE_KEY }));
  expect(listener).toHaveBeenCalledOnce();
  expect(listener).toHaveReturnedWith("#234567");
  expect(themeStore.getSnapshot().theme).toBe("local");
});

it("leaves selections and subscribers untouched after a failed preference write", ({ onTestFinished }) => {
  themeStore.setThemeHalf("light", "ocean");
  const listener = vi.fn();
  onTestFinished(themeStore.subscribe(listener));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(window, "localStorage", "get").mockImplementationOnce(() => { throw new Error("storage unavailable"); });
  expect(themeStore.setTheme("iris")).toBe(false);
  expect(themeStore.getSnapshot().themeHalves).toEqual({ light: "ocean" });
  expect(listener).not.toHaveBeenCalled();
});
