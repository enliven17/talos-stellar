/**
 * Signed proof for a governed lifecycle transition.
 *
 * The wallet signs a message that names the agent, the exact transition
 * requested, the Stellar network, and the time it was signed:
 *
 *   talos:<talosId>:lifecycle:<action>:<network>:<unixMillis>
 *
 * The server only accepts a proof whose agent, action and network equal the
 * request being authorized and whose timestamp is fresh, so a signature
 * collected for another owner action, another transition, another network, or
 * long ago cannot authorize this one.
 */
import { LIFECYCLE_ACTIONS, type LifecycleAction } from "./lifecycle";

/** Proofs signed longer ago than this are rejected as stale. */
export const LIFECYCLE_PROOF_MAX_AGE_MS = 5 * 60 * 1000;

/** Tolerated clock drift for proofs that appear to be signed in the future. */
export const LIFECYCLE_PROOF_MAX_FUTURE_SKEW_MS = 60 * 1000;

const LIFECYCLE_PROOF_PATTERN = /^talos:([^:\s]+):lifecycle:([a-z]+):([a-z]+):(\d{13})$/;

export type LifecycleProofRejection =
  | "malformed"
  | "wrong-talos"
  | "wrong-action"
  | "wrong-network"
  | "stale"
  | "future-dated";

export type LifecycleProofResult =
  | { ok: true; action: LifecycleAction; network: string; timestamp: number }
  | { ok: false; reason: LifecycleProofRejection; message: string };

/** Build the message a wallet signs to request `action` on `talosId`. */
export function createLifecycleProofMessage(
  talosId: string,
  action: LifecycleAction,
  network: string,
  nowMs: number = Date.now(),
): string {
  return `talos:${talosId}:lifecycle:${action}:${network}:${Math.trunc(nowMs)}`;
}

export interface LifecycleProofExpectation {
  talosId: string;
  /** The action in the request body, which the proof must name. */
  action: string;
  /** The Stellar network this deployment serves. */
  network: string;
  nowMs?: number;
}

/**
 * Check that `message` is a fresh proof for exactly the requested transition.
 * Signature verification is separate; this only validates what was signed.
 */
export function verifyLifecycleProofMessage(
  message: string,
  expected: LifecycleProofExpectation,
): LifecycleProofResult {
  const match = LIFECYCLE_PROOF_PATTERN.exec(message);
  if (!match) {
    return {
      ok: false,
      reason: "malformed",
      message: "Signature message must use format talos:<id>:lifecycle:<action>:<network>:<timestamp>",
    };
  }

  const [, talosId, action, network, timestampRaw] = match;

  if (talosId !== expected.talosId) {
    return { ok: false, reason: "wrong-talos", message: "Signature message is for a different TALOS" };
  }

  if (
    action !== expected.action ||
    !(LIFECYCLE_ACTIONS as readonly string[]).includes(action)
  ) {
    return {
      ok: false,
      reason: "wrong-action",
      message: "Signature message does not authorize the requested transition",
    };
  }

  if (network !== expected.network) {
    return {
      ok: false,
      reason: "wrong-network",
      message: "Signature message is for a different Stellar network",
    };
  }

  const timestamp = Number(timestampRaw);
  const now = expected.nowMs ?? Date.now();
  if (timestamp - now > LIFECYCLE_PROOF_MAX_FUTURE_SKEW_MS) {
    return { ok: false, reason: "future-dated", message: "Signature message timestamp is in the future" };
  }
  if (now - timestamp > LIFECYCLE_PROOF_MAX_AGE_MS) {
    return { ok: false, reason: "stale", message: "Signature message has expired" };
  }

  return { ok: true, action: action as LifecycleAction, network, timestamp };
}
