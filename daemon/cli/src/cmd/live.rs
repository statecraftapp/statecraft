use std::path::PathBuf;

use anyhow::{bail, Context, Result};
use clap::Args;
use statecraft_sync_core::backend_client::{
    BackendHttpClient, WorkspaceSummary,
};
use statecraft_sync_core::live_source::{
    init::{init_live, InitLiveArgs}, manual_trigger, registry,
};

use super::*;
use crate::cli::*;
use crate::wait;

pub(crate) async fn cmd_rebuild(args: RebuildArgs) -> Result<()> {
    let (workspace, slug) = resolve_live_ref(args.design_system).await?;
    cmd_local_build(slug, workspace, args.wait, args.timeout, args.json).await
}

pub(crate) async fn cmd_build_status(args: BuildStatusArgs) -> Result<()> {
    // The status is on the server, so there is no signed-out fallback.
    let client = signed_in_client().context(
        "`design-system status` reads the build from the server, so it needs you to sign in",
    )?;
    let shown = args
        .design_system
        .design_system
        .clone()
        .or_else(|| args.design_system.slug.clone())
        .unwrap_or_default();
    let result = async {
        let (workspace, slug) = resolve_live_ref_online(&client, args.design_system).await?;
        cmd_local_status(&client, slug, workspace, args.wait, args.timeout, args.json).await
    }
    .await;
    match result {
        Err(err) if err.downcast_ref::<NotFound>().is_some() => {
            if args.json {
                println!(
                    "{}",
                    serde_json::json!({ "slug": shown, "found": false, "reason": err.to_string() })
                );
            } else {
                eprintln!("{err}");
            }
            std::process::exit(3);
        }
        other => other,
    }
}

/// The ID of the user's workspace called `hint`, for `design-system status`.
/// An unknown workspace is [`NotFound`], so the command exits 3.
pub(crate) fn status_workspace_id(workspaces: &[WorkspaceSummary], hint: &str) -> Result<String> {
    find_workspace(workspaces, hint)
        .map(|w| w.id.clone())
        .map_err(|e| NotFound(e.to_string()).into())
}

/// A name that matched nothing, or more than 1 thing. Commands that document
/// exit 3 for "not found" check for it.
#[derive(Debug)]
pub(crate) struct NotFound(pub(crate) String);

