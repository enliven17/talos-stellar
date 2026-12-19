"""MCP server — JSON-RPC 2.0 stdio transport over an allowlisted tool subset.

The server exposes a curated set of agent tools over JSON-RPC 2.0 (stdio).
It supports both single requests and batch requests as specified in the
JSON-RPC 2.0 specification (https://www.jsonrpc.org/specification#batch).

Batch semantics
---------------
* A batch is a JSON array of one or more request objects.
* An empty array ``[]`` is an invalid request (error -32600).
* Notifications (requests without an ``id``) are processed but produce no
  response entry — only requests with an ``id`` contribute to the response
  array.
* A batch that contains only notifications returns no output (silent success).
* Batch size is capped at ``MAX_BATCH_SIZE`` (default 20). Requests beyond
  that limit receive a single error response with code -32600.

Sync vs async
-------------
``handle_request`` is the synchronous entry point (used by stdio stdio loop
and direct callers).  ``handle_request_async`` is the coroutine version that
dispatches tool calls concurrently within a batch.  Both understand arrays and
objects at the top level, so the batch fix applies to both paths.
"""

from __future__ import annotations

import asyncio
import json
import logging
import sys
from typing import Any

logger = logging.getLogger(__name__)

# ── Constants ────────────────────────────────────────────────────────────────

JSONRPC_VERSION = "2.0"

# JSON-RPC 2.0 error codes
ERR_PARSE_ERROR = -32700
ERR_INVALID_REQUEST = -32600
ERR_METHOD_NOT_FOUND = -32601
ERR_INVALID_PARAMS = -32602
ERR_INTERNAL_ERROR = -32603

#: Maximum number of requests in a single batch.  Protects against
#: resource exhaustion from oversized batches sent over stdio.
MAX_BATCH_SIZE = 20

# ── Allowlisted tools ────────────────────────────────────────────────────────

#: The subset of registered tools exposed through the MCP server.  Callers
#: that ask for a tool not in this set receive a method-not-found error.
_ALLOWLISTED_TOOLS: frozenset[str] = frozenset(
    {
        "search_web",
        "read_url",
        "post_x",
        "send_discord_message",
        "send_telegram_message",
        "get_stellar_balance",
        "send_usdc",
        "get_pending_approvals",
        "request_approval",
        "get_playbook",
        "list_tools",
    }
)


# ── Response helpers ─────────────────────────────────────────────────────────


def _error_response(
    request_id: Any,
    code: int,
    message: str,
    data: Any = None,
) -> dict[str, Any]:
    """Build a JSON-RPC 2.0 error response object."""
    error: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        error["data"] = data
    return {"jsonrpc": JSONRPC_VERSION, "id": request_id, "error": error}


def _success_response(request_id: Any, result: Any) -> dict[str, Any]:
    """Build a JSON-RPC 2.0 success response object."""
    return {"jsonrpc": JSONRPC_VERSION, "id": request_id, "result": result}


# ── Single-request dispatch ──────────────────────────────────────────────────


