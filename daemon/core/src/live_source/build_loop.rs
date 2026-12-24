//! Build-and-publish action that runs each time the watcher fires for a
//! `kind: live` slug.
//!
//! Pipeline (per fire):
//!   1. Look up the registry entry → repo root.
//!   2. Load the manifest the registry entry names.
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
use super::{registry, scope_detect};
use crate::bundle_upload::{BundleUpload, UploadAuth};
use crate::backend_client::{
    BuildStateUpdate, DesignSystemStatus, DesignSystemStatusError,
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

/// Filename used for the per-slug build marker. Lives in the build's kept
/// folder outside the repo (`kept_live_build_dir`) and records the
/// [`SourceStamp`] of `repo_root` at the last successful build. On start,
/// sync reads the stamp again and rebuilds when it differs.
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
    /// Backend upload or mutation failed. Probably transient; the next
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
    let (repo_root, manifest_path) = load_sources(&engine.workspace_id, slug)?;

    // The registry names the manifest; the build config is the manifest at
    // `manifest_path`. Load it on every rebuild — editing `statecraft.yaml`
    // (which the watcher sees) takes effect on the next build, and this is
    // the same `load_manifest` the CI publish path uses, so the daemon and
    // CI build from one source of truth (issue #49).
    let manifest_abs = repo_root.join(&manifest_path);
    // A manifest that cannot be used is a failed build, so the editor's row
    // and `statecraft live status` show the reason, such as a Node version
    // that needs quotes, in place of the previous result.
    let manifest = match load_manifest(&manifest_abs) {
        Ok(manifest) => manifest,
        Err(e) => {
            return Err(report_unusable_manifest(engine, slug, manifest_load_error(&manifest_path, &manifest_abs, &e)).await);
        }
    };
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
            let err = ImportError::plain(
                format!("`{manifest_path}` does not match the design system schema"),
                format!(
                    "Statecraft did not build it, because the canvas would not show any frame \
                     that uses this design system.\n\n{}",
                    failure.summary
                ),
            );
            return Err(report_unusable_manifest(engine, slug, err).await);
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
    // The daemon builds the user's own folder, so the build changes nothing
    // in it. See `live_build_inputs`.
    let inputs = manifest.live_build_inputs();
    let entry_abs = inputs.entry_abs.clone();
    // Row YAML to mirror onto Backend: the manifest with its CI-only build
    // blocks stripped. That is the same body `statecraft publish` puts on the
    // row, and the same `strip_ci_only_blocks` the import seed used. Pushing it
    // on every successful build (incl. no-ops) makes `scope:`/`components:`
    // edits in `statecraft.yaml` reach the canvas palette and flips the row
    // to `manifestSource: 'desktop'` (issue #49 follow-up).
    let row_yaml = super::manifest::strip_ci_only_blocks(&manifest.yaml);
    // Whether this DS declares a frame wrapper (a `build.frame` path or inline
    // `build.frameSource`). Stamped onto the Backend row so row-only consumers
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

    // Push the Starting transition to Backend so `statecraft live
    // status --wait` (and the `--wait` flags on `import` / `live
    // build`) can detect "build A → build B" via the server-minted
    // `attemptId`. Fire-and-forget: a Backend write failure here adds
    // ~100ms latency to the first poll but doesn't break the build.
    if let Err(e) = start_attempt(engine.client(), &known.id).await {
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

    // A coding agent's check may be building in the same folder.
    let folder_lock = crate::importer::bundler::lock_live_build(&scratch).await;
    let built = build_live_bundle(spec, run_install_scripts, Some(engine.process_registry())).await;
    // The repo must be left unchanged: the results move to a folder outside
    // it, and the build's working files go.
    let kept = crate::importer::bundler::move_live_build_out_of_repo(&scratch);
    drop(folder_lock);
    let artifacts = match built {
        Ok(mut a) => {
            a.scratch_dir = kept.clone();
            a.build_log = kept.join("build.log");
            a
        }
        Err(mut import_err) => {
            if let Some(rel) = import_err.log_path.as_deref().and_then(|p| p.strip_prefix(&scratch).ok()) {
                import_err.log_path = Some(kept.join(rel));
            }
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
                // End the attempt on the server, so neither `--wait` nor the
                // pages keep showing a build that is no longer running. The
                // app is quitting, so this gets a short time limit.
                let cancelled = engine.client().record_build_state(
                    &known.id,
                    BuildStateUpdate::Cancelled { completed_at_ms: now_ms() },
                );
                match tokio::time::timeout(std::time::Duration::from_secs(2), cancelled).await {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => debug!("[ws:{}] recording the stopped build for {slug} failed: {e:#}", engine.workspace_id),
                    Err(_) => debug!("[ws:{}] recording the stopped build for {slug} timed out", engine.workspace_id),
                }
                return Ok(BuildOutcome::CancelledByShutdown);
            }
            // Publish a failure status so the editor + agents know the
            // canvas is rendering a stale-but-valid bundle. The bundle
            // pointer is intentionally untouched, so last-good keeps serving
            // until the engineer fixes the build.
            engine.clear_build_phase(slug);
            clear_stale_dev_server_if_not_running(engine, slug, &known.id).await;
            publish_build_status(
                engine,
                slug,
                &known.id,
                BuildStatusUpdate::Failed(&import_err),
                "build",
                &warnings,
            )
            .await;
            return Err(BuildError::Build(Box::new(import_err)));
        }
    };

    warnings.extend(artifacts.warnings.iter().cloned());
    // The folder watcher ignores these files, so a plugin that writes into
    // the repo on every build does not start the next one.
    crate::live_source::build_echo::record_build_writes(&engine.workspace_id, slug, &artifacts.repo_writes);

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

    // The record of npm components is published with the bundle. A build
    // with the same bytes but a new record, such as the first build by a
    // newer Statecraft, publishes it.
    let package_exports = crate::importer::bundler::read_package_exports(&artifacts.scratch_dir);
    if build_is_unchanged(&known, &js_hash, css_hash.as_deref(), &package_exports) {
        info!(
            "[ws:{}] local build no-op: slug={slug} hash={js_hash} (skipping upload)",
            engine.workspace_id
        );
        // Stamp the marker even on no-op: the source tree is now in sync
        // with the published bundle, so the next daemon startup shouldn't
        // schedule a redundant rebuild that'll just end up here again.
        if let Some(stamp) = source_stamp(&repo_root) {
            if let Err(err) = write_build_marker(&scratch, &stamp) {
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
                Some(manifest_path.as_str()),
            )
            .await
        {
            warn!(
                "[ws:{}] mirroring manifest to row for {slug} (no-op) failed: {err:#}",
                engine.workspace_id
            );
        }
        save_repo(engine, &known.id, &manifest, &repo_root, &manifest_path).await;
        // No-op is still a successful build outcome: the engineer's
        // current source tree compiles cleanly. Publish ok so a prior
        // FAIL status (e.g. they just reverted a broken edit by Cmd-Z)
        // clears immediately instead of lingering until the next byte-
        // changing edit.
        engine.clear_build_phase(slug);
        publish_build_status(engine, slug, &known.id, BuildStatusUpdate::Ok, "build", &warnings).await;
        return Ok(BuildOutcome::NoChange { js_hash });
    }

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

    // Upload the build output and publish it (`crate::bundle_upload`). A
    // single-file design system uploads one JS blob and an optional CSS blob.
    // A code-split one uploads its whole dist/ tree so the `/api/ds-assets/`
    // route can serve it under one base.
    let client = engine.client();
    let package_exports_ref = package_exports.as_slice();
    let (ds_id, js_hash_ref, css_hash_ref, exports_ref) =
        (known.id.as_str(), js_hash.as_str(), css_hash.as_deref(), bundle_exports.as_slice());
    let (row_yaml_ref, manifest_yaml_ref) = (row_yaml.as_str(), manifest.yaml.as_str());
    let upload = crate::bundle_upload::upload_and_publish(
        client,
        UploadAuth::Session {
            workspace_id: &engine.workspace_id,
        },
        BundleUpload::from_artifacts(artifacts),
        Some("The next save will retry."),
        move |uploaded| async move {
            client
                .publish_live_bundle(
                    ds_id,
                    &uploaded.js_storage_id,
                    uploaded.css_storage_id.as_deref(),
                    js_hash_ref,
                    css_hash_ref,
                    exports_ref,
                    package_exports_ref,
                    // Mirror the stripped manifest onto the row in the same
                    // publish (issue #49 follow-up) so a byte-changing edit
                    // that also touched `scope:`/`components:` lands both at
                    // once.
                    Some(row_yaml_ref),
                    // Full unstripped manifest for the in-app YAML view.
                    Some(manifest_yaml_ref),
                    has_frame,
                    // Multi-asset manifest (None for the single-file path).
                    uploaded.assets.as_deref(),
                    uploaded.entry_path(),
                    uploaded.content_hash.as_deref(),
                )
                .await
                .context("publishLiveBundle")
        },
    )
    .await;
    match upload {
        Ok(uploaded) => {
            if let Some(assets) = &uploaded.assets {
                info!(
                    "[ws:{}] multi-asset upload: slug={slug} assets={}",
                    engine.workspace_id,
                    assets.len()
                );
            }
        }
        Err(failure) => {
            engine.clear_build_phase(slug);
            publish_build_status(
                engine,
                slug,
                &known.id,
                BuildStatusUpdate::Failed(&failure.error),
                "publish",
                &warnings,
            )
            .await;
            return Err(match failure.source {
                Some(e) => BuildError::Publish(e),
                None => BuildError::Build(Box::new(failure.error)),
            });
        }
    }

    engine.clear_build_phase(slug);
    save_repo(engine, &known.id, &manifest, &repo_root, &manifest_path).await;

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
        package_exports.clone(),
    );

    // Stamp the build marker so resume-on-startup can detect "nothing
    // changed since last build" and skip the Vite spawn.
    if let Some(stamp) = source_stamp(&repo_root) {
        if let Err(err) = write_build_marker(&scratch, &stamp) {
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
    publish_build_status(engine, slug, &known.id, BuildStatusUpdate::Ok, "publish", &warnings).await;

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

#[derive(Clone, Copy)]
enum BuildStatusUpdate<'a> {
    Ok,
    Failed(&'a ImportError),
}

/// Record the start of a build attempt. The server gives it a new
/// `attemptId`, so `statecraft live status --wait` waits for this attempt's
/// result rather than printing the previous one.
async fn start_attempt(client: &crate::backend_client::BackendHttpClient, design_system_id: &str) -> Result<()> {
    client
        .record_build_state(
            design_system_id,
            BuildStateUpdate::Starting {
                started_at_ms: now_ms(),
                phase: "build",
                publisher_kind: Some("desktop"),
            },
        )
        .await
}

/// The failed build for a manifest that does not load. The detail is the
/// loader's own message, such as "put the version in quotes". The loader
/// starts it with "manifest at <absolute path>:". The title already names the
/// file, so that prefix is removed, and any other mention of the absolute path
/// becomes `manifest_path`, which is relative to the repo.
fn manifest_load_error(
    manifest_path: &str,
    manifest_abs: &Path,
    err: &super::manifest::ManifestError,
) -> ImportError {
    // The loader may name the file by its canonical path, such as
    // `/private/var/…` for `/var/…` on macOS, so both spellings are removed,
    // the longer first.
    let mut spellings = vec![manifest_abs.display().to_string()];
    if let Ok(canonical) = manifest_abs.canonicalize() {
        spellings.insert(0, canonical.display().to_string());
    }
    let mut detail = err.to_string();
    for abs in &spellings {
        if let Some(rest) = detail.strip_prefix(&format!("manifest at {abs}: ")) {
            detail = rest.to_string();
            break;
        }
    }
    for abs in &spellings {
        detail = detail.replace(abs.as_str(), manifest_path);
    }
    ImportError::plain(format!("`{manifest_path}` is not valid"), detail)
}

/// What [`Shareable::error`] removes from a failed build before the server
/// stores it. The status and `lastBuild` are readable by every member of the
/// workspace, so:
///
/// - each secret value becomes `[removed]`, and so does the user name and
///   password of a URL (see [`crate::secrets`])
/// - a path under the repo becomes relative to the repo root
/// - the home folder becomes `~`
///
/// A folder matches only when a separator or the end of a path follows it,
/// so `/Users/ana` does not match `/Users/anabel`. Both the spelling the
/// registry uses and the canonical one are matched, such as `/private/var/…`
/// for `/var/…` on macOS, or the real folder of a symlinked home.
pub struct Shareable {
    /// Spellings of the repo root, longest first.
    roots: Vec<String>,
    /// Spellings of the home folder, longest first.
    homes: Vec<String>,
    secrets: Vec<String>,
}

impl Shareable {
    pub fn new(roots: &[PathBuf], home: Option<&Path>, secrets: Vec<String>) -> Self {
        let spellings = |paths: Vec<PathBuf>| {
            let mut out: Vec<String> = paths
                .iter()
                .flat_map(|p| [Some(p.clone()), p.canonicalize().ok()])
                .flatten()
                .map(|p| p.display().to_string().trim_end_matches(['/', '\\']).to_string())
                .filter(|p| p.len() > 1)
                .collect();
            out.sort_by_key(|p| std::cmp::Reverse(p.len()));
            out.dedup();
            out
        };
        Self {
            roots: spellings(roots.to_vec()),
            homes: spellings(home.map(Path::to_path_buf).into_iter().collect()),
            secrets,
        }
    }

    /// For text about `roots` on this computer: its home folder, and the
    /// credential values in the environment and `client`.
    pub fn on_this_computer(roots: &[PathBuf], client: &crate::backend_client::BackendHttpClient) -> Self {
        let home = directories::BaseDirs::new().map(|b| b.home_dir().to_path_buf());
        let mut secrets = crate::secrets::credential_values(std::env::vars_os());
        secrets.extend(client.secret_values());
        Self::new(roots, home.as_deref(), secrets)
    }

    /// For a build of `slug` by `engine`: its repo root, this computer's home
    /// folder, and the secret values the build could have printed. See
    /// [`build_secret_values`].
    pub(crate) fn for_build(engine: &WorkspaceSyncEngine, slug: &str) -> Self {
        let home = directories::BaseDirs::new().map(|b| b.home_dir().to_path_buf());
        let sources = load_sources(&engine.workspace_id, slug).ok();
        let roots: Vec<PathBuf> = sources.iter().map(|(root, _)| root.clone()).collect();
        let mut folders = roots.clone();
        if let Some(dir) = sources.as_ref().and_then(|(root, manifest)| root.join(manifest).parent().map(Path::to_path_buf)) {
            folders.push(dir);
        }
        let mut secrets = build_secret_values(&folders, home.as_deref());
        secrets.extend(engine.client().secret_values());
        Self::new(&roots, home.as_deref(), secrets)
    }

    /// For `statecraft design-system serve` against a manifest checkout:
    /// strips the git checkout root, the manifest folder, `~`, and any
    /// credential values from the environment, `.env*` and `.npmrc`.
    pub fn for_manifest(manifest_path: &Path) -> Self {
        let home = directories::BaseDirs::new().map(|b| b.home_dir().to_path_buf());
        let manifest_dir = manifest_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        let git_top = std::process::Command::new("git")
            .arg("-C")
            .arg(&manifest_dir)
            .args(["rev-parse", "--show-toplevel"])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let mut roots = Vec::new();
        if let Some(top) = git_top {
            roots.push(top);
        }
        if !roots.contains(&manifest_dir) {
            roots.push(manifest_dir.clone());
        }
        let secrets = build_secret_values(&roots, home.as_deref());
        Self::new(&roots, home.as_deref(), secrets)
    }

    /// `text` with secrets removed, repo paths relative and the home folder
    /// as `~`.
    pub fn text(&self, text: &str) -> String {
        let mut out = crate::secrets::redact(text, &self.secrets);
        for root in &self.roots {
            out = replace_folder(&out, root, None);
        }
        self.tilde(&out)
    }

    /// `text` with secrets removed and the home folder as `~`. Used for the
    /// log path, which keeps its place on disk.
    fn tilde(&self, text: &str) -> String {
        let mut out = crate::secrets::redact(text, &self.secrets);
        for home in &self.homes {
            out = replace_folder(&out, home, Some("~"));
        }
        out
    }

    /// `err` as the server may store it. The setup command is left out: it
    /// names a folder on this computer, and only this computer's own record
    /// needs it.
    fn error(&self, err: &ImportError) -> ImportError {
        ImportError {
            title: self.text(&err.title),
            detail: self.text(&err.detail),
            suggestion: err.suggestion.as_deref().map(|s| self.text(s)),
            log_path: err.log_path.as_ref().map(|p| PathBuf::from(self.tilde(&p.display().to_string()))),
            command: None,
        }
    }

    pub fn warnings(&self, warnings: &[crate::importer::BuildWarning]) -> Vec<crate::importer::BuildWarning> {
        warnings
            .iter()
            .map(|w| crate::importer::BuildWarning { message: self.text(&w.message), ..w.clone() })
            .collect()
    }

    pub fn dev_server_info(
        &self,
        info: &crate::importer::dev_server::DevServerInfo,
    ) -> crate::importer::dev_server::DevServerInfo {
        let mut cleaned = info.clone();
        cleaned.warnings = self.warnings(&info.warnings);
        cleaned
    }

    pub fn dev_server_failure(
        &self,
        failure: &crate::importer::dev_server::DevServerFailure,
    ) -> crate::importer::dev_server::DevServerFailure {
        use crate::importer::dev_server::{DevServerError, DevServerFailure};
        DevServerFailure {
            error: DevServerError {
                title: self.text(&failure.error.title),
                detail: self.text(&failure.error.detail),
                suggestion: failure.error.suggestion.as_deref().map(|s| self.text(s)),
            },
            warnings: self.warnings(&failure.warnings),
        }
    }

    pub(crate) fn dev_server_record(
        &self,
        record: &crate::importer::dev_server::DevServerRecord,
    ) -> crate::importer::dev_server::DevServerRecord {
        use crate::importer::dev_server::DevServerRecord;
        match record {
            DevServerRecord::Running { info, started_at_ms } => DevServerRecord::Running {
                info: self.dev_server_info(info),
                started_at_ms: *started_at_ms,
            },
            DevServerRecord::Failed { failure, started_at_ms } => DevServerRecord::Failed {
                failure: self.dev_server_failure(failure),
                started_at_ms: *started_at_ms,
            },
        }
    }
}

/// `text` with each mention of `folder` replaced. With `Some(name)`, the
/// folder becomes `name` and what follows it stays. With `None`, the folder
/// and the separator after it are removed, so a path under it becomes
/// relative, and a bare mention of the folder stays. A mention counts only
/// when `/`, `\`, the end of the text or a character that cannot be part of a
/// file name follows it.
fn replace_folder(text: &str, folder: &str, name: Option<&str>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(folder) {
        let after = &rest[at + folder.len()..];
        let next = after.chars().next();
        let is_sep = matches!(next, Some('/') | Some('\\'));
        let ends = match next {
            None => true,
            Some(c) => !(c.is_alphanumeric() || matches!(c, '.' | '-' | '_')),
        };
        out.push_str(&rest[..at]);
        match (name, is_sep, ends) {
            (Some(name), _, true) | (Some(name), true, _) => out.push_str(name),
            (None, true, _) => {
                rest = &after[1..];
                continue;
            }
            _ => out.push_str(folder),
        }
        rest = after;
    }
    out.push_str(rest);
    out
}

/// The secret values a build in `folders` could print: the credential
/// variables it runs with, those in the `.env` files Vite loads for a
/// production build, and those in the `.npmrc` files npm reads, in `folders`
/// and in `home`. Vite and npm choose which of these files to read by their
/// own settings, so a file listed here may not have been read. Removing its
/// values anyway does no harm.
fn build_secret_values(folders: &[PathBuf], home: Option<&Path>) -> Vec<String> {
    let mut secrets = crate::secrets::credential_values(std::env::vars_os());
    for folder in folders {
        for name in [".env", ".env.local", ".env.production", ".env.production.local", ".npmrc"] {
            secrets.extend(crate::secrets::file_credential_values(&folder.join(name)));
        }
    }
    if let Some(home) = home {
        secrets.extend(crate::secrets::file_credential_values(&home.join(".npmrc")));
    }
    secrets
}

/// This daemon's own record of a finished build, for the "On this Mac" row.
/// It keeps this computer's absolute paths and the setup command, which the
/// server's copy leaves out, but not `secrets`. `phase` is `publish` when the
/// build worked and the upload failed.
fn own_build_record(
    outcome: BuildStatusUpdate<'_>,
    phase: &str,
    completed_at_ms: f64,
    secrets: &[String],
) -> crate::backend_client::LastBuild {
    let clean = |text: &str| crate::secrets::redact(text, secrets);
    let (status, error) = match outcome {
        BuildStatusUpdate::Ok => ("ok", None),
        BuildStatusUpdate::Failed(err) => (
            "failed",
            Some(crate::backend_client::LastBuildError {
                title: clean(&err.title),
                detail: clean(&err.detail),
                suggestion: err.suggestion.as_deref().map(clean),
                log_path: err.log_path.as_ref().map(|p| p.display().to_string()),
                command: err.command.clone(),
            }),
        ),
    };
    crate::backend_client::LastBuild {
        attempt_id: String::new(),
        started_at_ms: completed_at_ms,
        phase: phase.to_string(),
        status: status.to_string(),
        completed_at_ms: Some(completed_at_ms),
        error,
        publisher_kind: Some("desktop".to_string()),
    }
}

/// Report a manifest that cannot be used as a failed build attempt: the
/// editor's row, `statecraft live status` and `_status.md` all show `err`,
/// and the previous build's result no longer reads as current. Nothing is
/// reported for a slug the server has not acknowledged yet, or for a
/// built-in row. Returns the error for the caller to return.
async fn clear_stale_dev_server_if_not_running(
    engine: &WorkspaceSyncEngine,
    slug: &str,
    design_system_id: &str,
) {
    if !crate::importer::dev_server::is_running_in_process(&engine.workspace_id, slug).await {
        engine.set_dev_server_snapshot(slug, None);
        let _ = engine.client().set_dev_server(design_system_id, None).await;
    }
}

async fn report_unusable_manifest(engine: &WorkspaceSyncEngine, slug: &str, err: ImportError) -> BuildError {
    if let Some(known) = engine.known_for_slug(slug).filter(|k| k.builtin_key.is_none()) {
        engine.clear_build_phase(slug);
        clear_stale_dev_server_if_not_running(engine, slug, &known.id).await;
        if let Err(e) = start_attempt(engine.client(), &known.id).await {
            warn!("[ws:{}] recording lastBuild start for {slug} failed: {e:#}", engine.workspace_id);
        }
        publish_build_status(engine, slug, &known.id, BuildStatusUpdate::Failed(&err), "build", &[]).await;
    }
    BuildError::Setup(format!("{}\n{}", err.title, err.detail))
}

/// Push a fresh `DesignSystemStatus` to Backend and update the engine's
/// in-memory copy so `_status.md` regen picks it up immediately.
/// Phase: `resolver` for both ok and failure, since Vite-build outcomes affect
/// whether the bundle's exports resolve to renderable React components.
///
/// Also writes the terminal `lastBuild` slot via `recordBuildState` so the
/// CLI's `--wait` verbs can detect terminal state without grepping
/// `_status.md`. The two writes are independent: a Backend error on the
/// status mutation no longer skips the `recordBuildState` write, which would
/// otherwise hang `live status --wait` on transient network failures.
///
/// The server gets the text cleaned by [`Shareable`]. This computer keeps
/// the full text, with its absolute paths and setup command, in its own
/// record and in `_status.md`. `phase` is `publish` when the build worked
/// and the upload failed.
async fn publish_build_status(
    engine: &WorkspaceSyncEngine,
    slug: &str,
    design_system_id: &str,
    outcome: BuildStatusUpdate<'_>,
    phase: &str,
    warnings: &[crate::importer::BuildWarning],
) {
    let now = now_ms();
    let shareable = Shareable::for_build(engine, slug);
    engine.record_own_build(design_system_id, own_build_record(outcome, phase, now, &shareable.secrets));
    let (status, build_state) =
        send_build_status(engine.client(), design_system_id, outcome, warnings, &shareable, now).await;
    match status {
        Ok(()) => engine.record_status(slug, build_status(outcome, warnings, now)),
        Err(e) => warn!(
            "[ws:{}] publishing build status for {slug} failed: {e:#}",
            engine.workspace_id
        ),
    }
    if let Err(e) = build_state {
        warn!(
            "[ws:{}] recording lastBuild terminal state for {slug} failed: {e:#}",
            engine.workspace_id
        );
    }

    // Refresh `_status.md` so the new verdict (FAIL after build error,
    // back to OK on recovery) lands on disk in the same write cycle as
    // the Backend publish, so agents tailing the file see the change
    // without waiting for the next poll-driven regen.
    if let Err(err) = engine.write_status_md() {
        warn!(
            "[ws:{}] _status.md regen after build status publish failed: {err:#}",
            engine.workspace_id
        );
    }
}

/// Tell the user that changes made during builds no longer start builds for
/// `slug`, because each build changed files that started the next one and
/// the bundle came out the same each time. Adds a warning to the status the
/// last build published.
pub async fn report_rebuild_loop(engine: &WorkspaceSyncEngine, slug: &str, paths: &[PathBuf]) {
    let Some(known) = engine.known_for_slug(slug) else {
        return;
    };
    let repo_root = load_sources(&engine.workspace_id, slug).ok().map(|(root, _)| root);
    let warning = rebuild_loop_warning(paths, repo_root.as_deref());
    warn!("[ws:{}] {slug}: {}", engine.workspace_id, warning.message);
    let mut status = known.status.clone().unwrap_or_else(|| build_status(BuildStatusUpdate::Ok, &[], now_ms()));
    status.warnings.retain(|w| w.code != warning.code);
    status.warnings.push(warning);
    match engine.client().update_design_system_status(&known.id, &status).await {
        Ok(()) => engine.record_status(slug, status),
        Err(e) => warn!(
            "[ws:{}] publishing the rebuild loop warning for {slug} failed: {e:#}",
            engine.workspace_id
        ),
    }
    if let Err(err) = engine.write_status_md() {
        warn!("[ws:{}] _status.md regen after rebuild loop failed: {err:#}", engine.workspace_id);
    }
}

/// The warning [`report_rebuild_loop`] adds. `paths` are the files the
/// builds changed. They are named relative to `repo_root` when inside it.
fn rebuild_loop_warning(paths: &[PathBuf], repo_root: Option<&Path>) -> crate::importer::BuildWarning {
    let roots: Vec<PathBuf> = repo_root
        .map(|r| {
            let mut v = vec![r.to_path_buf()];
            if let Ok(real) = r.canonicalize() {
                v.push(real);
            }
            v
        })
        .unwrap_or_default();
    let shown = |p: &PathBuf| {
        roots
            .iter()
            .find_map(|r| p.strip_prefix(r).ok())
            .unwrap_or(p)
            .display()
            .to_string()
    };
    let names: Vec<String> = paths.iter().take(10).map(|p| format!("`{}`", shown(p))).collect();
    let more = paths.len().saturating_sub(names.len());
    let list = if more > 0 { format!("{} and {more} more", names.join(", ")) } else { names.join(", ") };
    crate::importer::BuildWarning::new(
        "rebuild_loop_stopped",
        format!(
            "Statecraft stopped rebuilding after {limit} builds in a row that changed nothing. \
             Each build changed these files, and each change started the next build: {list}. \
             A plugin in your bundler config writes them. \
             Add that plugin's name to `build.pluginFilter.exclude` in statecraft.yaml. \
             Files you save while no build is running still start a build.",
            limit = crate::live_source::build_echo::LOOP_LIMIT,
        ),
    )
}

/// The status a build writes, from `outcome` as it is given.
fn build_status(
    outcome: BuildStatusUpdate<'_>,
    warnings: &[crate::importer::BuildWarning],
    checked_at: f64,
) -> DesignSystemStatus {
    match outcome {
        BuildStatusUpdate::Ok => DesignSystemStatus {
            ok: true,
            phase: "resolver".to_string(),
            errors: vec![],
            warnings: warnings.to_vec(),
            checked_at,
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
                    command: err.command.clone(),
                }],
                checked_at,
                source: "daemon-watcher".to_string(),
                writer_version: None,
            }
        }
    }
}

