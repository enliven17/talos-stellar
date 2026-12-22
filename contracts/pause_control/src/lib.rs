#![no_std]

#[cfg(all(test, not(target_arch = "wasm32")))]
extern crate std;

use soroban_sdk::{contracttype, symbol_short, Address, Env};

pub type DomainId = u32;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PauseStatus {
    pub paused: bool,
    pub paused_by: Address,
    pub paused_at: u64,
    pub expires_at: u64,
}

#[contracttype]
pub enum PauseDataKey {
    PauseStatus(DomainId),
}

/// A recorded timed pause counts as inactive once the ledger timestamp
/// reaches `expires_at` (inclusive). Indefinite pauses (`expires_at == 0`)
/// never elapse.
fn timed_pause_elapsed(env: &Env, status: &PauseStatus) -> bool {
    status.paused && status.expires_at != 0 && env.ledger().timestamp() >= status.expires_at
}

/// Effective status for read paths: an elapsed timed pause is reported as
/// unpaused without rewriting storage. The stored record is only normalized
/// by write paths via `expire_if_elapsed`.
fn effective_status(env: &Env, status: PauseStatus) -> PauseStatus {
    if timed_pause_elapsed(env, &status) {
        PauseStatus {
            paused: false,
            paused_by: status.paused_by,
            paused_at: status.paused_at,
            expires_at: 0,
        }
    } else {
        status
    }
}

pub fn is_paused(env: &Env, domain_id: DomainId) -> bool {
    let key = PauseDataKey::PauseStatus(domain_id);
    env.storage()
        .persistent()
        .get::<_, PauseStatus>(&key)
        .map(|s| effective_status(env, s).paused)
        .unwrap_or(false)
}

pub fn get_pause_status(env: &Env, domain_id: DomainId) -> Option<PauseStatus> {
    let key = PauseDataKey::PauseStatus(domain_id);
    env.storage()
        .persistent()
        .get::<_, PauseStatus>(&key)
        .map(|s| effective_status(env, s))
}

pub fn require_not_paused(env: &Env, domain_id: DomainId) {
    if is_paused(env, domain_id) {
        panic!("Domain is paused");
    }
}

pub fn pause_domain(env: &Env, domain_id: DomainId, auth_addr: &Address, duration: u64) {
    auth_addr.require_auth();

    let ledger_timestamp = env.ledger().timestamp();
    let expires_at = if duration == 0 {
        0
    } else {
        ledger_timestamp
            .checked_add(duration)
            .unwrap_or_else(|| panic!("Pause expiry overflows"))
    };

    let status = PauseStatus {
        paused: true,
        paused_by: auth_addr.clone(),
        paused_at: ledger_timestamp,
        expires_at,
    };

    let key = PauseDataKey::PauseStatus(domain_id);
    env.storage().persistent().set(&key, &status);

    emit_domain_paused(env, domain_id, auth_addr, duration);
}

pub fn unpause_domain(env: &Env, domain_id: DomainId, auth_addr: &Address) {
    auth_addr.require_auth();

    let key = PauseDataKey::PauseStatus(domain_id);
    let old = env
        .storage()
        .persistent()
        .get::<_, PauseStatus>(&key)
        .expect("Domain is not paused");

    if !old.paused {
        panic!("Domain is not paused");
    }

    let status = PauseStatus {
        paused: false,
        paused_by: old.paused_by,
        paused_at: old.paused_at,
        expires_at: 0,
    };

    env.storage().persistent().set(&key, &status);

    emit_domain_unpaused(env, domain_id, auth_addr);
}

pub fn expire_if_elapsed(env: &Env, domain_id: DomainId) -> bool {
    let key = PauseDataKey::PauseStatus(domain_id);
    let status = match env.storage().persistent().get::<_, PauseStatus>(&key) {
        Some(s) => s,
        None => return false,
    };

    if !status.paused {
        return false;
    }

    if status.expires_at == 0 {
        return false;
    }

    let now = env.ledger().timestamp();
    if now >= status.expires_at {
        let expired = PauseStatus {
            paused: false,
            paused_by: status.paused_by.clone(),
            paused_at: status.paused_at,
            expires_at: 0,
        };
        env.storage().persistent().set(&key, &expired);
        emit_domain_expired(env, domain_id);
        true
    } else {
        false
    }
}

