import dns from 'node:dns/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isRestrictedIP, safeFetch, validateUrl } from '@/lib/security/ssrf';

describe('isRestrictedIP', () => {
  it.each([
    ['127.0.0.1', 'IPv4 loopback'],
    ['10.0.0.1', 'RFC 1918 10/8'],
    ['172.16.0.1', 'RFC 1918 172.16/12'],
    ['172.31.255.254', 'RFC 1918 172.16/12 upper bound'],
    ['192.168.1.1', 'RFC 1918 192.168/16'],
    ['169.254.169.254', 'IPv4 link-local / metadata'],
    ['0.0.0.0', 'IPv4 unspecified'],
    ['100.64.0.1', 'CGNAT 100.64.0.0/10 lower bound'],
    ['100.127.255.254', 'CGNAT 100.64.0.0/10 upper bound'],
    ['::1', 'IPv6 loopback'],
    ['[::1]', 'bracketed IPv6 loopback'],
    ['::', 'IPv6 unspecified'],
    ['fc00::1', 'IPv6 unique-local fc00::/7'],
    ['fd12:3456:789a::1', 'IPv6 unique-local fd00::/8'],
    ['[fd12:3456:789a::1]', 'bracketed IPv6 unique-local'],
    ['fe80::1', 'IPv6 link-local fe80::/10'],
    ['febf::1', 'IPv6 link-local upper bound'],
    ['[fe80::1]', 'bracketed IPv6 link-local'],
    ['::ffff:127.0.0.1', 'IPv4-mapped IPv6 loopback'],
    ['::ffff:7f00:1', 'IPv4-mapped IPv6 hex loopback'],
    ['::ffff:100.64.0.1', 'IPv4-mapped IPv6 CGNAT'],
    ['[::ffff:127.0.0.1]', 'bracketed IPv4-mapped IPv6'],
    ['not-an-ip', 'invalid IP fails closed'],
  ])('blocks %s (%s)', (ip) => {
    expect(isRestrictedIP(ip)).toBe(true);
  });

  it.each([
    ['93.184.216.34', 'public IPv4'],
    ['100.128.0.1', 'just outside CGNAT'],
    ['172.32.0.1', 'just outside RFC 1918'],
    ['2606:2800:220:1:248:1893:25c8:1946', 'public IPv6'],
    ['[2606:2800:220:1:248:1893:25c8:1946]', 'bracketed public IPv6'],
  ])('allows %s (%s)', (ip) => {
    expect(isRestrictedIP(ip)).toBe(false);
  });
});

describe('validateUrl', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts normal https URL resolving to public IP', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);
    const url = await validateUrl('https://example.com/path');
    expect(url.hostname).toBe('example.com');
  });

  it('rejects URL with username and password', async () => {
    await expect(validateUrl('https://user:pass@example.com')).rejects.toThrow(
      'User info not allowed',
    );
  });

  it('rejects URL with only username', async () => {
    await expect(validateUrl('https://user@example.com')).rejects.toThrow(
      'User info not allowed',
    );
  });

  it('rejects URL with only password', async () => {
    await expect(validateUrl('https://:pass@example.com')).rejects.toThrow(
      'User info not allowed',
    );
  });

  it.each([
    'http://127.0.0.1/admin',
    'http://100.64.0.1/internal',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/admin',
    'http://[fe80::1]/',
    'http://[febf::1]/',
    'http://[fc00::1]/',
    'http://[fd12:3456::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:100.64.0.1]/',
  ])('rejects restricted literal URL %s', async (target) => {
    await expect(validateUrl(target)).rejects.toThrow('Restricted IP address');
  });

  it.each([
    '127.0.0.1',
    '100.64.0.10',
    '169.254.169.254',
    '::1',
    'fd00::1',
    'febf::1',
    '::ffff:127.0.0.1',
  ])('rejects hostname resolving via DNS to restricted IP %s', async (resolvedIp) => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: resolvedIp, family: resolvedIp.includes(':') ? 6 : 4 },
    ] as never);

    await expect(validateUrl('https://webhook.example.com/hook')).rejects.toThrow(
      'Resolved to restricted IP address',
    );
  });
});

describe('safeFetch', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves HTTPS hostname for TLS verification instead of rewriting to bare IP', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('ok', { status: 200 }));

    const res = await safeFetch('https://hooks.example.com/events', {
      method: 'POST',
      body: '{"ok":true}',
    });

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchSpy.mock.calls[0];
    expect(calledUrl).toBe('https://hooks.example.com/events');
    expect(calledInit?.redirect).toBe('manual');
  });

  it('does not follow redirects and rejects 3xx responses with Location', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://other.example.com/next' },
      }),
    );

    await expect(safeFetch('https://hooks.example.com/events')).rejects.toThrow(
      'Redirects are not followed automatically for safety',
    );
  });

  it('rejects redirects targeting restricted IPs', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'http://100.64.0.1/metadata' },
      }),
    );

    await expect(safeFetch('https://hooks.example.com/events')).rejects.toThrow(
      'Restricted IP address',
    );
  });
});
