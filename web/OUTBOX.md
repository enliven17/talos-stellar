# Transactional Outbox

A durable, Postgres-backed outbox for domain events, so a database mutation
and the event describing it can never diverge — no broker, same
`DATABASE_URL` the rest of the app already uses. Same leasing technique as
`web/JOBS.md` (`SELECT ... FOR UPDATE SKIP LOCKED`), so it's safe across
multiple app instances with no coordinator.

## Status lifecycle

```
pending → leased → dispatched
                 ↘ pending      (retry — runAt pushed out by backoff)
                 ↘ dead_letter  (retries exhausted, or no consumer registered)
                 ↘ quarantined  (payload violates its declared schema; terminal)
```

## Atomic write

`writeOutboxEvent(tx, input)` takes the *same* `tx` your domain mutation is
already using inside `db.transaction(async (tx) => { ... })`. The event
insert commits or rolls back together with the mutation — there's no window
where one happened without the other.

```ts
await db.transaction(async (tx) => {
  const [job] = await tx.update(tlsCommerceJobs)...returning();
  await writeOutboxEvent(tx, {
    aggregateType: "commerce_job",
    aggregateId: job.id,
    eventType: "commerce_job.completed",
    payload: { ... },
    dedupeKey: job.id, // optional — see Deduplication
  });
});
```

## Dispatch

`dispatchOnce()` (`src/lib/outbox/dispatcher.ts`) leases a bounded batch,
validates that each event's payload version is supported, runs each
unacknowledged consumer registered for the event's `eventType`
(`registerConsumer`, `src/lib/outbox/registry.ts`), and persists per-consumer
acknowledgement and retry state in `tls_outbox_deliveries` keyed by
`(eventId, consumerId)`. Events whose payload versions are unsupported (or
unparseable/invalid) are immediately routed to `dead_letter` without consumer
invocation or retries. Unversioned payloads default to version `1` for
backward compatibility. When one consumer succeeds and another fails, the
successful consumer is marked `acked` and skipped on subsequent retries —
only the failing consumer is retried according to its own backoff schedule.
The event transitions to `dispatched` once all registered consumers are
`acked`, or to `dead_letter` once no pending consumers remain and at least
one consumer exhausted its retry budget. Pass an explicit stable consumer ID
when registering (`registerConsumer(eventType, "my-consumer", handler)` or
`registerConsumer(eventType, handler, { id: "my-consumer" })`); unnamed
registrations remain supported with a deterministic fallback ID. An event
type with zero registered consumers dead-letters immediately.

Consumer registration semantics (`registerConsumer(eventType, handler, idOrOptions?)`):
- **Multiple consumers**: Multiple distinct consumers may subscribe to the same event type.
- **Idempotent registration**: Re-registering the same handler instance (or the same ID with the same handler) is an idempotent no-op and does not register duplicate handlers.
- **Conflict rejection**: Registering a consumer with the same ID or function name as an existing consumer on the same event type, but with a conflicting (different) handler function, throws an `Error` during startup.

Two ways to drive it, same trade-off as the jobs framework:
- **Serverless**: `POST /api/internal/outbox/drain`, header
  `X-Outbox-Dispatch-Secret: <OUTBOX_DISPATCH_SECRET>`. Point a scheduler
  (Vercel Cron, Railway) at it.
- **Long-lived process**: `pnpm outbox:worker`
  (`scripts/outbox-worker.ts`), continuous loop, SIGTERM/SIGINT stop
  leasing new batches. Dispatch is expected to be fast (in-process consumer
  calls, not long-running jobs), so unlike the jobs worker there's no
  heartbeat/release step — anything still in flight at exit just hits its
  short lease expiry (`OUTBOX_LEASE_DURATION_MS`, default 15s) and gets
  reaped by the next dispatcher.

Crash recovery: every `dispatchOnce()` call reaps expired leases first
(`reapExpiredLeases()`) — jobs with attempts left go back to `pending`,
exhausted ones go to `dead_letter`. No separate recovery path.

## Payload schema quarantine

An event type may declare its payload contract:

```ts
import { z } from "zod";
import { registerPayloadSchema } from "@/lib/outbox";

registerPayloadSchema("commerce_job.completed", {
  version: 1, // positive integer; bump when the contract changes
  schema: z.object({ jobId: z.string(), amount: z.string() }),
});
```

Before any consumer runs, `dispatchOnce()` validates the leased payload. If
it violates the declared schema the event moves to the terminal
**`quarantined`** status (lease-guarded, like `ack`/`fail`):

