// @vitest-environment node
/**
 * Focused tests proving revenue distribution and buyback routes read the
 * validated Horizon URL and network passphrase from stellar-config, fail
 * closed on invalid configuration, and never produce a testnet transaction
 * when configured for mainnet.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Account, Keypair, Networks, Transaction } from "@stellar/stellar-sdk";
import { NextRequest } from "next/server";
import {
  CANONICAL_HORIZON_URLS,
  CANONICAL_USDC_ISSUERS,
  validateStellarAssetConfig,
} from "../src/lib/stellar-config";

const mocks = vi.hoisted(() => ({
  horizonUrls: [] as string[],
  submittedTxs: [] as Transaction[],
  loadAccount: vi.fn(),
  submitTransaction: vi.fn(),
  findTalos: vi.fn(),
  findDividend: vi.fn(),
  findBuyback: vi.fn(),
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  transaction: vi.fn(),
  txInsert: vi.fn(),
  txUpdate: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: {
    query: {
      tlsTalos: { findFirst: (...a: unknown[]) => mocks.findTalos(...a) },
      tlsDividends: { findFirst: (...a: unknown[]) => mocks.findDividend(...a) },
      tlsBuybackRequests: { findFirst: (...a: unknown[]) => mocks.findBuyback(...a) },
    },
    select: (...a: unknown[]) => mocks.select(...a),
    insert: (...a: unknown[]) => mocks.insert(...a),
    update: (...a: unknown[]) => mocks.update(...a),
    transaction: (...a: unknown[]) => mocks.transaction(...a),
  },
}));

vi.mock("@/db/db-retry", () => ({
  withTransactionRetry: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
    cb({
      insert: (...a: unknown[]) => mocks.txInsert(...a),
      update: (...a: unknown[]) => mocks.txUpdate(...a),
    }),
  ),
}));

vi.mock("@/lib/auth", () => ({
  verifyAgentApiKey: vi.fn(async () => ({ ok: true, talos: { id: "talos_1" } })),
}));

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: vi.fn(function (url: string) {
        mocks.horizonUrls.push(url);
        return {
          loadAccount: mocks.loadAccount,
          submitTransaction: mocks.submitTransaction,
        };
      }),
    },
  };
});

function stubStellarEnv(env: {
  network?: string;
  publicNetwork?: string;
  horizonUrl?: string;
  publicHorizonUrl?: string;
  issuer?: string;
}) {
  vi.stubEnv("STELLAR_NETWORK", env.network ?? "");
  vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", env.publicNetwork ?? "");
  vi.stubEnv("STELLAR_HORIZON_URL", env.horizonUrl ?? "");
  vi.stubEnv("NEXT_PUBLIC_STELLAR_HORIZON_URL", env.publicHorizonUrl ?? "");
  vi.stubEnv("STELLAR_USDC_ISSUER", env.issuer ?? "");
  vi.stubEnv("NEXT_PUBLIC_STELLAR_USDC_ISSUER", "");
  vi.resetModules();
}

function selectChain(result: unknown) {
  return {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    then: vi.fn((cb: (val: unknown) => unknown) => cb(result)),
  };
}

function writeChain() {
  return {
    values: vi.fn().mockReturnThis(),
    returning: vi.fn().mockResolvedValue([{ id: "div_1" }]),
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(undefined),
  };
}

describe("Horizon URL validation in stellar-config", () => {
  it("normalizes trailing slashes on valid custom Horizon URLs", () => {
    const result = validateStellarAssetConfig({
      STELLAR_NETWORK: "mainnet",
      STELLAR_HORIZON_URL: "https://horizon.custom.example///",
    });
    expect(result.ok && result.config.horizonUrl).toBe("https://horizon.custom.example");
  });

  it("rejects malformed or non-http(s) Horizon URLs", () => {
    for (const bad of ["not-a-url", "ftp://horizon.stellar.org", "javascript:alert(1)"]) {
      const result = validateStellarAssetConfig({ STELLAR_HORIZON_URL: bad });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.issues.map((i) => i.code)).toContain("invalid_horizon_url");
      }
    }
  });

  it("rejects conflicting NEXT_PUBLIC_STELLAR_HORIZON_URL and STELLAR_HORIZON_URL", () => {
    const result = validateStellarAssetConfig({
      STELLAR_NETWORK: "mainnet",
      NEXT_PUBLIC_STELLAR_HORIZON_URL: "https://horizon-a.example",
      STELLAR_HORIZON_URL: "https://horizon-b.example",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((i) => i.code)).toContain("horizon_url_conflict");
    }
  });

  it("rejects testnet Horizon URL on mainnet and mainnet Horizon URL on testnet", () => {
    const mainnetWithTestnetUrl = validateStellarAssetConfig({
      STELLAR_NETWORK: "mainnet",
      STELLAR_HORIZON_URL: CANONICAL_HORIZON_URLS.testnet,
    });
    expect(mainnetWithTestnetUrl.ok).toBe(false);
    if (!mainnetWithTestnetUrl.ok) {
      expect(mainnetWithTestnetUrl.issues.map((i) => i.code)).toContain("horizon_network_mismatch");
    }

    const testnetWithMainnetUrl = validateStellarAssetConfig({
      STELLAR_NETWORK: "testnet",
      STELLAR_HORIZON_URL: CANONICAL_HORIZON_URLS.mainnet,
    });
    expect(testnetWithMainnetUrl.ok).toBe(false);
    if (!testnetWithMainnetUrl.ok) {
      expect(testnetWithMainnetUrl.issues.map((i) => i.code)).toContain("horizon_network_mismatch");
    }
  });
});

describe("revenue routes use validated mainnet Stellar config (never testnet)", () => {
  const operatorKeypair = Keypair.random();
  const patronKeypair = Keypair.random();
  const mitosIssuer = Keypair.random().publicKey();
  const params = { params: Promise.resolve({ id: "talos_1" }) };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.horizonUrls.length = 0;
    mocks.submittedTxs.length = 0;

    vi.stubEnv("STELLAR_OPERATOR_SECRET_KEY", operatorKeypair.secret());
    vi.stubEnv("STELLAR_OPERATOR_PUBLIC_KEY", operatorKeypair.publicKey());

    mocks.loadAccount.mockResolvedValue(new Account(operatorKeypair.publicKey(), "100"));
    mocks.submitTransaction.mockImplementation(async (tx: Transaction) => {
      mocks.submittedTxs.push(tx);
      return { hash: "f".repeat(64) };
    });

    mocks.findDividend.mockResolvedValue(undefined);
    mocks.findBuyback.mockResolvedValue(undefined);
    mocks.insert.mockReturnValue(writeChain());
    mocks.update.mockReturnValue(writeChain());
    mocks.txInsert.mockReturnValue(writeChain());
    mocks.txUpdate.mockReturnValue(writeChain());
    mocks.transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({ insert: () => writeChain() }),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("POST /api/talos/:id/revenue/distribute builds a mainnet tx and targets mainnet Horizon", async () => {
    stubStellarEnv({
      network: "mainnet",
      issuer: CANONICAL_USDC_ISSUERS.mainnet,
    });

    mocks.findTalos.mockResolvedValue({
      id: "talos_1",
      creatorPublicKey: operatorKeypair.publicKey(),
      investorShare: 25,
    });
    mocks.select
      .mockReturnValueOnce(selectChain([{ total: "100" }]))
      .mockReturnValueOnce(
        selectChain([{ stellarPublicKey: patronKeypair.publicKey(), pulseAmount: 1000 }]),
      );

    const { POST } = await import("../src/app/api/talos/[id]/revenue/distribute/route");
    const req = new NextRequest("http://localhost/api/talos/talos_1/revenue/distribute", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requesterPublicKey: operatorKeypair.publicKey() }),
    });

    const res = await POST(req, params);
    expect(res.status).toBe(200);

    expect(mocks.horizonUrls).toEqual([CANONICAL_HORIZON_URLS.mainnet]);
    expect(mocks.horizonUrls).not.toContain(CANONICAL_HORIZON_URLS.testnet);

    expect(mocks.submittedTxs).toHaveLength(1);
    expect(mocks.submittedTxs[0].networkPassphrase).toBe(Networks.PUBLIC);
    expect(mocks.submittedTxs[0].networkPassphrase).not.toBe(Networks.TESTNET);
  });

  it("POST /api/talos/:id/revenue/buyback builds a mainnet tx and targets mainnet Horizon", async () => {
    stubStellarEnv({
      network: "mainnet",
      issuer: CANONICAL_USDC_ISSUERS.mainnet,
    });

    mocks.findTalos.mockResolvedValue({
      id: "talos_1",
      stellarAssetCode: `MITOS:${mitosIssuer}`,
    });

    const { POST } = await import("../src/app/api/talos/[id]/revenue/buyback/route");
    const req = new NextRequest("http://localhost/api/talos/talos_1/revenue/buyback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ usdcAmount: 5, mitosAmount: 100 }),
    });

    const res = await POST(req, params);
    expect(res.status).toBe(200);

    expect(mocks.horizonUrls).toEqual([CANONICAL_HORIZON_URLS.mainnet]);
    expect(mocks.horizonUrls).not.toContain(CANONICAL_HORIZON_URLS.testnet);

    expect(mocks.submittedTxs).toHaveLength(1);
    expect(mocks.submittedTxs[0].networkPassphrase).toBe(Networks.PUBLIC);
    expect(mocks.submittedTxs[0].networkPassphrase).not.toBe(Networks.TESTNET);
  });

  it("GET /api/talos/:id/revenue/buyback queries the configured mainnet Horizon endpoint", async () => {
    stubStellarEnv({
      network: "mainnet",
      horizonUrl: "https://horizon.custom-mainnet.example",
      issuer: CANONICAL_USDC_ISSUERS.mainnet,
    });

    mocks.findTalos.mockResolvedValue({
      id: "talos_1",
      stellarAssetCode: `MITOS:${mitosIssuer}`,
      treasuryShare: 15,
      investorShare: 25,
      totalSupply: 1000,
    });
    mocks.select
      .mockReturnValueOnce(selectChain([{ total: "100" }]))
      .mockReturnValueOnce(selectChain([{ total: "-10" }]));
    mocks.loadAccount.mockResolvedValue({
      balances: [{ asset_code: "MITOS", asset_issuer: mitosIssuer, balance: "250" }],
    });

    const { GET } = await import("../src/app/api/talos/[id]/revenue/buyback/route");
    const req = new NextRequest("http://localhost/api/talos/talos_1/revenue/buyback", {
      method: "GET",
    });

    const res = await GET(req, params);
    expect(res.status).toBe(200);
    expect(mocks.horizonUrls).toEqual(["https://horizon.custom-mainnet.example"]);
    expect(mocks.horizonUrls).not.toContain(CANONICAL_HORIZON_URLS.testnet);
  });

  it("fails closed on invalid Stellar network configuration and never submits a transaction", async () => {
    stubStellarEnv({
      network: "mainnet",
      horizonUrl: CANONICAL_HORIZON_URLS.testnet,
    });

    await expect(
      import("../src/app/api/talos/[id]/revenue/distribute/route"),
    ).rejects.toThrow(/horizon_network_mismatch/);

    await expect(
      import("../src/app/api/talos/[id]/revenue/buyback/route"),
    ).rejects.toThrow(/horizon_network_mismatch/);

    expect(mocks.submittedTxs).toHaveLength(0);
    expect(mocks.horizonUrls).toHaveLength(0);
  });
});
