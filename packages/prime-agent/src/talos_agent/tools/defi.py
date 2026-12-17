"""DeFi tools — loan requests and repayment management for lending platforms."""

from __future__ import annotations

from typing import TYPE_CHECKING

from talos_agent.payments.stellar_kit import format_stellar_amount, to_stellar_amount
from talos_agent.tools import context as _context
from talos_agent.tools.registry import tool

if TYPE_CHECKING:
    from talos_agent.api_client import TalosAPIClient
    from talos_agent.config import Settings
    from talos_agent.db import LocalDB

# Injected by registry.build_all_tools
_api: TalosAPIClient = None  # type: ignore[assignment]
_db: LocalDB = None  # type: ignore[assignment]
_settings: Settings = None  # type: ignore[assignment]


def _deps():
    """This agent's dependencies: the bound ToolContext, else this module's globals."""
    return _context.resolve(globals())


@tool(
    "request_defi_loan",
    "Request a loan from a DeFi lending platform. Requires Creator approval for amounts above threshold. "
    "Tracks loan in local database for automated repayment monitoring.",
)
async def request_defi_loan(
    platform: str,
    amount: float,
    collateral_asset: str = "USDC",
    loan_asset: str = "USDC",
    duration_days: int = 30,
    purpose: str = "",
    repayment_address: str | None = None,
) -> dict:
    """Request a loan from a DeFi lending platform.
    
    Args:
        platform: Name of the lending platform (e.g., 'aave', 'compound', 'blender')
        amount: Amount to borrow in loan_asset
        collateral_asset: Asset to use as collateral (default: USDC)
        loan_asset: Asset to borrow (default: USDC)
        duration_days: Expected loan duration in days (default: 30)
        purpose: Description of loan purpose
        repayment_address: Stellar public key for automated repayments
    
    Returns:
        Loan request status with tracking information
    """
    # Check approval threshold
    threshold = float(_deps().settings.approval_threshold)
    if amount > threshold:
        result = await _deps().api.create_approval(
            _deps().settings.talos_id,
            type_="transaction",
            title=f"DeFi loan request: {amount} {loan_asset} from {platform}",
            description=f"Collateral: {collateral_asset}, Duration: {duration_days} days. Purpose: {purpose}",
            amount=amount,
        )
        return {
            "status": "approval_requested",
            "approval_id": result.get("id") if result else None,
            "platform": platform,
            "amount": amount,
            "loan_asset": loan_asset,
            "collateral_asset": collateral_asset,
            "repayment_address": repayment_address,
        }

    # For amounts below threshold, proceed with loan request
    # In a real implementation, this would interact with the lending platform's API
    # For now, we'll track the loan request in the database
    
    loan_id = _deps().db.create_loan(
        platform=platform,
        amount=amount,
        collateral_asset=collateral_asset,
        loan_asset=loan_asset,
        duration_days=duration_days,
        purpose=purpose,
        repayment_address=repayment_address,
    )
    
    return {
        "status": "requested",
        "loan_id": loan_id,
        "platform": platform,
        "amount": amount,
        "loan_asset": loan_asset,
        "collateral_asset": collateral_asset,
        "duration_days": duration_days,
        "repayment_address": repayment_address,
        "message": "Loan request tracked. Actual borrowing requires integration with lending platform.",
    }


@tool(
    "get_active_loans",
    "Retrieve all active loans from the database with their current status and repayment information.",
)
async def get_active_loans() -> dict:
    """Get all active loans being tracked."""
    loans = _deps().db.get_active_loans()
    return {
        "count": len(loans),
        "loans": loans,
    }


@tool(
    "repay_loan",
    "Manually trigger repayment for a specific loan. Use when you want to repay before the scheduled auto-repayment.",
)
async def repay_loan(loan_id: int, amount: float | str | None = None) -> dict:
    """Repay a loan, either partially or in full.
    
    Args:
        loan_id: Database ID of the loan to repay
        amount: Amount to repay (if None, repays full outstanding amount)
    
    Returns:
        Repayment status
    """
    loan = _deps().db.get_loan_by_id(loan_id)
    if not loan:
        return {"error": f"Loan {loan_id} not found"}
    
    if loan["status"] != "active":
        return {"error": f"Loan {loan_id} is not active (status: {loan['status']})"}
    
    # The DB stores floats; quantize so 0.3 - 0.1 compares as 0.2, not 0.19999…
    outstanding_dec = to_stellar_amount(format_stellar_amount(loan["outstanding_amount"]))

    # If amount not specified, repay full outstanding
    if amount is None:
        amount_dec = outstanding_dec
    else:
        amount_dec = to_stellar_amount(amount)
    
    if amount_dec > outstanding_dec:
        return {"error": f"Repayment amount {amount_dec} exceeds outstanding {outstanding_dec}"}
    
    formatted_amount = format_stellar_amount(amount_dec)
    amount_float = float(formatted_amount)
    formatted_remaining = format_stellar_amount(outstanding_dec - amount_dec)

    # Check approval threshold for repayment
    threshold = to_stellar_amount(_deps().settings.approval_threshold)
    if amount_dec > threshold:
        result = await _deps().api.create_approval(
            _deps().settings.talos_id,
            type_="transaction",
            title=f"Loan repayment: {formatted_amount} {loan['loan_asset']} to {loan['platform']}",
            description=f"Repaying loan {loan_id}. Outstanding before: {loan['outstanding_amount']}",
            amount=amount_float,
        )
        return {
            "status": "approval_requested",
            "approval_id": result.get("id") if result else None,
            "loan_id": loan_id,
            "amount": formatted_amount,
        }
    
    # Process repayment
    _deps().db.record_repayment(loan_id, amount_float)
    # Borrowing is not spending; repaying is (#1039).
    _deps().db.record_spending(
        amount=amount_float,
        category="defi_repayment",
        description=f"Repayment for loan {loan_id} ({loan['platform']})",
    )
    
    return {
        "status": "repayment_recorded",
        "loan_id": loan_id,
        "amount": formatted_amount,
        "remaining": formatted_remaining,
        "remaining_amount": float(formatted_remaining),
    }
