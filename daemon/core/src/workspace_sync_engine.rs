//! Per-workspace sync engine for design systems.
//!
//! Design systems live in Backend as plain YAML rows (not Yjs documents), so
//! this is a much simpler model than `SyncEngine`: poll
//! `designSystems:listForWorkspace`, materialize each row to disk under
//! `<ds_folder>/<slug>.yaml`, watch the folder for local edits, push them back
//! via `designSystems:update`. Built-in templates are written read-only —
//! `seedBuiltins` resets their YAML on every workspace load in the UI, so
//! pushing local edits would just lose them.
//!
//! Registers its own workspace-scoped attendance ping so the workspace
//! "Synced" indicator (Design Systems page) lights up even when the
//! workspace has zero projects to back it. Per-project `SyncEngine`s also
//! ping; `attendance:daemonsForWorkspace` unions both signals and dedupes
//! by sessionId, so workspaces with projects are unaffected.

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
// Mirrors `sync_engine::PRESENCE_PING_MS`. Workspace attendance rows go
// stale at 60s on the server; pinging at 45s keeps the Design Systems page's
// "Synced" indicator solid, well under the stale window.
const PRESENCE_PING_MS: u64 = 45_000;

// How often the periodic health check re-validates every non-builtin DS.
// 30 min is the sweet spot: fast enough to catch an esm.sh outage or a
// package yank within half an hour, slow enough that we don't burn
// subprocess spawns on a stable workspace. Per-DS sequential inside the
// tick keeps memory bounded.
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
    /// Whatever validation status the server has for this row right now.
    /// Populated on each `pull_and_apply` and locally refreshed after a
    /// successful validator run. Optional because brand-new rows haven't
    /// been validated by anyone yet.
    pub status: Option<DesignSystemStatus>,
    /// Daemon-managed publish metadata for `kind: live` rows. Compared
    /// against freshly-built bundle hashes by `build_loop::run_live_build`
    /// to skip uploads when the engineer's edit produced byte-identical
    /// output. Populated on each pull and optimistically refreshed after
    /// a successful local publish; absent for every other source kind.
    pub published_bundle: Option<PublishedBundle>,
    /// Set when the most recent `pull_and_apply` observed a
    /// `published_bundle.js_hash` that doesn't match our own most-recent
    /// self-publish for this slug — i.e. a second daemon (same user on a
    /// different machine, or another team member with the same repo) is
    /// also publishing this DS. Surfaced in `_status.md` as a warning
    /// for ~5 minutes after the last observation, then expires on its
    /// own. `None` until the first contention is detected.
    pub foreign_publish_observed_at: Option<f64>,
    /// Authoring framework from the row (`"react"` / `"vue"`). `None` for
    /// rows that predate the column; readers treat that as React. Drives
    /// the framework-specific wording in `_reference.md`.
    pub framework: Option<String>,
    /// The row's `packageExports`: which exports the last publish recorded
    /// as coming from an npm package. `None` when the row has none.
    pub package_exports: Option<Vec<crate::importer::bundler::PackageExport>>,
}

/// In-flight validation tasks keyed by slug. We abort the previous task
/// for a slug whenever a new edit arrives so rapid saves coalesce into
/// one subprocess spawn. The 3s pre-sleep in `validate_and_publish` means
/// a burst of edits inside that window runs Node exactly once.
type PendingValidations = Arc<AsyncMutex<HashMap<String, JoinHandle<()>>>>;

/// Per-slug build state. Replaces the prior `HashMap<slug, JoinHandle>`
/// which only tracked the debounce window — once the inner task had
/// passed the `sleep(LOCAL_BUILD_DEBOUNCE)` and started `run_live_build`,
/// the slot looked free to another scheduler and a parallel build would
/// spawn. The trial-run install retry-thrash bug (round-3 excalidraw,
/// dashy, rocketchat: 5+ concurrent `yarn install` processes racing on
/// EEXIST symlinks) was the loudest symptom of that. The state machine
/// here makes the slot held for the whole build lifecycle so a second
/// trigger arriving mid-build collapses into a single follow-up.
enum BuildSlot {
    /// Build is in the 500ms debounce window. Replacing this slot with
    /// a new Pending aborts the prior task so the latest save wins.
    Pending(JoinHandle<()>),
    /// `run_live_build` is currently executing. A new schedule arriving
    /// here flips `followup_queued` to `true` and returns rather than
    /// spawning a parallel build. When the running build completes, if
    /// `followup_queued` is true the build_loop re-schedules itself —
    /// collapsing N rapid triggers into one follow-up regardless of N.
    Running { followup_queued: bool },
}

