/**
 * Vendored from T3 Code (`packages/client-runtime/src/connection/registry.test.ts`).
 *
 * Upstream: t3code @ 1688f965682d331da16a8c39f049592361f69c8d
 * (`v0.1.2-nightly.20261021.3473`).
 *
 * Divergences from upstream:
 * - GitGui has no relay, so the relay removal and GitHub routing trust cases
 *   are gone.
 * - GitGui keys a credential by its environment, not by its connection.
 * - GitGui tests interrupted SSH activation, explicit compatibility retry,
 *   startup, and replacement with a scoped driver and shared bearer fixture.
 * - Durable credential and cleanup checks live in removal.test.ts.
 */
import { EnvironmentId } from "@gitgui/contracts/environment";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { MaxOpsBeforeYield } from "effect/Scheduler";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Stream from "effect/Stream";

import * as EnvironmentRegistry from "./registry.ts";
import { EnvironmentSupervisor } from "./supervisor.ts";
import { ENVIRONMENT_ID, ENDPOINT, BEARER_TARGET, BEARER_PROFILE } from "./bearer.test-fixture.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  BearerConnectionCredential,
  BearerConnectionRegistration,
  PrimaryConnectionRegistration,
  type ConnectionRegistration,
} from "./catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type ConnectionTarget,
  type PersistedConnectionTarget,
} from "./model.ts";

const OTHER_ENVIRONMENT_ID = EnvironmentId.make("environment-2");
const BEARER_REGISTRATION = new BearerConnectionRegistration({
  target: BEARER_TARGET,
  profile: BEARER_PROFILE,
  credential: new BearerConnectionCredential({ token: "bearer-token" }),
});

const PRIMARY_TARGET = new PrimaryConnectionTarget({
  environmentId: OTHER_ENVIRONMENT_ID,
  label: "Primary",
  httpBaseUrl: ENDPOINT.httpBaseUrl,
  wsBaseUrl: ENDPOINT.wsBaseUrl,
});

const makeDependencies = Effect.fn("TestConnectionRegistry.makeDependencies")(function* (options?: {
  readonly targets?: ReadonlyArray<ConnectionTarget>;
  readonly disabled?: ReadonlyArray<EnvironmentId>;
  readonly interruptOnEnable?: boolean;
  readonly connect?: ConnectionDriver.ConnectionDriver["Service"]["connect"];
}) {
  const targets = [...(options?.targets ?? [])];
  const disabled = new Set<EnvironmentId>(options?.disabled ?? []);
  const registrations = new Map<string, ConnectionRegistration>();
  const routes = new Map<string, ReadonlyArray<PersistedConnectionTarget>>();

  const targetStore = Persistence.ConnectionTargetStore.of({
    list: Effect.succeed(targets),
    listDisabled: Effect.succeed([...disabled]),
    listCredentialSources: Effect.succeed(new Map<EnvironmentId, string>()),
  });
  const registrationStore = Persistence.ConnectionRegistrationStore.of({
    register: (registration, persistedRoutes, options) =>
      Effect.sync(() => {
        registrations.set(registration.target.environmentId, registration);
        routes.set(registration.target.environmentId, persistedRoutes);
        if (options?.enabled === false) disabled.add(registration.target.environmentId);
        else disabled.delete(registration.target.environmentId);
      }),
    setRoutes: (environmentId, persistedRoutes) =>
      Effect.sync(() => void routes.set(environmentId, persistedRoutes)),
    remove: (environmentId) =>
      Effect.sync(() => {
        registrations.delete(environmentId);
        routes.delete(environmentId);
      }),
    setEnabled: (environmentId, enabled) =>
      Effect.withFiber((fiber) => Effect.sync(() => {
        if (enabled) {
          disabled.delete(environmentId);
          if (options?.interruptOnEnable) fiber.interruptUnsafe();
        } else {
          disabled.add(environmentId);
        }
      })),
  });
  const emptyStore = {
    get: () => Effect.succeed(Option.none()),
    put: () => Effect.void,
    remove: () => Effect.void,
  };
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(Persistence.ConnectionTargetStore, targetStore),
    Layer.succeed(Persistence.ConnectionRegistrationStore, registrationStore),
    Layer.succeed(ConnectionCredentialStore.ConnectionCredentialStore, emptyStore),
    Layer.succeed(ConnectionProfileStore.ConnectionProfileStore, emptyStore),
    Layer.succeed(Connectivity.Connectivity, {
      status: Effect.succeed("online" as const),
      changes: Stream.never,
    }),
    Layer.succeed(ConnectionWakeups.ConnectionWakeups, { changes: Stream.never }),
    Layer.succeed(ConnectionDriver.ConnectionDriver, {
      connect: options?.connect ?? (() =>
        Effect.fail(new ConnectionTransientError({ reason: "transport", detail: "Not used." }))),
      preflight: () => Effect.succeed(false),
    }),
    Layer.succeed(
      ClientCapabilities.SshEnvironmentGateway,
      ClientCapabilities.SshEnvironmentGateway.of({
        prepare: () => Effect.die("unused"),
        disconnect: () => Effect.void,
      }),
    ),
  );

  const registry = yield* EnvironmentRegistry.make.pipe(Effect.provide(layerDependencies));
  return { registry, registrations, routes, disabled };
});

