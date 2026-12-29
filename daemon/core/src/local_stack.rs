//! Drives the local stack launcher (`scripts/local/stack.mjs`, shipped as
//! `<bundle>/stack.mjs`) for `statecraft local` and the desktop app.
//!
//! The launcher owns the processes (Backend backend, worker, relay, editor and
//! canvas servers). This side only has to start it, wait for its one `ready`
//! line on stdout, point this machine at the deployment it reports, and sign
//! in as its single user. Everything the launcher knows about a running stack
//! is in `<data dir>/stack.json`, so `status` and `stop` work from any process.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use anyhow::{bail, Context, Result};
use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};

use crate::auth::{self, StoredAuth};
use crate::backend_client::BackendHttpClient;
use crate::deployment::{self, DeploymentOverride};

/// The error when `node` is not on PATH. The version is the one
/// `scripts/local/stack.mjs` checks: 22.13 is the first with `node:sqlite`.
pub const NODE_NOT_FOUND: &str =
    "Statecraft needs Node.js 22.13 or later, and `node` was not found on PATH.";

/// What the launcher prints once everything is up (`ready {json}`), and what
/// it records in `stack.json`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ready {
    pub editor_url: Option<String>,
    pub canvas_url: Option<String>,
    pub backend_url: String,
    pub backend_site_url: String,
    pub local_sign_in_secret: String,
    #[serde(default)]
    pub version: Option<String>,
    /// Whether the stack runs folder sync (`statecraft sync --local`) as one
    /// of its children. Absent from an older launcher, which did not.
    #[serde(default)]
    pub sync: bool,
}

#[derive(Debug, Deserialize)]
struct StackState {
    pid: i32,
    ready: Ready,
    /// Set when the launcher has started to stop. The stack is then on its
    /// way out, so a start waits for it rather than using it.
    #[serde(default)]
    stopping: bool,
}

/// `~/.statecraft/local` (or `~/.statecraft-dev/local` for a dev build), so a
/// dev and a prod install keep separate local data like they keep separate
/// sessions.
pub fn data_dir() -> Result<PathBuf> {
    Ok(auth::state_dir()?.join("local"))
}

/// Parent directories of `exe`, both as invoked and after resolving symlinks
/// (deduplicated). On macOS `std::env::current_exe()` keeps symlink paths such
/// as `/usr/local/bin/statecraft`, while `local/` sits next to the real binary.
fn exe_dirs_for(exe: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(d) = exe.parent() {
        dirs.push(d.to_path_buf());
    }
    if let Ok(canon) = exe.canonicalize() {
        if let Some(d) = canon.parent() {
            let d = d.to_path_buf();
            if !dirs.contains(&d) {
                dirs.push(d);
            }
        }
    }
    dirs
}

fn current_exe_dirs() -> Vec<PathBuf> {
    std::env::current_exe()
        .ok()
        .map(|e| exe_dirs_for(&e))
        .unwrap_or_default()
}

/// In-process Tauri resource directory registered by the desktop app during
/// startup. Kept strictly in-process (never read from an environment variable)
/// so an untrusted environment cannot redirect `node`, `stack.mjs`, or the
/// bundled `statecraft` binary.
static RESOURCE_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Record the desktop app's Tauri `resource_dir()` for local-stack lookups.
/// Only the first call takes effect.
pub fn set_resource_dir(dir: PathBuf) {
    let _ = RESOURCE_DIR.set(dir);
}

fn registered_resource_dir() -> Option<&'static Path> {
    RESOURCE_DIR.get().map(PathBuf::as_path)
}

/// Relative resource directories next to an executable's parent directory:
/// - macOS `.app`: `Contents/MacOS/<exe>` -> `../Resources`
/// - Linux `.deb`/`.AppImage`: `usr/bin/<exe>` -> `../lib/<LOG_DIR_NAME>`
fn bundled_resource_dirs_for(exe_dir: &Path) -> [PathBuf; 2] {
    [
        exe_dir.join("../Resources"),
        exe_dir.join("../lib").join(crate::build_info::LOG_DIR_NAME),
    ]
}

