/**
 * The client-owned connection catalog, persisted through a platform backend.
 *
 * Not vendored from T3 Code: T3 Code stores the catalog through its own
 * platform layer. GitGui keeps the same service split, but the record shape
 * is GitGui's own, and the desktop shell persists the record verbatim.
 */
import type { EnvironmentId } from "@gitgui/contracts/environment";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { ConnectionCredential, ConnectionProfile, ConnectionRegistration } from "../connection/catalog.ts";
import { ConnectionBlockedError } from "../connection/model.ts";
import type { PersistedConnectionTarget } from "../connection/model.ts";
import { ConnectionCredentialStore } from "../connection/credentialStore.ts";
import { ConnectionProfileStore } from "../connection/profileStore.ts";
import {
  ConnectionPersistenceError,
  ConnectionRegistrationStore,
  ConnectionTargetStore,
} from "./persistence.ts";
import {
  PERSISTED_ENVIRONMENT_SCHEMA_VERSION,
  PersistedEnvironmentCatalog,
  type PersistedEnvironmentCatalog as Catalog,
  type PersistedEnvironmentRecord,
} from "./records.ts";

/** Where the client keeps its known environments and their credentials. */
export interface EnvironmentCatalogBackend {
  readonly read: () => Promise<Catalog>;
  readonly write: (catalog: Catalog) => Promise<void>;
  /** Desktop commits this environment's record and protected credential atomically. */
  readonly writeWithCredential?: (catalog: Catalog, environmentId: string, credential: ConnectionCredential) => Promise<void>;
  readonly readCredential: (environmentId: string) => Promise<ConnectionCredential | undefined>;
  readonly writeCredential: (
    environmentId: string,
    credential: ConnectionCredential,
  ) => Promise<void>;
  readonly removeCredential: (environmentId: string) => Promise<void>;
}

const emptyCatalog: Catalog = {
  schemaVersion: PERSISTED_ENVIRONMENT_SCHEMA_VERSION,
  environments: [],
};

export const parseCatalog = (value: unknown): Catalog => {
  const decoded = Schema.decodeUnknownOption(PersistedEnvironmentCatalog)(value);
  return decoded._tag === "Some" ? decoded.value : emptyCatalog;
};

type PersistenceOperation = ConnectionPersistenceError["operation"];

// A parser or IPC rejection can include fragments of a credential or catalog.
// Only retain ordinary storage diagnostics, never the rejected value or cause.
const storageMessage = (cause: unknown, credential?: ConnectionCredential): string => {
  if (cause instanceof Error) {
    if (cause.name === "QuotaExceededError") return "Connection storage is full.";
    if (!(cause instanceof SyntaxError) && /^[a-z][a-z .;-]{0,255}$/i.test(cause.message) &&
        !(credential?.token && cause.message.includes(credential.token)) &&
        !/\b(?:authorization|bearer|password|secret|token)\b/i.test(cause.message)) {
      return cause.message;
    }
  }
  return "Could not access connection storage.";
};

const failure = (operation: PersistenceOperation, credential?: ConnectionCredential) => (cause: unknown) =>
  new ConnectionPersistenceError({
    operation,
    message: storageMessage(cause, credential),
  });

/** The credential and profile stores report a blocked connection, like T3 Code. */
const blocked = (cause: unknown, credential?: ConnectionCredential) =>
  new ConnectionBlockedError({
    reason: "configuration",
    detail: storageMessage(cause, credential),
  });

// All catalog writers share a lock: separate environment leases can update
// the same document concurrently, including profiles learned by a supervisor.
const catalogLocks = new WeakMap<EnvironmentCatalogBackend, Semaphore.Semaphore>();
const writeTransaction = <E>(
  backend: EnvironmentCatalogBackend,
  persist: () => Promise<void>,
  onError: (cause: unknown) => E,
) => {
  let lock = catalogLocks.get(backend);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    catalogLocks.set(backend, lock);
  }
  // Waiting for a permit is interruptible. Once started, backend promises
  // cannot be cancelled, so hold the permit through commit or rollback.
  return lock.withPermit(Effect.uninterruptible(Effect.tryPromise({ try: persist, catch: onError })));
};

