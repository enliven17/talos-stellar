use soroban_sdk::{contracttype, Address, Env, Vec};

/// Minimum remaining TTL (in ledgers, ~30 days at 5s/ledger) below which
/// a persistent allowlist entry's TTL is extended.
pub const ALLOWLIST_TTL_THRESHOLD: u32 = 518_400;

/// Target TTL (in ledgers, ~180 days at 5s/ledger) when extending a
/// persistent allowlist entry.
pub const ALLOWLIST_TTL_EXTEND_TO: u32 = 3_110_400;

#[contracttype]
#[derive(Clone)]
pub enum AllowlistDataKey {
    AllowedAsset(Address),
}

pub struct AssetAllowlist;

impl AssetAllowlist {
    fn extend_entry_ttl(env: &Env, key: &AllowlistDataKey) {
        let max_ttl = env.storage().max_ttl();
        let extend_to = ALLOWLIST_TTL_EXTEND_TO.min(max_ttl);
        let threshold = ALLOWLIST_TTL_THRESHOLD.min(extend_to);
        env.storage()
            .persistent()
            .extend_ttl(key, threshold, extend_to);
    }

    pub fn add(env: &Env, admin: &Address, asset: &Address) {
        admin.require_auth();
        let key = AllowlistDataKey::AllowedAsset(asset.clone());
        env.storage().persistent().set(&key, &true);
        Self::extend_entry_ttl(env, &key);
        if env.storage().instance().has(&key) {
            env.storage().instance().remove(&key);
        }
    }

    pub fn remove(env: &Env, admin: &Address, asset: &Address) {
        admin.require_auth();
        let key = AllowlistDataKey::AllowedAsset(asset.clone());
        env.storage().persistent().remove(&key);
        if env.storage().instance().has(&key) {
            env.storage().instance().remove(&key);
        }
    }

    pub fn is_allowed(env: &Env, asset: &Address) -> bool {
        let key = AllowlistDataKey::AllowedAsset(asset.clone());
        if let Some(allowed) = env.storage().persistent().get::<_, bool>(&key) {
            if allowed {
                Self::extend_entry_ttl(env, &key);
            }
            return allowed;
        }
        env.storage().instance().get(&key).unwrap_or(false)
    }

    /// Migrate a single legacy instance-storage allowlist entry to persistent
    /// storage with TTL extension, removing the instance-storage entry.
    ///
    /// Returns `true` if a legacy instance entry was present and migrated.
    pub fn migrate_entry(env: &Env, asset: &Address) -> bool {
        let key = AllowlistDataKey::AllowedAsset(asset.clone());
        if let Some(allowed) = env.storage().instance().get::<_, bool>(&key) {
            if allowed {
                if !env.storage().persistent().has(&key) {
                    env.storage().persistent().set(&key, &true);
                }
                Self::extend_entry_ttl(env, &key);
            }
            env.storage().instance().remove(&key);
            true
        } else {
            false
        }
    }

    /// Migrate a batch of legacy instance-storage allowlist entries to
    /// persistent storage. Returns the number of entries migrated.
    pub fn migrate_entries(env: &Env, assets: &Vec<Address>) -> u32 {
        let mut migrated: u32 = 0;
        for asset in assets.iter() {
            if Self::migrate_entry(env, &asset) {
                migrated += 1;
            }
        }
        migrated
    }

