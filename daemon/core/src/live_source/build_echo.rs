//! Suppression for file events our own build caused.
//!
//! Statecraft must not modify the repo it builds. `LockfileGuard` in the
//! bundler keeps that promise about content; this module is the other half. A
//! build touches files inside the watched tree even when it changes nothing.
//! The package manager rewrites a lockfile and the guard rewrites it back;
//! `unplugin-vue-components` regenerates `components.d.ts` from the author's
//! own `build.pluginsSource:` plugins; an install creates a
//! `package-lock.json` the guard then deletes. The watcher reads each of those
//! as an engineer's save and schedules another build, which touches them again.
//!
//! Measured on `daemon.log.2026-09-05`: `baserow`, `v3-admin-vite` and
//! `vueform-multiselect` ran 3,018 / 3,236 / 3,484 `local build no-op` builds
//! in 8.5 hours while every other registered slug ran none, holding both of
//! the daemon's two build permits throughout. One non-ignored file at each
//! repo's watched root was being rewritten seconds before every rebuild.
//!
//! # The rule asks three questions
//!
//! Which path, with what contents, and when.
//!
//! Which: a path is a candidate echo only if our own build touched it during
//! the previous build for this slug. The set is learned from the watcher's own
//! events, so there is no filename list. An ignore-list entry per generated
//! file cannot work, because `components.d.ts` is a real source file an
//! engineer edits in other repos and the set is whatever the author's plugins
//! happen to emit. It also costs no tree walk: contents are
//! read only for a path that had an event.
//!
//! What contents: the path must hold the same bytes, or still be missing, as
//! when the previous build touched it. A build that rewrites a lockfile and
//! puts it back leaves the same bytes. A person's save changes them. Without
//! this, the save that started a build put its own file in the set, and saving
//! that file again during the build, or just after it, was dropped.
//!
//! When: only while a build for that slug is running, plus [`ECHO_GRACE`]
//! after it finishes. The debouncer flushes a build's last writes shortly
//! after the build itself returns.
//!
//! Both halves are needed. `when` alone drops an engineer's save that lands
//! mid-build, silently losing a real edit; `which` alone would suppress a
//! genuine edit to a generated file forever.
//!
//! # Why the first version of this never fired
//!
//! It recorded each build's finish time and dropped events for files modified
//! at or before it. A build's own writes are dispatched while that build is
//! still running, so they compared against the previous build's finish and
//! were always newer: the window was measured from the wrong end. It also
//! could not see the `vueform-multiselect` case at all, because that file is
//! deleted, so `fs::metadata` fails and any mtime rule answers "not an echo".
//! Here a missing file is a state of its own, so a removal is suppressible.
//!
//! # Known cost
//!
//! The first build after a daemon start suppresses nothing, because no previous
//! build has been observed, so a self-writing repo rebuilds exactly once more
//! and then settles. And an engineer who hand-edits a file their own build also
//! generates, during a build, waits for their next save. Both costs are
//! acceptable against a loop that never ends. A tool that writes different
//! bytes on every build, such as a timestamp, is not suppressed: each build
//! then triggers one more.
//!
//! There is a third cost, and it is a class rather than a case: **a tool that
//! mints a fresh filename on every run defeats path identity outright.** The
//! `which` half above is exact-path membership, so a build whose writes are
//! never twice at the same path can never be in `touched_last_build`, and no
//! amount of window tuning changes that — the events land squarely inside the
//! window. nx is the worked example (#277): every invocation writes
//! `.nx/workspace-data/project-graph.json~<8-hex>` with a new hash, and
//! dialpad/dialtone rebuilt 29 times in 11m47s on an identical bundle hash with
//! this module live and doing exactly what it says.
//!
//! Do not teach this module to strip such a suffix. The set being *learned*
//! rather than listed is the whole design, and a `~<hex>` rule would smuggle
//! per-tool knowledge into the one mechanism that has none — while still not
//! closing that loop, since nx also writes un-suffixed files (`lockfile.hash`,
//! `nx_files.nxt`, `<uuid>.db-wal`) on some cycles. A generated directory whose
//! names rotate belongs in
//! [`crate::workspace_watcher::IGNORED_DIR_NAMES`], which is the only layer
//! that can see it.
//!
//! # Paths the build reports writing
//!
//! The build driver records every file its own process writes into the repo,
//! and the build passes that list to [`record_build_writes`]. During a build
//! and for [`ECHO_GRACE`] after it, an event for one of those paths is an echo
//! whatever the file now holds. This covers a plugin that writes new bytes on
//! every build, such as Vben's `vite:archiver`, which zips the output into
//! `dist.zip`. A follow-up build asked for only by such paths is not run
//! ([`followup_needed`]).
//!
//! # Stopping a loop that still happens
//!
//! A write made by a child process of the build is not in that list. So the
//! rebuilds are counted: a build asked for only by changes that arrived during
//! the previous build (or its grace period), and whose bundle came out the
//! same, is one more turn of a loop. After [`LOOP_LIMIT`] turns in a row,
//! changes that arrive during a build no longer start another one, and
//! [`finish_build`] returns the paths so the user can be told. A change made
//! while no build runs starts a build as usual and resets the count.

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::locks::lock_recover;

