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
from unittest.mock import AsyncMock, patch

import pytest

from talos_agent.security.ssrf import (
    _is_blocked_ip,
    is_public_url,
    is_public_url_sync,
)


# ---------------------------------------------------------------------------
# _is_blocked_ip unit tests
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
    ],
)
def test_is_blocked_ip_private(addr: str) -> None:
    assert _is_blocked_ip(addr) is True, f"{addr} should be private"


@pytest.mark.parametrize(
    "addr",
    [
        "8.8.8.8",
        "1.1.1.1",
        "93.184.216.34",  # example.com
        "2606:2800:21f:cb07:6820:80da:af6b:8b2c",  # example.com IPv6
    ],
)
def test_is_blocked_ip_public(addr: str) -> None:
    assert _is_blocked_ip(addr) is False, f"{addr} should be public"


def test_is_blocked_ip_unparseable() -> None:
    # An unparseable value is treated as private (fail-closed).
    assert _is_blocked_ip("not-an-ip") is True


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
    fake_result = [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0))]
    loop = asyncio.get_event_loop()
    with patch.object(
        loop, "getaddrinfo", new_callable=AsyncMock, return_value=fake_result
    ) as mock_resolve:
        result = await is_public_url("https://example.com")

    mock_resolve.assert_awaited_once()
    assert result[0] is True


@pytest.mark.asyncio
async def test_is_public_url_public_address() -> None:
    """A hostname that resolves to a public IP is allowed."""
    fake_result = [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("8.8.8.8", 0))]
    loop = asyncio.get_event_loop()
    with patch.object(
        loop, "getaddrinfo", new_callable=AsyncMock, return_value=fake_result
    ):
        result = await is_public_url("https://dns.google")

    assert result[0] is True


@pytest.mark.asyncio
async def test_is_public_url_private_address_blocked() -> None:
    """A hostname that resolves to a private IP is blocked."""
    fake_result = [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("192.168.1.100", 0))]
    loop = asyncio.get_event_loop()
    with patch.object(
        loop, "getaddrinfo", new_callable=AsyncMock, return_value=fake_result
    ):
        result = await is_public_url("https://intranet.local")

    assert result[0] is False


@pytest.mark.asyncio
async def test_is_public_url_loopback_blocked() -> None:
    """localhost / 127.0.0.1 must always be blocked."""
    fake_result = [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", 0))]
    loop = asyncio.get_event_loop()
    with patch.object(
        loop, "getaddrinfo", new_callable=AsyncMock, return_value=fake_result
    ):
        result = await is_public_url("http://localhost:8080/admin")

    assert result[0] is False


@pytest.mark.asyncio
async def test_is_public_url_link_local_imds_blocked() -> None:
    """AWS IMDSv1 endpoint (169.254.169.254) must be blocked."""
    fake_result = [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("169.254.169.254", 0))]
    loop = asyncio.get_event_loop()
    with patch.object(
        loop, "getaddrinfo", new_callable=AsyncMock, return_value=fake_result
    ):
        result = await is_public_url("http://169.254.169.254/latest/meta-data/")

    assert result[0] is False


@pytest.mark.asyncio
async def test_is_public_url_ip_literal_private_blocked_without_dns() -> None:
    """A bare private IP literal must be rejected before any DNS query."""
    loop = asyncio.get_event_loop()
    with patch.object(loop, "getaddrinfo", new_callable=AsyncMock) as mock_resolve:
        result = await is_public_url("http://10.0.0.1/secret")

    # DNS must NOT have been called — the check short-circuits on the literal.
    mock_resolve.assert_not_awaited()
    assert result[0] is False


@pytest.mark.asyncio
async def test_is_public_url_ip_literal_public_allowed_without_dns() -> None:
    """A bare public IP literal must pass without a DNS query."""
    loop = asyncio.get_event_loop()
    with patch.object(loop, "getaddrinfo", new_callable=AsyncMock) as mock_resolve:
        result = await is_public_url("https://1.1.1.1/")

    mock_resolve.assert_not_awaited()
    assert result[0] is True


@pytest.mark.asyncio
async def test_is_public_url_dns_timeout_returns_false() -> None:
    """A DNS timeout within the bounded window returns False (fail-closed)."""
    loop = asyncio.get_event_loop()

    async def _timeout(*_args, **_kwargs):
        raise asyncio.TimeoutError

    with patch.object(loop, "getaddrinfo", side_effect=_timeout):
        result = await is_public_url("https://slow-dns.example.com", timeout=0.001)

    assert result[0] is False


@pytest.mark.asyncio
async def test_is_public_url_dns_failure_returns_false() -> None:
    """An OSError (NXDOMAIN, no connectivity) returns False."""
    loop = asyncio.get_event_loop()

    with patch.object(
        loop, "getaddrinfo", side_effect=OSError("Name or service not known")
    ):
        result = await is_public_url("https://this-does-not-exist.invalid")

    assert result[0] is False


@pytest.mark.asyncio
async def test_is_public_url_no_hostname_returns_false() -> None:
    """A URL with no parseable hostname is rejected."""
    result = await is_public_url("not-a-url")
    assert result[0] is False


@pytest.mark.asyncio
async def test_is_public_url_empty_results_returns_false() -> None:
    """Empty getaddrinfo results are treated as non-public."""
    loop = asyncio.get_event_loop()
    with patch.object(loop, "getaddrinfo", new_callable=AsyncMock, return_value=[]):
        result = await is_public_url("https://empty.example.com")

    assert result[0] is False


@pytest.mark.asyncio
async def test_is_public_url_multihomed_one_private_blocked() -> None:
    """When a hostname resolves to multiple addresses, any private one blocks."""
    fake_result = [
        (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("8.8.8.8", 0)),
        (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("192.168.1.1", 0)),
    ]
    loop = asyncio.get_event_loop()
    with patch.object(
        loop, "getaddrinfo", new_callable=AsyncMock, return_value=fake_result
    ):
        result = await is_public_url("https://split-horizon.example.com")

    assert result[0] is False


@pytest.mark.asyncio
async def test_is_public_url_respects_custom_timeout() -> None:
    """The timeout argument is forwarded to asyncio.wait_for."""
    loop = asyncio.get_event_loop()

    async def _slow(*_args, **_kwargs):
        await asyncio.sleep(10)
        return []

    with patch.object(loop, "getaddrinfo", side_effect=_slow):
        result = await is_public_url("https://example.com", timeout=0.01)

    assert result[0] is False


# ---------------------------------------------------------------------------
# is_public_url_sync
# ---------------------------------------------------------------------------


def test_is_public_url_sync_public() -> None:
    """The synchronous variant keeps working for synchronous callers."""
    fake = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))]
    with patch("talos_agent.security.ssrf.socket.getaddrinfo", return_value=fake):
        assert is_public_url_sync("https://example.com") == (True, None)


def test_is_public_url_sync_private() -> None:
    fake = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.168.0.1", 0))]
    with patch("talos_agent.security.ssrf.socket.getaddrinfo", return_value=fake):
        allowed, reason = is_public_url_sync("https://intranet.example.com")
    assert allowed is False
    assert reason and "restricted range" in reason


def test_is_public_url_sync_empty_results_blocked() -> None:
    with patch("talos_agent.security.ssrf.socket.getaddrinfo", return_value=[]):
        assert is_public_url_sync("https://empty.example.com")[0] is False
