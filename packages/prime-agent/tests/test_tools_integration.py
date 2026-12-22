"""Integration tests for agent tools (commerce, stellar, web_api)."""

from __future__ import annotations

import json
import pytest
from httpx import Response
from unittest.mock import AsyncMock, MagicMock, patch

from talos_agent.config import Settings
from talos_agent.db import LocalDB
from talos_agent.api_client import TalosAPIClient
from talos_agent.payments.x402_signer import X402Signer
from talos_agent.payments.stellar_kit import StellarKit


# ══════════════════════════════════════════════════════════════════════════════
# Commerce Tool Tests
# ══════════════════════════════════════════════════════════════════════════════


@pytest.fixture
def mock_commerce_env(mock_settings: Settings, mock_db: LocalDB):
    """Set up commerce tool environment with mocked API and DB."""
    mock_api = AsyncMock(spec=TalosAPIClient)
    return {
        "api": mock_api,
        "db": mock_db,
        "settings": mock_settings,
    }


class TestCommerceDiscoverServices:
    """Test service discovery tool."""

    @pytest.mark.asyncio
    async def test_discover_services_returns_list(self, mock_commerce_env):
        """discover_services returns matching services with metadata."""
        mock_services = [
            {
                "id": "svc-1",
                "name": "Content Generation",
                "provider": "content-talos",
                "price": 5.0,
            },
            {
                "id": "svc-2",
                "name": "Data Analysis",
                "provider": "analytics-talos",
                "price": 15.0,
            },
        ]
        mock_commerce_env["api"].discover_services = AsyncMock(
            return_value=mock_services
        )

        # Inject mocks into commerce tool
        with patch(
            "talos_agent.tools.commerce._api", mock_commerce_env["api"]
        ), patch("talos_agent.tools.commerce._db", mock_commerce_env["db"]):
            from talos_agent.tools.commerce import ALL_CATEGORIES, discover_services

            result = await discover_services()

            assert result["count"] == 2
            assert len(result["services"]) == 2
            assert result["category_searched"] in ALL_CATEGORIES


class TestCommercePriceConversion:
    """Test price to USDC units conversion for x402 payments."""

    def test_price_to_usdc_units_standard_decimal(self):
        """price_to_usdc_units handles standard decimals."""
        from talos_agent.tools.commerce import price_to_usdc_units

        assert price_to_usdc_units("1.05") == 1_050_000

    def test_price_to_usdc_units_rejects_beyond_six_decimals(self):
        """price_to_usdc_units refuses fractions finer than USDC supports."""
        from talos_agent.tools.commerce import price_to_usdc_units

        with pytest.raises(ValueError, match="Invalid price"):
            price_to_usdc_units("1.1234567")

    def test_price_to_usdc_units_whole_number(self):
        """price_to_usdc_units handles whole numbers."""
        from talos_agent.tools.commerce import price_to_usdc_units

        assert price_to_usdc_units("10") == 10_000_000

    def test_price_to_usdc_units_smallest_unit(self):
        """price_to_usdc_units preserves smallest units."""
        from talos_agent.tools.commerce import price_to_usdc_units

        assert price_to_usdc_units("0.000001") == 1


