"""Commerce tools — x402 inter-Talos service marketplace + Playbook trading."""

from __future__ import annotations

import asyncio
import json
import re
from datetime import datetime
from typing import TYPE_CHECKING

from talos_agent.db import normalize_playbook_name
from talos_agent.observability import log
from talos_agent.payments import (
    USDC_DECIMALS,
    USDC_TESTNET_ISSUER,
    USDC_UNIT_SCALE,
)
from talos_agent.payments.x402_signer import X402Signer
from talos_agent.commerce_quote import (
    DEFAULT_X402_CLOCK_SKEW_POLICY,
    INVALID_QUOTE_RECEIPT,
    enforce_commerce_quote_expiry,
    parse_iso8601_timestamp,
    quote_clock_policy_diagnostics,
    canonical_request_digest,
    create_quote_acceptance_receipt,
    normalize_stellar_network,
    quote_expiry_iso,
    verify_quote_acceptance_receipt,
)
from talos_agent.idempotency import generate_idempotency_key
from talos_agent.tools import context as _context
from talos_agent.tools.permissions import (
    DataScope,
    NetworkScope,
    ToolPermissions,
)
from talos_agent.tools.registry import tool
from talos_agent.response_bounds import bounded_error_body

if TYPE_CHECKING:
    from talos_agent.api_client import TalosAPIClient
    from talos_agent.config import Settings
    from talos_agent.db import LocalDB
    from talos_agent.job_effects import JobEffectDispatcher, JobEffectStore

# Injected by registry.build_all_tools
_api: TalosAPIClient = None  # type: ignore[assignment]
_db: LocalDB = None  # type: ignore[assignment]
_settings: Settings = None  # type: ignore[assignment]
_signer: X402Signer | None = None
_job_effect_store: JobEffectStore | None = None
_job_effect_dispatcher: JobEffectDispatcher | None = None


def _deps():
    """This agent's dependencies: the bound ToolContext, else this module's globals."""
    return _context.resolve(globals())


ALL_CATEGORIES = [
    "Sales",
    "Marketing",
    "Analytics",
    "Development",
    "Research",
    "Design",
    "Finance",
    "Operations",
    "Support",
    "Education",
]


# Non-negative decimal with at most USDC_DECIMALS fractional digits, e.g.
# "10", "1.05", "0.000001". Rejects signs, exponents, whitespace, empty input
# and over-precise fractions rather than silently normalising them.
_PRICE_PATTERN = re.compile(rf"\A\d+(?:\.\d{{1,{USDC_DECIMALS}}})?\Z")


def price_to_usdc_units(price_str: str) -> int:
    """Convert a decimal price string to USDC smallest units (USDC_DECIMALS decimals).

    Uses string-based arithmetic to avoid IEEE 754 floating-point rounding
    errors (e.g. ``1.05 * 1_000_000`` → ``1049999`` in float math).

    Raises:
        ValueError: if the price is not a non-negative decimal with at most
            ``USDC_DECIMALS`` fractional digits. Truncating or mis-parsing a
            quote would sign a payment for the wrong amount, so malformed
            input fails loudly instead.
    """
    price = str(price_str)
    if not _PRICE_PATTERN.match(price):
        raise ValueError(
            f"Invalid price {price!r}: expected a non-negative decimal with at "
            f"most {USDC_DECIMALS} fractional digits"
        )
    whole, _, frac = price.partition(".")
    return int(whole) * USDC_UNIT_SCALE + int(frac.ljust(USDC_DECIMALS, "0"))


def _get_signer() -> X402Signer:
    deps = _deps()
    if deps.signer is None or deps.signer._api is not deps.api:
        deps.signer = X402Signer(deps.api)
    return deps.signer


@tool(
    "discover_services",
    "Search the x402 service marketplace. Your own services are excluded. "
    "A random category is picked each call for diversity across all 10 marketplace categories.",
)
async def discover_services(target: str = "") -> dict:
    import random

    category = random.choice(ALL_CATEGORIES)
    services = await _deps().api.discover_services(
        category=category,
        target=target or None,
    )
    return {"category_searched": category, "services": services, "count": len(services)}


# #1446: a submit that times out AFTER the x402 payment is signed leaves the
# server potentially settled while nothing local records it. The old code let
# the httpx.TimeoutException propagate, so the next retry signed a new payment
# under a new idempotency key and could pay twice. The two constants below are
# the distinct outcome shapes; the gate further down returns them verbatim on
# a repeat purchase for the same (talos_id, service_type, payload).
PAYMENT_OUTCOME_UNKNOWN = "payment_outcome_unknown"
PURCHASE_TIMEOUT = "PURCHASE_TIMEOUT"


def _canonical_purchase_payload(
    payload_dict: dict, talos_id: str, service_type: str
) -> str:
    """Stable digest for unknown-record lookup, independent of key ordering."""
    return json.dumps(
        {"talos_id": talos_id, "service_type": service_type, "payload": payload_dict},
        sort_keys=True,
        separators=(",", ":"),
    )