/// The two Backend writes of [`publish_build_status`]: the row's status, and
/// the terminal `lastBuild` slot. Both carry `outcome` and `warnings` cleaned
/// by `shareable`. Returns the result of each write.
async fn send_build_status(
    client: &crate::backend_client::BackendHttpClient,
    design_system_id: &str,
    outcome: BuildStatusUpdate<'_>,
    warnings: &[crate::importer::BuildWarning],
    shareable: &Shareable,
    now: f64,
) -> (Result<()>, Result<()>) {
    let shared_err = match outcome {
        BuildStatusUpdate::Ok => None,
        BuildStatusUpdate::Failed(err) => Some(shareable.error(err)),
    };
    let shared_outcome = match &shared_err {
        Some(err) => BuildStatusUpdate::Failed(err),
        None => BuildStatusUpdate::Ok,
    };
    let status = build_status(shared_outcome, &shareable.warnings(warnings), now);
    let status_result = client.update_design_system_status(design_system_id, &status).await;

    // Push terminal `lastBuild` for `--wait` pollers. Independent of the
    // status write above so a transient network failure on one doesn't
    // strand the other.
    let log_path = shared_err
        .as_ref()
        .and_then(|e| e.log_path.as_ref())
        .map(|p| p.to_string_lossy().into_owned());
    let build_update = match &shared_err {
        None => BuildStateUpdate::Ok {
            completed_at_ms: now,
        },
        Some(err) => BuildStateUpdate::Failed {
            completed_at_ms: now,
            title: &err.title,
            detail: &err.detail,
            suggestion: err.suggestion.as_deref(),
            log_path: log_path.as_deref(),
        },
    };
    let build_state = client.record_build_state(design_system_id, build_update).await;
    (status_result, build_state)
}

