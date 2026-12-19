"""Tests for JSON-RPC batch request support in the MCP server.

Covers:
- Sync and async dispatch paths for batch requests
- Empty-batch invalid-request error (JSON-RPC 2.0 §6)
- Batch size cap
- Notification omission within batches
- Mixed batches (requests + notifications)
- Notification-only batches returning None
- Existing single-request behavior is preserved
- Top-level non-object / non-array invalid-request error
- Method-not-found and allowlist enforcement in batch context
"""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock
from typing import Any

import pytest

from talos_agent.mcp_server import (
    ERR_INTERNAL_ERROR,
    ERR_INVALID_PARAMS,
    ERR_INVALID_REQUEST,
    ERR_METHOD_NOT_FOUND,
    ERR_PARSE_ERROR,
    MAX_BATCH_SIZE,
    _ALLOWLISTED_TOOLS,
    handle_request,
    handle_request_async,
    run_stdio_loop,
)


# ── Helpers ──────────────────────────────────────────────────────────────────


def _make_registry(result: Any = {"ok": True}, *, raises: Exception | None = None) -> MagicMock:
    """Return a fake ToolRegistry whose execute() coroutine returns *result*."""
    registry = MagicMock()
    if raises is not None:
        registry.execute = AsyncMock(side_effect=raises)
    else:
        registry.execute = AsyncMock(return_value=result)
    return registry


def _valid_tool() -> str:
    """Return one tool name that is on the allowlist."""
    return next(iter(_ALLOWLISTED_TOOLS))


def _rpc(method: str, params: dict | None = None, *, request_id: Any = 1) -> dict:
    obj: dict = {"jsonrpc": "2.0", "method": method, "id": request_id}
    if params is not None:
        obj["params"] = params
    return obj


def _notification(method: str, params: dict | None = None) -> dict:
    """A JSON-RPC notification (no id field)."""
    obj: dict = {"jsonrpc": "2.0", "method": method}
    if params is not None:
        obj["params"] = params
    return obj


# ── Single-request baseline (must not regress) ───────────────────────────────


class TestSingleRequestBaseline:
    def test_valid_single_request_returns_result(self):
        registry = _make_registry({"balance": 42})
        tool = _valid_tool()
        response = handle_request(_rpc(tool, request_id=7), registry)
        assert response["id"] == 7
        assert response["result"] == {"balance": 42}
        assert "error" not in response

    def test_method_not_found_returns_error(self):
        registry = _make_registry()
        response = handle_request(_rpc("not_a_real_tool", request_id=3), registry)
        assert response["error"]["code"] == ERR_METHOD_NOT_FOUND

    def test_wrong_jsonrpc_version(self):
        registry = _make_registry()
        req = {"jsonrpc": "1.0", "method": _valid_tool(), "id": 1}
        response = handle_request(req, registry)
        assert response["error"]["code"] == ERR_INVALID_REQUEST

    def test_top_level_string_returns_invalid_request(self):
        registry = _make_registry()
        response = handle_request("hello", registry)
        assert response["error"]["code"] == ERR_INVALID_REQUEST

    def test_top_level_number_returns_invalid_request(self):
        registry = _make_registry()
        response = handle_request(42, registry)
        assert response["error"]["code"] == ERR_INVALID_REQUEST

    def test_notification_returns_none(self):
        registry = _make_registry()
        result = handle_request(_notification(_valid_tool()), registry)
        assert result is None

    def test_params_non_dict_returns_invalid_params(self):
        registry = _make_registry()
        req = {"jsonrpc": "2.0", "method": _valid_tool(), "id": 1, "params": ["list", "params"]}
        response = handle_request(req, registry)
        assert response["error"]["code"] == ERR_INVALID_PARAMS


# ── Batch: empty array ───────────────────────────────────────────────────────


class TestBatchEmptyArray:
    def test_sync_empty_batch_returns_invalid_request_error(self):
        registry = _make_registry()
        response = handle_request([], registry)
        assert isinstance(response, dict), "empty batch must return an error object, not a list"
        assert response["error"]["code"] == ERR_INVALID_REQUEST
        assert response["id"] is None

    @pytest.mark.asyncio
    async def test_async_empty_batch_returns_invalid_request_error(self):
        registry = _make_registry()
        response = await handle_request_async([], registry)
        assert isinstance(response, dict)
        assert response["error"]["code"] == ERR_INVALID_REQUEST
        assert response["id"] is None


# ── Batch: size cap ──────────────────────────────────────────────────────────


