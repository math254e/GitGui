<script lang="ts">
  import { FileTree, type GitStatus, type GitStatusEntry } from "@pierre/trees";
  import { Minus, Plus } from "@lucide/svelte";
  import { onDestroy, onMount } from "svelte";
  import { dismissContextMenu, showContextMenu, type ContextMenuItem } from "$lib/contextMenu";
  import { isUnmerged } from "$lib/client-runtime/file-selection";
  import { stashContextPaths } from "$lib/workspace/stash-selection";
  import type { ChangedFile, CommitFile } from "@gitgui/contracts";
  import { createTreeSelection } from "./file-tree-selection";
  import { highlightMenuRow, treeFileRow } from "./sidebar-tree";

  type Props = {
    contextKey?: string | null;
    onStashSelected?: (files: ChangedFile[]) => void;
    canStashSelected?: boolean;
    files: ChangedFile[];
    selectedPaths: string[];
    treeId: string;
    actionLabel: "Stage" | "Unstage";
    onSelectFile: (file: CommitFile, selectedFiles: ChangedFile[]) => void;
    onSelectionChange: (files: ChangedFile[]) => void;
    onAction: (file: ChangedFile) => void;
    onDiscardSelected?: (files: ChangedFile[]) => void;
    disabled?: boolean;
  };

  type TreeFile = {
    file: ChangedFile;
    path: string;
  };

  let {
    contextKey = null, onStashSelected, canStashSelected = false,
    files,
    selectedPaths,
    treeId,
    actionLabel,
    onSelectFile,
    onSelectionChange,
    onAction,
    onDiscardSelected,
    disabled = false,
  }: Props = $props();

  let host = $state<HTMLDivElement | null>(null);
  let tree = $state<FileTree | null>(null);
  let lastTreeSignature = "";
  let scrollTop = $state(0);
  const selection = createTreeSelection(handleSelectionChange);
  let scrollElement: HTMLElement | null = null;
  let scrollMetricsObserver: ResizeObserver | null = null;
  let scrollMutationObserver: MutationObserver | null = null;
  let scrollbarGutter = $state(15);
  let treeHasOverflow = $state(false);
  const contextMenuOwner = {};
  $effect(() => { void contextKey; dismissContextMenu(contextMenuOwner); });

  const treeFiles = $derived(files.map((file, index) => ({ file, path: treePathFor(file, index) })));
  const fileByTreePath = $derived(new Map(treeFiles.map(({ path, file }) => [path, file])));
  const treeSignature = $derived(files.map((file) =>
    `${file.path}\0${file.originalPath ?? ""}\0${file.indexStatus}${file.worktreeStatus}`).join("\0"));
  const treePaths = $derived(treeFiles.map((entry) => entry.path));
  const treeStatus = $derived(treeFiles.map(toGitStatusEntry));
  const selectedTreePaths = $derived(
    treeFiles.filter((entry) => selectedPaths.includes(entry.file.path)).map((entry) => entry.path),
  );

  onMount(() => {
    if (!host) {
      return;
    }

    lastTreeSignature = treeSignature;
    tree = new FileTree({
      id: treeId,
      paths: treePaths,
      initialExpansion: "open",
      initialSelectedPaths: selectedTreePaths,
      density: "compact",
      itemHeight: 28,
      gitStatus: treeStatus,
      renderRowDecoration: ({ item }) => {
        const file = fileByTreePath.get(item.path);
        return file ? { text: rowLabel(file), title: fileTitle(file) } : null;
      },
      onSelectionChange: selection.onChange,
      unsafeCSS: `
        /* Keep the staging list's scrollbar discoverable when the tree is idle. */
        [data-file-tree-virtualized-scroll="true"] {
          --trees-scrollbar-thumb-current: var(--trees-scrollbar-thumb);
          scrollbar-color: var(--trees-scrollbar-thumb) transparent;
        }

        [data-file-tree-virtualized-scroll="true"]::-webkit-scrollbar-thumb {
          background-color: var(--trees-scrollbar-thumb);
        }

        [data-type="item"] {
          /* Reserve the action button lane and reclaim the gutter when it is unused. */
          margin-right: var(--gitgui-tree-row-margin-right, 13px);
          padding-right: 0;
        }

        [data-type="item"][data-item-focused="true"]::before,
        [data-type="item"]:focus-visible::before {
          outline: none;
        }

        [data-item-section="icon"] {
          flex: none;
          width: 20px;
        }

        [data-item-section="icon"] > svg {
          width: 18px;
          height: 18px;
        }

        [data-item-section="spacing"] {
          display: none;
        }

        [data-item-section="content"] {
          display: none;
        }

        [data-item-section="decoration"] {
          flex: 1 1 auto;
          min-width: 0;
          max-width: none;
          justify-content: flex-start;
          text-align: start;
        }

        [data-item-section="decoration"] > span {
          display: block;
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        [data-item-section="git"] {
          flex: none;
          width: 22px;
          box-sizing: border-box;
          justify-content: flex-end;
          padding-right: 10px;
        }

        [data-item-section="git"] > span {
          width: auto;
        }
      `,
    });
    const container = host;
    tree.render({ fileTreeContainer: container });
    // Listen on the tree host so keyboard and pointer events from rows in
    // Pierre's shadow root share the same target lookup.
    container.addEventListener("contextmenu", handleContextMenu);
    container.addEventListener("keydown", handleTreeKeydown);

    scrollElement = host.shadowRoot?.querySelector<HTMLElement>("[data-file-tree-virtualized-scroll]") ?? null;
    scrollElement?.addEventListener("scroll", handleScroll, { passive: true });
    scrollTop = scrollElement?.scrollTop ?? 0;
    scrollMetricsObserver = new ResizeObserver(syncScrollMetrics);
    scrollMetricsObserver.observe(host);

    if (scrollElement) {
      scrollMetricsObserver.observe(scrollElement);
      const list = host.shadowRoot?.querySelector<HTMLElement>("[data-file-tree-virtualized-list]");
      if (list) {
        scrollMetricsObserver.observe(list);
      }

      scrollMutationObserver = new MutationObserver(() => {
        syncScrollMetrics();
        syncRowLabels();
      });
      scrollMutationObserver.observe(scrollElement, {
        attributes: true,
        childList: true,
        subtree: true,
      });
    }

    syncScrollMetrics();
    syncRowLabels();

    return () => {
      container.removeEventListener("contextmenu", handleContextMenu);
      container.removeEventListener("keydown", handleTreeKeydown);
      scrollElement?.removeEventListener("scroll", handleScroll);
      scrollMetricsObserver?.disconnect();
      scrollMetricsObserver = null;
      scrollMutationObserver?.disconnect();
      scrollMutationObserver = null;
      scrollElement = null;
      tree?.cleanUp();
      tree = null;
    };
  });

  onDestroy(() => dismissContextMenu(contextMenuOwner));

  $effect(() => {
    const currentTree = tree;
    if (!currentTree) return;
    selection.sync(currentTree, selectedTreePaths, treeSignature === lastTreeSignature ? undefined : () => {
      currentTree.resetPaths(treePaths);
      currentTree.setGitStatus(treeStatus);
      lastTreeSignature = treeSignature;
      syncRowLabels();
    });
  });

  function handleScroll(event: Event) {
    scrollTop = (event.currentTarget as HTMLElement).scrollTop;
    syncScrollMetrics();
  }

  function handleContextMenu(event: MouseEvent) {
    const row = contextRow(event);
    if (row) openFileContextMenu(row, { x: event.clientX, y: event.clientY });
  }

  function handleTreeKeydown(event: KeyboardEvent) {
    if (event.key !== "ContextMenu" && event.key !== "Apps" && !(event.shiftKey && event.key === "F10")) {
      return;
    }

    const row = contextRow(event);
    if (!row) return;
    const rect = row.getBoundingClientRect();
    openFileContextMenu(row, { x: rect.left, y: rect.bottom });
  }

  function openFileContextMenu(row: HTMLElement, position: { x: number; y: number }) {
    const treePath = row.dataset.itemPath ?? "";
    const file = fileByTreePath.get(treePath);
    if (!file) return;
    const key = contextKey;
    const paths = stashContextPaths(file.path, selectedPaths);
    const selectedFiles = files.filter((entry) => paths.includes(entry.path)).map((entry) => ({ ...entry }));
    const hasConflicts = selectedFiles.some(isUnmerged);
    const items: ContextMenuItem<"discard-selected" | "stash-selected">[] = [];
    if (onDiscardSelected) {
      items.push({
        id: "discard-selected", label: selectedFiles.length > 1 ? "Discard selected" : "Discard changes",
        destructive: true, icon: "trash", disabled: hasConflicts,
      });
    }
    if (onStashSelected) {
      const source = actionLabel === "Unstage" ? "staged" : "unstaged";
      items.push({ id: "stash-selected", label: `Stash ${source} changes${selectedFiles.length > 1 ? ` (${selectedFiles.length} selected)` : ""}…`, disabled: !canStashSelected || hasConflicts });
    }
    if (!items.length) return;

    const menu = showContextMenu(items, position, contextMenuOwner, onStashSelected ? { width: 320 } : undefined);
    const highlight = highlightMenuRow(host, treePath);

    void menu.then((selected) => {
      highlight.remove();
      if (disabled || key !== contextKey) {
        return;
      }
      if (selected === "stash-selected" && canStashSelected) onStashSelected?.(selectedFiles);
      if (selected === "discard-selected" && selectedFiles.length > 0) {
        onDiscardSelected?.(selectedFiles);
      }
    });
  }

  function contextRow(event: Event) {
    if (disabled || (!onDiscardSelected && !onStashSelected)) return;
    const row = treeFileRow(event.composedPath());
    if (row) event.preventDefault();
    return row;
  }

  function rowLabel(file: ChangedFile) {
    return isUnmerged(file) ? `Conflict · ${file.path}` : file.path;
  }

  // Pierre derives aria-label from the synthetic ID even when a decoration
  // replaces the visible name. Virtualized rows can be reused for another file.
  function syncRowLabels() {
    for (const row of scrollElement?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []) {
      const file = fileByTreePath.get(row.dataset.itemPath ?? "");
      if (!file) continue;
      const label = rowLabel(file);
      if (row.getAttribute("aria-label") !== label) row.setAttribute("aria-label", label);
    }
  }

  function syncScrollMetrics() {
    if (!scrollElement) {
      treeHasOverflow = false;
      return;
    }

    scrollbarGutter = Math.max(0, scrollElement.offsetWidth - scrollElement.clientWidth);
    treeHasOverflow = scrollElement.scrollHeight > scrollElement.clientHeight + 1;
  }

  function handleSelectionChange(selectedPaths: readonly string[]) {
    const selectedFiles = selectedPaths
      .map((path) => fileByTreePath.get(path))
      .filter((file): file is ChangedFile => Boolean(file));
    const selectedPath = selectedPaths[selectedPaths.length - 1];
    const file = selectedPath ? fileByTreePath.get(selectedPath) : undefined;

    onSelectionChange(selectedFiles);

    if (file) {
      onSelectFile(toCommitFile(file), selectedFiles);
    }
  }

  function treePathFor(file: ChangedFile, index: number) {
    const pathSegments = file.path.split("/");
    const basename = pathSegments.at(-1) ?? file.path;
    const parentPath = pathSegments.slice(0, -1).join("/");
    const identity = `${parentPath}\0${file.originalPath ?? ""}`;
    return `gitgui-working-file-${index}-${encodeURIComponent(identity)}-${basename}`;
  }

  function toCommitFile(file: ChangedFile): CommitFile {
    return {
      path: file.path,
      originalPath: file.originalPath,
      status: `${file.indexStatus}${file.worktreeStatus}`,
    };
  }

  function fileTitle(file: ChangedFile) {
    const status = `${file.indexStatus}${file.worktreeStatus}`;
    return file.originalPath ? `${status}: ${file.originalPath} -> ${file.path}` : `${status}: ${file.path}`;
  }

  function statusFor(file: ChangedFile): GitStatus {
    if (isUnmerged(file)) return "modified";
    const status = actionLabel === "Unstage" ? file.indexStatus : file.worktreeStatus;

    switch (status) {
      case "A":
        return "added";
      case "D":
        return "deleted";
      case "R":
      case "C":
        return "renamed";
      case "?":
        return "untracked";
      default:
        return "modified";
    }
  }

  function toGitStatusEntry(entry: TreeFile): GitStatusEntry {
    return {
      path: entry.path,
      status: statusFor(entry.file),
    };
  }

  function actionTitle(file: ChangedFile) {
    return isUnmerged(file) ? `Stage resolution for ${file.path}` : `${actionLabel} ${file.path}`;
  }
