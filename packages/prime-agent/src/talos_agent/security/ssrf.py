"""SSRF guard for outbound URL access in the prime-agent.

Only ``http`` and ``https`` schemes are allowed. Hostnames are resolved via
DNS and rejected when they point at loopback, link-local, private, or
cloud-metadata ranges. IPv4 addresses embedded in IPv6 (IPv4-mapped, 6to4,
and the well-known NAT64 prefix) are checked against the same IPv4 ranges.

Usage::

    from talos_agent.security.ssrf import assert_public_url

    await assert_public_url(url)      # raises BlockedURLError on violation
    # …or check without raising:
    ok, reason = await is_public_url(url)

Environment
-----------
``SSRF_ALLOWED_HOSTS``
    Comma-separated list of hostnames (exact match, case-insensitive) that
    bypass the IP check. Intended for local-development or test overrides
    only (e.g. ``localhost,mock-server``). Never set in production.
"""

from __future__ import annotations

import asyncio
import ipaddress
import os
import socket
from typing import Optional

# ---------------------------------------------------------------------------
# Blocked network ranges — keep in sync with web/src/lib/security/ssrf.ts
# ---------------------------------------------------------------------------
_BLOCKED_NETWORKS: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = [
    # Loopback
    ipaddress.IPv4Network("127.0.0.0/8"),
    ipaddress.IPv6Network("::1/128"),
    # Unspecified
    ipaddress.IPv4Network("0.0.0.0/8"),
    # Private (RFC 1918)
    ipaddress.IPv4Network("10.0.0.0/8"),
    ipaddress.IPv4Network("172.16.0.0/12"),
    ipaddress.IPv4Network("192.168.0.0/16"),
    # Link-local / APIPA
    ipaddress.IPv4Network("169.254.0.0/16"),
    ipaddress.IPv6Network("fe80::/10"),
    # Unique local (ULA)
    ipaddress.IPv6Network("fc00::/7"),
    # Cloud-provider metadata endpoints
    ipaddress.IPv4Network("100.64.0.0/10"),  # CGNAT / AWS metadata
]

_ALLOWED_SCHEMES = {"http", "https"}

#: Upper bound for one async DNS lookup; a timeout blocks the URL (fails closed).
DNS_TIMEOUT_SECONDS = 5.0

# Optional allowlist for dev/test (never populated in production).
_SSRF_ALLOWED_HOSTS: frozenset[str] = frozenset(
    h.strip().lower()
    for h in os.getenv("SSRF_ALLOWED_HOSTS", "").split(",")
    if h.strip()
)


class BlockedURLError(ValueError):
    """Raised when a URL is blocked by the SSRF guard."""

    def __init__(self, message: str, url: str = "") -> None:
        super().__init__(message)
        self.url = url
        self.reason = message


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


def _is_blocked_ip(addr: str) -> bool:
    """Return True if *addr*, including any embedded IPv4 address, is blocked."""
    try:
        ip = ipaddress.ip_address(addr)
    except ValueError:
        # Not a valid IP — treat as blocked to be safe.
        return True

    if any(ip in net for net in _BLOCKED_NETWORKS):
        return True

    if not isinstance(ip, ipaddress.IPv6Address):
        return False

    # IPv4-mapped addresses preserve IPv4 in the low 32 bits.
    embedded_ipv4 = ip.ipv4_mapped

    # 6to4 stores IPv4 in bits 16..47 (RFC 3056).
    if ip in ipaddress.IPv6Network("2002::/16"):
        embedded_ipv4 = ipaddress.IPv4Address(int(ip) >> 80 & 0xFFFFFFFF)
    # The well-known NAT64 prefix stores IPv4 in the low 32 bits (RFC 6052).
    elif ip in ipaddress.IPv6Network("64:ff9b::/96"):
        embedded_ipv4 = ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)

    return embedded_ipv4 is not None and any(
        embedded_ipv4 in net
        for net in _BLOCKED_NETWORKS
        if isinstance(net, ipaddress.IPv4Network)
    )


