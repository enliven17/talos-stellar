import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import {
  PATRON_PROOF_MAX_AGE_MS,
  createPatronProofMessage,
  verifyPatronProofMessage,
} from "@/lib/api-key-owner-message";
import { POST, DELETE } from "@/app/api/talos/[id]/patrons/route";
import { tlsPatrons, tlsTalos } from "@/db/schema";

const mocks = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
  mockVerifySignature: vi.fn(),
  mockGetAccountInfo: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: {
    select: (...args: unknown[]) => mocks.mockSelect(...args),
    insert: (...args: unknown[]) => mocks.mockInsert(...args),
    update: (...args: unknown[]) => mocks.mockUpdate(...args),
  },
}));

vi.mock("@/lib/stellar", () => ({
  verifyStellarSignature: (...args: unknown[]) =>
    mocks.mockVerifySignature(...args),
  getAccountInfo: (...args: unknown[]) => mocks.mockGetAccountInfo(...args),
}));

function makeRequest(method: "POST" | "DELETE", talosId: string, body: unknown) {
  return new NextRequest(`http://localhost/api/talos/${talosId}/patrons`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("Patron structured proof message verification", () => {
  const talosId = "talos-agent-1";
  const now = 1_750_000_000_000;

  it("accepts fresh register-patron and revoke-patron messages", () => {
    const regMsg = createPatronProofMessage(talosId, "register-patron", now);
    const revMsg = createPatronProofMessage(talosId, "revoke-patron", now);

    expect(regMsg).toBe(`talos:${talosId}:patrons:register-patron:${now}`);
    expect(revMsg).toBe(`talos:${talosId}:patrons:revoke-patron:${now}`);

    expect(verifyPatronProofMessage(regMsg, talosId, "register-patron", now)).toEqual({
      ok: true,
      timestamp: now,
    });
    expect(verifyPatronProofMessage(revMsg, talosId, "revoke-patron", now)).toEqual({
      ok: true,
      timestamp: now,
    });
  });

  it("accepts timestamps at the exact 5-minute validity boundary", () => {
    const oldestValid = createPatronProofMessage(
      talosId,
      "register-patron",
      now - PATRON_PROOF_MAX_AGE_MS
    );
    const newestValid = createPatronProofMessage(
      talosId,
      "revoke-patron",
      now + PATRON_PROOF_MAX_AGE_MS
    );

    expect(
      verifyPatronProofMessage(oldestValid, talosId, "register-patron", now).ok
    ).toBe(true);
    expect(
      verifyPatronProofMessage(newestValid, talosId, "revoke-patron", now).ok
    ).toBe(true);
  });

  it("rejects unstructured substring messages even when both ID and actions are present", () => {
    const dualActionMsg = `${talosId} register-patron revoke-patron`;
    const extraFieldMsg = `talos:${talosId}:patrons:register-patron:revoke-patron:${now}`;
    const shortTimestampMsg = `talos:${talosId}:patrons:register-patron:12345`;

    for (const msg of [dualActionMsg, extraFieldMsg, shortTimestampMsg]) {
      const res = verifyPatronProofMessage(msg, talosId, "register-patron", now);
      expect(res).toMatchObject({ ok: false, code: "INVALID_PROOF_FORMAT" });
    }
  });

  it("rejects messages bound to another TALOS ID with TALOS_ID_MISMATCH", () => {
    const msg = createPatronProofMessage("other-talos", "register-patron", now);
    const res = verifyPatronProofMessage(msg, talosId, "register-patron", now);
    expect(res).toMatchObject({ ok: false, code: "TALOS_ID_MISMATCH" });
  });

  it("rejects messages carrying another action with ACTION_MISMATCH", () => {
    const revokeMsg = createPatronProofMessage(talosId, "revoke-patron", now);
    const registerMsg = createPatronProofMessage(talosId, "register-patron", now);
    const combinedActionMsg = `talos:${talosId}:patrons:register-patron revoke-patron:${now}`;

    expect(
      verifyPatronProofMessage(revokeMsg, talosId, "register-patron", now)
    ).toMatchObject({ ok: false, code: "ACTION_MISMATCH" });
    expect(
      verifyPatronProofMessage(registerMsg, talosId, "revoke-patron", now)
    ).toMatchObject({ ok: false, code: "ACTION_MISMATCH" });
    expect(
      verifyPatronProofMessage(combinedActionMsg, talosId, "register-patron", now)
    ).toMatchObject({ ok: false, code: "ACTION_MISMATCH" });
  });

  it("rejects expired or overly future-dated timestamps with PROOF_EXPIRED", () => {
    const expiredMsg = createPatronProofMessage(
      talosId,
      "register-patron",
      now - PATRON_PROOF_MAX_AGE_MS - 1
    );
    const futureMsg = createPatronProofMessage(
      talosId,
      "revoke-patron",
      now + PATRON_PROOF_MAX_AGE_MS + 1
    );

    expect(
      verifyPatronProofMessage(expiredMsg, talosId, "register-patron", now)
    ).toMatchObject({ ok: false, code: "PROOF_EXPIRED" });
    expect(
      verifyPatronProofMessage(futureMsg, talosId, "revoke-patron", now)
    ).toMatchObject({ ok: false, code: "PROOF_EXPIRED" });
  });
});

describe("POST and DELETE /api/talos/:id/patrons proof enforcement", () => {
  const talosId = "talos-1";
  const wallet = Keypair.random();

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockVerifySignature.mockResolvedValue(true);
    mocks.mockGetAccountInfo.mockResolvedValue({
      exists: true,
      xlmBalance: "100",
      usdcBalance: "50",
    });
  });

  it("registers a patron when a valid structured register-patron proof is provided", async () => {
    const createdPatron = {
      id: "patron-1",
      talosId,
      stellarPublicKey: wallet.publicKey(),
      role: "Investor",
      pulseAmount: 1000,
      share: "1.00",
      status: "active",
    };

    mocks.mockSelect.mockImplementation(() => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => {
            if (table === tlsTalos) {
              return [{ id: talosId, totalSupply: 100000, minPatronPulse: 100 }];
            }
            if (table === tlsPatrons) {
              return [];
            }
            return [];
          },
        }),
      }),
    }));

    mocks.mockInsert.mockReturnValue({
      values: () => ({
        returning: async () => [createdPatron],
      }),
    });

    const message = createPatronProofMessage(talosId, "register-patron");
    const signature = wallet.sign(Buffer.from(message, "utf8")).toString("base64");

    const response = await POST(
      makeRequest("POST", talosId, {
        stellarPublicKey: wallet.publicKey(),
        pulseAmount: 1000,
        message,
        signature,
      }),
      { params: Promise.resolve({ id: talosId }) }
    );

    expect(response.status).toBe(201);
    expect(mocks.mockVerifySignature).toHaveBeenCalledWith(
      wallet.publicKey(),
      message,
      signature
    );
  });

  it("revokes a patron when a valid structured revoke-patron proof is provided", async () => {
    const existingPatron = {
      id: "patron-1",
      talosId,
      stellarPublicKey: wallet.publicKey(),
      role: "Investor",
      status: "active",
    };

    mocks.mockSelect.mockImplementation(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [existingPatron],
        }),
      }),
    }));

    mocks.mockUpdate.mockReturnValue({
      set: () => ({
        where: () => ({
          returning: async () => [{ ...existingPatron, status: "revoked" }],
        }),
      }),
    });

    const message = createPatronProofMessage(talosId, "revoke-patron");
    const signature = wallet.sign(Buffer.from(message, "utf8")).toString("base64");

    const response = await DELETE(
      makeRequest("DELETE", talosId, {
        stellarPublicKey: wallet.publicKey(),
        message,
        signature,
      }),
      { params: Promise.resolve({ id: talosId }) }
    );

    expect(response.status).toBe(200);
    expect(mocks.mockVerifySignature).toHaveBeenCalledWith(
      wallet.publicKey(),
      message,
      signature
    );
  });

  it("rejects POST with distinct error codes for wrong action, wrong TALOS ID, expired timestamp, and unstructured message", async () => {
    const cases = [
      {
        message: createPatronProofMessage(talosId, "revoke-patron"),
        expectedCode: "ACTION_MISMATCH",
      },
      {
        message: createPatronProofMessage("other-talos", "register-patron"),
        expectedCode: "TALOS_ID_MISMATCH",
      },
      {
        message: createPatronProofMessage(
          talosId,
          "register-patron",
          Date.now() - PATRON_PROOF_MAX_AGE_MS - 10_000
        ),
        expectedCode: "PROOF_EXPIRED",
      },
      {
        message: `${talosId} register-patron revoke-patron`,
        expectedCode: "INVALID_PROOF_FORMAT",
      },
    ];

    for (const { message, expectedCode } of cases) {
      const response = await POST(
        makeRequest("POST", talosId, {
          stellarPublicKey: wallet.publicKey(),
          pulseAmount: 1000,
          message,
          signature: "sig",
        }),
        { params: Promise.resolve({ id: talosId }) }
      );
      const body = await response.json();
      expect(response.status).toBe(400);
      expect(body.code).toBe(expectedCode);
    }

    expect(mocks.mockVerifySignature).not.toHaveBeenCalled();
  });

  it("rejects DELETE with distinct error codes for wrong action, wrong TALOS ID, expired timestamp, and unstructured message", async () => {
    const cases = [
      {
        message: createPatronProofMessage(talosId, "register-patron"),
        expectedCode: "ACTION_MISMATCH",
      },
      {
        message: createPatronProofMessage("other-talos", "revoke-patron"),
        expectedCode: "TALOS_ID_MISMATCH",
      },
      {
        message: createPatronProofMessage(
          talosId,
          "revoke-patron",
          Date.now() - PATRON_PROOF_MAX_AGE_MS - 10_000
        ),
        expectedCode: "PROOF_EXPIRED",
      },
      {
        message: `${talosId} register-patron revoke-patron`,
        expectedCode: "INVALID_PROOF_FORMAT",
      },
    ];

    for (const { message, expectedCode } of cases) {
      const response = await DELETE(
        makeRequest("DELETE", talosId, {
          stellarPublicKey: wallet.publicKey(),
          message,
          signature: "sig",
        }),
        { params: Promise.resolve({ id: talosId }) }
      );
      const body = await response.json();
      expect(response.status).toBe(400);
      expect(body.code).toBe(expectedCode);
    }

    expect(mocks.mockVerifySignature).not.toHaveBeenCalled();
  });

  it("returns 403 INVALID_SIGNATURE when signature verification fails", async () => {
    mocks.mockVerifySignature.mockResolvedValue(false);

    const regResponse = await POST(
      makeRequest("POST", talosId, {
        stellarPublicKey: wallet.publicKey(),
        pulseAmount: 1000,
        message: createPatronProofMessage(talosId, "register-patron"),
        signature: "bad-sig",
      }),
      { params: Promise.resolve({ id: talosId }) }
    );
    expect(regResponse.status).toBe(403);
    expect((await regResponse.json()).code).toBe("INVALID_SIGNATURE");

    const delResponse = await DELETE(
      makeRequest("DELETE", talosId, {
        stellarPublicKey: wallet.publicKey(),
        message: createPatronProofMessage(talosId, "revoke-patron"),
        signature: "bad-sig",
      }),
      { params: Promise.resolve({ id: talosId }) }
    );
    expect(delResponse.status).toBe(403);
    expect((await delResponse.json()).code).toBe("INVALID_SIGNATURE");
  });
});
