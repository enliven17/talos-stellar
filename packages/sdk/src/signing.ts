
import { Keypair, StrKey } from "@stellar/stellar-sdk";

export const REQUEST_SIGNATURE_VERSION = "talos-request-v1" as const;

export type SigningCapability =
  | "http-request-v1"
  | "stellar-transaction-v1"
  | "talos-payment-v1";

export interface SignerCapabilities {
  capabilities: readonly SigningCapability[];
  algorithms: readonly string[];
  maxConcurrent?: number;
}

export interface SigningPayload {
  kind: SigningCapability;
  bytes: Uint8Array;
}

export interface SignOptions {
  signal?: AbortSignal;
  requestId?: string;
}

export interface SignatureResult {
  algorithm: string;
  keyId: string;
  signature: Uint8Array;
  metadata?: Readonly<Record<string, string>>;
}

export interface RequestSigner {
  getCapabilities(): SignerCapabilities | Promise<SignerCapabilities>;
  sign(payload: SigningPayload, options?: SignOptions): Promise<SignatureResult>;
}

export type SigningErrorCode =
  | "INVALID_INPUT"
  | "UNSUPPORTED"
  | "UNAVAILABLE"
  | "SATURATED"
  | "TIMEOUT"
  | "CANCELLED"
  | "REJECTED"
  | "INVALID_RESULT"
  | "SIGNING_FAILED";

export class SigningError extends Error {
  constructor(
    public readonly code: SigningErrorCode,
    message: string,
    public readonly retryable: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "SigningError";
  }
}

export interface SigningEvent {
  name:
    | "signing.started"
    | "signing.succeeded"
    | "signing.failed"
    | "signing.saturated";
  requestId?: string;
  capability: SigningCapability;
  durationMs?: number;
  errorCode?: SigningErrorCode;
  active: number;
  queued: number;
}

export interface SigningControllerOptions {
  timeoutMs?: number;
  maxConcurrent?: number;
  maxQueue?: number;
  onEvent?: (event: SigningEvent) => void;
}

export interface CanonicalRequest {
  method: string;
  url: string;
  headers?: HeadersInit;
  body?: BodyInit | null;
  timestamp: string;
  nonce: string;
}

const encoder = new TextEncoder();

function compareOrdinal(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

const SIGNATURE_HEADERS = new Set([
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

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);

  const encoded =
    typeof btoa === "function"
      ? btoa(binary)
      : Buffer.from(bytes).toString("base64");

  return encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    bytes.slice().buffer as ArrayBuffer,
  );
  return new Uint8Array(digest);
}

async function bodyBytes(body?: BodyInit | null): Promise<Uint8Array> {
  if (body == null) return new Uint8Array();
  if (typeof body === "string") return encoder.encode(body);
  if (body instanceof URLSearchParams) return encoder.encode(body.toString());
  if (body instanceof ArrayBuffer) return new Uint8Array(body);

  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }

  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }

  throw new SigningError(
    "INVALID_INPUT",
    "Streaming, FormData, and unknown request bodies cannot be signed deterministically",
    false,
  );
}

function canonicalUrl(input: string): string {
  let url: URL;

  try {
    url = new URL(input);
  } catch {
    throw new SigningError("INVALID_INPUT", "A request URL must be absolute", false);
  }

  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password
  ) {
    throw new SigningError(
      "INVALID_INPUT",
      "Request URL must use HTTP(S) without embedded credentials",
      false,
    );
  }

  url.hash = "";

  const entries = [...url.searchParams.entries()].sort(
    ([ak, av], [bk, bv]) =>
      ak === bk ? compareOrdinal(av, bv) : compareOrdinal(ak, bk),
  );

  url.search = "";

  for (const [key, value] of entries) {
    url.searchParams.append(key, value);
  }

  return url.toString();
}

/**
 * Canonical request format (v1): LF-delimited version, method, normalized URL,
 * safe sorted headers, SHA-256 body digest, timestamp, and nonce.
 */