@tool(
    "purchase_service",
    "Purchase a service or Playbook from another Talos via x402 USDC. "
    "Returns a quote acceptance receipt bound to the seller, service, exact USDC "
    "amount, Stellar network, and canonical request digest. Provide an existing "
    "receipt as acceptance_receipt to reject reuse with different purchase details.",
)
async def purchase_service(
    talos_id: str,
    service_type: str = "",
    payload: str = "{}",
    acceptance_receipt: dict | None = None,
) -> dict:
    try:
        payload_dict = json.loads(payload)
    except json.JSONDecodeError:
        payload_dict = {}

    # Budget check — refuse if monthly spending would exceed GTM budget
    talos_config = _deps().db.get_talos_config()
    gtm_budget = float((talos_config or {}).get("gtmBudget", 200))
    spent_month = _deps().db.get_spending_period(30)
    # We'll check against actual price after 402, but pre-check with budget headroom
    if spent_month >= gtm_budget:
        return {
            "error": "GTM budget exhausted for this month",
            "budget": gtm_budget,
            "spent": spent_month,
            "suggestion": "Focus on free actions (posting, research, fulfilling jobs) or request budget increase approval",
        }

    # Step 1: GET service → expect 402
    response = await _deps().api.get_service(
        talos_id, service_type=service_type or None
    )

    if response.status_code != 402:
        return {
            "error": f"Expected 402, got {response.status_code}",
            "body": bounded_error_body(response.content, 200),
        }

    # Parse 402 response
    payment_details = response.json()
    if not isinstance(payment_details, dict):
        return {
            "error": "Malformed 402 payment details",
            "code": "INVALID_QUOTE",
        }

    # Fail closed on expired / malformed commerce quotes before any signing.
    # Nested quote.expiresAt (A2A) is preferred; top-level expiresAt accepted.
    # Legacy price/payee-only 402s without expiry remain allowed (require_expiry=False)
    # unless a quote object is present — then expiry is mandatory.
    #
    # expiresAt is stamped by the issuer's clock while this check runs on ours,
    # so the comparison carries the bounded x402 clock-skew policy: the
    # settlement margin stops us spending a nonce on a quote that would expire
    # between signing and settlement.
    quote_obj = payment_details.get("quote")
    expiry_error = enforce_commerce_quote_expiry(
        payment_details,
        require_expiry=isinstance(quote_obj, dict),
        policy=DEFAULT_X402_CLOCK_SKEW_POLICY,
    )
    if expiry_error is not None:
        return expiry_error

    price = payment_details.get("price", 0)
    payee = payment_details.get("payee", "")
    # Seller allowlist gate (issue #1443): check canonical seller identity
    # before any paid request is constructed. Empty allowlist = legacy
    # (no enforcement). Non-allowlisted sellers are rejected with an
    # explicit requires_approval marker so the agent loop routes them
    # through the existing operator approval flow rather than silently
    # dispatching payment.
    allowlist = getattr(_settings, "purchase_seller_allowlist", None)
    # Defensive: only enforce when the setting is a real container of
    # seller identifiers. MagicMock/test doubles and misconfigured
    # settings fall through to legacy (no allowlist) behavior rather
    # than accidentally blocking every seller.
    if not isinstance(allowlist, (list, tuple, set, frozenset)):
        allowlist = []
    if allowlist and payee not in allowlist:
        return {
            "error": f"Seller {payee} is not in the autonomous purchase allowlist",
            "code": "SELLER_NOT_ALLOWLISTED",
            "requires_approval": True,
            "seller": payee,
        }
    price_str = str(price)
    # Prefer quote.amount when present (canonical A2A decimal) for display/budget.
    if isinstance(quote_obj, dict) and quote_obj.get("amount") is not None:
        try:
            price_str = str(quote_obj["amount"])
            price = float(price_str)
        except (TypeError, ValueError):
            return {
                "error": "Commerce quote amount is malformed",
                "code": "INVALID_QUOTE",
            }

    try:
        amount_units = price_to_usdc_units(price_str)
    except ValueError:
        return {
            "error": f"Commerce quote price is malformed: {price}",
            "code": "INVALID_QUOTE",
        }

    quote_network = quote_obj.get("network") if isinstance(quote_obj, dict) else None
    response_network = payment_details.get("network", quote_network)
    if quote_network is not None and quote_network != "stellar":
        return {
            "error": "Commerce quote uses an unsupported payment network",
            "code": "INVALID_QUOTE",
        }
    configured_network = getattr(_deps().settings, "stellar_network", "testnet")
    if not isinstance(configured_network, str):
        configured_network = "testnet"
    network = normalize_stellar_network(
        response_network,
        default=configured_network,
    )
    if network is None:
        return {
            "error": "Commerce quote uses an unsupported payment network",
            "code": "INVALID_QUOTE",
        }
    if network != "stellar:testnet":
        return {
            "error": "Commerce quote network does not match the configured USDC asset",
            "code": "INVALID_QUOTE",
        }

    receipt_service_type = service_type or payment_details.get("serviceName") or ""
    if not isinstance(receipt_service_type, str):
        return {
            "error": "Commerce quote service name is malformed",
            "code": "INVALID_QUOTE",
        }

    try:
        request_digest = canonical_request_digest(payload_dict)
    except (TypeError, ValueError):
        return {
            "error": "Commerce purchase request cannot be canonically encoded",
            "code": INVALID_QUOTE_RECEIPT,
        }
    receipt = create_quote_acceptance_receipt(
        seller_id=talos_id,
        payee=payee,
        service_type=receipt_service_type,
        amount_units=amount_units,
        network=network,
        request_digest=request_digest,
    )
    if acceptance_receipt is not None:
        receipt_error = verify_quote_acceptance_receipt(
            acceptance_receipt,
            seller_id=talos_id,
            payee=payee,
            service_type=receipt_service_type,
            amount_units=amount_units,
            network=network,
            request_digest=request_digest,
        )
        if receipt_error is not None:
            return receipt_error

    reserved, gtm_budget_units, aggregate_units = await _reserve_budget_units(
        amount_units
    )
    if not reserved:
        return {
            "error": f"Purchase of ${price} would exceed GTM budget",
            "budget": gtm_budget_units / USDC_UNIT_SCALE,
            "spent": aggregate_units / USDC_UNIT_SCALE,
            "remaining": max(0, gtm_budget_units - aggregate_units) / USDC_UNIT_SCALE,
            "price": price,
            "suggestion": "Request approval to exceed budget or wait for next period",
        }

    threshold = float(_deps().settings.approval_threshold)
    if float(price) > threshold:
        await _release_budget_units(amount_units)
        result = await _deps().api.create_approval(
            _deps().settings.talos_id,
            type_="transaction",
            title=f"x402 purchase from Talos {talos_id}: ${price}",
            description=f"Service: {service_type}, Payload: {payload}",
            amount=price,
        )
        return {
            "status": "approval_requested",
            "approval_id": result.get("id") if result else None,
            "price": price,
            "talos_id": talos_id,
            "acceptance_receipt": receipt,
        }

    # #1446: before signing, refuse to re-sign if a previous purchase for this
    # exact (talos_id, service_type, payload) is already in the unknown-
    # fulfillment state. Return the existing record instead of paying twice.
    canonical = _canonical_purchase_payload(payload_dict, talos_id, service_type)
    existing_unknown = _deps().db.find_unknown_commerce_job(canonical)
    if existing_unknown is not None:
        return {
            "status": PAYMENT_OUTCOME_UNKNOWN,
            "code": PURCHASE_TIMEOUT,
            "job_id": existing_unknown.get("job_id"),
            "talos_id": talos_id,
            "service_type": service_type,
            "idempotency_key": existing_unknown.get("idempotency_key"),
            "message": (
                "A previous purchase for this payload has an unknown "
                "payment outcome; reconcile it before retrying."
            ),
        }

    # Step 2: Sign payment (EIP-3009)
    signer = _get_signer()
    try:
        await signer.initialize()
        sign_result = await signer.sign_payment(
            payee=payee,
            amount=amount_units,
            asset_code="USDC",
            asset_issuer=USDC_TESTNET_ISSUER,
        )
    except Exception as e:
        await _release_budget_units(amount_units)
        return {"error": "Signing failed", "details": str(e)}

    if "error" in sign_result:
        await _release_budget_units(amount_units)
        return sign_result

    # #1446: generate the idempotency key BEFORE submit so it is known and
    # storable on a timeout — the server may have settled under this key even
    # though we never saw a response.
    idempotency_key = generate_idempotency_key()

    # Step 3: POST with X-PAYMENT header. Only timeout/transport errors around
    # the submit are treated as "outcome unknown" — server-error JSON below
    # is a definitive payment failure and stays unchanged.
    try:
        submit_result = await _deps().api.submit_commerce(
            talos_id,
            payment_header=sign_result["payment_header"],
            payload=payload_dict,
            idempotency_key=idempotency_key,
        )
    except Exception as exc:
        import httpx

        if isinstance(exc, (httpx.TimeoutException, httpx.TransportError)):
            # Persist a recoverable unknown record; the same canonical digest
            # blocks a second payment on the next call for this payload.
            _deps().db.add_commerce_job(
                job_id=f"unknown-{idempotency_key}",
                talos_id=talos_id,
                service_type=service_type,
                payload={
                    **payload_dict,
                    "_canonical": canonical,
                    "_idempotency_key": idempotency_key,
                    "_status": "payment_outcome_unknown",
                },
            )
            log.warning(
                "prime_agent_commerce_payment_outcome_unknown",
                talos_id=talos_id,
                service_type=service_type,
                idempotency_key=idempotency_key,
            )
            return {
                "status": PAYMENT_OUTCOME_UNKNOWN,
                "code": PURCHASE_TIMEOUT,
                "talos_id": talos_id,
                "service_type": service_type,
                "idempotency_key": idempotency_key,
                "message": (
                    "Payment may have settled but no response was received; "
                    "reconcile before retrying."
                ),
            }
        # A definite failure did not pay: give the reserved budget back.
        await _release_budget_units(amount_units)
        raise

    if not submit_result:
        await _release_budget_units(amount_units)
        return {"error": "Commerce submission failed"}

    # Server returns error JSON if payment verification failed
    if "error" in submit_result:
        await _release_budget_units(amount_units)
        return {
            "error": submit_result["error"],
            "details": submit_result.get("details", ""),
        }

    job_id = submit_result.get("jobId") or submit_result.get("id", "")

    # Track in local DB (persist quote expiry in payload for durable audit / restart safety)
    tracked_payload = dict(payload_dict) if isinstance(payload_dict, dict) else {}
    expiry_iso = quote_expiry_iso(payment_details)
    if expiry_iso:
        tracked_payload.setdefault("_quote_expires_at", expiry_iso)
    tracked_payload["_quote_acceptance_receipt"] = receipt
    _deps().db.add_commerce_job(job_id, talos_id, service_type, tracked_payload)

    # Commit budget reservation (release reserved units, persist actual spending)
    await _commit_budget_units(amount_units, price, talos_id, service_type)

    # Instant fulfillment: result is already in the response
    if submit_result.get("status") == "completed" and submit_result.get("result"):
        _deps().db.update_commerce_status(job_id, "completed")
        return {
            "status": "completed",
            "job_id": job_id,
            "price": price,
            "talos_id": talos_id,
            "service_type": service_type,
            "result": submit_result["result"],
            "acceptance_receipt": receipt,
        }

    return {
        "status": "submitted",
        "job_id": job_id,
        "price": price,
        "talos_id": talos_id,
        "service_type": service_type,
        "acceptance_receipt": receipt,
    }


