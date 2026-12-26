// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { fromStore, writable } from "svelte/store";
import RepositoryLayoutHarness from "./RepositoryLayout.test-harness.svelte";
import type { WorkspaceStore } from "$lib/workspace/workspace-store.svelte";
import { createApplicationRouteAdapter } from "$lib/workspace/application-route-adapter";
import { readLegacyRouteEnvironment } from "./legacy-environment";

const mocks = vi.hoisted(() => ({
  goto: vi.fn(async () => {}),
  page: { route: { id: "/repo/[repositoryId]" }, params: { repositoryId: "same" },
    url: new URL("http://localhost/repo/same?server=http%3A%2F%2F127.0.0.1%3A3774#files") },
}));
vi.mock("$app/state", () => ({ page: mocks.page }));
vi.mock("$app/navigation", () => ({ goto: mocks.goto }));
vi.mock("./RepositoryPage.svelte", () => import("./RepositoryPage.test-fixture.svelte"));

let mounted: ReturnType<typeof mount> | undefined;
afterEach(async () => {
  if (mounted) await unmount(mounted);
  mounted = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  mocks.goto.mockClear();
});

describe("repository route layout integration", () => {
  const a = { environmentId: "a", repositoryId: "same" };
  const b = { environmentId: "b", repositoryId: "same" };
  const repository = { id: "same", name: "Repo", path: "/repo", root: "/repo", isWorktree: false };

  function fixture(initial = a) {
    const active = fromStore(writable(initial));
    const catalogs = {
      a: { hasSnapshot: true, repositories: [repository] },
      b: { hasSnapshot: true, repositories: [repository] },
    };
    const activate = vi.fn(async () => {});
    const store = {
      applicationReady: true,
      environmentEntries: ["a", "b"].map((environmentId) => ({ registration: { environmentId, displayName: environmentId } })),
      environmentCatalogs: catalogs,
      environmentViews: {},
      applicationTabs: { tabs: [a, b].map((target) => ({ target })) },
      get activeApplicationTab() { return { target: active.current }; },
      get workspaceState() { return { environmentId: active.current.environmentId }; },
      get activeRepositoryId() { return active.current.repositoryId; },
      get stashContextKey() { return active.current.environmentId + ":" + active.current.repositoryId; },
      activateRouteRepository: activate, fetchRepository: vi.fn(), closeDiff: vi.fn(),
    } as unknown as WorkspaceStore;
    const adapter = createApplicationRouteAdapter(store, readLegacyRouteEnvironment(window));
    function render() {
      mounted = mount(RepositoryLayoutHarness, { target: document.body, props: { adapter } });
      flushSync();
    }
    return { active, activate, adapter, catalogs, render };
  }

  it("uses the provided coordinator adapter and preserves browser context on ambiguity choice", async () => {
    const { activate, render } = fixture();
    render();
    await Promise.resolve();
    expect(document.querySelectorAll("h1")).toHaveLength(1);
    document.querySelectorAll<HTMLButtonElement>("button")[1].click();
    expect(mocks.goto).toHaveBeenCalledExactlyOnceWith(
      "/repo/b/same?server=http%3A%2F%2F127.0.0.1%3A3774#files", { replaceState: true });
    expect(activate).not.toHaveBeenCalled();
  });

  it("includes every known catalog, keeps incomplete catalogs unresolved and captures the saved hint once", () => {
    localStorage.setItem("gitgui.selectedEnvironment.v3", " b ");
    const { adapter, catalogs } = fixture();
    localStorage.setItem("gitgui.selectedEnvironment.v3", "a");
    expect(adapter.snapshot.legacySelectedEnvironmentId).toBe("b");
    expect(adapter.snapshot.candidates.map((candidate) => candidate.target)).toEqual([a, b]);
    expect(adapter.snapshot.legacyCatalogsReady).toBe(true);
    catalogs.b.hasSnapshot = false;
    expect(adapter.snapshot.legacyCatalogsReady).toBe(false);
  });

  it("treats denied storage access and a denied hint read as no saved preference", () => {
    const denied = () => { throw new Error("Storage denied"); };
    expect(readLegacyRouteEnvironment({ localStorage: { getItem: denied } })).toBeUndefined();
    expect(readLegacyRouteEnvironment({ get localStorage() { return denied(); } })).toBeUndefined();
  });

  it("does not reactivate an already selected saved location", async () => {
    localStorage.setItem("gitgui.selectedEnvironment.v3", "a");
    const { activate, render } = fixture(a);
    render();
    await Promise.resolve();
    expect(document.body.textContent?.trim()).toBe("a:same");
    expect(document.querySelectorAll('[data-testid="repository-presentation"]')).toHaveLength(1);
    expect(activate).not.toHaveBeenCalled();
  });

  it("activates the saved host over a conflicting active tab and waits for its view", async () => {
    localStorage.setItem("gitgui.selectedEnvironment.v3", "a");
    const { activate, active, render } = fixture(b);
    render();
    await Promise.resolve();
    expect(activate).toHaveBeenCalledExactlyOnceWith(a, expect.any(AbortSignal));
    expect(document.querySelector('[data-testid="repository-presentation"]')).toBeNull();
    flushSync(() => { active.current = a; });
    expect(document.body.textContent?.trim()).toBe("a:same");
    expect(activate).toHaveBeenCalledOnce();
    expect(mocks.goto).not.toHaveBeenCalled();
  });
});
