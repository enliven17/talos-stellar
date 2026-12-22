"""Shared retry helpers for external HTTP and LLM calls.

Transient failures (network timeouts, connection-establishment errors,
429/502/503/504) automatically retry with exponential backoff plus jitter
before propagating. Other transport errors that may occur after request
transmission are not retried because the operation's outcome can be ambiguous.
For 429 and 503 responses that include a valid ``Retry-After`` header
(delay-seconds or HTTP-date), the wait honors the provider's value clamped to
``WAIT_MAX``, falling back to exponential jitter when the header is missing or
malformed.
Without this, every agent cycle pays full price for a single hiccup.

Circuit Breaker Integration
---------------------------
All retry-wrapped calls optionally pass through a per-provider circuit
breaker that stops cascading failures when a provider is degraded.

* Callers may pass ``provider`` to enable circuit-breaker gating.
* When the circuit is OPEN, the request is rejected with
  :class:`CircuitBreakerOpen` *before* any HTTP call is made — no
  network resources are consumed.
* When the circuit is HALF_OPEN, a limited number of probe requests
  are let through to test recovery.
* Successes and failures are recorded on the circuit breaker after
  each request (or after all retry attempts are exhausted).
"""

from __future__ import annotations

import asyncio
import logging
import math
from collections.abc import Awaitable, Callable
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import TypeVar
from urllib.parse import urlsplit

import httpx
from tenacity import (
    AsyncRetrying,
    RetryCallState,
    retry_if_exception,
    stop_after_attempt,
    wait_exponential_jitter,
)

from talos_agent.circuit_breaker import (
    CircuitBreakerOpen,
    ProviderCircuitBreaker,
    cb_registry,
)
from talos_agent.response_bounds import bounded_error_body
from talos_agent.redact import (
    redact_text as _sanitize_response_text,
    redact_value as _strip_control_chars,
)

logger = logging.getLogger(__name__)

RETRYABLE_STATUSES: frozenset[int] = frozenset({429, 502, 503, 504})
RETRY_AFTER_STATUSES: frozenset[int] = frozenset({429, 503})
MAX_ATTEMPTS = 3
WAIT_INITIAL = 1.0
WAIT_MAX = 10.0
LOG_RESPONSE_SUMMARY_MAX_CHARS = 1024

DEFAULT_TOOL_TIMEOUT_SECONDS = 30.0
MAX_TOOL_TIMEOUT_SECONDS = 300.0

T = TypeVar("T")


class RetryableHTTPError(Exception):
    """Wraps a retryable HTTP response so tenacity can drive retries."""

    def __init__(self, response: httpx.Response):
        self.response = response
        self.status_code = response.status_code
        try:
            url = str(response.request.url)
        except RuntimeError:
            url = str(response.url)
        super().__init__(f"HTTP {response.status_code} from {url}")


class ToolTimeoutError(Exception):
    """Raised when a tool call exceeds its execution deadline."""

    def __init__(self, tool_name: str, timeout: float):
        self.tool_name = tool_name
        self.timeout = timeout
        self.timed_out = True
        self.result = {
            "status": "timeout",
            "tool_name": tool_name,
            "timeout_seconds": timeout,
        }
        super().__init__(f"Tool {tool_name!r} timed out after {timeout:g}s")


class ResponseTooLargeError(Exception):
    """Raised when an API response body exceeds the configured size cap.

    Privacy contract: this error never includes the response body, headers,
    or any content from the response.  Only the sanitised URL path, the
    measured byte count, and the configured limit are recorded, so secrets,
    seeds, payment proofs, and sensitive media cannot leak via error logs.
    """

    def __init__(self, url: str, actual_bytes: int, limit_bytes: int) -> None:
        # Store only the path component — host/credentials are stripped.
        try:
            parts = urlsplit(url)
            self.url_path: str = parts.path or url
        except ValueError:
            self.url_path = "<unknown>"
        self.actual_bytes: int = actual_bytes
        self.limit_bytes: int = limit_bytes
        super().__init__(
            f"Response body too large: {actual_bytes} bytes exceeds limit of "
            f"{limit_bytes} bytes (path={self.url_path!r})"
        )


# _sanitize_json_value, _strip_control_chars, and _sanitize_response_text are
# imported from talos_agent.redact above and remain available for callers that
# reference them via this module (backward-compatible aliases).


def _extract_safe_response_summary(response: httpx.Response) -> str | None:
    try:
        body = response.content
    except Exception:
        return None
    if not body:
        return None
    return bounded_error_body(body, LOG_RESPONSE_SUMMARY_MAX_CHARS)


def _extract_safe_exception_summary(exc: BaseException) -> str | None:
    response = getattr(exc, "response", None)
    if isinstance(response, httpx.Response):
        return _extract_safe_response_summary(response)
    body = getattr(exc, "body", None)
    if isinstance(body, str) and body:
        return _sanitize_response_text(body)
    return None


