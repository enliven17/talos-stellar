/**
 * Reconciler scheduler — the background loop that drives the finality state
 * machine.
 *
 * Design
 * ──────
 * The scheduler is a process-level singleton backed by a globalThis reference
 * so Next.js hot-reloads during development don't spawn duplicate loops.
 * In production (Vercel/Railway) the process starts once; the singleton pattern
 * ensures a single loop even across multiple Next.js server-component renders
 * that import this module.
 *
 * Each tick:
 *   1. Fetch current Horizon ledger.
 *   2. Load a bounded batch of non-terminal tx records from the DB.
 *   3. For each record:
 *      a. Poll Horizon for the transaction status.
 *      b. Compute the state transition (pure, via state-machine.ts).
 *      c. Validate the transition.
 *      d. Persist the update atomically.
 *      e. If the record is now terminal and needs repair, apply it.
 *   4. Update in-process stats (no DB write needed for observability).
 *
 * Structured logging uses the project's pino logger.  Every log entry includes
 * at least { txHash, finalityStatus } so operators can trace individual
 * transactions.  No secrets, wallet keys, or payload content are logged.
 *
 * Observability
 * ─────────────
 * The module exports:
 *   - getStats()      — snapshot of runtime counters
 *   - startReconciler() — idempotent start
 *   - stopReconciler()  — graceful shutdown
 *   - runOneTick()    — run a single tick synchronously (used by force endpoint
 *                        and integration tests)
 */

import { eq, inArray } from "drizzle-orm";
import { createId } from "@paralleldrive/cuid2";
import { db } from "@/db";
import { tlsStellarTxRecords } from "@/db/schema";
import { logger } from "@/lib/logger";
import { reconcilerConfig } from "./config";
import {
  computeTransition,
  needsRepair,
  validateTransition,
  normalizeNetworkPassphrase,
  isTerminal,
  detectAssociationConflict,
  formatAssociationConflictError,
  TxAssociationConflictError,
} from "./state-machine";
import { pollTransaction, fetchCurrentLedger } from "./horizon";
import { applyRepair } from "./repair";
import { recordEvidence } from "./evidence";
import type {
  TxRecord,
  ReconcilerConfig,
  ReconcilerStats,
  FinalityStatus,
} from "./types";
import { ACTIVE_STATES } from "./types";

// ─── Singleton bookkeeping ────────────────────────────────────────────────────

const g = globalThis as typeof globalThis & {
  __reconcilerTimer?: ReturnType<typeof setInterval> | null;
  __reconcilerStats?: ReconcilerStats;
  __reconcilerQueue?: TxRecord[];
  __reconcilerActiveIds?: Set<string>;
  __reconcilerQueuedIds?: Set<string>;
  __reconcilerCallbacks?: Map<string, Array<() => void>>;
  __reconcilerAbortController?: AbortController | null;
};

function getOrInitStats(): ReconcilerStats {
  if (!g.__reconcilerStats) {
    g.__reconcilerStats = {
      startedAt: null,
      lastTickAt: null,
      lastTickDurationMs: null,
      tickCount: 0,
      totalConfirmed: 0,
      totalFailed: 0,
      totalExpired: 0,
      totalNotFound: 0,
      totalRepairsApplied: 0,
      totalErrors: 0,
    };
  }
  return g.__reconcilerStats;
}

function getOrInitQueueState() {
  if (!g.__reconcilerQueue) {
    g.__reconcilerQueue = [];
  }
  if (!g.__reconcilerActiveIds) {
    g.__reconcilerActiveIds = new Set<string>();
  }
  if (!g.__reconcilerQueuedIds) {
    g.__reconcilerQueuedIds = new Set<string>();
  }
  return {
    queue: g.__reconcilerQueue,
    activeIds: g.__reconcilerActiveIds,
    queuedIds: g.__reconcilerQueuedIds,
  };
}

function getOrInitCallbacks() {
  if (!g.__reconcilerCallbacks) {
    g.__reconcilerCallbacks = new Map<string, Array<() => void>>();
  }
  return g.__reconcilerCallbacks;
}