- No consumer is invoked and no retry is scheduled — a structurally invalid
  payload can never succeed, so it isn't re-leased or counted against
  `maxAttempts`.
- `schemaVersion` and a bounded `validationSummary` are persisted:
  `{ schemaVersion, issueCount, issues: [{ path, code, message }], truncated }`
  with at most 10 issues, paths/messages clipped to 200 chars, and **no
  payload values**. `lastError` gets a one-line summary.
- `POST /api/admin/outbox/:id/retry` does not requeue quarantined events
  (409) — fix the producer and write a new event instead.
- `DispatchSummary.quarantined` counts them; the transition logs
  `outbox_event_quarantined` (eventId, eventType, schemaVersion, issueCount).
- Successfully dispatched events record the `schemaVersion` they passed.

Event types without a declared schema dispatch exactly as before
(`schemaVersion` stays `null`). Migration:
`drizzle/0023_outbox_payload_quarantine.sql` (two nullable columns, additive).

## Retry & deduplication

One retry class: full-jitter exponential backoff, 1s base, 5 min cap, with a
250ms minimum delay floor (never retry immediately)
(`src/lib/outbox/retry.ts`), up to `maxAttempts` (default
`OUTBOX_DEFAULT_MAX_ATTEMPTS`, 8), then `dead_letter`.

Computed retry delays are clamped to a bounded duration (`[250ms, 5 min]`) and
scheduled in Postgres as a relative interval (`now() + interval`) rather than
from the application host's wall clock (`Date.now()`). `dispatchOnce()` also
tracks an in-process monotonic cooldown (`performance.now()`, overridable via
`DispatchOnceOptions.monotonicNowMs` in tests) so that if the system clock
moves backward and a backed-off event is leased early, it is deferred via
`deferRetry()` without consuming an attempt or immediately retrying the failed
backlog.

`dedupeKey` (scoped per `eventType`, partial unique index) makes
`writeOutboxEvent` a no-op on a repeat call with the same key — use it
whenever the surrounding code path can run more than once for the same
logical mutation (e.g. a route already guarded by its own idempotency key).

## Retention

`pruneDispatched()` runs on every `dispatchOnce()` call and deletes
`dispatched` rows older than `OUTBOX_RETENTION_DAYS` (default 7).
`dead_letter` rows are never auto-pruned — they need operator attention via
`/api/admin/outbox`.

## Configuration

Integer-valued variables are parsed strictly as positive integers. A value such as
`10abc`, `1e3`, `0`, or a negative number is treated as malformed: the system
falls back to the documented default and logs a warning that never includes the
raw environment value.

| Variable | Default | Meaning |
|---|---|---|
| `OUTBOX_ENABLED` | `false` | Master switch. |
| `ADMIN_API_KEY` | — | Bearer token for `/api/admin/outbox/*`. |
| `OUTBOX_DISPATCH_SECRET` | — | Header secret for `/api/internal/outbox/drain`. |
| `OUTBOX_LEASE_DURATION_MS` | `15000` | Lease window before a claim is reapable. |
| `OUTBOX_BATCH_SIZE` | `25` | Events claimed per `dispatchOnce()`. |
| `OUTBOX_DEFAULT_MAX_ATTEMPTS` | `8` | Default retry ceiling. |
| `OUTBOX_POLL_INTERVAL_MS` | `2000` | Worker poll interval when idle. |
| `OUTBOX_RETENTION_DAYS` | `7` | How long dispatched rows are kept. |
| `OUTBOX_SUPPORTED_PAYLOAD_VERSIONS` | `1` | Comma-separated list of supported event payload versions. |

## Admin inspection

Under `Authorization: Bearer <ADMIN_API_KEY>`:
- `GET /api/admin/outbox?status=&eventType=&cursor=&limit=` — cursor-paginated list.
- `GET /api/admin/outbox/:id` — full record.
- `POST /api/admin/outbox/:id/retry` — requeue a `dead_letter` event. 409 otherwise.

### Dead-letter view

`GET /api/admin/outbox/dead-letter?eventType=&cursor=&limit=` (same bearer
auth) is the triage view for failed deliveries, and `/admin/outbox` is the
operator page built on it (enter `ADMIN_API_KEY`, filter by event type,
page through, and **Retry** a row via `POST /api/admin/outbox/:id/retry`).

```json
{
  "deadLetters": [{
    "id": "…", "eventType": "commerce_job.completed",
    "aggregateType": "commerce_job", "aggregateId": "…",
    "attempts": 8, "maxAttempts": 8,
    "lastError": "consumer failed: [redacted]",
    "originalEventId": null,
    "createdAt": "…", "deadLetteredAt": "…"
  }],
  "nextCursor": "2026-09-01T00:00:00.000Z",
  "summary": { "total": 3, "byEventType": [{ "eventType": "commerce_job.completed", "count": 3 }] }
}
```

