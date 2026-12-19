import * as store from "./store";
import { getRegisteredConsumers } from "./registry";
import { validatePayload } from "./payload-schema";
import { DEFAULT_OUTBOX_PAYLOAD_VERSION, DEFAULT_SUPPORTED_PAYLOAD_VERSIONS, outboxConfig } from "./config";
import { boundRetryDelayMs } from "./retry";
import type { DispatchSummary, OutboxEvent } from "./types";

const MAX_TRACKED_RETRY_COOLDOWNS = 10_000;

/**
 * In-process monotonic retry deadlines (`eventId -> monotonicMs`).
 * Guards against backward system-clock jumps causing a failed backlog to be
 * immediately re-dispatched before its bounded relative backoff has elapsed.
 */
const retryNotBeforeMonotonicMs = new Map<string, number>();

function defaultMonotonicNowMs(): number {
  return performance.now();
}

function pruneExpiredCooldowns(nowMonotonicMs: number): void {
  for (const [id, deadline] of retryNotBeforeMonotonicMs) {
    if (deadline <= nowMonotonicMs) retryNotBeforeMonotonicMs.delete(id);
  }
}

function recordRetryCooldown(eventId: string, nowMonotonicMs: number, delayMs: number): void {
  const bounded = boundRetryDelayMs(delayMs);
  if (bounded <= 0) {
    retryNotBeforeMonotonicMs.delete(eventId);
    return;
  }
  if (retryNotBeforeMonotonicMs.size >= MAX_TRACKED_RETRY_COOLDOWNS) {
    pruneExpiredCooldowns(nowMonotonicMs);
    if (retryNotBeforeMonotonicMs.size >= MAX_TRACKED_RETRY_COOLDOWNS) {
      const oldestKey = retryNotBeforeMonotonicMs.keys().next().value;
      if (oldestKey !== undefined) retryNotBeforeMonotonicMs.delete(oldestKey);
    }
  }
  retryNotBeforeMonotonicMs.set(eventId, nowMonotonicMs + bounded);
}

/** Test-only helper to clear in-process monotonic retry state between cases. */
export function __resetMonotonicRetryStateForTests(): void {
  retryNotBeforeMonotonicMs.clear();
}

export class UnsupportedPayloadVersionError extends Error {
  readonly version: unknown;
  readonly supportedVersions: number[];

  constructor(version: unknown, supportedVersions: number[] = DEFAULT_SUPPORTED_PAYLOAD_VERSIONS) {
    const supportedList = Array.isArray(supportedVersions) ? supportedVersions : DEFAULT_SUPPORTED_PAYLOAD_VERSIONS;
    super(
      `Unsupported outbox event payload version: ${String(version)}. Supported versions: [${supportedList.join(", ")}]`,
    );
    this.name = "UnsupportedPayloadVersionError";
    this.version = version;
    this.supportedVersions = supportedList;
  }
}

/**
 * Extracts and validates the payload version from an outbox event.
 * If the payload is unversioned (no version field), it defaults to DEFAULT_OUTBOX_PAYLOAD_VERSION (1).
 * If the version is not among the supported versions, throws UnsupportedPayloadVersionError.
 */
export function extractAndValidatePayloadVersion(
  event: OutboxEvent,
  supportedVersions: number[] = outboxConfig.supportedPayloadVersions ?? DEFAULT_SUPPORTED_PAYLOAD_VERSIONS,
): number {
  const allowed = Array.isArray(supportedVersions) && supportedVersions.length > 0
    ? supportedVersions
    : DEFAULT_SUPPORTED_PAYLOAD_VERSIONS;

  const payload = event.payload;
  let version: unknown = DEFAULT_OUTBOX_PAYLOAD_VERSION;

  if (payload && typeof payload === "object" && !Array.isArray(payload) && "version" in payload) {
    version = (payload as Record<string, unknown>).version;
  }

  if (typeof version !== "number" || !Number.isInteger(version) || !allowed.includes(version)) {
    throw new UnsupportedPayloadVersionError(version, allowed);
  }

  return version;
}

export interface DispatchOnceOptions {
  batchSize?: number;
  workerId?: string;
  leaseDurationMs?: number;
  /** Optional monotonic clock source in milliseconds (defaults to `performance.now()`). */
  monotonicNowMs?: () => number;
  /** Payload versions this dispatcher may deliver (defaults to outboxConfig.supportedPayloadVersions). */
  supportedPayloadVersions?: number[];
}

/**
 * Leases and dispatches one bounded batch of due events, then returns.
 * Mirrors the jobs-queue drain shape: bounded so a single call fits inside
 * a serverless function's execution budget (see /api/internal/outbox/drain
 * and scripts/outbox-worker.ts).
 *
 * Delivery state is tracked independently per registered consumer:
 * - Each consumer that succeeds is persisted as `acked` and skipped on
 *   subsequent retries if another consumer fails.
 * - A failing consumer records its own retry backoff (`nextRetryAt`) or
 *   transitions to `dead_letter` when its retry budget is exhausted.
 * - The event itself is marked `dispatched` only once all registered
 *   consumers are `acked`, rescheduled to the earliest pending consumer's
 *   `nextRetryAt` while retries remain, or marked `dead_letter` once no
 *   pending consumers remain and at least one consumer dead-lettered.
 * - An event type with zero registered consumers dead-letters immediately.
 *
 * If a payload schema is declared for the event type (registerPayloadSchema)
 * and the payload violates it, the event is quarantined before any consumer
 * runs: a structurally invalid payload can never succeed, so it is not
 * retried and is excluded from leasing from then on.
 */
