/**
 * TalosEventStream — browser and Node-compatible SSE client for the Talos platform event stream.
 *
 * Design properties:
 * - Uses the Fetch API to open a text/event-stream connection; works in browsers and Node ≥18.
 * - Sends `Last-Event-ID` on every reconnect so the server can resume from the last seen event.
 * - Exponential backoff with jitter and a configurable cap; respects valid,
 *   bounded `retry:` fields from the server.
 * - Heartbeat detection: treats N consecutive comment-only ticks as a stall and reconnects.
 * - Duplicate suppression: an optional SeenStore lets callers skip already-processed event IDs.
 * - Abort/close: the stream can be cancelled at any time via `close()` or an external AbortSignal.
 * - Auth: reads the Bearer token from TalosClient options; never logged.
 * - Observability: privacy-safe structured log calls — no payloads or credentials are emitted.
 * - All resource consumption is bounded: reconnect budget, max delay, heartbeat window.
 * - Schema version negotiation: sends an `X-Talos-Event-Schema-Version` request header and
 *   validates the server's acknowledged version from the response header. Mismatches surface
 *   as {@link SchemaVersionMismatchError} before any events are delivered.
 * - Parser hardening: handles \r\n line endings, UTF-8 BOM, oversized fields, empty data lines,
 *   malformed frames, and deeply split chunks without unbounded memory growth.
 */

import type { Logger } from "./webhooks.js";
import type { ChaosInjector } from "./chaos.js";
import { FaultType } from "./chaos.js";

// ── Schema version constants ───────────────────────────────────────────────────

/**
 * The current event schema version advertised by this SDK build.
 * Increment this whenever the event payload shape changes in a breaking way.
 */
export const TALOS_EVENT_SCHEMA_VERSION = "1" as const;

/**
 * The HTTP request header used to advertise the client's preferred event
 * schema version to the server.
 */
export const SCHEMA_VERSION_REQUEST_HEADER = "X-Talos-Event-Schema-Version" as const;

/**
 * The HTTP response header through which the server acknowledges the
 * negotiated event schema version.
 */
export const SCHEMA_VERSION_RESPONSE_HEADER = "X-Talos-Event-Schema-Version-Ack" as const;

/** Maximum public event payload version understood by this SDK build. */
export const MAX_SUPPORTED_EVENT_PAYLOAD_VERSION = 1 as const;

export class UnsupportedEventPayloadVersionError extends Error {
  constructor(
    public readonly version: number,
    public readonly maxSupportedVersion: number = MAX_SUPPORTED_EVENT_PAYLOAD_VERSION,
  ) {
    super(
      `Unsupported event payload version: ${version}; maximum supported version is ${maxSupportedVersion}`,
    );
    this.name = "UnsupportedEventPayloadVersionError";
  }
}

export function validateEventPayloadVersion(
  payload: unknown,
  maxSupportedVersion: number = MAX_SUPPORTED_EVENT_PAYLOAD_VERSION,
): void {
  if (typeof payload !== "object" || payload === null) return;
  const version = (payload as Record<string, unknown>).version;
  if (version === undefined) return;
  if (typeof version === "number" && version > maxSupportedVersion) {
    throw new UnsupportedEventPayloadVersionError(version, maxSupportedVersion);
  }
}

// ── Schema version types ───────────────────────────────────────────────────────

/**
 * Result of a schema version negotiation exchange with the server.
 *
 * - `negotiated` — the version agreed upon. Equal to the requested version
 *   when the server acknowledges it, or the server's advertised version when
 *   the server sent a different value.
 * - `requested` — the version the client sent in the request header.
 * - `serverAcknowledged` — the version the server returned in the response
 *   header, or `undefined` when the server did not send the header.
 * - `compatible` — `true` when the negotiation succeeded without conflicts.
 */
export interface SchemaVersionNegotiationResult {
  /** The version in active use for this connection. */
  negotiated: string;
  /** The version requested by the client. */
  requested: string;
  /**
   * The version acknowledged by the server, or `undefined` when the server
   * did not return a schema-version header (treated as version-unaware).
   */
  serverAcknowledged: string | undefined;
  /**
   * `true` when the server acknowledged the exact version requested, or when
   * the server did not send a version header (version-unaware server, treated
   * as compatible for forward compatibility).
   */
  compatible: boolean;
}

// ── Schema version error ───────────────────────────────────────────────────────

/**
 * Thrown when the server returns a schema-version header that is explicitly
 * incompatible with the requested version. This is a hard error — the stream
 * does not open, and no events are delivered.
 *
 * Privacy-safe: the error message never includes request payloads,
 * credentials, or sensitive media.
 */
export class SchemaVersionMismatchError extends Error {
  /** The version the client requested. */
  public readonly requested: string;
  /** The version the server acknowledged. */
  public readonly serverAcknowledged: string;

  constructor(requested: string, serverAcknowledged: string) {
    super(
      `SchemaVersionMismatchError: client requested event schema version "${requested}" ` +
        `but server acknowledged "${serverAcknowledged}". ` +
        `Upgrade the SDK or configure schemaVersion to match the server.`,
    );
    this.name = "SchemaVersionMismatchError";
    this.requested = requested;
    this.serverAcknowledged = serverAcknowledged;
  }
}

/** Why a serialized event cursor could not be used by a stream. */
export type TalosCursorValidationReason =
  | "invalid_cursor"
  | "origin_mismatch"
  | "stream_mismatch"
  | "invalid_stream_url";

/** Thrown locally when a serialized event cursor is malformed or out of scope. */
export class TalosCursorValidationError extends Error {
  public readonly code = "cursor_validation_error";

  constructor(public readonly reason: TalosCursorValidationReason) {
    super(`Invalid Talos event cursor: ${reason.replaceAll("_", " ")}`);
    this.name = "TalosCursorValidationError";
  }
}

// ── Version negotiation helper ─────────────────────────────────────────────────

