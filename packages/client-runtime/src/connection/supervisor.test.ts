/**
 * Vendored from T3 Code (`packages/client-runtime/src/connection/supervisor.test.ts`).
 *
 * Upstream: t3code @ 1688f965682d331da16a8c39f049592361f69c8d
 * (`v0.1.2-nightly.20261021.3473`).
 *
 * Divergences from upstream:
 * - The relay target and the relay route cases are gone: GitGui has no relay.
 * - Exercise the real driver and route scopes with a test resolver, silent
 *   HTTP checks and a session factory. Only readiness drives the handshake.
 * - Cover desktop SSH deadlines, cancellation, fallback and wakeups with
 *   the test clock and event-driven state waits.
 */
import { EnvironmentId } from "@gitgui/contracts/environment";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import * as ConnectionResolver from "./resolver.ts";
import { BearerConnectionProfile, SshConnectionProfile } from "./catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  SshConnectionTarget,
  type ConnectionAttemptError,
  type ConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import * as RpcSession from "../rpc/session.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const TARGET_ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.none(),
  enabled: true,
};

const PREPARED_CONNECTION: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: TARGET,
};

const TEST_RPC_CLIENT = {} as RpcSession.RpcSession["client"];

const LAN_TARGET = new BearerConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  connectionId: "bearer:lan",
});
const LAN_ROUTE: ConnectionRoute = {
  target: LAN_TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: LAN_TARGET.connectionId,
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "http://192.168.1.10:3773/",
      wsBaseUrl: "ws://192.168.1.10:3773/",
    }),
  ),
};
const LAN_ENTRY: ConnectionCatalogEntry = {
  ...LAN_ROUTE,
  credentialSourceId: LAN_TARGET.connectionId,
  alternateRoutes: [{ target: TARGET, profile: Option.none() }],
  enabled: true,
};
const SSH_TARGET = new SshConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  connectionId: "ssh:desk",
});
const SSH_ENTRY = {
  target: SSH_TARGET,
  profile: Option.some(new SshConnectionProfile({
    connectionId: SSH_TARGET.connectionId,
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    target: { alias: "desk", hostname: "desk.example.test" },
  })),
  enabled: true,
} satisfies ConnectionCatalogEntry;

function preparedFor(target: ConnectionTarget): PreparedConnection {
  return { ...PREPARED_CONNECTION, environmentId: target.environmentId, target };
}

function transient(message = "Connection failed.") {
  return new ConnectionTransientError({
    reason: "transport",
    detail: message,
  });
}

function blocked(message = "Authentication required.") {
  return new ConnectionBlockedError({
    reason: "authentication",
    detail: message,
  });
}