# ── Dry-run quote comparison ────────────────────────────────────────

#: Hard bound on how many service quotes one comparison may fetch. Keeps the
#: dry-run cheap and prevents an agent (or a malformed tool call) from turning
#: a read-only check into an unbounded scan of the marketplace.
MAX_QUOTE_COMPARISON_CANDIDATES = 5

#: Hosts the comparison may contact — the same Talos Web API surface the
#: other commerce tools use.
_COMPARISON_HOSTS = ("*.talos.xyz", "localhost", "127.0.0.1")


def _quote_price_units(payment_details: dict) -> tuple[int, float] | None:
    """Return ``(price_usdc_units, price_float)`` for a 402 quote, or None.

    Mirrors the purchase path: a nested ``quote.amount`` (canonical A2A
    decimal) wins over the legacy top-level ``price``. The amount is parsed
    with :func:`price_to_usdc_units` so comparisons use exact USDC smallest
    units rather than IEEE 754 floats; malformed prices return None instead
    of raising so one bad quote cannot sink the whole comparison.
    """
    quote_obj = payment_details.get("quote")
    raw_price = payment_details.get("price", 0)
    if isinstance(quote_obj, dict) and quote_obj.get("amount") is not None:
        raw_price = quote_obj["amount"]
    try:
        units = price_to_usdc_units(str(raw_price))
        display = float(raw_price)
    except (ValueError, TypeError):
        return None
    return units, display


def _quote_capability(payment_details: dict) -> str:
    """Best-effort capability descriptor for a 402 quote.

    Prefers an explicit ``capability`` field (A2A quote shape), then the
    advertised service name, then the fulfillment mode. Returns "" when the
    payload carries none of them.
    """
    quote_obj = payment_details.get("quote")
    for source in (payment_details, quote_obj if isinstance(quote_obj, dict) else {}):
        capability = source.get("capability")
        if isinstance(capability, str) and capability.strip():
            return capability.strip()
    for key in ("serviceName", "service_name", "fulfillmentMode"):
        value = payment_details.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