/// Resolve `(repo_root, manifest_path)` for `slug` in `workspace_id`.
/// Splits the registry lookup out so the build path stays
/// linear and the error messages stay specific.
/// The scratch directory `run_live_build` would use for this slug, resolved the
/// same way it does: registry → manifest → manifest dir + `install.installCwd`.
///
/// `None` when the registry entry or manifest cannot be read. Callers that are only
/// checking something (the resume sweep) skip; the build path reports the
/// underlying error properly instead of coming through here.
/// Whether the design system builds with the repo's own bundler, and so gets a
/// dev server. See `importer::dev_server`.
fn uses_dev_server(workspace_id: &str, slug: &str) -> bool {
    let Ok((repo_root, manifest_path)) = load_sources(workspace_id, slug) else {
        return false;
    };
    let Ok(manifest) = load_manifest(&repo_root.join(&manifest_path)) else {
        return false;
    };
    manifest
        .build
        .native
        .as_ref()
        .is_some_and(|n| n.bundler.is_repo_bundler())
}

fn scratch_for_registered_slug(workspace_id: &str, slug: &str) -> Option<PathBuf> {
    let (repo_root, manifest_path) = load_sources(workspace_id, slug).ok()?;
    let manifest = load_manifest(&repo_root.join(&manifest_path)).ok()?;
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
) -> Result<(PathBuf, String), BuildError> {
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

    let manifest_path = registry_entry.manifest_path.clone().ok_or_else(|| {
        BuildError::Setup(format!(
            "the registration for `{slug}` does not say where its statecraft.yaml is. \
             Run `statecraft design-system add {} --manifest statecraft.yaml` to add it again.",
            repo_root.display(),
        ))
    })?;

    Ok((repo_root, manifest_path))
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
    use crate::importer::dev_server::{ensure, DevServerRecord, Ensured};
    let update = match ensure(&engine.workspace_id, slug, plan).await {
        Ok(Ensured::Unchanged) => return,
        Ok(Ensured::Started(record)) => {
            if let DevServerRecord::Running { info, .. } = &record {
                tracing::info!("[dev-server] `{slug}` running at {}", info.origin);
            }
            Some(record)
        }
        Ok(Ensured::Stopped) => None,
        Err(failure) => {
            warn!("[dev-server] `{slug}` did not start: {failure}");
            Some(DevServerRecord::Failed {
                failure,
                started_at_ms: now_ms(),
            })
        }
    };
    let cleaned = update.as_ref().map(|r| Shareable::for_build(engine, slug).dev_server_record(r));
    engine.set_dev_server_snapshot(slug, cleaned.clone());
    let _ = engine.write_status_md();
    if let Err(e) = engine.client().set_dev_server(design_system_id, cleaned.as_ref()).await {
        warn!("[dev-server] recording the dev server for `{slug}` failed: {e:#}");
        crate::importer::dev_server::mark_warnings_unsent(&engine.workspace_id, slug).await;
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
// On start, sync reads each registered folder's `SourceStamp` and
// compares it with the per-slug `last-built.json` marker. If a file is
// newer, a path was added or removed, or there is no marker, it schedules
// a rebuild, so edits made while sync was not running still reach the
// canvas.
// ===================================================================

/// What a design system's folder held when it was last built: the newest
/// modification time of its files, and a hash of the paths of its files and
/// folders. A new or edited file moves the time. A deleted or renamed file or
/// folder changes the hash.
///
/// Folder modification times are not used. Statecraft's own build folders,
/// such as `.statecraft-live-build/`, come and go with each build and dev
/// server, and change the modification time of the folder that holds them.
/// Those folders, and the others the watcher ignores, are skipped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceStamp {
    pub max_mtime_ms: u128,
    /// `None` in a marker written before the hash was recorded.
    pub paths_hash: Option<String>,
}

/// The [`SourceStamp`] of `root`, or `None` for a folder with no files.
/// Unreadable folders and files are skipped.
pub fn source_stamp(root: &Path) -> Option<SourceStamp> {
    use sha2::{Digest, Sha256};
    fn walk(root: &Path, dir: &Path, max: &mut u128, paths: &mut Vec<String>) {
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
            paths.push(path.strip_prefix(root).unwrap_or(&path).to_string_lossy().into_owned());
            if meta.is_dir() {
                walk(root, &path, max, paths);
                continue;
            }
            if let Some(d) = meta.modified().ok().and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok()) {
                *max = (*max).max(d.as_millis());
            }
        }
    }
    let mut max: u128 = 0;
    let mut paths = Vec::new();
    walk(root, root, &mut max, &mut paths);
    if max == 0 {
        return None;
    }
    paths.sort();
    let hash = Sha256::digest(paths.join("\n").as_bytes());
    Some(SourceStamp { max_mtime_ms: max, paths_hash: Some(format!("{hash:x}")) })
}

