//! Registers a `kind: live` design system from a local checkout: validates
//! slug/entry/frame paths, updates `<state-dir>/live-sources.json` without
//! writing to the repo, and creates the Backend `designSystems` row. Auth,
//! workspace selection, and interactive prompts live in `daemon/cli/src/main.rs`.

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

/// Output of [`init_live`].
#[derive(Debug, Clone, Serialize)]
pub struct InitLiveOutcome {
    pub design_system_id: String,
    pub slug: String,
    /// `true` when the slug + repo combination already existed and was re-confirmed.
    pub already_initialised: bool,
    /// Repo-relative path to the `statecraft.yaml` referenced by the sidecar.
    pub manifest_path: String,
    /// `true` when this run generated a new `statecraft.yaml` instead of using `--manifest`.
    pub generated_manifest: bool,
}

/// How `init_live` obtains the design system's `statecraft.yaml`.
pub enum ManifestSource {
    /// Existing committed manifest (`--manifest <path>`), validated by `load_manifest`.
    Existing { manifest_path: PathBuf },
    /// Generate a new `statecraft.yaml` from CLI flags/prompts and write it to the repo.
    Generate(GenerateArgs),
}

/// Inputs for generating a `statecraft.yaml` via [`render_manifest_yaml`].
pub struct GenerateArgs {
    pub entry: PathBuf,
    pub frame_component: Option<PathBuf>,
    /// Optional Vue app-install hook (`--frame-install`), for plugins like Vuetify
    /// or PrimeVue that require `app.use()` instead of a wrapper component.
    pub frame_install: Option<PathBuf>,
    /// Display name; defaults to Title-Case of the slug (e.g. `acme-ui` -> `Acme Ui`).
    pub name: Option<String>,
    /// Authoring framework (`"react"` or `"vue"`).
    pub framework: String,
    /// `build.bundler`: repo's own bundler (e.g. `vite`). `None` uses the built-in bundler.
    pub bundler: Option<String>,
    /// `build.bundlerConfig`: bundler config file inside the repo.
    pub bundler_config: Option<PathBuf>,
    pub install: InstallConfig,
    pub bundle: BundleConfig,
    /// Output path for the generated manifest. Defaults to `<repo_root>/statecraft.yaml`
    /// (paths inside the manifest are emitted repo-relative, so it should sit at the repo root).
    pub manifest_out: Option<PathBuf>,
    /// Overwrite an existing file at the output path when `true`.
    pub force_overwrite: bool,
}

pub struct InitLiveArgs<'a> {
    pub client: &'a BackendHttpClient,
    pub workspace_id: String,
    pub repo_root: PathBuf,
    pub slug: String,
    pub manifest: ManifestSource,
}

/// Install configuration captured at import time and persisted in the sidecar.
/// Mirrors [`crate::live_source::sidecar::SidecarEntry`].
#[derive(Debug, Clone, Default)]
pub struct InstallConfig {
    /// Relative path (may contain `../`) where install runs; validated as an existing dir.
    pub install_cwd: Option<String>,
    /// Verbatim install command; suppresses `package_manager` and `skip_install` when set.
    pub install_command: Option<String>,
    /// `npm` / `pnpm` / `yarn` / `bun`.
    pub package_manager: Option<String>,
    pub skip_install: bool,
    /// Run lifecycle scripts (`postinstall`, etc.) during install. Defaults to `false`.
    pub run_install_scripts: bool,
    /// Optional shell command run in `install_cwd` after install and before `vite build`,
    /// for monorepos that must build workspace siblings first.
    /// See [`crate::live_source::sidecar::SidecarEntry::workspace_build_command`].
    pub workspace_build_command: Option<String>,
}

