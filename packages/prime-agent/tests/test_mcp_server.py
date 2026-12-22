"""Tests for the MCP server exposing selected agent tools.

Drives the server over in-memory streams with a fake registry, covering:

- initialize / ping handshake
- tools/list returns only allowlisted tools with MCP-style inputSchema
- tools/call succeeds for allowlisted read-only tools
- tools/call returns UNKNOWN_TOOL for non-allowlisted tools
- tools/call returns TOOL_DENIED when the registry returns an error
  (permission / policy denial)
- secrets are redacted from tool outputs
- the stdio run loop processes a sequence of requests correctly
"""

from __future__ import annotations

import asyncio
import io
import json
import logging
import threading

import pytest

from talos_agent.mcp_server import (
    INTERNAL_ERROR,
    INVALID_PARAMS,
    INVALID_REQUEST,
    MAX_BATCH_SIZE,
    MAX_LINE_LENGTH,
    METHOD_NOT_FOUND,
    PARSE_ERROR,
    PROTOCOL_VERSION,
    SERVER_NAME,
    TOOL_DENIED,
    UNKNOWN_TOOL,
    MCPServer,
    _redact_secrets,
    run_stdio,
)
from talos_agent.tools.registry import Tool, ToolRegistry

# ── Fake registry helpers ─────────────────────────────────────────────────────


def _make_tool(
    name: str,
    description: str = "test tool",
    parameters: dict | None = None,
) -> Tool:
    return Tool(
        name=name,
        description=description,
        fn=lambda **kwargs: {"ok": True, "name": name, "args": kwargs},
        parameters=parameters or {"type": "object", "properties": {}},
    )


def _make_registry(tools: list[Tool], execute_result=None) -> ToolRegistry:
    """Build a fake registry with pre-populated tools and a custom execute."""
    reg = ToolRegistry()
    for t in tools:
        reg._tools[t.name] = t
    # Override execute to return a canned result or call the real fn.
    if execute_result is not None:

        async def _fake_execute(name, arguments, **kwargs):
            if name not in reg._tools:
                return {"error": f"Unknown tool: {name}"}
            return execute_result

        reg.execute = _fake_execute  # type: ignore[method-assign]
    return reg


# ══════════════════════════════════════════════════════════════════════════════
# initialize / handshake
# ══════════════════════════════════════════════════════════════════════════════


class TestInitialize:
    @pytest.mark.asyncio
    async def test_initialize_returns_server_info(self):
        reg = _make_registry([])
        server = MCPServer(registry=reg)
        resp = await server.handle_request_async(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {"protocolVersion": "2024-11-05"},
            }
        )
        assert resp["jsonrpc"] == "2.0"
        assert resp["id"] == 1
        result = resp["result"]
        assert result["protocolVersion"] == PROTOCOL_VERSION
        assert result["serverInfo"]["name"] == SERVER_NAME
        assert "capabilities" in result

    @pytest.mark.asyncio
    async def test_initialized_notification_no_response(self):
        reg = _make_registry([])
        server = MCPServer(registry=reg)
        resp = await server.handle_request_async(
            {"jsonrpc": "2.0", "method": "notifications/initialized"}
        )
        assert resp is None

    @pytest.mark.asyncio
    async def test_ping_returns_empty(self):
        reg = _make_registry([])
        server = MCPServer(registry=reg)
        resp = await server.handle_request_async(
            {"jsonrpc": "2.0", "id": 2, "method": "ping"}
        )
        assert resp["result"] == {}


# ══════════════════════════════════════════════════════════════════════════════
# tools/list
# ══════════════════════════════════════════════════════════════════════════════


