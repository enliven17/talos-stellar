import { createHash } from "crypto";
import { Keypair } from "@stellar/stellar-sdk";

/**
 * Server-side verification for SDK `talos-request-v1` request signatures.
 *
 * The SDK signs requests with `X-Talos-Signature`, `X-Talos-Timestamp` and
 * `X-Talos-Nonce` (see docs/sdk-request-signing.md). This module rebuilds the
 * canonical request exactly as the published signing vectors define it
 * (packages/sdk/tests/fixtures/request-signing-vectors.json), then enforces
 * timestamp freshness and nonce single-use.
 *
 * Enforcement is opt-in per route and defaults to off: list route path
 * prefixes in `TALOS_REQUEST_SIGNATURE_ROUTES` (comma separated, a trailing
 * `/*` matches the whole subtree) or pass `enabled` explicitly. With the
 * switch off, existing API-key clients keep working unchanged.
 *
 * Enforcement also requires an explicit `resolvePublicKey` that binds the
 * key ID to a key registered for the authenticated caller. There is
 * deliberately no default resolver: trusting whatever public key the client
 * sends in `X-Talos-Key-Id` would let any self-generated keypair pass.
 * Enforced requests without a resolver fail closed.
 */

export const REQUEST_SIGNATURE_VERSION = "talos-request-v1" as const;

export const DEFAULT_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

/** Distinct, privacy-safe rejection codes. They never echo request data. */
export type RequestSignatureErrorCode =
  | "signature_missing"
  | "signature_malformed"
  | "signature_unsupported_version"
  | "signature_unknown_key"
  | "signature_stale_timestamp"
  | "signature_replayed_nonce"
  | "signature_invalid"
  | "signature_unconfigured";

export type RequestSignatureResult =
  | { ok: true; enforced: boolean; keyId?: string }
  | {
      ok: false;
      enforced: true;
      code: RequestSignatureErrorCode;
      response: Response;
    };

/**
 * Replay protection storage. `claim` must return false when the
 * (keyId, nonce) pair was already claimed and has not expired. The default
 * store is process-local; deployments that enforce signatures across
 * replicas should inject a durable store.
 */
export interface NonceStore {
  claim(
    keyId: string,
    nonce: string,
    expiresAtMs: number,
    nowMs?: number,
  ): boolean;
}

export class InMemoryNonceStore implements NonceStore {
  private readonly seen = new Map<string, number>();

  claim(
    keyId: string,
    nonce: string,
    expiresAtMs: number,
    nowMs: number = Date.now(),
  ): boolean {
    const now = nowMs;
    for (const [entry, expiry] of this.seen) {
      if (expiry <= now) this.seen.delete(entry);
    }
    const id = `${keyId}\n${nonce}`;
    if (this.seen.has(id)) return false;
    this.seen.set(id, expiresAtMs);
    return true;
  }
}

const sharedNonceStore = new InMemoryNonceStore();

export interface RequestSignatureOptions {
  /**
   * Explicit per-route switch. When omitted, enforcement follows the
   * `TALOS_REQUEST_SIGNATURE_ROUTES` environment configuration.
   */
  enabled?: boolean;
  /**
   * Resolve a signature key ID to a Stellar public key registered for the
   * authenticated caller. Required whenever enforcement is on; without it
   * enforced requests fail closed with `signature_unconfigured`. Return
   * null for key IDs that are not registered for the caller, including a
   * well-formed public key the client generated itself.
   */
  resolvePublicKey?: (
    keyId: string,
  ) => string | null | Promise<string | null>;
  /** Freshness window for `X-Talos-Timestamp`. Defaults to five minutes. */
  maxClockSkewMs?: number;
  /** Replay store. Defaults to a shared process-local store. */
  nonceStore?: NonceStore;
  /** Clock override for tests. */
  now?: () => number;
  /** Environment override for tests. */
  env?: Record<string, string | undefined>;
  /**
   * Path used for the enforcement route match, when it differs from the
   * request URL path (for example after stripping an API version prefix).
   * The canonical request always uses the actual request URL.
   */
  pathname?: string;
}

/** Headers the SDK deliberately excludes from the canonical request. */
const EXCLUDED_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "set-cookie",
  "x-api-key",
  "x-talos-algorithm",
  "x-talos-key-id",
  "x-talos-nonce",
  "x-talos-signature",
  "x-talos-signature-version",
  "x-talos-timestamp",
]);

/**
 * Hop-by-hop and transport headers added by fetch runtimes and proxies after
 * the SDK signed the request. They were never part of the signed header set,
 * so the verifier drops them before rebuilding the canonical request.
 */
const TRANSPORT_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "connection",
  "content-length",
  "forwarded",
  "host",
  "keep-alive",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
  "transfer-encoding",
  "upgrade-insecure-requests",
  "user-agent",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-proto",
  "x-real-ip",
]);

function compareOrdinal(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function canonicalUrl(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password
  ) {
    return null;
  }
  url.hash = "";
  const entries = [...url.searchParams.entries()].sort(([ak, av], [bk, bv]) =>
    ak === bk ? compareOrdinal(av, bv) : compareOrdinal(ak, bk),
  );
  url.search = "";
  for (const [key, value] of entries) url.searchParams.append(key, value);
  return url.toString();
}

export interface CanonicalRequestInput {
  method: string;
  url: string;
  headers?: HeadersInit;
  body?: Uint8Array | string | null;
  timestamp: string;
  nonce: string;
}

/**
 * Rebuild the `talos-request-v1` canonical request bytes. Returns null when
 * any field cannot be canonicalized the way the SDK defines it. The header
 * set is used as given, minus the credential and signature headers the SDK
 * excludes; callers verifying live traffic should use
 * {@link verifyRequestSignature}, which also drops transport headers.
 */
