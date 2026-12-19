/**
 * GET /api/contract-events
 *
 * Returns a paginated list of indexed Soroban contract events.
 *
 * Query parameters
 * ────────────────
 * limit    — page size; parsed with the shared strict parser (rejects floats,
 *            negatives, empty strings — no lenient parseInt). Defaults to 25,
 *            capped at 100.
 * cursor   — opaque `${ledger}_${txIndex}_${eventIndex}` string from a
 *            previous response. Unknown or malformed cursors return 400.
 * contract — optional contract address filter.
 *
 * Errors
 * ──────
 * 400  limit is not a valid positive integer
 * 400  cursor is malformed (not three underscore-separated non-negative integers)
 * 400  cursor is structurally valid but was never issued by this store (unknown)
 * 400  cursor exceeds the maximum allowed byte length
 */

import { parseLimit } from "@/lib/parse-limit";
import {
  contractEventStore,
  InvalidContractEventCursorError,
} from "@/lib/contract-events/store";

export const dynamic = "force-dynamic";

const CONTRACT_EVENTS_DEFAULT_LIMIT = 25;
const CONTRACT_EVENTS_MAX_LIMIT = 100;

export async function GET(request: Request): Promise<Response> {
  const { searchParams } = new URL(request.url);

  // ── limit ────────────────────────────────────────────────────────────────
  // Uses the shared strict parser — rejects "1.5", "abc", "", "-1", etc.
  const parsedLimit = parseLimit(
    searchParams.get("limit"),
    CONTRACT_EVENTS_DEFAULT_LIMIT,
    CONTRACT_EVENTS_MAX_LIMIT,
  );
  if (!parsedLimit.ok) {
    return parsedLimit.response;
  }
  const limit = parsedLimit.limit;

  // ── cursor ───────────────────────────────────────────────────────────────
  const rawCursor = searchParams.get("cursor");
  const contractId = searchParams.get("contract") ?? null;

  try {
    const { events, nextCursor } = contractEventStore.list({
      limit,
      cursor: rawCursor,
      contractId,
    });

    return Response.json({ events, nextCursor });
  } catch (err) {
    if (err instanceof InvalidContractEventCursorError) {
      return Response.json(
        { error: "Invalid or unknown cursor" },
        { status: 400 },
      );
    }
    throw err;
  }
}
