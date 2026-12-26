//! Per-workspace sync engine for design systems.
//!
//! Polls `designSystems:listForWorkspace`, materializes YAML rows to
//! `<ds_folder>/<slug>.yaml`, watches for local edits, and pushes them via
//! `designSystems:update`. Built-ins are written read-only (`seedBuiltins`
//! resets them on workspace load). Also sends workspace-scoped attendance pings
//! so workspaces with zero projects still show as synced.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{Context, Result};
use tokio::sync::mpsc;
use tokio::sync::Mutex as AsyncMutex;
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tokio::time::{sleep, Instant};
use tracing::{info, warn};

use crate::agent_docs::{ds_reference_md, ds_status_md_with_dev_servers, write_if_changed};
use crate::backend_client::{
    BackendHttpClient, DesignSystemMeta, DesignSystemStatus, LastBuild, PublishedBundle,
    QueryWakeSubscription, SyncSubHandle, SyncWsMultiplexer,
};
use crate::locks::lock_recover;
use crate::live_source::{build_echo, build_loop};
use crate::serializer::write_in_folder;
use crate::validator::{self, Outcome, ValidateOptions, ValidatorSource};

const POLL_MIN_MS: u64 = 2_000;
// Idle cap, matching `sync_engine::POLL_MAX_MS`.
const POLL_MAX_MS: u64 = 10_000;
const BACKOFF_AFTER_EMPTY: u32 = 3;
const ECHO_WINDOW_MS: u64 = 800;
// Mirrors `sync_engine::PRESENCE_PING_MS` (server stale window is 60s).
const PRESENCE_PING_MS: u64 = 45_000;

// Periodic health check cadence (sequential per DS to bound memory).
const HEALTH_INTERVAL: Duration = Duration::from_secs(30 * 60);
/// How often to check the dev servers. See `dev_server::supervise`.
const DEV_SERVER_CHECK_INTERVAL: Duration = Duration::from_secs(30);

pub type WrittenPaths = Arc<Mutex<Vec<(Instant, PathBuf)>>>;

#[derive(Debug, Clone)]
pub struct KnownDs {
    pub id: String,
    pub yaml: String,
    pub builtin_key: Option<String>,
    pub updated_at: f64,
    /// Latest validation status from the server or local validator run.
    pub status: Option<DesignSystemStatus>,
    /// Daemon-managed publish metadata for `kind: live` rows, used by
    /// `build_loop::run_live_build` to skip uploads when bundle hashes match.
    pub published_bundle: Option<PublishedBundle>,
    /// Timestamp when `pull_and_apply` observed a `published_bundle.js_hash`
    /// differing from our last self-publish (multi-daemon contention); surfaced
    /// in `_status.md` for ~5 minutes.
    pub foreign_publish_observed_at: Option<f64>,
    /// Authoring framework (`"react"` / `"vue"`; `None` defaults to React).
    pub framework: Option<String>,
    /// Exports recorded as coming from an npm package in the last publish.
    pub package_exports: Option<Vec<crate::importer::bundler::PackageExport>>,
}

/// In-flight validation tasks keyed by slug; new edits abort prior pending tasks
/// so rapid saves coalesce into a single 3s-debounced Node run.
type PendingValidations = Arc<AsyncMutex<HashMap<String, JoinHandle<()>>>>;

/// Per-slug build state machine. Holding the slot for the full build lifecycle
/// prevents concurrent installs/builds for the same slug; triggers arriving
/// mid-build collapse into a single follow-up.
enum BuildSlot {
    /// In the 500ms debounce window; a newer trigger aborts the prior task.
    Pending(JoinHandle<()>),
    /// `run_live_build` is executing; further triggers set `followup_queued = true`
    /// so at most one follow-up runs on completion.
    Running { followup_queued: bool },
}

/// Per-slug build coordination. See [`BuildSlot`] for the lifecycle.
type PendingLocalBuilds = Arc<AsyncMutex<HashMap<String, BuildSlot>>>;

/// Debounce window for `kind: live` rebuilds.
const LOCAL_BUILD_DEBOUNCE: Duration = Duration::from_millis(500);

/// Cap on exponential backoff applied to `LOCAL_BUILD_DEBOUNCE` after consecutive failures.
const LOCAL_BUILD_BACKOFF_CAP: Duration = Duration::from_secs(5 * 60);

/// What a build request is, for counting rebuild loops.
enum BuildRequest {
    /// A file change the folder watcher saw.
    Change(PathBuf),
    /// The follow-up a running build queued. Its requests are already counted.
    FollowUp,
    /// Anything else.
    Other,
}

/// Origin of a build request. `Manual` gets the reserved concurrency lane and
/// bypasses failure backoff.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BuildTrigger {
    /// A file event, a poll, or the resume sweep.
    Watch,
    /// Initial build for a registered design system with no published bundle yet;
    /// satisfied by an already-running build without queueing a follow-up.
    Initial,
    /// Explicitly requested by the user.
    Manual,
}

/// Pre-build debounce with exponential backoff after 3+ consecutive failures,
/// capped at [`LOCAL_BUILD_BACKOFF_CAP`].
fn compute_effective_debounce(consecutive_failures: u32, trigger: BuildTrigger) -> Duration {
    // Manual triggers bypass backoff without resetting the failure counter.
    if trigger == BuildTrigger::Manual || consecutive_failures < 3 {
        return LOCAL_BUILD_DEBOUNCE;
    }
    // n=3 → 2x, n=4 → 4x, n=5 → 8x, ... clamped via saturating_pow.
    let exponent = consecutive_failures.saturating_sub(2);
    let multiplier: u32 = 2u32.saturating_pow(exponent.min(20));
    let scaled = LOCAL_BUILD_DEBOUNCE.saturating_mul(multiplier);
    scaled.min(LOCAL_BUILD_BACKOFF_CAP)
}

/// Active build phase and start time for a design system.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildPhaseInfo {
    /// Short token: `"install"`, `"workspace-build"`, `"vite"`, `"publish"`.
    pub phase: String,
    /// Epoch milliseconds when this phase started.
    pub started_at_ms: f64,
}

/// Owned snapshot of a design system row for UI surfaces and `live-status.json`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DsRowSnapshot {
    pub id: String,
    pub slug: String,
    pub display_name: String,
    /// `Some(<key>)` for built-in templates seeded by the editor.
    pub builtin_key: Option<String>,
    /// True when `source.kind` is `local` (published from disk by the daemon).
    pub is_local: bool,
    /// Parsed `source.kind` (`"live"`, `"npm"`, `"css"`, `"none"`, `"host"`, `"unknown"`).
    pub source_kind: String,
    pub status: Option<DesignSystemStatus>,
    pub published_bundle: Option<PublishedBundle>,
    pub foreign_publish_observed_at: Option<f64>,
    /// Active build phase while a `kind: live` rebuild is in flight.
    pub build_phase: Option<BuildPhaseInfo>,
    /// The result of this computer's own last build of the design system,
    /// with the failure's title, detail, suggestion and setup command. `None`
    /// until this computer has built it. Kept across restarts. The server's
    /// `lastBuild` is shared by every computer that builds the design system,
    /// so the "On this Mac" row reads this copy, and another member's failed
    /// build does not show as this one's.
    #[serde(default)]
    pub last_build: Option<LastBuild>,
    /// Epoch ms of the last server-side update.
    pub updated_at: f64,
}

