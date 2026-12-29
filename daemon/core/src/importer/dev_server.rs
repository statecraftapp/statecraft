//! Repo dev server for a single design system (`build_driver.mjs <input> serve`).
//!
//! Serves components, runtime, and CSS (scanning synced frame folders for Tailwind
//! classes) on `127.0.0.1` only, stopping when stdin closes. Each server runs in its
//! own process group owned by the sync daemon, with a record under
//! `~/.statecraft/dev-servers/` so `statecraft live rm` can stop it ([`stop_for_removed_source`]).

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Child;

#[cfg(unix)]
use nix::sys::signal::{kill, killpg, Signal};
#[cfg(unix)]
use nix::unistd::Pid;

use super::bundler::{dev_server_repo_write_warning, resolve_install_cwd, LiveBundleSpec, RepoWriteProbe};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex, Notify};
use super::native_build::{
    driver_input, parse_result, unbuilt_workspace_package, DriverResult, NativeBuildOptions, BUILD_DRIVER_BUNDLE,
};
use super::BuildWarning;

pub const READY_PREFIX: &str = "STATECRAFT_SERVE_READY ";
pub const WARNING_PREFIX: &str = "STATECRAFT_SERVE_WARNING ";
pub const FAILED_PREFIX: &str = "STATECRAFT_SERVE_FAILED ";
const START_TIMEOUT: Duration = Duration::from_secs(90);
/// The driver's input file, in the server's scratch folder. Its path is on
/// the server's command line, which is how a process is matched to a record.
const INPUT_FILE: &str = "statecraft-serve-input.json";
/// How long a server has to exit after SIGTERM before it is killed.
const STOP_GRACE: Duration = Duration::from_secs(5);

/// What the canvas needs to load frames from the server. Paths are relative
/// to `origin`. Mirrors `ServeReady` in `services/build-driver/src/serve.ts`.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DevServerInfo {
    pub origin: String,
    pub bundler_version: String,
    pub entry: String,
    pub peers: std::collections::BTreeMap<String, String>,
    pub preambles: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<BuildWarning>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plugins: Vec<String>,
}

/// Structured reason a dev server failed to start.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DevServerError {
    pub title: String,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<String>,
}

/// What [`start`] returns when the dev server does not reach ready.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DevServerFailure {
    pub error: DevServerError,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<BuildWarning>,
}

impl DevServerFailure {
    pub fn plain(title: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            error: DevServerError {
                title: title.into(),
                detail: detail.into(),
                suggestion: None,
            },
            warnings: Vec::new(),
        }
    }
}

impl std::fmt::Display for DevServerFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.error.title)?;
        if !self.error.detail.is_empty() {
            write!(f, ": {}", self.error.detail)?;
        }
        if let Some(s) = &self.error.suggestion {
            write!(f, "\n\n{s}")?;
        }
        Ok(())
    }
}

impl std::error::Error for DevServerFailure {}

/// The dev server state recorded in Backend for a design system.
#[derive(Debug, Clone, PartialEq)]
pub enum DevServerRecord {
    Running {
        info: DevServerInfo,
        started_at_ms: f64,
    },
    Failed {
        failure: DevServerFailure,
        started_at_ms: f64,
    },
}

#[derive(Default)]
struct LiveWarnings {
    warnings: Vec<BuildWarning>,
    dirty: bool,
}

fn upsert_warning(list: &mut Vec<BuildWarning>, warning: BuildWarning) -> bool {
    if let Some(existing) = list.iter_mut().find(|w| w.code == warning.code) {
        if existing.message == warning.message {
            return false;
        }
        *existing = warning;
        return true;
    }
    list.push(warning);
    true
}

/// Wakes [`supervise`] when a running dev server emits a live warning.
pub fn warnings_changed() -> &'static Notify {
    static N: std::sync::OnceLock<Notify> = std::sync::OnceLock::new();
    N.get_or_init(Notify::new)
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// A running dev server. Dropping it stops the process.
pub struct DevServer {
    pub info: DevServerInfo,
    pub started_at_ms: f64,
    /// See [`ServePlan::key`].
    pub key: String,
    child: Child,
    /// How it was started, so [`supervise`] can start it again.
    plan: ServePlan,
    /// When [`supervise`] last started it again, so a server that keeps
    /// stopping is restarted at most once every [`RESTART_AFTER`].
    restarted_at: Option<std::time::Instant>,
    /// Whether a crash during the [`RESTART_AFTER`] window has already been
    /// reported to Backend.
    crash_reported: bool,
    live_warnings: Arc<std::sync::Mutex<LiveWarnings>>,
    warning_rx: Option<mpsc::UnboundedReceiver<BuildWarning>>,
}

impl DevServer {
    /// Whether the process is still running.
    pub fn is_running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// Wait for the dev server process to exit and return its exit code.
    pub async fn wait_until_stopped(&mut self) -> Option<i32> {
        self.child.wait().await.ok().and_then(|s| s.code())
    }

    /// Stop the process group in place.
    pub async fn stop_gracefully(&mut self) {
        self.stop_in_place(STOP_GRACE).await;
    }

    /// Excerpt of `dev-server.log` for reporting an unexpected exit.
    pub fn log_excerpt(&self) -> String {
        let log_path = self.plan.scratch.join("dev-server.log");
        let tail = std::fs::read_to_string(log_path).unwrap_or_default();
        super::bundler::error_excerpt(&tail)
    }

    /// Take the live warning receiver, used by `statecraft design-system serve`
    /// to forward live warnings to its caller.
    pub fn take_warning_receiver(&mut self) -> Option<mpsc::UnboundedReceiver<BuildWarning>> {
        self.warning_rx.take()
    }

    fn current_warnings(&self) -> Vec<BuildWarning> {
        self.live_warnings
            .lock()
            .map(|g| g.warnings.clone())
            .unwrap_or_else(|_| self.info.warnings.clone())
    }

    fn current_record(&self) -> DevServerRecord {
        let mut info = self.info.clone();
        info.warnings = self.current_warnings();
        DevServerRecord::Running {
            info,
            started_at_ms: self.started_at_ms,
        }
    }

    fn restore_dirty(&self) {
        if let Ok(mut guard) = self.live_warnings.lock() {
            if !guard.warnings.is_empty() {
                guard.dirty = true;
            }
        }
    }

    fn take_dirty_record(&mut self) -> Option<DevServerRecord> {
        let warnings = {
            let mut guard = self.live_warnings.lock().ok()?;
            if !guard.dirty {
                return None;
            }
            guard.dirty = false;
            guard.warnings.clone()
        };
        self.info.warnings = warnings.clone();
        let mut info = self.info.clone();
        info.warnings = warnings;
        Some(DevServerRecord::Running {
            info,
            started_at_ms: self.started_at_ms,
        })
    }

