import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { EnvironmentId } from "@gitgui/contracts/environment";
import { BearerConnectionTarget, SshConnectionTarget } from "../connection/model.ts";
import { BearerConnectionCredential, BearerConnectionProfile, BearerConnectionRegistration, SshConnectionProfile, SshConnectionRegistration } from "../connection/catalog.ts";
import { makeCredentialStore, makeTargetStore, makeRegistrationStore, makeProfileStore, type EnvironmentCatalogBackend } from "./catalog.ts";
import { Backend } from "./catalog-backend.test-support.ts";

const environmentId = EnvironmentId.make("one");
const direct = new BearerConnectionRegistration({
  target: new BearerConnectionTarget({ environmentId, connectionId: "direct", label: "One" }),
  profile: new BearerConnectionProfile({ environmentId, connectionId: "direct", label: "One", httpBaseUrl: "https://one.test", wsBaseUrl: "wss://one.test" }),
  credential: new BearerConnectionCredential({ token: "test-bearer" }),
});

describe("platform connection persistence", () => {
  for (const interrupt of [false, true]) {
    it.effect(`serializes re-registration with ${interrupt ? "interrupted" : "pending"} credential deletion`, () => Effect.gen(function* () {
      const backend = new Backend(), store = yield* makeRegistrationStore(backend);
      yield* store.register(direct, [direct.target]);
      const entered = yield* Deferred.make<void>(), release = yield* Deferred.make<void>();
      const events: string[] = [];
      backend.removeCredential = async (id) => {
        await Effect.runPromise(Deferred.succeed(entered, undefined));
        await Effect.runPromise(Deferred.await(release));
        backend.credentials.delete(id);
        events.push("deleted");
      };
      const removing = yield* Effect.forkChild(store.remove(environmentId));
      yield* Deferred.await(entered);
      if (interrupt) removing.interruptUnsafe();
      backend.read = async () => { events.push("read"); return backend.catalog; };
      const replacement = new BearerConnectionRegistration({ ...direct,
        credential: new BearerConnectionCredential({ token: "new-secret" }),
      });
      const otherStore = yield* makeRegistrationStore(backend);
      const registering = yield* Effect.forkChild(otherStore.register(replacement, [direct.target]), { startImmediately: true });
      yield* Effect.yieldNow;
      const beforeRelease = backend.credentials.get(environmentId);
      yield* Deferred.succeed(release, undefined);
      if (interrupt) expect(Exit.hasInterrupts(yield* Fiber.await(removing))).toBe(true);
      else yield* Fiber.join(removing);
      yield* Fiber.join(registering);
      expect(beforeRelease).toEqual(direct.credential);
      expect(events).toEqual(["deleted", "read"]);
      expect(backend.credentials.get(environmentId)).toEqual(replacement.credential);
      expect(backend.catalog.environments).toHaveLength(1);
    }));
  }

  it.effect("finishes an interrupted registration rollback before a credential refresh and skips cancelled waiters", () => Effect.gen(function* () {
    const backend = new Backend(), store = yield* makeRegistrationStore(backend);
    yield* store.register(direct, [direct.target]);
    const credentials = yield* makeCredentialStore(backend);
    const entered = yield* Deferred.make<void>(), release = yield* Deferred.make<void>();
    const events: string[] = [];
    backend.write = async () => {
      await Effect.runPromise(Deferred.succeed(entered, undefined));
      await Effect.runPromise(Deferred.await(release));
      throw new Error("disk unavailable");
    };
    const replacement = new BearerConnectionRegistration({
      ...direct, credential: new BearerConnectionCredential({ token: "temporary" }),
    });
    const registering = yield* Effect.forkChild(store.register(replacement, [direct.target]));
    yield* Deferred.await(entered);
    registering.interruptUnsafe();
    const refreshed = new BearerConnectionCredential({ token: "refreshed" });
    backend.writeCredential = async (id, value) => {
      events.push(value === refreshed ? "refresh" : "restore");
      backend.credentials.set(id, value);
    };
    backend.removeCredential = async () => { events.push("remove"); };
    const waiting = yield* Effect.forkChild(credentials.remove(environmentId), { startImmediately: true });
    waiting.interruptUnsafe();
    const refreshing = yield* Effect.forkChild(credentials.put(environmentId, refreshed), { startImmediately: true });
    yield* Effect.yieldNow;
    yield* Deferred.succeed(release, undefined);
    expect(Exit.hasInterrupts(yield* Fiber.await(registering))).toBe(true);
    expect(Exit.hasInterrupts(yield* Fiber.await(waiting))).toBe(true);
    yield* Fiber.join(refreshing);
    expect(events).toEqual(["restore", "refresh"]);
    expect(backend.credentials.get(environmentId)).toEqual(refreshed);
  }));

  it.effect("uses the atomic desktop save and leaves no credential after failed browser registration", () => Effect.gen(function* () {
    const atomic = new Backend();
    const writes: string[] = [];
    const desktop: EnvironmentCatalogBackend = {
      read: () => atomic.read(), write: () => { throw new Error("separate catalog write"); },
      readCredential: (id) => atomic.readCredential(id),
      writeCredential: () => { throw new Error("separate credential write"); },
      removeCredential: (id) => atomic.removeCredential(id),
      writeWithCredential: async (catalog, id, credential) => {
        writes.push(id); atomic.catalog = catalog;
        atomic.credentials.set(id, credential);
      },
    };
    yield* (yield* makeRegistrationStore(desktop)).register(direct, [direct.target]);
    expect(writes).toEqual([environmentId]);
    expect(atomic.catalog.environments).toHaveLength(1);
    expect(atomic.credentials.get(environmentId)).toEqual(direct.credential);

    const browser = new Backend();
    const registrations = yield* makeRegistrationStore(browser);
    browser.write = async () => { throw new Error("catalog full"); };
    expect(yield* registrations.register(direct, [direct.target]).pipe(Effect.flip)).toMatchObject({
      operation: "register-connection", message: "catalog full",
    });
    expect(browser.credentials.size).toBe(0);
    browser.credentials.set(environmentId, new BearerConnectionCredential({ token: "previous" }));
    yield* registrations.register(direct, [direct.target]).pipe(Effect.flip);
    expect(browser.credentials.get(environmentId)?.token).toBe("previous");
  }));

  it.effect("keeps credentials out of records and restores class-backed targets and profiles", () => Effect.gen(function* () {
    const backend = new Backend();
    const registrations = yield* makeRegistrationStore(backend);
    yield* registrations.register(direct, [direct.target]);
    expect(JSON.stringify(backend.catalog)).not.toContain("test-bearer");
    expect(JSON.stringify(backend.catalog)).not.toContain('"credential"');
    expect(backend.credentials.get(environmentId)?.token).toBe("test-bearer");
    expect(yield* (yield* makeTargetStore(backend)).list).toEqual([direct.target]);
    const profiles = yield* makeProfileStore(backend);
    expect(Option.getOrUndefined(yield* profiles.get("direct"))).toEqual(direct.profile);
  }));

  it.effect("restores both target and profile for a legacy registration with empty routes", () => Effect.gen(function* () {
    const backend = new Backend(), store = yield* makeRegistrationStore(backend);
    yield* store.register(direct, []);
    expect(yield* (yield* makeTargetStore(backend)).list).toEqual([direct.target]);
    const profiles = yield* makeProfileStore(backend);
    expect(Option.getOrUndefined(yield* profiles.get("direct"))).toEqual(direct.profile);
    yield* store.setRoutes(environmentId, [direct.target]);
    yield* profiles.remove("direct");
    expect(Option.isNone(yield* profiles.get("direct"))).toBe(true);
  }));

  it.effect("retains direct, SSH and learned profiles across reload, and prunes removed routes", () => Effect.gen(function* () {
    const backend = new Backend();
    const registrations = yield* makeRegistrationStore(backend);
    yield* registrations.register(direct, [direct.target]);
    const ssh = new SshConnectionRegistration({
      target: new SshConnectionTarget({ environmentId, connectionId: "ssh", label: "SSH" }),
      profile: new SshConnectionProfile({ environmentId, connectionId: "ssh", label: "SSH", target: { alias: "host", hostname: "host" } }),
      credential: direct.credential,
    });
    yield* registrations.register(ssh, [direct.target, ssh.target]);
    const profiles = yield* makeProfileStore(backend);
    const learned = new BearerConnectionProfile({ ...direct.profile, connectionId: "learned", learned: true });
    yield* profiles.put(learned);
    expect(Option.getOrUndefined(yield* profiles.get("learned"))).toEqual(learned);
    yield* registrations.setRoutes(environmentId, [direct.target, ssh.target, new BearerConnectionTarget({ ...direct.target, connectionId: "learned" })]);
    const reloaded = yield* makeProfileStore(backend);
    const targets = yield* makeTargetStore(backend);
    expect((yield* targets.listCredentialSources).get(environmentId)).toBe("ssh");
    for (const id of ["direct", "ssh", "learned"]) expect(Option.isSome(yield* reloaded.get(id))).toBe(true);
    yield* registrations.setRoutes(environmentId, [ssh.target]);
    expect(Option.isNone(yield* reloaded.get("direct"))).toBe(true);
    expect(Option.isNone(yield* reloaded.get("learned"))).toBe(true);
  }));

  it.effect("serializes independent registrations and removes credentials with the record", () => Effect.gen(function* () {
    const backend = new Backend();
    const registrations = yield* makeRegistrationStore(backend);
    const second = new BearerConnectionRegistration({
      target: new BearerConnectionTarget({ ...direct.target, environmentId: EnvironmentId.make("two"), connectionId: "two" }),
      profile: new BearerConnectionProfile({ ...direct.profile, environmentId: EnvironmentId.make("two"), connectionId: "two" }),
      credential: direct.credential,
    });
    yield* Effect.all([
      registrations.register(direct, [direct.target]), registrations.register(second, [second.target]),
    ], { concurrency: "unbounded" });
    expect(backend.catalog.environments).toHaveLength(2);
    backend.catalog = { ...backend.catalog, selectedEnvironmentId: environmentId };
    yield* registrations.remove(environmentId);
    expect(backend.credentials.has(environmentId)).toBe(false);
    expect(backend.catalog.environments.map((record) => record.environmentId)).toEqual(["two"]);
    expect(backend.catalog).not.toHaveProperty("selectedEnvironmentId");
  }));

  it.effect("preserves the credential when removing its catalog record fails", () => Effect.gen(function* () {
    const backend = new Backend();
    const registrations = yield* makeRegistrationStore(backend);
    yield* registrations.register(direct, [direct.target]);
    backend.failWrite = true;
    expect(yield* registrations.remove(environmentId).pipe(Effect.flip)).toMatchObject({
      _tag: "ConnectionPersistenceError", operation: "remove-connection", message: "disk unavailable",
    });
    expect(backend.credentials.get(environmentId)).toEqual(direct.credential);
    expect(backend.catalog.environments).toHaveLength(1);
  }));

  it.effect("does not install a record if protected credential storage fails", () => Effect.gen(function* () {
    const backend = new Backend();
    backend.writeCredential = async () => { throw new Error("protected storage unavailable"); };
    const registrations = yield* makeRegistrationStore(backend);
    expect(yield* registrations.register(direct, [direct.target]).pipe(Effect.flip)).toMatchObject({
      _tag: "ConnectionPersistenceError", operation: "register-connection", message: "protected storage unavailable",
    });
    expect(backend.catalog.environments).toEqual([]);
  }));

  it.effect("reports the failed catalog operation and the original storage diagnostic", () => Effect.gen(function* () {
    const backend = new Backend();
    const targets = yield* makeTargetStore(backend);
    const registrations = yield* makeRegistrationStore(backend);
    const profiles = yield* makeProfileStore(backend);
    yield* registrations.register(direct, [direct.target]);
    backend.failRead = true;
    const listError = { operation: "list-targets", message: "read unavailable" };
    expect(yield* targets.list.pipe(Effect.flip)).toMatchObject(listError);
    expect(yield* targets.listCredentialSources.pipe(Effect.flip)).toMatchObject(listError);
    expect(yield* targets.listDisabled.pipe(Effect.flip)).toMatchObject({
      operation: "list-disabled-targets", message: "read unavailable",
    });
    for (const failRead of [true, false]) {
      backend.failRead = failRead;
      backend.failWrite = !failRead;
      const message = failRead ? "read unavailable" : "disk unavailable";
      for (const [effect, operation] of [
        [registrations.setRoutes(environmentId, [direct.target]), "set-connection-routes"],
        [registrations.setEnabled(environmentId, false), "set-connection-enabled"],
      ] as const) {
        expect(yield* effect.pipe(Effect.flip)).toMatchObject({ operation, message });
      }
      expect(yield* profiles.put(direct.profile).pipe(Effect.flip)).toMatchObject({
        _tag: "ConnectionBlockedError", reason: "configuration", detail: message,
      });
    }
  }));

  it.effect("does not copy rejected credentials or parser excerpts into storage errors", () => Effect.gen(function* () {
    const backend = new Backend();
    const registrations = yield* makeRegistrationStore(backend);
    const profiles = yield* makeProfileStore(backend);
    const credentials = yield* makeCredentialStore(backend);
    const opaque = new BearerConnectionCredential({ token: "opaque-example" });
    backend.writeCredential = async (_id, value) => { throw new Error(`Could not save ${value.token}`); };
    const registration = new BearerConnectionRegistration({ ...direct, credential: opaque });
    expect((yield* registrations.register(registration, [direct.target]).pipe(Effect.flip)).message).not.toContain(opaque.token);
    expect((yield* credentials.put(environmentId, opaque).pipe(Effect.flip)).detail).not.toContain(opaque.token);
    for (const cause of [direct.credential, new Error(`Bearer ${direct.credential.token}`), new SyntaxError(direct.credential.token)]) {
      backend.read = async () => { throw cause; };
      const failure = yield* registrations.register(direct, [direct.target]).pipe(Effect.flip);
      const blocked = yield* profiles.remove("direct").pipe(Effect.flip);
      expect(failure.operation).toBe("register-connection");
      expect([failure.message, blocked.detail, JSON.stringify([failure, blocked])].join(" ")).not.toContain(direct.credential.token);
    }
  }));
});