export async function dispatchOnce(opts: DispatchOnceOptions = {}): Promise<DispatchSummary> {
  const summary: DispatchSummary = {
    leased: 0,
    dispatched: 0,
    retried: 0,
    deadLettered: 0,
    quarantined: 0,
    reaped: 0,
    pruned: 0,
  };
  const monotonicNow = opts.monotonicNowMs ?? defaultMonotonicNowMs;

  const reaped = await store.reapExpiredLeases();
  summary.reaped = reaped.requeued + reaped.deadLettered;
  summary.pruned = await store.pruneDispatched();

  const batch = await store.leaseBatch(opts.batchSize ?? outboxConfig.batchSize, opts.workerId, opts.leaseDurationMs);
  summary.leased = batch.length;

  const supportedVersions = opts.supportedPayloadVersions ?? outboxConfig.supportedPayloadVersions ?? DEFAULT_SUPPORTED_PAYLOAD_VERSIONS;

  await Promise.all(
    batch.map(async (event) => {
      const leaseId = event.leaseId!; // guaranteed by leaseBatch()

      try {
        extractAndValidatePayloadVersion(event, supportedVersions);
      } catch (err) {
        await store.fail(event.id, leaseId, err, { fatal: true });
        retryNotBeforeMonotonicMs.delete(event.id);
        summary.deadLettered += 1;
        return;
      }

      const validation = validatePayload(event.eventType, event.payload);
      if (!validation.ok) {
        const quarantined = await store.quarantine(event.id, leaseId, validation.summary);
        retryNotBeforeMonotonicMs.delete(event.id);
        if (quarantined) summary.quarantined += 1;
        return;
      }

      const nowMonotonic = monotonicNow();
      const notBefore = retryNotBeforeMonotonicMs.get(event.id);
      if (notBefore !== undefined) {
        if (nowMonotonic < notBefore) {
          const remainingMs = boundRetryDelayMs(notBefore - nowMonotonic);
          if (typeof store.deferRetry === "function") {
            const deferred = await store.deferRetry(event.id, leaseId, remainingMs);
            if (deferred) summary.retried += 1;
          } else {
            summary.retried += 1;
          }
          return;
        }
        retryNotBeforeMonotonicMs.delete(event.id);
      }

      const consumers = getRegisteredConsumers(event.eventType);

      if (consumers.length === 0) {
        await store.fail(event.id, leaseId, new Error(`No consumer registered for event type "${event.eventType}"`));
        retryNotBeforeMonotonicMs.delete(event.id);
        summary.deadLettered += 1;
        return;
      }

      const deliveries = await store.getConsumerDeliveries(event.id);
      const deliveryByConsumer = new Map(deliveries.map((d) => [d.consumerId, d]));

      const now = Date.now();
      let earliestRetryAt: Date | null = null;
      let earliestRetryDelayMs = 0;
      let hasDeadLetter = false;
      let lastError: unknown = null;
      let leaseLost = false;

      // Relative delay comes from the delivery row's own timestamps (as with the
      // event-level runAt - updatedAt) so a wall-clock jump can't shorten it.
      const trackRetryAt = (delivery: { nextRetryAt: Date; updatedAt?: Date }) => {
        const candidate = delivery.nextRetryAt;
        if (earliestRetryAt === null || candidate.getTime() < earliestRetryAt.getTime()) {
          earliestRetryAt = candidate;
          const runAtMs = candidate.getTime();
          const updatedAtMs = delivery.updatedAt instanceof Date ? delivery.updatedAt.getTime() : NaN;
          earliestRetryDelayMs = Number.isFinite(updatedAtMs) ? runAtMs - updatedAtMs : runAtMs - Date.now();
        }
      };

      for (const { id: consumerId, handler } of consumers) {
        const existing = deliveryByConsumer.get(consumerId);

        if (existing?.status === "acked") {
          continue;
        }

        if (existing?.status === "dead_letter") {
          hasDeadLetter = true;
          if (lastError === null && existing.lastError) lastError = existing.lastError;
          continue;
        }

        if (existing?.status === "pending" && existing.nextRetryAt.getTime() > now) {
          trackRetryAt(existing);
          if (lastError === null && existing.lastError) lastError = existing.lastError;
          continue;
        }

        try {
          await handler(event);
          const ackedDelivery = await store.ackConsumer(event.id, consumerId, leaseId);
          if (!ackedDelivery) {
            leaseLost = true;
            break;
          }
        } catch (err) {
          const failedDelivery = await store.failConsumer(event.id, consumerId, leaseId, err);
          if (!failedDelivery) {
            leaseLost = true;
            break;
          }
          lastError = err;
          if (failedDelivery.status === "dead_letter") {
            hasDeadLetter = true;
          } else {
            trackRetryAt(failedDelivery);
          }
        }
      }

      if (leaseLost) return;

      // Assigned inside trackRetryAt, so TS narrows the binding to null here.
      const retryAt = earliestRetryAt as Date | null;
      if (retryAt !== null) {
        const rescheduled = await store.rescheduleForRetry(
          event.id,
          leaseId,
          retryAt,
          lastError ?? "consumer delivery failed",
        );
        if (rescheduled) {
          recordRetryCooldown(event.id, monotonicNow(), earliestRetryDelayMs);
          summary.retried += 1;
        }
      } else if (hasDeadLetter) {
        const deadLettered = await store.deadLetter(event.id, leaseId, lastError ?? "consumer retries exhausted");
        if (deadLettered) {
          retryNotBeforeMonotonicMs.delete(event.id);
          summary.deadLettered += 1;
        }
      } else {
        const acked =
          validation.schemaVersion === null
            ? await store.ack(event.id, leaseId)
            : await store.ack(event.id, leaseId, validation.schemaVersion);
        if (acked) {
          retryNotBeforeMonotonicMs.delete(event.id);
          summary.dispatched += 1;
        }
      }
    }),
  );

  return summary;
}
