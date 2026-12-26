import { describe, expect, it, vi } from "vitest";
import {
  ApplicationWorkspaceMetadataAdapter,
  createApplicationWorkspaceCoordinator,
  EnvironmentWorkspaceRemovalJournal,
} from "./application-workspace-metadata";
import { LocalStorageWorkspaceMetadataAdapter, workspaceMetadataKey } from "./metadata";

function storage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; }, clear: () => values.clear(), key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
}

describe("application workspace metadata", () => {
  it("migrates legacy primary tabs even before that environment registers", async () => {
    const backing = storage();
    const old = new LocalStorageWorkspaceMetadataAdapter(backing);
    await old.save({ environmentId: "late-primary" }, { schemaVersion: 1, openRepositoryIds: ["repo"], activeRepositoryId: "repo", recentRepositories: [] });
    const adapter = new ApplicationWorkspaceMetadataAdapter(backing);
    const result = await adapter.loadOrMigrate([], "late-primary", () => "tab");
    expect(result.tabs).toEqual([{ tabId: "tab", target: { environmentId: "late-primary", repositoryId: "repo" } }]);
    expect(result.activeTabId).toBe("tab");
  });
  it("retains tabs for environments whose registrations arrive later", async () => {
    const backing = storage();
    const adapter = new ApplicationWorkspaceMetadataAdapter(backing);
    adapter.save({ tabs: [
      { tabId: "a", target: { environmentId: "a", repositoryId: "one" } },
      { tabId: "b", target: { environmentId: "b", repositoryId: "one" } },
    ], activeTabId: "a" });
    const coordinator = await createApplicationWorkspaceCoordinator(backing, ["b"]);
    expect(coordinator.state.activeTabId).toBe("a");
    expect(coordinator.state.tabs.map((tab) => tab.tabId)).toEqual(["a", "b"]);
    expect(adapter.load()).toEqual(coordinator.state);
  });
  it("migrates tabs from all environments while preserving old records and scoped duplicates", async () => {
    const backing = storage();
    const old = new LocalStorageWorkspaceMetadataAdapter(backing);
    await old.save({ environmentId: "a" }, { schemaVersion: 1, openRepositoryIds: ["one", "two"], activeRepositoryId: "one", recentRepositories: [] });
    await old.save({ environmentId: "b" }, { schemaVersion: 1, openRepositoryIds: ["one", "two"], activeRepositoryId: "two", recentRepositories: [] });
    let id = 0;
    const adapter = new ApplicationWorkspaceMetadataAdapter(backing);
    const result = await adapter.loadOrMigrate(["a", "b"], "b", () => `tab-${++id}`);
    expect(result.tabs.map((tab) => tab.target)).toEqual([
      { environmentId: "b", repositoryId: "one" },
      { environmentId: "b", repositoryId: "two" },
      { environmentId: "a", repositoryId: "one" },
      { environmentId: "a", repositoryId: "two" },
    ]);
    expect(result.activeTabId).toBe("tab-2");
    expect(await old.load({ environmentId: "a" })).not.toBeNull();
    expect(await adapter.loadOrMigrate(["a"], "a", () => { throw new Error("must not migrate twice"); })).toEqual(result);
  });

  it.each(["", "{broken", "[]", '{"schemaVersion":2}'])("can retry migration after repairing a malformed legacy record (%s)", async (bad) => {
    const backing = storage();
    const legacy = new LocalStorageWorkspaceMetadataAdapter(backing);
    const metadata = { schemaVersion: 1, openRepositoryIds: ["repo"], activeRepositoryId: "repo", recentRepositories: [] };
    await legacy.save({ environmentId: "a" }, metadata);
    const late = { environmentId: "late" };
    const key = `gitgui.workspace.${workspaceMetadataKey(late)}`;
    backing.setItem(key, bad);
    expect(await legacy.load(late)).toBeNull();
    const adapter = new ApplicationWorkspaceMetadataAdapter(backing);
    await expect(adapter.loadOrMigrate(["a", "missing"], "a")).rejects.toThrow();
    expect(adapter.load()).toBeNull();
    expect(backing.getItem(key)).toBe(bad);
    await legacy.save(late, metadata);
    const result = await adapter.loadOrMigrate(["a", "missing"], "a");
    expect(result.tabs.map((tab) => tab.target.environmentId)).toEqual(["a", "late"]);
    expect(adapter.load()).toEqual(result);
  });

  it("keeps a late primary recoverable if legacy key discovery would be truncated", async () => {
    const backing = storage();
    for (let i = 0; i < 10_000; i++) backing.setItem(`unrelated-${i}`, "x");
    await new LocalStorageWorkspaceMetadataAdapter(backing).save({ environmentId: "late" }, {
      schemaVersion: 1, openRepositoryIds: ["repo"], activeRepositoryId: "repo", recentRepositories: [],
    });
    const adapter = new ApplicationWorkspaceMetadataAdapter(backing);
    await expect(adapter.loadOrMigrate([], undefined)).rejects.toThrow("Too many storage keys");
    expect(adapter.load()).toBeNull();
    for (let i = 0; i < 10_000; i++) backing.removeItem(`unrelated-${i}`);
    const result = await adapter.loadOrMigrate([], undefined);
    expect(result.tabs.map((tab) => tab.target)).toEqual([{ environmentId: "late", repositoryId: "repo" }]);
  });

  it("reads the original encoded environment key, filters recents and keeps migration targets unique", async () => {
    const backing = storage();
    const key = "gitgui.workspace.0061.0065006e007600690072006f006e006d0065006e0074";
    const recent = { repositoryId: "one", lastOpenedAt: 123, order: 0 };
    backing.setItem(key, JSON.stringify({
      schemaVersion: 1, openRepositoryIds: ["one", "one"], activeRepositoryId: "one",
      recentRepositories: [{ ...recent, unexpected: "private" }, { ...recent, order: 3 }],
    }));
    const legacy = new LocalStorageWorkspaceMetadataAdapter(backing);
    const identity = { environmentId: "a" };
    const metadata = await legacy.load(identity);
    expect(metadata?.recentRepositories).toEqual([recent]);
    const adapter = new ApplicationWorkspaceMetadataAdapter(backing);
    const result = await adapter.loadOrMigrate(["a", "a"], "a", () => "first");
    const target = { environmentId: "a", repositoryId: "one" };
    expect(result.tabs).toEqual([{ tabId: "first", target }]);
    expect(() => adapter.save({ ...result, tabs: [...result.tabs, { tabId: "second", target }] })).toThrow("Duplicate");
    expect(adapter.load()).toEqual(result);
    await legacy.save(identity, metadata!);
    expect(JSON.parse(backing.getItem(key)!).recentRepositories).toEqual([recent]);
    await legacy.remove(identity);
    expect(backing.getItem(key)).toBeNull();
  });

  it("does not overwrite corrupted new state or discard legacy data on write failure", async () => {
    const backing = storage();
    const old = new LocalStorageWorkspaceMetadataAdapter(backing);
    await old.save({ environmentId: "a" }, { schemaVersion: 1, openRepositoryIds: ["one"], activeRepositoryId: "one", recentRepositories: [] });
    const adapter = new ApplicationWorkspaceMetadataAdapter(backing);
    backing.setItem("gitgui.applicationWorkspace.v1", "{broken");
    await expect(adapter.loadOrMigrate(["a"], "a")).rejects.toThrow();
    expect(backing.getItem("gitgui.applicationWorkspace.v1")).toBe("{broken");
    backing.removeItem("gitgui.applicationWorkspace.v1");
    vi.spyOn(backing, "setItem").mockImplementation(() => { throw new Error("quota"); });
    await expect(adapter.loadOrMigrate(["a"], "a", () => "tab")).rejects.toThrow("quota");
    expect(await old.load({ environmentId: "a" })).not.toBeNull();
  });

  it("migrates unselected environments in stable order regardless of registration order", async () => {
    const backing = storage();
    const old = new LocalStorageWorkspaceMetadataAdapter(backing);
    for (const environmentId of ["c", "a", "b"]) {
      await old.save({ environmentId }, { schemaVersion: 1, openRepositoryIds: ["same"], activeRepositoryId: "same", recentRepositories: [] });
    }
    let id = 0;
    const result = await new ApplicationWorkspaceMetadataAdapter(backing).loadOrMigrate(["c", "a", "b"], "b", () => `tab-${++id}`);
    expect(result.tabs.map((tab) => tab.target.environmentId)).toEqual(["b", "a", "c"]);
  });
});

