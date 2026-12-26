import { scopedRepositoryKey, sameRepository, type ScopedRepositoryRef } from "./repository.ts";
import { CheckoutAlreadyOpenError, closeRepositoryTab, openRepositoryTab, removeEnvironmentTabs, selectRepositoryTab, switchRepositoryTab, type RepositoryTab, type RepositoryTabs } from "./tabs.ts";

interface PendingTransition {
  readonly tabId: string;
  readonly environmentId: string;
  readonly source?: RepositoryTab;
  reservedCheckout?: string;
}

/** Application-owned tab transitions. Remote preparation never holds the commit queue. */
export class WorkspaceTabCoordinator {
  private stateValue: RepositoryTabs;
  private queue: Promise<void> = Promise.resolve();
  // Object identity keeps stale operations invalid even if a tab ID is reused.
  private readonly pending = new Set<PendingTransition>();
  private disposed = false;
  private readonly listeners = new Set<(state: RepositoryTabs) => void>();

  constructor(initial: RepositoryTabs, private readonly save: (state: RepositoryTabs) => Promise<void> | void) {
    this.stateValue = copy(initial);
  }
  get state(): RepositoryTabs { return copy(this.stateValue); }
  subscribe(listener: (state: RepositoryTabs) => void): () => void {
    this.listeners.add(listener); listener(this.state); return () => this.listeners.delete(listener);
  }
  private commit(change: (state: RepositoryTabs) => RepositoryTabs, stillValid?: () => boolean): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.disposed) throw new Error("Workspace is disposed.");
      const next = change(this.stateValue);
      if (next === this.stateValue) return;
      await this.save(copy(next));
      // A close or environment removal can invalidate a transition while an
      // asynchronous persistence adapter is writing. Restore the last published
      // state before letting the queued close/removal proceed.
      if (stillValid && !stillValid()) {
        await this.save(copy(this.stateValue));
        throw new Error("Workspace operation is no longer current.");
      }
      this.stateValue = copy(next);
      for (const listener of this.listeners) listener(this.state);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
  select(tabId: string, signal?: AbortSignal): Promise<void> {
    const valid = () => !signal?.aborted && !this.disposed;
    return this.commit((state) => {
      if (!valid()) throw new Error("Workspace operation is no longer current.");
      return selectRepositoryTab(state, tabId);
    }, valid);
  }
  move(tabId: string, targetId: string, side: "before" | "after"): Promise<void> {
    return this.commit((state) => {
      const source = state.tabs.findIndex((tab) => tab.tabId === tabId);
      if (source < 0 || tabId === targetId || !state.tabs.some((tab) => tab.tabId === targetId)) return state;
      const tabs = [...state.tabs];
      const [tab] = tabs.splice(source, 1);
      const target = tabs.findIndex((item) => item.tabId === targetId);
      tabs.splice(target + (side === "after" ? 1 : 0), 0, tab);
      if (tabs.every((item, index) => item === state.tabs[index])) return state;
      return { ...state, tabs };
    });
  }
  close(tabId: string): Promise<void> {
    this.invalidateTab(tabId);
    return this.commit((state) => closeRepositoryTab(state, tabId));
  }
  /** A delayed repository operation may close only the checkout it captured. */
  closeIfMatches(tabId: string, expectedTarget: ScopedRepositoryRef): Promise<void> {
    const expected = { ...expectedTarget };
    return this.commit((state) => {
      const tab = state.tabs.find((candidate) => candidate.tabId === tabId);
      if (!tab || !sameRepository(tab.target, expected)) return state;
      this.invalidateTab(tabId);
      return closeRepositoryTab(state, tabId);
    });
  }
  removeEnvironment(environmentId: string): Promise<void> {
    for (const operation of this.pending) {
      if (operation.environmentId === environmentId || operation.source?.target.environmentId === environmentId) {
        this.pending.delete(operation);
      }
    }
    return this.commit((state) => removeEnvironmentTabs(state, environmentId));
  }
  dispose(): void { this.disposed = true; this.pending.clear(); this.listeners.clear(); }

  /** resolve canonicalizes a path; prepare loads data without publishing the tab. */
  async open(tabId: string, environmentId: string, resolve: () => Promise<ScopedRepositoryRef>, prepare: (target: ScopedRepositoryRef) => Promise<void>, origin?: { tabId: string; target: ScopedRepositoryRef }, signal?: AbortSignal): Promise<void> {
    await this.transition(tabId, environmentId, resolve, prepare, false, origin, signal);
  }
  async switch(tabId: string, environmentId: string, resolve: () => Promise<ScopedRepositoryRef>, prepare: (target: ScopedRepositoryRef) => Promise<void>, signal?: AbortSignal): Promise<void> {
    await this.transition(tabId, environmentId, resolve, prepare, true, undefined, signal);
  }
  private invalidateTab(tabId: string): void {
    for (const operation of this.pending) {
      if (operation.tabId === tabId || operation.source?.tabId === tabId) this.pending.delete(operation);
    }
  }
  private async transition(tabId: string, environmentId: string, resolve: () => Promise<ScopedRepositoryRef>, prepare: (target: ScopedRepositoryRef) => Promise<void>, switching: boolean, origin?: RepositoryTab, signal?: AbortSignal): Promise<void> {
    // Resolving a path can create or register a repository on the server.
    if (signal?.aborted || this.disposed) throw new Error("Workspace operation is no longer current.");
    const source = switching ? this.stateValue.tabs.find((tab) => tab.tabId === tabId) : origin;
    if (switching && !source) throw new Error("Tab is no longer open.");
    const sourceIsCurrent = () => !source || this.stateValue.tabs.some((tab) =>
      tab.tabId === source.tabId && sameRepository(tab.target, source.target));
    if (origin && !sourceIsCurrent()) throw new Error("The source tab has changed.");

    this.invalidateTab(tabId);
    const operation: PendingTransition = { tabId, environmentId, source };
    this.pending.add(operation);
    const valid = () => !signal?.aborted && !this.disposed && this.pending.has(operation) && sourceIsCurrent();
    const release = () => { this.pending.delete(operation); };
    signal?.addEventListener("abort", release, { once: true });
    try {
      const target = await resolve();
      if (target.environmentId !== environmentId) throw new Error("Resolved checkout belongs to another environment.");
      if (!valid()) throw new Error("Workspace operation is no longer current.");
      if (switching && source && sameRepository(source.target, target)) return;
      const key = scopedRepositoryKey(target);
      if ([...this.pending].some((other) => other.reservedCheckout === key) ||
          this.stateValue.tabs.some((tab) => sameRepository(tab.target, target))) {
        throw new CheckoutAlreadyOpenError();
      }
      operation.reservedCheckout = key;
      await prepare(target);
      await this.commit((state) => {
        if (!valid()) throw new Error("Workspace operation is no longer current.");
        return switching ? switchRepositoryTab(state, tabId, target) : openRepositoryTab(state, { tabId, target });
      }, valid);
    } finally {
      signal?.removeEventListener("abort", release);
      release();
    }
  }
}

function copy(state: RepositoryTabs): RepositoryTabs {
  return { tabs: state.tabs.map((tab) => ({ tabId: tab.tabId, target: { ...tab.target } })), activeTabId: state.activeTabId };
}