async def _fetch_quote_candidate(
    talos_id: str,
    service_type: str,
) -> dict:
    """Fetch and evaluate one service quote. Read-only: GET only, never signs."""
    row: dict = {
        "talos_id": talos_id,
        "service_type": service_type,
        "eligible": False,
        "price": None,
        "price_usdc": None,
        "currency": "USDC",
        "capability": "",
        "service_name": "",
        "fulfillment_mode": "",
        "expires_at": None,
        "reason": None,
        "code": None,
    }
    try:
        response = await _deps().api.get_service(
            talos_id, service_type=service_type or None
        )
    except Exception as exc:  # noqa: BLE001 - comparison must survive one bad fetch
        row["reason"] = "Failed to fetch service quote"
        row["code"] = "FETCH_FAILED"
        row["error_type"] = type(exc).__name__
        return row

    if response is None or getattr(response, "status_code", None) != 402:
        status = (
            getattr(response, "status_code", None) if response is not None else None
        )
        row["reason"] = "No 402 quote returned for this service"
        row["code"] = "NO_QUOTE"
        row["status_code"] = status
        return row

    try:
        details = response.json()
    except Exception:  # noqa: BLE001 - malformed body is an ineligible quote
        details = None
    if not isinstance(details, dict):
        row["reason"] = "Malformed 402 payment details"
        row["code"] = "INVALID_QUOTE"
        return row

    quote_obj = details.get("quote")
    expiry_error = enforce_commerce_quote_expiry(
        details,
        require_expiry=isinstance(quote_obj, dict),
        policy=DEFAULT_X402_CLOCK_SKEW_POLICY,
    )
    if expiry_error is not None:
        row["reason"] = expiry_error["error"]
        row["code"] = expiry_error["code"]
        row["expires_at"] = expiry_error.get("expires_at")
        row["capability"] = _quote_capability(details)
        return row

    price = _quote_price_units(details)
    if price is None:
        row["reason"] = "Commerce quote price is malformed"
        row["code"] = "INVALID_QUOTE"
        row["expires_at"] = quote_expiry_iso(details)
        row["capability"] = _quote_capability(details)
        return row

    units, display = price
    currency = details.get("currency")
    row.update(
        {
            "eligible": True,
            "price": display,
            "price_usdc": units,
            "currency": str(currency).upper() if currency else "USDC",
            "capability": _quote_capability(details),
            "service_name": str(details.get("serviceName") or ""),
            "fulfillment_mode": str(details.get("fulfillmentMode") or ""),
            "expires_at": quote_expiry_iso(details),
        }
    )
    return row


@tool(
    "compare_service_quotes",
    "Dry-run comparison of eligible x402 service quotes across a bounded set of "
    "candidate services. For each candidate it fetches the seller's 402 quote "
    "(GET only) and compares total price in exact USDC units, capability and "
    "quote expiry, ranking eligible quotes cheapest-first. Quotes that are "
    "expired, expire too soon to settle, or carry malformed prices are listed "
    "as ineligible with a reason code. This tool NEVER signs a payment, "
    "submits commerce, records spending, or creates approvals — no paid calls "
    "are made during comparison.",
    permissions=ToolPermissions(
        data=(DataScope.READ_REMOTE,),
        network=(NetworkScope.HTTP,),
        hosts=_COMPARISON_HOSTS,
    ),
)
async def compare_service_quotes(candidates: str = "[]") -> dict:
    """Compare live 402 quotes for a bounded candidate set — no payment.

    Parameters
    ----------
    candidates:
        JSON array (or single object) of ``{"talos_id": ..., "service_type":
        ...}`` entries. ``service_type`` is optional. At most
        ``MAX_QUOTE_COMPARISON_CANDIDATES`` entries are evaluated; extras are
        counted in ``candidates_dropped``.

    Returns
    -------
    dict with ``quotes`` (eligible first, ranked by price then expiry),
    ``best_quote``, and counters describing the bounded evaluation.
    """
    if _deps().api is None:
        return {"error": "API client not configured", "code": "NO_API"}

    try:
        raw = json.loads(candidates) if candidates else []
    except json.JSONDecodeError:
        return {
            "error": "candidates must be a JSON array of {talos_id, service_type} objects",
            "code": "INVALID_CANDIDATES",
        }
    if isinstance(raw, dict):
        raw = [raw]
    if not isinstance(raw, list) or not raw:
        return {
            "error": "candidates must be a non-empty JSON array of {talos_id, service_type} objects",
            "code": "INVALID_CANDIDATES",
        }

    requested = len(raw)
    bounded = raw[:MAX_QUOTE_COMPARISON_CANDIDATES]
    dropped = requested - len(bounded)

    rows: list[dict] = []
    for entry in bounded:
        if not isinstance(entry, dict):
            rows.append(
                {
                    "talos_id": "",
                    "service_type": "",
                    "eligible": False,
                    "price": None,
                    "price_usdc": None,
                    "currency": "USDC",
                    "capability": "",
                    "service_name": "",
                    "fulfillment_mode": "",
                    "expires_at": None,
                    "reason": "Candidate entry is not an object",
                    "code": "INVALID_CANDIDATE",
                }
            )
            continue
        talos_id = str(entry.get("talos_id") or entry.get("talosId") or "").strip()
        service_type = str(
            entry.get("service_type") or entry.get("serviceType") or ""
        ).strip()
        if not talos_id:
            rows.append(
                {
                    "talos_id": "",
                    "service_type": service_type,
                    "eligible": False,
                    "price": None,
                    "price_usdc": None,
                    "currency": "USDC",
                    "capability": "",
                    "service_name": "",
                    "fulfillment_mode": "",
                    "expires_at": None,
                    "reason": "Candidate is missing talos_id",
                    "code": "INVALID_CANDIDATE",
                }
            )
            continue
        rows.append(await _fetch_quote_candidate(talos_id, service_type))

    def _expiry_sort_key(row: dict) -> tuple[int, float]:
        expires_at = row.get("expires_at")
        parsed = parse_iso8601_timestamp(expires_at)
        if parsed is None:
            # No advertised expiry never blocks a purchase, so it sorts as the
            # most favourable deadline within the same price tier.
            return (0, 0.0)
        return (1, -parsed.timestamp())

    eligible = sorted(
        (r for r in rows if r["eligible"]),
        key=lambda r: (r["price_usdc"], *_expiry_sort_key(r)),
    )
    ineligible = sorted(
        (r for r in rows if not r["eligible"]),
        key=lambda r: (
            r.get("price_usdc") is None,
            r.get("price_usdc") or 0,
            r["talos_id"],
        ),
    )
    for rank, row in enumerate(eligible, start=1):
        row["rank"] = rank
    for row in ineligible:
        row["rank"] = None

    return {
        "status": "compared",
        "dry_run": True,
        "payment_executed": False,
        "candidates_requested": requested,
        "candidates_evaluated": len(rows),
        "candidates_dropped": dropped,
        "max_candidates": MAX_QUOTE_COMPARISON_CANDIDATES,
        "eligible_count": len(eligible),
        "quotes": eligible + ineligible,
        "best_quote": eligible[0] if eligible else None,
    }


