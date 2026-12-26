# T3 Code vendoring

GitGui's client runtime is T3 Code's client runtime, adapted to Git. The
upstream implementation is vendored file by file so that a later T3 Code
release can be copied over again and keep working.

- Upstream repository: `t3code`
- Upstream snapshot: `v0.1.2-nightly.20261021.3473`
- Upstream commit: `1688f965682d331da16a8c39f049592361f69c8d`
- Local checkout: `T3CODE_PATH`, or `/data/references/t3code`
- Manifest: `scripts/t3code-vendored.json`
- Sync check: `npm run vendor:sync` (fails on unrecorded drift in either mode)
- Copy verbatim bodies: `node scripts/vendor-t3code.mjs --write`
- Record reviewed adaptations: `node scripts/vendor-t3code.mjs --record-adaptations`

Every vendored file starts with a header that names the upstream file, the
upstream commit, and the divergences applied to it. Keep that header current
when a divergence changes. There are 30 vendored implementation files: eight
verbatim bodies and 22 adapted files. “Verbatim” permits only the provenance
header and the manifest's package-name replacements.

The new GitGui-owned repository grouping helper in
`packages/client-runtime/src/workspace/repository.ts` adapts the logical/physical
grouping concept from `packages/client-runtime/src/state/projectGrouping.ts` in
the separately inspected T3 checkout at `70cd258d8aac43ea57494527b00bf36de3efa6c0`.
It uses environment-scoped server checkout IDs and worktree-family fallback,
and omits T3's project settings, timestamps and conversation model. Its focused
tests cover preservation of multiple physical clones and scoped fallback. This
helper is not part of the existing vendored snapshot or a runtime resync.

