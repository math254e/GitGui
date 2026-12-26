<script lang="ts">
  import { integrationNames } from "$lib/workspace/integration-menu";
  import { untrack } from "svelte";
  import { modalDialog } from "./modal-dialog";
  import type { RepositoryPageModel } from "$lib/workspace/repository-routing";

  let { store }: { store: RepositoryPageModel } = $props();
  $effect(() => {
    // The workspace replaces status/snapshot after watch, wakeup, and reconnect.
    store.snapshot;
    store.activeRepositoryId;
    store.activeEnvironmentGeneration;
    store.client;
    if (typeof store.refreshIntegration === "function") untrack(() => void store.refreshIntegration());
  });
</script>

{#if store.changeReview}
  {@const review = store.changeReview}
  {@const switching = review.operation === "switch"}
  {@const verb = review.operation === "switch" || review.operation === "pull" ? review.operation : integrationNames[review.operation].toLowerCase()}
  {@const source = review.branch ?? review.head.slice(0, 10)}
  <dialog use:modalDialog aria-labelledby="change-review-title"
    oncancel={(event) => { event.preventDefault(); store.changeReview = null; }}
    class="m-auto w-[calc(100%_-_2rem)] max-w-md space-y-3 border border-[var(--app-theme-border)] bg-[var(--app-theme-surface-overlay)] p-4 text-sm text-[var(--app-theme-text)] shadow-xl backdrop:bg-black/50">
    <h2 id="change-review-title" class="break-words text-base font-semibold">
      {#if review.operation === "switch"}Switch to {review.target}?
      {:else if review.operation === "pull"}Pull into {source}?
      {:else if review.operation === "merge"}Merge {review.target} into {source}?
      {:else if review.operation === "rebase"}Rebase {source} onto {review.target}?
      {:else}{integrationNames[review.operation]} {review.target.slice(0, 10)} on {source}?{/if}
    </h2>
    <p class="break-words">{review.count} changed {review.count === 1 ? "file" : "files"} on <strong>{source}</strong>. The stash includes staged edits and untracked files.</p>
    {#if review.blocked}
      <p>Switching would overwrite local files. Save your changes in Stashes to switch safely.</p>
    {:else if switching}
      <p>Leave your work in Stashes for later, or bring your changes along if Git can switch safely.</p>
    {:else}
      <p>GitGui will restore your changes and staging after the {verb} finishes or you abort it here. If restoration conflicts, the stash stays available.</p>
    {/if}
    <div class="flex flex-wrap justify-end gap-2 pt-1">
      <button data-dialog-initial-focus onclick={() => store.changeReview = null}>Cancel</button>
      {#if switching && !review.blocked}
        <button disabled={store.gitActionPending} onclick={() => store.confirmChangeReview(false)}>Bring changes</button>
      {/if}
      <button class="primary" disabled={store.gitActionPending} onclick={() => store.confirmChangeReview(true)}>Stash and {verb}</button>
    </div>
  </dialog>
{/if}

{#if store.integrationError && !store.repositoryDisconnected}
  <div role="status" class="flex shrink-0 items-center gap-2 border-b border-[var(--app-theme-border)] px-3 py-1.5 text-xs text-[var(--app-theme-text)]">
    Couldn’t check the current Git operation.
    <button onclick={() => void store.refreshIntegration()}>Retry</button>
  </div>
{/if}

{#if store.rewritePushReview}
    <dialog use:modalDialog aria-label="Review rewritten push" oncancel={(event) => { event.preventDefault(); store.rewritePushReview = null; }} class="m-auto w-[calc(100%_-_2rem)] max-w-lg space-y-3 border border-[var(--app-theme-border)] bg-[var(--app-theme-surface)] p-5 text-sm text-[var(--app-theme-text)] shadow-xl backdrop:bg-black/50">
      <h2 class="font-semibold">Push rewritten branch?</h2>
      <p>Push <strong>{store.rewritePushReview.review.currentRef}</strong> to <strong>{store.rewritePushReview.review.remote}/{store.rewritePushReview.review.destinationRef}</strong>.</p>
      <p class="break-all text-xs">Local: {store.rewritePushReview.review.localOid}<br />Remote: {store.rewritePushReview.review.remoteOid}</p>
      {#if store.rewritePushReview.review.commitsRemoved === null}<p>The affected commits could not be fully determined.</p>{:else}<p>{store.rewritePushReview.review.commitsRemoved} commit(s) will no longer be reachable from this remote branch.</p>{/if}
      <p>This rewrites remote history. Collaborators who used the old commits may need to reconcile their work. Git will reject the push if the remote branch changes after this review.</p>
      <p>GitGui did not record the remote tip before the rebase, so review the current remote tip carefully.</p>
      <div class="flex justify-end gap-3"><button data-dialog-initial-focus onclick={() => store.rewritePushReview = null}>Cancel</button><button onclick={() => store.confirmRewritePush()}>Push rewritten branch</button></div>
    </dialog>
{/if}

{#if store.integrationRecoveryDialog}
    <dialog use:modalDialog aria-label="Confirm Git recovery" oncancel={(event) => { event.preventDefault(); store.integrationRecoveryDialog = null; }} class="m-auto w-[calc(100%_-_2rem)] max-w-md space-y-3 border border-[var(--app-theme-border)] bg-[var(--app-theme-surface)] p-5 text-sm text-[var(--app-theme-text)] shadow-xl backdrop:bg-black/50">
      <h2 class="font-semibold">{store.integrationRecoveryDialog.action === "abort" ? "Abort operation?" : "Skip this commit?"}</h2>
      <p>{store.integrationRecoveryDialog.action === "abort" ? "Git will attempt to restore the previous state. Resolution work may be lost, and the operation can fail if files changed." : "The current replayed commit's changes will be discarded."}</p>
      <div class="flex justify-end gap-3"><button data-dialog-initial-focus onclick={() => store.integrationRecoveryDialog = null}>Cancel</button><button disabled={!store.canIntegrate || !!store.integrationError} onclick={() => store.confirmIntegrationRecovery()}>Confirm</button></div>
    </dialog>
{/if}

<style>
  button { border: 1px solid var(--app-theme-border); border-radius: 3px; padding: 3px 8px; }
  button.primary { background: var(--app-theme-accent); color: var(--app-theme-accent-foreground); }
  button.primary:hover:not(:disabled) { background: var(--app-theme-accent-hover); }
  button:hover:not(:disabled) { background: var(--app-theme-toolbar-control-hover); }
  button:disabled { opacity: .45; }
</style>