/// The marker for the build that uses `scratch`. It is kept outside the
/// repo, with the build's other results.
fn build_marker_path(scratch: &Path) -> PathBuf {
    crate::importer::bundler::kept_live_build_dir(scratch).join(BUILD_MARKER_FILENAME)
}

pub fn write_build_marker(scratch: &Path, stamp: &SourceStamp) -> std::io::Result<()> {
    let path = build_marker_path(scratch);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let body = serde_json::json!({
        "maxMtimeMs": stamp.max_mtime_ms.to_string(),
        "pathsHash": stamp.paths_hash,
    })
    .to_string();
    fs::write(path, body)
}

/// Whether a build matches what the row says was last published: the same
/// JavaScript, the same CSS and the same record of npm components. Such a
/// build does not publish. The CSS counts on its own: a Tailwind change can
/// leave the JavaScript the same and change only the CSS.
fn build_is_unchanged(
    known: &crate::workspace_sync_engine::KnownDs,
    js_hash: &str,
    css_hash: Option<&str>,
    package_exports: &[crate::importer::bundler::PackageExport],
) -> bool {
    let published = known.published_bundle.as_ref();
    published.is_some_and(|p| p.js_hash == js_hash)
        && published.and_then(|p| p.css_hash.as_deref()) == css_hash
        && same_package_exports(package_exports, known.package_exports.as_deref().unwrap_or_default())
}

