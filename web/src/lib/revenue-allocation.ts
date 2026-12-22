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
import { USDC_DECIMALS, formatUsdcUnits, parseUsdcUnits } from "./parse-price";

/** 1 USDC = 10_000_000 stroops on Stellar. */
const USDC_SCALE = BigInt(10) ** BigInt(USDC_DECIMALS);

/**
 * Render stroops as a fixed-point USDC decimal string.
 *
 * `decimals` defaults to 7 (full stroop precision). When fewer decimals are
 * requested the value is rounded half-up to that precision — used for the
 * numeric(18,6) dividend history column.
 */
export function stroopsToUsdc(
  stroops: bigint,
  decimals: number = USDC_DECIMALS,
): string {
  if (decimals === USDC_DECIMALS) {
    if (stroops < BigInt(0)) {
      throw new RangeError("USDC stroop amount must be non-negative");
    }
    return formatUsdcUnits(stroops, { fixed: true });
  }

  const negative = stroops < BigInt(0);
  let abs = negative ? -stroops : stroops;

  if (decimals < USDC_DECIMALS) {
    const step = USDC_SCALE / BigInt(10) ** BigInt(decimals);
    abs = (abs + step / BigInt(2)) / step;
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
  if (totalRevenueStroops === null || totalRevenueStroops <= BigInt(0))
    return null;

  const sharePercent = BigInt(Math.trunc(opts.investorSharePercent));
  if (sharePercent < BigInt(0)) return null;
  const distributableStroops =
    (totalRevenueStroops * sharePercent) / BigInt(100);

  const weights = opts.patrons.map((p) => ({
    key: p.key,
    pulseAmount: Math.max(0, Math.trunc(p.pulseAmount)),
    weight: BigInt(Math.max(0, Math.trunc(p.pulseAmount))),
  }));
  const totalPulse = weights.reduce((s, w) => s + w.weight, BigInt(0));

  if (totalPulse <= BigInt(0) || distributableStroops <= BigInt(0)) {
    return {
      totalRevenueStroops,
      distributableStroops,
      shares: weights.map((w) => ({
        key: w.key,
        pulseAmount: w.pulseAmount,
        stroops: BigInt(0),
      })),
      remainderDistributedStroops: BigInt(0),
    };
  }

  const floors = weights.map((w) => {
    const numerator = distributableStroops * w.weight;
    return { base: numerator / totalPulse, rem: numerator % totalPulse };
  });

  let leftover =
    distributableStroops - floors.reduce((s, f) => s + f.base, BigInt(0));
  const remainderDistributed = leftover;

  // Largest fractional remainder first; ties broken by patron key then input
  // index so the assignment is identical for identical inputs regardless of
  // the order rows come back from the database.
  const order = floors
    .map((_, i) => i)
    .sort((a, b) => {
      if (floors[a].rem !== floors[b].rem)
        return floors[a].rem > floors[b].rem ? -1 : 1;
      const ka = weights[a].key;
      const kb = weights[b].key;
      if (ka !== kb) return ka < kb ? -1 : 1;
      return a - b;
    });

  const bonus = new Map<number, bigint>();
  for (const i of order) {
    if (leftover <= BigInt(0)) break;
    bonus.set(i, BigInt(1));
    leftover -= BigInt(1);
  }

  return {
    totalRevenueStroops,
    distributableStroops,
    shares: weights.map((w, i) => ({
      key: w.key,
      pulseAmount: w.pulseAmount,
      stroops: floors[i].base + (bonus.get(i) ?? BigInt(0)),
    })),
    remainderDistributedStroops: remainderDistributed,
  };
}
