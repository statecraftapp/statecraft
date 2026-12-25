use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use clap::Args;
use statecraft_sync_core::backend_client::{
    BackendHttpClient, DesignSystemRow, WorkspaceSummary,
};
use statecraft_sync_core::live_source::{
    init::{init_live, InitLiveArgs, InstallConfig},
    manage, registry,
};

use super::*;
use crate::cli::*;

pub(crate) struct DsCreateArgs {
    pub(crate) workspace: Option<String>,
    pub(crate) name: String,
    pub(crate) framework: Option<String>,
    pub(crate) from: DsTemplateArg,
    pub(crate) package: Option<String>,
    pub(crate) version: Option<String>,
    pub(crate) stylesheet: Option<String>,
    pub(crate) components: Vec<String>,
}

pub(crate) async fn cmd_design_system_create(args: DsCreateArgs) -> Result<()> {
    use statecraft_sync_core::design_system_templates as tmpl;

    let trimmed_name = args.name.trim();
    if trimmed_name.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }

    // Resolve --framework before any I/O so the off-TTY error fires fast.
    // Same helper used by `import`; see `resolve_framework` below.
    let framework = resolve_framework(args.framework)?;

    // Per-template flag validation up-front so the bad-flag error fires
    // before we sign in or hit the network.
    let yaml = match args.from {
        DsTemplateArg::None => {
            ensure_unset("--package", &args.package)?;
            ensure_unset("--version", &args.version)?;
            ensure_unset("--stylesheet", &args.stylesheet)?;
            if !args.components.is_empty() {
                anyhow::bail!("--component is only valid with --from css");
            }
            tmpl::none_template(trimmed_name, &framework)
        }
        DsTemplateArg::Npm => {
            let package = require_flag("--package", &args.package, "for --from npm")?;
            let version = require_flag("--version", &args.version, "for --from npm")?;
            ensure_unset("--stylesheet", &args.stylesheet)?;
            if !args.components.is_empty() {
                anyhow::bail!("--component is only valid with --from css");
            }
            tmpl::npm_template(package.trim(), version.trim(), trimmed_name, &framework)
        }
        DsTemplateArg::Css => {
            let stylesheet =
                require_flag("--stylesheet", &args.stylesheet, "for --from css")?;
            ensure_unset("--package", &args.package)?;
            ensure_unset("--version", &args.version)?;
            tmpl::css_template(stylesheet.trim(), &args.components, trimmed_name, &framework)
        }
    };

    let client = signed_in_client()?;
    let ws = resolve_workspace_for_create(&client, args.workspace.as_deref()).await?;
    // Only send framework to Backend when it isn't the implicit React
    // default — matches the pattern used by init-live (see
    // `daemon/core/src/live_source/init.rs` `framework_for_backend`).
    let framework_for_backend = if framework == "react" { None } else { Some(framework.as_str()) };
    // `design-system create` has no `--slug` flag — the slug is always derived
    // from the name server-side, so pass `None`. (Only `init-live`, which does
    // take `--slug`, pins an explicit slug — see init.rs.)
    let created = client
        // No folder label: `design-system create` makes a stub targeting an npm
        // package, ESM URL or CSS framework, with no local repo behind it.
        // That is what distinguishes it from `import` (live).
        .create_design_system(&ws.id, trimmed_name, &yaml, framework_for_backend, None, None)
        .await?;
    println!(
        "Created design system '{}' in workspace '{}' (slug: {}/{}, id: {}).",
        trimmed_name, ws.slug, ws.slug, created.slug, created.id
    );
    Ok(())
}

pub(crate) fn require_flag<'a>(
    flag: &str,
    value: &'a Option<String>,
    context: &str,
) -> Result<&'a str> {
    match value.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => Ok(s),
        None => anyhow::bail!("{flag} is required {context}"),
    }
}

pub(crate) fn ensure_unset(flag: &str, value: &Option<String>) -> Result<()> {
    if value.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_some() {
        anyhow::bail!("{flag} is not valid for the chosen --from template");
    }
    Ok(())
}

// -----------------------------------------------------------------------------
// Component editing (issue #164, decision 5)
// -----------------------------------------------------------------------------

