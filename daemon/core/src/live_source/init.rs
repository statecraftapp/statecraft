//! `statecraft live register` action — registers a new `kind: live`
//! design system from the engineer's working tree.
//!
//! Steps:
//!   1. Validate slug shape (lower-case kebab, 3–32 chars).
//!   2. Validate the entry file exists; convert to a repo-relative path.
//!   3. Validate the optional frame-component file exists; convert too.
//!   4. Refuse if the workspace already has a design system with this slug
//!      and it isn't an idempotent re-init of the same `kind: live` row.
//!   5. Upsert the per-machine registry (`<state-dir>/live-sources.json`).
//!      Nothing is written into the repo for the registration.
//!   6. Create the Backend `designSystems` row with starter YAML and no
//!      bundle pointer (the daemon will publish on first build).
//!
//! Caller (`daemon/cli/src/main.rs`) is responsible for auth bootstrap +
//! workspace resolution + interactive prompts (gitignore advisory etc.) so
//! this function stays headless and testable.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use serde::Serialize;

use crate::backend_client::{BackendHttpClient, DesignSystemCreated};

use super::manifest::{
    load_manifest, render_manifest_yaml, strip_ci_only_blocks, ManifestAlias, ManifestDefine,
    ManifestInstall, ManifestRenderArgs,
};
use super::{registry, sidecar};

fn now_epoch_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// Output of [`init_live`] — what the CLI prints to the user. Bundles the
/// new (or pre-existing) design system row id with a flag that signals
/// whether this was an idempotent re-init or a fresh registration.
#[derive(Debug, Clone, Serialize)]
pub struct InitLiveOutcome {
    pub design_system_id: String,
    pub slug: String,
    /// `true` when the slug + repo combination already existed and we just
    /// re-confirmed the registration. Lets the CLI skip the success banner
    /// and print "already initialised" instead.
    pub already_initialised: bool,
    /// Repo-relative path to the `statecraft.yaml` the sidecar points at.
    /// Surfaced so the CLI's success message can echo it and tell the user
    /// where the single source of truth for the build now lives.
    pub manifest_path: String,
    /// `true` when this run generated a new `statecraft.yaml` from
    /// prompts/flags (vs. pointing at one supplied with `--manifest`). The
    /// CLI uses this to tailor its success message.
    pub generated_manifest: bool,
}

/// How `init_live` obtains the DS's `statecraft.yaml`, the single source
/// of truth for the build (issue #49).
pub enum ManifestSource {
    /// Point at an existing committed manifest (`statecraft live register
    /// --manifest <path>`). Validated by `load_manifest`; the sidecar
    /// stores a repo-relative pointer to it.
    Existing { manifest_path: PathBuf },
    /// Generate a `statecraft.yaml` from prompts/flags (`statecraft live register`
    /// with no `--manifest`), write it to the repo, then point at it.
    Generate(GenerateArgs),
}

/// Inputs for the generate path. The build-shape config the CLI / tray
/// wizard collect; rendered into a full `statecraft.yaml` via
/// [`render_manifest_yaml`].
pub struct GenerateArgs {
    pub entry: PathBuf,
    pub frame_component: Option<PathBuf>,
    /// Optional Vue app-install hook (`--frame-install`): a module whose
    /// default export takes the frame's `app`. Carries a library that
    /// installs as a plugin (Vuetify, PrimeVue) rather than as a wrapper
    /// component, which `frame_component` cannot do.
    pub frame_install: Option<PathBuf>,
    /// Display name. Defaults to a Title-Case rendering of the slug when
    /// omitted (e.g. `acme-ui` → `Acme Ui`).
    pub name: Option<String>,
    /// Authoring framework — `"react"` or `"vue"`.
    pub framework: String,
    /// `build.bundler`: the repo's own bundler, such as `vite`. `None` uses
    /// the built-in bundler.
    pub bundler: Option<String>,
    /// `build.bundlerConfig`: the bundler's config file, inside the repo.
    pub bundler_config: Option<PathBuf>,
    pub install: InstallConfig,
    pub bundle: BundleConfig,
    /// Where to write the generated manifest. Defaults to
    /// `<repo_root>/statecraft.yaml` when `None` (paths inside the manifest
    /// are emitted repo-relative, so the manifest's directory must be the
    /// repo root, and custom out-paths belong there too).
    pub manifest_out: Option<PathBuf>,
    /// When `true`, overwrite an existing file at the output path.
    pub force_overwrite: bool,
}

pub struct InitLiveArgs<'a> {
    pub client: &'a BackendHttpClient,
    pub workspace_id: String,
    pub repo_root: PathBuf,
    pub slug: String,
    /// Where the manifest comes from: an existing file or one to generate.
    pub manifest: ManifestSource,
}

/// Five-field install configuration captured at `import` time and
/// persisted in the sidecar. Mirrors [`crate::live_source::sidecar::SidecarEntry`]'s
/// install fields one-for-one. Kept as its own struct so the CLI / tray
/// can build it once and pass it through without inflating
/// [`InitLiveArgs`] further.
#[derive(Debug, Clone, Default)]
pub struct InstallConfig {
    /// Path (string, possibly with `../`) where install runs. Validated
    /// to point at an existing directory at init time.
    pub install_cwd: Option<String>,
    /// Verbatim install command — when set, mutually suppresses the other
    /// three with a CLI-side warning.
    pub install_command: Option<String>,
    /// `npm` / `pnpm` / `yarn` / `bun`.
    pub package_manager: Option<String>,
    /// Skip install entirely.
    pub skip_install: bool,
    /// Run lifecycle scripts (`postinstall` etc.) during install. Defaults
    /// to false. Opting in lets repos with required prepare-steps
    /// (Nuxt's `nuxt prepare`, husky, patch-package) build cleanly.
    pub run_install_scripts: bool,
    /// Optional shell command run after install + before `vite build`,
    /// shelled from `install_cwd`. For monorepos that need to build
    /// workspace siblings before the entry can be bundled (sibling
    /// `dist/` exports, tsconfig `extends` to unbuilt config packages,
    /// etc.). See [`crate::live_source::sidecar::SidecarEntry::workspace_build_command`]
    /// for the full rationale.
    pub workspace_build_command: Option<String>,
}