const updateCatalog = <E>(
  backend: EnvironmentCatalogBackend,
  onError: (cause: unknown) => E,
  update: (catalog: Catalog) => Catalog,
  persist: (catalog: Catalog) => Promise<void> = (catalog) => backend.write(catalog),
) => writeTransaction(backend, async () => persist(update(await backend.read())), onError);

const storedProfiles = (environment: PersistedEnvironmentRecord): ReadonlyArray<ConnectionProfile> =>
  environment.profiles === undefined || (!environment.routes.length && !environment.profiles.length)
    ? [environment.registration.profile]
    : environment.profiles;

const retainProfiles = (profiles: ReadonlyArray<ConnectionProfile>, routes: ReadonlyArray<PersistedConnectionTarget>) =>
  profiles.filter((profile) => routes.some((route) =>
    route.connectionId === profile.connectionId));

export const makeTargetStore = (backend: EnvironmentCatalogBackend) =>
  Effect.gen(function* () {
    const read = (operation: PersistenceOperation) => Effect.tryPromise({
      try: () => backend.read(),
      catch: failure(operation),
    });
    const list = read("list-targets").pipe(
      Effect.map((catalog) =>
        catalog.environments.flatMap((environment) =>
          // Early records may have an empty route list but a saved registration.
          // Its presence must still block removal recovery and hydrate the entry.
          environment.routes.length ? environment.routes : [environment.registration.target],
        ),
      ),
    );
    const listDisabled = read("list-disabled-targets").pipe(
      Effect.map((catalog) =>
        catalog.environments
          .filter((environment) => !environment.enabled)
          .map((environment) => environment.environmentId),
      ),
    );
    const listCredentialSources = read("list-targets").pipe(
      Effect.map((catalog) => new Map(catalog.environments.map((environment) =>
        [environment.environmentId, environment.registration.target.connectionId],
      ))),
    );
    return ConnectionTargetStore.of({ list, listDisabled, listCredentialSources });
  });

export const makeRegistrationStore = (backend: EnvironmentCatalogBackend) =>
  Effect.gen(function* () {
    const register = (
      registration: ConnectionRegistration,
      routes: ReadonlyArray<PersistedConnectionTarget>,
      options?: { readonly enabled: boolean },
    ) =>
      updateCatalog(backend, failure("register-connection", registration.credential), (catalog) => {
        const environmentId = registration.target.environmentId;
        const previous = catalog.environments.find((environment) => environment.environmentId === environmentId);
        const profiles = (previous === undefined ? [] : storedProfiles(previous))
          .filter((profile) => profile.connectionId !== registration.profile.connectionId);
        // Construct the non-secret record explicitly; object spreading would
        // copy the pairing-time credential into ordinary desktop settings.
        const savedRegistration = {
          _tag: registration._tag,
          target: registration.target,
          profile: registration.profile,
        } as PersistedEnvironmentRecord["registration"];
        return { ...catalog, environments: [
          ...catalog.environments.filter((environment) => environment.environmentId !== environmentId),
          {
            schemaVersion: PERSISTED_ENVIRONMENT_SCHEMA_VERSION,
            environmentId,
            registration: savedRegistration,
            profiles: retainProfiles([...profiles, registration.profile], routes),
            routes: [...routes],
            enabled: options?.enabled ?? true,
          },
        ] };
      }, async (catalog) => {
        const environmentId = registration.target.environmentId;
        if (backend.writeWithCredential !== undefined) {
          await backend.writeWithCredential(catalog, environmentId, registration.credential);
          return;
        }
        const previous = await backend.readCredential(environmentId);
        await backend.writeCredential(environmentId, registration.credential);
        try {
          await backend.write(catalog);
        } catch (error) {
          // Browser storage has no multi-key transaction. Restore the prior
          // secret before reporting a failed registration; never publish it.
          if (previous === undefined) await backend.removeCredential(environmentId);
          else await backend.writeCredential(environmentId, previous);
          throw error;
        }
      });

    const setRoutes = (
      environmentId: EnvironmentId,
      routes: ReadonlyArray<PersistedConnectionTarget>,
    ) =>
      updateCatalog(backend, failure("set-connection-routes"), (catalog) => ({
        ...catalog,
        environments: catalog.environments.map((environment) =>
          environment.environmentId === environmentId
            ? { ...environment, routes: [...routes], profiles: retainProfiles(storedProfiles(environment), routes) }
            : environment,
        ),
      }));

    const remove = (environmentId: EnvironmentId) =>
      updateCatalog(backend, failure("remove-connection"), (catalog) => {
        const { selectedEnvironmentId, ...rest } = catalog;
        return {
          ...rest,
          ...(selectedEnvironmentId === undefined || selectedEnvironmentId === environmentId
            ? {} : { selectedEnvironmentId }),
          environments: catalog.environments.filter((environment) => environment.environmentId !== environmentId),
        };
      }, async (catalog) => {
        // The catalog write commits removal. A secret deletion failure is a
        // committed removal requiring recovery, never proof the record survived.
        // Keep both operations under the writer lock so a new credential cannot
        // be installed between them and then deleted by the old removal.
        await backend.write(catalog);
        await backend.removeCredential(environmentId);
      });

    const setEnabled = (environmentId: EnvironmentId, enabled: boolean) =>
      updateCatalog(backend, failure("set-connection-enabled"), (catalog) => ({
        ...catalog,
        environments: catalog.environments.map((environment) =>
          environment.environmentId === environmentId ? { ...environment, enabled } : environment,
        ),
      }));

    return ConnectionRegistrationStore.of({ register, setRoutes, remove, setEnabled });
  });

