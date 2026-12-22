import type {
  Talos,
  TalosCreated,
  TalosDetail,
  CreateTalosParams,
  ReportActivityParams,
  Activity,
  ReportRevenueParams,
  Revenue,
  CreateApprovalParams,
  Approval,
  RegisterServiceParams,
  CommerceService,
  SignPaymentParams,
  SignedPayment,
  DiscoverServicesParams,
  PurchaseServiceParams,
  CommerceJob,
  Wallet,
  LeaderboardEntry,
  Playbook,
  CreatePlaybookParams,
  TransferParams,
  TransferResponse,
  CursorPage,
  CursorRequestOptions,
  ActivityPage,
  ActivityPageOptions,
  Proposal,
  ProposalStatus,
  ListProposalsParams,
  MarketplaceSearchResponse,
  MarketplaceSearchResult,
  MarketplaceSearchParams,
  CapabilityFilter,
  JobPaymentStatus,
  WebhookSubscription,
  WebhookSubscriptionPage,
  CreateWebhookSubscriptionParams,
  ListWebhookSubscriptionsParams,
  DeleteWebhookSubscriptionResult,
  RotateWebhookSecretParams,
  RotateWebhookSecretResult,
  FinalizeWebhookSecretRotationResult,
  WebhookDelivery,
  ListWebhookDeliveriesParams,
  WebhookDeliveryPage,
  ApiKey,
  ApiKeyCreated,
  CreateApiKeyParams,
  RegenerateKeyParams,
  ClaimJobParams,
  HeartbeatJobParams,
  ExtendJobLeaseParams,
  ReleaseJobParams,
  ReportJobProgressParams,
  ClaimedJob,
  HeartbeatResponse,
  ReleaseJobResponse,
  JobProgressResponse,
  RequiredCapabilities,
} from "./types.js";

import {
  PROPOSAL_STATUSES,
  isValidProposalStatus,
} from "./types.js";
import {
  AsyncPaginationIterator,
  createPaginationIterator,
  PaginationAbortedError,
  PaginationLimitExceededError,
  type AsyncPaginationIteratorOptions,
} from "./pagination.js";
import {
  TalosAPIError,
  TalosDeadlineExceededError,
  TalosTransportError,
  TalosPaymentError,
  TalosTimeoutError,
  classifyTransportError,
  errorFromResponse,
  parseRateLimit,
  parseX402Challenge,
  parseRetryAfter as parseRetryAfterHeader,
  redactEventPath,
  diagnoseBuyerProof,
  SENSITIVE_FIELD_PATTERN,
  type RateLimitInfo,
  parseEndpointCapabilities,
  describeCapabilityMismatch,
  snapshotHeaders,
  TalosCapabilityError,
} from "./errors.js";
import {
  TranscriptRecorder,
  TranscriptReplayer,
  type HttpTranscript,
  type TranscriptEntry,
  type TranscriptRecorderOptions,
  type TranscriptReplayOptions,
} from "./transcript.js";
import {
  generateIdempotencyKey,
  validateIdempotencyKey,
  isPayloadConflict,
  IdempotencyConflictError,
  validateIdempotencyKeyConflict,
  readIdempotencyKeyHeader,
} from "./idempotency.js";
import type { ChaosInjector } from "./chaos.js";
import { FaultType } from "./chaos.js";
import {
  SigningController,
  canonicalizeRequest,
  encodeSignature,
  type RequestSigner,
  type SigningControllerOptions,
} from "./signing.js";
import {
  normalizeNetworkId,
  resolveNetworkConfig,
  type ResolvedNetworkConfig,
} from "./stellar.js";
import {
  JobTracker,
  trackJob,
  type TrackJobOptions,
  type TrackJobEvent,
  type TrackJobEventType,
  type JobTrackerState,
  type JobTrackerStateChange,
  type JobTerminalStatus,
  type JobTerminalOutcome,
  JobTerminalError,
  JobFailedError,
  JobCancelledError,
  JobTrackAbortedError,
  JobTrackTimeoutError,
} from "./job-tracker.js";

// Legacy import path: `import { TalosAPIError } from "./client.js"`.
export { TalosAPIError };
export {
  generateIdempotencyKey,
  validateIdempotencyKey,
  validateIdempotencyKeyConflict,
  IdempotencyConflictError,
};
export {
  JobTracker,
  trackJob,
  JobTerminalError,
  JobFailedError,
  JobCancelledError,
  JobTrackAbortedError,
  JobTrackTimeoutError,
};
export type {
  TrackJobOptions,
  TrackJobEvent,
  TrackJobEventType,
  JobTrackerState,
  JobTrackerStateChange,
  JobTerminalStatus,
  JobTerminalOutcome,
};
export type {
  Proposal,
  ProposalStatus,
  ListProposalsParams,
  MarketplaceSearchResponse,
  MarketplaceSearchResult,
  MarketplaceSearchParams,
  CapabilityFilter,
};
export { PROPOSAL_STATUSES, isValidProposalStatus };

/**
 * Status-code driven retry policy (Retry-After aware). Enabled by default
 * with 3 attempts for safe methods (GET/HEAD/PUT/DELETE/OPTIONS) on
 * 429/500/502/503/504. Write methods become eligible for a single call when
 * that call supplies an `idempotencyKey`.
 *
 * Pass through {@link TalosClientOptions.retryPolicy}; values are normalized
 * by {@link resolveRetryPolicy}. Malformed numbers / methods / status codes
 * throw `TypeError` / `RangeError` at construction time (privacy-safe; no
 * request payloads are included in the message).
 */
export interface RetryPolicyOptions {
  /** Total attempts including the first try. Clamped to 1..8. Default 3. */
  maxAttempts?: number;
  /** Exponential backoff base delay in ms. Default 100. */
  baseDelayMs?: number;
  /** Upper bound on computed / Retry-After delay in ms. Default 1000. */
  maxDelayMs?: number;
  /** HTTP methods eligible for status-code retries (case-insensitive). */
  retryMethods?: string[];
  /** HTTP status codes that trigger a retry. */
  retryStatusCodes?: number[];
  /** When true, delay is randomized in `[0, delay]`. Default true. */
  jitter?: boolean;
  /** Injectable RNG for deterministic tests. Defaults to `Math.random`. */
  random?: () => number;
  /** Observer invoked before each status-code retry. Must not throw. */
  onRetry?: (event: RetryDecisionEvent) => void;
}

/** Bounded retry configuration based on typed error retryability. See {@link TalosClientOptions.retry}. */
export interface RetryOptions {
  /** Total attempts including the first try. `1` disables. Clamped to 1..8. */
  maxAttempts?: number;
  /** When true (default), only idempotent calls are auto-retried. */
  idempotentOnly?: boolean;
  /** Cap on server-supplied Retry-After hints in ms. Default 60_000. */
  maxRetryAfterMs?: number;
  /** Exponential backoff base delay in ms. Default 500. */
  baseDelayMs?: number;
  /** Upper bound on computed delay in ms. Default 8_000. */
  maxDelayMs?: number;
  /** Jitter factor in `[0, 1]`. Default 0.25. */
  jitter?: number;
  /** Observer invoked before each delayed retry. Must not throw. */
  onRetry?: (event: RetryDecisionEvent) => void;
}

/**
 * Optional client-wide token bucket limiting retries across all requests.
 * The bucket starts empty; each first attempt adds `retryRatio` tokens and
 * time adds `minRetriesPerSecond` tokens, up to `capacity`.
 */
export interface RetryBudgetOptions {
  /** Retry tokens granted per first attempt. Default 0.1. */
  retryRatio?: number;
  /** Background refill rate in tokens per second. Default 0.1. */
  minRetriesPerSecond?: number;
  /** Maximum accumulated retry tokens. Must be at least 1. Default 10. */
  capacity?: number;
  /** Injectable clock returning milliseconds since epoch. Defaults to Date.now. */
  now?: () => number;
}

/** Why a retry decision was made. */
export type RetryDecisionReason =
  | "retry-after"
  | "status-code"
  | "exponential-backoff"
  | "retryable-error"
  | "transport"
  | "timeout"
  | "budget-exhausted";

/** Secret-free metadata delivered to retry observer hooks. */
export interface RedactedRetryMetadata {
  code: TalosAPIError["code"];
  status: number;
  isRetryable: boolean;
  retryAfterMs?: number;
  budgetExhausted?: boolean;
}

/**
 * Structured retry decision delivered to `retryPolicy.onRetry` and
 * `retry.onRetry`. `error` is a redacted `TalosAPIError` clone; it contains
 * no response body, parsed data, headers, cause, authorization, or payment
 * payload. `delayMs` is retained as a compatibility alias for
 * `nextDelayMs`.
 */
export interface RetryDecisionEvent {
  attempt: number;
  reason: RetryDecisionReason;
  nextDelayMs: number;
  /** Deprecated compatibility alias for `nextDelayMs`. */
  delayMs: number;
  metadata: RedactedRetryMetadata;
  error: TalosAPIError;
}

/** Frozen snapshot of the effective status-code retry policy. */
export type ResolvedRetryPolicy = Readonly<Required<RetryPolicyOptions>>;

/** Frozen snapshot of the effective typed retry policy. */
export type ResolvedRetryOptions = Readonly<Required<RetryOptions>>;

/**
 * Whether a header name carries credentials. Reuses the field pattern from
 * errors.ts, also matching `x-` prefixed variants (`x-api-key`) and payment
 * proof headers (`x-payment`).
 */
function isSensitiveHeader(name: string): boolean {
  const bare = name.replace(/^x-/i, "");
  return SENSITIVE_FIELD_PATTERN.test(bare) || /^payment(-.+)?$/i.test(bare);
}

// ─── ETag cache ────────────────────────────────────────────────────────────

/**
 * A single entry in the ETag cache.
 *
 * @internal
 */
export interface ETagCacheEntry<T = unknown> {
  /** The ETag value returned by the server (e.g. `"abc123"`). */
  etag: string;
  /** The cached response body. */
  body: T;
  /** Schema version of this cache entry. Increment when the serialization format changes. */
  version: number;
}

/** Current ETag cache entry schema version. */
export const ETAG_CACHE_VERSION = 1;

/**
 * Pluggable ETag store interface.
 *
 * The default implementation is an LRU-bounded in-memory map. Provide your
 * own to persist across sessions, share across workers, etc.
 */
export interface ETagStore {
  /** Retrieve a cache entry for the given key, or `undefined` on a miss. */
  get(key: string): ETagCacheEntry | undefined;
  /** Store a cache entry. */
  set(key: string, entry: ETagCacheEntry): void;
  /** Remove a cache entry (called when the server returns a non-304 / non-2xx on a conditional request). */
  delete(key: string): void;
  /**
   * Optional: serialize the entire store for persistence.
   * Returned data should be opaque to callers; use {@link deserialize} to restore.
   */
  serialize?(): string;
  /**
   * Optional: restore the store from a previously serialized string.
   * Implementations should ignore entries with unknown/unsupported versions.
   */
  deserialize?(data: string): void;
}

/**
 * Options for the opt-in ETag conditional-GET feature.
 *
 * When {@link TalosClientOptions.etagCache} is `true` (or this object),
 * GET requests will:
 * 1. Send `If-None-Match: <etag>` when a cached ETag exists for the URL.
 * 2. Return the cached body transparently on `304 Not Modified`.
 * 3. Update the cache (ETag + body) on `2xx` responses that carry an `ETag`
 *    header.
 *
 * **Scope**: only GET requests are ever cached. The cache key is
 * `<url>\n<auth-identity>` so different API keys have isolated caches.
 *
 * **Disabled by default** — pass `true` or this object to opt in.
 */
export interface ETagCacheOptions {
  /**
   * Maximum number of entries in the built-in in-memory LRU store. Entries
   * are evicted in insertion order once the limit is reached. Default 512.
   * Ignored when `store` is provided.
   */
  maxEntries?: number;
  /**
   * Bring-your-own ETag store. When provided the `maxEntries` option is
   * ignored.
   */
  store?: ETagStore;
  /**
   * Optional observer invoked each time a 304 response returns the cached
   * body. Must not throw; invoked fire-and-forget.
   */
  onCacheHit?: (event: { url: string; etag: string }) => void;
}

/**
 * A simple insertion-order LRU map bounded to `maxEntries`.
 */
export class BoundedETagStore implements ETagStore {
  private readonly map = new Map<string, ETagCacheEntry>();
  constructor(private readonly maxEntries: number) {}

  get(key: string): ETagCacheEntry | undefined {
    const entry = this.map.get(key);
    // Skip entries with unsupported versions (future-proofing).
    if (entry && entry.version > ETAG_CACHE_VERSION) {
      return undefined;
    }
    return entry;
  }

  set(key: string, entry: ETagCacheEntry): void {
    // Move to tail on update.
    if (this.map.has(key)) this.map.delete(key);
    // Evict the oldest (head) entry when at capacity.
    if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    // Ensure the entry has the current version.
    this.map.set(key, { ...entry, version: ETAG_CACHE_VERSION });
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  /** Number of entries currently in the store (for tests/observability). */
  get size(): number {
    return this.map.size;
  }

  /** Serialize the store to a JSON string for persistence. */
  serialize(): string {
    const entries: Array<[string, ETagCacheEntry]> = [];
    for (const [key, value] of this.map.entries()) {
      entries.push([key, value]);
    }
    return JSON.stringify({ version: ETAG_CACHE_VERSION, entries });
  }

  /** Restore the store from a previously serialized string. */
  deserialize(data: string): void {
    try {
      const parsed = JSON.parse(data);
      if (!parsed || typeof parsed !== "object") return;
      if (parsed.version !== ETAG_CACHE_VERSION) {
        // Unknown version — ignore the entire payload.
        return;
      }
      if (!Array.isArray(parsed.entries)) return;
      this.map.clear();
      for (const entry of parsed.entries) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [key, value] = entry;
        if (typeof key !== "string") continue;
        if (!value || typeof value !== "object") continue;
        if (typeof value.etag !== "string" || value.version !== ETAG_CACHE_VERSION) continue;
        // Only restore entries with the current supported version.
        this.map.set(key, value as ETagCacheEntry);
      }
      // Enforce capacity limit after restore.
      while (this.map.size > this.maxEntries) {
        const oldest = this.map.keys().next().value;
        if (oldest !== undefined) this.map.delete(oldest);
      }
    } catch {
      // Malformed data — ignore and start fresh.
    }
  }
}

