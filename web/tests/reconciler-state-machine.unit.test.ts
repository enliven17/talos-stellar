/**
 * Unit tests for the finality state machine.
 *
 * Coverage matrix
 * ───────────────
 * transitionFromPending
 *   ✓ poll=confirmed  → CONFIRMING
 *   ✓ poll=failed     → FAILED
 *   ✓ poll=not_found below threshold → stay PENDING (bump count)
 *   ✓ poll=not_found at threshold    → NOT_FOUND
 *   ✓ poll=error (retryable)         → stay PENDING (bump count)
 *   ✓ poll=error (non-retryable)     → stay PENDING (bump count)
 *   ✓ wall-clock expiry              → EXPIRED
 *   ✓ ledger-gap expiry              → EXPIRED
 *   ✓ returns null for non-PENDING record
 *
 * transitionFromConfirming
 *   ✓ currentLedger < depth threshold → stay CONFIRMING (update checkpoint)
 *   ✓ currentLedger ≥ depth threshold → CONFIRMED
 *   ✓ wall-clock expiry              → EXPIRED
 *   ✓ ledger-gap expiry              → EXPIRED
 *   ✓ returns null for non-CONFIRMING record
 *
 * computeTransition
 *   ✓ terminal record → null
 *   ✓ PENDING + poll → delegates to transitionFromPending
 *   ✓ CONFIRMING + null poll → delegates to transitionFromConfirming
 *
 * needsRepair
 *   ✓ CONFIRMED + repairApplied=false → true
 *   ✓ CONFIRMED + repairApplied=true  → false
 *   ✓ FAILED    + repairApplied=false → true
 *   ✓ PENDING   + repairApplied=false → false
 *
 * validateTransition
 *   ✓ PENDING → CONFIRMING (legal)
 *   ✓ PENDING → NOT_FOUND  (legal)
 *   ✓ PENDING → PENDING    (no-op, legal)
 *   ✓ CONFIRMING → CONFIRMED (legal)
 *   ✓ CONFIRMED → PENDING    (illegal — terminal)
 *   ✓ PENDING → CONFIRMED    (illegal — skips CONFIRMING)
 *
 * isWallClockExpired / isLedgerExpired
 *   ✓ expired / not expired cases
 */

import { describe, it, expect } from "vitest";
import {
  transitionFromPending,
  transitionFromConfirming,
  computeTransition,
  needsRepair,
  validateTransition,
  isWallClockExpired,
  isLedgerExpired,
  isTerminal,
  normalizeNetworkPassphrase,
  isMatchingNetwork,
  isAuthorizationFailure,
  isThrottlingFailure,
  isProviderFailure,
  getFailureCategory,
  detectAssociationConflict,
  hasConflictingAssociation,
  canCreditJob,
  formatAssociationConflictError,
  TxAssociationConflictError,
} from "../src/lib/reconciler/state-machine";
import type { TxRecord, ReconcilerConfig, HorizonPollResult } from "../src/lib/reconciler/types";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const BASE_CONFIG: ReconcilerConfig = {
  enabled: true,
  pollIntervalMs: 30_000,
  maxLedgerGap: 120,
  notFoundThreshold: 5,
  batchSize: 50,
  horizonUrl: "https://horizon-testnet.stellar.org",
  confirmationDepth: 2,
};