/// Find the bundle `npm run build:local` produces. In order: an explicit
/// path, `STATECRAFT_LOCAL_BUNDLE`, the desktop app's registered resource dir,
/// the copy inside the app bundle (`../Resources/local` on macOS,
/// `../lib/<app>/local` on Linux), a `local/` directory beside the executable
/// (including through a `PATH` symlink), and `dist-local/` in the current
/// directory (a source checkout).
pub fn find_bundle(explicit: Option<&Path>) -> Result<PathBuf> {
    let env_bundle = std::env::var_os("STATECRAFT_LOCAL_BUNDLE")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let exe = std::env::current_exe().ok();
    let cwd = std::env::current_dir().ok();
    find_bundle_from(
        explicit,
        env_bundle.as_deref(),
        registered_resource_dir(),
        exe.as_deref(),
        cwd.as_deref(),
    )
}

fn find_bundle_from(
    explicit: Option<&Path>,
    env_bundle: Option<&Path>,
    resource_dir: Option<&Path>,
    exe: Option<&Path>,
    cwd: Option<&Path>,
) -> Result<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(p) = explicit {
        candidates.push(p.to_path_buf());
    } else {
        if let Some(p) = env_bundle {
            candidates.push(p.to_path_buf());
        }
        if let Some(res) = resource_dir {
            candidates.push(res.join("local"));
        }
        if let Some(exe) = exe {
            for dir in exe_dirs_for(exe) {
                for res in bundled_resource_dirs_for(&dir) {
                    candidates.push(res.join("local"));
                }
                candidates.push(dir.join("local"));
            }
        }
        if let Some(cwd) = cwd {
            candidates.push(cwd.join("dist-local"));
        }
    }
    for c in &candidates {
        if c.join("stack.mjs").is_file() && c.join("manifest.json").is_file() {
            return Ok(dunce::canonicalize(c).unwrap_or_else(|_| c.clone()));
        }
    }
    if explicit.is_some() {
        bail!("{} is not a Statecraft local bundle (no stack.mjs / manifest.json).", candidates[0].display());
    }
    bail!(
        "No Statecraft local bundle found. Keep the `local/` folder from the release archive beside \
         the `statecraft` binary (symlink `statecraft` onto PATH rather than copying the binary alone), \
         pass --bundle <dir>, or run `npm run build:local` in a source checkout."
    )
}

/// The Node runtime the desktop app carries (`../Resources/node/bin` on macOS,
/// `../lib/<app>/node/bin` on Linux, or `node/bin` beside the bundled CLI),
/// if this executable is inside one. `None` for a standalone CLI, which uses
/// whatever `node` is on PATH.
pub fn bundled_node_bin_dir() -> Option<PathBuf> {
    let dirs = current_exe_dirs();
    bundled_node_bin_dir_from(registered_resource_dir(), &dirs)
}

fn bundled_node_bin_dir_from(resource_dir: Option<&Path>, exe_dirs: &[PathBuf]) -> Option<PathBuf> {
    #[cfg(windows)]
    let check = |base: &Path| {
        let root = base.join("node");
        if root.join("node.exe").is_file() {
            return Some(root);
        }
        let bin = base.join("node/bin");
        if bin.join("node.exe").is_file() {
            return Some(bin);
        }
        None
    };
    #[cfg(not(windows))]
    let check = |base: &Path| {
        let bin = base.join("node/bin");
        bin.join("node").is_file().then_some(bin)
    };

    if let Some(res) = resource_dir {
        if let Some(found) = check(res) {
            return Some(found);
        }
    }
    for exe_dir in exe_dirs {
        for res in bundled_resource_dirs_for(exe_dir) {
            if let Some(found) = check(&res) {
                return Some(found);
            }
        }
        if let Some(found) = check(exe_dir) {
            return Some(found);
        }
    }
    None
}

/// The `statecraft` CLI the stack's children should run. Inside the desktop app
/// that is the bundled copy in the app's resource dir (`../Resources/statecraft`
/// on macOS, `../lib/<app>/statecraft` on Linux, `statecraft.exe` on Windows),
/// since `current_exe()` there is the tray binary, which has no `sync` or
/// `publish` verb. Anywhere else this process is the CLI.
pub fn statecraft_bin() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    Some(statecraft_bin_from(registered_resource_dir(), &exe))
}