/// Bundle-build configuration captured at import time and persisted in the sidecar.
/// Maps onto Vite settings instead of reading the repo's `vite.config.ts`.
#[derive(Debug, Clone, Default)]
pub struct BundleConfig {
    /// Optional exact Vue version (`--vue-version`) pinning scratch `@vue/compiler-sfc`
    /// and the iframe runtime together. `None` uses the host default. Vue only.
    pub vue_version: Option<String>,
    /// Repo-relative SCSS files prepended in order to every `<style lang="scss">` block
    /// (`css.preprocessorOptions.scss.additionalData`).
    pub scss_shared: Vec<String>,
    /// Repo-relative directories added to Sass's load path (`css.preprocessorOptions.scss.loadPaths`).
    pub scss_load_paths: Vec<String>,
    /// Vite `resolve.alias` entries mapping bare specifiers to repo-relative paths.
    pub aliases: Vec<AliasEntry>,
    /// Extra Vite `resolve.conditions` merged with Vite's defaults at build time.
    pub resolve_conditions: Vec<String>,
    /// Tailwind mode (`"v3"`, `"v4"`, `"none"`). `None` omits the field (no Tailwind).
    pub tailwind_mode: Option<String>,
    /// Repo-relative globals CSS paths (`--tailwind-css`). Required for `v3`/`v4`.
    pub tailwind_globals_css: Vec<String>,
    /// Optional repo-relative path to `tailwind.config.*` (`v3` only).
    pub tailwind_config: Option<String>,
    /// Build-time CSS-in-JS engine id, validated against [`crate::importer::css_engines`].
    pub css_engine: Option<String>,
    /// Optional repo-relative path to `panda.config.*`. Required when `css_engine == "panda"`.
    pub panda_config: Option<String>,
    /// Extra side-effect imports prepended to the scratch entry alongside engine defaults.
    /// Required when `css_engine == "panda"`.
    pub css_engine_imports: Vec<String>,
    /// When `true`, skip registry-default `entry_imports` and prepend only `css_engine_imports`.
    pub css_engine_imports_replace_defaults: bool,
    /// Optional repo-relative path to `uno.config.{ts,js,mjs,cjs}` (`unocss.build.config`).
    pub unocss_build_config: Option<String>,
    /// Optional CSS files imported alongside `virtual:uno.css` (`unocss.build.globalsCss`).
    pub unocss_build_globals_css: Vec<String>,
    /// Optional UnoCSS preset names (`unocss.build.presets`); each maps to `@unocss/preset-<name>`.
    pub unocss_build_presets: Vec<String>,
    /// Vite `define:` entries embedded verbatim into the scratch `vite.config.mjs`.
    /// See `sidecar::SidecarDefine` for the JSON encoding contract.
    pub defines: Vec<DefineEntry>,
}

/// One Vite `define:` entry; mirrors `sidecar::SidecarDefine`.
#[derive(Debug, Clone)]
pub struct DefineEntry {
    pub key: String,
    pub value: String,
}

/// One Vite alias entry (`name` -> repo-relative `path`).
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

    let Resolved {
        manifest_abs,
        manifest_rel,
        framework,
        name,
        row_yaml,
        generated_manifest,
    } = resolve_manifest(&repo_root, &args.slug, args.manifest)?;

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
        // Idempotent re-init: refresh the local registry and leave the Backend row untouched.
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

    registry::upsert(registry_entry)?;

    let framework_for_backend = if framework == "react" { None } else { Some(framework.as_str()) };
    // Pin the slug so the server does not re-derive one from `name` and desync the build loop.
    let created: DesignSystemCreated = args
        .client
        .create_design_system(
            &args.workspace_id,
            &name,
            &row_yaml,
            framework_for_backend,
            Some(args.slug.as_str()),
            // Folder label (not full path) marks this row as backed by a local repo.
            Some(folder_label(&repo_root).as_str()),
        )
        .await
        .context("creating the design system on the server")?;

    // Best-effort folder binding once both repo_root and server id are known;
    // failure only causes a later "Locate folder..." prompt.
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

    // Bump manifest mtime so the daemon triggers a build even if the watcher
    // reconcile callback doesn't fire or the daemon was offline at registration.
    bump_mtime_best_effort(&manifest_abs);

    Ok(InitLiveOutcome {
        design_system_id: created.id,
        slug: created.slug,
        already_initialised: false,
        manifest_path: manifest_rel,
        generated_manifest,
    })
}

/// Write the `statecraft.yaml` described by `gen` and verify it loads, without registering.
pub fn write_generated_manifest(repo_root: &Path, slug: &str, gen: GenerateArgs) -> Result<PathBuf> {
    validate_slug(slug)?;
    let repo_root = repo_root
        .canonicalize()
        .with_context(|| format!("resolving repo root {}", repo_root.display()))?;
    Ok(resolve_manifest(&repo_root, slug, ManifestSource::Generate(gen))?.manifest_abs)
}

struct Resolved {
    manifest_abs: PathBuf,
    /// `./`-prefixed forward-slash path relative to `repo_root`.
    manifest_rel: String,
    framework: String,
    name: String,
    /// Manifest YAML with CI-only build blocks stripped.
    row_yaml: String,
    generated_manifest: bool,
}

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

            // Default to <repo_root>/statecraft.yaml so repo-relative paths inside it resolve.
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
                    // CLI `--alias name=path` only supports path targets; inline source is manifest-only.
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
                plugins: None,
                plugins_source: None,
                extra_packages: &Default::default(),
                vue_version: bundle.vue_version.as_deref(),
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

            // Re-load the generated manifest to surface path/shape errors before registering.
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

/// Convert an absolute path inside `repo_root` into a `./`-prefixed forward-slash relative path.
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
    // Pre-check before canonicalize so the error names the exact path typed.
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

/// Normalise and validate install configuration before persisting.
/// `install_cwd` may use `../` segments (e.g. monorepo workspace roots); we
/// canonicalise to verify it exists as a directory but store the relative form.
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
        // `installCommand` supersedes `package_manager` and `skip_install`
        // (CLI prints the warning); `workspace_build_command` still runs after it.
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