    /// Stop the server and wait for it to exit, for up to `grace` before
    /// killing it.
    pub async fn stop(mut self, grace: Duration) {
        self.stop_in_place(grace).await;
    }

    async fn stop_in_place(&mut self, grace: Duration) {
        #[cfg(unix)]
        {
            let Some(pid) = self.child.id() else { return };
            let input = self.input_path();
            // The process is this daemon's child and has not been reaped, so its
            // pid, which is also its group id, cannot belong to anything else yet.
            let _ = killpg(Pid::from_raw(pid as i32), Signal::SIGTERM);
            if tokio::time::timeout(grace, self.child.wait()).await.is_err() {
                let _ = killpg(Pid::from_raw(pid as i32), Signal::SIGKILL);
                let _ = self.child.wait().await;
            }
            // A wrapper such as fnm can exit before the node process it started.
            stop_group_members(pid, &input, grace).await;
        }
        #[cfg(not(unix))]
        {
            crate::process_registry::stop_process_group(&mut self.child, grace).await;
        }
        remove_server_folder(&self.plan.scratch);
    }

    fn input_path(&self) -> String {
        self.plan.scratch.join(INPUT_FILE).to_string_lossy().into_owned()
    }
}

/// Remove a stopped dev server's folder, which is inside the repo, and the
/// build folders above it once they are empty. Only a folder named
/// [`super::bundler::DEV_SERVER_FOLDER`] is removed.
fn remove_server_folder(folder: &Path) {
    if folder.file_name().and_then(|n| n.to_str()) != Some(super::bundler::DEV_SERVER_FOLDER) {
        return;
    }
    if let Err(e) = std::fs::remove_dir_all(folder) {
        if e.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!("[dev-server] could not remove {}: {e}", folder.display());
        }
    }
    if let Some(scratch) = folder.parent() {
        super::bundler::remove_empty_scratch(scratch);
    }
}

/// Create the dev server's folder, which is inside the repo, with its
/// `.gitignore`. See [`super::bundler::create_build_folder`].
fn create_server_folder(folder: &Path) -> std::io::Result<()> {
    super::bundler::create_build_folder(folder)
}

/// The `states/` folders of the synced projects that use this design system.
///
/// `workspace_folder` is one workspace's sync folder. Each project folder in
/// it has a `project.json` naming its design system.
pub fn frame_folders(workspace_folder: &Path, design_system_id: &str) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(workspace_folder) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let project = entry.path();
        let Ok(text) = std::fs::read_to_string(project.join("project.json")) else {
            continue;
        };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        if json.get("designSystemId").and_then(serde_json::Value::as_str) != Some(design_system_id) {
            continue;
        }
        let states = project.join("states");
        if states.is_dir() {
            out.push(states.canonicalize().unwrap_or(states));
        }
    }
    out.sort();
    out
}

/// Everything needed to start the server, worked out before the build moves
/// the build spec.
#[derive(Clone)]
pub struct ServePlan {
    repo_root: PathBuf,
    install_cwd: PathBuf,
    config_root: PathBuf,
    scratch: PathBuf,
    input: serde_json::Value,
    /// Only enabled on immutable clones (`serve_manifest`), where mtime tree
    /// walks cannot mistake an author's concurrent IDE save for a plugin write.
    probe_external_repo_writes: bool,
}

impl ServePlan {
    /// Everything that decides how the server starts. A different key means
    /// a running server needs a restart.
    pub fn key(&self) -> String {
        self.input.to_string()
    }
}

/// Plan a dev server for this design system, or `None` when it does not build
/// with the repo's own bundler.
pub fn plan(spec: &LiveBundleSpec<'_>, frame_folders: &[PathBuf], design_system_id: &str) -> Option<ServePlan> {
    plan_with_base(spec, frame_folders, design_system_id, None, None)
}

/// Like [`plan`], for a server reached under a path such as `/dev/<id>/`.
pub fn plan_with_base(
    spec: &LiveBundleSpec<'_>,
    frame_folders: &[PathBuf],
    design_system_id: &str,
    base: Option<&str>,
    port: Option<u16>,
) -> Option<ServePlan> {
    let opts: &NativeBuildOptions = spec.native.as_ref()?;
    if !opts.bundler.is_repo_bundler() {
        return None;
    }
    let install_cwd = resolve_install_cwd(spec.repo_root, spec.install.install_cwd.as_deref()).ok()?;
    crate::node_manager::register_manifest_env(&install_cwd, &spec.install.env);
    crate::node_manager::register_manifest_node(&install_cwd, spec.install.node.as_ref());
    let scratch = spec.scratch.join(super::bundler::DEV_SERVER_FOLDER);
    let mut input = serde_json::to_value(driver_input(spec, opts, &scratch)).ok()?;
    input["frameFolders"] = serde_json::json!(frame_folders
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect::<Vec<_>>());
    input["designSystemId"] = serde_json::json!(design_system_id);
    // Part of the key, so changing `env:` restarts the server. The values
    // reach the process through `register_manifest_env`.
    if !spec.install.env.is_empty() {
        input["env"] = serde_json::json!(spec.install.env);
    }
    // Part of the key too, so changing `node:` restarts the server.
    if let Some(node) = &spec.install.node {
        input["node"] = serde_json::json!({ "manager": node.manager.map(|m| m.name()), "version": node.version });
    }
    // Read by `start`, and part of the key, so changing it restarts the server.
    if let Some(mb) = opts.dev_server_memory_mb {
        input["devServerMemoryMb"] = serde_json::json!(mb);
    }
    if let Some(base) = base {
        input["base"] = serde_json::json!(base);
    }
    if let Some(port) = port {
        input["port"] = serde_json::json!(port);
    }
    Some(ServePlan {
        repo_root: spec.repo_root.to_path_buf(),
        install_cwd,
        config_root: opts.config_root.clone(),
        scratch,
        input,
        probe_external_repo_writes: false,
    })
}

