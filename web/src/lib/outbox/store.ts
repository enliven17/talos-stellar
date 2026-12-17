import { and, count, desc, eq, gt, isNotNull, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { tlsOutboxEvents } from "@/db/schema";
import type { OutboxEvent, OutboxStatus, PayloadValidationSummary, WriteEventInput } from "./types";
import { boundRetryDelayMs, decideRetry } from "./retry";
import { DEFAULT_OUTBOX_PAYLOAD_VERSION, outboxConfig } from "./config";
import { logOutboxEvent, truncateError } from "./metrics";

/** Same shape as `db`, scoped to one transaction — see db.transaction()'s callback param. */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function toEvent(row: typeof tlsOutboxEvents.$inferSelect): OutboxEvent {
  return row as unknown as OutboxEvent;
}

/**
 * Atomic outbox write. Pass the same `tx` you're using for the domain
 * mutation this event describes — e.g.:
 *
 *   await db.transaction(async (tx) => {
 *     const [job] = await tx.update(tlsCommerceJobs)...returning();
 *     await writeOutboxEvent(tx, { aggregateType: "commerce_job", aggregateId: job.id, eventType: "commerce_job.completed", payload: {...} });
 *   });
 *
 * so the event can never be written without the mutation committing (or
 * vice versa) — the two either both land or both roll back.
 *
 * Idempotent when `dedupeKey` is supplied: a repeat write with the same
 * (eventType, dedupeKey) is a no-op, returning the existing row.
 */
export async function writeOutboxEvent<TPayload = unknown>(
  tx: Tx,
  input: WriteEventInput<TPayload>,
): Promise<OutboxEvent<TPayload>> {
  if (input.dedupeKey) {
    const existing = await tx
      .select()
      .from(tlsOutboxEvents)
      .where(and(eq(tlsOutboxEvents.eventType, input.eventType), eq(tlsOutboxEvents.dedupeKey, input.dedupeKey)))
      .limit(1)
      .then((r) => r[0] ?? null);
    if (existing) return toEvent(existing) as OutboxEvent<TPayload>;
  }

  const rawPayload = (input.payload ?? {}) as Record<string, unknown>;
  const payloadToStore =
    typeof rawPayload === "object" && rawPayload !== null && !Array.isArray(rawPayload)
      ? {
          version: input.payloadVersion ?? (typeof rawPayload.version === "number" ? rawPayload.version : DEFAULT_OUTBOX_PAYLOAD_VERSION),
          ...rawPayload,
          ...(input.payloadVersion !== undefined ? { version: input.payloadVersion } : {}),
        }
      : rawPayload;

  const [row] = await tx
    .insert(tlsOutboxEvents)
    .values({
      aggregateType: input.aggregateType,
      aggregateId: input.aggregateId,
      eventType: input.eventType,
      payload: payloadToStore,
      maxAttempts: input.maxAttempts ?? outboxConfig.defaultMaxAttempts,
      dedupeKey: input.dedupeKey ?? null,
    })
    .returning();

  logOutboxEvent("outbox_event_written", { eventId: row.id, eventType: row.eventType, aggregateType: row.aggregateType });
  return toEvent(row) as OutboxEvent<TPayload>;
}

/**
 * Atomically claims up to `limit` due events, marking them leased.
 * `SELECT ... FOR UPDATE SKIP LOCKED` so concurrent dispatchers (multiple
 * instances, or an overlapping scheduler tick) never claim the same row.
 */
export async function leaseBatch(
  limit: number = outboxConfig.batchSize,
  workerId: string = outboxConfig.workerId,
  leaseDurationMs: number = outboxConfig.leaseDurationMs,
): Promise<OutboxEvent[]> {
  if (limit <= 0) return [];

  const leaseExpiresAt = sql`now() + (${leaseDurationMs}::text || ' milliseconds')::interval`;
  const result = await db.execute(sql`
    UPDATE ${tlsOutboxEvents}
    SET
      status = 'leased',
      "leaseId" = gen_random_uuid()::text,
      "leaseOwner" = ${workerId},
      "leaseExpiresAt" = ${leaseExpiresAt},
      attempts = attempts + 1,
      "updatedAt" = now()
    WHERE id IN (
      SELECT id FROM ${tlsOutboxEvents}
      WHERE status = 'pending'
        AND "runAt" <= now()
      ORDER BY "runAt" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${limit}
    )
    RETURNING *
  `);

  const rows = (result as unknown as { rows: (typeof tlsOutboxEvents.$inferSelect)[] }).rows ?? [];
  for (const row of rows) {
    logOutboxEvent("outbox_event_leased", { eventId: row.id, eventType: row.eventType, attempts: row.attempts, workerId });
  }
  return rows.map(toEvent);
}

/** Marks an unexpired lease dispatched. No-ops (returns null) if the lease was lost or expired. */
export async function ack(eventId: string, leaseId: string, schemaVersion?: number): Promise<OutboxEvent | null> {
  const [row] = await db
    .update(tlsOutboxEvents)
    .set({
      status: "dispatched",
      dispatchedAt: sql`now()`,
      leaseId: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      ...(schemaVersion !== undefined ? { schemaVersion } : {}),
    })
    .where(
      and(
        eq(tlsOutboxEvents.id, eventId),
        eq(tlsOutboxEvents.leaseId, leaseId),
        eq(tlsOutboxEvents.status, "leased"),
        gt(tlsOutboxEvents.leaseExpiresAt, sql`now()`),
      ),
    )
    .returning();
  if (!row) return null;
  logOutboxEvent("outbox_event_dispatched", { eventId, eventType: row.eventType, attempts: row.attempts });
  return toEvent(row);
}

/** Records a consumer failure and either reschedules (pending) or dead-letters. No-ops if the lease was lost. */
export async function fail(
  eventId: string,
  leaseId: string,
  error: unknown,
  opts?: { fatal?: boolean },
): Promise<OutboxEvent | null> {
  const current = await db
    .select()
    .from(tlsOutboxEvents)
    .where(and(eq(tlsOutboxEvents.id, eventId), eq(tlsOutboxEvents.leaseId, leaseId), eq(tlsOutboxEvents.status, "leased")))
    .limit(1)
    .then((r) => r[0] ?? null);
  if (!current) return null;

  const lastError = truncateError(error);
  const decision = opts?.fatal
    ? ({ action: "dead_letter" } as const)
    : decideRetry({ attempts: current.attempts, maxAttempts: current.maxAttempts });

  if (decision.action === "dead_letter") {
    const [row] = await db
      .update(tlsOutboxEvents)
      .set({ status: "dead_letter", lastError, leaseId: null, leaseOwner: null, leaseExpiresAt: null })
      .where(and(eq(tlsOutboxEvents.id, eventId), eq(tlsOutboxEvents.leaseId, leaseId), eq(tlsOutboxEvents.status, "leased")))
      .returning();
    if (!row) return null;
    logOutboxEvent("outbox_event_dead_letter", { eventId, eventType: row.eventType, attempts: row.attempts, maxAttempts: row.maxAttempts });
    return toEvent(row);
  }

  const delayMs = boundRetryDelayMs(decision.delayMs);
  const runAt = sql`now() + (${delayMs}::text || ' milliseconds')::interval`;
  const [row] = await db
    .update(tlsOutboxEvents)
    .set({ status: "pending", runAt, lastError, leaseId: null, leaseOwner: null, leaseExpiresAt: null, updatedAt: sql`now()` })
    .where(and(eq(tlsOutboxEvents.id, eventId), eq(tlsOutboxEvents.leaseId, leaseId), eq(tlsOutboxEvents.status, "leased")))
    .returning();
  if (!row) return null;
  logOutboxEvent("outbox_event_retry_scheduled", { eventId, eventType: row.eventType, attempts: row.attempts, delayMs });
  return toEvent(row);
}

/**
 * Quarantines a leased event whose payload violates its declared schema.
 * Terminal: the event is never leased again and is NOT eligible for the
 * dead-letter requeue action (retrying an invalid payload cannot succeed).
 * Persists the bounded validation summary and the schema version checked.
 * Lease-guarded: no-ops (returns null) if the lease was lost.
 */
export async function quarantine(
  eventId: string,
  leaseId: string,
  summary: PayloadValidationSummary,
): Promise<OutboxEvent | null> {
  const lastError = truncateError(
    `payload failed schema v${summary.schemaVersion} validation (${summary.issueCount} issue${summary.issueCount === 1 ? "" : "s"})`,
  );
  const [row] = await db
    .update(tlsOutboxEvents)
    .set({
      status: "quarantined",
      schemaVersion: summary.schemaVersion,
      validationSummary: summary as unknown as Record<string, unknown>,
      lastError,
      leaseId: null,
      leaseOwner: null,
      leaseExpiresAt: null,
    })
    .where(and(eq(tlsOutboxEvents.id, eventId), eq(tlsOutboxEvents.leaseId, leaseId), eq(tlsOutboxEvents.status, "leased")))
    .returning();
  if (!row) return null;
  logOutboxEvent("outbox_event_quarantined", {
    eventId,
    eventType: row.eventType,
    schemaVersion: summary.schemaVersion,
    issueCount: summary.issueCount,
  });
  return toEvent(row);
}

/**
 * Releases a prematurely-leased event back to pending for a bounded relative
 * duration without consuming an attempt. Used when the dispatcher's monotonic
 * retry guard detects that a backward system-clock jump made a backed-off
 * event appear due early. No-ops (returns null) if the lease was lost.
 */
export async function deferRetry(eventId: string, leaseId: string, delayMs: number): Promise<OutboxEvent | null> {
  const boundedDelayMs = boundRetryDelayMs(delayMs);
  const runAt = sql`now() + (${boundedDelayMs}::text || ' milliseconds')::interval`;
  const [row] = await db
    .update(tlsOutboxEvents)
    .set({
      status: "pending",
      runAt,
      attempts: sql`GREATEST(${tlsOutboxEvents.attempts} - 1, 0)`,
      leaseId: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: sql`now()`,
    })
    .where(and(eq(tlsOutboxEvents.id, eventId), eq(tlsOutboxEvents.leaseId, leaseId), eq(tlsOutboxEvents.status, "leased")))
    .returning();
  if (!row) return null;
  logOutboxEvent("outbox_event_retry_scheduled", { eventId, eventType: row.eventType, attempts: row.attempts, delayMs: boundedDelayMs });
  return toEvent(row);
}

/** Admin action: requeue a dead_letter event (resets attempts, clears lastError, runAt = now, preserves original failure identity via originalEventId). */
export async function requeue(eventId: string): Promise<OutboxEvent | null> {
  const [row] = await db
    .update(tlsOutboxEvents)
    .set({
      status: "pending",
      attempts: 0,
      lastError: null,
      runAt: sql`now()`,
      originalEventId: sql`COALESCE(${tlsOutboxEvents.originalEventId}, ${tlsOutboxEvents.id})`,
    })
    .where(and(eq(tlsOutboxEvents.id, eventId), eq(tlsOutboxEvents.status, "dead_letter")))
    .returning();
  return row ? toEvent(row) : null;
}

/**
 * Recovers events whose dispatcher died mid-lease. No separate
 * crash-recovery path exists beyond this — it's what makes leasing safe
 * across multiple instances. Call on every dispatchOnce().
 */
export async function reapExpiredLeases(): Promise<{ requeued: number; deadLettered: number }> {
  const requeuedRows = await db
    .update(tlsOutboxEvents)
    .set({ status: "pending", leaseId: null, leaseOwner: null, leaseExpiresAt: null, lastError: "lease expired (dispatcher died mid-lease)" })
    .where(
      and(
        eq(tlsOutboxEvents.status, "leased"),
        isNotNull(tlsOutboxEvents.leaseExpiresAt),
        lt(tlsOutboxEvents.leaseExpiresAt, sql`now()`),
        sql`${tlsOutboxEvents.attempts} < ${tlsOutboxEvents.maxAttempts}`,
      ),
    )
    .returning({ id: tlsOutboxEvents.id, eventType: tlsOutboxEvents.eventType });

  const deadLetteredRows = await db
    .update(tlsOutboxEvents)
    .set({ status: "dead_letter", leaseId: null, leaseOwner: null, leaseExpiresAt: null, lastError: "lease expired and max attempts reached" })
    .where(
      and(
        eq(tlsOutboxEvents.status, "leased"),
        isNotNull(tlsOutboxEvents.leaseExpiresAt),
        lt(tlsOutboxEvents.leaseExpiresAt, sql`now()`),
        sql`${tlsOutboxEvents.attempts} >= ${tlsOutboxEvents.maxAttempts}`,
      ),
    )
    .returning({ id: tlsOutboxEvents.id, eventType: tlsOutboxEvents.eventType });

  for (const row of requeuedRows) logOutboxEvent("outbox_lease_reaped", { eventId: row.id, eventType: row.eventType });
  for (const row of deadLetteredRows) logOutboxEvent("outbox_event_dead_letter", { eventId: row.id, eventType: row.eventType });

  return { requeued: requeuedRows.length, deadLettered: deadLetteredRows.length };
}

/** Retention: deletes dispatched events older than `retentionDays`. Dead-lettered events are kept (need operator attention). */
export async function pruneDispatched(retentionDays: number = outboxConfig.retentionDays): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const rows = await db
    .delete(tlsOutboxEvents)
    .where(and(eq(tlsOutboxEvents.status, "dispatched"), lt(tlsOutboxEvents.dispatchedAt, cutoff)))
    .returning({ id: tlsOutboxEvents.id });
  if (rows.length > 0) logOutboxEvent("outbox_events_pruned", { count: rows.length, retentionDays });
  return rows.length;
}

