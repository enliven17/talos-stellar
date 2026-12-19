//! indexer_fixtures — Typed event fixtures for Talos Protocol off-chain indexers.
//!
//! Each module exposes the canonical topic/payload shapes that the corresponding
//! Soroban contract emits, together with helpers for constructing synthetic
//! test fixtures and asserting against live contract output.
//!
//! # Supported contracts
//!
//! | Module              | Contract            | Events              |
//! |---------------------|---------------------|---------------------|
//! | [`storage_migration`] | `StorageMigration` | `sch_mig`, `sch_rbk` |
//!
//! # Design
//!
//! Fixtures are plain structs that mirror the on-chain event layout.  They
//! implement `From<(topics, data)>` so callers can convert raw SDK event tuples
//! into typed values without boilerplate, and expose a `topics()` / `payload()`
//! pair for asserting against captured events in integration tests.

#![no_std]

#[cfg(all(test, not(target_arch = "wasm32")))]
extern crate std;

use soroban_sdk::{symbol_short, Address, Env, String, Symbol};

// ── storage_migration fixtures ──────────────────────────────────────

/// Fixture for the `sch_mig` event emitted by `StorageMigration::migrate`.
///
/// # On-chain layout
///
/// ```text
/// topics: (Symbol("sch_mig"), schema_version: u32)
/// data:   (migrated_by: Address, ledger_ts: u64, notes: String)
/// ```
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SchemaMigrationFixture {
    /// The schema version that was just applied (1-indexed, monotonically increasing).
    pub schema_version: u32,
    /// Address of the admin that triggered the migration.
    pub migrated_by: Address,
    /// Ledger timestamp at the time of migration.
    pub ledger_ts: u64,
    /// Human-readable notes describing the migration.
    pub notes: String,
}

impl SchemaMigrationFixture {
    /// Return the two-element topic tuple expected by an indexer.
    ///
    /// An indexer should filter on `topics.0 == "sch_mig"` and extract
    /// `topics.1` as the new schema version.
    pub fn topics(&self) -> (Symbol, u32) {
        (symbol_short!("sch_mig"), self.schema_version)
    }

    /// Return the three-element data tuple expected by an indexer.
    pub fn payload(&self) -> (Address, u64, String) {
        (
            self.migrated_by.clone(),
            self.ledger_ts,
            self.notes.clone(),
        )
    }

    /// Build a synthetic fixture for use in unit tests.
    pub fn synthetic(
        env: &Env,
        schema_version: u32,
        migrated_by: Address,
        ledger_ts: u64,
        notes: &str,
    ) -> Self {
        Self {
            schema_version,
            migrated_by,
            ledger_ts,
            notes: String::from_str(env, notes),
        }
    }
}

/// Fixture for the `sch_rbk` event emitted by `StorageMigration::rollback`.
///
/// # On-chain layout
///
/// ```text
/// topics: (Symbol("sch_rbk"), schema_version: u32)
/// data:   (rolled_back_by: Address, ledger_ts: u64, reason: String)
/// ```
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SchemaRollbackFixture {
    /// The schema version that was rolled back (the one being undone).
    pub schema_version: u32,
    /// Address of the admin that triggered the rollback.
    pub rolled_back_by: Address,
    /// Ledger timestamp at the time of rollback.
    pub ledger_ts: u64,
    /// Human-readable reason for the rollback.
    pub reason: String,
}

impl SchemaRollbackFixture {
    /// Return the two-element topic tuple expected by an indexer.
    pub fn topics(&self) -> (Symbol, u32) {
        (symbol_short!("sch_rbk"), self.schema_version)
    }

    /// Return the three-element data tuple expected by an indexer.
    pub fn payload(&self) -> (Address, u64, String) {
        (
            self.rolled_back_by.clone(),
            self.ledger_ts,
            self.reason.clone(),
        )
    }