pub struct WorkspaceSyncEngine {
    pub workspace_id: String,
    pub ds_folder: PathBuf,
    client: BackendHttpClient,
    /// Persistent per-install daemon session id.
    session_id: String,
    /// slug -> known state. Mutated on every successful poll and after a
    /// successful local-edit push.
    known: Arc<Mutex<HashMap<String, KnownDs>>>,
    written_paths: WrittenPaths,
    pending_validations: PendingValidations,
    pending_local_builds: PendingLocalBuilds,
    /// Per-slug consecutive build failure count driving debounce backoff.
    /// Reset on `Published`/`NoChange`; unchanged on `CancelledByShutdown`.
    consecutive_build_failures: Arc<AsyncMutex<HashMap<String, u32>>>,
    /// slug -> SHA-256 of the last bundle this daemon published, used to
    /// detect foreign publishes.
    last_self_published: Arc<Mutex<HashMap<String, String>>>,
    /// Design system id -> the result of this computer's own last build.
    /// Loaded from and saved to [`crate::own_builds`], so it survives a
    /// restart. See [`DsRowSnapshot::last_build`].
    own_last_build: Arc<Mutex<HashMap<String, LastBuild>>>,
    /// Slugs already auto-scheduled for an initial build in this session so
    /// failing builds do not retry every poll.
    auto_built_slugs: Arc<Mutex<HashSet<String>>>,
    /// slug -> active phase and start time for in-flight `kind: live` builds,
    /// surfaced in `_status.md`.
    build_phase: Arc<Mutex<HashMap<String, BuildPhaseInfo>>>,
    /// slug -> latest cleaned dev server record on this machine, surfaced in `_status.md`.
    dev_servers: Arc<Mutex<HashMap<String, crate::importer::dev_server::DevServerRecord>>>,
    /// Optional synchronous callback fired on in-memory state mutations (set
    /// once by the tray; coalescing is the caller's responsibility).
    state_change_emitter: OnceLock<Box<dyn Fn() + Send + Sync>>,
    /// Tracks process-group leaders of in-flight live builds so tray shutdown
    /// terminates the full subtree.
    process_registry: Arc<crate::process_registry::BuildProcessRegistry>,
    stop_tx: mpsc::Sender<()>,
    /// Broadcast stop signal for background tasks other than the poll loop.
    stop_notify: Arc<Notify>,
    /// RAII handles for subscriptions registered on the shared
    /// [`SyncWsMultiplexer`]. Cleared in `stop()` so stopped engines never leak
    /// server-side subscriptions.
    ws_subs: Mutex<Vec<SyncSubHandle>>,
}

impl WorkspaceSyncEngine {
    pub async fn start(
        workspace_id: String,
        ds_folder: PathBuf,
        client: BackendHttpClient,
        session_id: String,
    ) -> Result<Arc<Self>> {
        Self::start_with_multiplexer(workspace_id, ds_folder, client, session_id, None).await
    }

