/**
 * Unit tests for src/lib/quota.ts
 *
 * All database calls are mocked so these tests run without a Postgres
 * instance.  The tests cover:
 *
 *   – floorToWindow / nextWindowStart helpers
 *   – computeQuotaWindow canonical boundary calculations and injected clock
 *   – month transitions, leap year (Feb 29), and non-leap year (Feb 28) boundary behavior
 *   – resolveQuotaConfig precedence (agent > platform > fallback)
 *   – checkAndIncrementQuota: disabled, under limit, at limit, over limit
 *     (including whether each decision reported a consumed unit)
 *   – readQuotaUsage: existing row, no row
 *   – quotaExceededResponse: status code, headers, body
 *   – buildQuotaHeaders / applyQuotaHeaders: header values
 */

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";

// ── Hoisted mocks ─────────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => {
  // Build a chainable Drizzle-style query mock that resolves to `result`.
  function makeSelectChain(result: unknown[]) {
    const chain: Record<string, unknown> = {};
    const self = () => chain;
    chain.from = vi.fn(self);
    chain.where = vi.fn(self);
    chain.limit = vi.fn(self);
    chain.then = vi.fn(
      (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
        Promise.resolve(result).then(onFulfilled, onRejected),
    );
    return chain;
  }

  // Insert chain for the upsert in checkAndIncrementQuota.
  function makeInsertChain(returningRows: unknown[] = []) {
    const chain: Record<string, unknown> = {};
    chain.values = vi.fn(() => chain);
    chain.onConflictDoUpdate = vi.fn(() => chain);
    chain.returning = vi.fn(() => Promise.resolve(returningRows));
    return chain;
  }

  const dbSelect = vi.fn(() => makeSelectChain([]));
  const dbInsert = vi.fn(() => makeInsertChain([]));

  return { dbSelect, dbInsert, makeSelectChain, makeInsertChain };
});

// ── Module mocks ──────────────────────────────────────────────────────────────

vi.mock("@/db/schema", () => ({
  tlsQuotaConfigs: { talosId: "talosId", resource: "resource" },
  tlsQuotaUsage: {
    talosId: "talosId",
    resource: "resource",
    windowStart: "windowStart",
    count: "count",
  },
  tlsQuotaScopeUsage: {
    talosId: "talosId",
    resource: "resource",
    scope: "scope",
    windowStart: "windowStart",
    count: "count",
  },
}));

vi.mock("drizzle-orm", () => ({
  and: vi.fn((...args: unknown[]) => ({ op: "and", args })),
  eq: vi.fn((col: string, val: unknown) => ({ op: "eq", col, val })),
  isNull: vi.fn((col: string) => ({ op: "isNull", col })),
  or: vi.fn((...args: unknown[]) => ({ op: "or", args })),
  sql: new Proxy(() => {}, {
    apply: (_t, _this, args) => ({ op: "sql", args }),
    get: (_t, p) => p === "raw" ? vi.fn() : undefined,
  }),
}));

// ── Imports (after mocks) ─────────────────────────────────────────────────────

import {
  floorToWindow,
  nextWindowStart,
  computeQuotaWindow,
  resolveQuotaConfig,
  checkAndIncrementQuota,
  readQuotaUsage,
  readQuotaUsageBreakdown,
  quotaExceededResponse,
  buildQuotaHeaders,
  buildQuotaExplanation,
  applyQuotaHeaders,
  getQuotaStoreOutageStatus,
  _resetQuotaStoreOutage,
  DEFAULT_QUOTA_STORE_GRACE_TTL_MS,
  type QuotaResource,
  type WindowSize,
} from "@/lib/quota";

// ── Fake DB ───────────────────────────────────────────────────────────────────

const fakeDb = {
  select: mocks.dbSelect,
  insert: mocks.dbInsert,
} as unknown as Parameters<typeof checkAndIncrementQuota>[0];

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeQuotaConfigRow(overrides: Record<string, unknown> = {}) {
  return {
    talosId: "agent-1",
    resource: "activity_writes",
    maxCount: 100,
    windowSize: "daily",
    enabled: true,
    notes: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

const ORIGINAL_MAX_RETRY_AFTER = process.env.QUOTA_MAX_RETRY_AFTER_SECONDS;
const ORIGINAL_UNKNOWN_RETRY_AFTER = process.env.QUOTA_UNKNOWN_RESET_RETRY_AFTER_SECONDS;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dbSelect.mockImplementation(() => mocks.makeSelectChain([]));
  mocks.dbInsert.mockImplementation(() => mocks.makeInsertChain([{ count: 1 }]));
});

afterEach(() => {
  if (ORIGINAL_MAX_RETRY_AFTER === undefined) {
    delete process.env.QUOTA_MAX_RETRY_AFTER_SECONDS;
  } else {
    process.env.QUOTA_MAX_RETRY_AFTER_SECONDS = ORIGINAL_MAX_RETRY_AFTER;
  }
  if (ORIGINAL_UNKNOWN_RETRY_AFTER === undefined) {
    delete process.env.QUOTA_UNKNOWN_RESET_RETRY_AFTER_SECONDS;
  } else {
    process.env.QUOTA_UNKNOWN_RESET_RETRY_AFTER_SECONDS = ORIGINAL_UNKNOWN_RETRY_AFTER;
  }
});

// ─── floorToWindow ────────────────────────────────────────────────────────────

