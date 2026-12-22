/**
 * Owner transfer preview — pure, I/O-free module.
 *
 * Before executing an ownership transfer the caller may request a preview
 * that shows exactly which permissions and obligations would be affected,
 * without committing any change.  This module defines the preview type and
 * its builder so the logic can be tested without a database.
 */

import { formatUsdcUnits, parseUsdcUnits, USDC_DECIMALS } from "@/lib/parse-price";

// ── Types ────────────────────────────────────────────────────────────────────

export interface OwnerTransferPreview {
  /** ID of the agent whose ownership is being transferred. */
  agentId: string;
  /** Current owner Stellar G-address (creatorPublicKey). */
  currentOwner: string | null;
  /** Permissions held by the current owner that will transfer to the new owner. */
  affectedPermissions: string[];
  /**
   * Outstanding obligations the new owner inherits.
   * These do not block the transfer but are surfaced so both parties are aware.
   */
  pendingObligations: {
    /** Jobs in a non-terminal state at preview time. */
    pendingJobs: number;
    /**
     * Revenue not yet distributed to patrons, serialized as an exact plain
     * base-10 decimal string (e.g. `"0"`, `"0.2"`, `"9007199254740993"`).
     * Computed in integer Stellar USDC stroops (up to 7 decimal places) so
     * values never drift through IEEE-754 floating-point arithmetic.
     */
    undistributedRevenueUSDC: string;
    /** Active patron count (token holders affected by the ownership change). */
    activePatronCount: number;
  };
  /** ISO timestamp of when the preview was generated. */
  previewedAt: string;
}

export interface OwnerTransferPreviewInput {
  agentId: string;
  currentOwner: string | null;
  grantedPermissions: readonly string[];
  pendingJobs: number;
  /** Exact non-negative decimal string produced by {@link computeUndistributedRevenueUSDC}. */
  undistributedRevenueUSDC: string;
  activePatronCount: number;
}

// ── Exact USDC arithmetic ────────────────────────────────────────────────────

/**
 * Subtract completed dividend totals from recorded revenue totals in exact
 * integer Stellar USDC stroops (10^-7 USDC) and return a plain base-10 decimal
 * string with trailing fractional zeros trimmed.
 *
 * Clamps to `"0"` when distributed dividends equal or exceed recorded revenue.
 * Throws a {@link RangeError} if either input is not a non-negative plain
 * decimal string with at most {@link USDC_DECIMALS} (7) fractional digits.
 */
export function computeUndistributedRevenueUSDC(
  revenueTotal: string,
  dividendTotal: string,
): string {
  const revenueUnits = parseUsdcUnits(revenueTotal);
  if (revenueUnits === null) {
    throw new RangeError(
      `Revenue total must be a non-negative decimal string with at most ${USDC_DECIMALS} decimal places`,
    );
  }
  const dividendUnits = parseUsdcUnits(dividendTotal);
  if (dividendUnits === null) {
    throw new RangeError(
      `Dividend total must be a non-negative decimal string with at most ${USDC_DECIMALS} decimal places`,
    );
  }

  const diffUnits = revenueUnits > dividendUnits ? revenueUnits - dividendUnits : BigInt(0);
  return formatUsdcUnits(diffUnits);
}

// ── Builder ──────────────────────────────────────────────────────────────────

/**
 * Build an {@link OwnerTransferPreview} from pre-fetched agent state.
 * No mutations; safe to call on every GET.
 */
export function buildOwnerTransferPreview(
  input: OwnerTransferPreviewInput,
  now: Date = new Date(),
): OwnerTransferPreview {
  return {
    agentId: input.agentId,
    currentOwner: input.currentOwner,
    affectedPermissions: [...input.grantedPermissions],
    pendingObligations: {
      pendingJobs: input.pendingJobs,
      undistributedRevenueUSDC: input.undistributedRevenueUSDC,
      activePatronCount: input.activePatronCount,
    },
    previewedAt: now.toISOString(),
  };
}

/** Canonical message the current owner signs to authorise a transfer. */
export function ownerTransferMessage(id: string, expectedOwner: string, newOwner: string): string {
  return `owner-transfer:${id}:${expectedOwner}:${newOwner}`;
}
