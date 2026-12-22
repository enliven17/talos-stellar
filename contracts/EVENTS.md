# Talos Contract Event Indexing Specification

**Spec version:** 1.4.0
**Applies to:** talos_registry, talos_governance, talos_name_service, talos_dividends, the `pause_control` and `admin_controls` primitives, and the shared `storage_migration` primitive

## 1. Event envelope

Every Soroban event an indexer receives has:

| Field | Type | Notes |
|---|---|---|
| contract | Address | emitting contract |
| topics | Vec<Val> | topic[0] is always a Symbol identifying the event type |
| data | Val (tuple) | positional, see per-event tables below |
| ledger_sequence | u32 | from the RPC/Horizon envelope, not the event itself |
| tx_hash | Hash | from the envelope |
| tx_index_in_ledger | u32 | zero-based transaction position from the envelope |
| event_index_in_tx | u32 | zero-based event position from the envelope |

## 1.1. Topic positions and data decoding rules

- **`topics[0]` is always the event-type `Symbol`.** Indexers dispatch on it.
- **Filterable entities live in `topics[1..]`** in a fixed per-event order so
  topic-indexed subscriptions can narrow results without fetching every event.
  For example `tls_crt` puts the `creator: Address` at `topics[1]` and
  `div_clm` puts `(epoch_id, patron)` at `topics[1..2]`.
- **`data` is a positional tuple** decoded strictly left-to-right using the
  per-event `data` column below. Field order is part of the stable contract:
  it is never reordered except under a breaking (major) version bump per §4.
- **Decoded JSON shape.** The canonical fixtures (`contracts/fixtures/`) retain the raw envelope cursor fields `ledger_sequence`, `tx_index_in_ledger`, and `event_index_in_tx`. The helper returns decoded fields with the parsed cursor so consumers can sort and paginate by the full tuple. Addresses stay as `G…`/`C…` strings, symbols stay as strings,
  and `u32`/`u64`/`i128` are numbers. The `event-query` helper decodes a raw
  event and rejects anything that does not match.
- **Malformed payloads** (empty topics, `topics[0]` not a symbol, wrong topic
  type, wrong data arity, wrong data type) are rejected by the helper rather
  than silently mis-decoded.

## 2. Ordering guarantees

Indexers MUST treat `(ledger_sequence, tx_index_in_ledger, event_index_in_tx)`
as the canonical cursor. `tx_index_in_ledger` and `event_index_in_tx` are
zero-based positions supplied by the Soroban event envelope. They represent
ledger transaction order and event publication order within a transaction,
including events from nested contract invocations. An operation that publishes
multiple compatibility events keeps that order stable: `tls_crt` precedes
`tls_crt2`, and `name_reg` precedes `name_reg2`.

Consumers MUST sort and paginate by the full cursor, not response arrival order,
topic, contract, or fixture-file order. Events are strictly monotonic on this tuple and
never reordered within a ledger. On restart, an indexer resumes from the
last committed cursor and replays forward — this is safe because processing
is idempotent per cursor (see §4).

## 3. Event catalog

### talos_registry

| topics | data | meaning |
|---|---|---|
| (`tls_crt`, creator: Address) | (talos_id: u32, name: String, category: String) | new Talos registered |
| (`tls_crt2`, creator: Address) | (version: u32, talos_id: u32, name: String, category: String) | new Talos registered (v2) |
| (`pat_upd`, talos_id: u32) | (creator_addr: Address, creator_share: u32, investor_share: u32) | patron split changed |
| (`meta_upd`, talos_id: u32) | (name: String, category: String, description: String) | creator metadata fields updated (added v1.5.0) |
| (`fee_chg`,) | (old_bps: u32, new_bps: u32) | protocol fee changed |
| (`adm_prp`,) | (current: Address, proposed: Address) | admin transfer proposed |
| (`adm_acc`,) | (new_admin: Address,) | admin transfer accepted |
| (`adm_cnl`,) | (cancelled: Address,) | admin transfer cancelled |
| (`tl_sch`, proposal_id: u64) | (action: AdminAction, eta: u64, proposer: Address) | timelock scheduled |
| (`tl_exec`, proposal_id: u64) | (action: AdminAction, executor: Address) | timelock executed |
| (`tl_cnl`, proposal_id: u64) | (action: AdminAction, canceller: Address) | timelock cancelled |
| (`tl_cfg`,) | (old_min_delay: u64, new_min_delay: u64, grace_period: u64) | timelock config changed |

