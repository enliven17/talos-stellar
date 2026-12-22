import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  db: { select: vi.fn(), insert: vi.fn(), transaction: vi.fn(), query: { tlsTalos: { findFirst: vi.fn() } } },
  values: vi.fn(),
  update: vi.fn(),
  enqueue: vi.fn(),
  jobsConfig: { enabled: false },
  verify: vi.fn(),
}));
vi.mock("@/db", () => ({ db: mocks.db }));
vi.mock("@/lib/jobs", () => ({ enqueue: mocks.enqueue, jobsConfig: mocks.jobsConfig }));
vi.mock("@/lib/jobs/handlers/audit-log", () => ({ AUDIT_LOG_WRITE_QUEUE: "audit_log_write" }));
vi.mock("@/db/db-retry", () => ({
  withTransactionRetry: (callback: (tx: unknown) => unknown) => mocks.db.transaction(callback),
}));
vi.mock("@stellar/stellar-sdk", () => ({
  Keypair: { fromPublicKey: () => ({ verify: mocks.verify }) },
}));

import { verifyAgentApiKey } from "@/lib/auth";
import { createVersionedOwnerProofMessage } from "@/lib/api-key-owner-message";
import { POST } from "@/app/api/talos/[id]/regenerate-key/route";

function selectChain(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(), orderBy: vi.fn().mockReturnThis(),
    then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("TRUSTED_PROXY_DEPTH", "1");
  vi.stubEnv("AUDIT_HASH_CHAIN_ENABLED", "false");
  mocks.jobsConfig.enabled = false;
  mocks.values.mockResolvedValue(undefined);
  mocks.enqueue.mockResolvedValue({ id: "job_1" });
  mocks.db.insert.mockReturnValue({ values: mocks.values });
  mocks.db.select.mockReturnValueOnce(selectChain([{ id: "talos_1", legacyApiKey: "test-key" }]))
    .mockReturnValue(selectChain([]));
  mocks.db.transaction.mockImplementation(async (callback) => callback({
    select: () => selectChain([]),
    insert: () => ({ values: mocks.values }),
    update: () => ({ set: mocks.update }),
  }));
  mocks.update.mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
  mocks.verify.mockReturnValue(true);
  mocks.db.query.tlsTalos.findFirst.mockResolvedValue({ creatorPublicKey: `G${"A".repeat(55)}` });
});
afterEach(() => vi.unstubAllEnvs());

describe.each(["direct", "queued", "chained"])("%s auth audit IP", (mode) => {
  it.each([
    ["1", "192.0.2.99, 198.51.100.9", "test-key", "198.51.100.9", 200],
    ["2", "192.0.2.99, 2001:db8::9, 10.0.0.5", "wrong-key", "2001:db8::9", 403],
    ["0", "192.0.2.99", "test-key", null, 200],
    ["2", "192.0.2.99", "test-key", null, 200],
    ["1", "invalid", "test-key", null, 200],
  ] as const)("depth %s, chain %s, key %s", async (depth, chain, key, ipAddress, statusCode) => {
    vi.stubEnv("TRUSTED_PROXY_DEPTH", depth);
    vi.stubEnv("AUDIT_HASH_CHAIN_ENABLED", mode === "chained" ? "true" : "false");
    mocks.jobsConfig.enabled = mode === "queued";
    const request = new NextRequest("http://localhost/api/talos/talos_1/wallet", {
      headers: { authorization: `Bearer ${key}`, "x-forwarded-for": chain, "x-real-ip": "203.0.113.5" },
    });
    const result = await verifyAgentApiKey(request, "talos_1");
    expect(result.ok).toBe(statusCode === 200);
    await vi.waitFor(() => {
      if (mode === "queued") {
        expect(mocks.enqueue).toHaveBeenCalledWith("audit_log_write", expect.objectContaining({ ipAddress, statusCode }));
      } else {
        expect(mocks.values).toHaveBeenCalledWith(expect.objectContaining({ ipAddress, statusCode }));
      }
    });
  });
});

describe("key regeneration audit IP", () => {
  it.each([
    ["1", "192.0.2.99, 198.51.100.9", "198.51.100.9"],
    ["0", "192.0.2.99", null],
    ["1", "invalid", null],
  ] as const)("records the trusted IP with depth %s and chain %s", async (depth, chain, ipAddress) => {
    vi.stubEnv("TRUSTED_PROXY_DEPTH", depth);
    const request = new NextRequest("http://localhost/api/talos/talos_1/regenerate-key", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": chain },
      body: JSON.stringify({
        stellarPublicKey: `G${"A".repeat(55)}`, signature: "test-signature",
        message: createVersionedOwnerProofMessage("regenerate-key", "talos_1"),
      }),
    });
    const response = await POST(request, { params: Promise.resolve({ id: "talos_1" }) });
    expect(response.status).toBe(200);
    expect(mocks.verify).toHaveBeenCalledOnce();
    expect(mocks.db.transaction).toHaveBeenCalledOnce();
    expect(mocks.values).toHaveBeenCalledWith(expect.objectContaining({
      ipAddress, path: "/api/talos/talos_1/regenerate-key", statusCode: 200,
    }));
  });
});
