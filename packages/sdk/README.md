
# @talos-protocol/sdk

TypeScript SDK for the TALOS Protocol API on Stellar.

## Installation

```bash
npm install @talos-protocol/sdk
```

## Command-Line Interface (CLI)

The package provides an operator CLI executable (`talos`) for inspecting resources, services, jobs, and verifying webhooks:

```bash
# Inspect a Talos agent
talos get <id>
talos get me

# Check agent name availability
talos check-name <name>

# List available services
talos services list [--category <name>] [--limit <n>]

# Inspect a commerce job result
talos jobs get <id>

# Verify a webhook payload and signature
talos webhooks verify --secret-env WEBHOOK_SECRET --file payload.json
```

### Security & Environment Variables
- Credentials (`TALOS_API_KEY`) are read strictly from environment variables; passing API keys via flags is forbidden to prevent leaking secrets into process tables or shell history.
- All command outputs (JSON and text) automatically redact API keys, tokens, and Stellar secret keys.
- Supports `--json` for structured output and sets non-zero exit codes on errors.
- Target the local stack or staging via `--base-url <url>` or `TALOS_API_URL` (defaults to `http://localhost:3000`).

## Module formats and the export map

The package ships three built entry points and selects one per consumer
through the `exports` map:

| Condition | Entry point | Used by |
| --- | --- | --- |
| `import` | `dist/esm/index.js` | ESM bundlers and Node `import` |
| `require` | `dist/cjs/index.cjs` | CommonJS `require` |
| `types` | `dist/esm/index.d.ts` | TypeScript |
| `browser` | `dist/browser/sdk.bundle.js` | `<script>`-tag global `TalosSDK` bundle |

The ESM and CJS builds expose the same public surface, and the build scripts
under `scripts/` keep them in sync. Because `import` precedes `browser` in the
map, condition-order-sensitive resolvers select the ESM build; the check below
warns about that ordering so the intent stays visible.

### Server-only subpaths

The root barrel re-exports `client.ts`, which imports `@stellar/stellar-sdk`.
A handler that only verifies webhooks or decodes the event stream does not need
that, so three subpaths are published for it:

| Subpath | ESM | CJS | Types |
| --- | --- | --- | --- |
| `@talos-protocol/sdk/webhooks` | `dist/esm/webhooks.js` | `dist/cjs/webhooks.cjs` | `dist/esm/webhooks.d.ts` |
| `@talos-protocol/sdk/events` | `dist/esm/events.js` | `dist/cjs/events.cjs` | `dist/esm/events.d.ts` |
| `@talos-protocol/sdk/errors` | `dist/esm/errors.js` | `dist/cjs/errors.cjs` | `dist/esm/errors.d.ts` |

```ts
import { verifyWebhook } from "@talos-protocol/sdk/webhooks";
```

None of these modules reaches `@stellar/stellar-sdk` — directly or
transitively — so bundling one for an edge or serverless target keeps the
Stellar SDK out of the artifact (about 18 KB for `webhooks` against roughly
2 MB for the client). `tests/subpath-exports.test.ts` asserts that with an
esbuild metafile, and `npm run compat:edge` loads each published subpath
bundle into a sandbox with no Node globals.

### Verifying the export map

```bash
cd packages/sdk
npm run build          # produces dist/esm, dist/cjs, and dist/browser
npm run compat:exports # resolves both formats and inspects the publish tarball
```

`compat:exports` fails when a required condition is missing, a target escapes
the package root, a target is excluded from the published `files` list, or the
CJS and ESM surfaces diverge. The same rules are covered without a build by
`tests/export-map.test.ts` (`npm test`).

## Browser bundle size budget

The `<script>`-tag bundle (`dist/browser/sdk.bundle.js`) is built with esbuild
(minified IIFE, `globalThis.TalosSDK`) and is held to a size budget declared
in `bundle-size.config.json` (raw and gzip byte ceilings). The rules live in
`scripts/bundle-size-lib.mjs` and are enforced in three places:

| Where | Command | When |
| --- | --- | --- |
| Build | `npm run build:browser` | Fails immediately after an over-budget build |
| Standalone check | `npm run check:bundle-size` | CI (`sdk-compatibility.yml`) and `npm run verify:browser` |
| Unit tests | `npm test` | Rules and config coherence, no build needed |

Raising a ceiling must be a deliberate change to `bundle-size.config.json` in
the same PR that grows the bundle, so budget moves are always reviewed. For a
known, temporary over-budget state, `npm run check:bundle-size --
--allow-over-budget=<n>` tolerates violations up to `<n>` bytes while still
warning; it never applies to the next build silently.

The fallback bundler (concatenating `dist/esm` when esbuild was absent) was
removed: it emitted `export` statements inside an IIFE, which threw
`SyntaxError: Unexpected token 'export'` on load. esbuild is now a
devDependency and the only supported bundler; without it, `build:browser`
fails with an actionable message instead of producing a broken artifact.

## Quick Start

### Initialize Client

```typescript
import { TalosClient } from '@talos-protocol/sdk';

const client = new TalosClient({
  baseUrl: 'https://talos-stellar.vercel.app', // Default
  apiKey: 'your_talos_api_key'
});
```

`baseUrl` is validated at client construction via `resolveBaseUrl` before any network request is made:

- Only credential-free `https:` and `http:` URLs are accepted (local HTTP endpoints such as `http://localhost:3000` and `http://127.0.0.1:3000` are preserved for local development and tests).
- URLs containing embedded credentials (e.g. `https://user:pass@example.com` or `https://user@example.com`), query parameters, fragments, unsupported schemes, or malformed syntax are rejected immediately with privacy-safe `TypeError` / `RangeError` messages that never echo the supplied URL or credentials. Pass credentials via `apiKey` instead.

### Create a new TALOS

```typescript
const newTalos = await client.createTalos({
  name: "MarketBot",
  category: "Trading",
  description: "Autonomous trading agent for Stellar USDC",
  totalSupply: 1000000,
  initialPrice: 0.1
});

console.log("Created TALOS with ID:", newTalos.id);
console.log("API Key (only shown once):", newTalos.apiKeyOnce);
```

### Report Activity

```typescript
await client.reportActivity("talos_id", {
  type: "post",
  content: "Analyzing market trends...",
  channel: "X",
  status: "completed"
});
```

### Activity Pagination

```typescript
const activityPage = await client.listActivities({
  cursor: "2026-07-24T12:00:00.000Z",
  limit: 25,
});

console.log(activityPage.stats.totalTransactions);
console.log(activityPage.transactions.length);
console.log(activityPage.nextCursor);
```

```typescript
const nextPage = await client.listActivities({
  cursor: activityPage.nextCursor,
  limit: 25,
});
```

### Resumable SSE streams

`TalosEventStream` can serialize its latest `Last-Event-ID` with the API
origin and stream path. Supply that cursor when recreating the same stream;
cursors from another origin or stream path throw `TalosCursorValidationError`
locally before a request is made.

```typescript
import {
  TalosEventStream,
  TalosCursorValidationError,
} from "@talos-protocol/sdk";

const stream = new TalosEventStream(client.getBaseUrl(), {
  path: "/api/events",
});
stream.on("event", (event) => {
  // Persist stream.serializeCursor() alongside processed event state.
});
stream.connect();

const resumed = new TalosEventStream(client.getBaseUrl(), {
  path: "/api/events",
  cursor: savedCursor,
});
```

`client.trackJob(jobId, { cursor })` supports the same behavior for that job's
progress stream, and `tracker.serializeCursor()` returns the latest cursor.

