
// ── Client ────────────────────────────────────────────────────────

export {
  TalosClient,
  DEFAULT_BASE_URL,
  resolveBaseUrl,
  resolveRetryPolicy,
  resolveRetryOptions,
  ETAG_CACHE_VERSION,
  BoundedETagStore,
} from "./client.js";
export type {
  TalosClientOptions,
  RetryPolicyOptions,
  RetryOptions,
  RetryBudgetOptions,
  ResolvedRetryPolicy,
  ResolvedRetryOptions,
  RetryDecisionReason,
  RetryDecisionEvent,
  RedactedRetryMetadata,
  TalosErrorEvent,
  TalosResponseEvent,
  ReadOptions,
  WriteOptions,
  ETagCacheEntry,
  ETagStore,
  ETagCacheOptions,
  DedupeInFlightGetsOptions,
} from "./client.js";

// ── Feature Detection ─────────────────────────────────────────────

export {
  detectFeature,
  detectFeatureFromServer,
  FeatureFlags,
  FeatureStatus,
} from "./features.js";

export type {
  FeatureFlag,
  FeatureDetectionResult,
  ServerFeatureDetectionOptions,
} from "./features.js";

// ── HTTP Transcript (support cases & deterministic replay) ─────────

export {
  TranscriptRecorder,
  TranscriptReplayer,
  createTranscriptRecorder,
  createTranscriptReplayer,
  sanitizeTranscriptPath,
  sanitizeTranscriptHeaders,
  sanitizeTranscriptResponseBody,
  parseTranscript,
} from "./transcript.js";
export type {
  HttpTranscript,
  TranscriptEntry,
  TranscriptRequest,
  TranscriptResponse,
  TranscriptTiming,
  TranscriptRecorderOptions,
  TranscriptReplayOptions,
} from "./transcript.js";

// ── Pagination ─────────────────────────────────────────────────────

export {
  AsyncPaginationIterator,
  createPaginationIterator,
  PaginationAbortedError,
  PaginationLimitExceededError,
} from "./pagination.js";
export type { AsyncPaginationIteratorOptions } from "./pagination.js";

// ── Idempotency ───────────────────────────────────────────────────
export {
  generateIdempotencyKey,
  validateIdempotencyKey,
  validateIdempotencyKeyConflict,
  readIdempotencyKeyHeader,
  IdempotencyConflictError,
  isUuidV4,
  isPayloadConflict,
  IDEMPOTENCY_KEY_MAX_BYTES,
  // Client-side idempotency helpers
  InMemoryIdempotencyStore,
  createIdempotencyStore,
  withIdempotency,
  IdempotencyError,
} from "./idempotency.js";
export type {
  IdempotencyRecord,
  IdempotencyStore,
  WithIdempotencyOptions,
  IdempotencyErrorCode,
} from "./idempotency.js";

// ── Errors (typed hierarchy) ──────────────────────────────────────
//
// Re-export the existing `TalosAPIError` alias so legacy imports keep
// working, then publish the full hierarchy for callers that want to catch
// specific failure modes.
export { TalosAPIError } from "./errors.js";
export type { TalosAPIErrorOptions, TalosErrorCode } from "./errors.js";
export {
  TalosValidationError,
  TalosAuthenticationError,
  TalosForbiddenError,
  TalosNotFoundError,
  TalosConflictError,
  TalosPaymentError,
  TalosRateLimitError,
  TalosServerError,
  TalosServerRetryableError,
  TalosTransportError,
  TalosTimeoutError,
  TalosDeadlineExceededError,
  TalosCapabilityError,
  errorFromResponse,
  classifyTransportError,
  sanitizeBody,
  redactSecrets,
  snapshotHeaders,
  parseRateLimit,
  parseRetryAfter,
  parseX402Challenge,
  parseEndpointCapabilities,
  describeCapabilityMismatch,
  satisfiesCapabilities,
  redactEventPath,
  diagnoseBuyerProof,
  MAX_BODY_BYTES,
} from "./errors.js";
export type { RateLimitInfo, HeaderSource } from "./errors.js";

// ── Stable error-code taxonomy (versioned) ────────────────────────────────────
export {
  ERROR_TAXONOMY_VERSION,
  classifyError,
  codeToCategory,
  toErrorContract,
  buildCauseChain,
} from "./error-taxonomy.js";
export type {
  TalosErrorCategory,
  ErrorClassification,
  ErrorContract,
  RedactedCauseFrame,
} from "./error-taxonomy.js";

