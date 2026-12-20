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

use std::collections::HashMap;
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

#[derive(Debug)]
enum Phase {
    Running,
    Finished(Instant),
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
}

impl Record {
    fn new() -> Self {
        Self {
            phase: Phase::Running,
            touched_last_build: HashMap::new(),
            touched_this_build: HashMap::new(),
        }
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
    record.phase = Phase::Running;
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
/// [`ECHO_GRACE`]), the previous build touched this same path, and the path
/// holds what it held then. A slug we
/// have never built answers `false`. Building is the safe direction: a
/// needless build costs time, while a dropped save costs the engineer's edit.
pub fn is_build_echo(workspace_id: &str, slug: &str, path: &Path) -> bool {
    let map = lock_recover(state());
    let Some(record) = map.get(&key(workspace_id, slug)) else {
        return false;
    };
    let in_window = match record.phase {
        Phase::Running => true,
        Phase::Finished(at) => at.elapsed() <= ECHO_GRACE,
    };
    if !in_window {
        return false;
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
