<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { browser } from "$app/environment";
  import { Toaster } from "svelte-sonner";
  import { provideWebApplicationRuntime } from "$lib/connection/runtime";
  import { provideWorkspaceStore } from "$lib/workspace";
  import {
    isSettingsRouteId,
    NEW_REPOSITORY_ROUTE_ID,
    isRepositoryRouteId,
  } from "$lib/workspace/routes";
  import { provideRepositoryRouteAdapter } from "$lib/workspace/repository-routing";
  import { createApplicationRouteAdapter } from "$lib/workspace/application-route-adapter";
  import { formatError } from "$lib/workspace/errors";
  import { readLegacyRouteEnvironment } from "./repo/legacy-environment";
  import DiscardChangesDialog from "$lib/components/DiscardChangesDialog.svelte";
  import DeleteBranchDialog from "$lib/components/DeleteBranchDialog.svelte";
  import DeleteTagDialog from "$lib/components/DeleteTagDialog.svelte";
  import TagFetchConflictDialog from "$lib/components/TagFetchConflictDialog.svelte";
  import { tagName } from "$lib/types/tags";
  import RemoveWorktreeDialog from "$lib/components/RemoveWorktreeDialog.svelte";
  import GitActionStatusBar from "$lib/components/GitActionStatusBar.svelte";
  import GitNameDialog from "$lib/components/GitNameDialog.svelte";
  import RepositoryPathDialog from "$lib/components/RepositoryPathDialog.svelte";
  import TopMenu from "$lib/components/TopMenu.svelte";
  import { readDesktopBridge } from "$lib/connection/platform";
  import { provideDesktopUi } from "$lib/updates/context.svelte";

  let { children } = $props();
  let startupError = $state("");

  function initializeWorkspace() {
    let runtime;
    try {
      // The browser may deny access to localStorage before start() can run.
      runtime = provideWebApplicationRuntime(undefined, { tabOwnership: "external" });
    } catch (error) {
      startupError = formatError(error) || "The connection runtime could not be initialized.";
      return null;
    }
    const store = provideWorkspaceStore(runtime);
    const legacyEnvironment = browser ? readLegacyRouteEnvironment(window) : undefined;
    provideRepositoryRouteAdapter(createApplicationRouteAdapter(store, legacyEnvironment));
    const desktopUi = provideDesktopUi(readDesktopBridge());
    return { runtime, store, desktopUi };
  }

  const workspace = initializeWorkspace();
  let mounted = false;
  async function startWorkspace() {
    if (!workspace) return;
    const { runtime, store } = workspace;
    try {
      await runtime.start();
      if (!mounted) return;
      const { error, registry } = runtime.state;
      // Do not migrate tabs using an empty catalog when registration failed.
      if (error && !registry.entries.length) {
        startupError = error;
        return;
      }
      store.start();
    } catch (error) {
      if (mounted) startupError = formatError(error) || "The workspace could not be initialized.";
    }
  }

  onMount(() => {
    mounted = true;
    workspace?.desktopUi.updates?.start();
    void startWorkspace();
  });

  onDestroy(() => {
    mounted = false;
    workspace?.desktopUi.updates?.stop();
    void workspace?.runtime.stop();
    workspace?.store.dispose();
  });

  const routeId = $derived(workspace?.store.currentRouteId ?? null);
  // The header highlights Start while the route resolves its repository.
  const activeView = $derived<"start" | "repo" | "settings" | "create">(
    isRepositoryRouteId(routeId)
      ? workspace?.store.activeRepository
        ? "repo"
        : "start"
      : isSettingsRouteId(routeId)
        ? "settings"
        : routeId === NEW_REPOSITORY_ROUTE_ID
          ? "create"
          : "start",
  );

  const toastOptions = {
    unstyled: true,
    classes: {
      toast: "group relative flex w-fit min-w-[240px] max-w-[320px] items-center gap-3 rounded-lg border px-4 py-3 text-sm shadow-lg",
      title: "font-semibold text-[var(--app-theme-text)]",
      description: "text-xs text-[var(--app-theme-text-muted)]",
      content: "flex min-w-0 flex-1 flex-col gap-0.5",
      icon: "flex h-4 w-4 shrink-0 items-center justify-center",
      closeButton: "absolute -top-2 -left-2 z-10 inline-flex h-6 w-6 items-center justify-center rounded-full border border-[var(--app-theme-border)] bg-[var(--app-theme-surface)] text-[var(--app-theme-text-muted)] shadow-sm hover:bg-[var(--app-theme-sidebar-row-hover)]",
      success: "border-[var(--app-theme-accent)]/45 bg-[var(--app-theme-surface-raised)] text-[var(--app-theme-text)]",
      error: "border-[var(--app-theme-error)]/45 bg-[var(--app-theme-surface-raised)] text-[var(--app-theme-text)]",
    },
  };
</script>

