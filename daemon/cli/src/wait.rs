//! Adaptive poll loop for `--wait` flags on `design-system status`,
//! `design-system add`, `design-system rebuild` and `project errors`.
//!
//! Background: the daemon and CLI are separate processes with no IPC
//! today, so the CLI bridges to the daemon's build state via Backend.
//! The daemon writes `designSystems.lastBuild` (and `stateRenderStatus`
//! for project state-render) at phase boundaries; the CLI polls
//! `designSystems:getMetaBySlug` (and `stateRenderStatus:listForProject`)
//! and emits phase transitions until a terminal state lands.
//!
//! Cadence is adaptive: 500ms for the first 30s (typical build kickoff
//! window), 1s up to 5min (mid-build), 2s after (long installs). A
//! 15-minute outer timeout matches the daemon's own `vite build`
//! wall-clock cap plus install + publish headroom.

use std::time::{Duration, Instant};

use anyhow::Result;
use statecraft_sync_core::backend_client::{
    BackendHttpClient, DesignSystemMetaSlim, LastBuild,
    StateRenderRuntimeError, StateRenderStatusList,
};

/// Terminal verdict. The call site maps it to CLI exit codes (0 / 1 / 3 / 4 /
/// 124) and writes whatever shape it wants to stdout / stderr.
#[derive(Debug, Clone)]
pub enum LiveBuildOutcome {
    Ok(LastBuild),
    Failed(LastBuild),
    ForeignPublish {
        published_at: f64,
        publisher_kind: Option<String>,
    },
    Timeout,
    WaitingForDaemonTimeout,
    NotFound,
}

#[derive(Debug, Clone, Copy)]
pub struct WaitConfig {
    pub timeout: Option<Duration>,
    /// Hard ceiling on time spent in the "row exists but no `lastBuild`"
    /// state. It surfaces the "no daemon running" footgun before the full
    /// `timeout` elapses. Only enforced for waits that expect a build to
    /// start (`design-system add --wait` / `design-system rebuild --wait`); `design-system status --wait`
    /// without a known-pending build skips this gate.
    ///
    /// Derived from `timeout` rather than fixed. A hardcoded 60s here made
    /// `--timeout 0`, documented as "wait forever", give up after a minute
    /// (issue #265). A daemon that has just launched is legitimately not
    /// listening yet, and "wait forever" has to cover that too.
    pub waiting_to_start_timeout: Duration,
    /// `true` when the caller is `design-system add --wait` or `design-system rebuild --wait`:
    /// the CLI just nudged a build, so an absence of `lastBuild` after
    /// `waiting_to_start_timeout` means the daemon never picked it up.
    pub expect_local_build: bool,
}

/// The early-bail used when the caller didn't ask for a particular timeout.
pub const DEFAULT_WAITING_TO_START: Duration = Duration::from_secs(60);

impl WaitConfig {
    /// How long to allow before concluding no daemon picked the build up.
    ///
    /// An explicit `--timeout` governs this too: passing one states how long
    /// the user is willing to wait, and `--timeout 300` does not also mean
    /// "give up after 60 seconds if it has not started". Absent a flag, the
    /// 60s early bail stands, so "no daemon is running" produces an answer
    /// instead of a fifteen-minute hang.
    fn waiting_to_start_for(timeout: Option<Duration>) -> Duration {
        timeout.unwrap_or(DEFAULT_WAITING_TO_START)
    }

    /// 15 min timeout, no waiting-to-start enforcement. For `statecraft
    /// design-system status --wait` against an arbitrary slug, where the user might
    /// be monitoring a CI publish or an idle live row.
    pub fn for_passive_status(timeout: Option<Duration>) -> Self {
        Self {
            waiting_to_start_timeout: Self::waiting_to_start_for(timeout),
            timeout: timeout.or(Some(Duration::from_secs(15 * 60))),
            expect_local_build: false,
        }
    }

