import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStorage, desktopCatalog, json, sshDesktop as createSshDesktop, testDescriptor } from "./connection.test-support";
import type { DesktopBridge } from "@gitgui/contracts/desktop";
import { EnvironmentId } from "@gitgui/contracts/environment";
import { BearerConnectionCredential, BearerConnectionProfile, BearerConnectionRegistration, SshConnectionProfile, SshConnectionRegistration } from "@gitgui/client-runtime/connection/catalog";
import { BearerConnectionTarget, SshConnectionTarget } from "@gitgui/client-runtime/connection/model";
import { makeRegistrationStore } from "@gitgui/client-runtime/platform/catalog";
import { EnvironmentRegistry } from "@gitgui/client-runtime/connection/registry";
import { PrimaryEnvironmentAuth, SshEnvironmentGateway } from "@gitgui/client-runtime/platform/capabilities";
import { PlatformConnectionSource } from "@gitgui/client-runtime/platform/source";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Stream from "effect/Stream";
import { layerRemoteHttpClient } from "@gitgui/client-runtime/rpc/http";
import { resolveRemoteWebSocketConnectionUrl } from "@gitgui/client-runtime/authorization/remote";
import { LocalStorageWorkspaceMetadataAdapter, createEmptyWorkspaceMetadata } from "../client-runtime/metadata";
import { BrowserPrimaryHintOwner, authorizeConnectionCredential, createCatalogBackend, webConnectionLayer, writeSelectedEnvironmentId, readSelectedEnvironmentId, readEnvironmentNames, writeEnvironmentName, type WebConnectionOptions } from "./platform";

const environmentId = EnvironmentId.make("environment-1");
const descriptor = testDescriptor(environmentId, "Test");
const openDescriptor = { ...descriptor, auth: { bootstrapMethods: [], sessionMethods: ["development-anonymous"], required: false } };
const sshDesktop = (overrides?: Partial<DesktopBridge>) => createSshDesktop(descriptor, overrides);
const readPrimaryBearer = Effect.flatMap(PrimaryEnvironmentAuth, (auth) => auth.bearerToken);
const session = { environmentId, sessionId: "session", scopes: ["repository:read"], expiresAtUnixMs: Date.now() + 3600_000 };
const browserUrl = "http://localhost:1420/?server=http://127.0.0.1:3774";
let options: WebConnectionOptions;
let exchanges: number;
let validations: string[];
beforeEach(() => {
  exchanges = 0; validations = [];
  const window = Object.assign(new EventTarget(), { location: { href: `${browserUrl}#bootstrap=test-bootstrap` } });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("history", { state: null, replaceState: (_state: unknown, _unused: string, url: URL) => { window.location.href = url.toString(); } });
  options = { desktop: null, storage: new MemoryStorage(), fetchFn: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
    if (path === "/.well-known/gitgui/environment") return json(descriptor);
    if (path === "/oauth/token") { exchanges++; return json({ access_token: "test-session", token_type: "Bearer", issued_token_type: "urn:ietf:params:oauth:token-type:access_token", expires_in: 3600, scope: "repository:read" }); }
    if (path === "/api/auth/session") {
      validations.push(new Headers(input instanceof Request ? input.headers : init?.headers).get("authorization") ?? "");
      return json(session);
    }
    throw new Error(`Unexpected request path: ${path}`);
  }) };
});
afterEach(() => vi.unstubAllGlobals());

function registration(id = environmentId) {
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({ environmentId: id, label: "Test", connectionId: `direct:${id}` }),
    profile: new BearerConnectionProfile({ environmentId: id, label: "Test", connectionId: `direct:${id}`, httpBaseUrl: "http://127.0.0.1:3774", wsBaseUrl: "ws://127.0.0.1:3774" }),
    credential: new BearerConnectionCredential({ token: `test-session-${id}` }),
  });
}

