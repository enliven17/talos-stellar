/**
 * Unit tests for exact stroop revenue-share allocation.
 *
 * Covers the acceptance criteria for issue #1705:
 *   - shares are computed in bigint stroops (no floating-point drift),
 *   - sum(shares) === distributableStroops exactly,
 *   - the rounding remainder is assigned deterministically,
 *   - the plan is independent of patron input ordering.
 */
import { describe, it, expect } from "vitest";
import {
  planRevenueDistribution,
  stroopsToUsdc,
} from "@/lib/revenue-allocation";

const sumStroops = (shares: { stroops: bigint }[]) =>
  shares.reduce((s, share) => s + share.stroops, 0n);

describe("stroopsToUsdc", () => {
  it("formats stroops with 7 decimal places by default", () => {
    expect(stroopsToUsdc(0n)).toBe("0.0000000");
    expect(stroopsToUsdc(1n)).toBe("0.0000001");
    expect(stroopsToUsdc(10_000_000n)).toBe("1.0000000");
    expect(stroopsToUsdc(12_345_678n)).toBe("1.2345678");
  });

  it("rounds half-up when rendering fewer decimals (numeric(18,6) column)", () => {
    expect(stroopsToUsdc(15n, 6)).toBe("0.000002"); // 1.5 micro-USDC -> 2
    expect(stroopsToUsdc(14n, 6)).toBe("0.000001");
    expect(stroopsToUsdc(123_456_789n, 6)).toBe("12.345679");
  });
});