const incompatible = new ConnectionBlockedError({
  reason: "unsupported",
  detail: "Server update required.",
  serverUpdateRequired: true,
});

const rejectFirstHandshake = () => {
  const attempts: ConnectionTarget[] = [];
  const connect: ConnectionDriver.ConnectionDriver["Service"]["connect"] = ({ target }) =>
    Effect.gen(function* () {
      attempts.push(target);
      if (attempts.length === 1) return yield* incompatible;
      return {
        prepared: {
          target, environmentId: target.environmentId, label: target.label,
          httpBaseUrl: ENDPOINT.httpBaseUrl, socketUrl: ENDPOINT.wsBaseUrl, httpAuthorization: null,
        },
        session: {
          ready: Effect.void, probe: Effect.void, closed: Effect.never,
          welcome: Effect.never, initialConfig: Effect.never, pendingRequests: Effect.succeed(0),
          sequenceGaps: Stream.never, client: { call: () => Effect.never, events: Stream.never },
        },
      };
    });
  return { attempts, connect };
};

const awaitRejection = (registry: EnvironmentRegistry.EnvironmentRegistry["Service"], id: EnvironmentId) =>
  SubscriptionRef.changes(registry.entries).pipe(
    Stream.filter((entries) => entries.get(id)?.unsupportedReason !== undefined),
    Stream.take(1),
    Stream.runDrain,
  );

const awaitConnection = (registry: EnvironmentRegistry.EnvironmentRegistry["Service"], id: EnvironmentId) =>
  registry.stateChanges(id).pipe(
    Stream.filter((state) => state.phase === "connected"),
    Stream.take(1),
    Stream.runDrain,
  );

