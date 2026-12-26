/**
 * Vendored from T3 Code (`packages/client-runtime/src/connection/resolver.test.ts`).
 *
 * Upstream: t3code @ 1688f965682d331da16a8c39f049592361f69c8d
 * (`v0.1.2-nightly.20261021.3473`).
 *
 * Divergences from upstream:
 * - GitGui has no DPoP and no relay, so the DPoP and relay cases are gone.
 * - The compatibility check compares the GitGui protocol version instead of the
 *   orchestration protocol version.
 * - Provide the resolver directly with empty stores and a test authorizer.
 *   Share the saved bearer route with the registry suite.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ConnectionResolver from "./resolver.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { ConnectionCatalogEntry, ConnectionProfile } from "./catalog.ts";
import { BEARER_PROFILE, BEARER_TARGET, ENDPOINT, ENVIRONMENT_ID } from "./bearer.test-fixture.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type ConnectionTarget,
} from "./model.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";

function catalogEntry(
  target: ConnectionTarget,
  profile: Option.Option<ConnectionProfile> = Option.none(),
): ConnectionCatalogEntry {
  return { target, profile, enabled: true };
}

const descriptorBody = (protocolVersion: number, environmentId: string) => ({
  schemaVersion: 1,
  environmentId,
  label: "Compatible environment",
  serverVersion: "0.0.0-test",
  protocolVersion,
  platform: "linux",
  architecture: "x64",
  capabilities: ["repositories.list"],
  auth: { required: true, bootstrapMethods: ["pairing"], sessionMethods: ["bearer"] },
  endpoints: [],
});

const makeResolver = Effect.fn("TestConnectionResolver.makeResolver")((options?: {
  readonly authorizeBearer?: RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]["authorizeBearer"];
  readonly primaryBearerToken?: string;
  readonly protocolVersion?: number;
  readonly environmentId?: string;
}) => {
  const profileStore = ConnectionProfileStore.ConnectionProfileStore.of({
    get: () => Effect.succeed(Option.none()),
    put: () => Effect.void,
    remove: () => Effect.void,
  });
  const credentialStore = ConnectionCredentialStore.ConnectionCredentialStore.of({
    get: () => Effect.succeed(Option.none()),
    put: () => Effect.void,
    remove: () => Effect.void,
  });
  const remote = RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
    authorizeBearer:
      options?.authorizeBearer ??
      ((input) =>
        Effect.succeed({
          environmentId: input.expectedEnvironmentId,
          label: "Authorized bearer environment",
          httpBaseUrl: input.httpBaseUrl,
          socketUrl: "wss://authorized.example.test/ws?wsTicket=bearer",
          httpAuthorization: {
            _tag: "Bearer" as const,
            token: input.bearerToken,
          },
        })),
  });
  const ssh = ClientCapabilities.SshEnvironmentGateway.of({
    prepare: () => Effect.die("unused"),
    disconnect: () => Effect.void,
  });

  const layerDependencies = Layer.mergeAll(
    layerRemoteHttpClient((() =>
      Promise.resolve(
        Response.json(
          descriptorBody(options?.protocolVersion ?? 2, options?.environmentId ?? ENVIRONMENT_ID),
        ),
      )) satisfies typeof fetch),
    Layer.succeed(ConnectionProfileStore.ConnectionProfileStore, profileStore),
    Layer.succeed(ConnectionCredentialStore.ConnectionCredentialStore, credentialStore),
    Layer.succeed(
      ClientCapabilities.PrimaryEnvironmentAuth,
      ClientCapabilities.PrimaryEnvironmentAuth.of({
        bearerToken: Effect.succeed(Option.fromNullishOr(options?.primaryBearerToken)),
      }),
    ),
    Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, remote),
    Layer.succeed(ClientCapabilities.SshEnvironmentGateway, ssh),
  );

  return Effect.provide(
    ConnectionResolver.ConnectionResolver,
    ConnectionResolver.layer.pipe(Layer.provide(layerDependencies)),
  );
});

const PRIMARY_TARGET = new PrimaryConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Primary environment",
  ...ENDPOINT,
});

describe("ConnectionResolver", () => {
  it.effect("prepares a primary environment with its bearer session", () =>
    Effect.gen(function* () {
      const resolver = yield* makeResolver({ primaryBearerToken: "primary-bearer" });
      const prepared = yield* resolver.prepare(catalogEntry(PRIMARY_TARGET));
      expect(prepared.environmentId).toBe(ENVIRONMENT_ID);
      expect(prepared.httpAuthorization).toEqual({
        _tag: "Bearer",
        token: "primary-bearer",
      });
    }),
  );

  it.effect("blocks a primary environment without a credential", () =>
    Effect.gen(function* () {
      const resolver = yield* makeResolver();

      const error = yield* resolver
        .prepare(catalogEntry(PRIMARY_TARGET))
        .pipe(Effect.flip);
      expect(error._tag).toBe("ConnectionBlockedError");
      expect(error.reason).toBe("authentication");
    }),
  );

  it.effect("blocks a bearer environment whose credential is missing", () =>
    Effect.gen(function* () {
      const resolver = yield* makeResolver();

      const error = yield* resolver
        .prepare(catalogEntry(BEARER_TARGET, Option.some(BEARER_PROFILE)))
        .pipe(Effect.flip);
      expect(error._tag).toBe("ConnectionBlockedError");
      expect(error.reason).toBe("authentication");
      expect(error.detail).toContain(BEARER_TARGET.connectionId);
    }),
  );

  it.effect("blocks a bearer environment whose profile is missing", () =>
    Effect.gen(function* () {
      const resolver = yield* makeResolver();

      const error = yield* resolver
        .prepare(catalogEntry(BEARER_TARGET))
        .pipe(Effect.flip);
      expect(error._tag).toBe("ConnectionBlockedError");
      expect(error.reason).toBe("configuration");
    }),
  );

  it.effect("blocks an environment whose protocol version is incompatible", () =>
    Effect.gen(function* () {
      const resolver = yield* makeResolver({
        primaryBearerToken: "primary-bearer",
        protocolVersion: 99,
      });

      const error = yield* resolver
        .prepare(catalogEntry(PRIMARY_TARGET))
        .pipe(Effect.flip);
      expect(error._tag).toBe("ConnectionBlockedError");
      expect(error.reason).toBe("unsupported");
    }),
  );

  it.effect("blocks an environment that answers with a different identity", () =>
    Effect.gen(function* () {
      const resolver = yield* makeResolver({
        primaryBearerToken: "primary-bearer",
        environmentId: "another-environment",
      });

      const error = yield* resolver
        .prepare(catalogEntry(PRIMARY_TARGET))
        .pipe(Effect.flip);
      expect(error._tag).toBe("ConnectionBlockedError");
      expect(error.reason).toBe("configuration");
    }),
  );

  it.effect("keeps a transient authorization failure retryable", () =>
    Effect.gen(function* () {
      const resolver = yield* makeResolver({
        primaryBearerToken: "primary-bearer",
        authorizeBearer: () =>
          Effect.fail(
            new ConnectionTransientError({
              reason: "network",
              detail: "The environment did not answer.",
            }),
          ),
      });

      const error = yield* resolver
        .prepare(catalogEntry(PRIMARY_TARGET))
        .pipe(Effect.flip);
      expect(error._tag).toBe("ConnectionTransientError");
    }),
  );
});
