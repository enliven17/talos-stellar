"""Web API tools — reporting and approval interactions."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

from talos_agent.payments.stellar_kit import format_stellar_amount, to_stellar_amount
from talos_agent.tools import context as _context
from talos_agent.tools.registry import tool

if TYPE_CHECKING:
    from talos_agent.api_client import TalosAPIClient
    from talos_agent.config import Settings

VALID_ACTIVITY_TYPES = frozenset(
    {
        "post",
        "research",
        "reply",
        "engagement",
        "commerce",
        "approval",
    }
)

_TX_HASH_RE = re.compile(r"^[0-9a-fA-F]{64}$")

# Injected by registry.build_all_tools
_api: TalosAPIClient = None  # type: ignore[assignment]
_settings: Settings = None  # type: ignore[assignment]


def _deps():
    """This agent's dependencies: the bound ToolContext, else this module's globals."""
    return _context.resolve(globals())


@tool("report_activity", "Report an activity to the Talos Web dashboard")
async def report_activity(type: str, content: str, channel: str) -> dict:
    if type not in VALID_ACTIVITY_TYPES:
        return {
            "error": f"Invalid activity type: {type!r}. Allowed types: {sorted(VALID_ACTIVITY_TYPES)}"
        }
    result = await _deps().api.report_activity(
        _deps().settings.talos_id, type_=type, content=content, channel=channel
    )
    return result or {"status": "reported"}


@tool(
    "request_approval",
    "Request approval from Patron for a high-value action (transaction, strategy change, etc.)",
)
async def request_approval(
    type: str, title: str, description: str = "", amount: float = 0.0
) -> dict:
    result = await _deps().api.create_approval(
        _deps().settings.talos_id,
        type_=type,
        title=title,
        description=description or None,
        amount=amount or None,
    )
    if result:
        return {"status": "approval_requested", "approval_id": result.get("id")}
    return {"error": "Failed to create approval request"}


@tool("check_approval", "Check the status of a pending approval request")
async def check_approval(approval_id: str) -> dict:
    result = await _deps().api.get_approval(_deps().settings.talos_id, approval_id)
    if result:
        return {"status": result.get("status"), "decided_by": result.get("decidedBy")}
    return {"error": "Approval not found"}


@tool("report_revenue", "Report revenue earned from a service or transaction")
async def report_revenue(amount: float, source: str, tx_hash: str = "") -> dict:
    try:
        amount_dec = to_stellar_amount(amount)
    except (ArithmeticError, ValueError):
        return {"error": "Revenue amount must be a number"}
    if not amount_dec.is_finite() or amount_dec <= 0:
        return {"error": "Revenue amount must be greater than zero"}
    if tx_hash and not _TX_HASH_RE.match(tx_hash):
        return {"error": "Invalid tx_hash: must be 64 hexadecimal characters"}
    formatted_amount = format_stellar_amount(amount_dec)
    result = await _deps().api.report_revenue(
        _deps().settings.talos_id,
        amount=float(formatted_amount),
        source=source,
        tx_hash=tx_hash or None,
    )
    return result or {"status": "reported"}
