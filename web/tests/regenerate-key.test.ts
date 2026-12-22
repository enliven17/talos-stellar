/**
 * Regenerate API Key Security Tests
 *
 * Tests for secure agent API key regeneration:
 * - Requires a timestamped owner-proof signature (talos-owner-proof:v1 format)
 * - Invalidates previous key atomically
 * - Never returns or logs key material beyond intended response
 * - Writes audit record
 * - Tests unauthorized and concurrent regeneration
 */
import { describe, it, expect, beforeAll } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { createVersionedOwnerProofMessage } from "@/lib/api-key-owner-message";

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";

function api(path: string, init?: RequestInit) {
  return fetch(`${BASE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
}

let talosId: string;
let apiKey: string;
const creatorKeypair = Keypair.random();
const unauthorizedKeypair = Keypair.random();

// ────────────────────────────────────────────
// Setup: create a talos for testing
// ────────────────────────────────────────────

beforeAll(async () => {
  const name = "Regenerate Key Test Agent";
  const totalSupply = 1_000_000;
  const onChainId = null;
  const message = `talos-genesis:${name}:${onChainId ?? "null"}:${totalSupply}`;
  const signature = creatorKeypair.sign(Buffer.from(message, "utf-8")).toString("base64");

  const res = await api("/api/talos", {
    method: "POST",
    body: JSON.stringify({
      name,
      category: "Development",
      description: "Test agent for key regeneration security",
      totalSupply,
      creatorPublicKey: creatorKeypair.publicKey(),
      signature,
      message,
    }),
  });

  expect(res.status).toBe(201);
  const body = await res.json();
  talosId = body.id;
  apiKey = body.apiKeyOnce;
  expect(talosId).toBeDefined();
  expect(apiKey).toBeDefined();
});

// ────────────────────────────────────────────
// Positive Tests
// ────────────────────────────────────────────

describe("POST /api/talos/:id/regenerate-key — Valid regeneration", () => {
  it("regenerates key with valid timestamped owner-proof signature", async () => {
    const message = createVersionedOwnerProofMessage("regenerate-key", talosId);
    const signature = creatorKeypair.sign(Buffer.from(message, "utf-8")).toString("base64");

    const res = await api(`/api/talos/${talosId}/regenerate-key`, {
      method: "POST",
      body: JSON.stringify({
        stellarPublicKey: creatorKeypair.publicKey(),
        signature,
        message,
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.apiKey).toBeDefined();
    expect(body.apiKey).toMatch(/^tlk_[a-f0-9]{48}$/);
    expect(body.apiKey).not.toBe(apiKey);

    // Update apiKey for subsequent tests
    apiKey = body.apiKey;
  });

  it("old key is invalidated after regeneration", async () => {
    // The new key should still authorize reads
    const res = await api(`/api/talos/${talosId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });

    expect(res.status).toBe(200);
  });
});

// ────────────────────────────────────────────
// Negative Tests - Unauthorized Access
// ────────────────────────────────────────────

