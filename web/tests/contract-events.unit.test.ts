/**
 * Unit tests for contract-event cursor validation and the GET /api/contract-events route.
 *
 * Issue #1731 — before this fix:
 *   - listContractEvents silently restarted from the first page when given an
 *     unknown cursor.
 *   - The route parsed `limit` with a lenient parseInt that accepted "1.5",
 *     "abc", negative values, and empty strings without returning 400.
 *
 * After this fix:
 *   - An unknown or malformed cursor → 400 (never a silent first-page restart).
 *   - Valid `${ledger}_${txIndex}_${eventIndex}` cursors produced by earlier
 *     responses remain accepted.
 *   - `limit` is parsed with the shared strict parser; all invalid forms → 400.
 *
 * Test plan
 * ─────────
 * 1. decodeContractEventCursor  — pure-function, table-driven
 * 2. encodeContractEventCursor  — round-trip
 * 3. InMemoryContractEventStore.list — cursor behaviour, pagination, filtering
 * 4. GET /api/contract-events   — HTTP-level coverage via the route handler
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  decodeContractEventCursor,
  encodeContractEventCursor,
  InvalidContractEventCursorError,
  InMemoryContractEventStore,
  type ContractEvent,
} from "@/lib/contract-events/store";

// ─── mock the module-level singleton so route tests get a fresh store ─────────

const { mockStore } = vi.hoisted(() => {
  const mockStore = {
    list: vi.fn(),
  };
  return { mockStore };
});

vi.mock("@/lib/contract-events/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/contract-events/store")>();
  return {
    ...actual,
    contractEventStore: mockStore,
  };
});

import { GET } from "@/app/api/contract-events/route";

// ─── fixtures ─────────────────────────────────────────────────────────────────

function makeEvent(
  ledger: number,
  txIndex: number,
  eventIndex: number,
  contractId = "CAABC",
): ContractEvent {
  const cursor = `${ledger}_${txIndex}_${eventIndex}`;
  return {
    cursor,
    ledger,
    txIndex,
    eventIndex,
    txHash: `hash_${ledger}_${txIndex}`,
    contractId,
    topics: ["tls_crt"],
    data: { talosId: 1 },
  };
}

const EVENT_A = makeEvent(100, 0, 0);
const EVENT_B = makeEvent(100, 1, 0);
const EVENT_C = makeEvent(101, 0, 0);

// ─────────────────────────────────────────────────────────────────────────────
// 1. decodeContractEventCursor
// ─────────────────────────────────────────────────────────────────────────────

describe("decodeContractEventCursor", () => {
  // ── valid cursors ──────────────────────────────────────────────────────────

  it("decodes a minimal valid cursor", () => {
    expect(decodeContractEventCursor("1_0_0")).toEqual({
      ledger: 1,
      txIndex: 0,
      eventIndex: 0,
    });
  });

  it("decodes a typical cursor with all three fields", () => {
    expect(decodeContractEventCursor("48531902_3_7")).toEqual({
      ledger: 48531902,
      txIndex: 3,
      eventIndex: 7,
    });
  });

  it("round-trips through encode → decode", () => {
    const original = { ledger: 999, txIndex: 12, eventIndex: 5 };
    const decoded = decodeContractEventCursor(encodeContractEventCursor(original));
    expect(decoded).toEqual(original);
  });

  // ── malformed — wrong token count ─────────────────────────────────────────

  it.each([
    ["100_0"],         // only two parts
    ["100_0_0_1"],     // four parts
    [""],              // empty string
    ["100"],           // one part
  ])('throws for wrong number of parts: "%s"', (raw) => {
    expect(() => decodeContractEventCursor(raw)).toThrow(InvalidContractEventCursorError);
  });

  // ── malformed — non-integer parts ─────────────────────────────────────────

  it.each([
    ["abc_0_0"],
    ["100_x_0"],
    ["100_0_y"],
    ["1.5_0_0"],
    ["-1_0_0"],
    ["100_-1_0"],
    ["100_0_-1"],
    [" 100_0_0"],    // leading space
    ["100_0_ 0"],    // trailing space
  ])('throws for non-integer part: "%s"', (raw) => {
    expect(() => decodeContractEventCursor(raw)).toThrow(InvalidContractEventCursorError);
  });

  // ── malformed — zero ledger ────────────────────────────────────────────────

  it("throws when ledger sequence is 0 (ledgers start at 1 on Stellar)", () => {
    expect(() => decodeContractEventCursor("0_0_0")).toThrow(InvalidContractEventCursorError);
  });

  // ── malformed — oversized cursor ──────────────────────────────────────────

  it("throws when the cursor string exceeds the maximum byte length", () => {
    const oversized = `${"9".repeat(50)}_0_0`; // > 128 bytes
    expect(() => decodeContractEventCursor(oversized)).toThrow(InvalidContractEventCursorError);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. encodeContractEventCursor
// ─────────────────────────────────────────────────────────────────────────────

describe("encodeContractEventCursor", () => {
  it("produces ledger_txIndex_eventIndex wire format", () => {
    expect(encodeContractEventCursor({ ledger: 48531902, txIndex: 3, eventIndex: 7 }))
      .toBe("48531902_3_7");
  });

  it("encodes the boundary values (ledger=1, tx=0, event=0)", () => {
    expect(encodeContractEventCursor({ ledger: 1, txIndex: 0, eventIndex: 0 }))
      .toBe("1_0_0");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. InMemoryContractEventStore
// ─────────────────────────────────────────────────────────────────────────────

describe("InMemoryContractEventStore", () => {
  let store: InMemoryContractEventStore;

  beforeEach(() => {
    store = new InMemoryContractEventStore();
    store.seed([EVENT_A, EVENT_B, EVENT_C]);
  });

  // ── no cursor — first page ─────────────────────────────────────────────────

  it("returns all events when no cursor is supplied", () => {
    const { events, nextCursor } = store.list({ limit: 10 });
    expect(events).toHaveLength(3);
    expect(nextCursor).toBeNull();
  });

  it("sets nextCursor when more events exist beyond the page", () => {
    const { events, nextCursor } = store.list({ limit: 2 });
    expect(events).toHaveLength(2);
    expect(events[0].cursor).toBe(EVENT_A.cursor);
    expect(events[1].cursor).toBe(EVENT_B.cursor);
    expect(nextCursor).toBe(EVENT_B.cursor);
  });

  it("last page has nextCursor=null", () => {
    const { events, nextCursor } = store.list({ limit: 3 });
    expect(events).toHaveLength(3);
    expect(nextCursor).toBeNull();
  });

  // ── valid cursor from earlier response ────────────────────────────────────

  it("continues from a previously returned cursor", () => {
    const page1 = store.list({ limit: 2 });
    expect(page1.nextCursor).not.toBeNull();

    const page2 = store.list({ limit: 2, cursor: page1.nextCursor! });
    expect(page2.events).toHaveLength(1);
    expect(page2.events[0].cursor).toBe(EVENT_C.cursor);
    expect(page2.nextCursor).toBeNull();
  });

  it("two consecutive pages have no overlap and no gaps", () => {
    const { events: p1, nextCursor } = store.list({ limit: 2 });
    const { events: p2 } = store.list({ limit: 2, cursor: nextCursor! });

    const allCursors = [...p1, ...p2].map((e) => e.cursor);
    expect(allCursors).toEqual([EVENT_A.cursor, EVENT_B.cursor, EVENT_C.cursor]);
    expect(new Set(allCursors).size).toBe(3);
  });

  // ── BEFORE fix: unknown cursor silently restarted from page 1
  // ── AFTER  fix: unknown cursor throws InvalidContractEventCursorError ─────

  it("throws InvalidContractEventCursorError for a structurally valid but unknown cursor", () => {
    // This cursor has the right format but was never issued by the store.
    expect(() => store.list({ limit: 10, cursor: "999_0_0" })).toThrow(
      InvalidContractEventCursorError,
    );
  });

  it("throws for a plain-text (malformed) cursor", () => {
    expect(() => store.list({ limit: 10, cursor: "not-a-cursor" })).toThrow(
      InvalidContractEventCursorError,
    );
  });

  it("throws for a base64url-ish string that is not ledger_tx_event format", () => {
    const fake = Buffer.from(JSON.stringify({ cursor: "100_0_0" })).toString("base64url");
    expect(() => store.list({ limit: 10, cursor: fake })).toThrow(
      InvalidContractEventCursorError,
    );
  });

  it("throws for a zero-ledger cursor (ledgers start at 1)", () => {
    expect(() => store.list({ limit: 10, cursor: "0_0_0" })).toThrow(
      InvalidContractEventCursorError,
    );
  });

  it("throws for an oversized cursor string", () => {
    const oversized = `${"9".repeat(50)}_0_0`;
    expect(() => store.list({ limit: 10, cursor: oversized })).toThrow(
      InvalidContractEventCursorError,
    );
  });

  // ── contractId filter ──────────────────────────────────────────────────────

  it("filters by contractId when provided", () => {
    store.seed([
      makeEvent(100, 0, 0, "CONTRACT_A"),
      makeEvent(100, 1, 0, "CONTRACT_B"),
      makeEvent(101, 0, 0, "CONTRACT_A"),
    ]);

    const { events } = store.list({ limit: 10, contractId: "CONTRACT_A" });
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.contractId === "CONTRACT_A")).toBe(true);
  });

  // ── empty store ────────────────────────────────────────────────────────────

  it("returns empty page and null nextCursor for an empty store", () => {
    const empty = new InMemoryContractEventStore();
    const { events, nextCursor } = empty.list({ limit: 10 });
    expect(events).toEqual([]);
    expect(nextCursor).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. GET /api/contract-events — route handler
// ─────────────────────────────────────────────────────────────────────────────

describe("GET /api/contract-events", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function req(params: Record<string, string> = {}): Request {
    const url = new URL("http://localhost/api/contract-events");
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, v);
    }
    return new Request(url.toString());
  }

  // ── happy path ─────────────────────────────────────────────────────────────

  it("returns 200 with events and null nextCursor on the last page", async () => {
    mockStore.list.mockReturnValue({ events: [EVENT_A, EVENT_B], nextCursor: null });

    const res = await GET(req());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.events).toHaveLength(2);
    expect(body.nextCursor).toBeNull();
  });

  it("passes default limit=25 to the store when no limit param is supplied", async () => {
    mockStore.list.mockReturnValue({ events: [], nextCursor: null });

    await GET(req());
    expect(mockStore.list).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 25 }),
    );
  });

  it("passes an explicit valid limit to the store", async () => {
    mockStore.list.mockReturnValue({ events: [], nextCursor: null });

    await GET(req({ limit: "10" }));
    expect(mockStore.list).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 10 }),
    );
  });

  it("clamps limit=200 down to max=100", async () => {
    mockStore.list.mockReturnValue({ events: [], nextCursor: null });

    const res = await GET(req({ limit: "200" }));
    expect(res.status).toBe(200);
    expect(mockStore.list).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 100 }),
    );
  });

  it("forwards the cursor to the store", async () => {
    mockStore.list.mockReturnValue({ events: [], nextCursor: null });

    await GET(req({ cursor: "100_0_0" }));
    expect(mockStore.list).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: "100_0_0" }),
    );
  });

  it("forwards the contract filter to the store", async () => {
    mockStore.list.mockReturnValue({ events: [], nextCursor: null });

    await GET(req({ contract: "CAABC" }));
    expect(mockStore.list).toHaveBeenCalledWith(
      expect.objectContaining({ contractId: "CAABC" }),
    );
  });

  // ── limit validation — BEFORE fix these were silently accepted ────────────

  it.each(["0", "-1", "abc", "1.5", ""])(
    'returns 400 for invalid limit="%s" (strict parser, no lenient parseInt)',
    async (val) => {
      const res = await GET(req({ limit: val }));
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body).toHaveProperty("error");
      // Store must not be consulted
      expect(mockStore.list).not.toHaveBeenCalled();
    },
  );

  it("returns 400 for limit that is a valid JS number but not a whole integer string (1e2)", async () => {
    const res = await GET(req({ limit: "1e2" }));
    expect(res.status).toBe(400);
    expect(mockStore.list).not.toHaveBeenCalled();
  });

  it("returns 400 for limit with leading whitespace", async () => {
    const res = await GET(req({ limit: " 10" }));
    expect(res.status).toBe(400);
    expect(mockStore.list).not.toHaveBeenCalled();
  });

  // ── cursor validation — BEFORE fix unknown cursors restarted silently ─────

  it("returns 400 for a plain-text (malformed) cursor", async () => {
    mockStore.list.mockImplementation(() => {
      throw new InvalidContractEventCursorError("expected ledger_txIndex_eventIndex");
    });

    const res = await GET(req({ cursor: "not-a-cursor" }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toHaveProperty("error");
  });

  it("returns 400 for a structurally valid but unknown cursor", async () => {
    mockStore.list.mockImplementation(() => {
      throw new InvalidContractEventCursorError("cursor not found in store");
    });

    const res = await GET(req({ cursor: "999_0_0" }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toHaveProperty("error");
  });

  it("returns 400 for a zero-ledger cursor", async () => {
    mockStore.list.mockImplementation(() => {
      throw new InvalidContractEventCursorError("ledger sequence must be >= 1");
    });

    const res = await GET(req({ cursor: "0_0_0" }));
    expect(res.status).toBe(400);
  });

  it("returns 400 for an oversized cursor", async () => {
    mockStore.list.mockImplementation(() => {
      throw new InvalidContractEventCursorError("cursor exceeds maximum length");
    });

    const oversized = `${"9".repeat(50)}_0_0`;
    const res = await GET(req({ cursor: oversized }));
    expect(res.status).toBe(400);
  });

  // ── before/after contrast ─────────────────────────────────────────────────
  //
  // The critical regression test: before the fix, an unknown cursor produced
  // HTTP 200 with the first page. After the fix it must produce HTTP 400.

  it("BEFORE fix (regression): unknown cursor would have returned 200 — now returns 400", async () => {
    mockStore.list.mockImplementation(() => {
      throw new InvalidContractEventCursorError("cursor not found in store");
    });

    const res = await GET(req({ cursor: "12345_0_0" }));

    // If this was still 200, the bug would still be present.
    expect(res.status).toBe(400);
    expect(res.status).not.toBe(200);
  });

  // ── 500 is not swallowed ───────────────────────────────────────────────────

  it("re-throws unexpected errors (not InvalidContractEventCursorError)", async () => {
    mockStore.list.mockImplementation(() => {
      throw new Error("unexpected DB error");
    });

    await expect(GET(req())).rejects.toThrow("unexpected DB error");
  });
});