impl std::fmt::Display for NotFound {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for NotFound {}

pub(crate) async fn cmd_stop_building(design_system: LiveDesignSystemRef) -> Result<()> {
    let (workspace, slug) = resolve_live_ref(design_system).await?;
    cmd_local_rm(slug, workspace).await
}

/// Flags for `statecraft live register` (and its hidden `import` alias).
///
/// One struct rather than two: it is the clap definition and the argument
/// bag `cmd_import` takes, so the 40-field destructure-and-rebuild that used
/// to sit in the dispatch is gone, and a flag can no longer be added to the
/// parser but forgotten on the way through.
#[derive(Args)]
pub(crate) struct LiveRegisterArgs {
    /// Path to the repo that holds your component library. If you leave it
    /// out, the CLI asks, with the current folder as the suggestion. It fails
    /// when it cannot ask.
    #[arg(long = "repo-root")]
    pub(crate) repo_root: Option<PathBuf>,
    /// Short name for the design system in the workspace: lower case with
    /// hyphens, 3 to 32 characters. Commands use it to find the design system.
    #[arg(long)]
    pub(crate) slug: String,
    /// Use an existing statecraft.yaml. It holds the entry, framework, frame,
    /// install and CSS settings. Sync reads it at each rebuild. Cannot be used with
    /// the build flags below (`--entry`, `--framework`, `--tailwind` and the rest),
    /// which write a statecraft.yaml for you. Statecraft does not search the repo
    /// for one.
    #[arg(long)]
    pub(crate) manifest: Option<PathBuf>,
    /// Where to write the new statecraft.yaml when you do not pass
    /// `--manifest`. Defaults to `<repo-root>/statecraft.yaml`. Paths in it are
    /// relative to the repo, so keep it at the repo root.
    #[arg(long = "manifest-out")]
    pub(crate) manifest_out: Option<PathBuf>,
    /// Replace a file that is already at that path.
    #[arg(long)]
    pub(crate) force: bool,
    /// Path to the entry file, usually one that exports every component you
    /// want on the canvas. Needed unless you pass `--manifest`.
    #[arg(long)]
    pub(crate) entry: Option<PathBuf>,
    /// A file whose default export wraps every state, for example in your
    /// `<ThemeProvider>`, query client or route mocks. In React it renders
    /// `{children}`. In a Vue file it renders `<slot/>`.
    ///
    /// Also use it when your entry file imports no CSS, which is common for a
    /// library styled by the app's Tailwind. Point it at a file that imports your
    /// `globals.css` or `tailwind.css`. Otherwise components show with no styles,
    /// and `_status.md` says `bundle has 0 KB CSS`.
    #[arg(long = "frame")]
    pub(crate) frame_component: Option<PathBuf>,
    /// Repo-relative path to a file whose default export is `(app) => void`.
    /// Statecraft calls it on the Vue app before it mounts. Use it for a library
    /// you install as a plugin, such as Vuetify (`app.use(createVuetify())`),
    /// PrimeVue or vue-i18n. `--frame` cannot call `app.use()`. Vuetify needs
    /// both: a `<v-app>` wrapper in `--frame` and `createVuetify()` in
    /// `--frame-install`.
    #[arg(long = "frame-install")]
    pub(crate) frame_install: Option<PathBuf>,
    /// Workspace, as a slug or ID. Needed only if you belong to more than 1.
    #[arg(long)]
    pub(crate) workspace: Option<String>,
    /// Name of the design system. Defaults to the slug in title case
    /// (`acme-ui` becomes `Acme Ui`).
    #[arg(long)]
    pub(crate) name: Option<String>,
    /// `react` or `vue`, to match the components in `--entry`. A Vue project
    /// can use only a Vue design system, and a React project only a React one. If
    /// you leave it out, the CLI asks, or fails when it cannot ask.
    #[arg(long, value_parser = ["react", "vue"])]
    pub(crate) framework: Option<String>,
    /// Exact Vue version to build and render with, such as `3.5.13`. Only
    /// with `--framework vue`. Leave it out to use Statecraft's version, which
    /// suits nearly every repo. The build fails early if npm does not have the
    /// version.
    #[arg(long = "vue-version")]
    pub(crate) vue_version: Option<String>,
    /// Repo-relative folder to install packages from. Defaults to the folder
    /// you ran this command in. Set it when `package.json` is somewhere else. For a
    /// package in a pnpm monorepo that uses `catalog:` or `workspace:*`, point it
    /// at the monorepo root, for example `--install-cwd ..`.
    #[arg(long)]
    pub(crate) install_cwd: Option<String>,
    /// Command to install packages in place of the package manager's own,
    /// for example `pnpm install --filter directus-app...`. Overrides
    /// `--package-manager` and `--skip-install`. Most monorepos need only
    /// `--install-cwd`.
    #[arg(long)]
    pub(crate) install_command: Option<String>,
    /// The package manager that installs the repo's packages (`npm`, `pnpm`,
    /// `yarn` or `bun`, optionally with `@<version>` such as `pnpm@9.15.0`).
    /// Written to `install.packageManager`. Without it, the build uses the
    /// `packageManager` field in package.json. Statecraft does not read
    /// lockfiles to choose one, so a repo with neither must set this.
    #[arg(long, value_parser = parse_package_manager_flag)]
    pub(crate) package_manager: Option<String>,
    /// Do not install packages. Use it when you manage `node_modules`
    /// yourself. The build fails if packages are missing.
    #[arg(long)]
    pub(crate) skip_install: bool,
    /// Run install scripts such as `postinstall`. Off by default, which is
    /// safer for repos you do not trust. Turn it on for projects that need a
    /// script to make files, such as Nuxt (`nuxt prepare`), husky,
    /// patch-package or native modules.
    #[arg(long)]
    pub(crate) run_install_scripts: bool,
    /// Command to run after the install and before the build, from the
    /// install folder. Use it in a monorepo where the entry needs other packages
    /// built first. For example `--workspace-build-cmd 'pnpm -r build'`,
    /// `'turbo run build --filter=@plane/ui...'` or
    /// `'nx run-many --target=build'`.
    #[arg(long = "workspace-build-cmd")]
    pub(crate) workspace_build_command: Option<String>,
    /// Repo-relative SCSS file to add to the start of every
    /// `<style lang="scss">` block. The same as Vite's
    /// `css.preprocessorOptions.scss.additionalData`. Set it when your
    /// `vite.config.ts` adds shared variables or mixins to every component.
    /// Otherwise the build fails with "undefined variable".
    ///
    /// Repeat it for more files. Order matters: a file that uses another must come
    /// after it.
    #[arg(long = "scss-shared")]
    pub(crate) scss_shared: Vec<PathBuf>,
    /// Repo-relative folder for Sass to look in, so a shared file's own
    /// `@use 'abstracts/mixins'` works. Repeat it for more. The same as Vite's
    /// `css.preprocessorOptions.scss.loadPaths`.
    #[arg(long = "scss-load-path")]
    pub(crate) scss_load_paths: Vec<PathBuf>,
    /// Import alias as `name=path`. Repeat it for more. Use it for aliases in
    /// your `vite.config.ts` that are not in `tsconfig.json` `paths`, which are
    /// read already. These win over `tsconfig.json`. For example
    /// `--alias @=src --alias @acme=packages/shared`. Paths are relative to the
    /// repo and must exist.
    #[arg(long = "alias", value_parser = parse_alias_flag)]
    pub(crate) aliases: Vec<(String, String)>,
    /// Extra condition to use when reading `exports` in package.json, added
    /// to Vite's own. Repeat it for more, for example
    /// `--resolve-condition code --resolve-condition source`. Needed for a
    /// library whose `exports` points to source code under its own condition, such
    /// as Storybook's `code` or MUI's `development`. Without it, the build may
    /// look for `./dist` files that do not exist.
    #[arg(long = "resolve-condition")]
    pub(crate) resolve_conditions: Vec<String>,
    /// Tailwind version: `v3`, `v4` or `none`. If you leave it out, the CLI
    /// asks, or uses `none` when it cannot ask. Choose `v3` if the repo has a
    /// `tailwind.config.*` file and `@tailwind` lines in its CSS. Choose `v4` if
    /// its CSS has `@import "tailwindcss"` or a `@theme` block.
    #[arg(long = "tailwind", value_parser = ["v3", "v4", "none"])]
    pub(crate) tailwind: Option<String>,
    /// Repo-relative path to your Tailwind CSS file. Repeat it if you have
    /// more than 1. Needed with `--tailwind v3` or `v4`. When the CLI asks, it
    /// lists the usual paths it found, but you type the path.
    #[arg(long = "tailwind-css")]
    pub(crate) tailwind_css: Vec<PathBuf>,
    /// Repo-relative path to your `tailwind.config.*` file. Needed with
    /// `--tailwind v3`. When the CLI asks, it lists the usual paths it found.
    #[arg(long = "tailwind-config")]
    pub(crate) tailwind_config: Option<PathBuf>,
    /// The CSS-in-JS library the components use, or `none`. If you leave it
    /// out, the CLI asks, or uses `none` when it cannot ask.
    ///
    /// Built at build time: `vanilla-extract`, `linaria`, `pigment-css`, `stylex`,
    /// `compiled`, `macaron`, `windi-css` and `panda`. Statecraft adds the
    /// library's build plugin.
    ///
    /// Built at run time by default: `kuma-ui`. To build it at build time, name
    /// its CSS file with `--css-engine-import`.
    ///
    /// Run time only: `emotion`, `styled-components`, `stitches`, `goober`, `jss`,
    /// `theme-ui`, `fela` and `aphrodite`. The build has no CSS file, and
    /// `_status.md` says so in place of a warning.
    ///
    /// For UnoCSS, use `--unocss-config`.
    #[arg(long = "css-engine", value_parser = css_engine_values())]
    pub(crate) css_engine: Option<String>,
    /// Repo-relative path to `panda.config.*`. Needed with
    /// `--css-engine panda`. When the CLI asks, it lists the usual paths it
    /// found.
    #[arg(long = "panda-config")]
    pub(crate) panda_config: Option<PathBuf>,
    /// A file or module to import at the start of the build, as well as the
    /// engine's usual ones. Repeat it for more. Each value becomes
    /// `import '<value>';`.
    ///
    /// Needed with `--css-engine panda`: name the CSS file that holds Panda's
    /// `@layer` lines, such as `src/styles/index.css`. Otherwise the components
    /// show with no styles.
    ///
    /// Other uses: extra global CSS, or a different module name for StyleX,
    /// Windi or UnoCSS.
    #[arg(long = "css-engine-import")]
    pub(crate) css_engine_imports: Vec<String>,
    /// Import only the `--css-engine-import` values, not the engine's usual
    /// imports. For setups such as Panda with a different `outdir`.
    #[arg(long = "css-engine-imports-replace-defaults")]
    pub(crate) css_engine_imports_replace_defaults: bool,
    /// Repo-relative path to `uno.config.*`. Turns on UnoCSS for the build.
    #[arg(long = "unocss-config")]
    pub(crate) unocss_config: Option<PathBuf>,
    /// CSS file to import with UnoCSS, such as resets or typography. Repeat it
    /// for more. Most UnoCSS projects do not need it.
    #[arg(long = "unocss-globals-css")]
    pub(crate) unocss_globals_css: Vec<PathBuf>,
    /// UnoCSS preset name, such as `uno`, `attributify`, `icons` or
    /// `web-fonts`. Repeat it for more. Leave it out if your `uno.config.*`
    /// already lists its presets.
    #[arg(long = "unocss-preset")]
    pub(crate) unocss_presets: Vec<String>,
    /// Build-time constant as `KEY=VALUE`, where VALUE is JSON. The build
    /// puts VALUE wherever KEY appears in the code. Repeat it for more. The same as
    /// Vite's `define:` option.
    ///
    /// Needed when components read a build-time constant as they load. Without
    /// it, the canvas shows an error such as `BUILD_CONFIG is not defined`.
    /// Statecraft does not read your `vite.config.ts`, so copy each entry from its
    /// `define:` block. For example `--define '__APP_VERSION__="1.0.0"'` or
    /// `--define 'BUILD_CONFIG={"branch":"main"}'`.
    ///
    /// Keys are JavaScript names or dotted paths. Values are used as they are, so
    /// a quoting mistake shows up when the build runs.
    #[arg(long = "define", value_parser = parse_define_flag)]
    pub(crate) defines: Vec<(String, String)>,
    /// Do not ask for the install settings above. Use it in scripts where the
    /// flags or `packageManager` in package.json already give them. Statecraft
    /// does not choose from lockfiles.
    #[arg(long)]
    pub(crate) non_interactive: bool,
    /// Wait until the first build ends.
    ///
    /// Exit codes: 0 the build worked, 1 the build failed, 4 someone else
    /// published the design system while this waited, 124 the wait timed out.
    #[arg(long)]
    pub(crate) wait: bool,
    /// Seconds to wait with `--wait`. `0` waits with no limit. Defaults to
    /// 900.
    #[arg(long)]
    pub(crate) timeout: Option<u64>,
    /// Print 1 JSON record on stdout, in place of progress lines on stderr.
    /// Use it with `--wait`.
    #[arg(long)]
    pub(crate) json: bool,
}

/// Custom value parser for `--alias name=path`. Splits on the first `=`,
/// trims both sides, and rejects empties. Path-side validation (file/dir
/// exists) happens later in `validate_bundle_config` against the resolved
/// repo root. Used by both `Cmd::Import` and `LiveCmd::Update::add_alias`.
pub(crate) fn parse_alias_flag(raw: &str) -> std::result::Result<(String, String), String> {
    let (name, path) = raw
        .split_once('=')
        .ok_or_else(|| format!("expected `name=path`, got `{raw}`"))?;
    let n = name.trim();
    let p = path.trim();
    if n.is_empty() {
        return Err(format!("alias name is empty in `{raw}`"));
    }
    if p.is_empty() {
        return Err(format!("alias path is empty in `{raw}`"));
    }
    Ok((n.to_string(), p.to_string()))
}

/// Custom value parser for `--define KEY=VALUE`. Splits on the first `=`
/// only — VALUE may itself contain `=` (e.g. a base64-encoded payload
/// or a JSON object). Trims the key but **preserves the value verbatim**
/// (no trim) so quote-sensitive JSON like `"foo bar"` survives. Key
/// shape validation runs later in `validate_bundle_config` /
/// `update_entry` against the same `validate_define_key` helper, so
/// CLI-side errors and manifest-parse errors stay in sync.
pub(crate) fn parse_define_flag(raw: &str) -> std::result::Result<(String, String), String> {
    let (key, value) = raw
        .split_once('=')
        .ok_or_else(|| format!("expected `KEY=VALUE`, got `{raw}`"))?;
    let k = key.trim();
    if k.is_empty() {
        return Err(format!("define key is empty in `{raw}`"));
    }
    // Value is allowed to be empty (`--define FLAG=`) — that's how Vite
    // expresses an empty string substitution. Don't reject it here.
    Ok((k.to_string(), value.to_string()))
}

/// Value parser for `--package-manager`: accepts `npm`, `pnpm`, `yarn` or
/// `bun`, with an optional `@<version>` pin such as `pnpm@9.15.0`.
pub(crate) fn parse_package_manager_flag(raw: &str) -> std::result::Result<String, String> {
    let trimmed = raw.trim();
    let (name_raw, ver_opt) = match trimmed.split_once('@') {
        Some((n, v)) => (n, Some(v)),
        None => (trimmed, None),
    };
    let name = name_raw.to_lowercase();
    if !matches!(name.as_str(), "npm" | "pnpm" | "yarn" | "bun") {
        return Err(format!(
            "package manager `{trimmed}` is not supported — pick npm, pnpm, yarn or bun (with an optional @<version>)"
        ));
    }
    if let Some(ver) = ver_opt {
        if ver.is_empty()
            || !ver
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '+' | '-'))
        {
            return Err(format!(
                "invalid package manager version in `{trimmed}` — expected `<name>@<version>`, such as `pnpm@9.15.0`"
            ));
        }
        return Ok(format!("{name}@{ver}"));
    }
    Ok(name)
}

