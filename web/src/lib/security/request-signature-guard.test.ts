import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { canonicalizeRequest } from "./request-signature";
import { enforceRequestSignature } from "./request-signature-guard";

const NOW = Date.parse("2026-01-02T03:04:05.000Z");
const registered = Keypair.random();
const ENABLED = { TALOS_REQUEST_SIGNATURE_ROUTES: "/api/jobs/*" };

let nonceCounter = 0;

function signedRequest(
  signWith: Keypair,
  overrides: { omitSignatureHeaders?: boolean } = {},
): Request {
  const url = "https://example.test/api/jobs";
  const body = JSON.stringify({ hello: "world" });
  const timestamp = new Date(NOW).toISOString();
  const nonce = `guard-nonce-${++nonceCounter}`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: "Bearer test-api-key",
  };
  const canonical = canonicalizeRequest({
    method: "POST",
    url,
    headers,
    body,
    timestamp,
    nonce,
  });
  if (canonical === null) throw new Error("test request must canonicalize");
  return new Request(url, {
    method: "POST",
    headers: overrides.omitSignatureHeaders
      ? headers
      : {
          ...headers,
          "X-Talos-Signature-Version": "talos-request-v1",
          "X-Talos-Key-Id": signWith.publicKey(),
          "X-Talos-Algorithm": "ed25519",
          "X-Talos-Timestamp": timestamp,
          "X-Talos-Nonce": nonce,
          "X-Talos-Signature": signWith
            .sign(Buffer.from(canonical))
            .toString("base64url"),
        },
    body,
  });
}

function guard(request: Request, env: Record<string, string | undefined>) {
  return enforceRequestSignature(request, {
    env,
    now: () => NOW,
    lookupCallerKeys: async () => [registered.publicKey()],
  });
}

describe("enforceRequestSignature", () => {
  it("is off by default and never looks up caller keys", async () => {
    const lookupCallerKeys = vi.fn(async () => [registered.publicKey()]);
    const response = await enforceRequestSignature(
      signedRequest(registered, { omitSignatureHeaders: true }),
      { env: {}, now: () => NOW, lookupCallerKeys },
    );
    expect(response).toBeNull();
    expect(lookupCallerKeys).not.toHaveBeenCalled();
  });

  it("rejects unsigned requests on an enabled route", async () => {
    const response = await guard(
      signedRequest(registered, { omitSignatureHeaders: true }),
      ENABLED,
    );
    expect(response?.status).toBe(401);
    await expect(response?.json()).resolves.toMatchObject({
      code: "signature_missing",
    });
  });

  it("accepts a signature from the caller's registered key", async () => {
    await expect(guard(signedRequest(registered), ENABLED)).resolves.toBeNull();
  });

  it("rejects a self-generated keypair that is not registered", async () => {
    const response = await guard(signedRequest(Keypair.random()), ENABLED);
    expect(response?.status).toBe(401);
    await expect(response?.json()).resolves.toMatchObject({
      code: "signature_unknown_key",
    });
  });

  it("leaves unlisted routes unsigned even when other routes are enabled", async () => {
    const request = new Request("https://example.test/api/talos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    await expect(guard(request, ENABLED)).resolves.toBeNull();
  });
});
