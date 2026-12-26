import { createServer } from "node:http";
import { once } from "node:events";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClientError, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { fetchRemoteSessionState } from "../authorization/remote.ts";
import { mapRemoteEnvironmentError } from "../connection/errors.ts";
import { executeEnvironmentHttpRequest, layerRemoteHttpClient, makeEnvironmentHttpRequest, mapGitGuiErrorStatus } from "./http.ts";

const descriptor = {
  schemaVersion: 1, environmentId: "test-environment", label: "Test", serverVersion: "0.1.0", protocolVersion: 2,
  platform: "linux", architecture: "x64", capabilities: [], endpoints: [],
  auth: { required: true, bootstrapMethods: ["pairing"], sessionMethods: ["bearer"] },
};

describe("discovery identity validation", () => {
  it.effect("bypasses the browser cache when verifying the current environment", () =>
    fetchRemoteEnvironmentDescriptor({ httpBaseUrl: "https://example.test" }).pipe(
      Effect.provide(layerRemoteHttpClient(async (_request, init) => {
        expect(init?.cache).toBe("no-store");
        return Response.json(descriptor);
      })),
    ));

  const discover = (environmentId: string) => fetchRemoteEnvironmentDescriptor({ httpBaseUrl: "https://example.test" }).pipe(
    Effect.provide(layerRemoteHttpClient(async () => Response.json({ ...descriptor, environmentId }))),
  );

  it("accepts opaque IDs up to 256 UTF-8 bytes and rejects control characters and longer IDs", async () => {
    const id = "å".repeat(128);
    expect((await Effect.runPromise(discover(id))).environmentId).toBe(id);
    for (const invalid of ["one\ntwo", "one\u007ftwo", id + "å"]) {
      const failure = await Effect.runPromise(discover(invalid).pipe(Effect.flip));
      expect(failure._tag).toBe("RemoteEnvironmentAuthInvalidJsonError");
    }
  });
});

