/**
 * Action-specific, timestamped owner-proof messages for privileged agent
 * operations that require an ED25519 Stellar wallet signature.
 *
 * ## Problem
 * Checking only that `message.includes(talosId)` lets a signature produced for
 * any owner action (retire, regenerate-key, …) authorize a different action on
 * the same TALOS. Binding the message to a named action prevents this
 * cross-action replay.
 *
 * ## Format
 *
 *   talos:<action>:<talosId>:<isoTimestamp>
 *
 * - `<action>` is a lowercase hyphenated verb that names exactly one endpoint
 *   (e.g. "delete-agent", "retire-agent", "regenerate-key").
 * - `<talosId>` is the TALOS identifier from the URL path parameter.
 * - `<isoTimestamp>` is an ISO 8601 date-time string (e.g. 2024-01-15T10:30:00Z).
 *   The route handler validates this against a freshness window and rejects
 *   proofs that are too old or timestamped in the future.
 *
 * ## Validity window
 * Owner proofs are valid for at most {@link OWNER_PROOF_MAX_AGE_SECONDS}
 * seconds. Proofs with a timestamp outside this window are rejected with
 * HTTP 400. Callers must generate a fresh proof for every request.
 *
 * ## Cross-action replay prevention
 * A proof for `delete-agent` cannot authorize `retire-agent` or any other
 * action because the action token is part of the signed payload.
 *
 * ## Cross-TALOS replay prevention
 * The TALOS ID is embedded in the signed payload, so a proof produced for
 * TALOS `abc` cannot authorize an operation on TALOS `xyz`.
 */

/** All recognized action tokens for owner-proof messages. */
export type OwnerProofAction =
  | "delete-agent"
  | "retire-agent"
  | "regenerate-key";

/**
 * Maximum age in seconds that an owner-proof timestamp may be in the past.
 * Proofs older than this window are rejected.
 */
export const OWNER_PROOF_MAX_AGE_SECONDS = 5 * 60; // 5 minutes

/**
 * Build a canonical owner-proof message string.
 *
 * The caller signs this string with their Stellar ED25519 private key and
 * sends the resulting base64 signature alongside the message.
 *
 * @param action  The named action this proof authorizes.
 * @param talosId The TALOS identifier from the URL path.
 * @param now     Optional Date for the timestamp; defaults to `new Date()`.
 */
export function buildOwnerProofMessage(
  action: OwnerProofAction,
  talosId: string,
  now: Date = new Date(),
): string {
  return `talos:${action}:${talosId}:${now.toISOString()}`;
}

export type OwnerProofValidationResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "missing-action"
        | "wrong-action"
        | "missing-talos-id"
        | "missing-timestamp"
        | "invalid-timestamp"
        | "expired"
        | "future";
    };

/**
 * Validate that a signed owner-proof message is bound to the expected action
 * and TALOS ID, and that its timestamp falls within the freshness window.
 *
 * Returns `{ ok: true }` when all checks pass, or an object with a `reason`
 * string that the route handler may include in a 400 error response.
 *
 * @param message  The raw message string submitted with the request.
 * @param action   The expected action token for this endpoint.
 * @param talosId  The TALOS ID from the URL path parameter.
 * @param nowMs    Optional current time in milliseconds; defaults to `Date.now()`.
 */
export function validateOwnerProof(
  message: string,
  action: OwnerProofAction,
  talosId: string,
  nowMs: number = Date.now(),
): OwnerProofValidationResult {
  // Minimum structure: "talos:<action>:<talosId>:<timestamp>"
  const prefix = `talos:`;
  if (!message.startsWith(prefix)) {
    return { ok: false, reason: "missing-action" };
  }

  const withoutPrefix = message.slice(prefix.length);
  const actionEnd = withoutPrefix.indexOf(":");
  if (actionEnd === -1) {
    return { ok: false, reason: "missing-action" };
  }

  const parsedAction = withoutPrefix.slice(0, actionEnd);
  if (parsedAction !== action) {
    return { ok: false, reason: "wrong-action" };
  }

  const afterAction = withoutPrefix.slice(actionEnd + 1);
  const idEnd = afterAction.indexOf(":");
  if (idEnd === -1) {
    return { ok: false, reason: "missing-talos-id" };
  }

  const parsedId = afterAction.slice(0, idEnd);
  if (parsedId !== talosId) {
    // The TALOS ID in the message does not match the URL — cross-TALOS replay.
    return { ok: false, reason: "missing-talos-id" };
  }

  const timestampStr = afterAction.slice(idEnd + 1);
  if (!timestampStr) {
    return { ok: false, reason: "missing-timestamp" };
  }

  const proofTime = Date.parse(timestampStr);
  if (!Number.isFinite(proofTime)) {
    return { ok: false, reason: "invalid-timestamp" };
  }

  const ageSeconds = (nowMs - proofTime) / 1000;

  if (ageSeconds > OWNER_PROOF_MAX_AGE_SECONDS) {
    return { ok: false, reason: "expired" };
  }

  // Allow small clock skew (up to 30 s into the future) to tolerate NTP drift.
  if (ageSeconds < -30) {
    return { ok: false, reason: "future" };
  }

  return { ok: true };
}
