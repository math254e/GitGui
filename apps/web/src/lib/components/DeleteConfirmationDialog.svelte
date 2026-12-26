<script lang="ts">
  import { tick, type Snippet } from "svelte";
  import { X } from "@lucide/svelte";
  import { syncModalDialog } from "./modal-dialog";

  let {
    open, title, titleId, describedBy, closeLabel, confirmLabel, loadingLabel = "Deleting…",
    wide = false, transitionColors = true, force = false, loading, error, onConfirm, onCancel, children,
  }: {
    open: boolean;
    title: string;
    titleId: string;
    describedBy: string;
    closeLabel: string;
    confirmLabel: string;
    loadingLabel?: string;
    wide?: boolean;
    transitionColors?: boolean;
    force?: boolean;
    loading: boolean;
    error: string;
    onConfirm: () => void;
    onCancel: () => void;
    children: Snippet;
  } = $props();

  let dialog: HTMLDialogElement;
  let cancelButton: HTMLButtonElement;

  function focusCancel() {
    if (dialog?.open) cancelButton?.focus();
  }

  $effect(() => syncModalDialog(dialog, open, focusCancel));

  // An unmerged branch can require a second confirmation in the same open dialog.
  $effect(() => {
    if (force) void tick().then(focusCancel);
  });
</script>

<dialog bind:this={dialog}
  class={`m-auto w-[calc(100%_-_2rem)] ${wide ? "max-w-[480px]" : "max-w-[420px]"} overflow-hidden rounded-lg border border-[var(--app-theme-border)] bg-[var(--app-theme-surface-overlay)] p-0 text-[var(--app-theme-text)] shadow-[var(--app-theme-dialog-shadow)] backdrop:bg-black/55`}
  aria-labelledby={titleId} aria-describedby={describedBy}
  oncancel={(event) => { event.preventDefault(); if (!loading) onCancel(); }}>
  <header class="flex items-center justify-between gap-3 border-b border-[var(--app-theme-border)] px-4 py-2.5">
    <h2 id={titleId} class="text-sm font-semibold">{title}</h2>
    <button type="button" disabled={loading} onclick={onCancel} aria-label={closeLabel}
      class={`flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-[var(--app-theme-text-muted)] hover:bg-[var(--app-theme-sidebar-row-hover)] ${transitionColors ? "transition-colors hover:text-[var(--app-theme-text)]" : ""} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus)] disabled:opacity-45`}>
      <X aria-hidden="true" size={15} />
    </button>
  </header>
  <div class="px-4 py-4">
    {@render children()}
    {#if error}<p class="mt-3 whitespace-pre-wrap text-xs text-[var(--app-theme-error)]" role="alert">{error}</p>{/if}
    <footer class="mt-4 flex justify-end gap-2">
      <button bind:this={cancelButton} type="button" disabled={loading} onclick={onCancel}
        class:transition-colors={transitionColors}
        class="h-8 rounded-sm border border-[var(--app-theme-border)] bg-[var(--app-theme-surface-raised)] px-3 text-sm font-medium text-[var(--app-theme-text-secondary)] hover:bg-[var(--app-theme-sidebar-row-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus)] disabled:opacity-45">Cancel</button>
      <button type="button" disabled={loading} onclick={onConfirm}
        class:transition-colors={transitionColors}
        class="h-8 rounded-sm border border-[var(--app-theme-error)] bg-[var(--app-theme-error-surface)] px-3 text-sm font-medium text-[var(--app-theme-error)] hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus)] disabled:opacity-45">
        {loading ? loadingLabel : confirmLabel}
      </button>
    </footer>
  </div>
</dialog>
