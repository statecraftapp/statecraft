//! macOS-specific PATH enrichment.
//!
//! macOS apps launched from Finder / dock / `open(1)` inherit a minimal
//! PATH (`/usr/bin:/bin:/usr/sbin:/sbin`); the user's shell profile
//! (.zshrc / .bashrc / .profile) is not sourced. Apps launched from a
//! Terminal session inherit the parent shell's PATH and don't have this
//! problem.
//!
//! The daemon's bundler shells out to `node`, `npm` / `pnpm` / `yarn`,
//! and `npx`, none of which live in the minimal PATH. Without
//! enrichment, every `kind: live` build under the tray app fails with
//! "Node.js not found" even though the user has Node installed.
//!
//! Two-stage enrichment, in priority order:
//!   1. **Login-shell discovery.** Ask the user's `$SHELL` (login form,
//!      sources `.zprofile` / `.bash_profile`) where `node` is. Picks up
//!      nvm / fnm / Volta which install to dynamic, version-specific
//!      paths. Best-effort; failure (no shell, no node, slow shell init)
//!      degrades gracefully to stage 2.
//!   2. **Static prepend.** Add the well-known fixed locations Node
//!      installers and Homebrew use, regardless of whether they exist.
//!      Cheap; covers the 80% case (Apple Silicon Homebrew → Intel
//!      Homebrew → official Node installer → user-local pnpm/yarn/Volta).
//!
//! Called once at daemon startup. Idempotent: calling twice is a no-op.

use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Once;
use std::time::{Duration, Instant};

static INIT: Once = Once::new();

/// Bound on the login-shell probe.
///
/// The probe is a convenience: it makes an nvm, fnm or Volta install visible to
/// a GUI-launched app. It must not be able to hang start-up. It runs from
/// `main()` on the main thread before anything else logs, so an unbounded wait
/// here is invisible from every surface at once: the log stops at the previous
/// instance's last line; `daemon-status.json` still holds the old pid, so
/// `sync status` reports "not running (stale heartbeat, process gone)" about a
/// process that is alive and starting; and `--wait` sits behind a daemon that
/// cannot hear it. Seen once at 4m34s against a shell that answers the same
/// question in 0.4s from a terminal, so the bound makes no attempt to diagnose
/// the cause.
///
/// Ten seconds is well above any healthy shell init and still short enough
/// not to look like a hang.
const LOGIN_SHELL_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// Idempotently augment the process's `PATH` with locations where Node /
/// npm / pnpm / yarn / Volta typically live, plus the user's login-shell
/// `node` directory (resolved at first call). Safe to call from any
/// thread; runs the enrichment once and silently no-ops on subsequent
/// calls. No-op on non-macOS targets.
pub fn ensure_path_for_tooling() {
    INIT.call_once(|| {
        if !cfg!(target_os = "macos") {
            return;
        }
        // A parent that already enriched PATH (the desktop app, handing it to
        // the local stack and its `statecraft sync` child) says so here. The
        // child would otherwise re-run the login-shell probe, up to 10s, on
        // every restart.
        if std::env::var_os(PATH_ENRICHED_ENV).is_some_and(|v| v == "1") {
            return;
        }
        let mut prepend: Vec<String> = Vec::new();
        if let Some(dir) = login_shell_node_dir() {
            prepend.push(dir.to_string_lossy().into_owned());
        }
        // Static well-known dirs. Order: ARM Homebrew first (Apple Silicon
        // is the common dev case), then Intel Homebrew / official Node
        // installer, then user-local Volta. We don't probe for nvm here;
        // nvm version dirs are dynamic and the login-shell discovery above
        // already handles them.
        for p in [
            "/opt/homebrew/bin",
            "/opt/homebrew/sbin",
            "/usr/local/bin",
            "/usr/local/sbin",
        ] {
            prepend.push(p.to_string());
        }
        // Version-manager installs, read from their own on-disk layout.
        //
        // The login-shell probe above covers nvm and fnm only while it answers,
        // and it does not always answer. On a machine where node exists only
        // under nvm (the normal state for an nvm user, with no node in Homebrew
        // or /usr/local) a failed probe takes every `kind: live` build down with
        // "Node.js not found", which started happening once the probe gained a
        // timeout instead of hanging forever.
        //
        // This reads each manager's own layout rather than listing known
        // versions, so a version installed tomorrow is found tomorrow.
        prepend.extend(version_manager_node_dirs());
        if let Some(home) = std::env::var_os("HOME") {
            let home = PathBuf::from(home);
            prepend.push(home.join(".volta/bin").to_string_lossy().into_owned());
            prepend.push(home.join(".bun/bin").to_string_lossy().into_owned());
        }

        let current = std::env::var("PATH").unwrap_or_default();
        let mut parts: Vec<String> = prepend;
        if !current.is_empty() {
            parts.push(current);
        }
        let enriched = parts.join(":");
        // SAFETY: process startup, no other threads racing on env. Even if
        // they did, set_var is atomic enough; we only need the first
        // child-process spawn after this point to see the enriched PATH.
        std::env::set_var("PATH", enriched);
        std::env::set_var(PATH_ENRICHED_ENV, "1");
    });
}

