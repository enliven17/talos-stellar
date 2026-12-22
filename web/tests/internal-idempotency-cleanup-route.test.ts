import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verifyInternalSecret: vi.fn(),
  cleanupExpiredIdempotencyKeys: vi.fn(),
  pruneExpiredNonces: vi.fn(),
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock("@/lib/admin-auth", () => ({
  verifyInternalSecret: (...args: unknown[]) => mocks.verifyInternalSecret(...args),
}));

vi.mock("@/lib/idempotency", () => ({
  cleanupExpiredIdempotencyKeys: (...args: unknown[]) =>
    mocks.cleanupExpiredIdempotencyKeys(...args),
  idempotencyConfig: { retentionMs: 30 * 24 * 60 * 60 * 1000 },
}));

vi.mock("@/lib/transfer-signature", () => ({
  pruneExpiredNonces: (...args: unknown[]) => mocks.pruneExpiredNonces(...args),
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    info: (...args: unknown[]) => mocks.loggerInfo(...args),
    warn: (...args: unknown[]) => mocks.loggerWarn(...args),
    error: (...args: unknown[]) => mocks.loggerError(...args),
  },
}));

import { POST } from "../src/app/api/internal/idempotency/cleanup/route";

function request(url = "http://localhost/api/internal/idempotency/cleanup") {
  return new NextRequest(url, { method: "POST" });
}

describe("internal idempotency cleanup route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifyInternalSecret.mockReturnValue({ ok: true });
    mocks.cleanupExpiredIdempotencyKeys.mockResolvedValue({
      ok: true,
      deleted: 1,
      examined: 1,
      skipped: 0,
      hasMore: false,
      limit: 2,
    });
    mocks.pruneExpiredNonces.mockResolvedValue(3);
  });

  it("authenticates the maintenance request and reports pruned nonce count", async () => {
    const response = await POST(request("http://localhost/api/internal/idempotency/cleanup?limit=2"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      deleted: 1,
      noncesDeleted: 3,
      limit: 2,
    });
    expect(mocks.pruneExpiredNonces).toHaveBeenCalledWith({ limit: 2 });
  });

  it("does not run cleanup when authentication fails", async () => {
    mocks.verifyInternalSecret.mockReturnValue({
      ok: false,
      response: Response.json({ error: "Invalid or missing secret" }, { status: 403 }),
    });

    const response = await POST(request());

    expect(response.status).toBe(403);
    expect(mocks.cleanupExpiredIdempotencyKeys).not.toHaveBeenCalled();
    expect(mocks.pruneExpiredNonces).not.toHaveBeenCalled();
  });

  it("rejects malformed limits without running cleanup", async () => {
    const response = await POST(request("http://localhost/api/internal/idempotency/cleanup?limit=0"));

    expect(response.status).toBe(400);
    expect(mocks.cleanupExpiredIdempotencyKeys).not.toHaveBeenCalled();
    expect(mocks.pruneExpiredNonces).not.toHaveBeenCalled();
  });

  it("returns an explicit failure when nonce pruning fails", async () => {
    mocks.pruneExpiredNonces.mockRejectedValue(new Error("database unavailable"));

    const response = await POST(request());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Consumed transfer nonce cleanup failed",
    });
    expect(mocks.loggerError).toHaveBeenCalledOnce();
  });
});
