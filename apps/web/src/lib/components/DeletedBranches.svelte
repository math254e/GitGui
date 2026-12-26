<script lang="ts">
  import type { DeletedBranch } from "@gitgui/contracts";
  import FileTreeChevron from "./FileTreeChevron.svelte";

  let { entries, canRestoreBranch, onRestoreBranch }: {
    entries: DeletedBranch[];
    canRestoreBranch: boolean;
    onRestoreBranch?: (entry: DeletedBranch) => void;
  } = $props();

  const affected = $derived(entries.filter((entry) => entry.worktreePaths.length > 0));
  const ordered = $derived([...affected, ...entries.filter((entry) => !entry.worktreePaths.length)]);
  let open = $state(false);
  $effect(() => {
    if (affected.length) open = true;
  });
</script>

<section class={`flex min-h-0 flex-col border-b border-[var(--app-theme-sidebar-border-subtle)] ${open ? "flex-1" : "flex-none"}`}>
  <button type="button" class="sidebar-section-toggle" aria-expanded={open}
    aria-controls="gitgui-deleted-branches" onclick={() => open = !open}>
    <FileTreeChevron expanded={open} />
    <span class="truncate">Deleted branches</span>
    {#if affected.length}<span class="text-[var(--app-theme-warning-foreground)]">Missing branch</span>{/if}
    <span class="sidebar-section-count">{entries.length}</span>
  </button>
  {#if open}
    <div id="gitgui-deleted-branches" class="min-h-0 overflow-auto px-3 pb-2 text-xs">
      <p class="pb-1 text-[var(--app-theme-text-secondary)]">Saved for 30 days. Restore recreates the branch at the saved commit and leaves files untouched.</p>
      {#each ordered as entry}
        <div class="border-t border-[var(--app-theme-sidebar-border-subtle)] py-2">
          {#each entry.worktreePaths as path}
            <p class="mb-1 break-all text-[var(--app-theme-warning-foreground)]">Missing branch in {path}</p>
          {/each}
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <p class="truncate text-[13px]" title={entry.name}>{entry.name}</p>
              <p class="text-[var(--app-theme-text-secondary)]" title={`${entry.target} · ${new Date(entry.deletedAtMs).toLocaleString()}`}>
                <span class="font-mono">{entry.target.slice(0, 8)}</span> · {new Date(entry.deletedAtMs).toLocaleDateString()}
              </p>
            </div>
            <button type="button" class="border border-[var(--app-theme-sidebar-border)] px-2 py-1 hover:bg-[var(--app-theme-panel-row-hover)] disabled:opacity-50"
              aria-label={`Restore ${entry.name} at ${entry.target.slice(0, 8)}`}
              disabled={!canRestoreBranch || !onRestoreBranch} onclick={() => onRestoreBranch?.(entry)}>Restore</button>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</section>
