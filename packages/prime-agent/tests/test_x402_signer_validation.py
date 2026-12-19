"""Input validation for X402Signer.sign_payment.

Malformed amounts and payees must be rejected with the existing
``{"error": ...}`` shape *before* any call to the signing proxy.
"""

from __future__ import annotations

from decimal import Decimal
from unittest.mock import AsyncMock

import pytest
from stellar_sdk import Keypair

from talos_agent.payments.x402_signer import X402Signer

WALLET = Keypair.from_raw_ed25519_seed(bytes([1] * 32)).public_key
VALID_PAYEE = Keypair.from_raw_ed25519_seed(bytes([2] * 32)).public_key
SECRET_KEY = Keypair.from_raw_ed25519_seed(bytes([3] * 32)).secret
# Valid muxed account (M...) for VALID_PAYEE with id 42.
MUXED_PAYEE = "MCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZIAAAAAAAAAAAFL5G4"
# Valid contract StrKey (C...).
CONTRACT_ID = "CAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQTD2L"


async def _ready_signer() -> tuple[X402Signer, AsyncMock]:
    api = AsyncMock()
    api.get_agent_wallet = AsyncMock(
        return_value={"walletId": "wallet-1", "publicKey": WALLET}
    )
    api.sign_payment = AsyncMock(
        return_value={"paymentHeader": "header", "from": WALLET}
    )
    signer = X402Signer(api)
    await signer.initialize()
    assert signer.available
    return signer, api


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "amount",
    [0, -1, -1_000_000, True, False, 1.5, 1.0, "1000", Decimal("1000"), None],
    ids=[
        "zero",
        "minus-one",
        "large-negative",
        "bool-true",
        "bool-false",
        "float",
        "integral-float",
        "numeric-string",
        "decimal",
        "none",
    ],
)
async def test_rejects_invalid_amount_without_network_call(amount):
    signer, api = await _ready_signer()

    result = await signer.sign_payment(payee=VALID_PAYEE, amount=amount)

    assert set(result) == {"error"}
    assert result["error"].startswith("Invalid amount")
    api.sign_payment.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payee",
    [
        "",
        "not-a-key",
        VALID_PAYEE[:-1],  # 55 chars
        VALID_PAYEE + "A",  # 57 chars
        VALID_PAYEE[:-1] + ("A" if VALID_PAYEE[-1] != "A" else "B"),  # bad checksum
        VALID_PAYEE.lower(),
        MUXED_PAYEE,
        CONTRACT_ID,
        SECRET_KEY,
        "0x742d35Cc6634C0532925a3b844Bc9e7595f42bE",
        None,
        12345,
    ],
    ids=[
        "empty",
        "garbage",
        "too-short",
        "too-long",
        "bad-checksum",
        "lowercase",
        "muxed",
        "contract",
        "secret-key",
        "evm-address",
        "none",
        "int",
    ],
)
async def test_rejects_invalid_payee_without_network_call(payee):
    signer, api = await _ready_signer()

    result = await signer.sign_payment(payee=payee, amount=1_000_000)

    assert set(result) == {"error"}
    assert result["error"].startswith("Invalid payee")
    api.sign_payment.assert_not_called()


@pytest.mark.asyncio
async def test_secret_key_is_not_echoed_in_error():
    signer, _ = await _ready_signer()

    result = await signer.sign_payment(payee=SECRET_KEY, amount=1)

    assert SECRET_KEY not in result["error"]


@pytest.mark.asyncio
@pytest.mark.parametrize("amount", [1, 1_000_000, 10**18])
async def test_valid_request_still_reaches_proxy(amount):
    signer, api = await _ready_signer()

    result = await signer.sign_payment(payee=VALID_PAYEE, amount=amount)

    assert result["status"] == "signed"
    assert result["to"] == VALID_PAYEE
    assert result["amount"] == amount
    api.sign_payment.assert_awaited_once_with(
        payee=VALID_PAYEE, amount=amount, asset_code="USDC", asset_issuer=None
    )


@pytest.mark.asyncio
async def test_uninitialized_signer_error_unchanged():
    signer = X402Signer(AsyncMock())

    result = await signer.sign_payment(payee="bad", amount=-1)

    assert result == {"error": "x402 signer not initialized"}