/// Whether two records of npm components hold the same exports, in any order.
fn same_package_exports(
    a: &[crate::importer::bundler::PackageExport],
    b: &[crate::importer::bundler::PackageExport],
) -> bool {
    let key = |list: &[crate::importer::bundler::PackageExport]| {
        let mut v: Vec<(String, String)> = list.iter().map(|e| (e.name.clone(), e.package.clone())).collect();
        v.sort();
        v
    };
    key(a) == key(b)
}

fn read_build_marker(scratch: &Path) -> Option<SourceStamp> {
    let bytes = fs::read(build_marker_path(scratch)).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    // Stored as a string, because JSON numbers lose precision on large
    // millisecond times. An older marker may hold a number.
    let raw = v.get("maxMtimeMs")?;
    let max_mtime_ms = match raw.as_str() {
        Some(text) => text.parse::<u128>().ok()?,
        None => raw.as_u64()? as u128,
    };
    let paths_hash = v.get("pathsHash").and_then(serde_json::Value::as_str).map(str::to_string);
    Some(SourceStamp { max_mtime_ms, paths_hash })
}

/// Walk the registry, and for each slug whose entry-graph has changed
/// since the last successful build (or that has no marker yet),
/// `schedule_live_build`. Cheap fast path when nothing changed: just a
/// directory walk + JSON read per slug, no Vite spawn. An unchanged design
/// system that builds with the repo's own bundler gets its dev server
/// started without a build.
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
        let current = source_stamp(&entry.repo_root);
        let marker = read_build_marker(&scratch);
        let wants_dev_server = uses_dev_server(&engine.workspace_id, &entry.slug);
        match resume_action(current.as_ref(), marker.as_ref(), wants_dev_server) {
            ResumeAction::Nothing => {
                debug!(
                    "[ws:{}] resume: {} unchanged since last build, skipping",
                    engine.workspace_id, entry.slug
                );
            }
            ResumeAction::StartDevServer => {
                info!(
                    "[ws:{}] resume: starting the dev server for {} (unchanged since last build)",
                    engine.workspace_id, entry.slug
                );
                let engine = std::sync::Arc::clone(engine);
                tokio::spawn(async move { start_dev_server_without_build(&engine, &entry.slug).await });
            }
            ResumeAction::Build => {
                info!(
                    "[ws:{}] resume: scheduling rebuild for {} (files changed since last build)",
                    engine.workspace_id, entry.slug
                );
                std::sync::Arc::clone(engine).schedule_live_build(entry.slug);
            }
        }
    }
}

