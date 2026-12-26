import {
  applyThemePalette,
  CUSTOM_THEMES_STORAGE_KEY,
  DEFAULT_THEME_ID,
  getThemeDefinition,
  getThemeColorsForMode,
  invalidateCustomThemes,
  isThemePreferenceMode,
  parseThemeHalves,
  resolveThemeSelection,
} from "./themePalette";
import {
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
  THEME_STORAGE_KEY,
  type ThemeAppearance,
  type ThemeHalves,
  type ThemeListener,
  type ThemePreferenceMode,
  type ThemeSnapshot,
  type ThemeStore,
} from "./types";

const MEDIA_QUERY = "(prefers-color-scheme: dark)";
const THEME_COLOR_META_NAME = "theme-color";

const DEFAULT_SNAPSHOT: ThemeSnapshot = {
  theme: DEFAULT_THEME_ID,
  systemDark: false,
  appearanceMode: "system",
  resolvedThemeId: DEFAULT_THEME_ID,
  resolvedAppearance: "light",
  themeHalves: null,
};

const listeners = new Set<ThemeListener>();
let lastSnapshot: ThemeSnapshot | null = null;
let windowListenersInstalled = false;

function systemIsDark(): boolean {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(MEDIA_QUERY).matches;
}

function readThemePreference(): string {
  if (typeof window === "undefined") return DEFAULT_THEME_ID;
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "ember" && getThemeDefinition("gitkraken")) {
      window.localStorage.setItem(THEME_STORAGE_KEY, "gitkraken");
      return "gitkraken";
    }
    return stored && getThemeDefinition(stored) ? stored : DEFAULT_THEME_ID;
  } catch {
    return DEFAULT_THEME_ID;
  }
}

function readAppearanceModePreference(): ThemePreferenceMode {
  if (typeof window === "undefined") return "system";
  try {
    const stored = window.localStorage.getItem(THEME_APPEARANCE_MODE_STORAGE_KEY);
    return isThemePreferenceMode(stored) ? stored : "system";
  } catch {
    return "system";
  }
}

function readThemeHalves(): ThemeHalves | null {
  if (typeof window === "undefined") return null;
  try {
    return parseThemeHalves(window.localStorage.getItem(THEME_HALVES_STORAGE_KEY));
  } catch {
    return null;
  }
}

function getSnapshot(): ThemeSnapshot {
  if (typeof window === "undefined") return DEFAULT_SNAPSHOT;

  const theme = readThemePreference();
  const appearanceMode = readAppearanceModePreference();
  const followSystem = appearanceMode === "system";
  const systemDark = followSystem ? systemIsDark() : false;
  const themeHalves = readThemeHalves();
  const { resolvedThemeId, resolvedAppearance } = resolveThemeSelection(theme, systemDark, appearanceMode, themeHalves);

  if (
    lastSnapshot?.theme === theme &&
    lastSnapshot.appearanceMode === appearanceMode &&
    lastSnapshot.systemDark === systemDark &&
    JSON.stringify(lastSnapshot.themeHalves) === JSON.stringify(themeHalves) &&
    lastSnapshot.resolvedThemeId === resolvedThemeId &&
    lastSnapshot.resolvedAppearance === resolvedAppearance
  ) {
    return lastSnapshot;
  }

  lastSnapshot = {
    theme,
    systemDark,
    appearanceMode,
    resolvedThemeId,
    resolvedAppearance,
    themeHalves,
  };
  return lastSnapshot;
}

function syncBrowserChromeTheme(): void {
  if (typeof document === "undefined" || typeof getComputedStyle === "undefined") return;
  const rootStyles = getComputedStyle(document.documentElement);
  const chrome = rootStyles.getPropertyValue("--app-theme-chrome").trim();
  if (!chrome) return;

  document.documentElement.style.backgroundColor = chrome;
  if (document.body) document.body.style.backgroundColor = chrome;

  const metas = document.querySelectorAll<HTMLMetaElement>(`meta[name="${THEME_COLOR_META_NAME}"]`);
  if (metas.length === 0) {
    const meta = document.createElement("meta");
    meta.name = THEME_COLOR_META_NAME;
    document.head.append(meta);
    meta.content = chrome;
  } else {
    for (const meta of metas) meta.content = chrome;
  }
}