/**
 * Parse and validate the schema version headers from an SSE response.
 *
 * Rules:
 * - If the server did not return `X-Talos-Event-Schema-Version-Ack`, the
 *   negotiation is treated as compatible (the server is version-unaware).
 * - If the server returned the header with the same value as requested, the
 *   negotiation is compatible.
 * - If the server returned a different non-empty version string and
 *   `strictVersionCheck` is `true`, the negotiation is incompatible and
 *   {@link SchemaVersionMismatchError} is thrown.
 * - If `strictVersionCheck` is `false` (the default), a version mismatch is
 *   logged as a warning but does not throw — forward compatibility favored.
 *
 * @param requested - The version string sent in the request header.
 * @param headers   - The fetch `Headers` object from the SSE response.
 * @param strict    - When `true`, a mismatch throws instead of warns.
 * @param logger    - Optional privacy-safe logger for warnings.
 * @returns         {@link SchemaVersionNegotiationResult}
 * @throws          {@link SchemaVersionMismatchError} when strict and mismatched.
 */
export function negotiateSchemaVersion(
  requested: string,
  headers: Headers,
  strict: boolean,
  logger?: Logger,
): SchemaVersionNegotiationResult {
  const serverAcknowledged =
    headers.get(SCHEMA_VERSION_RESPONSE_HEADER) ?? undefined;

  const compatible =
    serverAcknowledged === undefined || serverAcknowledged === requested;

  const negotiated = serverAcknowledged ?? requested;

  const result: SchemaVersionNegotiationResult = {
    negotiated,
    requested,
    serverAcknowledged,
    compatible,
  };

  if (!compatible) {
    if (strict) {
      throw new SchemaVersionMismatchError(requested, serverAcknowledged!);
    }
    logger?.warn("sse:schema_version_mismatch", {
      requested,
      serverAcknowledged,
    });
  }

  return result;
}

// ── Parser hardening constants ─────────────────────────────────────────────────

/**
 * Maximum byte length of a single SSE field value (field name excluded).
 * Values that exceed this limit are silently truncated and a warning is emitted.
 * Protects against malicious or malfunctioning servers sending arbitrarily
 * large payloads through a single SSE field.
 *
 * @default 1_048_576 (1 MiB)
 */
export const SSE_MAX_FIELD_BYTES = 1_048_576;

/**
 * Maximum number of data lines accumulated per SSE event frame.
 * Frames that exceed this limit are discarded and a warning is emitted.
 * Protects against server bugs that emit thousands of `data:` lines per frame.
 *
 * @default 1_000
 */
export const SSE_MAX_DATA_LINES = 1_000;

/**
 * The UTF-8 byte order mark (BOM) that some servers prepend to the first
 * chunk of a text/event-stream response. Per the SSE specification, a BOM
 * at the beginning of the stream must be ignored.
 */
const UTF8_BOM = "\uFEFF";

// ── Public event types ─────────────────────────────────────────────────────────

/** All well-known event types the Talos platform emits on the event stream. */
export type TalosEventType =
  | "activity.created"
  | "approval.created"
  | "approval.decided"
  | "revenue.recorded"
  | "job.created"
  | "job.completed"
  | "job.failed"
  | "talos.status_changed"
  | "heartbeat"
  | (string & {}); // allow unknown future events without losing type narrowing on known ones

/** A parsed SSE event delivered to the caller. */
export interface TalosStreamEvent {
  /** The SSE `id:` field — used for Last-Event-ID on reconnect. May be absent. */
  id: string | undefined;
  /** The SSE `event:` field. Defaults to `"message"` if the server omits it. */
  type: TalosEventType;
  /** The SSE `data:` field, concatenated across multi-line data blocks. */
  data: string;
  /** Wall-clock time the event was received by the client. */
  receivedAt: Date;
}

/** Callback invoked for each deduplicated, non-heartbeat event. */
export type TalosEventHandler = (
  event: TalosStreamEvent,
) => void | Promise<void>;

/** Callback invoked when the stream enters an error state before a reconnect attempt. */
export type TalosStreamErrorHandler = (error: unknown, attempt: number) => void;

/** Callback invoked when the stream closes permanently (abort or budget exhausted). */
export type TalosStreamCloseHandler = () => void;

/** Connection lifecycle states exposed by the event stream. */
export type TalosStreamState =
  | "idle"
  | "connecting"
  | "open"
  | "reconnecting"
  | "closed";

/** Callback invoked when the event stream changes connection state. */
export type TalosStreamStateHandler = (state: TalosStreamState) => void;

// ── Duplicate suppression ──────────────────────────────────────────────────────

/**
 * Optional store to suppress duplicate events across reconnects.
 * The in-memory default is sufficient for process lifetime dedup;
 * supply a persistent implementation (Redis, DB) for cross-restart guarantees.
 */
export interface SeenStore {
  has(id: string): boolean | Promise<boolean>;
  add(id: string): void | Promise<void>;
}

/** Simple bounded in-memory SeenStore (LRU eviction when capacity is reached). */
export class InMemorySeenStore implements SeenStore {
  private readonly ids: string[] = [];
  constructor(private readonly capacity: number = 10_000) {}

  has(id: string): boolean {
    return this.ids.includes(id);
  }

  add(id: string): void {
    if (this.ids.length >= this.capacity) {
      this.ids.splice(0, Math.ceil(this.capacity * 0.1)); // evict oldest 10%
    }
    this.ids.push(id);
  }
}

// ── Resumable checkpoint ───────────────────────────────────────────────────────

/**
 * A persisted checkpoint capturing the last acknowledged event identity for a
 * stream. The stream loads this on connect so resumption survives process
 * restarts, and saves an updated checkpoint after every acknowledged event.
 */
export interface EventStreamCheckpoint {
  /** The SSE `id:` of the last acknowledged event. Drives `Last-Event-ID`. */
  eventId: string;
  /**
   * Monotonic ordering hint when the server provides one (parsed from the
   * event payload). Informational; the stream does not require it to resume.
   */
  sequence?: number;
  /** ISO 8601 timestamp captured when the checkpoint was recorded. */
  recordedAt: string;
  /**
   * `true` when the resume that produced this checkpoint detected a
   * server-side history gap (the server could not replay from the prior
   * cursor). Lets callers distinguish a clean resume from a gap recovery.
   */
  hadHistoryGap?: boolean;
}

/** How the server signalled a history gap on reconnect. */
export type HistoryGapSignal = "response-header" | "event";

/**
 * Information surfaced to {@link TalosEventStreamOptions.onHistoryGap} when the
 * stream detects that the server could not replay history from the last
 * checkpoint, distinguishing a history gap from an ordinary reconnect.
 */
