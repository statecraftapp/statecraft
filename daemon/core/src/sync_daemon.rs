//! The folder-sync supervisor: every project and workspace engine, the root
//! file watcher, the discovery loop that keeps them matched to what the user
//! can see, and the health loop that writes the heartbeat.
//!
//! It used to live in the desktop app (`daemon/tray/src-tauri/src/state.rs`),
//! with a thinner copy in `statecraft sync`. Both now host this one, so the
//! two cannot drift: the desktop app runs it in-process when it is pointed at
//! a team server, and `statecraft sync` runs it everywhere else, including as
//! a child of the local stack.
//!
//! The host supplies three hooks (`SyncHooks`) for the things only it can do:
//! tell its UI that design-system state changed, rebuild a menu when watcher
//! health changes, and react to a session the server has ended.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use tokio::sync::Mutex;

use crate::agent_docs::{
    claude_md_pointer, fetch_sync_root_agents_md, workspace_agents_md, write_if_changed, DsSummary,
    ProjectDocSummary, WorkspaceSummary,
};
use crate::auth::{self, StoredAuth};
use crate::convex_client::{ConvexHttpClient, ProjectSummary};
use crate::daemon_status;
use crate::folder_claims::{FolderClaim, FolderClaims};
use crate::locks::lock_recover;
use crate::saved_doc;
use crate::serializer;
use crate::session;
use crate::sync_engine::SyncEngine;
use crate::watcher::{self, EngineRoutes, RootWatcher, CANARY_INTERVAL};
use crate::workspace_sync_engine::WorkspaceSyncEngine;
use crate::workspace_watcher::WorkspaceFolderWatcher;

/// How often the background discovery loop polls Convex for changes to the
/// user's accessible-project set. This is also the loop that detects project
/// renames (a changed slug → move the on-disk folder), so the interval bounds
/// how long a rename takes to roundtrip to the tray. `reconcile_projects` is a
/// cheap project-list fetch. Per-project Yjs polling is separate (~2s).
const DISCOVERY_INTERVAL: Duration = Duration::from_secs(5);

/// Backoff schedule for a project whose `SyncEngine::start` keeps failing,
/// indexed by attempt count.
///
/// The first retry is deliberately immediate (the next discovery tick): the
/// common cause is a transient network or Convex blip, and those recover at
/// once. The tail exists because `SyncEngine::start` is several Convex round
/// trips plus disk IO, so a project that is genuinely broken (a corrupt doc,
/// a permission it will never get) must not re-run that every 8 seconds.
const ENGINE_RETRY_BACKOFF: [Duration; 5] = [
    Duration::from_secs(0),
    Duration::from_secs(30),
    Duration::from_secs(2 * 60),
    Duration::from_secs(5 * 60),
    Duration::from_secs(15 * 60),
];

/// Why a project has no engine, and when to try again.
///
/// Kept per project rather than as a single "reconcile failed" flag because the
/// failures are independent: one project with a bad document must not delay the
/// other 139.
#[derive(Clone, Debug)]
struct EngineFailure {
    /// Consecutive failed starts. Indexes `ENGINE_RETRY_BACKOFF`, saturating.
    attempts: u32,
    /// Earliest instant the next start may be attempted.
    retry_after: Instant,
}

impl EngineFailure {
    fn next(previous: Option<&EngineFailure>) -> Self {
        let attempts = previous.map_or(1, |p| p.attempts.saturating_add(1));
        let idx = (attempts as usize - 1).min(ENGINE_RETRY_BACKOFF.len() - 1);
        Self {
            attempts,
            retry_after: Instant::now() + ENGINE_RETRY_BACKOFF[idx],
        }
    }
}

/// How many project engines start at once during a reconcile.
///
/// `SyncEngine::start` is a few Convex round trips plus disk IO, so the ceiling
/// that matters is in-flight requests against one deployment rather than CPU.
/// Small enough not to look like a thundering herd from the server's side, and
/// large enough that 140 projects takes under a minute (issue #265).
const PROJECT_START_CONCURRENCY: usize = 8;

/// Cadence of the health loop (folder-follow, watcher supervision, heartbeat,
/// health hook). Must stay comfortably under
/// [`daemon_status::STALE_AFTER_MS`]: a heartbeat written slower than readers
/// judge staleness reports a healthy daemon as wedged. 8s against 30s leaves
/// room for three missed ticks.
pub const HEALTH_INTERVAL: Duration = Duration::from_secs(8);

/// The two numbers live in different modules (the writer here, the reader in
/// `daemon_status`), so nothing would fail if one drifted past the other. The
/// daemon would just start reporting itself wedged. Pinned at compile time
/// rather than left to a comment.
const _: () = assert!(
    HEALTH_INTERVAL.as_millis() * 2 < daemon_status::STALE_AFTER_MS as u128,
    "the heartbeat must be written at least twice per staleness window",
);

/// Floor between sync-folder switches adopted from `settings.json`. Purely a
/// safety net around [`same_folder`]; see `follow_settings_folder`.
const MIN_FOLDER_SWITCH_INTERVAL: Duration = Duration::from_secs(60);

/// What only the host process can do. All optional: `statecraft sync` in a
/// terminal needs none of them.
#[derive(Default, Clone)]
pub struct SyncHooks {
    /// Design-system state changed (a build phase, a publish, a new row).
    /// Called at most once per 250ms per workspace engine.
    pub on_state_change: Option<Arc<dyn Fn() + Send + Sync>>,
    /// The watcher's health verdict changed since the last health tick.
    pub on_health_change: Option<Arc<dyn Fn() + Send + Sync>>,
    /// The server ended the session (`{tokens: null}` on refresh). The daemon
    /// has already dropped its auth and stopped reconciling.
    pub on_auth_gone: Option<Arc<dyn Fn() + Send + Sync>>,
}

#[derive(Default)]
pub struct SyncDaemon {
    inner: Mutex<Inner>,
    /// Serialises `reconcile_projects` calls so the background discovery
    /// loop and a user-triggered refresh can't race and spawn duplicate
    /// engines for the same project id.
    reconcile_lock: Mutex<()>,
    /// This process's claim on folder sync (`sync_lock`). Taken by the first
    /// reconcile and held for the life of the process, so a second sync
    /// process cannot become another writer to the same folders.
    sync_lock: std::sync::Mutex<Option<crate::sync_lock::SyncLock>>,
    hooks: OnceLock<SyncHooks>,
}

#[derive(Default)]
struct Inner {
    auth: Option<StoredAuth>,
    folder: Option<PathBuf>,
    engines: Vec<Arc<SyncEngine>>,
    /// One recursive FSEvents stream over the whole sync root, routing events to
    /// the right project by path prefix (#189). Replaces the old one-watcher-
    /// per-project pool that starved macOS event delivery under load. `None`
    /// until the first project engine starts.
    root_watcher: Option<RootWatcher>,
    /// Live folder→engine map the `root_watcher` reads to route events. Mutated
    /// as projects are added/removed; the OS watch itself never changes.
    routes: EngineRoutes,
    ws_engines: Vec<Arc<WorkspaceSyncEngine>>,
    ws_watchers: Vec<WorkspaceFolderWatcher>,
    projects: Vec<ProjectStatus>,
    /// Authoritative workspace list, including empty workspaces that
    /// have no `ProjectStatus` rows. Needed so the Settings UI can
    /// render a row + sync badge for every workspace the daemon has
    /// materialised a folder for, not just the ones with projects.
    workspaces: Vec<WorkspaceStatus>,
    auth_expired: bool,
    /// Whether the first `reconcile_projects` has completed (success or
    /// failure) since the most recent sign-in. False between sign-in and
    /// the first reconcile finishing, which lets the frontend show a "Loading
    /// projects…" skeleton rather than a misleading "no workspaces" empty
    /// state. Reset to false on logout.
    projects_loaded: bool,
    /// Startup progress, for the heartbeat file and the account screen. It
    /// answers "is it stuck, or is it still coming up?", which nothing could
    /// answer before issue #265.
    startup: daemon_status::StartupPhase,
    /// Most recent reconcile_projects error message. `Some` when the
    /// last attempt failed, `None` after a successful reconcile or
    /// before the first attempt. Surfaced in the UI as a callout above
    /// the projects list.
    projects_error: Option<String>,
    /// Projects whose engine failed to start, keyed by project id, with the
    /// backoff that governs when to try again. An entry is removed the moment
    /// that project's engine starts.
    ///
    /// Without this, `added_projects` cannot tell "already syncing" from
    /// "recorded as current but has no engine", and the second case is never
    /// retried.
    engine_failures: HashMap<String, EngineFailure>,
    /// Epoch-millis timestamp of the most recent successful sync —
    /// either the background discovery loop's `reconcile_projects` or
    /// a user-triggered `sync_now`. `None` before the first reconcile.
    /// Drives the "Last synced X ago" tooltip on the Synced badge.
    last_sync_at_ms: Option<f64>,
    /// How many times the supervisor has (re)started the root watcher this
    /// session. Reported in status: a climbing count is the signature of a
    /// watcher that keeps dying, which is a different problem from one that
    /// died once.
    watcher_restarts: u64,
    /// Last watcher health reported to `on_health_change`, so the hook fires
    /// on a change rather than on every discovery tick.
    last_health: Option<WatcherStatus>,
    /// Bumped by every `set_folder` / `stop_all`. `reconcile_projects_inner`
    /// snapshots it alongside `folder` before its network round-trips and
    /// aborts the merge if it changed. Otherwise a reconcile in flight across
    /// a folder switch re-adds engines rooted at the folder it captured, which
    /// is stale by the time it merges. Same shape as the existing
    /// "logged out while we were fetching" abort, and fixes that race for the
    /// UI's "Change sync folder" button too.
    folder_epoch: u64,
    /// When the sync folder last changed. Backstops [`same_folder`]: if any
    /// path-comparison bug ever slipped through, the discovery loop would
    /// otherwise tear down and rebuild every engine on every discovery tick. A floor
    /// turns that from a wedged daemon into a slow one.
    last_folder_switch: Option<Instant>,
}

/// How long the root watcher may go without delivering any filesystem event
/// before it's judged stalled.
///
/// Derived from the canary cadence rather than hardcoded: the liveness loop
/// touches a dotfile every `CANARY_INTERVAL` and the callback bumps its clock
/// on every delivery, including the canary's own, so a healthy watcher's age
/// never exceeds roughly one interval. Three intervals leaves room for a slow
/// tick without crying stall.
const STALL_GRACE: Duration = Duration::from_secs(3 * CANARY_INTERVAL.as_secs());