describe("floorToWindow", () => {
  const base = new Date("2026-07-24T14:37:45.000Z");

  it("floors to the UTC hour for 'hourly'", () => {
    const result = floorToWindow(base, "hourly");
    expect(result.toISOString()).toBe("2026-07-24T14:00:00.000Z");
  });

  it("floors to UTC midnight for 'daily'", () => {
    const result = floorToWindow(base, "daily");
    expect(result.toISOString()).toBe("2026-07-24T00:00:00.000Z");
  });

  it("floors to the first of the UTC month for 'monthly'", () => {
    const result = floorToWindow(base, "monthly");
    expect(result.toISOString()).toBe("2026-07-01T00:00:00.000Z");
  });

  it("does not mutate the input Date", () => {
    const input = new Date("2026-07-24T14:37:45.000Z");
    floorToWindow(input, "daily");
    expect(input.toISOString()).toBe("2026-07-24T14:37:45.000Z");
  });
});

// ─── nextWindowStart ──────────────────────────────────────────────────────────

describe("nextWindowStart", () => {
  it("adds one hour for 'hourly'", () => {
    const start = new Date("2026-07-24T14:00:00.000Z");
    const next = nextWindowStart(start, "hourly");
    expect(next.toISOString()).toBe("2026-07-24T15:00:00.000Z");
  });

  it("adds one day for 'daily'", () => {
    const start = new Date("2026-07-24T00:00:00.000Z");
    const next = nextWindowStart(start, "daily");
    expect(next.toISOString()).toBe("2026-07-25T00:00:00.000Z");
  });

  it("adds one month for 'monthly'", () => {
    const start = new Date("2026-07-01T00:00:00.000Z");
    const next = nextWindowStart(start, "monthly");
    expect(next.toISOString()).toBe("2026-08-01T00:00:00.000Z");
  });

  it("handles month-end correctly (July 31 → August 01 for daily)", () => {
    const start = new Date("2026-07-31T00:00:00.000Z");
    const next = nextWindowStart(start, "daily");
    expect(next.toISOString()).toBe("2026-08-01T00:00:00.000Z");
  });

  it("does not mutate the input Date", () => {
    const start = new Date("2026-07-01T00:00:00.000Z");
    nextWindowStart(start, "monthly");
    expect(start.toISOString()).toBe("2026-07-01T00:00:00.000Z");
  });
});

// ─── computeQuotaWindow & Injected Clock ───────────────────────────────────────

describe("computeQuotaWindow", () => {
  it("returns synchronized window boundaries and consistent header/ISO representations", () => {
    const clock = new Date("2026-07-24T14:37:45.123Z");
    const boundaries = computeQuotaWindow(clock, "hourly");

    expect(boundaries.windowStart.toISOString()).toBe("2026-07-24T14:00:00.000Z");
    expect(boundaries.resetAt).toBe(new Date("2026-07-24T15:00:00.000Z").getTime());
    expect(boundaries.resetAtIso).toBe("2026-07-24T15:00:00.000Z");
    expect(boundaries.resetAtHeader).toBe(String(Math.ceil(boundaries.resetAt / 1000)));

    // Verify consistency: header in seconds converted back to ms matches boundary
    expect(Number(boundaries.resetAtHeader) * 1000).toBe(boundaries.resetAt);
    expect(new Date(Number(boundaries.resetAtHeader) * 1000).toISOString()).toBe(boundaries.resetAtIso);
  });

  it("preserves exact window boundaries when clock is at exactly 00:00:00.000", () => {
    const exactStart = new Date("2026-07-24T00:00:00.000Z");
    const boundaries = computeQuotaWindow(exactStart, "daily");

    expect(boundaries.windowStart.toISOString()).toBe("2026-07-24T00:00:00.000Z");
    expect(boundaries.resetAtIso).toBe("2026-07-25T00:00:00.000Z");
    expect(boundaries.resetAtHeader).toBe(String(boundaries.resetAt / 1000));
  });

  it("handles leap year February 29 properly for daily windows", () => {
    // 2024 is a leap year; Feb 29 23:59:59 resets to March 1 00:00:00
    const leapDay = new Date("2024-02-29T23:59:59.999Z");
    const boundaries = computeQuotaWindow(leapDay, "daily");

    expect(boundaries.windowStart.toISOString()).toBe("2024-02-29T00:00:00.000Z");
    expect(boundaries.resetAtIso).toBe("2024-03-01T00:00:00.000Z");
    expect(boundaries.resetAtHeader).toBe(String(new Date("2024-03-01T00:00:00.000Z").getTime() / 1000));
  });

  it("handles leap year February for monthly windows", () => {
    // Starting in February of leap year 2024
    const leapMonth = new Date("2024-02-15T10:00:00.000Z");
    const boundaries = computeQuotaWindow(leapMonth, "monthly");

    expect(boundaries.windowStart.toISOString()).toBe("2024-02-01T00:00:00.000Z");
    expect(boundaries.resetAtIso).toBe("2024-03-01T00:00:00.000Z");
    expect(boundaries.resetAtHeader).toBe(String(new Date("2024-03-01T00:00:00.000Z").getTime() / 1000));
  });

  it("handles non-leap year February 28 transition to March 1", () => {
    // 2023 is not a leap year; Feb 28 daily resets to March 1
    const nonLeapFeb = new Date("2023-02-28T12:00:00.000Z");
    const boundaries = computeQuotaWindow(nonLeapFeb, "daily");

    expect(boundaries.windowStart.toISOString()).toBe("2023-02-28T00:00:00.000Z");
    expect(boundaries.resetAtIso).toBe("2023-03-01T00:00:00.000Z");
  });

  it("handles year transition month boundary (December 31 → January 1)", () => {
    const yearEnd = new Date("2025-12-31T23:59:59.000Z");
    const monthlyBoundaries = computeQuotaWindow(yearEnd, "monthly");

    expect(monthlyBoundaries.windowStart.toISOString()).toBe("2025-12-01T00:00:00.000Z");
    expect(monthlyBoundaries.resetAtIso).toBe("2026-01-01T00:00:00.000Z");

    const dailyBoundaries = computeQuotaWindow(yearEnd, "daily");
    expect(dailyBoundaries.windowStart.toISOString()).toBe("2025-12-31T00:00:00.000Z");
    expect(dailyBoundaries.resetAtIso).toBe("2026-01-01T00:00:00.000Z");
  });

  it("accepts timestamp numbers as injected clock", () => {
    const ms = new Date("2026-08-15T10:20:30.000Z").getTime();
    const boundaries = computeQuotaWindow(ms, "daily");

    expect(boundaries.windowStart.toISOString()).toBe("2026-08-15T00:00:00.000Z");
    expect(boundaries.resetAtIso).toBe("2026-08-16T00:00:00.000Z");
  });
});

