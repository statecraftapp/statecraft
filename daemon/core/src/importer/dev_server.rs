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

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Child;

use super::bundler::{resolve_install_cwd, LiveBundleSpec};
use std::collections::HashMap;
use tokio::sync::Mutex;
use super::native_build::{driver_input, NativeBuildOptions, BUILD_DRIVER_BUNDLE};
use super::ImportError;

pub const READY_PREFIX: &str = "STATECRAFT_SERVE_READY ";
const START_TIMEOUT: Duration = Duration::from_secs(90);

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
        input["node"] = serde_json::json!({ "manager": node.manager.name(), "version": node.version });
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
    let input_path = scratch.join("statecraft-serve-input.json");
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
        return Ok(if map.remove(&id).is_some() { Ensured::Stopped } else { Ensured::Unchanged });
    };
    if let Some(current) = map.get_mut(&id) {
        if current.key == plan.key() && current.is_running() {
            return Ok(Ensured::Unchanged);
        }
    }
    // Stop the old one first so the new one does not race it for files.
    map.remove(&id);
    let server = start(plan).await?;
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
        let _ = current.child.kill().await;
        match start(plan).await {
            Ok(mut server) => {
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
        map.remove(id);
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
