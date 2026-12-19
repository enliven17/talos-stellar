/**
 * Tests for `web/src/lib/backup-crypto.ts`.
 *
 * Cross-language parity with `packages/prime-agent/src/talos_agent/crypto.py`.
 * Shared test vectors in `tests/fixtures/backup-restore/crypto-test-vectors.json`
 * are verified by both this Vitest suite and `packages/prime-agent/tests/test_crypto.py`.
 */

import * as fs from "fs";
import * as path from "path";
import { Buffer } from "buffer";
import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync } from "crypto";
import { describe, expect, it } from "vitest";
import {
  BACKUP_ENCRYPTION_LABEL,
  BackupCryptoError,
  DEFAULT_PBKDF2_ITERATIONS,
  ENVELOPE_VERSION,
  ENVELOPE_VERSION_LEGACY,
  ENVELOPE_VERSION_V1,
  ENVELOPE_VERSION_V2,
  KDF_PBKDF2_SHA256,
  LEGACY_HEADER_LEN,
  MAX_PBKDF2_ITERATIONS,
  MIN_PBKDF2_ITERATIONS,
  V1_HEADER_LEN,
  V2_HEADER_LEN,
  decryptWithPassword,
  encryptWithPassword,
  parseEncryptedBlob,
} from "../src/lib/backup-crypto";

const STABLE_PASSWORD = "talos-test-vector-v1";
const STABLE_PLAIN = "hello-talos";

interface SharedCryptoVector {
  name: string;
  version: number;
  kdfId: number;
  iterations: number;
  password: string;
  plaintext: string;
  saltHex: string;
  nonceHex: string;
  blob: string;
}

const VECTORS_PATH = path.join(
  __dirname,
  "fixtures",
  "backup-restore",
  "crypto-test-vectors.json",
);
const SHARED_VECTORS: SharedCryptoVector[] = (
  JSON.parse(fs.readFileSync(VECTORS_PATH, "utf8")) as {
    schemaVersion: number;
    vectors: SharedCryptoVector[];
  }
).vectors;

function mutateRawByte(blob: string, index: number, xorMask = 0x01): string {
  const raw = Buffer.from(blob.slice("ENC::".length), "base64");
  raw[index] = raw[index] ^ xorMask;
  return "ENC::" + raw.toString("base64");
}

