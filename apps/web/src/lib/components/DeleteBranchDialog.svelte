<script lang="ts">
  import DeleteConfirmationDialog from "./DeleteConfirmationDialog.svelte";
  import BranchConcurrencyWarning from "./BranchConcurrencyWarning.svelte";

  let { open, branchName, force, loading, error, onConfirm, onCancel }: {
    open: boolean;
    branchName: string;
    force: boolean;
    loading: boolean;
    error: string;
    onConfirm: () => void;
    onCancel: () => void;
  } = $props();
</script>

<DeleteConfirmationDialog
  {open} {force} {loading} {error} {onConfirm} {onCancel}
  titleId="delete-branch-title"
  title={force ? "Delete unmerged branch?" : "Delete local branch?"}
  describedBy={force ? "delete-branch-name delete-branch-warning delete-branch-concurrency" : "delete-branch-name delete-branch-concurrency"}
  closeLabel="Close delete branch dialog"
  confirmLabel={force ? "Delete anyway" : "Delete branch"}
>
  <p id="delete-branch-name" class="break-all font-mono text-sm">{branchName}</p>
  {#if force}
    <p id="delete-branch-warning" class="mt-3 text-sm leading-5 text-[var(--app-theme-text)]">Unmerged commits may become difficult to recover.</p>
  {/if}
  <BranchConcurrencyWarning action="delete" id="delete-branch-concurrency" />
</DeleteConfirmationDialog>
