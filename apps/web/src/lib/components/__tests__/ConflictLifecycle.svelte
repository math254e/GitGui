<script lang="ts">
  import type { WorkspaceStore } from "$lib/workspace/workspace-store.svelte";
  import GitGraph from "../GitGraph.svelte";
  import IntegrationPanel from "../IntegrationPanel.svelte";
  import ConflictFile from "../ConflictFile.svelte";
  let { store }: { store: WorkspaceStore } = $props();
</script>

<IntegrationPanel {store} />
{#if store.activeConflict}
  {#key store.activeConflict.path}
    <ConflictFile {store} path={store.activeConflict.path} />
  {/key}
{:else if !store.selectedFile}
  <GitGraph
    snapshot={store.graphSnapshot}
    repositoryId={store.activeRepositoryId}
    selectedCommit={store.selectedCommit}
    changesSelected={store.changesSelected}
    integrationState={store.integrationState}
    onResolveConflicts={store.canEditConflicts ? () => store.openConflict() : undefined}
    canRecoverIntegration={store.canIntegrate && !store.integrationError}
    onIntegrationRecovery={(action) => store.requestIntegrationRecovery(action)}
    pending={store.gitUiActionPending}
    onSelectChanges={() => store.selectChanges()}
    scrollToCommit={null}
    getRestoredScrollTop={() => 0}
    onScrollTopChange={() => {}}
    onScrollCommandHandled={() => {}}
    onSelectCommit={() => {}}
    onCompareCommitToWorkingTree={() => {}}
  />
{/if}