describe("backup-crypto wire format", () => {
  it("emits the ENC:: prefix and v2 header by default", () => {
    expect(ENVELOPE_VERSION).toBe(ENVELOPE_VERSION_V2);
    const blob = encryptWithPassword("anything goes here", STABLE_PASSWORD);
    expect(blob.startsWith("ENC::")).toBe(true);
    const parsed = parseEncryptedBlob(blob);
    expect(parsed.version).toBe(ENVELOPE_VERSION_V2);
    expect(parsed.kdfId).toBe(KDF_PBKDF2_SHA256);
    expect(parsed.iterations).toBe(DEFAULT_PBKDF2_ITERATIONS);
    expect(parsed.header.length).toBe(V2_HEADER_LEN);
  });

  it("exports the expected encryption label", () => {
    expect(BACKUP_ENCRYPTION_LABEL).toBe("AES-256-GCM#PBKDF2-SHA256#200000");
  });

  it("round-trips a UTF-8 string byte-for-byte", () => {
    const pt = "talos-stellar.protocol backup payload";
    const blob = encryptWithPassword(pt, STABLE_PASSWORD);
    const decrypted = decryptWithPassword(blob, STABLE_PASSWORD);
    expect(decrypted.toString("utf8")).toBe(pt);
  });

  it("round-trips binary data and empty plaintext", () => {
    const data = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0xfd]);
    const blob = encryptWithPassword(data, "binary-test-pass");
    const decrypted = decryptWithPassword(blob, "binary-test-pass");
    expect(decrypted.equals(data)).toBe(true);

    const emptyBlob = encryptWithPassword("", "empty-test-pass", {
      iterations: MIN_PBKDF2_ITERATIONS,
    });
    const rawEmpty = Buffer.from(emptyBlob.slice("ENC::".length), "base64");
    expect(rawEmpty.length).toBe(V2_HEADER_LEN + 16);
    expect(decryptWithPassword(emptyBlob, "empty-test-pass").length).toBe(0);
  });

  it("supports custom v2 iterations and legacy v1 encrypt/decrypt", () => {
    const custom = encryptWithPassword("custom-kdf", STABLE_PASSWORD, {
      iterations: MIN_PBKDF2_ITERATIONS,
    });
    const parsedCustom = parseEncryptedBlob(custom);
    expect(parsedCustom.version).toBe(ENVELOPE_VERSION_V2);
    expect(parsedCustom.iterations).toBe(MIN_PBKDF2_ITERATIONS);
    expect(decryptWithPassword(custom, STABLE_PASSWORD).toString("utf8")).toBe("custom-kdf");

    const legacyV1 = encryptWithPassword("legacy-v1", STABLE_PASSWORD, {
      version: ENVELOPE_VERSION_V1,
    });
    const parsedV1 = parseEncryptedBlob(legacyV1);
    expect(parsedV1.version).toBe(ENVELOPE_VERSION_V1);
    expect(parsedV1.header.length).toBe(V1_HEADER_LEN);
    expect(parsedV1.iterations).toBe(DEFAULT_PBKDF2_ITERATIONS);
    expect(decryptWithPassword(legacyV1, STABLE_PASSWORD).toString("utf8")).toBe("legacy-v1");
  });

  it("rejects blobs missing the ENC:: prefix", () => {
    expect(() => decryptWithPassword("not-encrypted", "any")).toThrow(BackupCryptoError);
    expect(() => parseEncryptedBlob("not-encrypted")).toThrow(BackupCryptoError);
  });

  it("rejects truncated and malformed base64 blobs", () => {
    // valid ENC:: prefix but body far too short to contain header + tag
    expect(() => decryptWithPassword("ENC::", "any")).toThrow(BackupCryptoError);
    expect(() => decryptWithPassword("ENC::AAAA", "any")).toThrow(BackupCryptoError);
    expect(() => parseEncryptedBlob("ENC::not_valid_base64!!!")).toThrow(BackupCryptoError);

    // 43-byte blob (1 byte below legacy unversioned minimum 44 bytes)
    const tooShort = Buffer.alloc(LEGACY_HEADER_LEN + 16 - 1);
    expect(() => parseEncryptedBlob("ENC::" + tooShort.toString("base64"))).toThrow(
      BackupCryptoError,
    );

    // 49-byte v2 blob (valid legacy length, but 1 byte short of v2 minimum 50 bytes)
    const shortV2 = Buffer.alloc(49);
    shortV2.writeUInt8(ENVELOPE_VERSION_V2, 0);
    shortV2.writeUInt8(KDF_PBKDF2_SHA256, 1);
    shortV2.writeUInt32BE(DEFAULT_PBKDF2_ITERATIONS, 2);
    expect(() => decryptWithPassword("ENC::" + shortV2.toString("base64"), "any")).toThrow(
      /truncated/i,
    );
  });

  it("rejects wrong password with AUTH_FAILED error code", () => {
    const blob = encryptWithPassword(STABLE_PLAIN, STABLE_PASSWORD);
    let thrown: unknown;
    try {
      decryptWithPassword(blob, "wrong-password");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(BackupCryptoError);
    expect((thrown as BackupCryptoError).code).toBe("AUTH_FAILED");
  });

  it("rejects empty password on encrypt and decrypt", () => {
    expect(() => encryptWithPassword(STABLE_PLAIN, "")).toThrow(BackupCryptoError);
    expect(() => decryptWithPassword("ENC::xxx", "")).toThrow(BackupCryptoError);
  });

  it("parseEncryptedBlob returns header metadata and non-ciphertext components", () => {
    const blob = encryptWithPassword(STABLE_PLAIN, STABLE_PASSWORD);
    const parsed = parseEncryptedBlob(blob);
    expect(parsed.version).toBe(ENVELOPE_VERSION_V2);
    expect(parsed.kdfId).toBe(KDF_PBKDF2_SHA256);
    expect(parsed.iterations).toBe(DEFAULT_PBKDF2_ITERATIONS);
    expect(parsed.header.length).toBe(V2_HEADER_LEN);
    expect(parsed.salt.length).toBe(16);
    expect(parsed.nonce.length).toBe(12);
    expect(parsed.tag.length).toBe(16);
    expect(parsed.ciphertext.length).toBe(Buffer.byteLength(STABLE_PLAIN, "utf8"));
  });

  it("nonce and salt are never reused across encryptions", () => {
    const a = encryptWithPassword("same", STABLE_PASSWORD);
    const b = encryptWithPassword("same", STABLE_PASSWORD);
    const parsedA = parseEncryptedBlob(a);
    const parsedB = parseEncryptedBlob(b);
    expect(parsedA.nonce.equals(parsedB.nonce)).toBe(false);
    expect(parsedA.salt.equals(parsedB.salt)).toBe(false);
  });

  it("cross-language parity: v2 wire length matches header(34) + ct(N) + tag(16)", () => {
    const blob = encryptWithPassword(STABLE_PLAIN, STABLE_PASSWORD);
    const parsed = parseEncryptedBlob(blob);
    expect(parsed.ciphertext.length).toBe(Buffer.byteLength(STABLE_PLAIN, "utf8"));
    const overall = Buffer.from(blob.slice("ENC::".length), "base64");
    expect(overall.length).toBe(V2_HEADER_LEN + parsed.ciphertext.length + 16);

    const sha = createHash("sha256").update(STABLE_PLAIN).digest("hex");
    expect(/^[a-f0-9]{64}$/.test(sha)).toBe(true);
  });

  it("decrypts every shared cross-language legacy-unversioned, v1, and v2 test vector", () => {
    expect(SHARED_VECTORS.length).toBeGreaterThanOrEqual(8);
    for (const vec of SHARED_VECTORS) {
      const decrypted = decryptWithPassword(vec.blob, vec.password);
      expect(decrypted.toString("utf8")).toBe(vec.plaintext);
      expect(() => decryptWithPassword(vec.blob, `${vec.password}-wrong`)).toThrow(
        BackupCryptoError,
      );

      const parsed = parseEncryptedBlob(vec.blob, vec.password);
      expect(parsed.version).toBe(vec.version);
      expect(parsed.kdfId).toBe(vec.kdfId);
      expect(parsed.iterations).toBe(vec.iterations);
      expect(parsed.salt.toString("hex")).toBe(vec.saltHex);
      expect(parsed.nonce.toString("hex")).toBe(vec.nonceHex);
      expect(parsed.header.length).toBe([LEGACY_HEADER_LEN, V1_HEADER_LEN, V2_HEADER_LEN][vec.version]);

      // Without authentication the two colliding salts look like versioned headers.
      const guesses: Record<string, number> = {
        "legacy-unversioned-web-salt-0x01": ENVELOPE_VERSION_V1,
        "legacy-unversioned-web-salt-0x02-valid-v2-prefix": ENVELOPE_VERSION_V2,
      };
      expect(parseEncryptedBlob(vec.blob).version).toBe(guesses[vec.name] ?? vec.version);
    }
  });

  it("accepts one file line ending and authenticates legacy metadata", () => {
    const { blob, password, plaintext } = SHARED_VECTORS.find(
      (v) => v.name === "legacy-unversioned-web-salt-0x01",
    )!;
    for (const ending of ["\n", "\r\n"]) {
      expect(decryptWithPassword(blob + ending, password).toString("utf8")).toBe(plaintext);
      expect(parseEncryptedBlob(blob + ending, password).version).toBe(ENVELOPE_VERSION_LEGACY);
    }
    expect(() => parseEncryptedBlob(blob, password + "-wrong")).toThrow(BackupCryptoError);
    for (const invalid of [blob + "\n\n", blob.slice(0, 10) + "\n" + blob.slice(10), blob + " "]) {
      expect(() => parseEncryptedBlob(invalid)).toThrow(BackupCryptoError);
    }
  });

  it("decrypts a 44-byte empty legacy unversioned web blob whose salt[0] is 0x01", () => {
    const salt = Buffer.from([1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    const nonce = Buffer.from([16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27]);
    const key = pbkdf2Sync("legacy-empty-pass", salt, DEFAULT_PBKDF2_ITERATIONS, 32, "sha256");
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    const enc = Buffer.concat([cipher.update(Buffer.alloc(0)), cipher.final()]);
    const tag = cipher.getAuthTag();
    const blob = "ENC::" + Buffer.concat([salt, nonce, enc, tag]).toString("base64");
    expect(parseEncryptedBlob(blob).version).toBe(ENVELOPE_VERSION_LEGACY);
    expect(decryptWithPassword(blob, "legacy-empty-pass").length).toBe(0);
  });

  it("cryptographically binds every byte of the v2 header as AES-GCM AAD", () => {
    const v2Vec = SHARED_VECTORS.find((v) => v.name === "v2-aad-default");
    expect(v2Vec).toBeDefined();
    const parsed = parseEncryptedBlob(v2Vec!.blob);
    const key = pbkdf2Sync(v2Vec!.password, parsed.salt, parsed.iterations, 32, "sha256");

    // Exact header as AAD succeeds.
    const good = createDecipheriv("aes-256-gcm", key, parsed.nonce);
    good.setAAD(parsed.header);
    good.setAuthTag(parsed.tag);
    expect(Buffer.concat([good.update(parsed.ciphertext), good.final()]).toString("utf8")).toBe(
      v2Vec!.plaintext,
    );

    // Omitting AAD fails GCM auth even with the exact key and nonce.
    const noAad = createDecipheriv("aes-256-gcm", key, parsed.nonce);
    noAad.setAuthTag(parsed.tag);
    expect(() => Buffer.concat([noAad.update(parsed.ciphertext), noAad.final()])).toThrow();

    // Flipping any byte in the 34-byte header fails GCM auth with the same key and nonce.
    for (let offset = 0; offset < parsed.header.length; offset++) {
      const mutatedHeader = Buffer.from(parsed.header);
      mutatedHeader[offset] ^= 0x01;
      const d = createDecipheriv("aes-256-gcm", key, parsed.nonce);
      d.setAAD(mutatedHeader);
      d.setAuthTag(parsed.tag);
      expect(() => Buffer.concat([d.update(parsed.ciphertext), d.final()])).toThrow();
    }
  });

  it("rejects tampering in version, kdfId, iterations, salt, nonce, ciphertext, and tag", () => {
    const v2Vec = SHARED_VECTORS.find((v) => v.name === "v2-aad-default")!;
    const blob = v2Vec.blob;
    const pw = v2Vec.password;

    // Version downgrade 0x02 -> 0x01 fails authentication.
    const downgraded = mutateRawByte(blob, 0, 0x03);
    expect(() => decryptWithPassword(downgraded, pw)).toThrow(BackupCryptoError);

    // Version bump 0x02 -> 0x03 fails authentication (legacy fallback also fails GCM tag).
    const unsupportedVer = mutateRawByte(blob, 0, 0x01);
    expect(() => decryptWithPassword(unsupportedVer, pw)).toThrow(BackupCryptoError);

    // Unsupported KDF id 0x01 -> 0x00 fails with unsupported KDF error.
    const badKdf = mutateRawByte(blob, 1, 0x01);
    expect(() => decryptWithPassword(badKdf, pw)).toThrow(/Unsupported KDF id/);

    // Iterations tampered within valid bounds (200_000 -> 200_001) fails authentication.
    const badIters = mutateRawByte(blob, 5, 0x01);
    expect(parseEncryptedBlob(badIters).iterations).toBe(200_001);
    expect(() => decryptWithPassword(badIters, pw)).toThrow(BackupCryptoError);

    // Salt, nonce, ciphertext, and tag tampering all fail authentication.
    expect(() => decryptWithPassword(mutateRawByte(blob, 6, 0x80), pw)).toThrow(BackupCryptoError);
    expect(() => decryptWithPassword(mutateRawByte(blob, 22, 0x40), pw)).toThrow(BackupCryptoError);
    expect(() => decryptWithPassword(mutateRawByte(blob, V2_HEADER_LEN, 0x01), pw)).toThrow(
      BackupCryptoError,
    );
    const rawLen = Buffer.from(blob.slice("ENC::".length), "base64").length;
    expect(() => decryptWithPassword(mutateRawByte(blob, rawLen - 8, 0xff), pw)).toThrow(
      BackupCryptoError,
    );
  });

  it("enforces KDF and version bounds on encrypt and decrypt", () => {
    expect(() => encryptWithPassword("x", "pw", { version: 3 })).toThrow(/Unsupported envelope version/);
    expect(() =>
      encryptWithPassword("x", "pw", { version: ENVELOPE_VERSION_V1, iterations: 150_000 }),
    ).toThrow(/Envelope v1 only supports/);
    expect(() => encryptWithPassword("x", "pw", { kdfId: 2 })).toThrow(/Unsupported KDF id/);

    for (const badIters of [0, 1, MIN_PBKDF2_ITERATIONS - 1, MAX_PBKDF2_ITERATIONS + 1, 1.5]) {
      expect(() => encryptWithPassword("x", "pw", { iterations: badIters })).toThrow(
        /Unsupported KDF iterations/,
      );
    }

    // Crafted wire blobs with out-of-range iterations fail fast before running PBKDF2.
    for (const badIters of [0, 1, MIN_PBKDF2_ITERATIONS - 1, MAX_PBKDF2_ITERATIONS + 1, 0xffffffff]) {
      const raw = Buffer.alloc(V2_HEADER_LEN + 16);
      raw.writeUInt8(ENVELOPE_VERSION_V2, 0);
      raw.writeUInt8(KDF_PBKDF2_SHA256, 1);
      raw.writeUInt32BE(badIters, 2);
      const crafted = "ENC::" + raw.toString("base64");
      expect(() => decryptWithPassword(crafted, "pw")).toThrow(/Unsupported KDF iterations/);
    }
  });
});
