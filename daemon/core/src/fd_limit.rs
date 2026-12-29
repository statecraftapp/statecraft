//! Raise the open-file limit the daemon inherits.
//!
//! macOS gives a launchd-started process (which is what a `.app` is) a soft
//! `RLIMIT_NOFILE` of 256, while a login shell on the same machine gets
//! 1,048,576. The daemon holds a kqueue watcher, a Backend socket and a handful
//! of open files per project; at 156 projects across 39 workspaces it runs out.
//!
//! The symptoms look nothing like the cause. Measured 2026-09-05: every Backend
//! poll failed with "error sending request", and the build failed with
//!
//! ```text
//! Couldn't spawn vite build: Failed to execute …/node_modules/.bin/vite:
//! Too many open files (os error 24)
//! ```
//!
//! and then, on the retry, "Node.js not found: `node --version` failed —
//! Install Node 18 or later". That is advice to install software already
//! installed and already on `PATH`, because `spawn` returning EMFILE is
//! indistinguishable at that call site from `spawn` returning ENOENT.
//!
//! Raising the soft limit is the standard fix and needs no privileges: the hard
//! limit on macOS is `unlimited`, so a process may lift its own soft limit
//! freely. The target is modest, giving headroom for several hundred projects
//! while staying far below anything that would starve the rest of the machine.
//! We never lower a limit that is already higher, because a launcher that set
//! one knows more about the deployment than we do.

use std::io;

/// What we ask for. Roughly ten descriptors per project at the largest sync
/// root seen in the wild (156 projects), times a safety factor.
const TARGET_SOFT_LIMIT: u64 = 8192;

/// Raise `RLIMIT_NOFILE`'s soft limit toward [`TARGET_SOFT_LIMIT`], bounded by
/// the hard limit. Returns the limit in force afterwards.
///
/// Best-effort and never fatal: a daemon that cannot raise its limit should
/// still start, though it will fail later in the specific way this exists to
/// prevent. The outcome is logged either way.
pub fn raise_open_file_limit() -> io::Result<u64> {
    #[cfg(unix)]
    {
        use nix::sys::resource::{getrlimit, setrlimit, Resource};

        let (soft, hard) = getrlimit(Resource::RLIMIT_NOFILE)
            .map_err(|e| io::Error::other(format!("getrlimit: {e}")))?;
        if soft >= TARGET_SOFT_LIMIT {
            tracing::debug!("[fd-limit] soft limit already {soft}; leaving it alone");
            return Ok(soft);
        }
        // `hard` is `RLIM_INFINITY` on macOS, which is larger than anything we
        // would ask for; `min` keeps us honest on a host that caps it.
        let want = TARGET_SOFT_LIMIT.min(hard);
        match setrlimit(Resource::RLIMIT_NOFILE, want, hard) {
            Ok(()) => {
                tracing::info!("[fd-limit] raised the open-file soft limit {soft} -> {want}");
                Ok(want)
            }
            Err(err) => {
                tracing::warn!(
                    "[fd-limit] could not raise the open-file soft limit from {soft}: {err}. \
                     Spawns and network polls may fail with EMFILE under load."
                );
                Ok(soft)
            }
        }
    }
    #[cfg(not(unix))]
    {
        Ok(TARGET_SOFT_LIMIT)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// The limit in force after the call is never lower than before, and is at
    /// least the target wherever the host allows it. Asserting the exact value
    /// would pin the CI runner's hard limit rather than our behaviour.
    #[test]
    fn raising_never_lowers_the_limit() {
        use nix::sys::resource::{getrlimit, Resource};
        let (before, hard) = getrlimit(Resource::RLIMIT_NOFILE).unwrap();
        let after = raise_open_file_limit().unwrap();
        assert!(after >= before, "{after} < {before}");
        if hard >= TARGET_SOFT_LIMIT {
            assert!(after >= TARGET_SOFT_LIMIT, "{after} < {TARGET_SOFT_LIMIT}");
        }
    }
}
