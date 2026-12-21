"""Focused coverage for password-envelope encryption (v1 legacy & v2 AAD).

Covers:
- Shared cross-language test vectors (v1 and v2) mirrored in `web/tests/backup-crypto.test.ts`.
- Direct cryptographic proof that v2 authenticates the serialized header
  (`version || kdf_id || iterations || salt || nonce`) as AES-GCM associated data.
- Header tampering across every v2 field (version downgrade/change, kdf_id,
  iterations, salt, nonce) plus ciphertext and GCM tag tampering.
- Boundary and failure cases: empty plaintext, empty password, missing prefix,
  malformed base64, truncated v1/v2 payloads, unsupported versions, unsupported
  KDF id, and out-of-range KDF iteration bounds.
"""

from __future__ import annotations

import base64
import json
from pathlib import Path
import struct

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import pytest

from talos_agent.crypto import (
    DEFAULT_PBKDF2_ITERATIONS,
    ENVELOPE_VERSION,
    ENVELOPE_VERSION_LEGACY,
    ENVELOPE_VERSION_V1,
    ENVELOPE_VERSION_V2,
    KDF_PBKDF2_SHA256,
    LEGACY_HEADER_SIZE,
    LEGACY_MIN_ENCRYPTED_SIZE,
    MAX_PBKDF2_ITERATIONS,
    MIN_PBKDF2_ITERATIONS,
    PREFIX,
    V1_HEADER_SIZE,
    V2_HEADER_SIZE,
    V2_MIN_ENCRYPTED_SIZE,
    _derive_key,
    decrypt_with_password,
    encrypt_with_password,
    parse_encrypted_blob,
)

VECTORS_PATH = (
    Path(__file__).resolve().parents[3]
    / "web"
    / "tests"
    / "fixtures"
    / "backup-restore"
    / "crypto-test-vectors.json"
)


def _load_shared_vectors() -> list[dict]:
    data = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))
    assert data["schemaVersion"] == 1
    assert len(data["vectors"]) >= 8
    return data["vectors"]


def _mutate_raw_byte(blob: str, index: int, xor_mask: int = 0x01) -> str:
    raw = bytearray(base64.b64decode(blob[len(PREFIX) :]))
    raw[index] ^= xor_mask
    return PREFIX + base64.b64encode(bytes(raw)).decode("ascii")


# ── Cross-language shared test vectors ──────────────────────────────────────


@pytest.mark.parametrize("vector", _load_shared_vectors(), ids=lambda v: v["name"])
def test_shared_cross_language_vectors_decrypt_and_parse(vector: dict):
    plaintext = decrypt_with_password(vector["blob"], vector["password"])
    assert plaintext.decode("utf-8") == vector["plaintext"]

    wrong_pw_pattern = (
        "Unsupported KDF id"
        if vector["name"] == "legacy-unversioned-web-salt-0x02"
        else "auth failed"
    )
    with pytest.raises(ValueError, match=wrong_pw_pattern):
        decrypt_with_password(vector["blob"], vector["password"] + "-wrong")

    parsed = parse_encrypted_blob(vector["blob"], vector["password"])
    assert parsed.version == vector["version"]
    assert parsed.kdf_id == vector["kdfId"]
    assert parsed.iterations == vector["iterations"]
    assert parsed.salt.hex() == vector["saltHex"]
    assert parsed.nonce.hex() == vector["nonceHex"]
    header_sizes = {
        ENVELOPE_VERSION_LEGACY: LEGACY_HEADER_SIZE,
        ENVELOPE_VERSION_V1: V1_HEADER_SIZE,
        ENVELOPE_VERSION_V2: V2_HEADER_SIZE,
    }
    assert len(parsed.header) == header_sizes[parsed.version]

    # Without authentication the two colliding salts look like versioned headers.
    guesses = {
        "legacy-unversioned-web-salt-0x01": ENVELOPE_VERSION_V1,
        "legacy-unversioned-web-salt-0x02-valid-v2-prefix": ENVELOPE_VERSION_V2,
    }
    assert parse_encrypted_blob(vector["blob"]).version == guesses.get(
        vector["name"], vector["version"]
    )


