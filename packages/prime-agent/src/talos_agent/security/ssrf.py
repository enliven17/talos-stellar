"""SSRF guard — validate that a URL resolves to a publicly routable address.

The key design constraint is that hostname resolution must never block the
event loop.  The previous pattern called ``socket.getaddrinfo`` directly
inside an ``async def``, which is a blocking syscall and stalls every
coroutine sharing the loop for the duration of the DNS round-trip.

This module fixes that by delegating all resolution to
``loop.getaddrinfo``, which runs the lookup in the default thread-pool
executor and therefore never blocks the event loop.  A bounded
``DNS_TIMEOUT_SECONDS`` prevents a slow or unreachable DNS server from
hanging a browser tool call indefinitely.

Public API
----------
is_public_url(url, *, timeout)   — async, for use inside coroutines.
is_public_url_sync(url, timeout) — sync wrapper for call-sites that
                                   cannot await (e.g. WSGI middleware,
                                   config validation, legacy sync code).

Both functions return ``True`` only when **every** resolved address is
outside every RFC-defined non-public range.  A URL that resolves to even
one private/loopback/link-local address is rejected.

Private ranges checked
----------------------
* 127.0.0.0/8      — IPv4 loopback
* 10.0.0.0/8       — RFC 1918 private
* 172.16.0.0/12    — RFC 1918 private
* 192.168.0.0/16   — RFC 1918 private
* 169.254.0.0/16   — link-local (AWS IMDSv1 lives here)
* ::1/128           — IPv6 loopback
* fc00::/7          — IPv6 unique-local (ULA)
* fe80::/10         — IPv6 link-local
"""

from __future__ import annotations

import asyncio
import ipaddress
import socket
import urllib.parse
from typing import Union

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

#: Default DNS resolution timeout in seconds.  Keeps a slow/unreachable DNS
#: server from stalling a browser tool call indefinitely.
DNS_TIMEOUT_SECONDS: float = 5.0

# ---------------------------------------------------------------------------
# Private-network CIDR definitions
# ---------------------------------------------------------------------------

_PRIVATE_NETWORKS_V4: tuple[ipaddress.IPv4Network, ...] = (
    ipaddress.IPv4Network("127.0.0.0/8"),     # loopback
    ipaddress.IPv4Network("10.0.0.0/8"),      # RFC 1918
    ipaddress.IPv4Network("172.16.0.0/12"),   # RFC 1918
    ipaddress.IPv4Network("192.168.0.0/16"),  # RFC 1918
    ipaddress.IPv4Network("169.254.0.0/16"),  # link-local (IMDS)
    ipaddress.IPv4Network("0.0.0.0/8"),       # "this" network
    ipaddress.IPv4Network("100.64.0.0/10"),   # shared address space (RFC 6598)
    ipaddress.IPv4Network("192.0.0.0/24"),    # IETF protocol assignments
    ipaddress.IPv4Network("192.0.2.0/24"),    # TEST-NET-1
    ipaddress.IPv4Network("198.51.100.0/24"), # TEST-NET-2
    ipaddress.IPv4Network("203.0.113.0/24"),  # TEST-NET-3
    ipaddress.IPv4Network("240.0.0.0/4"),     # reserved
    ipaddress.IPv4Network("255.255.255.255/32"),
)

_PRIVATE_NETWORKS_V6: tuple[ipaddress.IPv6Network, ...] = (
    ipaddress.IPv6Network("::1/128"),          # loopback
    ipaddress.IPv6Network("fc00::/7"),         # unique-local (ULA)
    ipaddress.IPv6Network("fe80::/10"),        # link-local
    ipaddress.IPv6Network("::/128"),           # unspecified
    ipaddress.IPv6Network("::ffff:0:0/96"),    # IPv4-mapped
    ipaddress.IPv6Network("64:ff9b::/96"),     # IPv4-IPv6 translation
    ipaddress.IPv6Network("100::/64"),         # discard prefix
)


def _is_private_address(addr_str: str) -> bool:
    """Return True if *addr_str* is a non-public IP address.

    Accepts both IPv4 and IPv6 strings.  Any value that cannot be parsed as
    an IP address is treated as private (fail-closed).
    """
    try:
        addr: Union[ipaddress.IPv4Address, ipaddress.IPv6Address] = (
            ipaddress.ip_address(addr_str)
        )
    except ValueError:
        # Unparseable — fail closed.
        return True

    if isinstance(addr, ipaddress.IPv4Address):
        return any(addr in net for net in _PRIVATE_NETWORKS_V4)
    # IPv6
    return any(addr in net for net in _PRIVATE_NETWORKS_V6)