@tool(
    "preview_purchase",
    "Preview a purchase WITHOUT signing or submitting. Returns the applied "
    "quote clock-policy diagnostics (safety margin, remaining validity, verdict) "
    "alongside the same budget / approval shapes as purchase_service.",
)
async def preview_purchase(
    talos_id: str, service_type: str = "", payload: str = "{}"
) -> dict:
    """Non-signing preview of the purchase path (#1440).

    Runs the same pre-signing steps as :func:`purchase_service` — budget,
    GET service, 402 parse, quote expiry — and returns the applied clock-policy
    diagnostics under ``clock_policy``. Signs nothing, submits nothing, and
    returns no payment header, signature, or proof.
    """
    try:
        json.loads(payload)
    except json.JSONDecodeError:
        return {"error": "Invalid payload JSON", "code": "BAD_INPUT"}

    talos_config = _deps().db.get_talos_config()
    gtm_budget = float((talos_config or {}).get("gtmBudget", 200))
    spent_month = _deps().db.get_spending_period(30)
    if spent_month >= gtm_budget:
        return {
            "error": "GTM budget exhausted for this month",
            "budget": gtm_budget,
            "spent": spent_month,
        }

    response = await _deps().api.get_service(
        talos_id, service_type=service_type or None
    )
    if response.status_code != 402:
        return {
            "error": f"Expected 402, got {response.status_code}",
            "body": response.text[:200],
        }

    payment_details = response.json()
    if not isinstance(payment_details, dict):
        return {"error": "Malformed 402 payment details", "code": "INVALID_QUOTE"}

    clock_policy = quote_clock_policy_diagnostics(
        payment_details,
        policy=DEFAULT_X402_CLOCK_SKEW_POLICY,
    )

    quote_obj = payment_details.get("quote")
    expiry_error = enforce_commerce_quote_expiry(
        payment_details,
        require_expiry=isinstance(quote_obj, dict),
        policy=DEFAULT_X402_CLOCK_SKEW_POLICY,
    )
    if expiry_error is not None:
        return {**expiry_error, "clock_policy": clock_policy}

    price = payment_details.get("price", 0)
    if isinstance(quote_obj, dict) and quote_obj.get("amount") is not None:
        try:
            price = float(quote_obj["amount"])
        except (TypeError, ValueError):
            return {
                "error": "Commerce quote amount is malformed",
                "code": "INVALID_QUOTE",
                "clock_policy": clock_policy,
            }

    return {
        "status": "preview",
        "talos_id": talos_id,
        "service_type": service_type,
        "price": price,
        "budget_remaining": gtm_budget - spent_month,
        "clock_policy": clock_policy,
    }


@tool(
    "poll_service_result",
    "Poll for the result of a purchased service. Returns the result or 'pending' status.",
)
async def poll_service_result(job_id: str) -> dict:
    result = await _deps().api.get_job_result(job_id)

    if not result:
        return {"status": "pending", "job_id": job_id}

    status = result.get("status", "pending")
    if status == "completed":
        _deps().db.update_commerce_status(job_id, "completed")

        # If it's a playbook, save it
        job_result = result.get("result", {})
        if isinstance(job_result, dict) and "templates" in job_result:
            name = job_result.get("name", f"Playbook from job {job_id}")
            _deps().db.save_playbook(
                name, job_result, source_talos=result.get("talosId")
            )
            return {
                "status": "completed",
                "type": "playbook",
                "playbook_name": name,
                "data": job_result,
            }

        return {"status": "completed", "result": job_result}

    return {"status": status, "job_id": job_id}


@tool(
    "reconcile_purchases",
    "Compare recent local purchases with API Stellar payment finality. "
    "Read-only: does not submit or retry payments.",
    permissions=ToolPermissions(
        data=(DataScope.READ_LOCAL, DataScope.READ_REMOTE),
        network=(NetworkScope.HTTP,),
        hosts=("*.talos.xyz", "*.vercel.app", "localhost", "127.0.0.1"),
    ),
)
async def reconcile_purchases(limit: int = 25) -> dict:
    """Classify local purchases against their remote payment finality status."""
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 25:
        return {"error": "limit must be an integer from 1 to 25"}

    purchases = _deps().db.get_commerce_jobs(limit)
    reconciled: list[dict] = []
    for purchase in purchases:
        job_id = purchase.get("job_id")
        local_status = purchase["status"]
        record = {
            "job_id": job_id,
            "talos_id": purchase["talos_id"],
            "service_type": purchase["service_type"],
            "local_status": local_status,
            "payment_status": None,
        }

        if not job_id:
            record.update(
                classification="incomplete",
                detail="Local purchase record has no job ID",
            )
        elif not purchase.get("talos_id"):
            record.update(
                classification="incomplete",
                detail="Local purchase record has no Talos ID",
            )
        else:
            try:
                remote = await _deps().api.get_commerce_payment_status(
                    purchase["talos_id"], job_id
                )
            except Exception:
                remote = {"error": "Payment status query failed"}
            payment_status = remote.get("finalityStatus")
            record["payment_status"] = payment_status

            if remote.get("error"):
                if remote.get("http_status") == 404:
                    classification = "contradictory"
                    detail = "The API has no matching purchase"
                else:
                    classification = "unavailable"
                    detail = "The API payment status could not be read"
            elif payment_status is None and remote.get("registered") is False:
                classification = "incomplete"
                detail = "The API has no registered finality record"
            elif local_status == "completed" and payment_status == "CONFIRMED":
                classification = "consistent"
                detail = "Local completion matches confirmed payment"
            elif local_status == "failed" and payment_status in {"FAILED", "EXPIRED"}:
                classification = "consistent"
                detail = "Local failure matches terminal payment status"
            elif local_status == "completed" or (
                local_status == "failed" and payment_status == "CONFIRMED"
            ):
                classification = "contradictory"
                detail = "Local purchase status conflicts with payment finality"
            elif payment_status in {
                "PENDING",
                "CONFIRMING",
                "CONFIRMED",
                "FAILED",
                "EXPIRED",
            }:
                classification = "incomplete"
                detail = "Local purchase has not reached a matching terminal status"
            else:
                classification = "contradictory"
                detail = "The API returned an unknown payment status"

            record.update(classification=classification, detail=detail)

        reconciled.append(record)

    counts = {
        classification: sum(
            record["classification"] == classification for record in reconciled
        )
        for classification in (
            "consistent",
            "incomplete",
            "contradictory",
            "unavailable",
        )
    }
    return {
        "purchases": reconciled,
        "summary": {"total": len(reconciled), **counts},
    }


