<script lang="ts">
  import { onMount } from "svelte";
  import { acquireDiffRenderer } from "$lib/diff/renderer";
  import { fileContentRevision } from "$lib/client-runtime/workspace";
  import StashDetailsPanel from "$lib/components/StashDetailsPanel.svelte";
  import StashReviewDialog from "$lib/components/StashReviewDialog.svelte";
  import CommitDetailsPanel from "$lib/components/CommitDetailsPanel.svelte";
  import ConflictFile from "$lib/components/ConflictFile.svelte";
  import CommitFileDiffViewer from "$lib/components/CommitFileDiffViewer.svelte";
  import GitGraph from "$lib/components/GitGraph.svelte";
  import HistoryToolbar from "$lib/components/HistoryToolbar.svelte";
  import RepositoryDetailsPanel from "$lib/components/RepositoryDetailsPanel.svelte";
  import ResizablePaneGroup from "$lib/components/ResizablePaneGroup.svelte";
  import Sidebar from "$lib/components/Sidebar.svelte";
  import StartView from "$lib/components/StartView.svelte";
  import WorkingTreePanel from "$lib/components/WorkingTreePanel.svelte";
  import IntegrationPanel from "$lib/components/IntegrationPanel.svelte";
  import { getDesktopUi } from "$lib/updates/context.svelte";
  import type { RepositoryPageModel } from "$lib/workspace/repository-routing";

  let { store }: { store: RepositoryPageModel } = $props();
  const desktop = getDesktopUi();
  const showingFile = $derived(Boolean(store.selectedFile && (store.selectedCommit || store.selectedStash || store.changesSelected)));
  const canRewritePush = $derived(store.client?.serverWelcome.capabilities.includes("git.rewrite_push.execute")
    ? store.canStartIntegration && store.canIntegrate && !store.integrationState && !store.integrationError && !store.rewritePushReviewPending
    : undefined);

  function activeRepositoryPath() {
    const path = store.activeRepository?.root;
    if (!path) throw new Error("The repository folder is unavailable.");
    return path;
  }

  async function openRepositoryIn(method: "openRepositoryInVSCode" | "openRepositoryInExplorer") {
    const open = desktop[method];
    if (typeof open !== "function") {
      throw new Error("Restart GitGui to enable opening repositories in other apps.");
    }
    if (!store.canOpenActiveRepositoryLocally) throw new Error("Only local repositories can be opened in other apps.");
    await open(activeRepositoryPath());
  }

  onMount(() => {
    const renderer = acquireDiffRenderer();
    // A viewer reports initialization failures with Retry when opened.
    void renderer.ready.catch(() => {});
    return renderer.release;
  });
</script>

