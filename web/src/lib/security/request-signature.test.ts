import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import signingVectors from "../../../../packages/sdk/tests/fixtures/request-signing-vectors.json";
import {
  InMemoryNonceStore,
  canonicalizeRequest,
  isRequestSignatureEnforced,
  verifyRequestSignature,
} from "./request-signature";

const NOW = Date.parse("2026-01-02T03:04:05.000Z");
const keypair = Keypair.random();

function signedRequest(
  overrides: {
    url?: string;
    method?: string;
    body?: string;
    timestamp?: string;
    nonce?: string;
    keyId?: string;
    signWith?: Keypair;
    extraHeaders?: Record<string, string>;
    omitSignatureHeaders?: boolean;
  } = {},
): Request {
  const url = overrides.url ?? "https://example.test/api/jobs?b=2&a=1";
  const method = overrides.method ?? "POST";
  const body = overrides.body ?? JSON.stringify({ hello: "world" });
  const timestamp =
    overrides.timestamp ?? new Date(NOW).toISOString();
  const nonce = overrides.nonce ?? "nonce-1";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: "Bearer test-api-key",
    ...overrides.extraHeaders,
  };
  const canonical = canonicalizeRequest({
    method,
    url,
    headers,
    body,
    timestamp,
    nonce,
  });
  if (canonical === null) throw new Error("test request must canonicalize");
  const signature = (overrides.signWith ?? keypair)
    .sign(Buffer.from(canonical))
    .toString("base64url");
  return new Request(url, {
    method,
    headers: overrides.omitSignatureHeaders
      ? headers
      : {
          ...headers,
          "X-Talos-Signature-Version": "talos-request-v1",
          "X-Talos-Key-Id": overrides.keyId ?? keypair.publicKey(),
          "X-Talos-Algorithm": "ed25519",
          "X-Talos-Timestamp": timestamp,
          "X-Talos-Nonce": nonce,
          "X-Talos-Signature": signature,
        },
    body: method === "GET" ? undefined : body,
  });
}

// The only key registered for the test caller. Enforcement requires an
// explicit resolver binding the key ID to a registered key; there is no
// default that trusts the key ID the client sends.
function verify(request: Request, nonceStore = new InMemoryNonceStore()) {
  return verifyRequestSignature(request, {
    enabled: true,
    now: () => NOW,
    nonceStore,
    resolvePublicKey: (keyId) =>
      keyId === keypair.publicKey() ? keypair.publicKey() : null,
  });
}

