// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  APP_THEME_VARIABLES, applyThemeColorPreview, applyThemePalette, BUILT_IN_THEMES, CUSTOM_THEMES_STORAGE_KEY,
  getCustomThemes, getDefaultThemeColors, getThemeDefinition, GITKRAKEN_THEME, installCustomTheme, invalidateCustomThemes,
  parseThemeFile, parseThemeHalves, resolveThemeSelection, resolveThemeHalf,
  serializeThemeFile, THEME_COLOR_ROLES, T3_CODE_THEME,
} from "./themePalette";
import * as upstream from "./upstreamPalettes";

afterEach(() => {
  localStorage.clear();
  invalidateCustomThemes();
  document.documentElement.removeAttribute("style");
  document.documentElement.removeAttribute("class");
  delete document.documentElement.dataset.themeId;
  delete document.documentElement.dataset.themeAppearance;
});

describe("upstream theme compatibility", () => {
  it("keeps every current upstream palette role and both appearances", () => {
    for (const source of upstream.BUILT_IN_THEMES) {
      const theme = getThemeDefinition(source.id === "ember" ? "t3-ember" : source.id)!;
      expect(theme.colors).toMatchObject(source.colors);
      expect(theme.variants?.dark).toMatchObject(source.variants!.dark!);
    }
    for (const theme of BUILT_IN_THEMES) {
      for (const colors of [theme.colors, theme.variants!.dark!]) {
        expect(Object.keys(colors).sort()).toEqual([...THEME_COLOR_ROLES].sort());
      }
    }
  });

  it("keeps the first paint fallback equal to the standard runtime palette", () => {
    const css = readFileSync("src/lib/theme/theme.css", "utf8");
    const blocks = css.match(/\{([^}]+)\}/g)!;
    for (const [index, colors] of [T3_CODE_THEME.colors, T3_CODE_THEME.variants!.dark!].entries()) {
      for (const [role, variable] of Object.entries(APP_THEME_VARIABLES)) {
        expect(blocks[index]).toContain(`${variable}: ${colors[role as keyof typeof colors]};`);
      }
    }
  });

  it("preserves GitKraken and the historical ember half-selection alias", () => {
    expect(getThemeDefinition("gitkraken")?.label).toBe("GitKraken");
    expect(parseThemeHalves('{"light":"ember","dark":"iris"}')).toEqual({ light: "gitkraken", dark: "iris" });
    expect(getThemeDefinition("t3-ember")?.label).toBe("Ember");
  });

  it("keeps historical defaults for partial imports separate from boosted built-in lanes", () => {
    const theme = parseThemeFile({
      version: 1, name: "Partial", appearance: "light", colors: { accent: "#345678" },
      variants: { dark: { accent: "#abcdef" } },
    });
    expect(theme.colors).toMatchObject({ canvas: "#fdf7fd", graphLane8: "#a88d24", graphLane9: "#5ea632" });
    expect(theme.variants?.dark).toMatchObject({
      canvas: "#1f1a24", graphLane3: "#8c05bf", graphLane4: "#c315b4", graphLane6: "#cb0011",
    });
    expect(T3_CODE_THEME.colors).toMatchObject({ graphLane8: "#8c731a", graphLane9: "#487c27" });
    expect(T3_CODE_THEME.variants?.dark).toMatchObject({
      graphLane3: "#b781ed", graphLane4: "#de58cf", graphLane6: "#f06b78",
    });
  });

  it("does not rewrite custom libraries when reading, applying, or resolving themes", () => {
    const raw = JSON.stringify([
      { id: "personal", label: "Personal", appearance: "light", colors: { canvas: "#eeeedd", accent: "#224466", graphLane3: "#123456" }, variants: { dark: { canvas: "#102030" } }, extraUserMetadata: { keep: true } },
      { id: "future-format", version: 12, keep: "unrecognized entry" },
    ]);
    localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, raw);
    invalidateCustomThemes();
    const personal = getCustomThemes()[0];
    expect(personal.colors.canvas).toBe("#eeeedd");
    expect(personal.colors.graphLane3).toBe("#123456");
    // Unspecified pre-existing roles keep the legacy import defaults.
    expect(personal.colors.sidebar).toBe(getDefaultThemeColors("light").sidebar);
    expect(personal.colors.diffAddition).toBeDefined();
    applyThemePalette("personal", "dark");
    expect(resolveThemeSelection("personal", true, "system")).toEqual({
      resolvedThemeId: "personal", resolvedAppearance: "dark",
    });
    const halves = parseThemeHalves('{"light":"personal","dark":"grove"}');
    expect(resolveThemeHalf("iris", halves, "light")).toBe("personal");
    expect(localStorage.getItem(CUSTOM_THEMES_STORAGE_KEY)).toBe(raw);
  });

  it("lets an existing imported id keep its identity when a built-in is added", () => {
    localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, JSON.stringify([
      { id: "t3-ember", label: "My existing Ember", appearance: "dark", colors: { canvas: "#123456" } },
    ]));
    invalidateCustomThemes();
    expect(getThemeDefinition("t3-ember")?.label).toBe("My existing Ember");
    expect(getThemeDefinition("t3-ember")?.colors.canvas).toBe("#123456");
  });

  it("round-trips imported themes with existing and new roles without changing selections", () => {
    const theme = parseThemeFile({
      version: 1, id: "imported", name: "Imported", appearance: "dark",
      colors: { canvas: "#142536", graphLane1: "#cdefab", diffAddition: "#88eeaa", searchMatchBackground: "#554422" },
      variants: { light: { canvas: "#fffdef" } }, collection: { id: "my:collection", label: "My collection" },
    });
    expect(parseThemeFile(JSON.parse(serializeThemeFile(theme)))).toEqual(theme);
    localStorage.setItem("gitgui:theme", "iris");
    localStorage.setItem("gitgui:theme-appearance-mode", "system");
    for (const builtin of BUILT_IN_THEMES) applyThemePalette(builtin.id, "dark");
    expect(localStorage.getItem("gitgui:theme")).toBe("iris");
    expect(localStorage.getItem("gitgui:theme-appearance-mode")).toBe("system");
  });
});

