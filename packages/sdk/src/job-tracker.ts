/**
 * Job tracking combining SSE progress streaming with exponential backoff polling fallback.
 *
 * Designed to provide buyers a single, resilient API to follow a purchased
 * commerce job to completion:
 *
 * 1. Opens an SSE stream to `/api/jobs/:id/progress` via {@link TalosEventStream}.
 * 2. If SSE disconnects or encounters transport errors (e.g. network drops, timeouts),
 *    automatically falls back to backoff polling via `getJobResult`.
 * 3. Bidirectionally deduplicates progress updates across SSE and polling using {@link SeenStore}.
 * 4. Keeps only the highest accepted progress revision: replayed updates from a
 *    reconnect, or updates that arrive out of order, are dropped so emitted
 *    revisions are strictly increasing and user callbacks never repeat an update.
 * 5. Yields ordered, deduplicated progress events and ends with the final result.
 * 6. Cleans up all streams and active timers on abort, completion, or error.
 *
 * @module job-tracker
 */

import type { TalosClient } from "./client.js";
import {
  TalosEventStream,
  TalosCursorValidationError,
  validateTalosEventCursor,
  type TalosStreamEvent,
  type SeenStore,
  InMemorySeenStore,
} from "./events.js";
import {
  TalosAPIError,
  TalosTimeoutError,
} from "./errors.js";
import type { CommerceJob } from "./types.js";
import type { ChaosInjector } from "./chaos.js";
import type { Logger } from "./webhooks.js";

// ── Types ─────────────────────────────────────────────────────────────────────

/**
 * Mid-flight progress payload reported for a job.
 */
export interface JobProgressDetails {
  /** Completion percentage (0-100). */
  percent: number | null;
  /** Current execution stage label. */
  stage: string | null;
  /** Human-readable progress message. */
  message: string | null;
  /** ISO timestamp when the progress was reported. */
  updatedAt?: string;
  /** Agent or worker ID that reported the progress. */
  reportedBy?: string;
  /**
   * Monotonic revision supplied by the server, when available. The tracker
   * prefers this over `updatedAt` when deciding whether an update is stale.
   */
  revision?: number;
}

/**
 * Event type discriminants emitted by the job tracker iterator.
 */
export type TrackJobEventType = "snapshot" | "progress" | "poll" | "result";

/**
 * A typed progress or completion event yielded by the `trackJob` iterator.
 */
export interface TrackJobEvent {
  /** Discriminant for the event kind. */
  type: TrackJobEventType;
  /** The ID of the job being tracked. */
  jobId: string;
  /** Current job status ("pending", "completed", "failed", "cancelled", etc.). */
  status: string;
  /** Progress details if available. */
  progress: JobProgressDetails | null;
  /** Convenience access for `progress?.percent ?? null`. */
  percent: number | null;
  /** Convenience access for `progress?.stage ?? null`. */
  stage: string | null;
  /** Convenience access for `progress?.message ?? null`. */
  message: string | null;
  /**
   * Monotonic progress revision for this update, or `null` when the payload
   * carries no revision information. Emitted revisions never decrease.
   */
  revision: number | null;
  /** Result payload if completed. */
  result?: unknown;
  /** Delivery source: "stream" (SSE) or "poll" (HTTP polling fallback). */
  source: "stream" | "poll";
  /** Wall-clock time when this event was received. */
  receivedAt: Date;
  /** Full underlying payload from the server. */
  raw?: unknown;
}

/**
 * Terminal statuses recognized for a job.
 */
export type JobTerminalStatus = "completed" | "failed" | "cancelled";

/**
 * Structured terminal outcome for a finished job.
 */
export interface JobTerminalOutcome {
  jobId: string;
  status: JobTerminalStatus;
  result?: unknown;
  job: CommerceJob;
}

// ── Errors ────────────────────────────────────────────────────────────────────

/**
 * Thrown when a tracked job reaches a terminal failure state ("failed" or "cancelled").
 */
export class JobTerminalError extends TalosAPIError {
  public readonly jobId: string;
  public readonly terminalStatus: string;
  public readonly job?: unknown;

  constructor(
    jobId: string,
    status: string,
    job?: unknown,
    options?: { message?: string },
  ) {
    const msg = options?.message ?? `Job ${jobId} ended with status: ${status}`;
    super(0, msg, `/api/jobs/${encodeURIComponent(jobId)}/result`, {
      message: msg,
      code: "api_error",
      cause: job,
    });
    this.name = "JobTerminalError";
    this.jobId = jobId;
    this.terminalStatus = status;
    this.job = job;
  }
}

/**
 * Thrown when a tracked job ends with status "failed".
 */
export class JobFailedError extends JobTerminalError {
  constructor(jobId: string, job?: unknown) {
    super(jobId, "failed", job);
    this.name = "JobFailedError";
  }
}

/**
 * Thrown when a tracked job ends with status "cancelled".
 */
