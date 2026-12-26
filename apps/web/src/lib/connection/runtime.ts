import { EnvironmentId, isValidEnvironmentId } from "@gitgui/contracts/environment";
import type { DesktopSshTarget } from "@gitgui/contracts/desktop";
import { getContext, setContext } from "svelte";
import {
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  GitGuiClient,
  AVAILABLE_CONNECTION_STATE,
  protocolCompatibilityError,
  type ConnectionCatalogEntry,
  type ConnectionRegistration,
  type SupervisorConnectionState,
} from "@gitgui/client-runtime";
import * as EnvironmentRegistry from "@gitgui/client-runtime/connection/registry";
import { ConnectionCredentialStore } from "@gitgui/client-runtime/connection/credentialStore";
import * as EnvironmentSupervisor from "@gitgui/client-runtime/connection/supervisor";
import { ConnectionWakeups, shouldResubscribeAfterWakeup } from "@gitgui/client-runtime/connection/wakeups";
import { ConnectionOnboarding } from "@gitgui/client-runtime/connection/onboarding";
import { defaultEnvironmentName, environmentName } from "@gitgui/client-runtime/environment/names";
import type { RpcSession } from "@gitgui/client-runtime/rpc/session";
import { request as environmentRequest } from "@gitgui/client-runtime/rpc";
import type { GitGuiRpcMethod, GitGuiRpcMethods } from "@gitgui/client-runtime/rpc";
import { groupRepositoryCatalogs, type RepositoryGroup, type ScopedRepositorySummary } from "@gitgui/client-runtime/workspace";
import type { RepositorySummary } from "@gitgui/contracts";
import { ConnectionBlockedError } from "@gitgui/client-runtime/connection/model";
import { ClientWorkspace, LocalStorageWorkspaceMetadataAdapter, type ClientWorkspaceState } from "../client-runtime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RepositoryCatalogCache } from "./repository-catalog-cache";
import { EnvironmentWorkspaceData, type EnvironmentWorkspaceView } from "./environment-workspace";
import { EnvironmentWorkspaceRemovalJournal } from "../client-runtime/application-workspace-metadata";
import {
  BrowserPrimaryHintOwner,
  authorizeConnectionCredential,
  fetchDescriptor,
  readDesktopBridge,
  readEnvironmentNames,
  writeEnvironmentName,
  primaryConnectionRegistration,
  readSelectedEnvironmentId,
  toWebSocketBaseUrl,
  validateDirectEndpoint,
  webConnectionLayer,
  writeSelectedEnvironmentId,
  type WebConnectionLayer,
  type WebConnectionOptions,
} from "./platform";

const CONTEXT_KEY = Symbol("gitgui.connection-runtime");

export interface EnvironmentRegistrationView {
  readonly environmentId: string;
  readonly displayName: string;
  readonly target: { readonly kind: string };
}

export interface EnvironmentEntryView {
  readonly registration: EnvironmentRegistrationView;
  readonly connection: SupervisorConnectionState;
}

/** A server's generic local label is relative to its own host, not this client. */
export function connectionDisplayName(entry: ConnectionCatalogEntry): string {
  let host: string | undefined;
  if (Option.isSome(entry.profile)) {
    const profile = entry.profile.value;
    if (profile._tag === "SshConnectionProfile") host = profile.target.alias || profile.target.hostname;
    else {
      try { host = new URL(profile.httpBaseUrl).hostname; } catch { /* Retain a usable label for invalid saved endpoints. */ }
    }
  }
  return defaultEnvironmentName(entry.target.label, host);
}

export interface EnvironmentRegistryView {
  readonly entries: ReadonlyArray<EnvironmentEntryView>;
  readonly selectedEnvironmentId?: string;
}

export interface EnvironmentRepositoryCatalogView {
  readonly repositories: readonly RepositorySummary[];
  readonly status: "empty" | "syncing" | "live" | "stale";
  readonly hasSnapshot: boolean;
  readonly error: string | null;
}

export interface WebWorkspaceOptions {
  readonly tabOwnership?: "legacy" | "external";
}

