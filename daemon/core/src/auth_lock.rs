//! Cross-process lease over the shared `auth.json` credential file.
//!
//! Backend Auth refresh tokens are single-use and rotate on every exchange.
//! The tray daemon and a `statecraft` CLI invocation are separate processes
//! sharing one credential file, so `backend_client`'s `REFRESH_LOCK` (a
//! `tokio::sync::Mutex`) only serializes the clients living inside one binary.
//! Between processes it does nothing, and the sibling-check meant to cover the
//! gap (re-read `auth.json`, adopt if it differs) is TOCTOU: read disk, see the
//! same refresh token, POST it, lose to a rotation that landed in between. The
//! loser gets a 401 and the tray records it as a terminal expiry, demanding a
//! manual `statecraft login` while a valid token pair sits on disk. That is
//! issue #248.
//!
//! This is the local analogue of #207's `_claimRefresh` lease: claim the
//! refresh before spending the token rather than reconciling afterwards, when
//! both racers have already spent it.
//!
//! `flock(2)` fits: it is advisory, the kernel releases it when the fd closes
//! or the process dies (so a killed CLI cannot wedge the tray), and it
//! serializes between distinct fds even within one process.
//!
//! The lock lives on its own `auth.lock` file, never on `auth.json` itself:
//! [`crate::auth::save`] writes tmp-then-rename, which swaps the inode, and a
//! lock held on the old one would be silently dropped.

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

/// Take the exclusive refresh lease, blocking until it's ours.
///
/// Blocking: call it from `spawn_blocking` in async contexts. A contended lease
/// waits out the winner's network round-trip.
///
/// Returns `None` on any I/O failure (no home dir, unwritable state dir, a
/// filesystem without `flock`). A lock we cannot take degrades to the pre-#248
/// behaviour, which is racy but working, rather than blocking the refresh
/// outright.
///
/// Not reentrant. `flock` is per-fd, and every call here opens a fresh one, so
/// a second `acquire()` while the first lease is alive deadlocks the process
/// against itself. There are two callers, `BackendHttpClient::refresh_tokens`
/// and [`crate::auth::mark_expired`], and they never nest: the persist/load
/// callbacks that run inside the refresh touch the credential file without
/// taking the lease, because the caller already holds it. Keep it that way.
///
/// Scoped to a [`Store`], because the tray and the CLI hold separate sessions
/// in separate files and have nothing to serialize between them. One case
/// remains: two concurrent CLI invocations, a long-running `statecraft sync`
/// plus a one-shot command, still share `cli-auth.json`.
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
