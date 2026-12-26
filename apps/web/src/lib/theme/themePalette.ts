import * as upstream from "./upstreamPalettes";
import {
  APP_THEME_VARIABLES,
  CUSTOM_THEMES_STORAGE_KEY,
  DEFAULT_THEME_ID,
  THEME_COLOR_ROLES,
  THEME_FILE_VERSION,
  THEME_PREVIEW_ID,
  type GraphThemeColorRole,
  type ThemeAppearance,
  type ThemeCollection,
  type ThemeColorOverrides,
  type ThemeColorRole,
  type ThemeColors,
  type ThemeDefinition,
  type ThemeFile,
  type ThemeHalves,
  type ThemePreferenceMode,
  type ThemeVariants,
} from "./types";

export * from "./types";

const THEME_COLOR_ROLE_SET: ReadonlySet<string> = new Set(THEME_COLOR_ROLES);
const RESERVED_THEME_IDS = new Set(["system", "light", "dark", DEFAULT_THEME_ID]);
let customThemeCache: ReadonlyArray<ThemeDefinition> | null = null;

const REFERENCE_GRAPH_COLORS: Readonly<
  Record<ThemeAppearance, Readonly<Record<GraphThemeColorRole, string>>>
> = {
  light: {
    graphLane1: "#1d839b",
    graphLane2: "#0f54c3",
    graphLane3: "#72049b",
    graphLane4: "#a10e91",
    graphLane5: "#ad005a",
    graphLane6: "#a6000e",
    graphLane7: "#c4432d",
    graphLane8: "#a88d24",
    graphLane9: "#5ea632",
  },
  dark: {
    graphLane1: "#23a1be",
    graphLane2: "#136bf4",
    graphLane3: "#8c05bf",
    graphLane4: "#c315b4",
    graphLane5: "#d70071",
    graphLane6: "#cb0011",
    graphLane7: "#f05a36",
    graphLane8: "#f1c942",
    graphLane9: "#7ed944",
  },
};

function gitColors(appearance: ThemeAppearance) {
  return appearance === "light"
    ? { diffAddition: "#047857", diffDeletion: "#b91c1c", statusModified: "#8c5c00", statusRenamed: "#6d28d9" }
    : { diffAddition: "#6ee7b7", diffDeletion: "#fca5a5", statusModified: "#f6c86a", statusRenamed: "#c4b5fd" };
}

function searchColors(appearance: ThemeAppearance) {
  return {
    searchMatchBackground: appearance === "light" ? "#ffde8b" : "#8c6c1f",
    searchMatchForeground: appearance === "light" ? "#21180a" : "#f5f5f5",
    searchMatchActiveBackground: "#eea52b",
    searchMatchActiveForeground: "#21180a",
  };
}

/** Boost weak lanes on tinted surfaces without changing stored/import defaults. */
function builtInGraphColors(appearance: ThemeAppearance): Readonly<Record<GraphThemeColorRole, string>> {
  return {
    ...REFERENCE_GRAPH_COLORS[appearance],
    ...(appearance === "light"
      ? { graphLane8: "#8c731a", graphLane9: "#487c27" }
      : { graphLane3: "#b781ed", graphLane4: "#de58cf", graphLane6: "#f06b78" }),
  };
}

