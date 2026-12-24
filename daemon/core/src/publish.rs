//! One-shot manifest-driven publish path for CI runners.
//!
//! v2 of the CI flow. Reads `statecraft.yaml` from the repo, builds the
//! bundle declared by its `build:` block, and ships the YAML body + the
//! bundle as a single atomic publish via `publishLiveManifestViaToken`.
//! Mental model: `npm publish` for design systems. The manifest in the
//! repo is the canonical config, the registry (Backend) stores a snapshot
//! of what was pushed, and the web editor flips read-only.
//!
//! Caller is the CLI's `statecraft publish` verb, invoked once per CI run
//! (GitHub Actions, Buildkite, etc.):
//!
//!   1. Parse `<manifest>` via [`crate::live_source::manifest::load_manifest`].
//!      That extracts `build.entry` / `build.framework` / `build.frame`
//!      and the optional `scope:` list while preserving the original YAML
//!      bytes for upload.
//!   2. Resolve `--slug` → `designSystemId` under the token's workspace via
//!      [`BackendHttpClient::resolve_design_system_for_token`]. Returns the
//!      current `publishedJsHash` (for dedup) and the registered framework
//!      (verified against the manifest's `build.framework`).
//!   3. Run [`build_live_bundle`] against a temp scratch dir under
//!      `std::env::temp_dir()`. CI runners are ephemeral; no install cache
//!      to preserve across runs.
//!   4. Extract `bundleExports` from the bundle's named exports. Pure
//!      metadata, surfaced in `_design-systems/<slug>.exports.txt` and
//!      the editor's available-exports hint. Diff against the manifest's
//!      `scope:` to surface a warning (or fail with `--strict-scope`)
//!      when the bundle exports names not in scope.
//!   5. SHA-256 the JS bytes. If it matches the row's `publishedJsHash`,
//!      return [`PublishOutcome::NoChange`] without uploading, so a
//!      rerun with no change uploads nothing.
//!   6. Token-authed upload + manifest publish via
//!      [`BackendHttpClient::generate_bundle_upload_urls_via_token`] +
//!      [`BackendHttpClient::publish_live_manifest_via_token`]. The single
//!      mutation atomically writes `yaml` + `bundleExports` + the bundle
//!      pointer + stamps `manifestSource: 'ci'` so the web editor flips
//!      read-only and rejects writes.
//!
//! Doesn't write to `~`, doesn't touch a sidecar, doesn't read or write
//! the per-machine registry. The manifest path is the only file input.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Instant;

use sha2::{Digest, Sha256};

use crate::backend_client::BackendHttpClient;
use crate::importer::bundler::build_live_bundle;
use crate::bundle_upload::{upload_and_publish, BundleUpload, UploadAuth};
use crate::importer::ImportError;
use crate::live_source::manifest::{load_manifest_with_root, ManifestError};
use crate::live_source::scope_detect;

/// Which slice of the publish pipeline to run. Three modes, three cost
/// tiers: the design-system-import worker (and any human CI user) picks
/// the cheapest one that answers the question being asked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublishMode {
    /// Load + schema-validate the manifest, exit. No install, no build,
    /// no Backend roundtrip. Milliseconds. Used by `statecraft publish
    /// --dry-run` to confirm "is this manifest at all sane" without
    /// burning any compute.
    Validate,
    /// Full install + bundle build, with no upload and no Backend writes.
    /// Minutes per call. Used by `statecraft publish --build-only` (and
    /// the DS-import worker's `try_build` tool) to verify that the
    /// proposed config actually produces a working bundle. Surfaces the
    /// same classified errors a real publish would, stopping short of
    /// touching Backend storage. This is what `--dry-run` did before
    /// 2026-05; the two were split so the agent has a cheap shape check
    /// separate from the expensive build verifier.
    BuildOnly,
    /// Full pipeline: validate, slug-resolve via the bearer token,
    /// install, build, upload bundle to Backend storage, rotate the
    /// `kind: live` pointer. The real publish.
    Real,
}

/// Everything the CI publisher needs to build + publish one bundle. As of
/// issue #49 the manifest at `manifest_path` is the single source of
/// truth for the build: install config, aliases, resolve-conditions,
/// scssShared, defines, cssEngine and pandaConfig all live in it (read
/// identically by the desktop daemon). The only publish-time override left
/// is `--skip-install`, since CI commonly installs in a prior step.
/// The manifest's path as the repo sees it, for the `manifestPath` column
/// (issue #164, decision 8).
///
/// CI runs from the checkout root (every runner does `actions/checkout` and
/// then invokes the CLI from the workspace directory), so "relative to the
/// current directory" is the repo-relative path in practice. When the manifest
/// is somewhere else entirely (an absolute path outside the cwd, a local
/// experiment), we send nothing rather than a path that would be wrong on the
/// clone. The Backend side treats absent as "keep what you have", so a stale
/// value is preferable to a confident but wrong manifest location.
fn manifest_rel_path(manifest_path: &Path) -> Option<String> {
    let cwd = std::env::current_dir().ok()?;
    let abs = if manifest_path.is_absolute() {
        manifest_path.to_path_buf()
    } else {
        cwd.join(manifest_path)
    };
    let rel = abs.strip_prefix(&cwd).ok()?;
    let s = rel.to_string_lossy().replace('\\', "/");
    if s.is_empty() || s.starts_with("..") {
        return None;
    }
    Some(s)
}

