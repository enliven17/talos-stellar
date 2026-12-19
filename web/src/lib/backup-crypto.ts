/**
 * AES-256-GCM + PBKDF2-SHA256 password encryption.
 *
 * Wire-compatible with `packages/prime-agent/src/talos_agent/crypto.py` so
 * files encrypted by either side can be decrypted by the other against the
 * shared cross-language test vectors in
 * `web/tests/fixtures/backup-restore/crypto-test-vectors.json`.
 *
 * Wire formats (base64 body prefixed with "ENC::"):
 *   v2 (default):
 *     version[1=0x02] | kdfId[1=0x01] | iterations[4 uint32 BE] |
 *     salt[16] | nonce[12] | ciphertext[N] | gcmTag[16]
 *     AAD: serialized 34-byte header (version || kdfId || iterations || salt || nonce)
 *
 *   v1 (legacy prime-agent format, decrypt-compatible):
 *     version[1=0x01] | salt[16] | nonce[12] | ciphertext[N] | gcmTag[16]
 *     KDF: PBKDF2-HMAC-SHA256, 200_000 iterations, AAD: none
 *
 *   legacy unversioned (pre-v2 web format, decrypt-compatible):
 *     salt[16] | nonce[12] | ciphertext[N] | gcmTag[16]
 *     KDF: PBKDF2-HMAC-SHA256, 200_000 iterations, AAD: none
 *
 * - AES-256-GCM authenticated encryption (provides integrity + confidentiality)
 * - PBKDF2-HMAC-SHA256, 200_000 default iterations (v2 bounded to 100_000..2_000_000),
 *   32-byte derived key
 * - 16-byte random salt, 12-byte random nonce per encryption
 *
 * Bounded: rejects missing prefix, invalid base64, truncated blobs (< 44 bytes),
 * unsupported KDF parameters, header tampering (v2 AAD), and GCM auth-tag mismatch.
 */

import {
  createCipheriv,
  createDecipheriv,
  pbkdf2Sync,
  randomBytes,
} from "crypto";

const ENC_PREFIX = "ENC::";
const VERSION_LEN = 1;
const KDF_ID_LEN = 1;
const ITERATIONS_LEN = 4;
const SALT_LEN = 16;
const NONCE_LEN = 12;
const TAG_LEN = 16;
const PBKDF2_KEY_LEN = 32; // 256-bit AES key
const CIPHER_ALGO = "aes-256-gcm";
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export const ENVELOPE_VERSION_LEGACY = 0;
export const ENVELOPE_VERSION_V1 = 1;
export const ENVELOPE_VERSION_V2 = 2;
export const ENVELOPE_VERSION = ENVELOPE_VERSION_V2;

export const KDF_PBKDF2_SHA256 = 1;
export const DEFAULT_PBKDF2_ITERATIONS = 200_000;
export const MIN_PBKDF2_ITERATIONS = 100_000;
export const MAX_PBKDF2_ITERATIONS = 2_000_000;

export const LEGACY_HEADER_LEN = SALT_LEN + NONCE_LEN;
export const V1_HEADER_LEN = VERSION_LEN + SALT_LEN + NONCE_LEN;
export const V2_HEADER_LEN =
  VERSION_LEN + KDF_ID_LEN + ITERATIONS_LEN + SALT_LEN + NONCE_LEN;
const LEGACY_MIN_BLOB_LEN = LEGACY_HEADER_LEN + TAG_LEN;
const V1_MIN_BLOB_LEN = V1_HEADER_LEN + TAG_LEN;
const V2_MIN_BLOB_LEN = V2_HEADER_LEN + TAG_LEN;

export interface EncryptOptions {
  version?: number;
  iterations?: number;
  kdfId?: number;
}

