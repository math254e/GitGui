/**
 * The platform services the Effect connection runtime needs.
 *
 * The runtime is platform-independent: it asks for credentials, network
 * status, wakeups, and the primary environment through Effect services. This
 * module is the web application's implementation of those services.
 * GitGui validates catalog identities before migration, checks its fixed
 * protocol before authorization and tracks desktop SSH ownership by operation.
 */
import type {
  DesktopBridge,
  DesktopConnectionRegistration,
  DesktopCredential,
  DesktopPreparedConnection,
  DesktopSshTarget,
} from "@gitgui/contracts/desktop";
import {
  type EnvironmentDescriptor as EnvironmentDescriptorType,
  EnvironmentId,
  PROTOCOL_VERSION,
  type SshEnvironmentTarget,
} from "@gitgui/contracts/environment";
import { protocolCompatibilityError, sshTargetKey } from "@gitgui/client-runtime/connection";
import {
  BearerConnectionCredential,
  ConnectionCredential,
  PrimaryConnectionRegistration,
  type PlatformConnectionRegistration,
} from "@gitgui/client-runtime/connection/catalog";
import { PrimaryConnectionTarget } from "@gitgui/client-runtime/connection/model";
import { ConnectionCredentialStore } from "@gitgui/client-runtime/connection/credentialStore";
import { layer as connectionLayer } from "@gitgui/client-runtime/connection/layer";
import * as Connectivity from "@gitgui/client-runtime/connection/connectivity";
import * as ConnectionWakeups from "@gitgui/client-runtime/connection/wakeups";
import { bootstrapRemoteBearerSession, fetchRemoteSessionState } from "@gitgui/client-runtime/authorization/remote";
import { mapRemoteEnvironmentError, environmentMismatchError } from "@gitgui/client-runtime/connection/errors";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
} from "@gitgui/client-runtime/connection/model";
import { fetchRemoteEnvironmentDescriptor } from "@gitgui/client-runtime/environment/descriptor";
import { environmentName, parseEnvironmentNames } from "@gitgui/client-runtime/environment/names";
import { layerRemoteHttpClient } from "@gitgui/client-runtime/rpc/http";
import * as ClientCapabilities from "@gitgui/client-runtime/platform/capabilities";
import { layerConnectionPersistence } from "@gitgui/client-runtime/platform/catalog";
import { EnvironmentOwnedDataCleanup } from "@gitgui/client-runtime/platform/persistence";
import { LocalStorageWorkspaceMetadataAdapter, isRecord } from "../client-runtime/metadata";
import { RepositoryCatalogCache } from "./repository-catalog-cache";

/** Idempotent cleanup shared by normal removal and journal recovery. */
export async function clearEnvironmentOwnedData(storage: Storage, environmentId: string): Promise<void> {
  await new LocalStorageWorkspaceMetadataAdapter(storage).remove({ environmentId });
  new RepositoryCatalogCache(storage).remove(environmentId);
}
import type { EnvironmentCatalogBackend } from "@gitgui/client-runtime/platform/catalog";
import {
  PERSISTED_ENVIRONMENT_SCHEMA_VERSION,
  PersistedEnvironmentRecord,
  type PersistedEnvironmentCatalog,
} from "@gitgui/client-runtime/platform/records";
import * as PlatformConnectionSource from "@gitgui/client-runtime/platform/source";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

const CATALOG_KEY = "gitgui.connections.v3";
const SELECTED_KEY = "gitgui.selectedEnvironment.v3";
const CREDENTIAL_PREFIX = "gitgui.credential.v3.";
const NAMES_KEY = "gitgui.environmentNames.v1";

export async function readEnvironmentNames(options: WebConnectionOptions): Promise<Readonly<Record<string, string>>> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    if (options.desktop) {
      const names = await Promise.race([
        options.desktop.getEnvironmentNames(),
        new Promise<undefined>((resolve) => { deadline = setTimeout(() => resolve(undefined), 1_000); }),
      ]);
      return parseEnvironmentNames(names);
    }
    return parseEnvironmentNames(JSON.parse(options.storage.getItem(NAMES_KEY) ?? "{}"));
  } catch {
    // An unavailable presentation preference must not prevent connections.
    return {};
  } finally {
    clearTimeout(deadline);
  }
}

export async function writeEnvironmentName(options: WebConnectionOptions, id: string, name: string | null): Promise<void> {
  const value = name === null ? null : environmentName(name);
  if (options.desktop) return await options.desktop.setEnvironmentName(id, value);
  const raw = options.storage.getItem(NAMES_KEY);
  let previous: Readonly<Record<string, string>>;
  let invalid = false;
  try {
    const parsed: unknown = JSON.parse(raw ?? "{}");
    previous = parseEnvironmentNames(parsed);
    const validRecord = isRecord(parsed)
      && Object.entries(parsed).every(([key, value]) => typeof value === "string" && previous[key] === value);
    invalid = !validRecord;
  }
  catch {
    invalid = true;
    previous = {};
  }
  // Preserve unreadable or partially invalid user data before repairing it.
  if (invalid && raw !== null) options.storage.setItem(`${NAMES_KEY}.invalid.${crypto.randomUUID()}`, raw);
  options.storage.setItem(NAMES_KEY, JSON.stringify(Object.fromEntries([
    ...Object.entries(previous).filter(([key]) => key !== id),
    ...(value === null ? [] : [[id, value]]),
  ])));
}