/** Admin preview: reports candidate counts and oldest retained timestamp for pruning. */
export async function previewPruneDispatched(retentionDays: number = outboxConfig.retentionDays): Promise<{ count: number; oldestRetainedTimestamp: Date | null }> {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

  const result = await db
    .select({ count: count(), oldest: sql<string | Date | null>`min(${tlsOutboxEvents.dispatchedAt})` })
    .from(tlsOutboxEvents)
    .where(and(eq(tlsOutboxEvents.status, "dispatched"), lt(tlsOutboxEvents.dispatchedAt, cutoff)));

  const row = result[0];
  return {
    count: Number(row.count),
    oldestRetainedTimestamp: row.oldest ? new Date(row.oldest) : null,
  };
}

// ─── Admin inspection ──────────────────────────────────────────────

export interface ListEventsFilter {
  status?: OutboxStatus;
  eventType?: string;
  cursor?: string;
  limit?: number;
}

export async function listEvents(filter: ListEventsFilter = {}): Promise<{ events: OutboxEvent[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  const conditions = [];
  if (filter.status) conditions.push(eq(tlsOutboxEvents.status, filter.status));
  if (filter.eventType) conditions.push(eq(tlsOutboxEvents.eventType, filter.eventType));
  if (filter.cursor) conditions.push(lt(tlsOutboxEvents.createdAt, new Date(filter.cursor)));

  const rows = await db
    .select()
    .from(tlsOutboxEvents)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(tlsOutboxEvents.createdAt))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? page[page.length - 1]?.createdAt.toISOString() ?? null : null;
  return { events: page.map(toEvent), nextCursor };
}

