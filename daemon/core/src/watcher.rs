//! Single-stream folder watcher for the whole sync root (#189).
//!
//! Earlier this was one watcher per project — one `RecommendedWatcher`, which
//! on macOS is one `FSEventStream` plus one dedicated `CFRunLoop` thread. With
//! dozens of projects that meant dozens of kernel event streams in one process,
//! and macOS starves per-stream event delivery at that count — the watcher went
//! silently deaf under load and recreating an individual stream couldn't fix
//! aggregate pressure. Scale-grade sync apps (Dropbox, Spotlight) instead watch
//! one recursive stream over the whole folder and route internally; FSEvents is
//! designed for exactly that (the practical ceiling is ~4096 *paths*, not
//! files). Since every project lives under one sync root, one recursive
//! [`RootWatcher`] now covers them all and routes each event to the engine
//! whose `project_folder` is the longest matching prefix.
//!
//! Still paired with a canary-based liveness loop as a backstop: it touches a
//! dotfile at the root and, if the watcher fails to deliver the event, forces a
//! rescan of every routed engine (the correctness net) and rebuilds the
//! debouncer in place. With a single stream this should rarely fire. The sync
//! engine's periodic disk rescan remains the ultimate correctness backstop.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use notify::{RecommendedWatcher, RecursiveMode, Watcher as _};
use notify_debouncer_full::{new_debouncer, DebouncedEvent, Debouncer, FileIdMap};
use tokio::time::sleep;
use tracing::{debug, error, info, warn};

use crate::locks::lock_recover;
use crate::serializer::{
    apply_meta_from_disk, apply_state_code_from_disk, apply_states_order_from_disk,
    apply_sticky_notes_from_disk, apply_transitions_from_disk,
};
use crate::sync_engine::SyncEngine;

type SharedDebouncer = Arc<Mutex<Debouncer<RecommendedWatcher, FileIdMap>>>;

/// Live map from a project's sync folder to its engine, shared between the tray
/// (which inserts/removes entries as projects are added/removed) and the
/// [`RootWatcher`] callback (which reads it to route events). A `std::Mutex`
/// because the watcher callback is synchronous; locks are held only briefly.
pub type EngineRoutes = Arc<Mutex<HashMap<PathBuf, Arc<SyncEngine>>>>;

/// How often the liveness loop probes the watcher with a canary write.
///
/// Public so supervisors derive their staleness grace from it rather than
/// hardcoding a number that silently stops matching if this changes.
pub const CANARY_INTERVAL: Duration = Duration::from_secs(30);
/// How long to wait for the canary's filesystem event before declaring the
/// watcher deaf and rebuilding it.
const CANARY_TIMEOUT: Duration = Duration::from_secs(3);
/// Dotfile the liveness loop touches to prove the watcher still delivers
/// events. A dotfile so `handle_path` ignores it for sync and
/// `write_ydoc_to_folder` never scans it — it exists purely to generate an
/// event the watcher callback can observe.
const CANARY_FILE: &str = ".statecraft-watch-canary";

/// A point-in-time read of a [`RootWatcher`]'s health, cheap enough to take on
/// every supervisor tick (four relaxed atomic loads and a clone).
///
/// Exists because the tray used to have no way to ask this question at all: it
/// started a watcher `if root_watcher.is_none()` and never looked again, so a
/// watcher that was alive but deaf, dead, or pointed at a stale sync root was
/// never replaced — and the menu bar still read "Synced".
#[derive(Debug, Clone)]
pub struct WatcherHealth {
    /// False once the liveness task has ended. The loop is infinite, so the
    /// only way it finishes is a panic or an explicit abort.
    pub alive: bool,
    /// The sync root this watcher was started over.
    pub root: PathBuf,
    /// Since the debouncer callback last ran, for *any* reason. A healthy
    /// watcher never exceeds ~`CANARY_INTERVAL + CANARY_TIMEOUT`, because the
    /// canary's own event refreshes it.
    pub last_event_age: Duration,
    /// Panics contained by [`guard_panic`] over this watcher's lifetime.
    /// Non-zero means something is repeatedly exploding on a real file.
    pub panics: u64,
    /// The canary can't be written (sync root missing, read-only, disk full),
    /// so `last_event_age` proves nothing and must not be read as a stall.
    pub canary_failing: bool,
}