describe("canonicalizeRequest", () => {
  it("matches the published SDK signing vectors byte for byte", () => {
    for (const vector of signingVectors.vectors) {
      const headers = Object.fromEntries(
        Object.entries(vector.request.headers).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
      const bytes = canonicalizeRequest({ ...vector.request, headers });
      expect(bytes).not.toBeNull();
      expect(new TextDecoder().decode(bytes!)).toBe(vector.canonical);
    }
  });
});

describe("isRequestSignatureEnforced", () => {
  it("defaults to off and matches exact paths and subtrees", () => {
    expect(isRequestSignatureEnforced("/api/jobs", {})).toBe(false);
    const env = { TALOS_REQUEST_SIGNATURE_ROUTES: "/api/jobs/*, /api/talos/me" };
    expect(isRequestSignatureEnforced("/api/jobs", env)).toBe(true);
    expect(isRequestSignatureEnforced("/api/jobs/123/result", env)).toBe(true);
    expect(isRequestSignatureEnforced("/api/talos/me", env)).toBe(true);
    expect(isRequestSignatureEnforced("/api/talos/other", env)).toBe(false);
    expect(isRequestSignatureEnforced("/api/jobsx", env)).toBe(false);
  });
});

describe("verifyRequestSignature", () => {
  it("lets unsigned API-key clients through while enforcement is off", async () => {
    const request = signedRequest({ omitSignatureHeaders: true });
    await expect(
      verifyRequestSignature(request, { env: {} }),
    ).resolves.toEqual({ ok: true, enforced: false });
  });

  it("accepts a valid signature and leaves the body readable", async () => {
    const request = signedRequest();
    const result = await verify(request);
    expect(result).toEqual({
      ok: true,
      enforced: true,
      keyId: keypair.publicKey(),
    });
    await expect(request.json()).resolves.toEqual({ hello: "world" });
  });

  it("ignores transport headers added after signing", async () => {
    // Signed without transport headers, then a fetch runtime and a proxy
    // add their own before the request reaches the verifier.
    const proxied = signedRequest({ nonce: "nonce-proxy" });
    proxied.headers.set("x-forwarded-for", "203.0.113.7");
    proxied.headers.set("user-agent", "node");
    proxied.headers.set("accept-encoding", "gzip");
    expect((await verify(proxied)).ok).toBe(true);
  });

  it("rejects missing signature headers when enforced", async () => {
    const result = await verify(
      signedRequest({ omitSignatureHeaders: true }),
    );
    expect(result).toMatchObject({ ok: false, code: "signature_missing" });
    if (!result.ok) expect(result.response.status).toBe(401);
  });

  it("rejects a tampered body as signature_invalid", async () => {
    const request = signedRequest();
    const tampered = new Request(request.url, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify({ hello: "attacker" }),
    });
    await expect(verify(tampered)).resolves.toMatchObject({
      ok: false,
      code: "signature_invalid",
    });
  });

  it("rejects stale timestamps with their own code", async () => {
    const request = signedRequest({
      timestamp: new Date(NOW - 10 * 60 * 1000).toISOString(),
    });
    await expect(verify(request)).resolves.toMatchObject({
      ok: false,
      code: "signature_stale_timestamp",
    });
  });

  it("rejects a reused nonce with its own code", async () => {
    const store = new InMemoryNonceStore();
    expect((await verify(signedRequest(), store)).ok).toBe(true);
    await expect(verify(signedRequest(), store)).resolves.toMatchObject({
      ok: false,
      code: "signature_replayed_nonce",
    });
  });

  it("does not burn a nonce when the signature is forged", async () => {
    const store = new InMemoryNonceStore();
    const forged = signedRequest({ signWith: Keypair.random() });
    await expect(verify(forged, store)).resolves.toMatchObject({
      ok: false,
      code: "signature_invalid",
    });
    expect((await verify(signedRequest(), store)).ok).toBe(true);
  });

  it("rejects unknown key ids and unsupported versions", async () => {
    await expect(
      verify(signedRequest({ keyId: "operations-key-2026-07" })),
    ).resolves.toMatchObject({ ok: false, code: "signature_unknown_key" });

    const request = signedRequest({ nonce: "nonce-v2" });
    request.headers.set("x-talos-signature-version", "talos-request-v2");
    await expect(verify(request)).resolves.toMatchObject({
      ok: false,
      code: "signature_unsupported_version",
    });
  });

  it("fails closed when enforcement has no explicit resolver", async () => {
    await expect(
      verifyRequestSignature(signedRequest(), {
        enabled: true,
        now: () => NOW,
        nonceStore: new InMemoryNonceStore(),
      }),
    ).resolves.toMatchObject({
      ok: false,
      code: "signature_unconfigured",
    });
  });

  it("rejects a self-generated keypair that is not registered", async () => {
    // Valid signature, but under a key the caller generated itself rather
    // than one registered for the authenticated caller.
    const attacker = Keypair.random();
    const request = signedRequest({
      keyId: attacker.publicKey(),
      signWith: attacker,
      nonce: "nonce-self-generated",
    });
    await expect(verify(request)).resolves.toMatchObject({
      ok: false,
      code: "signature_unknown_key",
    });
  });

  it("resolves named key ids through the injected resolver", async () => {
    const request = signedRequest({ keyId: "operations-key-2026-07" });
    const result = await verifyRequestSignature(request, {
      enabled: true,
      now: () => NOW,
      nonceStore: new InMemoryNonceStore(),
      resolvePublicKey: (keyId) =>
        keyId === "operations-key-2026-07" ? keypair.publicKey() : null,
    });
    expect(result.ok).toBe(true);
  });
});