export interface HistoryGapInfo {
  /** The checkpoint the stream attempted to resume from, if any. */
  requestedAfterEventId?: string;
  /** How the gap was signalled. */
  signal: HistoryGapSignal;
  /** Server-supplied reason, when present. */
  reason?: string;
  /** The earliest event id the server can currently replay, if provided. */
  firstAvailableEventId?: string;
  /** ISO 8601 timestamp the gap was detected. */
  detectedAt: string;
}

/**
 * Caller-supplied durable store for the last acknowledged event identity.
 *
 * Used by {@link TalosEventStream} so resume cursors survive process restarts.
 * The stream calls `load()` once on connect to seed `Last-Event-ID`, and
 * `save()` after every acknowledged event (in `"auto"` ack mode) or when the
 * caller calls {@link TalosEventStream.acknowledge} (in `"manual"` mode).
 *
 * Implementations must not throw from `load` / `save` / `clear` — a thrown
 * error is swallowed and treated as "no checkpoint available" so a
 * misbehaving store never wedges the stream.
 */
export interface CheckpointStore {
  /** Load the persisted checkpoint, or `undefined` when none exists. */
  load(): Promise<EventStreamCheckpoint | undefined>;
  /** Persist (overwrite) the current checkpoint. */
  save(checkpoint: EventStreamCheckpoint): Promise<void>;
  /** Drop the persisted checkpoint. */
  clear(): Promise<void>;
}

/** When the stream persists a checkpoint. See {@link TalosEventStreamOptions.ackMode}. */
export type CheckpointAckMode = "auto" | "manual";

/**
 * Simple in-memory {@link CheckpointStore} for process-lifetime resume.
 * Supply a persistent implementation (DB, Redis, file) for cross-restart
 * guarantees. Methods are async to match the {@link CheckpointStore} contract.
 */
export class InMemoryCheckpointStore implements CheckpointStore {
  private checkpoint?: EventStreamCheckpoint;
  async load(): Promise<EventStreamCheckpoint | undefined> {
    return this.checkpoint;
  }
  async save(checkpoint: EventStreamCheckpoint): Promise<void> {
    this.checkpoint = { ...checkpoint };
  }
  async clear(): Promise<void> {
    this.checkpoint = undefined;
  }
}

// ── Configuration ──────────────────────────────────────────────────────────────

export interface TalosEventStreamOptions {
  /**
   * The platform event-stream URL path (relative to the client's baseUrl).
   * @default "/api/events"
   */
  path?: string;

  /**
   * Serialized cursor returned by {@link TalosEventStream.serializeCursor}.
   * The cursor is validated against this stream's API origin and path before
   * the stream starts.
   */
  cursor?: string;

  /**
   * Auth header value — typically `"Bearer <key>"`.
   * When not set, no Authorization header is sent.
   */
  authHeader?: string;

  /**
   * The event schema version to advertise to the server in the
   * `X-Talos-Event-Schema-Version` request header.
   *
   * The server is expected to echo the negotiated version back via the
   * `X-Talos-Event-Schema-Version-Ack` response header. When the server
   * does not return this header it is treated as version-unaware and the
   * connection proceeds normally.
   *
   * @default TALOS_EVENT_SCHEMA_VERSION ("1")
   */
  schemaVersion?: string;

  /**
   * When `true`, a server acknowledgement that differs from `schemaVersion`
   * causes the connection to fail immediately with a
   * {@link SchemaVersionMismatchError}. No events are delivered.
   *
   * When `false` (the default), a mismatch is logged as a warning and the
   * stream opens normally, favouring forward compatibility.
   *
   * @default false
   */
  strictSchemaVersionCheck?: boolean;
  /** Maximum public event payload version accepted from SSE payloads. */
  maxSupportedEventPayloadVersion?: number;

  /** Reconnect budget — maximum number of reconnect attempts before giving up. @default 10 */
  maxReconnectAttempts?: number;

  /**
   * Base reconnect delay in milliseconds. Valid server `retry:` hints may
   * update this value, capped at `maxReconnectDelayMs`. @default 1000
   */
  baseReconnectDelayMs?: number;

  /** Maximum reconnect delay in milliseconds. @default 30_000 */
  maxReconnectDelayMs?: number;

  /** Whether to apply full jitter to reconnect delays. @default true */
  jitter?: boolean;

  /**
   * Number of consecutive heartbeat ticks (comment lines / `event: heartbeat`) with no
   * data events before the client treats the connection as stalled and reconnects.
   * @default 3
   */
  maxHeartbeatMisses?: number;

  /**
   * Interval in milliseconds at which the heartbeat watchdog fires.
   * @default 30_000
   */
  heartbeatIntervalMs?: number;

  /** Optional store for duplicate-event suppression. */
  seenStore?: SeenStore;

  /**
   * Optional durable checkpoint store for cross-restart resume. When set,
   * the stream seeds `Last-Event-ID` from the persisted checkpoint on connect
   * and persists an updated checkpoint after every acknowledged event, so a
   * process restart resumes from the last acknowledged event identity rather
   * than the live (in-memory) cursor.
   *
   * Omitting it preserves the prior in-memory-only behavior.
   */
  checkpointStore?: CheckpointStore;

  /**
   * When to persist a checkpoint to {@link TalosEventStreamOptions.checkpointStore}.
   *
   * - `"auto"` (default): persist after every delivered, non-duplicate event.
   * - `"manual"`: only persist when the caller calls
   *   {@link TalosEventStream.acknowledge} with the event id it has processed.
   *
   * Has no effect when `checkpointStore` is not set.
   */
  ackMode?: CheckpointAckMode;

  /**
   * Handler invoked when the stream detects a server-side history gap on
   * reconnect (the server could not replay from the last checkpoint). Lets
   * callers distinguish a history gap from an ordinary (replayable) reconnect.
   * Invoked fire-and-forget and must not throw.
   */
  onHistoryGap?: (info: HistoryGapInfo) => void;

  /** Privacy-safe logger. Payloads and credentials are never passed to it. */
  logger?: Logger;

  /** External AbortSignal — closing this also closes the stream. */
  signal?: AbortSignal;

  /** Seeded random function, for deterministic tests. @default Math.random */
  random?: () => number;

  /** Fetch implementation override (for testing). @default globalThis.fetch */
  fetch?: typeof globalThis.fetch;

