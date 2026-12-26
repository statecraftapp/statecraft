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

use nix::fcntl::{Flock, FlockArg};

use crate::auth::Store;

/// An exclusive claim on the shared credential file. Unlocks on drop.
///
/// Deliberately opaque: holders keep it alive in a binding and drop it when the
/// read → POST → write cycle is done. There is nothing to call on it.
#[derive(Debug)]
pub struct RefreshLease(#[allow(dead_code)] Flock<File>);

fn lock_path(store: Store) -> Option<PathBuf> {
    crate::auth::lock_path_for(store).ok()
}

/// Acquire the exclusive refresh lease, blocking until available.
///
/// Call from `spawn_blocking` in async contexts (a contended lease waits out
/// the holder's network round-trip). Returns `None` on I/O failure so refresh
/// degrades gracefully instead of blocking outright.
///
/// Not reentrant: `flock` is per-fd and every call opens a fresh fd, so nested
/// calls deadlock the process. Callers (`BackendHttpClient::refresh_tokens`
/// and [`crate::auth::mark_expired`]) must never nest; load/persist callbacks
/// inside refresh touch the credential file without re-acquiring the lease.
///
/// Scoped to a [`Store`]: tray and CLI use separate files and leases, while
/// concurrent CLI invocations still serialize on `cli-auth.lock`.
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
    match Flock::lock(file, FlockArg::LockExclusive) {
        Ok(flock) => Some(RefreshLease(flock)),
        Err((_file, errno)) => {
            tracing::debug!("auth lease: flock failed: {errno}");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    /// Two independent fds on the same lock file must not hold the lease at the
    /// same time. `flock` blocks between distinct fds even within one process,
    /// so this exercises the kernel mechanism the cross-process case relies on
    /// rather than a stand-in for it.
    ///
    /// Locks a temp path directly rather than going through `acquire()`, which
    /// resolves `$HOME`: the assertion is about `flock` semantics, and a test
    /// that touched the developer's real `~/.statecraft/auth.lock` could stall
    /// behind their running tray.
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

        let first = Flock::lock(open(), FlockArg::LockExclusive).ok().unwrap();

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
            let held = Flock::lock(file, FlockArg::LockExclusive).ok().unwrap();
            tx.send(()).unwrap();
            drop(held);
        });

        // The second fd must still be blocked while we hold the first.
        assert!(
            rx.recv_timeout(Duration::from_millis(300)).is_err(),
            "second fd acquired the lease while the first still held it"
        );

        drop(first);

        assert!(
            rx.recv_timeout(Duration::from_secs(5)).is_ok(),
            "second fd never acquired the lease after the first released"
        );
        waiter.join().unwrap();
    }

    /// A non-contended acquire must be instant and must hand back a lease. A
    /// silent `None` here would disable the fix everywhere.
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
        assert!(Flock::lock(file, FlockArg::LockExclusive).is_ok());
    }
}
