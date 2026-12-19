//! StorageMigration — Soroban smart contract for schema migration lifecycle management.
//!
//! Tracks versioned schema migrations applied to Talos Protocol storage, emitting
//! typed events that off-chain indexers consume to keep their models in sync.
//!
//! # Events
//!
//! | Symbol    | Topics                          | Data                                              |
//! |-----------|----------------------------------|---------------------------------------------------|
//! | `sch_mig` | `(symbol, schema_version: u32)` | `(migrated_by: Address, ledger_ts: u64, notes: String)` |
//! | `sch_rbk` | `(symbol, schema_version: u32)` | `(rolled_back_by: Address, ledger_ts: u64, reason: String)` |

#![no_std]

#[cfg(all(test, not(target_arch = "wasm32")))]
extern crate std;

use soroban_sdk::{contract, contractimpl, contracttype, symbol_short, Address, Env, String};

// ── Data Types ──────────────────────────────────────────────────────

/// Persistent storage keys.
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    CurrentVersion,
}

/// A single migration record stored on-chain.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationRecord {
    pub schema_version: u32,
    pub migrated_by: Address,
    pub applied_at: u64,
    pub notes: String,
}

/// A single rollback record stored on-chain.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RollbackRecord {
    pub schema_version: u32,
    pub rolled_back_by: Address,
    pub applied_at: u64,
    pub reason: String,
}

// ── Event Helpers ───────────────────────────────────────────────────

/// Emit `sch_mig` when a schema migration is applied.
///
/// Topics: `(sch_mig, schema_version)`
/// Data:   `(migrated_by, ledger_ts, notes)`
pub fn emit_schema_migration(
    env: &Env,
    schema_version: u32,
    migrated_by: &Address,
    notes: String,
) {
    let topics = (symbol_short!("sch_mig"), schema_version);
    let ts = env.ledger().timestamp();
    env.events().publish(topics, (migrated_by.clone(), ts, notes));
}

/// Emit `sch_rbk` when a schema migration is rolled back.
///
/// Topics: `(sch_rbk, schema_version)`
/// Data:   `(rolled_back_by, ledger_ts, reason)`
pub fn emit_schema_rollback(
    env: &Env,
    schema_version: u32,
    rolled_back_by: &Address,
    reason: String,
) {
    let topics = (symbol_short!("sch_rbk"), schema_version);
    let ts = env.ledger().timestamp();
    env.events()
        .publish(topics, (rolled_back_by.clone(), ts, reason));
}

// ── Contract ────────────────────────────────────────────────────────

#[contract]
pub struct StorageMigration;

#[contractimpl]
impl StorageMigration {
    /// Initialise the contract with an admin and set the starting schema version to 0.
    pub fn initialize(env: Env, admin: Address) {
        admin.require_auth();
        if env.storage().persistent().has(&DataKey::Admin) {
            panic!("Already initialized");
        }
        env.storage().persistent().set(&DataKey::Admin, &admin);
        env.storage()
            .persistent()
            .set(&DataKey::CurrentVersion, &0u32);
    }

    /// Apply a schema migration, incrementing the version by 1.
    ///
    /// Only the admin may call this.  `notes` is stored and emitted in the
    /// `sch_mig` event for indexers.
    pub fn migrate(env: Env, admin: Address, notes: String) -> u32 {
        Self::require_admin(&env, &admin);

        if notes.len() == 0 {
            panic!("Notes cannot be empty");
        }

        let current: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::CurrentVersion)
            .unwrap_or(0);
        let next = current + 1;

        env.storage()
            .persistent()
            .set(&DataKey::CurrentVersion, &next);

        emit_schema_migration(&env, next, &admin, notes);
        next
    }

    /// Roll back the most recent schema migration, decrementing the version by 1.
    ///
    /// Panics if the current version is already 0 (nothing to roll back).
    pub fn rollback(env: Env, admin: Address, reason: String) -> u32 {
        Self::require_admin(&env, &admin);

        if reason.len() == 0 {
            panic!("Reason cannot be empty");
        }

        let current: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::CurrentVersion)
            .unwrap_or(0);

        if current == 0 {
            panic!("Nothing to roll back");
        }

        let prev = current - 1;
        env.storage()
            .persistent()
            .set(&DataKey::CurrentVersion, &prev);

        emit_schema_rollback(&env, current, &admin, reason);
        prev
    }

    /// Return the current schema version.
    pub fn get_version(env: Env) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::CurrentVersion)
            .unwrap_or(0)
    }

    /// Return the current admin address.
    pub fn get_admin(env: Env) -> Option<Address> {
        env.storage().persistent().get(&DataKey::Admin)
    }

    // ── Internals ───────────────────────────────────────────────────

    fn require_admin(env: &Env, caller: &Address) {
        caller.require_auth();
        let stored: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Admin)
            .expect("Contract not initialized");
        if stored != *caller {
            panic!("Unauthorized");
        }
    }
}

