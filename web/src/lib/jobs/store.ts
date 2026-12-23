import { and, asc, desc, eq, gt, inArray, isNotNull, lt, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { tlsJobs, tlsJobAttempts } from "@/db/schema";
import type {
  AttemptTerminalReason,
  BulkRetryCandidate,
  BulkRetryExcluded,
  BulkRetryExecutionResult,
  BulkRetryFilter,
  BulkRetryPreview,
  BulkRetryReason,
  BulkRetrySelection,
  BulkRetrySkippedItem,
  EnqueueOptions,
  ExtendLeaseResult,
  JobAttemptRecord,
  JobRecord,
  JobStatus,
  LeaseFence,
  RetryClass,
} from "./types";
import { decideRetry, getRetryAfterMs } from "./retry";
import { jobsConfig } from "./config";
import { boundError, boundResult, logJobEvent, truncateError } from "./metrics";

/** Typed result returned when cancellation races with completion. */
export class CancellationConflictError extends Error {
  readonly code = "CANCELLATION_CONFLICT" as const;
  constructor(readonly jobId: string) {
    super(`cancellation conflict: job ${jobId} already completed`);
    this.name = "CancellationConflictError";
  }
}

/**
 * Thrown when a worker attempts to apply a result-side effect after its lease
 * has been replaced by a newer generation or otherwise lost.
 */
export class StaleLeaseError extends Error {
  readonly code = "STALE_LEASE" as const;
  readonly jobId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;

  constructor(fence: LeaseFence, message?: string) {
    super(
      message ??
        `Lease fence rejected for job "${fence.jobId}" (generation ${fence.leaseGeneration}): lease was replaced or lost`,
    );
    this.name = "StaleLeaseError";
    this.jobId = fence.jobId;
    this.leaseId = fence.leaseId;
    this.leaseGeneration = fence.leaseGeneration;
  }
}

function leaseWhere(jobId: string, leaseId: string, leaseGeneration?: number) {
  const conditions = [
    eq(tlsJobs.id, jobId),
    eq(tlsJobs.leaseId, leaseId),
    eq(tlsJobs.status, "leased"),
  ];
  if (leaseGeneration !== undefined) {
    conditions.push(eq(tlsJobs.leaseGeneration, leaseGeneration));
  }
  return and(...conditions);
}

function toRecord(row: typeof tlsJobs.$inferSelect): JobRecord {
  return row as unknown as JobRecord;
}

function toAttemptRecord(row: typeof tlsJobAttempts.$inferSelect): JobAttemptRecord {
  return row as unknown as JobAttemptRecord;
}

/**
 * Appends an immutable attempt record to `tls_job_attempts`.
 * Safely catches errors so attempt recording never crashes the main state transition.
 */
export async function recordAttempt(data: {
  jobId: string;
  attemptNumber: number;
  workerId?: string | null;
  leaseId?: string | null;
  startedAt?: Date;
  completedAt?: Date | null;
  durationMs?: number | null;
  terminalReason: AttemptTerminalReason;
  error?: unknown;
}): Promise<JobAttemptRecord | null> {
  try {
    const errorString = data.error !== undefined && data.error !== null ? truncateError(data.error) : null;
    const [row] = await db
      .insert(tlsJobAttempts)
      .values({
        jobId: data.jobId,
        attemptNumber: data.attemptNumber,
        workerId: data.workerId ?? null,
        leaseId: data.leaseId ?? null,
        startedAt: data.startedAt ?? new Date(),
        completedAt: data.completedAt ?? new Date(),
        durationMs: data.durationMs ?? null,
        terminalReason: data.terminalReason,
        error: errorString,
      })
      .returning();
    return row ? toAttemptRecord(row) : null;
  } catch (err) {
    // If an attempt record insert fails, log warning but don't break the caller
    console.warn("[jobs:recordAttempt] failed to record attempt", err);
    return null;
  }
}

/**
 * Gets immutable execution attempt history for a job ordered by attemptNumber.
 */
export async function getJobAttempts(jobId: string): Promise<JobAttemptRecord[]> {
  const rows = await db
    .select()
    .from(tlsJobAttempts)
    .where(eq(tlsJobAttempts.jobId, jobId))
    .orderBy(asc(tlsJobAttempts.attemptNumber), asc(tlsJobAttempts.createdAt));
  return rows.map(toAttemptRecord);
}

/**
 * Enqueue a job. Idempotent when `idempotencyKey` is supplied: a repeat
 * enqueue with the same (queue, idempotencyKey) is a no-op that returns the
 * existing row rather than erroring, so callers on an at-least-once delivery
 * path (e.g. a webhook retry) don't create duplicate work.
 */
export async function enqueue<TPayload = unknown>(
  queue: string,
  payload: TPayload,
  opts: EnqueueOptions = {},
): Promise<JobRecord<TPayload>> {
  const runAt = new Date(Date.now() + (opts.delayMs ?? 0));

  if (opts.idempotencyKey) {
    const existing = await db
      .select()
      .from(tlsJobs)
      .where(and(eq(tlsJobs.queue, queue), eq(tlsJobs.idempotencyKey, opts.idempotencyKey)))
      .limit(1)
      .then((r) => r[0] ?? null);
    if (existing) return toRecord(existing) as JobRecord<TPayload>;
  }

  const [row] = await db
    .insert(tlsJobs)
    .values({
      queue,
      payload: (payload ?? {}) as Record<string, unknown>,
      runAt,
      priority: opts.priority ?? 0,
      maxAttempts: opts.maxAttempts ?? jobsConfig.defaultMaxAttempts,
      retryClass: opts.retryClass ?? "transient",
      idempotencyKey: opts.idempotencyKey ?? null,
    })
    .returning();

  logJobEvent("job_enqueued", { jobId: row.id, queue });
  return toRecord(row) as JobRecord<TPayload>;
}

/**
 * Atomically claims up to `limit` due jobs for `queues` and marks them
 * leased. Uses `FOR UPDATE SKIP LOCKED` so concurrent callers (multiple
 * instances draining the same table) never claim the same row — this is
 * the only query in the module that needs raw SQL, since drizzle's query
 * builder doesn't expose SKIP LOCKED.
 *
 * When `fairBatchPerQueue` is > 0 the batch is assembled by claiming at most
 * that many jobs per queue in priority/runAt order, then stopping once the
 * global `limit` is reached. This bounds any single queue's share of a drain
 * batch so a high-volume queue cannot starve lower-volume ones.
 */
export async function leaseBatch(
  queues: string[],
  limit: number = jobsConfig.batchSize,
  workerId: string = jobsConfig.workerId,
  leaseDurationMs: number = jobsConfig.leaseDurationMs,
  fairBatchPerQueue: number = jobsConfig.fairBatchPerQueue,
): Promise<JobRecord[]> {
  if (queues.length === 0 || limit <= 0) return [];

  const leaseExpiresAt = sql`now() + (${leaseDurationMs}::text || ' milliseconds')::interval`;

  // ── Fair-share path ──────────────────────────────────────────────────────
  // When fairBatchPerQueue > 0, claim up to fairBatchPerQueue rows from each
  // queue in turn (preserving priority DESC, runAt ASC within each queue) and
  // stop once we have reached the global limit. We iterate queues in stable
  // registration order so relative queue priority is consistent across ticks.
  if (fairBatchPerQueue > 0) {
    const perQueue = Math.min(fairBatchPerQueue, limit);
    const allRows: (typeof tlsJobs.$inferSelect)[] = [];

    for (const queue of queues) {
      if (allRows.length >= limit) break;
      const remaining = limit - allRows.length;
      const take = Math.min(perQueue, remaining);

      const result = await db.execute(sql`
        UPDATE ${tlsJobs}
        SET
          status = 'leased',
          "leaseId" = gen_random_uuid()::text,
          "leaseOwner" = ${workerId},
          "leaseExpiresAt" = ${leaseExpiresAt},
          "heartbeatAt" = now(),
          attempts = attempts + 1,
          "updatedAt" = now()
        WHERE id IN (
          SELECT id FROM ${tlsJobs}
          WHERE status = 'pending'
            AND queue = ${queue}
            AND "runAt" <= now()
          ORDER BY priority DESC, "runAt" ASC
          FOR UPDATE SKIP LOCKED
          LIMIT ${take}
        )
        RETURNING *
      `);
      const rows = (result as unknown as { rows: (typeof tlsJobs.$inferSelect)[] }).rows ?? [];
      allRows.push(...rows);
    }

    for (const row of allRows) {
      logJobEvent("job_leased", { jobId: row.id, queue: row.queue, attempts: row.attempts, workerId });
    }
    return allRows.map(toRecord);
  }

  // ── Default path (no per-queue cap) ──────────────────────────────────────
  const result = await db.execute(sql`
    UPDATE ${tlsJobs}
    SET
      status = 'leased',
      "leaseId" = gen_random_uuid()::text,
      "leaseGeneration" = "leaseGeneration" + 1,
      "leaseOwner" = ${workerId},
      "leaseExpiresAt" = ${leaseExpiresAt},
      "heartbeatAt" = now(),
      attempts = attempts + 1,
      "updatedAt" = now()
    WHERE id IN (
      SELECT id FROM ${tlsJobs}
      WHERE status = 'pending'
        AND ${inArray(tlsJobs.queue, queues)}
        AND "runAt" <= now()
      ORDER BY priority DESC, "runAt" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${limit}
    )
    RETURNING *
  `);

  const rows = (result as unknown as { rows: (typeof tlsJobs.$inferSelect)[] }).rows ?? [];
  for (const row of rows) {
    logJobEvent("job_leased", {
      jobId: row.id,
      queue: row.queue,
      attempts: row.attempts,
      workerId,
      leaseGeneration: row.leaseGeneration,
    });
  }
  return rows.map(toRecord);
}

/**
 * Extends a held lease and reports cooperative-cancellation state. Returns
 * `ok: false` when the lease no longer belongs to this worker (already
 * completed, reaped and re-leased elsewhere, or its lease deadline has
 * elapsed) — the caller must stop processing immediately to avoid duplicate
 * side effects racing another worker.
 *
 * Heartbeats arriving after `leaseExpiresAt` has elapsed are rejected without
 * mutating the row, leaving expired ownership eligible for reapExpiredLeases().
 *
 * Validates extension limits (`0 < leaseDurationMs <= maxLeaseExtensionMs` and
 * `<= maxLeaseHorizonMs`), preserves a longer existing `leaseExpiresAt` using
 * `GREATEST("leaseExpiresAt", ...)` so a heartbeat never shortens a previously
 * extended lease, and requires the lease to be currently unexpired.
 */
export async function heartbeat(
  jobId: string,
  leaseId: string,
  leaseDurationMs: number = jobsConfig.leaseDurationMs,
  leaseGeneration?: number,
): Promise<{ ok: boolean; cancelled: boolean }> {
  if (
    !Number.isFinite(leaseDurationMs) ||
    leaseDurationMs <= 0 ||
    leaseDurationMs > jobsConfig.maxLeaseExtensionMs ||
    leaseDurationMs > jobsConfig.maxLeaseHorizonMs
  ) {
    return { ok: false, cancelled: false };
  }

  const candidateExpiresAt = sql`now() + (${leaseDurationMs}::text || ' milliseconds')::interval`;
  const leaseExpiresAt = sql`GREATEST(${tlsJobs.leaseExpiresAt}, ${candidateExpiresAt})`;
  const [row] = await db
    .update(tlsJobs)
    .set({ leaseExpiresAt, heartbeatAt: sql`now()` })
    .where(
      and(
        eq(tlsJobs.id, jobId),
        eq(tlsJobs.leaseId, leaseId),
        eq(tlsJobs.status, "leased"),
        isNotNull(tlsJobs.leaseExpiresAt),
        gt(tlsJobs.leaseExpiresAt, sql`now()`),
        ...(leaseGeneration !== undefined ? [eq(tlsJobs.leaseGeneration, leaseGeneration)] : []),
      ),
    )
    .returning({ cancelRequested: tlsJobs.cancelRequested, queue: tlsJobs.queue });

  if (!row) return { ok: false, cancelled: false };
  logJobEvent("job_heartbeat", { jobId, queue: row.queue, leaseGeneration });
  return { ok: true, cancelled: row.cancelRequested };
}

export interface ExtendLeaseOptions {
  maxExtensionMs?: number;
  maxHorizonMs?: number;
  now?: Date;
}

/**
 * Additively extends a held lease by `extensionMs` after validating the
 * request against extension limits, current expiry, and job state.
 *
 * Rejects contradictory requests (non-positive or non-finite duration,
 * exceeding per-request `maxExtensionMs` or absolute `maxHorizonMs` from now,
 * non-leased job state, cooperative `cancelRequested`, missing or expired
 * `leaseExpiresAt`, or mismatched `leaseId`) without modifying or dropping
 * the held lease.
 */
export async function extendLease(
  jobId: string,
  leaseId: string,
  extensionMs: number,
  opts: ExtendLeaseOptions = {},
): Promise<ExtendLeaseResult> {
  const maxExtensionMs = opts.maxExtensionMs ?? jobsConfig.maxLeaseExtensionMs;
  const maxHorizonMs = opts.maxHorizonMs ?? jobsConfig.maxLeaseHorizonMs;

  if (!Number.isFinite(extensionMs) || extensionMs <= 0) {
    return {
      ok: false,
      cancelled: false,
      leaseExpiresAt: null,
      reason: "invalid_duration",
    };
  }

  if (extensionMs > maxExtensionMs) {
    return {
      ok: false,
      cancelled: false,
      leaseExpiresAt: null,
      reason: "exceeds_max_extension",
    };
  }

  const now = opts.now ?? new Date();
  const current = await db
    .select()
    .from(tlsJobs)
    .where(eq(tlsJobs.id, jobId))
    .limit(1)
    .then((r) => r[0] ?? null);

  if (!current) {
    return {
      ok: false,
      cancelled: false,
      leaseExpiresAt: null,
      reason: "not_found",
    };
  }

  const currentExpiry = current.leaseExpiresAt ? new Date(current.leaseExpiresAt) : null;

  if (current.status !== "leased") {
    logJobEvent("job_lease_extension_rejected", {
      jobId,
      queue: current.queue,
      reason: "invalid_job_state",
    });
    return {
      ok: false,
      cancelled: Boolean(current.cancelRequested),
      leaseExpiresAt: currentExpiry,
      reason: "invalid_job_state",
    };
  }

  if (!current.leaseId || current.leaseId !== leaseId) {
    logJobEvent("job_lease_extension_rejected", {
      jobId,
      queue: current.queue,
      reason: "lease_mismatch",
    });
    return {
      ok: false,
      cancelled: Boolean(current.cancelRequested),
      leaseExpiresAt: currentExpiry,
      reason: "lease_mismatch",
    };
  }

  if (!currentExpiry || !Number.isFinite(currentExpiry.getTime())) {
    logJobEvent("job_lease_extension_rejected", {
      jobId,
      queue: current.queue,
      reason: "no_active_lease",
    });
    return {
      ok: false,
      cancelled: Boolean(current.cancelRequested),
      leaseExpiresAt: null,
      reason: "no_active_lease",
    };
  }

  if (currentExpiry.getTime() <= now.getTime()) {
    logJobEvent("job_lease_extension_rejected", {
      jobId,
      queue: current.queue,
      reason: "lease_expired",
    });
    return {
      ok: false,
      cancelled: Boolean(current.cancelRequested),
      leaseExpiresAt: currentExpiry,
      reason: "lease_expired",
    };
  }

  if (current.cancelRequested) {
    logJobEvent("job_lease_extension_rejected", {
      jobId,
      queue: current.queue,
      reason: "cancellation_requested",
    });
    return {
      ok: false,
      cancelled: true,
      leaseExpiresAt: currentExpiry,
      reason: "cancellation_requested",
    };
  }

  const newExpiry = new Date(currentExpiry.getTime() + extensionMs);
  if (newExpiry.getTime() <= currentExpiry.getTime()) {
    logJobEvent("job_lease_extension_rejected", {
      jobId,
      queue: current.queue,
      reason: "would_shorten_lease",
    });
    return {
      ok: false,
      cancelled: false,
      leaseExpiresAt: currentExpiry,
      reason: "would_shorten_lease",
    };
  }

  const horizon = new Date(now.getTime() + maxHorizonMs);
  if (newExpiry.getTime() > horizon.getTime()) {
    logJobEvent("job_lease_extension_rejected", {
      jobId,
      queue: current.queue,
      reason: "exceeds_max_horizon",
    });
    return {
      ok: false,
      cancelled: false,
      leaseExpiresAt: currentExpiry,
      reason: "exceeds_max_horizon",
    };
  }

  const [updated] = await db
    .update(tlsJobs)
    .set({
      leaseExpiresAt: newExpiry,
      heartbeatAt: sql`now()`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(tlsJobs.id, jobId),
        eq(tlsJobs.leaseId, leaseId),
        eq(tlsJobs.status, "leased"),
        eq(tlsJobs.cancelRequested, false),
        isNotNull(tlsJobs.leaseExpiresAt),
        gt(tlsJobs.leaseExpiresAt, now),
        lt(tlsJobs.leaseExpiresAt, newExpiry),
      ),
    )
    .returning({
      leaseExpiresAt: tlsJobs.leaseExpiresAt,
      cancelRequested: tlsJobs.cancelRequested,
      queue: tlsJobs.queue,
    });

  if (!updated) {
    logJobEvent("job_lease_extension_rejected", {
      jobId,
      queue: current.queue,
      reason: "lease_mismatch",
    });
    return {
      ok: false,
      cancelled: false,
      leaseExpiresAt: currentExpiry,
      reason: "lease_mismatch",
    };
  }

  logJobEvent("job_lease_extended", {
    jobId,
    queue: updated.queue,
    durationMs: extensionMs,
  });
  return {
    ok: true,
    cancelled: Boolean(updated.cancelRequested),
    leaseExpiresAt: updated.leaseExpiresAt ? new Date(updated.leaseExpiresAt) : newExpiry,
  };
}

/**
 * Verifies that the supplied lease fence (jobId, leaseId, monotonic
 * leaseGeneration) is still the active lease in the database.
 */
export async function verifyLease(fence: LeaseFence): Promise<boolean> {
  const row = await db
    .select({ id: tlsJobs.id })
    .from(tlsJobs)
    .where(leaseWhere(fence.jobId, fence.leaseId, fence.leaseGeneration))
    .limit(1)
    .then((r) => r[0] ?? null);
  return row !== null;
}

/**
 * Guards a result-side effect with monotonic lease-generation fencing.
 * Rejects the effect with `StaleLeaseError` if the worker's lease has been
 * replaced or lost, preventing stale workers from applying side effects.
 */
export async function withLeaseFence<T>(
  fence: LeaseFence,
  effect: (fence: LeaseFence) => Promise<T>,
  queue: string = "unknown",
): Promise<T> {
  const valid = await verifyLease(fence);
  if (!valid) {
    logJobEvent("job_lease_fenced", {
      jobId: fence.jobId,
      queue,
      leaseGeneration: fence.leaseGeneration,
    });
    throw new StaleLeaseError(fence);
  }
  return effect(fence);
}

/**
 * Marks a leased job completed. Bounds oversized or unserializable results
 * independently of errors. Rejects (returns null) if the lease or generation
 * was replaced.
 */
export async function complete(
  jobId: string,
  leaseId: string,
  result: unknown,
  durationMs?: number,
  leaseGeneration?: number,
): Promise<JobRecord | null> {
  const bounded = boundResult(result, jobsConfig.maxResultBytes);
  const [row] = await db
    .update(tlsJobs)
    .set({
      status: "completed",
      result: (bounded.value ?? null) as Record<string, unknown> | null,
      completedAt: sql`now()`,
      leaseId: null,
      leaseOwner: null,
      leaseExpiresAt: null,
    })
    .where(leaseWhere(jobId, leaseId, leaseGeneration))
    .returning();

  if (!row) {
    logJobEvent("job_lease_fenced", { jobId, queue: "unknown", leaseGeneration });
    return null;
  }
  if (bounded.truncated) {
    logJobEvent("job_result_truncated", {
      jobId,
      queue: row.queue,
      attempts: row.attempts,
      reason: bounded.reason,
      actualBytes: bounded.actualBytes,
      maxBytes: bounded.maxBytes,
    });
  }
  logJobEvent("job_completed", {
    jobId,
    queue: row.queue,
    attempts: row.attempts,
    durationMs,
    leaseGeneration: row.leaseGeneration,
  });
  return toRecord(row);
}

/**
 * Records a handler failure and applies the retry policy: either reschedule
 * (status back to pending, runAt pushed out by the backoff delay) or move
 * to dead_letter once the retry class/attempt ceiling says to stop.
 * Bounds `lastError` independently of `result`. Rejects (returns null) if the lease or generation was replaced.
 */
export async function fail(
  jobId: string,
  leaseId: string,
  error: unknown,
  durationMs?: number,
  leaseGeneration?: number,
): Promise<JobRecord | null> {
  const current = await db
    .select()
    .from(tlsJobs)
    .where(leaseWhere(jobId, leaseId, leaseGeneration))
    .limit(1)
    .then((r) => r[0] ?? null);

  if (!current) {
    logJobEvent("job_lease_fenced", { jobId, queue: "unknown", leaseGeneration });
    return null;
  }

  const boundedErr = boundError(error, jobsConfig.maxErrorBytes);
  const lastError = boundedErr.value;
  if (boundedErr.truncated) {
    logJobEvent("job_error_truncated", {
      jobId,
      queue: current.queue,
      attempts: current.attempts,
      actualBytes: boundedErr.actualBytes,
      maxBytes: boundedErr.maxBytes,
    });
  }
  const decision = decideRetry({
    retryClass: current.retryClass as RetryClass,
    attempts: current.attempts,
    maxAttempts: current.maxAttempts,
    retryAfterMs: getRetryAfterMs(error),
  });

  if (decision.action === "dead_letter") {
    const [row] = await db
      .update(tlsJobs)
      .set({ status: "dead_letter", lastError, leaseId: null, leaseOwner: null, leaseExpiresAt: null })
      .where(leaseWhere(jobId, leaseId, leaseGeneration))
      .returning();
    if (!row) {
      logJobEvent("job_lease_fenced", { jobId, queue: current.queue, leaseGeneration });
      return null;
    }

    await recordAttempt({
      jobId: row.id,
      attemptNumber: row.attempts,
      workerId: current.leaseOwner,
      leaseId,
      durationMs,
      terminalReason: "dead_letter",
      error: lastError,
    });

    logJobEvent("job_dead_letter", { jobId, queue: row.queue, attempts: row.attempts, maxAttempts: row.maxAttempts, durationMs, leaseGeneration: row.leaseGeneration });
    return toRecord(row);
  }

  const runAt = new Date(Date.now() + decision.delayMs);
  const [row] = await db
    .update(tlsJobs)
    .set({ status: "pending", runAt, lastError, leaseId: null, leaseOwner: null, leaseExpiresAt: null })
    .where(leaseWhere(jobId, leaseId, leaseGeneration))
    .returning();
  if (!row) {
    logJobEvent("job_lease_fenced", { jobId, queue: current.queue, leaseGeneration });
    return null;
  }

  await recordAttempt({
    jobId: row.id,
    attemptNumber: row.attempts,
    workerId: current.leaseOwner,
    leaseId,
    durationMs,
    terminalReason: "retry_scheduled",
    error: lastError,
  });

  logJobEvent("job_retry_scheduled", { jobId, queue: row.queue, attempts: row.attempts, delayMs: decision.delayMs, durationMs, leaseGeneration: row.leaseGeneration });
  return toRecord(row);
}

/**
 * Releases a lease back to pending without consuming a retry attempt or
 * recording an error. Used by graceful shutdown to return in-flight jobs to
 * the pool immediately instead of waiting out the full lease timeout.
 */
export async function release(
  jobId: string,
  leaseId: string,
  leaseGeneration?: number,
): Promise<JobRecord | null> {
  const [row] = await db
    .update(tlsJobs)
    .set({ status: "pending", leaseId: null, leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null })
    .where(leaseWhere(jobId, leaseId, leaseGeneration))
    .returning();
  return row ? toRecord(row) : null;
}

/**
 * Requests cooperative cancellation. A pending job is cancelled immediately
 * (nothing is running yet); a leased job is flagged and relies on the
 * handler observing `cancelRequested` via its next heartbeat() call.
 *
 * Throws `CancellationConflictError` when the job already completed, so a
 * cancellation that raced with completion is never reported as successful.
 */
export async function requestCancel(jobId: string): Promise<JobRecord | null> {
  const [pendingRow] = await db
    .update(tlsJobs)
    .set({ status: "cancelled", cancelRequested: true })
    .where(and(eq(tlsJobs.id, jobId), eq(tlsJobs.status, "pending")))
    .returning();
  if (pendingRow) {
    logJobEvent("job_cancelled", { jobId, queue: pendingRow.queue });
    return toRecord(pendingRow);
  }

  const [leasedRow] = await db
    .update(tlsJobs)
    .set({ cancelRequested: true })
    .where(and(eq(tlsJobs.id, jobId), eq(tlsJobs.status, "leased")))
    .returning();
  if (leasedRow) return toRecord(leasedRow);

  // A conditional probe: if the job has already completed, the cancellation
  // raced with completion and must not be reported as successful.
  const finished = await db
    .select({ status: tlsJobs.status })
    .from(tlsJobs)
    .where(eq(tlsJobs.id, jobId))
    .limit(1)
    .then((r) => r[0] ?? null);
  if (finished?.status === "completed") {
    throw new CancellationConflictError(jobId);
  }
  return null;
}

/**
 * Requeues a dead_letter (or cancelled) job for another attempt: resets
 * attempts/lastError and clears runAt back to now. Used by the admin
 * "retry" action.
 */
export async function requeue(jobId: string): Promise<JobRecord | null> {
  const [row] = await db
    .update(tlsJobs)
    .set({
      status: "pending",
      attempts: 0,
      lastError: null,
      cancelRequested: false,
      runAt: sql`now()`,
    })
    .where(and(eq(tlsJobs.id, jobId), sql`${tlsJobs.status} IN ('dead_letter', 'cancelled')`))
    .returning();
  return row ? toRecord(row) : null;
}

/**
 * Recovers jobs whose worker died mid-lease (process crash, OOM kill,
 * network partition) — the lease simply expired without a heartbeat.
 * Jobs with attempts remaining go back to pending; jobs that already
 * exhausted their retry budget go straight to dead_letter. Call this
 * periodically (runOnce() does it on every batch) — no other crash-recovery
 * path exists, which is what makes leasing safe across multiple instances.
 */
export async function reapExpiredLeases(): Promise<{ requeued: number; deadLettered: number }> {
  const requeuedRows = await db
    .update(tlsJobs)
    .set({ status: "pending", leaseId: null, leaseOwner: null, leaseExpiresAt: null, lastError: "lease expired (worker did not heartbeat)" })
    .where(
      and(
        eq(tlsJobs.status, "leased"),
        isNotNull(tlsJobs.leaseExpiresAt),
        lt(tlsJobs.leaseExpiresAt, sql`now()`),
        sql`${tlsJobs.attempts} < ${tlsJobs.maxAttempts}`,
      ),
    )
    .returning({ id: tlsJobs.id, queue: tlsJobs.queue });

  const deadLetteredRows = await db
    .update(tlsJobs)
    .set({
      status: "dead_letter",
      leaseId: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: "lease expired and max attempts reached (worker did not heartbeat)",
    })
    .where(
      and(
        eq(tlsJobs.status, "leased"),
        isNotNull(tlsJobs.leaseExpiresAt),
        lt(tlsJobs.leaseExpiresAt, sql`now()`),
        sql`${tlsJobs.attempts} >= ${tlsJobs.maxAttempts}`,
      ),
    )
    .returning({ id: tlsJobs.id, queue: tlsJobs.queue, attempts: tlsJobs.attempts, leaseOwner: tlsJobs.leaseOwner });

  for (const row of requeuedRows) logJobEvent("job_lease_reaped", { jobId: row.id, queue: row.queue });
  for (const row of deadLetteredRows) {
    logJobEvent("job_dead_letter", { jobId: row.id, queue: row.queue });
    await recordAttempt({
      jobId: row.id,
      attemptNumber: row.attempts,
      workerId: row.leaseOwner,
      terminalReason: "dead_letter",
      error: "lease expired and max attempts reached (worker did not heartbeat)",
    });
  }

  return { requeued: requeuedRows.length, deadLettered: deadLetteredRows.length };
}

// ─── Admin inspection ──────────────────────────────────────────────

export interface ListJobsFilter {
  status?: JobStatus;
  queue?: string;
  cursor?: string; // ISO timestamp, exclusive, paginating by createdAt desc
  limit?: number;
}

export async function listJobs(filter: ListJobsFilter = {}): Promise<{ jobs: JobRecord[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  const conditions = [];
  if (filter.status) conditions.push(eq(tlsJobs.status, filter.status));
  if (filter.queue) conditions.push(eq(tlsJobs.queue, filter.queue));
  if (filter.cursor) conditions.push(lt(tlsJobs.createdAt, new Date(filter.cursor)));

  const rows = await db
    .select()
    .from(tlsJobs)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(tlsJobs.createdAt))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? page[page.length - 1]?.createdAt.toISOString() ?? null : null;
  return { jobs: page.map(toRecord), nextCursor };
}

export async function getJob(jobId: string): Promise<JobRecord | null> {
  const row = await db.select().from(tlsJobs).where(eq(tlsJobs.id, jobId)).limit(1).then((r) => r[0] ?? null);
  return row ? toRecord(row) : null;
}

// ─── Bulk retry preview & revision-checked execution ───────────────

/**
 * Returns the optimistic-concurrency revision token for a job (`updatedAt` as
 * an ISO-8601 timestamp). Callers pass this token back when executing a bulk
 * retry so any concurrent modification rejects the stale retry.
 */
export function getJobRevision(job: Pick<JobRecord, "updatedAt">): string {
  const updatedAt = job.updatedAt instanceof Date ? job.updatedAt : new Date(job.updatedAt);
  return updatedAt.toISOString();
}

function evaluateBulkRetryEligibility(
  job: JobRecord,
  filter: Pick<BulkRetryFilter, "queue" | "retryClass" | "includeCancelled" | "allowFatal">,
): BulkRetryReason {
  if (filter.queue && job.queue !== filter.queue) return "queue_mismatch";
  if (filter.retryClass && job.retryClass !== filter.retryClass) return "retry_class_mismatch";

  if (job.status === "cancelled") {
    if (!filter.includeCancelled) return "cancelled_excluded";
  } else if (job.status !== "dead_letter") {
    return "status_not_failed";
  }

  if (job.retryClass === "fatal" && !filter.allowFatal) return "fatal_retry_class";
  return "eligible";
}

/**
 * Dry-run preview for bulk retrying failed jobs. Filters candidate jobs,
 * classifies each as eligible or ineligible with an explicit reason, and
 * returns counts by reason plus each eligible job's revision token.
 * Performs no mutations.
 */
export async function previewBulkRetry(filter: BulkRetryFilter = {}): Promise<BulkRetryPreview> {
  const includeCancelled = filter.includeCancelled ?? false;
  const allowFatal = filter.allowFatal ?? false;
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);

  let rows: JobRecord[];
  const missingIds: string[] = [];

  if (filter.jobIds && filter.jobIds.length > 0) {
    const uniqueIds = Array.from(new Set(filter.jobIds));
    const fetched = await db.select().from(tlsJobs).where(inArray(tlsJobs.id, uniqueIds));
    const byId = new Map(fetched.map((row) => [row.id, toRecord(row)]));
    rows = [];
    for (const id of uniqueIds) {
      const found = byId.get(id);
      if (found) rows.push(found);
      else missingIds.push(id);
    }
  } else {
    const conditions = [];
    if (filter.queue) conditions.push(eq(tlsJobs.queue, filter.queue));
    if (filter.retryClass) conditions.push(eq(tlsJobs.retryClass, filter.retryClass));

    const fetched = await db
      .select()
      .from(tlsJobs)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(tlsJobs.createdAt))
      .limit(limit);
    rows = fetched.map(toRecord);
  }

  const eligible: BulkRetryCandidate[] = [];
  const ineligible: BulkRetryExcluded[] = [];
  const countsByReason: Partial<Record<BulkRetryReason, number>> = {};
  const increment = (reason: BulkRetryReason) => {
    countsByReason[reason] = (countsByReason[reason] ?? 0) + 1;
  };

  for (const id of missingIds) {
    increment("not_found");
    ineligible.push({
      id,
      queue: null,
      status: null,
      retryClass: null,
      revision: null,
      reason: "not_found",
    });
  }

  for (const job of rows) {
    const revision = getJobRevision(job);
    const reason = evaluateBulkRetryEligibility(job, {
      queue: filter.queue,
      retryClass: filter.retryClass,
      includeCancelled,
      allowFatal,
    });
    increment(reason);

    if (reason === "eligible") {
      eligible.push({
        id: job.id,
        queue: job.queue,
        status: job.status,
        retryClass: job.retryClass,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        lastError: job.lastError,
        revision,
        reason: "eligible",
      });
    } else {
      ineligible.push({
        id: job.id,
        queue: job.queue,
        status: job.status,
        retryClass: job.retryClass,
        revision,
        reason,
      });
    }
  }

  return {
    dryRun: true,
    totalEvaluated: eligible.length + ineligible.length,
    eligibleCount: eligible.length,
    ineligibleCount: ineligible.length,
    countsByReason,
    eligible,
    ineligible,
  };
}