/// How long after a build finishes its writes still count as echoes. The
/// watcher's debouncer holds events for 150ms, so a file written in the last
/// moments of a build arrives after `run_live_build` has already returned.
/// Two seconds is generous against a loaded machine and short enough that a
/// save made while reading the canvas gets through.
const ECHO_GRACE: Duration = Duration::from_secs(2);

/// How many builds in a row may be started only by changes made during the
/// build before, each with an unchanged bundle, before such changes stop
/// starting builds.
pub const LOOP_LIMIT: u32 = 5;

#[derive(Debug)]
enum Phase {
    /// No build has run for this slug since the daemon started.
    Idle,
    Running,
    Finished(Instant),
}

/// What asked for a build.
#[derive(Debug, Default, Clone)]
struct Cause {
    /// Changed paths that arrived while a build ran, or in its grace period.
    in_build: Vec<PathBuf>,
    /// Anything else: a change made while no build ran, a person, the first
    /// build, the resume sweep.
    other: bool,
}

impl Cause {
    /// Only changes that arrived during a build asked for this.
    fn only_in_build(&self) -> bool {
        !self.other && !self.in_build.is_empty()
    }
}

#[derive(Debug)]
struct Record {
    phase: Phase,
    /// Paths the watcher reported during the previous build for this slug,
    /// with what each held then. The suppression set.
    touched_last_build: HashMap<PathBuf, Contents>,
    /// Paths reported during the build now running (or the one that just
    /// finished, so its grace-tail events are not lost). Rotated into
    /// `touched_last_build` when the next build starts.
    touched_this_build: HashMap<PathBuf, Contents>,
    /// Paths the last build's own process wrote into the repo, as the build
    /// driver reported them.
    written_by_build: HashSet<PathBuf>,
    /// Requests that arrived since the current build started. They ask for
    /// the next build.
    pending: Cause,
    /// The requests that started the current build.
    this_build: Cause,
    /// Builds in a row started only by changes made during the build before,
    /// each with an unchanged bundle.
    loop_turns: u32,
}

impl Record {
    fn new() -> Self {
        Self {
            phase: Phase::Idle,
            touched_last_build: HashMap::new(),
            touched_this_build: HashMap::new(),
            written_by_build: HashSet::new(),
            pending: Cause::default(),
            this_build: Cause::default(),
            loop_turns: 0,
        }
    }

    fn in_window(&self) -> bool {
        match self.phase {
            Phase::Idle => false,
            Phase::Running => true,
            Phase::Finished(at) => at.elapsed() <= ECHO_GRACE,
        }
    }

    fn loop_stopped(&self) -> bool {
        self.loop_turns >= LOOP_LIMIT
    }
}

/// `path` with its folder's symlinks resolved, so `/tmp/x` and
/// `/private/tmp/x` compare equal. The file itself may not exist.
fn real_path(path: &Path) -> PathBuf {
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => parent
            .canonicalize()
            .map(|p| p.join(name))
            .unwrap_or_else(|_| path.to_path_buf()),
        _ => path.to_path_buf(),
    }
}

type Key = (String, String);

/// What a path held: a hash of its bytes, or `None` when it is missing or
/// cannot be read as a file.
type Contents = Option<u64>;

fn contents(path: &Path) -> Contents {
    let bytes = std::fs::read(path).ok()?;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    bytes.hash(&mut hasher);
    Some(hasher.finish())
}

fn state() -> &'static Mutex<HashMap<Key, Record>> {
    static STATE: OnceLock<Mutex<HashMap<Key, Record>>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn key(workspace_id: &str, slug: &str) -> Key {
    (workspace_id.to_string(), slug.to_string())
}