  /** Optional chaos injector for fault injection during SSE connections. */
  chaosInjector?: ChaosInjector;

  /**
   * Maximum byte length of a single SSE field value before it is silently
   * truncated. Protects against malicious or runaway servers.
   * @default SSE_MAX_FIELD_BYTES (1 MiB)
   */
  maxFieldBytes?: number;

  /**
   * Maximum number of \`data:\` lines accumulated per SSE event frame before
   * the frame is discarded. Protects against servers emitting runaway frames.
   * @default SSE_MAX_DATA_LINES (1 000)
   */
  maxDataLines?: number;
}

interface SerializedEventCursor {
  version: 1;
  origin: string;
  stream: string;
  eventId: string;
}

function eventStreamIdentity(
  baseUrl: string,
  path: string,
): Pick<SerializedEventCursor, "origin" | "stream"> {
  let url: URL;
  try {
    url = new URL(`${baseUrl.replace(/\/$/, "")}${path}`);
  } catch {
    throw new TalosCursorValidationError("invalid_stream_url");
  }
  return {
    origin: url.origin,
    stream: `${url.pathname}${url.search}`,
  };
}

function deserializeEventCursor(
  serialized: string,
  baseUrl: string,
  path: string,
): string {
  let cursor: unknown;
  try {
    cursor = JSON.parse(serialized);
  } catch {
    throw new TalosCursorValidationError("invalid_cursor");
  }
  if (
    typeof cursor !== "object" ||
    cursor === null ||
    Array.isArray(cursor) ||
    (cursor as Partial<SerializedEventCursor>).version !== 1 ||
    typeof (cursor as Partial<SerializedEventCursor>).origin !== "string" ||
    typeof (cursor as Partial<SerializedEventCursor>).stream !== "string" ||
    typeof (cursor as Partial<SerializedEventCursor>).eventId !== "string"
  ) {
    throw new TalosCursorValidationError("invalid_cursor");
  }
  const eventId = (cursor as SerializedEventCursor).eventId;
  if (eventId.length === 0 || /[\0\r\n]/.test(eventId)) {
    throw new TalosCursorValidationError("invalid_cursor");
  }

  const identity = eventStreamIdentity(baseUrl, path);
  const metadata = cursor as SerializedEventCursor;
  if (metadata.origin !== identity.origin) {
    throw new TalosCursorValidationError("origin_mismatch");
  }
  if (metadata.stream !== identity.stream) {
    throw new TalosCursorValidationError("stream_mismatch");
  }
  return eventId;
}

/** Validate a cursor for a stream without opening a connection. */
export function validateTalosEventCursor(
  serialized: string,
  baseUrl: string,
  path: string,
): void {
  deserializeEventCursor(serialized, baseUrl, path);
}

// ── Internal state ─────────────────────────────────────────────────────────────

type StreamState = TalosStreamState;
const StreamState = {
  Idle: "idle" as StreamState,
  Connecting: "connecting" as StreamState,
  Open: "open" as StreamState,
  Reconnecting: "reconnecting" as StreamState,
  Closed: "closed" as StreamState,
};

// ── Main class ─────────────────────────────────────────────────────────────────

/**
 * Long-lived SSE client for the Talos platform event stream.
 *
 * Usage:
 * ```ts
 * const stream = new TalosEventStream("https://talos-stellar.vercel.app", {
 *   authHeader: "Bearer my-api-key",
 * });
 * stream.on("event", (evt) => console.log(evt));
 * stream.on("error", (err, attempt) => console.error(err, attempt));
 * stream.on("close", () => console.log("stream closed"));
 * stream.connect();
 * ```
 */
export class TalosEventStream {
  private readonly baseUrl: string;
  private readonly opts: Required<
    Omit<
      TalosEventStreamOptions,
      | "authHeader"
      | "seenStore"
      | "logger"
      | "signal"
      | "fetch"
      | "chaosInjector"
      | "checkpointStore"
      | "onHistoryGap"
      | "cursor"
    >
  > &
    Pick<
      TalosEventStreamOptions,
      | "authHeader"
      | "seenStore"
      | "logger"
      | "signal"
      | "fetch"
      | "chaosInjector"
      | "checkpointStore"
      | "onHistoryGap"
    >;

  private state: StreamState = StreamState.Idle;
  private lastEventId: string | undefined;
  private reconnectAttempt = 0;
  /**
   * Whether the current connection's resume detected a server-side history
   * gap. Reset to `false` at the start of every connection; set to `true` when
   * a gap is signalled (response header or `event: history.gap`). Recorded on
   * each persisted checkpoint so callers can distinguish a clean resume from a
   * gap recovery.
   */
  private lastResumeHadHistoryGap = false;

  // heartbeat watchdog
  private heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatMisses = 0;
  private reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  // internal abort for this stream instance
  private readonly controller = new AbortController();

  // event handlers
  private readonly eventHandlers = new Set<TalosEventHandler>();
  private readonly errorHandlers = new Set<TalosStreamErrorHandler>();
  private readonly closeHandlers = new Set<TalosStreamCloseHandler>();
  private readonly stateHandlers = new Set<TalosStreamStateHandler>();

  // schema version negotiation result from the most recent connection
  private _schemaVersionInfo: SchemaVersionNegotiationResult | undefined;