export function getActiveCount(): number {
  return getOrInitQueueState().activeIds.size;
}

export function getQueueCount(): number {
  return getOrInitQueueState().queuedIds.size;
}

/** Returns a snapshot of the current reconciler stats (safe to serialise). */
export function getStats(): ReconcilerStats {
  return {
    ...getOrInitStats(),
    activeCount: getActiveCount(),
    queueCount: getQueueCount(),
  };
}

// ─── Start / stop ─────────────────────────────────────────────────────────────

/**
 * Start the background reconciler loop.
 * Safe to call multiple times — subsequent calls are no-ops if already running.
 */
export function startReconciler(config: ReconcilerConfig = reconcilerConfig): void {
  if (!config.enabled) {
    logger.info({ enabled: false }, "reconciler_disabled");
    return;
  }

  if (g.__reconcilerTimer) {
    logger.debug("reconciler_already_running");
    return;
  }

  g.__reconcilerAbortController = new AbortController();

  const stats = getOrInitStats();
  stats.startedAt = new Date();

  logger.info(
    {
      pollIntervalMs: config.pollIntervalMs,
      maxLedgerGap: config.maxLedgerGap,
      batchSize: config.batchSize,
      confirmationDepth: config.confirmationDepth,
      concurrencyLimit: config.concurrencyLimit,
    },
    "reconciler_started",
  );

  // Fire immediately then on interval
  void runOneTick(config).catch((err) =>
    logger.error({ err }, "reconciler_tick_uncaught"),
  );

  g.__reconcilerTimer = setInterval(() => {
    void runOneTick(config).catch((err) =>
      logger.error({ err }, "reconciler_tick_uncaught"),
    );
  }, config.pollIntervalMs);
}

/**
 * Stop the background reconciler loop gracefully.
 */
export function stopReconciler(): void {
  if (g.__reconcilerTimer) {
    clearInterval(g.__reconcilerTimer);
    g.__reconcilerTimer = null;
  }

  if (g.__reconcilerAbortController) {
    g.__reconcilerAbortController.abort();
    g.__reconcilerAbortController = null;
  }

  const { queue, activeIds, queuedIds } = getOrInitQueueState();
  queue.length = 0;
  activeIds.clear();
  queuedIds.clear();

  const callbacks = getOrInitCallbacks();
  for (const [_, list] of callbacks.entries()) {
    for (const resolve of list) {
      resolve();
    }
  }
  callbacks.clear();

  logger.info("reconciler_stopped");
}

/** Returns true if the reconciler timer is currently running. */
export function isRunning(): boolean {
  return !!g.__reconcilerTimer;
}

// ─── Core tick ────────────────────────────────────────────────────────────────

/**
 * Run one full reconciliation tick.
 *
 * Exported for the force-reconcile API endpoint and integration tests.
 * Returns a summary of what happened during the tick.
 */
