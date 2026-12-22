import { vi, describe, it, expect, beforeEach } from "vitest";
import {
  GET as distributePreviewGET,
  POST as distributePOST,
} from "../src/app/api/talos/[id]/revenue/distribute/route";
import { NextRequest } from "next/server";
import { tlsDividends } from "../src/db/schema";

const mocks = vi.hoisted(() => {
  return {
    mockDb: {
      select: vi.fn(),
      insert: vi.fn(),
      update: vi.fn(),
      transaction: vi.fn(),
      query: {
        tlsTalos: { findFirst: vi.fn() },
        tlsDividends: { findFirst: vi.fn() },
      },
    },
  };
});

const { mockDb } = mocks;

vi.mock("@/db", () => ({
  db: mocks.mockDb,
}));

vi.mock("@/lib/stellar-config", () => ({
  OPERATOR_PUBLIC_KEY: "GOPERATOR",
  USDC_ISSUER: "GISSUER",
  getStellarNetworkConfig: () => ({
    ok: true,
    config: {
      network: "testnet",
      networkPassphrase: "TESTNET",
      horizonUrl: "https://horizon-testnet.stellar.org",
    },
  }),
  stellarNetworkConfigErrorBody: () => ({}),
}));

vi.mock("@stellar/stellar-sdk", () => {
  return {
    Horizon: {
      Server: class {
        loadAccount = vi.fn().mockResolvedValue({ accountId: "GTEST" });
        submitTransaction = vi.fn().mockResolvedValue({ hash: "tx_hash_123" });
      },
    },
    TransactionBuilder: class {
      addOperation = vi.fn().mockReturnThis();
      setTimeout = vi.fn().mockReturnThis();
      build = vi.fn().mockReturnThis();
      sign = vi.fn().mockReturnThis();
    },
    Networks: {
      TESTNET: "TESTNET",
    },
    BASE_FEE: "100",
    Asset: class {
      constructor(
        public code: string,
        public issuer: string,
      ) {}
    },
    Operation: {
      payment: vi.fn().mockReturnValue({}),
    },
    Keypair: {
      fromSecret: vi.fn().mockReturnValue({ publicKey: () => "GTEST" }),
    },
  };
});

const mockSelectChain = (result: unknown) => {
  const chain: Record<string, ReturnType<typeof vi.fn>> = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    then: vi
      .fn()
      .mockImplementation((callback: (arg: unknown) => unknown) =>
        callback(result),
      ),
  };
  return chain;
};

const mockInsertChain = (result: unknown) => {
  const chain: Record<string, ReturnType<typeof vi.fn>> = {
    values: vi.fn().mockReturnThis(),
    returning: vi.fn().mockResolvedValue(result),
  };
  return chain;
};