export class JobCancelledError extends JobTerminalError {
  constructor(jobId: string, job?: unknown) {
    super(jobId, "cancelled", job);
    this.name = "JobCancelledError";
  }
}

/**
 * Thrown when job tracking is aborted by an AbortSignal.
 */
export class JobTrackAbortedError extends TalosTimeoutError {
  public readonly jobId: string;
  constructor(jobId: string, message = `Tracking for job ${jobId} was aborted`) {
    super(0, message, `/api/jobs/${encodeURIComponent(jobId)}/progress`, { message });
    this.name = "JobTrackAbortedError";
    this.jobId = jobId;
  }
}

/**
 * Thrown when job tracking exceeds its timeout deadline.
 */
export class JobTrackTimeoutError extends TalosTimeoutError {
  public readonly jobId: string;
  constructor(jobId: string, timeoutMs: number) {
    const message = `Tracking for job ${jobId} timed out after ${timeoutMs}ms`;
    super(0, message, `/api/jobs/${encodeURIComponent(jobId)}/progress`, { message });
    this.name = "JobTrackTimeoutError";
    this.jobId = jobId;
  }
}

// ── Options ───────────────────────────────────────────────────────────────────

export interface TrackJobOptions {
  /**
   * External cancellation signal. When aborted, streaming and polling stop,
   * timers are cleared, and the iterator ends or rejects with TalosTimeoutError.
   */
  signal?: AbortSignal;

  /**
   * Overall wall-clock timeout in milliseconds for tracking.
   * Surfaces as {@link JobTrackTimeoutError} when exceeded.
   */
  timeoutMs?: number;

  /**
   * Initial polling backoff interval in milliseconds.
   * Default: 500ms.
   */
  intervalMs?: number;

  /**
   * Maximum polling backoff interval in milliseconds.
   * Default: 10_000ms.
   */
  maxIntervalMs?: number;

  /**
   * Backoff multiplier for consecutive polls. Default: 2.
   */
  backoffMultiplier?: number;

  /**
   * Optional custom SeenStore for cross-reconnect duplicate suppression.
   * Default: InMemorySeenStore.
   */
  seenStore?: SeenStore;

  /**
   * Optional chaos injector for testing stream disconnects and transport faults.
   */
  chaosInjector?: ChaosInjector;

  /**
   * Optional fetch implementation override.
   */
  fetch?: typeof globalThis.fetch;

  /**
   * SSE path override (relative to client's baseUrl).
   * Default: `/api/jobs/${jobId}/progress`
   */
  path?: string;

  /**
   * Privacy-safe logger.
   */
  logger?: Logger;

  /**
   * Whether to throw when the job ends in "failed" or "cancelled".
   * When true (default), throws JobFailedError or JobCancelledError.
   * When false, yields the terminal result and completes.
   * Default: true.
   */
  throwOnTerminalError?: boolean;

  /**
   * Maximum SSE reconnect attempts before permanently switching to polling.
   * Default: 5.
   */
  maxStreamReconnectAttempts?: number;

  /**
   * Milliseconds without a new progress update before the tracker reports `stale`.
   * Set to `0` to disable stale-state notifications. Default: 30_000ms.
   */
  staleAfterMs?: number;

  /** Called for each observable job-tracker lifecycle transition. */
  onStateChange?: (transition: JobTrackerStateChange) => void;

  /**
   * Whether to prefer SSE first before falling back to polling.
   * Default: true. Set to false to disable SSE and use polling only.
   */
  preferSse?: boolean;

  /** Base URL override (used when trackJob is called standalone without a client). */
  baseUrl?: string;

  /**
   * Serialized cursor returned by {@link JobTracker.serializeCursor}. It must
   * have been issued for this API origin and this job's progress stream.
   */
  cursor?: string;

  /** Auth header override (e.g. `"Bearer <token>"`). */
  authHeader?: string;

  /**
   * Maximum number of queued iterator events retained while consumption is
   * paused or not keeping up. Default: 1000.
   */
  queueMaxSize?: number;

  /**
   * Behavior when queueMaxSize is reached. Default: "drop-oldest".
   * "drop-newest" rejects the incoming event; "error" aborts tracking.
   */
  queueOverflow?: "drop-oldest" | "drop-newest" | "error";
}

/** Observable lifecycle states emitted by a {@link JobTracker}. */
export type JobTrackerState =
  | "connecting"
  | "streaming"
  | "polling"
  | "stale"
  | "terminal";