class TestBatchSizeCap:
    def _make_batch(self, size: int) -> list:
        tool = _valid_tool()
        return [_rpc(tool, request_id=i) for i in range(size)]

    def test_sync_batch_at_limit_succeeds(self):
        registry = _make_registry({"ok": True})
        batch = self._make_batch(MAX_BATCH_SIZE)
        response = handle_request(batch, registry)
        assert isinstance(response, list)
        assert len(response) == MAX_BATCH_SIZE

    def test_sync_batch_over_limit_returns_error(self):
        registry = _make_registry()
        batch = self._make_batch(MAX_BATCH_SIZE + 1)
        response = handle_request(batch, registry)
        assert isinstance(response, dict)
        assert response["error"]["code"] == ERR_INVALID_REQUEST

    @pytest.mark.asyncio
    async def test_async_batch_over_limit_returns_error(self):
        registry = _make_registry()
        batch = self._make_batch(MAX_BATCH_SIZE + 1)
        response = await handle_request_async(batch, registry)
        assert isinstance(response, dict)
        assert response["error"]["code"] == ERR_INVALID_REQUEST

    @pytest.mark.asyncio
    async def test_async_batch_at_limit_succeeds(self):
        registry = _make_registry({"ok": True})
        batch = self._make_batch(MAX_BATCH_SIZE)
        response = await handle_request_async(batch, registry)
        assert isinstance(response, list)
        assert len(response) == MAX_BATCH_SIZE


# ── Batch: notification omission ─────────────────────────────────────────────


class TestBatchNotificationOmission:
    def test_notifications_omitted_from_response(self):
        registry = _make_registry({"done": True})
        tool = _valid_tool()
        batch = [
            _rpc(tool, request_id=1),
            _notification(tool),          # must be omitted
            _rpc(tool, request_id=2),
        ]
        response = handle_request(batch, registry)
        assert isinstance(response, list)
        ids = [r["id"] for r in response]
        assert 1 in ids
        assert 2 in ids
        # Notifications have no id: none of the response entries should have id=None
        # originating from a notification (they all have explicit ids 1 and 2 here)
        assert len(response) == 2

    @pytest.mark.asyncio
    async def test_async_notifications_omitted_from_response(self):
        registry = _make_registry({"done": True})
        tool = _valid_tool()
        batch = [
            _rpc(tool, request_id=10),
            _notification(tool),
        ]
        response = await handle_request_async(batch, registry)
        assert isinstance(response, list)
        assert len(response) == 1
        assert response[0]["id"] == 10

    def test_notification_only_batch_returns_none(self):
        """A batch with only notifications must produce no response (None)."""
        registry = _make_registry()
        tool = _valid_tool()
        batch = [_notification(tool), _notification(tool)]
        result = handle_request(batch, registry)
        assert result is None

    @pytest.mark.asyncio
    async def test_async_notification_only_batch_returns_none(self):
        registry = _make_registry()
        tool = _valid_tool()
        batch = [_notification(tool)]
        result = await handle_request_async(batch, registry)
        assert result is None


# ── Batch: valid mixed requests ──────────────────────────────────────────────


class TestBatchMixedRequests:
    def test_sync_batch_multiple_requests_all_succeed(self):
        registry = _make_registry({"value": 1})
        tool = _valid_tool()
        batch = [_rpc(tool, request_id=i) for i in range(3)]
        response = handle_request(batch, registry)
        assert isinstance(response, list)
        assert len(response) == 3
        returned_ids = {r["id"] for r in response}
        assert returned_ids == {0, 1, 2}

    @pytest.mark.asyncio
    async def test_async_batch_multiple_requests_all_succeed(self):
        registry = _make_registry({"value": 2})
        tool = _valid_tool()
        batch = [_rpc(tool, request_id=i) for i in range(5)]
        response = await handle_request_async(batch, registry)
        assert isinstance(response, list)
        assert len(response) == 5

    def test_batch_with_method_not_found_returns_error_entry(self):
        registry = _make_registry({"ok": True})
        tool = _valid_tool()
        batch = [
            _rpc(tool, request_id=1),
            _rpc("nonexistent_tool", request_id=2),
        ]
        response = handle_request(batch, registry)
        assert isinstance(response, list)
        assert len(response) == 2
        by_id = {r["id"]: r for r in response}
        assert "result" in by_id[1]
        assert by_id[2]["error"]["code"] == ERR_METHOD_NOT_FOUND

    def test_batch_with_invalid_request_entry_returns_error_for_that_entry(self):
        """A non-dict inside a batch gets an invalid-request error."""
        registry = _make_registry({"ok": True})
        tool = _valid_tool()
        batch = [
            _rpc(tool, request_id=1),
            "not an object",
        ]
        response = handle_request(batch, registry)
        assert isinstance(response, list)
        # The valid request and the invalid-request error both appear
        assert len(response) == 2
        # The string entry produces an error with id=None
        errors = [r for r in response if "error" in r]
        assert len(errors) == 1
        assert errors[0]["error"]["code"] == ERR_INVALID_REQUEST

    @pytest.mark.asyncio
    async def test_async_batch_with_invalid_request_entry(self):
        registry = _make_registry({"ok": True})
        tool = _valid_tool()
        batch = [_rpc(tool, request_id=1), 99]
        response = await handle_request_async(batch, registry)
        assert isinstance(response, list)
        assert len(response) == 2
        errors = [r for r in response if "error" in r]
        assert errors[0]["error"]["code"] == ERR_INVALID_REQUEST


