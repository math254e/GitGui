/**
 * Vendored from T3 Code (`packages/client-runtime/src/connection/driver.ts`).
 *
 * Upstream: t3code @ 1688f965682d331da16a8c39f049592361f69c8d
 * (`v0.1.2-nightly.20261021.3473`).
 *
 * Divergences from upstream:
 * - GitGui checks its fixed protocol and descriptor routes instead of T3 orchestration.
 * - Route checks stay private and are forked together for TypeScript inference.
 *   Preflight uses the current credential source. A catalog with no permitted
 *   routes blocks until its configuration changes.
 * - Both route passes share the incompatibility stop and report blocked
 *   interactive routes to the supervisor before trying alternatives.
 * - Deadlines apply per route. Desktop bounds SSH preparation and claim
 *   independently of the socket and RPC readiness deadlines.
 * - Provisional SSH acquisition finalizers span the RPC handshake. onReady
 *   claims ownership only after the session is responsive.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import type {
  ConnectionAttemptError,
  ConnectionAttemptStage,
  PreparedConnection,
} from "./model.ts";
import { ConnectionBlockedError, ConnectionTransientError } from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";
import {
  connectionRoutes,
  routeEntry,
  routeHttpBaseUrl,
  sendsTokenInClear,
  usableRoutes,
} from "./routes.ts";
import * as RpcSession from "../rpc/session.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";

export type ConnectionDriverProgress =
  | {
      readonly stage: "preparing";
    }
  | {
      readonly stage: Exclude<ConnectionAttemptStage, "preparing">;
      readonly prepared: PreparedConnection;
    };

export interface EnvironmentConnectionLease {
  readonly prepared: PreparedConnection;
  readonly session: RpcSession.RpcSession;
}

export type RouteCheck = "answered" | "silent" | "unchecked";

const ROUTE_CHECK_TIMEOUT_MS = 2_500;
const SETUP_TIMEOUT = "15 seconds";
const SYNCHRONIZATION_TIMEOUT = "75 seconds";

type ReportBlockedRoute = (route: ConnectionRoute, error: ConnectionBlockedError) => void;

export class ConnectionDriver extends Context.Service<
  ConnectionDriver,
  {
    readonly connect: (
      entry: ConnectionCatalogEntry,
      reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
      reportBlocked: ReportBlockedRoute,
    ) => Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope>;
    readonly preflight: (
      entry: ConnectionCatalogEntry,
      route: ConnectionRoute,
    ) => Effect.Effect<boolean>;
  }
>()("@gitgui/client-runtime/connection/driver/ConnectionDriver") {}

export const connectOverRoutes = Effect.fn("ConnectionDriver.connectOverRoutes")(function* <R>(
  entry: ConnectionCatalogEntry,
  checkRoute: (route: ConnectionRoute) => Effect.Effect<RouteCheck>,
  connectRoute: (
    route: ConnectionRoute,
  ) => Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, R | Scope.Scope>,
  reportBlocked: ReportBlockedRoute,
) {
  const routes = usableRoutes(entry);
  // The route checks are forked in one block: a `yield*` inside a conditional
  // expression cannot be typed by the compiler.
  const checks: ReadonlyArray<Fiber.Fiber<RouteCheck>> = yield* Effect.gen(function* () {
    if (routes.length === 1) return [];
    return yield* Effect.forEach(routes, (route) => Effect.forkChild(checkRoute(route)));
  });
  const attemptScope = yield* Scope.Scope;
  let transient: ConnectionAttemptError | undefined;
  let blocked: ConnectionAttemptError | undefined;
  // Each route gets its own scope so a half-open session closes before the next try.
  const attempt = Effect.fnUntraced(function* (route: ConnectionRoute) {
    const routeScope = yield* Scope.fork(attemptScope);
    const result = yield* connectRoute(route).pipe(
      Scope.provide(routeScope),
      Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(routeScope, exit))),
      Effect.result,
    );
    if (result._tag === "Failure") {
      // An incompatible server is the same server on every route.
      if (result.failure.reason === "unsupported") return yield* result.failure;
      if (result.failure._tag === "ConnectionTransientError") {
        transient ??= result.failure;
      } else {
        reportBlocked(route, result.failure);
        blocked ??= result.failure;
      }
    }
    return result;
  });
  const silent: Array<ConnectionRoute> = [];
  for (const [index, route] of routes.entries()) {
    const check = checks.length === 0 ? "unchecked" : yield* Fiber.join(checks[index]!);
    if (check === "silent") {
      silent.push(route);
      continue;
    }
    const result = yield* attempt(route);
    if (result._tag === "Success") return result.success;
  }
  for (const route of silent) {
    const result = yield* attempt(route);
    if (result._tag === "Success") return result.success;
  }
  return yield* (
    transient ??
      blocked ??
      // No route was eligible to use the current pairing.
      new ConnectionBlockedError({
        reason: "configuration",
        detail: `No saved route can safely use the credential for ${entry.target.label}. Add or pair a route again.`,
      })
  );
});

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const resolver = yield* ConnectionResolver.ConnectionResolver;
  const sessions = yield* RpcSession.RpcSessionFactory;
  const httpClient = yield* HttpClient.HttpClient;

  const checkRoute = (entry: ConnectionCatalogEntry, route: ConnectionRoute) => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl === null) return Effect.succeed<RouteCheck>("unchecked");
    // The descriptor is public, so this sends no credential to whatever
    // answers at a saved LAN address on a different network.
    return fetchRemoteEnvironmentDescriptor({
      httpBaseUrl,
      timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
    }).pipe(
      Effect.map((descriptor): RouteCheck =>
        descriptor.environmentId === entry.target.environmentId ? "answered" : "silent",
      ),
      Effect.orElseSucceed((): RouteCheck => "silent"),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.withSpan("ConnectionDriver.checkRoute", {
        attributes: { "connection.target.kind": route.target._tag },
      }),
    );
  };

  const connect = Effect.fn("ConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
    reportBlocked: ReportBlockedRoute,
  ) {
    const target = entry.target;
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
      "connection.route.count": connectionRoutes(entry).length,
    });
    const timeout = () =>
      Effect.fail(
        new ConnectionTransientError({
          reason: "timeout",
          detail: `${target.label} did not respond during connection setup.`,
        }),
      );
    const open = Effect.fnUntraced(function* (prepared: PreparedConnection) {
      yield* reportProgress({ stage: "opening", prepared });
      const session = yield* sessions.connect(prepared);
      return { prepared, session };
    });
    yield* reportProgress({ stage: "preparing" });
    return yield* connectOverRoutes(
      entry,
      (route) => checkRoute(entry, route),
      Effect.fnUntraced(function* (
        route,
      ): Effect.fn.Return<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope> {
        let ready = false;
        const prepare = Effect.uninterruptibleMask((restore) =>
          restore(resolver.prepare(routeEntry(entry, route))).pipe(
            Effect.tap((acquired) =>
              Effect.addFinalizer(() => ready ? Effect.void : (acquired.onFailure ?? Effect.void)),
            ),
          ),
        );
        // A saved SSH acquisition can wait for native trust and password prompts.
        // Only start its setup clock once the forwarded endpoint is available.
        const opening =
          route.target._tag === "SshConnectionTarget"
            ? open(yield* prepare)
            : prepare.pipe(Effect.flatMap(open));
        const { prepared, session } = yield* opening.pipe(
          Effect.timeoutOrElse({ duration: SETUP_TIMEOUT, orElse: timeout }),
        );
        yield* reportProgress({ stage: "synchronizing", prepared });
        yield* session.ready.pipe(
          Effect.timeoutOrElse({ duration: SYNCHRONIZATION_TIMEOUT, orElse: timeout }),
        );
        if (prepared.onReady !== undefined) yield* prepared.onReady;
        ready = true;
        return { prepared, session } satisfies EnvironmentConnectionLease;
      }),
      reportBlocked,
    );
  });

  const preflight = (entry: ConnectionCatalogEntry, route: ConnectionRoute) =>
    (sendsTokenInClear(connectionRoutes(entry), route, undefined, entry.credentialSourceId)
      ? Effect.succeed("silent" as const)
      : checkRoute(entry, route)
    ).pipe(
      Effect.flatMap((check) =>
        check === "answered"
          ? Effect.scoped(resolver.prepare(routeEntry(entry, route))).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            )
          : Effect.succeed(false),
      ),
      Effect.withSpan("ConnectionDriver.preflight"),
    );

  return ConnectionDriver.of({ connect, preflight });
});

export const layer = Layer.effect(ConnectionDriver, make);
