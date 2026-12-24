//! A heartbeat file the sync process writes and everything else reads.
//!
//! The writer is whichever process hosts `sync_daemon::SyncDaemon`: the
//! `statecraft sync` child of the local stack, or the desktop app when it is
//! pointed at a team server.
//!
//! The tray owns the sync engines and the file watcher; the CLI is a separate
//! process with no way to ask it anything. Because of that gap, "is sync
//! working?" had no answer short of reading `daemon.log` and `stat`-ing an
//! internal canary dotfile, and a watcher pointed at a stale sync root went
//! unnoticed for 94 minutes.
//!
//! So the tray writes [`DaemonStatus`] every discovery tick and the CLI reads it.
//! Deliberately a file rather than a socket: no port, no handshake, no lifecycle,
//! and anything can read it, so a support request can just `cat` it.
//!
//! Two details matter:
//!
//! * The `pid`. Staleness alone cannot tell a wedged tray from an absent one,
//!   and those need opposite advice ("quit and relaunch" versus "launch it").
//!   Recording the pid separates them, and "pid alive, heartbeat stale" is the
//!   reported symptom.
//! * It is written before the ready-gate. The writer runs even when signed out
//!   or with no folder configured, so those states are reported as themselves
//!   rather than decaying into a stale file that looks like a dead tray.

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
    /// How far through startup we are.
    ///
    /// A daemon that is still materialising projects looks, from outside,
    /// exactly like one that is ignoring you; issue #265 was read three times
    /// as a build failure for that reason. `Option` so a heartbeat written by
    /// an older binary still parses: absent means this build does not report
    /// it, and readers should treat that the same as "not started".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup: Option<StartupPhase>,
    /// The supervisor's full status, as the desktop app shows it. Sync runs
    /// in another process, so this is how the app sees the project list,
    /// loading state and errors. Absent from an older heartbeat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<crate::sync_daemon::StatusSnapshot>,
}

/// Where a daemon is in its first reconcile.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "phase")]
pub enum StartupPhase {
    /// Before the design-system watchers exist. Nothing is watching a repo, so
    /// nothing would hear a build request. The default, and therefore what a
    /// daemon reports before its first reconcile has got anywhere.
    Starting,
    /// Design-system watchers are up, so build requests are being serviced,
    /// while project engines are still materialising. This is most of a long
    /// startup, and calling it "not listening" would be the same wrong answer
    /// in the other direction.
    Watching { done: usize, total: usize },
    /// The reconcile finished.
    Ready,
}

impl Default for StartupPhase {
    fn default() -> Self {
        StartupPhase::Starting
    }
}

impl StartupPhase {
    /// Whether a build request would be heard right now.
    ///
    /// Splitting `Watching` out of `Starting` distinguishes a daemon that is
    /// busy but listening, which is most of a long startup, from one that
    /// truly isn't. Reporting the busy-but-listening window as deaf would
    /// repeat issue #265's mistake with the sign flipped.
    pub fn services_builds(self) -> bool {
        !matches!(self, StartupPhase::Starting)
    }

    /// One phrase for a status line, deliberately not a sentence, since
    /// callers place it differently.
    pub fn describe(self) -> String {
        match self {
            StartupPhase::Starting => "starting up".to_string(),
            // No denominator yet: a reconcile with nothing to add still passes
            // through here, and "0 of 0 projects" reads as a finished job.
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
    /// The process is alive but its heartbeat has stopped advancing: the loop
    /// that writes it is wedged or dead. Only a relaunch fixes this.
    Wedged,
    /// Alive and ticking, but file watching has stopped or the sync folder is
    /// missing. Recoverable in-app.
    Degraded,
    /// Alive and ticking, but its last attempt to update projects failed, so
    /// nothing is sent or received. For example, the sync folder's marker
    /// file is missing. [`DaemonStatus::paused_reason`] says why.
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
    /// Classify this heartbeat, given the current time and whether its process
    /// still exists.
    ///
    /// Pure so the four-way decision is unit-testable without a live daemon;
    /// the caller supplies `pid_alive` because probing it is a syscall.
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

    /// Why sync is not sending or receiving changes: the error from its last
    /// attempt to update projects. `None` when that attempt worked.
    pub fn paused_reason(&self) -> Option<&str> {
        self.status.as_ref()?.projects_error.as_deref()
    }

    /// The sync root the daemon is watching differs from the one it was told to
    /// watch. Its own copy of `settings.json` was read at a different moment
    /// than the caller's, so the caller passes theirs in.
    pub fn root_mismatch(&self, configured: Option<&Path>) -> bool {
        let (Some(configured), Some(watching)) = (configured, self.watcher_root.as_deref()) else {
            return false;
        };
        let canon = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        canon(configured) != canon(Path::new(watching))
    }
}

/// Write the heartbeat atomically.
///
/// Temp file in the same directory, then rename, so a reader never catches a
/// half-written file. A cross-filesystem rename would not be atomic, which is
/// why the temp file cannot go in `/tmp`.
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

/// Claim the heartbeat file for this process before start-up has anything to
/// report.
///
/// Without this, every surface reads the previous instance's heartbeat for
/// the whole of a start-up: its pid is gone, so `classify` reports
/// `NotRunning`, and `sync status` prints "not running (stale heartbeat,
/// process gone)". That is accurate about the pid it checked and the wrong
/// answer to the question being asked. `StartupPhase::Starting` already means
/// "alive, not yet listening for builds"; claiming the file early makes that
/// state visible from the first moments of the process rather than only
/// from its first reconcile.
///
/// Everything else is reported at its honest value for that instant: nothing
/// is watching, nothing is synced. The first real heartbeat overwrites it
/// seconds later. This is best-effort: a failure here must never hold up
/// start-up, since it exists to make that startup window visible, not to
/// gate it.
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

/// Whether a process with this pid exists. Signal 0 performs the permission
/// and existence checks without delivering anything: the standard liveness
/// probe.
/// Ask the sync process with this pid to sync now (SIGUSR1). It also
/// re-reads the sync folder from `settings.json`.
#[cfg(unix)]
pub fn signal_sync_now(pid: u32) -> Result<()> {
    let pid = i32::try_from(pid).context("pid out of range")?;
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), nix::sys::signal::Signal::SIGUSR1)
        .with_context(|| format!("signalling sync process {pid}"))
}

pub fn pid_alive(pid: u32) -> bool {
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid as i32), None).is_ok()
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

    /// Today's incident, as an assertion: the daemon looks perfectly healthy,
    /// but it is watching a folder nobody is editing.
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