    /// Build a synthetic fixture for use in unit tests.
    pub fn synthetic(
        env: &Env,
        schema_version: u32,
        rolled_back_by: Address,
        ledger_ts: u64,
        reason: &str,
    ) -> Self {
        Self {
            schema_version,
            rolled_back_by,
            ledger_ts,
            reason: String::from_str(env, reason),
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
        IntoVal, TryFromVal,
    };
    use storage_migration::StorageMigration;

    // ── fixture helpers ──────────────────────────────────────────────

    fn setup_migration_contract(
        env: &Env,
    ) -> (
        Address, // contract_id
        Address, // admin
        storage_migration::StorageMigrationClient<'static>,
    ) {
        let contract_id = env.register_contract(None, StorageMigration);
        let client = storage_migration::StorageMigrationClient::new(env, &contract_id);
        let admin = Address::generate(env);
        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "initialize",
                    args: (admin.clone(),).into_val(env),
                    sub_invokes: &[],
                },
            }])
            .initialize(&admin);
        (contract_id, admin, client)
    }

    fn s(env: &Env, v: &str) -> soroban_sdk::String {
        soroban_sdk::String::from_str(env, v)
    }

    // ── SchemaMigrationFixture ───────────────────────────────────────

    #[test]
    fn synthetic_migration_fixture_round_trips_topics_and_payload() {
        let env = Env::default();
        let actor = Address::generate(&env);

        let fixture = SchemaMigrationFixture::synthetic(&env, 3, actor.clone(), 2_000, "add index");

        let (sym, ver) = fixture.topics();
        assert_eq!(sym, symbol_short!("sch_mig"));
        assert_eq!(ver, 3u32);

        let (by, ts, note) = fixture.payload();
        assert_eq!(by, actor);
        assert_eq!(ts, 2_000u64);
        assert_eq!(note, s(&env, "add index"));
    }

    #[test]
    fn migration_fixture_matches_live_contract_event() {
        let env = Env::default();
        env.ledger().with_mut(|li| {
            li.timestamp = 5_000;
        });

        let (contract_id, admin, client) = setup_migration_contract(&env);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "migrate",
                    args: (admin.clone(), s(&env, "add patron table")).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .migrate(&admin, &s(&env, "add patron table"));

        let events = env.events().all();
        assert_eq!(events.len(), 1);
        let (_, raw_topics, raw_data) = events.get(0).unwrap();

        // Decode raw event topics element-by-element.
        let sym: Symbol = TryFromVal::try_from_val(&env, &raw_topics.get(0).unwrap()).unwrap();
        let ver: u32 = TryFromVal::try_from_val(&env, &raw_topics.get(1).unwrap()).unwrap();
        // Decode data tuple.
        let (by, ts, note): (Address, u64, soroban_sdk::String) =
            TryFromVal::try_from_val(&env, &raw_data).unwrap();

        // Build the canonical fixture and assert field-by-field.
        let fixture =
            SchemaMigrationFixture::synthetic(&env, ver, by.clone(), ts, "add patron table");

        assert_eq!(sym, symbol_short!("sch_mig"));
        assert_eq!(fixture.schema_version, 1);
        assert_eq!(fixture.migrated_by, admin);
        assert_eq!(fixture.ledger_ts, 5_000u64);
        assert_eq!(fixture.notes, s(&env, "add patron table"));

        // Verify fixture helpers reproduce the same values.
        let (fsym, fver) = fixture.topics();
        let (fby, fts, fnote) = fixture.payload();
        assert_eq!(fsym, sym);
        assert_eq!(fver, ver);
        assert_eq!(fby, by);
        assert_eq!(fts, ts);
        assert_eq!(fnote, note);
    }

    // ── SchemaRollbackFixture ────────────────────────────────────────

    #[test]
    fn synthetic_rollback_fixture_round_trips_topics_and_payload() {
        let env = Env::default();
        let actor = Address::generate(&env);

        let fixture =
            SchemaRollbackFixture::synthetic(&env, 2, actor.clone(), 9_000, "broke reads");

        let (sym, ver) = fixture.topics();
        assert_eq!(sym, symbol_short!("sch_rbk"));
        assert_eq!(ver, 2u32);

        let (by, ts, reason) = fixture.payload();
        assert_eq!(by, actor);
        assert_eq!(ts, 9_000u64);
        assert_eq!(reason, s(&env, "broke reads"));
    }

    #[test]
    fn rollback_fixture_matches_live_contract_event() {
        let env = Env::default();
        env.ledger().with_mut(|li| {
            li.timestamp = 7_500;
        });

        let (contract_id, admin, client) = setup_migration_contract(&env);

        // Apply a migration first so there is something to roll back.
        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "migrate",
                    args: (admin.clone(), s(&env, "schema v1")).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .migrate(&admin, &s(&env, "schema v1"));

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "rollback",
                    args: (admin.clone(), s(&env, "data corruption")).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .rollback(&admin, &s(&env, "data corruption"));

        let events = env.events().all();
        // Event 0 = sch_mig, Event 1 = sch_rbk
        assert_eq!(events.len(), 2);
        let (_, raw_topics, raw_data) = events.get(1).unwrap();

        let sym: Symbol = TryFromVal::try_from_val(&env, &raw_topics.get(0).unwrap()).unwrap();
        let ver: u32 = TryFromVal::try_from_val(&env, &raw_topics.get(1).unwrap()).unwrap();
        let (by, ts, reason): (Address, u64, soroban_sdk::String) =
            TryFromVal::try_from_val(&env, &raw_data).unwrap();

        let fixture =
            SchemaRollbackFixture::synthetic(&env, ver, by.clone(), ts, "data corruption");

        assert_eq!(sym, symbol_short!("sch_rbk"));
        assert_eq!(fixture.schema_version, 1); // version 1 was rolled back
        assert_eq!(fixture.rolled_back_by, admin);
        assert_eq!(fixture.ledger_ts, 7_500u64);
        assert_eq!(fixture.reason, s(&env, "data corruption"));

        let (fsym, fver) = fixture.topics();
        let (fby, fts, freason) = fixture.payload();
        assert_eq!(fsym, sym);
        assert_eq!(fver, ver);
        assert_eq!(fby, by);
        assert_eq!(fts, ts);
        assert_eq!(freason, reason);
    }

    // ── boundary / failure cases ─────────────────────────────────────

    #[test]
    fn fixture_schema_version_matches_sequential_migrations() {
        let env = Env::default();
        env.ledger().with_mut(|li| li.timestamp = 100);
        let (contract_id, admin, client) = setup_migration_contract(&env);

        for i in 1u32..=5 {
            let note = soroban_sdk::String::from_str(&env, "step");
            client
                .mock_auths(&[MockAuth {
                    address: &admin,
                    invoke: &MockAuthInvoke {
                        contract: &contract_id,
                        fn_name: "migrate",
                        args: (admin.clone(), note.clone()).into_val(&env),
                        sub_invokes: &[],
                    },
                }])
                .migrate(&admin, &note);

            let events = env.events().all();
            let (_, raw_topics, _) = events.last().unwrap();
            let ver: u32 =
                TryFromVal::try_from_val(&env, &raw_topics.get(1).unwrap()).unwrap();
            assert_eq!(ver, i, "event schema_version should equal migration counter");
        }
    }

    #[test]
    fn rollback_event_carries_version_being_undone_not_new_version() {
        let env = Env::default();
        env.ledger().with_mut(|li| li.timestamp = 200);
        let (contract_id, admin, client) = setup_migration_contract(&env);

        // Go to version 3.
        for _ in 0..3 {
            let note = soroban_sdk::String::from_str(&env, "step");
            client
                .mock_auths(&[MockAuth {
                    address: &admin,
                    invoke: &MockAuthInvoke {
                        contract: &contract_id,
                        fn_name: "migrate",
                        args: (admin.clone(), note.clone()).into_val(&env),
                        sub_invokes: &[],
                    },
                }])
                .migrate(&admin, &note);
        }

        // Roll back once: version goes 3 → 2.  The event topic should carry 3
        // (the version being undone), not 2 (the new current version).
        let reason = soroban_sdk::String::from_str(&env, "revert");
        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "rollback",
                    args: (admin.clone(), reason.clone()).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .rollback(&admin, &reason);

        let events = env.events().all();
        let (_, raw_topics, _) = events.last().unwrap();
        let sym: Symbol =
            TryFromVal::try_from_val(&env, &raw_topics.get(0).unwrap()).unwrap();
        let ver: u32 =
            TryFromVal::try_from_val(&env, &raw_topics.get(1).unwrap()).unwrap();
        assert_eq!(sym, symbol_short!("sch_rbk"));
        assert_eq!(ver, 3, "rollback event should carry the version being undone");
        assert_eq!(client.get_version(), 2, "on-chain version should be 2 after rollback");
    }
}