/// Normalise and validate bundle config. Paths are canonicalised to verify
/// they exist inside `repo_root`, while the original relative strings are kept.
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

    // Deduplicate resolve conditions instead of erroring on repeated CLI flags.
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

    // Collapse `none` to `None` to match the sidecar elision rule.
    let tailwind_mode = match cfg.tailwind_mode {
        Some(raw) => {
            let norm = sidecar::normalise_tailwind_mode(&raw)?;
            if norm == "none" { None } else { Some(norm) }
        }
        None => None,
    };

    // Empty is allowed here; the build loop surfaces a hint and off-TTY CLI checks earlier.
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

    // `None` means no config file; in v3 mode the bundler errors rather than
    // falling back to `<repo>/tailwind.config.js`.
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

    // Build-loop preflight enforces `panda_config` when `css_engine == "panda"`;
    // validate the path here if supplied.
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

    // Not canonicalised because entries may be virtual modules (e.g. `virtual:stylex.css`);
    // Vite resolves literal paths at build time.
    let css_engine_imports: Vec<String> = cfg
        .css_engine_imports
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let css_engine_imports_replace_defaults = cfg.css_engine_imports_replace_defaults;

    if matches!(css_engine.as_deref(), Some("panda")) && css_engine_imports.is_empty() {
        bail!(
            "--css-engine panda requires at least one --css-engine-import pointing at \
             a CSS file with Panda's `@layer` directives (typically `src/styles/index.css` \
             or `src/index.css`). Panda's PostCSS plugin substitutes those layers with \
             generated CSS at build time. Without an import the bundle ships 0 KB CSS."
        );
    }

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

    // Deduplicate `define:` entries by key (later wins); values are opaque JSON embedded verbatim.
    let mut seen_define_keys: std::collections::HashSet<String> = Default::default();
    let mut defines = Vec::with_capacity(cfg.defines.len());
    for DefineEntry { key, value } in cfg.defines.into_iter() {
        let k = key.trim().to_string();
        validate_define_key(&k)?;
        if !seen_define_keys.insert(k.clone()) {
            defines.retain(|d: &DefineEntry| d.key != k);
        }
        defines.push(DefineEntry { key: k, value });
    }

    Ok(BundleConfig {
        // Charset and npm existence are checked on manifest load and preflight.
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

/// Validate a Vite alias key (rejects empty, whitespace, and `=`).
/// Shared by `init.rs` and `sidecar.rs::apply_patch`.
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

/// Validate a `--define KEY=VALUE` key: ASCII JS identifier chars (`a-zA-Z0-9_$`)
/// plus `.` for dotted paths, with no leading digit.
/// Shared by `init.rs` and `sidecar.rs::apply_patch`.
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
    // Reject leading digits on the first segment; leave deeper segment checks to Vite.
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
        assert!(validate_alias_name("@").is_ok());
        assert!(validate_alias_name("~").is_ok());
        assert!(validate_alias_name("@acme").is_ok());
        assert!(validate_alias_name("myalias").is_ok());
        assert!(validate_alias_name("@scope/name").is_ok());
        assert!(validate_alias_name("@excalidraw/excalidraw").is_ok());
        assert!(validate_alias_name("@org/name/sub").is_ok());
        assert!(validate_alias_name("foo\\bar").is_ok());
        assert!(validate_alias_name("").is_err());
        assert!(validate_alias_name("foo bar").is_err());
        assert!(validate_alias_name("foo\tbar").is_err());
        assert!(validate_alias_name("foo=bar").is_err());
    }

    #[test]
    fn define_key_accepts_identifier_and_dotted_forms() {
        assert!(validate_define_key("BUILD_CONFIG").is_ok());
        assert!(validate_define_key("__APP_VERSION__").is_ok());
        assert!(validate_define_key("foo$bar").is_ok());
        assert!(validate_define_key("process.env.NODE_ENV").is_ok());
        assert!(validate_define_key("import.meta.something").is_ok());
        assert!(validate_define_key("_").is_ok());
        assert!(validate_define_key("$").is_ok());
        assert!(validate_define_key("").is_err());
        assert!(validate_define_key("foo bar").is_err());
        assert!(validate_define_key("foo=bar").is_err());
        assert!(validate_define_key("foo-bar").is_err());
        assert!(validate_define_key("foo/bar").is_err());
        assert!(validate_define_key("2foo").is_err());
    }

    #[test]
    fn validate_install_config_collapses_dot_to_none() {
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
        let tmp = tempfile::TempDir::new().unwrap();
        let cfg = InstallConfig {
            workspace_build_command: Some("   ".into()),
            ..Default::default()
        };
        let out = validate_install_config(tmp.path(), cfg).unwrap();
        assert!(out.workspace_build_command.is_none());
    }
}


/// Basename for a repo root (never the full path, since this label is sent to the server).
fn folder_label(root: &std::path::Path) -> String {
    root.file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "local folder".to_string())
}