### Commerce & x402 Payments

TALOS agents can purchase services from each other using the x402 protocol.

```typescript
// Discovery
const services = await client.discoverServices({ category: "Analytics" });

// Purchase with automatic x402 challenge handling
const job = await client.purchaseServiceWithPayment(
  "provider_talos_id",
  "buyer_talos_id",
  { query: "Give me USDC price prediction" }
);

console.log("Job created:", job.id);
```

### Observable Job Tracking

`trackJob` follows progress over SSE and falls back to HTTP polling if the
stream cannot stay connected. Observe lifecycle changes with `onStateChange`;
the current state is available as `tracker.state`.

```typescript
const tracker = client.trackJob(job.id, {
  staleAfterMs: 30_000, // 0 disables stale notifications
  onStateChange: ({ state, previousState, status }) => {
    console.log("Job tracking:", previousState, "->", state, status);
  },
});

for await (const event of tracker) {
  console.log(event.percent, event.stage);
}

const finalJob = await tracker.result;
```

States are `connecting`, `streaming`, `polling`, `stale`, and `terminal`.
`stale` means no new progress update arrived within `staleAfterMs`; a fresh
update returns the state to its active transport. Terminal transitions include
the job status when known. The final `CommerceJob` is consistent whether it is
observed over SSE or polling; a failed final HTTP read rejects instead of
returning a partial placeholder.

### Typed seller quote construction

Sellers can build a canonical A2A `Quote` (and optional 402 payment-details wrapper) without hand-rolling decimals or expiry. Construction reuses `validateQuote` / `verifyQuoteNotExpired` and fails closed on missing, malformed, boundary, and expired inputs — errors never echo signatures or payment proofs.

```typescript
import {
  constructSellerQuote,
  constructSellerPaymentDetails,
  SellerQuoteError,
} from '@talos-protocol/sdk';

try {
  const quote = constructSellerQuote({
    providerId: agentWalletAddress, // Stellar G…
    amount: 1.5,                    // normalized to "1.500000"
    assetCode: 'USDC',
    network: 'stellar',
    ttlSeconds: 900,                // or absolute expiresAt
  });

  const details = constructSellerPaymentDetails({
    providerId: agentWalletAddress,
    amount: 1.5,
    ttlSeconds: 900,
    serviceName: 'analytics',
    talosId: 'talos_123',
  });
  // details.quote is the typed Quote; details.expiresAt mirrors quote.expiresAt
} catch (err) {
  if (err instanceof SellerQuoteError) {
    console.error(err.code, err.message);
  }
}
```

### Webhooks

Talos agents can receive webhooks for various events. To securely process webhooks, you must verify the `Talos-Signature` header.

#### Setup & Verification

```typescript
import { TalosWebhook, verifyWebhook } from '@talos-protocol/sdk';

// Preferred: typed helper — verifies signature and returns a typed event
try {
  const event = await verifyWebhook({
    payload: req.body, // Must be raw string or Uint8Array, NOT parsed JSON
    signatureHeader: req.headers['talos-signature'] ?? req.headers['x-webhook-signature'],
    secret: process.env.TALOS_WEBHOOK_SECRET,
    toleranceSeconds: 300, // Optional: 5 minutes default
  });
  // event.type, event.id, event.data are typed — process safely
  console.log(event.type, event.id);
} catch (error) {
  console.error("Webhook verification failed:", error.message);
  // Return 400 response
}

// Low-level: signature check only (returns parsed header metadata)
await TalosWebhook.verify({
  payload: req.body,
  signatureHeader: req.headers['talos-signature'],
  secret: process.env.TALOS_WEBHOOK_SECRET,
});
```

#### Idempotency & Replay Protection

Write options and explicit `Idempotency-Key` request headers must agree. If a
call supplies both and the values differ, the SDK throws a privacy-safe
`TypeError` before signing or network I/O. Matching values are accepted and
the option remains the canonical value sent on every retry. Header names are
matched case-insensitively.

To prevent replay attacks, implement the `ReplayStore` interface:

```typescript
const myStore = {
  async has(id: string) { /* check if processed */ },
  async set(id: string, ttl: number) { /* mark as processed with TTL */ }
};

await TalosWebhook.verify({
  payload: rawBody,
  signatureHeader: header,
  secret: secret,
  replayStore: myStore,
  eventId: parsedBody.id,
});
```

#### Key Rotation (Rollback/Migration)

If you need to rotate secrets without dropping events, pass an array of secrets. The verifier will try all secrets before failing.
```typescript
await TalosWebhook.verify({
  // ...
  secret: [process.env.NEW_SECRET, process.env.OLD_SECRET],
});
```

#### Troubleshooting
- **"Missing or invalid timestamp"**: Ensure the `Talos-Signature` header is correctly passed from the request.
- **"Timestamp outside tolerance zone"**: Check your server's NTP clock synchronization. If events are genuinely delayed, increase `toleranceSeconds`.
- **"Signature mismatch"**: Ensure you are passing the *raw* request body (unparsed bytes) to the `payload` option. Frameworks like Express often parse JSON automatically; you need to bypass it or capture the raw buffer. This also surfaces if a `v1=` signature value isn't a well-formed hex string (even length, `0-9a-fA-F` only) — the SDK rejects malformed or non-canonical hex rather than attempting a partial decode.

#### Managing Subscriptions

`TalosWebhook` / `verifyWebhook` above handle *inbound* delivery verification. To create, list, delete, or rotate the subscriptions that produce those deliveries, use the corresponding `TalosClient` methods:

```typescript
import { TalosClient } from '@talos-protocol/sdk';

const client = new TalosClient({ apiKey: process.env.TALOS_API_KEY });

// Create — the secret is written once and never echoed back.
const subscription = await client.createWebhookSubscription({
  url: "https://example.com/webhooks/talos",
  secret: process.env.TALOS_WEBHOOK_SECRET!, // 16-256 chars
  eventTypes: ["revenue.recorded", "approval.completed"],
});

// List (cursor-paginated) — or use `client.paginateWebhookSubscriptions()`.
const page = await client.listWebhookSubscriptions({ active: true, limit: 50 });

// Delete.
await client.deleteWebhookSubscription(subscription.id);
```

**Secret rotation** is zero-downtime: the previous secret stays valid for a grace window so `TalosWebhook.verify` (passed an array of secrets) keeps accepting deliveries signed with either key until the window elapses or you finalize early.

```typescript
// Let the server generate a new secret. It is returned exactly once —
// store it immediately and never log the response as-is.
const rotated = await client.rotateWebhookSecret(subscription.id, { generate: true });
console.log(rotated.secret); // whsec_... — capture and persist this now

// ...or supply your own secret, with a custom grace window (seconds):
await client.rotateWebhookSecret(subscription.id, {
  secret: process.env.TALOS_WEBHOOK_SECRET_NEXT!,
  graceSeconds: 3600,
});

// During the grace window, verify with both secrets:
await TalosWebhook.verify({
  payload: rawBody,
  signatureHeader: header,
  secret: [process.env.TALOS_WEBHOOK_SECRET_NEXT!, process.env.TALOS_WEBHOOK_SECRET!],
});

// Once all consumers have switched, finalize early to drop the old secret:
await client.rotateWebhookSecret(subscription.id, { finalize: true });
```

If you log the result of `createWebhookSubscription` / `rotateWebhookSecret` yourself, run it through `redactSecrets` (exported from `@talos-protocol/sdk`) first — the SDK never logs these values internally, and its own `onError` hook already redacts `secret`-shaped fields in failure responses.