describe("custom theme validation", () => {
  const file = { version: 1, name: "Ember", appearance: "light", colors: { canvas: "#fff" } };

  it("reserves the historical alias for both derived and explicit new ids", () => {
    expect(() => parseThemeFile(file)).toThrow(/"ember" is reserved/);
    expect(() => parseThemeFile({ ...file, name: "Sunrise", id: "ember" })).toThrow(/"ember" is reserved/);
    const theme = parseThemeFile({ ...file, id: "my-ember" });
    expect(() => installCustomTheme({ ...theme, id: "ember" })).toThrow(/"ember" is reserved/);
    expect(localStorage.getItem(CUSTOM_THEMES_STORAGE_KEY)).toBeNull();
    expect(installCustomTheme(theme).label).toBe("Ember");
  });

  it("identifies conflicting ids and allows the same label under distinct ids", () => {
    const theme = parseThemeFile({ ...file, name: "Blue", id: "local" });
    installCustomTheme(theme);
    expect(() => installCustomTheme({ ...theme, label: "Red" })).toThrow(/id "local" is already installed/);
    installCustomTheme({ ...theme, id: "local-copy" });
    expect(getCustomThemes().map(({ label }) => label)).toEqual(["Blue", "Blue"]);
  });

  it("validates imports strictly while retaining usable colors in older stored records", () => {
    const imported = { ...file, id: "local" };
    const collection = { id: "invalid id", label: "Archived" };
    const colors = { ...file.colors, unknown: "#000", accent: "red;display:none" };
    expect(() => parseThemeFile({ ...imported, colors: [] })).toThrow(/colors object/);
    expect(() => parseThemeFile({ ...imported, colors })).toThrow(/not a supported theme color/);
    expect(() => parseThemeFile({ ...imported, colors: { accent: colors.accent } })).toThrow(/not a valid CSS color/);
    expect(() => parseThemeFile({ ...imported, collection })).toThrow(/collections/);

    const stored = { id: "local", label: "Old", appearance: "light", colors, collection };
    localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, JSON.stringify([
      null, { ...stored, id: "broken", colors: [] }, stored, { ...stored, label: "Duplicate" },
    ]));
    expect(getCustomThemes()).toEqual([{
      id: "local", label: "Old", appearance: "light", colors: { ...getDefaultThemeColors("light"), ...file.colors },
    }]);
  });

  it.each(["{", "null", "{}"])("leaves a malformed library untouched (%s)", (raw) => {
    localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, raw);
    expect(getCustomThemes()).toEqual([]);
    expect(localStorage.getItem(CUSTOM_THEMES_STORAGE_KEY)).toBe(raw);
  });

  it("keeps authored alias fallbacks available to both previews and installed themes", () => {
    const diffAddition = "var(--app-theme-success, #228844)";
    const theme = installCustomTheme(parseThemeFile({ ...file, id: "local", colors: { diffAddition } }));
    const style = document.documentElement.style;
    applyThemeColorPreview(theme.colors, theme.appearance);
    expect(style.getPropertyValue("--app-theme-success")).toBe(diffAddition);
    applyThemePalette("missing");
    expect(style.getPropertyValue("--app-theme-success")).toBe("");
    applyThemePalette(theme.id);
    expect(style.getPropertyValue(APP_THEME_VARIABLES.diffAddition)).toBe(diffAddition);
    expect(style.getPropertyValue("--app-theme-success")).toBe(diffAddition);
  });
});

it("keeps GitKraken alert text readable on tinted surfaces and sidebar rows", () => {
  function luminance(hex: string) {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const channel = parseInt(hex.slice(i, i + 2), 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  function checkContrast(text: string, background: string) {
    const a = luminance(text);
    const b = luminance(background);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    expect(ratio, `${text} on ${background}`).toBeGreaterThanOrEqual(4.5);
  }
  for (const colors of [GITKRAKEN_THEME.colors, GITKRAKEN_THEME.variants!.dark!]) {
    checkContrast(colors.errorForeground, colors.errorSurface);
    checkContrast(colors.warningForeground, colors.warningSurface);
    for (const background of [colors.sidebar, colors.sidebarRowHover, colors.sidebarRowActive]) {
      checkContrast(colors.errorForeground, background);
      checkContrast(colors.warningForeground, background);
    }
  }
});
