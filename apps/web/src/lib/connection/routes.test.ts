import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStorage, desktopCatalog, json, sshDesktop, testDescriptor } from "./connection.test-support";
import type { DesktopBridge } from "@gitgui/contracts/desktop";
import { createCatalogBackend, type WebConnectionOptions } from "./platform";
import { WebApplicationRuntime } from "./runtime";

// These route-catalog tests exercise the actual onboarding transaction with a
// responsive session service. Real HTTP/WebSocket tests qualify the transport.
vi.mock("@gitgui/client-runtime/rpc/session", async (original) => {
  const module = await original<typeof import("@gitgui/client-runtime/rpc/session")>();
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const Stream = await import("effect/Stream");
  return { ...module, layer: () => Layer.succeed(module.RpcSessionFactory, {
    connect: () => Effect.succeed({ ready: Effect.void, closed: Effect.never, welcome: Effect.never,
      initialConfig: Effect.never, probe: Effect.void, pendingRequests: Effect.succeed(0),
      sequenceGaps: Stream.never, client: { events: Stream.never, call: () => Effect.never },
    } as never),
  }) };
});

const descriptor = testDescriptor("remote", "Remote");
const primary = testDescriptor("client", "Primary");
let runtime: WebApplicationRuntime;
let options: WebConnectionOptions;
beforeEach(() => {
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: new URL("https://client.test") }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("navigator", { onLine: true });
  options = { desktop: null, storage: new MemoryStorage(), fetchFn: async (input) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname === "/.well-known/gitgui/environment") return json(url.origin === window.location.origin ? primary : descriptor);
    if (url.pathname === "/api/auth/websocket-ticket") return json({ ticket: "fixture-ticket", expiresIn: 300 });
    if (url.pathname === "/api/auth/session") return json({ environmentId: "remote", sessionId: "session", scopes: ["repository:read"], expiresAtUnixMs: Date.now() + 3600_000 });
    throw new Error(`Unexpected request path: ${url.pathname}`);
  } };
});
afterEach(async () => { await runtime?.stop(); vi.unstubAllGlobals(); });

describe("adding saved routes through the application adapter", () => {
  it("rejects a path prefix before contacting an origin that might answer for another server", async () => {
    const fetchFn = vi.fn(options.fetchFn);
    runtime = new WebApplicationRuntime({ ...options, fetchFn });
    await expect(runtime.addDirect("https://remote.test/team", { kind: "pairing", token: "grant" })).rejects.toThrow("path prefix");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("rejects incompatible direct servers before spending the grant or saving a route", async () => {
    const paths: string[] = [];
    runtime = new WebApplicationRuntime({ ...options, fetchFn: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.hostname !== "remote.test") return options.fetchFn(input, init);
      paths.push(url.pathname);
      return json({ ...descriptor, protocolVersion: descriptor.protocolVersion + 1 });
    } });
    await expect(runtime.addDirect("https://remote.test", { kind: "pairing", token: "grant" })).rejects.toMatchObject({ reason: "unsupported" });
    expect(paths).toEqual(["/.well-known/gitgui/environment"]);
    expect((await createCatalogBackend(options).read()).environments).toEqual([]);
  });

  it("requires a saved identity before acquiring an explicit existing state directory", async () => {
    const ensure = vi.fn();
    options = { ...options, desktop: sshDesktop(descriptor, { ensureSshConnection: ensure }) };
    runtime = new WebApplicationRuntime(options);
    await expect(runtime.addSsh({ kind: "ssh", host: "host", remoteDataDirectory: "/existing/catalog" })).rejects.toMatchObject({ reason: "configuration" });
    expect(ensure).not.toHaveBeenCalled();
  });

  it("recovers an existing directory using its saved opaque environment ID", async () => {
    const catalog = desktopCatalog();
    const ensure = vi.fn<DesktopBridge["ensureSshConnection"]>(async (_target, request) => ({ httpUrl: "http://127.0.0.1:3774", descriptor,
      ssh: { operationId: request!.operationId, remoteDataDirectory: "/isolated/remote" } }));
    options = { ...options, desktop: sshDesktop(descriptor, { ...catalog.bridge, ensureSshConnection: ensure }) };
    runtime = new WebApplicationRuntime(options);
    expect(await runtime.addSsh({ kind: "ssh", host: "host", remoteDataDirectory: "/isolated/remote", expectedEnvironmentId: "remote" },
      { kind: "bearer", token: "test-session" })).toBe("remote");
    expect(ensure).toHaveBeenCalledWith(expect.objectContaining({ remoteDataDirectory: "/isolated/remote" }),
      expect.objectContaining({ expectedEnvironmentId: "remote" }));
    expect(catalog.record?.environmentId).toBe("remote");
  });

  it("retains distinct direct addresses across registration, reload and another add", async () => {
    runtime = new WebApplicationRuntime(options);
    for (const url of ["https://public.test", "https://lan.test"]) {
      await runtime.addDirect(url, { kind: "bearer", token: "test-session" });
    }
    await runtime.stop();
    runtime = new WebApplicationRuntime(options);
    await runtime.addDirect("https://third.test", { kind: "bearer", token: "test-session" });
    // Adding the same address again replaces its profile, not another address.
    await runtime.addDirect("https://lan.test", { kind: "bearer", token: "test-session" });
    const catalog = await createCatalogBackend(options).read();
    const record = catalog.environments[0];
    expect(record.routes).toHaveLength(3);
    expect(new Set(record.routes.map((route) => route.connectionId)).size).toBe(3);
    expect(record.profiles?.filter((profile) => profile._tag === "BearerConnectionProfile").map((profile) => profile.httpBaseUrl).sort())
      .toEqual(["https://lan.test", "https://public.test", "https://third.test"]);
  });

  it.each([
    { field: "identityFile", change: { identityFile: "/keys/key-b" }, expected: ["/keys/key-a", "/keys/key-b"] },
    { field: "username", change: { user: "bob" }, expected: ["alice", "bob"] },
    { field: "port", change: { port: 2222 }, expected: [22, 2222] },
  ] as const)("retains SSH routes differing by $field, across reload and re-adding the same route", async ({ field, change, expected }) => {
    const first = { host: "host", user: "alice", port: 22, identityFile: "/keys/key-a" };
    const second = { ...first, ...change };
    options = { ...options, desktop: sshDesktop(descriptor) };
    runtime = new WebApplicationRuntime(options);
    await runtime.addSsh({ kind: "ssh", ...first }, { kind: "bearer", token: "test-session" });
    await runtime.addSsh({ kind: "ssh", ...second }, { kind: "bearer", token: "test-session" });
    await runtime.stop();
    runtime = new WebApplicationRuntime(options);
    await runtime.addSsh({ kind: "ssh", ...first }, { kind: "bearer", token: "test-session" });
    const record = (await createCatalogBackend(options).read()).environments[0];
    expect(record.routes).toHaveLength(2);
    expect(new Set(record.routes.map((route) => route.connectionId)).size).toBe(2);
    expect(record.profiles?.filter((profile) => profile._tag === "SshConnectionProfile").map((profile) => profile.target[field]).sort())
      .toEqual(expected);
  });
});
