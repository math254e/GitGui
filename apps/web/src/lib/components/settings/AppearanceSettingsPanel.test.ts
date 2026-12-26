// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, tick, unmount } from "svelte";
import {
  DEFAULT_THEME_ID,
  THEME_HALVES_STORAGE_KEY,
  THEME_PREVIEW_ID,
  getCustomThemes,
  getThemeDefinition,
  installCustomTheme,
  invalidateCustomThemes,
  parseThemeFile,
} from "$lib/theme/themePalette";
import { themeStore } from "$lib/theme/useTheme";
import AppearanceSettingsPanel from "./AppearanceSettingsPanel.svelte";

vi.mock("@lucide/svelte", () => ({
  AlertCircle: () => {}, Check: () => {}, ClipboardPaste: () => {}, Copy: () => {}, FileJson: () => {},
  Moon: () => {}, Palette: () => {}, Plus: () => {}, Sun: () => {}, Trash2: () => {}, Upload: () => {}, X: () => {},
}));
vi.mock("svelte-sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

let component: ReturnType<typeof mount> | undefined;

function setup() {
  component = mount(AppearanceSettingsPanel, { target: document.body });
  flushSync();
}

afterEach(async () => {
  if (component) await unmount(component);
  component = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  localStorage.clear();
  invalidateCustomThemes();
  themeStore.refreshTheme();
});

function button(name: string) {
  const scope = document.querySelector("dialog") ?? document.body;
  return [...scope.querySelectorAll("button")].find((entry) =>
    (entry.getAttribute("aria-label") ?? entry.textContent?.trim()) === name);
}

function click(name: string) {
  button(name)!.click();
  flushSync();
}

function edit(label: string, value: string) {
  const field = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

function dropFile(contents: Promise<string>) {
  const drop = new Event("drop", { bubbles: true, cancelable: true });
  const file = new File([], "my-theme.json");
  vi.spyOn(file, "text").mockReturnValue(contents);
  Object.defineProperty(drop, "dataTransfer", { value: { files: [file] } });
  document.querySelector<HTMLButtonElement>("dialog button.border-dashed")!.dispatchEvent(drop);
  flushSync();
}

describe("appearance settings with the theme store", () => {
  it.each([43, 44, 48])("duplicates a %i-letter theme repeatedly within both length limits", (length) => {
    const name = "a".repeat(length);
    installCustomTheme(parseThemeFile({ version: 1, name, appearance: "light", colors: { accent: "#345678" } }));
    setup();
    click(`Duplicate ${name} theme`);
    click(`Duplicate ${name} theme`);
    const [, first, second] = getCustomThemes();
    expect(first.id).toBe(`${"a".repeat(43)}-copy`);
    expect(second.id).toBe(`${"a".repeat(41)}-copy-2`);
    expect(first.label).toBe(`${"a".repeat(43)} Copy`);
    expect(second.label).toBe(`${"a".repeat(41)} Copy 2`);
    expect(second.colors.accent).toBe("#345678");
    expect(themeStore.getSnapshot().theme).toBe(second.id);
  });

  it("bounds copy labels independently of the slug without splitting a surrogate pair", () => {
    const name = "b".repeat(42) + "🌱";
    installCustomTheme(parseThemeFile({ version: 1, name, appearance: "dark", colors: { accent: "#123456" } }));
    setup();
    click(`Duplicate ${name} theme`);
    expect(getCustomThemes()[1].label).toBe(`${"b".repeat(42)} Copy`);
  });

  it.each([
    ["Ocean", { light: "ocean", dark: "grove" }],
    ["Personal", { dark: "grove" }],
  ] as const)("preserves unrelated halves when deleting the base with %s light selected", (light, remaining) => {
    installCustomTheme({ ...getThemeDefinition("grove")!, id: "personal", label: "Personal" });
    setup();
    click("Use Personal theme");
    click(`Use ${light} Light theme`);
    click("Use Grove Dark theme");
    click("Delete Personal theme");
    click("Delete theme");
    expect(button("Use Personal theme")).toBeUndefined();
    expect(themeStore.getSnapshot()).toMatchObject({ theme: DEFAULT_THEME_ID, themeHalves: remaining });
    expect(JSON.parse(localStorage.getItem(THEME_HALVES_STORAGE_KEY)!)).toEqual(remaining);
    click("Use Iris theme");
    expect(themeStore.getSnapshot().themeHalves).toBeNull();
  });

  it("offers only supported swatches and resets a completed file import on reopening", async () => {
    setup();
    click("Import theme");
    click("Choose file");
    dropFile(Promise.resolve(JSON.stringify({ version: 1, name: "Midnight", appearance: "dark", colors: { canvas: "#151515" } })));
    await tick();
    click("Import theme");
    expect(button("Use Midnight Light theme")).toBeUndefined();
    expect(button("Use Midnight Dark theme")).toBeDefined();
    expect(themeStore.getSnapshot().theme).toBe("midnight");
    click("Use Midnight Dark theme");
    expect(themeStore.getSnapshot().themeHalves).toEqual({ dark: "midnight" });
    click("Import theme");
    expect(button("Import theme")!.disabled).toBe(true);
    expect(document.querySelector("textarea")!.value).toBe("");
    click("Choose file");
    expect(document.body.textContent).not.toContain("my-theme.json");
  });

  it("ignores a file read from a previous opening of Import", async () => {
    setup();
    click("Import theme");
    click("Choose file");
    const late = Promise.withResolvers<string>();
    dropFile(late.promise);
    click("Cancel");
    click("Import theme");
    late.resolve(JSON.stringify({ version: 1, name: "Late", appearance: "light", colors: { canvas: "#fafafa" } }));
    await tick();
    expect(button("Import theme")!.disabled).toBe(true);
    expect(document.querySelector("textarea")!.value).toBe("");
  });

  it("restores the saved palette when navigating away during a live preview", async () => {
    themeStore.setTheme("ocean");
    const root = document.documentElement;
    const canvas = root.style.getPropertyValue("--app-theme-canvas");
    setup();
    click("Create theme");
    edit("light canvas CSS color", "#123456");
    expect(root.dataset.themeId).toBe(THEME_PREVIEW_ID);
    await unmount(component!);
    component = undefined;
    expect(root.dataset.themeId).toBe("ocean");
    expect(root.style.getPropertyValue("--app-theme-canvas")).toBe(canvas);
  });

  it("notifies once on creation and restores the preview if the next selection fails", () => {
    setup();
    const listener = vi.fn();
    const unsubscribe = themeStore.subscribe(listener);
    try {
      click("Create theme");
      edit("Theme name", "Forest");
      click("Create theme");
      expect(listener).toHaveBeenCalledOnce();
      expect(themeStore.getSnapshot().theme).toBe("forest");
      click("Create theme");
      edit("Theme name", "Sunset");
      edit("light canvas CSS color", "#ef9812");
      vi.spyOn(themeStore, "setTheme").mockReturnValueOnce(false);
      click("Create theme");
      expect(listener).toHaveBeenCalledTimes(2);
      expect(document.documentElement.dataset.themeId).toBe("forest");
      expect(button("Use Sunset theme")).toBeDefined();
      expect(document.body.textContent).toContain("could not be selected");
    } finally {
      unsubscribe();
    }
  });
});