export async function canonicalizeRequest(
  request: CanonicalRequest,
): Promise<Uint8Array> {
  if (!request || typeof request !== "object") {
    throw new SigningError("INVALID_INPUT", "A request object is required", false);
  }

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
    throw new SigningError(
      "INVALID_INPUT",
      "Invalid method, timestamp, or nonce",
      false,
    );
  }

  let requestHeaders: Headers;

  try {
    requestHeaders = new Headers(request.headers);
  } catch {
    throw new SigningError("INVALID_INPUT", "Invalid request headers", false);
  }

  const headers = [...requestHeaders.entries()]
    .map(
      ([key, value]) =>
        [key.toLowerCase(), value.trim().replace(/\s+/g, " ")] as const,
    )
    .filter(([key]) => !SIGNATURE_HEADERS.has(key))
    .sort(([a], [b]) => compareOrdinal(a, b))
    .map(([key, value]) => `${key}:${value}`)
    .join("\n");

  const digest = base64Url(await sha256(await bodyBytes(request.body)));

  return encoder.encode(
    [
      REQUEST_SIGNATURE_VERSION,
      method,
      canonicalUrl(request.url),
      headers,
      digest,
      request.timestamp,
      request.nonce,
    ].join("\n"),
  );
}

/* -------------------------------------------------------------------------- */
/* Server-side request signature verification                                */
/* -------------------------------------------------------------------------- */

/**
 * The caller supplies an implementation backed by its own storage system.
 *
 * claim must be atomic: concurrent calls for the same keyId and nonce must
 * allow at most one call to return true.
 *
 * expiresAt is a Unix timestamp in milliseconds.
 */
export interface RequestNonceStore {
  claim(
    keyId: string,
    nonce: string,
    expiresAt: number,
  ): Promise<boolean>;
}

export type RequestVerificationFailure =
  | "INVALID_INPUT"
  | "UNSUPPORTED_ALGORITHM"
  | "INVALID_SIGNATURE"
  | "EXPIRED"
  | "NOT_YET_VALID"
  | "REPLAYED_NONCE"
  | "NONCE_STORE_ERROR";

export type RequestVerificationResult =
  | { valid: true }
  | { valid: false; reason: RequestVerificationFailure };

export interface VerifyRequestSignatureOptions {
  /** Maximum permitted age of a signed request, in milliseconds. */
  maxAgeMs?: number;
  /** Maximum permitted future timestamp difference, in milliseconds. */
  maxFutureSkewMs?: number;
  /** Current Unix time in milliseconds. Defaults to Date.now(). */
  now?: number;
  /** Required caller-provided atomic nonce store. */
  nonceStore: RequestNonceStore;
}

