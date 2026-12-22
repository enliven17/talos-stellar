// @vitest-environment node
/**
 * Revenue distribution and buyback must sign for the network configured in
 * `stellar-config` and submit to its Horizon endpoint — never a hard-coded
 * testnet one — and must fail closed when that configuration is invalid.
 *
 * Uses the real Stellar SDK TransactionBuilder with a fake Horizon transport
 * that records the endpoint and every submitted transaction. No network
 * access, credentials or funded accounts are involved.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Keypair, Networks, type Transaction } from "@stellar/stellar-sdk";
import {
  CANONICAL_HORIZON_URLS,
  CANONICAL_USDC_ISSUERS,
  validateStellarNetworkConfig,
} from "../src/lib/stellar-config";

const mocks = vi.hoisted(() => ({
  horizonUrls: [] as string[],
  submitted: [] as Array<{ networkPassphrase: string }>,
  findTalos: vi.fn(),
  findDividend: vi.fn(),
  findBuyback: vi.fn(),
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      // Fake transport: records the endpoint, never touches the network.
      Server: vi.fn(function (url: string) {
        mocks.horizonUrls.push(url);
        return {
          loadAccount: vi.fn(async () => new actual.Account(actual.Keypair.random().publicKey(), "1")),
          submitTransaction: vi.fn(async (tx: Transaction) => {
            mocks.submitted.push(tx);
            return { hash: "f".repeat(64) };
          }),
        };
      }),
    },
  };
});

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
    cb({ insert: () => writeChain(), update: () => writeChain() }),
  ),
}));

vi.mock("@/lib/auth", () => ({
  verifyAgentApiKey: vi.fn(async () => ({ ok: true, talos: { id: "talos_1" } })),
}));

function writeChain() {
  return {
    values: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(undefined),
    returning: vi.fn().mockResolvedValue([{ id: "div_1" }]),
    then: (resolve: (v: unknown) => unknown) => resolve(undefined),
  };
}

function selectChain(result: unknown) {
  return {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    then: (resolve: (v: unknown) => unknown) => resolve(result),
  };
}

const CREATOR = Keypair.random().publicKey();
const PATRON = Keypair.random().publicKey();
const MITOS_ISSUER = Keypair.random().publicKey();
const params = { params: Promise.resolve({ id: "talos_1" }) };

type NetworkEnv = { network?: string; horizon?: string; issuer?: string };

/** Stub env, then load a fresh route so module-level config matches it. */
function stubNetworkEnv(env: NetworkEnv) {
  vi.stubEnv("STELLAR_NETWORK", env.network ?? "");
  vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", env.network ?? "");
  vi.stubEnv("STELLAR_HORIZON_URL", env.horizon ?? "");
  vi.stubEnv("STELLAR_USDC_ISSUER", env.issuer ?? "");
  vi.stubEnv("NEXT_PUBLIC_STELLAR_USDC_ISSUER", "");
  vi.stubEnv("STELLAR_ALLOW_CUSTOM_USDC_ISSUER", "");
  vi.stubEnv("NEXT_PUBLIC_STELLAR_ALLOW_CUSTOM_USDC_ISSUER", "");
  vi.resetModules();
}

const MAINNET: NetworkEnv = { network: "mainnet", issuer: CANONICAL_USDC_ISSUERS.mainnet };

async function runDistribute(env: NetworkEnv) {
  stubNetworkEnv(env);
  const { POST } = await import("../src/app/api/talos/[id]/revenue/distribute/route");
  return POST(
    new NextRequest("http://localhost/api/talos/talos_1/revenue/distribute", {
      method: "POST",
      body: JSON.stringify({ requesterPublicKey: CREATOR, distributionId: "dist_1" }),
    }),
    params,
  );
}