export async function getEvent(eventId: string): Promise<OutboxEvent | null> {
  const row = await db.select().from(tlsOutboxEvents).where(eq(tlsOutboxEvents.id, eventId)).limit(1).then((r) => r[0] ?? null);
  return row ? toEvent(row) : null;
}

// ─── Consumer lag diagnostics ──────────────────────────────────────────────

/**
 * Per-consumer lag stats returned by getLagDiagnostics.
 *
 * "consumer" here is the registered eventType string — it identifies the
 * logical consumer bucket without exposing event IDs or payload content.
 */
export interface ConsumerLagStats {
  /** The eventType that identifies this consumer. */
  eventType: string;
  /** Total pending (not yet leased) events for this eventType. */
  pendingCount: number;
  /**
   * Age in milliseconds of the oldest pending event (runAt relative to now).
   * null when pendingCount is 0.
   */
  oldestPendingAgeMs: number | null;
}

/** Overall lag diagnostics snapshot. */
export interface LagDiagnostics {
  /** Total pending events across all consumers. */
  totalPending: number;
  /**
   * Age in milliseconds of the single oldest pending event across all consumers.
   * null when there are no pending events.
   */
  oldestPendingAgeMs: number | null;
  /** Per-eventType breakdown, sorted by pendingCount descending. */
  byConsumer: ConsumerLagStats[];
}