/** Details for an observable job-tracker lifecycle transition. */
export interface JobTrackerStateChange {
  jobId: string;
  state: JobTrackerState;
  previousState?: JobTrackerState;
  changedAt: Date;
  source?: "stream" | "poll";
  status?: string;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const COMMERCE_JOB_FIELDS = [
  "id",
  "talosId",
  "requesterTalosId",
  "serviceName",
  "amount",
  "createdAt",
  "updatedAt",
] as const;

/** True when a terminal payload is a full job record, not a partial event. */
function isCompleteJob(job: unknown): job is CommerceJob {
  if (job === null || typeof job !== "object") return false;
  const record = job as Record<string, unknown>;
  return COMMERCE_JOB_FIELDS.every((field) => typeof record[field] === "string");
}

/** Internal queue entry for async iterator buffering. */
type QueueEntry<T, R> =
  | { kind: "value"; value: T }
  | { kind: "return"; value: R }
  | { kind: "error"; error: unknown };

/** A resolved progress revision and where it came from. */
interface ProgressRevision {
  value: number;
  source: "explicit" | "updatedAt";
}

/**
 * Resolve the monotonic revision for a progress update.
 *
 * An explicit numeric `revision` (on the progress object or the payload root)
 * wins; otherwise the server-issued `progress.updatedAt` timestamp doubles as
 * the revision so replayed snapshots after a reconnect are recognised without
 * requiring a server change. Returns `null` when the update carries neither.
 *
 * `source` is tracked so the two scales are never compared against each other.
 */
function resolveProgressRevision(
  payload: unknown,
  progress: unknown,
): ProgressRevision | null {
  const p = progress as { revision?: unknown; updatedAt?: unknown } | null;
  const root = payload as { revision?: unknown } | null;

  const explicit = p?.revision ?? root?.revision;
  if (typeof explicit === "number" && Number.isFinite(explicit)) {
    return { value: explicit, source: "explicit" };
  }

  if (typeof p?.updatedAt === "string") {
    const parsed = Date.parse(p.updatedAt);
    if (!Number.isNaN(parsed)) return { value: parsed, source: "updatedAt" };
  }

  return null;
}

/**
 * Deterministic fingerprint for a progress update to ensure de-duplication
 * between SSE and polling.
 */
function computeEventFingerprint(
  jobId: string,
  event: {
    id?: string;
    status: string;
    percent?: number | null;
    stage?: string | null;
    message?: string | null;
    updatedAt?: string;
    hasResult?: boolean;
  },
): string {
  if (event.id) {
    return `${jobId}:id:${event.id}`;
  }
  const s = event.status ?? "";
  const p = event.percent != null ? String(event.percent) : "";
  const st = event.stage ?? "";
  const m = event.message ?? "";
  const u = event.updatedAt ?? "";
  const r = event.hasResult ? "1" : "0";
  return `${jobId}:fp:${s}|${p}|${st}|${m}|${u}|${r}`;
}

// ── JobTracker Class ──────────────────────────────────────────────────────────

/**
 * Async iterator following a purchased job to completion.
 *
 * Implements `AsyncIterableIterator<TrackJobEvent, CommerceJob>`:
 * - In `for await (const event of tracker)`: yields ordered, deduplicated progress events
 *   and concludes with the final result event.
 * - On `const { value, done } = await tracker.next()`: when `done: true`, `value` is the final `CommerceJob`.
 * - Property `tracker.result`: a Promise resolving to the final `CommerceJob`.
 * Terminal states stop the event stream and polling timers before final result lookup.
 */
export class JobTracker implements AsyncIterableIterator<TrackJobEvent, CommerceJob> {
  public readonly jobId: string;
  public readonly result: Promise<CommerceJob>;

  private resolveResult!: (job: CommerceJob) => void;
  private rejectResult!: (err: unknown) => void;

  private readonly client: TalosClient;
  private readonly options: TrackJobOptions;
  private readonly seenStore: SeenStore;
  private readonly baseUrl: string;
  private readonly authHeader: string | undefined;
  private readonly logger: Logger | undefined;
  private readonly fetchFn: typeof globalThis.fetch;

  private readonly abortController = new AbortController();
  private readonly activeTimers = new Set<ReturnType<typeof setTimeout>>();

  // Iterator queue
  private readonly queue: QueueEntry<TrackJobEvent, CommerceJob>[] = [];
  private readonly queueMaxSize: number;
  private readonly queueOverflow: "drop-oldest" | "drop-newest" | "error";
  private readonly pauseResolvers: Array<() => void> = [];
  private paused = false;
  private droppedEvents = 0;
  private readonly waitingResolvers: Array<
    (entry: QueueEntry<TrackJobEvent, CommerceJob>) => void
  > = [];

  // Lifecycle flags
  private isTerminal = false;
  private isClosed = false;
  private isCleanedUp = false;
  private finalReadInFlight = false;
  private isPolling = false;
  private isFallbackEngaged = false;
  private trackerState: JobTrackerState = "connecting";
  private hasReportedState = false;

  private stream?: TalosEventStream;
  private deadlineTimer?: ReturnType<typeof setTimeout>;
  private staleTimer?: ReturnType<typeof setTimeout>;
  private lastSeenResult?: unknown;
  private lastSeenJob?: unknown;
  /** Highest progress revision accepted so far; lower/equal revisions are stale. */
  private highestRevision: ProgressRevision | null = null;

