import { vi, describe, it, expect, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  mockDb: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    execute: vi.fn(),
  },
}));
const { mockDb } = mocks;

vi.mock("@/db", () => ({ db: mocks.mockDb }));

import * as store from "../src/lib/jobs/store";
import { jobsConfig } from "../src/lib/jobs/config";
import { boundError, boundResult, truncateError, truncateResult } from "../src/lib/jobs/metrics";

/**
 * A single object whose chained methods (from/where/orderBy/limit/set/values)
 * all return itself, and which is both awaitable directly (drizzle query
 * builders are thenables) and exposes `.returning()` — covering every shape
 * store.ts calls against `db.select()/.insert()/.update()`.
 */
function chainable<T>(result: T) {
  const obj: Record<string, unknown> = {};
  for (const method of ["from", "where", "orderBy", "limit", "set", "values"]) {
    obj[method] = vi.fn(() => obj);
  }
  obj.returning = vi.fn(() => Promise.resolve(result));
  obj.then = (onFulfilled: (v: T) => unknown, onRejected?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(onFulfilled, onRejected);
  return obj;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("jobs/store — enqueue", () => {
  it("inserts a new job when no idempotencyKey is given", async () => {
    const inserted = { id: "job_1", queue: "q", payload: {}, status: "pending" };
    mockDb.insert.mockReturnValue({ values: vi.fn(() => chainable([inserted])) });

    const job = await store.enqueue("q", { a: 1 });

    expect(job.id).toBe("job_1");
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it("returns the existing row instead of inserting when idempotencyKey already exists", async () => {
    const existing = { id: "job_existing", queue: "q", idempotencyKey: "k1" };
    mockDb.select.mockReturnValue(chainable([existing]));

    const job = await store.enqueue("q", { a: 1 }, { idempotencyKey: "k1" });

    expect(job.id).toBe("job_existing");
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it("inserts when idempotencyKey is new", async () => {
    mockDb.select.mockReturnValue(chainable([]));
    const inserted = { id: "job_new", queue: "q", idempotencyKey: "k2" };
    mockDb.insert.mockReturnValue({ values: vi.fn(() => chainable([inserted])) });

    const job = await store.enqueue("q", {}, { idempotencyKey: "k2" });

    expect(job.id).toBe("job_new");
    expect(mockDb.insert).toHaveBeenCalledTimes(1);
  });
});

describe("jobs/store — leaseBatch", () => {
  it("returns [] without querying when no queues are given", async () => {
    const rows = await store.leaseBatch([], 10, "worker-1");
    expect(rows).toEqual([]);
    expect(mockDb.execute).not.toHaveBeenCalled();
  });

  it("claims rows via db.execute and maps them to JobRecords including leaseGeneration", async () => {
    const row = { id: "job_1", queue: "q", leaseId: "lease-1", leaseGeneration: 3, status: "leased", attempts: 1 };
    mockDb.execute.mockResolvedValue({ rows: [row] });

    const rows = await store.leaseBatch(["q"], 5, "worker-1", 30_000);

    expect(mockDb.execute).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe("job_1");
    expect(rows[0].leaseId).toBe("lease-1");
    expect(rows[0].leaseGeneration).toBe(3);
  });
});

describe("jobs/store — lease fencing (verifyLease / withLeaseFence)", () => {
  it("verifyLease returns true when (jobId, leaseId, leaseGeneration) matches an active lease", async () => {
    mockDb.select.mockReturnValue(chainable([{ id: "job_1" }]));
    const ok = await store.verifyLease({ jobId: "job_1", leaseId: "lease_1", leaseGeneration: 2 });
    expect(ok).toBe(true);
  });

  it("verifyLease returns false when the lease generation was replaced", async () => {
    mockDb.select.mockReturnValue(chainable([]));
    const ok = await store.verifyLease({ jobId: "job_1", leaseId: "lease_1", leaseGeneration: 1 });
    expect(ok).toBe(false);
  });

  it("withLeaseFence executes the effect and returns its value when the lease is active", async () => {
    mockDb.select.mockReturnValue(chainable([{ id: "job_1" }]));
    const fence = { jobId: "job_1", leaseId: "lease_2", leaseGeneration: 2 };
    const effect = vi.fn().mockResolvedValue({ appliedGeneration: 2 });

    const result = await store.withLeaseFence(fence, effect, "audit_log_write");

    expect(effect).toHaveBeenCalledWith(fence);
    expect(result).toEqual({ appliedGeneration: 2 });
  });

  it("withLeaseFence rejects with StaleLeaseError and skips the effect when the lease was replaced", async () => {
    mockDb.select.mockReturnValue(chainable([]));
    const fence = { jobId: "job_1", leaseId: "lease_1", leaseGeneration: 1 };
    const effect = vi.fn().mockResolvedValue({ applied: true });

    await expect(store.withLeaseFence(fence, effect, "audit_log_write")).rejects.toThrow(store.StaleLeaseError);
    expect(effect).not.toHaveBeenCalled();
  });
});

describe("jobs/store — heartbeat", () => {
  it("returns ok:true and the row's cancelRequested flag when the lease is still held", async () => {
    mockDb.update.mockReturnValue(chainable([{ cancelRequested: false, queue: "q" }]));
    const result = await store.heartbeat("job_1", "lease_1");
    expect(result).toEqual({ ok: true, cancelled: false });
  });

  it("reports cancellation via the row's cancelRequested flag", async () => {
    mockDb.update.mockReturnValue(chainable([{ cancelRequested: true, queue: "q" }]));
    const result = await store.heartbeat("job_1", "lease_1");
    expect(result).toEqual({ ok: true, cancelled: true });
  });

  it("returns ok:false when the lease was lost (0 rows updated)", async () => {
    mockDb.update.mockReturnValue(chainable([]));
    const result = await store.heartbeat("job_1", "stale_lease");
    expect(result).toEqual({ ok: false, cancelled: false });
  });

  it("checks both lease identifier and lease expiry (leaseExpiresAt > now()) in where clause", async () => {
    const chain = chainable([{ cancelRequested: false, queue: "q" }]);
    mockDb.update.mockReturnValue(chain);

    await store.heartbeat("job_1", "lease_1");

    expect(chain.where).toHaveBeenCalledTimes(1);
    const whereCondition = (chain.where as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const dialect = new PgDialect();
    const compiled = dialect.sqlToQuery(whereCondition.getSQL());
    expect(compiled.sql).toContain('"tls_jobs"."leaseExpiresAt" > now()');
    expect(compiled.sql).toContain('"tls_jobs"."leaseId" = $');
    expect(compiled.sql).toContain('"tls_jobs"."status" = $');
    expect(compiled.params).toContain("job_1");
    expect(compiled.params).toContain("lease_1");
    expect(compiled.params).toContain("leased");
  });

  it("rejects heartbeat requests after lease deadline has elapsed (0 rows updated)", async () => {
    // When the lease has expired, the WHERE clause (leaseExpiresAt > now()) matches no rows.
    mockDb.update.mockReturnValue(chainable([]));
    const result = await store.heartbeat("job_1", "expired_lease");
    expect(result).toEqual({ ok: false, cancelled: false });
  });

  it("leaves expired lease eligible for reapExpiredLeases after heartbeat is rejected", async () => {
    // 1. Worker attempts heartbeat on expired lease -> rejected without modifying db state
    mockDb.update.mockReturnValueOnce(chainable([]));
    const heartbeatResult = await store.heartbeat("job_expired", "lease_expired");
    expect(heartbeatResult.ok).toBe(false);

    // 2. Normal reaper runs and recovers the unmutated expired lease
    const reapedRow = { id: "job_expired", queue: "q" };
    mockDb.update
      .mockReturnValueOnce(chainable([reapedRow])) // requeued
      .mockReturnValueOnce(chainable([])); // deadLettered

    const reapSummary = await store.reapExpiredLeases();
    expect(reapSummary).toEqual({ requeued: 1, deadLettered: 0 });
  });

  it("rejects non-positive, non-finite, or oversized heartbeat leaseDurationMs without updating the database", async () => {
    for (const invalidDuration of [0, -5_000, Number.NaN, Number.POSITIVE_INFINITY, 3_600_001, 86_400_001]) {
      const result = await store.heartbeat("job_1", "lease_1", invalidDuration);
      expect(result).toEqual({ ok: false, cancelled: false });
    }
    expect(mockDb.update).not.toHaveBeenCalled();
  });
});

describe("jobs/store — extendLease", () => {
  it("additively extends a live leased job within limits", async () => {
    const now = new Date("2026-11-19T00:00:00.000Z");
    const currentExpiry = new Date(now.getTime() + 30_000);
    const expectedExpiry = new Date(currentExpiry.getTime() + 60_000);

    mockDb.select.mockReturnValue(
      chainable([
        {
          id: "job_1",
          queue: "q",
          status: "leased",
          leaseId: "lease_1",
          leaseExpiresAt: currentExpiry,
          cancelRequested: false,
        },
      ]),
    );
    mockDb.update.mockReturnValue(
      chainable([
        {
          leaseExpiresAt: expectedExpiry,
          cancelRequested: false,
          queue: "q",
        },
      ]),
    );

    const result = await store.extendLease("job_1", "lease_1", 60_000, { now });

    expect(result).toEqual({
      ok: true,
      cancelled: false,
      leaseExpiresAt: expectedExpiry,
    });
    expect(mockDb.update).toHaveBeenCalledTimes(1);
  });

  it("accepts the exact per-request ceiling and horizon boundary", async () => {
    const now = new Date("2026-11-19T00:00:00.000Z");
    const currentExpiry = new Date(now.getTime() + 82_800_000); // 23h from now
    const expectedExpiry = new Date(currentExpiry.getTime() + 3_600_000); // exactly 24h (86,400,000ms) from now

    mockDb.select.mockReturnValue(
      chainable([
        {
          id: "job_1",
          queue: "q",
          status: "leased",
          leaseId: "lease_1",
          leaseExpiresAt: currentExpiry,
          cancelRequested: false,
        },
      ]),
    );
    mockDb.update.mockReturnValue(
      chainable([
        {
          leaseExpiresAt: expectedExpiry,
          cancelRequested: false,
          queue: "q",
        },
      ]),
    );

    const result = await store.extendLease("job_1", "lease_1", 3_600_000, { now });

    expect(result).toEqual({
      ok: true,
      cancelled: false,
      leaseExpiresAt: expectedExpiry,
    });
    expect(mockDb.update).toHaveBeenCalledTimes(1);
  });

  it("rejects zero, negative, or non-finite extension durations and preserves the lease", async () => {
    for (const badMs of [0, -1, -30_000, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = await store.extendLease("job_1", "lease_1", badMs);
      expect(result).toEqual({
        ok: false,
        cancelled: false,
        leaseExpiresAt: null,
        reason: "invalid_duration",
      });
    }
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it("rejects an extension exceeding maxExtensionMs before touching the database", async () => {
    const result = await store.extendLease("job_1", "lease_1", 3_600_001);

    expect(result).toEqual({
      ok: false,
      cancelled: false,
      leaseExpiresAt: null,
      reason: "exceeds_max_extension",
    });
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it("rejects an extension that would push leaseExpiresAt past maxHorizonMs and preserves the held lease", async () => {
    const now = new Date("2026-11-19T00:00:00.000Z");
    const currentExpiry = new Date(now.getTime() + 85_000_000);

    mockDb.select.mockReturnValue(
      chainable([
        {
          id: "job_1",
          queue: "q",
          status: "leased",
          leaseId: "lease_1",
          leaseExpiresAt: currentExpiry,
          cancelRequested: false,
        },
      ]),
    );

    const result = await store.extendLease("job_1", "lease_1", 2_000_000, { now });

    expect(result).toEqual({
      ok: false,
      cancelled: false,
      leaseExpiresAt: currentExpiry,
      reason: "exceeds_max_horizon",
    });
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it("rejects extension when job does not exist", async () => {
    mockDb.select.mockReturnValue(chainable([]));

    const result = await store.extendLease("missing_job", "lease_1", 30_000);

    expect(result).toEqual({
      ok: false,
      cancelled: false,
      leaseExpiresAt: null,
      reason: "not_found",
    });
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it("rejects extension when job state is not leased (pending, completed, dead_letter, cancelled)", async () => {
    const now = new Date("2026-11-19T00:00:00.000Z");
    for (const status of ["pending", "completed", "dead_letter", "cancelled"] as const) {
      mockDb.select.mockReturnValueOnce(
        chainable([
          {
            id: "job_1",
            queue: "q",
            status,
            leaseId: "lease_1",
            leaseExpiresAt: new Date(now.getTime() + 30_000),
            cancelRequested: status === "cancelled",
          },
        ]),
      );

      const result = await store.extendLease("job_1", "lease_1", 30_000, { now });
      expect(result.ok).toBe(false);
      expect(result.reason).toBe("invalid_job_state");
    }
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it("rejects extension when cooperative cancellation has already been requested", async () => {
    const now = new Date("2026-11-19T00:00:00.000Z");
    const currentExpiry = new Date(now.getTime() + 30_000);

    mockDb.select.mockReturnValue(
      chainable([
        {
          id: "job_1",
          queue: "q",
          status: "leased",
          leaseId: "lease_1",
          leaseExpiresAt: currentExpiry,
          cancelRequested: true,
        },
      ]),
    );

    const result = await store.extendLease("job_1", "lease_1", 30_000, { now });

    expect(result).toEqual({
      ok: false,
      cancelled: true,
      leaseExpiresAt: currentExpiry,
      reason: "cancellation_requested",
    });
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it("rejects extension when leaseId does not match the current lease holder", async () => {
    const now = new Date("2026-11-19T00:00:00.000Z");
    const currentExpiry = new Date(now.getTime() + 30_000);

    mockDb.select.mockReturnValue(
      chainable([
        {
          id: "job_1",
          queue: "q",
          status: "leased",
          leaseId: "lease_other",
          leaseExpiresAt: currentExpiry,
          cancelRequested: false,
        },
      ]),
    );

    const result = await store.extendLease("job_1", "lease_1", 30_000, { now });

    expect(result).toEqual({
      ok: false,
      cancelled: false,
      leaseExpiresAt: currentExpiry,
      reason: "lease_mismatch",
    });
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it("rejects extension when the job has no active leaseExpiresAt", async () => {
    const now = new Date("2026-11-19T00:00:00.000Z");

    mockDb.select.mockReturnValue(
      chainable([
        {
          id: "job_1",
          queue: "q",
          status: "leased",
          leaseId: "lease_1",
          leaseExpiresAt: null,
          cancelRequested: false,
        },
      ]),
    );

    const result = await store.extendLease("job_1", "lease_1", 30_000, { now });

    expect(result).toEqual({
      ok: false,
      cancelled: false,
      leaseExpiresAt: null,
      reason: "no_active_lease",
    });
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it("refuses to resurrect an already-expired lease (including at exact expiry boundary)", async () => {
    const now = new Date("2026-11-19T00:00:00.000Z");
    for (const expiredAt of [now, new Date(now.getTime() - 1_000)]) {
      mockDb.select.mockReturnValueOnce(
        chainable([
          {
            id: "job_1",
            queue: "q",
            status: "leased",
            leaseId: "lease_1",
            leaseExpiresAt: expiredAt,
            cancelRequested: false,
          },
        ]),
      );

      const result = await store.extendLease("job_1", "lease_1", 30_000, { now });

      expect(result).toEqual({
        ok: false,
        cancelled: false,
        leaseExpiresAt: expiredAt,
        reason: "lease_expired",
      });
    }
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it("rejects with lease_mismatch if the lease is lost concurrently between select and update", async () => {
    const now = new Date("2026-11-19T00:00:00.000Z");
    const currentExpiry = new Date(now.getTime() + 30_000);

    mockDb.select.mockReturnValue(
      chainable([
        {
          id: "job_1",
          queue: "q",
          status: "leased",
          leaseId: "lease_1",
          leaseExpiresAt: currentExpiry,
          cancelRequested: false,
        },
      ]),
    );
    mockDb.update.mockReturnValue(chainable([]));

    const result = await store.extendLease("job_1", "lease_1", 30_000, { now });

    expect(result).toEqual({
      ok: false,
      cancelled: false,
      leaseExpiresAt: currentExpiry,
      reason: "lease_mismatch",
    });
    expect(mockDb.update).toHaveBeenCalledTimes(1);
  });
});

describe("jobs/store — complete", () => {
  it("marks the job completed and returns the row", async () => {
    const row = { id: "job_1", queue: "q", status: "completed", attempts: 1 };
    mockDb.update.mockReturnValue(chainable([row]));
    const result = await store.complete("job_1", "lease_1", { ok: true });
    expect(result?.status).toBe("completed");
  });

  it("returns null when the lease was already lost", async () => {
    mockDb.update.mockReturnValue(chainable([]));
    const result = await store.complete("job_1", "stale_lease", {});
    expect(result).toBeNull();
  });

  it("persists a result whose serialized JSON size is exactly at maxResultBytes", async () => {
    const originalMax = jobsConfig.maxResultBytes;
    try {
      const payload = { ok: true, data: "a".repeat(64) };
      const exactBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
      jobsConfig.maxResultBytes = exactBytes;

      let capturedSet: Record<string, unknown> | undefined;
      mockDb.update.mockImplementation(() => {
        const obj = chainable([{ id: "job_1", queue: "q", status: "completed", attempts: 1, result: payload }]);
        const originalSet = obj.set as (v: unknown) => unknown;
        obj.set = vi.fn((v: Record<string, unknown>) => {
          capturedSet = v;
          return originalSet(v);
        });
        return obj;
      });

      await store.complete("job_1", "lease_1", payload);
      expect(capturedSet?.result).toEqual(payload);
    } finally {
      jobsConfig.maxResultBytes = originalMax;
    }
  });

  it("replaces an oversized result with a stable bounded diagnostic envelope", async () => {
    const originalMax = jobsConfig.maxResultBytes;
    const originalErrMax = jobsConfig.maxErrorBytes;
    try {
      jobsConfig.maxResultBytes = 128;
      jobsConfig.maxErrorBytes = 500; // error bound is higher and independent
      const oversized = { blob: "x".repeat(300) };
      const expectedActualBytes = Buffer.byteLength(JSON.stringify(oversized), "utf8");

      let capturedSet: Record<string, unknown> | undefined;
      mockDb.update.mockImplementation(() => {
        const obj = chainable([{ id: "job_1", queue: "q", status: "completed", attempts: 1 }]);
        const originalSet = obj.set as (v: unknown) => unknown;
        obj.set = vi.fn((v: Record<string, unknown>) => {
          capturedSet = v;
          return originalSet(v);
        });
        return obj;
      });

      await store.complete("job_1", "lease_1", oversized);

      expect(capturedSet?.result).toEqual({
        truncated: true,
        reason: "result_exceeds_max_bytes",
        maxBytes: 128,
        actualBytes: expectedActualBytes,
        diagnostic: `job result size (${expectedActualBytes} bytes) exceeded maxResultBytes (128 bytes)`,
      });
    } finally {
      jobsConfig.maxResultBytes = originalMax;
      jobsConfig.maxErrorBytes = originalErrMax;
    }
  });

  it("replaces an unserializable result (circular / BigInt) with a stable diagnostic envelope without throwing", async () => {
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;

    let capturedSet: Record<string, unknown> | undefined;
    mockDb.update.mockImplementation(() => {
      const obj = chainable([{ id: "job_1", queue: "q", status: "completed", attempts: 1 }]);
      const originalSet = obj.set as (v: unknown) => unknown;
      obj.set = vi.fn((v: Record<string, unknown>) => {
        capturedSet = v;
        return originalSet(v);
      });
      return obj;
    });

    await store.complete("job_1", "lease_1", circular);

    expect(capturedSet?.result).toEqual({
      truncated: true,
      reason: "result_unserializable",
      maxBytes: jobsConfig.maxResultBytes,
      actualBytes: null,
      diagnostic: "job result could not be serialized to JSON",
    });
  });
});

describe("jobs/store — fail", () => {
  it("reschedules (pending) a transient failure below maxAttempts", async () => {
    const current = { id: "job_1", leaseId: "lease_1", status: "leased", attempts: 1, maxAttempts: 8, retryClass: "transient" };
    const updated = { id: "job_1", queue: "q", status: "pending", attempts: 1 };
    mockDb.select.mockReturnValue(chainable([current]));
    mockDb.update.mockReturnValue(chainable([updated]));

    const result = await store.fail("job_1", "lease_1", new Error("boom"));

    expect(result?.status).toBe("pending");
  });

  it("dead-letters once attempts reach maxAttempts", async () => {
    const current = { id: "job_1", leaseId: "lease_1", status: "leased", attempts: 8, maxAttempts: 8, retryClass: "transient" };
    const updated = { id: "job_1", queue: "q", status: "dead_letter", attempts: 8, maxAttempts: 8 };
    mockDb.select.mockReturnValue(chainable([current]));
    mockDb.update.mockReturnValue(chainable([updated]));

    const result = await store.fail("job_1", "lease_1", new Error("boom"));

    expect(result?.status).toBe("dead_letter");
  });

  it("dead-letters fatal errors on the first attempt", async () => {
    const current = { id: "job_1", leaseId: "lease_1", status: "leased", attempts: 1, maxAttempts: 8, retryClass: "fatal" };
    const updated = { id: "job_1", queue: "q", status: "dead_letter", attempts: 1, maxAttempts: 8 };
    mockDb.select.mockReturnValue(chainable([current]));
    mockDb.update.mockReturnValue(chainable([updated]));

    const result = await store.fail("job_1", "lease_1", new Error("bad input"));

    expect(result?.status).toBe("dead_letter");
  });

  it("returns null when the lease was already lost", async () => {
    mockDb.select.mockReturnValue(chainable([]));
    const result = await store.fail("job_1", "stale_lease", new Error("boom"));
    expect(result).toBeNull();
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it("never leaks the raw error object into lastError — only a truncated message", async () => {
    const current = { id: "job_1", leaseId: "lease_1", status: "leased", attempts: 1, maxAttempts: 8, retryClass: "transient" };
    mockDb.select.mockReturnValue(chainable([current]));
    let capturedSet: Record<string, unknown> | undefined;
    mockDb.update.mockImplementation(() => {
      const obj = chainable([{ id: "job_1", queue: "q", status: "pending" }]);
      const originalSet = obj.set as (v: unknown) => unknown;
      obj.set = vi.fn((v: Record<string, unknown>) => {
        capturedSet = v;
        return originalSet(v);
      });
      return obj;
    });

    await store.fail("job_1", "lease_1", new Error("secret-token=abc123 leaked in message"));

    expect(typeof capturedSet?.lastError).toBe("string");
    expect(capturedSet?.lastError).toContain("secret-token=abc123");
    expect(capturedSet?.leaseId).toBeNull();
  });

  it("bounds oversized lastError independently of maxResultBytes on both retry and dead_letter transitions", async () => {
    const originalErrMax = jobsConfig.maxErrorBytes;
    const originalResMax = jobsConfig.maxResultBytes;
    try {
      jobsConfig.maxErrorBytes = 32;
      jobsConfig.maxResultBytes = 65_536; // result limit stays large while error limit is tight

      const current = { id: "job_1", queue: "q", leaseId: "lease_1", status: "leased", attempts: 8, maxAttempts: 8, retryClass: "transient" };
      mockDb.select.mockReturnValue(chainable([current]));
      let capturedSet: Record<string, unknown> | undefined;
      mockDb.update.mockImplementation(() => {
        const obj = chainable([{ id: "job_1", queue: "q", status: "dead_letter", attempts: 8, maxAttempts: 8 }]);
        const originalSet = obj.set as (v: unknown) => unknown;
        obj.set = vi.fn((v: Record<string, unknown>) => {
          capturedSet = v;
          return originalSet(v);
        });
        return obj;
      });

      const longMsg = "E".repeat(120);
      await store.fail("job_1", "lease_1", new Error(longMsg));

      expect(capturedSet?.status).toBe("dead_letter");
      expect(capturedSet?.lastError).toBe(`${"E".repeat(32)}…`);
    } finally {
      jobsConfig.maxErrorBytes = originalErrMax;
      jobsConfig.maxResultBytes = originalResMax;
    }
  });
});

describe("jobs/metrics — independent result and error bounding", () => {
  it("bounds error messages by UTF-8 byte length without splitting multi-byte code points", () => {
    // "🚀" is 4 UTF-8 bytes; with maxBytes=10, at most two rockets (8 bytes) fit before "…"
    const multiByte = "🚀".repeat(5); // 20 bytes
    const outcome = boundError(new Error(multiByte), 10);
    expect(outcome.truncated).toBe(true);
    expect(outcome.actualBytes).toBe(20);
    expect(outcome.maxBytes).toBe(10);
    expect(outcome.value).toBe("🚀🚀…");
    // Ensure no replacement character / broken surrogate exists
    expect(Buffer.from(outcome.value, "utf8").toString("utf8")).toBe("🚀🚀…");
  });

  it("keeps error messages at or below the exact UTF-8 byte boundary untouched", () => {
    const exact = "a".repeat(64);
    const outcome = boundError(new Error(exact), 64);
    expect(outcome).toEqual({
      value: exact,
      truncated: false,
      actualBytes: 64,
      maxBytes: 64,
    });
    expect(truncateError(new Error(exact), 64)).toBe(exact);
  });

  it("bounds result and error sizes with independent thresholds", () => {
    const smallResultLimit = 60;
    const largeErrorLimit = 200;

    const payload = { detail: "x".repeat(80) }; // > 60 bytes
    const errText = "e".repeat(120); // <= 200 bytes

    const resOutcome = boundResult(payload, smallResultLimit);
    const errOutcome = boundError(new Error(errText), largeErrorLimit);

    expect(resOutcome.truncated).toBe(true);
    expect(resOutcome.reason).toBe("result_exceeds_max_bytes");
    expect(errOutcome.truncated).toBe(false);
    expect(errOutcome.value).toBe(errText);

    // Reverse: large result limit, small error limit
    const resOutcome2 = boundResult(payload, 500);
    const errOutcome2 = boundError(new Error(errText), 40);

    expect(resOutcome2.truncated).toBe(false);
    expect(resOutcome2.value).toEqual(payload);
    expect(errOutcome2.truncated).toBe(true);
    expect(errOutcome2.value).toBe(`${"e".repeat(40)}…`);
    expect(truncateResult(payload, 500)).toEqual(payload);
  });
});

describe("jobs/store — release", () => {
  it("returns the job to pending and clears lease fields", async () => {
    const row = { id: "job_1", queue: "q", status: "pending", leaseId: null };
    mockDb.update.mockReturnValue(chainable([row]));
    const result = await store.release("job_1", "lease_1");
    expect(result?.status).toBe("pending");
  });

  it("is a safe no-op when the lease no longer matches (already completed elsewhere)", async () => {
    mockDb.update.mockReturnValue(chainable([]));
    const result = await store.release("job_1", "stale_lease");
    expect(result).toBeNull();
  });
});

describe("jobs/store — requestCancel", () => {
  it("cancels a pending job immediately", async () => {
    const row = { id: "job_1", queue: "q", status: "cancelled" };
    mockDb.update.mockReturnValueOnce(chainable([row]));
    const result = await store.requestCancel("job_1");
    expect(result?.status).toBe("cancelled");
    expect(mockDb.update).toHaveBeenCalledTimes(1);
  });

  it("falls back to flagging a leased job for cooperative cancellation", async () => {
    mockDb.update
      .mockReturnValueOnce(chainable([])) // not pending
      .mockReturnValueOnce(chainable([{ id: "job_1", queue: "q", status: "leased", cancelRequested: true }]));
    const result = await store.requestCancel("job_1");
    expect(result?.status).toBe("leased");
    expect(mockDb.update).toHaveBeenCalledTimes(2);
  });

  it("returns null when the job is in a terminal state", async () => {
    mockDb.update.mockReturnValueOnce(chainable([])).mockReturnValueOnce(chainable([]));
    const result = await store.requestCancel("job_1");
    expect(result).toBeNull();
  });
});

describe("jobs/store — requeue", () => {
  it("resets a dead_letter job back to pending", async () => {
    mockDb.update.mockReturnValue(chainable([{ id: "job_1", status: "pending", attempts: 0 }]));
    const result = await store.requeue("job_1");
    expect(result?.status).toBe("pending");
    expect(result?.attempts).toBe(0);
  });

  it("returns null for a job that isn't dead_letter/cancelled", async () => {
    mockDb.update.mockReturnValue(chainable([]));
    const result = await store.requeue("job_1");
    expect(result).toBeNull();
  });
});

describe("jobs/store — reapExpiredLeases", () => {
  it("counts requeued and dead-lettered rows", async () => {
    mockDb.update
      .mockReturnValueOnce(chainable([{ id: "a", queue: "q" }, { id: "b", queue: "q" }]))
      .mockReturnValueOnce(chainable([{ id: "c", queue: "q" }]));

    const result = await store.reapExpiredLeases();

    expect(result).toEqual({ requeued: 2, deadLettered: 1 });
  });
});

describe("jobs/store — listJobs / getJob", () => {
  it("requests one extra row to compute nextCursor", async () => {
    const rows = Array.from({ length: 51 }, (_, i) => ({
      id: `job_${i}`,
      createdAt: new Date(Date.now() - i * 1000),
    }));
    mockDb.select.mockReturnValue(chainable(rows));

    const { jobs, nextCursor } = await store.listJobs({ limit: 50 });

    expect(jobs).toHaveLength(50);
    expect(nextCursor).toBe(rows[49].createdAt.toISOString());
  });

  it("returns null nextCursor when there is no next page", async () => {
    mockDb.select.mockReturnValue(chainable([{ id: "job_1", createdAt: new Date() }]));
    const { nextCursor } = await store.listJobs({ limit: 50 });
    expect(nextCursor).toBeNull();
  });

  it("getJob returns null for a missing id", async () => {
    mockDb.select.mockReturnValue(chainable([]));
    expect(await store.getJob("missing")).toBeNull();
  });
});
