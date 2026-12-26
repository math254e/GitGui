// Real Electron service/Effect manager through trusted IPC, with host/forward
// boundaries replaced. Carries the prior quit/update/prompt failure matrix.
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type { DesktopSshEnvironment } from "./ssh/DesktopSshEnvironment.js";
import type { SshEnvironmentManagerOptions } from "@gitgui/ssh";
import type { EnvironmentDescriptor, SshHostResponse } from "@gitgui/contracts";
import type { DesktopBridge } from "@gitgui/contracts/desktop";

const environmentId = "11111111-1111-4111-8111-111111111111";
const instanceId = "22222222-2222-4222-8222-222222222222";
const descriptor: EnvironmentDescriptor = { schemaVersion: 1, environmentId, label: "fixture", serverVersion: "0.1.0", protocolVersion: 2,
  platform: "linux", architecture: "x86_64", capabilities: [], auth: { required: true, bootstrapMethods: ["pairing"], sessionMethods: ["bearer"] }, endpoints: [] };
const fixture = vi.hoisted(() => ({
  hooks: undefined as unknown as { stopForInstall(): Promise<void>; recoverFromInstall(): Promise<void> },
  installActive: false, directory: "", service: undefined as DesktopSshEnvironment | undefined,
  shutdownForUpdate: vi.fn(async () => {}), recoverAfterUpdate: vi.fn(async () => {}), shutdown: vi.fn(async () => {}),
  closeSsh: vi.fn(async () => {}), reopenSsh: vi.fn(async () => {}), disposeUpdates: vi.fn(), quit: vi.fn(),
  primaryInstance: true, ready: vi.fn(async () => {}), loadWindow: vi.fn(async () => {}), showErrorBox: vi.fn(),
  handlers: new Map<string, (...args: any[]) => any>(), windows: [] as any[], showMessageBox: vi.fn(),
  bridge: undefined as unknown as DesktopBridge,
  dependencies: undefined as SshEnvironmentManagerOptions["dependencies"], pendingReadiness: false,
  manualStop: false, stopGate: undefined as unknown as Deferred.Deferred<void>,
  authKind: undefined as "password" | "trust" | undefined,
  authFailure: undefined as unknown as (kind: "password" | "trust") => any,
  launches: 0, tunnels: 0, live: new Set<number>(), stops: [] as number[], hostCalls: [] as string[],
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  const ipcMain = Object.assign(new EventEmitter(), { handle: (channel: string, handler: (...args: any[]) => any) => fixture.handlers.set(channel, handler) });
  const ipcRenderer = Object.assign(new EventEmitter(), {
    send: (channel: string, ...args: unknown[]) => ipcMain.emit(channel, event(), ...args),
  });
  class Window extends EventEmitter {
    constructor(..._args: unknown[]) { super(); fixture.windows.push(this); }
    destroyed = false;
    static getAllWindows() { return []; }
    webContents = Object.assign(new EventEmitter(), {
      id: fixture.windows.length + 1, mainFrame: { url: "gitgui://app/" },
      send: vi.fn((channel: string, ...args: unknown[]) => ipcRenderer.emit(channel, {}, ...args)),
      setWindowOpenHandler: vi.fn(), isLoadingMainFrame: vi.fn(() => false),
    });
    loadURL = fixture.loadWindow;
    show() {} focus() {}
    isMinimized() { return false; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit("closed"); }
  }
  return {
    app: Object.assign(new EventEmitter(), { requestSingleInstanceLock: () => fixture.primaryInstance, quit: fixture.quit,
      whenReady: fixture.ready, getPath: () => fixture.directory, getVersion: () => "1.1.0", isPackaged: false }),
    autoUpdater: new EventEmitter(), BrowserWindow: Window, dialog: { showMessageBox: fixture.showMessageBox, showErrorBox: fixture.showErrorBox }, net: {},
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
    ipcMain, ipcRenderer,
    contextBridge: { exposeInMainWorld: (_key: string, bridge: DesktopBridge) => { fixture.bridge = bridge; } },
  };
});
vi.mock("./ssh/DesktopSshEnvironment.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./ssh/DesktopSshEnvironment.js")>();
  // The mocked class factory survives resetModules; use errors from that same
  // production module graph so instanceof classification stays representative.
  const { SshFailure } = await import("@gitgui/ssh");
  const { SshCommandError } = await import("../../../packages/ssh/dist/errors.js");
  fixture.authFailure = kind => kind === "password" ? new SshFailure({ category: "authentication", message: "fixture rejected" }) : new SshCommandError({ category: "permission", reason: "unknown-host", message: "fixture unknown host", command: ["ssh"], exitCode: 255, stderr: "" });
  return { DesktopSshEnvironment: class extends actual.DesktopSshEnvironment {
    constructor(options: ConstructorParameters<typeof actual.DesktopSshEnvironment>[0]) { super({ ...options, dependencies: fixture.dependencies }); fixture.service = this; }
  } };
});
vi.mock("./backend-manager.js", () => ({ BackendManager: class {
  shutdownForUpdate = fixture.shutdownForUpdate; recoverAfterUpdate = fixture.recoverAfterUpdate; shutdown = fixture.shutdown;
} }));
vi.mock("./state-store.js", () => ({ DesktopStateStore: class {} }));
vi.mock("./updates/electron-updater.js", () => ({ packagedUpdateEngine: () => ({ engine: {}, hasFeed: true }), updateDisabledReason: () => "test" }));
vi.mock("./updates/desktop-updates.js", () => ({ DesktopUpdates: class {
  status = { phase: "downloaded", downloadedVersion: "1.2.0" };
  get isInstallActive() { return fixture.installActive; }
  constructor(_engine: unknown, hooks: typeof fixture.hooks) { fixture.hooks = hooks; }
  start() {} subscribe() { return () => {}; }
  dispose = fixture.disposeUpdates;
} }));