  constructor(client: TalosClient, jobId: string, options: TrackJobOptions = {}) {
    if (
      options.staleAfterMs !== undefined &&
      (!Number.isFinite(options.staleAfterMs) || options.staleAfterMs < 0)
    ) {
      throw new RangeError("staleAfterMs must be a non-negative finite number");
    }

    this.client = client;
    this.jobId = jobId;
    this.options = options;
    this.logger = options.logger;

    // Resolve connection config from client or options
    const clientAny = client as any;
    this.baseUrl = (options.baseUrl ?? clientAny.getBaseUrl?.() ?? clientAny.baseUrl ?? "https://talos-stellar.vercel.app").replace(/\/$/, "");
    if (options.cursor !== undefined) {
      validateTalosEventCursor(
        options.cursor,
        this.baseUrl,
        options.path ?? `/api/jobs/${encodeURIComponent(this.jobId)}/progress`,
      );
    }
    this.authHeader = options.authHeader ?? clientAny.getAuthHeader?.() ?? clientAny.headers?.["Authorization"];
    this.fetchFn = options.fetch ?? clientAny.getFetch?.() ?? clientAny.fetchOverride ?? globalThis.fetch;

    this.seenStore = options.seenStore ?? new InMemorySeenStore();
    this.queueMaxSize = options.queueMaxSize ?? 1_000;
    this.queueOverflow = options.queueOverflow ?? "drop-oldest";
    if (!Number.isInteger(this.queueMaxSize) || this.queueMaxSize < 1) {
      throw new RangeError("queueMaxSize must be a positive integer");
    }

    // Setup result promise
    this.result = new Promise<CommerceJob>((resolve, reject) => {
      this.resolveResult = resolve;
      this.rejectResult = reject;
    });
    // Suppress unhandled rejection on this.result if caller only consumes for-await
    this.result.catch(() => {});

    // Check pre-existing abort
    if (options.signal?.aborted) {
      const err = new JobTrackAbortedError(this.jobId, "trackJob aborted before starting");
      this.handleAbort(err);
      return;
    }

    // Attach external signal listener
    if (options.signal) {
      options.signal.addEventListener(
        "abort",
        () => this.handleAbort(new JobTrackAbortedError(this.jobId, "trackJob aborted")),
        { once: true },
      );
    }

    // Wall-clock deadline timer
    if (options.timeoutMs != null && options.timeoutMs > 0) {
      const ms = options.timeoutMs;
      this.deadlineTimer = setTimeout(() => {
        this.handleAbort(new JobTrackTimeoutError(this.jobId, ms));
      }, ms);
      this.activeTimers.add(this.deadlineTimer);
    }

    // Start tracking
    this.start();
  }

  /**
   * Whether fallback polling has engaged due to stream error or disconnect.
   */
  get fallbackEngaged(): boolean {
    return this.isFallbackEngaged;
  }

  /** Current observable tracking state. */
  get state(): JobTrackerState {
    return this.trackerState;
  }

  /**
   * Highest progress revision accepted so far, or `null` if no update carried
   * revision information. Useful for observability and assertions.
   */
  get highestAcceptedRevision(): number | null {
    return this.highestRevision?.value ?? null;
  }

  /**
   * Decide whether a non-terminal progress update should be delivered.
   *
   * Drops (a) revisions at or below the highest accepted revision, which covers
   * updates replayed after a reconnect and updates delivered out of order, and
   * (b) updates already present in the {@link SeenStore}.
   */
  private async acceptProgressUpdate(
    payload: unknown,
    progress: unknown,
    dedupKey: string,
  ): Promise<{ accepted: boolean; revision: ProgressRevision | null }> {
    const revision = resolveProgressRevision(payload, progress);

    if (
      revision !== null &&
      this.highestRevision !== null &&
      revision.source === this.highestRevision.source &&
      revision.value <= this.highestRevision.value
    ) {
      this.logger?.info("track_job:stale_revision_ignored", {
        jobId: this.jobId,
        revision: revision.value,
        revisionSource: revision.source,
        highestAcceptedRevision: this.highestRevision.value,
      });
      return { accepted: false, revision };
    }

    const revisionKey =
      revision !== null
        ? `${this.jobId}:rev:${revision.source}:${revision.value}`
        : null;

    if (revisionKey && (await this.seenStore.has(revisionKey))) {
      return { accepted: false, revision };
    }
    if (await this.seenStore.has(dedupKey)) {
      return { accepted: false, revision };
    }

    await this.seenStore.add(dedupKey);
    if (revisionKey) {
      await this.seenStore.add(revisionKey);
      this.highestRevision = revision;
    }

    return { accepted: true, revision };
  }

  // ── AsyncIterator Protocol ──────────────────────────────────────────────────

  [Symbol.asyncIterator](): this {
    return this;
  }

  async next(): Promise<IteratorResult<TrackJobEvent, CommerceJob>> {
    const entry = await this.dequeue();
    if (entry.kind === "value") {
      return { done: false, value: entry.value };
    }
    if (entry.kind === "return") {
      return { done: true, value: entry.value };
    }
    throw entry.error;
  }