/// Why a watcher must be torn down and rebuilt, or `None` if it's fine.
///
/// Pure and total so the decision can be unit-tested without a filesystem, and
/// shared verbatim between the tray's supervisor and the CLI daemon's.
///
/// `grace` should be a multiple of [`CANARY_INTERVAL`] — see `STALL_GRACE` at
/// the call sites.
pub fn needs_restart(
    health: Option<&WatcherHealth>,
    desired_root: &Path,
    grace: Duration,
) -> Option<&'static str> {
    let Some(h) = health else {
        return Some("not started");
    };
    if !h.alive {
        return Some("liveness task died");
    }
    if h.root != desired_root {
        return Some("watching a stale sync root");
    }
    // Deliberately last, and gated: when the canary can't be written the age is
    // meaningless and climbs forever. Restarting on it would mean an infinite
    // rebuild storm against a folder that isn't there — a different condition,
    // which the caller reports as "sync folder is missing" instead.
    if !h.canary_failing && h.last_event_age > grace {
        return Some("stalled");
    }
    None
}

pub struct RootWatcher {
    /// Held behind `Arc<Mutex>` so the liveness loop can swap in a fresh
    /// debouncer on stall recovery while this struct keeps the canonical handle.
    _debouncer: SharedDebouncer,
    /// Aborted on drop. A bare `JoinHandle` only *detaches* the task in tokio,
    /// so we abort explicitly — otherwise the loop would keep writing the
    /// canary after the watcher is meant to be torn down.
    liveness: tokio::task::JoinHandle<()>,
    /// What this watcher is watching. Lets a supervisor notice the sync folder
    /// changed underneath it without threading the root separately.
    sync_root: PathBuf,
    last_event_at: Arc<AtomicU64>,
    panics: Arc<AtomicU64>,
    /// Consecutive failed canary writes; reset on the first success.
    canary_failures: Arc<AtomicU64>,
}

impl Drop for RootWatcher {
    fn drop(&mut self) {
        self.liveness.abort();
    }
}

impl RootWatcher {
    /// Watch `sync_root` recursively with a single FSEvents stream, routing each
    /// event to the engine in `routes` whose `project_folder` is the longest
    /// prefix of the event path. `routes` is owned by the caller (the tray) and
    /// mutated as projects come and go — the OS watch never changes.
    pub fn start(sync_root: PathBuf, routes: EngineRoutes) -> Result<Self> {
        let last_event_at = Arc::new(AtomicU64::new(now_ms()));
        let panics = Arc::new(AtomicU64::new(0));
        let canary_failures = Arc::new(AtomicU64::new(0));

        let mut debouncer = build_debouncer(
            Arc::clone(&routes),
            Arc::clone(&last_event_at),
            Arc::clone(&panics),
        )?;
        watch_folder(&mut debouncer, &sync_root)?;
        let shared: SharedDebouncer = Arc::new(Mutex::new(debouncer));

        let liveness = tokio::spawn(liveness_loop(
            routes,
            Arc::clone(&shared),
            Arc::clone(&last_event_at),
            Arc::clone(&panics),
            Arc::clone(&canary_failures),
            sync_root.clone(),
        ));

        Ok(Self {
            _debouncer: shared,
            liveness,
            sync_root,
            last_event_at,
            panics,
            canary_failures,
        })
    }

    /// The sync root this watcher was started over.
    pub fn root(&self) -> &Path {
        &self.sync_root
    }

    /// Whether the liveness loop is still running. It loops forever, so a
    /// finished task means it panicked — which used to be invisible, since the
    /// `JoinHandle` is never awaited and tokio swallows the panic into it.
    pub fn is_alive(&self) -> bool {
        !self.liveness.is_finished()
    }

