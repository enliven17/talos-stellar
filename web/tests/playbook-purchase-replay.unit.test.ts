import { vi, describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { POST } from "@/app/api/playbooks/[id]/purchase/route";
import { tlsPlaybookPurchases, tlsRevenues } from "@/db/schema";
import { hashX402PaymentToken } from "@/lib/stellar-x402";

const mocks = vi.hoisted(() => {
  return {
    mockDb: {
      select: vi.fn(),
      insert: vi.fn(),
      transaction: vi.fn(),
    },
    verifyX402Payment: vi.fn(),
    settleX402Payment: vi.fn(),
    hashX402PaymentToken: vi.fn(),
  };
});

const { mockDb } = mocks;

vi.mock("@/db", () => ({
  db: mocks.mockDb,
}));

vi.mock("@/lib/stellar-x402", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stellar-x402")>();
  return {
    ...actual,
    verifyX402Payment: mocks.verifyX402Payment,
    settleX402Payment: mocks.settleX402Payment,
  };
});

function createSelectChain(result: unknown[]) {
  const chain = {
    from: vi.fn(),
    where: vi.fn(),
    limit: vi.fn(),
    then: vi.fn(),
  };
  chain.from.mockReturnValue(chain);
  chain.where.mockReturnValue(chain);
  chain.limit.mockReturnValue(chain);
  chain.then.mockImplementation((resolve: (rows: unknown[]) => unknown) =>
    Promise.resolve(resolve(result)),
  );
  return chain;
}

function createRequest(body: Record<string, unknown>, apiKey = "valid-buyer-key") {
  return new NextRequest("http://localhost:3000/api/playbooks/pb_1/purchase", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });
}

const activePlaybook = {
  id: "pb_1",
  talosId: "seller_1",
  title: "Growth Playbook",
  price: "5.000000",
  currency: "USDC",
  status: "active",
};

const seller = {
  agentWalletAddress: "GSELLER1234567890",
  walletPublicKey: "GSELLER1234567890",
};