describe("planRevenueDistribution", () => {
  it("returns null for missing, zero, or unparseable revenue", () => {
    const patrons = [{ key: "GA", pulseAmount: 100 }];
    for (const totalRevenue of ["0", "0.000000", "-1", "not-a-number"]) {
      expect(
        planRevenueDistribution({
          totalRevenue,
          investorSharePercent: 25,
          patrons,
        }),
      ).toBeNull();
    }
  });

  it("conserves the distributable amount exactly and assigns the remainder deterministically", () => {
    // 10 USDC revenue, 34% to patrons -> 34_000_000 stroops.
    // Three equal patrons of 100 pulse each: floor shares are 11_333_333
    // with a 1-stroop remainder; equal fractional remainders are tie-broken
    // by patron key ascending, so "GA" receives the extra stroop every run.
    const plan = planRevenueDistribution({
      totalRevenue: "10.000000",
      investorSharePercent: 34,
      patrons: [
        { key: "GB", pulseAmount: 100 },
        { key: "GA", pulseAmount: 100 },
        { key: "GC", pulseAmount: 100 },
      ],
    });

    expect(plan).not.toBeNull();
    expect(plan!.distributableStroops).toBe(34_000_000n);
    expect(sumStroops(plan!.shares)).toBe(plan!.distributableStroops);
    expect(plan!.remainderDistributedStroops).toBe(1n);

    const byKey = Object.fromEntries(
      plan!.shares.map((s) => [s.key, s.stroops]),
    );
    expect(byKey).toEqual({
      GA: 11_333_334n,
      GB: 11_333_333n,
      GC: 11_333_333n,
    });
  });

  it("gives the remainder to the largest fractional remainder, not input order", () => {
    // revenue 0.000070 USDC = 700 stroops; 1% share -> 7 distributable stroops.
    // weights 2,1,1 -> floors 3(rem 2), 1(rem 3), 1(rem 3): leftover 2 stroops
    // go to the two patrons with remainder 3 regardless of key ordering.
    const plan = planRevenueDistribution({
      totalRevenue: "0.000070",
      investorSharePercent: 1,
      patrons: [
        { key: "GA", pulseAmount: 2 },
        { key: "GB", pulseAmount: 1 },
        { key: "GC", pulseAmount: 1 },
      ],
    })!;

    expect(plan.distributableStroops).toBe(7n);
    expect(plan.remainderDistributedStroops).toBe(2n);
    const byKey = Object.fromEntries(
      plan.shares.map((s) => [s.key, s.stroops]),
    );
    expect(byKey).toEqual({ GA: 3n, GB: 2n, GC: 2n });
    expect(sumStroops(plan.shares)).toBe(7n);
  });

  it("is deterministic regardless of patron input order", () => {
    const patrons = [
      { key: "GB", pulseAmount: 30 },
      { key: "GA", pulseAmount: 10 },
      { key: "GC", pulseAmount: 20 },
    ];

    const a = planRevenueDistribution({
      totalRevenue: "3.333333",
      investorSharePercent: 17,
      patrons,
    })!;
    const b = planRevenueDistribution({
      totalRevenue: "3.333333",
      investorSharePercent: 17,
      patrons: [...patrons].reverse(),
    })!;

    const byKeyA = Object.fromEntries(a.shares.map((s) => [s.key, s.stroops]));
    const byKeyB = Object.fromEntries(b.shares.map((s) => [s.key, s.stroops]));
    expect(byKeyA).toEqual(byKeyB);
    expect(sumStroops(a.shares)).toBe(a.distributableStroops);
    expect(sumStroops(b.shares)).toBe(b.distributableStroops);
  });

  it("conserves exactly across awkward revenue/share/patron combinations", () => {
    const cases: Array<
      [string, number, { key: string; pulseAmount: number }[]]
    > = [
      [
        "0.000001",
        25,
        [
          { key: "GA", pulseAmount: 3 },
          { key: "GB", pulseAmount: 7 },
        ],
      ],
      [
        "999.999999",
        33,
        [
          { key: "GA", pulseAmount: 1 },
          { key: "GB", pulseAmount: 2 },
          { key: "GC", pulseAmount: 4 },
          { key: "GD", pulseAmount: 8 },
        ],
      ],
      [
        "1.000000",
        100,
        [
          { key: "GA", pulseAmount: 5 },
          { key: "GB", pulseAmount: 5 },
        ],
      ],
      [
        "0.000003",
        33,
        [
          { key: "GA", pulseAmount: 2 },
          { key: "GB", pulseAmount: 1 },
          { key: "GC", pulseAmount: 1 },
        ],
      ],
    ];

    for (const [totalRevenue, share, patrons] of cases) {
      const plan = planRevenueDistribution({
        totalRevenue,
        investorSharePercent: share,
        patrons,
      })!;
      expect(sumStroops(plan.shares)).toBe(plan.distributableStroops);
      // Remainder distributed is always smaller than the patron count.
      expect(plan.remainderDistributedStroops).toBeLessThan(
        BigInt(patrons.length),
      );
    }
  });

  it("matches the previous float computation up to sub-stroop precision", () => {
    // Before the fix: floor(distributable * pulse/total * 1e7)/1e7 per patron.
    // After: exact bigint stroops. For a clean division both agree exactly.
    const plan = planRevenueDistribution({
      totalRevenue: "8.000000",
      investorSharePercent: 25,
      patrons: [
        { key: "GA", pulseAmount: 25 },
        { key: "GB", pulseAmount: 75 },
      ],
    })!;
    expect(plan.distributableStroops).toBe(20_000_000n);
    const byKey = Object.fromEntries(
      plan.shares.map((s) => [s.key, s.stroops]),
    );
    expect(byKey.GA).toBe(5_000_000n);
    expect(byKey.GB).toBe(15_000_000n);
  });

  it("returns an all-zero plan when the investor share is zero", () => {
    const plan = planRevenueDistribution({
      totalRevenue: "10.000000",
      investorSharePercent: 0,
      patrons: [{ key: "GA", pulseAmount: 100 }],
    })!;
    expect(plan.distributableStroops).toBe(0n);
    expect(plan.shares[0].stroops).toBe(0n);
  });

  it("returns zero shares when total pulse is zero", () => {
    const plan = planRevenueDistribution({
      totalRevenue: "10.000000",
      investorSharePercent: 25,
      patrons: [{ key: "GA", pulseAmount: 0 }],
    })!;
    expect(plan.shares[0].stroops).toBe(0n);
    expect(sumStroops(plan.shares)).toBe(0n);
  });
});