fn build_start_failure(
    stdout: &str,
    stderr: &str,
    timed_out: bool,
    install_cwd: &Path,
    config_root: &Path,
    repo_writes: Option<&RepoWriteProbe>,
) -> DevServerFailure {
    let workspace_pkg_suggestion = |detail: &str| {
        unbuilt_workspace_package(detail, install_cwd, config_root).map(|pkg| {
            format!(
                "The dev server needs a file from `{pkg}`, a package in this repo that has not been built. \
                 Set `install.workspaceBuildCommand` in statecraft.yaml to the command that builds the app's own packages, \
                 such as the repo's Turborepo, Nx or `pnpm --filter` build."
            )
        })
    };
    if let Some(DriverResult::Failure(error, extras)) = parse_result(stdout) {
        let excerpt = super::bundler::error_excerpt(stderr);
        let detail = if excerpt.is_empty() || error.detail.contains(excerpt.trim()) {
            error.detail
        } else if error.detail.is_empty() {
            excerpt
        } else {
            format!("{}\n\n{excerpt}", error.detail)
        };
        let title = if error.title == "Build failed" {
            "The dev server did not start".to_string()
        } else {
            error.title
        };
        let suggestion = workspace_pkg_suggestion(&detail).or(error.suggestion);
        let mut warnings = extras.warnings;
        if !warnings.iter().any(|w| w.code == "repo_modified_by_dev_server") {
            if let Some(probe) = repo_writes {
                warnings.extend(dev_server_repo_write_warning(probe, &extras.plugins));
            }
        }
        return DevServerFailure {
            error: DevServerError { title, detail, suggestion },
            warnings,
        };
    }

    let excerpt = super::bundler::error_excerpt(stderr);
    let detail = if timed_out && excerpt.is_empty() {
        "Timed out waiting for the dev server to listen.".to_string()
    } else {
        excerpt
    };
    let suggestion = workspace_pkg_suggestion(&detail);
    let mut warnings = Vec::new();
    if let Some(probe) = repo_writes {
        warnings.extend(dev_server_repo_write_warning(probe, &[]));
    }
    DevServerFailure {
        error: DevServerError {
            title: "The dev server did not start".to_string(),
            detail,
            suggestion,
        },
        warnings,
    }
}

/// Start the server and wait until it is ready.
pub async fn start(plan: ServePlan) -> Result<DevServer, DevServerFailure> {
    let ServePlan {
        repo_root,
        install_cwd,
        config_root,
        scratch,
        input,
        probe_external_repo_writes,
    } = plan;
    create_server_folder(&scratch).map_err(|e| {
        DevServerFailure::plain("Could not create the dev server folder", format!("{}: {e}", scratch.display()))
    })?;
    let driver = crate::embedded_node::ensure_embedded_bundle("build-driver", BUILD_DRIVER_BUNDLE)
        .await
        .map_err(|e| DevServerFailure::plain("Could not write the build driver", format!("{e:#}")))?;
    let plan = ServePlan {
        repo_root: repo_root.clone(),
        install_cwd: install_cwd.clone(),
        config_root: config_root.clone(),
        scratch: scratch.clone(),
        input: input.clone(),
        probe_external_repo_writes,
    };
    let key = input.to_string();
    let input_path = scratch.join(INPUT_FILE);
    std::fs::write(&input_path, serde_json::to_vec_pretty(&input).expect("serialises"))
        .map_err(|e| DevServerFailure::plain("Could not write the dev server input", e.to_string()))?;
    let log_path = scratch.join("dev-server.log");
    let log = std::fs::File::create(&log_path)
        .map_err(|e| DevServerFailure::plain("Could not write the dev server log", e.to_string()))?;

    let repo_writes = probe_external_repo_writes.then(|| RepoWriteProbe::capture(&repo_root));
    let mut cmd = crate::node_manager::build_command("node", &install_cwd);
    if let Some(mb) = input.get("devServerMemoryMb").and_then(serde_json::Value::as_u64) {
        cmd.arg(format!("--max-old-space-size={mb}"));
    }
    cmd.arg(&driver)
        .arg(&input_path)
        .arg("serve")
        .current_dir(&config_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(log))
        .kill_on_drop(true);
    // Its own process group on Unix, so stopping it also stops the node process
    // behind an fnm, Volta or nvm wrapper.
    #[cfg(unix)]
    cmd.process_group(0);
    crate::process_registry::configure_no_window(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| DevServerFailure::plain("Could not start the dev server", e.to_string()))?;
    let stdout = child.stdout.take().expect("stdout is piped");
    let mut lines = BufReader::new(stdout).lines();
    let mut startup_stdout = String::new();
    let mut last_result_line: Option<String> = None;

    let ready = tokio::time::timeout(START_TIMEOUT, async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(json) = line.strip_prefix(READY_PREFIX) {
                return serde_json::from_str::<DevServerInfo>(json).ok();
            }
            if line.starts_with("STATECRAFT_BUILD_RESULT ") {
                last_result_line = Some(line.clone());
            }
            startup_stdout.push_str(&line);
            startup_stdout.push('\n');
            if startup_stdout.len() > 65_536 {
                let drop_to = startup_stdout[startup_stdout.len() - 32_768..]
                    .find('\n')
                    .map(|i| startup_stdout.len() - 32_768 + i + 1)
                    .unwrap_or(startup_stdout.len() - 32_768);
                startup_stdout.drain(..drop_to);
            }
        }
        None
    })
    .await;
    let mut info = match ready {
        Ok(Some(info)) => info,
        res => {
            let pid = child.id();
            let _ = child.kill().await;
            let _ = child.wait().await;
            if let Some(pid) = pid {
                #[cfg(unix)]
                {
                    let input_str = input_path.to_string_lossy().into_owned();
                    stop_group_members(pid, &input_str, STOP_GRACE).await;
                }
                #[cfg(windows)]
                {
                    let _ = tokio::task::spawn_blocking(move || {
                        crate::process_registry::terminate_process_tree(pid);
                    })
                    .await;
                }
            }
            if let Some(result_line) = last_result_line {
                if !startup_stdout.contains(&result_line) {
                    startup_stdout.push_str(&result_line);
                    startup_stdout.push('\n');
                }
            }
            let tail = std::fs::read_to_string(&log_path).unwrap_or_default();
            return Err(build_start_failure(
                &startup_stdout,
                &tail,
                res.is_err(),
                &install_cwd,
                &config_root,
                repo_writes.as_ref(),
            ));
        }
    };
    if let Some(probe) = repo_writes.as_ref() {
        if !info.warnings.iter().any(|w| w.code == "repo_modified_by_dev_server") {
            if let Some(w) = dev_server_repo_write_warning(probe, &info.plugins) {
                info.warnings.push(w);
            }
        }
    }
    let started_at_ms = now_ms();
    let live_warnings = Arc::new(std::sync::Mutex::new(LiveWarnings {
        warnings: info.warnings.clone(),
        dirty: false,
    }));
    let (warning_tx, warning_rx) = mpsc::unbounded_channel();
    // Keep reading stdout so the pipe never fills and blocks the server, and
    // capture live warnings emitted while the server runs.
    let log_path_for_task = log_path.clone();
    let live_warnings_for_task = Arc::clone(&live_warnings);
    tokio::spawn(async move {
        let mut out = tokio::fs::OpenOptions::new().append(true).open(&log_path_for_task).await.ok();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(json) = line.strip_prefix(WARNING_PREFIX) {
                if let Ok(warning) = serde_json::from_str::<BuildWarning>(json) {
                    let changed = live_warnings_for_task
                        .lock()
                        .map(|mut g| {
                            let c = upsert_warning(&mut g.warnings, warning.clone());
                            if c {
                                g.dirty = true;
                            }
                            c
                        })
                        .unwrap_or(false);
                    if changed {
                        let _ = warning_tx.send(warning);
                        warnings_changed().notify_one();
                    }
                    continue;
                }
            }
            if let Some(f) = out.as_mut() {
                let _ = f.write_all(format!("{line}\n").as_bytes()).await;
            }
        }
        // Wake supervision immediately when the server process exits.
        warnings_changed().notify_one();
    });
    Ok(DevServer {
        info,
        started_at_ms,
        key,
        child,
        plan,
        restarted_at: None,
        crash_reported: false,
        live_warnings,
        warning_rx: Some(warning_rx),
    })
}

