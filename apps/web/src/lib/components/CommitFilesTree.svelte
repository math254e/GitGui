<script lang="ts">
  import { FileTree, type GitStatus } from "@pierre/trees";
  import { onMount } from "svelte";
  import type { CommitFile } from "@gitgui/contracts";
  import { createTreeSelection } from "./file-tree-selection";
  import { getExpandedPaths } from "./sidebar-tree";

  type Props = {
    files: CommitFile[];
    selectedFile: CommitFile | null;
    onSelectFile: (file: CommitFile) => void;
  };

  let { files, selectedFile, onSelectFile }: Props = $props();
  let host = $state<HTMLDivElement | null>(null);
  let tree = $state<FileTree | null>(null);
  let lastTreeSignature = "";
  const selection = createTreeSelection(handleSelectionChange);
  const treeSignature = $derived(files.map((file) =>
    `${file.path}\0${file.originalPath ?? ""}\0${file.status}`).join("\0"));

  const entries = $derived.by(() => {
    // A comparison can contain both a deleted file and its replacement
    // directory. Reserve every real name before disambiguating file rows.
    const directories = new Set<string>();
    const paths = new Set(files.map((file) => file.path));
    for (const path of paths) {
      for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
        directories.add(path.slice(0, i + 1));
      }
    }

    const fileByTreePath = new Map<string, CommitFile>();
    const treePathByPath = new Map<string, string>();
    for (const file of files) {
      if (!file.path) continue;
      let path = file.path;
      if (directories.has(path + "/")) {
        path = `${file.path} (file)`;
        let suffix = 2;
        while (paths.has(path) || directories.has(path + "/")) path = `${file.path} (file ${suffix++})`;
      }
      fileByTreePath.set(path, file);
      treePathByPath.set(file.path, path);
    }
    return { fileByTreePath, treePathByPath, directories: [...directories] };
  });
  const treePaths = $derived([...entries.fileByTreePath.keys()]);
  const treeStatus = $derived([...entries.fileByTreePath].map(([path, file]) => ({
    path, status: gitStatusFor(file.status),
  })));
  const selectedPath = $derived(selectedFile && entries.treePathByPath.get(selectedFile.path));
  const selectedTreePaths = $derived(selectedPath ? [selectedPath] : []);

  onMount(() => {
    if (!host) {
      return;
    }

    lastTreeSignature = treeSignature;
    tree = new FileTree({
      id: "gitgui-commit-files",
      paths: treePaths,
      initialExpandedPaths: entries.directories,
      initialSelectedPaths: selectedTreePaths,
      density: "compact",
      itemHeight: 28,
      gitStatus: treeStatus,
      unsafeCSS: `
        [data-type="item"][data-item-focused="true"]::before,
        [data-type="item"]:focus-visible::before {
          outline: none;
        }
      `,
      onSelectionChange: selection.onChange,
    });
    tree.render({ fileTreeContainer: host });

    return () => {
      tree?.cleanUp();
      tree = null;
    };
  });

  $effect(() => {
    const currentTree = tree;
    if (!currentTree) return;
    selection.sync(currentTree, selectedTreePaths, treeSignature === lastTreeSignature ? undefined : () => {
      const expanded = new Set(getExpandedPaths(currentTree));
      // Pierre opens every ancestor of an expanded path. Only expand new
      // directories beneath open parents, visiting parents before children.
      for (const path of entries.directories) {
        if (expanded.has(path) || currentTree.getItem(path)) continue;
        const parent = path.slice(0, path.lastIndexOf("/", path.length - 2) + 1);
        if (!parent || expanded.has(parent)) expanded.add(path);
      }
      currentTree.resetPaths(treePaths, { initialExpandedPaths: [...expanded] });
      currentTree.setGitStatus(treeStatus);
      lastTreeSignature = treeSignature;
    });
  });

  function handleSelectionChange(selectedPaths: readonly string[]) {
    const selectedPath = selectedPaths[selectedPaths.length - 1];
    const file = selectedPath ? entries.fileByTreePath.get(selectedPath) : undefined;
    if (file) {
      onSelectFile(file);
    }
  }

  function gitStatusFor(status: string): GitStatus {
    switch (status.charAt(0).toUpperCase()) {
      case "A":
        return "added";
      case "D":
        return "deleted";
      case "I":
        return "ignored";
      case "R":
        return "renamed";
      case "?":
        return "untracked";
      default:
        return "modified";
    }
  }
</script>

<div
  bind:this={host}
  class="h-full min-h-0 w-full overflow-hidden"
  role="group"
  aria-label="Changed files"
  style="--trees-bg-override: var(--app-theme-sidebar); --trees-fg-override: var(--app-theme-sidebar-foreground); --trees-fg-muted-override: var(--app-theme-sidebar-muted-foreground); --trees-border-color-override: var(--app-theme-sidebar-border); --trees-bg-muted-override: var(--app-theme-panel-row-hover); --trees-selected-bg-override: var(--app-theme-panel-row-selected); --trees-selected-fg-override: var(--app-theme-sidebar-foreground); --trees-accent-override: var(--app-theme-accent); --trees-focus-ring-color-override: var(--app-theme-focus); --trees-status-added-override: var(--app-theme-diff-addition); --trees-status-deleted-override: var(--app-theme-diff-deletion); --trees-status-modified-override: var(--app-theme-status-modified); --trees-status-renamed-override: var(--app-theme-status-renamed); --trees-status-untracked-override: var(--app-theme-diff-addition); --trees-status-ignored-override: var(--app-theme-text-subtle); --trees-border-radius-override: 0px; --trees-font-family-override: inherit; --trees-font-size-override: 13px; --trees-padding-inline-override: 0px; --trees-item-padding-x-override: 3px; --trees-item-row-gap-override: 6px; --trees-level-gap-override: 7px; --trees-item-height: 28px;"
></div>