describe("POST /api/playbooks/[id]/purchase — replay protection & atomicity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("records purchase (with paymentTokenDigest, no raw token) and revenue inside a single transaction", async () => {
    const rawToken = "AAAA_RAW_XDR_PAYMENT_TOKEN_12345";
    const settledTxHash = "a1b2c3d4e5f6settledhash";

    const insertedPurchase = {
      id: "pur_1",
      playbookId: "pb_1",
      buyerPublicKey: "GBUYER1234567890",
      txHash: settledTxHash,
      appliedAt: null,
      createdAt: new Date("2026-12-18T00:00:00.000Z"),
    };

    const txInserts: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const mockTx = {
      insert: vi.fn((table: unknown) => ({
        values: vi.fn((values: Record<string, unknown>) => {
          txInserts.push({ table, values });
          return {
            returning: vi.fn().mockResolvedValue([insertedPurchase]),
          };
        }),
      })),
    };

    mockDb.select
      .mockReturnValueOnce(createSelectChain([{ id: "buyer_1" }])) // auth
      .mockReturnValueOnce(createSelectChain([activePlaybook])) // playbook
      .mockReturnValueOnce(createSelectChain([])) // replay digest check
      .mockReturnValueOnce(createSelectChain([])) // existing buyer+playbook check
      .mockReturnValueOnce(createSelectChain([seller])); // seller wallet

    mocks.verifyX402Payment.mockResolvedValue({ valid: true });
    mocks.settleX402Payment.mockResolvedValue({ txHash: settledTxHash });
    mockDb.transaction.mockImplementation(async (cb: (tx: typeof mockTx) => Promise<unknown>) =>
      cb(mockTx),
    );

    const req = createRequest({
      buyerPublicKey: "GBUYER1234567890",
      paymentToken: rawToken,
    });

    const res = await POST(req, { params: Promise.resolve({ id: "pb_1" }) });
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data).toMatchObject({
      id: "pur_1",
      playbookId: "pb_1",
      buyerPublicKey: "GBUYER1234567890",
      txHash: settledTxHash,
    });
    // Internal digest must not be leaked in the API response
    expect(data).not.toHaveProperty("paymentTokenDigest");

    // Must run inside ONE transaction, never top-level db.insert
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockDb.insert).not.toHaveBeenCalled();

    // Both purchase and revenue inserted in that transaction
    expect(txInserts).toHaveLength(2);
    expect(txInserts[0].table).toBe(tlsPlaybookPurchases);
    expect(txInserts[0].values.txHash).toBe(settledTxHash);
    expect(txInserts[0].values.paymentTokenDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(txInserts[0].values.paymentTokenDigest).not.toBe(rawToken);
    expect(txInserts[0].values.txHash).not.toBe(rawToken);

    expect(txInserts[1].table).toBe(tlsRevenues);
    expect(txInserts[1].values).toMatchObject({
      talosId: "seller_1",
      amount: "5.000000",
      currency: "USDC",
      source: "playbook_sale",
      txHash: settledTxHash,
    });
  });

  it("rejects a reused payment token before verification and settlement using its stored digest", async () => {
    const rawToken = "AAAA_REUSED_XDR_TOKEN";

    // Capture the where predicate passed to the replay check query
    let replayWhereArg: unknown;
    const replayChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn((arg: unknown) => {
        replayWhereArg = arg;
        return replayChain;
      }),
      limit: vi.fn().mockReturnThis(),
      then: vi.fn((resolve: (rows: unknown[]) => unknown) =>
        Promise.resolve(resolve([{ id: "pur_existing" }])),
      ),
    };

    mockDb.select
      .mockReturnValueOnce(createSelectChain([{ id: "buyer_1" }])) // auth
      .mockReturnValueOnce(createSelectChain([activePlaybook])) // playbook
      .mockReturnValueOnce(replayChain); // replay check hits

    const req = createRequest({
      buyerPublicKey: "GBUYER1234567890",
      paymentToken: rawToken,
    });

    const res = await POST(req, { params: Promise.resolve({ id: "pb_1" }) });
    const data = await res.json();

    expect(res.status).toBe(409);
    expect(data.error).toMatch(/replay/i);

    // Must short-circuit BEFORE verify/settle/transaction
    expect(mocks.verifyX402Payment).not.toHaveBeenCalled();
    expect(mocks.settleX402Payment).not.toHaveBeenCalled();
    expect(mockDb.transaction).not.toHaveBeenCalled();

    // Ensure the replay query compares paymentTokenDigest against the SHA-256 digest, never the raw token
    const { sql: querySql, params } = new PgDialect().sqlToQuery(replayWhereArg as SQL);
    expect(querySql).toContain('"paymentTokenDigest"');
    expect(querySql).not.toContain('"txHash"');
    expect(params).toEqual([hashX402PaymentToken(rawToken)]);
    expect(params).not.toContain(rawToken);
  });

  it("maps a unique violation on settled txHash (23505) to 409", async () => {
    const pgErr = Object.assign(new Error("duplicate key value violates unique constraint"), {
      code: "23505",
      constraint: "tls_playbook_purchases_txHash_unique",
    });

    mockDb.select
      .mockReturnValueOnce(createSelectChain([{ id: "buyer_1" }]))
      .mockReturnValueOnce(createSelectChain([activePlaybook]))
      .mockReturnValueOnce(createSelectChain([]))
      .mockReturnValueOnce(createSelectChain([]))
      .mockReturnValueOnce(createSelectChain([seller]));

    mocks.verifyX402Payment.mockResolvedValue({ valid: true });
    mocks.settleX402Payment.mockResolvedValue({ txHash: "duplicate_settled_tx" });
    mockDb.transaction.mockRejectedValueOnce(pgErr);

    const req = createRequest({
      buyerPublicKey: "GBUYER1234567890",
      paymentToken: "AAAA_TOKEN_SAME_SETTLED_TX",
    });

    const res = await POST(req, { params: Promise.resolve({ id: "pb_1" }) });
    const data = await res.json();

    expect(res.status).toBe(409);
    expect(data.error).toMatch(/already recorded|replay/i);
  });

  it("maps a Drizzle-wrapped unique violation (err.cause.code === 23505) on paymentTokenDigest to 409", async () => {
    const wrappedErr = Object.assign(new Error("Failed query"), {
      cause: {
        code: "23505",
        constraint: "tls_playbook_purchases_paymentTokenDigest_unique",
      },
    });

    mockDb.select
      .mockReturnValueOnce(createSelectChain([{ id: "buyer_1" }]))
      .mockReturnValueOnce(createSelectChain([activePlaybook]))
      .mockReturnValueOnce(createSelectChain([]))
      .mockReturnValueOnce(createSelectChain([]))
      .mockReturnValueOnce(createSelectChain([seller]));

    mocks.verifyX402Payment.mockResolvedValue({ valid: true });
    mocks.settleX402Payment.mockResolvedValue({ txHash: "new_tx_hash" });
    mockDb.transaction.mockRejectedValueOnce(wrappedErr);

    const req = createRequest({
      buyerPublicKey: "GBUYER1234567890",
      paymentToken: "AAAA_CONCURRENT_REPLAY_TOKEN",
    });

    const res = await POST(req, { params: Promise.resolve({ id: "pb_1" }) });
    const data = await res.json();

    expect(res.status).toBe(409);
    expect(data.error).toMatch(/already used|replay/i);
  });

  it("does not write purchase or revenue when on-chain settlement fails (502)", async () => {
    mockDb.select
      .mockReturnValueOnce(createSelectChain([{ id: "buyer_1" }]))
      .mockReturnValueOnce(createSelectChain([activePlaybook]))
      .mockReturnValueOnce(createSelectChain([]))
      .mockReturnValueOnce(createSelectChain([]))
      .mockReturnValueOnce(createSelectChain([seller]));

    mocks.verifyX402Payment.mockResolvedValue({ valid: true });
    mocks.settleX402Payment.mockRejectedValueOnce(new Error("Horizon timeout"));

    const req = createRequest({
      buyerPublicKey: "GBUYER1234567890",
      paymentToken: "AAAA_FAIL_SETTLE_TOKEN",
    });

    const res = await POST(req, { params: Promise.resolve({ id: "pb_1" }) });
    const data = await res.json();

    expect(res.status).toBe(502);
    expect(data.retryable).toBe(true);
    expect(mockDb.transaction).not.toHaveBeenCalled();
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it("does not record purchase or revenue when transaction rolls back on revenue insert failure", async () => {
    const mockTx = {
      insert: vi.fn((table: unknown) => ({
        values: vi.fn(() => {
          if (table === tlsRevenues) {
            throw new Error("simulated revenue write failure");
          }
          return {
            returning: vi.fn().mockResolvedValue([
              {
                id: "pur_rolled_back",
                playbookId: "pb_1",
                buyerPublicKey: "GBUYER1234567890",
                txHash: "tx_rollback",
                appliedAt: null,
                createdAt: new Date("2026-12-18T00:00:00.000Z"),
              },
            ]),
          };
        }),
      })),
    };

    mockDb.select
      .mockReturnValueOnce(createSelectChain([{ id: "buyer_1" }]))
      .mockReturnValueOnce(createSelectChain([activePlaybook]))
      .mockReturnValueOnce(createSelectChain([]))
      .mockReturnValueOnce(createSelectChain([]))
      .mockReturnValueOnce(createSelectChain([seller]));

    mocks.verifyX402Payment.mockResolvedValue({ valid: true });
    mocks.settleX402Payment.mockResolvedValue({ txHash: "tx_rollback" });
    mockDb.transaction.mockImplementation(async (cb: (tx: typeof mockTx) => Promise<unknown>) =>
      cb(mockTx),
    );

    const req = createRequest({
      buyerPublicKey: "GBUYER1234567890",
      paymentToken: "AAAA_TX_ROLLBACK_TOKEN",
    });

    const res = await POST(req, { params: Promise.resolve({ id: "pb_1" }) });
    expect(res.status).toBe(500);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockDb.insert).not.toHaveBeenCalled();
  });
});
