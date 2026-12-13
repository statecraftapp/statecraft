//! The repo's own dev server for one design system.
//!
//! On the machine that has the repo, frames load the design system's
//! components, React and CSS from this server, so edits show without a build:
//!
//! - Component code: Vite's own hot updates. With webpack or Rspack, the
//!   bundler rebuilds in watch mode and frames reload.
//! - Frames: the server points CSS tools that scan files for class names, such
//!   as Tailwind, at the synced frame folders. A class a frame starts using
//!   gets its CSS within about 100 ms of the frame file being saved.
//!
//! The build driver runs the server (`build_driver.mjs <input> serve`). It
//! listens on 127.0.0.1 only and stops when the daemon closes its stdin.
//!
//! The sync daemon owns each server. It runs in its own process group, and the
//! daemon writes a record of it to `~/.statecraft/dev-servers/`, so
//! `statecraft live rm` can ask the daemon to stop it, check that it stopped,
//! and stop it from the record when no daemon is running. See
//! [`stop_for_removed_source`].

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Child;

use nix::sys::signal::{kill, killpg, Signal};
use nix::unistd::Pid;

use super::bundler::{resolve_install_cwd, LiveBundleSpec};
use std::collections::HashMap;
use tokio::sync::Mutex;
use super::native_build::{driver_input, NativeBuildOptions, BUILD_DRIVER_BUNDLE};
use super::ImportError;

pub const READY_PREFIX: &str = "STATECRAFT_SERVE_READY ";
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
}

/// A running dev server. Dropping it stops the process.
pub struct DevServer {
    pub info: DevServerInfo,
    /// See [`ServePlan::key`].
    pub key: String,
    child: Child,
    /// How it was started, so [`supervise`] can start it again.
    plan: ServePlan,
    /// When [`supervise`] last started it again, so a server that keeps
    /// stopping is restarted at most once every [`RESTART_AFTER`].
    restarted_at: Option<std::time::Instant>,
}

impl DevServer {
    /// Whether the process is still running.
    pub fn is_running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// Stop the server and wait for it to exit, for up to `grace` before
    /// killing it.
    pub async fn stop(mut self, grace: Duration) {
        self.stop_in_place(grace).await;
    }

    async fn stop_in_place(&mut self, grace: Duration) {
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

    fn input_path(&self) -> String {
        self.plan.scratch.join(INPUT_FILE).to_string_lossy().into_owned()
    }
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
    install_cwd: PathBuf,
    config_root: PathBuf,
    scratch: PathBuf,
    input: serde_json::Value,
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
    let scratch = spec.scratch.join("serve");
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
    Some(ServePlan { install_cwd, config_root: opts.config_root.clone(), scratch, input })
}

/// Start the server and wait until it is ready.
pub async fn start(plan: ServePlan) -> Result<DevServer, ImportError> {
    let ServePlan { install_cwd, config_root, scratch, input } = plan;
    std::fs::create_dir_all(&scratch).map_err(|e| {
        ImportError::plain("Could not create the dev server folder", format!("{}: {e}", scratch.display()))
    })?;
    let driver = crate::embedded_node::ensure_embedded_bundle("build-driver", BUILD_DRIVER_BUNDLE)
        .await
        .map_err(|e| ImportError::plain("Could not write the build driver", format!("{e:#}")))?;
    let plan = ServePlan {
        install_cwd: install_cwd.clone(),
        config_root: config_root.clone(),
        scratch: scratch.clone(),
        input: input.clone(),
    };
    let key = input.to_string();
    let input_path = scratch.join(INPUT_FILE);
    std::fs::write(&input_path, serde_json::to_vec_pretty(&input).expect("serialises"))
        .map_err(|e| ImportError::plain("Could not write the dev server input", e.to_string()))?;
    let log_path = scratch.join("dev-server.log");
    let log = std::fs::File::create(&log_path)
        .map_err(|e| ImportError::plain("Could not write the dev server log", e.to_string()))?;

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
        // Its own process group, so stopping it also stops the node process
        // behind an fnm, Volta or nvm wrapper.
        .process_group(0)
        .kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|e| ImportError::plain("Could not start the dev server", e.to_string()))?;
    let stdout = child.stdout.take().expect("stdout is piped");
    let mut lines = BufReader::new(stdout).lines();

