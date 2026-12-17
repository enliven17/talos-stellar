use soroban_sdk::{contracterror, contracttype, Address, String, Symbol, Vec};

// Re-export admin types for convenience
pub use super::admin::{AdminAction, ProposalStatus, TimelockConfig, TimelockProposal};

// ── Event Schema Version ────────────────────────────────────────────

/// Major event-schema version supported by this contract.
pub(crate) const SUPPORTED_MAJOR: u32 = 1;

/// Typed event-schema version returned to off-chain indexers.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EventSchemaVersion {
    pub major: u32,
    pub minor: u32,
}

/// Canonical event-schema version for this contract.
pub const EVENT_SCHEMA_VERSION: EventSchemaVersion = EventSchemaVersion {
    major: SUPPORTED_MAJOR,
    minor: 0,
};

// ── Pause Types ─────────────────────────────────────────────────────

/// A narrowly-scoped write path that can be independently paused.
///
/// Reads (`resolve_name`, `name_of`, `is_name_available`, `has_name`) are
/// never gated by any pause domain. Admin entry-points (`set_registry_contract`,
/// timelock management) are intentionally not pausable — they already carry
/// their own admin-auth (and optional timelock) protection.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PauseDomain {
    NameRegistration,
}

/// Persisted record of an active pause on a single [`PauseDomain`].
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PauseState {
    pub paused_by: Address,
    pub paused_at: u64,
    /// Unix timestamp after which the pause automatically lifts.
    /// `0` means indefinite — only settable by the admin, never by a guardian.
    pub expires_at: u64,
}

/// Computed, read-friendly view of a domain's pause status.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PauseInfo {
    pub active: bool,
    pub paused_by: Option<Address>,
    pub paused_at: Option<u64>,
    /// `None` when not paused, or when paused indefinitely by the admin.
    pub expires_at: Option<u64>,
}

/// Maximum number of results returned by a single [`TalosNameService::names_page`] call.
pub const MAX_REVERSE_PAGE_SIZE: u32 = 50;

/// Maximum number of storage keys scanned per [`TalosNameService::names_page`] call.
///
/// Bounds ledger-read cost regardless of how sparse the ID space is.
/// A sparse registry (many IDs with no name) can exhaust the window before
/// filling the page; callers should detect `next_start == 0` and stop.
// Lowered from 500: soroban-sdk 29 enforces a 400-entry per-invocation
// footprint limit, and a full-window scan of missing keys exceeded it.
pub const MAX_REVERSE_SCAN_WINDOW: u32 = 300;

/// Maximum number of Talos IDs visited in a single legacy [`TalosNameService::touch_all_ttl`] invocation.
///
/// Bounded to [`ttl_manager::DEFAULT_MAX_BATCH_KEYS`] (200) to ensure administrative TTL maintenance
/// calls do not exceed the Soroban per-transaction resource budget (CPU instructions and memory limits).
/// Callers managing larger ID spaces should transition to [`TalosNameService::extend_ttl_batch`] to resume
/// maintenance across bounded pages.
pub const MAX_TOUCH_ALL_KEYS: u32 = ttl_manager::DEFAULT_MAX_BATCH_KEYS;

/// A page of reverse-lookup results from [`TalosNameService::names_page`].
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NamesPage {
    /// Up to `limit` `(talos_id, name)` pairs in ascending `talos_id` order.
    pub items: Vec<(u32, String)>,
    /// Cursor for the next page.  Pass as `start_id` on the next call.
    /// `0` means there are no more results within the scan window.
    pub next_start: u32,
}

/// A pending transfer of a registered name to another Talos identity.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NameTransfer {
    pub name: String,
    pub source_owner: Address,
    pub recipient: Address,
    pub recipient_talos_id: u32,
    pub expires_at: u64,
}

/// Name transfer proposals remain valid for seven days.
pub const NAME_TRANSFER_WINDOW_SECS: u64 = 7 * 24 * 60 * 60;

/// A single entry in the bounded name-transfer history log.
///
/// Records every proposal/acceptance/cancellation/expiry of an ownership or
/// registry transfer (a `SetAdmin` or `SetRegistryContract` timelock action).
/// `action_kind` and `reference` are stable `Symbol`s (`set_admin` /
/// `set_registry` and `proposed` / `accepted` / `cancelled` / `expired`).
/// `subject` is the target address of the transfer (the new admin or the new
/// registry contract). Historical agent identifiers (`talos_id`) are never
/// mutated by these transfers, so name ownership stays stable across them.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TransferRecord {
    pub proposal_id: u64,
    pub action_kind: Symbol,
    pub reference: Symbol,
    pub actor: Address,
    pub subject: Address,
    pub recorded_at: u64,
}

/// A read-only view of a name reservation's owner and ledger expiry.
///
/// `status` is `active` while the underlying persistent record is within its
/// TTL window, `expired` once the ledger has advanced past the computed
/// expiry, and the whole record is `None` (i.e. the query returns `None`)
/// when the name was never registered — so callers can distinguish expired,
/// active and nonexistent reservations. `owner` mirrors the Talos creator
/// (`creator_of` on the configured registry); it is `None` only if the
/// registry reports no creator for the bound `talos_id`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NameReservation {
    pub name: String,
    pub talos_id: u32,
    pub owner: Option<Address>,
    pub status: Symbol,
    pub expiry_ledger: u32,
}

/// Ledger span a name reservation stays active after it was last touched.
/// Mirrors `ttl_manager::RENEWAL_THRESHOLD` (the ledger age at which a name
/// record is due for renewal): past this span the reservation is lapsed
/// (`status == "expired"`) even though the underlying persistent entry may
/// still be live up to Soroban's max TTL. Deriving `expiry_ledger =
/// last_touched + this` from existing state keeps the query read-only — it
/// never mutates storage.
pub const NAME_RESERVATION_LEDGERS: u32 = 2_000_000;

/// Maximum number of name-transfer history records retained on-chain.
/// Older records are dropped (FIFO) so the history stays bounded; the
/// `sch_mig`-style bounded event stream still emits one event per transfer.
pub const MAX_TRANSFER_HISTORY: u32 = 32;

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    NameRecord(String), // name → talos_id
    TalosName(u32),     // talos_id → name
    RegistryContract,
    Admin,
    TimelockConfig,
    TimelockProposal(u64),
    NextTimelockId,
    LastTouched(u32),
    NameFeeAmount,
    Guardians,
    PauseState(PauseDomain),
    PendingNameTransfer(u32),
    /// Bounded name-transfer history log: `TransferHistoryLen` is the number
    /// of records currently retained (capped at `MAX_TRANSFER_HISTORY`);
    /// `TransferHistory(i)` is the i-th retained record, oldest first.
    TransferHistoryLen,
    TransferHistory(u32),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum ContractError {
    AlreadyInitialized = 1,
    UnauthorizedCaller = 2,
    TimelockEnabled = 3,
    DomainPaused = 4,
    NotAdminOrGuardian = 5,
    DomainLockedByAdmin = 6,
    InvalidPauseDuration = 7,
    GuardianLimitReached = 8,
}