/// `design-system connect` — record where a design system's source lives.
///
/// The folder arm writes both halves, and the order matters. Validate locally
/// first so a mistyped path costs nothing, then the server (the gate component
/// editing reads), then this machine's registry (what actually serves the
/// files). A row that says a source exists while no machine knows where it is
/// fails later with `folder_connect_failed`, by which point the cause is no
/// longer visible, so a failed local write is reported loudly rather than as
/// success.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn cmd_design_system_connect(
    ds_ref: &str,
    folder: Option<PathBuf>,
    repo: Option<&str>,
    host: Option<&str>,
    git_ref: Option<&str>,
    manifest: Option<&str>,
) -> Result<()> {
    validate_host(host)?;
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;

    match (folder, repo) {
        (Some(path), None) => {
            let root = path
                .canonicalize()
                .with_context(|| format!("--folder {} could not be read", path.display()))?;
            if !root.is_dir() {
                bail!("--folder {} is not a directory.", root.display());
            }
            let manifest_path = manifest.unwrap_or("").trim().to_string();
            if !manifest_path.is_empty()
                && !statecraft_sync_core::folder_sources::manifest_exists(&root, &manifest_path)
            {
                bail!(
                    "Couldn't find {manifest_path} in {} — is that the right checkout?",
                    root.display()
                );
            }
            // A label rather than the path: the server records a display name
            // so a teammate can see that it is folder-backed without learning
            // anything about this machine's filesystem.
            let label = root
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "folder".to_string());

            client
                .connect_repo_source(
                    &ds.workspace_id,
                    &ds.id,
                    serde_json::json!({ "kind": "folder", "label": label }),
                )
                .await?;

            statecraft_sync_core::folder_sources::upsert(
                statecraft_sync_core::folder_sources::FolderSourceEntry {
                    workspace_id: ds.workspace_id.clone(),
                    design_system_id: ds.id.clone(),
                    root: root.clone(),
                    manifest_path,
                    label: label.clone(),
                    recorded_at: std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_millis() as i64)
                        .unwrap_or(0),
                },
            )
            .with_context(|| {
                format!(
                    "The server now records that '{}/{}' has a folder source, but writing this \
                     machine's binding failed — component editing will fail to connect until \
                     you re-run this command.",
                    ws_slug, ds.slug
                )
            })?;

            println!(
                "Connected '{}/{}' to {} (label: {}).",
                ws_slug,
                ds.slug,
                root.display(),
                label
            );
            println!("  Its components can now be edited: statecraft component list {ws_slug}/{}", ds.slug);
        }
        (None, Some(spec)) => {
            let spec = spec.trim();
            validate_repo_spec(spec, host)?;
            // Issue #207: `--host` picks the credential-holding arm. Without it
            // this is the GitHub App path, unchanged.
            let mut source = match host {
                Some(h) => serde_json::json!({ "kind": "git", "host": h, "repoPath": spec }),
                None => serde_json::json!({ "kind": "github", "repo": spec }),
            };
            if let Some(r) = git_ref.map(str::trim).filter(|r| !r.is_empty()) {
                source
                    .as_object_mut()
                    .expect("source is an object")
                    .insert("ref".to_string(), serde_json::json!(r));
            }
            client
                .connect_repo_source(&ds.workspace_id, &ds.id, source)
                .await?;
            let where_ = host.unwrap_or("github.com");
            println!("Connected '{}/{}' to {where_}/{spec}.", ws_slug, ds.slug);
            println!("  Its components can now be edited: statecraft component list {ws_slug}/{}", ds.slug);
        }
        (Some(_), Some(_)) => unreachable!("clap enforces --folder and --repo are exclusive"),
        (None, None) => bail!(
            "Pass either --folder <path> (a checkout on this machine) or --repo <path> \
             (a repository; add --host for a non-GitHub one) to say where '{}/{}'s components live.",
            ws_slug,
            ds.slug
        ),
    }
    Ok(())
}


pub(crate) async fn cmd_design_system_list(workspace_ref: Option<&str>, json: bool) -> Result<()> {
    let client = signed_in_client()?;

    // Build a (workspace_slug, ds_row) pairing so we can show the natural
    // <ws>/<ds> ref. listForWorkspace returns DS rows but no workspace
    // slug, so we resolve workspaces explicitly first.
    let workspaces = if let Some(hint) = workspace_ref {
        let ws = resolve_workspace_summary(&client, hint).await?;
        vec![ws]
    } else {
        client.list_my_workspaces().await?
    };

    if workspaces.is_empty() {
        if json {
            println!("[]");
        } else {
            println!("No workspaces found.");
        }
        return Ok(());
    }

    let mut entries: Vec<(String, DesignSystemRow)> = Vec::new();
    for ws in &workspaces {
        let rows = client
            .list_design_systems_for_workspace(&ws.id)
            .await
            .unwrap_or_default();
        for r in rows {
            entries.push((ws.slug.clone(), r));
        }
    }

    entries.sort_by(|(a_ws, a), (b_ws, b)| a_ws.cmp(b_ws).then(a.slug.cmp(&b.slug)));

    if json {
        let rows: Vec<serde_json::Value> = entries
            .iter()
            .map(|(ws_slug, ds)| {
                serde_json::json!({
                    "ref": format!("{}/{}", ws_slug, ds.slug),
                    "id": ds.id,
                    "workspace": ws_slug,
                    "slug": ds.slug,
                    "name": ds.name,
                })
            })
            .collect();
        println!("{}", serde_json::Value::Array(rows));
        return Ok(());
    }

    if entries.is_empty() {
        println!(
            "No design systems found. Add one with `statecraft design-system add <folder>`, \
             `statecraft design-system import` or `statecraft design-system create`."
        );
        return Ok(());
    }
    let max_ref = entries
        .iter()
        .map(|(ws, ds)| ws.len() + 1 + ds.slug.len())
        .max()
        .unwrap_or(20);
    let max_name = entries
        .iter()
        .map(|(_, ds)| ds.name.len())
        .max()
        .unwrap_or(20);
    for (ws_slug, ds) in &entries {
        let r#ref = format!("{}/{}", ws_slug, ds.slug);
        let kind = ds
            .builtin_key
            .as_deref()
            .map(|k| format!("(builtin: {k})"))
            .unwrap_or_default();
        println!(
            "{:<width_ref$}  {:<width_name$}  {}",
            r#ref,
            ds.name,
            kind,
            width_ref = max_ref,
            width_name = max_name,
        );
    }
    Ok(())
}

/// Resolve a design-system reference: an ID, `<workspace>/<name>`, or a bare
/// name when the user belongs to exactly 1 workspace (see
/// [`parse_workspace_ref`]). Returns `(workspace_slug, ds_row)` so the caller
/// can show the full name in confirmations.
pub(crate) async fn resolve_design_system(
    client: &BackendHttpClient,
    hint: &str,
) -> Result<(String, DesignSystemRow)> {
    let name = match parse_workspace_ref(hint) {
        WorkspaceRef::Full { workspace, .. } => {
            let ws = resolve_workspace_summary(client, workspace).await?;
            let row = resolve_design_system_row(client, &ws.id, hint).await?;
            return Ok((ws.slug, row));
        }
        WorkspaceRef::Bare(name) => name,
    };

    let workspaces = client.list_my_workspaces().await?;
    // An ID first. The server refuses a name as an ID, so any error falls
    // through to the name.
    if let Ok(row) = client.get_design_system_by_id(name).await {
        let ws_slug = workspaces
            .iter()
            .find(|w| w.id == row.workspace_id)
            .map(|w| w.slug.clone())
            .unwrap_or_else(|| "workspace".to_string());
        return Ok((ws_slug, row));
    }
    if let Some(ws) = sole_workspace(&workspaces) {
        let row = resolve_design_system_row(client, &ws.id, name).await?;
        return Ok((ws.slug.clone(), row));
    }
    let full_names = design_system_full_names(client, &workspaces, name).await;
    Err(bare_name_error(
        "design system",
        name,
        workspaces.len(),
        &full_names,
        "statecraft design-system list",
    ))
}