    /// 15 min outer timeout with the "no daemon" early-bail. For
    /// `design-system add --wait` / `design-system rebuild --wait`.
    pub fn for_active_trigger(timeout: Option<Duration>) -> Self {
        Self {
            waiting_to_start_timeout: Self::waiting_to_start_for(timeout),
            timeout: timeout.or(Some(Duration::from_secs(15 * 60))),
            expect_local_build: true,
        }
    }
}

/// The daemon's own account of its startup, if this machine has a heartbeat
/// from a tray new enough to write one.
///
/// Treat it as advisory. An older tray writes no file at all, a tray that
/// died leaves a stale one, and a `None` here has to mean "carry on as
/// before" rather than "nothing is running".
fn daemon_startup_phase() -> Option<statecraft_sync_core::daemon_status::StartupPhase> {
    use statecraft_sync_core::daemon_status;
    let status = daemon_status::read()?;
    if !daemon_status::pid_alive(status.pid) {
        return None;
    }
    if daemon_status::now_ms().saturating_sub(status.updated_at_ms)
        > daemon_status::STALE_AFTER_MS
    {
        return None;
    }
    status.startup
}

/// Event streamed to the caller on each meaningful transition. Used for
/// TTY-mode phase-transition output; `--json` callers can ignore.
pub enum WaitEvent<'a> {
    /// `lastBuild` is null and the daemon hasn't picked the build up
    /// yet. Emitted at most once per wait, ~1s after start, only when
    /// the no-build state has persisted that long.
    WaitingForDaemon,
    /// `lastBuild.phase` changed (or this is the first observation of a
    /// new `attemptId`'s phase).
    Phase(&'a str),
    /// Terminal: build succeeded.
    TerminalOk(&'a LastBuild),
    /// Terminal: build failed; payload carries `error.title` etc.
    TerminalFailed(&'a LastBuild),
    /// Someone else (likely CI) published this slug while we were
    /// waiting: `publishedBundle.publishedAt` bumped without our
    /// `attemptId` going through `building`.
    ForeignPublish,
    /// The pre-build window elapsed, but the daemon's heartbeat says it is
    /// still starting up. Payload is its own description of where it's got to.
    /// Emitted each time we extend the window, so a long startup reports
    /// progress rather than sitting silent.
    DaemonStarting(String),
}

/// Adaptive sleep duration based on how long we've been waiting.
fn poll_interval(elapsed: Duration) -> Duration {
    if elapsed < Duration::from_secs(30) {
        Duration::from_millis(500)
    } else if elapsed < Duration::from_secs(5 * 60) {
        Duration::from_secs(1)
    } else {
        Duration::from_secs(2)
    }
}

/// Poll `designSystems:getMetaBySlug` until the row reaches a terminal
/// state or the timeout fires. See module docs for cadence + state
/// machine details.
pub async fn wait_for_live_build(
    client: &BackendHttpClient,
    workspace_id: &str,
    slug: &str,
    config: WaitConfig,
    mut on_event: impl FnMut(WaitEvent<'_>),
) -> Result<LiveBuildOutcome> {
    let start = Instant::now();
    // A second clock, for the pre-build window only. It restarts each time the
    // daemon's heartbeat says it is still coming up; `start` never does, so the
    // outer `--timeout` still terminates a wait no matter what the daemon
    // claims about itself.
    let mut waiting_since = Instant::now();

    // Initial fetch establishes the baseline for foreign-publish
    // detection (`publishedAt` at start of wait). NotFound here is a
    // hard exit, since we would never converge.
    let initial = match client
        .get_design_system_meta_by_slug(workspace_id, slug)
        .await?
    {
        Some(m) => m,
        None => return Ok(LiveBuildOutcome::NotFound),
    };
    let initial_published_at = initial.published_at;
    let initial_attempt_id = initial.last_build.as_ref().map(|lb| lb.attempt_id.clone());
    // For active-trigger waits (`design-system add --wait` / `design-system rebuild --wait`),
    // the caller just bumped the entry-file mtime. The previous build's
    // terminal state still sits on the row, and exiting on it would
    // misreport the prior build's outcome as the new one. Capture its
    // attemptId so we know to wait for a fresh build to land.
    let baseline_attempt_id: Option<String> = if config.expect_local_build {
        initial.last_build.as_ref().map(|lb| lb.attempt_id.clone())
    } else {
        None
    };

    // Track which build attempt is "ours", defined as the first attempt
    // we observed in `building`. Foreign publishes (which don't write
    // `lastBuild` from this CLI's standpoint) are detected when
    // `publishedAt` bumps without our `attempt_id` reaching terminal-ok.
    let mut our_attempt_id: Option<String> = None;
    let mut last_phase: Option<String> = None;
    let mut waiting_announced = false;

    // Early-exit on already-terminal initial observation. Important for
    // `design-system status` against a settled row (no save needed to get an
    // answer). Skipped for active-trigger waits, where the prior
    // terminal state is exactly what we must not report as ours.
    if let Some(lb) = &initial.last_build {
        let is_baseline = baseline_attempt_id.as_deref() == Some(lb.attempt_id.as_str());
        match (lb.status.as_str(), is_baseline) {
            ("ok", false) => {
                on_event(WaitEvent::TerminalOk(lb));
                return Ok(LiveBuildOutcome::Ok(lb.clone()));
            }
            ("failed", false) => {
                on_event(WaitEvent::TerminalFailed(lb));
                return Ok(LiveBuildOutcome::Failed(lb.clone()));
            }
            ("building", _) if !is_baseline => {
                our_attempt_id = Some(lb.attempt_id.clone());
                last_phase = Some(lb.phase.clone());
                on_event(WaitEvent::Phase(&lb.phase));
            }
            _ => {
                // Either we're staring at the previous build's terminal
                // state (active trigger), in which case we wait for the
                // new attempt to land, or we're in `building` on the same
                // attempt the caller-trigger should supersede.
            }
        }
    }

    loop {
        let elapsed = start.elapsed();

        // Outer timeout.
        if let Some(timeout) = config.timeout {
            if elapsed >= timeout {
                return Ok(LiveBuildOutcome::Timeout);
            }
        }

        tokio::time::sleep(poll_interval(elapsed)).await;

        let meta = match client
            .get_design_system_meta_by_slug(workspace_id, slug)
            .await?
        {
            Some(m) => m,
            None => return Ok(LiveBuildOutcome::NotFound),
        };

        // Foreign-publish: `publishedBundle.publishedAt` bumped without
        // our attemptId being the one to reach ok. Catches CI publishes
        // racing a local `design-system rebuild --wait`.
        if foreign_publish_detected(
            &meta,
            initial_published_at,
            our_attempt_id.as_deref(),
            initial_attempt_id.as_deref(),
        ) {
            on_event(WaitEvent::ForeignPublish);
            return Ok(LiveBuildOutcome::ForeignPublish {
                published_at: meta.published_at.unwrap_or(0.0),
                publisher_kind: meta.publisher_kind.clone(),
            });
        }

        // Treat a `lastBuild` row whose attemptId matches the active
        // trigger's baseline as "still waiting": the prior build's
        // terminal state isn't ours to report. Falls through to the
        // same waiting-for-daemon timer the `None` branch uses.
        let observed_new = match &meta.last_build {
            Some(lb)
                if baseline_attempt_id.as_deref() != Some(lb.attempt_id.as_str()) =>
            {
                Some(lb)
            }
            _ => None,
        };

        match observed_new {
            None => {
                // Daemon hasn't recorded a new build start yet (either
                // `lastBuild` is null or still at the baseline attempt).
                // Announce once, then enforce the early-bail for
                // active triggers.
                if !waiting_announced && waiting_since.elapsed() > Duration::from_secs(1) {
                    on_event(WaitEvent::WaitingForDaemon);
                    waiting_announced = true;
                }
                if config.expect_local_build
                    && waiting_since.elapsed() >= config.waiting_to_start_timeout
                {
                    // Before giving up, ask the daemon what it's doing. A tray
                    // that has just launched is materialising projects and is
                    // not yet listening. The caller is then waiting on
                    // something real, and should be told that rather than that
                    // no build ever started (issue #265).
                    if let Some(phase) = daemon_startup_phase() {
                        if !phase.services_builds() {
                            on_event(WaitEvent::DaemonStarting(phase.describe()));
                            // Backend stays authoritative; this only buys the
                            // startup one more window. `start` is untouched, so
                            // `--timeout` still ends the wait either way.
                            waiting_since = Instant::now();
                            waiting_announced = false;
                            tokio::time::sleep(poll_interval(start.elapsed())).await;
                            continue;
                        }
                    }
                    return Ok(LiveBuildOutcome::WaitingForDaemonTimeout);
                }
            }
            Some(lb) => {
                // New attempt id (build A finished, build B started, or
                // first observation period): reset the phase tracker.
                let attempt_changed =
                    our_attempt_id.as_deref() != Some(lb.attempt_id.as_str());
                if attempt_changed {
                    our_attempt_id = Some(lb.attempt_id.clone());
                    last_phase = None;
                }

                if last_phase.as_deref() != Some(lb.phase.as_str()) {
                    on_event(WaitEvent::Phase(&lb.phase));
                    last_phase = Some(lb.phase.clone());
                }

                match lb.status.as_str() {
                    "building" => continue,
                    "ok" => {
                        on_event(WaitEvent::TerminalOk(lb));
                        return Ok(LiveBuildOutcome::Ok(lb.clone()));
                    }
                    "failed" => {
                        on_event(WaitEvent::TerminalFailed(lb));
                        return Ok(LiveBuildOutcome::Failed(lb.clone()));
                    }
                    _ => continue,
                }
            }
        }
    }
}

fn foreign_publish_detected(
    meta: &DesignSystemMetaSlim,
    initial_published_at: Option<f64>,
    our_attempt_id: Option<&str>,
    initial_attempt_id: Option<&str>,
) -> bool {
    let now = match meta.published_at {
        Some(v) => v,
        None => return false,
    };
    let advanced = match initial_published_at {
        Some(prev) => now > prev,
        // No prior publish observed, so any publish-at value is an advance.
        None => true,
    };
    if !advanced {
        return false;
    }
    // Match by attemptId, not by `status == "ok"`. The daemon's
    // `publish_build_status(Ok)` write lands after `publishLiveBundle`
    // rotates `publishedBundle.publishedAt`, so there's a brief window
    // where `publishedAt` has moved and `lastBuild.status` is still
    // `'building'`. Treating that as a foreign publish made exit 4 fire
    // on every happy-path import (2026-05 smoke-test regression). The
    // wait loop's outer match on `lb.status` picks up the terminal
    // status on the very next poll.
    if let (Some(our_id), Some(lb)) = (our_attempt_id, &meta.last_build) {
        if lb.attempt_id == our_id {
            return false;
        }
    }
    // A publish from elsewhere, such as CI, records no build here. A build
    // recorded since the wait began is this computer's: a save during the
    // first build starts a second one, which publishes in its turn. The loop
    // follows that build to its result.
    if let Some(lb) = &meta.last_build {
        if Some(lb.attempt_id.as_str()) != initial_attempt_id {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod foreign_publish_tests {
    use super::*;

    fn meta(published_at: f64, attempt: Option<&str>) -> DesignSystemMetaSlim {
        DesignSystemMetaSlim {
            id: "ds1".into(),
            slug: "acme".into(),
            last_build: attempt.map(|id| LastBuild {
                attempt_id: id.into(),
                started_at_ms: 0.0,
                phase: "publish".into(),
                status: "building".into(),
                completed_at_ms: None,
                error: None,
                publisher_kind: Some("desktop".into()),
            }),
            published_at: Some(published_at),
            publisher_kind: Some("desktop".into()),
            warnings: Vec::new(),
        }
    }

    #[test]
    fn a_second_build_from_this_computer_is_not_foreign() {
        // The wait saw build a1. A save started a2, which published.
        assert!(!foreign_publish_detected(&meta(2.0, Some("a2")), Some(1.0), Some("a1"), Some("a0")));
        // It never saw a build at all, and a2 published.
        assert!(!foreign_publish_detected(&meta(2.0, Some("a2")), Some(1.0), None, None));
    }

    #[test]
    fn a_publish_with_no_build_recorded_here_is_foreign() {
        // CI published while the record still shows the build from before the wait.
        assert!(foreign_publish_detected(&meta(2.0, Some("a0")), Some(1.0), None, Some("a0")));
        assert!(foreign_publish_detected(&meta(2.0, None), Some(1.0), None, None));
    }

    #[test]
    fn no_new_publish_is_never_foreign() {
        assert!(!foreign_publish_detected(&meta(1.0, Some("a0")), Some(1.0), None, Some("a0")));
    }
}

// ===================================================================
// Project state-render wait
// ===================================================================

/// Terminal verdict for `statecraft project errors --wait`. It parallels
/// [`LiveBuildOutcome`], but the predicate differs: a state is "ok" when no
/// errors are present, "failed" when parseError or runtimeError lands. There
/// is no `NotFound` variant, because the CLI resolves the project ref via
/// `resolve_project_summary` before entering the wait loop, so reaching wait
/// implies the project exists.
#[derive(Debug, Clone)]
pub enum ProjectRenderOutcome {
    /// Every observed state is currently clean (no parse or runtime
    /// error). When a `state_filter` was supplied, this means the filtered
    /// state is clean.
    Ok,
    /// At least one observed state has an error. Payload carries the
    /// first offending row so the CLI can surface its details.
    Failed(ProjectRenderFailure),
    Timeout,
}

#[derive(Debug, Clone)]
pub struct ProjectRenderFailure {
    pub state_id: String,
    pub parse_error: Option<String>,
    pub runtime_error: Option<StateRenderRuntimeError>,
}

pub enum ProjectWaitEvent {
    WaitingForFreshSignal,
}

/// Poll `stateRenderStatus:listForProject` until a state-row that
/// wasn't present at start reports its verdict (new row, or existing
/// row whose `reportedAt` advanced past baseline). Snapshot-style
/// callers should use the non-wait code path. `--wait` means "block
/// until a fresh report arrives", so an already-settled state is
/// treated as baseline and waited past.
///
/// `state_filter` is a state ID, because rows are keyed by state ID. The
/// caller turns a slug or name into an ID first.
pub async fn wait_for_project_render(
    client: &BackendHttpClient,
    project_id: &str,
    state_filter: Option<&str>,
    config: WaitConfig,
    mut on_event: impl FnMut(ProjectWaitEvent),
) -> Result<ProjectRenderOutcome> {
    use std::collections::HashMap;

    let start = Instant::now();
    let timeout = config.timeout;
    let mut waiting_announced = false;

    // Baselines: per-state `reportedAt` snapshot from before the wait
    // started. A row is "fresh" when its `reportedAt` advances past
    // its baseline (or it appears for a state that had no baseline).
    // A state whose baseline existed but no longer has a row has gone
    // clean, and counts as fresh too (the daemon's `report` mutation
    // deletes the row when both error slots clear).
    let initial: StateRenderStatusList = client
        .list_state_render_status_for_project(project_id, None)
        .await?;
    let baselines: HashMap<String, f64> = initial
        .rows
        .iter()
        .filter(|r| state_filter.is_none_or(|s| r.state_id == s))
        .map(|r| (r.state_id.clone(), r.reported_at))
        .collect();

    loop {
        let elapsed = start.elapsed();
        if let Some(t) = timeout {
            if elapsed >= t {
                return Ok(ProjectRenderOutcome::Timeout);
            }
        }

        let list: StateRenderStatusList = client
            .list_state_render_status_for_project(project_id, None)
            .await?;

        // Fresh rows: new since baseline, or `reportedAt` advanced.
        let mut fresh_rows: Vec<&_> = list
            .rows
            .iter()
            .filter(|r| state_filter.is_none_or(|s| r.state_id == s))
            .filter(|r| {
                baselines
                    .get(&r.state_id)
                    .map_or(true, |&prev| r.reported_at > prev)
            })
            .collect();

        // "Cleared" states: had a baseline but no longer have a row.
        // The daemon's `report` deletes the row when both error slots
        // are empty, so we treat that as a fresh OK signal (the state
        // went from some error to clean).
        let cleared: Vec<&String> = baselines
            .keys()
            .filter(|sid| {
                state_filter.is_none_or(|s| s == sid.as_str())
                    && !list.rows.iter().any(|r| &r.state_id == *sid)
            })
            .collect();

        // First fresh failure (parse or runtime) → exit 1 with payload.
        if let Some(row) = fresh_rows
            .iter()
            .find(|r| r.parse_error.is_some() || r.runtime_error.is_some())
        {
            let failure = ProjectRenderFailure {
                state_id: row.state_id.clone(),
                parse_error: row.parse_error.as_ref().map(|e| e.message.clone()),
                runtime_error: row.runtime_error.clone(),
            };
            return Ok(ProjectRenderOutcome::Failed(failure));
        }

        // Any fresh row without errors, or any cleared state → clean.
        fresh_rows.retain(|r| r.parse_error.is_none() && r.runtime_error.is_none());
        if !fresh_rows.is_empty() || !cleared.is_empty() {
            return Ok(ProjectRenderOutcome::Ok);
        }

        if !waiting_announced && elapsed > Duration::from_secs(1) {
            on_event(ProjectWaitEvent::WaitingForFreshSignal);
            waiting_announced = true;
        }
        if config.expect_local_build && elapsed >= config.waiting_to_start_timeout {
            return Ok(ProjectRenderOutcome::Timeout);
        }

        tokio::time::sleep(poll_interval(elapsed)).await;
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_explicit_timeout_governs_the_pre_build_wait_too() {
        // Issue #265: `waiting_to_start_timeout` was hardcoded at 60s in both
        // constructors, so `--timeout 0` ("forever") gave up after a minute
        // and reported "the daemon never started a build", which on a
        // just-launched daemon was false.
        let forever = Duration::from_secs(60 * 60 * 24 * 365);
        let cfg = WaitConfig::for_active_trigger(Some(forever));
        assert_eq!(cfg.waiting_to_start_timeout, forever);

        let five_min = Duration::from_secs(300);
        let cfg = WaitConfig::for_active_trigger(Some(five_min));
        assert_eq!(
            cfg.waiting_to_start_timeout, five_min,
            "there is no reading of `--timeout 300` that also means \
             `but give up after 60s`",
        );
    }

    #[test]
    fn without_a_flag_the_sixty_second_bail_still_stands() {
        // The paired negative. The early bail turns "no daemon is running at
        // all" into an answer instead of a 15-minute hang, so the default must
        // not drift up with this change.
        let cfg = WaitConfig::for_active_trigger(None);
        assert_eq!(cfg.waiting_to_start_timeout, DEFAULT_WAITING_TO_START);
        assert_eq!(cfg.timeout, Some(Duration::from_secs(15 * 60)));

        let cfg = WaitConfig::for_passive_status(None);
        assert_eq!(cfg.waiting_to_start_timeout, DEFAULT_WAITING_TO_START);
        assert!(
            !cfg.expect_local_build,
            "`design-system status --wait` never bails on the pre-build window anyway",
        );
    }
}