// Partial v1 files and stored themes inherit the original T3 Chat colors.
const DEFAULT_THEME_COLORS: Readonly<Record<ThemeAppearance, ThemeColors>> = {
  light: {
    ...REFERENCE_GRAPH_COLORS.light,
    ...gitColors("light"),
    ...searchColors("light"),
    canvas: "#fdf7fd",
    chrome: "#fdf7fd",
    toolbar: "#fdf7fd",
    toolbarForeground: "#501854",
    toolbarBorder: "#efbdeb",
    toolbarControl: "#f3e6f5",
    toolbarControlForeground: "#501854",
    toolbarControlHover: "#eccfe3",
    surface: "#faf3fb",
    surfaceRaised: "#fdfafd",
    surfaceOverlay: "#ffffff",
    text: "#501854",
    textMuted: "#ac1668",
    border: "#eee1ed",
    input: "#e7c1dc",
    focus: "#db2777",
    accent: "#db2777",
    accentForeground: "#ffffff",
    secondary: "#f1c4e6",
    secondaryForeground: "#77347c",
    muted: "#eaa7cb",
    mutedForeground: "#8d1255",
    placeholder: "#8b5f90",
    secondaryLabel: "#ac1668",
    iconMuted: "#ac1668",
    error: "#f7086c",
    errorForeground: "#9d174d",
    errorSurface: "#fde4f1",
    warning: "#f59e0b",
    warningForeground: "#b05109",
    warningSurface: "#fcf0ea",
    update: "#db2777",
    updateForeground: "#ac1668",
    updateSurface: "#fadfef",
    accentSurface: "#f3e6f5",
    accentSurfaceForeground: "#454554",
    messageSurface: "#f7def2",
    messageForeground: "#492c61",
    messageAction: "#db2777",
    messageActionForeground: "#ffffff",
    messageActionHover: "#c12269",
    codeBackground: "#f5ecf9",
    codeForeground: "#673c8b",
    sidebar: "#f2e1f4",
    sidebarForeground: "#454554",
    sidebarMutedForeground: "#ac1668",
    sidebarControlSurface: "#f8f8f7",
    sidebarRowHover: "#f8f8f7",
    sidebarRowActive: "#f8f8f7",
    sidebarRowSelected: "#f8f8f7",
    sidebarBorder: "#eceae9",
    terminalBackground: "#fdf7fd",
    terminalForeground: "#501854",
    terminalCursor: "#db2777",
    terminalSelection: "#f1c4e6",
    terminalScrollbar: "#e7c1dc",
    terminalScrollbarHover: "#eaa7cb",
  },
  dark: {
    ...REFERENCE_GRAPH_COLORS.dark,
    ...gitColors("dark"),
    ...searchColors("dark"),
    canvas: "#1f1a24",
    chrome: "#1f1a24",
    toolbar: "#1f1a24",
    toolbarForeground: "#f9f8fb",
    toolbarBorder: "#27242c",
    toolbarControl: "#362d3d",
    toolbarControlForeground: "#d4c7e1",
    toolbarControlHover: "#463753",
    surface: "#29232d",
    surfaceRaised: "#2c2631",
    surfaceOverlay: "#100a0e",
    text: "#f9f8fb",
    textMuted: "#e7d0dd",
    border: "#27242c",
    input: "#302029",
    focus: "#db2777",
    accent: "#a3004c",
    accentForeground: "#fbd0e8",
    secondary: "#362d3d",
    secondaryForeground: "#d4c7e1",
    muted: "#423a45",
    mutedForeground: "#e7d0dd",
    placeholder: "#968d9f",
    secondaryLabel: "#e7d0dd",
    iconMuted: "#d4c7e1",
    error: "#9d174d",
    errorForeground: "#fbd0e8",
    errorSurface: "#331a2b",
    warning: "#f59e0b",
    warningForeground: "#fbbf24",
    warningSurface: "#412f20",
    update: "#a3004c",
    updateForeground: "#fbd0e8",
    updateSurface: "#37152b",
    accentSurface: "#463753",
    accentSurfaceForeground: "#f8f1f5",
    messageSurface: "#2b2431",
    messageForeground: "#f2ebfa",
    messageAction: "#a3004c",
    messageActionForeground: "#fbd0e8",
    messageActionHover: "#a2004c",
    codeBackground: "#1f1a24",
    codeForeground: "#d8c3ef",
    sidebar: "#171018",
    sidebarForeground: "#f4f4f5",
    sidebarMutedForeground: "#e7d0dd",
    sidebarControlSurface: "#261922",
    sidebarRowHover: "#261922",
    sidebarRowActive: "#261922",
    sidebarRowSelected: "#261922",
    sidebarBorder: "#322028",
    terminalBackground: "#1f1a24",
    terminalForeground: "#f9f8fb",
    terminalCursor: "#db2777",
    terminalSelection: "#362d3d",
    terminalScrollbar: "#302029",
    terminalScrollbarHover: "#423a45",
  },
};