export const makeCredentialStore = (backend: EnvironmentCatalogBackend) =>
  Effect.gen(function* () {
    const get = (environmentId: string) =>
      Effect.tryPromise({
        try: () => backend.readCredential(environmentId),
        catch: blocked,
      }).pipe(Effect.map((credential) => (credential === undefined ? Option.none() : Option.some(credential))));
    const put = (environmentId: string, credential: ConnectionCredential) =>
      writeTransaction(backend, () => backend.writeCredential(environmentId, credential), (cause) => blocked(cause, credential));
    const remove = (environmentId: string) =>
      writeTransaction(backend, () => backend.removeCredential(environmentId), blocked);
    return ConnectionCredentialStore.of({ get, put, remove });
  });

/** Every saved or learned route retains its own non-secret profile. */
export const makeProfileStore = (backend: EnvironmentCatalogBackend) =>
  Effect.gen(function* () {
    const get = (connectionId: string) =>
      Effect.tryPromise({ try: () => backend.read(), catch: blocked }).pipe(
        Effect.map((catalog) => Option.fromUndefinedOr(catalog.environments
          .flatMap(storedProfiles).find((profile) => profile.connectionId === connectionId))),
      );
    const put = (profile: ConnectionProfile) => updateCatalog(backend, blocked, (catalog) => ({
      ...catalog,
      environments: catalog.environments.map((environment) => environment.environmentId === profile.environmentId
        ? { ...environment, profiles: [
            ...storedProfiles(environment).filter((existing) => existing.connectionId !== profile.connectionId),
            profile,
          ] }
        : environment),
    }));
    const remove = (connectionId: string) => updateCatalog(backend, blocked, (catalog) => ({
      ...catalog,
      environments: catalog.environments.map((environment) => ({
        ...environment,
        profiles: storedProfiles(environment).filter((profile) => profile.connectionId !== connectionId),
      })),
    }));
    return ConnectionProfileStore.of({ get, put, remove });
  });

export const layerConnectionPersistence = (backend: EnvironmentCatalogBackend) =>
  Layer.mergeAll(
    Layer.effect(ConnectionTargetStore, makeTargetStore(backend)),
    Layer.effect(ConnectionRegistrationStore, makeRegistrationStore(backend)),
    Layer.effect(ConnectionCredentialStore, makeCredentialStore(backend)),
    Layer.effect(ConnectionProfileStore, makeProfileStore(backend)),
  );