pub struct CiPublishSpec {
    pub slug: String,
    pub manifest_path: PathBuf,
    /// Which slice of the pipeline to run. See [`PublishMode`].
    pub mode: PublishMode,
    /// Optional alternative yaml file for the row's `yaml` field. When set,
    /// `run_ci_publish` reads this file and uploads its contents as the
    /// row's authoritative yaml, bypassing `strip_ci_only_blocks(manifest.yaml)`
    /// which would otherwise carry CI-only blocks onto the row's yaml.
    ///
    /// Used by the DS-import worker flow: the worker writes both a
    /// `statecraft.yaml` (CI-format, fed via `--manifest`) and a
    /// `dsyaml.yaml` (editor-format with tokens / components /
    /// fallbackProps) and passes the latter here so the row stays
    /// parseable by the editor's `DesignSystemYamlZ` schema. Human CI
    /// users leave this `None` and stay on the legacy behaviour.
    pub yaml_for_row: Option<PathBuf>,
    /// CI-only install override: when `true`, skip dependency install (the
    /// CI workflow ran `pnpm install` / `npm ci` in a prior step). Layered
    /// on top of the manifest's `install:` block. Everything else install-
    /// related comes from the manifest.
    pub skip_install_override: bool,
    /// When true, fail the publish if the bundle exports any name not
    /// listed in the manifest's `scope:`. Default: warn-only.
    pub strict_scope: bool,
    /// `--emit-bundle <path>` (BuildOnly only): write the built JS bundle to
    /// this path before returning, so the DS-import worker can load it into
    /// a headless render harness and verify components actually mount. The
    /// build pipeline normally discards the bytes after measuring them; this
    /// keeps a copy on disk. Ignored on Validate/Real (Real uploads to
    /// Backend storage instead). `None` for human CI users and old callers.
    pub emit_bundle_js: Option<PathBuf>,
    /// `--emit-css <path>` (BuildOnly only): companion to `emit_bundle_js`
    /// for the bundle's CSS. Only written when the build produced CSS bytes.
    pub emit_bundle_css: Option<PathBuf>,
    /// `--repo-root <dir>`: the repository the manifest describes. Relative
    /// paths in the manifest resolve against it, and it is the build's root.
    /// `None` means the manifest's own directory. Set when the manifest lives
    /// outside the repository, so the build writes nothing into it.
    pub repo_root: Option<PathBuf>,
    /// `--scratch-dir <dir>`: the build scratch directory. It must be inside
    /// the install folder. `None` means `<root>/.statecraft-ci-build/<slug>`.
    pub scratch_dir: Option<PathBuf>,
    /// `--leave-repo-unchanged`: run no install, workspace build or codegen
    /// in the repository. See `InstallOverrides::leave_repo_unchanged`.
    pub leave_repo_unchanged: bool,
    /// `--statecraft-clone`: the repository is a clone or copy Statecraft
    /// made. See `InstallOverrides::statecraft_clone`.
    pub statecraft_clone: bool,
}

/// Non-fatal issue surfaced alongside a successful publish. Bundle is live
/// and the canvas works, but something secondary (a scope/export mismatch,
/// for instance) deserves attention. The CLI emits these in the status
/// JSON's `warnings` array so CI workflows can render them as Step
/// Summary banners instead of painting an otherwise-fine run red.
#[derive(Debug, Clone, serde::Serialize)]
pub struct PublishWarning {
    pub code: String,
    pub message: String,
}

impl From<crate::importer::BuildWarning> for PublishWarning {
    fn from(w: crate::importer::BuildWarning) -> Self {
        Self { code: w.code, message: w.message }
    }
}

