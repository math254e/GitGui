<script lang="ts">
  import { Check, LoaderCircle, Trash2 } from "@lucide/svelte";
  import { hasStagedChanges, hasUnstagedChanges, isUnmerged } from "$lib/client-runtime/file-selection";
  import FileTreeChevron from "$lib/components/FileTreeChevron.svelte";
  import type { ChangedFile, CommitFile, GitAmendInfo, RepositorySnapshot } from "@gitgui/contracts";
  import WorkingTreeFileList from "$lib/components/WorkingTreeFileList.svelte";

  export type CommitMessageDraft = {
    summary: string;
    description: string;
    amend?: boolean;
    stageAll?: boolean;
    expectedHead?: string;
  };

  export type WorkingTreeDraftState = {
    normal: CommitMessageDraft;
    amend: CommitMessageDraft;
    amendMode: boolean;
    amendHead: string | null;
  };

  export type WorkingTreeDiffSource = "workingTree" | "staged" | "commitWorkingTree";

  export type WorkingTreePanelProps = {
    contextKey?: string | null;
    canStashSelected?: boolean;
    canEditConflicts?: boolean;
    canStageAllAndCommit?: boolean;
    integrationPending?: boolean;
    onStashSelected?: (source: "staged" | "unstaged", files: ChangedFile[]) => void;
    snapshot: RepositorySnapshot;
    draft: WorkingTreeDraftState;
    amendInfo: GitAmendInfo | null;
    amendLoading?: boolean;
    onDraftChange: (draft: WorkingTreeDraftState) => void;
    onAmendToggle: (enabled: boolean) => void;
    onDiscardPaths: (paths: string[]) => void;
    selectedPaths: string[];
    selectedPathsSource: WorkingTreeDiffSource | null;
    onSelectionPathsChange: (paths: string[], source: WorkingTreeDiffSource) => void;
    onSelectFile: (file: CommitFile, source: WorkingTreeDiffSource) => void;
    onStageFile?: (file: ChangedFile) => void;
    onStagePaths?: (paths: string[]) => void;
    onUnstageFile?: (file: ChangedFile) => void;
    onUnstagePaths?: (paths: string[]) => void;
    onStageAll?: () => void;
    onUnstageAll?: () => void;
    onCommit?: (draft: CommitMessageDraft) => void;
    commitPending?: boolean;
    stageQueueWaiting?: boolean;
    stageQueueLabel?: string | null;
    disabled?: boolean;
  };

  let {
    contextKey = null, canStashSelected = false, onStashSelected,
    canEditConflicts = false,
    canStageAllAndCommit = false,
    integrationPending = false,
    snapshot,
    draft, amendInfo, amendLoading = false, onDraftChange, onAmendToggle, onDiscardPaths,
    selectedPaths,
    selectedPathsSource,
    onSelectionPathsChange,
    onSelectFile,
    onStageFile = () => {},
    onStagePaths = () => {},
    onUnstageFile = () => {},
    onUnstagePaths = () => {},
    onStageAll = () => {},
    onUnstageAll = () => {},
    onCommit = () => {},
    commitPending = false,
    stageQueueWaiting = false,
    stageQueueLabel = null,
    disabled = false,
  }: WorkingTreePanelProps = $props();

  const currentDraft = $derived(draft.amendMode ? draft.amend : draft.normal);
  const amendBlockedReason = $derived(amendInfo?.blockedReason ?? (!amendInfo ? "Loading amend availability…" : ""));
  const staleAmend = $derived(draft.amendMode && draft.amendHead !== snapshot.status.headOid);
  let fileSectionsOpen = $state({ unstaged: true, staged: true });
  const unstagedSelectedPaths = $derived(selectedPathsSource === "workingTree" ? selectedPaths : []);
  const stagedSelectedPaths = $derived(selectedPathsSource === "staged" ? selectedPaths : []);
  const changedPathCount = $derived(new Set(snapshot.status.changedFiles.map((file) => file.path)).size);
  const conflictCount = $derived(snapshot.status.changedFiles.filter(isUnmerged).length);
  const unstagedFiles = $derived(snapshot.status.changedFiles.filter(hasUnstagedChanges));
  const stagedFiles = $derived(snapshot.status.changedFiles.filter(hasStagedChanges));
  const selectedUnstagedFiles = $derived(
    unstagedFiles.filter((file) => unstagedSelectedPaths.includes(file.path)),
  );
  const selectedStagedFiles = $derived(
    stagedFiles.filter((file) => stagedSelectedPaths.includes(file.path)),
  );
  const unstagedActionLabel = $derived(selectedUnstagedFiles.length > 0 ? "Stage selected" : "Stage all");
  const stagedActionLabel = $derived(selectedStagedFiles.length > 0 ? "Unstage selected" : "Unstage all");
  const discardTargets = $derived(selectedUnstagedFiles.length ? selectedUnstagedFiles : unstagedFiles);
  const discardLabel = $derived(selectedUnstagedFiles.length ? "Discard selected changes" : "Discard all unstaged changes");
  const stageControlsDisabled = $derived(disabled || stageQueueWaiting);
  const commitInputsDisabled = $derived(disabled || commitPending);
  const stageAllAndCommit = $derived(canStageAllAndCommit && !draft.amendMode && !stagedFiles.length &&
    !conflictCount && unstagedFiles.length > 0);
  const untrackedCount = $derived(unstagedFiles.filter((file) => file.indexStatus === "?").length);
  const commitDisabled = $derived(commitInputsDisabled || stageControlsDisabled || conflictCount > 0 ||
    (!draft.amendMode && !stagedFiles.length && !stageAllAndCommit) || !currentDraft.summary.trim() ||
    (draft.amendMode && (amendLoading || Boolean(amendBlockedReason) || staleAmend)));

  function selectFiles(files: ChangedFile[], source: WorkingTreeDiffSource) {
    onSelectionPathsChange(files.map((file) => file.path), source);
  }

  function applyToFile(file: ChangedFile, selection: string[], apply: (file: ChangedFile) => void) {
    const wasSelected = selection.includes(file.path);
    apply(file);
    if (wasSelected) clearSelection();
  }

  function applyToSection(selection: ChangedFile[], applyPaths: (paths: string[]) => void, applyAll: () => void) {
    const paths = selection.map((file) => file.path);
    clearSelection();
    if (paths.length) applyPaths(paths);
    else applyAll();
  }

  function clearSelection() {
    onSelectionPathsChange([], selectedPathsSource ?? "workingTree");
  }

  function submitCommit(event: SubmitEvent) {
    event.preventDefault();
    // Enter in the summary must never promote an implicit submission into
    // permission to include every unstaged and untracked file.
    if (!stageAllAndCommit) commit();
  }

  function commit() {
    if (commitDisabled) {
      return;
    }

    onCommit({
      summary: currentDraft.summary.trim(),
      description: currentDraft.description.trim(),
      amend: draft.amendMode,
      ...(stageAllAndCommit ? { stageAll: true } : {}),
      ...(draft.amendHead ? { expectedHead: draft.amendHead } : {}),
    });
  }

  function editMessage(field: "summary" | "description", value: string) {
    const mode = draft.amendMode ? "amend" : "normal";
    onDraftChange({ ...draft, [mode]: { ...currentDraft, [field]: value } });
  }

  function toggleFileSection(section: "unstaged" | "staged") {
    fileSectionsOpen[section] = !fileSectionsOpen[section];
  }
