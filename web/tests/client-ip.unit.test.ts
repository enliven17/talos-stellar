import { afterEach, describe, expect, it, vi } from "vitest";
import { getClientIp } from "@/lib/client-ip";

const request = (headers: Record<string, string> = {}) => ({
  headers: new Headers(headers),
});

afterEach(() => vi.unstubAllEnvs());

describe("trusted proxy client IP", () => {
  it.each([undefined, "", "0", "-1", "1.5", "1junk", "1e2", " 1", "1\n", "01", "Infinity", "9007199254740992"])(
    "ignores both headers when depth is disabled or invalid: %s",
    (depth) => {
      vi.stubEnv("TRUSTED_PROXY_DEPTH", depth);
      expect(getClientIp(request({
        "x-forwarded-for": "192.0.2.99, 198.51.100.9",
        "x-real-ip": "203.0.113.5",
      }))).toBeNull();
    },
  );

  it("ignores a spoofed prefix and selects the rightmost entry with one proxy", () => {
    vi.stubEnv("TRUSTED_PROXY_DEPTH", "1");
    expect(getClientIp(request({ "x-forwarded-for": "spoofed, 192.0.2.99, 198.51.100.9" })))
      .toBe("198.51.100.9");
  });

  it("selects the client before the other trusted proxies in a multi-hop chain", () => {
    vi.stubEnv("TRUSTED_PROXY_DEPTH", "2");
    expect(getClientIp(request({ "x-forwarded-for": "192.0.2.99, 2001:db8::9, 10.0.0.5" })))
      .toBe("2001:db8::9");
    expect(getClientIp(request({ "x-forwarded-for": "2001:db8::9, 10.0.0.5" })))
      .toBe("2001:db8::9");
  });

  it("does not fall back to the leftmost or real IP for a short chain", () => {
    vi.stubEnv("TRUSTED_PROXY_DEPTH", "2");
    expect(getClientIp(request({ "x-forwarded-for": "192.0.2.99", "x-real-ip": "198.51.100.9" })))
      .toBeNull();
  });

  it.each(["198.51.100.9", "2001:db8::9", "::1", "::ffff:192.0.2.9"])(
    "accepts an IPv4 or IPv6 literal: %s", (address) => {
      vi.stubEnv("TRUSTED_PROXY_DEPTH", "1");
      expect(getClientIp(request({ "x-forwarded-for": ` ${address} ` }))).toBe(address);
    },
  );

  it.each(["", "unknown", "example.com", "999.1.1.1", "127.1", "01.2.3.4", "192.0.2.9:80", "[2001:db8::9]", "fe80::1%eth0", "2001:db8:::9"])(
    "rejects malformed addresses without falling back: %s", (address) => {
      vi.stubEnv("TRUSTED_PROXY_DEPTH", "1");
      expect(getClientIp(request({ "x-forwarded-for": address, "x-real-ip": "198.51.100.9" })))
        .toBeNull();
    },
  );

  it.each(["198.51.100.9, , 10.0.0.5", "198.51.100.9, 10.0.0.5,", "198.51.100.9, invalid"])(
    "rejects empty or invalid entries in the trusted suffix: %s", (chain) => {
      vi.stubEnv("TRUSTED_PROXY_DEPTH", "2");
      expect(getClientIp(request({ "x-forwarded-for": chain }))).toBeNull();
    },
  );

  it("supports an overwritten X-Real-IP only for a single trusted ingress without XFF", () => {
    vi.stubEnv("TRUSTED_PROXY_DEPTH", "1");
    expect(getClientIp(request({ "x-real-ip": "2001:db8::9" }))).toBe("2001:db8::9");
    expect(getClientIp(request({ "x-real-ip": "198.51.100.9, 10.0.0.5" }))).toBeNull();
    expect(getClientIp(request())).toBeNull();
    vi.stubEnv("TRUSTED_PROXY_DEPTH", "2");
    expect(getClientIp(request({ "x-real-ip": "2001:db8::9" }))).toBeNull();
  });

  it("prefers the validated chain over X-Real-IP", () => {
    vi.stubEnv("TRUSTED_PROXY_DEPTH", "1");
    expect(getClientIp(request({ "x-forwarded-for": "198.51.100.9", "x-real-ip": "192.0.2.99" })))
      .toBe("198.51.100.9");
  });
});