    let ready = tokio::time::timeout(START_TIMEOUT, async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(json) = line.strip_prefix(READY_PREFIX) {
                return serde_json::from_str::<DevServerInfo>(json).ok();
            }
        }
        None
    })
    .await;
    let info = match ready {
        Ok(Some(info)) => info,
        _ => {
            let _ = child.kill().await;
            let tail = std::fs::read_to_string(&log_path).unwrap_or_default();
            return Err(ImportError::plain(
                "The dev server did not start",
                super::bundler::error_excerpt(&tail),
            ));
        }
    };
    // Keep reading stdout so the pipe never fills and blocks the server.
    let log_path_for_task = log_path.clone();
    tokio::spawn(async move {
        let mut out = tokio::fs::OpenOptions::new().append(true).open(&log_path_for_task).await.ok();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(f) = out.as_mut() {
                let _ = f.write_all(format!("{line}\n").as_bytes()).await;
            }
        }
    });
    Ok(DevServer { info, key, child, plan, restarted_at: None })
}

type Running = Mutex<HashMap<(String, String), DevServer>>;

fn running() -> &'static Running {
    static R: std::sync::OnceLock<Running> = std::sync::OnceLock::new();
    R.get_or_init(|| Mutex::new(HashMap::new()))
}

/// What changed after [`ensure`].
pub enum Ensured {
    /// The right server was already running.
    Unchanged,
    /// A server started, or restarted with new settings.
    Started(DevServerInfo),
    /// No server should run, and one was stopped.
    Stopped,
}

/// Make sure the right dev server runs for `slug`: start one, restart one
/// whose settings changed, or stop one that should no longer run.
pub async fn ensure(workspace_id: &str, slug: &str, plan: Option<ServePlan>) -> Result<Ensured, ImportError> {
    let id = (workspace_id.to_string(), slug.to_string());
    let mut map = running().lock().await;
    let Some(plan) = plan else {
        return Ok(match map.remove(&id) {
            Some(server) => {
                server.stop(STOP_GRACE).await;
                remove_record(workspace_id, slug);
                Ensured::Stopped
            }
            None => Ensured::Unchanged,
        });
    };
    if let Some(current) = map.get_mut(&id) {
        if current.key == plan.key() && current.is_running() {
            return Ok(Ensured::Unchanged);
        }
    }
    // Stop the old one first so the new one does not race it for files.
    if let Some(old) = map.remove(&id) {
        old.stop(STOP_GRACE).await;
        remove_record(workspace_id, slug);
    }
    let server = start(plan).await?;
    write_record(workspace_id, slug, &server);
    let info = server.info.clone();
    map.insert(id, server);
    Ok(Ensured::Started(info))
}

/// Least time between two starts of a dev server that keeps stopping.
const RESTART_AFTER: Duration = Duration::from_secs(120);

/// Restart this workspace's dev servers that have stopped, or whose frame
/// folders changed because a project was added or removed. Returns each
/// server that started again, or `None` for one that could not start. The
/// caller records the result.
pub async fn supervise(
    workspace_id: &str,
    workspace_folder: &Path,
) -> Vec<(String, Option<DevServerInfo>)> {
    let mut map = running().lock().await;
    let mut out = Vec::new();
    let ids: Vec<_> = map.keys().filter(|(ws, _)| ws == workspace_id).cloned().collect();
    for id in ids {
        let Some(current) = map.get_mut(&id) else { continue };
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
            continue;
        }
        if stopped && current.restarted_at.is_some_and(|t| t.elapsed() < RESTART_AFTER) {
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
                let info = server.info.clone();
                server.restarted_at = Some(std::time::Instant::now());
                map.insert(id, server);
                out.push((slug, Some(info)));
            }
            Err(e) => {
                tracing::warn!("[dev-server] `{slug}` did not start: {e}");
                if let Some(current) = map.get_mut(&id) {
                    current.restarted_at = Some(std::time::Instant::now());
                }
                out.push((slug, None));
            }
        }
    }
    out
}