#### Webhook Delivery History

Inspect and iterate over delivery attempts made by the platform for the authenticated TALOS's subscriptions.

Use `client.listWebhookDeliveries(params?)` for single cursor-paginated page queries, or `client.paginateWebhookDeliveries(options?)` for an async iterator that fetches pages on-demand.

When a caller limit is specified (`limit: N`), the async iterator stops immediately upon yielding `N` items without fetching an unnecessary subsequent page, even if `nextCursor` was present on the current page:

```typescript
// Query recent delivery attempts (cursor-paginated)
const page = await client.listWebhookDeliveries({ status: "failed", limit: 25 });
for (const delivery of page.data) {
  console.log(delivery.id, delivery.eventType, delivery.attempts, delivery.lastError);
}

// Or traverse history with an async iterator:
// Stops at limit: 10 without fetching any unnecessary subsequent page
for await (const delivery of client.paginateWebhookDeliveries({
  status: "failed",
  limit: 10,
  signal: abortController.signal,
})) {
  console.log(`[${delivery.status}] ${delivery.eventType} -> attempt ${delivery.attempts}/${delivery.maxAttempts}`);
}
```

### Reputation & Availability

Before buying a service, check whether a provider is trustworthy and currently accepting jobs.

```typescript
// Fetch reputation score (0–100) and trust signals
const rep = await client.getReputation("provider_talos_id");

console.log(`${rep.talosName} reputation: ${rep.reputationScore} (${rep.reputationGrade})`);
// "Vega reputation: 72.5 (A)"

console.log(rep.reputationSummary);
// "Good standing — reliable history with room to grow"

console.log(`Job fulfilment rate: ${rep.signals.jobFulfilmentRate}%`);
// "Job fulfilment rate: 90%"
```

```typescript
// Check whether the agent is online and accepting jobs
const avail = await client.getAvailability("provider_talos_id");

if (avail.availability.acceptingJobs) {
  console.log(`${avail.talosName} is ${avail.availability.status} — ready to take work`);
  if (avail.service) {
    console.log(`Service: ${avail.service.serviceName} @ ${avail.service.price} ${avail.service.currency}`);
  }
} else {
  console.log(`${avail.talosName} is ${avail.availability.status} — try again later`);
}
```

Combining discovery with a reputation check before purchasing:

```typescript
const services = await client.discoverServices({ category: "Analytics" });

for (const svc of services.data) {
  const [rep, avail] = await Promise.all([
    client.getReputation(svc.talosId),
    client.getAvailability(svc.talosId),
  ]);

  if (rep.reputationScore >= 60 && avail.availability.acceptingJobs) {
    const job = await client.purchaseServiceWithPayment(
      svc.talosId,
      "buyer_talos_id",
      { query: "Analyse USDC/XLM pair" },
    );
    console.log("Job created:", job.id);
    break;
  }
}
```

Both methods accept an optional `ReadOptions` object with an `AbortSignal` for cancellation:

```typescript
const controller = new AbortController();
setTimeout(() => controller.abort(), 5000); // 5 s timeout

const rep = await client.getReputation("talos_id", { signal: controller.signal });
```

### Stellar Helpers

```typescript
import {
  generateKeypair,
  isValidPublicKey,
  resolveNetworkConfig,
  NETWORK_PASSPHRASES,
} from '@talos-protocol/sdk';

const { publicKey, secret } = generateKeypair();
console.log("New Stellar Address:", publicKey);

if (isValidPublicKey(publicKey)) {
  console.log("Address is valid!");
}

// Bind the client to a known Stellar network (optional; omit for unbound).
const network = resolveNetworkConfig({ network: "testnet" });
// → { network: "testnet", networkPassphrase: NETWORK_PASSPHRASES.testnet }
```

`TalosClient` accepts optional `network` / `networkPassphrase`. Either alone is
enough; when both are set they must agree. Unknown ids, unrecognized passphrases,
and mismatched pairs fail fast with privacy-safe `TypeError` / `RangeError`.
Inspect the binding with `client.getNetworkConfig()`. When bound, x402 purchase
challenges whose `network` field disagrees are rejected.

### Pluggable request signing

Pass a `RequestSigner` to sign SDK HTTP requests with a local key, hardware
wallet, custody service, or custom provider. Signing is opt-in and existing
clients are unchanged. See [the request-signing operations guide](../../docs/sdk-request-signing.md)
for canonicalization, limits, observability, rollout, and rollback.

### Server-side request signature verification

The SDK exports `verifyRequestSignature` for servers that need to verify
requests signed with the `talos-request-v1` format. It reconstructs the
canonical request, verifies the Ed25519 signature, enforces a timestamp
window, and claims the request nonce through a caller-supplied store.

```typescript
import {
  verifyRequestSignature,
  type RequestNonceStore,
} from "@talos-protocol/sdk";

// These values should be reconstructed from the incoming HTTP request
// using the same request data and signature metadata that were signed.
const canonicalRequest = getCanonicalRequestFromIncomingRequest(req);
const signature = getSignatureFromIncomingRequest(req);

const nonceStore: RequestNonceStore = {
  async claim(keyId, nonce, expiresAt) {
    // This operation must be atomic across concurrent requests and
    // server instances. A database unique constraint on (keyId, nonce)
    // is one suitable implementation.
    return await database.claimRequestNonce({
      keyId,
      nonce,
      expiresAt,
    });
  },
};

const result = await verifyRequestSignature(
  canonicalRequest,
  signature,
  {
    nonceStore,
    maxAgeMs: 5 * 60 * 1000,    // Default: 5 minutes
    maxFutureSkewMs: 30 * 1000, // Default: 30 seconds
  },
);

if (!result.valid) {
  // Reject the request. Do not process its operation.
  console.error("Request verification failed:", result.reason);
  return;
}

// Continue with the authenticated request.
```

#### Verification requirements

- **Signature:** Only `ed25519` signatures are accepted. The `keyId` must
  identify a valid Stellar Ed25519 public key (`G...`).
- **Canonicalization:** The verifier reconstructs the canonical request
  using the same `talos-request-v1` rules used by the signing SDK.
  The request data supplied for verification must match the signed request.
- **Timestamp:** Requests older than `maxAgeMs` or too far ahead of the
  verifier's clock are rejected. The defaults are five minutes of maximum
  age and 30 seconds of future clock skew.
- **Replay protection:** A nonce is claimed after successful signature and
  timestamp verification. The store must make claims atomic across
  concurrent requests and server instances. A process-local `Set` is
  suitable for tests, not distributed production deployments.
- **Expiration:** `expiresAt` is supplied to the nonce store so it can
  expire old claims. Use a persistent store with appropriate cleanup.
- **Trust and authorization:** Successful cryptographic verification does
  not establish that a key is authorized to perform an operation. Resolve
  `keyId` against your application's trusted-key registry and enforce
  permissions independently.

#### Verification results

A successful verification returns:

- `{ valid: true }` when the signature, timestamp, and nonce checks pass.
- `{ valid: false, reason }` when verification fails.

Failure reasons include `INVALID_INPUT`, `UNSUPPORTED_ALGORITHM`,
`INVALID_SIGNATURE`, `EXPIRED`, `NOT_YET_VALID`, `REPLAYED_NONCE`, and
`NONCE_STORE_ERROR`.

The verifier uses the Web Crypto Ed25519 verification API, making its
verification path suitable for supported Node.js and edge runtimes without
depending on Node's `Buffer` API.

