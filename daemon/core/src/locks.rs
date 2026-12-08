//! Poison-tolerant `std::sync::Mutex` access.
//!
//! A `std::sync::Mutex` poisons when a thread panics while holding it, and
//! `.lock().unwrap()` then panics for every later caller, forever. In a
//! long-lived daemon that turns one transient panic into permanently dead
//! sync, which is the failure mode this crate kept shipping: a single panic
//! on the notify-debouncer thread poisoned a lock, every subsequent
//! filesystem event panicked on it, and the only cure was relaunching the app.
//!
//! Poisoning means some thread panicked while holding the lock. It does not
//! mean the data is unusable. Every `Mutex` in this daemon guards a cache, a
//! de-dup set, or a queue, all of which tolerate a torn write far better than
//! they tolerate the process losing the ability to lock at all:
//!
//! | Guarded data | Worst case after a torn write |
//! |---|---|
//! | `written_paths` (self-echo TTL list) | one spurious re-ingest of a file we wrote; ingest is an idempotent CRDT op |
//! | `applied_ids` (de-dup set) | one re-applied update, a CRDT no-op that carries `ORIGIN_REMOTE` so it doesn't re-flush |
//! | `last_creation_time` (poll high-water mark) | one wider range scan |
//! | `runtime_status` (UI/telemetry snapshot) | a stale status line |
//! | `routes` (folder → engine map) | none: every holder only inserts/removes/clears/clones |
//! | `pending` (outbound update queue) | possible loss, though not corruption; see below |
//!
//! `pending` is the one that needs more than recovery. `push` and
//! `drain(..)` on a `Vec<Vec<u8>>` cannot leave an invalid `Vec`, so the
//! structure is always sound, but a `drain` interrupted by a panic may have
//! dropped updates that were never sent. Callers recovering that lock bump
//! `flush_failures`, which routes into the existing repair path: `sync_now`
//! force-pushes full state for any engine with failures, and a full-state push
//! is the CRDT-correct answer to a possibly-lost delta.
//!
//! Scope: `std::sync::Mutex` only. `tokio::sync::Mutex` doesn't poison and its
//! `.lock().await` sites are deliberately left alone.
//!
//! `scripts/check-repo-guards.ts` forbids new `.lock().unwrap()` under
//! `daemon/**` so this doesn't silently regrow.

use std::sync::{Mutex, MutexGuard};

/// Lock `m`, recovering from poisoning instead of panicking.
///
/// On a poisoned lock this logs once (with the caller's location, the
/// interesting frame, via `#[track_caller]`), clears the poison flag so the
/// next caller doesn't re-log the same incident, and hands back the guard.
///
/// The panic that caused the poisoning was already reported in full by
/// `panic_log`'s hook, so this deliberately doesn't try to re-describe it.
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

/// Like [`lock_recover`], but resets the guarded value to `Default` when the
/// lock was poisoned.
///
/// For a `Mutex` whose invariant spans several fields, where a torn write is
/// genuinely unusable and starting over is cheaper than reasoning about what
/// survived. No current call site needs this, since every existing `Mutex`
/// here is a container that stays sound. It exists so that data which really
/// is interdependent has an alternative to `lock_recover`.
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