export async function runOneTick(
  config: ReconcilerConfig = reconcilerConfig,
): Promise<TickSummary> {
  const stats = getOrInitStats();
  const tickStart = Date.now();
  const summary: TickSummary = {
    processed: 0,
    confirmed: 0,
    failed: 0,
    expired: 0,
    notFound: 0,
    repairsApplied: 0,
    errors: 0,
    currentLedger: null,
  };

  const signal = g.__reconcilerAbortController?.signal;
  if (signal?.aborted) {
    return summary;
  }

  try {
    // 1. Fetch current ledger (needed for expiry checks and depth calculations)
    const currentLedger = await fetchCurrentLedger(config.horizonUrl);
    summary.currentLedger = currentLedger;

    if (currentLedger === null) {
      logger.warn({ horizonUrl: config.horizonUrl }, "reconciler_tick_no_ledger");
      stats.totalErrors++;
      summary.errors++;
      return summary;
    }

    if (signal?.aborted) {
      return summary;
    }

    // 2. Load a bounded batch of non-terminal records
    const activeStatuses = Array.from(ACTIVE_STATES) as string[];
    const records = await db
      .select()
      .from(tlsStellarTxRecords)
      .where(inArray(tlsStellarTxRecords.finalityStatus, activeStatuses))
      .orderBy(tlsStellarTxRecords.updatedAt)
      .limit(config.batchSize) as TxRecord[];

    if (records.length === 0) {
      logger.debug({ currentLedger }, "reconciler_tick_empty_batch");
      return summary;
    } else {
      logger.info(
        { currentLedger, batchSize: records.length },
        "reconciler_tick_start",
      );
    }

    const { queue, activeIds, queuedIds } = getOrInitQueueState();

    // 3. Filter and queue work
    const newRecords = records.filter(r => !activeIds.has(r.id) && !queuedIds.has(r.id));
    for (const record of newRecords) {
      queue.push(record);
      queuedIds.add(record.id);
    }

    const promises = records.map(record => {
      if (activeIds.has(record.id) || queuedIds.has(record.id)) {
        return new Promise<void>((resolve) => {
          const callbacks = getOrInitCallbacks();
          let list = callbacks.get(record.id);
          if (!list) {
            list = [];
            callbacks.set(record.id, list);
          }
          list.push(resolve);
        });
      }
      return Promise.resolve();
    });

    drainQueue(currentLedger, config, summary, stats);

    await Promise.all(promises);
  } catch (err) {
    logger.error({ err }, "reconciler_tick_error");
    stats.totalErrors++;
    summary.errors++;
  } finally {
    const durationMs = Date.now() - tickStart;
    stats.lastTickAt = new Date();
    stats.lastTickDurationMs = durationMs;
    stats.tickCount++;

    if (summary.processed > 0) {
      logger.info(
        {
          processed: summary.processed,
          confirmed: summary.confirmed,
          failed: summary.failed,
          expired: summary.expired,
          notFound: summary.notFound,
          repairsApplied: summary.repairsApplied,
          errors: summary.errors,
          durationMs,
        },
        "reconciler_tick_complete",
      );
    }
  }

  return summary;
}

function drainQueue(
  currentLedger: number,
  config: ReconcilerConfig,
  summary: TickSummary,
  stats: ReconcilerStats,
) {
  const { queue, activeIds, queuedIds } = getOrInitQueueState();
  const limit = config.concurrencyLimit ?? 5;
  const signal = g.__reconcilerAbortController?.signal;

  while (activeIds.size < limit && queue.length > 0) {
    if (signal?.aborted) {
      queue.length = 0;
      queuedIds.clear();
      break;
    }

    const record = queue.shift()!;
    queuedIds.delete(record.id);
    activeIds.add(record.id);

    void (async () => {
      try {
        if (!signal?.aborted) {
          await processRecord(record, currentLedger, config, summary, stats, signal);
          summary.processed++;
        }
      } catch (err) {
        logger.error({ err, txHash: record.txHash }, "reconciler_record_unhandled_failure");
        stats.totalErrors++;
        summary.errors++;
      } finally {
        activeIds.delete(record.id);

        const callbacks = getOrInitCallbacks();
        const list = callbacks.get(record.id);
        if (list) {
          for (const resolve of list) {
            resolve();
          }
          callbacks.delete(record.id);
        }

        drainQueue(currentLedger, config, summary, stats);
      }
    })();
  }
}

// ─── Single-record processing ─────────────────────────────────────────────────