enum TrackedServer {
    Running(DevServer),
    Failed,
}

type Running = Mutex<HashMap<(String, String), TrackedServer>>;

fn running() -> &'static Running {
    static R: std::sync::OnceLock<Running> = std::sync::OnceLock::new();
    R.get_or_init(|| Mutex::new(HashMap::new()))
}

/// What changed after [`ensure`].
pub enum Ensured {
    /// The right server was already running with unchanged warnings.
    Unchanged,
    /// A server started, restarted with new settings, or updated its warnings.
    Started(DevServerRecord),
    /// No server should run, and any running or failed record was cleared.
    Stopped,
}

/// Make sure the right dev server runs for `slug`: start one, restart one
/// whose settings changed, or stop one that should no longer run.
pub async fn ensure(workspace_id: &str, slug: &str, plan: Option<ServePlan>) -> Result<Ensured, DevServerFailure> {
    let id = (workspace_id.to_string(), slug.to_string());
    let mut map = running().lock().await;
    let Some(plan) = plan else {
        return Ok(match map.remove(&id) {
            Some(TrackedServer::Running(server)) => {
                server.stop(STOP_GRACE).await;
                remove_record(workspace_id, slug);
                Ensured::Stopped
            }
            Some(TrackedServer::Failed) => Ensured::Stopped,
            None => Ensured::Unchanged,
        });
    };
    if let Some(TrackedServer::Running(current)) = map.get_mut(&id) {
        if current.key == plan.key() && current.is_running() {
            return Ok(match current.take_dirty_record() {
                Some(record) => Ensured::Started(record),
                None => Ensured::Unchanged,
            });
        }
    }
    // Stop the old one first so the new one does not race it for files.
    if let Some(TrackedServer::Running(old)) = map.remove(&id) {
        old.stop(STOP_GRACE).await;
        remove_record(workspace_id, slug);
    }
    match start(plan).await {
        Ok(server) => {
            write_record(workspace_id, slug, &server);
            let record = server.current_record();
            map.insert(id, TrackedServer::Running(server));
            Ok(Ensured::Started(record))
        }
        Err(failure) => {
            map.insert(id, TrackedServer::Failed);
            Err(failure)
        }
    }
}

/// Whether this process currently runs a live dev server for `(workspace_id, slug)`.
pub async fn is_running_in_process(workspace_id: &str, slug: &str) -> bool {
    let id = (workspace_id.to_string(), slug.to_string());
    let mut map = running().lock().await;
    match map.get_mut(&id) {
        Some(TrackedServer::Running(s)) => s.is_running(),
        _ => false,
    }
}

/// Restore the dirty-warnings flag when sending an update to Backend failed.
pub async fn mark_warnings_unsent(workspace_id: &str, slug: &str) {
    let id = (workspace_id.to_string(), slug.to_string());
    let map = running().lock().await;
    if let Some(TrackedServer::Running(s)) = map.get(&id) {
        s.restore_dirty();
    }
}

/// Least time between two starts of a dev server that keeps stopping.
const RESTART_AFTER: Duration = Duration::from_secs(120);

/// Restart this workspace's dev servers that have stopped, or whose frame
/// folders changed because a project was added or removed, and flush any new
/// live warnings. `None` means the source was unregistered and its record
/// should be cleared.
pub async fn supervise(
    workspace_id: &str,
    workspace_folder: &Path,
) -> Vec<(String, Option<DevServerRecord>)> {
    let registered: Option<std::collections::HashSet<String>> =
        crate::live_source::registry::read().ok().map(|entries| {
            entries
                .into_iter()
                .filter(|e| e.workspace_id == workspace_id)
                .map(|e| e.slug)
                .collect()
        });
    let mut map = running().lock().await;
    let mut out = Vec::new();
    let ids: Vec<_> = map.keys().filter(|(ws, _)| ws == workspace_id).cloned().collect();
    for id in ids {
        if registered.as_ref().is_some_and(|set| !set.contains(&id.1)) {
            if let Some(TrackedServer::Running(server)) = map.remove(&id) {
                server.stop(STOP_GRACE).await;
            }
            remove_record(&id.0, &id.1);
            out.push((id.1, None));
            continue;
        }
        let Some(TrackedServer::Running(current)) = map.get_mut(&id) else { continue };
        let mut plan = current.plan.clone();
        if let Some(ds) = plan.input.get("designSystemId").and_then(serde_json::Value::as_str) {
            let folders = frame_folders(workspace_folder, ds);
            plan.input["frameFolders"] = serde_json::json!(folders
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect::<Vec<_>>());
        }
        let stopped = !current.is_running();
        let changed = plan.key() != current.key;
        if !stopped && !changed {
            if let Some(record) = current.take_dirty_record() {
                out.push((id.1.clone(), Some(record)));
            }
            continue;
        }
        if stopped && current.restarted_at.is_some_and(|t| t.elapsed() < RESTART_AFTER) {
            if !current.crash_reported {
                current.crash_reported = true;
                current.stop_in_place(STOP_GRACE).await;
                remove_record(&id.0, &id.1);
                let excerpt = current.log_excerpt();
                let detail = if excerpt.is_empty() {
                    "The dev server exited unexpectedly.".to_string()
                } else {
                    excerpt
                };
                let failure = DevServerFailure {
                    error: DevServerError {
                        title: "The dev server stopped".to_string(),
                        detail,
                        suggestion: None,
                    },
                    warnings: current.current_warnings(),
                };
                out.push((
                    id.1.clone(),
                    Some(DevServerRecord::Failed {
                        failure,
                        started_at_ms: now_ms(),
                    }),
                ));
            }
            continue;
        }
        let slug = id.1.clone();
        if stopped {
            tracing::warn!("[dev-server] `{slug}` stopped. Starting it again.");
        } else {
            tracing::info!("[dev-server] `{slug}` has new frame folders. Restarting it.");
        }
        // Stop the old process first so the new one does not race it for
        // files. Keep its entry if the new one fails, so the backoff applies.
        current.stop_in_place(STOP_GRACE).await;
        remove_record(&id.0, &id.1);
        match start(plan).await {
            Ok(mut server) => {
                write_record(&id.0, &id.1, &server);
                let record = server.current_record();
                server.restarted_at = Some(std::time::Instant::now());
                map.insert(id, TrackedServer::Running(server));
                out.push((slug, Some(record)));
            }
            Err(failure) => {
                tracing::warn!("[dev-server] `{slug}` did not start: {failure}");
                if let Some(TrackedServer::Running(current)) = map.get_mut(&id) {
                    current.restarted_at = Some(std::time::Instant::now());
                    current.crash_reported = true;
                }
                out.push((slug, Some(DevServerRecord::Failed { failure, started_at_ms: now_ms() })));
            }
        }
    }
    out
}