  async return(value?: CommerceJob | PromiseLike<CommerceJob>): Promise<IteratorResult<TrackJobEvent, CommerceJob>> {
    this.isClosed = true;
    this.cleanup();
    const resolved = await Promise.resolve(value as CommerceJob);
    return { done: true, value: resolved };
  }

  async throw(e?: unknown): Promise<IteratorResult<TrackJobEvent, CommerceJob>> {
    this.isClosed = true;
    this.cleanup();
    throw e;
  }

  /** Manually abort tracking. Cleans up streams, polling, and timers; safe to repeat. */
  abort(reason?: unknown): void {
    const err = reason instanceof Error ? reason : new JobTrackAbortedError(this.jobId);
    this.handleAbort(err);
  }

  /** Pause consumption without allowing the iterator queue to grow unbounded. */
  pause(): void {
    this.paused = true;
  }

  /** Resume consumption of queued events. */
  resume(): void {
    this.paused = false;
    for (const resolve of this.pauseResolvers.splice(0)) resolve();
  }

  get isPaused(): boolean {
    return this.paused;
  }

  get queuedEventCount(): number {
    return this.queue.filter((entry) => entry.kind === "value").length;
  }

  get droppedEventCount(): number {
    return this.droppedEvents;
  }

  // ── Queue Management ────────────────────────────────────────────────────────

  private enqueue(entry: QueueEntry<TrackJobEvent, CommerceJob>): void {
    if (this.isClosed && entry.kind !== "error") {
      return;
    }
    if (entry.kind === "value") {
      if (this.queue.filter((queued) => queued.kind === "value").length >= this.queueMaxSize) {
        if (this.queueOverflow === "drop-newest") {
          this.droppedEvents += 1;
          return;
        }
        if (this.queueOverflow === "error") {
          this.droppedEvents += 1;
          this.handleAbort(
            new JobTrackAbortedError(
              this.jobId,
              `event queue exceeded ${this.queueMaxSize} entries`,
            ),
          );
          return;
        }
        const oldest = this.queue.findIndex((queued) => queued.kind === "value");
        if (oldest >= 0) {
          this.queue.splice(oldest, 1);
          this.droppedEvents += 1;
        }
      }
    }
    const resolver = this.waitingResolvers.shift();
    if (resolver) {
      resolver(entry);
    } else {
      this.queue.push(entry);
    }
  }

  private dequeue(): Promise<QueueEntry<TrackJobEvent, CommerceJob>> {
    if (this.paused) {
      return new Promise((resolve) => {
        this.pauseResolvers.push(() => {
          void this.dequeue().then(resolve);
        });
      });
    }
    const entry = this.queue.shift();
    if (entry) {
      return Promise.resolve(entry);
    }
    return new Promise((resolve) => {
      this.waitingResolvers.push(resolve);
    });
  }

  // ── Connection & Streaming ──────────────────────────────────────────────────

  private start(): void {
    if (this.isClosed || this.isTerminal) return;

    if (this.options.preferSse === false) {
      this.startFallbackPolling();
      return;
    }

    this.setState("connecting");
    const clientAny = this.client as any;
    const chaos = this.options.chaosInjector ?? clientAny.getChaosInjector?.() ?? clientAny.chaosInjector;

    try {
      this.stream = new TalosEventStream(this.baseUrl, {
        path: this.options.path ?? `/api/jobs/${encodeURIComponent(this.jobId)}/progress`,
        authHeader: this.authHeader,
        signal: this.abortController.signal,
        chaosInjector: chaos,
        fetch: this.fetchFn,
        logger: this.logger,
        maxReconnectAttempts: this.options.maxStreamReconnectAttempts ?? 5,
        seenStore: this.seenStore,
        cursor: this.options.cursor,
      });

      // Return the promise so the stream dispatches events sequentially; the
      // revision gate relies on updates being processed in arrival order.
      this.stream.on("event", (evt) => {
        const handled = this.handleStreamEvent(evt).catch((error: unknown) => {
          this.handleTrackingError(error);
        });
        // Progress updates are awaited so the revision gate sees them in arrival
        // order (#1531); a terminal event must not hold the stream reader open
        // during the final job read (#1516). isTerminal is set synchronously.
        return this.isTerminal ? undefined : handled;
      });

      this.stream.on("state", (state) => {
        if (this.isTerminal || this.isClosed) return;
        if (state === "open") {
          this.setState("streaming");
        } else if (
          (state === "connecting" || state === "reconnecting") &&
          !this.isPolling
        ) {
          this.setState("connecting");
        }
      });

      this.stream.on("error", (err, attempt) => {
        this.logger?.warn("track_job:stream_error", {
          jobId: this.jobId,
          attempt,
          error: err instanceof Error ? err.message : String(err),
        });
        // Acceptance criteria: Fallback engages on stream errors
        this.isFallbackEngaged = true;
        this.startFallbackPolling();
      });

      this.stream.on("close", () => {
        if (!this.isTerminal && !this.isClosed) {
          this.logger?.info("track_job:stream_closed_falling_back", { jobId: this.jobId });
          this.isFallbackEngaged = true;
          this.startFallbackPolling();
        }
      });

      this.stream.connect();
    } catch (err) {
      if (err instanceof TalosCursorValidationError) throw err;
      this.logger?.warn("track_job:stream_connect_failed", {
        jobId: this.jobId,
        error: err instanceof Error ? err.message : String(err),
      });
      this.isFallbackEngaged = true;
      this.startFallbackPolling();
    }
  }

