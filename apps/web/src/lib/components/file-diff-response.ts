import type { CommitFileDiff, GitHunkPreview, OmittedDiffContent } from "@gitgui/contracts";

export function resolveFileDiffPatch(
  diff: CommitFileDiff,
  preview: GitHunkPreview | null,
  reviewRequired: boolean,
  reviewError: string,
): { patch: string | undefined } | null {
  if (reviewRequired && !preview && !reviewError) return null;
  return { patch: preview && !preview.unavailableReason && preview.patch ? preview.patch : diff.patch };
}

// Repository revalidation can return fresh objects for the same contents.
// Preserve identity so the viewer retains its parsed/highlighted representation.
export function reuseFileDiff(previous: CommitFileDiff | null, next: CommitFileDiff): CommitFileDiff {
  return previous && previous.originalPath === next.originalPath && previous.modifiedPath === next.modifiedPath &&
    previous.originalContent === next.originalContent && previous.modifiedContent === next.modifiedContent &&
    previous.isBinary === next.isBinary && previous.message === next.message && previous.patch === next.patch &&
    sameOmittedContent(previous.omittedContent, next.omittedContent) ? previous : next;
}

function sameOmittedContent(previous?: OmittedDiffContent, next?: OmittedDiffContent): boolean {
  if (!previous || !next) return previous === next;
  return previous.reason === next.reason && previous.maxBytesPerSide === next.maxBytesPerSide &&
    previous.maxLinesPerSide === next.maxLinesPerSide && previous.maxLineBytes === next.maxLineBytes &&
    previous.originalPreview === next.originalPreview && previous.modifiedPreview === next.modifiedPreview;
}

export function reuseHunkPreview(previous: GitHunkPreview | null, next: GitHunkPreview): GitHunkPreview {
  return previous && previous.filePath === next.filePath && previous.staged === next.staged &&
    previous.revision === next.revision && previous.patch === next.patch &&
    previous.unavailableReason === next.unavailableReason ? previous : next;
}

export function hasCurrentHunkReview(
  diff: CommitFileDiff | null,
  preview: GitHunkPreview | null,
  parsed: { source: CommitFileDiff; preview: GitHunkPreview | null } | null,
  reviewedRequestKey: string,
  requestKey: string,
): boolean {
  // Transport activity does not invalidate an already displayed review. A
  // changed selection revision or replacement patch does, until it is ready.
  return preview !== null && !preview.unavailableReason && parsed !== null &&
    parsed.source === diff && parsed.preview === preview &&
    reviewedRequestKey !== "" && reviewedRequestKey === requestKey;
}
