/**
 * Unit tests for the regenerate-key owner-proof message validation.
 *
 * Tests the `api-key-owner-message` module in isolation, then verifies the
 * regenerate-key route handler rejects stale, cross-resource, and cross-TALOS
 * proofs without hitting a live database.
 *
 * Before (vulnerable):
 *   message.includes(id) — a captured signature for any message containing the
 *   TALOS ID (e.g. a genesis proof) could be replayed indefinitely.
 *
 * After (fixed):
 *   parseOwnerProofMessage enforces resource binding, TALOS ID binding, and a
 *   5-minute freshness window; a stale or cross-resource proof is rejected with
 *   HTTP 400 before the DB is consulted.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import {
  createVersionedOwnerProofMessage,
  parseOwnerProofMessage,
  OWNER_PROOF_MAX_AGE_SECONDS,
  OWNER_PROOF_VERSION,
} from "@/lib/api-key-owner-message";
import { POST as regenerateKeyHandler } from "@/app/api/talos/[id]/regenerate-key/route";

// ── DB mock ──────────────────────────────────────────────────────────────────

vi.mock("@/db", () => ({
  db: {
    query: {
      tlsTalos: {
        findFirst: vi.fn(),
      },
    },
    transaction: vi.fn(),
  },
}));

import { db } from "@/db";

// ── Helpers ──────────────────────────────────────────────────────────────────

const TALOS_ID = "cm_test_talos_abc123";
const creatorKeypair = Keypair.random();

function makeRequest(body: unknown): NextRequest {
  return new NextRequest(`http://localhost/api/talos/${TALOS_ID}/regenerate-key`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function signedRequest(message: string, keypair = creatorKeypair) {
  const signature = keypair.sign(Buffer.from(message, "utf-8")).toString("base64");
  return makeRequest({
    stellarPublicKey: keypair.publicKey(),
    signature,
    message,
  });
}

function routeParams() {
  return { params: Promise.resolve({ id: TALOS_ID }) };
}

// ── parseOwnerProofMessage unit tests ────────────────────────────────────────

describe("createVersionedOwnerProofMessage / parseOwnerProofMessage", () => {
  const now = 1_715_000_000;

  it("roundtrips a fresh proof successfully", () => {
    const msg = createVersionedOwnerProofMessage("regenerate-key", TALOS_ID, now);
    const result = parseOwnerProofMessage(msg, "regenerate-key", TALOS_ID, now);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.parts.resource).toBe("regenerate-key");
      expect(result.parts.talosId).toBe(TALOS_ID);
      expect(result.parts.timestamp).toBe(now);
    }
  });

  it("produces the expected canonical format", () => {
    const msg = createVersionedOwnerProofMessage("regenerate-key", TALOS_ID, now);
    expect(msg).toBe(
      `${OWNER_PROOF_VERSION}:regenerate-key:${TALOS_ID}:${now}`
    );
  });

  it("accepts a proof at the boundary of the freshness window", () => {
    const msg = createVersionedOwnerProofMessage("regenerate-key", TALOS_ID, now);
    // Exactly at the edge — still valid
    const result = parseOwnerProofMessage(
      msg,
      "regenerate-key",
      TALOS_ID,
      now + OWNER_PROOF_MAX_AGE_SECONDS,
    );
    expect(result.ok).toBe(true);
  });

  it("rejects a proof one second past the freshness window (expired)", () => {
    const msg = createVersionedOwnerProofMessage("regenerate-key", TALOS_ID, now);
    const result = parseOwnerProofMessage(
      msg,
      "regenerate-key",
      TALOS_ID,
      now + OWNER_PROOF_MAX_AGE_SECONDS + 1,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("expired");
  });

  it("rejects a proof with a future timestamp beyond clock drift (future-dated)", () => {
    const msg = createVersionedOwnerProofMessage("regenerate-key", TALOS_ID, now + OWNER_PROOF_MAX_AGE_SECONDS + 1);
    const result = parseOwnerProofMessage(msg, "regenerate-key", TALOS_ID, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("future-dated");
  });

  it("rejects a proof bound to a different resource (cross-resource replay)", () => {
    const msg = createVersionedOwnerProofMessage("retire", TALOS_ID, now);
    const result = parseOwnerProofMessage(msg, "regenerate-key", TALOS_ID, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("wrong-resource");
  });

  it("rejects a proof bound to a different TALOS ID (cross-agent replay)", () => {
    const msg = createVersionedOwnerProofMessage("regenerate-key", "cm_other_talos", now);
    const result = parseOwnerProofMessage(msg, "regenerate-key", TALOS_ID, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("wrong-talos");
  });

  it("rejects the legacy bare format `regenerate-key:<talosId>`", () => {
    const msg = `regenerate-key:${TALOS_ID}`;
    const result = parseOwnerProofMessage(msg, "regenerate-key", TALOS_ID, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("malformed");
  });

  it("rejects a genesis message that merely contains the TALOS ID", () => {
    const msg = `talos-genesis:My Agent:null:1000000:${TALOS_ID}`;
    const result = parseOwnerProofMessage(msg, "regenerate-key", TALOS_ID, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("malformed");
  });

  it("rejects a message with extra path segments after the timestamp", () => {
    const msg = `${OWNER_PROOF_VERSION}:regenerate-key:${TALOS_ID}:${now}:extra`;
    const result = parseOwnerProofMessage(msg, "regenerate-key", TALOS_ID, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("malformed");
  });

  it("rejects a message with a non-numeric timestamp", () => {
    const msg = `${OWNER_PROOF_VERSION}:regenerate-key:${TALOS_ID}:not-a-number`;
    const result = parseOwnerProofMessage(msg, "regenerate-key", TALOS_ID, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("malformed");
  });
});

// ── Route handler unit tests ─────────────────────────────────────────────────

describe("POST /api/talos/:id/regenerate-key — owner-proof validation (unit)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 400 for a bare legacy message missing the owner-proof prefix", async () => {
    const message = `regenerate-key:${TALOS_ID}`;
    const req = signedRequest(message);
    const res = await regenerateKeyHandler(req, routeParams());

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/talos-owner-proof/);
  });

  it("returns 400 for an expired proof", async () => {
    // Timestamp 10 minutes in the past
    const staleTs = Math.floor(Date.now() / 1000) - 10 * 60;
    const message = createVersionedOwnerProofMessage("regenerate-key", TALOS_ID, staleTs);
    const req = signedRequest(message);
    const res = await regenerateKeyHandler(req, routeParams());

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/expired/i);
  });

  it("returns 400 for a cross-resource proof (retire instead of regenerate-key)", async () => {
    const message = createVersionedOwnerProofMessage("retire", TALOS_ID);
    const req = signedRequest(message);
    const res = await regenerateKeyHandler(req, routeParams());

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/regenerate-key/);
  });

  it("returns 400 for a cross-TALOS proof", async () => {
    const message = createVersionedOwnerProofMessage("regenerate-key", "cm_other_talos");
    const req = signedRequest(message);
    const res = await regenerateKeyHandler(req, routeParams());

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/TALOS ID/);
  });

  it("returns 404 when TALOS does not exist", async () => {
    vi.mocked(db.query.tlsTalos.findFirst).mockResolvedValue(undefined);

    const message = createVersionedOwnerProofMessage("regenerate-key", TALOS_ID);
    const req = signedRequest(message);
    const res = await regenerateKeyHandler(req, routeParams());

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("TALOS not found");
  });

  it("returns 403 when the signing key is not the owner", async () => {
    const otherOwnerKey = Keypair.random().publicKey();
    vi.mocked(db.query.tlsTalos.findFirst).mockResolvedValue({
      id: TALOS_ID,
      creatorPublicKey: otherOwnerKey,
      walletPublicKey: otherOwnerKey,
    } as any);

    const message = createVersionedOwnerProofMessage("regenerate-key", TALOS_ID);
    const req = signedRequest(message);
    const res = await regenerateKeyHandler(req, routeParams());

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("Unauthorized");
  });

  it("returns 200 and a new tlk_ key on a valid fresh proof from the creator", async () => {
    vi.mocked(db.query.tlsTalos.findFirst).mockResolvedValue({
      id: TALOS_ID,
      creatorPublicKey: creatorKeypair.publicKey(),
      walletPublicKey: null,
    } as any);

    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn({
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      }),
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockResolvedValue(undefined),
      }),
    }));

    const message = createVersionedOwnerProofMessage("regenerate-key", TALOS_ID);
    const req = signedRequest(message);
    const res = await regenerateKeyHandler(req, routeParams());

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.apiKey).toMatch(/^tlk_[a-f0-9]{48}$/);
  });
});
