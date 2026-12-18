import { vi, describe, it, expect, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  store: {
    reapExpiredLeases: vi.fn(),
    expireAgedPendingJobs: vi.fn(),
    leaseBatch: vi.fn(),
    heartbeat: vi.fn(),
    extendLease: vi.fn(),
    complete: vi.fn(),
    fail: vi.fn(),
    recordAttempt: vi.fn(),
    withLeaseFence: vi.fn(),
  },
}));

vi.mock("../src/lib/jobs/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/jobs/store")>();
  return {
    ...mocks.store,
    StaleLeaseError: actual.StaleLeaseError,
  };
});

import { runOnce } from "../src/lib/jobs/runner";
import { StaleLeaseError } from "../src/lib/jobs/store";
import { registerHandler, __resetRegistryForTests } from "../src/lib/jobs/registry";
import type { JobRecord } from "../src/lib/jobs/types";

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "job_1",
    queue: "test_queue",
    payload: {},
    status: "leased",
    priority: 0,
    runAt: new Date(),
    leaseId: "lease_1",
    leaseGeneration: 1,
    leaseOwner: "worker_1",
    leaseExpiresAt: new Date(Date.now() + 30_000),
    heartbeatAt: new Date(),
    attempts: 1,
    maxAttempts: 8,
    retryClass: "transient",
    cancelRequested: false,
    idempotencyKey: null,
    lastError: null,
    result: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    completedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetRegistryForTests();
  mocks.store.reapExpiredLeases.mockResolvedValue({ requeued: 0, deadLettered: 0 });
  mocks.store.expireAgedPendingJobs.mockResolvedValue(0);
});

