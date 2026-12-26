<script lang="ts">
  import { Copy, Trash2 } from "@lucide/svelte";
  import ThemePreviewCircles from "./ThemePreviewCircles.svelte";
  import type { ThemeAppearanceMode, ThemeDefinition } from "./theme-types";

  type Props = {
    theme: ThemeDefinition;
    selectedLight: boolean;
    selectedDark: boolean;
    onSelect?: (themeId: string, appearance: ThemeAppearanceMode) => void;
    onDuplicate?: (themeId: string) => void;
    onRemove?: (themeId: string) => void;
  };

  let {
    theme,
    selectedLight,
    selectedDark,
    onSelect,
    onDuplicate,
    onRemove,
  }: Props = $props();

  const cardSelected = $derived(selectedLight || selectedDark);

  function selectTheme(appearance: ThemeAppearanceMode) {
    onSelect?.(theme.id, appearance);
  }
</script>

<article
  class="theme-card relative isolate min-w-0 rounded-md border p-3 transition-colors duration-150"
  data-selected={cardSelected}
>
  <ThemePreviewCircles
    {theme}
    {selectedLight}
    {selectedDark}
    onSelect={selectTheme}
  />

  <div class="mt-4 flex items-center gap-2">
    <button
      type="button"
      class="use-theme min-w-0 flex-1 cursor-pointer text-left text-sm font-semibold transition hover:opacity-75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus,#4c8dff)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--app-theme-surface,#101012)]"
      style="color: var(--app-theme-text, #f4f4f5)"
      aria-label={`Use ${theme.label} theme`}
      aria-pressed={cardSelected}
      onclick={() => selectTheme("system")}
    >
      <span class="block truncate">{theme.label}</span>
    </button>

    <button
      type="button"
      class="relative z-10 flex h-7 w-7 shrink-0 items-center justify-center rounded-sm transition hover:bg-[var(--app-theme-sidebar-row-hover,#1a1a1d)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus,#4c8dff)]"
      style="color: var(--app-theme-text-muted, #92939b)"
      aria-label={`Duplicate ${theme.label} theme`}
      title={`Duplicate ${theme.label}`}
      onclick={() => onDuplicate?.(theme.id)}
    >
      <Copy aria-hidden="true" size={15} />
    </button>

    {#if theme.removable && onRemove}
      <button
        type="button"
        class="relative z-10 flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[var(--app-theme-text-muted)] transition hover:bg-[var(--app-theme-error-surface)] hover:text-[var(--app-theme-error-foreground)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus)]"
        aria-label={`Delete ${theme.label} theme`}
        title={`Delete ${theme.label} theme`}
        onclick={() => onRemove?.(theme.id)}
      >
        <Trash2 aria-hidden="true" size={15} />
      </button>
    {/if}
  </div>
</article>

<style>
  /* Use native button clicks across the card, underneath the other actions. */
  .use-theme::after { content: ""; position: absolute; inset: 0; }
  .theme-card { background: var(--app-theme-surface); border-color: var(--app-theme-border-subtle); }
  .theme-card:hover { background: var(--app-theme-surface-raised); }
  .theme-card[data-selected="true"] { border-color: var(--app-theme-text-muted); }
</style>