/** Cool layered charcoal palette based on GitKraken Desktop's default theme. */
export const GITKRAKEN_THEME: ThemeDefinition = {
  id: "gitkraken",
  label: "GitKraken",
  appearance: "light",
  colors: {
    ...builtInGraphColors("light"),
    ...gitColors("light"),
    ...searchColors("light"),
    canvas: "#f1f3f5",
    chrome: "#e4e7ea",
    toolbar: "#eaecf0",
    toolbarForeground: "#292c32",
    toolbarBorder: "#cdd2d8",
    toolbarControl: "#f6f7f8",
    toolbarControlForeground: "#292c32",
    toolbarControlHover: "#dde2e7",
    surface: "#ffffff",
    surfaceRaised: "#f8f9fa",
    surfaceOverlay: "#ffffff",
    text: "#292c32",
    textMuted: "#6e747f",
    border: "#d0d5db",
    input: "#e5e9ed",
    focus: "#009fbe",
    accent: "#008ba6",
    accentForeground: "#ffffff",
    secondary: "#e7eaee",
    secondaryForeground: "#343840",
    muted: "#e1e5e9",
    mutedForeground: "#5f6671",
    placeholder: "#7e8590",
    secondaryLabel: "#626974",
    iconMuted: "#747b86",
    error: "#b42318",
    errorForeground: "#9d2318",
    errorSurface: "#ebdedf",
    warning: "#b54708",
    warningForeground: "#973909",
    warningSurface: "#ebe2dd",
    update: "#008ba6",
    updateForeground: "#17191c",
    updateSurface: "#d9e9ed",
    accentSurface: "#d1edf2",
    accentSurfaceForeground: "#12424c",
    messageSurface: "#edf1f4",
    messageForeground: "#292c32",
    messageAction: "#008ba6",
    messageActionForeground: "#ffffff",
    messageActionHover: "#00758c",
    codeBackground: "#f7f8f9",
    codeForeground: "#292c32",
    sidebar: "#e5e8ec",
    sidebarForeground: "#292c32",
    sidebarMutedForeground: "#676e79",
    sidebarControlSurface: "#f2f4f6",
    sidebarRowHover: "#dce1e6",
    sidebarRowActive: "#d4dade",
    sidebarRowSelected: "#c8e8ee",
    sidebarBorder: "#cbd0d6",
    terminalBackground: "#f7f8f9",
    terminalForeground: "#292c32",
    terminalCursor: "#008ba6",
    terminalSelection: "#c8e8ee",
    terminalScrollbar: "#c9ced4",
    terminalScrollbarHover: "#aeb5bd",
  },
  variants: {
    dark: {
      ...builtInGraphColors("dark"),
      ...gitColors("dark"),
      ...searchColors("dark"),
      canvas: "#181a1f",
      chrome: "#2a2d34",
      toolbar: "#30333a",
      toolbarForeground: "#d8dbe1",
      toolbarBorder: "#3b3f47",
      toolbarControl: "#30333a",
      toolbarControlForeground: "#f0f1f3",
      toolbarControlHover: "#3a3e46",
      surface: "#202329",
      surfaceRaised: "#282b32",
      surfaceOverlay: "#15171b",
      text: "#d8dbe0",
      textMuted: "#8f949e",
      border: "#393d45",
      input: "#272a31",
      focus: "#00b8d9",
      accent: "#00a8c6",
      accentForeground: "#07191e",
      secondary: "#2c3037",
      secondaryForeground: "#d8dbe0",
      muted: "#30343c",
      mutedForeground: "#a4a9b2",
      placeholder: "#777d88",
      secondaryLabel: "#a7acb5",
      iconMuted: "#9ba0aa",
      error: "#ef5261",
      errorForeground: "#ffffff",
      errorSurface: "#43242c",
      warning: "#f2a33c",
      warningForeground: "#f2a33c",
      warningSurface: "#443621",
      update: "#37c879",
      updateForeground: "#071b10",
      updateSurface: "#203d30",
      accentSurface: "#17414b",
      accentSurfaceForeground: "#bdf4ff",
      messageSurface: "#22252b",
      messageForeground: "#e0e2e6",
      messageAction: "#00c4e6",
      messageActionForeground: "#07191e",
      messageActionHover: "#22d1ee",
      codeBackground: "#191b20",
      codeForeground: "#d8dbe0",
      sidebar: "#25282e",
      sidebarForeground: "#d7d9de",
      sidebarMutedForeground: "#9ba0aa",
      sidebarControlSurface: "#1d1f24",
      sidebarRowHover: "#2c3037",
      sidebarRowActive: "#31353d",
      sidebarRowSelected: "#2d6673",
      sidebarBorder: "#3b3f47",
      terminalBackground: "#181a1f",
      terminalForeground: "#d8dbe0",
      terminalCursor: "#00c4e6",
      terminalSelection: "#244953",
      terminalScrollbar: "#363a42",
      terminalScrollbarHover: "#4a4f59",
    },
  },
};