def _dispatch_single_sync(
    req: Any,
    tool_registry: Any,
) -> dict[str, Any] | None:
    """Validate and dispatch one request object synchronously.

    Returns ``None`` for valid notifications (no ``id``), so the caller can
    omit them from batch responses.  Returns an error response dict for
    invalid requests (even when they have no ``id``), because the spec
    requires that parse/invalid-request errors are always returned.
    """
    if not isinstance(req, dict):
        return _error_response(None, ERR_INVALID_REQUEST, "Request must be an object")

    request_id = req.get("id")  # None for notifications
    is_notification = "id" not in req

    if req.get("jsonrpc") != JSONRPC_VERSION:
        return _error_response(request_id, ERR_INVALID_REQUEST, "Invalid JSON-RPC version")

    method = req.get("method")
    if not isinstance(method, str) or not method:
        return _error_response(request_id, ERR_INVALID_REQUEST, "Method must be a non-empty string")

    params = req.get("params", {})
    if not isinstance(params, dict):
        return _error_response(request_id, ERR_INVALID_PARAMS, "params must be an object")

    # Allowlist check
    if method not in _ALLOWLISTED_TOOLS:
        if is_notification:
            return None
        return _error_response(request_id, ERR_METHOD_NOT_FOUND, f"Method not found: {method}")

    # Execute
    try:
        result = asyncio.get_event_loop().run_until_complete(
            tool_registry.execute(method, params)
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception("Tool execution failed for method=%s", method)
        if is_notification:
            return None
        return _error_response(request_id, ERR_INTERNAL_ERROR, str(exc))

    if is_notification:
        return None
    return _success_response(request_id, result)


async def _dispatch_single_async(
    req: Any,
    tool_registry: Any,
) -> dict[str, Any] | None:
    """Async counterpart to ``_dispatch_single_sync``."""
    if not isinstance(req, dict):
        return _error_response(None, ERR_INVALID_REQUEST, "Request must be an object")

    request_id = req.get("id")
    is_notification = "id" not in req

    if req.get("jsonrpc") != JSONRPC_VERSION:
        return _error_response(request_id, ERR_INVALID_REQUEST, "Invalid JSON-RPC version")

    method = req.get("method")
    if not isinstance(method, str) or not method:
        return _error_response(request_id, ERR_INVALID_REQUEST, "Method must be a non-empty string")

    params = req.get("params", {})
    if not isinstance(params, dict):
        return _error_response(request_id, ERR_INVALID_PARAMS, "params must be an object")

    if method not in _ALLOWLISTED_TOOLS:
        if is_notification:
            return None
        return _error_response(request_id, ERR_METHOD_NOT_FOUND, f"Method not found: {method}")

    try:
        result = await tool_registry.execute(method, params)
    except Exception as exc:  # noqa: BLE001
        logger.exception("Tool execution failed for method=%s", method)
        if is_notification:
            return None
        return _error_response(request_id, ERR_INTERNAL_ERROR, str(exc))

    if is_notification:
        return None
    return _success_response(request_id, result)


# ── Public API ───────────────────────────────────────────────────────────────


def handle_request(raw: Any, tool_registry: Any) -> Any:
    """Dispatch a decoded JSON-RPC payload (sync).

    ``raw`` must already be a parsed Python object (dict or list), not a JSON
    string.  The caller is responsible for JSON decoding and for writing the
    returned value back to the transport.

    Returns:
        A response dict for single requests, a list of response dicts for
        batches (omitting notification-only batches which return ``None``),
        or an error dict for top-level protocol violations.
    """
    # ── Batch ───────────────────────────────────────────────────────────────
    if isinstance(raw, list):
        if len(raw) == 0:
            return _error_response(
                None,
                ERR_INVALID_REQUEST,
                "Invalid Request: batch must not be empty",
            )
        if len(raw) > MAX_BATCH_SIZE:
            return _error_response(
                None,
                ERR_INVALID_REQUEST,
                f"Invalid Request: batch size {len(raw)} exceeds limit {MAX_BATCH_SIZE}",
            )
        responses: list[dict[str, Any]] = []
        for req in raw:
            resp = _dispatch_single_sync(req, tool_registry)
            if resp is not None:
                responses.append(resp)
        # A batch of only notifications produces no output per spec.
        return responses if responses else None

    # ── Single request / object ─────────────────────────────────────────────
    if not isinstance(raw, dict):
        return _error_response(
            None,
            ERR_INVALID_REQUEST,
            "Invalid Request: top-level value must be an object or array",
        )
    return _dispatch_single_sync(raw, tool_registry)


async def handle_request_async(raw: Any, tool_registry: Any) -> Any:
    """Dispatch a decoded JSON-RPC payload (async, concurrent batch execution).

    Identical contract to ``handle_request`` but runs batch items concurrently
    with ``asyncio.gather`` instead of sequentially.  Use this inside an
    already-running event loop.
    """
    # ── Batch ───────────────────────────────────────────────────────────────
    if isinstance(raw, list):
        if len(raw) == 0:
            return _error_response(
                None,
                ERR_INVALID_REQUEST,
                "Invalid Request: batch must not be empty",
            )
        if len(raw) > MAX_BATCH_SIZE:
            return _error_response(
                None,
                ERR_INVALID_REQUEST,
                f"Invalid Request: batch size {len(raw)} exceeds limit {MAX_BATCH_SIZE}",
            )
        results = await asyncio.gather(
            *(_dispatch_single_async(req, tool_registry) for req in raw),
            return_exceptions=False,
        )
        responses = [r for r in results if r is not None]
        return responses if responses else None

    # ── Single request / object ─────────────────────────────────────────────
    if not isinstance(raw, dict):
        return _error_response(
            None,
            ERR_INVALID_REQUEST,
            "Invalid Request: top-level value must be an object or array",
        )
    return await _dispatch_single_async(raw, tool_registry)


# ── Stdio loop ───────────────────────────────────────────────────────────────


def run_stdio_loop(tool_registry: Any) -> None:
    """Read newline-delimited JSON-RPC messages from stdin and write responses to stdout.

    Each input line is one complete JSON-RPC message (single request, batch,
    or notification).  Responses are written as single-line JSON followed by a
    newline.  Notifications and notification-only batches produce no output.

    The loop exits cleanly on EOF (Ctrl-D / closed stdin) or ``KeyboardInterrupt``.
    """
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            payload = json.loads(line)
        except json.JSONDecodeError as exc:
            response = _error_response(None, ERR_PARSE_ERROR, f"Parse error: {exc}")
            sys.stdout.write(json.dumps(response) + "\n")
            sys.stdout.flush()
            continue

        response = handle_request(payload, tool_registry)
        if response is not None:
            sys.stdout.write(json.dumps(response) + "\n")
            sys.stdout.flush()