describe("jobs/runner — runOnce", () => {
  it("reaps expired leases and returns early when no queues are registered", async () => {
    mocks.store.reapExpiredLeases.mockResolvedValue({ requeued: 2, deadLettered: 1 });

    const summary = await runOnce();

    expect(summary).toEqual({ leased: 0, completed: 0, retried: 0, deadLettered: 0, cancelled: 0, reaped: 3, agedOut: 0 });
    expect(mocks.store.leaseBatch).not.toHaveBeenCalled();
  });

  it("runs the registered handler and completes the job on success", async () => {
    const handler = vi.fn().mockResolvedValue({ ok: true });
    registerHandler("test_queue", handler);
    mocks.store.leaseBatch.mockResolvedValue([makeJob()]);
    mocks.store.complete.mockResolvedValue(makeJob({ status: "completed" }));

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(mocks.store.complete).toHaveBeenCalledWith("job_1", "lease_1", { ok: true }, expect.any(Number), 1);
    expect(summary.leased).toBe(1);
    expect(summary.completed).toBe(1);
  });

  it("passes payload/attempts/leaseGeneration and applyEffect through to the handler's context", async () => {
    const handler = vi.fn().mockResolvedValue({});
    registerHandler("test_queue", handler);
    mocks.store.leaseBatch.mockResolvedValue([
      makeJob({ payload: { foo: "bar" }, attempts: 3, maxAttempts: 5, leaseGeneration: 4 }),
    ]);
    mocks.store.complete.mockResolvedValue(makeJob({ leaseGeneration: 4 }));

    await runOnce({ heartbeatIntervalMs: 60_000 });

    const ctx = handler.mock.calls[0][0];
    expect(ctx.payload).toEqual({ foo: "bar" });
    expect(ctx.attempts).toBe(3);
    expect(ctx.maxAttempts).toBe(5);
    expect(ctx.leaseId).toBe("lease_1");
    expect(ctx.leaseGeneration).toBe(4);
    expect(typeof ctx.applyEffect).toBe("function");
    expect(typeof ctx.heartbeat).toBe("function");
    expect(typeof ctx.extendLease).toBe("function");
    expect(ctx.signal).toBeInstanceOf(AbortSignal);
  });

  it("dead-letters jobs on a queue with no registered handler, without calling any handler", async () => {
    mocks.store.leaseBatch.mockResolvedValue([makeJob({ queue: "unregistered" })]);
    mocks.store.fail.mockResolvedValue(makeJob({ status: "dead_letter" }));

    const summary = await runOnce({ queues: ["unregistered"] });

    expect(mocks.store.fail).toHaveBeenCalledWith("job_1", "lease_1", expect.any(Error), undefined, 1);
    expect(summary.deadLettered).toBe(1);
  });

  it("calls store.fail on handler failure and counts a retry (status back to pending)", async () => {
    const handler = vi.fn().mockRejectedValue(new Error("upstream 500"));
    registerHandler("test_queue", handler);
    mocks.store.leaseBatch.mockResolvedValue([makeJob()]);
    mocks.store.fail.mockResolvedValue(makeJob({ status: "pending" }));

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(mocks.store.fail).toHaveBeenCalledWith("job_1", "lease_1", expect.any(Error), expect.any(Number), 1);
    expect(summary.retried).toBe(1);
    expect(summary.deadLettered).toBe(0);
  });

  it("counts a dead-lettered job when store.fail exhausts retries", async () => {
    const handler = vi.fn().mockRejectedValue(new Error("fatal"));
    registerHandler("test_queue", handler);
    mocks.store.leaseBatch.mockResolvedValue([makeJob()]);
    mocks.store.fail.mockResolvedValue(makeJob({ status: "dead_letter" }));

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(summary.deadLettered).toBe(1);
    expect(summary.retried).toBe(0);
  });

  it("does not call complete()/fail() when the lease was lost mid-run", async () => {
    const handler = vi.fn().mockImplementation(async (ctx) => {
      await ctx.heartbeat();
      return { ok: true };
    });
    registerHandler("test_queue", handler);
    mocks.store.leaseBatch.mockResolvedValue([makeJob()]);
    mocks.store.heartbeat.mockResolvedValue({ ok: false, cancelled: false });

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(mocks.store.complete).not.toHaveBeenCalled();
    expect(mocks.store.fail).not.toHaveBeenCalled();
    expect(summary.completed).toBe(0);
  });

  it("aborts signal and drops handler result without completing when heartbeat is rejected after deadline elapsed", async () => {
    let observedAbortedInHandler = false;
    const handler = vi.fn().mockImplementation(async (ctx) => {
      const hb = await ctx.heartbeat();
      expect(hb.ok).toBe(false);
      observedAbortedInHandler = ctx.signal.aborted;
      return { ok: true };
    });
    registerHandler("test_queue", handler);
    mocks.store.leaseBatch.mockResolvedValue([makeJob()]);
    mocks.store.heartbeat.mockResolvedValue({ ok: false, cancelled: false });

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(observedAbortedInHandler).toBe(true);
    expect(mocks.store.complete).not.toHaveBeenCalled();
    expect(mocks.store.fail).not.toHaveBeenCalled();
    expect(summary.completed).toBe(0);
    expect(summary.retried).toBe(0);
    expect(summary.deadLettered).toBe(0);
  });

  it("aborts signal and suppresses fail() when handler throws after heartbeat rejection due to expired lease", async () => {
    const handler = vi.fn().mockImplementation(async (ctx) => {
      const hb = await ctx.heartbeat();
      if (!hb.ok) {
        throw new Error("aborted due to lost lease");
      }
      return { ok: true };
    });
    registerHandler("test_queue", handler);
    mocks.store.leaseBatch.mockResolvedValue([makeJob()]);
    mocks.store.heartbeat.mockResolvedValue({ ok: false, cancelled: false });

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(mocks.store.complete).not.toHaveBeenCalled();
    expect(mocks.store.fail).not.toHaveBeenCalled();
    expect(summary.completed).toBe(0);
    expect(summary.retried).toBe(0);
    expect(summary.deadLettered).toBe(0);
  });

  it("counts a job cancelled mid-run and does not complete/fail it", async () => {
    const handler = vi.fn().mockImplementation(async (ctx) => {
      await ctx.heartbeat();
      return { ok: true };
    });
    registerHandler("test_queue", handler);
    mocks.store.leaseBatch.mockResolvedValue([makeJob()]);
    mocks.store.heartbeat.mockResolvedValue({ ok: true, cancelled: true });

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(mocks.store.complete).not.toHaveBeenCalled();
    expect(mocks.store.fail).not.toHaveBeenCalled();
    expect(summary.cancelled).toBe(1);
  });

  it("calls onLeased with the claimed batch before running handlers", async () => {
    const handler = vi.fn().mockResolvedValue({});
    registerHandler("test_queue", handler);
    const batch = [makeJob()];
    mocks.store.leaseBatch.mockResolvedValue(batch);
    mocks.store.complete.mockResolvedValue(makeJob({ status: "completed" }));

    const onLeased = vi.fn();
    await runOnce({ heartbeatIntervalMs: 60_000, onLeased });

    expect(onLeased).toHaveBeenCalledWith(batch);
    expect(onLeased.mock.invocationCallOrder[0]).toBeLessThan(handler.mock.invocationCallOrder[0]);
  });

  it("processes a full batch concurrently", async () => {
    const handler = vi.fn().mockResolvedValue({});
    registerHandler("test_queue", handler);
    mocks.store.leaseBatch.mockResolvedValue([
      makeJob({ id: "job_1", leaseId: "lease_1" }),
      makeJob({ id: "job_2", leaseId: "lease_2" }),
      makeJob({ id: "job_3", leaseId: "lease_3" }),
    ]);
    mocks.store.complete.mockResolvedValue(makeJob({ status: "completed" }));

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(handler).toHaveBeenCalledTimes(3);
    expect(summary.leased).toBe(3);
    expect(summary.completed).toBe(3);
  });

  it("completes the job via store.complete even when the handler returns a large or unserializable result", async () => {
    const oversizedResult = { blob: "x".repeat(200_000) };
    const handler = vi.fn().mockResolvedValue(oversizedResult);
    registerHandler("test_queue", handler);
    mocks.store.leaseBatch.mockResolvedValue([makeJob()]);
    mocks.store.complete.mockResolvedValue(
      makeJob({
        status: "completed",
        result: {
          truncated: true,
          reason: "result_exceeds_max_bytes",
          maxBytes: 65_536,
          actualBytes: 200_011,
          diagnostic: "job result size (200011 bytes) exceeded maxResultBytes (65536 bytes)",
        },
      }),
    );

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(mocks.store.complete).toHaveBeenCalledWith("job_1", "lease_1", oversizedResult, expect.any(Number), 1);
    expect(mocks.store.fail).not.toHaveBeenCalled();
    expect(summary.completed).toBe(1);
    expect(summary.retried).toBe(0);
    expect(summary.deadLettered).toBe(0);
  });

  it("preserves the held lease and completes the job when an invalid extension request is rejected", async () => {
    const currentExpiry = new Date(Date.now() + 30_000);
    mocks.store.extendLease
      .mockResolvedValueOnce({
        ok: false,
        cancelled: false,
        leaseExpiresAt: null,
        reason: "invalid_duration",
      })
      .mockResolvedValueOnce({
        ok: false,
        cancelled: false,
        leaseExpiresAt: currentExpiry,
        reason: "exceeds_max_horizon",
      })
      .mockResolvedValueOnce({
        ok: true,
        cancelled: false,
        leaseExpiresAt: new Date(currentExpiry.getTime() + 60_000),
      });

    const handler = vi.fn().mockImplementation(async (ctx) => {
      // 1. Contradictory negative extension -> rejected, lease preserved
      const bad1 = await ctx.extendLease(-5_000);
      expect(bad1.ok).toBe(false);
      expect(bad1.reason).toBe("invalid_duration");
      expect(ctx.signal.aborted).toBe(false);

      // 2. Contradictory horizon overflow -> rejected, lease preserved
      const bad2 = await ctx.extendLease(90_000_000);
      expect(bad2.ok).toBe(false);
      expect(bad2.reason).toBe("exceeds_max_horizon");
      expect(ctx.signal.aborted).toBe(false);

      // 3. Contradictory heartbeat override that would shorten the 30s lease (or out of bounds) -> rejected, lease preserved
      const badHb1 = await ctx.heartbeat(-1_000);
      expect(badHb1.ok).toBe(false);
      const badHb2 = await ctx.heartbeat(5_000);
      expect(badHb2.ok).toBe(false);
      expect(mocks.store.heartbeat).not.toHaveBeenCalled();
      expect(ctx.signal.aborted).toBe(false);

      // 4. Valid extension succeeds and job completes with original lease
      const valid = await ctx.extendLease(60_000);
      expect(valid.ok).toBe(true);
      expect(ctx.signal.aborted).toBe(false);

      return { done: true };
    });

    registerHandler("test_queue", handler);
    mocks.store.leaseBatch.mockResolvedValue([makeJob({ leaseExpiresAt: currentExpiry })]);
    mocks.store.complete.mockResolvedValue(makeJob({ status: "completed" }));

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(summary.completed).toBe(1);
    expect(mocks.store.complete).toHaveBeenCalledWith("job_1", "lease_1", { done: true }, expect.any(Number), 1);
  });

  it("aborts and suppresses complete() when extendLease reports a lost or expired lease", async () => {
    mocks.store.extendLease.mockResolvedValue({
      ok: false,
      cancelled: false,
      leaseExpiresAt: new Date(Date.now() - 1_000),
      reason: "lease_expired",
    });

    const handler = vi.fn().mockImplementation(async (ctx) => {
      const res = await ctx.extendLease(30_000);
      expect(res.ok).toBe(false);
      expect(res.reason).toBe("lease_expired");
      expect(ctx.signal.aborted).toBe(true);
      return { ok: true };
    });

    registerHandler("test_queue", handler);
    mocks.store.leaseBatch.mockResolvedValue([makeJob()]);

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(mocks.store.complete).not.toHaveBeenCalled();
    expect(mocks.store.fail).not.toHaveBeenCalled();
    expect(summary.completed).toBe(0);
  });

  it("aborts and counts cancellation when extendLease reports cooperative cancellation", async () => {
    mocks.store.extendLease.mockResolvedValue({
      ok: false,
      cancelled: true,
      leaseExpiresAt: new Date(Date.now() + 30_000),
      reason: "cancellation_requested",
    });

    const handler = vi.fn().mockImplementation(async (ctx) => {
      const res = await ctx.extendLease(30_000);
      expect(res.ok).toBe(false);
      expect(res.cancelled).toBe(true);
      expect(ctx.signal.aborted).toBe(true);
      return { ok: true };
    });

    registerHandler("test_queue", handler);
    mocks.store.leaseBatch.mockResolvedValue([makeJob()]);

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(mocks.store.complete).not.toHaveBeenCalled();
    expect(mocks.store.fail).not.toHaveBeenCalled();
    expect(summary.cancelled).toBe(1);
  });

  it("carries monotonic leaseGeneration into applyEffect and completes when lease is active", async () => {
    const sideEffect = vi.fn().mockResolvedValue("written");
    mocks.store.withLeaseFence.mockImplementation(async (fence, effect) => effect(fence));
    registerHandler("test_queue", async (ctx) => {
      const value = await ctx.applyEffect(async (fence) => {
        expect(fence).toEqual({ jobId: "job_1", leaseId: "lease_1", leaseGeneration: 5 });
        return sideEffect(fence.leaseGeneration);
      });
      return { value };
    });
    mocks.store.leaseBatch.mockResolvedValue([makeJob({ leaseGeneration: 5 })]);
    mocks.store.complete.mockResolvedValue(makeJob({ status: "completed", leaseGeneration: 5 }));

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(sideEffect).toHaveBeenCalledWith(5);
    expect(mocks.store.complete).toHaveBeenCalledWith("job_1", "lease_1", { value: "written" }, expect.any(Number), 5);
    expect(summary.completed).toBe(1);
  });

  it("rejects side effects and skips complete/fail when the lease was replaced (StaleLeaseError)", async () => {
    const sideEffect = vi.fn();
    mocks.store.withLeaseFence.mockRejectedValue(
      new StaleLeaseError({ jobId: "job_1", leaseId: "lease_1", leaseGeneration: 2 }),
    );
    registerHandler("test_queue", async (ctx) => {
      await ctx.applyEffect(async () => {
        sideEffect();
      });
      return { ok: true };
    });
    mocks.store.leaseBatch.mockResolvedValue([makeJob({ leaseGeneration: 2 })]);

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(sideEffect).not.toHaveBeenCalled();
    expect(mocks.store.complete).not.toHaveBeenCalled();
    expect(mocks.store.fail).not.toHaveBeenCalled();
    expect(summary.completed).toBe(0);
    expect(summary.retried).toBe(0);
    expect(summary.deadLettered).toBe(0);
  });

  it("rejects completion result when store.complete returns null due to a replaced lease", async () => {
    registerHandler("test_queue", async () => ({ ok: true }));
    mocks.store.leaseBatch.mockResolvedValue([makeJob({ leaseGeneration: 3 })]);
    mocks.store.complete.mockResolvedValue(null);

    const summary = await runOnce({ heartbeatIntervalMs: 60_000 });

    expect(mocks.store.complete).toHaveBeenCalledWith("job_1", "lease_1", { ok: true }, expect.any(Number), 3);
    expect(summary.completed).toBe(0);
  });
});