class TestCommercePurchaseFlow:
    """Test end-to-end service purchase flow."""

    @pytest.mark.asyncio
    async def test_purchase_service_with_402_response(
        self, mock_commerce_env: dict
    ):
        """purchase_service handles 402 response and signs payment."""
        mock_commerce_env["api"].get_service = AsyncMock(
            return_value=Response(
                402,
                json={
                    "price": 10.0,
                    "payee": "GAAACAQDAQCQMBYIBEFAWDANBYHRAEISCMKBKFQXDAMRUGY4DUPB7JZX",
                    "token": "GBBD47UZQ5PBC4MUE4BBQWBW6IM5I46UYOWMUSFA67YPPY권",
                    "chainId": 280,
                },
            )
        )
        mock_commerce_env["api"].create_approval = AsyncMock(
            return_value=None  # Below threshold, no approval needed
        )
        mock_commerce_env["api"].submit_commerce = AsyncMock(
            return_value={"jobId": "job-001", "status": "submitted"}
        )

        # Mock signer
        mock_signer = AsyncMock(spec=X402Signer)
        mock_signer.initialize = AsyncMock()
        mock_signer.sign_payment = AsyncMock(
            return_value={
                "status": "signed",
                "payment_header": "Bearer eyJhbGc...",
            }
        )

        with patch(
            "talos_agent.tools.commerce._api", mock_commerce_env["api"]
        ), patch("talos_agent.tools.commerce._db", mock_commerce_env["db"]), patch(
            "talos_agent.tools.commerce._settings", mock_commerce_env["settings"]
        ), patch(
            "talos_agent.tools.commerce._get_signer", return_value=mock_signer
        ):
            from talos_agent.tools.commerce import purchase_service

            result = await purchase_service(
                talos_id="other-talos",
                service_type="playbook",
                payload='{"niche": "AI"}',
            )

            assert result["status"] == "submitted"
            assert result["job_id"] == "job-001"
            mock_signer.initialize.assert_called_once()
            mock_signer.sign_payment.assert_called_once()

    @pytest.mark.asyncio
    async def test_purchase_service_approval_required(self, mock_commerce_env: dict):
        """purchase_service requests approval for high-value transactions."""
        mock_commerce_env["api"].get_service = AsyncMock(
            return_value=Response(
                402,
                json={
                    "price": 50.0,  # Above typical threshold
                    "payee": "GAAACAQDAQCQMBYIBEFAWDANBYHRAEISCMKBKFQXDAMRUGY4DUPB7JZX",
                },
            )
        )
        mock_commerce_env["api"].create_approval = AsyncMock(
            return_value={"id": "approval-123"}
        )

        with patch(
            "talos_agent.tools.commerce._api", mock_commerce_env["api"]
        ), patch("talos_agent.tools.commerce._db", mock_commerce_env["db"]), patch(
            "talos_agent.tools.commerce._settings", mock_commerce_env["settings"]
        ):
            from talos_agent.tools.commerce import purchase_service

            result = await purchase_service("other-talos", "premium-service")

            assert result["status"] == "approval_requested"
            assert result["approval_id"] == "approval-123"

    @pytest.mark.asyncio
    async def test_purchase_service_budget_exceeded(self, mock_commerce_env: dict):
        """purchase_service rejects purchase if GTM budget exhausted."""
        # The unit-based reservation is the budget gate, so it runs on the quote.
        mock_commerce_env["api"].get_service = AsyncMock(
            return_value=Response(
                402,
                json={
                    "price": 5.0,
                    "payee": "GAAACAQDAQCQMBYIBEFAWDANBYHRAEISCMKBKFQXDAMRUGY4DUPB7JZX",
                },
            )
        )
        # Set up DB to show high spending
        mock_commerce_env["db"].get_spending_period = MagicMock(
            return_value=200.0  # Already spent full budget
        )
        mock_commerce_env["db"].get_talos_config = MagicMock(
            return_value={"gtmBudget": 200}
        )
        mock_commerce_env["settings"].approval_threshold = 10.0

        with patch(
            "talos_agent.tools.commerce._api", mock_commerce_env["api"]
        ), patch("talos_agent.tools.commerce._db", mock_commerce_env["db"]), patch(
            "talos_agent.tools.commerce._settings", mock_commerce_env["settings"]
        ):
            from talos_agent.tools.commerce import purchase_service

            result = await purchase_service("other-talos")

            assert "error" in result
            assert "budget" in result["error"].lower()