async function importMain() {
  const electron = await import("electron");
  electron.app.removeAllListeners();
  electron.autoUpdater.removeAllListeners();
  electron.ipcMain.removeAllListeners();
  electron.ipcRenderer.removeAllListeners();
  await import("./main.js");
  return electron;
}

async function loadMain() {
  const { DesktopSshEnvironment } = await import("./ssh/DesktopSshEnvironment.js");
  fixture.closeSsh = vi.spyOn(DesktopSshEnvironment.prototype, "close");
  fixture.reopenSsh = vi.spyOn(DesktopSshEnvironment.prototype, "reopen");
  const electron = await importMain();
  await vi.waitFor(() => expect(fixture.handlers.has("desktop:ssh:ensure")).toBe(true));
  return electron;
}

// Vitest does not transform .cts here. Load the CommonJS preload with only
// the mocked Electron bridge available, as in a fresh sandboxed document.
async function loadPreload() {
  const electron = await import("electron");
  const ts = await import("typescript");
  const source = await readFile(new URL("./preload.cts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: "preload.cts", compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  runInNewContext(outputText, { exports: {}, require(name: string) {
    if (name !== "electron") throw new Error("Unexpected preload dependency");
    return electron;
  } });
}
beforeEach(async () => {
  vi.resetModules(); vi.clearAllMocks();
  fixture.installActive = false; fixture.handlers.clear(); fixture.windows.length = 0;
  fixture.primaryInstance = true; fixture.ready.mockReset().mockResolvedValue(undefined);
  fixture.loadWindow.mockReset().mockResolvedValue(undefined); fixture.showErrorBox.mockReset();
  fixture.service = undefined; fixture.pendingReadiness = false; fixture.manualStop = false; fixture.authKind = undefined;
  fixture.launches = 0; fixture.tunnels = 0; fixture.live.clear(); fixture.stops = []; fixture.hostCalls = [];
  fixture.stopGate = Deferred.makeUnsafe();
  fixture.shutdownForUpdate.mockReset().mockResolvedValue(undefined); fixture.recoverAfterUpdate.mockReset().mockResolvedValue(undefined);
  fixture.directory = await mkdtemp(join(tmpdir(), "gitgui-main-ssh-"));
  fixture.dependencies = {
    resolve: target => Effect.succeed({ alias: target.host, hostname: target.host, username: "alice", port: 22 }),
    trust: (target, confirm) => confirm({ alias: target.alias, hostname: target.hostname, port: 22, fingerprints: ["ssh-ed25519 SHA256:fixture"] }).pipe(Effect.asVoid),
    host: (_target, operation, request) => Effect.suspend(() => {
      fixture.hostCalls.push(operation);
      if (operation === "ensure") {
        fixture.launches++;
        if (fixture.authKind) return Effect.fail(fixture.authFailure(fixture.authKind));
      }
      const result: SshHostResponse = { version: 1, acquisitionId: request.acquisitionId, outcome: operation === "cancel" ? "stopped" : operation === "release" ? "released" : "ready",
        instanceId, environmentId, remoteDataDirectory: "/state/fixture", port: 3774, ownership: "managed", expiresAtUnixMs: Date.now() + 300_000, pairing: null, message: null };
      return Effect.succeed(result);
    }),
    tunnel: () => Effect.gen(function* () {
      const id = yield* Effect.acquireRelease(Effect.sync(() => { const id = ++fixture.tunnels; fixture.live.add(id); return id; }), id => Effect.gen(function* () {
        fixture.stops.push(id); fixture.live.delete(id); if (fixture.manualStop) yield* Deferred.await(fixture.stopGate);
      }));
      if (fixture.pendingReadiness) yield* Effect.never;
      return { localPort: 40000 + id, descriptor, probe: Effect.succeed(descriptor) };
    }),
  };
});
afterEach(async () => {
  const electron = await import("electron");
  electron.app.emit("will-quit");
  Deferred.doneUnsafe(fixture.stopGate, Effect.void);
  await fixture.service?.dispose();
  await rm(fixture.directory, { recursive: true, force: true });
});
function event() { const sender = fixture.windows[0].webContents; return { sender, senderFrame: sender.mainFrame }; }
function ensureSsh(host = "fixture-host") {
  return fixture.handlers.get("desktop:ssh:ensure")!(event(), { kind: "ssh", host }, { operationId: randomUUID() });
}

