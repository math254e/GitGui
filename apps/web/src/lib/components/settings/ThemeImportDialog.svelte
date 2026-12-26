<script lang="ts">
  import { modalDialog, dismissModalOnBackdrop } from "../modal-dialog";
  import { AlertCircle, Check, ClipboardPaste, FileJson, Upload, X as Close } from "@lucide/svelte";
  import { parseThemeFile } from "../../theme/themePalette";
  import type { ThemeDefinition } from "../../theme/types";

  export type ThemeImportDialogProps = {
    open?: boolean;
    onClose?: () => void;
    onImported?: (theme: ThemeDefinition) => void;
  };

  let {
    open = true,
    onClose,
    onImported,
  }: ThemeImportDialogProps = $props();

  let source = $state<"paste" | "file">("paste");
  let json = $state("");
  let fileName = $state("");
  let errorMessage = $state("");
  let parsedTheme = $state<ThemeDefinition | null>(null);
  let isDragging = $state(false);
  let fileInput = $state<HTMLInputElement | null>(null);
  let readVersion = 0;

  function clearSelection() {
    readVersion += 1;
    parsedTheme = null;
    errorMessage = "";
    fileName = "";
    isDragging = false;
  }

  $effect(() => {
    if (!open) return;
    return () => {
      clearSelection();
      source = "paste";
      json = "";
    };
  });

  function selectSource(next: "paste" | "file") {
    if (source === next) return;
    source = next;
    clearSelection();
    if (next === "paste" && json) updateJson(json);
  }

  function updateJson(value: string) {
    readVersion += 1;
    json = value;
    parsedTheme = null;
    const trimmed = value.trim();
    if (!trimmed) {
      errorMessage = source === "file" ? "The selected file is empty." : "Paste a theme JSON file to continue.";
      return;
    }

    try {
      parsedTheme = parseThemeFile(JSON.parse(trimmed));
      errorMessage = "";
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : "This theme file could not be read.";
    }
  }

  async function readFile(file: File | undefined) {
    if (!file) return;
    clearSelection();
    const version = readVersion;
    json = "";
    fileName = file.name;

    try {
      const contents = await file.text();
      if (version === readVersion) updateJson(contents);
    } catch {
      if (version === readVersion) errorMessage = "The selected file could not be read.";
    }
  }

  function handleFileChange(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    void readFile(input.files?.[0]);
    input.value = "";
  }

  function handleDrop(event: DragEvent) {
    event.preventDefault();
    isDragging = false;
    void readFile(event.dataTransfer?.files[0]);
  }

  function importTheme() {
    const theme = parsedTheme;
    if (!theme) return;
    onClose?.();
    onImported?.(theme);
  }

</script>