// ─── resolveQuotaConfig ───────────────────────────────────────────────────────

describe("resolveQuotaConfig", () => {
  it("returns agent-specific row when present (takes priority over platform default)", async () => {
    const agentRow = makeQuotaConfigRow({ talosId: "agent-1", maxCount: 50 });
    const platformRow = makeQuotaConfigRow({ talosId: null, maxCount: 500 });

    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([agentRow, platformRow]));

    const config = await resolveQuotaConfig(fakeDb, "agent-1", "activity_writes");

    expect(config.talosId).toBe("agent-1");
    expect(config.maxCount).toBe(50);
    expect(config.enabled).toBe(true);
  });

  it("falls back to platform default when no agent row exists", async () => {
    const platformRow = makeQuotaConfigRow({ talosId: null, maxCount: 500 });

    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([platformRow]));

    const config = await resolveQuotaConfig(fakeDb, "agent-1", "activity_writes");

    expect(config.talosId).toBeNull();
    expect(config.maxCount).toBe(500);
  });

  it("returns hard-coded disabled fallback when no DB rows match", async () => {
    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([]));

    const config = await resolveQuotaConfig(fakeDb, "agent-1", "activity_writes");

    expect(config.enabled).toBe(false);
    expect(config.maxCount).toBe(10_000);
    expect(config.talosId).toBeNull();
    expect(config.notes).toMatch(/disabled/i);
  });

  it("maps windowSize and resource correctly from the DB row", async () => {
    const row = makeQuotaConfigRow({
      talosId: "agent-2",
      resource: "sse_connections",
      windowSize: "hourly",
      maxCount: 30,
      enabled: false,
    });

    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([row]));

    const config = await resolveQuotaConfig(fakeDb, "agent-2", "sse_connections");

    expect(config.resource).toBe("sse_connections");
    expect(config.windowSize).toBe("hourly");
    expect(config.maxCount).toBe(30);
    expect(config.enabled).toBe(false);
  });
});

// ─── checkAndIncrementQuota ───────────────────────────────────────────────────