/** Preserve upstream semantic roles; graph and Git status colors are GitGui-owned. */
function adaptUpstreamTheme(theme: (typeof upstream.BUILT_IN_THEMES)[number]): ThemeDefinition {
  return {
    ...theme,
    // `ember` was historically a GitKraken alias. Never reinterpret saved preferences.
    id: theme.id === "ember" ? "t3-ember" : theme.id,
    colors: { ...builtInGraphColors(theme.appearance), ...gitColors(theme.appearance), ...theme.colors },
    variants: Object.fromEntries(Object.entries(theme.variants ?? {}).map(([mode, colors]) => [
      mode, { ...builtInGraphColors(mode as ThemeAppearance), ...gitColors(mode as ThemeAppearance), ...colors },
    ])),
  };
}

// Standard web paint overrides differ from the shared/mobile palette upstream.
export const T3_CODE_THEME: ThemeDefinition = adaptUpstreamTheme({
  id: "t3-code",
  label: "T3 Code",
  appearance: "light",
  colors: {
    ...upstream.T3_CODE_LIGHT_THEME_COLORS,
    text: "#18181b",
    toolbarForeground: "#18181b",
    sidebarForeground: "#18181b",
    messageSurface: "#ebebed",
  },
  variants: {
    dark: {
      ...upstream.T3_CODE_DARK_THEME_COLORS,
      canvas: "#000000",
      messageSurface: "#1e1e1e",
      // index.css paints standard web metadata brighter than the shared palette.
      textMuted: "#a3a3a3",
      mutedForeground: "#a3a3a3",
      placeholder: "#a3a3a3",
      secondaryLabel: "#a3a3a3",
      iconMuted: "#a3a3a3",
      border: "#141414",
      toolbarBorder: "#141414",
      input: "#2e2e2e",
    },
  },
});

export const BUILT_IN_THEMES: ReadonlyArray<ThemeDefinition> = [
  T3_CODE_THEME,
  ...upstream.BUILT_IN_THEMES.map(adaptUpstreamTheme),
  GITKRAKEN_THEME,
];

// New themes cannot claim the historical GitKraken alias or built-in ids.
// Older stored libraries still accept records created before those reservations.
function checkNewThemeId(id: string): void {
  if (id === "ember" || RESERVED_THEME_IDS.has(id) || BUILT_IN_THEMES.some((theme) => theme.id === id)) {
    throw new Error(`The theme id "${id}" is reserved.`);
  }
}

export function getDefaultThemeColors(appearance: ThemeAppearance): ThemeColors {
  return DEFAULT_THEME_COLORS[appearance];
}

export function isThemeAppearance(value: unknown): value is ThemeAppearance {
  return value === "light" || value === "dark";
}

export function isThemePreferenceMode(value: unknown): value is ThemePreferenceMode {
  return value === "light" || value === "dark" || value === "system";
}