### talos_governance
Governance action proposals store a domain-separated digest of their canonical action at creation. Execution recomputes and checks this digest before dispatch. Successful execution emits `act_rcpt`; existing proposal and action event shapes stay unchanged.
| topics | data |
|---|---|
| (`prop_crt`, proposal_id: u32) | (talos_id: u32, proposer: Address) |
| (`vote`, proposal_id: u32) | (voter: Address, choice: VoteChoice, weight: i128) |
| (`prop_stat`, proposal_id: u32) | status: ProposalStatus |
| (`act_rcpt`, proposal_id: u64) | (namespace: String, action_digest: BytesN<32>, executed_at: u64) | immutable action execution receipt |
| (`qrm_rchd`, proposal_id: u32) | (proposal_id: u32, votes_cast: i128, quorum_threshold: i128, approval_bps: i128) |
| (`cfg_upd`,) | (old_quorum_threshold: i128, new_quorum_threshold: i128, old_consensus_threshold: i128, new_consensus_threshold: i128, old_voting_period_ledgers: u32, new_voting_period_ledgers: u32, old_pulse_token_address: Address, new_pulse_token_address: Address) |
| (`dlg_chg`, delegator: Address) | (delegatee: Option<Address>) |

`dlg_chg` is emitted by `delegate` (with `Some(delegatee)`) and by `undelegate` (with `None`), so indexers can track the current delegation for each delegator. `delegate` rejects self-delegation (`delegator == delegatee`). Its data is `delegatee: Option<Address>` appended as the sole data field.

`cfg_upd` is emitted once after a successful `update_config` call. Its data includes both the previous and new values for every governance parameter, including the Pulse token address.

| (`adm_prp`,) | EventAdminProposed | admin transfer proposed |
| (`adm_acc`,) | EventAdminAccepted | admin transfer accepted |
| (`adm_cnl`,) | EventAdminTransferCancelled | admin transfer cancelled |

`qrm_rchd` is emitted **at most once** per proposal, on the first vote that brings `votes_cast` to or above `quorum_threshold`. A `DataKey::QuorumReached(proposal_id)` sentinel prevents re-emission for subsequent votes.

