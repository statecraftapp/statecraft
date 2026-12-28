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
use notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_full::{new_debouncer, DebouncedEvent, Debouncer, RecommendedCache};
use tokio::time::sleep;
use tracing::{debug, error, info, warn};

use crate::live_source::registry;
use crate::locks::lock_recover;
use crate::workspace_sync_engine::{BuildTrigger, WorkspaceSyncEngine};

type SharedDebouncer = Arc<Mutex<Debouncer<RecommendedWatcher, RecommendedCache>>>;
type LocalRoots = Arc<Mutex<HashMap<PathBuf, String>>>;
/// Repo roots already logged as missing, so the 5s reconcile doesn't repeat
/// the same warning indefinitely. Cleared when a root reappears.
type WarnedMissing = Arc<Mutex<HashSet<PathBuf>>>;

/// How often the reconcile loop re-reads the registry to pick up new
/// `init-live` registrations from another terminal.
const RECONCILE_INTERVAL: Duration = Duration::from_secs(5);

/// Path components that never trigger live rebuilds (tooling caches, build
/// outputs, install churn). Re-exported so the startup mtime walk in
/// [`crate::live_source::build_loop`] shares the same exclusion list.
pub const IGNORED_DIR_NAMES: &[&str] = &[
    "node_modules",
    ".git",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
    // nx rewrites `.nx/workspace-data/*~<8-hex>` on every invocation with fresh
    // hashes, so neither dotfile filtering nor path-based `build_echo` catches it.
    ".nx",
    // Nuxt 3 build output (plain `output` can be user source).
    ".output",
    ".cache",
    "dist",
    "build",
    "out",
    "coverage",
    // Postinstall scripts (e.g. husky) write here mid-install.
    ".husky",
    // Yarn 4 cache/install-state churn during install.
    ".yarn",
    // pnpm content store churn during install.
    ".pnpm-store",
    ".statecraft",
    ".statecraft-import-scratch",
    ".statecraft-live-build",
    ".statecraft-ci-build",
    // Legacy scratch dir name kept during rename transition.
    ".statecraft-local-build",
    // Panda CSS codegen default output dirs; rewritten before every Vite build.
    "styled-system",
    "styled-system-studio",
];

pub struct WorkspaceFolderWatcher {
    _debouncer: SharedDebouncer,
    reconcile_handle: tokio::task::JoinHandle<()>,
}