#[derive(Debug)]
pub enum PublishOutcome {
    /// Bundle bytes changed (or this is the first publish), so we uploaded
    /// and rotated the bundle pointer + manifest server-side.
    Published {
        design_system_id: String,
        js_hash: String,
        css_hash: Option<String>,
        js_size: usize,
        css_size: Option<usize>,
        duration_ms: u128,
        warnings: Vec<PublishWarning>,
        /// True when this publish also created the `designSystems` row
        /// via `bootstrapDesignSystemForToken` (no row existed at the
        /// slug in the token's workspace before this run). Surfaced to
        /// the CLI so first-publish events get a visible signal, which
        /// surfaces slug typos that would otherwise silently create an
        /// orphan row.
        bootstrapped: bool,
    },
    /// Bundle SHA matched the row's existing `publishedJsHash`, so there was
    /// no upload and no pointer rotation. Manifest YAML is also not re-pushed in the
    /// no-op case (the row's YAML may diverge from the manifest if the
    /// engineer edited the manifest without changing any bundle bytes,
    /// but in practice manifest edits always come with a code change too).
    /// Exit cleanly so CI doesn't treat a no-op as a failure.
    NoChange {
        design_system_id: String,
        js_hash: String,
        duration_ms: u128,
        warnings: Vec<PublishWarning>,
        /// Same semantics as `Published.bootstrapped`. NoChange after a
        /// bootstrap is rare in practice (the bootstrapped row carries no
        /// `publishedJsHash`, so the first build always uploads), but the
        /// flag is plumbed for completeness.
        bootstrapped: bool,
    },
    /// `--dry-run` (PublishMode::Validate): manifest loaded and
    /// schema-validated. No install, no build, no Backend roundtrip. The
    /// cheapest possible "is this manifest valid?" answer.
    Validated {
        duration_ms: u128,
        /// Manifest warnings (issue #256's unknown keys). `--dry-run` is the
        /// cheap authoring check and the first place an author looks, and it
        /// was the one place these never surfaced.
        warnings: Vec<PublishWarning>,
    },
    /// `--build-only` (PublishMode::BuildOnly): manifest parsed and the
    /// full bundle was built, but nothing was uploaded or published.
    /// Carries the build sizes / hashes / detected bundle exports so the
    /// caller (typically the DS-import worker's `try_build` tool) can
    /// verify the config built successfully and surface diagnostics. No
    /// `design_system_id` because we never touched Backend.
    BuildOnly {
        js_hash: String,
        css_hash: Option<String>,
        js_size: usize,
        css_size: Option<usize>,
        duration_ms: u128,
        bundle_exports: Vec<String>,
        warnings: Vec<PublishWarning>,
    },
}

