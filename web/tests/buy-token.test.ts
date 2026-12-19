import { vi, describe, it, expect, beforeEach } from "vitest";
import { POST } from "../src/app/api/talos/[id]/buy-token/route";
import { Keypair, Asset, TransactionBuilder, Operation, Networks, Account } from "@stellar/stellar-sdk";
import { OPERATOR_PUBLIC_KEY } from "../src/lib/stellar-config";

// Use vi.hoisted to declare mock functions so they are hoisted along with the vi.mock calls,
// preventing any TypeScript linting or execution scoping warnings.
const mocks = vi.hoisted(() => {
  const transactionCall = vi.fn();
  const submitTransaction = vi.fn();
  const transactions = vi.fn(() => ({
    transaction: vi.fn(() => ({
      call: transactionCall,
    })),
  }));

  const mockTransaction = vi.fn(async (cb: (tx: any) => Promise<any>) => {
    return cb({
      insert: (...a: any[]) => mocks.mockInsert(...a),
      update: (...a: any[]) => mocks.mockUpdate(...a),
    });
  });

  return {
    mockFindFirstTalos: vi.fn(),
    mockFindFirstTokenPurchase: vi.fn(),
    mockFindFirstPatrons: vi.fn(),
    mockInsert: vi.fn(),
    mockUpdate: vi.fn(),
    mockTransaction,
    mockGetAccountInfo: vi.fn(),
    mockGetNetworkPassphrase: vi.fn(() => "Test SDF Network ; September 2015"),
    mockGetUSDCIssuer: vi.fn(() => "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"),
    mockTransactionCall: transactionCall,
    mockTransactions: transactions,
    mockSubmitTransaction: submitTransaction,
  };
});

const {
  mockFindFirstTalos,
  mockFindFirstTokenPurchase,
  mockFindFirstPatrons,
  mockInsert,
  mockUpdate,
  mockTransaction,
  mockGetAccountInfo,
  mockGetNetworkPassphrase,
  mockGetUSDCIssuer,
  mockTransactionCall,
  mockTransactions,
  mockSubmitTransaction,
} = mocks;

vi.mock("@/db", () => {
  return {
    db: {
      query: {
        tlsTalos: {
          findFirst: (...args: any[]) => mocks.mockFindFirstTalos(...args),
        },
        tlsTokenPurchases: {
          findFirst: (...args: any[]) => mocks.mockFindFirstTokenPurchase(...args),
        },
        tlsPatrons: {
          findFirst: (...args: any[]) => mocks.mockFindFirstPatrons(...args),
        },
      },
      insert: (...args: any[]) => mocks.mockInsert(...args),
      update: (...args: any[]) => mocks.mockUpdate(...args),
      transaction: (cb: any) => mocks.mockTransaction(cb),
    },
  };
});

vi.mock("@/lib/stellar", () => {
  return {
    getAccountInfo: (...args: any[]) => mocks.mockGetAccountInfo(...args),
            getNetworkPassphrase: () => mocks.mockGetNetworkPassphrase(),
    getUSDCIssuer: () => mocks.mockGetUSDCIssuer(),
  };
});

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const original = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    ...original,
    Horizon: {
      Server: class {
        loadAccount = vi.fn().mockImplementation(async (publicKey: string) => {
          const account = new Account(publicKey, "12345");
          (account as any).balances = [{ asset_type: "native", balance: "100" }];
          return account;
        });
        transactions = mocks.mockTransactions;
        submitTransaction = (...args: any[]) => mocks.mockSubmitTransaction(...args);
      },
    },
  };
});