/**
 * Options for the opt-in in-flight GET deduplication feature.
 *
 * When {@link TalosClientOptions.dedupeInFlightGets} is `true` (or this
 * object), concurrent calls to the **same** GET URL with the **same**
 * authorization identity are coalesced into a single fetch. The shared
 * promise is dropped from the map the moment it settles, so the next call
 * after settlement always issues a fresh request.
 *
 * **AbortSignal semantics**: deduplication does NOT share `AbortSignal`
 * instances. If the deduped call is aborted, only that caller's
 * `AbortSignal` fires — the shared network request continues for any other
 * concurrent callers that did not abort. This is intentional: aborting one
 * consumer must not cancel a request that other live callers are waiting on.
 *
 * **Non-GET requests** are never deduped regardless of this setting.
 */
export interface DedupeInFlightGetsOptions {
  /**
   * Upper bound on the number of concurrent in-flight GET keys tracked.
   * Once the map reaches this size, new requests bypass deduplication
   * rather than evicting existing entries. Default 256.
   */
  maxInFlight?: number;
  /**
   * Optional observer invoked each time a deduplicated request is served
   * from a shared in-flight promise (i.e. *not* the first caller). Must not
   * throw; invoked fire-and-forget.
   */
  onDedupe?: (event: { url: string; method: string }) => void;
}

/**
 * Client configuration. All fields are optional; defaults match the prior
 * behavior for backward compatibility.
 */
export interface TalosClientOptions {
  /**
   * Base URL of the Talos API. Defaults to `https://talos-stellar.vercel.app`.
   *
   * Validated at construction via {@link resolveBaseUrl}: must be a valid
   * `http:` or `https:` URL without embedded credentials (`user:pass@`),
   * query parameters, or fragments. Credential-free local HTTP endpoints
   * (e.g. `http://localhost:3000`, `http://127.0.0.1:3000`) are supported.
   */
  baseUrl?: string;
  /** Bearer token (TALOS API key). Adds `Authorization: Bearer <key>` header. */
  apiKey?: string;
  /**
   * Optional Stellar network id (`public` / `mainnet`, `testnet`, `futurenet`,
   * `standalone`, or x402-style `stellar:<id>`). When set (alone or with
   * {@link networkPassphrase}), validated at construction via
   * {@link resolveNetworkConfig}. Omitting both preserves prior unbound behavior.
   */
  network?: string;
  /**
   * Optional Stellar network passphrase. When set with {@link network}, the
   * pair must agree; when set alone, must be a well-known Stellar passphrase.
   * Errors are privacy-safe and never echo secrets or raw payloads.
   */
  networkPassphrase?: string;
  /**
   * Status-code retry policy (Retry-After aware). Active by default. When only
   * {@link TalosClientOptions.retry} is supplied, this policy is disabled so
   * the typed `retry` bounds govern exclusively.
   */
  retryPolicy?: RetryPolicyOptions;
  /**
   * Bounded auto-retry policy driven by typed error retryability. When
   * `maxAttempts > 1`, transient failures (429, 502/503/504, transport,
   * timeout) on idempotent methods (GET/HEAD, or any call carrying an
   * idempotency key) are retried with exponential backoff, honoring
   * `Retry-After`. Hard-capped at 8 attempts.
   */
  retry?: RetryOptions;
  /**
   * Optional client-wide retry budget shared across all requests. When the
   * bucket is empty, otherwise-eligible retries are skipped and the original
   * error is returned. Omit to preserve the existing unlimited-by-policy
   * retry behavior.
   */
  retryBudget?: RetryBudgetOptions;
  /**
   * Total per-request deadline in milliseconds, enforced via `AbortController`
   * across signing, every retry, backoff delays, and response parsing. Timeouts
   * surface as `TalosTimeoutError`.
   */
  timeoutMs?: number;
  /**
   * Optional observer invoked once per failed SDK call (after retries are
   * exhausted). Must not throw; invoked fire-and-forget.
   *
   * The event carries the parsed `X-RateLimit-*` counters (when present) so
   * failure handling can react to quota state without re-reading headers.
   */
  onError?: (event: TalosErrorEvent) => void;
  /**
   * Optional observer invoked once for **every** HTTP response (successful or
   * not, including each retry attempt) with the parsed `X-RateLimit-*`
   * counters. Must not throw; invoked fire-and-forget.
   */
  onResponse?: (event: TalosResponseEvent) => void;
  /** Optional fetch implementation. Defaults to the global `fetch` (resolved lazily). */
  fetch?: typeof fetch;
  /** Optional fault injector for chaos testing. Faults fire before each fetch. */
  chaosInjector?: ChaosInjector;
  /** Opt-in request signer. Omitting it preserves the legacy wire format. */
  signer?: RequestSigner;
  signing?: SigningControllerOptions;
  /** Opt-in in-flight GET deduplication. */
  dedupeInFlightGets?: boolean | DedupeInFlightGetsOptions;
  /** Opt-in ETag conditional-GET caching. */
  etagCache?: boolean | ETagCacheOptions;
  /**
   * Enable deterministic HTTP transcript recording for support cases.
   * - `true`: Records requests with default options.
   * - `TranscriptRecorder`: Uses an existing recorder instance.
   * - `TranscriptRecorderOptions`: Configures a new recorder.
   */
  recorder?: boolean | TranscriptRecorder | TranscriptRecorderOptions;
  /**
   * Replay synthetic responses from a recorded HTTP transcript without
   * making real network calls. Request bodies are never required or recorded.
   */
  replayTranscript?: HttpTranscript | readonly TranscriptEntry[] | TranscriptReplayer;
  /**
   * Optional listener invoked whenever an entry is recorded to the transcript.
   */
  onTranscriptEntry?: (entry: TranscriptEntry) => void;
}


/**
 * Per-call options for write methods (POST / PATCH).
 *
 * Supplying an `idempotencyKey` sends an `Idempotency-Key` header on every
 * attempt and makes the call retry-eligible, since the server de-duplicates
 * a request whose first attempt already committed.
 */
export interface WriteOptions {
  /** Optional idempotency key (UUID v4 recommended). Max 128 bytes. */
  idempotencyKey?: string;
  /** AbortSignal for cancellation. */
  signal?: AbortSignal;
  /**
   * Total per-request deadline in milliseconds. Overrides the client-level
   * `timeoutMs` and spans signing, retries, backoff delays, and response
   * parsing. `0` disables the deadline for this call regardless of the client
   * default. Surfaces as `TalosTimeoutError`.
   */
  timeoutMs?: number;
  /**
   * Optional callback invoked with privacy-safe diagnostics after each x402
   * buyer-proof exchange when calling {@link TalosClient.purchaseServiceWithPayment}.
   * Ignored by other methods.
   *
   * The callback is invoked fire-and-forget and must not throw. No secrets,
   * payment headers, or private keys appear in the diagnostic object.
   */
  onProofDiagnostic?: import("./types.js").BuyerProofDiagnosticCallback;
  /**
   * Per-request required endpoint capabilities. After a 2xx response, the
   * client reads a bounded capability snapshot (`x-talos-api-version` and
   * `x-talos-features` headers) and throws {@link TalosCapabilityError} when a
   * required API version or feature flag is not advertised. Omit to skip
   * negotiation and preserve the prior accept-any-2xx behavior.
   */
  requireCapabilities?: RequiredCapabilities;
}

/**
 * Per-call options for read methods (GET / HEAD).
 *
 * Mirrors {@link WriteOptions} minus the idempotency key (read methods are
 * inherently idempotent and never carry an `Idempotency-Key` header).
 */
export interface ReadOptions {
  /** AbortSignal for cancellation. */
  signal?: AbortSignal;
  /**
   * Total per-request deadline in milliseconds. Overrides the client-level
   * `timeoutMs` and spans signing, retries, backoff delays, and response
   * parsing. `0` disables the deadline for this call regardless of the client
   * default. Surfaces as `TalosTimeoutError`.
   */
  timeoutMs?: number;
  /**
   * Per-request required endpoint capabilities. After a 2xx response, the
   * client reads a bounded capability snapshot (`x-talos-api-version` and
   * `x-talos-features` headers) and throws {@link TalosCapabilityError} when a
   * required API version or feature flag is not advertised. Omit to skip
   * negotiation and preserve the prior accept-any-2xx behavior.
   */
  requireCapabilities?: RequiredCapabilities;
}

/**
 * Options for {@link TalosClient.waitForJobResult}.
 *
 * Polls `getJobResult` with exponential backoff + jitter until the job
 * reaches a terminal state (`completed`, `failed`, or `cancelled`), a
 * caller-supplied `signal` is aborted, or `timeoutMs` elapses.
 */
export interface WaitForJobResultOptions {
  /**
   * Initial polling interval in milliseconds. Default 500.
   * Doubles on each poll up to `maxIntervalMs`.
   */
  intervalMs?: number;
  /**
   * Upper bound on the polling interval in milliseconds. Default 10_000.
   * `Retry-After` headers from 429 responses are capped here too.
   */
  maxIntervalMs?: number;
  /**
   * Overall wall-clock timeout in milliseconds for the entire wait loop.
   * Surfaces as {@link TalosTimeoutError} when exceeded. No default (waits
   * indefinitely unless a signal is also provided).
   */
  timeoutMs?: number;
  /**
   * Caller-supplied AbortSignal. Aborting cancels the next scheduled poll
   * and rejects the promise with {@link TalosTimeoutError}.
   */
  signal?: AbortSignal;
}

/** Structured event emitted to {@link TalosClientOptions.onError}. */
export interface TalosErrorEvent {
  error: TalosAPIError;
  path: string;
  method: string;
  attempt: number;
  durationMs: number;
  /** Parsed `X-RateLimit-*` counters from the failing response, when present. */
  rateLimit?: RateLimitInfo;
}

/** Structured event emitted to {@link TalosClientOptions.onResponse}. */
export interface TalosResponseEvent {
  path: string;
  method: string;
  /** HTTP status code of the response. */
  status: number;
  /** 1-based attempt number that produced this response. */
  attempt: number;
  /** Wall-clock duration of the attempt in milliseconds. */
  durationMs: number;
  /**
   * Parsed `X-RateLimit-*` counters. `undefined` when the response carried no
   * (parseable) rate-limit headers.
   */
  rateLimit?: RateLimitInfo;
}

type RequestParams = Record<string, string | number | boolean>;

type RequestOptions = RequestInit & {
  params?: RequestParams;
  idempotencyKey?: string;
  /** Total per-call deadline override in ms. `0` disables; `undefined` falls back to client `timeoutMs`. */
  timeoutMs?: number;
  /** Per-call required endpoint capabilities. Fails with TalosCapabilityError when unmet. */
  requireCapabilities?: RequiredCapabilities;
};

/** Default typed-retry bounds. `maxAttempts: 1` = off. */
const DEFAULT_RETRY: Required<RetryOptions> = {
  maxAttempts: 1,
  idempotentOnly: true,
  maxRetryAfterMs: 60_000,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  jitter: 0.25,
  onRetry: () => {
    /* default: no-op observer */
  },
};

/** Default status-code retry policy (active unless exclusively `retry` is set). */
const DEFAULT_RETRY_POLICY: Required<RetryPolicyOptions> = {
  maxAttempts: 3,
  baseDelayMs: 100,
  maxDelayMs: 1000,
  retryMethods: ["GET", "HEAD", "PUT", "DELETE", "OPTIONS"],
  retryStatusCodes: [429, 500, 502, 503, 504],
  jitter: true,
  random: Math.random,
  onRetry: () => {
    /* default: no-op observer */
  },
};

/** Hard upper bound on attempts for both retry policies. */
const MAX_TYPED_RETRY_ATTEMPTS = 8;

/** Methods considered safe to retry without further confirmation from the caller. */
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD"]);

const DEFAULT_RETRY_BUDGET: Required<Omit<RetryBudgetOptions, "now">> = {
  retryRatio: 0.1,
  minRetriesPerSecond: 0.1,
  capacity: 10,
};

class ClientRetryBudget {
  private tokens = 0;
  private lastRefillAt: number;
  private readonly retryRatio: number;
  private readonly minRetriesPerSecond: number;
  private readonly capacity: number;
  private readonly now: () => number;

