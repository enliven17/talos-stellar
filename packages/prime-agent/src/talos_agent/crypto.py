from __future__ import annotations

import base64
import binascii
from dataclasses import dataclass
import os
import struct

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

# Versioned password-envelope constants (mirrored in web/src/lib/backup-crypto.ts).
#
# v2 (default):
#   VERSION(1 = 0x02) | KDF_ID(1 = 0x01) | ITERATIONS(4 uint32 BE) |
#   SALT(16) | NONCE(12) | CIPHERTEXT(N) | TAG(16)
#   AAD: header = raw[:34] (VERSION || KDF_ID || ITERATIONS || SALT || NONCE)
#
# v1 (legacy prime-agent format, decrypt-compatible):
#   VERSION(1 = 0x01) | SALT(16) | NONCE(12) | CIPHERTEXT(N) | TAG(16)
#   KDF: PBKDF2-HMAC-SHA256, 200_000 iterations, AAD: None
#
# legacy unversioned (pre-v2 web format, decrypt-compatible):
#   SALT(16) | NONCE(12) | CIPHERTEXT(N) | TAG(16)
#   KDF: PBKDF2-HMAC-SHA256, 200_000 iterations, AAD: None
ENVELOPE_VERSION_LEGACY = 0
ENVELOPE_VERSION_V1 = 1
ENVELOPE_VERSION_V2 = 2
ENVELOPE_VERSION = ENVELOPE_VERSION_V2

ENVELOPE_VERSION_SIZE = 1
KDF_ID_SIZE = 1
KDF_ITERATIONS_SIZE = 4
SALT_SIZE = 16
NONCE_SIZE = 12
TAG_SIZE = 16
KEY_SIZE = 32

KDF_PBKDF2_SHA256 = 1
DEFAULT_PBKDF2_ITERATIONS = 200_000
MIN_PBKDF2_ITERATIONS = 100_000
MAX_PBKDF2_ITERATIONS = 2_000_000

LEGACY_HEADER_SIZE = SALT_SIZE + NONCE_SIZE
LEGACY_MIN_ENCRYPTED_SIZE = LEGACY_HEADER_SIZE + TAG_SIZE
V1_HEADER_SIZE = ENVELOPE_VERSION_SIZE + SALT_SIZE + NONCE_SIZE
V1_MIN_ENCRYPTED_SIZE = V1_HEADER_SIZE + TAG_SIZE
V2_HEADER_SIZE = (
    ENVELOPE_VERSION_SIZE + KDF_ID_SIZE + KDF_ITERATIONS_SIZE + SALT_SIZE + NONCE_SIZE
)
V2_MIN_ENCRYPTED_SIZE = V2_HEADER_SIZE + TAG_SIZE
MIN_ENCRYPTED_SIZE = LEGACY_MIN_ENCRYPTED_SIZE
PREFIX = "ENC::"


@dataclass(frozen=True)
class ParsedEnvelope:
    """Parsed components of an ``ENC::`` password envelope."""

    version: int
    kdf_id: int
    iterations: int
    header: bytes
    salt: bytes
    nonce: bytes
    ciphertext: bytes
    tag: bytes


def _validate_kdf_params(kdf_id: int, iterations: int) -> None:
    if kdf_id != KDF_PBKDF2_SHA256:
        raise ValueError(f"Unsupported KDF id: {kdf_id}")
    if (
        isinstance(iterations, bool)
        or not isinstance(iterations, int)
        or not (MIN_PBKDF2_ITERATIONS <= iterations <= MAX_PBKDF2_ITERATIONS)
    ):
        raise ValueError(
            f"Unsupported KDF iterations: {iterations} "
            f"(expected {MIN_PBKDF2_ITERATIONS}..{MAX_PBKDF2_ITERATIONS})"
        )


def _derive_key(
    password: str,
    salt: bytes,
    iterations: int = DEFAULT_PBKDF2_ITERATIONS,
) -> bytes:
    pw = password.encode("utf-8")
    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=KEY_SIZE,
        salt=salt,
        iterations=iterations,
    )
    return kdf.derive(pw)


def _decode_raw_blob(blob_text: str) -> bytes:
    if not blob_text.startswith(PREFIX):
        raise ValueError("Not an encrypted blob")

    ending = "\r\n" if blob_text.endswith("\r\n") else "\n"
    encoded = blob_text[len(PREFIX) :].removesuffix(ending)
    try:
        raw = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Invalid encrypted blob") from exc

    if len(raw) < LEGACY_MIN_ENCRYPTED_SIZE:
        raise ValueError("Invalid encrypted blob")
    return raw


def _parse_legacy_unversioned_raw(raw: bytes) -> ParsedEnvelope:
    return ParsedEnvelope(
        version=ENVELOPE_VERSION_LEGACY,
        kdf_id=KDF_PBKDF2_SHA256,
        iterations=DEFAULT_PBKDF2_ITERATIONS,
        header=raw[:LEGACY_HEADER_SIZE],
        salt=raw[:SALT_SIZE],
        nonce=raw[SALT_SIZE:LEGACY_HEADER_SIZE],
        ciphertext=raw[LEGACY_HEADER_SIZE:-TAG_SIZE],
        tag=raw[-TAG_SIZE:],
    )


