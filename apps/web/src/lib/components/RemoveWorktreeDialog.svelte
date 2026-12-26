<script lang="ts">
  import DeleteConfirmationDialog from "./DeleteConfirmationDialog.svelte";
  import BranchConcurrencyWarning from "./BranchConcurrencyWarning.svelte";

  let { open, path, branch, deleteBranch, forceBranchDeletion, canStash = false, stashBefore = false, onStashChange, loading, error, onConfirm, onCancel }: {
    open: boolean;
    path: string;
    branch: string | null;
    deleteBranch: boolean;
    forceBranchDeletion: boolean;
    canStash?: boolean;
    stashBefore?: boolean;
    onStashChange?: (value: boolean) => void;
    loading: boolean;
    error: string;
    onConfirm: () => void;
    onCancel: () => void;
  } = $props();
</script>

<DeleteConfirmationDialog
  {open} {loading} {error} {onConfirm} {onCancel}
  wide transitionColors={false} force={forceBranchDeletion}
  titleId="remove-worktree-title"
  title={deleteBranch ? "Remove worktree and delete branch?" : "Remove worktree?"}
  describedBy={[
    "remove-worktree-path",
    forceBranchDeletion && "remove-worktree-warning",
    deleteBranch && "remove-worktree-branch-concurrency",
  ].filter(Boolean).join(" ")}
  closeLabel="Close remove worktree dialog"
  confirmLabel={forceBranchDeletion ? "Remove and delete anyway" : deleteBranch ? "Remove and delete branch" : "Remove worktree"}
  loadingLabel="Removing…"
>
  {#if branch}<p class="break-all font-mono text-sm">{branch}</p>{/if}
  <p id="remove-worktree-path" class="mt-2 break-all font-mono text-xs text-[var(--app-theme-text-secondary)]">{path}</p>
  {#if canStash}
    <label class="mt-4 flex items-center gap-2 text-sm">
      <input type="checkbox" class="accent-[var(--app-theme-accent)]" disabled={loading} checked={stashBefore}
        onchange={(event) => onStashChange?.(event.currentTarget.checked)} />
      Stash local changes before removing
    </label>
    <p class="mt-1 text-xs text-[var(--app-theme-text-secondary)]">{#if stashBefore}
        Staged edits, unstaged edits and untracked files go to Stashes. Removal stops if Git finds ignored files.
      {:else}
        Git removes ignored files with this folder. Unsaved changes and untracked files block removal.
      {/if}</p>
  {/if}
  {#if forceBranchDeletion}<p id="remove-worktree-warning" class="mt-3 text-sm">Unmerged commits may become difficult to recover.</p>{/if}
  {#if deleteBranch}<BranchConcurrencyWarning action="delete" id="remove-worktree-branch-concurrency" />{/if}
</DeleteConfirmationDialog>