impl WorkspaceFolderWatcher {
    /// Start watching `engine.ds_folder` and all locally registered `kind: live`
    /// repo roots. `sync_root` is passed to [`classify_event`] so a sync folder
    /// nested inside a live repo root does not trigger rebuild loops on daemon
    /// writes (`_status.md`, project JSON, `states/*.jsx`).
    pub fn start(engine: Arc<WorkspaceSyncEngine>, sync_root: PathBuf) -> Result<Self> {
        let folder = engine.ds_folder.clone();
        let workspace_id = engine.workspace_id.clone();
        let engine_for_cb = Arc::clone(&engine);

        // path -> slug map shared between the watch callback and reconcile task.
        let local_roots: LocalRoots = Arc::new(Mutex::new(HashMap::new()));
        let local_roots_for_cb = Arc::clone(&local_roots);

        let sync_root = Arc::new(sync_root);
        let sync_root_for_cb = Arc::clone(&sync_root);

        let warned_missing: WarnedMissing = Arc::new(Mutex::new(HashSet::new()));

        let rt = tokio::runtime::Handle::current();

        #[cfg(target_os = "linux")]
        let debouncer_weak: Arc<std::sync::OnceLock<std::sync::Weak<Mutex<Debouncer<RecommendedWatcher, RecommendedCache>>>>> =
            Arc::new(std::sync::OnceLock::new());
        #[cfg(target_os = "linux")]
        let debouncer_weak_for_cb = Arc::clone(&debouncer_weak);

        let debouncer_inner = new_debouncer(
            Duration::from_millis(150),
            None,
            move |res: Result<Vec<DebouncedEvent>, Vec<notify::Error>>| {
                let events = match res {
                    Ok(e) => e,
                    Err(errs) => {
                        for err in errs {
                            if matches!(err.kind, notify::ErrorKind::MaxFilesWatch) {
                                warn!(
                                    "ws watcher hit OS inotify watch limit — \
                                     increase fs.inotify.max_user_watches: {err}"
                                );
                            } else {
                                warn!("ws watcher error: {err}");
                            }
                        }
                        return;
                    }
                };
                let engine = Arc::clone(&engine_for_cb);
                let local_roots = Arc::clone(&local_roots_for_cb);
                let sync_root = Arc::clone(&sync_root_for_cb);
                #[cfg(target_os = "linux")]
                let debouncer_weak = Arc::clone(&debouncer_weak_for_cb);
                rt.spawn(async move {
                    for ev in events {
                        #[cfg(target_os = "linux")]
                        let maybe_new_dir = should_watch_linux_dir_event(&ev.kind);
                        for path in &ev.paths {
                            #[cfg(target_os = "linux")]
                            if maybe_new_dir && path.is_dir() {
                                let repo_root = {
                                    let map = lock_recover(&local_roots);
                                    repo_root_for_path(&map, path)
                                };
                                if let Some(root) = repo_root {
                                    if path != &root && !is_ignored_repo_dir(&root, path) {
                                        if let Some(deb) =
                                            debouncer_weak.get().and_then(|w| w.upgrade())
                                        {
                                            let mut guard = lock_recover(&deb);
                                            if let Err(err) =
                                                watch_repo_root_linux(&mut guard, path)
                                            {
                                                warn!(
                                                    "[ws-watcher] watching new subdir {} failed: {err:#}",
                                                    path.display()
                                                );
                                            }
                                        }
                                    }
                                }
                            }
                            // Catch panics per path so one failure logs and does not abort the batch.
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
        #[cfg(target_os = "linux")]
        let _ = debouncer_weak.set(Arc::downgrade(&debouncer));

        lock_recover(&debouncer)
            .watch(&folder, RecursiveMode::NonRecursive)
            .with_context(|| format!("watching {}", folder.display()))?;

        // Initial seed of local-source watches; missing repos log and continue.
        reconcile_local_roots(
            &debouncer,
            &local_roots,
            &workspace_id,
            &engine,
            &warned_missing,
            ReconcilePhase::Seed,
        );

        // Periodic reconcile picks up new registrations without a daemon restart.
        let reconcile_debouncer = Arc::clone(&debouncer);
        let reconcile_local_roots_handle = Arc::clone(&local_roots);
        let reconcile_workspace = workspace_id.clone();
        let reconcile_engine = Arc::clone(&engine);
        let reconcile_warned_missing = Arc::clone(&warned_missing);
        let reconcile_handle = tokio::spawn(async move {
            loop {
                sleep(RECONCILE_INTERVAL).await;
                // Catch panics so the unawaited reconcile task does not silently die.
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

    /// Whether the live-source reconcile task is still running (reported in daemon health).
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

/// Actions a reconcile tick derives by diffing `local_roots` against the registry.
#[derive(Debug, Default, PartialEq, Eq)]
struct ReconcileDiff {
    /// Present in registry but not yet in `local_roots`: watch, insert, and
    /// schedule a build (on `Tick` only).
    to_watch: Vec<(PathBuf, String)>,
    /// Already watched but slug changed: reroute map entry and schedule a build.
    to_update: Vec<(PathBuf, String)>,
    /// No longer in registry: drop from `local_roots`.
    to_drop: Vec<PathBuf>,
}

/// Which pass of the routing reconcile we're in.
///
/// `local_roots` starts empty on startup, so `Seed` sees every registered repo
/// as newly watched; it must not schedule builds because the boot decision
/// belongs to `build_loop::resume_live_builds_if_needed`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReconcilePhase {
    /// One-shot pass inside `WorkspaceFolderWatcher::start`.
    Seed,
    /// Subsequent `RECONCILE_INTERVAL` ticks.
    Tick,
}

/// Only `Tick` may schedule builds; `Seed` only registers OS watches.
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

#[cfg(any(target_os = "linux", test))]
fn should_watch_linux_dir_event(kind: &notify::EventKind) -> bool {
    matches!(
        kind,
        notify::EventKind::Create(_)
            | notify::EventKind::Modify(notify::event::ModifyKind::Name(_))
    )
}

#[cfg(any(target_os = "linux", test))]
fn repo_root_for_path(map: &HashMap<PathBuf, String>, path: &Path) -> Option<PathBuf> {
    let mut best: Option<(usize, PathBuf)> = None;
    for root in map.keys() {
        if path.starts_with(root) {
            let depth = root.components().count();
            if best.as_ref().map(|(d, _)| depth > *d).unwrap_or(true) {
                best = Some((depth, root.clone()));
            }
        }
    }
    best.map(|(_, r)| r)
}

#[cfg(any(target_os = "linux", test))]
fn is_ignored_repo_dir(repo_root: &Path, path: &Path) -> bool {
    let rel = path.strip_prefix(repo_root).unwrap_or(path);
    rel.components().any(|c| {
        let Some(name) = c.as_os_str().to_str() else {
            return false;
        };
        IGNORED_DIR_NAMES.contains(&name) || name == "target"
    })
}

/// Register OS watches for a live design-system repository root.
///
/// On macOS, FSEvents uses a single stream for the whole tree, so
/// `RecursiveMode::Recursive` is cheap. On Linux, `inotify` allocates one watch
/// descriptor per subdirectory; blindly recursing into `node_modules/` and
/// `.git/` exhausts `fs.inotify.max_user_watches` (`ENOSPC`). We therefore walk
/// the tree on Linux skipping `IGNORED_DIR_NAMES` (plus `target`) and register
/// `RecursiveMode::NonRecursive` watches on each remaining directory.
fn watch_repo_root(
    debouncer: &mut Debouncer<RecommendedWatcher, RecommendedCache>,
    root: &Path,
) -> Result<()> {
    #[cfg(target_os = "linux")]
    {
        watch_repo_root_linux(debouncer, root)
    }
    #[cfg(not(target_os = "linux"))]
    {
        debouncer
            .watch(root, RecursiveMode::Recursive)
            .with_context(|| format!("watching {}", root.display()))
    }
}

#[cfg(target_os = "linux")]
fn watch_repo_root_linux(
    debouncer: &mut Debouncer<RecommendedWatcher, RecommendedCache>,
    root: &Path,
) -> Result<()> {
    let walker = ignore::WalkBuilder::new(root)
        .hidden(false)
        .git_ignore(false)
        .git_global(false)
        .git_exclude(false)
        .parents(false)
        .follow_links(false)
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            if !entry.file_type().is_some_and(|ft| ft.is_dir()) {
                return false;
            }
            let Some(name) = entry.file_name().to_str() else {
                return true;
            };
            !IGNORED_DIR_NAMES.contains(&name) && name != "target"
        })
        .build();

    let mut watched = 0usize;
    for entry in walker {
        let Ok(entry) = entry else {
            continue;
        };
        if !entry.file_type().is_some_and(|ft| ft.is_dir()) {
            continue;
        }
        if let Err(err) = debouncer.watch(entry.path(), RecursiveMode::NonRecursive) {
            if matches!(err.kind, notify::ErrorKind::MaxFilesWatch) {
                anyhow::bail!(
                    "watching {} hit the OS inotify watch limit after {watched} directories. \
                     Increase fs.inotify.max_user_watches (e.g. `sudo sysctl fs.inotify.max_user_watches=524288`): {err}",
                    root.display()
                );
            }
            // Subdirectory may have vanished mid-walk; only fail if the root itself fails.
            if entry.depth() == 0 {
                return Err(anyhow::Error::new(err)
                    .context(format!("watching {}", root.display())));
            }
            debug!(
                "[ws-watcher] skipping subdir {} during linux watch walk: {err}",
                entry.path().display()
            );
            continue;
        }
        watched += 1;
    }
    debug!(
        "[ws-watcher] registered {watched} non-recursive inotify watch(es) under {}",
        root.display()
    );
    Ok(())
}

/// Sync `local_roots` to the registry. OS watches for dropped roots are left
/// in place (`notify` has no stable cross-platform per-path unwatch, and
/// unmapped events are dropped).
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

    let desired: HashMap<PathBuf, String> = entries
        .into_iter()
        .map(|e| (e.repo_root, e.slug))
        .collect();

    // Clear warned-missing entries for roots that reappeared so a future
    // disappearance warns again.
    {
        let mut warned = lock_recover(&warned_missing);
        warned.retain(|root| !root.is_dir());
    }

    let current = lock_recover(&local_roots).clone();
    let diff = reconcile_diff(&current, &desired);

    let mut added = 0usize;
    let mut updated = 0usize;
    let mut dropped = 0usize;

    for (root, slug) in &diff.to_watch {
        if !root.is_dir() {
            if lock_recover(&warned_missing).insert(root.clone()) {
                warn!(
                    "[ws-watcher] registered repo {} no longer exists — skipping until next init-live",
                    root.display(),
                );
            }
            continue;
        }
        let watch_result = {
            let mut guard = lock_recover(&debouncer);
            watch_repo_root(&mut guard, root)
        };
        match watch_result {
            Ok(()) => {
                lock_recover(&local_roots).insert(root.clone(), slug.clone());
                added += 1;
                debug!(
                    "[ws-watcher] now watching local repo {} for slug {}",
                    root.display(),
                    slug,
                );
                // On `Tick`, nudge an initial build immediately instead of
                // waiting for the next Backend poll cycle (`BuildSlot::Pending`
                // deduplicates). On `Seed`, boot builds are owned by the
                // marker-gated resume sweep.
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

    for (root, slug) in &diff.to_update {
        lock_recover(&local_roots).insert(root.clone(), slug.clone());
        updated += 1;
        if may_schedule {
            tracing::info!(
                "[ws-watcher] slug for watched repo {} changed → `{}`; rerouting + scheduling build",
                root.display(),
                slug,
            );
            engine.clone().schedule_live_build(slug.clone());
        }
    }

    for root in &diff.to_drop {
        lock_recover(&local_roots).remove(root);
        dropped += 1;
        debug!(
            "[ws-watcher] repo {} no longer registered — dropped from routing map",
            root.display(),
        );
    }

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

/// Map an event path back to a registered slug by longest matching `repo_root`
/// prefix (handles nested monorepo registrations).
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

/// Where a watcher event should be dispatched.
#[derive(Debug, PartialEq, Eq)]
enum EventRoute {
    Drop,
    /// File change inside a registered `kind: live` repo, rebuild slug.
    LiveBuild(String),
    /// Design-system YAML in the workspace sync folder, push to Backend.
    SyncYaml,
}

/// Routing precedence for a single (already name-filtered) event path:
///
/// 1. Paths inside a registered repo root (excluding `sync_root`, directories,
///    and ignored dirs) route to `LiveBuild`. This must precede the `.yaml`
///    branch so edits/touches to a repo's `statecraft.yaml` trigger a rebuild
///    rather than being dropped by the sync-folder YAML handler.
/// 2. `is_dir` events are dropped on the repo path (FSEvents emits parent dir
///    events alongside child file events, and unlinking pnpm `_tmp_*` files
///    touches the repo root dir; deleted files have `is_dir() == false`).
/// 3. Paths inside `sync_root` are excluded from `LiveBuild` so a sync folder
///    nested inside a live repo doesn't loop on `_status.md` writes; `*.yaml`
///    inside `sync_root` still falls through to `SyncYaml` (guarded by its own
///    self-echo check).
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
        assert!(is_ignored_path(&repo.join(".statecraft-live-build/slug/dist/bundle.js")));
        assert!(is_ignored_path(&repo.join("styled-system/helpers.mjs")));
        assert!(is_ignored_path(&repo.join("styled-system/css/css.mjs")));
        assert!(is_ignored_path(&repo.join("styled-system-studio/index.html")));
        assert!(is_ignored_path(&repo.join(".output/server/index.mjs")));
    }

    #[test]
    fn is_ignored_path_catches_nx_workspace_data_churn() {
        let repo = Path::new("/repo");
        assert!(is_ignored_path(
            &repo.join(".nx/workspace-data/project-graph.json~6f9f8d13")
        ));
        assert!(is_ignored_path(
            &repo.join(".nx/workspace-data/file-map.json~5270c3fc")
        ));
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
        // The dot is on the directory, not the filename, so filename-level
        // filters in `handle_path` let these through; `is_ignored_path` must catch them.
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
        let repo = Path::new("/repo");
        assert!(!is_ignored_path(&repo.join("src/components/Button.tsx")));
        assert!(!is_ignored_path(&repo.join("statecraft-entry.tsx")));
        assert!(!is_ignored_path(&repo.join("statecraft-frame.vue")));
        assert!(!is_ignored_path(&repo.join("package.json")));
        assert!(!is_ignored_path(&repo.join(".yarnrc.yml"))); // sibling of .yarn, NOT inside
        assert!(!is_ignored_path(&repo.join("nx.json")));
        // `.output` is ignored; a plain `output` directory is ordinary source.
        assert!(!is_ignored_path(&repo.join("src/output/format.ts")));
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
        let current = roots(&[
            ("/repos/grommet", "grommet"),
            ("/repos/neo", "neo-brutalism"),
        ]);
        let desired = roots(&[
            ("/repos/grommet", "grommet-storybook"),
            ("/repos/neo", "neo-brutalism"),
            ("/repos/carbon", "carbon"),
        ]);

        let diff = reconcile_diff(&current, &desired);

        assert_eq!(
            diff.to_watch,
            vec![(PathBuf::from("/repos/carbon"), "carbon".to_string())],
        );
        assert_eq!(
            diff.to_update,
            vec![(
                PathBuf::from("/repos/grommet"),
                "grommet-storybook".to_string(),
            )],
        );
        assert!(diff.to_drop.is_empty());
    }

    #[test]
    fn reconcile_diff_drops_unregistered_root() {
        let current = roots(&[("/repos/grommet", "grommet")]);
        let desired = roots(&[]);

        let diff = reconcile_diff(&current, &desired);

        assert!(diff.to_watch.is_empty());
        assert!(diff.to_update.is_empty());
        assert_eq!(diff.to_drop, vec![PathBuf::from("/repos/grommet")]);
    }

    #[test]
    fn reconcile_diff_steady_state_is_noop() {
        let map = roots(&[("/repos/grommet", "grommet")]);
        let diff = reconcile_diff(&map, &map);
        assert_eq!(diff, ReconcileDiff::default());
    }

    #[test]
    fn the_seed_pass_never_schedules_a_build() {
        assert!(!should_schedule(ReconcilePhase::Seed));
    }

    #[test]
    fn a_later_tick_still_schedules_a_freshly_registered_slug() {
        assert!(should_schedule(ReconcilePhase::Tick));
    }

    #[test]
    fn the_phase_does_not_change_what_gets_watched() {
        let current = roots(&[]);
        let desired = roots(&[("/repos/grommet", "grommet")]);
        let diff = reconcile_diff(&current, &desired);
        assert_eq!(diff.to_watch.len(), 1, "the seed still takes the watch");
        assert!(diff.to_update.is_empty());
        assert!(diff.to_drop.is_empty());
    }

    #[test]
    fn warned_missing_dedupes_then_rewarns_after_reappear() {
        let existing = std::env::temp_dir(); // a real directory
        let missing = existing.join("statecraft-sc189-does-not-exist");
        assert!(!missing.exists());

        let mut warned: HashSet<PathBuf> = HashSet::new();

        assert!(warned.insert(missing.clone()), "first sighting warns");
        assert!(!warned.insert(missing.clone()), "repeat sighting deduped");

        warned.insert(existing.clone());
        warned.retain(|root| !root.is_dir());
        assert!(warned.contains(&missing), "still-missing root stays warned");
        assert!(
            !warned.contains(&existing),
            "reappeared root cleared → can re-warn",
        );

        assert!(
            warned.insert(existing.clone()),
            "re-disappearance warns once more",
        );
    }

    #[test]
    fn manifest_inside_repo_routes_to_live_build() {
        let map = roots(&[("/repos/primer", "primer-react")]);
        let sync = Path::new("/sync");
        assert_eq!(
            classify_event(&map, sync, Path::new("/repos/primer/statecraft.yaml"), false),
            EventRoute::LiveBuild("primer-react".into()),
        );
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
        assert_eq!(
            classify_event(&map, sync, Path::new("/sync/my-workspace/notes.md"), false),
            EventRoute::Drop,
        );
    }

    /// A sync folder nested inside a live repo must not trigger live builds on
    /// daemon output writes, while real source edits and the repo manifest still do.
    #[test]
    fn writes_into_nested_sync_folder_do_not_trigger_builds() {
        let map = roots(&[("/repos/statecraft", "statecraft-admin")]);
        let sync = Path::new("/repos/statecraft/status");
        assert_eq!(
            classify_event(
                &map,
                sync,
                Path::new("/repos/statecraft/status/admin/_design-systems/_status.md"),
                false,
            ),
            EventRoute::Drop,
        );
        assert_eq!(
            classify_event(
                &map,
                sync,
                Path::new("/repos/statecraft/status/admin/some-project/states/idle.jsx"),
                false,
            ),
            EventRoute::Drop,
        );
        assert_eq!(
            classify_event(
                &map,
                sync,
                Path::new("/repos/statecraft/status/admin/_design-systems/statecraft-admin.yaml"),
                false,
            ),
            EventRoute::SyncYaml,
        );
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
        assert_eq!(
            classify_event(
                &map,
                sync,
                Path::new("/repos/primer/node_modules/react/index.js"),
                false,
            ),
            EventRoute::Drop,
        );
        assert_eq!(
            classify_event(
                &map,
                sync,
                Path::new("/repos/primer/.nx/workspace-data/project-graph.json~6f9f8d13"),
                false,
            ),
            EventRoute::Drop,
        );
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

    #[test]
    fn linux_dir_watch_gates_event_kinds_and_relative_ignored_dirs() {
        assert!(should_watch_linux_dir_event(&notify::EventKind::Create(
            notify::event::CreateKind::Folder
        )));
        assert!(should_watch_linux_dir_event(&notify::EventKind::Modify(
            notify::event::ModifyKind::Name(notify::event::RenameMode::To)
        )));
        assert!(!should_watch_linux_dir_event(&notify::EventKind::Modify(
            notify::event::ModifyKind::Metadata(notify::event::MetadataKind::WriteTime)
        )));
        assert!(!should_watch_linux_dir_event(&notify::EventKind::Remove(
            notify::event::RemoveKind::Folder
        )));

        // A repo living under a parent folder named `build` or `target` must still
        // watch new non-ignored subdirectories inside the repo.
        let repo = Path::new("/home/alice/build/my-ds");
        let map = roots(&[("/home/alice/build/my-ds", "my-ds")]);
        assert_eq!(
            repo_root_for_path(&map, Path::new("/home/alice/build/my-ds/src/ui")).as_deref(),
            Some(repo)
        );
        assert!(!is_ignored_repo_dir(repo, Path::new("/home/alice/build/my-ds/src/ui")));
        assert!(is_ignored_repo_dir(
            repo,
            Path::new("/home/alice/build/my-ds/node_modules/pkg")
        ));
        assert!(is_ignored_repo_dir(
            repo,
            Path::new("/home/alice/build/my-ds/target/debug")
        ));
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
    // pnpm atomic-write temp files (`_tmp_<pid>_<hex>`) appear at the repo root
    // during `pnpm install`; skip so installs don't re-trigger builds.
    if name.starts_with("_tmp_") {
        return Ok(());
    }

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
            // Claim before the echo check: a manual rebuild request (marker
            // beside the manifest mtime bump) is exempt from echo suppression.
            let manual =
                crate::live_source::manual_trigger::take_manual_request(&engine.workspace_id, &slug);

            // Record every event as a candidate echo for the next build.
            crate::live_source::build_echo::note_event(&engine.workspace_id, &slug, path);

            // Suppress files our own build wrote (e.g. LockfileGuard restores
            // or repo plugin outputs) so builds don't re-trigger themselves.
            if !manual
                && crate::live_source::build_echo::is_build_echo(&engine.workspace_id, &slug, path)
            {
                debug!(
                    "[ws-watcher] suppressed (our own build wrote it): {}",
                    path.display()
                );
                return Ok(());
            }
            if !manual && crate::live_source::build_echo::loop_stopped_now(&engine.workspace_id, &slug) {
                debug!(
                    "[ws-watcher] not rebuilding {slug} (rebuild loop stopped): {}",
                    path.display()
                );
                return Ok(());
            }
            // Logged at INFO (after echo suppression) so watcher-triggered
            // builds are visible in default daemon logs.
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
                // Manual requests bypass rebuild-loop tracking.
                engine.schedule_live_build_with(slug, trigger);
            } else {
                engine.schedule_live_build_for_change(slug, trigger, path.to_path_buf());
            }
            Ok(())
        }
    }
}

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