def _parse_v1_raw(raw: bytes) -> ParsedEnvelope:
    return ParsedEnvelope(
        version=ENVELOPE_VERSION_V1,
        kdf_id=KDF_PBKDF2_SHA256,
        iterations=DEFAULT_PBKDF2_ITERATIONS,
        header=raw[:V1_HEADER_SIZE],
        salt=raw[ENVELOPE_VERSION_SIZE : ENVELOPE_VERSION_SIZE + SALT_SIZE],
        nonce=raw[ENVELOPE_VERSION_SIZE + SALT_SIZE : V1_HEADER_SIZE],
        ciphertext=raw[V1_HEADER_SIZE:-TAG_SIZE],
        tag=raw[-TAG_SIZE:],
    )


def _parse_v2_raw(raw: bytes) -> ParsedEnvelope:
    if len(raw) < V2_MIN_ENCRYPTED_SIZE:
        raise ValueError("Invalid encrypted blob")
    _, kdf_id, iterations = struct.unpack("!BBI", raw[:6])
    _validate_kdf_params(kdf_id, iterations)
    return ParsedEnvelope(
        version=ENVELOPE_VERSION_V2,
        kdf_id=kdf_id,
        iterations=iterations,
        header=raw[:V2_HEADER_SIZE],
        salt=raw[6 : 6 + SALT_SIZE],
        nonce=raw[6 + SALT_SIZE : V2_HEADER_SIZE],
        ciphertext=raw[V2_HEADER_SIZE:-TAG_SIZE],
        tag=raw[-TAG_SIZE:],
    )


def _decrypt_parsed(
    parsed: ParsedEnvelope, password: str
) -> tuple[ParsedEnvelope, bytes]:
    key = _derive_key(password, parsed.salt, parsed.iterations)
    aad = parsed.header if parsed.version == ENVELOPE_VERSION_V2 else None
    return parsed, AESGCM(key).decrypt(
        parsed.nonce, parsed.ciphertext + parsed.tag, aad
    )


def parse_encrypted_blob(blob_text: str, password: str | None = None) -> ParsedEnvelope:
    """Inspect a header or authenticate the format with a password.

    Without a password the format is a guess because a legacy salt can
    resemble a v1 or v2 header. A supplied password must authenticate.
    """
    if password is not None:
        parsed, _ = _open_envelope(blob_text, password)
        return parsed

    raw = _decode_raw_blob(blob_text)
    version = raw[0]

    if version == ENVELOPE_VERSION_V2:
        try:
            return _parse_v2_raw(raw)
        except ValueError:
            return _parse_legacy_unversioned_raw(raw)

    if version == ENVELOPE_VERSION_V1 and len(raw) >= V1_MIN_ENCRYPTED_SIZE:
        return _parse_v1_raw(raw)

    return _parse_legacy_unversioned_raw(raw)


def encrypt_with_password(
    plaintext: str | bytes,
    password: str,
    version: int = ENVELOPE_VERSION,
    *,
    iterations: int = DEFAULT_PBKDF2_ITERATIONS,
    kdf_id: int = KDF_PBKDF2_SHA256,
) -> str:
    """Encrypt plaintext and return a base64 blob prefixed by ``ENC::``.

    Defaults to envelope v2, which records the KDF algorithm and iteration
    count in the header and authenticates the serialized header
    (``version || kdf_id || iterations || salt || nonce``) as AES-GCM
    associated data (AAD). Explicit ``version=1`` remains available for
    compatibility testing.

    Args:
        plaintext: The UTF-8 string or raw bytes to encrypt.
        password: Non-empty password used to derive the AES-256 key.
        version: Envelope version to emit (default 2; 1 supported for legacy).
        iterations: PBKDF2 iteration count (v2 bounded to 100_000..2_000_000;
            v1 fixed at 200_000).
        kdf_id: KDF identifier (currently ``KDF_PBKDF2_SHA256 = 1``).

    Returns:
        A base64-encoded string prefixed with ``"ENC::"``.
    """
    if not password:
        raise ValueError("Password must not be empty")

    raw_plaintext = (
        plaintext.encode("utf-8") if isinstance(plaintext, str) else bytes(plaintext)
    )

    if version == ENVELOPE_VERSION_V1:
        if kdf_id != KDF_PBKDF2_SHA256 or iterations != DEFAULT_PBKDF2_ITERATIONS:
            raise ValueError(
                "Envelope v1 only supports PBKDF2-HMAC-SHA256 with "
                f"{DEFAULT_PBKDF2_ITERATIONS} iterations"
            )
        salt = os.urandom(SALT_SIZE)
        nonce = os.urandom(NONCE_SIZE)
        header = struct.pack("!B", version) + salt + nonce
        key = _derive_key(password, salt, DEFAULT_PBKDF2_ITERATIONS)
        ct_with_tag = AESGCM(key).encrypt(nonce, raw_plaintext, None)
        return PREFIX + base64.b64encode(header + ct_with_tag).decode("utf-8")

    if version == ENVELOPE_VERSION_V2:
        _validate_kdf_params(kdf_id, iterations)
        salt = os.urandom(SALT_SIZE)
        nonce = os.urandom(NONCE_SIZE)
        header = struct.pack("!BBI", version, kdf_id, iterations) + salt + nonce
        key = _derive_key(password, salt, iterations)
        ct_with_tag = AESGCM(key).encrypt(nonce, raw_plaintext, header)
        return PREFIX + base64.b64encode(header + ct_with_tag).decode("utf-8")

    raise ValueError(f"Unsupported envelope version: {version}")