pub(crate) async fn cmd_import(args: LiveRegisterArgs) -> Result<()> {
    mention_old_live_files();
    use statecraft_sync_core::live_source::init::{
        AliasEntry, BundleConfig, GenerateArgs, ManifestSource,
    };

    let client = signed_in_client()?;
    let (workspace_id, workspace_slug) =
        resolve_workspace_with_slug(&client, args.workspace.as_deref()).await?;

    let cwd = std::env::current_dir().context("resolving current directory")?;
    let repo_root = resolve_repo_root(args.repo_root, &cwd)?;
    // Two modes (issue #49): point at an existing `statecraft.yaml`
    // (`--manifest`), or generate one from the build flags. The manifest is
    // the single source of truth for the build either way; the sidecar just
    // points at it. `--manifest` and the build flags are mutually exclusive
    // — having both would mean two competing sources of truth in one call.
    let frame_was_passed = args.frame_component.is_some();
    let manifest_source = if let Some(manifest_rel) = args.manifest.clone() {
        let any_build_flag = args.entry.is_some()
            || args.framework.is_some()
            || args.frame_component.is_some()
            || args.frame_install.is_some()
            || args.tailwind.is_some()
            || args.css_engine.is_some()
            || args.panda_config.is_some()
            || !args.scss_shared.is_empty()
            || !args.scss_load_paths.is_empty()
            || args.install_cwd.is_some()
            || args.install_command.is_some()
            || args.package_manager.is_some()
            || args.skip_install
            || args.run_install_scripts
            || args.workspace_build_command.is_some()
            || args.unocss_config.is_some()
            || !args.aliases.is_empty()
            || !args.resolve_conditions.is_empty()
            || !args.tailwind_css.is_empty()
            || args.tailwind_config.is_some()
            || !args.css_engine_imports.is_empty()
            || !args.unocss_globals_css.is_empty()
            || !args.unocss_presets.is_empty()
            || !args.defines.is_empty();
        if any_build_flag {
            bail!(
                "--manifest is mutually exclusive with the build flags (--entry / --framework / \
                 --frame / --tailwind / --css-engine / --install-* / --alias / …). The manifest \
                 already carries all build config; drop the build flags, or omit --manifest to \
                 generate a statecraft.yaml from them instead."
            );
        }
        ManifestSource::Existing {
            manifest_path: absolutise_against_root(&repo_root, &manifest_rel),
        }
    } else {
        let entry_path = args.entry.clone().ok_or_else(|| {
            anyhow::anyhow!(
                "--entry is required (or pass --manifest <path> to register an existing \
                 statecraft.yaml)"
            )
        })?;
        let framework = resolve_framework(args.framework)?;
        // --vue-version only makes sense for Vue. Reject (don't silently
        // ignore) when paired with a React framework so a typo'd flag surfaces.
        if args.vue_version.is_some() && framework != "vue" {
            bail!(
                "--vue-version only applies to --framework vue (resolved framework: {framework})"
            );
        }
        // `--entry` / `--frame` are documented as repo-relative; resolve
        // them against `--repo-root` so the user can run from anywhere.
        let entry = absolutise_against_root(&repo_root, &entry_path);
        let frame_component = args
            .frame_component
            .as_deref()
            .map(|p| absolutise_against_root(&repo_root, p));
        let frame_install = args
            .frame_install
            .as_deref()
            .map(|p| absolutise_against_root(&repo_root, p));

        let install = collect_install_config(InstallPromptInputs {
            repo_root: &repo_root,
            install_cwd: args.install_cwd,
            install_command: args.install_command,
            package_manager: args.package_manager,
            skip_install: args.skip_install,
            run_install_scripts: args.run_install_scripts,
            workspace_build_command: args.workspace_build_command,
            non_interactive: args.non_interactive,
        })?;

        let tailwind = resolve_tailwind(
            &repo_root,
            args.tailwind,
            args.tailwind_css,
            args.tailwind_config,
            args.non_interactive,
        )?;

        let css_engine = resolve_css_engine(
            &repo_root,
            args.css_engine,
            args.panda_config,
            args.css_engine_imports.clone(),
            args.css_engine_imports_replace_defaults,
            &framework,
            args.non_interactive,
        )?;

        let bundle = BundleConfig {
            vue_version: args.vue_version.clone(),
            scss_shared: args
                .scss_shared
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect(),
            scss_load_paths: args
                .scss_load_paths
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect(),
            aliases: args
                .aliases
                .into_iter()
                .map(|(name, path)| AliasEntry { name, path })
                .collect(),
            resolve_conditions: args.resolve_conditions,
            tailwind_mode: tailwind.mode,
            tailwind_globals_css: tailwind.globals_css,
            tailwind_config: tailwind.config,
            css_engine: css_engine.id,
            panda_config: css_engine.panda_config,
            css_engine_imports: css_engine.imports,
            css_engine_imports_replace_defaults: css_engine.imports_replace_defaults,
            unocss_build_config: args
                .unocss_config
                .as_deref()
                .map(|p| p.to_string_lossy().into_owned()),
            unocss_build_globals_css: args
                .unocss_globals_css
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect(),
            unocss_build_presets: args.unocss_presets,
            defines: args
                .defines
                .into_iter()
                .map(|(key, value)| statecraft_sync_core::live_source::init::DefineEntry {
                    key,
                    value,
                })
                .collect(),
        };

        ManifestSource::Generate(GenerateArgs {
            entry,
            frame_component,
            frame_install,
            name: args.name,
            framework,
            bundler: None,
            bundler_config: None,
            install,
            bundle,
            manifest_out: args
                .manifest_out
                .as_deref()
                .map(|p| absolutise_against_root(&repo_root, p)),
            force_overwrite: args.force,
        })
    };

    let outcome = init_live(InitLiveArgs {
        client: &client,
        workspace_id: workspace_id.clone(),
        repo_root: repo_root.clone(),
        slug: args.slug,
        manifest: manifest_source,
    })
    .await?;
    let generated = outcome.generated_manifest;
    report_added(
        &client,
        &workspace_id,
        &workspace_slug,
        &outcome,
        AddReport {
            generated,
            frame_given: frame_was_passed,
            wait: args.wait,
            timeout: args.timeout,
            json: args.json,
        },
    )
    .await
}