export interface EncryptedBlob {
  version: number;
  kdfId: number;
  iterations: number;
  header: Buffer;
  salt: Buffer;
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

function validateKdfParams(kdfId: number, iterations: number): void {
  if (kdfId !== KDF_PBKDF2_SHA256) {
    throw new BackupCryptoError(`Unsupported KDF id: ${kdfId}`, "BAD_INPUT");
  }
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new BackupCryptoError(
      `Unsupported KDF iterations: ${iterations} (expected ${MIN_PBKDF2_ITERATIONS}..${MAX_PBKDF2_ITERATIONS})`,
      "BAD_INPUT",
    );
  }
}

function decodeRawBlob(blobText: string): Buffer {
  if (!blobText.startsWith(ENC_PREFIX)) {
    throw new BackupCryptoError("Not an encrypted blob (missing ENC:: prefix)", "BAD_PREFIX");
  }
  // Text editors may append a single line ending to the file.
  const encoded = blobText.slice(ENC_PREFIX.length).replace(/\r?\n$/, "");
  if (encoded.length === 0) {
    throw new BackupCryptoError("Invalid encrypted blob (truncated)", "TRUNCATED");
  }
  if (encoded.length % 4 !== 0 || !BASE64_RE.test(encoded)) {
    throw new BackupCryptoError("Invalid encrypted blob (malformed base64)", "BAD_INPUT");
  }
  const raw = Buffer.from(encoded, "base64");
  if (raw.toString("base64") !== encoded) {
    throw new BackupCryptoError("Invalid encrypted blob (malformed base64)", "BAD_INPUT");
  }
  if (raw.length < LEGACY_MIN_BLOB_LEN) {
    throw new BackupCryptoError("Invalid encrypted blob (truncated)", "TRUNCATED");
  }
  return raw;
}

function parseLegacyUnversionedRaw(raw: Buffer): EncryptedBlob {
  return {
    version: ENVELOPE_VERSION_LEGACY,
    kdfId: KDF_PBKDF2_SHA256,
    iterations: DEFAULT_PBKDF2_ITERATIONS,
    header: raw.subarray(0, LEGACY_HEADER_LEN),
    salt: raw.subarray(0, SALT_LEN),
    nonce: raw.subarray(SALT_LEN, LEGACY_HEADER_LEN),
    ciphertext: raw.subarray(LEGACY_HEADER_LEN, raw.length - TAG_LEN),
    tag: raw.subarray(raw.length - TAG_LEN),
  };
}

function parseV1Raw(raw: Buffer): EncryptedBlob {
  return {
    version: ENVELOPE_VERSION_V1,
    kdfId: KDF_PBKDF2_SHA256,
    iterations: DEFAULT_PBKDF2_ITERATIONS,
    header: raw.subarray(0, V1_HEADER_LEN),
    salt: raw.subarray(VERSION_LEN, VERSION_LEN + SALT_LEN),
    nonce: raw.subarray(VERSION_LEN + SALT_LEN, V1_HEADER_LEN),
    ciphertext: raw.subarray(V1_HEADER_LEN, raw.length - TAG_LEN),
    tag: raw.subarray(raw.length - TAG_LEN),
  };
}

function parseV2Raw(raw: Buffer): EncryptedBlob {
  if (raw.length < V2_MIN_BLOB_LEN) {
    throw new BackupCryptoError("Invalid encrypted blob (truncated)", "TRUNCATED");
  }
  const kdfId = raw.readUInt8(1);
  const iterations = raw.readUInt32BE(2);
  validateKdfParams(kdfId, iterations);
  const saltOffset = VERSION_LEN + KDF_ID_LEN + ITERATIONS_LEN;
  return {
    version: ENVELOPE_VERSION_V2,
    kdfId,
    iterations,
    header: raw.subarray(0, V2_HEADER_LEN),
    salt: raw.subarray(saltOffset, saltOffset + SALT_LEN),
    nonce: raw.subarray(saltOffset + SALT_LEN, V2_HEADER_LEN),
    ciphertext: raw.subarray(V2_HEADER_LEN, raw.length - TAG_LEN),
    tag: raw.subarray(raw.length - TAG_LEN),
  };
}

