/**
 * Build the canonical message an agent owner signs to prove wallet ownership
 * over a `resource` (e.g. `api-keys`, `purchases`) for a given HTTP method.
 * The timestamp binds the signature to a short validity window so a captured
 * proof cannot be replayed indefinitely.
 */
export function createOwnerProofMessage(
  talosId: string,
  resource: string,
  method: string,
  timestamp = Date.now(),
): string {
  return `talos:${talosId}:${resource}:${method}:${timestamp}`;
}

export function createApiKeyOwnerMessage(
  talosId: string,
  method: string,
  timestamp = Date.now(),
): string {
  return createOwnerProofMessage(talosId, "api-keys", method, timestamp);
}

export const PATRON_PROOF_MAX_AGE_MS = 5 * 60 * 1000;

export type PatronAction = "register-patron" | "revoke-patron";

export type PatronProofErrorCode =
  | "INVALID_PROOF_FORMAT"
  | "TALOS_ID_MISMATCH"
  | "ACTION_MISMATCH"
  | "PROOF_EXPIRED";

export type PatronProofValidationResult =
  | { ok: true; timestamp: number }
  | { ok: false; code: PatronProofErrorCode; error: string };

const PATRON_PROOF_PATTERN = /^talos:([^:]+):patrons:([^:]+):(\d{13})$/;

/**
 * Build the canonical message a patron wallet signs to authorize
 * `register-patron` or `revoke-patron` for a specific TALOS agent.
 */
export function createPatronProofMessage(
  talosId: string,
  action: PatronAction,
  timestamp = Date.now(),
): string {
  return createOwnerProofMessage(talosId, "patrons", action, timestamp);
}

/**
 * Verify a patron proof message against the exact structured format
 * `talos:<id>:patrons:<action>:<timestamp>`, ensuring a single action field,
 * matching TALOS ID, matching action, and a timestamp within the freshness window.
 */
export function verifyPatronProofMessage(
  message: string,
  expectedTalosId: string,
  expectedAction: PatronAction,
  now = Date.now(),
): PatronProofValidationResult {
  const match = message.match(PATRON_PROOF_PATTERN);
  if (!match) {
    return {
      ok: false,
      code: "INVALID_PROOF_FORMAT",
      error:
        "Signature message must use format talos:<id>:patrons:<action>:<timestamp>",
    };
  }

  const [, messageTalosId, messageAction, timestampStr] = match;

  if (messageTalosId !== expectedTalosId) {
    return {
      ok: false,
      code: "TALOS_ID_MISMATCH",
      error: "Signature message TALOS ID does not match target TALOS",
    };
  }

  if (messageAction !== expectedAction) {
    return {
      ok: false,
      code: "ACTION_MISMATCH",
      error: `Signature message action must be '${expectedAction}'`,
    };
  }

  const timestamp = Number(timestampStr);
  if (
    !Number.isFinite(timestamp) ||
    Math.abs(now - timestamp) > PATRON_PROOF_MAX_AGE_MS
  ) {
    return {
      ok: false,
      code: "PROOF_EXPIRED",
      error: "Signature message timestamp has expired",
    };
  }

  return { ok: true, timestamp };
}
