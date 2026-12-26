/**
 * Vendored from T3 Code (`packages/client-runtime/src/rpc/session.ts`).
 *
 * Upstream: t3code @ 1688f965682d331da16a8c39f049592361f69c8d
 * (`v0.1.2-nightly.20261021.3473`).
 *
 * Divergences from upstream:
 * - Each event/gap consumer acquires its own scoped PubSub subscription.
 * - T3 Code's server speaks `effect/rpc`, so the session is built from
 *   `RpcClient.Protocol` and `RpcSerialization.layerJson`. The GitGui server
 *   is Rust and speaks the GitGui JSON envelope, so the session multiplexes
 *   requests, responses, and events over `effect/socket` directly.
 * - T3 Code waits for an initial server configuration stream before the
 *   session is ready. GitGui has no configuration stream, so the session waits
 *   for the server welcome and one `server.get_info` call.
 * - The welcome has its own deadline. Opening the socket and completing the
 *   application handshake are separate stages, and a server that accepts the
 *   socket but never greets must not hang the connection.
 * - Socket termination settles a pending welcome immediately. GitGui checks
 *   the JSON welcome, server info and health reply against the prepared
 *   environment and blocks incompatible replies, missing control methods
 *   and control RPC permission failures. Valid unready replies can retry.
 *   Invalid JSON envelopes, repeated welcomes, missing success results and
 *   non-increasing event sequences are protocol failures.
 * - Released servers return {} for git.apply_hunks and git.amend. The session
 *   exposes null for these two void results, as declared by the method table.
 * - Every request removes its pending entry on every exit, including a
 *   timeout, an interruption, and a failed write, and a closing session
 *   refuses new requests. Registration and cleanup are uninterruptible.
 * - Abandoned requests send a capability-gated cancellation notification,
 *   translating Effect RPC interruption to the Rust envelope. The server
 *   enforces read-only cancellation.
 * - A blocked session stays blocked. Setup and probe calls that encounter a
 *   closing session preserve the first termination reason.
 * - The event stream is lossless and ordered, and the server's monotonic event
 *   sequence is watched, so a missing event is detected instead of silently
 *   leaving the client with a hole.
 * - The session retains only the authenticated grant's scopes for availability
 *   and command guards; bearer material stays inside connection preparation.
 */
import type { OrderedEventEnvelope, ServerInfo, WelcomeMessage } from "@gitgui/contracts";
import { CAPABILITY_RPC_CANCEL, type CancelRequest } from "@gitgui/contracts";
import { PROTOCOL_VERSION } from "@gitgui/contracts/environment";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type PreparedConnection,
} from "../connection/model.ts";
import {
  GitGuiRpcError,
  type GitGuiRpcMethod,
  type GitGuiRpcMethods,
  type GitGuiRpcProtocolClient,
} from "./protocol.ts";

const SOCKET_OPEN_TIMEOUT = "15 seconds";
/** The server must greet the client after the socket opens. */
const WELCOME_TIMEOUT = "15 seconds";
const REQUEST_TIMEOUT = "30 seconds";

/** A hole in the server's event sequence. */
export interface SequenceGap {
  readonly expected: number;
  readonly received: number;
}

export interface RpcSession {
  /** Undefined means authorization is unknown. Replaced with each session. */
  readonly sessionScopes?: readonly string[];
  readonly client: GitGuiRpcProtocolClient;
  readonly welcome: Effect.Effect<WelcomeMessage, ConnectionAttemptError>;
  readonly initialConfig: Effect.Effect<ServerInfo, ConnectionAttemptError>;
  readonly ready: Effect.Effect<void, ConnectionAttemptError>;
  readonly probe: Effect.Effect<void, ConnectionAttemptError>;
  readonly closed: Effect.Effect<never, ConnectionAttemptError>;
  /**
   * The requests that are still waiting for a response.
   *
   * A request is removed on every exit, so this returns to zero once the
   * session is idle.
   */
  readonly pendingRequests: Effect.Effect<number>;
  /**
   * Holes in the server's event sequence.
   *
   * The server numbers its events monotonically, so a hole means an event was
   * missed and the consumer's view is no longer contiguous.
   */
  readonly sequenceGaps: Stream.Stream<SequenceGap, GitGuiRpcError>;
}

export interface RpcSessionOptions {
  /** How long one request waits for its response. */
  readonly requestTimeout?: Duration.Input;
  /** How long the server has to send its welcome. */
  readonly welcomeTimeout?: Duration.Input;
}

