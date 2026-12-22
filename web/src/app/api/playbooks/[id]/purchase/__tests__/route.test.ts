import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockVerifyX402Payment = vi.fn();
const mockSettleX402Payment = vi.fn();
const mockLoggerError = vi.fn();
const mockDbSelect = vi.fn();

vi.mock("@/lib/stellar-x402", () => ({
  verifyX402Payment: (...args: unknown[]) => mockVerifyX402Payment(...args),
  settleX402Payment: (...args: unknown[]) => mockSettleX402Payment(...args),
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    error: (...args: unknown[]) => mockLoggerError(...args),
  },
}));

vi.mock("@/db", () => ({
  db: {
    select: (...args: unknown[]) => mockDbSelect(...args),
  },
}));

import { POST } from "../route";

function mockSelectChain(result: unknown[]) {
  return {
    from: () => ({
      where: () => ({
        limit: () => Promise.resolve(result),
      }),
    }),
  };
}

function setupPurchaseDbMocks() {
  mockDbSelect
    .mockReturnValueOnce(mockSelectChain([{ id: "buyer-1" }])) // buyer
    .mockReturnValueOnce(
      mockSelectChain([
        {
          id: "pb-1",
          talosId: "seller-1",
          price: "10",
          currency: "USDC",
          status: "active",
        },
      ]),
    ) // playbook
    .mockReturnValueOnce(mockSelectChain([])) // replay check
    .mockReturnValueOnce(mockSelectChain([])) // duplicate purchase check
    .mockReturnValueOnce(
      mockSelectChain([
        { agentWalletAddress: "GSELLER123", walletPublicKey: "GSELLER123" },
      ]),
    ); // seller
}

function makeRequest() {
  return new NextRequest("http://localhost/api/playbooks/pb-1/purchase", {
    method: "POST",
    headers: {
      authorization: "Bearer test-api-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      buyerPublicKey: "GBUYER123",
      paymentToken: "x402-token-abc",
    }),
  });
}

describe("POST /api/playbooks/[id]/purchase error logging", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it("logs x402 verification failure via redacting logger without raw error message and keeps 402 response", async () => {
    setupPurchaseDbMocks();
    mockVerifyX402Payment.mockResolvedValueOnce({
      valid: false,
      errorCategory: "insufficient_amount",
      errorMessage: "raw secret token payload",
    });

    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "pb-1" }) });

    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: "Invalid or insufficient payment" });
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(mockLoggerError).toHaveBeenCalledTimes(1);
    expect(mockLoggerError).toHaveBeenCalledWith(
      {
        errorClass: "insufficient_amount",
        errorCategory: "insufficient_amount",
        playbookId: "pb-1",
      },
      "playbook_purchase_x402_verification_failed",
    );
    expect(JSON.stringify(mockLoggerError.mock.calls[0][0])).not.toContain(
      "raw secret token payload",
    );
  });

  it("logs settlement failure errorClass via redacting logger without raw error object and keeps 502 response", async () => {
    setupPurchaseDbMocks();
    mockVerifyX402Payment.mockResolvedValueOnce({ valid: true });
    mockSettleX402Payment.mockRejectedValueOnce(
      new RangeError("horizon secret bearer xyz"),
    );

    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "pb-1" }) });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: "On-chain payment settlement failed",
      retryable: true,
      retryAfterMs: 5000,
      hint: "The payment may not have settled yet. Wait a few seconds and retry with the same payment token.",
    });
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(mockLoggerError).toHaveBeenCalledTimes(1);
    expect(mockLoggerError).toHaveBeenCalledWith(
      {
        errorClass: "RangeError",
        playbookId: "pb-1",
      },
      "playbook_purchase_settlement_failed",
    );
    const loggedPayload = mockLoggerError.mock.calls[0][0];
    expect(loggedPayload).not.toHaveProperty("err");
    expect(JSON.stringify(loggedPayload)).not.toContain("horizon secret");
  });

  it("falls back to UnknownError when settlement throws a non-Error value", async () => {
    setupPurchaseDbMocks();
    mockVerifyX402Payment.mockResolvedValueOnce({ valid: true });
    mockSettleX402Payment.mockRejectedValueOnce("non-error-secret");

    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "pb-1" }) });

    expect(res.status).toBe(502);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(mockLoggerError).toHaveBeenCalledWith(
      {
        errorClass: "UnknownError",
        playbookId: "pb-1",
      },
      "playbook_purchase_settlement_failed",
    );
  });
});
