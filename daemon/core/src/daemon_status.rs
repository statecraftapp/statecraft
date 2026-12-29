//! Heartbeat file (`daemon-status.json`) written by `sync_daemon::SyncDaemon` on
//! every discovery tick and read by the CLI and desktop app.
//!
//! Using a plain file avoids socket/port lifecycle overhead. Two invariants matter:
//! - Records `pid` so readers distinguish a wedged process from an absent one.
//! - Written before the ready-gate so signed-out or unconfigured states report
//!   accurately instead of decaying into a stale heartbeat.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::auth;

/// Heartbeats older than this mean the writer isn't running its loop. ~4× the
/// tray's 8s discovery interval, so an ordinary slow tick never trips it.
pub const STALE_AFTER_MS: u64 = 30_000;

const FILE_NAME: &str = "daemon-status.json";

/// Lives beside `settings.json` under the per-variant state dir, so prod and
/// dev builds are isolated for free.
pub fn status_path() -> Option<PathBuf> {
    auth::state_dir().ok().map(|d| d.join(FILE_NAME))
}

/// A point-in-time report from the running daemon. Every field is a plain
/// scalar so the CLI can render it without knowing tray types.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
    pub pid: u32,
    pub version: String,
    /// `production` / `dev`, so a status read against the wrong build variant
    /// is obvious rather than merely confusing.
    pub variant: String,
    pub sync_root: Option<String>,
    pub signed_in: bool,
    pub auth_expired: bool,
    pub watcher_running: bool,
    pub watcher_degraded: bool,
    pub sync_root_missing: bool,
    /// What the watcher is actually watching. Compared against the sync root
    /// in `settings.json` to catch the stale-root case.
    pub watcher_root: Option<String>,
    pub last_event_age_ms: Option<u64>,
    pub watcher_restarts: u64,
    pub watcher_panics: u64,
    pub projects: usize,
    pub workspaces: usize,
    pub last_sync_at_ms: Option<f64>,
    pub updated_at_ms: u64,
    /// Startup reconcile progress. `Option` for backward compatibility with
    /// heartbeats written by older binaries (absent is treated as not started).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup: Option<StartupPhase>,
    /// Full supervisor status snapshot for the desktop app (sync runs in another
    /// process). Absent in heartbeats from older binaries.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<crate::sync_daemon::StatusSnapshot>,
}

/// Where a daemon is in its first reconcile.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "phase")]
pub enum StartupPhase {
    /// Before design-system watchers exist; build requests cannot be serviced yet.
    Starting,
    /// Design-system watchers are up and servicing builds while project engines
    /// are still materialising.
    Watching { done: usize, total: usize },
    /// Initial reconcile finished.
    Ready,
}

impl Default for StartupPhase {
    fn default() -> Self {
        StartupPhase::Starting
    }
}

impl StartupPhase {
    /// Whether build requests are currently being serviced (`Watching` or `Ready`).
    pub fn services_builds(self) -> bool {
        !matches!(self, StartupPhase::Starting)
    }

    /// Short status-line phrase (not a full sentence).
    pub fn describe(self) -> String {
        match self {
            StartupPhase::Starting => "starting up".to_string(),
            // Avoid "0 of 0 projects" before the denominator is known.
            StartupPhase::Watching { total: 0, .. } => {
                "design systems ready, projects loading".to_string()
            }
            StartupPhase::Watching { done, total } => {
                format!("design systems ready, {done} of {total} projects loaded")
            }
            StartupPhase::Ready => "ready".to_string(),
        }
    }
}

/// What a reader should conclude about the daemon.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum DaemonState {
    /// No heartbeat file, or its pid is gone.
    NotRunning,
    /// Process is alive but heartbeat is stale; requires relaunch.
    Wedged,
    /// Alive and ticking, but file watching stopped or sync folder is missing.
    Degraded,
    /// Alive and ticking, but last reconcile failed; see [`DaemonStatus::paused_reason`].
    Paused,
    Running,
}

impl DaemonState {
    /// Whether this state means sync is working. Drives the CLI's exit code.
    pub fn is_ok(self) -> bool {
        matches!(self, DaemonState::Running)
    }