/// Bundle-build-time configuration captured at `import` time and persisted
/// in the sidecar. Maps onto Vite settings the engineer's `vite.config.ts`
/// would otherwise own (we don't read it; see "ask, don't detect").
/// Mirrors [`crate::live_source::sidecar::SidecarEntry`]'s `scssShared` +
/// `aliases` fields.
#[derive(Debug, Clone, Default)]
pub struct BundleConfig {
    /// Optional exact Vue version (`--vue-version`) pinning the scratch
    /// `@vue/compiler-sfc` and the in-iframe runtime in lockstep. `None`
    /// (the common case) omits `vueVersion:` and lets the host default apply.
    /// Only meaningful for `framework: vue`.
    pub vue_version: Option<String>,
    /// Repo-relative path(s) to SCSS files whose contents are prepended, in
    /// order, to every `<style lang="scss">` block (Vite
    /// `css.preprocessorOptions.scss.additionalData`). Empty when unset.
    pub scss_shared: Vec<String>,
    /// Repo-relative directories added to Sass's load path, so a shared file's
    /// own bare `@use 'abstracts/x'` resolves (Vite
    /// `css.preprocessorOptions.scss.loadPaths`). Empty when unset.
    pub scss_load_paths: Vec<String>,
    /// Vite `resolve.alias` entries, mapping a bare-import name (`@`,
    /// `@acme`) to a repo-relative directory or file.
    pub aliases: Vec<AliasEntry>,
    /// Extra Vite `resolve.conditions` to honor when reading package.json
    /// `exports` maps. Merged with Vite's defaults at build time. See
    /// `sidecar::SidecarEntry::resolve_conditions` for the motivation.
    pub resolve_conditions: Vec<String>,
    /// Tailwind mode the user explicitly chose at `import` time: `"v3"` /
    /// `"v4"` / `"none"` (or `None` to leave the sidecar field absent,
    /// which the build loop treats as "no tailwind"). Replaces the old
    /// `probe_local_tailwind` heuristic which silently mis-classified
    /// monorepo layouts. See
    /// `sidecar::SidecarEntry::tailwind_mode` for the full rationale.
    pub tailwind_mode: Option<String>,
    /// Repo-relative paths to the user's globals CSS file(s). Required
    /// at build time when `tailwind_mode` is `v3`/`v4`; ignored
    /// otherwise. CLI / tray collect these via repeatable
    /// `--tailwind-css` flags (or the wizard's equivalent).
    pub tailwind_globals_css: Vec<String>,
    /// Optional repo-relative path to `tailwind.config.*`. Used only
    /// when `tailwind_mode == "v3"`.
    pub tailwind_config: Option<String>,
    /// Build-time CSS-in-JS engine id (`vanilla-extract`, `linaria`,
    /// `pigment-css`, `stylex`, `compiled`, `macaron`, `panda`). `None`
    /// leaves the sidecar field absent, meaning no engine. Validated against
    /// the [`crate::importer::css_engines`] registry; typos hard-error.
    pub css_engine: Option<String>,
    /// Optional repo-relative path to `panda.config.*`. Required when
    /// `css_engine == "panda"` (the build hard-errors otherwise);
    /// ignored for every other engine.
    pub panda_config: Option<String>,
    /// Extra side-effect imports the bundler prepends to the scratch
    /// entry alongside the engine's registry-default `entry_imports`.
    /// Required when `css_engine == "panda"` (no registry default exists
    /// for Panda, since the layer-directive CSS lives wherever the user
    /// puts it). Optional for every other engine. The CLI's import flow
    /// captures these via prompt.
    pub css_engine_imports: Vec<String>,
    /// When `true`, the engine's registry-default `entry_imports` are
    /// skipped and only `css_engine_imports` is prepended. Defaults to
    /// `false`. Escape hatch for non-standard setups (custom Panda
    /// `outdir`, remapped StyleX virtual module, etc.).
    pub css_engine_imports_replace_defaults: bool,
    /// Optional repo-relative path to `uno.config.{ts,js,mjs,cjs}`, the
    /// UnoCSS build-time config. Sits under `unocss.build.config:`
    /// in the YAML. Only meaningful when this DS uses UnoCSS (selected
    /// via its dedicated block, not the flat `cssEngine:` field).
    pub unocss_build_config: Option<String>,
    /// Optional list of CSS files the bundler also imports into the
    /// scratch entry alongside `virtual:uno.css`. Sits under
    /// `unocss.build.globalsCss:` in the YAML.
    pub unocss_build_globals_css: Vec<String>,
    /// Optional list of UnoCSS preset names (`uno`, `attributify`,
    /// `icons`, `web-fonts`, etc.). Each becomes an `@unocss/preset-
    /// <name>` scratch devDep + a `preset<Pascal>()` entry in the
    /// plugin call. Sits under `unocss.build.presets:` in the YAML.
    pub unocss_build_presets: Vec<String>,
    /// Vite `define:` entries: build-time global replacements. Each
    /// tuple is `(key, json_encoded_value)`; the value is embedded
    /// verbatim into the synthesised scratch `vite.config.mjs`. See
    /// `sidecar::SidecarDefine` for the encoding contract.
    pub defines: Vec<DefineEntry>,
}

/// One Vite `define:` entry. Mirrors `sidecar::SidecarDefine` for the
/// init-side surface.
#[derive(Debug, Clone)]
pub struct DefineEntry {
    pub key: String,
    pub value: String,
}

/// One Vite alias entry. `name` is the bare-import key; `path` is
/// repo-relative and resolved absolutely at build time.
#[derive(Debug, Clone)]
pub struct AliasEntry {
    pub name: String,
    pub path: String,
}