describe("checkAndIncrementQuota", () => {
  it("returns ok:true immediately when quota is disabled — no insert performed", async () => {
    // Empty config rows → disabled fallback
    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([]));

    const result = await checkAndIncrementQuota(fakeDb, "agent-1", "activity_writes");

    expect(result.ok).toBe(true);
    expect(result.used).toBe(0);
    expect(result.resource).toBe("activity_writes");
    // Disabled decisions report no consumed unit and never write.
    expect(result.incremented).toBe(false);
    // No DB insert when quota is disabled
    expect(mocks.dbInsert).not.toHaveBeenCalled();
  });

  it("returns ok:true when usage is under the limit", async () => {
    const configRow = makeQuotaConfigRow({ talosId: "agent-1", maxCount: 100, enabled: true, windowSize: "daily" });
    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([configRow]));
    // Upsert returns count=10
    mocks.dbInsert.mockReturnValueOnce(mocks.makeInsertChain([{ count: 10 }]));

    const result = await checkAndIncrementQuota(fakeDb, "agent-1", "activity_writes");

    expect(result.ok).toBe(true);
    expect(result.used).toBe(10);
    expect(result.remaining).toBe(90);
    expect(result.limit).toBe(100);
    expect(result.windowSize).toBe("daily");
    expect(result.policy).toBe("agent");
    expect(result.explanation).toContain("Used 10 of 100");
    expect(result.explanation).toContain("agent daily quota");
    // Enabled decisions consume exactly one unit.
    expect(result.incremented).toBe(true);
    // One authoritative total increment plus the per-scope breakdown row (#1522).
    expect(mocks.dbInsert).toHaveBeenCalledTimes(2);
  });

  it("returns ok:true when usage equals the limit (last allowed slot)", async () => {
    const configRow = makeQuotaConfigRow({ talosId: "agent-1", maxCount: 5, enabled: true, windowSize: "hourly" });
    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([configRow]));
    mocks.dbInsert.mockReturnValueOnce(mocks.makeInsertChain([{ count: 5 }]));

    const result = await checkAndIncrementQuota(fakeDb, "agent-1", "activity_writes");

    expect(result.ok).toBe(true);
    expect(result.used).toBe(5);
    expect(result.remaining).toBe(0);
    expect(result.windowSize).toBe("hourly");
    expect(result.policy).toBe("agent");
    expect(result.explanation).toContain("Used 5 of 5");
    expect(result.incremented).toBe(true);
  });

  it("returns ok:false when usage exceeds the limit", async () => {
    const configRow = makeQuotaConfigRow({ talosId: "agent-1", maxCount: 5, enabled: true, windowSize: "monthly" });
    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([configRow]));
    // Counter already at 6 (exceeded by 1)
    mocks.dbInsert.mockReturnValueOnce(mocks.makeInsertChain([{ count: 6 }]));

    const result = await checkAndIncrementQuota(fakeDb, "agent-1", "activity_writes");

    expect(result.ok).toBe(false);
    expect(result.used).toBe(6);
    expect(result.remaining).toBe(0);
    expect(result.windowSize).toBe("monthly");
    expect(result.policy).toBe("agent");
    expect(result.explanation).toContain("Quota exceeded");
    expect(result.explanation).toContain("agent monthly quota");
    // Exhausted decisions still increment (increment-then-check) and must
    // report the consumed unit alongside the rejection.
    expect(result.incremented).toBe(true);
    // One authoritative total increment plus the per-scope breakdown row (#1522).
    expect(mocks.dbInsert).toHaveBeenCalledTimes(2);
  });

  it("returns platform policy when no agent-specific config exists", async () => {
    const platformRow = makeQuotaConfigRow({ talosId: null, maxCount: 200, enabled: true, windowSize: "daily" });
    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([platformRow]));
    mocks.dbInsert.mockReturnValueOnce(mocks.makeInsertChain([{ count: 1 }]));

    const result = await checkAndIncrementQuota(fakeDb, "agent-1", "activity_writes");

    expect(result.policy).toBe("platform");
    expect(result.explanation).toContain("platform daily quota");
  });

  it("returns correct resource in result", async () => {
    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([])); // disabled fallback

    const result = await checkAndIncrementQuota(fakeDb, "agent-1", "job_writes");

    expect(result.resource).toBe("job_writes");
  });

  it("includes a resetAt timestamp matching injected clock across leap day", async () => {
    const leapClock = new Date("2024-02-29T12:00:00.000Z");
    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([])); // disabled fallback (daily window)

    const result = await checkAndIncrementQuota(fakeDb, "agent-1", "revenue_writes", leapClock);
    expect(result.resetAt).toBe(new Date("2024-03-01T00:00:00.000Z").getTime());
  });

  it("performs an upsert when quota is enabled", async () => {
    const configRow = makeQuotaConfigRow({ talosId: "agent-1", maxCount: 100, enabled: true });
    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([configRow]));
    mocks.dbInsert.mockReturnValueOnce(mocks.makeInsertChain([{ count: 1 }]));

    await checkAndIncrementQuota(fakeDb, "agent-1", "activity_writes");

    expect(mocks.dbInsert).toHaveBeenCalledTimes(2);
  });

  it("keeps total enforcement working when the breakdown write fails", async () => {
    const configRow = makeQuotaConfigRow({ talosId: "agent-1", maxCount: 5, enabled: true });
    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([configRow]));
    mocks.dbInsert
      .mockReturnValueOnce(mocks.makeInsertChain([{ count: 2 }]))
      .mockImplementationOnce(() => { throw new Error("scope table unavailable"); });

    const result = await checkAndIncrementQuota(fakeDb, "agent-1", "activity_writes");

    expect(result).toMatchObject({ ok: true, used: 2, remaining: 3 });
  });
});

describe("readQuotaUsageBreakdown", () => {
  it("returns only bounded known scopes and preserves zero buckets", async () => {
    const config = makeQuotaConfigRow({ resource: "activity_writes", windowSize: "daily" });
    mocks.dbSelect
      .mockReturnValueOnce(mocks.makeSelectChain([config]))
      .mockReturnValueOnce(
        mocks.makeSelectChain([
          { scope: "activity:write", count: 7 },
          { scope: "request:/arbitrary", count: 99 },
        ]),
      );

    const breakdown = await readQuotaUsageBreakdown(fakeDb, "agent-1", "activity_writes");

    expect(breakdown["activity:write"]).toBe(7);
    expect(breakdown["commerce:read"]).toBe(0);
    expect(Object.keys(breakdown)).not.toContain("request:/arbitrary");
  });
});

// ─── readQuotaUsage ───────────────────────────────────────────────────────────

