<script lang="ts">
  import DeleteConfirmationDialog from "./DeleteConfirmationDialog.svelte";

  let { open, tagName, loading, error, onConfirm, onCancel }: {
    open: boolean;
    tagName: string;
    loading: boolean;
    error: string;
    onConfirm: () => void;
    onCancel: () => void;
  } = $props();
</script>

<DeleteConfirmationDialog
  {open} {loading} {error} {onConfirm} {onCancel}
  titleId="delete-tag-title" title="Delete local tag?"
  describedBy="delete-tag-name"
  closeLabel="Close delete tag dialog"
  confirmLabel="Delete tag"
>
  <p id="delete-tag-name" class="break-all font-mono text-sm">{tagName}</p>
</DeleteConfirmationDialog>