/// How `report_added` reports a design system that was just added.
pub(crate) struct AddReport {
    /// The command wrote statecraft.yaml.
    pub(crate) generated: bool,
    /// The user named a frame file.
    pub(crate) frame_given: bool,
    pub(crate) wait: bool,
    pub(crate) timeout: Option<u64>,
    pub(crate) json: bool,
}

/// Print what happened after `design-system add` (or `live register`) and
/// what to do next. With `--wait`, wait for the first build and exit with its
/// code.
pub(crate) async fn report_added(
    client: &BackendHttpClient,
    workspace_id: &str,
    workspace_slug: &str,
    outcome: &statecraft_sync_core::live_source::init::InitLiveOutcome,
    report: AddReport,
) -> Result<()> {
    if report.json && !report.wait {
        println!(
            "{}",
            serde_json::json!({
                "slug": outcome.slug,
                "designSystemId": outcome.design_system_id,
                "workspace": workspace_slug,
                "workspaceId": workspace_id,
                "manifest": outcome.manifest_path,
                "wroteManifest": report.generated,
                "alreadyAdded": outcome.already_initialised,
            })
        );
        return Ok(());
    }
    let full_name = format!("{workspace_slug}/{}", outcome.slug);
    if report.generated {
        eprintln!("Wrote {}. Commit it to your repository.", outcome.manifest_path);
    }
    if outcome.already_initialised {
        eprintln!(
            "{full_name} was already added on this computer. It now uses {}.",
            outcome.manifest_path
        );
    } else {
        eprintln!("Added {full_name} from {}.", outcome.manifest_path);
    }

    if report.wait {
        let config = wait::WaitConfig::for_active_trigger(parse_timeout_flag(report.timeout));
        return run_live_status_wait(client, workspace_id, &outcome.slug, config, report.json).await;
    }

    let status_file = match statecraft_sync_core::settings::load_sync_folder() {
        Some(folder) => statecraft_sync_core::folder_links::find_workspace_folder(
            &folder,
            workspace_id,
            workspace_slug,
        )
            .join("_design-systems")
            .join("_status.md")
            .display()
            .to_string(),
        None => format!("<sync folder>/{workspace_slug}/_design-systems/_status.md"),
    };
    eprintln!();
    eprintln!("Next:");
    eprintln!(
        "  1. Make sure sync is running. The desktop app and `statecraft local start` run it. \
         Otherwise run `statecraft sync <folder>`."
    );
    eprintln!(
        "  2. Watch the first build with `statecraft design-system status {full_name} --wait`, \
         or read {status_file}."
    );
    eprintln!(
        "  3. When the build works, list the components to show in `scope:` and `components:` \
         in statecraft.yaml. `{}.exports.txt` next to it lists what the entry exports. \
         The editor's component list stays empty until you do this.",
        outcome.slug
    );
    eprintln!(
        "If the build has not started after 30 seconds, run `statecraft design-system rebuild {full_name}`."
    );
    if report.generated && !report.frame_given {
        eprintln!();
        eprintln!(
            "If your components need a theme provider, query client or router to render, \
             add `build.frame` to statecraft.yaml. It names a file whose default export wraps \
             `{{children}}` (React) or `<slot/>` (Vue) in those providers. Use it too if the \
             build reports `bundle has 0 KB CSS`: point it at a file that imports your CSS."
        );
    }
    Ok(())
}