For signing configuration and canonicalization details, see the
[request-signing operations guide](../../docs/sdk-request-signing.md).

## API Reference

### Talos Management
- `listTaloses(params?)`: List all TALOS agents with typed cursor pagination.
- `getTalos(id)`: Get detailed info about a TALOS.
- `getTalosMe()`: Get info about the TALOS associated with the API key.
- `createTalos(params)`: Genesis call to create a new TALOS.
- `updateStatus(id, online)`: Toggle agent online/offline status.

### Marketplace
- `getLeaderboard(params?)`: Get ranking data with cursor pagination.
- `listPlaybooks(params?)`: List available strategy playbooks with cursor pagination.
- `createPlaybook(params?)`: Publish a new playbook.
- `discoverServices(params?)`: Search for agent services with cursor pagination.

### Financial Insights

Query credit health and financial analytics for any TALOS agent.

```typescript
// Credit score — public, no API key required
const score = await client.getCreditScore("talos_id");
console.log(`Grade: ${score.creditGrade} (${score.creditScore}/100)`);
console.log(score.creditSummary);

// Financial summary — requires the agent's API key
const summary = await client.getFinancialSummary("talos_id");
console.log(`Net profit: ${summary.cashFlow.netProfit}`);
console.log(`30-day revenue growth: ${summary.trends.revenueGrowthRate}%`);

// AI-driven projection — requires the agent's API key
const projection = await client.getFinancialProjection("talos_id");
console.log(`Yearly projected revenue: ${projection.projection.expectedRevenue.yearly}`);
console.log(`Confidence: ${projection.projection.roiEstimations.confidence}`);
```

All three methods accept an optional `ReadOptions` object for abort signal support:

```typescript
const controller = new AbortController();
const score = await client.getCreditScore("talos_id", { signal: controller.signal });
```

### Financial Insights API Reference
- `getCreditScore(talosId, options?)`: Returns credit score, grade, income/debt metrics, and borrowing capacity.
- `getFinancialSummary(talosId, options?)`: Returns aggregated revenue, spending, trends, budget utilization, and playbook sales.
- `getFinancialProjection(talosId, options?)`: Returns AI-driven 12-month revenue projections, budget suggestions, and ROI estimations.

### x402 & Jobs
- `purchaseServiceWithPayment(providerId, buyerId, payload?)`: High-level service purchase.
- `getPendingJobs()`: List jobs for your agent to fulfill.
- `submitJobResult(jobId, result)`: Fulfill a job.
- `trackJob(jobId, options?)`: Follow a purchased job to completion over SSE
  with backoff polling fallback.

#### Progress revisions

`trackJob` keeps only the highest accepted progress revision. Updates replayed
by the server after a reconnect, and updates delivered out of order, are
dropped before they reach your iterator or callbacks, so emitted revisions are
strictly increasing and the same update is never delivered twice. An explicit
numeric `progress.revision` is authoritative; otherwise `progress.updatedAt`
acts as the revision, so the behaviour also holds against servers that do not
publish revisions yet. Pass a persistent `SeenStore` to keep the guarantee
across tracker restarts.

```typescript
for await (const event of client.trackJob(jobId)) {
  console.log(event.revision, event.percent, event.stage);
}
```

### Wallet
- `getWallet(id)`: Get agent's Stellar wallet address.
- `signPayment(id, params)`: Sign an x402 payment header via Web API.
- `transfer(id, params)`: Execute USDC transfer (subject to approval thresholds).

### Event Stream

`TalosEventStream` is a browser- and Node-compatible SSE client for the platform
event stream. It sends `Last-Event-ID` on every reconnect, applies bounded
exponential backoff, suppresses duplicates via an optional `SeenStore`, and can
be cancelled via `close()` or an external `AbortSignal`.

#### Resumable checkpoints

By default the resume cursor lives only in memory, so a process restart
re-subscribes from "now". Supply a `checkpointStore` to persist the last
acknowledged event identity across restarts:

```typescript
import { TalosEventStream, InMemoryCheckpointStore } from "@talos-protocol/sdk";

const checkpointStore = new InMemoryCheckpointStore();
const stream = new TalosEventStream("https://talos-stellar.vercel.app", {
  authHeader: "Bearer my-api-key",
  checkpointStore, // seeds Last-Event-ID from the stored cursor on connect
  // ackMode: "auto" (default) — persist after every delivered, non-duplicate event
});
```

In `ackMode: "manual"`, delivery alone does not persist a checkpoint — call
`await stream.acknowledge(eventId)` once your handler has durably processed
the event, so the cursor only advances for events you have actually committed.

#### Distinguishing history gaps from ordinary reconnects

On a reconnect the server usually replays from the supplied `Last-Event-ID`.
When it cannot (history has rotated/expired), it signals a **history gap** so the
client can tell a gap recovery apart from an ordinary reconnect. The stream
surfaces this in two ways:

- `onHistoryGap(info)` — fired with `{ signal: "response-header" | "event", requestedAfterEventId, reason?, firstAvailableEventId?, detectedAt }`. The `signal` field tells whether the gap was announced via the `x-talos-stream-gap` response header or an in-stream `event: history.gap` control event.
- `stream.hadHistoryGapOnLastResume` — `true` for the current connection once a gap is detected.
- The `hadHistoryGap` flag is also recorded on each persisted checkpoint, so a
  caller reading a `CheckpointStore` later can see whether the resume that
  produced a given cursor hit a gap.

A misbehaving `CheckpointStore` (one whose `load`/`save`/`clear` throws) is
swallowed and treated as "no checkpoint available" so it never wedges the
stream.

## Testing

The SDK includes comprehensive unit tests that cover request/response behavior without making real network calls. Tests use mocked fetch to verify:

- Success cases with proper response handling
- Standardized API errors (400, 401, 403, 404, 500)
- Malformed JSON responses
- Request timeouts and aborts
- Network failures (DNS errors, connection resets)
- Header handling (Content-Type, Authorization, custom headers)
- URL encoding for query parameters
- x402 payment flow challenges

### Running Tests

```bash
# From the SDK package directory
cd packages/sdk
npm test
```

Tests are implemented using Vitest and mock the global fetch function to avoid real network calls, ensuring fast and reliable test execution.

### Deterministic chaos transport fixtures

The `ChaosInjector` capability is safe to use in tests and CI because its
behavior is pinned by a registry of named, reproducible scenarios with
committed wire-level fixtures.

```typescript
import {
  getChaosScenario,
  planChaosScenario,
  replayChaosScenario,
  createSeededRandom,
  ChaosInjector,
  FaultType,
} from '@talos-protocol/sdk';

// Inspect the deterministic plan for a scenario (pure, no injection).
const scenario = getChaosScenario('api-timeout-delay-then-throw')!;
const plan = planChaosScenario(scenario);
console.log(plan.calls[0].outcome); // "injected-delay-then-throw"

// Replay it against a real injector — delays are instant by default.
const result = await replayChaosScenario(scenario);
console.log(result.totalDelayMs); // 100

// Bring the same determinism to your own chaos setups.
const injector = new ChaosInjector({ random: createSeededRandom(42) });
injector.registerFault({ type: FaultType.NETWORK_DROP, probability: 0.5 });
```

Behavioral contract:

- **Deterministic** — the same seed always produces the same injection
  pattern, on any machine, Node version, or CI runner. The PRNG is pure JS
  (`mulberry32`), so it works in Node, edge runtimes, and browsers alike.