function verificationFailure(
  reason: RequestVerificationFailure,
): RequestVerificationResult {
  return { valid: false, reason };
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Verifies a talos-request-v1 Ed25519 signature on the server.
 *
 * The signature keyId must be the signer's Stellar G... public key.
 * The caller remains responsible for trusting and authorizing that key.
 *
 * Signature verification and timestamp validation happen before the nonce
 * is claimed. The nonce store must implement an atomic claim operation.
 */
export async function verifyRequestSignature(
  request: CanonicalRequest,
  signature: SignatureResult,
  options: VerifyRequestSignatureOptions,
): Promise<RequestVerificationResult> {
  if (
    !request ||
    !signature ||
    !options ||
    !options.nonceStore ||
    typeof options.nonceStore.claim !== "function"
  ) {
    return verificationFailure("INVALID_INPUT");
  }

  const maxAgeMs = options.maxAgeMs ?? 300_000;
  const maxFutureSkewMs = options.maxFutureSkewMs ?? 30_000;
  const now = options.now ?? Date.now();

  if (
    !Number.isFinite(maxAgeMs) ||
    maxAgeMs < 0 ||
    !Number.isFinite(maxFutureSkewMs) ||
    maxFutureSkewMs < 0 ||
    !Number.isFinite(now)
  ) {
    return verificationFailure("INVALID_INPUT");
  }

  if (
    signature.algorithm !== "ed25519" ||
    typeof signature.keyId !== "string" ||
    !signature.keyId ||
    !(signature.signature instanceof Uint8Array) ||
    signature.signature.length !== 64
  ) {
    return verificationFailure(
      signature?.algorithm !== "ed25519"
        ? "UNSUPPORTED_ALGORITHM"
        : "INVALID_INPUT",
    );
  }

  if (
    typeof request.timestamp !== "string" ||
    !request.timestamp ||
    !Number.isFinite(Date.parse(request.timestamp))
  ) {
    return verificationFailure("INVALID_INPUT");
  }

  const timestamp = Date.parse(request.timestamp);

  if (now - timestamp > maxAgeMs) {
    return verificationFailure("EXPIRED");
  }

  if (timestamp - now > maxFutureSkewMs) {
    return verificationFailure("NOT_YET_VALID");
  }

  let canonicalBytes: Uint8Array;

  try {
    canonicalBytes = await canonicalizeRequest(request);
  } catch {
    return verificationFailure("INVALID_INPUT");
  }

  let publicKeyBytes: Uint8Array;

  try {
    publicKeyBytes = StrKey.decodeEd25519PublicKey(signature.keyId);
  } catch {
    return verificationFailure("INVALID_INPUT");
  }

  try {
    const cryptoKey = await globalThis.crypto.subtle.importKey(
      "raw",
      toArrayBuffer(publicKeyBytes),
      { name: "Ed25519" },
      false,
      ["verify"],
    );

    const valid = await globalThis.crypto.subtle.verify(
      { name: "Ed25519" },
      cryptoKey,
      toArrayBuffer(signature.signature),
      toArrayBuffer(canonicalBytes),
    );

    if (!valid) {
      return verificationFailure("INVALID_SIGNATURE");
    }
  } catch {
    return verificationFailure("INVALID_SIGNATURE");
  }

  try {
    const claimed = await options.nonceStore.claim(
      signature.keyId,
      request.nonce,
      timestamp + maxAgeMs,
    );

    if (!claimed) {
      return verificationFailure("REPLAYED_NONCE");
    }
  } catch {
    return verificationFailure("NONCE_STORE_ERROR");
  }

  return { valid: true };
}

export async function detectSignerCapability(
  signer: RequestSigner,
  capability: SigningCapability,
): Promise<boolean> {
  try {
    const result = await signer.getCapabilities();
    return result.capabilities.includes(capability);
  } catch {
    return false;
  }
}

type QueueItem = {
  run: () => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
};

export class SigningController {
  private active = 0;
  private readonly queue: QueueItem[] = [];
  private readonly timeoutMs: number;
  private readonly maxConcurrent: number;
  private readonly maxQueue: number;

  constructor(
    private readonly signer: RequestSigner,
    private readonly options: SigningControllerOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maxConcurrent = options.maxConcurrent ?? 4;
    this.maxQueue = options.maxQueue ?? 32;

    if (
      this.timeoutMs < 1 ||
      this.maxConcurrent < 1 ||
      this.maxQueue < 0
    ) {
      throw new SigningError(
        "INVALID_INPUT",
        "Signing limits must be positive",
        false,
      );
    }
  }

  async sign(
    payload: SigningPayload,
    options: SignOptions = {},
  ): Promise<SignatureResult> {
    if (options.signal?.aborted) {
      throw cancelled(options.signal.reason);
    }

    const capabilities = await Promise.resolve(
      this.signer.getCapabilities(),
    ).catch((cause: unknown) => {
      throw new SigningError(
        "UNAVAILABLE",
        "Signer capability detection failed",
        true,
        { cause },
      );
    });

    if (!capabilities.capabilities.includes(payload.kind)) {
      throw new SigningError(
        "UNSUPPORTED",
        `Signer does not support ${payload.kind}`,
        false,
      );
    }

    if (this.active >= this.maxConcurrent) {
      if (this.queue.length >= this.maxQueue) {
        this.emit(
          "signing.saturated",
          payload.kind,
          options.requestId,
          undefined,
          "SATURATED",
        );

        throw new SigningError("SATURATED", "Signing queue is full", true);
      }

      return new Promise<SignatureResult>((resolve, reject) => {
        const item: QueueItem = {
          signal: options.signal,
          reject,
          run: () => void this.execute(payload, options).then(resolve, reject),
        };

        this.queue.push(item);

        options.signal?.addEventListener(
          "abort",
          () => {
            const index = this.queue.indexOf(item);
            if (index >= 0) this.queue.splice(index, 1);
            reject(cancelled(options.signal?.reason));
          },
          { once: true },
        );
      });
    }

    return this.execute(payload, options);
  }

  private async execute(
    payload: SigningPayload,
    options: SignOptions,
  ): Promise<SignatureResult> {
    this.active += 1;

    const started = Date.now();
    this.emit("signing.started", payload.kind, options.requestId);

    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(),
      this.timeoutMs,
    );

    const onAbort = () => timeout.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const result = await Promise.race([
        this.signer.sign(payload, {
          ...options,
          signal: timeout.signal,
        }),
        new Promise<never>((_, reject) => {
          timeout.signal.addEventListener(
            "abort",
            () =>
              reject(
                options.signal?.aborted
                  ? cancelled(options.signal.reason)
                  : new SigningError("TIMEOUT", "Signer timed out", true),
              ),
            { once: true },
          );
        }),
      ]);

      if (!result.keyId || !result.algorithm || result.signature.length === 0) {
        throw new SigningError(
          "INVALID_RESULT",
          "Signer returned an incomplete signature",
          false,
        );
      }

      this.emit(
        "signing.succeeded",
        payload.kind,
        options.requestId,
        Date.now() - started,
      );

      return result;
    } catch (cause) {
      const error =
        cause instanceof SigningError
          ? cause
          : new SigningError("SIGNING_FAILED", "Signer failed", true, {
              cause,
            });

      this.emit(
        "signing.failed",
        payload.kind,
        options.requestId,
        Date.now() - started,
        error.code,
      );

      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      this.active -= 1;
      this.drain();
    }
  }

  private drain(): void {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const item = this.queue.shift()!;
      if (!item.signal?.aborted) item.run();
    }
  }

  private emit(
    name: SigningEvent["name"],
    capability: SigningCapability,
    requestId?: string,
    durationMs?: number,
    errorCode?: SigningErrorCode,
  ): void {
    try {
      this.options.onEvent?.({
        name,
        capability,
        requestId,
        durationMs,
        errorCode,
        active: this.active,
        queued: this.queue.length,
      });
    } catch {
      // Telemetry must never alter signing correctness or release behavior.
    }
  }
}