/// Per-slug build coordination. See [`BuildSlot`] for the lifecycle.
type PendingLocalBuilds = Arc<AsyncMutex<HashMap<String, BuildSlot>>>;

/// Debounce window for `kind: live` rebuilds. Tighter than the validator's
/// 3s because the engineer is editing live and expects the canvas to flip
/// within ~2s of save; the build itself takes most of that budget.
const LOCAL_BUILD_DEBOUNCE: Duration = Duration::from_millis(500);

/// Cap on the exponential-backoff growth applied to `LOCAL_BUILD_DEBOUNCE`
/// after consecutive failures. Past this point we give up backing off
/// further — the user almost certainly needs to read the failure and edit
/// something, no number of retries will fix it on their behalf. 5 min is
/// long enough that the daemon isn't burning CPU on hopeless retries,
/// short enough that the next save still triggers a build within a coffee
/// break.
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

/// Where a build request came from.
///
/// It decides two things a watcher-driven build must not get: the reserved
/// concurrency lane, and exemption from the failure backoff. A user who clicks
/// Rebuild on a slug that has failed four times is asking to see the failure
/// again *now* — making them wait out an eight-minute exponential backoff is
/// the machine arguing with them (issue #265).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BuildTrigger {
    /// A file event, a poll, or the resume sweep.
    Watch,
    /// A design system on this computer has no build yet. Nothing has
    /// changed since a running build started, so a running build answers
    /// this request and no second build is queued after it.
    Initial,
    /// The user asked for this slug by name.
    Manual,
}

/// Compute the pre-build sleep given a count of consecutive failures.
/// First two failures behave as before (no extra wait). Past that, each
/// additional failure doubles the debounce; capped at
/// [`LOCAL_BUILD_BACKOFF_CAP`]. Pure function so the math is unit-testable
/// without spinning up an engine.
fn compute_effective_debounce(consecutive_failures: u32, trigger: BuildTrigger) -> Duration {
    // A manual trigger never backs off. Note it does NOT reset the counter:
    // the watcher path's backoff is protecting the machine from a repo that
    // fails on every save, and one hand-driven retry is not evidence that has
    // stopped being true.
    if trigger == BuildTrigger::Manual || consecutive_failures < 3 {
        return LOCAL_BUILD_DEBOUNCE;
    }
    // n=3 → 2x, n=4 → 4x, n=5 → 8x, ... clamped via saturating_pow
    // so a runaway counter doesn't overflow on the multiplication.
    let exponent = consecutive_failures.saturating_sub(2);
    let multiplier: u32 = 2u32.saturating_pow(exponent.min(20));
    let scaled = LOCAL_BUILD_DEBOUNCE.saturating_mul(multiplier);
    scaled.min(LOCAL_BUILD_BACKOFF_CAP)
}

/// One entry in the engine's `build_phase` map. Cheap-to-clone so
/// `ds_snapshot` can hand it to `_status.md` rendering without leaking
/// the lock.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildPhaseInfo {
    /// Short token: `"install"`, `"workspace-build"`, `"vite"`, `"publish"`.
    /// Surfaced verbatim in `_status.md`.
    pub phase: String,
    /// Epoch milliseconds when this phase started; the renderer turns
    /// this into "X minutes elapsed" text.
    pub started_at_ms: f64,
}

