import type { GitStashMutationResult, GitStashPushSelectedResult, StashInfo } from "@gitgui/contracts";
import type { StashAction, StashNotice } from "./stash-operations";

export function stashReceiptFixtures(stash: StashInfo) {
  const diagnostic = { code: "stash_incomplete", message: "The stash was retained." };
  const mutation = (overrides: Partial<GitStashMutationResult> = {}): GitStashMutationResult => ({
    repositoryId: "repo", target: { selector: stash.selector, expectedOid: stash.hash },
    outcome: "success", stashState: "removed", restore: "succeeded", branch: null,
    error: overrides.outcome && overrides.outcome !== "success" ? diagnostic : null,
    ...overrides,
  });
  const branch = { name: "rescue", switched: true };
  const mutationCases: Array<[StashAction, GitStashMutationResult, StashNotice["tone"], string]> = [
    ["apply", mutation({ stashState: "retained" }), "success", "Stash applied"],
    ["pop", mutation(), "success", "Stash popped"],
    ["drop", mutation({ restore: "notAttempted" }), "success", "Stash deleted"],
    ["apply", mutation({ outcome: "conflicts", restore: "conflicts", stashState: "retained" }), "warning", "Stash restored with conflicts"],
    ["pop", mutation({ outcome: "conflicts", restore: "conflicts", stashState: "retained" }), "warning", "Stash restored with conflicts"],
    ["apply", mutation({ outcome: "partial", restore: "failed", stashState: "retained" }), "warning", "Stash operation incomplete"],
    ["pop", mutation({ outcome: "partial", restore: "failed", stashState: "retained" }), "warning", "Stash operation incomplete"],
    ["pop", mutation({ outcome: "partial", stashState: "retained" }), "warning", "Stash operation incomplete"],
    ["drop", mutation({ outcome: "partial", restore: "notAttempted", stashState: "retained" }), "warning", "Stash operation incomplete"],
    ["branch", mutation({ branch }), "success", "Branch created from stash"],
    ["branch", mutation({ outcome: "partial", stashState: "retained", restore: "notAttempted" }), "warning", "Stash operation incomplete"],
    ["branch", mutation({ outcome: "partial", stashState: "retained", restore: "notAttempted", branch: { ...branch, switched: false } }), "warning", "Stash operation incomplete"],
    ["branch", mutation({ outcome: "branchCreatedRestoreFailed", stashState: "retained", restore: "failed", branch }), "warning", "Branch created; restoration incomplete"],
    ["branch", mutation({ outcome: "branchCreatedRestoreFailed", stashState: "retained", restore: "conflicts", branch }), "warning", "Branch created; restoration incomplete"],
    ["branch", mutation({ outcome: "partial", stashState: "retained", branch }), "warning", "Stash operation incomplete"],
  ];
  const selectedCases: Array<[GitStashPushSelectedResult["outcome"], StashInfo | null, GitStashPushSelectedResult["error"], StashNotice["tone"], string]> = [
    ["success", stash, null, "success", "Selected changes stashed"],
    ["noChanges", null, null, "info", "No changes to stash"],
    ["partial", stash, diagnostic, "warning", "Stash saved; cleanup incomplete"],
    ["partial", null, diagnostic, "warning", "Stash could not be saved"],
  ];
  return { mutation, diagnostic, mutationCases, selectedCases };
}