function cancelled(cause?: unknown): SigningError {
  return new SigningError("CANCELLED", "Signing was cancelled", false, {
    cause,
  });
}

export interface StellarKeypairSignerOptions {
  keyId?: string;
  capabilities?: readonly SigningCapability[];
}

/** Local signer intended for controlled server-side use; never logs or exports its seed. */
export class StellarKeypairSigner implements RequestSigner {
  private readonly keypair: Keypair;
  private readonly keyId: string;
  private readonly supported: readonly SigningCapability[];

  constructor(secret: string, options: StellarKeypairSignerOptions = {}) {
    try {
      this.keypair = Keypair.fromSecret(secret);
    } catch (cause) {
      throw new SigningError(
        "INVALID_INPUT",
        "Invalid Stellar secret seed",
        false,
        { cause },
      );
    }

    this.keyId = options.keyId ?? this.keypair.publicKey();
    this.supported =
      options.capabilities ?? ["http-request-v1", "stellar-transaction-v1"];
  }

  getCapabilities(): SignerCapabilities {
    return {
      capabilities: this.supported,
      algorithms: ["ed25519"],
      maxConcurrent: 64,
    };
  }

  async sign(
    payload: SigningPayload,
    options: SignOptions = {},
  ): Promise<SignatureResult> {
    if (options.signal?.aborted) {
      throw cancelled(options.signal.reason);
    }

    if (!this.supported.includes(payload.kind)) {
      throw new SigningError(
        "UNSUPPORTED",
        `Signer does not support ${payload.kind}`,
        false,
      );
    }

    return {
      algorithm: "ed25519",
      keyId: this.keyId,
      signature: this.keypair.sign(Buffer.from(payload.bytes)),
    };
  }
}

export function encodeSignature(bytes: Uint8Array): string {
  return base64Url(bytes);
}

export interface WalletSignMessageResult {
  signature: string | Uint8Array;
  signerAddress?: string;
}

export type WalletSignMessageFn = (
  message: string,
  options?: { signal?: AbortSignal; address?: string },
) => Promise<WalletSignMessageResult | string | Uint8Array>;

export interface WalletMessageSignerOptions {
  signMessage: WalletSignMessageFn;
  keyId: string;
  address?: string;
  algorithm?: string;
  capabilities?: readonly SigningCapability[];
  maxConcurrent?: number;
}

function isUserRejection(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;

  const record = cause as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
  };

  if (record.name === "AbortError") return true;
  if (typeof record.code === "number" && record.code === 4001) return true;

  if (
    typeof record.code === "string" &&
    /reject|denied|cancel/i.test(record.code)
  ) {
    return true;
  }

  return (
    typeof record.message === "string" &&
    /reject|denied|user (cancel|declin)/i.test(record.message)
  );
}

