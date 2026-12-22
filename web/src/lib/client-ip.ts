import { isIP } from "node:net";

/**
 * Resolve a client IP only behind an explicitly configured, trusted ingress.
 *
 * NextRequest has no socket peer address, so the deployment must prevent direct
 * access to the app and ensure each trusted proxy appends its observed peer to
 * X-Forwarded-For. Depth counts those proxies, including the immediate peer:
 * one proxy means the rightmost header entry, two means second from the right.
 * See docs/trusted-proxy-client-ip.md before enabling this setting.
 */
export function getClientIp(
  request: { headers: Pick<Headers, "get"> },
): string | null {
  const configuredDepth = process.env.TRUSTED_PROXY_DEPTH ?? "0";
  if (!/^[1-9]\d*$/.test(configuredDepth)) return null;

  const depth = Number(configuredDepth);
  if (!Number.isSafeInteger(depth) || String(depth) !== configuredDepth) return null;

  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded !== null) {
    // Do not remove empty entries: that would shift the configured trust boundary.
    const addresses = forwarded.split(",").map((address) => address.trim());
    if (addresses.length < depth) return null;
    const trustedSuffix = addresses.slice(-depth);
    if (!trustedSuffix.every(isValidIp)) return null;
    return trustedSuffix[0];
  }

  // A single trusted ingress may overwrite X-Real-IP instead of appending XFF.
  // It cannot represent a multi-hop chain and must never rescue malformed XFF.
  const realIp = request.headers.get("x-real-ip")?.trim();
  return depth === 1 && realIp && isValidIp(realIp) ? realIp : null;
}

function isValidIp(address: string): boolean {
  // Zone identifiers are local interface names, not portable client addresses.
  return !address.includes("%") && isIP(address) !== 0;
}
