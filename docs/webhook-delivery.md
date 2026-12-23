# Webhook Delivery System

## Architecture

The webhook delivery system enables TALOS agents to send signed event notifications to external URLs. It follows the same architectural patterns as the existing commerce job system (lease-based polling, fencing tokens, exponential backoff).

### Components

```
┌─────────────┐     emitWebhookEvent()     ┌───────────────────┐
│  Event Source│ ──────────────────────────▶│  DB Delivery Queue│
│ (approval,   │                            │ (pending/failed)  │
│  revenue,    │                            └────────┬──────────┘
│  activity,   │                                     │
│  dividend)   │                                     ▼ poll
└─────────────┘                            ┌───────────────────┐
                                           │  Worker Polls     │
                                           │ GET /deliveries/  │
                                           │   pending         │
                                           └────────┬──────────┘
                                                    │ claim + deliver
                                                    ▼
┌─────────────┐     POST payload + HMAC      ┌───────────────────┐
│  Subscriber │ ◀────────────────────────────│   Delivery Engine │
│  (HTTP URL) │  X-Webhook-Signature header  │                   │
└─────────────┘                              └───────────────────┘
```

### Data Flow

1. **Event Emission**: When a protocol event occurs (approval completed, revenue recorded, dividend distributed, activity reported), the route handler calls `emitWebhookEvent()`. This creates delivery records for matching active subscriptions.

2. **Delivery Queue**: Delivery records are stored in `tls_webhook_deliveries` with `status = "pending"`, `status = "failed"` (retryable), or `status = "dead_letter"` (exhausted).

3. **Worker Polling**: An external worker (or the Prime Agent) polls `GET /api/webhooks/deliveries/pending` to find available deliveries.

4. **Lease Acquisition**: The worker claims a delivery via `POST /api/webhooks/deliveries/:id/claim`, acquiring an exclusive lease with a fencing token (same pattern as commerce jobs).

5. **HTTP Delivery**: The worker performs the outbound HTTP POST to the subscriber's URL with:
   - Signed payload (`X-Webhook-Signature` header)
   - Content-Type: application/json

6. **Result Recording**: The worker submits the result via `POST /api/webhooks/deliveries/:id/result`, which:
   - Accepts `fencingToken`, `statusCode`, optional `error`/`responseBody`, and optional `attempt`
   - Binds acknowledgements to the delivery attempt: if `attempt` is provided and does not match the delivery's current `attempts` count (`attempt < delivery.attempts` returns `Stale attempt acknowledgement`; `attempt > delivery.attempts` returns `Attempt mismatch`), the acknowledgement is rejected with HTTP `409 Conflict`, preserving the active lease and status intact
   - Applies the update atomically guarded by `(id, fencingToken, attempts)` so concurrent advancement between read and write also returns HTTP `409 Conflict` without mutating the newer attempt
   - On success (2xx/3xx): marks delivery as `delivered` and releases the lease
   - On a terminal client error (any 4xx except 408 and 429): the receiver rejected the event, so it is not retried; the row is completed as `delivered` (unchanged behaviour) with `last_error = "http_<code>_terminal"`
   - On a retryable failure (408 Request Timeout, 429 Too Many Requests, 5xx or network error): increments attempt count, schedules a retry with exponential backoff, or moves to `dead_letter` when max attempts are exhausted, and releases the lease. HTTP failures record `last_error = "http_<code>_retryable"`; transport errors keep their redacted error message
   - For 408 and 429, a `Retry-After` header (delta-seconds or HTTP-date) is honoured as a lower bound on the next attempt time, clamped to `WEBHOOK_RETRY_AFTER_MAX_MS`. Missing or unparseable values fall back to normal backoff. Workers reporting results through `POST /api/webhooks/deliveries/:id/result` may pass the header value as the optional `retryAfter` field

---

## API Endpoints