export function isThemeId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,47})$/.test(value);
}

export function themeIdFromName(name: string): string {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return normalized || "custom-theme";
}

function isThemeLabel(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 48;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * T3 canonicalizes colors through culori. GitGui intentionally has no new
 * dependency for this foundation, so this adapter validates safe CSS colors
 * and preserves their authoring notation for round-tripping.
 */
export function toCanonicalThemeColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  if (
    normalized.length === 0 ||
    normalized.length > 128 ||
    /[;{}<>\r\n]/.test(normalized)
  ) {
    return null;
  }

  if (typeof CSS !== "undefined" && typeof CSS.supports === "function") {
    return CSS.supports("color", normalized) ? normalized : null;
  }

  return /^(?:#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\([^()]+\)|[a-z]+)$/i.test(
    normalized,
  )
    ? normalized
    : null;
}

function parseThemeCollection(value: unknown): ThemeCollection | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || !isThemeLabel(value.label)) {
    return undefined;
  }
  if (!/^[a-z0-9][a-z0-9.:-]{0,127}$/i.test(value.id)) return undefined;
  return { id: value.id, label: value.label.trim() };
}

function parseThemeColorOverrides(value: Record<string, unknown>, strict: boolean): ThemeColorOverrides {
  const overrides: Partial<Record<ThemeColorRole, string>> = {};

  for (const [role, color] of Object.entries(value)) {
    if (!THEME_COLOR_ROLE_SET.has(role)) {
      if (strict) throw new Error(`"${role}" is not a supported theme color role.`);
      continue;
    }
    const normalized = toCanonicalThemeColor(color);
    if (!normalized) {
      if (strict) throw new Error(`The color for "${role}" is not a valid CSS color.`);
      continue;
    }
    overrides[role as ThemeColorRole] = normalized;
  }

  if (strict && Object.keys(overrides).length === 0) {
    throw new Error("Add at least one color role to the theme file.");
  }
  return overrides;
}

function mergeThemeColors(
  appearance: ThemeAppearance,
  colors: unknown,
  strict = false,
): ThemeColors | null {
  if (!isRecord(colors)) return null;
  const overrides = parseThemeColorOverrides(colors, strict);
  return { ...getDefaultThemeColors(appearance), ...overrides };
}

function parseStoredTheme(value: unknown): ThemeDefinition | null {
  if (!isRecord(value)) return null;
  if (!isThemeId(value.id) || RESERVED_THEME_IDS.has(value.id)) return null;
  if (!isThemeLabel(value.label) || !isThemeAppearance(value.appearance)) return null;

  const colors = mergeThemeColors(value.appearance, value.colors);
  if (!colors) return null;

  let variants: ThemeVariants | undefined;
  if (value.variants !== undefined) {
    if (!isRecord(value.variants)) return null;
    const parsed: Partial<Record<ThemeAppearance, ThemeColors>> = {};
    for (const appearance of ["light", "dark"] as const) {
      if (appearance === value.appearance || value.variants[appearance] === undefined) continue;
      const variantColors = mergeThemeColors(appearance, value.variants[appearance]);
      if (!variantColors) return null;
      parsed[appearance] = variantColors;
    }
    if (Object.keys(parsed).length > 0) variants = parsed;
  }

  const collection = parseThemeCollection(value.collection);
  return {
    id: value.id,
    label: value.label.trim(),
    appearance: value.appearance,
    colors,
    ...(variants ? { variants } : {}),
    ...(collection ? { collection } : {}),
    ...(value.managed === true ? { managed: true } : {}),
  };
}

function parseStoredThemes(value: readonly unknown[]): ReadonlyArray<ThemeDefinition> {
  const themes: ThemeDefinition[] = [];
  for (const item of value) {
    const theme = parseStoredTheme(item);
    if (theme && !themes.some((existing) => existing.id === theme.id)) themes.push(theme);
  }
  return themes;
}