Execution timelock and delayed cancellation (#1373). These reuse the shared `admin_controls` timelock topics; for governance the `action` slot carries the proposal's canonical action digest:

| topics | data | when |
|---|---|---|
| (`tl_cfg`,) | (old_min_delay: u64, new_min_delay: u64, grace_period: u64) | `set_execution_timelock` / `remove_execution_timelock` (`new_min_delay = 0` on removal) |
| (`tl_sch`, proposal_id: u64) | (action_digest: BytesN<32>, eta: u64, proposer: Address) | `queue_proposal`; followed by `prop_stat` = `Queued` |
| (`tl_cnl`, proposal_id: u64) | (action_digest: BytesN<32>, canceller: Address) | `cancel_queued_proposal` (admin, before `eta`); followed by `prop_stat` = `Cancelled` |

### talos_name_service
| topics | data |
|---|---|
| (`name_reg`, talos_id: u32) | (name: String, owner: Address) |
| (`name_reg2`, talos_id: u32) | (version: u32, name: String, owner: Address) |
| (`name_trf`, source_talos_id: u32) | (name: String, recipient_talos_id: u32, recipient: Address, expires_at: u64) |
| (`name_acc`, source_talos_id: u32) | (name: String, recipient_talos_id: u32, recipient: Address) |
| (`name_cnl`, source_talos_id: u32) | (name: String,) |
| (`reg_upd`,) | (old_registry: Address, new_registry: Address) |
| (`tl_sch`/`tl_exec`/`tl_cnl`/`tl_cfg`) | same shape as registry timelock events |
| (`nm_prp`, proposal_id: u64) | (action_kind: Symbol, subject: Address, actor: Address, recorded_at: u64) |
| (`nm_acc`, proposal_id: u64) | (action_kind: Symbol, subject: Address, actor: Address, recorded_at: u64) |
| (`nm_cnl`, proposal_id: u64) | (action_kind: Symbol, subject: Address, actor: Address, recorded_at: u64) |
| (`nm_exp`, proposal_id: u64) | (action_kind: Symbol, subject: Address, actor: Address, recorded_at: u64) |
| (`pause_on`, domain: PauseDomain) | (actor: Address, expires_at: u64) |
| (`pause_off`, domain: PauseDomain) | (actor: Address,) |
| (`guard_add`,) | (guardian: Address,) |
| (`guard_rem`,) | (guardian: Address,) |
| (`name_fee`, talos_id: u32) | (payer: Address, asset: Address, fee: i128) |
| (`dep_path`,) | (deprecated: String, replacement: String) |

Name transfer proposals expire at `expires_at` (Unix timestamp), seven days
after proposal. `name_trf` is emitted when a proposal is recorded, `name_acc`
when the recipient accepts and the name mappings move, and `name_cnl` when
the source creator cancels.

The `nm_*` events are the bounded name-transfer history: `action_kind` is
`set_admin` or `set_registry`, `subject` is the transfer target, and
`actor` is the proposer/canceller. They mirror a bounded on-chain log
(`transfer_history_len` / `transfer_record_at`), FIFO-capped at
`MAX_TRANSFER_HISTORY`. Historical agent identifiers (`talos_id`) are never
mutated by these transfers, so name ownership stays stable across them.

**`pause_on` semantics:**
- `domain` identifies the paused write path (`NameRegistration`).
- `expires_at` is the Unix timestamp when the pause automatically lifts.
  A value of `0` means the pause is indefinite (only settable by the admin).
  Privacy-safe: no caller transaction hash or secret data is included.

**Pause expiry rules (enforced on-chain, #597):**
- Admin can set `expires_at = 0` (indefinite) or `> 0` up to `MAX_ADMIN_PAUSE_SECS` (30 days).
- Guardian can only pause for `1 .. MAX_GUARDIAN_PAUSE_SECS` (7 days) — duration = 0 is rejected.
- A guardian cannot overwrite an admin-set pause (`DomainLockedByAdmin` error).
- Pauses are lazily expired: `is_paused` / `pause_info` treat an expired record as inactive
  without removing it from storage; explicit `unpause` removes the record and emits `pause_off`.
- `pause_off` is only emitted on an explicit admin `unpause` call, not on lazy expiry.

### Shared `pause_control` and `admin_controls`

These helper crates publish events through the calling contract's event stream.
The domain pause events are distinct from the `pause_on` / `pause_off` events
used by `talos_name_service`.

| topics | data | meaning |
|---|---|---|
| (`dom_paus`, actor: Address) | (domain_id: u32, duration: u64) | domain paused; `duration = 0` is indefinite |
| (`dom_resm`, actor: Address) | (domain_id: u32,) | domain explicitly unpaused |
| (`dom_expd`,) | (domain_id: u32,) | domain pause expired at or after its expiry timestamp |
| (`guard_add`,) | (guardian: Address,) | guardian registered |
| (`guard_rem`,) | (guardian: Address,) | guardian deregistered |

`dom_expd` is emitted only when `expire_if_elapsed` observes an active pause
at or beyond its expiry timestamp. These event shapes have typed fixtures and
round-trip checks in `contracts/indexer_fixtures`.

### talos_dividends
| topics | data |
|---|---|
| (`ep_cmt`, talos_id: u32) | (epoch_id: u64, total: i128, expiry_secs: u64) |
| (`div_clm`, epoch_id: u64, patron: Address) | (talos_id: u32, amount: i128, role: PatronRole) |
| (`div_dst`, epoch_id: u64) | (talos_id: u32, dust: i128) |
| (`ep_rcv`, epoch_id: u64) | (talos_id: u32, recovered: i128, admin: Address) |
| (`adm_prp`,) | (current: Address, proposed: Address) |
| (`adm_acc`,) | (new_admin: Address,) |
| (`adm_cnl`,) | (cancelled: Address,) |

### Shared `storage_migration` primitive

These events are emitted by the shared migration helpers through the calling
contract's event stream.

| topics | data | meaning |
|---|---|---|
| (`sch_mig`,) | (from_version: u32, to_version: u32) | migration completed |
| (`sch_rbk`,) | (from_version: u32, to_version: u32) | schema version rolled back |
| (`sch_abt`,) | (from_version: u32, to_version: u32) | pending migration step aborted; schema version remains unchanged |

`VoteChoice` is `{ Approve | Reject }`; `ProposalStatus` is
`{ Active | Approved | Rejected | Executed | Cancelled | Queued }`; `PatronRole` is
`{ Creator | Investor | Treasury }`. These enums are `#[contracttype]` and
additive-only (new variants are appended at the end).

## 4. Compatibility & versioning rules

- **Additive** (new event, new trailing data field): minor version bump, backward compatible — old indexers keep working, ignore the new field.
- **Breaking** (removed/reordered/type-changed field, repurposed topic symbol): a **new topic symbol** must be introduced (e.g. `tls_crt` → `tls_crt2`); the old symbol is retired but its meaning is never reused. Major version bump.
- Every event is emitted from exactly one code path per contract; enums used in data (e.g. `AdminAction`, `ProposalStatus`) are `#[contracttype]` and additive-only (new variants appended at the end).
- **Fixture format versioning note:** the canonical fixture file
  `contracts/fixtures/event_fixtures.json` carries a top-level `spec_version`
  field. Any change that alters how events decode (a new topic position, a
  reordered/retargeted data field, a new event family, or a changed type)
  **MUST** bump `spec_version` in the same commit as the fixture change and
  keep the `event_catalog` in lock-step with the Rust event definitions.
  Additive fixture additions (a new example event that reuses an existing
  catalog entry, new empty-range rows) only need a minor bump. Consumers
  should assert the `spec_version` they expect before decoding.

## 5. Conformance fixtures

See `contracts/fixtures/event_fixtures.json` — a versioned fixture document
with:

- `event_catalog` — the canonical topic-position + data-shape catalog per
  event family (`creation`, `update`, `governance`, `payment`).
- `fixtures` — one worked example per event type. Each entry carries the raw
  `topics`/`data` plus a fully-decoded `decoded` payload; any indexer
  implementation should decode the raw form and match `decoded` exactly.
- `empty_ranges` — representative ledger ranges that must return zero events.
- `malformed` — payloads that must be rejected (empty topics, non-symbol
  `topics[0]`, topic-type mismatch, wrong data arity/type).

### Bounded query helper

`contracts/fixtures/event-query.ts` is the reference TypeScript helper:

- `parseFixtureSet` / `parseEventFixture` — validate the document and decode
  each event against the catalog (throws on malformed payloads / unknown
  events).
- `queryEvents(set, { contract?, topic?, fromLedger, toLedger, pageSize, page? })` —
  queries by topic and **inclusive** ledger range with 1-based pagination.
- **Bounds are enforced, never silently clamped:** both `fromLedger` and
  `toLedger` are required (an unbounded range throws `UnboundedRangeError`);
  `pageSize` is required and must fall within
  `[bounds.min_page_size, bounds.max_page_size]` (an unbounded page size
  throws `UnboundedPageSizeError`); the span
  `toLedger - fromLedger + 1` cannot exceed `bounds.max_ledger_span`.

Run the fixture and helper tests with:

```bash
pnpm --dir contracts test:fixtures   # vitest run fixtures
```

Existing `cargo test -p talos_registry event_fixtures`-style Rust assertions
remain authoritative for on-chain shape; the JSON fixtures let a non-Rust
indexer validate the same guarantee without the Soroban toolchain.

## 6. Operational notes

- Rollback: this is a documentation + read-only fixture change. Reverting
  the commit fully restores prior state; no migration or on-chain change
  is involved.
- Verification: `pnpm --dir contracts test:fixtures` runs fixture parsing,
  per-family end-to-end decode, empty-range, malformed-payload, and
  bounded-query tests against the checked-in fixture file.