/// A build for `(workspace_id, slug)` is starting. Rotates the set of paths the
/// last build touched into place. From here until [`record_build_finished`]
/// plus [`ECHO_GRACE`], an event for one of those paths is our own echo.
pub fn record_build_started(workspace_id: &str, slug: &str) {
    let mut map = lock_recover(state());
    let record = map.entry(key(workspace_id, slug)).or_insert_with(Record::new);
    record.touched_last_build = std::mem::take(&mut record.touched_this_build);
    record.this_build = std::mem::take(&mut record.pending);
    record.phase = Phase::Running;
}

/// The paths the build's own process wrote into the repo. Replaces the list
/// from the build before.
pub fn record_build_writes(workspace_id: &str, slug: &str, paths: &[PathBuf]) {
    let mut map = lock_recover(state());
    let record = map.entry(key(workspace_id, slug)).or_insert_with(Record::new);
    record.written_by_build = paths.iter().map(|p| real_path(p)).collect();
}

/// Record a request for a build. `changed` is the path of a file change the
/// watcher saw; `None` is any other request. A change counts as made during a
/// build when a build for this slug is running or finished within
/// [`ECHO_GRACE`].
pub fn note_request(workspace_id: &str, slug: &str, changed: Option<&Path>) {
    let mut map = lock_recover(state());
    let record = map.entry(key(workspace_id, slug)).or_insert_with(Record::new);
    match changed {
        Some(path) if record.in_window() => record.pending.in_build.push(real_path(path)),
        _ => record.pending.other = true,
    }
}

/// Whether changes made during builds have stopped starting builds for this
/// slug, and a change arriving now counts as made during one. See
/// [`LOOP_LIMIT`].
pub fn loop_stopped_now(workspace_id: &str, slug: &str) -> bool {
    let map = lock_recover(state());
    map.get(&key(workspace_id, slug))
        .is_some_and(|record| record.in_window() && record.loop_stopped())
}

/// A build ended. `unchanged` is true when it succeeded with the same bundle
/// as before. Returns the paths that started it when this build made the
/// count of loop turns reach [`LOOP_LIMIT`], so the caller can tell the user
/// once.
pub fn finish_build(workspace_id: &str, slug: &str, unchanged: bool) -> Option<Vec<PathBuf>> {
    let mut map = lock_recover(state());
    let record = map.get_mut(&key(workspace_id, slug))?;
    if unchanged && record.this_build.only_in_build() {
        record.loop_turns = record.loop_turns.saturating_add(1);
    } else {
        record.loop_turns = 0;
    }
    if record.loop_turns == LOOP_LIMIT {
        let mut paths = record.this_build.in_build.clone();
        paths.sort();
        paths.dedup();
        return Some(paths);
    }
    None
}

/// Whether the follow-up build that requests made during the last build
/// asked for should run. It does not run when every request was a change to a
/// path that build wrote itself, or when the loop has been stopped and every
/// request was a change made during a build. Requests it drops are cleared.
pub fn followup_needed(workspace_id: &str, slug: &str) -> bool {
    let mut map = lock_recover(state());
    let Some(record) = map.get_mut(&key(workspace_id, slug)) else {
        return true;
    };
    if !record.pending.only_in_build() {
        return true;
    }
    let all_written = record
        .pending
        .in_build
        .iter()
        .all(|p| record.written_by_build.contains(p));
    if all_written || record.loop_stopped() {
        record.pending = Cause::default();
        return false;
    }
    true
}

/// A build for `(workspace_id, slug)` has ended, on any outcome — published,
/// no-op, failed or cancelled. A build that ended without this being called
/// would suppress every event for that slug forever, so it belongs on every
/// terminal path.
pub fn record_build_finished(workspace_id: &str, slug: &str) {
    let mut map = lock_recover(state());
    if let Some(record) = map.get_mut(&key(workspace_id, slug)) {
        record.phase = Phase::Finished(Instant::now());
    }
}

/// Record that the watcher saw `path` for this slug, whether or not it was
/// suppressed. This is how the suppression set is learned: today's events are
/// the candidate echoes for tomorrow's build.
pub fn note_event(workspace_id: &str, slug: &str, path: &Path) {
    let now = contents(path);
    let mut map = lock_recover(state());
    if let Some(record) = map.get_mut(&key(workspace_id, slug)) {
        record.touched_this_build.insert(path.to_path_buf(), now);
    }
}