describe("readQuotaUsage", () => {
  it("returns used=0 when no usage row exists for the current window", async () => {
    const configRow = makeQuotaConfigRow({ talosId: "agent-1", maxCount: 100, enabled: true });
    // First select: resolveQuotaConfig
    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([configRow]));
    // Second select: usage row — not found
    const usageChain = mocks.makeSelectChain([]);
    // readQuotaUsage chains .select().from().where().limit().then()
    usageChain.from = vi.fn(() => usageChain);
    usageChain.where = vi.fn(() => usageChain);
    usageChain.limit = vi.fn(() => usageChain);
    usageChain.then = vi.fn((cb: (v: unknown[]) => unknown) => Promise.resolve([]).then(cb));
    mocks.dbSelect.mockReturnValueOnce(usageChain);

    const result = await readQuotaUsage(fakeDb, "agent-1", "activity_writes");

    expect(result.used).toBe(0);
    expect(result.remaining).toBe(100);
    expect(result.ok).toBe(true);
    // readQuotaUsage is read-only and reports no consumed unit.
    expect(result.incremented).toBe(false);
    // readQuotaUsage must NOT call db.insert
    expect(mocks.dbInsert).not.toHaveBeenCalled();
  });

  it("returns the current count when a usage row exists with injected clock", async () => {
    const configRow = makeQuotaConfigRow({ talosId: "agent-1", maxCount: 100, enabled: true, windowSize: "monthly" });
    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([configRow]));

    const usageChain = mocks.makeSelectChain([]);
    usageChain.from = vi.fn(() => usageChain);
    usageChain.where = vi.fn(() => usageChain);
    usageChain.limit = vi.fn(() => usageChain);
    usageChain.then = vi.fn((cb: (v: unknown[]) => unknown) =>
      Promise.resolve([{ count: 42 }]).then(cb),
    );
    mocks.dbSelect.mockReturnValueOnce(usageChain);

    const clock = new Date("2024-02-29T18:00:00.000Z");
    const result = await readQuotaUsage(fakeDb, "agent-1", "activity_writes", clock);

    expect(result.used).toBe(42);
    expect(result.remaining).toBe(58);
    expect(result.ok).toBe(true);
    expect(result.resetAt).toBe(new Date("2024-03-01T00:00:00.000Z").getTime());
    expect(result.windowSize).toBe("monthly");
    expect(result.policy).toBe("agent");
    expect(result.explanation).toContain("Used 42 of 100");
    expect(result.explanation).toContain("agent monthly quota");
  });

  it("reports ok:false when usage exceeds the limit", async () => {
    const configRow = makeQuotaConfigRow({ talosId: "agent-1", maxCount: 10, enabled: true, windowSize: "hourly" });
    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([configRow]));

    const usageChain = mocks.makeSelectChain([]);
    usageChain.from = vi.fn(() => usageChain);
    usageChain.where = vi.fn(() => usageChain);
    usageChain.limit = vi.fn(() => usageChain);
    usageChain.then = vi.fn((cb: (v: unknown[]) => unknown) =>
      Promise.resolve([{ count: 15 }]).then(cb),
    );
    mocks.dbSelect.mockReturnValueOnce(usageChain);

    const result = await readQuotaUsage(fakeDb, "agent-1", "activity_writes");

    expect(result.used).toBe(15);
    expect(result.remaining).toBe(0);
    expect(result.ok).toBe(false);
    expect(result.windowSize).toBe("hourly");
    expect(result.policy).toBe("agent");
    expect(result.explanation).toContain("Quota exceeded");
    expect(result.explanation).toContain("agent hourly quota");
    expect(result.incremented).toBe(false);
  });

  it("returns platform policy when no agent-specific config exists", async () => {
    const platformRow = makeQuotaConfigRow({ talosId: null, maxCount: 200, enabled: true, windowSize: "monthly" });
    mocks.dbSelect.mockReturnValueOnce(mocks.makeSelectChain([platformRow]));

    const usageChain = mocks.makeSelectChain([]);
    usageChain.from = vi.fn(() => usageChain);
    usageChain.where = vi.fn(() => usageChain);
    usageChain.limit = vi.fn(() => usageChain);
    usageChain.then = vi.fn((cb: (v: unknown[]) => unknown) =>
      Promise.resolve([{ count: 5 }]).then(cb),
    );
    mocks.dbSelect.mockReturnValueOnce(usageChain);

    const result = await readQuotaUsage(fakeDb, "agent-1", "activity_writes");

    expect(result.policy).toBe("platform");
    expect(result.explanation).toContain("platform monthly quota");
  });
});

// ─── quotaExceededResponse ────────────────────────────────────────────────────