    pub fn enforce(env: &Env, asset: &Address) {
        if !Self::is_allowed(env, asset) {
            panic!("Asset not in allowlist");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{TalosRegistry, TalosRegistryClient};
    use soroban_sdk::{
        testutils::{
            storage::Persistent as _, Address as _, Events as _, Ledger as _, MockAuth,
            MockAuthInvoke,
        },
        IntoVal, Vec,
    };

    fn setup_registry() -> (Env, Address, TalosRegistryClient<'static>, Address) {
        let env = Env::default();
        let contract_id = env.register(TalosRegistry, ());
        let client = TalosRegistryClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        env.mock_all_auths();
        client.initialize(&admin);
        (env, contract_id, client, admin)
    }

    #[test]
    fn add_stores_in_persistent_not_instance_and_extends_ttl() {
        let (env, contract_id, client, _admin) = setup_registry();
        let asset = Address::generate(&env);

        assert!(!client.is_asset_allowed(&asset));

        client.add_asset_to_allowlist(&asset);
        assert!(client.is_asset_allowed(&asset));

        let key = AllowlistDataKey::AllowedAsset(asset.clone());
        let (in_persistent, in_instance, ttl, expected_ttl) = env.as_contract(&contract_id, || {
            let max_ttl = env.storage().max_ttl();
            let expected = ALLOWLIST_TTL_EXTEND_TO.min(max_ttl);
            (
                env.storage().persistent().has(&key),
                env.storage().instance().has(&key),
                env.storage().persistent().get_ttl(&key),
                expected,
            )
        });

        assert!(in_persistent, "allowlist entry must be in persistent storage");
        assert!(
            !in_instance,
            "allowlist entry must not be stored in instance storage"
        );
        assert!(
            ttl >= expected_ttl,
            "persistent entry TTL ({ttl}) must be extended to at least {expected_ttl}"
        );
    }

    #[test]
    fn is_asset_allowed_extends_ttl_when_below_threshold() {
        let (env, contract_id, client, _admin) = setup_registry();
        let asset = Address::generate(&env);
        client.add_asset_to_allowlist(&asset);

        let key = AllowlistDataKey::AllowedAsset(asset.clone());
        let initial_ttl = env.as_contract(&contract_id, || {
            env.storage().persistent().get_ttl(&key)
        });

        // Advance ledger so remaining TTL drops below threshold, without expiring.
        let advance = initial_ttl.saturating_sub(100);
        if advance > 0 {
            env.ledger().with_mut(|l| {
                l.sequence_number += advance;
            });
        }

        let ttl_before = env.as_contract(&contract_id, || {
            env.storage().persistent().get_ttl(&key)
        });
        assert!(client.is_asset_allowed(&asset));

        let ttl_after = env.as_contract(&contract_id, || {
            env.storage().persistent().get_ttl(&key)
        });
        assert!(
            ttl_after >= ttl_before,
            "is_asset_allowed should extend TTL (before={ttl_before}, after={ttl_after})"
        );
    }

    #[test]
    fn migrate_allowlist_entries_moves_legacy_instance_entries_to_persistent() {
        let (env, contract_id, client, _admin) = setup_registry();
        let legacy_a = Address::generate(&env);
        let legacy_b = Address::generate(&env);
        let unknown = Address::generate(&env);

        // Seed legacy instance-storage entries directly.
        env.as_contract(&contract_id, || {
            env.storage()
                .instance()
                .set(&AllowlistDataKey::AllowedAsset(legacy_a.clone()), &true);
            env.storage()
                .instance()
                .set(&AllowlistDataKey::AllowedAsset(legacy_b.clone()), &true);
        });

        // Before migration: fallback keeps legacy entries allowed.
        assert!(client.is_asset_allowed(&legacy_a));
        assert!(client.is_asset_allowed(&legacy_b));
        assert!(!client.is_asset_allowed(&unknown));

        let mut assets = Vec::new(&env);
        assets.push_back(legacy_a.clone());
        assets.push_back(legacy_b.clone());
        assets.push_back(unknown.clone());

        let migrated = client.migrate_allowlist_entries(&assets);
        assert_eq!(migrated, 2);

        // Repeat migration is idempotent.
        assert_eq!(client.migrate_allowlist_entries(&assets), 0);

        // Both legacy assets are now in persistent storage and removed from instance storage.
        for asset in [&legacy_a, &legacy_b] {
            assert!(client.is_asset_allowed(asset));
            let key = AllowlistDataKey::AllowedAsset(asset.clone());
            let (in_persistent, in_instance) = env.as_contract(&contract_id, || {
                (
                    env.storage().persistent().has(&key),
                    env.storage().instance().has(&key),
                )
            });
            assert!(in_persistent);
            assert!(!in_instance);
        }
        assert!(!client.is_asset_allowed(&unknown));
    }

    #[test]
    fn remove_cleans_up_both_persistent_and_legacy_instance_entries() {
        let (env, contract_id, client, _admin) = setup_registry();
        let persistent_asset = Address::generate(&env);
        let legacy_asset = Address::generate(&env);

        client.add_asset_to_allowlist(&persistent_asset);
        env.as_contract(&contract_id, || {
            env.storage()
                .instance()
                .set(&AllowlistDataKey::AllowedAsset(legacy_asset.clone()), &true);
        });

        assert!(client.is_asset_allowed(&persistent_asset));
        assert!(client.is_asset_allowed(&legacy_asset));

        client.remove_asset_from_allowlist(&persistent_asset);
        assert_eq!(env.events().all().events().len(), 1);
        client.remove_asset_from_allowlist(&legacy_asset);
        assert_eq!(env.events().all().events().len(), 1);

        assert!(!client.is_asset_allowed(&persistent_asset));
        assert!(!client.is_asset_allowed(&legacy_asset));

        env.as_contract(&contract_id, || {
            let k1 = AllowlistDataKey::AllowedAsset(persistent_asset.clone());
            let k2 = AllowlistDataKey::AllowedAsset(legacy_asset.clone());
            assert!(!env.storage().persistent().has(&k1));
            assert!(!env.storage().instance().has(&k1));
            assert!(!env.storage().persistent().has(&k2));
            assert!(!env.storage().instance().has(&k2));
        });
    }

    #[test]
    fn migrate_allowlist_entries_empty_vec_returns_zero() {
        let (env, _contract_id, client, _admin) = setup_registry();
        let empty: Vec<Address> = Vec::new(&env);
        assert_eq!(client.migrate_allowlist_entries(&empty), 0);
    }

    #[test]
    fn migrate_allowlist_entries_requires_admin_auth() {
        let env = Env::default();
        let contract_id = env.register(TalosRegistry, ());
        let client = TalosRegistryClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        let non_admin = Address::generate(&env);

        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "initialize",
                args: (admin.clone(),).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.initialize(&admin);

        let assets: Vec<Address> = Vec::new(&env);
        env.mock_auths(&[MockAuth {
            address: &non_admin,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "migrate_allowlist_entries",
                args: (assets.clone(),).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert!(
            client.try_migrate_allowlist_entries(&assets).is_err(),
            "migrate_allowlist_entries must reject non-admin callers"
        );
    }

    #[test]
    #[should_panic(expected = "Asset not in allowlist")]
    fn enforce_panics_for_non_allowlisted_asset() {
        let (env, contract_id, _client, _admin) = setup_registry();
        let asset = Address::generate(&env);
        env.as_contract(&contract_id, || {
            AssetAllowlist::enforce(&env, &asset);
        });
    }
}
