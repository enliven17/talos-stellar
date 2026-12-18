use soroban_sdk::{symbol_short, Address, Env, Symbol};

use crate::events::{emit_timelock_cancelled, emit_timelock_config_changed, emit_timelock_executed, emit_timelock_scheduled};
use crate::pause::PAUSE_NAME_CONFIG;
use crate::types::{DataKey, TransferRecord, MAX_TRANSFER_HISTORY};
use crate::admin::{
    AdminAction, ProposalStatus, TimelockConfig, TimelockProposal, DEFAULT_GRACE_PERIOD, MAX_DELAY,
    MAX_GRACE_PERIOD, MAX_MIN_DELAY,
};
use pause_control;

/// Set or transfer admin role for TalosNameService.
pub fn set_admin(e: &Env, new_admin: Address) {
    pause_control::check_not_paused(e, PAUSE_NAME_CONFIG);

    if let Some(admin) = e.storage().persistent().get::<_, Address>(&DataKey::Admin) {
        admin.require_auth();
    }
    e.storage().persistent().set(&DataKey::Admin, &new_admin);
}

/// Update the registered TalosRegistry contract address.
///
/// Requires admin authorization. If timelock is enabled (`min_delay > 0`),
/// this action must be scheduled and executed via `execute_action`.
///
/// **Deprecation:** When timelock is enabled, this direct path is
/// rejected with a privacy-safe `dep_path` event before panicking.
/// Callers should `schedule_action(SetRegistryContract(..), delay)`
/// and `execute_action` after the ETA.
pub fn set_registry_contract(e: &Env, new_registry_id: Address) {
    pause_control::check_not_paused(e, PAUSE_NAME_CONFIG);

    let admin: Address = e
        .storage()
        .persistent()
        .get(&DataKey::Admin)
        .expect("Admin not configured");
    admin.require_auth();

    let config = get_timelock_config_owned(e.clone());
    if config.min_delay > 0 {
        crate::events::emit_deprecated_call(
            e,
            "set_registry_contract (direct, pre-timelock)",
            "schedule_action(SetRegistryContract, ..) + execute_action",
        );
        soroban_sdk::panic_with_error!(e, crate::types::ContractError::TimelockEnabled);
    }

    let old: Address = e
        .storage()
        .persistent()
        .get(&DataKey::RegistryContract)
        .expect("Registry contract not initialized");

    e.storage()
        .persistent()
        .set(&DataKey::RegistryContract, &new_registry_id);

    crate::events::emit_registry_updated(e, old, new_registry_id);
}

// ── Timelock Administration ─────────────────────────────────────

/// Configure timelock parameter settings (`min_delay` and `grace_period`).
pub fn set_timelock_config(e: &Env, min_delay: u64, grace_period: u64) {
    pause_control::check_not_paused(e, PAUSE_NAME_CONFIG);

    let admin: Address = e
        .storage()
        .persistent()
        .get(&DataKey::Admin)
        .expect("Admin not configured");
    admin.require_auth();

    if grace_period == 0 {
        panic!("Grace period must be positive");
    }
    if grace_period > MAX_GRACE_PERIOD {
        panic!("Grace period exceeds maximum limit");
    }
    if min_delay > MAX_MIN_DELAY {
        panic!("Min delay exceeds maximum limit");
    }

    let old_config = get_timelock_config_owned(e.clone());

    let new_config = TimelockConfig {
        min_delay,
        grace_period,
    };

    e.storage()
        .persistent()
        .set(&DataKey::TimelockConfig, &new_config);

    emit_timelock_config_changed(e, old_config.min_delay, min_delay, grace_period);
}

/// Retrieve active timelock configuration.
pub fn get_timelock_config(e: &Env) -> TimelockConfig {
    e.storage()
        .persistent()
        .get(&DataKey::TimelockConfig)
        .unwrap_or(TimelockConfig {
            min_delay: 0,
            grace_period: DEFAULT_GRACE_PERIOD,
        })
}

/// Retrieve active timelock configuration (owned Env version).
pub fn get_timelock_config_owned(e: Env) -> TimelockConfig {
    e.storage()
        .persistent()
        .get(&DataKey::TimelockConfig)
        .unwrap_or(TimelockConfig {
            min_delay: 0,
            grace_period: DEFAULT_GRACE_PERIOD,
        })
}