export interface WebConnectionOptions {
  readonly desktop: DesktopBridge | null;
  readonly storage: Storage;
  readonly fetchFn: typeof globalThis.fetch;
  readonly onSshCleanup?: (status: { readonly operationId?: string; readonly outcome: "retained" | "cleanup-pending" }) => void;
}

export function readDesktopBridge(): DesktopBridge | null {
  return (globalThis as { desktopBridge?: DesktopBridge | null }).desktopBridge ?? null;
}

/* -------------------------------------------------------------------------- */
/* Catalog persistence                                                        */
/* -------------------------------------------------------------------------- */

const readBrowserCatalog = (storage: Storage): readonly unknown[] => {
  // Removal recovery uses this catalog as authority. Unreadable/corrupt state
  // must block cleanup rather than masquerade as an empty registration list.
  const raw = storage.getItem(CATALOG_KEY);
  if (raw === null) return [];
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || value.schemaVersion !== PERSISTED_ENVIRONMENT_SCHEMA_VERSION || !Array.isArray(value.environments)) {
    throw new TypeError("Invalid connection catalog");
  }
  return value.environments;
};

const selectedEnvironment = (storage: Storage) => {
  const selected = Schema.decodeUnknownOption(EnvironmentId)(storage.getItem(SELECTED_KEY));
  return Option.isSome(selected) ? { selectedEnvironmentId: selected.value } : {};
};

// Selection is a separate client setting. Catalog writes may clear it only
// when they actually remove the selected saved environment, never overwrite it
// with a snapshot taken before a user changed selection.
const clearRemovedSelection = (
  storage: Storage,
  previous: ReadonlyArray<{ readonly environmentId: string }>,
  next: ReadonlyArray<{ readonly environmentId: string }>,
) => {
  const selected = storage.getItem(SELECTED_KEY);
  if (selected !== null && previous.some((entry) => entry.environmentId === selected) &&
      !next.some((entry) => entry.environmentId === selected)) storage.removeItem(SELECTED_KEY);
};

const decodeRecord = (value: unknown) => {
  const decoded = Schema.decodeUnknownOption(PersistedEnvironmentRecord)(value);
  if (Option.isNone(decoded)) throw new TypeError("Invalid connection registration");
  const record = decoded.value;
  const { environmentId, registration, profiles, routes } = record;
  if (registration.target.environmentId !== environmentId || registration.profile.environmentId !== environmentId ||
      profiles?.some((profile) => profile.environmentId !== environmentId) ||
      routes.some((route) => route.environmentId !== environmentId)) {
    throw new TypeError("Connection registration identity mismatch");
  }
  const legacy = value as { registration: { credential?: unknown } };
  return { record, credential: legacy.registration.credential };
};

/** Validate every identity before migrating any inline credential. */
const finishCatalogRead = async (
  storage: Storage, backend: EnvironmentCatalogBackend, decoded: readonly ReturnType<typeof decodeRecord>[],
): Promise<PersistedEnvironmentCatalog> => {
  const catalog: PersistedEnvironmentCatalog = {
    schemaVersion: PERSISTED_ENVIRONMENT_SCHEMA_VERSION,
    environments: decoded.map(({ record }) => record),
    ...selectedEnvironment(storage),
  };
  const legacy = decoded.filter(({ credential }) => credential !== undefined);
  for (const { record, credential } of legacy) {
    const bearer = Schema.decodeUnknownOption(ConnectionCredential)(credential);
    if (Option.isSome(bearer) && await backend.readCredential(record.environmentId) === undefined) {
      await backend.writeCredential(record.environmentId, bearer.value);
    }
  }
  if (legacy.length) await backend.write(catalog);
  return catalog;
};

class LocalStorageCatalogBackend implements EnvironmentCatalogBackend {
  // A browser origin has no protected credential store. Keep bearer sessions
  // only for this connection layer's lifetime; the catalog remains durable.
  private readonly credentials = new Map<string, ConnectionCredential>();
  constructor(private readonly storage: Storage) {}