def test_legacy_file_line_endings_and_authenticated_inspection():
    vector = next(
        v
        for v in _load_shared_vectors()
        if v["name"] == "legacy-unversioned-web-salt-0x01"
    )
    blob, password = vector["blob"], vector["password"]
    for ending in ("\n", "\r\n"):
        assert (
            decrypt_with_password(blob + ending, password)
            == vector["plaintext"].encode()
        )
        assert (
            parse_encrypted_blob(blob + ending, password).version
            == ENVELOPE_VERSION_LEGACY
        )
    with pytest.raises(ValueError):
        parse_encrypted_blob(blob, password + "-wrong")
    for invalid in (blob + "\n\n", blob[:10] + "\n" + blob[10:], blob + " "):
        with pytest.raises(ValueError):
            parse_encrypted_blob(invalid)


def test_legacy_unversioned_empty_plaintext_at_44_bytes_with_colliding_salt():
    """A 44-byte legacy unversioned web blob with salt[0]=0x01 decrypts cleanly."""
    salt = bytes([ENVELOPE_VERSION_V1]) + bytes(range(1, 16))
    nonce = bytes(range(16, 28))
    key = _derive_key("legacy-empty-pass", salt, DEFAULT_PBKDF2_ITERATIONS)
    ct = AESGCM(key).encrypt(nonce, b"", None)
    blob = PREFIX + base64.b64encode(salt + nonce + ct).decode("ascii")
    assert len(base64.b64decode(blob[len(PREFIX) :])) == LEGACY_MIN_ENCRYPTED_SIZE
    assert parse_encrypted_blob(blob).version == ENVELOPE_VERSION_LEGACY
    assert decrypt_with_password(blob, "legacy-empty-pass") == b""


# ── Default v2 behavior and v1 compatibility ────────────────────────────────


def test_default_encrypt_emits_v2_envelope_with_kdf_metadata():
    assert ENVELOPE_VERSION == ENVELOPE_VERSION_V2
    blob = encrypt_with_password("talos-v2-payload", "strong-passphrase")
    parsed = parse_encrypted_blob(blob)
    assert parsed.version == ENVELOPE_VERSION_V2
    assert parsed.kdf_id == KDF_PBKDF2_SHA256
    assert parsed.iterations == DEFAULT_PBKDF2_ITERATIONS
    assert len(parsed.header) == V2_HEADER_SIZE
    assert len(parsed.salt) == 16
    assert len(parsed.nonce) == 12
    assert len(parsed.tag) == 16
    assert decrypt_with_password(blob, "strong-passphrase") == b"talos-v2-payload"


def test_v2_supports_custom_iterations_and_binary_plaintext():
    payload = b"\x00\x01\x02talos\xff\xfe"
    blob = encrypt_with_password(
        payload,
        "custom-iter-pass",
        iterations=MIN_PBKDF2_ITERATIONS,
    )
    parsed = parse_encrypted_blob(blob)
    assert parsed.version == ENVELOPE_VERSION_V2
    assert parsed.iterations == MIN_PBKDF2_ITERATIONS
    assert decrypt_with_password(blob, "custom-iter-pass") == payload


def test_v2_supports_empty_plaintext_at_minimum_size():
    blob = encrypt_with_password("", "empty-pt-pass", iterations=MIN_PBKDF2_ITERATIONS)
    raw = base64.b64decode(blob[len(PREFIX) :])
    assert len(raw) == V2_MIN_ENCRYPTED_SIZE
    assert decrypt_with_password(blob, "empty-pt-pass") == b""


def test_v1_explicit_encrypt_and_decrypt_roundtrip():
    blob = encrypt_with_password(
        "legacy-v1-payload",
        "legacy-pass",
        version=ENVELOPE_VERSION_V1,
    )
    parsed = parse_encrypted_blob(blob)
    assert parsed.version == ENVELOPE_VERSION_V1
    assert parsed.iterations == DEFAULT_PBKDF2_ITERATIONS
    assert len(parsed.header) == V1_HEADER_SIZE
    assert decrypt_with_password(blob, "legacy-pass") == b"legacy-v1-payload"