</script>

{#snippet sectionHeading(section: "unstaged" | "staged", label: string, count: number)}
  <div class="flex min-w-0 items-center gap-2">
    <button
      type="button"
      class="inline-flex min-h-6 min-w-0 items-center gap-1 rounded-sm text-left text-xs font-medium text-[var(--app-theme-text-subtle)] transition-colors hover:text-[var(--app-theme-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus)]"
      aria-controls={`${section}-files-list`}
      aria-expanded={fileSectionsOpen[section]}
      onclick={() => toggleFileSection(section)}
    >
      <FileTreeChevron expanded={fileSectionsOpen[section]} />
      <span id={`${section}-files-heading`} class="truncate">{label}</span>
    </button>
    <span class="px-0.5 text-[11px] tabular-nums font-normal text-[var(--app-theme-text-muted)]">
      {count}
    </span>
  </div>
{/snippet}

<aside class="min-h-0 border-l border-[var(--app-theme-sidebar-border)] bg-[var(--app-theme-sidebar)]">
  <div class="flex h-full min-h-0 flex-col overflow-hidden px-2 py-2">
    <header class="mb-2 shrink-0">
      <p class="text-xs font-semibold text-[var(--app-theme-sidebar-muted-foreground)]">Working tree</p>
      <div class="mt-1 flex items-baseline justify-between gap-3">
        <h2 class="truncate text-base font-semibold text-[var(--app-theme-text)]">Changes</h2>
        <span class="shrink-0 text-xs text-[var(--app-theme-text-subtle)]">
          {changedPathCount} {changedPathCount === 1 ? "file" : "files"}
        </span>
      </div>
      {#if snapshot.status.currentBranch}
        <p class="mt-1 truncate font-mono text-xs text-[var(--app-theme-text-muted)]" title={snapshot.status.currentBranch}>on {snapshot.status.currentBranch}</p>
      {/if}
      {#if conflictCount}
        <p class="mt-2 text-xs text-[var(--app-theme-error)]" role="status">
          {conflictCount} {conflictCount === 1 ? "conflict" : "conflicts"}. {canEditConflicts ? "Select a conflicted file to resolve it here." : "Resolve in your editor, then stage each resolved file."}
        </p>
      {/if}
    </header>

    <div class="relative min-h-0 flex flex-1 flex-col overflow-hidden" aria-busy={stageQueueWaiting}>
      <section
        class={fileSectionsOpen.unstaged ? "flex min-h-0 flex-1 flex-col" : "shrink-0"}
        aria-labelledby="unstaged-files-heading"
      >
        <div class="mb-2 flex shrink-0 items-center justify-between gap-3 px-1">
          {@render sectionHeading("unstaged", "Unstaged files", unstagedFiles.length)}
          <button
            type="button"
            class="ml-auto inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-[var(--app-theme-text-muted)] hover:bg-[var(--app-theme-error)]/10 hover:text-[var(--app-theme-error)] disabled:cursor-not-allowed disabled:opacity-40"
            aria-label={discardLabel}
            title={discardTargets.some(isUnmerged) ? "Select files without conflicts to discard" : discardLabel}
            disabled={stageControlsDisabled || !discardTargets.length || discardTargets.some(isUnmerged)}
            onclick={() => onDiscardPaths(discardTargets.map((file) => file.path))}
          >
            <Trash2 aria-hidden="true" size={14} />
          </button>
          <button
            aria-label={unstagedActionLabel === "Stage selected" ? "Stage selected changes" : "Stage all changes"}
            class="inline-flex h-6 shrink-0 items-center justify-center rounded-sm border border-[var(--app-theme-accent)]/35 bg-[var(--app-theme-accent)]/10 px-2 text-xs font-medium text-[var(--app-theme-accent)] transition-colors hover:border-[var(--app-theme-accent)]/55 hover:bg-[var(--app-theme-accent)]/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus)] disabled:cursor-not-allowed disabled:opacity-40"
            disabled={stageControlsDisabled || !unstagedFiles.length || (conflictCount > 0 && !selectedUnstagedFiles.length)}
            title={unstagedActionLabel === "Stage selected" ? "Stage selected changes" : "Stage all changes"}
            type="button"
            onclick={() => applyToSection(selectedUnstagedFiles, onStagePaths, onStageAll)}
          >
            {unstagedActionLabel}
          </button>
        </div>

        {#if fileSectionsOpen.unstaged}
          <div id="unstaged-files-list" class="min-h-0 flex-1 overflow-hidden">
            {#if unstagedFiles.length}
              <WorkingTreeFileList
                {contextKey} {canStashSelected}
                onStashSelected={(files) => onStashSelected?.("unstaged", files)}
                files={unstagedFiles}
                selectedPaths={unstagedSelectedPaths}
                treeId="gitgui-working-tree-unstaged"
                actionLabel="Stage"
                onSelectFile={(file) => onSelectFile(file, "workingTree")}
                onSelectionChange={(files) => selectFiles(files, "workingTree")}
                onAction={(file) => applyToFile(file, unstagedSelectedPaths, onStageFile)}
                onDiscardSelected={(files) => onDiscardPaths(files.map((file) => file.path))}
                disabled={stageControlsDisabled}
              />
            {:else}
              <p class="px-3 py-4 text-sm text-[var(--app-theme-text-subtle)]">No unstaged changes.</p>
            {/if}
          </div>
        {/if}
      </section>

      <section
        class={`border-t border-[var(--app-theme-sidebar-border)] ${fileSectionsOpen.staged ? "flex min-h-0 flex-1 flex-col" : "shrink-0"}`}
        aria-labelledby="staged-files-heading"
      >
        <div class="mb-2 flex shrink-0 items-center justify-between gap-3 px-1 pt-4">
          {@render sectionHeading("staged", "Staged files", stagedFiles.length)}
          <button
            aria-label={stagedActionLabel === "Unstage selected" ? "Unstage selected files" : "Unstage all files"}
            class="inline-flex h-6 shrink-0 items-center justify-center rounded-sm border border-[var(--app-theme-error)]/35 bg-[var(--app-theme-error)]/10 px-2 text-xs font-medium text-[var(--app-theme-error)] transition-colors hover:border-[var(--app-theme-error)]/55 hover:bg-[var(--app-theme-error)]/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus)] disabled:cursor-not-allowed disabled:opacity-40"
            disabled={stageControlsDisabled || !stagedFiles.length}
            title={stagedActionLabel === "Unstage selected" ? "Unstage selected files" : "Unstage all files"}
            type="button"
            onclick={() => applyToSection(selectedStagedFiles, onUnstagePaths, onUnstageAll)}
          >
            {stagedActionLabel}
          </button>
        </div>

        {#if fileSectionsOpen.staged}
          <div id="staged-files-list" class="min-h-0 flex-1 overflow-hidden">
            {#if stagedFiles.length}
              <WorkingTreeFileList
                {contextKey} {canStashSelected}
                onStashSelected={(files) => onStashSelected?.("staged", files)}
                files={stagedFiles}
                selectedPaths={stagedSelectedPaths}
                treeId="gitgui-working-tree-staged"
                actionLabel="Unstage"
                onSelectFile={(file) => onSelectFile(file, "staged")}
                onSelectionChange={(files) => selectFiles(files, "staged")}
                onAction={(file) => applyToFile(file, stagedSelectedPaths, onUnstageFile)}
                disabled={stageControlsDisabled}
              />
            {:else}
              <p class="px-3 py-4 text-sm text-[var(--app-theme-text-subtle)]">No staged files yet.</p>
            {/if}
          </div>
        {/if}
      </section>
      {#if stageQueueWaiting}
        <div class="absolute inset-0 z-20 flex items-center justify-center bg-[var(--app-theme-sidebar)]/75 backdrop-blur-[1px]" role="status" aria-live="polite">
          <span class="inline-flex items-center gap-2.5 text-sm font-medium text-[var(--app-theme-text-subtle)]">
            <LoaderCircle aria-hidden="true" class="animate-spin" size={18} strokeWidth={2} />
            {stageQueueLabel ?? "Waiting to stage"}…
          </span>
        </div>
      {/if}
    </div>

    {#if integrationPending && !conflictCount}
      <p class="mt-2 shrink-0 border-t border-[var(--app-theme-sidebar-border-subtle)] px-1 py-3 text-xs text-[var(--app-theme-text-subtle)]" role="status">
        Review the staged changes, then choose Continue in the Git graph.
      </p>
    {:else if !integrationPending}
    <form class="commit-message-form mt-2 shrink-0 border-t border-[var(--app-theme-sidebar-border-subtle)] pt-2" style="--commit-form-border: oklch(from var(--app-theme-input) l 0 h)" onsubmit={submitCommit}>
      <div class="mb-3 flex items-center justify-between gap-3">
        <label class="text-xs font-semibold text-[var(--app-theme-text-subtle)]" for="commit-summary">
          Commit message
        </label>
        {#if commitPending}
          <span class="inline-flex items-center gap-1.5 text-xs text-[var(--app-theme-text-subtle)]" role="status">
            <LoaderCircle aria-hidden="true" class="animate-spin" size={13} />
            Committing
          </span>
        {/if}
      </div>

      <label class="mb-2 flex items-center gap-2 text-xs" title={amendBlockedReason}>
        <span class="relative inline-flex size-3.5 shrink-0">
          <input
            class="peer size-3.5 appearance-none rounded-none border border-[var(--commit-form-border)] bg-[var(--app-theme-canvas)] checked:border-[var(--app-theme-accent)] checked:bg-[var(--app-theme-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus)] disabled:cursor-not-allowed disabled:opacity-50"
            type="checkbox"
            checked={draft.amendMode}
            disabled={commitInputsDisabled || amendLoading || (!draft.amendMode && Boolean(amendBlockedReason))}
            onchange={(event) => onAmendToggle(event.currentTarget.checked)}
          />
          <Check aria-hidden="true" class="pointer-events-none absolute left-px top-px hidden text-[var(--app-theme-accent-foreground)] peer-checked:block peer-disabled:opacity-50" size={12} strokeWidth={2.5} />
        </span>
        Amend last commit
      </label>
      {#if draft.amendMode}
        <p class="mb-2 text-xs text-[var(--app-theme-text-muted)]" role="status">
          {staleAmend ? "HEAD changed. Turn amend off and on to review the new commit." : amendBlockedReason || "Replaces the current commit, including if it was published. Only staged changes are included."}
        </p>
      {:else if amendInfo?.blockedReason}
        <p class="mb-2 text-xs text-[var(--app-theme-text-muted)]">{amendInfo.blockedReason}</p>
      {/if}

      <input
        id="commit-summary"
        class="mb-2 block h-9 w-full rounded-sm border border-[var(--commit-form-border)] bg-[var(--app-theme-canvas)] px-3 text-sm text-[var(--app-theme-text)] outline-none placeholder:text-[var(--app-theme-placeholder)] disabled:cursor-not-allowed disabled:opacity-50"
        disabled={commitInputsDisabled}
        placeholder="Summary"
        type="text"
        value={currentDraft.summary}
        oninput={(event) => editMessage("summary", event.currentTarget.value)}
      />
      <textarea
        id="commit-description"
        class="block h-20 w-full resize-none rounded-sm border border-[var(--commit-form-border)] bg-[var(--app-theme-canvas)] px-3 py-2 text-sm text-[var(--app-theme-text)] outline-none placeholder:text-[var(--app-theme-placeholder)] disabled:cursor-not-allowed disabled:opacity-50"
        aria-label="Commit description"
        disabled={commitInputsDisabled}
        placeholder="Description (optional)"
        value={currentDraft.description}
        oninput={(event) => editMessage("description", event.currentTarget.value)}
      ></textarea>
      {#if stageAllAndCommit}
        <p class="mt-2 text-xs text-[var(--app-theme-text-muted)]">
          Includes {unstagedFiles.length} {unstagedFiles.length === 1 ? "file" : "files"}{untrackedCount ? `, including ${untrackedCount} untracked` : ""}.
        </p>
      {/if}
      <button
        class="mt-2 flex h-10 w-full items-center justify-center gap-2 rounded-sm border border-[var(--commit-form-border)] bg-[var(--app-theme-accent-surface)] px-3 text-sm font-semibold text-[var(--app-theme-accent-surface-foreground)] transition-colors hover:bg-[var(--app-theme-sidebar-row-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus)] disabled:cursor-not-allowed disabled:opacity-45"
        disabled={commitDisabled}
        type={stageAllAndCommit ? "button" : "submit"}
        onclick={stageAllAndCommit ? commit : undefined}
      >
        {#if commitPending}
          <LoaderCircle aria-hidden="true" class="animate-spin" size={16} />
          Committing...
        {:else}
          <Check aria-hidden="true" size={16} strokeWidth={2.25} />
          {draft.amendMode ? "Amend last commit" : stageAllAndCommit ? "Stage all & commit" : "Commit staged files"}
        {/if}
      </button>
    </form>
    {/if}
  </div>
</aside>

<style>
  .commit-message-form :is(input[type="text"], textarea):focus {
    border-color: color-mix(in srgb, var(--app-theme-focus) 45%, var(--commit-form-border));
  }
</style>
