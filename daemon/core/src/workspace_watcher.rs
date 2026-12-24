//! Watches a workspace's `design-systems/` folder for local YAML edits and
//! pushes them back to Backend via `designSystems:update`. Also watches the
//! repo roots of every locally-registered `kind: live` design system so
//! file changes drive the daemon's continuous build-and-publish loop in
//! [`crate::live_source::build_loop`].
//!
//! Built-in design systems are intentionally read-only locally:
//! `seedBuiltins` resets their YAML on every workspace load in the UI, so a
//! local edit would be silently overwritten. Unknown YAML slugs (files
//! dropped in by hand) are ignored. A new design system has to come in
//! through a create path that validates it (`statecraft design-system
//! create`, `live register`, the import agent, or the gallery), because
//! the schema needs a name and a resolvable source, and dropping a `.yaml`
//! into this folder does not provide one.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result};
use notify::{RecommendedWatcher, RecursiveMode, Watcher as _};
use notify_debouncer_full::{new_debouncer, DebouncedEvent, Debouncer, FileIdMap};
use tokio::time::sleep;
use tracing::{debug, error, info, warn};

use crate::live_source::registry;
use crate::locks::lock_recover;
use crate::workspace_sync_engine::{BuildTrigger, WorkspaceSyncEngine};

type SharedDebouncer = Arc<Mutex<Debouncer<RecommendedWatcher, FileIdMap>>>;
type LocalRoots = Arc<Mutex<HashMap<PathBuf, String>>>;
/// Repo roots we've already logged as missing, so the every-5s reconcile
/// doesn't re-emit the same "no longer exists" warning forever (issue #189:
/// 5 stale `/private/tmp/` entries produced 43,625 warning lines in a day).
/// In-memory, per daemon run; an entry is cleared when its root reappears so a
/// later re-disappearance warns once more.
type WarnedMissing = Arc<Mutex<HashSet<PathBuf>>>;

/// How often the reconcile loop re-reads the registry to pick up new
/// `init-live` registrations from another terminal. Cheap (one JSON file
/// + a HashSet diff), so a tight cadence keeps the lag-to-pickup small
/// without burning resources.
const RECONCILE_INTERVAL: Duration = Duration::from_secs(5);

/// Path components we never want to fire the build loop for. Most repos
/// have constant write activity in these directories from tooling
/// (formatters, type-checkers, build outputs) that has nothing to do with
/// the engineer's source edits, and failing to skip them would trigger
/// runaway rebuilds. Re-exported because the resume-on-startup mtime walk
/// in [`crate::live_source::build_loop`] needs the same exclusion list.
pub const IGNORED_DIR_NAMES: &[&str] = &[
    "node_modules",
    ".git",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
    // nx rewrites `<repo>/.nx/workspace-data/` on EVERY invocation, so a
    // manifest with `install.workspaceBuildCommand: nx run-many …` writes into
    // the tree it is building, every time. The filenames are
    // `project-graph.json~<8-hex>` / `file-map.json~<8-hex>` with a fresh hash
    // per run, which defeats both of the other defences: the dot is on the
    // directory rather than the filename, so the `starts_with('.')` filter in
    // `handle_path` never sees them; and `build_echo` suppresses by path
    // identity, so a name that is never the same twice can never be in
    // `touched_last_build`. Measured on dialpad/dialtone (nx 19, pnpm
    // workspace, #277): 29 builds in 11m47s, every one ending `local build
    // no-op` on the same hash, four watcher events per cycle and never the same
    // path. Same generated-output reasoning as `.turbo` above, but note this is
    // the ONLY layer that can break a loop whose paths are unique per
    // iteration — see the "Known cost" note in `live_source::build_echo`.
    ".nx",
    // Nuxt 3's build output, the sibling of `.nuxt` above: `nuxt prepare`
    // writes `.nuxt/`, `nuxt build` writes `.output/` and nothing else.
    // Unmeasured — no repo we have imported has one — and added anyway on the
    // same convention grounds as `styled-system-studio` below, because it is
    // invisible to the filename filter for the identical reason and a Nuxt repo
    // with a `workspaceBuildCommand` would loop exactly like the nx case.
    // Deliberately NOT `output`: a directory of that name without the dot is
    // ordinary source (`out` is already covered above).
    ".output",
    ".cache",
    "dist",
    "build",
    "out",
    "coverage",
    // Postinstall scripts write here (husky's `husky install`, plus
    // some monorepo prepare scripts) which used to retrigger the watcher
    // mid-install and pile up parallel `yarn install` processes against
    // the same node_modules (round-3 trial-run install retry-thrash).
    // The lock in `WorkspaceSyncEngine::schedule_live_build` is the
    // correctness fix; ignoring `.husky` here just keeps us from doing
    // wasted scheduling cycles.
    ".husky",
    // Yarn 4's content-addressed cache + `install-state.gz` +
    // `releases/yarn-*.cjs` all live under `.yarn/`. Cache and
    // install-state churn during every install; releases churn when
    // the engineer upgrades yarn (rare; a rebuild then is fine but a
    // burst of events mid-install is not).
    ".yarn",
    // pnpm's content store. Like `.yarn/`, it churns during install and is
    // never the source of a meaningful watcher event.
    ".pnpm-store",
    ".statecraft",
    ".statecraft-import-scratch",
    ".statecraft-live-build",
    // The CI scratch base. Only exists on runners today, so this is inert on
    // the daemon path — but the two scratches are now built by one function
    // and can nest under `install.installCwd`, so a name-based ignore that
    // covers one should cover the other. Matching is by directory name at any
    // depth, so nesting needs no change here.
    ".statecraft-ci-build",
    // Legacy scratch dir name. Kept alongside the post-rename one for the
    // hard-cutover transition window so a daemon racing the migration
    // doesn't index transient build files mid-rename. Dropped in the
    // follow-up PR once telemetry confirms the migration has run on all
    // active machines.
    ".statecraft-local-build",
    // Panda CSS's generated output. `cssEngine: panda` runs a `panda
    // codegen` subprocess from `install_cwd` (the repo root) before every
    // Vite build, which rewrites the `outdir`: `styled-system` by Panda's
    // default convention (`styled-system-studio` for `panda studio`). That
    // output lands inside the watched repo tree, so each build's codegen
    // write fired the watcher, which scheduled another build, whose codegen
    // rewrote it again, producing an unbreakable rebuild loop (observed on
    // demo-slack-panda, 2026-05). Same generated-output-dir reasoning as
    // `dist` / `.next` above, and the same retrigger pattern that motivated
    // `.husky` / `.yarn` / `.pnpm-store`. Non-default `outdir`s aren't
    // covered here; the convention default fixes the common case.
    "styled-system",
    "styled-system-studio",
];