  constructor(baseUrl: string, opts: TalosEventStreamOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.opts = {
      path: opts.path ?? "/api/events",
      maxReconnectAttempts: opts.maxReconnectAttempts ?? 10,
      baseReconnectDelayMs: opts.baseReconnectDelayMs ?? 1000,
      maxReconnectDelayMs: opts.maxReconnectDelayMs ?? 30_000,
      jitter: opts.jitter ?? true,
      maxHeartbeatMisses: opts.maxHeartbeatMisses ?? 3,
      heartbeatIntervalMs: opts.heartbeatIntervalMs ?? 30_000,
      random: opts.random ?? Math.random,
      schemaVersion: opts.schemaVersion ?? TALOS_EVENT_SCHEMA_VERSION,
      strictSchemaVersionCheck: opts.strictSchemaVersionCheck ?? false,
      maxSupportedEventPayloadVersion:
        opts.maxSupportedEventPayloadVersion ?? MAX_SUPPORTED_EVENT_PAYLOAD_VERSION,
      maxFieldBytes: opts.maxFieldBytes ?? SSE_MAX_FIELD_BYTES,
      maxDataLines: opts.maxDataLines ?? SSE_MAX_DATA_LINES,
      authHeader: opts.authHeader,
      seenStore: opts.seenStore,
      logger: opts.logger,
      signal: opts.signal,
      fetch: opts.fetch,
      chaosInjector: opts.chaosInjector,
      ackMode: opts.ackMode ?? "auto",
      checkpointStore: opts.checkpointStore,
      onHistoryGap: opts.onHistoryGap,
    };
    if (opts.cursor !== undefined) {
      this.lastEventId = deserializeEventCursor(
        opts.cursor,
        this.baseUrl,
        this.opts.path,
      );
    }

    // Forward external abort
    if (opts.signal) {
      opts.signal.addEventListener("abort", () => this.close(), { once: true });
    }
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  /** Register a handler for stream events. Returns `this` for chaining. */
  on(event: "event", handler: TalosEventHandler): this;
  on(event: "error", handler: TalosStreamErrorHandler): this;
  on(event: "close", handler: TalosStreamCloseHandler): this;
  on(event: "state", handler: TalosStreamStateHandler): this;
  on(event: string, handler: unknown): this {
    if (event === "event") this.eventHandlers.add(handler as TalosEventHandler);
    else if (event === "error")
      this.errorHandlers.add(handler as TalosStreamErrorHandler);
    else if (event === "close")
      this.closeHandlers.add(handler as TalosStreamCloseHandler);
    else if (event === "state")
      this.stateHandlers.add(handler as TalosStreamStateHandler);
    return this;
  }

  /** Remove a previously registered handler. */
  off(event: "event", handler: TalosEventHandler): this;
  off(event: "error", handler: TalosStreamErrorHandler): this;
  off(event: "close", handler: TalosStreamCloseHandler): this;
  off(event: "state", handler: TalosStreamStateHandler): this;
  off(event: string, handler: unknown): this {
    if (event === "event")
      this.eventHandlers.delete(handler as TalosEventHandler);
    else if (event === "error")
      this.errorHandlers.delete(handler as TalosStreamErrorHandler);
    else if (event === "close")
      this.closeHandlers.delete(handler as TalosStreamCloseHandler);
    else if (event === "state")
      this.stateHandlers.delete(handler as TalosStreamStateHandler);
    return this;
  }

  /** Start the stream. Safe to call multiple times — ignored if already open/connecting. */
  connect(): void {
    if (
      this.state === StreamState.Open ||
      this.state === StreamState.Connecting ||
      this.state === StreamState.Closed
    ) {
      return;
    }
    this.reconnectAttempt = 0;
    void this.run();
  }

  /**
   * Permanently close the stream. No reconnects will be attempted after this.
   * Safe to call repeatedly; the active reader and timers are cancelled.
   */
  close(): void {
    if (this.state === StreamState.Closed) return;
    this._setState(StreamState.Closed);
    this.controller.abort();
    this._clearHeartbeatTimer();
    const reader = this.reader;
    if (reader) {
      void reader.cancel().catch(() => undefined);
    }
    this._emitClose();
  }

  /** Current connection state, primarily for testing and observability. */
  get connectionState(): TalosStreamState {
    return this.state;
  }

  /** The last event ID seen — sent as `Last-Event-ID` on reconnect. */
  get lastSeenEventId(): string | undefined {
    return this.lastEventId;
  }

  /**
   * Serialize the current event ID with this stream's API origin and path.
   * Returns `undefined` until the stream has received an event ID.
   */
  serializeCursor(): string | undefined {
    if (this.lastEventId === undefined) return undefined;
    return JSON.stringify({
      version: 1,
      ...eventStreamIdentity(this.baseUrl, this.opts.path),
      eventId: this.lastEventId,
    } satisfies SerializedEventCursor);
  }

  /**
   * Schema version negotiation result from the most recent successful
   * connection, or `undefined` when no connection has been established yet.
   *
   * Use this to inspect which schema version was agreed upon after the stream
   * first emits events. The value is updated on every reconnection so it
   * always reflects the current negotiated version.
   */
  get schemaVersionInfo(): SchemaVersionNegotiationResult | undefined {
    return this._schemaVersionInfo;
  }

  /**
   * Whether the current connection's resume detected a server-side history
   * gap (the server could not replay from the last checkpoint). Reset to
   * `false` on each new connection. Useful for observability; callers that
   * need to react should use {@link TalosEventStreamOptions.onHistoryGap}.
   */
  get hadHistoryGapOnLastResume(): boolean {
    return this.lastResumeHadHistoryGap;
  }

  /**
   * Manually acknowledge that an event has been processed, persisting a
   * checkpoint to {@link TalosEventStreamOptions.checkpointStore}.
   *
   * Only effective in `"manual"` ack mode with a configured checkpoint store.
   * In `"auto"` mode (the default) checkpoints are persisted automatically
   * after every delivered event and this call is a no-op.
   *
   * Never throws — a failing store is swallowed so processing is never wedged.
   */
  async acknowledge(eventId: string): Promise<void> {
    if (this.opts.ackMode !== "manual" || !this.opts.checkpointStore) return;
    if (typeof eventId !== "string" || eventId === "") return;
    await this._persistCheckpoint(eventId);
  }

  // ── Internal connection loop ───────────────────────────────────────────────

  private async run(): Promise<void> {
    while (
      this.state !== StreamState.Closed &&
      this.reconnectAttempt <= this.opts.maxReconnectAttempts
    ) {
      this._setState(
        this.reconnectAttempt === 0
          ? StreamState.Connecting
          : StreamState.Reconnecting,
      );
      // Only yield when a store is configured, so the store-less path opens
      // the connection synchronously exactly as before.
      if (this.reconnectAttempt === 0 && this.opts.checkpointStore !== undefined) {
        // Seed the resume cursor from the durable checkpoint so a fresh process
        // resumes from the last acknowledged event identity rather than starting
        // live. Done once, after entering Connecting synchronously (keeps
        // connect() idempotent), so mid-loop reconnects keep using the in-memory
        // cursor that the stream keeps up to date.
        await this._loadCheckpoint();
        if (this.state === StreamState.Closed) break;
      }
      this.opts.logger?.info("sse:connecting", {
        attempt: this.reconnectAttempt,
        lastEventId: this.lastEventId ?? null,
      });

      try {
        await this._openConnection();
        // Clean exit from connection — break only if closed externally
        if (this.state === StreamState.Closed) break;
        // Server closed the stream; treat as recoverable
        this._emitError(
          new Error("Server closed the SSE stream"),
          this.reconnectAttempt,
        );
      } catch (err) {
        if (this.state === StreamState.Closed) break;
        this._emitError(err, this.reconnectAttempt);
        this.opts.logger?.warn("sse:error", {
          attempt: this.reconnectAttempt,
          errorType: err instanceof Error ? err.constructor.name : typeof err,
        });
      } finally {
        this._clearHeartbeatTimer();
      }

      this.reconnectAttempt += 1;

      if (
        this.state !== StreamState.Closed &&
        this.reconnectAttempt <= this.opts.maxReconnectAttempts
      ) {
        const delay = this._reconnectDelay(this.reconnectAttempt);
        this.opts.logger?.info("sse:reconnect_scheduled", {
          attempt: this.reconnectAttempt,
          delayMs: delay,
        });
        try {
          await this._sleep(delay);
        } catch {
          if (this.state === StreamState.Closed) break;
        }
      }
    }

    if (this.state !== StreamState.Closed) {
      this.opts.logger?.warn("sse:budget_exhausted", {
        attempts: this.reconnectAttempt,
      });
      this.close();
    }
  }

  private async _openConnection(): Promise<void> {
    const url = `${this.baseUrl}${this.opts.path}`;
    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      "Cache-Control": "no-cache",
    };
    if (this.opts.authHeader) {
      headers["Authorization"] = this.opts.authHeader;
    }
    if (this.lastEventId !== undefined) {
      headers["Last-Event-ID"] = this.lastEventId;
    }
    // Advertise the requested event schema version to the server.
    headers[SCHEMA_VERSION_REQUEST_HEADER] = this.opts.schemaVersion;

    if (this.opts.chaosInjector) {
      await this.opts.chaosInjector.maybeInjectFault(FaultType.NETWORK_DELAY);
      await this.opts.chaosInjector.maybeInjectFault(FaultType.NETWORK_DROP);
      await this.opts.chaosInjector.maybeInjectFault(FaultType.API_TIMEOUT);
    }

    const fetchFn = this.opts.fetch ?? globalThis.fetch;
    const res = await fetchFn(url, {
      headers,
      signal: this.controller.signal,
    });

    if (this.state === StreamState.Closed) return;

    if (!res.ok) {
      const body = await res.text().catch(() => "(unreadable)");
      throw new TalosStreamError(res.status, body, url);
    }

    if (!res.body) {
      throw new TalosStreamError(0, "Response body is null", url);
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream")) {
      throw new TalosStreamError(
        0,
        `Unexpected content-type: ${contentType}`,
        url,
      );
    }

    // Negotiate the event schema version from the response headers.
    // This may throw SchemaVersionMismatchError when strict mode is enabled.
    this._schemaVersionInfo = negotiateSchemaVersion(
      this.opts.schemaVersion,
      res.headers,
      this.opts.strictSchemaVersionCheck,
      this.opts.logger,
    );
    this.opts.logger?.info("sse:schema_version_negotiated", {
      negotiated: this._schemaVersionInfo.negotiated,
      compatible: this._schemaVersionInfo.compatible,
    });

    // Per-connection reset: the gap flag reflects THIS connection's resume.
    this.lastResumeHadHistoryGap = false;

    // Distinguish a server-side history gap from an ordinary reconnect: when
    // resuming with a Last-Event-ID, a server that cannot replay from that
    // cursor signals it via the `x-talos-stream-gap` response header. An
    // ordinary (replayable) reconnect omits the header.
    if (this.lastEventId !== undefined) {
      const gapHeader = res.headers.get("x-talos-stream-gap");
      if (gapHeader === "true" || gapHeader === "1") {
        const reason = res.headers.get("x-talos-stream-gap-reason") ?? undefined;
        this._emitHistoryGap({
          signal: "response-header",
          requestedAfterEventId: this.lastEventId,
          reason,
        });
      }
    }

    this._setState(StreamState.Open);
    this.heartbeatMisses = 0;
    this._resetHeartbeatTimer();

    await this._readStream(res.body);
  }