fn statecraft_bin_from(resource_dir: Option<&Path>, exe: &Path) -> PathBuf {
    #[cfg(windows)]
    const BIN_NAME: &str = "statecraft.exe";
    #[cfg(not(windows))]
    const BIN_NAME: &str = "statecraft";

    if let Some(res) = resource_dir {
        let candidate = res.join(BIN_NAME);
        if candidate.is_file() {
            return dunce::canonicalize(&candidate).unwrap_or(candidate);
        }
    }
    // Inside the desktop app's bundle, then beside it (a dev build of the
    // app runs from `target/debug`, next to the CLI), then this binary,
    // which is right when it is the CLI.
    for dir in exe_dirs_for(exe) {
        for res in bundled_resource_dirs_for(&dir) {
            let candidate = res.join(BIN_NAME);
            if candidate.is_file() {
                return dunce::canonicalize(&candidate).unwrap_or(candidate);
            }
        }
        let sibling = dir.join(BIN_NAME);
        if sibling.is_file() {
            return dunce::canonicalize(&sibling).unwrap_or(sibling);
        }
    }
    exe.to_path_buf()
}

/// Options passed through to the launcher.
#[derive(Debug, Default, Clone)]
pub struct StartOptions {
    pub bundle: Option<PathBuf>,
    pub editor_port: Option<u16>,
    pub canvas_port: Option<u16>,
    pub backend_port: Option<u16>,
    /// Run folder sync as a child of the stack (`--sync`).
    pub sync: bool,
}

/// Start the launcher and wait for `ready`. `stderr` receives its progress
/// lines (the CLI inherits them; the tray sends them to its log). Returns the
/// still-running child, which owns the stack: dropping it does not stop the
/// stack, killing it does. If a stack is already running for this data
/// directory, the launcher reports it and exits, and the child returned here
/// has already exited.
pub async fn start(opts: &StartOptions, stderr: Stdio) -> Result<(Child, Ready)> {
    let bundle = find_bundle(opts.bundle.as_deref())?;
    let data = data_dir()?;
    #[cfg(windows)]
    let node_name = "node.exe";
    #[cfg(not(windows))]
    let node_name = "node";
    let node = bundled_node_bin_dir()
        .map(|d| d.join(node_name))
        .unwrap_or_else(|| PathBuf::from(node_name));
    let mut cmd = Command::new(node);
    crate::process_registry::configure_no_window(&mut cmd);
    cmd.arg(bundle.join("stack.mjs"))
        .arg("--bundle")
        .arg(&bundle)
        .arg("--data-dir")
        .arg(&data)
        // The stack lives exactly as long as this process (see stack.mjs).
        .arg("--exit-with-parent");
    if let Some(p) = opts.editor_port {
        cmd.arg("--editor-port").arg(p.to_string());
    }
    if let Some(p) = opts.canvas_port {
        cmd.arg("--canvas-port").arg(p.to_string());
    }
    if let Some(p) = opts.backend_port {
        cmd.arg("--backend-port").arg(p.to_string());
    }
    if opts.sync {
        cmd.arg("--sync");
    }
    // The worker shells out to `statecraft` for design-system builds. Hand it
    // a specific binary so it never picks up a different one on PATH.
    if let Some(bin) = statecraft_bin() {
        cmd.env("STATECRAFT_BIN", bin);
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(stderr);
    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            anyhow::anyhow!(NODE_NOT_FOUND)
        } else {
            anyhow::Error::new(e).context("starting the local stack")
        }
    })?;
    let stdout = child.stdout.take().context("launcher stdout")?;
    let mut lines = BufReader::new(stdout).lines();
    while let Some(line) = lines.next_line().await? {
        if let Some(json) = line.strip_prefix("ready ") {
            let ready: Ready = serde_json::from_str(json).context("parsing the launcher's ready line")?;
            return Ok((child, ready));
        }
    }
    let status = child.wait().await?;
    bail!("The local stack stopped before it was ready ({status}). Its logs are in {}.", data.join("logs").display())
}

