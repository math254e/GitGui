import type { GitIntegrationRecovery, GitIntegrationState } from "@gitgui/contracts";
import type { ContextMenuItem } from "$lib/contextMenu";

export const integrationNames = {
  merge: "Merge", rebase: "Rebase", cherryPick: "Cherry-pick", revert: "Revert", unknown: "Git operation",
} as const;

export function integrationRecoveryMenuItems(state: GitIntegrationState, enabled: boolean): ContextMenuItem<GitIntegrationRecovery>[] {
  if (state.kind === "unknown") return [];
  const name = integrationNames[state.kind].toLowerCase();
  return [
    { id: "continue", label: `Continue ${name}`, disabled: !enabled || state.unresolvedPaths.length > 0 },
    ...(state.kind === "rebase" ? [{ id: "skip" as const, label: "Skip current commit…", disabled: !enabled }] : []),
    { id: "abort", label: `Abort ${name}…`, destructive: true, disabled: !enabled },
  ];
}