  async read(): Promise<PersistedEnvironmentCatalog> {
    // Primary and removed environments may not have a catalog record. Retire
    // every old secret key even when the catalog cannot be read, retaining
    // valid values only for this page lifetime.
    const keys = Array.from({ length: this.storage.length }, (_, index) => this.storage.key(index))
      .filter((key): key is string => key !== null && key.startsWith(CREDENTIAL_PREFIX));
    for (const key of keys) this.retireLegacyCredential(key);
    return finishCatalogRead(this.storage, this, readBrowserCatalog(this.storage).map(decodeRecord));
  }

  async write(catalog: PersistedEnvironmentCatalog) {
    const previous = readBrowserCatalog(this.storage).map((value) => decodeRecord(value).record);
    this.storage.setItem(CATALOG_KEY, JSON.stringify({
      schemaVersion: PERSISTED_ENVIRONMENT_SCHEMA_VERSION,
      environments: catalog.environments,
    }));
    clearRemovedSelection(this.storage, previous, catalog.environments);
  }

  private retireLegacyCredential(key: string) {
    const raw = this.storage.getItem(key);
    if (raw === null) return;
    try {
      const id = decodeURIComponent(key.slice(CREDENTIAL_PREFIX.length));
      const decoded = Schema.decodeUnknownOption(ConnectionCredential)(JSON.parse(raw));
      if (!this.credentials.has(id) && Option.isSome(decoded)) this.credentials.set(id, decoded.value);
    } catch { /* Invalid legacy secrets are retired, never copied to the catalog. */ }
    this.storage.removeItem(key);
  }

  async readCredential(environmentId: string): Promise<ConnectionCredential | undefined> {
    this.retireLegacyCredential(CREDENTIAL_PREFIX + encodeURIComponent(environmentId));
    return this.credentials.get(environmentId);
  }

  async writeCredential(environmentId: string, credential: ConnectionCredential) {
    this.storage.removeItem(CREDENTIAL_PREFIX + encodeURIComponent(environmentId));
    this.credentials.set(environmentId, credential);
  }

  async removeCredential(environmentId: string) {
    this.credentials.delete(environmentId);
    this.storage.removeItem(CREDENTIAL_PREFIX + encodeURIComponent(environmentId));
  }
}

const desktopRegistration = (environment: PersistedEnvironmentRecord): DesktopConnectionRegistration => ({
  environmentId: environment.environmentId,
  displayName: environment.registration.target.label,
  record: JSON.stringify(environment),
  capabilities: [],
  protocolVersion: PROTOCOL_VERSION,
});

const desktopCredential = (credential: ConnectionCredential): DesktopCredential => ({
  kind: "bearer",
  token: credential.token,
  ...(credential.expiresAt === undefined ? {} : { expiresAt: credential.expiresAt }),
});

class DesktopCatalogBackend implements EnvironmentCatalogBackend {
  constructor(
    private readonly desktop: DesktopBridge,
    private readonly storage: Storage,
  ) {}

  async read(): Promise<PersistedEnvironmentCatalog> {
    const records = await this.desktop.listConnectionRegistrations();
    const decoded = records.map((entry) => {
      const value = decodeRecord(JSON.parse(entry.record));
      if (value.record.environmentId !== entry.environmentId) throw new TypeError("Connection registration identity mismatch");
      return value;
    });
    return finishCatalogRead(this.storage, this, decoded);
  }

  async write(catalog: PersistedEnvironmentCatalog) {
    const existing = await this.desktop.listConnectionRegistrations();
    const wanted = new Set<string>(
      catalog.environments.map((environment) => environment.environmentId as string),
    );
    for (const record of existing) {
      if (!wanted.has(record.environmentId)) {
        await this.desktop.removeConnectionRegistration(record.environmentId);
      }
    }
    for (const environment of catalog.environments) {
      await this.desktop.saveConnectionRegistration(desktopRegistration(environment));
    }
    clearRemovedSelection(this.storage, existing, catalog.environments);
  }

  async writeWithCredential(catalog: PersistedEnvironmentCatalog, environmentId: string, credential: ConnectionCredential) {
    const environment = catalog.environments.find((entry) => entry.environmentId === environmentId);
    if (environment === undefined) throw new Error("The connection registration is missing");
    await this.desktop.saveConnectionRegistration(desktopRegistration(environment), desktopCredential(credential));
  }

  async readCredential(environmentId: string): Promise<ConnectionCredential | undefined> {
    const credential = await this.desktop.getCredential(environmentId);
    if (!credential) return undefined;
    const decoded = Schema.decodeUnknownOption(ConnectionCredential)({
      _tag: "BearerConnectionCredential",
      token: credential.token,
      ...(credential.expiresAt === undefined ? {} : { expiresAt: credential.expiresAt }),
    });
    return decoded._tag === "Some" ? decoded.value : undefined;
  }

  async writeCredential(environmentId: string, credential: ConnectionCredential) {
    await this.desktop.setCredential(environmentId, desktopCredential(credential));
  }

  async removeCredential(environmentId: string) {
    await this.desktop.removeCredential(environmentId);
  }
}