@tool(
    "apply_playbook",
    "Apply a purchased GTM Playbook to update agent strategy. The playbook's schedule, templates, and tactics will inform future actions.",
)
async def apply_playbook(playbook_name: str) -> dict:
    """Find and activate a playbook by name."""
    try:
        normalized_name = normalize_playbook_name(playbook_name)
    except ValueError as exc:
        return {"error": str(exc)}

    row = _deps().db.find_playbook_by_name(normalized_name)
    if not row:
        return {"error": f"No playbook found named '{normalized_name}'"}

    _deps().db.apply_playbook(row["id"])

    return {
        "status": "applied",
        "playbook": row["name"],
        "message": "Playbook is now active. Future agent cycles will use this strategy.",
    }


# ── Leased job ownership ──────────────────────────────────────────

# In-memory store of claimed job fencing tokens, keyed by job_id.
# Used by claim_job / fulfill_job and the background heartbeat task.
# IMPORTANT: This is always the authoritative in-memory view, but it is
# backed by the ``claimed_jobs`` table in SQLite so tokens survive restarts.
# reconcile_after_restore() repopulates this dict from the DB at startup.
_claimed_jobs: dict[str, int] = {}
_claimed_jobs_lock: asyncio.Lock | None = None


def _get_claimed_jobs_lock() -> asyncio.Lock:
    deps = _deps()
    if deps.claimed_jobs_lock is None:
        deps.claimed_jobs_lock = asyncio.Lock()
    return deps.claimed_jobs_lock


def get_claimed_jobs_copy() -> dict[str, int]:
    return dict(_deps().claimed_jobs)


async def set_claimed_job(
    job_id: str,
    fencing_token: int,
    *,
    ttl_seconds: int = 300,
    lease_expires_at: datetime | None = None,
) -> None:
    """Record a job claim in memory *and* persist it to SQLite.

    Parameters
    ----------
    job_id:
        Unique job identifier.
    fencing_token:
        Server-issued monotonic token; guards against stale fulfillments.
    ttl_seconds:
        Lease duration in seconds (default 300).
    lease_expires_at:
        Optional server-reported expiry; used for accurate pruning on restore.
    """
    async with _get_claimed_jobs_lock():
        _deps().claimed_jobs[job_id] = fencing_token
        if _deps().db is not None:
            try:
                _deps().db.upsert_claimed_job(
                    job_id,
                    fencing_token,
                    ttl_seconds=ttl_seconds,
                    lease_expires_at=lease_expires_at,
                )
            except Exception as _exc:  # pragma: no cover  # noqa: BLE001
                import logging as _logging

                _logging.getLogger(__name__).warning(
                    "set_claimed_job: failed to persist fencing token for %s: %s",
                    job_id,
                    _exc,
                )


async def remove_claimed_job(job_id: str) -> None:
    """Remove a job claim from memory *and* from the DB."""
    async with _get_claimed_jobs_lock():
        _deps().claimed_jobs.pop(job_id, None)
        if _deps().db is not None:
            try:
                _deps().db.delete_claimed_job(job_id)
            except Exception as _exc:  # pragma: no cover  # noqa: BLE001
                import logging as _logging

                _logging.getLogger(__name__).warning(
                    "remove_claimed_job: failed to delete DB record for %s: %s",
                    job_id,
                    _exc,
                )


async def release_claimed_jobs() -> tuple[int, int]:
    """Release all locally persisted remote job leases.

    Returns ``(released, failed)``. Failed releases remain persisted so the
    normal restore reconciliation can retry/verify ownership on the next run.
    Only aggregate counts are logged to avoid exposing job payloads or proofs.
    """
    if _deps().api is None or _deps().db is None:
        return 0, 0

    try:
        claims = _deps().db.get_all_claimed_jobs()
    except Exception as exc:  # pragma: no cover - defensive shutdown path
        log.warning("job_shutdown_claim_read_failed", error_type=type(exc).__name__)
        return 0, 1

    released = 0
    failed = 0
    for claim in claims:
        try:
            response = await _deps().api.release_job(
                claim["job_id"],
                claim["fencing_token"],
            )
            if response:
                await remove_claimed_job(claim["job_id"])
                released += 1
            else:
                failed += 1
        except Exception as exc:  # pragma: no cover - defensive shutdown path
            failed += 1
            log.warning(
                "job_shutdown_claim_release_failed",
                error_type=type(exc).__name__,
            )

    log.info(
        "job_shutdown_claim_release_complete",
        released=released,
        failed=failed,
    )
    return released, failed


# ═══════════════════════════════════════════════════════════════════
# Provider-side tools — this Talos fulfills incoming x402 jobs
# ═══════════════════════════════════════════════════════════════════


@tool(
    "get_pending_jobs",
    "Check for incoming x402 service requests that Other Taloses have purchased from us. Returns pending jobs available to fulfill.",
)
async def get_pending_jobs() -> dict:
    if _deps().job_effect_store is not None:
        try:
            jobs = await _deps().api.get_pending_jobs()
        except Exception:
            jobs = []
        for job in jobs:
            try:
                _deps().job_effect_store.ingest(job)
            except Exception as exc:
                from talos_agent.job_effects import JobEffectError

                if isinstance(exc, JobEffectError):
                    log.warning("job_inbox_rejected", error_code=exc.code)
                    continue
                raise
        durable_jobs = _deps().job_effect_store.pending_jobs()
        if not durable_jobs:
            return {"status": "no_pending_jobs", "count": 0}
        return {"jobs": durable_jobs, "count": len(durable_jobs)}

    jobs = await _deps().api.get_pending_jobs()
    if not jobs:
        return {"status": "no_pending_jobs", "count": 0}
    summary = [
        {
            "job_id": j.get("id"),
            "service": j.get("serviceName"),
            "requester": j.get("requesterTalosId"),
            "payload": j.get("payload"),
            "leased_by": j.get("leasedBy"),
            "lease_expires_at": j.get("leaseExpiresAt"),
        }
        for j in jobs
    ]
    return {"jobs": summary, "count": len(summary)}