const awaitState = (
  state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>,
  predicate: (value: SupervisorConnectionState) => boolean,
) =>
  SubscriptionRef.changes(state).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const makeHarness = Effect.fn("TestConnectionHarness.make")(function* (options?: {
  readonly networkStatus?: NetworkStatus;
  readonly prepare?: (
    attempt: number,
    target: ConnectionTarget,
  ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
  readonly opening?: Effect.Effect<void, ConnectionAttemptError>;
  readonly ready?: Effect.Effect<void, ConnectionAttemptError>;
  readonly probe?: Effect.Effect<void, ConnectionAttemptError>;
}) {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>(
    options?.networkStatus ?? "online",
  );
  const prepareCount = yield* Ref.make(0);
  const sessionCount = yield* Ref.make(0);
  const releaseCount = yield* Ref.make(0);
  const routeChecks: string[] = [];
  const wakeups = yield* SubscriptionRef.make<{
    readonly sequence: number;
    readonly reason: ConnectionWakeups.ConnectionWakeup;
  }>({
    sequence: 0,
    reason: "application-active",
  });
  const closedSessions = yield* Ref.make<
    ReadonlyArray<Deferred.Deferred<never, ConnectionTransientError>>
  >([]);

  const connectivity = Connectivity.Connectivity.of({
    status: SubscriptionRef.get(networkStatus),
    changes: SubscriptionRef.changes(networkStatus),
  });

  const prepare = Effect.fn("TestResolver.prepare")(function* ({ target }: ConnectionCatalogEntry) {
    const attempt = yield* Ref.updateAndGet(prepareCount, (count) => count + 1);
    if (options?.prepare) {
      return yield* options.prepare(attempt, target);
    }
    return preparedFor(target);
  });

  const connect = Effect.fn("TestSessionFactory.connect")(function* () {
    if (options?.opening) yield* options.opening;
    yield* Ref.update(sessionCount, (count) => count + 1);
    const closed = yield* Deferred.make<never, ConnectionTransientError>();
    yield* Ref.update(closedSessions, (sessions) => [...sessions, closed]);

    return yield* Effect.acquireRelease(
      Effect.succeed({
        client: TEST_RPC_CLIENT,
        welcome: Effect.die("unused"),
        initialConfig: Effect.die("unused"),
        ready: options?.ready ?? Effect.void,
        probe: options?.probe ?? Effect.void,
        closed: Deferred.await(closed),
        pendingRequests: Effect.succeed(0),
        sequenceGaps: Stream.empty,
      } satisfies RpcSession.RpcSession),
      () => Ref.update(releaseCount, (count) => count + 1),
    );
  });

  const layerDependencies = Layer.mergeAll(
    Layer.succeed(Random.Random, {
      nextDoubleUnsafe: () => 1 - Number.EPSILON,
      nextIntUnsafe: () => 0,
    }),
    Layer.succeed(Connectivity.Connectivity, connectivity),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({
        changes: SubscriptionRef.changes(wakeups).pipe(
          Stream.drop(1),
          Stream.map((event) => event.reason),
        ),
      }),
    ),
    ConnectionDriver.layer.pipe(
      Layer.provide(Layer.mergeAll(
        Layer.succeed(ConnectionResolver.ConnectionResolver, { prepare }),
        Layer.succeed(RpcSession.RpcSessionFactory, { connect }),
        layerRemoteHttpClient(async (request) => {
          routeChecks.push(request instanceof Request ? request.url : request.toString());
          throw new Error("Unreachable route");
        }),
      )),
    ),
  );

  return {
    dependencies: layerDependencies,
    prepareCount,
    sessionCount,
    releaseCount,
    routeChecks,
    setNetworkStatus: (status: NetworkStatus) => SubscriptionRef.set(networkStatus, status),
    wake: (reason: ConnectionWakeups.ConnectionWakeup) =>
      SubscriptionRef.update(wakeups, (event) => ({
        sequence: event.sequence + 1,
        reason,
      })),
    closeLatestSession: Effect.fn("TestConnectionHarness.closeLatestSession")(function* (
      error = transient("Session closed."),
    ) {
      const sessions = yield* Ref.get(closedSessions);
      const latest = sessions.at(-1);
      if (latest) {
        yield* Deferred.fail(latest, error);
      }
    }),
  };
});