- **Privacy**: never returns `payload`, `dedupeKey` or lease fields.
  `lastError` is first-line only, ≤300 chars, with Stellar secrets, JWTs,
  TALOS API keys, bearer tokens, long hex and base64 blobs replaced by
  `[redacted]`. Use `GET /api/admin/outbox/:id` when the full record is
  genuinely needed.
- `originalEventId` links back to the original failure attempt when an event
  was requeued from dead-letter; it is `null` for initial business events.
- **Validation** (400, nothing queried): `limit` must be an integer 1–100
  (default 25; not clamped), `cursor` must be a `nextCursor` value
  (ISO-8601), `eventType` ≤128 chars of `[A-Za-z0-9_.:-]`.
- **Dependency failure**: 503 `{ "error": "Failed to load dead-letter events" }`;
  the log line carries a truncated message, never the raw driver error.
- `deadLetteredAt` is the row's `updatedAt`, i.e. the last transition.
  Ordering/cursor is `createdAt` descending, like the generic list.

## Observability

Structured `pino` logs per transition (`outbox_event_written`,
`_leased`, `_dispatched`, `_retry_scheduled`, `_dead_letter`,
`outbox_consumer_acked`, `outbox_consumer_retry_scheduled`,
`outbox_consumer_dead_letter`, `outbox_lease_reaped`,
`outbox_events_pruned`) — identifiers and counters
only, never `payload` or a raw error (see `src/lib/outbox/metrics.ts`;
same rationale as `web/JOBS.md`).

## Rollout / migration / rollback

- **Migration**: `drizzle/0012_add_outbox_events.sql` and `drizzle/0023_add_outbox_deliveries.sql` — additive only, new tables, no existing-table changes. Safe to apply live.
- **Default**: `OUTBOX_ENABLED=false`. The one integrated call site (`POST /api/jobs/:id/result`, `src/app/api/jobs/[id]/result/route.ts`) writes nothing extra when disabled — zero behavior change.
- **Rollback**: flip `OUTBOX_ENABLED` back to `false`. `tls_outbox_events` can stay in place (inert, nothing references it via FK) or be dropped independently.

## Known limitations

- No priority/ordering guarantee across different aggregates; within one lease batch, order is `runAt` only.
- The serverless drain endpoint needs an external scheduler wired up per-deployment (no Vercel Cron config checked in yet).

## Deterministic replay harness

`runOutboxReplay(sequence, opts)` (`src/lib/outbox/replay-harness.ts`) runs
recorded synthetic event sequences through registered consumers using a virtual
clock, seeded retry backoff PRNG, and in-memory lease ownership — without
contacting Postgres, Stellar, or any live service.

- **Duplicate effect reporting**: records each consumer invocation under a
  logical effect key (customizable via `effectKeyFor`; defaults to
  `${eventType}:${aggregateType}:${aggregateId}:consumer#${consumerIndex}`) and
  surfaces any key executed more than once in `report.duplicateEffects`
  (including partial-consumer retry re-runs, simulated mid-lease expiry
  redeliveries via `simulateLeaseExpiryOnAttempts`, and non-deduplicated
  duplicate events).
- **Deduplication**: mirrors `writeOutboxEvent`'s `(eventType, dedupeKey)`
  collapse and reports the count in `report.deduplicatedWrites`.
- **Focused verification**:
  `pnpm --dir web exec vitest run tests/outbox-replay-harness.unit.test.ts`

## Local verification

```bash
pnpm db:migrate
export OUTBOX_ENABLED=true ADMIN_API_KEY=dev-admin-key OUTBOX_DISPATCH_SECRET=dev-dispatch-secret
pnpm dev
# ... complete an async commerce job via POST /api/jobs/:id/result ...
curl -X POST http://localhost:3000/api/internal/outbox/drain -H "X-Outbox-Dispatch-Secret: dev-dispatch-secret"
curl -H "Authorization: Bearer dev-admin-key" "http://localhost:3000/api/admin/outbox?eventType=commerce_job.completed"
```

`pnpm test:unit` covers retry math, store ops, dispatcher branches, and
admin/drain route auth (`tests/outbox-*.unit.test.ts`). `pnpm test:e2e`
includes `tests/outbox-e2e.test.ts`, a real write → lease → dispatch round
trip against a live server + Postgres when the env vars above are set in
CI (see `.github/workflows/deploy.yml`); otherwise it skips.
