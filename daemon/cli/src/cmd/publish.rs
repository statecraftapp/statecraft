use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use clap::Args;

use super::*;
use crate::cli::*;
use crate::ENV_TOKEN;

/// Resolve symlinks on `--repo-root` and `--scratch-dir` so derived build paths match.
pub(crate) fn resolve_publish_paths(args: &mut PublishCliArgs) {
    use statecraft_sync_core::importer::bundler::real_path;
    args.repo_root = args.repo_root.as_deref().map(real_path);
    args.scratch_dir = args.scratch_dir.as_deref().map(real_path);
}

/// Resolve `--repo-root`. Prompts with `cwd` as default on a TTY; errors off-TTY.
pub(crate) fn resolve_repo_root(flag: Option<PathBuf>, cwd: &Path) -> Result<PathBuf> {
    let path = match flag {
        Some(p) => p,
        None => {
            if !can_prompt() {
                bail!(
                    "--repo-root is required (off-TTY or --non-interactive). \
                     Pass `--repo-root <path>` — for the current directory use `--repo-root .`."
                );
            }
            use dialoguer::{theme::ColorfulTheme, Input};
            let s: String = Input::with_theme(&ColorfulTheme::default())
                .with_prompt("Repo root")
                .default(cwd.display().to_string())
                .interact_text()
                .context("reading repo root")?;
            PathBuf::from(s.trim().to_string())
        }
    };
    let canonical = path
        .canonicalize()
        .with_context(|| format!("resolving --repo-root `{}`", path.display()))?;
    if !canonical.is_dir() {
        bail!("--repo-root `{}` is not a directory", canonical.display());
    }
    if !looks_like_repo(&canonical) {
        eprintln!(
            "⚠  {} doesn't look like a repo root (no .git or package.json). Continuing anyway.",
            canonical.display()
        );
    }
    Ok(canonical)
}

/// Heuristic check for `--repo-root`; callers warn rather than fail because
/// valid repos can lack these markers.
pub(crate) fn looks_like_repo(p: &Path) -> bool {
    p.join(".git").exists()
        || p.join("package.json").is_file()
        || p.join("Cargo.toml").is_file()
        || p.join("pnpm-workspace.yaml").is_file()
}

/// Join relative paths against `repo_root`; leave absolute paths unchanged.
pub(crate) fn absolutise_against_root(repo_root: &Path, p: &Path) -> PathBuf {
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        repo_root.join(p)
    }
}

/// Resolve `--framework` (`react` or `vue`). Prompts on a TTY; errors off-TTY.
pub(crate) fn resolve_framework(flag: Option<String>) -> Result<String> {
    if let Some(f) = flag {
        validate_framework(&f)?;
        return Ok(f);
    }
    if !can_prompt() {
        bail!(
            "--framework is required (off-TTY or --non-interactive). \
             Pass `--framework react` or `--framework vue`."
        );
    }
    use dialoguer::{theme::ColorfulTheme, Select};
    let opts = ["react", "vue"];
    let i = Select::with_theme(&ColorfulTheme::default())
        .with_prompt("Authoring framework")
        .items(&opts)
        .default(0)
        .interact()
        .context("reading framework")?;
    Ok(opts[i].to_string())
}

pub(crate) fn validate_framework(s: &str) -> Result<()> {
    match s {
        "react" | "vue" => Ok(()),
        other => bail!("--framework must be `react` or `vue` (got `{other}`)"),
    }
}

/// Tailwind settings captured at `import` time and written to the sidecar via `BundleConfig`.
pub(crate) struct ResolvedTailwind {
    pub(crate) mode: Option<String>,
    pub(crate) globals_css: Vec<String>,
    pub(crate) config: Option<String>,
}