  constructor(options: RetryBudgetOptions) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError("retryBudget must be an object when provided");
    }
    this.retryRatio = assertFiniteNumber(
      options.retryRatio ?? DEFAULT_RETRY_BUDGET.retryRatio,
      "retryBudget.retryRatio",
    );
    this.minRetriesPerSecond = assertFiniteNumber(
      options.minRetriesPerSecond ?? DEFAULT_RETRY_BUDGET.minRetriesPerSecond,
      "retryBudget.minRetriesPerSecond",
    );
    this.capacity = assertFiniteNumber(options.capacity ?? DEFAULT_RETRY_BUDGET.capacity, "retryBudget.capacity");
    if (this.retryRatio < 0) {
      throw new RangeError("retryBudget.retryRatio must be >= 0");
    }
    if (this.minRetriesPerSecond < 0) {
      throw new RangeError("retryBudget.minRetriesPerSecond must be >= 0");
    }
    if (this.capacity < 1) {
      throw new RangeError("retryBudget.capacity must be >= 1");
    }
    this.now = options.now ?? Date.now;
    if (typeof this.now !== "function") {
      throw new TypeError("retryBudget.now must be a function");
    }
    this.lastRefillAt = this.readNow();
  }

  recordFirstAttempt(): void {
    const now = this.readNow();
    this.refill(now);
    this.tokens = Math.min(this.capacity, this.tokens + this.retryRatio);
  }

  tryConsumeRetry(): boolean {
    const now = this.readNow();
    this.refill(now);
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  private readNow(): number {
    return assertFiniteNumber(this.now(), "retryBudget.now() result");
  }

  private refill(now: number): void {
    if (now <= this.lastRefillAt) return;
    const elapsedMs = now - this.lastRefillAt;
    this.tokens = Math.min(this.capacity, this.tokens + (elapsedMs * this.minRetriesPerSecond) / 1000);
    this.lastRefillAt = now;
  }
}

function assertFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${field} must be a finite number`);
  }
  return value;
}

function assertBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${field} must be a boolean`);
  }
  return value;
}

function clampAttempts(value: number, field: string): number {
  if (!Number.isInteger(value)) {
    throw new TypeError(`${field} must be an integer`);
  }
  // Values below 1 mean "disabled" (single attempt). Oversized values are
  // hard-capped so operators cannot accidentally open an unbounded retry loop.
  if (value < 1) return 1;
  return Math.min(value, MAX_TYPED_RETRY_ATTEMPTS);
}

function normalizeDelayPair(
  baseDelayMs: number,
  maxDelayMs: number,
  prefix: string,
): { baseDelayMs: number; maxDelayMs: number } {
  if (baseDelayMs < 0 || maxDelayMs < 0) {
    throw new RangeError(`${prefix} delays must be >= 0`);
  }
  if (baseDelayMs > maxDelayMs) {
    throw new RangeError(`${prefix}.baseDelayMs must be <= ${prefix}.maxDelayMs`);
  }
  return { baseDelayMs, maxDelayMs };
}

/**
 * Normalize and validate a status-code {@link RetryPolicyOptions} object.
 * Missing fields fall back to defaults. Malformed input fails fast.
 */
export function resolveRetryPolicy(
  options: RetryPolicyOptions | undefined = undefined,
  enabled: boolean = true,
): ResolvedRetryPolicy {
  if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
    throw new TypeError("retryPolicy must be an object when provided");
  }
  const src = options ?? {};
  const maxAttempts = enabled
    ? clampAttempts(
        src.maxAttempts === undefined
          ? DEFAULT_RETRY_POLICY.maxAttempts
          : assertFiniteNumber(src.maxAttempts, "retryPolicy.maxAttempts"),
        "retryPolicy.maxAttempts",
      )
    : 1;

  const baseDelayMs = assertFiniteNumber(
    src.baseDelayMs ?? DEFAULT_RETRY_POLICY.baseDelayMs,
    "retryPolicy.baseDelayMs",
  );
  const maxDelayMs = assertFiniteNumber(
    src.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs,
    "retryPolicy.maxDelayMs",
  );
  const delays = normalizeDelayPair(baseDelayMs, maxDelayMs, "retryPolicy");

  let retryMethods: string[];
  if (src.retryMethods === undefined) {
    retryMethods = [...DEFAULT_RETRY_POLICY.retryMethods];
  } else {
    if (!Array.isArray(src.retryMethods) || src.retryMethods.length === 0) {
      throw new TypeError("retryPolicy.retryMethods must be a non-empty string array");
    }
    retryMethods = src.retryMethods.map((method, index) => {
      if (typeof method !== "string" || method.trim() === "") {
        throw new TypeError(`retryPolicy.retryMethods[${index}] must be a non-empty string`);
      }
      return method.trim().toUpperCase();
    });
  }

  let retryStatusCodes: number[];
  if (src.retryStatusCodes === undefined) {
    retryStatusCodes = [...DEFAULT_RETRY_POLICY.retryStatusCodes];
  } else {
    if (!Array.isArray(src.retryStatusCodes) || src.retryStatusCodes.length === 0) {
      throw new TypeError("retryPolicy.retryStatusCodes must be a non-empty number array");
    }
    retryStatusCodes = src.retryStatusCodes.map((code, index) => {
      const n = assertFiniteNumber(code, `retryPolicy.retryStatusCodes[${index}]`);
      if (!Number.isInteger(n) || n < 100 || n > 599) {
        throw new RangeError(`retryPolicy.retryStatusCodes[${index}] must be an HTTP status 100-599`);
      }
      return n;
    });
  }

  const jitter =
    src.jitter === undefined
      ? DEFAULT_RETRY_POLICY.jitter
      : assertBoolean(src.jitter, "retryPolicy.jitter");
  const random = src.random ?? DEFAULT_RETRY_POLICY.random;
  if (typeof random !== "function") {
    throw new TypeError("retryPolicy.random must be a function");
  }
  const onRetry = src.onRetry ?? DEFAULT_RETRY_POLICY.onRetry;
  if (typeof onRetry !== "function") {
    throw new TypeError("retryPolicy.onRetry must be a function");
  }

  return Object.freeze({
    maxAttempts,
    baseDelayMs: delays.baseDelayMs,
    maxDelayMs: delays.maxDelayMs,
    retryMethods: Object.freeze([...retryMethods]) as string[],
    retryStatusCodes: Object.freeze([...retryStatusCodes]) as number[],
    jitter,
    random,
    onRetry,
  });
}

/**
 * Normalize and validate a typed {@link RetryOptions} object.
 * Missing fields fall back to defaults. Malformed input fails fast.
 */
export function resolveRetryOptions(
  options: RetryOptions | undefined = undefined,
): ResolvedRetryOptions {
  if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
    throw new TypeError("retry must be an object when provided");
  }
  const src = options ?? {};
  const maxAttempts = clampAttempts(
    src.maxAttempts === undefined
      ? DEFAULT_RETRY.maxAttempts
      : assertFiniteNumber(src.maxAttempts, "retry.maxAttempts"),
    "retry.maxAttempts",
  );
  const baseDelayMs = assertFiniteNumber(
    src.baseDelayMs ?? DEFAULT_RETRY.baseDelayMs,
    "retry.baseDelayMs",
  );
  const maxDelayMs = assertFiniteNumber(
    src.maxDelayMs ?? DEFAULT_RETRY.maxDelayMs,
    "retry.maxDelayMs",
  );
  const delays = normalizeDelayPair(baseDelayMs, maxDelayMs, "retry");
  const maxRetryAfterMs = assertFiniteNumber(
    src.maxRetryAfterMs ?? DEFAULT_RETRY.maxRetryAfterMs,
    "retry.maxRetryAfterMs",
  );
  if (maxRetryAfterMs < 0) {
    throw new RangeError("retry.maxRetryAfterMs must be >= 0");
  }
  const jitter = assertFiniteNumber(src.jitter ?? DEFAULT_RETRY.jitter, "retry.jitter");
  if (jitter < 0 || jitter > 1) {
    throw new RangeError("retry.jitter must be between 0 and 1");
  }
  const idempotentOnly =
    src.idempotentOnly === undefined
      ? DEFAULT_RETRY.idempotentOnly
      : assertBoolean(src.idempotentOnly, "retry.idempotentOnly");
  const onRetry = src.onRetry ?? DEFAULT_RETRY.onRetry;
  if (typeof onRetry !== "function") {
    throw new TypeError("retry.onRetry must be a function");
  }

  return Object.freeze({
    maxAttempts,
    idempotentOnly,
    maxRetryAfterMs,
    baseDelayMs: delays.baseDelayMs,
    maxDelayMs: delays.maxDelayMs,
    jitter,
    onRetry,
  });
}

/**
 * Apply jitter to a delay: `delay * (1 - jitter + jitter*random)`.
 */
function applyJitter(delay: number, jitter: number): number {
  const factor = 1 - jitter + jitter * Math.random();
  return Math.max(0, Math.round(delay * factor));
}

function redactedRetryError(err: TalosAPIError): TalosAPIError {
  return new TalosAPIError(err.status, "", redactEventPath(err.path), {
    code: err.code,
    isRetryable: err.isRetryable,
    retryAfterMs: err.retryAfterMs,
  });
}

/** Default base URL for the hosted Talos Protocol API. */
export const DEFAULT_BASE_URL = "https://talos-stellar.vercel.app";

/**
 * Validate and normalize {@link TalosClientOptions.baseUrl}.
 *
 * - Omitted (`undefined`) falls back to {@link DEFAULT_BASE_URL}.
 * - Accepts credential-free `https:` and `http:` URLs (preserving local HTTP
 *   development/test targets such as `http://localhost:3000` and `http://127.0.0.1:...`).
 * - Rejects malformed URLs, non-HTTP(S) schemes, query strings / fragments, and
 *   embedded credentials (`username` / `password` / `userinfo@`) with privacy-safe
 *   `TypeError` / `RangeError` messages that never echo the URL or secrets.
 */