/// Stop every dev server for a workspace. Returns the slugs stopped or cleared.
pub async fn stop_workspace(workspace_id: &str) -> Vec<String> {
    let mut map = running().lock().await;
    let ids: Vec<_> = map.keys().filter(|(ws, _)| ws == workspace_id).cloned().collect();
    for id in &ids {
        if let Some(TrackedServer::Running(server)) = map.remove(id) {
            server.stop(STOP_GRACE).await;
        }
        remove_record(&id.0, &id.1);
    }
    ids.into_iter().map(|(_, slug)| slug).collect()
}

/// Start a dev server for the design system that `manifest_path` describes,
/// in a checkout whose dependencies are already installed (by
/// `statecraft publish`). Used by `statecraft design-system serve`.
pub async fn serve_manifest(
    manifest_path: &Path,
    slug: &str,
    design_system_id: &str,
    base: Option<&str>,
    port: Option<u16>,
) -> Result<DevServer, DevServerFailure> {
    let manifest = crate::live_source::manifest::load_manifest(manifest_path)
        .map_err(|e| DevServerFailure::plain("Could not read the manifest", format!("{e:#}")))?;
    let repo_root = manifest.path.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
    let scratch = super::bundler::scratch_dir_for(
        &repo_root,
        manifest.install.install_cwd.as_deref(),
        slug,
        super::bundler::CI_SCRATCH_DIR,
    );
    let inputs = manifest.bundle_inputs();
    let spec = inputs.live_spec(&repo_root, scratch, manifest.unocss_extra_safelist.clone(), false);
    let mut plan = plan_with_base(&spec, &[], design_system_id, base, port).ok_or_else(|| {
        DevServerFailure::plain(
            "This design system has no dev server",
            "Dev servers need `build.bundler` set to `vite`, `webpack`, `rspack`, `rsbuild`, `nextjs`, `rollup`, `tsup`, `tsdown`, `nuxt` or `astro` in statecraft.yaml.",
        )
    })?;
    plan.probe_external_repo_writes = true;
    start(plan).await
}

// Records and stop requests for `statecraft live rm` (file-based IPC in `~/.statecraft/`):
// - `dev-servers/<workspace>__<slug>.json`: running server pid, start time, and input file.
// - `dev-server-stop-requests/<workspace>__<slug>.json`: CLI stop request polled every `STOP_REQUEST_POLL`.
//
// A process matches a record only if its command line contains the unique scratch input
// file (and, for the group leader, its start time matches), preventing signalling recycled PIDs.

const RECORD_DIR: &str = "dev-servers";
const STOP_REQUEST_DIR: &str = "dev-server-stop-requests";
/// How often the daemon checks for stop requests.
pub const STOP_REQUEST_POLL: Duration = Duration::from_millis(500);
/// A request older than this is ignored. It was left while no daemon ran.
const STOP_REQUEST_TTL: Duration = Duration::from_secs(60);
/// How long `live rm` waits for the daemon to stop a server before stopping
/// it from the record.
const DAEMON_STOP_WAIT: Duration = Duration::from_secs(10);

/// A dev server's process, as the daemon recorded it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProcessRecord {
    /// The process id, which is also its process group id.
    pub pid: u32,
    /// The start time `ps -o lstart=` gave when the server started.
    pub started: String,
    /// The input file on its command line.
    pub input: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StopRequest {
    workspace_id: String,
    slug: String,
}

fn file_name(workspace_id: &str, slug: &str) -> String {
    let safe = |s: &str| -> String {
        s.chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect()
    };
    format!("{}__{}.json", safe(workspace_id), safe(slug))
}

fn record_path_in(state: &Path, workspace_id: &str, slug: &str) -> PathBuf {
    state.join(RECORD_DIR).join(file_name(workspace_id, slug))
}

fn stop_request_path_in(state: &Path, workspace_id: &str, slug: &str) -> PathBuf {
    state.join(STOP_REQUEST_DIR).join(file_name(workspace_id, slug))
}

fn write_json(path: &Path, value: &impl Serialize) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, serde_json::to_vec(value).expect("serialises"))
}

fn write_record(workspace_id: &str, slug: &str, server: &DevServer) {
    let Ok(state) = crate::auth::state_dir() else { return };
    let Some(pid) = server.child.id() else { return };
    let Some(started) = process_start_time(pid) else {
        tracing::warn!(
            "[dev-server] could not read the start time of `{slug}` (pid {pid}). \
             `design-system stop-building` cannot stop it while the daemon is not running."
        );
        return;
    };
    let record = ProcessRecord { pid, started, input: server.input_path() };
    if let Err(e) = write_json(&record_path_in(&state, workspace_id, slug), &record) {
        tracing::warn!("[dev-server] could not record `{slug}`: {e}");
    }
}

fn remove_record(workspace_id: &str, slug: &str) {
    if let Ok(state) = crate::auth::state_dir() {
        let _ = std::fs::remove_file(record_path_in(&state, workspace_id, slug));
    }
}

fn read_record_in(state: &Path, workspace_id: &str, slug: &str) -> Option<ProcessRecord> {
    let raw = std::fs::read(record_path_in(state, workspace_id, slug)).ok()?;
    serde_json::from_slice(&raw).ok()
}

