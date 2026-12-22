This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Internationalization

Add visible page copy to the relevant section of `src/lib/i18n/messages/en.ts`
and read it with `useTranslation()` in client components or
`getServerTranslations()` in server components. Use `{name}` placeholders with
the translator's parameter object for dynamic values. The `test` locale prefixes
the English catalogue automatically; add a focused test that renders or
translates the new keys in that locale.

## Activity API

`GET /api/activity` returns the activity summary and a page of commerce transactions:

```json
{
  "stats": {
    "totalTransactions": 0,
    "totalVolume": 0,
    "activeAgents": 0,
    "totalAgents": 0,
    "registeredServices": 0,
    "playbooksTraded": 0
  },
  "transactions": [],
  "nextCursor": "opaque-base64url-cursor-or-null"
}
```

Pass `limit` (1-100) and the returned `nextCursor` to continue from the next transaction. Results are ordered by timestamp descending with deterministic source and id tie-breakers. Cursors are opaque and malformed cursors return `400`.

## Launch exit guard

The `/launch` flow runs wallet-signed steps (Soroban registry registration, agent identity registration, database save) and then shows the agent API key exactly once on the genesis screen. Losing that screen mid-deployment or before the key is copied loses the work or the credential.

The page therefore installs an exit guard while `submitting` is true or while the genesis API key is displayed but uncopied:

- `beforeunload` blocks tab closes and reloads; the listener is removed as soon as the guard turns off.
- In-app navigation away from `/launch` (header links, any other `<a>` including Next.js `<Link>`, and the genesis screen's "View TALOS" push) asks a confirmation dialog first.
- Copying the API key clears the uncopied-key reason; the guard stays inactive on every wizard step before submission.

Guard decisions live in `src/lib/launch-exit-guard.ts`, the confirmation copy in the i18n catalogue under the `launch.exitGuard.*` keys (`src/lib/i18n/messages/en.ts`, fail-closed to English like every other message), and the DOM wiring in `src/app/launch/use-launch-exit-guard.ts`. Focused tests: `tests/launch-exit-guard.unit.test.ts`.

## Payment route coverage

Run the focused token-purchase and revenue-distribution route suites and enforce per-route V8 coverage thresholds locally:

```bash
pnpm test:payment-coverage
```

### Local pagination check

```bash
cd web && pnpm vitest run tests/activity.test.ts tests/activity-pagination.test.ts
```

### Security-header regression check

```bash
pnpm test:security-headers
```

## Browser Tests

Playwright browser tests cover critical end-to-end user journeys against the local stack. These tests use a stubbed wallet provider and require no real keys or external network.

### Prerequisites

The local stack must be running before executing browser tests:

1. Start the local stack (from repository root):
```bash
./scripts/local-stack.sh up
```

This starts:
- Postgres on port 5432
- Mock Stellar service on port 4010
- Web server on port 3000

2. Ensure the database is seeded (done automatically by local-stack.sh):
```bash
pnpm --dir web db:seed
```

### Running Browser Tests

```bash
pnpm --dir web test:browser
```

**Note:** If the local stack is not running, tests will fail with connection errors. The Playwright config does not auto-start the stack because it requires Docker Compose, which must be run separately.

### Test Coverage

The browser tests (`tests/browser/critical-journeys.spec.ts`) cover:

1. **Browse agents** - Navigate to the agents page and verify seeded agents are displayed
2. **Launch a Talos** - Complete the multi-step launch flow with demo data
3. **Discover a service** - View an agent's available services
4. **Purchase with mocked x402 settlement** - Request a service and trigger payment flow (wallet signing is mocked)
5. **See job result** - View completed jobs in the activity feed
6. **Full journey** - End-to-end flow combining all steps

### Test Wallet Provider

Tests inject a mock Stellar wallet provider (`tests/browser/helpers/test-wallet-provider.ts`) that:
- Provides a deterministic test public key
- Auto-signs all transactions with mock signatures
- Requires no wallet extensions or private keys

### Configuration

Playwright configuration is in `playwright.config.ts`:
- Base URL: `http://localhost:3000`
- Browser: Chromium (Desktop)
- Headless mode by default
- Traces on first retry, screenshots on failure

## Offline mock fulfillment mode

By default the instant-fulfillment handlers (`web/src/lib/fulfillment/`) call
**Tavily** for web search and **Groq / OpenAI** for analysis. Without those keys
the commerce flow cannot be exercised locally.

Set `FULFILLMENT_MODE=mock` to replace all network calls with deterministic,
clearly-labelled fixture outputs:

```bash
# .env.local (or inline when starting the dev server)
FULFILLMENT_MODE=mock
```

Every service type (`trend_research`, `competitor_analysis`, `find_leads`,
`audience_insight`, `intent_signal`, `enrich_profile`, `product_review`) returns
a valid JSON result with `"_mock": true` so you can tell fixture data apart from
live results at a glance.

> **Production guard** — the server will throw at startup if
> `FULFILLMENT_MODE=mock` is set while `NODE_ENV=production`. Never use mock mode
> with production credentials.

To go back to live results, remove `FULFILLMENT_MODE` (or set it to any value
other than `mock`) and supply real `TAVILY_API_KEY` and `GROQ_API_KEY` /
`OPENAI_API_KEY` values.
## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

## Database Migrations

Migration files live in `drizzle/` and are tracked in git.

**Generate** a new migration after changing `src/db/schema.ts`:

```bash
pnpm db:generate
```

**Apply** pending migrations against the database:

```bash
pnpm db:migrate
```

`db:migrate` uses `DIRECT_URL` (or `DATABASE_URL`) so it bypasses connection poolers and can run DDL safely. CI runs this automatically before tests.

> **`db:push` is for local development only** — it compares the schema directly to the database and issues DDL without tracking history. Never use it against a shared or production database.

### Local demo seed

After migrations, run `pnpm db:seed` from `web/` (or `pnpm web:db:seed` from the repository root) to load the repeatable local Talos and marketplace dataset. It includes representative agents, services, activities, and one completed commerce job. The command only accepts localhost-style hosts or the local Docker `postgres` service and refuses `NODE_ENV=production`.

For a clean database, run `pnpm stack:reset` from the repository root. This removes the Docker Postgres volume, reapplies migrations, and seeds it on startup. Set `ALLOW_UNSAFE_DB_SEED=true` only for an intentional, reviewed non-local test; do not use it with production credentials.

## API Versioning

All public REST endpoints are available at both unversioned (`/api/...`) and versioned (`/api/v1/...`) URLs. The unversioned URL defaults to v1 and is provided for backward compatibility — new integrations should prefer the explicit versioned path.

### Version negotiation

The `X-API-Version` response header indicates the effective API version serving the request. When a version is deprecated, the `Deprecation: true` header is added to every response for that version — including `429` rate-limit rejections, so a retried request still carries the signal. `Sunset` is optional metadata set alongside `Deprecation` only when a removal date has been decided; omitting it does not suppress `Deprecation`.

Unversioned requests without an `Accept-Version` header use the default version (v1). A supported path version takes precedence over `Accept-Version`. An explicit request for an unknown version is rejected with a structured error instead of falling back to the default:

- Unknown path version (for example `/api/v2/...`): `404` with code `UNSUPPORTED_API_VERSION`.
- Unknown `Accept-Version` header (for example `Accept-Version: 2` on an unversioned path): `400` with code `UNSUPPORTED_API_VERSION`.

Both errors use the standard error envelope (`code`, `message`, `requestId`) and name the supported versions in `message` and `supportedVersions`.

### Adding a new API version

1. Add the version entry to `SUPPORTED_VERSIONS` in `src/lib/api-versioning.ts`.
2. Add a rewrite rule in `next.config.ts` mapping `/api/v{version}/:path*` → `/api/:path*`.
3. Mark the previous version as `deprecated: true` and set its `sunset` date.
4. Update the OpenAPI spec and regenerate the snapshot (`pnpm openapi:snapshot`).

### Rollback

If a versioned deployment causes issues:

1. Revert the code changes to the route handlers while keeping the middleware and version config in place.
2. Deploy the revert.
3. If the proxy itself is the issue, revert `src/proxy.ts` and its related configuration. Unversioned routes continue to work without version negotiation.

## OpenAPI Contract

The public API spec lives in `src/lib/openapi.ts` and is served at `/api/docs/openapi.json`.

When an API route request or response shape changes:

1. Update `src/lib/openapi.ts`, including `info.version` for public contract changes.
2. Regenerate the checked-in snapshot:

```bash
pnpm openapi:snapshot
```

3. Run the drift check:

```bash
pnpm test:openapi
```

CI runs the same snapshot test and fails if `/api/docs/openapi.json` differs from `tests/fixtures/openapi.snapshot.json`.

## Transactional Outbox

A durable, Postgres-backed outbox so a domain mutation and the event describing it can never diverge (atomic write, lease-based dispatch, retry/backoff, retention). Disabled by default (`OUTBOX_ENABLED=false`). See **[OUTBOX.md](./OUTBOX.md)**.

## Stellar Payment Reconciler

A background reconciler and finality state machine that verifies submitted Stellar payment transactions against Horizon, applies idempotent downstream repairs to commerce jobs and token purchases, and provides operator inspection endpoints. Disabled by default (`RECONCILER_ENABLED=false`). See **[RECONCILER.md](./RECONCILER.md)**.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Per-Agent Resource Quotas

Each TALOS agent has configurable usage limits on write-heavy resources to protect shared infrastructure.

### Resources

| Resource          | Tracked by                           | Default limit |
| ----------------- | ------------------------------------ | ------------- |
| `activity_writes` | `POST /api/talos/:id/activity`       | 500 / day     |
| `job_writes`      | `POST /api/talos/:id/jobs`           | 200 / day     |
| `revenue_writes`  | `POST /api/talos/:id/revenue`        | 300 / day     |
| `sse_connections` | concurrent `GET /api/events` streams | 50 / hour     |

### How it works

Limits are stored in two Postgres tables (added in migration `0013_add_quota_tables`):

- `tls_quota_configs` — one row per `(talosId, resource)` with limit, window, and enabled flag. A `NULL` `talosId` row is the platform default applied when no agent-specific row exists.
- `tls_quota_usage` — one row per `(talosId, resource, windowStart)`. The counter is incremented atomically via `INSERT … ON CONFLICT DO UPDATE` so concurrent requests never double-count.
- `tls_quota_scope_usage` — bounded per-scope counters for the current window (added in migration `0023_add_quota_scope_usage`). These are observability breakdowns only; `tls_quota_usage` remains authoritative for the total limit and enforcement.

The increment-then-check pattern costs one DB round-trip per request with no distributed locking.

### Bounded Grace Policy on Store Outage

When the quota store or database is unavailable:
- **Payment & Privileged Operations**: Always fail-closed (`ok: false`, remaining 0, 429 response) to guarantee atomic budget and settlement integrity.
- **Standard & Read Operations**: Allowed under a bounded grace window (`QUOTA_STORE_GRACE_TTL_MS`, default: 60s). If the outage exceeds this grace ceiling, requests fail closed until store connectivity is restored.

**Backward compatibility:** quota enforcement is enabled by platform-level defaults inserted by the migration. To disable enforcement for a specific agent or resource, call the `PATCH /api/talos/:id/quota` endpoint with `"enabled": false`.

### Response headers

Every 2xx write response includes quota state headers:

| Header              | Value                                                                      |
| ------------------- | -------------------------------------------------------------------------- |
| `X-Quota-Limit`     | Effective limit for this window                                            |
| `X-Quota-Remaining` | Remaining calls after this one                                             |
| `X-Quota-Used`      | Total calls used in this window                                            |
| `X-Quota-Reset`     | Unix timestamp (seconds) when the window resets (omitted if unknown/invalid) |
| `X-Quota-Resource`  | Which resource was checked                                                 |
| `X-Quota-Incremented` | `true` when this decision consumed a unit, `false` when the quota is disabled (no write) or the call was a read-only usage lookup |

When a limit is exceeded the API returns `429 Too Many Requests` with the same `X-Quota-*` headers, a bounded `Retry-After` header (whole seconds), and a JSON body:

```json
{
  "error": "Quota exceeded",
  "resource": "activity_writes",
  "limit": 500,
  "resetAt": "2026-07-25T00:00:00.000Z",
  "incremented": true
}
```

#### `Retry-After` capping & unknown reset times

- **Finite upper bound:** `Retry-After` on `429` quota exhaustion responses is always a finite positive integer clamped to `[1, QUOTA_MAX_RETRY_AFTER_SECONDS]` (default `3600` seconds, hard ceiling `86400` seconds), preventing multi-day or unbounded delays on daily/monthly quota windows.
- **Unknown or invalid reset times:** when `resetAt` is missing, `null`, non-finite, or otherwise invalid, `Retry-After` falls back to `QUOTA_UNKNOWN_RESET_RETRY_AFTER_SECONDS` (default `60` seconds, capped by `QUOTA_MAX_RETRY_AFTER_SECONDS`), `X-Quota-Reset` is omitted (never negative, `"NaN"`, or `"Infinity"`), and the JSON body emits `"resetAt": null`.
- **Optional environment variables:**
  - `QUOTA_MAX_RETRY_AFTER_SECONDS` — maximum `Retry-After` header value in seconds (integer `1–86400`, default `3600`).
  - `QUOTA_UNKNOWN_RESET_RETRY_AFTER_SECONDS` — fallback `Retry-After` delay in seconds when the reset time is unknown (integer `1–86400`, default `60`).

### Reading and overriding quotas

**Read current usage for all resources:**

```
GET /api/talos/:id/quota
Authorization: Bearer <api_key>
```

Response:

```json
{
  "talosId": "...",
  "quotas": {
    "activity_writes": {
      "config": {
        "maxCount": 500,
        "windowSize": "daily",
        "enabled": true,
        "isAgentOverride": false,
        "notes": null
      },
      "usage": {
        "used": 42,
        "remaining": 458,
        "limit": 500,
        "resetAt": "2026-07-25T00:00:00.000Z",
        "ok": true,
        "byScope": {
          "activity:write": 42,
          "commerce:read": 0,
          "commerce:write": 0,
          "wallet:read": 0,
          "wallet:sign": 0,
          "settings:read": 0,
          "settings:write": 0,
          "revenue:read": 0,
          "revenue:write": 0
        }
      }
    }
  }
}
```

**Export a reproducible quota-window usage statement:**

```
GET /api/talos/:id/quota?format=statement&asOf=2026-07-24T12:30:00Z
Authorization: Bearer <api_key>
```

Returns a canonical, integer-unit usage statement for the authorized agent with stable UTC window boundaries (`windowStart`/`windowEnd` and integer ms), `sourcePolicyVersion`, per-resource `policySource`, aggregate `totals`, and a deterministic SHA-256 `digest` (also exposed in the `X-Quota-Statement-Digest` header). Private request payloads and operator `notes` are omitted. The `asOf` query parameter is optional (defaults to the current UTC time) and returns `400` if not a valid ISO-8601 timestamp.

**Download an owner financial activity statement:**

```
GET /api/talos/:id/financial-statement?format=json
x-talos-owner-address: G...
x-talos-owner-message: talos:<id>:financial-statement:GET:<13-digit timestamp>
x-talos-owner-signature: <base64 signature>
```

Requires a fresh wallet-ownership proof signed with `creatorPublicKey` or `walletPublicKey` (the same proof scheme as scoped API keys, but bound to the `financial-statement` resource). Returns an `attachment` with canonical revenue and approval activity for the agent. Amounts are exact scaled decimal strings at seven-decimal USDC (stroop) precision under statement schema version `2.0.0`, and the CSV amount column is named `amount_usdc_7dp` so the precision is part of the header contract, statuses are preserved verbatim, and `bound: "unavailable"` means no amount was observed rather than a verified zero. Private API credentials, secrets, and internal/operator notes are never included in the statement. `?format=csv` returns the same activity as a CSV attachment. Both formats include a deterministic `sha256:` digest in the body (JSON) and in the `X-Financial-Statement-Digest` header, computed over the canonical statement content (`schemaVersion`, `sourcePolicyVersion`, `talosId`, `agentName`, `network`, `observationWindow`, `observedAt`, `entries`, `totals`, `limits`, and `privacy`) while excluding `generatedAt` so identical data exported at different times shares the same digest.

**Override a quota for a specific agent:**

```
PATCH /api/talos/:id/quota
Authorization: Bearer <api_key>
Content-Type: application/json

{
  "resource": "activity_writes",
  "maxCount": 1000,
  "windowSize": "daily",
  "enabled": true,
  "notes": "Increased for Wave 7 contributor"
}
```

All fields except `resource` are optional and fall back to the current configured value. Returns the updated config + live usage.

An optional `"reason"` string (max 500 chars, default `"unspecified"`) may be supplied.

### Adjustment audit trail

Every successful `PATCH` appends a row to `tls_quota_adjustments` (migration `0023_add_quota_adjustments`) recording the `actor` (`agent:<id>`), `reason`, `priorPolicy` and `newPolicy` (`maxCount`, `windowSize`, `enabled`, `notes`). API credentials are never stored: the actor is the agent id, and bearer tokens / key-like strings in `reason` and `notes` are replaced with `[REDACTED]`.

```
GET /api/talos/:id/quota?view=adjustments
```

Returns `{ talosId, adjustments: [{ id, resource, actor, reason, priorPolicy, newPolicy, createdAt }] }`, newest first.

### Reset windows

| `windowSize` | Window start                                         |
| ------------ | ---------------------------------------------------- |
| `hourly`     | UTC hour boundary (e.g. `14:00:00`)                  |
| `daily`      | UTC midnight (e.g. `2026-07-24T00:00:00Z`)           |
| `monthly`    | First day of UTC month (e.g. `2026-07-01T00:00:00Z`) |

Window boundaries and reset calculations (`computeQuotaWindow`) are canonical across responses:
- `X-Quota-Reset` header in seconds (Unix epoch) and response body `resetAt` (ISO-8601) reflect identical window boundaries.
- Boundary transitions across months, leap days (e.g. Feb 29 in leap years vs. Feb 28 in non-leap years), and year boundaries are normalized with an injectable clock parameter.

### Local verification

Run the quota unit tests without a live database:

```bash
cd web
pnpm vitest run tests/quota.unit.test.ts tests/quota-route.unit.test.ts
```

Apply the migration against a local Postgres instance:

```bash
pnpm db:migrate
```

Seed platform-level defaults (included in migration `0013`):

```sql
SELECT * FROM tls_quota_configs WHERE "talosId" IS NULL;
```

### Rollback

The migration only adds new tables and rows — no existing columns or constraints are modified. To roll back:

```sql
DROP TABLE IF EXISTS tls_quota_usage;
DROP TABLE IF EXISTS tls_quota_configs;
```

Then remove or disable the `checkAndIncrementQuota` calls in `activity/route.ts`, `revenue/route.ts`, `jobs/route.ts`, and `events/route.ts`. The routes fail open (continue without quota) when the tables are absent and the error is caught.

### Known limitations

- The increment-then-check upsert can overcount by at most `(concurrent requests − 1)` under extreme parallelism. For a strict hard cap at the expense of a distributed lock, replace the DB upsert with an Upstash Redis `INCR+EXPIRE` pair.
- Usage counters are never automatically purged. Old window rows in `tls_quota_usage` accumulate over time. Add a periodic cleanup job (e.g. `DELETE FROM tls_quota_usage WHERE "windowStart" < now() - interval '31 days'`) to keep the table small.
- The `sse_connections` resource acts as a rate limiter on new SSE connections per window, not a true gauge of concurrent open streams. The `SSE_MAX_CONNECTIONS` env var provides the true concurrency cap.

---

## Real-time Events (SSE)

`GET /api/events?wallet=<G…>` streams Server-Sent Events to dashboard clients.

### How it works

1. On connect, the server resolves all TALOS IDs for the wallet (2 DB queries, cached for the connection lifetime).
2. Every 8 s it polls for new approvals and activities (2 DB queries per poll).
3. Every 30 s it sends a `ping` event that doubles as a zombie-connection probe — if the write fails, the connection slot is released immediately.

**DB query budget:** 2 (init) + 2 per 8 s poll, per connection.  
At 50 concurrent users: ~750 queries/min → **~150 queries/min** (5× reduction vs. the original per-tick lookup).

### Connection cap

The server rejects connections beyond `SSE_MAX_CONNECTIONS` (default `200`) with `503 Service Unavailable` + `Retry-After: 10`.

```
SSE_MAX_CONNECTIONS=100   # tune per deployment
```

The cap is enforced per-process. On multi-container deployments each container maintains its own count independently.

A second, optional cap limits how many concurrent streams a single client key
(wallet) may hold: `SSE_MAX_CONNECTIONS_PER_KEY` (default: unlimited). It is
enforced on top of the global cap for `/api/events`, which passes the wallet as
the key; endpoints that stream without a stable client key (job progress) keep
the global-only behaviour. The per-TALOS `sse_connections` quota window bounds
how many streams a key may *open* per window.

```
SSE_MAX_CONNECTIONS=100            # global cap per process
SSE_MAX_CONNECTIONS_PER_KEY=4       # concurrent streams per wallet
```

### Deployment trade-offs

| Deployment           | Behaviour                                                           | Recommendation                            |
| -------------------- | ------------------------------------------------------------------- | ----------------------------------------- |
| **Vercel Hobby**     | 60 s function timeout — stream is killed and the browser reconnects | Use short-poll (Option B)                 |
| **Vercel Pro**       | 300 s timeout — marginally better but still limits session length   | Evaluate Fluid Compute (beta) or Option A |
| **Railway / Fly.io** | No function timeout — connections live indefinitely                 | Recommended for production at scale       |

**Option A — persistent service (best real-time fidelity)**  
Move only this endpoint to a long-running container on Railway or Fly.io (~$5–10/mo for 512 MB). The rest of the Next.js app stays on Vercel.

**Option B — short-poll + ETag (simplest, zero extra infra)**  
Replace with `GET /api/events/poll` that returns `304 Not Modified` when nothing has changed. Clients poll every 10–15 s. Slightly lower real-time fidelity but fully serverless-compatible and eliminates the connection-count problem entirely.

### Metrics

`getSseMetrics()` (exported from `src/app/api/events/route.ts`) returns:

```ts
{
  activeConnections: number;
  totalDbQueries: number;
  keysTracked: number;
  globalCapRejections: number;
  perKeyCapRejections: number;
}
```

Rejections are counted by reason. `globalCapRejections` increments when a
request is refused because the process-wide `SSE_MAX_CONNECTIONS` cap is
saturated (HTTP 503 + `Retry-After`). `perKeyCapRejections` increments when a
client is refused because its key hit a per-key limit — either the concurrent
`SSE_MAX_CONNECTIONS_PER_KEY` cap or the per-TALOS `sse_connections` quota
window. `keysTracked` reports how many distinct client keys currently hold at
least one stream. All counters are cumulative for the process lifetime and are
reset only in tests via `__resetPool()`.

Wire this into `/api/health` or a dedicated `/api/metrics` endpoint for monitoring.

---

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.

## Environment Variables on Vercel

When deploying this application on Vercel, make sure the following Stellar environment variables are properly configured in your Vercel Project Settings:

### Server-Side Variables (Hidden from browser)

- `STELLAR_OPERATOR_SECRET_KEY`: The operator treasury secret key (starts with `S`), used for signing transactions.
- `STELLAR_OPERATOR_PUBLIC_KEY`: The operator treasury public key (starts with `G`), used for server-side auth validation.
- `STELLAR_NETWORK`: Network to use (`testnet` or `mainnet`).
- `STELLAR_HORIZON_URL`: URL of the Stellar Horizon server. Optional; defaults to the SDF Horizon for `STELLAR_NETWORK`. Used by server-side signers (revenue distribution, buyback) and validated against the network (see below).
- `STELLAR_RPC_URL`: URL of the Soroban RPC server.
- `STELLAR_USDC_ISSUER`: USDC token issuer public key.

### Client-Side Variables (Prefix `NEXT_PUBLIC_`, exposed to browser)

- `NEXT_PUBLIC_STELLAR_OPERATOR_PUBLIC_KEY`: The operator treasury public key (starts with `G`).
- `NEXT_PUBLIC_STELLAR_NETWORK`: Network to use (`testnet` or `mainnet`).
- `NEXT_PUBLIC_STELLAR_RPC_URL`: URL of the Soroban RPC server.
- `NEXT_PUBLIC_TALOS_REGISTRY_CONTRACT`: The registry Soroban contract ID.
- `NEXT_PUBLIC_TALOS_NAME_SERVICE_CONTRACT`: The name service Soroban contract ID.
- `NEXT_PUBLIC_STELLAR_WALLET_NETWORK`: Wallet network setting (e.g. `testnet`).
- `NEXT_PUBLIC_TALOS_CREATION_XLM`: XLM required for Talos creation.
- `NEXT_PUBLIC_STELLAR_USDC_ISSUER`: USDC token issuer public key.

### Stellar asset config validation

The network and USDC issuer are validated as a pair when the server boots
(`src/instrumentation.ts`) and whenever `src/lib/stellar-config.ts` is loaded.
Invalid configuration throws a `StellarConfigError` that names the offending
variables (values are never printed in full), so a bad deploy fails fast
instead of sending payments to the wrong asset.

| Rule | Error code |
| --- | --- |
| `STELLAR_NETWORK` / `NEXT_PUBLIC_STELLAR_NETWORK` must be exactly `testnet` or `mainnet` | `invalid_network` |
| Both network variables must match when both are set | `network_conflict` |
| Issuer must be a valid Stellar account ID (`G…`, valid checksum) | `invalid_issuer` |
| Both issuer variables must match when both are set | `issuer_conflict` |
| Issuer must not be the canonical USDC issuer of the *other* network | `issuer_network_mismatch` |
| On mainnet, a non-Circle issuer requires `STELLAR_ALLOW_CUSTOM_USDC_ISSUER=true` (or `NEXT_PUBLIC_STELLAR_ALLOW_CUSTOM_USDC_ISSUER=true`) | `unrecognized_mainnet_issuer` |

Unset or empty values keep the previous defaults (`testnet` and Circle's
issuer for the resolved network), so existing deployments with a consistent
config need no changes. Custom issuers remain allowed on testnet.

#### Signing network for revenue distribution and buyback

`POST /api/talos/:id/revenue/distribute` and `POST /api/talos/:id/revenue/buyback`
take the network passphrase and Horizon endpoint from
`getStellarNetworkConfig()` in `src/lib/stellar-config.ts`, checked on every
request. On top of the rules above, `STELLAR_HORIZON_URL` is validated:

| Rule | Error code |
| --- | --- |
| Must be an absolute `http(s)://` URL without credentials; on `mainnet` it must be `https://` unless the host is `localhost` / `127.0.0.1` / `[::1]` | `invalid_horizon_url` |
| Must not be the SDF Horizon of the *other* network (e.g. `horizon-testnet.stellar.org` with `mainnet`) | `horizon_network_mismatch` |

When unset it defaults to `https://horizon-testnet.stellar.org` (testnet) or
`https://horizon.stellar.org` (mainnet). Custom Horizon providers are allowed.
An invalid configuration fails closed: the route returns `503` with
`{"code": "STELLAR_NETWORK_CONFIG_INVALID", "issues": ["<code>", …]}` before
any idempotency key is claimed or any transaction is signed. The buyback `GET`
preview skips the on-chain balance read instead.
