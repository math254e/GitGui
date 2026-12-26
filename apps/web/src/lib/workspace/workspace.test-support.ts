import type { RepositorySnapshot, RepositorySummary } from "@gitgui/contracts";
import type { ClientWorkspaceState } from "../client-runtime";

export function repository(id = "same"): RepositorySummary {
  return { id, name: id, path: `/${id}`, root: `/${id}`, isWorktree: false };
}

export function snapshot(id = "same", options: {
  headOid?: string;
  commits?: RepositorySnapshot["commits"];
  stashes?: RepositorySnapshot["stashes"];
} = {}): RepositorySnapshot {
  return {
    info: { path: `/${id}`, root: `/${id}` },
    status: { currentBranch: "main", headOid: options.headOid ?? "head", ahead: 0, behind: 0, changedFiles: [] },
    commits: options.commits ?? [], refs: [], worktrees: [], stashes: options.stashes ?? [],
    graph: { commits: [], edges: [], headLane: null, width: 1 },
  };
}

export function workspaceState(environmentId: string, id = "same", initialSnapshot = snapshot(id)): ClientWorkspaceState {
  return {
    environmentId, activeRepositoryId: id, openRepositoryIds: [id], recentRepositories: [],
    fileContentRevisions: {}, restoring: false, opening: false, refreshing: false,
    repositories: { [id]: { repository: repository(id), snapshot: initialSnapshot, loading: false, refreshing: false } },
  };
}