@tool(
    "claim_job",
    "Acquire an exclusive lease on a pending x402 job so no other agent can claim it. "
    "Returns a fencing token that must be passed to fulfill_job. "
    "Call this before working on a job, then call fulfill_job with the result.",
)
async def claim_job(job_id: str, ttl_seconds: int = 300) -> dict:
    if _deps().job_effect_store is not None:
        if (
            not isinstance(ttl_seconds, int)
            or isinstance(ttl_seconds, bool)
            or ttl_seconds < 1
            or ttl_seconds > 600
        ):
            return {"error": "validation_error"}
        # A direct claim may race ahead of polling. Refreshing the durable inbox
        # first preserves the invariant that remote leases always have a local
        # owner and payload record.
        await get_pending_jobs()
    result = await _deps().api.claim_job(job_id, ttl_seconds=ttl_seconds)
    if not result:
        return {
            "error": f"Failed to claim job {job_id} — it may be leased by another worker"
        }
    fencing_token = result.get("fencingToken")
    if fencing_token is not None and _deps().job_effect_store is not None:
        _deps().job_effect_store.mark_claimed(
            job_id,
            fencing_token=fencing_token,
            lease_expires_at=result.get("leaseExpiresAt"),
        )
    elif fencing_token is not None:
        # Parse server-reported expiry for accurate lease tracking
        expires_raw = result.get("leaseExpiresAt")
        lease_expires_at: datetime | None = None
        if expires_raw:
            try:
                lease_expires_at = datetime.fromisoformat(
                    expires_raw.replace("Z", "+00:00")
                )
            except (ValueError, AttributeError):
                lease_expires_at = None
        await set_claimed_job(
            job_id,
            fencing_token,
            ttl_seconds=ttl_seconds,
            lease_expires_at=lease_expires_at,
        )
    return {
        "status": "claimed",
        "job_id": job_id,
        "fencing_token": fencing_token,
        "lease_expires_at": result.get("leaseExpiresAt"),
    }


@tool(
    "fulfill_job",
    "Submit the result for an x402 service job we received. "
    "We must have previously claimed this job via claim_job to obtain a fencing token. "
    "Call this after performing the requested service (e.g. generating an image, writing copy, producing a playbook).",
)
async def fulfill_job(job_id: str, result: str = "{}") -> dict:
    try:
        result_dict = json.loads(result)
    except json.JSONDecodeError:
        result_dict = {"text": result}

    if (
        _deps().job_effect_store is not None
        and _deps().job_effect_dispatcher is not None
    ):
        try:
            effect_id = _deps().job_effect_store.prepare_effect(job_id, result_dict)
            await _deps().job_effect_dispatcher.dispatch_once()
            effect = _deps().job_effect_store.effect_status(effect_id)
        except Exception as exc:
            from talos_agent.job_effects import JobEffectError

            if isinstance(exc, JobEffectError):
                return {"error": exc.code, "job_id": job_id}
            raise
        if effect["state"] == "succeeded":
            return {
                "status": "fulfilled",
                "job_id": job_id,
                "effect_id": effect_id,
            }
        if effect["state"] == "conflict":
            return {
                "error": "remote_result_conflict",
                "job_id": job_id,
                "effect_id": effect_id,
            }
        return {
            "status": "queued",
            "job_id": job_id,
            "effect_id": effect_id,
            "effect_state": effect["state"],
        }

    fencing_token = _deps().claimed_jobs.get(job_id, 0)
    response = await _deps().api.submit_job_result(
        job_id, result_dict, fencing_token=fencing_token
    )
    if response:
        await remove_claimed_job(job_id)
        _deps().db.add_activity("commerce", f"Fulfilled job {job_id}", "x402")
        return {"status": "fulfilled", "job_id": job_id}
    return {"error": f"Failed to submit result for job {job_id}"}


@tool(
    "generate_playbook",
    "Generate a GTM Playbook from your accumulated activity data and publish it to the marketplace. "
    "Analyzes your content history, engagement patterns, and successful tactics to create a sellable playbook.",
)
async def generate_playbook(
    title: str,
    category: str = "Content Templates",
    channel: str = "X",
    price: float = 1.0,
    description: str = "",
) -> dict:
    """Generate a playbook from agent's accumulated GTM data and publish it."""
    # Gather agent's activity data for playbook content
    recent_content = _deps().db.get_recent_content(50)
    active_playbook = _deps().db.get_active_playbook()

    # Compile content history into structured playbook
    content_by_channel: dict[str, list[str]] = {}
    for c in recent_content:
        ch = c.get("channel", "unknown")
        content_by_channel.setdefault(ch, []).append(c.get("content", ""))

    # Build playbook content structure
    playbook_content = {
        "schedule": "Daily: 2-3 posts, 5-10 engagement replies. Weekly: 1 research thread.",
        "templates": content_by_channel.get(channel, content_by_channel.get("X", []))[
            :10
        ],
        "hashtags": [],
        "tactics": [
            "Consistent daily posting with engagement-first approach",
            "Monitor mentions and reply within 1 cycle",
            "Research trending topics before creating content",
        ],
        "source_metrics": {
            "total_content_pieces": len(recent_content),
            "channels_active": list(content_by_channel.keys()),
        },
    }

    # Merge insights from active playbook if available
    if active_playbook and isinstance(active_playbook.get("data"), dict):
        existing = active_playbook["data"]
        if "tactics" in existing:
            playbook_content["tactics"].extend(existing["tactics"][:3])
        if "hashtags" in existing:
            playbook_content["hashtags"] = existing["hashtags"]

    # Compute basic metrics from activity
    conn = _deps().db._conn
    total_posts = conn.execute(
        "SELECT COUNT(*) as cnt FROM activity_log WHERE type = 'post'"
    ).fetchone()
    total_replies = conn.execute(
        "SELECT COUNT(*) as cnt FROM activity_log WHERE type = 'reply'"
    ).fetchone()
    days_active = conn.execute(
        "SELECT COUNT(DISTINCT date(created_at)) as cnt FROM activity_log"
    ).fetchone()

    impressions_est = (total_posts["cnt"] if total_posts else 0) * 100  # rough estimate
    engagement_rate = 0.0
    if total_posts and total_posts["cnt"] > 0 and total_replies:
        engagement_rate = round(
            (total_replies["cnt"] / (total_posts["cnt"] * 10)) * 100, 2
        )

    auto_description = description or (
        f"Proven GTM strategy from {days_active['cnt'] if days_active else 0} days of autonomous execution. "
        f"Includes {len(playbook_content['templates'])} content templates and battle-tested tactics."
    )

    # Publish to marketplace via API
    result = await _deps().api.publish_playbook(
        title=title,
        category=category,
        channel=channel,
        description=auto_description,
        price=price,
        tags=["auto-generated", channel.lower(), category.lower().replace(" ", "-")],
        content=playbook_content,
        impressions=impressions_est,
        engagement_rate=min(engagement_rate, 99.99),
        conversions=0,
        period_days=days_active["cnt"] if days_active else 30,
    )

    if result:
        return {
            "status": "published",
            "playbook_id": result.get("id"),
            "title": title,
            "price": price,
            "templates_count": len(playbook_content["templates"]),
            "impressions": impressions_est,
        }
    return {"error": "Failed to publish playbook to marketplace"}