async function runBuyback(env: NetworkEnv, headers: Record<string, string> = {}) {
  stubNetworkEnv(env);
  const { POST } = await import("../src/app/api/talos/[id]/revenue/buyback/route");
  return POST(
    new NextRequest("http://localhost/api/talos/talos_1/revenue/buyback", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ usdcAmount: 5, mitosAmount: 100 }),
    }),
    params,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.horizonUrls.length = 0;
  mocks.submitted.length = 0;
  vi.stubEnv("STELLAR_OPERATOR_SECRET_KEY", Keypair.random().secret());

  mocks.findTalos.mockResolvedValue({
    id: "talos_1",
    creatorPublicKey: CREATOR,
    investorShare: 25,
    stellarAssetCode: `MITOS:${MITOS_ISSUER}`,
    totalSupply: 1_000_000,
  });
  mocks.findDividend.mockResolvedValue(undefined);
  mocks.findBuyback.mockResolvedValue(undefined);
  mocks.select
    .mockReturnValueOnce(selectChain([{ total: "100" }]))
    .mockReturnValueOnce(
      selectChain([{ stellarPublicKey: PATRON, pulseAmount: 100, status: "active" }]),
    );
  mocks.insert.mockImplementation(() => writeChain());
  mocks.update.mockImplementation(() => writeChain());
  mocks.transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) =>
    cb({ insert: () => writeChain() }),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

// ── Config resolution ───────────────────────────────────────────────────────

describe("validateStellarNetworkConfig", () => {
  it("keeps the testnet defaults when nothing is set", () => {
    const result = validateStellarNetworkConfig({});
    expect(result).toEqual({
      ok: true,
      config: {
        network: "testnet",
        networkPassphrase: Networks.TESTNET,
        horizonUrl: CANONICAL_HORIZON_URLS.testnet,
      },
    });
  });

  it("derives the mainnet passphrase and Horizon from STELLAR_NETWORK=mainnet", () => {
    const result = validateStellarNetworkConfig({ STELLAR_NETWORK: "mainnet" });
    expect(result.ok && result.config).toEqual({
      network: "mainnet",
      networkPassphrase: Networks.PUBLIC,
      horizonUrl: CANONICAL_HORIZON_URLS.mainnet,
    });
  });

  it("accepts a custom https Horizon provider and strips the trailing slash", () => {
    const result = validateStellarNetworkConfig({
      STELLAR_NETWORK: "mainnet",
      STELLAR_HORIZON_URL: "https://horizon.example.org/",
    });
    expect(result.ok && result.config.horizonUrl).toBe("https://horizon.example.org");
  });

  it("keeps the docker-compose mock Horizon (plain http) working on testnet", () => {
    const result = validateStellarNetworkConfig({ STELLAR_HORIZON_URL: "http://mock-stellar:4010" });
    expect(result.ok && result.config.horizonUrl).toBe("http://mock-stellar:4010");
  });

  it("requires https on mainnet except for a loopback mock Horizon", () => {
    expect(
      validateStellarNetworkConfig({
        STELLAR_NETWORK: "mainnet",
        STELLAR_HORIZON_URL: "http://127.0.0.1:4010",
      }).ok,
    ).toBe(true);
    const remote = validateStellarNetworkConfig({
      STELLAR_NETWORK: "mainnet",
      STELLAR_HORIZON_URL: "http://horizon.example.org",
    });
    expect(!remote.ok && remote.issues.map((i) => i.code)).toEqual(["invalid_horizon_url"]);
  });

  it.each([
    ["mainnet", CANONICAL_HORIZON_URLS.testnet],
    ["mainnet", "https://HORIZON-TESTNET.stellar.org/"],
    ["testnet", CANONICAL_HORIZON_URLS.mainnet],
  ])("rejects network=%s with Horizon %s", (network, horizon) => {
    const result = validateStellarNetworkConfig({
      STELLAR_NETWORK: network,
      STELLAR_HORIZON_URL: horizon,
    });
    expect(!result.ok && result.issues.map((i) => i.code)).toEqual(["horizon_network_mismatch"]);
  });

  it("rejects a malformed or credentialed URL without echoing it", () => {
    for (const bad of ["not a url", "ftp://horizon.example.org", "https://user:s3cret@horizon.example.org"]) {
      const result = validateStellarNetworkConfig({ STELLAR_HORIZON_URL: bad });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.issues.map((i) => i.code)).toEqual(["invalid_horizon_url"]);
        expect(JSON.stringify(result.issues)).not.toContain(bad);
      }
    }
  });

  it("propagates network-level failures", () => {
    const result = validateStellarNetworkConfig({ STELLAR_NETWORK: "public" });
    expect(!result.ok && result.issues.map((i) => i.code)).toEqual(["invalid_network"]);
  });
});

// ── Revenue distribution ────────────────────────────────────────────────────