{#if open}
  <dialog use:modalDialog
      class="m-auto flex p-0 max-h-[min(720px,calc(100vh-2rem))] w-[calc(100%_-_2rem)] max-w-2xl flex-col overflow-hidden rounded-lg border shadow-[var(--app-theme-dialog-shadow)] backdrop:bg-[var(--app-theme-overlay)] backdrop:backdrop-blur-[2px]"
      style="background: var(--app-theme-surface-overlay, #111113); border-color: var(--app-theme-border, #27272c); color: var(--app-theme-text, #f4f4f5)"
      aria-modal="true"
      aria-labelledby="theme-import-title"
      aria-describedby="theme-import-description"
      tabindex="-1"
      oncancel={(event) => { event.preventDefault(); onClose?.(); }}
      onclick={(event) => dismissModalOnBackdrop(event, () => onClose?.())}
    >
      <header class="flex items-start justify-between gap-4 border-b px-5 py-4" style="border-color: var(--app-theme-border, #27272c)">
        <div>
          <p class="text-xs font-medium" style="color: var(--app-theme-text-muted, #92939b)">Theme library</p>
          <h2 id="theme-import-title" class="mt-1 text-base font-semibold">Import theme</h2>
          <p id="theme-import-description" class="mt-1 text-sm" style="color: var(--app-theme-text-muted, #92939b)">
            Add a version 1 GitGui theme from a JSON file or pasted text.
          </p>
        </div>
        <button
          type="button"
          class="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm transition hover:bg-[var(--app-theme-sidebar-row-hover,#1a1a1d)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus,#4c8dff)]"
          style="color: var(--app-theme-text-muted, #92939b)"
          aria-label="Close import theme dialog"
          onclick={() => onClose?.()}
        >
          <Close aria-hidden="true" size={17} />
        </button>
      </header>

      <div class="min-h-0 overflow-y-auto px-5 py-5">
        <div class="flex gap-1 rounded-md border p-1" style="background: var(--app-theme-surface, #0b0b0d); border-color: var(--app-theme-border, #27272c)" role="tablist" aria-label="Theme source">
          <button
            type="button"
            class="flex h-9 flex-1 items-center justify-center gap-2 rounded-sm px-3 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus,#4c8dff)]"
            style={`background: ${source === "paste" ? "var(--app-theme-sidebar-row-selected, #1e2030)" : "transparent"}; color: ${source === "paste" ? "var(--app-theme-text, #f4f4f5)" : "var(--app-theme-text-muted, #92939b)"}`}
            role="tab"
            aria-selected={source === "paste"}
            onclick={() => selectSource("paste")}
          >
            <ClipboardPaste aria-hidden="true" size={15} />
            Paste JSON
          </button>
          <button
            type="button"
            class="flex h-9 flex-1 items-center justify-center gap-2 rounded-sm px-3 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus,#4c8dff)]"
            style={`background: ${source === "file" ? "var(--app-theme-sidebar-row-selected, #1e2030)" : "transparent"}; color: ${source === "file" ? "var(--app-theme-text, #f4f4f5)" : "var(--app-theme-text-muted, #92939b)"}`}
            role="tab"
            aria-selected={source === "file"}
            onclick={() => selectSource("file")}
          >
            <Upload aria-hidden="true" size={15} />
            Choose file
          </button>
        </div>

        {#if source === "paste"}
          <label class="mt-4 block">
            <span class="mb-2 block text-sm font-semibold">Theme JSON</span>
            <textarea data-dialog-initial-focus
              class="min-h-64 w-full resize-y rounded-md border px-3 py-3 font-mono text-[12px] leading-5 outline-none transition placeholder:text-[var(--app-theme-placeholder,#686a73)] focus:border-[var(--app-theme-focus,#4c8dff)] focus:ring-2 focus:ring-[color-mix(in_srgb,var(--app-theme-focus,#4c8dff)_24%,transparent)]"
              style="background: var(--app-theme-surface, #17171a); border-color: var(--app-theme-border, #27272c); color: var(--app-theme-text, #f4f4f5)"
              placeholder={'{\n  "version": 1,\n  "name": "My theme",\n  "appearance": "dark",\n  "colors": { ... }\n}'}
              value={json}
              aria-label="Theme JSON"
              oninput={(event) => updateJson((event.currentTarget as HTMLTextAreaElement).value)}
            ></textarea>
          </label>
        {:else}
          <button
            type="button"
            class={`mt-4 flex min-h-44 w-full flex-col items-center justify-center rounded-sm border border-dashed px-6 text-center transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus,#4c8dff)] ${isDragging ? "bg-[var(--app-theme-sidebar-row-hover,#1a1a1d)]" : "hover:bg-[var(--app-theme-sidebar-row-hover,#1a1a1d)]"}`}
            style="border-color: var(--app-theme-border, #3b3c43); color: var(--app-theme-text-muted, #92939b)"
            onclick={() => fileInput?.click()}
            ondragover={(event) => {
              event.preventDefault();
              isDragging = true;
            }}
            ondragleave={() => (isDragging = false)}
            ondrop={handleDrop}
          >
            <span class="mb-3 flex h-10 w-10 items-center justify-center rounded-md" style="background: var(--app-theme-sidebar-row-selected, #1e2030); color: var(--app-theme-accent, #8d9cff)">
              <FileJson aria-hidden="true" size={20} />
            </span>
            <span class="text-sm font-semibold" style="color: var(--app-theme-text, #f4f4f5)">{fileName || "Choose a JSON theme file"}</span>
            <span class="mt-1 text-xs">Drop a file here or browse from your computer</span>
          </button>
          <input bind:this={fileInput} class="sr-only" type="file" accept="application/json,.json" aria-label="Choose theme JSON file" onchange={handleFileChange} />
        {/if}

        {#if errorMessage}
          <div class="mt-3 flex items-start gap-2 rounded-md border px-3 py-2.5 text-sm" style="background: var(--app-theme-error-surface, #351b1d); border-color: color-mix(in srgb, var(--app-theme-error,#f97066) 40%, transparent); color: var(--app-theme-error-foreground, #fff)" role="alert">
            <AlertCircle class="mt-0.5 shrink-0" aria-hidden="true" size={16} />
            <span>{errorMessage}</span>
          </div>
        {:else if parsedTheme}
          <div class="mt-3 flex items-start gap-3 rounded-md border border-[var(--app-theme-border-subtle)] bg-[var(--app-theme-surface-raised)] px-3 py-3" role="status">
            <span class="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm bg-[var(--app-theme-muted)] text-[var(--app-theme-text)]">
              <Check aria-hidden="true" size={15} />
            </span>
            <div class="min-w-0">
              <p class="text-sm font-semibold">{parsedTheme.label}</p>
              <p class="mt-0.5 truncate text-xs" style="color: var(--app-theme-text-muted, #92939b)">{parsedTheme.id} · {parsedTheme.appearance} palette validated</p>
            </div>
          </div>
        {/if}
      </div>

      <footer class="flex flex-col-reverse gap-2 border-t px-5 py-4 sm:flex-row sm:justify-end" style="border-color: var(--app-theme-border, #27272c)">
        <button
          type="button"
          class="h-9 rounded-sm px-3 text-sm font-semibold transition hover:bg-[var(--app-theme-sidebar-row-hover,#1a1a1d)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus,#4c8dff)]"
          style="color: var(--app-theme-text-muted, #92939b)"
          onclick={() => onClose?.()}
        >
          Cancel
        </button>
        <button
          type="button"
          class="inline-flex h-9 items-center justify-center gap-2 rounded-sm px-4 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus,#4c8dff)]"
          style="background: var(--app-theme-accent, #8d9cff); color: var(--app-theme-accent-foreground, #101116)"
          disabled={!parsedTheme}
          onclick={importTheme}
        >
          <Upload aria-hidden="true" size={15} />
          Import theme
        </button>
      </footer>
  </dialog>
{/if}
