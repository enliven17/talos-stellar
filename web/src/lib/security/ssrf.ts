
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
IPV4_BLOCKLIST.addSubnet('0.0.0.0', 8, 'ipv4');
IPV4_BLOCKLIST.addSubnet('10.0.0.0', 8, 'ipv4');
IPV4_BLOCKLIST.addSubnet('100.64.0.0', 10, 'ipv4');
IPV4_BLOCKLIST.addSubnet('127.0.0.0', 8, 'ipv4');
IPV4_BLOCKLIST.addSubnet('169.254.0.0', 16, 'ipv4');
IPV4_BLOCKLIST.addSubnet('172.16.0.0', 12, 'ipv4');
IPV4_BLOCKLIST.addSubnet('192.0.0.0', 24, 'ipv4');
IPV4_BLOCKLIST.addSubnet('192.0.2.0', 24, 'ipv4');
IPV4_BLOCKLIST.addSubnet('192.168.0.0', 16, 'ipv4');
IPV4_BLOCKLIST.addSubnet('198.18.0.0', 15, 'ipv4');
IPV4_BLOCKLIST.addSubnet('198.51.100.0', 24, 'ipv4');
IPV4_BLOCKLIST.addSubnet('203.0.113.0', 24, 'ipv4');
IPV4_BLOCKLIST.addSubnet('224.0.0.0', 4, 'ipv4');
IPV4_BLOCKLIST.addSubnet('240.0.0.0', 4, 'ipv4');

const IPV6_BLOCKLIST = new BlockList();
IPV6_BLOCKLIST.addSubnet('::', 128, 'ipv6');
IPV6_BLOCKLIST.addSubnet('::1', 128, 'ipv6');
IPV6_BLOCKLIST.addSubnet('::ffff:0:0', 96, 'ipv6');
IPV6_BLOCKLIST.addSubnet('fc00::', 7, 'ipv6');
IPV6_BLOCKLIST.addSubnet('fe80::', 10, 'ipv6');
IPV6_BLOCKLIST.addSubnet('ff00::', 8, 'ipv6');

function normalizeHost(hostname: string): string {
  const unbracketed =
    hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;
  const zoneIndex = unbracketed.indexOf('%');
  return zoneIndex === -1 ? unbracketed : unbracketed.slice(0, zoneIndex);
}

/**
 * Parse an IPv4 or IPv6 literal and return true if it falls in a
 * restricted range or cannot be parsed as a valid IP address.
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

  return true;
}

/**
 * Validate an outbound URL against SSRF rules.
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
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === 'Resolved to restricted IP address'
    ) {
      throw error;
    }

    throw new Error('DNS resolution failed');
  }

  return url;
}

/**
 * Perform an SSRF-safe HTTP/HTTPS fetch.
 *
 * Preserves the original validated URL hostname so TLS SNI and certificate
 * hostname verification remain intact. Redirects are not followed.
 */
export async function safeFetch(
  url: string,
  options: RequestInit = {},
): Promise<Response> {
  const validatedUrl = await validateUrl(url);

  const fetchOptions: RequestInit = {
    ...options,
    redirect: 'manual',
    signal: options.signal || AbortSignal.timeout(5000),
  };

  const response = await fetch(validatedUrl.toString(), fetchOptions);

  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location');

    if (!location) {
      return response;
    }

    const redirectUrl = new URL(location, validatedUrl).toString();
    await validateUrl(redirectUrl);

    throw new Error('Redirects are not followed automatically for safety');
  }

  return response;
}