  // ── SSE stream reader ──────────────────────────────────────────────────────

  private async _readStream(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    this.reader = reader;
    const decoder = new TextDecoder();
    let buffer = "";
    let firstChunk = true;

    // Current event being accumulated
    let eventId: string | undefined;
    let eventType: TalosEventType = "message";
    let dataLines: string[] = [];
    // Guard against runaway frames with too many data: lines
    let dataLineOverflow = false;

    try {
      while (true) {
        if (this.state === StreamState.Closed) {
          return;
        }

        const { done, value } = await reader.read();
        if (done) {
          // Stream ended — flush any content still in the buffer.
          // A trailing \r that was held back (potential first half of \r\n)
          // is now confirmed to be a bare \r line terminator.
          if (buffer.length > 0) {
            const normalized = buffer
              .replace(/\uFEFF/g, "")
              .replace(/\r\n/g, "\n")
              .replace(/\r/g, "\n");
            const lines = normalized.split("\n");
            if (lines[lines.length - 1] === "") lines.pop();
            for (const line of lines) {
              if (line === "") {
                if (!dataLineOverflow && dataLines.length > 0) {
                  const data = dataLines.join("\n");
                  const finalId = eventId;
                  const finalType = eventType;
                  if (finalId !== undefined) this.lastEventId = finalId;
                  this.heartbeatMisses = 0;
                  this._resetHeartbeatTimer();
                  if (finalType !== "heartbeat") {
                    const evt: TalosStreamEvent = {
                      id: finalId,
                      type: finalType,
                      data,
                      receivedAt: new Date(),
                    };
                    await this._dispatch(evt);
                  }
                }
                eventId = undefined;
                eventType = "message";
                dataLines = [];
                dataLineOverflow = false;
              } else if (!line.startsWith(":")) {
                const colonIdx = line.indexOf(":");
                const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
                const val =
                  colonIdx === -1
                    ? ""
                    : line.slice(colonIdx + 1).replace(/^ /, "");
                if (field === "id") eventId = val;
                else if (field === "event")
                  eventType = val as TalosEventType;
                else if (field === "data") {
                  if (!dataLineOverflow) dataLines.push(val);
                }
              }
            }
          }
          return;
        }

        let chunk = decoder.decode(value, { stream: true });

        // Strip UTF-8 BOM from the very first decoded chunk.
        // Per the SSE spec the BOM must be silently ignored.
        if (firstChunk) {
          if (chunk.startsWith(UTF8_BOM)) {
            chunk = chunk.slice(UTF8_BOM.length);
          }
          firstChunk = false;
        }

        buffer += chunk;

        // Split on both LF and CRLF per the SSE specification (§9.2).
        // We normalise CRLF → LF first so the subsequent \n split works
        // identically regardless of the server's line-ending convention.
        //
        // CRLF cross-chunk boundary: if the buffer ends with a bare \r we
        // cannot yet tell whether the next chunk starts with \n (making it a
        // \r\n pair) or not.  Hold the trailing \r back until the next chunk
        // arrives so we never split a \r\n pair across two iterations.
        let toProcess: string;
        if (buffer.endsWith("\r")) {
          toProcess = buffer.slice(0, buffer.length - 1);
          buffer = "\r"; // held back — will be prepended on the next iteration
        } else {
          toProcess = buffer;
          buffer = "";
        }

        if (toProcess.length === 0) continue;

        // Strip any BOM characters that appear in the processed text.
        // The SSE spec only mandates stripping at stream position 0, but a
        // BOM appearing elsewhere (e.g. from a misconfigured proxy injecting
        // one mid-stream) would corrupt field names if left in place.
        const normalized = toProcess
          .replace(/\uFEFF/g, "")
          .replace(/\r\n/g, "\n")
          .replace(/\r/g, "\n");
        const lines = normalized.split("\n");
        // Keep the last (potentially incomplete) line in the buffer,
        // and reattach any held-back \r so it reassembles correctly next time.
        buffer = (lines.pop() ?? "") + buffer;

        for (const rawLine of lines) {
          // rawLine is already CR-stripped at this point

          if (rawLine === "") {
            // Blank line — dispatch the accumulated event
            if (dataLineOverflow) {
              // Discard the frame; the overflow warning was already emitted
              this.opts.logger?.warn("sse:frame_discarded_data_overflow", {
                maxDataLines: this.opts.maxDataLines,
              });
            } else if (dataLines.length > 0) {
              const data = dataLines.join("\n");
              const finalId = eventId;
              const finalType = eventType;

              this.heartbeatMisses = 0;
              this._resetHeartbeatTimer();

              if (finalType === "history.gap") {
                // Server-side history gap signalled mid-stream — distinguish it
                // from an ordinary reconnect. Control events never advance
                // the resume cursor and are never dispatched to user handlers.
                this._handleHistoryGapEvent(data);
              } else {
                // Advance Last-Event-ID (preserves prior behavior, including
                // heartbeat events that carry an id).
                if (finalId !== undefined) {
                  this.lastEventId = finalId;
                }

                if (finalType !== "heartbeat") {
                  const evt: TalosStreamEvent = {
                    id: finalId,
                    type: finalType,
                    data,
                    receivedAt: new Date(),
                  };
                  await this._dispatch(evt);
                }
              }
            }
            // Reset accumulator
            eventId = undefined;
            eventType = "message";
            dataLines = [];
            dataLineOverflow = false;
            continue;
          }

          if (rawLine.startsWith(":")) {
            // SSE comment — counts as a heartbeat tick
            this.heartbeatMisses = 0;
            this._resetHeartbeatTimer();
            continue;
          }

          const colonIdx = rawLine.indexOf(":");
          const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
          let fieldValue =
            colonIdx === -1
              ? ""
              : rawLine.slice(colonIdx + 1).replace(/^ /, "");

          // Truncate oversized field values to prevent memory exhaustion.
          if (fieldValue.length > this.opts.maxFieldBytes) {
            this.opts.logger?.warn("sse:field_value_truncated", {
              field,
              originalLength: fieldValue.length,
              maxFieldBytes: this.opts.maxFieldBytes,
            });
            fieldValue = fieldValue.slice(0, this.opts.maxFieldBytes);
          }

          switch (field) {
            case "id":
              eventId = fieldValue;
              break;
            case "event":
              eventType = fieldValue as TalosEventType;
              break;
            case "data":
              if (!dataLineOverflow) {
                if (dataLines.length >= this.opts.maxDataLines) {
                  // Mark overflow; the frame will be discarded at dispatch time
                  dataLineOverflow = true;
                  this.opts.logger?.warn("sse:data_line_limit_reached", {
                    maxDataLines: this.opts.maxDataLines,
                  });
                } else {
                  dataLines.push(fieldValue);
                }
              }
              break;
            case "retry": {
              if (/^[0-9]+$/.test(fieldValue)) {
                // SSE retry values are ASCII digits; keep server hints within
                // the configured reconnect-delay ceiling.
                this.opts.baseReconnectDelayMs = Math.min(
                  Number(fieldValue),
                  this.opts.maxReconnectDelayMs,
                );
              }
              break;
            }
            default:
              // Unknown field — ignore per spec
              break;
          }
        }
      }
    } finally {
      if (this.reader === reader) {
        this.reader = undefined;
      }
      reader.releaseLock();
    }
  }