    /// One line of advice, phrased as the action the user should take.
    pub fn advice(self) -> Option<&'static str> {
        match self {
            DaemonState::NotRunning => Some("Launch Statecraft to start syncing."),
            DaemonState::Wedged => {
                Some("Quit and relaunch Statecraft — its sync loop has stopped responding.")
            }
            DaemonState::Degraded => {
                Some("Click \"Restart file watching\" in the Statecraft menu bar icon.")
            }
            DaemonState::Paused => Some(
                "Fix the problem above. Sync tries again every few seconds. If the problem is \
                 the sync folder, run `statecraft config set sync-folder <folder>` to choose it again.",
            ),
            DaemonState::Running => None,
        }
    }
}

impl DaemonStatus {
    /// Classify this heartbeat given the current time and whether its pid is alive.
    /// Pure for unit testing; caller supplies `pid_alive`.
    pub fn classify(&self, now_ms: u64, pid_alive: bool) -> DaemonState {
        if !pid_alive {
            return DaemonState::NotRunning;
        }
        if now_ms.saturating_sub(self.updated_at_ms) > STALE_AFTER_MS {
            return DaemonState::Wedged;
        }
        if self.watcher_degraded || self.sync_root_missing || !self.watcher_running {
            return DaemonState::Degraded;
        }
        if self.paused_reason().is_some() {
            return DaemonState::Paused;
        }
        DaemonState::Running
    }

    /// Error from the last reconcile attempt, or `None` when healthy.
    pub fn paused_reason(&self) -> Option<&str> {
        self.status.as_ref()?.projects_error.as_deref()
    }

    /// Whether the daemon's active watcher root differs from the configured sync folder.
    pub fn root_mismatch(&self, configured: Option<&Path>) -> bool {
        let (Some(configured), Some(watching)) = (configured, self.watcher_root.as_deref()) else {
            return false;
        };
        let canon = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        canon(configured) != canon(Path::new(watching))
    }
}

/// Write the heartbeat atomically via a same-directory temp file and rename
/// (cannot use `/tmp` because cross-filesystem renames are not atomic).
pub fn write(status: &DaemonStatus) -> Result<()> {
    let path = status_path().context("no state dir for daemon status")?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(status)?)
        .with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, &path).with_context(|| format!("renaming into {}", path.display()))?;
    Ok(())
}

/// Claim the heartbeat file early during startup with `StartupPhase::Starting`.
///
/// Prevents readers from seeing the previous instance's dead pid (`NotRunning`)
/// while this process is initializing. Best-effort; errors are logged and ignored.
pub fn write_starting(sync_root: Option<String>) {
    let status = DaemonStatus {
        pid: std::process::id(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        variant: crate::build_info::BUILD_VARIANT.to_string(),
        sync_root,
        signed_in: false,
        auth_expired: false,
        watcher_running: false,
        watcher_degraded: false,
        sync_root_missing: false,
        watcher_root: None,
        last_event_age_ms: None,
        watcher_restarts: 0,
        watcher_panics: 0,
        projects: 0,
        workspaces: 0,
        last_sync_at_ms: None,
        updated_at_ms: now_ms(),
        startup: Some(StartupPhase::Starting),
        status: None,
    };
    if let Err(err) = write(&status) {
        tracing::debug!("writing the start-up heartbeat failed: {err:#}");
    }
}

/// Read the heartbeat. `None` when absent or unparseable: both mean "we can't
/// tell", which the caller reports as not-running rather than as an error.
pub fn read() -> Option<DaemonStatus> {
    let raw = std::fs::read_to_string(status_path()?).ok()?;
    serde_json::from_str(&raw).ok()
}

/// Remove the heartbeat on clean shutdown, so quitting reads as "not running"
/// immediately instead of looking wedged for `STALE_AFTER_MS`.
pub fn clear() {
    if let Some(path) = status_path() {
        let _ = std::fs::remove_file(path);
    }
}

/// Path to the cross-platform "sync now" trigger file read by `statecraft sync`
/// on Windows (where `SIGUSR1` does not exist).
pub fn sync_trigger_path() -> Option<PathBuf> {
    auth::state_dir().ok().map(|d| d.join("sync-trigger"))
}

/// Ask the sync process with this pid to sync now and re-read `settings.json`.
#[cfg(unix)]
pub fn signal_sync_now(pid: u32) -> Result<()> {
    let pid = i32::try_from(pid).context("pid out of range")?;
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), nix::sys::signal::Signal::SIGUSR1)
        .with_context(|| format!("signalling sync process {pid}"))
}

