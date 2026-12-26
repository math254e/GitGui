<script lang="ts">
  import type { Snippet } from "svelte";
  import DeletedBranches from "./DeletedBranches.svelte";
  import BranchTree from "$lib/components/BranchTree.svelte";
  import FileTreeChevron from "$lib/components/FileTreeChevron.svelte";
  import WorktreeTree from "$lib/components/WorktreeTree.svelte";
  import RepositoryLocations from "$lib/components/RepositoryLocations.svelte";
  import type { RepositoryLocationEnvironment } from "$lib/components/repository-locations";
  import type { ScopedRepositoryRef } from "@gitgui/client-runtime/workspace";
  import TagTree from "$lib/components/TagTree.svelte";
  import { tagName } from "$lib/types/tags";
  import type { CommitInfo, CommitRef, DeletedBranch, GitTagDetails, RepositorySnapshot, StashInfo, WorktreeInfo } from "@gitgui/contracts";

  import StashTree from "./StashTree.svelte";
  import { unsupportedStashActions, type StashCapabilities } from "$lib/workspace/stash-menu";
  import type { StashAction } from "$lib/workspace/stash-operations";

  type Props = {
    repositoryEnvironments?: readonly RepositoryLocationEnvironment[];
    locationContext?: { tabId: string; target: ScopedRepositoryRef } | null;
    onSwitchLocation?: (target: ScopedRepositoryRef, source: { tabId: string; target: ScopedRepositoryRef }) => void;
    onOpenLocationInNewTab?: (target: ScopedRepositoryRef, source: { tabId: string; target: ScopedRepositoryRef }) => void;
    stashContextKey?: string | null;
    selectedStash?: StashInfo | null;
    stashCapabilities?: StashCapabilities;
    onSelectStash?: (stash: StashInfo) => void;
    onStashAction?: (action: StashAction, stash: StashInfo) => void;
    snapshot: RepositorySnapshot | null;
    selectedCommit: CommitInfo | null;
    stateKey: string | null;
    visibleRefKeys?: ReadonlySet<string>;
    onSelectRef?: (ref: CommitRef) => void;
    onSwitchBranch?: (branchName: string) => void;
    canSwitchBranch?: boolean;
    canCreateLocalBranch?: boolean;
    onCreateLocalBranch?: (branch: CommitRef) => void;
    canCreateWorktree?: boolean;
    onCreateWorktree?: (branch: CommitRef) => void;
    onSwitchWorktree?: (path: string) => void;
    onOpenWorktreeInNewTab?: (path: string) => void;
    onToggleRefs?: (refs: CommitRef[], visible: boolean) => void;
    canRenameBranch?: boolean;
    canDeleteBranch?: boolean;
    canRestoreBranch?: boolean;
    onRestoreBranch?: (recovery: DeletedBranch) => void;
    onRenameBranch?: (branch: CommitRef) => void;
    onDeleteBranch?: (branch: CommitRef) => void;
    canIntegrate?: boolean;
    canRebase?: boolean;
    onIntegrateBranch?: (branch: CommitRef, action: "merge" | "rebase") => void;
    canRewritePush?: boolean;
    onRewritePush?: () => void;
    canDeleteTag?: boolean;
    onDeleteTag?: (tag: CommitRef) => void;
    canCheckoutTag?: boolean;
    canPushTag?: boolean;
    onCheckoutTag?: (tag: CommitRef) => void;
    onPushTag?: (tag: CommitRef) => void;
    loadTagDetails?: (tag: CommitRef) => Promise<GitTagDetails>;
    canRemoveWorktree?: boolean;
    onRemoveWorktree?: (worktree: WorktreeInfo, deleteBranch: boolean) => void;
    onRenameWorktreeBranch?: (worktree: WorktreeInfo) => void;
  };

  const sidebarStateStoragePrefix = "gitgui.sidebarSections.v1";
  const defaultOpen = {
    LocalBranches: true,
    RemoteBranches: true,
    Tags: true,
    Worktrees: true,
    Stashes: false,
  };
  type SidebarSections = typeof defaultOpen;

  let {
    repositoryEnvironments = [], locationContext = null, onSwitchLocation = () => {}, onOpenLocationInNewTab = () => {},
    stashContextKey = null, selectedStash = null, stashCapabilities = unsupportedStashActions, onSelectStash = () => {}, onStashAction = () => {},
    snapshot,
    selectedCommit,
    stateKey: repositoryStateKey,
    visibleRefKeys = new Set<string>(),
    onSelectRef,
    onSwitchBranch,
    canSwitchBranch = false,
    canCreateLocalBranch = false,
    onCreateLocalBranch,
    canCreateWorktree = false,
    onCreateWorktree,
    onSwitchWorktree,
    onOpenWorktreeInNewTab,
    onToggleRefs,
    canRenameBranch = false,
    canDeleteBranch = false,
    canRestoreBranch = false, onRestoreBranch,
    onRenameBranch,
    onDeleteBranch,
    canIntegrate,
    canRebase,
    onIntegrateBranch,
    canRewritePush,
    onRewritePush,
    canDeleteTag = false,
    onDeleteTag,
    canCheckoutTag = false, canPushTag = false, onCheckoutTag, onPushTag, loadTagDetails,
    canRemoveWorktree = false,
    onRemoveWorktree,
    onRenameWorktreeBranch,
  }: Props = $props();

  let open = $state<SidebarSections>({ ...defaultOpen });
  // Replacing the page model must not restore preferences or dismiss cards for the same key.
  const stateKey = $derived(repositoryStateKey);

  const localBranches = $derived(snapshot?.refs.filter((ref) => ref.refType === "localBranch") ?? []);
  const remoteBranches = $derived(snapshot?.refs.filter((ref) => ref.refType === "remoteBranch") ?? []);
  const tagCollator = new Intl.Collator(undefined, { numeric: true });
  const repositoryRefs = $derived(snapshot?.refs ?? []);
  const repositoryCommits = $derived(snapshot?.commits ?? []);
  const tags = $derived(repositoryRefs.filter((ref) => ref.refType === "tag")
    .sort((a, b) => tagCollator.compare(tagName(a), tagName(b))));
  const commitsByHash = $derived(new Map(repositoryCommits.map((commit) => [commit.hash, commit])));

  function toggle(section: keyof typeof open) {
    open[section] = !open[section];
    persistOpenState();
  }

  $effect(() => {
    open = stateKey ? readOpenState(stateKey) : { ...defaultOpen };
  });

  function storageKey(key: string) {
    return `${sidebarStateStoragePrefix}:${encodeURIComponent(key)}`;
  }

  function readOpenState(key: string): SidebarSections {
    const fallback = { ...defaultOpen };

    try {
      const stored = localStorage.getItem(storageKey(key));
      if (!stored) {
        return fallback;
      }

      const parsed: unknown = JSON.parse(stored);
      if (!parsed || typeof parsed !== "object") {
        return fallback;
      }

      const value = parsed as Partial<Record<keyof SidebarSections, unknown>>;
      return {
        LocalBranches: typeof value.LocalBranches === "boolean" ? value.LocalBranches : fallback.LocalBranches,
        RemoteBranches: typeof value.RemoteBranches === "boolean" ? value.RemoteBranches : fallback.RemoteBranches,
        Tags: typeof value.Tags === "boolean" ? value.Tags : fallback.Tags,
        Worktrees: typeof value.Worktrees === "boolean" ? value.Worktrees : fallback.Worktrees,
        Stashes: typeof value.Stashes === "boolean" ? value.Stashes : fallback.Stashes,
      };
    } catch {
      return fallback;
    }
  }

  function persistOpenState() {
    if (!stateKey) {
      return;
    }

    try {
      localStorage.setItem(storageKey(stateKey), JSON.stringify(open));
    } catch {
      // Sidebar preferences are best-effort and must not affect repository UI.
    }
  }
