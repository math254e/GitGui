<script lang="ts">
  import type { UnresolvedFile } from "@pierre/diffs";
  import { onMount } from "svelte";
  import { acquireDiffRenderer } from "$lib/diff/renderer";
  import { DIFF_THEME_NAMES, DIFF_VIEW_UNSAFE_CSS, enableDiffExpansion } from "$lib/theme/diffTheme";
  import { themeStore } from "$lib/theme/useTheme";
  import type { ConflictBlock } from "./conflict-markers";

  let { filePath, value, blocks, markerSize, index, disabled, onAccept, onEdit }: {
    filePath: string;
    value: string;
    blocks: ConflictBlock[];
    markerSize: number;
    index: number;
    disabled: boolean;
    onAccept: (next: string, resolved: number) => void;
    onEdit: () => void;
  } = $props();

  let host: HTMLDivElement;
  let appearance = $state(themeStore.getSnapshot().resolvedAppearance);
  let failed = $state(false);
  let loading = $state(true);
  let container = $state.raw<HTMLElement>();
  onMount(() => themeStore.subscribe((theme) => appearance = theme.resolvedAppearance));

  // Keep the text scrollable and selectable during reads and for read-only sessions.
  function setDisabled(node: HTMLElement, locked: boolean) {
    node.shadowRoot?.querySelectorAll<HTMLButtonElement>("[data-merge-conflict-action]")
      .forEach((button) => { button.disabled = locked; });
  }
  $effect(() => { if (container) setDisabled(container, disabled); });

  // Keep the Edit block target visible even if two conflicts fit on screen.
  function markActive(node: HTMLElement, current: number) {
    const shadow = node.shadowRoot;
    const active = shadow?.querySelector<HTMLElement>(
      `[data-merge-conflict-conflict-index="${current}"]`,
    );
    shadow?.querySelector("[data-gitgui-active]")?.removeAttribute("data-gitgui-active");
    active?.closest("[data-merge-conflict-actions]")?.setAttribute("data-gitgui-active", "");
    return active;
  }
  $effect(() => {
    if (!container) return;
    const active = markActive(container, index);
    if (!active) return;
    const top = active.getBoundingClientRect().top - host.getBoundingClientRect().top;
    host.scrollTop += top - 60;
  });

  $effect(() => {
    const original = value;
    const file = filePath;
    const ranges = blocks;
    const mode = appearance;
    const width = markerSize;
    const resources = acquireDiffRenderer();
    let disposed = false;
    let viewer: UnresolvedFile | undefined;
    loading = true;
    failed = false;
    container = undefined;

    void resources.ready.then(({ library, workers }) => {
      if (disposed) return;
      // Pierre expects at least seven marker characters and a marker at column zero.
      // Widen only Git's delimiters in the display copy, preserving literal source.
      const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
      const source = original.slice(bom.length);
      const lines = width < 7 ? source.split("\n") : null;
      let context = 6;
      for (const block of ranges) {
        if (lines) {
          for (const n of [block.line, block.baseLine, block.separatorLine, block.lastLine]) {
            if (n != null) lines[n - 1] = lines[n - 1][0].repeat(7 - width) + lines[n - 1];
          }
        }
        // A diff3 ancestor must stay within one Pierre hunk.
        if (block.baseLine) context = Math.max(context, block.separatorLine - block.baseLine);
      }
      const contents = lines?.join("\n") ?? source;
      viewer = new library.UnresolvedFile({
        theme: DIFF_THEME_NAMES[mode], themeType: mode,
        unsafeCSS: DIFF_VIEW_UNSAFE_CSS + `
          [data-merge-conflict-action]:disabled { opacity: .5; cursor: default; }
          [data-gitgui-active] { box-shadow: inset 3px 0 var(--app-theme-accent); }
        `,
        disableFileHeader: true, disableErrorHandling: true,
        maxContextLines: context, lineDiffType: "none", tokenizeMaxLineLength: 1000,
        tokenizeMaxLength: contents.length > 256 * 1024 ? 0 : 20_000,
        onPostRender(node, _, phase) {
          if (disposed || phase === "unmount") return;
          const controls = node.shadowRoot?.querySelectorAll('[data-merge-conflict-action="current"]');
          if (!node.shadowRoot?.querySelector("pre")) return;
          enableDiffExpansion(node);
          loading = false;
          failed = controls?.length !== ranges.length;
          setDisabled(node, disabled);
          markActive(node, index);
          container = node;
        },
        onMergeConflictAction({ conflict, resolution }, instance) {
          if (disposed || disabled || failed || value !== original) return;
          const i = conflict.conflictIndex;
          const block = ranges[i];
          // Git matches the configured marker width exactly. Refuse any ambiguity.
          if (!block || block.line !== conflict.startLineNumber || block.lastLine !== conflict.endLineNumber ||
              block.separatorLine !== conflict.separatorLineNumber || block.baseLine !== conflict.baseMarkerLineNumber) {
            failed = true;
            return;
          }
          try {
            const result = instance.resolveConflict(i, resolution);
            if (!result) throw new Error("Missing conflict");
            let next = bom + result.file.contents;
            if (lines) {
              // Restore the original width of markers in the untouched blocks.
              const prefix = lines.slice(0, block.line - 1).join("\n").length + (block.line > 1 ? 1 : 0);
              const suffix = lines.slice(block.lastLine).join("\n").length;
              const replacement = result.file.contents.slice(prefix, result.file.contents.length - suffix);
              next = original.slice(0, block.start) + replacement + original.slice(block.end);
            }
            onAccept(next, i);
          } catch {
            failed = true;
          }
        },
      }, workers);
      viewer.render({ file: { name: file, contents }, containerWrapper: host });
    }).catch(() => { if (!disposed) failed = true; });

    // UnresolvedFile initializes from one immutable input. Undo and manual edits
    // need a fresh instance, including when a previous highlight is still pending.
    return () => {
      disposed = true;
      viewer?.cleanUp();
      resources.release();
    };
  });
</script>

{#if failed}
  <div role="alert">
    Couldn’t display these conflict markers.
    <button onclick={onEdit}>Edit result</button>
  </div>
{:else if loading}
  <p role="status">Loading conflict…</p>
{/if}
<div class="pierre" bind:this={host} hidden={failed}></div>

<style>
  .pierre { flex: 1; min-height: 160px; overflow: auto; user-select: text; }
  [role="alert"], p { padding: 10px 12px; color: var(--app-theme-text-muted); }
  button { color: var(--app-theme-accent); text-decoration: underline; cursor: pointer; }
</style>
