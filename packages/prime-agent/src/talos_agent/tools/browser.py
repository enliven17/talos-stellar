"""Browser tools — Stagehand-powered GTM actions on local Chrome."""

from __future__ import annotations

import asyncio
import functools
import inspect
from typing import TYPE_CHECKING, Any, Callable

from rich.console import Console

from talos_agent.security.ssrf import BlockedURLError, assert_public_url
from talos_agent.tools import context as _context
from talos_agent.tools.registry import tool

if TYPE_CHECKING:
    from talos_agent.adapters.registry import AdapterRegistry
    from talos_agent.browser.session import BrowserSession
    from talos_agent.config import Settings

console = Console()

# Injected by registry.build_all_tools
_browser: BrowserSession = None  # type: ignore[assignment]
_settings: Settings = None  # type: ignore[assignment]
_adapter_registry: AdapterRegistry = None  # type: ignore[assignment]


def _deps():
    """This agent's dependencies: the bound ToolContext, else this module's globals."""
    return _context.resolve(globals())


BROWSER_TIMEOUT = 90  # seconds per browser action

# Bound how long cancellation cleanup may block before giving up.
_CLEANUP_TIMEOUT_SECONDS = 5.0


def _reset_adapter_session_state() -> int:
    """Clear session-dependent adapter flags after browser teardown.

    Returns the number of adapters whose login/session flags were reset.
    """
    reset = 0
    if _deps().adapter_registry is None:
        return reset

    adapters = []
    raw = getattr(_deps().adapter_registry, "_adapters", None)
    if isinstance(raw, dict):
        adapters = list(raw.values())
    else:
        try:
            for name in _deps().adapter_registry.available_channels():
                adapter = _deps().adapter_registry.get(name)
                if adapter is not None:
                    adapters.append(adapter)
        except Exception:
            try:
                x_adapter = _deps().adapter_registry.get("X")
            except Exception:
                x_adapter = None
            if x_adapter is not None:
                adapters = [x_adapter]

    for adapter in adapters:
        if hasattr(adapter, "_logged_in"):
            adapter._logged_in = False
            reset += 1
    return reset


async def cleanup_browser_sessions_on_cancellation() -> dict:
    """Clean up the injected browser session when work is cancelled.

    Idempotent: safe when the browser was never started, already closed, or
    Stagehand fails during teardown. Never logs secrets or session payloads.
    """

    deps = _deps()
    browser = deps.browser
    if browser is None:
        reset = _reset_adapter_session_state()
        return {
            "status": "noop",
            "reason": "no_browser_session",
            "adapters_reset": reset,
        }

    close_result: dict = {"status": "unknown"}
    try:
        cleanup = getattr(browser, "cleanup_on_cancellation", None)
        if cleanup is not None:
            close_result = await asyncio.wait_for(
                cleanup(), timeout=_CLEANUP_TIMEOUT_SECONDS
            )
        else:
            close_result = await asyncio.wait_for(
                browser.close(), timeout=_CLEANUP_TIMEOUT_SECONDS
            )
            if not isinstance(close_result, dict):
                close_result = {"status": "closed"}
    except asyncio.TimeoutError:
        close_result = {
            "status": "timeout",
            "error_type": "TimeoutError",
            "timeout_seconds": _CLEANUP_TIMEOUT_SECONDS,
        }
        # Force local closed flag so callers treat the handle as dead.
        try:
            browser._closed = True
            browser._session_id = ""
        except Exception:
            pass
    except Exception as exc:
        close_result = {
            "status": "error",
            "error_type": type(exc).__name__,
        }
        try:
            browser._closed = True
            browser._session_id = ""
        except Exception:
            pass

    deps.browser = None
    reset = _reset_adapter_session_state()
    console.print("[yellow]Browser session cleaned up after cancellation.[/yellow]")
    return {
        "status": "cleaned",
        "close": close_result,
        "adapters_reset": reset,
    }


def _browser_safe(fn: Callable) -> Callable:
    """Wrap a browser tool with timeout, error handling, and auto-reconnect."""

    @functools.wraps(fn)
    async def wrapper(*args: Any, **kwargs: Any) -> dict:
        if _deps().browser is None:
            return {"error": "Browser session not initialized"}
        try:
            return await asyncio.wait_for(fn(*args, **kwargs), timeout=BROWSER_TIMEOUT)
        except asyncio.TimeoutError:
            return {"error": f"Browser action timed out after {BROWSER_TIMEOUT}s"}
        except Exception as e:
            err_name = type(e).__name__
            if (
                "session" in str(e).lower()
                or "closed" in str(e).lower()
                or "500" in str(e)
            ):
                try:
                    # Reset session-dependent state on all adapters that track login
                    if _deps().adapter_registry:
                        x_adapter = _deps().adapter_registry.get("X")
                        if x_adapter and hasattr(x_adapter, "_logged_in"):
                            x_adapter._logged_in = False
                    await _deps().browser.reconnect()
                    return await asyncio.wait_for(
                        fn(*args, **kwargs), timeout=BROWSER_TIMEOUT
                    )
                except Exception as retry_err:
                    return {
                        "error": f"Browser reconnect failed: {type(retry_err).__name__}: {retry_err}"
                    }
            return {"error": f"Browser error ({err_name}): {e}"}

    return wrapper