// ── Tests ───────────────────────────────────────────────────────────

#[cfg(test)]
#[cfg(not(target_arch = "wasm32"))]
mod tests {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Events, Ledger, MockAuth, MockAuthInvoke},
        IntoVal, Symbol, TryFromVal,
    };

    // ── helpers ─────────────────────────────────────────────────────

    fn setup() -> (Env, Address, Address, StorageMigrationClient<'static>) {
        let env = Env::default();
        env.ledger().with_mut(|li| {
            li.sequence_number = 50;
            li.timestamp = 1_000;
        });

        let contract_id = env.register_contract(None, StorageMigration);
        let client = StorageMigrationClient::new(&env, &contract_id);
        let admin = Address::generate(&env);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "initialize",
                    args: (admin.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .initialize(&admin);

        (env, contract_id, admin, client)
    }

    fn notes(env: &Env, s: &str) -> String {
        String::from_str(env, s)
    }

    fn migrate_with_auth(
        env: &Env,
        contract_id: &Address,
        client: &StorageMigrationClient<'static>,
        admin: &Address,
        note: &str,
    ) -> u32 {
        client
            .mock_auths(&[MockAuth {
                address: admin,
                invoke: &MockAuthInvoke {
                    contract: contract_id,
                    fn_name: "migrate",
                    args: (admin.clone(), notes(env, note)).into_val(env),
                    sub_invokes: &[],
                },
            }])
            .migrate(admin, &notes(env, note))
    }

    fn rollback_with_auth(
        env: &Env,
        contract_id: &Address,
        client: &StorageMigrationClient<'static>,
        admin: &Address,
        reason: &str,
    ) -> u32 {
        client
            .mock_auths(&[MockAuth {
                address: admin,
                invoke: &MockAuthInvoke {
                    contract: contract_id,
                    fn_name: "rollback",
                    args: (admin.clone(), notes(env, reason)).into_val(env),
                    sub_invokes: &[],
                },
            }])
            .rollback(admin, &notes(env, reason))
    }

    // ── initialisation ───────────────────────────────────────────────

    #[test]
    fn initialise_sets_version_zero_and_admin() {
        let (env, _cid, admin, client) = setup();
        assert_eq!(client.get_version(), 0);
        assert_eq!(client.get_admin(), Some(admin.clone()));
        // No events should have been emitted during initialisation.
        assert_eq!(env.events().all().len(), 0);
    }

    #[test]
    #[should_panic(expected = "Already initialized")]
    fn double_initialise_is_rejected() {
        let (env, contract_id, admin, client) = setup();
        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "initialize",
                    args: (admin.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .initialize(&admin);
    }

    // ── migration ────────────────────────────────────────────────────

    #[test]
    fn migrate_increments_version_and_emits_sch_mig() {
        let (env, contract_id, admin, client) = setup();

        let v = migrate_with_auth(&env, &contract_id, &client, &admin, "add patron table");
        assert_eq!(v, 1);
        assert_eq!(client.get_version(), 1);

        let events = env.events().all();
        assert_eq!(events.len(), 1);

        let (_, topics, data) = events.get(0).unwrap();

        // Topics: (sch_mig, schema_version=1)
        let t0: Symbol = TryFromVal::try_from_val(&env, &topics.get(0).unwrap()).unwrap();
        let t1: u32 = TryFromVal::try_from_val(&env, &topics.get(1).unwrap()).unwrap();
        assert_eq!(t0, symbol_short!("sch_mig"));
        assert_eq!(t1, 1u32);

        // Data: (migrated_by, timestamp, notes)
        let (by, ts, note): (Address, u64, String) = TryFromVal::try_from_val(&env, &data).unwrap();
        assert_eq!(by, admin);
        assert_eq!(ts, 1_000u64);
        assert_eq!(note, notes(&env, "add patron table"));
    }

    #[test]
    fn migrate_multiple_times_increments_sequentially() {
        let (env, contract_id, admin, client) = setup();
        migrate_with_auth(&env, &contract_id, &client, &admin, "step 1");
        migrate_with_auth(&env, &contract_id, &client, &admin, "step 2");
        let v = migrate_with_auth(&env, &contract_id, &client, &admin, "step 3");
        assert_eq!(v, 3);
        assert_eq!(client.get_version(), 3);
        assert_eq!(env.events().all().len(), 3);
    }

    #[test]
    #[should_panic(expected = "Notes cannot be empty")]
    fn migrate_with_empty_notes_is_rejected() {
        let (env, contract_id, admin, client) = setup();
        migrate_with_auth(&env, &contract_id, &client, &admin, "");
    }

    #[test]
    #[should_panic(expected = "Unauthorized")]
    fn migrate_by_non_admin_is_rejected() {
        let (env, contract_id, _admin, client) = setup();
        let attacker = Address::generate(&env);
        client
            .mock_auths(&[MockAuth {
                address: &attacker,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "migrate",
                    args: (attacker.clone(), notes(&env, "evil")).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .migrate(&attacker, &notes(&env, "evil"));
    }

    // ── rollback ─────────────────────────────────────────────────────

    #[test]
    fn rollback_decrements_version_and_emits_sch_rbk() {
        let (env, contract_id, admin, client) = setup();
        migrate_with_auth(&env, &contract_id, &client, &admin, "add index");

        env.events().all(); // consume migration event

        let v = rollback_with_auth(&env, &contract_id, &client, &admin, "index broke reads");
        assert_eq!(v, 0);
        assert_eq!(client.get_version(), 0);

        // The rollback event is the second emitted (after migrate's sch_mig).
        let events = env.events().all();
        assert_eq!(events.len(), 2);

        let (_, topics, data) = events.get(1).unwrap();

        // Topics: (sch_rbk, schema_version=1) — the version that was undone
        let t0: Symbol = TryFromVal::try_from_val(&env, &topics.get(0).unwrap()).unwrap();
        let t1: u32 = TryFromVal::try_from_val(&env, &topics.get(1).unwrap()).unwrap();
        assert_eq!(t0, symbol_short!("sch_rbk"));
        assert_eq!(t1, 1u32);

        let (by, ts, reason): (Address, u64, String) =
            TryFromVal::try_from_val(&env, &data).unwrap();
        assert_eq!(by, admin);
        assert_eq!(ts, 1_000u64);
        assert_eq!(reason, notes(&env, "index broke reads"));
    }

    #[test]
    #[should_panic(expected = "Nothing to roll back")]
    fn rollback_at_version_zero_is_rejected() {
        let (env, contract_id, admin, client) = setup();
        rollback_with_auth(&env, &contract_id, &client, &admin, "oops");
    }

    #[test]
    #[should_panic(expected = "Reason cannot be empty")]
    fn rollback_with_empty_reason_is_rejected() {
        let (env, contract_id, admin, client) = setup();
        migrate_with_auth(&env, &contract_id, &client, &admin, "step");
        rollback_with_auth(&env, &contract_id, &client, &admin, "");
    }

    #[test]
    #[should_panic(expected = "Unauthorized")]
    fn rollback_by_non_admin_is_rejected() {
        let (env, contract_id, admin, client) = setup();
        migrate_with_auth(&env, &contract_id, &client, &admin, "step");
        let attacker = Address::generate(&env);
        client
            .mock_auths(&[MockAuth {
                address: &attacker,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "rollback",
                    args: (attacker.clone(), notes(&env, "evil")).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .rollback(&attacker, &notes(&env, "evil"));
    }

    // ── round-trip ───────────────────────────────────────────────────

    #[test]
    fn migrate_then_rollback_returns_to_previous_version() {
        let (env, contract_id, admin, client) = setup();
        migrate_with_auth(&env, &contract_id, &client, &admin, "v1");
        migrate_with_auth(&env, &contract_id, &client, &admin, "v2");
        assert_eq!(client.get_version(), 2);

        rollback_with_auth(&env, &contract_id, &client, &admin, "revert v2");
        assert_eq!(client.get_version(), 1);

        rollback_with_auth(&env, &contract_id, &client, &admin, "revert v1");
        assert_eq!(client.get_version(), 0);
    }
}
