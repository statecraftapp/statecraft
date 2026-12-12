//! Build-and-publish action that runs each time the watcher fires for a
//! `kind: live` slug.
//!
//! Pipeline (per fire):
//!   1. Look up the registry entry → repo root.
//!   2. Load the sidecar entry → entry path + optional frame-component path.
//!   3. Read current `publishedBundle` metadata from in-memory `known`
//!      (no extra network round-trip).
//!   4. Run `bundler::build_live_bundle` against the warm scratch dir.
//!   5. SHA-256 the JS + CSS bytes. If JS hash matches the row's previous
//!      `jsHash`, skip the upload — no-op rebuild after a save that didn't
//!      actually change the output (formatter pass, comment edit, etc.).
//!   6. Otherwise: presigned URL → PUT JS + (optional) CSS → call
//!      `designSystems:publishLiveBundle`.
//!   7. Optimistically update the engine's `known.published_bundle` so a
//!      second debounced fire that lands before the next poll doesn't
//!      re-upload the same bytes.
//!   8. Regenerate `_design-systems/_status.md` (current writer is the
//!      validator-status one; per the plan a Phase 4 follow-up extends it
//!      to surface "last published Xm ago").
//!
//! On bundle failure the bundle pointer is not touched, so collaborators
//! keep rendering the last-good bundle. The error path returns an
//! `ImportError` shape so callers (and a future status writer) can format
//! the classified Vite log excerpt for `_status.md`.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use sha2::{Digest, Sha256};
use tracing::{debug, info, warn};

use super::manifest::load_manifest;
use super::{registry, scope_detect, sidecar};
use crate::convex_client::{
    BuildStateUpdate, BundleAssetUpload, DesignSystemStatus, DesignSystemStatusError,
    PublishedBundle,
};
use crate::importer::bundler::{build_live_bundle, LIVE_SCRATCH_DIR};
use crate::importer::ImportError;
use crate::workspace_sync_engine::WorkspaceSyncEngine;
use crate::workspace_watcher::is_ignored_path;

/// Ceiling on live builds running at once, across every workspace engine.
///
/// `schedule_live_build` collapses duplicates per slug and nothing collapses
/// across them, so N registered repos meant N simultaneous installs and Vite
/// runs: 37, on the machine that reported issue #265. The one pre-existing
/// global lock, `bundler::scratch_install_mutex`, covers the scratch `npm
/// install` and nothing else, which is the cheapest phase of a build.
///
/// Deliberately small. These are not CPU-bound tasks we want to saturate the
/// box with; they are multi-minute installs and bundles competing with the
/// editor the user is looking at.
const DEFAULT_MAX_CONCURRENT_BUILDS: usize = 2;

/// Overrides [`DEFAULT_MAX_CONCURRENT_BUILDS`]. Unset, unparseable or `0` all
/// fall back to the default. `0` especially: a zero-permit semaphore deadlocks
/// every build forever, and "I set it to nothing" should not be a way to reach
/// that.
const MAX_CONCURRENT_BUILDS_ENV: &str = "STATECRAFT_MAX_CONCURRENT_BUILDS";

pub(crate) fn max_concurrent_builds(raw: Option<&str>) -> usize {
    raw.and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(DEFAULT_MAX_CONCURRENT_BUILDS)
}

/// Permits for watcher-driven builds. Process-global, in the shape of
/// `bundler::scratch_install_mutex`. An `Arc` because a build holds its permit
/// across `.await` points and `acquire_owned` is the form that allows that.
fn build_permits() -> std::sync::Arc<tokio::sync::Semaphore> {
    static PERMITS: std::sync::OnceLock<std::sync::Arc<tokio::sync::Semaphore>> =
        std::sync::OnceLock::new();
    std::sync::Arc::clone(PERMITS.get_or_init(|| {
        let n = max_concurrent_builds(std::env::var(MAX_CONCURRENT_BUILDS_ENV).ok().as_deref());
        tracing::debug!("live builds capped at {n} concurrent");
        std::sync::Arc::new(tokio::sync::Semaphore::new(n))
    }))
}

/// One permit reserved for a build the user asked for by name.
///
/// Tokio semaphores are FIFO, so without a lane of its own a manual rebuild
/// queues behind whatever backlog is already waiting, which is the same
/// complaint moved from "the daemon is deaf" to "the daemon is busy".
fn manual_permits() -> std::sync::Arc<tokio::sync::Semaphore> {
    static PERMIT: std::sync::OnceLock<std::sync::Arc<tokio::sync::Semaphore>> =
        std::sync::OnceLock::new();
    std::sync::Arc::clone(PERMIT.get_or_init(|| std::sync::Arc::new(tokio::sync::Semaphore::new(1))))
}

/// Take a build slot, preferring the reserved lane for a manual trigger.
///
/// Returns an owned permit so the caller holds it for the whole build and
/// releases it on every exit path, including a panic. `try_acquire_owned` for
/// the manual lane, never `acquire_owned`: if another manual build already has
/// it, falling through to the shared pool is right, since the lane exists to
/// jump the queue rather than to serialise manual builds behind each other.
pub(crate) async fn acquire_build_slot(manual: bool) -> tokio::sync::OwnedSemaphorePermit {
    if manual {
        if let Ok(permit) = manual_permits().try_acquire_owned() {
            return permit;
        }
    }
    build_permits()
        .acquire_owned()
        .await
        .expect("the build semaphore is never closed")
}

/// Filename used for the per-slug build marker. Lives at
/// `<repo>/.statecraft-live-build/<slug>/last-built.json` and records the
/// max mtime under `repo_root` (excluding ignored dirs) at the time of the
/// last successful publish. On daemon resume we walk the same tree and
/// compare. If anything is newer, schedule a rebuild without waiting for a
/// file event.
const BUILD_MARKER_FILENAME: &str = "last-built.json";

#[derive(Debug)]
pub enum BuildOutcome {
    /// Bundle bytes changed and were uploaded; pointer rotated server-side.
    Published {
        js_hash: String,
        js_size: usize,
        css_size: Option<usize>,
    },
    /// Build succeeded but produced byte-identical output — no upload needed.
    NoChange { js_hash: String },
    /// Build was interrupted by the tray's `ExitRequested` shutdown; the
    /// subprocess group was SIGTERMed. Treated as a no-op: bundle pointer
    /// untouched and no failure surfaced in `_status.md`. The engineer's
    /// next live build (after restarting the tray) will produce the real
    /// result. See `process_registry::BuildProcessRegistry::shutdown_all`.
    CancelledByShutdown,
}