/// Set once `PATH` has been enriched, so child processes can skip the probe.
/// The local stack passes it through to its children.
pub const PATH_ENRICHED_ENV: &str = "STATECRAFT_PATH_ENRICHED";

/// Node directories belonging to a version manager, newest usable first.
///
/// Ordered after the login shell's answer and after the fixed system
/// locations, so it only supplies a `node` that nothing else did and cannot
/// override a version the engineer's own profile selects.
fn version_manager_node_dirs() -> Vec<String> {
    let home = match std::env::var_os("HOME") {
        Some(h) => PathBuf::from(h),
        None => return Vec::new(),
    };
    let mut out: Vec<String> = Vec::new();

    // nvm. `$NVM_DIR/alias/default` holds either a version (`v22.22.0`) or the
    // name of another alias. Only the direct form is followed, because chasing
    // alias chains is nvm's job; an unresolved alias falls through to the
    // newest install below.
    let nvm = std::env::var_os("NVM_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".nvm"));
    let versions = nvm.join("versions/node");
    if let Ok(default) = fs::read_to_string(nvm.join("alias/default")) {
        let name = default.trim();
        if !name.is_empty() {
            let with_v = if name.starts_with('v') {
                name.to_string()
            } else {
                format!("v{name}")
            };
            let bin = versions.join(with_v).join("bin");
            if bin.join("node").exists() {
                out.push(bin.to_string_lossy().into_owned());
            }
        }
    }
    // Every other installed version, newest first. Sorted by parsed version
    // rather than by string, so `v9` doesn't outrank `v22`.
    let mut installed: Vec<(Vec<u64>, PathBuf)> = Vec::new();
    if let Ok(entries) = fs::read_dir(&versions) {
        for entry in entries.flatten() {
            let bin = entry.path().join("bin");
            if !bin.join("node").exists() {
                continue;
            }
            let name = entry.file_name();
            let parsed = name
                .to_string_lossy()
                .trim_start_matches('v')
                .split('.')
                .map(|p| p.parse::<u64>().unwrap_or(0))
                .collect::<Vec<_>>();
            installed.push((parsed, bin));
        }
    }
    installed.sort_by(|a, b| b.0.cmp(&a.0));
    out.extend(
        installed
            .into_iter()
            .map(|(_, bin)| bin.to_string_lossy().into_owned()),
    );

    // fnm keeps a `default` alias symlink in both of the places it may store
    // state, depending on how it was installed.
    for base in [
        home.join(".local/share/fnm"),
        home.join("Library/Application Support/fnm"),
    ] {
        let bin = base.join("aliases/default/bin");
        if bin.join("node").exists() {
            out.push(bin.to_string_lossy().into_owned());
        }
    }
    out
}

/// Ask the user's `$SHELL` (login form) for the directory containing
/// `node`. Returns `None` on any failure: no shell set, shell init
/// timed out, no `node` in the user's profile, and so on. The caller
/// falls back to static path prepending.
fn login_shell_node_dir() -> Option<PathBuf> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string());
    login_shell_node_dir_with(&shell, LOGIN_SHELL_PROBE_TIMEOUT)
}