function decodeWalletSignature(value: string | Uint8Array): Uint8Array {
  if (value instanceof Uint8Array) return value;

  if (typeof value !== "string" || value.length === 0) {
    throw new SigningError(
      "INVALID_RESULT",
      "Wallet returned an empty signature",
      false,
    );
  }

  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) {
    throw new SigningError(
      "INVALID_RESULT",
      "Wallet returned a malformed signature encoding",
      false,
    );
  }

  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded =
    normalized + "=".repeat((4 - (normalized.length % 4)) % 4);

  let binary: string;

  try {
    binary =
      typeof atob === "function"
        ? atob(padded)
        : Buffer.from(padded, "base64").toString("binary");
  } catch (cause) {
    throw new SigningError(
      "INVALID_RESULT",
      "Wallet returned an undecodable signature",
      false,
      { cause },
    );
  }

  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes;
}

/**
 * Browser signer backed by an injected wallet `signMessage` function (e.g. a
 * Freighter-compatible adapter). The SDK never imports a wallet package.
 */
export class WalletMessageSigner implements RequestSigner {
  private readonly signMessage: WalletSignMessageFn;
  private readonly keyId: string;
  private readonly address?: string;
  private readonly algorithm: string;
  private readonly supported: readonly SigningCapability[];
  private readonly maxConcurrent?: number;

  constructor(options: WalletMessageSignerOptions) {
    if (typeof options?.signMessage !== "function") {
      throw new SigningError(
        "INVALID_INPUT",
        "A signMessage function is required",
        false,
      );
    }

    if (!options.keyId) {
      throw new SigningError("INVALID_INPUT", "A keyId is required", false);
    }

    this.signMessage = options.signMessage;
    this.keyId = options.keyId;
    this.address = options.address;
    this.algorithm = options.algorithm ?? "ed25519";
    this.supported =
      options.capabilities ?? ["http-request-v1", "stellar-transaction-v1"];
    this.maxConcurrent = options.maxConcurrent;
  }

  getCapabilities(): SignerCapabilities {
    return {
      capabilities: this.supported,
      algorithms: [this.algorithm],
      maxConcurrent: this.maxConcurrent,
    };
  }

  async sign(
    payload: SigningPayload,
    options: SignOptions = {},
  ): Promise<SignatureResult> {
    if (options.signal?.aborted) {
      throw new SigningError("CANCELLED", "Signing was cancelled", false, {
        cause: options.signal.reason,
      });
    }

    if (!this.supported.includes(payload.kind)) {
      throw new SigningError(
        "UNSUPPORTED",
        `Signer does not support ${payload.kind}`,
        false,
      );
    }

    const message = new TextDecoder().decode(payload.bytes);

    let raw: WalletSignMessageResult | string | Uint8Array;

    try {
      raw = await this.signMessage(message, {
        signal: options.signal,
        address: this.address,
      });
    } catch (cause) {
      if (options.signal?.aborted) {
        throw new SigningError("CANCELLED", "Signing was cancelled", false, {
          cause,
        });
      }

      if (isUserRejection(cause)) {
        throw new SigningError(
          "REJECTED",
          "User rejected the signing request",
          false,
          { cause },
        );
      }

      throw new SigningError(
        "SIGNING_FAILED",
        "Wallet failed to sign the message",
        true,
        { cause },
      );
    }

    const value =
      typeof raw === "object" &&
      raw !== null &&
      !(raw instanceof Uint8Array)
        ? raw.signature
        : raw;

    const signature = decodeWalletSignature(value);

    if (signature.length === 0) {
      throw new SigningError(
        "INVALID_RESULT",
        "Wallet returned an empty signature",
        false,
      );
    }

    const metadata =
      typeof raw === "object" &&
      raw !== null &&
      !(raw instanceof Uint8Array) &&
      raw.signerAddress
        ? { signerAddress: raw.signerAddress }
        : undefined;

    return {
      algorithm: this.algorithm,
      keyId: this.keyId,
      signature,
      metadata,
    };
  }
}

/**
 * Canonicalize an HTTP request and sign it with a browser wallet signer.
 * Wallet errors surface as {@link SigningError} (e.g. `REJECTED`).
 */
export async function signRequestWithWallet(
  signer: WalletMessageSigner,
  request: CanonicalRequest,
  options?: SignOptions,
): Promise<SignatureResult> {
  const bytes = await canonicalizeRequest(request);
  return signer.sign({ kind: "http-request-v1", bytes }, options);
}