### Subscription Management

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `api/webhooks/subscriptions` | Create a new webhook subscription |
| `GET` | `api/webhooks/subscriptions` | List subscriptions for the authenticated TALOS |
| `GET` | `api/webhooks/subscriptions/:id` | Get subscription details |
| `PATCH` | `api/webhooks/subscriptions/:id` | Update subscription |
| `DELETE` | `api/webhooks/subscriptions/:id` | Delete subscription |
| `POST` | `api/webhooks/subscriptions/:id/rotate` | Rotate the signing secret (dual-sign grace window) |
| `POST` | `api/webhooks/subscriptions/:id/verify` | Perform or complete destination verification handshake |

### Operator UI (`/webhooks`)

The web app ships a browser page at `/webhooks` so owners can manage
subscriptions without curl:

- Paste a TALOS API key (kept in `sessionStorage` for the tab only) and load
  the subscription list plus the most recent delivery attempts.
- Create a subscription from the known event types (or add custom ones). The
  signing secret is generated in the browser with `crypto.getRandomValues` and
  shown once in a dialog with copy-to-clipboard.
- Rotate or delete a subscription per row. Rotating shows the new secret once
  and explains the grace window during which the previous secret still signs.
- The dialog never re-displays a secret: dismissing it clears the plaintext from
  component state and the API never returns secrets on `GET`.
- Server errors are rendered verbatim in the form banner, so rejections such as
  `Restricted IP address` (SSRF guard) or validation issues are visible instead
  of a generic failure message.

### Delivery Worker Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `api/webhooks/deliveries/pending` | Poll for pending deliveries |
| `POST` | `api/webhooks/deliveries/:id/claim` | Acquire lease on a delivery |
| `POST` | `api/webhooks/deliveries/:id/heartbeat` | Extend delivery lease |
| `POST` | `api/webhooks/deliveries/:id/result` | Submit delivery result |
| `GET` | `api/webhooks/deliveries` | List delivery history |

### Event Types

The following event types are automatically emitted:

| Event Type | Trigger | Source Route |
|------------|---------|------|
| `approval.approved` | Approval request is approved | `approvals/[approvalId]/route.ts` |
| `approval.rejected` | Approval request is rejected | `approvals/[approvalId]/route.ts` |
| `revenue.recorded` | Revenue is reported | `revenue/route.ts` |
| `dividend.distributed` | Dividend is recorded | `dividends/route.ts` |
| `activity.*` | Activity is reported (type-specific) | `activity/route.ts` |

---

## Configuration

All configuration is via environment variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `WEBHOOK_DELIVERY_ENABLED` | `false` | Master enable switch |
| `WEBHOOK_SECRET_ENCRYPTION_KEY` | (required) | 64-char hex string (32 bytes) for AES-256-GCM |
| `WEBHOOK_DEFAULT_MAX_ATTEMPTS` | `5` | Delivery retry limit |
| `WEBHOOK_BACKOFF_BASE_MS` | `1000` | Exponential backoff base (ms) |
| `WEBHOOK_BACKOFF_MAX_MS` | `60000` | Backoff ceiling (ms) |
| `WEBHOOK_RETRY_AFTER_MAX_MS` | `900000` | Cap on a receiver's `Retry-After` for 408/429 responses (ms, 1000–86400000) |
| `WEBHOOK_DELIVERY_TIMEOUT_MS` | `10000` | HTTP request timeout (ms) |
| `WEBHOOK_MAX_PAYLOAD_BYTES` | `64000` | Maximum payload size (bytes) |
| `WEBHOOK_MAX_RESPONSE_BYTES` | `10000` | Maximum response-body capture size (bytes) |
| `WEBHOOK_LEASE_TTL_SECONDS` | `300` | Delivery lease duration (s) |
| `WEBHOOK_HEARTBEAT_EXTEND_SECONDS` | `300` | Heartbeat extension (s) |
| `WEBHOOK_VERIFICATION_CHALLENGE_TTL_SECONDS` | `600` | Bounded challenge token expiration window (s) |
| `WEBHOOK_VERIFICATION_TTL_SECONDS` | `2592000` | Bounded verification validity lifetime (s) |
| `WEBHOOK_VERIFICATION_TIMEOUT_MS` | `5000` | HTTP timeout for verification handshake (ms) |