pub async fn init_live(args: InitLiveArgs<'_>) -> Result<InitLiveOutcome> {
    validate_slug(&args.slug)?;

    let repo_root = args
        .repo_root
        .canonicalize()
        .with_context(|| format!("resolving repo root {}", args.repo_root.display()))?;

    // Resolve the manifest: either point at an existing one, or generate a
    // fresh `statecraft.yaml` from the prompts/flags. Both paths end with a
    // committed manifest inside the repo + the YAML to seed the Backend row
    // (the build-config blocks stripped out).
    let Resolved {
        manifest_abs,
        manifest_rel,
        framework,
        name,
        row_yaml,
        generated_manifest,
    } = resolve_manifest(&repo_root, &args.slug, args.manifest)?;

    // Slug-already-exists check. Three outcomes:
    //   - row exists, kind: live, registry says same repo → idempotent
    //   - row exists, kind: live, different repo → hard fail (hand-off)
    //   - row exists, different kind → hard fail (would overwrite data)
    let existing = args
        .client
        .list_design_systems_for_workspace(&args.workspace_id)
        .await
        .context("listing workspace design systems")?
        .into_iter()
        .find(|r| r.slug == args.slug);

    let now = now_epoch_ms();
    let previous = registry::find(&args.workspace_id, &args.slug)?;
    let registry_entry = registry::RegistryEntry {
        workspace_id: args.workspace_id.clone(),
        slug: args.slug.clone(),
        repo_root: repo_root.clone(),
        manifest_path: Some(manifest_rel.clone()),
        created_at: Some(previous.as_ref().and_then(|e| e.created_at).unwrap_or(now)),
        old_file_mentioned: previous.as_ref().is_some_and(|e| e.old_file_mentioned),
    };

    if let Some(row) = existing.as_ref() {
        if !crate::live_source::yaml_is_live_source(&row.yaml) {
            bail!(
                "Slug `{}` already exists in this workspace as a non-local design system. \
                 Either delete it first or choose a different slug.",
                args.slug,
            );
        }
        if let Some(reg) = previous.as_ref() {
            if reg.repo_root != repo_root {
                bail!(
                    "Slug `{}` is already registered to a different repo at {}. \
                     Run `import` from there, or remove that registration first.",
                    args.slug,
                    reg.repo_root.display(),
                );
            }
        }
        // Idempotent re-init: refresh the registry, leave the Backend row
        // untouched. The daemon picks up the manifest on its next build.
        registry::upsert(registry_entry)?;
        bump_mtime_best_effort(&manifest_abs);
        return Ok(InitLiveOutcome {
            design_system_id: row.id.clone(),
            slug: args.slug,
            already_initialised: true,
            manifest_path: manifest_rel,
            generated_manifest,
        });
    }

    // Fresh registration. Registry first (cheap, local). Nothing is written
    // into the repo for the registration.
    registry::upsert(registry_entry)?;

    let framework_for_backend = if framework == "react" { None } else { Some(framework.as_str()) };
    // Pin the row's slug to the one the daemon already honored locally
    // (sidecar + registry + sync-folder filename). Without this the server
    // re-derives the slug from `name`, so `--slug grommet --name "Grommet
    // Storybook"` would mint a `grommet-storybook` row while everything local
    // says `grommet`, a divergence that wedges the build loop (#183 Bug A).
    let created: DesignSystemCreated = args
        .client
        .create_design_system(
            &args.workspace_id,
            &name,
            &row_yaml,
            framework_for_backend,
            Some(args.slug.as_str()),
            // Issue #244: a `kind: live` design system is a local repo, so tell
            // the server that much, sending a label rather than the path.
            // Component editing then accepts it; before, only the agentic
            // brownfield importer ever set `repoSource`, so the primary local
            // workflow was refused with "no repo on record".
            Some(folder_label(&repo_root).as_str()),
        )
        .await
        .context("creating the design system on the server")?;

    // Bind the design system to this checkout, durably, on this machine, in
    // the same registry folder import writes. Recorded at this point because it
    // is the one moment both halves are known: we have the path (we just
    // registered it) and the id (the server just returned it).
    //
    // Best-effort: a failure costs a later "Locate folder…" prompt, not the
    // registration.
    if let Err(err) = crate::folder_sources::upsert(crate::folder_sources::FolderSourceEntry {
        workspace_id: args.workspace_id.clone(),
        design_system_id: created.id.clone(),
        root: repo_root.clone(),
        manifest_path: manifest_rel.clone(),
        label: folder_label(&repo_root),
        recorded_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
    }) {
        tracing::warn!(error = %err, "live init: could not record the folder binding");
    }

    // Belt-and-braces nudge for the daemon's first-build trigger. The
    // primary path is the watcher's reconcile loop noticing the new
    // sidecar and calling `schedule_live_build` directly. This mtime bump
    // on the manifest catches the cases where the reconcile add-callback
    // won't fire (daemon already watching a parent) or the daemon was down
    // at registration (resume-on-startup mtime walk picks it up).
    bump_mtime_best_effort(&manifest_abs);

    Ok(InitLiveOutcome {
        design_system_id: created.id,
        slug: created.slug,
        already_initialised: false,
        manifest_path: manifest_rel,
        generated_manifest,
    })
}

/// Write the `statecraft.yaml` that `gen` describes and check that it loads.
/// Returns its path. Registers nothing, so the caller can register the file
/// afterwards as an existing manifest.
pub fn write_generated_manifest(repo_root: &Path, slug: &str, gen: GenerateArgs) -> Result<PathBuf> {
    validate_slug(slug)?;
    let repo_root = repo_root
        .canonicalize()
        .with_context(|| format!("resolving repo root {}", repo_root.display()))?;
    Ok(resolve_manifest(&repo_root, slug, ManifestSource::Generate(gen))?.manifest_abs)
}

/// Output of [`resolve_manifest`]: a committed manifest + the metadata the
/// caller needs to register it and seed the Backend row.
struct Resolved {
    /// Absolute path to the manifest on disk.
    manifest_abs: PathBuf,
    /// Repo-relative path (forward-slash, `./`-prefixed) for the sidecar.
    manifest_rel: String,
    /// `"react"` / `"vue"` — for the Backend `framework` column.
    framework: String,
    /// Display name for the row's `name` column.
    name: String,
    /// Manifest YAML with CI-only build blocks stripped. This is what lands
    /// on the row (matches the publish-path row YAML).
    row_yaml: String,
    generated_manifest: bool,
}

