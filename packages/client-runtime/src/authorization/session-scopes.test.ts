import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@gitgui/contracts/environment";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { BEARER_PROFILE, BEARER_TARGET, ENDPOINT, ENVIRONMENT_ID as id } from "../connection/bearer.test-fixture.ts";
import { BearerConnectionCredential } from "../connection/catalog.ts";
import * as Resolver from "../connection/resolver.ts";
import { ClientPresentation, PrimaryEnvironmentAuth, SshEnvironmentGateway } from "../platform/capabilities.ts";
import { Backend } from "../platform/catalog-backend.test-support.ts";
import { layerConnectionPersistence } from "../platform/catalog.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import { resolveRemoteWebSocketConnectionUrl } from "./remote.ts";
import { RemoteEnvironmentAuthorization, layer } from "./service.ts";

const input = { expectedEnvironmentId: id, ...ENDPOINT, bearerToken: "fixture-secret", connectionMethod: "direct" as const };
const descriptor = { schemaVersion: 1, environmentId: id, label: "Test", serverVersion: "test", protocolVersion: 2,
  platform: "linux", architecture: "x64", capabilities: ["repositories.open", "repositories.create", "repositories.remove"],
  auth: { required: true, bootstrapMethods: [], sessionMethods: ["bearer"] }, endpoints: [] };
const dependencies = (fetchFn: typeof fetch) => layer.pipe(Layer.provideMerge(Layer.mergeAll(
  layerRemoteHttpClient(fetchFn), Layer.succeed(ClientPresentation, { metadata: {} }),
)));

describe("saved bearer authorization", () => {
  it.effect("verifies the current host and protocol before sending a bearer, including on immediate retry", () => Effect.gen(function* () {
    const backend = new Backend();
    backend.credentials.set(id, new BearerConnectionCredential({ token: input.bearerToken }));
    let advertised = descriptor;
    const requests: string[] = [];
    const fetchFn: typeof fetch = async (request, init) => {
      const url = new URL(request instanceof Request ? request.url : request.toString());
      const authorized = new Headers(init?.headers).has("authorization");
      requests.push(`${url.pathname}${url.search}${authorized ? " authenticated" : ""}`);
      if (url.pathname === "/.well-known/gitgui/environment") {
        expect(init?.cache).toBe("no-store");
        return Response.json(advertised);
      }
      if (advertised !== descriptor) return Response.json({ unrecognized: true });
      if (url.pathname === "/api/auth/session") {
        return Response.json({ environmentId: id, sessionId: "one", scopes: [], expiresAtUnixMs: Date.now() + 60_000 });
      }
      return Response.json({ ticket: "single-use", expiresIn: 300 });
    };
    const resolver = yield* Resolver.make.pipe(Effect.provide(Layer.mergeAll(
      dependencies(fetchFn),
      layerConnectionPersistence(backend),
      Layer.succeed(PrimaryEnvironmentAuth, { bearerToken: Effect.succeedNone }),
      Layer.succeed(SshEnvironmentGateway, { prepare: () => Effect.die("unused"), disconnect: () => Effect.void }),
    )));
    const entry = { target: BEARER_TARGET, profile: Option.some(BEARER_PROFILE), enabled: true };
    const prepared = yield* resolver.prepare(entry);
    expect(prepared.descriptor).toEqual(descriptor);
    expect(requests).toEqual([
      "/.well-known/gitgui/environment", "/api/auth/session authenticated", "/api/auth/websocket-ticket authenticated",
    ]);

    for (const [changed, reason] of [
      [{ ...descriptor, environmentId: EnvironmentId.make("other") }, "configuration"],
      [{ ...descriptor, protocolVersion: 99 }, "unsupported"],
      [{ ...descriptor, protocolVersion: 1 }, "unsupported"],
    ] as const) {
      requests.length = 0;
      advertised = changed;
      const error = yield* resolver.prepare(entry).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason });
      expect(requests).toEqual(["/.well-known/gitgui/environment"]);
    }
  }));

  it.effect("aborts pending discovery on interruption without sending credentials", () => Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    let aborted = false;
    const requests: string[] = [];
    const fetchFn: typeof fetch = (request, init) => new Promise((_resolve, reject) => {
      const url = new URL(request instanceof Request ? request.url : request.toString());
      requests.push(url.pathname);
      if (new Headers(init?.headers).has("authorization")) requests.push("authenticated");
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      }, { once: true });
      Effect.runSync(Deferred.succeed(entered, undefined));
    });
    const auth = yield* RemoteEnvironmentAuthorization.pipe(Effect.provide(dependencies(fetchFn)));
    const attempt = yield* Effect.forkChild(auth.authorizeBearer(input));
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(attempt);
    expect(Exit.hasInterrupts(yield* Fiber.await(attempt))).toBe(true);
    expect(aborted).toBe(true);
    expect(requests).toEqual(["/.well-known/gitgui/environment"]);
  }));

  it.effect("maps ticket rejection to a blocked attempt without exposing the response body", () => Effect.gen(function* () {
    const auth = yield* RemoteEnvironmentAuthorization.pipe(Effect.provide(dependencies(async (request) => {
      const path = new URL(request instanceof Request ? request.url : request.toString()).pathname;
      if (path === "/.well-known/gitgui/environment") return Response.json(descriptor);
      if (path === "/api/auth/session") {
        return Response.json({ environmentId: id, sessionId: "one", scopes: [], expiresAtUnixMs: Date.now() + 60_000 });
      }
      return Response.json({ error: "forbidden", message: input.bearerToken }, { status: 403 });
    })));
    const error = yield* auth.authorizeBearer(input).pipe(Effect.flip);
    expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "permission" });
    expect(JSON.stringify(error)).not.toContain(input.bearerToken);
  }));

  it("preserves a zero deadline when resolving the WebSocket URL", async () => {
    const error = await Effect.runPromise(resolveRemoteWebSocketConnectionUrl({ ...input, timeoutMs: 0 }).pipe(
      Effect.flip,
      Effect.timeout("1 second"),
      Effect.provide(layerRemoteHttpClient((_request, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }))),
    ));
    expect(error).toMatchObject({ _tag: "RemoteEnvironmentAuthTimeoutError", timeoutMs: 0 });
  });
});