/// `workspace/name` for every workspace that has a design system called
/// `name`. Only for error messages, so a workspace that cannot be read is
/// left out.
pub(crate) async fn design_system_full_names(
    client: &BackendHttpClient,
    workspaces: &[WorkspaceSummary],
    name: &str,
) -> Vec<String> {
    let mut out = Vec::new();
    for ws in workspaces {
        let rows = client
            .list_design_systems_for_workspace(&ws.id)
            .await
            .unwrap_or_default();
        if rows.iter().any(|r| r.slug == name) {
            out.push(format!("{}/{}", ws.slug, name));
        }
    }
    out
}

pub(crate) async fn cmd_design_system_rename(ds_ref: &str, new_name: &str) -> Result<()> {
    let trimmed = new_name.trim();
    if trimmed.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;
    client.update_design_system(&ds.id, Some(trimmed), None).await?;
    println!(
        "Renamed design system '{}' → '{}' (in workspace '{}').",
        ds.name, trimmed, ws_slug
    );
    Ok(())
}

pub(crate) async fn cmd_design_system_rm(ds_ref: &str, yes: bool) -> Result<()> {
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;

    let prompt = format!(
        "Delete design system '{}' (slug: {}/{})? This cannot be undone. Projects \
         using this DS will block deletion.",
        ds.name, ws_slug, ds.slug
    );
    if !confirm_destructive(&prompt, yes)? {
        println!("Aborted. Design system not deleted.");
        std::process::exit(1);
    }

    client.delete_design_system(&ds.id).await?;
    println!("Deleted design system {}/{}.", ws_slug, ds.slug);
    println!(
        "Sync removes {}/_design-systems/{}.yaml from your sync folder the next time it runs.",
        ws_slug, ds.slug
    );

    // If this DS was a registered live source, tear down its
    // per-machine registry entry too. Deleting only the Backend
    // row leaves the registration orphaned, which caused the slug divergence on
    // a later re-import (#183 Bug C). Most design systems are not live sources,
    // so a missing registry entry is a harmless no-op; `unregister_live` is
    // called only when an entry matches, since it errors on no-match.
    let is_live_source = registry::for_workspace(&ds.workspace_id)
        .map(|entries| entries.iter().any(|e| e.slug == ds.slug))
        .unwrap_or(false);
    if is_live_source {
        match manage::unregister_live(&ds.workspace_id, &ds.slug) {
            Ok(_) => {
                println!("Removed live-source registration for {}/{}.", ws_slug, ds.slug);
            }
            Err(err) => {
                // Raced with another caller, or a corrupt registry — non-fatal;
                // the Backend row is already gone, so don't fail the command.
                eprintln!(
                    "Note: live-source teardown for {}/{} did not complete: {err:#}",
                    ws_slug, ds.slug,
                );
            }
        }
    }
    Ok(())
}

pub(crate) struct InstallPromptInputs<'a> {
    pub(crate) repo_root: &'a Path,
    pub(crate) install_cwd: Option<String>,
    pub(crate) install_command: Option<String>,
    pub(crate) package_manager: Option<String>,
    pub(crate) skip_install: bool,
    pub(crate) run_install_scripts: bool,
    pub(crate) workspace_build_command: Option<String>,
    pub(crate) non_interactive: bool,
}