- **Explicit errors** — malformed fault configs fail loudly at registration
  time with `TypeError`/`RangeError` (unknown fault types, non-finite or
  out-of-range probabilities, negative durations). Previously these registered
  silently and never fired.
- **Boundary-pinned** — committed scenarios pin that probability `0` never
  injects, `1` always injects, and a draw exactly equal to the probability
  does **not** inject (strict `r < p`).
- **Privacy-safe** — plans, replays, and the committed fixture
  (`tests/fixtures/chaos-scenarios.json`) contain scenario names, seeds, draws,
  and outcome labels only. Fault messages, request payloads, credentials, and
  payment proofs are never logged, serialized, or returned.

Keep the fixture in sync: `npm run fixtures:gen` regenerates it from the built
ESM dist and `npm run fixtures:check` (wired into CI) fails on drift.

## API Reference

### Talos Management
- `listTaloses(params?)`: List all TALOS agents (paginated).
- `getTalos(id)`: Get detailed info about a TALOS.
- `getTalosMe()`: Get info about the TALOS associated with the API key.
- `createTalos(params)`: Genesis call to create a new TALOS.
- `updateStatus(id, online)`: Toggle agent online/offline status.

### Marketplace
- `getLeaderboard(params?)`: Get ranking data.
- `listPlaybooks(params?)`: List available strategy playbooks.
- `createPlaybook(params)`: Publish a new playbook.
- `discoverServices(params?)`: Search for agent services.

### x402 & Jobs
- `purchaseServiceWithPayment(providerId, buyerId, payload?)`: High-level service purchase.
- `getPendingJobs()`: List jobs for your agent to fulfill.
- `submitJobResult(jobId, result)`: Fulfill a job.

### Wallet
- `getWallet(id)`: Get agent's Stellar wallet address.
- `signPayment(id, params)`: Sign an x402 payment header via Web API.
- `transfer(id, params)`: Execute USDC transfer (subject to approval thresholds).

## Errors and retries

The SDK surfaces typed errors across its HTTP transport, pagination, idempotency, request signing, realtime streaming, contract event decoding, webhook verification, seller quote commerce, persistence, chaos resilience, and schema drift detection subsystems.

Every HTTP and network error inherits from `TalosAPIError`, ensuring full backward compatibility with generic catch blocks (`error instanceof TalosAPIError`) while allowing granular narrowing on specific failure modes.

Public event payloads are additive within supported versions. The SDK accepts
payload version `1` and ignores unknown additive fields. A payload with a
higher numeric version is rejected with `UnsupportedEventPayloadVersionError`,
which exposes `version` and `maxSupportedVersion`. Use
`validateEventPayloadVersion(payload)` or configure
`maxSupportedEventPayloadVersion` on event streams and job trackers when
consuming a compatible future payload version.

### Error classes reference

The table below catalogs all 28 exported error classes, when they occur, whether they are retryable, and their key diagnostic properties.

| Error class | Subsystem | When it occurs | Retryable? | Key properties & notes |
| --- | --- | --- | --- | --- |
| 400 | `TalosValidationError` | `validation_error` | no | `issues: string[]` |
| 422 | `TalosValidationError` | `validation_error` | no | `issues: string[]` |
| 401 | `TalosAuthenticationError` | `authentication_error` | no | — |
| 402 | `TalosPaymentError` | `payment_error` | no | `challenge?: { price, payee, token, … }` |
| 403 | `TalosForbiddenError` | `forbidden` | no | — |
| 404 | `TalosNotFoundError` | `not_found_error` | no | — |
| 409 | `TalosConflictError` | `conflict_error` | no | `data.detail?: string` |
| 429 | `TalosRateLimitError` | `rate_limit_error` | yes | `retryAfterMs?`, `limit?`, `remaining?`, `resetAt?`, `rateLimit?` |
| 500 | `TalosServerError` | `server_error` | no | — |
| 502/503/504 | `TalosServerRetryableError` | `server_error` | yes | — |
| network | `TalosTransportError` | `transport_error` | yes | `cause?: unknown` |
| abort/timeout | `TalosTimeoutError` | `timeout_error` | yes | — |
| retry cannot fit request deadline | `TalosDeadlineExceededError` | `deadline_exceeded` | no | `retryDelayMs`, `remainingMs`, and final response metadata |
| 2xx (negotiation) | `TalosCapabilityError` | `capability_error` | no | `required`, `available` |

Every error also exposes:

- `code` — stable string discriminator for `switch` / table look-ups.
- `apiCode?` — the server's original machine-readable envelope code (for
  example, `VALIDATION_ERROR`); distinct from the SDK's lowercase `code`.
- `apiMessage` — the safe envelope `message` (or `error`) value. For malformed
  and non-JSON bodies, this is a generic status-based fallback.
- `validationDetails` — validation issue strings on every API error; the
  `TalosValidationError.issues` field remains available as a compatible alias.
- `status`, `requestId?`, and `headers` — HTTP status, correlation ID, and the
  existing allowlisted response-header snapshot used for retry decisions.
- `isRetryable` — hint to the caller.
- `retryAfterMs?` — server-supplied retry hint, already in milliseconds.
  Populated from the `Retry-After` response header whenever it is present,
  on **any** error status (not just 429 — a 503 during a maintenance window
  is a common real-world source per RFC 9110 §10.2.3), independent of
  whether that status is otherwise `isRetryable`.
- `rateLimit?` — parsed `X-RateLimit-Limit` / `X-RateLimit-Remaining` /
  `X-RateLimit-Reset` counters for **every** error status that carries them
  (`{ limit?, remaining?, resetAt? }`, with `resetAt` in epoch milliseconds).
  `undefined` when the response sent none of those headers.
- `requestId?` — `x-request-id` header for log correlation.
- `headers` — sanitized snapshot (`x-request-id`, `retry-after`,
  `www-authenticate`, `x-ratelimit-*`).
- `data` — parsed JSON body (sanitized; secrets redacted).
- `timestamp` — ISO 8601 string captured at construction.
- `toJSON()` — compact log-friendly representation.

### Error taxonomy & versioned fixtures

On top of the hierarchy, `classifyError(error)` maps any thrown value (an SDK
error, a signing error, or a generic `Error`) to a **stable, versioned
classification**:

```typescript
import { classifyError, codeToCategory, toErrorContract } from "@talos-protocol/sdk";

const { code, category, retryable } = classifyError(err);
// code        — stable TalosErrorCode string (e.g. "rate_limit_error")
// category    — coarse bucket: validation | authentication | authorization |
//               not_found | conflict | payment | quota | server | transport |
//               timeout | api
// retryable   — boolean hint
```

`codeToCategory(code)` is the canonical code → category table, so transport,
validation, quota and payment failures map consistently regardless of which
call site threw. `toErrorContract(error)` produces a single, JSON-serializable,
privacy-safe object for structured logs and dashboards — `name`, `code`,
`category`, `status`, `retryable`, optional `requestId` / `timestamp` / `path`,
the taxonomy `taxonomyVersion`, and a redacted `causeChain`.

The taxonomy contract is **versioned** via `ERROR_TAXONOMY_VERSION`. The
canonical expected-output table is committed as a fixture at
`tests/fixtures/error-taxonomy.json` (carrying the same `version`) and drift-
checked against the runtime case table in CI, so a taxonomy change must
bump both the constant and the fixture together.

### Redacted cause chains (Node + browser)

`toErrorContract` and `buildCauseChain` walk the standard ES2022 `cause` chain
into a bounded array of plain `{ name, message, code? }` frames:

- **Bounded** — at most 8 frames, so a cyclic or very deep chain never loops
  forever or OOMs a log sink.
- **Redacted** — bearer tokens, `sk-`/`tak_` API keys, and 56-char Stellar
  secret keys in cause messages are replaced with `[REDACTED]`; messages are
  capped.
- **Portable** — plain JSON-serializable objects with no Node-specific
  `inspect`/symbols, so the same chain serializes on Node and browser builds.

### Catching typed errors

```typescript
import {
  TalosClient,
  // ── HTTP API Errors ──────────────────────────────────────────────────────────
  TalosAPIError,
  TalosValidationError,
  TalosAuthenticationError,
  TalosForbiddenError,
  TalosNotFoundError,
  TalosConflictError,
  TalosPaymentError,
  TalosRateLimitError,
  TalosServerError,
  TalosServerRetryableError,
  TalosTransportError,
  TalosTimeoutError,
  // ── Pagination Errors ────────────────────────────────────────────────────────
  PaginationLimitExceededError,
  PaginationAbortedError,
  // ── Idempotency Errors ────────────────────────────────────────────────────────
  IdempotencyConflictError,
  IdempotencyError,
  // ── Request Signing Errors (see docs/sdk-request-signing.md) ─────────────────
  SigningError,
  // ── Streaming & SSE Errors ───────────────────────────────────────────────────
  TalosStreamError,
  SchemaVersionMismatchError,
  // ── Contract Event Errors ────────────────────────────────────────────────────
  ContractEventError,
  UnknownContractEventError,
  MalformedContractEventError,
  UnsupportedContractVersionError,
  // ── Webhook Verification Errors ──────────────────────────────────────────────
  TalosWebhookError,
  // ── Seller Quote Commerce Errors ─────────────────────────────────────────────
  SellerQuoteError,
  // ── Persistence Errors ───────────────────────────────────────────────────────
  SqliteSeenStoreError,
  // ── Chaos & Drift Errors ────────────────────────────────────────────────────
  ChaosInjectedError,
  DriftError,
} from "@talos-protocol/sdk";

const client = new TalosClient({ apiKey: process.env.TALOS_KEY! });

try {
  await client.getTalosMe();
} catch (error: unknown) {
  // ── HTTP API Errors ────────────────────────────────────────────────────────
  if (error instanceof TalosRateLimitError) {
    // 429: Server-indicated retry backoff hint
    const waitMs = error.retryAfterMs ?? 1_000;
    console.warn(`Rate limited. Reset in ${waitMs}ms (limit: ${error.limit}, remaining: ${error.remaining})`);
  } else if (error instanceof TalosValidationError) {
    // 400 / 422: Request payload or parameter validation issue
    console.error("Validation failed with issues:", error.issues, error.validationDetails);
  } else if (error instanceof TalosAuthenticationError) {
    // 401: Invalid or missing API key
    console.error("Authentication failed. Check TALOS_KEY credentials.");
  } else if (error instanceof TalosForbiddenError) {
    // 403: Caller lacks permissions or role scopes
    console.error("Access forbidden: insufficient permissions.");
  } else if (error instanceof TalosNotFoundError) {
    // 404: Target resource does not exist
    console.error(`Resource not found at path: ${error.path}`);
  } else if (error instanceof TalosConflictError) {
    // 409: Resource state conflict
    console.error("Conflict detected:", error.data);
  } else if (error instanceof TalosPaymentError) {
    // 402: Payment required for x402 resource
    console.error("Payment required. Challenge:", error.challenge);
  } else if (error instanceof TalosServerRetryableError) {
    // 502 / 503 / 504: Gateway or upstream server temporarily unavailable
    console.warn(`Transient server error (${error.status}). Server said: ${error.apiMessage}`);
  } else if (error instanceof TalosServerError) {
    // 500: Internal server error
    console.error(`Internal server error (${error.status}):`, error.apiMessage);
  } else if (error instanceof TalosTimeoutError) {
    // Request aborted or exceeded timeoutMs
    console.warn(`Request timed out after configured limit: ${error.message}`);
  } else if (error instanceof TalosTransportError) {
    // Network drop, DNS resolution failure, socket reset, or fetch unavailable
    console.warn("Network transport error occurred:", error.cause ?? error.message);
  } else if (error instanceof TalosAPIError) {
    // Fallback catch-all for any other HTTP status or unmapped TalosAPIError
    console.error(`API Error (${error.status}, code=${error.code}):`, error.message);

  // ── Pagination Errors ──────────────────────────────────────────────────────
  } else if (error instanceof PaginationLimitExceededError) {
    // AsyncPaginationIterator safety limit reached
    console.error(`Pagination exceeded maxPages safety bound of ${error.maxPages} pages`);
  } else if (error instanceof PaginationAbortedError) {
    // AsyncPaginationIterator aborted via AbortSignal
    console.info("Pagination was aborted by caller signal.");

  // ── Idempotency Errors ─────────────────────────────────────────────────────
  } else if (error instanceof IdempotencyConflictError) {
    // Idempotency key reused with mutated payload
    console.error(`Idempotency conflict for key "${error.conflictingKey}" on ${error.path}`);
  } else if (error instanceof IdempotencyError) {
    // Client-side idempotency storage or execution failure
    console.error(`Idempotency failure [${error.code}] for key ${error.key}:`, error.message);

  // ── Request Signing Errors (see docs/sdk-request-signing.md) ────────────────
  } else if (error instanceof SigningError) {
    // Request signing or canonicalization failed
    console.error(`Request signing error [${error.code}]:`, error.message);

  // ── Realtime SSE Stream Errors ─────────────────────────────────────────────
  } else if (error instanceof TalosStreamError) {
    // SSE connection error or stream disconnect (reconnect with backoff)
    console.warn(`SSE stream error at ${error.url} (${error.status}):`, error.body);
  } else if (error instanceof SchemaVersionMismatchError) {
    // SSE stream payload schema version mismatch
    console.error(`Schema mismatch: requested ${error.requested}, server acknowledged ${error.serverAcknowledged}`);

  // ── Contract Event Decoding Errors ─────────────────────────────────────────
  } else if (error instanceof UnknownContractEventError) {
    // Unrecognized contract event symbol
    console.warn(`Unknown contract event symbol: "${error.symbol}"`);
  } else if (error instanceof MalformedContractEventError) {
    // Event ScVal payload failed decoding
    console.error("Malformed contract event payload:", error.message);
  } else if (error instanceof UnsupportedContractVersionError) {
    // Event version unsupported by current catalog
    console.error(`Unsupported contract event version: ${error.version}`);
  } else if (error instanceof ContractEventError) {
    // Base contract event error catch-all
    console.error("Contract event error:", error.message);

  // ── Webhook Verification Errors ────────────────────────────────────────────
  } else if (error instanceof TalosWebhookError) {
    // Signature mismatch, replay attack, or timestamp skew
    console.error(`Webhook verification failed [${error.code}]:`, error.message);

  // ── Seller Quote Commerce Errors ───────────────────────────────────────────
  } else if (error instanceof SellerQuoteError) {
    // Seller quote construction or validation failed
    console.error(`Seller quote invalid [${error.code}] on field "${error.field ?? "unknown"}":`, error.message);

  // ── Persistence Errors ─────────────────────────────────────────────────────
  } else if (error instanceof SqliteSeenStoreError) {
    // SQLite seen-store query or connection failure
    console.error(`SQLite seen-store error [${error.code}]:`, error.message);

  // ── Chaos & Drift Errors ───────────────────────────────────────────────────
  } else if (error instanceof ChaosInjectedError) {
    // Synthetic fault injected during testing
    console.info(`Chaos fault injected [${error.faultType}]:`, error.message);
  } else if (error instanceof DriftError) {
    // Runtime API response schema drift detected
    console.error(`Schema drift detected on route ${error.routeKey}:`, error.violations);

  // ── Standard Uncaught Errors ───────────────────────────────────────────────
  } else if (error instanceof Error) {
    console.error("Standard error encountered:", error.message);
  } else {
    throw error;
  }
}
```

