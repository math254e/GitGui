<script lang="ts">
  import StartView from "$lib/components/StartView.svelte";
  import { useWorkspaceStore } from "$lib/workspace";

  const store = useWorkspaceStore();
</script>

<StartView
  loading={!store.applicationReady}
  error={store.startError}
  connectionError={store.connectionError}
  openUnavailableReason={store.selectedRepositoryActions.open.reason}
  createUnavailableReason={store.selectedRepositoryActions.create.reason}
  onRetryConnection={() => void store.retryLocalConnection()}
  groupedRepositories={store.groupedHomeRepositories}
  onOpenScopedRepository={(target) => void store.openScopedRepository(target)}
  onRemoveScopedRepository={(target) => void store.removeScopedRepository(target)}
  environments={store.operationEnvironments}
  environmentCatalogs={store.homeEnvironmentCatalogs}
  onRetryEnvironmentCatalog={(id) => void store.retryEnvironmentCatalog(id)}
  onChooseRepositoryForEnvironment={(id) => void store.chooseRepositoryForEnvironment(id)}
  onCreateRepositoryForEnvironment={(id) => void store.beginCreateRepository(id)}
/>