export interface WebApplicationRuntimeState {
  /** Explicit removals awaiting durable application-tab cleanup. */
  removedEnvironmentIds?: readonly string[];
  registry: EnvironmentRegistryView;
  catalogs: Readonly<Record<string, EnvironmentRepositoryCatalogView>>;
  /** Always supplied by this runtime; optional for legacy state adapters. */
  environmentWorkspaces?: Readonly<Record<string, EnvironmentWorkspaceView>>;
  repositoryGroups: readonly RepositoryGroup<ScopedRepositorySummary>[];
  connection: SupervisorConnectionState | null;
  client: GitGuiClient | null;
  workspace: ClientWorkspace | null;
  workspaceState: ClientWorkspaceState | null;
  loading: boolean;
  error: string;
  sshCleanupNotice?: string;
}

/**
 * The Svelte adapter over the Effect connection runtime.
 *
 * The shared runtime owns the sockets, retries, and environment registry.
 */
export class WebApplicationRuntime {
  readonly isDesktop: boolean;
  private readonly options: WebConnectionOptions;
  private readonly browserPrimaryHint = new BrowserPrimaryHintOwner();
  private readonly runtime: ManagedRuntime.ManagedRuntime<
    Layer.Success<WebConnectionLayer>,
    Layer.Error<WebConnectionLayer>
  >;
  private stateValue: Omit<WebApplicationRuntimeState, "environmentWorkspaces" | "repositoryGroups"> = {
    registry: { entries: [] },
    catalogs: {},
    connection: null,
    client: null,
    workspace: null,
    workspaceState: null,
    loading: true,
    error: "",
    sshCleanupNotice: "",
  };
  private readonly listeners = new Set<(state: WebApplicationRuntimeState) => void>();
  private readonly workspaces = new Map<string, EnvironmentWorkspaceData>();
  private readonly connectionStates = new Map<string, SupervisorConnectionState>();
  private readonly environmentWatchers = new Map<string, Fiber.Fiber<void, unknown>>();
  private readonly catalogWatchers = new Map<string, Fiber.Fiber<void, unknown>>();
  private readonly catalogSessions = new Map<string, RpcSession>();
  private readonly catalogRequests = new Map<string, AbortController>();
  private readonly catalogRefreshes = new Map<string, { session: RpcSession; promise: Promise<void> }>();
  private started = false;
  private startupError = "";
  private selectionError = "";
  private summaryRevision = 0;
  private readonly workspaceSummaryVersions = new Map<string, Map<string, { content: string; revision: number }>>();
  private environmentNames: Readonly<Record<string, string>> = {};

  constructor(options?: WebConnectionOptions, private readonly workspaceOptions: WebWorkspaceOptions = {}) {
    const desktop = readDesktopBridge();
    const supplied = options ?? {
      desktop,
      storage: localStorage,
      fetchFn: globalThis.fetch.bind(globalThis),
    };
    this.options = { ...supplied, onSshCleanup: (status) => {
      supplied.onSshCleanup?.(status);
      this.stateValue.sshCleanupNotice = status.outcome === "cleanup-pending"
        ? "Last SSH cleanup could not be confirmed. Ownership information was retained for reconciliation on the next connection."
        : "Last SSH cleanup retained a shared remote server because it was still in use.";
      this.notify();
    } };
    this.isDesktop = this.options.desktop !== null;
    this.runtime = ManagedRuntime.make(webConnectionLayer(this.options, undefined, this.browserPrimaryHint));
  }

  get state(): WebApplicationRuntimeState {
    return this.snapshot();
  }

  private get selectedEnvironmentId(): string | null {
    return this.stateValue.registry.selectedEnvironmentId ?? null;
  }

  get tabOwnership(): "legacy" | "external" {
    return this.workspaceOptions.tabOwnership ?? "legacy";
  }

  get environmentWorkspaces(): Readonly<Record<string, EnvironmentWorkspaceView>> {
    return Object.fromEntries([...this.workspaces].map(([id, data]) => [id, data.state]));
  }