class TestToolsList:
    @pytest.mark.asyncio
    async def test_list_returns_only_allowlisted_tools(self):
        allowed = _make_tool("discover_services", "Discover services")
        blocked = _make_tool("transfer_xlm", "Transfer XLM")
        reg = _make_registry([allowed, blocked])
        server = MCPServer(registry=reg, allowlist=frozenset({"discover_services"}))
        resp = await server.handle_request_async(
            {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
        )
        tools = resp["result"]["tools"]
        assert len(tools) == 1
        assert tools[0]["name"] == "discover_services"
        assert "inputSchema" in tools[0]

    @pytest.mark.asyncio
    async def test_list_uses_default_allowlist(self):
        allowed = _make_tool("get_xlm_balance")
        blocked = _make_tool("transfer_xlm")
        reg = _make_registry([allowed, blocked])
        server = MCPServer(registry=reg)  # default allowlist
        resp = await server.handle_request_async(
            {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
        )
        names = [t["name"] for t in resp["result"]["tools"]]
        assert "get_xlm_balance" in names
        assert "transfer_xlm" not in names

    @pytest.mark.asyncio
    async def test_default_allowlist_includes_reconciliation(self):
        reconciliation = _make_tool("reconcile_purchases")
        reg = _make_registry([reconciliation])
        server = MCPServer(registry=reg)

        resp = await server.handle_request_async(
            {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
        )

        names = [tool["name"] for tool in resp["result"]["tools"]]
        assert "reconcile_purchases" in names

    @pytest.mark.asyncio
    async def test_list_empty_when_no_tools_match(self):
        reg = _make_registry([_make_tool("transfer_xlm")])
        server = MCPServer(registry=reg, allowlist=frozenset({"discover_services"}))
        resp = await server.handle_request_async(
            {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
        )
        assert resp["result"]["tools"] == []


# ══════════════════════════════════════════════════════════════════════════════
# tools/call — allowlisted
# ══════════════════════════════════════════════════════════════════════════════


class TestToolsCallAllowlisted:
    @pytest.mark.asyncio
    async def test_call_allowlisted_tool_succeeds(self):
        tool = _make_tool("get_xlm_balance", "Get XLM balance")
        reg = _make_registry([tool])
        server = MCPServer(registry=reg, allowlist=frozenset({"get_xlm_balance"}))
        resp = await server.handle_request_async(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "get_xlm_balance", "arguments": {}},
            }
        )
        result = resp["result"]
        assert result["isError"] is False
        assert len(result["content"]) == 1
        assert result["content"][0]["type"] == "text"
        payload = json.loads(result["content"][0]["text"])
        assert payload["ok"] is True

    @pytest.mark.asyncio
    async def test_call_with_arguments(self):
        tool = _make_tool(
            "discover_services",
            parameters={
                "type": "object",
                "properties": {"target": {"type": "string"}},
            },
        )
        reg = _make_registry([tool])
        server = MCPServer(registry=reg, allowlist=frozenset({"discover_services"}))
        resp = await server.handle_request_async(
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "discover_services",
                    "arguments": {"target": "marketing"},
                },
            }
        )
        payload = json.loads(resp["result"]["content"][0]["text"])
        assert payload["args"]["target"] == "marketing"


# ══════════════════════════════════════════════════════════════════════════════
# tools/call — non-allowlisted
# ══════════════════════════════════════════════════════════════════════════════


class TestToolsCallNonAllowlisted:
    @pytest.mark.asyncio
    async def test_call_non_allowlisted_returns_unknown_tool(self):
        tool = _make_tool("transfer_xlm")
        reg = _make_registry([tool])
        server = MCPServer(registry=reg, allowlist=frozenset({"discover_services"}))
        resp = await server.handle_request_async(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "transfer_xlm", "arguments": {}},
            }
        )
        assert resp["error"]["code"] == UNKNOWN_TOOL
        assert "not in the MCP allowlist" in resp["error"]["message"]
        assert "transfer_xlm" in resp["error"]["message"]

    @pytest.mark.asyncio
    async def test_call_missing_name_returns_invalid_params(self):
        reg = _make_registry([])
        server = MCPServer(registry=reg)
        resp = await server.handle_request_async(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"arguments": {}},
            },
        )
        assert resp["error"]["code"] == INVALID_PARAMS


# ══════════════════════════════════════════════════════════════════════════════
# tools/call — policy / permission denial
# ══════════════════════════════════════════════════════════════════════════════