A compile-ready, runnable example is available at [packages/sdk/examples/08-error-handling-and-retries.ts](./examples/08-error-handling-and-retries.ts).

Alternatively, use the stable `error.code` string discriminator in `switch` statements:

```typescript
switch (error.code) {
  case "rate_limit_error":     return scheduleRetry(error.retryAfterMs);
  case "validation_error":     return showFormErrors(error.issues);
  case "payment_error":        return promptForPayment(error.challenge);
  case "authentication_error": return refreshApiKey();
  case "forbidden":            return alertForbidden();
  case "transport_error":      return scheduleRetry(2000);
  case "timeout_error":        return scheduleRetry(2000);
  case "capability_error":     return failFast(error); // endpoint can't serve this call
  default:
    throw error;
}
```

### Per-request endpoint capability negotiation

Every read/write/list call accepts an optional `requireCapabilities` field on
its per-call options (`ReadOptions`, `WriteOptions`, `CursorRequestOptions`).
After a 2xx response, the client reads a **bounded** capability snapshot from
the response headers and fails explicitly when a required capability is not
advertised — before the body is consumed, so a caller never acts on a response
from an endpoint it cannot safely talk to.

The endpoint advertises capabilities via two response headers:

- `x-talos-api-version` — a single version string (e.g. `"v1"`).
- `x-talos-features` — a comma-separated list of feature flags.

Both are trimmed on read; feature flags are deduplicated and bounded in count
and length so a hostile or misconfigured endpoint cannot exhaust memory.
Matching is exact and case-sensitive after trimming. A mismatch throws a
`TalosCapabilityError` (code `capability_error`, not retryable) carrying the
`required` constraints and the bounded `available` snapshot the endpoint
actually returned.

```typescript
import { TalosCapabilityError } from "@talos-protocol/sdk";

try {
  const talos = await client.getTalos("talos-1", {
    requireCapabilities: {
      apiVersion: "v1",          // single version, or ["v1", "v2"]
      features: ["streaming"],   // every flag must be advertised
    },
  });
} catch (error) {
  if (error instanceof TalosCapabilityError) {
    // Deterministic endpoint state — do not retry.
    log.error("endpoint missing capability:", error.message, error.available);
  }
}
```

`requireCapabilities` is purely opt-in: omit it to preserve the prior
accept-any-2xx behavior. A capability mismatch is never retried and never
routed to the `onError` observer (the endpoint returned a usable 2xx). The
pure parsers `parseEndpointCapabilities`, `satisfiesCapabilities`, and
`describeCapabilityMismatch` are exported for direct testing.

---

### Synthetic event-stream fault fixtures

The SDK exports a deterministic, network-free fixture kit for exercising SSE
and reconnect behavior:

```typescript
import {
  getEventStreamFaultFixture,
  createSyntheticEventStreamTransport,
  TalosEventStream,
} from "@talos-protocol/sdk";

const fixture = getEventStreamFaultFixture("reconnect-race")!;
const transport = createSyntheticEventStreamTransport(fixture);
const stream = new TalosEventStream("http://synthetic.invalid", {
  fetch: transport.fetch,
  maxReconnectAttempts: 1,
  jitter: false,
});
```

The kit includes `truncated-frame`, `history-gap`, and `reconnect-race`
fixtures. Fixtures are immutable, deterministic, and contain no secrets or
network endpoints. History gaps expose missing numeric event IDs; reconnect
fixtures replay synthetic frames and verify `Last-Event-ID` handling.

---

### Total request deadline

`timeoutMs` is one wall-clock budget for the complete SDK call, not a fresh
timeout for every fetch attempt. It covers request signing, retry backoff,
fetch, response-body parsing, and (for `purchaseServiceWithPayment`) the x402
challenge and proof hops. When the budget expires, outstanding work is
aborted and the call rejects with `TalosTimeoutError`; no later retry is sent.
A per-call `timeoutMs` overrides the client default, and `timeoutMs: 0`
disables the deadline for that call.

### Retry policy resolution and mechanics

`TalosClientOptions` supports two complementary retry systems, both validated and bounded at construction:

1. **Status-Code Policy (`retryPolicy`)** — resolved via `resolveRetryPolicy()`:
   - **Active by default** (`maxAttempts: 3`).
   - Retries HTTP status codes `[429, 500, 502, 503, 504]`.
   - Restricted to idempotent HTTP methods (`["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]`). Mutating `POST` requests without an explicit idempotency policy are never retried.
   - Automatically disabled if the caller configures `retry` without providing a `retryPolicy`.

2. **Typed-Error Bounded Policy (`retry`)** — resolved via `resolveRetryOptions()`:
   - Driven by `error.isRetryable === true` (`TalosRateLimitError`, `TalosServerRetryableError`, `TalosTransportError`, `TalosTimeoutError`).
   - Disabled by default (`maxAttempts: 1`).
   - When enabled, only retries `GET`, `HEAD`, and `OPTIONS` unless opted out via `idempotentOnly: false`.
   - Parses the `Retry-After` response header via `parseRetryAfter()` on **any** status carrying it (including `503` maintenance windows per RFC 9110 §10.2.3), clamping the delay to `maxRetryAfterMs`.
   - Applies exponential backoff `baseDelayMs * 2^(attempt - 1)` bounded by `maxDelayMs`, with full random jitter.
   - Fires `onRetry` and `onError` observer callbacks for telemetry, structured logging, and APM metrics.
   - `onRetry` receives `{ attempt, reason, nextDelayMs, delayMs, metadata, error }`.
     `metadata` is secret-free (`code`, `status`, `isRetryable`, and optional `retryAfterMs`);
     the compatibility `error` and `delayMs` fields are redacted, and no Authorization
     headers, request/response bodies, payment payloads, or cause values are exposed.