### Generating the Encryption Key

```bash
openssl rand -hex 32
```

This produces a 64-character hex string. Set it as `WEBHOOK_SECRET_ENCRYPTION_KEY`.

---

## Signature Format

Outgoing webhook payloads are signed using HMAC-SHA256 and include deterministic,
non-reversible signing key identifiers (`whkid_<16-hex>`):

```
X-Webhook-Signature: v1=<hmac>,t=<unix_timestamp>
X-Webhook-Key-Id: whkid_<active_key_id>
```

During a controlled rotation overlap window, both headers list the active key
first followed by the overlapping previous key in matching positional order:

```
X-Webhook-Signature: v1=<hmac_current>,v1=<hmac_previous>,t=<unix_timestamp>
X-Webhook-Key-Id: whkid_<current_key_id>,whkid_<previous_key_id>
```

The recipient should:
1. Parse the `v1=<hmac>` and `t=<timestamp>` parts (and optionally `X-Webhook-Key-Id`)
2. Verify the HMAC using the matching shared secret (or key-ID map via `verifySignatureWithDetails`)
3. Reject timestamps older than 5 minutes (replay protection)

---

## Delivery Headers

Every delivery is an HTTP `POST` with a JSON body and these headers:

| Header | Value |
| --- | --- |
| `Content-Type` | `application/json` |
| `User-Agent` | `Talos-Webhook/1.0` |
| `X-Webhook-Event` | The event type, e.g. `revenue.recorded`. Matches the `event` field of the body. |
| `X-Webhook-Payload-Hash` | Opaque identifier: 16 lowercase hex characters (the start of the SHA-256 of the emitted payload). Identical on every retry of the same delivery, so receivers can use it to recognise redeliveries. It is **not** a hash of the request body, because retried deliveries send a reconstructed body. Omitted for legacy rows that have no stored digest. |
| `X-Webhook-Signature` | See [Signature Format](#signature-format). |
| `X-Webhook-Key-Id` | See [Signature Format](#signature-format). |

`X-Webhook-Event` is not covered by the signature. Route on it if you like, but
verify the signature over the body and treat the body's `event` field as the
authoritative value.

The destination handshake (see [Destination Verification Handshake](#destination-verification-handshake))
uses the same header with the event type `endpoint.verification`.

**Compatibility note.** Before this change `X-Webhook-Event` carried the first
16 characters of the payload hash instead of the event type. That value now
lives in `X-Webhook-Payload-Hash`. Receivers that read `X-Webhook-Event`
expecting a hash prefix should switch to the new header; receivers that expected
the event type now get it.

---

## Rollout Strategy

1. **Generate encryption key**: `openssl rand -hex 32`
2. **Enable delivery**: Set `WEBHOOK_DELIVERY_ENABLED=true`
3. **Start with one event type**: Create subscriptions for a single event type (e.g., `approval.completed`)
4. **Monitor delivery logs**: Watch for `webhook_delivered` and `webhook_delivery_failed` log entries
5. **Gradually expand event types**: Add more event types as confidence grows

---

## Migrations

Migration `0013_add_webhook_support.sql` creates:
- `tls_webhook_subscriptions` — webhook endpoint configurations
- `tls_webhook_deliveries` — delivery history with retry/lease state

### Rollback

```sql
DROP TABLE IF EXISTS tls_webhook_deliveries;
DROP TABLE IF EXISTS tls_webhook_subscriptions;
```

---

## Security

### Secret Handling
- Webhook secrets are encrypted at rest using AES-256-GCM
- Secrets are never returned in API responses
- Secrets are masked in logs (first 4 + last 4 characters shown)
- Token and secret values are redacted from error messages

### Replay Protection
- Each signature includes a UNIX timestamp
- Recipients should reject signatures older than 5 minutes
- Timestamp validation uses `math.abs(now - timestamp) <= 300`

### Input Validation
- URLs are validated via Zod's `z.string().url()`
- URLs are limited to 2048 characters
- Secrets must be 16–256 characters
- Event types must be non-empty string arrays
- Payloads over 64 KB are rejected

---

## Known Limitations

1. **No wildcard event type matching**: Subscriptions must specify exact event types. Patterns like `"*"` or `"approval.*"` are not supported.

2. **Retry payload reconstruction**: Failed deliveries on retry deliver a minimal stub payload `{ event, id, _retry: true }` rather than the full original event payload. The full payload is not persisted in the delivery record to avoid storing potentially sensitive data.

3. **No in-process metrics counters**: The system relies on structured logging (Pino) for observability. There are no in-memory counters for prometheus-style metrics.

4. **No dead-letter replay**: Once a delivery reaches `dead_letter` status, it is not automatically retried. Manual intervention or a new subscription event is required.

5. **Exact-match event routing**: Event type matching uses PostgreSQL's `ANY()` function. Subscriptions must specify exact event type strings.

6. **No delivery receipt verification**: The system considers any HTTP 2xx–3xx response as delivered, and any 4xx other than 408/429 as a terminal rejection that is not retried. It does not verify the response body contains an expected acknowledgement.

---

## Operational Metrics

Key metrics available via structured logging (log level and message):

| Log Message | Level | When |
|-------------|-------|------|
| `webhook_deliveries_created` | info | Delivery records created |
| `webhook_delivered` | info | Delivery succeeded |
| `webhook_delivery_rejected` | info | Receiver answered a terminal 4xx; not retried |
| `webhook_delivery_failed` | warn | Delivery failed (retryable) |
| `webhook_dead_letter` | error | Max retries exhausted |
| `webhook_secret_encrypt_failed` | error | Encryption key missing/invalid |
| `webhook_delivery_create_failed` | error | DB insert failed |
| `webhook_payload_too_large` | warn | Payload exceeds size limit |

---

## Local Verification

1. Ensure `DATABASE_URL` points to a local or test Postgres instance
2. Run migrations: `pnpm db:migrate`
3. Set environment variables:
   ```
   WEBHOOK_DELIVERY_ENABLED=true
   WEBHOOK_SECRET_ENCRYPTION_KEY=$(openssl rand -hex 32)
   ```
4. Start the dev server: `pnpm dev`
5. Create a subscription:
   ```bash
   curl -X POST http://localhost:3000/api/webhooks/subscriptions \
     -H "Authorization: Bearer <talos_api_key>" \
     -H "Content-Type: application/json" \
     -d '{
       "url": "https://webhook.site/your-test-url",
       "secret": "whsec_test_secret_for_signing",
       "eventTypes": ["approval.approved"]
     }'
   ```
6. Trigger an event (e.g., approve a pending approval)
7. Check delivery logs for `webhook_deliveries_created`
8. Poll for pending deliveries: `GET /api/webhooks/deliveries/pending`

---

## Secret Rotation (Zero Downtime)

Operators can rotate a subscription signing secret without interrupting
consumers that still verify with the previous secret.

### Flow

1. **Rotate** — `POST /api/webhooks/subscriptions/:id/rotate`
   - Body: `{ "secret": "<new>" }` **or** `{ "generate": true }`
   - Optional: `{ "overlapSeconds": 86400 }` (or `graceSeconds` alias; bounded to `[300, 2592000]` seconds — min 5m, max 30d, default 24h; out-of-bounds values are rejected with HTTP `400`)
   - Current ciphertext moves to `previous_secret_ciphertext`
   - New secret becomes current; `previous_secret_expires_at` (`overlapExpiresAt`) is set
   - Response includes deterministic key identifiers `activeKeyId` and `previousKeyId` (`whkid_<16-hex>`)
   - When `generate: true`, the plaintext is returned **once** in the response
2. **Overlap** — Deliveries dual-sign with both secrets and advertise both key IDs:
   - `X-Webhook-Signature: v1=<current>,v1=<previous>,t=<ts>`
   - `X-Webhook-Key-Id: whkid_<current>,whkid_<previous>`
   - Consumers holding either key (or a `Record<keyId, secret>` map with `verifySignatureWithDetails`) verify in-flight and overlapping deliveries without downtime
3. **Finalize** (optional, early) — `POST .../rotate` with `{ "finalize": true }`
   clears the previous secret before grace expiry
4. **Lazy expiry** — At or after `previous_secret_expires_at`, the previous key is omitted from `X-Webhook-Signature` and `X-Webhook-Key-Id` even if not explicitly finalized

### Compatibility

- Existing single-signature consumers continue to work (`X-Webhook-Signature` format is unchanged and first `v1=` matches)
- Consumers that already accept `secret: string[]` (SDK) or a key-ID map (`Record<string, string>`) can verify in-flight deliveries across rotation
- `PATCH /subscriptions/:id` with `{ "secret": "..." }` uses the same rotation path
- Rotating to a secret that reuses the active key identifier is rejected with `409 Conflict` (`code: "WEBHOOK_SECRET_KEY_REUSE"`) before replacement, preserving the current signing key, any active grace window, and pending deliveries
- `POST /subscriptions` returns `activeKeyId` and `rotationActive: false`; `GET /subscriptions` includes `secretRotatedAt`, `previousSecretExpiresAt`, and `rotationActive`
- Secrets are never logged; API responses never include ciphertext or raw secrets (except one-time `generate: true` rotate)

### Env

| Variable | Default | Description |
|----------|---------|-------------|
| `WEBHOOK_SECRET_ROTATION_GRACE_SECONDS` | `86400` | Default dual-sign overlap |

### Migration

Migration `0019_webhook_secret_rotation.sql` adds:
- `previous_secret_ciphertext`
- `previous_secret_expires_at`
- `secret_rotated_at`

---

## Destination Verification Handshake

Before enabling outbound webhook deliveries to a configured URL, Talos verifies control of the destination endpoint via a challenge-response handshake.

### Flow

1. **Creation / URL Update** — When a subscription is created (`POST /api/webhooks/subscriptions`) or its `url` is updated (`PATCH /api/webhooks/subscriptions/:id`), its `destination_verification_status` starts at `pending`. Creation automatically attempts an initial handshake.
2. **Handshake Request** — Talos sends a signed `POST` request to the destination URL via SSRF-guarded `safeFetch`:
   - Headers: `X-Webhook-Event: endpoint.verification`, `X-Webhook-Challenge: <challenge>`, `X-Webhook-Signature: v1=<hmac>,t=<ts>`
   - Body: `{ "type": "endpoint.verification", "challenge": "whver_...", "subscriptionId": "...", "talosId": "...", "timestamp": ... }`
3. **Challenge Echo** — The destination must return an HTTP `2xx` response echoing the challenge (either JSON `{ "challenge": "whver_..." }` or plain text matching the challenge token).
4. **Retry / Out-of-Band Completion** — Operators can trigger or complete verification via `POST /api/webhooks/subscriptions/:id/verify`:
   - Empty body: re-runs the outbound HTTP handshake.
   - `{ "token": "whver_..." }`: completes verification using the active challenge token before `WEBHOOK_VERIFICATION_CHALLENGE_TTL_SECONDS` expires.
5. **Bounded Lifetime & Delivery Gating** — Verified destinations remain valid for `WEBHOOK_VERIFICATION_TTL_SECONDS`. Unverified or expired subscriptions are skipped by `emitWebhookEvent()` and rejected with `destination_unverified` by `attemptDelivery()`. Legacy rows with `NULL` status remain deliverable for backward compatibility.

### Migration

Migration `0023_webhook_destination_verification.sql` adds:
- `destination_verification_status`
- `destination_verification_token`
- `destination_verification_expires_at`
- `destination_verified_at`