#[cfg(unix)]
fn ps(args: &[&str]) -> Option<String> {
    let out = std::process::Command::new("ps")
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// When the process started, or `None` if it is not running.
#[cfg(unix)]
fn process_start_time(pid: u32) -> Option<String> {
    let out = ps(&["-o", "lstart=", "-p", &pid.to_string()])?;
    let t = out.trim();
    (!t.is_empty()).then(|| t.to_string())
}

/// When the process started (Win32 `FILETIME` creation timestamp), or `None` if
/// it is not running.
#[cfg(windows)]
fn process_start_time(pid: u32) -> Option<String> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    if pid == 0 {
        return None;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut exit_code: u32 = 0;
        let alive = GetExitCodeProcess(handle, &mut exit_code) != 0
            && exit_code == STILL_ACTIVE as u32;
        if !alive {
            CloseHandle(handle);
            return None;
        }
        let mut creation: FILETIME = std::mem::zeroed();
        let mut exit: FILETIME = std::mem::zeroed();
        let mut kernel: FILETIME = std::mem::zeroed();
        let mut user: FILETIME = std::mem::zeroed();
        let ok = GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user);
        CloseHandle(handle);
        if ok == 0 {
            return None;
        }
        let ticks = ((creation.dwHighDateTime as u64) << 32) | (creation.dwLowDateTime as u64);
        Some(ticks.to_string())
    }
}

#[cfg(not(any(unix, windows)))]
fn process_start_time(_pid: u32) -> Option<String> {
    None
}

/// The processes in group `pgid` whose command line holds `input`.
#[cfg(unix)]
fn group_members(pgid: u32, input: &str) -> Vec<u32> {
    let Some(out) = ps(&["-A", "-ww", "-o", "pid=,pgid=,command="]) else { return Vec::new() };
    parse_group_members(&out, pgid, input)
}

#[cfg(any(unix, test))]
fn parse_group_members(ps_output: &str, pgid: u32, input: &str) -> Vec<u32> {
    ps_output
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let pid: u32 = parts.next()?.parse().ok()?;
            let group: u32 = parts.next()?.parse().ok()?;
            let command = parts.collect::<Vec<_>>().join(" ");
            (group == pgid && command.contains(input)).then_some(pid)
        })
        .collect()
}

/// The recorded server's processes that are still running. Empty when the
/// recorded process id now belongs to a different process.
fn live_processes(record: &ProcessRecord) -> Vec<u32> {
    if record.input.is_empty() {
        return Vec::new();
    }
    #[cfg(unix)]
    {
        // A running leader with another start time is a different process that
        // was given the same id. The system does not reuse a group's id while
        // any of its members runs, so nothing of the server is left.
        if let Some(started) = process_start_time(record.pid) {
            if started != record.started {
                return Vec::new();
            }
        }
        group_members(record.pid, &record.input)
    }
    #[cfg(not(unix))]
    {
        match process_start_time(record.pid) {
            Some(started) if started == record.started => vec![record.pid],
            _ => Vec::new(),
        }
    }
}

/// SIGTERM the group's processes whose command line holds `input`, wait up
/// to `grace` for them to exit, then SIGKILL any left.
#[cfg(unix)]
async fn stop_group_members(pgid: u32, input: &str, grace: Duration) {
    let record = ProcessRecord { pid: pgid, started: String::new(), input: input.to_string() };
    stop_matching(&record, grace, |r| group_members(r.pid, &r.input)).await;
}