// ── Domain types ──────────────────────────────────────────────────

export * from "./types.js";

// ── Name validation ────────────────────────────────────────────────

export {
  validateName,
  canonicalizeName,
  validateAndCanonicalizeName,
} from "./name-validation.js";

// ── Stellar helpers ───────────────────────────────────────────────

export * from "./stellar.js";
export * from "./webhooks.js";
export * from "./a2a-intent.js";
export * from "./a2a-validation.js";
export * from "./a2a-operations.js";
export {
  DEFAULT_SELLER_QUOTE_TTL_SECONDS,
  SellerQuoteError,
  constructSellerQuote,
  constructSellerPaymentDetails,
  toCanonicalDecimalAmount,
} from "./seller-quote.js";
export type {
  ConstructSellerQuoteParams,
  ConstructSellerPaymentDetailsParams,
  SellerPaymentDetails,
  SellerQuoteErrorCode,
} from "./seller-quote.js";
export {
  TalosEventStream,
  TalosStreamError,
  InMemorySeenStore,
  InMemoryCheckpointStore,
  TALOS_EVENT_SCHEMA_VERSION,
  SCHEMA_VERSION_REQUEST_HEADER,
  SCHEMA_VERSION_RESPONSE_HEADER,
  SchemaVersionMismatchError,
  TalosCursorValidationError,
  validateTalosEventCursor,
  negotiateSchemaVersion,
  validateEventPayloadVersion,
  UnsupportedEventPayloadVersionError,
  MAX_SUPPORTED_EVENT_PAYLOAD_VERSION,
  SSE_MAX_FIELD_BYTES,
  SSE_MAX_DATA_LINES,
} from "./events.js";
export type {
  TalosEventType,
  TalosStreamEvent,
  TalosEventHandler,
  TalosStreamErrorHandler,
  TalosStreamCloseHandler,
  TalosStreamState,
  TalosStreamStateHandler,
  TalosEventStreamOptions,
  TalosCursorValidationReason,
  SeenStore,
  SchemaVersionNegotiationResult,
  CheckpointStore,
  EventStreamCheckpoint,
  HistoryGapInfo,
} from "./events.js";

// ── Job Tracker ───────────────────────────────────────────────────

export {
  JobTracker,
  trackJob,
  JobTerminalError,
  JobFailedError,
  JobCancelledError,
  JobTrackAbortedError,
  JobTrackTimeoutError,
} from "./job-tracker.js";
export type {
  JobProgressDetails,
  TrackJobEventType,
  TrackJobEvent,
  JobTerminalStatus,
  JobTerminalOutcome,
  JobTrackerState,
  JobTrackerStateChange,
  TrackJobOptions,
} from "./job-tracker.js";

// ── Contract event decoding ───────────────────────────────────────────────────

export {
  decodeContractEvent,
  decodeContractEvents,
  isContractEvent,
  isContractEventFamily,
  compareEventCursors,
  ContractEventError,
  UnknownContractEventError,
  MalformedContractEventError,
  UnsupportedContractVersionError,
  BUILTIN_EVENT_CATALOG,
  CATALOG_SPEC_VERSION,
} from "./contract-events.js";
export type {
  ScVal,
  CatalogFieldDescriptor,
  CatalogEventDescriptor,
  ContractEventFamily,
  EventCatalog,
  RawContractEvent,
  EventCursor,
  DecodedContractEventBase,
  TalosCrtEvent,
  TalosCrt2Event,
  PatUpdEvent,
  RegUpdEvent,
  PropCrtEvent,
  VoteEvent,
  PropStatEvent,
  EpCmtEvent,
  DivClmEvent,
  DecodedContractEvent,
  DecodeContractEventOptions,
  BatchDecodeResult,
} from "./contract-events.js";
export {
  FaultType,
  ChaosInjector,
  ChaosInjectedError,
  globalChaosInjector,
  assertValidFaultConfig,
  faultEffect,
} from "./chaos.js";
export type { FaultConfig, FaultEffect } from "./chaos.js";

// ── Deterministic chaos transport fixtures ────────────────────────────────────