    /// How long since the debouncer callback last ran.
    pub fn last_event_age(&self) -> Duration {
        Duration::from_millis(now_ms().saturating_sub(self.last_event_at.load(Ordering::Relaxed)))
    }

    pub fn health(&self) -> WatcherHealth {
        WatcherHealth {
            alive: self.is_alive(),
            root: self.sync_root.clone(),
            last_event_age: self.last_event_age(),
            panics: self.panics.load(Ordering::Relaxed),
            canary_failing: self.canary_failures.load(Ordering::Relaxed) > 0,
        }
    }

    /// Kill the liveness loop, so tests can assert the supervisor notices.
    #[cfg(test)]
    fn abort_liveness_for_test(&self) {
        self.liveness.abort();
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Run `f`, containing any panic. Returns whether a panic was caught.
///
/// The watcher callback runs on the debouncer library's own OS thread, and a
/// panic there unwinds out of the thread and kills it silently. The `Debouncer`
/// handle stays alive, so nothing upstream can tell that events have stopped
/// being delivered. Containing panics per unit of work turns "sync is dead until
/// relaunch" into "one file failed, was logged, and was repaired".
///
/// `AssertUnwindSafe` is a deliberate judgement: everything shared across this
/// boundary is behind a `Mutex`, and `locks::lock_recover` makes a poisoned one
/// usable again, so the trade is possibly observing a torn value (repaired by a
/// rescan) against sync stopping permanently.
///
/// `panic_log`'s hook has already logged the payload, location and backtrace by
/// the time this returns; the message here supplies the context the hook cannot
/// know.
fn guard_panic(panics: &AtomicU64, what: &str, f: impl FnOnce()) -> bool {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(()) => false,
        Err(_) => {
            panics.fetch_add(1, Ordering::Relaxed);
            error!("[watcher] panic handling {what} — contained, watcher still alive");
            true
        }
    }
}

/// Build a debouncer wired to the routing map. The callback bumps
/// `last_event_at` on every delivery — before any filtering — so the liveness
/// loop can tell the watcher thread is still alive even when the only events
/// are ignored dotfiles (the canary). Shared by initial start and stall-recovery
/// recreation.
fn build_debouncer(
    routes: EngineRoutes,
    last_event_at: Arc<AtomicU64>,
    panics: Arc<AtomicU64>,
) -> Result<Debouncer<RecommendedWatcher, FileIdMap>> {
    new_debouncer(
        Duration::from_millis(150),
        None,
        move |res: Result<Vec<DebouncedEvent>, Vec<notify::Error>>| {
            // Any delivery — even an error batch or an ignored dotfile — proves
            // the watcher is still alive. Record it before inspecting payload.
            last_event_at.store(now_ms(), Ordering::Relaxed);
            let events = match res {
                Ok(e) => e,
                Err(errs) => {
                    for err in errs {
                        warn!("watcher error: {err}");
                    }
                    return;
                }
            };
            for ev in &events {
                // FSEvents told us it dropped events (kernel/user buffer
                // overflow, or a must-scan-subdirs flag). We can't know *which*
                // changes were lost, so fall back to a full rescan of every
                // routed engine — the single-stream belt's suspenders (#189).
                if ev.need_rescan() {
                    warn!("[watcher] FSEvents signalled dropped events — rescanning all projects");
                    // Snapshot the engines, then drop the lock before the disk
                    // work so routing/reconcile aren't blocked during the rescan.
                    let engines: Vec<Arc<SyncEngine>> =
                        lock_recover(&routes).values().cloned().collect();
                    for engine in engines {
                        let id = engine.project_id.clone();
                        guard_panic(&panics, &format!("rescan of {id}"), || {
                            engine.rescan_disk()
                        });
                    }
                    continue;
                }
                for path in &ev.paths {
                    // Resolve the owning project by longest-prefix match. Events
                    // outside any project folder (DS folders, _archived/, the
                    // sync-root canary, AGENTS.md) resolve to None and are
                    // ignored.
                    let engine = {
                        let map = lock_recover(&routes);
                        longest_prefix(map.keys(), path).and_then(|f| map.get(f).cloned())
                    };
                    let Some(engine) = engine else { continue };
                    // Per *path*, not per batch: one poisonous file in project A
                    // must not stop project B's events that arrived in the same
                    // delivery. Before this, a panic anywhere under `handle_path`
                    // killed the debouncer's thread outright — the `Debouncer`
                    // struct stayed alive, so nothing noticed, and file sync was
                    // dead for every project until the app was relaunched.
                    let label = format!("{} (project {})", path.display(), engine.project_id);
                    let recovered = guard_panic(&panics, &label, || {
                        if let Err(err) = handle_path(&engine, path) {
                            warn!("watcher handle error on {}: {err:#}", path.display());
                        }
                    });
                    if recovered {
                        // yrs commits on `TransactionMut::drop`, so a panic partway
                        // through `apply_text_diff` can leave a half-applied edit in
                        // the doc. Disk is authoritative for source, so re-reading it
                        // is the repair.
                        guard_panic(&panics, "post-panic rescan", || engine.rescan_disk());
                    }
                }
            }
        },
    )
    .context("creating debouncer")
}

/// The registered project folder that is the deepest ancestor of `path`, or
/// `None` when `path` lies outside every project folder. Longest prefix wins, so
/// a nested project would resolve to the inner one. Pure and unit-tested; the
/// routing callback wraps it to fetch the engine.
fn longest_prefix<'a, I>(folders: I, path: &Path) -> Option<&'a PathBuf>
where
    I: Iterator<Item = &'a PathBuf>,
{
    let mut best: Option<&PathBuf> = None;
    for folder in folders {
        if path.starts_with(folder) {
            let deeper = best
                .map(|b| folder.components().count() > b.components().count())
                .unwrap_or(true);
            if deeper {
                best = Some(folder);
            }
        }
    }
    best
}

fn watch_folder(
    debouncer: &mut Debouncer<RecommendedWatcher, FileIdMap>,
    folder: &Path,
) -> Result<()> {
    debouncer
        .watcher()
        .watch(folder, RecursiveMode::Recursive)
        .with_context(|| format!("watching {}", folder.display()))
}

/// Periodically prove the watcher still delivers events; on a stall, force a
/// rescan of every routed engine (correctness) and rebuild the debouncer in
/// place (low-latency recovery).
///
/// Structured so the two `sleep`s stay at the top level and every fallible step
/// happens inside [`recover_stalled`], which is contained by `catch_unwind`.
/// This loop is the *only* in-process recovery mechanism, and it used to die
/// permanently and silently from a poisoned-mutex `unwrap` — its `JoinHandle`
/// is never awaited, so tokio swallowed the panic whole and the watcher was
/// left with no supervision at all.
async fn liveness_loop(
    routes: EngineRoutes,
    debouncer: SharedDebouncer,
    last_event_at: Arc<AtomicU64>,
    panics: Arc<AtomicU64>,
    canary_failures: Arc<AtomicU64>,
    sync_root: PathBuf,
) {
    let canary = sync_root.join(CANARY_FILE);
    loop {
        sleep(CANARY_INTERVAL).await;
        let before = last_event_at.load(Ordering::Relaxed);
        // Touch the canary to generate a filesystem event.
        if let Err(err) = std::fs::write(&canary, now_ms().to_string().as_bytes()) {
            // This used to be a bare `continue`, which ALSO skipped the stall
            // check below — so a vanished or read-only sync root disabled the
            // entire liveness net without a single log line. Record it instead:
            // supervisors read `canary_failing` to tell "the folder is gone"
            // (don't restart, tell the user) from "the watcher is deaf"
            // (restart it).
            let n = canary_failures.fetch_add(1, Ordering::Relaxed) + 1;
            warn!(
                "[watcher] canary write to {} failed ({n} in a row): {err} — \
                 cannot probe the watcher this cycle",
                canary.display(),
            );
            continue;
        }
        canary_failures.store(0, Ordering::Relaxed);
        sleep(CANARY_TIMEOUT).await;
        if last_event_at.load(Ordering::Relaxed) != before {
            // Watcher delivered the canary event — healthy.
            continue;
        }
        warn!(
            "[watcher] canary produced no event within {}s — root watcher appears stalled, \
             rescanning all projects and recreating ({})",
            CANARY_TIMEOUT.as_secs(),
            sync_root.display(),
        );
        let recovered = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            recover_stalled(&routes, &debouncer, &last_event_at, &panics, &sync_root)
        }));
        if recovered.is_err() {
            panics.fetch_add(1, Ordering::Relaxed);
            error!(
                "[watcher] liveness recovery panicked for {} — contained, the loop continues",
                sync_root.display(),
            );
        }
    }
}

