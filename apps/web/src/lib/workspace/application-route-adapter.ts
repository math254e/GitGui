import { sameRepository, scopedRepositoryKey } from "@gitgui/client-runtime/workspace";
import type { RepositorySummary } from "@gitgui/contracts";
import type { RepositoryRouteAdapter, RepositoryRouteCandidate } from "./repository-routing";
import type { WorkspaceStore } from "./workspace-store.svelte";

/** Route activation uses the application tab owner, without writing another URL. */
export function createApplicationRouteAdapter(store: WorkspaceStore, legacySelectedEnvironmentId?: string): RepositoryRouteAdapter {
  return {
    get snapshot() {
      const environmentIds: string[] = [];
      const candidates = new Map<string, RepositoryRouteCandidate>();
      for (const { registration } of store.environmentEntries) {
        const { environmentId, displayName } = registration;
        environmentIds.push(environmentId);
        const add = (repository: RepositorySummary) => {
          const target = { environmentId, repositoryId: repository.id };
          candidates.set(scopedRepositoryKey(target), { target, environmentLabel: displayName, path: repository.root || repository.path });
        };
        for (const repository of store.environmentCatalogs[environmentId]?.repositories ?? []) add(repository);
        for (const item of Object.values(store.environmentViews[environmentId]?.workspaceState?.repositories ?? {})) {
          add(item.repository);
        }
      }
      const activeTarget = store.activeApplicationTab?.target ?? null;
      const viewReady = activeTarget && store.workspaceState?.environmentId === activeTarget.environmentId &&
        store.activeRepositoryId === activeTarget.repositoryId;
      return {
        ready: store.applicationReady,
        environmentIds,
        legacyCatalogsReady: environmentIds.every((id) => store.environmentCatalogs[id]?.hasSnapshot === true),
        candidates: [...candidates.values()],
        legacySelectedEnvironmentId,
        openTargets: store.applicationTabs.tabs.map((tab) => tab.target),
        activeTarget,
        view: viewReady && sameRepository(activeTarget, store.activeApplicationTab!.target) ? store : null,
      };
    },
    activate: (target, { signal }) => store.activateRouteRepository(target, signal),
  };
}