describe("HTTP failures outside the GitGui error envelope", () => {
  it.each(["{", "{}"])("preserves the endpoint and decoding cause for a malformed success body %s", async (body) => {
    const failure = await Effect.runPromise(fetchRemoteEnvironmentDescriptor({ httpBaseUrl: "https://fixture.test" }).pipe(
      Effect.flip, Effect.provide(layerRemoteHttpClient(async () => new Response(body))),
    ));
    expect(failure).toMatchObject({
      _tag: "RemoteEnvironmentAuthInvalidJsonError",
      message: expect.stringContaining("https://fixture.test/.well-known/gitgui/environment"),
      cause: body === "{" ? expect.objectContaining({ cause: expect.any(SyntaxError) }) : expect.any(Schema.SchemaError),
    });
  });

  it.each([200, 503])("retains response-aware handling of HTTP client failures with status %s", async (status) => {
    const url = "https://fixture.test/endpoint";
    const request = makeEnvironmentHttpRequest({ url });
    const response = HttpClientResponse.fromWeb(request, new Response(null, { status }));
    const cause = new HttpClientError.HttpClientError({ reason: new HttpClientError.DecodeError({ request, response }) });
    const failure = await Effect.runPromise(executeEnvironmentHttpRequest(url, 1000, Schema.String, Effect.fail(cause)).pipe(
      Effect.flip, Effect.provide(layerRemoteHttpClient(fetch)),
    ));
    if (status === 200) {
      expect(failure).toMatchObject({ _tag: "RemoteEnvironmentAuthInvalidJsonError", cause });
    } else {
      expect(failure).toMatchObject({ _tag: "RemoteEnvironmentAuthUndeclaredStatusError", requestUrl: url, status });
    }
  });

  it.effect("bounds untrusted JSON streams and cancels an oversized response", () => {
    let cancelled = false;
    const response = new Response(new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(64 * 1024).fill(32)); },
      cancel() { cancelled = true; },
    }));
    return fetchRemoteEnvironmentDescriptor({ httpBaseUrl: "https://fixture.test" }).pipe(
      Effect.flip,
      Effect.tap((failure) => Effect.sync(() => {
        expect(failure._tag).toBe("RemoteEnvironmentAuthInvalidJsonError");
        expect(cancelled).toBe(true);
      })),
      Effect.provide(layerRemoteHttpClient(async () => response)),
    );
  });

  it("rejects discovery and authenticated redirects before following their Location", async () => {
    let followed = 0;
    const server = createServer((request, response) => {
      if (request.url === "/unexpected") { followed++; response.end("{}"); }
      else { response.writeHead(302, { location: "/unexpected" }); response.end(); }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture did not bind");
      const httpBaseUrl = `http://127.0.0.1:${address.port}`;
      for (const request of [fetchRemoteEnvironmentDescriptor({ httpBaseUrl }).pipe(Effect.asVoid),
        fetchRemoteSessionState({ httpBaseUrl, bearerToken: "fixture-only" }).pipe(Effect.asVoid)]) {
        const failure = await Effect.runPromise(request.pipe(Effect.flip, Effect.provide(layerRemoteHttpClient(fetch))));
        expect(failure._tag).toBe("RemoteEnvironmentAuthFetchError");
      }
      expect(followed).toBe(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("omits absent auth reasons for a bodyless 401", () => {
    const error = mapGitGuiErrorStatus(401, null);
    expect(error._tag).toBe("EnvironmentAuthInvalidError");
    expect(error).not.toHaveProperty("reason");
    expect(mapRemoteEnvironmentError(error)).toMatchObject({ reason: "authentication" });
  });

  for (const [label, body] of [
    ["empty", null], ["HTML", "<html>Unauthorized</html>"],
    ["missing error code", JSON.stringify({ message: "Expired" })],
    ["wrong field types", JSON.stringify({ error: 401, message: {} })],
  ] as const) {
    it.effect(`classifies a 401 with ${label} response content`, () =>
      fetchRemoteSessionState({ httpBaseUrl: "https://example.test", bearerToken: "test-session" }).pipe(
        Effect.mapError(mapRemoteEnvironmentError),
        Effect.flip,
        Effect.tap((error) => Effect.sync(() => {
          expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "authentication" });
        })),
        Effect.provide(layerRemoteHttpClient(async () => new Response(body, { status: 401 }))),
      ));
  }
});


describe("HTTP request deadlines", () => {
  it.each([200, 401])("times out an incomplete HTTP %s body and permits the next discovery", async (status) => {
    let requests = 0;
    let stalledResponseClosed!: () => void;
    const closed = new Promise<void>((resolve) => { stalledResponseClosed = resolve; });
    const server = createServer((_request, response) => {
      if (++requests === 1) {
        response.on("close", stalledResponseClosed);
        response.writeHead(status, { "content-type": "application/json" });
        response.flushHeaders();
        response.write("{");
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(descriptor));
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("The HTTP fixture did not bind a port.");
      const httpBaseUrl = `http://127.0.0.1:${address.port}`;
      const result = await Effect.runPromise(fetchRemoteEnvironmentDescriptor({ httpBaseUrl, timeoutMs: 100 }).pipe(
        Effect.flip, Effect.timeoutOption("1 second"), Effect.provide(layerRemoteHttpClient(fetch)),
      ));
      expect(Option.getOrThrow(result)).toMatchObject({ _tag: "RemoteEnvironmentAuthTimeoutError", timeoutMs: 100 });
      // Interruption must abort the body read, not leave a socket behind.
      const aborted = await Effect.runPromise(Effect.promise(() => closed).pipe(Effect.timeoutOption("1 second")));
      expect(Option.isSome(aborted)).toBe(true);
      const next = await Effect.runPromise(fetchRemoteEnvironmentDescriptor({ httpBaseUrl, timeoutMs: 1000 }).pipe(
        Effect.provide(layerRemoteHttpClient(fetch)),
      ));
      expect(next.environmentId).toBe("test-environment");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
