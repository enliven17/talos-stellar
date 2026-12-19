/**
 * Route-level coverage for the opt-in request signature guard wired into
 * the proxy (`src/proxy.ts`): off by default, and rejecting on routes
 * listed in TALOS_REQUEST_SIGNATURE_ROUTES.
 *
 * The enabled cases use an unsigned request and a self-generated keypair
 * with no Bearer API key, so the guard rejects before any database lookup
 * (no authenticated caller means no registered keys). The registered-key
 * acceptance path is covered with an injected lookup in
 * `src/lib/security/request-signature-guard.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import { canonicalizeRequest } from "@/lib/security/request-signature";

const { rateLimitMock } = vi.hoisted(() => ({
  rateLimitMock: vi.fn(),
}));

vi.mock("@/lib/rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rate-limit")>();
  return {
    ...actual,
    rateLimit: rateLimitMock,
  };
});

import { proxy } from "@/proxy";

const BODY = JSON.stringify({ hello: "world" });

function unsignedRequest(): NextRequest {
  return new NextRequest("http://localhost/api/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: BODY,
  });
}

function selfSignedRequest(): NextRequest {
  const keypair = Keypair.random();
  const url = "http://localhost/api/jobs";
  const timestamp = new Date().toISOString();
  const nonce = "proxy-test-nonce";
  const headers = { "Content-Type": "application/json" };
  const canonical = canonicalizeRequest({
    method: "POST",
    url,
    headers,
    body: BODY,
    timestamp,
    nonce,
  });
  if (canonical === null) throw new Error("test request must canonicalize");
  return new NextRequest(url, {
    method: "POST",
    headers: {
      ...headers,
      "X-Talos-Signature-Version": "talos-request-v1",
      "X-Talos-Key-Id": keypair.publicKey(),
      "X-Talos-Algorithm": "ed25519",
      "X-Talos-Timestamp": timestamp,
      "X-Talos-Nonce": nonce,
      "X-Talos-Signature": keypair
        .sign(Buffer.from(canonical))
        .toString("base64url"),
    },
    body: BODY,
  });
}

beforeEach(() => {
  rateLimitMock.mockReset();
  rateLimitMock.mockResolvedValue({
    ok: true,
    limit: 100,
    remaining: 99,
    resetAt: Date.now() + 60_000,
  });
  delete process.env.TALOS_REQUEST_SIGNATURE_ROUTES;
});

afterEach(() => {
  delete process.env.TALOS_REQUEST_SIGNATURE_ROUTES;
});

describe("proxy — request signature guard", () => {
  it("lets unsigned requests through while enforcement is off by default", async () => {
    const res = await proxy(unsignedRequest());
    expect(res.status).toBe(200);
  });

  it("rejects unsigned requests on an enabled route", async () => {
    process.env.TALOS_REQUEST_SIGNATURE_ROUTES = "/api/jobs/*";
    const res = await proxy(unsignedRequest());
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({
      code: "signature_missing",
    });
  });

  it("rejects a self-generated keypair with no authenticated caller", async () => {
    process.env.TALOS_REQUEST_SIGNATURE_ROUTES = "/api/jobs/*";
    const res = await proxy(selfSignedRequest());
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({
      code: "signature_unknown_key",
    });
  });

  it("still lets unsigned requests through on unlisted routes", async () => {
    process.env.TALOS_REQUEST_SIGNATURE_ROUTES = "/api/talos/me";
    const res = await proxy(unsignedRequest());
    expect(res.status).toBe(200);
  });
});