/// Resolve Tailwind mode, globals CSS paths, and (for v3) config path.
/// Off-TTY defaults to `none` when `--tailwind` is omitted, and errors if
/// v3/v4 is requested without required paths.
pub(crate) fn resolve_tailwind(
    repo_root: &Path,
    mode_flag: Option<String>,
    css_flag: Vec<PathBuf>,
    config_flag: Option<PathBuf>,
    non_interactive: bool,
) -> Result<ResolvedTailwind> {
    use dialoguer::{theme::ColorfulTheme, Input, Select};
    use statecraft_sync_core::importer::bundler::{
        existing_tailwind_config, existing_tailwind_globals, TAILWIND_CONFIG_CONVENTIONS,
        TAILWIND_GLOBALS_CSS_CONVENTIONS,
    };
    use statecraft_sync_core::live_source::sidecar::normalise_tailwind_mode;

    let interactive = !non_interactive && can_prompt();

    let mode_raw: Option<String> = match mode_flag {
        Some(m) => Some(normalise_tailwind_mode(&m)?),
        None => {
            if interactive {
                let opts = ["none", "v3", "v4"];
                let i = Select::with_theme(&ColorfulTheme::default())
                    .with_prompt("Tailwind setup")
                    .items(&opts)
                    .default(0)
                    .interact()
                    .context("reading tailwind mode")?;
                Some(opts[i].to_string())
            } else {
                None
            }
        }
    };

    let mode = match mode_raw.as_deref() {
        Some("v3") => Some("v3".to_string()),
        Some("v4") => Some("v4".to_string()),
        _ => None,
    };

    if mode.is_none() {
        // Ignore stray CSS/config flags when Tailwind is disabled.
        return Ok(ResolvedTailwind {
            mode: None,
            globals_css: Vec::new(),
            config: None,
        });
    }

    // The interactive prompt has no pre-filled default so monorepo users do
    // not accidentally accept a conventional match from another package.
    let mode_label = mode.as_deref().unwrap();
    let globals_css: Vec<String> = if !css_flag.is_empty() {
        css_flag
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect()
    } else if interactive {
        print_tailwind_path_hint(
            "Globals CSS",
            &existing_tailwind_globals(repo_root),
            TAILWIND_GLOBALS_CSS_CONVENTIONS,
        );
        let raw: String = Input::with_theme(&ColorfulTheme::default())
            .with_prompt("Globals CSS path (repo-relative)")
            .allow_empty(true)
            .interact_text()
            .context("reading globals CSS path")?;
        let trimmed = raw.trim().to_string();
        if trimmed.is_empty() {
            Vec::new()
        } else {
            vec![trimmed]
        }
    } else {
        Vec::new()
    };

    if globals_css.is_empty() {
        bail!(
            "--tailwind {mode} requires at least one --tailwind-css <path>. \
             Point at your Tailwind globals (e.g. `src/index.css`, `app/globals.css`, or a monorepo \
             subpath like `packages/ui/styles/globals.css`); without it the build would produce a \
             silently-broken bundle with theme tokens but no utility classes.",
            mode = mode_label,
        );
    }

    // tailwind.config.* path (required for v3; v4 has no config file).
    let config: Option<String> = if matches!(mode.as_deref(), Some("v3")) {
        if let Some(p) = config_flag {
            Some(p.to_string_lossy().into_owned())
        } else if interactive {
            print_tailwind_path_hint(
                "tailwind.config.*",
                &existing_tailwind_config(repo_root),
                TAILWIND_CONFIG_CONVENTIONS,
            );
            let raw: String = Input::with_theme(&ColorfulTheme::default())
                .with_prompt("tailwind.config.* path (repo-relative)")
                .allow_empty(true)
                .interact_text()
                .context("reading tailwind.config.* path")?;
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                bail!(
                    "--tailwind v3 requires a tailwind.config.* path. Re-run with \
                     `--tailwind-config <path>` or enter the path at the prompt — the \
                     previous silent fallback to `<repo>/tailwind.config.js` was removed \
                     because it masked the real config location in monorepo subpackages."
                );
            }
            Some(trimmed)
        } else {
            bail!(
                "--tailwind v3 requires --tailwind-config <path>. Pass it explicitly, \
                 or switch to `--tailwind v4` (no config file) or `--tailwind none`. \
                 The previous off-TTY behaviour silently bound to \
                 `<repo>/tailwind.config.js`, which produced working builds in \
                 conventional layouts but masked the real path in monorepo subpackages."
            );
        }
    } else {
        // v4 ignores --tailwind-config.
        None
    };

    Ok(ResolvedTailwind {
        mode,
        globals_css,
        config,
    })
}

/// CSS-in-JS engine settings captured at `import` time and written to the sidecar.
pub(crate) struct ResolvedCssEngine {
    pub(crate) id: Option<String>,
    pub(crate) panda_config: Option<String>,
    pub(crate) imports: Vec<String>,
    pub(crate) imports_replace_defaults: bool,
}