/// Public, owned snapshot of one DS row. Returned from
/// [`WorkspaceSyncEngine::ds_snapshot_public`] for UI surfaces (tray) that
/// need a stable view of "everything the engine currently knows about this
/// workspace's design systems". Joined against the per-machine
/// `live_source::registry` and per-repo sidecar to fill in repo paths +
/// install config in the Tauri layer. Serialisable because a `statecraft
/// sync` process publishes these to `live-status.json` for the desktop app.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DsRowSnapshot {
    pub id: String,
    pub slug: String,
    pub display_name: String,
    /// `Some(<key>)` for built-in templates the editor seeds. UI hides
    /// these from local-DS lists.
    pub builtin_key: Option<String>,
    /// True when the YAML's `source.kind` is `local` — the only kind the
    /// daemon publishes from disk.
    pub is_local: bool,
    /// Parsed `source.kind` token from the YAML. One of `"live" | "npm" |
    /// "css" | "none" | "host" | "unknown"`. Used by the tray to render a
    /// badge on every workspace DS, including ones the daemon doesn't
    /// publish from disk. `is_local` is the dedicated boolean for the
    /// hot-path equality check; this field exists so the UI can distinguish
    /// `npm` / `css` / `host` / `none` for read-only summary rows.
    pub source_kind: String,
    pub status: Option<DesignSystemStatus>,
    pub published_bundle: Option<PublishedBundle>,
    pub foreign_publish_observed_at: Option<f64>,
    /// Mid-build phase + start time when a `kind: live` rebuild is in
    /// flight. `None` between builds.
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
    /// Persistent per-install daemon session id. Reused for both the
    /// workspace-scoped attendance ping and any future workspace-level
    /// signals that need to identify the daemon to Backend.
    session_id: String,
    /// slug -> known state. Mutated on every successful poll and after a
    /// successful local-edit push.
    known: Arc<Mutex<HashMap<String, KnownDs>>>,
    written_paths: WrittenPaths,
    pending_validations: PendingValidations,
    pending_local_builds: PendingLocalBuilds,
    /// Per-slug count of consecutive build failures. Drives the
    /// exponential backoff that lengthens the pre-build debounce after
    /// repeated failures — without this, a broken build would re-run
    /// every 500ms on every file save and the user would never see the
    /// daemon "settle". Reset to 0 on the next successful build (any
    /// `BuildOutcome::Published` or `BuildOutcome::NoChange`).
    /// `CancelledByShutdown` is neither success nor failure; it leaves
    /// the count untouched. See [`compute_effective_debounce`] for the
    /// scaling formula.
    consecutive_build_failures: Arc<AsyncMutex<HashMap<String, u32>>>,
    /// slug -> SHA-256 of the most recent bundle this daemon process
    /// published. Compared in `pull_and_apply` against the server's
    /// current `published_bundle.js_hash` to detect another daemon
    /// publishing the same slug — only meaningful once we've published
    /// ourselves at least once (a first-ever observation of a foreign
    /// hash is just "this row was set up before us", not contention).
    last_self_published: Arc<Mutex<HashMap<String, String>>>,
    /// Design system id -> the result of this computer's own last build.
    /// Loaded from and saved to [`crate::own_builds`], so it survives a
    /// restart. See [`DsRowSnapshot::last_build`].
    own_last_build: Arc<Mutex<HashMap<String, LastBuild>>>,
    /// Slugs we've already auto-scheduled an initial bundle build for in
    /// this engine session. Populated by `pull_and_apply`'s belt-and-
    /// braces fallback so we don't keep re-firing builds for a slug that
    /// failed once (the watcher takes over after the engineer edits a
    /// file). Cleared only on engine restart.
    auto_built_slugs: Arc<Mutex<HashSet<String>>>,
    /// slug -> phase + start time for the in-flight `kind: live` build.
    /// Surfaced in `_status.md` so engineers staring at a slow first-time
    /// install know whether the daemon is doing something or hung
    /// (round-2 bluesky / round-3 supabase: a 5+ minute pnpm install
    /// looked indistinguishable from a stuck daemon). Set by
    /// `build_loop::run_live_build` at phase boundaries; cleared on
    /// completion (success or failure). Stale entries (process crash
    /// before clear) stay until the next build's set call overwrites
    /// them.
    build_phase: Arc<Mutex<HashMap<String, BuildPhaseInfo>>>,
    /// slug -> latest cleaned dev server record on this machine, surfaced in `_status.md`.
    dev_servers: Arc<Mutex<HashMap<String, crate::importer::dev_server::DevServerRecord>>>,
    /// Optional callback fired after any in-memory mutation that affects
    /// what a UI like the tray would render — build phase changes, status
    /// updates, published-bundle rotations, foreign-publish detections,
    /// or content drops. The closure is set once at engine startup by the
    /// tray (see `set_state_change_emitter`); CLI-only daemons leave it
    /// unset and pay zero cost. Coalescing is the closure's
    /// responsibility — the engine fires synchronously on every relevant
    /// mutation, so a 50-event burst calls the closure 50 times.
    state_change_emitter: OnceLock<Box<dyn Fn() + Send + Sync>>,
    /// Tracks the process-group leaders of in-flight live builds (vite +
    /// its sass-embedded / dart-sass grandchildren). The tray's
    /// `RunEvent::ExitRequested` handler calls `shutdown_all` so the whole
    /// build subtree dies on Cmd+Q rather than orphaning to launchd. See
    /// `process_registry.rs`.
    process_registry: Arc<crate::process_registry::BuildProcessRegistry>,
    stop_tx: mpsc::Sender<()>,
    /// Wakes every background task on shutdown. Separate from `stop_tx`
    /// because mpsc only delivers to one receiver; the health loop is a
    /// second subscriber that couldn't share the channel.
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

        // Initial pull: materialize everything so the folder is populated
        // before the watcher starts emitting events.
        if let Err(err) = engine.pull_and_apply().await {
            warn!("[ws:{}] initial pull failed: {err:#}", workspace_id);
        }
        // Regardless of whether the pull saw any new rows, make sure the
        // component catalog reflects what we have now — covers the case
        // where the yamls were already on disk from a prior run.
        if let Err(err) = engine.write_reference_md() {
            warn!("[ws:{}] writing _reference.md failed: {err:#}", workspace_id);
        }
        if let Err(err) = engine.write_status_md() {
            warn!("[ws:{}] writing _status.md failed: {err:#}", workspace_id);
        }

        // Resume-on-startup for `kind: live` design systems. Cheap (one
        // dir walk + one JSON read per registered slug); only spawns a
        // Vite build when the engineer actually edited something while
        // the daemon was down. Runs after the initial pull so `known`
        // already has each slug's `published_bundle`.
        build_loop::resume_live_builds_if_needed(&engine);

        // Workspace-scoped presence ping. Lets the Design Systems page show
        // "Synced" for workspaces with zero projects (where per-project
        // SyncEngines never spawn). Fire one immediately, then on
        // PRESENCE_PING_MS until stop_notify fires.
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

        // Periodic health check. Separate task from the poll loop because
        // its cadence (30 min) and work (spawning Node per DS) are
        // unrelated to the poll's purpose. Skips the first tick — initial
        // pull already populated status from Backend; we don't need to
        // re-validate immediately on daemon start. Runs only in Local mode.
        // On a team server the server's worker runs it for every member.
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

    /// Force one immediate `pull_and_apply` pass, ignoring the engine's
    /// own back-off cadence. Used by the tray's user-triggered "Sync now"
    /// so a DS list change made elsewhere (CLI, web editor) lands in the
    /// tray right away instead of waiting up to `POLL_MAX_MS`. Returns the
    /// same `any_changed` bool the internal poll loop uses; callers
    /// typically ignore it since `emit_state_change` already fired
    /// for them.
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

    /// Install a callback that fires whenever in-memory DS state mutates
    /// in a way the UI cares about — see [`Self::emit_state_change`].
    /// Idempotent: only the first call wins, so reconciles can blindly
    /// re-set without juggling old closures. CLI-only daemons skip this
    /// entirely; tray sets it once at engine startup.
    ///
    /// Fires one synthetic emit immediately on install so callers that
    /// install the emitter AFTER `start()`'s initial `pull_and_apply` (the
    /// reconcile_projects pattern) still surface the freshly-populated
    /// state to the UI without waiting for the next mutation. The emit
    /// goes through the closure's normal coalesce/throttle, so a frontend
    /// that subscribes during the throttle window catches the event.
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

    /// Public, owned snapshot of every DS the engine currently tracks for
    /// this workspace, slug-sorted. Drives the tray's "Design systems on
    /// this machine" panel — joined against the per-machine registry +
    /// per-repo sidecar to produce the final per-row UI shape. Built-in
    /// rows are included so callers can filter on `is_local` / `builtin_key`
    /// as needed.
    ///
    /// Hands back owned strings so the caller can release the lock and
    /// move on to async work without LIFETIMEs leaking out of the engine.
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

    /// Optimistically refresh `published_bundle` after a successful local
    /// build. Lets the next debounced fire short-circuit on hash match
    /// without waiting for the next poll to bring the authoritative
    /// server copy back. Quietly drops if the slug isn't known yet (race
    /// with a fresh `init-live` whose row hasn't polled in).
    ///
    /// Also stamps `last_self_published[slug] = js_hash` so the next pull
    /// can tell "the hash on the server is one we just published" from
    /// "another daemon overwrote our publish" — see
    /// `detect_foreign_publish` in `pull_and_apply`.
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
            // Clear any prior contention flag — we just published, so
            // we're definitively the most recent publisher right now.
            existing.foreign_publish_observed_at = None;
        }
        drop(k);
        self.emit_state_change();
    }

    /// Update the in-memory status for a slug after we've just published
    /// a fresh `DesignSystemStatus` to Backend. Keeps `_reference.md` /
    /// `_status.md` in sync with the wire state without waiting for the
    /// next pull to round-trip the status field. Quietly drops on
    /// unknown slugs.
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

    /// Schedule a validator run for the given slug. Fire-and-forget: the
    /// watcher should not await this, so a slow esm.sh fetch doesn't
    /// block the user's next save. Per-slug debounced (3s) — rapid
    /// successive edits coalesce into a single Node subprocess spawn,
    /// always validating the *most recent* YAML.
    ///
    /// Source defaults to `DaemonWatcher`; the periodic health check
    /// calls the inner `run_validation_now` path directly with
    /// `DaemonHealth`.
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
                // The previous task, if still in its 3s sleep, would have
                // validated a now-stale YAML. Abort it and keep ours.
                prev.abort();
            }
        });
    }

    /// Schedule a `kind: live` rebuild for the given slug. Mirrors
    /// [`Self::schedule_validate`] but with a tighter (500ms) debounce
    /// because the engineer is editing live and the canvas waits on the
    /// republish before the change shows up.
    ///
    /// Bundle work runs in `live_source::build_loop::run_live_build`,
    /// which handles the no-op-if-unchanged check, the upload, and the
    /// `publishLocalBundle` mutation. Errors are logged here — Phase 4
    /// will promote them into structured `_status.md` entries so
    /// engineers see the classified Vite log without tail-following the
    /// daemon's tracing output.
    pub fn schedule_live_build(self: Arc<Self>, slug: String) {
        self.schedule_live_build_with(slug, BuildTrigger::Watch);
    }

    /// `schedule_live_build`, but saying where the request came from.
    ///
    /// Split out rather than adding a parameter to the public verb because the
    /// eight existing call sites are all watcher-driven and reading `Watch` at
    /// each of them would be noise. See [`BuildTrigger`] for what `Manual` buys.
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
            // Acquire the slot lock up-front so we can atomically read +
            // mutate the state. Holding the mutex while we spawn the
            // inner task is fine — `tokio::spawn` returns immediately
            // and only the spawned future awaits; the lock is dropped
            // before the inner task ever tries to re-acquire it for
            // its Pending→Running transition.
            let mut slots = engine.pending_local_builds.lock().await;
            if trigger == BuildTrigger::Initial && matches!(slots.get(&slug), Some(BuildSlot::Running { .. })) {
                // The running build is the first build this asks for.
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
                    // A build is in flight. Collapse multiple
                    // file-save triggers into a single follow-up so we
                    // don't pile up parallel installs / vite runs.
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
                    // Still in the debounce window — the latest save
                    // wins, so abort the prior pending task and replace.
                    prev.abort();
                }
                None => {
                    // Fresh schedule.
                }
            }

            let handle = tokio::spawn({
                let engine = Arc::clone(&engine);
                let slug = slug.clone();
                async move {
                    // Read the current consecutive-failure count
                    // and pick the effective debounce. After 3+
                    // failures the wait grows exponentially up to a
                    // 5-min cap — saves the daemon from a tight
                    // file-event → fail → retry loop on broken DSes.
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
                    // First-build race fix: the watcher's reconcile fires
                    // `schedule_live_build` within ~3s of `statecraft
                    // import` exiting, but the CLI's three-way write
                    // (sidecar → registry → Backend row) returns before
                    // the engine's `known` cache has been refreshed via
                    // its poll cycle. Without synchronisation, the
                    // build_loop's `known_for_slug` lookup misses and
                    // the build errors out with "registered locally
                    // but server hasn't acknowledged yet" — defeating
                    // the whole point of the watcher trigger. Force a
                    // pull here when `known` is missing this slug so
                    // we wait for the Backend roundtrip before
                    // proceeding. Cheap (one HTTP call) and only paid
                    // when actually racing. Non-fatal on error — the
                    // build_loop's own error surface handles a still-
                    // missing row, and the next poll cycle will catch
                    // up via the belt-and-braces path.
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
                    // Transition Pending → Running BEFORE the actual
                    // build starts. From this point on, any new
                    // schedule arriving for this slug collapses into a
                    // single follow-up rather than spawning in
                    // parallel.
                    {
                        let mut slots = engine.pending_local_builds.lock().await;
                        slots.insert(
                            slug.clone(),
                            BuildSlot::Running { followup_queued: false },
                        );
                    }
                    // Take a global build slot. `BuildSlot::Running` is
                    // already set, so a trigger arriving while we queue here
                    // collapses into `followup_queued` rather than aborting a
                    // build that is about to start — which is why the permit is
                    // taken after the transition, not before it. Held for the
                    // whole build and dropped on every exit path.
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
                    // Update the consecutive-failure counter based on
                    // outcome. Cancellation is neither a success nor a
                    // failure — it leaves the count untouched so a
                    // mid-shutdown abort doesn't reset hard-won
                    // backoff progress nor make things look worse.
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

                    // Build finished. Check for a queued follow-up:
                    // any number of schedules that arrived while we
                    // were running collapsed into a single bit.
                    let should_followup = {
                        let mut slots = engine.pending_local_builds.lock().await;
                        let queued = matches!(
                            slots.get(&slug),
                            Some(BuildSlot::Running { followup_queued: true })
                        );
                        slots.remove(&slug);
                        // Not when every request was the build's own writes,
                        // or a turn of a loop that has been stopped.
                        queued && build_echo::followup_needed(&engine.workspace_id, &slug)
                    };
                    if should_followup {
                        // INFO: this is the second of the two paths that could
                        // schedule a build without saying so, and between them
                        // they ran an endless rebuild loop that read as having
                        // no cause at all (#273). One line per follow-up, which
                        // is one per build.
                        tracing::info!(
                            "[ws:{}] firing queued follow-up build for {slug}",
                            engine.workspace_id
                        );
                        // The follow-up inherits the trigger. A save that
                        // lands while a manual rebuild is running came from a
                        // user who is sitting there watching it, so it keeps
                        // the lane and the backoff exemption.
                        Arc::clone(&engine).schedule_live_build_inner(slug, trigger, BuildRequest::FollowUp);
                    }
                }
            });
            slots.insert(slug, BuildSlot::Pending(handle));
        });
    }

    /// Actually run the validator now (no debounce) and publish status.
    /// Updates the in-memory `known` row's `status` field too so the
    /// next `_reference.md` / `_status.md` regeneration picks it up.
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
                // Watcher path has real URLs (post-upload). Daemon-health
                // runs on stored YAML too, same story.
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

        // Regenerate both agent-facing files so the inline `Status:` stamp
        // in `_reference.md` and the full dossier in `_status.md` flip in
        // the same write cycle as the Backend publish.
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

    /// Periodic health tick: walk every non-builtin DS in the workspace,
    /// re-run the validator against its current YAML, publish if the
    /// verdict changed. Built-ins are skipped — their YAML is reset by
    /// `seedBuiltins` on every workspace load, so a health-check
    /// regression on them is never actionable.
    ///
    /// Sequential inside the tick so we don't spawn N Node subprocesses
    /// at once. Per-DS duration is bounded by the validator's own 60s
    /// timeout, so total per-tick budget is `n_ds * 60s`. Infra failures
    /// (node missing, timeout) log and continue — we'd rather keep the
    /// old status than replace it with uninformative infra noise.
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
                // Infra failure — leave the prior status alone.
                continue;
            };

            // For `kind: live`, the validator only proves the MANIFEST is
            // valid — not that a bundle builds/renders. A live DS that has
            // never published would otherwise flip its build FAIL to a bare
            // "OK — checked by daemon-health" with no `Last published:` line,
            // masking that the canvas has nothing to render (issue #173).
            // Carry the failure forward until a publish succeeds; OK→FAIL
            // regressions (manifest broke) still flow through below.
            if result.ok
                && published_bundle.is_none()
                && crate::live_source::yaml_is_live_source(&yaml)
            {
                continue;
            }

            // Only publish when something changed. Reduces noise on
            // `_status.md` and on the `updateStatus` mutation.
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

    /// Snapshot every known DS as `(slug, yaml, status, published_bundle,
    /// foreign_publish_observed_at)` in a stable (slug-sorted) order.
    /// Both reference-md and status-md generation read from the same
    /// snapshot to stay in sync on any given tick. The bundle and
    /// foreign-publish fields are both `None` for every source kind
    /// other than `kind: live`. The `build_phase` field is `Some` only
    /// when a `kind: live` build is mid-flight for that slug.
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

    /// Mark `slug`'s in-flight build as being in `phase`. Called from
    /// the build loop at phase transitions; cheap (one HashMap insert
    /// + epoch-time read). The caller should pair this with
    /// `clear_build_phase` on success or failure so `_status.md` doesn't
    /// keep showing "currently: vite (52m elapsed)" after the build
    /// finished.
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

    /// Regenerate `_design-systems/_reference.md` from the in-memory DS
    /// catalog. Idempotent — a no-op when the content is unchanged.
    ///
    /// Lives at `<ds_folder>/_reference.md`. The workspace watcher filters by
    /// `.yaml` extension so it'll drop the event regardless, but stamping
    /// keeps it obviously a daemon write for any future routing logic.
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

    /// Regenerate `_design-systems/_status.md` from the in-memory DS
    /// catalog. The validation-status dossier agents read to find out
    /// whether a DS they just edited actually renders. Same idempotency
    /// story as `write_reference_md`.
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

    /// Pull current design systems and reconcile with `known` + disk.
    /// Returns `true` if anything changed (signals the caller to reset
    /// back-off to the minimum poll interval).
    ///
    /// Two-phase fetch: first a cheap meta listing to detect deletions and
    /// find rows with newer `updatedAt`; then a batched body fetch for just
    /// the stale rows. Idle polls move only a handful of bytes instead of
    /// every yaml body in the workspace.
    ///
    /// Build-on-discovery: a freshly init-live'd `kind: live` slug shows
    /// up here as a new row with `published_bundle: None`. We schedule its
    /// first build immediately (instead of waiting for a file-change event
    /// from the watcher) so the user / agent doesn't sit looking at the
    /// resolver's "hasn't been published yet" placeholder. Returns the list
    /// of slugs that need an initial build; caller schedules them once it
    /// has an `Arc<Self>`.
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

            // Sibling `<slug>.exports.txt` carries the bundle's named
            // exports for engineers + agents authoring `scope:` by hand
            // (see `live-source.md`). Pure read-only render of server-
            // side `bundleExports`; absent / empty list ⇒ delete the file
            // so we don't leak a stale list when a row's exports clear.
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
            // Foreign-publish detection: if the row's incoming js_hash
            // doesn't match the hash we last self-published for this
            // slug, another daemon has rotated the bundle pointer
            // since our last build. Only meaningful once we've published
            // ourselves (no record → no "ours vs theirs" comparison to
            // make). The renderer surfaces this in `_status.md` as a
            // contention warning that ages out after ~5 minutes.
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
                // First-time detection (or recovery after a clear) — log
                // once so the daemon's tracing output flags the race.
                // Subsequent pulls that just carry the timestamp forward
                // stay quiet.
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

            // Detect first-time discovery of a kind:local slug whose
            // bundle hasn't been published yet — that's the signal to fire
            // an initial build. Two checks: the row is local-source-shaped
            // (yaml says so), and the slug wasn't already in `known` before
            // this pull (so we don't re-fire builds on every poll).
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
                // Only schedule when the registry says THIS machine is
                // the one with the repo on disk. Otherwise we'd waste
                // bundler cycles on slugs registered against another
                // engineer's workstation (the registry is per-machine).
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

        // Belt-and-braces: schedule an initial build for any registered
        // local slug whose row exists in `known` but has never been
        // published, exactly once per engine session. The primary trigger
        // for first builds is `needs_initial_build` above (which fires
        // when a brand-new local-source row appears in `pull_and_apply`),
        // but races between the CLI's three-way write (sidecar →
        // registry → Backend) and a poll arriving mid-write left us with
        // slugs that never got their initial build. The session-scoped
        // `auto_built_slugs` set means we don't hot-loop on a slug whose
        // build keeps failing — once we've fired one, the watcher takes
        // over for save-driven rebuilds.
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
            // Skip slugs we've already auto-fired for in this session.
            // This is the rate-limit — a failing build leaves the FAIL
            // status in `known.status`, but we don't keep retrying every
            // poll. The watcher picks up the next save and re-tries.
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

