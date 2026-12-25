use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use clap::Args;

use super::*;
use crate::cli::*;
use crate::ENV_TOKEN;

/// Resolve the repo root for `import`. The flag (`--repo-root`) is the
/// canonical input. If absent on a TTY, we prompt with the cwd as the
/// suggested default; off-TTY we error out so scripts can't accidentally
/// register the wrong directory. Past detection has rabbit-holed (per the
/// "ask, don't detect" memo), so we never silently fall back to cwd.
/// `--repo-root` and `--scratch-dir` with every symlink resolved, so every
/// path the build computes from them uses the same real folders.
pub(crate) fn resolve_publish_paths(args: &mut PublishCliArgs) {
    use statecraft_sync_core::importer::bundler::real_path;
    args.repo_root = args.repo_root.as_deref().map(real_path);
    args.scratch_dir = args.scratch_dir.as_deref().map(real_path);
}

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

/// Cheap sanity check for `--repo-root`. A failure only prints a warning and
/// never refuses, because there are valid cases: just-cloned bare directories,
/// monorepos where the package.json lives in a sibling, and so on.
pub(crate) fn looks_like_repo(p: &Path) -> bool {
    p.join(".git").exists()
        || p.join("package.json").is_file()
        || p.join("Cargo.toml").is_file()
        || p.join("pnpm-workspace.yaml").is_file()
}

/// Resolve a user-supplied path (e.g. `--entry`, `--frame`) against the
/// repo root. Absolute paths flow through unchanged; relative paths are
/// joined to the root so `import` can be invoked from anywhere on disk
/// and still accept `./src/index.ts`-style flags.
pub(crate) fn absolutise_against_root(repo_root: &Path, p: &Path) -> PathBuf {
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        repo_root.join(p)
    }
}

/// Resolve the authoring framework for `import`. Required input
/// (no default) — when omitted on a TTY we prompt; off-TTY we error.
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

/// Resolved Tailwind configuration captured at `import` time and threaded
/// into the sidecar via `BundleConfig`. `mode` is `None` when the user
/// chose "no Tailwind" (the most common case); `globals_css` lists
/// repo-relative paths the build will `@import` / read; `config` is the
/// repo-relative tailwind.config.* path (v3 only). All three end up on
/// the sidecar verbatim so the build loop never has to guess.
pub(crate) struct ResolvedTailwind {
    pub(crate) mode: Option<String>,
    pub(crate) globals_css: Vec<String>,
    pub(crate) config: Option<String>,
}

/// Resolve the Tailwind setup for `import` — flag-then-prompt for the
/// mode, then conditional flag-then-prompt for the globals path(s) and
/// (v3 only) the config path. Off-TTY without `--tailwind` silently
/// defaults to `none` (most DSes don't use Tailwind; this is the
/// happy-path default). Off-TTY with `--tailwind v3|v4` but no
/// `--tailwind-css`, we hard-error pointing at the flag — that's the
/// silent-miss case the rewrite exists to prevent.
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

    // 1. Mode.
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

    // `None` and `Some("none")` collapse to "no Tailwind".
    let mode = match mode_raw.as_deref() {
        Some("v3") => Some("v3".to_string()),
        Some("v4") => Some("v4".to_string()),
        _ => None,
    };

    if mode.is_none() {
        // No Tailwind path — ignore any CSS / config flags so a stray
        // flag in a script doesn't end up in the sidecar.
        return Ok(ResolvedTailwind {
            mode: None,
            globals_css: Vec::new(),
            config: None,
        });
    }

    // 2. Globals CSS path(s). CLI may supply zero or more; for any
    // explicit flag we keep all of them. If none were supplied we prompt
    // (TTY) or hard-error (off-TTY). The on-TTY prompt deliberately
    // ships with NO pre-filled default — we used to seed it with the
    // first conventional match (`src/index.css` etc.) and users were
    // Entering through and shipping the auto-picked path even when it
    // belonged to a different package in a monorepo. The conventional
    // list now surfaces only as hint text above the prompt.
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

    // 3. tailwind.config.* path — v3 only. v4 doesn't use a config file.
    // Hard-required for v3 on both TTY and off-TTY: the daemon's
    // previous silent fallback to `<repo>/tailwind.config.js` was
    // removed in lockstep with the bundler — `tailwindConfig: None` now
    // means "no config file at all," not "fall back to convention."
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
        // v4 mode — `--tailwind-config` is silently ignored.
        None
    };

    Ok(ResolvedTailwind {
        mode,
        globals_css,
        config,
    })
}

/// Outcome of `resolve_css_engine`: an engine id stored verbatim in the
/// sidecar (`None` = no engine), the optional `panda.config.*` path
/// Panda needs, and the resolved list of side-effect imports the
/// bundler prepends to the scratch entry. All four end up on the
/// sidecar so the build loop looks them up from the registry on every
/// build.
pub(crate) struct ResolvedCssEngine {
    pub(crate) id: Option<String>,
    pub(crate) panda_config: Option<String>,
    pub(crate) imports: Vec<String>,
    pub(crate) imports_replace_defaults: bool,
}

