/**
 * Focused tests for issue #1732:
 *   fix(web): use the configured network passphrase when parsing job and
 *   buy-token transactions.
 *
 * Before this fix both routes hard-coded Networks.TESTNET. The fix reads the
 * network from STELLAR_NETWORK via getNetworkPassphrase() (stellar-config →
 * stellar.ts) so the passphrase matches the deployment's network, and rejects
 * XDR signed for a different network with a clear HTTP 400.
 *
 * Test matrix
 * ───────────
 * jobs route
 *   positive  — signedXdr parsed with the configured passphrase succeeds
 *   negative  — signedXdr signed for a different network → 400 with clear message
 *   boundary  — legacy txHash path is unaffected (no XDR parsing)
 *
 * buy-token route
 *   positive  — Mitos transfer transaction built with getNetworkPassphrase()
 *   negative  — XDR envelope from a different network → 400 with clear message
 */

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  Keypair,
  Asset,
  TransactionBuilder,
  Operation,
  Networks,
  Account,
} from "@stellar/stellar-sdk";

// ─── Shared constants ─────────────────────────────────────────────────────────

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const MAINNET_PASSPHRASE = "Public Global Stellar Network ; September 2015";
const USDC_ISSUER_TESTNET = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const OPERATOR = "GCEFRNTKTNYOS7QFQ7USU57N3NZZA65FXAVGA2WKFYJGKQZSM5WNAKRL";
const AGENT_ID = "agent-passphrase-test";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function buildXDR(
  sourceKeypair: ReturnType<typeof Keypair.random>,
  passphrase: string,
  destinationKey = OPERATOR,
  amount = "5.0000000",
): string {
  const src = new Account(sourceKeypair.publicKey(), "12345");
  const usdcAsset = new Asset("USDC", USDC_ISSUER_TESTNET);
  const tx = new TransactionBuilder(src, { fee: "100", networkPassphrase: passphrase })
    .addOperation(
      Operation.payment({
        destination: destinationKey,
        asset: usdcAsset,
        amount,
      }),
    )
    .setTimeout(60)
    .build();
  tx.sign(sourceKeypair);
  return tx.toXDR();
}

// ─── Mocks (hoisted) ──────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => {
  const submitTransaction = vi.fn().mockResolvedValue({ hash: "tx-hash-ok" });
  const loadAccount = vi.fn().mockImplementation(async (pk: string) => {
    const acc = new Account(pk, "12345");
    return acc;
  });

  return {
    // Network passphrase returned by stellar.ts (overridden per-test)
    networkPassphrase: "Test SDF Network ; September 2015" as string,

    // Shared DB helpers for jobs route
    mockInsert: vi.fn(),
    mockUpdate: vi.fn(),
    mockFulfillInstant: vi.fn(),

    // DB results for jobs
    _serviceResult: [] as any[],
    _talosResult: [] as any[],
    _commerceJobsSelectCount: 0,
    _idempotencyResult: [] as any[],
    _dupeResult: [] as any[],

    // buy-token DB helpers
    mockFindFirstTalos: vi.fn(),
    mockFindFirstTokenPurchase: vi.fn(),
    mockFindFirstPatrons: vi.fn(),
    mockGetAccountInfo: vi.fn(),

    // Horizon
    submitTransaction,
    loadAccount,
    transactionCall: vi.fn(),
  };
});

// ─── Module mocks ─────────────────────────────────────────────────────────────

vi.mock("@/lib/stellar", () => ({
  getNetworkPassphrase: () => mocks.networkPassphrase,
  getUSDCIssuer: () => USDC_ISSUER_TESTNET,
  getAccountInfo: (...args: any[]) => mocks.mockGetAccountInfo(...args),
}));

vi.mock("@/lib/stellar-config", () => ({
  OPERATOR_PUBLIC_KEY: OPERATOR,
  USDC_ISSUER: USDC_ISSUER_TESTNET,
}));

vi.mock("@/lib/quota", () => ({
  checkAndIncrementQuota: vi.fn().mockResolvedValue({
    ok: true,
    limit: 100,
    remaining: 99,
    resetAt: new Date(),
  }),
  quotaExceededResponse: vi.fn(),
  applyQuotaHeaders: vi.fn().mockImplementation((res: Response) => res),
  IDEMPOTENCY_KEY_MAX_BYTES: 128,
}));

vi.mock("@/lib/fulfillment", () => ({
  fulfillInstant: (...args: any[]) => mocks.mockFulfillInstant(...args),
}));

vi.mock("@/lib/reputation-ledger", () => ({
  ingestJobToLedger: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/db/db-retry", () => ({
  withTransactionRetry: vi.fn().mockImplementation(async (cb: any) => {
    const result = await cb({
      insert: (...a: any[]) => mocks.mockInsert(...a),
      update: (...a: any[]) => mocks.mockUpdate(...a),
    });
    return result;
  }),
}));