/// Extract the top-level `name:` field from a DS yaml. Best-effort: returns
/// `None` if the document doesn't parse or has no name. Uses `serde_yaml`
/// directly rather than the `agent_docs::DsDoc` struct so this module doesn't
/// pull in the full render types.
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

/// Pure-function decision for "should we record a foreign-publish
/// observation right now?" Extracted so the contention path is unit-
/// testable without spinning up a real Backend round trip.
///
/// Returns the timestamp to stamp on `KnownDs.foreign_publish_observed_at`:
/// - `Some(now())` when the server hash differs from our last self-
///   published hash (genuine contention)
/// - `prior_observation` when there's no fresh evidence — keeps the
///   warning visible for its 5-minute display window across subsequent
///   polls that just see the same foreign hash again
/// - `None` when we have no published_bundle to compare against, or no
///   self-publish history yet (first-ever observation isn't contention)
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
        // First two failures don't trigger backoff — the user's still
        // editing and we want the canvas to flip within ~2s. Same as
        // pre-backoff behaviour for the common case.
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
        // Issue #265. The backoff exists to stop the daemon retrying a hopeless
        // repo on every save; it was never meant to apply to a person clicking
        // Rebuild, who is asking to see the failure again now.
        assert_eq!(
            compute_effective_debounce(10, BuildTrigger::Manual),
            LOCAL_BUILD_DEBOUNCE,
        );
        assert_eq!(
            compute_effective_debounce(u32::MAX, BuildTrigger::Manual),
            LOCAL_BUILD_DEBOUNCE,
        );
        // The paired negative: the exemption is for the user, not for everyone.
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
        // Past ~n=12 we'd blow past the 5-min cap; clamp.
        assert_eq!(
            compute_effective_debounce(20, BuildTrigger::Watch),
            LOCAL_BUILD_BACKOFF_CAP
        );
        assert_eq!(
            compute_effective_debounce(100, BuildTrigger::Watch),
            LOCAL_BUILD_BACKOFF_CAP
        );
        // u32::MAX must not overflow — saturating_pow + min() handle it.
        assert_eq!(
            compute_effective_debounce(u32::MAX, BuildTrigger::Watch),
            LOCAL_BUILD_BACKOFF_CAP
        );
    }

    #[test]
    fn no_self_hash_means_no_contention_yet() {
        // First time we see a kind: live row's published_bundle, before
        // we've ever published ourselves — that's just "this row was
        // set up before us", not contention.
        assert_eq!(
            detect_foreign_publish(Some("abc123"), None, None, fixed_now),
            None
        );
    }

    #[test]
    fn matching_hash_means_no_contention() {
        // Server confirms our last publish. Carry over any prior
        // observation timestamp so the renderer's 5-minute window keeps
        // showing the warning if there was one — recovery doesn't clear
        // the flag here; that happens in `record_local_publish`.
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
        // The contention case — server has a hash we didn't publish.
        assert_eq!(
            detect_foreign_publish(Some("foreign"), Some("ours"), None, fixed_now),
            Some(fixed_now()),
        );
    }

    #[test]
    fn carries_prior_observation_when_no_published_bundle() {
        // Edge: row temporarily lost its publish (manual mutation,
        // pre-publish state). We should keep showing any prior warning
        // until it ages out naturally.
        assert_eq!(
            detect_foreign_publish(None, Some("ours"), Some(456.0), fixed_now),
            Some(456.0),
        );
    }
}