/// Rescan every routed project, then rebuild the FSEvents stream.
///
/// Split out of [`liveness_loop`] so the whole fallible body sits behind one
/// `catch_unwind`, and so it holds no `await` points, since the debouncer swap
/// must not straddle one.
fn recover_stalled(
    routes: &EngineRoutes,
    debouncer: &SharedDebouncer,
    last_event_at: &Arc<AtomicU64>,
    panics: &Arc<AtomicU64>,
    sync_root: &Path,
) {
    // Correctness first: a deaf watcher means we may have missed edits and
    // deletes for *every* project under the root. Rescan reads disk directly
    // (no FSEvents), so it works even while the stream is deaf. Snapshot under
    // the lock, then rescan without holding it.
    let engines: Vec<Arc<SyncEngine>> = lock_recover(routes).values().cloned().collect();
    for engine in engines {
        engine.rescan_disk();
    }
    // Then try to restore low-latency syncing by rebuilding the stream.
    match build_debouncer(
        Arc::clone(routes),
        Arc::clone(last_event_at),
        Arc::clone(panics),
    ) {
        Ok(mut fresh) => {
            if let Err(err) = watch_folder(&mut fresh, sync_root) {
                warn!(
                    "[watcher] re-watch after stall failed for {}: {err:#}",
                    sync_root.display()
                );
                return;
            }
            // Swap the fresh debouncer in; the old one drops here, stopping
            // its (dead) thread.
            *lock_recover(debouncer) = fresh;
            // Count the recreate as a fresh heartbeat so the next probe
            // measures the new watcher rather than re-firing immediately.
            last_event_at.store(now_ms(), Ordering::Relaxed);
            info!(
                "[watcher] recreated root watcher for {}",
                sync_root.display()
            );
        }
        Err(err) => {
            warn!(
                "[watcher] rebuilding root watcher failed for {}: {err:#}",
                sync_root.display()
            );
        }
    }
}

