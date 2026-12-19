/**
 * Exact USDC revenue-share allocation in Stellar stroops.
 *
 * Revenue (`tls_revenues.amount`, numeric(18,6)) and patron Pulse holdings
 * (`tls_patrons.pulseAmount`, integer) are combined with `bigint` arithmetic
 * so patron shares never drift through floating-point ratios. Shares are
 * computed in stroops (1 USDC = 10_000_000 stroops, the smallest unit the
 * Stellar network can transfer).
 *
 * Remainder rule (deterministic for identical inputs):
 *   1. Each patron's floor share is `distributableStroops * pulse / totalPulse`.
 *   2. The leftover stroops (`distributableStroops - sum(floor shares)`, always
 *      fewer than the number of patrons) are assigned one stroop each to the
 *      patrons with the largest fractional remainder
 *      `(distributableStroops * pulse) mod totalPulse`. Ties are broken by
 *      patron key (Stellar public key) ascending, then input order, so the
 *      result does not depend on database row ordering.
 *
 * As a result `sum(shares) === distributableStroops` exactly. Any stroops not
 * covered by successful transfers (e.g. failed payments) are reported by the
 * caller as the unpaid remainder, so `transferred + remainder === distributable`
 * holds for every outcome.
 */
import { USDC_DECIMALS, parseUsdcUnits } from "./parse-price";

/** 1 USDC = 10_000_000 stroops on Stellar. */
const USDC_SCALE = BigInt(10) ** BigInt(USDC_DECIMALS);

/**
 * Render stroops as a fixed-point USDC decimal string.
 *
 * `decimals` defaults to 7 (full stroop precision). When fewer decimals are
 * requested the value is rounded half-up to that precision — used for the
 * numeric(18,6) dividend history column.
 */
export function stroopsToUsdc(stroops: bigint, decimals: number = USDC_DECIMALS): string {
  const negative = stroops < 0n;
  let abs = negative ? -stroops : stroops;

  if (decimals < USDC_DECIMALS) {
    const step = USDC_SCALE / BigInt(10) ** BigInt(decimals);
    abs = (abs + step / 2n) / step;
  }

  const scale = BigInt(10) ** BigInt(decimals);
  const intPart = abs / scale;
  if (decimals === 0) return `${negative ? "-" : ""}${intPart.toString()}`;
  const fracPart = (abs % scale).toString().padStart(decimals, "0");
  return `${negative ? "-" : ""}${intPart.toString()}.${fracPart}`;
}

export interface PatronShareInput {
  /** Stable patron identifier (Stellar public key). */
  key: string;
  /** Integer Mitos/Pulse units held by the patron. */
  pulseAmount: number;
}

export interface RevenueShareAllocation {
  key: string;
  pulseAmount: number;
  /** Exact patron share in stroops (10^-7 USDC). */
  stroops: bigint;
}

export interface RevenueAllocationPlan {
  totalRevenueStroops: bigint;
  distributableStroops: bigint;
  /** Per-patron shares in input order; `sum(share.stroops) === distributableStroops`. */
  shares: RevenueShareAllocation[];
  /** Stroops distributed as deterministic rounding remainder (largest remainder first). */
  remainderDistributedStroops: bigint;
}

/**
 * Plan a revenue distribution in exact stroops.
 *
 * Returns `null` when the revenue total is missing, unparseable, or
 * non-positive — callers should map that to their existing "no revenue"
 * error. A zero or negative investor share yields an all-zero plan.
 */
export function planRevenueDistribution(opts: {
  /** Revenue total as a decimal string (numeric(18,6) column value). */
  totalRevenue: string;
  /** Integer percent of revenue distributed to patrons (e.g. 25). */
  investorSharePercent: number;
  patrons: PatronShareInput[];
}): RevenueAllocationPlan | null {
  const totalRevenueStroops = parseUsdcUnits(opts.totalRevenue);
  if (totalRevenueStroops === null || totalRevenueStroops <= 0n) return null;

  const sharePercent = BigInt(Math.trunc(opts.investorSharePercent));
  if (sharePercent < 0n) return null;
  const distributableStroops = (totalRevenueStroops * sharePercent) / 100n;

  const weights = opts.patrons.map((p) => ({
    key: p.key,
    pulseAmount: Math.max(0, Math.trunc(p.pulseAmount)),
    weight: BigInt(Math.max(0, Math.trunc(p.pulseAmount))),
  }));
  const totalPulse = weights.reduce((s, w) => s + w.weight, 0n);

  if (totalPulse <= 0n || distributableStroops <= 0n) {
    return {
      totalRevenueStroops,
      distributableStroops,
      shares: weights.map((w) => ({ key: w.key, pulseAmount: w.pulseAmount, stroops: 0n })),
      remainderDistributedStroops: 0n,
    };
  }

  const floors = weights.map((w) => {
    const numerator = distributableStroops * w.weight;
    return { base: numerator / totalPulse, rem: numerator % totalPulse };
  });

  let leftover = distributableStroops - floors.reduce((s, f) => s + f.base, 0n);
  const remainderDistributed = leftover;

  // Largest fractional remainder first; ties broken by patron key then input
  // index so the assignment is identical for identical inputs regardless of
  // the order rows come back from the database.
  const order = floors
    .map((_, i) => i)
    .sort((a, b) => {
      if (floors[a].rem !== floors[b].rem) return floors[a].rem > floors[b].rem ? -1 : 1;
      const ka = weights[a].key;
      const kb = weights[b].key;
      if (ka !== kb) return ka < kb ? -1 : 1;
      return a - b;
    });

  const bonus = new Map<number, bigint>();
  for (const i of order) {
    if (leftover <= 0n) break;
    bonus.set(i, 1n);
    leftover -= 1n;
  }

  return {
    totalRevenueStroops,
    distributableStroops,
    shares: weights.map((w, i) => ({
      key: w.key,
      pulseAmount: w.pulseAmount,
      stroops: floors[i].base + (bonus.get(i) ?? 0n),
    })),
    remainderDistributedStroops: remainderDistributed,
  };
}
