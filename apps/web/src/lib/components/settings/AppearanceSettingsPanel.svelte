<script lang="ts">
  import { onDestroy } from "svelte";
  import { toast } from "svelte-sonner";
  import {
    applyThemeColorPreview,
    BUILT_IN_THEMES,
    DEFAULT_THEME_ID,
    getCustomThemes,
    getThemeColorsForMode,
    getThemeDefinition,
    installCustomTheme,
    removeCustomTheme,
    themeIdFromName,
  } from "$lib/theme/themePalette";
  import { themeStore } from "$lib/theme/useTheme";
  import type {
    ThemeDefinition as RuntimeThemeDefinition,
    ThemePreferenceMode,
    ThemeSnapshot,
  } from "$lib/theme/types";
  import ThemeAppearancePanel from "$lib/components/settings/ThemeAppearancePanel.svelte";
  import ThemeDeleteDialog from "$lib/components/settings/ThemeDeleteDialog.svelte";
  import ThemeEditorPanel from "$lib/components/settings/ThemeEditorPanel.svelte";
  import ThemeImportDialog from "$lib/components/settings/ThemeImportDialog.svelte";
  import type { ThemeDefinition as PreviewThemeDefinition } from "$lib/components/settings/theme-types";

  const themeLengthLimit = 48;
  let themeNotice = $state("");
  let showThemeEditor = $state(false);
  let showThemeImport = $state(false);
  let previewActive = false;
  let removeThemeTarget = $state<RuntimeThemeDefinition | null>(null);
  let themeSnapshot = $state<ThemeSnapshot>(themeStore.getSnapshot());
  let customThemes = $state<ReadonlyArray<RuntimeThemeDefinition>>(getCustomThemes());

  const unsubscribeTheme = themeStore.subscribe((snapshot) => {
    themeSnapshot = snapshot;
    customThemes = getCustomThemes();
  });

  onDestroy(() => {
    unsubscribeTheme();
    if (previewActive) themeStore.refreshTheme();
  });

  const allThemes = $derived([...BUILT_IN_THEMES.filter((theme) => !customThemes.some((custom) => custom.id === theme.id)), ...customThemes]);
  const previewThemes = $derived(allThemes.map(toPreviewTheme));
  const selectedThemeIds = $derived({
    light: themeSnapshot.themeHalves?.light ?? themeSnapshot.theme,
    dark: themeSnapshot.themeHalves?.dark ?? themeSnapshot.theme,
  });

  function toPreviewTheme(theme: RuntimeThemeDefinition): PreviewThemeDefinition {
    const light = getThemeColorsForMode(theme, "light");
    const dark = getThemeColorsForMode(theme, "dark");

    return {
      id: theme.id,
      label: theme.label,
      colors: { light: light ?? theme.colors, dark: dark ?? theme.colors },
      singleAppearance: light && dark ? undefined : theme.appearance,
      removable: customThemes.some((customTheme) => customTheme.id === theme.id),
    };
  }

  function setAppearanceMode(mode: ThemePreferenceMode) {
    if (!themeStore.setAppearanceMode(mode)) {
      themeNotice = "The appearance preference could not be saved.";
      return;
    }
    themeNotice = "";
  }

  function selectTheme(themeId: string, appearance: ThemePreferenceMode) {
    const saved = appearance === "system"
      ? themeStore.setTheme(themeId)
      : themeStore.setThemeHalf(appearance, themeId);

    themeNotice = saved ? "" : "The theme selection could not be saved.";
  }

  function installAndSelectTheme(theme: RuntimeThemeDefinition, notice = "") {
    installCustomTheme(theme);
    if (themeStore.setTheme(theme.id)) {
      themeNotice = notice;
    } else {
      // The library changed even though selection failed. Also clear any live preview.
      themeStore.refreshTheme();
      themeNotice = "The theme was saved, but it could not be selected.";
    }
  }

  function duplicateTheme(themeId: string) {
    const source = getThemeDefinition(themeId);
    if (!source) return;

    const existingIds = new Set(allThemes.map((theme) => theme.id));
    const slug = themeIdFromName(source.label);
    let copyId: string;
    let copyNumber = 0;
    do {
      copyNumber += 1;
      // Truncating after appending the suffix can produce the same ID forever.
      const suffix = copyNumber === 1 ? "-copy" : `-copy-${copyNumber}`;
      copyId = slug.slice(0, themeLengthLimit - suffix.length).replace(/-+$/, "") + suffix;
    } while (existingIds.has(copyId));
    const labelSuffix = copyNumber === 1 ? " Copy" : ` Copy ${copyNumber}`;
    const label = source.label.slice(0, themeLengthLimit - labelSuffix.length)
      .replace(/[\uD800-\uDBFF]$/, "").trimEnd() + labelSuffix;

    try {
      installAndSelectTheme({
        ...source,
        id: copyId,
        label,
        managed: false,
      }, `${source.label} copied.`);
    } catch {
      themeNotice = "That theme could not be copied.";
    }
  }

  function requestRemoveTheme(themeId: string) {
    const target = customThemes.find((theme) => theme.id === themeId);
    if (!target) return;
    removeThemeTarget = target;
    themeNotice = "";
  }

  function confirmRemoveTheme() {
    const target = removeThemeTarget;
    if (!target) return;
    removeThemeTarget = null;

    try {
      if (themeSnapshot.theme === target.id && !themeStore.setTheme(DEFAULT_THEME_ID, { preserveHalves: true })) {
        throw new Error("The active theme could not be changed.");
      }
      for (const appearance of ["light", "dark"] as const) {
        if (themeSnapshot.themeHalves?.[appearance] !== target.id) continue;
        if (!themeStore.setThemeHalf(appearance, null)) {
          throw new Error("The active theme variant could not be changed.");
        }
      }

      removeCustomTheme(target.id);
      themeStore.refreshTheme();
      toast.success(`${target.label} removed`);
    } catch (error) {
      toast.error("Could not remove theme", { description: error instanceof Error ? error.message : "That theme could not be removed." });
    }
  }

  function openThemeEditor() {
    showThemeEditor = true;
    themeNotice = "";
  }

  function openThemeImport() {
    showThemeImport = true;
    themeNotice = "";
  }

  function closeThemeEditor() {
    showThemeEditor = false;
    previewActive = false;
    themeStore.refreshTheme();
  }

  function saveTheme(theme: RuntimeThemeDefinition) {
    showThemeEditor = false;
    previewActive = false;
    try {
      installAndSelectTheme(theme);
      toast.success(`${theme.label} saved`);
    } catch (error) {
      themeStore.refreshTheme();
      toast.error("Could not save theme", { description: error instanceof Error ? error.message : "That theme could not be saved." });
    }
  }

  function importTheme(theme: RuntimeThemeDefinition) {
    try {
      installAndSelectTheme(theme);
      toast.success(`${theme.label} imported`);
    } catch (error) {
      toast.error("Could not import theme", { description: error instanceof Error ? error.message : "That theme could not be imported." });
    }
  }
