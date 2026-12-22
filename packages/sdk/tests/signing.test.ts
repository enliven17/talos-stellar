import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import signingVectors from "./fixtures/request-signing-vectors.json" with { type: "json" };
import {
  REQUEST_SIGNATURE_VERSION,
  encodeSignature,
  SigningController,
  canonicalizeRequest,
  detectSignerCapability,
  WalletMessageSigner,
  signRequestWithWallet,
  verifyRequestSignature,
  type RequestNonceStore,
  type RequestSigner,
  type SignatureResult,
  type SigningPayload,
} from "../src/index.js";
import { TalosClient } from "../src/client.js";

const signature: SignatureResult = {
  algorithm: "test-ed25519",
  keyId: "test-key",
  signature: new Uint8Array([1, 2, 3]),
};

function signer(
  implementation: (payload: SigningPayload, options?: { signal?: AbortSignal }) => Promise<SignatureResult> =
    async () => signature,
): RequestSigner {
  return {
    getCapabilities: () => ({
      capabilities: ["http-request-v1"],
      algorithms: ["test-ed25519"],
    }),
    sign: implementation,
  };
}

describe("request canonicalization", () => {
  it("publishes vectors for the supported signature version", () => {
    expect(signingVectors.format).toBe("talos-request-signing-vectors");
    expect(signingVectors.version).toBe(REQUEST_SIGNATURE_VERSION);
  });

  it("encodes X-Talos-Signature as base64url, the alphabet the server verifier accepts", () => {
    // [0xfb, 0xfc, 0xfd] -> standard base64 "+/z9", base64url "-_z9".
    expect(encodeSignature(new Uint8Array([0xfb, 0xfc, 0xfd]))).toBe("-_z9");
  });

  it("encodes a full 64-byte Ed25519 signature without padding or +/ characters", () => {
    const signature = new Uint8Array(64).map((_, i) => 0xc0 + (i % 64));
    const encoded = encodeSignature(signature);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(encoded, "base64url")).toEqual(Buffer.from(signature));
  });
  for (const vector of signingVectors.vectors) {
    it(`matches the published ${vector.name} byte vector`, async () => {
      const bytes = await canonicalizeRequest(vector.request);
      expect(Array.from(bytes)).toEqual(Array.from(new TextEncoder().encode(vector.canonical)));
    });
  }

  it("rejects line breaks and credential-bearing request URLs", async () => {
    const valid = { method: "GET", url: "https://example.test/", timestamp: "now", nonce: "n" };
    await expect(canonicalizeRequest(undefined as never)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const injectedNonce = { ...valid, nonce: ["n", "forged"].join("\n") };
    const injectedTimestamp = { ...valid, timestamp: ["now", "forged"].join("\r\n") };
    const credentialUrl = { ...valid, url: "https://user:pass@example.test/" };
    await expect(canonicalizeRequest(injectedNonce)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(canonicalizeRequest(injectedTimestamp)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(canonicalizeRequest(credentialUrl)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("uses the browser Web API path without Node Buffer", async () => {
    const vector = signingVectors.vectors[1];
    vi.stubGlobal("Buffer", undefined);
    try {
      const bytes = await canonicalizeRequest(vector.request);
      expect(Array.from(bytes)).toEqual(Array.from(new TextEncoder().encode(vector.canonical)));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects non-replayable bodies", async () => {
    const stream = new ReadableStream();
    await expect(
      canonicalizeRequest({
        method: "POST",
        url: "https://example.test",
        body: stream,
        timestamp: "now",
        nonce: "n",
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("SigningController", () => {
  it("detects capabilities without leaking provider failures", async () => {
    await expect(detectSignerCapability(signer(), "http-request-v1")).resolves.toBe(true);
    await expect(detectSignerCapability(signer(), "talos-payment-v1")).resolves.toBe(false);
  });

  it("bounds concurrency and rejects queue saturation", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const controller = new SigningController(
      signer(async () => {
        await blocked;
        return signature;
      }),
      { maxConcurrent: 1, maxQueue: 1 },
    );
    const payload = { kind: "http-request-v1", bytes: new Uint8Array() } as const;
    const first = controller.sign(payload);
    const second = controller.sign(payload);
    await expect(controller.sign(payload)).rejects.toMatchObject({ code: "SATURATED" });
    release();
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
  });

  it("maps timeout and cancellation to deterministic typed errors", async () => {
    const never = signer(() => new Promise(() => undefined));
    const controller = new SigningController(never, { timeoutMs: 5 });
    await expect(
      controller.sign({ kind: "http-request-v1", bytes: new Uint8Array() }),
    ).rejects.toMatchObject({ code: "TIMEOUT", retryable: true });

    const abort = new AbortController();
    abort.abort();
    await expect(
      controller.sign(
        { kind: "http-request-v1", bytes: new Uint8Array() },
        { signal: abort.signal },
      ),
    ).rejects.toMatchObject({ code: "CANCELLED", retryable: false });
  });

  it("normalizes provider failures and validates results", async () => {
    const failed = new SigningController(signer(async () => { throw new Error("secret detail"); }));
    await expect(
      failed.sign({ kind: "http-request-v1", bytes: new Uint8Array() }),
    ).rejects.toMatchObject({ code: "SIGNING_FAILED" });

    const invalid = new SigningController(signer(async () => ({ ...signature, keyId: "" })));
    await expect(
      invalid.sign({ kind: "http-request-v1", bytes: new Uint8Array() }),
    ).rejects.toMatchObject({ code: "INVALID_RESULT" });
  });
});

describe("TalosClient signer integration", () => {
  it("signs the real fetch boundary when explicitly configured", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "1" }),
    }));
    const sign = vi.fn<RequestSigner["sign"]>(async () => signature);
    const client = new TalosClient({
      baseUrl: "https://example.test",
      apiKey: "private-api-key",
      signer: signer(sign),
    });

    await client.getTalos("1");

    expect(sign).toHaveBeenCalledOnce();
    const canonical = new TextDecoder().decode(sign.mock.calls[0][0].bytes);
    expect(canonical).not.toContain("private-api-key");
    expect(fetch).toHaveBeenCalledWith(
      "https://example.test/api/talos/1",
      expect.objectContaining({
        headers: expect.objectContaining({
          "X-Talos-Key-Id": "test-key",
          "X-Talos-Signature": "AQID",
        }),
      }),
    );
  });

  it("preserves unsigned legacy requests when no signer is configured", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "1" }),
    }));
    await new TalosClient({ baseUrl: "https://example.test" }).getTalos("1");
    const headers = vi.mocked(fetch).mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers["X-Talos-Signature"]).toBeUndefined();
  });
});