class TestToolsCallPolicyDenial:
    @pytest.mark.asyncio
    async def test_policy_denial_returns_tool_denied(self):
        tool = _make_tool("purchase_service")
        reg = _make_registry(
            [tool],
            execute_result={
                "error": "Policy denied this action",
                "policy_decision": "deny",
                "evidence": ["Budget exceeded"],
            },
        )
        server = MCPServer(registry=reg, allowlist=frozenset({"purchase_service"}))
        resp = await server.handle_request_async(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "purchase_service", "arguments": {"price": 999}},
            }
        )
        assert resp["error"]["code"] == TOOL_DENIED
        assert "Policy denied" in resp["error"]["message"]
        assert resp["error"]["data"]["policy_decision"] == "deny"

    @pytest.mark.asyncio
    async def test_permission_denial_returns_tool_denied(self):
        tool = _make_tool("transfer_xlm")
        reg = _make_registry(
            [tool],
            execute_result={
                "error": "Permission denied: wallet.transfer not granted",
                "code": "PERMISSION_DENIED",
                "tool": "transfer_xlm",
            },
        )
        server = MCPServer(registry=reg, allowlist=frozenset({"transfer_xlm"}))
        resp = await server.handle_request_async(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "transfer_xlm", "arguments": {}},
            }
        )
        assert resp["error"]["code"] == TOOL_DENIED


# ══════════════════════════════════════════════════════════════════════════════
# Secret redaction
# ══════════════════════════════════════════════════════════════════════════════


class TestSecretRedaction:
    def test_redact_openai_key(self):
        result = _redact_secrets(
            {"key": "sk-abc123def456ghi789jkl012mno345pqr"}
        )  # gitleaks:allow
        assert "[REDACTED]" in result["key"]

    def test_redact_stellar_secret(self):
        secret = "S" + "A" * 55
        result = _redact_secrets({"secret": secret})
        assert "[REDACTED]" in result["secret"]

    def test_redact_nested(self):
        secret = "sk-" + "a" * 30
        result = _redact_secrets({"data": {"nested": {"key": secret}}})
        assert "[REDACTED]" in result["data"]["nested"]["key"]

    def test_redact_list(self):
        secret = "sk-" + "b" * 30
        result = _redact_secrets([secret, "clean"])
        assert "[REDACTED]" in result[0]
        assert result[1] == "clean"

    def test_non_string_unchanged(self):
        assert _redact_secrets(42) == 42
        assert _redact_secrets(True) is True
        assert _redact_secrets(None) is None

    @pytest.mark.asyncio
    async def test_secrets_redacted_in_tool_output(self):
        tool = _make_tool("get_config")
        secret = "sk-" + "x" * 30
        reg = _make_registry([tool], execute_result={"api_key": secret, "balance": 100})
        server = MCPServer(registry=reg, allowlist=frozenset({"get_config"}))
        resp = await server.handle_request_async(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "get_config", "arguments": {}},
            }
        )
        payload = json.loads(resp["result"]["content"][0]["text"])
        assert "[REDACTED]" in payload["api_key"]
        assert payload["balance"] == 100


# ══════════════════════════════════════════════════════════════════════════════
# Error handling
# ══════════════════════════════════════════════════════════════════════════════