# ── Batch: allowlist enforcement ─────────────────────────────────────────────


class TestBatchAllowlist:
    def test_disallowed_tool_in_batch_returns_method_not_found(self):
        registry = _make_registry()
        batch = [_rpc("send_funds_hack", request_id=5)]
        response = handle_request(batch, registry)
        assert isinstance(response, list)
        assert response[0]["error"]["code"] == ERR_METHOD_NOT_FOUND

    def test_disallowed_notification_in_batch_is_silently_dropped(self):
        """Notifications for disallowed methods produce no response entry."""
        registry = _make_registry()
        batch = [_notification("delete_everything")]
        result = handle_request(batch, registry)
        assert result is None


# ── Batch: tool execution error ──────────────────────────────────────────────


class TestBatchToolError:
    def test_tool_exception_returns_internal_error_for_that_entry(self):
        registry = _make_registry(raises=RuntimeError("boom"))
        tool = _valid_tool()
        batch = [_rpc(tool, request_id=1)]
        response = handle_request(batch, registry)
        assert isinstance(response, list)
        assert response[0]["error"]["code"] == ERR_INTERNAL_ERROR

    @pytest.mark.asyncio
    async def test_async_tool_exception_returns_internal_error(self):
        registry = _make_registry(raises=ValueError("bad value"))
        tool = _valid_tool()
        batch = [_rpc(tool, request_id=99)]
        response = await handle_request_async(batch, registry)
        assert isinstance(response, list)
        assert response[0]["error"]["code"] == ERR_INTERNAL_ERROR


# ── Stdio loop ───────────────────────────────────────────────────────────────


class TestStdioLoop:
    def test_parse_error_on_malformed_json(self, monkeypatch, capsys):
        import io

        registry = _make_registry()
        monkeypatch.setattr("sys.stdin", io.StringIO("not valid json\n"))
        run_stdio_loop(registry)
        out = capsys.readouterr().out
        import json

        resp = json.loads(out.strip())
        assert resp["error"]["code"] == ERR_PARSE_ERROR

    def test_valid_single_request_written_to_stdout(self, monkeypatch, capsys):
        import io
        import json

        registry = _make_registry({"result": "ok"})
        tool = _valid_tool()
        line = json.dumps(_rpc(tool, request_id=42)) + "\n"
        monkeypatch.setattr("sys.stdin", io.StringIO(line))
        run_stdio_loop(registry)
        out = capsys.readouterr().out
        resp = json.loads(out.strip())
        assert resp["id"] == 42
        assert resp["result"] == {"result": "ok"}

    def test_notification_produces_no_output(self, monkeypatch, capsys):
        import io
        import json

        registry = _make_registry()
        tool = _valid_tool()
        line = json.dumps(_notification(tool)) + "\n"
        monkeypatch.setattr("sys.stdin", io.StringIO(line))
        run_stdio_loop(registry)
        out = capsys.readouterr().out
        assert out.strip() == ""

    def test_batch_written_as_array_to_stdout(self, monkeypatch, capsys):
        import io
        import json

        registry = _make_registry({"ok": True})
        tool = _valid_tool()
        batch = [_rpc(tool, request_id=i) for i in range(2)]
        line = json.dumps(batch) + "\n"
        monkeypatch.setattr("sys.stdin", io.StringIO(line))
        run_stdio_loop(registry)
        out = capsys.readouterr().out
        resp = json.loads(out.strip())
        assert isinstance(resp, list)
        assert len(resp) == 2