/// Build an [`InstallConfig`] from CLI flags, optionally prompting for
/// missing fields when stdin is a TTY (and the user didn't pass
/// `--non-interactive`). Per the "ask, don't detect" memo we never walk
/// the filesystem looking for a workspace root or guess at the user's
/// intent — every prompt's default is just "today's behaviour", which the
/// user explicitly confirms or overrides.
///
/// In non-interactive mode (no TTY, or `--non-interactive`) the function
/// returns whatever the flags supply (or all-defaults when nothing is
/// passed) so existing scripted callers behave exactly as before.
pub(crate) fn collect_install_config(inputs: InstallPromptInputs<'_>) -> Result<InstallConfig> {
    use dialoguer::{theme::ColorfulTheme, Confirm, Input};
    use std::io::IsTerminal;

    let any_flag_supplied = inputs.install_cwd.is_some()
        || inputs.install_command.is_some()
        || inputs.package_manager.is_some()
        || inputs.skip_install
        || inputs.workspace_build_command.is_some();

    let interactive =
        !inputs.non_interactive && std::io::stdin().is_terminal() && !any_flag_supplied;

    if !interactive {
        // Either non-interactive mode, no TTY, or the user already supplied
        // some flags (in which case we skip prompts to avoid blocking on
        // stdin in scripts). Whatever they passed is what they get.
        if inputs.install_command.is_some()
            && (inputs.package_manager.is_some() || inputs.skip_install)
        {
            eprintln!(
                "  ⚠  --install-command was supplied; --package-manager and --skip-install \
                 will be ignored at build time."
            );
        }
        // The package manager comes from --package-manager or the
        // `packageManager` field in package.json. Nothing else is read, and
        // there is no default. When neither names one, say what to add: a
        // build that installs fails until one is set.
        let package_manager = inputs.package_manager.clone();
        if package_manager.is_none() && inputs.install_command.is_none() && !inputs.skip_install {
            let probe = match inputs.install_cwd.as_deref() {
                Some(rel) => inputs.repo_root.join(rel),
                None => inputs.repo_root.to_path_buf(),
            };
            if package_json_package_manager(&probe).is_none() {
                eprintln!(
                    "  Statecraft does not know which package manager {} uses. {} \
                     You can also pass --package-manager.",
                    probe.display(),
                    statecraft_sync_core::importer::bundler::PACKAGE_MANAGER_MISSING_FIX,
                );
            }
        }
        return Ok(InstallConfig {
            install_cwd: inputs.install_cwd,
            install_command: inputs.install_command,
            package_manager,
            skip_install: inputs.skip_install,
            run_install_scripts: inputs.run_install_scripts,
            workspace_build_command: inputs.workspace_build_command,
        });
    }

    println!();
    println!(
        "Statecraft will run dependency install in your repo before bundling. Configure that:"
    );
    println!(
        "  (Enter accepts the shown default. Press ctrl-c to abort and re-run with flags.)"
    );

    // 1. Where to run install from.
    let cwd_default = ".".to_string();
    let install_cwd_str: String = Input::with_theme(&ColorfulTheme::default())
        .with_prompt(format!(
            "Where to run install from (relative to {})",
            inputs.repo_root.display()
        ))
        .default(cwd_default.clone())
        .allow_empty(true)
        .interact_text()
        .context("reading install cwd")?;
    let install_cwd = if install_cwd_str.trim().is_empty()
        || install_cwd_str.trim() == "."
        || install_cwd_str.trim() == "./"
    {
        None
    } else {
        Some(install_cwd_str.trim().to_string())
    };

    // 2. Optional verbatim install command (advanced).
    let install_command_str: String = Input::with_theme(&ColorfulTheme::default())
        .with_prompt("Custom install command (advanced; leave blank to choose a package manager next)")
        .default(String::new())
        .allow_empty(true)
        .interact_text()
        .context("reading install command")?;
    let install_command = {
        let t = install_command_str.trim().to_string();
        if t.is_empty() { None } else { Some(t) }
    };

    // 3. Package manager — only relevant when install_command isn't set.
    //    The default is the `packageManager` field in package.json, when
    //    there is one. Otherwise there is no default and the user must pick.
    //    Lockfiles are not read. Whatever the user picks is written to the
    //    manifest, so every build uses the same package manager.
    let package_manager = if install_command.is_some() {
        None
    } else {
        let probe = match install_cwd.as_deref() {
            Some(rel) => inputs.repo_root.join(rel),
            None => inputs.repo_root.to_path_buf(),
        };
        let (prompt_label, default): (String, Option<String>) = match package_json_package_manager(&probe) {
            Some(pm) => (
                format!("Package manager (package.json names {pm})"),
                Some(pm.to_string()),
            ),
            None => ("Package manager (npm, pnpm, yarn or bun)".to_string(), None),
        };
        let theme = ColorfulTheme::default();
        let mut prompt = Input::<String>::with_theme(&theme).with_prompt(prompt_label);
        if let Some(d) = default.as_deref() {
            prompt = prompt.default(d.to_string());
        } else {
            prompt = prompt.allow_empty(true);
        }
        let pm_str: String = prompt
            .interact_text()
            .context("reading package manager")?;
        if pm_str.trim().is_empty() {
            bail!("package manager required — pick one of npm | pnpm | yarn | bun (optionally with @<version>)");
        }
        Some(parse_package_manager_flag(&pm_str).map_err(anyhow::Error::msg)?)
    };

    // 4. Skip install. Only relevant when install_command isn't set.
    let skip_install = if install_command.is_some() {
        false
    } else {
        Confirm::with_theme(&ColorfulTheme::default())
            .with_prompt("Skip install (you'll manage node_modules yourself)?")
            .default(false)
            .interact()
            .unwrap_or(false)
    };

    if install_command.is_some() && (package_manager.is_some() || skip_install) {
        eprintln!(
            "  ⚠  Custom install command set; package manager / skip-install settings ignored."
        );
    }

    // 5. Optional workspace build command — same "advanced" flavour as the
    //    install command above. We don't try to detect the right value
    //    (each monorepo uses a different runner — pnpm -r build, turbo,
    //    nx, custom scripts); the user names it themselves or leaves
    //    blank to skip the post-install build step.
    let workspace_build_command_str: String = Input::with_theme(&ColorfulTheme::default())
        .with_prompt(
            "Workspace build command (advanced; for monorepos that need to build siblings first)",
        )
        .default(inputs.workspace_build_command.clone().unwrap_or_default())
        .allow_empty(true)
        .interact_text()
        .context("reading workspace build command")?;
    let workspace_build_command = {
        let t = workspace_build_command_str.trim().to_string();
        if t.is_empty() { None } else { Some(t) }
    };

    Ok(InstallConfig {
        install_cwd,
        install_command,
        package_manager,
        skip_install,
        run_install_scripts: inputs.run_install_scripts,
        workspace_build_command,
    })
}

/// The package manager named by the `packageManager` field in
/// `<dir>/package.json`, such as `yarn` for `yarn@4.5.0`. `None` when the
/// field is missing. Lockfiles are not read.
pub(crate) fn package_json_package_manager(dir: &Path) -> Option<&'static str> {
    use statecraft_sync_core::importer::bundler::{declared_package_manager, InstallOverrides};
    declared_package_manager(dir, &InstallOverrides::default()).map(|(pm, _, _)| pm.as_str())
}