pub struct WorkspaceFolderWatcher {
    _debouncer: SharedDebouncer,
    reconcile_handle: tokio::task::JoinHandle<()>,
}

impl WorkspaceFolderWatcher {
    /// `sync_root` is the daemon's top-level synced folder (the settings
    /// `folder`, of which `engine.ds_folder` is `<sync_root>/<ws>/_design-systems`).
    /// Passed so [`classify_event`] can drop live-build events for paths inside
    /// it, the daemon's own output subtree (`_status.md`, project JSON,
    /// `states/*.jsx`, …). Without it, a sync folder nested inside a registered
    /// `kind: live` repo root makes the recursive repo watch see every status
    /// write and reschedule a build → the build writes `_status.md` again → an
    /// unbreakable rebuild loop.
    pub fn start(engine: Arc<WorkspaceSyncEngine>, sync_root: PathBuf) -> Result<Self> {
        let folder = engine.ds_folder.clone();
        let workspace_id = engine.workspace_id.clone();
        let engine_for_cb = Arc::clone(&engine);

        // path → slug map, shared between the watch callback and the
        // reconcile task. The callback uses it to route a sub-repo file
        // event back to a slug; the reconcile task uses it to decide
        // which registry entries are new.
        let local_roots: LocalRoots = Arc::new(Mutex::new(HashMap::new()));
        let local_roots_for_cb = Arc::clone(&local_roots);

        // Shared into the debouncer callback so every dispatched event can be
        // tested against the sync-root subtree. `Arc` so the per-event spawn
        // clones a pointer rather than the path bytes.
        let sync_root = Arc::new(sync_root);
        let sync_root_for_cb = Arc::clone(&sync_root);

        // Dedupe set for the "registered repo no longer exists" warning (#189),
        // shared across the initial seed and every reconcile tick.
        let warned_missing: WarnedMissing = Arc::new(Mutex::new(HashSet::new()));

        let rt = tokio::runtime::Handle::current();

        let debouncer_inner = new_debouncer(
            Duration::from_millis(150),
            None,
            move |res: Result<Vec<DebouncedEvent>, Vec<notify::Error>>| {
                let events = match res {
                    Ok(e) => e,
                    Err(errs) => {
                        for err in errs {
                            warn!("ws watcher error: {err}");
                        }
                        return;
                    }
                };
                let engine = Arc::clone(&engine_for_cb);
                let local_roots = Arc::clone(&local_roots_for_cb);
                let sync_root = Arc::clone(&sync_root_for_cb);
                rt.spawn(async move {
                    for ev in events {
                        for path in &ev.paths {
                            // `AssertUnwindSafe` around an await needs the
                            // future wrapped rather than the closure. Done per
                            // path so one failing file does not abandon the rest
                            // of the batch, and so a panic gets logged with
                            // context instead of vanishing into a dropped
                            // `JoinHandle`.
                            let fut = std::panic::AssertUnwindSafe(handle_path(
                                Arc::clone(&engine),
                                &local_roots,
                                sync_root.as_path(),
                                path,
                            ));
                            match futures_util::FutureExt::catch_unwind(fut).await {
                                Ok(Ok(())) => {}
                                Ok(Err(err)) => warn!(
                                    "ws watcher handle error on {}: {err:#}",
                                    path.display()
                                ),
                                Err(_) => error!(
                                    "[ws-watcher] panic handling {} — contained, \
                                     watcher still alive",
                                    path.display()
                                ),
                            }
                        }
                    }
                });
            },
        )
        .context("creating ws debouncer")?;

        let debouncer: SharedDebouncer = Arc::new(Mutex::new(debouncer_inner));

        // Watch the design-systems folder.
        lock_recover(&debouncer)
            .watcher()
            .watch(&folder, RecursiveMode::NonRecursive)
            .with_context(|| format!("watching {}", folder.display()))?;

        // Initial seed of local-source watches. Failures here log and
        // continue: a single missing repo (registry stale after a `mv`)
        // shouldn't block the rest of the workspace.
        reconcile_local_roots(
            &debouncer,
            &local_roots,
            &workspace_id,
            &engine,
            &warned_missing,
            ReconcilePhase::Seed,
        );

        // Periodic reconcile picks up new `init-live` registrations from
        // another terminal without requiring a daemon restart.
        let reconcile_debouncer = Arc::clone(&debouncer);
        let reconcile_local_roots_handle = Arc::clone(&local_roots);
        let reconcile_workspace = workspace_id.clone();
        let reconcile_engine = Arc::clone(&engine);
        let reconcile_warned_missing = Arc::clone(&warned_missing);
        let reconcile_handle = tokio::spawn(async move {
            loop {
                sleep(RECONCILE_INTERVAL).await;
                // Contained. This loop picks up `live register` additions
                // without a daemon restart, and its `JoinHandle` is never
                // awaited, so a panic used to end it permanently and
                // silently, leaving DS builds dead until the app was relaunched.
                let done = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    reconcile_local_roots(
                        &reconcile_debouncer,
                        &reconcile_local_roots_handle,
                        &reconcile_workspace,
                        &reconcile_engine,
                        &reconcile_warned_missing,
                        ReconcilePhase::Tick,
                    );
                }));
                if done.is_err() {
                    error!(
                        "[ws-watcher] live-source reconcile panicked for workspace {} — \
                         contained, the loop continues",
                        reconcile_workspace,
                    );
                }
            }
        });

        Ok(Self {
            _debouncer: debouncer,
            reconcile_handle,
        })
    }

    /// Whether the live-source reconcile loop is still running. It loops
    /// forever, so a finished task means it panicked and this workspace's DS
    /// YAML pushes and `kind: live` rebuilds have stopped.
    ///
    /// Reported in daemon health rather than acted on. Unlike the project
    /// watcher there is no supervisor for these yet (`ws_watchers` is an unkeyed
    /// `Vec`, so there is nothing to restart one of), and the effect is
    /// narrower. Reporting it at least makes the gap visible.
    pub fn is_alive(&self) -> bool {
        !self.reconcile_handle.is_finished()
    }
}

