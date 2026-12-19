/**
 * Timestamped owner-proof message format for privileged owner operations.
 *
 * Message structure:
 *   talos-owner-proof:v1:<resource>:<talosId>:<unixTimestampSeconds>
 *
 * - `resource` — identifies the operation (e.g. `regenerate-key`) so a proof
 *   signed for one resource cannot be replayed against another.
 * - `talosId` — binds the proof to a specific agent, preventing cross-agent
 *   replay.
 * - `unixTimestampSeconds` — a Unix timestamp (seconds). Proofs older than
 *   OWNER_PROOF_MAX_AGE_SECONDS are rejected, closing the replay window.
 *
 * Example:
 *   talos-owner-proof:v1:regenerate-key:cm1abc123:1715000000
 */

export const OWNER_PROOF_VERSION = "talos-owner-proof:v1" as const;

/**
 * Validity window for owner-proof messages.
 * Proofs whose timestamp differs from server time by more than this are
 * rejected, whether stale or future-dated beyond clock drift.
 */
export const OWNER_PROOF_MAX_AGE_SECONDS = 5 * 60; // 5 minutes

export interface OwnerProofParts {
  resource: string;
  talosId: string;
  timestamp: number;
}

/**
 * Build the canonical message string that the owner must sign.
 *
 * @param resource  Operation identifier, e.g. `"regenerate-key"`.
 * @param talosId   The TALOS agent ID the proof is bound to.
 * @param nowSeconds  Unix timestamp in seconds (defaults to `Date.now() / 1000`).
 */
export function createOwnerProofMessage(
  resource: string,
  talosId: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  return `${OWNER_PROOF_VERSION}:${resource}:${talosId}:${nowSeconds}`;
}

export type ParseOwnerProofResult =
  | { ok: true; parts: OwnerProofParts }
  | { ok: false; reason: "malformed" | "wrong-resource" | "wrong-talos" | "expired" | "future-dated" };

/**
 * Parse and validate a signed owner-proof message.
 *
 * Returns `{ ok: true, parts }` when the message:
 *   - matches the `talos-owner-proof:v1` prefix
 *   - has the expected `resource`
 *   - is bound to `expectedTalosId`
 *   - carries a timestamp within ±OWNER_PROOF_MAX_AGE_SECONDS of `nowSeconds`
 *
 * @param message           The raw message string from the request body.
 * @param expectedResource  The resource the caller is trying to prove access to.
 * @param expectedTalosId   The TALOS ID from the URL parameter.
 * @param nowSeconds        Current Unix time in seconds (injectable for testing).
 */
export function parseOwnerProofMessage(
  message: string,
  expectedResource: string,
  expectedTalosId: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): ParseOwnerProofResult {
  // Expected shape: talos-owner-proof:v1:<resource>:<talosId>:<timestamp>
  if (!message.startsWith(`${OWNER_PROOF_VERSION}:`)) {
    return { ok: false, reason: "malformed" };
  }

  const withoutPrefix = message.slice(`${OWNER_PROOF_VERSION}:`.length);
  // Split into at most 3 parts so a talosId containing ":" (not currently
  // issued, but defensive) would still fail cleanly rather than silently
  // matching a partial resource or talosId segment.
  const parts = withoutPrefix.split(":");

  // We expect exactly: resource, talosId, timestamp — three segments.
  if (parts.length !== 3) {
    return { ok: false, reason: "malformed" };
  }

  const [resource, talosId, timestampStr] = parts;

  if (resource !== expectedResource) {
    return { ok: false, reason: "wrong-resource" };
  }

  if (talosId !== expectedTalosId) {
    return { ok: false, reason: "wrong-talos" };
  }

  const timestamp = parseInt(timestampStr, 10);
  if (!Number.isSafeInteger(timestamp)) {
    return { ok: false, reason: "malformed" };
  }

  const age = nowSeconds - timestamp;
  if (age > OWNER_PROOF_MAX_AGE_SECONDS) {
    return { ok: false, reason: "expired" };
  }
  if (age < -OWNER_PROOF_MAX_AGE_SECONDS) {
    return { ok: false, reason: "future-dated" };
  }

  return { ok: true, parts: { resource, talosId, timestamp } };
}