/// Read the watcher's health off `Inner`.
///
/// A watcher with no folder configured yet is not running but not degraded:
/// there is nothing to watch, which is a normal state rather than a fault.
fn watcher_status(g: &Inner) -> WatcherStatus {
    let health = g.root_watcher.as_ref().map(|w| w.health());
    let configured = g.folder.is_some();
    let Some(h) = health else {
        return WatcherStatus {
            running: false,
            root: None,
            last_event_age_ms: None,
            degraded: configured,
            sync_root_missing: g.folder.as_deref().is_some_and(|f| !f.is_dir()),
            restarts: g.watcher_restarts,
            panics: 0,
        };
    };
    // `canary_failing` means we can't write to the sync root at all. Report
    // that as its own condition rather than folding it into "degraded": the
    // remedy is the user's (the folder moved or went read-only), and the
    // supervisor deliberately does not restart on it.
    let sync_root_missing = h.canary_failing;
    WatcherStatus {
        running: h.alive,
        root: Some(h.root.display().to_string()),
        last_event_age_ms: Some(h.last_event_age.as_millis() as u64),
        degraded: !h.alive
            || (!sync_root_missing && h.last_event_age > STALL_GRACE)
            || g.folder.as_deref().is_some_and(|f| f != h.root),
        sync_root_missing,
        restarts: g.watcher_restarts,
        panics: h.panics,
    }
}

/// Start the root watcher, or replace one that can no longer do its job.
///
/// The question is liveness, not existence. This used to be
/// `if root_watcher.is_none()`, and `None` is written in exactly one place,
/// `stop_all`, so a watcher that was alive but deaf, dead, or pointed at a
/// stale sync root was never replaced: the 8s discovery loop reconciled
/// forever and never looked at it, the menu bar still read "Synced", and
/// relaunching the app was the only cure.
///
/// Takes the already-held `Inner` guard so the reconcile merge can call it
/// without dropping and re-acquiring mid-merge. Returns whether it (re)started.
fn ensure_root_watcher_locked(g: &mut Inner, folder: &Path) -> bool {
    let health = g.root_watcher.as_ref().map(|w| w.health());
    let Some(reason) = watcher::needs_restart(health.as_ref(), folder, STALL_GRACE) else {
        return false;
    };
    // A first start is not a restart. The count answers "is this watcher
    // dying repeatedly?", so starting from 1 on every healthy launch would
    // make the number that separates "died once" from "keeps dying" read as
    // a fault on a daemon that has had none.
    let replacing = g.root_watcher.is_some();
    if replacing {
        tracing::warn!(
            "[supervisor] restarting root watcher over {}: {reason}",
            folder.display(),
        );
    }
    // Drop the old watcher before starting the new one. Two FSEvents streams
    // over one root would double-deliver every event, and that aggregate
    // stream pressure is what #189 was about.
    g.root_watcher = None;
    let routes = Arc::clone(&g.routes);
    match RootWatcher::start(folder.to_path_buf(), routes) {
        Ok(w) => {
            tracing::info!(
                "[supervisor] root folder watcher running over {} ({reason})",
                folder.display()
            );
            g.root_watcher = Some(w);
            if replacing {
                g.watcher_restarts = g.watcher_restarts.wrapping_add(1);
            }
            true
        }
        Err(err) => {
            tracing::warn!(
                "root watcher failed to start over {}: {err:#} — \
                 relying on periodic rescan",
                folder.display()
            );
            false
        }
    }
}