/**
 * The selected environment is client-owned and lives beside the catalog.
 */
export const readSelectedEnvironmentId = (options: WebConnectionOptions): string | undefined =>
  selectedEnvironment(options.storage).selectedEnvironmentId;

export const writeSelectedEnvironmentId = (options: WebConnectionOptions, environmentId: string): void => {
  options.storage.setItem(SELECTED_KEY, environmentId);
};

export const createCatalogBackend = (options: WebConnectionOptions): EnvironmentCatalogBackend =>
  options.desktop
    ? new DesktopCatalogBackend(options.desktop, options.storage)
    : new LocalStorageCatalogBackend(options.storage);

/* -------------------------------------------------------------------------- */
/* Platform services                                                          */
/* -------------------------------------------------------------------------- */

export const validateDirectEndpoint = (endpoint: string, desktop: boolean): void => {
  const url = new URL(endpoint);
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("Connection URLs cannot contain credentials, query parameters, or fragments");
  }
  const loopback =
    url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Connection URLs must use HTTP or HTTPS");
  }
  if (url.pathname !== "/") {
    throw new Error("Use the server origin without a path prefix");
  }
  if (!desktop && url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("Browser connections require HTTPS except on loopback");
  }
  if (!desktop && window.location.protocol === "https:" && url.protocol !== "https:") {
    throw new Error("An HTTPS client cannot connect to an HTTP backend");
  }
};

export const toWebSocketBaseUrl = (httpUrl: string): string => {
  const url = new URL(httpUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
};

export interface PrimaryEnvironment {
  readonly httpUrl: string;
  readonly descriptor: EnvironmentDescriptorType;
  readonly credential?: DesktopCredential;
}

export const fetchDescriptor = (httpUrl: string) =>
  fetchRemoteEnvironmentDescriptor({ httpBaseUrl: httpUrl }).pipe(Effect.mapError(mapRemoteEnvironmentError));

const fetchPlatformDescriptor = (httpUrl: string, fetchFn: typeof globalThis.fetch) =>
  fetchDescriptor(httpUrl).pipe(Effect.provide(layerRemoteHttpClient(fetchFn)));

const desktopFailure = (cause: unknown) => new ConnectionTransientError({
  reason: "remote-unavailable", detail: cause instanceof Error ? cause.message : "The desktop environment is unavailable.",
});

// The preload reconstructs a typed error from a bounded IPC result. Diagnostic
// text is presentation only, never the reconnect classification contract.
const sshFailure = (cause: unknown): ConnectionAttemptError => {
  const detail = cause instanceof Error ? cause.message : "The SSH connection is unavailable.";
  const category = typeof cause === "object" && cause !== null && "category" in cause
    ? cause.category : "transport";
  switch (category) {
    case "authentication": case "cancelled":
      return new ConnectionBlockedError({ reason: "authentication", detail });
    case "permission": return new ConnectionBlockedError({ reason: "permission", detail });
    case "unsupported": return new ConnectionBlockedError({ reason: "unsupported", detail });
    case "configuration": case "identity":
      return new ConnectionBlockedError({ reason: "configuration", detail });
    default: return desktopFailure(cause);
  }
};

/**
 * The browser's primary endpoint and bootstrap grant.
 *
 * These are read once, when the connection layer is created. The client's
 * routes own the address bar afterwards, so the endpoint must not depend on
 * the path that happens to be open.
 */
interface BrowserPrimaryHint {
  readonly endpoint: string;
  readonly credential?: DesktopCredential;
}

const grantFields = ["token", "bootstrap", "session_token"];

const readBrowserPrimaryHint = (): BrowserPrimaryHint => {
  const page = new URL(window.location.href);
  const endpoint = page.searchParams.get("server")?.trim() || page.origin;
  const fragment = new URLSearchParams(page.hash.slice(1));
  for (const field of grantFields) {
    const token = fragment.get(field);
    if (token !== null) return { endpoint, credential: { kind: field === "session_token" ? "bearer" : "pairing", token } };
  }
  return { endpoint };
};

/** Owns the initial browser fragment grant for exactly one connection layer. */
export class BrowserPrimaryHintOwner {
  private hint?: BrowserPrimaryHint;
  private generation = 0;
  private readonly credentialWrites = Semaphore.makeUnsafe(1);

  read(): BrowserPrimaryHint {
    if (!this.hint) {
      const hint = readBrowserPrimaryHint();
      this.hint = this.generation ? { endpoint: hint.endpoint } : hint;
    }
    return this.hint;
  }

  get revision(): number { return this.generation; }

  retireGrant(): void {
    this.generation += 1;
    if (this.hint) this.hint = { endpoint: this.hint.endpoint };
  }

  writeIfCurrent(revision: number, write: Effect.Effect<void, ConnectionAttemptError>): Effect.Effect<boolean, ConnectionAttemptError> {
    return this.credentialWrites.withPermit(Effect.suspend(() =>
      revision === this.generation ? write.pipe(Effect.as(true)) : Effect.succeed(false),
    ));
  }

  replaceCredential(write: Effect.Effect<void, ConnectionAttemptError>): Effect.Effect<void, ConnectionAttemptError> {
    return Effect.suspend(() => {
      // Invalidate old attempts before waiting for a write already in progress.
      this.retireGrant();
      return this.credentialWrites.withPermit(write);
    });
  }
}

/**
 * The router can restore an earlier hash. Scrub grant fields whenever present
 * and keep the original spelling of unrelated anchors and encoded values.
 */
const clearBrowserPrimaryFragment = (): void => {
  if (typeof window === "undefined") return;
  const page = new URL(window.location.href);
  if (!page.hash) return;
  const fields = page.hash.slice(1).split("&");
  const kept = fields.filter((field) => {
    const params = new URLSearchParams(field);
    return !grantFields.some((key) => params.has(key));
  });
  if (kept.length === fields.length) return;
  page.hash = kept.join("&");
  history.replaceState(history.state, "", page);
};

const readPrimaryEnvironment = (
  options: WebConnectionOptions,
  browserHint: BrowserPrimaryHintOwner,
) => {
  // Read before routing changes the address bar; the owner can later discard
  // the grant without changing the selected primary endpoint.
  if (!options.desktop) browserHint.read();
  return Effect.gen(function* () {
    if (options.desktop) {
      const prepared: DesktopPreparedConnection = yield* Effect.tryPromise({
        try: () => options.desktop!.getPrimaryEnvironment(), catch: desktopFailure,
      });
      const descriptor = yield* fetchPlatformDescriptor(prepared.httpUrl, options.fetchFn);
      return {
        httpUrl: prepared.httpUrl,
        descriptor,
        ...(prepared.credential === undefined ? {} : { credential: prepared.credential }),
      };
    }
    clearBrowserPrimaryFragment();
    const hint = browserHint.read();
    const endpoint = hint.endpoint;
    yield* Effect.try({
      try: () => validateDirectEndpoint(endpoint, false),
      catch: () => new ConnectionBlockedError({ reason: "configuration", detail: "The primary environment endpoint is invalid." }),
    });
    const descriptor = yield* fetchPlatformDescriptor(endpoint, options.fetchFn);
    return {
      httpUrl: endpoint,
      descriptor,
      ...(hint.credential === undefined ? {} : { credential: hint.credential }),
    };
  });
};

/** Shared by discovery and an explicit desktop restart. */
export const primaryConnectionRegistration = (primary: {
  readonly httpUrl: string;
  readonly descriptor: { readonly environmentId: string; readonly label: string };
}) => new PrimaryConnectionRegistration({ target: new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make(primary.descriptor.environmentId),
  label: primary.descriptor.label,
  httpBaseUrl: primary.httpUrl,
  wsBaseUrl: toWebSocketBaseUrl(primary.httpUrl),
}) });