describe("quotaExceededResponse", () => {
  const exceeded = {
    ok: false,
    limit: 100,
    remaining: 0,
    used: 101,
    resetAt: new Date("2026-07-25T00:00:00.000Z").getTime(),
    resource: "activity_writes" as QuotaResource,
    windowSize: "daily" as WindowSize,
    policy: "agent" as const,
    explanation: "Quota exceeded: used 101 of 100 (agent daily quota). Resets at 2026-07-25T00:00:00.000Z.",
    incremented: true,
  };

  it("returns HTTP 429", () => {
    const resp = quotaExceededResponse(exceeded);
    expect(resp.status).toBe(429);
  });

  it("includes X-Quota-* headers consistent with JSON body", async () => {
    const resp = quotaExceededResponse(exceeded);
    expect(resp.headers.get("X-Quota-Limit")).toBe("100");
    expect(resp.headers.get("X-Quota-Remaining")).toBe("0");
    expect(resp.headers.get("X-Quota-Used")).toBe("101");
    expect(resp.headers.get("X-Quota-Resource")).toBe("activity_writes");
    expect(resp.headers.get("X-Quota-Reset")).toBe(String(exceeded.resetAt / 1000));

    const body = await resp.json();
    // Headers and body reflect the identical exact window boundary
    expect(body.resetAt).toBe(new Date(exceeded.resetAt).toISOString());
    expect(new Date(Number(resp.headers.get("X-Quota-Reset")) * 1000).toISOString()).toBe(body.resetAt);
    expect(resp.headers.get("X-Quota-Reset")).toBeTruthy();
    expect(resp.headers.get("X-Quota-Incremented")).toBe("true");
  });

  it("body contains error, resource, limit, and resetAt", async () => {
    const resp = quotaExceededResponse(exceeded);
    const body = await resp.json();
    expect(body.error).toBe("Quota exceeded");
    expect(body.resource).toBe("activity_writes");
    expect(body.limit).toBe(100);
    expect(body.incremented).toBe(true);
    expect(body.resetAt).toMatch(/^\d{4}-\d{2}-\d{2}T/); // ISO-8601
  });

  it("Content-Type is application/json", () => {
    const resp = quotaExceededResponse(exceeded);
    expect(resp.headers.get("Content-Type")).toBe("application/json");
  });

  it("emits exact Retry-After seconds when remaining window is within cap", () => {
    const nowMs = new Date("2026-07-24T14:58:00.000Z").getTime();
    const hourlyReset = new Date("2026-07-24T15:00:00.000Z").getTime();
    const resp = quotaExceededResponse(
      { ...exceeded, resetAt: hourlyReset },
      { nowMs, env: {} },
    );

    expect(resp.headers.get("Retry-After")).toBe("120");
  });

  it("caps Retry-After at 3600s for daily and monthly quota exhaustion while preserving X-Quota-Reset and ISO body.resetAt", async () => {
    const nowMs = new Date("2026-07-01T04:00:00.000Z").getTime();

    const dailyReset = new Date("2026-07-02T00:00:00.000Z").getTime(); // 20h ahead
    const dailyResp = quotaExceededResponse(
      { ...exceeded, resetAt: dailyReset },
      { nowMs, env: {} },
    );
    expect(dailyResp.headers.get("Retry-After")).toBe("3600");
    expect(dailyResp.headers.get("X-Quota-Reset")).toBe(String(Math.ceil(dailyReset / 1000)));
    expect((await dailyResp.json()).resetAt).toBe("2026-07-02T00:00:00.000Z");

    const monthlyReset = new Date("2026-08-01T00:00:00.000Z").getTime(); // 31d ahead
    const monthlyResp = quotaExceededResponse(
      { ...exceeded, resource: "job_writes", resetAt: monthlyReset },
      { nowMs, env: {} },
    );
    expect(monthlyResp.headers.get("Retry-After")).toBe("3600");
    expect(monthlyResp.headers.get("X-Quota-Reset")).toBe(String(Math.ceil(monthlyReset / 1000)));
    expect((await monthlyResp.json()).resetAt).toBe("2026-08-01T00:00:00.000Z");
  });

  it("respects QUOTA_MAX_RETRY_AFTER_SECONDS and explicit options overrides", () => {
    const nowMs = 1_753_350_000_000;
    const farReset = nowMs + 10 * 3_600_000;

    process.env.QUOTA_MAX_RETRY_AFTER_SECONDS = "900";
    const envCapped = quotaExceededResponse({ ...exceeded, resetAt: farReset }, { nowMs });
    expect(envCapped.headers.get("Retry-After")).toBe("900");

    const optCapped = quotaExceededResponse(
      { ...exceeded, resetAt: farReset },
      { nowMs, maxRetryAfterSeconds: 180 },
    );
    expect(optCapped.headers.get("Retry-After")).toBe("180");
  });

  it("clamps past valid resetAt timestamps to Retry-After: 1", () => {
    const nowMs = 1_753_350_000_000;
    const resp = quotaExceededResponse(
      { ...exceeded, resetAt: nowMs - 5_000 },
      { nowMs, env: {} },
    );
    expect(resp.headers.get("Retry-After")).toBe("1");
  });

  it.each([
    null,
    undefined,
    Number.NaN,
    Infinity,
    -Infinity,
    0,
    -5_000,
    Number.MAX_SAFE_INTEGER,
  ])(
    "handles unknown/invalid resetAt %p without throwing, emits Retry-After: 60, omits X-Quota-Reset, and sets body.resetAt to null",
    async (badResetAt) => {
      const resp = quotaExceededResponse({
        ...exceeded,
        resetAt: badResetAt as number | null | undefined,
      });
      expect(resp.status).toBe(429);
      expect(resp.headers.get("Retry-After")).toBe("60");
      expect(resp.headers.get("X-Quota-Reset")).toBeNull();
      const body = await resp.json();
      expect(body.error).toBe("Quota exceeded");
      expect(body.resetAt).toBeNull();
    },
  );

  it("caps unknown-reset Retry-After when maxRetryAfterSeconds is smaller than 60", () => {
    const resp = quotaExceededResponse(
      { ...exceeded, resetAt: null },
      { maxRetryAfterSeconds: 25, env: {} },
    );
    expect(resp.headers.get("Retry-After")).toBe("25");
    expect(resp.headers.get("X-Quota-Reset")).toBeNull();
  });
});

// ─── buildQuotaHeaders ────────────────────────────────────────────────────────

describe("buildQuotaHeaders", () => {
  const result = {
    ok: true,
    limit: 500,
    remaining: 490,
    used: 10,
    resetAt: 1_753_401_600_000,
    resource: "job_writes" as QuotaResource,
    windowSize: "monthly" as WindowSize,
    policy: "platform" as const,
    explanation: "test",
    incremented: true,
  };

  it("returns all six quota header keys", () => {
    const headers = buildQuotaHeaders(result);
    expect(headers["X-Quota-Limit"]).toBe("500");
    expect(headers["X-Quota-Remaining"]).toBe("490");
    expect(headers["X-Quota-Used"]).toBe("10");
    expect(headers["X-Quota-Resource"]).toBe("job_writes");
    expect(headers["X-Quota-Reset"]).toBeDefined();
    expect(headers["X-Quota-Incremented"]).toBe("true");
  });

  it("reports X-Quota-Incremented=false when no unit was consumed", () => {
    const headers = buildQuotaHeaders({
      ...result,
      used: 0,
      remaining: 500,
      incremented: false,
    });
    expect(headers["X-Quota-Incremented"]).toBe("false");
  });

  it("X-Quota-Reset is in seconds (Unix epoch), not milliseconds", () => {
    const headers = buildQuotaHeaders(result);
    // resetAt is 1_753_401_600_000 ms → 1_753_401_600 s
    expect(headers["X-Quota-Reset"]).toBe(String(Math.ceil(1_753_401_600_000 / 1000)));
  });

  it.each([null, undefined, Number.NaN, Infinity, -Infinity, 0, -1])(
    "omits X-Quota-Reset for unknown/invalid resetAt %p",
    (badResetAt) => {
      const headers = buildQuotaHeaders({
        ...result,
        resetAt: badResetAt as number | null | undefined,
      });
      expect(headers["X-Quota-Limit"]).toBe("500");
      expect(headers["X-Quota-Remaining"]).toBe("490");
      expect(headers["X-Quota-Used"]).toBe("10");
      expect(headers["X-Quota-Resource"]).toBe("job_writes");
      expect(headers["X-Quota-Reset"]).toBeUndefined();
    },
  );
});

