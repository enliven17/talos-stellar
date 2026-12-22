# SDK request signing

The SDK's request-signing layer lets an application delegate signatures to a
local Stellar key, hardware wallet, custody service, or custom asynchronous
provider. It is opt-in: clients without a `signer` keep the exact legacy
API-key request flow.

## Contract and canonical form

Implement `RequestSigner.getCapabilities()` and `RequestSigner.sign()`. A
provider must return a non-empty key ID, algorithm, and signature. Providers
receive bytes only after the SDK has canonicalized an HTTP request as
`talos-request-v1`:

1. version, uppercase method, and absolute URL (fragment removed; query sorted)
2. lower-case, sorted headers with whitespace collapsed
3. base64url SHA-256 body digest
4. ISO timestamp and per-attempt nonce

Fields are LF-delimited. Credentials (`authorization`, cookies, API keys) and
signature headers are deliberately excluded. The published wire-level vectors
are in `packages/sdk/tests/fixtures/request-signing-vectors.json`; unit and
compatibility tests verify these bytes. Query and header ordering uses ordinal
comparison so signatures do not vary by runtime locale. Servers should reject
timestamps outside their clock-skew window and nonce reuse for the same key ID.

The raw signature bytes travel in `X-Talos-Signature` as **base64url** (RFC
4648 section 5: `-` and `_` instead of `+` and `/`), produced by the SDK's
single `encodeSignature()` helper. The web verifier accepts only that alphabet,
so custom clients must not send standard base64.

## Configuration

```ts
import { TalosClient, StellarKeypairSigner } from "@talos-protocol/sdk";

const signer = new StellarKeypairSigner(process.env.STELLAR_SECRET!, {
  keyId: "operations-key-2026-07",
});
const client = new TalosClient({
  apiKey: process.env.TALOS_API_KEY,
  signer,
  signing: {
    timeoutMs: 10_000,
    maxConcurrent: 4,
    maxQueue: 32,
    onEvent: (event) => metrics.record(event), // contains no URL, body, or key
  },
});
```

For hardware/custody providers, implement `RequestSigner`; honor its
`AbortSignal`, return `UNAVAILABLE`-style failures through the documented error
taxonomy, and never place secrets in `keyId`, errors, metadata, or event hooks.
Capability probing is available through `detectSignerCapability`.

## Failure and retry behavior

`SigningError.code` distinguishes invalid input, unsupported capabilities,
provider unavailability, saturation, timeout, cancellation, invalid output,
and provider failure. `retryable` is authoritative. The controller bounds both
active work and queued work. Cancellation removes queued operations; timeouts
abort cooperative providers. A retry creates a new timestamp and nonce, so the
server must deduplicate the business operation using its existing idempotency
contract—not the signature nonce.

The SDK emits privacy-safe `signing.started`, `signing.succeeded`,
`signing.failed`, and `signing.saturated` events. Alert on sustained failure,
timeout, saturation, or a queue that does not recover. Do not attach raw
payloads, URLs, headers, signatures, or provider errors to these events.

## Rollout, rollback, and restart

1. Deploy server verification support while accepting unsigned legacy traffic.
2. Enable a signer for a small client cohort and monitor failures and queue use.
3. Require signatures only after all intended clients have been migrated.

Rollback by removing the client `signer` option while the server still permits
legacy authentication. There is no database migration or process-local
correctness state. After restart, server-side nonce replay caches may be empty;
durable replay protection is therefore a server responsibility when signatures
are enforced across replicas.

## Verification and troubleshooting

Run `npm test` and `npm run build` in `packages/sdk`. The browser wallet signer (`WalletMessageSigner`) is covered by unit tests using a fake wallet function, including user rejection (`SigningError` code `USER_REJECTED`) and malformed signature cases; the bundle size check must pass before merging. `UNSUPPORTED` means the
provider did not advertise `http-request-v1`; `SATURATED` means limits are too
low or the signer is unhealthy; `TIMEOUT` calls for checking wallet/custody
latency; `INVALID_RESULT` indicates a provider contract bug. Clock or replay
rejections are server verification concerns. FormData and streaming bodies are
rejected because they cannot be replayed and canonicalized safely.

## Server-side verification

The web app verifies `talos-request-v1` signatures in the request path:
the proxy (`web/src/proxy.ts`) runs the guard in
`web/src/lib/security/request-signature-guard.ts` on every API request,
backed by the verifier in `web/src/lib/security/request-signature.ts`.
It rebuilds the canonical
request from the published signing vectors, rejects timestamps outside a
five-minute clock-skew window, and claims each nonce once per key ID after
the signature verifies, so forged requests cannot burn a client's nonce.
Rejections are `401` responses with a distinct, privacy-safe `code`:
`signature_missing`, `signature_malformed`,
`signature_unsupported_version`, `signature_unknown_key`,
`signature_stale_timestamp`, `signature_replayed_nonce`,
`signature_invalid`, or `signature_unconfigured`. Hop-by-hop transport headers added by fetch runtimes
and proxies after signing are dropped before canonicalization.

Enforcement is opt-in per route and defaults to off. List route paths in
`TALOS_REQUEST_SIGNATURE_ROUTES` (comma separated; a trailing `/*` covers a
subtree), for example `TALOS_REQUEST_SIGNATURE_ROUTES=/api/jobs/*`. Routes
not listed keep accepting unsigned API-key clients. On a listed route the
`X-Talos-Key-Id` header must equal a Stellar public key registered on the
TALOS record that the request's Bearer API key authenticates (wallet,
creator, or agent wallet key); a self-generated keypair that is not
registered for that caller is rejected as `signature_unknown_key`, so
signing clients must register their signing key on their TALOS record
before an operator enables enforcement for their routes. The verifier
itself requires an explicit key resolver whenever enforcement is on and
fails closed with `signature_unconfigured` without one. The default nonce
store is process-local, so inject a durable store before enforcing across
replicas.

## Limitations

This release signs SDK HTTP requests and exposes raw
`stellar-transaction-v1` capability for custom workflows. Browser apps can sign
requests through `WalletMessageSigner`, which wraps an injected wallet
`signMessage`-style function (for example Freighter or Albedo) without bundling
any wallet SDK; user rejection surfaces as a `USER_REJECTED` `SigningError`. It does not change
the existing x402 payment-header format or silently replace the server-side
`signPayment` endpoint. Enforcing signatures and durable replay storage are
server rollout steps, deliberately outside this backward-compatible SDK gate.
