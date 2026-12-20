# Trusted proxy client IPs

API audit writes (including queued/chained writes and key regeneration), the
API proxy rate limiter, and ops backup/restore rate limits use the shared
`web/src/lib/client-ip.ts` helper. It validates IPv4 and IPv6 literals before
using forwarding headers. No forwarded value is trusted by default.

## Configure the ingress first

`NextRequest` does not expose the socket peer address. The helper cannot verify
that a request actually arrived from a proxy by its IP address. Enabling
`TRUSTED_PROXY_DEPTH` is therefore a deployment trust decision:

1. Restrict access to the app so **every** request comes through the configured
   trusted proxy chain. Block direct access to the origin with network/platform
   controls; a secret-looking request header is not a substitute.
2. Ensure each proxy appends its observed peer address to `X-Forwarded-For`.
   The outer ingress may instead discard the incoming header and start a fresh
   chain with the observed client address. Never forward a client-supplied
   chain unchanged.
3. Set `TRUSTED_PROXY_DEPTH` to the exact number of trusted proxy hops, including
   the app's immediate proxy peer. All ingress paths must have the same depth.
   If they do not, normalize them at the ingress or leave trust disabled.
4. If using `X-Real-IP` alone, the single trusted ingress must **overwrite** it
   with its observed client IP. Strip it if that guarantee cannot be made.

Do not infer the hop count from a hosting provider's name. Verify the actual
headers/topology in your deployment using synthetic requests before enabling it.
Setting the depth too high can select an attacker-supplied prefix.

| Setting / input | Result |
| --- | --- |
| Unset, `0`, negative, fractional, unsafe integer, or malformed depth | No trusted IP; both headers ignored |
| Depth `1`, XFF `198.51.100.9` | `198.51.100.9` |
| Depth `1`, XFF `192.0.2.99, 198.51.100.9` | `198.51.100.9`; spoofed leftmost entry ignored |
| Depth `2`, XFF `192.0.2.99, 198.51.100.9, 10.0.0.5` | `198.51.100.9` |
| Chain shorter than depth, empty/malformed trusted suffix, or invalid IP | No trusted IP; no leftmost fallback |
| Missing XFF and depth `1` | Validated `X-Real-IP`, if present |
| Missing XFF and depth greater than `1` | No trusted IP; `X-Real-IP` cannot prove the chain |

Addresses with ports, brackets, zone identifiers, hostnames, or `unknown` are
rejected. IPv4, IPv6, and IPv4-mapped IPv6 literals are accepted. Untrusted
entries to the left of the selected client address are ignored.

## Upgrade behavior

Previously, audit writes used the leftmost XFF value verbatim, and the API
proxy implicitly trusted one hop with a different index/fallback calculation.
Trust now defaults to disabled (`TRUSTED_PROXY_DEPTH=0` in `.env.example`).
With no trusted IP, audit `ipAddress` stays nullable; proxy rate limits use the
existing `unknown` bucket and ops rate limits use `anon`. These shared buckets
can limit multiple callers together. Configure verified ingress before relying
on per-client limits. The setting does not change authorization, request/response
schemas, signing rules, or audit queue/transaction behavior.

For an existing explicit positive depth, check the examples above: depth `1`
now selects the rightmost appended address, not the preceding header entry.

Focused offline verification:

```sh
pnpm --dir web exec vitest run tests/client-ip.unit.test.ts tests/audit-client-ip.unit.test.ts tests/ops-rate-limit.test.ts tests/proxy-rate-limit-headers.test.ts
```
