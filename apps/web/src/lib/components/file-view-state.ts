import type { CommitFileDiff } from "@gitgui/contracts";

export function fileViewState(
  diff: CommitFileDiff | null,
  loading: boolean,
  error: string,
  renderError: string,
  rendererReady: boolean,
): "loading" | "error" | "binary" | "omitted" | "ready" {
  if (loading) return "loading";
  if (error) return "error";
  // Both notices can be shown without a text renderer.
  if (diff?.omittedContent) return "omitted";
  if (diff?.isBinary) return "binary";
  if (renderError) return "error";
  if (diff && !rendererReady) return "loading";
  return "ready";
}