pub fn check_not_paused(env: &Env, domain_id: DomainId) {
    expire_if_elapsed(env, domain_id);
    require_not_paused(env, domain_id);
}

/// Return how many seconds remain in the active pause on `domain_id`.
///
/// - `None` when no finite deadline exists: no pause record, a record with
///   `paused == false`, or an indefinite pause (`expires_at == 0`).
/// - `Some(0)` when the pause has elapsed (`now >= expires_at`), clamped so
///   the value never wraps.
/// - `Some(seconds)` with the positive remainder while time is left.
///
/// This helper is **read-only**: it never writes storage, never clears the
/// pause record, and never emits events. Callers that want an elapsed record
/// cleared must call [`expire_if_elapsed`] or [`check_not_paused`] themselves.
pub fn remaining_seconds(env: &Env, domain_id: DomainId) -> Option<u64> {
    let key = PauseDataKey::PauseStatus(domain_id);
    let status = env.storage().persistent().get::<_, PauseStatus>(&key)?;

    if !status.paused {
        return None;
    }

    if status.expires_at == 0 {
        // Indefinite pause — no finite remaining time.
        return None;
    }

    let now = env.ledger().timestamp();
    if now >= status.expires_at {
        Some(0)
    } else {
        Some(status.expires_at - now)
    }
}

fn emit_domain_paused(env: &Env, domain_id: DomainId, by: &Address, duration: u64) {
    let topics = (symbol_short!("dom_paus"), by.clone());
    env.events().publish(topics, (domain_id, duration));
}

fn emit_domain_unpaused(env: &Env, domain_id: DomainId, by: &Address) {
    let topics = (symbol_short!("dom_resm"), by.clone());
    env.events().publish(topics, (domain_id,));
}

fn emit_domain_expired(env: &Env, domain_id: DomainId) {
    let topics = (symbol_short!("dom_expd"),);
    env.events().publish(topics, (domain_id,));
}

