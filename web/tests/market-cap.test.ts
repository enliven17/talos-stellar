/**
 * Coverage for exact leaderboard market-cap computation.
 *
 * Acceptance criteria (issue #1743):
 *   ✓ calculateMarketCap multiplies decimal price × integer supply in exact
 *     units (no IEEE-754 drift, no MAX_SAFE_INTEGER overflow)
 *   ✓ The product is serialised as a plain decimal string
 *   ✓ The leaderboard route emits that string while leaving pagination
 *     cursors (totalRevenue desc, id desc) untouched
 *   ✓ Boundary / failure inputs (null, malformed, non-finite, negative,
 *     sub-scale precision) degrade to null instead of NaN
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// ─── Shared DB mock (same shape as leaderboard-pagination tests) ──────────────
const mocks = vi.hoisted(() => {
  let pendingRows: unknown[] = [];

  function buildChain(rows: unknown[]) {
    const obj: Record<string, unknown> = {};
    for (const m of ["from", "where", "orderBy", "leftJoin", "innerJoin", "groupBy", "as"]) {
      obj[m] = vi.fn(() => obj);
    }
    obj.limit = vi.fn(() => obj);
    obj.then = vi.fn((cb: (v: unknown) => unknown) => Promise.resolve(cb(rows)));
    return obj;
  }

  const mockDb = {
    select: vi.fn(() => buildChain(pendingRows)),
    insert: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
    execute: vi.fn(),
  };

  return {
    mockDb,
    setNextRows(rows: unknown[]) {
      pendingRows = rows;
      mockDb.select.mockImplementation(() => buildChain(rows));
    },
  };
});

vi.mock("@/db", () => ({ db: mocks.mockDb }));

import { calculateMarketCap } from "@/lib/market-cap";
import { GET } from "@/app/api/leaderboard/route";

function leaderboardReq(params: Record<string, string> = {}): NextRequest {
  const u = new URL("http://localhost/api/leaderboard");
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return new NextRequest(u.toString());
}

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "agent-1",
    name: "Alpha Agent",
    category: "finance",
    status: "active",
    pulsePrice: "0.100000",
    totalSupply: 3,
    patronCount: 5,
    activityCount: 20,
    totalRevenue: 123.456789,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── calculateMarketCap unit tests ─────────────────────────────────────────────

describe("calculateMarketCap", () => {
  it("multiplies decimal price and integer supply exactly", () => {
    // 0.1 * 3 === 0.30000000000000004 in IEEE-754 doubles.
    expect(calculateMarketCap("0.1", 3)).toBe("0.3");
    expect(calculateMarketCap("0.7", 3)).toBe("2.1");
    expect(calculateMarketCap("0.000001", 3_000_000)).toBe("3");
  });

  it("keeps database-scale trailing zeros out of the serialised string", () => {
    expect(calculateMarketCap("0.001000", 1_000_000)).toBe("1000");
    expect(calculateMarketCap("1.250000", 4)).toBe("5");
    expect(calculateMarketCap("12.500000", 2)).toBe("25");
  });

  it("stays exact where float multiplication loses precision", () => {
    // Neither `999999999.999999` nor the product is exactly representable as
    // a double, so the previous float implementation drifted here.
    expect(calculateMarketCap("999999999.999999", 2_000_000)).toBe("1999999999999998");
  });

  it("accepts number inputs by way of their decimal string form", () => {
    expect(calculateMarketCap(0.1, 3)).toBe("0.3");
    expect(calculateMarketCap(2, "5")).toBe("10");
  });

  it("returns null for unusable inputs instead of NaN", () => {
    expect(calculateMarketCap(null, 5)).toBeNull();
    expect(calculateMarketCap(undefined, 5)).toBeNull();
    expect(calculateMarketCap("", 5)).toBeNull();
    expect(calculateMarketCap("not-a-price", 5)).toBeNull();
    expect(calculateMarketCap("Infinity", 5)).toBeNull();
    expect(calculateMarketCap(Number.NaN, 5)).toBeNull();
    expect(calculateMarketCap("-0.5", 2)).toBeNull();
    expect(calculateMarketCap("0.100000", null)).toBeNull();
    expect(calculateMarketCap("0.100000", "bogus")).toBeNull();
    expect(calculateMarketCap("0.100000", Number.POSITIVE_INFINITY)).toBeNull();
    expect(calculateMarketCap("1e308", 1e308)).toBeNull();
  });

  it("accepts the full stored column domains and rejects beyond them", () => {
    // numeric(18, 6) tops out at 999999999.999999; integer supply at 2^31-1.
    expect(calculateMarketCap("999999999.999999", 1)).toBe("999999999.999999");
    expect(calculateMarketCap("1", 2_147_483_647)).toBe("2147483647");
    expect(calculateMarketCap("10000000000000", 1)).toBeNull(); // 1e13 price
    expect(calculateMarketCap("1", 2_147_483_648)).toBeNull();
  });

  it("rounds precision beyond the numeric(18, 6) price scale half-up", () => {
    expect(calculateMarketCap("0.0000001", 1)).toBe("0");
    expect(calculateMarketCap("0.0000004", 1_000_000)).toBe("0.4");
    expect(calculateMarketCap("0.0000005", 1_000_000)).toBe("0.5");
  });
});

// ─── Leaderboard route serialisation + cursor stability ───────────────────────

describe("GET /api/leaderboard — market cap serialisation", () => {
  it("serialises marketCap as an exact decimal string per row", async () => {
    mocks.setNextRows([
      makeRow({ id: "agent-1", pulsePrice: "0.1", totalSupply: 3 }),
      makeRow({ id: "agent-2", pulsePrice: "0.000001", totalSupply: 3_000_000 }),
      makeRow({ id: "agent-3", pulsePrice: "999999999.999999", totalSupply: 2_000_000 }),
    ]);

    const res = await GET(leaderboardReq());
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.data).toHaveLength(3);
    expect(body.data[0].marketCap).toBe("0.3");
    expect(body.data[1].marketCap).toBe("3");
    expect(body.data[2].marketCap).toBe("1999999999999998");
    for (const entry of body.data) {
      expect(typeof entry.marketCap).toBe("string");
      expect(entry.marketCap).toMatch(/^-?\d+(\.\d+)?$/);
    }
    // Passthrough fields keep their existing shapes.
    expect(body.data[0].pulsePrice).toBe("0.1");
    expect(body.data[0].totalSupply).toBe(3);
    expect(typeof body.data[0].totalRevenue).toBe("number");
  });

  it("keeps null market caps for rows without a usable price", async () => {
    mocks.setNextRows([
      makeRow({ id: "agent-1", pulsePrice: null }),
      makeRow({ id: "agent-2", pulsePrice: "0.5", totalSupply: 4 }),
    ]);

    const res = await GET(leaderboardReq());
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.data[0].marketCap).toBeNull();
    expect(body.data[1].marketCap).toBe("2");
  });

  it("keeps cursor payloads keyed on totalRevenue and id", async () => {
    mocks.setNextRows([
      makeRow({ id: "agent-9", totalRevenue: "50.500000" }),
      makeRow({ id: "agent-2", totalRevenue: "25.000000" }),
    ]);

    const res = await GET(leaderboardReq({ limit: "1" }));
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.data).toHaveLength(1);
    expect(body.data[0].id).toBe("agent-9");
    expect(body.data[0].marketCap).toBe("0.3");

    const expectedCursor = Buffer.from(
      JSON.stringify(["50.500000", "agent-9"]),
    ).toString("base64");
    expect(body.nextCursor).toBe(expectedCursor);

    // The same cursor shape (string or legacy numeric revenue) is accepted on
    // a follow-up request, so existing leaderboard cursors keep working.
    const next = await GET(leaderboardReq({ limit: "1", cursor: expectedCursor }));
    expect(next.status).toBe(200);
    const nextBody = await next.json();
    expect(nextBody.data[0].id).toBe("agent-9");
    expect(nextBody.data[0].marketCap).toBe("0.3");

    const legacy = await GET(
      leaderboardReq({
        limit: "1",
        cursor: Buffer.from(JSON.stringify([50.5, "agent-9"])).toString("base64"),
      }),
    );
    expect(legacy.status).toBe(200);
    const legacyBody = await legacy.json();
    expect(legacyBody.data[0].marketCap).toBe("0.3");
  });
});