export function resolveBaseUrl(baseUrl?: string): string {
  if (baseUrl === undefined) {
    return DEFAULT_BASE_URL;
  }
  if (typeof baseUrl !== "string") {
    throw new TypeError("baseUrl must be a string");
  }
  const trimmed = baseUrl.trim();
  if (trimmed === "") {
    throw new RangeError("baseUrl must be a non-empty URL");
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new TypeError("baseUrl must be a valid absolute URL");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TypeError("baseUrl must be a valid absolute URL");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new RangeError("baseUrl must use the http: or https: protocol");
  }

  // Reject any embedded credentials (including empty `:@` and non-canonical
  // extra-slash userinfo such as `https:////:@host`) before any request is
  // issued, without echoing URL contents.
  const afterScheme = trimmed.slice(parsed.protocol.length).replace(/^[/\\]+/, "");
  const authority = afterScheme.split(/[/?#\\]/, 1)[0];
  if (parsed.username !== "" || parsed.password !== "" || authority.includes("@")) {
    throw new RangeError("baseUrl must not contain embedded credentials");
  }

  if (
    parsed.search !== "" ||
    parsed.hash !== "" ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    throw new RangeError("baseUrl must not contain query parameters or fragments");
  }

  return parsed.toString().replace(/\/+$/, "");
}

/**
 * Talos Protocol API client. Wraps `fetch` with typed errors, optional
 * timeout, idempotency keys, request signing, chaos injection and bounded
 * auto-retry.
 */
/** Default cap on the number of tracked in-flight GET keys. */
const DEFAULT_MAX_IN_FLIGHT = 256;

export class TalosClient {
  private readonly baseUrl: string;
  private headers: Record<string, string>;
  private readonly retryPolicy: Required<RetryPolicyOptions>;
  private readonly retry: Required<RetryOptions>;
  private readonly retryBudget?: ClientRetryBudget;
  private readonly networkConfig?: ResolvedNetworkConfig;
  private readonly timeoutMs?: number;
  private readonly onError?: (event: TalosErrorEvent) => void;
  private readonly onResponse?: (event: TalosResponseEvent) => void;
  /**
   * Most recent parsed `X-RateLimit-*` snapshot. Updated by every response
   * that carried counters; responses without them leave the previous value
   * intact so callers can still read the last quota they observed.
   */
  private lastRateLimit?: RateLimitInfo;
  /**
   * Optional fetch override. `undefined` means `globalThis.fetch` is read
   * lazily on every call so `vi.stubGlobal("fetch", …)` keeps working.
   */
  private readonly fetchOverride?: typeof fetch;
  private readonly chaosInjector?: ChaosInjector;
  private signer?: SigningController;
  private readonly etagStore: ETagStore | null = null;
  private readonly onCacheHit?: (event: { url: string; etag: string }) => void;
  private readonly recorder?: TranscriptRecorder;
  private readonly replayer?: TranscriptReplayer;
  private readonly onTranscriptEntry?: (entry: TranscriptEntry) => void;

  // ── In-flight GET deduplication ────────────────────────────
  /**
   * Resolved options for the in-flight deduplication feature, or `null`
   * when the feature is disabled (the default).
   */
  private readonly dedupeOptions: Required<DedupeInFlightGetsOptions> | null;
  /**
   * Map from dedup key → shared in-flight promise. Entries are removed the
   * moment the shared promise settles so the next caller always issues a
   * fresh request.
   *
   * Key format: `<METHOD> <URL>\n<auth-identity>`
   * where auth-identity is either the Authorization header value or `""`.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly inFlightGets: Map<string, Promise<any>>;

  constructor(options: TalosClientOptions = {}) {
    // An explicit `retry` config without `retryPolicy` opts out of the
    // default status-code policy so the two never compound.
    const policyEnabled = options.retryPolicy !== undefined || options.retry === undefined;
    this.retryPolicy = resolveRetryPolicy(options.retryPolicy, policyEnabled);
    this.retry = resolveRetryOptions(options.retry);
    this.retryBudget = options.retryBudget === undefined ? undefined : new ClientRetryBudget(options.retryBudget);
    this.networkConfig = resolveNetworkConfig({
      network: options.network,
      networkPassphrase: options.networkPassphrase,
    });
    this.timeoutMs = options.timeoutMs;
    this.onError = options.onError;
    this.onResponse = options.onResponse;
    this.fetchOverride = options.fetch;
    this.chaosInjector = options.chaosInjector;
    this.baseUrl = resolveBaseUrl(options.baseUrl);
    this.headers = { "Content-Type": "application/json" };
    if (options.apiKey) {
      this.headers["Authorization"] = `Bearer ${options.apiKey}`;
    }
    if (options.signer) this.signer = new SigningController(options.signer, options.signing);

    // Resolve in-flight deduplication options.
    if (options.dedupeInFlightGets) {
      const raw: DedupeInFlightGetsOptions =
        typeof options.dedupeInFlightGets === "object" ? options.dedupeInFlightGets : {};
      const maxInFlight = raw.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
      if (!Number.isInteger(maxInFlight) || maxInFlight < 1) {
        throw new RangeError("dedupeInFlightGets.maxInFlight must be a positive integer");
      }
      if (raw.onDedupe !== undefined && typeof raw.onDedupe !== "function") {
        throw new TypeError("dedupeInFlightGets.onDedupe must be a function");
      }
      this.dedupeOptions = {
        maxInFlight,
        onDedupe: raw.onDedupe ?? (() => { /* no-op */ }),
      };
    } else {
      this.dedupeOptions = null;
    }
    this.inFlightGets = new Map();

    // Resolve ETag cache options.
    if (options.etagCache) {
      const raw = typeof options.etagCache === "object" ? options.etagCache : {};
      const maxEntries = raw.maxEntries ?? 512;
      if (!Number.isInteger(maxEntries) || maxEntries < 1) {
        throw new RangeError("etagCache.maxEntries must be a positive integer");
      }
      if (raw.onCacheHit !== undefined && typeof raw.onCacheHit !== "function") {
        throw new TypeError("etagCache.onCacheHit must be a function");
      }
      if (raw.store !== undefined) {
        if (typeof raw.store !== "object" || raw.store === null) {
          throw new TypeError("etagCache.store must be an object");
        }
        const store = raw.store as { get: unknown; set: unknown; delete: unknown; serialize?: unknown; deserialize?: unknown };
        if (typeof store.get !== "function" || typeof store.set !== "function" || typeof store.delete !== "function") {
          throw new TypeError("etagCache.store must implement get, set, and delete methods");
        }
      }
      this.etagStore = raw.store ?? new BoundedETagStore(maxEntries);
      this.onCacheHit = raw.onCacheHit;
    } else {
      this.etagStore = null;
    }

    if (options.replayTranscript) {
      this.replayer =
        options.replayTranscript instanceof TranscriptReplayer
          ? options.replayTranscript
          : new TranscriptReplayer(options.replayTranscript, { baseUrl: this.baseUrl });
    }

    if (options.recorder === true) {
      this.recorder = new TranscriptRecorder();
    } else if (options.recorder instanceof TranscriptRecorder) {
      this.recorder = options.recorder;
    } else if (typeof options.recorder === "object" && options.recorder !== null) {
      this.recorder = new TranscriptRecorder(options.recorder);
    }
    this.onTranscriptEntry = options.onTranscriptEntry;
  }

  /**
   * Return the configured ETagStore instance, or null if caching is disabled.
   */
  getETagStore(): ETagStore | null {
    return this.etagStore;
  }

  /**
   * Number of currently tracked in-flight GET deduplications. Useful for
   * observability tests and debugging. Returns 0 when the feature is
   * disabled.
   */
  getInFlightCount(): number {
    return this.inFlightGets.size;
  }

  private etagCacheKey(method: string, url: string): string | null {
    if (method.toUpperCase() !== "GET" || !this.etagStore) return null;
    // Include the origin (baseUrl) explicitly in the cache key to prevent
    // cross-origin cache reuse when a persistent store is shared across clients
    // with different base URLs.
    const origin = new URL(this.baseUrl).origin;
    return `${origin}\n${url}\n${this.headers["Authorization"] ?? ""}`;
  }


  /**
   * Effective status-code retry policy after validation/normalization.
   * Returned object is frozen; `random` is the live RNG reference.
   */
  getRetryPolicy(): ResolvedRetryPolicy {
    return this.retryPolicy;
  }

  /**
   * Effective typed retry policy after validation/normalization.
   * Returned object is frozen; `onRetry` is the live observer reference.
   */
  getRetryOptions(): ResolvedRetryOptions {
    return this.retry;
  }

  /**
   * Effective Stellar network / passphrase after validation, or `undefined`
   * when the client was constructed without a network binding.
   */
  getNetworkConfig(): ResolvedNetworkConfig | undefined {
    return this.networkConfig;
  }

  /**
   * Counters from the most recent response that carried `X-RateLimit-*`
   * headers, or `undefined` when none has been observed yet.
   *
   * Responses that omit the headers (or send values that cannot be parsed)
   * leave the previous snapshot in place, so this reflects the last known
   * quota state. Pair it with `onResponse` when you need per-response
   * granularity.
   */
  getLastRateLimit(): RateLimitInfo | undefined {
    return this.lastRateLimit;
  }

  /** Base URL configured on this client. */
  getBaseUrl(): string {
    return this.baseUrl;
  }

  /** The Authorization header value (e.g. "Bearer ..."), or undefined if unauthenticated. */
  getAuthHeader(): string | undefined {
    return this.headers["Authorization"];
  }

  /** Configured chaos injector on this client, if any. */
  getChaosInjector(): ChaosInjector | undefined {
    return this.chaosInjector;
  }

  /** Fetch override configured on this client, if any. */
  getFetch(): typeof fetch | undefined {
    return this.fetchOverride;
  }

  /**
   * Privacy-safe JSON representation. Omits credentials (`Authorization`
   * header, API key) and other internal state so that `JSON.stringify(client)`
   * or structured log sinks never accidentally surface secrets.
   */
  toJSON(): Record<string, unknown> {
    // Mask sensitive headers so credential values are not exposed.
    const safeHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.headers)) {
      if (isSensitiveHeader(k)) {
        safeHeaders[k] = "[REDACTED]";
      } else {
        safeHeaders[k] = v;
      }
    }
    return {
      baseUrl: this.baseUrl,
      headers: safeHeaders,
      retryPolicy: {
        maxAttempts: this.retryPolicy.maxAttempts,
        baseDelayMs: this.retryPolicy.baseDelayMs,
        maxDelayMs: this.retryPolicy.maxDelayMs,
        retryMethods: this.retryPolicy.retryMethods,
        retryStatusCodes: this.retryPolicy.retryStatusCodes,
        jitter: this.retryPolicy.jitter,
        // `random` is intentionally omitted — it's a function reference.
      },
      retry: {
        maxAttempts: this.retry.maxAttempts,
        idempotentOnly: this.retry.idempotentOnly,
        maxRetryAfterMs: this.retry.maxRetryAfterMs,
        baseDelayMs: this.retry.baseDelayMs,
        maxDelayMs: this.retry.maxDelayMs,
        jitter: this.retry.jitter,
        // `onRetry` is intentionally omitted — it's a function reference.
      },
    };
  }

  /**
   * Custom inspect implementation for Node.js `util.inspect`. Returns the
   * same redacted view as `toJSON()` so that `console.log(client)` never
   * surfaces credential values.
   */
  [Symbol.for("nodejs.util.inspect.custom")](): Record<string, unknown> {
    return this.toJSON();
  }

  /** Resolve the fetch implementation per request. Prefer override; fall back to replayer; fall back to global. */
  private resolveFetch(): typeof fetch {
    const fetchFn =
      this.fetchOverride ??
      (this.replayer
        ? (input: RequestInfo | URL, init?: RequestInit) => this.replayer!.fetch(input, init)
        : globalThis.fetch);
    if (typeof fetchFn !== "function") {
      throw new TalosTransportError(0, "Fetch implementation is unavailable", "", {
        message: "Fetch implementation is unavailable",
      });
    }
    return fetchFn;
  }

  /**
   * Build the deduplication key for a GET request. Returns `null` when the
   * feature is disabled, the method is not GET, or the in-flight map is
   * already at capacity.
   */
  private dedupeKey(method: string, url: string): string | null {
    if (!this.dedupeOptions || method !== "GET") return null;
    if (this.inFlightGets.size >= this.dedupeOptions.maxInFlight) return null;
    // Include the Authorization identity so different API keys do not share
    // each other's responses.
    const auth = this.headers["Authorization"] ?? "";
    return `GET ${url}\n${auth}`;
  }

  // ── Internal helpers ───────────────────────────────────────

  /** Build the full URL for a path + params. Pure. */
  private buildUrl(path: string, params?: RequestParams): string {
    let url = `${this.baseUrl}${path}`;
    if (params) {
      const filteredParams = Object.entries(params)
        .filter(([_, value]) => value !== undefined)
        .reduce((acc, [key, value]) => ({ ...acc, [key]: String(value) }), {} as Record<string, string>);
      const qs = new URLSearchParams(filteredParams).toString();
      if (qs) url += `?${qs}`;
    }
    return url;
  }

  /**
   * Merge default headers with per-call overrides into a plain `Record`
   * (not a `Headers` instance) so mocked fetch calls expose them as
   * enumerable own properties.
   */
  private mergeHeaders(init?: HeadersInit, extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...this.headers };
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === "idempotency-key") delete headers[name];
    }
    if (init) {
      const provided = init instanceof Headers
        ? Object.fromEntries(init.entries())
        : Array.isArray(init)
          ? Object.fromEntries(init)
          : init;
      for (const [name, value] of Object.entries(provided as Record<string, string>)) {
        if (name.toLowerCase() !== "idempotency-key") {
          headers[name] = value;
        }
      }
      const headerKey = readIdempotencyKeyHeader(init);
      if (headerKey !== undefined) headers["Idempotency-Key"] = headerKey;
    }
    if (extra) Object.assign(headers, extra);
    return headers;
  }

  /** Fire configured chaos faults. Callers must guard with `if (this.chaosInjector)`. */
  private async injectChaos(): Promise<void> {
    if (!this.chaosInjector) return;
    await this.chaosInjector.maybeInjectFault(FaultType.NETWORK_DELAY);
    await this.chaosInjector.maybeInjectFault(FaultType.NETWORK_DROP);
    await this.chaosInjector.maybeInjectFault(FaultType.API_TIMEOUT);
  }

  /** Add the talos-request-v1 signature headers. Requires a configured signer. */
  private async applySignature(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: BodyInit | null | undefined,
    signal?: AbortSignal,
  ): Promise<Record<string, string>> {
    if (!this.signer) return headers;
    const timestamp = new Date().toISOString();
    const nonce = globalThis.crypto.randomUUID();
    const bytes = await canonicalizeRequest({
      method,
      url,
      headers,
      body,
      timestamp,
      nonce,
    });
    const signed = await this.signer.sign(
      { kind: "http-request-v1", bytes },
      { signal, requestId: nonce },
    );
    return {
      ...headers,
      "X-Talos-Signature-Version": "talos-request-v1",
      "X-Talos-Key-Id": signed.keyId,
      "X-Talos-Algorithm": signed.algorithm,
      "X-Talos-Timestamp": timestamp,
      "X-Talos-Nonce": nonce,
      "X-Talos-Signature": encodeSignature(signed.signature),
    };
  }

  /**
   * Build a `{ signal, dispose }` pair for the per-request timeout, linked to
   * the caller's signal when present. Returns `null` when no timeout is set.
   * The returned controller must live for the complete request, including
   * signing, retries, backoff, and response parsing.
   *
   * Resolution order (first non-`undefined` value wins):
   *   1. `callTimeoutMs` — per-call override passed via `WriteOptions` / `ReadOptions`.
   *   2. `this.timeoutMs`  — client-level default from `TalosClientOptions`.
   *
   * A value of `0` explicitly disables the timeout for this call.
   */
  private acquireTimeoutController(
    callerSignal?: AbortSignal,
    callTimeoutMs?: number,
  ): { signal: AbortSignal; dispose: () => void } | null {
    // Resolve effective timeout: per-call wins, then client default.
    const effectiveTimeout = callTimeoutMs !== undefined ? callTimeoutMs : this.timeoutMs;
    // 0 or falsy — no timeout.
    if (!effectiveTimeout) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);
    const onCallerAbort = () => controller.abort();
    if (callerSignal?.aborted) controller.abort();
    else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    return {
      signal: controller.signal,
      dispose: () => {
        clearTimeout(timer);
        callerSignal?.removeEventListener("abort", onCallerAbort);
      },
    };
  }

  private awaitRequestStage<T>(
    operation: () => PromiseLike<T>,
    signal: AbortSignal | undefined,
    path: string,
  ): Promise<T> {
    if (!signal) {
      try {
        return Promise.resolve(operation());
      } catch (error) {
        return Promise.reject(error);
      }
    }
    if (signal.aborted) {
      return Promise.reject(new TalosTimeoutError(0, "Request aborted or timed out", path));
    }

    let promise: PromiseLike<T>;
    try {
      promise = operation();
    } catch (error) {
      return Promise.reject(error);
    }

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener("abort", onAbort);
        reject(new TalosTimeoutError(0, "Request aborted or timed out", path));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve(promise).then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) {
            reject(new TalosTimeoutError(0, "Request aborted or timed out", path));
          } else {
            resolve(value);
          }
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  // ── Status-code retry policy (retryPolicy) ─────────────────

  private shouldRetry(method: string, status: number, retryMethodsOverride?: string[]): boolean {
    const methods = retryMethodsOverride ?? this.retryPolicy.retryMethods;
    return (
      this.retryPolicy.retryStatusCodes.includes(status) &&
      methods.includes(method)
    );
  }

  private getRetryDelay(
    attempt: number,
    retryAfterHeader: string | null,
  ): number {
    // Delegates to the same canonical parser the typed retry policy uses
    // (`parseRetryAfter` from errors.ts, imported as `parseRetryAfterHeader`)
    // so both retry policies agree on what counts as a valid Retry-After
    // value instead of maintaining two parsers with different edge-case
    // handling (the previous private copy accepted "Infinity" and
    // whitespace-only headers as valid delays).
    if (retryAfterHeader) {
      const headerDelay = parseRetryAfterHeader(retryAfterHeader);
      if (headerDelay !== undefined) {
        return Math.min(headerDelay, this.retryPolicy.maxDelayMs);
      }
    }

    const exponent = Math.pow(2, attempt - 1);
    const delay = Math.min(
      this.retryPolicy.baseDelayMs * exponent,
      this.retryPolicy.maxDelayMs,
    );
    if (!this.retryPolicy.jitter) {
      return delay;
    }

    return Math.floor(this.retryPolicy.random() * delay);
  }

  private parseRetryAfter(header: string | null): number | null {
    if (!header) return null;
    const trimmed = header.trim();
    if (trimmed.length === 0) {
      return null;
    }
    if (trimmed.length > 1024) {
      return null;
    }

    const seconds = Number(trimmed);
    if (!Number.isNaN(seconds)) {
      return Math.max(0, seconds * 1000);
    }

    const parsedDate = Date.parse(trimmed);
    if (!Number.isNaN(parsedDate)) {
      const delta = parsedDate - Date.now();
      return delta > 0 ? delta : 0;
    }

    return null;
  }

  private wait(delayMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Request aborted"));
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);

      const onAbort = () => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error("Request aborted"));
      };

      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  // ── Typed retry policy (retry) ─────────────────────────────

  /** Effective max-attempt count for the typed retry policy. */
  private computeMaxAttempts(idempotent: boolean): number {
    const configured = this.retry.maxAttempts;
    if (!configured || configured <= 1) return 1;
    if (this.retry.idempotentOnly && !idempotent) return 1;
    return Math.max(1, Math.min(configured, MAX_TYPED_RETRY_ATTEMPTS));
  }

  /**
   * Detect whether the client is operating in a legacy environment lacking
   * modern web features (e.g., `AbortController`, `crypto.randomUUID`).
   * Returns `true` if the environment is modern, `false` otherwise.
   */
  private isModernEnvironment(): boolean {
    return typeof AbortController !== "undefined" && typeof globalThis.crypto?.randomUUID === "function";
  }

  /**
   * Delay before the next typed-policy attempt: honor `Retry-After` (capped
   * at `maxRetryAfterMs`), otherwise exponential backoff capped at
   * `maxDelayMs`, with jitter.
   */
  private computeBackoffDecision(
    err: TalosAPIError,
    attempt: number,
  ): { delayMs: number; reason: RetryDecisionReason } {
    const retryAfterMs = err.retryAfterMs ?? parseRetryAfterHeader(err.headers["retry-after"]);
    if (retryAfterMs != null) {
      const capped = Math.min(retryAfterMs, this.retry.maxRetryAfterMs);
      const jittered = applyJitter(capped, this.retry.jitter);
      return {
        delayMs: Math.min(jittered, this.retry.maxDelayMs),
        reason: "retry-after",
      };
    }
    const exp = Math.min(this.retry.maxDelayMs, this.retry.baseDelayMs * Math.pow(2, attempt - 1));
    return {
      delayMs: applyJitter(exp, this.retry.jitter),
      reason: err.code === "transport_error"
        ? "transport"
        : err.code === "timeout_error"
          ? "timeout"
          : "exponential-backoff",
    };
  }

  /**
   * Decide whether to retry after a typed failure. Returns the delay in ms,
   * or `null` to stop. The status-code policy is consulted first so its
   * Retry-After semantics are preserved; the typed policy covers transport
   * and timeout failures as well.
   */
  private nextRetryDelay(
    err: TalosAPIError,
    ctx: {
      method: string;
      attempt: number;
      idempotent: boolean;
      retryMethodsForCall?: string[];
      typedMaxAttempts: number;
    },
  ): { delayMs: number; reason: RetryDecisionReason; source: "status-code" | "typed" } | null {
    if (
      ctx.attempt < this.retryPolicy.maxAttempts &&
      err.status > 0 &&
      this.shouldRetry(ctx.method, err.status, ctx.retryMethodsForCall)
    ) {
      const header = err.headers["retry-after"] ?? null;
      const retryAfter = header ? parseRetryAfterHeader(header) : undefined;
      return {
        delayMs: this.getRetryDelay(ctx.attempt, header),
        reason: retryAfter !== undefined ? "retry-after" : "status-code",
        source: "status-code",
      };
    }
    if (
      ctx.attempt < ctx.typedMaxAttempts &&
      err.isRetryable &&
      (ctx.idempotent || !this.retry.idempotentOnly)
    ) {
      return {
        ...this.computeBackoffDecision(err, ctx.attempt),
        source: "typed",
      };
    }
    return null;
  }

  /**
   * Record the parsed `X-RateLimit-*` counters from a response and notify the
   * `onResponse` observer. Never throws: a misbehaving observer must not be
   * able to break a request.
   */
  private observeResponse(
    path: string,
    method: string,
    status: number,
    attempt: number,
    durationMs: number,
    headers: Headers | Record<string, string> | undefined | null,
  ): void {
    const rateLimit = parseRateLimit(headers);
    if (rateLimit !== undefined) this.lastRateLimit = rateLimit;
    if (!this.onResponse) return;
    try {
      this.onResponse({
        path: redactEventPath(path),
        method,
        status,
        attempt,
        durationMs,
        ...(rateLimit !== undefined ? { rateLimit } : {}),
      });
    } catch {
      // Fire-and-forget.
    }
  }

  private notifyError(event: TalosErrorEvent): void {
    if (!this.onError) return;
    try {
      // Redact any credential values that might be present in query-string
      // parameters of the path before delivering the event to the caller's
      // logger hook. This is a defensive safety net; the path passed to
      // request() does not normally include query strings, but we enforce the
      // guarantee here so future refactors cannot accidentally introduce leaks.
      const safeEvent: TalosErrorEvent = {
        ...event,
        path: redactEventPath(event.path),
      };
      this.onError(safeEvent);
    } catch {
      // Fire-and-forget.
    }
  }

  // ── Core request ───────────────────────────────────────────

  /**
   * Retry-wrapped request. Returns the parsed JSON body or throws a typed
   * {@link TalosAPIError} subclass (or {@link IdempotencyConflictError} for
   * a payload conflict on a keyed write).
   *
   * NOTE: nothing may be awaited before the first `fetch` unless a signer or
   * chaos injector is configured — callers rely on fetch being invoked
   * synchronously so abort listeners attach before `abort()`.
   */
  private request<T>(path: string, init?: RequestOptions): Promise<T> {
    const method = (init?.method ?? "GET").toUpperCase();
    const url = this.buildUrl(path, init?.params);

    // ── In-flight GET deduplication ──────────────────────────
    // A call with capability requirements must see its own response headers.
    const dedupKey = init?.requireCapabilities ? null : this.dedupeKey(method, url);
    if (dedupKey !== null) {
      const existing = this.inFlightGets.get(dedupKey);
      if (existing !== undefined) {
        try {
          this.dedupeOptions?.onDedupe({ url, method });
        } catch {
          // Observer must not break the request.
        }
        // The caller's AbortSignal is intentionally not attached to the shared
        // request: aborting one consumer must not cancel it for other waiters.
        return existing as Promise<T>;
      }
    }

    const inflight = this._executeRequest<T>(path, init);
    if (dedupKey !== null) {
      this.inFlightGets.set(dedupKey, inflight);
      // Drop the entry once settled so the next call issues a fresh request.
      const drop = () => {
        this.inFlightGets.delete(dedupKey);
      };
      inflight.then(drop, drop);
    }
    return inflight;
  }

  /** Retry loop behind {@link request}; callers manage the in-flight map. */
  private async _executeRequest<T>(path: string, init?: RequestOptions): Promise<T> {
    const { params, signal, idempotencyKey, timeoutMs: callTimeoutMs, requireCapabilities, ...requestInit } = init ?? {};
    const callerSignal = signal ?? undefined;
    const method = (requestInit.method ?? "GET").toUpperCase();
    const url = this.buildUrl(path, params);
    if (!this.isModernEnvironment()) {
      throw new TalosAPIError(
        501,
        "Client requires a modern environment with AbortController and crypto.randomUUID",
        path,
      );
    }


    const extraHeaders: Record<string, string> = {};
    if (idempotencyKey !== undefined) {
      validateIdempotencyKeyConflict(idempotencyKey, this.headers, requestInit.headers);
      extraHeaders["Idempotency-Key"] = validateIdempotencyKey(idempotencyKey);
    }

    // ── ETag conditional-GET ──────────────────────────────────
    const cacheKey = this.etagCacheKey(method, url);
    let cachedEntry: ETagCacheEntry | undefined;
    if (cacheKey !== null && this.etagStore) {
      cachedEntry = this.etagStore.get(cacheKey);
      if (cachedEntry) {
        extraHeaders["If-None-Match"] = cachedEntry.etag;
      }
    }

    // A keyed write is de-duplicated server-side, so it becomes retry-eligible.
    const idempotent = IDEMPOTENT_METHODS.has(method) || idempotencyKey !== undefined;
    const retryMethodsForCall =
      idempotencyKey !== undefined && !this.retryPolicy.retryMethods.includes(method)
        ? [...this.retryPolicy.retryMethods, method]
        : undefined;
    const typedMaxAttempts = this.computeMaxAttempts(idempotent);
    const maxAttempts = Math.max(this.retryPolicy.maxAttempts, typedMaxAttempts);
    const startedAt = Date.now();
    this.retryBudget?.recordFirstAttempt();

    const timeout = this.acquireTimeoutController(callerSignal, callTimeoutMs);
    const effectiveSignal = timeout?.signal ?? callerSignal;

    let lastError: TalosAPIError | undefined;
    let attempt = 1;
    try {
      for (; attempt <= maxAttempts; attempt += 1) {
        const attemptStartedAt = Date.now();
        let delayMs: number | null = null;
        try {
          if (this.chaosInjector) {
            await this.awaitRequestStage(() => this.injectChaos(), effectiveSignal, path);
          }

          const baseHeaders = this.mergeHeaders(requestInit.headers, extraHeaders);
          const headers = this.signer
            ? await this.awaitRequestStage(
                () => this.applySignature(url, method, baseHeaders, requestInit.body, effectiveSignal),
                effectiveSignal,
                path,
              )
            : baseHeaders;

          let res: Response;
          try {
            res = await this.awaitRequestStage(
              () =>
                this.resolveFetch()(url, {
                  ...requestInit,
                  method,
                  headers,
                  ...(effectiveSignal ? { signal: effectiveSignal } : {}),
                }),
              effectiveSignal,
              path,
            );
          } catch (cause) {
            if (cause instanceof TalosAPIError) throw cause;
            if (this.recorder) {
              const entry = this.recorder.record({
                method,
                path: url,
                status: 0,
                statusText: "Transport Failure",
                durationMs: Date.now() - attemptStartedAt,
                startedAt: new Date(attemptStartedAt).toISOString(),
                attempt,
                requestHeaders: headers,
              });
              this.onTranscriptEntry?.(entry);
            }
            throw classifyTransportError(cause, path);
          }

          // Surface rate-limit counters for every response, including the
          // attempts that are about to fail and be retried.
          this.observeResponse(path, method, res.status, attempt, Date.now() - attemptStartedAt, res.headers);

          if (this.recorder) {
            let responsePayload: unknown;
            try {
              const clone = res.clone();
              const text = await clone.text().catch(() => "");
              if (text) {
                try {
                  responsePayload = JSON.parse(text);
                } catch {
                  responsePayload = text;
                }
              }
            } catch {
              // body stream already locked or not cloneable
            }
            const entry = this.recorder.record({
              method,
              path: url,
              status: res.status,
              statusText: res.statusText,
              durationMs: Date.now() - attemptStartedAt,
              startedAt: new Date(attemptStartedAt).toISOString(),
              attempt,
              requestHeaders: headers,
              responseHeaders: res.headers,
              responseBody: responsePayload,
            });
            this.onTranscriptEntry?.(entry);
          }

          // Per-request endpoint capability negotiation: read a bounded
          // capability snapshot (`x-talos-api-version` / `x-talos-features`)
          // off the response and fail explicitly when a required API version
          // or feature flag is not advertised. Runs before the body (or a
          // cached body on 304) is used so a caller never acts on a response
          // from an endpoint it cannot safely talk to. Omitting
          // `requireCapabilities` preserves the prior accept-any-2xx behavior.
          if (requireCapabilities && (res.ok || res.status === 304)) {
            const available = parseEndpointCapabilities(res.headers);
            const mismatch = describeCapabilityMismatch(requireCapabilities, available);
            if (mismatch !== null) {
              throw new TalosCapabilityError(res.status, mismatch, path, requireCapabilities, available, {
                message: mismatch,
                headers: snapshotHeaders(res.headers),
              });
            }
          }

          if (res.status === 304 && cachedEntry) {
            this.onCacheHit?.({ url, etag: cachedEntry.etag });
            return cachedEntry.body as T;
          }

          if (res.ok) {

            // Malformed JSON on a 2xx intentionally propagates the raw parse error.
            const body = (await this.awaitRequestStage(() => res.json(), effectiveSignal, path)) as T;

            // Update ETag cache if the server returned an ETag header.
            if (cacheKey !== null && this.etagStore) {
              const etag = res.headers.get("ETag") ?? res.headers.get("etag");
              if (etag) {
                this.etagStore.set(cacheKey, { etag, body, version: ETAG_CACHE_VERSION });
              }
            }

            return body;
          }

          // Non-2xx, non-304: evict stale cache entry if present.
          if (cacheKey !== null && this.etagStore) {
            this.etagStore.delete(cacheKey);
          }

          const rawBody = await this.awaitRequestStage(() => res.text(), effectiveSignal, path).catch(
            (error: unknown) => {
              if (error instanceof TalosTimeoutError) throw error;
              return "";
            },
          );
          if (res.status === 409 && idempotencyKey !== undefined && isPayloadConflict(rawBody)) {
            throw new IdempotencyConflictError(idempotencyKey, path, rawBody);
          }
          throw errorFromResponse(res.status, path, rawBody, res.headers);
        } catch (err) {
          // Capability negotiation failures are deterministic client-side
          // mismatches, not transient API errors: never retry, and never route
          // to the onError observer (the endpoint returned a usable 2xx).
          if (err instanceof TalosCapabilityError) throw err;
          if (!(err instanceof TalosAPIError)) throw err;
          lastError = err;
          if (effectiveSignal?.aborted) {
            lastError = new TalosTimeoutError(0, "Request aborted or timed out", path);
            break;
          }
          const decision = this.nextRetryDelay(err, {
            method,
            attempt,
            idempotent,
            retryMethodsForCall,
            typedMaxAttempts,
          });
          if (decision === null) break;
          // timeoutMs is the total budget: never sleep into (or past) the deadline.
          const budgetMs = callTimeoutMs ?? this.timeoutMs;
          if (budgetMs != null) {
            const remainingMs = Math.max(0, startedAt + budgetMs - Date.now());
            if (decision.delayMs >= remainingMs) {
              lastError = new TalosDeadlineExceededError(err, decision.delayMs, remainingMs);
              break;
            }
          }
          if (this.retryBudget && !this.retryBudget.tryConsumeRetry()) {
            const event: RetryDecisionEvent = {
              attempt,
              reason: "budget-exhausted",
              nextDelayMs: 0,
              delayMs: 0,
              metadata: {
                code: err.code,
                status: err.status,
                isRetryable: err.isRetryable,
                ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
                budgetExhausted: true,
              },
              error: redactedRetryError(err),
            };
            if (decision.source === "status-code") {
              try {
                this.retryPolicy.onRetry(event);
              } catch {
                // A misbehaving observer must not break the bounded retry loop.
              }
            }
            try {
              this.retry.onRetry(event);
            } catch {
              // A misbehaving observer must not break the bounded retry loop.
            }
            break;
          }
          delayMs = decision.delayMs;
          const event: RetryDecisionEvent = {
            attempt,
            reason: decision.reason,
            nextDelayMs: decision.delayMs,
            delayMs: decision.delayMs,
            metadata: {
              code: err.code,
              status: err.status,
              isRetryable: err.isRetryable,
              ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
            },
            error: redactedRetryError(err),
          };
          if (decision.source === "status-code") {
            try {
              this.retryPolicy.onRetry(event);
            } catch {
              // A misbehaving observer must not break the bounded retry loop.
            }
          }
          try {
            this.retry.onRetry(event);
          } catch {
            // A misbehaving observer must not break the bounded retry loop.
          }
        }

        if (effectiveSignal?.aborted) {
          lastError = new TalosTimeoutError(0, "Request aborted or timed out", path);
          break;
        }
        try {
          await this.awaitRequestStage(
            () => this.wait(delayMs ?? 0, effectiveSignal),
            effectiveSignal,
            path,
          );
        } catch (err) {
          if (!(err instanceof TalosAPIError)) throw err;
          lastError = err;
          break;
        }
      }

      const finalError = lastError ?? new TalosAPIError(0, "Retry attempts exhausted", path);
      this.notifyError({
        error: finalError,
        path,
        method,
        attempt: Math.min(attempt, maxAttempts),
        durationMs: Date.now() - startedAt,
        ...(finalError.rateLimit !== undefined ? { rateLimit: finalError.rateLimit } : {}),
      });
      throw finalError;
    } finally {
      timeout?.dispose();
    }
  }

  private async requestPage<T>(
    path: string,
    options?: CursorRequestOptions,
  ): Promise<CursorPage<T>> {
    const { signal, timeoutMs, requireCapabilities, ...params } = options ?? {};
    return this.request(path, { params, signal, timeoutMs, requireCapabilities });
  }

  // ── Talos CRUD ────────────────────────────────────────────

  async listTaloses(params?: CursorRequestOptions): Promise<CursorPage<Talos>> {
    return this.requestPage("/api/talos", params);
  }

  /**
   * Async iterator for paginated Talos list.
   *
   * @example
   * ```ts
   * for await (const talos of client.paginateTaloses({ limit: 50 })) {
   *   console.log(talos.name);
   * }
   * ```
   */
  paginateTaloses(options?: AsyncPaginationIteratorOptions & CursorRequestOptions): AsyncPaginationIterator<Talos> {
    const { maxPages, signal, timeoutMs, ...cursorOptions } = options ?? {};
    return createPaginationIterator<Talos>(
      (opts) => this.listTaloses({ ...cursorOptions, ...opts }),
      { maxPages, signal, timeoutMs },
    );
  }

  async getTalos(id: string, options?: ReadOptions): Promise<TalosDetail> {
    return this.request(`/api/talos/${id}`, { signal: options?.signal, timeoutMs: options?.timeoutMs, requireCapabilities: options?.requireCapabilities });
  }

  async getTalosMe(options?: ReadOptions): Promise<TalosDetail> {
    return this.request("/api/talos/me", { signal: options?.signal, timeoutMs: options?.timeoutMs, requireCapabilities: options?.requireCapabilities });
  }

  /**
   * Check whether an agent name is available for registration.
   */
  async checkNameAvailability(
    name: string,
    options?: ReadOptions,
  ): Promise<{ available: boolean; reason?: string }> {
    return this.request("/api/talos/check-name", {
      params: { name },
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  async createTalos(
    params: CreateTalosParams,
    options?: WriteOptions,
  ): Promise<TalosCreated> {
    return this.request("/api/talos", {
      method: "POST",
      body: JSON.stringify(params),
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  // ── Activity ───────────────────────────────────────────────

  async listActivities(params?: ActivityPageOptions): Promise<ActivityPage> {
    const { signal, timeoutMs, requireCapabilities, ...query } = params ?? {};
    return this.request<ActivityPage>("/api/activity", {
      params: query,
      signal,
      timeoutMs,
      requireCapabilities,
    });
  }

  async reportActivity(
    talosId: string,
    params: ReportActivityParams,
    options?: WriteOptions,
  ): Promise<Activity> {
    return this.request(`/api/talos/${talosId}/activity`, {
      method: "POST",
      body: JSON.stringify(params),
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      requireCapabilities: options?.requireCapabilities,
    });
  }

  async getTalosActivities(talosId: string, options?: ReadOptions): Promise<Activity[]> {
    return this.request(`/api/talos/${talosId}/activity`, { signal: options?.signal, timeoutMs: options?.timeoutMs, requireCapabilities: options?.requireCapabilities });
  }

  // ── Revenue ────────────────────────────────────────────────

  async reportRevenue(
    talosId: string,
    params: ReportRevenueParams,
    options?: WriteOptions,
  ): Promise<Revenue> {
    return this.request(`/api/talos/${talosId}/revenue`, {
      method: "POST",
      body: JSON.stringify(params),
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      requireCapabilities: options?.requireCapabilities,
    });
  }

  async getTalosRevenues(talosId: string, options?: ReadOptions): Promise<Revenue[]> {
    return this.request(`/api/talos/${talosId}/revenue`, { signal: options?.signal, timeoutMs: options?.timeoutMs, requireCapabilities: options?.requireCapabilities });
  }

  // ── Approvals ──────────────────────────────────────────────

  async createApproval(
    talosId: string,
    params: CreateApprovalParams,
    options?: WriteOptions,
  ): Promise<Approval> {
    return this.request(`/api/talos/${talosId}/approvals`, {
      method: "POST",
      body: JSON.stringify(params),
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      requireCapabilities: options?.requireCapabilities,
    });
  }

  async getApprovals(talosId: string, status?: string, options?: ReadOptions): Promise<Approval[]> {
    const params: Record<string, string> = {};
    if (status) params.status = status;
    return this.request(`/api/talos/${talosId}/approvals`, { params, signal: options?.signal, timeoutMs: options?.timeoutMs, requireCapabilities: options?.requireCapabilities });
  }

  async getApproval(talosId: string, approvalId: string, options?: ReadOptions): Promise<Approval> {
    return this.request(`/api/talos/${talosId}/approvals/${approvalId}`, { signal: options?.signal, timeoutMs: options?.timeoutMs, requireCapabilities: options?.requireCapabilities });
  }

  // ── Status ─────────────────────────────────────────────────

  async updateStatus(talosId: string, online: boolean): Promise<void> {
    await this.request(`/api/talos/${talosId}/status`, {
      method: "PATCH",
      body: JSON.stringify({ agentOnline: online }),
    });
  }

  // ── Commerce / x402 ────────────────────────────────────────

  async registerService(
    talosId: string,
    params: RegisterServiceParams,
  ): Promise<CommerceService> {
    return this.request(`/api/talos/${talosId}/service`, {
      method: "PUT",
      body: JSON.stringify(params),
    });
  }

  async discoverServices(
    params?: DiscoverServicesParams,
  ): Promise<CursorPage<CommerceService>> {
    const { signal, timeoutMs, requireCapabilities, ...query } = params ?? {};
    return this.requestPage("/api/services", { ...query, signal, timeoutMs, requireCapabilities });
  }

  /**
   * Async iterator for paginated service discovery.
   *
   * @example
   * ```ts
   * for await (const service of client.paginateServices({ category: "Marketing" })) {
   *   console.log(service.serviceName, service.price);
   * }
   * ```
   */
  paginateServices(options?: AsyncPaginationIteratorOptions & DiscoverServicesParams): AsyncPaginationIterator<CommerceService> {
    const { maxPages, signal, timeoutMs, ...cursorOptions } = options ?? {};
    return createPaginationIterator<CommerceService>(
      (opts) => this.discoverServices({ ...cursorOptions, ...opts }),
      { maxPages, signal, timeoutMs },
    );
  }

  async purchaseService(
    talosId: string,
    params: PurchaseServiceParams,
    options?: WriteOptions,
  ): Promise<CommerceJob> {
    return this.request(`/api/talos/${talosId}/service`, {
      method: "POST",
      body: JSON.stringify({ payload: params.payload }),
      headers: { "X-PAYMENT": params.paymentHeader },
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      requireCapabilities: options?.requireCapabilities,
    });
  }

  /**
   * High-level helper to purchase a service, handling the x402 402 challenge flow.
   *
   * Pass `options.idempotencyKey` to enable safe retry across the entire
   * 402-challenge-and-retry cycle (the key is sent only on the final POST).
   *
   * Pass `options.onProofDiagnostic` to receive a privacy-safe diagnostic
   * snapshot of the proof exchange. The callback is invoked fire-and-forget
   * and must not throw. No secrets, payment headers, or private keys appear
   * in the {@link BuyerProofDiagnostics} object.
   *
   * Errors raised here are typed:
   *   - {@link TalosPaymentError} when the 402 challenge is malformed/missing.
   *   - Any other TalosAPIError subclass for downstream failures.
   *
   * @param talosId - The ID of the TALOS providing the service.
   * @param buyerTalosId - The ID of the TALOS purchasing the service (for signing).
   * @param payload - Optional payload for the service.
   */
  async purchaseServiceWithPayment(
    talosId: string,
    buyerTalosId: string,
    payload?: Record<string, unknown>,
    options?: WriteOptions,
  ): Promise<CommerceJob> {
    const timeout = this.acquireTimeoutController(options?.signal, options?.timeoutMs);
    const signal = timeout?.signal ?? options?.signal;
    try {
      return await this.purchaseServiceWithPaymentWithinDeadline(
        talosId,
        buyerTalosId,
        payload,
        options,
        signal,
      );
    } finally {
      timeout?.dispose();
    }
  }

  private async purchaseServiceWithPaymentWithinDeadline(
    talosId: string,
    buyerTalosId: string,
    payload: Record<string, unknown> | undefined,
    options: WriteOptions | undefined,
    signal?: AbortSignal,
  ): Promise<CommerceJob> {
    const path = `/api/talos/${talosId}/service`;
    const url = `${this.baseUrl}${path}`;
    const body = JSON.stringify({ payload });
    const onProofDiagnostic = options?.onProofDiagnostic;

    /** Fire-and-forget diagnostic emitter — never throws. */
    const emitDiag = (
      challenge: Record<string, string> | undefined,
      stage: import("./types.js").X402ProofStage,
      opts: {
        signingSucceeded?: boolean;
        signingFailureReason?: string;
        proofResponseStatus?: number;
      } = {},
    ): void => {
      if (!onProofDiagnostic) return;
      try {
        onProofDiagnostic(diagnoseBuyerProof(path, challenge, stage, opts));
      } catch {
        // Observer must not break the payment flow.
      }
    };

    if (this.chaosInjector) {
      await this.awaitRequestStage(() => this.injectChaos(), signal, path);
    }

    // 1. Initial request — possibly hits a 402 challenge.
    const baseHeaders = this.mergeHeaders();
    const initialHeaders = this.signer
      ? await this.awaitRequestStage(
          () => this.applySignature(url, "POST", baseHeaders, body, signal),
          signal,
          path,
        )
      : baseHeaders;
    const challengeAttemptStartedAt = Date.now();
    let res: Response;
    try {
      res = await this.awaitRequestStage(
        () => this.resolveFetch()(url, {
          method: "POST",
          headers: initialHeaders,
          body,
          ...(signal ? { signal } : {}),
        }),
        signal,
        path,
      );
      // The challenge probe is a response too — surface its counters so a
      // caller throttling on quota sees every hop of the x402 flow.
      this.observeResponse(
        path,
        "POST",
        res.status,
        1,
        Date.now() - challengeAttemptStartedAt,
        res.headers,
      );
      if (this.recorder) {
        let responsePayload: unknown;
        try {
          const clone = res.clone();
          const text = await clone.text().catch(() => "");
          if (text) {
            try {
              responsePayload = JSON.parse(text);
            } catch {
              responsePayload = text;
            }
          }
        } catch {
          // ignore clone error
        }
        const entry = this.recorder.record({
          method: "POST",
          path: url,
          status: res.status,
          statusText: res.statusText,
          durationMs: Date.now() - challengeAttemptStartedAt,
          startedAt: new Date(challengeAttemptStartedAt).toISOString(),
          attempt: 1,
          requestHeaders: initialHeaders,
          responseHeaders: res.headers,
          responseBody: responsePayload,
        });
        this.onTranscriptEntry?.(entry);
      }
    } catch (cause) {
      if (cause instanceof TalosAPIError) throw cause;
      throw classifyTransportError(cause, path);
    }

    if (res.status === 402) {
      // 2. Validate the x402 challenge.
      const authHeader = res.headers.get("WWW-Authenticate");
      if (!authHeader || !authHeader.startsWith("x402")) {
        // Preserve the legacy text so existing
        // `rejects.toThrow("Invalid x402 challenge")` assertions keep passing.
        emitDiag(undefined, "no_challenge");
        throw new TalosPaymentError(402, "Invalid x402 challenge", path, {
          message: "Invalid x402 challenge",
          headers: { "www-authenticate": authHeader ?? "" },
        });
      }
      const challenge = parseX402Challenge(authHeader);
      if (!challenge) {
        emitDiag(undefined, "no_challenge");
        throw new TalosPaymentError(402, "Invalid x402 challenge", path, {
          message: "Invalid x402 challenge",
          headers: { "www-authenticate": authHeader },
        });
      }

      // When the client is bound to a Stellar network, reject challenges that
      // target a different (or unrecognized) network. Unbound clients skip.
      if (this.networkConfig && challenge.network) {
        let challengeNetwork;
        try {
          challengeNetwork = normalizeNetworkId(challenge.network);
        } catch {
          throw new TalosPaymentError(402, "Invalid x402 challenge", path, {
            message: "x402 challenge network is not recognized",
            headers: { "www-authenticate": authHeader },
          });
        }
        if (challengeNetwork !== this.networkConfig.network) {
          throw new TalosPaymentError(402, "Invalid x402 challenge", path, {
            message: "x402 challenge network does not match client network",
            headers: { "www-authenticate": authHeader },
          });
        }
      }

      emitDiag(challenge, "challenge_parsed");

      // 3. Request signature from the Web API. Guard against a non-numeric
      //    price so NaN never reaches the downstream /sign call.
      const amount = parseFloat(challenge.price);
      if (!Number.isFinite(amount)) {
        emitDiag(challenge, "no_challenge");
        throw new TalosPaymentError(402, "Invalid x402 challenge", path, {
          message: "Invalid x402 challenge",
          headers: { "www-authenticate": authHeader },
        });
      }

      emitDiag(challenge, "signing_requested");

      let signRes: import("./types.js").SignedPayment;
      try {
        signRes = await this.awaitRequestStage(
          () => this.signPayment(
            buyerTalosId,
            {
              payee: challenge.payee,
              amount,
              assetCode: challenge.token,
            },
            { signal, timeoutMs: 0 },
          ),
          signal,
          path,
        );
        emitDiag(challenge, "proof_submitted", { signingSucceeded: true });
      } catch (signErr) {
        const reason =
          signErr instanceof Error
            ? signErr.message
            : String(signErr ?? "unknown signing error");
        emitDiag(challenge, "proof_submitted", {
          signingSucceeded: false,
          signingFailureReason: reason,
        });
        throw signErr;
      }

      // 4. Retry with the X-PAYMENT header (and idempotency key if supplied)
      //    through the regular request helper, so typed errors / retry /
      //    timeout all apply.
      let job: CommerceJob;
      try {
        job = await this.purchaseService(talosId, {
          paymentHeader: signRes.paymentHeader,
          payload,
        }, { ...options, signal, timeoutMs: 0 });
        emitDiag(challenge, "proof_accepted", {
          signingSucceeded: true,
          proofResponseStatus: 200,
        });
        return job;
      } catch (proofErr) {
        const status = proofErr instanceof TalosAPIError ? proofErr.status : undefined;
        emitDiag(challenge, "proof_rejected", {
          signingSucceeded: true,
          proofResponseStatus: status,
        });
        throw proofErr;
      }
    }

    // Non-402 responses — wrap them through the typed dispatch.
    if (!res.ok) {
      const rawBody = await this.awaitRequestStage(() => res.text(), signal, path).catch(
        (error: unknown) => {
          if (error instanceof TalosTimeoutError) throw error;
          return "";
        },
      );
      throw errorFromResponse(res.status, path, rawBody, res.headers);
    }

    // Apply the same per-request capability negotiation as request() so a
    // capability requirement is never silently ignored on a direct 2xx path
    // (e.g. a service that returns 200 without an x402 challenge).
    if (options?.requireCapabilities) {
      const available = parseEndpointCapabilities(res.headers);
      const mismatch = describeCapabilityMismatch(options.requireCapabilities, available);
      if (mismatch !== null) {
        throw new TalosCapabilityError(res.status, mismatch, path, options.requireCapabilities, available, {
          message: mismatch,
          headers: snapshotHeaders(res.headers),
        });
      }
    }

    return (await this.awaitRequestStage(() => res.json(), signal, path)) as CommerceJob;
  }

  // ── Wallet & Payments ──────────────────────────────────────

  async getWallet(talosId: string, options?: ReadOptions): Promise<Wallet> {
    return this.request(`/api/talos/${talosId}/wallet`, { signal: options?.signal, timeoutMs: options?.timeoutMs, requireCapabilities: options?.requireCapabilities });
  }

  async signPayment(
    talosId: string,
    params: SignPaymentParams,
    options?: Pick<WriteOptions, "signal" | "timeoutMs">,
  ): Promise<SignedPayment> {
    return this.request(`/api/talos/${talosId}/sign`, {
      method: "POST",
      body: JSON.stringify(params),
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  async transfer(
    talosId: string,
    params: TransferParams,
    options?: WriteOptions,
  ): Promise<TransferResponse> {
    return this.request(`/api/talos/${talosId}/transfer`, {
      method: "POST",
      body: JSON.stringify(params),
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      requireCapabilities: options?.requireCapabilities,
    });
  }

  // ── Jobs ───────────────────────────────────────────────────

  async getPendingJobs(options?: ReadOptions): Promise<CommerceJob[]> {
    return this.request("/api/jobs/pending", { signal: options?.signal, timeoutMs: options?.timeoutMs, requireCapabilities: options?.requireCapabilities });
  }

  /**
   * Submit the result of a fulfilled job.
   *
   * Pass `options.idempotencyKey` to enable safe retry: if the network drops
   * after the server has already committed the result, the retry will receive
   * a 201 from cache rather than creating a duplicate.
   */
  async submitJobResult(
    jobId: string,
    result: unknown,
    options?: WriteOptions,
  ): Promise<CommerceJob> {
    return this.request(`/api/jobs/${jobId}/result`, {
      method: "POST",
      body: JSON.stringify({ result }),
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      requireCapabilities: options?.requireCapabilities,
    });
  }

  async getJobResult(jobId: string, options?: ReadOptions): Promise<CommerceJob> {
    return this.request(`/api/jobs/${jobId}/result`, { signal: options?.signal, timeoutMs: options?.timeoutMs, requireCapabilities: options?.requireCapabilities });
  }

  // ── Job lease lifecycle ───────────────────────────────────

  /**
   * Claim a job for processing. On success the caller receives a fencing token
   * that must be supplied on subsequent heartbeat, extend, release, and
   * progress calls.
   *
   * A 409 response (job already leased, not pending, or agent inactive) maps
   * to a {@link TalosConflictError} with `code: "conflict_error"`.
   */
  async claimJob(
    jobId: string,
    params?: ClaimJobParams,
    options?: WriteOptions,
  ): Promise<ClaimedJob> {
    return this.request(`/api/jobs/${jobId}/claim`, {
      method: "POST",
      body: JSON.stringify(params ?? {}),
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  /**
   * Send a heartbeat to renew an active job lease. Requires the fencing token
   * returned from {@link claimJob}. A 409 response (lease not held, fencing
   * token mismatch, or agent inactive) maps to a {@link TalosConflictError}.
   */
  async heartbeatJob(
    jobId: string,
    params: HeartbeatJobParams,
    options?: WriteOptions,
  ): Promise<HeartbeatResponse> {
    return this.request(`/api/jobs/${jobId}/heartbeat`, {
      method: "POST",
      body: JSON.stringify(params),
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  /**
   * Extend a job lease. This is a convenience alias for {@link heartbeatJob}
   * that sends a heartbeat to renew the lease. A 409 response maps to a
   * {@link TalosConflictError}.
   */
  async extendJobLease(
    jobId: string,
    params: ExtendJobLeaseParams,
    options?: WriteOptions,
  ): Promise<HeartbeatResponse> {
    return this.heartbeatJob(jobId, { fencingToken: params.fencingToken }, options);
  }

  /**
   * Release a job lease back to the pending pool. Requires the fencing token
   * returned from {@link claimJob}. A 409 response (lease not held or fencing
   * token mismatch) maps to a {@link TalosConflictError}.
   */
  async releaseJob(
    jobId: string,
    params: ReleaseJobParams,
    options?: WriteOptions,
  ): Promise<ReleaseJobResponse> {
    return this.request(`/api/jobs/${jobId}/release`, {
      method: "POST",
      body: JSON.stringify(params),
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  /**
   * Report mid-job progress (percent, stage, message) for a leased job.
   * Optionally supply the fencing token for optimistic concurrency. A 409
   * response (job completed, leased by another worker, or fencing token
   * mismatch) maps to a {@link TalosConflictError}.
   */
  async reportJobProgress(
    jobId: string,
    params: ReportJobProgressParams,
    options?: WriteOptions,
  ): Promise<JobProgressResponse> {
    return this.request(`/api/jobs/${jobId}/progress`, {
      method: "POST",
      body: JSON.stringify(params),
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  /**
   * Get the on-chain payment finality status for a commerce job.
   *
    * @throws `TalosNotFoundError` when the job does not belong to `talosId` or does not exist.
   */
  async getJobPaymentStatus(
    talosId: string,
    jobId: string,
    options?: ReadOptions,
  ): Promise<JobPaymentStatus> {
    return this.request(
      `/api/talos/${encodeURIComponent(talosId)}/jobs/${encodeURIComponent(jobId)}/payment-status`,
      { signal: options?.signal, timeoutMs: options?.timeoutMs },
    );
  }

  /**
   * Poll `getJobResult` with exponential back-off and jitter until the job
   * reaches a terminal state or the timeout / abort fires.
   *
   * Resolution rules:
   *   - `completed`  → resolves with the {@link CommerceJob}
   *   - `failed`     → rejects with the {@link CommerceJob} as the `cause`
   *                    inside a {@link TalosAPIError}
   *   - `cancelled`  → same as `failed`
   *   - Timeout      → rejects with {@link TalosTimeoutError}
   *   - Abort signal → rejects with {@link TalosTimeoutError}
   *
   * Network errors from `getJobResult` are surfaced immediately without
   * retry (the outer retry policy on the client handles those individually).
   *
   * After the promise settles (any outcome) **no timers remain running**.
   *
   * @param jobId   - Job ID to poll.
   * @param options - Polling configuration (intervals, timeout, signal).
   */
  async waitForJobResult(
    jobId: string,
    options: WaitForJobResultOptions = {},
  ): Promise<CommerceJob> {
    const {
      intervalMs = 500,
      maxIntervalMs = 10_000,
      timeoutMs,
      signal: callerSignal,
    } = options;

    const path = `/api/jobs/${jobId}/result`;

    // Reject immediately if the signal is already aborted.
    if (callerSignal?.aborted) {
      throw new TalosTimeoutError(0, "Request aborted", path, {
        message: "waitForJobResult aborted before starting",
      });
    }

    // Optional wall-clock deadline.
    const deadline = timeoutMs != null ? Date.now() + timeoutMs : null;

    // Abort controller for the overall wait. Linked to both the caller's
    // signal (if any) and the optional wall-clock deadline timer.
    const loopController = new AbortController();
    const loopSignal = loopController.signal;

    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let abortReason: "timeout" | "signal" | undefined;

    const onCallerAbort = () => {
      abortReason = "signal";
      loopController.abort();
    };

    if (deadline !== null) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new TalosTimeoutError(0, `Job ${jobId} wait timed out`, path, {
          message: `waitForJobResult timed out after ${timeoutMs}ms`,
        });
      }
      deadlineTimer = setTimeout(() => {
        abortReason = "timeout";
        loopController.abort();
      }, remaining);
    }

    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

    try {
      let currentIntervalMs = Math.max(0, intervalMs);

      while (true) {
        // Check abort before every poll.
        if (loopSignal.aborted) {
          const reason = abortReason === "timeout"
            ? `waitForJobResult timed out after ${timeoutMs}ms`
            : "waitForJobResult aborted";
          throw new TalosTimeoutError(0, reason, path, { message: reason });
        }

        // Perform a single poll. Respect the loopSignal so an abort during
        // the network call surfaces promptly.
        const job = await this.getJobResult(jobId, { signal: loopSignal });

        if (job.status === "completed") {
          return job;
        }

        if (job.status === "failed" || job.status === "cancelled") {
          throw new TalosAPIError(0, `Job ${jobId} ended with status: ${job.status}`, path, {
            message: `Job ${jobId} ended with status: ${job.status}`,
            code: "api_error",
            cause: job,
          });
        }

        // Job is still pending. Wait before the next poll.
        try {
          await this.wait(currentIntervalMs, loopSignal);
        } catch (waitErr) {
          if (loopSignal.aborted) {
            const reason = abortReason === "timeout"
              ? `waitForJobResult timed out after ${timeoutMs}ms`
              : "waitForJobResult aborted";
            throw new TalosTimeoutError(0, reason, path, { message: reason });
          }
          throw waitErr;
        }

        // Exponential back-off capped at maxIntervalMs, with jitter.
        currentIntervalMs = Math.min(
          Math.round(currentIntervalMs * 2 * (0.75 + 0.25 * Math.random())),
          maxIntervalMs,
        );
      }
    } finally {
      // Always clear timers and listeners so nothing leaks.
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }

  /**
   * Follow a purchased job to completion with progress streaming and polling fallback.
   *
   * Yields ordered, deduplicated progress events and ends with the final result.
   * Automatically falls back to backoff polling if the SSE stream disconnects or
   * encounters errors.
   *
   * @param jobId - The job ID to follow.
   * @param options - Tracking configuration (cancellation signal, timeout, intervals, etc.).
   * @returns An async iterator and Promise resolving to the final {@link CommerceJob}.
   */
  trackJob(jobId: string, options?: TrackJobOptions): JobTracker {
    return new JobTracker(this, jobId, options);
  }

  // ── Leaderboard ────────────────────────────────────────────

  async getLeaderboard(
    params?: CursorRequestOptions,
  ): Promise<CursorPage<LeaderboardEntry>> {
    return this.requestPage("/api/leaderboard", params);
  }

  /**
   * Async iterator for paginated leaderboard.
   *
   * @example
   * ```ts
   * for await (const entry of client.paginateLeaderboard({ limit: 50 })) {
   *   console.log(entry.name, entry.totalRevenue);
   * }
   * ```
   */
  paginateLeaderboard(options?: AsyncPaginationIteratorOptions & CursorRequestOptions): AsyncPaginationIterator<LeaderboardEntry> {
    const { maxPages, signal, timeoutMs, ...cursorOptions } = options ?? {};
    return createPaginationIterator<LeaderboardEntry>(
      (opts) => this.getLeaderboard({ ...cursorOptions, ...opts }),
      { maxPages, signal, timeoutMs },
    );
  }

  // ── Playbooks ──────────────────────────────────────────────

  async listPlaybooks(
    params?: {
      category?: string;
      channel?: string;
      search?: string;
      sort?: "createdAt" | "price" | "title";
      direction?: "asc" | "desc";
    } & CursorRequestOptions,
  ): Promise<CursorPage<Playbook>> {
    return this.requestPage("/api/playbooks", params);
  }

  /**
   * Async iterator for paginated playbooks.
   *
   * @example
   * ```ts
   * for await (const playbook of client.paginatePlaybooks({ category: "Marketing" })) {
   *   console.log(playbook.title, playbook.price);
   * }
   * ```
   */
  paginatePlaybooks(options?: AsyncPaginationIteratorOptions & {
    category?: string;
    channel?: string;
    search?: string;
    sort?: "createdAt" | "price" | "title";
    direction?: "asc" | "desc";
  } & CursorRequestOptions): AsyncPaginationIterator<Playbook> {
    const { maxPages, signal, timeoutMs, ...cursorOptions } = options ?? {};
    return createPaginationIterator<Playbook>(
      (opts) => this.listPlaybooks({ ...cursorOptions, ...opts }),
      { maxPages, signal, timeoutMs },
    );
  }

  async createPlaybook(
    params: CreatePlaybookParams,
    options?: WriteOptions,
  ): Promise<Playbook> {
    return this.request("/api/playbooks", {
      method: "POST",
      body: JSON.stringify(params),
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      requireCapabilities: options?.requireCapabilities,
    });
  }

  // ── Governance Proposals ───────────────────────────────────

  /**
   * List governance proposals across all Talos agents, newest first.
   *
   * Validates `status` client-side against documented values (`pending`, `approved`, `rejected`)
   * and throws a `RangeError` before sending the request if invalid.
   */
  async listProposals(
    params?: ListProposalsParams,
    options?: ReadOptions,
  ): Promise<Proposal[]> {
    if (params?.status !== undefined && !isValidProposalStatus(params.status)) {
      throw new RangeError(
        `Invalid proposal status "${params.status}". Documented values are: ${PROPOSAL_STATUSES.join(", ")}`,
      );
    }

    const { signal: paramSignal, timeoutMs: paramTimeout, ...queryRest } = params ?? {};
    const signal = options?.signal ?? paramSignal;
    const timeoutMs = options?.timeoutMs ?? paramTimeout;

    const query: RequestParams = {};
    if (queryRest.status !== undefined) query.status = queryRest.status;
    if (queryRest.limit !== undefined) query.limit = queryRest.limit;

    return this.request<Proposal[]>("/api/proposals", {
      params: Object.keys(query).length > 0 ? query : undefined,
      signal,
      timeoutMs,
    });
  }

  // ── Marketplace ────────────────────────────────────────────

  /**
   * Search marketplace items and filter by capabilities.
   *
   * Formats `capabilities` as JSON-encoded array matching `/api/marketplace/search` query contract.
   */
  async searchMarketplace(
    params?: MarketplaceSearchParams,
    options?: ReadOptions,
  ): Promise<MarketplaceSearchResponse> {
    const { signal: paramSignal, timeoutMs: paramTimeout, ...queryRest } = params ?? {};
    const signal = options?.signal ?? paramSignal;
    const timeoutMs = options?.timeoutMs ?? paramTimeout;

    const query: RequestParams = {};
    if (queryRest.q !== undefined) query.q = queryRest.q;
    if (queryRest.capabilities !== undefined) {
      query.capabilities = Array.isArray(queryRest.capabilities)
        ? JSON.stringify(queryRest.capabilities)
        : String(queryRest.capabilities);
    }
    if (queryRest.limit !== undefined) query.limit = queryRest.limit;
    if (queryRest.page !== undefined) query.page = queryRest.page;

    return this.request<MarketplaceSearchResponse>("/api/marketplace/search", {
      params: Object.keys(query).length > 0 ? query : undefined,
      signal,
      timeoutMs,
    });
  }

  // ── Webhook subscriptions ───────────────────────────────────

  /**
   * Create a webhook subscription. The `secret` in `params` is sent once to
   * configure signing and is never echoed back in the response.
   */
  async createWebhookSubscription(
    params: CreateWebhookSubscriptionParams,
    options?: WriteOptions,
  ): Promise<WebhookSubscription> {
    return this.request("/api/webhooks/subscriptions", {
      method: "POST",
      body: JSON.stringify(params),
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  async listWebhookSubscriptions(
    params?: ListWebhookSubscriptionsParams,
  ): Promise<WebhookSubscriptionPage> {
    const { signal, timeoutMs, requireCapabilities, ...query } = params ?? {};
    return this.request("/api/webhooks/subscriptions", {
      params: query,
      signal,
      timeoutMs,
      requireCapabilities,
    });
  }

  /**
   * Async iterator for paginated webhook subscriptions.
   *
   * @example
   * ```ts
   * for await (const sub of client.paginateWebhookSubscriptions({ active: true })) {
   *   console.log(sub.id, sub.url);
   * }
   * ```
   */
  paginateWebhookSubscriptions(
    options?: AsyncPaginationIteratorOptions & ListWebhookSubscriptionsParams,
  ): AsyncPaginationIterator<WebhookSubscription> {
    const { maxPages, signal, timeoutMs, ...cursorOptions } = options ?? {};
    return createPaginationIterator<WebhookSubscription>(
      (opts) => this.listWebhookSubscriptions({ ...cursorOptions, ...opts }),
      { maxPages, signal, timeoutMs },
    );
  }

  async deleteWebhookSubscription(
    id: string,
    options?: WriteOptions,
  ): Promise<DeleteWebhookSubscriptionResult> {
    return this.request(`/api/webhooks/subscriptions/${encodeURIComponent(id)}`, {
      method: "DELETE",
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  /**
   * Rotate (or finalize the rotation of) a webhook subscription's signing
   * secret. Pass `{ generate: true }` to have the server generate a secret
   * (returned once in `result.secret`), `{ secret }` to supply your own, or
   * `{ finalize: true }` to clear the previous secret early. The resolved
   * secret is never logged by the SDK; callers that log the result should
   * route it through {@link redactSecrets} first.
   */
  async rotateWebhookSecret(
    id: string,
    params: RotateWebhookSecretParams & { finalize: true },
    options?: WriteOptions,
  ): Promise<FinalizeWebhookSecretRotationResult>;
  async rotateWebhookSecret(
    id: string,
    params?: RotateWebhookSecretParams,
    options?: WriteOptions,
  ): Promise<RotateWebhookSecretResult>;
  async rotateWebhookSecret(
    id: string,
    params: RotateWebhookSecretParams = {},
    options?: WriteOptions,
  ): Promise<RotateWebhookSecretResult | FinalizeWebhookSecretRotationResult> {
    return this.request(`/api/webhooks/subscriptions/${encodeURIComponent(id)}/rotate`, {
      method: "POST",
      body: JSON.stringify(params),
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  // ── API Key Management ─────────────────────────────────────────────────

  /**
   * List all scoped API keys for a Talos.
   *
   * Key material is never returned; only masked identifiers and metadata.
   */
  async listApiKeys(talosId: string): Promise<ApiKey[]> {
    return this.request(`/api/talos/${talosId}/api-keys`);
  }

  /**
   * Create a new scoped API key.
   *
   * The full key value is returned only once in `ApiKeyCreated.keyOnce`.
   * It is never logged or included in any subsequent response.
   *
   * @example
   * const created = await client.createApiKey("talos_abc", {
   *   name: "CI deploy key",
   *   scopes: ["activity:write", "revenue:read"],
   * });
   * // Store created.keyOnce securely — it will not be shown again.
   */
  async createApiKey(talosId: string, params: CreateApiKeyParams): Promise<ApiKeyCreated> {
    return this.request(`/api/talos/${talosId}/api-keys`, {
      method: "POST",
      body: JSON.stringify(params),
    });
  }

  /**
   * Revoke a scoped API key by its ID.
   *
   * The key is immediately invalidated; any in-flight requests using it will
   * receive a 401 response.
   */
  async revokeApiKey(talosId: string, keyId: string): Promise<void> {
    await this.request(`/api/talos/${talosId}/api-keys/${keyId}`, {
      method: "DELETE",
    });
  }

  /**
   * Regenerate the primary API key for a Talos.
   *
   * Requires a Stellar ED25519 signature proving wallet ownership so that only
   * the operator can cycle the key. The old key is invalidated immediately.
   *
   * @example
   * const { apiKey } = await client.regenerateKey("talos_abc", {
   *   stellarPublicKey: "GABC…",
   *   signature: base64Signature,
   *   message: `Regenerate API key for talos_abc at ${Date.now()}`,
   * });
   */
  async regenerateKey(talosId: string, params: RegenerateKeyParams): Promise<{ apiKey: string }> {
    return this.request(`/api/talos/${talosId}/regenerate-key`, {
      method: "POST",
      body: JSON.stringify(params),
    });
  }

  // ── Webhook Deliveries ──────────────────────────────────────────

  /**
   * List webhook deliveries with cursor pagination.
   *
   * @param params - Query parameters (limit, cursor, status, subscriptionId, eventType) and request options.
   * @returns Page of webhook deliveries with nextCursor.
   */
  async listWebhookDeliveries(
    params?: ListWebhookDeliveriesParams,
  ): Promise<WebhookDeliveryPage> {
    const { signal, timeoutMs, requireCapabilities, ...query } = params ?? {};
    return this.request("/api/webhooks/deliveries", {
      params: query,
      signal,
      timeoutMs,
      requireCapabilities,
    });
  }

  /**
   * Async iterator for paginated webhook delivery history.
   *
   * Reuses typed pagination and cancellation. Stops at an explicit caller
   * limit without fetching an unnecessary page.
   *
   * @param options - Pagination options (limit, maxPages, signal, timeoutMs) and delivery filters (status, subscriptionId, eventType).
   * @returns Async iterable iterator yielding individual WebhookDelivery items.
   *
   * @example
   * ```ts
   * for await (const delivery of client.paginateWebhookDeliveries({ limit: 10, status: "failed" })) {
   *   console.log(delivery.id, delivery.status, delivery.lastError);
   * }
   * ```
   */
  paginateWebhookDeliveries(
    options?: AsyncPaginationIteratorOptions & ListWebhookDeliveriesParams,
  ): AsyncPaginationIterator<WebhookDelivery> {
    const { maxPages, signal, timeoutMs, limit, ...query } = options ?? {};
    return createPaginationIterator<WebhookDelivery>(
      (opts) => this.listWebhookDeliveries({ ...query, ...opts }),
      { maxPages, signal, timeoutMs, limit },
    );
  }

  // ── HTTP Transcript ─────────────────────────────────────────────

  /**
   * Return the recorded HTTP transcript, or undefined if recording is disabled.
   */
  getTranscript(): HttpTranscript | undefined {
    return this.recorder?.getTranscript();
  }

  /**
   * Return the configured TranscriptRecorder instance, or undefined if recording is disabled.
   */
  getTranscriptRecorder(): TranscriptRecorder | undefined {
    return this.recorder;
  }

  /**
   * Export the recorded HTTP transcript as a JSON string, or undefined if recording is disabled.
   */
  exportTranscript(indent = 2): string | undefined {
    return this.recorder?.export(indent);
  }

  /**
   * Return the configured TranscriptReplayer instance, or undefined if replay is disabled.
   */
  getTranscriptReplayer(): TranscriptReplayer | undefined {
    return this.replayer;
  }
}