/// Schedule an administrative action for future execution.
pub fn schedule_action(e: &Env, action: AdminAction, delay: u64) -> u64 {
    pause_control::check_not_paused(e, PAUSE_NAME_CONFIG);

    let admin: Address = e
        .storage()
        .persistent()
        .get(&DataKey::Admin)
        .expect("Admin not configured");
    admin.require_auth();

    let config = get_timelock_config_owned(e.clone());
    if delay < config.min_delay {
        panic!("Delay less than minimum required delay");
    }
    if delay > MAX_DELAY {
        panic!("Delay exceeds maximum limit");
    }

    let id: u64 = e
        .storage()
        .persistent()
        .get(&DataKey::NextTimelockId)
        .unwrap_or(1);

    let now = e.ledger().timestamp();
    let eta = now.saturating_add(delay);

    let proposal = TimelockProposal {
        id,
        action: action.clone(),
        eta,
        status: ProposalStatus::Scheduled,
        scheduled_at: now,
        scheduled_by: admin.clone(),
    };

    e.storage()
        .persistent()
        .set(&DataKey::TimelockProposal(id), &proposal);
    e.storage()
        .persistent()
        .set(&DataKey::NextTimelockId, &(id + 1));

    emit_timelock_scheduled(e, id, &action, eta, admin.clone());
    // Bounded name-transfer history: emit + log the proposal reference.
    record_transfer(
        e,
        id,
        &action,
        Symbol::new(e, "proposed"),
        symbol_short!("nm_prp"),
        admin,
    );
    id
}

/// Execute a scheduled action after its timelock ETA has matured.
pub fn execute_action(e: &Env, proposal_id: u64) {
    let mut proposal: TimelockProposal = e
        .storage()
        .persistent()
        .get(&DataKey::TimelockProposal(proposal_id))
        .expect("Timelock proposal not found");

    if proposal.status != ProposalStatus::Scheduled {
        panic!("Proposal not active");
    }

    let now = e.ledger().timestamp();
    if now < proposal.eta {
        panic!("Timelock delay not met");
    }

    let config = get_timelock_config_owned(e.clone());
    if now > proposal.eta.saturating_add(config.grace_period) {
        panic!("Proposal expired");
    }

    match &proposal.action {
        AdminAction::SetRegistryContract(new_registry_id) => {
            let old: Address = e
                .storage()
                .persistent()
                .get(&DataKey::RegistryContract)
                .expect("Registry contract not initialized");

            e.storage()
                .persistent()
                .set(&DataKey::RegistryContract, &new_registry_id);

            crate::events::emit_registry_updated(e, old, new_registry_id.clone());
        }
        AdminAction::SetAdmin(new_admin) => {
            e.storage().persistent().set(&DataKey::Admin, new_admin);
        }
    }

    proposal.status = ProposalStatus::Executed;
    e.storage()
        .persistent()
        .set(&DataKey::TimelockProposal(proposal_id), &proposal);

    let executor = proposal.scheduled_by.clone();
    emit_timelock_executed(e, proposal_id, &proposal.action, executor.clone());
    // Bounded name-transfer history: emit + log the acceptance reference.
    record_transfer(
        e,
        proposal_id,
        &proposal.action,
        Symbol::new(e, "accepted"),
        symbol_short!("nm_acc"),
        executor,
    );
}

/// Cancel a scheduled action.
pub fn cancel_action(e: &Env, proposal_id: u64) {
    pause_control::check_not_paused(e, PAUSE_NAME_CONFIG);

    let admin: Address = e
        .storage()
        .persistent()
        .get(&DataKey::Admin)
        .expect("Admin not configured");
    admin.require_auth();

    let mut proposal: TimelockProposal = e
        .storage()
        .persistent()
        .get(&DataKey::TimelockProposal(proposal_id))
        .expect("Timelock proposal not found");

    if proposal.status != ProposalStatus::Scheduled {
        panic!("Proposal not active");
    }

    proposal.status = ProposalStatus::Cancelled;
    e.storage()
        .persistent()
        .set(&DataKey::TimelockProposal(proposal_id), &proposal);

    emit_timelock_cancelled(e, proposal_id, &proposal.action, admin.clone());
    // Bounded name-transfer history: emit + log the cancellation reference.
    record_transfer(
        e,
        proposal_id,
        &proposal.action,
        Symbol::new(e, "cancelled"),
        symbol_short!("nm_cnl"),
        admin,
    );
}

/// Retrieve a timelock proposal by ID.
pub fn get_timelock_proposal(e: &Env, proposal_id: u64) -> Option<TimelockProposal> {
    e.storage()
        .persistent()
        .get(&DataKey::TimelockProposal(proposal_id))
}

/// Expire a scheduled transfer that has matured past its grace window.
///
/// Emits and logs the expiry reference (`nm_exp`). A proposal that is not
/// `Scheduled`, or whose `eta + grace_period` has not yet elapsed, is
/// rejected. Marking the proposal `Expired` keeps it from being executed
/// or cancelled afterwards.
///
/// # Authorization
/// Requires the admin to sign.
pub fn expire_transfer(e: &Env, proposal_id: u64) {
    pause_control::check_not_paused(e, PAUSE_NAME_CONFIG);

    let admin: Address = e
        .storage()
        .persistent()
        .get(&DataKey::Admin)
        .expect("Admin not configured");
    admin.require_auth();

    let mut proposal: TimelockProposal = e
        .storage()
        .persistent()
        .get(&DataKey::TimelockProposal(proposal_id))
        .expect("Timelock proposal not found");

    if proposal.status != ProposalStatus::Scheduled {
        panic!("Proposal not active");
    }

    let now = e.ledger().timestamp();
    let config = get_timelock_config_owned(e.clone());
    if now <= proposal.eta.saturating_add(config.grace_period) {
        panic!("Proposal has not expired yet");
    }

    proposal.status = ProposalStatus::Expired;
    e.storage()
        .persistent()
        .set(&DataKey::TimelockProposal(proposal_id), &proposal);

    record_transfer(
        e,
        proposal_id,
        &proposal.action,
        Symbol::new(e, "expired"),
        symbol_short!("nm_exp"),
        admin,
    );
}