/// Dropping a `JoinHandle` does not stop its task. The reconcile loop holds
/// the engine and the file watcher. It must end with the watcher, or a stopped
/// engine keeps watching repos and scheduling builds next to its replacement.
impl Drop for WorkspaceFolderWatcher {
    fn drop(&mut self) {
        self.reconcile_handle.abort();
    }
}

/// The three actions a reconcile tick can take, derived purely from the
/// current `local_roots` routing map vs. the desired (registry-derived) map.
/// Extracted so the diff logic is unit-testable without a live watcher,
/// registry, or engine.
#[derive(Debug, Default, PartialEq, Eq)]
struct ReconcileDiff {
    /// `(repo_root, slug)` present in the registry but not yet in the routing
    /// map: OS-watch (guarded by `is_dir()`), insert, and nudge a first build.
    to_watch: Vec<(PathBuf, String)>,
    /// `(repo_root, slug)` already watched but whose slug changed: update the
    /// map entry and nudge a build for the new slug. This is the case the
    /// old `contains_key`-and-skip logic missed: a slug change on a watched
    /// repo left the map pointing at the dead old slug, so file events routed
    /// nowhere and the build loop went silent until an app restart (#183 Bug B).
    to_update: Vec<(PathBuf, String)>,
    /// `repo_root` in the routing map but no longer in the registry (the DS
    /// was removed). Drop the map entry so stale events route nowhere.
    to_drop: Vec<PathBuf>,
}

/// Pure diff of the routing map (`current`) against the registry-derived
/// desired state. Deterministic and side-effect-free; the caller applies the
/// resulting actions against the live watcher/map/engine.
/// Which pass of the routing reconcile we're in.
///
/// `local_roots` is in-memory and starts empty on every
/// `WorkspaceFolderWatcher::start`, so on a cold boot every registered repo
/// looks "newly watched" to this function, indistinguishable from a
/// `statecraft live register` that happened thirty seconds ago. Firing a
/// build for both turned a daemon start into N queued Vite builds (issue
/// #265) and silently overrode the resume sweep's decision: the sweep runs
/// first, correctly skips every slug whose files are unchanged since
/// `last-built.json`, and then `Seed` scheduled them all anyway, because
/// `BuildSlot::Pending` lets a later schedule abort an earlier one.
///
/// An enum rather than a `bool` so the two call sites read as documentation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReconcilePhase {
    /// The one-shot pass inside `WorkspaceFolderWatcher::start`.
    Seed,
    /// Every subsequent `RECONCILE_INTERVAL` tick.
    Tick,
}

/// Whether this pass may schedule builds.
///
/// Pure so the rule is testable without a live watcher, the same reason
/// `reconcile_diff` was extracted. The boot decision belongs to
/// `build_loop::resume_live_builds_if_needed`, which consults the build marker;
/// this pass only decides what to watch.
pub(crate) fn should_schedule(phase: ReconcilePhase) -> bool {
    matches!(phase, ReconcilePhase::Tick)
}

fn reconcile_diff(
    current: &HashMap<PathBuf, String>,
    desired: &HashMap<PathBuf, String>,
) -> ReconcileDiff {
    let mut diff = ReconcileDiff::default();
    for (root, slug) in desired {
        match current.get(root) {
            None => diff.to_watch.push((root.clone(), slug.clone())),
            Some(cur_slug) if cur_slug != slug => {
                diff.to_update.push((root.clone(), slug.clone()));
            }
            Some(_) => {}
        }
    }
    for root in current.keys() {
        if !desired.contains_key(root) {
            diff.to_drop.push(root.clone());
        }
    }
    diff
}