def test_v1_rejects_non_default_kdf_parameters_on_encrypt():
    with pytest.raises(ValueError, match="Envelope v1 only supports"):
        encrypt_with_password(
            "x",
            "pass",
            version=ENVELOPE_VERSION_V1,
            iterations=150_000,
        )
    with pytest.raises(ValueError, match="Envelope v1 only supports"):
        encrypt_with_password(
            "x",
            "pass",
            version=ENVELOPE_VERSION_V1,
            kdf_id=2,
        )


# ── Direct cryptographic proof of AES-GCM AAD binding ───────────────────────


def test_v2_header_is_cryptographically_bound_as_aes_gcm_aad():
    """Prove AAD is genuinely bound into the GCM tag even with the exact key & nonce."""
    v2_vector = next(v for v in _load_shared_vectors() if v["name"] == "v2-aad-default")
    parsed = parse_encrypted_blob(v2_vector["blob"])
    key = _derive_key(v2_vector["password"], parsed.salt, parsed.iterations)
    aesgcm = AESGCM(key)
    ct_with_tag = parsed.ciphertext + parsed.tag

    # Exact header as AAD succeeds.
    assert aesgcm.decrypt(parsed.nonce, ct_with_tag, parsed.header) == b"hello-talos"

    # Omitting AAD fails GCM tag verification.
    with pytest.raises(InvalidTag):
        aesgcm.decrypt(parsed.nonce, ct_with_tag, None)

    # Flipping ANY single byte of the 34-byte header fails GCM tag verification
    # even when the exact AES key and nonce are held constant.
    for offset in range(len(parsed.header)):
        mutated_aad = bytearray(parsed.header)
        mutated_aad[offset] ^= 0x01
        with pytest.raises(InvalidTag):
            aesgcm.decrypt(parsed.nonce, ct_with_tag, bytes(mutated_aad))


# ── End-to-end header, ciphertext, and tag tampering ────────────────────────


def test_v2_rejects_tampering_across_all_envelope_sections():
    v2_vector = next(v for v in _load_shared_vectors() if v["name"] == "v2-aad-default")
    blob = v2_vector["blob"]
    password = v2_vector["password"]

    # 1. Version downgrade 0x02 -> 0x01 fails authentication (never silently decrypts).
    downgraded = _mutate_raw_byte(blob, 0, xor_mask=0x03)
    assert base64.b64decode(downgraded[len(PREFIX) :])[0] == ENVELOPE_VERSION_V1
    with pytest.raises(ValueError, match="auth failed"):
        decrypt_with_password(downgraded, password)

    # 2. Version bump 0x02 -> 0x03 fails authentication (legacy fallback also fails GCM tag).
    unsupported_ver = _mutate_raw_byte(blob, 0, xor_mask=0x01)
    with pytest.raises(ValueError, match="auth failed"):
        decrypt_with_password(unsupported_ver, password)

    # 3. KDF id tampering (0x01 -> 0x00) fails with unsupported KDF error.
    bad_kdf = _mutate_raw_byte(blob, 1, xor_mask=0x01)
    with pytest.raises(ValueError, match="Unsupported KDF id: 0"):
        decrypt_with_password(bad_kdf, password)

    # 4. Iteration count tampering (within valid bounds: 200_000 -> 200_001) fails auth.
    tampered_iters = _mutate_raw_byte(blob, 5, xor_mask=0x01)
    assert parse_encrypted_blob(tampered_iters).iterations == 200_001
    with pytest.raises(ValueError, match="auth failed"):
        decrypt_with_password(tampered_iters, password)

    # 5. Salt tampering fails auth.
    tampered_salt = _mutate_raw_byte(blob, 6, xor_mask=0x80)
    with pytest.raises(ValueError, match="auth failed"):
        decrypt_with_password(tampered_salt, password)

    # 6. Nonce tampering fails auth.
    tampered_nonce = _mutate_raw_byte(blob, 22, xor_mask=0x40)
    with pytest.raises(ValueError, match="auth failed"):
        decrypt_with_password(tampered_nonce, password)

    # 7. Ciphertext tampering fails auth.
    tampered_ct = _mutate_raw_byte(blob, V2_HEADER_SIZE, xor_mask=0x01)
    with pytest.raises(ValueError, match="auth failed"):
        decrypt_with_password(tampered_ct, password)

    # 8. Auth tag tampering fails auth.
    raw_len = len(base64.b64decode(blob[len(PREFIX) :]))
    tampered_tag = _mutate_raw_byte(blob, raw_len - 1, xor_mask=0x01)
    with pytest.raises(ValueError, match="auth failed"):
        decrypt_with_password(tampered_tag, password)


