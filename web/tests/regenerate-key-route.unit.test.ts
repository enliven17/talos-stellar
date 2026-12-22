import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  transaction: vi.fn(),
  insertValues: vi.fn(),
  updateSet: vi.fn(),
  updateWhere: vi.fn(),
  update: vi.fn(),
  insert: vi.fn(),
  verify: vi.fn(),
}));

vi.mock("@stellar/stellar-sdk", () => ({
  Keypair: {
    fromPublicKey: vi.fn(() => ({ verify: mocks.verify })),
  },
}));

vi.mock("@/db", () => ({
  db: {
    query: {
      tlsTalos: {
        findFirst: mocks.findFirst,
      },
    },
    transaction: mocks.transaction,
  },
}));

import { POST } from "@/app/api/talos/[id]/regenerate-key/route";
import { createVersionedOwnerProofMessage } from "@/lib/api-key-owner-message";

function makeReq(body: unknown) {
  return new NextRequest("http://localhost/api/talos/agent-1/regenerate-key", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/talos/:id/regenerate-key (route unit)", () => {
  const ownerPub = "GOWNERPUBLICKEY000000000000000000000000000000000000000";

  beforeEach(() => {
    vi.clearAllMocks();

    mocks.findFirst.mockResolvedValue({
      id: "agent-1",
      walletPublicKey: ownerPub,
      creatorPublicKey: ownerPub,
      apiKey: "tlk_legacyplaintext",
    });

    mocks.verify.mockReturnValue(true);

    mocks.updateWhere.mockResolvedValue(undefined);
    mocks.updateSet.mockReturnValue({ where: mocks.updateWhere });
    mocks.update.mockReturnValue({ set: mocks.updateSet });
    mocks.insertValues.mockResolvedValue(undefined);
    mocks.insert.mockReturnValue({ values: mocks.insertValues });

    mocks.transaction.mockImplementation(async (cb: (tx: any) => Promise<void>) => {
      const tx = {
        update: mocks.update,
        insert: mocks.insert,
      };
      await cb(tx);
    });
  });

  it("stores regenerated key as hash, revokes previous regenerated key, and clears legacy plaintext atomically", async () => {
    const message = createVersionedOwnerProofMessage("regenerate-key", "agent-1");
    const res = await POST(makeReq({
      stellarPublicKey: ownerPub,
      signature: "c2ln", // base64
      message,
    }), { params: Promise.resolve({ id: "agent-1" }) });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.apiKey).toMatch(/^tlk_[a-f0-9]{48}$/);

    // All mutations happened inside a single transaction.
    expect(mocks.transaction).toHaveBeenCalledTimes(1);

    // 1) revoke previous regenerated scoped key  2) clear legacy plaintext column
    expect(mocks.update).toHaveBeenCalledTimes(2);
    expect(mocks.insert).toHaveBeenCalledTimes(2); // scoped key + audit log

    const firstUpdateSet = mocks.updateSet.mock.calls[0][0];
    expect(firstUpdateSet).toEqual({ status: "revoked" });
    // The revoke WHERE clause is built from Drizzle predicates (non-serializable);
    // assert the call count so both updates use their own scoped predicate.
    expect(mocks.updateWhere).toHaveBeenCalledTimes(2);

    const secondUpdateSet = mocks.updateSet.mock.calls[1][0];
    expect(secondUpdateSet).toEqual({ apiKey: null });

    // New scoped key row stores hash only (no raw key)
    const insertedKey = mocks.insertValues.mock.calls[0][0];
    expect(insertedKey.talosId).toBe("agent-1");
    expect(insertedKey.name).toBe("Regenerated Key");
    expect(insertedKey.scopes).toEqual(["admin"]);
    expect(insertedKey.status).toBe("active");
    expect(insertedKey.keyHash).toMatch(/^[a-f0-9]{64}$/);
    expect(insertedKey).not.toHaveProperty("apiKey");
    expect(insertedKey.keyHash).not.toBe(body.apiKey);

    // Audit log has no key material
    const auditRow = mocks.insertValues.mock.calls[1][0];
    expect(auditRow.talosId).toBe("agent-1");
    expect(auditRow.path).toBe("/api/talos/agent-1/regenerate-key");
    expect(auditRow.statusCode).toBe(200);
    expect(JSON.stringify(auditRow)).not.toContain(body.apiKey);
  });

  it("rejects regeneration when signature verification fails (boundary/failure case)", async () => {
    mocks.verify.mockReturnValue(false);
    const message = createVersionedOwnerProofMessage("regenerate-key", "agent-1");

    const res = await POST(makeReq({
      stellarPublicKey: ownerPub,
      signature: "YmFk",
      message,
    }), { params: Promise.resolve({ id: "agent-1" }) });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("Invalid signature");

    // No DB mutation when auth fails.
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });
});