describe("EnvironmentRegistry", () => {
  it.effect("completes activation and handoff when interruption arrives during durable enable", () => Effect.gen(function* () {
    const harness = yield* makeDependencies({ interruptOnEnable: true });
    const { registry } = harness;
    let handedOff = false;
    const registering = yield* Effect.forkChild(registry.register(BEARER_REGISTRATION, { beforeActivate: Effect.void,
      onCommitted: Effect.sync(() => { handedOff = true; }),
    }));
    expect(Exit.hasInterrupts(yield* Fiber.await(registering))).toBe(true);
    expect(handedOff).toBe(true);
    expect(harness.disabled.has(ENVIRONMENT_ID)).toBe(false);
    expect((yield* SubscriptionRef.get(registry.entries)).get(ENVIRONMENT_ID)?.enabled).toBe(true);
  }));

  it.effect("stages a new environment disabled before claim, retaining recoverable state on failure", () => Effect.gen(function* () {
    const harness = yield* makeDependencies();
    const { registry } = harness;
    let claims = 0;
    const claim = Effect.sync(() => {
      claims++;
      expect(harness.registrations.has(ENVIRONMENT_ID)).toBe(true);
      expect(harness.disabled.has(ENVIRONMENT_ID)).toBe(true);
    }).pipe(Effect.andThen(Effect.fail(new ConnectionBlockedError({ reason: "configuration", detail: "claim rejected" }))));
    const failure = yield* registry.register(BEARER_REGISTRATION, { beforeActivate: claim }).pipe(Effect.flip);
    expect(failure).toMatchObject({ detail: "claim rejected" });
    expect(claims).toBe(1);
    expect(harness.disabled.has(ENVIRONMENT_ID)).toBe(true);
    expect((yield* SubscriptionRef.get(registry.entries)).get(ENVIRONMENT_ID)?.enabled).toBe(false);
    yield* registry.register(BEARER_REGISTRATION, { beforeActivate: Effect.void });
    expect(harness.disabled.has(ENVIRONMENT_ID)).toBe(false);
    expect((yield* SubscriptionRef.get(registry.entries)).get(ENVIRONMENT_ID)?.enabled).toBe(true);
  }));

  it.effect("keeps only registered environments and removes their saved routes", () =>
    Effect.gen(function* () {
      const { registry, registrations, routes } = yield* makeDependencies();
      expect((yield* SubscriptionRef.get(registry.entries)).size).toBe(0);
      const registered = yield* registry.register(BEARER_REGISTRATION);
      expect(registered).toBe(true);

      const error = yield* registry.state(OTHER_ENVIRONMENT_ID).pipe(Effect.flip);
      expect(error).toBeInstanceOf(EnvironmentRegistry.EnvironmentNotRegisteredError);
      const entries = yield* SubscriptionRef.get(registry.entries);
      expect([...entries.keys()]).toEqual([ENVIRONMENT_ID]);
      expect(registrations.get(ENVIRONMENT_ID)).toBeDefined();
      expect(routes.get(ENVIRONMENT_ID)).toEqual([BEARER_TARGET]);

      yield* registry.remove(ENVIRONMENT_ID);
      expect((yield* SubscriptionRef.get(registry.entries)).size).toBe(0);
      expect(registrations.has(ENVIRONMENT_ID)).toBe(false);
      expect(routes.has(ENVIRONMENT_ID)).toBe(false);
    }),
  );

  it.effect("keeps a platform-managed environment out of removal", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeDependencies();

      yield* registry.registerPlatform(new PrimaryConnectionRegistration({ target: PRIMARY_TARGET }));

      const entries = yield* SubscriptionRef.get(registry.entries);
      expect(entries.has(OTHER_ENVIRONMENT_ID)).toBe(true);

      const error = yield* registry.remove(OTHER_ENVIRONMENT_ID).pipe(Effect.flip);
      expect(error._tag).toBe("PlatformEnvironmentRemovalError");
      expect((yield* SubscriptionRef.get(registry.entries)).has(OTHER_ENVIRONMENT_ID)).toBe(true);
    }),
  );

  it.effect("starts the enabled persisted peer without connecting its disabled neighbor", () =>
    Effect.gen(function* () {
      const peer = new BearerConnectionTarget({
        ...BEARER_TARGET, environmentId: OTHER_ENVIRONMENT_ID, connectionId: "bearer:other",
      });
      const attempted = yield* Deferred.make<ConnectionTarget>();
      const { registry } = yield* makeDependencies({
        targets: [BEARER_TARGET, peer],
        disabled: [ENVIRONMENT_ID],
        connect: ({ target }) => Deferred.succeed(attempted, target).pipe(Effect.andThen(Effect.never)),
      });
      expect(yield* Deferred.isDone(attempted)).toBe(false);
      yield* registry.start;
      expect(yield* Deferred.await(attempted)).toEqual(peer);
      const entries = yield* SubscriptionRef.get(registry.entries);
      expect(entries.get(ENVIRONMENT_ID)?.enabled).toBe(false);
    }),
  );

  it.effect("retries an enabled incompatible environment on its existing supervisor", () =>
    Effect.gen(function* () {
      const driver = rejectFirstHandshake();
      const { registry, disabled } = yield* makeDependencies(driver);
      yield* registry.register(BEARER_REGISTRATION);
      yield* awaitRejection(registry, ENVIRONMENT_ID);
      const original = yield* registry.run(ENVIRONMENT_ID, EnvironmentSupervisor);
      expect((yield* SubscriptionRef.get(registry.entries)).get(ENVIRONMENT_ID)).toMatchObject({
        enabled: true, unsupportedReason: incompatible.message, serverUpdateRequired: true,
      });
      expect(driver.attempts).toHaveLength(1);
      yield* registry.retryNow(ENVIRONMENT_ID);
      yield* awaitConnection(registry, ENVIRONMENT_ID);
      expect(driver.attempts).toHaveLength(2);
      expect(yield* registry.run(ENVIRONMENT_ID, EnvironmentSupervisor)).toBe(original);
      const entry = (yield* SubscriptionRef.get(registry.entries)).get(ENVIRONMENT_ID);
      expect(entry?.enabled).toBe(true);
      expect(entry).not.toHaveProperty("unsupportedReason");
      expect(entry).not.toHaveProperty("serverUpdateRequired");
      expect(disabled.size).toBe(0);
    }),
  );

  it.effect("does not undo a disabled environment's compatibility pause on retry", () =>
    Effect.gen(function* () {
      const driver = rejectFirstHandshake();
      const { registry } = yield* makeDependencies(driver);
      yield* registry.register(BEARER_REGISTRATION);
      yield* awaitRejection(registry, ENVIRONMENT_ID);
      yield* registry.setEnabled(ENVIRONMENT_ID, false);
      yield* registry.retryNow(ENVIRONMENT_ID);
      expect((yield* SubscriptionRef.get(registry.entries)).get(ENVIRONMENT_ID)).toMatchObject({
        enabled: false, unsupportedReason: incompatible.message, serverUpdateRequired: true,
      });
      expect(driver.attempts).toHaveLength(1);
    }),
  );

  it.effect("keeps a compatibility verdict on rename and retries a replacement primary endpoint", () =>
    Effect.gen(function* () {
      const driver = rejectFirstHandshake();
      const { registry } = yield* makeDependencies(driver);
      const primary = new PrimaryConnectionRegistration({ target: PRIMARY_TARGET });
      yield* registry.registerPlatform(primary);
      yield* awaitRejection(registry, OTHER_ENVIRONMENT_ID);
      yield* registry.reconcilePlatform([primary]);
      yield* registry.registerPlatform(new PrimaryConnectionRegistration({
        target: new PrimaryConnectionTarget({ ...PRIMARY_TARGET, label: "Renamed" }),
      }));
      expect((yield* SubscriptionRef.get(registry.entries)).get(OTHER_ENVIRONMENT_ID)).toMatchObject({
        enabled: true, unsupportedReason: incompatible.message, serverUpdateRequired: true,
      });
      expect(yield* registry.state(OTHER_ENVIRONMENT_ID)).toMatchObject({ desired: false, phase: "available" });
      expect(driver.attempts).toHaveLength(1);

      const restarted = new PrimaryConnectionTarget({
        ...PRIMARY_TARGET, httpBaseUrl: "https://environment.example.test:5000",
        wsBaseUrl: "wss://environment.example.test:5000",
      });
      yield* registry.reconcilePlatform([new PrimaryConnectionRegistration({ target: restarted })]);
      yield* awaitConnection(registry, OTHER_ENVIRONMENT_ID);
      expect(driver.attempts).toEqual([PRIMARY_TARGET, restarted]);
      expect((yield* SubscriptionRef.get(registry.entries)).get(OTHER_ENVIRONMENT_ID)?.unsupportedReason).toBeUndefined();
    }),
  );

  it.effect("follows replacement while another environment starts and closes each attempt once", () =>
    Effect.gen(function* () {
      const attempts: EnvironmentId[] = [];
      const released: EnvironmentId[] = [];
      yield* Effect.scoped(Effect.gen(function* () {
        const firstAttempt = yield* Deferred.make<void>();
        const allStarted = yield* Deferred.make<void>();
        const { registry } = yield* makeDependencies({
          connect: ({ target }) => Effect.gen(function* () {
            attempts.push(target.environmentId);
            yield* Effect.addFinalizer(() => Effect.sync(() => { released.push(target.environmentId); }));
            yield* Deferred.succeed(firstAttempt, undefined);
            if (attempts.length === 3) yield* Deferred.succeed(allStarted, undefined);
            return yield* Effect.never;
          }),
        });
        yield* registry.register(BEARER_REGISTRATION);
        yield* Deferred.await(firstAttempt);
        const following = yield* Deferred.make<void>();
        const watched = yield* Effect.forkChild(registry.followStream(
          ENVIRONMENT_ID, Stream.fromEffect(EnvironmentSupervisor),
        ).pipe(
          Stream.tap(() => Deferred.succeed(following, undefined)),
          Stream.take(2),
          Stream.runCollect,
        ));
        yield* Deferred.await(following);
        const [, peer] = yield* Effect.all([
          registry.register(BEARER_REGISTRATION),
          registry.registerPlatform(new PrimaryConnectionRegistration({ target: PRIMARY_TARGET })).pipe(
            Effect.andThen(registry.run(OTHER_ENVIRONMENT_ID, EnvironmentSupervisor)),
          ),
        ], { concurrency: "unbounded" }).pipe(Effect.provideService(MaxOpsBeforeYield, 8));
        const [old, replacement] = yield* Fiber.join(watched);
        expect(replacement).not.toBe(old);
        expect(yield* registry.run(ENVIRONMENT_ID, EnvironmentSupervisor)).toBe(replacement);
        expect(yield* registry.run(OTHER_ENVIRONMENT_ID, EnvironmentSupervisor)).toBe(peer);
        yield* Deferred.await(allStarted);
        expect(released).toEqual([ENVIRONMENT_ID]);
      }));
      expect(attempts.sort()).toEqual([ENVIRONMENT_ID, ENVIRONMENT_ID, OTHER_ENVIRONMENT_ID]);
      expect(released.sort()).toEqual(attempts);
    }),
  );
});