/// Fully sync the watcher's `local_roots` routing map to the registry each
/// tick. New roots are watched; a watched root whose slug changed is rerouted
/// (the missing case behind #183 Bug B); a root that left the registry is
/// dropped from the map. The OS watch for a dropped/changed root is left in
/// place, since `notify` exposes no stable per-path unwatch across platforms
/// and a watched-but-unmapped root is harmless (events route nowhere).
fn reconcile_local_roots(
    debouncer: &SharedDebouncer,
    local_roots: &LocalRoots,
    workspace_id: &str,
    engine: &Arc<WorkspaceSyncEngine>,
    warned_missing: &WarnedMissing,
    phase: ReconcilePhase,
) {
    let may_schedule = should_schedule(phase);
    let entries = match registry::for_workspace(workspace_id) {
        Ok(e) => e,
        Err(err) => {
            warn!("[ws-watcher] reading live-sources registry failed: {err:#}");
            return;
        }
    };

    // Desired routing: repo_root -> slug. If two entries share a repo_root
    // (rare; a monorepo registering two slugs at one root), last wins. The
    // map is keyed by root and holds one slug, the same single-slug-per-root
    // assumption the longest-prefix dispatch already makes.
    let desired: HashMap<PathBuf, String> = entries
        .into_iter()
        .map(|e| (e.repo_root, e.slug))
        .collect();

    // Clear the warned-missing dedupe for any root that exists again, so a
    // repo that comes back (e.g. an external volume remounts) and later
    // disappears once more is warned about afresh (#189).
    {
        let mut warned = lock_recover(&warned_missing);
        warned.retain(|root| !root.is_dir());
    }

    let current = lock_recover(&local_roots).clone();
    let diff = reconcile_diff(&current, &desired);

    let mut added = 0usize;
    let mut updated = 0usize;
    let mut dropped = 0usize;

    // New registrations. `is_dir()` guard so a registry entry whose repo was
    // moved/deleted is retried next tick rather than poisoning the map.
    for (root, slug) in &diff.to_watch {
        if !root.is_dir() {
            // Warn once per missing root, not every 5s tick (#189). `insert`
            // returns true only the first time we see this root missing.
            if lock_recover(&warned_missing).insert(root.clone()) {
                warn!(
                    "[ws-watcher] registered repo {} no longer exists — skipping until next init-live",
                    root.display(),
                );
            }
            continue;
        }
        let watch_result = lock_recover(&debouncer)
            .watcher()
            .watch(root, RecursiveMode::Recursive);
        match watch_result {
            Ok(()) => {
                lock_recover(&local_roots).insert(root.clone(), slug.clone());
                added += 1;
                debug!(
                    "[ws-watcher] now watching local repo {} for slug {}",
                    root.display(),
                    slug,
                );
                // On a `Tick`, a newly-watched repo means a fresh
                // `statecraft live register` has just been discovered. Without
                // this nudge the engine learns about the slug only via its
                // Backend poll cycle, sometimes 30+ seconds later, which made
                // batch-2 trial runs feel as if the first build never started.
                // `schedule_live_build` is idempotent: `BuildSlot::Pending`
                // collapses duplicates if the poller also fires it.
                //
                // On the `Seed` pass every registered repo is newly watched, so
                // the same line would rebuild the whole machine on every daemon
                // start. Three gated paths already own the boot decision and all
                // still run: `resume_live_builds_if_needed` (build marker),
                // `needs_initial_build` in `pull_and_apply`, and
                // `schedule_unbuilt_local_slugs`. None of them rebuild something
                // already built and unchanged.
                if may_schedule {
                    tracing::info!(
                        "[ws-watcher] scheduling initial build for newly-watched slug `{}`",
                        slug,
                    );
                    engine
                        .clone()
                        .schedule_live_build_with(slug.clone(), BuildTrigger::Initial);
                }
            }
            Err(err) => {
                warn!(
                    "[ws-watcher] watching {} for slug {} failed: {err:#}",
                    root.display(),
                    slug,
                );
            }
        }
    }

    // Slug changed on an already-watched root (e.g. `design-system rm` +
    // re-`import` with a different `--slug`). The OS watch already exists; we
    // only need to reroute the map and nudge a build for the new slug. Without
    // this the daemon recovered only on an app restart (#183 Bug B).
    for (root, slug) in &diff.to_update {
        lock_recover(&local_roots).insert(root.clone(), slug.clone());
        updated += 1;
        // Unreachable during `Seed`, since `current` is empty so nothing can
        // have changed, but gated anyway so the rule holds unconditionally: the
        // seed pass never schedules a build.
        if may_schedule {
            tracing::info!(
                "[ws-watcher] slug for watched repo {} changed → `{}`; rerouting + scheduling build",
                root.display(),
                slug,
            );
            engine.clone().schedule_live_build(slug.clone());
        }
    }

    // Root no longer in the registry. Drop the routing entry so stale events
    // route nowhere. OS watch deliberately left in place (see fn docs).
    for root in &diff.to_drop {
        lock_recover(&local_roots).remove(root);
        dropped += 1;
        debug!(
            "[ws-watcher] repo {} no longer registered — dropped from routing map",
            root.display(),
        );
    }

    // One line for the whole seed instead of one per slug: the per-slug
    // "scheduling initial build" lines were the loudest thing in a boot log and
    // described work that should not have been happening.
    if phase == ReconcilePhase::Seed && added > 0 {
        tracing::info!(
            "[ws-watcher] seeded {added} local repo watch(es) for workspace {workspace_id}; \
             boot builds are the resume sweep's call, not ours"
        );
    }
    if added > 0 || updated > 0 || dropped > 0 {
        debug!(
            "[ws-watcher] reconcile: +{added} watch(es), {updated} slug update(s), {dropped} drop(s)"
        );
    }
}

/// Map an event path back to a registered slug. The match is
/// longest-prefix on `repo_root` so a nested registration would still
/// resolve correctly (rare but possible in a monorepo with a shared
/// outer package and an inner UI library).
fn slug_for_path(map: &HashMap<PathBuf, String>, path: &Path) -> Option<String> {
    let mut best: Option<(usize, String)> = None;
    for (root, slug) in map.iter() {
        if path.starts_with(root) {
            let depth = root.components().count();
            if best.as_ref().map(|(d, _)| depth > *d).unwrap_or(true) {
                best = Some((depth, slug.clone()));
            }
        }
    }
    best.map(|(_, s)| s)
}

/// Where a watcher event should be dispatched. Extracted from
/// [`handle_path`] so the precedence rules are unit-testable.
#[derive(Debug, PartialEq, Eq)]
enum EventRoute {
    Drop,
    /// File change inside a registered `kind: live` repo, rebuild slug.
    LiveBuild(String),
    /// Design-system YAML in the workspace sync folder, push to Backend.
    SyncYaml,
}