/// Tell the user, once for each repo, that the old `<repo>/.statecraft/live.json`
/// is no longer used. The file is left in place for the user to delete.
pub(crate) fn mention_old_live_files() {
    match registry::old_files_to_mention() {
        Ok(files) => {
            for old in files {
                eprintln!("{}", registry::old_file_message(&old));
            }
        }
        Err(err) => tracing::debug!("checking for old live.json files: {err:#}"),
    }
}

pub(crate) async fn cmd_local_list(json: bool) -> Result<()> {
    mention_old_live_files();
    let entries = registry::read().context(REBUILD_LIST_READ)?;
    if entries.is_empty() {
        if json {
            println!("[]");
            return Ok(());
        }
        println!(
            "No design system rebuilds on this computer.\n\
             Add one with `statecraft design-system add <folder>`."
        );
        return Ok(());
    }

    // Show workspace slugs where the server can be reached. The list is
    // still useful offline, with workspace IDs in their place.
    let workspace_lookup: std::collections::HashMap<String, String> = match signed_in_client() {
        Ok(client) => client
            .list_my_workspaces()
            .await
            .map(|ws| ws.into_iter().map(|w| (w.id, w.slug)).collect())
            .unwrap_or_default(),
        Err(_) => Default::default(),
    };

    // The manifest path comes from the registry and the framework from the
    // manifest itself, so the list tells the user *what* is registered, not
    // just where. A missing manifest shows as `?` rather than aborting.
    fn read_facts(entry: &registry::RegistryEntry) -> (String, String) {
        let Some(manifest_path) = entry.manifest_path.clone() else {
            return ("?".into(), "(manifest not recorded)".into());
        };
        let framework = match statecraft_sync_core::live_source::manifest::load_manifest(
            &entry.repo_root.join(&manifest_path),
        ) {
            Ok(m) => m.build.framework.as_str().to_string(),
            Err(_) => "?".into(),
        };
        (framework, manifest_path)
    }

    if json {
        let rows: Vec<serde_json::Value> = entries
            .iter()
            .map(|entry| {
                let workspace = workspace_lookup
                    .get(&entry.workspace_id)
                    .cloned()
                    .unwrap_or_else(|| entry.workspace_id.clone());
                let manifest_known = entry.manifest_path.is_some();
                let (framework, manifest) = read_facts(entry);
                serde_json::json!({
                    "workspace": workspace,
                    "workspaceId": entry.workspace_id,
                    "slug": entry.slug,
                    "framework": if framework == "?" { None } else { Some(framework) },
                    "manifest": if manifest_known { Some(manifest) } else { None },
                    "repo": entry.repo_root.display().to_string(),
                    "repoMissing": !entry.repo_root.is_dir(),
                })
            })
            .collect();
        println!("{}", serde_json::Value::Array(rows));
        return Ok(());
    }

    let any_unknown_workspace = entries
        .iter()
        .any(|e| !workspace_lookup.contains_key(&e.workspace_id));
    if any_unknown_workspace && workspace_lookup.is_empty() {
        println!("(offline — workspace ids shown for unresolved entries)");
    }

    println!(
        "{:<24} {:<20} {:<6} {:<28} {}",
        "WORKSPACE", "SLUG", "FW", "MANIFEST", "FOLDER"
    );
    for entry in &entries {
        let workspace_label = workspace_lookup
            .get(&entry.workspace_id)
            .cloned()
            .unwrap_or_else(|| entry.workspace_id.clone());
        let (framework, entry_path) = read_facts(entry);
        let repo_status = if entry.repo_root.is_dir() {
            entry.repo_root.display().to_string()
        } else {
            format!("{} (missing)", entry.repo_root.display())
        };
        println!(
            "{:<24} {:<20} {:<6} {:<28} {}",
            workspace_label, entry.slug, framework, entry_path, repo_status
        );
    }
    Ok(())
}

pub(crate) async fn cmd_local_build(
    slug: String,
    workspace_hint: Option<String>,
    wait: bool,
    timeout_secs: Option<u64>,
    json: bool,
) -> Result<()> {
    let entries = registry::read().context(REBUILD_LIST_READ)?;
    let target_workspace_id =
        registry_workspace_filter(workspace_hint.as_deref(), &entries).await?;

    let matches: Vec<_> = entries
        .iter()
        .filter(|e| {
            e.slug == slug
                && target_workspace_id
                    .as_deref()
                    .map(|w| e.workspace_id == w)
                    .unwrap_or(true)
        })
        .cloned()
        .collect();

    if matches.is_empty() {
        anyhow::bail!(
            "No design system called `{}` rebuilds on this computer{}.\n\
             Run `statecraft design-system list --this-computer` to see the ones that do.",
            slug,
            workspace_hint
                .as_deref()
                .map(|w| format!(" in workspace `{w}`"))
                .unwrap_or_default(),
        );
    }
    if matches.len() > 1 {
        let workspaces: Vec<&str> = matches
            .iter()
            .map(|e| e.workspace_id.as_str())
            .collect();
        anyhow::bail!(
            "`{slug}` rebuilds on this computer in more than 1 workspace ({}). \
             Give it as `workspace/{slug}`.",
            workspaces.join(", "),
        );
    }
    let entry = matches.into_iter().next().unwrap();

    let entry_path = manual_trigger::touch_entry_for_slug(&entry.workspace_id, &entry.slug)?;
    if !json {
        println!(
            "Asked for a rebuild of `{}` by updating the date on {}.",
            entry.slug,
            entry_path.display(),
        );
        if !wait {
            println!(
                "  Add `--wait` to follow the build. If it does not start within a few \
                 seconds, sync may not be running. Open the desktop app, or run \
                 `statecraft local start` or `statecraft sync <folder>`."
            );
        }
    }
    if !wait {
        return Ok(());
    }

    // With `--wait`: poll until the daemon's next build reaches a
    // terminal state. The signed-in client is required for the
    // `getMetaBySlug` query — bail with a clear error if absent.
    let client = signed_in_client().context(
        "`--wait` needs a signed-in session — run `statecraft login` first",
    )?;
    let config = wait::WaitConfig::for_active_trigger(parse_timeout_flag(timeout_secs));
    run_live_status_wait(&client, &entry.workspace_id, &slug, config, json).await
}