describe("EnvironmentSupervisor", () => {
  it.effect("does not attempt a connection until it is desired", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY).pipe(
        Effect.provide(harness.dependencies),
      );

      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("available");
      expect(yield* Ref.get(harness.prepareCount)).toBe(0);
    }),
  );

  it.effect("does not let the initial connect signal cancel the first attempt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY).pipe(
        Effect.provide(harness.dependencies),
      );

      yield* supervisor.connect;
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }),
  );

  it.effect("waits while offline and connects immediately when the network returns", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ networkStatus: "offline" });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "offline");
      expect(yield* Ref.get(harness.prepareCount)).toBe(0);

      yield* harness.setNetworkStatus("online");
      const ready = yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(ready).toMatchObject({
        desired: true,
        network: "online",
        attempt: 1,
        generation: 1,
        lastFailure: null,
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }),
  );

  it.effect("lets a saved SSH prompt use its desktop budget before opening RPC", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (_, target) => Effect.sleep("179 seconds").pipe(Effect.as(preparedFor(target))),
        ready: Effect.sleep("20 seconds"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(SSH_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* TestClock.adjust("20 seconds");
      yield* harness.wake("application-active");
      yield* TestClock.adjust("158 seconds");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(0);

      yield* TestClock.adjust("21 seconds");
      const ready = yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(ready.attempt).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("cancels a pending SSH prompt offline without spending a retry", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (attempt, target) => attempt === 1
          ? Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
            )
          : Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(SSH_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* Deferred.await(started);
      yield* harness.setNetworkStatus("offline");
      yield* Deferred.await(cancelled);
      yield* awaitState(supervisor.state, (state) => state.phase === "offline");
      yield* harness.setNetworkStatus("online");
      const ready = yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(ready).toMatchObject({ attempt: 1, generation: 1, lastFailure: null });
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }),
  );

  for (const stage of ["opening", "synchronizing"] as const) {
    it.effect(`times out stalled RPC ${stage} after a slow SSH acquisition`, () =>
      Effect.gen(function* () {
        const cancellations = yield* Ref.make(0);
        const harness = yield* makeHarness({
          prepare: (_, target) => Effect.sleep("20 seconds").pipe(Effect.as({
            ...preparedFor(target),
            onFailure: Ref.update(cancellations, (count) => count + 1),
          })),
          ...(stage === "opening" ? { opening: Effect.never } : { ready: Effect.never }),
        });
        const supervisor = yield* EnvironmentSupervisor.make(SSH_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* TestClock.adjust("20 seconds");
        yield* awaitState(supervisor.state, (state) => state.stage === stage);
        yield* TestClock.adjust(stage === "opening" ? "15 seconds" : "75 seconds");
        const failed = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
        expect(failed.lastFailure?.reason).toBe("timeout");
        expect(yield* Ref.get(cancellations)).toBe(1);
        expect(yield* Ref.get(harness.releaseCount)).toBe(stage === "opening" ? 0 : 1);
        expect(Option.isNone(yield* SubscriptionRef.get(supervisor.prepared))).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  }

  it.effect("keeps the normal setup deadline for a stalled direct connection", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ prepare: () => Effect.never });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* TestClock.adjust("15 seconds");
      const failed = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      expect(failed.lastFailure?.reason).toBe("timeout");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps the latest failure visible throughout the next connection attempt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(transient("The connection timed out.")) : Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      yield* TestClock.adjust("3 seconds");

      const retrying = yield* awaitState(
        supervisor.state,
        (state) =>
          state.phase === "connecting" && state.stage === "preparing" && state.attempt === 2,
      );
      expect(retrying).toMatchObject({
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "transport",
          message: "The connection timed out.",
        },
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("converts unexpected driver defects into retryable failures", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1
            ? Effect.die(new Error("Native transport defect."))
            : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const failed = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      expect(failed).toMatchObject({
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "transport",
          message: "Test environment connection failed unexpectedly.",
        },
      });

      yield* TestClock.adjust("3 seconds");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("explicit retry interrupts the current backoff", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(transient()) : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      yield* supervisor.retryNow;
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }),
  );

  it.effect("keeps cancelled SSH authentication idle through focus and network changes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(blocked()) : Effect.succeed(preparedFor(SSH_TARGET)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(SSH_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const blockedState = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "blocked",
      );
      expect(blockedState).toMatchObject({
        lastFailure: {
          _tag: "ConnectionBlockedError",
          reason: "authentication",
          message: "Authentication required.",
        },
      });

      yield* harness.wake("application-active");
      yield* harness.wake("application-active-probe");
      yield* harness.wake("application-active-reconnect");
      yield* harness.wake("network-changed");
      yield* harness.setNetworkStatus("offline");
      yield* awaitState(supervisor.state, (state) => state.network === "offline");
      yield* harness.setNetworkStatus("online");
      yield* awaitState(supervisor.state, (state) => state.network === "online");
      yield* TestClock.adjust("1 hour");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("blocked");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);

      yield* supervisor.retryNow;
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  for (const [entry, reason] of [[TARGET_ENTRY, "authentication"], [SSH_ENTRY, "permission"]] as const) {
    it.effect(`allows a changed credential to retry a ${reason} block`, () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          prepare: (attempt, target) => attempt === 1
            ? Effect.fail(new ConnectionBlockedError({ reason, detail: "Access declined" }))
            : Effect.succeed(preparedFor(target)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(entry, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "blocked");
        yield* harness.wake("application-active");
        yield* TestClock.adjust("1 minute");
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
        yield* harness.wake("credentials-changed");
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  }

  it.effect("probes a connected session on focus without reconnecting", () =>
    Effect.gen(function* () {
      const probed = yield* Deferred.make<void>();
      const harness = yield* makeHarness({ probe: Deferred.succeed(probed, undefined).pipe(Effect.asVoid) });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      yield* Deferred.await(probed);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }),
  );

  it.effect("honors disconnect while a foreground probe is stalled", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        probe: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      yield* Deferred.await(started);
      yield* supervisor.disconnect;
      const state = yield* awaitState(supervisor.state, (value) => value.phase === "available");
      expect(state).toMatchObject({ generation: 1, desired: false, lastFailure: null });
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }),
  );

  it.effect("blocks if only an HTTP route from an older pairing remains", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const remaining = {
        ...LAN_ROUTE,
        enabled: true,
        credentialSourceId: SSH_TARGET.connectionId,
      };
      const supervisor = yield* EnvironmentSupervisor.make(remaining, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      const blocked = yield* awaitState(supervisor.state, (state) => state.phase === "blocked");
      expect(blocked.lastFailure?.reason).toBe("configuration");
      expect(blocked.retryAt).toBeNull();
      const driver = yield* ConnectionDriver.ConnectionDriver.pipe(Effect.provide(harness.dependencies));
      expect(yield* driver.preflight(remaining, LAN_ROUTE)).toBe(false);
      expect(harness.routeChecks).toEqual([]);
      expect(yield* Ref.get(harness.prepareCount)).toBe(0);
      yield* driver.preflight(LAN_ENTRY, LAN_ROUTE);
      expect(harness.routeChecks).toHaveLength(1);
    }),
  );

  it.effect("retries a silent direct route without reopening a cancelled SSH prompt", () =>
    Effect.gen(function* () {
      const attempts: string[] = [];
      const harness = yield* makeHarness({
        prepare: (attempt, target) => {
          attempts.push(target._tag);
          if (target._tag === "SshConnectionTarget") return Effect.fail(blocked());
          return attempt === 2 ? Effect.never : Effect.succeed(preparedFor(target));
        },
      });
      const supervisor = yield* EnvironmentSupervisor.make({
        ...LAN_ENTRY,
        alternateRoutes: [SSH_ENTRY],
      }, { initiallyDesired: true }).pipe(Effect.provide(harness.dependencies));

      yield* TestClock.adjust("15 seconds");
      const failed = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      expect(failed.lastFailure?.reason).toBe("timeout");
      yield* TestClock.adjust("3 seconds");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(attempts).toEqual(["SshConnectionTarget", "BearerConnectionTarget", "BearerConnectionTarget"]);

      // The block also survives a healthy fallback generation and a foreground wakeup.
      yield* harness.closeLatestSession();
      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      yield* harness.wake("application-active");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected" && state.generation === 2);
      expect(attempts.slice(3)).toEqual(["BearerConnectionTarget"]);

      yield* harness.closeLatestSession();
      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      yield* supervisor.retryNow;
      yield* awaitState(supervisor.state, (state) => state.phase === "connected" && state.generation === 3);
      expect(attempts.slice(4)).toEqual(["SshConnectionTarget", "BearerConnectionTarget"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("isolates a blocked SSH route from a second environment with the same route ID", () =>
    Effect.gen(function* () {
      const other = EnvironmentId.make("environment-2");
      const harness = yield* makeHarness({
        prepare: (_, target) => target.environmentId === other
          ? Effect.succeed(preparedFor(target))
          : Effect.fail(blocked()),
      });
      const first = yield* EnvironmentSupervisor.make(SSH_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(first.state, (state) => state.phase === "blocked");
      const second = yield* EnvironmentSupervisor.make({
        ...SSH_ENTRY,
        target: new SshConnectionTarget({ ...SSH_TARGET, environmentId: other }),
        profile: Option.some(new SshConnectionProfile({
          ...Option.getOrThrow(SSH_ENTRY.profile),
          environmentId: other,
          target: { alias: "second", hostname: "second.example.test" },
        })),
      }, { initiallyDesired: true }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(second.state, (state) => state.phase === "connected");
      yield* first.disconnect;
      yield* awaitState(first.state, (state) => state.phase === "available");
      expect((yield* SubscriptionRef.get(second.state)).phase).toBe("connected");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }),
  );

  for (const [pass, entry] of [
    ["first", { ...LAN_ENTRY, alternateRoutes: [SSH_ENTRY] }],
    ["silent", LAN_ENTRY],
  ] as const) {
    it.effect(`stops on an incompatible server in the ${pass} pass and releases its session`, () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          ready: Effect.fail(new ConnectionBlockedError({ reason: "unsupported", detail: "Upgrade" })),
        });
        const supervisor = yield* EnvironmentSupervisor.make(entry, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        const failure = yield* awaitState(supervisor.state, (state) => state.phase === "blocked");
        expect(failure.lastFailure?.reason).toBe("unsupported");
        yield* harness.wake("credentials-changed");
        yield* TestClock.adjust("1 minute");
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  }

  it.effect("replaces a closed session and advances the generation", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const first = yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(first.generation).toBe(1);

      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.prepared))).toBe(true);

      yield* TestClock.adjust("3 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(Option.isSome(yield* SubscriptionRef.get(supervisor.prepared))).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("falls back to the next route when the first route cannot answer", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (_attempt, target) =>
          target._tag === "BearerConnectionTarget"
            ? Effect.fail(transient("The LAN address did not answer."))
            : Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }),
  );
});
