<script lang="ts">
  import { Moon, Sun } from "@lucide/svelte";
  import type { ThemeAppearance, ThemeDefinition, ThemePalette } from "./theme-types";

  type Props = {
    theme: ThemeDefinition;
    selectedLight: boolean;
    selectedDark: boolean;
    onSelect?: (appearance: ThemeAppearance) => void;
  };

  let {
    theme,
    selectedLight,
    selectedDark,
    onSelect,
  }: Props = $props();

  const swatches = $derived([
    { appearance: "light" as const, label: "Light", palette: theme.colors.light, selected: selectedLight },
    { appearance: "dark" as const, label: "Dark", palette: theme.colors.dark, selected: selectedDark },
  ].filter((swatch) => !theme.singleAppearance || theme.singleAppearance === swatch.appearance));

  function swatchStyle(palette: ThemePalette) {
    return [
      `background: conic-gradient(${palette.canvas} 0deg 180deg, ${palette.sidebar} 180deg 285deg, ${palette.accent} 285deg 360deg)`,
      `box-shadow: inset 0 0 0 1px ${palette.border}`,
    ].join(";");
  }

  function indicatorStyle(palette: ThemePalette) {
    return `background: ${palette.surfaceRaised}; color: ${palette.text}; border-color: ${palette.border}`;
  }
</script>

<div role="group" class="flex items-center justify-center gap-4" aria-label={`${theme.label} color variants`}>
  {#each swatches as swatch (swatch.appearance)}
    <button
      type="button"
      class="group relative z-10 h-12 w-12 sm:h-14 sm:w-14 rounded-full transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus,#4c8dff)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--app-theme-surface,#101012)]"
      aria-label={`Use ${theme.label} ${swatch.label} theme`}
      title={`${theme.label} · ${swatch.label}`}
      aria-pressed={swatch.selected}
      style={`${swatchStyle(swatch.palette)}; ${swatch.selected ? "outline: 2px solid var(--app-theme-text-muted); outline-offset: 4px" : ""}`}
      onclick={() => onSelect?.(swatch.appearance)}
    >
      <span
        class="absolute -right-1 -bottom-1 flex h-5 w-5 items-center justify-center rounded-full border shadow-sm"
        style={indicatorStyle(swatch.palette)}
      >
        {#if swatch.appearance === "light"}
          <Sun aria-hidden="true" size={13} strokeWidth={2.2} />
        {:else}
          <Moon aria-hidden="true" size={12} strokeWidth={2.2} />
        {/if}
      </span>
    </button>
  {/each}
</div>