export {
  CHAOS_SCENARIOS,
  createSeededRandom,
  planChaosScenario,
  replayChaosScenario,
  buildChaosFixtureBundle,
  getChaosScenario,
  assertValidChaosScenario,
} from "./chaos-fixtures.js";
export type {
  ChaosScenarioSpec,
  ChaosCallOutcome,
  ChaosCallPlan,
  ChaosPlan,
  PlannedFault,
  ReplayChaosScenarioOptions,
  ChaosReplayCall,
  ChaosReplayResult,
  SerializedChaosScenario,
  ChaosFixtureBundle,
} from "./chaos-fixtures.js";

// ── Synthetic event-stream fault fixtures ─────────────────────────────────────

export {
  EVENT_STREAM_FAULT_FIXTURES,
  getEventStreamFaultFixture,
  encodeSyntheticSSEFrame,
  createSyntheticEventStreamTransport,
} from "./event-stream-fixtures.js";
export type {
  EventStreamFaultKind,
  SyntheticSSEFrame,
  EventStreamFaultFixture,
  SyntheticEventStreamTransport,
} from "./event-stream-fixtures.js";

// ── Contract readers ──────────────────────────────────────────────────────

export {
  RegistryReader,
  NameServiceReader,
  TESTNET_RPC_URL,
  TESTNET_REGISTRY_CONTRACT_ID,
  TESTNET_NAME_SERVICE_CONTRACT_ID,
  TESTNET_NETWORK_PASSPHRASE,
} from "./contracts.js";
export type {
  OnChainTalos,
  ContractPatron,
  ContractKernel,
  ContractPulse,
  ContractVersion,
  ContractReaderOptions,
  RegistryReaderOptions,
  NameServiceReaderOptions,
} from "./contracts.js";

// ── Contract reader errors ────────────────────────────────────────────────

export {
  TalosContractError,
  TalosContractNotFoundError,
  TalosContractSimulateError,
} from "./errors.js";

// ── Runtime compatibility matrix ──────────────────────────────────────────────

export {
  getRuntimeMatrix,
  getRuntimeEntry,
  detectRuntime,
  probeGlobal,
  checkRuntimeCompatibility,
  assertRuntimeCompatibility,
} from "./compat.js";
export type {
  SupportedRuntime,
  RequiredCapability,
  RuntimeMatrixEntry,
  CompatibilityReport,
} from "./compat.js";

// ── Persistent SeenStore (SQLite-backed) ────────────────────────────────────
//
// Node-only (requires node:sqlite ≥22 or better-sqlite3).  Browser consumers
// should continue using InMemorySeenStore.
export {
  SqliteSeenStore,
  SqliteSeenStoreError,
  resolveSqliteAdapter,
} from "./seen-store-sqlite.js";
export type {
  SqliteAdapter,
  SqliteStatement,
  SqliteSeenStoreOptions,
  SqliteSeenStoreErrorCode,
} from "./seen-store-sqlite.js";

// Request signing
export {
  REQUEST_SIGNATURE_VERSION,
  SigningController,
  SigningError,
  StellarKeypairSigner,
  canonicalizeRequest,
  detectSignerCapability,
  encodeSignature,
  WalletMessageSigner,
  signRequestWithWallet,
  verifyRequestSignature,
} from "./signing.js";
export type {
  CanonicalRequest,
  RequestNonceStore,
  RequestSigner,
  RequestVerificationFailure,
  RequestVerificationResult,
  SignatureResult,
  SignOptions,
  SigningCapability,
  SigningControllerOptions,
  SigningErrorCode,
  SigningEvent,
  SigningPayload,
  SignerCapabilities,
  StellarKeypairSignerOptions,
  VerifyRequestSignatureOptions,
  WalletMessageSignerOptions,
  WalletSignMessageFn,
  WalletSignMessageResult,
} from "./signing.js";

// ── Generated types provenance ────────────────────────────────────────────────
export {
  GENERATED_TYPES_PROVENANCE,
  GENERATED_TYPES_TOOL,
  GENERATED_TYPES_TOOL_VERSION,
  GENERATED_TYPES_SOURCE,
  GENERATED_TYPES_PACKAGE,
} from "./provenance.js";
export type { GeneratedTypesProvenance } from "./provenance.js";

// ── Drift detection ──────────────────────────────────────────────────────────
export { DriftDetector, DriftError } from "./drift.js";
export type {
  DriftMode,
  UnknownFieldPolicy,
  DriftViolation,
  DriftDetectorOptions,
} from "./drift.js";
