//! The desktop app's view of folder sync, which runs in another process.
//!
//! On one machine sync is the local stack's `statecraft sync --local` child.
//! This app reads what that process publishes and signals it; it never runs
//! sync engines itself. Two files and one signal:
//!
//! - `daemon-status.json`, the heartbeat, carrying the supervisor's full
//!   `StatusSnapshot` (project list, loading state, watcher health).
//! - `live-status.json`, each workspace's design-system rows, for the
//!   design-systems panel.
//! - SIGUSR1 to the heartbeat's pid: sync now, which also adopts a folder
//!   change written to `settings.json`.

use std::sync::Arc;
use std::time::{Duration, SystemTime};

use tauri::{AppHandle, Emitter, Manager};

use statecraft_sync_core::daemon_status::{self, DaemonState, DaemonStatus, StartupPhase};
use statecraft_sync_core::live_status::{self, LiveStatus};
use statecraft_sync_core::sync_daemon::{StatusSnapshot, WatcherStatus};

use crate::state::AppState;

/// The heartbeat, if its process is alive. A stale one (the loop wedged) is
/// still returned: its contents are the last thing known, and the watcher
/// fields say what is wrong.
fn live_heartbeat() -> Option<DaemonStatus> {
    let status = daemon_status::read()?;
    daemon_status::pid_alive(status.pid).then_some(status)
}

/// What the tray UI shows. Before the sync process has written anything this
/// reads as starting up, with the folder from `settings.json`.
pub fn snapshot(signed_in: bool) -> StatusSnapshot {
    let configured_folder = statecraft_sync_core::settings::load_sync_folder()
        .map(|p| p.display().to_string());
    if let Some(status) = live_heartbeat() {
        if let Some(snap) = status.status.clone() {
            let mut snap = snap;
            if status.classify(daemon_status::now_ms(), true) == DaemonState::Wedged {
                snap.watcher.degraded = true;
            }
            if configured_folder.is_some() && snap.folder != configured_folder {
                snap.folder = configured_folder;
                snap.projects_loaded = false;
            }
            return snap;
        }
    }
    StatusSnapshot {
        signed_in,
        email_hint: None,
        deployment_url: None,
        folder: configured_folder,
        projects: Vec::new(),
        workspaces: Vec::new(),
        auth_expired: false,
        projects_loaded: false,
        startup: StartupPhase::Starting,
        projects_error: None,
        last_sync_at_ms: None,
        watcher: WatcherStatus {
            running: false,
            root: None,
            last_event_age_ms: None,
            degraded: false,
            sync_root_missing: false,
            restarts: 0,
            panics: 0,
        },
    }
}

/// Ask the sync process to sync now. It also re-reads the folder from
/// `settings.json`, so this is how a folder change reaches it.
pub fn sync_now() -> Result<(), String> {
    let status = live_heartbeat().ok_or_else(|| "Folder sync is not running.".to_string())?;
    daemon_status::signal_sync_now(status.pid).map_err(|e| format!("{e:#}"))
}

/// Design-system rows from the sync process, if it has published any.
pub fn live_status() -> Option<LiveStatus> {
    let status = live_status::read()?;
    daemon_status::pid_alive(status.pid).then_some(status)
}

/// Watch both files and tell the UI when they change: `live-sources-changed`
/// for the design-systems panel, and a menu rebuild for sync health.
pub async fn watch(app: AppHandle) {
    let mut live_seen: Option<SystemTime> = None;
    let mut health_seen: Option<(bool, bool, Option<String>)> = None;
    let mut tick: u8 = 0;
    loop {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let live = live_status::modified();
        let live_changed = live != live_seen;
        if live_changed {
            live_seen = live;
            let _ = app.emit("live-sources-changed", ());
        }
        // `daemon-status.json` is written every 5-8s; avoid reading and parsing
        // both status and settings JSON twice per second while idle.
        let check_health = live_changed || health_seen.is_none() || tick % 4 == 0;
        tick = tick.wrapping_add(1);
        if !check_health {
            continue;
        }
        let state = app.state::<Arc<AppState>>().inner().clone();
        let snap = state.snapshot().await;
        let health = (snap.watcher.is_healthy(), snap.signed_in, snap.folder.clone());
        if health_seen.as_ref() != Some(&health) {
            health_seen = Some(health);
            if let Err(err) = crate::tray::rebuild_menu(&app, &state).await {
                tracing::debug!("rebuilding menu for sync health failed: {err:#}");
            }
        }
    }
}