/// Query a live design system's build status. With `--wait`,
/// block until the row reaches a terminal state. Without it, print a
/// one-shot snapshot of `lastBuild` (plus publishedBundle hint when
/// nothing has built yet).
pub(crate) async fn cmd_local_status(
    client: &BackendHttpClient,
    slug: String,
    workspace_hint: Option<String>,
    wait: bool,
    timeout_secs: Option<u64>,
    json: bool,
) -> Result<()> {
    // Workspace resolution: prefer the explicit hint, then fall back to
    // the per-machine registry, then to the user's accessible workspaces.
    let workspace_id = resolve_workspace_for_status(client, &slug, workspace_hint.as_deref())
        .await?;

    if !wait {
        // One-shot snapshot.
        let meta = client
            .get_design_system_meta_by_slug(&workspace_id, &slug)
            .await?;
        let Some(meta) = meta else {
            if json {
                println!("{}", serde_json::json!({ "slug": slug, "found": false }));
            } else {
                eprintln!(
                    "Design system `{slug}` not found in workspace `{workspace_id}`."
                );
            }
            std::process::exit(3);
        };
        if json {
            println!("{}", status_snapshot_json(&meta, &workspace_id));
        } else {
            print_status_snapshot(&meta);
            print!("{}", status_warnings_text(&meta));
        }
        return Ok(());
    }

    let config = wait::WaitConfig::for_passive_status(parse_timeout_flag(timeout_secs));
    run_live_status_wait(client, &workspace_id, &slug, config, json).await
}

/// The error context when the list of design systems that rebuild on this
/// computer cannot be read.
pub(crate) const REBUILD_LIST_READ: &str = "Could not read the list of design systems that rebuild on this computer";

/// The progress line while `--wait` waits for sync to start a build.
pub(crate) const WAITING_FOR_SYNC_LINE: &str = "→ waiting for sync on this computer to start the build…";

/// The progress line while sync on this computer is still starting up.
/// `phase` is what it is doing, such as "starting up".
pub(crate) fn sync_starting_line(phase: &str) -> String {
    format!("→ sync on this computer is not ready yet ({phase}). Still waiting…")
}

/// Translate the `--timeout <n>` flag to a `Duration` per the contract
/// in [`wait::WaitConfig`]: `Some(0)` → no timeout, `Some(n)` → that many
/// seconds, `None` → fall back to the WaitConfig default.
pub(crate) fn parse_timeout_flag(secs: Option<u64>) -> Option<std::time::Duration> {
    match secs {
        None => None,
        Some(0) => Some(std::time::Duration::from_secs(60 * 60 * 24 * 365)), // ~1 year — effectively "forever"
        Some(n) => Some(std::time::Duration::from_secs(n)),
    }
}

pub(crate) async fn resolve_workspace_for_status(
    client: &BackendHttpClient,
    slug: &str,
    workspace_hint: Option<&str>,
) -> Result<String> {
    // First: try the per-machine registry. If we registered the slug
    // locally (via `statecraft import`), this is fast + offline.
    let registry_entries = registry::read().unwrap_or_default();
    if let Some(hint) = workspace_hint {
        if registry_entries.iter().any(|e| e.workspace_id == hint) {
            return Ok(hint.to_string());
        }
        // Not a workspace ID on this computer: resolve it as a slug, and fail
        // when it is not one of the user's workspaces.
        let workspaces = client.list_my_workspaces().await?;
        return status_workspace_id(&workspaces, hint);
    }
    // No hint: try registry first.
    let matches: Vec<_> = registry_entries.iter().filter(|e| e.slug == slug).collect();
    if matches.len() == 1 {
        return Ok(matches[0].workspace_id.clone());
    }
    if matches.len() > 1 {
        return Err(NotFound(format!(
            "`{slug}` rebuilds on this computer in more than 1 workspace. \
             Give it as `workspace/{slug}`."
        ))
        .into());
    }
    // Not in registry — walk accessible workspaces and try to find a row.
    let workspaces = client.list_my_workspaces().await?;
    let mut hits = Vec::new();
    for ws in workspaces {
        if client
            .get_design_system_meta_by_slug(&ws.id, slug)
            .await?
            .is_some()
        {
            hits.push(ws);
        }
    }
    match hits.len() {
        0 => {
            eprintln!(
                "Design system `{slug}` not found in any workspace you can access."
            );
            std::process::exit(3);
        }
        1 => Ok(hits.into_iter().next().unwrap().id),
        _ => {
            let names: Vec<String> = hits.iter().map(|w| w.slug.clone()).collect();
            Err(NotFound(format!(
                "`{slug}` is in more than 1 workspace ({}). \
                 Give it as `workspace/{slug}`.",
                names.join(", ")
            ))
            .into())
        }
    }
}

/// The build log at `log_path` on this computer, or `None` when it is not
/// here. The server stores the path with `~` for the home folder of the
/// computer that ran the build, which may be another member's.
pub(crate) fn log_on_this_computer(log_path: &str, home: Option<&std::path::Path>) -> Option<std::path::PathBuf> {
    let path = match (log_path.strip_prefix("~/"), home) {
        (Some(rest), Some(home)) => home.join(rest),
        (Some(_), None) => return None,
        (None, _) => std::path::PathBuf::from(log_path),
    };
    path.is_file().then_some(path)
}

/// The `--json` output of `design-system status` without `--wait`.
pub(crate) fn status_snapshot_json(
    meta: &statecraft_sync_core::backend_client::DesignSystemMetaSlim,
    workspace_id: &str,
) -> serde_json::Value {
    serde_json::json!({
        "slug": meta.slug,
        "designSystemId": meta.id,
        "workspaceId": workspace_id,
        "lastBuild": meta.last_build,
        "publishedAt": meta.published_at,
        "publisherKind": meta.publisher_kind,
        "warnings": meta.warnings,
    })
}