class TestCommercePolling:
    """Test job result polling."""

    @pytest.mark.asyncio
    async def test_poll_service_result_pending(self, mock_commerce_env: dict):
        """poll_service_result returns pending status."""
        mock_commerce_env["api"].get_job_result = AsyncMock(return_value=None)

        with patch(
            "talos_agent.tools.commerce._api", mock_commerce_env["api"]
        ), patch("talos_agent.tools.commerce._db", mock_commerce_env["db"]):
            from talos_agent.tools.commerce import poll_service_result

            result = await poll_service_result("job-001")

            assert result["status"] == "pending"
            assert result["job_id"] == "job-001"

    @pytest.mark.asyncio
    async def test_poll_service_result_completed(self, mock_commerce_env: dict):
        """poll_service_result returns result when completed."""
        mock_commerce_env["api"].get_job_result = AsyncMock(
            return_value={
                "status": "completed",
                "result": {"playbook": "data"},
                "talosId": "provider-talos",
            }
        )
        mock_commerce_env["db"].update_commerce_status = MagicMock()

        with patch(
            "talos_agent.tools.commerce._api", mock_commerce_env["api"]
        ), patch("talos_agent.tools.commerce._db", mock_commerce_env["db"]):
            from talos_agent.tools.commerce import poll_service_result

            result = await poll_service_result("job-001")

            assert result["status"] == "completed"
            assert result["result"] == {"playbook": "data"}


# ══════════════════════════════════════════════════════════════════════════════
# Stellar Tool Tests
# ══════════════════════════════════════════════════════════════════════════════


class TestStellarTransferTool:
    """Test XLM transfer tool."""

    @pytest.mark.asyncio
    async def test_transfer_xlm_below_threshold(self, mock_settings: Settings):
        """transfer_xlm executes directly for small amounts."""
        mock_api = AsyncMock()
        mock_api.create_approval = AsyncMock()

        kit = AsyncMock(spec=StellarKit)
        kit.transfer_xlm = AsyncMock(
            return_value={
                "status": "submitted",
                "to": "GBUQWP3...",
                "amount": 10.0,
            }
        )

        with patch(
            "talos_agent.tools.stellar._api", mock_api
        ), patch("talos_agent.tools.stellar._settings", mock_settings), patch(
            "talos_agent.tools.stellar._get_kit", return_value=kit
        ):
            from talos_agent.tools.stellar import transfer_xlm

            result = await transfer_xlm("GBUQWP3...", 10.0)

            assert result["status"] == "submitted"
            # Should not request approval for small amount
            mock_api.create_approval.assert_not_called()

    @pytest.mark.asyncio
    async def test_transfer_xlm_requires_approval(self, mock_settings: Settings):
        """transfer_xlm requests approval for large amounts."""
        mock_settings.approval_threshold = 50.0

        mock_api = AsyncMock()
        mock_api.create_approval = AsyncMock(
            return_value={"id": "approval-456"}
        )

        kit = AsyncMock(spec=StellarKit)

        with patch(
            "talos_agent.tools.stellar._api", mock_api
        ), patch("talos_agent.tools.stellar._settings", mock_settings), patch(
            "talos_agent.tools.stellar._get_kit", return_value=kit
        ):
            from talos_agent.tools.stellar import transfer_xlm

            result = await transfer_xlm("GBUQWP3...", 100.0, reason="Dividend payout")

            assert result["status"] == "approval_requested"
            assert result["approval_id"] == "approval-456"
            mock_api.create_approval.assert_called_once()


class TestStellarBalanceQueries:
    """Test XLM balance query tool."""

    @pytest.mark.asyncio
    async def test_get_xlm_balance(self, mock_settings: Settings):
        """get_xlm_balance returns current balance."""
        mock_api = AsyncMock()

        kit = AsyncMock(spec=StellarKit)
        kit.initialize = AsyncMock()
        kit.get_balance = AsyncMock(
            return_value={
                "balance_xlm": 250.5,
                "account": "GBUQWP3...",
            }
        )

        with patch(
            "talos_agent.tools.stellar._api", mock_api
        ), patch("talos_agent.tools.stellar._settings", mock_settings), patch(
            "talos_agent.tools.stellar._get_kit", return_value=kit
        ):
            from talos_agent.tools.stellar import get_xlm_balance

            result = await get_xlm_balance()

            assert result["balance_xlm"] == 250.5
            kit.initialize.assert_called_once()
            kit.get_balance.assert_called_once()