#[cfg(test)]
#[cfg(not(target_arch = "wasm32"))]
mod tests {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Events, Ledger};
    use soroban_sdk::IntoVal;

    // soroban-sdk >= 22 only allows storage access inside a contract frame,
    // and one frame may not require_auth the same address twice, so each
    // auth-requiring step runs in its own frame of the same mock contract.
    #[soroban_sdk::contract]
    struct MockPauseContract;

    fn setup_env() -> (Env, Address) {
        let env = Env::default();
        // Unit tests of the helpers; callers' auth wiring is tested in the contracts.
        env.mock_all_auths();
        let admin = Address::generate(&env);
        env.ledger().set_timestamp(1_000_000);
        (env, admin)
    }

    #[test]
    fn test_is_not_paused_by_default() {
        let (env, _admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            assert!(!is_paused(&env, 1));
        });
    }

    #[test]
    fn test_get_pause_status_none_by_default() {
        let (env, _admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            assert!(get_pause_status(&env, 1).is_none());
        });
    }

    #[test]
    fn test_require_not_paused_does_not_panic_when_not_paused() {
        let (env, _admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            require_not_paused(&env, 1);
        });
    }

    #[test]
    fn test_pause_domain() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 0);
            assert!(is_paused(&env, 1));
        });
    }

    #[test]
    #[should_panic(expected = "Domain is paused")]
    fn test_require_not_paused_panics_when_paused() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 0);
            require_not_paused(&env, 1);
        });
    }

    #[test]
    fn test_unpause_domain() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 0);
            assert!(is_paused(&env, 1));
        });
        env.as_contract(&cid, || {
            unpause_domain(&env, 1, &admin);
            assert!(!is_paused(&env, 1));
        });
    }

    #[test]
    #[should_panic(expected = "Domain is not paused")]
    fn test_unpause_not_paused_panics() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            unpause_domain(&env, 1, &admin);
        });
    }

    #[test]
    fn test_pause_with_expiry() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 100);
            assert!(is_paused(&env, 1));
            env.ledger().set_timestamp(1_000_050);
            assert!(!expire_if_elapsed(&env, 1));
            assert!(is_paused(&env, 1));
            env.ledger().set_timestamp(1_000_100);
            assert!(expire_if_elapsed(&env, 1));
            assert!(!is_paused(&env, 1));
        });
    }

    #[test]
    fn test_expire_after_exact_timestamp() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 100);
            env.ledger().set_timestamp(1_000_100);
            assert!(expire_if_elapsed(&env, 1));
            assert!(!is_paused(&env, 1));
        });
    }

    #[test]
    fn test_expire_before_timestamp_does_not_expire() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 100);
            env.ledger().set_timestamp(1_000_099);
            assert!(!expire_if_elapsed(&env, 1));
            assert!(is_paused(&env, 1));
        });
    }

    #[test]
    fn test_indefinite_pause_does_not_expire() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 0);
            assert!(!expire_if_elapsed(&env, 1));
            assert!(is_paused(&env, 1));
        });
    }

    #[test]
    fn test_check_not_paused_expires_automatically() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 50);
            env.ledger().set_timestamp(1_000_100);
            check_not_paused(&env, 1);
            assert!(!is_paused(&env, 1));
        });
    }

    #[test]
    fn test_multiple_domains_independent() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 0);
        });
        env.as_contract(&cid, || {
            pause_domain(&env, 2, &admin, 0);
            assert!(is_paused(&env, 1));
            assert!(is_paused(&env, 2));
        });
        env.as_contract(&cid, || {
            unpause_domain(&env, 1, &admin);
            assert!(!is_paused(&env, 1));
            assert!(is_paused(&env, 2));
        });
    }

    #[test]
    fn test_pause_then_unpause_then_pause_again() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 0);
        });
        env.as_contract(&cid, || {
            unpause_domain(&env, 1, &admin);
        });
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 100);
            assert!(is_paused(&env, 1));
        });
    }

    #[test]
    fn test_get_pause_status_after_pause() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 100);
            let status = get_pause_status(&env, 1).unwrap();
            assert!(status.paused);
            assert_eq!(status.paused_by, admin);
            assert_eq!(status.paused_at, 1_000_000);
            assert_eq!(status.expires_at, 1_000_100);
        });
    }

    #[test]
    #[should_panic(expected = "Pause expiry overflows")]
    fn test_pause_domain_rejects_overflowing_expiry_at_u64_max() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, u64::MAX);
        });
    }

    #[test]
    fn test_pause_domain_accepts_expiry_at_u64_max() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            let duration = u64::MAX - env.ledger().timestamp();
            pause_domain(&env, 1, &admin, duration);
            let status = get_pause_status(&env, 1).unwrap();
            assert_eq!(status.expires_at, u64::MAX);
        });
    }

    #[test]
    fn test_domains_are_independent() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 5, &admin, 0);
        });
        env.as_contract(&cid, || {
            pause_domain(&env, 10, &admin, 0);
            assert!(is_paused(&env, 5));
            assert!(is_paused(&env, 10));
        });
        env.as_contract(&cid, || {
            unpause_domain(&env, 5, &admin);
            assert!(!is_paused(&env, 5));
            assert!(is_paused(&env, 10));
        });
    }

    #[test]
    fn test_pause_status_returns_correct_values() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 42, &admin, 500);
            let status = get_pause_status(&env, 42).unwrap();
            assert!(status.paused);
            assert_eq!(status.paused_by, admin);
            assert_eq!(status.paused_at, 1_000_000);
            assert_eq!(status.expires_at, 1_000_500);
        });
    }

    #[test]
    fn test_unpause_preserves_original_pauser_and_emits_unpauser() {
        let (env, pauser) = setup_env();
        let unpauser = Address::generate(&env);
        assert_ne!(pauser, unpauser);

        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &pauser, 100);
        });
        env.as_contract(&cid, || {
            unpause_domain(&env, 1, &unpauser);
            let status = get_pause_status(&env, 1).unwrap();
            assert!(!status.paused);
            assert_eq!(status.paused_by, pauser);
            assert_eq!(status.paused_at, 1_000_000);
            assert_eq!(status.expires_at, 0);

            assert_eq!(
                env.events().all(),
                soroban_sdk::vec![
                    &env,
                    (
                        cid.clone(),
                        (symbol_short!("dom_resm"), unpauser.clone()).into_val(&env),
                        (1u32,).into_val(&env),
                    )
                ]
            );
        });
    }

    #[test]
    fn test_is_paused_reports_elapsed_timed_pause_inactive() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 100);
        });
        env.as_contract(&cid, || {
            env.ledger().set_timestamp(1_000_150);
            assert!(!is_paused(&env, 1));

            // The read path must not rewrite storage or emit the expiry
            // event: the stored record is still the paused one, so the
            // write-path expiry remains observable.
            let stored = env
                .storage()
                .persistent()
                .get::<_, PauseStatus>(&PauseDataKey::PauseStatus(1))
                .unwrap();
            assert!(stored.paused);
            assert_eq!(stored.expires_at, 1_000_100);
            assert!(expire_if_elapsed(&env, 1));
            assert!(!is_paused(&env, 1));
        });
    }

    #[test]
    fn test_is_paused_boundary_at_expires_at() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 100);
            env.ledger().set_timestamp(1_000_099);
            assert!(is_paused(&env, 1));
            env.ledger().set_timestamp(1_000_100);
            assert!(!is_paused(&env, 1));
        });
    }

    #[test]
    fn test_get_pause_status_reports_elapsed_pause_inactive() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 100);
        });
        env.as_contract(&cid, || {
            env.ledger().set_timestamp(1_000_200);
            let status = get_pause_status(&env, 1).unwrap();
            assert!(!status.paused);
            assert_eq!(status.paused_by, admin);
            assert_eq!(status.paused_at, 1_000_000);
            assert_eq!(status.expires_at, 0);

            let stored = env
                .storage()
                .persistent()
                .get::<_, PauseStatus>(&PauseDataKey::PauseStatus(1))
                .unwrap();
            assert!(stored.paused);
            assert_eq!(stored.expires_at, 1_000_100);
        });
    }

    #[test]
    fn test_require_not_paused_allows_elapsed_timed_pause() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 50);
        });
        env.as_contract(&cid, || {
            env.ledger().set_timestamp(1_000_050);
            require_not_paused(&env, 1);
            assert!(!is_paused(&env, 1));
        });
    }

    #[test]
    fn test_unpause_elapsed_timed_pause_still_supported() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 100);
        });
        env.as_contract(&cid, || {
            env.ledger().set_timestamp(1_000_500);
            assert!(!is_paused(&env, 1));
            unpause_domain(&env, 1, &admin);
            assert!(!is_paused(&env, 1));
        });
    }

    #[test]
    fn test_indefinite_pause_stays_paused_in_reads() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 0);
        });
        env.as_contract(&cid, || {
            env.ledger().set_timestamp(2_000_000);
            assert!(is_paused(&env, 1));
            let status = get_pause_status(&env, 1).unwrap();
            assert!(status.paused);
            assert_eq!(status.expires_at, 0);
        });
    }

    #[test]
    #[should_panic(expected = "Domain is not paused")]
    fn test_unpause_already_unpaused_domain_panics() {
        let (env, pauser) = setup_env();
        let unpauser = Address::generate(&env);
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &pauser, 0);
        });
        env.as_contract(&cid, || {
            unpause_domain(&env, 1, &unpauser);
        });
        env.as_contract(&cid, || {
            unpause_domain(&env, 1, &unpauser);
        });
    }

    // ── remaining_seconds ─────────────────────────────────────────────────────

    /// No record at all → None (domain never paused).
    #[test]
    fn test_remaining_seconds_none_when_not_paused() {
        let (env, _admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            assert_eq!(remaining_seconds(&env, 1), None);
        });
    }

    /// Indefinite pause (expires_at == 0) → None, never a finite deadline.
    #[test]
    fn test_remaining_seconds_none_for_indefinite_pause() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 0); // duration 0 = indefinite
            assert_eq!(remaining_seconds(&env, 1), None);
        });
    }

    /// Active timed pause with time still remaining → Some(positive seconds).
    #[test]
    fn test_remaining_seconds_positive_while_active() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            // paused_at = 1_000_000, duration = 100 → expires_at = 1_000_100
            pause_domain(&env, 1, &admin, 100);
            assert_eq!(remaining_seconds(&env, 1), Some(100));

            // Advance to 1_000_060 — 40 s left.
            env.ledger().set_timestamp(1_000_060);
            assert_eq!(remaining_seconds(&env, 1), Some(40));
        });
    }

    /// One second before expiry: exactly 1 s should remain.
    #[test]
    fn test_remaining_seconds_one_before_expiry() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 100); // expires_at = 1_000_100
            env.ledger().set_timestamp(1_000_099);
            assert_eq!(remaining_seconds(&env, 1), Some(1));
        });
    }

    /// At the exact expiry timestamp → Some(0).
    #[test]
    fn test_remaining_seconds_zero_at_exact_expiry() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 100); // expires_at = 1_000_100
            env.ledger().set_timestamp(1_000_100);
            assert_eq!(remaining_seconds(&env, 1), Some(0));
        });
    }

    /// Past the expiry timestamp → Some(0), clamped, never wraps negative.
    #[test]
    fn test_remaining_seconds_zero_after_expiry() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 100); // expires_at = 1_000_100
            env.ledger().set_timestamp(1_000_200); // well past expiry
            assert_eq!(remaining_seconds(&env, 1), Some(0));
        });
    }

    /// After unpause the record has paused=false → None.
    #[test]
    fn test_remaining_seconds_none_after_unpause() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 100);
        });
        env.as_contract(&cid, || {
            unpause_domain(&env, 1, &admin);
        });
        env.as_contract(&cid, || {
            assert_eq!(remaining_seconds(&env, 1), None);
        });
    }

    /// remaining_seconds is read-only: it must not clear the pause record
    /// even when the pause has elapsed.
    #[test]
    fn test_remaining_seconds_does_not_write_storage() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 100); // expires_at = 1_000_100
            env.ledger().set_timestamp(1_000_200); // elapsed

            // Returns Some(0) …
            assert_eq!(remaining_seconds(&env, 1), Some(0));
            // … but the raw record is untouched — paused is still true.
            let raw = env
                .storage()
                .persistent()
                .get::<_, PauseStatus>(&PauseDataKey::PauseStatus(1))
                .expect("record must still exist");
            assert!(raw.paused, "remaining_seconds must not write storage");
        });
    }

    /// Multiple independent domains each return their own remaining time.
    #[test]
    fn test_remaining_seconds_independent_across_domains() {
        let (env, admin) = setup_env();
        let cid = env.register_contract(None, MockPauseContract);
        env.as_contract(&cid, || {
            pause_domain(&env, 1, &admin, 200); // expires_at = 1_000_200
        });
        env.as_contract(&cid, || {
            pause_domain(&env, 2, &admin, 0); // indefinite
        });
        env.as_contract(&cid, || {
            assert_eq!(remaining_seconds(&env, 1), Some(200));
            assert_eq!(remaining_seconds(&env, 2), None); // indefinite
            assert_eq!(remaining_seconds(&env, 3), None); // no record
        });
    }
}