def _is_retryable(exc: BaseException) -> bool:
    if isinstance(
        exc,
        (
            RetryableHTTPError,
            httpx.TimeoutException,
            httpx.ConnectError,
            httpx.ProxyError,
        ),
    ):
        return True
    # openai SDK errors — imported lazily so http.py doesn't hard-require openai.
    try:
        import openai
    except ImportError:
        return False
    if isinstance(exc, (openai.APITimeoutError, openai.APIConnectionError)):
        return True
    if isinstance(exc, openai.APIStatusError):
        status = getattr(exc, "status_code", None)
        return status in RETRYABLE_STATUSES
    return False


def _log_before_sleep(retry_state: RetryCallState) -> None:
    exc = retry_state.outcome.exception() if retry_state.outcome else None
    status = getattr(exc, "status_code", None)
    detail = f"status={status}" if status is not None else type(exc).__name__
    body_summary = _extract_safe_exception_summary(exc)
    next_wait = getattr(retry_state.next_action, "sleep", 0.0) or 0.0
    if body_summary is not None:
        logger.warning(
            "HTTP retry %d/%d (%s) — sleeping %.2fs — response=%s",
            retry_state.attempt_number,
            MAX_ATTEMPTS,
            detail,
            next_wait,
            body_summary,
        )
    else:
        logger.warning(
            "HTTP retry %d/%d (%s) — sleeping %.2fs",
            retry_state.attempt_number,
            MAX_ATTEMPTS,
            detail,
            next_wait,
        )


def parse_retry_after(
    value: str | None,
    *,
    max_wait: float = WAIT_MAX,
    now: datetime | None = None,
) -> float | None:
    """Parse an HTTP ``Retry-After`` header into a clamped wait duration.

    Supports both ``delay-seconds`` (non-negative numeric value) and
    ``HTTP-date`` formats per RFC 9110. Returns ``None`` when the header is
    missing or malformed so callers can fall back to exponential jitter.
    """
    if value is None:
        return None
    raw = value.strip()
    if not raw:
        return None

    try:
        seconds = float(raw)
    except ValueError:
        seconds = None

    if seconds is not None:
        if not math.isfinite(seconds) or seconds < 0:
            return None
        return min(seconds, max_wait)

    try:
        retry_dt = parsedate_to_datetime(raw)
    except (TypeError, ValueError, OverflowError):
        return None
    if retry_dt is None:
        return None
    if retry_dt.tzinfo is None:
        retry_dt = retry_dt.replace(tzinfo=timezone.utc)

    current = now if now is not None else datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)

    delay = (retry_dt - current).total_seconds()
    return max(0.0, min(delay, max_wait))


def _extract_retry_after(
    exc: BaseException | None,
    *,
    max_wait: float = WAIT_MAX,
    now: datetime | None = None,
) -> float | None:
    """Extract a clamped ``Retry-After`` wait from a 429/503 exception."""
    if exc is None:
        return None
    response = getattr(exc, "response", None)
    if response is None:
        return None
    status = getattr(exc, "status_code", None)
    if status is None:
        status = getattr(response, "status_code", None)
    if status not in RETRY_AFTER_STATUSES:
        return None
    headers = getattr(response, "headers", None)
    if headers is None:
        return None
    return parse_retry_after(headers.get("retry-after"), max_wait=max_wait, now=now)


def _wait_retry_after_or_jitter(
    fallback: Callable[[RetryCallState], float] | None = None,
    *,
    max_wait: float = WAIT_MAX,
    now: Callable[[], datetime] | None = None,
) -> Callable[[RetryCallState], float]:
    """Wait using ``Retry-After`` on 429/503, else fall back to jitter."""
    fallback_wait = fallback or wait_exponential_jitter(
        initial=WAIT_INITIAL, max=max_wait
    )

    def _wait(retry_state: RetryCallState) -> float:
        exc = retry_state.outcome.exception() if retry_state.outcome else None
        retry_after = _extract_retry_after(
            exc,
            max_wait=max_wait,
            now=now() if now is not None else None,
        )
        if retry_after is not None:
            return retry_after
        return float(fallback_wait(retry_state))

    return _wait


def _retry_policy() -> AsyncRetrying:
    return AsyncRetrying(
        stop=stop_after_attempt(MAX_ATTEMPTS),
        wait=_wait_retry_after_or_jitter(),
        retry=retry_if_exception(_is_retryable),
        before_sleep=_log_before_sleep,
        reraise=True,
    )