function applyCurrentTheme(snapshot: ThemeSnapshot): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;

  applyThemePalette(snapshot.resolvedThemeId, snapshot.resolvedAppearance);
  syncBrowserChromeTheme();
}

function writePreference(key: string, value: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch (error) {
    console.warn(`[GitGui] Could not persist theme preference ${key}.`, error);
    return false;
  }
}

function handleSystemAppearanceChange(): void {
  if (readAppearanceModePreference() !== "system") return;
  refreshTheme();
}

function handleStorageChange(event: StorageEvent): void {
  if (
    event.key !== THEME_STORAGE_KEY &&
    event.key !== THEME_APPEARANCE_MODE_STORAGE_KEY &&
    event.key !== THEME_HALVES_STORAGE_KEY &&
    event.key !== CUSTOM_THEMES_STORAGE_KEY &&
    event.key !== null
  ) {
    return;
  }
  invalidateCustomThemes();
  refreshTheme();
}

function ensureWindowListeners(): void {
  if (typeof window === "undefined" || windowListenersInstalled) return;

  const media = typeof window.matchMedia === "function" ? window.matchMedia(MEDIA_QUERY) : null;
  media?.addEventListener("change", handleSystemAppearanceChange);
  window.addEventListener("storage", handleStorageChange);
  windowListenersInstalled = true;
}

function subscribe(listener: ThemeListener): () => void {
  listeners.add(listener);
  ensureWindowListeners();

  return () => {
    listeners.delete(listener);
  };
}

function setTheme(themeId: string, options?: { preserveHalves?: boolean }): boolean {
  if (!getThemeDefinition(themeId) || !writePreference(THEME_STORAGE_KEY, themeId)) return false;
  if (!options?.preserveHalves) {
    try {
      window.localStorage.removeItem(THEME_HALVES_STORAGE_KEY);
    } catch (error) {
      console.warn("[GitGui] Could not clear theme halves.", error);
    }
  }
  refreshTheme();
  return true;
}

function setAppearanceMode(mode: ThemePreferenceMode): boolean {
  if (!isThemePreferenceMode(mode) || !writePreference(THEME_APPEARANCE_MODE_STORAGE_KEY, mode)) {
    return false;
  }
  refreshTheme();
  return true;
}

function setThemeHalf(appearance: ThemeAppearance, themeId: string | null): boolean {
  if (themeId !== null) {
    const definition = getThemeDefinition(themeId);
    if (!definition || !getThemeColorsForMode(definition, appearance)) return false;
  }

  if (typeof window === "undefined") return false;
  try {
    const current = readThemeHalves() ?? {};
    const next: Partial<Record<ThemeAppearance, string>> = { ...current };
    if (themeId === null) delete next[appearance];
    else next[appearance] = themeId;
    if (next.light || next.dark) {
      window.localStorage.setItem(THEME_HALVES_STORAGE_KEY, JSON.stringify(next));
    } else {
      window.localStorage.removeItem(THEME_HALVES_STORAGE_KEY);
    }
  } catch (error) {
    console.warn("[GitGui] Could not persist theme half.", error);
    return false;
  }

  refreshTheme();
  return true;
}

function refreshTheme(): void {
  lastSnapshot = null;
  const snapshot = getSnapshot();
  applyCurrentTheme(snapshot);
  for (const listener of listeners) listener(snapshot);
}

export const themeStore: ThemeStore = {
  subscribe,
  getSnapshot,
  setTheme,
  setAppearanceMode,
  setThemeHalf,
  refreshTheme,
};

/** Apply the initial preference as soon as this module is loaded in the browser. */
if (typeof window !== "undefined" && typeof document !== "undefined") {
  ensureWindowListeners();
  applyCurrentTheme(getSnapshot());
}