/// Flags for `design-system add`.
///
/// Holds only the settings that apply to every bundler. The settings that
/// apply only to the built-in bundler (Tailwind, CSS engine, UnoCSS, Panda,
/// SCSS and resolve conditions) stay on the hidden `live register`.
#[derive(Args)]
pub(crate) struct AddArgs {
    /// The folder that holds your component library. Type `.` for the
    /// current folder.
    #[arg(value_name = "FOLDER")]
    pub(crate) folder: PathBuf,
    /// Use this statecraft.yaml, relative to the folder. It holds every
    /// setting, and its `slug:` names the design system. Nothing is asked.
    #[arg(long, value_name = "PATH")]
    pub(crate) manifest: Option<PathBuf>,
    /// Workspace, as a slug or ID. Needed only if you belong to more than 1.
    #[arg(long, alias = "ws")]
    pub(crate) workspace: Option<String>,
    /// Short name for the design system: lower case with hyphens, 3 to 32
    /// characters. With `--manifest`, only needed when statecraft.yaml has
    /// no `slug:`.
    #[arg(long)]
    pub(crate) slug: Option<String>,
    /// Display name. Defaults to the slug in title case.
    #[arg(long, conflicts_with = "manifest")]
    pub(crate) name: Option<String>,
    /// `react` or `vue`, to match the components.
    #[arg(long, value_parser = ["react", "vue"], conflicts_with = "manifest")]
    pub(crate) framework: Option<String>,
    /// The file that exports every component to show on the canvas,
    /// relative to the folder.
    #[arg(long, conflicts_with = "manifest")]
    pub(crate) entry: Option<PathBuf>,
    /// The bundler your repository uses, or `none` for Statecraft's
    /// built-in bundler. Statecraft does not work this out for you.
    #[arg(long, value_parser = bundler_values(), conflicts_with = "manifest")]
    pub(crate) bundler: Option<String>,
    /// The bundler's config file, relative to the folder, such as
    /// `vite.config.ts`.
    #[arg(long, conflicts_with = "manifest")]
    pub(crate) bundler_config: Option<PathBuf>,
    /// A file whose default export wraps every state, for example in your
    /// theme provider. In React it renders `{children}`. In a Vue file it
    /// renders `<slot/>`.
    #[arg(long = "frame", conflicts_with = "manifest")]
    pub(crate) frame_component: Option<PathBuf>,
    /// A file whose default export is `(app) => void`. Statecraft calls it on
    /// the Vue app before it mounts, for plugins such as Vuetify.
    #[arg(long = "frame-install", conflicts_with = "manifest")]
    pub(crate) frame_install: Option<PathBuf>,
    /// Exact Vue version to build and render with, such as `3.5.13`. Only
    /// with `--framework vue`.
    #[arg(long = "vue-version", conflicts_with = "manifest")]
    pub(crate) vue_version: Option<String>,
    /// Folder to install packages from, relative to the folder you add.
    #[arg(long, conflicts_with = "manifest")]
    pub(crate) install_cwd: Option<String>,
    /// Command to install packages in place of the package manager's own.
    #[arg(long, conflicts_with = "manifest")]
    pub(crate) install_command: Option<String>,
    /// `npm`, `pnpm`, `yarn` or `bun`, optionally with `@<version>`.
    #[arg(long, value_parser = parse_package_manager_flag, conflicts_with = "manifest")]
    pub(crate) package_manager: Option<String>,
    /// Do not install packages. Use it when you manage `node_modules`
    /// yourself.
    #[arg(long, conflicts_with = "manifest")]
    pub(crate) skip_install: bool,
    /// Run install scripts such as `postinstall`. Off by default.
    #[arg(long, conflicts_with = "manifest")]
    pub(crate) run_install_scripts: bool,
    /// Command to run after the install and before the build, such as
    /// `pnpm -r build` in a monorepo.
    #[arg(long = "workspace-build-cmd", conflicts_with = "manifest")]
    pub(crate) workspace_build_command: Option<String>,
    /// Import alias as `name=path`. Repeat it for more.
    #[arg(long = "alias", value_parser = parse_alias_flag, conflicts_with = "manifest")]
    pub(crate) aliases: Vec<(String, String)>,
    /// Build-time constant as `KEY=VALUE`, where VALUE is JSON. Repeat it
    /// for more.
    #[arg(long = "define", value_parser = parse_define_flag, conflicts_with = "manifest")]
    pub(crate) defines: Vec<(String, String)>,
    /// Replace a statecraft.yaml that is already in the folder.
    #[arg(long, conflicts_with = "manifest")]
    pub(crate) force: bool,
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
    #[arg(long)]
    pub(crate) json: bool,
}

/// The `--bundler` values: every bundler the build driver runs, plus `none`
/// for the built-in bundler. Read from the build driver's own list.
pub(crate) fn bundler_values() -> Vec<clap::builder::PossibleValue> {
    use statecraft_sync_core::importer::native_build::BundlerChoice;
    BundlerChoice::REPO_BUNDLERS
        .iter()
        .map(|b| b.as_str())
        .chain(std::iter::once("none"))
        .map(clap::builder::PossibleValue::new)
        .collect()
}

/// The flags `design-system add` needs when it cannot ask questions and has
/// no `--manifest`: the answers that have no blank option.
pub(crate) fn add_missing_flags(args: &AddArgs) -> Vec<&'static str> {
    use statecraft_sync_core::importer::native_build::BundlerChoice;
    if args.manifest.is_some() {
        return Vec::new();
    }
    let mut missing = Vec::new();
    if args.slug.is_none() {
        missing.push("--slug");
    }
    if args.framework.is_none() {
        missing.push("--framework");
    }
    if args.entry.is_none() {
        missing.push("--entry");
    }
    match args.bundler.as_deref() {
        None => missing.push("--bundler"),
        Some(b) => {
            let needs_config = BundlerChoice::parse(b).is_some_and(|b| b.needs_config_file());
            if needs_config && args.bundler_config.is_none() {
                missing.push("--bundler-config");
            }
        }
    }
    missing
}

