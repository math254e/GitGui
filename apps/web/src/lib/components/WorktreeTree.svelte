<script lang="ts">
  import { FileTree } from "@pierre/trees";
  import { onMount } from "svelte";
  import type { CommitInfo, WorktreeInfo } from "@gitgui/contracts";
  import TreeDetailsHoverCard from "./TreeDetailsHoverCard.svelte";
  import WorktreeHoverDetails from "./WorktreeHoverDetails.svelte";
  import { dismissContextMenu, showContextMenu } from "$lib/contextMenu";
  import { worktreeMenuItems } from "$lib/workspace/worktree-menu";
  import {
    getExpandedPaths, getTreeHeight, highlightMenuRow, normalizePath,
    treeBaseCSS, treeFileRow, treeKeyboardRow, treeTruncationCSS,
  } from "./sidebar-tree";

  type Props = {
    worktrees: WorktreeInfo[];
    commitsByHash?: ReadonlyMap<string, CommitInfo>;
    treeId: string;
    onSwitchWorktree?: (path: string) => void;
    onOpenWorktreeInNewTab?: (path: string) => void;
    contextKey?: string | null;
    canRenameBranch?: boolean;
    canDeleteBranch?: boolean;
    canRemoveWorktree?: boolean;
    onRenameWorktreeBranch?: (worktree: WorktreeInfo) => void;
    onRemoveWorktree?: (worktree: WorktreeInfo, deleteBranch: boolean) => void;
  };

  type WorktreeEntry = {
    path: string;
    worktree: WorktreeInfo;
  };

  let {
    worktrees,
    commitsByHash = new Map<string, CommitInfo>(),
    treeId,
    onSwitchWorktree,
    onOpenWorktreeInNewTab,
    contextKey = null,
    canRenameBranch = false,
    canDeleteBranch = false,
    canRemoveWorktree = false,
    onRenameWorktreeBranch,
    onRemoveWorktree,
  }: Props = $props();

  let host = $state<HTMLDivElement | null>(null);
  let tree = $state<FileTree | null>(null);
  let treeHeight = $state(26);
  let lastTreeSignature = $state("");
  const contextMenuOwner = {};
  $effect(() => { void contextKey; dismissContextMenu(contextMenuOwner); });

  const worktreeSpriteSheet = `
    <svg aria-hidden="true" width="0" height="0">
      <symbol id="gitgui-worktree-icon" viewBox="0 0 24 24" fill="none">
        <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" />
      </symbol>
      <symbol id="gitgui-current-worktree" viewBox="0 0 24 24" fill="none">
        <rect x="3" y="3" width="18" height="18" rx="3" fill="currentColor" />
        <path d="m7 12 3 3 7-7" stroke="var(--trees-bg)" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" />
      </symbol>
    </svg>
  `;

  const entries = $derived(createEntries(worktrees));
  const worktreeByPath = $derived(new Map(entries.map((entry) => [entry.path, entry.worktree])));
  const treePaths = $derived(entries.map((entry) => entry.path));

  onMount(() => {
    if (!host) {
      return;
    }

    const currentTree = new FileTree({
      id: treeId,
      paths: treePaths,
      initialExpansion: "open",
      density: "compact",
      itemHeight: 26,
      icons: {
        set: "minimal",
        colored: false,
        spriteSheet: worktreeSpriteSheet,
        remap: {
          "file-tree-icon-file": "gitgui-worktree-icon",
        },
      },
      unsafeCSS: `
        [data-item-section="decoration"] {
          position: absolute;
          top: 0;
          right: 2px;
          z-index: 4;
          width: 18px;
          height: 100%;
          color: var(--trees-fg-muted);
        }

        [data-type="item"] {
          margin-inline: 0;
          border-radius: 0;
          padding-left: 6px;
          padding-right: 22px;
          white-space: nowrap;
        }

        ${treeBaseCSS}
        ${treeTruncationCSS}

        [data-item-section="decoration"] > span {
          transition: color .12s;
        }

        [data-type="item"]:hover [data-item-section="decoration"] {
          color: var(--trees-accent);
        }
      `,
      renderRowDecoration,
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

    const signature = entries
      .map((entry) => `${entry.path}\0${entry.worktree.current}\0${entry.worktree.path}`)
      .join("\0");
    if (!currentTree || signature === lastTreeSignature) {
      return;
    }

    const expandedPaths = getExpandedPaths(currentTree);
    currentTree.resetPaths(treePaths, {
      initialExpandedPaths: expandedPaths,
    });
    lastTreeSignature = signature;
  });

  function renderRowDecoration({ item, row }: { item: { path: string }; row: { kind: string } }) {
    if (row.kind !== "file") {
      return null;
    }

    const worktree = worktreeByPath.get(normalizePath(item.path));
    if (!worktree?.current) {
      return null;
    }

    return {
      icon: "gitgui-current-worktree",
      title: "Current worktree",
    };
  }

  function handleTreeDoubleClick(event: MouseEvent) {
    const item = treeFileRow(event.composedPath());
    if (event.button !== 0 || !item) {
      return;
    }

    const worktree = worktreeByPath.get(normalizePath(item.getAttribute("data-item-path") ?? ""));
    if (!worktree) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    onSwitchWorktree?.(worktree.path);
  }

  function openContextMenu(row: HTMLElement, position: { x: number; y: number }) {
    const worktree = worktreeByPath.get(normalizePath(row.getAttribute("data-item-path") ?? ""));
    if (!worktree) return;
    const key = contextKey;
    const menu = showContextMenu(worktreeMenuItems(worktree, { canRename: canRenameBranch, canRemove: canRemoveWorktree, canDeleteBranch, canOpenInNewTab: Boolean(onOpenWorktreeInNewTab) }), position, contextMenuOwner, { width: 320 });
    const highlight = highlightMenuRow(host, row.dataset.itemPath ?? "");

    void menu.then((selected) => {
      highlight.remove();
      if (key !== contextKey) return;
      if (selected === "open-in-new-tab") onOpenWorktreeInNewTab?.(worktree.path);
      if (selected === "rename") onRenameWorktreeBranch?.(worktree);
      if (selected === "remove-worktree") onRemoveWorktree?.(worktree, false);
      if (selected === "remove-worktree-branch") onRemoveWorktree?.(worktree, true);
    });
  }

  function handleContextMenu(event: MouseEvent) {
    const row = treeFileRow(event.composedPath());
    if (!row) return;
    event.preventDefault();
    openContextMenu(row, { x: event.clientX, y: event.clientY });
  }

  function handleContextKey(event: KeyboardEvent) {
    if ((event.key === "Enter" || event.key === " ") && !event.repeat && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
      const row = treeKeyboardRow(event, host);
      const worktree = row && worktreeByPath.get(normalizePath(row.getAttribute("data-item-path") ?? ""));
      if (!worktree || !onSwitchWorktree) return;
      event.preventDefault();
      event.stopPropagation();
      onSwitchWorktree(worktree.path);
      return;
    }
    if (event.key !== "ContextMenu" && event.key !== "Apps" && !(event.shiftKey && event.key === "F10")) return;
    const row = treeKeyboardRow(event, host);
    if (!row) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = row.getBoundingClientRect();
    openContextMenu(row, { x: rect.left, y: rect.bottom });
  }

  function createEntries(currentWorktrees: WorktreeInfo[]): WorktreeEntry[] {
    // Pierre cannot use the same path for a branch row and a synthetic folder.
    const branchRoots = new Set(currentWorktrees.map(({ branch }) => branch?.split("/", 1)[0]));
    let detachedFolder = "detached";
    for (let suffix = 2; branchRoots.has(detachedFolder); suffix++) {
      detachedFolder = `detached-${suffix}`;
    }
    const usedPaths = new Set<string>();

    return [...currentWorktrees]
      .sort((left, right) => worktreeLabel(left).localeCompare(worktreeLabel(right)))
      .map((worktree) => {
        const basePath = worktree.branch ?? `${detachedFolder}/${pathBasename(worktree.path) || "worktree"}`;
        let path = basePath;
        let suffix = 2;
        while (usedPaths.has(path)) {
          path = `${basePath} (${suffix++})`;
        }
        usedPaths.add(path);
        return { path, worktree };
      });
  }

  function worktreeLabel(worktree: WorktreeInfo) {
    return worktree.branch ?? `Detached HEAD ${pathBasename(worktree.path)}`;
  }

  function pathBasename(path: string) {
    return path.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  }
</script>

<div
  bind:this={host}
  class="min-h-0 w-full overflow-hidden"
  role="group"
  aria-label="Worktrees"
  ondblclickcapture={handleTreeDoubleClick}
  oncontextmenu={handleContextMenu}
  onkeydowncapture={handleContextKey}
  style={`height: ${treeHeight}px; --trees-bg-override: var(--app-theme-sidebar); --trees-fg-override: var(--app-theme-sidebar-foreground); --trees-fg-muted-override: var(--app-theme-sidebar-muted-foreground); --trees-border-color-override: var(--app-theme-sidebar-border); --trees-selected-bg-override: var(--app-theme-sidebar-row-active); --trees-selected-fg-override: var(--app-theme-accent-surface-foreground); --trees-accent-override: var(--app-theme-accent); --trees-focus-ring-color-override: var(--app-theme-focus); --trees-font-family-override: inherit; --trees-font-size-override: 13px; --trees-padding-inline-override: 0px; --trees-item-padding-x-override: 3px; --trees-item-row-gap-override: 3px; --trees-level-gap-override: 6px; --trees-item-height: 26px;`}
></div>

<TreeDetailsHoverCard host={tree ? host : null} {contextKey} getItem={(path) => worktreeByPath.get(path)}>
  {#snippet children(worktree)}
    <WorktreeHoverDetails {worktree} commit={worktree.headOid ? commitsByHash.get(worktree.headOid) : undefined} />
  {/snippet}
</TreeDetailsHoverCard>