function decryptParsed(parsed: EncryptedBlob, password: string) {
  const key = pbkdf2Sync(password, parsed.salt, parsed.iterations, PBKDF2_KEY_LEN, "sha256");
  const decipher = createDecipheriv(CIPHER_ALGO, key, parsed.nonce);
  if (parsed.version === ENVELOPE_VERSION_V2) {
    decipher.setAAD(parsed.header);
  }
  decipher.setAuthTag(parsed.tag);
  const plaintext = Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]);
  return { parsed, plaintext };
}

/**
 * Encrypt `plaintext` with `password` and return the wire-format string.
 *
 * Defaults to v2, which records KDF parameters in the envelope and binds the
 * serialized header (`version || kdfId || iterations || salt || nonce`) as
 * AES-GCM associated data (AAD). Explicit `{ version: 1 }` remains available
 * for compatibility testing.
 */
export function encryptWithPassword(
  plaintext: string | Buffer,
  password: string,
  options: EncryptOptions = {},
): string {
  if (typeof password !== "string" || password.length === 0) {
    throw new BackupCryptoError("password must be a non-empty string", "BAD_INPUT");
  }

  const version = options.version ?? ENVELOPE_VERSION;
  const iterations = options.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
  const kdfId = options.kdfId ?? KDF_PBKDF2_SHA256;
  const input = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;

  if (version === ENVELOPE_VERSION_V1) {
    if (kdfId !== KDF_PBKDF2_SHA256 || iterations !== DEFAULT_PBKDF2_ITERATIONS) {
      throw new BackupCryptoError(
        `Envelope v1 only supports PBKDF2-HMAC-SHA256 with ${DEFAULT_PBKDF2_ITERATIONS} iterations`,
        "BAD_INPUT",
      );
    }
    const salt = randomBytes(SALT_LEN);
    const nonce = randomBytes(NONCE_LEN);
    const header = Buffer.concat([Buffer.from([ENVELOPE_VERSION_V1]), salt, nonce]);
    const key = pbkdf2Sync(password, salt, DEFAULT_PBKDF2_ITERATIONS, PBKDF2_KEY_LEN, "sha256");

    const cipher = createCipheriv(CIPHER_ALGO, key, nonce);
    const enc = Buffer.concat([cipher.update(input), cipher.final()]);
    const tag = cipher.getAuthTag();

    const blob = Buffer.concat([header, enc, tag]);
    return ENC_PREFIX + blob.toString("base64");
  }

  if (version === ENVELOPE_VERSION_V2) {
    validateKdfParams(kdfId, iterations);
    const salt = randomBytes(SALT_LEN);
    const nonce = randomBytes(NONCE_LEN);
    const prefix = Buffer.alloc(VERSION_LEN + KDF_ID_LEN + ITERATIONS_LEN);
    prefix.writeUInt8(ENVELOPE_VERSION_V2, 0);
    prefix.writeUInt8(kdfId, 1);
    prefix.writeUInt32BE(iterations, 2);
    const header = Buffer.concat([prefix, salt, nonce]);

    const key = pbkdf2Sync(password, salt, iterations, PBKDF2_KEY_LEN, "sha256");
    const cipher = createCipheriv(CIPHER_ALGO, key, nonce);
    cipher.setAAD(header);
    const enc = Buffer.concat([cipher.update(input), cipher.final()]);
    const tag = cipher.getAuthTag();

    const blob = Buffer.concat([header, enc, tag]);
    return ENC_PREFIX + blob.toString("base64");
  }

  throw new BackupCryptoError(`Unsupported envelope version: ${version}`, "BAD_INPUT");
}