function readStoredThemeLibrary(): ReadonlyArray<ThemeDefinition> {
  if (typeof window === "undefined") return [];
  try {
    const value = window.localStorage.getItem(CUSTOM_THEMES_STORAGE_KEY);
    if (!value) return [];
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parseStoredThemes(parsed) : [];
  } catch {
    return [];
  }
}

export function getCustomThemes(): ReadonlyArray<ThemeDefinition> {
  if (customThemeCache === null) customThemeCache = readStoredThemeLibrary();
  return customThemeCache;
}

export function invalidateCustomThemes(): void {
  customThemeCache = null;
}

function writeStoredThemeLibrary(themes: ReadonlyArray<ThemeDefinition>): void {
  if (typeof window === "undefined") return;
  const serialized = themes.map((theme) => canonicalizeThemeDefinition(theme));
  window.localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, JSON.stringify(serialized));
  customThemeCache = serialized;
}

function canonicalizeThemeDefinition(theme: ThemeDefinition): ThemeDefinition {
  if (!isThemeId(theme.id)) throw new Error("Theme ids may only contain lowercase letters, numbers, and hyphens.");
  if (!isThemeLabel(theme.label)) throw new Error("Theme labels must be 48 characters or fewer.");
  if (!isThemeAppearance(theme.appearance)) throw new Error("Theme appearance must be light or dark.");

  const colors = mergeThemeColors(theme.appearance, theme.colors, true);
  if (!colors) throw new Error("Theme colors must be an object.");

  const variants: Partial<Record<ThemeAppearance, ThemeColors>> = {};
  for (const appearance of ["light", "dark"] as const) {
    if (appearance === theme.appearance || theme.variants?.[appearance] === undefined) continue;
    const variantColors = mergeThemeColors(appearance, theme.variants[appearance], true);
    if (!variantColors) throw new Error(`The ${appearance} theme variant is invalid.`);
    variants[appearance] = variantColors;
  }

  return {
    id: theme.id,
    label: theme.label.trim(),
    appearance: theme.appearance,
    colors,
    ...(Object.keys(variants).length > 0 ? { variants } : {}),
    ...(theme.collection ? { collection: parseThemeCollection(theme.collection) } : {}),
    ...(theme.sidebarArtwork ? { sidebarArtwork: true } : {}),
    ...(theme.managed ? { managed: true } : {}),
  };
}

export function parseThemeFile(value: unknown): ThemeDefinition {
  if (!isRecord(value)) throw new Error("Theme files must contain a JSON object.");
  if (value.version !== THEME_FILE_VERSION) {
    throw new Error(`This theme file uses an unsupported version. Expected ${THEME_FILE_VERSION}.`);
  }

  const name = value.name;
  const appearance = value.appearance;
  if (!isThemeLabel(name)) throw new Error("Theme files need a name of 48 characters or fewer.");
  if (!isThemeAppearance(appearance)) {
    throw new Error('Theme files need an appearance of "light" or "dark".');
  }

  const id = value.id === undefined ? themeIdFromName(name) : value.id;
  if (!isThemeId(id)) {
    throw new Error("Theme ids may only contain lowercase letters, numbers, and hyphens.");
  }
  checkNewThemeId(id);

  const colors = mergeThemeColors(appearance, value.colors, true);
  if (!colors) throw new Error("Theme files need a colors object.");

  const variants: Partial<Record<ThemeAppearance, ThemeColors>> = {};
  if (value.variants !== undefined) {
    if (!isRecord(value.variants)) throw new Error("Theme variants must be an object.");
    for (const variantAppearance of ["light", "dark"] as const) {
      if (value.variants[variantAppearance] === undefined) continue;
      if (variantAppearance === appearance) {
        throw new Error(`Theme variants must not repeat the base appearance "${appearance}".`);
      }
      const variantColors = mergeThemeColors(variantAppearance, value.variants[variantAppearance], true);
      if (!variantColors) throw new Error(`The ${variantAppearance} theme variant is invalid.`);
      variants[variantAppearance] = variantColors;
    }
  }

  const collection = value.collection === undefined ? undefined : parseThemeCollection(value.collection);
  if (value.collection !== undefined && !collection) {
    throw new Error("Theme collections need a valid id and label.");
  }

  return {
    id,
    label: name.trim(),
    appearance,
    colors,
    ...(Object.keys(variants).length > 0 ? { variants } : {}),
    ...(collection ? { collection } : {}),
    ...(value.managed === true ? { managed: true } : {}),
  };
}