  // ── Event dispatch with dedup ──────────────────────────────────────────────

  private async _dispatch(evt: TalosStreamEvent): Promise<void> {
    try {
      const payload = JSON.parse(evt.data);
      validateEventPayloadVersion(
        payload,
        this.opts.maxSupportedEventPayloadVersion,
      );
    } catch (err) {
      if (err instanceof UnsupportedEventPayloadVersionError) {
        throw err;
      }
    }

    // Duplicate suppression
    if (evt.id !== undefined && this.opts.seenStore) {
      const seen = await this.opts.seenStore.has(evt.id);
      if (seen) {
        this.opts.logger?.info("sse:duplicate_suppressed", {
          eventId: evt.id,
          eventType: evt.type,
        });
        return;
      }
      await this.opts.seenStore.add(evt.id);
    }

    for (const handler of this.eventHandlers) {
      try {
        await handler(evt);
      } catch (err) {
        this.opts.logger?.error("sse:handler_error", {
          eventType: evt.type,
          errorType: err instanceof Error ? err.constructor.name : typeof err,
        });
      }
    }

    // Auto-ack: persist a checkpoint for the last delivered event identity so
    // a restart resumes from here. Manual mode leaves persistence to
    // acknowledge(). Only events with an id can anchor a checkpoint.
    if (
      this.opts.ackMode === "auto" &&
      this.opts.checkpointStore !== undefined &&
      evt.id !== undefined
    ) {
      await this._persistCheckpoint(evt.id);
    }
  }