/// Point this machine at the stack and sign in as its user. Writes the
/// `deployment` override (shared with the tray through settings.json) and a
/// session into this process's credential store.
pub async fn adopt(ready: &Ready) -> Result<StoredAuth> {
    let (Some(editor), Some(canvas)) = (ready.editor_url.clone(), ready.canvas_url.clone()) else {
        bail!("The local stack is running without its editor (--backend-only).");
    };
    deployment::save_override(&DeploymentOverride {
        backend_url: ready.backend_url.clone(),
        site_url: editor,
        canvas_url: canvas,
        local: true,
    })?;
    let client = BackendHttpClient::new(&ready.backend_url);
    let result = client.sign_in_local(&ready.local_sign_in_secret).await?;
    let tokens = result
        .tokens
        .ok_or_else(|| anyhow::anyhow!("local sign-in returned no tokens"))?;
    let stored = StoredAuth {
        deployment_url: client.base_url().to_string(),
        token: tokens.token,
        refresh_token: tokens.refresh_token,
        user_id: None,
        expired: false,
        expired_at_ms: None,
    };
    auth::save(&stored)?;
    // Ensure the default workspace exists immediately so CLI verbs and
    // `statecraft mcp` (`list_workspaces`, `publish_local_design_system`) work
    // before a browser window has opened `/`.
    let _ = BackendHttpClient::new(&ready.backend_url)
        .with_token(stored.token.clone())
        .mutation("workspaces:ensurePersonal", serde_json::json!({}))
        .await;
    Ok(stored)
}

/// The running stack for this data directory, if any.
/// A stack that has started to stop is not running.
pub fn running() -> Option<(i32, Ready)> {
    let state = launcher()?;
    (!state.stopping).then_some((state.pid, state.ready))
}

/// The launcher recorded for this data directory, if its process is alive,
/// whether or not it has started to stop.
fn launcher() -> Option<StackState> {
    let raw = std::fs::read_to_string(data_dir().ok()?.join("stack.json")).ok()?;
    let state: StackState = serde_json::from_str(&raw).ok()?;
    pid_alive(state.pid).then_some(state)
}

/// What [`stop_and_wait`] found.
#[derive(Debug, PartialEq, Eq)]
pub enum Stopped {
    /// No stack was running.
    NotRunning,
    /// The stack's launcher has exited, after stopping its backend, worker
    /// and relay.
    Stopped,
    /// The launcher was still running when the wait ended.
    StillStopping { pid: i32 },
}

/// The launcher stops each child with SIGTERM and gives it 10 seconds
/// before SIGKILL, so 30 seconds covers a slow stop.
pub const STOP_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

/// Ask a running stack to stop, and wait until its launcher has exited. A
/// `local start` straight after this then starts a new stack, rather than
/// finding the old launcher and reporting it as running.
pub fn stop_and_wait(timeout: std::time::Duration) -> Result<Stopped> {
    let Some(state) = launcher() else {
        return Ok(Stopped::NotRunning);
    };
    let pid = state.pid;
    // A launcher that is already stopping needs no signal, only the wait.
    if !state.stopping {
        stop_pid(pid)?;
    }
    Ok(if wait_until_gone(pid, timeout, std::time::Duration::from_millis(100)) {
        Stopped::Stopped
    } else {
        Stopped::StillStopping { pid }
    })
}

/// Wait until the process `pid` has exited. False when it is still running
/// after `timeout`.
pub fn wait_until_gone(pid: i32, timeout: std::time::Duration, poll: std::time::Duration) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if !pid_alive(pid) {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(poll);
    }
}

/// Ask a running stack to stop. Returns false when none was running. It does
/// not wait: see [`stop_and_wait`].
pub fn stop() -> Result<bool> {
    let Some((pid, _)) = running() else {
        return Ok(false);
    };
    stop_pid(pid)?;
    Ok(true)
}

fn stop_pid(pid: i32) -> Result<()> {
    #[cfg(unix)]
    {
        use nix::sys::signal::{kill, Signal};
        use nix::unistd::Pid;
        kill(Pid::from_raw(pid), Signal::SIGTERM).context("signalling the local stack")?;
        Ok(())
    }
    #[cfg(windows)]
    {
        if pid <= 0 {
            bail!("invalid pid {pid}");
        }
        crate::process_registry::terminate_process_tree(pid as u32);
        Ok(())
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        bail!("Stopping the local stack is not supported on this platform yet.");
    }
}

fn pid_alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    crate::daemon_status::pid_alive(pid as u32)
}

/// Ask a launcher child this process started to stop. SIGTERM rather than
/// `Child::kill` (SIGKILL) on Unix: the launcher stops its backend, worker and
/// relay on SIGTERM, and a SIGKILL would leave them running with nothing to
/// stop them.
pub fn terminate(child: &Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        use nix::sys::signal::{kill, Signal};
        use nix::unistd::Pid;
        let _ = kill(Pid::from_raw(pid as i32), Signal::SIGTERM);
    }
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        crate::process_registry::terminate_process_tree(pid);
    }
    #[cfg(not(any(unix, windows)))]
    let _ = child;
}