class TestErrorHandling:
    @pytest.mark.asyncio
    async def test_unknown_method(self):
        reg = _make_registry([])
        server = MCPServer(registry=reg)
        resp = await server.handle_request_async(
            {"jsonrpc": "2.0", "id": 1, "method": "foo/bar"}
        )
        assert resp["error"]["code"] == METHOD_NOT_FOUND

    @pytest.mark.asyncio
    async def test_missing_method(self):
        reg = _make_registry([])
        server = MCPServer(registry=reg)
        resp = await server.handle_request_async({"jsonrpc": "2.0", "id": 1})
        assert resp["error"]["code"] == INVALID_REQUEST

    @pytest.mark.asyncio
    async def test_internal_error_caught(self, caplog):
        reg = _make_registry([])
        server = MCPServer(registry=reg)

        # Force an internal error by monkey-patching _handle_tools_list
        def _boom():
            raise RuntimeError("boom: internal database path /var/lib/secret.db")

        server._handle_tools_list = _boom  # type: ignore[method-assign]

        with caplog.at_level(logging.ERROR, logger="talos_agent.mcp_server"):
            resp = await server.handle_request_async(
                {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
            )

        assert resp["error"]["code"] == INTERNAL_ERROR
        assert resp["error"]["message"] == "Internal error (RuntimeError)"
        assert resp["error"]["data"] == {"error_class": "RuntimeError"}
        assert "boom" not in json.dumps(resp)
        assert "/var/lib/secret.db" not in json.dumps(resp)
        assert len(caplog.records) == 1
        assert "RuntimeError" in caplog.text
        assert "boom: internal database path /var/lib/secret.db" in caplog.text

    def test_sync_internal_error_hides_raw_text_and_logs_redacted_detail(self, caplog):
        reg = _make_registry([])
        server = MCPServer(registry=reg)
        stellar_secret = "S" + "A" * 55
        openai_key = "sk-" + "z" * 30
        bearer_secret = "tok_super_secret_value_12345"

        def _boom():
            raise ValueError(
                f"failed connecting with {stellar_secret}, {openai_key}, "
                f"Bearer {bearer_secret}, api_key=my_secret_api_key_999"
            )

        server._handle_tools_list = _boom  # type: ignore[method-assign]

        with caplog.at_level(logging.ERROR, logger="talos_agent.mcp_server"):
            resp = server.handle_request(
                {"jsonrpc": "2.0", "id": 7, "method": "tools/list"}
            )

        assert resp["error"]["code"] == INTERNAL_ERROR
        assert resp["error"]["message"] == "Internal error (ValueError)"
        assert resp["error"]["data"] == {"error_class": "ValueError"}

        wire = json.dumps(resp)
        for secret in (
            stellar_secret,
            openai_key,
            bearer_secret,
            "my_secret_api_key_999",
            "failed connecting",
        ):
            assert secret not in wire

        assert len(caplog.records) == 1
        assert "ValueError" in caplog.text
        assert "[REDACTED]" in caplog.text
        for secret in (
            stellar_secret,
            openai_key,
            bearer_secret,
            "my_secret_api_key_999",
        ):
            assert secret not in caplog.text

    @pytest.mark.asyncio
    async def test_async_tools_call_internal_error_redacts_logged_secrets(self, caplog):
        tool = _make_tool("get_xlm_balance")
        reg = _make_registry([tool])
        stellar_secret = "S" + "B" * 55
        enc_blob = "ENC::dGFsb3Mtc2VjcmV0LW1hdGVyaWFs"

        async def _raising_execute(name, arguments, **kwargs):
            raise OSError(f"signer failed for {stellar_secret} ({enc_blob})")

        reg.execute = _raising_execute  # type: ignore[method-assign]
        server = MCPServer(registry=reg, allowlist=frozenset({"get_xlm_balance"}))

        with caplog.at_level(logging.ERROR, logger="talos_agent.mcp_server"):
            resp = await server.handle_request_async(
                {
                    "jsonrpc": "2.0",
                    "id": 9,
                    "method": "tools/call",
                    "params": {"name": "get_xlm_balance", "arguments": {}},
                }
            )

        assert resp["error"]["code"] == INTERNAL_ERROR
        assert resp["error"]["message"] == "Internal error (OSError)"
        assert resp["error"]["data"] == {"error_class": "OSError"}

        wire = json.dumps(resp)
        assert "signer failed" not in wire
        assert stellar_secret not in wire
        assert enc_blob not in wire

        assert len(caplog.records) == 1
        assert "OSError" in caplog.text
        assert "tools/call" in caplog.text
        assert "[REDACTED]" in caplog.text
        assert stellar_secret not in caplog.text
        assert enc_blob not in caplog.text

    def test_internal_error_boundary_empty_message_and_control_chars(self, caplog):
        reg = _make_registry([])
        server = MCPServer(registry=reg)

        def _empty_boom():
            raise KeyError()

        server._handle_tools_list = _empty_boom  # type: ignore[method-assign]

        with caplog.at_level(logging.ERROR, logger="talos_agent.mcp_server"):
            resp_empty = server.handle_request(
                {"jsonrpc": "2.0", "id": 10, "method": "tools/list"}
            )

        assert resp_empty["error"]["code"] == INTERNAL_ERROR
        assert resp_empty["error"]["message"] == "Internal error (KeyError)"
        assert resp_empty["error"]["data"] == {"error_class": "KeyError"}

        def _ctrl_boom():
            raise RuntimeError("bad input\nforged_entry=true\r\n")

        server._handle_tools_list = _ctrl_boom  # type: ignore[method-assign]
        caplog.clear()

        with caplog.at_level(logging.ERROR, logger="talos_agent.mcp_server"):
            resp_ctrl = server.handle_request(
                {"jsonrpc": "2.0", "id": 11, "method": "tools/list"}
            )

        assert resp_ctrl["error"]["code"] == INTERNAL_ERROR
        assert resp_ctrl["error"]["message"] == "Internal error (RuntimeError)"
        assert "forged_entry" not in json.dumps(resp_ctrl)
        assert len(caplog.records) == 1
        assert "\n" not in caplog.records[0].getMessage()
        assert "\r" not in caplog.records[0].getMessage()


# ══════════════════════════════════════════════════════════════════════════════
# Stdio run loop
# ══════════════════════════════════════════════════════════════════════════════


class TestStdioRunLoop:
    @pytest.mark.asyncio
    async def test_stdio_processes_multiple_requests(self):
        tool = _make_tool("get_xlm_balance")
        reg = _make_registry([tool])
        server = MCPServer(registry=reg, allowlist=frozenset({"get_xlm_balance"}))

        # Simulate a client sending multiple JSON-RPC lines.
        stdin = io.StringIO(
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"})
            + "\n"
            + json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
            + "\n"
            + json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {"name": "get_xlm_balance", "arguments": {}},
                }
            )
            + "\n"
        )
        stdout = io.StringIO()

        await run_stdio(server, stdin=stdin, stdout=stdout)

        lines = [json.loads(ln) for ln in stdout.getvalue().strip().splitlines()]
        assert len(lines) == 3
        assert lines[0]["id"] == 1
        assert lines[0]["result"] == {}
        assert lines[1]["id"] == 2
        assert len(lines[1]["result"]["tools"]) == 1
        assert lines[2]["id"] == 3
        assert lines[2]["result"]["isError"] is False

    @pytest.mark.asyncio
    async def test_stdio_handles_invalid_json(self):
        reg = _make_registry([])
        server = MCPServer(registry=reg)
        stdin = io.StringIO("not valid json\n")
        stdout = io.StringIO()

        await run_stdio(server, stdin=stdin, stdout=stdout)

        lines = [json.loads(ln) for ln in stdout.getvalue().strip().splitlines()]
        assert lines[0]["error"]["code"] == PARSE_ERROR

    @pytest.mark.asyncio
    async def test_stdio_rejects_oversized_line_and_continues(self):
        server = MCPServer(registry=_make_registry([]))
        stdin = io.StringIO(
            ("x" * (MAX_LINE_LENGTH + 1))
            + "\n"
            + json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"})
            + "\n"
        )
        stdout = io.StringIO()

        await run_stdio(server, stdin=stdin, stdout=stdout)

        lines = [json.loads(line) for line in stdout.getvalue().splitlines()]
        assert lines[0]["error"]["code"] == PARSE_ERROR
        assert lines[0]["id"] is None
        assert lines[1]["id"] == 1
        assert lines[1]["result"] == {}

    @pytest.mark.asyncio
    async def test_stdio_accepts_line_at_maximum_length(self):
        server = MCPServer(registry=_make_registry([]))
        request = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"})
        line = request + (" " * (MAX_LINE_LENGTH - len(request) - 1)) + "\n"
        stdout = io.StringIO()

        await run_stdio(server, stdin=io.StringIO(line), stdout=stdout)

        lines = [json.loads(line) for line in stdout.getvalue().splitlines()]
        assert len(lines) == 1
        assert lines[0]["id"] == 1
        assert lines[0]["result"] == {}

    @pytest.mark.asyncio
    async def test_stdio_reads_input_without_blocking_event_loop(self):
        request = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}) + "\n"
        entered_read = threading.Event()
        release_read = threading.Event()
        read_thread: list[int] = []

        class BlockingInput:
            def __iter__(self):
                return self

            def __next__(self):
                line = self.readline()
                if not line:
                    raise StopIteration
                return line

            def readline(self, size: int = -1) -> str:
                if read_thread:
                    return ""
                read_thread.append(threading.get_ident())
                entered_read.set()
                release_read.wait(timeout=0.25)
                return request[:size] if size > 0 else request

        server = MCPServer(registry=_make_registry([]))
        stdout = io.StringIO()
        runner = asyncio.create_task(
            run_stdio(server, stdin=BlockingInput(), stdout=stdout)
        )
        try:
            await asyncio.wait_for(asyncio.to_thread(entered_read.wait), timeout=1)
            assert read_thread[0] != threading.get_ident()
        finally:
            release_read.set()
        await runner

        lines = [json.loads(line) for line in stdout.getvalue().splitlines()]
        assert lines[0]["id"] == 1

    @pytest.mark.asyncio
    async def test_stdio_skips_notifications(self):
        reg = _make_registry([])
        server = MCPServer(registry=reg)
        stdin = io.StringIO(
            json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"})
            + "\n"
            + json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"})
            + "\n"
        )
        stdout = io.StringIO()

        await run_stdio(server, stdin=stdin, stdout=stdout)

        lines = [json.loads(ln) for ln in stdout.getvalue().strip().splitlines()]
        # Only the ping response, not the notification.
        assert len(lines) == 1
        assert lines[0]["id"] == 1

    @pytest.mark.asyncio
    async def test_stdio_on_line_callback(self):
        reg = _make_registry([])
        server = MCPServer(registry=reg)
        stdin = io.StringIO(
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}) + "\n"
        )
        stdout = io.StringIO()
        captured: list[str] = []

        await run_stdio(server, stdin=stdin, stdout=stdout, on_line=captured.append)

        assert len(captured) == 1
        parsed = json.loads(captured[0])
        assert parsed["id"] == 1

    @pytest.mark.asyncio
    async def test_stdio_handles_empty_lines(self):
        reg = _make_registry([])
        server = MCPServer(registry=reg)
        stdin = io.StringIO(
            "\n\n" + json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}) + "\n\n"
        )
        stdout = io.StringIO()

        await run_stdio(server, stdin=stdin, stdout=stdout)

        lines = [json.loads(ln) for ln in stdout.getvalue().strip().splitlines()]
        assert len(lines) == 1