</script>

<div class="relative h-full min-h-0 w-full overflow-hidden" role="group" aria-label={`${actionLabel} files`}>
  <div bind:this={host} class="h-full min-h-0 w-full overflow-hidden" style={`--gitgui-tree-row-margin-right: ${13 + (treeHasOverflow ? scrollbarGutter : 0)}px; --trees-bg-override: var(--app-theme-sidebar); --trees-fg-override: var(--app-theme-sidebar-foreground); --trees-fg-muted-override: var(--app-theme-sidebar-muted-foreground); --trees-border-color-override: var(--app-theme-sidebar-border); --trees-bg-muted-override: var(--app-theme-panel-row-hover); --trees-selected-bg-override: var(--app-theme-panel-row-selected); --trees-selected-fg-override: var(--app-theme-sidebar-foreground); --trees-accent-override: var(--app-theme-accent); --trees-focus-ring-color-override: var(--app-theme-focus); --trees-status-added-override: var(--app-theme-diff-addition); --trees-status-deleted-override: var(--app-theme-diff-deletion); --trees-status-modified-override: var(--app-theme-status-modified); --trees-status-renamed-override: var(--app-theme-status-renamed); --trees-status-untracked-override: var(--app-theme-diff-addition); --trees-status-ignored-override: var(--app-theme-text-subtle); --trees-border-radius-override: 4px; --trees-font-family-override: inherit; --trees-font-size-override: 13px; --trees-padding-inline-override: 3px; --trees-item-padding-x-override: 3px; --trees-item-row-gap-override: 6px; --trees-level-gap-override: 0px; --trees-icon-width-override: 18px; --trees-item-height: 28px;`}></div>

  <div class="pointer-events-none absolute inset-0 overflow-hidden">
    {#each treeFiles as entry, index (entry.path)}
      <button
        aria-label={actionTitle(entry.file)}
        class="pointer-events-auto absolute inline-flex h-7 w-7 items-center justify-center rounded bg-[var(--app-theme-sidebar)] text-[var(--app-theme-text-muted)] transition-colors hover:bg-[var(--app-theme-panel-row-hover)] hover:text-[var(--app-theme-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus)] disabled:cursor-not-allowed disabled:opacity-40"
        disabled={disabled}
        style={`top: ${index * 28 - scrollTop}px; right: ${treeHasOverflow ? scrollbarGutter : 0}px`}
        title={actionTitle(entry.file)}
        type="button"
        onclick={() => onAction(entry.file)}
      >
        {#if actionLabel === "Stage"}
          <Plus aria-hidden="true" size={15} strokeWidth={2.25} />
        {:else}
          <Minus aria-hidden="true" size={15} strokeWidth={2.25} />
        {/if}
      </button>
    {/each}
  </div>

</div>