function makeRecord(overrides: Partial<TxRecord> = {}): TxRecord {
  return {
    id: "rec_1",
    txHash: "abc123def456",
    sourceType: "commerce_job",
    sourceId: "job_1",
    finalityStatus: "PENDING",
    ledgerSubmitted: 1000,
    lastLedgerChecked: null,
    confirmedLedger: null,
    pollCount: 0,
    lastError: null,
    repairApplied: false,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000), // 1 hour from now
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

const CONFIRMED_POLL: HorizonPollResult = { outcome: "confirmed", ledger: 1010, successful: true };
const FAILED_POLL: HorizonPollResult = { outcome: "failed", ledger: 1010, successful: false, detail: "tx_bad_seq" };
const NOT_FOUND_POLL: HorizonPollResult = { outcome: "not_found" };
const ERROR_POLL_RETRYABLE: HorizonPollResult = { outcome: "error", message: "503 Service Unavailable", retryable: true };
const ERROR_POLL_PERMANENT: HorizonPollResult = { outcome: "error", message: "400 Bad Request", retryable: false };
const ERROR_POLL_AUTH: HorizonPollResult = {
  outcome: "error",
  message: "401 Unauthorized",
  retryable: false,
  reasonCode: "UNAUTHORIZED",
};
const ERROR_POLL_THROTTLED: HorizonPollResult = {
  outcome: "error",
  message: "429 Too Many Requests",
  retryable: true,
  reasonCode: "RATE_LIMITED",
};
const ERROR_POLL_PROVIDER: HorizonPollResult = {
  outcome: "error",
  message: "503 Service Unavailable",
  retryable: true,
  reasonCode: "PROVIDER_UNAVAILABLE",
};

// ─── isTerminal ───────────────────────────────────────────────────────────────

describe("isTerminal", () => {
  it("returns false for PENDING", () => {
    expect(isTerminal(makeRecord({ finalityStatus: "PENDING" }))).toBe(false);
  });
  it("returns false for CONFIRMING", () => {
    expect(isTerminal(makeRecord({ finalityStatus: "CONFIRMING" }))).toBe(false);
  });
  it("returns true for CONFIRMED", () => {
    expect(isTerminal(makeRecord({ finalityStatus: "CONFIRMED" }))).toBe(true);
  });
  it("returns true for FAILED", () => {
    expect(isTerminal(makeRecord({ finalityStatus: "FAILED" }))).toBe(true);
  });
  it("returns true for EXPIRED", () => {
    expect(isTerminal(makeRecord({ finalityStatus: "EXPIRED" }))).toBe(true);
  });
  it("returns true for NOT_FOUND", () => {
    expect(isTerminal(makeRecord({ finalityStatus: "NOT_FOUND" }))).toBe(true);
  });
});

// ─── isWallClockExpired ───────────────────────────────────────────────────────

describe("isWallClockExpired", () => {
  it("returns false when expiresAt is null", () => {
    const rec = makeRecord({ expiresAt: null });
    expect(isWallClockExpired(rec)).toBe(false);
  });
  it("returns false when expiry is in the future", () => {
    const rec = makeRecord({ expiresAt: new Date(Date.now() + 10_000) });
    expect(isWallClockExpired(rec, new Date())).toBe(false);
  });
  it("returns true when expiry has passed", () => {
    const rec = makeRecord({ expiresAt: new Date(Date.now() - 1) });
    expect(isWallClockExpired(rec, new Date())).toBe(true);
  });
  it("returns true when expiry equals now", () => {
    const now = new Date();
    const rec = makeRecord({ expiresAt: now });
    expect(isWallClockExpired(rec, now)).toBe(true);
  });
  it.each([new Date(Number.NaN), new Date(Number.POSITIVE_INFINITY)])(
    "returns false for a nonfinite expiry timestamp",
    (expiresAt) => {
      expect(isWallClockExpired(makeRecord({ expiresAt }), new Date())).toBe(false);
    },
  );
});

// ─── isLedgerExpired ──────────────────────────────────────────────────────────

describe("isLedgerExpired", () => {
  it("returns false when ledgerSubmitted is null", () => {
    const rec = makeRecord({ ledgerSubmitted: null });
    expect(isLedgerExpired(rec, 2000, 120)).toBe(false);
  });
  it("returns false when within gap", () => {
    const rec = makeRecord({ ledgerSubmitted: 1000 });
    expect(isLedgerExpired(rec, 1100, 120)).toBe(false);
  });
  it("returns false at the exact boundary", () => {
    const rec = makeRecord({ ledgerSubmitted: 1000 });
    expect(isLedgerExpired(rec, 1120, 120)).toBe(false);
  });
  it("returns true when one past the boundary", () => {
    const rec = makeRecord({ ledgerSubmitted: 1000 });
    expect(isLedgerExpired(rec, 1121, 120)).toBe(true);
  });
});

// ─── transitionFromPending ────────────────────────────────────────────────────

describe("transitionFromPending", () => {
  it("transitions PENDING → CONFIRMING on confirmed poll", () => {
    const rec = makeRecord();
    const update = transitionFromPending(rec, CONFIRMED_POLL, 1010, BASE_CONFIG);
    expect(update?.finalityStatus).toBe("CONFIRMING");
    expect(update?.confirmedLedger).toBe(1010);
    expect(update?.lastError).toBeNull();
    expect(update?.pollCount).toBe(1);
  });

  it("transitions PENDING → FAILED on failed poll", () => {
    const rec = makeRecord();
    const update = transitionFromPending(rec, FAILED_POLL, 1010, BASE_CONFIG);
    expect(update?.finalityStatus).toBe("FAILED");
    expect(update?.lastError).toBe("tx_bad_seq");
    expect(update?.pollCount).toBe(1);
  });

  it("stays PENDING and increments pollCount below notFoundThreshold", () => {
    const rec = makeRecord({ pollCount: 2 });
    const update = transitionFromPending(rec, NOT_FOUND_POLL, 1010, BASE_CONFIG);
    // threshold=5, count goes to 3 — not yet NOT_FOUND
    expect(update?.finalityStatus).toBeUndefined();
    expect(update?.pollCount).toBe(3);
  });

  it("transitions PENDING → NOT_FOUND at notFoundThreshold", () => {
    const rec = makeRecord({ pollCount: 4 }); // threshold=5, 4+1=5 => NOT_FOUND
    const update = transitionFromPending(rec, NOT_FOUND_POLL, 1010, BASE_CONFIG);
    expect(update?.finalityStatus).toBe("NOT_FOUND");
    expect(update?.pollCount).toBe(5);
  });

  it("stays PENDING on retryable error, bumps pollCount", () => {
    const rec = makeRecord({ pollCount: 0 });
    const update = transitionFromPending(rec, ERROR_POLL_RETRYABLE, 1010, BASE_CONFIG);
    expect(update?.finalityStatus).toBeUndefined();
    expect(update?.lastError).toBe("503 Service Unavailable");
    expect(update?.pollCount).toBe(1);
    expect(update?.reasonCode).toBeUndefined();
  });

  it("stays PENDING on non-retryable error, bumps pollCount", () => {
    const rec = makeRecord({ pollCount: 0 });
    const update = transitionFromPending(rec, ERROR_POLL_PERMANENT, 1010, BASE_CONFIG);
    expect(update?.finalityStatus).toBeUndefined();
    expect(update?.pollCount).toBe(1);
    expect(update?.reasonCode).toBeUndefined();
  });

  it("propagates reasonCode from error poll result while preserving lastError", () => {
    const rec = makeRecord({ pollCount: 2 });

    const authUpdate = transitionFromPending(rec, ERROR_POLL_AUTH, 1010, BASE_CONFIG);
    expect(authUpdate?.finalityStatus).toBeUndefined();
    expect(authUpdate?.pollCount).toBe(3);
    expect(authUpdate?.lastError).toBe("401 Unauthorized");
    expect(authUpdate?.reasonCode).toBe("UNAUTHORIZED");
    expect(isAuthorizationFailure(authUpdate?.reasonCode)).toBe(true);
    expect(getFailureCategory(authUpdate?.reasonCode)).toBe("authorization");

    const throttleUpdate = transitionFromPending(rec, ERROR_POLL_THROTTLED, 1010, BASE_CONFIG);
    expect(throttleUpdate?.reasonCode).toBe("RATE_LIMITED");
    expect(isThrottlingFailure(throttleUpdate?.reasonCode)).toBe(true);
    expect(getFailureCategory(throttleUpdate?.reasonCode)).toBe("throttling");

    const providerUpdate = transitionFromPending(rec, ERROR_POLL_PROVIDER, 1010, BASE_CONFIG);
    expect(providerUpdate?.reasonCode).toBe("PROVIDER_UNAVAILABLE");
    expect(isProviderFailure(providerUpdate?.reasonCode)).toBe(true);
    expect(getFailureCategory(providerUpdate?.reasonCode)).toBe("provider_failure");
  });

  it("transitions PENDING → EXPIRED when wall-clock expiry has passed", () => {
    const rec = makeRecord({ expiresAt: new Date(Date.now() - 1) });
    const update = transitionFromPending(rec, NOT_FOUND_POLL, 1010, BASE_CONFIG, new Date());
    expect(update?.finalityStatus).toBe("EXPIRED");
    expect(update?.lastError).toMatch(/expiry/i);
  });

  it("preserves PENDING when expiresAt is nonfinite", () => {
    const rec = makeRecord({ expiresAt: new Date(Number.NaN) });
    expect(transitionFromPending(rec, CONFIRMED_POLL, 1010, BASE_CONFIG)).toBeNull();
  });

  it("transitions PENDING → EXPIRED when ledger gap exceeded", () => {
    const rec = makeRecord({ ledgerSubmitted: 1000, expiresAt: new Date(Date.now() + 99_999) });
    // currentLedger = 1000 + 120 + 1 = 1121
    const update = transitionFromPending(rec, NOT_FOUND_POLL, 1121, BASE_CONFIG);
    expect(update?.finalityStatus).toBe("EXPIRED");
    expect(update?.lastError).toMatch(/ledger gap/i);
  });

  it("returns null for a non-PENDING record", () => {
    const rec = makeRecord({ finalityStatus: "CONFIRMING" });
    const update = transitionFromPending(rec, CONFIRMED_POLL, 1010, BASE_CONFIG);
    expect(update).toBeNull();
  });

  it("wall-clock expiry check fires before ledger-gap check", () => {
    // Both conditions true — wall-clock wins (higher priority)
    const rec = makeRecord({
      expiresAt: new Date(Date.now() - 1),
      ledgerSubmitted: 1000,
    });
    const update = transitionFromPending(rec, NOT_FOUND_POLL, 1200, BASE_CONFIG, new Date());
    expect(update?.finalityStatus).toBe("EXPIRED");
    expect(update?.lastError).toMatch(/wall-clock/i);
  });
});

// ─── transitionFromConfirming ─────────────────────────────────────────────────

describe("transitionFromConfirming", () => {
  it("stays CONFIRMING and updates checkpoint when depth not yet met", () => {
    // confirmedLedger=1010, depth=2, currentLedger=1011 → need 1010+2=1012
    const rec = makeRecord({ finalityStatus: "CONFIRMING", confirmedLedger: 1010 });
    const update = transitionFromConfirming(rec, 1011, BASE_CONFIG);
    expect(update?.finalityStatus).toBeUndefined();
    expect(update?.lastLedgerChecked).toBe(1011);
  });

  it("transitions CONFIRMING → CONFIRMED when depth is met", () => {
    const rec = makeRecord({ finalityStatus: "CONFIRMING", confirmedLedger: 1010 });
    // 1010 + 2 = 1012 — at 1012 should confirm
    const update = transitionFromConfirming(rec, 1012, BASE_CONFIG);
    expect(update?.finalityStatus).toBe("CONFIRMED");
    expect(update?.lastError).toBeNull();
  });

  it("transitions CONFIRMING → CONFIRMED when currentLedger exceeds threshold", () => {
    const rec = makeRecord({ finalityStatus: "CONFIRMING", confirmedLedger: 1010 });
    const update = transitionFromConfirming(rec, 1050, BASE_CONFIG);
    expect(update?.finalityStatus).toBe("CONFIRMED");
  });

  it("transitions CONFIRMING → EXPIRED on wall-clock expiry", () => {
    const rec = makeRecord({
      finalityStatus: "CONFIRMING",
      confirmedLedger: 1010,
      expiresAt: new Date(Date.now() - 1),
    });
    const update = transitionFromConfirming(rec, 1011, BASE_CONFIG, new Date());
    expect(update?.finalityStatus).toBe("EXPIRED");
  });

  it("preserves CONFIRMING when now is nonfinite", () => {
    const rec = makeRecord({ finalityStatus: "CONFIRMING", confirmedLedger: 1010 });
    expect(transitionFromConfirming(rec, 1012, BASE_CONFIG, new Date(Number.NaN))).toBeNull();
  });

  it("transitions CONFIRMING → EXPIRED on ledger gap (counted from ledgerSubmitted)", () => {
    const rec = makeRecord({
      finalityStatus: "CONFIRMING",
      confirmedLedger: 1010,
      ledgerSubmitted: 900,
      expiresAt: new Date(Date.now() + 99_999),
    });
    // 900 + 120 + 1 = 1021 → expired
    const update = transitionFromConfirming(rec, 1021, BASE_CONFIG);
    expect(update?.finalityStatus).toBe("EXPIRED");
  });

  it("returns null for non-CONFIRMING record", () => {
    const rec = makeRecord({ finalityStatus: "PENDING" });
    const update = transitionFromConfirming(rec, 1010, BASE_CONFIG);
    expect(update).toBeNull();
  });
});

// ─── computeTransition ───────────────────────────────────────────────────────

describe("computeTransition", () => {
  it("returns null for a terminal CONFIRMED record", () => {
    const rec = makeRecord({ finalityStatus: "CONFIRMED" });
    const update = computeTransition(rec, CONFIRMED_POLL, 1010, BASE_CONFIG);
    expect(update).toBeNull();
  });

  it("returns null for a terminal FAILED record", () => {
    const rec = makeRecord({ finalityStatus: "FAILED" });
    const update = computeTransition(rec, null, 1010, BASE_CONFIG);
    expect(update).toBeNull();
  });

  it("returns null for PENDING when no poll result is provided", () => {
    const rec = makeRecord({ finalityStatus: "PENDING" });
    const update = computeTransition(rec, null, 1010, BASE_CONFIG);
    expect(update).toBeNull();
  });

  it("delegates to transitionFromPending for PENDING records", () => {
    const rec = makeRecord({ finalityStatus: "PENDING" });
    const update = computeTransition(rec, CONFIRMED_POLL, 1010, BASE_CONFIG);
    expect(update?.finalityStatus).toBe("CONFIRMING");
  });

  it("delegates to transitionFromConfirming for CONFIRMING records (ignores pollResult)", () => {
    const rec = makeRecord({ finalityStatus: "CONFIRMING", confirmedLedger: 1000 });
    const update = computeTransition(rec, CONFIRMED_POLL, 1002, BASE_CONFIG);
    // confirmationDepth=2, 1000+2=1002 → CONFIRMED
    expect(update?.finalityStatus).toBe("CONFIRMED");
  });

  it("rejects non-monotonic ledger observations (regression)", () => {
    const rec = makeRecord({ finalityStatus: "PENDING", lastLedgerChecked: 1010 });
    // currentLedger is 1000, which is < lastLedgerChecked 1010
    const update = computeTransition(rec, CONFIRMED_POLL, 1000, BASE_CONFIG);
    expect(update?.lastError).toMatch(/regression/i);
    expect(update?.lastLedgerChecked).toBeUndefined(); // Should not update
    expect(update?.finalityStatus).toBeUndefined(); // Should not change state
  });
});

// ─── needsRepair ─────────────────────────────────────────────────────────────

describe("needsRepair", () => {
  it("returns true for CONFIRMED + repairApplied=false", () => {
    expect(needsRepair(makeRecord({ finalityStatus: "CONFIRMED", repairApplied: false }))).toBe(true);
  });

  it("returns false for CONFIRMED + repairApplied=true", () => {
    expect(needsRepair(makeRecord({ finalityStatus: "CONFIRMED", repairApplied: true }))).toBe(false);
  });

  it("returns true for FAILED + repairApplied=false", () => {
    expect(needsRepair(makeRecord({ finalityStatus: "FAILED", repairApplied: false }))).toBe(true);
  });

  it("returns true for EXPIRED + repairApplied=false", () => {
    expect(needsRepair(makeRecord({ finalityStatus: "EXPIRED", repairApplied: false }))).toBe(true);
  });

  it("returns true for NOT_FOUND + repairApplied=false", () => {
    expect(needsRepair(makeRecord({ finalityStatus: "NOT_FOUND", repairApplied: false }))).toBe(true);
  });

  it("returns false for PENDING (not terminal)", () => {
    expect(needsRepair(makeRecord({ finalityStatus: "PENDING", repairApplied: false }))).toBe(false);
  });

  it("returns false for CONFIRMING (not terminal)", () => {
    expect(needsRepair(makeRecord({ finalityStatus: "CONFIRMING", repairApplied: false }))).toBe(false);
  });
});

// ─── validateTransition ──────────────────────────────────────────────────────

describe("validateTransition", () => {
  // Legal transitions
  it("accepts PENDING → CONFIRMING", () => {
    expect(validateTransition("PENDING", "CONFIRMING")).toBeNull();
  });
  it("accepts PENDING → FAILED", () => {
    expect(validateTransition("PENDING", "FAILED")).toBeNull();
  });
  it("accepts PENDING → EXPIRED", () => {
    expect(validateTransition("PENDING", "EXPIRED")).toBeNull();
  });
  it("accepts PENDING → NOT_FOUND", () => {
    expect(validateTransition("PENDING", "NOT_FOUND")).toBeNull();
  });
  it("accepts CONFIRMING → CONFIRMED", () => {
    expect(validateTransition("CONFIRMING", "CONFIRMED")).toBeNull();
  });
  it("accepts CONFIRMING → FAILED", () => {
    expect(validateTransition("CONFIRMING", "FAILED")).toBeNull();
  });
  it("accepts CONFIRMING → EXPIRED", () => {
    expect(validateTransition("CONFIRMING", "EXPIRED")).toBeNull();
  });
  it("accepts no-op same-state transitions", () => {
    expect(validateTransition("PENDING", "PENDING")).toBeNull();
    expect(validateTransition("CONFIRMED", "CONFIRMED")).toBeNull();
  });

  // Illegal: leaving terminal states
  it("rejects CONFIRMED → PENDING (terminal)", () => {
    expect(validateTransition("CONFIRMED", "PENDING")).not.toBeNull();
  });
  it("rejects FAILED → CONFIRMING (terminal)", () => {
    expect(validateTransition("FAILED", "CONFIRMING")).not.toBeNull();
  });
  it("rejects EXPIRED → PENDING (terminal)", () => {
    expect(validateTransition("EXPIRED", "PENDING")).not.toBeNull();
  });
  it("rejects NOT_FOUND → CONFIRMED (terminal)", () => {
    expect(validateTransition("NOT_FOUND", "CONFIRMED")).not.toBeNull();
  });

  // Illegal: skipping states
  it("rejects PENDING → CONFIRMED (must go through CONFIRMING)", () => {
    expect(validateTransition("PENDING", "CONFIRMED")).not.toBeNull();
  });
});

// ─── Edge cases ───────────────────────────────────────────────────────────────

describe("State machine edge cases", () => {
  it("handles confirmationDepth=1 (immediate confirmation)", () => {
    const config = { ...BASE_CONFIG, confirmationDepth: 1 };
    const rec = makeRecord({ finalityStatus: "CONFIRMING", confirmedLedger: 1010 });
    const update = transitionFromConfirming(rec, 1011, config);
    expect(update?.finalityStatus).toBe("CONFIRMED");
  });

  it("handles confirmationDepth=0 (instant confirmation)", () => {
    const config = { ...BASE_CONFIG, confirmationDepth: 0 };
    const rec = makeRecord({ finalityStatus: "CONFIRMING", confirmedLedger: 1010 });
    const update = transitionFromConfirming(rec, 1010, config);
    expect(update?.finalityStatus).toBe("CONFIRMED");
  });

  it("handles a record with null confirmedLedger in CONFIRMING (stays CONFIRMING)", () => {
    const rec = makeRecord({ finalityStatus: "CONFIRMING", confirmedLedger: null, ledgerSubmitted: null });
    const update = transitionFromConfirming(rec, 9999, BASE_CONFIG);
    // confirmedLedger is null → can't compute depth → just update checkpoint
    expect(update?.finalityStatus).toBeUndefined();
    expect(update?.lastLedgerChecked).toBe(9999);
  });

  it("duplicate poll result on already-expiring record returns EXPIRED, not CONFIRMING", () => {
    const rec = makeRecord({
      expiresAt: new Date(Date.now() - 1),
      finalityStatus: "PENDING",
      pollCount: 0,
    });
    const update = computeTransition(rec, CONFIRMED_POLL, 1010, BASE_CONFIG, new Date());
    expect(update?.finalityStatus).toBe("EXPIRED");
  });

  it("notFoundThreshold=1 immediately goes to NOT_FOUND on first miss", () => {
    const config = { ...BASE_CONFIG, notFoundThreshold: 1 };
    const rec = makeRecord({ pollCount: 0 });
    const update = transitionFromPending(rec, NOT_FOUND_POLL, 1010, config);
    expect(update?.finalityStatus).toBe("NOT_FOUND");
  });
});

// ─── Network Identity Pinning & Observation Rejection ─────────────────────────

describe("Network Identity Pinning & Observation Rejection", () => {
  const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
  const MAINNET_PASSPHRASE = "Public Global Stellar Network ; September 2015";

  describe("normalizeNetworkPassphrase", () => {
    it("normalises 'testnet' shorthand to SDF testnet passphrase", () => {
      expect(normalizeNetworkPassphrase("testnet")).toBe(TESTNET_PASSPHRASE);
      expect(normalizeNetworkPassphrase("TESTNET")).toBe(TESTNET_PASSPHRASE);
    });

    it("normalises 'mainnet' and 'public' shorthand to SDF public passphrase", () => {
      expect(normalizeNetworkPassphrase("mainnet")).toBe(MAINNET_PASSPHRASE);
      expect(normalizeNetworkPassphrase("public")).toBe(MAINNET_PASSPHRASE);
      expect(normalizeNetworkPassphrase("PUBLIC")).toBe(MAINNET_PASSPHRASE);
    });

    it("preserves custom passphrases as-is", () => {
      const custom = "Private Standalone Network ; January 2026";
      expect(normalizeNetworkPassphrase(custom)).toBe(custom);
    });

    it("handles null, undefined, or empty string safely", () => {
      expect(normalizeNetworkPassphrase(null)).toBeNull();
      expect(normalizeNetworkPassphrase(undefined)).toBeNull();
      expect(normalizeNetworkPassphrase("")).toBeNull();
    });
  });

  describe("isMatchingNetwork", () => {
    it("returns true for matching passphrases", () => {
      expect(isMatchingNetwork(TESTNET_PASSPHRASE, TESTNET_PASSPHRASE)).toBe(true);
      expect(isMatchingNetwork("testnet", TESTNET_PASSPHRASE)).toBe(true);
      expect(isMatchingNetwork(TESTNET_PASSPHRASE, "testnet")).toBe(true);
      expect(isMatchingNetwork("mainnet", MAINNET_PASSPHRASE)).toBe(true);
    });

    it("returns false for mismatched passphrases", () => {
      expect(isMatchingNetwork(TESTNET_PASSPHRASE, MAINNET_PASSPHRASE)).toBe(false);
      expect(isMatchingNetwork("testnet", "mainnet")).toBe(false);
    });

    it("returns true for backward compatibility when either side is omitted", () => {
      expect(isMatchingNetwork(null, TESTNET_PASSPHRASE)).toBe(true);
      expect(isMatchingNetwork(TESTNET_PASSPHRASE, null)).toBe(true);
      expect(isMatchingNetwork(undefined, undefined)).toBe(true);
    });
  });

  describe("transitionFromPending with pinned network identity", () => {
    const pinnedRecord = makeRecord({
      finalityStatus: "PENDING",
      networkPassphrase: TESTNET_PASSPHRASE,
      pollCount: 2,
    });

    it("rejects confirmed observation from a foreign network without transitioning financial state", () => {
      const foreignPoll: HorizonPollResult = {
        outcome: "confirmed",
        ledger: 1050,
        successful: true,
        networkPassphrase: MAINNET_PASSPHRASE,
      };

      const update = transitionFromPending(pinnedRecord, foreignPoll, 1050, BASE_CONFIG);
      expect(update).not.toBeNull();
      expect(update?.finalityStatus).toBeUndefined(); // Stays PENDING
      expect(update?.confirmedLedger).toBeUndefined(); // No financial settlement recorded
      expect(update?.pollCount).toBe(3); // Bumped poll attempt
      expect(update?.lastError).toContain("Rejected observation from foreign network");
      expect(update?.lastError).toContain(MAINNET_PASSPHRASE);
    });

    it("rejects failed observation from a foreign network without transitioning financial state", () => {
      const foreignPoll: HorizonPollResult = {
        outcome: "failed",
        ledger: 1050,
        successful: false,
        detail: "tx_bad_auth",
        networkPassphrase: MAINNET_PASSPHRASE,
      };

      const update = transitionFromPending(pinnedRecord, foreignPoll, 1050, BASE_CONFIG);
      expect(update).not.toBeNull();
      expect(update?.finalityStatus).toBeUndefined(); // Stays PENDING (does not transition to FAILED)
      expect(update?.pollCount).toBe(3);
      expect(update?.lastError).toContain("Rejected observation from foreign network");
    });

    it("rejects not_found observation from a foreign network and avoids NOT_FOUND terminal state", () => {
      const config = { ...BASE_CONFIG, notFoundThreshold: 3 };
      const foreignPoll: HorizonPollResult = {
        outcome: "not_found",
        networkPassphrase: MAINNET_PASSPHRASE,
      };

      const update = transitionFromPending(pinnedRecord, foreignPoll, 1050, config);
      expect(update).not.toBeNull();
      expect(update?.finalityStatus).toBeUndefined(); // Stays PENDING even though pollCount+1 >= threshold
      expect(update?.lastError).toContain("Rejected observation from foreign network");
    });

    it("accepts observation from matching network and transitions normally", () => {
      const matchingPoll: HorizonPollResult = {
        outcome: "confirmed",
        ledger: 1050,
        successful: true,
        networkPassphrase: TESTNET_PASSPHRASE,
      };

      const update = transitionFromPending(pinnedRecord, matchingPoll, 1050, BASE_CONFIG);
      expect(update).not.toBeNull();
      expect(update?.finalityStatus).toBe("CONFIRMING");
      expect(update?.confirmedLedger).toBe(1050);
      expect(update?.lastError).toBeNull();
    });

    it("falls back to config.networkPassphrase when record has no pinned passphrase", () => {
      const unpinnedRecord = makeRecord({
        finalityStatus: "PENDING",
        networkPassphrase: null,
        pollCount: 0,
      });
      const config = { ...BASE_CONFIG, networkPassphrase: TESTNET_PASSPHRASE };
      const foreignPoll: HorizonPollResult = {
        outcome: "confirmed",
        ledger: 1050,
        successful: true,
        networkPassphrase: MAINNET_PASSPHRASE,
      };

      const update = transitionFromPending(unpinnedRecord, foreignPoll, 1050, config);
      expect(update?.finalityStatus).toBeUndefined();
      expect(update?.lastError).toContain("Rejected observation from foreign network");
    });
  });

  describe("transitionFromConfirming with foreign observation", () => {
    it("rejects foreign network observation in CONFIRMING state without confirming", () => {
      const confirmingRecord = makeRecord({
        finalityStatus: "CONFIRMING",
        confirmedLedger: 1000,
        networkPassphrase: TESTNET_PASSPHRASE,
      });
      const foreignPoll: HorizonPollResult = {
        outcome: "confirmed",
        ledger: 1010,
        successful: true,
        networkPassphrase: MAINNET_PASSPHRASE,
      };

      // Depth is satisfied (1010 >= 1000 + 2), but foreign observation must block transition
      const update = transitionFromConfirming(confirmingRecord, 1010, BASE_CONFIG, new Date(), foreignPoll);
      expect(update?.finalityStatus).toBeUndefined(); // Does NOT transition to CONFIRMED
      expect(update?.lastError).toContain("Rejected observation from foreign network");
    });
  });
});

// ─── Association conflict detection ──────────────────────────────────────────

describe("detectAssociationConflict & canCreditJob", () => {
  it("returns null for compatible (idempotent) associations with the same txHash", () => {
    const conflict = detectAssociationConflict(
      { txHash: "abc123def456", sourceType: "commerce_job", sourceId: "job_1" },
      { txHash: "abc123def456", sourceType: "commerce_job", sourceId: "job_1" },
    );
    expect(conflict).toBeNull();
  });

  it("returns null when txHashes differ", () => {
    const conflict = detectAssociationConflict(
      { txHash: "hash_a", sourceType: "commerce_job", sourceId: "job_1" },
      { txHash: "hash_b", sourceType: "commerce_job", sourceId: "job_2" },
    );
    expect(conflict).toBeNull();
  });

  it("detects conflict when one txHash is associated with two different jobs", () => {
    const now = new Date("2026-11-19T00:00:00.000Z");
    const conflict = detectAssociationConflict(
      { txHash: "abc123def456", sourceType: "commerce_job", sourceId: "job_1" },
      { txHash: "abc123def456", sourceType: "commerce_job", sourceId: "job_2" },
      now,
    );

    expect(conflict).not.toBeNull();
    expect(conflict?.txHash).toBe("abc123def456");
    expect(conflict?.existingSourceId).toBe("job_1");
    expect(conflict?.incomingSourceId).toBe("job_2");
    expect(conflict?.detectedAt).toEqual(now);
    expect(formatAssociationConflictError(conflict!)).toContain("ASSOCIATION_CONFLICT:");
  });

  it("detects conflict across case/whitespace differences in txHash and across sourceTypes", () => {
    const conflict = detectAssociationConflict(
      { txHash: "  ABC123DEF456 ", sourceType: "commerce_job", sourceId: "job_1" },
      { txHash: "abc123def456", sourceType: "token_purchase", sourceId: "abc123def456" },
    );

    expect(conflict).not.toBeNull();
    expect(conflict?.existingSourceType).toBe("commerce_job");
    expect(conflict?.incomingSourceType).toBe("token_purchase");
  });

  it("detects conflict when existing sourceId is null and incoming sourceId is non-null", () => {
    const conflict = detectAssociationConflict(
      { txHash: "abc123def456", sourceType: "commerce_job", sourceId: null },
      { txHash: "abc123def456", sourceType: "commerce_job", sourceId: "job_1" },
    );
    expect(conflict).not.toBeNull();
  });

  it("canCreditJob allows CONFIRMED record with only compatible associations", () => {
    const rec = makeRecord({ finalityStatus: "CONFIRMED", sourceId: "job_1" });
    const decision = canCreditJob(rec, [
      { txHash: rec.txHash, sourceType: "commerce_job", sourceId: "job_1" },
    ]);
    expect(decision).toEqual({ allowed: true });
  });

  it("canCreditJob rejects CONFIRMED record when a conflicting job association exists", () => {
    const rec = makeRecord({ finalityStatus: "CONFIRMED", sourceId: "job_2" });
    const decision = canCreditJob(rec, [
      { txHash: rec.txHash, sourceType: "commerce_job", sourceId: "job_1" },
    ]);
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.conflict?.existingSourceId).toBe("job_1");
      expect(decision.conflict?.incomingSourceId).toBe("job_2");
    }
  });

  it("canCreditJob rejects non-CONFIRMED record even without association conflicts", () => {
    const rec = makeRecord({ finalityStatus: "CONFIRMING", sourceId: "job_1" });
    const decision = canCreditJob(rec, [
      { txHash: rec.txHash, sourceType: "commerce_job", sourceId: "job_1" },
    ]);
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.conflict).toBeUndefined();
      expect(decision.reason).toContain("CONFIRMING");
    }
  });

  it("hasConflictingAssociation and TxAssociationConflictError preserve conflict metadata", () => {
    const rec = makeRecord({ sourceId: "job_2" });
    const conflict = hasConflictingAssociation(rec, [
      { txHash: "other_hash", sourceType: "commerce_job", sourceId: "job_9" },
      { txHash: rec.txHash, sourceType: "commerce_job", sourceId: "job_1" },
    ]);
    expect(conflict).not.toBeNull();
    const err = new TxAssociationConflictError(conflict!);
    expect(err.name).toBe("TxAssociationConflictError");
    expect(err.conflict).toEqual(conflict);
  });
});