/// Resolve CSS-in-JS engine, Panda config path, and entry CSS imports.
///
/// Off-TTY defaults to `none` when `--css-engine` is omitted and errors if
/// Panda is selected without `--panda-config` or `--css-engine-import`.
/// Engines incompatible with `framework` are filtered out of the TTY prompt
/// and rejected off-TTY.
pub(crate) fn resolve_css_engine(
    repo_root: &Path,
    engine_flag: Option<String>,
    panda_config_flag: Option<PathBuf>,
    css_engine_imports_flag: Vec<String>,
    css_engine_imports_replace_defaults_flag: bool,
    framework: &str,
    non_interactive: bool,
) -> Result<ResolvedCssEngine> {
    use dialoguer::{theme::ColorfulTheme, Confirm, Input, Select};
    use statecraft_sync_core::importer::bundler::Framework;
    use statecraft_sync_core::importer::css_engines::{
        existing_panda_config, lookup, ALL, PANDA_CONFIG_CONVENTIONS,
    };
    use statecraft_sync_core::live_source::sidecar::normalise_css_engine;

    let interactive = !non_interactive && can_prompt();
    let project_framework = Framework::from_str_or_default(Some(framework));

    let id: Option<String> = match engine_flag {
        Some(raw) => normalise_css_engine(&raw)?,
        None => {
            if interactive {
                let mut labels: Vec<String> = vec!["none".to_string()];
                let mut ids: Vec<Option<&'static str>> = vec![None];
                let mut compile_section_added = false;
                let mut runtime_section_added = false;
                for spec in ALL {
                    if !spec.framework.permits(project_framework) {
                        continue;
                    }
                    // Section header entries map to None if selected.
                    if spec.runtime && !runtime_section_added {
                        labels.push("──── Runtime CSS-in-JS (no extraction) ────".to_string());
                        ids.push(None);
                        runtime_section_added = true;
                    } else if !spec.runtime && !compile_section_added {
                        labels.push("──── Compile-time / plugin-wired ────".to_string());
                        ids.push(None);
                        compile_section_added = true;
                    }
                    labels.push(spec.display.to_string());
                    ids.push(Some(spec.id));
                }
                let i = Select::with_theme(&ColorfulTheme::default())
                    .with_prompt("CSS-in-JS engine")
                    .items(&labels)
                    .default(0)
                    .interact()
                    .context("reading css engine")?;
                ids[i].map(|s| s.to_string())
            } else {
                None
            }
        }
    };

    let Some(engine_id) = id else {
        // Ignore stray engine flags when no engine is selected.
        return Ok(ResolvedCssEngine {
            id: None,
            panda_config: None,
            imports: Vec::new(),
            imports_replace_defaults: false,
        });
    };

    let engine_spec = lookup(&engine_id);
    if let Some(spec) = engine_spec {
        if !spec.framework.permits(project_framework) {
            bail!(
                "--css-engine {engine} doesn't support {fw} projects — it only supports {scope}. \
                 Pick a framework-compatible engine (vanilla-extract / linaria / macaron / panda \
                 work for both React and Vue) or run with `--css-engine none`.",
                engine = engine_id,
                fw = framework,
                scope = spec.framework.as_label(),
            );
        }
    }

    let panda_config: Option<String> = if engine_id == "panda" {
        if let Some(p) = panda_config_flag {
            Some(p.to_string_lossy().into_owned())
        } else if interactive {
            print_tailwind_path_hint(
                "panda.config.*",
                &existing_panda_config(repo_root),
                PANDA_CONFIG_CONVENTIONS,
            );
            let raw: String = Input::with_theme(&ColorfulTheme::default())
                .with_prompt("panda.config.* path (repo-relative)")
                .allow_empty(true)
                .interact_text()
                .context("reading panda.config.* path")?;
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                bail!(
                    "--css-engine panda requires a panda.config.* path. Re-run with \
                     `--panda-config <path>` or enter the path at the prompt."
                );
            }
            Some(trimmed)
        } else {
            bail!(
                "--css-engine panda requires --panda-config <path> (off-TTY). \
                 Pass it explicitly, or switch to `--css-engine none` (or a different engine)."
            );
        }
    } else {
        None
    };

    // Entry CSS imports prepended alongside the engine's default `entry_imports`.
    let mut imports: Vec<String> = css_engine_imports_flag
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if interactive && imports.is_empty() {
        if let Some(spec) = engine_spec {
            if !spec.entry_imports.is_empty() {
                eprintln!(
                    "  Auto-imported by `--css-engine {}`: {} (registered as the engine's CSS glue).",
                    engine_id,
                    spec.entry_imports.join(", "),
                );
            } else if !spec.runtime {
                eprintln!(
                    "  `--css-engine {}` self-discovers styles across the bundled tree (no virtual module). \
                     Add extra CSS files here only if you need resets / globals reachable from the bundle.",
                    engine_id,
                );
            }
        }
        // Panda has no default entry import; it requires a CSS file with `@layer` directives.
        let panda = engine_id == "panda";
        let prompt_label = if panda {
            "CSS file path with Panda `@layer` directives (e.g. src/styles/index.css)"
        } else {
            "Extra CSS imports for the bundle entry (comma-separated, blank to skip)"
        };
        let raw: String = Input::with_theme(&ColorfulTheme::default())
            .with_prompt(prompt_label)
            .allow_empty(!panda)
            .interact_text()
            .context("reading css engine imports")?;
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            imports.extend(
                trimmed
                    .split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
            );
        }
    }
    // Panda requires at least one entry CSS import off-TTY.
    if !interactive && engine_id == "panda" && imports.is_empty() {
        bail!(
            "--css-engine panda requires at least one --css-engine-import pointing at \
             a CSS file with Panda's `@layer` directives (off-TTY). Pass e.g. \
             `--css-engine-import ./src/styles/index.css`."
        );
    }

    // Only prompt for replaceDefaults when the engine has defaults to replace.
    let imports_replace_defaults: bool = if css_engine_imports_replace_defaults_flag {
        true
    } else if interactive
        && !imports.is_empty()
        && engine_spec
            .map(|spec| !spec.entry_imports.is_empty())
            .unwrap_or(false)
    {
        Confirm::with_theme(&ColorfulTheme::default())
            .with_prompt(
                "Replace the engine's default imports instead of adding to them? \
                 (Only check if your setup remaps the engine's standard CSS module.)",
            )
            .default(false)
            .interact()
            .context("reading replaceDefaults flag")?
    } else {
        false
    };

    Ok(ResolvedCssEngine {
        id: Some(engine_id),
        panda_config,
        imports,
        imports_replace_defaults,
    })
}

