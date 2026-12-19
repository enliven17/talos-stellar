/**
 * Contract event store for Soroban events indexed from the Stellar network.
 *
 * Events are stored in Postgres and paginated using an opaque cursor that
 * encodes the canonical Soroban ordering tuple:
 *   (ledger_sequence, tx_index_in_ledger, event_index_in_tx)
 *
 * Wire format for the cursor exposed to callers is:
 *   `${ledger_sequence}_${tx_index_in_ledger}_${event_index_in_tx}`
 *
 * This is the same tuple used by the Soroban RPC envelope and the contracts
 * fixture helper (see contracts/EVENTS.md §2). Both the store and the route
 * validate cursors before querying; unknown or malformed cursors return 400
 * rather than silently falling back to the first page.
 */

/** Maximum byte length of an encoded cursor string. */
export const MAX_CURSOR_BYTES = 128;

/**
 * A decoded, validated contract event cursor.
 *
 * The three fields form the canonical ordering tuple from the Soroban event
 * envelope. All are non-negative integers; ledger is at least 1.
 */
export type ContractEventCursor = {
  ledger: number;
  txIndex: number;
  eventIndex: number;
};

/** Thrown when a cursor string cannot be decoded or is structurally invalid. */
export class InvalidContractEventCursorError extends Error {
  constructor(detail?: string) {
    super(detail ? `Invalid contract event cursor: ${detail}` : "Invalid contract event cursor");
    this.name = "InvalidContractEventCursorError";
  }
}

/**
 * Encode a cursor to the `${ledger}_${txIndex}_${eventIndex}` wire format.
 *
 * The format is kept intentionally simple and human-readable so that cursors
 * produced by earlier responses are easy to inspect; opacity is not a goal here
 * because cursor values carry no sensitive data.
 */
export function encodeContractEventCursor(cursor: ContractEventCursor): string {
  return `${cursor.ledger}_${cursor.txIndex}_${cursor.eventIndex}`;
}

/**
 * Decode and validate a cursor string.
 *
 * Throws {@link InvalidContractEventCursorError} for any of:
 *   - wrong format (not three underscore-separated tokens)
 *   - non-integer tokens
 *   - negative values
 *   - ledger sequence of zero (ledgers start at 1 on Stellar)
 *   - string longer than {@link MAX_CURSOR_BYTES}
 */
export function decodeContractEventCursor(raw: string): ContractEventCursor {
  if (raw.length > MAX_CURSOR_BYTES) {
    throw new InvalidContractEventCursorError("cursor exceeds maximum length");
  }

  // Must be exactly three underscore-separated tokens, each a non-negative integer.
  const parts = raw.split("_");
  if (parts.length !== 3) {
    throw new InvalidContractEventCursorError("expected ledger_txIndex_eventIndex");
  }

  const [rawLedger, rawTx, rawEvent] = parts;

  if (!/^\d+$/.test(rawLedger) || !/^\d+$/.test(rawTx) || !/^\d+$/.test(rawEvent)) {
    throw new InvalidContractEventCursorError("cursor parts must be non-negative integers");
  }

  const ledger = parseInt(rawLedger, 10);
  const txIndex = parseInt(rawTx, 10);
  const eventIndex = parseInt(rawEvent, 10);

  if (ledger < 1) {
    throw new InvalidContractEventCursorError("ledger sequence must be >= 1");
  }

  return { ledger, txIndex, eventIndex };
}

/**
 * A single indexed Soroban contract event returned by {@link listContractEvents}.
 */
export type ContractEvent = {
  /** Opaque cursor that can be passed as `cursor` to retrieve the next page. */
  cursor: string;
  ledger: number;
  txIndex: number;
  eventIndex: number;
  txHash: string;
  contractId: string;
  /** JSON-serialisable decoded event payload. */
  topics: unknown[];
  data: unknown;
};

/**
 * Options accepted by {@link listContractEvents}.
 */
export type ListContractEventsOptions = {
  /** Number of events to return per page. */
  limit: number;
  /**
   * Opaque cursor string from a previous response's `nextCursor` field.
   * Must be a valid `${ledger}_${txIndex}_${eventIndex}` cursor that was
   * produced by an earlier call; unknown cursors are rejected with
   * {@link InvalidContractEventCursorError}.
   */
  cursor?: string | null;
  /** Optionally filter to a single contract address. */
  contractId?: string | null;
};

/**
 * Result envelope returned by {@link listContractEvents}.
 */
export type ListContractEventsResult = {
  events: ContractEvent[];
  /** Cursor to pass to the next page, or `null` on the last page. */
  nextCursor: string | null;
};

/**
 * Minimal in-process event store used for unit tests and local dev.
 *
 * Production code should replace this with a Postgres-backed implementation
 * that queries `tls_contract_events` ordered by (ledger, tx_index, event_index).
 */
export class InMemoryContractEventStore {
  private rows: ContractEvent[] = [];

  /** Seed the store with pre-existing events (sorted ascending by cursor). */
  seed(events: ContractEvent[]): void {
    this.rows = [...events].sort(compareCursorAsc);
  }

  /** Append a new event to the store. */
  append(event: ContractEvent): void {
    this.rows.push(event);
    this.rows.sort(compareCursorAsc);
  }

  /**
   * List events from the store, respecting pagination and optional filtering.
   *
   * - If `cursor` is provided it **must** match a cursor that was previously
   *   returned by this store; passing an unknown cursor throws
   *   {@link InvalidContractEventCursorError}. This prevents silent first-page
   *   restarts when a caller supplies a stale or mistyped cursor.
   * - `limit` controls the page size; pass one more than the page size to
   *   detect whether a next page exists (the standard +1 pattern).
   */
  list(options: ListContractEventsOptions): ListContractEventsResult {
    const { limit, cursor, contractId } = options;

    let startAfterIndex = -1;

    if (cursor) {
      // Validate the cursor format first; throws if malformed.
      const decoded = decodeContractEventCursor(cursor);

      // Locate the cursor in the store to enforce "cursor must exist" invariant.
      const cursorStr = encodeContractEventCursor(decoded);
      const idx = this.rows.findIndex((r) => r.cursor === cursorStr);
      if (idx === -1) {
        throw new InvalidContractEventCursorError("cursor not found in store");
      }
      startAfterIndex = idx;
    }

    let candidates = this.rows.slice(startAfterIndex + 1);

    if (contractId) {
      candidates = candidates.filter((e) => e.contractId === contractId);
    }

    const hasMore = candidates.length > limit;
    const page = hasMore ? candidates.slice(0, limit) : candidates;
    const lastItem = page[page.length - 1];
    const nextCursor = hasMore && lastItem ? lastItem.cursor : null;

    return { events: page, nextCursor };
  }
}

// ─── helpers ──────────────────────────────────────────────────────────────────

function compareCursorAsc(a: ContractEvent, b: ContractEvent): number {
  if (a.ledger !== b.ledger) return a.ledger - b.ledger;
  if (a.txIndex !== b.txIndex) return a.txIndex - b.txIndex;
  return a.eventIndex - b.eventIndex;
}

/**
 * Module-level singleton store used by the API route.
 *
 * In production this would be replaced by a Postgres-backed store. The
 * singleton lives here so the route can import it without circular
 * dependencies.
 */
export const contractEventStore = new InMemoryContractEventStore();