describe("Revenue Distribution Transaction Safety Tests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.STELLAR_OPERATOR_SECRET_KEY = "test_secret_key";
    mockDb.select.mockImplementation(() => mockSelectChain([]));
  });

  describe("Idempotency - Prevent Double Execution", () => {
    it("returns existing distribution when same distributionId is used", async () => {
      const mockTalos = {
        id: "agent_1",
        creatorPublicKey: "GCREATOR",
        investorShare: 25,
      };

      const mockExistingDividend = {
        id: "div_123",
        talosId: "agent_1",
        distributionId: "dist_abc",
        status: "completed",
        breakdown: [{ patron: "GPATRON1", amount: 10, txHash: "tx_1" }],
      };

      mockDb.query.tlsTalos.findFirst.mockResolvedValue(mockTalos);
      mockDb.query.tlsDividends.findFirst.mockResolvedValue(
        mockExistingDividend,
      );

      const request = new NextRequest(
        "http://localhost:3000/api/talos/agent_1/revenue/distribute",
        {
          method: "POST",
          body: JSON.stringify({
            requesterPublicKey: "GCREATOR",
            distributionId: "dist_abc",
          }),
        },
      );

      const response = await distributePOST(request, {
        params: Promise.resolve({ id: "agent_1" }),
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.message).toBe("Distribution already executed (idempotent)");
      expect(body.dividendId).toBe("div_123");
      expect(body.status).toBe("completed");
      expect(body.transfers).toEqual(mockExistingDividend.breakdown);
    });
  });

  describe("Transaction Safety", () => {
    it("records failed state on transaction failure", async () => {
      const mockTalos = {
        id: "agent_1",
        creatorPublicKey: "GCREATOR",
        investorShare: 25,
      };

      mockDb.query.tlsTalos.findFirst.mockResolvedValue(mockTalos);
      mockDb.query.tlsDividends.findFirst.mockResolvedValue(null);

      mockDb.select.mockReturnValueOnce(mockSelectChain([{ total: "100" }]));
      mockDb.select.mockReturnValueOnce(
        mockSelectChain([
          { stellarPublicKey: "GPATRON1", pulseAmount: 100, status: "active" },
        ]),
      );

      const mockTxInsert = vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi
            .fn()
            .mockRejectedValue(new Error("Database constraint violation")),
        }),
      });

      mockDb.transaction.mockImplementation(async (callback) => {
        const mockTx = { insert: mockTxInsert };
        return callback(mockTx);
      });

      mockDb.insert.mockReturnValue(mockInsertChain([{ id: "div_failed" }]));

      const request = new NextRequest(
        "http://localhost:3000/api/talos/agent_1/revenue/distribute",
        {
          method: "POST",
          body: JSON.stringify({
            requesterPublicKey: "GCREATOR",
            distributionId: "dist_fail",
          }),
        },
      );

      const response = await distributePOST(request, {
        params: Promise.resolve({ id: "agent_1" }),
      });

      expect(response.status).toBe(200);
      expect(mockDb.insert).toHaveBeenCalledWith(tlsDividends);
    });

    it("wraps dividend insertion in transaction for atomicity", async () => {
      const mockTalos = {
        id: "agent_1",
        creatorPublicKey: "GCREATOR",
        investorShare: 25,
      };

      mockDb.query.tlsTalos.findFirst.mockResolvedValue(mockTalos);
      mockDb.query.tlsDividends.findFirst.mockResolvedValue(null);

      mockDb.select.mockReturnValueOnce(mockSelectChain([{ total: "100" }]));
      mockDb.select.mockReturnValueOnce(
        mockSelectChain([
          { stellarPublicKey: "GPATRON1", pulseAmount: 100, status: "active" },
        ]),
      );

      const mockTxInsert = vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: "div_123" }]),
        }),
      });

      mockDb.transaction.mockImplementation(async (callback) => {
        const mockTx = { insert: mockTxInsert };
        return callback(mockTx);
      });

      const request = new NextRequest(
        "http://localhost:3000/api/talos/agent_1/revenue/distribute",
        {
          method: "POST",
          body: JSON.stringify({
            requesterPublicKey: "GCREATOR",
            distributionId: "dist_tx_test",
          }),
        },
      );

      const response = await distributePOST(request, {
        params: Promise.resolve({ id: "agent_1" }),
      });

      expect(response.status).toBe(200);
      expect(mockDb.transaction).toHaveBeenCalled();

      // Verify the transaction callback was called with the mock transaction object
      expect(mockTxInsert).toHaveBeenCalledWith(tlsDividends);
    });
  });

  describe("Concurrency - Exactly-Once Distribution", () => {
    it("simulates concurrent requests with same distributionId to ensure exactly-once", async () => {
      const mockTalos = {
        id: "agent_1",
        creatorPublicKey: "GCREATOR",
        investorShare: 25,
      };

      const distributionId = "concurrent_dist_123";

      mockDb.query.tlsTalos.findFirst.mockResolvedValue(mockTalos);

      // First call: no existing distribution
      mockDb.query.tlsDividends.findFirst.mockResolvedValueOnce(null);

      mockDb.select.mockReturnValueOnce(mockSelectChain([{ total: "100" }]));
      mockDb.select.mockReturnValueOnce(
        mockSelectChain([
          { stellarPublicKey: "GPATRON1", pulseAmount: 100, status: "active" },
        ]),
      );

      const mockTxInsert = vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: "div_123" }]),
        }),
      });

      mockDb.transaction.mockImplementation(async (callback) => {
        const mockTx = { insert: mockTxInsert };
        return callback(mockTx);
      });

      // Create two concurrent requests with the same distributionId
      const request1 = new NextRequest(
        "http://localhost:3000/api/talos/agent_1/revenue/distribute",
        {
          method: "POST",
          body: JSON.stringify({
            requesterPublicKey: "GCREATOR",
            distributionId,
          }),
        },
      );

      const request2 = new NextRequest(
        "http://localhost:3000/api/talos/agent_1/revenue/distribute",
        {
          method: "POST",
          body: JSON.stringify({
            requesterPublicKey: "GCREATOR",
            distributionId,
          }),
        },
      );

      // Execute first request
      const response1 = await distributePOST(request1, {
        params: Promise.resolve({ id: "agent_1" }),
      });

      expect(response1.status).toBe(200);
      const body1 = await response1.json();
      expect(body1.dividendId).toBe("div_123");

      // Second call: existing distribution found (idempotency)
      mockDb.query.tlsDividends.findFirst.mockResolvedValueOnce({
        id: "div_123",
        talosId: "agent_1",
        distributionId,
        status: "completed",
        breakdown: [],
      });

      // Execute second request (should hit idempotency check)
      const response2 = await distributePOST(request2, {
        params: Promise.resolve({ id: "agent_1" }),
      });

      expect(response2.status).toBe(200);
      const body2 = await response2.json();
      expect(body2.message).toBe("Distribution already executed (idempotent)");
      expect(body2.dividendId).toBe("div_123");

      // Verify transaction was only called once (first request)
      expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    });
  });
});