# ── Boundary and input validation cases ─────────────────────────────────────


def test_rejects_malformed_truncated_and_invalid_inputs():
    with pytest.raises(ValueError, match="Not an encrypted blob"):
        parse_encrypted_blob("plain-text")

    with pytest.raises(ValueError, match="Not an encrypted blob"):
        decrypt_with_password("plain-text", "pass")

    with pytest.raises(ValueError, match="Password must not be empty"):
        encrypt_with_password("data", "")

    with pytest.raises(ValueError, match="Password must not be empty"):
        decrypt_with_password("ENC::AAAA", "")

    # Invalid base64 characters rejected strictly.
    with pytest.raises(ValueError, match="Invalid encrypted blob"):
        parse_encrypted_blob("ENC::not_valid_base64!!!")

    # Truncated below legacy minimum (43 bytes).
    short_blob = (
        PREFIX + base64.b64encode(b"\x00" * (LEGACY_MIN_ENCRYPTED_SIZE - 1)).decode()
    )
    with pytest.raises(ValueError, match="Invalid encrypted blob"):
        parse_encrypted_blob(short_blob)

    # Truncated v2 blob (49 bytes: valid legacy length, below v2 minimum 50 bytes)
    # fails decryption with Invalid encrypted blob once legacy fallback also fails auth.
    short_v2 = (
        PREFIX
        + base64.b64encode(
            struct.pack(
                "!BBI",
                ENVELOPE_VERSION_V2,
                KDF_PBKDF2_SHA256,
                DEFAULT_PBKDF2_ITERATIONS,
            )
            + b"\x00" * (V2_MIN_ENCRYPTED_SIZE - 7)
        ).decode()
    )
    with pytest.raises(ValueError, match="Invalid encrypted blob"):
        decrypt_with_password(short_v2, "pass")

    # Unsupported envelope versions on encrypt (including 0 legacy unversioned).
    for bad_version in (0, 3, 9):
        with pytest.raises(
            ValueError, match=f"Unsupported envelope version: {bad_version}"
        ):
            encrypt_with_password("data", "pass", version=bad_version)


def test_kdf_parameter_bounds_enforced_on_encrypt_and_decrypt():
    # Out-of-range iterations on encrypt.
    for bad_iters in (0, 1, MIN_PBKDF2_ITERATIONS - 1, MAX_PBKDF2_ITERATIONS + 1, True):
        with pytest.raises(ValueError, match="Unsupported KDF iterations"):
            encrypt_with_password("data", "pass", iterations=bad_iters)

    with pytest.raises(ValueError, match="Unsupported KDF id"):
        encrypt_with_password("data", "pass", kdf_id=99)

    # Out-of-range iterations embedded in wire blob (DoS / downgrade protection).
    for bad_iters in (
        0,
        1,
        MIN_PBKDF2_ITERATIONS - 1,
        MAX_PBKDF2_ITERATIONS + 1,
        0xFFFFFFFF,
    ):
        raw = struct.pack(
            "!BBI", ENVELOPE_VERSION_V2, KDF_PBKDF2_SHA256, bad_iters
        ) + b"\x00" * (V2_MIN_ENCRYPTED_SIZE - 6)
        blob = PREFIX + base64.b64encode(raw).decode("ascii")
        with pytest.raises(ValueError, match="Unsupported KDF iterations"):
            decrypt_with_password(blob, "pass")
