<script lang="ts">
  import type { GitConflictReview } from "@gitgui/contracts";
  import { fileContentRevision } from "$lib/client-runtime/workspace";
  import { summarizeGitError } from "$lib/workspace/errors";
  import type { RepositoryPageModel } from "$lib/workspace/repository-routing";
  import ConflictEditor from "./ConflictEditor.svelte";

  // The parent keys this component by environment, repository and file.
  let { store, path }: { store: RepositoryPageModel; path: string } = $props();
  let review = $state.raw<GitConflictReview | null>(null);
  let loading = $state(true);
  let error = $state("");
  let reload = $state(0);
  const draft = $derived(store.conflictDraft);
  const stale = $derived(draft && draft.revision !== review?.revision);
  // Workspace publications can wrap an unchanged status in a new proxy.
  // Only the active file's revision, conflict state and HEAD affect this read.
  const contentRevision = $derived(store.activeRepositoryId
    ? fileContentRevision(store.workspaceState, store.activeRepositoryId, path) : 0);
  const conflictStatus = $derived.by(() => {
    const status = store.snapshot?.status;
    const file = store.activeConflict;
    return [status?.headOid, status?.currentBranch, file?.indexStatus, file?.worktreeStatus, file?.originalPath].join("\0");
  });

  $effect(() => {
    const client = store.client;
    const repositoryId = store.activeRepositoryId;
    store.activeEnvironmentGeneration;
    contentRevision;
    conflictStatus;
    reload;
    if (!client || !repositoryId || store.repositoryDisconnected) return;
    const controller = new AbortController();
    loading = true;
    error = "";
    void client.reviewConflict({ repositoryId, filePath: path }, controller.signal).then((next) => {
      if (!controller.signal.aborted) review = next;
    }).catch((failure) => {
      if (!controller.signal.aborted) error = summarizeGitError(failure);
    }).finally(() => {
      if (!controller.signal.aborted) loading = false;
    });
    return () => controller.abort();
  });
</script>

<section class="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--app-theme-canvas)] text-sm text-[var(--app-theme-text)]" aria-label="Conflict resolution">
  {#if error || (stale && review)}
    <div role="alert" class="flex flex-wrap items-center gap-2 border-b border-[var(--app-theme-border)] bg-[var(--app-theme-surface-raised)] p-3">
      <span class="min-w-0 flex-1 break-words">{error || "This file changed outside the editor. Copy any draft edits you want to keep before loading the new version."}</span>
      {#if error}
        <button onclick={() => reload++}>Retry</button>
      {:else}
        <button onclick={() => store.clearConflictDraft()}>Discard draft and reload</button>
      {/if}
      <button onclick={() => store.closeDiff()}>Close</button>
    </div>
    {#if draft}
      <textarea class="min-h-0 flex-1 resize-none bg-transparent p-3 font-mono text-xs" aria-label="Previous resolution draft" readonly value={draft.value}></textarea>
    {/if}
  {:else if review}
    {@const current = review}
    {#key current.revision}
      <ConflictEditor review={current} filePath={path} operation={store.integrationState?.kind}
        value={draft?.value ?? current.worktree ?? ""}
        disabled={loading || store.gitActionPending}
        onChange={(value) => {
          if (value === (current.worktree ?? "")) store.clearConflictDraft();
          else store.editConflict(path, current.revision, value);
        }}
        onResolve={(choice, content) => {
          if (!loading && !error && !stale && review === current) store.resolveConflict(path, current.revision, choice, content);
        }}
        onClose={() => store.closeDiff()} />
    {/key}
  {:else}
    <div role="status" class="m-auto flex items-center gap-3 p-4">
      {store.repositoryDisconnected ? "Reconnect to load this conflict." : "Loading conflict…"}
      <button onclick={() => store.closeDiff()}>Close</button>
    </div>
  {/if}
</section>

<style>
  button { border: 1px solid var(--app-theme-border); border-radius: 3px; padding: 3px 8px; }
  button:hover { background: var(--app-theme-toolbar-control-hover); }
</style>