#[derive(Debug, thiserror::Error)]
pub enum CiPublishError {
    #[error(transparent)]
    Manifest(#[from] ManifestError),
    /// Manifest declares one framework but the DS row was registered as
    /// the other. Bundling under the wrong framework would produce an
    /// unusable bundle; refuse up front.
    #[error("Design system `{slug}` was registered as {registered}, but `build.framework: {requested}` is declared in the manifest. Update the manifest or re-register the DS.")]
    FrameworkMismatch {
        slug: String,
        registered: String,
        requested: String,
    },
    /// The manifest does not parse under the schema the canvas enforces
    /// (`src/adapters/yamlSchema.ts`), so publishing it would leave every
    /// frame in the workspace blank. Issue #283: the daemon's own structs are
    /// a partial view of this document and said nothing, while the editor's
    /// Zod schema is what gates rendering.
    #[error("The manifest does not match the design-system schema the canvas enforces, so publishing it would blank every frame in this workspace.\n\n{summary}")]
    RowSchemaInvalid { summary: String },
    /// `--strict-scope` was passed and the bundle exports names not in the
    /// manifest's `scope:` list. Carries the missing names so the CLI can
    /// render an actionable error.
    #[error("Bundle exports {} name(s) not declared in the manifest's `scope:` block: {missing_list}. Add them to `scope:` (or remove `--strict-scope` to publish anyway).", missing.len())]
    ScopeMismatch {
        missing: Vec<String>,
        missing_list: String,
    },
    /// The manifest's `scope:` list contains names that aren't exports of
    /// the built bundle. Always a hard error, with no flag gate: the canvas
    /// resolver throws `Named export not found in bundle: <name>` when it
    /// tries to bind these against the bundle's namespace, so the
    /// published DS would be broken for every state JSX that referenced
    /// them. Common cause: the agent inferred a name from a compound
    /// component access pattern (`CardList.Card` → `CardListCard`) or
    /// from an internal-only export the barrel doesn't re-export.
    /// The bundle built, but loading it threw, so every frame would fail.
    #[error("The bundle built, but loading it failed: {message}\n\n{}", crate::render_check::BUNDLE_LOAD_SUGGESTION)]
    BundleLoadFailed { message: String },
    #[error("Manifest declares {} scope name(s) that aren't exported by the bundle: {missing_list}. Remove them from `scope:` (and from any `components:` entries that reference them) — the canvas can't render JSX that uses these.", missing.len())]
    ScopeMissingFromBundle {
        missing: Vec<String>,
        missing_list: String,
    },
    /// Vite / toolchain failure. Carries the classified `ImportError` so
    /// the CLI's JSON output can populate `error.title` + `error.detail`
    /// + `error.suggestion` from the bundler's existing classifier.
    #[error("build failed: {0}")]
    Build(#[from] Box<ImportError>),
    /// Backend upload or mutation failed. Probably transient, so a CI retry
    /// likely succeeds.
    #[error("publish failed: {0}")]
    Publish(#[source] anyhow::Error),
}

/// Save the manifest's `repo:` block with the design system, after a
/// successful publish.
async fn save_repo(
    client: &BackendHttpClient,
    token: &str,
    design_system_id: &str,
    manifest: &crate::live_source::manifest::Manifest,
) -> Result<(), CiPublishError> {
    let result = client
        .set_repo_from_manifest_via_token(token, design_system_id, manifest.repo.as_ref(), manifest.path_in_repo().as_deref())
        .await;
    match result {
        Ok(()) => Ok(()),
        // Without a `repo:` block this only clears an old one. A server too
        // old to have the mutation has nothing to clear.
        Err(_) if manifest.repo.is_none() => Ok(()),
        Err(e) => Err(CiPublishError::Publish(e.context("setRepoFromManifestViaToken"))),
    }
}

pub async fn run_ci_publish(
    client: &BackendHttpClient,
    token: &str,
    spec: CiPublishSpec,
) -> Result<PublishOutcome, CiPublishError> {
    let start = Instant::now();

    let manifest = load_manifest_with_root(&spec.manifest_path, spec.repo_root.as_deref())?;

    // The yaml that gets uploaded onto the row. `--yaml-for-row` (DS-import
    // worker flow) overrides; otherwise strip every CI-only block from the
    // manifest so the row YAML stays focused on editor-side concerns (no
    // machine-local paths leaking into Backend). Sub-key strip drops
    // `tailwind.build:` but preserves `tailwind.render:`, the editor's
    // runtime Tailwind Play CDN config.
    //
    // Computed here — ahead of the schema check and the `Validate` return —
    // for two reasons. The bootstrap branch below needs to seed the new row
    // with the same body the subsequent publish patches over. And the schema
    // check has to see *these* bytes: `--yaml-for-row` is the DS-import
    // worker's finalize path, i.e. the one path that actually authors
    // `components[].props`, so validating the manifest instead would leave
    // issue #283 open on the only flow that hits it.
    let row_yaml: String = if let Some(path) = spec.yaml_for_row.as_ref() {
        std::fs::read_to_string(path).map_err(|e| {
            CiPublishError::Publish(anyhow::anyhow!(
                "reading --yaml-for-row file at {}: {}",
                path.display(),
                e
            ))
        })?
    } else {
        crate::live_source::manifest::rewrite_import_seed_preamble(
            &crate::live_source::manifest::strip_ci_only_blocks(&manifest.yaml),
        )
    };

    // Issue #283. Ahead of the `Validate` return on purpose: unlike the
    // bundle-load check, this one needs no bundle, so `--dry-run` — the
    // cheapest authoring check there is — can run it. Issue #258 made the same
    // point about warnings, and dry-run was the one place they never surfaced.
    let mut schema_warnings: Vec<crate::importer::BuildWarning> = Vec::new();
    match crate::live_source::row_schema_check::check_row_yaml(&row_yaml).await {
        crate::live_source::row_schema_check::RowSchemaVerdict::Ok { warnings } => {
            schema_warnings.extend(warnings);
        }
        crate::live_source::row_schema_check::RowSchemaVerdict::Invalid(failure) => {
            return Err(CiPublishError::RowSchemaInvalid {
                summary: failure.summary,
            });
        }
        crate::live_source::row_schema_check::RowSchemaVerdict::Unavailable { reason } => {
            schema_warnings
                .push(crate::live_source::row_schema_check::unavailable_warning(&reason));
        }
    }

    // Validate mode asks only "did `load_manifest` succeed?", so it exits
    // before any install / build / Backend roundtrip. The agent's `try_build`
    // does not use this path (it goes through BuildOnly), but human CI users
    // and the DS-import worker's pre-publish checks find it useful as a
    // milliseconds-cheap "is this manifest sane?" probe.
    if matches!(spec.mode, PublishMode::Validate) {
        return Ok(PublishOutcome::Validated {
            duration_ms: start.elapsed().as_millis(),
            warnings: manifest
                .warnings
                .iter()
                .chain(schema_warnings.iter())
                .cloned()
                .map(PublishWarning::from)
                .collect(),
        });
    }

    // Repo root for `build_live_bundle` is the directory containing the
    // manifest. The bundler resolves vite.config + node_modules from here;
    // monorepos can override with `--install-cwd` for the install step
    // separately.
    // `--repo-root` replaces it when the manifest lives outside the repo.
    let repo_root = match spec.repo_root.as_deref() {
        Some(root) => root.canonicalize().unwrap_or_else(|_| root.to_path_buf()),
        None => manifest
            .path
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| PathBuf::from(".")),
    };

    // Scratch dir lives inside the user's repo (mirroring the daemon's
    // `<repo>/.statecraft-live-build/<slug>/` layout) so that
    // `bundle-entry.tsx` sits under the vite `root` we set in the
    // synthesised config (= repo_root). Putting source files under
    // root sidesteps `@vanilla-extract/compiler`'s outside-root
    // `/@fs/<abs>` URL handling, which mishandles the join with
    // viteRoot and produces malformed module IDs (issue #43; pre-2026-05
    // the scratch lived in `/tmp/statecraft-ci-X/`, which is disjoint
    // from `/home/runner/work/<repo>/` on Linux CI runners).
    // No `{pid}` disambiguation needed: each CI workflow run gets its
    // own fresh checkout (one repo, one slug, one job at a time).
    // Repo is ephemeral on CI so writing into it has no lifecycle
    // cost; the daemon path already writes a sibling
    // `.statecraft-live-build/` here.
    // Nested under `install.installCwd` when the app lives in a subdirectory,
    // matching the daemon exactly. See `scratch_dir_for`.
    // `--scratch-dir` replaces all of this. Local mode passes a scratch inside
    // the folder's `.statecraft-live-build/`, because a scratch outside the
    // repo cannot resolve the repo's packages from its generated modules.
    let scratch = match spec.scratch_dir.clone() {
        Some(dir) => dir,
        None => crate::importer::bundler::scratch_dir_for(
            &repo_root,
            manifest.install.install_cwd.as_deref(),
            &spec.slug,
            crate::importer::bundler::CI_SCRATCH_DIR,
        ),
    };

    // A scratch folder outside the install folder cannot work: the generated
    // entry and peer files import the repo's packages, and those are looked
    // up from the folder each file is in. Refuse before any server call.
    if spec.scratch_dir.is_some() {
        let install = crate::importer::bundler::install_folder(
            &repo_root,
            manifest.install.install_cwd.as_deref(),
        );
        if let Some(message) = scratch_dir_problem(&scratch, &install) {
            return Err(CiPublishError::Publish(anyhow::anyhow!(message)));
        }
    }

    // BuildOnly never reaches the upload, so the value is gated on mode.
    let upload_yaml_source: String = if matches!(spec.mode, PublishMode::BuildOnly) {
        String::new()
    } else {
        row_yaml
    };

    // BuildOnly mode skips the slug-resolve roundtrip + framework
    // verification since there's no Backend row to look up. The build
    // still runs, so toolchain failures surface the same way they would
    // for a real publish. `resolved` is left `None` for the BuildOnly
    // path; the upload/publish steps later branch on `spec.mode` to skip
    // the Backend writes that need it.
    let (resolved, bootstrapped) = if matches!(spec.mode, PublishMode::BuildOnly) {
        (None, false)
    } else {
        let requested_fw = manifest.build.framework.as_str();
        let resolved_opt = client
            .resolve_design_system_for_token(token, &spec.slug)
            .await
            .map_err(CiPublishError::Publish)?;
        let bootstrapped = resolved_opt.is_none();
        let resolved = match resolved_opt {
            Some(r) => r,
            None => {
                // First publish into this workspace at this slug. Bootstrap
                // an empty-but-claimed row, then re-resolve. The yaml seeded
                // here is the same body publish_live_manifest_via_token
                // patches over later, which keeps the row coherent if publish
                // fails after bootstrap (failure-as-noop: a retry re-runs
                // publish onto the existing empty row).
                client
                    .bootstrap_design_system_for_token(
                        token,
                        &spec.slug,
                        &upload_yaml_source,
                        Some(&manifest.yaml),
                        requested_fw,
                        manifest.name.as_deref(),
                    )
                    .await
                    .map_err(CiPublishError::Publish)?;
                client
                    .resolve_design_system_for_token(token, &spec.slug)
                    .await
                    .map_err(CiPublishError::Publish)?
                    .ok_or_else(|| {
                        CiPublishError::Publish(anyhow::anyhow!(
                            "design system row disappeared between bootstrap and resolve"
                        ))
                    })?
            }
        };
        if resolved.framework != requested_fw {
            return Err(CiPublishError::FrameworkMismatch {
                slug: spec.slug.clone(),
                registered: resolved.framework.clone(),
                requested: requested_fw.to_string(),
            });
        }
        (Some(resolved), bootstrapped)
    };


    // All build inputs come from the manifest via the shared mapping
    // (`bundle_inputs`), identical to the desktop daemon's `build_loop`
    // (issue #49). The only CI-specific override is `--skip-install`.
    let mut inputs = manifest.bundle_inputs();
    if spec.skip_install_override {
        inputs.install.skip_install = true;
    }
    inputs.install.leave_repo_unchanged = spec.leave_repo_unchanged;
    inputs.install.statecraft_clone = spec.statecraft_clone && !spec.leave_repo_unchanged;
    // Stamped onto the row so row-only consumers (journey import) know the
    // canvas already supplies the library's global theme context — mirrors
    // the desktop daemon's `build_loop`.
    let has_frame = inputs.frame_abs.is_some() || inputs.frame_source.is_some();

    let artifacts = build_live_bundle(
        inputs.live_spec(
            &repo_root,
            scratch.clone(),
            manifest.unocss_extra_safelist.clone(),
            // Source maps only when the caller asked for the bundle on disk,
            // which is the DS-import worker's render-harness path. A real
            // publish must not carry them: `collect_bundle_assets` walks all
            // of `dist/`, so every `.map` would be uploaded as a bundle asset.
            matches!(spec.mode, PublishMode::BuildOnly) && spec.emit_bundle_js.is_some(),
        ),
        inputs.install.run_install_scripts,
        // CI publish is a one-shot CLI flow with no daemon shutdown hook to
        // wire into. Process-group reaping of vite's grandchildren still
        // happens inside `output_grouped` regardless of the registry.
        None,
    )
    .await
    .map_err(|e| CiPublishError::Build(Box::new(e)))?;

    // A bundle can build and still throw when it loads. The DS-import worker
    // (`BuildOnly`) runs its own render harness on the bundle.
    if !matches!(spec.mode, PublishMode::BuildOnly) {
        let bundle_js = scratch.join("dist").join("bundle.js");
        match crate::render_check::bundle_load_error(inputs.framework.as_str(), &bundle_js).await {
            Ok(Some(message)) => return Err(CiPublishError::BundleLoadFailed { message }),
            Ok(None) => {}
            Err(reason) => tracing::warn!("[publish] could not check that the bundle loads: {reason}"),
        }
    }

    let js_hash = format!("{:x}", Sha256::digest(&artifacts.js_bytes));
    let css_hash = artifacts
        .css_bytes
        .as_ref()
        .map(|b| format!("{:x}", Sha256::digest(b)));
    let js_size = artifacts.js_bytes.len();
    let css_size = artifacts.css_bytes.as_ref().map(|b| b.len());

    // Extract named exports before the upload step moves `artifacts.js_bytes`.
    // Empty for non-UTF8 bundles or bundles with no top-level named exports:
    // the publish goes through but the warning may flag every manifest scope
    // entry as missing from the bundle.
    let bundle_exports: Vec<String> = match std::str::from_utf8(&artifacts.js_bytes) {
        Ok(s) => scope_detect::extract_named_exports(s),
        Err(_) => Vec::new(),
    };

    // First diff: scope entries the bundle does not export.
    // Always a hard error, because the canvas resolver throws
    // "Named export not found in bundle: <name>" at bind time, breaking
    // every state JSX that referenced the missing name. Common cause:
    // the agent inferred a name from a compound-component access pattern
    // (`CardList.Card` → `CardListCard`) or from an internal export the
    // barrel doesn't re-export. Skipped when bundle_exports is empty
    // (non-UTF8 bundle) since we can't differentiate "missing" from
    // "couldn't read"; the scope warning below catches that case
    // generously.
    if !bundle_exports.is_empty() {
        let exports_set: HashSet<&str> =
            bundle_exports.iter().map(String::as_str).collect();
        let scope_missing_from_bundle: Vec<String> = manifest
            .scope
            .iter()
            .filter(|n| !exports_set.contains(n.as_str()))
            .cloned()
            .collect();
        if !scope_missing_from_bundle.is_empty() {
            return Err(CiPublishError::ScopeMissingFromBundle {
                missing_list: scope_missing_from_bundle.join(", "),
                missing: scope_missing_from_bundle,
            });
        }
    }

    // Second diff: bundle exports not in scope. Soft (warning by default,
    // error under `--strict-scope`), since these are candidates the engineer
    // might want to expose rather than a correctness issue on their own.
    // Issue #256: two upstream sources of non-fatal findings, both of which
    // reach the user only if this function forwards them. `manifest.warnings`
    // names keys the build did not read, such as a flat `tailwindMode:` where
    // the real spelling is `tailwind: build: mode:`. Five of 22 manifests in
    // one Vue batch had that, every one building green with Tailwind absent.
    // `artifacts.warnings` names what the artifact itself is missing. Both are
    // emitted in this command's status JSON, which is also how the DS-import
    // agent's `try_build` sees them.
    let mut warnings: Vec<PublishWarning> = manifest
        .warnings
        .iter()
        .chain(schema_warnings.iter())
        .cloned()
        .chain(artifacts.warnings.iter().cloned())
        .map(PublishWarning::from)
        .collect();
    // #267. The checks that need the manifest as well as the bytes, so they
    // can't live inside `build_live_bundle` with the rest.
    warnings.extend(
        crate::importer::bundler::scan_manifest_aware_warnings(
            &artifacts.js_bytes,
            artifacts.css_bytes.as_deref(),
            &repo_root,
            &manifest.build.entry_abs,
            manifest.build.entry_source.as_deref(),
            &manifest.scope,
            manifest.scope_namespace.as_deref(),
            &bundle_exports,
            &manifest.font_families,
            manifest.has_stylesheets,
        )
        .into_iter()
        .map(PublishWarning::from),
    );
    // Names that only `providers` uses are exported for the canvas's provider
    // chain, not for state JSX.
    let scope_set: HashSet<&str> = manifest
        .scope
        .iter()
        .chain(manifest.provider_names.iter())
        .map(String::as_str)
        .collect();
    let missing: Vec<String> = bundle_exports
        .iter()
        .filter(|n| !scope_set.contains(n.as_str()))
        .cloned()
        .collect();
    if !missing.is_empty() {
        if spec.strict_scope {
            return Err(CiPublishError::ScopeMismatch {
                missing_list: missing.join(", "),
                missing,
            });
        }
        warnings.push(PublishWarning {
            code: "scope_export_mismatch".to_string(),
            message: format!(
                "Bundle exports {} name(s) not in the manifest's `scope:` block: {}. Add the ones you want to expose in state JSX. Run with `--strict-scope` to fail on mismatch.",
                missing.len(),
                missing.join(", "),
            ),
        });
    }

    // BuildOnly terminates here: the build is verified and no Backend writes
    // happen. The caller (typically the DS-import worker's bundlerRunner)
    // parses the structured stdout to populate the agent's `try_build`
    // outcome.
    if matches!(spec.mode, PublishMode::BuildOnly) {
        // No byte-size check here: the caps belong to the server, and this
        // mode makes no Backend calls. A real publish checks them in
        // `bundle_upload`.
        // Optionally persist the built bytes for the worker's headless
        // render harness. `artifacts.js_bytes` is still owned here; the
        // upload step below (Real mode only) moves it. A write failure is a
        // build failure: the caller asked for the artifact and can't proceed
        // without it.
        if let Some(path) = &spec.emit_bundle_js {
            // Create the parent the caller named. The asset mirror below
            // already does this per chunk, so without it the entry was the one
            // path that required the directory to exist first, discarding a
            // multi-minute build.
            if let Some(dir) = path.parent() {
                if !dir.as_os_str().is_empty() {
                    std::fs::create_dir_all(dir).map_err(|e| {
                        CiPublishError::Publish(anyhow::anyhow!(
                            "failed to create {} for --emit-bundle: {e}",
                            dir.display()
                        ))
                    })?;
                }
            }
            std::fs::write(path, &artifacts.js_bytes).map_err(|e| {
                CiPublishError::Publish(anyhow::anyhow!(
                    "failed to write --emit-bundle to {}: {e}",
                    path.display()
                ))
            })?;
            // A code-split build's entry is a re-export stub whose imports are
            // relative paths to sibling chunks; vue3-element-admin emits 128
            // of them behind a 922-byte entry. Writing the entry alone gives
            // the render harness a file it cannot evaluate: the first relative
            // import fails, and every component in the run reports broken from
            // that one cause. Mirror the whole `dist/` tree beside the entry,
            // preserving relative paths, so the harness resolves chunks the
            // same way `/api/ds-assets/` serves them to the canvas.
            if artifacts.is_multi_asset() {
                let base = path.parent().unwrap_or_else(|| Path::new("."));
                for asset in &artifacts.assets {
                    // The entry is already written above, under the caller's
                    // chosen filename rather than its dist name.
                    if asset.relative_path == artifacts.entry_path {
                        continue;
                    }
                    // Defence in depth: these paths come from our own build
                    // output, but a traversal here would write outside the
                    // directory the caller nominated.
                    if asset.relative_path.contains("..") {
                        continue;
                    }
                    let dest = base.join(&asset.relative_path);
                    if let Some(dir) = dest.parent() {
                        std::fs::create_dir_all(dir).map_err(|e| {
                            CiPublishError::Publish(anyhow::anyhow!(
                                "failed to create {} for --emit-bundle assets: {e}",
                                dir.display()
                            ))
                        })?;
                    }
                    std::fs::write(&dest, &asset.bytes).map_err(|e| {
                        CiPublishError::Publish(anyhow::anyhow!(
                            "failed to write --emit-bundle asset {}: {e}",
                            dest.display()
                        ))
                    })?;
                }
            }
        }
        if let Some(path) = &spec.emit_bundle_css {
            if let Some(css) = &artifacts.css_bytes {
                std::fs::write(path, css).map_err(|e| {
                    CiPublishError::Publish(anyhow::anyhow!(
                        "failed to write --emit-css to {}: {e}",
                        path.display()
                    ))
                })?;
            }
        }
        return Ok(PublishOutcome::BuildOnly {
            js_hash,
            css_hash,
            js_size,
            css_size,
            duration_ms: start.elapsed().as_millis(),
            bundle_exports,
            warnings,
        });
    }

    // Resolved was populated for the Real-publish path. Safe to unwrap
    // here because BuildOnly is the only remaining branch that leaves
    // it `None`, and we already returned above. Validate exited even
    // earlier.
    let resolved = resolved.expect("resolved must be Some for the publish path");

    // Bundle hash unchanged, so skip the storage upload and bundle-pointer
    // rotation. We still need to push the manifest edits (scope, name,
    // components, providers, …) through, otherwise YAML-only edits silently
    // drop whenever the engineer's bytes happen to be stable.
    let package_exports = crate::importer::bundler::read_package_exports(&artifacts.scratch_dir);
    let js_unchanged = resolved.published_js_hash.as_deref() == Some(js_hash.as_str());
    // CSS must match too. A Tailwind/token/postcss change can leave the JS
    // byte-identical while the CSS bundle changes completely (the dub
    // postcss-discovery fix: same 2.6MB JS, CSS 1.3KB → 112KB). Comparing
    // only the JS hash skipped that rotation and shipped stale CSS.
    // `as_deref()` on both sides means "no CSS now and none published" also
    // counts as unchanged.
    let css_unchanged = resolved.published_css_hash.as_deref() == css_hash.as_deref();
    if js_unchanged && css_unchanged {
        let upload_yaml = upload_yaml_source.clone();
        client
            .update_manifest_via_token(
                token,
                &resolved.design_system_id,
                &upload_yaml,
                Some(&manifest.yaml),
                &bundle_exports,
                &package_exports,
                has_frame,
                manifest_rel_path(&spec.manifest_path).as_deref(),
            )
            .await
            .map_err(|e| CiPublishError::Publish(e.context("updateManifestViaToken")))?;
        save_repo(client, token, &resolved.design_system_id, &manifest).await?;
        return Ok(PublishOutcome::NoChange {
            design_system_id: resolved.design_system_id,
            js_hash,
            duration_ms: start.elapsed().as_millis(),
            warnings,
            bootstrapped,
        });
    }

    // Same upload-yaml source as the no-change branch above (precomputed
    // before the if-block). For the DS-import flow this is the dsYaml
    // passed via --yaml-for-row; for human CI it's the manifest stripped
    // of its build block.
    let upload_yaml = upload_yaml_source;

    // Upload + publish (`crate::bundle_upload`). Single-file design systems
    // push one JS blob (+ optional CSS). A design system that code-split,
    // because its components lazy-import or spawn a Web Worker (e.g. a
    // Shiki/Monaco code block), uploads its whole dist/ tree so the
    // `/api/ds-assets/` route can serve it under one base; the entry blob is
    // still recorded as `bundleStorageId` for legacy readers.
    let ds_id = resolved.design_system_id.as_str();
    let (manifest_yaml, exports_ref) = (manifest.yaml.as_str(), bundle_exports.as_slice());
    let package_exports_ref = package_exports.as_slice();
    let (js_hash_ref, css_hash_ref, upload_yaml_ref) =
        (js_hash.as_str(), css_hash.as_deref(), upload_yaml.as_str());
    upload_and_publish(
        client,
        UploadAuth::Token(token),
        BundleUpload::from_artifacts(artifacts),
        None,
        move |uploaded| async move {
            client
                .publish_live_manifest_via_token(
                    token,
                    ds_id,
                    upload_yaml_ref,
                    Some(manifest_yaml),
                    exports_ref,
                    package_exports_ref,
                    &uploaded.js_storage_id,
                    uploaded.css_storage_id.as_deref(),
                    js_hash_ref,
                    css_hash_ref,
                    has_frame,
                    uploaded.assets.as_deref(),
                    uploaded.entry_path(),
                    uploaded.content_hash.as_deref(),
                )
                .await
                .map_err(|e| e.context("publishLiveManifestViaToken"))
        },
    )
    .await
    .map_err(|failure| match failure.source {
        Some(e) => CiPublishError::Publish(e),
        None => CiPublishError::Build(Box::new(failure.error)),
    })?;

    save_repo(client, token, &resolved.design_system_id, &manifest).await?;
    Ok(PublishOutcome::Published {
        design_system_id: resolved.design_system_id,
        js_hash,
        css_hash,
        js_size,
        css_size,
        duration_ms: start.elapsed().as_millis(),
        warnings,
        bootstrapped,
    })
}

// Re-export so the CLI can pattern-match on the manifest-loading half
// of CiPublishError without depending on the manifest module directly.
pub use crate::live_source::manifest::Manifest as PublishManifest;
pub use crate::live_source::manifest::ManifestError as PublishManifestError;

/// Why a `--scratch-dir` cannot work, if it cannot. It must be a folder inside
/// the install folder, so the generated files find the repo's packages.
fn scratch_dir_problem(scratch: &Path, install: &Path) -> Option<String> {
    let scratch = crate::importer::bundler::real_path(scratch);
    let install = crate::importer::bundler::real_path(install);
    if scratch.starts_with(&install) && scratch != install {
        return None;
    }
    Some(format!(
        "--scratch-dir must be a folder inside {}. The build looks up the repository's packages from that folder.",
        install.display()
    ))
}

#[cfg(test)]
mod scratch_dir_tests {
    use super::scratch_dir_problem;

    #[test]
    fn a_scratch_folder_must_be_inside_the_install_folder() {
        let repo = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        assert_eq!(scratch_dir_problem(&repo.path().join("build/acme"), repo.path()), None);
        assert!(scratch_dir_problem(&other.path().join("acme"), repo.path()).is_some());
        assert!(scratch_dir_problem(repo.path(), repo.path()).is_some());
        assert!(scratch_dir_problem(&repo.path().join("../acme"), repo.path()).is_some());
    }
}