class TestStellarPulseTokens:
    """Test Pulse token operations."""

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("name", "symbol", "initial_supply", "expected_error"),
        [
            (
                "",
                "GOVERN",
                1_000_000,
                "name must be between 1 and 32 characters",
            ),
            (
                "   ",
                "GOVERN",
                1_000_000,
                "name must be between 1 and 32 characters",
            ),
            (
                "A" * 33,
                "GOVERN",
                1_000_000,
                "name must be between 1 and 32 characters",
            ),
            (
                "Governance Token",
                "",
                1_000_000,
                "symbol must be 1-12 alphanumeric characters",
            ),
            (
                "Governance Token",
                "GOVERN1234567",
                1_000_000,
                "symbol must be 1-12 alphanumeric characters",
            ),
            (
                "Governance Token",
                "GOV-ERN",
                1_000_000,
                "symbol must be 1-12 alphanumeric characters",
            ),
            (
                "Governance Token",
                "GÖVERN",
                1_000_000,
                "symbol must be 1-12 alphanumeric characters",
            ),
            (
                "Governance Token",
                "GOVERN",
                0,
                "initial_supply must be greater than 0",
            ),
            (
                "Governance Token",
                "GOVERN",
                -1,
                "initial_supply must be greater than 0",
            ),
        ],
    )
    async def test_create_pulse_token_rejects_invalid_inputs_without_approval(
        self,
        mock_settings: Settings,
        name: str,
        symbol: str,
        initial_supply: int,
        expected_error: str,
    ):
        mock_api = AsyncMock()

        with patch(
            "talos_agent.tools.stellar._api", mock_api
        ), patch("talos_agent.tools.stellar._settings", mock_settings):
            from talos_agent.tools.stellar import create_pulse_token

            result = await create_pulse_token(name, symbol, initial_supply)

        assert result == {"error": expected_error}
        mock_api.create_approval.assert_not_called()

    @pytest.mark.asyncio
    async def test_create_pulse_token_accepts_maximum_name_and_symbol_lengths(
        self, mock_settings: Settings
    ):
        mock_api = AsyncMock()
        mock_api.create_approval = AsyncMock(return_value={"id": "approval-789"})

        with patch(
            "talos_agent.tools.stellar._api", mock_api
        ), patch("talos_agent.tools.stellar._settings", mock_settings):
            from talos_agent.tools.stellar import create_pulse_token

            result = await create_pulse_token("N" * 32, "S" * 12, 1)

        assert result["status"] == "approval_requested"
        mock_api.create_approval.assert_called_once()

    @pytest.mark.asyncio
    async def test_create_pulse_token_requires_approval(self, mock_settings: Settings):
        """create_pulse_token always requires Creator approval."""
        mock_api = AsyncMock()
        mock_api.create_approval = AsyncMock(
            return_value={"id": "approval-789"}
        )

        with patch(
            "talos_agent.tools.stellar._api", mock_api
        ), patch("talos_agent.tools.stellar._settings", mock_settings):
            from talos_agent.tools.stellar import create_pulse_token

            result = await create_pulse_token(
                name="Governance Token",
                symbol="GOVERN",
                initial_supply=1_000_000,
            )

            assert result["status"] == "approval_requested"
            assert result["name"] == "Governance Token"
            mock_api.create_approval.assert_called_once()

    @pytest.mark.asyncio
    async def test_airdrop_pulse_below_threshold(self, mock_settings: Settings):
        """airdrop_pulse executes without approval for small amounts."""
        mock_settings.approval_threshold = 100.0

        mock_api = AsyncMock()
        mock_api.request_transfer = AsyncMock(return_value={"status": "submitted"})

        recipients = json.dumps([
            {"account": "GAAACAQDAQCQMBYIBEFAWDANBYHRAEISCMKBKFQXDAMRUGY4DUPB7JZX", "amount": 10},
            {"account": "GAAQEAYEAUDAOCAJBIFQYDIOB4IBCEQTCQKRMFYYDENBWHA5DYPSABOV", "amount": 20},
        ])

        with patch(
            "talos_agent.tools.stellar._api", mock_api
        ), patch("talos_agent.tools.stellar._settings", mock_settings):
            from talos_agent.tools.stellar import airdrop_pulse

            result = await airdrop_pulse("token-1", recipients)

            assert result["status"] == "completed"
            assert len(result["transfers"]) == 2

    @pytest.mark.asyncio
    async def test_airdrop_pulse_requires_approval_for_large_amounts(
        self, mock_settings: Settings
    ):
        """airdrop_pulse requests approval for large total amounts."""
        mock_settings.approval_threshold = 50.0

        mock_api = AsyncMock()
        mock_api.create_approval = AsyncMock(
            return_value={"id": "approval-airdrop"}
        )

        recipients = json.dumps([
            {"account": "GAAACAQDAQCQMBYIBEFAWDANBYHRAEISCMKBKFQXDAMRUGY4DUPB7JZX", "amount": 100},
            {"account": "GAAQEAYEAUDAOCAJBIFQYDIOB4IBCEQTCQKRMFYYDENBWHA5DYPSABOV", "amount": 100},
        ])

        with patch(
            "talos_agent.tools.stellar._api", mock_api
        ), patch("talos_agent.tools.stellar._settings", mock_settings):
            from talos_agent.tools.stellar import airdrop_pulse

            result = await airdrop_pulse("token-1", recipients)

            assert result["status"] == "approval_requested"
            mock_api.create_approval.assert_called_once()


