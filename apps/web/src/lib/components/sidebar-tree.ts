import type { FileTree } from "@pierre/trees";

export function getTreeHeight(tree: FileTree) {
  return Math.max(1, tree.getVisibleCount()) * tree.getItemHeight();
}

export function normalizePath(path: string) {
  return path.replace(/\/$/, "");
}

export function getExpandedPaths(tree: FileTree) {
  return tree.getVisibleRows(0, tree.getVisibleCount() - 1)
    .filter((row) => row.kind === "directory" && row.isExpanded)
    .map((row) => row.path);
}

export function treeFileRow(path: EventTarget[]) {
  return path.find((node): node is HTMLElement =>
    node instanceof HTMLElement && node.dataset.type === "item" && node.dataset.itemType === "file",
  );
}

export function treeKeyboardRow(event: KeyboardEvent, host: HTMLElement | null) {
  return treeFileRow(event.composedPath()) ??
    (host?.shadowRoot ?? host)?.querySelector<HTMLElement>('[data-item-focused="true"][data-item-type="file"]');
}

export function isDecorationEvent(path: EventTarget[]) {
  return path.some((node) => node instanceof Element && node.getAttribute("data-item-section") === "decoration");
}

export function highlightMenuRow(host: HTMLElement | null, path: string) {
  // Match by path so virtualized replacement rows stay highlighted while the menu is open.
  const highlight = document.createElement("style");
  highlight.textContent = `[data-type="item"][data-item-path="${CSS.escape(path)}"] {
    background-color: var(--trees-bg-muted);
    --truncate-marker-background-overlay-color: var(--trees-bg-muted);
  }`;
  host?.shadowRoot?.append(highlight);
  return highlight;
}

export const treeBaseCSS = `
  [data-file-tree-virtualized-scroll="true"] {
    scrollbar-gutter: auto;
  }

  [data-type="item"][data-item-focused="true"]::before,
  [data-type="item"]:focus-visible::before {
    outline: none;
  }
`;

// Preserve the beginning of branch and worktree names in narrow sidebars.
export const treeTruncationCSS = `
  [data-item-section="content"] {
    flex: 1 1 auto;
    min-width: 0;
    white-space: nowrap;
  }

  [data-item-section="content"] > [data-truncate-group-container="middle"] {
    display: block;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap !important;
  }

  [data-item-section="content"] > [data-truncate-group-container="middle"] > div,
  [data-item-section="content"] > [data-truncate-group-container="middle"] [data-truncate-container],
  [data-item-section="content"] > [data-truncate-group-container="middle"] [data-truncate-grid],
  [data-item-section="content"] > [data-truncate-group-container="middle"] [data-truncate-grid] > div:not([data-truncate-marker-cell]):not([data-truncate-fill]) {
    display: contents;
  }

  [data-item-section="content"] > [data-truncate-group-container="middle"] [data-truncate-content="visible"] {
    display: inline;
    direction: ltr;
    white-space: nowrap !important;
  }

  [data-item-section="content"] > [data-truncate-group-container="middle"] [data-truncate-content="visible"] > span {
    unicode-bidi: normal;
  }

  [data-item-section="content"] > [data-truncate-group-container="middle"] [data-truncate-content="overflow"],
  [data-item-section="content"] > [data-truncate-group-container="middle"] [data-truncate-marker-cell],
  [data-item-section="content"] > [data-truncate-group-container="middle"] [data-truncate-fill] {
    display: none;
  }
`;