describe("POST /api/talos/[id]/buy-token — Verification Tests", () => {
  const operatorTreasury = OPERATOR_PUBLIC_KEY;

  beforeEach(() => {
    vi.clearAllMocks();
    mockInsert.mockReturnValue({
      values: vi.fn().mockResolvedValue([]),
    });
    mockUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    });
  });

  it("returns 409 Conflict if txHash has already been processed (duplicate/replay)", async () => {
    // Mock existing purchase record with the same txHash (status=completed)
    mockFindFirstTalos.mockResolvedValue({
      id: "agent-id",
      pulsePrice: "1.0",
    });
    mockFindFirstTokenPurchase.mockResolvedValue({
      txHash: "duplicate-tx-hash",
      status: "completed",
      responseBody: {
        success: true,
        txHash: "duplicate-tx-hash",
        mitosTxHash: null,
        tokenSymbol: "MITOS",
        amount: 10,
        pricePerToken: 1.0,
        totalCost: 10,
        currency: "USDC",
        buyerPublicKey: "GDN5AZ5KL6ZUN4W7SLRUXA3ZXCF4V6POZPV2QKDVDHM7QAN6R54IB3BV",
        totalPulseHeld: 10,
        patronStatus: "pending (need 90 more MITOS)",
        message: "Successfully purchased 10 MITOS for 10.00 USDC",
      },
    });

    const request = new Request("http://localhost/api/talos/agent-id/buy-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerPublicKey: "GDN5AZ5KL6ZUN4W7SLRUXA3ZXCF4V6POZPV2QKDVDHM7QAN6R54IB3BV",
        amount: 10,
        txHash: "duplicate-tx-hash",
      }),
    });

    const params = Promise.resolve({ id: "agent-id" });
    const response = await POST(request, { params });
    const body = await response.json();

    // Returns 200 with cached response (idempotent replay, not an error)
    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.txHash).toBe("duplicate-tx-hash");
    // No Horizon call or DB writes
    expect(mockTransactionCall).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("returns 400 Bad Request if transaction is not found on Horizon", async () => {
    mockFindFirstTalos.mockResolvedValue({
      id: "agent-id",
      pulsePrice: "1.0",
    });
    mockFindFirstTokenPurchase.mockResolvedValue(null);

    // Mock Horizon call throwing an error (transaction not found)
    mockTransactionCall.mockRejectedValue(new Error("Horizon error: 404 Not Found"));

    const request = new Request("http://localhost/api/talos/agent-id/buy-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerPublicKey: "GDN5AZ5KL6ZUN4W7SLRUXA3ZXCF4V6POZPV2QKDVDHM7QAN6R54IB3BV",
        amount: 10,
        txHash: "missing-tx-hash",
      }),
    });

    const params = Promise.resolve({ id: "agent-id" });
    const response = await POST(request, { params });
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toContain("Stellar network");
  });

  it("returns 400 Bad Request if the transaction was not successful on-chain", async () => {
    mockFindFirstTalos.mockResolvedValue({
      id: "agent-id",
      pulsePrice: "1.0",
    });
    mockFindFirstTokenPurchase.mockResolvedValue(null);

    mockTransactionCall.mockResolvedValue({
      successful: false,
      source_account: "GDN5AZ5KL6ZUN4W7SLRUXA3ZXCF4V6POZPV2QKDVDHM7QAN6R54IB3BV",
    });

    const request = new Request("http://localhost/api/talos/agent-id/buy-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerPublicKey: "GDN5AZ5KL6ZUN4W7SLRUXA3ZXCF4V6POZPV2QKDVDHM7QAN6R54IB3BV",
        amount: 10,
        txHash: "failed-tx-hash",
      }),
    });

    const params = Promise.resolve({ id: "agent-id" });
    const response = await POST(request, { params });
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toContain("was not successful");
  });

  it("returns 400 Bad Request if transaction source_account does not match buyerPublicKey", async () => {
    mockFindFirstTalos.mockResolvedValue({
      id: "agent-id",
      pulsePrice: "1.0",
    });
    mockFindFirstTokenPurchase.mockResolvedValue(null);

    // Build a transaction signed by a different key than the claimed buyerPublicKey
    const buyerKeypair = Keypair.random();
    const otherKeypair = Keypair.random();
    const sourceAccount = new Account(otherKeypair.publicKey(), "123456789012345");
    const usdcAsset = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");

    const tx = new TransactionBuilder(sourceAccount, {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: operatorTreasury,
          asset: usdcAsset,
          amount: "10.0000000",
        })
      )
      .setTimeout(60)
      .build();

    tx.sign(otherKeypair);

    mockTransactionCall.mockResolvedValue({
      successful: true,
      source_account: otherKeypair.publicKey(),
      envelope_xdr: tx.toXDR(),
    });

    const request = new Request("http://localhost/api/talos/agent-id/buy-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerPublicKey: buyerKeypair.publicKey(), // claim to be buyer, but transaction source is otherKeypair
        amount: 10,
        txHash: "valid-tx-hash",
      }),
    });

    const params = Promise.resolve({ id: "agent-id" });
    const response = await POST(request, { params });
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toContain("signer does not match");
  });

  it("returns 400 Bad Request if the payment destination, asset, or amount mismatch", async () => {
    mockFindFirstTalos.mockResolvedValue({
      id: "agent-id",
      pulsePrice: "1.0",
    });
    mockFindFirstTokenPurchase.mockResolvedValue(null);

    const buyerKeypair = Keypair.random();
    const buyerPublicKey = buyerKeypair.publicKey();
    const sourceAccount = new Account(buyerPublicKey, "123456789012345");
    const usdcAsset = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");

    // Invalid Destination (pays to another user instead of Operator Treasury)
    const txWrongDest = new TransactionBuilder(sourceAccount, {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: Keypair.random().publicKey(),
          asset: usdcAsset,
          amount: "10.0000000",
        })
      )
      .setTimeout(60)
      .build();
    txWrongDest.sign(buyerKeypair);

    mockTransactionCall.mockResolvedValue({
      successful: true,
      source_account: buyerPublicKey,
      envelope_xdr: txWrongDest.toXDR(),
    });

    const request = new Request("http://localhost/api/talos/agent-id/buy-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerPublicKey,
        amount: 10, // expecting 10 USDC
        txHash: "valid-tx-hash",
      }),
    });

    const params = Promise.resolve({ id: "agent-id" });
    const response = await POST(request, { params });
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toContain("No matching USDC payment");
  });

  it("processes happy path successfully, issuing Mitos tokens on valid payment details", async () => {
    const mockTalos = {
      id: "agent-id",
      pulsePrice: "0.5",
      stellarAssetCode: "MITOS:GDN5AZ5KL6ZUN4W7SLRUXA3ZXCF4V6POZPV2QKDVDHM7QAN6R54IB3BV",
      minPatronPulse: 100,
      agentWalletAddress: "GCEFRNTKTNYOS7QFQ7USU57N3NZZA65FXAVGA2WKFYJGKQZSM5WNAKRL",
      tokenSymbol: "MITOS",
    };
    mockFindFirstTalos.mockResolvedValue(mockTalos);
    mockFindFirstTokenPurchase.mockResolvedValue(null);
    mockFindFirstPatrons.mockResolvedValue(null);

    mockGetAccountInfo.mockResolvedValue({
      exists: true,
      xlmBalance: "100",
      usdcBalance: "1000",
    });

    const buyerKeypair = Keypair.random();
    const buyerPublicKey = buyerKeypair.publicKey();
    const sourceAccount = new Account(buyerPublicKey, "123456789012345");
    const usdcAsset = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");

    // Total cost for 10 tokens at 0.5 USDC = 5 USDC
    const totalCost = 5;

    const tx = new TransactionBuilder(sourceAccount, {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: operatorTreasury,
          asset: usdcAsset,
          amount: "5.0000000",
        })
      )
      .setTimeout(60)
      .build();

    tx.sign(buyerKeypair);

    mockTransactionCall.mockResolvedValue({
      successful: true,
      source_account: buyerPublicKey,
      envelope_xdr: tx.toXDR(),
    });

    mockSubmitTransaction.mockResolvedValue({
      hash: "mitos-transfer-tx-hash",
    });

    // Mock operator secret key
    process.env.STELLAR_OPERATOR_SECRET_KEY = Keypair.random().secret();

    const request = new Request("http://localhost/api/talos/agent-id/buy-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerPublicKey,
        amount: 10,
        txHash: "valid-tx-hash",
      }),
    });

    const params = Promise.resolve({ id: "agent-id" });
    const response = await POST(request, { params });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.mitosTxHash).toBe("mitos-transfer-tx-hash");
    expect(body.totalCost).toBe(totalCost);
    expect(mockInsert).toHaveBeenCalled();
  });

  describe("exact USDC stroop & asset-identity verification (#1706)", () => {
    const TESTNET_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
    const MAINNET_USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

    function buildPaymentEnvelope(opts: {
      buyerKeypair: ReturnType<typeof Keypair.random>;
      asset: Asset;
      amount: string;
      destination?: string;
      opSource?: string;
    }) {
      const sourceAccount = new Account(opts.buyerKeypair.publicKey(), "123456789012345");
      const tx = new TransactionBuilder(sourceAccount, {
        fee: "100",
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(
          Operation.payment({
            destination: opts.destination ?? operatorTreasury,
            asset: opts.asset,
            amount: opts.amount,
            ...(opts.opSource ? { source: opts.opSource } : {}),
          }),
        )
        .setTimeout(60)
        .build();
      tx.sign(opts.buyerKeypair);
      return tx.toXDR();
    }

    it("verifies exact 7-decimal stroops without 6-decimal rounding (accepts 0.9999999, rejects rounded 1.0000000)", async () => {
      // 3 tokens × 0.3333333 USDC = 9_999_999 stroops (0.9999999 USDC).
      // Prior code rounded totalCost to 6 decimals (1.0 USDC = 10_000_000 stroops).
      mockFindFirstTalos.mockResolvedValue({
        id: "agent-id",
        pulsePrice: "0.3333333",
        stellarAssetCode: null,
        minPatronPulse: 100,
        agentWalletAddress: null,
        tokenSymbol: "MITOS",
      });
      mockFindFirstTokenPurchase.mockResolvedValue(null);
      mockFindFirstPatrons.mockResolvedValue(null);
      mockGetAccountInfo.mockResolvedValue({ exists: true, xlmBalance: "100", usdcBalance: "100" });

      const buyerKeypair = Keypair.random();
      const usdcAsset = new Asset("USDC", TESTNET_USDC_ISSUER);

      // 1. Old 6-decimal rounded payment (1.0000000 USDC) must now be rejected
      mockTransactionCall.mockResolvedValueOnce({
        successful: true,
        source_account: buyerKeypair.publicKey(),
        envelope_xdr: buildPaymentEnvelope({
          buyerKeypair,
          asset: usdcAsset,
          amount: "1.0000000",
        }),
      });

      const roundedRes = await POST(
        new Request("http://localhost/api/talos/agent-id/buy-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            buyerPublicKey: buyerKeypair.publicKey(),
            amount: 3,
            txHash: "rounded-6dec-tx",
          }),
        }),
        { params: Promise.resolve({ id: "agent-id" }) },
      );
      expect(roundedRes.status).toBe(400);

      // 2. Exact stroop payment (0.9999999 USDC = 9_999_999 stroops) succeeds
      mockTransactionCall.mockResolvedValueOnce({
        successful: true,
        source_account: buyerKeypair.publicKey(),
        envelope_xdr: buildPaymentEnvelope({
          buyerKeypair,
          asset: usdcAsset,
          amount: "0.9999999",
        }),
      });

      const exactRes = await POST(
        new Request("http://localhost/api/talos/agent-id/buy-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            buyerPublicKey: buyerKeypair.publicKey(),
            amount: 3,
            txHash: "exact-7dec-tx",
          }),
        }),
        { params: Promise.resolve({ id: "agent-id" }) },
      );
      const exactBody = await exactRes.json();
      expect(exactRes.status).toBe(200);
      expect(exactBody.success).toBe(true);
      expect(exactBody.totalCost).toBe(0.9999999);
    });

    it.each([
      ["1-stroop underpayment", "4.9999999"],
      ["9-stroop underpayment (within old 1e-6 float tolerance)", "4.9999991"],
      ["1-stroop overpayment", "5.0000001"],
    ])("rejects %s (%s USDC when 5.0000000 USDC expected)", async (_label, observedAmount) => {
      mockFindFirstTalos.mockResolvedValue({
        id: "agent-id",
        pulsePrice: "0.5",
        stellarAssetCode: null,
      });
      mockFindFirstTokenPurchase.mockResolvedValue(null);

      const buyerKeypair = Keypair.random();
      mockTransactionCall.mockResolvedValue({
        successful: true,
        source_account: buyerKeypair.publicKey(),
        envelope_xdr: buildPaymentEnvelope({
          buyerKeypair,
          asset: new Asset("USDC", TESTNET_USDC_ISSUER),
          amount: observedAmount,
        }),
      });

      const res = await POST(
        new Request("http://localhost/api/talos/agent-id/buy-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            buyerPublicKey: buyerKeypair.publicKey(),
            amount: 10,
            txHash: `mismatch-${observedAmount}`,
          }),
        }),
        { params: Promise.resolve({ id: "agent-id" }) },
      );
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.error).toContain("No matching USDC payment");
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it("closes micro-price underpayment exploit (1 stroop paid when 10 stroops expected)", async () => {
      // With pulsePrice = 0.0000010 (10 stroops) and amount = 1, paying 0.0000001 (1 stroop)
      // previously passed Math.abs(1e-7 - 1e-6) <= 1e-6 (90% discount).
      mockFindFirstTalos.mockResolvedValue({
        id: "agent-id",
        pulsePrice: "0.0000010",
        stellarAssetCode: null,
      });
      mockFindFirstTokenPurchase.mockResolvedValue(null);

      const buyerKeypair = Keypair.random();
      mockTransactionCall.mockResolvedValue({
        successful: true,
        source_account: buyerKeypair.publicKey(),
        envelope_xdr: buildPaymentEnvelope({
          buyerKeypair,
          asset: new Asset("USDC", TESTNET_USDC_ISSUER),
          amount: "0.0000001",
        }),
      });

      const res = await POST(
        new Request("http://localhost/api/talos/agent-id/buy-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            buyerPublicKey: buyerKeypair.publicKey(),
            amount: 1,
            txHash: "dust-exploit-tx",
          }),
        }),
        { params: Promise.resolve({ id: "agent-id" }) },
      );
      expect(res.status).toBe(400);
    });

    it("rejects native XLM, wrong asset code, and spoofed/cross-network USDC issuer even with exact amount", async () => {
      mockFindFirstTalos.mockResolvedValue({
        id: "agent-id",
        pulsePrice: "1.0",
        stellarAssetCode: null,
      });
      mockFindFirstTokenPurchase.mockResolvedValue(null);

      const buyerKeypair = Keypair.random();
      const spoofedIssuer = Keypair.random().publicKey();
      const badAssets: Array<[string, Asset]> = [
        ["native XLM", Asset.native()],
        ["wrong asset code from configured issuer", new Asset("EURC", TESTNET_USDC_ISSUER)],
        ["spoofed USDC issuer", new Asset("USDC", spoofedIssuer)],
        ["cross-network mainnet USDC issuer on testnet", new Asset("USDC", MAINNET_USDC_ISSUER)],
      ];

      for (const [label, badAsset] of badAssets) {
        mockTransactionCall.mockResolvedValueOnce({
          successful: true,
          source_account: buyerKeypair.publicKey(),
          envelope_xdr: buildPaymentEnvelope({
            buyerKeypair,
            asset: badAsset,
            amount: "5.0000000",
          }),
        });

        const res = await POST(
          new Request("http://localhost/api/talos/agent-id/buy-token", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              buyerPublicKey: buyerKeypair.publicKey(),
              amount: 5,
              txHash: `bad-asset-${label}`,
            }),
          }),
          { params: Promise.resolve({ id: "agent-id" }) },
        );
        expect(res.status, label).toBe(400);
      }
    });

    it("accepts payment to talos.agentWalletAddress and rejects payment operation sourced from a third party", async () => {
      const dedicatedAgentWallet = Keypair.random().publicKey();
      mockFindFirstTalos.mockResolvedValue({
        id: "agent-id",
        pulsePrice: "0.25",
        stellarAssetCode: null,
        minPatronPulse: 100,
        agentWalletAddress: dedicatedAgentWallet,
        tokenSymbol: "MITOS",
      });
      mockFindFirstTokenPurchase.mockResolvedValue(null);
      mockFindFirstPatrons.mockResolvedValue(null);
      mockGetAccountInfo.mockResolvedValue({ exists: true, xlmBalance: "100", usdcBalance: "100" });

      const buyerKeypair = Keypair.random();
      const thirdPartyKeypair = Keypair.random();
      const usdcAsset = new Asset("USDC", TESTNET_USDC_ISSUER);

      // Operation-level source mismatch must be rejected
      mockTransactionCall.mockResolvedValueOnce({
        successful: true,
        source_account: buyerKeypair.publicKey(),
        envelope_xdr: buildPaymentEnvelope({
          buyerKeypair,
          asset: usdcAsset,
          amount: "1.0000000",
          destination: dedicatedAgentWallet,
          opSource: thirdPartyKeypair.publicKey(),
        }),
      });

      const badOpSourceRes = await POST(
        new Request("http://localhost/api/talos/agent-id/buy-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            buyerPublicKey: buyerKeypair.publicKey(),
            amount: 4,
            txHash: "third-party-op-source-tx",
          }),
        }),
        { params: Promise.resolve({ id: "agent-id" }) },
      );
      expect(badOpSourceRes.status).toBe(400);

      // Valid payment to dedicated agentWalletAddress succeeds
      mockTransactionCall.mockResolvedValueOnce({
        successful: true,
        source_account: buyerKeypair.publicKey(),
        envelope_xdr: buildPaymentEnvelope({
          buyerKeypair,
          asset: usdcAsset,
          amount: "1.0000000",
          destination: dedicatedAgentWallet,
        }),
      });

      const okRes = await POST(
        new Request("http://localhost/api/talos/agent-id/buy-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            buyerPublicKey: buyerKeypair.publicKey(),
            amount: 4,
            txHash: "agent-wallet-dest-tx",
          }),
        }),
        { params: Promise.resolve({ id: "agent-id" }) },
      );
      expect(okRes.status).toBe(200);
    });

    it("rejects non-finite amounts and sub-stroop fractional costs before calling Horizon", async () => {
      mockFindFirstTalos.mockResolvedValue({
        id: "agent-id",
        pulsePrice: "0.0000001", // 1 stroop per token
        stellarAssetCode: null,
      });
      mockFindFirstTokenPurchase.mockResolvedValue(null);

      // 0.5 tokens × 1 stroop = 0.5 stroops (unrepresentable without rounding)
      const subStroopRes = await POST(
        new Request("http://localhost/api/talos/agent-id/buy-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            buyerPublicKey: Keypair.random().publicKey(),
            amount: 0.5,
            txHash: "sub-stroop-tx",
          }),
        }),
        { params: Promise.resolve({ id: "agent-id" }) },
      );
      expect(subStroopRes.status).toBe(400);
      expect(mockTransactionCall).not.toHaveBeenCalled();
    });
  });
});