/// Stop each process `find` returns, waiting up to `grace` on Unix before
/// SIGKILL. Returns whether there was anything to stop.
async fn stop_matching(record: &ProcessRecord, grace: Duration, find: impl Fn(&ProcessRecord) -> Vec<u32>) -> bool {
    let first = find(record);
    if first.is_empty() {
        return false;
    }
    #[cfg(unix)]
    {
        for pid in &first {
            let _ = kill(Pid::from_raw(*pid as i32), Signal::SIGTERM);
        }
        let deadline = std::time::Instant::now() + grace;
        loop {
            let left = find(record);
            if left.is_empty() {
                return true;
            }
            if std::time::Instant::now() >= deadline {
                for pid in left {
                    let _ = kill(Pid::from_raw(pid as i32), Signal::SIGKILL);
                }
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    #[cfg(windows)]
    {
        let _ = grace;
        for pid in first {
            let _ = tokio::task::spawn_blocking(move || {
                crate::process_registry::terminate_process_tree(pid);
            })
            .await;
        }
        true
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (first, grace);
        false
    }
}

/// Stop the server for `(workspace_id, slug)` if this process runs it, or
/// else the one its record names. Removes the record.
async fn stop_one(workspace_id: &str, slug: &str) {
    let id = (workspace_id.to_string(), slug.to_string());
    let owned = running().lock().await.remove(&id);
    match owned {
        Some(TrackedServer::Running(server)) => server.stop(STOP_GRACE).await,
        Some(TrackedServer::Failed) | None => {
            if let Some(record) = crate::auth::state_dir().ok().and_then(|s| read_record_in(&s, workspace_id, slug)) {
                stop_matching(&record, STOP_GRACE, live_processes).await;
            }
        }
    }
    remove_record(workspace_id, slug);
}

/// Stop each dev server in `workspace_id` that `live rm` asked to stop.
/// Called by the daemon every [`STOP_REQUEST_POLL`]. Returns the slugs it
/// stopped, so the caller can tell the server they are gone.
pub async fn handle_stop_requests(workspace_id: &str) -> Vec<String> {
    let Ok(state) = crate::auth::state_dir() else { return Vec::new() };
    let Ok(entries) = std::fs::read_dir(state.join(STOP_REQUEST_DIR)) else { return Vec::new() };
    let mut stopped = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(raw) = std::fs::read(&path) else { continue };
        let Ok(request) = serde_json::from_slice::<StopRequest>(&raw) else {
            let _ = std::fs::remove_file(&path);
            continue;
        };
        if request.workspace_id != workspace_id {
            continue;
        }
        let fresh = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|m| std::time::SystemTime::now().duration_since(m).ok())
            .is_some_and(|age| age <= STOP_REQUEST_TTL);
        let _ = std::fs::remove_file(&path);
        if !fresh {
            continue;
        }
        tracing::info!("[dev-server] stopping `{}` because it was removed", request.slug);
        stop_one(workspace_id, &request.slug).await;
        stopped.push(request.slug);
    }
    stopped
}

/// What [`stop_for_removed_source`] did.
#[derive(Debug, PartialEq, Eq)]
pub enum RemovedSourceStop {
    /// No dev server was running for it.
    NotRunning,
    /// The sync daemon stopped it.
    StoppedByDaemon,
    /// It was stopped from its record, because no daemon was running or the
    /// daemon did not stop it in time.
    StoppedFromRecord,
}

/// Stop the dev server of a design system that `live rm` removed, and wait
/// until it has exited.
///
/// When a sync daemon is running, this asks it to stop the server, so the
/// daemon also forgets it and does not start it again. If no daemon is
/// running, or it has not stopped the server after [`DAEMON_STOP_WAIT`], the
/// server is stopped from its record.
pub async fn stop_for_removed_source(workspace_id: &str, slug: &str) -> anyhow::Result<RemovedSourceStop> {
    let state = crate::auth::state_dir()?;
    let daemon = crate::sync_lock::current_holder().is_some();
    stop_for_removed_source_in(&state, workspace_id, slug, daemon, DAEMON_STOP_WAIT, live_processes).await
}

async fn stop_for_removed_source_in(
    state: &Path,
    workspace_id: &str,
    slug: &str,
    daemon_running: bool,
    daemon_wait: Duration,
    find: impl Fn(&ProcessRecord) -> Vec<u32>,
) -> anyhow::Result<RemovedSourceStop> {
    let record_path = record_path_in(state, workspace_id, slug);
    let request_path = stop_request_path_in(state, workspace_id, slug);
    let live_record = read_record_in(state, workspace_id, slug).filter(|r| !find(r).is_empty());
    let Some(record) = live_record else {
        let _ = std::fs::remove_file(&record_path);
        // Even with no running process, notify a running daemon so it purges
        // any failed or backoff-parked entry and clears `personalDevServers`.
        if daemon_running {
            write_json(
                &request_path,
                &StopRequest { workspace_id: workspace_id.to_string(), slug: slug.to_string() },
            )?;
            let wait = daemon_wait.min(Duration::from_millis(1200));
            let deadline = std::time::Instant::now() + wait;
            while std::time::Instant::now() < deadline {
                if !request_path.exists() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            let _ = std::fs::remove_file(&request_path);
        }
        return Ok(RemovedSourceStop::NotRunning);
    };
    if daemon_running {
        write_json(
            &request_path,
            &StopRequest { workspace_id: workspace_id.to_string(), slug: slug.to_string() },
        )?;
        let deadline = std::time::Instant::now() + daemon_wait;
        while std::time::Instant::now() < deadline {
            if find(&record).is_empty() {
                let _ = std::fs::remove_file(&request_path);
                return Ok(RemovedSourceStop::StoppedByDaemon);
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let _ = std::fs::remove_file(&request_path);
    }
    stop_matching(&record, STOP_GRACE, &find).await;
    let _ = std::fs::remove_file(&record_path);
    if !find(&record).is_empty() {
        anyhow::bail!("The dev server for `{slug}` (process {}) did not stop.", record.pid);
    }
    Ok(RemovedSourceStop::StoppedFromRecord)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A stopped server's files are in the repo, so they go with it.
    #[test]
    fn stopping_a_server_removes_its_folder_from_the_repo() {
        let repo = tempfile::tempdir().unwrap();
        let scratch = super::super::bundler::scratch_dir_for(repo.path(), None, "ui", super::super::bundler::LIVE_SCRATCH_DIR);
        let serve = scratch.join(super::super::bundler::DEV_SERVER_FOLDER);
        std::fs::create_dir_all(serve.join("live-frames")).unwrap();
        std::fs::write(scratch.parent().unwrap().join(".gitignore"), "*\n").unwrap();
        remove_server_folder(&serve);
        assert!(!repo.path().join(super::super::bundler::LIVE_SCRATCH_DIR).exists());

        // Any other folder is never removed.
        let other = repo.path().join("src");
        std::fs::create_dir_all(&other).unwrap();
        remove_server_folder(&other);
        assert!(other.exists());
    }

    /// The dev server's folder is inside the repo, so it must never show in
    /// `git status`. A build that ran before the server started has removed
    /// the scratch folder and its `.gitignore`, and stopping the server for a
    /// restart removes them too.
    #[test]
    fn the_server_folder_is_gitignored_after_a_build_and_after_a_restart() {
        use super::super::bundler::{move_build_files, scratch_dir_for, DEV_SERVER_FOLDER, LIVE_SCRATCH_DIR};
        let repo = tempfile::tempdir().unwrap();
        let gitignore = repo.path().join(LIVE_SCRATCH_DIR).join(".gitignore");
        let scratch = scratch_dir_for(repo.path(), None, "ui", LIVE_SCRATCH_DIR);
        let serve = scratch.join(DEV_SERVER_FOLDER);

        // A build with no dev server running: its files move out of the repo
        // and the scratch folder goes.
        std::fs::create_dir_all(&scratch).unwrap();
        std::fs::write(&gitignore, "*\n").unwrap();
        std::fs::write(scratch.join("statecraft-entry.js"), "").unwrap();
        let kept = tempfile::tempdir().unwrap();
        move_build_files(&scratch, kept.path());
        assert!(!repo.path().join(LIVE_SCRATCH_DIR).exists());

        create_server_folder(&serve).unwrap();
        assert_eq!(std::fs::read_to_string(&gitignore).ok().as_deref(), Some("*\n"), "after a build");

        remove_server_folder(&serve);
        create_server_folder(&serve).unwrap();
        assert_eq!(std::fs::read_to_string(&gitignore).ok().as_deref(), Some("*\n"), "after a restart");
    }

    /// Start a process in its own group whose command line holds `input`,
    /// like a dev server.
    #[cfg(unix)]
    fn spawn_fake_server(input: &str) -> std::process::Child {
        use std::os::unix::process::CommandExt;
        std::process::Command::new("sh")
            .args(["-c", "sleep 60; true", input])
            .process_group(0)
            .spawn()
            .unwrap()
    }

    #[cfg(unix)]
    fn record_for(child: &std::process::Child, input: &str) -> ProcessRecord {
        let pid = child.id();
        ProcessRecord { pid, started: process_start_time(pid).unwrap(), input: input.to_string() }
    }

    #[cfg(unix)]
    fn reap_in_background(mut child: std::process::Child) -> std::thread::JoinHandle<()> {
        std::thread::spawn(move || {
            let _ = child.wait();
        })
    }

    #[test]
    fn group_members_match_on_group_and_input() {
        let out = "  10    10 node /tmp/a/serve/statecraft-serve-input.json serve\n\
                   11    10 /bin/esbuild --service\n\
                   12    12 node /tmp/a/serve/statecraft-serve-input.json serve\n\
                   13    10 node /tmp/b/serve/statecraft-serve-input.json serve\n";
        assert_eq!(parse_group_members(out, 10, "/tmp/a/serve/statecraft-serve-input.json"), vec![10]);
    }

    #[cfg(unix)]
    #[test]
    fn a_reused_process_id_never_matches() {
        let input = format!("/tmp/statecraft-test-{}/serve/{INPUT_FILE}", std::process::id());
        let child = spawn_fake_server(&input);
        let mut record = record_for(&child, &input);
        assert_eq!(live_processes(&record), vec![child.id()]);

        // Same id, another start time: a different process.
        record.started = "Thu Jan  1 00:00:00 1970".into();
        assert!(live_processes(&record).is_empty());

        // Same id and start time, another input file: another design system.
        let mut other = record_for(&child, &input);
        other.input = "/tmp/elsewhere/serve/statecraft-serve-input.json".into();
        assert!(live_processes(&other).is_empty());

        let _ = kill(Pid::from_raw(child.id() as i32), Signal::SIGKILL);
        reap_in_background(child).join().unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn without_a_daemon_the_recorded_process_is_stopped() {
        let state = tempfile::tempdir().unwrap();
        let input = state.path().join("serve").join(INPUT_FILE).to_string_lossy().into_owned();
        let child = spawn_fake_server(&input);
        let record = record_for(&child, &input);
        write_json(&record_path_in(state.path(), "ws1", "vben"), &record).unwrap();
        let reaper = reap_in_background(child);

        let outcome = stop_for_removed_source_in(state.path(), "ws1", "vben", false, Duration::ZERO, live_processes)
            .await
            .unwrap();
        assert_eq!(outcome, RemovedSourceStop::StoppedFromRecord);
        reaper.join().unwrap();
        assert!(live_processes(&record).is_empty());
        assert!(!record_path_in(state.path(), "ws1", "vben").exists());
    }

    #[tokio::test]
    async fn a_running_daemon_is_asked_and_waited_for() {
        let state = tempfile::tempdir().unwrap();
        let record = ProcessRecord { pid: 4242, started: "t".into(), input: "/x/serve/in.json".into() };
        write_json(&record_path_in(state.path(), "ws1", "vben"), &record).unwrap();
        let request = stop_request_path_in(state.path(), "ws1", "vben");
        // Stands in for the daemon: the process counts as running until the
        // request file appears, then as stopped.
        let find = |_: &ProcessRecord| if request.exists() { Vec::new() } else { vec![4242] };

        let outcome = stop_for_removed_source_in(state.path(), "ws1", "vben", true, Duration::from_secs(5), find)
            .await
            .unwrap();
        assert_eq!(outcome, RemovedSourceStop::StoppedByDaemon);
        assert!(!request.exists());
    }

    #[tokio::test]
    async fn a_stale_record_stops_nothing() {
        let state = tempfile::tempdir().unwrap();
        let record = ProcessRecord { pid: 4242, started: "t".into(), input: "/x/serve/in.json".into() };
        write_json(&record_path_in(state.path(), "ws1", "vben"), &record).unwrap();
        let outcome =
            stop_for_removed_source_in(state.path(), "ws1", "vben", true, Duration::from_secs(5), |_| Vec::new())
                .await
                .unwrap();
        assert_eq!(outcome, RemovedSourceStop::NotRunning);
        assert!(!record_path_in(state.path(), "ws1", "vben").exists());
        assert!(!stop_request_path_in(state.path(), "ws1", "vben").exists());
    }

    #[test]
    fn start_failure_reads_structured_driver_error_and_warnings_from_stdout() {
        let tmp = tempfile::tempdir().unwrap();
        let stdout = "STATECRAFT_BUILD_RESULT {\"ok\":false,\"error\":{\"title\":\"The `vite:dts` plugin failed\",\"detail\":\"Cannot read tsconfig.json\",\"suggestion\":\"If this plugin is only needed for the whole app, add `vite:dts` to `build.pluginFilter.exclude` in statecraft.yaml.\"},\"warnings\":[{\"code\":\"excluded_plugin_settings_unreadable\",\"message\":\"Could not read excluded plugin settings.\"}],\"plugins\":[\"vite:dts\"]}\n";
        let failure = build_start_failure(stdout, "", false, tmp.path(), tmp.path(), None);
        assert_eq!(failure.error.title, "The `vite:dts` plugin failed");
        assert_eq!(failure.error.detail, "Cannot read tsconfig.json");
        assert!(failure.error.suggestion.as_deref().unwrap().contains("build.pluginFilter.exclude"));
        assert_eq!(failure.warnings.len(), 1);
        assert_eq!(failure.warnings[0].code, "excluded_plugin_settings_unreadable");
    }

    #[test]
    fn generic_build_failed_title_is_renamed_for_dev_server_failures() {
        let tmp = tempfile::tempdir().unwrap();
        let stdout = "STATECRAFT_BUILD_RESULT {\"ok\":false,\"error\":{\"title\":\"Build failed\",\"detail\":\"SyntaxError in vite.config.ts\"}}\n";
        let failure = build_start_failure(stdout, "", false, tmp.path(), tmp.path(), None);
        assert_eq!(failure.error.title, "The dev server did not start");
        assert_eq!(failure.error.detail, "SyntaxError in vite.config.ts");
    }

    #[test]
    fn upsert_warning_replaces_same_code_in_place() {
        let mut list = vec![BuildWarning::new("repo_modified_by_dev_server", "Wrote a.d.ts")];
        assert!(!upsert_warning(&mut list, BuildWarning::new("repo_modified_by_dev_server", "Wrote a.d.ts")));
        assert!(upsert_warning(&mut list, BuildWarning::new("repo_modified_by_dev_server", "Wrote a.d.ts, b.d.ts")));
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].message, "Wrote a.d.ts, b.d.ts");
    }

    #[tokio::test]
    async fn live_rm_without_a_running_pid_still_writes_a_stop_request_for_the_daemon() {
        let state = tempfile::tempdir().unwrap();
        let request = stop_request_path_in(state.path(), "ws1", "twenty-ui");
        let observed = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let observed_bg = std::sync::Arc::clone(&observed);
        let request_bg = request.clone();
        let watcher = tokio::spawn(async move {
            for _ in 0..30 {
                if request_bg.exists() {
                    observed_bg.store(true, std::sync::atomic::Ordering::SeqCst);
                    let _ = std::fs::remove_file(&request_bg);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        });
        let outcome = stop_for_removed_source_in(
            state.path(),
            "ws1",
            "twenty-ui",
            true,
            Duration::from_secs(2),
            |_| Vec::new(),
        )
        .await
        .unwrap();
        watcher.await.unwrap();
        assert_eq!(outcome, RemovedSourceStop::NotRunning);
        assert!(observed.load(std::sync::atomic::Ordering::SeqCst));
        assert!(!request.exists());
    }
}