/// Whether `current` already points at `desired`, comparing canonicalised
/// forms so `/tmp` and `/private/tmp` (or a trailing slash, or a symlinked
/// home) don't read as a change. Falls back to the literal path when
/// canonicalisation fails, so a folder that doesn't exist yet still compares
/// equal to itself.
///
/// This matters because the CLI canonicalises before writing `settings.json`
/// and the tray's folder picker historically did not, so the two writers could
/// spell the same directory differently. A false "changed" here restarts every
/// engine on every discovery tick.
fn same_folder(current: Option<&Path>, desired: &Path) -> bool {
    let Some(current) = current else {
        return false;
    };
    let canon = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    canon(current) == canon(desired)
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct ProjectStatus {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub workspace_id: String,
    pub workspace_slug: String,
    pub workspace_name: String,
    /// `"react"` or `"vue"`, carried from the fetched row so the AGENTS.md
    /// regen below doesn't have to read a `project.json` that may not be on
    /// disk yet.
    pub framework: String,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct WorkspaceStatus {
    pub id: String,
    pub slug: String,
    pub name: String,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct StatusSnapshot {
    pub signed_in: bool,
    pub email_hint: Option<String>,
    pub deployment_url: Option<String>,
    pub folder: Option<String>,
    pub projects: Vec<ProjectStatus>,
    /// All workspaces the daemon is tracking (each has a folder on
    /// disk). Distinct from the workspaces derived from `projects`,
    /// because empty workspaces have no `ProjectStatus` entries.
    pub workspaces: Vec<WorkspaceStatus>,
    pub auth_expired: bool,
    /// True once the daemon has completed at least one
    /// `reconcile_projects` attempt for the current sign-in (success or
    /// failure). False between sign-in and first reconcile, which drives the
    /// "Loading projects…" skeleton in the tray.
    pub projects_loaded: bool,
    pub startup: daemon_status::StartupPhase,
    /// Most recent reconcile_projects error. `None` on success or
    /// before the first attempt; `Some(msg)` after a failure.
    pub projects_error: Option<String>,
    /// Epoch-millis timestamp of the last successful reconcile / sync.
    /// `None` until the first one completes. The webview formats this
    /// as "Last synced X ago" on the Synced badge's tooltip; the 3-second
    /// `getStatus()` poll keeps it fresh without a dedicated event.
    pub last_sync_at_ms: Option<f64>,
    /// Health of the single root file watcher. This was previously
    /// unrepresented anywhere, so the tray reported "Synced — /path" with
    /// equal confidence whether files were flowing or the watcher had been
    /// dead for hours.
    pub watcher: WatcherStatus,
}

/// The watcher's health, flattened for the webview and the heartbeat file.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct WatcherStatus {
    /// A watcher exists and its liveness loop is running.
    pub running: bool,
    /// The folder it is actually watching, not necessarily `folder`, which is
    /// the folder it should be watching. A mismatch between the two was the
    /// original bug.
    pub root: Option<String>,
    pub last_event_age_ms: Option<u64>,
    /// Not delivering events, or not running at all. Distinct from
    /// `sync_root_missing`: this one is worth restarting.
    pub degraded: bool,
    /// The sync folder itself is gone or unwritable, so no watcher can work and
    /// restarting one would storm. The user has to fix it; retrying will not.
    pub sync_root_missing: bool,
    pub restarts: u64,
    /// Panics contained in the watcher callback. Non-zero means a real file is
    /// repeatedly exploding, worth reporting even while sync keeps working.
    pub panics: u64,
}

impl WatcherStatus {
    /// The one-line health verdict the menu and the CLI both branch on.
    pub fn is_healthy(&self) -> bool {
        self.running && !self.degraded && !self.sync_root_missing
    }
}


impl SyncDaemon {
    pub fn new() -> Self {
        Self::default()
    }

    /// Install the host's hooks. Only the first call wins, and it must come
    /// before the first reconcile, or the engines it starts carry no emitter.
    pub fn set_hooks(&self, hooks: SyncHooks) {
        let _ = self.hooks.set(hooks);
    }

    fn hooks(&self) -> Option<&SyncHooks> {
        self.hooks.get()
    }

    pub async fn signed_in(&self) -> bool {
        self.inner.lock().await.auth.is_some()
    }

    /// Whether the discovery loop would run: signed in, a folder set, and
    /// the session not known to be gone.
    pub async fn is_ready(&self) -> bool {
        let g = self.inner.lock().await;
        g.auth.is_some() && g.folder.is_some() && !g.auth_expired
    }

    pub async fn auth_expired(&self) -> bool {
        self.inner.lock().await.auth_expired
    }

    pub async fn snapshot(&self) -> StatusSnapshot {
        let g = self.inner.lock().await;
        StatusSnapshot {
            signed_in: g.auth.is_some(),
            email_hint: g.auth.as_ref().and_then(|a| a.user_id.clone()),
            deployment_url: g.auth.as_ref().map(|a| a.deployment_url.clone()),
            folder: g.folder.as_ref().map(|p| p.display().to_string()),
            projects: g.projects.clone(),
            workspaces: g.workspaces.clone(),
            auth_expired: g.auth_expired,
            projects_loaded: g.projects_loaded,
            startup: g.startup,
            projects_error: g.projects_error.clone(),
            last_sync_at_ms: g.last_sync_at_ms,
            watcher: watcher_status(&g),
        }
    }

    pub async fn set_auth(&self, auth: Option<StoredAuth>) {
        let mut g = self.inner.lock().await;
        if auth.is_some() {
            g.auth_expired = false;
        }
        g.auth = auth;
    }

    /// Token refresh returned 401 (refresh token itself is expired/revoked).
    /// Clear the stored auth so the UI prompts for re-login.
    async fn mark_auth_expired(&self) {
        {
            let mut g = self.inner.lock().await;
            g.auth = None;
            g.auth_expired = true;
        }
        if let Some(cb) = self.hooks().and_then(|h| h.on_auth_gone.clone()) {
            cb();
        }
    }

    pub async fn set_folder(&self, folder: Option<PathBuf>) {
        let mut g = self.inner.lock().await;
        g.folder = folder;
        g.folder_epoch = g.folder_epoch.wrapping_add(1);
        g.last_folder_switch = Some(Instant::now());
    }

    pub async fn folder(&self) -> Option<PathBuf> {
        self.inner.lock().await.folder.clone()
    }

    /// Snapshot the running workspace engines + their workspace metadata, so
    /// a caller can walk every known design system without holding the inner
    /// lock for the whole join.
    pub async fn ws_engine_snapshot(
        &self,
    ) -> (Vec<Arc<WorkspaceSyncEngine>>, Vec<WorkspaceStatus>) {
        let g = self.inner.lock().await;
        (
            g.ws_engines.iter().map(Arc::clone).collect(),
            g.workspaces.clone(),
        )
    }

    /// What every workspace engine knows about its design systems, for
    /// `live-status.json`. Engines whose workspace is not in the status list
    /// (a reconcile in progress) are skipped.
    pub async fn live_status(&self) -> crate::live_status::LiveStatus {
        let (engines, workspaces) = self.ws_engine_snapshot().await;
        let mut out = Vec::with_capacity(engines.len());
        for engine in engines {
            let Some(ws) = workspaces.iter().find(|w| w.id == engine.workspace_id) else {
                continue;
            };
            out.push(crate::live_status::LiveWorkspace {
                workspace_id: ws.id.clone(),
                slug: ws.slug.clone(),
                name: ws.name.clone(),
                ds_folder: engine.ds_folder.clone(),
                rows: engine.ds_snapshot_public(),
            });
        }
        out.sort_by(|a, b| a.slug.cmp(&b.slug));
        crate::live_status::LiveStatus {
            pid: std::process::id(),
            workspaces: out,
        }
    }

    /// Keep `live-status.json` current. Wakes on `changed` (wire it to the
    /// `on_state_change` hook) and every few seconds regardless, since a
    /// workspace appearing or going away fires no engine event. Writes only
    /// when the content differs.
    pub async fn run_live_status_writer(self: Arc<Self>, changed: Arc<tokio::sync::Notify>) {
        let mut last: Option<String> = None;
        loop {
            tokio::select! {
                _ = changed.notified() => {}
                _ = tokio::time::sleep(Duration::from_secs(5)) => {}
            }
            let status = self.live_status().await;
            let Ok(body) = serde_json::to_string(&status.workspaces) else {
                continue;
            };
            if last.as_deref() == Some(body.as_str()) {
                continue;
            }
            match crate::live_status::write(&status) {
                Ok(()) => last = Some(body),
                Err(err) => tracing::debug!("writing live-status.json failed: {err:#}"),
            }
        }
    }

    /// SIGTERM every in-flight live-build subprocess group across all
    /// workspace engines, give them `grace` to wind down, then SIGKILL
    /// survivors. Called from `RunEvent::ExitRequested` so vite's
    /// sass-embedded / dart-sass grandchildren die with the tray instead
    /// of orphaning to launchd. See `core/src/process_registry.rs`.
    pub async fn shutdown_in_flight_builds(&self, grace: Duration) {
        let registries: Vec<Arc<crate::process_registry::BuildProcessRegistry>> = {
            let g = self.inner.lock().await;
            g.ws_engines
                .iter()
                .map(|e| Arc::clone(e.process_registry()))
                .collect()
        };
        // Each registry runs its own SIGTERM → sleep(grace) → SIGKILL
        // cycle; running them concurrently keeps total wall time at `grace`
        // rather than `grace * N`.
        let mut handles = Vec::with_capacity(registries.len());
        for reg in registries {
            handles.push(tokio::spawn(async move { reg.shutdown_all(grace).await }));
        }
        for h in handles {
            let _ = h.await;
        }
    }

    pub async fn stop_all(&self) {
        let (auth, session_id) = {
            let g = self.inner.lock().await;
            (g.auth.clone(), session::load_or_create().ok())
        };
        let mut g = self.inner.lock().await;
        for engine in g.engines.drain(..) {
            engine.stop().await;
        }
        // Drop the single root watcher (stops its FSEvents stream) and clear the
        // routing map so the next sign-in starts clean.
        g.root_watcher = None;
        g.folder_epoch = g.folder_epoch.wrapping_add(1);
        lock_recover(&g.routes).clear();
        for engine in g.ws_engines.drain(..) {
            engine.stop().await;
        }
        g.ws_watchers.clear();
        g.projects.clear();
        g.workspaces.clear();
        // Clear the retry backoffs too: a project that failed under the old
        // session or sync folder must get a fresh, immediate attempt rather
        // than sitting out a stale 15-minute wait against a different account.
        g.engine_failures.clear();
        // Reset the loading flags so the next sign-in starts in
        // "Loading projects…" state rather than flashing an empty list.
        g.projects_loaded = false;
        g.startup = daemon_status::StartupPhase::default();
        g.projects_error = None;
        drop(g);

        // Best-effort: delete the attendance rows for this install so the
        // browser's "Synced" indicator stops counting us immediately instead
        // of waiting 60s for the rows to age out.
        if let (Some(auth), Some(sid)) = (auth, session_id) {
            let client = ConvexHttpClient::new(auth.deployment_url)
                .with_token(&auth.token)
                .with_refresh_token(auth.refresh_token)
                .with_persist_callback(auth::persist_refresh_callback())
                .with_load_callback(auth::load_callback());
            if let Err(err) = client.attendance_leave(&sid).await {
                tracing::debug!("attendance_leave on stop_all failed: {err:#}");
            }
        }
    }

    /// Reconcile the in-memory sync root against `settings.json`, adopting a
    /// change made by another process. Returns whether the folder switched.
    ///
    /// `settings.json` is per-machine state shared by the tray and the CLI
    /// (`statecraft config set sync-folder`, `statecraft sync <folder>`), but
    /// the tray used to read it once, in `bootstrap`. A CLI folder change
    /// therefore left the tray watching, and syncing to and from, the old root
    /// indefinitely while the menu still read "Synced". Observed in the wild as
    /// 94 minutes of CLI edits into a folder nothing was watching, resolved
    /// only by quitting and relaunching the app.
    ///
    /// Called from the discovery loop with no locks held, so it can take `inner`
    /// freely. A read failure does not tear anything down: a transiently
    /// unreadable settings file must not stop sync.
    pub async fn follow_settings_folder(&self, force: bool) -> bool {
        let Some(desired) = crate::settings::load_sync_folder() else {
            return false;
        };
        let (current, since_switch) = {
            let g = self.inner.lock().await;
            (g.folder.clone(), g.last_folder_switch)
        };
        if same_folder(current.as_deref(), &desired) {
            return false;
        }
        // Anti-thrash floor. `same_folder` should make this unreachable; it
        // exists so a bug there degrades to one switch per minute rather than a
        // permanent teardown/rebuild loop.
        //
        // `force` skips it, because the floor protects the automatic loop and
        // was never meant to throttle a person. Without the exemption, clicking
        // "Restart file watching" within a minute of a folder change does
        // nothing, and that is when the user is most likely to click it.
        if !force && since_switch.is_some_and(|t| t.elapsed() < MIN_FOLDER_SWITCH_INTERVAL) {
            tracing::debug!(
                "[settings] deferring folder switch to {} — within the {}s anti-thrash floor",
                desired.display(),
                MIN_FOLDER_SWITCH_INTERVAL.as_secs(),
            );
            return false;
        }
        tracing::info!(
            "[settings] sync folder changed {} -> {} — restarting engines",
            current
                .as_deref()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| "(none)".into()),
            desired.display(),
        );
        self.stop_all().await;
        self.set_folder(Some(desired)).await;
        true
    }

    /// Publish a heartbeat for out-of-process readers (`statecraft sync
    /// status`, and the desktop app when sync runs in another process).
    /// Best-effort: a failure here must never disturb sync.
    pub async fn write_heartbeat(&self) {
        let snap = self.snapshot().await;
        let status = daemon_status::DaemonStatus {
            pid: std::process::id(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            variant: crate::build_info::BUILD_VARIANT.to_string(),
            sync_root: snap.folder.clone(),
            signed_in: snap.signed_in,
            auth_expired: snap.auth_expired,
            watcher_running: snap.watcher.running,
            watcher_degraded: snap.watcher.degraded,
            sync_root_missing: snap.watcher.sync_root_missing,
            watcher_root: snap.watcher.root.clone(),
            last_event_age_ms: snap.watcher.last_event_age_ms,
            watcher_restarts: snap.watcher.restarts,
            watcher_panics: snap.watcher.panics,
            projects: snap.projects.len(),
            workspaces: snap.workspaces.len(),
            last_sync_at_ms: snap.last_sync_at_ms,
            updated_at_ms: daemon_status::now_ms(),
            startup: Some(snap.startup),
            status: Some(snap.clone()),
        };
        if let Err(err) = daemon_status::write(&status) {
            tracing::debug!("writing daemon status heartbeat failed: {err:#}");
        }
    }

    /// Tell the host when watcher health changes.
    ///
    /// The desktop app's menu isn't rebuilt on a timer, so without this a
    /// watcher that died between clicks would keep reading "Synced" until the
    /// user happened to trigger a rebuild. Gated on change so the common case
    /// (healthy, every discovery tick) costs one struct comparison. The hook must not
    /// block: it runs on the health loop.
    async fn report_health_change(&self) {
        let current = {
            let g = self.inner.lock().await;
            watcher_status(&g)
        };
        {
            let mut g = self.inner.lock().await;
            if g.last_health.as_ref() == Some(&current) {
                return;
            }
            g.last_health = Some(current);
        }
        if let Some(cb) = self.hooks().and_then(|h| h.on_health_change.clone()) {
            cb();
        }
    }

    /// Supervise the root watcher: (re)start it if it's missing, dead, stalled,
    /// or watching the wrong folder. Rescans every project when it does, since
    /// a watcher that wasn't delivering means edits were missed.
    ///
    /// Called from the discovery loop as well as the reconcile merge. The loop
    /// is the important one: the steady state is a reconcile that adds and
    /// removes nothing, which is exactly when the watcher was never re-examined.
    pub async fn ensure_root_watcher(&self, folder: &Path) {
        let engines = {
            let mut g = self.inner.lock().await;
            if !ensure_root_watcher_locked(&mut g, folder) {
                return;
            }
            g.engines.clone()
        };
        // Off the health loop entirely, and off the async workers:
        // `rescan_disk` is blocking disk I/O, one per project, 119 of them on
        // this machine. Awaiting that inline would stall the loop that writes
        // the heartbeat, which is how a healthy daemon started reporting
        // itself wedged. Restarts are rare; a restart storm is the case that
        // must not take the health signal down with it.
        tokio::task::spawn_blocking(move || {
            for engine in engines {
                engine.rescan_disk();
            }
        });
    }

    /// Spawn one sync engine + watcher per accessible project under `folder`.
    /// Replaces any running engines; safe to call after login or folder change.
    pub async fn start_engines(&self, folder: PathBuf) -> Result<()> {
        self.stop_all().await;
        self.inner.lock().await.folder = Some(folder);
        self.reconcile_projects().await
    }

    /// Diff the currently-running engine pool against Convex's accessible-
    /// project list and apply changes incrementally. Idempotent and safe to
    /// call repeatedly: the background discovery loop invokes this every
    /// `DISCOVERY_INTERVAL`, and `sync_now` calls it on demand as part of
    /// the user-triggered full-sync path.
    ///
    /// Adds: new engines + folders + workspace engines for newly-granted
    /// projects/workspaces. Removes: stops engines for projects/workspaces
    /// the user no longer has access to (folders are left on disk; never
    /// auto-delete user data). Unchanged: untouched, preserving Yjs state,
    /// in-flight flushes, and the user's presence badge.
    ///
    /// Writability and sync-root docs are (re)written idempotently via
    /// `write_if_changed`, so cycles where nothing changed are cheap.
    pub async fn reconcile_projects(&self) -> Result<()> {
        let result = self.reconcile_projects_inner().await;
        // Always flip `projects_loaded` to true after the first attempt
        // (success or failure). The UI uses this to switch from a
        // "Loading projects…" skeleton to the real list / empty state /
        // error callout. `projects_error` mirrors the latest result.
        let mut g = self.inner.lock().await;
        g.projects_loaded = true;
        // Terminal either way. A reconcile that failed is finished starting up;
        // `projects_error` reports what went wrong, and leaving `startup`
        // mid-flight would make a failure read as a hang.
        g.startup = daemon_status::StartupPhase::Ready;
        g.projects_error = result
            .as_ref()
            .err()
            .map(|e| format!("{e:#}"));
        if result.is_ok() {
            g.last_sync_at_ms = Some(now_epoch_ms());
        }
        drop(g);
        // Readers in another process see the outcome now rather than on the
        // next health tick.
        self.write_heartbeat().await;
        result
    }

    /// User-triggered "Sync now". Does what the 30s discovery loop +
    /// per-workspace poll loop do, but immediately and concurrently:
    /// reconcile the project/workspace set, then force a `pull_and_apply`
    /// on every running workspace engine so DS list changes made via the
    /// CLI or web editor land without waiting on each engine's
    /// individual back-off.
    ///
    /// Returns Ok if the project reconcile succeeded. Individual ws-engine
    /// pull failures are logged but don't fail the call, since one stuck
    /// workspace shouldn't block the others' results from reaching the UI.
    pub async fn sync_now(&self) -> Result<()> {
        // Make this a repair rather than only a refresh. When the menu is
        // showing "Restart file watching" these two lines are the fix: adopt a
        // folder change made from the CLI, and rebuild a watcher that has died
        // or gone deaf. Both are no-ops when everything is healthy.
        self.follow_settings_folder(true).await;
        if let Some(folder) = self.folder().await {
            self.ensure_root_watcher(&folder).await;
        }

        self.reconcile_projects().await?;

        // Snapshot the engine list under the lock, then release it before
        // awaiting any per-engine pulls. pull_and_apply makes Convex
        // round-trips and we don't want to hold the AppState lock across
        // that.
        let engines: Vec<Arc<WorkspaceSyncEngine>> = {
            let g = self.inner.lock().await;
            g.ws_engines.clone()
        };

        // Sequential await keeps the dependency surface small (no
        // `futures` crate just for join_all). Workspace counts per user
        // are small and pull_and_apply is dominated by a single Convex
        // round-trip, so the wall-clock cost is negligible.
        for eng in engines {
            if let Err(err) = eng.pull_now().await {
                tracing::warn!(
                    "sync_now: ws engine {} pull failed: {err:#}",
                    eng.workspace_id
                );
            }
        }

        // Force-push any project whose recent flushes failed (local doc ahead
        // of the cloud, e.g. a burst append that was dropped). Gated on
        // `flush_failures > 0` so a healthy project's "Sync now" doesn't append
        // a redundant full-state blob to the update log every click. Failures
        // are logged rather than fatal: one stuck project shouldn't block the
        // rest.
        let proj_engines: Vec<Arc<SyncEngine>> = {
            let g = self.inner.lock().await;
            g.engines.clone()
        };
        let proj_engines_for_rescan = proj_engines.clone();
        for eng in proj_engines {
            if eng.flush_failures() > 0 {
                // Pull before pushing. The loop above pulls only the *workspace*
                // engines, so until now "Sync now" uploaded a project's whole
                // local doc without ever refreshing it — and the project poll
                // backs off to `POLL_MAX_MS`, or `PARK_POLL_MS` once parked, so
                // that doc could be stale. `push_full_state` refuses an
                // unhydrated doc anyway; pulling first is what lets a project
                // that simply hadn't caught up succeed instead of being refused.
                if let Err(err) = eng.pull_now().await {
                    tracing::warn!(
                        "sync_now: project engine {} pull failed: {err:#}",
                        eng.project_id
                    );
                }
                if let Err(err) = eng.push_full_state().await {
                    tracing::warn!(
                        "sync_now: project engine {} full-state push failed: {err:#}",
                        eng.project_id
                    );
                }
            }
        }

        // Re-ingest from disk unconditionally. If the watcher had stopped, the
        // 20s rescan backstop would get there eventually, but the user clicked
        // a button, so they should see their edits land now.
        for eng in proj_engines_for_rescan {
            eng.rescan_disk();
        }

        self.inner.lock().await.last_sync_at_ms = Some(now_epoch_ms());
        Ok(())
    }

    /// Take the machine-wide sync lock if this process does not hold it yet.
    /// Fails with [`crate::sync_lock::Held`] when another process is syncing.
    /// A host may call it before the first reconcile to fail fast; the
    /// reconcile takes it regardless.
    pub fn claim_sync_lock(&self, folder: &Path) -> Result<()> {
        let mut slot = lock_recover(&self.sync_lock);
        match slot.as_mut() {
            Some(lock) => lock.record(Some(folder)),
            None => *slot = Some(crate::sync_lock::try_acquire(Some(folder))?),
        }
        Ok(())
    }

    async fn reconcile_projects_inner(&self) -> Result<()> {
        let _guard = self.reconcile_lock.lock().await;

        // Snapshot what we need under the inner lock, then release it for
        // the network round-trips. `current_ws_engine_ids` is the set of
        // workspaces we already have a running ws engine for. That is not
        // the same as the set of workspaces that have projects, because empty
        // workspaces still get a folder + ws engine.
        let (
            folder,
            folder_epoch,
            auth,
            current_statuses,
            current_workspaces,
            current_ws_engine_ids,
            engine_project_ids,
            engine_failures,
        ) = {
            let g = self.inner.lock().await;
            let folder = g.folder.clone().context("no folder set")?;
            // Before any engine starts: never be the second writer.
            self.claim_sync_lock(&folder)?;
            let folder_epoch = g.folder_epoch;
            let auth = g.auth.clone().context("not signed in")?;
            let ws_ids: HashSet<String> =
                g.ws_engines.iter().map(|e| e.workspace_id.clone()).collect();
            // The projects that actually have a running engine. Deliberately
            // not `g.projects`, which is built from the fetched list whether or
            // not the engine started; see `added_projects` below.
            let engine_ids: HashSet<String> =
                g.engines.iter().map(|e| e.project_id.clone()).collect();
            // `g.workspaces` carries a slug for every materialised workspace,
            // including empty ones that have no `ProjectStatus` row, so we can
            // resolve `workspace_id → slug` when archiving a removed workspace's
            // folder below.
            (
                folder,
                folder_epoch,
                auth,
                g.projects.clone(),
                g.workspaces.clone(),
                ws_ids,
                engine_ids,
                g.engine_failures.clone(),
            )
        };
        std::fs::create_dir_all(&folder)
            .with_context(|| format!("creating {}", folder.display()))?;

        let client = ConvexHttpClient::new(auth.deployment_url.clone())
            .with_token(&auth.token)
            .with_refresh_token(auth.refresh_token.clone())
            .with_persist_callback(auth::persist_refresh_callback())
            // Without the load callback this client has no sibling check at
            // all: it would POST its cached refresh token even after another
            // process rotated it, and this is the loop that calls
            // `mark_expired()` on a 401, so the one client missing it was the
            // one best placed to log everyone out. See issue #248.
            .with_load_callback(auth::load_callback());
        // Fetch workspaces as well as projects. The workspace list is the
        // source of truth for which folders to materialise: deriving workspaces
        // from the project list alone would miss empty workspaces, leaving
        // the user unable to sync a workspace they just created until they
        // also put a project in it.
        let fetched_ws = match client.list_my_workspaces().await {
            Ok(w) => w,
            Err(err) => {
                if is_auth_expired(&err) {
                    tracing::warn!("session expired while listing workspaces: {err:#}");
                    let _ = auth::mark_expired();
                    self.mark_auth_expired().await;
                }
                return Err(err).context("listing workspaces");
            }
        };
        let fetched = match client.list_accessible_projects().await {
            Ok(p) => p,
            Err(err) => {
                if is_auth_expired(&err) {
                    tracing::warn!("session expired while listing projects: {err:#}");
                    let _ = auth::mark_expired();
                    self.mark_auth_expired().await;
                }
                return Err(err).context("listing accessible projects");
            }
        };

        let session_id = session::load_or_create()
            .context("loading daemon session id")?;

        // Idempotent setup: layout migration + sync-root docs. `write_if_changed`
        // and the migration's existence checks make these no-ops when there's
        // nothing to do, so running every reconcile is cheap.
        let known_project_slugs: HashSet<String> =
            fetched.iter().map(|p| p.slug.clone()).collect();
        let workspace_slug_by_project: HashMap<String, String> = fetched
            .iter()
            .map(|p| (p.slug.clone(), p.workspace_slug.clone()))
            .collect();
        if let Err(err) = migrate_flat_layout(
            &folder,
            &known_project_slugs,
            &workspace_slug_by_project,
        ) {
            tracing::warn!("layout migration failed (continuing): {err:#}");
        }
        // AGENTS.md is fetched from the Convex deployment so prompt edits
        // land on the next reconcile without a tray rebuild; falls back to
        // embedded on any fetch failure.
        let sync_root_md = fetch_sync_root_agents_md(&client).await;
        if let Err(err) = write_if_changed(&folder.join("AGENTS.md"), &sync_root_md) {
            tracing::warn!("writing sync-root AGENTS.md failed: {err:#}");
        }
        if let Err(err) = write_if_changed(&folder.join("CLAUDE.md"), &claude_md_pointer()) {
            tracing::warn!("writing sync-root CLAUDE.md failed: {err:#}");
        }

        // The workspace list from `list_my_workspaces` is authoritative. We
        // want a folder per workspace the user belongs to, regardless of
        // whether it currently contains projects. A workspace showing up
        // in the project list but not in `fetched_ws` is a race
        // (membership revoked between calls); drop it so we don't spawn
        // engines for a workspace we no longer have.
        let fetched_workspaces: Vec<(String, String, String)> = fetched_ws
            .iter()
            .map(|w| (w.id.clone(), w.slug.clone(), w.name.clone()))
            .collect();

        // Compute the id sets. Workspaces track existing ws engines (so
        // empty workspaces don't get re-added every cycle); projects
        // track currently-materialised project engines.
        let current_project_ids: HashSet<String> =
            current_statuses.iter().map(|s| s.id.clone()).collect();
        let fetched_project_ids: HashSet<String> =
            fetched.iter().map(|p| p.id.clone()).collect();
        let fetched_ws_ids: HashSet<String> = fetched_workspaces
            .iter()
            .map(|(id, _, _)| id.clone())
            .collect();

        // Keyed on which projects have a live engine, not on
        // `current_statuses`.
        //
        // `current_statuses` comes from `g.projects`, which the commit block
        // builds from the whole fetched list regardless of whether each engine
        // started. Filtering on it meant a project whose `SyncEngine::start`
        // failed was immediately recorded as "current" with nothing behind it,
        // so this filter excluded it on every subsequent pass and it was never
        // retried until the tray was relaunched. A transient failure (a network
        // blip mid-`pull_and_apply`, a Convex hiccup) silently dropped that one
        // project from sync for the rest of the session, while the status line
        // kept counting it as synced.
        //
        // Retrying is safe against folder claims: `claims` is rebuilt every
        // reconcile and seeded only from live engines, so a project with no
        // engine holds no claim and cannot collide with its own earlier attempt.
        let now = Instant::now();
        let added_projects: Vec<&ProjectSummary> = fetched
            .iter()
            .filter(|p| !engine_project_ids.contains(&p.id))
            .filter(|p| {
                // Back off a project that keeps failing rather than re-running
                // several Convex round trips for it every 8 seconds.
                engine_failures
                    .get(&p.id)
                    .is_none_or(|f| now >= f.retry_after)
            })
            .collect();
        let removed_project_ids: HashSet<String> = current_project_ids
            .difference(&fetched_project_ids)
            .cloned()
            .collect();
        let added_workspaces: Vec<(String, String, String)> = fetched_workspaces
            .iter()
            .filter(|(id, _, _)| !current_ws_engine_ids.contains(id))
            .cloned()
            .collect();
        let removed_ws_ids: HashSet<String> = current_ws_engine_ids
            .difference(&fetched_ws_ids)
            .cloned()
            .collect();

        // Slug lookups for the archive step below. Projects carry both their
        // own slug and their workspace's; workspaces (incl. empty ones) come
        // from the snapshot of `g.workspaces`.
        let project_slugs_by_id: HashMap<String, (String, String, String)> = current_statuses
            .iter()
            .map(|s| {
                (
                    s.id.clone(),
                    (s.workspace_id.clone(), s.workspace_slug.clone(), s.slug.clone()),
                )
            })
            .collect();
        let ws_slug_by_id: HashMap<String, String> = current_workspaces
            .iter()
            .map(|w| (w.id.clone(), w.slug.clone()))
            .collect();

        // Defensive: if a (non-error) fetch comes back completely empty while
        // we previously had at least one project or workspace, treat it as an
        // anomaly and suppress archiving for this tick. Engines still stop as
        // before; folders stay put until a confirmed non-empty reconcile.
        // Archiving is non-destructive, so this is belt-and-suspenders on top
        // of the error early-returns above.
        let archive_suppressed = fetched.is_empty()
            && fetched_workspaces.is_empty()
            && (!current_statuses.is_empty() || !current_ws_engine_ids.is_empty());
        if archive_suppressed && (!removed_project_ids.is_empty() || !removed_ws_ids.is_empty()) {
            tracing::warn!(
                "reconcile: fetch returned zero projects and zero workspaces while \
                 {} projects / {} ws engines were live — suppressing archive this tick",
                current_statuses.len(),
                current_ws_engine_ids.len(),
            );
        }

        tracing::info!(
            "reconcile: fetched {} projects in {} workspaces; current {} projects in {} workspaces; \
             add {} projects, add {} workspaces, remove {} projects, remove {} workspaces",
            fetched.len(),
            fetched_workspaces.len(),
            current_statuses.len(),
            current_ws_engine_ids.len(),
            added_projects.len(),
            added_workspaces.len(),
            removed_project_ids.len(),
            removed_ws_ids.len(),
        );
        if tracing::enabled!(tracing::Level::DEBUG) {
            for p in &fetched {
                tracing::debug!(
                    "reconcile fetched: project {} ({}) in workspace {} ({})",
                    p.slug, p.id, p.workspace_slug, p.workspace_id
                );
            }
        }

        // --- Removal phase ---------------------------------------------------
        // Pull engines/watchers for removed ids out of Inner under the lock,
        // then release the lock before awaiting .stop() so we don't block
        // other state readers (e.g. snapshot) during teardown.
        let (engines_to_stop, ws_engines_to_stop) = {
            let mut g = self.inner.lock().await;
            let mut engines_to_stop = Vec::new();
            let mut i = 0;
            while i < g.engines.len() {
                if removed_project_ids.contains(&g.engines[i].project_id) {
                    let engine = g.engines.remove(i);
                    // Unroute the project from the shared map so the root
                    // watcher stops dispatching its events. The OS watch (over
                    // the whole sync root) is untouched; only the route goes.
                    lock_recover(&g.routes).remove(&engine.project_folder);
                    tracing::info!(
                        "reconcile: unrouting project {} (removed from project list)",
                        engine.project_id,
                    );
                    engines_to_stop.push(engine);
                } else {
                    i += 1;
                }
            }
            let mut ws_engines_to_stop = Vec::new();
            let mut j = 0;
            while j < g.ws_engines.len() {
                if removed_ws_ids.contains(&g.ws_engines[j].workspace_id) {
                    let engine = g.ws_engines.remove(j);
                    if j < g.ws_watchers.len() {
                        g.ws_watchers.remove(j);
                    }
                    ws_engines_to_stop.push(engine);
                } else {
                    j += 1;
                }
            }
            (engines_to_stop, ws_engines_to_stop)
        };
        for engine in engines_to_stop {
            tracing::info!("reconcile: stopping engine for project {}", engine.project_id);
            engine.stop().await;
        }
        for engine in ws_engines_to_stop {
            tracing::info!("reconcile: stopping ws engine for {}", engine.workspace_id);
            engine.stop().await;
        }

        // --- Archive phase --------------------------------------------------
        // Now that engines are stopped (no flush can race the move), relocate
        // the on-disk folders of anything the user deleted or lost access to
        // into `_archived/`. Best-effort: a failure here is logged but never
        // aborts the reconcile. Skipped entirely on the empty-fetch anomaly.
        if !archive_suppressed {
            // Whole removed workspaces are archived as a unit, since their
            // folder carries `_design-systems` and any child projects, so we
            // skip per-project archiving for projects whose workspace is also
            // going.
            for ws_id in &removed_ws_ids {
                if let Some(ws_slug) = ws_slug_by_id.get(ws_id) {
                    match serializer::archive_folder(&folder, Path::new(ws_slug)) {
                        Ok(Some(dest)) => tracing::info!(
                            "reconcile: archived workspace {ws_slug} → {}",
                            dest.display()
                        ),
                        Ok(None) => {}
                        Err(err) => tracing::warn!(
                            "reconcile: archiving workspace {ws_slug} failed: {err:#}"
                        ),
                    }
                }
            }
            for proj_id in &removed_project_ids {
                // The engine has stopped, so nothing saves this project's
                // document again. Delete it with the project.
                if let Ok(dir) = saved_doc::default_dir() {
                    if let Err(err) = saved_doc::remove(&dir, proj_id) {
                        tracing::warn!(
                            "reconcile: deleting the saved document for project {proj_id} failed: {err:#}"
                        );
                    }
                }
                let Some((ws_id, ws_slug, proj_slug)) = project_slugs_by_id.get(proj_id) else {
                    continue;
                };
                // The parent workspace folder was already archived as a unit.
                if removed_ws_ids.contains(ws_id) {
                    continue;
                }
                let rel = Path::new(ws_slug).join(proj_slug);
                match serializer::archive_folder(&folder, &rel) {
                    Ok(Some(dest)) => tracing::info!(
                        "reconcile: archived project {ws_slug}/{proj_slug} → {}",
                        dest.display()
                    ),
                    Ok(None) => {}
                    Err(err) => tracing::warn!(
                        "reconcile: archiving project {ws_slug}/{proj_slug} failed: {err:#}"
                    ),
                }
            }
        }

        // --- Reslug phase ---------------------------------------------------
        // A project whose id is unchanged but whose slug changed (its name went
        // from the onboarding default to a real one; see `projects.ts`
        // `update`, slug-follows-name-until-real) must have its on-disk folder
        // moved to match, or it would keep syncing to the stale
        // `untitled-project*` folder. Stop the engine first (flush, no move
        // race), move `<ws>/<old_slug>` → `<ws>/<new_slug>`, then restart at the
        // new path. Scoped to project-slug changes within the same workspace; a
        // workspace rename (ws_slug change) is a separate, broader move.
        let reslugged: Vec<(&ProjectSummary, String)> = fetched
            .iter()
            .filter_map(|p| {
                let (_ws_id, old_ws_slug, old_slug) = project_slugs_by_id.get(&p.id)?;
                if *old_ws_slug == p.workspace_slug && *old_slug != p.slug {
                    Some((p, old_slug.clone()))
                } else {
                    None
                }
            })
            .collect();
        let mut reslug_engines: Vec<Arc<SyncEngine>> = Vec::new();
        if !reslugged.is_empty() {
            // Pull the stale engines out + unroute under the lock, then move
            // folders and restart outside it (mirrors removal/archive ordering:
            // never await while holding the lock).
            let to_move: Vec<(Arc<SyncEngine>, &ProjectSummary, String)> = {
                let mut g = self.inner.lock().await;
                let mut out = Vec::new();
                for (p, old_slug) in &reslugged {
                    if let Some(pos) = g.engines.iter().position(|e| e.project_id == p.id) {
                        let engine = g.engines.remove(pos);
                        lock_recover(&g.routes).remove(&engine.project_folder);
                        out.push((engine, *p, old_slug.clone()));
                    }
                }
                out
            };
            for (engine, p, old_slug) in to_move {
                let old_folder = engine.project_folder.clone();
                engine.stop().await;
                let new_folder = folder.join(&p.workspace_slug).join(&p.slug);
                // Move the folder; on failure fall back to the old folder so
                // the project keeps syncing (its folder name just stays stale)
                // rather than being torn down, since we already stopped and
                // unrouted it.
                let (target, moved) = match serializer::move_project_folder(&old_folder, &new_folder)
                {
                    Ok(()) => {
                        tracing::info!(
                            "reconcile: moved reslugged project {} folder {} → {}",
                            p.id,
                            old_slug,
                            p.slug,
                        );
                        (new_folder, true)
                    }
                    Err(err) => {
                        tracing::error!(
                            "reconcile: moving reslugged project {} folder {} → {} failed: \
                             {err:#} — keeping it on the old folder for now",
                            p.id,
                            old_slug,
                            p.slug,
                        );
                        (old_folder, false)
                    }
                };
                match SyncEngine::start(
                    p.id.clone(),
                    target,
                    client.clone(),
                    session_id.clone(),
                    saved_doc::default_dir().ok(),
                )
                    .await
                {
                    Ok(eng) => {
                        if moved {
                            tracing::info!(
                                "reconcile: restarted engine for reslugged project {}",
                                p.slug
                            );
                        }
                        reslug_engines.push(eng);
                    }
                    Err(err) => tracing::warn!(
                        "reconcile: engine restart failed for reslugged {}: {err:#}",
                        p.slug
                    ),
                }
            }
        }

        // --- History resets ---------------------------------------------------
        // An engine whose project history was reset on the server (for example
        // by a framework rebase) holds content from before the reset and has
        // stopped syncing it (`SyncEngine::needs_restart`). Restart each on its
        // own folder: a fresh engine rebuilds its doc from the current history
        // and rewrites the folder from it. Same lock discipline as the reslug
        // restart above: pull out under the lock, stop and start outside it.
        let reset_engines: Vec<Arc<SyncEngine>> = {
            let mut g = self.inner.lock().await;
            let mut out = Vec::new();
            let mut i = 0;
            while i < g.engines.len() {
                if g.engines[i].needs_restart() {
                    let engine = g.engines.remove(i);
                    lock_recover(&g.routes).remove(&engine.project_folder);
                    out.push(engine);
                } else {
                    i += 1;
                }
            }
            out
        };
        for engine in reset_engines {
            let pid = engine.project_id.clone();
            let project_folder = engine.project_folder.clone();
            engine.stop().await;
            match SyncEngine::start(
                pid.clone(),
                project_folder,
                client.clone(),
                session_id.clone(),
                saved_doc::default_dir().ok(),
            )
                .await
            {
                Ok(eng) => {
                    tracing::info!(
                        "reconcile: restarted engine for project {pid} after its history was reset"
                    );
                    reslug_engines.push(eng);
                }
                // Dropped from the pool: the next reconcile sees the project as
                // new and starts it again.
                Err(err) => tracing::warn!(
                    "reconcile: restarting engine for project {pid} after a history reset \
                     failed: {err:#}"
                ),
            }
        }

        // --- Additions phase A: workspaces ----------------------------------
        // Design-system sync, and with it `WorkspaceFolderWatcher`, the only
        // thing that hears a build request. There is no IPC: both `statecraft
        // live build` and the tray's Rebuild button reach us as an mtime bump
        // on a repo's `statecraft.yaml`. Until this loop has run, nothing is
        // listening for a build, and the CLI gives up after 60s with "the
        // daemon never started a build". On a 140-project account that happened
        // every time, because this used to run after every project engine had
        // started, one at a time (issue #265).
        //
        // What has to stay ahead of it, and does: `migrate_flat_layout` (it
        // moves `_workspace/<ws>/design-systems` into `<ws>/_design-systems`,
        // which is this engine's `ds_folder`), and the removal/archive phase
        // (`archive_folder` moves the whole `<ws>/` directory, and an engine
        // started on a folder about to be archived would recreate it).
        //
        // Keep track of which workspace ids we just started so the AGENTS.md
        // regen step below can find them in `added_ws_engines` as well as the
        // existing Inner pool.
        let mut added_ws_engines: Vec<Arc<WorkspaceSyncEngine>> = Vec::new();
        let mut added_ws_watchers: Vec<WorkspaceFolderWatcher> = Vec::new();
        for (ws_id, ws_slug, _ws_name) in &added_workspaces {
            let workspace_folder = folder.join(ws_slug);
            let ds_folder = workspace_folder.join("_design-systems");
            match WorkspaceSyncEngine::start(
                ws_id.clone(),
                ds_folder.clone(),
                client.clone(),
                session_id.clone(),
            )
            .await
            {
                Ok(eng) => match WorkspaceFolderWatcher::start(Arc::clone(&eng), folder.clone()) {
                    Ok(w) => {
                        tracing::info!("reconcile: started ws engine for {}", ws_slug);
                        if let Some(cb) =
                            self.hooks().and_then(|h| h.on_state_change.clone())
                        {
                            eng.set_state_change_emitter(coalesced_emitter(cb));
                        }
                        added_ws_engines.push(eng);
                        added_ws_watchers.push(w);
                    }
                    Err(err) => tracing::warn!(
                        "ws watcher failed for {}: {err:#}",
                        ds_folder.display()
                    ),
                },
                Err(err) => tracing::warn!("ws engine failed for {ws_slug}: {err:#}"),
            }
        }


        // Commit the workspace half now rather than at the end. This loop was
        // moved up so the watcher is live before the project engines start;
        // leaving the pool merge until after them would put it back behind the
        // wait it was moved out of.
        //
        // `ws_engines` and `ws_watchers` are index-parallel (the removal phase
        // above indexes one by the other's position), which holds only because
        // they are appended as a pair, on the watcher's `Ok` arm. Keep that.
        {
            let mut g = self.inner.lock().await;
            if g.auth.is_none() || g.folder_epoch != folder_epoch {
                tracing::info!(
                    "reconcile: aborting before the project phase — stopping the {} ws engine(s) \
                     just started",
                    added_ws_engines.len(),
                );
                drop(g);
                for e in added_ws_engines {
                    e.stop().await;
                }
                return Ok(());
            }
            // The root watcher only needs `folder` and the shared `routes` map,
            // and reads `routes` live, so starting it here, before any project
            // engine has registered, costs a window of seconds in which an
            // event routes nowhere. Each `SyncEngine::start` re-ingests its own
            // folder against the persisted baseline, and the 20s rescan is the
            // standing backstop for that.
            ensure_root_watcher_locked(&mut g, &folder);
            g.ws_engines.extend(added_ws_engines);
            g.ws_watchers.extend(added_ws_watchers);
            // From here a build request is heard. Recorded explicitly, because
            // the gap between this and the end of the reconcile is where
            // `--wait` used to report "the daemon never started a build".
            g.startup = daemon_status::StartupPhase::Watching {
                done: 0,
                total: added_projects.len(),
            };
        }

        // --- Additions phase B: projects -------------------------------------
        // Spawn new project engines. The single root watcher (started in the
        // commit section once a folder is known) picks them up via the shared
        // routing map, with no per-project OS watch to start here (#189).
        // Defense-in-depth: refuse to start two engines on the same sync folder
        // (`<ws>/<slug>`). Convex de-dupes slugs at create, so this shouldn't
        // happen, but a duplicate slug reaching us would otherwise silently
        // overwrite one project's folder via the shared routes map. Seed from
        // the engines that survived the removal phase (and the just-restarted
        // reslug engines, which aren't back in the pool yet) so an added project
        // can't clobber a live one either; the first claimant of a folder wins.
        let mut claims = FolderClaims::new();
        {
            let g = self.inner.lock().await;
            for e in &g.engines {
                claims.seed(e.project_folder.clone(), e.project_id.clone());
            }
        }
        for e in &reslug_engines {
            claims.seed(e.project_folder.clone(), e.project_id.clone());
        }
        // Two passes, and the split matters. Pass 1 claims folders
        // synchronously in the fetched order, so first-claimant-wins stays
        // deterministic; pass 2 starts the engines concurrently. Doing both in
        // one loop would make which project wins a folder collision depend on
        // scheduling.
        let mut to_start: Vec<(&ProjectSummary, PathBuf)> =
            Vec::with_capacity(added_projects.len());
        for p in &added_projects {
            let project_folder = match claims.claim(&folder, &p.workspace_slug, &p.slug, &p.id) {
                FolderClaim::Available(f) => f,
                FolderClaim::Collision { folder: clash, owner_project_id } => {
                    tracing::error!(
                        "reconcile: project {} ({}/{}) maps to the same sync folder as \
                         already-synced project {} at {} — refusing to start a second \
                         engine; this project will NOT sync until its slug is unique",
                        p.id,
                        p.workspace_slug,
                        p.slug,
                        owner_project_id,
                        clash.display(),
                    );
                    continue;
                }
            };
            // Component-editing projects (issue #164) carry one fact the Y.Doc
            // doesn't: which repo file their frames answer to. The serializer
            // only ever sees the document, so `_component.json` is written from
            // the row here. That matches what `statecraft component edit` leaves
            // behind, so a component minted in the app and one minted locally
            // are the same thing on disk (risk 6).
            if let Some(cc) = p.component_context.as_ref() {
                let _ = std::fs::create_dir_all(&project_folder);
                if let Err(e) = crate::serializer::seed_component_json(
                    &project_folder,
                    &cc.design_system_id,
                    None,
                    &cc.component_name,
                    &cc.component_source_path,
                ) {
                    tracing::warn!("reconcile: _component.json for {} failed: {e:#}", p.slug);
                }
            }
            to_start.push((p, project_folder));
        }

        // Pass 2. `SyncEngine::start` is dominated by Convex round trips and
        // disk IO, so serialising it made startup linear in project count,
        // several minutes at 140 (issue #265). Bounded rather than unbounded:
        // each start is a handful of round trips against one deployment.
        let total_to_start = to_start.len();
        let mut started = 0usize;
        let mut added_engines: Vec<Arc<SyncEngine>> = Vec::with_capacity(total_to_start);
        // Which starts failed this pass, so the ledger can be updated on commit.
        // The id has to come back out of the task, because a failure that only
        // logs is how this became unrecoverable in the first place.
        let mut start_failures: Vec<(String, String)> = Vec::new();
        let mut started_ids: Vec<String> = Vec::new();
        let mut starting: tokio::task::JoinSet<Result<Arc<SyncEngine>, (String, String)>> =
            tokio::task::JoinSet::new();
        let mut queued = to_start.into_iter();
        loop {
            while starting.len() < PROJECT_START_CONCURRENCY {
                let Some((p, project_folder)) = queued.next() else {
                    break;
                };
                let (project_id, slug) = (p.id.clone(), p.slug.clone());
                let client = client.clone();
                let session_id = session_id.clone();
                let failed_id = project_id.clone();
                starting.spawn(async move {
                    match SyncEngine::start(
                        project_id,
                        project_folder,
                        client,
                        session_id,
                        saved_doc::default_dir().ok(),
                    )
                    .await {
                        Ok(engine) => {
                            tracing::info!("reconcile: started engine for project {slug}");
                            Ok(engine)
                        }
                        Err(err) => {
                            tracing::warn!("engine failed for {slug}: {err:#}");
                            Err((failed_id, format!("{err:#}")))
                        }
                    }
                });
            }
            match starting.join_next().await {
                Some(Ok(Ok(engine))) => {
                    started_ids.push(engine.project_id.clone());
                    added_engines.push(engine);
                }
                Some(Ok(Err((id, err)))) => start_failures.push((id, err)),
                Some(Err(err)) => tracing::warn!("reconcile: engine start task failed: {err}"),
                None => break,
            }
            started += 1;
            // Cheap and worth it: the heartbeat is written on its own loop, so
            // without a counter to read it would report "starting up" without
            // saying whether that means ten seconds or ten minutes.
            self.inner.lock().await.startup = daemon_status::StartupPhase::Watching {
                done: started.min(total_to_start),
                total: total_to_start,
            };
        }
        // Completion order is nondeterministic; the pool and the routes map
        // don't care, but a stable order keeps boot logs and shutdown
        // comparable between runs.
        added_engines.sort_by(|a, b| a.project_id.cmp(&b.project_id));

        // Restarted reslug engines join the commit section's routing + pool
        // merge alongside freshly-added ones (and its logout-abort teardown).
        added_engines.extend(reslug_engines);

        // Merge added engines into Inner and rebuild the project-status list
        // from the fetched snapshot. We also capture the
        // handles to all live workspace engines so AGENTS.md regeneration
        // below can read `ds_summaries()` off them without holding the lock.
        //
        // If the user logged out while we were off fetching (stop_all clears
        // auth after draining engines), bail out and stop what we just
        // started. Otherwise orphaned engines would keep polling with
        // just-invalidated credentials and the user would appear "online"
        // in the browser after logging out.
        let mut statuses: Vec<ProjectStatus> = Vec::with_capacity(fetched.len());
        let workspace_meta: HashMap<String, (String, String)> = fetched_workspaces
            .iter()
            .map(|(id, slug, name)| (id.clone(), (slug.clone(), name.clone())))
            .collect();
        // If the user logged out, or the sync folder changed, while we were
        // off fetching, abort the merge and stop anything we just started.
        // Otherwise orphaned engines would keep polling with just-invalidated
        // credentials (user appears "online" post-logout), or would be re-added
        // rooted at the folder we captured back at the top of this fn, which a
        // concurrent `follow_settings_folder` / `choose_folder` has since made
        // stale.
        //
        // Workspace engines are not in this decision any more: phase A already
        // committed them to the pool, so a logout landing here is handled by
        // `stop_all`, which drains `ws_engines` and clears `ws_watchers`.
        enum MergeOutcome {
            Merged(Vec<Arc<WorkspaceSyncEngine>>),
            Aborted {
                added_engines: Vec<Arc<SyncEngine>>,
            },
        }
        let outcome: MergeOutcome = {
            let mut g = self.inner.lock().await;
            let stale_folder = g.folder_epoch != folder_epoch;
            if g.auth.is_none() || stale_folder {
                tracing::info!(
                    "reconcile: aborting merge ({}) — stopping the {} project engine(s) just \
                     started",
                    if stale_folder {
                        "sync folder changed mid-reconcile"
                    } else {
                        "signed out mid-reconcile"
                    },
                    added_engines.len(),
                );
                MergeOutcome::Aborted { added_engines }
            } else {
                // Route the new engines before extending the pool, then make
                // sure the single root watcher is running (#189). The watcher
                // reads `routes` live, so inserting after it started is fine.
                for engine in &added_engines {
                    lock_recover(&g.routes)
                        .insert(engine.project_folder.clone(), Arc::clone(engine));
                }
                g.engines.extend(added_engines);
                // Update the retry ledger. A project that started clears its
                // entry; one that failed gets its backoff extended. Anything
                // that no longer appears in `fetched` is dropped so the map
                // can't outlive the project.
                for id in &started_ids {
                    g.engine_failures.remove(id);
                }
                for (id, err) in &start_failures {
                    let next = EngineFailure::next(g.engine_failures.get(id));
                    if next.attempts > 1 {
                        tracing::warn!(
                            "reconcile: project {id} has failed to start {} times, \
                             next retry in {:?}: {err}",
                            next.attempts,
                            next.retry_after.saturating_duration_since(Instant::now()),
                        );
                    }
                    g.engine_failures.insert(id.clone(), next);
                }
                g.engine_failures
                    .retain(|id, _| fetched_project_ids.contains(id));
                for p in &fetched {
                    statuses.push(ProjectStatus {
                        id: p.id.clone(),
                        slug: p.slug.clone(),
                        name: p.name.clone(),
                        workspace_id: p.workspace_id.clone(),
                        workspace_slug: p.workspace_slug.clone(),
                        workspace_name: p.workspace_name.clone(),
                        framework: p.framework.clone(),
                    });
                }
                g.projects = statuses.clone();
                // Build the workspace-level status list from the full
                // fetched workspace set (not just workspaces that have
                // projects), so the Settings UI can render empty
                // workspaces too.
                let mut workspace_statuses: Vec<WorkspaceStatus> = fetched_workspaces
                    .iter()
                    .map(|(id, slug, name)| WorkspaceStatus {
                        id: id.clone(),
                        slug: slug.clone(),
                        name: name.clone(),
                    })
                    .collect();
                workspace_statuses.sort_by(|a, b| a.name.cmp(&b.name));
                g.workspaces = workspace_statuses;
                MergeOutcome::Merged(g.ws_engines.iter().map(Arc::clone).collect())
            }
        };
        let ws_engines_live = match outcome {
            MergeOutcome::Merged(v) => v,
            MergeOutcome::Aborted { added_engines } => {
                for e in added_engines {
                    e.stop().await;
                }
                return Ok(());
            }
        };

        // --- AGENTS.md regen ------------------------------------------------
        // Workspaces whose project-set membership changed (new-or-removed
        // project, or the workspace itself is new) need their AGENTS.md
        // regenerated so the project list is current. Unchanged workspaces
        // are skipped: write_if_changed would be a no-op, but computing
        // the summary still has a cost.
        let mut current_projs_by_ws: HashMap<String, HashSet<String>> = HashMap::new();
        for s in &current_statuses {
            current_projs_by_ws
                .entry(s.workspace_id.clone())
                .or_default()
                .insert(s.id.clone());
        }
        let mut fetched_projs_by_ws: HashMap<String, HashSet<String>> = HashMap::new();
        for p in &fetched {
            fetched_projs_by_ws
                .entry(p.workspace_id.clone())
                .or_default()
                .insert(p.id.clone());
        }
        let ws_needing_regen: HashSet<String> = fetched_ws_ids
            .iter()
            .filter(|id| {
                // Newly-added workspaces always need AGENTS.md written,
                // even if they have no projects yet (empty workspace still
                // wants its workspace-level doc). For existing workspaces,
                // only regen when project membership changed.
                !current_ws_engine_ids.contains(*id)
                    || current_projs_by_ws.get(*id) != fetched_projs_by_ws.get(*id)
            })
            .cloned()
            .collect();

        // The framework comes off the fetched row, not the folder's own
        // `project.json`. A workspace holds both React and Vue projects, so it
        // has to be per-project — but reading the file here is wrong, because
        // this runs in the same reconcile pass that started the project's
        // `SyncEngine`, and `start` only does `create_dir_all`: `project.json`
        // is written later, on the disk loop. So a newly-created project reads
        // as `read_project_framework`'s `"react"` default, and this is the only
        // pass that would ever regenerate the doc (`ws_needing_regen` is keyed
        // on project-set membership), which left every new Vue project marked
        // React in AGENTS.md permanently — the exact failure the marker exists
        // to prevent.
        let mut projects_by_workspace: HashMap<String, Vec<ProjectDocSummary>> = HashMap::new();
        for s in &statuses {
            projects_by_workspace
                .entry(s.workspace_id.clone())
                .or_default()
                .push(ProjectDocSummary {
                    slug: s.slug.clone(),
                    name: s.name.clone(),
                    framework: s.framework.clone(),
                });
        }
        for v in projects_by_workspace.values_mut() {
            v.sort_by(|a, b| a.slug.cmp(&b.slug));
        }

        for ws_id in &ws_needing_regen {
            let Some((ws_slug, ws_name)) = workspace_meta.get(ws_id) else {
                continue;
            };
            let Some(eng) = ws_engines_live.iter().find(|e| e.workspace_id == *ws_id) else {
                continue;
            };
            let ds_summaries = eng
                .ds_summaries()
                .into_iter()
                .map(|(slug, name, is_builtin)| DsSummary {
                    name,
                    slug,
                    is_builtin,
                })
                .collect();
            let summary = WorkspaceSummary {
                name: ws_name,
                slug: ws_slug,
                design_systems: ds_summaries,
                projects: projects_by_workspace
                    .get(ws_id)
                    .cloned()
                    .unwrap_or_default(),
            };
            let md = workspace_agents_md(&summary);
            let workspace_folder = folder.join(ws_slug);
            if let Err(err) = write_if_changed(&workspace_folder.join("AGENTS.md"), &md) {
                tracing::warn!(
                    "writing workspace AGENTS.md for {} failed: {err:#}",
                    ws_slug
                );
            }
        }

        Ok(())
    }

    /// Long-lived background task that periodically calls `reconcile_projects`
    /// so new workspaces/projects created in the browser show up on disk
    /// without restarting the tray. Spawned once at app startup; runs for
    /// the lifetime of the process. Skips ticks when there is no auth or no
    /// folder, so idling is cheap.
    pub async fn run_discovery_loop(self: Arc<Self>) {
        let mut interval = tokio::time::interval(DISCOVERY_INTERVAL);
        // First tick fires immediately; skip so we don't race bootstrap's
        // initial reconcile.
        interval.tick().await;
        loop {
            interval.tick().await;
            let ready = {
                let g = self.inner.lock().await;
                g.auth.is_some() && g.folder.is_some() && !g.auth_expired
            };
            if !ready {
                continue;
            }
            match self.reconcile_projects().await {
                Ok(()) => tracing::debug!("discovery: reconcile ok"),
                Err(err) => tracing::debug!("discovery: reconcile error: {err:#}"),
            }
        }
    }

    /// Long-lived loop that keeps the daemon's health current: adopt a
    /// sync-folder change made by another process, supervise the root watcher,
    /// publish the heartbeat, and refresh the tray menu when health changes.
    ///
    /// Deliberately separate from `run_discovery_loop`. `reconcile_projects`
    /// holds `reconcile_lock` for a whole pass, and the first pass on a large
    /// workspace takes minutes. When these ran in one loop, a healthy daemon
    /// stopped heartbeating for the duration and `statecraft sync status`
    /// reported it wedged, telling the user to relaunch a daemon that was
    /// working. A health signal the monitored work can block gives confident
    /// wrong answers.
    ///
    /// Nothing here is gated on being signed in. A heartbeat written only while
    /// signed in and configured would make those states indistinguishable from a
    /// dead tray, and a folder change should be adopted so the next sign-in uses
    /// the new root. Every step is cheap: a small file read, four atomic loads,
    /// a small file write.
    pub async fn run_health_loop(self: Arc<Self>) {
        let mut interval = tokio::time::interval(HEALTH_INTERVAL);
        interval.tick().await;
        loop {
            interval.tick().await;
            self.follow_settings_folder(false).await;
            // Supervise on every tick rather than only when a reconcile changes
            // the project set. The steady state is a reconcile that adds and
            // removes nothing, and that is when a dead watcher used to go
            // unnoticed indefinitely.
            let folder = {
                let g = self.inner.lock().await;
                g.folder.clone()
            };
            if let Some(folder) = folder.as_deref() {
                if self.inner.lock().await.auth.is_some() {
                    self.ensure_root_watcher(folder).await;
                }
            }
            self.write_heartbeat().await;
            self.report_health_change().await;
        }
    }
}

/// Detect errors that mean the user's session is genuinely gone, and so should
/// bounce them to the login screen and stamp the terminal marker on disk.
///
/// Delegates to [`convex_client::is_session_gone`]. The only signal that
/// qualifies is `auth:signIn` answering with `{ tokens: null }`, which the
/// server sends after deleting the session and all its refresh tokens.
///
/// This used to match `"HTTP 401 calling auth:signIn"` or a bare
/// `"Unauthenticated"` anywhere in the message. Both were wrong, in opposite
/// directions: the 401 was overwhelmingly a transient failure, including,
/// before the fix, the refresh call rejecting its own expired bearer, at the
/// one moment recovery was possible. An actually-dead session arrives as
/// HTTP 200 and never matched at all.
fn is_auth_expired(err: &anyhow::Error) -> bool {
    crate::convex_client::is_session_gone(err)
}

/// Pre-workspace-segment installs laid projects out flat under `<root>/<slug>/`
/// and design systems under `<root>/_workspace/<ws-slug>/design-systems/`. Lift
/// both into the nested layout (`<root>/<ws-slug>/<slug>/` and
/// `<root>/<ws-slug>/_design-systems/`) in place. Idempotent: the loops skip
/// anything that's already in its new home or whose destination exists.
fn migrate_flat_layout(
    folder: &std::path::Path,
    known_project_slugs: &HashSet<String>,
    workspace_slug_by_project: &HashMap<String, String>,
) -> Result<()> {
    let Ok(entries) = std::fs::read_dir(folder) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        if !entry.file_type().ok().is_some_and(|ft| ft.is_dir()) {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else { continue };
        // `_archived/` holds folders we relocated when their project/workspace
        // was deleted, never a live project slug, so leave it untouched.
        if name == "_archived" {
            continue;
        }
        if !known_project_slugs.contains(&name) {
            continue;
        }
        let Some(ws_slug) = workspace_slug_by_project.get(&name) else { continue };
        let src = folder.join(&name);
        let dest_dir = folder.join(ws_slug);
        let dest = dest_dir.join(&name);
        if dest.exists() {
            continue;
        }
        if let Err(err) = std::fs::create_dir_all(&dest_dir) {
            tracing::warn!("migrate: create {} failed: {err:#}", dest_dir.display());
            continue;
        }
        match std::fs::rename(&src, &dest) {
            Ok(()) => tracing::info!(
                "migrate: moved {} → {}",
                src.display(),
                dest.display()
            ),
            Err(err) => tracing::warn!(
                "migrate: rename {} → {} failed: {err:#}",
                src.display(),
                dest.display()
            ),
        }
    }

    // Design systems: `_workspace/<ws-slug>/design-systems/` → `<ws-slug>/_design-systems/`.
    let old_root = folder.join("_workspace");
    if old_root.is_dir() {
        if let Ok(ws_entries) = std::fs::read_dir(&old_root) {
            for ws_entry in ws_entries.flatten() {
                if !ws_entry.file_type().ok().is_some_and(|ft| ft.is_dir()) {
                    continue;
                }
                let Some(ws_slug) = ws_entry.file_name().to_str().map(str::to_owned) else { continue };
                let src = old_root.join(&ws_slug).join("design-systems");
                if !src.is_dir() {
                    continue;
                }
                let dest_parent = folder.join(&ws_slug);
                let dest = dest_parent.join("_design-systems");
                if dest.exists() {
                    continue;
                }
                if let Err(err) = std::fs::create_dir_all(&dest_parent) {
                    tracing::warn!("migrate: create {} failed: {err:#}", dest_parent.display());
                    continue;
                }
                match std::fs::rename(&src, &dest) {
                    Ok(()) => tracing::info!(
                        "migrate: moved {} → {}",
                        src.display(),
                        dest.display()
                    ),
                    Err(err) => tracing::warn!(
                        "migrate: rename {} → {} failed: {err:#}",
                        src.display(),
                        dest.display()
                    ),
                }
                let _ = std::fs::remove_dir(old_root.join(&ws_slug));
            }
        }
        let _ = std::fs::remove_dir(&old_root);
    }
    Ok(())
}

fn now_epoch_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// Wrap the host's state-change hook in a per-engine coalescer: at most one
/// call per 250ms, however many times the engine fires. A 50-event publish
/// burst (one per phase transition) collapses into one UI refresh.
///
/// Throttle state is per closure (one per engine), so two workspaces
/// publishing at once each get their own window. The engine can fire from
/// the watcher's OS thread, so the delay runs on a runtime handle captured
/// here rather than on whatever thread calls it.
fn coalesced_emitter(cb: Arc<dyn Fn() + Send + Sync>) -> Box<dyn Fn() + Send + Sync> {
    let scheduled = Arc::new(AtomicBool::new(false));
    let handle = tokio::runtime::Handle::current();
    Box::new(move || {
        if scheduled
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let scheduled = Arc::clone(&scheduled);
        let cb = Arc::clone(&cb);
        handle.spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            scheduled.store(false, Ordering::Release);
            cb();
        });
    })
}