describe("Electron startup failures", () => {
  it("cancels readiness as soon as the launcher requests quit, before native before-quit fires", async () => {
    const readiness = Promise.withResolvers<void>(); fixture.ready.mockReturnValueOnce(readiness.promise);
    const previousSend = Object.getOwnPropertyDescriptor(process, "send");
    Object.defineProperty(process, "send", { configurable: true, value: vi.fn() });
    vi.stubEnv("GITGUI_DESKTOP_DEV_LAUNCHER", "1");
    const previousMessages = new Set(process.listeners("message"));
    try {
      await importMain();
      // Do not dispatch fixture data through Vitest's own worker IPC listener.
      const launcherMessages = process.listeners("message").filter(listener => !previousMessages.has(listener));
      expect(launcherMessages).toHaveLength(1);
      launcherMessages[0]("gitgui:dev:quit");
      expect(fixture.quit).toHaveBeenCalledOnce();
      readiness.resolve(); await readiness.promise;
      expect(fixture.service).toBeUndefined(); expect(fixture.windows).toEqual([]);
    } finally {
      if (previousSend) Object.defineProperty(process, "send", previousSend);
      else delete process.send;
      vi.unstubAllEnvs();
    }
  });

  it("does not initialize services after quit while readiness was pending", async () => {
    const readiness = Promise.withResolvers<void>(); fixture.ready.mockReturnValueOnce(readiness.promise);
    const electron = await importMain();
    electron.app.emit("before-quit", { preventDefault: vi.fn() });
    await vi.waitFor(() => expect(fixture.quit).toHaveBeenCalledOnce());
    readiness.resolve(); await readiness.promise;
    expect(fixture.service).toBeUndefined(); expect(fixture.windows).toEqual([]); expect(fixture.handlers.size).toBe(0);
  });

  it("quits a secondary instance before readiness, IPC, services or windows initialize", async () => {
    fixture.primaryInstance = false;
    const electron = await importMain();
    expect(fixture.quit).toHaveBeenCalledOnce();
    expect(fixture.ready).not.toHaveBeenCalled();
    expect(fixture.windows).toEqual([]); expect(fixture.handlers.size).toBe(0);
    expect(fixture.service).toBeUndefined();
    expect(electron.app.listenerCount("before-quit")).toBe(0);
  });

  it("handles a rejected window load and uses normal owned-resource shutdown", async () => {
    fixture.loadWindow.mockRejectedValueOnce(new Error("ERR_FAILED loading development frontend"));
    const electron = await loadMain();
    await vi.waitFor(() => expect(fixture.showErrorBox).toHaveBeenCalledOnce());
    expect(fixture.showErrorBox).toHaveBeenCalledWith("GitGui failed to start", expect.stringContaining("http://127.0.0.1:1420"));
    expect(fixture.quit).toHaveBeenCalledOnce();
    electron.app.emit("before-quit", { preventDefault: vi.fn() });
    await vi.waitFor(() => expect(fixture.shutdown).toHaveBeenCalledOnce());
    expect(fixture.closeSsh).toHaveBeenCalledOnce();
  });

  it("still quits if presenting the startup failure dialog throws", async () => {
    fixture.ready.mockRejectedValueOnce(new Error("Electron readiness failed"));
    fixture.showErrorBox.mockImplementationOnce(() => { throw new Error("dialog unavailable"); });
    await importMain();
    await vi.waitFor(() => expect(fixture.quit).toHaveBeenCalledOnce());
    expect(fixture.windows).toEqual([]); expect(fixture.handlers.size).toBe(0);
  });

  it("handles a rejected window load after application activation", async () => {
    const electron = await loadMain();
    await vi.waitFor(() => expect(electron.app.listenerCount("activate")).toBe(1));
    fixture.loadWindow.mockRejectedValueOnce(new Error("activation load failed"));
    electron.app.emit("activate");
    await vi.waitFor(() => expect(fixture.showErrorBox).toHaveBeenCalledOnce());
    expect(fixture.quit).toHaveBeenCalledOnce();
  });
});

