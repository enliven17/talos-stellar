"""x402 payment signer — delegates signing to Web's Stellar x402 proxy.

The Prime Agent never holds private keys. Signing is done by calling
POST /api/talos/:id/sign on the Talos Web server, which uses the
server-side Stellar secret key to produce x402-compatible payment
authorizations on Stellar.
"""

from __future__ import annotations

from typing import Any

from rich.console import Console
from stellar_sdk import StrKey

from talos_agent.adapters.snapshots import X402HealthSnapshot
from talos_agent.payments import USDC_DECIMALS, USDC_UNIT_SCALE
from talos_agent.redact import redact_text as _redact_text

console = Console()


def _validate_payment_request(payee: Any, amount: Any) -> str | None:
    """Return an error message if *payee*/*amount* must not be signed, else None.

    Runs before any network call so malformed requests never reach the
    signing proxy:

    * ``amount`` must be a real ``int`` greater than zero. ``bool`` is rejected
      explicitly because it is a subclass of ``int`` in Python, and floats,
      strings and ``Decimal`` are rejected rather than coerced.
    * ``payee`` must be a valid Stellar Ed25519 public key (``G...`` StrKey with
      a correct checksum). Muxed (``M...``), contract (``C...``) and secret
      (``S...``) keys are rejected.
    """
    if isinstance(amount, bool) or not isinstance(amount, int):
        return "Invalid amount: must be a positive integer of USDC units"
    if amount <= 0:
        return "Invalid amount: must be a positive integer of USDC units"
    if not isinstance(payee, str) or not StrKey.is_valid_ed25519_public_key(payee):
        return "Invalid payee: must be a valid Stellar public key (G...)"
    return None


class X402Signer:
    """Signs x402 payment authorizations via Web proxy (Stellar).

    Instead of holding a private key locally, the agent calls the Web
    server's signing endpoint. Web authenticates via TALOS_API_KEY,
    verifies the amount against Kernel thresholds, and signs using
    the agent's Stellar secret key stored server-side.
    """

    def __init__(self, api_client: Any):
        self._api = api_client
        self._wallet_id: str | None = None
        self._wallet_address: str | None = None
        self._initialized = False

    async def initialize(self) -> None:
        """Fetch agent wallet info from Web API."""
        if self._initialized:
            return
        try:
            wallet = await self._api.get_agent_wallet()
            if wallet and "walletId" in wallet:
                self._wallet_id = wallet["walletId"]
                self._wallet_address = wallet.get("publicKey") or wallet.get("address")
                self._initialized = True
                console.print(
                    f"[green]x402 signer ready (Stellar): {self._wallet_address}[/green]"
                )
            else:
                console.print(
                    "[yellow]No agent wallet found. x402 signing disabled.[/yellow]"
                )
        except Exception as e:
            console.print(f"[yellow]x402 signer init failed: {e}[/yellow]")

    @property
    def available(self) -> bool:
        return self._initialized and self._wallet_address is not None

    @property
    def address(self) -> str | None:
        return self._wallet_address

    def health_snapshot(self) -> X402HealthSnapshot:
        """Return in-process readiness snapshot for health probes (side-effect free)."""
        return X402HealthSnapshot(
            has_api=self._api is not None,
            initialized=bool(self._initialized),
            has_wallet=bool(self._wallet_address),
        )

    async def sign_payment(
        self,
        payee: str,
        amount: int,
        asset_code: str = "USDC",
        asset_issuer: str | None = None,
    ) -> dict[str, Any]:
        """Request x402 payment signature from Web's Stellar proxy.

        ``amount`` is in USDC smallest units: ``USDC_UNIT_SCALE`` (10 **
        USDC_DECIMALS) units per USDC. Build it with
        :func:`talos_agent.tools.commerce.price_to_usdc_units`.

        ``amount`` must be a positive ``int`` (``bool`` and non-integer types
        are rejected) and ``payee`` must be a valid Stellar Ed25519 public key
        (``G...``). Invalid input returns ``{"error": ...}`` without calling
        the signing proxy.

        Returns a dict with the X-PAYMENT header value.
        """
        if not self.available:
            return {"error": "x402 signer not initialized"}

        validation_error = _validate_payment_request(payee, amount)
        if validation_error is not None:
            return {"error": validation_error}

        amount_usdc = (
            f"{amount // USDC_UNIT_SCALE}.{amount % USDC_UNIT_SCALE:0{USDC_DECIMALS}d}"
        )
        try:
            console.print(
                f"[dim]x402 sign: payee={payee}, amount={amount} units "
                f"({amount_usdc} USDC), asset={asset_code}[/dim]"
            )
            result = await self._api.sign_payment(
                payee=payee,
                amount=amount,
                asset_code=asset_code,
                asset_issuer=asset_issuer,
            )

            if not result or "error" in result:
                err_detail = _redact_text(result.get("details", "") if result else "")
                return {
                    "error": f"{result.get('error', 'Signing request failed')} {err_detail}".strip()
                }

            return {
                "status": "signed",
                "payment_header": result["paymentHeader"],
                "paymentHeader": result["paymentHeader"],
                "from": result.get("from", self._wallet_address),
                "to": payee,
                "amount": amount,
            }
        except Exception as e:
            return {"error": f"Signing failed: {_redact_text(str(e))}"}
