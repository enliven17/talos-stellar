"""Tests for the SSRF guard — issue #1763.

Validates:
- is_public_url uses loop.getaddrinfo (non-blocking) for hostname resolution.
- is_public_url returns False for private, loopback, and link-local addresses.
- is_public_url returns True for public addresses.
- is_public_url returns False on DNS timeout (asyncio.TimeoutError).
- is_public_url returns False on DNS failure (OSError / NXDOMAIN).
- is_public_url rejects bare IP literals that are private without DNS.
- is_public_url_sync provides a synchronous entry-point with the same semantics.
- browse_page rejects URLs that fail the SSRF guard before calling the browser.

Before this fix ``is_public_url`` called ``socket.getaddrinfo`` directly —
a blocking syscall that stalled the event loop for the full DNS round-trip.
The fix delegates to ``loop.getaddrinfo`` with a bounded timeout.
"""

from __future__ import annotations

import asyncio
import socket
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from talos_agent.security.ssrf import (
    DNS_TIMEOUT_SECONDS,
    _is_private_address,
    is_public_url,
    is_public_url_sync,
)


# ---------------------------------------------------------------------------
# _is_private_address unit tests
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "addr",
    [
        "127.0.0.1",
        "127.255.255.255",
        "10.0.0.1",
        "10.255.255.255",
        "172.16.0.1",
        "172.31.255.255",
        "192.168.0.1",
        "192.168.255.255",
        "169.254.169.254",  # AWS IMDSv1
        "169.254.0.1",
        "::1",
        "fc00::1",
        "fd00::1",
        "fe80::1",
        "0.0.0.0",
        "255.255.255.255",
    ],
)
def test_is_private_address_private(addr: str) -> None:
    assert _is_private_address(addr) is True, f"{addr} should be private"


@pytest.mark.parametrize(
    "addr",
    [
        "8.8.8.8",
        "1.1.1.1",
        "93.184.216.34",   # example.com
        "2606:2800:21f:cb07:6820:80da:af6b:8b2c",  # example.com IPv6
    ],
)
def test_is_private_address_public(addr: str) -> None:
    assert _is_private_address(addr) is False, f"{addr} should be public"


def test_is_private_address_unparseable() -> None:
    # An unparseable value is treated as private (fail-closed).
    assert _is_private_address("not-an-ip") is True


# ---------------------------------------------------------------------------
# is_public_url — event-loop resolver path
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_is_public_url_uses_loop_getaddrinfo() -> None:
    """The async path MUST call loop.getaddrinfo, not socket.getaddrinfo.

    This is the core behavioural requirement of the issue: resolution must not
    block the event loop.  We verify by patching loop.getaddrinfo and
    confirming it is awaited.
    """
    fake_result = [
        (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0))
    ]
    loop = asyncio.get_event_loop()
    with patch.object(loop, "getaddrinfo", new_callable=AsyncMock, return_value=fake_result) as mock_resolve:
        result = await is_public_url("https://example.com")

    mock_resolve.assert_awaited_once()
    assert result is True


@pytest.mark.asyncio
async def test_is_public_url_public_address() -> None:
    """A hostname that resolves to a public IP is allowed."""
    fake_result = [
        (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("8.8.8.8", 0))
    ]
    loop = asyncio.get_event_loop()
    with patch.object(loop, "getaddrinfo", new_callable=AsyncMock, return_value=fake_result):
        result = await is_public_url("https://dns.google")

    assert result is True


@pytest.mark.asyncio
async def test_is_public_url_private_address_blocked() -> None:
    """A hostname that resolves to a private IP is blocked."""
    fake_result = [
        (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("192.168.1.100", 0))
    ]
    loop = asyncio.get_event_loop()
    with patch.object(loop, "getaddrinfo", new_callable=AsyncMock, return_value=fake_result):
        result = await is_public_url("https://intranet.local")

    assert result is False