/// Routing precedence for a single (already name-filtered) event path.
///
/// A file inside a registered repo root is a build-input change for that
/// slug, including the repo's `statecraft.yaml` manifest. The repo match
/// must win over the yaml-extension branch: dispatching yaml by extension
/// alone sent manifests to the sync-folder handler, where the filename stem
/// (`statecraft`) resolved to no known design system and the event was
/// silently dropped, making both manifest edits and the CLI's `live build`
/// mtime nudge no-ops (#172).
///
/// `is_dir` events are dropped on the repo path. fsevents fires for the
/// directory whose contents changed in addition to the child file event, and
/// the child carries the real change. Ignoring directories also closes the
/// pnpm self-trigger loop's second leg: even with `_tmp_*` files filtered,
/// unlinking the temp bumps the repo-root dir itself. (`Path::is_dir`
/// returns false for unlinked paths, which we want treated as file events,
/// since a delete of tracked source should trigger.)
///
/// A path inside `sync_root` (the daemon's own synced folder) is never a
/// live-source build input: everything there is daemon output, the per-build
/// `_design-systems/_status.md` / `_reference.md` / `.exports.txt`, project
/// JSON + `states/*.jsx` round-trips, `.sync-state.json`, regenerated
/// AGENTS.md. When a sync folder is nested inside a registered `kind: live`
/// repo root (the dogfood case, where the repo contains its own sync
/// folder), the recursive repo watch would otherwise route every one of
/// those writes to `LiveBuild`; the build then rewrites `_status.md`,
/// retriggering itself in an unbreakable loop. Excluding the sync-root
/// subtree from the live-build branch breaks the loop. A design-system
/// `*.yaml` under the sync folder still falls through to the `SyncYaml`
/// branch below (its own self-echo guard in `handle_yaml_path` prevents a
/// loop there), and a repo's own `statecraft.yaml` manifest, which lives at
/// the repo root outside the sync folder, is unaffected, so the #172
/// manifest-routing fix still holds.
fn classify_event(
    local_roots: &HashMap<PathBuf, String>,
    sync_root: &Path,
    path: &Path,
    is_dir: bool,
) -> EventRoute {
    let in_sync_root = path.starts_with(sync_root);
    if !in_sync_root && !is_dir && !is_ignored_path(path) {
        if let Some(slug) = slug_for_path(local_roots, path) {
            return EventRoute::LiveBuild(slug);
        }
    }
    // YAML outside any registered repo root is a design-system file in
    // the watched sync folder (that watch is NonRecursive; anything
    // else yaml-shaped resolves to an unknown slug downstream and is
    // ignored there).
    if path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.ends_with(".yaml"))
        .unwrap_or(false)
    {
        return EventRoute::SyncYaml;
    }
    EventRoute::Drop
}