/// Deliberately panic on a path whose filename contains
/// `$STATECRAFT_PANIC_ON_WATCH`.
///
/// The real trigger for a watcher-thread panic is rare and unknown, so the
/// containment in [`guard_panic`] can't be verified by waiting for one. An
/// environment variable rather than a cargo feature because the thing that
/// needs testing is the shipped `.app` — a feature-gated build isn't the
/// binary the user runs. (`open` won't pass env; launch
/// `Statecraft.app/Contents/MacOS/statecraft-tray` directly.)
///
/// Costs one `env::var_os` per event when unset.
fn maybe_inject_panic(path: &Path) {
    let Some(needle) = std::env::var_os("STATECRAFT_PANIC_ON_WATCH") else {
        return;
    };
    let needle = needle.to_string_lossy().to_string();
    if needle.is_empty() {
        return;
    }
    if path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.contains(&needle))
    {
        panic!(
            "STATECRAFT_PANIC_ON_WATCH fault injection on {}",
            path.display()
        );
    }
}

fn handle_path(engine: &SyncEngine, path: &Path) -> Result<()> {
    maybe_inject_panic(path);
    // Skip .tmp / dotfiles.
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        if name.starts_with('.') || name.ends_with(".tmp") {
            return Ok(());
        }
    }
    tracing::debug!("[watcher] event: {}", path.display());
    // Self-echo suppression: ignore paths we just wrote.
    if engine.is_suppressed(path) {
        tracing::debug!("[watcher] suppressed (self-echo): {}", path.display());
        return Ok(());
    }
    tracing::debug!("[watcher] dispatching: {}", path.display());
    let rel = match path.strip_prefix(&engine.project_folder) {
        Ok(r) => r,
        Err(_) => return Ok(()),
    };
    let components: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect();
    if components.is_empty() {
        return Ok(());
    }
    match components.as_slice() {
        [one] if one == "project.json" => {
            apply_meta_from_disk(&engine.doc, &engine.project_folder)?;
        }
        [one] if one == "transitions.json" => {
            apply_transitions_from_disk(&engine.doc, &engine.project_folder)?;
        }
        [one] if one == "stickyNotes.json" => {
            apply_sticky_notes_from_disk(&engine.doc, &engine.project_folder)?;
        }
        [dir, file] if dir == "states" && file == "_order.json" => {
            apply_states_order_from_disk(&engine.doc, &engine.project_folder)?;
        }
        [dir, file] if dir == "states" && (file.ends_with(".jsx") || file.ends_with(".vue")) => {
            let slug = file
                .trim_end_matches(".jsx")
                .trim_end_matches(".vue")
                .to_string();
            apply_state_code_from_disk(&engine.doc, &engine.project_folder, &slug)?;
        }
        _ => {
            debug!("watcher: ignoring {}", rel.display());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn health(root: &str) -> WatcherHealth {
        WatcherHealth {
            alive: true,
            root: PathBuf::from(root),
            last_event_age: Duration::from_secs(1),
            panics: 0,
            canary_failing: false,
        }
    }

    const GRACE: Duration = Duration::from_secs(90);

    #[test]
    fn needs_restart_when_there_is_no_watcher() {
        assert_eq!(
            needs_restart(None, Path::new("/sync"), GRACE),
            Some("not started"),
        );
    }

    #[test]
    fn healthy_watcher_is_left_alone() {
        assert_eq!(needs_restart(Some(&health("/sync")), Path::new("/sync"), GRACE), None);
    }

    /// The liveness loop is infinite, so a finished task means it panicked.
    /// Nothing used to notice: the tray's only restart trigger was
    /// `root_watcher.is_none()`, which never became true again.
    #[test]
    fn dead_liveness_task_forces_a_restart() {
        let mut h = health("/sync");
        h.alive = false;
        assert_eq!(
            needs_restart(Some(&h), Path::new("/sync"), GRACE),
            Some("liveness task died"),
        );
    }

    /// Today's incident: the CLI rewrote the sync folder, the tray kept
    /// watching the old root for 94 minutes, and nothing could tell.
    #[test]
    fn stale_sync_root_forces_a_restart() {
        assert_eq!(
            needs_restart(Some(&health("/old-root")), Path::new("/new-root"), GRACE),
            Some("watching a stale sync root"),
        );
    }

    #[test]
    fn stalled_watcher_forces_a_restart() {
        let mut h = health("/sync");
        h.last_event_age = GRACE + Duration::from_secs(1);
        assert_eq!(
            needs_restart(Some(&h), Path::new("/sync"), GRACE),
            Some("stalled"),
        );
    }

    /// The restart-storm guard. When the canary can't be written the age is
    /// meaningless and grows without bound; restarting on it would rebuild the
    /// watcher every tick forever against a folder that isn't there.
    #[test]
    fn a_failing_canary_is_not_a_stall() {
        let mut h = health("/sync");
        h.last_event_age = GRACE * 100;
        h.canary_failing = true;
        assert_eq!(needs_restart(Some(&h), Path::new("/sync"), GRACE), None);
    }

    /// ...but a failing canary must not mask the conditions we *can* still
    /// judge, or a missing folder would pin a genuinely dead watcher alive.
    #[test]
    fn a_failing_canary_still_reports_death_and_staleness() {
        let mut h = health("/sync");
        h.canary_failing = true;
        h.last_event_age = GRACE * 100;
        h.alive = false;
        assert_eq!(
            needs_restart(Some(&h), Path::new("/sync"), GRACE),
            Some("liveness task died"),
        );

        let mut h = health("/old");
        h.canary_failing = true;
        assert_eq!(
            needs_restart(Some(&h), Path::new("/new"), GRACE),
            Some("watching a stale sync root"),
        );
    }

    /// A panic contained by `guard_panic` is reported but is not on its own a
    /// reason to rebuild — the watcher is still delivering events.
    #[test]
    fn contained_panics_do_not_force_a_restart() {
        let mut h = health("/sync");
        h.panics = 7;
        assert_eq!(needs_restart(Some(&h), Path::new("/sync"), GRACE), None);
    }

    #[test]
    fn guard_panic_contains_and_counts() {
        let panics = AtomicU64::new(0);
        assert!(!guard_panic(&panics, "fine", || {}));
        assert_eq!(panics.load(Ordering::Relaxed), 0);

        assert!(guard_panic(&panics, "boom", || panic!("deliberate")));
        assert_eq!(panics.load(Ordering::Relaxed), 1);

        // Still usable afterwards.
        assert!(!guard_panic(&panics, "fine again", || {}));
        assert_eq!(panics.load(Ordering::Relaxed), 1);
    }

    /// End-to-end on the real struct: a watcher whose liveness task has died
    /// reports itself dead, and `needs_restart` acts on it.
    #[tokio::test]
    async fn aborted_liveness_is_visible_through_health() {
        let dir = std::env::temp_dir().join("statecraft-watcher-liveness-test");
        std::fs::create_dir_all(&dir).unwrap();
        let routes: EngineRoutes = Arc::new(Mutex::new(HashMap::new()));
        let watcher = RootWatcher::start(dir.clone(), routes).unwrap();

        assert!(watcher.is_alive());
        assert_eq!(needs_restart(Some(&watcher.health()), &dir, GRACE), None);

        watcher.abort_liveness_for_test();
        // `is_finished` flips only once the runtime has processed the abort.
        tokio::task::yield_now().await;

        assert!(!watcher.is_alive());
        assert_eq!(
            needs_restart(Some(&watcher.health()), &dir, GRACE),
            Some("liveness task died"),
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn longest_prefix_routes_to_deepest_project() {
        let root = PathBuf::from("/sync");
        let a = root.join("acme").join("checkout");
        let b = root.join("acme").join("settings");
        let folders = vec![a.clone(), b.clone()];

        // A state file routes to its owning project.
        assert_eq!(
            longest_prefix(folders.iter(), &a.join("states/idle.jsx")),
            Some(&a),
        );
        assert_eq!(
            longest_prefix(folders.iter(), &b.join("states/loading.jsx")),
            Some(&b),
        );

        // Paths outside any project folder route nowhere: a workspace-level DS
        // folder, the sync-root canary, and an _archived/ tree.
        assert_eq!(
            longest_prefix(folders.iter(), &root.join("acme/_design-systems/ui.yaml")),
            None,
        );
        assert_eq!(
            longest_prefix(folders.iter(), &root.join(CANARY_FILE)),
            None,
        );
        assert_eq!(
            longest_prefix(folders.iter(), &root.join("_archived/acme/checkout-X/states/idle.jsx")),
            None,
        );
    }

    #[test]
    fn longest_prefix_picks_inner_of_nested() {
        // If a project folder were ever nested inside another, the deeper one
        // wins (longest prefix), not whichever was iterated first.
        let outer = PathBuf::from("/sync/acme/app");
        let inner = outer.join("packages").join("ui");
        let folders = vec![outer.clone(), inner.clone()];
        assert_eq!(
            longest_prefix(folders.iter(), &inner.join("states/idle.jsx")),
            Some(&inner),
        );
        assert_eq!(
            longest_prefix(folders.iter(), &outer.join("states/idle.jsx")),
            Some(&outer),
        );
    }
}