  private async handleStreamEvent(evt: TalosStreamEvent): Promise<void> {
    if (this.isTerminal || this.isClosed) return;
    if (evt.type === "ping" || evt.type === "heartbeat") return;

    let payload: any;
    try {
      payload = JSON.parse(evt.data);
    } catch {
      payload = { message: evt.data };
    }

    if (evt.type === "done") {
      const status = payload?.status ?? "completed";
      if (status === "completed") {
        await this.completeJob({
          status: "completed",
          result: payload?.result !== undefined ? payload.result : this.lastSeenResult,
          job: payload,
          source: "stream",
        });
      } else {
        await this.failJob(status, payload);
      }
      return;
    }

    const status = payload?.status ?? "pending";
    const progressDetails = payload?.progress ?? null;
    const percent = typeof progressDetails?.percent === "number" ? progressDetails.percent : null;
    const stage = typeof progressDetails?.stage === "string" ? progressDetails.stage : null;
    const message = typeof progressDetails?.message === "string" ? progressDetails.message : null;
    const result = payload?.result;

    if (result !== undefined && result !== null) {
      this.lastSeenResult = result;
    }
    this.lastSeenJob = payload;

    if (status === "completed") {
      await this.completeJob({
        status: "completed",
        result: result ?? payload?.result,
        job: payload,
        source: "stream",
        percent: percent ?? 100,
        stage: stage ?? "completed",
        message,
        revision: resolveProgressRevision(payload, progressDetails),
      });
      return;
    }

    if (status === "failed" || status === "cancelled") {
      await this.failJob(status, payload);
      return;
    }

    const dedupKey = computeEventFingerprint(this.jobId, {
      id: evt.id,
      status,
      percent,
      stage,
      message,
      updatedAt: progressDetails?.updatedAt ?? payload?.updatedAt,
      hasResult: result !== undefined && result !== null,
    });

    const { accepted, revision } = await this.acceptProgressUpdate(
      payload,
      progressDetails,
      dedupKey,
    );
    if (!accepted) return;
    if (evt.id) {
      await this.seenStore.add(`${this.jobId}:id:${evt.id}`);
    }

    const event: TrackJobEvent = {
      type: evt.type === "snapshot" ? "snapshot" : "progress",
      jobId: this.jobId,
      status,
      progress: progressDetails ? {
        percent,
        stage,
        message,
        updatedAt: progressDetails.updatedAt,
        reportedBy: progressDetails.reportedBy,
        revision: progressDetails.revision,
      } : null,
      percent,
      stage,
      message,
      revision: revision?.value ?? null,
      source: "stream",
      receivedAt: evt.receivedAt ?? new Date(),
      raw: payload,
    };

    this.enqueue({ kind: "value", value: event });
    this.markFresh("streaming", "stream");
  }

  // ── Polling Fallback ────────────────────────────────────────────────────────

  private startFallbackPolling(): void {
    if (this.isPolling || this.isTerminal || this.isClosed) {
      return;
    }
    this.isPolling = true;
    this.setState("polling");
    this.stream?.close();
    void this.runPollingLoop();
  }