async def _dismiss_cookie_banner() -> None:
    """Dismiss a generic cookie consent banner (Google, etc.)."""
    try:
        await _deps().browser.act(
            "Click the 'Accept all cookies' button at the bottom of the page. "
            "It is a dark button with white text that says 'Accept all cookies'."
        )
        await asyncio.sleep(2)
    except Exception:
        pass


# ── General browser tools ────────────────────────────────────────────────────


@tool("search_web", "Search Google and return top results for market research")
@_browser_safe
async def search_web(query: str) -> dict:
    import urllib.parse

    search_url = (
        f"https://www.google.com/search?q={urllib.parse.quote_plus(query)}&hl=en"
    )
    await _deps().browser.goto(search_url)
    await asyncio.sleep(3)
    await _dismiss_cookie_banner()
    results = await _deps().browser.extract(
        "Extract the title, URL, and summary snippet of the top 5 search results",
    )
    return {"query": query, "results": results}


async def _current_browser_url(browser: Any) -> str:
    """Return the browser's current page URL, or "" if it is unavailable."""
    get_url = getattr(browser, "url", None)
    if get_url is None:
        return ""
    try:
        final_url = get_url()
        if inspect.isawaitable(final_url):
            final_url = await final_url
    except Exception:
        return ""
    if isinstance(final_url, str) and final_url.strip():
        return final_url
    return ""


@tool(
    "browse_page",
    "Visit a public URL and extract information based on instructions; "
    "rejects private/internal addresses before and after redirects",
)
@_browser_safe
async def browse_page(url: str, instruction: str) -> dict:
    try:
        await assert_public_url(url)
    except BlockedURLError as exc:
        return {"error": "blocked_url", "reason": str(exc), "url": url}

    browser = _deps().browser
    await browser.goto(url)
    final_url = await _current_browser_url(browser)
    if not final_url:
        return {
            "error": "blocked_url",
            "reason": "Final browser URL could not be determined; refusing to extract",
            "url": url,
        }
    try:
        await assert_public_url(final_url)
    except BlockedURLError as exc:
        return {"error": "blocked_url", "reason": str(exc), "url": final_url}

    data = await browser.extract(instruction)
    return {"url": url, "data": data}


# ── Legacy X (Twitter) tools — delegate to XAdapter ─────────────────────────
# These exist for backward compatibility with prompts that reference X-specific
# tool names. New code should use publish_content / get_publishing_channels.


@tool(
    "post_to_x",
    "Post a tweet on X (Twitter). Content MUST be under 280 characters, plain text only.",
)
@_browser_safe
async def post_to_x(content: str) -> dict:
    adapter = _deps().adapter_registry.get("X") if _deps().adapter_registry else None
    if not adapter:
        return {"error": "X adapter not configured"}
    result = await adapter.post(content)
    return result.to_dict()


@tool("check_x_mentions", "Check X notifications/mentions and return unread items")
@_browser_safe
async def check_x_mentions() -> dict:
    adapter = _deps().adapter_registry.get("X") if _deps().adapter_registry else None
    if not adapter:
        return {"error": "X adapter not configured"}
    mentions = await adapter.get_mentions()
    return {"mentions": mentions}


@tool("reply_on_x", "Reply to a specific tweet on X")
@_browser_safe
async def reply_on_x(tweet_url: str, content: str) -> dict:
    adapter = _deps().adapter_registry.get("X") if _deps().adapter_registry else None
    if not adapter:
        return {"error": "X adapter not configured"}
    result = await adapter.reply(tweet_url, content)
    return result.to_dict()


@tool("search_x", "Search X for keywords and extract relevant posts")
@_browser_safe
async def search_x(query: str) -> dict:
    adapter = _deps().adapter_registry.get("X") if _deps().adapter_registry else None
    if not adapter:
        return {"error": "X adapter not configured"}
    results = await adapter.search(query)
    return {"query": query, "results": results}


@tool(
    "check_post_performance",
    "Check engagement metrics (likes, reposts, replies, impressions) for a recently posted tweet. "
    "Navigates to the user's profile and extracts metrics for the matching post.",
)
@_browser_safe
async def check_post_performance(content_snippet: str) -> dict:
    adapter = _deps().adapter_registry.get("X") if _deps().adapter_registry else None
    if not adapter:
        return {"error": "X adapter not configured"}
    return await adapter.get_post_performance(content_snippet)


@tool(
    "get_profile_stats",
    "Get current X profile stats: follower count, following count, total posts.",
)
@_browser_safe
async def get_profile_stats() -> dict:
    adapter = _deps().adapter_registry.get("X") if _deps().adapter_registry else None
    if not adapter:
        return {"error": "X adapter not configured"}
    return await adapter.get_profile_stats()