</script>

<ThemeAppearancePanel
  themes={previewThemes}
  {selectedThemeIds}
  appearanceMode={themeSnapshot.appearanceMode}
  onAppearanceModeChange={setAppearanceMode}
  onThemeSelect={selectTheme}
  onCreateTheme={openThemeEditor}
  onImportTheme={openThemeImport}
  onDuplicateTheme={duplicateTheme}
  onRemoveTheme={requestRemoveTheme}
/>
{#if themeNotice}
  <p class="mx-auto max-w-[1080px] px-5 pb-6 text-sm text-[var(--app-theme-text-muted)] sm:px-8 lg:px-12" aria-live="polite">
    {themeNotice}
  </p>
{/if}

<ThemeImportDialog
  open={showThemeImport}
  onClose={() => (showThemeImport = false)}
  onImported={importTheme}
/>

<ThemeEditorPanel
  open={showThemeEditor}
  onCancel={closeThemeEditor}
  onPreview={(colors, appearance) => {
    previewActive = true;
    applyThemeColorPreview(colors, appearance);
  }}
  onSave={saveTheme}
/>

<ThemeDeleteDialog
  theme={removeThemeTarget}
  onCancel={() => (removeThemeTarget = null)}
  onConfirm={confirmRemoveTheme}
/>