#[cfg(test)]
mod tests {
    use super::{same_folder, EngineFailure, ENGINE_RETRY_BACKOFF};
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};

    #[test]
    fn same_folder_is_false_when_nothing_is_set() {
        assert!(!same_folder(None, Path::new("/tmp")));
    }

    #[test]
    fn same_folder_matches_identical_paths() {
        let dir = std::env::temp_dir();
        assert!(same_folder(Some(&dir), &dir));
    }

    /// The case that would wedge the discovery loop: on macOS `/tmp` is a
    /// symlink to `/private/tmp`, so the CLI (which canonicalises before
    /// writing settings.json) and a hand-edit can spell one directory two
    /// ways. Comparing them literally restarts every engine on every discovery tick.
    #[test]
    fn same_folder_resolves_symlinked_spellings() {
        let a = PathBuf::from("/tmp");
        let Ok(b) = a.canonicalize() else {
            return; // platform without /tmp — nothing to assert
        };
        if a == b {
            return; // platform where /tmp isn't a symlink
        }
        assert!(same_folder(Some(&a), &b));
        assert!(same_folder(Some(&b), &a));
    }

    /// A trailing slash is the same directory.
    #[test]
    fn same_folder_ignores_a_trailing_slash() {
        let dir = std::env::temp_dir();
        let with_slash = PathBuf::from(format!("{}/", dir.display()));
        assert!(same_folder(Some(&dir), &with_slash));
    }

    /// Genuinely different folders must still compare unequal, or the tray
    /// would never adopt a CLI folder change at all.
    #[test]
    fn same_folder_detects_a_real_change() {
        let a = std::env::temp_dir();
        let b = a.join("statecraft-same-folder-test");
        assert!(!same_folder(Some(&a), &b));
    }

    /// Neither side existing on disk must not collapse to "equal": a folder
    /// the user has not created yet is still a real folder change.
    #[test]
    fn same_folder_compares_nonexistent_paths_literally() {
        let base = std::env::temp_dir().join("statecraft-nonexistent");
        assert!(same_folder(Some(&base), &base));
        assert!(!same_folder(Some(&base), &base.join("other")));
    }

    #[test]
    fn first_engine_failure_retries_immediately() {
        // A start failure is usually a transient blip (a network hiccup during
        // `pull_and_apply`), so the first retry must not be delayed. It should
        // land on the very next discovery tick.
        let f = EngineFailure::next(None);
        assert_eq!(f.attempts, 1);
        assert!(f.retry_after <= Instant::now());
    }

    #[test]
    fn repeated_failures_back_off() {
        let a = EngineFailure::next(None);
        let b = EngineFailure::next(Some(&a));
        let c = EngineFailure::next(Some(&b));
        assert_eq!((b.attempts, c.attempts), (2, 3));
        // Strictly increasing waits: a project that is genuinely broken must
        // stop re-running several Convex round trips every 8 seconds.
        assert!(b.retry_after > a.retry_after);
        assert!(c.retry_after > b.retry_after);
    }

    #[test]
    fn backoff_saturates_instead_of_panicking() {
        // Indexing `ENGINE_RETRY_BACKOFF` by attempt count must clamp: a
        // long-broken project keeps failing indefinitely and must not panic on
        // an out-of-range index.
        let mut f = EngineFailure::next(None);
        for _ in 0..50 {
            f = EngineFailure::next(Some(&f));
        }
        assert_eq!(f.attempts, 51);
        let wait = f.retry_after.saturating_duration_since(Instant::now());
        assert!(wait <= *ENGINE_RETRY_BACKOFF.last().unwrap());
        assert!(wait > Duration::from_secs(10 * 60));
    }
}

