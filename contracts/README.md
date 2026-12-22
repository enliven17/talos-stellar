# Talos Protocol — Soroban Smart Contracts

Stellar-based smart contracts for the Talos Protocol, built with Rust and the Soroban SDK.

See [EVENTS.md](./EVENTS.md) for the full contract event indexing specification.

## Contracts

### 1. TalosRegistry

- **Purpose**: Creates and manages Talos entities on-chain
- **Features**:
  - Talos creation with metadata (name, category, description)
  - Patron configuration (creator/investor/treasury shares)
  - Kernel policy management (approval thresholds, GTM budget)
  - Pulse token metadata storage
  - **Metadata byte limits** (`create_talos`/`update_pulse` reject `name` > 64, `category` > 32, `description` > 512, `Pulse.token_symbol` > 12 bytes; `name` and `token_symbol` must be non-empty)
  - 3% protocol fee to protocol wallet on creation
  - **Two-step admin transfer** (`propose_admin` / `accept_admin` / `cancel_admin_transfer`)
  - **Admin timelocks** (`schedule_action` / `execute_action` / `cancel_action` / `set_timelock_config`)
  - **Separated pause-control roles**: Creator can set dedicated pause and resume controllers for safe delegation
  - Pause controller can deactivate Talos, resume controller can activate Talos
  - Creator retains full pause/resume capabilities regardless of controller settings
  - Enables operators and contributors to safely manage Talos lifecycle without creator intervention
  - **Interface version query** (`version()` — immutable, compile-time constant `(1, 1, 0)`)
  - **Stable interface identifier** (`interface_id()` returns `BytesN<32>` derived from `"TalosRegistry"` + version)
  - **Version negotiation** (`supports_version(maj, min, patch)`)
  - **Capability catalogue** (`interface_features()` returns `Vec<Symbol>`)
  - **Deprecation telemetry** (`dep_path` event emitted before panic when timelock is enabled)
  - **Asset allowlist** (`add_asset_to_allowlist` / `remove_asset_from_allowlist` / `is_asset_allowed` / `migrate_allowlist_entries`): stored in persistent storage with automatic TTL extension (with backward-compatible fallback and migration for legacy instance-storage entries)
  - Events: `tls_crt`, `tls_crt2`, `pat_upd`, `fee_chg`, `adm_prp`, `adm_acc`, `adm_cnl`, `tl_sch`, `tl_exec`, `tl_cnl`, `tl_cfg`, `dep_path`, `tls_paus`, `tls_resu`

### 2. TalosNameService