/// Resolve a [`ManifestSource`] into a committed `statecraft.yaml` plus the
/// row-seed metadata. In Generate mode this writes the file; in Existing
/// mode it validates the file by loading it.
fn resolve_manifest(
    repo_root: &Path,
    slug: &str,
    source: ManifestSource,
) -> Result<Resolved> {
    match source {
        ManifestSource::Existing { manifest_path } => {
            let manifest = load_manifest(&manifest_path)
                .with_context(|| format!("loading manifest {}", manifest_path.display()))?;
            let manifest_abs = manifest.path.clone();
            let manifest_rel = repo_relative_string(repo_root, &manifest_abs, "manifest")?;
            let framework = manifest.build.framework.as_str().to_string();
            let name = manifest
                .name
                .clone()
                .unwrap_or_else(|| slug_to_display_name(slug));
            let row_yaml = strip_ci_only_blocks(&manifest.yaml);
            Ok(Resolved {
                manifest_abs,
                manifest_rel,
                framework,
                name,
                row_yaml,
                generated_manifest: false,
            })
        }
        ManifestSource::Generate(gen) => {
            let entry_rel = resolve_repo_relative(repo_root, &gen.entry, "entry")?;
            let frame_rel = match gen.frame_component.as_ref() {
                Some(p) => Some(resolve_repo_relative(repo_root, p, "frame component")?),
                None => None,
            };
            let frame_install_rel = match gen.frame_install.as_ref() {
                Some(p) => Some(resolve_repo_relative(repo_root, p, "frame install hook")?),
                None => None,
            };
            let bundler_config_rel = match gen.bundler_config.as_ref() {
                Some(p) => Some(resolve_repo_relative(repo_root, p, "bundler-config")?),
                None => None,
            };
            let install = validate_install_config(repo_root, gen.install)?;
            let bundle = validate_bundle_config(repo_root, gen.bundle)?;
            let name = gen
                .name
                .clone()
                .unwrap_or_else(|| slug_to_display_name(slug));

            // Default output: <repo_root>/statecraft.yaml. Paths are
            // emitted repo-relative, so the manifest's directory must be the
            // repo root for them to resolve, and custom out-paths belong there.
            let manifest_abs = gen
                .manifest_out
                .clone()
                .unwrap_or_else(|| repo_root.join("statecraft.yaml"));
            if manifest_abs.exists() && !gen.force_overwrite {
                bail!(
                    "A file already exists at {} — pass --force to overwrite it, or point \
                     `--manifest <path>` at it to register the existing manifest instead.",
                    manifest_abs.display(),
                );
            }

            let m_install = ManifestInstall {
                install_cwd: install.install_cwd.clone(),
                install_command: install.install_command.clone(),
                package_manager: install.package_manager.clone(),
                skip_install: install.skip_install,
                run_install_scripts: install.run_install_scripts,
                workspace_build_command: install.workspace_build_command.clone(),
                registry: Default::default(),
                package_manager_version: None,
                env: Default::default(),
                node: None,
            };
            let m_aliases: Vec<ManifestAlias> = bundle
                .aliases
                .iter()
                .map(|a| ManifestAlias {
                    name: a.name.clone(),
                    // `live register`'s `--alias name=path` has no inline arm;
                    // inline source is manifest-only.
                    target: crate::importer::bundler::AliasTarget::Path(a.path.clone()),
                })
                .collect();
            let m_defines: Vec<ManifestDefine> = bundle
                .defines
                .iter()
                .map(|d| ManifestDefine {
                    key: d.key.clone(),
                    value: d.value.clone(),
                })
                .collect();

            let yaml = render_manifest_yaml(&ManifestRenderArgs {
                name: &name,
                slug: Some(slug),
                framework: &gen.framework,
                entry: &entry_rel,
                bundler: gen.bundler.as_deref(),
                bundler_config: bundler_config_rel.as_deref(),
                frame: frame_rel.as_deref(),
                frame_source: None,
                frame_language: None,
                frame_install: frame_install_rel.as_deref(),
                // `live register` never seeds extra Vite plugins; the engineer adds
                // `plugins:` / `pluginsSource:` by hand when their build needs one.
                plugins: None,
                plugins_source: None,
                extra_packages: &Default::default(),
                vue_version: bundle.vue_version.as_deref(),
                // No CLI flag produces peers; emitted for round-trip fidelity.
                peers: &[],
                install: &m_install,
                aliases: &m_aliases,
                resolve_conditions: &bundle.resolve_conditions,
                scss_shared: &bundle.scss_shared,
                scss_load_paths: &bundle.scss_load_paths,
                defines: &m_defines,
                tailwind_mode: bundle.tailwind_mode.as_deref(),
                tailwind_globals_css: &bundle.tailwind_globals_css,
                tailwind_config: bundle.tailwind_config.as_deref(),
                tailwind_content: &[],
                css_engine: bundle.css_engine.as_deref(),
                panda_config: bundle.panda_config.as_deref(),
                css_engine_imports: &bundle.css_engine_imports,
                css_engine_imports_replace_defaults: bundle.css_engine_imports_replace_defaults,
                unocss_config: bundle.unocss_build_config.as_deref(),
                unocss_globals_css: &bundle.unocss_build_globals_css,
                unocss_presets: &bundle.unocss_build_presets,
            });

            if let Some(parent) = manifest_abs.parent() {
                std::fs::create_dir_all(parent)
                    .with_context(|| format!("creating {}", parent.display()))?;
            }
            std::fs::write(&manifest_abs, &yaml)
                .with_context(|| format!("writing manifest {}", manifest_abs.display()))?;

            // Validate the just-written manifest by loading it, which surfaces
            // any path/shape error before we register or hit Backend.
            load_manifest(&manifest_abs)
                .with_context(|| format!("validating generated manifest {}", manifest_abs.display()))?;

            let manifest_rel = repo_relative_string(repo_root, &manifest_abs, "manifest")?;
            let row_yaml = strip_ci_only_blocks(&yaml);
            Ok(Resolved {
                manifest_abs,
                manifest_rel,
                framework: gen.framework,
                name,
                row_yaml,
                generated_manifest: true,
            })
        }
    }
}

