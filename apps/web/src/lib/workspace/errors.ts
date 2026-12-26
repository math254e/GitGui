/**
 * Error presentation helpers.
 *
 * Protocol, transport, and Git failures all reach the UI as unknown values.
 * These helpers turn them into the single sentence the user reads.
 */

export function formatError(caught: unknown): string {
  if (typeof caught === "object" && caught && "message" in caught) {
    const reason = errorReason(caught);
    return reason ? `${caught.message} ${reason}` : `${caught.message}`;
  }

  return String(caught);
}

export function errorReason(caught: object): string {
  const directStderr =
    "stderr" in caught && typeof caught.stderr === "string" ? caught.stderr : "";
  if (directStderr.trim()) {
    return directStderr.trim();
  }

  if (
    !("details" in caught) ||
    typeof caught.details !== "object" ||
    caught.details === null ||
    Array.isArray(caught.details)
  ) {
    return "";
  }

  const details = caught.details;
  if ("stderr" in details && typeof details.stderr === "string" && details.stderr.trim()) {
    return details.stderr.trim();
  }

  if ("status" in details && typeof details.status === "number") {
    return `Git exited with status ${details.status}.`;
  }

  return "";
}

// Only explicit pre-mutation rejections prove that nothing ran. Timeouts,
// transport failures and malformed responses leave completion uncertain.
export const mutationRejectionCodes: ReadonlySet<string> = new Set([
  "unauthorized", "authentication_required", "forbidden", "invalid_request", "invalid_params",
  "method_not_found", "repository_not_configured", "repository_not_found", "server_busy",
]);

function checkoutWouldOverwrite(reason: string): boolean {
  return reason.includes("would be overwritten by checkout") ||
    reason.includes("would be overwritten by switch");
}

/** The snapshot can lag an edit. Only offer a fresh review for a refusal
 * before integration, never for a lost response or a restoration failure. */
export function refusedLocalChanges(caught: unknown): boolean {
  const reason = formatError(caught).toLowerCase();
  if (reason.includes("gitgui stash")) return false;
  return checkoutWouldOverwrite(reason) ||
    reason === "commit or stash tracked changes before starting" ||
    reason.includes("would be overwritten by merge") ||
    reason.includes("cannot rebase: you have unstaged changes") ||
    reason.includes("cannot rebase: your index contains uncommitted changes");
}

export function summarizeGitError(caught: unknown): string {
  const message = formatError(caught);
  const reason = message.toLowerCase();
  // Preserve the receipt, especially a retained stash ID or staged files after a hook failed.
  if (reason.includes("gitgui stash") || reason.includes("git staged your changes")) return message;
  if (checkoutWouldOverwrite(reason) || (reason.includes("local changes") && reason.includes("overwritten"))) {
    return "Local files would be overwritten. Stash your changes or move the affected files first.";
  }
  if (reason.includes("author identity unknown") || reason.includes("unable to auto-detect email address")) {
    return "Set your Git name and email before committing.";
  }
  if (reason.includes("not possible to fast-forward")) {
    return "This branch has diverged and only fast-forward pulls are allowed. Merge or rebase onto the fetched branch.";
  }
  if (reason.includes("non-fast-forward") || reason.includes("[rejected]") && reason.includes("fetch first")) {
    return "The remote has changes. Pull them before pushing again.";
  }
  if (reason.includes("no tracking information") || reason.includes("has no upstream branch")) {
    return "This branch has no upstream. Push it first or check out a remote branch.";
  }
  if (reason.includes("conflict (") || reason.includes("fix conflicts")) {
    return "Resolve and stage the conflicted files.";
  }
  if (/a branch (named )?.+ already exists/.test(reason)) {
    return "That branch already exists.";
  }
  if (reason.includes("not a git repository")) {
    return "This is not a Git repository.";
  }
  return message || "Git could not complete the operation.";
}

const CONNECTION_ERROR_CODES = [
  "connection_failed",
  "not_connected",
  "websocket_unavailable",
  "incompatible_protocol",
  "unauthorized",
  "forbidden",
  "disconnected",
];

/** True when a failure means the environment is no longer reachable. */
export function isConnectionError(caught: unknown): boolean {
  if (typeof caught !== "object" || caught === null) return false;
  if ("kind" in caught) return true;
  if (!("code" in caught)) return false;
  return typeof caught.code === "string" && CONNECTION_ERROR_CODES.includes(caught.code);
}