/**
 * Executes a bulk retry for explicitly selected `(id, revision)` pairs.
 * Each job is requeued atomically only if its `updatedAt` revision is still
 * unchanged and it remains in an eligible failed state; any stale or
 * ineligible job is skipped with an explicit reason.
 */
export async function executeBulkRetry(
  selections: BulkRetrySelection[],
  opts: { includeCancelled?: boolean; allowFatal?: boolean } = {},
): Promise<BulkRetryExecutionResult> {
  const includeCancelled = opts.includeCancelled ?? false;
  const allowFatal = opts.allowFatal ?? false;
  const requeued: JobRecord[] = [];
  const skipped: BulkRetrySkippedItem[] = [];

  for (const selection of selections) {
    const expectedDate = new Date(selection.revision);
    if (!selection.revision || Number.isNaN(expectedDate.getTime())) {
      skipped.push({
        id: selection.id,
        expectedRevision: selection.revision,
        currentRevision: null,
        reason: "invalid_revision",
      });
      continue;
    }

    const statusCond = includeCancelled
      ? sql`${tlsJobs.status} IN ('dead_letter', 'cancelled')`
      : eq(tlsJobs.status, "dead_letter");

    const whereConds = [
      eq(tlsJobs.id, selection.id),
      eq(tlsJobs.updatedAt, expectedDate),
      statusCond,
    ];
    if (!allowFatal) {
      whereConds.push(ne(tlsJobs.retryClass, "fatal"));
    }

    const [updated] = await db
      .update(tlsJobs)
      .set({
        status: "pending",
        attempts: 0,
        lastError: null,
        cancelRequested: false,
        runAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(and(...whereConds))
      .returning();

    if (updated) {
      const record = toRecord(updated);
      requeued.push(record);
      continue;
    }

    const current = await getJob(selection.id);
    if (!current) {
      skipped.push({
        id: selection.id,
        expectedRevision: selection.revision,
        currentRevision: null,
        reason: "not_found",
      });
      continue;
    }

    const currentRevision = getJobRevision(current);
    if (currentRevision !== expectedDate.toISOString()) {
      skipped.push({
        id: selection.id,
        expectedRevision: selection.revision,
        currentRevision,
        reason: "revision_mismatch",
      });
      continue;
    }

    const reason = evaluateBulkRetryEligibility(current, { includeCancelled, allowFatal });
    skipped.push({
      id: selection.id,
      expectedRevision: selection.revision,
      currentRevision,
      reason: reason === "eligible" ? "revision_mismatch" : reason,
    });
  }

  return {
    dryRun: false,
    requestedCount: selections.length,
    requeuedCount: requeued.length,
    skippedCount: skipped.length,
    requeued,
    skipped,
  };
}

/**
 * Expires pending jobs that have waited longer than the configured
 * queue-age deadline without being claimed by any worker. Transitions
 * matching rows directly to dead_letter without consuming a retry attempt —
 * the job never ran, so the attempt ceiling is preserved for manual requeue.
 *
 * Returns the number of jobs expired. When queueAgeDeadlineMs is 0 (the
 * default) the function is a no-op and returns 0 immediately.
 *
 * Configuration: JOBS_QUEUE_AGE_DEADLINE_MS (default 0 = disabled).
 */
export async function expireAgedPendingJobs(
  queueAgeDeadlineMs: number = jobsConfig.queueAgeDeadlineMs,
): Promise<number> {
  if (queueAgeDeadlineMs <= 0) return 0;

  const cutoff = sql`now() - (${queueAgeDeadlineMs}::text || ' milliseconds')::interval`;
  const expired = await db
    .update(tlsJobs)
    .set({
      status: "dead_letter",
      lastError: `queue-age deadline exceeded: job waited more than ${queueAgeDeadlineMs}ms without being claimed`,
    })
    .where(
      and(
        eq(tlsJobs.status, "pending"),
        lt(tlsJobs.createdAt, cutoff),
      ),
    )
    .returning({ id: tlsJobs.id, queue: tlsJobs.queue });

  for (const row of expired) {
    logJobEvent("job_dead_letter", { jobId: row.id, queue: row.queue });
  }
  return expired.length;
}