/**
 * Report oldest pending age and bounded counts per known consumer (eventType).
 *
 * Uses aggregate SQL — never reads event IDs or payload data as metric labels,
 * so the diagnostics surface is safe to log and expose via an operator endpoint.
 *
 * @param maxConsumers  Cap on how many distinct eventTypes are returned (default 50).
 *                      Prevents unbounded result sets when many event types exist.
 */
export async function getLagDiagnostics(maxConsumers = 50): Promise<LagDiagnostics> {
  // One query: group pending events by eventType, aggregate count + min(runAt).
  // "pending" covers both status=pending and any that have never been leased.
  const rows = await db
    .select({
      eventType: tlsOutboxEvents.eventType,
      pendingCount: count(),
      oldestRunAt: sql<string>`min(${tlsOutboxEvents.runAt})`,
    })
    .from(tlsOutboxEvents)
    .where(eq(tlsOutboxEvents.status, "pending"))
    .groupBy(tlsOutboxEvents.eventType)
    .orderBy(desc(count()), tlsOutboxEvents.eventType)
    .limit(maxConsumers);

  const now = Date.now();

  const byConsumer: ConsumerLagStats[] = rows.map((r) => {
    const pendingCount = Number(r.pendingCount);
    const oldestRunAt = r.oldestRunAt ? new Date(r.oldestRunAt).getTime() : null;
    const oldestPendingAgeMs =
      oldestRunAt !== null ? Math.max(0, now - oldestRunAt) : null;
    return { eventType: r.eventType, pendingCount, oldestPendingAgeMs };
  });

  const totalPending = byConsumer.reduce((sum, c) => sum + c.pendingCount, 0);
  const oldestPendingAgeMs =
    byConsumer.length > 0
      ? Math.max(...byConsumer.map((c) => c.oldestPendingAgeMs ?? 0))
      : null;

  return { totalPending, oldestPendingAgeMs, byConsumer };
}

/**
 * Dead-letter backlog grouped by eventType (largest first), for the
 * operator dead-letter view. Counts only; never reads payloads.
 */
export async function summarizeDeadLetters(): Promise<{ total: number; byEventType: { eventType: string; count: number }[] }> {
  const rows = await db
    .select({ eventType: tlsOutboxEvents.eventType, count: count() })
    .from(tlsOutboxEvents)
    .where(eq(tlsOutboxEvents.status, "dead_letter"))
    .groupBy(tlsOutboxEvents.eventType)
    .orderBy(desc(count()), tlsOutboxEvents.eventType);

  const byEventType = rows.map((r) => ({ eventType: r.eventType, count: Number(r.count) }));
  return { total: byEventType.reduce((sum, r) => sum + r.count, 0), byEventType };
}