Environment naming additionally inspected that checkout's four internals docs,
`connection/onboarding.ts`, `connection/registry.ts`, web `ConnectionsSettings`,
desktop backend configuration/SSH service, and `packages/ssh/src/tunnel.ts`.
GitGui's separately adapted (nonvendored) SSH onboarding now accepts T3's optional
`label` and stores it in target/profile labels; direct onboarding follows the same
pattern. The GitGui-owned `environment/names.ts` helper validates explicit names
and normalizes historical product-prefixed defaults. Client-local name preferences
support primary and multi-route renaming without replacing supervisors, rewriting
registrations or introducing a server RPC. Electron persists these presentation
preferences through its narrow bridge, alongside its existing catalog and protected
credentials. See [connection-runtime.md](./connection-runtime.md#environment-names)
for fallback, legacy-label handling and persistence limitations. The SSH manifest
records the label-aware onboarding implementation at its original upstream pin.

`crates/gitgui-core/src/git/repository_identity.rs` separately translates the
same checkout's `apps/server/src/project/RepositoryIdentityResolver.ts` and
`packages/shared/src/git.ts` remote selection and normalization rules to Rust.
It returns only safe comparison keys and rejects unsupported URL forms. The
server catalog samples metadata paths before discovery. Linked or separate Git
directories may require one additional bounded pass. If paths or stamps change
again, the result stays stale. Stable lookups keep the one-minute TTL.

`apps/web/src/lib/connection/environment-workspace.ts` is a GitGui-owned
Promise adapter informed by the same inspected checkout's
`packages/client-runtime/src/connection/registry.ts` (`followStream`) and
`rpc/client.ts` (current-session unary requests). It translates these lifecycle
concepts to stable per-environment workspace data and the existing Promise UI.
Its runtime tests cover two environments, equal checkout IDs, nonselected
updates, offline placeholders, whole-supervisor replacement, stale welcomes and
reads, uncertain mutation non-replay, removal and reader cleanup. The nonvendored
`rpc/promise.ts` facade can replace its welcome/event/gap sources while retaining
listeners and resetting event sequence state. GitGui's legacy tab projection and
external-coordinator mode are domain integration, not copied T3 product behavior.
No vendored implementation, manifest hash, snapshot or dependency pin changes.

The check requires the pinned commit and compares the upstream checkout to
the exact committed bytes. On GitGui targets it normalizes CRLF to LF before
checking headers, comparing verbatim bodies and hashing adaptations. Both the
upstream and adapted SHA-256 digests must match. Unknown modes fail even when
recording adaptations. A digest records reviewed content. Behavioral changes
also require focused tests.
The checks themselves have isolated fixture tests in
`scripts/vendor-t3code.test.mjs`, included in `npm test`.

## What is vendored

The GitGui method-table divergence also declares the accepted stash feature
contracts from `STASH_FEATURE_METHOD_NAMES`: selected push, targeted actions,
and saved-change inspection. These names extend the existing typed table in
`rpc/protocol.ts`; the feature list is a subset of Rust's accepted
`WS_METHOD_NAMES`, not another reservation registry. Authorized server handlers
advertise the matching per-method capabilities. New mutations return receipts
independently of refresh, and saved reads cannot prepare live hunk contexts.
The promise facade and Svelte stash selection remain GitGui-owned. See
`docs/stash-features.md` for the exact APIs and integration rules. The current
T3 checkout at `70cd258d8aac43ea57494527b00bf36de3efa6c0` was inspected for its
RPC and application-state boundaries; the pinned snapshot remains unchanged.
Final server integration re-inspected that checkout's workspace-layout,
connection-runtime and RPC protocol sources. Only the reviewed local
`rpc/protocol.ts` hash changes; the upstream commit, upstream file hash,
Effect and @effect/vitest pins remain unchanged because this checkout differs
from the recorded snapshot. Transport/session/retry behavior is unchanged.

The adapted `rpc/protocol.ts` registry includes `git.conflict.review` and
`git.conflict.resolve`. Rust defines their payloads, reads unmerged Git index
stages and checks the reviewed revision before staging the result. The promise
facade calls these methods through the existing session. Only the local registry
hash changes for this addition.

The GitGui RPC registry also includes reviewed local branch rename/delete
methods. Their parameters come from Rust and include the expected branch tip;
mutation outcomes return before repository refresh. This extends the existing
GitGui method-table divergence in `rpc/protocol.ts` without changing session,
connection, or retry ownership.

The same registry adds `git.branch.restore` for a reviewed recovery entry
from a repository snapshot. The Rust server checks the recorded deletion
time, full tip, missing destination and affected worktrees. Only the adapted
method table and its local manifest hash change in the vendored runtime.

The adapted RPC table also exposes branch-targeted pull and push, with the
local branch ref and expected tip defined in the Rust protocol. The existing
connection and retry lifecycle is unchanged; the reviewed local table hash is
updated without changing the pinned upstream snapshot.

The same GitGui method-table divergence includes `git.worktree.remove`, with
reviewed path/HEAD/branch inputs and explicit partial-success outcomes. Its
catalog cleanup remains server-owned; the application workspace forgets entries
the server has already removed without changing the connection runtime.
The same table includes `git.worktree.create` for a branch ref or commit ID;
Rust chooses the sibling path and returns a repository snapshot.
It also includes `git.commit.checkout` for detached checkout of a full commit ID.
The adapted RPC table uses separate generated pull and commit-checkout input
types so the caller can opt in to stashing against a reviewed checkout.
The Rust contracts also carry optional integration stash and stage-all commit
flags. These capabilities are GitGui domain behavior and use the same session.

Issue #4 extends the adapted `rpc/session.ts` request lifetime: interruption and
timeout notify capable Rust servers using the generated `CancelRequest`, pending
registration/cleanup is protected from interruption, and responses remain
correlated by ID. This translates T3 Code's Effect RPC interruption semantics
to GitGui's JSON envelope; it adds no connection or retry owner. The Svelte
Promise bridge propagates `AbortSignal` by interrupting the caller effect.
The integration with main preserves the existing RPC diagnostics and also
propagates cancellation for commit-to-working-directory diff requests.

The current local T3 checkout was inspected at
`70cd258d8aac43ea57494527b00bf36de3efa6c0`, specifically its connection-runtime
documentation, `packages/client-runtime/src/rpc/session.ts`, and
`apps/server/src/ws.ts` (`RpcServer.toHttpEffectWebsocket`). The pinned vendored
snapshot above remains unchanged. Rust uses bounded dispatch and preserves
started blocking workers rather than adopting Effect server fibers, because
aborting an async await cannot stop a synchronous Git process or safely release
its repository lock. These server scheduling rules are GitGui-owned.

| Upstream file | GitGui file | Mode |
| --- | --- | --- |
| `packages/client-runtime/src/connection/wakeups.ts` | `packages/client-runtime/src/connection/wakeups.ts` | verbatim |
| `packages/client-runtime/src/connection/connectivity.ts` | `packages/client-runtime/src/connection/connectivity.ts` | verbatim |
| `packages/client-runtime/src/connection/profileStore.ts` | `packages/client-runtime/src/connection/profileStore.ts` | verbatim |
| `packages/client-runtime/src/connection/credentialStore.ts` | `packages/client-runtime/src/connection/credentialStore.ts` | verbatim |
| `packages/client-runtime/src/platform/source.ts` | `packages/client-runtime/src/platform/source.ts` | verbatim |
| `packages/client-runtime/src/errors/errorTrace.ts` | `packages/client-runtime/src/errors/errorTrace.ts` | verbatim |
| `packages/client-runtime/src/errors/safeLog.ts` | `packages/client-runtime/src/errors/safeLog.ts` | verbatim |
| `packages/shared/src/hostClassification.ts` | `packages/shared/src/hostClassification.ts` | verbatim |
| `packages/client-runtime/src/connection/model.ts` | `packages/client-runtime/src/connection/model.ts` | adapted |
| `packages/client-runtime/src/connection/catalog.ts` | `packages/client-runtime/src/connection/catalog.ts` | adapted |
| `packages/client-runtime/src/connection/routes.ts` | `packages/client-runtime/src/connection/routes.ts` | adapted |
| `packages/client-runtime/src/connection/errors.ts` | `packages/client-runtime/src/connection/errors.ts` | adapted |
| `packages/client-runtime/src/connection/compatibility.ts` | `packages/client-runtime/src/connection/compatibility.ts` | adapted |
| `packages/client-runtime/src/connection/resolver.ts` | `packages/client-runtime/src/connection/resolver.ts` | adapted |
| `packages/client-runtime/src/connection/driver.ts` | `packages/client-runtime/src/connection/driver.ts` | adapted |
| `packages/client-runtime/src/connection/supervisor.ts` | `packages/client-runtime/src/connection/supervisor.ts` | adapted |
| `packages/client-runtime/src/connection/registry.ts` | `packages/client-runtime/src/connection/registry.ts` | adapted |
| `packages/client-runtime/src/connection/layer.ts` | `packages/client-runtime/src/connection/layer.ts` | adapted |
| `packages/client-runtime/src/rpc/protocol.ts` | `packages/client-runtime/src/rpc/protocol.ts` | adapted |
| `packages/client-runtime/src/rpc/session.ts` | `packages/client-runtime/src/rpc/session.ts` | adapted |
| `packages/client-runtime/src/rpc/client.ts` | `packages/client-runtime/src/rpc/client.ts` | adapted |
| `packages/client-runtime/src/rpc/http.ts` | `packages/client-runtime/src/rpc/http.ts` | adapted |
| `packages/client-runtime/src/environment/descriptor.ts` | `packages/client-runtime/src/environment/descriptor.ts` | adapted |
| `packages/client-runtime/src/environment/endpoint.ts` | `packages/client-runtime/src/environment/endpoint.ts` | adapted |
| `packages/client-runtime/src/errors/network.ts` | `packages/client-runtime/src/errors/network.ts` | adapted |
| `packages/client-runtime/src/errors/transport.ts` | `packages/client-runtime/src/errors/transport.ts` | adapted |
| `packages/client-runtime/src/authorization/remote.ts` | `packages/client-runtime/src/authorization/remote.ts` | adapted |
| `packages/client-runtime/src/authorization/service.ts` | `packages/client-runtime/src/authorization/service.ts` | adapted |
| `packages/client-runtime/src/platform/capabilities.ts` | `packages/client-runtime/src/platform/capabilities.ts` | adapted |
| `packages/client-runtime/src/platform/persistence.ts` | `packages/client-runtime/src/platform/persistence.ts` | adapted |

The tests `connection/supervisor.test.ts`, `connection/routes.test.ts`,
`connection/registry.test.ts`, and `connection/resolver.test.ts` are ported
from the same upstream files.

## What is GitGui's own

These files have no T3 Code counterpart, because GitGui's domain or its
platform differs:

| File | Why |
| --- | --- |
| `packages/client-runtime/src/rpc/promise.ts` | The promise view of the Effect session that the Svelte workspace layer consumes. T3 Code's React layer consumes Effect directly. |
| `packages/client-runtime/src/rpc/events.ts` | The ordered event bus that the promise view uses. |
| `packages/client-runtime/src/platform/catalog.ts` | The client-owned connection catalog, persisted through a platform backend. |
| `packages/client-runtime/src/platform/records.ts` | The persisted record of one known environment. |
| `packages/contracts/src/environment.ts` | The Effect Schema contracts for the GitGui environment surface. |
| `packages/client-runtime/src/rpc/protocol.test.ts` | The test that keeps the typed method table and the Rust method registry in agreement. |
| `packages/client-runtime/src/rpc/session.test.ts` | The session's own rules: the request lifecycle, the handshake deadline, blocked against closed, and the event stream. |
| `packages/client-runtime/src/platform/catalog.test.ts` | Non-secret persistence, protected credential failures, route profiles, concurrent writes, and removal. |
| `packages/client-runtime/src/connection/errors.test.ts` | HTTP error classification with absent and present trace IDs. |
| `packages/client-runtime/src/rpc/http.test.ts` | Empty/nonstandard authentication errors stay typed; stalled success/error bodies time out, abort their sockets, and permit subsequent discovery. |

## The divergences

### Desktop startup

`apps/desktop/src/main.ts` follows T3 `70cd258d`'s `DesktopClerk.configure`
secondary-instance interruption and `DesktopApp.handleFatalStartupError` boundary.
GitGui keeps its existing Promise-based Electron entry point: a lost instance
lock skips readiness, service/IPC initialization and window creation entirely.
Readiness and initial/activated window-load rejections show a bounded static
diagnostic and enter ordinary owned-resource shutdown. The existing profile,
credentials and server identity paths are preserved. This prevents a secondary
development launch from continuing against an installed app's shared profile.

Quit permission follows T3's desktop lifecycle separately from cleanup state.
GitGui suppresses repeated quit events until updates, backend shutdown and SSH
disposal settle. The updater still needs a private Rust shutdown acknowledgement
and a clean exit from the exact child. The isolated SSH password prompt and
its parent use the same cancellation callback with independent registrations.

### Remote reliability and separately pinned SSH sources

The SSH/primitives, Electron prompt/service and shared onboarding additions are
adapted from `70cd258d8aac43ea57494527b00bf36de3efa6c0`. Their source/test inventory
and reviewed adaptation hashes live in `scripts/t3code-ssh-sources.json`, checked
by `node scripts/vendor-t3code-ssh.mjs`. This is independent of the original
client-runtime snapshot above. The SSH reference uses Effect beta.103.
GitGui retains `effect`, `@effect/vitest` and Node platform packages at 4.0.5.
[Compatibility probes](ssh-source-compatibility.md) establish scoped process,
HTTP and prompt behavior under those pins. There is no downgrade or bulk runtime
resynchronization, and stable import/API translations are recorded adaptations.

Use a checkout at each recorded commit. Run the runtime check at `1688f965`.
Pass the SSH manifest and the checkout at `70cd258d` as the two arguments to
`node scripts/vendor-t3code-ssh.mjs`. The `files` entries record current digests.
The separate `reliabilityAdaptationReview` and `sessionScopeAdaptationReview`
sections preserve the earlier review history.

The existing runtime files keep their original source headers and snapshot.
Their new divergences are: scoped SSH gateway calls and explicit ownership
handoff (`platform/capabilities.ts`); RPC-ready claim and acquisition finalization
(`connection/model.ts`, `resolver.ts`, `driver.ts`); disabled durable staging and
masked activation (`registry.ts`); shared onboarding composition (`layer.ts`);
optional staged persistence (`platform/persistence.ts`); and redirect rejection,
bounded streamed JSON and preservation of invalid-body classification
(`rpc/http.ts`). The GitGui-owned platform catalog adds atomic Electron saves
and browser credential rollback. The supervisor's retry policy is unchanged.

Rust host records, provisional expiry, cancellation tombstones, process locks,
same-user exact-instance control sockets and SQLite auth are GitGui translations
and ownership corrections, not claimed upstream guarantees. See
[the host contract](ssh-host-runner.md), [auth translation](ssh-auth.md) and
[the runtime transaction](connection-runtime.md#desktop-managed-ssh-acquisition).

The SSH pin also includes a local backport of the directive tokenizer and
quoted Include regression from T3 commit
`46aa37b1068c4ed7e5386049693a8519268f8207`. GitGui keeps its public resolver
signature and validates destinations before launching OpenSSH. See
[SSH primitives](ssh-primitives.md) for parsing and askpass behavior and
[the SSH manager](ssh-manager.md) for admission generation checks, journal
recovery and retirement of failed forwards.

### Route policy and establishment deadlines

GitGui pairs one grant per environment. `platform/persistence.ts` supplies the
source connection ID from the saved registration independently of route order.
`connection/catalog.ts` carries it, and `routes.ts` and `driver.ts` enforce the
same transport policy on preflight and connection. The registry prunes stale
learned routes and claims replacements before closing the old supervisor.
A failed replacement write restores its previous configuration. The profile,
credential and catalog stores keep their shared permit until an admitted
storage operation settles, including rollback.

An aggregate deadline would interrupt a desktop SSH prompt. The driver
therefore bounds each route separately and leaves SSH preparation and claim
to the manager. The supervisor alone retries, retaining per-route prompt
blocks across sessions. Explicit retry clears those blocks. `resolver.ts`
keeps a refreshed fallback SSH credential local to that session when another
route owns the saved grant. `model.ts` and `errors.ts` share state and failure
metadata without inventing trace IDs. See [connection attempts](connection-runtime.md#one-transport-retry-owner)
for budgets, gating and fallback behavior.

### GitGui has no relay

T3 Code reaches remote environments through T3 Connect, a managed relay. GitGui
does not have a relay, so the relay branches are gone:

- `RelayConnectionTarget` and `RelayConnectionRegistration` are gone.
- The relay route id, kind, rank, and label are gone from `routes.ts`.
- The relay branches of `mergeLearnedRoutes` and `routesAfterRemoving` are gone.
- The supervisor never restarts a managed relay account and never traces a
  relay attempt.
- `removeRelayEnvironments` is gone from the registry.
- The relay discovery watcher and the onboarding layer are gone from the
  connection layer.

A relay environment in T3 Code is a client, a route, and a credential
management problem. In GitGui, a remote environment is a bearer route, an SSH
route, or a learned route that the server advertises.

### GitGui has no DPoP and no cloud account

- The DPoP token exchange, the DPoP WebSocket ticket, the DPoP access-token
  store, and the DPoP socket URL helpers are gone.
- `authorizeDpop` and `authorizeDpopHttp` are gone; only `authorizeBearer`
  remains.
- The cloud session, the relay device identity, and the analytics device id
  are gone from the platform capabilities.
- The client owner parameters, which hashed a cloud account, are gone.

Electron creates the bootstrap grant, delivers it to Rust through an inherited
pipe and provides it to the renderer through the desktop bridge. The renderer's
platform adapter exchanges it at `POST /oauth/token` and supplies the bearer
through `PrimaryEnvironmentAuth`. Electron protects saved credentials.

### The GitGui server is Rust and speaks the GitGui envelope

T3 Code's server is TypeScript and speaks `effect/rpc`. GitGui's server is
Rust and speaks the GitGui JSON envelope: `welcome`, `response`, and `event`
messages, with requests addressed by `id`, `method`, and `params`.

- `rpc/protocol.ts` re-exports the Rust-generated `WS_METHOD_NAMES` tuple.
  A bidirectional compile-time check verifies exact key agreement with the
  independent typed payload and result table. Server capabilities determine
  which methods are available.
- `rpc/session.ts` enforces a single welcome, increasing event sequences and
  explicit success results. It normalizes the two historical empty-object
  responses for `git.amend` and `git.apply_hunks` to null. A malformed matching
  reply fails its caller and closes the session without losing the first
  failure reason. See [session behavior](connection-runtime.md#the-gitgui-envelope).
- The GitGui-owned `git.tag.create` method in `rpc/protocol.ts` takes a full
  reviewed commit ID and returns a repository snapshot. Its promise adapter
  uses the same session call as other Git mutations; no transport change is needed.
- `git.tag.delete` compares the unpeeled reviewed tag object ID atomically and
  returns the same snapshot shape. The optional `CommitRef.objectId` is generated
  from Rust; this remains a GitGui domain contract extension to the vendored table.
- Tag checkout/push, bounded annotation details, and reviewed fetch replacements
  extend that same table. Main fetch/push responses add optional conflict/warning
  fields; no session, reconnect, or transport behavior changes.
- GitGui's integration methods extend the same table with inspection, review,
  start, and recovery for Git-owned merge and rebase operations, plus a
  reviewed, lease-protected rewrite push. They do not
  change session, reconnect, or transport behavior.
- `rpc/session.ts` multiplexes requests, responses, and events over
  `effect/socket` instead of building an `RpcClient.Protocol`.
- `rpc/client.ts` exposes one `request` and one `subscribeEvents` instead of a
  tag union. Both are typed by the method table.
- `rpc/http.ts` decodes one schema per endpoint instead of using an `HttpApi`
  group client, because the GitGui server's REST surface is plain JSON.

### The session owns the request lifecycle and the handshake deadline

T3 Code's session delegates the request lifecycle to `effect/rpc`. The GitGui
session owns it, and the rules are:

- Every request removes its pending entry on every exit: a response, a
  rejection, a timeout, an interruption, or a failed write. A closing session
  refuses new requests instead of registering them.
- Opening the socket and completing the handshake are separate stages. The
  welcome has its own deadline, so a server that accepts the socket and never
  greets cannot hang the connection. GitGui settles the waiting welcome on
  socket termination, corresponding to T3's race with disconnection.
- GitGui checks identity and protocol in the JSON welcome, server information
  and status replies. It checks capabilities before using them and requires
  a ready lifecycle for probes. T3 uses typed configuration and probe RPCs.
  GitGui maps permission, authentication and incompatible control RPC errors
  to blocked connections using the Rust envelope codes. A malformed status
  reply, invalid JSON frame or invalid event sequence blocks the session,
  while a busy or stopping server can retry.
- A blocked session stays blocked. The first reason to end the session wins,
  so the socket close that follows a deliberate rejection does not turn it into
  a transient failure.
- The reader always reports the end of the session, however it ended, and
  closing the scope closes the socket and clears the pending requests.
- The event stream is lossless and ordered, and the server's monotonic event
  sequence is watched, so a missing event is reported as a gap instead of
  leaving the client with a hole. The publication never blocks, so a slow
  subscriber cannot delay an RPC response on the same connection.
- Each consumer acquires its own scoped PubSub subscription, as T3's server
  configuration stream does. Active consumers receive broadcasts rather than
  competing for one queue; closing the session closes the hubs. GitGui's
  promise client explicitly disposes its event and gap readers when its
  workspace is replaced.

### GitGui's protocol version is fixed

T3 Code negotiates an orchestration protocol version through a query
parameter. GitGui's protocol version is fixed, so `compatibility.ts` compares
the server's advertised version against the client's and adds no query
parameter.

### GitGui's environment descriptor carries the advertised routes

T3 Code learns direct routes from the session's initial server configuration.
The GitGui environment descriptor carries the routes the server advertises, so
the resolver attaches the descriptor to the prepared connection and the
supervisor learns routes from it.

### GitGui's catalog and credentials are client-owned

- The GitHub routing permission reset is gone: GitGui does not route requests
  through a source-control host.
- The environment cache store is gone: GitGui caches no server-owned snapshots.
- A credential is keyed by its environment, not by its connection. Every route
  of one environment shares the credential the environment issued.
- The desktop shell persists the client-owned registration record verbatim; it
  does not interpret the record. Pairing-time registrations carry credentials,
  but persisted records contain only targets and profiles. Credential writes
  complete through the separate credential backend before a registration can
  connect. Earlier records are scrubbed after moving their credential to that
  backend. Browser credentials are held only in the connection layer's memory,
  including values migrated from earlier origin-scoped storage; Electron uses
  its protected credential bridge. This GitGui policy divergence from T3's
  browser persistence means a browser reload requires pairing again.
- All retained routes keep independent profiles, including learned routes.
  Catalog updates share a lock across environments, following T3's single
  catalog update boundary. Removed routes drop their profiles, and explicit
  environment removal clears its credential and client workspace metadata.
- The platform registry's credential reads, replacements, and removals also use
  environment IDs. A saved registration shadowed by a platform registration is
  removed before the replacement credential is stored.
- `connection/errors.ts` omits absent HTTP trace IDs: GitGui's HTTP errors have
  no trace ID, and Effect's `optionalKey` rejects explicit `undefined`.
- `rpc/http.ts` schema-decodes error bodies and omits absent authentication
  reasons, so a bodyless or nonstandard 401 remains a typed authentication
  failure. GitGui's plain HTTP boundary must perform this decoding itself.
  The deadline encloses body decoding as well as receiving headers: unlike T3's
  `HttpApi` call, GitGui's raw request initially yields an unread response.

### GitGui's Svelte and authentication adapters

The session-scope availability adaptation preserves the pinned runtime snapshot
and Effect versions. It translates T3's authenticated session-state reader and
current-session command boundary to GitGui's repository-management scopes:

- `environment/descriptor.ts` and `authorization/service.ts` perform fresh
  discovery on every authorization attempt. A LAN address can change hosts
  inside the upstream cache window. Identity and protocol checks precede any
  bearer use. Both discovery and `/api/auth/session` bypass the HTTP cache.
  Authorization checks the session identity and returns an immutable scope
  copy. The resolver reuses the verified descriptor for that attempt only,
  fetching one if another implementation omits it.
- `authorization/remote.ts` omits Authorization for an empty bearer and
  forwards explicit ticket deadlines, including zero. `rpc/http.ts` keeps
  transport failures distinct from HTTP status and decoding failures. Both
  success and error bodies have a 256 KiB limit and a shared request deadline.
- `connection/model.ts` adds optional secret-free `sessionScopes` to prepared
  connections; `connection/resolver.ts` preserves it through bearer and SSH
  brokers (the primary broker already spreads the authorization result).
- `rpc/session.ts` copies the grant onto that session; replacement refreshes it.
  Missing scopes explicitly mean unknown authorization, never permission.
- `rpc/client.ts` checks `repository:manage` for catalog Open/Create/Remove
  after resolving the current session, replacing the earlier omission of a
  client permission guard. GitGui's Rust scope enforcement remains authoritative.

The GitGui-owned Svelte environment workspace exposes only those scopes and clears
them on session loss. Action-specific UI combines the grant with connection state
and server capabilities. Registered repository and known worktree selection keep
their existing read-only snapshot path. This divergence is needed because GitGui
ordinary pairing lacks catalog management even when the server advertises it.

These adapters have no vendored counterpart. Browser primary discovery retains
its fragment credential in the lifetime of the application layer after stripping
history, so registration and authentication share it. Bearer inputs are
validated through `/api/auth/session`; bootstrap and pairing inputs are exchanged.
As with T3's onboarding exchange, the adapter leaves the requested scope unset
so the server decides the grant. GitGui's bootstrap grant includes repository
catalog management, while its ordinary pairing grant only permits repository
reads and Git operations; requesting the latter for bootstrap would prevent
opening repositories in Electron.
SSH restoration checks environment identity before using credentials, reuses a
valid saved bearer, and independently issues/exchanges a one-time owner pairing
grant only when the bearer is missing or rejected. Permission
and transient failures do not trigger another exchange. Cached primary sessions
are likewise validated before reuse, recovering rejected sessions through the
current primary grant after a Rust server restart.

The adapted SSH manager's bounded cleanup-journal scan advances independently
per resolved transport route. This GitGui-specific ownership recovery prevents
malformed or unrelated records in an earlier batch from starving later cleanup;
the 1,024-entry and 15-second limits and matching-route checks remain in force.

A development environment that was started without a bootstrap credential does
not require authentication. The browser client reaches it with no credential at
all: the primary environment auth yields an empty bearer, and
`authorization/remote.ts` leaves the `Authorization` header off for an empty
bearer instead of sending an empty `Bearer`. The server answers with its
anonymous session. T3 Code always has a credential for its primary
environment, so it has no equivalent case. A credential the client cached
earlier does not block that path: when the environment no longer requires
authentication, a rejected credential falls back to the anonymous session.

The platform catalog polls every three seconds, as T3's platform source does,
and also refreshes on foreground/online signals. GitGui reads the primary
through its desktop bridge or browser descriptor; typed discovery failures
retain the last successful registration. Explicit restart installs the returned
prepared endpoint immediately. The supervisor continues to own transport retry.
SSH disconnect carries the complete target identity used by preparation.
`connection/routes.ts` also includes `identityFile` in `sshTargetKey`, because
GitGui's desktop SSH manager supports separate connections selected by key.
T3's upstream route key omits this field.

The SSH adapter maps authentication and host-trust cancellation/rejection to
blocked errors, following T3's distinction between prompt/auth failures and
transport failures. The desktop maps OpenSSH diagnostics at its process boundary
to typed bounded IPC categories; the client never classifies diagnostic messages.
Network errors remain transient.

Explicit direct and SSH additions receive independent connection IDs, so one
environment can retain several routes of the same kind. Catalog selection is
stored separately and cannot be overwritten by stale catalog writes. Failed
removal reattaches the selected workspace; credential deletion follows a
successful catalog removal rather than preceding a potentially failed write.
The desktop store commits a cloned state by atomic file replacement before
publishing its cached state, so rejected writes cannot leak an uncommitted
registration or credential deletion into later reads or mutations.

Svelte watchers execute cancellation and consume the registry's `followStream`,
so both session and supervisor replacement are observed. A saved selection waits
for its registration before attaching. Switching environments disposes the old
workspace and promise readers, and asynchronous callbacks are guarded by the
selected environment and activation generation. Disposed workspaces cannot
recreate removed metadata after a pending load completes.

The GitGui-owned Svelte adapter also consumes the shared `ConnectionWakeups`
stream to revalidate each live environment's repository catalog on healthy
foregrounding, without requiring tabs or replacing sessions. Bursts and concurrent
reads coalesce per environment/session; stop releases the stream subscription.
The scoped workspace generation revalidates commit-file and file-diff readers
with unchanged selections and invalidates session-owned hunk reviews. These
translate T3's generation-aware query and foreground data revalidation concepts
to GitGui's Promise presentation boundary; no vendored retry policy changes.

### TypeScript inference workarounds

Removal recovery adds a deliberate `connection/registry.ts` divergence from
the inspected local T3 registry: `recoverRemoval` checks authoritative durable
targets and holds the registration lease through application tab persistence
and journal acknowledgement. GitGui's separate catalog/credential/tab stores
can commit catalog deletion before another cleanup fails, so in-memory presence
cannot prove rollback. SSH release precedes fallible owned-data cleanup; rejected
disconnects retain the old profiles for retry. `platform/persistence.ts` records
this partial-commit contract. The GitGui-owned catalog keeps credential deletion
inside the catalog writer lock, and its browser/desktop adapters reject corrupt
catalogs instead of treating them as authoritative absence. Legacy records with
empty route lists still supply their registration target.

The application journal and tab cleanup stay GitGui-owned. Re-registration
cancels stale intent without touching new data or credentials. SSH process
ownership and host-loss reconciliation remain in Electron/the SSH manager's
existing acquisition journal; no host-wide process stop is added. See
[connection-runtime.md](connection-runtime.md) for transaction and recovery
limitations. The inspected reference remains `70cd258d8aac43ea57494527b00bf36de3efa6c0`;
the pinned runtime snapshot and Effect / `@effect/vitest` versions are unchanged.

Two upstream constructs do not typecheck under plain `tsc`, so they are
written differently here. The behavior is unchanged.

- `connection/driver.ts`: the route checks are forked in one `Effect.gen`
  block, because a `yield*` inside a conditional expression cannot be typed.
- `connection/registry.ts`: `catchTags` is written as `catch` with a named
  error type, because the pipe form cannot infer the error type when the
  callback has a contextual return type.

## Re-syncing with a newer T3 Code

### Desktop updater adaptations

The desktop updater is adapted separately from the client-runtime snapshot
above. Its source is the inspected reference checkout at
`70cd258d8aac43ea57494527b00bf36de3efa6c0`; this does not change the client
runtime's pinned snapshot or Effect version. The desktop files record their
own provenance and are not covered by `scripts/t3code-vendored.json` hashes.

- `apps/desktop/src/updates/update-machine.ts` adapts T3's `updateMachine.ts`
  to GitGui's `phase`-based desktop bridge, plain-text release notes, and an
  explicit installing phase.
- `apps/desktop/src/updates/desktop-updates.ts` adapts `DesktopUpdates.ts`
  to the existing Promise-based Electron lifecycle and an injected engine/local
  server boundary. Startup/polling, explicit download/install, serialization,
  queued-installer preservation, and failure recovery follow T3. Only stable
  Windows/Linux releases are enabled; macOS, nightly/channel switching, and
  remote request/commit handling are deferred.
- `apps/desktop/src/updates/electron-updater.ts` follows T3's narrow
  `ElectronUpdater.ts` adapter boundary. Unsigned Windows builds omit publisher
  signature verification by the selected packaging policy; payload checksums
  remain enabled. The installed 6.8.9 updater's stale install latch is cleared
  only when the service admits an install, so asynchronous spawn failures can
  be retried after recovery without allowing concurrent installs.
- Rust's inherited desktop control and Git drain translate the desktop-owned
  stop boundary without copying T3's service launcher or remote update protocol.
  The Svelte root adapter/UI replace T3's React integration. See
  [desktop control](../crates/gitgui-server/DESKTOP_CONTROL.md) and
  [desktop releases](desktop-releases.md).

Review these files against their recorded source when updating the desktop
updater; do not bulk-sync the shared client runtime to that different snapshot.

### Client-runtime re-sync procedure

1. Select a clean T3 Code checkout at the desired snapshot and inspect its changes.
2. Update the commit and tag in `scripts/t3code-vendored.json` and in all headers.
3. Run `npm run vendor:sync`. Read the drift report; use
   `node scripts/vendor-t3code.mjs --write` to copy changed verbatim bodies while
   preserving their headers. A rewrite intentionally still exits non-zero;
   rerun the check after reviewing it.
4. For every adapted file, apply the upstream change on top of the divergences
   recorded here, and update its header. Review every adapted body before
   accepting a new baseline.
5. Run `npm run check` and `npm test`.
6. Record the reviewed adapted hashes with
   `node scripts/vendor-t3code.mjs --record-adaptations`, then run
   `npm run vendor:sync` again. Commit the manifest with the reviewed changes.


Legacy identity compatibility: GitGui's earlier released backends issued opaque
`gitgui-<pid>-<time>` environment IDs. Persistent startup and all SSH identity
boundaries accept these bounded, trimmed, control-free values without changing
them. New environment IDs, acquisition IDs and process-instance IDs are still
generated as UUIDs; only acquisition/instance inputs require UUID syntax. This
is a GitGui migration adaptation, covered by legacy restart/catalog/bearer,
native inherited-control, helper locator and desktop/client boundary tests.


Development signal shutdown follows T3's `DesktopLifecycle.quitFromSignal`
concept through GitGui's existing Promise lifecycle. On Windows the dev launcher
uses one narrow inherited Node IPC quit message, since terminating the Electron
process bypasses its lifecycle. POSIX signals enter the same normal quit path.
This is parent-only development control, absent from renderer IPC and Git RPC;
packaged/unmanaged launches do not install it. `scripts/dev-session.mjs` owns the
two spawned development children and observes actual exit rather than using a
250 ms process-exit timer. Vite failure requests the same desktop cleanup. A
pending local backend start is retained through quit, preventing a late orphan.
