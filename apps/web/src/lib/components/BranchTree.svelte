<script lang="ts">
  import { FileTree } from "@pierre/trees";
  import { onMount } from "svelte";
  import { BRANCH_ICON_PATH, BRANCH_ICON_TRANSFORM } from "$lib/icons/branch";
  import type { CommitInfo, CommitRef, CommitRefType, RepositoryStatus, WorktreeInfo } from "@gitgui/contracts";
  import TreeDetailsHoverCard from "./TreeDetailsHoverCard.svelte";
  import BranchHoverDetails from "./BranchHoverDetails.svelte";
  import { graphRefKey, isCurrentBranchRef } from "$lib/types/branch-visibility";
  import { dismissContextMenu, showContextMenu } from "$lib/contextMenu";
  import { branchMenuItems } from "$lib/workspace/branch-menu";
  import {
    getExpandedPaths, getTreeHeight, highlightMenuRow, isDecorationEvent, normalizePath,
    treeBaseCSS, treeFileRow, treeKeyboardRow, treeTruncationCSS,
  } from "./sidebar-tree";

  type Props = {
    refs: CommitRef[];
    refType: Extract<CommitRefType, "localBranch" | "remoteBranch">;
    currentBranch?: string | null;
    status?: RepositoryStatus | null;
    commitsByHash?: ReadonlyMap<string, CommitInfo>;
    treeId: string;
    selectedCommitHash?: string | null;
    visibleRefKeys?: ReadonlySet<string>;
    onSelectRef?: (ref: CommitRef) => void;
    onSwitchBranch?: (branchName: string) => void;
    canSwitchBranch?: boolean;
    canCreateLocalBranch?: boolean;
    onCreateLocalBranch?: (branch: CommitRef) => void;
    canCreateWorktree?: boolean;
    onCreateWorktree?: (branch: CommitRef) => void;
    onToggleRefs?: (refs: CommitRef[], visible: boolean) => void;
    contextKey?: string | null;
    canRenameBranch?: boolean;
    canDeleteBranch?: boolean;
    onRenameBranch?: (branch: CommitRef) => void;
    onDeleteBranch?: (branch: CommitRef) => void;
    canIntegrate?: boolean;
    canRebase?: boolean;
    onIntegrateBranch?: (branch: CommitRef, action: "merge" | "rebase") => void;
    canRewritePush?: boolean;
    onRewritePush?: () => void;
    worktrees?: WorktreeInfo[];
    canRemoveWorktree?: boolean;
    onRemoveWorktree?: (worktree: WorktreeInfo, deleteBranch: boolean) => void;
  };

  let {
    refs,
    refType,
    currentBranch = null,
    status = null,
    commitsByHash = new Map<string, CommitInfo>(),
    treeId,
    selectedCommitHash = null,
    visibleRefKeys = new Set<string>(),
    onSelectRef,
    onSwitchBranch,
    canSwitchBranch = false,
    canCreateLocalBranch = false,
    onCreateLocalBranch,
    canCreateWorktree = false,
    onCreateWorktree,
    onToggleRefs,
    contextKey = null,
    canRenameBranch = false,
    canDeleteBranch = false,
    onRenameBranch,
    onDeleteBranch,
    canIntegrate,
    canRebase,
    onIntegrateBranch,
    canRewritePush,
    onRewritePush,
    worktrees = [],
    canRemoveWorktree = false,
    onRemoveWorktree,
  }: Props = $props();

  let host = $state<HTMLDivElement | null>(null);
  let tree = $state<FileTree | null>(null);
  let treeHeight = $state(26);
  let lastTreeSignature = $state("");
  let syncingSelection = false;
  const contextMenuOwner = {};

  $effect(() => {
    void contextKey;
    dismissContextMenu(contextMenuOwner);
  });

  const branchSpriteSheet = `
    <svg aria-hidden="true" width="0" height="0">
      <symbol id="gitgui-branch-icon" viewBox="0 0 24 24" fill="none">
        <g transform="${BRANCH_ICON_TRANSFORM}">
          <path
            d="${BRANCH_ICON_PATH}"
            fill="currentColor"
            fill-rule="evenodd"
          />
        </g>
      </symbol>
      <symbol id="gitgui-eye" viewBox="0 0 24 24" fill="none">
        <g transform="translate(1.8 1.8) scale(0.85)">
          <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0Z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
          <circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.8" />
        </g>
      </symbol>
      <symbol id="gitgui-eye-off" viewBox="0 0 24 24" fill="none">
        <g transform="translate(1.8 1.8) scale(0.85)">
          <path d="m3 3 18 18M10.584 10.587a2 2 0 0 0 2.829 2.829M9.363 5.365A10.77 10.77 0 0 1 12 5.03c4.5 0 8.36 2.9 9.74 6.94a10.8 10.8 0 0 1-4.015 5.27M6.228 6.228A10.8 10.8 0 0 0 2.26 12c1.38 4.04 5.24 6.94 9.74 6.94a10.7 10.7 0 0 0 2.636-.334" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
        </g>
      </symbol>
      <symbol id="gitgui-current" viewBox="0 0 24 24" fill="none">
        <rect x="3" y="3" width="18" height="18" rx="3" fill="currentColor" />
        <path d="m7 12 3 3 7-7" stroke="var(--trees-bg)" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" />
      </symbol>
    </svg>
  `;

  const branchRefs = $derived(normalizeRefs(refs, refType));
  const branchByPath = $derived(new Map(branchRefs.map((ref) => [ref.shortName, ref])));
  const branchPaths = $derived(branchRefs.map((ref) => ref.shortName));
  const selectedBranchPaths = $derived(
    new Set(
      branchRefs
        .filter((ref) => ref.target === selectedCommitHash)
        .map((ref) => ref.shortName),
    ),
  );

  onMount(() => {
    if (!host) {
      return;
    }

    const currentTree = new FileTree({
      id: treeId,
      paths: branchPaths,
      initialExpansion: "open",
      density: "compact",
      itemHeight: 26,
      icons: {
        set: "minimal",
        colored: false,
        spriteSheet: branchSpriteSheet,
        remap: {
          "file-tree-icon-file": "gitgui-branch-icon",
        },
      },
      unsafeCSS: `
        [data-item-section="decoration"] {
          position: absolute;
          top: 0;
          left: 2px;
          z-index: 4;
          width: 18px;
          height: 100%;
          color: var(--trees-fg-muted);
        }

        [data-type="item"] {
          margin-inline: 0;
          border-radius: 0;
          padding-left: 22px;
          padding-right: 0;
          white-space: nowrap;
        }

        ${treeBaseCSS}
        ${treeTruncationCSS}

        [data-item-section="decoration"] > span {
          opacity: 0;
          cursor: pointer;
          transition: color .12s, opacity .12s;
          pointer-events: auto;
        }

        [data-type="item"]:hover [data-item-section="decoration"] > span,
        [data-item-section="decoration"] > span:has([data-icon-name="gitgui-eye-off"]),
        [data-item-section="decoration"] > span:has([data-icon-name="gitgui-current"]) {
          opacity: 1;
        }

        [data-type="item"]:has([data-icon-name="gitgui-eye-off"]) [data-item-section="content"] {
          color: var(--trees-fg-muted);
          opacity: 0.68;
        }

        [data-type="item"]:hover [data-item-section="decoration"] {
          color: var(--trees-accent);
        }
      `,
      onSelectionChange: handleSelectionChange,
      renderRowDecoration: renderRowDecoration,
    });
    tree = currentTree;
    currentTree.render({ fileTreeContainer: host });
    treeHeight = getTreeHeight(currentTree);
    const unsubscribe = currentTree.subscribe(() => { treeHeight = getTreeHeight(currentTree); });

    return () => {
      dismissContextMenu(contextMenuOwner);
      unsubscribe();
      currentTree.cleanUp();
      tree = null;
    };
  });

  $effect(() => {
    const currentTree = tree;
    const visibilitySignature = branchRefs
      .map((ref) => `${graphRefKey(ref)}\0${isRefVisible(ref)}`)
      .join("\0");
    const signature = [
      currentBranch ?? "",
      ...branchRefs.map((ref) => `${ref.shortName}\0${ref.target}`),
      visibilitySignature,
    ].join("\0");
    if (!currentTree || signature === lastTreeSignature) {
      return;
    }

    const expandedPaths = getExpandedPaths(currentTree);
    currentTree.resetPaths(branchPaths, {
      initialExpandedPaths: expandedPaths,
    });
    syncSelection(currentTree, selectedBranchPaths);

    lastTreeSignature = signature;
  });

  $effect(() => {
    const currentTree = tree;
    const selectionPaths = selectedBranchPaths;

    if (!currentTree) {
      return;
    }

    syncSelection(currentTree, selectionPaths);
  });

  function handleSelectionChange(selectedPaths: readonly string[]) {
    if (syncingSelection) {
      return;
    }

    const selectedPath = selectedPaths[selectedPaths.length - 1];
    if (!selectedPath) {
      return;
    }

    const ref = branchByPath.get(normalizePath(selectedPath));
    if (ref) {
      onSelectRef?.(ref);
    }
  }

  function syncSelection(currentTree: FileTree, selectionPaths: ReadonlySet<string>) {
    const currentSelectedPaths = currentTree.getSelectedPaths();

    if (
      currentSelectedPaths.length === selectionPaths.size &&
      currentSelectedPaths.every((path) => selectionPaths.has(path))
    ) {
      return;
    }

    syncingSelection = true;
    try {
      for (const currentSelectedPath of currentSelectedPaths) {
        currentTree.getItem(currentSelectedPath)?.deselect();
      }

      for (const selectedPath of selectionPaths) {
        currentTree.getItem(selectedPath)?.select();
      }
    } finally {
      queueMicrotask(() => {
        syncingSelection = false;
      });
    }
  }

  function renderRowDecoration({ item, row }: { item: { path: string }; row: { kind: string } }) {
    const path = normalizePath(item.path);
    const ref = branchByPath.get(path);

    if (ref && isCurrentBranchRef(ref, currentBranch)) {
      return {
        icon: "gitgui-current",
        title: "Current branch — always shown in the graph",
      };
    }

    const affectedRefs = toggleableRefs(path, row.kind === "directory");
    if (!affectedRefs.length) {
      return null;
    }

    const anyVisible = affectedRefs.some(isRefVisible);
    return {
      icon: anyVisible ? "gitgui-eye" : "gitgui-eye-off",
      title: anyVisible ? "Hide from graph" : "Show in graph",
    };
  }

  function handleDecorationPointerDown(event: PointerEvent) {
    if (event.button !== 0) return;
    const path = event.composedPath();
    if (!isDecorationEvent(path)) {
      return;
    }

    const item = path.find(
      (value) => value instanceof Element && value.getAttribute("data-type") === "item",
    );
    if (!(item instanceof Element)) {
      return;
    }

    const itemPath = normalizePath(item.getAttribute("data-item-path") ?? "");
    const affectedRefs = toggleableRefs(itemPath, item.getAttribute("data-item-type") === "folder");
    if (!affectedRefs.length) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const shouldShow = !affectedRefs.some(isRefVisible);
    onToggleRefs?.(affectedRefs, shouldShow);
  }

  function handleTreeClick(event: MouseEvent) {
    const eventPath = event.composedPath();
    if (isDecorationEvent(eventPath)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    const item = treeFileRow(eventPath);
    if (event.button !== 0 || !item) {
      return;
    }

    const itemPath = normalizePath(item.getAttribute("data-item-path") ?? "");
    const alreadySelected = tree
      ?.getSelectedPaths()
      .some((selectedPath) => normalizePath(selectedPath) === itemPath);
    const ref = branchByPath.get(itemPath);
    if (!alreadySelected || !ref) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    onSelectRef?.(ref);
  }

  function handleTreeDoubleClick(event: MouseEvent) {
    const eventPath = event.composedPath();
    if (refType !== "localBranch" || !canSwitchBranch || isDecorationEvent(eventPath)) {
      return;
    }

    const item = treeFileRow(eventPath);
    if (event.button !== 0 || !item) {
      return;
    }

    const itemPath = normalizePath(item.getAttribute("data-item-path") ?? "");
    const ref = branchByPath.get(itemPath);
    if (!ref || ref.shortName === currentBranch || worktrees.some((entry) => entry.branch === ref.shortName)) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    onSwitchBranch?.(ref.shortName);
  }

  function openBranchContextMenu(row: HTMLElement, position: { x: number; y: number }) {
    const branch = branchByPath.get(normalizePath(row.getAttribute("data-item-path") ?? ""));
    if (!branch) return;
    const key = contextKey;
    const worktree = worktrees.find((entry) => entry.branch === branch.shortName);
    const menu = showContextMenu(branchMenuItems(branch, {
      canRename: canRenameBranch,
      canDelete: canDeleteBranch,
      checkedOut: currentBranch === branch.shortName || Boolean(worktree),
      worktree,
      canRemoveWorktree,
      canIntegrate,
      canRebase,
      isCurrent: refType === "localBranch" && currentBranch === branch.shortName,
      canRewritePush,
      canCreateLocalBranch,
      canCreateWorktree,
      canSwitchBranch: canSwitchBranch && Boolean(onSwitchBranch),
    }), position, contextMenuOwner, worktree?.isMain === false ? { width: 320 } : undefined);
    const highlight = highlightMenuRow(host, row.dataset.itemPath ?? "");

    void menu.then((selected) => {
      highlight.remove();
      if (key !== contextKey) return;
      if (selected === `rename:${branch.name}`) onRenameBranch?.(branch);
      if (selected === `create-local:${branch.name}`) onCreateLocalBranch?.(branch);
      if (selected === `checkout:${branch.name}`) onSwitchBranch?.(branch.shortName);
      if (selected === `create-worktree:${branch.name}`) onCreateWorktree?.(branch);
      if (selected === `delete:${branch.name}`) onDeleteBranch?.(branch);
      if (selected === `merge:${branch.name}`) onIntegrateBranch?.(branch, "merge");
      if (selected === `rebase:${branch.name}`) onIntegrateBranch?.(branch, "rebase");
      if (selected === `rewrite-push:${branch.name}`) onRewritePush?.();
      if (worktree && selected === `remove-worktree:${branch.name}`) onRemoveWorktree?.(worktree, false);
      if (worktree && selected === `remove-worktree-branch:${branch.name}`) onRemoveWorktree?.(worktree, true);
    });
  }

  function handleContextMenu(event: MouseEvent) {
    const row = treeFileRow(event.composedPath());
    if (!row || (refType !== "localBranch" && !onIntegrateBranch && !onCreateLocalBranch)) return;
    event.preventDefault();
    openBranchContextMenu(row, { x: event.clientX, y: event.clientY });
  }

  function handleContextMenuKey(event: KeyboardEvent) {
    if (event.key !== "ContextMenu" && event.key !== "Apps" && !(event.shiftKey && event.key === "F10")) return;
    const row = treeKeyboardRow(event, host);
    if (!row || (refType !== "localBranch" && !onIntegrateBranch && !onCreateLocalBranch)) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = row.getBoundingClientRect();
    openBranchContextMenu(row, { x: rect.left, y: rect.bottom });
  }

  function toggleableRefs(path: string, isDirectory: boolean) {
    if (!isDirectory) {
      const ref = branchByPath.get(path);
      return ref && !isCurrentBranchRef(ref, currentBranch) ? [ref] : [];
    }

    return branchRefs.filter((ref) =>
      ref.shortName.startsWith(`${path}/`) && !isCurrentBranchRef(ref, currentBranch),
    );
  }

  function isRefVisible(ref: CommitRef) {
    return visibleRefKeys.has(graphRefKey(ref)) || isCurrentBranchRef(ref, currentBranch);
  }

  function normalizeRefs(currentRefs: CommitRef[], type: Props["refType"]) {
    const unique = new Map<string, CommitRef>();

    for (const ref of currentRefs) {
      if (ref.refType === type && ref.shortName) {
        unique.set(ref.shortName, ref);
      }
    }

    return [...unique.values()].sort((first, second) => first.shortName.localeCompare(second.shortName));
  }
</script>

<div
  bind:this={host}
  class="min-h-0 w-full overflow-hidden"
  role="group"
  aria-label={`${refType === "localBranch" ? "Local" : "Remote"} branches`}
  onpointerdowncapture={handleDecorationPointerDown}
  onclickcapture={handleTreeClick}
  ondblclickcapture={handleTreeDoubleClick}
  oncontextmenu={handleContextMenu}
  onkeydowncapture={handleContextMenuKey}
  style={`height: ${treeHeight}px; --trees-bg-override: var(--app-theme-sidebar); --trees-fg-override: var(--app-theme-sidebar-foreground); --trees-fg-muted-override: var(--app-theme-sidebar-muted-foreground); --trees-border-color-override: var(--app-theme-sidebar-border); --trees-selected-bg-override: var(--app-theme-sidebar-row-selected); --trees-selected-fg-override: var(--app-theme-accent-surface-foreground); --trees-accent-override: var(--app-theme-accent); --trees-focus-ring-color-override: var(--app-theme-focus); --trees-border-radius-override: 4px; --trees-font-family-override: inherit; --trees-font-size-override: 13px; --trees-padding-inline-override: 0px; --trees-item-padding-x-override: 3px; --trees-item-row-gap-override: 3px; --trees-level-gap-override: 6px; --trees-item-height: 26px;`}
></div>

<TreeDetailsHoverCard host={tree ? host : null} {contextKey} getItem={(path) => branchByPath.get(path)} excludeDecoration>
  {#snippet children(branch)}
    <BranchHoverDetails {branch} commit={commitsByHash.get(branch.target)} {status} {worktrees} />
  {/snippet}
</TreeDetailsHoverCard>