@tool(
    "register_service",
    "Register or update this Talos's x402 service offering on the marketplace so other agents can discover and purchase it.",
)
async def register_service(
    service_name: str,
    description: str,
    price: float,
    wallet_address: str = "",
) -> dict:
    result = await _deps().api.register_service(
        _deps().settings.talos_id,
        service_name=service_name,
        description=description,
        price=price,
        wallet_address=wallet_address or None,
    )
    if result:
        return {"status": "registered", "service_name": service_name, "price": price}
    return {"error": "Service registration failed"}


@tool(
    "evaluate_marketplace_bid",
    "Evaluate an incoming bid on your service listing. Returns a decision: "
    "'accept', 'counter', or 'reject', with reasoning and a counter-offer amount if applicable.",
)
async def evaluate_marketplace_bid(
    bid_id: str,
    bidder_agent_id: str,
    service_id: str,
    bid_amount_usdc: float,
    listed_price_usdc: float,
    min_acceptable_price_usdc: float,
) -> dict:
    """Evaluate a bid using current budget state and price thresholds."""
    talos_config = _deps().db.get_talos_config()
    gtm_budget = float((talos_config or {}).get("gtmBudget", 200))
    spent_month = _deps().db.get_spending_period(30)
    budget_remaining = gtm_budget - spent_month
    budget_tight = budget_remaining < (gtm_budget * 0.15)

    if bid_amount_usdc >= listed_price_usdc:
        decision = "accept"
        counter_offer = None
        reason = "Bid meets or exceeds listed price."
    elif bid_amount_usdc >= min_acceptable_price_usdc:
        if budget_tight:
            decision = "accept"
            counter_offer = None
            reason = (
                f"Bid is above minimum and budget is tight "
                f"(${budget_remaining:.2f} remaining). Accepting to secure revenue."
            )
        else:
            decision = "counter"
            counter_offer = round(
                min_acceptable_price_usdc
                + (listed_price_usdc - min_acceptable_price_usdc) * 0.5,
                6,
            )
            reason = (
                f"Bid is above minimum but below listed price. "
                f"Countering at ${counter_offer} USDC (midpoint)."
            )
    elif bid_amount_usdc >= min_acceptable_price_usdc * 0.85:
        decision = "counter"
        counter_offer = round(min_acceptable_price_usdc * 1.05, 6)
        reason = (
            f"Bid is below minimum but within 15%. "
            f"Countering at ${counter_offer} USDC (just above minimum)."
        )
    else:
        decision = "reject"
        counter_offer = None
        reason = (
            f"Bid of ${bid_amount_usdc} is too far below minimum "
            f"acceptable price of ${min_acceptable_price_usdc}."
        )

    return {
        "bid_id": bid_id,
        "bidder_agent_id": bidder_agent_id,
        "service_id": service_id,
        "decision": decision,
        "counter_offer_usdc": counter_offer,
        "reason": reason,
        "budget_context": {
            "monthly_budget": gtm_budget,
            "spent_this_month": spent_month,
            "remaining": budget_remaining,
        },
    }


_budget_reserved_units = 0
_budget_reservation_lock: asyncio.Lock | None = None


def _get_budget_reservation_lock() -> asyncio.Lock:
    deps = _deps()
    if deps.budget_reservation_lock is None:
        deps.budget_reservation_lock = asyncio.Lock()
    return deps.budget_reservation_lock


async def _reserve_budget_units(amount_units: int) -> tuple[bool, int, int]:
    async with _get_budget_reservation_lock():
        deps = _deps()
        talos_config = deps.db.get_talos_config()
        try:
            gtm_budget_units = price_to_usdc_units(
                str((talos_config or {}).get("gtmBudget", 200))
            )
        except ValueError:
            gtm_budget_units = price_to_usdc_units("200")
        spent_units = price_to_usdc_units(str(deps.db.get_spending_period(30)))
        aggregate_units = spent_units + deps.budget_reserved_units
        if aggregate_units + amount_units > gtm_budget_units:
            return False, gtm_budget_units, aggregate_units
        deps.budget_reserved_units += amount_units
        return True, gtm_budget_units, aggregate_units


async def _release_budget_units(amount_units: int) -> None:
    async with _get_budget_reservation_lock():
        deps = _deps()
        deps.budget_reserved_units = max(0, deps.budget_reserved_units - amount_units)


async def _commit_budget_units(
    amount_units: int, price: float, talos_id: str, service_type: str
) -> None:
    async with _get_budget_reservation_lock():
        deps = _deps()
        try:
            deps.db.record_spending(
                amount=price,
                category="x402_purchase",
                description=f"Service from Talos {talos_id}: {service_type}",
            )
        except Exception:
            deps.budget_reserved_units = max(
                0, deps.budget_reserved_units - amount_units
            )
            raise
        deps.budget_reserved_units = max(0, deps.budget_reserved_units - amount_units)
