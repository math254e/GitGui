import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@gitgui/contracts/environment";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  BearerConnectionCredential, BearerConnectionProfile, BearerConnectionRegistration,
  PrimaryConnectionRegistration, SshConnectionProfile, SshConnectionRegistration,
} from "./catalog.ts";
import {
  BearerConnectionTarget, ConnectionBlockedError, ConnectionTransientError,
  PrimaryConnectionTarget, SshConnectionTarget,
} from "./model.ts";
import { connectionRouteId, connectionRoutes, usableRoutes } from "./routes.ts";
import { EnvironmentSupervisor } from "./supervisor.ts";
import * as Registry from "./registry.ts";
import * as Driver from "./driver.ts";
import * as Connectivity from "./connectivity.ts";
import * as Wakeups from "./wakeups.ts";
import { SshEnvironmentGateway } from "../platform/capabilities.ts";
import { EnvironmentOwnedDataCleanup } from "../platform/persistence.ts";
import { layerConnectionPersistence, makeProfileStore, makeRegistrationStore } from "../platform/catalog.ts";
import { Backend } from "../platform/catalog-backend.test-support.ts";

const id = EnvironmentId.make("removed");
const registration = (environmentId = id, token = "old", connectionId = `ssh:${environmentId}`) => new SshConnectionRegistration({
  target: new SshConnectionTarget({ environmentId, connectionId, label: environmentId }),
  profile: new SshConnectionProfile({ environmentId, connectionId, label: environmentId,
    target: { alias: environmentId, hostname: environmentId, remoteDataDirectory: `/state/${environmentId}` } }),
  credential: new BearerConnectionCredential({ token }),
});

const primary = (environmentId = id) => new PrimaryConnectionRegistration({
  target: new PrimaryConnectionTarget({
    environmentId, label: "Primary", httpBaseUrl: "http://localhost:3774", wsBaseUrl: "ws://localhost:3774",
  }),
});

const direct = (connectionId: string, httpBaseUrl: string) => new BearerConnectionRegistration({
  target: new BearerConnectionTarget({ environmentId: id, connectionId, label: "Desk" }),
  profile: new BearerConnectionProfile({
    environmentId: id, connectionId, label: "Desk", httpBaseUrl, wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
  }),
  credential: new BearerConnectionCredential({ token: `grant-${connectionId}` }),
});

const harness = (backend = new Backend()) => {
  const calls: string[] = [];
  const failures = { cleanup: false, disconnect: false };
  const dependencies = Layer.mergeAll(
    layerConnectionPersistence(backend),
    Layer.succeed(Connectivity.Connectivity, { status: Effect.succeed("offline" as const), changes: Stream.never }),
    Layer.succeed(Wakeups.ConnectionWakeups, { changes: Stream.never }),
    Layer.succeed(Driver.ConnectionDriver, {
      connect: () => Effect.fail(new ConnectionTransientError({ reason: "transport", detail: "unused" })),
      preflight: () => Effect.succeed(false),
    }),
    Layer.succeed(SshEnvironmentGateway, {
      prepare: () => Effect.die("unused"),
      disconnect: (target) => Effect.sync(() => { calls.push(`disconnect:${target.hostname}`); }).pipe(
        Effect.andThen(Effect.suspend(() => failures.disconnect
          ? Effect.fail(new ConnectionTransientError({ reason: "transport", detail: "disconnect unavailable" })) : Effect.void))),
    }),
    Layer.succeed(EnvironmentOwnedDataCleanup, { clear: (id) => Effect.sync(() => {
      calls.push(`cleanup:${id}`);
      if (failures.cleanup) throw new Error("cache unavailable");
    }) }),
  );
  return { backend, calls, failures, make: Registry.make.pipe(Effect.provide(dependencies)) };
};

const entryFor = (registry: Registry.EnvironmentRegistry["Service"]) =>
  SubscriptionRef.get(registry.entries).pipe(Effect.map((entries) => entries.get(id)!));

const lan = direct("lan", "http://Office:80/");
const secure = direct("secure", "https://office/");
const learned = direct("learned:removed:http://10.0.0.5@lan", "http://10.0.0.5/");