- **Purpose**: Human-readable name registration for Talos IDs
- **Features**:
  - Name → Talos ID mapping (e.g., "marketbot" → 42)
  - Validation: 3-32 chars, lowercase alphanumeric + hyphens, no consecutive hyphens
  - Admin-controlled registry contract pointer (`set_registry_contract`)
  - **Admin timelocks** (`schedule_action` / `execute_action` / `cancel_action` / `set_timelock_config`)
  - **Interface version query** (`version()` — immutable, compile-time constant `(1, 1, 0)`)
  - **Stable interface identifier** (`interface_id()` returns `BytesN<32>` derived from `"TalosNameService"` + version)
  - **Version negotiation** (`supports_version(maj, min, patch)`)
  - **Capability catalogue** (`interface_features()` returns `Vec<Symbol>`)
  - **Cross-contract compatibility** (`assert_registry_compatible()` cross-invokes Registry's `interface_id` + `version`)
  - **Deprecation telemetry** (`dep_path` event emitted before panic when timelock is enabled)
  - Events: `name_reg`, `name_reg2`, `tl_sch`, `tl_exec`, `tl_cnl`, `tl_cfg`, `dep_path`, `compat_ok`, `compat_err`

### 3. TalosGovernance
- **Purpose**: Token-weighted governance for Talos Protocol
- **Features**:
  - Proposal creation for Talos governance decisions
  - Token-weighted voting based on Pulse token holdings
  - Snapshot-based vote weight calculation (balances at proposal creation)
  - Quorum and consensus-based proposal approval/rejection
  - Configurable voting periods and thresholds
  - **Two-step admin transfer** (`propose_admin` / `accept_admin` / `cancel_admin_transfer` / `pending_admin`)
  - **Interface version query** (`version()` — immutable, compile-time constant `(1, 0, 0)`)
  - **Stable interface identifier** (`interface_id()` returns `BytesN<32>` derived from `"TalosGovernance"` + version)
  - **Version negotiation** (`supports_version(maj, min, patch)`)
  - **Capability catalogue** (`interface_features()` returns `Vec<Symbol>`)
  - Events: `proposal_created`, `vote_cast`, `proposal_status_changed`, `adm_prp`, `adm_acc`, `adm_cnl`
  - **Scoped emergency pause controls** (`pause_domain` / `unpause_domain` / `is_domain_paused`) with domain-scoped pausing, auto-expiration, and event emission

- **Purpose**: Token-weighted governance for the Talos Protocol, enabling proposals, voting with snapshot weight calculation, delegation, quorum progress tracking, dividend distribution snapshots, and emergency pause controls.
- **Features**:
  - **Proposal lifecycle management**: `create_proposal` creates active governance proposals bounded by ledger sequences (`start_ledger` to `end_ledger`); `finalize_proposal` transitions expired proposals to `Approved` or `Rejected`; `execute_proposal` transitions approved proposals to `Executed`.
  - **Token-weighted voting**: Token holders cast votes (`VoteChoice::Approve` or `VoteChoice::Reject`) weighted by Pulse token snapshot balances or checkpoint history at `snapshot_ledger`.
  - **Vote delegation & checkpoint history**: Token holders can delegate voting power via `delegate`; historical voting power tracked via checkpoints (`get_past_votes`).
  - **Quorum & consensus thresholds**: Configurable quorum floor (`quorum_threshold`) and approval consensus threshold (`consensus_threshold` in basis points).
  - **Quorum state monitoring**: Pure read-only query `get_proposal_quorum_state` calculates realtime votes cast, quorum percentage, approval basis points, and consensus progress.
  - **One-time quorum event**: Emits `qrm_rchd` exactly once when `total_votes >= quorum_threshold`, guarded by an on-chain idempotency sentinel (`DataKey::QuorumReached`).
  - **Two-step admin transfer** (`propose_admin` / `accept_admin` / `cancel_admin_transfer` / `get_pending_admin`), mirroring the registry's admin rotation with `adm_prp` / `adm_acc` / `adm_cnl` events.
  - **Dividend distribution snapshots**: Administrator records periodic dividend distribution snapshots (`record_dividend_snapshot`) with sequential epoch numbering, `total_usdc`, `per_token_usdc`, and ledger timestamps; paginated retrieval via `get_dividend_snapshots_page`.
  - **Scoped emergency pause controls**: Domain-scoped pausing via `pause_domain`, `unpause_domain`, `is_domain_paused`, and `get_domain_pause_status`:
    - `PAUSE_PROPOSAL_CREATION` (Domain `7`): Guards `create_proposal`.
    - `PAUSE_GOVERNANCE_VOTING` (Domain `8`): Guards `vote`.
    - `PAUSE_GOVERNANCE_CONFIG` (Domain `9`): Guards `update_config`, `cache_token_balance`, `touch_all_ttl`, `extend_ttl_batch`, `delegate`, and `update_voting_power`.
  - **Storage TTL maintenance**: Proactive Soroban storage lifetime extension via `touch_proposal`, `touch_all_ttl`, `extend_ttl_batch`, and health monitoring via `get_storage_health`.
  - **Interface versioning**: Constant SemVer `version()` returning `(1, 1, 0)`, `interface_id()`, `deployment_manifest_digest()`, `supports_version()`, and `interface_features()`.
- **Governance Configuration Parameters (`GovernanceConfig`)**:
  - `quorum_threshold` (`i128`): Minimum total vote weight (`yes_votes + no_votes`) required for a proposal to be valid and capable of approval. Must be `> 0`.
  - `consensus_threshold` (`i128`): Approval ratio required to pass, in basis points (`1..=10_000`, where `10_000` = 100%). Must be `1..=10000`.
  - `voting_period_ledgers` (`u32`): Active voting window in Stellar ledgers from proposal creation (`end_ledger = current_ledger + voting_period_ledgers`). Must be `> 0`.
  - `pulse_token_address` (`Address`): Contract address of the Pulse token used for balance snapshots and vote weight calculation.
- **Entry Points**:
  - `initialize(admin, pulse_token_address, quorum_threshold, consensus_threshold, voting_period_ledgers)`: One-time contract initialization (admin auth).
  - `propose_admin(admin, new_admin)`: Propose a new admin (current admin auth); replaced nominations override earlier ones.
  - `accept_admin()`: Accept the admin role as the pending nominee (pending admin auth); the previous admin loses all rights immediately.
  - `cancel_admin_transfer(admin)`: Cancel an in-progress admin transfer (current admin auth).
  - `get_pending_admin() -> Option<Address>`: Read the pending admin address, if any.
  - `create_proposal(proposer, talos_id, title, description) -> u32`: Create a new proposal with title and description (proposer auth; rejects empty title/description).
  - `vote(voter, proposal_id, choice)`: Cast an `Approve` or `Reject` vote weighted by snapshot balance (voter auth; rejects double voting, zero balance, or ended voting period).
  - `finalize_proposal(proposal_id)`: Finalize status to `Approved` or `Rejected` after voting period ends (permissionless).
  - `execute_proposal(proposal_id)`: Mark an approved proposal as `Executed` (permissionless). When an execution timelock is configured, a proposal that carries an action must first be queued and can execute only in `[eta, eta + grace_period]`.
  - `set_execution_timelock(admin, config: TimelockConfig)` / `remove_execution_timelock(admin)` / `get_execution_timelock() -> Option<TimelockConfig>`: Opt-in execution delay for proposals that carry an action (admin auth; `min_delay` must be `1..=2_592_000` seconds, `grace_period` must be `1..=2_592_000` seconds). New settings apply to proposals queued afterwards.
  - `queue_proposal(proposal_id) -> QueuedActionRecord`: Queue an `Approved` proposal that carries an action behind the timelock (permissionless). Writes an immutable record `{ action_digest, queued_at, eta, grace_period }` and moves the proposal to `Queued`.
  - `cancel_queued_proposal(admin, proposal_id) -> CancellationRecord`: Cancel a `Queued` proposal during its delay (admin auth; only while `now < eta`, rejected with `Cancellation window closed` from the ETA on; not blocked by a governance pause). Writes an immutable record `{ cancelled_by, cancelled_at, eta }`, keeps the queue record, and moves the proposal to `Cancelled`. The proposer's `cancel_proposal` is unchanged (active proposals with no votes only).
  - `get_queued_action(proposal_id) -> Option<QueuedActionRecord>` / `get_queue_cancellation(proposal_id) -> Option<CancellationRecord>`: The retained, verifiable record of queued and cancelled intent.
  - `get_proposal(proposal_id) -> Option<Proposal>`: Read proposal struct and current tallies.
  - `get_vote(proposal_id, voter) -> Option<Vote>`: Read a voter's cast vote.
  - `get_proposal_action_digest(proposal_id) -> Option<BytesN<32>>`: Canonical approved action digest.
  - `get_execution_receipt(proposal_id) -> Option<ExecutionReceipt>`: Immutable successful execution receipt.
  - `get_proposal_quorum_state(proposal_id) -> Option<ProposalQuorumState>`: Real-time query of quorum attainment and approval bps.
  - `delegate(delegator, delegatee)`: Delegate voting weight to another account (delegator auth).
  - `get_past_votes(account, ledger) -> i128`: Query historical voting weight at a specific ledger.
  - `update_voting_power(admin, account, new_balance)`: Record voting power checkpoint for an account (admin auth).
  - `cache_token_balance(admin, ledger, address, balance)`: Pre-cache token balance snapshot (admin auth).
  - `update_config(admin, config)`: Update governance parameters and thresholds (admin auth).
  - `get_config() -> Option<GovernanceConfig>`: Read active governance configuration.
  - `get_admin() -> Option<Address>`: Read administrator address.
  - `record_dividend_snapshot(admin, talos_id, total_usdc, per_token_usdc) -> u32`: Record a dividend snapshot epoch (admin auth).
  - `get_dividend_snapshot(epoch) -> Option<DividendSnapshot>`: Read dividend snapshot for an epoch.
  - `get_dividend_snapshots_page(offset, limit) -> Vec<DividendSnapshot>`: Paginated dividend snapshot query (limit clamped to `50`).
  - `dividend_epoch_count() -> u32`: Total recorded dividend snapshot epochs.
  - `next_proposal_id() -> u32`: Current sequential proposal counter.
  - `touch_proposal(proposal_id) -> bool`: Touch proposal storage key to extend Soroban TTL.
  - `touch_all_ttl() -> (u32, u32)`: Sweep and renew proposal and admin storage keys (admin auth).
  - `extend_ttl_batch(limit, min_age, max_age) -> (u32, u32)`: Bounded TTL extension for proposal storage (admin auth).
  - `get_storage_health() -> (u32, u32, u32, u32, u32)`: Query proposal storage health tuple `(min_age, max_age, keys_below_warn, keys_below_crit, total_keys)`.
  - `pause_domain(domain_id, duration)` / `unpause_domain(domain_id)`: Emergency pause controls (admin auth).
  - `is_domain_paused(domain_id) -> bool` / `get_domain_pause_status(domain_id) -> Option<PauseStatus>`: Pause status queries.
  - `version() -> (u32, u32, u32)`: Returns compile-time `(1, 2, 0)`.
  - `interface_id() -> BytesN<32>`: Stable 32-byte interface identifier.
  - `deployment_manifest_digest() -> BytesN<32>`: Manifest digest.
  - `supports_version(major, minor, patch) -> bool`: SemVer compatibility check.
  - `interface_features() -> Vec<Symbol>`: Returns `["proposal_lifecycle", "vote_weighting", "config_admin", "interface_query", "quorum_state", "execution_receipts", "role_capabilities"]`.
- **Events**:
  - `prop_crt`: `(symbol_short!("prop_crt"), proposal_id: u32)` → `EventProposalCreated { proposal_id, talos_id, proposer, snapshot_ledger, end_ledger }`.
  - `vote`: `(symbol_short!("vote"), proposal_id: u32)` → `EventVoteCast { proposal_id, voter, choice, weight }`.
  - `prop_stat`: `(symbol_short!("prop_stat"), proposal_id: u32)` → `EventProposalStatusChanged { proposal_id, status }`.
  - `act_rcpt`: `(symbol_short!("act_rcpt"), proposal_id: u64)` → `(namespace: String, action_digest: BytesN<32>, executed_at: u64)` after successful execution.
  - `qrm_rchd`: `(symbol_short!("qrm_rchd"), proposal_id: u32)` → `EventQuorumReached { proposal_id, votes_cast, quorum_threshold, approval_bps }`.
  - `div_snap`: `(symbol_short!("div_snap"), epoch: u32)` → `EventDividendSnapshotRecorded { epoch, talos_id, total_usdc, per_token_usdc, snapshot_ledger }`.
  - Pause events: `dom_paus`, `dom_resm`, `dom_expd`.
  - TTL events: `ttl_touch`, `ttl_batch`, `ttl_warn`.
- **Errors & Panics**:
  - `"Already initialized"`: Attempted to initialize more than once.
  - `"Quorum must be positive"`: Initialization or config update with `quorum_threshold <= 0`.
  - `"Consensus threshold must be 1..10000 bps"`: Threshold outside `1..=10000` bps.
  - `"Voting period must be positive"`: Voting period duration set to `0`.
  - `"Title cannot be empty"` / `"Description cannot be empty"`: Missing proposal metadata.
  - `"Proposal not found"`: Queried or voted on a non-existent proposal ID.
  - `"Proposal is not active"`: Voting or finalizing a proposal not in `Active` status.
  - `"Voting period has ended"`: Vote attempted after `proposal.end_ledger`.
  - `"Voting period has not ended"`: Finalize attempted before `proposal.end_ledger`.
  - `"Already voted on this proposal"`: Voter address has already cast a ballot.
  - `"No voting power"`: Snapshot balance / checkpoint weight at `snapshot_ledger` is `0`.
  - `"Proposal is not approved"`: Attempted to execute a proposal that was rejected or active.
  - `"Unauthorized admin"`: Privileged call signed by non-admin address.
  - `"Balance cannot be negative"` / `"total_usdc cannot be negative"` / `"per_token_usdc cannot be negative"`: Negative amounts rejected.
  - `"Domain is paused"`: Mutation attempted while the corresponding pause domain is active.

### 4. TalosDividends

- **Purpose**: Pull-based dividend distribution and claim management for the Talos protocol. Allows distributors to commit payout epochs on ledger, enabling patrons to independently claim their allocations without unbounded on-chain loops, with rounding dust accounting and expiry recovery.
- **Features**:
  - **Pull-based claim architecture**: Bounded O(1) gas per transaction regardless of patron count. The distributor commits an epoch, and patrons pull their own shares.
  - **Single claim guarantee**: `ClaimedByTalos(talos_id, epoch_id, claimant)` storage key prevents double-claims per agent and epoch, with fallback to legacy `Claimed(epoch_id, claimant)` for backwards compatibility.
  - **Proportional role allocation**: Calculates payouts from on-chain patron shares (`creator_share`, `investor_share`, `treasury_share`), enforcing `creator_share + investor_share + treasury_share == 100`.
  - **Rounding dust tracking**: Computes and stores rounding remainder (`RoundingDust`) on first claim, ensuring exact conservation of funds. Emits `div_dst`.
  - **Cross-client conservation fixtures**: `fixtures/dividend_conservation.json` publishes canonical floor-allocation vectors, including reordered claims and indivisible remainders. Rust contract tests and TypeScript clients can verify the same final liabilities from this fixture format.
  - **Accounting invariant enforcement**: Tracks `claimed_amount <= total_amount` on every claim; prevents over-distribution (`AccountingOverflow`).
  - **Idempotent epoch commits**: `commit_epoch` prevents duplicate epoch creation with identical `(talos_id, epoch_id)` (`EpochAlreadyExists`); `commit_epoch_idempotent` binds an administrator-supplied 32-byte key to canonical parameters, safely replaying on duplicates and rejecting conflicting key reuse (`IdempotencyConflict`).
  - **Expiry & unclaimed fund recovery**: Unclaimed allocations after epoch expiry can be swept back by the admin via `recover_expired`.
  - **Interface versioning**: Constant SemVer `version()` returning `(1, 1, 0)`.
- **Dividend Claim Windows & Expiry Rules**:
  - `MIN_EXPIRY_SECS`: `3_600` seconds (1 hour). Epoch claim windows cannot be shorter than 1 hour.
  - `MAX_EXPIRY_SECS`: `31_536_000` seconds (365 days / 1 year). Epoch claim windows cannot exceed 1 year.
  - `MIN_EPOCH_AMOUNT`: `1` stroop-equivalent unit.
  - **Active Claim Window (`now <= created_at + expiry_secs`)**: Eligible patrons can call `claim_dividend`. Calls to `recover_expired` are rejected with `ContractError::EpochNotExpired`.
  - **Expired Claim Window (`now > created_at + expiry_secs`)**: Claims are rejected with `ContractError::EpochExpired`. Admin can call `recover_expired` to sweep remaining unclaimed funds (`total_amount - claimed_amount`).
  - **Recovered State**: Once recovered, epoch transitions to `EpochStatus::Recovered`. Second recovery attempts return `ContractError::AlreadyRecovered`.
- **Entry Points**:
  - `initialize(admin, registry_contract) -> Result<(), ContractError>`: Initialize contract admin and registry contract address.
  - `commit_epoch(admin, talos_id, total_amount, expiry_secs) -> Result<u64, ContractError>`: Commit a new dividend epoch with total funds and expiry window (admin auth).
  - `commit_epoch_manifest(admin, talos_id, funded_amount, entitlement_digest, expiry_secs) -> Result<u64, ContractError>`: Commit a round with an immutable funding amount and recipient entitlement digest.
  - `commit_epoch_idempotent(admin, idempotency_key, talos_id, total_amount, expiry_secs) -> Result<u64, ContractError>`: Commit a new dividend epoch bound to an administrator-supplied 32-byte key; returns the original epoch ID on identical replay and rejects conflicting key reuse with `IdempotencyConflict` (admin auth).
  - `claim_dividend(claimant, talos_id, epoch_id, patron_creator, patron_investor, patron_treasury, creator_share, investor_share, treasury_share) -> Result<i128, ContractError>`: Claim dividend allocation for a patron role (claimant auth).
  - `recover_expired(admin, talos_id, epoch_id) -> Result<i128, ContractError>`: Sweep unclaimed funds after epoch expiration (admin auth).
  - `get_epoch(talos_id, epoch_id) -> Option<EpochRecord>`: Query epoch metadata, amounts, and lifecycle status (`Active`, `Expired`, `Recovered`).
  - `has_claimed(epoch_id, claimant) -> bool`: Query whether a claimant has claimed an epoch (legacy query checking `Claimed`).
  - `has_claimed_talos(talos_id, epoch_id, claimant) -> bool`: Query whether a claimant has claimed an epoch for a specific agent (checking `ClaimedByTalos` and fallback `Claimed`).
  - `get_rounding_dust(talos_id, epoch_id) -> Option<i128>`: Query recorded rounding dust for an epoch.
  - `get_round_manifest(talos_id, epoch_id) -> Option<DistributionRoundManifest>`: Query the funding, entitlement digest, claimed amount, and rounding dust audit record.
  - `next_epoch_id(talos_id) -> u64`: Query next sequential epoch ID for a Talos.
  - `get_admin() -> Option<Address>`: Query contract admin address.
  - `get_registry() -> Option<Address>`: Query configured registry contract address.
  - `version() -> (u32, u32, u32)`: Returns compile-time `(1, 1, 0)`.
- **Events**:
  - `ep_cmt`: Topics: `(symbol_short!("ep_cmt"), talos_id: u32)`. Data: `(epoch_id: u64, total: i128, expiry_secs: u64)`. Emitted when an epoch is committed.
  - `div_clm`: Topics: `(symbol_short!("div_clm"), epoch_id: u64, patron: Address)`. Data: `(talos_id: u32, amount: i128, role: PatronRole)`. Emitted on successful claim.
  - `div_dst`: Topics: `(symbol_short!("div_dst"), epoch_id: u64)`. Data: `(talos_id: u32, dust: i128)`. Emitted when rounding remainder is recorded on first claim.
  - `ep_rcv`: Topics: `(symbol_short!("ep_rcv"), epoch_id: u64)`. Data: `(talos_id: u32, recovered: i128, admin: Address)`. Emitted when expired funds are swept.
- **Errors (`ContractError`)**:
  - `AlreadyInitialized` (`1`): Contract already initialized.
  - `NotInitialized` (`2`): Required contract storage missing.
  - `Unauthorized` (`3`): Caller is not the configured admin.
  - `EpochNotFound` (`4`): Referenced epoch does not exist.
  - `AlreadyClaimed` (`5`): Patron has already claimed this epoch.
  - `EpochExpired` (`6`): Claim window has elapsed.
  - `EpochNotExpired` (`7`): Recovery attempted before claim window ended.
  - `ZeroAllocation` (`8`): Computed allocation rounds to zero.
  - `InvalidEpochParams` (`9`): `total_amount < 1` or `expiry_secs` outside `3_600..=31_536_000`.
  - `NotAPatron` (`10`): Claimant address does not match creator, investor, or treasury.
  - `Overflow` (`11`): Checked arithmetic overflow detected.
  - `EpochAlreadyExists` (`12`): Duplicate epoch commit attempted.
  - `TalosNotFound` (`13`): Registry returned no Talos for `talos_id`.
  - `AccountingOverflow` (`14`): Claim would cause `claimed_amount > total_amount`.
  - `AlreadyRecovered` (`15`): Epoch funds have already been recovered.
  - `InvalidPatronShares` (`16`): Supplied patron shares do not sum to 100%.

All deployed contracts implement scoped emergency pause controls or pull-based security invariants with explicit authorization, auto-expiration, and event emission.

## Event Schema Compatibility

Both contracts expose a pure-read `event_schema_version()` entry point that
returns a typed `{ major, minor }` value. The current canonical version is
`{ major: 1, minor: 0 }`.

Indexers should call this helper during startup and reject or quarantine a
deployment whose `major` version they do not support. A major-version change
indicates a breaking event payload change; minor versions are reserved for
backwards-compatible additions.

The helper does not alter event names, topics, data fields, or field order.

### 4. TalosDividends
- **Purpose**: Pro-rata dividend distribution to Mitos token holders
- **Features**:
  - Epoch-based revenue commits (`commit_epoch`)
  - Pro-rata patron claims (`claim_dividend`)
  - Stale-epoch recovery (`recover_expired`)
  - **Scoped pause controls** — see [Pause Domains](#pause-domains) below
  - Events: `ep_commit`, `div_claim`, `ep_recov`, `pc_pause`, `pc_unpause`

### 5. PauseControl (library crate)
- **Purpose**: Reusable, domain-scoped pause/unpause primitive for any Soroban contract
- **Features**:
  - Named pause domains — freeze only the affected functionality
  - Temporary storage: pause entries expire automatically with Soroban TTL
  - `check_not_paused(env, domain)` — guard function, returns `Err(DomainPaused)` when paused
  - `pause_domain(env, domain)` / `unpause_domain(env, domain)` — state setters
  - `is_paused(env, domain)` — query helper
  - Events: `pc_pause`, `pc_unpause`

## Pause Domains

`TalosDividends` uses **scoped pause controls** so operators can freeze only the
affected operation during an incident without halting unrelated functionality.

### Domain table

| Domain symbol | Entry point(s) gated      | When to use                                           |
|---------------|---------------------------|-------------------------------------------------------|
| `"commit"`    | `commit_epoch`            | Halt new epoch commits while investigating a faulty epoch |
| `"claim"`     | `claim_dividend`          | Halt patron claims while an epoch is under review     |

### Pause / unpause flow

```
# Halt commits only (claims still work)
stellar contract invoke --id <CONTRACT_ID> -- pause --admin GADMIN... --domain commit

# Halt claims only (commits still work)
stellar contract invoke --id <CONTRACT_ID> -- pause --admin GADMIN... --domain claim

# Restore after the incident is resolved
stellar contract invoke --id <CONTRACT_ID> -- unpause --admin GADMIN... --domain claim
stellar contract invoke --id <CONTRACT_ID> -- unpause --admin GADMIN... --domain commit
```

Only the contract **admin** may call `pause` or `unpause`.

### Recovery (`recover_expired`) while paused

`recover_expired` is intentionally **not gated** by any pause domain.
Recovery is a maintenance operation that marks stale epochs as expired and
keeps persistent storage healthy; blocking it during an incident would worsen
the situation rather than contain it.

If a complete operational freeze is needed (including recovery), revoke the
admin key or deploy an upgraded contract rather than relying on pause domains.

### Raising a pause (adding a new domain)

To add a new domain to an existing contract:

1. Define a `const DOMAIN_XYZ: &str = "xyz"` constant.
2. Add `check_not_paused(&env, Symbol::new(&env, DOMAIN_XYZ))` at the top of the guarded entry point.
3. Document the domain in this table.
4. Add unit tests in the contract's test module.

## Prerequisites

```bash
# Install Rust
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
rustup target add wasm32v1-none

# Install Soroban CLI
cargo install --locked soroban-cli

# Install wasm-opt for optimization
cargo install wasm-opt
```

## Build

```bash
# Build all contracts
pnpm build

# Build individual contracts
pnpm build:registry
pnpm build:name-service
cargo build --target wasm32v1-none --release -p talos-governance
cargo build --target wasm32v1-none --release -p talos-dividends
```

## Deployment Guide

### Step 1: Environment Setup

Before deploying, ensure all prerequisites are installed and configured:

```bash
# 1. Install/update Rust and WASM target
rustup update
rustup target add wasm32v1-none

# 2. Install Stellar CLI (replaces soroban-cli)
cargo install --locked stellar-cli --features opt

# 3. Create a Stellar keypair for the deployer account
stellar keys generate --network testnet deployer

# 4. Fund the deployer account
# Visit: https://lab.stellar.org (testnet) or contact Stellar support (mainnet)
# Ensure the account has enough XLM (~2-5 XLM for deployment gas)

# 5. (Optional) Set environment variables
export STELLAR_NETWORK=testnet  # or mainnet
export STELLAR_ACCOUNT_ID=<your-deployer-public-key>  # G...
export TALOS_PROTOCOL_WALLET=<protocol-wallet-public-key>  # G...
```

### Step 2: Build Contracts

From the `contracts/` directory:

```bash
cd contracts

# Build all contracts in release mode (optimized for WASM)
cargo build --target wasm32v1-none --release

# Output location:
# - target/wasm32v1-none/release/talos_registry.wasm
# - target/wasm32v1-none/release/talos_name_service.wasm
# - target/wasm32v1-none/release/talos_governance.wasm
# - target/wasm32v1-none/release/talos_dividends.wasm
```

**Testnet vs Mainnet**: The `--network` flag in deployment commands switches targets:
- **Testnet** (`--network testnet`): Test environment, free XLM from friendbot, instant finality
- **Mainnet** (`--network mainnet`): Production environment, real XLM costs, canonical ledger

### Step 3: Deploy Contracts

Option A: Manual Deployment (full control)

```bash
# Deploy TalosRegistry
REGISTRY_CONTRACT=$(stellar contract deploy \
  --wasm target/wasm32v1-none/release/talos_registry.wasm \
  --network testnet \
  --source deployer)
echo "TalosRegistry: $REGISTRY_CONTRACT"

# Deploy TalosNameService
NAME_SERVICE_CONTRACT=$(stellar contract deploy \
  --wasm target/wasm32v1-none/release/talos_name_service.wasm \
  --network testnet \
  --source deployer)
echo "TalosNameService: $NAME_SERVICE_CONTRACT"

# Initialize TalosNameService with TalosRegistry address
stellar contract invoke \
  --id "$NAME_SERVICE_CONTRACT" \
  --network testnet \
  --source deployer \
  -- \
  initialize \
  --registry_id "$REGISTRY_CONTRACT"
```

Option B: Automated Deployment (recommended)

```bash
# Run the deployment script from contracts/ directory
./deploy.sh testnet --source deployer

# The script will:
# 1. Build all four contracts in release mode
# 2. Deploy TalosRegistry, TalosNameService, TalosGovernance, TalosDividends
# 3. Initialize each contract (skips already-initialized contracts — idempotent)
# 4. Output all four environment variable assignments

# Mainnet deployment requires explicit confirmation (--yes or interactive prompt):
./deploy.sh mainnet --source deployer --yes

# Optional env vars to auto-initialize governance and dividends:
#   GOVERNANCE_ADMIN=G...         Admin address for TalosGovernance
#   GOVERNANCE_PULSE_TOKEN=C...   Pulse token contract address
#   GOVERNANCE_QUORUM_THRESHOLD=100          (default)
#   GOVERNANCE_CONSENSUS_THRESHOLD=5100      (default, basis points)
#   GOVERNANCE_VOTING_PERIOD_LEDGERS=17280   (default, ~1 day)
#   DIVIDENDS_ADMIN=G...          Admin address for TalosDividends
#
# Contract IDs are cached under .deploy-ids/<network>/. Re-running the script
# skips already-deployed contracts. Delete a cache file to force re-deployment:
#   rm .deploy-ids/testnet/governance_id
```

### Step 4: Post-Deployment Configuration

After deployment, save the contract IDs to your configuration:

```bash
# Add to web/.env.local:
NEXT_PUBLIC_TALOS_REGISTRY_CONTRACT=C...
NEXT_PUBLIC_TALOS_NAME_SERVICE_CONTRACT=C...
NEXT_PUBLIC_TALOS_GOVERNANCE_CONTRACT=C...
NEXT_PUBLIC_TALOS_DIVIDENDS_CONTRACT=C...

# Also add to contracts/.env if deploying from contracts/:
TALOS_REGISTRY_CONTRACT=C...
TALOS_NAME_SERVICE_CONTRACT=C...
TALOS_GOVERNANCE_CONTRACT=C...
TALOS_DIVIDENDS_CONTRACT=C...
TALOS_PROTOCOL_WALLET=G...  # Receives protocol fees
```

### Step 5: Verify Deployment

Confirm contracts are deployed and initialized:

```bash
# Check TalosRegistry version (should return [1, 1, 0])
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --network testnet \
  -- \
  version

# Check TalosRegistry exists and returns next ID
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --network testnet \
  -- \
  next_talos_id

# Check TalosNameService is initialized
stellar contract invoke \
  --id "$NAME_SERVICE_CONTRACT" \
  --network testnet \
  -- \
  is_name_available \
  --name myagent

# Expected output: true (no names registered yet)
```

### Step 6: (Optional) Enable Admin Timelocks

Both contracts ship with timelocks **disabled by default** (`min_delay = 0`). To enable them after deployment:

```bash
# TalosRegistry — set a 24-hour min delay with a 7-day grace window
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --source admin-key \
  --network testnet \
  -- \
  set_timelock_config \
  --min_delay 86400 \
  --grace_period 604800

# TalosNameService — set the admin first (open bootstrap on first call)
stellar contract invoke \
  --id "$NAME_SERVICE_CONTRACT" \
  --source deployer \
  --network testnet \
  -- \
  set_admin \
  --new_admin GADMIN...

# Then configure timelocks
stellar contract invoke \
  --id "$NAME_SERVICE_CONTRACT" \
  --source admin-key \
  --network testnet \
  -- \
  set_timelock_config \
  --min_delay 86400 \
  --grace_period 604800
```

### Step 6.1: (Optional) Verify Interface Compatibility

Every Talos contract exposes a stable interface identifier and a
SemVer-style version query. Tools (SDKs, off-chain indexers, dependent
contracts) should call these before invoking any mutating entry-point.
See [`INTERFACE.md`](INTERFACE.md) for the full specification.

```bash
# TalosRegistry — verify version and interface id
stellar contract invoke --id "$REGISTRY_CONTRACT" --network testnet -- version
# Expected: [1, 1, 0]
stellar contract invoke --id "$REGISTRY_CONTRACT" --network testnet -- supports_version \
  --major 1 --minor 1 --patch 0
# Expected: true
stellar contract invoke --id "$REGISTRY_CONTRACT" --network testnet -- interface_features
# Expected: ["create_talos", "talos_lifecycle", "admin_transfer",
#           "timelock_admin", "protocol_fee", "interface_query", "fees_collector"]

# TalosNameService — assert registry compatibility via cross-contract check
stellar contract invoke --id "$NAME_SERVICE_CONTRACT" --network testnet -- assert_registry_compatible
# Emits `compat_ok` event with the registry's version tuple on success.

# TalosGovernance — verify version
stellar contract invoke --id "$GOVERNANCE_CONTRACT" --network testnet -- version
# Expected: [1, 0, 0]
```

### Environment Variables Reference

| Variable | Format | Purpose | Example |
|----------|--------|---------|---------| 
| `STELLAR_ACCOUNT_ID` | G-address | Deployer public key | `GBZLPFCWX4QIZTJQ6QXRZ...` |
| `STELLAR_SECRET_KEY` | S-key | Deployer secret key (deploy only, never commit) | `SBZVYK6IXGLZ...` |
| `TALOS_PROTOCOL_WALLET` | G-address | Receives 3% protocol fee on Talos creation | `GA3HQZTKR4U...` |
| `NEXT_PUBLIC_TALOS_REGISTRY_CONTRACT` | C-address | TalosRegistry contract ID | `CBZLPFCWX4QIZ...` |
| `NEXT_PUBLIC_TALOS_NAME_SERVICE_CONTRACT` | C-address | TalosNameService contract ID | `CBZLPFCWX4QIZ...` |
| `NEXT_PUBLIC_TALOS_GOVERNANCE_CONTRACT` | C-address | TalosGovernance contract ID | `CBZLPFCWX4QIZ...` |
| `NEXT_PUBLIC_TALOS_DIVIDENDS_CONTRACT` | C-address | TalosDividends contract ID | `CBZLPFCWX4QIZ...` |
| `GOVERNANCE_ADMIN` | G-address | Admin address for TalosGovernance `initialize` | `GBZLPFCWX4QIZ...` |
| `GOVERNANCE_PULSE_TOKEN` | C-address | Pulse token contract for governance voting weight | `CBZLPFCWX4QIZ...` |
| `GOVERNANCE_QUORUM_THRESHOLD` | integer | Minimum vote weight for quorum (default: `100`) | `100` |
| `GOVERNANCE_CONSENSUS_THRESHOLD` | integer | Approval basis points to pass (default: `5100`) | `5100` |
| `GOVERNANCE_VOTING_PERIOD_LEDGERS` | integer | Voting window in ledgers (default: `17280` ≈ 1 day) | `17280` |
| `DIVIDENDS_ADMIN` | G-address | Admin address for TalosDividends `initialize` | `GBZLPFCWX4QIZ...` |

### Deployment Checklist

- [ ] Rust toolchain installed: `rustc --version`
- [ ] WASM target installed: `rustup target list --installed | grep wasm32`
- [ ] Stellar CLI installed: `stellar --version`
- [ ] Deployer keypair created: `stellar keys ls`
- [ ] Deployer account has XLM: `stellar account info --source deployer --network testnet`
- [ ] Contracts build successfully: `cargo build --target wasm32v1-none --release`
- [ ] WASM files exist: `ls target/wasm32v1-none/release/*.wasm`
- [ ] TalosRegistry deployed and `version()` returns `[1, 1, 0]`
- [ ] TalosNameService initialized: `stellar contract invoke --id <NAME_SERVICE_ID> -- is_name_available --name test`
- [ ] TalosGovernance deployed (initialized if `GOVERNANCE_ADMIN` + `GOVERNANCE_PULSE_TOKEN` env vars set)
- [ ] TalosDividends deployed (initialized if `DIVIDENDS_ADMIN` env var set)
- [ ] All four contract IDs added to `.env.local`
- [ ] Timelock config set on registry/name-service contracts (if desired)

### Troubleshooting

| Issue | Cause | Solution |
|-------|-------|----------|
| "Signature verification failed" | Wrong network | Verify `--network testnet\|mainnet` matches keypair |
| "Account not found" | Deployer unfunded | Fund via lab.stellar.org or friendbot |
| "Build failed" | Missing WASM target | Run `rustup target add wasm32v1-none` |
| "Contract not initialized" | TalosNameService init skipped | Run initialize command with registry_id |
| "WASM too large" | Optimization issue | Run release build only: `--release` flag |
| "Timelock enabled: action must be scheduled" | min_delay > 0 | Use `schedule_action` then `execute_action` |
| "Timelock delay not met" | Executed before ETA | Wait for `eta` ledger timestamp |
| "Proposal expired" | Executed after grace window | Re-schedule; old proposal is permanently expired |
| "Domain is paused" / `ContractError::DomainPaused` | A guardian or the admin paused that write path | Wait for the pause to expire, or have the admin call `unpause` |
| "Caller is not admin or guardian" | Non-authorized address called `pause` | Have the admin add the caller via `add_guardian`, or use the admin key |
| "Domain locked by admin; guardians cannot modify" | A guardian tried to override an admin-set pause | Only the admin can change or lift it — call `unpause` with the admin key |

## Invoke Examples

### TalosRegistry & TalosNameService

```bash
# Create a Talos
soroban contract invoke \
  --id <REGISTRY_CONTRACT_ID> \
  --source-account mykey \
  --network testnet \
  -- \
  create_talos \
  --name "MyAgent" \
  --category "Marketing" \
  --description "AI marketing agent" \
  --patron '{"creator_share": 60, "investor_share": 25, "treasury_share": 15, "creator_addr": "G...", "investor_addr": "G...", "treasury_addr": "G..."}' \
  --kernel '{"approval_threshold": 1000, "gtm_budget": 20000, "min_patron_pulse": 1000}' \
  --pulse '{"total_supply": 1000000, "price_usd_cents": 250, "token_symbol": "AGNT"}' \
  --protocol_wallet "G..."

# Register a name (the owner address must authorize the transaction)
soroban contract invoke \
  --id <NAME_SERVICE_CONTRACT_ID> \
  --source-account mykey \
  --network testnet \
  -- \
  register_name \
  --owner <OWNER_STELLAR_ADDRESS> \
  --talos_id 1 \
  --name "myagent"

# Resolve a name
soroban contract invoke \
  --id <NAME_SERVICE_CONTRACT_ID> \
  --source-account mykey \
  --network testnet \
  -- \
  resolve_name \
  --name "myagent"
```

### TalosGovernance

```bash
# Initialize TalosGovernance
stellar contract invoke \
  --id <GOVERNANCE_CONTRACT_ID> \
  --source admin-key \
  --network testnet \
  -- \
  initialize \
  --admin <ADMIN_STELLAR_ADDRESS> \
  --pulse_token_address <PULSE_TOKEN_CONTRACT_ID> \
  --quorum_threshold 1000000000 \
  --consensus_threshold 6000 \
  --voting_period_ledgers 17280

# Create a governance proposal
stellar contract invoke \
  --id <GOVERNANCE_CONTRACT_ID> \
  --source proposer-key \
  --network testnet \
  -- \
  create_proposal \
  --proposer <PROPOSER_STELLAR_ADDRESS> \
  --talos_id 1 \
  --title "Upgrade GTM Strategy" \
  --description "Allocate additional funds for GTM campaigns"

# Cast a vote on a proposal (choice: Approve or Reject)
stellar contract invoke \
  --id <GOVERNANCE_CONTRACT_ID> \
  --source voter-key \
  --network testnet \
  -- \
  vote \
  --voter <VOTER_STELLAR_ADDRESS> \
  --proposal_id 1 \
  --choice '{"Approve": {}}'

# Query real-time proposal quorum progress and consensus state
stellar contract invoke \
  --id <GOVERNANCE_CONTRACT_ID> \
  --network testnet \
  -- \
  get_proposal_quorum_state \
  --proposal_id 1

# Finalize proposal status after voting period ends
stellar contract invoke \
  --id <GOVERNANCE_CONTRACT_ID> \
  --network testnet \
  -- \
  finalize_proposal \
  --proposal_id 1

# Execute an approved proposal
stellar contract invoke \
  --id <GOVERNANCE_CONTRACT_ID> \
  --network testnet \
  -- \
  execute_proposal \
  --proposal_id 1

# Record a dividend snapshot epoch (admin only)
stellar contract invoke \
  --id <GOVERNANCE_CONTRACT_ID> \
  --source admin-key \
  --network testnet \
  -- \
  record_dividend_snapshot \
  --admin <ADMIN_STELLAR_ADDRESS> \
  --talos_id 1 \
  --total_usdc 50000000000 \
  --per_token_usdc 50000

# Delegate voting power
stellar contract invoke \
  --id <GOVERNANCE_CONTRACT_ID> \
  --source delegator-key \
  --network testnet \
  -- \
  delegate \
  --delegator <DELEGATOR_STELLAR_ADDRESS> \
  --delegatee <DELEGATEE_STELLAR_ADDRESS>
```

### TalosDividends

```bash
# Initialize TalosDividends
stellar contract invoke \
  --id <DIVIDENDS_CONTRACT_ID> \
  --source deployer-key \
  --network testnet \
  -- \
  initialize \
  --admin <ADMIN_STELLAR_ADDRESS> \
  --registry_contract <REGISTRY_CONTRACT_ID>

# Commit a distribution epoch (min 1 hour = 3600s, max 1 year = 31536000s)
stellar contract invoke \
  --id <DIVIDENDS_CONTRACT_ID> \
  --source admin-key \
  --network testnet \
  -- \
  commit_epoch \
  --admin <ADMIN_STELLAR_ADDRESS> \
  --talos_id 1 \
  --total_amount 10000000000 \
  --expiry_secs 2592000

# Claim dividend allocation for a patron role
stellar contract invoke \
  --id <DIVIDENDS_CONTRACT_ID> \
  --source claimant-key \
  --network testnet \
  -- \
  claim_dividend \
  --claimant <CLAIMANT_STELLAR_ADDRESS> \
  --talos_id 1 \
  --epoch_id 1 \
  --patron_creator <CREATOR_STELLAR_ADDRESS> \
  --patron_investor <INVESTOR_STELLAR_ADDRESS> \
  --patron_treasury <TREASURY_STELLAR_ADDRESS> \
  --creator_share 60 \
  --investor_share 25 \
  --treasury_share 15

# Query epoch details and claimed progress
stellar contract invoke \
  --id <DIVIDENDS_CONTRACT_ID> \
  --network testnet \
  -- \
  get_epoch \
  --talos_id 1 \
  --epoch_id 1

# Check if an address has claimed for an epoch
stellar contract invoke \
  --id <DIVIDENDS_CONTRACT_ID> \
  --network testnet \
  -- \
  has_claimed \
  --epoch_id 1 \
  --claimant <CLAIMANT_STELLAR_ADDRESS>

# Recover unclaimed funds after epoch expiration (admin only)
stellar contract invoke \
  --id <DIVIDENDS_CONTRACT_ID> \
  --source admin-key \
  --network testnet \
  -- \
  recover_expired \
  --admin <ADMIN_STELLAR_ADDRESS> \
  --talos_id 1 \
  --epoch_id 1
```

## Project Structure

```
contracts/
├── Cargo.toml                      # Workspace config
├── soroban-config.toml             # Soroban deployment config
├── pause_control/
│   ├── Cargo.toml
│   └── src/
│       └── lib.rs                  # Emergency pause control library
├── talos_registry/
│   ├── Cargo.toml
│   └── src/
│       └── lib.rs                  # TalosRegistry contract
├── talos_name_service/
│   ├── Cargo.toml
│   └── src/
│       └── lib.rs                  # TalosNameService contract
├── talos_governance/
│   ├── Cargo.toml
│   └── src/
│       └── lib.rs                  # TalosGovernance contract
├── talos_dividends/
│   ├── Cargo.toml
│   └── src/
│       └── lib.rs                  # TalosDividends contract
└── ttl_manager/
    ├── Cargo.toml
    └── src/
        └── lib.rs                  # Storage TTL management library
```

## Event Schema

All deployed contracts emit typed Soroban events on every meaningful state change. Off-chain consumers (dashboards, indexers, Stellar Expert) can subscribe using topic filters.

### TalosRegistry

| Event | Topics | Data | Emitted on |
|-------|--------|------|-----------| 
| `tls_crt` | `(symbol_short!("tls_crt"), creator: Address)` | `(talos_id: u32, name: String, category: String)` | `create_talos` success |
| `tls_crt2` | `(symbol_short!("tls_crt2"), creator: Address)` | `(version: u32, talos_id: u32, name: String, category: String)` | `create_talos` success (v2) |
| `pat_upd` | `(symbol_short!("pat_upd"), talos_id: u32)` | `(creator: Address, creator_share: u32, investor_share: u32)` | `update_patron` success |
| `fee_chg` | `(symbol_short!("fee_chg"),)` | `(old_bps: u32, new_bps: u32)` | `set_protocol_fee` or timelock execution |
| `adm_prp` | `(symbol_short!("adm_prp"),)` | `(current: Address, proposed: Address)` | `propose_admin` or timelock execution |
| `adm_acc` | `(symbol_short!("adm_acc"),)` | `(new_admin: Address,)` | `accept_admin` success |
| `adm_cnl` | `(symbol_short!("adm_cnl"),)` | `(cancelled: Address,)` | `cancel_admin_transfer` success |
| `tl_sch`  | `(symbol_short!("tl_sch"), proposal_id: u64)` | `(action: AdminAction, eta: u64, proposer: Address)` | `schedule_action` success |
| `tl_exec` | `(symbol_short!("tl_exec"), proposal_id: u64)` | `(action: AdminAction, executor: Address)` | `execute_action` success |
| `tl_cnl`  | `(symbol_short!("tl_cnl"), proposal_id: u64)` | `(action: AdminAction, canceller: Address)` | `cancel_action` success |
| `tl_cfg`  | `(symbol_short!("tl_cfg"),)` | `(old_min_delay: u64, new_min_delay: u64, grace_period: u64)` | `set_timelock_config` success |
| `dom_paus`| `(symbol_short!("dom_paus"), by: Address)` | `(domain_id: u32, duration: u64)` | `pause_domain` success |
| `dom_resm`| `(symbol_short!("dom_resm"), by: Address)` | `(domain_id: u32,)` | `unpause_domain` success |
| `dom_expd`| `(symbol_short!("dom_expd"),)` | `(domain_id: u32,)` | Auto-expiry after duration elapses |
| `tls_paus` | `(symbol_short!("tls_paus"), talos_id: u32)` | `(controller: Address)` | `deactivate_talos` success |
| `tls_resu` | `(symbol_short!("tls_resu"), talos_id: u32)` | `(controller: Address)` | `activate_talos` success |

**Filtering examples**

```rust
// All Talos created by a specific address — filter on topics[1] == creator
(symbol_short!("tls_crt"), creator_address)

// All patron updates for a specific Talos — filter on topics[1] == talos_id
(symbol_short!("pat_upd"), 42u32)

// Any protocol fee change — filter on topics[0] == "fee_chg"
(symbol_short!("fee_chg"),)

// Any timelock scheduled — filter on topics[0] == "tl_sch"
(symbol_short!("tl_sch"),)

// A specific proposal executed — filter on topics == ("tl_exec", proposal_id)
(symbol_short!("tl_exec"), 3u64)

// All pause/resume events for a specific Talos — filter on topics[1] == talos_id
(symbol_short!("tls_paus"), 42u32)
(symbol_short!("tls_resu"), 42u32)
```

### TalosNameService

| Event | Topics | Data | Emitted on |
|-------|--------|------|-----------| 
| `name_reg` | `(symbol_short!("name_reg"), talos_id: u32)` | `(name: String, owner: Address)` | `register_name` success |
| `name_reg2` | `(symbol_short!("name_reg2"), talos_id: u32)` | `(version: u32, name: String, owner: Address)` | `register_name` success (v2) |
| `reg_upd`  | `(symbol_short!("reg_upd"),)` | `(old_registry: Address, new_registry: Address)` | registry pointer update |
| `tl_sch`   | `(symbol_short!("tl_sch"), proposal_id: u64)` | `(action: AdminAction, eta: u64, proposer: Address)` | `schedule_action` success |
| `tl_exec`  | `(symbol_short!("tl_exec"), proposal_id: u64)` | `(action: AdminAction, executor: Address)` | `execute_action` success |
| `tl_cnl`   | `(symbol_short!("tl_cnl"), proposal_id: u64)` | `(action: AdminAction, canceller: Address)` | `cancel_action` success |
| `tl_cfg`   | `(symbol_short!("tl_cfg"),)` | `(old_min_delay: u64, new_min_delay: u64, grace_period: u64)` | `set_timelock_config` success |
| `dom_paus` | `(symbol_short!("dom_paus"), by: Address)` | `(domain_id: u32, duration: u64)` | `pause_domain` success |
| `dom_resm` | `(symbol_short!("dom_resm"), by: Address)` | `(domain_id: u32,)` | `unpause_domain` success |
| `dom_expd` | `(symbol_short!("dom_expd"),)` | `(domain_id: u32,)` | Auto-expiry after duration elapses |

**Filtering examples**

```rust
// Name registration for a specific Talos — filter on topics[1] == talos_id
(symbol_short!("name_reg"), 42u32)

// Any timelock scheduled on name service
(symbol_short!("tl_sch"),)
```

### TalosGovernance

| Event | Topics | Data | Emitted on |
|-------|--------|------|-----------|
| `prop_crt` | `(symbol_short!("prop_crt"), proposal_id: u32)` | `EventProposalCreated { proposal_id, talos_id, proposer, snapshot_ledger, end_ledger }` | `create_proposal` success |
| `vote` | `(symbol_short!("vote"), proposal_id: u32)` | `EventVoteCast { proposal_id, voter, choice, weight }` | `vote` success |
| `prop_stat` | `(symbol_short!("prop_stat"), proposal_id: u32)` | `EventProposalStatusChanged { proposal_id, status }` | `finalize_proposal`, `execute_proposal`, or quorum state transition |
| `qrm_rchd` | `(symbol_short!("qrm_rchd"), proposal_id: u32)` | `EventQuorumReached { proposal_id, votes_cast, quorum_threshold, approval_bps }` | Emitted once when proposal reaches quorum |
| `div_snap` | `(symbol_short!("div_snap"), epoch: u32)` | `EventDividendSnapshotRecorded { epoch, talos_id, total_usdc, per_token_usdc, snapshot_ledger }` | `record_dividend_snapshot` success |
| `dom_paus` | `(symbol_short!("dom_paus"), by: Address)` | `(domain_id: u32, duration: u64)` | `pause_domain` success |
| `dom_resm` | `(symbol_short!("dom_resm"), by: Address)` | `(domain_id: u32,)` | `unpause_domain` success |
| `dom_expd` | `(symbol_short!("dom_expd"),)` | `(domain_id: u32,)` | Auto-expiry after duration elapses |

**Filtering examples**

```rust
// All proposals created for a specific Talos ID (scan prop_crt data)
(symbol_short!("prop_crt"),)

// All votes cast on proposal 1 — filter on topics[1] == proposal_id
(symbol_short!("vote"), 1u32)

// Quorum reached for proposal 1 — filter on topics == ("qrm_rchd", 1)
(symbol_short!("qrm_rchd"), 1u32)

// Dividend snapshot for epoch 1 — filter on topics == ("div_snap", 1)
(symbol_short!("div_snap"), 1u32)
```

### TalosDividends

| Event | Topics | Data | Emitted on |
|-------|--------|------|-----------|
| `ep_cmt` | `(symbol_short!("ep_cmt"), talos_id: u32)` | `(epoch_id: u64, total: i128, expiry_secs: u64)` | `commit_epoch` success |
| `div_clm` | `(symbol_short!("div_clm"), epoch_id: u64, patron: Address)` | `(talos_id: u32, amount: i128, role: PatronRole)` | `claim_dividend` success |
| `div_dst` | `(symbol_short!("div_dst"), epoch_id: u64)` | `(talos_id: u32, dust: i128)` | Rounding remainder recorded on first claim |
| `ep_rcv` | `(symbol_short!("ep_rcv"), epoch_id: u64)` | `(talos_id: u32, recovered: i128, admin: Address)` | `recover_expired` success |

**Filtering examples**

```rust
// All epochs committed for Talos 1 — filter on topics[1] == talos_id
(symbol_short!("ep_cmt"), 1u32)

// Claims for epoch 1 — filter on topics[1] == epoch_id
(symbol_short!("div_clm"), 1u64)

// Specific patron claim for epoch 1 — filter on topics == ("div_clm", epoch_id, patron)
(symbol_short!("div_clm"), 1u64, patron_address)

// Expired epoch funds recovery for epoch 1
(symbol_short!("ep_rcv"), 1u64)
```

### Design rationale

- The first topic is always the event-type symbol so generic listeners can dispatch on it.
- Filterable entities (creator, talos_id, proposal_id) are placed in subsequent topic slots so Soroban's topic-indexed subscriptions can narrow results without fetching all events.
- Event data carries the full context needed to act without a follow-up RPC call.

## Two-step Admin Transfer

The admin of `TalosRegistry` and `TalosGovernance` can only be changed through a two-step handover. A direct one-call replacement is intentionally impossible to prevent permanent loss of control due to a typo or a compromised key.

### Flow

```
current admin                      new admin
      │                                │
      │── propose_admin(new_admin) ──► │  (PendingAdmin written; adm_prp emitted)
      │                                │
      │                 accept_admin() ◄─── │  (Admin/ProtocolWallet updated; PendingAdmin removed; adm_acc emitted)
      │                                │
```

### Entry-points

| Entry-point | Auth required | Effect |
|-------------|--------------|--------|
| `propose_admin(new_admin)` | Current admin | Writes `new_admin` to `PendingAdmin` storage. Replaces any existing pending nomination silently. Blocked when `min_delay > 0` in Registry (use timelock) or when `PAUSE_GOVERNANCE_CONFIG` is paused in Governance. |
| `accept_admin()` | Pending admin | Moves `PendingAdmin` → active admin (`ProtocolWallet` in Registry, `Admin` in Governance); removes `PendingAdmin`. |
| `cancel_admin_transfer()` | Current admin | Removes `PendingAdmin`; nomination is voided. |
| `pending_admin()` | None (read-only) | Returns `Option<Address>` — `Some` if a transfer is in progress, `None` otherwise. |

### Storage compatibility

`PendingAdmin` is a persistent storage key in the `DataKey` enum. Existing deployed instances that have never called `propose_admin` have no entry for this key — `pending_admin()` returns `None` and no behaviour changes. The key is written only by `propose_admin` and removed by `accept_admin` or `cancel_admin_transfer`. There are no migrations required.

| Key | Type | Lifecycle |
|-----|------|-----------|
| `ProtocolWallet` / `Admin` | `Address` | Set by `initialize`; updated by `accept_admin`. Never removed. |
| `PendingAdmin` | `Address` | Written by `propose_admin`; removed by `accept_admin` or `cancel_admin_transfer`. Absent when no transfer is in progress. |

### CLI example

```bash
# Step 1 — current admin nominates a new admin
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --source current-admin-key \
  --network testnet \
  -- \
  propose_admin \
  --new_admin GNEW...

# Step 2 — new admin accepts (must be signed by the new key)
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --source new-admin-key \
  --network testnet \
  -- \
  accept_admin

# Optional — current admin cancels if the nomination was incorrect
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --source current-admin-key \
  --network testnet \
  -- \
  cancel_admin_transfer
```

## Admin Timelocks

Both `TalosRegistry` and `TalosNameService` implement a proposal-based timelock for high-impact administrative actions. Timelocks are **disabled by default** (`min_delay = 0`) and must be explicitly activated via `set_timelock_config`.

### Design goals

| Goal | How it is met |
|------|--------------|
| Visibility before change | Every admin action passes through a public `schedule_action` call that emits `tl_sch` with the full action payload and ETA |
| Enforced delay | `execute_action` panics if `now < eta` |
| Bounded execution window | `execute_action` panics if `now > eta + grace_period`; expired proposals can never be revived |
| Reversible before execution | `cancel_action` marks a proposal `Cancelled`; cancelled proposals cannot be re-executed |
| Backward-compatible default | `min_delay = 0` means no timelock enforcement; existing callers are unaffected |
| Emergency escape | Set `min_delay = 0` via `set_timelock_config` to disable enforcement; `schedule_action` with `delay = 0` can execute immediately when min_delay is 0 |

### State machine

```
                ┌──────────┐
  schedule ───► │ Scheduled │──── execute (after ETA, within grace) ───► Executed
                │          │
                │          │──── cancel ───► Cancelled
                └──────────┘
```

A proposal in `Executed` or `Cancelled` state is permanently terminal — no re-execution.

### Property-based fuzzing

The contract test suite includes a deterministic property-based state-machine test for the name service. It exercises randomized name-registration sequences against an in-memory model to verify invariants around availability, resolution, and ownership updates. Run it with:

```bash
cargo test -p talos-name-service
```

### Entry-points

#### TalosRegistry

| Entry-point | Auth | Description |
|-------------|------|-------------|
| `schedule_action(action, delay)` | Admin (`ProtocolWallet`) | Queues an `AdminAction` with `eta = now + delay`. `delay` must be ≥ `min_delay` and ≤ 30 days. Returns `proposal_id`. |
| `execute_action(proposal_id)` | None (permissionless) | Executes a `Scheduled` proposal once `now ≥ eta` and `now ≤ eta + grace_period`. |
| `cancel_action(proposal_id)` | Admin (`ProtocolWallet`) | Marks a `Scheduled` proposal as `Cancelled`. |
| `set_timelock_config(min_delay, grace_period)` | Admin (`ProtocolWallet`) | Updates timelock parameters. `min_delay` ≤ 30 days; `grace_period` must be > 0 and ≤ 30 days. |
| `get_timelock_config()` | None | Returns current `TimelockConfig`. |
| `get_timelock_proposal(proposal_id)` | None | Returns `Option<TimelockProposal>` by ID. |

**`AdminAction` variants** (Registry):

| Variant | Effect on execution |
|---------|---------------------|
| `SetProtocolFee(bps: u32)` | Calls internal fee setter, emits `fee_chg` |
| `ProposeAdmin(new_admin: Address)` | Writes `PendingAdmin`, emits `adm_prp` (new admin must still call `accept_admin`) |

#### TalosNameService

| Entry-point | Auth | Description |
|-------------|------|-------------|
| `schedule_action(action, delay)` | Admin | Queues an `AdminAction`. `delay` must be ≥ `min_delay` and ≤ 30 days. Returns `proposal_id`. |
| `execute_action(proposal_id)` | None (permissionless) | Executes after ETA, within grace window. |
| `cancel_action(proposal_id)` | Admin | Cancels a pending proposal. |
| `set_timelock_config(min_delay, grace_period)` | Admin | Updates timelock parameters. `min_delay` ≤ 30 days; `grace_period` must be > 0 and ≤ 30 days. |
| `get_timelock_config()` | None | Returns current `TimelockConfig`. |
| `get_timelock_proposal(proposal_id)` | None | Returns `Option<TimelockProposal>` by ID. |
| `set_admin(new_admin)` | Admin (or open on first call) | Sets/transfers the admin role. Blocked when `min_delay > 0` — use `schedule_action(SetAdmin(...))`. |
| `set_registry_contract(new_registry)` | Admin | Updates the registry pointer. Blocked when `min_delay > 0`. |

**`AdminAction` variants** (Name Service):

| Variant | Effect on execution |
|---------|---------------------|
| `SetRegistryContract(addr: Address)` | Updates the registry pointer, emits `reg_upd` |
| `SetAdmin(addr: Address)` | Directly writes the new admin address |

### Timelock configuration

| Parameter | Default | Maximum | Notes |
|-----------|---------|---------|-------|
| `min_delay` | `0` (disabled) | `2,592,000` (30 days) | Minimum number of seconds between scheduling and execution |
| `grace_period` | `604,800` (7 days) | `2,592,000` (30 days) | Window after ETA during which execution is valid. Must be > 0. |
| `delay` (per proposal) | n/a | `2,592,000` (30 days) | Seconds between scheduling and ETA. Must also be ≥ `min_delay`. |

### Proposal storage

| Key | Type | Lifecycle |
|-----|------|-----------|
| `TimelockConfig` | `TimelockConfig` | Set by `set_timelock_config`. Defaults applied if absent. |
| `TimelockProposal(id)` | `TimelockProposal` | Written by `schedule_action`. Status updated by `execute_action` / `cancel_action`. Never removed. |
| `NextTimelockId` | `u64` | Auto-incremented counter. Starts at 1. |

### Operational runbook

#### Scheduling and executing a fee change (Registry)

```bash
# 1. Schedule the action (requires admin signature)
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --source admin-key \
  --network testnet \
  -- \
  schedule_action \
  --action '{"SetProtocolFee": 500}' \
  --delay 86400   # 24 hours

# Returns: proposal_id (e.g., 1)
# Emits: tl_sch with eta = now + 86400

# 2. Wait for ETA to pass, then execute (anyone can call)
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --network testnet \
  -- \
  execute_action \
  --proposal_id 1

# Emits: tl_exec and fee_chg
```

#### Querying a proposal

```bash
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --network testnet \
  -- \
  get_timelock_proposal \
  --proposal_id 1

# Returns: { id, action, eta, status, scheduled_at, scheduled_by }
```

#### Cancelling a proposal

```bash
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --source admin-key \
  --network testnet \
  -- \
  cancel_action \
  --proposal_id 1

# Emits: tl_cnl; proposal.status = Cancelled
```

#### Scheduling an admin transfer via timelock (Registry)

```bash
# Schedule: ProposeAdmin queues a pending nomination
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --source admin-key \
  --network testnet \
  -- \
  schedule_action \
  --action '{"ProposeAdmin": "GNEW..."}' \
  --delay 86400

# After ETA: execute_action writes PendingAdmin and emits adm_prp
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --network testnet \
  -- \
  execute_action \
  --proposal_id 2

# New admin must still call accept_admin to complete the handover
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --source new-admin-key \
  --network testnet \
  -- \
  accept_admin
```

#### Disabling timelocks (emergency rollback)

```bash
# Set min_delay back to 0; direct admin calls are unblocked immediately.
# Note: this itself is an unrestricted admin call — no timelock applies to
# set_timelock_config itself by design.
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --source admin-key \
  --network testnet \
  -- \
  set_timelock_config \
  --min_delay 0 \
  --grace_period 604800
```

### Known limitations

1. **No duplicate-action detection**: Two identical proposals can be scheduled concurrently. Executing one does not automatically cancel the other — the admin must cancel the redundant proposal explicitly.
2. **`set_admin` is open on first call** (Name Service): The very first call to `TalosNameService::set_admin` after deployment requires no authorization. Whoever calls it first becomes admin. Operators must call `set_admin` as part of the deployment sequence before enabling timelocks.
3. **`set_timelock_config` is not itself timelocked**: The admin can change `min_delay` at any time (including setting it to 0). This is intentional for emergency recovery but means the timelock is not a strict governance primitive — it relies on admin key security.
4. **Timelocks are per-contract, not cross-contract**: A Registry timelock and a Name Service timelock are fully independent. There is no coordinated multi-contract proposal mechanism.
5. **Proposal IDs are sequential per contract**: IDs are 1-indexed u64 counters. They are never reused or removed from storage.

## Scoped Emergency Pause Controls

All three contracts implement scoped emergency pause controls for narrowly containing dangerous write paths without disabling safe reads or permanently centralizing control.

### Design goals

| Goal | How it is met |
|------|--------------|
| Scope per functional area | Each contract defines pause domains (e.g., talos creation, voting, config). Pausing one domain does not affect others. |
| Admin-only activation | Only the protocol wallet (Registry) or admin (Name Service, Governance) can pause or unpause a domain. |
| Auto-expiration | A duration can be set; the pause lapses once the ledger timestamp reaches `expires_at` (inclusive), restoring write access without any admin action. Read paths report the lapse immediately; guarded write paths normalize the stored record and emit `dom_expd`. |
| Event visibility | Every pause, unpause, and expiry emits an event (`dom_paus`, `dom_resm`, `dom_expd`) for off-chain monitoring. |
| Safe reads preserved | Read-only functions (`get_talos`, `resolve_name`, `get_proposal`, etc.) are never blocked. Only mutation paths are guarded. |
| Backward-compatible default | All domains are unpaused by default. No migration or configuration change is required after upgrading. |
| Emergency recovery | If the admin key is compromised, set a short pause duration to contain damage until governance can act. |

### Architecture

The pause control logic lives in a shared library crate (`pause-control`) used by all three contracts. Each contract stores its own pause state under a `PauseStatus(DomainId)` persistent storage key. The library provides:

- `pause_domain(env, domain_id, auth_addr, duration)` — pause a domain (requires admin auth)
- `unpause_domain(env, domain_id, auth_addr)` — manually unpause
- `check_not_paused(env, domain_id)` — guard: auto-expire if elapsed, then panic if still paused
- `is_paused(env, domain_id)` — check current state; an elapsed timed pause reads as unpaused without rewriting storage
- `get_domain_pause_status(env, domain_id)` — return the effective status struct (elapsed timed pauses are reported with `paused: false` and `expires_at: 0`)
- `expire_if_elapsed(env, domain_id)` — force expiry check (called automatically by `check_not_paused`); normalizes the stored record and emits `dom_expd`

### Pause domains

#### TalosRegistry

| Domain | ID | Guarded functions |
|--------|----|-------------------|
| `PAUSE_TALOS_CREATION` | 1 | `create_talos` |
| `PAUSE_TALOS_UPDATE` | 2 | `update_patron`, `update_kernel`, `update_pulse` |
| `PAUSE_TALOS_DEACTIVATION` | 3 | `deactivate_talos` |
| `PAUSE_PROTOCOL_CONFIG` | 4 | `set_protocol_fee`, `propose_admin`, `set_timelock_config`, `schedule_action`, `cancel_action`, `accept_admin`, `cancel_admin_transfer`, `touch_batch`, `extend_ttl_batch` |

#### TalosNameService

| Domain | ID | Guarded functions |
|--------|----|-------------------|
| `PAUSE_NAME_REGISTRATION` | 5 | `register_name` |
| `PAUSE_NAME_CONFIG` | 6 | `set_admin`, `set_registry_contract`, `set_timelock_config`, `schedule_action`, `cancel_action`, `touch_all_ttl` (legacy), `extend_ttl_batch` |

#### TalosGovernance

| Domain | ID | Guarded functions |
|--------|----|-------------------|
| `PAUSE_PROPOSAL_CREATION` | 7 | `create_proposal` |
| `PAUSE_GOVERNANCE_VOTING` | 8 | `vote` |
| `PAUSE_GOVERNANCE_CONFIG` | 9 | `update_config`, `propose_admin`, `cache_token_balance`, `touch_all_ttl`, `extend_ttl_batch` |

### Entry-points

Each contract exposes the same four entry-points:

| Entry-point | Auth | Description |
|-------------|------|-------------|
| `pause_domain(domain_id, duration)` | Admin | Pause a domain. `duration` in seconds (0 = indefinite, manual unpause required). |
| `unpause_domain(domain_id)` | Admin | Unpause a previously paused domain. |
| `is_domain_paused(domain_id)` | None | Returns `true` if the domain is paused. An elapsed timed pause reads as unpaused; storage normalization and the `dom_expd` event still happen on guarded write paths. |
| `get_domain_pause_status(domain_id)` | None | Returns the effective status `{ paused, paused_by, paused_at, expires_at }` (elapsed timed pauses report `paused: false`, `expires_at: 0`) or `None` if never paused. |

### Events

| Event | Topics | Data | Emitted on |
|-------|--------|------|-----------|
| `dom_paus` | `(symbol_short!("dom_paus"), by: Address)` | `(domain_id: u32, duration: u64)` | `pause_domain` success |
| `dom_resm` | `(symbol_short!("dom_resm"), by: Address)` | `(domain_id: u32,)` | `unpause_domain` success |
| `dom_expd` | `(symbol_short!("dom_expd"),)` | `(domain_id: u32,)` | Auto-expiry after duration elapses |

**Filtering examples**

```rust
// All pause events — filter on topics[0] == "dom_paus"
(symbol_short!("dom_paus"),)

// Pause events by a specific admin — filter on topics[1] == admin
(symbol_short!("dom_paus"), admin_address)

// Expiry events — filter on topics[0] == "dom_expd"
(symbol_short!("dom_expd"),)
```

### CLI examples

```bash
# Pause talos creation for 1 hour (3600 seconds)
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --source admin-key \
  --network testnet \
  -- \
  pause_domain \
  --domain_id 1 \
  --duration 3600

# Check if domain is paused
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --network testnet \
  -- \
  is_domain_paused \
  --domain_id 1

# Unpause manually before expiry
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --source admin-key \
  --network testnet \
  -- \
  unpause_domain \
  --domain_id 1

# Query pause status
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --network testnet \
  -- \
  get_domain_pause_status \
  --domain_id 1
```

### Known limitations

1. **Per-contract isolation**: Pausing a domain on one contract does not affect the others. Coordinated multi-contract pausing requires separate calls.
2. **Admin key dependency**: Pause/unpause relies on the same admin key as other admin functions. If the admin key is compromised, the pause can be reversed.
3. **Duration-based expiry is approximate**: Expiry is evaluated lazily on the next guarded write call (via `check_not_paused`). A paused state may persist slightly beyond the duration if no write occurs.
4. **Indefinite pauses require manual unpause**: Setting `duration = 0` creates a pause that never auto-expires. The admin must explicitly call `unpause_domain` to restore writes.
5. **No partial domain scoping**: A domain covers all its associated functions. Finer-grained control (e.g., pausing only `update_patron` but not `update_kernel`) is not supported within a single domain.

### Rollback

Rolling back the pause control feature is straightforward — no storage migration is required:

1. **Before upgrade**: Ensure all domains are unpaused (`is_domain_paused` returns `false` for all domains).
2. **Deploy previous WASM**: Replace the contract WASM with the version that predates pause controls. Any stored `PauseStatus` entries become inert orphan data (they will never be read).
3. **Verify**: Confirm guarded functions execute normally.

## Interface Versioning

Both `TalosRegistry` and `TalosNameService` expose a `version()` entry-point that returns the contract's interface version as `(major: u32, minor: u32, patch: u32)`.

Current version: **`(1, 2, 0)`**  
_(minor bumped from `1.1.0` when the scoped emergency pause entry-points were added in this release)_

```bash
# Query TalosRegistry version
stellar contract invoke \
  --id "$REGISTRY_CONTRACT" \
  --network testnet \
  -- \
  version
# → [1, 1, 0]

# Query TalosNameService version
stellar contract invoke \
  --id "$NAME_SERVICE_CONTRACT" \
  --network testnet \
  -- \
  version
# → [1, 1, 0]
```

### Design guarantees

| Property | Behaviour |
|----------|-----------|
| **Compile-time constant** | The value is baked into the WASM binary as `pub const CONTRACT_VERSION: (u32, u32, u32)`. It is never read from nor written to ledger storage. |
| **Immutable after deployment** | No admin call, `set_*` method, storage write, or cross-contract invocation can change the version of an already-deployed instance. |
| **Spoofing impossible** | Because the value is a hardcoded constant (not a storage key), a compromised admin key cannot forge a version number. |
| **Free to call** | `version()` consumes no meaningful ledger resources and does not require authorization. |

### Semantic versioning bump rules

| Version field | When to bump |
|---------------|--------------|
| `major` | Incompatible ABI change: an entry-point is removed, renamed, or its argument types change in a breaking way. Clients **must** re-validate before upgrading. |
| `minor` | Backwards-compatible addition: a new entry-point is added or a new optional return field is appended. Existing clients continue to work without changes. |
| `patch` | Bug-fix only, no observable ABI change. Safe to upgrade transparently. |

### SDK / client compatibility check (JavaScript example)

```typescript
import { Contract, SorobanRpc } from "@stellar/stellar-sdk";

const REQUIRED = { major: 1, minor: 1 };

async function assertCompatible(contractId: string, server: SorobanRpc.Server) {
  const contract = new Contract(contractId);
  const result = await server.simulateTransaction(
    // build a version() invocation …
  );
  const [major, minor] = parseVersionResult(result);
  if (major !== REQUIRED.major) {
    throw new Error(
      `Breaking contract change: expected major=${REQUIRED.major}, got ${major}`
    );
  }
  if (minor < REQUIRED.minor) {
    throw new Error(
      `Contract too old: need minor>=${REQUIRED.minor}, got ${minor}`
    );
  }
}
```

> **Rule of thumb**: pin to `major` and enforce a minimum `minor`. Treat any `major` change as requiring an explicit SDK upgrade and re-audit.

## Testing

From the `contracts/` workspace:

```bash
cd contracts
rustup target add wasm32v1-none

# Run all contract unit tests on the host test runtime
cargo test

# Build optimized WASM artifacts for deployment
cargo build --target wasm32v1-none --release

# Run with output when debugging
cargo test -- --nocapture

# Run a specific test module
cargo test -p talos_registry
cargo test -p talos_name_service
```

The test suites live in each contract's `#[cfg(test)] mod tests` block and cover:

- Happy paths for all entry-points
- Authorization checks (impostor attempts, missing auth)
- Patron/share validation
- Timelock scheduling, early execution, expiry, cancellation
- Direct-call guard when `min_delay > 0`
- Two-step admin transfer (propose → accept → cancel paths)
- Event emission for every state transition
- Interface version consistency
- Pause domain activation, write blocking, unpause, and auto-expiration
- Unauthorized pause rejection and event emission verification

## License

MIT

See [ERRORS.md](./ERRORS.md) for typed error codes, common panic diagnostics, and caller recovery guidance.
