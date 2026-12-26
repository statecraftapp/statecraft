//! Poison-tolerant `std::sync::Mutex` helpers.
//!
//! A panicked thread poisons a `std::sync::Mutex`, causing `.lock().unwrap()`
//! to panic for all subsequent callers. Every `Mutex` in this daemon guards a
//! cache, de-dup set, status snapshot, or routing map where recovering from a
//! torn write is safer than permanently halting sync.
//!
//! Applies to `std::sync::Mutex` only (`tokio::sync::Mutex` does not poison).
//! `scripts/check-repo-guards.ts` forbids new `.lock().unwrap()` under `daemon/**`.

use std::sync::{Mutex, MutexGuard};

/// Lock `m`, recovering from poisoning instead of panicking.
///
/// Logs once with the caller's location (`#[track_caller]`) and clears the
/// poison flag so subsequent callers do not re-log. The originating panic is
/// already logged by `panic_log`.
#[track_caller]
pub fn lock_recover<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    match m.lock() {
        Ok(guard) => guard,
        Err(poisoned) => {
            tracing::warn!(
                "recovering poisoned mutex at {} — a thread panicked while holding it; \
                 continuing with the guarded value",
                std::panic::Location::caller(),
            );
            m.clear_poison();
            poisoned.into_inner()
        }
    }
}

/// Like [`lock_recover`], but resets the guarded value to `Default` on poison.
///
/// Use for multi-field state where a torn write would break cross-field invariants.
#[track_caller]
pub fn lock_reset<T: Default>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    match m.lock() {
        Ok(guard) => guard,
        Err(poisoned) => {
            tracing::warn!(
                "resetting poisoned mutex at {} — discarding possibly-torn state",
                std::panic::Location::caller(),
            );
            m.clear_poison();
            let mut guard = poisoned.into_inner();
            *guard = T::default();
            guard
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{lock_recover, lock_reset};
    use std::sync::{Arc, Mutex};

    fn poison(m: &Arc<Mutex<Vec<u32>>>) {
        let holder = Arc::clone(m);
        let _ = std::thread::spawn(move || {
            // Deliberately the raw lock: this is the setup that poisons.
            let mut g = holder.lock().unwrap();
            g.push(1);
            panic!("deliberate panic while holding the lock");
        })
        .join();
        assert!(m.is_poisoned(), "test setup failed to poison the mutex");
    }

    /// Where `.lock().unwrap()` would panic forever, this keeps working and
    /// preserves what was written.
    #[test]
    fn recovers_a_poisoned_mutex_and_keeps_the_value() {
        let m = Arc::new(Mutex::new(Vec::new()));
        poison(&m);
        assert!(m.lock().is_err(), "poisoned lock should reject a plain lock");

        let mut g = lock_recover(&m);
        assert_eq!(*g, vec![1], "the pre-panic write should survive");
        g.push(2);
        drop(g);

        // Poison is cleared, so the next caller doesn't re-log the incident
        // and even a plain `.lock()` succeeds again.
        assert!(!m.is_poisoned());
        // Raw lock on purpose: proves the poison really was cleared, not just
        // routed around.
        assert_eq!(*m.lock().unwrap(), vec![1, 2]);
    }

    #[test]
    fn recover_is_a_plain_lock_when_healthy() {
        let m = Mutex::new(vec![7]);
        assert_eq!(*lock_recover(&m), vec![7]);
        assert!(!m.is_poisoned());
    }

    #[test]
    fn reset_discards_state_on_poison_only() {
        let m = Arc::new(Mutex::new(Vec::new()));
        poison(&m);
        assert!(lock_reset(&m).is_empty(), "poisoned value should be reset");
        assert!(!m.is_poisoned());

        let healthy = Mutex::new(vec![9]);
        assert_eq!(*lock_reset(&healthy), vec![9], "healthy value is untouched");
    }
}