describe("Revenue distribution validation and preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.STELLAR_OPERATOR_SECRET_KEY = "test_secret_key";
    mockDb.select.mockImplementation(() => mockSelectChain([]));
  });

  const params = { params: Promise.resolve({ id: "agent_1" }) };

  it("rejects a request without requesterPublicKey", async () => {
    const response = await distributePOST(
      new NextRequest("http://localhost/api/talos/agent_1/revenue/distribute", {
        method: "POST",
        body: JSON.stringify({ distributionId: "dist_missing_requester" }),
      }),
      params,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "requesterPublicKey is required",
    });
  });

  it("returns 404 when the Talos does not exist", async () => {
    mockDb.query.tlsTalos.findFirst.mockResolvedValue(null);

    const response = await distributePOST(
      new NextRequest("http://localhost/api/talos/agent_1/revenue/distribute", {
        method: "POST",
        body: JSON.stringify({ requesterPublicKey: "GCREATOR" }),
      }),
      params,
    );

    expect(response.status).toBe(404);
  });

  it("rejects a requester who is neither creator nor operator", async () => {
    mockDb.query.tlsTalos.findFirst.mockResolvedValue({
      id: "agent_1",
      creatorPublicKey: "GCREATOR",
      investorShare: 25,
    });
    mockDb.query.tlsDividends.findFirst.mockResolvedValue(null);

    const response = await distributePOST(
      new NextRequest("http://localhost/api/talos/agent_1/revenue/distribute", {
        method: "POST",
        body: JSON.stringify({ requesterPublicKey: "GUNAUTHORIZED" }),
      }),
      params,
    );

    expect(response.status).toBe(403);
  });

  it("returns a zero-valued preview without dividing by zero for a zero-pulse patron", async () => {
    mockDb.query.tlsTalos.findFirst.mockResolvedValue({
      id: "agent_1",
      investorShare: null,
    });
    mockDb.select
      .mockReturnValueOnce(mockSelectChain([{ total: "100" }]))
      .mockReturnValueOnce(
        mockSelectChain([
          { stellarPublicKey: "GZERO", pulseAmount: 0, status: "active" },
        ]),
      );

    const response = await distributePreviewGET(
      new NextRequest("http://localhost/api/talos/agent_1/revenue/distribute"),
      params,
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.investorSharePercent).toBe(25);
    expect(body.breakdown).toEqual([
      {
        stellarPublicKey: "GZERO",
        pulseAmount: 0,
        sharePercent: "0",
        estimatedUsdc: "0",
        estimatedStroops: "0",
      },
    ]);
  });

  it("returns 404 when previewing a missing Talos", async () => {
    mockDb.query.tlsTalos.findFirst.mockResolvedValue(null);

    const response = await distributePreviewGET(
      new NextRequest("http://localhost/api/talos/missing/revenue/distribute"),
      params,
    );

    expect(response.status).toBe(404);
  });
  it("returns a privacy-safe 500 when the POST storage dependency fails", async () => {
    mockDb.query.tlsTalos.findFirst.mockRejectedValue(
      new Error("database unavailable"),
    );

    const response = await distributePOST(
      new NextRequest("http://localhost/api/talos/agent_1/revenue/distribute", {
        method: "POST",
        body: JSON.stringify({ requesterPublicKey: "GCREATOR" }),
      }),
      params,
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Internal server error" });
  });

  it("returns a privacy-safe 500 when the preview storage dependency fails", async () => {
    mockDb.query.tlsTalos.findFirst.mockRejectedValue(
      new Error("database unavailable"),
    );

    const response = await distributePreviewGET(
      new NextRequest("http://localhost/api/talos/agent_1/revenue/distribute"),
      params,
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Internal server error" });
  });
});