// As in T3's platform source, discovery polls topology independently of the
// supervisor's transport retry loop. A failed refresh retains the last entry.
const makePrimarySource = (readPrimary: Effect.Effect<PrimaryEnvironment, ConnectionAttemptError>) =>
  Effect.gen(function* () {
    const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
    const connectivity = yield* Connectivity.Connectivity;
    const triggers = Stream.mergeAll({ concurrency: "unbounded" })([
      Stream.tick("3 seconds").pipe(Stream.map(() => undefined)),
      wakeups.changes.pipe(Stream.map(() => undefined)),
      connectivity.changes.pipe(Stream.filter((status) => status === "online"), Stream.map(() => undefined)),
    ]);
    return PlatformConnectionSource.PlatformConnectionSource.of({
      registrations: triggers.pipe(
        Stream.mapEffect(() => readPrimary.pipe(
          Effect.map((primary) => Option.some([primaryConnectionRegistration(primary)] as ReadonlyArray<PlatformConnectionRegistration>)),
          Effect.catch(() => Effect.succeed(Option.none<ReadonlyArray<PlatformConnectionRegistration>>())),
        )),
        Stream.filter(Option.isSome),
        Stream.map((registration) => registration.value),
        Stream.changesWith((previous: ReadonlyArray<PlatformConnectionRegistration>, current) => Equal.equals(previous, current)),
      ),
    });
  });

/**
 * The primary environment's bearer session.
 *
 * The desktop shell owns the bootstrap credential; the client exchanges it for
 * a scoped bearer session and keeps that session until it expires.
 *
 * A development environment that does not require authentication accepts a
 * client that presents no credential at all and answers with its anonymous
 * session. The empty bearer is how that request is expressed: the
 * Authorization header is left off entirely.
 */
const ANONYMOUS_BEARER = "";