/// Is this event an echo of our own build?
///
/// True only when a build for this slug is running (or finished within
/// [`ECHO_GRACE`]), and either the last build reported writing this path, or
/// the previous build touched this same path and the path holds what it held
/// then. A slug we
/// have never built answers `false`. Building is the safe direction: a
/// needless build costs time, while a dropped save costs the engineer's edit.
pub fn is_build_echo(workspace_id: &str, slug: &str, path: &Path) -> bool {
    let map = lock_recover(state());
    let Some(record) = map.get(&key(workspace_id, slug)) else {
        return false;
    };
    if !record.in_window() {
        return false;
    }
    if record.written_by_build.contains(&real_path(path)) {
        return true;
    }
    let Some(then) = record.touched_last_build.get(path).copied() else {
        return false;
    };
    drop(map);
    contents(path) == then
}

/// RAII wrapper over [`record_build_started`] / [`record_build_finished`].
///
/// `run_live_build` has fourteen return paths and a `?` on the first line, so
/// pairing the two calls by hand makes it easy to miss one. A build that
/// started but never finished suppresses every event for that slug for as long
/// as the daemon runs.
pub struct BuildWindow {
    workspace_id: String,
    slug: String,
}

impl BuildWindow {
    pub fn open(workspace_id: &str, slug: &str) -> Self {
        record_build_started(workspace_id, slug);
        Self {
            workspace_id: workspace_id.to_string(),
            slug: slug.to_string(),
        }
    }
}

impl Drop for BuildWindow {
    fn drop(&mut self) {
        record_build_finished(&self.workspace_id, &self.slug);
    }
}

