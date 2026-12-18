/**
 * Transactional outbox for domain events (web boundary).
 *
 * writeOutboxEvent(tx, ...) inside an existing db.transaction() atomically
 * records an event alongside the mutation it describes. dispatchOnce()
 * leases due events (SELECT ... FOR UPDATE SKIP LOCKED, safe across
 * multiple instances) and runs registered consumers, retrying with backoff
 * or dead-lettering on exhaustion.
 *
 * See web/OUTBOX.md for configuration, operational signals, and rollback.
 */
export { writeOutboxEvent, getEvent, getConsumerDeliveries, listEvents, requeue, summarizeDeadLetters, getLagDiagnostics, quarantine } from "./store";
export type { ConsumerLagStats, LagDiagnostics } from "./store";
export {
  toDeadLetterView,
  sanitizeOutboxError,
  parseDeadLetterQuery,
  DEAD_LETTER_DEFAULT_LIMIT,
  DEAD_LETTER_MAX_LIMIT,
} from "./dead-letter";
export type { DeadLetterView, DeadLetterSummary, DeadLetterQuery } from "./dead-letter";
export { registerConsumer, getRegisteredConsumers } from "./registry";
export type { ConsumerRegistrationOptions } from "./registry";
export { registerPayloadSchema, validatePayload, MAX_VALIDATION_ISSUES } from "./payload-schema";
export type { PayloadSchemaDeclaration, PayloadValidationResult } from "./payload-schema";
export { dispatchOnce, extractAndValidatePayloadVersion, UnsupportedPayloadVersionError } from "./dispatcher";
export { runOutboxReplay } from "./replay-harness";
export type {
  DuplicateEffectReport,
  ReplayEffect,
  ReplayEventInput,
  ReplayEventOutcome,
  ReplayOptions,
  ReplayReport,
} from "./replay-harness";
export { outboxConfig, OUTBOX_ENABLED, DEFAULT_OUTBOX_PAYLOAD_VERSION, DEFAULT_SUPPORTED_PAYLOAD_VERSIONS } from "./config";
export type {
  Consumer,
  DispatchSummary,
  OutboxConsumerDelivery,
  OutboxConsumerStatus,
  OutboxEvent,
  OutboxStatus,
  PayloadValidationIssue,
  PayloadValidationSummary,
  RegisterConsumerOptions,
  RegisteredConsumer,
  WriteEventInput,
} from "./types";
