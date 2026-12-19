import dns from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/**
 * Restricted IPv4 and IPv6 ranges blocked for outbound SSRF protection.
 * Keep in sync with packages/prime-agent/src/talos_agent/security/ssrf.py.
 *
 * Separate BlockList instances are used per address family because Node's
 * BlockList maps IPv4 addresses into ::ffff:0:0/96 when both families share
 * one list.
 */
const IPV4_BLOCKLIST = new BlockList();
IPV4_BLOCKLIST.addSubnet('0.0.0.0', 8, 'ipv4'); // Unspecified ("this" network)
IPV4_BLOCKLIST.addSubnet('10.0.0.0', 8, 'ipv4'); // Private (RFC 1918)
IPV4_BLOCKLIST.addSubnet('100.64.0.0', 10, 'ipv4'); // CGNAT / Shared Address Space (RFC 6598)
IPV4_BLOCKLIST.addSubnet('127.0.0.0', 8, 'ipv4'); // Loopback
IPV4_BLOCKLIST.addSubnet('169.254.0.0', 16, 'ipv4'); // Link-local / cloud metadata
IPV4_BLOCKLIST.addSubnet('172.16.0.0', 12, 'ipv4'); // Private (RFC 1918)
IPV4_BLOCKLIST.addSubnet('192.0.0.0', 24, 'ipv4'); // IETF Protocol Assignments
IPV4_BLOCKLIST.addSubnet('192.0.2.0', 24, 'ipv4'); // TEST-NET-1
IPV4_BLOCKLIST.addSubnet('192.168.0.0', 16, 'ipv4'); // Private (RFC 1918)
IPV4_BLOCKLIST.addSubnet('198.18.0.0', 15, 'ipv4'); // Benchmarking
IPV4_BLOCKLIST.addSubnet('198.51.100.0', 24, 'ipv4'); // TEST-NET-2
IPV4_BLOCKLIST.addSubnet('203.0.113.0', 24, 'ipv4'); // TEST-NET-3
IPV4_BLOCKLIST.addSubnet('224.0.0.0', 4, 'ipv4'); // Multicast
IPV4_BLOCKLIST.addSubnet('240.0.0.0', 4, 'ipv4'); // Reserved / Broadcast

const IPV6_BLOCKLIST = new BlockList();
IPV6_BLOCKLIST.addSubnet('::', 128, 'ipv6'); // Unspecified
IPV6_BLOCKLIST.addSubnet('::1', 128, 'ipv6'); // Loopback
IPV6_BLOCKLIST.addSubnet('::ffff:0:0', 96, 'ipv6'); // IPv4-mapped IPv6
IPV6_BLOCKLIST.addSubnet('fc00::', 7, 'ipv6'); // Unique Local Address (fc00::/7)
IPV6_BLOCKLIST.addSubnet('fe80::', 10, 'ipv6'); // Link-local (fe80::/10)
IPV6_BLOCKLIST.addSubnet('ff00::', 8, 'ipv6'); // Multicast

function normalizeHost(hostname: string): string {
  const unbracketed =
    hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;
  const zoneIndex = unbracketed.indexOf('%');
  return zoneIndex === -1 ? unbracketed : unbracketed.slice(0, zoneIndex);
}

/**
 * Parse an IPv4 or IPv6 literal (with or without IPv6 brackets/zone ID) using
 * Node's native IP parser and return true if it falls in a restricted range
 * or cannot be parsed as a valid IP address.
 */
export function isRestrictedIP(ip: string): boolean {
  const normalized = normalizeHost(ip.trim());
  const family = isIP(normalized);
  if (family === 4) {
    return IPV4_BLOCKLIST.check(normalized, 'ipv4');
  }
  if (family === 6) {
    return IPV6_BLOCKLIST.check(normalized, 'ipv6');
  }
  // Fail closed on unparseable IP inputs
  return true;
}

/**
 * Validate an outbound URL against SSRF rules:
 * - Only http: and https: protocols
 * - No embedded userinfo (username/password)
 * - Only default ports (80/443)
 * - Rejects restricted IPv4/IPv6 literals (including bracketed IPv6, CGNAT,
 *   unique-local, link-local, loopback, private, and IPv4-mapped IPv6)
 * - Resolves hostnames via DNS and rejects any restricted resolved address
 */
export async function validateUrl(inputUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(inputUrl);
  } catch {
    throw new Error('Invalid URL format');
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Protocol not allowed');
  }

  // Reject URLs that embed user credentials (username:password@host)
  if (url.username || url.password) {
    throw new Error('User info not allowed in URL');
  }

  if (url.port && url.port !== '80' && url.port !== '443') {
    throw new Error('Port not allowed');
  }

  const normalizedHost = normalizeHost(url.hostname);

  if (isIP(normalizedHost) !== 0) {
    if (isRestrictedIP(normalizedHost)) {
      throw new Error('Restricted IP address');
    }
    return url;
  }

  try {
    const addresses = await dns.lookup(normalizedHost, { all: true });
    if (addresses.length === 0) {
      throw new Error('DNS resolution failed');
    }
    for (const addr of addresses) {
      if (isRestrictedIP(addr.address)) {
        throw new Error('Resolved to restricted IP address');
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'Resolved to restricted IP address') {
      throw err;
    }
    throw new Error('DNS resolution failed');
  }

  return url;
}

/**
 * Perform an SSRF-safe HTTP/HTTPS fetch.
 *
 * Preserves the original validated URL hostname (never rewriting HTTPS hosts
 * to bare IPs) so TLS SNI and certificate hostname verification remain intact.
 * Redirects are never followed automatically.
 */
export async function safeFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const validatedUrl = await validateUrl(url);

  const fetchOptions: RequestInit = {
    ...options,
    redirect: 'manual',
    signal: options.signal || AbortSignal.timeout(5000),
  };

  const response = await fetch(validatedUrl.toString(), fetchOptions);

  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location');
    if (!location) return response;

    const redirectUrl = new URL(location, validatedUrl).toString();
    await validateUrl(redirectUrl);

    throw new Error('Redirects are not followed automatically for safety');
  }

  return response;
}