describe("desktop deep links", () => {
  it("waits for the new document's workspace and delivers links received during and after reload in order", async () => {
    const { app, ipcMain, ipcRenderer } = await loadMain();
    await loadPreload();
    const previous = vi.fn();
    fixture.bridge.onDeepLink(previous);
    const contents = event().sender;
    contents.emit("did-finish-load");
    app.emit("second-instance", {}, ["gitgui", "gitgui://repo/before"]);
    expect(previous).toHaveBeenCalledExactlyOnceWith("gitgui://repo/before");

    contents.isLoadingMainFrame.mockReturnValue(true);
    app.emit("second-instance", {}, ["gitgui", "gitgui://repo/during"]);
    expect(previous).toHaveBeenCalledOnce();
    ipcRenderer.removeAllListeners(); // Reload discards the old preload without an explicit unsubscribe.
    contents.emit("did-navigate");
    await loadPreload();
    contents.isLoadingMainFrame.mockReturnValue(false);
    contents.emit("did-finish-load");
    contents.emit("did-stop-loading");
    app.emit("open-url", { preventDefault: vi.fn() }, "gitgui://settings");
    app.emit("second-instance", {}, ["gitgui", "gitgui://app/"]);
    ipcMain.emit("desktop:deep-link:subscription", { ...event(), senderFrame: {} }, true);

    const current = vi.fn();
    const off = fixture.bridge.onDeepLink(current);
    contents.emit("did-stop-loading");
    expect(current.mock.calls).toEqual([["gitgui://repo/during"], ["gitgui://settings"]]);
    off();
    app.emit("second-instance", {}, ["gitgui", "gitgui://repo/later"]);
    expect(current).toHaveBeenCalledTimes(2);
    const next = vi.fn();
    fixture.bridge.onDeepLink(next);
    expect(next).toHaveBeenCalledExactlyOnceWith("gitgui://repo/later");
  });

  it("flushes once after loading when the new document subscribes early", async () => {
    const { app } = await loadMain();
    await loadPreload();
    const contents = event().sender;
    contents.isLoadingMainFrame.mockReturnValue(true);
    contents.emit("did-navigate");
    app.emit("second-instance", {}, ["gitgui", "gitgui://repo/early"]);
    const listener = vi.fn();
    const off = fixture.bridge.onDeepLink(vi.fn());
    fixture.bridge.onDeepLink(listener);
    off();
    expect(listener).not.toHaveBeenCalled();
    contents.isLoadingMainFrame.mockReturnValue(false);
    contents.emit("did-stop-loading");
    contents.emit("did-stop-loading");
    expect(listener).toHaveBeenCalledExactlyOnceWith("gitgui://repo/early");
  });

  it("bounds the backlog while a crashed renderer has no subscriber", async () => {
    const { app, ipcRenderer } = await loadMain();
    await loadPreload();
    fixture.bridge.onDeepLink(vi.fn());
    event().sender.emit("render-process-gone");
    ipcRenderer.removeAllListeners();
    const links = Array.from({ length: 33 }, (_, index) => `gitgui://repo/${index}`);
    for (const link of links) app.emit("second-instance", {}, ["gitgui", link]);
    await loadPreload();
    const received: string[] = [];
    fixture.bridge.onDeepLink(url => received.push(url));
    expect(received).toEqual(links.slice(1));
  });
});