/// What a design system needs when sync starts.
#[derive(Debug, PartialEq, Eq)]
enum ResumeAction {
    Nothing,
    StartDevServer,
    Build,
}

/// What a design system needs when sync starts. `current` is its folder now
/// and `marker` the folder at its last successful build. A missing marker
/// means it has never built here, or its kept build files are gone.
fn resume_action(current: Option<&SourceStamp>, marker: Option<&SourceStamp>, wants_dev_server: bool) -> ResumeAction {
    let needs_rebuild = match (current, marker) {
        (Some(now), Some(prev)) => {
            now.max_mtime_ms > prev.max_mtime_ms
                || prev.paths_hash.as_ref().is_some_and(|h| now.paths_hash.as_ref() != Some(h))
        }
        (Some(_), None) => true,
        (None, _) => false,
    };
    if needs_rebuild {
        ResumeAction::Build
    } else if wants_dev_server {
        ResumeAction::StartDevServer
    } else {
        ResumeAction::Nothing
    }
}

/// Start the dev server for a design system whose folder has not changed
/// since its last successful build. That build installed its packages and
/// published its bundle, so the server starts without another build. Plans
/// the server the same way [`run_live_build`] does.
async fn start_dev_server_without_build(engine: &WorkspaceSyncEngine, slug: &str) {
    let Some(known) = engine.known_for_slug(slug) else {
        return;
    };
    let Ok((repo_root, manifest_path)) = load_sources(&engine.workspace_id, slug) else {
        return;
    };
    let Ok(manifest) = load_manifest(&repo_root.join(&manifest_path)) else {
        return;
    };
    let manifest_dir = manifest.path.parent().map(Path::to_path_buf).unwrap_or(repo_root);
    let scratch = crate::importer::bundler::scratch_dir_for(
        &manifest_dir,
        manifest.install.install_cwd.as_deref(),
        slug,
        LIVE_SCRATCH_DIR,
    );
    let inputs = manifest.live_build_inputs();
    let spec = inputs.live_spec(&manifest_dir, scratch, manifest.unocss_extra_safelist.clone(), false);
    let plan = engine.ds_folder.parent().and_then(|workspace_folder| {
        let folders = crate::importer::dev_server::frame_folders(workspace_folder, &known.id);
        crate::importer::dev_server::plan(&spec, &folders, &known.id)
    });
    ensure_dev_server(engine, slug, &known.id, plan).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The warning is shown in the editor and the CLI as one paragraph.
    #[test]
    fn the_rebuild_loop_warning_reads_as_plain_sentences() {
        let w = rebuild_loop_warning(&[PathBuf::from("/repo/app/loop-out.txt")], Some(Path::new("/repo")));
        assert!(!w.message.contains("  "), "{}", w.message);
        assert!(w.message.contains("`app/loop-out.txt`"), "{}", w.message);
        assert!(!w.message.contains("/repo"), "{}", w.message);
        assert!(w.message.contains("`build.pluginFilter.exclude` in statecraft.yaml"), "{}", w.message);
        assert_eq!(w.code, "rebuild_loop_stopped");
        // A file outside the repo keeps its full path.
        let w = rebuild_loop_warning(&[PathBuf::from("/elsewhere/out.txt")], Some(Path::new("/repo")));
        assert!(w.message.contains("`/elsewhere/out.txt`"), "{}", w.message);
    }

    /// Statecraft's own build folder in an install subfolder comes and goes
    /// with each build and dev server. It changes the subfolder's modified
    /// time, which must not count as a change to the design system.
    #[test]
    fn statecraft_build_folders_do_not_count_as_changes() {
        let repo = tempfile::tempdir().unwrap();
        let client = repo.path().join("client");
        std::fs::create_dir_all(client.join("src")).unwrap();
        std::fs::write(client.join("src/button.ts"), "export {}").unwrap();
        let before = source_stamp(repo.path());
        std::thread::sleep(std::time::Duration::from_millis(20));
        let serve = client.join(LIVE_SCRATCH_DIR).join("ui").join("serve");
        std::fs::create_dir_all(&serve).unwrap();
        std::fs::remove_dir_all(client.join(LIVE_SCRATCH_DIR)).unwrap();
        assert_eq!(source_stamp(repo.path()), before);
        assert_eq!(resume_action(source_stamp(repo.path()).as_ref(), before.as_ref(), false), ResumeAction::Nothing);

        // A deleted file is a change, though no file is newer.
        std::fs::write(client.join("src/old.ts"), "").unwrap();
        let with_old = source_stamp(repo.path());
        std::fs::remove_file(client.join("src/old.ts")).unwrap();
        assert_eq!(resume_action(source_stamp(repo.path()).as_ref(), with_old.as_ref(), false), ResumeAction::Build);
    }

    /// A start with no changes since the last build does not build. A design
    /// system built with the repo's own bundler only needs its dev server.
    #[test]
    fn a_start_with_no_changes_does_not_rebuild() {
        let at = |ms: u128| Some(SourceStamp { max_mtime_ms: ms, paths_hash: Some("h".into()) });
        let r = |now: Option<SourceStamp>, prev: Option<SourceStamp>, dev: bool| resume_action(now.as_ref(), prev.as_ref(), dev);
        assert_eq!(r(at(100), at(100), false), ResumeAction::Nothing);
        assert_eq!(r(at(100), at(100), true), ResumeAction::StartDevServer);
        // A file changed while sync was not running.
        assert_eq!(r(at(101), at(100), true), ResumeAction::Build);
        assert_eq!(r(at(101), at(100), false), ResumeAction::Build);
        // No record of a successful build: never built here, or the kept
        // build files were deleted.
        assert_eq!(r(at(100), None, true), ResumeAction::Build);
        assert_eq!(r(at(100), None, false), ResumeAction::Build);
        // A marker with no hash compares times only.
        let old = Some(SourceStamp { max_mtime_ms: 100, paths_hash: None });
        assert_eq!(r(at(100), old, false), ResumeAction::Nothing);
    }

    /// The marker is read on every daemon start, so it outlives the build. It
    /// is kept outside the repo, which the build must leave unchanged.
    #[test]
    fn the_build_marker_is_kept_outside_the_repo() {
        let repo = tempfile::tempdir().unwrap();
        let scratch = crate::importer::bundler::scratch_dir_for(repo.path(), None, "twenty", LIVE_SCRATCH_DIR);
        let marker = build_marker_path(&scratch);
        assert!(!marker.starts_with(repo.path()), "{} is in the repo", marker.display());
        assert!(!marker.starts_with(repo.path().canonicalize().unwrap()));
    }

    /// A design system with npm components, as the daemon reads it from
    /// `getYamlByIds` after a publish. A second build with nothing changed
    /// must not publish again.
    #[test]
    fn a_second_build_with_nothing_changed_does_not_publish() {
        use crate::importer::bundler::PackageExport;
        let row: crate::backend_client::DesignSystemRow = serde_json::from_value(serde_json::json!({
            "_id": "ds1",
            "workspaceId": "ws1",
            "name": "Memos",
            "slug": "memos-web",
            "yaml": "name: Memos\n",
            "updatedAt": 2.0,
            "publishedBundle": {
                "jsHash": "js1",
                "cssHash": "css1",
                "publishedAt": 1.0,
                "publishedBy": "u1"
            },
            "packageExports": [{ "name": "Button", "package": "@usememos/ui" }]
        }))
        .unwrap();
        let known = crate::workspace_sync_engine::KnownDs {
            id: row.id.clone(),
            yaml: row.yaml.clone(),
            builtin_key: None,
            updated_at: row.updated_at,
            status: None,
            published_bundle: row.published_bundle.clone(),
            foreign_publish_observed_at: None,
            framework: None,
            package_exports: row.package_exports.clone(),
        };
        let record = [PackageExport { name: "Button".into(), package: "@usememos/ui".into() }];
        assert!(build_is_unchanged(&known, "js1", Some("css1"), &record), "nothing changed");
        assert!(!build_is_unchanged(&known, "js2", Some("css1"), &record), "new JavaScript");
        assert!(!build_is_unchanged(&known, "js1", Some("css1"), &[]), "a new record");
    }

    #[test]
    fn package_exports_records_compare_in_any_order() {
        use crate::importer::bundler::PackageExport;
        let e = |name: &str| PackageExport { name: name.into(), package: "@usememos/ui".into() };
        assert!(same_package_exports(&[e("Button"), e("Input")], &[e("Input"), e("Button")]));
        assert!(!same_package_exports(&[e("Button")], &[]));
        assert!(same_package_exports(&[], &[]));
    }

    /// A Backend server that answers every mutation with success and keeps
    /// each request body.
    async fn recording_server() -> (String, std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let kept = std::sync::Arc::clone(&seen);
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut req = Vec::new();
                let mut buf = [0u8; 8192];
                loop {
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    req.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&req);
                    if let Some(split) = text.find("\r\n\r\n") {
                        let len = text[..split]
                            .lines()
                            .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                            .unwrap_or(0);
                        if req.len() >= split + 4 + len {
                            if let Ok(body) = serde_json::from_slice(&req[split + 4..split + 4 + len]) {
                                crate::locks::lock_recover(&kept).push(body);
                            }
                            break;
                        }
                    }
                }
                let body = r#"{"status":"success","value":null}"#;
                let res = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(res.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        (format!("http://{addr}"), seen)
    }

    /// Memos, reduced: an unquoted `version: 22.22` in the `node:` block.
    /// The failed build carries the loader's message, so the editor's row
    /// shows it.
    #[test]
    fn an_unloadable_manifest_becomes_a_failed_build_with_the_loaders_message() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("statecraft.yaml");
        fs::write(&path, "slug: memos\nbuild:\n  framework: react\n  entry: ./src/index.ts\nnode:\n  version: 22.22\n").unwrap();
        fs::create_dir_all(dir.path().join("src")).unwrap();
        fs::write(dir.path().join("src/index.ts"), "export {};\n").unwrap();
        let err = load_manifest(&path).expect_err("an unquoted version is refused");
        let failed = manifest_load_error("web/statecraft.yaml", &path, &err);
        assert_eq!(failed.title, "`web/statecraft.yaml` is not valid");
        assert!(failed.detail.starts_with("`node.version` must be in quotes"), "{}", failed.detail);
        assert!(!failed.detail.contains(&dir.path().display().to_string()), "{}", failed.detail);
    }

    /// The report starts a new attempt, then writes the failed status and
    /// the failed `lastBuild`, so an earlier "ok" no longer reads as current.
    #[tokio::test]
    async fn an_unusable_manifest_is_reported_as_a_new_failed_attempt() {
        let (url, seen) = recording_server().await;
        let client = crate::backend_client::BackendHttpClient::new(url);
        let err = ImportError::plain("`statecraft.yaml` is not valid", "Put the version in quotes, such as \"22.22\".");
        start_attempt(&client, "ds1").await.unwrap();
        let shareable = Shareable::new(&[], None, Vec::new());
        let (status, build_state) =
            send_build_status(&client, "ds1", BuildStatusUpdate::Failed(&err), &[], &shareable, 1.0).await;
        status.unwrap();
        build_state.unwrap();
        let seen = crate::locks::lock_recover(&seen);
        assert!(seen[1]["args"][0]["status"]["errors"][0]["message"]
            .as_str()
            .unwrap()
            .contains("Put the version in quotes"));
        let paths: Vec<&str> = seen.iter().filter_map(|b| b["path"].as_str()).collect();
        assert_eq!(paths, ["designSystems:recordBuildState", "designSystems:updateStatus", "designSystems:recordBuildState"]);
        assert_eq!(seen[0]["args"][0]["update"]["kind"], "starting");
        assert_eq!(seen[1]["args"][0]["status"]["ok"], false);
        assert_eq!(seen[2]["args"][0]["update"]["kind"], "failed");
        assert_eq!(seen[2]["args"][0]["update"]["error"]["title"], "`statecraft.yaml` is not valid");
    }

    #[test]
    fn a_manifest_error_loses_its_absolute_path() {
        let abs = PathBuf::from("/Users/ana/code/app/packages/ui/statecraft.yaml");
        let err = super::super::manifest::ManifestError::NodeVersionNotQuoted {
            path: abs.clone(),
            got: "20.1".into(),
        };
        let out = manifest_load_error("packages/ui/statecraft.yaml", &abs, &err);
        assert_eq!(out.title, "`packages/ui/statecraft.yaml` is not valid");
        assert!(out.detail.starts_with("`node.version` must be in quotes"), "{}", out.detail);
        assert!(!out.detail.contains("/Users/ana"), "{}", out.detail);
    }

    #[test]
    fn a_manifest_error_without_the_usual_prefix_names_the_relative_path() {
        let abs = PathBuf::from("/Users/ana/code/app/statecraft.yaml");
        let err = super::super::manifest::ManifestError::NotFound(abs.clone());
        let out = manifest_load_error("statecraft.yaml", &abs, &err);
        assert_eq!(out.detail, "manifest not found at statecraft.yaml");
    }

    /// A failed build as a real build reports it on this computer: paths
    /// under the repo and the home folder, a setup command, a warning that
    /// names the install folder, and a token from the environment in an
    /// install error.
    fn ana_failed_build() -> (ImportError, Vec<crate::importer::BuildWarning>) {
        let mut err = ImportError::plain(
            "Packages in /Users/ana/code/app/packages/ui are not installed",
            "Could not resolve /Users/ana/code/app/packages/ui/src/Button.tsx\n\
             imported from /Users/ana/code/app/node_modules/x/index.js\n\
             cache at /Users/ana/.npm/_cacache\n\
             npm error 401 for token npm_abcdefgh1234 at https://x-access-token:ghs_xyz@github.com/acme/ui.git",
        );
        err.suggestion = Some("Run the install in /Users/ana/code/app".into());
        err.log_path = Some(PathBuf::from("/Users/ana/code/app/packages/ui/.statecraft-live-build/ui/build.log"));
        err.command = Some(crate::setup_command::SetupCommand {
            command: "pnpm install".into(),
            cwd: PathBuf::from("/Users/ana/code/app/packages/ui"),
            reason: "The packages in this folder are not installed.".into(),
            source: crate::setup_command::SetupCommandSource::PackageManager,
        });
        let warnings = vec![crate::importer::BuildWarning::new(
            "workspace_build_not_run",
            "Statecraft did not run `pnpm build` in /Users/ana/code/app",
        )];
        (err, warnings)
    }

    /// The real send path: both writes the server receives carry no absolute
    /// path, no setup command and no secret. This computer's own record
    /// keeps the paths and the command, but not the secret.
    #[tokio::test]
    async fn a_failed_build_is_cleaned_before_it_is_sent() {
        let (url, seen) = recording_server().await;
        let client = crate::backend_client::BackendHttpClient::new(url).with_token("session-token-abcdefgh");
        let (err, warnings) = ana_failed_build();
        let mut secrets = crate::secrets::credential_values([(
            std::ffi::OsString::from("NPM_TOKEN"),
            std::ffi::OsString::from("npm_abcdefgh1234"),
        )]);
        secrets.extend(client.secret_values());
        let shareable = Shareable::new(&[PathBuf::from("/Users/ana/code/app")], Some(Path::new("/Users/ana")), secrets);
        let (status, build_state) =
            send_build_status(&client, "ds1", BuildStatusUpdate::Failed(&err), &warnings, &shareable, 1.0).await;
        status.unwrap();
        build_state.unwrap();

        let seen = crate::locks::lock_recover(&seen);
        let sent = serde_json::to_string(&*seen).unwrap();
        assert!(!sent.contains("/Users/ana"), "{sent}");
        assert!(!sent.contains("npm_abcdefgh1234"), "{sent}");
        assert!(!sent.contains("ghs_xyz"), "{sent}");
        assert!(!sent.contains("session-token-abcdefgh"), "{sent}");
        let status = &seen[0]["args"][0]["status"];
        assert!(status["errors"][0].get("command").is_none(), "{status}");
        assert_eq!(status["warnings"][0]["message"], "Statecraft did not run `pnpm build` in ~/code/app");
        let error = &seen[1]["args"][0]["update"]["error"];
        assert_eq!(
            error["detail"],
            "Could not resolve packages/ui/src/Button.tsx\nimported from node_modules/x/index.js\n\
             cache at ~/.npm/_cacache\nnpm error 401 for token [removed] at https://[removed]@github.com/acme/ui.git",
        );
        assert_eq!(error["title"], "Packages in packages/ui are not installed");
        assert_eq!(error["logPath"], "~/code/app/packages/ui/.statecraft-live-build/ui/build.log");

        let own = own_build_record(BuildStatusUpdate::Failed(&err), "build", 1.0, &shareable.secrets);
        let own_error = own.error.unwrap();
        assert!(own_error.detail.contains("/Users/ana/code/app/packages/ui/src/Button.tsx"));
        assert!(!own_error.detail.contains("npm_abcdefgh1234"), "{}", own_error.detail);
        assert_eq!(own_error.command.unwrap().cwd, PathBuf::from("/Users/ana/code/app/packages/ui"));
    }

    /// The exact home folder is removed, whatever its name, so no name is
    /// guessed from a pattern.
    #[test]
    fn a_home_folder_with_spaces_is_removed_whole() {
        let shareable = Shareable::new(
            &[PathBuf::from("/Users/Ana Maria Smith/code/app")],
            Some(Path::new("/Users/Ana Maria Smith")),
            Vec::new(),
        );
        assert_eq!(
            shareable.text("Could not resolve /Users/Ana Maria Smith/code/app/src/a.ts from /Users/Ana Maria Smith/.npm"),
            "Could not resolve src/a.ts from ~/.npm"
        );
        assert_eq!(shareable.text("home is /Users/Ana Maria Smith"), "home is ~");
    }

    #[test]
    fn a_home_folder_matches_only_at_a_path_boundary() {
        let shareable = Shareable::new(&[], Some(Path::new("/Users/ana")), Vec::new());
        assert_eq!(shareable.text("/Users/anabel/x and /Users/ana/y"), "/Users/anabel/x and ~/y");
        assert_eq!(shareable.text("home is /Users/ana."), "home is /Users/ana.");
        assert_eq!(shareable.text("home is /Users/ana"), "home is ~");
        assert_eq!(shareable.text("in '/Users/ana'"), "in '~'");
        let windows = Shareable::new(&[PathBuf::from(r"C:\Users\ana\code\app")], Some(Path::new(r"C:\Users\ana")), Vec::new());
        assert_eq!(windows.text(r"at C:\Users\ana\code\app\src\a.ts and C:\Users\ana\.npm"), r"at src\a.ts and ~\.npm");
    }

    /// A temporary repo on macOS is under `/var/…`, which tools print as
    /// `/private/var/…`. A symlinked home works the same way.
    #[cfg(unix)]
    #[test]
    fn the_canonical_spelling_of_the_repo_and_home_is_removed() {
        let real = tempfile::tempdir().unwrap();
        let home_real = real.path().join("home-real");
        let repo = home_real.join("code/app");
        fs::create_dir_all(&repo).unwrap();
        let link = real.path().join("home-link");
        std::os::unix::fs::symlink(&home_real, &link).unwrap();
        let shareable = Shareable::new(&[link.join("code/app")], Some(&link), Vec::new());
        let canonical_repo = repo.canonicalize().unwrap().display().to_string();
        let canonical_home = home_real.canonicalize().unwrap().display().to_string();
        assert_eq!(shareable.text(&format!("{canonical_repo}/src/a.ts")), "src/a.ts");
        assert_eq!(shareable.text(&format!("{canonical_home}/.npm/x")), "~/.npm/x");
        assert_eq!(shareable.text(&format!("{}/src/a.ts", link.join("code/app").display())), "src/a.ts");
    }

    #[test]
    fn a_build_that_succeeds_records_no_failure_for_this_computer() {
        let err = ImportError::plain("`statecraft.yaml` is not valid", "Put the version in quotes.");
        let failed = own_build_record(BuildStatusUpdate::Failed(&err), "build", 10.0, &[]);
        assert_eq!(failed.status, "failed");
        assert_eq!(failed.error.unwrap().detail, "Put the version in quotes.");
        // The no-op path (bundle unchanged after quoting the version) reports
        // `Ok`, which replaces the failure.
        let ok = own_build_record(BuildStatusUpdate::Ok, "build", 20.0, &[]);
        assert_eq!(ok.status, "ok");
        assert!(ok.error.is_none());
        assert_eq!(ok.completed_at_ms, Some(20.0));
        let upload = own_build_record(BuildStatusUpdate::Failed(&err), "publish", 30.0, &[]);
        assert_eq!(upload.phase, "publish");
    }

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
///
/// With no `repo:` block, this machine also records the folder for the
/// design system. A coding-agent component import then reads the folder.
/// The design system's stored repository is not changed, so pull requests
/// still go to it.
async fn save_repo(
    engine: &WorkspaceSyncEngine,
    design_system_id: &str,
    manifest: &crate::live_source::manifest::Manifest,
    repo_root: &Path,
    manifest_path: &str,
) {
    if manifest.repo.is_none() {
        let label = crate::folder_sources::folder_label(repo_root);
        crate::folder_sources::ensure_bound(&engine.workspace_id, design_system_id, repo_root, manifest_path, &label);
    }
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