/// Ask the sync process to sync now and re-read `settings.json` on Windows by
/// writing a fresh nonce to `<state-dir>/sync-trigger`.
#[cfg(not(unix))]
pub fn signal_sync_now(_pid: u32) -> Result<()> {
    let path = sync_trigger_path().context("resolving sync trigger path")?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
    }
    let nonce = format!("{}-{}\n", now_ms(), uuid::Uuid::new_v4().simple());
    std::fs::write(&path, nonce.as_bytes())
        .with_context(|| format!("writing {}", path.display()))
}

/// Whether a process with this pid exists.
pub fn pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid as i32), None).is_ok()
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };

        if pid == 0 {
            return false;
        }
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }
            let mut exit_code: u32 = 0;
            let ok = GetExitCodeProcess(handle, &mut exit_code);
            CloseHandle(handle);
            ok != 0 && exit_code == STILL_ACTIVE as u32
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        false
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_startup_phase_says_whether_a_build_would_be_heard() {
        // The distinction the CLI needs. `Watching` is the interesting one: the
        // reconcile is nowhere near finished, but the design-system watchers
        // are up, so a build request has somewhere to land. That is why it
        // exists as a phase rather than being folded into `Starting`.
        assert!(!StartupPhase::Starting.services_builds());
        assert!(
            StartupPhase::Watching { done: 40, total: 140 }.services_builds(),
            "the watchers are up here — most of a long startup lives in this \
             variant, and calling it deaf is the same bug with the sign flipped",
        );
        assert!(StartupPhase::Ready.services_builds());
    }

    #[test]
    fn a_startup_phase_with_no_denominator_does_not_claim_to_be_finished() {
        // Before the first reconcile has fetched anything, `0 of 0 projects`
        // reads as a completed job rather than one that hasn't begun.
        assert_eq!(StartupPhase::default().describe(), "starting up");
        assert_eq!(
            StartupPhase::Watching { done: 40, total: 140 }.describe(),
            "design systems ready, 40 of 140 projects loaded",
        );
        assert_eq!(
            StartupPhase::Watching { done: 0, total: 0 }.describe(),
            "design systems ready, projects loading",
        );
    }

    #[test]
    fn a_heartbeat_from_an_older_tray_still_parses() {
        // `startup` is `Option` precisely so a CLI newer than the tray degrades
        // to today's behaviour instead of failing to read the file at all.
        let raw = r#"{
            "pid": 1, "version": "3.6.3", "variant": "dev", "syncRoot": null,
            "signedIn": true, "authExpired": false, "watcherRunning": true,
            "watcherDegraded": false, "syncRootMissing": false, "watcherRoot": null,
            "lastEventAgeMs": null, "watcherRestarts": 0, "watcherPanics": 0,
            "projects": 3, "workspaces": 1, "lastSyncAtMs": null, "updatedAtMs": 7
        }"#;
        let parsed: super::DaemonStatus = serde_json::from_str(raw).expect("parses");
        assert!(parsed.startup.is_none(), "absent means \"this build doesn't say\"");
    }

    fn healthy() -> DaemonStatus {
        DaemonStatus {
            pid: 1234,
            version: "3.5.0".into(),
            variant: "dev".into(),
            sync_root: Some("/sync".into()),
            signed_in: true,
            auth_expired: false,
            watcher_running: true,
            watcher_degraded: false,
            sync_root_missing: false,
            watcher_root: Some("/sync".into()),
            last_event_age_ms: Some(1_000),
            watcher_restarts: 0,
            watcher_panics: 0,
            projects: 12,
            workspaces: 4,
            last_sync_at_ms: Some(1.0),
            updated_at_ms: 100_000,
            startup: Some(StartupPhase::Ready),
            status: None,
        }
    }

    #[test]
    fn a_fresh_healthy_heartbeat_is_running() {
        assert_eq!(healthy().classify(100_500, true), DaemonState::Running);
        assert!(DaemonState::Running.is_ok());
        assert!(DaemonState::Running.advice().is_none());
    }

    #[test]
    fn a_dead_pid_is_not_running_however_fresh_the_file() {
        assert_eq!(healthy().classify(100_000, false), DaemonState::NotRunning);
    }

    /// The reported symptom: process alive, heartbeat frozen. Must be
    /// distinguishable from "not running", because the advice differs.
    #[test]
    fn an_alive_pid_with_a_stale_heartbeat_is_wedged() {
        let s = healthy();
        assert_eq!(
            s.classify(s.updated_at_ms + STALE_AFTER_MS + 1, true),
            DaemonState::Wedged,
        );
        assert!(!DaemonState::Wedged.is_ok());
        assert_ne!(DaemonState::Wedged.advice(), DaemonState::NotRunning.advice());
    }

    #[test]
    fn staleness_is_judged_at_the_boundary_not_before() {
        let s = healthy();
        assert_eq!(
            s.classify(s.updated_at_ms + STALE_AFTER_MS, true),
            DaemonState::Running,
        );
    }

    #[test]
    fn each_unhealthy_watcher_flag_degrades() {
        for mutate in [
            (|s: &mut DaemonStatus| s.watcher_degraded = true) as fn(&mut DaemonStatus),
            |s: &mut DaemonStatus| s.sync_root_missing = true,
            |s: &mut DaemonStatus| s.watcher_running = false,
        ] {
            let mut s = healthy();
            mutate(&mut s);
            assert_eq!(s.classify(100_500, true), DaemonState::Degraded);
        }
    }

    /// A heartbeat whose last reconcile failed. Sync keeps watching files, but
    /// it sends nothing until the problem is fixed.
    fn paused(reason: &str) -> DaemonStatus {
        use crate::sync_daemon::{StatusSnapshot, WatcherStatus};
        let mut s = healthy();
        s.status = Some(StatusSnapshot {
            signed_in: true,
            email_hint: None,
            deployment_url: None,
            folder: Some("/sync".into()),
            projects: Vec::new(),
            workspaces: Vec::new(),
            auth_expired: false,
            projects_loaded: true,
            startup: StartupPhase::Ready,
            projects_error: Some(reason.into()),
            last_sync_at_ms: None,
            watcher: WatcherStatus {
                running: true,
                root: Some("/sync".into()),
                last_event_age_ms: Some(1_000),
                degraded: false,
                sync_root_missing: false,
                restarts: 0,
                panics: 0,
            },
        });
        s
    }

    #[test]
    fn a_failed_reconcile_is_not_running() {
        let reason = "Your sync folder, /sync, was replaced or emptied. Syncing is paused.";
        let s = paused(reason);
        let state = s.classify(100_500, true);
        assert!(!state.is_ok(), "a paused sync must not report success: {state:?}");
        assert_eq!(state, DaemonState::Paused);
        assert_eq!(s.paused_reason(), Some(reason));
        assert!(state.advice().is_some());
        assert_eq!(healthy().paused_reason(), None);
    }

    /// A wedged daemon is worse news than a degraded one, so staleness must be
    /// judged before the watcher flags.
    #[test]
    fn wedged_outranks_degraded() {
        let mut s = healthy();
        s.watcher_degraded = true;
        assert_eq!(
            s.classify(s.updated_at_ms + STALE_AFTER_MS + 1, true),
            DaemonState::Wedged,
        );
    }

    #[test]
    fn root_mismatch_is_detected_against_the_configured_folder() {
        let mut s = healthy();
        s.watcher_root = Some("/old-root".into());
        assert!(s.root_mismatch(Some(Path::new("/sync"))));
        assert_eq!(s.classify(100_500, true), DaemonState::Running);
    }

    #[test]
    fn matching_roots_are_not_a_mismatch() {
        let s = healthy();
        assert!(!s.root_mismatch(Some(Path::new("/sync"))));
        assert!(!s.root_mismatch(None), "nothing configured is not a mismatch");
    }

    #[test]
    fn a_watcher_that_never_started_is_not_a_mismatch() {
        let mut s = healthy();
        s.watcher_root = None;
        assert!(!s.root_mismatch(Some(Path::new("/sync"))));
    }

    #[test]
    fn our_own_pid_is_alive_and_pid_zero_style_garbage_is_not() {
        assert!(pid_alive(std::process::id()));
        // A pid far above the system max can't exist.
        assert!(!pid_alive(4_194_303));
    }
}