describe("Electron quit and updater handoff", () => {
  it("blocks quit during preparation and permits updater quit after exact backend/SSH stop", async () => {
    const electron = await loadMain(); fixture.installActive = true;
    const preparingQuit = { preventDefault: vi.fn() }; electron.app.emit("before-quit", preparingQuit);
    expect(preparingQuit.preventDefault).toHaveBeenCalledOnce(); expect(fixture.shutdown).not.toHaveBeenCalled();
    await fixture.hooks.stopForInstall();
    expect(fixture.shutdownForUpdate).toHaveBeenCalledOnce(); expect(fixture.closeSsh).toHaveBeenCalledOnce();
    electron.autoUpdater.emit("before-quit-for-update");
    const updateQuit = { preventDefault: vi.fn() }; electron.app.emit("before-quit", updateQuit);
    expect(updateQuit.preventDefault).not.toHaveBeenCalled(); electron.app.emit("will-quit"); expect(fixture.disposeUpdates).toHaveBeenCalledOnce();
  });
  it("suppresses an updater's already-scheduled quit after recovery", async () => {
    const electron = await loadMain(); fixture.installActive = true;
    await fixture.hooks.stopForInstall(); await fixture.hooks.recoverFromInstall(); fixture.installActive = false;
    expect(fixture.recoverAfterUpdate).toHaveBeenCalledOnce(); electron.autoUpdater.emit("before-quit-for-update");
    const staleQuit = { preventDefault: vi.fn() }; electron.app.emit("before-quit", staleQuit);
    expect(staleQuit.preventDefault).toHaveBeenCalledOnce(); expect(fixture.shutdown).not.toHaveBeenCalled(); expect(fixture.quit).not.toHaveBeenCalled();
  });
  it("prevents every ordinary quit until the backend settles, then permits the final quit", async () => {
    const { app } = await loadMain();
    const stopped = Promise.withResolvers<void>();
    fixture.shutdown.mockReturnValueOnce(stopped.promise);
    const finalQuit = { preventDefault: vi.fn() };
    fixture.quit.mockImplementationOnce(() => app.emit("before-quit", finalQuit));
    const first = { preventDefault: vi.fn() };
    app.emit("before-quit", first);
    expect(first.preventDefault).toHaveBeenCalledOnce();
    app.emit("window-all-closed");
    app.emit("activate");
    const repeated = { preventDefault: vi.fn() };
    app.emit("before-quit", repeated);
    expect(repeated.preventDefault).toHaveBeenCalledOnce();
    expect(fixture.quit).not.toHaveBeenCalled();
    expect(fixture.windows).toHaveLength(1);
    expect(fixture.disposeUpdates).toHaveBeenCalledOnce();
    stopped.resolve();
    await vi.waitFor(() => expect(fixture.quit).toHaveBeenCalledOnce());
    expect(finalQuit.preventDefault).not.toHaveBeenCalled();
    expect(fixture.shutdown).toHaveBeenCalledOnce(); expect(fixture.closeSsh).toHaveBeenCalledOnce();
  });
  it("closes SSH admission before backend preparation and drains late setup before updater quit", async () => {
    fixture.manualStop = true; fixture.pendingReadiness = true;
    const backendStopped = Promise.withResolvers<void>(); fixture.shutdownForUpdate.mockReturnValueOnce(backendStopped.promise);
    const electron = await loadMain(); fixture.installActive = true;
    const setup = ensureSsh(); await vi.waitFor(() => expect(fixture.tunnels).toBe(1));
    let prepared = false; const stopping = fixture.hooks.stopForInstall().then(() => { prepared = true; });
    expect(await ensureSsh("reconnecting-host")).toMatchObject({ ok: false, error: { category: "cancelled" } });
    backendStopped.resolve(); await vi.waitFor(() => expect(fixture.stops).toEqual([1])); expect(prepared).toBe(false);
    const prematureQuit = { preventDefault: vi.fn() }; electron.app.emit("before-quit", prematureQuit); expect(prematureQuit.preventDefault).toHaveBeenCalledOnce();
    Deferred.doneUnsafe(fixture.stopGate, Effect.void); expect(await setup).toMatchObject({ ok: false, error: { category: "cancelled" } }); await stopping;
    expect(fixture.hostCalls).toEqual(["ensure", "cancel"]);
    const readyQuit = { preventDefault: vi.fn() }; electron.app.emit("before-quit", readyQuit); expect(readyQuit.preventDefault).not.toHaveBeenCalled();
  });
  it("keeps reconnect blocked through recovery and restores SSH only after the backend", async () => {
    const electron = await loadMain(); expect((await ensureSsh()).ok).toBe(true); fixture.installActive = true; await fixture.hooks.stopForInstall();
    const recovered = Promise.withResolvers<void>(); fixture.recoverAfterUpdate.mockReturnValueOnce(recovered.promise); const recovery = fixture.hooks.recoverFromInstall();
    expect(await ensureSsh()).toMatchObject({ ok: false, error: { category: "cancelled" } }); expect(fixture.launches).toBe(1);
    recovered.resolve(); await recovery; fixture.installActive = false;
    expect((await ensureSsh()).value.descriptor.environmentId).toBe(environmentId); expect(fixture.launches).toBe(2); expect(fixture.stops).toEqual([1]);
    expect(fixture.reopenSsh).toHaveBeenCalledOnce(); electron.autoUpdater.emit("before-quit-for-update"); electron.app.emit("before-quit", { preventDefault: vi.fn() });
    expect(fixture.live.has(2)).toBe(true); electron.app.emit("before-quit", { preventDefault: vi.fn() });
    await vi.waitFor(() => expect(fixture.quit).toHaveBeenCalledOnce()); expect(fixture.live.size).toBe(0);
  });
  it("drains SSH after refused backend preparation and reopens after recovery", async () => {
    fixture.pendingReadiness = true; fixture.shutdownForUpdate.mockRejectedValueOnce(new Error("busy backend")); await loadMain();
    const setup = ensureSsh(); await vi.waitFor(() => expect(fixture.tunnels).toBe(1));
    await expect(fixture.hooks.stopForInstall()).rejects.toThrow("busy backend");
    expect(await setup).toMatchObject({ ok: false, error: { category: "cancelled" } }); expect(fixture.live.size).toBe(0); expect(fixture.hostCalls).toEqual(["ensure", "cancel"]);
    await fixture.hooks.recoverFromInstall(); fixture.pendingReadiness = false; expect((await ensureSsh()).ok).toBe(true);
    await fixture.handlers.get("desktop:ssh:disconnect")!(event(), { kind: "ssh", host: "fixture-host", remoteDataDirectory: "/state/fixture" }); expect(fixture.live.size).toBe(0);
  });
  it("keeps admission closed if backend recovery fails", async () => {
    const electron = await loadMain(); await ensureSsh(); fixture.installActive = true; await fixture.hooks.stopForInstall();
    fixture.recoverAfterUpdate.mockRejectedValueOnce(new Error("recovery failed")); await expect(fixture.hooks.recoverFromInstall()).rejects.toThrow("recovery failed");
    expect(await ensureSsh()).toMatchObject({ ok: false, error: { category: "cancelled" } }); expect(fixture.launches).toBe(1); expect(fixture.reopenSsh).not.toHaveBeenCalled();
    fixture.installActive = false; electron.app.emit("before-quit", { preventDefault: vi.fn() }); await vi.waitFor(() => expect(fixture.quit).toHaveBeenCalledOnce()); expect(fixture.stops).toEqual([1]);
  });
  it("drains pending setup and blocks reconnect during ordinary shutdown", async () => {
    fixture.manualStop = true; fixture.pendingReadiness = true; const electron = await loadMain();
    const setup = ensureSsh(); await vi.waitFor(() => expect(fixture.tunnels).toBe(1)); electron.app.emit("before-quit", { preventDefault: vi.fn() });
    expect(await ensureSsh()).toMatchObject({ ok: false, error: { category: "cancelled" } }); await vi.waitFor(() => expect(fixture.stops).toEqual([1])); expect(fixture.quit).not.toHaveBeenCalled();
    const repeated = { preventDefault: vi.fn() }; electron.app.emit("before-quit", repeated);
    expect(repeated.preventDefault).toHaveBeenCalledOnce();
    expect(fixture.closeSsh).toHaveBeenCalledOnce(); expect(fixture.shutdown).toHaveBeenCalledOnce();
    Deferred.doneUnsafe(fixture.stopGate, Effect.void); expect(await setup).toMatchObject({ ok: false, error: { category: "cancelled" } }); await vi.waitFor(() => expect(fixture.quit).toHaveBeenCalledOnce()); expect(fixture.launches).toBe(1);
  });
  it.each(["password", "trust"] as const)("cancels an unanswered %s prompt on ordinary quit", async kind => {
    fixture.authKind = kind; fixture.showMessageBox.mockImplementation((_window, options) => new Promise(resolve => { options.signal.addEventListener("abort", () => resolve({ response: 0 }), { once: true }); }));
    const electron = await loadMain(); const setup = ensureSsh();
    if (kind === "password") await vi.waitFor(() => expect(fixture.windows).toHaveLength(2)); else await vi.waitFor(() => expect(fixture.showMessageBox).toHaveBeenCalledOnce());
    electron.app.emit("before-quit", { preventDefault: vi.fn() }); expect(await setup).toMatchObject({ ok: false, error: { category: "cancelled" } });
    await vi.waitFor(() => expect(fixture.quit).toHaveBeenCalledOnce());
    if (kind === "password") { expect(fixture.windows[1].destroyed).toBe(true); expect(electron.ipcMain.listenerCount("desktop:secret-prompt:response")).toBe(0); }
    else expect(fixture.showMessageBox.mock.calls[0][1].signal.aborted).toBe(true);
    expect(fixture.launches).toBe(1);
  });
  it("rejects foreign sender, subframe and origin IPC before touching SSH", async () => {
    await loadMain(); const handler = fixture.handlers.get("desktop:ssh:ensure")!; const valid = event();
    for (const rejected of [{ ...valid, sender: {} }, { ...valid, senderFrame: { url: "gitgui://app/" } }]) expect(() => handler(rejected, { kind: "ssh", host: "fixture" }, { operationId: randomUUID() })).toThrow("untrusted renderer");
    valid.senderFrame.url = "https://untrusted.example/"; expect(() => handler(valid, { kind: "ssh", host: "fixture" }, { operationId: randomUUID() })).toThrow("untrusted renderer"); expect(fixture.hostCalls).toEqual([]);
  });
});