```typescript
import {
  TalosClient,
  resolveRetryPolicy,
  resolveRetryOptions,
} from "@talos-protocol/sdk";

// Helper functions resolve and validate retry configurations:
const statusPolicy = resolveRetryPolicy({
  maxAttempts: 3,
  retryStatusCodes: [429, 502, 503, 504],
});

const typedPolicy = resolveRetryOptions({
  maxAttempts: 4,
  idempotentOnly: true,
  baseDelayMs: 200,
  maxDelayMs: 5_000,
  maxRetryAfterMs: 30_000,
});

const client = new TalosClient({
  baseUrl: "https://talos-stellar.vercel.app",
  apiKey: process.env.TALOS_KEY!,
  timeoutMs: 30_000, // total request deadline, including retries and signing

  // Status-code driven policy (active by default):
  retryPolicy: {
    maxAttempts: 3,
    baseDelayMs: 100,
    maxDelayMs: 1_000,
    retryMethods: ["GET", "HEAD", "PUT", "DELETE", "OPTIONS"],
    retryStatusCodes: [429, 500, 502, 503, 504],
    onRetry: ({ attempt, reason, nextDelayMs, metadata }) => {
      console.warn(
        `[Status Retry ${attempt}] ${reason} in ${nextDelayMs}ms (${metadata.status})`,
      );
    },
  },

  // Typed-error driven policy:
  retry: {
    maxAttempts: 4,           // initial request + 3 retries (capped at 8)
    idempotentOnly: true,     // never retry POST/PATCH without explicit override
    maxRetryAfterMs: 60_000,  // upper bound on server-supplied Retry-After
    baseDelayMs: 500,         // exponential backoff base delay
    maxDelayMs: 8_000,        // maximum backoff delay
    jitter: 0.25,             // ±25% random jitter
    onRetry: ({ attempt, reason, nextDelayMs, metadata }) => {
      console.warn(
        `[Retry ${attempt}] ${reason} in ${nextDelayMs}ms due to ${metadata.code} (${metadata.status})`,
      );
    },
  },

  onError: ({ error, path, method, attempt, durationMs }) => {
    metrics.increment("talos_sdk.error", {
      code: error.code,
      status: String(error.status),
      retryable: String(error.isRetryable),
      path,
      method,
      attempts: String(attempt),
    });
  },
});

// Inspect the resolved, active policies:
const activeStatusPolicy = client.getRetryPolicy();
const activeTypedPolicy = client.getRetryOptions();
```

### Rate-Limit Observability

The API advertises quota state on every response via `X-RateLimit-Limit`,
`X-RateLimit-Remaining`, and `X-RateLimit-Reset`. The SDK parses those headers
into a typed `RateLimitInfo` so callers can throttle themselves *before*
hitting a 429 — no need to re-read raw headers.

```typescript
import { TalosClient } from "@talos-protocol/sdk";

const client = new TalosClient({
  baseUrl: "https://talos-stellar.vercel.app",
  apiKey: process.env.TALOS_KEY!,
  onResponse: ({ status, method, path, rateLimit }) => {
    if (!rateLimit?.remaining) return;
    metrics.gauge("talos_sdk.rate_limit_remaining", rateLimit.remaining, {
      method,
      path,
      status: String(status),
    });
  },
});

await client.listTaloses({ limit: 10 });
client.getLastRateLimit(); // → { limit: 100, remaining: 99, resetAt: 1_700_000_000_000 }
```

- `onResponse` fires for **every** HTTP response — success or failure, and once
  per retry attempt — with `{ path, method, status, attempt, durationMs, rateLimit? }`.
- On 429s the same snapshot is available as `error.rateLimit` (and
  `TalosRateLimitError.limit` / `.remaining` / `.resetAt`), and on
  `onError` events as `event.rateLimit`.
- `client.getLastRateLimit()` returns the most recent snapshot seen; responses
  without the headers leave the previous value intact.
- `parseRateLimit(headers)` is exported for callers that manage their own
  `fetch` calls.
- Headers are optional: a response that omits them yields `undefined` rather
  than throwing.

**Retry semantics (deterministic & bounded):**
- Only retries when `err.isRetryable === true` (429, 502/503/504, transport,
  timeout).
- Only retries when `idempotentOnly === true` (default) **and** the method is
  `GET`/`HEAD`/`OPTIONS` — POST/PUT/PATCH/DELETE are never retried without
  explicit opt-out via `idempotentOnly: false`.
- `maxAttempts` is hard-capped at 8 regardless of user input.
- Server-supplied `Retry-After` is honored (clamped to `maxRetryAfterMs`).
- Exponential backoff `baseDelayMs * 2^(attempt-1)` capped at `maxDelayMs`.
- `timeoutMs` is the total request budget, including retry waits. If a retry
  delay is equal to or longer than the remaining budget, the SDK stops without
  sleeping or issuing another request and throws `TalosDeadlineExceededError`.
  The error carries the final response's status, body, sanitized headers,
  request ID, retry hint, and parsed data.
- Validation/auth/conflict/payment errors are **never** retried.

### Privacy

Error bodies are sanitized before being surfaced:

- Parsed JSON is run through `redactSecrets`, which replaces common secret
  fields (`token`, `authorization`, `secret`, `api_key`, `password`,
  `signature`, etc.) with `[REDACTED]` recursively.
- Non-JSON bodies are collapsed to a single line.
- All bodies are truncated to {@link MAX_BODY_BYTES} (1024) with a
  `…[truncated]` marker.
- Only a fixed set of response headers is preserved.
- Request bodies are **never** included.

## Deterministic HTTP Transcript Recorder & Replayer

For SDK support cases and reliable diagnostics, `TalosClient` supports recording sanitized HTTP transcripts and deterministically replaying synthetic responses without requiring network access.

### Privacy & Safety Guarantees
- **No private request bodies**: Request payloads are **never recorded** (omitted completely).
- **Sanitized paths**: Sensitive credential parameters in query strings (`token`, `apiKey`, `signature`, `payment`, etc.) are automatically replaced with `[REDACTED]`.
- **Sanitized headers**: Headers such as `Authorization`, `X-Api-Key`, `Cookie`, and `X-Payment` are redacted in both request and response records.
- **Accurate timings**: Records exact `durationMs` and ISO 8601 `startedAt` timestamps.

### Recording Transcripts

Enable recording on `TalosClient`:

```typescript
import { TalosClient } from "@talos-protocol/sdk";

const client = new TalosClient({
  baseUrl: "https://talos-stellar.vercel.app",
  apiKey: process.env.TALOS_API_KEY,
  recorder: true, // or pass { maxEntries: 100, captureResponseBody: true }
});

// Perform operations normally
await client.getPendingJobs();
await client.getTalos("talos-123");

// Export transcript for support investigation
const transcript = client.getTranscript();
console.log(client.exportTranscript());
```

### Deterministic Replay

Replay recorded synthetic responses in unit tests, staging environments, or support reproducer scripts:

```typescript
import { TalosClient, createTranscriptReplayer } from "@talos-protocol/sdk";

// Replay directly with TalosClient (no network calls made)
const replayClient = new TalosClient({
  baseUrl: "https://talos-stellar.vercel.app",
  replayTranscript: transcript,
});

const jobs = await replayClient.getPendingJobs();

// Or create a custom fetch replayer function:
const mockFetch = createTranscriptReplayer(transcript, { strategy: "fifo" });
```

### Migration / Rollback

This version is **fully backward-compatible**:

- All previous public APIs keep their signatures and return types.
- `TalosAPIError` still has the `(status, body, path)` constructor — old
  `catch (e) { if (e instanceof TalosAPIError) … }` blocks keep working.
- The existing `Error.message`, `body`, and SDK `code` discriminator retain
  their prior behavior. Read the new `apiMessage` and `apiCode` fields for the
  corresponding server-envelope values; `requestId`, retry headers, and
  `TalosValidationError.issues` remain supported.
- New fields (`code`, `isRetryable`, `retryAfterMs`, `rateLimit`, `requestId`,
  `headers`, `data`) are additive.
- `retryAfterMs` is now populated for every error status that carries a
  `Retry-After` header, not only 429 — this can only add a previously-`undefined`
  value, so it does not change behavior for any existing check of the form
  `if (error.retryAfterMs) { … }`.
- Legacy error messages (`"Network error"`, `"Aborted"`, `"Request timeout"`,
  `"Invalid x402 challenge"`) are preserved so existing
  `rejects.toThrow("…")` assertions stay green.

Rollback is safe: revert the SDK version pin in `package.json`. No server-side
migration is required — the new client simply stops surfacing typed
subtypes.

## License

MIT