/// The warnings from the design system's last check, 1 line each, for the
/// text output of `design-system status`.
pub(crate) fn status_warnings_text(meta: &statecraft_sync_core::backend_client::DesignSystemMetaSlim) -> String {
    meta.warnings.iter().map(|w| format!("  Warning: {}\n", w.message)).collect()
}

pub(crate) fn print_status_snapshot(meta: &statecraft_sync_core::backend_client::DesignSystemMetaSlim) {
    match &meta.last_build {
        None => {
            println!("`{}`: no build observed yet.", meta.slug);
            if let Some(ts) = meta.published_at {
                println!(
                    "  Last publish (pre-lastBuild): {} by {}",
                    format_age_ms(now_ms() - ts),
                    meta.publisher_kind.as_deref().unwrap_or("desktop"),
                );
            }
        }
        Some(lb) => match lb.status.as_str() {
            "ok" => {
                println!(
                    "`{}`: ok (phase `{}`, completed {}).",
                    meta.slug,
                    lb.phase,
                    format_age_ms(now_ms() - lb.completed_at_ms.unwrap_or(lb.started_at_ms)),
                );
            }
            "failed" => {
                println!("`{}`: failed.", meta.slug);
                if let Some(err) = &lb.error {
                    println!("  {}", err.title);
                    for line in err.detail.lines().take(3) {
                        println!("    {line}");
                    }
                    if let Some(sug) = &err.suggestion {
                        println!("  suggestion: {sug}");
                    }
                    if let Some(log) = &err.log_path {
                        let home = directories::BaseDirs::new().map(|b| b.home_dir().to_path_buf());
                        match log_on_this_computer(log, home.as_deref()) {
                            Some(path) => println!("  log: {}", path.display()),
                            None => println!("  log: on the computer that ran the build"),
                        }
                    }
                }
            }
            "building" => {
                println!(
                    "`{}`: building (phase `{}`, started {}).",
                    meta.slug,
                    lb.phase,
                    format_age_ms(now_ms() - lb.started_at_ms),
                );
            }
            other => {
                println!("`{}`: status `{other}` (phase `{}`).", meta.slug, lb.phase);
            }
        },
    }
}

pub(crate) fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// Shared wait runner. Polls until terminal, streams phase transitions
/// to stderr on TTY (non-JSON mode), emits the structured result on
/// stdout when `json` is set, and finally `process::exit`s with the
/// appropriate code (0 / 1 / 4 / 124 / 3).
pub(crate) async fn run_live_status_wait(
    client: &BackendHttpClient,
    workspace_id: &str,
    slug: &str,
    config: wait::WaitConfig,
    json: bool,
) -> Result<()> {
    let workspace_id_owned = workspace_id.to_string();
    let slug_owned = slug.to_string();
    let stream_to_stderr = !json && is_tty();
    let start = std::time::Instant::now();

    let outcome = wait::wait_for_live_build(
        client,
        workspace_id,
        slug,
        config,
        |event| {
            if !stream_to_stderr {
                return;
            }
            match event {
                wait::WaitEvent::WaitingForDaemon => {
                    eprintln!("{WAITING_FOR_SYNC_LINE}");
                }
                wait::WaitEvent::DaemonStarting(phase) => {
                    eprintln!("{}", sync_starting_line(&phase));
                }
                wait::WaitEvent::Phase(p) => {
                    eprintln!("→ {p}");
                }
                wait::WaitEvent::TerminalOk(lb) => {
                    let dur = lb
                        .completed_at_ms
                        .map(|c| (c - lb.started_at_ms) / 1000.0)
                        .unwrap_or(0.0);
                    eprintln!("✓ ok ({:.1}s)", dur);
                }
                wait::WaitEvent::TerminalFailed(lb) => {
                    let title = lb
                        .error
                        .as_ref()
                        .map(|e| e.title.as_str())
                        .unwrap_or("build failed");
                    eprintln!("✗ failed: {title}");
                }
                wait::WaitEvent::ForeignPublish => {
                    eprintln!(
                        "⚠  Someone else published this design system. Sync on this computer may not have rebuilt it."
                    );
                }
            }
        },
    )
    .await?;

    // Emit JSON / human output + exit code.
    match &outcome {
        wait::LiveBuildOutcome::Ok(lb) => {
            if json {
                emit_terminal_json(&workspace_id_owned, &slug_owned, Some(lb), "ok");
            } else if !stream_to_stderr {
                // Off-TTY non-JSON: stream-to-stderr was suppressed
                // above, so the TerminalOk callback never printed.
                // Stamp one summary line so scripts have something to
                // show users besides the exit code.
                let dur = lb
                    .completed_at_ms
                    .map(|c| (c - lb.started_at_ms) / 1000.0)
                    .unwrap_or(0.0);
                println!("`{}`: ok ({:.1}s).", slug_owned, dur);
            }
            std::process::exit(0);
        }
        wait::LiveBuildOutcome::Failed(lb) => {
            if json {
                emit_terminal_json(&workspace_id_owned, &slug_owned, Some(lb), "failed");
            } else if !stream_to_stderr {
                // Off-TTY non-JSON: stream-to-stderr was suppressed
                // above. Print a final human-readable line to stdout.
                println!("`{}`: failed.", slug_owned);
                if let Some(err) = &lb.error {
                    println!("  {}", err.title);
                    if let Some(sug) = &err.suggestion {
                        println!("  suggestion: {sug}");
                    }
                }
            }
            std::process::exit(1);
        }
        wait::LiveBuildOutcome::ForeignPublish {
            published_at,
            publisher_kind,
        } => {
            if json {
                let payload = serde_json::json!({
                    "slug": slug_owned,
                    "workspaceId": workspace_id_owned,
                    "outcome": "foreign-publish",
                    "publishedAt": published_at,
                    "publisherKind": publisher_kind,
                });
                println!("{}", payload);
            } else {
                eprintln!(
                    "`{}` was published by `{}` while this command waited. \
                     Sync on this computer may not have rebuilt it. Exit code 4.",
                    slug_owned,
                    publisher_kind.as_deref().unwrap_or("another publisher"),
                );
            }
            std::process::exit(4);
        }
        wait::LiveBuildOutcome::Timeout => {
            let secs = start.elapsed().as_secs();
            if json {
                let payload = serde_json::json!({
                    "slug": slug_owned,
                    "workspaceId": workspace_id_owned,
                    "outcome": "timeout",
                    "elapsedSecs": secs,
                });
                println!("{}", payload);
            } else {
                eprintln!("Timed out after {secs}s waiting for the build of `{}` to end.", slug_owned);
            }
            std::process::exit(124);
        }
        wait::LiveBuildOutcome::WaitingForDaemonTimeout => {
            let secs = start.elapsed().as_secs();
            if json {
                let payload = serde_json::json!({
                    "slug": slug_owned,
                    "workspaceId": workspace_id_owned,
                    "outcome": "no-daemon",
                    "elapsedSecs": secs,
                });
                println!("{}", payload);
            } else {
                eprintln!(
                    "Timed out after {secs}s — no build started for `{}`.\n\
                     Check sync with `statecraft sync status`. Sync that has \
                     just started writes out projects before it runs builds. \
                     `--timeout 0` waits with no limit.",
                    slug_owned,
                );
            }
            std::process::exit(124);
        }
        wait::LiveBuildOutcome::NotFound => {
            if json {
                println!(
                    "{}",
                    serde_json::json!({
                        "slug": slug_owned,
                        "workspaceId": workspace_id_owned,
                        "outcome": "not-found",
                    })
                );
            } else {
                eprintln!("Design system `{}` not found.", slug_owned);
            }
            std::process::exit(3);
        }
    }
}