export function serializeThemeFile(theme: ThemeDefinition): string {
  const canonical = canonicalizeThemeDefinition(theme);
  const file: ThemeFile = {
    version: THEME_FILE_VERSION,
    id: canonical.id,
    name: canonical.label,
    appearance: canonical.appearance,
    colors: canonical.colors,
    ...(canonical.variants ? { variants: canonical.variants } : {}),
    ...(canonical.collection ? { collection: canonical.collection } : {}),
    ...(canonical.managed ? { managed: true } : {}),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

export function installCustomTheme(theme: ThemeDefinition): ThemeDefinition {
  checkNewThemeId(theme.id);
  const canonical = canonicalizeThemeDefinition(theme);
  const current = getCustomThemes();
  if (current.some((item) => item.id === canonical.id)) {
    throw new Error(`A theme with the id "${canonical.id}" is already installed.`);
  }
  writeStoredThemeLibrary([...current, canonical]);
  return canonical;
}

export function removeCustomTheme(themeId: string): void {
  const current = getCustomThemes();
  writeStoredThemeLibrary(current.filter((theme) => theme.id !== themeId));
}

export function getThemeDefinition(themeId: string): ThemeDefinition | null {
  // A pre-existing imported theme may already use the newly added Ember id.
  if (themeId === "t3-ember") {
    const custom = getCustomThemes().find((theme) => theme.id === themeId);
    if (custom) return custom;
  }
  return BUILT_IN_THEMES.find((theme) => theme.id === themeId) ??
    getCustomThemes().find((theme) => theme.id === themeId) ??
    null;
}

export function getThemeColorsForMode(
  theme: ThemeDefinition,
  appearance: ThemeAppearance,
): ThemeColors | null {
  return appearance === theme.appearance ? theme.colors : theme.variants?.[appearance] ?? null;
}

export function parseThemeHalves(raw: string | null): ThemeHalves | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return null;
    const halves: Partial<Record<ThemeAppearance, string>> = {};
    for (const appearance of ["light", "dark"] as const) {
      const storedThemeId = value[appearance];
      if (typeof storedThemeId !== "string") continue;
      const themeId = storedThemeId === "ember" ? "gitkraken" : storedThemeId;
      const definition = getThemeDefinition(themeId);
      if (definition && getThemeColorsForMode(definition, appearance)) halves[appearance] = definition.id;
    }
    return halves.light || halves.dark ? halves : null;
  } catch {
    return null;
  }
}

export function resolveThemeHalf(
  themeId: string,
  halves: ThemeHalves | null,
  appearance: ThemeAppearance,
): string {
  const half = halves?.[appearance];
  if (half) {
    const definition = getThemeDefinition(half);
    if (definition && getThemeColorsForMode(definition, appearance)) return half;
  }
  return themeId;
}

export function resolveThemeSelection(
  themeId: string,
  systemDark: boolean,
  appearanceMode: ThemePreferenceMode = "system",
  halves: ThemeHalves | null = null,
): { resolvedThemeId: string; resolvedAppearance: ThemeAppearance } {
  const systemAppearance: ThemeAppearance = systemDark ? "dark" : "light";
  const requested = appearanceMode === "system" ? systemAppearance : appearanceMode;
  // Falling back to a single-appearance theme must not switch to the other half.
  const resolvedThemeId = resolveThemeHalf(themeId, halves, requested);
  const definition = getThemeDefinition(resolvedThemeId);
  const resolvedAppearance = definition && getThemeColorsForMode(definition, requested)
    ? requested
    : definition?.appearance ?? "light";
  return { resolvedThemeId, resolvedAppearance };
}

