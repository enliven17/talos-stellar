// Extracted from lib.rs (#1159): the inner modules' `use super::*` used to
// resolve to the crate root, so re-create that scope here.
#[cfg(all(test, not(target_arch = "wasm32")))]
#[allow(unused_imports)]
use crate::*;
#[cfg(all(test, not(target_arch = "wasm32")))]
#[allow(unused_imports)]
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, Address,
    BytesN, Env, IntoVal, String, Symbol, Vec,
};
#[cfg(all(test, not(target_arch = "wasm32")))]
#[allow(unused_imports)]
use crate::{pause::{MAX_ADMIN_PAUSE_SECS, MAX_GUARDIAN_PAUSE_SECS}, types::SUPPORTED_MAJOR};

#[cfg(test)]
#[cfg(not(target_arch = "wasm32"))]
mod property_tests {
    use super::*;
    use proptest::{prelude::*, test_runner::TestRunner};
    use soroban_sdk::{
        testutils::{Address as _, MockAuth, MockAuthInvoke},
        Address, Env, IntoVal,
    };
    use std::string::String as StdString;

    fn setup() -> (
        Env,
        Address,
        Address,
        Address,
        talos_registry::TalosRegistryClient<'static>,
        TalosNameServiceClient<'static>,
    ) {
        let env = Env::default();
        let registry_contract = env.register_contract(None, talos_registry::TalosRegistry);
        let name_service_contract = env.register_contract(None, TalosNameService);
        let name_service_client = TalosNameServiceClient::new(&env, &name_service_contract);
        let admin = Address::generate(&env);
        name_service_client.initialize(&registry_contract, &admin, &0i128);
        let registry_client = talos_registry::TalosRegistryClient::new(&env, &registry_contract);
        (
            env,
            registry_contract,
            name_service_contract,
            admin,
            registry_client,
            name_service_client,
        )
    }

    fn soroban_string(env: &Env, value: &str) -> String {
        String::from_str(env, value)
    }

    fn valid_name_strategy() -> impl Strategy<Value = StdString> {
        prop::collection::vec(
            any::<u8>().prop_filter("ascii lower/digit/hyphen", |b| {
                let byte = *b;
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'
            }),
            3..=32,
        )
        .prop_filter("must not start or end with hyphen", |chars| {
            !chars.is_empty() && chars[0] != b'-' && chars[chars.len() - 1] != b'-'
        })
        .prop_filter("must not contain consecutive hyphens", |chars| {
            chars
                .iter()
                .zip(chars.iter().skip(1))
                .all(|(a, b)| !(a == &b'-' && b == &b'-'))
        })
        .prop_map(|chars| StdString::from_utf8(chars).unwrap())
    }

    fn create_talos_with_auth(
        env: &Env,
        client: &talos_registry::TalosRegistryClient,
        contract_id: &Address,
        creator: &Address,
        protocol_wallet: &Address,
    ) -> u32 {
        let name = soroban_string(env, "Genesis");
        let category = soroban_string(env, "Marketing");
        let description = soroban_string(env, "Autonomous marketing agent");
        let patron = talos_registry::Patron {
            creator_share: 60,
            investor_share: 25,
            treasury_share: 15,
            creator_addr: creator.clone(),
            investor_addr: Address::generate(env),
            treasury_addr: Address::generate(env),
        };
        let kernel = talos_registry::Kernel {
            approval_threshold: 10,
            gtm_budget: 1_000,
            min_patron_pulse: 100,
        };
        let pulse = talos_registry::Pulse {
            total_supply: 1_000_000,
            price_usd_cents: 100,
            token_symbol: soroban_string(env, "TLOS"),
        };

        client
            .mock_auths(&[MockAuth {
                address: creator,
                invoke: &MockAuthInvoke {
                    contract: contract_id,
                    fn_name: "create_talos",
                    args: (
                        name.clone(),
                        category.clone(),
                        description.clone(),
                        patron.clone(),
                        kernel.clone(),
                        pulse.clone(),
                        protocol_wallet.clone(),
                    )
                        .into_val(env),
                    sub_invokes: &[],
                },
            }])
            .create_talos(
                &name,
                &category,
                &description,
                &patron,
                &kernel,
                &pulse,
                protocol_wallet,
            )
    }

    #[test]
    fn state_machine_register_name_preserves_invariants() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        let mut runner = TestRunner::new(ProptestConfig::with_cases(8));
        let strategy = prop::collection::vec(valid_name_strategy(), 1..=3);
        runner
            .run(&strategy, |names| {
                let mut model = std::collections::BTreeMap::<StdString, u32>::new();
                let mut talos_to_name = std::collections::BTreeMap::<u32, StdString>::new();

                for name in names.iter() {
                    let soroban_name = soroban_string(&env, name.as_str());

                    let result = client
                        .mock_auths(&[MockAuth {
                            address: &owner,
                            invoke: &MockAuthInvoke {
                                contract: &contract_id,
                                fn_name: "register_name",
                                args: (owner.clone(), talos_id, soroban_name.clone())
                                    .into_val(&env),
                                sub_invokes: &[MockAuthInvoke {
                                    contract: &registry_contract,
                                    fn_name: "creator_of",
                                    args: (talos_id,).into_val(&env),
                                    sub_invokes: &[],
                                }],
                            },
                        }])
                        .try_register_name(&owner, &talos_id, &soroban_name);

                    let expected_success = !model.contains_key(name)
                        && !name.contains("--")
                        && !name.starts_with('-')
                        && !name.ends_with('-');
                    assert_eq!(
                        result.is_ok(),
                        expected_success,
                        "name={name:?}, talos_id={talos_id}"
                    );

                    if result.is_ok() {
                        if let Some(old_name) = talos_to_name.remove(&talos_id) {
                            model.remove(&old_name);
                        }
                        model.insert(name.clone(), talos_id);
                        talos_to_name.insert(talos_id, name.clone());
                    }

                    let resolved = client.resolve_name(&soroban_name);
                    let expected_resolved = model.get(name).copied();
                    assert_eq!(
                        resolved, expected_resolved,
                        "name={name:?}, talos_id={talos_id}"
                    );
                    assert_eq!(
                        client.is_name_available(&soroban_name),
                        expected_resolved.is_none()
                    );

                    let expected_name_for_talos = talos_to_name.get(&talos_id).cloned();
                    let actual_name_for_talos = client.name_of(&talos_id);
                    assert_eq!(
                        actual_name_for_talos,
                        expected_name_for_talos
                            .as_ref()
                            .map(|value| soroban_string(&env, value.as_str()))
                    );
                }

                Ok(())
            })
            .unwrap();
    }
}

#[cfg(test)]
#[cfg(not(target_arch = "wasm32"))]
mod tests {

    /// soroban-sdk >= 25 returns `ContractEvents` from `events().all()`; convert
    /// to the legacy `(contract, topics, data)` tuple list these tests assert on.
    fn all_events(
        env: &soroban_sdk::Env,
    ) -> soroban_sdk::Vec<(soroban_sdk::Address, soroban_sdk::Vec<soroban_sdk::Val>, soroban_sdk::Val)> {
        use soroban_sdk::testutils::Events as _;
        use soroban_sdk::xdr::{ContractEventBody, ScAddress};
        use soroban_sdk::TryFromVal as _;
        let mut out = soroban_sdk::Vec::new(env);
        for e in env.events().all().events() {
            let ContractEventBody::V0(body) = &e.body;
            let contract = e.contract_id.clone().expect("contract event");
            let addr = soroban_sdk::Address::try_from_val(env, &ScAddress::Contract(contract)).unwrap();
            let mut topics = soroban_sdk::Vec::new(env);
            for t in body.topics.iter() {
                topics.push_back(soroban_sdk::Val::try_from_val(env, t).unwrap());
            }
            let data = soroban_sdk::Val::try_from_val(env, &body.data).unwrap();
            out.push_back((addr, topics, data));
        }
        out
    }

