//! Cross-process lease over the shared credential file.
//!
//! Backend Auth refresh tokens are single-use and rotate on every exchange.
//! In-process locking (`REFRESH_LOCK`) only serializes within one binary, and
//! re-reading disk before posting is TOCTOU across processes, so callers claim
//! an advisory `flock(2)` lease before refreshing.
//!
//! `flock(2)` releases automatically when the fd closes or the process exits
//! and serializes distinct fds even within one process. The lock lives on a
//! separate `auth.lock` file rather than `auth.json`, because
//! [`crate::auth::save`] writes tmp-then-rename, which swaps the inode and
//! would silently drop a lock held on the old one.

use std::fs::{File, OpenOptions};
use std::path::PathBuf;

use crate::auth::Store;

/// Exclusive lease on the shared credential file. Unlocks on drop.
#[derive(Debug)]
pub struct RefreshLease(#[allow(dead_code)] File);

fn lock_path(store: Store) -> Option<PathBuf> {
    crate::auth::lock_path_for(store).ok()
}

/// Acquire the exclusive refresh lease, blocking until available.
///
/// Call from `spawn_blocking` in async contexts, since a contended lease waits
/// for the holder's network round-trip. Returns `None` on I/O failure so
/// refresh still proceeds without locking.
///
/// Not reentrant: file locks are per-handle and each call opens a fresh handle,
/// so nested calls deadlock. Callers (`BackendHttpClient::refresh_tokens` and
/// [`crate::auth::mark_expired`]) must not nest, and load/persist callbacks
/// must not re-acquire the lease.
///
/// Scoped to a [`Store`]: tray and CLI use separate lock files, while
/// concurrent CLI invocations serialize on `cli-auth.lock`.
pub fn acquire(store: Store) -> Option<RefreshLease> {
    let path = lock_path(store)?;
    if let Some(parent) = path.parent() {
        // Best-effort: `login` may not have run yet on a fresh machine.
        let _ = std::fs::create_dir_all(parent);
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(|err| {
            tracing::debug!("auth lease: opening {} failed: {err}", path.display());
        })
        .ok()?;
    match file.lock() {
        Ok(()) => Some(RefreshLease(file)),
        Err(err) => {
            tracing::debug!("auth lease: lock failed: {err}");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    /// Verify exclusive file lock mutual exclusion across distinct handles in
    /// the same process. Uses a temp path instead of `acquire()` to avoid
    /// contending with a live `~/.statecraft/auth.lock`.
    #[test]
    fn lease_is_exclusive_across_fds() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.lock");
        let open = || {
            OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&path)
                .unwrap()
        };

        let first = open();
        first.lock().expect("first lock");

        let (tx, rx) = mpsc::channel();
        let path2 = path.clone();
        let waiter = std::thread::spawn(move || {
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&path2)
                .unwrap();
            file.lock().expect("waiter lock");
            tx.send(()).unwrap();
            drop(file);
        });

        // The second handle must still be blocked while we hold the first.
        assert!(
            rx.recv_timeout(Duration::from_millis(300)).is_err(),
            "second handle acquired the lease while the first still held it"
        );

        drop(first);

        assert!(
            rx.recv_timeout(Duration::from_secs(5)).is_ok(),
            "second handle never acquired the lease after the first released"
        );
        waiter.join().unwrap();
    }

    #[test]
    fn uncontended_acquire_succeeds() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.lock");
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .unwrap();
        assert!(file.lock().is_ok());
    }
}