/// Number of name-transfer history records currently retained. Bounded
/// by `MAX_TRANSFER_HISTORY`; never grows unbounded.
pub fn transfer_history_len(e: &Env) -> u32 {
    e.storage()
        .persistent()
        .get(&DataKey::TransferHistoryLen)
        .unwrap_or(0)
}

/// Fetch a single retained name-transfer history record, oldest first.
/// Returns `None` when `index >= transfer_history_len()`.
pub fn transfer_record_at(e: &Env, index: u32) -> Option<TransferRecord> {
    e.storage()
        .persistent()
        .get(&DataKey::TransferHistory(index))
}

// ── Bounded name-transfer history events ────────────────────────────
//
// Every ownership/registry transfer (a `SetAdmin` or `SetRegistryContract`
// timelock action) emits a bounded event and appends a `TransferRecord` to
// the on-chain bounded log so an indexer can reconstruct transfer history:
//
//   nm_prp : (symbol, proposal_id: u64) → (action_kind: Symbol, subject: Address, actor: Address, recorded_at: u64)
//   nm_acc : (symbol, proposal_id: u64) → (action_kind: Symbol, subject: Address, actor: Address, recorded_at: u64)
//   nm_cnl : (symbol, proposal_id: u64) → (action_kind: Symbol, subject: Address, actor: Address, recorded_at: u64)
//   nm_exp : (symbol, proposal_id: u64) → (action_kind: Symbol, subject: Address, actor: Address, recorded_at: u64)
//
// The log is bounded by `MAX_TRANSFER_HISTORY` (FIFO eviction). Historical
// agent identifiers (`talos_id`) are never mutated by these transfers, so
// name ownership stays stable across ownership changes.

/// Map a transfer `AdminAction` to its stable kind symbol and subject address.
fn transfer_subject(env: &Env, action: &AdminAction) -> (Symbol, Address) {
    match action {
        AdminAction::SetAdmin(new_admin) => (Symbol::new(env, "set_admin"), new_admin.clone()),
        AdminAction::SetRegistryContract(new_registry) => {
            (Symbol::new(env, "set_registry"), new_registry.clone())
        }
    }
}

/// Append a `TransferRecord` to the bounded log, evicting the oldest entry
/// (FIFO) once `MAX_TRANSFER_HISTORY` is reached.
fn append_transfer(env: &Env, record: TransferRecord) {
    let len: u32 = env
        .storage()
        .persistent()
        .get(&DataKey::TransferHistoryLen)
        .unwrap_or(0);

    if len < MAX_TRANSFER_HISTORY {
        env.storage()
            .persistent()
            .set(&DataKey::TransferHistory(len), &record);
        env.storage()
            .persistent()
            .set(&DataKey::TransferHistoryLen, &(len + 1));
    } else {
        // Drop the oldest retained record and shift the rest down by one,
        // leaving room for the newest at the tail. Bounded by
        // `MAX_TRANSFER_HISTORY` so this is O(cap) storage writes, only on
        // overflow — transfers are admin-frequency, not per-transaction.
        for i in 1..MAX_TRANSFER_HISTORY {
            let rec: TransferRecord = env
                .storage()
                .persistent()
                .get(&DataKey::TransferHistory(i))
                .expect("retained transfer entry must exist when log is full");
            env.storage()
                .persistent()
                .set(&DataKey::TransferHistory(i - 1), &rec);
        }
        env.storage()
            .persistent()
            .set(&DataKey::TransferHistory(MAX_TRANSFER_HISTORY - 1), &record);
    }
}

/// Record a transfer reference: append to the bounded log and emit the
/// matching bounded event (`nm_prp` / `nm_acc` / `nm_cnl` / `nm_exp`).
fn record_transfer(
    env: &Env,
    proposal_id: u64,
    action: &AdminAction,
    reference: Symbol,
    topic: Symbol,
    actor: Address,
) {
    let (action_kind, subject) = transfer_subject(env, action);
    let recorded_at = env.ledger().timestamp();

    let record = TransferRecord {
        proposal_id,
        action_kind: action_kind.clone(),
        reference: reference.clone(),
        actor: actor.clone(),
        subject: subject.clone(),
        recorded_at,
    };
    append_transfer(env, record);

    env.events()
        .publish((topic, proposal_id), (action_kind, subject, actor, recorded_at));
}