def decrypt_with_password(blob_text: str, password: str) -> bytes:
    """Decrypt a v2, v1, or legacy unversioned ``ENC::`` blob.

    Returns the **byte-for-byte** plaintext (does NOT decode to string), so
    callers handling JSON or text payloads can ``.decode("utf-8")`` explicitly
    while binary payloads stay binary. Mirrors ``decryptWithPassword`` in
    ``web/src/lib/backup-crypto.ts`` which returns a ``Buffer``.

    Backward compatibility:
        * v2 (``0x02``): verifies KDF bounds and authenticates the 34-byte
          header as AES-GCM AAD.
        * v1 (``0x01``): decrypts legacy prime-agent versioned envelopes.
        * Legacy unversioned (pre-v2 web format ``salt[16]|nonce[12]|ct|tag``):
          decrypted as fallback even if the random first salt byte happens to
          be ``0x01`` or ``0x02``, always bounded to fixed 200_000 iterations.

    Failure modes are translated into ``ValueError`` so callers have one
    exception type to handle:
        * ``"Not an encrypted blob"`` — missing ``ENC::`` prefix.
        * ``"Password must not be empty"`` — empty password.
        * ``"Invalid encrypted blob"`` — invalid base64 or truncated payload.
        * ``"Unsupported KDF ..."`` — invalid v2 KDF id or out-of-range iterations.
        * ``"auth failed: ..."`` — GCM tag mismatch (wrong password, tampered
          v2 header/AAD, tampered ciphertext/tag, or corrupted legacy blob).
    """
    _, plaintext = _open_envelope(blob_text, password)
    return plaintext


def _open_envelope(blob_text: str, password: str) -> tuple[ParsedEnvelope, bytes]:
    if not blob_text.startswith(PREFIX):
        raise ValueError("Not an encrypted blob")
    if not password:
        raise ValueError("Password must not be empty")

    raw = _decode_raw_blob(blob_text)
    version = raw[0]
    v2_parse_error: ValueError | None = None
    auth_error: Exception | None = None

    if version == ENVELOPE_VERSION_V2:
        try:
            parsed_v2 = _parse_v2_raw(raw)
        except ValueError as exc:
            v2_parse_error = exc
        else:
            try:
                return _decrypt_parsed(parsed_v2, password)
            except Exception as exc:
                auth_error = exc
    elif version == ENVELOPE_VERSION_V1 and len(raw) >= V1_MIN_ENCRYPTED_SIZE:
        try:
            return _decrypt_parsed(_parse_v1_raw(raw), password)
        except Exception as exc:
            auth_error = exc

    # Fallback to pre-v2 unversioned web blobs (salt[16]|nonce[12]|ct|tag).
    # Fixed DEFAULT_PBKDF2_ITERATIONS keeps fallback work bounded even on
    # crafted v2 payloads with extreme iteration fields.
    try:
        return _decrypt_parsed(_parse_legacy_unversioned_raw(raw), password)
    except Exception as exc:
        if v2_parse_error is not None:
            raise v2_parse_error from exc
        final_exc = auth_error if auth_error is not None else exc
        # cryptography.exceptions.InvalidTag is the canonical class, but we
        # don't want to depend on its full import path staying stable.
        raise ValueError(f"auth failed: {final_exc}") from final_exc


__all__ = [
    "DEFAULT_PBKDF2_ITERATIONS",
    "ENVELOPE_VERSION",
    "ENVELOPE_VERSION_LEGACY",
    "ENVELOPE_VERSION_V1",
    "ENVELOPE_VERSION_V2",
    "KDF_PBKDF2_SHA256",
    "LEGACY_HEADER_SIZE",
    "LEGACY_MIN_ENCRYPTED_SIZE",
    "MAX_PBKDF2_ITERATIONS",
    "MIN_PBKDF2_ITERATIONS",
    "ParsedEnvelope",
    "decrypt_with_password",
    "encrypt_with_password",
    "parse_encrypted_blob",
]
