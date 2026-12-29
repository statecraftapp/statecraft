//! macOS-specific PATH enrichment for GUI-launched processes.
//!
//! Apps launched from Finder/Dock inherit a minimal PATH (`/usr/bin:/bin:/usr/sbin:/sbin`)
//! without `node`, `npm`/`pnpm`/`yarn`, or `npx`. At startup (idempotently, once):
//!   1. Probe `$SHELL -lc` for `node` to pick up dynamic version-manager paths (nvm/fnm/Volta).
//!   2. Prepend well-known Homebrew, `/usr/local`, version-manager default, Volta, and Bun dirs.

use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Once;
use std::time::{Duration, Instant};

static INIT: Once = Once::new();

/// Upper bound on the login-shell probe.
///
/// Runs on the main thread during startup before logging or heartbeat updates,
/// so an unbounded wait would stall daemon startup invisibly.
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
        // Fallback to version-manager on-disk default aliases (nvm/fnm) in case
        // the login-shell probe timed out or failed on a machine without Homebrew node.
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
        // SAFETY: called once at startup before spawning child processes.
        std::env::set_var("PATH", enriched);
        std::env::set_var(PATH_ENRICHED_ENV, "1");
    });
}

/// Linux GUI-only PATH enrichment (called from `daemon/tray` before spawning
/// threads or child processes; never called from `daemon/cli`).
///
/// Desktop launchers (.desktop files) often inherit a minimal `PATH` without
/// `~/.local/bin`, `~/.nvm`, `~/.local/share/fnm`, `~/.volta/bin`, `~/.bun/bin`,
/// or `~/.cargo/bin`. Unlike macOS, we **append** missing fallback directories
/// after existing `PATH` entries and never spawn a blocking login shell, so
/// active terminal/Nix/version-manager environments are never overridden.
pub fn ensure_linux_gui_path() {
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os(PATH_ENRICHED_ENV).is_some_and(|v| v == "1") {
            return;
        }
        let current_os = std::env::var_os("PATH").unwrap_or_default();
        let mut paths: Vec<PathBuf> = std::env::split_paths(&current_os).collect();
        let mut extra: Vec<PathBuf> = Vec::new();
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            extra.push(home.join(".local/bin"));
            extra.push(home.join(".volta/bin"));
            extra.push(home.join(".bun/bin"));
            extra.push(home.join(".cargo/bin"));
        }
        for dir in version_manager_node_dirs() {
            extra.push(PathBuf::from(dir));
        }
        extra.push(PathBuf::from("/usr/local/bin"));
        for dir in extra {
            if dir.is_dir() && !paths.contains(&dir) {
                paths.push(dir);
            }
        }
        if let Ok(joined) = std::env::join_paths(paths) {
            // SAFETY: called once at startup in main() before spawning threads.
            std::env::set_var("PATH", joined);
            std::env::set_var(PATH_ENRICHED_ENV, "1");
        }
    }
}

/// Set once `PATH` has been enriched, so child processes can skip the probe.
/// The local stack passes it through to its children.
pub const PATH_ENRICHED_ENV: &str = "STATECRAFT_PATH_ENRICHED";

/// Default Node bin directories for nvm (`alias/default`) and fnm (`aliases/default`).
///
/// Ordered after the login-shell probe and system locations so it never overrides
/// the user's shell profile. Only user-configured defaults are returned.
fn version_manager_node_dirs() -> Vec<String> {
    let home = match std::env::var_os("HOME") {
        Some(h) => PathBuf::from(h),
        None => return Vec::new(),
    };
    let mut out: Vec<String> = Vec::new();

    // nvm: follow direct version aliases only (not chained aliases).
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
    // fnm stores its `default` alias symlink in one of two locations depending on install method.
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

/// Ask the user's login `$SHELL` for the directory containing `node`.
/// Returns `None` on failure or timeout; caller falls back to static paths.
fn login_shell_node_dir() -> Option<PathBuf> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string());
    login_shell_node_dir_with(&shell, LOGIN_SHELL_PROBE_TIMEOUT)
}

/// Inner implementation of `login_shell_node_dir` with injectable shell and timeout for tests.
fn login_shell_node_dir_with(shell: &str, timeout: Duration) -> Option<PathBuf> {
    // Spawn + try_wait instead of `output()` so a slow or hung shell profile
    // cannot block indefinitely; stderr is discarded to avoid noisy init output.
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

#[cfg(all(test, unix))]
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

    /// Resolves nvm's `alias/default` on disk without needing a login shell.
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
            dirs,
            vec![versions.join("v20.11.1/bin").to_string_lossy().into_owned()],
            "only the engineer's own default is used"
        );
        let _ = std::fs::remove_dir_all(&home);
    }

    /// No default alias: Statecraft does not choose one of the installed
    /// versions, so nvm supplies no directory.
    #[test]
    fn without_a_default_alias_no_nvm_version_is_chosen() {
        let home = std::env::temp_dir().join(format!("sc-nvm-newest-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let versions = home.join(".nvm/versions/node");
        fake_node(&versions.join("v9.11.2/bin"));
        fake_node(&versions.join("v22.22.0/bin"));

        assert!(with_home(&home, version_manager_node_dirs).is_empty());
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

    /// A shell that never answers must not hold up startup.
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