describe("workspace removal journal", () => {
  it("refuses a distinct removal at capacity and still permits retries and acknowledgement", () => {
    const backing = storage();
    const journal = new EnvironmentWorkspaceRemovalJournal(backing);
    const pending = Array.from({ length: 10_000 }, (_, i) => `host-${i}`);
    backing.setItem("gitgui.applicationWorkspace.removals.v1", JSON.stringify(pending));
    journal.begin("host-0");
    expect(() => journal.begin("next")).toThrow("full");
    expect(journal.load()).toEqual(pending);
    journal.acknowledge("host-0");
    journal.begin("next");
    expect(journal.load()).toEqual([...pending.slice(1), "next"]);
  });

  it.each(["", " a", "a ", "a\u0000b", "a\u007f", "x".repeat(513)])("rejects invalid environment IDs across all records (%#)", (environmentId) => {
    const backing = storage();
    expect(() => workspaceMetadataKey({ environmentId })).toThrow("Invalid environmentId");
    expect(() => new EnvironmentWorkspaceRemovalJournal(backing).begin(environmentId)).toThrow("Invalid environment ID");
    expect(() => new ApplicationWorkspaceMetadataAdapter(backing).save({
      tabs: [{ tabId: "tab", target: { environmentId, repositoryId: "repo" } }], activeTabId: "tab",
    })).toThrow("Invalid application workspace tab");
    expect(backing.length).toBe(0);
  });
});