  private async runPollingLoop(): Promise<void> {
    let interval = Math.max(50, this.options.intervalMs ?? 500);
    const maxInterval = this.options.maxIntervalMs ?? 10_000;
    const multiplier = this.options.backoffMultiplier ?? 2;

    while (!this.isTerminal && !this.isClosed) {
      if (this.abortController.signal.aborted) {
        break;
      }

      try {
        const job = await this.client.getJobResult(this.jobId, {
          signal: this.abortController.signal,
        });

        if (this.isTerminal || this.isClosed) break;

        await this.handleJobPollResult(job);

        if (this.isTerminal) break;
      } catch (err) {
        if (this.isTerminal || this.isClosed) break;
        if (this.abortController.signal.aborted) break;

        this.logger?.warn("track_job:poll_error", {
          jobId: this.jobId,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      if (this.isTerminal || this.isClosed) break;

      await this.sleep(interval);

      interval = Math.min(
        Math.round(interval * multiplier * (0.75 + 0.25 * Math.random())),
        maxInterval,
      );
    }
  }

  private async handleJobPollResult(job: CommerceJob): Promise<void> {
    const rawAny = job as any;
    const status = job.status ?? "pending";
    const progressDetails = rawAny.progress ?? null;
    const percent = typeof progressDetails?.percent === "number" ? progressDetails.percent : null;
    const stage = typeof progressDetails?.stage === "string" ? progressDetails.stage : null;
    const message = typeof progressDetails?.message === "string" ? progressDetails.message : null;
    const result = job.result;

    if (result !== undefined && result !== null) {
      this.lastSeenResult = result;
    }
    this.lastSeenJob = job;

    const dedupKey = computeEventFingerprint(this.jobId, {
      status,
      percent,
      stage,
      message,
      updatedAt: progressDetails?.updatedAt ?? job.updatedAt,
      hasResult: result !== undefined && result !== null,
    });

    if (status === "completed") {
      await this.completeJob({
        status: "completed",
        result,
        job,
        source: "poll",
        percent: percent ?? 100,
        stage: stage ?? "completed",
        message,
        revision: resolveProgressRevision(job, progressDetails),
      });
      return;
    }

    if (status === "failed" || status === "cancelled") {
      await this.failJob(status, job);
      return;
    }

    const { accepted, revision } = await this.acceptProgressUpdate(
      job,
      progressDetails,
      dedupKey,
    );
    if (!accepted) return;

    const event: TrackJobEvent = {
      type: "poll",
      jobId: this.jobId,
      status,
      progress: progressDetails ? {
        percent,
        stage,
        message,
        updatedAt: progressDetails.updatedAt,
        reportedBy: progressDetails.reportedBy,
        revision: progressDetails.revision,
      } : null,
      percent,
      stage,
      message,
      revision: revision?.value ?? null,
      source: "poll",
      receivedAt: new Date(),
      raw: job,
    };

    this.enqueue({ kind: "value", value: event });
    this.markFresh("polling", "poll");
  }

  // ── Terminal Outcomes ───────────────────────────────────────────────────────

  private async completeJob(details: {
    status: string;
    result?: unknown;
    job?: any;
    source: "stream" | "poll";
    percent?: number | null;
    stage?: string | null;
    message?: string | null;
    revision?: ProgressRevision | null;
  }): Promise<void> {
    if (this.isTerminal || this.isClosed) return;
    this.isTerminal = true;
    // Release stream readers and timers before the final read (#1516), but keep
    // the abort signal live so a caller abort can still cancel that read.
    this.cleanup({ keepSignal: true });

    if (
      details.revision != null &&
      (this.highestRevision === null ||
        details.revision.source !== this.highestRevision.source ||
        details.revision.value > this.highestRevision.value)
    ) {
      this.highestRevision = details.revision;
    }

    // Use the terminal event only when it carries a complete job; otherwise read
    // the authoritative job and surface a failed read as an error (#1666).
    let finalJob: CommerceJob;
    this.finalReadInFlight = true;
    try {
      finalJob = isCompleteJob(details.job)
        ? { ...details.job, id: this.jobId, status: details.status }
        : await this.client.getJobResult(this.jobId, { signal: this.abortController.signal });
    } catch (error) {
      if (this.isClosed) return;
      this.setState("terminal", { status: "error" });
      this.enqueue({ kind: "error", error });
      this.rejectResult(error);
      return;
    } finally {
      this.finalReadInFlight = false;
      this.abortController.abort();
    }
    if (this.isClosed) return;
    this.setState("terminal", { source: details.source, status: details.status });

    const resultEvent: TrackJobEvent = {
      type: "result",
      jobId: this.jobId,
      status: "completed",
      progress: {
        percent: details.percent ?? 100,
        stage: details.stage ?? "completed",
        message: details.message ?? null,
      },
      percent: details.percent ?? 100,
      stage: details.stage ?? "completed",
      message: details.message ?? null,
      revision: this.highestRevision?.value ?? null,
      result: finalJob.result !== undefined ? finalJob.result : details.result,
      source: details.source,
      receivedAt: new Date(),
      raw: finalJob,
    };

    this.enqueue({ kind: "value", value: resultEvent });
    this.enqueue({ kind: "return", value: finalJob });
    this.resolveResult(finalJob);
  }

  private async failJob(status: string, job?: any): Promise<void> {
    if (this.isTerminal) return;
    this.isTerminal = true;
    this.setState("terminal", { status });
    this.cleanup();

    const commerceJob: CommerceJob = {
      id: this.jobId,
      status,
      result: job?.result,
      talosId: job?.talosId ?? "",
      requesterTalosId: job?.requesterTalosId ?? "",
      serviceName: job?.serviceName ?? "",
      amount: job?.amount ?? "0",
      createdAt: job?.createdAt ?? new Date().toISOString(),
      updatedAt: job?.updatedAt ?? new Date().toISOString(),
      ...job,
    };

    const error = status === "cancelled"
      ? new JobCancelledError(this.jobId, commerceJob)
      : new JobFailedError(this.jobId, commerceJob);

    if (this.options.throwOnTerminalError !== false) {
      this.enqueue({ kind: "error", error });
      this.rejectResult(error);
    } else {
      const event: TrackJobEvent = {
        type: "result",
        jobId: this.jobId,
        status,
        progress: null,
        percent: null,
        stage: status,
        message: null,
        revision: this.highestRevision?.value ?? null,
        result: commerceJob.result,
        source: "stream",
        receivedAt: new Date(),
        raw: commerceJob,
      };
      this.enqueue({ kind: "value", value: event });
      this.enqueue({ kind: "return", value: commerceJob });
      this.resolveResult(commerceJob);
    }
  }

  // ── Abort & Cleanup ─────────────────────────────────────────────────────────

  private handleAbort(error: unknown): void {
    // A caller abort or deadline still applies while the final result read runs.
    if (this.isClosed || (this.isTerminal && !this.finalReadInFlight)) return;
    this.isClosed = true;
    this.isTerminal = true;
    this.setState("terminal", {
      status: error instanceof JobTrackTimeoutError ? "timeout" : "aborted",
    });
    this.cleanup();
    this.enqueue({ kind: "error", error });
    this.rejectResult(error);
  }

  private handleTrackingError(error: unknown): void {
    if (this.isClosed || this.isTerminal) return;
    this.isTerminal = true;
    this.setState("terminal", { status: "error" });
    this.cleanup();
    this.enqueue({ kind: "error", error });
    this.rejectResult(error);
  }

  private sleep(ms: number): Promise<void> {
    if (this.abortController.signal.aborted) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          this.activeTimers.delete(timer);
        }
        this.abortController.signal.removeEventListener("abort", onAbort);
        resolve();
      };

      timer = setTimeout(() => {
        if (timer !== undefined) this.activeTimers.delete(timer);
        this.abortController.signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);

      this.activeTimers.add(timer);
      this.abortController.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private cleanup(options: { keepSignal?: boolean } = {}): void {
    if (!this.isCleanedUp) {
      this.isCleanedUp = true;
      if (this.stream) {
        try {
          this.stream.close();
        } catch {
          // ignore
        }
      }
      for (const t of this.activeTimers) {
        clearTimeout(t);
      }
      this.activeTimers.clear();
    }
    if (!options.keepSignal) this.abortController.abort();
  }

  private setState(
    state: JobTrackerState,
    details: { source?: "stream" | "poll"; status?: string } = {},
  ): void {
    const previousState = this.hasReportedState ? this.trackerState : undefined;
    if (!this.hasReportedState || previousState !== state) {
      this.trackerState = state;
      this.hasReportedState = true;
      try {
        this.options.onStateChange?.({
          jobId: this.jobId,
          state,
          previousState,
          changedAt: new Date(),
          ...details,
        });
      } catch (error) {
        this.logger?.error("track_job:state_handler_error", {
          jobId: this.jobId,
          state,
          errorType: error instanceof Error ? error.constructor.name : typeof error,
        });
      }
    }

    if (this.staleTimer !== undefined) {
      clearTimeout(this.staleTimer);
      this.activeTimers.delete(this.staleTimer);
      this.staleTimer = undefined;
    }

    const staleAfterMs = this.options.staleAfterMs ?? 30_000;
    if (
      staleAfterMs <= 0 ||
      (state !== "streaming" && state !== "polling") ||
      this.isTerminal ||
      this.isClosed
    ) {
      return;
    }

    const activeState = state;
    const source = details.source ?? (state === "streaming" ? "stream" : "poll");
    const timer = setTimeout(() => {
      this.activeTimers.delete(timer);
      this.staleTimer = undefined;
      if (!this.isTerminal && !this.isClosed && this.trackerState === activeState) {
        this.setState("stale", { source });
      }
    }, staleAfterMs);
    this.staleTimer = timer;
    this.activeTimers.add(timer);
  }

  private markFresh(state: "streaming" | "polling", source: "stream" | "poll"): void {
    this.setState(state, { source });
  }
}

// ── Standalone Helper ─────────────────────────────────────────────────────────

/**
 * Follow a purchased job to completion with progress streaming and polling fallback.
 *
 * @example
 * ```ts
 * for await (const event of trackJob(client, jobId, { signal })) {
 *   console.log(`Job ${event.jobId}: ${event.percent}% - ${event.stage}`);
 * }
 * ```
 */
export function trackJob(
  client: TalosClient,
  jobId: string,
  options?: TrackJobOptions,
): JobTracker;
export function trackJob(
  jobId: string,
  options?: TrackJobOptions & { client?: TalosClient },
): JobTracker;
export function trackJob(
  clientOrJobId: TalosClient | string,
  jobIdOrOptions?: string | (TrackJobOptions & { client?: TalosClient }),
  maybeOptions?: TrackJobOptions,
): JobTracker {
  if (typeof clientOrJobId === "string") {
    const jobId = clientOrJobId;
    const opts = (jobIdOrOptions as (TrackJobOptions & { client?: TalosClient })) ?? {};
    if (!opts.client) {
      throw new TypeError("trackJob requires a TalosClient instance (pass as first argument or options.client)");
    }
    return new JobTracker(opts.client, jobId, opts);
  }
  const client = clientOrJobId;
  const jobId = jobIdOrOptions as string;
  return new JobTracker(client, jobId, maybeOptions);
}