describe("Exact stroop allocation (issue #1705)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.STELLAR_OPERATOR_SECRET_KEY = "test_secret_key";
    mockDb.select.mockImplementation(() => mockSelectChain([]));
  });

  const params = { params: Promise.resolve({ id: "agent_1" }) };

  // 10 USDC revenue, 34% to patrons -> 34_000_000 distributable stroops.
  // Three patrons of 100 pulse each: floor 11_333_333 stroops plus a
  // deterministic 1-stroop remainder assigned to "GA" (key tie-break).
  const mockRevenueAndPatrons = (investorShare = 34) => {
    mockDb.query.tlsTalos.findFirst.mockResolvedValue({
      id: "agent_1",
      creatorPublicKey: "GCREATOR",
      investorShare,
    });
    mockDb.query.tlsDividends.findFirst.mockResolvedValue(null);
    mockDb.select
      .mockReturnValueOnce(mockSelectChain([{ total: "10.000000" }]))
      .mockReturnValueOnce(
        mockSelectChain([
          { stellarPublicKey: "GC", pulseAmount: 100, status: "active" },
          { stellarPublicKey: "GA", pulseAmount: 100, status: "active" },
          { stellarPublicKey: "GB", pulseAmount: 100, status: "active" },
        ]),
      );
  };

  it("POST conserves the distributable amount in exact stroops", async () => {
    mockRevenueAndPatrons();
    mockDb.transaction.mockImplementation(
      async (callback: (tx: unknown) => unknown) => {
        const mockTxInsert = vi.fn().mockReturnValue({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: "div_1" }]),
          }),
        });
        return callback({ insert: mockTxInsert });
      },
    );

    const response = await distributePOST(
      new NextRequest("http://localhost/api/talos/agent_1/revenue/distribute", {
        method: "POST",
        body: JSON.stringify({
          requesterPublicKey: "GCREATOR",
          distributionId: "dist_stroops",
        }),
      }),
      params,
    );

    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.distributableStroops).toBe("34000000");
    expect(body.distributableUsdc).toBe("3.4000000");

    const transferredStroops = body.transfers.reduce(
      (s: bigint, t: { amountStroops: string }) => s + BigInt(t.amountStroops),
      BigInt(0),
    );
    const remainderStroops = BigInt(body.remainderStroops);
    // transferred total + reported remainder === distributable amount
    expect(transferredStroops + remainderStroops).toBe(
      BigInt(body.distributableStroops),
    );
    expect(remainderStroops).toBe(BigInt(0));

    // Every transfer is an exact 7-decimal stroop amount.
    for (const t of body.transfers) {
      expect(t.amountUsdc).toMatch(/^\d+\.\d{7}$/);
      expect(BigInt(t.amountStroops)).toBeGreaterThan(BigInt(0));
    }

    // Deterministic remainder: "GA" receives the extra stroop.
    const byPatron = Object.fromEntries(
      body.transfers.map((t: { patron: string; amountStroops: string }) => [
        t.patron,
        t.amountStroops,
      ]),
    );
    expect(byPatron).toEqual({
      GC: "11333333",
      GA: "11333334",
      GB: "11333333",
    });
  });

  it("GET preview exposes the same exact allocation as POST", async () => {
    mockDb.query.tlsTalos.findFirst.mockResolvedValue({
      id: "agent_1",
      investorShare: 34,
    });
    mockDb.select
      .mockReturnValueOnce(mockSelectChain([{ total: "10.000000" }]))
      .mockReturnValueOnce(
        mockSelectChain([
          { stellarPublicKey: "GC", pulseAmount: 100, status: "active" },
          { stellarPublicKey: "GA", pulseAmount: 100, status: "active" },
          { stellarPublicKey: "GB", pulseAmount: 100, status: "active" },
        ]),
      );

    const response = await distributePreviewGET(
      new NextRequest("http://localhost/api/talos/agent_1/revenue/distribute"),
      params,
    );

    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.distributableStroops).toBe("34000000");
    expect(body.remainderStroops).toBe("0");

    const previewByKey = Object.fromEntries(
      body.breakdown.map(
        (b: {
          stellarPublicKey: string;
          estimatedStroops: string;
          estimatedUsdc: string;
        }) => [
          b.stellarPublicKey,
          { stroops: b.estimatedStroops, usdc: b.estimatedUsdc },
        ],
      ),
    );
    expect(previewByKey).toEqual({
      GC: { stroops: "11333333", usdc: "1.1333333" },
      GA: { stroops: "11333334", usdc: "1.1333334" },
      GB: { stroops: "11333333", usdc: "1.1333333" },
    });

    // Preview allocations sum to the distributable amount exactly.
    const previewTotal = body.breakdown.reduce(
      (s: bigint, b: { estimatedStroops: string }) =>
        s + BigInt(b.estimatedStroops),
      BigInt(0),
    );
    expect(previewTotal).toBe(BigInt(body.distributableStroops));
  });

  it("boundary: zero investor share distributes nothing and reports zero remainder", async () => {
    mockRevenueAndPatrons(0);

    const response = await distributePOST(
      new NextRequest("http://localhost/api/talos/agent_1/revenue/distribute", {
        method: "POST",
        body: JSON.stringify({
          requesterPublicKey: "GCREATOR",
          distributionId: "dist_zero",
        }),
      }),
      params,
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.distributableStroops).toBe("0");
    expect(body.remainderStroops).toBe("0");
    expect(body.transfers).toEqual([]);
  });
});