{#if startupError}
  <main class="grid h-screen place-content-center gap-3 bg-[var(--app-theme-canvas)] p-6 text-center text-[var(--app-theme-text)]">
    <p role="alert" class="break-words text-sm">Could not start GitGui. {startupError}</p>
    <button type="button" class="justify-self-center rounded border border-[var(--app-theme-border)] px-3 py-1 text-sm" onclick={() => window.location.reload()}>Reload</button>
  </main>
{:else if workspace}
  {@const store = workspace.store}
  {@const gitActionRunning = store.gitAction !== null}
  <Toaster position="bottom-left" offset={{ bottom: "40px", left: "24px" }} closeButton toastOptions={toastOptions} />

  <main class="grid h-screen min-h-0 grid-rows-[auto_minmax(0,1fr)_auto] bg-[var(--app-theme-canvas)] text-[var(--app-theme-text)]">
    <TopMenu
      {activeView}
      activeRepoId={store.applicationTabs.activeTabId}
      tabs={store.repoTabs}
      onShowStart={() => void store.showStartView()}
      onShowSettings={() => void store.showSettingsView()}
      onSelectRepo={(tabId) => void store.selectApplicationTab(tabId)}
      onCloseRepo={(tabId) => void store.closeApplicationTab(tabId)}
      onMoveRepo={(id, target, side) => void store.moveRepositoryTab(id, target, side)}
    />

    <section class="min-h-0 overflow-hidden">
      {@render children()}
    </section>

    {#if activeView === "repo" && store.activeRepository}
      <GitActionStatusBar label={store.gitAction?.label ?? null} />
    {/if}
  </main>

  <DiscardChangesDialog
    open={store.discardDialog !== null}
    files={store.discardDialog?.files ?? []}
    loading={store.discardDialog?.loading ?? false}
    onConfirm={(files, deleteUntracked) => store.confirmDiscard(files, deleteUntracked)}
    onCancel={() => { store.discardDialog = null; }}
  />

  <RepositoryPathDialog
    canOpen={store.pathOpenAvailability.allowed}
    unavailableReason={store.pathOpenAvailability.reason}
    open={store.repositoryPathDialogOpen}
    value={store.repositoryPathValue}
    error={store.repositoryPathError}
    loading={store.repositoryPathPending}
    allowCancelWhileLoading
    environmentLabel={store.environmentEntries.find((entry) => entry.registration.environmentId === store.repositoryPathEnvironmentId)?.registration.displayName ?? ""}
    onValueChange={(value) => {
      store.repositoryPathValue = value;
      store.repositoryPathError = "";
    }}
    onSubmit={() => void store.submitRepositoryPath()}
    onCancel={() => store.closeRepositoryPathDialog()}
  />

  <GitNameDialog
    open={store.gitNameDialogKind !== null}
    kind={store.gitNameDialogKind ?? "branch"}
    value={store.gitNameDialogValue}
    loading={gitActionRunning}
    error={store.gitNameDialogError}
    startPoint={store.gitNameDialogContext?.startPoint}
    checkout={store.gitNameDialogCheckout}
    onCheckoutChange={(checked) => { store.gitNameDialogCheckout = checked; }}
    onValueChange={(value) => {
      store.gitNameDialogValue = value;
      store.gitNameDialogError = "";
    }}
    onSubmit={() => store.submitGitNameDialog()}
    onCancel={() => store.closeGitNameDialog()}
  />

  <DeleteBranchDialog
    open={store.deleteBranchDialog !== null}
    branchName={store.deleteBranchDialog?.branch.shortName ?? ""}
    force={store.deleteBranchDialog?.force ?? false}
    loading={gitActionRunning}
    error={store.deleteBranchDialog?.error ?? ""}
    onConfirm={() => store.confirmDeleteBranch()}
    onCancel={() => { if (!gitActionRunning) store.deleteBranchDialog = null; }}
  />

  <DeleteTagDialog
    open={store.deleteTagDialog !== null}
    tagName={store.deleteTagDialog ? tagName(store.deleteTagDialog.tag) : ""}
    loading={gitActionRunning}
    error={store.deleteTagDialog?.error ?? ""}
    onConfirm={() => store.confirmDeleteTag()}
    onCancel={() => { if (!gitActionRunning) store.deleteTagDialog = null; }}
  />

  <TagFetchConflictDialog review={store.tagFetchReview} loading={gitActionRunning}
    onToggle={(name, selected) => store.toggleFetchedTag(name, selected)} onConfirm={() => store.confirmFetchedTags()}
    onCancel={() => { if (!gitActionRunning) store.tagFetchReview = null; }} />

  <RemoveWorktreeDialog
    open={store.removeWorktreeDialog !== null}
    path={store.removeWorktreeDialog?.worktree.path ?? ""}
    branch={store.removeWorktreeDialog?.worktree.branch ?? null}
    deleteBranch={store.removeWorktreeDialog?.deleteBranch ?? false}
    forceBranchDeletion={store.removeWorktreeDialog?.forceBranchDeletion ?? false}
    canStash={store.client?.serverWelcome.capabilities.includes("git.stash_before") ?? false}
    stashBefore={store.removeWorktreeDialog?.stashBefore ?? false}
    onStashChange={(value) => { if (store.removeWorktreeDialog) store.removeWorktreeDialog.stashBefore = value; }}
    loading={gitActionRunning}
    error={store.removeWorktreeDialog?.error ?? ""}
    onConfirm={() => store.confirmRemoveWorktree()}
    onCancel={() => { if (!gitActionRunning) store.removeWorktreeDialog = null; }}
  />
{/if}