/// Without a terminal, `design-system add` needs `--manifest` or every
/// required answer as a flag.
pub(crate) fn check_add_can_run(args: &AddArgs, can_prompt: bool) -> Result<()> {
    if can_prompt {
        return Ok(());
    }
    let missing = add_missing_flags(args);
    if !missing.is_empty() {
        bail!(
            "Give `--manifest statecraft.yaml`, or give {}. Or run this in a terminal to \
             answer questions.",
            missing.iter().map(|f| format!("`{f}`")).collect::<Vec<_>>().join(", ")
        );
    }
    Ok(())
}

/// The folder `design-system add` was given, as an absolute path.
pub(crate) fn add_folder(folder: &Path) -> Result<PathBuf> {
    let root = folder
        .canonicalize()
        .with_context(|| format!("The folder {} does not exist.", folder.display()))?;
    if !root.is_dir() {
        bail!("{} is not a folder.", root.display());
    }
    Ok(root)
}

/// The slug `design-system add --manifest` registers: `slug:` in the
/// manifest, or `--slug` when the manifest has none. Both must agree, so the
/// design system and its manifest never name different slugs.
pub(crate) fn add_manifest_slug(manifest: &Path, slug_flag: Option<&str>) -> Result<String> {
    let from_manifest = statecraft_sync_core::live_source::manifest::read_slug(manifest)
        .with_context(|| format!("reading {}", manifest.display()))?;
    let flag = slug_flag.map(str::trim).filter(|s| !s.is_empty());
    match (from_manifest, flag) {
        (Some(m), Some(f)) if m != f => bail!(
            "{} has `slug: {m}`, but `--slug` says `{f}`. Leave out `--slug`, or change \
             `slug:` in the file.",
            manifest.display()
        ),
        (Some(m), _) => Ok(m),
        (None, Some(f)) => Ok(f.to_string()),
        (None, None) => bail!(
            "{} has no `slug:`. Add a line such as `slug: acme-ui` to it, or give `--slug`.",
            manifest.display()
        ),
    }
}

pub(crate) async fn cmd_design_system_add(args: AddArgs) -> Result<()> {
    use statecraft_sync_core::live_source::init::ManifestSource;

    let folder = add_folder(&args.folder)?;
    // Decide before signing in, so a script without `--manifest` fails
    // straight away.
    check_add_can_run(&args, can_prompt())?;
    mention_old_live_files();
    let generated_path = folder.join("statecraft.yaml");
    if args.manifest.is_none() && generated_path.exists() && !args.force {
        bail!(
            "{} already exists. To use it, run `statecraft design-system add {} --manifest \
             statecraft.yaml`. To replace it, add `--force`.",
            generated_path.display(),
            args.folder.display()
        );
    }

    let client = signed_in_client()?;
    let (workspace_id, workspace_slug) =
        resolve_workspace_with_slug(&client, args.workspace.as_deref()).await?;

    let wait = args.wait;
    let timeout = args.timeout;
    let json = args.json;
    let (manifest_path, slug, generated, frame_given) = match args.manifest.clone() {
        Some(rel) => {
            let path = absolutise_against_root(&folder, &rel);
            let slug = add_manifest_slug(&path, args.slug.as_deref())?;
            (path, slug, false, true)
        }
        None => {
            let frame_given = args.frame_component.is_some();
            let answers = ask_add_questions(&folder, args)?;
            let slug = answers.slug.clone();
            let path = statecraft_sync_core::live_source::init::write_generated_manifest(
                &folder,
                &slug,
                answers.into_generate_args(&folder),
            )?;
            (path, slug, true, frame_given)
        }
    };

    let outcome = init_live(InitLiveArgs {
        client: &client,
        workspace_id: workspace_id.clone(),
        repo_root: folder,
        slug,
        manifest: ManifestSource::Existing { manifest_path },
    })
    .await?;
    report_added(
        &client,
        &workspace_id,
        &workspace_slug,
        &outcome,
        AddReport { generated, frame_given, wait, timeout, json },
    )
    .await
}

/// The answers `design-system add` collects on a terminal.
#[derive(Debug, Clone)]
pub(crate) struct AddAnswers {
    pub(crate) slug: String,
    pub(crate) name: Option<String>,
    pub(crate) framework: String,
    pub(crate) entry: PathBuf,
    /// `None` for the built-in bundler.
    pub(crate) bundler: Option<String>,
    pub(crate) bundler_config: Option<PathBuf>,
    pub(crate) frame_component: Option<PathBuf>,
    pub(crate) frame_install: Option<PathBuf>,
    pub(crate) vue_version: Option<String>,
    pub(crate) install: statecraft_sync_core::live_source::init::InstallConfig,
    pub(crate) aliases: Vec<(String, String)>,
    pub(crate) defines: Vec<(String, String)>,
    /// Tailwind, CSS engine and the rest. Asked only for the built-in
    /// bundler, because a repo's own bundler already handles them.
    pub(crate) built_in_css: Option<BuiltInCss>,
    pub(crate) force: bool,
}

/// The CSS settings only the built-in bundler needs.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct BuiltInCss {
    pub(crate) tailwind_mode: Option<String>,
    pub(crate) tailwind_globals_css: Vec<String>,
    pub(crate) tailwind_config: Option<String>,
    pub(crate) css_engine: Option<String>,
    pub(crate) panda_config: Option<String>,
    pub(crate) css_engine_imports: Vec<String>,
    pub(crate) css_engine_imports_replace_defaults: bool,
}