def _resolve_addresses(hostname: str) -> list[str]:
    """Synchronously resolve *hostname* to a list of IP address strings.

    Uses :func:`socket.getaddrinfo` so both A and AAAA records are returned.
    Raises :class:`BlockedURLError` if DNS resolution fails.
    """
    try:
        infos = socket.getaddrinfo(hostname, None, proto=socket.IPPROTO_TCP)
        return [info[4][0] for info in infos]
    except socket.gaierror as exc:
        raise BlockedURLError(f"DNS resolution failed for '{hostname}': {exc}")


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def _precheck(url: str) -> tuple[Optional[tuple[bool, Optional[str]]], str]:
    """Run the checks that need no DNS.

    Returns ``(decision, hostname)``. ``decision`` is final when not ``None``;
    otherwise *hostname* must be resolved and passed to :func:`_check_addresses`.
    """
    # ── 1. Parse URL ────────────────────────────────────────────────────────
    try:
        from urllib.parse import urlparse

        parsed = urlparse(url)
    except Exception as exc:
        return (False, f"URL parse error: {exc}"), ""

    # ── 2. Scheme check ─────────────────────────────────────────────────────
    scheme = (parsed.scheme or "").lower()
    if scheme not in _ALLOWED_SCHEMES:
        return (
            False,
            f"Scheme '{scheme}' is not allowed; only http and https are permitted",
        ), ""

    hostname = parsed.hostname or ""
    if not hostname:
        return (False, "URL has no hostname"), ""

    # ── 3. Allowlist bypass (dev/test only) ─────────────────────────────────
    if hostname.lower() in _SSRF_ALLOWED_HOSTS:
        return (True, None), hostname

    # ── 4. Direct IP literal check ──────────────────────────────────────────
    try:
        _ = ipaddress.ip_address(hostname)
        # It's an IP literal — check it directly without DNS.
        if _is_blocked_ip(hostname):
            return (
                False,
                f"IP address '{hostname}' is in a restricted range",
            ), hostname
        return (True, None), hostname
    except ValueError:
        pass  # Not an IP literal; proceed to DNS resolution.

    return None, hostname


def _check_addresses(hostname: str, addresses: list[str]) -> tuple[bool, Optional[str]]:
    """Block when there are no addresses or any is in a restricted range."""
    if not addresses:
        return False, f"DNS resolution for '{hostname}' returned no addresses"
    for addr in addresses:
        if _is_blocked_ip(addr):
            return False, (
                f"Hostname '{hostname}' resolves to '{addr}' which is in a restricted range"
            )
    return True, None


def is_public_url_sync(url: str) -> tuple[bool, Optional[str]]:
    """Synchronous variant of :func:`is_public_url`.

    Returns ``(True, None)`` when *url* is allowed, or
    ``(False, reason_string)`` when it is blocked. DNS resolution blocks the
    calling thread; async callers should use :func:`is_public_url`.
    """
    decision, hostname = _precheck(url)
    if decision is not None:
        return decision

    # ── 5. DNS resolution check ─────────────────────────────────────────────
    try:
        addresses = _resolve_addresses(hostname)
    except BlockedURLError as exc:
        return False, str(exc)
    return _check_addresses(hostname, addresses)


async def _resolve_addresses_async(hostname: str, timeout: float) -> list[str]:
    """Resolve *hostname* through the running loop's resolver within *timeout*.

    Raises :class:`BlockedURLError` on DNS failure or timeout.
    """
    loop = asyncio.get_running_loop()
    try:
        infos = await asyncio.wait_for(
            loop.getaddrinfo(hostname, None, proto=socket.IPPROTO_TCP), timeout
        )
    except asyncio.TimeoutError:
        raise BlockedURLError(
            f"DNS resolution for '{hostname}' timed out after {timeout}s"
        ) from None
    except (socket.gaierror, OSError) as exc:
        raise BlockedURLError(f"DNS resolution failed for '{hostname}': {exc}")
    return [info[4][0] for info in infos]


async def is_public_url(
    url: str, *, timeout: float = DNS_TIMEOUT_SECONDS
) -> tuple[bool, Optional[str]]:
    """Async URL guard that does not block the event loop.

    Applies the same checks as :func:`is_public_url_sync`, but resolves the
    hostname through the running loop's resolver, bounded by *timeout*
    seconds. A DNS failure or timeout blocks the URL. Returns ``(True, None)``
    when *url* is safe, or ``(False, reason)`` when blocked.
    """
    decision, hostname = _precheck(url)
    if decision is not None:
        return decision

    try:
        addresses = await _resolve_addresses_async(hostname, timeout)
    except BlockedURLError as exc:
        return False, str(exc)
    return _check_addresses(hostname, addresses)


async def assert_public_url(url: str) -> None:
    """Raise :class:`BlockedURLError` if *url* must not be loaded.

    This is the primary entry point for browser/HTTP tools.

    :raises BlockedURLError: when the URL scheme is disallowed, the hostname
        resolves to a private/loopback/metadata IP, or DNS resolution fails.
    """
    allowed, reason = await is_public_url(url)
    if not allowed:
        raise BlockedURLError(reason or "URL is blocked", url=url)
