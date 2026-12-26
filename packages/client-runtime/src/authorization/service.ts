/**
 * Vendored from T3 Code (`packages/client-runtime/src/authorization/service.ts`).
 *
 * Upstream: t3code @ 1688f965682d331da16a8c39f049592361f69c8d
 * (`v0.1.2-nightly.20261021.3473`).
 *
 * Divergences from upstream:
 * - GitGui has no DPoP and no relay, so the access-token renewal path, the
 *   token store, the cloud session, and the relay client are gone. Only the
 *   bearer authorization path remains.
 * - Every attempt checks fresh endpoint identity and GitGui's fixed protocol
 *   before sending a bearer. The resolver can reuse this descriptor only for
 *   the current attempt, since another host can take over a saved address.
 * - Each bearer preparation reads the authenticated session and retains only
 *   its granted scopes for the resulting RPC session (never a cached grant).
 *   The scope read bypasses the browser's HTTP cache.
 */
import type {
  ClientConnectionMethod,
  EnvironmentId,
  EnvironmentDescriptor,
} from "@gitgui/contracts/environment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import {
  fetchRemoteSessionState,
  resolveRemoteWebSocketConnectionUrl,
} from "./remote.ts";
import { protocolCompatibilityError } from "../connection/compatibility.ts";
import {
  environmentMismatchError,
  mapRemoteEnvironmentError,
} from "../connection/errors.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type PreparedHttpAuthorization,
} from "../connection/model.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";

export interface AuthorizedRemoteEnvironment {
  readonly descriptor?: EnvironmentDescriptor;
  readonly sessionScopes?: readonly string[];
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly socketUrl: string;
  readonly httpAuthorization: PreparedHttpAuthorization;
}

export class RemoteEnvironmentAuthorization extends Context.Service<
  RemoteEnvironmentAuthorization,
  {
    readonly authorizeBearer: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly bearerToken: string;
      readonly connectionMethod: ClientConnectionMethod;
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
  }
>()("@gitgui/client-runtime/authorization/service/RemoteEnvironmentAuthorization") {}

export const make = Effect.gen(function* () {
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const httpClient = yield* HttpClient.HttpClient;

  /**
   * A saved LAN address can belong to another machine on a different network,
   * so the descriptor must confirm the environment before a credential is
   * spent on it.
   */
  const verifyDirectEndpoint = Effect.fn("clientRuntime.connection.remote.verifyDirectEndpoint")(
    function* (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly connectionMethod: ClientConnectionMethod;
    }) {
      const descriptor = yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl: input.httpBaseUrl }).pipe(
        Effect.mapError((error) => mapRemoteEnvironmentError(error, input.connectionMethod)),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      if (descriptor.environmentId !== input.expectedEnvironmentId) {
        return yield* environmentMismatchError({
          expected: input.expectedEnvironmentId,
          actual: descriptor.environmentId,
        });
      }
      const incompatible = protocolCompatibilityError(descriptor);
      if (incompatible !== null) return yield* incompatible;
      return descriptor;
    },
  );

  const authorizeBearer = Effect.fn("clientRuntime.connection.remote.authorizeBearer")(
    function* (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly bearerToken: string;
      readonly connectionMethod: ClientConnectionMethod;
    }) {
      const descriptor = yield* verifyDirectEndpoint(input);
      const session = yield* fetchRemoteSessionState({
        httpBaseUrl: input.httpBaseUrl,
        bearerToken: input.bearerToken,
      }).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
        Effect.mapError(mapRemoteEnvironmentError),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      if (session.environmentId !== input.expectedEnvironmentId) {
        return yield* environmentMismatchError({ expected: input.expectedEnvironmentId, actual: session.environmentId });
      }
      const socketUrl = yield* resolveRemoteWebSocketConnectionUrl({
        wsBaseUrl: input.wsBaseUrl,
        httpBaseUrl: input.httpBaseUrl,
        bearerToken: input.bearerToken,
        clientMetadata: presentation.metadata,
        connectionMethod: input.connectionMethod,
      }).pipe(
        Effect.mapError(mapRemoteEnvironmentError),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      return {
        descriptor,
        sessionScopes: Object.freeze([...session.scopes]),
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        httpBaseUrl: input.httpBaseUrl,
        socketUrl,
        httpAuthorization: {
          _tag: "Bearer" as const,
          token: input.bearerToken,
        },
      };
    },
  );

  return RemoteEnvironmentAuthorization.of({ authorizeBearer });
});

export const layer = Layer.effect(RemoteEnvironmentAuthorization, make);

/** A bearer credential the environment rejected is not worth retrying. */
export const isBlockedAuthorizationError = (
  error: ConnectionAttemptError,
): error is ConnectionBlockedError => error._tag === "ConnectionBlockedError";

/** A transient authorization failure may succeed on the next attempt. */
export const isTransientAuthorizationError = (
  error: ConnectionAttemptError,
): error is ConnectionTransientError => error._tag === "ConnectionTransientError";