/// Drop a slug's record. Used when the repo stops being watched, so a
/// re-registered repo doesn't inherit a stale suppression set.
pub fn forget(workspace_id: &str, slug: &str) {
    lock_recover(state()).remove(&key(workspace_id, slug));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(name: &str) -> PathBuf {
        PathBuf::from("/repo").join(name)
    }

    /// One build's writes become the next build's suppression set. This is the
    /// loop: `components.d.ts` is regenerated during every build, and the event
    /// arrives while that same build is still running.
    #[test]
    fn a_path_the_last_build_touched_is_an_echo_during_this_one() {
        let (ws, slug) = ("ws1", "v3-admin-vite");
        record_build_started(ws, slug);
        note_event(ws, slug, &p("components.d.ts"));
        record_build_finished(ws, slug);

        record_build_started(ws, slug);
        assert!(is_build_echo(ws, slug, &p("components.d.ts")));
        forget(ws, slug);
    }

    /// The class this module structurally cannot see, pinned so nobody deletes
    /// the `.nx` entry from `IGNORED_DIR_NAMES` believing this covers it.
    ///
    /// nx writes `project-graph.json~<8-hex>` with a fresh hash every run, so
    /// the path the last build touched is never the path this build writes.
    /// Both events are inside the window; it is path identity that fails.
    /// dialpad/dialtone rebuilt 29 times in 11m47s on this exact shape (#277).
    #[test]
    fn a_rotating_temp_name_is_never_an_echo() {
        let (ws, slug) = ("ws9", "dialtone");
        record_build_started(ws, slug);
        note_event(ws, slug, &p(".nx/workspace-data/project-graph.json~6f9f8d13"));
        record_build_finished(ws, slug);

        // The next build writes the same file under a new name, mid-window.
        record_build_started(ws, slug);
        assert!(!is_build_echo(
            ws,
            slug,
            &p(".nx/workspace-data/project-graph.json~5270c3fc")
        ));
        // And the un-suffixed siblings nx also writes are equally unreachable
        // unless the previous build happened to touch them — which is why
        // stripping the suffix here would not have closed the loop either.
        assert!(!is_build_echo(ws, slug, &p(".nx/workspace-data/lockfile.hash")));
        forget(ws, slug);
    }

    /// The half that must not regress. An engineer's edit to a file our build
    /// does not write gets through even mid-build, which is why the rule tests
    /// which path as well as when.
    #[test]
    fn a_path_our_build_never_touched_is_never_an_echo() {
        let (ws, slug) = ("ws2", "v3-admin-vite");
        record_build_started(ws, slug);
        note_event(ws, slug, &p("components.d.ts"));
        record_build_finished(ws, slug);

        record_build_started(ws, slug);
        assert!(!is_build_echo(ws, slug, &p("src/Button.vue")));
        forget(ws, slug);
    }

    /// `vueform-multiselect`: the install creates `package-lock.json` and the
    /// LockfileGuard deletes it again. Nothing here reads the filesystem, so a
    /// path that no longer exists is still suppressible, which an mtime rule
    /// could not manage.
    #[test]
    fn a_removed_path_is_still_an_echo() {
        let (ws, slug) = ("ws3", "vueform-multiselect");
        let gone = p("package-lock.json");
        assert!(!gone.exists(), "the test relies on this path not existing");

        record_build_started(ws, slug);
        note_event(ws, slug, &gone);
        record_build_finished(ws, slug);

        record_build_started(ws, slug);
        assert!(is_build_echo(ws, slug, &gone));
        forget(ws, slug);
    }

    /// Outside the window nothing is suppressed, however familiar the path.
    /// Otherwise an edit to a generated file would never build again.
    #[test]
    fn the_same_path_outside_a_build_is_not_an_echo() {
        let (ws, slug) = ("ws4", "baserow");
        record_build_started(ws, slug);
        note_event(ws, slug, &p("yarn.lock"));
        record_build_finished(ws, slug);
        record_build_started(ws, slug);
        record_build_finished(ws, slug);

        // Rewind the finish past the grace rather than sleeping for it.
        {
            let mut map = lock_recover(state());
            let record = map.get_mut(&key(ws, slug)).unwrap();
            record.phase = Phase::Finished(Instant::now() - ECHO_GRACE - Duration::from_secs(1));
        }
        assert!(!is_build_echo(ws, slug, &p("yarn.lock")));
        forget(ws, slug);
    }

    /// A write that lands just after `run_live_build` returns is still ours:
    /// the debouncer holds events for 150ms.
    #[test]
    fn the_grace_tail_still_suppresses() {
        let (ws, slug) = ("ws5", "baserow");
        record_build_started(ws, slug);
        note_event(ws, slug, &p("yarn.lock"));
        record_build_finished(ws, slug);
        record_build_started(ws, slug);
        record_build_finished(ws, slug);
        assert!(is_build_echo(ws, slug, &p("yarn.lock")));
        forget(ws, slug);
    }

    /// The documented cost: with no previous build observed there is no set, so
    /// a self-writing repo rebuilds exactly once more before it settles.
    #[test]
    fn the_first_build_after_a_start_suppresses_nothing() {
        let (ws, slug) = ("ws6", "baserow");
        record_build_started(ws, slug);
        assert!(!is_build_echo(ws, slug, &p("yarn.lock")));
        forget(ws, slug);
    }

    /// The save that starts a build is in the set for the next one. Saving
    /// that file again with new contents, during the build or just after it,
    /// is a real edit and must build.
    #[test]
    fn a_second_save_with_new_contents_is_not_an_echo() {
        let dir = std::env::temp_dir().join(format!("build-echo-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("Button.vue");
        let (ws, slug) = ("ws10", "vben");
        record_build_started(ws, slug);
        record_build_finished(ws, slug);

        std::fs::write(&file, "<button>Red</button>").unwrap();
        note_event(ws, slug, &file);
        record_build_started(ws, slug);
        assert!(is_build_echo(ws, slug, &file), "the same bytes are the build's own");

        std::fs::write(&file, "<button>Blue</button>").unwrap();
        note_event(ws, slug, &file);
        assert!(!is_build_echo(ws, slug, &file), "during the build");

        record_build_finished(ws, slug);
        std::fs::write(&file, "<button>Green</button>").unwrap();
        note_event(ws, slug, &file);
        assert!(!is_build_echo(ws, slug, &file), "just after the build");

        forget(ws, slug);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Vben's `vite:archiver` writes `dist.zip` with new bytes on every
    /// build. The build reports writing it, so its event is an echo whatever
    /// the bytes, and the follow-up it queued does not run.
    #[test]
    fn a_file_the_build_reports_writing_is_an_echo_whatever_its_bytes() {
        let dir = std::env::temp_dir().join(format!("build-echo-zip-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let zip = dir.join("dist.zip");
        let (ws, slug) = ("ws11", "vben-admin");

        record_build_started(ws, slug);
        std::fs::write(&zip, "zip 1").unwrap();
        note_event(ws, slug, &zip);
        assert!(!is_build_echo(ws, slug, &zip), "nothing is known about the first build's writes yet");
        note_request(ws, slug, Some(&zip));
        record_build_writes(ws, slug, std::slice::from_ref(&zip));
        assert!(!followup_needed(ws, slug), "the only change was the build's own zip");
        record_build_finished(ws, slug);
        assert_eq!(finish_build(ws, slug, false), None);

        record_build_started(ws, slug);
        std::fs::write(&zip, "zip 2, new bytes").unwrap();
        note_event(ws, slug, &zip);
        assert!(is_build_echo(ws, slug, &zip));

        // A person's change to another file during the build still builds.
        let button = dir.join("Button.vue");
        std::fs::write(&button, "<button/>").unwrap();
        assert!(!is_build_echo(ws, slug, &button));
        note_request(ws, slug, Some(&button));
        record_build_writes(ws, slug, std::slice::from_ref(&zip));
        assert!(followup_needed(ws, slug));

        forget(ws, slug);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A loop the build's list cannot see, such as a file a child process
    /// writes, stops after `LOOP_LIMIT` unchanged builds and is reported once.
    #[test]
    fn a_loop_of_unchanged_builds_stops_and_is_reported_once() {
        let (ws, slug) = ("ws12", "looping");
        let out = p("out.txt");
        // The first build: a person asked for it.
        note_request(ws, slug, None);
        record_build_started(ws, slug);
        note_request(ws, slug, Some(&out));
        assert!(followup_needed(ws, slug));
        record_build_finished(ws, slug);
        assert_eq!(finish_build(ws, slug, false), None);

        let mut reported = Vec::new();
        let mut builds = 0;
        for turn in 1..=LOOP_LIMIT + 2 {
            builds = turn;
            record_build_started(ws, slug);
            assert!(!loop_stopped_now(ws, slug) || turn > LOOP_LIMIT);
            note_request(ws, slug, Some(&out));
            record_build_finished(ws, slug);
            if let Some(paths) = finish_build(ws, slug, true) {
                reported.push((turn, paths));
            }
            if !followup_needed(ws, slug) {
                break;
            }
        }
        assert_eq!(builds, LOOP_LIMIT, "no follow-up runs once the loop is stopped");
        assert_eq!(reported, vec![(LOOP_LIMIT, vec![out.clone()])]);
        assert!(loop_stopped_now(ws, slug), "a change during the grace period does not build");

        // A change made while no build runs builds again, and resets the count.
        {
            let mut map = lock_recover(state());
            let record = map.get_mut(&key(ws, slug)).unwrap();
            record.phase = Phase::Finished(Instant::now() - ECHO_GRACE - Duration::from_secs(1));
        }
        assert!(!loop_stopped_now(ws, slug));
        note_request(ws, slug, Some(&out));
        record_build_started(ws, slug);
        record_build_finished(ws, slug);
        assert_eq!(finish_build(ws, slug, true), None);
        assert!(!loop_stopped_now(ws, slug));
        forget(ws, slug);
    }

    /// Builds with a new bundle are not a loop, however they were started.
    #[test]
    fn builds_that_change_the_bundle_never_count_as_a_loop() {
        let (ws, slug) = ("ws13", "busy");
        record_build_started(ws, slug);
        record_build_finished(ws, slug);
        for _ in 0..LOOP_LIMIT * 2 {
            note_request(ws, slug, Some(&p("src/Button.tsx")));
            record_build_started(ws, slug);
            record_build_finished(ws, slug);
            assert_eq!(finish_build(ws, slug, false), None);
        }
        assert!(!loop_stopped_now(ws, slug));
        forget(ws, slug);
    }

    #[test]
    fn a_slug_that_never_built_is_never_suppressed() {
        assert!(!is_build_echo("ws7", "never-built", &p("yarn.lock")));
    }

    #[test]
    fn records_are_per_slug() {
        let ws = "ws8";
        record_build_started(ws, "slug-a");
        note_event(ws, "slug-a", &p("yarn.lock"));
        record_build_finished(ws, "slug-a");
        record_build_started(ws, "slug-a");

        assert!(is_build_echo(ws, "slug-a", &p("yarn.lock")));
        assert!(!is_build_echo(ws, "slug-b", &p("yarn.lock")));
        forget(ws, "slug-a");
        assert!(!is_build_echo(ws, "slug-a", &p("yarn.lock")));
    }
}