/// Where the launcher's progress lines go when no terminal is watching (the
/// desktop app): `<data dir>/logs/launcher.log`, appended.
pub fn launcher_log() -> Result<std::fs::File> {
    let dir = data_dir()?.join("logs");
    std::fs::create_dir_all(&dir)?;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("launcher.log"))
        .context("opening launcher.log")
}

#[cfg(all(test, unix))]
mod stop_wait_tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn the_wait_ends_when_the_process_exits() {
        let mut child = std::process::Command::new("sleep").arg("0.3").spawn().unwrap();
        let pid = child.id() as i32;
        // Reap the child, so it does not stay a zombie that still has a pid.
        let reaper = std::thread::spawn(move || child.wait());
        assert!(wait_until_gone(pid, Duration::from_secs(10), Duration::from_millis(20)));
        reaper.join().unwrap().unwrap();
    }

    #[test]
    fn the_wait_gives_up_on_a_process_that_keeps_running() {
        let mut child = std::process::Command::new("sleep").arg("5").spawn().unwrap();
        let pid = child.id() as i32;
        assert!(!wait_until_gone(pid, Duration::from_millis(150), Duration::from_millis(20)));
        child.kill().unwrap();
        child.wait().unwrap();
    }

    #[test]
    fn find_bundle_resolves_local_beside_symlinked_cli() {
        let tmp = tempfile::tempdir().unwrap();
        let install_dir = tmp.path().join("opt-statecraft");
        let bundle_dir = install_dir.join("local");
        let bin_dir = tmp.path().join("bin");
        let unrelated_cwd = tmp.path().join("project");
        std::fs::create_dir_all(&bundle_dir).unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(&unrelated_cwd).unwrap();

        let real_exe = install_dir.join("statecraft");
        std::fs::write(&real_exe, b"").unwrap();
        std::fs::write(bundle_dir.join("stack.mjs"), b"").unwrap();
        std::fs::write(bundle_dir.join("manifest.json"), b"{}").unwrap();

        let symlink_exe = bin_dir.join("statecraft");
        std::os::unix::fs::symlink(&real_exe, &symlink_exe).unwrap();

        let found = find_bundle_from(None, None, None, Some(&symlink_exe), Some(&unrelated_cwd)).unwrap();
        assert_eq!(found, dunce::canonicalize(&bundle_dir).unwrap());
    }

    #[test]
    fn linux_deb_and_appimage_resource_layout_resolves_bundle_node_and_cli() {
        let tmp = tempfile::tempdir().unwrap();
        let usr_bin = tmp.path().join("usr/bin");
        let usr_lib = tmp.path().join("usr/lib").join(crate::build_info::LOG_DIR_NAME);
        let bundle_dir = usr_lib.join("local");
        let node_bin = usr_lib.join("node/bin");
        std::fs::create_dir_all(&usr_bin).unwrap();
        std::fs::create_dir_all(&bundle_dir).unwrap();
        std::fs::create_dir_all(&node_bin).unwrap();

        let tray_exe = usr_bin.join("statecraft-tray");
        let cli_bin = usr_lib.join("statecraft");
        std::fs::write(&tray_exe, b"").unwrap();
        std::fs::write(&cli_bin, b"").unwrap();
        std::fs::write(node_bin.join("node"), b"").unwrap();
        std::fs::write(bundle_dir.join("stack.mjs"), b"").unwrap();
        std::fs::write(bundle_dir.join("manifest.json"), b"{}").unwrap();

        let found_bundle = find_bundle_from(None, None, None, Some(&tray_exe), None).unwrap();
        assert_eq!(found_bundle, dunce::canonicalize(&bundle_dir).unwrap());

        let found_node = bundled_node_bin_dir_from(None, &exe_dirs_for(&tray_exe)).unwrap();
        assert_eq!(dunce::canonicalize(&found_node).unwrap(), dunce::canonicalize(&node_bin).unwrap());

        let found_cli = statecraft_bin_from(None, &tray_exe);
        assert_eq!(found_cli, dunce::canonicalize(&cli_bin).unwrap());
    }
}