// Table-aware db.select() mock used by the jobs route
vi.mock("@/db", () => {
  const makeChain = () => {
    let resolvedTable: any = null;
    const chain: any = {
      from: vi.fn((table: any) => {
        resolvedTable = table;
        return chain;
      }),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      then: vi.fn().mockImplementation((cb: (r: any) => any) => {
        const syms: symbol[] = resolvedTable
          ? Object.getOwnPropertySymbols(resolvedTable)
          : [];
        const nameSym = syms.find((s) => s.toString() === "Symbol(drizzle:Name)");
        const tableName: string = nameSym ? resolvedTable[nameSym] : "";

        if (tableName === "tls_commerce_services") {
          return Promise.resolve(cb(mocks._serviceResult));
        }
        if (tableName === "tls_talos") {
          return Promise.resolve(cb(mocks._talosResult));
        }
        if (tableName === "tls_commerce_jobs") {
          mocks._commerceJobsSelectCount += 1;
          const result =
            mocks._commerceJobsSelectCount === 1
              ? mocks._idempotencyResult
              : mocks._dupeResult;
          return Promise.resolve(cb(result));
        }
        return Promise.resolve(cb([]));
      }),
    };
    return chain;
  };

  return {
    db: {
      select: () => makeChain(),
      insert: (...a: any[]) => mocks.mockInsert(...a),
      update: (...a: any[]) => mocks.mockUpdate(...a),
      query: {
        tlsTalos: { findFirst: (...a: any[]) => mocks.mockFindFirstTalos(...a) },
        tlsTokenPurchases: {
          findFirst: (...a: any[]) => mocks.mockFindFirstTokenPurchase(...a),
        },
        tlsPatrons: {
          findFirst: (...a: any[]) => mocks.mockFindFirstPatrons(...a),
        },
      },
    },
  };
});

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const original = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    ...original,
    Horizon: {
      Server: class {
        loadAccount = (...args: any[]) => mocks.loadAccount(...args);
        submitTransaction = (...args: any[]) => mocks.submitTransaction(...args);
        transactions = vi.fn(() => ({
          transaction: vi.fn(() => ({ call: mocks.transactionCall })),
        }));
      },
    },
  };
});

// ─── Shared setup helpers ──────────────────────────────────────────────────────

const mockService = {
  id: "svc-1",
  talosId: AGENT_ID,
  serviceName: "research",
  price: "5.00",
  currency: "USDC",
  fulfillmentMode: "async",
  stellarPublicKey: OPERATOR,
};

const mockTalos = {
  id: AGENT_ID,
  agentOnline: true,
  status: "Active",
  name: "Test Agent",
  agentWalletAddress: "GWALLET",
};

function setupJobsSelects() {
  mocks._serviceResult = [mockService];
  mocks._talosResult = [mockTalos];
  mocks._commerceJobsSelectCount = 0;
  mocks._idempotencyResult = [];
  mocks._dupeResult = [];
}

function setupJobsInsertMock() {
  mocks.mockInsert.mockImplementation(() => ({
    values: vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([
        { id: "job-1", status: "pending", serviceName: "research" },
      ]),
    }),
  }));
  mocks.mockUpdate.mockReturnValue({
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue([]),
    }),
  });
}

// ─── jobs route — network passphrase tests ────────────────────────────────────