@pytest.mark.asyncio
async def test_is_public_url_loopback_blocked() -> None:
    """localhost / 127.0.0.1 must always be blocked."""
    fake_result = [
        (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", 0))
    ]
    loop = asyncio.get_event_loop()
    with patch.object(loop, "getaddrinfo", new_callable=AsyncMock, return_value=fake_result):
        result = await is_public_url("http://localhost:8080/admin")

    assert result is False


@pytest.mark.asyncio
async def test_is_public_url_link_local_imds_blocked() -> None:
    """AWS IMDSv1 endpoint (169.254.169.254) must be blocked."""
    fake_result = [
        (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("169.254.169.254", 0))
    ]
    loop = asyncio.get_event_loop()
    with patch.object(loop, "getaddrinfo", new_callable=AsyncMock, return_value=fake_result):
        result = await is_public_url("http://169.254.169.254/latest/meta-data/")

    assert result is False


@pytest.mark.asyncio
async def test_is_public_url_ip_literal_private_blocked_without_dns() -> None:
    """A bare private IP literal must be rejected before any DNS query."""
    loop = asyncio.get_event_loop()
    with patch.object(loop, "getaddrinfo", new_callable=AsyncMock) as mock_resolve:
        result = await is_public_url("http://10.0.0.1/secret")

    # DNS must NOT have been called — the check short-circuits on the literal.
    mock_resolve.assert_not_awaited()
    assert result is False


@pytest.mark.asyncio
async def test_is_public_url_ip_literal_public_allowed_without_dns() -> None:
    """A bare public IP literal must pass without a DNS query."""
    loop = asyncio.get_event_loop()
    with patch.object(loop, "getaddrinfo", new_callable=AsyncMock) as mock_resolve:
        result = await is_public_url("https://1.1.1.1/")

    mock_resolve.assert_not_awaited()
    assert result is True


@pytest.mark.asyncio
async def test_is_public_url_dns_timeout_returns_false() -> None:
    """A DNS timeout within the bounded window returns False (fail-closed)."""
    loop = asyncio.get_event_loop()

    async def _timeout(*_args, **_kwargs):
        raise asyncio.TimeoutError

    with patch.object(loop, "getaddrinfo", side_effect=_timeout):
        result = await is_public_url("https://slow-dns.example.com", timeout=0.001)

    assert result is False


@pytest.mark.asyncio
async def test_is_public_url_dns_failure_returns_false() -> None:
    """An OSError (NXDOMAIN, no connectivity) returns False."""
    loop = asyncio.get_event_loop()

    with patch.object(loop, "getaddrinfo", side_effect=OSError("Name or service not known")):
        result = await is_public_url("https://this-does-not-exist.invalid")

    assert result is False


@pytest.mark.asyncio
async def test_is_public_url_no_hostname_returns_false() -> None:
    """A URL with no parseable hostname is rejected."""
    result = await is_public_url("not-a-url")
    assert result is False


@pytest.mark.asyncio
async def test_is_public_url_empty_results_returns_false() -> None:
    """Empty getaddrinfo results are treated as non-public."""
    loop = asyncio.get_event_loop()
    with patch.object(loop, "getaddrinfo", new_callable=AsyncMock, return_value=[]):
        result = await is_public_url("https://empty.example.com")

    assert result is False


@pytest.mark.asyncio
async def test_is_public_url_multihomed_one_private_blocked() -> None:
    """When a hostname resolves to multiple addresses, any private one blocks."""
    fake_result = [
        (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("8.8.8.8", 0)),
        (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("192.168.1.1", 0)),
    ]
    loop = asyncio.get_event_loop()
    with patch.object(loop, "getaddrinfo", new_callable=AsyncMock, return_value=fake_result):
        result = await is_public_url("https://split-horizon.example.com")

    assert result is False


@pytest.mark.asyncio
async def test_is_public_url_respects_custom_timeout() -> None:
    """The timeout argument is forwarded to asyncio.wait_for."""
    loop = asyncio.get_event_loop()

    async def _slow(*_args, **_kwargs):
        await asyncio.sleep(10)
        return []

    with patch.object(loop, "getaddrinfo", side_effect=_slow):
        result = await is_public_url("https://example.com", timeout=0.01)

    assert result is False


# ---------------------------------------------------------------------------
# is_public_url_sync
# ---------------------------------------------------------------------------


def test_is_public_url_sync_public() -> None:
    """Synchronous wrapper returns True for a public address."""
    with patch(
        "talos_agent.security.ssrf._is_public_url_blocking", return_value=True
    ) as mock_blocking, patch(
        "talos_agent.security.ssrf.asyncio.get_event_loop",
    ) as mock_loop:
        mock_loop.return_value.is_running.return_value = True
        result = is_public_url_sync("https://example.com")

    mock_blocking.assert_called_once_with("https://example.com", timeout=DNS_TIMEOUT_SECONDS)
    assert result is True


def test_is_public_url_sync_private() -> None:
    """Synchronous wrapper returns False for a private address."""
    with patch(
        "talos_agent.security.ssrf._is_public_url_blocking", return_value=False
    ), patch(
        "talos_agent.security.ssrf.asyncio.get_event_loop",
    ) as mock_loop:
        mock_loop.return_value.is_running.return_value = True
        result = is_public_url_sync("http://192.168.0.1/")

    assert result is False


def test_is_public_url_sync_no_running_loop() -> None:
    """When no loop is running, is_public_url_sync runs the coroutine directly."""
    with patch("talos_agent.security.ssrf.asyncio.run", return_value=True) as mock_run, \
         patch("talos_agent.security.ssrf.asyncio.get_event_loop") as mock_loop:
        mock_loop.return_value.is_running.return_value = False
        result = is_public_url_sync("https://example.com")

    mock_run.assert_called_once()
    assert result is True


# ---------------------------------------------------------------------------
# browse_page SSRF integration
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_browse_page_rejects_private_url() -> None:
    """browse_page must return an error dict for a URL that fails the SSRF guard."""
    from talos_agent.tools import browser as browser_mod

    # Inject a fake browser so _browser_safe does not short-circuit.
    fake_browser = MagicMock()
    fake_browser.goto = AsyncMock()
    fake_browser.extract = AsyncMock(return_value={})

    with patch.object(browser_mod, "_browser", fake_browser), \
         patch("talos_agent.tools.browser.is_public_url", new_callable=AsyncMock, return_value=False):
        result = await browser_mod.browse_page("http://192.168.0.1/admin", "get the page")

    assert "error" in result
    assert "not allowed" in result["error"]
    # The browser must never be asked to load a blocked URL.
    fake_browser.goto.assert_not_awaited()


@pytest.mark.asyncio
async def test_browse_page_allows_public_url() -> None:
    """browse_page must proceed normally for a URL that passes the SSRF guard."""
    from talos_agent.tools import browser as browser_mod

    fake_browser = MagicMock()
    fake_browser.goto = AsyncMock()
    fake_browser.extract = AsyncMock(return_value={"title": "Example"})

    with patch.object(browser_mod, "_browser", fake_browser), \
         patch("talos_agent.tools.browser.is_public_url", new_callable=AsyncMock, return_value=True):
        result = await browser_mod.browse_page("https://example.com", "get the title")

    fake_browser.goto.assert_awaited_once_with("https://example.com")
    assert result == {"url": "https://example.com", "data": {"title": "Example"}}