    pub async fn start_with_multiplexer(
        workspace_id: String,
        ds_folder: PathBuf,
        client: BackendHttpClient,
        session_id: String,
        ws_mux: Option<Arc<SyncWsMultiplexer>>,
    ) -> Result<Arc<Self>> {
        std::fs::create_dir_all(&ds_folder)
            .with_context(|| format!("creating {}", ds_folder.display()))?;

        let known: Arc<Mutex<HashMap<String, KnownDs>>> = Arc::new(Mutex::new(HashMap::new()));
        let written_paths: WrittenPaths = Arc::new(Mutex::new(Vec::new()));
        let pending_validations: PendingValidations =
            Arc::new(AsyncMutex::new(HashMap::new()));
        let pending_local_builds: PendingLocalBuilds =
            Arc::new(AsyncMutex::new(HashMap::new()));
        let (stop_tx, mut stop_rx) = mpsc::channel::<()>(4);
        let stop_notify = Arc::new(Notify::new());

        let engine = Arc::new(Self {
            workspace_id: workspace_id.clone(),
            ds_folder: ds_folder.clone(),
            client: client.clone(),
            session_id: session_id.clone(),
            known: Arc::clone(&known),
            written_paths: Arc::clone(&written_paths),
            pending_validations: Arc::clone(&pending_validations),
            pending_local_builds: Arc::clone(&pending_local_builds),
            consecutive_build_failures: Arc::new(AsyncMutex::new(HashMap::new())),
            last_self_published: Arc::new(Mutex::new(HashMap::new())),
            own_last_build: Arc::new(Mutex::new(
                crate::own_builds::path()
                    .map(|p| crate::own_builds::load(&p, &workspace_id))
                    .unwrap_or_default(),
            )),
            auto_built_slugs: Arc::new(Mutex::new(HashSet::new())),
            build_phase: Arc::new(Mutex::new(HashMap::new())),
            dev_servers: Arc::new(Mutex::new(HashMap::new())),
            state_change_emitter: OnceLock::new(),
            process_registry: crate::process_registry::BuildProcessRegistry::new(),
            stop_tx,
            stop_notify: Arc::clone(&stop_notify),
            ws_subs: Mutex::new(Vec::new()),
        });

        // Initial pull before the watcher starts emitting events.
        if let Err(err) = engine.pull_and_apply().await {
            warn!("[ws:{}] initial pull failed: {err:#}", workspace_id);
        }
        // Always write reference/status files so existing disk YAMLs are reflected.
        if let Err(err) = engine.write_reference_md() {
            warn!("[ws:{}] writing _reference.md failed: {err:#}", workspace_id);
        }
        if let Err(err) = engine.write_status_md() {
            warn!("[ws:{}] writing _status.md failed: {err:#}", workspace_id);
        }

        // Resume `kind: live` builds for repos edited while the daemon was down
        // (after initial pull populates `known`).
        build_loop::resume_live_builds_if_needed(&engine);

        // Workspace-scoped presence ping so workspaces with zero projects still
        // show as synced.
        if let Err(err) = engine
            .client
            .attendance_ping_workspace(&workspace_id, &session_id)
            .await
        {
            warn!("[ws:{}] initial presence ping failed: {err:#}", workspace_id);
        }
        let presence_engine = Arc::clone(&engine);
        let presence_stop = Arc::clone(&stop_notify);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = sleep(Duration::from_millis(PRESENCE_PING_MS)) => {
                        if let Err(err) = presence_engine
                            .client
                            .attendance_ping_workspace(
                                &presence_engine.workspace_id,
                                &presence_engine.session_id,
                            )
                            .await
                        {
                            warn!(
                                "[ws:{}] presence ping failed: {err:#}",
                                presence_engine.workspace_id
                            );
                        }
                    }
                    _ = presence_stop.notified() => break,
                }
            }
        });

        // Reactive WebSocket wakeup (`WS /api/sync`) for `<20ms` design-system
        // metadata/YAML updates, paired with exponential HTTP poll fallback.
        let ds_wake = Arc::new(Notify::new());
        if let Some(mux) = ws_mux {
            lock_recover(&engine.ws_subs).push(mux.subscribe(
                "designSystems:listMetaForWorkspace",
                serde_json::json!({ "workspaceId": engine.workspace_id }),
                Arc::clone(&ds_wake),
            ));
        } else {
            engine.client.spawn_query_wake_listener(
                vec![QueryWakeSubscription {
                    path: "designSystems:listMetaForWorkspace".to_string(),
                    args: serde_json::json!({ "workspaceId": engine.workspace_id }),
                    wake: Arc::clone(&ds_wake),
                }],
                Arc::clone(&stop_notify),
            );
        }

        // Poll loop with reactive WS wakeup + exponential back-off (mirrors SyncEngine).
        let poll_engine = Arc::clone(&engine);
        let ds_wake_for_poll = Arc::clone(&ds_wake);
        tokio::spawn(async move {
            let mut interval_ms: u64 = POLL_MIN_MS;
            let mut empty_streak: u32 = 0;
            loop {
                tokio::select! {
                    _ = async {
                        tokio::select! {
                            _ = sleep(Duration::from_millis(interval_ms)) => {}
                            _ = ds_wake_for_poll.notified() => {}
                        }
                    } => {
                        match poll_engine.pull_and_apply().await {
                            Ok(true) => {
                                interval_ms = POLL_MIN_MS;
                                empty_streak = 0;
                            }
                            Ok(false) => {
                                empty_streak = empty_streak.saturating_add(1);
                                if empty_streak >= BACKOFF_AFTER_EMPTY {
                                    let next = (interval_ms.saturating_mul(2)).min(POLL_MAX_MS);
                                    if next != interval_ms {
                                        tracing::debug!(
                                            "[ws:{}] idle, backing off poll {}ms → {}ms",
                                            poll_engine.workspace_id, interval_ms, next
                                        );
                                    }
                                    interval_ms = next;
                                }
                            }
                            Err(err) => {
                                warn!("[ws:{}] poll error: {err:#}", poll_engine.workspace_id);
                                empty_streak = empty_streak.saturating_add(1);
                            }
                        }
                    }
                    _ = stop_rx.recv() => {
                        info!("[ws:{}] stop", poll_engine.workspace_id);
                        break;
                    }
                }
            }
        });

        // Periodic health check (Local mode only; team servers run this on the worker).
        let health_engine = Arc::clone(&engine);
        let health_stop = Arc::clone(&stop_notify);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = sleep(HEALTH_INTERVAL) => {
                        if daemon_runs_health_check(&health_engine.client).await {
                            health_engine.run_periodic_health_check().await;
                        }
                    }
                    _ = health_stop.notified() => {
                        break;
                    }
                }
            }
        });

        // Dev servers: start again any that stopped, and restart any whose
        // projects changed, so a new project's frames get their styles.
        let dev_engine = Arc::clone(&engine);
        let dev_stop = Arc::clone(&stop_notify);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = sleep(DEV_SERVER_CHECK_INTERVAL) => {
                        dev_engine.supervise_dev_servers().await;
                    }
                    _ = crate::importer::dev_server::warnings_changed().notified() => {
                        dev_engine.supervise_dev_servers().await;
                    }
                    _ = dev_stop.notified() => {
                        break;
                    }
                }
            }
        });

        // Dev servers that `statecraft live rm` asked to stop.
        let stop_engine = Arc::clone(&engine);
        let stop_requests_stop = Arc::clone(&stop_notify);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = sleep(crate::importer::dev_server::STOP_REQUEST_POLL) => {
                        stop_engine.handle_dev_server_stop_requests().await;
                    }
                    _ = stop_requests_stop.notified() => {
                        break;
                    }
                }
            }
        });

        Ok(engine)
    }

    async fn handle_dev_server_stop_requests(&self) {
        let stopped = crate::importer::dev_server::handle_stop_requests(&self.workspace_id).await;
        if stopped.is_empty() {
            return;
        }
        for slug in stopped {
            self.set_dev_server_snapshot(&slug, None);
            // Frames go back to the published bundle.
            if let Some(known) = self.known_for_slug(&slug) {
                if let Err(e) = self.client().set_dev_server(&known.id, None).await {
                    warn!("[dev-server] recording that `{slug}` stopped failed: {e:#}");
                }
            }
        }
        let _ = self.write_status_md();
    }

    async fn supervise_dev_servers(&self) {
        let Some(workspace_folder) = self.ds_folder.parent() else { return };
        let updates = crate::importer::dev_server::supervise(&self.workspace_id, workspace_folder).await;
        if updates.is_empty() {
            return;
        }
        for (slug, record) in updates {
            let cleaned = record
                .as_ref()
                .map(|r| crate::live_source::build_loop::Shareable::for_build(self, &slug).dev_server_record(r));
            self.set_dev_server_snapshot(&slug, cleaned.clone());
            let Some(known) = self.known_for_slug(&slug) else { continue };
            if let Err(e) = self.client().set_dev_server(&known.id, cleaned.as_ref()).await {
                warn!("[dev-server] recording the dev server for `{slug}` failed: {e:#}");
                crate::importer::dev_server::mark_warnings_unsent(&self.workspace_id, &slug).await;
            }
        }
        let _ = self.write_status_md();
    }

    pub(crate) fn set_dev_server_snapshot(
        &self,
        slug: &str,
        record: Option<crate::importer::dev_server::DevServerRecord>,
    ) {
        let mut guard = lock_recover(&self.dev_servers);
        match record {
            Some(r) => {
                guard.insert(slug.to_string(), r);
            }
            None => {
                guard.remove(slug);
            }
        }
    }

    pub async fn stop(&self) {
        lock_recover(&self.ws_subs).clear();
        let _ = self.stop_tx.send(()).await;
        self.stop_notify.notify_waiters();
        // Stop the dev servers and tell the server they are gone, so frames
        // go back to the published bundle.
        for slug in crate::importer::dev_server::stop_workspace(&self.workspace_id).await {
            if let Some(known) = self.known_for_slug(&slug) {
                let _ = self.client().set_dev_server(&known.id, None).await;
            }
        }
    }

    /// Run an immediate `pull_and_apply`, bypassing poll backoff.
    pub async fn pull_now(self: &Arc<Self>) -> Result<bool> {
        self.pull_and_apply().await
    }

    /// True if `path` was written by us within the echo-suppression window.
    /// Mirrors `SyncEngine::is_suppressed`.
    pub fn is_suppressed(&self, path: &std::path::Path) -> bool {
        let now = Instant::now();
        let mut list = lock_recover(&self.written_paths);
        list.retain(|(t, _)| now.duration_since(*t) < Duration::from_millis(ECHO_WINDOW_MS));
        list.iter().any(|(_, p)| p == path)
    }

    /// Install a callback fired on in-memory DS state changes (idempotent; first
    /// call wins). Fires one synthetic emit immediately so callers installing
    /// after `start()`'s initial pull still observe the populated state.
    pub fn set_state_change_emitter(
        &self,
        emitter: Box<dyn Fn() + Send + Sync>,
    ) {
        if self.state_change_emitter.set(emitter).is_ok() {
            self.emit_state_change();
        }
    }

    fn emit_state_change(&self) {
        if let Some(cb) = self.state_change_emitter.get() {
            cb();
        }
    }

    /// Owned, slug-sorted snapshot of every tracked DS (including built-ins) for
    /// the tray UI, avoiding holding locks across async work.
    pub fn ds_snapshot_public(&self) -> Vec<DsRowSnapshot> {
        let phase = lock_recover(&self.build_phase);
        let own_last_build = lock_recover(&self.own_last_build);
        let k = lock_recover(&self.known);
        let mut v: Vec<DsRowSnapshot> = k
            .iter()
            .map(|(slug, known)| DsRowSnapshot {
                id: known.id.clone(),
                slug: slug.clone(),
                display_name: parse_ds_display_name(&known.yaml)
                    .unwrap_or_else(|| slug.clone()),
                builtin_key: known.builtin_key.clone(),
                is_local: crate::live_source::yaml_is_live_source(&known.yaml),
                source_kind: crate::live_source::yaml_source_kind(&known.yaml).to_string(),
                status: known.status.clone(),
                published_bundle: known.published_bundle.clone(),
                foreign_publish_observed_at: known.foreign_publish_observed_at,
                build_phase: phase.get(slug).cloned(),
                last_build: own_last_build.get(&known.id).cloned(),
                updated_at: known.updated_at,
            })
            .collect();
        v.sort_by(|a, b| a.slug.cmp(&b.slug));
        v
    }

    /// Look up a known design system by its filename slug. Used by the watcher
    /// to map a `*.yaml` event back to a row id.
    pub fn known_for_slug(&self, slug: &str) -> Option<KnownDs> {
        lock_recover(&self.known).get(slug).cloned()
    }

    /// Lightweight summary of every DS currently materialised for this
    /// workspace: `(slug, display_name, is_builtin)`. Used by the tray to
    /// populate the per-workspace `AGENTS.md`. Display name is parsed from
    /// each yaml body's top-level `name:` field; slug is used as the fallback
    /// when the field is missing or the yaml doesn't parse.
    pub fn ds_summaries(&self) -> Vec<(String, String, bool)> {
        let snapshot: Vec<(String, KnownDs)> = {
            let k = lock_recover(&self.known);
            k.iter().map(|(s, v)| (s.clone(), v.clone())).collect()
        };
        let mut out: Vec<(String, String, bool)> = snapshot
            .into_iter()
            .map(|(slug, kd)| {
                let display_name = parse_ds_display_name(&kd.yaml).unwrap_or_else(|| slug.clone());
                let is_builtin = kd.builtin_key.is_some();
                (slug, display_name, is_builtin)
            })
            .collect();
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    pub fn client(&self) -> &BackendHttpClient {
        &self.client
    }

    pub fn process_registry(&self) -> &Arc<crate::process_registry::BuildProcessRegistry> {
        &self.process_registry
    }

    /// Mark `path` as just-written so the watcher's next batch ignores it.
    pub fn stamp_written(&self, path: PathBuf) {
        let now = Instant::now();
        let mut list = lock_recover(&self.written_paths);
        list.push((now, path));
        list.retain(|(t, _)| now.duration_since(*t) < Duration::from_millis(ECHO_WINDOW_MS * 2));
    }

    /// Update the in-memory `known` entry after a successful push. Keeps the
    /// poll-loop diff from re-detecting the change as a remote update.
    pub fn record_local_edit(&self, slug: &str, yaml: String) {
        let mut k = lock_recover(&self.known);
        if let Some(existing) = k.get_mut(slug) {
            existing.yaml = yaml;
            existing.updated_at = now_ms();
        }
        drop(k);
        self.emit_state_change();
    }

    /// Optimistically refresh `published_bundle` and `last_self_published` after
    /// a local build so subsequent debounced builds can short-circuit on hash
    /// match and `detect_foreign_publish` can distinguish self vs foreign publishes.
    pub fn record_local_publish(
        &self,
        slug: &str,
        published: PublishedBundle,
        package_exports: Vec<crate::importer::bundler::PackageExport>,
    ) {
        lock_recover(&self.last_self_published)
            .insert(slug.to_string(), published.js_hash.clone());
        let mut k = lock_recover(&self.known);
        if let Some(existing) = k.get_mut(slug) {
            existing.published_bundle = Some(published);
            existing.package_exports = Some(package_exports);
            // Clear any prior contention flag since we just published.
            existing.foreign_publish_observed_at = None;
        }
        drop(k);
        self.emit_state_change();
    }

    /// Update in-memory status for a slug after publishing `DesignSystemStatus` to Backend.
    pub fn record_status(&self, slug: &str, status: DesignSystemStatus) {
        let mut k = lock_recover(&self.known);
        if let Some(existing) = k.get_mut(slug) {
            existing.status = Some(status);
        }
        drop(k);
        self.emit_state_change();
    }

    /// Record the result of a build attempt this computer ran, for the
    /// "On this Mac" row, and save it. Records for design systems the
    /// workspace no longer has are dropped. See [`DsRowSnapshot::last_build`].
    pub fn record_own_build(&self, design_system_id: &str, build: LastBuild) {
        let known_ids: HashSet<String> =
            lock_recover(&self.known).values().map(|k| k.id.clone()).collect();
        let builds = {
            let mut own = lock_recover(&self.own_last_build);
            own.insert(design_system_id.to_string(), build);
            own.retain(|id, _| known_ids.contains(id));
            own.clone()
        };
        if let Some(path) = crate::own_builds::path() {
            if let Err(err) = crate::own_builds::save(&path, &self.workspace_id, &builds, &known_ids) {
                warn!("[ws:{}] saving this computer's build result failed: {err:#}", self.workspace_id);
            }
        }
        self.emit_state_change();
    }

    /// Fire-and-forget 3s-debounced validator run (`ValidatorSource::DaemonWatcher`)
    /// so rapid saves coalesce into one Node subprocess spawn.
    pub fn schedule_validate(self: Arc<Self>, slug: String, yaml: String) {
        let engine = Arc::clone(&self);
        tokio::spawn(async move {
            let handle = tokio::spawn({
                let engine = Arc::clone(&engine);
                let slug = slug.clone();
                let yaml = yaml.clone();
                async move {
                    sleep(Duration::from_secs(3)).await;
                    engine
                        .run_validation_now(&slug, &yaml, ValidatorSource::DaemonWatcher)
                        .await;
                }
            });

            let mut pending = engine.pending_validations.lock().await;
            if let Some(prev) = pending.insert(slug, handle) {
                prev.abort();
            }
        });
    }

    /// Schedule a 500ms-debounced `kind: live` rebuild for `slug` via
    /// `live_source::build_loop::run_live_build`.
    pub fn schedule_live_build(self: Arc<Self>, slug: String) {
        self.schedule_live_build_with(slug, BuildTrigger::Watch);
    }

    /// `schedule_live_build`, specifying the [`BuildTrigger`] origin.
    pub fn schedule_live_build_with(self: Arc<Self>, slug: String, trigger: BuildTrigger) {
        self.schedule_live_build_inner(slug, trigger, BuildRequest::Other);
    }

    /// `schedule_live_build_with` for a file change the folder watcher saw at
    /// `path`. A change that arrives during a build is counted apart from
    /// other requests: see [`crate::live_source::build_echo`].
    pub fn schedule_live_build_for_change(self: Arc<Self>, slug: String, trigger: BuildTrigger, path: PathBuf) {
        self.schedule_live_build_inner(slug, trigger, BuildRequest::Change(path));
    }

    fn schedule_live_build_inner(self: Arc<Self>, slug: String, trigger: BuildTrigger, request: BuildRequest) {
        let engine = Arc::clone(&self);
        tokio::spawn(async move {
            // Hold the slot lock across spawn (tokio::spawn does not await, so
            // the lock drops before the task attempts Pending→Running).
            let mut slots = engine.pending_local_builds.lock().await;
            if trigger == BuildTrigger::Initial && matches!(slots.get(&slug), Some(BuildSlot::Running { .. })) {
                return;
            }
            match &request {
                BuildRequest::Change(path) => {
                    build_echo::note_request(&engine.workspace_id, &slug, Some(path))
                }
                BuildRequest::Other => build_echo::note_request(&engine.workspace_id, &slug, None),
                // Its requests were recorded when they arrived.
                BuildRequest::FollowUp => {}
            }
            match slots.get_mut(&slug) {
                Some(BuildSlot::Running { followup_queued }) => {
                    // Collapse concurrent triggers into a single follow-up build.
                    if !*followup_queued {
                        *followup_queued = true;
                        tracing::debug!(
                            "[ws:{}] queued follow-up build for {slug} (current build still in flight)",
                            engine.workspace_id
                        );
                    }
                    return;
                }
                Some(BuildSlot::Pending(prev)) => {
                    // Still debouncing: replace the pending task.
                    prev.abort();
                }
                None => {
                }
            }

            let handle = tokio::spawn({
                let engine = Arc::clone(&engine);
                let slug = slug.clone();
                async move {
                    // Apply exponential backoff after 3+ consecutive failures (capped at 5m).
                    let prev_failures = *engine
                        .consecutive_build_failures
                        .lock()
                        .await
                        .get(&slug)
                        .unwrap_or(&0);
                    let effective_debounce =
                        compute_effective_debounce(prev_failures, trigger);
                    if prev_failures >= 3 && trigger == BuildTrigger::Watch {
                        tracing::info!(
                            "[ws:{}] backoff active for {slug}: {} consecutive failures, next attempt in {:?}",
                            engine.workspace_id,
                            prev_failures,
                            effective_debounce,
                        );
                    }
                    sleep(effective_debounce).await;
                    // Close the first-build race: if the watcher fired before the
                    // poll loop observed a newly registered row, force a pull so
                    // `known_for_slug` finds it. Non-fatal on error.
                    if engine.known_for_slug(&slug).is_none() {
                        tracing::debug!(
                            "[ws:{}] `known` missing slug `{slug}` pre-build — forcing pull_now to close the first-build race",
                            engine.workspace_id,
                        );
                        if let Err(err) = Arc::clone(&engine).pull_now().await {
                            tracing::warn!(
                                "[ws:{}] pull_now before first build of {slug} failed: {err:#}",
                                engine.workspace_id,
                            );
                        }
                    }
                    // Mark Running before acquiring the global build slot so triggers
                    // arriving while queued collapse into `followup_queued` instead of
                    // aborting this task.
                    {
                        let mut slots = engine.pending_local_builds.lock().await;
                        slots.insert(
                            slug.clone(),
                            BuildSlot::Running { followup_queued: false },
                        );
                    }
                    tracing::debug!(
                        "[ws:{}] {slug} waiting for a build slot ({trigger:?})",
                        engine.workspace_id
                    );
                    let _build_slot =
                        build_loop::acquire_build_slot(trigger == BuildTrigger::Manual).await;
                    let outcome = build_loop::run_live_build(&engine, &slug, false).await;
                    // Count a turn of a rebuild loop, and tell the user once
                    // when changes made during builds stop starting builds.
                    let unchanged = matches!(outcome, Ok(build_loop::BuildOutcome::NoChange { .. }));
                    if let Some(paths) = build_echo::finish_build(&engine.workspace_id, &slug, unchanged) {
                        build_loop::report_rebuild_loop(&engine, &slug, &paths).await;
                    }
                    // Update failure count; `CancelledByShutdown` leaves it unchanged.
                    match &outcome {
                        Ok(build_loop::BuildOutcome::Published { .. })
                        | Ok(build_loop::BuildOutcome::NoChange { .. }) => {
                            let mut counts = engine.consecutive_build_failures.lock().await;
                            if counts.remove(&slug).is_some() && prev_failures >= 3 {
                                tracing::info!(
                                    "[ws:{}] backoff cleared for {slug} after {} prior failures",
                                    engine.workspace_id,
                                    prev_failures,
                                );
                            }
                        }
                        Ok(build_loop::BuildOutcome::CancelledByShutdown) => {}
                        Err(_) => {
                            let mut counts = engine.consecutive_build_failures.lock().await;
                            let entry = counts.entry(slug.clone()).or_insert(0);
                            *entry = entry.saturating_add(1);
                        }
                    }
                    match outcome {
                        Ok(build_loop::BuildOutcome::Published { js_hash, js_size, css_size }) => {
                            info!(
                                "[ws:{}] local build published {slug} hash={} js={js_size}B css={}B",
                                engine.workspace_id,
                                &js_hash[..js_hash.len().min(8)],
                                css_size.unwrap_or(0),
                            );
                        }
                        Ok(build_loop::BuildOutcome::NoChange { .. }) => {
                            tracing::debug!(
                                "[ws:{}] local build no-op (bytes unchanged) for {slug}",
                                engine.workspace_id
                            );
                        }
                        Ok(build_loop::BuildOutcome::CancelledByShutdown) => {
                            tracing::debug!(
                                "[ws:{}] local build cancelled by tray shutdown for {slug}",
                                engine.workspace_id
                            );
                        }
                        Err(err) => {
                            warn!(
                                "[ws:{}] local build failed for {slug}: {err}",
                                engine.workspace_id
                            );
                        }
                    }

                    let should_followup = {
                        let mut slots = engine.pending_local_builds.lock().await;
                        let queued = matches!(
                            slots.get(&slug),
                            Some(BuildSlot::Running { followup_queued: true })
                        );
                        slots.remove(&slug);
                        // Skip follow-up when every request was the build's own
                        // writes or part of a stopped rebuild loop.
                        queued && build_echo::followup_needed(&engine.workspace_id, &slug)
                    };
                    if should_followup {
                        tracing::info!(
                            "[ws:{}] firing queued follow-up build for {slug}",
                            engine.workspace_id
                        );
                        // Inherit the trigger so a save during a manual rebuild keeps
                        // the manual lane and backoff exemption.
                        Arc::clone(&engine).schedule_live_build_inner(slug, trigger, BuildRequest::FollowUp);
                    }
                }
            });
            slots.insert(slug, BuildSlot::Pending(handle));
        });
    }

    /// Run the validator immediately and publish status to Backend and `known`.
    pub async fn run_validation_now(
        self: &Arc<Self>,
        slug: &str,
        yaml: &str,
        source: ValidatorSource,
    ) {
        let Some(known) = self.known_for_slug(slug) else {
            return;
        };
        let outcome = validator::validate(
            yaml,
            ValidateOptions {
                skip_bundle_fetch: false,
            },
        )
        .await;

        let status = match outcome {
            Outcome::Ok(result) => Some(result.into_status(source, now_ms())),
            Outcome::InfraError { reason } => {
                warn!(
                    "[ws:{}] validator infra failure for {slug}: {reason}",
                    self.workspace_id
                );
                None
            }
        };

        let Some(status) = status else {
            return;
        };

        if let Err(err) = self
            .client
            .update_design_system_status(&known.id, &status)
            .await
        {
            warn!(
                "[ws:{}] publishing status for {slug} failed: {err:#}",
                self.workspace_id
            );
            return;
        }

        {
            let mut k = lock_recover(&self.known);
            if let Some(existing) = k.get_mut(slug) {
                existing.status = Some(status);
            }
        }

        // Regenerate `_reference.md` and `_status.md` with the new status.
        if let Err(err) = self.write_reference_md() {
            warn!(
                "[ws:{}] _reference.md rewrite after validate failed: {err:#}",
                self.workspace_id
            );
        }
        if let Err(err) = self.write_status_md() {
            warn!(
                "[ws:{}] _status.md rewrite after validate failed: {err:#}",
                self.workspace_id
            );
        }
    }

    /// Periodic health tick: sequentially re-validate every non-builtin DS and
    /// publish only when `ok` changes. Built-ins are skipped (`seedBuiltins`
    /// resets them), and infra errors leave the prior status untouched.
    async fn run_periodic_health_check(self: &Arc<Self>) {
        let snapshot = self.ds_snapshot();
        let total = snapshot.len();
        let mut ok = 0usize;
        let mut regressed = 0usize;
        for (slug, yaml, prev_status, published_bundle, _foreign_publish, _build_phase) in snapshot {
            // Skip if we don't know about this slug anymore (rare race
            // with a just-deleted DS), or if it's a built-in.
            let Some(known) = self.known_for_slug(&slug) else {
                continue;
            };
            if known.builtin_key.is_some() {
                continue;
            }

            let outcome = validator::validate(
                &yaml,
                ValidateOptions {
                    skip_bundle_fetch: false,
                },
            )
            .await;

            let Outcome::Ok(result) = outcome else {
                // Leave prior status untouched on infra failure.
                continue;
            };

            // For unpublished `kind: live` rows, a passing manifest validation
            // must not overwrite a build failure with OK (manifest regressions
            // still propagate).
            if result.ok
                && published_bundle.is_none()
                && crate::live_source::yaml_is_live_source(&yaml)
            {
                continue;
            }

            // Only publish when `ok` changes.
            let verdict_changed = match &prev_status {
                Some(s) => s.ok != result.ok,
                None => true,
            };
            if !verdict_changed {
                continue;
            }
            if result.ok {
                ok += 1;
            } else {
                regressed += 1;
            }

            let status =
                result.into_status(ValidatorSource::DaemonHealth, now_ms());
            if let Err(err) = self
                .client
                .update_design_system_status(&known.id, &status)
                .await
            {
                warn!(
                    "[ws:{}] health publish for {slug} failed: {err:#}",
                    self.workspace_id
                );
                continue;
            }
            {
                let mut k = lock_recover(&self.known);
                if let Some(existing) = k.get_mut(&slug) {
                    existing.status = Some(status);
                }
            }
        }

        if ok > 0 || regressed > 0 {
            info!(
                "[ws:{}] health check scanned {total}, flipped {ok} ok, {regressed} regressed",
                self.workspace_id
            );
            if let Err(err) = self.write_reference_md() {
                warn!(
                    "[ws:{}] _reference.md after health tick failed: {err:#}",
                    self.workspace_id
                );
            }
            if let Err(err) = self.write_status_md() {
                warn!(
                    "[ws:{}] _status.md after health tick failed: {err:#}",
                    self.workspace_id
                );
            }
        }
    }

    /// Slug-sorted snapshot of every known DS, shared by `_reference.md` and
    /// `_status.md` generation so both stay consistent on a given tick.
    fn ds_snapshot(
        &self,
    ) -> Vec<(
        String,
        String,
        Option<DesignSystemStatus>,
        Option<PublishedBundle>,
        Option<f64>,
        Option<BuildPhaseInfo>,
    )> {
        let phase = lock_recover(&self.build_phase);
        let k = lock_recover(&self.known);
        let mut v: Vec<(
            String,
            String,
            Option<DesignSystemStatus>,
            Option<PublishedBundle>,
            Option<f64>,
            Option<BuildPhaseInfo>,
        )> = k
            .iter()
            .map(|(slug, known)| {
                (
                    slug.clone(),
                    known.yaml.clone(),
                    known.status.clone(),
                    known.published_bundle.clone(),
                    known.foreign_publish_observed_at,
                    phase.get(slug).cloned(),
                )
            })
            .collect();
        v.sort_by(|a, b| a.0.cmp(&b.0));
        v
    }

    /// Record `slug`'s current build phase; pair with `clear_build_phase` on finish.
    pub fn mark_build_phase(&self, slug: &str, phase: &str) {
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as f64;
        lock_recover(&self.build_phase).insert(
            slug.to_string(),
            BuildPhaseInfo {
                phase: phase.to_string(),
                started_at_ms: now_ms,
            },
        );
        self.emit_state_change();
    }

    pub fn clear_build_phase(&self, slug: &str) {
        lock_recover(&self.build_phase).remove(slug);
        self.emit_state_change();
    }

    /// Idempotently regenerate `<ds_folder>/_reference.md` from `known`.
    pub fn write_reference_md(&self) -> Result<()> {
        if !crate::folder_links::in_sync_folder(&self.ds_folder) {
            return Ok(());
        }
        let items = self.ds_snapshot();
        let frameworks: std::collections::HashMap<String, String> = lock_recover(&self.known)
            .iter()
            .filter_map(|(slug, known)| known.framework.clone().map(|f| (slug.clone(), f)))
            .collect();
        let md = ds_reference_md(&items, &frameworks);
        let path = self.ds_folder.join("_reference.md");
        self.stamp_written(path.clone());
        write_if_changed(&path, &md)?;
        Ok(())
    }

    /// Idempotently regenerate `<ds_folder>/_status.md` from `known`.
    pub fn write_status_md(&self) -> Result<()> {
        if !crate::folder_links::in_sync_folder(&self.ds_folder) {
            return Ok(());
        }
        let items = self.ds_snapshot();
        let dev_servers = lock_recover(&self.dev_servers).clone();
        let md = ds_status_md_with_dev_servers(&items, &dev_servers);
        let path = self.ds_folder.join("_status.md");
        self.stamp_written(path.clone());
        write_if_changed(&path, &md)?;
        Ok(())
    }

    /// Pull current design systems via a two-phase fetch (meta listing, then
    /// batched body fetch for stale rows) and reconcile `known` + disk.
    ///
    /// Returns `true` if anything changed (resets poll backoff). Newly
    /// discovered unpublished `kind: live` rows are scheduled for an initial build.
    async fn pull_and_apply(self: &Arc<Self>) -> Result<bool> {
        // With the sync folder gone, writing would make a second one.
        if !crate::folder_links::in_sync_folder(&self.ds_folder) {
            return Ok(false);
        }
        let metas = self
            .client
            .list_design_systems_meta_for_workspace(&self.workspace_id)
            .await
            .context("listMetaForWorkspace")?;

        let mut any_changed = false;

        let mut new_by_slug: HashMap<String, DesignSystemMeta> = HashMap::new();
        for m in metas {
            new_by_slug.insert(m.slug.clone(), m);
        }

        // Snapshot `known` so we don't hold the lock across IO.
        let snapshot: Vec<(String, KnownDs)> = {
            let k = lock_recover(&self.known);
            k.iter().map(|(s, v)| (s.clone(), v.clone())).collect()
        };

        // Removed: present in known, missing from server.
        for (slug, _) in &snapshot {
            if !new_by_slug.contains_key(slug) {
                for suffix in ["yaml", "exports.txt"] {
                    let path = self.ds_folder.join(format!("{slug}.{suffix}"));
                    self.stamp_written(path.clone());
                    if let Err(err) = std::fs::remove_file(&path) {
                        if err.kind() != std::io::ErrorKind::NotFound {
                            warn!(
                                "[ws:{}] failed to remove {}: {err}",
                                self.workspace_id,
                                path.display()
                            );
                        }
                    }
                }
                lock_recover(&self.known).remove(slug);
                any_changed = true;
            }
        }

        // Pick rows whose body we actually need: new slugs, plus known slugs
        // whose `updatedAt` advanced on the server.
        let mut stale_ids: Vec<String> = Vec::new();
        for (slug, meta) in &new_by_slug {
            let prev = snapshot.iter().find(|(s, _)| s == slug).map(|(_, v)| v);
            let needs_fetch = match prev {
                None => true,
                Some(p) => p.updated_at < meta.updated_at,
            };
            if needs_fetch {
                stale_ids.push(meta.id.clone());
            }
        }

        if stale_ids.is_empty() {
            return Ok(any_changed);
        }

        let rows = self
            .client
            .get_design_systems_yaml_by_ids(&stale_ids)
            .await
            .context("getYamlByIds")?;

        for row in rows {
            let path = self.ds_folder.join(format!("{}.yaml", row.slug));
            self.stamp_written(path.clone());
            write_in_folder(&path, row.yaml.as_bytes())
                .with_context(|| format!("writing {}", path.display()))?;

            // Write `<slug>.exports.txt` from server `bundleExports`, or remove it if empty.
            let exports_path = self.ds_folder.join(format!("{}.exports.txt", row.slug));
            self.stamp_written(exports_path.clone());
            match row.bundle_exports.as_deref() {
                Some(names) if !names.is_empty() => {
                    let mut body = String::new();
                    body.push_str("# Named exports from the published bundle for `");
                    body.push_str(&row.slug);
                    body.push_str("`.\n");
                    body.push_str(
                        "# Auto-generated; safe to ignore. Use this list when authoring\n",
                    );
                    body.push_str(
                        "# the manifest's `scope:` block — copy the names you want exposed\n",
                    );
                    body.push_str("# in state JSX (skip hooks, contexts, utilities).\n\n");
                    for name in names {
                        body.push_str(name);
                        body.push('\n');
                    }
                    if let Err(err) = write_in_folder(&exports_path, body.as_bytes()) {
                        warn!(
                            "[ws:{}] failed to write {}: {err:#}",
                            self.workspace_id,
                            exports_path.display()
                        );
                    }
                }
                _ => {
                    if let Err(err) = std::fs::remove_file(&exports_path) {
                        if err.kind() != std::io::ErrorKind::NotFound {
                            warn!(
                                "[ws:{}] failed to remove {}: {err}",
                                self.workspace_id,
                                exports_path.display()
                            );
                        }
                    }
                }
            }
            // Detect publishes by another daemon once we have published this slug at least once.
            let prior_foreign_observed = lock_recover(&self.known)
                .get(&row.slug)
                .and_then(|prev| prev.foreign_publish_observed_at);
            let self_hash_now = lock_recover(&self.last_self_published)
                .get(&row.slug)
                .cloned();
            let foreign_publish_observed_at = detect_foreign_publish(
                row.published_bundle.as_ref().map(|pb| pb.js_hash.as_str()),
                self_hash_now.as_deref(),
                prior_foreign_observed,
                now_ms,
            );
            if let (Some(observed), None) = (foreign_publish_observed_at, prior_foreign_observed)
            {
                // Log once on first detection.
                let pb = row.published_bundle.as_ref().unwrap();
                let our = self_hash_now.as_deref().unwrap_or("?");
                warn!(
                    "[ws:{}] another daemon published `{}` at {} (server hash `{}`, our last `{}`). \
                     Two daemons publishing the same slug will race — confirm only one is responsible.",
                    self.workspace_id,
                    row.slug,
                    observed,
                    &pb.js_hash[..pb.js_hash.len().min(8)],
                    &our[..our.len().min(8)],
                );
            }

            // Schedule an initial build for newly discovered unpublished `kind: live` slugs.
            let was_known_before = snapshot.iter().any(|(s, _)| s == &row.slug);
            let is_local = crate::live_source::yaml_is_live_source(&row.yaml);
            let needs_initial_build = is_local
                && !was_known_before
                && row.published_bundle.is_none();

            // A status this daemon wrote comes back from the server cleaned.
            // The local copy, with absolute paths and the setup command,
            // stays for `_status.md`.
            let status = keep_local_status(
                lock_recover(&self.known).get(&row.slug).and_then(|p| p.status.clone()),
                row.status.clone(),
            );
            lock_recover(&self.known).insert(
                row.slug.clone(),
                KnownDs {
                    id: row.id.clone(),
                    yaml: row.yaml.clone(),
                    builtin_key: row.builtin_key.clone(),
                    updated_at: row.updated_at,
                    status,
                    published_bundle: row.published_bundle.clone(),
                    foreign_publish_observed_at,
                    framework: row.framework.clone(),
                    package_exports: row.package_exports.clone(),
                },
            );
            any_changed = true;

            if needs_initial_build {
                // Only build slugs registered on this machine.
                let registered_here = crate::live_source::registry::for_workspace(
                    &self.workspace_id,
                )
                .map(|entries| entries.iter().any(|e| e.slug == row.slug))
                .unwrap_or(false);
                if registered_here {
                    tracing::info!(
                        "[ws:{}] discovered freshly-init-live'd slug {}, scheduling initial build",
                        self.workspace_id,
                        row.slug,
                    );
                    Arc::clone(self).schedule_live_build_with(row.slug.clone(), BuildTrigger::Initial);
                }
            }
        }

        if any_changed {
            if let Err(err) = self.write_reference_md() {
                warn!(
                    "[ws:{}] regenerating _reference.md failed: {err:#}",
                    self.workspace_id
                );
            }
            if let Err(err) = self.write_status_md() {
                warn!(
                    "[ws:{}] regenerating _status.md failed: {err:#}",
                    self.workspace_id
                );
            }
            self.emit_state_change();
        }

        // Fallback: schedule a one-shot initial build for any registered local
        // slug in `known` that has never published (guarded per-session by
        // `auto_built_slugs` so failing builds do not hot-loop).
        self.schedule_unbuilt_local_slugs().await;

        Ok(any_changed)
    }

    /// Walk the live-sources registry and schedule a one-shot initial
    /// build for any slug we've never auto-built in this session whose
    /// known row is local-source-shaped and unpublished. Idempotent
    /// per session (the slug joins `auto_built_slugs` on first fire).
    async fn schedule_unbuilt_local_slugs(self: &Arc<Self>) {
        let entries = match crate::live_source::registry::for_workspace(&self.workspace_id) {
            Ok(e) => e,
            Err(_) => return,
        };
        for entry in entries {
            if !entry.repo_root.is_dir() {
                continue;
            }
            // Fire at most once per session; subsequent retries come from the file watcher.
            {
                let auto = lock_recover(&self.auto_built_slugs);
                if auto.contains(&entry.slug) {
                    continue;
                }
            }
            let known = lock_recover(&self.known);
            let Some(row) = known.get(&entry.slug) else {
                continue;
            };
            if row.published_bundle.is_some() {
                continue;
            }
            if !crate::live_source::yaml_is_live_source(&row.yaml) {
                continue;
            }
            drop(known);
            lock_recover(&self.auto_built_slugs).insert(entry.slug.clone());
            tracing::info!(
                "[ws:{}] auto-scheduling initial build for unbuilt local slug `{}` (registered + unpublished)",
                self.workspace_id,
                entry.slug,
            );
            Arc::clone(self).schedule_live_build_with(entry.slug, BuildTrigger::Initial);
        }
    }
}