impl AddAnswers {
    pub(crate) fn into_generate_args(
        self,
        folder: &Path,
    ) -> statecraft_sync_core::live_source::init::GenerateArgs {
        use statecraft_sync_core::live_source::init::{
            AliasEntry, BundleConfig, DefineEntry, GenerateArgs,
        };
        let css = self.built_in_css.unwrap_or(BuiltInCss {
            tailwind_mode: None,
            tailwind_globals_css: Vec::new(),
            tailwind_config: None,
            css_engine: None,
            panda_config: None,
            css_engine_imports: Vec::new(),
            css_engine_imports_replace_defaults: false,
        });
        GenerateArgs {
            entry: absolutise_against_root(folder, &self.entry),
            frame_component: self
                .frame_component
                .as_deref()
                .map(|p| absolutise_against_root(folder, p)),
            frame_install: self
                .frame_install
                .as_deref()
                .map(|p| absolutise_against_root(folder, p)),
            name: self.name,
            framework: self.framework,
            bundler: self.bundler,
            bundler_config: self
                .bundler_config
                .as_deref()
                .map(|p| absolutise_against_root(folder, p)),
            install: self.install,
            bundle: BundleConfig {
                vue_version: self.vue_version,
                aliases: self
                    .aliases
                    .into_iter()
                    .map(|(name, path)| AliasEntry { name, path })
                    .collect(),
                defines: self
                    .defines
                    .into_iter()
                    .map(|(key, value)| DefineEntry { key, value })
                    .collect(),
                tailwind_mode: css.tailwind_mode,
                tailwind_globals_css: css.tailwind_globals_css,
                tailwind_config: css.tailwind_config,
                css_engine: css.css_engine,
                panda_config: css.panda_config,
                css_engine_imports: css.css_engine_imports,
                css_engine_imports_replace_defaults: css.css_engine_imports_replace_defaults,
                ..BundleConfig::default()
            },
            manifest_out: Some(folder.join("statecraft.yaml")),
            force_overwrite: self.force,
        }
    }
}

/// Ask for each setting `design-system add` needs that its flags did not
/// give. Only called on a terminal.
pub(crate) fn ask_add_questions(folder: &Path, args: AddArgs) -> Result<AddAnswers> {
    use dialoguer::{theme::ColorfulTheme, Input, Select};
    use statecraft_sync_core::importer::native_build::BundlerChoice;
    let theme = ColorfulTheme::default();
    // Off a terminal, `check_add_can_run` has made sure every required
    // answer came as a flag, so a missing answer here is a blank one.
    let interactive = can_prompt();

    let text = |prompt: &str, given: Option<String>, optional: bool| -> Result<Option<String>> {
        if let Some(v) = given {
            return Ok(Some(v));
        }
        if !interactive {
            if optional {
                return Ok(None);
            }
            bail!("{prompt}: give it as a flag, or run this in a terminal.");
        }
        let answer: String = Input::with_theme(&theme)
            .with_prompt(prompt)
            .allow_empty(optional)
            .interact_text()
            .with_context(|| format!("reading {prompt}"))?;
        let answer = answer.trim().to_string();
        Ok((!answer.is_empty()).then_some(answer))
    };

    let slug = text(
        "Short name for the design system, such as acme-ui",
        args.slug,
        false,
    )?
    .unwrap_or_default();
    statecraft_sync_core::live_source::init::validate_slug(&slug)?;
    let name = text("Display name (leave blank to use the short name)", args.name, true)?;
    let framework = resolve_framework(args.framework)?;
    if args.vue_version.is_some() && framework != "vue" {
        bail!("--vue-version works only with a Vue design system.");
    }
    let entry = text(
        "Entry file that exports your components, relative to the folder, such as src/index.ts",
        args.entry.map(|p| p.to_string_lossy().into_owned()),
        false,
    )?
    .map(PathBuf::from)
    .unwrap_or_default();

    let bundler = match args.bundler {
        Some(b) if b == "none" => None,
        Some(b) => BundlerChoice::parse(&b),
        None if !interactive => bail!("Give `--bundler`, or run this in a terminal."),
        None => {
            let mut items: Vec<String> = BundlerChoice::REPO_BUNDLERS
                .iter()
                .map(|b| b.as_str().to_string())
                .collect();
            items.push("none (Statecraft's built-in bundler)".to_string());
            let i = Select::with_theme(&theme)
                .with_prompt("Which bundler does your repository use?")
                .items(&items)
                .interact()
                .context("reading bundler")?;
            BundlerChoice::REPO_BUNDLERS.get(i).copied()
        }
    };
    let bundler_config = match bundler {
        None => None,
        Some(b) => {
            let prompt = if b.needs_config_file() {
                format!("Path to the {} config file, relative to the folder", b.as_str())
            } else {
                format!(
                    "Path to the {} config file, relative to the folder (leave blank if it has none)",
                    b.as_str()
                )
            };
            text(
                &prompt,
                args.bundler_config.map(|p| p.to_string_lossy().into_owned()),
                !b.needs_config_file(),
            )?
            .map(PathBuf::from)
        }
    };
    let frame_component = text(
        "File that wraps every state in your providers (leave blank if none)",
        args.frame_component.map(|p| p.to_string_lossy().into_owned()),
        true,
    )?
    .map(PathBuf::from);

    let install = collect_install_config(InstallPromptInputs {
        repo_root: folder,
        install_cwd: args.install_cwd,
        install_command: args.install_command,
        package_manager: args.package_manager,
        skip_install: args.skip_install,
        run_install_scripts: args.run_install_scripts,
        workspace_build_command: args.workspace_build_command,
        non_interactive: !interactive,
    })?;

    let built_in_css = if bundler.is_none() {
        let tailwind = resolve_tailwind(folder, None, Vec::new(), None, !interactive)?;
        let css_engine =
            resolve_css_engine(folder, None, None, Vec::new(), false, &framework, !interactive)?;
        Some(BuiltInCss {
            tailwind_mode: tailwind.mode,
            tailwind_globals_css: tailwind.globals_css,
            tailwind_config: tailwind.config,
            css_engine: css_engine.id,
            panda_config: css_engine.panda_config,
            css_engine_imports: css_engine.imports,
            css_engine_imports_replace_defaults: css_engine.imports_replace_defaults,
        })
    } else {
        None
    };

    Ok(AddAnswers {
        slug,
        name,
        framework,
        entry,
        bundler: bundler.map(|b| b.as_str().to_string()),
        bundler_config,
        frame_component,
        frame_install: args.frame_install,
        vue_version: args.vue_version,
        install,
        aliases: args.aliases,
        defines: args.defines,
        built_in_css,
        force: args.force,
    })
}