async function processRecord(
  record: TxRecord,
  currentLedger: number,
  config: ReconcilerConfig,
  summary: TickSummary,
  stats: ReconcilerStats,
  signal?: AbortSignal,
): Promise<void> {
  try {
    if (signal?.aborted) return;

    // Poll Horizon only for PENDING records (CONFIRMING just needs ledger depth check)
    let pollResult = null;
    if (record.finalityStatus === "PENDING") {
      pollResult = await pollTransaction(record.txHash, config.horizonUrl);

      logger.debug(
        {
          txHash: record.txHash,
          sourceType: record.sourceType,
          sourceId: record.sourceId,
          pollOutcome: pollResult.outcome,
          pollCount: record.pollCount,
        },
        "reconciler_poll_result",
      );
    }

    if (signal?.aborted) return;

    // Compute next state
    const now = new Date();
    const update = computeTransition(record, pollResult, currentLedger, config, now);

    if (!update) {
      // No change
      return;
    }

    // Validate the transition before writing
    if (update.finalityStatus && update.finalityStatus !== record.finalityStatus) {
      const err = validateTransition(record.finalityStatus, update.finalityStatus);
      if (err) {
        logger.error(
          { txHash: record.txHash, from: record.finalityStatus, to: update.finalityStatus, err },
          "reconciler_invalid_transition",
        );
        stats.totalErrors++;
        summary.errors++;
        return;
      }

      // Record evidence in the bounded audit trail
      if (update.evidence) {
        recordEvidence(update.evidence, config.maxEvidenceEntries);
      }

      logger.info(
        {
          txHash: record.txHash,
          sourceType: record.sourceType,
          sourceId: record.sourceId,
          from: record.finalityStatus,
          to: update.finalityStatus,
          currentLedger,
          confirmedLedger: update.confirmedLedger ?? record.confirmedLedger,
          observationSource: update.observationSource,
          transitionReason: update.transitionReason,
          ledger: update.evidence?.ledger,
        },
        "reconciler_state_transition",
      );
    }

    if (signal?.aborted) return;

    // Persist the update
    await db
      .update(tlsStellarTxRecords)
      .set({
        finalityStatus: update.finalityStatus ?? record.finalityStatus,
        lastLedgerChecked: update.lastLedgerChecked ?? record.lastLedgerChecked,
        confirmedLedger: update.confirmedLedger ?? record.confirmedLedger,
        pollCount: update.pollCount ?? record.pollCount,
        lastError: update.lastError !== undefined ? update.lastError : record.lastError,
        networkPassphrase:
          update.networkPassphrase !== undefined
            ? update.networkPassphrase
            : (record.networkPassphrase ?? config.networkPassphrase ?? null),
        updatedAt: update.updatedAt ?? now,
      })
      .where(eq(tlsStellarTxRecords.id, record.id));

    // Update summary counters
    const newStatus: FinalityStatus =
      (update.finalityStatus as FinalityStatus | undefined) ?? record.finalityStatus;

    switch (newStatus) {
      case "CONFIRMED":
        summary.confirmed++;
        stats.totalConfirmed++;
        break;
      case "FAILED":
        summary.failed++;
        stats.totalFailed++;
        break;
      case "EXPIRED":
        summary.expired++;
        stats.totalExpired++;
        break;
      case "NOT_FOUND":
        summary.notFound++;
        stats.totalNotFound++;
        break;
    }

    if (signal?.aborted) return;

    // Apply downstream repair if needed
    const updatedRecord: TxRecord = {
      ...record,
      ...(update.finalityStatus ? { finalityStatus: update.finalityStatus as FinalityStatus } : {}),
      ...(update.confirmedLedger !== undefined ? { confirmedLedger: update.confirmedLedger } : {}),
    };

    if (needsRepair(updatedRecord)) {
      const repairResult = await applyRepair(updatedRecord);

      if (signal?.aborted) return;

      if (repairResult.ok) {
        if (repairResult.repaired) {
          await db
            .update(tlsStellarTxRecords)
            .set({ repairApplied: true, updatedAt: new Date() })
            .where(eq(tlsStellarTxRecords.id, record.id));

          summary.repairsApplied++;
          stats.totalRepairsApplied++;

          logger.info(
            {
              txHash: record.txHash,
              sourceType: record.sourceType,
              sourceId: record.sourceId,
              detail: repairResult.detail,
            },
            "reconciler_repair_applied",
          );
        } else {
          // Mark repair_applied=true anyway so we don't keep re-attempting
          // a no-op (e.g. record already in correct state)
          await db
            .update(tlsStellarTxRecords)
            .set({ repairApplied: true, updatedAt: new Date() })
            .where(eq(tlsStellarTxRecords.id, record.id));

          logger.debug(
            {
              txHash: record.txHash,
              sourceType: record.sourceType,
              detail: repairResult.detail,
            },
            "reconciler_repair_noop",
          );
        }
      } else {
        logger.error(
          {
            txHash: record.txHash,
            sourceType: record.sourceType,
            sourceId: record.sourceId,
            error: repairResult.error,
          },
          "reconciler_repair_failed",
        );
        stats.totalErrors++;
        summary.errors++;
      }
    }
  } catch (err) {
    logger.error(
      { txHash: record.txHash, sourceType: record.sourceType, err },
      "reconciler_record_error",
    );
    stats.totalErrors++;
    summary.errors++;
  }
}

