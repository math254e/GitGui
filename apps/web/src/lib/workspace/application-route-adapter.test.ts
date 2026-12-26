import { expect, it } from "vitest";
import { createApplicationRouteAdapter } from "./application-route-adapter";
import { repository, workspaceState } from "./workspace.test-support";
import type { WorkspaceStore } from "./workspace-store.svelte";

it("keeps equal repository IDs scoped and prefers the open workspace path for each host", () => {
  const catalogs = {
    local: { hasSnapshot: true, repositories: [{ ...repository(), root: "/cached" }] },
    remote: { hasSnapshot: false, repositories: [{ ...repository(), root: "", path: "/remote" }] },
  };
  const store = {
    environmentEntries: [
      { registration: { environmentId: "local", displayName: "Desktop" } },
      { registration: { environmentId: "remote", displayName: "Server" } },
    ],
    environmentCatalogs: catalogs,
    environmentViews: { local: { workspaceState: workspaceState("local") } },
    applicationTabs: { tabs: [] },
  } as unknown as WorkspaceStore;
  const adapter = createApplicationRouteAdapter(store);
  expect(adapter.snapshot).toMatchObject({
    environmentIds: ["local", "remote"],
    legacyCatalogsReady: false,
    candidates: [
      { target: { environmentId: "local", repositoryId: "same" }, environmentLabel: "Desktop", path: "/same" },
      { target: { environmentId: "remote", repositoryId: "same" }, environmentLabel: "Server", path: "/remote" },
    ],
  });
  catalogs.remote.hasSnapshot = true;
  expect(adapter.snapshot.legacyCatalogsReady).toBe(true);
});