/// Returns true when any path component matches an [`IGNORED_DIR_NAMES`]
/// entry. Cheaper than canonicalising and stable across platforms.
pub fn is_ignored_path(path: &Path) -> bool {
    for c in path.components() {
        if let std::path::Component::Normal(name) = c {
            let s = name.to_string_lossy();
            if IGNORED_DIR_NAMES.iter().any(|d| *d == s) {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A sync folder change stops the workspace engine and drops its watcher.
    /// The reconcile loop holds the old engine, so if it outlives the watcher
    /// the old engine keeps scheduling first builds next to the new engine:
    /// each new design system then built and published twice.
    #[tokio::test]
    async fn dropping_the_watcher_stops_its_reconcile_loop() {
        let held = Arc::new(());
        let in_loop = Arc::clone(&held);
        let reconcile_handle = tokio::spawn(async move {
            let _engine_stand_in = in_loop;
            loop {
                sleep(Duration::from_millis(10)).await;
            }
        });
        let debouncer = new_debouncer(Duration::from_millis(150), None, |_| {}).unwrap();
        let watcher = WorkspaceFolderWatcher {
            _debouncer: Arc::new(Mutex::new(debouncer)),
            reconcile_handle,
        };
        drop(watcher);
        for _ in 0..50 {
            if Arc::strong_count(&held) == 1 {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            Arc::strong_count(&held),
            1,
            "the reconcile loop still runs, and still holds the old engine"
        );
    }

    #[test]
    fn is_ignored_path_catches_install_thrash_dirs() {
        // The motivating cases from the round-3 trial run. Every one of
        // these triggered the watcher mid-install in at least one trial,
        // and the resulting parallel yarn-install pile-up was the
        // single biggest source of frustration.
        let repo = Path::new("/repo");
        assert!(is_ignored_path(&repo.join("node_modules/foo/index.js")));
        assert!(is_ignored_path(&repo.join(".husky/pre-commit")));
        assert!(is_ignored_path(&repo.join(".yarn/cache/foo.zip")));
        assert!(is_ignored_path(&repo.join(".yarn/install-state.gz")));
        assert!(is_ignored_path(&repo.join(".yarn/releases/yarn-4.10.3.cjs")));
        assert!(is_ignored_path(&repo.join(".pnpm-store/v3/foo")));
        assert!(is_ignored_path(&repo.join("dist/bundle.js")));
        assert!(is_ignored_path(&repo.join(".turbo/cache/foo")));
        assert!(is_ignored_path(&repo.join(".next/cache/foo")));
        // Daemon's own scratch: would loop on our bundle output.
        assert!(is_ignored_path(&repo.join(".statecraft-live-build/slug/dist/bundle.js")));
        // Panda codegen output — rewritten every build, looped on
        // demo-slack-panda before this was ignored.
        assert!(is_ignored_path(&repo.join("styled-system/helpers.mjs")));
        assert!(is_ignored_path(&repo.join("styled-system/css/css.mjs")));
        assert!(is_ignored_path(&repo.join("styled-system-studio/index.html")));
        // Nuxt 3's build output, added alongside `.nx` (#277).
        assert!(is_ignored_path(&repo.join(".output/server/index.mjs")));
    }

    #[test]
    fn is_ignored_path_catches_nx_workspace_data_churn() {
        // The measured steady-state loop from #277 (dialpad/dialtone, nx 19).
        // Kept apart from the install-thrash test above because the interesting
        // property here is not the directory, it is that the FILENAME is
        // different on every run — see `nx_churn_filenames_are_not_dotfiles`.
        let repo = Path::new("/repo");
        // The four events that fired on every one of 29 build cycles, with two
        // of the real rotating suffixes from the daemon log.
        assert!(is_ignored_path(
            &repo.join(".nx/workspace-data/project-graph.json~6f9f8d13")
        ));
        assert!(is_ignored_path(
            &repo.join(".nx/workspace-data/file-map.json~5270c3fc")
        ));
        // The un-suffixed writes, which fire on non-steady cycles. These are
        // why stripping the suffix in `build_echo` would not have been enough.
        assert!(is_ignored_path(&repo.join(".nx/workspace-data/lockfile.hash")));
        assert!(is_ignored_path(&repo.join(".nx/workspace-data/nx_files.nxt")));
        assert!(is_ignored_path(
            &repo.join(".nx/workspace-data/24DF6DF2-B22C-5570-A06E-D477DBB61A69.db-wal")
        ));
        assert!(is_ignored_path(&repo.join(".nx/cache/run.json")));
        assert!(is_ignored_path(
            &repo.join(".nx/cache/terminalOutputs/2997071500146446309")
        ));
        // Matching is by segment at any depth, so a package-level `.nx` counts.
        assert!(is_ignored_path(
            &repo.join("packages/ui/.nx/workspace-data/file-map.json~aabbccdd")
        ));
    }

    #[test]
    fn nx_churn_filenames_are_not_dotfiles() {
        // This reads like a test of the standard library. It is a test of the
        // seam, and it is the assertion that stops the next reader concluding
        // the dotfile filter in `handle_path` already covers nx. The dot is on
        // the DIRECTORY; the filename is ordinary, so every name-level filter
        // we have lets it through and only `is_ignored_path` can catch it.
        for p in [
            ".nx/workspace-data/project-graph.json~6f9f8d13",
            ".nx/workspace-data/file-map.json~5270c3fc",
            ".nx/cache/run.json",
        ] {
            let name = Path::new(p).file_name().unwrap().to_string_lossy().to_string();
            assert!(!name.starts_with('.'), "{name} would be caught as a dotfile");
            assert!(!name.ends_with(".tmp"), "{name} would be caught as a temp file");
            assert!(!name.starts_with("_tmp_"), "{name} would be caught as pnpm churn");
        }
    }

    #[test]
    fn is_ignored_path_lets_real_edits_through() {
        // Legitimate source edits must not be ignored.
        let repo = Path::new("/repo");
        assert!(!is_ignored_path(&repo.join("src/components/Button.tsx")));
        assert!(!is_ignored_path(&repo.join("statecraft-entry.tsx")));
        assert!(!is_ignored_path(&repo.join("statecraft-frame.vue")));
        assert!(!is_ignored_path(&repo.join("package.json")));
        assert!(!is_ignored_path(&repo.join(".yarnrc.yml"))); // sibling of .yarn, NOT inside
        // Same shape for nx: the config is source, the cache dir is not. An
        // `nx.json` edit changes the project graph and SHOULD rebuild.
        assert!(!is_ignored_path(&repo.join("nx.json")));
        // `.output` is ignored; a plain `output` directory is ordinary source.
        // Worth pinning because `out` IS in the list and `output` is not.
        assert!(!is_ignored_path(&repo.join("src/output/format.ts")));
        // The old `.statecraft/live.json` is ignored too. It is not user
        // source, and Statecraft no longer writes it.
        assert!(is_ignored_path(&repo.join(".statecraft/live.json")));
    }

    fn roots(entries: &[(&str, &str)]) -> HashMap<PathBuf, String> {
        entries
            .iter()
            .map(|(root, slug)| (PathBuf::from(root), slug.to_string()))
            .collect()
    }

    #[test]
    fn reconcile_diff_handles_add_change_and_remove() {
        // Watched baseline: repo A → slug `grommet`, repo B → `neo-brutalism`.
        let current = roots(&[
            ("/repos/grommet", "grommet"),
            ("/repos/neo", "neo-brutalism"),
        ]);
        // Registry now: repo A's slug changed to `grommet-storybook`, repo B is
        // unchanged, and a brand-new repo C appeared.
        let desired = roots(&[
            ("/repos/grommet", "grommet-storybook"),
            ("/repos/neo", "neo-brutalism"),
            ("/repos/carbon", "carbon"),
        ]);

        let diff = reconcile_diff(&current, &desired);

        // New repo C → watch.
        assert_eq!(
            diff.to_watch,
            vec![(PathBuf::from("/repos/carbon"), "carbon".to_string())],
        );
        // Slug change on watched repo A → update (the #183 Bug B case). repo B
        // is unchanged so it must not appear.
        assert_eq!(
            diff.to_update,
            vec![(
                PathBuf::from("/repos/grommet"),
                "grommet-storybook".to_string(),
            )],
        );
        // Nothing removed.
        assert!(diff.to_drop.is_empty());
    }

    #[test]
    fn reconcile_diff_drops_unregistered_root() {
        // repo A was registered and watched; the registry no longer lists it
        // (the DS was `design-system rm`'d).
        let current = roots(&[("/repos/grommet", "grommet")]);
        let desired = roots(&[]);

        let diff = reconcile_diff(&current, &desired);

        assert!(diff.to_watch.is_empty());
        assert!(diff.to_update.is_empty());
        assert_eq!(diff.to_drop, vec![PathBuf::from("/repos/grommet")]);
    }

    #[test]
    fn reconcile_diff_steady_state_is_noop() {
        // Identical maps → no actions at all.
        let map = roots(&[("/repos/grommet", "grommet")]);
        let diff = reconcile_diff(&map, &map);
        assert_eq!(diff, ReconcileDiff::default());
    }

    #[test]
    fn the_seed_pass_never_schedules_a_build() {
        // Issue #265. `local_roots` starts empty on every watcher start, so on
        // a cold boot every registered repo lands in `to_watch`, which used to
        // mean one queued Vite build per registered repo, ahead of anything the
        // user asked for. The boot decision belongs to the marker-gated resume
        // sweep; this pass only decides what to watch.
        assert!(!should_schedule(ReconcilePhase::Seed));
    }

    #[test]
    fn a_later_tick_still_schedules_a_freshly_registered_slug() {
        // The other half, and the reason `Seed` can't just be "always off": a
        // `statecraft live register` against a *running* daemon is picked up by
        // the 5s reconcile, and the resume sweep has long since finished. Lose
        // this and a fresh registration waits on the Backend poll cycle.
        assert!(should_schedule(ReconcilePhase::Tick));
    }

    #[test]
    fn the_phase_does_not_change_what_gets_watched() {
        // `reconcile_diff` decides watches; `should_schedule` decides builds.
        // Keeping them independent is what makes the seed safe: a seeded repo is
        // fully watched, so the next real file save still builds it.
        let current = roots(&[]);
        let desired = roots(&[("/repos/grommet", "grommet")]);
        let diff = reconcile_diff(&current, &desired);
        assert_eq!(diff.to_watch.len(), 1, "the seed still takes the watch");
        assert!(diff.to_update.is_empty());
        assert!(diff.to_drop.is_empty());
    }

    #[test]
    fn warned_missing_dedupes_then_rewarns_after_reappear() {
        // Exercises the exact two operations `reconcile_local_roots` uses to
        // tame the #189 log spam: warn-once via `insert`, and clear-on-reappear
        // via the top-of-tick `retain(|r| !r.is_dir())`.
        let existing = std::env::temp_dir(); // a real directory
        let missing = existing.join("statecraft-sc189-does-not-exist");
        assert!(!missing.exists());

        let mut warned: HashSet<PathBuf> = HashSet::new();

        // Missing root: first sighting warns, repeat sighting is deduped.
        assert!(warned.insert(missing.clone()), "first sighting warns");
        assert!(!warned.insert(missing.clone()), "repeat sighting deduped");

        // Top-of-tick retain clears any root that exists again. `missing` still
        // doesn't exist so it stays; an existing root is dropped so it can warn
        // afresh if it disappears later.
        warned.insert(existing.clone());
        warned.retain(|root| !root.is_dir());
        assert!(warned.contains(&missing), "still-missing root stays warned");
        assert!(
            !warned.contains(&existing),
            "reappeared root cleared → can re-warn",
        );

        // After being cleared, a fresh disappearance warns once more.
        assert!(
            warned.insert(existing.clone()),
            "re-disappearance warns once more",
        );
    }

    #[test]
    fn manifest_inside_repo_routes_to_live_build() {
        // The #172 regression case: the repo's `statecraft.yaml` (edited
        // by hand, or mtime-bumped by `statecraft live build`) must
        // schedule a rebuild, not fall into the sync-folder yaml path.
        let map = roots(&[("/repos/primer", "primer-react")]);
        // Sync folder disjoint from the repo: the common case.
        let sync = Path::new("/sync");
        assert_eq!(
            classify_event(&map, sync, Path::new("/repos/primer/statecraft.yaml"), false),
            EventRoute::LiveBuild("primer-react".into()),
        );
        // Plain source edits keep working.
        assert_eq!(
            classify_event(&map, sync, Path::new("/repos/primer/src/Button.tsx"), false),
            EventRoute::LiveBuild("primer-react".into()),
        );
    }

    #[test]
    fn sync_folder_yaml_routes_to_yaml_handler() {
        let map = roots(&[("/repos/primer", "primer-react")]);
        let sync = Path::new("/sync");
        assert_eq!(
            classify_event(
                &map,
                sync,
                Path::new("/sync/my-workspace/_design-systems/my-ds.yaml"),
                false,
            ),
            EventRoute::SyncYaml,
        );
        // Non-yaml files outside any repo root are noise.
        assert_eq!(
            classify_event(&map, sync, Path::new("/sync/my-workspace/notes.md"), false),
            EventRoute::Drop,
        );
    }

    /// The runaway rebuild loop from the field: a live-source repo root that
    /// contains the daemon's own sync folder (dogfood, the Statecraft repo
    /// registered as a `kind: live` root, sync folder at `<repo>/status`). Every
    /// build writes `_design-systems/_status.md` (and project `states/*.jsx`)
    /// into that nested sync folder; without the sync-root exclusion the
    /// recursive repo watch routes each write to `LiveBuild`, which rebuilds and
    /// rewrites `_status.md` forever. All of these must `Drop`, while a genuine
    /// source edit elsewhere in the repo still builds.
    #[test]
    fn writes_into_nested_sync_folder_do_not_trigger_builds() {
        let map = roots(&[("/repos/statecraft", "statecraft-admin")]);
        let sync = Path::new("/repos/statecraft/status");
        // The exact retriggering file from the incident.
        assert_eq!(
            classify_event(
                &map,
                sync,
                Path::new("/repos/statecraft/status/admin/_design-systems/_status.md"),
                false,
            ),
            EventRoute::Drop,
        );
        // Project round-trip churn under the sync folder.
        assert_eq!(
            classify_event(
                &map,
                sync,
                Path::new("/repos/statecraft/status/admin/some-project/states/idle.jsx"),
                false,
            ),
            EventRoute::Drop,
        );
        // A design-system `*.yaml` under the sync folder still routes to the
        // yaml push handler (not a live build); its self-echo guard handles
        // the daemon's own writes.
        assert_eq!(
            classify_event(
                &map,
                sync,
                Path::new("/repos/statecraft/status/admin/_design-systems/statecraft-admin.yaml"),
                false,
            ),
            EventRoute::SyncYaml,
        );
        // But a real source edit outside the sync folder still builds, and so
        // does the repo's own manifest at the repo root.
        assert_eq!(
            classify_event(&map, sync, Path::new("/repos/statecraft/src/Button.tsx"), false),
            EventRoute::LiveBuild("statecraft-admin".into()),
        );
        assert_eq!(
            classify_event(&map, sync, Path::new("/repos/statecraft/statecraft.admin.yaml"), false),
            EventRoute::LiveBuild("statecraft-admin".into()),
        );
    }

    #[test]
    fn churn_and_dir_events_inside_repo_are_dropped() {
        let map = roots(&[("/repos/primer", "primer-react")]);
        let sync = Path::new("/sync");
        // Ignored-dir churn never schedules a build…
        assert_eq!(
            classify_event(
                &map,
                sync,
                Path::new("/repos/primer/node_modules/react/index.js"),
                false,
            ),
            EventRoute::Drop,
        );
        // …including nx's per-run task-graph churn (#277), which is pinned at
        // the routing level and not just on the predicate, because the route is
        // what actually schedules the build.
        assert_eq!(
            classify_event(
                &map,
                sync,
                Path::new("/repos/primer/.nx/workspace-data/project-graph.json~6f9f8d13"),
                false,
            ),
            EventRoute::Drop,
        );
        // …and neither do directory-level events (pnpm second-leg fix),
        // including the repo root itself.
        assert_eq!(
            classify_event(&map, sync, Path::new("/repos/primer/src"), true),
            EventRoute::Drop,
        );
        assert_eq!(
            classify_event(&map, sync, Path::new("/repos/primer"), true),
            EventRoute::Drop,
        );
    }

    #[test]
    fn slug_for_path_prefers_longest_prefix() {
        let map = roots(&[
            ("/mono", "outer"),
            ("/mono/packages/ui", "inner-ui"),
        ]);
        assert_eq!(
            slug_for_path(&map, Path::new("/mono/packages/ui/src/Button.tsx")),
            Some("inner-ui".to_string()),
        );
        assert_eq!(
            slug_for_path(&map, Path::new("/mono/apps/web/page.tsx")),
            Some("outer".to_string()),
        );
        assert_eq!(slug_for_path(&map, Path::new("/elsewhere/file.ts")), None);
    }
}

async fn handle_path(
    engine: Arc<WorkspaceSyncEngine>,
    local_roots: &LocalRoots,
    sync_root: &Path,
    path: &Path,
) -> Result<()> {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return Ok(());
    };
    if name.starts_with('.') || name.ends_with(".tmp") {
        return Ok(());
    }
    // pnpm's atomic-write pattern is `<dir>/_tmp_<pid>_<hex>`;
    // pnpm renames the temp into place after a successful write to
    // package.json / pnpm-lock.yaml / .pnpm-store metadata. The temp
    // files appear at the repo root during `pnpm install`, so without
    // this filter every workspace-build-driven install spawns a fresh
    // wave of events that re-trigger the build → install → events
    // loop. Conservative: only matches the literal `_tmp_` prefix
    // (not `_tmp` or `_tmpfoo`) so legitimate user-named files with
    // `_tmp_*` are still surfaced if anyone has them.
    if name.starts_with("_tmp_") {
        return Ok(());
    }

    // Dispatch precedence (repo match before yaml, dir/churn filters)
    // lives in `classify_event` — see its docs for the why, including
    // the #172 manifest-routing fix.
    let route = {
        let map = lock_recover(&local_roots);
        classify_event(&map, sync_root, path, path.is_dir())
    };
    match route {
        EventRoute::Drop => {
            debug!("[ws-watcher] dropped event at {}", path.display());
            Ok(())
        }
        EventRoute::SyncYaml => handle_yaml_path(engine, path).await,
        EventRoute::LiveBuild(slug) => {
            // `statecraft live build` and the tray's Rebuild button both reach
            // us as an mtime bump on `statecraft.yaml`, which is byte-identical
            // to a save. The marker they leave beside it is the only thing that
            // distinguishes "a human is waiting for this" from "prettier ran";
            // see `manual_trigger`. Consumed here, so one request buys one
            // promoted build.
            //
            // Claimed before the echo check, and exempt from it: someone
            // sitting there watching a rebuild gets one even if the request
            // landed mid-build on a path our last build also wrote.
            let manual =
                crate::live_source::manual_trigger::take_manual_request(&engine.workspace_id, &slug);

            // Today's events are the candidate echoes for the next build, so
            // record every one, including the ones suppressed below.
            crate::live_source::build_echo::note_event(&engine.workspace_id, &slug, path);

            // Our own build writes inside the repo it is building: a lockfile
            // the package manager rewrote and `LockfileGuard` rewrote back,
            // or whatever the author's plugins regenerate. Reading that back
            // as a save is a rebuild loop that never ends. Same class as the
            // `_tmp_` filter above and `is_suppressed` on the YAML route; see
            // `build_echo` for why it is a path set and not a filename list.
            if !manual
                && crate::live_source::build_echo::is_build_echo(&engine.workspace_id, &slug, path)
            {
                debug!(
                    "[ws-watcher] suppressed (our own build wrote it): {}",
                    path.display()
                );
                return Ok(());
            }
            // Builds kept changing files that started the next build, and the
            // user has been told. A change during a build no longer starts one.
            if !manual && crate::live_source::build_echo::loop_stopped_now(&engine.workspace_id, &slug) {
                debug!(
                    "[ws-watcher] not rebuilding {slug} (rebuild loop stopped): {}",
                    path.display()
                );
                return Ok(());
            }
            // INFO, not debug. Every watcher-driven build was scheduled by a
            // `debug!` line, and the daemon's log carries no DEBUG at all — so
            // when three repos rebuilt 9,738 times in 8.5 hours (#273) nothing
            // said why, and the cause was read as "something we cannot see".
            // Placed after the suppression check, so the volume is one line per
            // real save rather than one per echo.
            info!(
                "[ws-watcher] local-source change for slug={slug} at {} (manual={manual})",
                path.display()
            );
            let trigger = if manual {
                BuildTrigger::Manual
            } else {
                BuildTrigger::Watch
            };
            if manual {
                // A person asked, so this is never a turn of a rebuild loop.
                engine.schedule_live_build_with(slug, trigger);
            } else {
                engine.schedule_live_build_for_change(slug, trigger, path.to_path_buf());
            }
            Ok(())
        }
    }
}

/// Existing YAML-edit dispatch (unchanged from the single-root version).
/// Hoisted out so the multi-root entry point stays readable.
async fn handle_yaml_path(engine: Arc<WorkspaceSyncEngine>, path: &Path) -> Result<()> {
    if engine.is_suppressed(path) {
        debug!("[ws-watcher] suppressed (self-echo): {}", path.display());
        return Ok(());
    }

    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return Ok(());
    };
    let slug = name.trim_end_matches(".yaml").to_string();
    let Some(known) = engine.known_for_slug(&slug) else {
        debug!(
            "[ws-watcher] unknown slug {} — ignoring (UI is the only path to create rows)",
            slug
        );
        return Ok(());
    };
    if known.builtin_key.is_some() {
        debug!("[ws-watcher] built-in slug {} — read-only, ignoring", slug);
        return Ok(());
    }

    let new_yaml = match std::fs::read_to_string(path) {
        Ok(s) => s,
        Err(err) => {
            if err.kind() == std::io::ErrorKind::NotFound {
                return Ok(());
            }
            return Err(err).with_context(|| format!("reading {}", path.display()));
        }
    };
    if new_yaml == known.yaml {
        return Ok(());
    }

    debug!(
        "[ws-watcher] pushing local edit for {} ({} bytes)",
        slug,
        new_yaml.len()
    );
    engine
        .client()
        .update_design_system(&known.id, None, Some(&new_yaml))
        .await
        .with_context(|| format!("updating {slug}"))?;
    engine.record_local_edit(&slug, new_yaml.clone());
    engine.stamp_written(PathBuf::from(path));

    engine.schedule_validate(slug, new_yaml);

    Ok(())
}