// ─── Registration helper ──────────────────────────────────────────────────────

/**
 * Register a new transaction hash for finality tracking.
 *
 * Idempotent for compatible associations: if the txHash already exists with
 * the same `(sourceType, sourceId)`, returns the existing record id without
 * throwing or duplicating any financial effect.
 *
 * Conflict detection: if the txHash is already associated with a different
 * `sourceType` or `sourceId`, records the conflict on the existing record's
 * `lastError` without inserting a duplicate row and throws
 * `TxAssociationConflictError`.
 */
export async function registerTx(opts: {
  txHash: string;
  sourceType: "commerce_job" | "token_purchase" | "other";
  sourceId?: string;
  ledgerSubmitted?: number;
  /** If omitted, defaults to now + 1 hour */
  expiresAt?: Date;
  /** Pinned Stellar network identity (passphrase). Defaults to reconcilerConfig.networkPassphrase */
  networkPassphrase?: string;
}): Promise<string> {
  const { txHash, sourceType, sourceId, ledgerSubmitted } = opts;
  const expiresAt = opts.expiresAt ?? new Date(Date.now() + 60 * 60 * 1000);
  const networkPassphrase =
    normalizeNetworkPassphrase(opts.networkPassphrase ?? reconcilerConfig.networkPassphrase);

  // Check for existing record first
  const existing = await db
    .select({
      id: tlsStellarTxRecords.id,
      txHash: tlsStellarTxRecords.txHash,
      sourceType: tlsStellarTxRecords.sourceType,
      sourceId: tlsStellarTxRecords.sourceId,
    })
    .from(tlsStellarTxRecords)
    .where(eq(tlsStellarTxRecords.txHash, txHash))
    .limit(1)
    .then((r) => r[0] ?? null);

  if (existing) {
    const conflict = detectAssociationConflict(
      {
        txHash: existing.txHash ?? txHash,
        sourceType: (existing.sourceType ?? sourceType) as TxRecord["sourceType"],
        sourceId: existing.sourceId ?? null,
      },
      {
        txHash,
        sourceType,
        sourceId: sourceId ?? null,
      },
    );

    if (conflict) {
      const now = new Date();
      await db
        .update(tlsStellarTxRecords)
        .set({
          lastError: formatAssociationConflictError(conflict),
          updatedAt: now,
        })
        .where(eq(tlsStellarTxRecords.id, existing.id));

      logger.warn(
        {
          txHash: conflict.txHash,
          existingSourceType: conflict.existingSourceType,
          existingSourceId: conflict.existingSourceId,
          incomingSourceType: conflict.incomingSourceType,
          incomingSourceId: conflict.incomingSourceId,
        },
        "reconciler_tx_association_conflict",
      );

      throw new TxAssociationConflictError(conflict);
    }

    return existing.id;
  }

  const id = createId();
  await db.insert(tlsStellarTxRecords).values({
    id,
    txHash,
    networkPassphrase,
    sourceType,
    sourceId: sourceId ?? null,
    finalityStatus: "PENDING",
    ledgerSubmitted: ledgerSubmitted ?? null,
    pollCount: 0,
    repairApplied: false,
    expiresAt,
  });

  logger.info(
    { txHash, sourceType, sourceId, id, networkPassphrase },
    "reconciler_tx_registered",
  );

  return id;
}

// ─── Tick summary type ────────────────────────────────────────────────────────

export interface TickSummary {
  processed: number;
  confirmed: number;
  failed: number;
  expired: number;
  notFound: number;
  repairsApplied: number;
  errors: number;
  currentLedger: number | null;
}