/// The body of `login_shell_node_dir`, with the shell and the bound passed in
/// so a test can point it at a shell that never answers.
fn login_shell_node_dir_with(shell: &str, timeout: Duration) -> Option<PathBuf> {
    // `-l` for login (sources .zprofile / .bash_profile / .profile),
    // `-c` for one-shot command. `command -v` is the POSIX way to ask
    // "which node?"; suppress stderr so a noisy shell init doesn't
    // swamp the resolved path.
    //
    // Spawned rather than `output()`ed, because `output()` cannot be bounded:
    // it blocks until the child exits and its pipes close, and an arbitrary
    // shell profile cannot be trusted to do either promptly.
    let mut child = std::process::Command::new(shell)
        .args(["-lc", "command -v node 2>/dev/null"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(_) => return None,
        }
        if Instant::now() >= deadline {
            // Kill and reap: leaving it running leaks a process still holding
            // the pipe, which is the failure this bound exists to end.
            let _ = child.kill();
            let _ = child.wait();
            tracing::warn!(
                shell = %shell,
                timeout_secs = timeout.as_secs(),
                "[macos-env] login shell did not answer `command -v node` in time; using the well-known Node install locations instead"
            );
            return None;
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    if !status.success() {
        return None;
    }

    // Read after the wait. The answer is one path, far inside the pipe buffer,
    // and the bound above covers the case where a talkative profile fills it.
    let mut stdout = String::new();
    {
        use std::io::Read;
        child.stdout.as_mut()?.read_to_string(&mut stdout).ok()?;
    }
    let path_str = stdout.trim();
    if path_str.is_empty() {
        return None;
    }
    let node_path = PathBuf::from(path_str);
    node_path.parent().map(|p| p.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_shell(dir: &std::path::Path, name: &str, body: &str) -> PathBuf {
        std::fs::create_dir_all(dir).unwrap();
        let path = dir.join(name);
        std::fs::write(&path, body).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        path
    }

    fn fake_node(dir: &std::path::Path) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("node"), b"#!/bin/sh\n").unwrap();
    }

    /// The second half of the same incident. Bounding the probe is only safe if
    /// failing it still leaves a usable `node`. On an nvm machine there is no
    /// node in Homebrew or /usr/local, so the fixed list finds nothing and
    /// every live build dies on "Node.js not found".
    #[test]
    fn nvm_default_alias_is_found_without_a_shell() {
        let home = std::env::temp_dir().join(format!("sc-nvm-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let versions = home.join(".nvm/versions/node");
        fake_node(&versions.join("v20.11.1/bin"));
        fake_node(&versions.join("v22.22.0/bin"));
        std::fs::create_dir_all(home.join(".nvm/alias")).unwrap();
        std::fs::write(home.join(".nvm/alias/default"), "v20.11.1\n").unwrap();

        let dirs = with_home(&home, version_manager_node_dirs);

        assert_eq!(
            dirs.first().map(String::as_str),
            Some(versions.join("v20.11.1/bin").to_string_lossy().as_ref()),
            "the engineer's own default wins over the newest install"
        );
        let _ = std::fs::remove_dir_all(&home);
    }

    /// No default alias: take the newest, and sort by version rather than by
    /// string so `v9` does not outrank `v22`.
    #[test]
    fn without_an_alias_the_newest_version_leads() {
        let home = std::env::temp_dir().join(format!("sc-nvm-newest-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let versions = home.join(".nvm/versions/node");
        fake_node(&versions.join("v9.11.2/bin"));
        fake_node(&versions.join("v22.22.0/bin"));

        let dirs = with_home(&home, version_manager_node_dirs);

        assert_eq!(
            dirs.first().map(String::as_str),
            Some(versions.join("v22.22.0/bin").to_string_lossy().as_ref()),
            "v22 outranks v9"
        );
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_machine_with_no_version_manager_offers_nothing() {
        let home = std::env::temp_dir().join(format!("sc-nvm-none-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        assert!(with_home(&home, version_manager_node_dirs).is_empty());
        let _ = std::fs::remove_dir_all(&home);
    }

    /// `HOME` is process-global, so these three take a lock rather than racing
    /// each other; cargo runs tests in threads within one process.
    fn with_home<T>(home: &std::path::Path, f: impl FnOnce() -> T) -> T {
        use std::sync::Mutex;
        static HOME_LOCK: Mutex<()> = Mutex::new(());
        let _held = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let previous = std::env::var_os("HOME");
        let previous_nvm = std::env::var_os("NVM_DIR");
        std::env::set_var("HOME", home);
        std::env::remove_var("NVM_DIR");
        let out = f();
        match previous {
            Some(v) => std::env::set_var("HOME", v),
            None => std::env::remove_var("HOME"),
        }
        if let Some(v) = previous_nvm {
            std::env::set_var("NVM_DIR", v);
        }
        out
    }

    /// Regression test: a shell that never answers must not hold up start-up.
    /// Pinned against a stub shell rather than a real one, because the hang this
    /// fixes was environmental and did not reproduce on demand. The test
    /// covers our bound rather than anyone's `.zprofile`.
    #[test]
    fn login_shell_probe_gives_up_rather_than_hanging() {
        let dir = std::env::temp_dir().join(format!("sc-probe-slow-{}", std::process::id()));
        let shell = write_shell(&dir, "slow-shell", "#!/bin/sh\nsleep 60\n");

        let started = Instant::now();
        let got = login_shell_node_dir_with(&shell.to_string_lossy(), Duration::from_millis(300));
        let elapsed = started.elapsed();

        assert!(got.is_none(), "a shell that never answers resolves nothing");
        assert!(
            elapsed < Duration::from_secs(5),
            "the probe must return on its own bound, not the shell's; took {elapsed:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// And the ordinary path still works: a shell that answers is believed.
    #[test]
    fn login_shell_probe_reads_the_directory_the_shell_names() {
        let dir = std::env::temp_dir().join(format!("sc-probe-ok-{}", std::process::id()));
        let shell = write_shell(&dir, "fake-shell", "#!/bin/sh\necho /opt/somewhere/bin/node\n");

        let got = login_shell_node_dir_with(&shell.to_string_lossy(), Duration::from_secs(5));
        assert_eq!(got, Some(PathBuf::from("/opt/somewhere/bin")));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