</script>

{#snippet section(key: keyof SidebarSections, id: string, label: string, count: number, content: Snippet)}
  <section class={`flex min-h-0 flex-col border-b border-[var(--app-theme-sidebar-border-subtle)] last:border-b-0 ${open[key] ? 'flex-1 pb-2' : 'flex-none'}`}>
    <button
      type="button"
      onclick={() => toggle(key)}
      aria-expanded={open[key]} aria-controls={id}
      class="sidebar-section-toggle group"
    >
      <FileTreeChevron expanded={open[key]} />
      <span class="min-w-0 truncate">{label}</span>{" "}<span class="sidebar-section-count">{snapshot ? count : ""}</span>
    </button>
    {#if open[key]}
      <div {id} class={`min-h-0 flex-1 ${key === "Tags" ? "overflow-hidden" : "overflow-auto"}`}>
        {@render content()}
      </div>
    {/if}
  </section>
{/snippet}

<aside class="repository-sidebar min-h-0 border-r border-[var(--app-theme-sidebar-border-subtle)] bg-[var(--app-theme-sidebar)]">
  <div class="flex h-full flex-col overflow-auto">
    {#if locationContext && repositoryEnvironments.length}
      <RepositoryLocations environments={repositoryEnvironments} current={locationContext.target} sourceTabId={locationContext.tabId}
        onSwitch={onSwitchLocation} onOpenInNewTab={onOpenLocationInNewTab} />
    {/if}
    {#snippet localBranchList()}
      {#if localBranches.length}
        <BranchTree
          {canIntegrate} {canRebase} {onIntegrateBranch} {canRewritePush} {onRewritePush}
          {canCreateWorktree} {onCreateWorktree}
          {canSwitchBranch}
          refs={localBranches}
          refType="localBranch"
          treeId="gitgui-local-branches"
          contextKey={stateKey}
          {canRenameBranch}
          {canDeleteBranch}
          worktrees={snapshot?.worktrees ?? []}
          {canRemoveWorktree}
          {onRemoveWorktree}
          {onRenameBranch}
          {onDeleteBranch}
          currentBranch={snapshot?.status.currentBranch}
          status={snapshot?.status}
          {commitsByHash}
          selectedCommitHash={selectedCommit?.hash ?? null}
          {visibleRefKeys}
          {onSelectRef}
          {onSwitchBranch}
          {onToggleRefs}
        />
      {:else}
        <p class="px-2 py-1 text-sm text-[var(--app-theme-text-subtle)]">No local branches.</p>
      {/if}
    {/snippet}
    {@render section("LocalBranches", "gitgui-local-branches-section", "Local branches", localBranches.length, localBranchList)}

    {#if snapshot?.deletedBranches?.length}
      {#key stateKey}
        <DeletedBranches entries={snapshot.deletedBranches} {canRestoreBranch} {onRestoreBranch} />
      {/key}
    {/if}

    {#snippet remoteBranchList()}
      {#if remoteBranches.length}
        <BranchTree
          {canIntegrate} {canRebase} {onIntegrateBranch}
          {canCreateLocalBranch} {onCreateLocalBranch}
          {canCreateWorktree} {onCreateWorktree}
          refs={remoteBranches}
          refType="remoteBranch"
          treeId="gitgui-remote-branches"
          contextKey={stateKey}
          {commitsByHash}
          selectedCommitHash={selectedCommit?.hash ?? null}
          {visibleRefKeys}
          {onSelectRef}
          {onToggleRefs}
        />
      {:else}
        <p class="px-2 py-1 text-sm text-[var(--app-theme-text-subtle)]">No remote branches.</p>
      {/if}
    {/snippet}
    {@render section("RemoteBranches", "gitgui-remote-branches-section", "Remote branches", remoteBranches.length, remoteBranchList)}

    {#snippet tagList()}
      {#if tags.length}
        <TagTree {tags} {visibleRefKeys} contextKey={stateKey}
          selectedCommitHash={selectedCommit?.hash ?? null} {onSelectRef} {onToggleRefs} {canDeleteTag} {onDeleteTag}
          {canCheckoutTag} {canPushTag} {onCheckoutTag} {onPushTag} {commitsByHash} {loadTagDetails} />
      {:else}
        <p class="px-2 py-1 text-sm text-[var(--app-theme-text-subtle)]">No tags.</p>
      {/if}
    {/snippet}
    {@render section("Tags", "gitgui-tags", "Tags", tags.length, tagList)}

    {#snippet worktreeList()}
      {#if snapshot?.worktrees?.length}
        <WorktreeTree worktrees={snapshot.worktrees} {commitsByHash} treeId="gitgui-worktrees" contextKey={stateKey} {onSwitchWorktree} {onOpenWorktreeInNewTab}
          {canRenameBranch} {canDeleteBranch} {canRemoveWorktree} {onRenameWorktreeBranch} {onRemoveWorktree} />
      {:else}
        <p class="px-2 py-1 text-sm text-[var(--app-theme-text-subtle)]">No worktrees.</p>
      {/if}
    {/snippet}
    {@render section("Worktrees", "gitgui-worktrees-section", "Worktrees", snapshot?.worktrees?.length ?? 0, worktreeList)}

    {#snippet stashList()}
      {#if snapshot?.stashes?.length}
        <StashTree stashes={snapshot.stashes} {selectedStash} {commitsByHash}
          contextKey={stashContextKey ?? stateKey} capabilities={stashCapabilities}
          onSelect={onSelectStash} onAction={onStashAction} />
      {:else}
        <p class="px-2 py-1 text-sm text-[var(--app-theme-text-subtle)]">No stashes.</p>
      {/if}
    {/snippet}
    {@render section("Stashes", "gitgui-stashes-section", "Stashes", snapshot?.stashes?.length ?? 0, stashList)}
  </div>
</aside>

<style>
  .repository-sidebar {
    --app-theme-sidebar-row-hover: var(--app-theme-panel-row-hover);
    --app-theme-sidebar-row-active: var(--app-theme-panel-row-selected);
    --app-theme-sidebar-row-selected: var(--app-theme-sidebar-row-active);
    --trees-bg-muted-override: var(--app-theme-sidebar-row-hover);
  }
</style>