function removeThemeVariables(root: HTMLElement): void {
  for (const variable of Object.values(APP_THEME_VARIABLES)) root.style.removeProperty(variable);
  for (const variable of [
    "--app-theme-accent-hover",
    "--app-theme-border-subtle",
    "--app-theme-control-hover",
    "--app-theme-error-border",
    "--app-theme-focus-ring",
    "--app-theme-success",
    "--app-theme-success-surface",
    "--app-theme-text-placeholder",
    "--app-theme-text-secondary",
    "--app-theme-text-subtle",
    "--app-scrollbar-thumb",
    "--app-scrollbar-thumb-hover",
  ]) {
    root.style.removeProperty(variable);
  }
}

/**
 * A v1 color may reference a compatibility alias with a fallback, e.g.
 * diffAddition: var(--app-theme-success, #228844). Write the authored value
 * to the alias too, so the static CSS alias can't form a cycle with the role.
 */
function applyCompatibilityThemeVariables(root: HTMLElement, colors: ThemeColors): void {
  root.style.setProperty("--app-scrollbar-thumb", colors.terminalScrollbar);
  root.style.setProperty("--app-scrollbar-thumb-hover", colors.terminalScrollbarHover);
  root.style.setProperty("--app-theme-accent-hover", colors.messageActionHover);
  root.style.setProperty("--app-theme-border-subtle", `color-mix(in srgb, oklch(from ${colors.border} l 0 h) 55%, transparent)`);
  root.style.setProperty("--app-theme-control-hover", colors.toolbarControlHover);
  root.style.setProperty(
    "--app-theme-error-border",
    `color-mix(in srgb, ${colors.error} 35%, transparent)`,
  );
  root.style.setProperty(
    "--app-theme-focus-ring",
    `color-mix(in srgb, ${colors.focus} 25%, transparent)`,
  );
  root.style.setProperty("--app-theme-success", colors.diffAddition);
  root.style.setProperty("--app-theme-success-surface", `color-mix(in srgb, ${colors.diffAddition} 12%, ${colors.canvas})`);
  root.style.setProperty("--app-theme-text-placeholder", colors.placeholder);
  root.style.setProperty("--app-theme-text-secondary", colors.secondaryForeground);
  root.style.setProperty("--app-theme-text-subtle", colors.secondaryLabel);
}

export function applyThemeColorPreview(colors: ThemeColors, appearance: ThemeAppearance): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.themeId = THEME_PREVIEW_ID;
  root.dataset.themeAppearance = appearance;
  root.classList.toggle("dark", appearance === "dark");
  root.style.colorScheme = appearance;
  for (const [role, value] of Object.entries(colors) as Array<[ThemeColorRole, string]>) {
    const normalized = toCanonicalThemeColor(value);
    if (normalized) root.style.setProperty(APP_THEME_VARIABLES[role], normalized);
  }
  applyCompatibilityThemeVariables(root, colors);
}

export function applyThemePalette(themeId: string, appearance?: ThemeAppearance): ThemeAppearance | null {
  if (typeof document === "undefined") return null;
  const root = document.documentElement;
  const definition = getThemeDefinition(themeId);
  if (!definition) {
    delete root.dataset.themeId;
    delete root.dataset.themeAppearance;
    removeThemeVariables(root);
    return null;
  }

  const resolvedAppearance = appearance ?? definition.appearance;
  const colors = getThemeColorsForMode(definition, resolvedAppearance) ?? definition.colors;
  root.dataset.themeId = definition.id;
  root.dataset.themeAppearance = resolvedAppearance;
  root.classList.toggle("dark", resolvedAppearance === "dark");
  root.style.colorScheme = resolvedAppearance;
  for (const [role, value] of Object.entries(colors) as Array<[ThemeColorRole, string]>) {
    root.style.setProperty(APP_THEME_VARIABLES[role], value);
  }
  applyCompatibilityThemeVariables(root, colors);
  return resolvedAppearance;
}
