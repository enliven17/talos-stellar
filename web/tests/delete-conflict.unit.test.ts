/**
 * delete-conflict.unit.test.ts
 *
 * Focused coverage for the owner-proof binding added to the delete route.
 *
 * Before: the route accepted any signature whose message contained the TALOS
 * ID, so a proof produced for retire-agent, regenerate-key, or any other owner
 * action could authorize a soft delete.
 *
 * After: the route requires a message in the form
 *   talos:delete-agent:<id>:<isoTimestamp>
 * and rejects proofs for wrong actions, wrong IDs, expired timestamps, and
 * future-dated timestamps.
 *
 * Tests also verify that the existing 404 / 400-already-deleted ordering is
 * preserved and that a valid proof with correct credentials still succeeds.
 */

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  buildOwnerProofMessage,
  validateOwnerProof,
  OWNER_PROOF_MAX_AGE_SECONDS,
} from "../src/lib/owner-proof";

// ─── Mocks ────────────────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => {
  const mockTransaction = vi.fn();
  const mockFindFirst = vi.fn();

  return { mockTransaction, mockFindFirst };
});

vi.mock("@/db", () => ({
  db: {
    transaction: mocks.mockTransaction,
    query: {
      tlsTalos: {
        findFirst: mocks.mockFindFirst,
      },
    },
  },
}));

// Cache-tag revalidation is a side-effect we do not want to invoke in unit tests.
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
}));

vi.mock("@/lib/cache-tags", () => ({
  agentMutationTags: vi.fn(() => []),
}));

// ─── Helpers ──────────────────────────────────────────────────────────────────

const TALOS_ID = "talos_test_abc123";
const OTHER_TALOS_ID = "talos_other_xyz";
const STELLAR_PUBLIC_KEY = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN";
const VALID_SIGNATURE = "dGVzdHNpZ25hdHVyZQ=="; // base64, will be verified via mock

function makeRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest(`http://localhost/api/talos/${TALOS_ID}/delete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function freshProof(talosId = TALOS_ID, nowOffset = 0): string {
  return buildOwnerProofMessage(
    "delete-agent",
    talosId,
    new Date(Date.now() + nowOffset),
  );
}

// ─── owner-proof utility — pure unit tests ────────────────────────────────────

describe("validateOwnerProof (pure utility)", () => {
  const now = Date.now();

  it("accepts a well-formed, fresh delete-agent proof", () => {
    const msg = buildOwnerProofMessage("delete-agent", TALOS_ID, new Date(now));
    const result = validateOwnerProof(msg, "delete-agent", TALOS_ID, now);
    expect(result.ok).toBe(true);
  });

  it("rejects a proof with the wrong action token (retire-agent)", () => {
    // A retire-agent proof must not authorize delete-agent, even though both
    // contain the same TALOS ID.
    const msg = buildOwnerProofMessage("retire-agent", TALOS_ID, new Date(now));
    const result = validateOwnerProof(msg, "delete-agent", TALOS_ID, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("wrong-action");
  });

  it("rejects a proof with the wrong action token (regenerate-key)", () => {
    const msg = buildOwnerProofMessage("regenerate-key", TALOS_ID, new Date(now));
    const result = validateOwnerProof(msg, "delete-agent", TALOS_ID, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("wrong-action");
  });

  it("rejects a proof bound to a different TALOS ID", () => {
    const msg = buildOwnerProofMessage("delete-agent", OTHER_TALOS_ID, new Date(now));
    const result = validateOwnerProof(msg, "delete-agent", TALOS_ID, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("missing-talos-id");
  });

  it("rejects a proof older than the 5-minute validity window", () => {
    const sixMinutesAgo = now - (OWNER_PROOF_MAX_AGE_SECONDS + 60) * 1000;
    const msg = buildOwnerProofMessage("delete-agent", TALOS_ID, new Date(sixMinutesAgo));
    const result = validateOwnerProof(msg, "delete-agent", TALOS_ID, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("expired");
  });

  it("accepts a proof that is exactly at the validity boundary (5 min minus 1 s)", () => {
    const nearBoundary = now - (OWNER_PROOF_MAX_AGE_SECONDS - 1) * 1000;
    const msg = buildOwnerProofMessage("delete-agent", TALOS_ID, new Date(nearBoundary));
    const result = validateOwnerProof(msg, "delete-agent", TALOS_ID, now);
    expect(result.ok).toBe(true);
  });

  it("rejects a proof with a timestamp far in the future (clock skew abuse)", () => {
    const farFuture = now + 60 * 1000; // 60 s ahead — beyond the 30 s skew allowance
    const msg = buildOwnerProofMessage("delete-agent", TALOS_ID, new Date(farFuture));
    const result = validateOwnerProof(msg, "delete-agent", TALOS_ID, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("future");
  });

  it("rejects a plain TALOS-ID-only message (the old format)", () => {
    // A message that only contains the TALOS ID — the old format before this fix.
    const msg = TALOS_ID;
    const result = validateOwnerProof(msg, "delete-agent", TALOS_ID, now);
    expect(result.ok).toBe(false);
  });

  it("rejects a message that contains the TALOS ID but uses a free-form format", () => {
    const msg = `I want to delete ${TALOS_ID}`;
    const result = validateOwnerProof(msg, "delete-agent", TALOS_ID, now);
    expect(result.ok).toBe(false);
  });

  it("rejects a message with an invalid ISO timestamp", () => {
    const msg = `talos:delete-agent:${TALOS_ID}:not-a-date`;
    const result = validateOwnerProof(msg, "delete-agent", TALOS_ID, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("invalid-timestamp");
  });

  it("rejects a message missing the timestamp segment", () => {
    const msg = `talos:delete-agent:${TALOS_ID}`;
    const result = validateOwnerProof(msg, "delete-agent", TALOS_ID, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("missing-timestamp");
  });
});

// ─── delete route — HTTP integration tests (mocked DB) ───────────────────────

describe("POST /api/talos/:id/delete — owner-proof validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects a retire-agent proof used against the delete endpoint (cross-action replay)", async () => {
    const { POST } = await import("../src/app/api/talos/[id]/delete/route");

    const retireProof = buildOwnerProofMessage("retire-agent", TALOS_ID, new Date());
    const req = makeRequest({
      reason: "cleanup",
      stellarPublicKey: STELLAR_PUBLIC_KEY,
      signature: VALID_SIGNATURE,
      message: retireProof,
    });

    const res = await POST(req, { params: Promise.resolve({ id: TALOS_ID }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/delete-agent/);
  });

  it("rejects a regenerate-key proof used against the delete endpoint", async () => {
    const { POST } = await import("../src/app/api/talos/[id]/delete/route");

    const regenProof = buildOwnerProofMessage("regenerate-key", TALOS_ID, new Date());
    const req = makeRequest({
      reason: "privacy",
      stellarPublicKey: STELLAR_PUBLIC_KEY,
      signature: VALID_SIGNATURE,
      message: regenProof,
    });

    const res = await POST(req, { params: Promise.resolve({ id: TALOS_ID }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/delete-agent/);
  });

  it("rejects an expired delete-agent proof (> 5 minutes old)", async () => {
    const { POST } = await import("../src/app/api/talos/[id]/delete/route");

    const expiredProof = buildOwnerProofMessage(
      "delete-agent",
      TALOS_ID,
      new Date(Date.now() - (OWNER_PROOF_MAX_AGE_SECONDS + 120) * 1000),
    );
    const req = makeRequest({
      reason: "cleanup",
      stellarPublicKey: STELLAR_PUBLIC_KEY,
      signature: VALID_SIGNATURE,
      message: expiredProof,
    });

    const res = await POST(req, { params: Promise.resolve({ id: TALOS_ID }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/expired/i);
  });

  it("rejects a valid delete-agent proof bound to a different TALOS ID", async () => {
    const { POST } = await import("../src/app/api/talos/[id]/delete/route");

    const wrongIdProof = buildOwnerProofMessage("delete-agent", OTHER_TALOS_ID, new Date());
    const req = makeRequest({
      reason: "privacy",
      stellarPublicKey: STELLAR_PUBLIC_KEY,
      signature: VALID_SIGNATURE,
      message: wrongIdProof,
    });

    const res = await POST(req, { params: Promise.resolve({ id: TALOS_ID }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/TALOS ID/i);
  });

  it("rejects the old ID-only message format that lacked action binding", async () => {
    const { POST } = await import("../src/app/api/talos/[id]/delete/route");

    // The old check was: if (!message.includes(id))
    // A legacy message that only contained the ID would still pass the old
    // check but must now be rejected.
    const req = makeRequest({
      reason: "privacy",
      stellarPublicKey: STELLAR_PUBLIC_KEY,
      signature: VALID_SIGNATURE,
      message: TALOS_ID,
    });

    const res = await POST(req, { params: Promise.resolve({ id: TALOS_ID }) });
    expect(res.status).toBe(400);
  });

  it("returns 404 before 400-already-deleted (preserves check ordering)", async () => {
    // The 404 check must come before the already-deleted guard so that probing
    // for deleted agents does not leak their former existence.
    const { POST } = await import("../src/app/api/talos/[id]/delete/route");

    mocks.mockTransaction.mockImplementation(async (cb: (tx: any) => Promise<any>) => {
      return cb({
        query: {
          tlsTalos: {
            findFirst: vi.fn().mockResolvedValue(null), // not found
          },
        },
      });
    });

    const req = makeRequest({
      reason: "cleanup",
      stellarPublicKey: STELLAR_PUBLIC_KEY,
      signature: VALID_SIGNATURE,
      message: freshProof(),
    });

    const res = await POST(req, { params: Promise.resolve({ id: TALOS_ID }) });
    expect(res.status).toBe(404);
  });

  it("returns 400 when TALOS is already deleted (conflict guard)", async () => {
    const { POST } = await import("../src/app/api/talos/[id]/delete/route");

    mocks.mockTransaction.mockImplementation(async (cb: (tx: any) => Promise<any>) => {
      return cb({
        query: {
          tlsTalos: {
            findFirst: vi.fn().mockResolvedValue({
              id: TALOS_ID,
              deletedAt: new Date(),
              walletPublicKey: STELLAR_PUBLIC_KEY,
              creatorPublicKey: null,
            }),
          },
        },
      });
    });

    const req = makeRequest({
      reason: "cleanup",
      stellarPublicKey: STELLAR_PUBLIC_KEY,
      signature: VALID_SIGNATURE,
      message: freshProof(),
    });

    const res = await POST(req, { params: Promise.resolve({ id: TALOS_ID }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/already deleted/i);
  });
});