# ---------------------------------------------------------------------------
# Core async implementation
# ---------------------------------------------------------------------------


async def is_public_url(
    url: str,
    *,
    timeout: float = DNS_TIMEOUT_SECONDS,
) -> bool:
    """Return True only if *url* resolves exclusively to public IP addresses.

    Resolution runs via ``loop.getaddrinfo``, which offloads the blocking
    ``getaddrinfo(3)`` syscall to the thread-pool executor so the event loop
    is never stalled.

    Parameters
    ----------
    url:
        The URL whose hostname will be resolved.  An unparseable URL or a
        URL without a hostname is treated as non-public (fail-closed).
    timeout:
        Maximum seconds to wait for DNS resolution.  When the resolver does
        not respond within this window the function returns ``False``.

    Returns
    -------
    bool
        ``True`` when every resolved address is publicly routable.
        ``False`` for private/loopback/link-local addresses, DNS failures,
        resolution timeouts, or malformed input.
    """
    parsed = urllib.parse.urlparse(url)
    hostname = parsed.hostname
    if not hostname:
        return False

    # Reject plain IP literals that are private without a DNS round-trip.
    try:
        addr_obj = ipaddress.ip_address(hostname)
        return not _is_private_address(str(addr_obj))
    except ValueError:
        pass  # Not an IP literal — proceed to DNS resolution.

    loop = asyncio.get_event_loop()
    try:
        results = await asyncio.wait_for(
            loop.getaddrinfo(hostname, None, type=socket.SOCK_STREAM),
            timeout=timeout,
        )
    except asyncio.TimeoutError:
        return False
    except OSError:
        # DNS resolution failure (NXDOMAIN, no connectivity, etc.).
        return False

    if not results:
        return False

    # Every resolved address must be public.  A single private address causes
    # the whole check to fail so an attacker cannot smuggle a private address
    # through a multi-homed hostname.
    for _family, _type, _proto, _canonname, sockaddr in results:
        ip_str = sockaddr[0]
        if _is_private_address(ip_str):
            return False

    return True


# ---------------------------------------------------------------------------
# Synchronous wrapper
# ---------------------------------------------------------------------------


def is_public_url_sync(
    url: str,
    timeout: float = DNS_TIMEOUT_SECONDS,
) -> bool:
    """Synchronous wrapper around :func:`is_public_url`.

    Runs the async resolver in a fresh event loop so this function is safe
    to call from any synchronous context (WSGI middleware, config validators,
    legacy tool code) without requiring an already-running loop.

    When called from within a running async loop (e.g. a Jupyter notebook
    with ``asyncio.get_event_loop().is_running() == True``), this falls back
    to the blocking ``socket.getaddrinfo`` path so the call completes without
    raising ``RuntimeError("This event loop is already running")``.

    Parameters
    ----------
    url:
        The URL to validate.
    timeout:
        Maximum seconds for DNS resolution.  Passed through to
        :func:`is_public_url`.

    Returns
    -------
    bool
        Same semantics as :func:`is_public_url`.
    """
    try:
        loop = asyncio.get_event_loop()
        if loop.is_running():
            # We are inside an async context — fall back to the blocking path
            # so we don't deadlock by trying to nest event loops.
            return _is_public_url_blocking(url, timeout=timeout)
    except RuntimeError:
        pass

    return asyncio.run(is_public_url(url, timeout=timeout))


def _is_public_url_blocking(url: str, *, timeout: float = DNS_TIMEOUT_SECONDS) -> bool:
    """Blocking DNS resolver used as a fallback by :func:`is_public_url_sync`.

    Uses ``socket.getaddrinfo`` directly with a ``socket.setdefaulttimeout``
    guard.  This is intentionally separate so the async path always goes
    through the loop executor, and callers can distinguish which code path
    ran when debugging.
    """
    parsed = urllib.parse.urlparse(url)
    hostname = parsed.hostname
    if not hostname:
        return False

    try:
        addr_obj = ipaddress.ip_address(hostname)
        return not _is_private_address(str(addr_obj))
    except ValueError:
        pass

    old_timeout = socket.getdefaulttimeout()
    try:
        socket.setdefaulttimeout(timeout)
        results = socket.getaddrinfo(hostname, None, type=socket.SOCK_STREAM)
    except OSError:
        return False
    finally:
        socket.setdefaulttimeout(old_timeout)

    if not results:
        return False

    for _family, _type, _proto, _canonname, sockaddr in results:
        if _is_private_address(sockaddr[0]):
            return False
    return True