/// Resolve the CSS-in-JS engine for `import` — flag-then-prompt for the
/// engine, then conditional flag-then-prompt for the Panda config
/// path. Off-TTY without `--css-engine` silently defaults to `none`
/// (most DSes don't use a build-time CSS engine; this is the
/// happy-path default). Off-TTY with `--css-engine panda` but no
/// `--panda-config` we hard-error pointing at the flag — same
/// silent-miss-prevention shape as the Tailwind v3 config gate.
///
/// The on-TTY select filters out engines whose `FrameworkScope`
/// doesn't permit the project's framework. Vue projects don't see
/// Compiled / Pigment CSS / StyleX as options; picking one off-TTY
/// errors at preflight inside `build_live_bundle`.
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

    // 1. Engine id.
    let id: Option<String> = match engine_flag {
        Some(raw) => normalise_css_engine(&raw)?,
        None => {
            if interactive {
                // Build the option list dynamically: `none` first, then
                // every engine whose framework scope permits this
                // project's framework, grouped to set expectations.
                // Vue users don't see Compiled / Pigment / StyleX —
                // picking those would only hit a preflight error at
                // first build anyway.
                let mut labels: Vec<String> = vec!["none".to_string()];
                let mut ids: Vec<Option<&'static str>> = vec![None];
                let mut compile_section_added = false;
                let mut runtime_section_added = false;
                for spec in ALL {
                    if !spec.framework.permits(project_framework) {
                        continue;
                    }
                    // Visual separator between compile-time and runtime
                    // engines so users know which family they're picking
                    // from. The separator entry resolves to `None` and
                    // is rejected at the post-select normalisation
                    // step if someone happens to hit Enter on it.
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
        // No engine path — ignore any panda-config / css-engine-import
        // flag so a stray flag in a script doesn't end up in the
        // sidecar.
        return Ok(ResolvedCssEngine {
            id: None,
            panda_config: None,
            imports: Vec::new(),
            imports_replace_defaults: false,
        });
    };

    // Framework-scope check fires here so off-TTY users get the same
    // clean error the on-TTY prompt avoids by filtering the list.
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

    // 2. Panda config path — required when engine = panda. Mirrors the
    // tailwind-config gate exactly.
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
        // Other engines silently ignore --panda-config.
        None
    };

    // 3. cssEngineImports — declared user imports the bundler prepends
    // to the scratch entry alongside the engine's registry-default
    // `entry_imports`. The defaults handle the common case (`virtual:
    // stylex.css` for StyleX, etc.); this prompt covers the engines
    // where the path is genuinely user-defined (Panda) plus optional
    // augmentation (extra resets, custom Panda outdir).
    let mut imports: Vec<String> = css_engine_imports_flag
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if interactive && imports.is_empty() {
        // Surface the engine's registry defaults so the user knows
        // what's already being auto-imported and can decide whether
        // to add more.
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
        // Panda is the only engine where this prompt is required
        // (no registry default exists — the user MUST point at a
        // CSS file with `@layer` directives). For every other
        // engine it's optional; the user can press Enter to skip.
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
    // Off-TTY Panda gate: same shape as the panda_config gate. We
    // can't proceed without an import path because the bundle would
    // ship 0 KB CSS.
    if !interactive && engine_id == "panda" && imports.is_empty() {
        bail!(
            "--css-engine panda requires at least one --css-engine-import pointing at \
             a CSS file with Panda's `@layer` directives (off-TTY). Pass e.g. \
             `--css-engine-import ./src/styles/index.css`."
        );
    }

    // 4. replaceDefaults — only ask when the user supplied imports AND
    // the engine has non-empty defaults (otherwise the flag has no
    // effect). Defaults to false; explicit flag wins over the prompt.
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

/// Print a one-line orientation hint above a Tailwind path prompt — the
/// scanned conventional list reframed from "default that auto-fills the
/// input" (previous behaviour, easy to Enter through with wrong path)
/// to "candidates to inform the user typing their own path." When some
/// conventional candidates exist on disk, show those; otherwise show
/// the full conventional set as "checked but none present" orientation.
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
     STATECRAFT_TOKEN. Create one with `statecraft tokens create`. To publish from your own computer \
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
    /// `--dry-run` — schema-validate the manifest, exit.
    pub(crate) dry_run: bool,
    /// `--build-only` — full install + build, no upload. Mutually
    /// exclusive with `dry_run` (enforced by clap).
    pub(crate) build_only: bool,
    /// `--yaml-for-row` — alternative yaml uploaded as the row's
    /// `yaml` field. See the Publish command's flag docstring.
    pub(crate) yaml_for_row: Option<PathBuf>,
    /// `--server`: the editor address, looked up through `/config.json`.
    pub(crate) server: Option<String>,
    /// `--url`: the backend address, used as given.
    pub(crate) url: Option<String>,
    pub(crate) strict_scope: bool,
    pub(crate) skip_install: bool,
    pub(crate) status_file: Option<PathBuf>,
    /// `--emit-bundle` — write the built JS bundle to this path (BuildOnly).
    pub(crate) emit_bundle: Option<PathBuf>,
    /// `--emit-css` — write the built CSS bundle to this path (BuildOnly).
    pub(crate) emit_css: Option<PathBuf>,
    /// `--clear-pending-edits` — resolve this design system's pending component
    /// edits after a successful publish (issue #164, decision 11). Never set by
    /// the daemon's continuous publish.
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

/// CI-mode publish. Non-interactive by design — every config field comes
/// from a flag or env var; no sidecar, no registry, no prompts. Emits a
/// single-line JSON object to stdout describing the outcome (always, even
/// on failure) plus optionally a copy to `--status-file`. Exit code is
/// 0 for `published` / `nochange` and 1 for `failed`.
pub(crate) async fn cmd_publish(mut args: PublishCliArgs) -> Result<()> {
    use serde_json::json;
    use statecraft_sync_core::backend_client::BackendHttpClient;
    use statecraft_sync_core::publish::{
        run_ci_publish, CiPublishError, CiPublishSpec, PublishMode, PublishOutcome,
    };

    // A symlinked `--repo-root` or `--scratch-dir`, such as `/tmp` on macOS,
    // made the scratch import the entry through a path Vite could not follow.
    resolve_publish_paths(&mut args);

    // Derive the mode once so every downstream branch reads the same
    // value. clap's `conflicts_with` guarantees at most one of dry_run /
    // build_only is set.
    let mode = if args.dry_run {
        PublishMode::Validate
    } else if args.build_only {
        PublishMode::BuildOnly
    } else {
        PublishMode::Real
    };

    // The slug can come from `--slug` or from the manifest's own top-level
    // `slug:` — the manifest is the source of truth for the build (issue
    // #49), and the row it publishes to is part of that. Repeating it in a
    // workflow file is how CI and a laptop end up publishing to two
    // different rows. Resolved here, before the token gate, because the Real
    // path needs it earlier than `run_ci_publish` touches the manifest; the
    // extra parse costs a few ms and keeps `CiPublishSpec.slug` a plain
    // String for every downstream use.
    let mut resolved_slug = args.slug.clone();
    // A manifest that won't parse is reported in full by `run_ci_publish`
    // below. Track the failure so the slug gate stays quiet and lets the
    // real error through, rather than blaming a missing `--slug`.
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
            // Back-compat field — consumers that key off `dryRun: true`
            // still read correctly for the Validate path. BuildOnly +
            // Real both report `false` here; new consumers should switch
            // to the `mode` field.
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

    // Validate + BuildOnly skip the token entirely (no Backend roundtrip).
    // Real publishes require the workspace bearer. Every failure from here on
    // writes the same failure record as a failed build, so CI and the worker
    // read why it failed rather than an empty status file.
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
        // Validate + BuildOnly never resolve the slug — pass an empty
        // placeholder so the spec struct stays uniform.
        slug: resolved_slug.clone().unwrap_or_default(),
        manifest_path: args.manifest.clone(),
        mode,
        yaml_for_row: args.yaml_for_row.clone(),
        // Build config (install / aliases / tailwind / cssEngine / …) all
        // comes from the manifest now (issue #49). The only publish-time
        // override is `--skip-install` for CI that installs in a prior step.
        skip_install_override: args.skip_install,
        strict_scope: args.strict_scope,
        // BuildOnly-only artifact emission for the DS-import render harness.
        // clap's `requires = "build_only"` guarantees these are None outside
        // BuildOnly; run_ci_publish ignores them on other modes regardless.
        emit_bundle_js: args.emit_bundle.clone(),
        emit_bundle_css: args.emit_css.clone(),
        repo_root: args.repo_root.clone(),
        scratch_dir: args.scratch_dir.clone(),
        leave_repo_unchanged: args.leave_repo_unchanged,
        statecraft_clone: args.statecraft_clone,
    };

    let outcome = run_ci_publish(&client, &token, spec).await;

    // Decision 11: publish is where an edit that has landed in the repo stops
    // being "pending". Only after a real publish — a dry-run or build-only
    // proved nothing, and a failure means the change ISN'T in the repo, which
    // is exactly when the pending edits still matter.
    //
    // Reported on stderr and never fatal. The bundle is already live; failing
    // the command here would tell CI the publish didn't happen when it did.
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
                    // Name them. This deletes other people's work by design
                    // (edits are workspace-wide), so the log is the only record
                    // anyone gets that it happened.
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

    // Stderr-visible signal when this publish also bootstrapped the
    // `designSystems` row (no row existed at the slug in the token's
    // workspace before this run). Catches slug typos that would
    // otherwise silently create an orphan row. Stderr — not stdout —
    // keeps the JSON stdout contract clean for CI parsers.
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
            // Keep the existing `buildonly_ok` status string so worker /
            // CI consumers can key off a single value. The matching
            // `dryrun_ok` from the Validate path above is a deliberately
            // distinct value — Validate produces no bundle metadata, so
            // a single status would conflate two very different shapes.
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

