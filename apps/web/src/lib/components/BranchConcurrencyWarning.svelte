<script lang="ts">
  let { action, id }: { action: "rename" | "delete"; id: string } = $props();
</script>

<p {id} class="mt-3 text-xs leading-5 text-[var(--app-theme-text-secondary)]">
  {#if action === "rename"}
    A concurrent Git operation can interrupt the rename and leave both branch names.
  {:else}
    A concurrent checkout can leave a worktree pointing to a deleted branch.
  {/if}
  Avoid other Git operations on this repository until this action finishes.
</p>