export class RpcSessionFactory extends Context.Service<
  RpcSessionFactory,
  {
    readonly connect: (
      connection: PreparedConnection,
    ) => Effect.Effect<RpcSession, ConnectionAttemptError, Scope.Scope>;
  }
>()("@gitgui/client-runtime/rpc/session/RpcSessionFactory") {}

interface PendingRequest {
  readonly deferred: Deferred.Deferred<unknown, GitGuiRpcError>;
  readonly method: GitGuiRpcMethod;
  readonly startedAt: number;
  readonly inFlightBeforeSend: number;
  writeStartedAt?: number;
  sentAt?: number;
}

const measuredMethods = new Set<GitGuiRpcMethod>([
  "git.commit_file_diff",
  "git.working_tree_file_diff",
  "git.hunk_preview",
  "git.apply_hunks",
  "git.stage",
  "git.unstage",
  "repositories.refresh",
]);

const monotonicNow = () => globalThis.performance?.now?.() ?? Date.now();
const utf8ByteLength = (text: string) => {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    } else bytes += 3;
    if (bytes >= 0x7fffffff) return 0x7fffffff;
  }
  return bytes;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.fn("RpcSessionFactory.make")(function* (
  options: RpcSessionOptions = {},
) {
  const requestTimeout = options.requestTimeout ?? REQUEST_TIMEOUT;
  const welcomeTimeout = options.welcomeTimeout ?? WELCOME_TIMEOUT;
  const webSocketConstructor = yield* Socket.WebSocketConstructor;

  const connect = Effect.fnUntraced(function* (
    connection: PreparedConnection,
  ): Effect.fn.Return<RpcSession, ConnectionAttemptError, Scope.Scope> {
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": connection.environmentId,
    });

    const socketLayer = Socket.layerWebSocket(connection.socketUrl, {
      openTimeout: SOCKET_OPEN_TIMEOUT,
    });
    const socketContext = yield* Layer.build(
      socketLayer.pipe(
        Layer.provide(Layer.succeed(Socket.WebSocketConstructor, webSocketConstructor)),
      ),
    );
    const socket = Context.get(socketContext, Socket.Socket);
    const reader = yield* socket.reader.pipe(
      Effect.mapError(
        () =>
          new ConnectionTransientError({
            reason: "transport",
            detail: `${connection.label} could not open its WebSocket stream.`,
          }),
      ),
    );
    const writer = yield* socket.writer;

    const welcome = yield* Deferred.make<WelcomeMessage, ConnectionAttemptError>();
    /** The reason the session ended. The first reason wins. */
    const terminated = yield* Deferred.make<never, ConnectionAttemptError>();
    /** Set once the session starts closing, so no new request is accepted. */
    const closing = yield* Ref.make(false);
    const pending = yield* Ref.make<ReadonlyMap<string, PendingRequest>>(new Map());
    const lastSequence = yield* Ref.make<number | undefined>(undefined);
    // An unbounded, non-blocking publication: the reader never waits for a
    // slow consumer, so a slow subscriber cannot delay an RPC response.
    const events = yield* PubSub.unbounded<OrderedEventEnvelope>();
    const gaps = yield* PubSub.unbounded<SequenceGap>();
    yield* Effect.addFinalizer(() => Effect.all([
      PubSub.shutdown(events), PubSub.shutdown(gaps),
    ], { discard: true }));
    let requestCounter = 0;
    let supportsCancellation = false;

    const validationError = (value: unknown, kind: "handshake" | "health") => {
      if (!isRecord(value) || typeof value["environment_id"] !== "string"
        || typeof value["protocol_version"] !== "number"
        || (kind === "handshake" && (!Array.isArray(value["capabilities"])
          || !value["capabilities"].every((item) => typeof item === "string")))
        || (kind === "health" && (typeof value["ready"] !== "boolean"
          || typeof value["lifecycle"] !== "string"
          || !["starting", "ready", "stopping", "stopped", "failed"].includes(value["lifecycle"])))) {
        return new ConnectionBlockedError({
          reason: "unsupported",
          failureCause: "invalid_response",
          detail: `${connection.label} sent an invalid GitGui handshake or health response.`,
        });
      }
      if (value["environment_id"] !== connection.environmentId) {
        return new ConnectionBlockedError({
          reason: "configuration",
          detail: `Connected environment ${value["environment_id"]} does not match ${connection.environmentId}.`,
        });
      }
      if (value["protocol_version"] !== PROTOCOL_VERSION) {
        return new ConnectionBlockedError({
          reason: "unsupported",
          detail: `GitGui protocol version ${value["protocol_version"]} is incompatible with ${PROTOCOL_VERSION}.`,
        });
      }
      return undefined;
    };

    const controlError = (error: GitGuiRpcError, stage: "setup" | "probe" | "session"): ConnectionAttemptError => {
      if (error.code === "forbidden" || error.code === "unauthorized") {
        return new ConnectionBlockedError({
          reason: error.code === "forbidden" ? "permission" : "authentication",
          detail: error.message,
        });
      }
      if (["invalid_request", "invalid_params", "method_not_found", "not_implemented",
        "protocol_error", "invalid_frame", "invalid_response", "unknown_message"].includes(error.code)) {
        return new ConnectionBlockedError({
          reason: "unsupported",
          failureCause: "invalid_response",
          detail: `${connection.label} does not support the required GitGui protocol (${error.code}).`,
        });
      }
      if (stage === "session") {
        return new ConnectionTransientError({ reason: "transport", detail: error.message });
      }
      return new ConnectionTransientError({
        reason: stage === "setup" ? "remote-unavailable" : "transport",
        detail: stage === "setup"
          ? `${connection.label} could not describe itself: ${error.message}`
          : `${connection.label} did not respond to a connection health check: ${error.message}`,
      });
    };

    const failPending = (errorFor: (id: string) => GitGuiRpcError) =>
      Ref.getAndSet(pending, new Map()).pipe(
        Effect.flatMap((current) =>
          Effect.forEach(
            current,
            ([id, entry]) => Deferred.fail(entry.deferred, errorFor(id)),
            { discard: true, concurrency: "unbounded" },
          ),
        ),
      );

    /**
     * Ends the session once, with the first reason that arrives.
     *
     * A deliberate block is not overwritten by the socket close that follows
     * it, so the supervisor keeps the environment blocked instead of retrying
     * it as a transient failure.
     */
    const terminate = (error: ConnectionAttemptError, protocolError?: GitGuiRpcError) =>
      Effect.gen(function* () {
        yield* Ref.set(closing, true);
        yield* Deferred.fail(welcome, error);
        const completed = yield* Deferred.fail(terminated, error);
        if (!completed) return;
        yield* Effect.logDebug("The GitGui RPC session ended.", { reason: error.reason });
        yield* failPending((id) =>
          protocolError && (protocolError.requestId === undefined || protocolError.requestId === id)
            ? protocolError
            : new GitGuiRpcError({ code: "disconnected", message: error.detail }),
        );
      }).pipe(Effect.uninterruptible);

    /** Records the event and watches the server's sequence for holes. */
    const publishEvent = (event: OrderedEventEnvelope) =>
      Effect.gen(function* () {
        const previous = yield* Ref.get(lastSequence);
        if (previous !== undefined && event.sequence <= previous) {
          return yield* new GitGuiRpcError({
            code: "invalid_frame",
            message: "GitGui sent a duplicate or out-of-order event.",
          });
        }
        if (previous !== undefined && event.sequence > previous + 1) {
          yield* PubSub.publish(gaps, {
            expected: previous + 1,
            received: event.sequence,
          });
        }
        yield* Ref.set(lastSequence, event.sequence);
        yield* PubSub.publish(events, event);
      });

    const handleFrame = (text: string) =>
      Effect.gen(function* () {
        const message = yield* Effect.try({
          try: () => JSON.parse(text) as unknown,
          catch: () =>
            new GitGuiRpcError({
              code: "invalid_frame",
              message: "GitGui sent invalid JSON.",
            }),
        });
        if (!isRecord(message)) {
          return yield* Effect.fail(
            new GitGuiRpcError({ code: "invalid_frame", message: "GitGui sent an unknown message." }),
          );
        }
        const type = message["type"];
        if (type === "welcome") {
          const error = validationError(message, "handshake");
          if (error) return yield* error;
          if (yield* Deferred.isDone(welcome)) {
            return yield* new GitGuiRpcError({ code: "invalid_frame", message: "GitGui sent a second welcome." });
          }
          const payload = message as unknown as WelcomeMessage;
          supportsCancellation = payload.capabilities.includes(CAPABILITY_RPC_CANCEL);
          return yield* Deferred.succeed(welcome, payload);
        }
        if (type === "response") {
          const id = message["id"];
          if (typeof id !== "string") {
            return yield* Effect.fail(
              new GitGuiRpcError({ code: "invalid_response", message: "GitGui sent a response without an id." }),
            );
          }
          const entry = (yield* Ref.get(pending)).get(id);
          if (entry === undefined) {
            return yield* Effect.void;
          }
          if (message["ok"] === true && !Object.hasOwn(message, "result")) {
            return yield* new GitGuiRpcError({
              code: "invalid_response",
              message: "GitGui sent a successful response without a result.",
              requestId: id,
            });
          }
          if (measuredMethods.has(entry.method)) {
            const receivedAt = monotonicNow();
            const responseBytes = utf8ByteLength(text);
            console.debug("[GitGui RPC diagnostic]", {
              method: entry.method,
              writerWaitMs: Math.max(0, (entry.sentAt ?? receivedAt) - (entry.writeStartedAt ?? entry.startedAt)),
              roundTripMs: Math.max(0, receivedAt - entry.startedAt),
              responseBytes,
              inFlightBeforeSend: entry.inFlightBeforeSend,
              ok: message["ok"] === true,
            });
          }
          yield* Ref.update(pending, (current) => {
            const next = new Map(current);
            next.delete(id);
            return next;
          });
          if (message["ok"] === true) {
            const result = entry.method === "git.apply_hunks" || entry.method === "git.amend"
              ? null
              : message["result"];
            return yield* Deferred.succeed(entry.deferred, result);
          }
          const error = message["error"];
          const details = isRecord(error) ? error : {};
          return yield* Deferred.fail(
            entry.deferred,
            new GitGuiRpcError({
              code: typeof details["code"] === "string" ? details["code"] : "protocol_error",
              message:
                typeof details["message"] === "string"
                  ? details["message"]
                  : "The GitGui server rejected the request.",
              requestId: id,
              ...(details["details"] === undefined ? {} : { details: details["details"] }),
            }),
          );
        }
        if (type === "event") {
          if (typeof message["event"] !== "string" || typeof message["sequence"] !== "number"
            || !Number.isSafeInteger(message["sequence"]) || message["sequence"] < 0) {
            return yield* Effect.fail(
              new GitGuiRpcError({ code: "invalid_frame", message: "GitGui sent an invalid event envelope." }),
            );
          }
          return yield* publishEvent(message as unknown as OrderedEventEnvelope);
        }
        if (type === "protocol_error") {
          const error = message["error"];
          const details = isRecord(error) ? error : {};
          const failure = new GitGuiRpcError({
            code: typeof details["code"] === "string" ? details["code"] : "protocol_error",
            message:
              typeof details["message"] === "string"
                ? details["message"]
                : "The GitGui server rejected the session.",
          });
          return yield* Effect.fail(failure);
        }
        return yield* Effect.fail(
          new GitGuiRpcError({ code: "unknown_message", message: "GitGui sent an unknown protocol message." }),
        );
      });

    const readLoop = Effect.gen(function* () {
      const decoder = new TextDecoder();
      for (;;) {
        const chunks = yield* reader.pull;
        for (const chunk of chunks) {
          const text = typeof chunk === "string" ? chunk : decoder.decode(chunk);
          yield* handleFrame(text);
        }
      }
    }).pipe(
      Effect.catchTag("ConnectionBlockedError", (error) => terminate(error)),
      Effect.catchTag("GitGuiRpcError", (error) => terminate(controlError(error, "session"), error)),
      Effect.ignore,
      // The reader always reports the end of the session, however it ended.
      Effect.ensuring(
        terminate(
          new ConnectionTransientError({
            reason: "transport",
            detail: `${connection.label} disconnected.`,
          }),
        ),
      ),
      Effect.forkScoped,
    );
    yield* readLoop;

    const call = <K extends GitGuiRpcMethod>(
      method: K,
      input: GitGuiRpcMethods[K]["input"],
    ): Effect.Effect<GitGuiRpcMethods[K]["output"], GitGuiRpcError> =>
      Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
        if (yield* Ref.get(closing)) {
          return yield* new GitGuiRpcError({
            code: "session_closed",
            message: `The GitGui session for ${method} is closing.`,
          });
        }
        requestCounter += 1;
        const id = `request-${requestCounter}`;
        const startedAt = monotonicNow();
        const inFlightBeforeSend = (yield* Ref.get(pending)).size;
        const deferred = yield* Deferred.make<unknown, GitGuiRpcError>();
        yield* Ref.update(pending, (current) => {
          const next = new Map(current);
          next.set(id, { deferred, method, startedAt, inFlightBeforeSend });
          return next;
        });
        // The entry is removed on every exit: a response, a rejection, a
        // timeout, an interruption, or a failed write. Mask registration so
        // interruption cannot land before this cleanup is installed.
        const result = yield* Effect.ensuring(
          restore(Effect.gen(function* () {
            const writeStartedAt = monotonicNow();
            const entryBeforeWrite = (yield* Ref.get(pending)).get(id);
            if (entryBeforeWrite) entryBeforeWrite.writeStartedAt = writeStartedAt;
            yield* writer
              .write(JSON.stringify({ id, method, params: input }))
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new GitGuiRpcError({
                      code: "transport",
                      message: `Unable to send the ${method} request to GitGui.`,
                      requestId: id,
                      details: String(cause),
                    }),
                ),
              );
            const entry = (yield* Ref.get(pending)).get(id);
            if (entry) entry.sentAt = monotonicNow();
            return yield* Deferred.await(deferred).pipe(
              Effect.timeoutOption(requestTimeout),
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    Effect.fail(
                      new GitGuiRpcError({
                        code: "request_timeout",
                        message: `GitGui request timed out: ${method}`,
                        requestId: id,
                      }),
                    ),
                  onSome: Effect.succeed,
                }),
              ),
            );
          })),
          Effect.gen(function* () {
            const abandoned = yield* Ref.modify(pending, (current) => {
              const next = new Map(current);
              next.delete(id);
              return [current.has(id), next] as const;
            });
            if (abandoned && supportsCancellation && !(yield* Ref.get(closing))) {
              const notification: CancelRequest = { type: "cancel", id };
              yield* writer.write(JSON.stringify(notification)).pipe(Effect.ignore);
            }
          }),
        );
        return result as GitGuiRpcMethods[K]["output"];
      }));

    const client: GitGuiRpcProtocolClient = {
      call,
      events: Stream.unwrap(Effect.map(PubSub.subscribe(events), Stream.fromSubscription)),
    };

    const welcomeEffect = Deferred.await(welcome).pipe(
      Effect.timeoutOption(welcomeTimeout),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new ConnectionTransientError({
                reason: "timeout",
                detail: `${connection.label} did not send a welcome message.`,
              }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

    const failControl = (stage: "setup" | "probe") => (error: GitGuiRpcError) =>
      Effect.gen(function* () {
        // A protocol block can race the control call immediately after welcome.
        if ((error.code === "session_closed" || error.code === "disconnected") && (yield* Ref.get(closing))) {
          return yield* Deferred.await(terminated);
        }
        return yield* controlError(error, stage);
      });

    const initialConfig = welcomeEffect.pipe(
      Effect.flatMap(() =>
        call("server.get_info", {}).pipe(
          Effect.catch(failControl("setup")),
          Effect.flatMap((info) => {
            const error = validationError(info, "handshake");
            return error ? Effect.fail(error) : Effect.succeed(info);
          }),
        ),
      ),
    );

    const probe = welcomeEffect.pipe(
      Effect.flatMap(() => call("server.get_status", {}).pipe(
        Effect.catch(failControl("probe")),
      )),
      Effect.flatMap((status): Effect.Effect<void, ConnectionAttemptError> => {
        const error = validationError(status, "health");
        if (error) return Effect.fail(error);
        if (status.ready !== true || status.lifecycle !== "ready") {
          return Effect.fail(new ConnectionTransientError({
            reason: "remote-unavailable",
            detail: `${connection.label} is not ready.`,
          }));
        }
        return Effect.void;
      }),
      Effect.withSpan("clientRuntime.connection.rpcSession.probe"),
    );

    // Closing the scope closes the socket, which ends the session.
    yield* Effect.addFinalizer(() =>
      terminate(
        new ConnectionTransientError({
          reason: "transport",
          detail: `${connection.label} closed the session.`,
        }),
      ),
    );

    return {
      sessionScopes: connection.sessionScopes === undefined ? undefined : Object.freeze([...connection.sessionScopes]),
      client,
      welcome: welcomeEffect,
      initialConfig,
      ready: Effect.asVoid(initialConfig),
      probe,
      closed: Deferred.await(terminated),
      pendingRequests: Ref.get(pending).pipe(Effect.map((current) => current.size)),
      sequenceGaps: Stream.unwrap(Effect.map(PubSub.subscribe(gaps), Stream.fromSubscription)),
    } satisfies RpcSession;
  });

  return RpcSessionFactory.of({ connect });
});

export const layer = (options: RpcSessionOptions = {}) =>
  Layer.effect(RpcSessionFactory, make(options));
