import type { FileTree } from "@pierre/trees";

/** Resetting Pierre's paths can publish a trimmed selection synchronously.
 * Only user selections should escape the tree, including during a refresh. */
export function createTreeSelection(onSelect: (paths: readonly string[]) => void) {
  let pending = 0;
  return {
    onChange(paths: readonly string[]) {
      if (!pending) onSelect(paths);
    },
    sync(tree: FileTree, paths: readonly string[], reset?: () => void) {
      const desired = new Set(paths);
      const current = tree.getSelectedPaths();
      if (!reset && current.length === desired.size && current.every((path) => desired.has(path))) return;
      pending++;
      try {
        reset?.();
        for (const path of tree.getSelectedPaths()) {
          if (!desired.has(path)) tree.getItem(path)?.deselect();
        }
        for (const path of desired) tree.getItem(path)?.select();
      } finally {
        queueMicrotask(() => pending--);
      }
    },
  };
}