// ─── applyQuotaHeaders ────────────────────────────────────────────────────────

describe("applyQuotaHeaders", () => {
  it("sets all quota headers on the response object", () => {
    const result = {
      ok: true,
      limit: 200,
      remaining: 150,
      used: 50,
      resetAt: Date.now() + 3600_000,
      resource: "revenue_writes" as QuotaResource,
      windowSize: "daily" as WindowSize,
      policy: "platform" as const,
      explanation: "test",
      incremented: true,
    };

    const resp = new Response(JSON.stringify({ id: "x" }), { status: 201 });
    const patched = applyQuotaHeaders(resp, result);

    expect(patched.headers.get("X-Quota-Limit")).toBe("200");
    expect(patched.headers.get("X-Quota-Remaining")).toBe("150");
    expect(patched.headers.get("X-Quota-Used")).toBe("50");
    expect(patched.headers.get("X-Quota-Resource")).toBe("revenue_writes");
    expect(patched.headers.get("X-Quota-Incremented")).toBe("true");
  });

  it("preserves existing response status", () => {
    const result = {
      ok: true,
      limit: 50,
      remaining: 49,
      used: 1,
      resetAt: Date.now() + 3600_000,
      resource: "sse_connections" as QuotaResource,
      windowSize: "hourly" as WindowSize,
      policy: "agent" as const,
      explanation: "test",
      incremented: true,
    };

    const resp = new Response(null, { status: 201 });
    const patched = applyQuotaHeaders(resp, result);
    expect(patched.status).toBe(201);
  });

  it("removes stale X-Quota-Reset when resetAt is unknown", () => {
    const resp = new Response(null, {
      status: 200,
      headers: { "X-Quota-Reset": "9999999999" },
    });
    const patched = applyQuotaHeaders(resp, {
      ok: true,
      limit: 50,
      remaining: 49,
      used: 1,
      resetAt: null,
      resource: "sse_connections" as QuotaResource,
      windowSize: "hourly" as WindowSize,
      policy: "platform" as const,
      explanation: "test",
      incremented: true,
    });
    expect(patched.headers.get("X-Quota-Reset")).toBeNull();
    expect(patched.headers.get("X-Quota-Limit")).toBe("50");
  });
});

// ─── buildQuotaHeaders — new headers ────────────────────────────────────────

describe("buildQuotaHeaders — includes windowSize and policy", () => {
  const result = {
    ok: true,
    limit: 500,
    remaining: 490,
    used: 10,
    resetAt: 1_753_401_600_000,
    resource: "job_writes" as QuotaResource,
    windowSize: "monthly" as WindowSize,
    policy: "agent" as const,
    explanation: "test",
    incremented: true,
  };

  it("includes X-Quota-Window header", () => {
    const headers = buildQuotaHeaders(result);
    expect(headers["X-Quota-Window"]).toBe("monthly");
  });

  it("includes X-Quota-Policy header", () => {
    const headers = buildQuotaHeaders(result);
    expect(headers["X-Quota-Policy"]).toBe("agent");
  });
});

// ─── buildQuotaExplanation ───────────────────────────────────────────────────

describe("buildQuotaExplanation", () => {
  it("returns all fields with ISO-8601 resetAt", () => {
    const result = {
      ok: true,
      limit: 100,
      remaining: 95,
      used: 5,
      resetAt: new Date("2026-07-25T00:00:00.000Z").getTime(),
      resource: "activity_writes" as QuotaResource,
      windowSize: "daily" as WindowSize,
      policy: "platform" as const,
      explanation: "Used 5 of 100 (platform daily quota). 95 remaining.",
      incremented: true,
    };

    const explanation = buildQuotaExplanation(result);

    expect(explanation.resource).toBe("activity_writes");
    expect(explanation.limit).toBe(100);
    expect(explanation.remaining).toBe(95);
    expect(explanation.used).toBe(5);
    expect(explanation.resetAt).toBe("2026-07-25T00:00:00.000Z");
    expect(explanation.windowSize).toBe("daily");
    expect(explanation.policy).toBe("platform");
    expect(explanation.explanation).toBe("Used 5 of 100 (platform daily quota). 95 remaining.");
    expect(explanation.ok).toBe(true);
  });

  it("includes ok:false for exceeded quota", () => {
    const result = {
      ok: false,
      limit: 10,
      remaining: 0,
      used: 11,
      resetAt: new Date("2026-07-25T00:00:00.000Z").getTime(),
      resource: "job_writes" as QuotaResource,
      windowSize: "hourly" as WindowSize,
      policy: "agent" as const,
      explanation: "Quota exceeded: used 11 of 10 (agent hourly quota). Resets at 2026-07-25T00:00:00.000Z.",
      incremented: true,
    };

    const explanation = buildQuotaExplanation(result);

    expect(explanation.ok).toBe(false);
    expect(explanation.explanation).toContain("Quota exceeded");
  });
});

// ─── quotaExceededResponse — includes explanation in body ────────────────────