  // ── Checkpoint persistence ─────────────────────────────────────────────────

  /** Seed {@link lastEventId} from the durable checkpoint once, before run(). */
  private async _loadCheckpoint(): Promise<void> {
    if (this.opts.checkpointStore === undefined) return;
    // An in-memory cursor already set this session wins over the stored one.
    if (this.lastEventId !== undefined) return;
    try {
      const cp = await this.opts.checkpointStore.load();
      if (cp && typeof cp.eventId === "string" && cp.eventId !== "") {
        this.lastEventId = cp.eventId;
      }
    } catch {
      // A misbehaving store must not wedge the stream; treat as no checkpoint.
    }
  }

  /** Persist a checkpoint for the given event id. Never throws. */
  private async _persistCheckpoint(eventId: string): Promise<void> {
    if (this.opts.checkpointStore === undefined) return;
    try {
      await this.opts.checkpointStore.save({
        eventId,
        recordedAt: new Date().toISOString(),
        hadHistoryGap: this.lastResumeHadHistoryGap,
      });
    } catch {
      // Swallow; a failing store must not break the stream.
    }
  }

  // ── History-gap detection ──────────────────────────────────────────────────

  /**
   * Surface a server-side history gap. Sets the per-connection gap flag (so
   * subsequent checkpoints record it) and notifies the caller's handler.
   */
  private _emitHistoryGap(info: Omit<HistoryGapInfo, "detectedAt">): void {
    this.lastResumeHadHistoryGap = true;
    const full: HistoryGapInfo = { ...info, detectedAt: new Date().toISOString() };
    this.opts.logger?.warn("sse:history_gap", {
      signal: full.signal,
      requestedAfterEventId: full.requestedAfterEventId ?? null,
      reason: full.reason ?? null,
    });
    if (this.opts.onHistoryGap) {
      try {
        this.opts.onHistoryGap(full);
      } catch {
        // An observer must not break the stream.
      }
    }
  }

  /** Parse an `event: history.gap` payload and surface the gap. */
  private _handleHistoryGapEvent(data: string): void {
    let reason: string | undefined;
    let firstAvailableEventId: string | undefined;
    if (data.length > 0) {
      try {
        const parsed: unknown = JSON.parse(data);
        if (parsed != null && typeof parsed === "object") {
          const obj = parsed as Record<string, unknown>;
          if (typeof obj.reason === "string") reason = obj.reason;
          const fa =
            obj.firstAvailableEventId ?? obj.first_available_event_id;
          if (typeof fa === "string") firstAvailableEventId = fa;
        }
      } catch {
        // Non-JSON data — still a gap signal, just without metadata.
      }
    }
    this._emitHistoryGap({
      signal: "event",
      requestedAfterEventId: this.lastEventId,
      reason,
      firstAvailableEventId,
    });
  }

  // ── Heartbeat watchdog ─────────────────────────────────────────────────────

  private _resetHeartbeatTimer(): void {
    if (this.opts.heartbeatIntervalMs <= 0) return;
    this._clearHeartbeatTimer();
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatMisses += 1;
      this.opts.logger?.warn("sse:heartbeat_miss", {
        misses: this.heartbeatMisses,
        max: this.opts.maxHeartbeatMisses,
      });
      if (this.heartbeatMisses >= this.opts.maxHeartbeatMisses) {
        this.opts.logger?.warn("sse:stall_detected", {
          misses: this.heartbeatMisses,
        });
        // Abort the current fetch so _openConnection throws and run() reconnects
        this.controller.abort();
        // Re-arm the internal abort controller is not possible; we use a fresh approach:
        // emit an error and let the reconnect loop handle it.
        this._emitError(
          new Error("Heartbeat stall detected"),
          this.reconnectAttempt,
        );
      }
    }, this.opts.heartbeatIntervalMs);
  }

  private _clearHeartbeatTimer(): void {
    if (this.heartbeatTimer !== undefined) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  // ── Reconnect backoff ──────────────────────────────────────────────────────

  private _reconnectDelay(attempt: number): number {
    const base = this.opts.baseReconnectDelayMs;
    const cap = this.opts.maxReconnectDelayMs;
    const exponential = Math.min(base * Math.pow(2, attempt - 1), cap);
    if (!this.opts.jitter) return exponential;
    return Math.floor(this.opts.random() * exponential);
  }

  private _sleep(ms: number): Promise<void> {
    if (this.controller.signal.aborted) {
      return Promise.reject(new Error("Stream closed during sleep"));
    }
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (timer !== undefined) clearTimeout(timer);
        this.controller.signal.removeEventListener("abort", onAbort);
        reject(new Error("Stream closed during sleep"));
      };
      timer = setTimeout(() => {
        this.controller.signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      this.controller.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  private _setState(s: StreamState): void {
    if (this.state === s) return;
    this.state = s;
    for (const handler of this.stateHandlers) {
      try {
        handler(s);
      } catch (error) {
        this.opts.logger?.error("sse:state_handler_error", {
          state: s,
          errorType: error instanceof Error ? error.constructor.name : typeof error,
        });
      }
    }
  }

  private _emitError(err: unknown, attempt: number): void {
    for (const h of this.errorHandlers) {
      try {
        h(err, attempt);
      } catch {
        // suppress handler errors
      }
    }
  }

  private _emitClose(): void {
    for (const h of this.closeHandlers) {
      try {
        h();
      } catch {
        // suppress handler errors
      }
    }
  }
}

// ── Error type ─────────────────────────────────────────────────────────────────

/** Thrown when the SSE connection receives a non-2xx HTTP response. */
export class TalosStreamError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
    public readonly url: string,
  ) {
    super(`TalosStreamError ${status} at ${url}: ${body}`);
    this.name = "TalosStreamError";
  }
}