#[derive(Debug, thiserror::Error)]
pub enum BuildError {
    /// Sidecar / registry / row not in a state we can build from. Usually
    /// indicates a stale registry entry (engineer moved the repo) or that
    /// the slug isn't `kind: live` after all.
    #[error("setup error: {0}")]
    Setup(String),
    /// Vite or its toolchain failed. Carries the classified `ImportError`
    /// so a `_status.md` writer can surface the title + log excerpt.
    #[error("build failed: {0}")]
    Build(#[from] Box<ImportError>),
    /// Convex upload or mutation failed. Probably transient; the next
    /// debounced fire will retry.
    #[error("publish failed: {0}")]
    Publish(#[source] anyhow::Error),
}

/// Run one build for `slug`. Caller is the engine's debounce machinery
/// in [`crate::workspace_sync_engine::WorkspaceSyncEngine::schedule_live_build`];
/// errors are logged and surfaced via `_status.md` (a Phase 4 follow-up
/// promotes them into the structured status field).
pub async fn run_live_build(
    engine: &WorkspaceSyncEngine,
    slug: &str,
    run_install_scripts: bool,
) -> Result<BuildOutcome, BuildError> {
    // Everything this build writes inside the repo (a lockfile the package
    // manager rewrote and `LockfileGuard` rewrote back, a `components.d.ts` the
    // author's own plugins regenerated) reaches the watcher as an ordinary
    // save. Held for the whole build so those events can be recognised as ours;
    // dropped on every return path, including the `?` on the next line.
    let _build_window =
        crate::live_source::build_echo::BuildWindow::open(&engine.workspace_id, slug);
    let (repo_root, sidecar_entry) = load_sources(&engine.workspace_id, slug)?;

    // The sidecar is a thin pointer; the build config is the manifest at
    // `manifest_path`. Load it on every rebuild — editing `statecraft.yaml`
    // (which the watcher sees) takes effect on the next build, and this is
    // the same `load_manifest` the CI publish path uses, so the daemon and
    // CI build from one source of truth (issue #49).
    let manifest_abs = repo_root.join(&sidecar_entry.manifest_path);
    let manifest = load_manifest(&manifest_abs).map_err(|e| {
        BuildError::Setup(format!(
            "loading manifest `{}` (pointed at by the sidecar): {e}",
            sidecar_entry.manifest_path
        ))
    })?;
    // Issue #256: findings that are not build failures. Seeded from the
    // manifest with the keys the build did not read, which serde drops in
    // silence, then extended with the artifact scans once the bundle exists.
    // They ride both outcomes on purpose: an ignored key is at its most
    // valuable when the build then fails for a reason the key would have
    // explained. On `vue-vben-admin` a flat `tailwindMode: v4` was dropped, so
    // the build ran with no Tailwind and failed with "No `tailwind:` block is
    // configured", which reads as a contradiction until you know the key was
    // never parsed.
    let mut warnings: Vec<crate::importer::BuildWarning> = manifest.warnings.clone();

    // Issue #283. The manifest parses under our own structs; that says nothing
    // about whether the canvas will accept it. Ask the schema that actually
    // gates rendering, before spending an install and a build on a document
    // that will blank every frame in the workspace.
    match super::row_schema_check::check_row_schema(&manifest).await {
        super::row_schema_check::RowSchemaVerdict::Ok { warnings: w } => warnings.extend(w),
        super::row_schema_check::RowSchemaVerdict::Invalid(failure) => {
            return Err(BuildError::Setup(format!(
                "manifest `{}` does not match the design-system schema the canvas \
                 enforces, so publishing it would blank every frame in this \
                 workspace.\n\n{}",
                sidecar_entry.manifest_path, failure.summary
            )));
        }
        super::row_schema_check::RowSchemaVerdict::Unavailable { reason } => {
            warnings.push(super::row_schema_check::unavailable_warning(&reason));
        }
    }

    // The bundler's repo root is the manifest's directory: all
    // manifest-relative paths (entry, aliases, install cwd) resolve from
    // here, matching the CI publish path. For a repo-root `statecraft.yaml`
    // this is the repo root; for a subpackage manifest it's that subdir.
    let manifest_dir = manifest
        .path
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| repo_root.clone());

    let known = engine.known_for_slug(slug).ok_or_else(|| {
        BuildError::Setup(format!(
            "slug `{slug}` is registered locally but the server hasn't acknowledged it yet — retrying on the next sync"
        ))
    })?;
    if known.builtin_key.is_some() {
        return Err(BuildError::Setup(
            "refusing to publish a bundle to a built-in design system row".into(),
        ));
    }

    let prev_js_hash = known
        .published_bundle
        .as_ref()
        .map(|p| p.js_hash.clone());
    // CSS hash matters too: a Tailwind-mode change (no Tailwind → v4)
    // leaves component JS identical but flips the CSS from "theme tokens
    // only" to "full utility classes". Previously the no-op check
    // looked only at js_hash and the CSS-changed publish was silently
    // skipped (caught when smoke-testing the Plane fix, 2026-05).
    let prev_css_hash = known
        .published_bundle
        .as_ref()
        .and_then(|p| p.css_hash.clone());

    // Nested under `install.installCwd` when the app lives in a subdirectory,
    // so the modules we synthesise from inline manifest source can resolve
    // their bare imports against the app's own `node_modules`. Unchanged when
    // installCwd is absent or is the repo root, which is every repo that
    // builds today, so nothing warm gets invalidated.
    let scratch = crate::importer::bundler::scratch_dir_for(
        &manifest_dir,
        manifest.install.install_cwd.as_deref(),
        slug,
        LIVE_SCRATCH_DIR,
    );

    // All build inputs come from the manifest via the shared mapping
    // (`bundle_inputs`), so the daemon and CI publish can't drift on how a
    // manifest becomes a bundle. The CSS engine id is resolved against the
    // registry here; the bundler's preflight enforces framework scope +
    // panda's config-path requirement before any subprocess runs.
    let inputs = manifest.bundle_inputs();
    let entry_abs = inputs.entry_abs.clone();
    // Row YAML to mirror onto Convex: the manifest with its CI-only build
    // blocks stripped. That is the same body `statecraft publish` puts on the
    // row, and the same `strip_ci_only_blocks` the import seed used. Pushing it
    // on every successful build (incl. no-ops) makes `scope:`/`components:`
    // edits in `statecraft.yaml` reach the canvas palette and flips the row
    // to `manifestSource: 'desktop'` (issue #49 follow-up).
    let row_yaml = super::manifest::strip_ci_only_blocks(&manifest.yaml);
    // Whether this DS declares a frame wrapper (a `build.frame` path or inline
    // `build.frameSource`). Stamped onto the Convex row so row-only consumers
    // (the journey-import agent) know the canvas already wraps every state in
    // the library's theme/provider/global-CSS context and shouldn't reproduce
    // app-wide base styles.
    let has_frame = inputs.frame_abs.is_some() || inputs.frame_source.is_some();

    debug!(
        "[ws:{}] local build start: slug={slug} entry={} scratch={}",
        engine.workspace_id,
        entry_abs.display(),
        scratch.display(),
    );

    // Per-DS opt-in to lifecycle scripts (manifest's `install.runInstallScripts`)
    // composes with the build-loop's global default.
    let run_install_scripts = run_install_scripts || inputs.install.run_install_scripts;

    // Mark the build as in-flight so `_status.md` can render
    // "Status: building — phase `build` (Xm Ys elapsed)" while the
    // user waits. We don't break out install / workspace-build / vite
    // into separate phases here; those happen inside
    // `build_live_bundle` which is opaque from the build_loop's
    // perspective. A single "build" phase is enough to distinguish
    // mid-flight from hung. The round-2 / round-3 motivating cases
    // were 5+ minute first-time installs that left the user staring
    // at a static "_unchecked_" line for the whole window.
    engine.mark_build_phase(slug, "build");

    // Push the Starting transition to Convex so `statecraft live
    // status --wait` (and the `--wait` flags on `import` / `live
    // build`) can detect "build A → build B" via the server-minted
    // `attemptId`. Fire-and-forget: a Convex write failure here adds
    // ~100ms latency to the first poll but doesn't break the build.
    let build_started_at = now_ms();
    if let Err(e) = engine
        .client()
        .record_build_state(
            &known.id,
            BuildStateUpdate::Starting {
                started_at_ms: build_started_at,
                phase: "build",
                publisher_kind: Some("desktop"),
            },
        )
        .await
    {
        warn!(
            "[ws:{}] recording lastBuild start for {slug} failed: {e:#}",
            engine.workspace_id
        );
    }

    let spec = inputs.live_spec(
        &manifest_dir,
        scratch.clone(),
        manifest.unocss_extra_safelist.clone(),
        // The desktop daemon always publishes what it builds.
        false,
    );
    // Worked out now because the build takes the spec. Started after a
    // successful build, so dependencies are installed.
    let serve_plan = engine.ds_folder.parent().and_then(|workspace_folder| {
        let folders = crate::importer::dev_server::frame_folders(workspace_folder, &known.id);
        crate::importer::dev_server::plan(&spec, &folders, &known.id)
    });

    let artifacts = match build_live_bundle(
        spec,
        run_install_scripts,
        Some(engine.process_registry()),
    )
    .await
    {
        Ok(a) => a,
        Err(import_err) => {
            // If the tray is shutting down, the SIGTERM we sent to the
            // build group caused this failure, so it isn't a real build
            // error the engineer needs to see. Skip the status write and
            // leave the published bundle pointer untouched. The next
            // daemon startup will rebuild from the latest source tree.
            if engine.process_registry().shutdown_in_progress() {
                engine.clear_build_phase(slug);
                debug!(
                    "[ws:{}] live build cancelled by tray shutdown: slug={slug}",
                    engine.workspace_id
                );
                return Ok(BuildOutcome::CancelledByShutdown);
            }
            // Publish a failure status so the editor + agents know the
            // canvas is rendering a stale-but-valid bundle. The bundle
            // pointer is intentionally untouched, so last-good keeps serving
            // until the engineer fixes the build.
            engine.clear_build_phase(slug);
            publish_build_status(
                engine,
                slug,
                &known.id,
                BuildStatusUpdate::Failed(&import_err),
                &warnings,
            )
            .await;
            return Err(BuildError::Build(Box::new(import_err)));
        }
    };

    warnings.extend(artifacts.warnings.iter().cloned());

    ensure_dev_server(engine, slug, &known.id, serve_plan).await;

    // Snapshot bundle exports before the upload moves the bytes. They go
    // to the server as `bundleExports` metadata for surfacing in
    // `_design-systems/<slug>.exports.txt` and the editor's available-
    // exports hint. Pure metadata: never written into the YAML body.
    // Cheap text scan on the bundle's `export { … }` block.
    //
    // Computed here rather than after the hash comparison because
    // `scan_scope_empty` needs it, and the no-op branch below returns before
    // that point — a manifest whose bundle is byte-identical still has to
    // report an empty `scope:`.
    let bundle_exports: Vec<String> = match std::str::from_utf8(&artifacts.js_bytes) {
        Ok(s) => scope_detect::extract_named_exports(s),
        Err(_) => Vec::new(),
    };

    // #267. The same manifest-aware checks the CI publish path runs, from the
    // same helper, so `_status.md` and the publish status JSON agree.
    warnings.extend(crate::importer::bundler::scan_manifest_aware_warnings(
        &artifacts.js_bytes,
        artifacts.css_bytes.as_deref(),
        &manifest_dir,
        &manifest.build.entry_abs,
        manifest.build.entry_source.as_deref(),
        &manifest.scope,
        manifest.scope_namespace.as_deref(),
        &bundle_exports,
        &manifest.font_families,
        manifest.has_stylesheets,
    ));

    let js_hash = format!("{:x}", Sha256::digest(&artifacts.js_bytes));
    let css_hash = artifacts
        .css_bytes
        .as_ref()
        .map(|b| format!("{:x}", Sha256::digest(b)));
    let js_size = artifacts.js_bytes.len();
    let css_size = artifacts.css_bytes.as_ref().map(|b| b.len());

    // Size cap pre-check. Convex's `publishLocalBundle` mutation will
    // reject blobs over the cap server-side (see
    // `convex/designSystems.ts:30-31`), but the rejection arrives only
    // after the upload completes and surfaces as a generic
    // "publishLocalBundle" error in `_status.md`. Refusing here gives
    // the user a clear "your bundle is X MB; cap is 20 MB; mark deps
    // external" message before any network traffic.
    if let Err(import_err) = crate::importer::uploader::check_bundle_size(
        artifacts.js_bytes.len(),
        artifacts.css_bytes.as_deref().map(|b| b.len()).unwrap_or(0),
    ) {
        engine.clear_build_phase(slug);
        publish_build_status(
            engine,
            slug,
            &known.id,
            BuildStatusUpdate::Failed(&import_err),
            &warnings,
        )
        .await;
        return Err(BuildError::Build(Box::new(import_err)));
    }

    let js_matches = Some(&js_hash) == prev_js_hash.as_ref();
    let css_matches = css_hash == prev_css_hash;
    if js_matches && css_matches {
        info!(
            "[ws:{}] local build no-op: slug={slug} hash={js_hash} (skipping upload)",
            engine.workspace_id
        );
        // Stamp the marker even on no-op: the source tree is now in sync
        // with the published bundle, so the next daemon startup shouldn't
        // schedule a redundant rebuild that'll just end up here again.
        if let Some(mtime) = max_mtime_under(&repo_root) {
            if let Err(err) = write_build_marker(&scratch, mtime) {
                debug!(
                    "[ws:{}] writing build marker for {slug} (no-op) failed: {err:#}",
                    engine.workspace_id
                );
            }
        }
        // The bundle bytes are identical, but the manifest's editor-facing
        // fields (`scope:`/`components:`/`name:`) may have changed. Those
        // are metadata and are not compiled into the bundle, so editing them
        // is always a no-op build. Mirror the stripped manifest onto the row
        // so the palette tracks the file (issue #49 follow-up). Best-effort,
        // server-side idempotent: a true no-op leaves the row untouched.
        if let Err(err) = engine
            .client()
            .push_live_manifest(
                &known.id,
                &row_yaml,
                Some(&manifest.yaml),
                &bundle_exports,
                has_frame,
                // Already repo-relative: it is what we joined onto
                // `repo_root` to load the manifest a few dozen lines up.
                Some(sidecar_entry.manifest_path.as_str()),
            )
            .await
        {
            warn!(
                "[ws:{}] mirroring manifest to row for {slug} (no-op) failed: {err:#}",
                engine.workspace_id
            );
        }
        save_repo(engine, &known.id, &manifest).await;
        // No-op is still a successful build outcome: the engineer's
        // current source tree compiles cleanly. Publish ok so a prior
        // FAIL status (e.g. they just reverted a broken edit by Cmd-Z)
        // clears immediately instead of lingering until the next byte-
        // changing edit.
        engine.clear_build_phase(slug);
        publish_build_status(engine, slug, &known.id, BuildStatusUpdate::Ok, &warnings).await;
        return Ok(BuildOutcome::NoChange { js_hash });
    }

    // Upload + publish. Ordering matters: presigned URLs first, then PUT
    // each blob, then call the mutation with the storage ids. If the JS
    // PUT succeeds but the CSS PUT fails we deliberately drop the JS via
    // the existing `delete_storage_ids` cleanup so we don't leak storage.
    engine.mark_build_phase(slug, "publish");
    if let Err(e) = engine
        .client()
        .record_build_state(
            &known.id,
            BuildStateUpdate::Phase { phase: "publish" },
        )
        .await
    {
        warn!(
            "[ws:{}] recording lastBuild phase transition for {slug} failed: {e:#}",
            engine.workspace_id
        );
    }
    // Capture the CSS byte count before any move so the optimistic
    // local-publish snapshot below matches what the server stamps on the row
    // (it derives the same value from storage metadata). The `_status.md`
    // renderer reads it back via the `published_bundle.css_bytes` hint.
    let css_bytes_count: Option<f64> = artifacts.css_bytes.as_ref().map(|b| b.len() as f64);

    // Upload the build output. Single-file design systems take the historical
    // one-JS-blob (+ optional CSS) path. A design system that code-split,
    // because its components lazy-import or spawn a Web Worker (e.g. a
    // Shiki/Monaco code block), uploads its whole dist/ tree so the
    // `/api/ds-assets/` route can serve it under one base. Either way
    // `js_storage_id` points at the entry blob so legacy readers + the
    // storage quota keep working.
    let (js_storage_id, css_storage_id, bundle_assets, content_hash): (
        String,
        Option<String>,
        Option<Vec<BundleAssetUpload>>,
        Option<String>,
    ) = if artifacts.is_multi_asset() {
        if let Err(import_err) =
            crate::importer::uploader::check_bundle_total_size(artifacts.total_bytes()).and_then(
                |()| crate::importer::uploader::check_bundle_asset_count(artifacts.assets.len()),
            )
        {
            engine.clear_build_phase(slug);
            publish_build_status(engine, slug, &known.id, BuildStatusUpdate::Failed(&import_err), &warnings)
                .await;
            return Err(BuildError::Build(Box::new(import_err)));
        }
        let content_hash = artifacts.content_hash();
        let assets = artifacts.assets;
        let asset_count = assets.len();
        let uploaded = match engine
            .client()
            .upload_bundle_assets(&engine.workspace_id, assets)
            .await
        {
            Ok(u) => u,
            Err(e) => {
                engine.clear_build_phase(slug);
                let import_err = ImportError {
                    title: "Bundle upload failed".to_string(),
                    detail: format!("multi-asset upload failed: {e:#}"),
                    suggestion: Some(
                        "Check your network connection. The next save will retry.".to_string(),
                    ),
                    log_path: None,
                };
                publish_build_status(
                    engine,
                    slug,
                    &known.id,
                    BuildStatusUpdate::Failed(&import_err),
                    &warnings,
                )
                .await;
                return Err(BuildError::Publish(e.context("upload_bundle_assets")));
            }
        };
        info!(
            "[ws:{}] multi-asset upload: slug={slug} assets={asset_count}",
            engine.workspace_id
        );
        // bundle.js is always emitted; fail loudly rather than publish a row
        // whose entry pointer is missing.
        let entry_id = match uploaded.iter().find(|a| a.path == "bundle.js") {
            Some(a) => a.storage_id.clone(),
            None => {
                let ids: Vec<String> = uploaded.iter().map(|a| a.storage_id.clone()).collect();
                let _ = engine
                    .client()
                    .delete_storage_ids(&engine.workspace_id, &ids)
                    .await;
                engine.clear_build_phase(slug);
                let import_err = ImportError {
                    title: "Bundle entry missing".to_string(),
                    detail: "The code-split build produced no bundle.js entry.".to_string(),
                    suggestion: None,
                    log_path: None,
                };
                publish_build_status(
                    engine,
                    slug,
                    &known.id,
                    BuildStatusUpdate::Failed(&import_err),
                    &warnings,
                )
                .await;
                return Err(BuildError::Build(Box::new(import_err)));
            }
        };
        let css_id = uploaded
            .iter()
            .find(|a| a.path == "bundle.css")
            .map(|a| a.storage_id.clone());
        (entry_id, css_id, Some(uploaded), Some(content_hash))
    } else {
        let urls = match engine
            .client()
            .generate_bundle_upload_urls(&engine.workspace_id)
            .await
        {
            Ok(u) => u,
            Err(e) => {
                engine.clear_build_phase(slug);
                // Without a status write, `lastBuild.status` would stay
                // 'building' indefinitely and `live status --wait` would
                // hang. Surface the network step as a build error so the
                // wait loop, _status.md, and the editor banner all see it.
                let import_err = ImportError {
                    title: "Bundle upload setup failed".to_string(),
                    detail: format!("generateBundleUploadUrls returned an error: {e:#}"),
                    suggestion: Some(
                        "Check your network connection. The next save will retry.".to_string(),
                    ),
                    log_path: None,
                };
                publish_build_status(
                    engine,
                    slug,
                    &known.id,
                    BuildStatusUpdate::Failed(&import_err),
                    &warnings,
                )
                .await;
                return Err(BuildError::Publish(e.context("generateBundleUploadUrls")));
            }
        };

        let js_storage_id = match engine
            .client()
            .put_to_upload_url(&urls.js, "application/javascript", artifacts.js_bytes)
            .await
        {
            Ok(id) => id,
            Err(e) => {
                engine.clear_build_phase(slug);
                let import_err = ImportError {
                    title: "Bundle upload failed".to_string(),
                    detail: format!("PUT bundle.js failed: {e:#}"),
                    suggestion: Some(
                        "Check your network connection. The next save will retry.".to_string(),
                    ),
                    log_path: None,
                };
                publish_build_status(
                    engine,
                    slug,
                    &known.id,
                    BuildStatusUpdate::Failed(&import_err),
                    &warnings,
                )
                .await;
                return Err(BuildError::Publish(e.context("PUT bundle.js")));
            }
        };

        let css_storage_id = match artifacts.css_bytes {
            Some(bytes) => {
                match engine
                    .client()
                    .put_to_upload_url(&urls.css, "text/css", bytes)
                    .await
                {
                    Ok(id) => Some(id),
                    Err(err) => {
                        let _ = engine
                            .client()
                            .delete_storage_ids(&engine.workspace_id, &[js_storage_id.clone()])
                            .await;
                        engine.clear_build_phase(slug);
                        let import_err = ImportError {
                            title: "Bundle upload failed".to_string(),
                            detail: format!("PUT bundle.css failed: {err:#}"),
                            suggestion: Some(
                                "Check your network connection. The next save will retry."
                                    .to_string(),
                            ),
                            log_path: None,
                        };
                        publish_build_status(
                            engine,
                            slug,
                            &known.id,
                            BuildStatusUpdate::Failed(&import_err),
                            &warnings,
                        )
                        .await;
                        return Err(BuildError::Publish(err.context("PUT bundle.css")));
                    }
                }
            }
            None => None,
        };
        (js_storage_id, css_storage_id, None, None)
    };

    if let Err(err) = engine
        .client()
        .publish_live_bundle(
            &known.id,
            &js_storage_id,
            css_storage_id.as_deref(),
            &js_hash,
            css_hash.as_deref(),
            &bundle_exports,
            // Mirror the stripped manifest onto the row in the same publish
            // (issue #49 follow-up) so a byte-changing edit that also touched
            // `scope:`/`components:` lands both at once.
            Some(row_yaml.as_str()),
            // Full unstripped manifest for the in-app YAML view.
            Some(manifest.yaml.as_str()),
            has_frame,
            // Multi-asset manifest (None for the single-file path). The entry
            // path is always bundle.js when a manifest is present.
            bundle_assets.as_deref(),
            bundle_assets.as_ref().map(|_| "bundle.js"),
            content_hash.as_deref(),
        )
        .await
    {
        // Server-side rejection (size cap, kind: live check, etc.). Drop
        // the orphaned upload blobs so we don't leak storage on every
        // bad save.
        let mut to_delete = vec![js_storage_id.clone()];
        if let Some(css) = css_storage_id.as_ref() {
            to_delete.push(css.clone());
        }
        // Multi-asset: the asset manifest already contains the entry + css
        // ids, so replace the list with every uploaded blob.
        if let Some(assets) = bundle_assets.as_ref() {
            to_delete = assets.iter().map(|a| a.storage_id.clone()).collect();
        }
        let _ = engine
            .client()
            .delete_storage_ids(&engine.workspace_id, &to_delete)
            .await;
        engine.clear_build_phase(slug);
        let import_err = ImportError {
            title: "Bundle publish rejected".to_string(),
            detail: format!("publishLiveBundle returned an error: {err:#}"),
            suggestion: Some(
                "Check the design system isn't oversized or marked read-only. \
                 The next save will retry."
                    .to_string(),
            ),
            log_path: None,
        };
        publish_build_status(
            engine,
            slug,
            &known.id,
            BuildStatusUpdate::Failed(&import_err),
            &warnings,
        )
        .await;
        return Err(BuildError::Publish(err.context("publishLocalBundle")));
    }
    engine.clear_build_phase(slug);
    save_repo(engine, &known.id, &manifest).await;

    // Optimistic update of `known.published_bundle` so a follow-up build
    // within the next poll window sees the new hash and short-circuits.
    // The next pull will overwrite this with the authoritative server
    // copy (correct `published_by`, etc.).
    engine.record_local_publish(
        slug,
        PublishedBundle {
            js_hash: js_hash.clone(),
            css_hash: css_hash.clone(),
            css_bytes: css_bytes_count,
            published_at: now_ms(),
            published_by: "self".to_string(),
            publisher_kind: Some("desktop".to_string()),
            publisher_token_id: None,
        },
    );

    // Stamp the build marker so resume-on-startup can detect "nothing
    // changed since last build" and skip the Vite spawn.
    if let Some(mtime) = max_mtime_under(&repo_root) {
        if let Err(err) = write_build_marker(&scratch, mtime) {
            debug!(
                "[ws:{}] writing build marker for {slug} failed: {err:#}",
                engine.workspace_id
            );
        }
    }

    // (No scope auto-population — that path was removed alongside
    // `local catalog generate`. The bundle's named exports were sent to
    // the server as `bundleExports` above and surface in
    // `_design-systems/<slug>.exports.txt` for engineers + agents to
    // copy from when authoring `scope:` by hand.)

    // Publish ok status so any prior build-failure entry clears in
    // `_status.md` and the editor's status banner. Keeps the in-memory
    // `known.status` in sync via `record_status` so the same write cycle
    // regenerates `_status.md` with the fresh verdict.
    publish_build_status(engine, slug, &known.id, BuildStatusUpdate::Ok, &warnings).await;

    if let Err(err) = engine.write_status_md() {
        warn!(
            "[ws:{}] _status.md regen after local publish failed: {err:#}",
            engine.workspace_id
        );
    }

    info!(
        "[ws:{}] local build published: slug={slug} hash={js_hash} js={js_size}B css={}B",
        engine.workspace_id,
        css_size.unwrap_or(0),
    );

    Ok(BuildOutcome::Published {
        js_hash,
        js_size,
        css_size,
    })
}

enum BuildStatusUpdate<'a> {
    Ok,
    Failed(&'a ImportError),
}

/// Push a fresh `DesignSystemStatus` to Convex and update the engine's
/// in-memory copy so `_status.md` regen picks it up immediately.
/// Phase: `resolver` for both ok and failure, since Vite-build outcomes affect
/// whether the bundle's exports resolve to renderable React components.
///
/// Also writes the terminal `lastBuild` slot via `recordBuildState` so the
/// CLI's `--wait` verbs can detect terminal state without grepping
/// `_status.md`. The two writes are independent: a Convex error on the
/// status mutation no longer skips the `recordBuildState` write, which would
/// otherwise hang `live status --wait` on transient network failures.
async fn publish_build_status(
    engine: &WorkspaceSyncEngine,
    slug: &str,
    design_system_id: &str,
    outcome: BuildStatusUpdate<'_>,
    warnings: &[crate::importer::BuildWarning],
) {
    let now = now_ms();

    // Build owned copies for both writes: the BuildStateUpdate borrows
    // strings, so we need them to live until the await completes.
    let failure_payload: Option<(String, String, Option<String>, Option<String>)> =
        match outcome {
            BuildStatusUpdate::Ok => None,
            BuildStatusUpdate::Failed(err) => Some((
                err.title.clone(),
                err.detail.clone(),
                err.suggestion.clone(),
                err.log_path
                    .as_ref()
                    .map(|p| p.to_string_lossy().into_owned()),
            )),
        };

    let status = match outcome {
        BuildStatusUpdate::Ok => DesignSystemStatus {
            ok: true,
            phase: "resolver".to_string(),
            errors: vec![],
            warnings: warnings.to_vec(),
            checked_at: now,
            source: "daemon-watcher".to_string(),
            writer_version: None,
        },
        BuildStatusUpdate::Failed(err) => {
            // Concatenate detail lines into a single message so the
            // editor's banner can show the actionable bit. The classified
            // `suggestion` (when present) goes into `hint_suggestion`.
            // Append the `log_path` when present so agents reading
            // `_status.md` know where the full Vite output lives without
            // having to guess at `.statecraft-live-build/<slug>/build.log`.
            let mut message = format!("{}\n{}", err.title, err.detail);
            if let Some(log_path) = &err.log_path {
                message.push_str(&format!("\n\nFull log: {}", log_path.display()));
            }
            DesignSystemStatus {
                ok: false,
                phase: "resolver".to_string(),
                warnings: warnings.to_vec(),
                errors: vec![DesignSystemStatusError {
                    path: "source".to_string(),
                    message,
                    hint_title: Some(err.title.clone()),
                    hint_suggestion: err.suggestion.clone(),
                }],
                checked_at: now,
                source: "daemon-watcher".to_string(),
                writer_version: None,
            }
        }
    };

    let status_for_record = status.clone();
    if let Err(e) = engine
        .client()
        .update_design_system_status(design_system_id, &status)
        .await
    {
        warn!(
            "[ws:{}] publishing build status for {slug} failed: {e:#}",
            engine.workspace_id
        );
    } else {
        engine.record_status(slug, status_for_record);
    }

    // Push terminal `lastBuild` for `--wait` pollers. Independent of the
    // status write above so a transient network failure on one doesn't
    // strand the other.
    let build_update = match &failure_payload {
        None => BuildStateUpdate::Ok {
            completed_at_ms: now,
        },
        Some((title, detail, suggestion, log_path)) => BuildStateUpdate::Failed {
            completed_at_ms: now,
            title,
            detail,
            suggestion: suggestion.as_deref(),
            log_path: log_path.as_deref(),
        },
    };
    if let Err(e) = engine
        .client()
        .record_build_state(design_system_id, build_update)
        .await
    {
        warn!(
            "[ws:{}] recording lastBuild terminal state for {slug} failed: {e:#}",
            engine.workspace_id
        );
    }

    // Refresh `_status.md` so the new verdict (FAIL after build error,
    // back to OK on recovery) lands on disk in the same write cycle as
    // the Convex publish, so agents tailing the file see the change
    // without waiting for the next poll-driven regen.
    if let Err(err) = engine.write_status_md() {
        warn!(
            "[ws:{}] _status.md regen after build status publish failed: {err:#}",
            engine.workspace_id
        );
    }
}

/// Resolve `(repo_root, sidecar_entry)` for `slug` in `workspace_id`.
/// Splits the registry-then-sidecar lookup out so the build path stays
/// linear and the error messages stay specific.
/// The scratch directory `run_live_build` would use for this slug, resolved the
/// same way it does: sidecar → manifest → manifest dir + `install.installCwd`.
///
/// `None` when the sidecar or manifest can't be read. Callers that are only
/// checking something (the resume sweep) skip; the build path reports the
/// underlying error properly instead of coming through here.
/// Whether the design system builds with the repo's own bundler, and so gets a
/// dev server. See `importer::dev_server`.
fn uses_dev_server(workspace_id: &str, slug: &str) -> bool {
    let Ok((repo_root, sidecar_entry)) = load_sources(workspace_id, slug) else {
        return false;
    };
    let Ok(manifest) = load_manifest(&repo_root.join(&sidecar_entry.manifest_path)) else {
        return false;
    };
    manifest
        .build
        .native
        .as_ref()
        .is_some_and(|n| n.bundler.is_repo_bundler())
}

fn scratch_for_registered_slug(workspace_id: &str, slug: &str) -> Option<PathBuf> {
    let (repo_root, sidecar_entry) = load_sources(workspace_id, slug).ok()?;
    let manifest = load_manifest(&repo_root.join(&sidecar_entry.manifest_path)).ok()?;
    let manifest_dir = manifest
        .path
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or(repo_root);
    Some(crate::importer::bundler::scratch_dir_for(
        &manifest_dir,
        manifest.install.install_cwd.as_deref(),
        slug,
        LIVE_SCRATCH_DIR,
    ))
}

fn load_sources(
    workspace_id: &str,
    slug: &str,
) -> Result<(PathBuf, sidecar::SidecarEntry), BuildError> {
    let entries = registry::for_workspace(workspace_id)
        .map_err(|e| BuildError::Setup(format!("reading live-sources registry: {e:#}")))?;
    let registry_entry = entries
        .into_iter()
        .find(|e| e.slug == slug)
        .ok_or_else(|| {
            BuildError::Setup(format!(
                "slug `{slug}` isn't in the live-sources registry — was init-live run on this machine?"
            ))
        })?;

    let repo_root = registry_entry.repo_root.clone();
    if !repo_root.is_dir() {
        return Err(BuildError::Setup(format!(
            "registered repo root `{}` no longer exists — re-run init-live from the new location to re-register",
            repo_root.display(),
        )));
    }

    let sidecar = sidecar::read(&repo_root)
        .map_err(|e| BuildError::Setup(format!("reading sidecar: {e:#}")))?
        .ok_or_else(|| {
            BuildError::Setup(format!(
                "sidecar at {} no longer exists — re-run init-live to recreate it",
                sidecar::sidecar_path(&repo_root).display()
            ))
        })?;

    // Filter by (workspace_id, slug) so a repo publishing the same slug
    // to multiple workspaces resolves to the right entry. v1 sidecars are
    // normalised by `sidecar::read` to carry workspace_id on each entry.
    let sidecar_entry = sidecar
        .design_systems
        .into_iter()
        .find(|e| {
            e.slug == slug && e.workspace_id.as_deref() == Some(workspace_id)
        })
        .ok_or_else(|| {
            BuildError::Setup(format!(
                "sidecar lists no entry for slug `{slug}` in workspace `{workspace_id}` — registry and sidecar are out of sync"
            ))
        })?;

    Ok((repo_root, sidecar_entry))
}

/// Start, restart or stop the design system's dev server to match this build,
/// and tell the server where it is. A failure here does not fail the build:
/// frames fall back to the published bundle.
async fn ensure_dev_server(
    engine: &WorkspaceSyncEngine,
    slug: &str,
    design_system_id: &str,
    plan: Option<crate::importer::dev_server::ServePlan>,
) {
    use crate::importer::dev_server::{ensure, Ensured};
    let update = match ensure(&engine.workspace_id, slug, plan).await {
        Ok(Ensured::Unchanged) => return,
        Ok(Ensured::Started(info)) => {
            tracing::info!("[dev-server] `{slug}` running at {}", info.origin);
            Some(info)
        }
        Ok(Ensured::Stopped) => None,
        Err(e) => {
            warn!("[dev-server] `{slug}` did not start: {e}");
            None
        }
    };
    if let Err(e) = engine.client().set_dev_server(design_system_id, update.as_ref(), now_ms()).await {
        warn!("[dev-server] recording the dev server for `{slug}` failed: {e:#}");
    }
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

// `anyhow!` and `Context` are imported but only used within Result chains
// that the compiler may flag as unused if `cargo build` runs in a config
// that strips the imports. Keep an explicit reference so the warnings
// stay quiet.
#[allow(dead_code)]
fn _ensure_imports_used() -> Result<()> {
    Err(anyhow!("placeholder")).context("never called")
}

// ===================================================================
// Resume-on-startup helpers (Phase 4).
//
// On daemon start we walk each registered repo's tree (excluding
// node_modules / .git / build outputs) and compare the max mtime
// against the per-slug `last-built.json` marker. If anything's newer
// than the last build (or no marker exists yet), we schedule an
// immediate rebuild, so the engineer's edits made while the daemon was
// down still propagate without them needing to touch a file again.
// ===================================================================

/// Recursive max-mtime walk under `root`, skipping ignored dirs (uses
/// the same exclusion list the watcher uses, so we don't trip on the
/// daemon's own scratch outputs). Returns epoch milliseconds.
///
/// Failures (permission denied on a subdir, missing file race) are
/// swallowed. A stale `0` is benign, since the marker comparison only
/// needs to detect increases in mtime to trigger a rebuild.
pub fn max_mtime_under(root: &Path) -> Option<u128> {
    fn walk(dir: &Path, max: &mut u128) {
        if is_ignored_path(dir) {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if is_ignored_path(&path) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if let Ok(modified) = meta.modified() {
                if let Ok(d) = modified.duration_since(std::time::UNIX_EPOCH) {
                    let ms = d.as_millis();
                    if ms > *max {
                        *max = ms;
                    }
                }
            }
            if meta.is_dir() {
                walk(&path, max);
            }
        }
    }
    let mut max: u128 = 0;
    walk(root, &mut max);
    if max == 0 {
        None
    } else {
        Some(max)
    }
}

fn build_marker_path(scratch: &Path) -> PathBuf {
    scratch.join(BUILD_MARKER_FILENAME)
}

pub fn write_build_marker(scratch: &Path, max_mtime_ms: u128) -> std::io::Result<()> {
    fs::create_dir_all(scratch)?;
    let body = serde_json::json!({ "maxMtimeMs": max_mtime_ms.to_string() }).to_string();
    fs::write(build_marker_path(scratch), body)
}

fn read_build_marker(scratch: &Path) -> Option<u128> {
    let bytes = fs::read(build_marker_path(scratch)).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    // Stored as a string to dodge JSON's float precision limit on large
    // millisecond timestamps. Strip non-digits defensively in case an
    // older v1 daemon wrote it as a number.
    let raw = v.get("maxMtimeMs")?.as_str().or_else(|| {
        v.get("maxMtimeMs")
            .and_then(|n| n.as_u64())
            .map(|_| "")
    })?;
    raw.parse::<u128>().ok().or_else(|| {
        v.get("maxMtimeMs").and_then(|n| n.as_u64()).map(|n| n as u128)
    })
}

/// Walk the registry, and for each slug whose entry-graph has changed
/// since the last successful build (or that has no marker yet),
/// `schedule_live_build`. Cheap fast path when nothing changed: just a
/// directory walk + JSON read per slug, no Vite spawn.
///
/// Designed to be called from `WorkspaceSyncEngine::start` after the
/// initial `pull_and_apply`, so the in-memory `known` map already has
/// each row's id and `published_bundle`. The build itself is fire-and-
/// forget via the existing debounce machinery.
pub fn resume_live_builds_if_needed(engine: &std::sync::Arc<WorkspaceSyncEngine>) {
    let entries = match registry::for_workspace(&engine.workspace_id) {
        Ok(e) => e,
        Err(err) => {
            debug!(
                "[ws:{}] resume: reading live-sources registry failed: {err:#}",
                engine.workspace_id
            );
            return;
        }
    };

    for entry in entries {
        if !entry.repo_root.is_dir() {
            // Stale registry entry (engineer moved the repo). Watcher's
            // reconcile loop logs the same condition; nothing to do here.
            continue;
        }
        // Must agree with `run_live_build`'s scratch or the marker is never
        // found and every slug rebuilds on every daemon start. This once
        // anchored on `entry.repo_root` while the build anchors on the
        // manifest's directory: identical for a repo-root `statecraft.yaml`,
        // different for a subpackage one, where `needs_rebuild` was therefore
        // always true. `installCwd` moves it again, so both sides now derive
        // it the same way, from the manifest.
        let scratch = match scratch_for_registered_slug(&engine.workspace_id, &entry.slug) {
            Some(s) => s,
            None => {
                // Sidecar or manifest unreadable. The build path reports that
                // properly; here it just means "can't tell", so skip rather
                // than guess a path and rebuild on a marker that isn't ours.
                debug!(
                    "[ws:{}] resume: {} has no readable manifest, skipping",
                    engine.workspace_id, entry.slug
                );
                continue;
            }
        };
        let current = max_mtime_under(&entry.repo_root);
        let marker = read_build_marker(&scratch);
        let needs_rebuild = match (current, marker) {
            (Some(now), Some(prev)) => now > prev,
            (Some(_), None) => true, // never built before
            (None, _) => false,      // empty repo? skip
        };
        // A design system built with the repo's own Vite also needs its dev
        // server, which starts after a build. The build is quick when nothing
        // changed, and publishing skips an unchanged bundle.
        let wants_dev_server = uses_dev_server(&engine.workspace_id, &entry.slug);
        if !needs_rebuild && !wants_dev_server {
            debug!(
                "[ws:{}] resume: {} unchanged since last build, skipping",
                engine.workspace_id, entry.slug
            );
            continue;
        }
        info!(
            "[ws:{}] resume: scheduling rebuild for {} (files changed since last build)",
            engine.workspace_id, entry.slug
        );
        std::sync::Arc::clone(engine).schedule_live_build(entry.slug);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_build_cap_refuses_to_be_configured_to_zero() {
        // A zero-permit semaphore doesn't throttle builds, it stops them
        // forever, and `STATECRAFT_MAX_CONCURRENT_BUILDS=0` reads like a way
        // to turn the cap off rather than a way to wedge the daemon.
        assert_eq!(max_concurrent_builds(Some("0")), DEFAULT_MAX_CONCURRENT_BUILDS);
        assert_eq!(max_concurrent_builds(None), DEFAULT_MAX_CONCURRENT_BUILDS);
        assert_eq!(max_concurrent_builds(Some("")), DEFAULT_MAX_CONCURRENT_BUILDS);
        assert_eq!(max_concurrent_builds(Some("lots")), DEFAULT_MAX_CONCURRENT_BUILDS);
        assert_eq!(max_concurrent_builds(Some("-3")), DEFAULT_MAX_CONCURRENT_BUILDS);
    }

    #[test]
    fn the_build_cap_honours_a_real_number() {
        assert_eq!(max_concurrent_builds(Some("6")), 6);
        assert_eq!(max_concurrent_builds(Some(" 4 ")), 4, "trimmed, so a shell quirk doesn't reset it");
        assert_eq!(max_concurrent_builds(Some("1")), 1);
    }

    #[tokio::test]
    async fn the_manual_lane_lets_one_build_past_a_saturated_pool() {
        // The property that matters: with every shared permit taken, a manual
        // request still starts. Asserted against fresh local semaphores rather
        // than the process-global ones, which other tests in this binary share.
        let shared = std::sync::Arc::new(tokio::sync::Semaphore::new(1));
        let manual = std::sync::Arc::new(tokio::sync::Semaphore::new(1));

        let _held = std::sync::Arc::clone(&shared).acquire_owned().await.unwrap();
        assert!(
            std::sync::Arc::clone(&shared).try_acquire_owned().is_err(),
            "the shared pool is saturated",
        );
        assert!(
            std::sync::Arc::clone(&manual).try_acquire_owned().is_ok(),
            "the reserved lane is what stops a user's rebuild queueing behind the backlog",
        );
    }
}

/// Save the manifest's `repo:` block with the design system, so the team
/// server fetches that repository and runs its dev server. Best effort: a
/// failure is logged and the next build tries again.
async fn save_repo(engine: &WorkspaceSyncEngine, design_system_id: &str, manifest: &crate::live_source::manifest::Manifest) {
    if let Err(err) = engine
        .client()
        .set_repo_from_manifest(design_system_id, manifest.repo.as_ref(), manifest.path_in_repo().as_deref())
        .await
    {
        if manifest.repo.is_none() {
            return;
        }
        warn!("[ws:{}] saving the repository from statecraft.yaml failed: {err:#}", engine.workspace_id);
    }
}