pub(crate) async fn cmd_design_system_serve(
    manifest: &std::path::Path,
    slug: &str,
    design_system_id: &str,
    base: Option<&str>,
    port: Option<u16>,
) -> Result<()> {
    use statecraft_sync_core::importer::dev_server::{DevServerFailure, FAILED_PREFIX, READY_PREFIX, WARNING_PREFIX};
    use statecraft_sync_core::live_source::build_loop::Shareable;
    use tokio::io::AsyncReadExt;

    let shareable = Shareable::for_manifest(manifest);
    let mut server = match statecraft_sync_core::importer::dev_server::serve_manifest(
        manifest, slug, design_system_id, base, port,
    )
    .await
    {
        Ok(server) => server,
        Err(failure) => {
            let cleaned = shareable.dev_server_failure(&failure);
            println!("{FAILED_PREFIX}{}", serde_json::to_string(&cleaned)?);
            anyhow::bail!("{cleaned}");
        }
    };
    let cleaned_info = shareable.dev_server_info(&server.info);
    println!("{READY_PREFIX}{}", serde_json::to_string(&cleaned_info)?);
    let mut warning_rx = server.take_warning_receiver();
    let mut term_sig = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    // Run until stopped, until stdin closes, or until the child exits
    // unexpectedly, forwarding live warnings along the way.
    let mut stdin = tokio::io::stdin();
    let mut buf = [0u8; 64];
    loop {
        tokio::select! {
            maybe_warning = async {
                match warning_rx.as_mut() {
                    Some(rx) => rx.recv().await,
                    None => None,
                }
            }, if warning_rx.is_some() => {
                match maybe_warning {
                    Some(warning) => {
                        if let Some(cleaned) = shareable.warnings(&[warning]).into_iter().next() {
                            println!("{WARNING_PREFIX}{}", serde_json::to_string(&cleaned)?);
                        }
                    }
                    None => {
                        let code = server.wait_until_stopped().await;
                        let excerpt = server.log_excerpt();
                        let detail = if excerpt.is_empty() {
                            format!(
                                "The dev server exited with code {}.",
                                code.map(|c| c.to_string()).unwrap_or_else(|| "unknown".into())
                            )
                        } else {
                            excerpt
                        };
                        let cleaned = shareable.dev_server_failure(&DevServerFailure::plain(
                            "The dev server stopped",
                            detail,
                        ));
                        println!("{FAILED_PREFIX}{}", serde_json::to_string(&cleaned)?);
                        server.stop_gracefully().await;
                        anyhow::bail!("{cleaned}");
                    }
                }
            }
            _ = tokio::signal::ctrl_c() => break,
            _ = term_sig.recv() => break,
            _ = async { while matches!(stdin.read(&mut buf).await, Ok(n) if n > 0) {} } => break,
        }
    }
    server.stop_gracefully().await;
    Ok(())
}

pub(crate) const LOCAL_MODE_UPDATE_REFUSAL: &str = "Local mode does not update design systems from a repository. \
Add the folder on this computer instead, with `statecraft design-system add <folder>`.";

pub(crate) async fn cmd_design_system_update(ds_ref: &str, wait: bool) -> Result<()> {
    let client = signed_in_client()?;
    // Local mode never updates from a repository, so nothing would pick the
    // request up. The server says which mode it runs in.
    if client.local_single_user().await? {
        anyhow::bail!("{LOCAL_MODE_UPDATE_REFUSAL}");
    }
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;
    // A server that refuses explains why. The error carries its message.
    client
        .mutation("repoUpdates:requestRepoUpdate", serde_json::json!({ "designSystemId": ds.id }))
        .await?;
    println!("Requested an update of {ws_slug}/{} from its repo.", ds.slug);
    if !wait {
        return Ok(());
    }
    let mut last_status = String::new();
    loop {
        let update = client
            .query("repoUpdates:getRepoUpdate", serde_json::json!({ "designSystemId": ds.id }))
            .await?;
        let status = update.get("status").and_then(|s| s.as_str()).unwrap_or("").to_string();
        if status != last_status {
            match status.as_str() {
                "queued" => println!("Waiting for the server to start the update."),
                "running" => println!("Fetching, building and publishing. This usually takes 1 to 5 minutes."),
                _ => {}
            }
            last_status = status.clone();
        }
        match status.as_str() {
            "done" => {
                match update.get("commit").and_then(|c| c.as_str()) {
                    Some(commit) => println!("Updated to commit {commit}."),
                    None => println!("Updated."),
                }
                return Ok(());
            }
            "failed" => {
                let error = update.get("error").and_then(|e| e.as_str()).unwrap_or("The update failed.");
                anyhow::bail!("The update failed.\n\n{error}");
            }
            _ => tokio::time::sleep(std::time::Duration::from_secs(2)).await,
        }
    }
}