# ══════════════════════════════════════════════════════════════════════════════
# Web API Tool Tests
# ══════════════════════════════════════════════════════════════════════════════


class TestWebAPIReportActivity:
    """Test activity reporting tool."""

    @pytest.mark.asyncio
    async def test_report_activity_success(self, mock_settings: Settings):
        """report_activity submits activity to Talos Web."""
        mock_api = AsyncMock()
        mock_api.report_activity = AsyncMock(
            return_value={"id": "activity-123", "status": "recorded"}
        )

        with patch(
            "talos_agent.tools.web_api._api", mock_api
        ), patch("talos_agent.tools.web_api._settings", mock_settings):
            from talos_agent.tools.web_api import report_activity

            result = await report_activity(
                type="post",
                content="Hello world",
                channel="X",
            )

            assert result["id"] == "activity-123"
            mock_api.report_activity.assert_called_once()

    @pytest.mark.asyncio
    async def test_report_activity_invalid_type(self, mock_settings: Settings):
        """report_activity rejects unknown activity type without API call."""
        mock_api = AsyncMock(spec=TalosAPIClient)

        with patch(
            "talos_agent.tools.web_api._api", mock_api
        ), patch("talos_agent.tools.web_api._settings", mock_settings):
            from talos_agent.tools.web_api import report_activity

            result = await report_activity(
                type="unknown_action",
                content="Hello world",
                channel="X",
            )

            assert "error" in result
            assert "Invalid activity type" in result["error"]
            mock_api.report_activity.assert_not_called()