  subscribe(listener: (state: WebApplicationRuntimeState) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.startupError = "";
    try {
      const selected = readSelectedEnvironmentId(this.options);
      if (selected !== undefined) {
        this.stateValue.registry = { ...this.stateValue.registry, selectedEnvironmentId: selected };
      }
      this.environmentNames = await readEnvironmentNames(this.options);
      await this.runtime.context();
      const journal = new EnvironmentWorkspaceRemovalJournal(this.options.storage);
      // Hydrated memory is not a commit record. Recovery resolves each intent
      // against durable targets under the same lease as registration and removal.
      this.stateValue.removedEnvironmentIds = journal.load();
    } catch (error) {
      this.stateValue.loading = false;
      this.startupError = formatError(error);
      this.notify();
      return;
    }
    const runtime = this;
    this.runtime.runFork(Effect.gen(function* () {
      const wakeups = yield* ConnectionWakeups;
      yield* wakeups.changes.pipe(
        Stream.filter(shouldResubscribeAfterWakeup),
        // Focus, visibility and desktop resume can describe the same wakeup.
        Stream.debounce("50 millis"),
        Stream.runForEach(() => Effect.sync(() => {
          for (const environmentId of runtime.catalogSessions.keys()) {
            void runtime.refreshEnvironmentCatalog(environmentId, { coalesce: true });
          }
        })),
      );
    }));
    this.runtime.runFork(
      Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* Stream.merge(
          Stream.fromEffect(SubscriptionRef.get(registry.entries)),
          SubscriptionRef.changes(registry.entries),
        ).pipe(
          Stream.runForEach((entries) => Effect.sync(() => runtime.applyEntries(entries))),
        );
      }),
    );
  }

  async stop(): Promise<void> {
    this.started = false;
    this.environmentWatchers.clear();
    this.catalogWatchers.clear();
    this.catalogSessions.clear();
    for (const request of this.catalogRequests.values()) request.abort();
    this.catalogRequests.clear();
    this.catalogRefreshes.clear();
    for (const workspace of this.workspaces.values()) workspace.dispose();
    this.workspaces.clear();
    this.connectionStates.clear();
    this.workspaceSummaryVersions.clear();
    this.stateValue.catalogs = {};
    await this.runtime.dispose();
    this.notify();
  }

  async retry(environmentId: string): Promise<void> {
    await this.runtime.runPromise(Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const id = EnvironmentId.make(environmentId);
      const entry = (yield* SubscriptionRef.get(registry.entries)).get(id);
      if (entry?.enabled === false) yield* registry.setEnabled(id, true);
      else yield* registry.retryNow(id);
    }));
  }

  /** Capture the environment and payload at invocation; resolve its current session once.
   * A failed mutation is never replayed after a session replacement. */
  async requestEnvironment<K extends GitGuiRpcMethod>(
    environmentId: string, method: K, input: GitGuiRpcMethods[K]["input"], signal?: AbortSignal,
  ): Promise<GitGuiRpcMethods[K]["output"]> {
    if (!this.started || !this.stateValue.registry.entries.some((entry) => entry.registration.environmentId === environmentId)) {
      throw new Error("Environment is not registered.");
    }
    const capturedInput = structuredClone(input);
    return await this.runtime.runPromise(Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      return yield* registry.run(EnvironmentId.make(environmentId), environmentRequest(method, capturedInput));
    }), signal ? { signal } : undefined);
  }

  async retrySelected(restartPrimary = false): Promise<void> {
    const id = this.selectedEnvironmentId;
    if (!id) return;
    const entry = this.stateValue.registry.entries.find(
      (candidate) => candidate.registration.environmentId === id,
    );
    if (restartPrimary && entry?.registration.target.kind === "primary" && this.options.desktop) {
      const prepared = await this.options.desktop.restartPrimaryEnvironment();
      await this.runtime.runPromise(Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.registerPlatform(primaryConnectionRegistration(prepared));
      }));
      await this.retry(prepared.descriptor.environmentId);
      return;
    }
    await this.retry(id);
  }

  selectEnvironment(environmentId: string): void {
    this.stateValue.registry = {
      ...this.stateValue.registry,
      selectedEnvironmentId: environmentId,
    };
    try {
      writeSelectedEnvironmentId(this.options, environmentId);
      this.selectionError = "";
    } catch {
      this.selectionError = "The selected environment could not be saved. Reopening GitGui may restore the previous selection.";
    }
    this.notify();
  }

  async removeEnvironment(environmentId: string): Promise<void> {
    const entry = this.stateValue.registry.entries.find((entry) => entry.registration.environmentId === environmentId);
    if (!entry) throw new Error("Environment is not registered.");
    // Platform primary registrations can arrive late and cannot be removed by
    // this flow. Never journal their temporary absence as an explicit removal.
    if (entry.registration.target.kind === "primary") throw new Error("The primary environment cannot be removed.");
    const journal = new EnvironmentWorkspaceRemovalJournal(this.options.storage);
    journal.begin(environmentId);
    try {
      await this.runtime.runPromise(Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.remove(EnvironmentId.make(environmentId));
      }));
      this.forgetEnvironmentName(environmentId);
    } finally {
      // Persistence can reject after deleting the catalog record. Preserve the
      // intent even if the registry still has its old in-memory entry.
      this.recordWorkspaceRemoval(environmentId);
    }
  }

  private recordWorkspaceRemoval(environmentId: string): void {
    // A mounted tab owner may already have acknowledged cleanup while registry
    // removal was finishing. Otherwise a later mount must receive the intent.
    if (!new EnvironmentWorkspaceRemovalJournal(this.options.storage).load().includes(environmentId)) return;
    this.stateValue.removedEnvironmentIds = [...new Set([...(this.stateValue.removedEnvironmentIds ?? []), environmentId])];
    this.notify();
  }

  async acknowledgeEnvironmentWorkspaceRemoval(environmentId: string, removeTabs: () => Promise<void>): Promise<void> {
    const journal = new EnvironmentWorkspaceRemovalJournal(this.options.storage);
    if (!journal.load().includes(environmentId)) return;
    const runtime = this;
    await this.runtime.runPromise(Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      yield* registry.recoverRemoval(EnvironmentId.make(environmentId), (removed) => Effect.promise(async () => {
        if (removed) {
          runtime.forgetEnvironmentName(environmentId);
          await removeTabs();
        }
        // A surviving/new registration cancels the old intent. In both cases
        // completion and tab persistence stay inside the registration lease.
        journal.acknowledge(environmentId);
        runtime.stateValue.removedEnvironmentIds = runtime.stateValue.removedEnvironmentIds?.filter((id) => id !== environmentId);
      }));
    }));
  }

  /** Stable environment data, available even when another environment is displayed. */
  getEnvironmentWorkspace(environmentId: string): EnvironmentWorkspaceData | undefined {
    return this.workspaces.get(environmentId);
  }

  async pickFolder(): Promise<string | null> {
    return (await this.options.desktop?.pickFolder()) ?? null;
  }

  async discoverSshHosts() {
    return (await this.options.desktop?.discoverSshHosts()) ?? [];
  }

  /** Adds a saved environment that speaks the GitGui protocol over HTTP. */
  async addDirect(httpUrl: string, credential?: { readonly kind: string; readonly token: string }, name?: string): Promise<string> {
    const chosenName = name?.trim() ? environmentName(name) : undefined;
    validateDirectEndpoint(httpUrl, this.isDesktop);
    const descriptor = await this.runtime.runPromise(fetchDescriptor(httpUrl));
    const incompatible = protocolCompatibilityError(descriptor);
    if (incompatible) throw incompatible;
    const environmentId = descriptor.environmentId;
    const primary = await this.runtime.runPromise(Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const entries = yield* SubscriptionRef.get(registry.entries);
      const target = entries.get(environmentId)?.target;
      return target?._tag === "PrimaryConnectionTarget" ? target : undefined;
    }));
    if (primary && (this.isDesktop || new URL(httpUrl).origin !== new URL(primary.httpBaseUrl).origin)) {
      throw new Error("Use the primary environment's configured address to authenticate.");
    }
    const label = chosenName ?? defaultEnvironmentName(descriptor.label, new URL(httpUrl).hostname);
    const bearerCredential = await this.runtime.runPromise(authorizeConnectionCredential(httpUrl, environmentId, credential));
    if (primary) {
      const browserHint = this.browserPrimaryHint;
      await this.runtime.runPromise(Effect.gen(function* () {
        const credentials = yield* ConnectionCredentialStore;
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        // Retire the initial URL grant and serialize its in-flight writes
        // before publishing a replacement credential.
        yield* browserHint.replaceCredential(credentials.put(environmentId, bearerCredential));
        // A healthy existing session still uses its original authenticated
        // grant. Replace it through the supervisor so scopes and subsequent
        // requests are bound to the newly accepted credential.
        yield* registry.run(environmentId, Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          yield* supervisor.disconnect;
          yield* supervisor.connect;
        }));
      }));
      return this.saveConfiguredName(environmentId, chosenName);
    }
    const connectionId = `bearer:${crypto.randomUUID()}`;
    const registration = new BearerConnectionRegistration({
      target: new BearerConnectionTarget({
        environmentId: descriptor.environmentId,
        label,
        connectionId,
      }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: descriptor.environmentId,
        label,
        httpBaseUrl: httpUrl,
        wsBaseUrl: toWebSocketBaseUrl(httpUrl),
      }),
      credential: bearerCredential,
    });
    await this.register(registration);
    return this.saveConfiguredName(environmentId, chosenName);
  }

  /** Adds a saved environment that the desktop shell reaches over SSH. */
  async addSsh(
    target: Readonly<DesktopSshTarget> & { readonly expectedEnvironmentId?: string },
    credential?: { readonly kind: string; readonly token: string },
    signal?: AbortSignal,
    name?: string,
  ): Promise<string> {
    const chosenName = name?.trim() ? environmentName(name) : undefined;
    const desktop = this.options.desktop;
    if (!desktop) {
      throw new ConnectionBlockedError({
        reason: "configuration",
        detail: "SSH environments require the GitGui desktop app.",
      });
    }
    if ((target.remoteDataDirectory !== undefined && !target.expectedEnvironmentId) ||
        (target.expectedEnvironmentId !== undefined && !isValidEnvironmentId(target.expectedEnvironmentId))) {
      throw new ConnectionBlockedError({ reason: "configuration", detail: "Recovering an existing SSH environment requires its saved environment ID." });
    }
    const id = await this.runtime.runPromise(Effect.flatMap(ConnectionOnboarding, (onboarding) =>
      onboarding.registerSsh({ target: {
        alias: target.host, hostname: target.host,
        ...(target.user === undefined ? {} : { username: target.user }),
        ...(target.port === undefined ? {} : { port: target.port }),
        ...(target.identityFile === undefined ? {} : { identityFile: target.identityFile }),
        ...(target.remoteDataDirectory === undefined ? {} : { remoteDataDirectory: target.remoteDataDirectory }),
      }, ...(chosenName === undefined ? {} : { label: chosenName }), ...(credential === undefined ? {} : { credential }),
      ...(target.expectedEnvironmentId === undefined ? {} : { expectedEnvironmentId: EnvironmentId.make(target.expectedEnvironmentId) }) }),
    ), signal === undefined ? undefined : { signal });
    return this.saveConfiguredName(id, chosenName);
  }

  /** Naming changes presentation only, including while offline or blocked. */
  async renameEnvironment(environmentId: string, name: string): Promise<void> {
    const label = environmentName(name);
    const readEntries = Effect.flatMap(EnvironmentRegistry.EnvironmentRegistry,
      (registry) => SubscriptionRef.get(registry.entries));
    const entries = await this.runtime.runPromise(readEntries);
    if (!entries.has(EnvironmentId.make(environmentId))) throw new Error("The environment is no longer registered.");
    await writeEnvironmentName(this.options, environmentId, label);
    this.environmentNames = { ...this.environmentNames, [environmentId]: label };
    this.applyEntries(await this.runtime.runPromise(readEntries));
  }

  private forgetEnvironmentName(environmentId: string): void {
    this.environmentNames = Object.fromEntries(Object.entries(this.environmentNames).filter(([id]) => id !== environmentId));
  }

  private async saveConfiguredName(environmentId: string, name?: string): Promise<string> {
    if (name !== undefined) {
      try { await this.renameEnvironment(environmentId, name); }
      catch { throw new Error("The environment connected, but its name could not be saved. Edit its name in Environments to try again."); }
    }
    return environmentId;
  }

  private async register(registration: ConnectionRegistration): Promise<void> {
    await this.runtime.runPromise(
      Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const registered = yield* registry.register(registration);
        if (!registered) return yield* new ConnectionBlockedError({ reason: "configuration", detail: "This environment is managed by the application." });
      }),
    );
  }

  private applyEntries(entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>): void {
    if (!this.started) return;
    const views: EnvironmentEntryView[] = [...entries.values()].map((entry) => ({
      registration: {
        environmentId: entry.target.environmentId,
        displayName: Object.hasOwn(this.environmentNames, entry.target.environmentId)
          ? this.environmentNames[entry.target.environmentId]! : connectionDisplayName(entry),
        target: { kind: entry.target._tag === "PrimaryConnectionTarget" ? "primary" : entry.target._tag === "BearerConnectionTarget" ? "bearer" : "ssh" },
      },
      connection: this.connectionStates.get(entry.target.environmentId) ?? AVAILABLE_CONNECTION_STATE,
    }));
    // A saved primary can arrive late. Only discard a selection we saw disappear.
    let selected = this.selectedEnvironmentId;
    if (selected !== null && this.workspaces.has(selected) && !entries.has(EnvironmentId.make(selected))) {
      selected = null;
      this.selectionError = "";
    }
    const selectedEnvironmentId = selected ?? views[0]?.registration.environmentId;
    this.stateValue.registry = { entries: views, ...(selectedEnvironmentId === undefined ? {} : { selectedEnvironmentId }) };
    this.watchEnvironments(views);
    this.notify();
  }

  /**
   * One state watcher per known environment, so the settings view can show
   * every environment's phase, not only the selected one.
   */
  private watchEnvironments(entries: ReadonlyArray<EnvironmentEntryView>): void {
    const wanted = new Set(entries.map((entry) => entry.registration.environmentId));
    for (const [environmentId, watcher] of this.environmentWatchers) {
      if (wanted.has(environmentId)) continue;
      Effect.runFork(Fiber.interrupt(watcher));
      this.environmentWatchers.delete(environmentId);
      this.connectionStates.delete(environmentId);
      this.workspaces.get(environmentId)?.dispose();
      this.workspaces.delete(environmentId);
      this.workspaceSummaryVersions.delete(environmentId);
      const catalogWatcher = this.catalogWatchers.get(environmentId);
      if (catalogWatcher) Effect.runFork(Fiber.interrupt(catalogWatcher));
      this.catalogWatchers.delete(environmentId);
      this.catalogSessions.delete(environmentId);
      this.catalogRequests.get(environmentId)?.abort();
      this.catalogRequests.delete(environmentId);
      this.catalogRefreshes.delete(environmentId);
      const catalogs = { ...this.stateValue.catalogs };
      delete catalogs[environmentId];
      this.stateValue.catalogs = catalogs;
    }
    for (const environmentId of wanted) {
      if (this.environmentWatchers.has(environmentId)) continue;
      const cached = new RepositoryCatalogCache(this.options.storage).load(environmentId);
      if (cached !== null) this.stateValue.catalogs = {
        ...this.stateValue.catalogs,
        [environmentId]: { repositories: cached, status: "stale", hasSnapshot: true, error: null },
      };
      this.workspaces.set(environmentId, new EnvironmentWorkspaceData({
        environmentId,
        metadataAdapter: new LocalStorageWorkspaceMetadataAdapter(this.options.storage),
        cachedCatalog: cached ?? [],
        tabOwnership: this.workspaceOptions.tabOwnership,
        request: (method, input, signal) => this.requestEnvironment(environmentId, method, input, signal),
        welcome: (session, signal) => this.runtime.runPromise(session.welcome, { signal }),
        onChange: () => this.onWorkspaceChange(environmentId),
      }));
      const runtime = this;
      const id = EnvironmentId.make(environmentId);
      this.environmentWatchers.set(
        environmentId,
        this.runtime.runFork(
          Effect.gen(function* () {
            const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
            yield* registry.stateChanges(id).pipe(Stream.runForEach((state) =>
              Effect.sync(() => runtime.onEnvironmentState(environmentId, state)),
            ));
          }).pipe(Effect.catch(() => Effect.void)),
        ),
      );
      this.catalogWatchers.set(environmentId, this.runtime.runFork(
        Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* registry.followStream(id, Stream.unwrap(Effect.map(
            EnvironmentSupervisor.EnvironmentSupervisor,
            (supervisor) => SubscriptionRef.changes(supervisor.session),
          ))).pipe(Stream.runForEach((session) =>
            Effect.sync(() => runtime.onCatalogSession(environmentId, session)),
          ));
        }).pipe(Effect.catch(() => Effect.void)),
      ));
    }
  }

  private onCatalogSession(environmentId: string, session: Option.Option<RpcSession>): void {
    if (!this.started || !this.stateValue.registry.entries.some((entry) => entry.registration.environmentId === environmentId)) return;
    this.workspaces.get(environmentId)?.setSession(Option.getOrNull(session));
    if (Option.isNone(session)) {
      this.catalogSessions.delete(environmentId);
      this.catalogRequests.get(environmentId)?.abort();
      this.catalogRequests.delete(environmentId);
      this.catalogRefreshes.delete(environmentId);
      const previous = this.catalogFor(environmentId);
      if (previous) this.setCatalog(environmentId, {
        ...previous, status: previous.hasSnapshot ? "stale" : "empty",
      });
      return;
    }
    if (this.catalogSessions.get(environmentId) === session.value) return;
    this.catalogSessions.set(environmentId, session.value);
    void this.refreshEnvironmentCatalog(environmentId);
  }

  /** Wakeups join reads; explicit post-mutation refreshes must supersede older data. */
  refreshEnvironmentCatalog(environmentId: string, options: { readonly coalesce?: boolean } = {}): Promise<void> {
    const session = this.catalogSessions.get(environmentId);
    if (!this.started || !session) return Promise.resolve();
    const pending = this.catalogRefreshes.get(environmentId);
    if (options.coalesce && pending?.session === session) return pending.promise;
    const promise = this.readEnvironmentCatalog(environmentId).finally(() => {
      if (this.catalogRefreshes.get(environmentId)?.promise === promise) this.catalogRefreshes.delete(environmentId);
    });
    this.catalogRefreshes.set(environmentId, { session, promise });
    return promise;
  }

  /** Reads one catalog through that environment's current supervisor session. */
  private async readEnvironmentCatalog(environmentId: string): Promise<void> {
    this.catalogRequests.get(environmentId)?.abort();
    const requestToken = new AbortController();
    this.catalogRequests.set(environmentId, requestToken);
    const previous = this.catalogFor(environmentId);
    const revision = this.summaryRevision;
    this.setCatalog(environmentId, {
      repositories: previous?.repositories ?? [], status: "syncing", hasSnapshot: previous?.hasSnapshot ?? false, error: null,
    });
    try {
      const result = await this.requestEnvironment(environmentId, "repositories.list", {}, requestToken.signal);
      if (this.catalogRequests.get(environmentId) !== requestToken) return;
      // A watcher refresh may finish while this catalog request is in flight.
      // The summary may even have changed back to its original content.
      const changed = new Map<string, RepositorySummary>();
      const currentVersions = this.workspaceSummaryVersions.get(environmentId);
      const repositoriesState = this.workspaces.get(environmentId)?.state.workspaceState.repositories ?? {};
      for (const { repository, snapshot } of Object.values(repositoriesState)) {
        if (snapshot && (currentVersions?.get(repository.id)?.revision ?? 0) > revision) changed.set(repository.id, repository);
      }
      const repositories = this.mergeSummaries(environmentId, result.repositories, changed);
      this.setCatalog(environmentId, { repositories, status: "live", hasSnapshot: true, error: null });
    } catch (error) {
      if (this.catalogRequests.get(environmentId) !== requestToken) return;
      const latest = this.stateValue.catalogs[environmentId]!;
      this.setCatalog(environmentId, {
        ...latest, status: latest.hasSnapshot ? "stale" : "empty", error: formatError(error),
      });
    } finally {
      if (this.catalogRequests.get(environmentId) === requestToken) this.catalogRequests.delete(environmentId);
    }
  }

  private catalogFor(environmentId: string): EnvironmentRepositoryCatalogView | undefined {
    const catalogs = this.stateValue.catalogs;
    return Object.hasOwn(catalogs, environmentId) ? catalogs[environmentId] : undefined;
  }

  private mergeSummaries(environmentId: string, base: readonly RepositorySummary[], changed: Map<string, RepositorySummary>) {
    const repositories = base.map((repository) => {
      const updated = changed.get(repository.id);
      changed.delete(repository.id);
      return updated ?? repository;
    });
    repositories.push(...changed.values());
    new RepositoryCatalogCache(this.options.storage).save(environmentId, repositories);
    return repositories;
  }

  private setCatalog(environmentId: string, catalog: EnvironmentRepositoryCatalogView): void {
    this.stateValue.catalogs = { ...this.stateValue.catalogs, [environmentId]: catalog };
    this.notify();
  }

  /** Live repository refreshes own identity changes; grouping must not wait for reconnect. */
  private onWorkspaceChange(environmentId: string): void {
    const workspace = this.workspaces.get(environmentId);
    const catalog = this.catalogFor(environmentId);
    if (workspace && catalog) {
      let versions = this.workspaceSummaryVersions.get(environmentId);
      if (!versions) {
        versions = new Map();
        this.workspaceSummaryVersions.set(environmentId, versions);
      }
      const changed = new Map<string, RepositorySummary>();
      for (const { repository, snapshot } of Object.values(workspace.state.workspaceState.repositories)) {
        if (!snapshot) continue;
        const content = JSON.stringify(repository);
        if (versions.get(repository.id)?.content === content) continue;
        versions.set(repository.id, { content, revision: ++this.summaryRevision });
        changed.set(repository.id, repository);
      }
      if (changed.size) {
        const repositories = this.mergeSummaries(environmentId, catalog.repositories, changed);
        this.stateValue.catalogs = { ...this.stateValue.catalogs, [environmentId]: { ...catalog, repositories } };
      }
    }
    this.notify();
  }

  private onEnvironmentState(environmentId: string, state: SupervisorConnectionState): void {
    if (!this.started || !this.workspaces.has(environmentId)) return;
    this.connectionStates.set(environmentId, state);
    this.stateValue.registry = {
      ...this.stateValue.registry,
      entries: this.stateValue.registry.entries.map((entry) =>
        entry.registration.environmentId === environmentId ? { ...entry, connection: state } : entry,
      ),
    };
    this.notify();
  }

  /** Legacy selected fields are projections of the stable environment services. */
  private projectSelection(): void {
    const id = this.selectedEnvironmentId;
    const view = id === null ? undefined : this.workspaces.get(id)?.state;
    this.stateValue.connection = !this.started || id === null ? null : this.connectionStates.get(id) ?? AVAILABLE_CONNECTION_STATE;
    this.stateValue.client = view?.ready ? view.client : null;
    this.stateValue.workspace = view?.ready ? view.workspace : null;
    this.stateValue.workspaceState = view?.ready ? view.workspaceState : null;
    this.stateValue.loading = this.started && !this.startupError && (!view || view.loading || this.stateValue.connection?.phase !== "connected");
    this.stateValue.error = this.startupError || this.selectionError || view?.error || this.stateValue.connection?.lastFailure?.detail || "";
  }

  private snapshot(): WebApplicationRuntimeState {
    return {
      ...this.stateValue,
      registry: { ...this.stateValue.registry, entries: [...this.stateValue.registry.entries] },
      catalogs: { ...this.stateValue.catalogs },
      environmentWorkspaces: this.environmentWorkspaces,
      repositoryGroups: groupRepositoryCatalogs(Object.fromEntries(
        Object.entries(this.stateValue.catalogs).map(([environmentId, catalog]) => [environmentId, catalog.repositories]),
      )),
      connection: this.stateValue.connection ? { ...this.stateValue.connection } : null,
    };
  }

  private notify(): void {
    this.projectSelection();
    const state = this.snapshot();
    for (const listener of this.listeners) listener(state);
  }
}

export function provideWebApplicationRuntime(options?: WebConnectionOptions, workspaceOptions?: WebWorkspaceOptions): WebApplicationRuntime {
  const runtime = new WebApplicationRuntime(options, workspaceOptions);
  setContext(CONTEXT_KEY, runtime);
  return runtime;
}

export function useWebApplicationRuntime(): WebApplicationRuntime {
  const runtime = getContext<WebApplicationRuntime>(CONTEXT_KEY);
  if (!runtime) throw new Error("GitGui connection runtime was not mounted at the application root");
  return runtime;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