# ══════════════════════════════════════════════════════════════════════════════
# JSON-RPC batches
# ══════════════════════════════════════════════════════════════════════════════


def _ping(i):
    return {"jsonrpc": "2.0", "id": i, "method": "ping"}


class TestBatch:
    def test_sync_batch_returns_responses_in_order(self):
        server = MCPServer(registry=_make_registry([]))
        resp = server.handle_request([_ping(1), _ping(2)])
        assert [r["id"] for r in resp] == [1, 2]
        assert all(r["result"] == {} for r in resp)

    @pytest.mark.asyncio
    async def test_async_batch_omits_notifications(self):
        server = MCPServer(registry=_make_registry([]))
        resp = await server.handle_request_async(
            [_ping(1), {"jsonrpc": "2.0", "method": "notifications/initialized"}]
        )
        assert [r["id"] for r in resp] == [1]

    @pytest.mark.asyncio
    async def test_notification_only_batch_returns_none(self):
        server = MCPServer(registry=_make_registry([]))
        note = {"jsonrpc": "2.0", "method": "notifications/initialized"}
        assert await server.handle_request_async([note]) is None
        assert server.handle_request([note]) is None

    @pytest.mark.asyncio
    async def test_empty_batch_is_invalid_request(self):
        server = MCPServer(registry=_make_registry([]))
        for resp in (server.handle_request([]), await server.handle_request_async([])):
            assert resp["id"] is None
            assert resp["error"]["code"] == INVALID_REQUEST

    @pytest.mark.asyncio
    async def test_batch_size_is_capped(self):
        server = MCPServer(registry=_make_registry([]))
        at_limit = [_ping(i) for i in range(MAX_BATCH_SIZE)]
        assert len(await server.handle_request_async(at_limit)) == MAX_BATCH_SIZE
        over = at_limit + [_ping(MAX_BATCH_SIZE)]
        for resp in (
            server.handle_request(over),
            await server.handle_request_async(over),
        ):
            assert resp["error"]["code"] == INVALID_REQUEST

    @pytest.mark.asyncio
    async def test_invalid_entry_gets_its_own_error(self):
        server = MCPServer(registry=_make_registry([]))
        resp = await server.handle_request_async(
            [_ping(1), {"jsonrpc": "2.0", "id": 2}]
        )
        assert resp[0]["result"] == {}
        assert resp[1]["id"] == 2
        assert resp[1]["error"]["code"] == INVALID_REQUEST

    @pytest.mark.asyncio
    async def test_stdio_writes_batch_response_as_one_array(self):
        server = MCPServer(registry=_make_registry([]))
        stdin = io.StringIO(json.dumps([_ping(1), _ping(2)]) + "\n")
        stdout = io.StringIO()

        await run_stdio(server, stdin=stdin, stdout=stdout)

        lines = stdout.getvalue().strip().splitlines()
        assert len(lines) == 1
        assert [r["id"] for r in json.loads(lines[0])] == [1, 2]