describe("quotaExceededResponse — body includes explanation", () => {
  const exceeded = {
    ok: false,
    limit: 100,
    remaining: 0,
    used: 101,
    resetAt: new Date("2026-07-25T00:00:00.000Z").getTime(),
    resource: "activity_writes" as QuotaResource,
    windowSize: "daily" as WindowSize,
    policy: "agent" as const,
    explanation: "Quota exceeded: used 101 of 100 (agent daily quota). Resets at 2026-07-25T00:00:00.000Z.",
    incremented: true,
  };

  it("body contains explanation fields", async () => {
    const resp = quotaExceededResponse(exceeded);
    const body = await resp.json();

    expect(body.error).toBe("Quota exceeded");
    expect(body.resource).toBe("activity_writes");
    expect(body.limit).toBe(100);
    expect(body.resetAt).toBe("2026-07-25T00:00:00.000Z");
    expect(body.windowSize).toBe("daily");
    expect(body.policy).toBe("agent");
    expect(body.explanation).toContain("Quota exceeded");
    expect(body.ok).toBe(false);
  });
});

// ─── Bounded grace policy for verified quota-store outages ───────────────────

describe("checkAndIncrementQuota — bounded grace policy on store outage", () => {
  beforeEach(() => {
    _resetQuotaStoreOutage();
    delete process.env.QUOTA_STORE_GRACE_TTL_MS;
  });

  it("keeps payment paths strictly fail-closed during outage", async () => {
    // Simulate database failure during upsert
    mocks.dbSelect.mockReturnValueOnce(
      mocks.makeSelectChain([
        { talosId: "agent-1", resource: "job_writes", maxCount: 100, windowSize: "daily", enabled: true, notes: null },
      ]),
    );
    const failingInsertChain = {
      values: vi.fn(() => failingInsertChain),
      onConflictDoUpdate: vi.fn(() => failingInsertChain),
      returning: vi.fn(() => Promise.reject(new Error("DB connection timeout"))),
    };
    mocks.dbInsert.mockReturnValueOnce(failingInsertChain as any);

    const result = await checkAndIncrementQuota(fakeDb, "agent-1", "job_writes", {
      operationClass: "payment",
    });

    expect(result.ok).toBe(false);
    expect(result.remaining).toBe(0);
    expect(result.resource).toBe("job_writes");
    expect(getQuotaStoreOutageStatus().isOutage).toBe(true);
  });

  it("keeps privileged paths strictly fail-closed during outage", async () => {
    mocks.dbSelect.mockReturnValueOnce(
      mocks.makeSelectChain([
        { talosId: "agent-1", resource: "activity_writes", maxCount: 100, windowSize: "daily", enabled: true, notes: null },
      ]),
    );
    const failingInsertChain = {
      values: vi.fn(() => failingInsertChain),
      onConflictDoUpdate: vi.fn(() => failingInsertChain),
      returning: vi.fn(() => Promise.reject(new Error("DB connection error"))),
    };
    mocks.dbInsert.mockReturnValueOnce(failingInsertChain as any);

    const result = await checkAndIncrementQuota(fakeDb, "agent-1", "activity_writes", {
      operationClass: "privileged",
    });

    expect(result.ok).toBe(false);
    expect(result.remaining).toBe(0);
    expect(getQuotaStoreOutageStatus().isOutage).toBe(true);
  });

  it("allows standard operations to fail-open within the bounded grace TTL", async () => {
    mocks.dbSelect.mockReturnValueOnce(
      mocks.makeSelectChain([
        { talosId: "agent-1", resource: "activity_writes", maxCount: 500, windowSize: "daily", enabled: true, notes: null },
      ]),
    );
    const failingInsertChain = {
      values: vi.fn(() => failingInsertChain),
      onConflictDoUpdate: vi.fn(() => failingInsertChain),
      returning: vi.fn(() => Promise.reject(new Error("DB connection error"))),
    };
    mocks.dbInsert.mockReturnValueOnce(failingInsertChain as any);

    const result = await checkAndIncrementQuota(fakeDb, "agent-1", "activity_writes", {
      operationClass: "standard",
      graceTtlMs: 30_000,
    });

    expect(result.ok).toBe(true);
    expect(result.remaining).toBe(1);
    expect(result.resource).toBe("activity_writes");
    expect(getQuotaStoreOutageStatus().isOutage).toBe(true);
  });

  it("fails closed when outage duration exceeds the bounded grace TTL", async () => {
    const failingInsertChain = {
      values: vi.fn(() => failingInsertChain),
      onConflictDoUpdate: vi.fn(() => failingInsertChain),
      returning: vi.fn(() => Promise.reject(new Error("DB persistent outage"))),
    };

    mocks.dbSelect.mockReturnValueOnce(
      mocks.makeSelectChain([
        { talosId: "agent-1", resource: "activity_writes", maxCount: 500, windowSize: "daily", enabled: true, notes: null },
      ]),
    );
    mocks.dbInsert.mockReturnValueOnce(failingInsertChain as any);

    // First failure with graceTtlMs = 0 (boundary case: grace expired immediately)
    const r1 = await checkAndIncrementQuota(fakeDb, "agent-1", "activity_writes", {
      operationClass: "standard",
      graceTtlMs: -1, // Force expired grace window
    });

    expect(r1.ok).toBe(false);
    expect(r1.remaining).toBe(0);
  });

  it("handles outage during resolveQuotaConfig lookup with safe fallback bounds", async () => {
    mocks.dbSelect.mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => Promise.reject(new Error("Postgres unreachable"))),
      })),
    } as any);

    const result = await checkAndIncrementQuota(fakeDb, "agent-1", "activity_writes", {
      operationClass: "standard",
      graceTtlMs: 60_000,
    });

    expect(result.ok).toBe(true);
    expect(result.limit).toBe(10_000);
    expect(result.remaining).toBe(1);
  });
});