/**
 * Decrypt a v2, v1, or legacy unversioned web wire-format string.
 *
 * Legacy unversioned web backups (`salt[16] | nonce[12] | ct | tag[16]`) are
 * decrypted via fallback even if the random first salt byte happens to be
 * `0x01` or `0x02`, always bounded to fixed `DEFAULT_PBKDF2_ITERATIONS`.
 *
 * Throws {@link BackupCryptoError} on prefix mismatch, short/malformed blob,
 * invalid v2 KDF parameters, tampered v2 header/AAD, or GCM auth-tag failure.
 */
export function decryptWithPassword(blobText: string, password: string): Buffer {
  return openEnvelope(blobText, password).plaintext;
}

function openEnvelope(blobText: string, password: string) {
  if (!blobText.startsWith(ENC_PREFIX)) {
    throw new BackupCryptoError("Not an encrypted blob (missing ENC:: prefix)", "BAD_PREFIX");
  }
  if (typeof password !== "string" || password.length === 0) {
    throw new BackupCryptoError("password must be a non-empty string", "BAD_INPUT");
  }

  const raw = decodeRawBlob(blobText);
  const version = raw.readUInt8(0);
  let v2ParseError: BackupCryptoError | null = null;
  let authError: unknown = null;

  if (version === ENVELOPE_VERSION_V2) {
    let parsedV2: EncryptedBlob | null = null;
    try {
      parsedV2 = parseV2Raw(raw);
    } catch (err) {
      v2ParseError =
        err instanceof BackupCryptoError
          ? err
          : new BackupCryptoError(err instanceof Error ? err.message : "Invalid encrypted blob", "BAD_INPUT");
    }
    if (parsedV2 !== null) {
      try {
        return decryptParsed(parsedV2, password);
      } catch (err) {
        authError = err;
      }
    }
  } else if (version === ENVELOPE_VERSION_V1 && raw.length >= V1_MIN_BLOB_LEN) {
    try {
      return decryptParsed(parseV1Raw(raw), password);
    } catch (err) {
      authError = err;
    }
  }

  // Fallback to pre-v2 unversioned web blobs (salt[16] | nonce[12] | ct | tag[16]).
  // Fixed DEFAULT_PBKDF2_ITERATIONS keeps fallback work bounded even on crafted v2 headers.
  try {
    return decryptParsed(parseLegacyUnversionedRaw(raw), password);
  } catch (err) {
    if (v2ParseError !== null) {
      throw v2ParseError;
    }
    const finalErr = authError ?? err;
    throw new BackupCryptoError(
      `Authentication failed: ${finalErr instanceof Error ? finalErr.message : "unknown"}`,
      "AUTH_FAILED",
    );
  }
}

/**
 * Without a password, the header is only a guess. A legacy salt can look
 * like a v1 or v2 header. Supply the password to return the metadata of
 * the format that successfully decrypts, or throw on failure.
 */
export function parseEncryptedBlob(blobText: string, password?: string): EncryptedBlob {
  if (password !== undefined) return openEnvelope(blobText, password).parsed;

  const raw = decodeRawBlob(blobText);
  const version = raw.readUInt8(0);

  if (version === ENVELOPE_VERSION_V2) {
    try {
      return parseV2Raw(raw);
    } catch {
      return parseLegacyUnversionedRaw(raw);
    }
  }

  if (version === ENVELOPE_VERSION_V1 && raw.length >= V1_MIN_BLOB_LEN) {
    return parseV1Raw(raw);
  }

  return parseLegacyUnversionedRaw(raw);
}

export const BACKUP_ENCRYPTION_LABEL = `AES-256-GCM#PBKDF2-SHA256#${DEFAULT_PBKDF2_ITERATIONS}`;

export class BackupCryptoError extends Error {
  readonly code: "BAD_PREFIX" | "TRUNCATED" | "AUTH_FAILED" | "BAD_INPUT";
  constructor(message: string, code: BackupCryptoError["code"] = "BAD_INPUT") {
    super(message);
    this.name = "BackupCryptoError";
    this.code = code;
  }
}