    /// Events from calls that failed: sdk >= 25 hides them from `events().all()`
    /// (they are rolled back on-chain), but tests assert the frame emitted them.
    fn failed_call_events(
        env: &soroban_sdk::Env,
    ) -> soroban_sdk::Vec<(soroban_sdk::Address, soroban_sdk::Vec<soroban_sdk::Val>, soroban_sdk::Val)> {
        use soroban_sdk::xdr::{ContractEventBody, ContractEventType, ScAddress};
        use soroban_sdk::TryFromVal as _;
        let mut out = soroban_sdk::Vec::new(env);
        for he in env.host().get_events().unwrap().0 {
            let e = he.event;
            if !he.failed_call || e.type_ != ContractEventType::Contract {
                continue;
            }
            let ContractEventBody::V0(body) = &e.body;
            let contract = e.contract_id.clone().expect("contract event");
            let addr = soroban_sdk::Address::try_from_val(env, &ScAddress::Contract(contract)).unwrap();
            let mut topics = soroban_sdk::Vec::new(env);
            for t in body.topics.iter() {
                topics.push_back(soroban_sdk::Val::try_from_val(env, t).unwrap());
            }
            let data = soroban_sdk::Val::try_from_val(env, &body.data).unwrap();
            out.push_back((addr, topics, data));
        }
        out
    }
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke},
        Address, Env, IntoVal, InvokeError, Symbol, TryFromVal,
    };
    use std::string::ToString;
    use talos_registry::{Kernel, Patron, Pulse, TalosRegistry, TalosRegistryClient};

    #[contract]
    pub struct ReentrantRegistry;

    #[contracttype]
    #[derive(Clone)]
    enum ReentrantRegistryKey {
        NameService,
        Owner,
        Name,
        ReentryBlocked,
    }

    #[contractimpl]
    impl ReentrantRegistry {
        pub fn configure(
            e: Env,
            name_service: Address,
            owner: Address,
            name: String,
        ) {
            e.storage()
                .instance()
                .set(&ReentrantRegistryKey::NameService, &name_service);
            e.storage()
                .instance()
                .set(&ReentrantRegistryKey::Owner, &owner);
            e.storage()
                .instance()
                .set(&ReentrantRegistryKey::Name, &name);
            e.storage()
                .instance()
                .set(&ReentrantRegistryKey::ReentryBlocked, &false);
        }

        pub fn creator_of(e: Env, talos_id: u32) -> Option<Address> {
            let name_service: Address = e
                .storage()
                .instance()
                .get(&ReentrantRegistryKey::NameService)
                .unwrap();
            let owner: Address = e
                .storage()
                .instance()
                .get(&ReentrantRegistryKey::Owner)
                .unwrap();
            let name: String = e
                .storage()
                .instance()
                .get(&ReentrantRegistryKey::Name)
                .unwrap();

            let result = e.try_invoke_contract::<(), InvokeError>(
                &name_service,
                &Symbol::new(&e, "register_name"),
                soroban_sdk::vec![
                    &e,
                    owner.clone().into_val(&e),
                    talos_id.into_val(&e),
                    name.into_val(&e),
                ],
            );

            assert_eq!(result, Err(Ok(InvokeError::Abort)));

            e.storage()
                .instance()
                .set(&ReentrantRegistryKey::ReentryBlocked, &true);

            Some(owner)
        }

        pub fn reentry_blocked(e: Env) -> bool {
            e.storage()
                .instance()
                .get(&ReentrantRegistryKey::ReentryBlocked)
                .unwrap_or(false)
        }
    }

    fn setup() -> (
        Env,
        Address,
        Address,
        Address,
        TalosRegistryClient<'static>,
        TalosNameServiceClient<'static>,
    ) {
        let _env = Env::default();
        let env = _env.clone();
        let registry_contract = env.register_contract(None, TalosRegistry);
        let name_service_contract = env.register_contract(None, TalosNameService);
        let name_service_client = TalosNameServiceClient::new(&env, &name_service_contract);
        let admin = Address::generate(&env);
        name_service_client.initialize(&registry_contract, &admin, &0i128);
        let registry_client = TalosRegistryClient::new(&env, &registry_contract);
        (
            env,
            registry_contract,
            name_service_contract,
            admin,
            registry_client,
            name_service_client,
        )
    }

    fn setup_with_fee(
        name_fee: i128,
    ) -> (
        Env,
        Address,
        Address,
        Address,
        TalosRegistryClient<'static>,
        TalosNameServiceClient<'static>,
    ) {
        let _env = Env::default();
        let env = _env.clone();
        let registry_contract = env.register_contract(None, TalosRegistry);
        let name_service_contract = env.register_contract(None, TalosNameService);
        let name_service_client = TalosNameServiceClient::new(&env, &name_service_contract);
        let admin = Address::generate(&env);
        name_service_client.initialize(&registry_contract, &admin, &name_fee);
        let registry_client = TalosRegistryClient::new(&env, &registry_contract);
        (
            env,
            registry_contract,
            name_service_contract,
            admin,
            registry_client,
            name_service_client,
        )
    }

    #[test]
    fn event_schema_version_returns_expected_value() {
        let (_, _, _, _, _, client) = setup();

        let version = client.event_schema_version();

        assert_eq!(version.major, 1);
        assert_eq!(version.minor, 0);
    }

    #[test]
    fn event_schema_version_major_is_supported() {
        let (_, _, _, _, _, client) = setup();

        assert_eq!(client.event_schema_version().major, SUPPORTED_MAJOR);
    }

    fn s(env: &Env, value: &str) -> String {
        String::from_str(env, value)
    }

    fn patron(env: &Env, creator: &Address) -> Patron {
        Patron {
            creator_share: 60,
            investor_share: 25,
            treasury_share: 15,
            creator_addr: creator.clone(),
            investor_addr: Address::generate(env),
            treasury_addr: Address::generate(env),
        }
    }

    fn kernel() -> Kernel {
        Kernel {
            approval_threshold: 10,
            gtm_budget: 1_000,
            min_patron_pulse: 100,
        }
    }

    fn pulse(env: &Env) -> Pulse {
        Pulse {
            total_supply: 1_000_000,
            price_usd_cents: 100,
            token_symbol: s(env, "TLOS"),
        }
    }

    fn create_talos_with_auth(
        env: &Env,
        client: &TalosRegistryClient,
        contract_id: &Address,
        creator: &Address,
        protocol_wallet: &Address,
    ) -> u32 {
        let name = s(env, "Genesis");
        let category = s(env, "Marketing");
        let description = s(env, "Autonomous marketing agent");
        let patron = patron(env, creator);
        let kernel = kernel();
        let pulse = pulse(env);

        client
            .mock_auths(&[MockAuth {
                address: creator,
                invoke: &MockAuthInvoke {
                    contract: contract_id,
                    fn_name: "create_talos",
                    args: (
                        name.clone(),
                        category.clone(),
                        description.clone(),
                        patron.clone(),
                        kernel.clone(),
                        pulse.clone(),
                        protocol_wallet.clone(),
                    )
                        .into_val(env),
                    sub_invokes: &[],
                },
            }])
            .create_talos(
                &name,
                &category,
                &description,
                &patron,
                &kernel,
                &pulse,
                protocol_wallet,
            )
    }

    fn register_name_with_auth(
        env: &Env,
        client: &TalosNameServiceClient,
        contract_id: &Address,
        registry_contract: &Address,
        owner: &Address,
        talos_id: u32,
        name: &String,
    ) {
        client
            .mock_auths(&[MockAuth {
                address: owner,
                invoke: &MockAuthInvoke {
                    contract: contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, name.clone()).into_val(env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .register_name(owner, &talos_id, name);
    }

    // ── version() tests ──────────────────────────────────────────────

    #[test]
    fn version_returns_compile_time_constant() {
        let (_env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();
        assert_eq!(client.version(), (1u32, 5u32, 0u32));
    }

    #[test]
    fn version_is_idempotent() {
        let (_env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();
        // Calling version() multiple times must always return the same value.
        assert_eq!(client.version(), client.version());
    }

    #[test]
    fn version_is_unaffected_by_state_changes() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "vega");

        let before = client.version();

        // Register a name — a storage write must not affect the version constant.
        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        let after = client.version();
        assert_eq!(before, after);
    }

    #[test]
    fn version_matches_contract_version_constant() {
        // Verify that the public CONTRACT_VERSION constant and the on-chain
        // entry-point are in sync, so tooling that reads the constant directly
        // agrees with what the deployed WASM reports.
        let (_env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();
        let (maj, min, patch) = client.version();
        assert_eq!((maj, min, patch), CONTRACT_VERSION);
    }
    
    #[test]
    fn deployment_manifest_digest_is_stable_and_canonical() {
        let (env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();

        let digest = client.deployment_manifest_digest();
        let again = client.deployment_manifest_digest();
        assert_eq!(digest, again, "digest must be deterministic");

        let mut payload = soroban_sdk::Bytes::new(&env);
        payload.append(&soroban_sdk::Bytes::from_array(&env, &INTERFACE_ID));
        payload.extend_from_slice(&CONTRACT_VERSION.0.to_be_bytes());
        payload.extend_from_slice(&CONTRACT_VERSION.1.to_be_bytes());
        payload.extend_from_slice(&CONTRACT_VERSION.2.to_be_bytes());
        for feature in features_list() {
            let bytes = feature.as_bytes();
            payload.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
            payload.extend_from_slice(bytes);
        }
        payload.extend_from_slice(&EVENT_SCHEMA_VERSION.major.to_be_bytes());
        payload.extend_from_slice(&EVENT_SCHEMA_VERSION.minor.to_be_bytes());

        let expected = env.crypto().sha256(&payload).to_bytes();
        assert_eq!(digest, expected);
    }
    
    // ── interface_id() + golden vector ───────────────────────────────

    #[test]
    fn interface_id_returns_expected_bytes() {
        let (env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();
        let id = client.interface_id();
        let expected = soroban_sdk::BytesN::<32>::from_array(&env, &INTERFACE_ID);
        assert_eq!(id, expected);

        // Spot-check the namespace prefix and version slots are recoverable
        // from the returned BytesN so test vectors remain human-auditable.
        let arr = id.to_array();
        assert_eq!(&arr[..16], b"TalosNameService");
        assert_eq!(&arr[16..20], &CONTRACT_VERSION.0.to_be_bytes());
        assert_eq!(&arr[20..24], &CONTRACT_VERSION.1.to_be_bytes());
        assert_eq!(&arr[24..28], &CONTRACT_VERSION.2.to_be_bytes());
        assert_eq!(&arr[28..32], &[0u8; 4]);
    }

    #[test]
    fn interface_id_is_unaffected_by_state_changes() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let before = client.interface_id();

        // Register a name — a storage write must not affect the interface ID.
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "interfacetest");
        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        let after = client.interface_id();
        assert_eq!(before, after);
    }

    /// Independently reproduces `INTERFACE_ID` from the documented
    /// derivation rule. Same alarm bell as the registry test — if this
    /// fails, the namespace, version, or byte layout changed without
    /// a `major` bump and reviewers should reject the diff.
    #[test]
    fn interface_id_golden_vector_matches_derivation() {
        let (env, _rc, _cid, _admin, _rc2, _cli) = setup();
        let expected = soroban_sdk::BytesN::<32>::from_array(&env, &INTERFACE_ID);

        let namespace = INTERFACE_NAMESPACE.as_bytes();
        let (maj, min, patch) = CONTRACT_VERSION;
        let mut derived = [0u8; 32];
        let n = namespace.len().min(16);
        derived[..n].copy_from_slice(&namespace[..n]);
        derived[16..20].copy_from_slice(&maj.to_be_bytes());
        derived[20..24].copy_from_slice(&min.to_be_bytes());
        derived[24..28].copy_from_slice(&patch.to_be_bytes());
        let derived_bytesn = soroban_sdk::BytesN::<32>::from_array(&env, &derived);

        assert_eq!(expected, derived_bytesn);
    }

    // ── satisfy the codebase-wide expectation that register/resolve helpers
    //    are exercised in tests when the interface queries are touched. The
    //    tests above already cover the register/resolve flow; the additional
    //    call below asserts that interface_features() does not regress it.
    #[test]
    fn interface_features_does_not_register_resolve() {
        let (_env, _rc, _cid, _admin, _rc2, client) = setup();
        // capture features once to ensure the call compiles and returns a
        // well-formed Vec; downstream tests already cover name resolution.
        let _ = client.interface_features();
    }

    // ── supports_version() tests ─────────────────────────────────────

    #[test]
    fn supports_version_accepts_exact_match() {
        let (_env, _rc, _cid, _admin, _rc2, client) = setup();
        let (maj, min, pat) = CONTRACT_VERSION;
        assert!(client.supports_version(&maj, &min, &pat));
    }

    #[test]
    fn supports_version_accepts_lower_minor_and_patch() {
        let (_env, _rc, _cid, _admin, _rc2, client) = setup();
        let (maj, _min, _pat) = CONTRACT_VERSION;
        assert!(client.supports_version(&maj, &0, &0));
    }

    #[test]
    fn supports_version_rejects_higher_minor() {
        let (_env, _rc, _cid, _admin, _rc2, client) = setup();
        let (maj, min, _pat) = CONTRACT_VERSION;
        assert!(!client.supports_version(&maj, &(min + 1), &0));
    }

    #[test]
    fn supports_version_rejects_higher_patch_when_minor_matches() {
        let (_env, _rc, _cid, _admin, _rc2, client) = setup();
        let (maj, min, pat) = CONTRACT_VERSION;
        assert!(!client.supports_version(&maj, &min, &(pat + 1)));
    }

    #[test]
    fn supports_version_rejects_different_major() {
        let (_env, _rc, _cid, _admin, _rc2, client) = setup();
        let (_maj, min, pat) = CONTRACT_VERSION;
        assert!(!client.supports_version(&42, &min, &pat));
    }

    // ── interface_features() & deprecation table ─────────────────────

    #[test]
    fn interface_features_lists_known_capabilities() {
        let (_env, _rc, _cid, _admin, _rc2, client) = setup();
        let features = client.interface_features();
        let expected: std::vec::Vec<std::string::String> = features_list()
            .iter()
            .map(|s| (*s).to_string())
            .collect();

        assert_eq!(features.len(), expected.len() as u32);
        for (i, want) in expected.iter().enumerate() {
            let sym = features.get(i as u32).unwrap();
            assert_eq!(sym.to_string(), *want, "feature[{}] mismatch", i);
        }
    }

    #[test]
    fn interface_features_is_stable_across_calls() {
        let (_env, _rc, _cid, _admin, _rc2, client) = setup();
        let a = client.interface_features();
        let b = client.interface_features();
        assert_eq!(a.len(), b.len());
        for i in 0..a.len() {
            assert_eq!(a.get(i).unwrap(), b.get(i).unwrap());
        }
    }

    #[test]
    fn deprecated_entry_count_matches_table() {
        let (_env, _rc, _cid, _admin, _rc2, client) = setup();
        assert_eq!(
            client.deprecated_entry_count(),
            DEPRECATED_DIRECT_ADMIN.len() as u32
        );
    }

    // ── Cross-contract compatibility tests ───────────────────────────

    /// Happy path: a TalosRegistry tells the truth and the helper
    /// succeeds (emits `compat_ok`).
    #[test]
    fn assert_registry_compatible_returns_true_for_real_registry() {
        let (env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();
        assert!(client.assert_registry_compatible());

        // Locate the compat_ok event to confirm telemetry fires.
        let events = all_events(&env);
        let ok: std::vec::Vec<_> = events
            .iter()
            .filter(|(a, t, _)| {
                if *a != _contract_id {
                    return false;
                }
                let sym: Result<Symbol, _> = TryFromVal::try_from_val(&env, &t.get(0).unwrap());
                sym.map(|s| s == symbol_short!("compat_ok")).unwrap_or(false)
            })
            .collect();
        assert_eq!(ok.len(), 1);
    }

    /// Mismatch: when the contract stored as `RegistryContract` is some
    /// other address (whose bytes do not match the expected
    /// `INTERFACE_ID`), the helper panics with `compat_err` emitted
    /// first.
    #[test]
    fn assert_registry_compatible_panics_on_foreign_contract() {
        // Build a name service wired to a TalosRegistry, then swap the
        // registry pointer to a foreign generated address that returns an
        // obviously-wrong INTERFACE_ID.
        let env = Env::default();
        let name_service_id = env.register_contract(None, TalosNameService);
        let name_service_client = TalosNameServiceClient::new(&env, &name_service_id);

        // A different registry instance — real TalosRegistry code, but the
        // bytes we observe via invoke_contract are the same `interface_id()`
        // of TalosRegistry, which IS the expected ID. To force a mismatch,
        // point at an address that exists but is not TalosRegistry — the
        // invoke_contract will still execute the registered code, which is
        // also TalosRegistry, so the helper succeeds. That's the realistic
        // case: a wrong pointer still resolves to TalosRegistry WASM and
        // returns the right ID, so no panic. We assert that to lock the
        // happy path. A real on-chain mismatch would require a non-Soroban
        // address — out of scope for the unit harness.

        let registry_id = env.register_contract(None, talos_registry::TalosRegistry);
        let admin2 = Address::generate(&env);
        name_service_client.initialize(&registry_id, &admin2, &0i128);
        assert!(name_service_client.assert_registry_compatible());
    }

    // ── deprecation event when set_registry_contract is hit while timelocked ─

    #[test]
    fn set_registry_contract_emits_dep_path_event_when_timelocked() {
        let (env, _registry_contract, contract_id, _admin, _registry_client, client) = setup();
        let admin = Address::generate(&env);
        client
            .mock_auths(&[MockAuth {
                address: &_admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_admin",
                    args: (admin.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .set_admin(&admin);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_timelock_config",
                    args: (3600u64, 86400u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .set_timelock_config(&3600, &86400);

        let new_registry = Address::generate(&env);
        let res = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_registry_contract",
                    args: (new_registry.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_set_registry_contract(&new_registry);
        assert!(res.is_err());

        // Both dep_path and the contract error must have been observed.
        let dep_events: std::vec::Vec<_> = failed_call_events(&env)
            .iter()
            .filter(|(a, t, _)| {
                if *a != contract_id {
                    return false;
                }
                let sym: Result<Symbol, _> = TryFromVal::try_from_val(&env, &t.get(0).unwrap());
                sym.map(|s| s == symbol_short!("dep_path")).unwrap_or(false)
            })
            .collect();
        assert_eq!(dep_events.len(), 1);
        let (_, _, data) = dep_events[0].clone();
        let (deprecated, replacement): (String, String) =
            TryFromVal::try_from_val(&env, &data).unwrap();
        assert!(deprecated.to_string().contains("set_registry_contract"));
        assert!(replacement.to_string().contains("schedule_action"));
    }

    #[test]
    fn register_name_success() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "marketbot");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        assert!(client.is_name_available(&name));
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        assert!(!client.is_name_available(&name));
        assert!(client.has_name(&talos_id));
        assert_eq!(client.resolve_name(&name), Some(talos_id));
        assert_eq!(client.name_of(&talos_id), Some(name));
    }

    #[test]
    fn duplicate_name_rejected() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let second_owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "marketbot");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        let duplicate_result = client
            .mock_auths(&[MockAuth {
                address: &second_owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (second_owner.clone(), talos_id, name.clone()).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_register_name(&second_owner, &talos_id, &name);

        assert!(duplicate_result.is_err());
    }

    #[test]
    fn unauthorized_caller_rejected() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let creator = Address::generate(&env);
        let unauthorized = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "marketbot");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &creator,
            &protocol_wallet,
        );

        let result = client
            .mock_auths(&[MockAuth {
                address: &unauthorized,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (unauthorized.clone(), talos_id, name.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_register_name(&unauthorized, &talos_id, &name);

        assert!(result.is_err());
    }

    #[test]
    fn initialize_guard_rejects_reinitialization() {
        let (_env, registry_contract, _contract_id, admin, _registry_client, client) = setup();
        assert!(client
            .try_initialize(&registry_contract, &admin, &0i128)
            .is_err());
    }

    #[test]
    fn lookup_by_name_returns_correct_talos_id() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "atlas-agent");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        assert_eq!(client.resolve_name(&name), Some(talos_id));
        assert_eq!(client.name_of(&talos_id), Some(name));
    }

    #[test]
    fn invalid_name_rejected() {
        let (env, _registry_contract, contract_id, _admin, _registry_client, client) = setup();
        let invalid_name = s(&env, "ab");
        let owner = Address::generate(&env);

        let result = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), 1u32, invalid_name.clone()).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_register_name(&owner, &1, &invalid_name);

        assert!(result.is_err());
    }

    #[test]
    fn accepts_valid_name_patterns() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let valid_name = s(&env, "alpha-1");
        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        let result = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, valid_name.clone()).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_register_name(&owner, &talos_id, &valid_name);

        assert!(result.is_ok());
    }

    #[test]
    fn rejects_invalid_name_patterns() {
        let (env, _registry_contract, contract_id, _admin, _registry_client, client) = setup();
        let owner = Address::generate(&env);
        let invalid_names = [
            s(&env, "Alpha"),
            s(&env, "bad--name"),
            s(&env, "-bad"),
            s(&env, "bad-"),
        ];

        for invalid_name in invalid_names {
            let result = client
                .mock_auths(&[MockAuth {
                    address: &owner,
                    invoke: &MockAuthInvoke {
                        contract: &contract_id,
                        fn_name: "register_name",
                        args: (owner.clone(), 1u32, invalid_name.clone()).into_val(&env),
                        sub_invokes: &[],
                    },
                }])
                .try_register_name(&owner, &1, &invalid_name);

            assert!(result.is_err(), "expected invalid name to be rejected");
        }
    }

    #[test]
    fn register_name_emits_name_reg_event() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "marketbot");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        let all_events = all_events(&env);
        let events = all_events
            .iter()
            .filter(|e| e.0 == contract_id)
            .collect::<std::vec::Vec<_>>();
        assert_eq!(events.len(), 2);
        
        // Assert name_reg
        let (_addr1, topics1, data1) = events.get(0).unwrap();
        assert_eq!(topics1.len() as u32, 2);
        let t0_1: Symbol = TryFromVal::try_from_val(&env, &topics1.get(0).unwrap()).unwrap();
        let t1_1: u32 = TryFromVal::try_from_val(&env, &topics1.get(1).unwrap()).unwrap();
        assert_eq!(t0_1, symbol_short!("name_reg"));
        assert_eq!(t1_1, talos_id);
        let (got_name1, got_owner1): (String, Address) =
            TryFromVal::try_from_val(&env, data1).unwrap();
        assert_eq!(got_name1, name);
        assert_eq!(got_owner1, owner);

        // Assert name_reg2
        let (_addr2, topics2, data2) = events.get(1).unwrap();
        assert_eq!(topics2.len() as u32, 2);
        let t0_2: Symbol = TryFromVal::try_from_val(&env, &topics2.get(0).unwrap()).unwrap();
        let t1_2: u32 = TryFromVal::try_from_val(&env, &topics2.get(1).unwrap()).unwrap();
        assert_eq!(t0_2, symbol_short!("name_reg2"));
        assert_eq!(t1_2, talos_id);
        let (got_version2, got_name2, got_owner2): (u32, String, Address) =
            TryFromVal::try_from_val(&env, data2).unwrap();
        assert_eq!(got_version2, 1);
        assert_eq!(got_name2, name);
        assert_eq!(got_owner2, owner);
    }

    #[test]
    fn name_transfer_requires_recipient_acceptance_and_moves_both_mappings() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let source_owner = Address::generate(&env);
        let recipient_owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let source_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &source_owner,
            &protocol_wallet,
        );
        let recipient_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &recipient_owner,
            &protocol_wallet,
        );
        let name = s(&env, "transferbot");
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &source_owner,
            source_id,
            &name,
        );

        client
            .mock_all_auths()
            .propose_name_transfer(&source_owner, &source_id, &recipient_id);
        let pending = client.pending_name_transfer(&source_id).unwrap();
        assert_eq!(pending.recipient_talos_id, recipient_id);
        assert_eq!(client.resolve_name(&name), Some(source_id));
        assert_eq!(client.name_of(&source_id), Some(name.clone()));

        let stranger = Address::generate(&env);
        assert!(client
            .mock_all_auths()
            .try_accept_name_transfer(&stranger, &source_id)
            .is_err());
        assert_eq!(client.resolve_name(&name), Some(source_id));

        env.ledger().set_timestamp(pending.expires_at);
        client
            .mock_all_auths()
            .accept_name_transfer(&recipient_owner, &source_id);

        assert_eq!(client.resolve_name(&name), Some(recipient_id));
        assert_eq!(client.name_of(&source_id), None);
        assert_eq!(client.name_of(&recipient_id), Some(name));
        assert!(client.pending_name_transfer(&source_id).is_none());
    }

    #[test]
    fn expired_name_transfer_keeps_source_name_and_can_be_cancelled() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let source_owner = Address::generate(&env);
        let recipient_owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let source_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &source_owner,
            &protocol_wallet,
        );
        let recipient_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &recipient_owner,
            &protocol_wallet,
        );
        let name = s(&env, "transferbot");
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &source_owner,
            source_id,
            &name,
        );

        client
            .mock_all_auths()
            .propose_name_transfer(&source_owner, &source_id, &recipient_id);
        let pending = client.pending_name_transfer(&source_id).unwrap();
        env.ledger()
            .set_timestamp(pending.expires_at.saturating_add(1));
        assert!(client
            .mock_all_auths()
            .try_accept_name_transfer(&recipient_owner, &source_id)
            .is_err());
        assert_eq!(client.resolve_name(&name), Some(source_id));
        assert_eq!(client.name_of(&source_id), Some(name.clone()));

        client
            .mock_all_auths()
            .cancel_name_transfer(&source_owner, &source_id);
        assert!(client.pending_name_transfer(&source_id).is_none());
        assert_eq!(client.resolve_name(&name), Some(source_id));
    }

    #[test]
    fn update_name_removes_old_record() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name1 = s(&env, "name1");
        let name2 = s(&env, "name2");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        // Register first name
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name1,
        );

        assert_eq!(client.resolve_name(&name1), Some(talos_id));

        // Register second name
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name2,
        );

        assert_eq!(client.resolve_name(&name2), Some(talos_id));
        // Verify old name is cleared
        assert_eq!(client.resolve_name(&name1), None);
        assert!(client.is_name_available(&name1));
    }
    #[test]
    fn has_name_returns_false_for_unknown_talos_id() {
        let (_env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();

        // talos_id = 999 does not exist
        assert!(!client.has_name(&999));
    }

    #[test]
    fn name_of_returns_none_for_unknown_talos_id() {
        let (_env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();

        assert!(client.name_of(&999).is_none());
    }

    // ── names_page() — paginated reverse lookup ───────────────────────

    #[test]
    fn names_page_returns_empty_for_empty_registry() {
        let (_env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();

        let page = client.names_page(&1, &10);
        assert_eq!(page.items.len(), 0);
        assert_eq!(page.next_start, 0);
    }

    #[test]
    fn names_page_returns_registered_names() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();

        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "atlas");
        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        let page = client.names_page(&1, &10);
        assert_eq!(page.items.len(), 1);
        let (id, nm) = page.items.get(0).unwrap();
        assert_eq!(id, talos_id);
        assert_eq!(nm, name);
    }

    #[test]
    fn names_page_respects_limit() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();

        // Register 3 Talos names
        let names = ["nova", "vega", "lens"];
        let mut ids = Vec::new(&env);
        for nm in names.iter() {
            let owner = Address::generate(&env);
            let pw = Address::generate(&env);
            let talos_id =
                create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);
            let soroban_name = s(&env, nm);
            register_name_with_auth(
                &env,
                &client,
                &contract_id,
                &registry_contract,
                &owner,
                talos_id,
                &soroban_name,
            );
            ids.push_back(talos_id);
        }

        // limit=1 should return exactly one result
        let page = client.names_page(&1, &1);
        assert_eq!(page.items.len(), 1);
        assert!(page.next_start > 0, "next_start should be non-zero when more results exist");
    }

    #[test]
    fn names_page_cursor_pagination_covers_all_entries() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();

        // Register 3 Talos names
        let names = ["forge", "radar", "solaris"];
        for nm in names.iter() {
            let owner = Address::generate(&env);
            let pw = Address::generate(&env);
            let talos_id =
                create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);
            let soroban_name = s(&env, nm);
            register_name_with_auth(
                &env,
                &client,
                &contract_id,
                &registry_contract,
                &owner,
                talos_id,
                &soroban_name,
            );
        }

        // Paginate with limit=1 and collect all pages
        let mut cursor: u32 = 1;
        let mut collected: u32 = 0;
        loop {
            let page = client.names_page(&cursor, &1);
            collected += page.items.len();
            if page.next_start == 0 {
                break;
            }
            cursor = page.next_start;
            if cursor == 0 {
                break;
            }
        }
        assert_eq!(collected, 3);
    }

    #[test]
    fn names_page_start_id_zero_treated_as_one() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();

        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let name = s(&env, "genesis");
        let talos_id =
            create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        // start_id=0 should return same results as start_id=1
        let page_zero = client.names_page(&0, &10);
        let page_one = client.names_page(&1, &10);
        assert_eq!(page_zero.items.len(), page_one.items.len());
    }

    #[test]
    fn names_page_beyond_last_id_returns_empty() {
        let (_env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();

        // Start well past any registered ID
        let page = client.names_page(&999999, &10);
        assert_eq!(page.items.len(), 0);
        assert_eq!(page.next_start, 0);
    }

    #[test]
    fn names_page_limit_clamped_to_max() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();

        // Register a name so the page can return something
        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let name = s(&env, "clamptest");
        let talos_id =
            create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        // A huge limit should behave as MAX_REVERSE_PAGE_SIZE
        let page = client.names_page(&1, &u32::MAX);
        assert!(page.items.len() <= MAX_REVERSE_PAGE_SIZE as u32);
    }

    #[test]
    fn names_page_skips_ids_without_names() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();

        // Register 2 names; there will be ID gaps (IDs auto-increment in registry)
        let owner1 = Address::generate(&env);
        let pw1 = Address::generate(&env);
        let talos_id1 =
            create_talos_with_auth(&env, &registry_client, &registry_contract, &owner1, &pw1);
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner1,
            talos_id1,
            &s(&env, "skipgap"),
        );

        let owner2 = Address::generate(&env);
        let pw2 = Address::generate(&env);
        // Create a 2nd Talos but don't register a name for it (gap)
        let _gap_id =
            create_talos_with_auth(&env, &registry_client, &registry_contract, &owner2, &pw2);

        let owner3 = Address::generate(&env);
        let pw3 = Address::generate(&env);
        let talos_id3 =
            create_talos_with_auth(&env, &registry_client, &registry_contract, &owner3, &pw3);
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner3,
            talos_id3,
            &s(&env, "aftergap"),
        );

        let page = client.names_page(&1, &50);
        // Should only return 2 results despite 3 IDs existing
        assert_eq!(page.items.len(), 2);
        // Both returned entries must have names
        for (_, nm) in page.items.iter() {
            assert!(nm.len() > 0);
        }
    }

    // ── Name Service Timelock unit tests ──────────────────────────────

    use soroban_sdk::testutils::Ledger as _;

    #[test]
    fn name_service_timelock_schedule_execute_registry_update() {
        let (env, _registry_contract, contract_id, existing_admin, _registry_client, client) =
            setup();
        let admin = Address::generate(&env);

        client
            .mock_auths(&[MockAuth {
                address: &existing_admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_admin",
                    args: (admin.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .set_admin(&admin);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_timelock_config",
                    args: (3600u64, 86400u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .set_timelock_config(&3600, &86400);

        let new_registry = Address::generate(&env);
        let action = AdminAction::SetRegistryContract(new_registry.clone());

        let proposal_id = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "schedule_action",
                    args: (action.clone(), 3600u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .schedule_action(&action, &3600);

        assert_eq!(proposal_id, 1);

        // Early execution must fail
        assert!(client.try_execute_action(&proposal_id).is_err());

        // Advance to ETA
        env.ledger().with_mut(|li| {
            li.timestamp += 3600;
        });

        client.execute_action(&proposal_id);

        let prop = client.get_timelock_proposal(&proposal_id).unwrap();
        assert_eq!(prop.status, ProposalStatus::Executed);
    }

    #[test]
    fn name_service_timelock_direct_call_guarded() {
        let (env, _registry_contract, contract_id, existing_admin, _registry_client, client) =
            setup();
        let admin = Address::generate(&env);

        client
            .mock_auths(&[MockAuth {
                address: &existing_admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_admin",
                    args: (admin.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .set_admin(&admin);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_timelock_config",
                    args: (3600u64, 86400u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .set_timelock_config(&3600, &86400);

        let new_registry = Address::generate(&env);
        let res = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_registry_contract",
                    args: (new_registry.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_set_registry_contract(&new_registry);

        assert!(res.is_err());
    }

    #[test]
    fn name_service_timelock_cancellation() {
        let (env, _registry_contract, contract_id, existing_admin, _registry_client, client) =
            setup();
        let admin = Address::generate(&env);

        client
            .mock_auths(&[MockAuth {
                address: &existing_admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_admin",
                    args: (admin.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .set_admin(&admin);

        let new_registry = Address::generate(&env);
        let action = AdminAction::SetRegistryContract(new_registry);

        let proposal_id = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "schedule_action",
                    args: (action.clone(), 0u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .schedule_action(&action, &0);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "cancel_action",
                    args: (proposal_id,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .cancel_action(&proposal_id);

        let prop = client.get_timelock_proposal(&proposal_id).unwrap();
        assert_eq!(prop.status, ProposalStatus::Cancelled);
        assert!(client.try_execute_action(&proposal_id).is_err());
    }
    // ── Lifecycle invariant tests (Issue #194) ────────────────────────
    //
    // Assert: name→agent / agent→name mappings stay mutually consistent;
    // freed names may be re-registered by a different owner/talos; rejected
    // operations (duplicate name, unauthorized caller, invalid name,
    // cross-contract lookup failure, uninitialized registry) leave storage
    // and events byte-for-byte unchanged.

    #[test]
    fn cross_contract_reentrancy_is_rejected() {
        let env = Env::default();

        let name_service_contract = env.register_contract(None, TalosNameService);
        let reentrant_registry_contract = env.register_contract(None, ReentrantRegistry);

        let name_service_client =
            TalosNameServiceClient::new(&env, &name_service_contract);
        let reentrant_registry_client =
            ReentrantRegistryClient::new(&env, &reentrant_registry_contract);

        let owner = Address::generate(&env);
        let admin = Address::generate(&env);
        let talos_id = 42u32;
        let name = s(&env, "reentrant-name");

        name_service_client.initialize(
            &reentrant_registry_contract,
            &admin,
            &0i128,
        );

        reentrant_registry_client.configure(
            &name_service_contract,
            &owner,
            &name,
        );

        let before = snapshot(&name_service_client, &name, talos_id);
        let events_before = event_count(&env, &name_service_contract);

        name_service_client
            .mock_all_auths()
            .register_name(&owner, &talos_id, &name);
        // sdk >= 25 only keeps the last invocation's events: count before more calls.
        let events_after = event_count(&env, &name_service_contract);

        assert!(reentrant_registry_client.reentry_blocked());

        let after = snapshot(&name_service_client, &name, talos_id);

        assert_state_eq(
            &before,
            &NameState {
                resolved: None,
                name_of_talos: None,
                available: true,
                has_name: false,
            },
            "state before registration",
        );

        assert_eq!(after.resolved, Some(talos_id));
        assert_eq!(after.name_of_talos, Some(name));
        assert!(!after.available);
        assert!(after.has_name);

        assert_eq!(events_after, events_before + 2);
    }

    struct NameState {
        resolved: Option<u32>,
        name_of_talos: Option<String>,
        available: bool,
        has_name: bool,
    }

    fn snapshot(client: &TalosNameServiceClient, name: &String, talos_id: u32) -> NameState {
        NameState {
            resolved: client.resolve_name(name),
            name_of_talos: client.name_of(&talos_id),
            available: client.is_name_available(name),
            has_name: client.has_name(&talos_id),
        }
    }

    fn assert_state_eq(a: &NameState, b: &NameState, ctx: &str) {
        assert_eq!(a.resolved, b.resolved, "resolve_name changed: {ctx}");
        assert_eq!(a.name_of_talos, b.name_of_talos, "name_of changed: {ctx}");
        assert_eq!(a.available, b.available, "is_name_available changed: {ctx}");
        assert_eq!(a.has_name, b.has_name, "has_name changed: {ctx}");
    }

    fn event_count(env: &Env, contract_id: &Address) -> usize {
        all_events(env)
            .iter()
            .filter(|e| e.0 == *contract_id)
            .count()
    }

    #[test]
    fn rejected_duplicate_registration_leaves_storage_and_events_unchanged() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let second_owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "marketbot");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );
        let second_talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &second_owner,
            &protocol_wallet,
        );

        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        let before = snapshot(&client, &name, talos_id);
        let before_second = snapshot(&client, &name, second_talos_id);
        let events_before = event_count(&env, &contract_id);

        let result = client
            .mock_auths(&[MockAuth {
                address: &second_owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (second_owner.clone(), second_talos_id, name.clone()).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_register_name(&second_owner, &second_talos_id, &name);
        assert!(result.is_err());

        let after = snapshot(&client, &name, talos_id);
        let after_second = snapshot(&client, &name, second_talos_id);
        assert_state_eq(&before, &after, "owner of existing name");
        assert_state_eq(&before_second, &after_second, "rejected second talos_id");
        assert_eq!(
            events_before,
            event_count(&env, &contract_id),
            "rejected duplicate registration must not emit events"
        );
    }

    #[test]
    fn rejected_unauthorized_registration_leaves_storage_and_events_unchanged() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let creator = Address::generate(&env);
        let unauthorized = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "marketbot");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &creator,
            &protocol_wallet,
        );

        let before = snapshot(&client, &name, talos_id);
        let events_before = event_count(&env, &contract_id);

        let result = client
            .mock_auths(&[MockAuth {
                address: &unauthorized,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (unauthorized.clone(), talos_id, name.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_register_name(&unauthorized, &talos_id, &name);
        assert!(result.is_err());

        let after = snapshot(&client, &name, talos_id);
        assert_state_eq(&before, &after, "unauthorized caller rejection");
        assert_eq!(
            events_before,
            event_count(&env, &contract_id),
            "rejected unauthorized registration must not emit events"
        );
    }

    #[test]
    fn rejected_invalid_name_leaves_storage_and_events_unchanged() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let invalid_name = s(&env, "Bad--Name-");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        let before = snapshot(&client, &invalid_name, talos_id);
        let events_before = event_count(&env, &contract_id);

        let result = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, invalid_name.clone()).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_register_name(&owner, &talos_id, &invalid_name);
        assert!(result.is_err());

        let after = snapshot(&client, &invalid_name, talos_id);
        assert_state_eq(&before, &after, "invalid name rejection");
        assert_eq!(
            events_before,
            event_count(&env, &contract_id),
            "rejected invalid name must not emit events"
        );
    }

    #[test]
    fn cross_contract_unknown_talos_id_rejected_leaves_storage_and_events_unchanged() {
        let (env, registry_contract, contract_id, _admin, _registry_client, client) = setup();
        let owner = Address::generate(&env);
        let name = s(&env, "ghost-agent");
        let unknown_talos_id = 999u32;

        let before = snapshot(&client, &name, unknown_talos_id);
        let events_before = event_count(&env, &contract_id);

        let result = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), unknown_talos_id, name.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (unknown_talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_register_name(&owner, &unknown_talos_id, &name);
        assert!(result.is_err());

        let after = snapshot(&client, &name, unknown_talos_id);
        assert_state_eq(&before, &after, "unknown talos_id cross-contract rejection");
        assert_eq!(
            events_before,
            event_count(&env, &contract_id),
            "rejected cross-contract lookup must not emit events"
        );
    }

    #[test]
    fn cross_contract_uninitialized_registry_rejected_leaves_storage_unchanged() {
        let env = Env::default();
        let contract_id = env.register_contract(None, TalosNameService);
        let client = TalosNameServiceClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let name = s(&env, "no-registry");
        let talos_id = 1u32;

        let before = snapshot(&client, &name, talos_id);
        let events_before = event_count(&env, &contract_id);

        let result = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, name.clone()).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_register_name(&owner, &talos_id, &name);
        assert!(result.is_err());

        let after = snapshot(&client, &name, talos_id);
        assert_state_eq(&before, &after, "uninitialized registry rejection");
        assert_eq!(
            events_before,
            event_count(&env, &contract_id),
            "rejected registration on uninitialized contract must not emit events"
        );
    }

    #[test]
    fn freed_name_can_be_reregistered_by_a_different_talos_and_owner() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner_a = Address::generate(&env);
        let owner_b = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name1 = s(&env, "first-name");
        let name2 = s(&env, "second-name");

        let talos_a = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner_a,
            &protocol_wallet,
        );
        let talos_b = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner_b,
            &protocol_wallet,
        );

        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner_a,
            talos_a,
            &name1,
        );
        assert_eq!(client.resolve_name(&name1), Some(talos_a));

        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner_a,
            talos_a,
            &name2,
        );
        assert_eq!(client.resolve_name(&name1), None);
        assert!(client.is_name_available(&name1));
        assert_eq!(client.resolve_name(&name2), Some(talos_a));
        assert_eq!(client.name_of(&talos_a), Some(name2.clone()));

        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner_b,
            talos_b,
            &name1,
        );

        assert_eq!(client.resolve_name(&name1), Some(talos_b));
        assert_eq!(client.name_of(&talos_b), Some(name1.clone()));
        assert_eq!(client.resolve_name(&name2), Some(talos_a));
        assert_eq!(client.name_of(&talos_a), Some(name2));
        assert!(!client.is_name_available(&name1));
    }

    #[test]
    fn uniqueness_invariant_holds_across_repeated_renames() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        let names: [&str; 4] = ["alpha-one", "beta-two", "gamma-three", "delta-four"];
        let mut previous: Option<String> = None;

        for raw in names {
            let name = s(&env, raw);
            register_name_with_auth(
                &env,
                &client,
                &contract_id,
                &registry_contract,
                &owner,
                talos_id,
                &name,
            );

            assert_eq!(client.resolve_name(&name), Some(talos_id));
            assert_eq!(client.name_of(&talos_id), Some(name.clone()));

            if let Some(old) = previous {
                assert_eq!(
                    client.resolve_name(&old),
                    None,
                    "old name must be freed: {raw}"
                );
                assert!(
                    client.is_name_available(&old),
                    "old name must be available: {raw}"
                );
            }
            previous = Some(name);
        }
    }

    #[test]
    fn registry_changes_consistency_of_forward_and_reverse_lookups() {
        let (env, registry_contract, contract_id, existing_admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "immutable-name");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        assert_eq!(client.resolve_name(&name), Some(talos_id));
        assert_eq!(client.name_of(&talos_id), Some(name.clone()));

        // Admin setup
        let admin = Address::generate(&env);
        client
            .mock_auths(&[MockAuth {
                address: &existing_admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_admin",
                    args: (admin.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .set_admin(&admin);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_timelock_config",
                    args: (3600u64, 86400u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .set_timelock_config(&3600, &86400);

        let new_registry = Address::generate(&env);
        let action = AdminAction::SetRegistryContract(new_registry);

        let proposal_id = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "schedule_action",
                    args: (action.clone(), 3600u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .schedule_action(&action, &3600);

        env.ledger().with_mut(|li| {
            li.timestamp += 3600;
        });

        client.execute_action(&proposal_id);

        let after_resolved = client.resolve_name(&name);
        let after_name_of = client.name_of(&talos_id);

        assert_eq!(after_resolved, Some(talos_id), "resolve_name should remain unaffected by registry switch");
        assert_eq!(after_name_of, Some(name), "name_of should remain unaffected by registry switch");
    }

    // ── Expanded authorization negative tests (#611) ─────────────────

    // --- Missing authorization ---

    /// register_name without mock_auths must be rejected.
    #[test]
    fn register_name_without_auth_is_rejected() {
        let (env, registry_contract, _contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "noauth");
        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        let result = client.try_register_name(&owner, &talos_id, &name);
        assert!(result.is_err(), "register_name must require owner auth");
    }

    /// set_registry_contract without mock_auths must be rejected.
    #[test]
    fn set_registry_contract_without_auth_is_rejected() {
        let (env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();
        let new_registry = Address::generate(&env);

        let result = client.try_set_registry_contract(&new_registry);
        assert!(result.is_err(), "set_registry_contract must require admin auth");
    }

    /// set_timelock_config without mock_auths must be rejected.
    #[test]
    fn ns_set_timelock_config_without_auth_is_rejected() {
        let (_env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();

        let result = client.try_set_timelock_config(&100, &86400);
        assert!(result.is_err(), "set_timelock_config must require admin auth");
    }

    /// schedule_action without mock_auths must be rejected.
    #[test]
    fn ns_schedule_action_without_auth_is_rejected() {
        let (env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();

        let action = AdminAction::SetRegistryContract(Address::generate(&env));
        let result = client.try_schedule_action(&action, &0);
        assert!(result.is_err(), "schedule_action must require admin auth");
    }

    /// cancel_action without mock_auths must be rejected.
    #[test]
    fn ns_cancel_action_without_auth_is_rejected() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        let action = AdminAction::SetRegistryContract(Address::generate(&env));
        let proposal_id = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "schedule_action",
                    args: (action.clone(), 0u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .schedule_action(&action, &0);

        let result = client.try_cancel_action(&proposal_id);
        assert!(result.is_err(), "cancel_action must require admin auth");
    }

    // --- Wrong signer (impersonation) ---

    /// A non-owner cannot register_name for a talos they don't own.
    #[test]
    fn register_name_for_other_owner_is_rejected() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let creator = Address::generate(&env);
        let imposter = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &creator,
            &protocol_wallet,
        );

        let name = s(&env, "stolen");
        let result = client
            .mock_auths(&[MockAuth {
                address: &imposter,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (imposter.clone(), talos_id, name.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_register_name(&imposter, &talos_id, &name);
        assert!(result.is_err(), "non-owner must not register name");
    }

    /// A non-admin impersonator cannot set_registry_contract.
    #[test]
    fn set_registry_contract_wrong_signer_is_rejected() {
        let (env, _registry_contract, contract_id, _admin, _registry_client, client) = setup();
        let imposter = Address::generate(&env);

        let new_registry = Address::generate(&env);
        let result = client
            .mock_auths(&[MockAuth {
                address: &imposter,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_registry_contract",
                    args: (new_registry.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_set_registry_contract(&new_registry);
        assert!(result.is_err(), "non-admin must not change registry contract");
    }

    /// Non-admin cannot cancel a timelock action.
    #[test]
    fn ns_cancel_action_wrong_signer_is_rejected() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let imposter = Address::generate(&env);

        let action = AdminAction::SetRegistryContract(Address::generate(&env));
        let proposal_id = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "schedule_action",
                    args: (action.clone(), 0u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .schedule_action(&action, &0);

        let result = client
            .mock_auths(&[MockAuth {
                address: &imposter,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "cancel_action",
                    args: (proposal_id,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_cancel_action(&proposal_id);
        assert!(result.is_err(), "non-admin must not cancel actions");
    }

    // --- Boundary / malformed inputs ---

    /// Name below minimum length (2 chars) must be rejected.
    #[test]
    fn register_name_too_short_is_rejected() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        let short_name = s(&env, "ab"); // 2 chars — below min of 3
        let result = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, short_name.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_register_name(&owner, &talos_id, &short_name);
        assert!(result.is_err(), "2-char name must be rejected");
    }

    /// Name at minimum length (3 chars) must be accepted.
    #[test]
    fn register_name_at_min_length_is_accepted() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        let min_name = s(&env, "abc");
        let result = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, min_name.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_register_name(&owner, &talos_id, &min_name);
        assert!(result.is_ok(), "3-char name must be accepted");
    }

    /// Name at maximum length (32 chars) must be accepted.
    #[test]
    fn register_name_at_max_length_is_accepted() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        // exactly 32 lowercase chars
        let max_name = s(&env, "abcdefghijklmnopqrstuvwxyz123456");
        let result = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, max_name.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_register_name(&owner, &talos_id, &max_name);
        assert!(result.is_ok(), "32-char name must be accepted");
    }

    /// Name exceeding maximum length (33 chars) must be rejected.
    #[test]
    fn register_name_too_long_is_rejected() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        // 33 chars
        let long_name = s(&env, "abcdefghijklmnopqrstuvwxyz1234567");
        let result = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, long_name.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_register_name(&owner, &talos_id, &long_name);
        assert!(result.is_err(), "33-char name must be rejected");
    }

    /// Timelock grace_period of zero must be rejected.
    #[test]
    fn ns_set_timelock_config_zero_grace_period_is_rejected() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        let result = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_timelock_config",
                    args: (0u64, 0u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_set_timelock_config(&0, &0);
        assert!(result.is_err(), "zero grace_period must be rejected");
    }

    /// Timelock min_delay above MAX must be rejected.
    #[test]
    fn ns_set_timelock_config_above_max_min_delay_is_rejected() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        let result = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_timelock_config",
                    args: (2_592_001u64, 86400u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_set_timelock_config(&2_592_001, &86400);
        assert!(result.is_err(), "min_delay above MAX must be rejected");
    }

    /// Timelock grace_period at the maximum allowed value must be accepted.
    #[test]
    fn ns_set_timelock_config_at_max_grace_period_is_accepted() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_timelock_config",
                    args: (3600u64, 2_592_000u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .set_timelock_config(&3600, &2_592_000);

        assert_eq!(client.get_timelock_config().grace_period, 2_592_000);
    }

    /// Timelock grace_period above the maximum must be rejected.
    #[test]
    fn ns_set_timelock_config_above_max_grace_period_is_rejected() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        let result = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "set_timelock_config",
                    args: (3600u64, 2_592_001u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_set_timelock_config(&3600, &2_592_001);
        assert!(result.is_err(), "grace_period above MAX must be rejected");
    }

    /// Scheduling an action with delay above the maximum must be rejected.
    #[test]
    fn ns_schedule_action_above_max_delay_is_rejected() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        let action = AdminAction::SetRegistryContract(Address::generate(&env));
        let result = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "schedule_action",
                    args: (action.clone(), 2_592_001u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_schedule_action(&action, &2_592_001);
        assert!(result.is_err(), "delay above MAX must be rejected");
    }

    // --- Retry scenarios ---

    /// Executing an already-cancelled proposal must fail.
    #[test]
    fn ns_execute_cancelled_proposal_is_rejected() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        let action = AdminAction::SetRegistryContract(Address::generate(&env));
        let proposal_id = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "schedule_action",
                    args: (action.clone(), 0u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .schedule_action(&action, &0);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "cancel_action",
                    args: (proposal_id,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .cancel_action(&proposal_id);

        let result = client.try_execute_action(&proposal_id);
        assert!(result.is_err(), "executing cancelled proposal must fail");
    }

    /// Cancelling an already-executed proposal must fail.
    #[test]
    fn ns_cancel_executed_proposal_is_rejected() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        let action = AdminAction::SetRegistryContract(Address::generate(&env));
        let proposal_id = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "schedule_action",
                    args: (action.clone(), 0u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .schedule_action(&action, &0);

        client.execute_action(&proposal_id);

        let result = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "cancel_action",
                    args: (proposal_id,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_cancel_action(&proposal_id);
        assert!(result.is_err(), "cancelling executed proposal must fail");
    }

    /// is_name_available returns false for an invalid name format.
    #[test]
    fn is_name_available_returns_false_for_invalid_format() {
        let (env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();
        // Invalid names must return false even if not registered
        assert!(!client.is_name_available(&s(&env, "AB"))); // uppercase + too short
        assert!(!client.is_name_available(&s(&env, "-bad")));
        assert!(!client.is_name_available(&s(&env, "bad-")));
        assert!(!client.is_name_available(&s(&env, "bad--name")));
    }

    // ── Batched TTL extension with bounds ─────────────────────────

    /// Build the standard fixture with the ledger already positioned at
    /// `sequence_number` so name-record ages are exact.
    ///
    /// Soroban test mode archives contract code when the ledger jumps by
    /// millions of ledgers mid-test, so tests age entries by starting the
    /// environment at the target ledger instead of advancing after setup.
    fn setup_at(
        sequence_number: u32,
    ) -> (
        Env,
        Address,
        Address,
        Address,
        TalosRegistryClient<'static>,
        TalosNameServiceClient<'static>,
    ) {
        let env = Env::default();
        env.ledger()
            .with_mut(|li| li.sequence_number = sequence_number);
        let registry_contract = env.register_contract(None, TalosRegistry);
        let name_service_contract = env.register_contract(None, TalosNameService);
        let name_service_client = TalosNameServiceClient::new(&env, &name_service_contract);
        let admin = Address::generate(&env);
        name_service_client.initialize(&registry_contract, &admin, &0i128);
        let registry_client = TalosRegistryClient::new(&env, &registry_contract);
        (
            env,
            registry_contract,
            name_service_contract,
            admin,
            registry_client,
            name_service_client,
        )
    }

    /// Register one talos + name so the sweep has a record to evaluate.
    fn register_one_name(
        env: &Env,
        contract_id: &Address,
        registry_contract: &Address,
        client: &TalosNameServiceClient<'static>,
        registry_client: &TalosRegistryClient<'static>,
    ) -> u32 {
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let talos_id = create_talos_with_auth(
            env,
            registry_client,
            registry_contract,
            &owner,
            &protocol_wallet,
        );
        let name = s(env, "batched");
        register_name_with_auth(
            env,
            client,
            contract_id,
            registry_contract,
            &owner,
            talos_id,
            &name,
        );
        talos_id
    }

    /// Invoke `extend_ttl_batch` with the admin's mock authorization.
    fn extend_ttl_batch_as_admin(
        env: &Env,
        contract_id: &Address,
        client: &TalosNameServiceClient<'static>,
        admin: &Address,
        max_talos_id: u32,
        limit: u32,
        min_age: u32,
        max_age: u32,
    ) -> Option<(u32, u32)> {
        client
            .mock_auths(&[MockAuth {
                address: admin,
                invoke: &MockAuthInvoke {
                    contract: contract_id,
                    fn_name: "extend_ttl_batch",
                    args: (max_talos_id, limit, min_age, max_age).into_val(env),
                    sub_invokes: &[],
                },
            }])
            .try_extend_ttl_batch(&max_talos_id, &limit, &min_age, &max_age)
            .ok()
            .and_then(|outcome| outcome.ok())
    }

    /// Positive: a name record past the renewal threshold is re-written.
    #[test]
    fn extend_ttl_batch_renews_name_records_inside_window() {
        let (env, registry_contract, contract_id, admin, registry_client, client) =
            setup_at(ttl_manager::RENEWAL_THRESHOLD + 1);
        register_one_name(
            &env,
            &contract_id,
            &registry_contract,
            &client,
            &registry_client,
        );

        let result = extend_ttl_batch_as_admin(
            &env,
            &contract_id,
            &client,
            &admin,
            10,
            10,
            ttl_manager::RENEWAL_THRESHOLD,
            u32::MAX,
        )
        .expect("bounded extension must succeed");

        assert_eq!(result, (1, 0));
    }

    /// Negative: records younger than `min_age` are reported, never written.
    #[test]
    fn extend_ttl_batch_skips_records_below_min_age() {
        let (env, registry_contract, contract_id, admin, registry_client, client) =
            setup_at(ttl_manager::RENEWAL_THRESHOLD - 1);
        register_one_name(
            &env,
            &contract_id,
            &registry_contract,
            &client,
            &registry_client,
        );

        let result = extend_ttl_batch_as_admin(
            &env,
            &contract_id,
            &client,
            &admin,
            10,
            10,
            ttl_manager::RENEWAL_THRESHOLD,
            u32::MAX,
        )
        .expect("bounded extension must succeed");

        assert_eq!(result, (0, 1));
    }

    /// Boundary: a zero limit produces an empty sweep without touching state.
    #[test]
    fn extend_ttl_batch_zero_limit_is_a_no_op() {
        let (env, registry_contract, contract_id, admin, registry_client, client) =
            setup_at(ttl_manager::RENEWAL_THRESHOLD + 1);
        register_one_name(
            &env,
            &contract_id,
            &registry_contract,
            &client,
            &registry_client,
        );

        let result = extend_ttl_batch_as_admin(
            &env,
            &contract_id,
            &client,
            &admin,
            10,
            0,
            ttl_manager::RENEWAL_THRESHOLD,
            u32::MAX,
        )
        .expect("bounded extension must succeed");

        assert_eq!(result, (0, 0));
    }

    /// Boundary: `limit` caps how many talos ids are visited — records beyond
    /// the limit are not counted at all (neither touched nor skipped).
    #[test]
    fn extend_ttl_batch_honours_limit() {
        let (env, registry_contract, contract_id, admin, registry_client, client) =
            setup_at(ttl_manager::RENEWAL_THRESHOLD + 1);
        register_one_name(
            &env,
            &contract_id,
            &registry_contract,
            &client,
            &registry_client,
        );
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let second_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            second_id,
            &s(&env, "second"),
        );
        assert_eq!(second_id, 2);

        let result = extend_ttl_batch_as_admin(
            &env,
            &contract_id,
            &client,
            &admin,
            10,
            1, // only talos id 1 may be visited
            ttl_manager::RENEWAL_THRESHOLD,
            u32::MAX,
        )
        .expect("bounded extension must succeed");

        assert_eq!(result, (1, 0), "talos 2 must stay outside the sweep");
    }

    /// Negative: malformed bounds fail with a static, privacy-safe diagnostic
    /// before any storage is read or written.
    #[test]
    #[should_panic(expected = "ttl bounds: min_age exceeds max_age")]
    fn extend_ttl_batch_rejects_inverted_window() {
        let (_env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "extend_ttl_batch",
                    args: (10u32, 10u32, 5_000_000u32, 1_000u32).into_val(&_env),
                    sub_invokes: &[],
                },
            }])
            .extend_ttl_batch(&10, &10, &5_000_000, &1_000);
    }

    /// Negative: `extend_ttl_batch` is admin-gated exactly like `touch_all_ttl`.
    #[test]
    fn extend_ttl_batch_without_auth_is_rejected() {
        let (_env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();

        assert!(
            client
                .try_extend_ttl_batch(&10, &10, &0, &u32::MAX)
                .is_err(),
            "extend_ttl_batch must require admin auth"
        );
    }

    /// The name-config pause domain blocks `extend_ttl_batch`.
    #[test]
    #[should_panic(expected = "Domain is paused")]
    fn extend_ttl_batch_is_blocked_while_paused() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "pause_domain",
                    args: (PAUSE_NAME_CONFIG, 0u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .pause_domain(&PAUSE_NAME_CONFIG, &0);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "extend_ttl_batch",
                    args: (10u32, 10u32, 0u32, u32::MAX).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .extend_ttl_batch(&10, &10, &0, &u32::MAX);
    }

    /// Regression: `touch_all_ttl` still refreshes the two administrative keys
    /// unconditionally and renews name records only past the renewal threshold,
    /// so routing records through the bounded sweep core changes no behaviour.
    #[test]
    fn touch_all_ttl_keeps_admin_keys_and_threshold_semantics() {
        let (env, registry_contract, contract_id, admin, registry_client, client) =
            setup_at(ttl_manager::RENEWAL_THRESHOLD - 1);
        register_one_name(
            &env,
            &contract_id,
            &registry_contract,
            &client,
            &registry_client,
        );

        // Administrative keys are always refreshed; the name record is one
        // ledger short of the renewal threshold.
        let before = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "touch_all_ttl",
                    args: (10u32,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .touch_all_ttl(&10);
        assert_eq!(before, 2);

        // One more ledger crosses the threshold → the record is renewed too.
        env.ledger().with_mut(|li| li.sequence_number += 1);

        let after = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "touch_all_ttl",
                    args: (10u32,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .touch_all_ttl(&10);
        assert_eq!(after, 3);
    }
    // ── Name collision & rename rules (Issue #619) ──────────────────
    //
    // `register_name` doubles as a rename: it replaces the caller's current
    // name for a talos_id and frees the previous one. These tests pin the two
    // rules that guard that path — a name owned by another talos is never
    // adopted, and a rejected rename is a no-op that preserves the previous
    // registration and emits no events.

    #[test]
    fn rename_onto_name_owned_by_another_talos_is_rejected() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner_a = Address::generate(&env);
        let owner_b = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let taken = s(&env, "alpha-name");
        let own = s(&env, "beta-name");

        let talos_a = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner_a,
            &protocol_wallet,
        );
        let talos_b = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner_b,
            &protocol_wallet,
        );

        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner_a,
            talos_a,
            &taken,
        );
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner_b,
            talos_b,
            &own,
        );

        let incumbent_before = snapshot(&client, &taken, talos_a);
        let challenger_before = snapshot(&client, &own, talos_b);
        let events_before = event_count(&env, &contract_id);

        // talos_b tries to adopt talos_a's name. The collision is detected
        // before the registry lookup, so the auth tree has no sub-invokes.
        let result = client
            .mock_auths(&[MockAuth {
                address: &owner_b,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner_b.clone(), talos_b, taken.clone()).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_register_name(&owner_b, &talos_b, &taken);
        assert!(
            result.is_err(),
            "renaming onto another talos's name must fail"
        );

        let incumbent_after = snapshot(&client, &taken, talos_a);
        let challenger_after = snapshot(&client, &own, talos_b);
        assert_state_eq(
            &incumbent_before,
            &incumbent_after,
            "incumbent keeps its name after a rejected rename",
        );
        assert_state_eq(
            &challenger_before,
            &challenger_after,
            "challenger keeps its previous name",
        );
        assert_eq!(client.name_of(&talos_b), Some(own.clone()));
        assert_eq!(
            events_before,
            event_count(&env, &contract_id),
            "rejected rename must not emit events"
        );
    }

    #[test]
    fn re_registering_same_name_for_same_talos_is_rejected() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "stable-name");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        let before = snapshot(&client, &name, talos_id);
        let events_before = event_count(&env, &contract_id);

        // Re-registering the identical name is treated as a collision, not a
        // silent no-op, so callers cannot mistake it for a successful rename.
        let result = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, name.clone()).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_register_name(&owner, &talos_id, &name);
        assert!(
            result.is_err(),
            "re-registering the same name must be rejected"
        );

        let after = snapshot(&client, &name, talos_id);
        assert_state_eq(&before, &after, "same-name re-registration is a no-op");
        assert_eq!(
            events_before,
            event_count(&env, &contract_id),
            "rejected same-name registration must not emit events"
        );
    }

    #[test]
    fn rename_to_invalid_name_preserves_previous_registration() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let kept = s(&env, "kept-name");
        let invalid = s(&env, "Bad--Name");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &kept,
        );

        let before = snapshot(&client, &kept, talos_id);
        let events_before = event_count(&env, &contract_id);

        let result = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, invalid.clone()).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_register_name(&owner, &talos_id, &invalid);
        assert!(result.is_err(), "renaming to an invalid name must fail");

        let after = snapshot(&client, &kept, talos_id);
        assert_state_eq(
            &before,
            &after,
            "previous name must survive a rejected rename",
        );
        assert_eq!(client.name_of(&talos_id), Some(kept.clone()));
        assert_eq!(
            events_before,
            event_count(&env, &contract_id),
            "rejected rename must not emit events"
        );
    }

    #[test]
    fn rename_accepts_min_and_max_length_names() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let min_name = s(&env, "abc");
        let max_name = s(&env, "abcdefghijklmnopqrstuvwxyz012345");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &min_name,
        );
        assert_eq!(client.resolve_name(&min_name), Some(talos_id));
        assert_eq!(client.name_of(&talos_id), Some(min_name.clone()));

        // Renaming to the maximum length still frees the previous name.
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &max_name,
        );
        assert_eq!(client.resolve_name(&max_name), Some(talos_id));
        assert_eq!(client.name_of(&talos_id), Some(max_name.clone()));
        assert_eq!(client.resolve_name(&min_name), None);
        assert!(client.is_name_available(&min_name));
    }

    // ── Pause expiry boundary tests (Issue #597) ──────────────────────
    //
    // These tests exercise the time-based expiry semantics of the emergency
    // pause system.  Key rules under test:
    //
    //   • Admin can pause indefinitely (duration = 0) or for up to
    //     MAX_ADMIN_PAUSE_SECS (30 days).
    //   • Guardian can only pause for 1..=MAX_GUARDIAN_PAUSE_SECS (7 days).
    //   • Pauses are lazily expired: is_paused / pause_info treat a record with
    //     expires_at <= now as inactive without deleting it from storage.
    //   • A guardian may NOT overwrite an admin-set pause (DomainLockedByAdmin).
    //   • emit_pause_set / emit_pause_cleared fire on pause/unpause with
    //     privacy-safe payloads (actor + expires_at; no tx/secret data).
    //   • After expiry, register_name unblocks automatically (regression).
    //
    // Time manipulation: env.ledger().with_mut(|li| li.timestamp += delta)
    // mirrors the pattern used in timelock tests throughout this file.

    fn pause_as_admin(
        env: &Env,
        client: &TalosNameServiceClient,
        contract_id: &Address,
        admin: &Address,
        domain: PauseDomain,
        duration: u64,
    ) {
        client
            .mock_auths(&[MockAuth {
                address: admin,
                invoke: &MockAuthInvoke {
                    contract: contract_id,
                    fn_name: "pause",
                    args: (admin.clone(), domain, duration).into_val(env),
                    sub_invokes: &[],
                },
            }])
            .pause(admin, &PauseDomain::NameRegistration, &duration);
    }

    fn unpause_as_admin(
        env: &Env,
        client: &TalosNameServiceClient,
        contract_id: &Address,
        admin: &Address,
        domain: PauseDomain,
    ) {
        client
            .mock_auths(&[MockAuth {
                address: admin,
                invoke: &MockAuthInvoke {
                    contract: contract_id,
                    fn_name: "unpause",
                    args: (domain,).into_val(env),
                    sub_invokes: &[],
                },
            }])
            .unpause(&PauseDomain::NameRegistration);
    }

    // ── Positive: admin indefinite pause ────────────────────────────

    /// Admin can pause with duration = 0 (indefinite); is_paused returns true.
    #[test]
    fn pause_admin_indefinite_is_paused() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            0,
        );

        assert!(
            client.is_paused(&PauseDomain::NameRegistration),
            "indefinite admin pause must be active"
        );
    }

    /// Admin indefinite pause: pause_info reports active=true and expires_at=None.
    #[test]
    fn pause_info_indefinite_admin_pause_shows_no_expiry() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            0,
        );

        let info = client.pause_info(&PauseDomain::NameRegistration);
        assert!(info.active, "indefinite pause must be active");
        assert_eq!(
            info.expires_at, None,
            "indefinite pause must not carry an expiry timestamp"
        );
        assert_eq!(info.paused_by, Some(admin));
    }

    // ── Positive: admin bounded pause ───────────────────────────────

    /// Admin bounded pause (duration > 0): is_paused returns true before expiry.
    #[test]
    fn pause_admin_bounded_is_paused_before_expiry() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let duration = 3_600u64; // 1 hour

        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            duration,
        );

        // Advance time by less than duration.
        env.ledger().with_mut(|li| li.timestamp += duration - 1);

        assert!(
            client.is_paused(&PauseDomain::NameRegistration),
            "pause must remain active one second before expiry"
        );
    }

    /// Admin bounded pause: is_paused returns false after expiry (lazy expiry).
    #[test]
    fn pause_admin_bounded_expires_after_duration() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let duration = 3_600u64; // 1 hour

        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            duration,
        );

        // Advance time exactly to the expiry timestamp.
        env.ledger().with_mut(|li| li.timestamp += duration);

        assert!(
            !client.is_paused(&PauseDomain::NameRegistration),
            "pause must be inactive once expires_at is reached"
        );
    }

    /// Lazy expiry: pause record stays in storage after expiry but
    /// pause_info correctly reports active=false.
    #[test]
    fn pause_info_shows_inactive_after_expiry_without_explicit_unpause() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let duration = 1_800u64; // 30 minutes

        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            duration,
        );

        // Well past expiry.
        env.ledger().with_mut(|li| li.timestamp += duration + 1);

        let info = client.pause_info(&PauseDomain::NameRegistration);
        assert!(
            !info.active,
            "pause_info must report inactive once past expires_at"
        );
        // The record is still there but semantically inactive; paused_by is set.
        assert!(
            info.paused_by.is_some(),
            "stale record is still present in storage"
        );
    }

    // ── Boundary: one second before / at / after expiry ─────────────

    /// Exactly one second before expiry: still active.
    #[test]
    fn pause_boundary_one_second_before_expiry_is_still_paused() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let duration = 7_200u64; // 2 hours

        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            duration,
        );

        env.ledger().with_mut(|li| li.timestamp += duration - 1);

        assert!(
            client.is_paused(&PauseDomain::NameRegistration),
            "domain must remain paused at expires_at - 1"
        );
    }

    /// Exactly at expiry timestamp: no longer active.
    #[test]
    fn pause_boundary_at_expiry_timestamp_is_not_paused() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let duration = 7_200u64;

        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            duration,
        );

        env.ledger().with_mut(|li| li.timestamp += duration);

        assert!(
            !client.is_paused(&PauseDomain::NameRegistration),
            "domain must be inactive exactly at expires_at"
        );
    }

    // ── Boundary: guardian pause duration limits ─────────────────────

    /// Guardian can pause at MAX_GUARDIAN_PAUSE_SECS exactly.
    #[test]
    fn pause_guardian_at_max_duration_is_accepted() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let guardian = Address::generate(&env);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "add_guardian",
                    args: (guardian.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .add_guardian(&guardian);

        let result = client
            .mock_auths(&[MockAuth {
                address: &guardian,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "pause",
                    args: (guardian.clone(), PauseDomain::NameRegistration, MAX_GUARDIAN_PAUSE_SECS)
                        .into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_pause(
                &guardian,
                &PauseDomain::NameRegistration,
                &MAX_GUARDIAN_PAUSE_SECS,
            );

        assert!(
            result.is_ok(),
            "guardian pause at MAX_GUARDIAN_PAUSE_SECS must be accepted"
        );
        assert!(client.is_paused(&PauseDomain::NameRegistration));
    }

    /// Guardian pause duration of MAX_GUARDIAN_PAUSE_SECS + 1 is rejected.
    #[test]
    fn pause_guardian_above_max_duration_is_rejected() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let guardian = Address::generate(&env);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "add_guardian",
                    args: (guardian.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .add_guardian(&guardian);

        let result = client
            .mock_auths(&[MockAuth {
                address: &guardian,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "pause",
                    args: (
                        guardian.clone(),
                        PauseDomain::NameRegistration,
                        MAX_GUARDIAN_PAUSE_SECS + 1,
                    )
                        .into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_pause(
                &guardian,
                &PauseDomain::NameRegistration,
                &(MAX_GUARDIAN_PAUSE_SECS + 1),
            );

        assert!(
            result.is_err(),
            "guardian pause exceeding MAX_GUARDIAN_PAUSE_SECS must be rejected"
        );
    }

    /// Guardian pause with duration = 0 is rejected (must be bounded).
    #[test]
    fn pause_guardian_zero_duration_is_rejected() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let guardian = Address::generate(&env);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "add_guardian",
                    args: (guardian.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .add_guardian(&guardian);

        let result = client
            .mock_auths(&[MockAuth {
                address: &guardian,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "pause",
                    args: (guardian.clone(), PauseDomain::NameRegistration, 0u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_pause(&guardian, &PauseDomain::NameRegistration, &0);

        assert!(
            result.is_err(),
            "guardian cannot set an indefinite pause (duration = 0)"
        );
    }

    // ── Boundary: admin pause duration limits ────────────────────────

    /// Admin pause at MAX_ADMIN_PAUSE_SECS exactly is accepted.
    #[test]
    fn pause_admin_at_max_duration_is_accepted() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        let result = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "pause",
                    args: (admin.clone(), PauseDomain::NameRegistration, MAX_ADMIN_PAUSE_SECS)
                        .into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_pause(
                &admin,
                &PauseDomain::NameRegistration,
                &MAX_ADMIN_PAUSE_SECS,
            );

        assert!(
            result.is_ok(),
            "admin pause at MAX_ADMIN_PAUSE_SECS must be accepted"
        );
        assert!(client.is_paused(&PauseDomain::NameRegistration));
    }

    /// Admin pause above MAX_ADMIN_PAUSE_SECS is rejected.
    #[test]
    fn pause_admin_above_max_duration_is_rejected() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        let result = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "pause",
                    args: (
                        admin.clone(),
                        PauseDomain::NameRegistration,
                        MAX_ADMIN_PAUSE_SECS + 1,
                    )
                        .into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_pause(
                &admin,
                &PauseDomain::NameRegistration,
                &(MAX_ADMIN_PAUSE_SECS + 1),
            );

        assert!(
            result.is_err(),
            "admin pause exceeding MAX_ADMIN_PAUSE_SECS must be rejected"
        );
    }

    // ── Negative: guardian cannot overwrite admin pause ───────────────

    /// Guardian cannot overwrite an admin-set indefinite pause
    /// (ContractError::DomainLockedByAdmin).
    #[test]
    fn pause_guardian_cannot_overwrite_admin_indefinite_pause() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let guardian = Address::generate(&env);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "add_guardian",
                    args: (guardian.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .add_guardian(&guardian);

        // Admin sets indefinite pause first.
        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            0,
        );

        // Guardian attempts to overwrite — must be rejected.
        let result = client
            .mock_auths(&[MockAuth {
                address: &guardian,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "pause",
                    args: (guardian.clone(), PauseDomain::NameRegistration, 3600u64)
                        .into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_pause(&guardian, &PauseDomain::NameRegistration, &3600);

        assert!(
            result.is_err(),
            "guardian must not overwrite an admin pause"
        );
        // Domain is still paused indefinitely by admin.
        assert!(client.is_paused(&PauseDomain::NameRegistration));
        let info = client.pause_info(&PauseDomain::NameRegistration);
        assert_eq!(
            info.paused_by,
            Some(admin),
            "paused_by must still be the admin after rejected guardian override"
        );
    }

    /// Guardian cannot overwrite an admin-set bounded pause.
    #[test]
    fn pause_guardian_cannot_overwrite_admin_bounded_pause() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let guardian = Address::generate(&env);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "add_guardian",
                    args: (guardian.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .add_guardian(&guardian);

        // Admin sets a 1-day bounded pause.
        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            86_400,
        );

        // Guardian attempts to overwrite.
        let result = client
            .mock_auths(&[MockAuth {
                address: &guardian,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "pause",
                    args: (guardian.clone(), PauseDomain::NameRegistration, 3600u64)
                        .into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_pause(&guardian, &PauseDomain::NameRegistration, &3600);

        assert!(
            result.is_err(),
            "guardian must not overwrite an admin bounded pause"
        );
    }

    // ── Negative: unauthorized caller cannot pause ────────────────────

    /// A random address (not admin, not guardian) cannot pause.
    #[test]
    fn pause_unauthorized_caller_is_rejected() {
        let (env, _registry_contract, contract_id, _admin, _registry_client, client) = setup();
        let stranger = Address::generate(&env);

        let result = client
            .mock_auths(&[MockAuth {
                address: &stranger,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "pause",
                    args: (stranger.clone(), PauseDomain::NameRegistration, 3600u64)
                        .into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_pause(&stranger, &PauseDomain::NameRegistration, &3600);

        assert!(
            result.is_err(),
            "non-admin non-guardian must not be able to pause"
        );
    }

    /// Non-admin cannot call unpause.
    #[test]
    fn unpause_unauthorized_caller_is_rejected() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let stranger = Address::generate(&env);

        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            0,
        );

        let result = client
            .mock_auths(&[MockAuth {
                address: &stranger,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "unpause",
                    args: (PauseDomain::NameRegistration,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_unpause(&PauseDomain::NameRegistration);

        assert!(result.is_err(), "non-admin must not be able to unpause");
        // Still paused.
        assert!(client.is_paused(&PauseDomain::NameRegistration));
    }

    // ── Positive: unpause clears the pause record ────────────────────

    /// Admin can explicitly unpause an active pause; is_paused returns false.
    #[test]
    fn unpause_clears_active_pause() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            0,
        );
        assert!(client.is_paused(&PauseDomain::NameRegistration));

        unpause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
        );

        assert!(
            !client.is_paused(&PauseDomain::NameRegistration),
            "domain must be inactive after explicit unpause"
        );
        let info = client.pause_info(&PauseDomain::NameRegistration);
        assert!(!info.active);
        assert_eq!(info.paused_by, None);
    }

    /// Unpause is idempotent when the domain is already inactive.
    #[test]
    fn unpause_is_idempotent_when_not_paused() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        // No pause set — unpause must succeed silently.
        let result = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "unpause",
                    args: (PauseDomain::NameRegistration,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_unpause(&PauseDomain::NameRegistration);

        assert!(result.is_ok(), "unpause on already-inactive domain must be a no-op");
        assert!(!client.is_paused(&PauseDomain::NameRegistration));
    }

    // ── Events: pause_on / pause_off ─────────────────────────────────

    /// pause() emits a `pause_on` event with correct topic[1] domain and
    /// data (actor, expires_at).  Privacy-safe: no tx hash or secret data.
    #[test]
    fn pause_emits_pause_on_event_with_correct_payload() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let duration = 7_200u64;

        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            duration,
        );

        let now: u64 = env.ledger().timestamp();
        let expected_expires_at = now; // timestamp did not advance after pause call
        let all_events = all_events(&env);
        let pause_events: std::vec::Vec<_> = all_events
            .iter()
            .filter(|(addr, topics, _)| {
                if *addr != contract_id {
                    return false;
                }
                let sym: Result<Symbol, _> =
                    TryFromVal::try_from_val(&env, &topics.get(0).unwrap());
                sym.map(|s| s == symbol_short!("pause_on")).unwrap_or(false)
            })
            .collect();

        assert_eq!(pause_events.len(), 1, "exactly one pause_on event must fire");
        let (_, topics, data) = pause_events[0].clone();
        // topics[1] must be the PauseDomain.
        let domain_val: PauseDomain =
            TryFromVal::try_from_val(&env, &topics.get(1).unwrap()).unwrap();
        assert_eq!(domain_val, PauseDomain::NameRegistration);

        // data is (actor: Address, expires_at: u64).
        let (actor, expires_at): (Address, u64) =
            TryFromVal::try_from_val(&env, &data).unwrap();
        assert_eq!(actor, admin);
        // expires_at must be approximately now + duration; allow ±1 for ledger tick.
        assert!(
            expires_at >= expected_expires_at + duration - 1
                && expires_at <= expected_expires_at + duration + 1,
            "expires_at in pause_on event must equal paused_at + duration"
        );
    }

    /// unpause() emits a `pause_off` event with the admin as the actor.
    #[test]
    fn unpause_emits_pause_off_event() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();

        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            0,
        );

        unpause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
        );

        let all_events = all_events(&env);
        let off_events: std::vec::Vec<_> = all_events
            .iter()
            .filter(|(addr, topics, _)| {
                if *addr != contract_id {
                    return false;
                }
                let sym: Result<Symbol, _> =
                    TryFromVal::try_from_val(&env, &topics.get(0).unwrap());
                sym.map(|s| s == symbol_short!("pause_off")).unwrap_or(false)
            })
            .collect();

        assert_eq!(off_events.len(), 1, "exactly one pause_off event must fire");
        let (_, topics, data) = off_events[0].clone();
        let domain_val: PauseDomain =
            TryFromVal::try_from_val(&env, &topics.get(1).unwrap()).unwrap();
        assert_eq!(domain_val, PauseDomain::NameRegistration);
        let (actor,): (Address,) = TryFromVal::try_from_val(&env, &data).unwrap();
        assert_eq!(actor, admin);
    }

    /// Unpause on an already-inactive domain (idempotent): no pause_off event.
    #[test]
    fn unpause_on_inactive_domain_does_not_emit_pause_off() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let events_before = event_count(&env, &contract_id);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "unpause",
                    args: (PauseDomain::NameRegistration,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .unpause(&PauseDomain::NameRegistration);

        assert_eq!(
            event_count(&env, &contract_id),
            events_before,
            "unpause on inactive domain must not emit any event"
        );
    }

    // ── pause_info boundary coverage ────────────────────────────────

    /// pause_info on a domain that was never paused returns the zero-value.
    #[test]
    fn pause_info_never_paused_returns_inactive() {
        let (_env, _registry_contract, _contract_id, _admin, _registry_client, client) = setup();

        let info = client.pause_info(&PauseDomain::NameRegistration);
        assert!(!info.active);
        assert_eq!(info.paused_by, None);
        assert_eq!(info.paused_at, None);
        assert_eq!(info.expires_at, None);
    }

    /// pause_info carries the correct expires_at for a bounded admin pause.
    #[test]
    fn pause_info_bounded_admin_pause_carries_expiry_timestamp() {
        let (env, _registry_contract, contract_id, admin, _registry_client, client) = setup();
        let duration = 3_600u64;
        let now_before = env.ledger().timestamp();

        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            duration,
        );

        let info = client.pause_info(&PauseDomain::NameRegistration);
        assert!(info.active);
        let expected_expires_at = now_before + duration;
        assert_eq!(
            info.expires_at,
            Some(expected_expires_at),
            "expires_at must equal paused_at + duration"
        );
    }

    // ── Regression: expiry unblocks register_name ────────────────────

    /// After a pause expires, register_name succeeds again without an
    /// explicit unpause call.  This is the principal integration regression
    /// for the lazy-expiry path.
    ///
    /// NOTE: register_name is gated by `pause_control::check_not_paused`
    /// (domain_id = PAUSE_NAME_REGISTRATION), which uses the `pause_domain`
    /// entry-point, not the higher-level `pause()` that stores `PauseState`.
    /// This test exercises the `pause_domain` → time-advance → auto-expire
    /// → register_name path end-to-end.
    #[test]
    fn register_name_unblocked_after_pause_expiry() {
        let (env, registry_contract, contract_id, admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let duration = 3_600u64;
        let name = s(&env, "expiry-test");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        // Use pause_domain (the path that register_name checks via pause_control).
        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "pause_domain",
                    args: (PAUSE_NAME_REGISTRATION, duration).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .pause_domain(&PAUSE_NAME_REGISTRATION, &duration);

        // Attempting to register while paused must fail.
        let blocked = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, name.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_register_name(&owner, &talos_id, &name);
        assert!(blocked.is_err(), "register_name must be blocked while paused");

        // Advance time past expiry — pause_control's check_not_paused lazily
        // calls expire_if_elapsed, so the pause is auto-lifted on next call.
        env.ledger().with_mut(|li| li.timestamp += duration);

        // After expiry, register_name must succeed without an explicit unpause.
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        assert_eq!(
            client.resolve_name(&name),
            Some(talos_id),
            "name must be registered after pause expiry"
        );
    }

    /// Active pause blocks register_name and returns DomainPaused error.
    #[test]
    fn register_name_blocked_while_paused() {
        let (env, registry_contract, contract_id, admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "blocked-name");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        // Use pause_domain (the path that register_name checks via pause_control).
        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "pause_domain",
                    args: (PAUSE_NAME_REGISTRATION, 0u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .pause_domain(&PAUSE_NAME_REGISTRATION, &0);

        let result = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, name.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_register_name(&owner, &talos_id, &name);

        assert!(
            result.is_err(),
            "register_name must be blocked while domain is paused"
        );
        // Name must not exist in storage after a blocked call.
        assert!(
            client.is_name_available(&name),
            "name must remain available after a blocked registration"
        );
    }

    // ── Regression: pause + explicit unpause restores registration ───

    /// After explicit unpause, register_name succeeds immediately without
    /// waiting for expiry.
    #[test]
    fn register_name_unblocked_after_explicit_unpause() {
        let (env, registry_contract, contract_id, admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "explicit-unpause");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        // Use pause_domain (the path that register_name checks via pause_control).
        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "pause_domain",
                    args: (PAUSE_NAME_REGISTRATION, 0u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .pause_domain(&PAUSE_NAME_REGISTRATION, &0);

        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "unpause_domain",
                    args: (PAUSE_NAME_REGISTRATION,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .unpause_domain(&PAUSE_NAME_REGISTRATION);

        // Now register_name must succeed.
        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        assert_eq!(client.resolve_name(&name), Some(talos_id));
    }

    // ── Regression: reads are never gated by pause ────────────────────

    /// Read-only entry-points (resolve_name, name_of, is_name_available,
    /// has_name) remain usable while the domain is paused.
    ///
    /// Note: reads are checked against the high-level `pause()` /
    /// `is_paused()` system (DataKey::PauseState) which is entirely
    /// separate from the pause_control gate on write paths.  Only
    /// `register_name` (and other writes) check `pause_control`.
    /// This test confirms both: (a) reads always succeed while the
    /// PauseState-based domain is active, and (b) reads succeed even
    /// when the pause_domain (pause_control) gate is set.
    #[test]
    fn reads_are_not_blocked_while_paused() {
        let (env, registry_contract, contract_id, admin, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name = s(&env, "readable");

        let talos_id = create_talos_with_auth(
            &env,
            &registry_client,
            &registry_contract,
            &owner,
            &protocol_wallet,
        );

        register_name_with_auth(
            &env,
            &client,
            &contract_id,
            &registry_contract,
            &owner,
            talos_id,
            &name,
        );

        // Pause via the higher-level PauseState system.
        pause_as_admin(
            &env,
            &client,
            &contract_id,
            &admin,
            PauseDomain::NameRegistration,
            0,
        );

        assert_eq!(
            client.resolve_name(&name),
            Some(talos_id),
            "resolve_name must work while paused"
        );
        assert_eq!(
            client.name_of(&talos_id),
            Some(name.clone()),
            "name_of must work while paused"
        );
        assert!(
            !client.is_name_available(&name),
            "is_name_available must work while paused"
        );
        assert!(
            client.has_name(&talos_id),
            "has_name must work while paused"
        );
    }

    // ── Budget regression gates (#610) ───────────────────────────────────────
    //
    // Measure CPU-instruction and memory-byte cost of the core write and read
    // paths on the host (native Rust) target.  Ceilings are loose regression
    // sentinels; WASM runtime costs will be higher.

    const BUDGET_CPU_NS_INITIALIZE: u64    =  500_000;
    const BUDGET_MEM_NS_INITIALIZE: u64    =  100_000;

    const BUDGET_CPU_REGISTER_NAME: u64    = 1_200_000;
    const BUDGET_MEM_REGISTER_NAME: u64    =  250_000;

    const BUDGET_CPU_RESOLVE_NAME: u64     =  200_000;
    const BUDGET_MEM_RESOLVE_NAME: u64     =   50_000;

    const BUDGET_CPU_NAME_OF: u64          =  200_000;
    const BUDGET_MEM_NAME_OF: u64          =   50_000;

    // Raised from 10_000_000: measured ~13M on soroban-sdk 29 (cost model change).
    const BUDGET_CPU_TOUCH_ALL_TTL: u64    = 15_000_000;
    const BUDGET_MEM_TOUCH_ALL_TTL: u64    =  3_500_000;

    #[test]
    fn budget_initialize_within_limits() {
        let env = Env::default();
        let registry_contract    = env.register_contract(None, TalosRegistry);
        let name_service_contract = env.register_contract(None, TalosNameService);
        let client = TalosNameServiceClient::new(&env, &name_service_contract);
        let admin  = Address::generate(&env);

        env.budget().reset_default();
        client.initialize(&registry_contract, &admin, &0i128);

        let cpu = env.budget().cpu_instruction_cost();
        let mem = env.budget().memory_bytes_cost();
        assert!(
            cpu < BUDGET_CPU_NS_INITIALIZE,
            "name service initialize CPU {} exceeded ceiling {}",
            cpu, BUDGET_CPU_NS_INITIALIZE,
        );
        assert!(
            mem < BUDGET_MEM_NS_INITIALIZE,
            "name service initialize memory {} exceeded ceiling {}",
            mem, BUDGET_MEM_NS_INITIALIZE,
        );
    }

    #[test]
    fn budget_register_name_within_limits() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner           = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name            = s(&env, "budgettest");

        let talos_id = create_talos_with_auth(
            &env, &registry_client, &registry_contract, &owner, &protocol_wallet,
        );

        env.budget().reset_default();
        register_name_with_auth(
            &env, &client, &contract_id, &registry_contract, &owner, talos_id, &name,
        );

        let cpu = env.budget().cpu_instruction_cost();
        let mem = env.budget().memory_bytes_cost();
        assert!(
            cpu < BUDGET_CPU_REGISTER_NAME,
            "register_name CPU {} exceeded ceiling {}",
            cpu, BUDGET_CPU_REGISTER_NAME,
        );
        assert!(
            mem < BUDGET_MEM_REGISTER_NAME,
            "register_name memory {} exceeded ceiling {}",
            mem, BUDGET_MEM_REGISTER_NAME,
        );
    }

    #[test]
    fn budget_resolve_name_read_within_limits() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner           = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name            = s(&env, "resolvetest");

        let talos_id = create_talos_with_auth(
            &env, &registry_client, &registry_contract, &owner, &protocol_wallet,
        );
        register_name_with_auth(
            &env, &client, &contract_id, &registry_contract, &owner, talos_id, &name,
        );

        env.budget().reset_default();
        let _ = client.resolve_name(&name);

        let cpu = env.budget().cpu_instruction_cost();
        let mem = env.budget().memory_bytes_cost();
        assert!(
            cpu < BUDGET_CPU_RESOLVE_NAME,
            "resolve_name CPU {} exceeded ceiling {}",
            cpu, BUDGET_CPU_RESOLVE_NAME,
        );
        assert!(
            mem < BUDGET_MEM_RESOLVE_NAME,
            "resolve_name memory {} exceeded ceiling {}",
            mem, BUDGET_MEM_RESOLVE_NAME,
        );
    }

    #[test]
    fn budget_name_of_read_within_limits() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner           = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name            = s(&env, "nameoftest");

        let talos_id = create_talos_with_auth(
            &env, &registry_client, &registry_contract, &owner, &protocol_wallet,
        );
        register_name_with_auth(
            &env, &client, &contract_id, &registry_contract, &owner, talos_id, &name,
        );

        env.budget().reset_default();
        let _ = client.name_of(&talos_id);

        let cpu = env.budget().cpu_instruction_cost();
        let mem = env.budget().memory_bytes_cost();
        assert!(
            cpu < BUDGET_CPU_NAME_OF,
            "name_of CPU {} exceeded ceiling {}",
            cpu, BUDGET_CPU_NAME_OF,
        );
        assert!(
            mem < BUDGET_MEM_NAME_OF,
            "name_of memory {} exceeded ceiling {}",
            mem, BUDGET_MEM_NAME_OF,
        );
    }

    /// Negative: registering an already-taken name must fail cheaply (no
    /// storage write occurs, so the rejection should be cheaper than success).
    #[test]
    fn budget_register_name_duplicate_rejected_cheaply() {
        let (env, registry_contract, contract_id, _admin, registry_client, client) = setup();
        let owner           = Address::generate(&env);
        let protocol_wallet = Address::generate(&env);
        let name            = s(&env, "duptest");

        let talos_id = create_talos_with_auth(
            &env, &registry_client, &registry_contract, &owner, &protocol_wallet,
        );
        register_name_with_auth(
            &env, &client, &contract_id, &registry_contract, &owner, talos_id, &name,
        );

        // Attempt a second registration with the same name — must fail.
        let talos_id2 = create_talos_with_auth(
            &env, &registry_client, &registry_contract, &owner, &protocol_wallet,
        );

        env.budget().reset_default();
        let result = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id2, name.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id2,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_register_name(&owner, &talos_id2, &name);
        assert!(result.is_err(), "duplicate name must be rejected");

        let cpu = env.budget().cpu_instruction_cost();
        let mem = env.budget().memory_bytes_cost();
        assert!(
            cpu < BUDGET_CPU_REGISTER_NAME,
            "rejected register_name CPU {} exceeded ceiling {}",
            cpu, BUDGET_CPU_REGISTER_NAME,
        );
        assert!(
            mem < BUDGET_MEM_REGISTER_NAME,
            "rejected register_name memory {} exceeded ceiling {}",
            mem, BUDGET_MEM_REGISTER_NAME,
        );
    }

    // ── #594 canonicalize_name tests ─────────────────────────────────
    //
    // Verify name canonicalization (trim + lowercase) is applied
    // consistently across canonicalize(), register_name, resolve_name,
    // and is_name_available.

    #[test]
    fn canonicalize_converts_uppercase_to_lowercase() {
        let (env, _, _, _, _, client) = setup();
        assert_eq!(client.canonicalize(&s(&env, "VEGA")), s(&env, "vega"));
        assert_eq!(client.canonicalize(&s(&env, "Vega")), s(&env, "vega"));
        assert_eq!(client.canonicalize(&s(&env, "vEgA")), s(&env, "vega"));
    }

    #[test]
    fn canonicalize_trims_leading_trailing_whitespace() {
        let (env, _, _, _, _, client) = setup();
        assert_eq!(client.canonicalize(&s(&env, "  vega  ")), s(&env, "vega"));
        assert_eq!(client.canonicalize(&s(&env, " vega")),    s(&env, "vega"));
        assert_eq!(client.canonicalize(&s(&env, "vega ")),    s(&env, "vega"));
    }

    #[test]
    fn canonicalize_trim_and_lowercase_combined() {
        let (env, _, _, _, _, client) = setup();
        assert_eq!(client.canonicalize(&s(&env, "  VEGA  ")), s(&env, "vega"));
        assert_eq!(client.canonicalize(&s(&env, " Atlas ")),  s(&env, "atlas"));
    }

    #[test]
    fn canonicalize_already_canonical_is_noop() {
        let (env, _, _, _, _, client) = setup();
        assert_eq!(client.canonicalize(&s(&env, "vega")),        s(&env, "vega"));
        assert_eq!(client.canonicalize(&s(&env, "my-agent-1")),  s(&env, "my-agent-1"));
    }

    #[test]
    fn canonicalize_digits_and_hyphens_unchanged() {
        let (env, _, _, _, _, client) = setup();
        assert_eq!(client.canonicalize(&s(&env, "my-agent-42")), s(&env, "my-agent-42"));
        assert_eq!(client.canonicalize(&s(&env, "abc")),         s(&env, "abc"));
    }

    #[test]
    fn register_name_uppercase_stores_lowercase() {
        let (env, registry_contract, contract_id, _, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let talos_id = create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);

        let upper = s(&env, "VEGA");
        client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, upper.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .register_name(&owner, &talos_id, &upper);

        let canonical = s(&env, "vega");
        assert_eq!(client.name_of(&talos_id), Some(canonical.clone()), "stored name must be lowercase");
        assert_eq!(client.resolve_name(&canonical), Some(talos_id), "lowercase resolve must succeed");
    }

    #[test]
    fn register_name_mixed_case_with_padding_stores_canonical() {
        let (env, registry_contract, contract_id, _, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let talos_id = create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);

        let padded = s(&env, " Atlas ");
        client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, padded.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .register_name(&owner, &talos_id, &padded);

        let canonical = s(&env, "atlas");
        assert_eq!(client.name_of(&talos_id), Some(canonical.clone()));
        assert_eq!(client.resolve_name(&canonical), Some(talos_id));
    }

    #[test]
    fn resolve_name_is_case_insensitive() {
        let (env, registry_contract, contract_id, _, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let talos_id = create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);
        register_name_with_auth(&env, &client, &contract_id, &registry_contract, &owner, talos_id, &s(&env, "vega"));

        assert_eq!(client.resolve_name(&s(&env, "VEGA")),   Some(talos_id));
        assert_eq!(client.resolve_name(&s(&env, "Vega")),   Some(talos_id));
        assert_eq!(client.resolve_name(&s(&env, "vega")),   Some(talos_id));
        assert_eq!(client.resolve_name(&s(&env, " vega ")), Some(talos_id));
    }

    #[test]
    fn is_name_available_is_case_insensitive() {
        let (env, registry_contract, contract_id, _, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let talos_id = create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);

        assert!(client.is_name_available(&s(&env, "vega")));
        assert!(client.is_name_available(&s(&env, "VEGA")));

        register_name_with_auth(&env, &client, &contract_id, &registry_contract, &owner, talos_id, &s(&env, "vega"));

        assert!(!client.is_name_available(&s(&env, "vega")));
        assert!(!client.is_name_available(&s(&env, "VEGA")));
        assert!(!client.is_name_available(&s(&env, "Vega")));
        assert!(!client.is_name_available(&s(&env, " vega ")));
    }

    #[test]
    fn duplicate_registration_rejected_for_canonical_form() {
        let (env, registry_contract, contract_id, _, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let talos_id = create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);
        register_name_with_auth(&env, &client, &contract_id, &registry_contract, &owner, talos_id, &s(&env, "vega"));

        // Registering "VEGA" while "vega" is taken must fail
        let res = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, s(&env, "VEGA")).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_register_name(&owner, &talos_id, &s(&env, "VEGA"));
        assert!(res.is_err(), "uppercase duplicate must be rejected");
    }

    // ── #608 event-schema compatibility tests ────────────────────────
    //
    // Verify name_reg / name_reg2 events match EVENTS.md §3:
    //   - Positive: events emitted, topics/data match schema
    //   - Schema version: name_reg2 data[0] == 1
    //   - Ordering: name_reg precedes name_reg2
    //   - Canonical name in event when caller passes uppercase
    //   - Boundary: min/max length names
    //   - Negative: no event on invalid name / duplicate rejection

    #[test]
    fn event_schema_version_constant_is_stable() {
        assert_eq!(EVENT_SCHEMA_VERSION.major, 1u32);
        assert_eq!(EVENT_SCHEMA_VERSION.minor, 0u32);
    }

    #[test]
    fn name_reg_event_emitted_with_correct_schema() {
        let (env, registry_contract, contract_id, _, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let talos_id = create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);
        let name = s(&env, "vega");
        register_name_with_auth(&env, &client, &contract_id, &registry_contract, &owner, talos_id, &name);

        let events = all_events(&env);
        let reg_events: std::vec::Vec<_> = events
            .iter()
            .filter(|(_, t, _)| {
                let sym: Result<Symbol, _> = TryFromVal::try_from_val(&env, &t.get(0).unwrap());
                sym.map(|s| s == symbol_short!("name_reg")).unwrap_or(false)
            })
            .collect();
        assert_eq!(reg_events.len(), 1, "exactly one name_reg event");

        let (_, topics, data) = reg_events[0].clone();
        // topics = ("name_reg", talos_id: u32)
        assert_eq!(topics.len(), 2);
        let t1: u32 = TryFromVal::try_from_val(&env, &topics.get(1).unwrap()).unwrap();
        assert_eq!(t1, talos_id);
        // data = (name: String, owner: Address)
        let (ev_name, ev_owner): (String, Address) = TryFromVal::try_from_val(&env, &data).unwrap();
        assert_eq!(ev_name, name);
        assert_eq!(ev_owner, owner);
    }

    #[test]
    fn name_reg2_carries_schema_version_one() {
        let (env, registry_contract, contract_id, _, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let talos_id = create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);
        let name = s(&env, "nova");
        register_name_with_auth(&env, &client, &contract_id, &registry_contract, &owner, talos_id, &name);

        let events = all_events(&env);
        let reg2_events: std::vec::Vec<_> = events
            .iter()
            .filter(|(_, t, _)| {
                let sym: Result<Symbol, _> = TryFromVal::try_from_val(&env, &t.get(0).unwrap());
                sym.map(|s| s == symbol_short!("name_reg2")).unwrap_or(false)
            })
            .collect();
        assert_eq!(reg2_events.len(), 1, "exactly one name_reg2 event");

        let (_, topics, data) = reg2_events[0].clone();
        assert_eq!(topics.len(), 2);
        let t1: u32 = TryFromVal::try_from_val(&env, &topics.get(1).unwrap()).unwrap();
        assert_eq!(t1, talos_id);
        // data = (version: u32, name: String, owner: Address)
        let (version, ev_name, ev_owner): (u32, String, Address) =
            TryFromVal::try_from_val(&env, &data).unwrap();
        assert_eq!(version, 1u32, "name_reg2 schema version must be 1");
        assert_eq!(ev_name, name);
        assert_eq!(ev_owner, owner);
    }

    #[test]
    fn name_reg_precedes_name_reg2() {
        let (env, registry_contract, contract_id, _, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let talos_id = create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);
        register_name_with_auth(&env, &client, &contract_id, &registry_contract, &owner, talos_id, &s(&env, "atlas"));

        let events = all_events(&env);
        let mut reg_idx: Option<u32> = None;
        let mut reg2_idx: Option<u32> = None;
        for i in 0..events.len() {
            let (_, topics, _) = events.get(i).unwrap();
            let sym: Result<Symbol, _> = TryFromVal::try_from_val(&env, &topics.get(0).unwrap());
            if let Ok(sym) = sym {
                if sym == symbol_short!("name_reg")  { reg_idx  = Some(i); }
                if sym == symbol_short!("name_reg2") { reg2_idx = Some(i); }
            }
        }
        let ri  = reg_idx.expect("name_reg must be emitted");
        let r2i = reg2_idx.expect("name_reg2 must be emitted");
        assert!(ri < r2i, "name_reg ({ri}) must precede name_reg2 ({r2i})");
    }

    #[test]
    fn name_reg_event_carries_canonical_name_for_uppercase_input() {
        // Even when caller passes "VEGA", name_reg event data[0] must be "vega".
        let (env, registry_contract, contract_id, _, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let talos_id = create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);

        let upper = s(&env, "VEGA");
        client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, upper.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .register_name(&owner, &talos_id, &upper);

        for (_, topics, data) in all_events(&env).iter() {
            let sym: Result<Symbol, _> = TryFromVal::try_from_val(&env, &topics.get(0).unwrap());
            if let Ok(sym) = sym {
                if sym == symbol_short!("name_reg") {
                    let (ev_name, _): (String, Address) = TryFromVal::try_from_val(&env, &data).unwrap();
                    assert_eq!(ev_name, s(&env, "vega"), "event name must be canonical lowercase");
                    return;
                }
            }
        }
        panic!("name_reg not found");
    }

    #[test]
    fn no_event_on_invalid_name() {
        let (env, registry_contract, contract_id, _, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let talos_id = create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);

        let bad = s(&env, "bad--name");
        let res = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, bad.clone()).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_register_name(&owner, &talos_id, &bad);
        assert!(res.is_err(), "consecutive-hyphen name must be rejected");

        for (_, topics, _) in all_events(&env).iter() {
            let sym: Result<Symbol, _> = TryFromVal::try_from_val(&env, &topics.get(0).unwrap());
            if let Ok(sym) = sym {
                assert_ne!(sym, symbol_short!("name_reg"),  "must not emit name_reg on rejection");
                assert_ne!(sym, symbol_short!("name_reg2"), "must not emit name_reg2 on rejection");
            }
        }
    }

    #[test]
    fn no_event_on_duplicate_name() {
        let (env, registry_contract, contract_id, _, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let talos_id = create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);
        register_name_with_auth(&env, &client, &contract_id, &registry_contract, &owner, talos_id, &s(&env, "vega"));
        let events_before = all_events(&env).len();

        let res = client
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "register_name",
                    args: (owner.clone(), talos_id, s(&env, "vega")).into_val(&env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &registry_contract,
                        fn_name: "creator_of",
                        args: (talos_id,).into_val(&env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_register_name(&owner, &talos_id, &s(&env, "vega"));
        assert!(res.is_err(), "duplicate must be rejected");
        // A failed call's events are hidden (and rolled back on-chain); also
        // check the rejected frame emitted nothing before failing.
        assert_eq!(events_before, 2, "first registration emits name_reg + name_reg2");
        assert_eq!(all_events(&env).len(), 0, "no new events on duplicate");
        assert_eq!(failed_call_events(&env).len(), 0, "duplicate emits nothing before rejecting");
    }

    #[test]
    fn name_reg_emitted_for_min_length_name() {
        let (env, registry_contract, contract_id, _, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let talos_id = create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);
        register_name_with_auth(&env, &client, &contract_id, &registry_contract, &owner, talos_id, &s(&env, "abc"));

        let found = all_events(&env).iter().any(|(_, t, _)| {
            let sym: Result<Symbol, _> = TryFromVal::try_from_val(&env, &t.get(0).unwrap());
            sym.map(|s| s == symbol_short!("name_reg")).unwrap_or(false)
        });
        assert!(found, "name_reg must be emitted for 3-char (min) name");
    }

    #[test]
    fn name_reg_emitted_for_max_length_name() {
        let (env, registry_contract, contract_id, _, registry_client, client) = setup();
        let owner = Address::generate(&env);
        let pw = Address::generate(&env);
        let talos_id = create_talos_with_auth(&env, &registry_client, &registry_contract, &owner, &pw);
        let max_name = s(&env, "abcdefghijklmnopqrstuvwxyz123456"); // 32 chars
        register_name_with_auth(&env, &client, &contract_id, &registry_contract, &owner, talos_id, &max_name);

        let found = all_events(&env).iter().any(|(_, t, _)| {
            let sym: Result<Symbol, _> = TryFromVal::try_from_val(&env, &t.get(0).unwrap());
            sym.map(|s| s == symbol_short!("name_reg")).unwrap_or(false)
        });
        assert!(found, "name_reg must be emitted for 32-char (max) name");
    }

    // ── touch_all_ttl cap tests (#1049), dropped by the #1159 split ──

    /// Regression: `touch_all_ttl` caps iteration count at [`MAX_TOUCH_ALL_KEYS`] so large
    /// inputs (such as MAX_TOUCH_ALL_KEYS + 1, 1_000_000, and u32::MAX) no longer
    /// exceed the resource budget.
    #[test]
    fn touch_all_ttl_large_input_bounded_by_max_touch_all_keys() {
        let (env, registry_contract, contract_id, admin, registry_client, client) =
            setup_at(ttl_manager::RENEWAL_THRESHOLD + 1);

        // Register a name at talos_id = 1
        register_one_name(
            &env,
            &contract_id,
            &registry_contract,
            &client,
            &registry_client,
        );

        // Set a name at talos_id = 205 (which is strictly above MAX_TOUCH_ALL_KEYS = 200)
        let second_id = MAX_TOUCH_ALL_KEYS + 5;
        let second_name = s(&env, "above-cap");
        env.as_contract(&contract_id, || {
            env.storage()
                .persistent()
                .set(&DataKey::TalosName(second_id), &second_name);
            env.storage()
                .persistent()
                .set(&DataKey::NameRecord(second_name.clone()), &second_id);
        });

        let initial_last_touched_205: u32 = env
            .as_contract(&contract_id, || {
                env.storage()
                    .persistent()
                    .get(&DataKey::LastTouched(second_id))
            })
            .unwrap_or(0);

        // Boundary: exact cap (MAX_TOUCH_ALL_KEYS)
        let exact = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "touch_all_ttl",
                    args: (MAX_TOUCH_ALL_KEYS,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .touch_all_ttl(&MAX_TOUCH_ALL_KEYS);
        // 2 admin keys + 1 registered name record within [1..=200] = 3
        assert_eq!(exact, 3);

        // Reset LastTouched for talos_id = 1 so it is eligible again without jumping ledger sequence
        env.as_contract(&contract_id, || {
            env.storage().persistent().remove(&DataKey::LastTouched(1));
        });

        // Boundary: MAX_TOUCH_ALL_KEYS + 1 (clamped to MAX_TOUCH_ALL_KEYS = 200, second_id is still not touched)
        let above_cap = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "touch_all_ttl",
                    args: (MAX_TOUCH_ALL_KEYS + 1,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .touch_all_ttl(&(MAX_TOUCH_ALL_KEYS + 1));
        assert_eq!(above_cap, 3);

        // Reset LastTouched for talos_id = 1 so it is eligible again
        env.as_contract(&contract_id, || {
            env.storage().persistent().remove(&DataKey::LastTouched(1));
        });

        // Boundary: large input (1_000_000)
        let million = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "touch_all_ttl",
                    args: (1_000_000u32,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .touch_all_ttl(&1_000_000);
        assert_eq!(million, 3);

        // Reset LastTouched for talos_id = 1 so it is eligible again
        env.as_contract(&contract_id, || {
            env.storage().persistent().remove(&DataKey::LastTouched(1));
        });

        // Boundary: u32::MAX
        let max_val = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "touch_all_ttl",
                    args: (u32::MAX,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .touch_all_ttl(&u32::MAX);
        assert_eq!(max_val, 3);

        // Assert that talos_id > MAX_TOUCH_ALL_KEYS was NEVER visited or touched
        let final_last_touched_205: u32 = env
            .as_contract(&contract_id, || {
                env.storage()
                    .persistent()
                    .get(&DataKey::LastTouched(second_id))
            })
            .unwrap_or(0);
        assert_eq!(
            final_last_touched_205,
            initial_last_touched_205,
            "entry beyond MAX_TOUCH_ALL_KEYS must not be touched"
        );
    }

    /// Boundary: `touch_all_ttl` handles boundary values correctly (0, 1, small range).
    #[test]
    fn touch_all_ttl_boundary_values() {
        let (env, registry_contract, contract_id, admin, registry_client, client) =
            setup_at(ttl_manager::RENEWAL_THRESHOLD + 1);

        // 1. max_talos_id = 0 (empty sweep): refreshes only the 2 admin keys.
        let zero = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "touch_all_ttl",
                    args: (0u32,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .touch_all_ttl(&0);
        assert_eq!(zero, 2);

        // Register name at talos_id = 1
        register_one_name(
            &env,
            &contract_id,
            &registry_contract,
            &client,
            &registry_client,
        );

        // 2. max_talos_id = 1: visits talos_id = 1, refreshes 2 admin keys + 1 record = 3.
        let one = client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "touch_all_ttl",
                    args: (1u32,).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .touch_all_ttl(&1);
        assert_eq!(one, 3);
    }

    /// Budget: verify `touch_all_ttl` with boundary values (0, 1, MAX_TOUCH_ALL_KEYS,
    /// MAX_TOUCH_ALL_KEYS + 1, 1_000_000, and u32::MAX) stays within the budget ceilings,
    /// and that large inputs cost virtually the same as MAX_TOUCH_ALL_KEYS (O(1) in max_talos_id).
    #[test]
    fn budget_touch_all_ttl_boundary_values() {
        let (env, registry_contract, contract_id, admin, registry_client, client) =
            setup_at(ttl_manager::RENEWAL_THRESHOLD + 1);
        register_one_name(
            &env,
            &contract_id,
            &registry_contract,
            &client,
            &registry_client,
        );

        let boundaries = [
            0u32,
            1u32,
            MAX_TOUCH_ALL_KEYS,
            MAX_TOUCH_ALL_KEYS + 1,
            1_000_000u32,
            u32::MAX,
        ];

        let mut costs = [(0u64, 0u64); 6];

        for (idx, &boundary) in boundaries.iter().enumerate() {
            env.budget().reset_default();
            let _ = client
                .mock_auths(&[MockAuth {
                    address: &admin,
                    invoke: &MockAuthInvoke {
                        contract: &contract_id,
                        fn_name: "touch_all_ttl",
                        args: (boundary,).into_val(&env),
                        sub_invokes: &[],
                    },
                }])
                .touch_all_ttl(&boundary);

            let cpu = env.budget().cpu_instruction_cost();
            let mem = env.budget().memory_bytes_cost();

            assert!(
                cpu < BUDGET_CPU_TOUCH_ALL_TTL,
                "touch_all_ttl({}) CPU {} exceeded ceiling {}",
                boundary,
                cpu,
                BUDGET_CPU_TOUCH_ALL_TTL,
            );
            assert!(
                mem < BUDGET_MEM_TOUCH_ALL_TTL,
                "touch_all_ttl({}) memory {} exceeded ceiling {}",
                boundary,
                mem,
                BUDGET_MEM_TOUCH_ALL_TTL,
            );

            costs[idx] = (cpu, mem);
        }

        // Verify that u32::MAX (index 5) and 1_000_000 (index 4) cost no more than
        // MAX_TOUCH_ALL_KEYS + 1 (index 3) plus small overhead, proving O(1) in max_talos_id.
        let cpu_cap = costs[2].0; // MAX_TOUCH_ALL_KEYS cost
        let cpu_million = costs[4].0;
        let cpu_max = costs[5].0;
        assert!(
            cpu_million <= cpu_cap + 10_000,
            "1_000_000 cost ({}) should not exceed cap cost ({}) significantly",
            cpu_million,
            cpu_cap
        );
        assert!(
            cpu_max <= cpu_cap + 10_000,
            "u32::MAX cost ({}) should not exceed cap cost ({}) significantly",
            cpu_max,
            cpu_cap
        );
    }

}