describe("web connection platform", () => {
  it("falls back to server labels when desktop name lookup never answers", async () => {
    vi.useFakeTimers();
    try {
      options = { ...options, desktop: sshDesktop({ getEnvironmentNames: () => new Promise<never>(() => {}) }) };
      const result = readEnvironmentNames(options);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await result).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses server labels when desktop names cannot be loaded and still reports failed writes", async () => {
    const getEnvironmentNames = vi.fn().mockRejectedValue(new Error("Unavailable"));
    const setEnvironmentName = vi.fn().mockRejectedValue(new Error("Read-only"));
    options = { ...options, desktop: sshDesktop({ getEnvironmentNames, setEnvironmentName }) };
    expect(await readEnvironmentNames(options)).toEqual({});
    expect(setEnvironmentName).not.toHaveBeenCalled();
    await expect(writeEnvironmentName(options, environmentId, "Project host")).rejects.toThrow("Read-only");
  });

  it.each(['{broken', '{"broken":42,"kept":"Existing"}', '[]', 'null'])("preserves invalid name data before repairing %s", async (raw) => {
    options.storage.setItem("gitgui.environmentNames.v1", raw);
    const kept = raw.includes("Existing") ? { kept: "Existing" } : {};
    expect(await readEnvironmentNames(options)).toEqual(kept);
    await writeEnvironmentName(options, environmentId, "Workstation");
    const backup = Array.from({ length: options.storage.length }, (_, i) => options.storage.key(i))
      .find((key) => key?.startsWith("gitgui.environmentNames.v1.invalid."));
    expect(backup && options.storage.getItem(backup)).toBe(raw);
    expect(await readEnvironmentNames(options)).toEqual({ ...kept, [environmentId]: "Workstation" });
  });

  it("persists explicit browser names independently of the catalog, selection and credentials", async () => {
    options.storage.setItem("gitgui.selectedEnvironment.v3", environmentId);
    await Promise.all([writeEnvironmentName(options, environmentId, "My workstation"), writeEnvironmentName(options, "other", "Build host")]);
    expect(await readEnvironmentNames({ ...options })).toEqual({ [environmentId]: "My workstation", other: "Build host" });
    await writeEnvironmentName(options, environmentId, "GitGui on purpose");
    expect((await readEnvironmentNames(options))[environmentId]).toBe("GitGui on purpose");
    await writeEnvironmentName(options, "other", null);
    expect(await readEnvironmentNames(options)).toEqual({ [environmentId]: "GitGui on purpose" });
    expect(options.storage.getItem("gitgui.selectedEnvironment.v3")).toBe(environmentId);
    expect(options.storage.getItem("gitgui.connections.v3")).toBeNull();
    expect(options.storage.getItem("gitgui.credential.v3." + environmentId)).toBeNull();
  });

  it("keeps desktop names behind the narrow native persistence bridge", async () => {
    const getEnvironmentNames = vi.fn().mockResolvedValue({ [environmentId]: "Desktop name" });
    const setEnvironmentName = vi.fn().mockResolvedValue(undefined);
    options = { ...options, desktop: sshDesktop({ getEnvironmentNames, setEnvironmentName }) };
    expect(await readEnvironmentNames(options)).toEqual({ [environmentId]: "Desktop name" });
    await writeEnvironmentName(options, environmentId, "  New name  ");
    expect(setEnvironmentName).toHaveBeenCalledWith(environmentId, "New name");
    await writeEnvironmentName(options, environmentId, null);
    expect(setEnvironmentName).toHaveBeenLastCalledWith(environmentId, null);
    expect(options.storage.getItem("gitgui.environmentNames.v1")).toBeNull();
  });

  it("pins explicit directory recovery to the saved identity before requesting credentials", async () => {
    const ensure = vi.fn(sshDesktop().ensureSshConnection);
    const pairing = vi.fn(sshDesktop().issueSshPairingCredential);
    options = { ...options, desktop: sshDesktop({ ensureSshConnection: ensure, issueSshPairingCredential: pairing }) };
    const wrong = EnvironmentId.make("another-environment");
    await expect(Effect.runPromise(Effect.flatMap(SshEnvironmentGateway, ssh => ssh.provision!({
      alias: "host", hostname: "host", remoteDataDirectory: "/existing/catalog",
    }, undefined, wrong)).pipe(Effect.provide(webConnectionLayer(options)), Effect.scoped))).rejects.toMatchObject({ reason: "configuration", detail: expect.stringContaining("another-environment") });
    expect(ensure).toHaveBeenCalledWith(expect.objectContaining({ remoteDataDirectory: "/existing/catalog" }),
      expect.objectContaining({ expectedEnvironmentId: wrong }));
    expect(pairing).not.toHaveBeenCalled();
    expect(exchanges).toBe(0);
  });

  it.each(["retained", "released", "stopped", "cleanup-pending"] as const)("retires only confirmed SSH releases after a %s disconnect", async outcome => {
    const notice = vi.fn();
    const cancel = vi.fn(sshDesktop().cancelSshConnection);
    const claim = vi.fn(sshDesktop().claimSshConnection);
    const target = { alias: "host", hostname: "host", remoteDataDirectory: "/isolated/environment" };
    options = { ...options, onSshCleanup: notice, desktop: sshDesktop({
      claimSshConnection: claim,
      cancelSshConnection: cancel,
      disconnectSshConnection: async () => [{ operationId: claim.mock.calls[0][0], outcome }],
    }) };
    await Effect.runPromise(Effect.gen(function* () {
      const ssh = yield* SshEnvironmentGateway;
      const prepared = yield* ssh.prepare({ target, connectionId: "ssh", expectedEnvironmentId: environmentId, bearerToken: "saved" });
      yield* prepared.commit!;
      yield* prepared.handoff!("ssh");
      yield* ssh.disconnect(target);
    }).pipe(Effect.provide(webConnectionLayer(options)), Effect.scoped));
    const operationId = claim.mock.calls[0][0];
    if (outcome === "retained" || outcome === "cleanup-pending") {
      expect(notice).toHaveBeenCalledExactlyOnceWith({ operationId, outcome });
    } else expect(notice).not.toHaveBeenCalled();
    if (outcome === "cleanup-pending") expect(cancel).toHaveBeenCalledExactlyOnceWith(operationId);
    else expect(cancel).not.toHaveBeenCalled();
  });

  it("bounds a lost explicit disconnect response and reports uncertainty", async () => {
    vi.useFakeTimers();
    const notice = vi.fn(); const disconnect = vi.fn(async () => await new Promise<never>(() => {}));
    options = { ...options, onSshCleanup: notice, desktop: sshDesktop({ disconnectSshConnection: disconnect }) };
    try {
      let finished = false;
      const pending = Effect.runPromise(Effect.flatMap(SshEnvironmentGateway, ssh => ssh.disconnect({
        alias: "host", hostname: "host",
      })).pipe(Effect.provide(webConnectionLayer(options)))).then(() => { finished = true; });
      await vi.waitFor(() => expect(disconnect).toHaveBeenCalledOnce());
      expect(finished).toBe(false);
      await vi.advanceTimersByTimeAsync(20_000);
      await pending;
      expect(notice).toHaveBeenCalledExactlyOnceWith({ outcome: "cleanup-pending" });
    } finally { vi.useRealTimers(); }
  });

  it("replaces the prior route handle only after a successful ownership handoff", async () => {
    const acquired: string[] = [];
    const released: string[] = [];
    const desktop = sshDesktop({ cancelSshConnection: async (id) => { released.push(id); return "released"; } });
    const ensure = desktop.ensureSshConnection;
    desktop.ensureSshConnection = async (target, request) => { acquired.push(request!.operationId); return ensure(target, request); };
    options = { ...options, desktop };
    await Effect.runPromise(Effect.gen(function* () {
      const ssh = yield* SshEnvironmentGateway;
      const connect = (handoff: boolean) => Effect.scoped(Effect.gen(function* () {
        const prepared = yield* ssh.prepare({ connectionId: "same-route", expectedEnvironmentId: environmentId,
          target: { alias: "host", hostname: "host" }, bearerToken: "saved" });
        if (handoff) { yield* prepared.commit!; yield* prepared.handoff!("same-route"); }
      }));
      yield* connect(true);
      expect(released).toEqual([]);
      yield* connect(false);
      expect(released).toEqual([acquired[1]]);
      yield* connect(true);
      expect(released).toEqual([acquired[1], acquired[0]]);
    }).pipe(Effect.provide(webConnectionLayer(options))));
  });

  it("bounds a lost cancellation response and reports cleanup uncertainty", async () => {
    vi.useFakeTimers();
    const notice = vi.fn();
    const cancel = vi.fn(async () => await new Promise<"cleanup-pending">(() => {}));
    const ensure = vi.fn(async () => await new Promise<never>(() => {}));
    options = { ...options, onSshCleanup: notice, desktop: sshDesktop({ ensureSshConnection: ensure, cancelSshConnection: cancel }) };
    const abort = new AbortController();
    try {
      const pending = Effect.runPromise(Effect.flatMap(SshEnvironmentGateway, (ssh) => ssh.prepare({
        connectionId: "ssh", expectedEnvironmentId: environmentId, target: { alias: "host", hostname: "host" },
      })).pipe(Effect.provide(webConnectionLayer(options)), Effect.scoped), { signal: abort.signal });
      const rejected = expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce());
      abort.abort();
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(20_000);
      await rejected;
      expect(notice).toHaveBeenCalledWith({ operationId: expect.any(String), outcome: "cleanup-pending" });
    } finally { vi.useRealTimers(); }
  });

  it("cancels the known desktop operation when interruption precedes any launch result", async () => {
    let operationId: string | undefined;
    const cancel = vi.fn(async () => "cleanup-pending" as const);
    options = { ...options, desktop: sshDesktop({
      ensureSshConnection: async (_target, request) => { operationId = request!.operationId; return await new Promise(() => {}); },
      cancelSshConnection: cancel,
    }) };
    const abort = new AbortController();
    const pending = Effect.runPromise(Effect.flatMap(SshEnvironmentGateway, (ssh) => ssh.prepare({
      connectionId: "ssh", expectedEnvironmentId: environmentId, target: { alias: "host", hostname: "host" },
    })).pipe(Effect.provide(webConnectionLayer(options)), Effect.scoped), { signal: abort.signal });
    const rejected = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(operationId).toBeDefined());
    abort.abort();
    await rejected;
    expect(cancel).toHaveBeenCalledExactlyOnceWith(operationId);
  });

  it("keeps independent acquisition finalizers bound to their operation IDs", async () => {
    const cancelled: string[] = [];
    const claimed: string[] = [];
    const ids: string[] = [];
    const desktop = sshDesktop({ cancelSshConnection: async (id) => { cancelled.push(id); return "released"; },
      claimSshConnection: async (id) => { claimed.push(id); } });
    const ensure = desktop.ensureSshConnection;
    desktop.ensureSshConnection = async (target, request) => { ids.push(request!.operationId); return ensure(target, request); };
    options = { ...options, desktop };
    await Effect.runPromise(Effect.gen(function* () {
      const ssh = yield* SshEnvironmentGateway;
      const a = yield* ssh.prepare({ connectionId: "a", expectedEnvironmentId: environmentId,
        target: { alias: "host-a", hostname: "host-a" }, bearerToken: "saved" });
      const b = yield* ssh.prepare({ connectionId: "b", expectedEnvironmentId: environmentId,
        target: { alias: "host-b", hostname: "host-b" }, bearerToken: "saved" });
      yield* a.cancel!;
      yield* b.commit!;
      yield* b.handoff!("b");
    }).pipe(Effect.provide(webConnectionLayer(options)), Effect.scoped));
    expect(new Set(ids).size).toBe(2);
    expect(cancelled).toEqual([ids[0], ids[1]]);
    expect(claimed).toEqual([ids[1]]);
    expect(exchanges).toBe(0);
  });

  it("rejects a forged forward without sending credentials or issuing pairing", async () => {
    const issue = vi.fn(async () => ({ kind: "pairing" as const, token: "grant" }));
    const cancel = vi.fn(async () => "released" as const);
    options = { ...options, desktop: sshDesktop({ issueSshPairingCredential: issue, cancelSshConnection: cancel,
      ensureSshConnection: async (_target, request) => ({ httpUrl: "https://outside.test", descriptor,
        ssh: { operationId: request!.operationId, remoteDataDirectory: "/fixture" } }),
    }) };
    const failure = await Effect.runPromise(Effect.flatMap(SshEnvironmentGateway, (ssh) => ssh.prepare({
      connectionId: "ssh", expectedEnvironmentId: environmentId, target: { alias: "host", hostname: "host" }, bearerToken: "saved",
    })).pipe(Effect.flip, Effect.provide(webConnectionLayer(options)), Effect.scoped));
    expect(failure.reason).toBe("configuration");
    expect(issue).not.toHaveBeenCalled();
    expect(validations).toEqual([]);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("starts the actual browser layer and retains bootstrap authentication after stripping the fragment", async () => {
    const token = await Effect.runPromise(Effect.gen(function* () {
      const source = yield* PlatformConnectionSource;
      expect(Option.isSome(yield* Stream.runHead(source.registrations))).toBe(true);
      expect(window.location.href).not.toContain("#");
      const auth = yield* PrimaryEnvironmentAuth;
      const token = yield* auth.bearerToken;
      expect(yield* auth.bearerToken).toEqual(token);
      return token;
    }).pipe(Effect.provide(webConnectionLayer(options)), Effect.scoped));
    expect(Option.getOrUndefined(token)).toBe("test-session");
    expect(exchanges).toBe(1);
  });

  it("keeps anchors and encoded fields through discovery, later navigation and restored grants", async () => {
    window.location.href = `${browserUrl}#repo&bootstrap=grant&file=a%2Bb&session_token=other`;
    const hint = new BrowserPrimaryHintOwner();
    expect(hint.read().credential).toEqual({ kind: "pairing", token: "grant" });
    const replace = vi.spyOn(history, "replaceState");
    const managed = ManagedRuntime.make(webConnectionLayer(options, undefined, hint));
    try {
      await managed.runPromise(readPrimaryBearer);
      expect(window.location.href).toBe(`${browserUrl}#repo&file=a%2Bb`);
      expect(exchanges).toBe(1);
      window.location.href = `${browserUrl}#changes`;
      await managed.runPromise(readPrimaryBearer);
      expect(window.location.href).toBe(`${browserUrl}#changes`);
      expect(replace).toHaveBeenCalledOnce();
      window.location.href = `${browserUrl}#%74oken=restored&changes`;
      await managed.runPromise(readPrimaryBearer);
      expect(window.location.href).toBe(`${browserUrl}#changes`);
      expect(replace).toHaveBeenCalledTimes(2);
      expect(exchanges).toBe(1);
    } finally { await managed.dispose(); }
  });

  it.each(["primary", "ssh"])("checks protocol compatibility before %s authorization", async (kind) => {
    const issue = vi.fn(sshDesktop().issueSshPairingCredential);
    const fetchFn = options.fetchFn;
    options = { ...options, desktop: kind === "ssh" ? sshDesktop({ issueSshPairingCredential: issue }) : null,
      fetchFn: async (input, init) => new URL(input instanceof Request ? input.url : input.toString()).pathname === "/.well-known/gitgui/environment"
        ? json({ ...descriptor, protocolVersion: descriptor.protocolVersion + 1 }) : fetchFn(input, init),
    };
    const attempt = Effect.gen(function* () {
      if (kind === "primary") return yield* readPrimaryBearer;
      return yield* (yield* SshEnvironmentGateway).prepare({
        connectionId: "ssh", expectedEnvironmentId: environmentId, target: { alias: "host", hostname: "host" },
      });
    });
    await expect(Effect.runPromise(attempt.pipe(Effect.provide(webConnectionLayer(options)), Effect.scoped)))
      .rejects.toMatchObject({ reason: "unsupported" });
    expect(issue).not.toHaveBeenCalled();
    expect(exchanges).toBe(0);
    expect(validations).toEqual([]);
  });

  it("reaches an environment that does not require authentication without a credential", async () => {
    // A development backend that was started without a bootstrap credential
    // answers with its anonymous session. The client presents no credential.
    window.location.href = browserUrl;
    const authorizations: (string | null)[] = [];
    options = { ...options, fetchFn: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
      if (path === "/.well-known/gitgui/environment") return json(openDescriptor);
      if (path === "/api/auth/websocket-ticket") {
        authorizations.push(new Headers(input instanceof Request ? input.headers : init?.headers).get("authorization"));
        return json({ ticket: "development-ticket", expiresIn: 300 });
      }
      throw new Error(`Unexpected request path: ${path}`);
    }) };
    const socketUrl = await Effect.runPromise(Effect.gen(function* () {
      const auth = yield* PrimaryEnvironmentAuth;
      const token = yield* auth.bearerToken;
      expect(Option.getOrUndefined(token)).toBe("");
      return yield* resolveRemoteWebSocketConnectionUrl({
        httpBaseUrl: "http://127.0.0.1:3774",
        wsBaseUrl: "ws://127.0.0.1:3774",
        bearerToken: Option.getOrThrow(token),
      });
    }).pipe(Effect.provide(webConnectionLayer(options)), Effect.scoped));
    expect(authorizations).toEqual([null]);
    expect(socketUrl).toContain("wsTicket=development-ticket");
  });

  it("falls back to the anonymous session when a stale credential is rejected", async () => {
    // The environment stopped requiring authentication. A credential the
    // client cached earlier must not block the anonymous session.
    const backend = createCatalogBackend(options);
    await backend.writeCredential(environmentId, new BearerConnectionCredential({ token: "stale-session", expiresAt: Date.now() + 86400_000 }));
    window.location.href = browserUrl;
    options = { ...options, fetchFn: vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
      if (path === "/.well-known/gitgui/environment") return json(openDescriptor);
      if (path === "/api/auth/session") return new Response(null, { status: 401 });
      throw new Error(`Unexpected request path: ${path}`);
    }) };
    const token = await Effect.runPromise(readPrimaryBearer.pipe(Effect.provide(webConnectionLayer(options, backend)), Effect.scoped));
    expect(Option.getOrUndefined(token)).toBe("");
  });

  it.each([401, 403, 500])("validates cached primary credentials and recovers only from HTTP %s authentication rejection", async (status) => {
    const backend = createCatalogBackend(options);
    await backend.writeCredential(environmentId, new BearerConnectionCredential({ token: "stale-session", expiresAt: Date.now() + 86400_000 }));
    const fetchFn = options.fetchFn;
    options = { ...options, fetchFn: async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
      return path === "/api/auth/session" ? new Response(null, { status }) : fetchFn(input, init);
    } };
    const result = await Effect.runPromise(Effect.gen(function* () {
      const auth = yield* PrimaryEnvironmentAuth;
      return yield* auth.bearerToken.pipe(Effect.result);
    }).pipe(Effect.provide(webConnectionLayer(options, backend)), Effect.scoped));
    if (status === 401) {
      expect(result._tag).toBe("Success");
      expect((await backend.readCredential(environmentId))?.token).toBe("test-session");
      expect(exchanges).toBe(1);
    } else {
      expect(result._tag).toBe("Failure");
      expect((await backend.readCredential(environmentId))?.token).toBe("stale-session");
      expect(exchanges).toBe(0);
    }
  });

  it("never falls back to the original bootstrap grant after explicit re-pair", async () => {
    const backend = createCatalogBackend(options);
    const hint = new BrowserPrimaryHintOwner();
    const fetchFn = options.fetchFn;
    options = { ...options, fetchFn: async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
      return path === "/api/auth/session" ? new Response(null, { status: 401 }) : fetchFn(input, init);
    } };
    const managed = ManagedRuntime.make(webConnectionLayer(options, backend, hint));
    try {
      expect(Option.getOrUndefined(await managed.runPromise(readPrimaryBearer))).toBe("test-session");
      expect(exchanges).toBe(1);
      hint.retireGrant();
      await backend.writeCredential(environmentId, new BearerConnectionCredential({ token: "narrow-session" }));
      await expect(managed.runPromise(readPrimaryBearer)).rejects.toMatchObject({ reason: "authentication" });
      expect(exchanges).toBe(1);
      expect((await backend.readCredential(environmentId))?.token).toBe("narrow-session");
    } finally { await managed.dispose(); }
  });

  it("does not expand a rejected explicit replacement into an anonymous session", async () => {
    const backend = createCatalogBackend(options);
    const hint = new BrowserPrimaryHintOwner();
    options = { ...options, fetchFn: async (input) => {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
      if (path === "/.well-known/gitgui/environment") return json(openDescriptor);
      if (path === "/api/auth/session") return new Response(null, { status: 401 });
      throw new Error(`Unexpected request path: ${path}`);
    } };
    const managed = ManagedRuntime.make(webConnectionLayer(options, backend, hint));
    try {
      await Effect.runPromise(hint.replaceCredential(Effect.promise(() =>
        backend.writeCredential(environmentId, new BearerConnectionCredential({ token: "narrow-session" })),
      )));
      await expect(managed.runPromise(readPrimaryBearer)).rejects.toMatchObject({ reason: "authentication" });
      expect((await backend.readCredential(environmentId))?.token).toBe("narrow-session");
    } finally { await managed.dispose(); }
  });

  it("does not let an in-flight old bootstrap exchange overwrite a replacement session", async () => {
    const backend = createCatalogBackend(options);
    const hint = new BrowserPrimaryHintOwner();
    let release!: (response: Response) => void;
    let started!: () => void;
    const pendingExchange = new Promise<void>((resolve) => { started = resolve; });
    const fetchFn = options.fetchFn;
    options = { ...options, fetchFn: async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
      if (path !== "/oauth/token") return fetchFn(input, init);
      started();
      return await new Promise<Response>((resolve) => { release = resolve; });
    } };
    const managed = ManagedRuntime.make(webConnectionLayer(options, backend, hint));
    try {
      const oldAttempt = managed.runPromise(readPrimaryBearer);
      await pendingExchange;
      hint.retireGrant();
      await backend.writeCredential(environmentId, new BearerConnectionCredential({ token: "narrow-session" }));
      release(json({ access_token: "old-admin-session", token_type: "Bearer", issued_token_type: "urn:ietf:params:oauth:token-type:access_token", expires_in: 3600, scope: "repository:manage" }));
      await expect(oldAttempt).rejects.toMatchObject({ reason: "transport" });
      expect((await backend.readCredential(environmentId))?.token).toBe("narrow-session");
    } finally { await managed.dispose(); }
  });

  it("serializes a replacement behind an already-started credential write", async () => {
    const base = createCatalogBackend(options);
    const hint = new BrowserPrimaryHintOwner();
    let release!: () => void;
    let started!: () => void;
    const writing = new Promise<void>((resolve) => { started = resolve; });
    const backend = { ...base,
      // Backend methods are prototype methods, so preserve them explicitly.
      read: () => base.read(), write: (catalog: Parameters<typeof base.write>[0]) => base.write(catalog),
      readCredential: (id: string) => base.readCredential(id), removeCredential: (id: string) => base.removeCredential(id),
      writeCredential: async (id: string, credential: BearerConnectionCredential) => {
        if (credential.token === "test-session") {
          started();
          await new Promise<void>((resolve) => { release = resolve; });
        }
        await base.writeCredential(id, credential);
      },
    };
    const managed = ManagedRuntime.make(webConnectionLayer(options, backend, hint));
    try {
      const oldAttempt = managed.runPromise(readPrimaryBearer);
      await writing;
      const replacement = Effect.runPromise(hint.replaceCredential(Effect.promise(() =>
        backend.writeCredential(environmentId, new BearerConnectionCredential({ token: "narrow-session" })),
      )));
      // The older write cannot publish a session after replacement begins.
      release();
      await expect(oldAttempt).rejects.toMatchObject({ reason: "transport" });
      await replacement;
      expect((await base.readCredential(environmentId))?.token).toBe("narrow-session");
    } finally { await managed.dispose(); }
  });

  it("recovers initial discovery on the next poll and retains the last registration during refresh failure", async () => {
    let failed = true;
    let calls = 0;
    const fetchFn = options.fetchFn;
    options = { ...options, fetchFn: async (input, init) => {
      calls++;
      if (failed) throw new Error("network unavailable");
      return fetchFn(input, init);
    } };
    const managed = ManagedRuntime.make(webConnectionLayer(options));
    const seen: ReadonlyArray<unknown>[] = [];
    try {
      managed.runFork(Effect.gen(function* () {
        const source = yield* PlatformConnectionSource;
        yield* Stream.runForEach(source.registrations, (registrations) => Effect.sync(() => { seen.push(registrations); }));
      }));
      await vi.waitFor(() => expect(calls).toBeGreaterThan(0));
      failed = false;
      await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5000 });
      const beforeFailure = calls;
      failed = true;
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(calls).toBeGreaterThan(beforeFailure));
      expect(seen).toHaveLength(1);
      failed = false;
      const beforeRecovery = calls;
      window.dispatchEvent(new Event("online"));
      await vi.waitFor(() => expect(calls).toBeGreaterThan(beforeRecovery));
      // Equivalent topology is not republished: a healthy session stays owned
      // by its existing supervisor rather than reconnecting on each poll.
      expect(seen).toHaveLength(1);
    } finally { await managed.dispose(); }
  }, 10_000);

  it("republishes a primary port change on wakeup", async () => {
    let httpUrl = "http://127.0.0.1:3774";
    options = { ...options, desktop: sshDesktop({ getPrimaryEnvironment: async () => ({ httpUrl, descriptor }) }) };
    const managed = ManagedRuntime.make(webConnectionLayer(options));
    const urls: string[] = [];
    try {
      managed.runFork(Effect.gen(function* () {
        const source = yield* PlatformConnectionSource;
        yield* Stream.runForEach(source.registrations, (registrations) => Effect.sync(() => {
          const target = registrations[0]?.target;
          if (target?._tag === "PrimaryConnectionTarget") urls.push(target.httpBaseUrl);
        }));
      }));
      await vi.waitFor(() => expect(urls).toEqual([httpUrl]));
      httpUrl = "http://127.0.0.1:3775";
      window.dispatchEvent(new Event("desktop-wakeup"));
      await vi.waitFor(() => expect(urls).toEqual(["http://127.0.0.1:3774", httpUrl]));
    } finally { await managed.dispose(); }
  });

  it.each(["unreadable", "invalid-json", "invalid-record"])("does not treat an %s browser catalog as authoritative absence", async (kind) => {
    const backend = createCatalogBackend(options);
    if (kind === "unreadable") {
      vi.spyOn(options.storage, "getItem").mockImplementation(() => { throw new Error("storage denied"); });
    } else {
      options.storage.setItem("gitgui.connections.v3", kind === "invalid-json" ? "{" : JSON.stringify({
        schemaVersion: 1, environments: [{}],
      }));
    }
    await expect(backend.read()).rejects.toThrow();
  });

  it.each(["null", "target", "profile", "profiles", "routes", "empty-routes"])("preserves registered data during removal recovery with %s catalog input", async (kind) => {
    const id = EnvironmentId.make("saved");
    const backend = createCatalogBackend(options);
    const saved = registration(id);
    const other = registration(EnvironmentId.make("other"));
    const metadata = new LocalStorageWorkspaceMetadataAdapter(options.storage);
    await metadata.save({ environmentId: id }, createEmptyWorkspaceMetadata());
    const managed = ManagedRuntime.make(webConnectionLayer(options, backend));
    try {
      await managed.context();
      await backend.writeCredential(id, saved.credential);
      const record = {
        schemaVersion: 1, environmentId: id, enabled: true,
        registration: { ...saved, target: kind === "target" ? other.target : saved.target, profile: kind === "profile" ? other.profile : saved.profile },
        profiles: [kind === "profiles" ? other.profile : saved.profile],
        routes: kind === "empty-routes" ? [] : [kind === "routes" ? other.target : saved.target],
      };
      const raw = JSON.stringify(kind === "null" ? null : { schemaVersion: 1, environments: [record] });
      options.storage.setItem("gitgui.connections.v3", raw);
      const complete = vi.fn((_removed: boolean) => Effect.void);
      const recovery = managed.runPromise(Effect.flatMap(EnvironmentRegistry, (registry) => registry.recoverRemoval(id, complete)));
      if (kind === "empty-routes") {
        await recovery;
        expect(complete).toHaveBeenCalledExactlyOnceWith(false);
      } else {
        await expect(recovery).rejects.toThrow();
        expect(complete).not.toHaveBeenCalled();
        expect(options.storage.getItem("gitgui.connections.v3")).toBe(raw);
      }
      expect(await backend.readCredential(id)).toEqual(saved.credential);
      expect(await metadata.load({ environmentId: id })).not.toBeNull();
    } finally { await managed.dispose(); }
  });

  it("preserves browser selection across unrelated and stale catalog writes, clearing it only on selected removal", async () => {
    const backend = createCatalogBackend(options);
    const registrations = await Effect.runPromise(makeRegistrationStore(backend));
    const a = registration();
    const b = registration(EnvironmentId.make("other"));
    await Effect.runPromise(registrations.register(a, [a.target]));
    await Effect.runPromise(registrations.register(b, [b.target]));
    writeSelectedEnvironmentId(options, environmentId);
    const staleCatalog = await backend.read();
    writeSelectedEnvironmentId(options, "other");
    await Effect.runPromise(registrations.setEnabled(environmentId, false));
    expect(readSelectedEnvironmentId(options)).toBe("other");
    await backend.write(staleCatalog);
    expect(readSelectedEnvironmentId(options)).toBe("other");
    expect((await backend.read()).selectedEnvironmentId).toBe("other");
    await Effect.runPromise(registrations.remove(environmentId));
    expect(readSelectedEnvironmentId(options)).toBe("other");
    await Effect.runPromise(registrations.remove(EnvironmentId.make("other")));
    expect(readSelectedEnvironmentId(options)).toBeUndefined();
    writeSelectedEnvironmentId(options, "primary-not-in-catalog");
    await backend.write({ schemaVersion: 1, environments: [] });
    expect(readSelectedEnvironmentId(options)).toBe("primary-not-in-catalog");
  });

  it("disconnects exactly the prepared SSH target including user, port, and identity file", async () => {
    const disconnect = vi.fn(async () => []);
    options = { ...options, desktop: sshDesktop({ disconnectSshConnection: disconnect }) };
    await Effect.runPromise(Effect.gen(function* () {
      const ssh = yield* SshEnvironmentGateway;
      yield* ssh.disconnect({ alias: "host", hostname: "server", username: "alice", port: 2222, identityFile: "/keys/test-key" });
    }).pipe(Effect.provide(webConnectionLayer(options)), Effect.scoped));
    expect(disconnect).toHaveBeenCalledWith({ kind: "ssh", host: "host", user: "alice", port: 2222, identityFile: "/keys/test-key" });
  });

  it("validates supplied bearer sessions without attempting token exchange", async () => {
    const result = await Effect.runPromise(authorizeConnectionCredential("http://127.0.0.1:3774", environmentId, { kind: "bearer", token: "existing" })
      .pipe(Effect.provide(layerRemoteHttpClient(options.fetchFn))));
    expect(result.token).toBe("existing");
    expect(result.expiresAt).toBe(session.expiresAtUnixMs);
    expect(validations).toEqual(["Bearer existing"]);
    expect(exchanges).toBe(0);
  });

  it.each(["bootstrap", "pairing"])("preserves the server's %s grant instead of restricting catalog access", async (kind) => {
    let requestedScope: string | null | undefined;
    const fetchFn: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      requestedScope = new URLSearchParams(await request.text()).get("scope");
      return options.fetchFn(input, init);
    };
    await Effect.runPromise(authorizeConnectionCredential("http://127.0.0.1:3774", environmentId, { kind, token: "test-grant" })
      .pipe(Effect.provide(layerRemoteHttpClient(fetchFn))));
    expect(requestedScope).toBeNull();
    expect(exchanges).toBe(1);
  });

  it("issues independent SSH pairing once and reuses the saved bearer on later preparations", async () => {
    const issue = vi.fn(async () => ({ kind: "pairing" as const, token: "one-time" }));
    options = { ...options, desktop: sshDesktop({ issueSshPairingCredential: issue }) };
    await Effect.runPromise(Effect.gen(function* () {
      const ssh = yield* SshEnvironmentGateway;
      const input = { connectionId: "ssh", expectedEnvironmentId: environmentId, target: { alias: "host", hostname: "host" } };
      const first = yield* ssh.prepare(input);
      expect(first.bearerToken).toBe("test-session");
      const second = yield* ssh.prepare({ ...input, bearerToken: first.bearerToken });
      expect(second.bearerToken).toBe(first.bearerToken);
    }).pipe(Effect.provide(webConnectionLayer(options)), Effect.scoped));
    expect(exchanges).toBe(1);
    expect(issue).toHaveBeenCalledOnce();
    expect(validations).toEqual(["Bearer test-session"]);
  });

  it.each([401, 403, 500])("handles an SSH saved-session HTTP %s without hiding the failure or retrying exchange indiscriminately", async (status) => {
    const fetchFn = options.fetchFn;
    options = { ...options,
      desktop: sshDesktop(),
      fetchFn: async (input, init) => new URL(input instanceof Request ? input.url : input.toString()).pathname === "/api/auth/session"
        ? json({ error: "auth_error", message: "fixture rejection" }, status) : fetchFn(input, init),
    };
    const result = await Effect.runPromise(Effect.gen(function* () {
      const ssh = yield* SshEnvironmentGateway;
      return yield* ssh.prepare({ connectionId: "ssh", expectedEnvironmentId: environmentId, target: { alias: "host", hostname: "host" }, bearerToken: "stale" })
        .pipe(Effect.result);
    }).pipe(Effect.provide(webConnectionLayer(options)), Effect.scoped));
    if (status === 401) {
      expect(result._tag).toBe("Success");
      expect(exchanges).toBe(1);
    } else {
      expect(result._tag).toBe("Failure");
      expect(exchanges).toBe(0);
    }
  });

  it.each([
    ["authentication", "Host key verification failed", "authentication"],
    ["permission", "SSH authentication failed", "permission"],
    ["cancelled", "Connection timed out", "authentication"],
  ])("blocks SSH setup according to its %s category", async (category, message, reason) => {
    options = { ...options, desktop: sshDesktop({
      ensureSshConnection: async () => { throw Object.assign(new Error(message), { category }); },
    }) };
    const error = await Effect.runPromise(Effect.gen(function* () {
      const ssh = yield* SshEnvironmentGateway;
      return yield* ssh.prepare({ connectionId: "ssh", expectedEnvironmentId: environmentId, target: { alias: "host", hostname: "host" } }).pipe(Effect.flip);
    }).pipe(Effect.provide(webConnectionLayer(options)), Effect.scoped));
    expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason });
  });

  it("keeps network SSH failures transient", async () => {
    options = { ...options, desktop: sshDesktop({
      ensureSshConnection: async () => { throw new Error("ssh: connect to host example.test: Connection timed out"); },
    }) };
    const error = await Effect.runPromise(Effect.gen(function* () {
      const ssh = yield* SshEnvironmentGateway;
      return yield* ssh.prepare({ connectionId: "ssh", expectedEnvironmentId: environmentId, target: { alias: "host", hostname: "host" } }).pipe(Effect.flip);
    }).pipe(Effect.provide(webConnectionLayer(options)), Effect.scoped));
    expect(error).toMatchObject({ _tag: "ConnectionTransientError", reason: "remote-unavailable" });
  });

  it("does not retry a cancelled SSH prompt until explicit retry", async () => {
    const prepare = vi.fn(async () => { throw Object.assign(new Error("SSH authentication was cancelled"), { category: "authentication" }); });
    options = { ...options, desktop: sshDesktop({ ensureSshConnection: prepare }) };
    const managed = ManagedRuntime.make(webConnectionLayer(options).pipe(Layer.provideMerge(TestClock.layer())));
    try {
      await managed.runPromise(Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry;
        yield* registry.register(new SshConnectionRegistration({
          target: new SshConnectionTarget({ environmentId, connectionId: "ssh", label: "SSH" }),
          profile: new SshConnectionProfile({ environmentId, connectionId: "ssh", label: "SSH", target: { alias: "host", hostname: "host" } }),
          credential: new BearerConnectionCredential({ token: "test-session" }),
        }));
      }));
      await vi.waitFor(async () => {
        const state = await managed.runPromise(Effect.flatMap(EnvironmentRegistry, (registry) => registry.state(environmentId)));
        expect(state.phase).toBe("blocked");
        expect(state.lastFailure?.reason).toBe("authentication");
      });
      await managed.runPromise(TestClock.adjust("1 hour"));
      expect(prepare).toHaveBeenCalledTimes(1);
      await managed.runPromise(Effect.flatMap(EnvironmentRegistry, (registry) => registry.retryNow(environmentId)));
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
    } finally { await managed.dispose(); }
  });

  it("rejects a different SSH environment before sending credentials", async () => {
    options = { ...options, desktop: sshDesktop() };
    const error = await Effect.runPromise(Effect.gen(function* () {
      const ssh = yield* SshEnvironmentGateway;
      return yield* ssh.prepare({ connectionId: "ssh", expectedEnvironmentId: EnvironmentId.make("other"), target: { alias: "host", hostname: "host" }, bearerToken: "saved" }).pipe(Effect.flip);
    }).pipe(Effect.provide(webConnectionLayer(options)), Effect.scoped));
    expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
    expect(exchanges).toBe(0); expect(validations).toEqual([]);
  });

  it("migrates inline browser credentials to memory, scrubs the record, and keeps the registration after reload", async () => {
    options.storage.setItem("gitgui.connections.v3", JSON.stringify({ schemaVersion: 1, environments: [{
      schemaVersion: 1, environmentId, enabled: true,
      registration: {
        _tag: "BearerConnectionRegistration",
        target: { _tag: "BearerConnectionTarget", environmentId, label: "Test", connectionId: "direct" },
        profile: { _tag: "BearerConnectionProfile", environmentId, label: "Test", connectionId: "direct", httpBaseUrl: "http://127.0.0.1:3774", wsBaseUrl: "ws://127.0.0.1:3774" },
        credential: { _tag: "BearerConnectionCredential", token: "legacy-session" },
      }, routes: [],
    }] }));
    const backend = createCatalogBackend(options);
    const catalog = await backend.read();
    expect(catalog.environments).toHaveLength(1);
    expect(JSON.stringify(catalog)).not.toContain("legacy-session");
    expect(options.storage.getItem("gitgui.connections.v3")).not.toContain("legacy-session");
    expect((await backend.readCredential(environmentId))?.token).toBe("legacy-session");
    const afterReload = createCatalogBackend(options);
    expect((await afterReload.read()).environments).toHaveLength(1);
    expect(await afterReload.readCredential(environmentId)).toBeUndefined();
  });

  it("retires old browser credential keys and keeps new sessions only in memory", async () => {
    const oldKey = "gitgui.credential.v3." + environmentId;
    const orphanKey = "gitgui.credential.v3.other";
    options.storage.setItem(oldKey, JSON.stringify({ _tag: "BearerConnectionCredential", token: "old-session" }));
    options.storage.setItem(orphanKey, JSON.stringify({ _tag: "BearerConnectionCredential", token: "orphan-session" }));
    const backend = createCatalogBackend(options);
    await backend.read();
    expect(options.storage.getItem(oldKey)).toBeNull();
    expect(options.storage.getItem(orphanKey)).toBeNull();
    expect((await backend.readCredential(environmentId))?.token).toBe("old-session");
    await backend.writeCredential(environmentId, new BearerConnectionCredential({ token: "new-session" }));
    expect(options.storage.getItem(oldKey)).toBeNull();
    expect((await backend.readCredential(environmentId))?.token).toBe("new-session");
    expect(await createCatalogBackend(options).readCredential(environmentId)).toBeUndefined();
    await backend.removeCredential(environmentId);
    expect(await backend.readCredential(environmentId)).toBeUndefined();
  });

  it("retires separately stored browser credentials even when the catalog is corrupt", async () => {
    const key = "gitgui.credential.v3." + environmentId;
    const corruptCatalog = "{unreadable catalog";
    options.storage.setItem("gitgui.connections.v3", corruptCatalog);
    options.storage.setItem(key, JSON.stringify({ _tag: "BearerConnectionCredential", token: "old-session" }));
    const backend = createCatalogBackend(options);
    await expect(backend.read()).rejects.toThrow();
    expect(options.storage.getItem("gitgui.connections.v3")).toBe(corruptCatalog);
    expect(options.storage.getItem(key)).toBeNull();
    expect((await backend.readCredential(environmentId))?.token).toBe("old-session");
  });

  it("removes credentials, registration, name and workspace metadata only for the removed environment", async () => {
    const backend = createCatalogBackend(options);
    const registrations = await Effect.runPromise(makeRegistrationStore(backend));
    const removed = EnvironmentId.make("removable");
    const a = registration(removed);
    const b = registration(EnvironmentId.make("other"));
    await Effect.runPromise(registrations.register(a, [a.target]));
    await Effect.runPromise(registrations.register(b, [b.target]));
    await writeEnvironmentName(options, removed, "Removed name");
    await writeEnvironmentName(options, "other", "Retained name");
    const metadata = new LocalStorageWorkspaceMetadataAdapter(options.storage);
    await metadata.save({ environmentId: removed }, createEmptyWorkspaceMetadata());
    await metadata.save({ environmentId: "other" }, createEmptyWorkspaceMetadata());
    await Effect.runPromise(Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry;
      yield* registry.remove(removed);
    }).pipe(Effect.provide(webConnectionLayer(options, backend)), Effect.scoped));
    expect(await backend.readCredential(removed)).toBeUndefined();
    expect(await metadata.load({ environmentId: removed })).toBeNull();
    expect((await backend.read()).environments.map((entry) => entry.environmentId)).toEqual(["other"]);
    expect(await backend.readCredential("other")).toBeDefined();
    expect(await metadata.load({ environmentId: "other" })).not.toBeNull();
    expect(await readEnvironmentNames(options)).toEqual({ other: "Retained name" });
  });

  it("writes the non-secret desktop registration and its expiring credential in a single bridge operation", async () => {
    const catalog = desktopCatalog();
    const write = vi.spyOn(catalog.bridge, "saveConnectionRegistration");
    const setCredential = vi.spyOn(catalog.bridge, "setCredential");
    options = { ...options, desktop: sshDesktop(catalog.bridge) };
    const registrations = await Effect.runPromise(makeRegistrationStore(createCatalogBackend(options)));
    const credential = new BearerConnectionCredential({ token: "pairing-result", expiresAt: session.expiresAtUnixMs });
    const value = new BearerConnectionRegistration({ ...registration(), credential });
    await Effect.runPromise(registrations.register(value, [value.target]));
    expect(write).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ environmentId, protocolVersion: descriptor.protocolVersion }),
      { kind: "bearer", token: credential.token, expiresAt: credential.expiresAt },
    );
    expect(setCredential).not.toHaveBeenCalled();
    expect(catalog.record!.record).not.toContain(credential.token);
  });

  it.each([environmentId, "other"])("checks the desktop ID %s before migrating any inline credential", async (outerId) => {
    const a = registration();
    const entry = { environmentId: outerId, displayName: "Test", capabilities: [], protocolVersion: descriptor.protocolVersion,
      record: JSON.stringify({ schemaVersion: 1, environmentId, enabled: true, registration: a, routes: [a.target] }) };
    const catalog = desktopCatalog(entry);
    const write = vi.spyOn(catalog.bridge, "setCredential");
    options = { ...options, desktop: sshDesktop(catalog.bridge) };
    const backend = createCatalogBackend(options);
    if (outerId !== environmentId) {
      await expect(backend.read()).rejects.toThrow("identity mismatch");
      expect(write).not.toHaveBeenCalled();
      expect(catalog.credentials.size).toBe(0);
      expect(catalog.record).toBe(entry);
      return;
    }
    expect((await backend.read()).environments).toHaveLength(1);
    expect(write).toHaveBeenCalledOnce();
    expect(catalog.credentials.get(environmentId)?.token).toBe(a.credential.token);
    expect(catalog.record!.record).not.toContain(a.credential.token);
    expect(catalog.record!.record).not.toContain('"credential"');
  });
});