def validate_tool_timeout(timeout: float | None) -> float:
    """Validate a tool timeout against safe bounds."""
    if timeout is None:
        return DEFAULT_TOOL_TIMEOUT_SECONDS
    try:
        parsed = float(timeout)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("tool timeout must be a number") from exc
    if not math.isfinite(parsed) or parsed <= 0:
        raise ValueError("tool timeout must be a positive finite number")
    if parsed > MAX_TOOL_TIMEOUT_SECONDS:
        raise ValueError(
            f"tool timeout cannot exceed {MAX_TOOL_TIMEOUT_SECONDS:g} seconds"
        )
    return parsed


def _record_tool_timeout_metric(tool_name: str, timeout: float) -> None:
    # Keep metrics free of operation args/response bodies.
    logger.warning(
        "Tool execution timeout; tool_name=%s timeout_seconds=%.3f",
        _strip_control_chars(str(tool_name)),
        timeout,
    )


async def call_with_tool_timeout(
    operation: Callable[[], Awaitable[T]],
    *,
    tool_name: str,
    timeout: float | None = None,
) -> T:
    """Run an external tool call under a bounded execution deadline.

    Shared by legacy and routed agent loops; ``asyncio.wait_for`` cancels the
    underlying operation when the deadline elapses and on caller cancellation.
    """
    deadline = validate_tool_timeout(timeout)
    try:
        return await asyncio.wait_for(operation(), timeout=deadline)
    except asyncio.TimeoutError:
        _record_tool_timeout_metric(tool_name, deadline)
        raise ToolTimeoutError(tool_name, deadline) from None


async def request_with_retry(
    send: Callable[[], Awaitable[httpx.Response]],
    provider: str | None = None,
    timeout: float | None = None,
) -> httpx.Response:
    """Execute an httpx call with bounded retries on transient failures.

    Parameters
    ----------
    send:
        Async callable that returns an httpx.Response. Retries timeouts and
        connection-establishment failures, but not transport errors such as
        read/write failures that may follow request transmission.
    provider:
        Optional provider name for circuit-breaker gating (e.g.
        ``"groq"``, ``"talos_web_api"``, ``"discord"``).  When set,
        the circuit breaker is checked *before* each call attempt and
        failures are recorded after exhausting retries.

    Returns
    -------
    httpx.Response from the successful call.

    Raises
    ------
    CircuitBreakerOpen
        If the circuit is OPEN and *provider* was given.
    RetryableHTTPError
        After MAX_ATTEMPTS retryable failures.
    httpx.TimeoutException
        After MAX_ATTEMPTS timeouts.
    httpx.ConnectError or httpx.ProxyError
        After MAX_ATTEMPTS connection-establishment failures.

    Non-retryable responses (including other 4xx/5xx) are returned
    so callers can inspect status_code as before.
    """
    timeout = validate_tool_timeout(timeout)
    breaker: ProviderCircuitBreaker | None = None
    if provider:
        breaker = cb_registry.get(provider)
        if not await breaker.allow_request():
            retry_after = breaker.remaining_cooldown() or 0.0
            raise CircuitBreakerOpen(provider, retry_after)

    async for attempt in _retry_policy():
        with attempt:
            try:
                response = await call_with_tool_timeout(
                    send,
                    tool_name=provider or "http_request",
                    timeout=timeout,
                )
                if response.status_code in RETRYABLE_STATUSES:
                    raise RetryableHTTPError(response)
            except Exception:
                if breaker:
                    await breaker.record_failure()
                raise

            # Success — record on circuit breaker.
            if breaker:
                await breaker.record_success()
            return response

    raise RuntimeError("unreachable: retry loop exited without result")


async def call_with_retry(
    operation: Callable[[], Awaitable[T]],
    provider: str | None = None,
    timeout: float | None = None,
) -> T:
    """Retry an arbitrary awaitable on transient external failures.

    Used for SDK calls (OpenAI/Groq) where the caller doesn't see the
    raw httpx.Response. Retries on timeout and connection-establishment
    errors plus openai SDK exceptions matching {429, 502, 503, 504} or
    connection/timeout.

    Parameters
    ----------
    operation:
        Async callable to retry.
    provider:
        Optional provider name for circuit-breaker gating (e.g.
        ``"groq"``, ``"openai"``).

    Raises
    ------
    CircuitBreakerOpen
        If the circuit is OPEN and *provider* was given.
    """
    timeout = validate_tool_timeout(timeout)
    breaker: ProviderCircuitBreaker | None = None
    if provider:
        breaker = cb_registry.get(provider)
        if not await breaker.allow_request():
            retry_after = breaker.remaining_cooldown() or 0.0
            raise CircuitBreakerOpen(provider, retry_after)

    async for attempt in _retry_policy():
        with attempt:
            try:
                return await call_with_tool_timeout(
                    operation,
                    tool_name=provider or "llm_call",
                    timeout=timeout,
                )
            except Exception:
                if breaker:
                    await breaker.record_failure()
                raise

    raise RuntimeError("unreachable: retry loop exited without result")