const makePrimaryEnvironmentAuth = (
  readPrimary: Effect.Effect<PrimaryEnvironment, ConnectionAttemptError>,
  browserHint: BrowserPrimaryHintOwner,
) =>
  Effect.gen(function* () {
    const credentials = yield* ConnectionCredentialStore;
    const httpClient = yield* HttpClient.HttpClient;
    const bearerToken = Effect.gen(function* () {
      const revision = browserHint.revision;
      const primary = yield* readPrimary;
      const incompatible = protocolCompatibilityError(primary.descriptor);
      if (incompatible) return yield* incompatible;
      const environmentId = primary.descriptor.environmentId;
      const cached = Option.getOrUndefined(yield* credentials.get(environmentId));
      const saved = cached === undefined ? undefined : { kind: "bearer", token: cached.token };
      const grant = primary.credential;
      if (saved === undefined && grant === undefined) {
        // Without a credential the client can still reach an environment that
        // does not require authentication. It presents no bearer and receives
        // the anonymous session.
        if (primary.descriptor.auth.required) return Option.none<string>();
        return Option.some(ANONYMOUS_BEARER);
      }
      const credential = yield* authorizeConnectionCredential(primary.httpUrl, environmentId, saved ?? grant).pipe(
        Effect.catch((error) => {
          // Rust's in-memory sessions can disappear before their expiry when
          // the server restarts. Only rejection authorizes using a fresh grant;
          // permission and transient failures stay with the supervisor.
          if (error.reason !== "authentication") return Effect.fail(error);
          if (!primary.descriptor.auth.required && revision === 0) {
            // The environment no longer requires authentication, so a stale
            // credential must not block its anonymous session. An explicit
            // replacement, however, must never be expanded to anonymous scopes.
            return Effect.succeed(new BearerConnectionCredential({ token: ANONYMOUS_BEARER }));
          }
          if (saved === undefined || grant === undefined || browserHint.revision !== revision) return Effect.fail(error);
          return authorizeConnectionCredential(primary.httpUrl, environmentId, grant);
        }),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      const stored = yield* browserHint.writeIfCurrent(revision, credentials.put(environmentId, credential));
      if (!stored || browserHint.revision !== revision) {
        return yield* new ConnectionTransientError({ reason: "transport", detail: "Primary authentication changed during connection." });
      }
      return Option.some(credential.token);
    });
    return ClientCapabilities.PrimaryEnvironmentAuth.of({ bearerToken });
  });

/** Bearer sessions are validated; only bootstrap/pairing grants are exchanged. */
export const authorizeConnectionCredential = (
  httpUrl: string,
  environmentId: EnvironmentId,
  credential?: { readonly kind: string; readonly token: string },
) => Effect.gen(function* () {
  if (credential === undefined) {
    return yield* new ConnectionBlockedError({ reason: "authentication", detail: "A pairing token is required to add this environment." });
  }
  if (credential.kind === "bearer") {
    const session = yield* fetchRemoteSessionState({ httpBaseUrl: httpUrl, bearerToken: credential.token })
      .pipe(Effect.mapError(mapRemoteEnvironmentError));
    if (session.environmentId !== environmentId) {
      return yield* environmentMismatchError({ expected: environmentId, actual: session.environmentId });
    }
    return new BearerConnectionCredential({ token: credential.token, expiresAt: session.expiresAtUnixMs });
  }
  // The server grants bootstrap catalog management and limits pairing grants.
  // Downscoping both to Git operations prevents the desktop from opening repos.
  const exchanged = yield* bootstrapRemoteBearerSession({
    httpBaseUrl: httpUrl, credential: credential.token,
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));
  return new BearerConnectionCredential({ token: exchanged.access_token, expiresAt: Date.now() + exchanged.expires_in * 1_000 });
});

const desktopSshTarget = (target: SshEnvironmentTarget): DesktopSshTarget => ({
  kind: "ssh", host: target.alias || target.hostname,
  ...(target.username === undefined ? {} : { user: target.username }),
  ...(target.port === undefined ? {} : { port: target.port }),
  ...(target.identityFile === undefined ? {} : { identityFile: target.identityFile }),
  ...(target.remoteDataDirectory === undefined ? {} : { remoteDataDirectory: target.remoteDataDirectory }),
});

/** The desktop owns SSH resources; all environment auth stays on direct HTTP. */
const makeSshEnvironmentGateway = (options: WebConnectionOptions) =>
  Effect.gen(function* () {
    const desktop = options.desktop;
    const httpClient = yield* HttpClient.HttpClient;
    const activeRoutes = new Map<string, { readonly operationId: string; readonly target: string; readonly cancel: Effect.Effect<void> }>();
    yield* Effect.addFinalizer(() => Effect.forEach(activeRoutes.values(), (entry) => entry.cancel,
      { concurrency: "unbounded", discard: true }));
    const acquire = (input: {
      readonly expectedEnvironmentId?: EnvironmentId;
      readonly target: SshEnvironmentTarget;
      readonly bearerToken?: string;
      readonly credential?: { readonly kind: string; readonly token: string };
    }) => Effect.gen(function* () {
      const operationId = crypto.randomUUID();
      let handedOff = false;
      const cancel = yield* Effect.cached(Effect.tryPromise(() => desktop!.cancelSshConnection(operationId)).pipe(
        Effect.catch(() => Effect.succeed("cleanup-pending" as const)),
        Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.succeed("cleanup-pending" as const) }),
        Effect.tap((outcome) => Effect.sync(() => {
          if (outcome === "cleanup-pending" || outcome === "retained") options.onSshCleanup?.({ operationId, outcome });
        })),
        Effect.asVoid,
      ));
      // Install cleanup before the first IPC call; success cannot cross an
      // interruption boundary without an owner. Handoff disarms this scope.
      yield* Effect.addFinalizer(() => handedOff ? Effect.void : cancel);
      return yield* Effect.gen(function* () {
        if (!desktop) {
          return yield* new ConnectionBlockedError({
            reason: "configuration",
            detail: "SSH environments require the GitGui desktop app.",
          });
        }
        const prepared = yield* Effect.tryPromise({
          try: () => desktop.ensureSshConnection(desktopSshTarget(input.target), {
            operationId,
            ...(input.expectedEnvironmentId === undefined ? {} : { expectedEnvironmentId: input.expectedEnvironmentId }),
          }),
          catch: sshFailure,
        });
        if (prepared.ssh?.operationId !== operationId || !prepared.ssh.remoteDataDirectory) {
          return yield* new ConnectionBlockedError({ reason: "unsupported", detail: "The desktop SSH service does not support recoverable acquisition. Update GitGui." });
        }
        const endpoint = new URL(prepared.httpUrl);
        if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
          return yield* new ConnectionBlockedError({ reason: "configuration", detail: "The desktop SSH service returned an invalid loopback forward." });
        }
        const descriptor = yield* fetchPlatformDescriptor(prepared.httpUrl, options.fetchFn);
        if (descriptor.environmentId !== prepared.descriptor.environmentId) {
          return yield* environmentMismatchError({ expected: EnvironmentId.make(prepared.descriptor.environmentId), actual: descriptor.environmentId });
        }
        if (input.expectedEnvironmentId !== undefined && descriptor.environmentId !== input.expectedEnvironmentId) {
          return yield* environmentMismatchError({ expected: input.expectedEnvironmentId, actual: descriptor.environmentId });
        }
        const incompatible = protocolCompatibilityError(descriptor);
        if (incompatible) return yield* incompatible;
        const environmentId = descriptor.environmentId;
        const pair = Effect.gen(function* () {
          const grant = yield* Effect.tryPromise({
            try: () => desktop.issueSshPairingCredential(operationId, environmentId), catch: sshFailure,
          });
          return yield* authorizeConnectionCredential(prepared.httpUrl, environmentId, grant);
        });
        const saved = input.bearerToken === undefined ? undefined : { kind: "bearer", token: input.bearerToken };
        const supplied = saved ?? input.credential;
        const credential = yield* (supplied === undefined ? pair : authorizeConnectionCredential(prepared.httpUrl, environmentId, supplied).pipe(
          Effect.catch((error) => {
            return supplied.kind === "bearer" && error.reason === "authentication" ? pair : Effect.fail(error);
          }),
        ));
        return {
          bootstrap: {
            httpBaseUrl: prepared.httpUrl,
            wsBaseUrl: toWebSocketBaseUrl(prepared.httpUrl),
            environmentId,
          },
          bearerToken: credential.token,
          descriptor,
          target: { ...input.target, remoteDataDirectory: prepared.ssh.remoteDataDirectory },
          commit: Effect.tryPromise({ try: () => desktop.claimSshConnection(operationId, environmentId), catch: sshFailure }),
          handoff: (connectionId: string) => Effect.gen(function* () {
            handedOff = true;
            const routeKey = JSON.stringify([environmentId, connectionId]);
            const address = JSON.stringify([environmentId, sshTargetKey(input.target), prepared.ssh!.remoteDataDirectory]);
            const retired: Effect.Effect<void>[] = [];
            for (const [key, entry] of activeRoutes) {
              if (key === routeKey || entry.target === address) {
                activeRoutes.delete(key); retired.push(entry.cancel);
              }
            }
            activeRoutes.set(routeKey, { operationId, target: address, cancel });
            yield* Effect.forEach(retired, (release) => release, { concurrency: "unbounded", discard: true });
          }),
          cancel,
        };
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.onExit((exit) => Exit.isSuccess(exit) ? Effect.void : cancel),
      );
    });

    const prepare: ClientCapabilities.SshEnvironmentGateway["Service"]["prepare"] = acquire;

    const disconnect: ClientCapabilities.SshEnvironmentGateway["Service"]["disconnect"] = (target) =>
      Effect.gen(function* () {
        if (!desktop) return;
        // Removal must release the environment lease even when IPC never
        // answers. The desktop's durable journal retains ownership uncertainty.
        const outcomes = yield* Effect.tryPromise(() => desktop.disconnectSshConnection(desktopSshTarget(target))).pipe(
          Effect.catch(() => Effect.succeed([{ outcome: "cleanup-pending" as const }])),
          Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.succeed([{ outcome: "cleanup-pending" as const }]) }),
        );
        // A shared server can be retained after this operation is released.
        // Unconfirmed handles still need their cancellation finalizer.
        for (const status of outcomes) {
          if (status.outcome !== "cleanup-pending") {
            for (const [key, entry] of activeRoutes) {
              if (entry.operationId === status.operationId) activeRoutes.delete(key);
            }
          }
          if (status.outcome === "retained" || status.outcome === "cleanup-pending") {
            options.onSshCleanup?.({ ...status, outcome: status.outcome });
          }
        }
      });

    return ClientCapabilities.SshEnvironmentGateway.of({ prepare, provision: (target, credential, expectedEnvironmentId) => acquire({ target,
      ...(credential === undefined ? {} : { credential }),
      ...(expectedEnvironmentId === undefined ? {} : { expectedEnvironmentId }),
    }), disconnect });
  });