/// Stop every dev server for a workspace. Returns the slugs stopped.
pub async fn stop_workspace(workspace_id: &str) -> Vec<String> {
    let mut map = running().lock().await;
    let ids: Vec<_> = map.keys().filter(|(ws, _)| ws == workspace_id).cloned().collect();
    for id in &ids {
        if let Some(server) = map.remove(id) {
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
) -> Result<DevServer, ImportError> {
    let manifest = crate::live_source::manifest::load_manifest(manifest_path)
        .map_err(|e| ImportError::plain("Could not read the manifest", format!("{e:#}")))?;
    let repo_root = manifest.path.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
    let scratch = super::bundler::scratch_dir_for(
        &repo_root,
        manifest.install.install_cwd.as_deref(),
        slug,
        super::bundler::CI_SCRATCH_DIR,
    );
    let inputs = manifest.bundle_inputs();
    let spec = inputs.live_spec(&repo_root, scratch, manifest.unocss_extra_safelist.clone(), false);
    let plan = plan_with_base(&spec, &[], design_system_id, base, port).ok_or_else(|| {
        ImportError::plain(
            "This design system has no dev server",
            "Dev servers need `build.bundler` set to `vite`, `webpack`, `rspack`, `rsbuild`, `nextjs`, `rollup`, `tsup`, `tsdown`, `nuxt` or `astro` in statecraft.yaml.",
        )
    })?;
    start(plan).await
}

// Records and stop requests, for `statecraft live rm`.
//
// The CLI is a separate, short-lived process, so it reaches the daemon through
// files in `~/.statecraft/`, like `live build` does:
//
// - `dev-servers/<workspace>__<slug>.json`: the running server's process id,
//   start time and input file. The daemon writes it when it starts a server
//   and removes it when it stops one.
// - `dev-server-stop-requests/<workspace>__<slug>.json`: a request from the
//   CLI. The daemon checks for requests every [`STOP_REQUEST_POLL`].
//
// A process matches a record only when its command line holds the record's
// input file, which is unique to that design system's scratch folder, and,
// for the group leader, when its start time is the recorded one. A process id
// the system has given to something else never matches, so it is never
// signalled.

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
             `live rm` cannot stop it while the daemon is not running."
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

fn ps(args: &[&str]) -> Option<String> {
    let out = std::process::Command::new("ps")
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// When the process started, as `ps` prints it, or `None` if it is not running.
fn process_start_time(pid: u32) -> Option<String> {
    let out = ps(&["-o", "lstart=", "-p", &pid.to_string()])?;
    let t = out.trim();
    (!t.is_empty()).then(|| t.to_string())
}

/// The processes in group `pgid` whose command line holds `input`.
fn group_members(pgid: u32, input: &str) -> Vec<u32> {
    let Some(out) = ps(&["-A", "-ww", "-o", "pid=,pgid=,command="]) else { return Vec::new() };
    parse_group_members(&out, pgid, input)
}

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

/// SIGTERM the group's processes whose command line holds `input`, wait up
/// to `grace` for them to exit, then SIGKILL any left.
async fn stop_group_members(pgid: u32, input: &str, grace: Duration) {
    let record = ProcessRecord { pid: pgid, started: String::new(), input: input.to_string() };
    stop_matching(&record, grace, |r| group_members(r.pid, &r.input)).await;
}

/// SIGTERM each process `find` returns, wait up to `grace` for them to exit,
/// then SIGKILL any left. Each process is signalled by its own id, and only
/// after `find` matched it again. Returns whether there was anything to stop.
async fn stop_matching(record: &ProcessRecord, grace: Duration, find: impl Fn(&ProcessRecord) -> Vec<u32>) -> bool {
    let first = find(record);
    if first.is_empty() {
        return false;
    }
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

/// Stop the server for `(workspace_id, slug)` if this process runs it, or
/// else the one its record names. Removes the record.
async fn stop_one(workspace_id: &str, slug: &str) {
    let id = (workspace_id.to_string(), slug.to_string());
    let owned = running().lock().await.remove(&id);
    match owned {
        Some(server) => server.stop(STOP_GRACE).await,
        None => {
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
    let Some(record) = read_record_in(state, workspace_id, slug) else {
        return Ok(RemovedSourceStop::NotRunning);
    };
    if find(&record).is_empty() {
        let _ = std::fs::remove_file(&record_path);
        return Ok(RemovedSourceStop::NotRunning);
    }
    if daemon_running {
        let request_path = stop_request_path_in(state, workspace_id, slug);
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

    /// Start a process in its own group whose command line holds `input`,
    /// like a dev server.
    fn spawn_fake_server(input: &str) -> std::process::Child {
        use std::os::unix::process::CommandExt;
        std::process::Command::new("sh")
            .args(["-c", "sleep 60; true", input])
            .process_group(0)
            .spawn()
            .unwrap()
    }

    fn record_for(child: &std::process::Child, input: &str) -> ProcessRecord {
        let pid = child.id();
        ProcessRecord { pid, started: process_start_time(pid).unwrap(), input: input.to_string() }
    }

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
}
