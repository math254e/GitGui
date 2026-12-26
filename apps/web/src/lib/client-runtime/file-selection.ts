import type { ChangedFile, CommitFile, RepositorySnapshot } from "@gitgui/contracts";

export function isUnmerged(file: Pick<ChangedFile, "indexStatus" | "worktreeStatus">): boolean {
  const { indexStatus, worktreeStatus } = file;
  return indexStatus === "U" || worktreeStatus === "U" ||
    (indexStatus === worktreeStatus && (indexStatus === "A" || indexStatus === "D"));
}

export function hasStagedChanges(file: ChangedFile): boolean {
  return !isUnmerged(file) && !["", ".", " ", "?"].includes(file.indexStatus);
}

export function hasUnstagedChanges(file: ChangedFile): boolean {
  return file.indexStatus === "?" || !["", ".", " "].includes(file.worktreeStatus);
}

/** A staged deletion and its untracked replacement can have the same path. */
export function reconcileWorkingTreeFile(
  currentFile: CommitFile | null,
  source: "workingTree" | "staged",
  snapshot: RepositorySnapshot,
): CommitFile | null {
  if (!currentFile) return null;
  const onSide = source === "staged" ? hasStagedChanges : hasUnstagedChanges;
  const next = snapshot.status.changedFiles.find((file) => file.path === currentFile.path && onSide(file));
  if (!next) return null;
  return { path: next.path, originalPath: next.originalPath, status: `${next.indexStatus}${next.worktreeStatus}` };
}