export function canonicalizeRequest(
  request: CanonicalRequestInput,
): Uint8Array | null {
  const method =
    typeof request.method === "string"
      ? request.method.trim().toUpperCase()
      : "";
  if (
    !/^[A-Z]+$/.test(method) ||
    typeof request.timestamp !== "string" ||
    !request.timestamp ||
    /[\r\n]/.test(request.timestamp) ||
    typeof request.nonce !== "string" ||
    !request.nonce ||
    /[\r\n]/.test(request.nonce)
  ) {
    return null;
  }
  const url = canonicalUrl(request.url);
  if (url === null) return null;

  let requestHeaders: Headers;
  try {
    requestHeaders = new Headers(request.headers);
  } catch {
    return null;
  }
  const headers = [...requestHeaders.entries()]
    .map(
      ([key, value]) =>
        [key.toLowerCase(), value.trim().replace(/\s+/g, " ")] as const,
    )
    .filter(([key]) => !EXCLUDED_HEADERS.has(key))
    .sort(([a], [b]) => compareOrdinal(a, b))
    .map(([key, value]) => `${key}:${value}`)
    .join("\n");

  const body =
    request.body == null
      ? new Uint8Array()
      : typeof request.body === "string"
        ? new TextEncoder().encode(request.body)
        : request.body;
  const digest = createHash("sha256").update(body).digest("base64url");

  return new TextEncoder().encode(
    [
      REQUEST_SIGNATURE_VERSION,
      method,
      url,
      headers,
      digest,
      request.timestamp,
      request.nonce,
    ].join("\n"),
  );
}

/**
 * Whether signature enforcement is configured for a route path. Reads the
 * comma-separated `TALOS_REQUEST_SIGNATURE_ROUTES` list; an entry matches
 * its exact path, and an entry ending in `/*` matches that subtree. Unset
 * or empty means enforcement is off everywhere.
 */
export function isRequestSignatureEnforced(
  pathname: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const configured = env.TALOS_REQUEST_SIGNATURE_ROUTES;
  if (!configured) return false;
  return configured
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .some((entry) =>
      entry.endsWith("/*")
        ? pathname === entry.slice(0, -2) ||
          pathname.startsWith(entry.slice(0, -1))
        : pathname === entry,
    );
}

function failure(code: RequestSignatureErrorCode): RequestSignatureResult {
  return {
    ok: false,
    enforced: true,
    code,
    response: Response.json(
      { error: "Request signature verification failed", code },
      { status: 401 },
    ),
  };
}

function decodeSignature(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  // Ed25519 signatures are 64 bytes; anything else cannot verify.
  return bytes.length === 64 ? bytes : null;
}

/**
 * Verify the `talos-request-v1` signature on a request when enforcement is
 * enabled for its route. When enforcement is off this is a no-op success so
 * unsigned API-key clients keep working.
 *
 * The body is read from a clone, so the route handler can still consume the
 * original request. The nonce is claimed only after the signature verifies,
 * so a forged request cannot burn a legitimate client's nonce.
 */
export async function verifyRequestSignature(
  request: Request,
  options: RequestSignatureOptions = {},
): Promise<RequestSignatureResult> {
  const pathname = options.pathname ?? new URL(request.url).pathname;
  const enforced =
    options.enabled ??
    isRequestSignatureEnforced(pathname, options.env ?? process.env);
  if (!enforced) return { ok: true, enforced: false };
  if (!options.resolvePublicKey) return failure("signature_unconfigured");

  const signature = request.headers.get("x-talos-signature");
  const timestamp = request.headers.get("x-talos-timestamp");
  const nonce = request.headers.get("x-talos-nonce");
  const keyId = request.headers.get("x-talos-key-id");
  if (!signature || !timestamp || !nonce || !keyId) {
    return failure("signature_missing");
  }

  const version = request.headers.get("x-talos-signature-version");
  if (version !== null && version !== REQUEST_SIGNATURE_VERSION) {
    return failure("signature_unsupported_version");
  }
  const algorithm = request.headers.get("x-talos-algorithm");
  if (algorithm !== null && algorithm.toLowerCase() !== "ed25519") {
    return failure("signature_malformed");
  }

  const signatureBytes = decodeSignature(signature.trim());
  if (signatureBytes === null) return failure("signature_malformed");

  const timestampMs = Date.parse(timestamp);
  if (Number.isNaN(timestampMs)) return failure("signature_malformed");
  const maxSkew = options.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS;
  const now = options.now ? options.now() : Date.now();
  if (Math.abs(now - timestampMs) > maxSkew) {
    return failure("signature_stale_timestamp");
  }

  const publicKey = await options.resolvePublicKey(keyId);
  if (!publicKey) return failure("signature_unknown_key");

  const signedHeaders = new Headers();
  for (const [key, value] of request.headers.entries()) {
    if (!TRANSPORT_HEADERS.has(key.toLowerCase())) {
      signedHeaders.set(key, value);
    }
  }
  const body = new Uint8Array(await request.clone().arrayBuffer());
  const canonical = canonicalizeRequest({
    method: request.method,
    url: request.url,
    headers: signedHeaders,
    body,
    timestamp,
    nonce,
  });
  if (canonical === null) return failure("signature_malformed");

  let verified = false;
  try {
    verified = Keypair.fromPublicKey(publicKey).verify(
      Buffer.from(canonical),
      signatureBytes,
    );
  } catch {
    verified = false;
  }
  if (!verified) return failure("signature_invalid");

  const store = options.nonceStore ?? sharedNonceStore;
  if (!store.claim(keyId, nonce, timestampMs + maxSkew, now)) {
    return failure("signature_replayed_nonce");
  }

  return { ok: true, enforced: true, keyId };
}