/// Print existing conventional path candidates above a path prompt, or the
/// checked paths if none exist.
pub(crate) fn print_tailwind_path_hint(label: &str, found: &[&'static str], conventions: &[&str]) {
    if !found.is_empty() {
        eprintln!(
            "  {label}: found candidates: {}",
            found.join(", "),
        );
    } else {
        eprintln!(
            "  {label}: no conventional path on disk (checked: {}).",
            conventions.join(", "),
        );
    }
}

/// Flags for `design-system publish` and its hidden older name, top-level
/// `publish`.
#[derive(Args)]
pub(crate) struct PublishArgs {
    /// Name of the design system in the token's workspace. If there is
    /// none with this name yet, the publish creates one, with the
    /// framework and display name from statecraft.yaml. Not needed with
    /// `--dry-run`.
    #[arg(long)]
    pub(crate) slug: Option<String>,
    /// Path to statecraft.yaml. It holds the design system's settings
    /// and its `build:` block (entry, framework, frame). Commit it to the
    /// repo.
    #[arg(long)]
    pub(crate) manifest: PathBuf,
    /// Workspace token, from `statecraft tokens create`. Or set
    /// `STATECRAFT_TOKEN`. Not needed with `--dry-run` or `--build-only`.
    /// Your sign-in is not used. To publish from your own computer without
    /// a token, run `statecraft design-system add`.
    #[arg(long)]
    pub(crate) token: Option<String>,
    /// Check that statecraft.yaml is valid, then stop. Does not build or
    /// upload.
    #[arg(long = "dry-run", conflicts_with = "build_only")]
    pub(crate) dry_run: bool,
    /// Build the design system but do not upload it. Use this to test a
    /// build.
    #[arg(long = "build-only", conflicts_with = "dry_run")]
    pub(crate) build_only: bool,
    /// A separate YAML file to store as the design system's settings.
    ///
    /// Without it, the CLI stores statecraft.yaml without its build-only
    /// blocks (`build`, `install`, `cssEngine`, `pandaConfig`,
    /// `resolveConditions` and `tailwind.build`). One statecraft.yaml for
    /// both is the usual setup. With it, the CLI stores this file as it is.
    #[arg(long = "yaml-for-row", hide = true)]
    pub(crate) yaml_for_row: Option<PathBuf>,
    /// Address of your team's Statecraft server, the one you open the
    /// editor at. For example `https://editor.example.com`. Or set
    /// `STATECRAFT_SERVER`. Defaults to the server this computer uses.
    #[arg(long)]
    pub(crate) server: Option<String>,
    /// The server's backend address, used as given. `--server` and
    /// `STATECRAFT_SERVER` take priority over it.
    #[arg(long, hide = true)]
    pub(crate) url: Option<String>,
    /// Fail if the build exports a name that is not in the `scope:` block
    /// of statecraft.yaml. Without it, the publish warns and goes ahead.
    /// Use it in CI to catch a new component left out of statecraft.yaml.
    #[arg(long)]
    pub(crate) strict_scope: bool,
    /// Do not install packages. Use it when an earlier CI step runs
    /// `npm ci` or `pnpm install`. Set every other build setting in the
    /// `install:` and `build:` blocks of statecraft.yaml.
    #[arg(long)]
    pub(crate) skip_install: bool,
    /// Write the structured JSON result to <path> in addition to stdout
    /// (where it always goes). Useful as a GitHub Actions artifact.
    #[arg(long = "status-file")]
    pub(crate) status_file: Option<PathBuf>,
    /// With `--build-only`, save the built JavaScript to <path>.
    #[arg(long = "emit-bundle", requires = "build_only", hide = true)]
    pub(crate) emit_bundle: Option<PathBuf>,
    /// With `--build-only`, save the built CSS to <path>, if the build
    /// made any.
    #[arg(long = "emit-css", requires = "build_only", hide = true)]
    pub(crate) emit_css: Option<PathBuf>,
    /// After publishing, delete every pending component edit in this
    /// design system, for everyone. Use this in a job that runs after a
    /// merge.
    #[arg(long = "clear-pending-edits")]
    pub(crate) clear_pending_edits: bool,
    /// The repository the manifest describes. Relative paths in the
    /// manifest resolve against it, and the build runs from it. Defaults to
    /// the manifest's own folder. Use it with a manifest kept outside the
    /// repository, so the build writes no file into it.
    #[arg(long = "repo-root")]
    pub(crate) repo_root: Option<PathBuf>,
    /// The build's scratch folder, used as given. Defaults to
    /// `<repo>/.statecraft-ci-build/<slug>`. Install and build logs land in
    /// it.
    #[arg(long = "scratch-dir", hide = true)]
    pub(crate) scratch_dir: Option<PathBuf>,
    /// Run no command that writes into the repository: no package install,
    /// no workspace build and no CSS-engine codegen. A repository with no
    /// `node_modules` fails with the commands to run in it. Statecraft's
    /// Local mode uses this to build a folder the user chose.
    #[arg(long = "leave-repo-unchanged", hide = true)]
    pub(crate) leave_repo_unchanged: bool,
    /// The repository is a clone or copy that Statecraft made. Statecraft
    /// records each package install it finishes there, and installs again
    /// when the record is missing, so an install that stopped part way is
    /// not used. Do not pass it for your own folder.
    #[arg(long = "statecraft-clone", conflicts_with = "leave_repo_unchanged", hide = true)]
    pub(crate) statecraft_clone: bool,
}

impl From<PublishArgs> for PublishCliArgs {
    fn from(a: PublishArgs) -> Self {
        PublishCliArgs {
            slug: a.slug,
            manifest: a.manifest,
            token: a.token,
            dry_run: a.dry_run,
            build_only: a.build_only,
            yaml_for_row: a.yaml_for_row,
            server: a.server,
            url: a.url,
            strict_scope: a.strict_scope,
            skip_install: a.skip_install,
            status_file: a.status_file,
            emit_bundle: a.emit_bundle,
            emit_css: a.emit_css,
            clear_pending_edits: a.clear_pending_edits,
            repo_root: a.repo_root,
            scratch_dir: a.scratch_dir,
            leave_repo_unchanged: a.leave_repo_unchanged,
            statecraft_clone: a.statecraft_clone,
        }
    }
}

/// The text shown when a real publish has no workspace token.
pub(crate) const PUBLISH_NEEDS_TOKEN: &str = "A workspace token is needed to publish. Pass `--token <value>` or set \
     STATECRAFT_TOKEN. Create one with `statecraft tokens create --workspace <ws> --name <name>`. To publish from your own computer \
     without a token, run `statecraft design-system add <folder>`, or ask your coding agent to use the \
     `publish_local_design_system` tool.";

/// Every place `design-system publish` can take the server's address from.
pub(crate) struct PublishAddress {
    /// `--server`: the editor address.
    pub(crate) server: Option<String>,
    /// `STATECRAFT_SERVER`: the editor address.
    pub(crate) env_server: Option<String>,
    /// `--url`: the backend address.
    pub(crate) url: Option<String>,
    /// `VITE_BACKEND_URL`: the backend address. Statecraft's own worker sets it.
    pub(crate) env_backend_url: Option<String>,
    /// The backend of the server this computer uses, or the built-in default.
    pub(crate) saved: String,
}

/// Decide which backend `design-system publish` uploads to.
///
/// 1. `--server`, looked up through the editor's `/config.json` as
///    `statecraft login <server>` does.
/// 2. `STATECRAFT_SERVER`, looked up the same way.
/// 3. `--url`, used as given.
/// 4. `VITE_BACKEND_URL`, used as given.
/// 5. The saved server, then the built-in default.
///
/// The lookup does not save the server, so a CI run leaves this computer's
/// settings alone.
pub(crate) async fn publish_backend_url(address: PublishAddress) -> Result<String> {
    if let Some(editor) = address.server.or(address.env_server) {
        let found = statecraft_sync_core::deployment::discover(&editor).await?;
        return Ok(found.backend_url);
    }
    Ok(address
        .url
        .or(address.env_backend_url)
        .unwrap_or(address.saved))
}

#[derive(Default)]
pub(crate) struct PublishCliArgs {
    pub(crate) slug: Option<String>,
    pub(crate) manifest: PathBuf,
    pub(crate) token: Option<String>,
    /// Validate the manifest without building or uploading.
    pub(crate) dry_run: bool,
    /// Run install and build without uploading. Mutually exclusive with `dry_run`.
    pub(crate) build_only: bool,
    /// Alternative YAML file uploaded as the row's `yaml` field.
    pub(crate) yaml_for_row: Option<PathBuf>,
    /// `--server`: the editor address, looked up through `/config.json`.
    pub(crate) server: Option<String>,
    /// `--url`: the backend address, used as given.
    pub(crate) url: Option<String>,
    pub(crate) strict_scope: bool,
    pub(crate) skip_install: bool,
    pub(crate) status_file: Option<PathBuf>,
    /// Write the built JS bundle to this path in `BuildOnly` mode.
    pub(crate) emit_bundle: Option<PathBuf>,
    /// Write the built CSS bundle to this path in `BuildOnly` mode.
    pub(crate) emit_css: Option<PathBuf>,
    /// Clear this design system's pending component edits after a successful
    /// publish. Never set by the daemon.
    pub(crate) clear_pending_edits: bool,
    /// `--repo-root`: the repository the manifest describes.
    pub(crate) repo_root: Option<PathBuf>,
    /// `--scratch-dir`: the build scratch folder.
    pub(crate) scratch_dir: Option<PathBuf>,
    /// `--leave-repo-unchanged`: run no command that writes into the repository.
    pub(crate) leave_repo_unchanged: bool,
    /// `--statecraft-clone`: the repository is a clone Statecraft made.
    pub(crate) statecraft_clone: bool,
}

/// Non-interactive publish. Emits a single-line JSON outcome to stdout (and
/// optionally `--status-file`). Exits 0 on success and 1 on failure.
pub(crate) async fn cmd_publish(mut args: PublishCliArgs) -> Result<()> {
    use serde_json::json;
    use statecraft_sync_core::backend_client::BackendHttpClient;
    use statecraft_sync_core::publish::{
        run_ci_publish, CiPublishError, CiPublishSpec, PublishMode, PublishOutcome,
    };

    // Resolve symlinks (e.g. /tmp on macOS) so Vite can follow scratch-to-entry imports.
    resolve_publish_paths(&mut args);

    let mode = if args.dry_run {
        PublishMode::Validate
    } else if args.build_only {
        PublishMode::BuildOnly
    } else {
        PublishMode::Real
    };

    // Fall back to the manifest's top-level `slug:` before the token gate so
    // `PublishMode::Real` has it early.
    let mut resolved_slug = args.slug.clone();
    // Defer manifest parse errors to `run_ci_publish` so the slug gate does not mask them.
    let mut manifest_unreadable = false;
    if resolved_slug.is_none() {
        let root = args.repo_root.as_deref();
        match statecraft_sync_core::live_source::manifest::load_manifest_with_root(&args.manifest, root) {
            Ok(m) => resolved_slug = m.slug,
            Err(_) => manifest_unreadable = true,
        }
    }

    let started_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let emit = |payload: serde_json::Value| -> Result<()> {
        let serialized = serde_json::to_string(&payload)?;
        println!("{serialized}");
        if let Some(path) = args.status_file.as_ref() {
            std::fs::write(path, format!("{serialized}\n"))
                .with_context(|| format!("writing status file {}", path.display()))?;
        }
        Ok(())
    };

    let mode_label = match mode {
        PublishMode::Validate => "validate",
        PublishMode::BuildOnly => "buildonly",
        PublishMode::Real => "real",
    };
    // `command` is a command the error offers the user to run, such as the
    // folder's install command. The DS-import worker shows it on the run.
    let emit_failure_with_command = |title: &str,
                                     detail: String,
                                     suggestion: Option<String>,
                                     command: Option<&statecraft_sync_core::setup_command::SetupCommand>| {
        let payload = json!({
            "status": "failed",
            "designSystem": resolved_slug,
            "mode": mode_label,
            // Legacy field: true only for Validate; newer consumers read `mode`.
            "dryRun": matches!(mode, PublishMode::Validate),
            "buildOnly": matches!(mode, PublishMode::BuildOnly),
            "startedAtMs": started_ms,
            "error": {
                "title": title,
                "detail": detail,
                "suggestion": suggestion,
                "command": command,
            },
        });
        let _ = emit(payload);
    };
    let emit_failure = |title: &str, detail: String, suggestion: Option<String>| {
        emit_failure_with_command(title, detail, suggestion, None)
    };

    // Only Real publishes need a slug and token. Emit structured failures so CI
    // and workers do not see an empty status file.
    let token = if matches!(mode, PublishMode::Real) {
        if resolved_slug.is_none() && !manifest_unreadable {
            emit_failure(
                "No design system name",
                format!(
                    "A real publish needs the name of the design system to publish to. Neither `--slug` nor a top-level `slug:` in {} gives one.",
                    args.manifest.display()
                ),
                Some(format!(
                    "Pass `--slug <name>`, or add a top-level `slug:` to {}. To check the manifest without publishing, use `--dry-run` or `--build-only`.",
                    args.manifest.display()
                )),
            );
            std::process::exit(1);
        }
        match args.token.clone().or_else(|| ENV_TOKEN.get().cloned()) {
            Some(token) => token,
            None => {
                emit_failure("No workspace token", PUBLISH_NEEDS_TOKEN.to_string(), None);
                std::process::exit(1);
            }
        }
    } else {
        String::new()
    };

    // Only a real publish talks to the server, so only a real publish looks
    // up `--server`. A dry run or a build works with no network.
    let deployment_url = if matches!(mode, PublishMode::Real) {
        match publish_backend_url(PublishAddress {
            server: args.server.clone(),
            env_server: non_empty_env("STATECRAFT_SERVER"),
            url: args.url.clone(),
            env_backend_url: non_empty_env("VITE_BACKEND_URL"),
            saved: statecraft_sync_core::deployment::backend_url(),
        })
        .await
        {
            Ok(url) => url,
            Err(err) => {
                emit_failure(
                    "Cannot find the Statecraft server",
                    format!("{err:#}"),
                    // Only the `--server` lookup can fail. `--url` is used as given.
                    Some(
                        "Check the address given by `--server` or STATECRAFT_SERVER. It must be the address of the Statecraft editor, the one you open in a browser."
                            .to_string(),
                    ),
                );
                std::process::exit(1);
            }
        }
    } else {
        statecraft_sync_core::deployment::backend_url()
    };

    let client = BackendHttpClient::for_ci(deployment_url);

    let spec = CiPublishSpec {
        slug: resolved_slug.clone().unwrap_or_default(),
        manifest_path: args.manifest.clone(),
        mode,
        yaml_for_row: args.yaml_for_row.clone(),
        skip_install_override: args.skip_install,
        strict_scope: args.strict_scope,
        emit_bundle_js: args.emit_bundle.clone(),
        emit_bundle_css: args.emit_css.clone(),
        repo_root: args.repo_root.clone(),
        scratch_dir: args.scratch_dir.clone(),
        leave_repo_unchanged: args.leave_repo_unchanged,
        statecraft_clone: args.statecraft_clone,
    };

    let outcome = run_ci_publish(&client, &token, spec).await;

    // Clear pending edits only after a real publish succeeds. Failures are
    // logged to stderr and non-fatal since the bundle is already live.
    if args.clear_pending_edits {
        let published_ds_id = match &outcome {
            Ok(PublishOutcome::Published {
                design_system_id, ..
            })
            | Ok(PublishOutcome::NoChange {
                design_system_id, ..
            }) => Some(design_system_id.clone()),
            _ => None,
        };
        if let Some(ds_id) = published_ds_id {
            match client.clear_pending_component_edits(&token, &ds_id).await {
                Ok(cleared) if cleared.is_empty() => {
                    eprintln!("--clear-pending-edits: no pending component edits to clear.");
                }
                Ok(cleared) => {
                    // Log cleared names because pending edits are workspace-wide.
                    eprintln!(
                        "--clear-pending-edits: cleared {} pending component edit{} — {}.",
                        cleared.len(),
                        if cleared.len() == 1 { "" } else { "s" },
                        cleared.join(", ")
                    );
                }
                Err(e) => {
                    eprintln!(
                        "--clear-pending-edits: the publish succeeded but clearing pending \
                         edits failed: {e:#}. Clear them from the design system's page, or \
                         re-run this command."
                    );
                }
            }
        }
    }

    // Announce bootstrapped rows on stderr to keep stdout strictly JSON.
    let announce_bootstrap = |slug: &str| {
        eprintln!(
            "First publish — bootstrapped design system '{slug}' in token's workspace."
        );
    };

    match outcome {
        Ok(PublishOutcome::Published {
            design_system_id,
            js_hash,
            css_hash,
            js_size,
            css_size,
            duration_ms,
            warnings,
            bootstrapped,
        }) => {
            if bootstrapped {
                announce_bootstrap(&resolved_slug.clone().unwrap_or_default());
            }
            emit(json!({
                "status": "published",
                "designSystem": resolved_slug,
                "designSystemId": design_system_id,
                "jsHash": js_hash,
                "cssHash": css_hash,
                "bytes": { "js": js_size, "css": css_size },
                "durationMs": duration_ms,
                "startedAtMs": started_ms,
                "warnings": warnings,
                "bootstrapped": bootstrapped,
            }))
        }
        Ok(PublishOutcome::NoChange {
            design_system_id,
            js_hash,
            duration_ms,
            warnings,
            bootstrapped,
        }) => {
            if bootstrapped {
                announce_bootstrap(&resolved_slug.clone().unwrap_or_default());
            }
            emit(json!({
                "status": "nochange",
                "designSystem": resolved_slug,
                "designSystemId": design_system_id,
                "jsHash": js_hash,
                "durationMs": duration_ms,
                "startedAtMs": started_ms,
                "warnings": warnings,
                "bootstrapped": bootstrapped,
            }))
        }
        Ok(PublishOutcome::Validated {
            duration_ms,
            warnings,
        }) => emit(json!({
            "status": "dryrun_ok",
            "designSystem": resolved_slug,
            "mode": "validate",
            "dryRun": true,
            "durationMs": duration_ms,
            "startedAtMs": started_ms,
            "warnings": warnings,
        })),
        Ok(PublishOutcome::BuildOnly {
            js_hash,
            css_hash,
            js_size,
            css_size,
            duration_ms,
            bundle_exports,
            warnings,
        }) => emit(json!({
            // Distinct from `dryrun_ok` because Validate omits bundle metadata.
            "status": "buildonly_ok",
            "designSystem": resolved_slug,
            "mode": "buildonly",
            "buildOnly": true,
            "jsHash": js_hash,
            "cssHash": css_hash,
            "bytes": { "js": js_size, "css": css_size },
            "bundleExports": bundle_exports,
            "durationMs": duration_ms,
            "startedAtMs": started_ms,
            "warnings": warnings,
        })),
        Err(CiPublishError::Manifest(err)) => {
            emit_failure(
                "Manifest error",
                format!("{err}"),
                Some("Check that --manifest points at a valid statecraft.yaml with a `build:` block (entry + framework).".to_string()),
            );
            std::process::exit(1);
        }
        Err(CiPublishError::FrameworkMismatch {
            slug,
            registered,
            requested,
        }) => {
            emit_failure(
                "Framework mismatch",
                format!(
                    "Design system `{slug}` is registered as `{registered}`, but the manifest declares `build.framework: {requested}`."
                ),
                Some(format!(
                    "Edit the manifest to set `build.framework: {registered}` to match the design system's registered framework, or re-import with the correct one."
                )),
            );
            std::process::exit(1);
        }
        Err(CiPublishError::RowSchemaInvalid { summary }) => {
            emit_failure(
                "Manifest rejected by the canvas schema",
                format!(
                    "The manifest parses under the build's own structs but not under the schema the \
                     canvas enforces at render time, so publishing it would leave every frame in \
                     this workspace blank.\n\n{summary}"
                ),
                Some(
                    "Fix the paths named above. The usual causes are in `components[].props`: \
                     `type:` accepts only string | number | boolean | expression | color | token | \
                     icon (`enum` is not a prop type — use `type: string` with `options:`), \
                     `options:` entries are `{ label, value }` objects rather than bare strings, \
                     and the key for a preset value is `defaultValue:`, not `default:`."
                        .to_string(),
                ),
            );
            std::process::exit(1);
        }
        Err(CiPublishError::ScopeMismatch { missing, .. }) => {
            emit_failure(
                "Scope mismatch (--strict-scope)",
                format!(
                    "Bundle exports {} name(s) not declared in the manifest's `scope:` block: {}.",
                    missing.len(),
                    missing.join(", "),
                ),
                Some("Add the names to the manifest's `scope:` block (only the ones you want to expose in state JSX), or re-run without --strict-scope to publish anyway.".to_string()),
            );
            std::process::exit(1);
        }
        Err(CiPublishError::ScopeMissingFromBundle { missing, .. }) => {
            emit_failure(
                "Scope references unknown bundle exports",
                format!(
                    "The manifest's `scope:` block declares {} name(s) that aren't exported by the built bundle: {}. The canvas resolver throws \"Named export not found in bundle: <name>\" when binding state JSX against these, so the published DS would be broken.",
                    missing.len(),
                    missing.join(", "),
                ),
                Some("Remove the unknown names from `scope:` (and from any `components:` entries that reference them). Common causes: compound-component access patterns (`CardList.Card` is not a separate export named `CardListCard`), internal-only exports the barrel doesn't re-export, or typos.".to_string()),
            );
            std::process::exit(1);
        }
        Err(CiPublishError::BundleLoadFailed { message }) => {
            emit_failure(
                "The bundle fails to load",
                format!("The bundle built, but loading it threw: {message}"),
                Some(statecraft_sync_core::render_check::BUNDLE_LOAD_SUGGESTION.to_string()),
            );
            std::process::exit(1);
        }
        Err(CiPublishError::Build(import_err)) => {
            emit_failure_with_command(
                &import_err.title,
                import_err.detail.clone(),
                import_err.suggestion.clone(),
                import_err.command.as_ref(),
            );
            std::process::exit(1);
        }
        Err(CiPublishError::Publish(err)) => {
            emit_failure(
                "Publish failed",
                format!("{err:#}"),
                Some("Check STATECRAFT_TOKEN (recognized, not revoked, scope includes `bundle:publish`). If the message above mentions membership, the token's creator may have left the workspace. Other failures are often transient — retry.".to_string()),
            );
            std::process::exit(1);
        }
    }
}