/// Extract top-level `name:` from DS YAML.
fn parse_ds_display_name(yaml: &str) -> Option<String> {
    let val: serde_yaml::Value = serde_yaml::from_str(yaml).ok()?;
    val.get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// Pure decision for `KnownDs.foreign_publish_observed_at`:
/// - `Some(now())` when `server_hash != self_hash` (another daemon published)
/// - `prior_observation` otherwise (keeps the 5-minute warning alive across polls)
fn detect_foreign_publish(
    server_hash: Option<&str>,
    self_hash: Option<&str>,
    prior_observation: Option<f64>,
    now: impl Fn() -> f64,
) -> Option<f64> {
    match (server_hash, self_hash) {
        (Some(srv), Some(ours)) if srv != ours => Some(now()),
        _ => prior_observation,
    }
}

/// Whether this daemon runs the periodic health check. The server reports its
/// mode. In Local mode the daemon runs the check. On a team server the
/// server's worker runs it, so members' daemons do not each run it and
/// overwrite each other's results. A server that does not answer gets no
/// check this time.
async fn daemon_runs_health_check(client: &BackendHttpClient) -> bool {
    match client.local_single_user().await {
        Ok(local) => local,
        Err(err) => {
            warn!("health check skipped: could not read the server's mode: {err:#}");
            false
        }
    }
}

/// The status to keep for a design system after a pull: `local` when it is
/// the build status this daemon wrote and the server still has the same one,
/// which the server stores cleaned of this computer's paths and without the
/// setup command. Otherwise `server`.
fn keep_local_status(
    local: Option<DesignSystemStatus>,
    server: Option<DesignSystemStatus>,
) -> Option<DesignSystemStatus> {
    match (local, server) {
        (Some(local), Some(server))
            if local.source == "daemon-watcher"
                && server.source == local.source
                && server.checked_at == local.checked_at =>
        {
            Some(local)
        }
        (_, server) => server,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(source: &str, checked_at: f64, message: &str) -> DesignSystemStatus {
        DesignSystemStatus {
            ok: false,
            phase: "resolver".into(),
            errors: vec![crate::backend_client::DesignSystemStatusError {
                path: "source".into(),
                message: message.into(),
                hint_title: None,
                hint_suggestion: None,
                command: None,
            }],
            warnings: vec![],
            checked_at,
            source: source.into(),
            writer_version: None,
        }
    }

    /// The server stores a build's status without this computer's paths. The
    /// local copy keeps them for `_status.md` until a newer status arrives.
    #[test]
    fn this_computers_build_status_keeps_its_paths_after_a_pull() {
        let local = status("daemon-watcher", 5.0, "Could not resolve /Users/ana/code/app/src/a.ts");
        let server = status("daemon-watcher", 5.0, "Could not resolve src/a.ts");
        let kept = keep_local_status(Some(local.clone()), Some(server.clone())).unwrap();
        assert_eq!(kept.errors[0].message, local.errors[0].message);
        let newer = status("daemon-watcher", 6.0, "Could not resolve src/b.ts");
        let kept = keep_local_status(Some(local.clone()), Some(newer.clone())).unwrap();
        assert_eq!(kept.errors[0].message, newer.errors[0].message);
        let health = status("daemon-health", 5.0, "Bundle did not load");
        let kept = keep_local_status(Some(local), Some(health.clone())).unwrap();
        assert_eq!(kept.errors[0].message, health.errors[0].message);
    }

    /// A server that answers every request with `body`.
    async fn fake_server(body: &'static str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let res = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
                     Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len(),
                );
                let _ = sock.write_all(res.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn health_check_runs_only_when_the_server_reports_local_mode() {
        let local = fake_server(r#"{"status":"success","value":{"localSingleUser":true}}"#).await;
        assert!(daemon_runs_health_check(&BackendHttpClient::new(local)).await);

        let team = fake_server(r#"{"status":"success","value":{"localSingleUser":false}}"#).await;
        assert!(!daemon_runs_health_check(&BackendHttpClient::new(team)).await);

        let failing = fake_server(r#"{"status":"error","errorMessage":"down"}"#).await;
        assert!(!daemon_runs_health_check(&BackendHttpClient::new(failing)).await);
    }

    fn fixed_now() -> f64 {
        1_777_000_000_000.0
    }

    #[test]
    fn compute_effective_debounce_first_failures_are_zero_wait() {
        assert_eq!(compute_effective_debounce(0, BuildTrigger::Watch), LOCAL_BUILD_DEBOUNCE);
        assert_eq!(compute_effective_debounce(1, BuildTrigger::Watch), LOCAL_BUILD_DEBOUNCE);
        assert_eq!(compute_effective_debounce(2, BuildTrigger::Watch), LOCAL_BUILD_DEBOUNCE);
    }

    #[test]
    fn compute_effective_debounce_doubles_from_third_failure() {
        // 500ms baseline × 2^(n-2). 3→1s, 4→2s, 5→4s, 6→8s, 7→16s, 8→32s.
        assert_eq!(compute_effective_debounce(3, BuildTrigger::Watch), Duration::from_millis(1000));
        assert_eq!(compute_effective_debounce(4, BuildTrigger::Watch), Duration::from_millis(2000));
        assert_eq!(compute_effective_debounce(5, BuildTrigger::Watch), Duration::from_millis(4000));
        assert_eq!(compute_effective_debounce(6, BuildTrigger::Watch), Duration::from_millis(8000));
        assert_eq!(compute_effective_debounce(7, BuildTrigger::Watch), Duration::from_millis(16000));
        assert_eq!(compute_effective_debounce(8, BuildTrigger::Watch), Duration::from_millis(32000));
    }

    #[test]
    fn a_manual_trigger_never_waits_out_the_backoff() {
        assert_eq!(
            compute_effective_debounce(10, BuildTrigger::Manual),
            LOCAL_BUILD_DEBOUNCE,
        );
        assert_eq!(
            compute_effective_debounce(u32::MAX, BuildTrigger::Manual),
            LOCAL_BUILD_DEBOUNCE,
        );
        assert_eq!(
            compute_effective_debounce(10, BuildTrigger::Watch),
            Duration::from_secs(128),
        );
        assert_eq!(
            compute_effective_debounce(u32::MAX, BuildTrigger::Watch),
            LOCAL_BUILD_BACKOFF_CAP,
        );
    }

    #[test]
    fn compute_effective_debounce_caps_at_5_min() {
        assert_eq!(
            compute_effective_debounce(20, BuildTrigger::Watch),
            LOCAL_BUILD_BACKOFF_CAP
        );
        assert_eq!(
            compute_effective_debounce(100, BuildTrigger::Watch),
            LOCAL_BUILD_BACKOFF_CAP
        );
        assert_eq!(
            compute_effective_debounce(u32::MAX, BuildTrigger::Watch),
            LOCAL_BUILD_BACKOFF_CAP
        );
    }

    #[test]
    fn no_self_hash_means_no_contention_yet() {
        assert_eq!(
            detect_foreign_publish(Some("abc123"), None, None, fixed_now),
            None
        );
    }

    #[test]
    fn matching_hash_means_no_contention() {
        // Carry over prior observation; clearing happens in `record_local_publish`.
        assert_eq!(
            detect_foreign_publish(Some("abc"), Some("abc"), Some(123.0), fixed_now),
            Some(123.0),
        );
        assert_eq!(
            detect_foreign_publish(Some("abc"), Some("abc"), None, fixed_now),
            None,
        );
    }

    #[test]
    fn mismatched_hash_stamps_now() {
        assert_eq!(
            detect_foreign_publish(Some("foreign"), Some("ours"), None, fixed_now),
            Some(fixed_now()),
        );
    }

    #[test]
    fn carries_prior_observation_when_no_published_bundle() {
        assert_eq!(
            detect_foreign_publish(None, Some("ours"), Some(456.0), fixed_now),
            Some(456.0),
        );
    }
}