describe("signRequestWithWallet", () => {
  const request = {
    method: "POST",
    url: "https://api.example.test/v1/payments",
    body: "{}",
    timestamp: "2026-01-01T00:00:00.000Z",
    nonce: "nonce-1",
  };

  it("signs the canonical request bytes with the wallet", async () => {
    const signMessage = vi.fn(async () => ({ signature: "AQID", signerAddress: "GWALLET" }));
    const signer = new WalletMessageSigner({ keyId: "GWALLET", signMessage });
    const result = await signRequestWithWallet(signer, request);
    const expected = new TextDecoder().decode(await canonicalizeRequest(request));
    expect(signMessage).toHaveBeenCalledWith(expected, expect.anything());
    expect(result.keyId).toBe("GWALLET");
    expect(Array.from(result.signature)).toEqual([1, 2, 3]);
  });

  it("surfaces a wallet rejection as REJECTED", async () => {
    const signer = new WalletMessageSigner({
      keyId: "GWALLET",
      signMessage: async () => {
        throw Object.assign(new Error("User rejected"), { code: 4001 });
      },
    });
    await expect(signRequestWithWallet(signer, request)).rejects.toMatchObject({ code: "REJECTED" });
  });
});

describe("verifyRequestSignature", () => {
  const now = Date.parse("2026-01-02T03:04:05.000Z");

  const request = {
    method: "POST",
    url: "https://api.example.test/v1/payments?b=2&a=1",
    headers: {
      "Content-Type": "application/json",
    },
    body: '{"amount":"10"}',
    timestamp: new Date(now).toISOString(),
    nonce: "verification-nonce-1",
  };

  function createNonceStore(): RequestNonceStore & {
    claim: ReturnType<typeof vi.fn>;
  } {
    const claimed = new Set<string>();

    return {
      claim: vi.fn(async (keyId: string, nonce: string) => {
        const identity = `${keyId}:${nonce}`;

        if (claimed.has(identity)) {
          return false;
        }

        claimed.add(identity);
        return true;
      }),
    };
  }

  async function createSignedRequest(
    input = request,
  ): Promise<{
    keypair: Keypair;
    signed: SignatureResult;
  }> {
    const keypair = Keypair.random();
    const bytes = await canonicalizeRequest(input);

    const signed: SignatureResult = {
      algorithm: "ed25519",
      keyId: keypair.publicKey(),
      signature: keypair.sign(Buffer.from(bytes)),
    };

    return { keypair, signed };
  }

  it("accepts a valid Ed25519 signature over the canonical request", async () => {
    const { signed } = await createSignedRequest();
    const nonceStore = createNonceStore();

    const result = await verifyRequestSignature(request, signed, {
      now,
      nonceStore,
    });

    expect(result).toMatchObject({ valid: true });
    expect(nonceStore.claim).toHaveBeenCalledOnce();
    expect(nonceStore.claim).toHaveBeenCalledWith(
      signed.keyId,
      request.nonce,
      expect.any(Number),
    );
  });

  it("rejects a signature that does not match the request", async () => {
    const { signed } = await createSignedRequest();

    const modifiedRequest = {
      ...request,
      body: '{"amount":"999"}',
    };

    const result = await verifyRequestSignature(
      modifiedRequest,
      signed,
      {
        now,
        nonceStore: createNonceStore(),
      },
    );

    expect(result).toMatchObject({ valid: false });
  });

  it("rejects a signature from a different public key", async () => {
    const { signed } = await createSignedRequest();

    const otherKeypair = Keypair.random();

    const result = await verifyRequestSignature(
      request,
      {
        ...signed,
        keyId: otherKeypair.publicKey(),
      },
      {
        now,
        nonceStore: createNonceStore(),
      },
    );

    expect(result).toMatchObject({ valid: false });
  });

  it("rejects an unsupported signature algorithm", async () => {
    const { signed } = await createSignedRequest();

    const result = await verifyRequestSignature(
      request,
      {
        ...signed,
        algorithm: "unsupported-algorithm",
      },
      {
        now,
        nonceStore: createNonceStore(),
      },
    );

    expect(result).toMatchObject({ valid: false });
  });

  it("rejects an expired request", async () => {
    const expiredRequest = {
      ...request,
      timestamp: new Date(now - 300_001).toISOString(),
    };

    const { signed } = await createSignedRequest(expiredRequest);

    const nonceStore = createNonceStore();

    const result = await verifyRequestSignature(
      expiredRequest,
      signed,
      {
        now,
        maxAgeMs: 300_000,
        nonceStore,
      },
    );

    expect(result).toMatchObject({ valid: false });
    expect(nonceStore.claim).not.toHaveBeenCalled();
  });

  it("rejects a request timestamp too far in the future", async () => {
    const futureRequest = {
      ...request,
      timestamp: new Date(now + 60_001).toISOString(),
    };

    const { signed } = await createSignedRequest(futureRequest);

    const nonceStore = createNonceStore();

    const result = await verifyRequestSignature(
      futureRequest,
      signed,
      {
        now,
        maxFutureSkewMs: 60_000,
        nonceStore,
      },
    );

    expect(result).toMatchObject({ valid: false });
    expect(nonceStore.claim).not.toHaveBeenCalled();
  });

  it("accepts a request exactly on the configured age boundary", async () => {
    const boundaryRequest = {
      ...request,
      timestamp: new Date(now - 300_000).toISOString(),
    };

    const { signed } = await createSignedRequest(boundaryRequest);

    const result = await verifyRequestSignature(
      boundaryRequest,
      signed,
      {
        now,
        maxAgeMs: 300_000,
        nonceStore: createNonceStore(),
      },
    );

    expect(result).toMatchObject({ valid: true });
  });

  it("accepts a request exactly on the configured future-skew boundary", async () => {
    const boundaryRequest = {
      ...request,
      timestamp: new Date(now + 60_000).toISOString(),
    };

    const { signed } = await createSignedRequest(boundaryRequest);

    const result = await verifyRequestSignature(
      boundaryRequest,
      signed,
      {
        now,
        maxFutureSkewMs: 60_000,
        nonceStore: createNonceStore(),
      },
    );

    expect(result).toMatchObject({ valid: true });
  });

  it("rejects malformed timestamps", async () => {
    const malformedRequest = {
      ...request,
      timestamp: "not-a-timestamp",
    };

    const nonceStore = createNonceStore();

    const result = await verifyRequestSignature(
      malformedRequest,
      signature,
      {
        now,
        nonceStore,
      },
    );

    expect(result).toMatchObject({ valid: false });
    expect(nonceStore.claim).not.toHaveBeenCalled();
  });

  it("rejects a reused nonce", async () => {
    const { signed } = await createSignedRequest();
    const nonceStore = createNonceStore();

    const options = { now, nonceStore };

    const first = await verifyRequestSignature(request, signed, options);
    const second = await verifyRequestSignature(request, signed, options);

    expect(first).toMatchObject({ valid: true });
    expect(second).toMatchObject({ valid: false });
    expect(nonceStore.claim).toHaveBeenCalledTimes(2);
  });

  it("does not claim a nonce when signature verification fails", async () => {
    const { signed } = await createSignedRequest();

    const invalidSignature = {
      ...signed,
      signature: new Uint8Array(64),
    };

    const nonceStore = createNonceStore();

    const result = await verifyRequestSignature(
      request,
      invalidSignature,
      {
        now,
        nonceStore,
      },
    );

    expect(result).toMatchObject({ valid: false });
    expect(nonceStore.claim).not.toHaveBeenCalled();
  });

  it("allows only one concurrent verification to claim the same nonce", async () => {
    const { signed } = await createSignedRequest();
    const nonceStore = createNonceStore();

    const options = { now, nonceStore };

    const results = await Promise.all([
      verifyRequestSignature(request, signed, options),
      verifyRequestSignature(request, signed, options),
    ]);

    expect(results.filter((result) => result.valid)).toHaveLength(1);
    expect(results.filter((result) => !result.valid)).toHaveLength(1);
  });

  it("does not depend on Node Buffer when verifying", async () => {
    const { signed } = await createSignedRequest();

    vi.stubGlobal("Buffer", undefined);

    try {
      const result = await verifyRequestSignature(
        request,
        signed,
        {
          now,
          nonceStore: createNonceStore(),
        },
      );

      expect(result).toMatchObject({ valid: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
