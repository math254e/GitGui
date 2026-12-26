import { mkdtemp, mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

// Exercise the real filesystem store; only the Electron encryption primitive
// is substituted so these tests run without launching the desktop shell.
vi.mock("electron", () => ({ safeStorage: {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString(),
} }));
import { DesktopStateStore } from "./state-store.js";

const registration = (id: string) => ({ environmentId: id, displayName: id, record: "{}", capabilities: [], protocolVersion: 2 });
const credential = { kind: "bearer" as const, token: "test-fixture-session" };

async function statePaths() {
  const directory = await mkdtemp(join(tmpdir(), "gitgui-state-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "state.json");
  return { directory, path, temporary: `${path}.tmp-${process.pid}` };
}

describe("desktop state persistence", () => {
  it.each(["__proto__", "constructor", "toString"])("stores and removes an opaque credential key %s through both save paths", async (id) => {
    const { path } = await statePaths();
    const store = new DesktopStateStore(path);
    expect(await store.getCredential(id)).toBeUndefined();
    await store.saveRegistration(registration(id), credential);
    expect(await new DesktopStateStore(path).getCredential(id)).toEqual(credential);
    await store.removeCredential(id);
    expect(await store.getCredential(id)).toBeUndefined();

    const renewed = { ...credential, token: "renewed-session" };
    await store.setCredential(id, renewed);
    const reopened = new DesktopStateStore(path);
    expect(await reopened.getCredential(id)).toEqual(renewed);
    expect(await reopened.listRegistrations()).toEqual([registration(id)]);
    await reopened.removeRegistration(id);
    expect(await new DesktopStateStore(path).getCredential(id)).toBeUndefined();
  });

  it("initializes a missing store and preserves compatible state without environment names", async () => {
    const { path } = await statePaths();
    const store = new DesktopStateStore(path);
    expect(await store.listRegistrations()).toEqual([]);
    // A file appearing after the first absent read is not replaced with an
    // already-cached empty state.
    await writeFile(path, JSON.stringify({ schemaVersion: 1, registrations: [registration("remote")], credentials: {} }));
    await store.setEnvironmentName("remote", "Home");
    expect(await store.listRegistrations()).toEqual([registration("remote")]);
    expect(await new DesktopStateStore(path).getEnvironmentNames()).toEqual({ remote: "Home" });
  });

  it.each([
    ["malformed JSON", "{ malformed"],
    ["unsupported schema", JSON.stringify({ schemaVersion: 2, registrations: [], credentials: {} })],
    ["invalid registration", JSON.stringify({ schemaVersion: 1, registrations: [registration("valid"), {}], credentials: {} })],
    ["invalid registration capabilities", JSON.stringify({ schemaVersion: 1, registrations: [{ ...registration("valid"), capabilities: ["valid", 123] }], credentials: {} })],
    ["invalid registration display name", JSON.stringify({ schemaVersion: 1, registrations: [{ ...registration("valid"), displayName: {} }], credentials: {} })],
    ["invalid credential", JSON.stringify({ schemaVersion: 1, registrations: [], credentials: { valid: "encrypted", bad: 12 } })],
    ["empty credential", JSON.stringify({ schemaVersion: 1, registrations: [], credentials: { bad: "" } })],
    ["invalid environment name", JSON.stringify({ schemaVersion: 1, registrations: [], credentials: {}, environmentNames: { valid: "Name", bad: null } })],
    ["invalid environment names container", JSON.stringify({ schemaVersion: 1, registrations: [], credentials: {}, environmentNames: [] })],
  ])("preserves %s and recovers when the file is repaired", async (_case, original) => {
    const { directory, path } = await statePaths();
    await writeFile(path, original);
    const store = new DesktopStateStore(path);
    await expect(store.listRegistrations()).rejects.toThrow("Invalid desktop connection state");
    await expect(store.setEnvironmentName("remote", "Home")).rejects.toThrow("Invalid desktop connection state");
    expect(await readFile(path, "utf8")).toBe(original);
    const valid = new DesktopStateStore(join(directory, "valid.json"));
    await valid.saveRegistration(registration("remote"), credential);
    await writeFile(path, await readFile(join(directory, "valid.json")));
    expect(await store.getCredential("remote")).toEqual(credential);
    await store.setEnvironmentName("remote", "Home");
    expect(await store.listRegistrations()).toEqual([registration("remote")]);
    expect(await store.getCredential("remote")).toEqual(credential);
  });

  it("rejects read errors and retries when the store becomes readable", async () => {
    const { path } = await statePaths();
    await mkdir(path); // Reading a directory produces an error without relying on process permissions.
    const store = new DesktopStateStore(path);
    await expect(store.listRegistrations()).rejects.toThrow("Could not read desktop connection state");
    await expect(store.saveRegistration(registration("remote"))).rejects.toThrow("Could not read desktop connection state");
    await rmdir(path);
    await writeFile(path, JSON.stringify({ schemaVersion: 1, registrations: [registration("saved")], credentials: {} }));
    await store.saveRegistration(registration("remote"));
    expect((await store.listRegistrations()).map((entry) => entry.environmentId)).toEqual(["saved", "remote"]);
  });

  it("persists primary and remote names independently of registrations, credentials and failed writes", async () => {
    const { path, temporary } = await statePaths();
    const store = new DesktopStateStore(path);
    await store.saveRegistration(registration("remote"), credential);
    const before = await store.listRegistrations();
    await store.setEnvironmentName("primary", "  My workstation  ");
    await store.setEnvironmentName("remote", "Build server");
    await store.setEnvironmentName("__proto__", "Historical ID");
    const names = { primary: "My workstation", remote: "Build server", ...JSON.parse('{"__proto__":"Historical ID"}') };
    expect(await new DesktopStateStore(path).getEnvironmentNames()).toEqual(names);
    expect(await store.listRegistrations()).toEqual(before);
    expect(await store.getCredential("remote")).toEqual(credential);
    await mkdir(temporary);
    await expect(store.setEnvironmentName("remote", "Unsaved name")).rejects.toThrow();
    expect(await store.getEnvironmentNames()).toEqual(names);
    await rmdir(temporary);
    await expect(store.setEnvironmentName("remote", "bad\nname")).rejects.toThrow();
    await store.setEnvironmentName("remote", null);
    expect(await store.getEnvironmentNames()).not.toHaveProperty("remote");
    expect(await store.getCredential("remote")).toEqual(credential);
  });
  it("commits a registration with its credential, preserving both on failed replacement", async () => {
    const { path, temporary } = await statePaths();
    const store = new DesktopStateStore(path);
    await store.saveRegistration(registration("remote"), credential);
    await store.saveRegistration(registration("independent"), { ...credential, token: "independent-session" });
    await mkdir(temporary);
    await expect(store.saveRegistration({ ...registration("remote"), displayName: "replacement" },
      { ...credential, token: "replacement-session" })).rejects.toThrow();
    expect((await store.listRegistrations()).find((entry) => entry.environmentId === "remote")?.displayName).toBe("remote");
    expect(await store.getCredential("remote")).toEqual(credential);
    const reloaded = new DesktopStateStore(path);
    expect(await reloaded.getCredential("remote")).toEqual(credential);
    expect((await reloaded.listRegistrations()).map((entry) => entry.environmentId)).toEqual(["remote", "independent"]);
    await rmdir(temporary);
    await store.saveRegistration({ ...registration("remote"), displayName: "replacement" },
      { ...credential, token: "replacement-session" });
    expect(await new DesktopStateStore(path).getCredential("remote")).toEqual({ ...credential, token: "replacement-session" });
    expect(await store.getCredential("independent")).toEqual({ ...credential, token: "independent-session" });
  });

  it.each(["write", "rename"])("retains cached registrations and credentials after a failed %s, including the next commit", async (failure) => {
    const { directory, path, temporary } = await statePaths();
    const backup = join(directory, "previous-state.json");
    const store = new DesktopStateStore(path);
    await store.saveRegistration(registration("remote"));
    await store.setCredential("remote", credential);
    const original = await readFile(path, "utf8");
    if (failure === "write") await mkdir(temporary);
    else { await rename(path, backup); await mkdir(path); }

    await expect(store.removeRegistration("remote")).rejects.toThrow();
    expect(await store.listRegistrations()).toEqual([registration("remote")]);
    expect(await store.getCredential("remote")).toEqual(credential);
    expect(await readFile(failure === "write" ? path : backup, "utf8")).toBe(original);

    if (failure === "write") await rmdir(temporary);
    else { await rmdir(path); await rename(backup, path); }
    await store.saveRegistration(registration("another"));
    const reopened = new DesktopStateStore(path);
    expect((await reopened.listRegistrations()).map((entry) => entry.environmentId)).toEqual(["remote", "another"]);
    expect(await reopened.getCredential("remote")).toEqual(credential);
    await store.removeRegistration("remote");
    expect(await store.getCredential("remote")).toBeUndefined();
    expect((await store.listRegistrations()).map((entry) => entry.environmentId)).toEqual(["another"]);
  });
});