describe("jobs route — network passphrase (issue #1732)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.networkPassphrase = TESTNET_PASSPHRASE;
    setupJobsSelects();
    setupJobsInsertMock();
  });

  afterEach(() => {
    mocks.networkPassphrase = TESTNET_PASSPHRASE;
  });

  it("positive: accepts signedXdr built with the configured network passphrase", async () => {
    const { POST } = await import("../src/app/api/talos/[id]/jobs/route");
    const buyerKeypair = Keypair.random();
    const signedXdr = buildXDR(buyerKeypair, TESTNET_PASSPHRASE);

    mocks.submitTransaction.mockResolvedValue({ hash: "tx-ok-1" });

    const req = new NextRequest(`http://localhost/api/talos/${AGENT_ID}/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerPublicKey: buyerKeypair.publicKey(),
        signedXdr,
      }),
    });

    const res = await POST(req, { params: Promise.resolve({ id: AGENT_ID }) });
    expect(res.status).toBe(201);
  });

  it("negative: rejects signedXdr signed for a different network with 400", async () => {
    // Reconfigure the route to think it is on mainnet
    mocks.networkPassphrase = MAINNET_PASSPHRASE;

    const { POST } = await import("../src/app/api/talos/[id]/jobs/route");
    const buyerKeypair = Keypair.random();
    // XDR built with TESTNET passphrase — wrong for the mainnet-configured route
    const signedXdr = buildXDR(buyerKeypair, TESTNET_PASSPHRASE);

    const req = new NextRequest(`http://localhost/api/talos/${AGENT_ID}/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerPublicKey: buyerKeypair.publicKey(),
        signedXdr,
      }),
    });

    const res = await POST(req, { params: Promise.resolve({ id: AGENT_ID }) });
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toMatch(/different network/i);
    // No Horizon submission attempted
    expect(mocks.submitTransaction).not.toHaveBeenCalled();
  });

  it("boundary: legacy txHash path is not affected by passphrase check", async () => {
    const { POST } = await import("../src/app/api/talos/[id]/jobs/route");

    const req = new NextRequest(`http://localhost/api/talos/${AGENT_ID}/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerPublicKey: Keypair.random().publicKey(),
        txHash: "legacy-tx-hash-1",
      }),
    });

    const res = await POST(req, { params: Promise.resolve({ id: AGENT_ID }) });
    // Should succeed (pending job created) without any XDR parsing
    expect(res.status).toBe(201);
    expect(mocks.submitTransaction).not.toHaveBeenCalled();
  });
});

// ─── buy-token route — network passphrase tests ───────────────────────────────

describe("buy-token route — network passphrase (issue #1732)", () => {
  const buyerKeypair = Keypair.random();
  const buyerPublicKey = buyerKeypair.publicKey();

  function buildEnvelopeXDR(passphrase: string) {
    const src = new Account(buyerPublicKey, "12345");
    const usdcAsset = new Asset("USDC", USDC_ISSUER_TESTNET);
    const tx = new TransactionBuilder(src, {
      fee: "100",
      networkPassphrase: passphrase,
    })
      .addOperation(
        Operation.payment({
          destination: OPERATOR,
          asset: usdcAsset,
          amount: "10.0000000",
        }),
      )
      .setTimeout(60)
      .build();
    tx.sign(buyerKeypair);
    return tx.toXDR();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.networkPassphrase = TESTNET_PASSPHRASE;

    mocks.mockFindFirstTalos.mockResolvedValue({
      id: AGENT_ID,
      pulsePrice: "1.0",
      minPatronPulse: 100,
      agentWalletAddress: null,
      stellarAssetCode: null,
      tokenSymbol: "MITOS",
    });
    mocks.mockFindFirstTokenPurchase.mockResolvedValue(null);
    mocks.mockFindFirstPatrons.mockResolvedValue(null);
    mocks.mockGetAccountInfo.mockResolvedValue({
      exists: true,
      xlmBalance: "100",
      usdcBalance: "1000",
    });
    mocks.mockInsert.mockReturnValue({
      values: vi.fn().mockResolvedValue([]),
    });
    mocks.mockUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    });
  });

  afterEach(() => {
    mocks.networkPassphrase = TESTNET_PASSPHRASE;
  });

  it("positive: accepts envelope_xdr built with the configured passphrase", async () => {
    const { POST } = await import(
      "../src/app/api/talos/[id]/buy-token/route"
    );
    const envelopeXdr = buildEnvelopeXDR(TESTNET_PASSPHRASE);

    mocks.transactionCall.mockResolvedValue({
      successful: true,
      source_account: buyerPublicKey,
      envelope_xdr: envelopeXdr,
    });

    const req = new Request(`http://localhost/api/talos/${AGENT_ID}/buy-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerPublicKey,
        amount: 10,
        txHash: "tx-bt-ok",
      }),
    });

    const res = await POST(req, { params: Promise.resolve({ id: AGENT_ID }) });
    expect(res.status).toBe(200);
  });

  it("negative: rejects envelope_xdr signed for a different network with 400", async () => {
    // Route is configured for mainnet but the envelope was signed for testnet
    mocks.networkPassphrase = MAINNET_PASSPHRASE;

    const { POST } = await import(
      "../src/app/api/talos/[id]/buy-token/route"
    );
    // XDR signed with TESTNET — will not parse against MAINNET passphrase
    const envelopeXdr = buildEnvelopeXDR(TESTNET_PASSPHRASE);

    mocks.transactionCall.mockResolvedValue({
      successful: true,
      source_account: buyerPublicKey,
      envelope_xdr: envelopeXdr,
    });

    const req = new Request(`http://localhost/api/talos/${AGENT_ID}/buy-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerPublicKey,
        amount: 10,
        txHash: "tx-bt-wrong-net",
      }),
    });

    const res = await POST(req, { params: Promise.resolve({ id: AGENT_ID }) });
    const body = await res.json();

    expect(res.status).toBe(400);
    // The error must clearly communicate the problem (not a generic 500)
    expect(body.error).toBeTruthy();
  });
});