class TestWebAPIApprovalWorkflow:
    """Test approval request and checking."""

    @pytest.mark.asyncio
    async def test_request_approval(self, mock_settings: Settings):
        """request_approval creates approval request."""
        mock_api = AsyncMock()
        mock_api.create_approval = AsyncMock(
            return_value={"id": "approval-workflow"}
        )

        with patch(
            "talos_agent.tools.web_api._api", mock_api
        ), patch("talos_agent.tools.web_api._settings", mock_settings):
            from talos_agent.tools.web_api import request_approval

            result = await request_approval(
                type="transaction",
                title="High-value purchase",
                description="Purchase premium service",
                amount=100.0,
            )

            assert result["status"] == "approval_requested"
            assert result["approval_id"] == "approval-workflow"

    @pytest.mark.asyncio
    async def test_check_approval_pending(self, mock_settings: Settings):
        """check_approval returns pending status."""
        mock_api = AsyncMock()
        mock_api.get_approval = AsyncMock(
            return_value={"id": "approval-123", "status": "pending"}
        )

        with patch(
            "talos_agent.tools.web_api._api", mock_api
        ), patch("talos_agent.tools.web_api._settings", mock_settings):
            from talos_agent.tools.web_api import check_approval

            result = await check_approval("approval-123")

            assert result["status"] == "pending"

    @pytest.mark.asyncio
    async def test_check_approval_approved(self, mock_settings: Settings):
        """check_approval returns approved status."""
        mock_api = AsyncMock()
        mock_api.get_approval = AsyncMock(
            return_value={
                "id": "approval-123",
                "status": "approved",
                "decidedBy": "patron@example.com",
            }
        )

        with patch(
            "talos_agent.tools.web_api._api", mock_api
        ), patch("talos_agent.tools.web_api._settings", mock_settings):
            from talos_agent.tools.web_api import check_approval

            result = await check_approval("approval-123")

            assert result["status"] == "approved"
            assert result["decided_by"] == "patron@example.com"


class TestWebAPIRevenueReporting:
    """Test revenue reporting tool."""

    @pytest.mark.asyncio
    async def test_report_revenue(self, mock_settings: Settings):
        """report_revenue submits earnings record."""
        mock_api = AsyncMock(spec=TalosAPIClient)
        mock_api.report_revenue = AsyncMock(
            return_value={"id": "revenue-record", "amount": 50.0}
        )

        valid_tx = "a" * 64
        with patch(
            "talos_agent.tools.web_api._api", mock_api
        ), patch("talos_agent.tools.web_api._settings", mock_settings):
            from talos_agent.tools.web_api import report_revenue

            result = await report_revenue(
                amount=50.0,
                source="playbook_sale",
                tx_hash=valid_tx,
            )

            assert result["id"] == "revenue-record"
            mock_api.report_revenue.assert_called_once_with(
                mock_settings.talos_id,
                amount=50.0,
                source="playbook_sale",
                tx_hash=valid_tx,
            )

    @pytest.mark.asyncio
    async def test_report_revenue_empty_tx_hash(self, mock_settings: Settings):
        """report_revenue allows empty or omitted tx_hash."""
        mock_api = AsyncMock(spec=TalosAPIClient)
        mock_api.report_revenue = AsyncMock(
            return_value={"id": "revenue-record", "amount": 50.0}
        )

        with patch(
            "talos_agent.tools.web_api._api", mock_api
        ), patch("talos_agent.tools.web_api._settings", mock_settings):
            from talos_agent.tools.web_api import report_revenue

            result = await report_revenue(
                amount=50.0,
                source="playbook_sale",
            )

            assert result["id"] == "revenue-record"
            mock_api.report_revenue.assert_called_once()


# ══════════════════════════════════════════════════════════════════════════════
# DeFi Tool Tests
# ══════════════════════════════════════════════════════════════════════════════