const savedLan = Effect.gen(function* () {
  const f = harness();
  const store = yield* makeRegistrationStore(f.backend);
  const profiles = yield* makeProfileStore(f.backend);
  yield* store.register(lan, [lan.target, learned.target]);
  yield* profiles.put(new BearerConnectionProfile({ ...learned.profile, learned: true }));
  const registry = yield* f.make;
  expect(usableRoutes(yield* entryFor(registry)).map((r) => r.target)).toEqual([lan.target, learned.target]);
  return { ...f, registry };
});

describe("environment registration persistence", () => {
  it.effect("keeps the active record, grant and supervisor when a same-address SSH claim fails", () => Effect.gen(function* () {
    const f = harness(), registry = yield* f.make;
    const original = registration();
    yield* registry.register(original);
    const supervisor = yield* registry.run(id, EnvironmentSupervisor);
    const claiming = registration(id, "replacement", "ssh:new");
    const error = yield* registry.register(claiming, {
      beforeActivate: Effect.gen(function* () {
        expect(f.backend.catalog.environments[0]?.routes).toEqual([original.target]);
        expect(f.backend.credentials.get(id)).toEqual(original.credential);
        return yield* new ConnectionBlockedError({ reason: "configuration", detail: "claim rejected" });
      }),
      onCommitted: Effect.die("unexpected handoff"),
    }).pipe(Effect.flip);
    expect(error).toMatchObject({ detail: "claim rejected" });
    expect(yield* registry.run(id, EnvironmentSupervisor)).toBe(supervisor);
    expect(f.backend.catalog.environments[0]).toMatchObject({
      enabled: true, routes: [original.target], profiles: [original.profile],
    });
    expect(f.backend.credentials.get(id)).toEqual(original.credential);
    const restored = yield* harness(f.backend).make;
    expect(yield* entryFor(restored)).toEqual(yield* entryFor(registry));
    expect(f.calls).toEqual([]);
  }));

  it.effect("restores the previous supervisor configuration after a replacement write fails", () => Effect.gen(function* () {
    const f = harness(), registry = yield* f.make;
    yield* registry.register(lan);
    const prior = yield* registry.run(id, EnvironmentSupervisor);
    const error = yield* registry.register(registration(), {
      beforeActivate: Effect.sync(() => { f.backend.failWrite = true; }),
      onCommitted: Effect.die("unexpected handoff"),
    }).pipe(Effect.flip);
    expect(error._tag).toBe("ConnectionPersistenceError");
    expect(f.backend.catalog.environments[0]?.routes).toEqual([lan.target]);
    expect(f.backend.credentials.get(id)).toEqual(lan.credential);
    const restored = yield* registry.run(id, EnvironmentSupervisor);
    expect(restored).not.toBe(prior);
    expect(restored.target).toEqual(lan.target);
    expect((yield* entryFor(registry)).enabled).toBe(true);
  }));

  it.effect("keeps the previous grant on interruption and stages only a brand-new SSH registration", () => Effect.gen(function* () {
    const f = harness(), registry = yield* f.make;
    const cancelClaim = (candidate: SshConnectionRegistration) => Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const claiming = yield* Effect.forkChild(registry.register(candidate, {
        beforeActivate: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        onCommitted: Effect.die("unexpected handoff"),
      }));
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(claiming);
      expect(Exit.hasInterrupts(yield* Fiber.await(claiming))).toBe(true);
    });
    yield* cancelClaim(registration());
    expect(f.backend.catalog.environments[0]?.enabled).toBe(false);
    expect((yield* entryFor(registry)).enabled).toBe(false);
    yield* registry.register(lan);
    const active = yield* entryFor(registry);
    const catalog = f.backend.catalog;
    yield* cancelClaim(registration(id, "replacement", "ssh:new"));
    expect(yield* entryFor(registry)).toBe(active);
    expect(f.backend.catalog).toBe(catalog);
    expect(f.backend.credentials.get(id)).toEqual(lan.credential);
  }));

  for (const replacement of [secure, registration(id, "grant-ssh")]) {
    it.effect(`keeps a ${replacement.target._tag} grant off old HTTP routes across reorder and reload`, () => Effect.gen(function* () {
      const { backend, registry } = yield* savedLan;
      yield* registry.register(replacement, replacement === secure ? undefined : { beforeActivate: Effect.void });
      const current = yield* entryFor(registry);
      expect(connectionRoutes(current).map((r) => r.target)).toEqual([lan.target, learned.target, replacement.target]);
      expect(usableRoutes(current).map((r) => r.target)).toEqual([replacement.target]);
      expect(backend.credentials.get(id)).toEqual(replacement.credential);
      yield* registry.reorderRoutes(id, [learned.target.connectionId, replacement.target.connectionId, lan.target.connectionId]);
      const restored = yield* harness(backend).make;
      expect(usableRoutes(yield* entryFor(restored)).map((r) => r.target)).toEqual([replacement.target]);
      yield* restored.removeRoute(id, replacement.target.connectionId);
      expect(usableRoutes(yield* entryFor(restored))).toEqual([]);
      const reloaded = yield* harness(backend).make;
      expect(usableRoutes(yield* entryFor(reloaded))).toEqual([]);
      yield* reloaded.register(lan);
      expect(usableRoutes(yield* entryFor(reloaded))).toHaveLength(2);
      expect(backend.credentials.get(id)).toEqual(lan.credential);
    }));
  }

  it.effect("prunes the replaced parent and its learned profiles when re-pairing the same origin", () => Effect.gen(function* () {
    const { registry, backend } = yield* savedLan;
    const paired = direct("lan-again", "http://office");
    yield* registry.register(paired);
    expect(backend.catalog.environments[0]).toMatchObject({ routes: [paired.target], profiles: [paired.profile] });
    expect(connectionRoutes(yield* entryFor(registry)).map((r) => r.target)).toEqual([paired.target]);
    expect(backend.credentials.get(id)).toEqual(paired.credential);
  }));

  it.effect("requires a permutation of the exact saved route IDs before saving profiles", () => Effect.gen(function* () {
    const { registry, backend } = yield* savedLan;
    const catalog = backend.catalog;
    const entry = yield* entryFor(registry);
    for (const invalid of [["lan"], ["lan", "lan"], ["lan", "unknown"], ["lan", "lan", "unknown"]]) {
      const error = yield* registry.reorderRoutes(id, invalid).pipe(Effect.flip);
      expect(error).toMatchObject({ reason: "configuration" });
      expect(backend.catalog).toBe(catalog);
      expect(yield* entryFor(registry)).toBe(entry);
    }
    yield* registry.reorderRoutes(id, [learned.target.connectionId, "lan"]);
    expect(backend.catalog.environments[0]?.routes).toEqual([learned.target, lan.target]);
    expect(backend.catalog.environments[0]?.profiles).toHaveLength(2);
  }));

  it.effect("retires a discovered primary without clearing client data when the identity changes", () => Effect.gen(function* () {
    const f = harness(), registry = yield* f.make;
    const other = EnvironmentId.make("other");
    yield* registry.reconcilePlatform([primary()]);
    const first = yield* registry.run(id, EnvironmentSupervisor);
    yield* registry.reconcilePlatform([primary(other)]);
    expect([...(yield* SubscriptionRef.get(registry.entries)).keys()]).toEqual([other]);
    yield* registry.reconcilePlatform([primary()]);
    expect(yield* registry.run(id, EnvironmentSupervisor)).not.toBe(first);
    expect(f.calls).toEqual([]);
  }));

  it.effect("releases a shadowed SSH handle once and retains the new primary's client data", () => Effect.gen(function* () {
    const f = harness(), registry = yield* f.make;
    yield* registry.register(registration());
    yield* registry.register(secure);
    const saved = yield* registry.run(id, EnvironmentSupervisor);
    yield* registry.reconcilePlatform([primary()]);
    yield* registry.reconcilePlatform([primary()]);
    expect(f.calls).toEqual(["disconnect:removed"]);
    expect(f.backend.catalog.environments).toHaveLength(0);
    expect(f.backend.credentials.has(id)).toBe(false);
    expect(yield* registry.run(id, EnvironmentSupervisor)).not.toBe(saved);
    expect(connectionRouteId((yield* entryFor(registry)).target)).toBe("primary");
  }));
});