{#snippet fileViewer()}
  {#if store.activeConflict}
    {#key store.sidebarStateKey + "\0" + store.activeConflict.path}
      <ConflictFile {store} path={store.activeConflict.path} />
    {/key}
  {:else if store.selectedFile && store.snapshot}
    <CommitFileDiffViewer
      client={store.client!} environmentGeneration={store.activeEnvironmentGeneration}
      repositoryId={store.activeRepositoryId!}
      snapshot={store.snapshot}
      diffSource={store.selectedStash ? "stash" : store.changesSelected ? store.selectedFileSource : (store.comparingCommitToWorkingTree ? "commitWorkingTree" : "commit")}
      selectedStash={store.selectedStash}
      selectedCommit={store.selectedCommit}
      selectedFile={store.selectedFile}
      contentRevision={fileContentRevision(store.workspaceState, store.activeRepositoryId!, store.selectedFile.path)}
      onClose={() => store.closeDiff()}
      onApplyHunks={(params) => store.applySelectedHunks(params)}
      pending={store.gitUiActionPending}
    />
  {/if}
{/snippet}

{#snippet sidebar()}
  <Sidebar
    repositoryEnvironments={store.activeRepositoryEnvironments}
    locationContext={store.activeApplicationTab}
    onSwitchLocation={(target, source) => void store.switchScopedRepository?.(target, source)}
    onOpenLocationInNewTab={(target, source) => void store.openScopedRepository?.(target, source)}
    stashContextKey={store.stashContextKey}
    stashCapabilities={store.stashCapabilities}
    onSelectStash={(stash) => store.selectStash(stash)}
    onStashAction={(action, stash) => store.openStashAction(action, stash)}
    onRenameWorktreeBranch={(worktree) => store.openRenameWorktreeBranchDialog(worktree)}
    snapshot={store.snapshot}
    selectedStash={store.selectedStash}
    selectedCommit={store.selectedCommit}
    stateKey={store.sidebarStateKey}
    visibleRefKeys={store.visibleGraphRefKeys}
    onSelectRef={(ref) => store.selectRef(ref)}
    canSwitchBranch={!store.gitActionPending && Boolean(store.client?.serverWelcome.capabilities.includes("git.branch.switch"))}
    canCreateLocalBranch={!store.gitUiActionPending && (store.client?.serverWelcome.capabilities.includes("git.branch.create") ?? false)}
    onCreateLocalBranch={(ref) => store.openRemoteBranchDialog(ref)}
    canCreateWorktree={!store.gitUiActionPending && (store.client?.serverWelcome.capabilities.includes("git.worktree.create") ?? false)}
    onCreateWorktree={(ref) => store.createGraphWorktree(ref)}
    canRenameBranch={store.canRenameBranch}
    canDeleteBranch={store.canDeleteBranch}
    canRestoreBranch={store.canRestoreBranch}
    onRestoreBranch={(recovery) => store.restoreBranch(recovery)}
    canDeleteTag={store.canDeleteTag}
    canCheckoutTag={store.canCheckoutTag}
    canPushTag={store.canPushTag}
    onCheckoutTag={(tag) => store.checkoutTag(tag)}
    onPushTag={(tag) => store.pushTag(tag)}
    loadTagDetails={(tag) => store.loadTagDetails(tag)}
    onDeleteTag={(tag) => store.openDeleteTagDialog(tag)}
    canRemoveWorktree={store.canRemoveWorktree}
    onRemoveWorktree={(worktree, deleteBranch) => store.openRemoveWorktreeDialog(worktree, deleteBranch)}
    onRenameBranch={(ref) => store.openRenameBranchDialog(ref)}
    onDeleteBranch={(ref) => store.openDeleteBranchDialog(ref)}
    canIntegrate={store.canStartIntegration && !store.integrationError && (store.integrationState?.kind === "merge" || !store.integrationState)}
    canRebase={store.canRebaseCommit && !store.integrationError && (store.integrationState?.kind === "merge" || !store.integrationState)}
    onIntegrateBranch={(ref, action) => void store.openIntegrationReview(ref.name, action, ref.target)}
    {canRewritePush}
    onRewritePush={() => void store.openRewritePushReview()}
    onSwitchBranch={(branchName) => store.switchBranch(branchName)}
    onSwitchWorktree={(path) => void store.switchWorktree(path)}
    onOpenWorktreeInNewTab={(path) => void store.openWorktreeInNewTab(path)}
    onToggleRefs={(refs, visible) => store.toggleGraphRefs(refs, visible)}
  />
{/snippet}

{#snippet history()}
  <HistoryToolbar
    canPop={store.canPopStash}
    onFetch={() => store.fetchRepository()}
    onPull={() => store.pullRepository()}
    onPush={() => store.pushRepository()}
    onBranch={() => store.openBranchDialog()}
    onStash={() => store.openStashDialog()}
    onPop={() => store.popStash()}
    canOpenRepositoryLocally={store.canOpenActiveRepositoryLocally}
    repositoryKey={store.activeRepository?.root ?? ""}
    onOpenInVSCode={() => openRepositoryIn("openRepositoryInVSCode")}
    onOpenInExplorer={() => openRepositoryIn("openRepositoryInExplorer")}
    pending={store.gitUiActionPending}
    pendingKind={store.gitAction?.kind ?? null}
  />
  <div class="min-h-0 flex-1">
    {#key store.activeRepositoryId}
      <GitGraph
        canPullBranch={Boolean(store.client?.serverWelcome?.capabilities.includes("git.pull") && (store.integrationState?.kind === "merge" || !store.integrationState) && !store.integrationError)}
        canPushBranch={Boolean(store.client?.serverWelcome?.capabilities.includes("git.push") && (store.integrationState?.kind === "merge" || !store.integrationState) && !store.integrationError)}
        canPullOtherBranch={Boolean(store.client?.serverWelcome?.capabilities.includes("git.branch.pull"))}
        canPushOtherBranch={Boolean(store.client?.serverWelcome?.capabilities.includes("git.branch.push"))}
        canSwitchBranch={Boolean(store.client?.serverWelcome?.capabilities.includes("git.branch.switch") && (store.integrationState?.kind === "merge" || !store.integrationState) && !store.integrationError)}
        canCheckoutRemoteBranch={Boolean(store.client?.serverWelcome.capabilities.includes("git.branch.create"))}
        onCheckoutRemoteBranch={(branch) => store.openRemoteBranchDialog(branch)}
        canCheckoutCommit={Boolean(store.client?.serverWelcome.capabilities.includes("git.commit.checkout"))}
        onCheckoutCommit={(commit) => store.checkoutCommit(commit)}
        onPullBranch={(branch) => store.pullSelectedBranch(branch)}
        onPushBranch={(branch) => store.pushSelectedBranch(branch)}
        onSwitchBranch={(branch) => store.switchBranch(branch)}
        onApplyCommit={store.canApplyCommit ? (commit, action) => void store.openIntegrationReview(commit.hash, action) : undefined}
        onRebaseCommit={(commit) => void store.openIntegrationReview(commit.hash, "rebase")}
        integrationState={store.integrationState}
        onResolveConflicts={store.canEditConflicts ? () => store.openConflict() : undefined}
        canRecoverIntegration={store.canIntegrate && !store.integrationError}
        onIntegrationRecovery={(action) => store.requestIntegrationRecovery(action)}
        stashCapabilities={store.stashCapabilities}
        onSelectStash={(stash) => store.selectStash(stash)}
        onStashAction={(action, stash) => store.openStashAction(action, stash)}
        contextKey={store.stashContextKey}
        snapshot={store.graphSnapshot}
        repositoryId={store.activeRepositoryId}
        getRestoredScrollTop={(repositoryId) => store.graphScrollTopFor(repositoryId)}
        selectedStash={store.selectedStash}
        selectedCommit={store.selectedCommit}
        changesSelected={store.changesSelected}
        scrollToCommit={store.scrollToCommit}
        onScrollTopChange={(repositoryId, scrollTop) => store.rememberGraphScrollTop(repositoryId, scrollTop)}
        onScrollCommandHandled={(commandId) => store.finishScrollToCommit(commandId)}
        onSelectChanges={() => store.selectChanges()}
        onSelectCommit={(commit) => store.selectCommit(commit)}
        onCompareCommitToWorkingTree={(commit) => store.compareCommitToWorkingTree(commit)}
        onCreateBranch={(commit) => store.openBranchDialog(commit)}
        canCreateWorktree={Boolean(store.client?.serverWelcome.capabilities.includes("git.worktree.create"))}
        onCreateWorktree={(source) => store.createGraphWorktree(source)}
        onCreateTag={(commit) => store.openTagDialog(commit)}
        canCreateTag={store.canCreateTag}
        canRenameBranch={store.canRenameBranch}
        canDeleteBranch={store.canDeleteBranch}
        onRenameBranch={(ref) => store.openRenameBranchDialog(ref)}
        onDeleteBranch={(ref) => store.openDeleteBranchDialog(ref)}
        canIntegrate={store.canStartIntegration && !store.integrationError && (store.integrationState?.kind === "merge" || !store.integrationState)}
        canRebase={store.canRebaseCommit && !store.integrationError && (store.integrationState?.kind === "merge" || !store.integrationState)}
        onIntegrateBranch={(ref, action) => void store.openIntegrationReview(ref.name, action, ref.target)}
        pending={store.gitUiActionPending}
      />
    {/key}
  </div>
{/snippet}

{#snippet details()}
  {#if store.snapshot && store.changesSelected}
    <WorkingTreePanel
      contextKey={store.stashContextKey}
      integrationPending={!!store.integrationState && store.integrationState.kind !== "unknown"}
      canEditConflicts={store.canEditConflicts}
      canStageAllAndCommit={store.client?.serverWelcome.capabilities.includes("git.commit.stage_all")}
      canStashSelected={store.stashCapabilities.selected}
      onStashSelected={(source, files) => store.openSelectedStash(source, files)}
      snapshot={store.snapshot}
      selectedPaths={store.selectedChangePaths}
      selectedPathsSource={store.selectedChangeSource}
      onSelectionPathsChange={(paths, source) => store.selectChangePaths(paths, source)}
      onSelectFile={(file, source) => store.selectFile(file, source)}
      onStageFile={(file) => store.stageFile(file)}
      onStagePaths={(paths) => store.stagePaths(paths)}
      onUnstageFile={(file) => store.unstageFile(file)}
      onUnstagePaths={(paths) => store.unstagePaths(paths)}
      onStageAll={() => store.stageAll()}
      onUnstageAll={() => store.unstageAll()}
      onCommit={(draft) => store.commitChanges(draft)}
      draft={store.activeCommitDraft}
      amendInfo={store.amendInfo}
      amendLoading={store.amendLoading}
      onDraftChange={(draft) => store.changeCommitDraft(draft)}
      onAmendToggle={(enabled) => store.toggleAmend(enabled)}
      onDiscardPaths={(paths) => void store.openDiscard(paths)}
      disabled={store.gitUiActionPending}
      commitPending={store.commitPending}
      stageQueueWaiting={store.stageQueueWaiting}
      stageQueueLabel={store.stageQueueLabel}
    />
  {:else if store.snapshot && store.selectedStash}
    <StashDetailsPanel client={store.client!} environmentGeneration={store.activeEnvironmentGeneration} repositoryId={store.activeRepositoryId!}
      stash={store.selectedStash} selectedFile={store.selectedFile} onSelectFile={(file) => store.selectFile(file)} />
  {:else if store.snapshot && store.selectedCommit}
    <CommitDetailsPanel
      client={store.client!} environmentGeneration={store.activeEnvironmentGeneration}
      repositoryId={store.activeRepositoryId!}
      snapshot={store.snapshot}
      selectedCommit={store.selectedCommit}
      comparisonWithWorkingTree={store.comparingCommitToWorkingTree}
      onComparisonFiles={(hash, files) => store.reconcileComparisonFiles(hash, files)}
      selectedFile={store.selectedFile}
      onSelectFile={(file) => store.selectFile(file, store.comparingCommitToWorkingTree ? "commitWorkingTree" : "workingTree")}
    />
  {:else if store.snapshot}
    <RepositoryDetailsPanel snapshot={store.snapshot} />
  {/if}
{/snippet}

<div class="flex h-full min-h-0 flex-col">
  {#if store.snapshot}<IntegrationPanel {store} />{/if}
  {#if store.snapshot && (store.repositoryDisconnected || store.repositoryAvailability.canRetry)}
    <div role="status" class="flex items-center gap-3 border-b border-[var(--app-theme-border)] bg-[var(--app-theme-surface-raised)] px-3 py-1.5 text-xs text-[var(--app-theme-text)]">
      <span>{store.repositoryAvailability.environmentLabel}: {store.repositoryAvailability.title}. Showing saved data.</span>
      {#if store.repositoryAvailability.canRetry}
        <button type="button" class="rounded border border-[var(--app-theme-border)] px-2 py-1 hover:bg-[var(--app-theme-toolbar-control-hover)]" onclick={() => void store.retryActiveRepository()}>Retry</button>
      {/if}
    </div>
  {/if}
  <div class="min-h-0 flex-1 overflow-hidden">
    {#if !store.activeRepository}
      <StartView
        repositories={store.homeRepositories}
        loading={store.loading}
        error={store.startError}
        connectionError={store.connectionError}
        onChooseRepository={() => void store.chooseRepository()}
        onCreateRepository={() => void store.beginCreateRepository()}
        onRemoveRepository={(repositoryId) => void store.removeRepository(repositoryId)}
        canCreateRepository={store.isDesktop}
        onOpenRepository={(repositoryId) => void store.openRepository(repositoryId)}
        onRetryConnection={() => void store.retryLocalConnection()}
      />
    {:else if !store.snapshot}
      <div class="grid h-full min-h-0 place-items-center bg-[var(--app-theme-surface)] p-6 text-[var(--app-theme-text)]" role="status">
        <div class="max-w-md space-y-2 text-center">
          <p class="text-xs text-[var(--app-theme-text-muted)]">{store.repositoryAvailability.environmentLabel} · {store.activeRepository.title}</p>
          <p class="text-sm font-medium">{store.repositoryAvailability.title}</p>
          <p class="break-words text-xs text-[var(--app-theme-text-subtle)]">{store.repositoryAvailability.detail}</p>
          {#if store.repositoryAvailability.canRetry}
            <button type="button" class="mt-2 rounded border border-[var(--app-theme-border)] bg-[var(--app-theme-surface-raised)] px-3 py-1.5 text-xs hover:bg-[var(--app-theme-toolbar-control-hover)]" onclick={() => void store.retryActiveRepository()}>Retry</button>
          {/if}
        </div>
      </div>
    {:else if !store.largeScreen}
      <div class="compact-workspace grid h-full min-h-0 grid-cols-1 overflow-hidden">
        {#if showingFile}
          {@render sidebar()}
          <div class="h-full min-h-0">
            {@render fileViewer()}
          </div>
        {:else}
          {@render sidebar()}
          <div class="flex min-h-0 flex-col overflow-hidden">
            {@render history()}
          </div>
        {/if}
        {@render details()}
      </div>
    {:else}
      <div class="h-full min-h-0">
        <ResizablePaneGroup panes={store.largeScreenPanes} onResize={(id, width) => store.resizePane(id, width)}>
          {#snippet pane0()}
            {#if showingFile}
              {@render fileViewer()}
            {:else}
              {@render sidebar()}
            {/if}
          {/snippet}

          {#snippet pane1()}
            {#if !showingFile}
              <div class="flex h-full min-h-0 flex-col overflow-hidden">
                {@render history()}
              </div>
            {/if}
          {/snippet}

          {#snippet pane2()}
            {@render details()}
          {/snippet}
        </ResizablePaneGroup>
      </div>
    {/if}
  </div>
</div>

{#if store.stashReview}
  <StashReviewDialog review={store.stashReview} onSubmit={(value) => store.submitStashReview(value)} onCancel={() => store.stashReview = null} />
{/if}

<style>
  /* Keep navigation useful on small desktop windows instead of shrinking all
     three regions into shallow rows. Full desktop panes stay resizable. */
  @media (min-width: 768px) {
    .compact-workspace {
      grid-template-columns: 200px minmax(0, 1fr);
      grid-template-rows: minmax(0, 1fr) minmax(180px, 35%);
    }

    .compact-workspace > :global(:first-child) {
      grid-column: 1;
      grid-row: 1 / 3;
    }

    .compact-workspace > :global(:nth-child(2)) {
      grid-column: 2;
      grid-row: 1;
      min-width: 0;
    }

    .compact-workspace > :global(:nth-child(3)) {
      grid-column: 2;
      grid-row: 2;
      min-width: 0;
      border-top: 1px solid var(--app-theme-sidebar-border-subtle);
      border-left: 0;
    }
  }
</style>