pub(crate) fn emit_terminal_json(
    workspace_id: &str,
    slug: &str,
    last_build: Option<&statecraft_sync_core::backend_client::LastBuild>,
    outcome_label: &str,
) {
    let payload = serde_json::json!({
        "slug": slug,
        "workspaceId": workspace_id,
        "outcome": outcome_label,
        "lastBuild": last_build,
    });
    println!("{}", payload);
}

/// The workspace ID that `rebuild` and `stop-building` limit their match to.
///
/// With no workspace named, returns `None` and every workspace on this
/// computer is searched. A named workspace must resolve to an ID, or the
/// command fails: matching every workspace would act on the wrong one.
pub(crate) async fn registry_workspace_filter(
    hint: Option<&str>,
    entries: &[registry::RegistryEntry],
) -> Result<Option<String>> {
    let Some(hint) = hint.map(str::trim).filter(|h| !h.is_empty()) else {
        return Ok(None);
    };
    // A workspace ID this computer already rebuilds for needs no lookup.
    if entries.iter().any(|e| e.workspace_id == hint) {
        return Ok(Some(hint.to_string()));
    }
    let workspaces = match signed_in_client() {
        Ok(client) => match client.list_my_workspaces().await {
            Ok(ws) => WorkspaceLookup::Found(ws),
            Err(err) => WorkspaceLookup::Failed(format!("{err:#}")),
        },
        Err(_) => WorkspaceLookup::SignedOut,
    };
    resolve_registry_workspace(hint, entries, &workspaces).map(Some)
}

/// The user's workspaces, or why they could not be listed.
pub(crate) enum WorkspaceLookup {
    Found(Vec<WorkspaceSummary>),
    SignedOut,
    Failed(String),
}

/// Resolve a named workspace (slug or ID) to the ID stored on this computer.
/// Fails when it cannot be resolved. It never falls back to every workspace.
pub(crate) fn resolve_registry_workspace(
    hint: &str,
    entries: &[registry::RegistryEntry],
    workspaces: &WorkspaceLookup,
) -> Result<String> {
    if entries.iter().any(|e| e.workspace_id == hint) {
        return Ok(hint.to_string());
    }
    const SEE_IDS: &str =
        "Run `statecraft design-system list --this-computer` to see the workspace IDs on this computer.";
    match workspaces {
        WorkspaceLookup::Found(ws) => Ok(find_workspace(ws, hint)?.id.clone()),
        WorkspaceLookup::SignedOut => anyhow::bail!(
            "Cannot check workspace `{hint}` because you are not signed in. \
             Sign in with `statecraft login`, or give the workspace ID in its place. {SEE_IDS}"
        ),
        WorkspaceLookup::Failed(reason) => anyhow::bail!(
            "Cannot check workspace `{hint}` because your workspaces could not be listed: {reason}\n\
             Try again, or give the workspace ID in its place. {SEE_IDS}"
        ),
    }
}

pub(crate) async fn cmd_local_rm(
    slug: String,
    workspace_hint: Option<String>,
) -> Result<()> {
    let entries = registry::read().context(REBUILD_LIST_READ)?;
    let target_workspace_id =
        registry_workspace_filter(workspace_hint.as_deref(), &entries).await?;

    let matches: Vec<_> = entries
        .iter()
        .filter(|e| {
            e.slug == slug
                && target_workspace_id
                    .as_deref()
                    .map(|w| e.workspace_id == w)
                    .unwrap_or(true)
        })
        .cloned()
        .collect();

    if matches.is_empty() {
        anyhow::bail!(
            "No design system called `{}` rebuilds on this computer{}.\n\
             Run `statecraft design-system list --this-computer` to see the ones that do.",
            slug,
            workspace_hint
                .as_deref()
                .map(|w| format!(" in workspace `{w}`"))
                .unwrap_or_default(),
        );
    }
    if matches.len() > 1 {
        let workspaces: Vec<&str> = matches
            .iter()
            .map(|e| e.workspace_id.as_str())
            .collect();
        anyhow::bail!(
            "`{slug}` rebuilds on this computer in more than 1 workspace ({}). \
             Give it as `workspace/{slug}`.",
            workspaces.join(", "),
        );
    }
    let entry = matches.into_iter().next().unwrap();

    let removed = registry::remove(&entry.workspace_id, &entry.slug)?;
    if !removed {
        // Race: another caller already removed it between our list + remove.
        anyhow::bail!(
            "`{}` stopped rebuilding on this computer while this command ran. Nothing more to do.",
            entry.slug
        );
    }
    println!("This computer no longer rebuilds `{}`.", entry.slug);

    use statecraft_sync_core::importer::dev_server::{stop_for_removed_source, RemovedSourceStop};
    match stop_for_removed_source(&entry.workspace_id, &entry.slug).await {
        Ok(RemovedSourceStop::NotRunning) => {}
        Ok(RemovedSourceStop::StoppedByDaemon) => println!("Sync stopped its dev server."),
        Ok(RemovedSourceStop::StoppedFromRecord) => println!("Stopped its dev server."),
        Err(err) => eprintln!("Warning: {err:#}"),
    }
    clear_personal_dev_server_when_no_daemon(&entry.workspace_id, &entry.slug).await;

    println!();
    println!(
        "The design system `{}` stays on the server, and others can still use it. \
         To delete it for everyone, run `statecraft design-system rm`.",
        entry.slug,
    );
    Ok(())
}