describe("authenticated session scopes", () => {
  it.effect("reads current grants on every preparation independently of advertised capabilities", () => Effect.gen(function* () {
    let scopes = ["repository:read", "repository:operate"];
    const requests: string[] = [];
    const fetchFn: typeof fetch = async (request, init) => {
      const url = new URL(request instanceof Request ? request.url : request.toString());
      requests.push(url.pathname);
      if (url.pathname === "/.well-known/gitgui/environment") return Response.json(descriptor);
      expect(new Headers(init?.headers ?? (request instanceof Request ? request.headers : undefined)).get("authorization")).toBe("Bearer fixture-secret");
      expect(url.search).toBe("");
      if (url.pathname === "/api/auth/session") {
        expect(init?.cache).toBe("no-store");
        return Response.json({ environmentId: id, sessionId: "one", scopes, expiresAtUnixMs: Date.now() + 60_000 });
      }
      return Response.json({ ticket: "single-use", expiresIn: 300 });
    };
    const auth = yield* RemoteEnvironmentAuthorization.pipe(Effect.provide(dependencies(fetchFn)));
    const limited = yield* auth.authorizeBearer(input);
    expect(limited.sessionScopes).toEqual(scopes);
    scopes = [...scopes, "repository:manage"];
    const full = yield* auth.authorizeBearer({ ...input, connectionMethod: "ssh" });
    expect(full.sessionScopes).toEqual(scopes);
    expect(limited.sessionScopes).not.toContain("repository:manage");
    expect(Object.isFrozen(full.sessionScopes)).toBe(true);
    const attempt = ["/.well-known/gitgui/environment", "/api/auth/session", "/api/auth/websocket-ticket"];
    expect(requests).toEqual([...attempt, ...attempt]);
  }));

  for (const failure of ["wrong-environment", "malformed", "denied", "unavailable"] as const) {
    it.effect(`does not mint a ticket when session authorization is ${failure}`, () => Effect.gen(function* () {
      let tickets = 0;
      const auth = yield* RemoteEnvironmentAuthorization.pipe(Effect.provide(dependencies(async (request) => {
        const path = new URL(request instanceof Request ? request.url : request.toString()).pathname;
        if (path === "/.well-known/gitgui/environment") return Response.json(descriptor);
        if (path === "/api/auth/websocket-ticket") { tickets++; return Response.json({ ticket: "unused", expiresIn: 300 }); }
        if (failure === "denied") return new Response(null, { status: 401 });
        if (failure === "unavailable") return new Response(null, { status: 503 });
        return Response.json(failure === "malformed" ? { scopes: "repository:manage" }
          : { environmentId: "other", sessionId: "one", scopes: ["repository:manage"], expiresAtUnixMs: Date.now() + 60_000 });
      })));
      const error = yield* auth.authorizeBearer(input).pipe(Effect.flip);
      expect(error._tag).toBe(failure === "unavailable" || failure === "malformed" ? "ConnectionTransientError" : "ConnectionBlockedError");
      expect(tickets).toBe(0);
      expect(JSON.stringify(error)).not.toContain("fixture-secret");
    }));
  }
});