describe("POST /api/talos/:id/revenue/distribute network binding", () => {
  it("never produces a testnet transaction under a mainnet configuration", async () => {
    const res = await runDistribute(MAINNET);
    expect(res.status).toBe(200);

    expect(mocks.horizonUrls).toEqual([CANONICAL_HORIZON_URLS.mainnet]);
    expect(mocks.submitted).toHaveLength(1);
    for (const tx of mocks.submitted) {
      expect(tx.networkPassphrase).toBe(Networks.PUBLIC);
      expect(tx.networkPassphrase).not.toBe(Networks.TESTNET);
    }
  });

  it("uses the configured custom Horizon endpoint", async () => {
    const res = await runDistribute({ ...MAINNET, horizon: "https://horizon.example.org" });
    expect(res.status).toBe(200);
    expect(mocks.horizonUrls).toEqual(["https://horizon.example.org"]);
    expect(mocks.submitted[0]?.networkPassphrase).toBe(Networks.PUBLIC);
  });

  it("keeps building testnet transactions for the default configuration", async () => {
    const res = await runDistribute({});
    expect(res.status).toBe(200);
    expect(mocks.horizonUrls).toEqual([CANONICAL_HORIZON_URLS.testnet]);
    expect(mocks.submitted[0]?.networkPassphrase).toBe(Networks.TESTNET);
  });

  it("fails closed (503) on mainnet with the testnet Horizon, before signing or recording", async () => {
    const res = await runDistribute({ ...MAINNET, horizon: CANONICAL_HORIZON_URLS.testnet });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: "Stellar network configuration is invalid",
      code: "STELLAR_NETWORK_CONFIG_INVALID",
      issues: ["horizon_network_mismatch"],
    });
    expect(mocks.horizonUrls).toEqual([]);
    expect(mocks.submitted).toEqual([]);
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

// ── Buyback ─────────────────────────────────────────────────────────────────

describe("POST /api/talos/:id/revenue/buyback network binding", () => {
  it("never produces a testnet transaction under a mainnet configuration", async () => {
    const res = await runBuyback(MAINNET);
    expect(res.status).toBe(200);

    expect(mocks.horizonUrls).toEqual([CANONICAL_HORIZON_URLS.mainnet]);
    expect(mocks.submitted).toHaveLength(1);
    expect(mocks.submitted[0].networkPassphrase).toBe(Networks.PUBLIC);
    expect(mocks.submitted[0].networkPassphrase).not.toBe(Networks.TESTNET);
  });

  it("keeps building testnet transactions for the default configuration", async () => {
    const res = await runBuyback({});
    expect(res.status).toBe(200);
    expect(mocks.horizonUrls).toEqual([CANONICAL_HORIZON_URLS.testnet]);
    expect(mocks.submitted[0]?.networkPassphrase).toBe(Networks.TESTNET);
  });

  it("fails closed (503) before claiming the Idempotency-Key or signing", async () => {
    const res = await runBuyback(
      { ...MAINNET, horizon: CANONICAL_HORIZON_URLS.testnet },
      { "idempotency-key": "buyback-1" },
    );
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe("STELLAR_NETWORK_CONFIG_INVALID");
    expect(body.issues).toEqual(["horizon_network_mismatch"]);

    // No pending idempotency row is left behind, so a fixed deploy can retry.
    expect(mocks.findBuyback).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.horizonUrls).toEqual([]);
    expect(mocks.submitted).toEqual([]);
  });

  it("GET preview reads the operator balance from the configured Horizon only", async () => {
    stubNetworkEnv(MAINNET);
    mocks.select.mockReset().mockImplementation(() => selectChain([{ total: "0" }]));
    const { GET } = await import("../src/app/api/talos/[id]/revenue/buyback/route");
    const res = await GET(
      new NextRequest("http://localhost/api/talos/talos_1/revenue/buyback"),
      params,
    );
    expect(res.status).toBe(200);
    expect(mocks.horizonUrls).toEqual([CANONICAL_HORIZON_URLS.mainnet]);
  });

  it("GET preview skips the on-chain read when the config is invalid", async () => {
    stubNetworkEnv({ ...MAINNET, horizon: CANONICAL_HORIZON_URLS.testnet });
    mocks.select.mockReset().mockImplementation(() => selectChain([{ total: "0" }]));
    const { GET } = await import("../src/app/api/talos/[id]/revenue/buyback/route");
    const res = await GET(
      new NextRequest("http://localhost/api/talos/talos_1/revenue/buyback"),
      params,
    );
    expect(res.status).toBe(200);
    expect((await res.json()).operatorMitosBalance).toBe(0);
    expect(mocks.horizonUrls).toEqual([]);
  });
});