const makeConnectivity = () => {
  const changes = Stream.callback<"online" | "offline">((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const online = () => Queue.offerUnsafe(queue, "online");
        const offline = () => Queue.offerUnsafe(queue, "offline");
        window.addEventListener("online", online);
        window.addEventListener("offline", offline);
        return () => {
          window.removeEventListener("online", online);
          window.removeEventListener("offline", offline);
        };
      }),
      (release) => Effect.sync(release),
    ),
  );
  const status = Effect.sync<"online" | "offline">(() => (navigator.onLine ? "online" : "offline"));
  return Connectivity.layer({ status, changes });
};

const makeWakeups = (options: WebConnectionOptions) => {
  const changes = Stream.callback<ConnectionWakeups.ConnectionWakeup>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const focus = () => Queue.offerUnsafe(queue, "application-active");
        const visibility = () => {
          if (document.visibilityState === "visible") focus();
        };
        window.addEventListener("focus", focus);
        document.addEventListener("visibilitychange", visibility);
        const unsubscribeDesktop = options.desktop?.onApplicationWakeup(focus);
        return () => {
          window.removeEventListener("focus", focus);
          document.removeEventListener("visibilitychange", visibility);
          unsubscribeDesktop?.();
        };
      }),
      (release) => Effect.sync(release),
    ),
  );
  return ConnectionWakeups.layer({ changes });
};