describe("environment removal transactions", () => {
  it.effect("preserves a registration, credentials and SSH when the durable catalog write fails", () => Effect.gen(function* () {
    const f = harness(), registry = yield* f.make;
    yield* registry.register(registration());
    f.backend.failWrite = true;
    expect(Exit.isFailure(yield* Effect.exit(registry.remove(id)))).toBe(true);
    expect((yield* SubscriptionRef.get(registry.entries)).has(id)).toBe(true);
    expect(f.backend.credentials.get(id)?.token).toBe("old");
    const completions: boolean[] = [];
    yield* registry.recoverRemoval(id, (removed) => Effect.sync(() => { completions.push(removed); }));
    expect(completions).toEqual([false]);
    expect(f.calls).toEqual([]);
  }));

  it.effect("recovers committed deletion after credential failure and restart without touching another environment", () => Effect.gen(function* () {
    const f = harness(), registry = yield* f.make, other = EnvironmentId.make("other");
    yield* registry.register(registration());
    yield* registry.register(registration(other, "other-secret"));
    f.backend.failSecret = true;
    expect(Exit.isFailure(yield* Effect.exit(registry.remove(id)))).toBe(true);
    expect(f.backend.catalog.environments.map((entry) => entry.environmentId)).toEqual([other]);
    expect((yield* SubscriptionRef.get(registry.entries)).has(id)).toBe(false);
    expect(f.calls).toEqual(["disconnect:removed"]);
    let acknowledged = false;
    const complete = () => Effect.sync(() => { acknowledged = true; });
    const restarted = harness(f.backend), recovered = yield* restarted.make;
    expect(Exit.isFailure(yield* Effect.exit(recovered.recoverRemoval(id, complete)))).toBe(true);
    expect(acknowledged).toBe(false);
    f.backend.failSecret = false;
    yield* recovered.recoverRemoval(id, complete);
    expect(acknowledged).toBe(true);
    expect(f.backend.credentials.has(id)).toBe(false);
    expect(f.backend.credentials.get(other)?.token).toBe("other-secret");
    expect(restarted.calls).toEqual(["cleanup:removed"]);
  }));

  it.effect("uses durable presence over stale memory in both directions and retains intent on read failure", () => Effect.gen(function* () {
    const f = harness(), registry = yield* f.make;
    yield* registry.register(registration());
    f.backend.catalog = { ...f.backend.catalog, environments: [] };
    let completed: boolean | undefined;
    const complete = (removed: boolean) => Effect.sync(() => { completed = removed; });
    f.backend.failRead = true;
    expect(Exit.isFailure(yield* Effect.exit(registry.recoverRemoval(id, complete)))).toBe(true);
    expect(completed).toBeUndefined();
    expect(f.calls).toEqual([]);
    f.backend.failRead = false;
    yield* registry.recoverRemoval(id, complete);
    expect(completed).toBe(true);
    expect(f.calls).toEqual(["disconnect:removed", "cleanup:removed"]);
    // An external durable replacement need not have reached the in-memory map.
    const store = yield* makeRegistrationStore(f.backend);
    yield* store.register(registration(id, "replacement"), [registration().target]);
    f.calls.length = 0;
    yield* registry.recoverRemoval(id, complete);
    expect(completed).toBe(false);
    expect(f.calls).toEqual([]);
    expect(f.backend.credentials.get(id)?.token).toBe("replacement");
  }));

  it.effect("disconnects SSH before owned-data failure and retries data after restart", () => Effect.gen(function* () {
    const f = harness(), registry = yield* f.make;
    yield* registry.register(registration());
    f.failures.cleanup = true;
    expect(Exit.isFailure(yield* Effect.exit(registry.remove(id)))).toBe(true);
    expect(f.calls).toEqual(["disconnect:removed", "cleanup:removed"]);
    expect((yield* SubscriptionRef.get(registry.entries)).has(id)).toBe(false);
    const restarted = harness(f.backend), recovered = yield* restarted.make;
    let completed = false;
    yield* recovered.recoverRemoval(id, (removed) => Effect.sync(() => { completed = removed; }));
    expect(completed).toBe(true);
    expect(restarted.calls).toEqual(["cleanup:removed"]);
  }));

  it.effect("retains SSH profiles for a rejected disconnect and retries before data completion", () => Effect.gen(function* () {
    const f = harness(), registry = yield* f.make;
    yield* registry.register(registration());
    f.failures.disconnect = true;
    expect(Exit.isFailure(yield* Effect.exit(registry.remove(id)))).toBe(true);
    expect((yield* SubscriptionRef.get(registry.entries)).has(id)).toBe(true);
    let completed = false;
    const complete = () => Effect.sync(() => { completed = true; });
    expect(Exit.isFailure(yield* Effect.exit(registry.recoverRemoval(id, complete)))).toBe(true);
    expect(completed).toBe(false);
    f.failures.disconnect = false;
    yield* registry.recoverRemoval(id, complete);
    expect(completed).toBe(true);
    expect(f.calls).toEqual(["disconnect:removed", "disconnect:removed", "disconnect:removed", "cleanup:removed"]);
  }));

  it.effect("retires a stale removal after re-registration without cleaning its data or credential", () => Effect.gen(function* () {
    const f = harness(), registry = yield* f.make;
    yield* registry.register(registration());
    f.failures.cleanup = true;
    const removal = yield* Effect.exit(registry.remove(id));
    expect(Result.getOrThrow(Exit.findDefect(removal))).toEqual(new Error("cache unavailable"));
    expect(f.calls).toEqual(["disconnect:removed", "cleanup:removed"]);
    expect(f.backend.catalog.environments).toHaveLength(0);
    expect(f.backend.credentials.has(id)).toBe(false);
    yield* registry.register(registration(id, "new-secret"));
    f.calls.length = 0;
    let removed = true;
    yield* registry.recoverRemoval(id, (value) => Effect.sync(() => { removed = value; }));
    expect(removed).toBe(false);
    expect(f.calls).toEqual([]);
    expect(f.backend.credentials.get(id)?.token).toBe("new-secret");
  }));

  it.effect("holds the registration lease through asynchronous tab persistence and journal acknowledgement", () => Effect.gen(function* () {
    const f = harness(), registry = yield* f.make;
    yield* registry.register(registration());
    expect(f.backend.credentials.get(id)?.token).toBe("old");
    yield* registry.remove(id);
    expect((yield* SubscriptionRef.get(registry.entries)).has(id)).toBe(false);
    expect(f.backend.credentials.has(id)).toBe(false);
    const entered = yield* Deferred.make<void>(), release = yield* Deferred.make<void>();
    const cleaning = yield* Effect.forkChild(registry.recoverRemoval(id, (removed) => Effect.gen(function* () {
      expect(removed).toBe(true);
      yield* Deferred.succeed(entered, undefined);
      yield* Deferred.await(release);
    })));
    yield* Deferred.await(entered);
    const registering = yield* Effect.forkChild(registry.register(registration(id, "new-secret")));
    yield* Effect.yieldNow;
    expect(f.backend.catalog.environments).toHaveLength(0);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(cleaning);
    yield* Fiber.join(registering);
    expect(f.backend.credentials.get(id)?.token).toBe("new-secret");
  }));

  it.effect("waits for an in-flight replacement before deciding whether tabs may be removed", () => Effect.gen(function* () {
    const f = harness(), registry = yield* f.make;
    const entered = yield* Deferred.make<void>(), release = yield* Deferred.make<void>();
    const registering = yield* Effect.forkChild(registry.register(registration(id, "new-secret"), {
      beforeActivate: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
    }));
    yield* Deferred.await(entered);
    let removed: boolean | undefined;
    const cleaning = yield* Effect.forkChild(registry.recoverRemoval(id, (value) => Effect.sync(() => { removed = value; })));
    yield* Effect.yieldNow;
    expect(removed).toBeUndefined();
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(registering);
    yield* Fiber.join(cleaning);
    expect(removed).toBe(false);
    expect(f.backend.credentials.get(id)?.token).toBe("new-secret");
    expect(f.calls).toEqual([]);
  }));
});