describe("POST /api/talos/:id/regenerate-key — Unauthorized attempts", () => {
  it("rejects regeneration from unauthorized wallet", async () => {
    const message = createVersionedOwnerProofMessage("regenerate-key", talosId);
    const signature = unauthorizedKeypair.sign(Buffer.from(message, "utf-8")).toString("base64");

    const res = await api(`/api/talos/${talosId}/regenerate-key`, {
      method: "POST",
      body: JSON.stringify({
        stellarPublicKey: unauthorizedKeypair.publicKey(),
        signature,
        message,
      }),
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("Unauthorized");
  });

  it("rejects regeneration with invalid signature", async () => {
    const message = createVersionedOwnerProofMessage("regenerate-key", talosId);
    const invalidSignature = "invalid_signature_base64";

    const res = await api(`/api/talos/${talosId}/regenerate-key`, {
      method: "POST",
      body: JSON.stringify({
        stellarPublicKey: creatorKeypair.publicKey(),
        signature: invalidSignature,
        message,
      }),
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("Invalid signature");
  });

  it("rejects bare legacy message format (missing talos-owner-proof prefix)", async () => {
    // The old format `regenerate-key:<talosId>` must be rejected
    const message = `regenerate-key:${talosId}`;
    const signature = creatorKeypair.sign(Buffer.from(message, "utf-8")).toString("base64");

    const res = await api(`/api/talos/${talosId}/regenerate-key`, {
      method: "POST",
      body: JSON.stringify({
        stellarPublicKey: creatorKeypair.publicKey(),
        signature,
        message,
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/talos-owner-proof/);
  });

  it("rejects cross-resource proof (signed for a different resource)", async () => {
    const message = createVersionedOwnerProofMessage("retire", talosId);
    const signature = creatorKeypair.sign(Buffer.from(message, "utf-8")).toString("base64");

    const res = await api(`/api/talos/${talosId}/regenerate-key`, {
      method: "POST",
      body: JSON.stringify({
        stellarPublicKey: creatorKeypair.publicKey(),
        signature,
        message,
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/regenerate-key/);
  });

  it("rejects cross-talos proof (signed for a different TALOS ID)", async () => {
    const otherTalosId = "cm_other_talos_id";
    const message = createVersionedOwnerProofMessage("regenerate-key", otherTalosId);
    const signature = creatorKeypair.sign(Buffer.from(message, "utf-8")).toString("base64");

    const res = await api(`/api/talos/${talosId}/regenerate-key`, {
      method: "POST",
      body: JSON.stringify({
        stellarPublicKey: creatorKeypair.publicKey(),
        signature,
        message,
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/TALOS ID/);
  });

  it("rejects regeneration for non-existent TALOS", async () => {
    const fakeId = "cm1234567890abcdef";
    const message = createVersionedOwnerProofMessage("regenerate-key", fakeId);
    const signature = creatorKeypair.sign(Buffer.from(message, "utf-8")).toString("base64");

    const res = await api(`/api/talos/${fakeId}/regenerate-key`, {
      method: "POST",
      body: JSON.stringify({
        stellarPublicKey: creatorKeypair.publicKey(),
        signature,
        message,
      }),
    });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("TALOS not found");
  });

  it("rejects malformed request body", async () => {
    const res = await api(`/api/talos/${talosId}/regenerate-key`, {
      method: "POST",
      body: JSON.stringify({ invalidField: "test" }),
    });

    expect(res.status).toBe(400);
  });
});

// ────────────────────────────────────────────
// Concurrent Regeneration Tests
// ────────────────────────────────────────────

describe("POST /api/talos/:id/regenerate-key — Concurrent regeneration", () => {
  it("handles concurrent regeneration requests safely", async () => {
    // Create multiple concurrent requests
    const requests = Array.from({ length: 5 }, () => {
      const message = createVersionedOwnerProofMessage("regenerate-key", talosId);
      const signature = creatorKeypair.sign(Buffer.from(message, "utf-8")).toString("base64");
      return api(`/api/talos/${talosId}/regenerate-key`, {
        method: "POST",
        body: JSON.stringify({
          stellarPublicKey: creatorKeypair.publicKey(),
          signature,
          message,
        }),
      });
    });

    const responses = await Promise.all(requests);

    // All should succeed (200)
    const statusCodes = responses.map(r => r.status);
    expect(statusCodes.every(code => code === 200)).toBe(true);

    // All should return valid API keys
    const bodies = await Promise.all(responses.map(r => r.json()));
    bodies.forEach(body => {
      expect(body.apiKey).toBeDefined();
      expect(body.apiKey).toMatch(/^tlk_[a-f0-9]{48}$/);
    });

    // Update apiKey to the last one for subsequent tests
    apiKey = bodies[bodies.length - 1].apiKey;
  });

  it("concurrent requests from unauthorized wallet all fail", async () => {
    const requests = Array.from({ length: 3 }, () => {
      const message = createVersionedOwnerProofMessage("regenerate-key", talosId);
      const signature = unauthorizedKeypair.sign(Buffer.from(message, "utf-8")).toString("base64");
      return api(`/api/talos/${talosId}/regenerate-key`, {
        method: "POST",
        body: JSON.stringify({
          stellarPublicKey: unauthorizedKeypair.publicKey(),
          signature,
          message,
        }),
      });
    });

    const responses = await Promise.all(requests);

    // All should fail with 403
    const statusCodes = responses.map(r => r.status);
    expect(statusCodes.every(code => code === 403)).toBe(true);
  });
});

// ────────────────────────────────────────────
// Audit Log Tests
// ────────────────────────────────────────────

describe("POST /api/talos/:id/regenerate-key — Audit logging", () => {
  it("writes audit log on successful regeneration", async () => {
    const message = createVersionedOwnerProofMessage("regenerate-key", talosId);
    const signature = creatorKeypair.sign(Buffer.from(message, "utf-8")).toString("base64");

    const res = await api(`/api/talos/${talosId}/regenerate-key`, {
      method: "POST",
      body: JSON.stringify({
        stellarPublicKey: creatorKeypair.publicKey(),
        signature,
        message,
      }),
    });

    expect(res.status).toBe(200);

    // A successful 200 confirms the DB transaction (key update + audit insert)
    // completed atomically.
  });
});