class TestDeFiToolSpending:
    """Test spending and budget tracking for DeFi loan borrowing and repayments."""

    @pytest.mark.asyncio
    async def test_borrow_does_not_record_spending(
        self, mock_settings: Settings, mock_db: LocalDB
    ):
        """Borrowing does not record spending or increase spending_period (GTM budget unaffected)."""
        mock_settings.approval_threshold = 1000.0
        mock_api = AsyncMock()

        assert mock_db.get_spending_period(30) == 0.0
        assert mock_db.get_spending_today() == 0.0

        with patch("talos_agent.tools.defi._api", mock_api), patch(
            "talos_agent.tools.defi._db", mock_db
        ), patch("talos_agent.tools.defi._settings", mock_settings):
            from talos_agent.tools.defi import request_defi_loan

            res = await request_defi_loan(
                platform="aave",
                amount=500.0,
                collateral_asset="USDC",
                loan_asset="USDC",
                duration_days=30,
                purpose="Operational liquidity",
            )

            assert res["status"] == "requested"
            assert res["amount"] == 500.0

            # Spending totals must remain 0.0 after borrow
            assert mock_db.get_spending_period(30) == 0.0
            assert mock_db.get_spending_today() == 0.0

            # Verify no spending_log records were created
            row = mock_db._conn.execute(
                "SELECT COUNT(*) as cnt FROM spending_log"
            ).fetchone()
            assert row["cnt"] == 0

    @pytest.mark.asyncio
    async def test_repay_records_spending_defi_repayment(
        self, mock_settings: Settings, mock_db: LocalDB
    ):
        """Repaying records spending with category defi_repayment and increases spending_period."""
        mock_settings.approval_threshold = 1000.0
        mock_api = AsyncMock()

        # Create active loan directly
        loan_id = mock_db.create_loan(
            platform="aave",
            amount=500.0,
            collateral_asset="USDC",
            loan_asset="USDC",
            duration_days=30,
            purpose="Operational liquidity",
        )

        assert mock_db.get_spending_period(30) == 0.0
        assert mock_db.get_spending_today() == 0.0

        with patch("talos_agent.tools.defi._api", mock_api), patch(
            "talos_agent.tools.defi._db", mock_db
        ), patch("talos_agent.tools.defi._settings", mock_settings):
            from talos_agent.tools.defi import repay_loan

            repay_res = await repay_loan(loan_id=loan_id, amount=150.0)

            assert repay_res["status"] == "repayment_recorded"
            assert repay_res["amount"] == "150.0000000"
            assert repay_res["remaining"] == "350.0000000"

            # Spending period and today should increase by 150.0
            assert mock_db.get_spending_period(30) == 150.0
            assert mock_db.get_spending_today() == 150.0

            # Verify spending_log entry category
            row = mock_db._conn.execute(
                "SELECT amount, category, description FROM spending_log ORDER BY id DESC LIMIT 1"
            ).fetchone()
            assert row["amount"] == 150.0
            assert row["category"] == "defi_repayment"

    @pytest.mark.asyncio
    async def test_borrow_and_repay_budget_lifecycle(
        self, mock_settings: Settings, mock_db: LocalDB
    ):
        """Full borrow and repay cycle asserts spending before, between, and after."""
        mock_settings.approval_threshold = 1000.0
        mock_api = AsyncMock()

        with patch("talos_agent.tools.defi._api", mock_api), patch(
            "talos_agent.tools.defi._db", mock_db
        ), patch("talos_agent.tools.defi._settings", mock_settings):
            from talos_agent.tools.defi import repay_loan, request_defi_loan

            # Before borrow
            assert mock_db.get_spending_period(30) == 0.0

            # Borrow 300 USDC
            borrow_res = await request_defi_loan(
                platform="compound",
                amount=300.0,
                collateral_asset="USDC",
                loan_asset="USDC",
                duration_days=14,
            )
            loan_id = borrow_res["loan_id"]

            # After borrow, spending remains unchanged
            assert mock_db.get_spending_period(30) == 0.0

            # First partial repayment of 100
            await repay_loan(loan_id=loan_id, amount=100.0)
            assert mock_db.get_spending_period(30) == 100.0

            # Full repayment of the remaining 200
            await repay_loan(loan_id=loan_id, amount=200.0)
            assert mock_db.get_spending_period(30) == 300.0