/**
 * The application's connection layer.
 *
 * The runtime's own layer provides the registry, the resolver, the driver, and
 * the RPC session. This layer adds the platform services it needs.
 */
export const webConnectionLayer = (
  options: WebConnectionOptions,
  backend = createCatalogBackend(options),
  browserHint = new BrowserPrimaryHintOwner(),
) => {
  const layerPersistence = layerConnectionPersistence(backend);
  const readPrimary = readPrimaryEnvironment(options, browserHint);
  const layerHttp = layerRemoteHttpClient(options.fetchFn);
  const layerPresentation = Layer.succeed(ClientCapabilities.ClientPresentation, {
    metadata: {
      surface: options.desktop ? "desktop" : "web",
      deviceType: "desktop",
    },
  });
  const layerSignals = Layer.mergeAll(makeConnectivity(), makeWakeups(options));
  const layerSource = Layer.effect(PlatformConnectionSource.PlatformConnectionSource, makePrimarySource(readPrimary))
    .pipe(Layer.provide(layerSignals));
  const layerPlatform = Layer.mergeAll(
    layerPresentation,
    Layer.effect(ClientCapabilities.PrimaryEnvironmentAuth, makePrimaryEnvironmentAuth(readPrimary, browserHint)),
    Layer.effect(ClientCapabilities.SshEnvironmentGateway, makeSshEnvironmentGateway(options)),
    layerSource,
    Layer.succeed(EnvironmentOwnedDataCleanup, {
      clear: (environmentId) => Effect.promise(async () => {
        await writeEnvironmentName(options, environmentId, null);
        await clearEnvironmentOwnedData(options.storage, environmentId);
      }),
    }),
    layerSignals,
  ).pipe(Layer.provideMerge(layerPersistence), Layer.provideMerge(layerHttp));
  const layerDependencies = Layer.mergeAll(layerPlatform, Socket.layerWebSocketConstructorGlobal);
  return Layer.provideMerge(connectionLayer, layerDependencies);
};

export type WebConnectionLayer = ReturnType<typeof webConnectionLayer>;