/// Turn an absolute path inside `repo_root` into a `./`-prefixed
/// forward-slash repo-relative string for the sidecar. Errors if the path
/// resolves outside the repo (the manifest must be committed in the repo).
fn repo_relative_string(repo_root: &Path, abs: &Path, label: &str) -> Result<String> {
    let canonical = abs
        .canonicalize()
        .unwrap_or_else(|_| abs.to_path_buf());
    let stripped = canonical.strip_prefix(repo_root).with_context(|| {
        format!(
            "{label} `{}` is outside the repo root `{}` — it must be committed inside the repo",
            canonical.display(),
            repo_root.display(),
        )
    })?;
    let rel: String = stripped
        .components()
        .filter_map(|c| match c {
            std::path::Component::Normal(s) => s.to_str().map(str::to_string),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/");
    if rel.is_empty() {
        bail!("{label} resolves to the repo root itself");
    }
    Ok(format!("./{rel}"))
}

fn bump_mtime_best_effort(path: &Path) {
    let file = match std::fs::OpenOptions::new().append(true).open(path) {
        Ok(f) => f,
        Err(_) => return,
    };
    let _ = file.set_modified(SystemTime::now());
}

pub fn validate_slug(slug: &str) -> Result<()> {
    if slug.len() < 3 || slug.len() > 32 {
        bail!("slug must be 3–32 characters (got {})", slug.len());
    }
    let valid = slug
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !valid {
        bail!("slug must be lower-case kebab — letters, digits, and `-` only (got `{slug}`)");
    }
    if slug.starts_with('-') || slug.ends_with('-') {
        bail!("slug cannot start or end with `-` (got `{slug}`)");
    }
    Ok(())
}

/// Resolve a user-provided path against the repo root, returning a
/// `./`-prefixed forward-slash relative string suitable for the sidecar.
fn resolve_repo_relative(repo_root: &Path, path: &Path, label: &str) -> Result<String> {
    // Cheap pre-check before canonicalize so the error can name the
    // exact path the user typed rather than relying on anyhow's chain
    // (which historically dropped the leading context line: round-2
    // typebot saw `No such file or directory (os error 2)` with no
    // path at all).
    if !path.exists() {
        bail!(
            "{label} not found: `{}` does not exist (resolved against repo root `{}`). \
             Check your --{label} value points at an existing file inside the repo.",
            path.display(),
            repo_root.display(),
        );
    }
    let canonical = path
        .canonicalize()
        .with_context(|| format!("{label} `{}` couldn't be canonicalised", path.display()))?;
    if !canonical.is_file() {
        bail!(
            "{label} `{}` is a directory, not a file. The bundle entry must be a single file (e.g. `packages/ui/src/index.ts`, not `packages/ui/src/`).",
            canonical.display(),
        );
    }
    let stripped = canonical
        .strip_prefix(repo_root)
        .with_context(|| {
            format!(
                "{label} `{}` is outside the repo root `{}`",
                canonical.display(),
                repo_root.display(),
            )
        })?;
    // Normalise to forward slashes so the sidecar travels cleanly across OSes.
    let mut rel: String = stripped
        .components()
        .filter_map(|c| match c {
            std::path::Component::Normal(s) => s.to_str().map(str::to_string),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/");
    if rel.is_empty() {
        bail!("{label} resolves to the repo root itself");
    }
    rel.insert_str(0, "./");
    Ok(rel)
}

/// Normalise + validate the user-supplied install configuration. We trim
/// strings, lowercase the package-manager value, check that `install_cwd`
/// exists and is a directory, and apply the
/// "installCommand suppresses the other three" rule. Any failure here is
/// surfaced to the user before we touch the sidecar so a typo doesn't
/// land on disk.
///
/// The `install_cwd` may contain `../` segments, because monorepo subpackage
/// users routinely point install at a parent directory holding the
/// `pnpm-workspace.yaml`. We canonicalise to verify it resolves to a real
/// directory but store the user's original (relative) form so the sidecar
/// travels cleanly across machines.
fn validate_install_config(
    repo_root: &Path,
    cfg: InstallConfig,
) -> Result<InstallConfig> {
    let install_cwd = match cfg.install_cwd {
        Some(s) => {
            let trimmed = s.trim().to_string();
            if trimmed.is_empty() || trimmed == "." || trimmed == "./" {
                None
            } else {
                let abs = repo_root.join(&trimmed);
                let canonical = abs
                    .canonicalize()
                    .with_context(|| format!("install cwd `{trimmed}` not found"))?;
                if !canonical.is_dir() {
                    bail!("install cwd `{trimmed}` is not a directory");
                }
                Some(trimmed)
            }
        }
        None => None,
    };

    let install_command = cfg.install_command.and_then(|s| {
        let t = s.trim().to_string();
        if t.is_empty() { None } else { Some(t) }
    });

    let package_manager = match cfg.package_manager.map(|s| s.trim().to_lowercase()) {
        Some(ref s) if s.is_empty() => None,
        Some(s) => match s.as_str() {
            "npm" | "pnpm" | "yarn" | "bun" => Some(s),
            other => bail!(
                "package manager `{other}` is not supported — pick one of npm | pnpm | yarn | bun"
            ),
        },
        None => None,
    };

    let workspace_build_command = cfg.workspace_build_command.and_then(|s| {
        let t = s.trim().to_string();
        if t.is_empty() { None } else { Some(t) }
    });

    if install_command.is_some()
        && (package_manager.is_some() || cfg.skip_install)
    {
        // CLI is responsible for printing the "ignored" warning before
        // calling us; we silently honour `installCommand` and drop the
        // others so the on-disk sidecar reflects what'll actually run.
        // `workspace_build_command` survives independently: it runs
        // after whichever install path fired, so it composes cleanly
        // with the verbatim install override.
        return Ok(InstallConfig {
            install_cwd,
            install_command,
            package_manager: None,
            skip_install: false,
            run_install_scripts: cfg.run_install_scripts,
            workspace_build_command,
        });
    }

    Ok(InstallConfig {
        install_cwd,
        install_command,
        package_manager,
        skip_install: cfg.skip_install,
        run_install_scripts: cfg.run_install_scripts,
        workspace_build_command,
    })
}

/// Normalise + validate the bundle-build config: SCSS shared file (must
/// exist + be readable) and Vite aliases (each name well-formed; each path
/// resolves to an existing dir or file inside the repo; no duplicate names).
/// Stored as repo-relative strings for sidecar portability across machines;
/// canonicalised to verify but the original form is what lands on disk.
fn validate_bundle_config(
    repo_root: &Path,
    cfg: BundleConfig,
) -> Result<BundleConfig> {
    let mut scss_shared: Vec<String> = Vec::new();
    for s in cfg.scss_shared {
        let trimmed = s.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        let abs = repo_root.join(&trimmed);
        let canonical = abs
            .canonicalize()
            .with_context(|| format!("--scss-shared file `{trimmed}` not found"))?;
        if !canonical.is_file() {
            bail!("--scss-shared `{trimmed}` is not a file");
        }
        if !canonical.starts_with(repo_root) {
            bail!("--scss-shared `{trimmed}` resolves outside the repo root");
        }
        scss_shared.push(trimmed);
    }

    let mut scss_load_paths: Vec<String> = Vec::new();
    for p in cfg.scss_load_paths {
        let trimmed = p.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        let abs = repo_root.join(&trimmed);
        let canonical = abs
            .canonicalize()
            .with_context(|| format!("--scss-load-path `{trimmed}` not found"))?;
        if !canonical.is_dir() {
            bail!("--scss-load-path `{trimmed}` is not a directory");
        }
        if !canonical.starts_with(repo_root) {
            bail!("--scss-load-path `{trimmed}` resolves outside the repo root");
        }
        scss_load_paths.push(trimmed);
    }

    let mut seen_names: std::collections::HashSet<String> = Default::default();
    let mut aliases = Vec::with_capacity(cfg.aliases.len());
    for AliasEntry { name, path } in cfg.aliases.into_iter() {
        let n = name.trim().to_string();
        validate_alias_name(&n)?;
        if !seen_names.insert(n.clone()) {
            bail!("--alias `{n}` declared more than once");
        }
        let p = path.trim().to_string();
        if p.is_empty() {
            bail!("--alias `{n}=` has an empty path");
        }
        let abs = repo_root.join(&p);
        let canonical = abs
            .canonicalize()
            .with_context(|| format!("--alias `{n}` path `{p}` not found"))?;
        if !canonical.starts_with(repo_root) {
            bail!("--alias `{n}` path `{p}` resolves outside the repo root");
        }
        aliases.push(AliasEntry { name: n, path: p });
    }

    // resolve.conditions — bare identifiers, deduped + trimmed. No
    // filesystem check (these aren't paths). Empty strings rejected;
    // duplicates collapsed silently rather than erroring (the user
    // passing `--resolve-condition code --resolve-condition code` is
    // most likely a script-generated CLI invocation, not a typo).
    let mut seen_conditions: std::collections::HashSet<String> = Default::default();
    let mut resolve_conditions = Vec::with_capacity(cfg.resolve_conditions.len());
    for raw in cfg.resolve_conditions.into_iter() {
        let c = raw.trim().to_string();
        if c.is_empty() {
            bail!("--resolve-condition cannot be empty");
        }
        if c.contains(['/', '\\', ' ', '\t', '\n', '=', ',']) {
            bail!(
                "--resolve-condition `{c}` cannot contain whitespace, `/`, `\\`, `=`, or `,` \
                 — Vite condition names are bare identifiers like `code`, `source`, `development`"
            );
        }
        if seen_conditions.insert(c.clone()) {
            resolve_conditions.push(c);
        }
    }

    // Tailwind mode — normalise + reject anything outside {v3, v4, none}.
    // `none` is stored as absent (matches the sidecar's elision rule), so
    // the on-disk file stays minimal for non-tailwind repos.
    let tailwind_mode = match cfg.tailwind_mode {
        Some(raw) => {
            let norm = sidecar::normalise_tailwind_mode(&raw)?;
            if norm == "none" { None } else { Some(norm) }
        }
        None => None,
    };

    // Globals CSS paths — repo-relative strings, each canonicalised to
    // verify existence + repo-rooting. Empty is fine; the build-loop
    // surfaces a `_status.md` hint when mode != none with no paths set,
    // and the CLI hard-errors off-TTY before we get here.
    let mut tailwind_globals_css = Vec::with_capacity(cfg.tailwind_globals_css.len());
    let mut seen_globals: std::collections::HashSet<String> = Default::default();
    for raw in cfg.tailwind_globals_css.into_iter() {
        let trimmed = raw.trim().to_string();
        if trimmed.is_empty() {
            bail!("--tailwind-css path cannot be empty");
        }
        let abs = repo_root.join(&trimmed);
        let canonical = abs
            .canonicalize()
            .with_context(|| format!("--tailwind-css `{trimmed}` not found"))?;
        if !canonical.is_file() {
            bail!("--tailwind-css `{trimmed}` is not a file");
        }
        if !canonical.starts_with(repo_root) {
            bail!("--tailwind-css `{trimmed}` resolves outside the repo root");
        }
        if seen_globals.insert(trimmed.clone()) {
            tailwind_globals_css.push(trimmed);
        }
    }

    // Tailwind config — same shape as scss_shared. `None` here means
    // "no config file at all"; in v3 mode the bundler hard-errors on
    // it (the silent fallback to `<repo>/tailwind.config.js` was
    // removed because it bound to the wrong file in monorepo
    // subpackages). Typo'd paths still error here.
    let tailwind_config = match cfg.tailwind_config {
        Some(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                let abs = repo_root.join(&trimmed);
                let canonical = abs.canonicalize().with_context(|| {
                    format!("--tailwind-config `{trimmed}` not found")
                })?;
                if !canonical.is_file() {
                    bail!("--tailwind-config `{trimmed}` is not a file");
                }
                if !canonical.starts_with(repo_root) {
                    bail!("--tailwind-config `{trimmed}` resolves outside the repo root");
                }
                Some(trimmed)
            }
        }
        None => None,
    };

    // CSS-in-JS engine — normalise + validate against the registry. `none`
    // and empty collapse to None (matches the sidecar's elision rule).
    // The build loop's preflight enforces panda's config-path requirement
    // at bundle time; here we only canonicalise the panda_config path
    // when supplied so a typo lands before the sidecar gets rewritten.
    let css_engine = match cfg.css_engine {
        Some(raw) => sidecar::normalise_css_engine(&raw)?,
        None => None,
    };

    let panda_config = match cfg.panda_config {
        Some(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                let abs = repo_root.join(&trimmed);
                let canonical = abs.canonicalize().with_context(|| {
                    format!("--panda-config `{trimmed}` not found")
                })?;
                if !canonical.is_file() {
                    bail!("--panda-config `{trimmed}` is not a file");
                }
                if !canonical.starts_with(repo_root) {
                    bail!("--panda-config `{trimmed}` resolves outside the repo root");
                }
                Some(trimmed)
            }
        }
        None => None,
    };

    // Per-engine entry-imports overrides. Trim each entry + drop
    // empties so accidental blank lines in the CLI prompt don't end
    // up in the sidecar. Paths are not canonicalised, because virtual
    // modules (`virtual:stylex.css`, `virtual:uno.css`) don't
    // correspond to a filesystem path. The bundler resolves them
    // through Vite at build time, which will surface a clean error
    // if a literal file path is misspelled.
    let css_engine_imports: Vec<String> = cfg
        .css_engine_imports
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let css_engine_imports_replace_defaults = cfg.css_engine_imports_replace_defaults;

    // Panda gate: per `feedback_avoid_backend_mutation_shortcuts`, fail
    // loudly at init time when Panda is selected without a
    // cssEngineImports entry. Panda's `@layer` directive CSS lives at
    // a user-defined path; without it the published bundle has 0 KB
    // CSS and the canvas renders unstyled. Surfacing the failure here
    // (rather than at publish time) gives the engineer a clear next
    // step before the sidecar gets persisted.
    if matches!(css_engine.as_deref(), Some("panda")) && css_engine_imports.is_empty() {
        bail!(
            "--css-engine panda requires at least one --css-engine-import pointing at \
             a CSS file with Panda's `@layer` directives (typically `src/styles/index.css` \
             or `src/index.css`). Panda's PostCSS plugin substitutes those layers with \
             generated CSS at build time. Without an import the bundle ships 0 KB CSS."
        );
    }

    // UnoCSS dedicated-block fields. UnoCSS rides its own block rather
    // than `cssEngine: unocss`; the validator below enforces that.
    let unocss_build_config = cfg
        .unocss_build_config
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let unocss_build_globals_css: Vec<String> = cfg
        .unocss_build_globals_css
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let unocss_build_presets: Vec<String> = cfg
        .unocss_build_presets
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    // Vite `define:` entries — validate key shape + dedupe by key (later
    // entries win, matching how `--alias` collapses). Value is opaque to
    // us; the engineer is responsible for JSON-encoding scalars (`"\"foo\""`)
    // or object literals (`{"branch":"main"}`) the way they would in
    // their own `vite.config.ts`'s `define:` block. The build-time
    // injector embeds it verbatim.
    let mut seen_define_keys: std::collections::HashSet<String> = Default::default();
    let mut defines = Vec::with_capacity(cfg.defines.len());
    for DefineEntry { key, value } in cfg.defines.into_iter() {
        let k = key.trim().to_string();
        validate_define_key(&k)?;
        if !seen_define_keys.insert(k.clone()) {
            // Later wins: remove the prior entry so the new one slots in
            // at the original position. Keeps CLI ordering stable for
            // the engineer.
            defines.retain(|d: &DefineEntry| d.key != k);
        }
        defines.push(DefineEntry { key: k, value });
    }

    Ok(BundleConfig {
        // Trim + drop-if-empty; charset/existence validation happens on
        // manifest load (`BadVueVersion`) and in the bundler's npm preflight.
        vue_version: cfg
            .vue_version
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        scss_shared,
        scss_load_paths,
        aliases,
        resolve_conditions,
        tailwind_mode,
        tailwind_globals_css,
        tailwind_config,
        css_engine,
        panda_config,
        css_engine_imports,
        css_engine_imports_replace_defaults,
        unocss_build_config,
        unocss_build_globals_css,
        unocss_build_presets,
        defines,
    })
}

/// Vite alias names accept `@`-prefixed and identifier-style keys
/// (`@`, `~`, `@acme`, `myalias`) as well as scoped-package patterns
/// (`@scope/name`) and deeper subpaths (`@scope/name/submodule`). The
/// only characters we reject are whitespace and `=`, both of which
/// would break either the `name=path` CLI flag shape or Vite's
/// bare-import matching. Trust Vite to error at build time if a name
/// is otherwise unworkable.
///
/// Shared by `init.rs` (fresh-init path) and `sidecar.rs::apply_patch`
/// so CLI-side validation and manifest parsing stay in sync.
pub(crate) fn validate_alias_name(name: &str) -> Result<()> {
    if name.is_empty() {
        bail!("--alias name cannot be empty");
    }
    if name.contains([' ', '\t', '\n', '=']) {
        bail!(
            "--alias name `{name}` cannot contain whitespace or `=`"
        );
    }
    Ok(())
}

/// Validate a `--define KEY=VALUE` key. Vite accepts both bare
/// identifiers (`BUILD_CONFIG`, `__APP_VERSION__`) and dotted paths
/// (`process.env.NODE_ENV`, `import.meta.SOMETHING`) as keys: its
/// `define:` handler substitutes wherever the key appears as an
/// expression in source. We accept the same shape: ASCII identifier
/// chars (`a-zA-Z0-9_$`) plus `.` for dotted forms. Whitespace, `=`,
/// and other punctuation are rejected so the CLI flag shape can't
/// produce a malformed sidecar.
///
/// Shared by `init.rs` (fresh-init path) and `sidecar.rs::apply_patch`
/// so CLI-side validation and manifest parsing stay in sync.
pub(crate) fn validate_define_key(key: &str) -> Result<()> {
    if key.is_empty() {
        bail!("--define key cannot be empty");
    }
    let ok = key.chars().all(|c| {
        c.is_ascii_alphanumeric() || c == '_' || c == '$' || c == '.'
    });
    if !ok {
        bail!(
            "--define key `{key}` must be a JS identifier or dotted path \
             (allowed: a-z, A-Z, 0-9, `_`, `$`, `.`)"
        );
    }
    // Leading digit on the first segment isn't a legal JS identifier;
    // reject outright. Dotted-path segments past the first follow the
    // same rule but Vite's substitution wouldn't fire anyway for an
    // invalid expression, so we leave deeper validation to Vite.
    if key.chars().next().map_or(false, |c| c.is_ascii_digit()) {
        bail!(
            "--define key `{key}` must start with a letter, `_`, or `$` \
             (a JS identifier can't start with a digit)"
        );
    }
    Ok(())
}

fn slug_to_display_name(slug: &str) -> String {
    slug.split('-')
        .filter(|s| !s.is_empty())
        .map(|s| {
            let mut chars = s.chars();
            match chars.next() {
                Some(c) => c.to_ascii_uppercase().to_string() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slug_validation() {
        assert!(validate_slug("acme-ui").is_ok());
        assert!(validate_slug("ui").is_err()); // too short
        assert!(validate_slug("Acme-UI").is_err()); // uppercase
        assert!(validate_slug("acme_ui").is_err()); // underscore
        assert!(validate_slug("-acme").is_err()); // leading dash
        assert!(validate_slug("acme-").is_err()); // trailing dash
        assert!(validate_slug("a".repeat(33).as_str()).is_err()); // too long
    }

    #[test]
    fn slug_to_display_handles_multi_word() {
        assert_eq!(slug_to_display_name("acme-ui"), "Acme Ui");
        assert_eq!(slug_to_display_name("design-system-2"), "Design System 2");
        assert_eq!(slug_to_display_name("ui"), "Ui");
    }

    #[test]
    fn alias_name_accepts_identifier_and_scoped_forms() {
        // Identifier-style + tilde + at-prefix all OK.
        assert!(validate_alias_name("@").is_ok());
        assert!(validate_alias_name("~").is_ok());
        assert!(validate_alias_name("@acme").is_ok());
        assert!(validate_alias_name("myalias").is_ok());
        // Scoped packages — the case we explicitly want to support.
        assert!(validate_alias_name("@scope/name").is_ok());
        assert!(validate_alias_name("@excalidraw/excalidraw").is_ok());
        // Subpaths and even backslashes — trust Vite to handle.
        assert!(validate_alias_name("@org/name/sub").is_ok());
        assert!(validate_alias_name("foo\\bar").is_ok());
        // Still rejected: empty, whitespace, and `=`.
        assert!(validate_alias_name("").is_err());
        assert!(validate_alias_name("foo bar").is_err());
        assert!(validate_alias_name("foo\tbar").is_err());
        assert!(validate_alias_name("foo=bar").is_err());
    }

    #[test]
    fn define_key_accepts_identifier_and_dotted_forms() {
        // Plain identifiers — the common case (Affine's BUILD_CONFIG).
        assert!(validate_define_key("BUILD_CONFIG").is_ok());
        assert!(validate_define_key("__APP_VERSION__").is_ok());
        assert!(validate_define_key("foo$bar").is_ok());
        // Dotted paths — Vite accepts them as substitution targets.
        assert!(validate_define_key("process.env.NODE_ENV").is_ok());
        assert!(validate_define_key("import.meta.something").is_ok());
        // Single character is fine.
        assert!(validate_define_key("_").is_ok());
        assert!(validate_define_key("$").is_ok());
        // Empty → reject.
        assert!(validate_define_key("").is_err());
        // Bad chars → reject (whitespace, `=`, `-`, etc.).
        assert!(validate_define_key("foo bar").is_err());
        assert!(validate_define_key("foo=bar").is_err());
        assert!(validate_define_key("foo-bar").is_err());
        assert!(validate_define_key("foo/bar").is_err());
        // Leading digit on first segment isn't a legal JS identifier.
        assert!(validate_define_key("2foo").is_err());
    }

    #[test]
    fn validate_install_config_collapses_dot_to_none() {
        // `.` and `./` resolve to repo_root and so don't need persisting:
        // absent in the sidecar means "use repo_root", the same thing.
        let tmp = tempfile::TempDir::new().unwrap();
        for input in ["", ".", "./", "  "] {
            let cfg = InstallConfig {
                install_cwd: Some(input.to_string()),
                ..Default::default()
            };
            let out = validate_install_config(tmp.path(), cfg).unwrap();
            assert!(out.install_cwd.is_none(), "input {input:?}");
        }
    }

    #[test]
    fn validate_install_config_keeps_relative_path() {
        let tmp = tempfile::TempDir::new().unwrap();
        let sub = tmp.path().join("app");
        std::fs::create_dir(&sub).unwrap();
        let cfg = InstallConfig {
            install_cwd: Some("./app".into()),
            ..Default::default()
        };
        let out = validate_install_config(tmp.path(), cfg).unwrap();
        assert_eq!(out.install_cwd.as_deref(), Some("./app"));
    }

    #[test]
    fn validate_install_config_rejects_missing_dir() {
        let tmp = tempfile::TempDir::new().unwrap();
        let cfg = InstallConfig {
            install_cwd: Some("./does-not-exist".into()),
            ..Default::default()
        };
        validate_install_config(tmp.path(), cfg).unwrap_err();
    }

    #[test]
    fn validate_install_config_rejects_unknown_pm() {
        let tmp = tempfile::TempDir::new().unwrap();
        let cfg = InstallConfig {
            package_manager: Some("rush".into()),
            ..Default::default()
        };
        validate_install_config(tmp.path(), cfg).unwrap_err();
    }

    #[test]
    fn validate_install_config_install_command_suppresses_others() {
        let tmp = tempfile::TempDir::new().unwrap();
        let cfg = InstallConfig {
            install_command: Some("pnpm install --filter foo".into()),
            package_manager: Some("pnpm".into()),
            skip_install: true, run_install_scripts: false,
            ..Default::default()
        };
        let out = validate_install_config(tmp.path(), cfg).unwrap();
        assert!(out.install_command.is_some());
        assert!(out.package_manager.is_none());
        assert!(!out.skip_install);
    }

    #[test]
    fn validate_install_config_preserves_workspace_build_command() {
        // Plain case: workspace_build_command flows through unchanged.
        let tmp = tempfile::TempDir::new().unwrap();
        let cfg = InstallConfig {
            workspace_build_command: Some("pnpm -r build".into()),
            ..Default::default()
        };
        let out = validate_install_config(tmp.path(), cfg).unwrap();
        assert_eq!(out.workspace_build_command.as_deref(), Some("pnpm -r build"));
    }

    #[test]
    fn validate_install_config_workspace_build_command_survives_install_command_suppression() {
        // The "installCommand suppresses package_manager/skip_install"
        // rule must not touch workspace_build_command: the post-install
        // build step composes cleanly with the verbatim install override.
        let tmp = tempfile::TempDir::new().unwrap();
        let cfg = InstallConfig {
            install_command: Some("pnpm install --filter foo".into()),
            package_manager: Some("pnpm".into()),
            skip_install: true,
            workspace_build_command: Some("pnpm -r build".into()),
            ..Default::default()
        };
        let out = validate_install_config(tmp.path(), cfg).unwrap();
        assert!(out.install_command.is_some());
        assert!(out.package_manager.is_none());
        assert!(!out.skip_install);
        assert_eq!(out.workspace_build_command.as_deref(), Some("pnpm -r build"));
    }

    #[test]
    fn validate_install_config_trims_empty_workspace_build_command() {
        // Whitespace-only / empty values normalise to None so an
        // accidentally-empty `--workspace-build-cmd ""` doesn't write
        // a no-op string into the sidecar.
        let tmp = tempfile::TempDir::new().unwrap();
        let cfg = InstallConfig {
            workspace_build_command: Some("   ".into()),
            ..Default::default()
        };
        let out = validate_install_config(tmp.path(), cfg).unwrap();
        assert!(out.workspace_build_command.is_none());
    }
}


/// Display name for a repo root: its basename, or a safe fallback. Never a
/// path, because the label crosses to the server and the path does not.
fn folder_label(root: &std::path::Path) -> String {
    root.file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "local folder".to_string())
}
