//! statecraft — Rust CLI for the local sync daemon + importer.
//!
//! Usage:
//!   statecraft login [<server>] [--email <address>]
//!   statecraft logout
//!   statecraft sync <folder>
//!   statecraft workspace     create|list|rename|rm ...
//!   statecraft project       create|list|update|rm ...
//!   statecraft design-system add|create|list|rebuild|status|stop-building|publish|rename|rm ...

use std::path::{Path, PathBuf};

mod mcp_local;
mod coding_agent;
mod pr_review;

use anyhow::{bail, Context, Result};
use clap::{Args, CommandFactory, FromArgMatches, ValueEnum};

use statecraft_sync_core::auth::{self, StoredAuth};
use statecraft_sync_core::backend_client::{
    AgentImportSource, ComponentEditRow, BackendHttpClient, DesignSystemImportRun, DesignSystemRow,
    DsImportProposedComponent, JourneyImportRun, OutboundRun, ProjectSummary, SignInFlow,
    PreviewStatus, StateRenderStatusRow, WorkspaceSummary,
};
use statecraft_sync_core::local_agent_run::LocalAgentTaskKind;
use statecraft_sync_core::state_status::StateLabel;
use statecraft_sync_core::session;
use statecraft_sync_core::sync_engine::SyncEngine;
use statecraft_sync_core::live_source::{
    init::{init_live, InitLiveArgs, InstallConfig},
    manage,
    manual_trigger,
    registry,
};
use tracing::{info, warn};

mod browser_login;
mod wait;

mod cli;
use cli::*;

/// `STATECRAFT_TOKEN`, captured and removed from the environment at start.
static ENV_TOKEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// `STATECRAFT_LOCAL_SIGNIN_SECRET` and `STATECRAFT_BACKEND_URL`, which the
/// local stack hands `sync --local`. Captured and removed at start, like
/// `STATECRAFT_TOKEN`, so the design-system builds sync runs never see them.
static ENV_LOCAL_SIGNIN_SECRET: std::sync::OnceLock<String> = std::sync::OnceLock::new();
static ENV_LOCAL_BACKEND_URL: std::sync::OnceLock<String> = std::sync::OnceLock::new();

#[tokio::main]
async fn main() -> Result<()> {
    // Declare which credential file we own, before anything reads auth. The
    // CLI keeps its own Backend Auth session in `cli-auth.json`, separate from
    // the tray's `auth.json`, so neither can rotate a token out from under the
    // other or destroy the other's session. See `auth.rs`.
    auth::use_store(auth::Store::Cli);

    // Read the CI token once and take it out of the environment, so nothing
    // this process spawns inherits it. `publish` runs the repository's own
    // install and build commands, which are code the repository controls.
    if let Ok(token) = std::env::var("STATECRAFT_TOKEN") {
        let _ = ENV_TOKEN.set(token);
        std::env::remove_var("STATECRAFT_TOKEN");
    }
    if let Ok(secret) = std::env::var("STATECRAFT_LOCAL_SIGNIN_SECRET") {
        let _ = ENV_LOCAL_SIGNIN_SECRET.set(secret);
        std::env::remove_var("STATECRAFT_LOCAL_SIGNIN_SECRET");
    }
    if let Ok(url) = std::env::var("STATECRAFT_BACKEND_URL") {
        let _ = ENV_LOCAL_BACKEND_URL.set(url);
        std::env::remove_var("STATECRAFT_BACKEND_URL");
    }

    // Idempotent macOS PATH enrichment so background launches (`launchd`,
    // ssh-without-login, the dev tray invoking the binary, or GUI coding agents
    // spawning `statecraft mcp`) can find Node. No-op on non-macOS or when PATH
    // is already complete.
    statecraft_sync_core::macos_env::ensure_path_for_tooling();
    // Append the desktop app's bundled Node runtime last on PATH when running
    // from `Contents/Resources/statecraft`, so user-installed Node takes
    // precedence and machines without system Node still build design systems.
    if let Some(bin) = statecraft_sync_core::local_stack::bundled_node_bin_dir() {
        let path = std::env::var("PATH").unwrap_or_default();
        std::env::set_var("PATH", format!("{path}:{}", bin.display()));
    }

    let cli = {
        let team = statecraft_sync_core::deployment::team_server().is_some();
        let matches = with_team_help(Cli::command(), team).get_matches();
        Cli::from_arg_matches(&matches).unwrap_or_else(|e| e.exit())
    };

    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| default_log_filter(&cli).into());
    // Log lines go to stderr for every command. Stdout carries command output
    // only: `--json` records, and the MCP stdio stream for `statecraft mcp`.
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .init();

    // Must follow `.init()`. Matters most for the long-lived `statecraft sync`
    // daemon, where a panic on the watcher thread is otherwise invisible.
    statecraft_sync_core::panic_log::install("cli");

    set_non_interactive(cli.non_interactive);
    ensure_cli_session(&cli.command).await;
    let failure_code = exit_code_when_command_fails(&cli.command);
    match run(cli.command).await.map_err(friendly_auth_error) {
        Err(err) if failure_code.is_some() => {
            // The same text `main` prints for an error, with the command's
            // documented code in place of 1.
            eprintln!("Error: {err:?}");
            std::process::exit(failure_code.unwrap_or(1));
        }
        other => other,
    }
}

/// Give this machine's CLI a session of its own, once, if the desktop app has
/// one and we don't.
///
/// Runs here, at a single point before dispatch, rather than inside
/// `signed_in_client()`, which is sync and called from about 36 places. Nothing
/// about it is per-command.
///
/// Deliberately infallible. A failure leaves `cli-auth.json` absent and the
/// command proceeds to the existing "Not signed in. Run `statecraft login`"
/// path. Bootstrapping spares the user a second sign-in and must never be a new
/// way for the CLI to refuse to work.
async fn ensure_cli_session(command: &Cmd) {
    // `login` is about to write a session outright and `logout` is about to
    // remove one, so provisioning around either adds nothing. `auth status` is
    // a diagnostic and must report the machine's state without changing it,
    // or the first command you run to understand a problem has already altered
    // what you were looking at.
    if matches!(
        command,
        Cmd::Login { .. }
            | Cmd::Logout
            | Cmd::Auth { .. }
            | Cmd::Local { .. }
            | Cmd::Mcp { command: Some(_) }
            // Signs in as the local user itself; borrowing the desktop app's
            // session would be a second, unrelated credential.
            | Cmd::Sync { local: true, .. }
    ) {
        return;
    }

    // When this machine is not configured for a team server and a local stack
    // is running (`Statecraft.app`, `statecraft local start`, or `npm run local`),
    // adopt its single-user session automatically whenever `cli-auth.json` is
    // absent, expired, or pointed at another deployment URL.
    if statecraft_sync_core::deployment::team_server().is_none() {
        if let Some((_, ready)) = statecraft_sync_core::local_stack::running() {
            let already_matches = matches!(
                auth::load(),
                Ok(Some(ref stored))
                    if !stored.expired
                        && stored.deployment_url.trim_end_matches('/')
                            == ready.backend_url.trim_end_matches('/')
            );
            if already_matches {
                return;
            }
            if let Err(err) = statecraft_sync_core::local_stack::adopt(&ready).await {
                tracing::debug!("[auth] could not adopt running local stack: {err:#}");
            } else {
                return;
            }
        }
    }

    let target_backend = statecraft_sync_core::deployment::backend_url();
    let cli_matches = matches!(
        auth::load(),
        Ok(Some(ref stored))
            if !stored.expired
                && stored.deployment_url.trim_end_matches('/')
                    == target_backend.trim_end_matches('/')
    );
    if cli_matches {
        return;
    }
    match auth::provision_from(auth::Store::Tray, auth::Store::Cli).await {
        // `auth::provision_from` already logs the success; saying it twice on
        // stderr adds nothing.
        Ok(Some(_)) => {}
        // No desktop credential to borrow: the user has never signed in here,
        // and the normal message says so.
        Ok(None) => {}
        Err(err) => {
            tracing::debug!("[auth] could not provision a CLI session: {err:#}");
        }
    }
}

/// Rewrite the one error every verb can hit and none of them phrase well.
///
/// A session the server has destroyed surfaces as `token refresh failed: the
/// session is no longer valid`, which reads like a bug in Statecraft rather
/// than an instruction. Mapped here — once, at the single exit point — rather
/// than at the ~36 `signed_in_client()` call sites.
///
/// Keyed on the typed [`SessionGone`] cause, not on message text. That
/// distinction is the point: a transient refresh failure (a 5xx, a flaky
/// network, a laptop waking up mid-command) must NOT tell the user to log in
/// again, because the next invocation will simply succeed. Only an answer from
/// the server saying the session is gone earns that message.
fn friendly_auth_error(err: anyhow::Error) -> anyhow::Error {
    if statecraft_sync_core::backend_client::is_session_gone(&err) {
        return anyhow::anyhow!(
            "Session expired. Run `statecraft login` to re-authenticate."
        );
    }
    err
}

async fn run(command: Cmd) -> Result<()> {
    match command {
        Cmd::Login {
            address,
            server,
            email,
            no_browser,
            port,
        } => {
            let given = match address.or(server) {
                Some(address) => {
                    let found = statecraft_sync_core::deployment::discover(&address).await?;
                    statecraft_sync_core::deployment::save_override(&found)?;
                    eprintln!("Using the Statecraft server at {}.", found.site_url);
                    Some(found)
                }
                None => None,
            };
            let target = login_target(
                given,
                statecraft_sync_core::deployment::load_override(),
                non_empty_env("VITE_BACKEND_URL"),
                non_empty_env("STATECRAFT_SITE_URL"),
                cfg!(feature = "dev"),
            )?;
            cmd_login(target, email, no_browser, port).await
        }
        Cmd::Mcp { command } => match command {
            None => cmd_mcp().await,
            Some(McpCmd::Status { json }) => cmd_mcp_status(json),
            Some(McpCmd::Install { client, json }) => cmd_mcp_install(client.as_deref(), json),
        },
        Cmd::Logout => {
            // Clears both credential files. The CLI and the desktop app keep
            // separate sessions so they cannot invalidate each other's tokens,
            // but to the user this is one connection, and signing out means the
            // machine is signed out. Clearing only one would not stick anyway,
            // since the other would silently re-provision it.
            auth::clear()?;
            println!("Signed out on this machine (including the desktop app).");
            Ok(())
        }
        Cmd::Auth { cmd } => match cmd {
            AuthCmd::Status { json } => cmd_auth_status(json),
        },
        Cmd::Sync { folder, local, exit_with_parent, command } => match command {
            Some(SyncCmd::Status { json }) => cmd_sync_status(json),
            Some(SyncCmd::Now) => cmd_sync_now(),
            None => cmd_sync(folder, SyncOptions { local, exit_with_parent }).await,
        },
        // Both names land here; `import` is the pre-#247 spelling.
        Cmd::Import(args) => cmd_import(args).await,
        Cmd::Workspace { command } => match command {
            WorkspaceCmd::Create { name } => cmd_workspace_create(name).await,
            WorkspaceCmd::List { json } => cmd_list_workspaces(json).await,
            WorkspaceCmd::Rename { workspace, name } => {
                cmd_workspace_rename(&workspace, &name).await
            }
            WorkspaceCmd::Rm { workspace, yes } => cmd_workspace_rm(&workspace, yes).await,
        },
        Cmd::Project { command } => match command {
            ProjectCmd::Create {
                workspace,
                name,
                design_system,
                goal,
                description,
                framework,
            } => {
                cmd_project_create(
                    workspace.as_deref(),
                    &name,
                    design_system.as_deref(),
                    &goal,
                    &description,
                    framework.as_deref(),
                )
                .await
            }
            ProjectCmd::Import { folder, workspace, design_system, name } => {
                cmd_project_import(&folder, workspace.as_deref(), &design_system, name.as_deref())
                    .await
            }
            ProjectCmd::List { workspace, json } => {
                cmd_project_list(workspace.as_deref(), json).await
            }
            ProjectCmd::Update {
                project,
                name,
                goal,
                description,
                design_system,
            } => {
                cmd_project_update(
                    &project,
                    name.as_deref(),
                    goal.as_deref(),
                    description.as_deref(),
                    design_system.as_deref(),
                )
                .await
            }
            ProjectCmd::Rm { project, yes } => cmd_project_rm(&project, yes).await,
            ProjectCmd::Trash { workspace, json } => {
                cmd_project_trash(workspace.as_deref(), json).await
            }
            ProjectCmd::Restore { project } => cmd_project_restore(&project).await,
            ProjectCmd::Errors {
                project,
                state,
                wait,
                timeout,
                json,
            } => cmd_project_errors(&project, state.as_deref(), wait, timeout, json).await,
            ProjectCmd::Check { project, json } => cmd_project_check(&project, json).await,
            ProjectCmd::Resync { project, json } => cmd_project_resync(&project, json).await,
        },
        Cmd::DesignSystem { command } => match command {
            DesignSystemCmd::Create {
                workspace,
                name,
                framework,
                from,
                package,
                version,
                stylesheet,
                components,
            } => {
                cmd_design_system_create(DsCreateArgs {
                    workspace,
                    name,
                    framework,
                    from,
                    package,
                    version,
                    stylesheet,
                    components,
                })
                .await
            }
            DesignSystemCmd::Add(args) => cmd_design_system_add(args).await,
            DesignSystemCmd::List {
                workspace: _,
                this_computer: true,
                json,
            } => cmd_local_list(json).await,
            DesignSystemCmd::List { workspace, json, .. } => {
                cmd_design_system_list(workspace.as_deref(), json).await
            }
            DesignSystemCmd::Rebuild(args) => cmd_rebuild(args).await,
            DesignSystemCmd::Status(args) => cmd_build_status(args).await,
            DesignSystemCmd::StopBuilding { design_system } => cmd_stop_building(design_system).await,
            DesignSystemCmd::Publish(args) => cmd_publish(args.into()).await,
            DesignSystemCmd::Rename {
                design_system,
                name,
            } => cmd_design_system_rename(&design_system, &name).await,
            DesignSystemCmd::Rm {
                design_system,
                yes,
            } => cmd_design_system_rm(&design_system, yes).await,
            DesignSystemCmd::Connect {
                design_system,
                folder,
                repo,
                host,
                r#ref,
                manifest,
            } => {
                cmd_design_system_connect(
                    &design_system,
                    folder,
                    repo.as_deref(),
                    host.as_deref(),
                    r#ref.as_deref(),
                    manifest.as_deref(),
                )
                .await
            }
            DesignSystemCmd::Update { design_system, no_wait } => {
                cmd_design_system_update(&design_system, !no_wait).await
            }
            DesignSystemCmd::Serve {
                manifest,
                slug,
                design_system_id,
                base,
                port,
            } => cmd_design_system_serve(&manifest, &slug, &design_system_id, base.as_deref(), port).await,
            DesignSystemCmd::Preview { command } => match command {
                DsPreviewCmd::Status {
                    design_system,
                    json,
                } => cmd_preview_status(&design_system, json).await,
            },
            DesignSystemCmd::Import { command } => match command {
                DsImportCmd::Start {
                    repo,
                    folder,
                    host,
                    workspace,
                    r#ref,
                    framework,
                    publish,
                    wait,
                    json,
                    timeout,
                } => {
                    cmd_ds_import_start(
                        repo.as_deref(),
                        folder.as_deref(),
                        host.as_deref(),
                        workspace.as_deref(),
                        r#ref.as_deref(),
                        framework.as_deref(),
                        publish,
                        wait,
                        json,
                        timeout,
                    )
                    .await
                }
                DsImportCmd::Status {
                    run_id,
                    wait,
                    json,
                    timeout,
                } => cmd_ds_import_status(&run_id, wait, json, timeout).await,
                DsImportCmd::Accept {
                    run_id,
                    folder,
                    wait,
                    write_manifest,
                    force,
                    json,
                    timeout,
                } => {
                    cmd_ds_import_accept(
                        &run_id,
                        folder.as_deref(),
                        wait,
                        write_manifest.as_deref(),
                        force,
                        json,
                        timeout,
                    )
                    .await
                }
                DsImportCmd::Refine {
                    run_id,
                    text,
                    folder,
                    wait,
                    json,
                    timeout,
                } => {
                    cmd_ds_import_refine(&run_id, &text, folder.as_deref(), wait, json, timeout)
                        .await
                }
                DsImportCmd::Cancel { run_id, json } => cmd_ds_import_cancel(&run_id, json).await,
            },
        },
        Cmd::Component { command } => match command {
            ComponentCmd::List {
                design_system,
                json,
            } => cmd_component_list(&design_system, json).await,
            ComponentCmd::Edit {
                design_system,
                component,
                repo,
                source,
            } => cmd_component_edit(&design_system, &component, repo, source.as_deref()).await,
            ComponentCmd::Revert {
                design_system,
                component,
                yes,
            } => cmd_component_revert(&design_system, &component, yes).await,
        },
        Cmd::Live { command } => match command {
            LiveCmd::Register(args) => cmd_import(args).await,
            LiveCmd::List { json } => cmd_local_list(json).await,
            LiveCmd::Build(args) => cmd_rebuild(args).await,
            LiveCmd::Status(args) => cmd_build_status(args).await,
            LiveCmd::Rm { design_system } => cmd_stop_building(design_system).await,
        },
        Cmd::Publish(args) => cmd_publish(args.into()).await,
        Cmd::Tokens { command } => match command {
            TokensCmd::Create { workspace, name, scope } => {
                cmd_tokens_create(&workspace, &name, &scope).await
            }
            TokensCmd::List { workspace, json } => cmd_tokens_list(&workspace, json).await,
            TokensCmd::Revoke {
                workspace,
                token,
                yes,
            } => cmd_tokens_revoke(&workspace, &token, yes).await,
        },
        Cmd::Journey { command } => match command {
            JourneyCmd::Import {
                repo,
                folder,
                host,
                workspace,
                design_system,
                journey,
                summary,
                r#ref,
                agent,
                wait,
                timeout,
                json,
            } => {
                cmd_journey_import(
                    repo.as_deref(),
                    folder.as_deref(),
                    host.as_deref(),
                    workspace.as_deref(),
                    &design_system,
                    &journey,
                    &summary,
                    r#ref.as_deref(),
                    agent.as_deref(),
                    wait,
                    timeout,
                    json,
                )
                .await
            }
            JourneyCmd::Survey {
                repo,
                folder,
                host,
                workspace,
                design_system,
                r#ref,
                pick,
                agent,
                wait,
                timeout,
                json,
            } => {
                cmd_journey_survey(
                    repo.as_deref(),
                    folder.as_deref(),
                    host.as_deref(),
                    workspace.as_deref(),
                    &design_system,
                    r#ref.as_deref(),
                    pick.as_deref(),
                    agent.as_deref(),
                    wait,
                    timeout,
                    json,
                )
                .await
            }
            JourneyCmd::Pick {
                parent_run_id,
                journey_ids,
                agent,
                timeout,
                json,
            } => cmd_journey_pick(&parent_run_id, &journey_ids, agent.as_deref(), timeout, json).await,
            JourneyCmd::Refine {
                run_id,
                text,
                agent,
                wait,
                timeout,
                json,
            } => cmd_journey_refine(&run_id, &text, agent.as_deref(), wait, timeout, json).await,
            JourneyCmd::Status {
                run_id,
                wait,
                json,
                timeout,
            } => cmd_journey_status(&run_id, wait, json, timeout).await,
        },
        Cmd::PrReview {
            base,
            path,
            manifest,
            repo,
            design_system,
            workspace,
            pr,
            scope,
            agent,
            timeout,
            json,
        } => {
            pr_review::cmd_pr_review(pr_review::PrReviewArgs {
                base,
                path,
                manifest,
                repo,
                design_system,
                workspace,
                pr,
                scope,
                agent,
                timeout,
                json,
            })
            .await
        }
        Cmd::Propose {
            project_ref,
            project,
            workspace,
            repo,
            host,
            base,
            states,
            unit,
            destination,
            team,
            parent,
            message,
            agent,
            out,
            wait,
            timeout,
            json,
        } => {
            cmd_propose(
                ProjectArg::new(project_ref, project, workspace),
                &repo,
                host.as_deref(),
                base.as_deref(),
                proposal_state(&states, unit.as_deref())?,
                &destination,
                team.as_deref(),
                parent.as_deref(),
                message.as_deref(),
                agent.as_deref(),
                out.as_deref(),
                wait,
                timeout,
                json,
            )
            .await
        }
        Cmd::Export {
            project_ref,
            project,
            workspace,
            repo,
            host,
            base,
            states,
            export_as,
            verify_cmd,
            allow_dependency_changes,
            agent,
            message,
            wait,
            timeout,
            json,
        } => {
            cmd_export(
                ProjectArg::new(project_ref, project, workspace),
                repo.as_deref(),
                host.as_deref(),
                &base,
                export_as,
                &states,
                verify_cmd.as_deref(),
                allow_dependency_changes,
                message.as_deref(),
                agent.as_deref(),
                wait,
                timeout,
                json,
            )
            .await
        }
        Cmd::Config { command } => match command {
            ConfigCmd::Get { key } => cmd_config_get(&key),
            ConfigCmd::Set { key, value } => cmd_config_set(&key, &value),
            ConfigCmd::Unset { key } => cmd_config_unset(&key),
            ConfigCmd::List { json } => cmd_config_list(json),
        },
        Cmd::Local { command } => match command {
            LocalCmd::Start { bundle, no_open, port } => cmd_local_stack_start(bundle, no_open, port).await,
            LocalCmd::Stop => cmd_local_stack_stop(),
            LocalCmd::Status { json } => cmd_local_stack_status(json),
            LocalCmd::ServeFolder { run, kind, folder, check, exit_with_parent } => {
                let root = resolve_servable_folder(&folder)?;
                if check {
                    println!("{}", root.display());
                    return Ok(());
                }
                cmd_local_serve_folder(
                    run.unwrap_or_default(),
                    kind.unwrap_or_default(),
                    root,
                    exit_with_parent,
                )
                .await
            }
            LocalCmd::BindFolder {
                workspace,
                design_system,
                folder,
                manifest_path,
            } => cmd_local_bind_folder(workspace, design_system, folder, manifest_path),
            LocalCmd::ResolveFolder { design_system } => cmd_local_resolve_folder(&design_system),
            LocalCmd::ApplyFolder {
                run,
                folder,
                exit_with_parent,
            } => {
                let root = resolve_servable_folder(&folder)?;
                cmd_local_apply_folder(run, root, exit_with_parent).await
            }
            LocalCmd::MachineStatus => cmd_local_machine_status(),
            LocalCmd::SetSyncFolder { folder } => cmd_local_set_sync_folder(folder),
            LocalCmd::ProjectFolders => {
                let found = statecraft_sync_core::settings::load_sync_folder()
                    .map(|root| statecraft_sync_core::project_import::list(&root))
                    .unwrap_or_default();
                println!("{}", serde_json::to_string(&found)?);
                Ok(())
            }
            LocalCmd::ReadProjectFolder { folder } => {
                let project = statecraft_sync_core::project_import::read(&folder)?;
                println!("{}", serde_json::to_string(&project)?);
                Ok(())
            }
            LocalCmd::ProjectFolderImported { folder } => {
                match statecraft_sync_core::settings::load_sync_folder() {
                    Some(root) => statecraft_sync_core::folder_links::mark_imported(&root, &folder),
                    None => Ok(()),
                }
            }
            LocalCmd::SyncNow => cmd_local_sync_now(),
            LocalCmd::LiveList => cmd_local_live_list(),
            LocalCmd::LiveRegister {
                workspace,
                slug,
                repo_root,
                manifest_path,
            } => cmd_local_live_register(workspace, slug, repo_root, manifest_path).await,
            LocalCmd::LiveBuild { workspace, slug } => cmd_local_live_build(&workspace, &slug),
            LocalCmd::LiveUnregister {
                workspace,
                slug,
            } => cmd_local_live_unregister(&workspace, &slug).await,
            LocalCmd::RunSetupCommand { workspace, slug, manifest, repo_root, run, cwd } => {
                let target = match (workspace, slug, manifest, repo_root) {
                    (Some(workspace), Some(slug), None, None) => {
                        SetupTarget::Registered { workspace, slug }
                    }
                    (None, None, Some(manifest), Some(repo_root)) => {
                        SetupTarget::Import { manifest, repo_root }
                    }
                    _ => anyhow::bail!(
                        "Pass --workspace and --slug, or --manifest and --repo-root"
                    ),
                };
                cmd_local_run_setup_command(&target, &run, &cwd).await
            }
            LocalCmd::ChangeRequestCli { host } => cmd_local_change_request_cli(&host).await,
            LocalCmd::CheckOpenPath { path } => cmd_local_check_open_path(&path),
            LocalCmd::ManifestSlug { manifest } => cmd_local_manifest_slug(&manifest),
            LocalCmd::RunAgent {
                run_id,
                client,
                folder,
                workspace,
                task_json,
            } => cmd_local_run_agent(run_id, client, folder, workspace, task_json).await,
        },
    }
}

/// The server `statecraft login` signs in to: its backend and the editor
/// that serves its sign-in page. The two must belong to the same server,
/// because the page mints the ticket on its own backend and a mismatched pair
/// gives a ticket the redemption cannot find.
#[derive(Debug, Clone, PartialEq, Eq)]
struct LoginTarget {
    backend_url: String,
    site_url: String,
}

/// The text shown when `statecraft login` has no address to sign in to.
const LOGIN_NEEDS_ADDRESS: &str = "Give the address of your team's Statecraft server, for example \
     `statecraft login https://editor.example.com`. To use Statecraft on this computer only, \
     run `statecraft local start`.";

/// Decide which server `statecraft login` signs in to.
///
/// 1. An address given on the command line, as found from that server. The
///    environment variables are ignored, so they cannot pair this server
///    with a different backend.
/// 2. `VITE_BACKEND_URL`, with the sign-in page from `STATECRAFT_SITE_URL`
///    or the saved server. These are for working on Statecraft itself.
/// 3. The saved server, including Statecraft on this computer.
/// 4. In a development build, the compiled-in addresses.
///
/// Anything else is an error that asks for an address.
fn login_target(
    given: Option<statecraft_sync_core::deployment::DeploymentOverride>,
    saved: Option<statecraft_sync_core::deployment::DeploymentOverride>,
    env_backend_url: Option<String>,
    env_site_url: Option<String>,
    dev_build: bool,
) -> Result<LoginTarget> {
    use statecraft_sync_core::build_info;
    if let Some(found) = given {
        return Ok(LoginTarget {
            backend_url: found.backend_url,
            site_url: found.site_url,
        });
    }
    let saved_site = saved.as_ref().map(|o| o.site_url.clone());
    if let Some(backend_url) = env_backend_url {
        let site_url = env_site_url
            .or(saved_site)
            .unwrap_or_else(|| build_info::DEFAULT_SITE_URL.to_string());
        return Ok(LoginTarget {
            backend_url,
            site_url,
        });
    }
    if let Some(o) = saved {
        return Ok(LoginTarget {
            backend_url: o.backend_url,
            site_url: env_site_url.unwrap_or(o.site_url),
        });
    }
    if dev_build {
        return Ok(LoginTarget {
            backend_url: build_info::DEFAULT_BACKEND_URL.to_string(),
            site_url: env_site_url.unwrap_or_else(|| build_info::DEFAULT_SITE_URL.to_string()),
        });
    }
    bail!("{LOGIN_NEEDS_ADDRESS}")
}

/// An environment variable's value, or `None` when it is unset or empty.
fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

/// Turn the server's answer to a password sign-in for an unknown email into
/// a step the user can take. Other errors pass through unchanged.
fn password_sign_in_error(err: anyhow::Error, site_url: &str) -> anyhow::Error {
    if format!("{err:#}").contains("InvalidAccountId") {
        return anyhow::anyhow!(
            "There is no account for that email. Create an account in your browser at \
             {site_url}, then run this again."
        );
    }
    err
}

async fn cmd_login(
    target: LoginTarget,
    email: Option<String>,
    no_browser: bool,
    port: Option<u16>,
) -> Result<()> {
    // Which sign-in path to take. The browser handoff is the default because it
    // is the only one that covers Google and GitHub accounts. The password flow
    // stays for the cases a browser cannot serve: an explicit `--email`, a
    // password already in the environment, and anything headless such as CI
    // or an agent, where the loopback redirect has nothing to redirect to.
    //
    // `--no-browser` and `--port` override the headless inference, because they
    // are themselves the headless answer: printing the URL and listening on a
    // port is how you sign in over an `ssh -L` tunnel, and it is the only route
    // for an account with no password. Inferring password-flow from a missing
    // TTY there would ignore the flags and then demand an `--email` the user
    // does not have.
    let browser_requested = no_browser || port.is_some();
    let password_flow = email.is_some()
        || (!browser_requested
            && (std::env::var("STATECRAFT_PASSWORD").is_ok_and(|p| !p.is_empty())
                || !can_prompt()));
    if !password_flow {
        let stored = browser_login::sign_in_via_browser(
            &target.backend_url,
            &target.site_url,
            !no_browser,
            port.unwrap_or(0),
        )
        .await?;
        auth::save(&stored)?;
        println!("Signed in. Session saved for {}", stored.deployment_url);
        return Ok(());
    }

    let email = match email {
        Some(e) => e,
        None => {
            if !can_prompt() {
                bail!(
                    "--email is required in non-interactive mode. \
                     Pass `--email <address>` (and provide the password via the \
                     `STATECRAFT_PASSWORD` env var)."
                );
            }
            rprompt("Email: ")?
        }
    };
    let password = match std::env::var("STATECRAFT_PASSWORD") {
        Ok(p) if !p.is_empty() => p,
        _ => {
            if !can_prompt() {
                bail!(
                    "Password not provided in non-interactive mode. \
                     Set the `STATECRAFT_PASSWORD` env var, or run interactively."
                );
            }
            rpassword::prompt_password("Password: ").context("reading password")?
        }
    };

    let client = BackendHttpClient::new(&target.backend_url);
    let result = client
        .sign_in_password(&email, &password, SignInFlow::SignIn)
        .await
        .map_err(|e| password_sign_in_error(e, &target.site_url))?;
    let tokens = result.tokens.ok_or_else(|| {
        anyhow::anyhow!(
            "The server needs a code from your email to finish signing in. \
             Run `statecraft login` without `--email` to sign in in your browser."
        )
    })?;
    let stored = StoredAuth {
        deployment_url: client.base_url().to_string(),
        token: tokens.token,
        refresh_token: tokens.refresh_token,
        user_id: None,
        expired: false,
        expired_at_ms: None,
    };
    auth::save(&stored)?;
    println!("Signed in. Token saved for {}", stored.deployment_url);
    Ok(())
}

/// How `statecraft sync` was asked to run.
#[derive(Debug, Clone, Copy, Default)]
struct SyncOptions {
    /// Sign in as the local stack's user (see `Cmd::Sync::local`).
    local: bool,
    /// Stop when the parent process goes away.
    exit_with_parent: bool,
}

/// Where `sync --local` gets its session: the local stack's single-user
/// sign-in, which needs no password and can be repeated whenever the session
/// is gone.
struct LocalSignIn {
    backend_url: String,
    secret: String,
}

impl LocalSignIn {
    fn from_env() -> Result<Self> {
        let secret = ENV_LOCAL_SIGNIN_SECRET.get().cloned().context(
            "needs STATECRAFT_LOCAL_SIGNIN_SECRET; this command is started by the local stack",
        )?;
        let backend_url = ENV_LOCAL_BACKEND_URL
            .get()
            .cloned()
            .unwrap_or_else(statecraft_sync_core::deployment::backend_url);
        Ok(Self { backend_url, secret })
    }

    /// Sign in and save the session to `cli-auth.json`.
    async fn sign_in(&self) -> Result<StoredAuth> {
        let client = BackendHttpClient::new(&self.backend_url);
        let result = client.sign_in_local(&self.secret).await?;
        let tokens = result
            .tokens
            .ok_or_else(|| anyhow::anyhow!("local sign-in returned no tokens"))?;
        let stored = StoredAuth {
            deployment_url: client.base_url().to_string(),
            token: tokens.token,
            refresh_token: tokens.refresh_token,
            user_id: None,
            expired: false,
            expired_at_ms: None,
        };
        auth::save(&stored)?;
        Ok(stored)
    }
}

/// Canonicalize a folder a page chose, and refuse one too broad to be a
/// project (the same rule as the desktop app's picker).
fn resolve_servable_folder(folder: &Path) -> Result<PathBuf> {
    let root = std::fs::canonicalize(folder)
        .map_err(|_| anyhow::anyhow!("There is no folder at {}", folder.display()))?;
    if !root.is_dir() {
        bail!("{} is a file, not a folder", root.display());
    }
    if statecraft_sync_core::folder_serve::is_dangerous_import_root(&root) {
        bail!("Choose a project folder, not your home folder or a system folder");
    }
    Ok(root)
}

/// `statecraft local serve-folder`: the browser's way to serve a folder to an
/// import run, as the desktop app's `start_folder_import_serve` is the app's.
///
/// The local stack starts this when the editor page asks it to (see
/// `scripts/local/lib/localApi.mjs`, which checks the page is the editor). The
/// page chose the folder, so this refuses a root too broad to be a project,
/// exactly as the desktop picker does. Everything else that protects the folder
/// (confinement, the secret deny-list, the `.gitignore` prune, the size cap)
/// lives in `folder_serve` and applies unchanged.
///
/// Prints `serving` on stdout once the grant is authorized, so the stack can
/// tell the editor the serve started or show it why not. The session is held
/// in memory only: writing it to `cli-auth.json` would rotate a refresh token
/// that `sync --local` also uses.
async fn cmd_local_serve_folder(
    run_id: String,
    kind: String,
    root: PathBuf,
    exit_with_parent: bool,
) -> Result<()> {
    use std::io::Write as _;
    let local = LocalSignIn::from_env()?;
    let shutdown = sync_shutdown_signal(exit_with_parent);

    let client = BackendHttpClient::new(&local.backend_url);
    let tokens = client
        .sign_in_local(&local.secret)
        .await?
        .tokens
        .ok_or_else(|| anyhow::anyhow!("local sign-in returned no tokens"))?;
    let client = client
        .with_token(tokens.token)
        .with_refresh_token(tokens.refresh_token);
    // Local mode: the worker on this machine reads the folder directly, so the
    // path goes on the run and nothing is served over the relay.
    if statecraft_sync_core::folder_serve::record_local_folder_if_local(
        &client, &run_id, &kind, &root,
    )
    .await
    .context("Could not start serving the folder")?
    {
        println!("serving");
        let _ = std::io::stdout().flush();
        return Ok(());
    }
    let grant = client
        .authorize_folder_serve(&run_id, &kind)
        .await
        .context("Could not start serving the folder")?;
    println!("serving");
    let _ = std::io::stdout().flush();

    tokio::select! {
        result = statecraft_sync_core::folder_serve::serve_folder_run_with_grant(
            &client, &run_id, &kind, &root, grant,
        ) => result,
        why = shutdown => {
            eprintln!("→ stopped serving the folder ({why})");
            Ok(())
        }
    }
}

fn cmd_local_bind_folder(
    workspace_id: String,
    design_system_id: String,
    folder: PathBuf,
    manifest_path: Option<String>,
) -> Result<()> {
    let root = resolve_servable_folder(&folder)?;
    let manifest = manifest_path.unwrap_or_default().trim().to_string();
    if !manifest.is_empty()
        && !statecraft_sync_core::folder_sources::manifest_exists(&root, &manifest)
    {
        bail!("Couldn't find {manifest} in that folder — is it the right repository?");
    }
    let label = root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "folder".to_string());
    let recorded_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    statecraft_sync_core::folder_sources::upsert(
        statecraft_sync_core::folder_sources::FolderSourceEntry {
            workspace_id,
            design_system_id,
            root,
            manifest_path: manifest,
            label,
            recorded_at,
        },
    )?;
    Ok(())
}

fn cmd_local_resolve_folder(design_system_id: &str) -> Result<()> {
    let entry = statecraft_sync_core::folder_sources::resolve(design_system_id)?;
    let out = entry.map(|e| {
        serde_json::json!({
            "root": e.root.to_string_lossy().to_string(),
            "label": e.label,
            "manifestPath": e.manifest_path,
        })
    });
    println!("{}", serde_json::to_string(&out)?);
    Ok(())
}

/// Whether a planned file is new to the folder: the worker marked it as one,
/// or nothing is at its path yet. The approval screen for a code handoff uses
/// the same rule.
fn planned_file_is_new(root: &Path, f: &statecraft_sync_core::folder_apply::PlannedFile) -> bool {
    f.create || std::fs::symlink_metadata(root.join(&f.rel)).is_err()
}

/// "1 changed file, 2 new files", as the approval screen counts them.
fn apply_confirm_summary(new: usize, changed: usize) -> String {
    let plural = |n: usize| if n == 1 { "" } else { "s" };
    format!("{changed} changed file{}, {new} new file{}", plural(changed), plural(new))
}

/// The `confirm {…}` frame `statecraft local apply-folder` prints before it
/// writes. `newFiles` lists the new files again, so the prompt can mark them.
fn apply_confirm_frame(
    label: &str,
    root: &Path,
    files: &[statecraft_sync_core::folder_apply::PlannedFile],
) -> serde_json::Value {
    let paths: Vec<&str> = files.iter().map(|f| f.rel.as_str()).collect();
    let new_files: Vec<&str> = files
        .iter()
        .filter(|f| planned_file_is_new(root, f))
        .map(|f| f.rel.as_str())
        .collect();
    let summary = apply_confirm_summary(new_files.len(), files.len() - new_files.len());
    serde_json::json!({
        "label": label,
        "files": paths,
        "newFiles": new_files,
        "summary": summary,
    })
}

/// The same confirmation for a person in a terminal, with each new file
/// marked "(new)".
fn apply_confirm_text(
    label: &str,
    root: &Path,
    files: &[statecraft_sync_core::folder_apply::PlannedFile],
) -> String {
    let new = files.iter().filter(|f| planned_file_is_new(root, f)).count();
    let mut out = format!(
        "Statecraft wants to write {} file{} into {label}: {}.\n",
        files.len(),
        if files.len() == 1 { "" } else { "s" },
        apply_confirm_summary(new, files.len() - new),
    );
    for f in files {
        if planned_file_is_new(root, f) {
            out.push_str(&format!("  {} (new)\n", f.rel));
        } else {
            out.push_str(&format!("  {}\n", f.rel));
        }
    }
    out.push_str("Type approve and press Enter to write them. Anything else cancels.");
    out
}

/// `statecraft local apply-folder`: the browser's counterpart to the desktop
/// app's `start_component_apply`.
///
/// Every static and filesystem write guard in `folder_apply` runs here on the
/// user's machine, including `derive_ds_source_tree` from the local manifest.
/// When an `apply_plan` clears those checks, this prints one `confirm {…}`
/// JSON line on stdout and waits for `approve` on stdin (`localApi.mjs` relays
/// the editor's confirmation modal). Anything other than `approve` — including
/// EOF or an unanswered prompt — declines the write.
async fn cmd_local_apply_folder(
    run_id: String,
    root: PathBuf,
    exit_with_parent: bool,
) -> Result<()> {
    use std::io::Write as _;
    let local = LocalSignIn::from_env()?;
    let shutdown = sync_shutdown_signal(exit_with_parent);

    let client = BackendHttpClient::new(&local.backend_url);
    let tokens = client
        .sign_in_local(&local.secret)
        .await?
        .tokens
        .ok_or_else(|| anyhow::anyhow!("local sign-in returned no tokens"))?;
    let client = client
        .with_token(tokens.token)
        .with_refresh_token(tokens.refresh_token);
    let local = client
        .local_single_user()
        .await
        .context("Could not start serving the folder")?;
    let grant = if local {
        None
    } else {
        Some(
            client
                .authorize_folder_serve(&run_id, "componentApply")
                .await
                .context("Could not start serving the folder")?,
        )
    };

    let staging = statecraft_sync_core::folder_apply::apply_state_dir("apply-staging", &run_id)?;
    let allowed_prefixes = statecraft_sync_core::folder_apply::derive_ds_source_tree(&root);
    let folder_label = root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "folder".to_string());

    let confirm_root = root.clone();
    let confirm: statecraft_sync_core::folder_apply::ConfirmApply = std::sync::Arc::new(
        move |files: Vec<statecraft_sync_core::folder_apply::PlannedFile>| {
            let label = folder_label.clone();
            let root = confirm_root.clone();
            Box::pin(async move {
                use std::io::IsTerminal as _;
                let payload = apply_confirm_frame(&label, &root, &files);
                println!("confirm {payload}");
                let _ = std::io::stdout().flush();
                // A person running the command in a terminal reads the list
                // with each new file marked, rather than the JSON frame.
                if std::io::stdin().is_terminal() {
                    eprintln!("{}", apply_confirm_text(&label, &root, &files));
                }
                tokio::task::spawn_blocking(|| {
                    let mut line = String::new();
                    match std::io::stdin().read_line(&mut line) {
                        Ok(n) if n > 0 => line.trim() == "approve",
                        _ => false,
                    }
                })
                .await
                .unwrap_or(false)
            })
                as std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send>>
        },
    );

    let session = statecraft_sync_core::folder_apply::ApplySession {
        allowed_prefixes,
        staging_dir: staging,
        plan: Vec::new(),
        confirmed: false,
        confirm,
    };

    let Some(grant) = grant else {
        // Local mode: the worker writes its plan and the bodies to a mailbox
        // on this machine, and the same vetting and confirmation run here.
        let mailbox =
            statecraft_sync_core::folder_apply::apply_state_dir("apply-mailbox", &run_id)?;
        statecraft_sync_core::folder_serve::prepare_apply_mailbox(&mailbox)?;
        let canonical = std::fs::canonicalize(&root)
            .with_context(|| format!("resolving folder {}", root.display()))?;
        client
            .record_local_folder(&run_id, "componentApply", &canonical, Some(&mailbox))
            .await
            .context("Could not start serving the folder")?;
        println!("serving");
        let _ = std::io::stdout().flush();
        return tokio::select! {
            result = statecraft_sync_core::folder_serve::apply_via_mailbox(
                &canonical, &run_id, &mailbox, session,
            ) => result,
            why = shutdown => {
                eprintln!("→ stopped waiting for the change ({why})");
                Ok(())
            }
        };
    };

    println!("serving");
    let _ = std::io::stdout().flush();

    tokio::select! {
        result = statecraft_sync_core::folder_serve::serve_folder_run_with_grant_and_mode(
            &client,
            &run_id,
            "componentApply",
            &root,
            grant,
            statecraft_sync_core::folder_apply::ServeMode::Apply(session),
        ) => result,
        why = shutdown => {
            eprintln!("→ stopped serving the folder ({why})");
            Ok(())
        }
    }
}

fn build_local_machine_status_json() -> serde_json::Value {
    use statecraft_sync_core::daemon_status::{self, DaemonState, StartupPhase};
    use statecraft_sync_core::sync_daemon::{StatusSnapshot, WatcherStatus};

    let cli_path = std::env::current_exe()
        .ok()
        .map(|p| p.to_string_lossy().to_string());

    let configured_folder = statecraft_sync_core::settings::load_sync_folder()
        .map(|p| p.display().to_string());
    let live_hb = daemon_status::read().filter(|s| daemon_status::pid_alive(s.pid));
    let sync_running = live_hb.is_some();

    let mut snap = if let Some(status) = live_hb {
        if let Some(mut s) = status.status.clone() {
            if status.classify(daemon_status::now_ms(), true) == DaemonState::Wedged {
                s.watcher.degraded = true;
            }
            s
        } else {
            StatusSnapshot {
                signed_in: true,
                email_hint: None,
                deployment_url: None,
                folder: configured_folder.clone(),
                projects: Vec::new(),
                workspaces: Vec::new(),
                auth_expired: false,
                projects_loaded: false,
                startup: status.startup.unwrap_or(StartupPhase::Starting),
                projects_error: None,
                last_sync_at_ms: None,
                watcher: WatcherStatus {
                    running: false,
                    root: None,
                    last_event_age_ms: None,
                    degraded: false,
                    sync_root_missing: false,
                    restarts: 0,
                    panics: 0,
                },
            }
        }
    } else {
        StatusSnapshot {
            signed_in: true,
            email_hint: None,
            deployment_url: None,
            folder: configured_folder.clone(),
            projects: Vec::new(),
            workspaces: Vec::new(),
            auth_expired: false,
            projects_loaded: false,
            startup: StartupPhase::Starting,
            projects_error: None,
            last_sync_at_ms: None,
            watcher: WatcherStatus {
                running: false,
                root: None,
                last_event_age_ms: None,
                degraded: false,
                sync_root_missing: false,
                restarts: 0,
                panics: 0,
            },
        }
    };

    // Reflect a newly saved sync folder immediately while the background sync
    // process is still adopting the SIGUSR1 change.
    if configured_folder.is_some() && snap.folder != configured_folder {
        snap.folder = configured_folder;
        snap.projects_loaded = false;
    }

    let mut out = serde_json::to_value(&snap).unwrap_or_else(|_| serde_json::json!({}));
    if let Some(obj) = out.as_object_mut() {
        obj.insert(
            "sync_process_running".to_string(),
            serde_json::Value::Bool(sync_running),
        );
        obj.insert(
            "cli_path".to_string(),
            cli_path
                .map(serde_json::Value::String)
                .unwrap_or(serde_json::Value::Null),
        );
    }
    out
}

fn signal_running_sync_daemon() {
    use statecraft_sync_core::daemon_status;
    if let Some(status) = daemon_status::read().filter(|s| daemon_status::pid_alive(s.pid)) {
        let _ = daemon_status::signal_sync_now(status.pid);
    }
}

fn cmd_local_machine_status() -> Result<()> {
    println!("{}", serde_json::to_string(&build_local_machine_status_json())?);
    Ok(())
}

fn cmd_local_set_sync_folder(raw: PathBuf) -> Result<()> {
    std::fs::create_dir_all(&raw)
        .with_context(|| format!("creating sync folder {}", raw.display()))?;
    let canon = raw
        .canonicalize()
        .with_context(|| format!("resolving sync folder {}", raw.display()))?;
    if !canon.is_dir() {
        bail!("Not a folder: {}", canon.display());
    }
    if statecraft_sync_core::folder_serve::is_dangerous_import_root(&canon) {
        bail!("Choose a dedicated sync folder (for example ~/Statecraft), not your home or system root.");
    }
    statecraft_sync_core::settings::choose_sync_folder(&canon)?;
    signal_running_sync_daemon();
    println!("{}", serde_json::to_string(&build_local_machine_status_json())?);
    Ok(())
}

fn cmd_local_sync_now() -> Result<()> {
    signal_running_sync_daemon();
    println!("{}", serde_json::to_string(&build_local_machine_status_json())?);
    Ok(())
}

/// `statecraft sync now`: the same signal as `local sync-now`, with plain
/// output and a non-zero exit when there is no sync to ask.
fn cmd_sync_now() -> Result<()> {
    use statecraft_sync_core::daemon_status;
    let Some(status) = daemon_status::read().filter(|s| daemon_status::pid_alive(s.pid)) else {
        bail!(
            "Sync is not running on this computer. Start it with the desktop app, \
             `statecraft local start` or `statecraft sync <folder>`."
        );
    };
    daemon_status::signal_sync_now(status.pid)?;
    println!(
        "Asked sync to send and fetch changes now. Run `statecraft sync status` \
         to check the result."
    );
    Ok(())
}

fn manifest_install_json(
    manifest: Option<&statecraft_sync_core::live_source::manifest::Manifest>,
) -> serde_json::Value {
    match manifest {
        Some(m) => {
            let aliases: Vec<serde_json::Value> = m
                .aliases
                .iter()
                .map(|a| {
                    let p = match &a.target {
                        statecraft_sync_core::importer::bundler::AliasTarget::Path(p) => p.clone(),
                        statecraft_sync_core::importer::bundler::AliasTarget::Source(_) => {
                            "<inline source>".to_string()
                        }
                    };
                    serde_json::json!({ "name": a.name, "path": p })
                })
                .collect();
            let globals: Vec<String> = m
                .tailwind_build
                .as_ref()
                .map(|t| t.globals_css.iter().map(|p| p.display().to_string()).collect())
                .unwrap_or_default();
            let tw_config = m
                .tailwind_build
                .as_ref()
                .and_then(|t| t.config.as_ref())
                .map(|p| p.display().to_string());
            let tw_mode = m.tailwind_build.as_ref().map(|t| t.mode.clone());
            serde_json::json!({
                "installCwd": m.install.install_cwd,
                "installCommand": m.install.install_command,
                "packageManager": m.install.package_manager,
                "skipInstall": m.install.skip_install,
                "runInstallScripts": m.install.run_install_scripts,
                "workspaceBuildCommand": m.install.workspace_build_command,
                "scssShared": m.scss_shared,
                "scssLoadPaths": m.scss_load_paths,
                "aliases": aliases,
                "tailwindMode": tw_mode,
                "tailwindGlobalsCss": globals,
                "tailwindConfig": tw_config,
            })
        }
        None => serde_json::json!({
            "installCwd": null,
            "installCommand": null,
            "packageManager": null,
            "skipInstall": false,
            "runInstallScripts": false,
            "workspaceBuildCommand": null,
            "scssShared": [],
            "scssLoadPaths": [],
            "aliases": [],
            "tailwindMode": null,
            "tailwindGlobalsCss": [],
            "tailwindConfig": null,
        }),
    }
}

fn cmd_local_live_list() -> Result<()> {
    use statecraft_sync_core::daemon_status;
    use statecraft_sync_core::live_source::manifest::load_manifest as core_load_manifest;
    use statecraft_sync_core::live_source::registry;
    use statecraft_sync_core::live_status;

    let live_workspaces = live_status::read()
        .filter(|l| daemon_status::pid_alive(l.pid))
        .map(|l| l.workspaces)
        .unwrap_or_default();

    let all_registry = registry::read().unwrap_or_default();
    let sync_root = statecraft_sync_core::settings::load_sync_folder();
    let mut seen_pairs: std::collections::HashSet<(String, String)> =
        std::collections::HashSet::new();
    let mut rows: Vec<(String, String, serde_json::Value)> = Vec::new();

    for ws in live_workspaces {
        let workspace_id = ws.workspace_id.clone();
        let workspace_slug = ws.slug.clone();
        let workspace_name = ws.name.clone();
        let ds_folder = ws.ds_folder.clone();
        let status_md_path = ds_folder.join("_status.md").display().to_string();

        for ds in ws.rows {
            if ds.builtin_key.is_some() {
                continue;
            }
            let reg_entry = if ds.is_local {
                all_registry
                    .iter()
                    .find(|e| e.workspace_id == workspace_id && e.slug == ds.slug)
            } else {
                None
            };

            if reg_entry.is_some() {
                seen_pairs.insert((workspace_id.clone(), ds.slug.clone()));
            }

            let row_json = match reg_entry {
                Some(entry) => {
                    let manifest =
                        entry.manifest_abs().and_then(|p| core_load_manifest(&p).ok());
                    let framework = manifest
                        .as_ref()
                        .map(|m| m.build.framework.as_str().to_string())
                        .unwrap_or_else(|| "react".to_string());
                    let entry_display = manifest
                        .as_ref()
                        .map(|m| m.build.entry_abs.display().to_string());
                    let frame_display = manifest
                        .as_ref()
                        .and_then(|m| m.build.frame_abs.as_ref().map(|p| p.display().to_string()));
                    let install = manifest_install_json(manifest.as_ref());

                    serde_json::json!({
                        "designSystemId": ds.id,
                        "workspaceId": workspace_id,
                        "workspaceSlug": workspace_slug,
                        "workspaceName": workspace_name,
                        "slug": ds.slug,
                        "displayName": ds.display_name,
                        "category": "liveOnThisMachine",
                        "sourceKind": ds.source_kind,
                        "framework": framework,
                        "repoRoot": entry.repo_root.display().to_string(),
                        "repoRootExists": entry.repo_root.is_dir(),
                        "entry": entry_display,
                        "frameComponent": frame_display,
                        "install": install,
                        "status": ds.status,
                        "publishedBundle": ds.published_bundle,
                        "foreignPublishObservedAt": ds.foreign_publish_observed_at,
                        "buildPhase": ds.build_phase,
                        "lastBuild": ds.last_build,
                        "yamlPath": ds_folder.join(format!("{}.yaml", ds.slug)).display().to_string(),
                        "statusMdPath": status_md_path,
                        "manifestPath": entry.manifest_abs().map(|p| p.display().to_string()),
                        "createdAt": entry.created_at,
                        "updatedAt": ds.updated_at,
                    })
                }
                None => {
                    let category = if ds.is_local {
                        "liveBuiltElsewhere"
                    } else {
                        "external"
                    };
                    serde_json::json!({
                        "designSystemId": ds.id,
                        "workspaceId": workspace_id,
                        "workspaceSlug": workspace_slug,
                        "workspaceName": workspace_name,
                        "slug": ds.slug,
                        "displayName": ds.display_name,
                        "category": category,
                        "sourceKind": ds.source_kind,
                        "framework": null,
                        "repoRoot": null,
                        "repoRootExists": null,
                        "entry": null,
                        "frameComponent": null,
                        "install": null,
                        "status": ds.status,
                        "publishedBundle": ds.published_bundle,
                        "foreignPublishObservedAt": ds.foreign_publish_observed_at,
                        "buildPhase": ds.build_phase,
                        "lastBuild": ds.last_build,
                        "yamlPath": ds_folder.join(format!("{}.yaml", ds.slug)).display().to_string(),
                        "statusMdPath": status_md_path,
                        "manifestPath": null,
                        "createdAt": null,
                        "updatedAt": ds.updated_at,
                    })
                }
            };
            rows.push((workspace_slug.clone(), ds.slug.clone(), row_json));
        }
    }

    // Surface freshly-registered entries from `live-sources.json` even before
    // the sync process's next `live-status.json` tick lands (or when sync is
    // not currently running).
    for entry in all_registry {
        if seen_pairs.contains(&(entry.workspace_id.clone(), entry.slug.clone())) {
            continue;
        }
        let manifest = entry.manifest_abs().and_then(|p| core_load_manifest(&p).ok());
        let display_name = manifest
            .as_ref()
            .and_then(|m| m.name.clone())
            .unwrap_or_else(|| entry.slug.clone());
        let framework = manifest
            .as_ref()
            .map(|m| m.build.framework.as_str().to_string())
            .unwrap_or_else(|| "react".to_string());
        let entry_display = manifest
            .as_ref()
            .map(|m| m.build.entry_abs.display().to_string());
        let frame_display = manifest
            .as_ref()
            .and_then(|m| m.build.frame_abs.as_ref().map(|p| p.display().to_string()));
        let install = manifest_install_json(manifest.as_ref());
        let fallback_ds_folder = sync_root
            .as_ref()
            .map(|r| r.join("_design-systems"))
            .unwrap_or_else(|| entry.repo_root.clone());

        let row_json = serde_json::json!({
            "designSystemId": "",
            "workspaceId": entry.workspace_id,
            "workspaceSlug": "",
            "workspaceName": "",
            "slug": entry.slug,
            "displayName": display_name,
            "category": "liveOnThisMachine",
            "sourceKind": "live",
            "framework": framework,
            "repoRoot": entry.repo_root.display().to_string(),
            "repoRootExists": entry.repo_root.is_dir(),
            "entry": entry_display,
            "frameComponent": frame_display,
            "install": install,
            "status": null,
            "publishedBundle": null,
            "foreignPublishObservedAt": null,
            "buildPhase": null,
            "yamlPath": fallback_ds_folder.join(format!("{}.yaml", entry.slug)).display().to_string(),
            "statusMdPath": fallback_ds_folder.join("_status.md").display().to_string(),
            "manifestPath": entry.manifest_abs().map(|p| p.display().to_string()),
            "createdAt": entry.created_at,
            "updatedAt": 0.0,
        });
        rows.push((String::new(), entry.slug.clone(), row_json));
    }

    rows.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let values: Vec<serde_json::Value> = rows.into_iter().map(|(_, _, v)| v).collect();
    println!("{}", serde_json::to_string(&values)?);
    Ok(())
}

async fn cmd_local_live_register(
    workspace_id: String,
    slug: String,
    repo_root: PathBuf,
    manifest_path: String,
) -> Result<()> {
    use statecraft_sync_core::live_source::init::{
        init_live as core_init_live, InitLiveArgs as CoreInitLiveArgs,
        ManifestSource as CoreManifestSource,
    };

    let local = LocalSignIn::from_env()?;
    let client = BackendHttpClient::new(&local.backend_url);
    let tokens = client
        .sign_in_local(&local.secret)
        .await?
        .tokens
        .ok_or_else(|| anyhow::anyhow!("local sign-in returned no tokens"))?;
    let client = client
        .with_token(tokens.token)
        .with_refresh_token(tokens.refresh_token);

    let outcome = core_init_live(CoreInitLiveArgs {
        client: &client,
        workspace_id,
        repo_root,
        slug,
        manifest: CoreManifestSource::Existing {
            manifest_path: PathBuf::from(manifest_path),
        },
    })
    .await?;

    signal_running_sync_daemon();

    let out = serde_json::json!({
        "designSystemId": outcome.design_system_id,
        "slug": outcome.slug,
        "alreadyInitialised": outcome.already_initialised,
        "manifestPath": outcome.manifest_path,
        "generatedManifest": outcome.generated_manifest,
    });
    println!("{}", serde_json::to_string(&out)?);
    Ok(())
}

fn cmd_local_live_build(workspace_id: &str, slug: &str) -> Result<()> {
    let touched =
        statecraft_sync_core::live_source::manual_trigger::touch_entry_for_slug(workspace_id, slug)?;
    let out = serde_json::json!({
        "touchedPath": touched.display().to_string(),
    });
    println!("{}", serde_json::to_string(&out)?);
    Ok(())
}

/// Run an offered setup command for a registered design system. Nothing runs
/// unless `setup_command::prepare_registered` rebuilds the same command from
/// the repo's declared fields.
/// What a setup command is run for.
enum SetupTarget {
    /// A design system registered on this computer.
    Registered { workspace: String, slug: String },
    /// A folder import that is not registered yet, with the manifest it
    /// built with.
    Import { manifest: PathBuf, repo_root: PathBuf },
}

async fn cmd_local_run_setup_command(target: &SetupTarget, command: &str, cwd: &Path) -> Result<()> {
    use statecraft_sync_core::setup_command;
    let (cmd, manifest) = match target {
        SetupTarget::Registered { workspace, slug } => {
            setup_command::prepare_registered(workspace, slug, command, cwd)
        }
        SetupTarget::Import { manifest, repo_root } => {
            setup_command::prepare_import_run(manifest, repo_root, command, cwd)
        }
    }
    .map_err(anyhow::Error::msg)?;
    let ok = setup_command::run(&cmd, &manifest, |line| println!("out {line}"))
        .await
        .with_context(|| format!("starting `{}` in {}", cmd.command, cmd.cwd.display()))?;
    if !ok {
        println!("done failed");
        std::process::exit(1);
    }
    println!("done ok");
    if let SetupTarget::Registered { workspace, slug } = target {
        if let Err(err) = manual_trigger::touch_entry_for_slug(workspace, slug) {
            eprintln!("The command worked, but the build did not start again: {err:#}");
        }
    }
    Ok(())
}

async fn clear_personal_dev_server_when_no_daemon(workspace_id: &str, slug: &str) {
    if statecraft_sync_core::sync_lock::current_holder().is_some() {
        return;
    }
    let Ok(client) = signed_in_client() else { return };
    if let Ok(Some(meta)) = client.get_design_system_meta_by_slug(workspace_id, slug).await {
        let _ = client.set_dev_server(&meta.id, None).await;
    }
}

async fn cmd_local_live_unregister(workspace_id: &str, slug: &str) -> Result<()> {
    let outcome = statecraft_sync_core::live_source::manage::unregister_live(workspace_id, slug)?;
    signal_running_sync_daemon();
    // The JSON line on stdout is the result. A dev server that did not stop
    // is reported on stderr and does not fail the removal.
    if let Err(err) = statecraft_sync_core::importer::dev_server::stop_for_removed_source(workspace_id, slug).await {
        eprintln!("{err:#}");
    }
    clear_personal_dev_server_when_no_daemon(workspace_id, slug).await;
    let out = serde_json::json!({
        "registryRemoved": outcome.registry_removed,
        "repoRoot": outcome.registry_entry.repo_root.display().to_string(),
    });
    println!("{}", serde_json::to_string(&out)?);
    Ok(())
}

async fn cmd_local_change_request_cli(host: &str) -> Result<()> {
    use statecraft_sync_core::change_request_cli::{check, ChangeRequestHost};
    let host = ChangeRequestHost::parse(host)
        .ok_or_else(|| anyhow::anyhow!("Expected --host github or --host gitlab"))?;
    println!("{}", serde_json::to_string(&check(host).await)?);
    Ok(())
}

fn cmd_local_manifest_slug(manifest: &Path) -> Result<()> {
    let slug = statecraft_sync_core::live_source::manifest::read_slug(manifest)?;
    println!("{}", serde_json::json!({ "slug": slug }));
    Ok(())
}

fn cmd_local_check_open_path(raw: &Path) -> Result<()> {
    let canon = raw
        .canonicalize()
        .with_context(|| format!("path does not exist: {}", raw.display()))?;

    let mut allowed_roots: Vec<PathBuf> = Vec::new();
    if let Some(sync) = statecraft_sync_core::settings::load_sync_folder() {
        if let Ok(c) = sync.canonicalize() {
            allowed_roots.push(c);
        }
    }
    if let Ok(live_entries) = statecraft_sync_core::live_source::registry::read() {
        for e in live_entries {
            if let Ok(c) = e.repo_root.canonicalize() {
                allowed_roots.push(c);
            }
        }
    }
    if let Ok(folder_entries) = statecraft_sync_core::folder_sources::read() {
        for e in folder_entries {
            if let Ok(c) = e.root.canonicalize() {
                allowed_roots.push(c);
            }
        }
    }

    let permitted = allowed_roots.iter().any(|root| canon.starts_with(root));
    if !permitted {
        bail!("Path is outside Statecraft's configured sync folder and registered repositories.");
    }

    let out = serde_json::json!({
        "path": canon.display().to_string(),
        "isDir": canon.is_dir(),
    });
    println!("{}", serde_json::to_string(&out)?);
    Ok(())
}

async fn cmd_local_run_agent(
    run_id: Option<String>,
    client: String,
    folder: Option<PathBuf>,
    workspace: Option<String>,
    task_json: Option<String>,
) -> Result<()> {
    use std::io::Write;
    use statecraft_sync_core::local_agent_run::{
        start, stop_own_process_group, LocalAgentRunState, LocalAgentTaskOptions, StartAgentImportSpec,
    };

    let task: LocalAgentTaskOptions = match task_json.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => serde_json::from_str(raw).context("parsing --task-json")?,
        None => LocalAgentTaskOptions::default(),
    };

    let emit = std::sync::Arc::new(|snap: &statecraft_sync_core::local_agent_run::LocalAgentRunSnapshot| {
        if let Ok(line) = serde_json::to_string(snap) {
            let mut out = std::io::stdout().lock();
            let _ = writeln!(out, "snapshot {line}");
            let _ = out.flush();
        }
    });

    let (handle, mut fut) = start(StartAgentImportSpec {
        run_id,
        client_id: client,
        folder,
        workspace_ref: workspace,
        task,
        statecraft_bin: None,
        on_update: Some(emit),
        // The agent shares this command's process group. The editor starts
        // this command in a new group and stops the whole group on cancel.
        // A code handoff on a copy is the exception: its agent gets a group
        // of its own, which a cancel or SIGTERM stops.
        own_process_group: false,
        // A code handoff to a local folder waits for `approve`,
        // `approve-overwrite` or `decline` on standard input (see below).
        confirm_write_back: None,
    })?;
    let handle = std::sync::Arc::new(handle);

    // The answer to a code handoff's approval screen arrives on standard
    // input, one word per line. The editor's server relays it. When standard
    // input closes, the changes are declined, so a run with nobody to answer
    // never writes to the folder.
    {
        let handle = std::sync::Arc::clone(&handle);
        std::thread::spawn(move || {
            use statecraft_sync_core::handoff_copy::WriteBackDecision;
            let stdin = std::io::stdin();
            let mut line = String::new();
            loop {
                line.clear();
                match stdin.read_line(&mut line) {
                    Ok(0) | Err(_) => {
                        handle.respond(WriteBackDecision::Decline);
                        return;
                    }
                    Ok(_) => {
                        if let Some(decision) = WriteBackDecision::parse_line(&line) {
                            handle.respond(decision);
                        }
                    }
                }
            }
        });
    }

    // SIGTERM or SIGINT cancels the run: the agent is stopped, then this
    // command exits. Without this, stopping the command left the agent running.
    // A run cancelled in Statecraft ends by itself (`watch_run_for_cancel`).
    // Either way, a cancelled run then stops what is left of this command's
    // process group, such as the agent's MCP server and shell commands.
    let code = tokio::select! {
        _ = &mut fut => {
            if handle.snapshot().state == LocalAgentRunState::Cancelled {
                let _ = std::io::stdout().flush();
                stop_own_process_group();
            }
            return Ok(());
        }
        code = stop_signal() => code,
    };
    handle.cancel();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), &mut fut).await;
    let _ = std::io::stdout().flush();
    stop_own_process_group();
    std::process::exit(code);
}

/// Wait for SIGTERM or SIGINT (Ctrl+C on Windows). Returns the exit code for
/// a process stopped by that signal.
async fn stop_signal() -> i32 {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        match (signal(SignalKind::terminate()), signal(SignalKind::interrupt())) {
            (Ok(mut term), Ok(mut int)) => tokio::select! {
                _ = term.recv() => 128 + 15,
                _ = int.recv() => 128 + 2,
            },
            _ => std::future::pending().await,
        }
    }
    #[cfg(not(unix))]
    {
        match tokio::signal::ctrl_c().await {
            Ok(()) => 130,
            Err(_) => std::future::pending().await,
        }
    }
}

/// The sync folder for this run. An explicit folder is created if needed,
/// canonicalised and persisted to `settings.json`, so the next `import` or
/// `project create`, and the desktop app, use the same root. Otherwise the
/// stored one, and for `--local` `~/Statecraft` (outside the folders macOS
/// asks permission for), persisted the same way.
fn resolve_sync_folder(folder: Option<PathBuf>, local: bool) -> Result<PathBuf> {
    let (folder, persist) = match folder {
        Some(f) => (f, true),
        None => match statecraft_sync_core::settings::load_sync_folder() {
            Some(f) => (f, false),
            None if local => {
                let home = directories::BaseDirs::new()
                    .context("no home directory")?
                    .home_dir()
                    .to_path_buf();
                (home.join("Statecraft"), true)
            }
            None => bail!(
                "no sync folder configured — pass one (`statecraft sync <folder>`) or set it \
                 with `statecraft config set sync-folder <folder>`"
            ),
        },
    };
    // Only a folder named just now may be created. A saved one that is missing
    // was moved, or its drive is not connected: sync pauses until it is back.
    if !persist && !folder.exists() {
        return Ok(folder);
    }
    let folder = folder
        .canonicalize()
        .or_else(|_| -> std::io::Result<PathBuf> {
            std::fs::create_dir_all(&folder)?;
            folder.canonicalize()
        })
        .with_context(|| format!("resolving {}", folder.display()))?;
    if persist {
        if let Err(err) = statecraft_sync_core::settings::choose_sync_folder(&folder) {
            warn!("persisting sync folder to settings.json failed: {err:#}");
        }
    }
    Ok(folder)
}

/// Resolves when this process should stop: SIGINT, SIGTERM, or (with
/// `exit_with_parent`) the parent going away, which on Unix shows up as being
/// reparented.
///
/// Not an `async fn`: the signal handlers are installed here, when it is
/// called, rather than on first poll. Until a handler exists SIGTERM has its
/// default action, which kills the process without the cleanup below.
fn sync_shutdown_signal(
    exit_with_parent: bool,
) -> impl std::future::Future<Output = &'static str> {
    #[cfg(unix)]
    let signals = {
        use tokio::signal::unix::{signal, SignalKind};
        match (signal(SignalKind::terminate()), signal(SignalKind::interrupt())) {
            (Ok(term), Ok(int)) => Some((term, int)),
            _ => None,
        }
    };
    #[cfg(unix)]
    let parent = std::os::unix::process::parent_id();
    async move {
        let parent_gone = async move {
            if !exit_with_parent {
                return std::future::pending::<()>().await;
            }
            #[cfg(unix)]
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                if std::os::unix::process::parent_id() != parent {
                    return;
                }
            }
            #[cfg(not(unix))]
            std::future::pending::<()>().await
        };
        #[cfg(unix)]
        if let Some((mut term, mut int)) = signals {
            return tokio::select! {
                _ = term.recv() => "SIGTERM",
                _ = int.recv() => "SIGINT",
                _ = parent_gone => "parent exited",
            };
        }
        tokio::select! {
            _ = tokio::signal::ctrl_c() => "interrupt",
            _ = parent_gone => "parent exited",
        }
    }
}

/// Run folder sync until told to stop. Hosts the same supervisor as the
/// desktop app (`sync_daemon::SyncDaemon`), so a terminal, the local stack's
/// child and the desktop app all sync identically.
///
/// Talks to other processes through files and signals only:
/// `daemon-status.json` (heartbeat, with the project list), `live-status.json`
/// (design-system rows), `sync.lock` (one sync per machine), and SIGUSR1,
/// which means "sync now", including adopting a folder change in
/// `settings.json`.
async fn cmd_sync(folder: Option<PathBuf>, opts: SyncOptions) -> Result<()> {
    use statecraft_sync_core::sync_daemon::{SyncDaemon, SyncHooks};
    use std::sync::Arc;

    // Before any watcher or socket: a launchd-started parent passes on a soft
    // limit of 256 open files, which a large sync root exhausts.
    let _ = statecraft_sync_core::fd_limit::raise_open_file_limit();

    let local = if opts.local { Some(Arc::new(LocalSignIn::from_env()?)) } else { None };
    let folder = resolve_sync_folder(folder, opts.local)?;
    let daemon = Arc::new(SyncDaemon::new());
    let shutdown = sync_shutdown_signal(opts.exit_with_parent);
    tokio::pin!(shutdown);

    // One sync per machine. A terminal user is told who has it; the local
    // stack's child waits, because the stack restarts it anyway and a desktop
    // app that is still handing over will let go.
    loop {
        match daemon.claim_sync_lock(&folder) {
            Ok(()) => break,
            Err(err) => {
                let Some(held) = err.downcast_ref::<statecraft_sync_core::sync_lock::Held>() else {
                    return Err(err);
                };
                if !opts.local {
                    bail!("{held}. Stop it before starting another.");
                }
                warn!("{held}; waiting for it to stop");
                tokio::select! {
                    reason = &mut shutdown => {
                        info!("stopping before sync started ({reason})");
                        return Ok(());
                    }
                    _ = tokio::time::sleep(std::time::Duration::from_secs(10)) => {}
                }
            }
        }
    }
    statecraft_sync_core::daemon_status::write_starting(Some(folder.display().to_string()));

    let stored = match &local {
        Some(l) => l.sign_in().await.context("signing in to the local stack")?,
        None => match auth::load()? {
            Some(a) if !a.expired => a,
            Some(_) => bail!("Session expired. Run `statecraft login` to re-authenticate."),
            None => bail!("Not signed in. Run `statecraft login` first."),
        },
    };

    let live_changed = Arc::new(tokio::sync::Notify::new());
    let auth_gone = Arc::new(tokio::sync::Notify::new());
    {
        let live_changed = Arc::clone(&live_changed);
        let auth_gone = Arc::clone(&auth_gone);
        daemon.set_hooks(SyncHooks {
            on_state_change: Some(Arc::new(move || live_changed.notify_one())),
            on_health_change: None,
            on_auth_gone: Some(Arc::new(move || auth_gone.notify_one())),
        });
    }

    daemon.set_auth(Some(stored)).await;
    daemon.set_folder(Some(folder.clone())).await;
    println!("Syncing {}.", folder.display());

    let mut tasks = tokio::task::JoinSet::new();
    // The first pass runs as a task so a SIGTERM during a long first
    // materialisation still reaches the cleanup below.
    {
        let daemon = Arc::clone(&daemon);
        let folder = folder.clone();
        tasks.spawn(async move {
            if let Err(err) = daemon.start_engines(folder).await {
                // Not fatal: the discovery loop retries every tick.
                warn!("first sync pass failed: {err:#}");
            }
        });
    }
    tasks.spawn(Arc::clone(&daemon).run_discovery_loop());
    tasks.spawn(Arc::clone(&daemon).run_health_loop());
    tasks.spawn(Arc::clone(&daemon).run_live_status_writer(Arc::clone(&live_changed)));
    live_changed.notify_one();

    // A session the server ended. With `--local` sign in again, which is the
    // whole of what the local user's session is for. Otherwise say so and
    // pick up a fresh `statecraft login` when one lands.
    {
        let daemon = Arc::clone(&daemon);
        let local = local.clone();
        let auth_gone = Arc::clone(&auth_gone);
        tasks.spawn(async move {
            loop {
                tokio::select! {
                    _ = auth_gone.notified() => {}
                    _ = tokio::time::sleep(std::time::Duration::from_secs(8)) => {}
                }
                if daemon.signed_in().await {
                    continue;
                }
                let fresh = match &local {
                    Some(l) => match l.sign_in().await {
                        Ok(a) => Some(a),
                        Err(err) => {
                            warn!("signing in to the local stack again failed: {err:#}");
                            None
                        }
                    },
                    None => match auth::load() {
                        Ok(Some(a)) if !a.expired => Some(a),
                        _ => {
                            warn!("Session expired. Run `statecraft login` to resume syncing.");
                            None
                        }
                    },
                };
                if let Some(a) = fresh {
                    info!("signed in again; resuming sync");
                    daemon.set_auth(Some(a)).await;
                    if let Some(folder) = daemon.folder().await {
                        if let Err(err) = daemon.start_engines(folder).await {
                            warn!("restarting sync after sign-in failed: {err:#}");
                        }
                    }
                }
            }
        });
    }

    // SIGUSR1: "sync now". Also how a folder change in settings.json is
    // adopted without waiting for the health loop's anti-thrash floor.
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let daemon = Arc::clone(&daemon);
        match signal(SignalKind::user_defined1()) {
            Ok(mut usr1) => {
                tasks.spawn(async move {
                    while usr1.recv().await.is_some() {
                        info!("SIGUSR1: syncing now");
                        let daemon = Arc::clone(&daemon);
                        tokio::spawn(async move {
                            if let Err(err) = daemon.sync_now().await {
                                warn!("sync now failed: {err:#}");
                            }
                            daemon.write_heartbeat().await;
                        });
                    }
                });
            }
            Err(err) => warn!("cannot listen for SIGUSR1: {err}"),
        }
    }

    println!("Sync running. Edit files here or in the browser — changes propagate.");
    println!("Deleting a project in the browser removes its files here. Restoring it from Trash brings them back.");
    println!("Deleting a project folder or a frame's file here moves it to Trash for everyone in the workspace.");
    println!("Press Ctrl+C to stop.");

    let reason = (&mut shutdown).await;
    info!("stopping sync ({reason})");
    // Stop the loops first, so nothing restarts an engine or rewrites the
    // heartbeat behind the teardown.
    tasks.abort_all();
    // Builds get 3s to wind down, then are killed with their process group, so
    // vite's sass grandchildren do not outlive us. Everything is bounded: the
    // local stack waits 10s before it sends SIGKILL.
    daemon.shutdown_in_flight_builds(std::time::Duration::from_secs(3)).await;
    if tokio::time::timeout(std::time::Duration::from_secs(5), daemon.stop_all())
        .await
        .is_err()
    {
        warn!("stopping the engines took longer than 5s; exiting anyway");
    }
    statecraft_sync_core::daemon_status::clear();
    statecraft_sync_core::live_status::clear();
    info!("bye");
    Ok(())
}

/// Names of every setting `statecraft config` knows about. Add new keys here
/// and in the four dispatch helpers below. The `list` verb iterates this slice,
/// so the surface stays consistent across `get`, `set`, `unset` and `list`.
const KNOWN_CONFIG_KEYS: &[&str] = &["sync-folder", "deployment"];

fn unknown_config_key(key: &str) -> ! {
    eprintln!(
        "unknown setting key '{key}'. Supported keys: {}",
        KNOWN_CONFIG_KEYS.join(", ")
    );
    std::process::exit(2);
}

fn cmd_config_get(key: &str) -> Result<()> {
    match key {
        "sync-folder" => match statecraft_sync_core::settings::load_sync_folder() {
            Some(p) => {
                println!("{}", p.display());
                Ok(())
            }
            None => {
                eprintln!("sync-folder is not set");
                std::process::exit(1);
            }
        },
        "deployment" => match statecraft_sync_core::deployment::load_override() {
            Some(o) => {
                println!("{}", serde_json::to_string_pretty(&o)?);
                Ok(())
            }
            None => {
                eprintln!("deployment is not set (using {})", statecraft_sync_core::deployment::backend_url());
                std::process::exit(1);
            }
        },
        _ => unknown_config_key(key),
    }
}

fn cmd_config_set(key: &str, value: &str) -> Result<()> {
    match key {
        "sync-folder" => {
            let raw = PathBuf::from(value);
            let folder = raw
                .canonicalize()
                .or_else(|_| -> std::io::Result<PathBuf> {
                    std::fs::create_dir_all(&raw)?;
                    raw.canonicalize()
                })
                .with_context(|| format!("resolving {}", raw.display()))?;
            statecraft_sync_core::settings::choose_sync_folder(&folder)?;
            println!("sync-folder = {}", folder.display());
            Ok(())
        }
        "deployment" => {
            let _ = value;
            bail!("`deployment` is set by `statecraft local start`. Use `statecraft login <editor URL>` to use a team server, or `statecraft local start` for this machine.");
        }
        _ => unknown_config_key(key),
    }
}

fn cmd_config_unset(key: &str) -> Result<()> {
    match key {
        "sync-folder" => {
            statecraft_sync_core::settings::clear_sync_folder()?;
            println!("sync-folder unset");
            Ok(())
        }
        "deployment" => {
            statecraft_sync_core::deployment::clear_override()?;
            if cfg!(feature = "dev") {
                println!(
                    "deployment unset (now {}). Run `statecraft login` to sign in there.",
                    statecraft_sync_core::deployment::backend_url()
                );
            } else {
                println!("deployment unset. {LOGIN_NEEDS_ADDRESS}");
            }
            Ok(())
        }
        _ => unknown_config_key(key),
    }
}

fn cmd_config_list(json: bool) -> Result<()> {
    if json {
        let rows: Vec<serde_json::Value> = KNOWN_CONFIG_KEYS
            .iter()
            .map(|key| {
                let value = match *key {
                    "sync-folder" => statecraft_sync_core::settings::load_sync_folder()
                        .map(|p| p.display().to_string()),
                    "deployment" => statecraft_sync_core::deployment::load_override()
                        .map(|o| o.backend_url),
                    _ => None,
                };
                serde_json::json!({ "key": key, "value": value })
            })
            .collect();
        println!("{}", serde_json::Value::Array(rows));
        return Ok(());
    }
    for key in KNOWN_CONFIG_KEYS {
        match *key {
            "sync-folder" => match statecraft_sync_core::settings::load_sync_folder() {
                Some(p) => println!("sync-folder = {}", p.display()),
                None => println!("sync-folder = (not set)"),
            },
            "deployment" => match statecraft_sync_core::deployment::load_override() {
                Some(o) => println!("deployment = {}", o.backend_url),
                None => println!("deployment = (not set)"),
            },
            other => {
                // Defensive — if a key joins the KNOWN list but isn't wired
                // here, surface it loudly instead of silently skipping.
                println!("{other} = (no reader wired)");
            }
        }
    }
    Ok(())
}

fn rprompt(msg: &str) -> Result<String> {
    use std::io::{self, Write};
    print!("{msg}");
    io::stdout().flush().ok();
    let mut buf = String::new();
    io::stdin().read_line(&mut buf).context("stdin")?;
    Ok(buf.trim().to_string())
}

fn cmd_mcp_status(json: bool) -> Result<()> {
    let status = statecraft_sync_core::mcp_config::status(None)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&status)?);
        return Ok(());
    }
    println!("MCP server command: {} mcp", status.command);
    for c in &status.clients {
        let state = if c.installed {
            "connected"
        } else if c.detected {
            "detected (not configured)"
        } else {
            "not detected"
        };
        println!("  {:<16} {:<27} {}", c.label, state, c.config_path);
    }
    Ok(())
}

fn cmd_mcp_install(client: Option<&str>, json: bool) -> Result<()> {
    let status = statecraft_sync_core::mcp_config::install(client, None)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&status)?);
        return Ok(());
    }
    println!("Configured `{} mcp`:", status.command);
    for c in status.clients.iter().filter(|c| c.installed) {
        println!("  {:<16} {}", c.label, c.config_path);
    }
    Ok(())
}

async fn resolve_mcp_client() -> Result<BackendHttpClient> {
    ensure_cli_session(&Cmd::Mcp { command: None }).await;
    signed_in_client()
}

/// `statecraft mcp`: hybrid newline-delimited JSON-RPC server on stdin and
/// stdout (the MCP stdio transport). Local design-system inspection, bundling,
/// headless component rendering, and live publishing run in-process on this
/// machine; project and state tools forward to the active deployment's
/// `mcp:rpc` action. Logs go to stderr, since stdout belongs to the protocol.
async fn cmd_mcp() -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();
    // Started for a code handoff on a copy of the user's folder: only the
    // tools that cannot run repository code are listed or run.
    let handoff_copy = mcp_local::started_for_handoff_copy();
    while let Some(line) = lines.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let message: serde_json::Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => {
                let reply = serde_json::json!({
                    "jsonrpc": "2.0", "id": null,
                    "error": { "code": -32700, "message": "Parse error" },
                });
                stdout.write_all(format!("{reply}\n").as_bytes()).await?;
                stdout.flush().await?;
                continue;
            }
        };
        let id = message.get("id").cloned();
        let method = message
            .get("method")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");

        if method == "tools/call" {
            let name = message
                .get("params")
                .and_then(|p| p.get("name"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if let Some(refused) = mcp_local::refuse_tool_call(name, handoff_copy) {
                if let Some(id) = id {
                    let reply = serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": refused });
                    stdout.write_all(format!("{reply}\n").as_bytes()).await?;
                    stdout.flush().await?;
                }
                continue;
            }
        }

        // Local repository design-system tools execute directly on this machine.
        if method == "tools/call" {
            if let Some(tool_name) = message
                .get("params")
                .and_then(|p| p.get("name"))
                .and_then(serde_json::Value::as_str)
                .filter(|n| mcp_local::is_local_tool(n))
            {
                let empty_obj = serde_json::json!({});
                let args = message
                    .get("params")
                    .and_then(|p| p.get("arguments"))
                    .unwrap_or(&empty_obj);
                let result = mcp_local::call_local_tool(
                    tool_name,
                    args,
                    resolve_mcp_client(),
                    signal_running_sync_daemon,
                )
                .await;
                if let Some(id) = id {
                    let reply = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": result,
                    });
                    stdout.write_all(format!("{reply}\n").as_bytes()).await?;
                    stdout.flush().await?;
                }
                continue;
            }
        }

        let remote_result = match resolve_mcp_client().await {
            Ok(client) => {
                client
                    .action("mcp:rpc", serde_json::json!({ "message": message }))
                    .await
            }
            Err(err) => Err(err),
        };

        let reply = match remote_result {
            Ok(v) if v.is_null() => None,
            // Backend numbers are doubles, so an id of 1 comes back as 1.0.
            // Echo the caller's own id, which is what JSON-RPC requires.
            Ok(mut v) => {
                if let (Some(obj), Some(id)) = (v.as_object_mut(), id.clone()) {
                    obj.insert("id".into(), id);
                }
                let v = match method {
                    // The import instructions name tools a handoff on a copy refuses.
                    "initialize" if handoff_copy => v,
                    "initialize" => mcp_local::augment_initialize_reply(v),
                    "tools/list" => {
                        mcp_local::filter_tools_list_reply(mcp_local::augment_tools_list_reply(v), handoff_copy)
                    }
                    _ => v,
                };
                Some(v)
            }
            Err(err) => match method {
                // Keep the MCP stdio server alive even when an IDE spawns it
                // before `Statecraft.app`, `statecraft local start`, or
                // `statecraft login` has established a session.
                "initialize" => {
                    id.map(|id| mcp_local::local_initialize_reply(id, message.get("params")))
                }
                "tools/list" => id.map(|id| {
                    let reply = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "tools": mcp_local::local_tool_definitions() },
                    });
                    mcp_local::filter_tools_list_reply(reply, handoff_copy)
                }),
                "ping" => id.map(|id| {
                    serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {},
                    })
                }),
                _ => {
                    if id.is_some() {
                        eprintln!("statecraft mcp: {err:#}");
                    }
                    // A notification has no id and gets no reply, even on failure.
                    id.map(|id| {
                        serde_json::json!({
                            "jsonrpc": "2.0", "id": id,
                            "error": { "code": -32603, "message": format!("{err:#}") },
                        })
                    })
                }
            },
        };
        if let Some(reply) = reply {
            stdout.write_all(format!("{reply}\n").as_bytes()).await?;
            stdout.flush().await?;
        }
    }
    Ok(())
}

/// Auth-wrapped Backend client bootstrap. Lifts the same boilerplate that
/// `cmd_sync` does so the new subcommands aren't forced to duplicate it.
fn signed_in_client() -> Result<BackendHttpClient> {
    let stored = auth::load()?.ok_or_else(|| {
        anyhow::anyhow!("Not signed in. Run `statecraft login` first.")
    })?;
    // `expired` alongside a refresh token on disk is not terminal. The marker
    // is written by the tray, in a different process, and before issue #248 a
    // lost refresh race was enough to set it, so a machine can carry the flag
    // while a good token pair sits beside it. Build the client and let the
    // proactive-refresh path in `call()` settle it: success clears the flag via
    // the persist callback, and a real rejection comes back through
    // `friendly_auth_error` with the same "run `statecraft login`" advice this
    // branch gives.
    if stored.expired && stored.refresh_token.is_none() {
        // Nothing left to refresh with, so the session really has ended.
        // "Not signed in" would still be wrong, since their old credentials are
        // on disk, so report the time delta instead, which they can correlate
        // with whatever they were doing.
        let ago = stored
            .expired_at_ms
            .map(|t| {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as f64)
                    .unwrap_or(0.0);
                let dur_ms = (now - t).max(0.0);
                format_age_ms(dur_ms)
            })
            .unwrap_or_else(|| "earlier".to_string());
        anyhow::bail!(
            "Session expired {ago}. Run `statecraft login` to re-authenticate.",
        );
    }
    let stored_url = stored.deployment_url.clone();
    Ok(BackendHttpClient::new(stored_url)
        .with_token(stored.token.clone())
        .with_refresh_token(stored.refresh_token.clone())
        .with_persist_callback(auth::persist_refresh_callback())
        .with_load_callback(auth::load_callback()))
}

/// `statecraft auth status` — a local-only report on both credential stores.
///
/// Deliberately reads both the CLI's and the desktop app's files, and names the
/// build variant and deployment. Each of those has been a silent mismatch at
/// some point: a dev CLI on `$PATH` talking to the dev deployment while the prod
/// app was the one in use, or a credential nothing had refreshed in two days
/// sitting beside a fresh one in the other state directory. None of it was
/// visible from any command.
///
/// Never hits the network. Expiry lives in the JWT's own `exp` claim, and a
/// diagnostic that needed a working session to report a broken session would
/// fail exactly when it is needed.
/// The first line of `sync status`. `status` is the last report sync wrote,
/// if there is one.
fn sync_status_headline(
    state: statecraft_sync_core::daemon_status::DaemonState,
    status: Option<&statecraft_sync_core::daemon_status::DaemonStatus>,
) -> String {
    use statecraft_sync_core::daemon_status::DaemonState;
    let Some(s) = status else {
        return "Sync: not running (it has not reported a status)".to_string();
    };
    let process = format!("process {}, {} {}", s.pid, s.variant, s.version);
    match state {
        DaemonState::NotRunning => "Sync: not running (its process has ended)".to_string(),
        DaemonState::Wedged => format!("Sync: not responding ({process})"),
        DaemonState::Degraded => format!("Sync: degraded ({process})"),
        DaemonState::Paused => format!("Sync: paused ({process})"),
        DaemonState::Running => format!("Sync: running ({process})"),
    }
}

/// Report the running daemon's sync health from its heartbeat file.
///
/// Reads `settings.json` itself rather than trusting the daemon's copy, so the
/// two can be compared. A daemon watching a different folder from the configured
/// one is the failure this verb exists for, and it is invisible from either side
/// alone.
///
/// Exits 0 when sync is working and 1 otherwise, so it is scriptable.
fn cmd_sync_status(as_json: bool) -> Result<()> {
    use statecraft_sync_core::daemon_status::{self, DaemonState};

    let configured = statecraft_sync_core::settings::load_sync_folder();
    let status = daemon_status::read();
    let state = match &status {
        Some(s) => s.classify(daemon_status::now_ms(), daemon_status::pid_alive(s.pid)),
        None => DaemonState::NotRunning,
    };
    let mismatch = status
        .as_ref()
        .is_some_and(|s| s.root_mismatch(configured.as_deref()));
    // Which deployment this machine is set to, and whether the running sync
    // is talking to it. A switch between this machine and a team server
    // restarts sync, so a mismatch means the old process is still running.
    let team = statecraft_sync_core::deployment::team_server();
    let configured_backend = statecraft_sync_core::deployment::backend_url();
    let synced_backend = status
        .as_ref()
        .and_then(|s| s.status.as_ref())
        .and_then(|snap| snap.deployment_url.clone());
    let server_mismatch = synced_backend
        .as_deref()
        .is_some_and(|u| u.trim_end_matches('/') != configured_backend.trim_end_matches('/'));

    if as_json {
        let mut payload = serde_json::json!({
            "state": state,
            "pausedReason": status.as_ref().and_then(|s| s.paused_reason()),
            "settingsSyncFolder": configured.map(|p| p.display().to_string()),
            "rootMismatch": mismatch,
            "server": team.as_ref().map(|o| o.site_url.clone()),
            "serverMismatch": server_mismatch,
        });
        if let Some(s) = &status {
            payload["daemon"] = serde_json::to_value(s)?;
        }
        println!("{}", serde_json::to_string_pretty(&payload)?);
        return exit_for(state);
    }

    let server_line = match &team {
        Some(o) => format!("{}   (team server)", o.site_url),
        None => "this machine".to_string(),
    };
    let Some(s) = status else {
        println!("{}", sync_status_headline(state, None));
        println!("  Server         {server_line}");
        if let Some(folder) = configured {
            println!("  Sync folder    {}", folder.display());
        }
        if let Some(advice) = state.advice() {
            println!("  → {advice}");
        }
        return exit_for(state);
    };

    println!("{}", sync_status_headline(state, Some(&s)));
    // Once the daemon is gone or wedged, everything below is what it last
    // reported, not what is true now. Saying so keeps a line like "file
    // watching ok" from reading as reassurance about a process that is dead.
    if matches!(state, DaemonState::NotRunning | DaemonState::Wedged) {
        println!("  (last reported before it stopped responding)");
    }
    if let Some(reason) = s.paused_reason() {
        println!("  Reason         {reason}");
    }

    let configured_str = configured
        .as_ref()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "(not set)".into());
    match (server_mismatch, synced_backend.as_deref()) {
        (true, Some(synced)) => println!("  Server         {server_line}   ← MISMATCH (syncing {synced})"),
        _ => println!("  Server         {server_line}"),
    }
    println!("  Sync folder    {configured_str}   (settings.json)");
    match (&s.watcher_root, mismatch) {
        (Some(root), true) => println!("  Watching       {root}   ← MISMATCH"),
        (Some(root), false) => println!("  Watching       {root}"),
        (None, _) => println!("  Watching       (no watcher)"),
    }

    let watching = if s.sync_root_missing {
        "MISSING — the sync folder is gone or unwritable".to_string()
    } else if !s.watcher_running {
        "STOPPED — no file watcher is running".to_string()
    } else if s.watcher_degraded {
        format!(
            "DEGRADED — last filesystem event {}",
            s.last_event_age_ms.map(human_ms).unwrap_or_else(|| "never".into()),
        )
    } else {
        format!(
            "ok — last filesystem event {}",
            s.last_event_age_ms.map(human_ms).unwrap_or_else(|| "never".into()),
        )
    };
    println!(
        "  File watching  {watching} ({} restart{}, {} panic{})",
        s.watcher_restarts,
        if s.watcher_restarts == 1 { "" } else { "s" },
        s.watcher_panics,
        if s.watcher_panics == 1 { "" } else { "s" },
    );

    let heartbeat = human_ms(daemon_status::now_ms().saturating_sub(s.updated_at_ms));
    println!(
        "  Projects       {} synced in {} workspace{} · heartbeat {heartbeat}",
        s.projects,
        s.workspaces,
        if s.workspaces == 1 { "" } else { "s" },
    );
    // Only while it means something. Printing "Startup ready" on every healthy
    // daemon forever would make the one line that matters harder to spot.
    if let Some(phase) = s.startup.filter(|p| *p != daemon_status::StartupPhase::Ready) {
        println!("  Startup        {}", phase.describe());
        if !phase.services_builds() {
            println!(
                "  → Not yet listening for builds. `design-system rebuild --wait` will wait \
                 rather than fail; give it a few seconds."
            );
        }
    }
    if !s.signed_in || s.auth_expired {
        println!(
            "  Session        {}",
            if s.auth_expired { "expired — sign in again" } else { "signed out" },
        );
    }
    if mismatch {
        println!(
            "  → Sync is watching a different folder from the one in your settings. \
             Edits in the folder in your settings are not syncing."
        );
    }
    if server_mismatch {
        println!(
            "  → Sync is using a different server from the one in your settings. \
             Quit and relaunch Statecraft."
        );
    }
    if let Some(advice) = state.advice() {
        println!("  → {advice}");
    }
    exit_for(state)
}

/// Exit 0 only when sync is genuinely working. `process::exit` rather than a
/// returned error so a degraded daemon isn't reported as a CLI failure.
fn exit_for(state: statecraft_sync_core::daemon_status::DaemonState) -> Result<()> {
    if state.is_ok() {
        Ok(())
    } else {
        std::process::exit(1);
    }
}

/// Coarse "how long ago", for a status line a human reads at a glance.
fn human_ms(ms: u64) -> String {
    let secs = ms / 1000;
    if secs < 60 {
        format!("{secs}s ago")
    } else if secs < 3600 {
        format!("{}m ago", secs / 60)
    } else {
        format!("{}h{}m ago", secs / 3600, (secs % 3600) / 60)
    }
}

fn cmd_auth_status(as_json: bool) -> Result<()> {
    use statecraft_sync_core::build_info;

    let state_dir = auth::state_dir()?;
    let describe = |store: auth::Store| -> Option<serde_json::Value> {
        let stored = auth::load_from(store).ok().flatten()?;
        let exp = statecraft_sync_core::backend_client::jwt_exp_seconds(&stored.token);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Some(serde_json::json!({
            "deploymentUrl": stored.deployment_url,
            "userId": stored.user_id,
            "hasRefreshToken": stored.refresh_token.is_some(),
            "expiredMarker": stored.expired,
            "tokenExpiresAtSeconds": exp,
            "tokenExpiresInSeconds": exp.map(|e| e as i64 - now as i64),
        }))
    };

    let cli = describe(auth::Store::Cli);
    let tray = describe(auth::Store::Tray);

    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "version": env!("CARGO_PKG_VERSION"),
                "buildVariant": build_info::BUILD_VARIANT,
                "stateDir": state_dir.display().to_string(),
                "defaultDeploymentUrl": statecraft_sync_core::deployment::backend_url(),
                "localDeployment": statecraft_sync_core::deployment::is_local(),
                "cli": cli,
                "desktopApp": tray,
            }))?,
        );
        return Ok(());
    }

    println!(
        "statecraft {} ({} build)",
        env!("CARGO_PKG_VERSION"),
        build_info::BUILD_VARIANT,
    );
    println!("State directory  {}", state_dir.display());
    println!();

    let render = |label: &str, file: &str, row: &Option<serde_json::Value>| {
        println!("{label}  ({file})");
        let Some(row) = row else {
            println!("  Not signed in");
            println!();
            return;
        };
        println!(
            "  Deployment     {}",
            row["deploymentUrl"].as_str().unwrap_or("(unknown)"),
        );
        // Blank for ticket-redeemed sessions: the userId lives inside the JWT
        // and `StoredAuth.user_id` is only ever a display hint. Skip rather
        // than print a dangling label.
        match row["userId"].as_str() {
            Some(uid) if !uid.is_empty() => println!("  User           {uid}"),
            _ => {}
        }
        match row["tokenExpiresInSeconds"].as_i64() {
            Some(secs) if secs > 0 => {
                println!("  Token expires  in {}", format_duration_secs(secs));
            }
            Some(secs) => {
                println!(
                    "  Token expires  EXPIRED {} ago{}",
                    format_duration_secs(-secs),
                    if row["hasRefreshToken"].as_bool() == Some(true) {
                        " (recoverable — the next command will refresh it)"
                    } else {
                        ""
                    },
                );
            }
            None => println!("  Token expires  (unreadable token)"),
        }
        println!(
            "  Refresh token  {}",
            if row["hasRefreshToken"].as_bool() == Some(true) {
                "present"
            } else {
                "MISSING — `statecraft login` required once this token expires"
            },
        );
        // The marker is advisory and only terminal alongside a missing refresh
        // token, which is how both real consumers read it: `auth::client_for`'s
        // `expired && refresh_token.is_none()`, and `provision_from`'s.
        // Reporting it as "run `statecraft login`" on the flag alone told a
        // working CLI holding a live refresh token to re-authenticate, the one
        // action #248 exists to avoid, on the machines carrying a stale marker.
        // Registry row A2.
        if let Some(line) = expired_marker_line(
            row["expiredMarker"].as_bool() == Some(true),
            row["hasRefreshToken"].as_bool() == Some(true),
        ) {
            println!("{line}");
        }
        println!();
    };

    render("This CLI", "cli-auth.json", &cli);
    render("Desktop app", "auth.json", &tray);

    if cli.is_none() && tray.is_some() {
        println!(
            "The CLI has no session of its own yet; it will mint one from the \
             desktop app's on the next command.",
        );
    }
    Ok(())
}

/// What `auth status` should say about the `expired` marker, if anything.
///
/// Pulled out of the renderer so the rule is testable: the marker is terminal
/// only without a refresh token, matching `auth::client_for` and
/// `auth::provision_from`. A third, separate reading of the same flag is how
/// this went wrong the first time.
fn expired_marker_line(expired: bool, has_refresh_token: bool) -> Option<&'static str> {
    match (expired, has_refresh_token) {
        (false, _) => None,
        (true, true) => Some("  Marked expired yes — stale marker, cleared by the next refresh"),
        (true, false) => Some("  Marked expired yes — run `statecraft login`"),
    }
}

/// Render a positive duration in seconds as a coarse human string. Shared by
/// both directions of `auth status` ("in 23 hours" / "EXPIRED 2 days ago").
fn format_duration_secs(secs: i64) -> String {
    let secs = secs.max(0);
    if secs < 60 {
        return format!("{secs} seconds");
    }
    let mins = secs / 60;
    if mins < 60 {
        return format!("{mins} minute{}", if mins == 1 { "" } else { "s" });
    }
    let hours = mins / 60;
    if hours < 48 {
        return format!("{hours} hour{}", if hours == 1 { "" } else { "s" });
    }
    format!("{} days", hours / 24)
}

/// Render a duration in ms as "Xh ago", "Xmin ago", or "just now".
/// Deliberately coarse: sub-minute resolution would be noisy in a CLI error
/// message that is almost always read minutes or hours after the expiry.
fn format_age_ms(ms: f64) -> String {
    let secs = (ms / 1000.0) as u64;
    if secs < 60 {
        return "just now".to_string();
    }
    let mins = secs / 60;
    if mins < 60 {
        return format!("{mins} minute{} ago", if mins == 1 { "" } else { "s" });
    }
    let hours = mins / 60;
    if hours < 24 {
        return format!("{hours} hour{} ago", if hours == 1 { "" } else { "s" });
    }
    let days = hours / 24;
    format!("{days} day{} ago", if days == 1 { "" } else { "s" })
}

async fn cmd_list_workspaces(json: bool) -> Result<()> {
    let client = signed_in_client()?;
    let workspaces = client.list_my_workspaces().await?;
    if json {
        let rows: Vec<serde_json::Value> = workspaces
            .iter()
            .map(|w| {
                serde_json::json!({ "id": w.id, "slug": w.slug, "name": w.name, "role": w.role })
            })
            .collect();
        println!("{}", serde_json::Value::Array(rows));
        return Ok(());
    }
    if workspaces.is_empty() {
        println!("{NO_WORKSPACE_MESSAGE}");
        return Ok(());
    }
    println!("{:<28} {:<20} {}", "ID", "SLUG", "NAME");
    for w in workspaces {
        println!("{:<28} {:<20} {} ({})", w.id, w.slug, w.name, w.role);
    }
    Ok(())
}

async fn cmd_workspace_create(name: String) -> Result<()> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }
    let client = signed_in_client()?;
    let workspace_id = client.create_workspace(trimmed).await?;
    // Re-read to surface the auto-generated slug to the caller.
    let workspaces = client.list_my_workspaces().await.unwrap_or_default();
    let row = workspaces.iter().find(|w| w.id == workspace_id);
    match row {
        Some(w) => println!(
            "Created workspace '{}' (slug: {}, id: {}).",
            w.name, w.slug, w.id
        ),
        None => println!("Created workspace '{trimmed}' (id: {workspace_id})."),
    }
    Ok(())
}

async fn cmd_workspace_rename(workspace_ref: &str, new_name: &str) -> Result<()> {
    let trimmed = new_name.trim();
    if trimmed.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;
    client.rename_workspace(&ws.id, trimmed).await?;
    println!("Renamed workspace '{}' → '{}'.", ws.name, trimmed);
    Ok(())
}

async fn cmd_workspace_rm(workspace_ref: &str, yes: bool) -> Result<()> {
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;

    let projects = client
        .list_accessible_projects()
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|p| p.workspace_id == ws.id)
        .count();

    let prompt = format!(
        "Delete workspace '{}' (slug: {})? This will permanently remove {} project(s), \
         all design systems, snapshots, comments, and members. Cannot be undone.",
        ws.name, ws.slug, projects
    );
    if !confirm_destructive(&prompt, yes)? {
        println!("Aborted. Workspace not deleted.");
        std::process::exit(1);
    }

    client.remove_workspace(&ws.id).await?;
    println!("Deleted workspace '{}' (slug: {}).", ws.name, ws.slug);
    if let Some(root) = statecraft_sync_core::settings::load_sync_folder() {
        let folder = statecraft_sync_core::folder_links::find_workspace_folder(&root, &ws.id, &ws.slug);
        if folder.is_dir() {
            println!("{}", workspace_rm_folder_note(&folder));
        }
    }
    Ok(())
}

/// What `workspace rm` says about the workspace's folder. Sync does not delete
/// it.
fn workspace_rm_folder_note(folder: &Path) -> String {
    format!(
        "Its folder stays on this computer, with its files: {}. Sync no longer updates it. \
         You can delete it.",
        folder.display()
    )
}

/// JSON body for a freshly-created project. Mirrors what the editor writes
/// when the user creates a project from the Home screen — one empty
/// `Initial State` frame, no transitions, no snapshots.
fn empty_project_body() -> String {
    let state_id = format!(
        "state-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );
    serde_json::json!({
        "states": [{
            "id": state_id,
            "name": "Initial State",
            "nodes": [],
            "code": "",
        }],
        "transitions": [],
        "snapshots": [],
        "comments": [],
        "stickyNotes": [],
    })
    .to_string()
}

async fn cmd_project_create(
    workspace_ref: Option<&str>,
    name: &str,
    design_system_ref: Option<&str>,
    goal: &str,
    description: &str,
    framework_override: Option<&str>,
) -> Result<()> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }
    let client = signed_in_client()?;
    let Some(design_system_ref) = design_system_ref else {
        let ws = resolve_workspace_for_create(&client, workspace_ref).await?;
        let rows = client.list_design_systems_for_workspace(&ws.id).await?;
        anyhow::bail!("{}", missing_design_system_message(&rows));
    };
    let (ws, ds) = resolve_workspace_and_design_system(&client, workspace_ref, design_system_ref).await?;

    // Framework resolution: an explicit --framework flag wins, otherwise
    // inherit from the DS. The DS's framework field is server-defaulted to
    // "react" for pre-Vue rows, which covers the legacy case. If --framework
    // conflicts with the DS, error before the round-trip. The server's
    // `projects:create` mutation enforces the same rule (cross-framework binds
    // are not allowed, by design), but failing here gives a clearer error
    // and saves the trip.
    let ds_framework = ds.framework.as_deref().unwrap_or("react");
    if let Some(requested) = framework_override {
        if requested != ds_framework {
            anyhow::bail!(
                "--framework `{requested}` conflicts with design-system `{}` (framework: `{ds_framework}`). \
                 A project's framework must match its design system's framework — the canvas iframe \
                 runtime is framework-specific. Either drop --framework to inherit from the DS, or pick \
                 a different design system whose framework matches.",
                ds.slug,
            );
        }
    }
    let framework = framework_override.unwrap_or(ds_framework);

    let body = empty_project_body();
    let created = client
        .create_project(
            &ws.id,
            trimmed_name,
            goal,
            description,
            &ds.id,
            &body,
            Some(framework),
        )
        .await?;

    // Seed `project.json` immediately if a sync folder is configured. Without
    // this the daemon's reconcile loop is the only path that populates the
    // file, which measured a 3-15 minute lag between CLI exit and a usable
    // `project.json` on disk. The daemon's later reconcile sees the same fields
    // and is a no-op. Best-effort: a failure here is logged but does not fail
    // the CLI, since the project is on the server and only the local mirror is
    // missing until the daemon catches up.
    if let Some(sync_root) = statecraft_sync_core::settings::load_sync_folder() {
        let seeded =
            link_new_project(&client, &sync_root, &ws.id, &ws.slug, &created.id, &created.slug)
                .await
                .and_then(|project_folder| {
                    statecraft_sync_core::serializer::seed_project_json(
                        &project_folder,
                        &created.id,
                        &created.slug,
                        trimmed_name,
                        goal,
                        description,
                        &ds.id,
                        framework,
                    )
                });
        if let Err(e) = seeded {
            tracing::warn!("Couldn't make the project's folder: {e:#}. Sync makes it when it next runs.");
        }
    }

    println!(
        "Created project '{}' in workspace '{}' (slug: {}/{}, id: {}, framework: {}, design system: {}).",
        trimmed_name, ws.slug, ws.slug, created.slug, created.id, framework, ds.slug
    );
    Ok(())
}

async fn cmd_project_import(
    folder: &Path,
    workspace_ref: Option<&str>,
    design_system_ref: &str,
    name: Option<&str>,
) -> Result<()> {
    use statecraft_sync_core::{folder_links, project_import, settings};
    let project = project_import::read(folder)?;
    let name = name.unwrap_or(&project.name).trim();
    if name.is_empty() {
        bail!("--name cannot be empty");
    }
    let client = signed_in_client()?;
    let (ws, ds) = resolve_workspace_and_design_system(&client, workspace_ref, design_system_ref).await?;
    let ds_framework = ds.framework.as_deref().unwrap_or("react");
    if ds_framework != project.framework {
        bail!(
            "This project uses {}, and the design system `{}` uses {}. Choose a design system \
             that uses {}.",
            framework_name(&project.framework),
            ds.slug,
            framework_name(ds_framework),
            framework_name(&project.framework),
        );
    }
    let created = client
        .create_project(
            &ws.id,
            name,
            &project.goal,
            &project.description,
            &ds.id,
            &project.body,
            Some(&project.framework),
        )
        .await?;
    let mut in_use = false;
    if let Some(root) = settings::load_sync_folder() {
        in_use = folder_links::is_in_use(&root, folder);
        if let Err(err) = folder_links::mark_imported(&root, folder) {
            tracing::warn!("The folder may be offered for import again: {err:#}");
        }
    }
    println!(
        "Imported \"{name}\" with {} states as {}/{}.",
        project.frames, ws.slug, created.slug
    );
    if !project.missing.is_empty() {
        println!("These state files were missing: {}.", project.missing.join(", "));
    }
    println!("Saved versions, images and state positions do not come across.");
    if in_use {
        println!(
            "The new project has its own folder. {} still belongs to another project. If you \
             delete it, that project moves to Trash.",
            folder.display()
        );
    } else {
        println!("The new project has its own folder. You can delete {}.", folder.display());
    }
    Ok(())
}

fn framework_name(framework: &str) -> &'static str {
    if framework == "vue" { "Vue" } else { "React" }
}

/// Give a project its folder now, under the same rules as sync.
async fn link_new_project(
    client: &BackendHttpClient,
    sync_root: &Path,
    workspace_id: &str,
    workspace_slug: &str,
    project_id: &str,
    slug: &str,
) -> Result<PathBuf> {
    use statecraft_sync_core::folder_links::{FolderLinks, Wanted};
    let server_id = client.server_id().await?;
    let wanted = Wanted { project_id, workspace_id, workspace_slug, slug };
    let mut links = FolderLinks::open(sync_root, &server_id)?;
    links.link_new_workspace(workspace_id, workspace_slug)?;
    links
        .link_projects(&[wanted], None)?
        .remove(project_id)
        .with_context(|| format!("{slug:?} cannot be a folder name"))
}

async fn cmd_project_list(workspace_ref: Option<&str>, json: bool) -> Result<()> {
    let client = signed_in_client()?;
    let mut projects = client.list_accessible_projects().await?;

    if let Some(hint) = workspace_ref {
        let ws = resolve_workspace_summary(&client, hint).await?;
        projects.retain(|p| p.workspace_id == ws.id);
    }

    // Group by workspace_slug for readability.
    projects.sort_by(|a, b| {
        a.workspace_slug
            .cmp(&b.workspace_slug)
            .then(a.slug.cmp(&b.slug))
    });

    if json {
        let rows: Vec<serde_json::Value> = projects
            .iter()
            .map(|p| {
                serde_json::json!({
                    "ref": format!("{}/{}", p.workspace_slug, p.slug),
                    "id": p.id,
                    "workspace": p.workspace_slug,
                    "slug": p.slug,
                    "name": p.name,
                    "states": p.states_count.map(|n| n.round() as u32),
                })
            })
            .collect();
        println!("{}", serde_json::Value::Array(rows));
        return Ok(());
    }

    if projects.is_empty() {
        println!("No projects found.");
        return Ok(());
    }
    let max_ref = projects
        .iter()
        .map(|p| p.workspace_slug.len() + 1 + p.slug.len())
        .max()
        .unwrap_or(20);
    let max_name = projects.iter().map(|p| p.name.len()).max().unwrap_or(20);
    for p in &projects {
        let r#ref = format!("{}/{}", p.workspace_slug, p.slug);
        let states = p
            .states_count
            .map(|n| format!("({} states)", n.round() as u32))
            .unwrap_or_default();
        println!(
            "{:<width_ref$}  {:<width_name$}  {}",
            r#ref,
            p.name,
            states,
            width_ref = max_ref,
            width_name = max_name,
        );
    }
    Ok(())
}

async fn cmd_project_update(
    project_ref: &str,
    name: Option<&str>,
    goal: Option<&str>,
    description: Option<&str>,
    design_system_ref: Option<&str>,
) -> Result<()> {
    if name.is_none() && goal.is_none() && description.is_none() && design_system_ref.is_none() {
        anyhow::bail!(
            "Nothing to update. Pass at least one of --name, --goal, --description, --design-system."
        );
    }
    let client = signed_in_client()?;
    let project = resolve_project_summary(&client, project_ref).await?;

    let resolved_ds_id = match design_system_ref {
        Some(hint) => {
            let row = resolve_design_system_row(&client, &project.workspace_id, hint).await?;
            Some(row.id)
        }
        None => None,
    };

    client
        .update_project(
            &project.id,
            name,
            goal,
            description,
            resolved_ds_id.as_deref(),
        )
        .await?;
    println!(
        "Updated project '{}/{}'.",
        project.workspace_slug, project.slug
    );
    Ok(())
}

async fn cmd_project_rm(project_ref: &str, yes: bool) -> Result<()> {
    let client = signed_in_client()?;
    let project = resolve_project_summary(&client, project_ref).await?;

    let prompt = format!(
        "Move project '{}' in workspace '{}' to Trash? You can restore it.",
        project.name, project.workspace_slug
    );
    if !confirm_destructive(&prompt, yes)? {
        println!("Aborted. Project not deleted.");
        std::process::exit(1);
    }

    client.move_project_to_trash(&project.id).await?;
    println!(
        "Moved {}/{} to Trash. To restore it, run `statecraft project restore {}`.",
        project.workspace_slug, project.slug, project.id
    );
    Ok(())
}

/// A project or component edit in Trash, as `project trash` shows it.
#[derive(Debug, Clone)]
struct TrashRow {
    id: String,
    workspace_id: String,
    workspace_slug: String,
    name: String,
    /// Set for a component edit: the slug of the design system it changes,
    /// or its ID when the slug cannot be read.
    design_system: Option<String>,
    trashed_at: f64,
    trashed_by: Option<String>,
}

impl TrashRow {
    fn kind(&self) -> &'static str {
        if self.design_system.is_some() { "component_edit" } else { "project" }
    }

    fn kind_text(&self) -> String {
        match &self.design_system {
            Some(ds) => format!("Component edit ({ds})"),
            None => "Project".to_string(),
        }
    }
}

/// Everything in Trash in the given workspace, or in all of the user's
/// workspaces.
async fn load_trash_rows(
    client: &BackendHttpClient,
    workspace_ref: Option<&str>,
) -> Result<Vec<TrashRow>> {
    let workspaces = match workspace_ref {
        Some(hint) => vec![resolve_workspace_summary(client, hint).await?],
        None => client.list_my_workspaces().await?,
    };
    let mut rows = Vec::new();
    for ws in &workspaces {
        let trashed = client.list_trash(&ws.id).await?;
        // Design system slugs, read only when there is a component edit.
        let design_systems = if trashed.iter().any(|p| p.edits_design_system.is_some()) {
            client.list_design_systems_for_workspace(&ws.id).await.unwrap_or_default()
        } else {
            Vec::new()
        };
        for p in trashed {
            let design_system = p.edits_design_system.map(|id| {
                design_systems
                    .iter()
                    .find(|d| d.id == id)
                    .map(|d| d.slug.clone())
                    .unwrap_or(id)
            });
            rows.push(TrashRow {
                id: p.id,
                workspace_id: ws.id.clone(),
                workspace_slug: ws.slug.clone(),
                name: p.name,
                design_system,
                trashed_at: p.trashed_at,
                trashed_by: p.trashed_by.filter(|b| !b.trim().is_empty()),
            });
        }
    }
    Ok(rows)
}

/// The `project trash --json` array.
fn trash_json(rows: &[TrashRow]) -> serde_json::Value {
    rows.iter()
        .map(|r| {
            serde_json::json!({
                "id": r.id,
                "workspace": r.workspace_slug,
                "name": r.name,
                "kind": r.kind(),
                "designSystem": r.design_system,
                "trashedAt": r.trashed_at.round() as u64,
                "trashedBy": r.trashed_by,
            })
        })
        .collect()
}

/// The `project trash` table, with a header row.
fn trash_table(rows: &[TrashRow], now_ms: f64) -> String {
    let cells: Vec<[String; 6]> = rows
        .iter()
        .map(|r| {
            [
                r.id.clone(),
                r.workspace_slug.clone(),
                r.name.clone(),
                r.kind_text(),
                if r.trashed_at > 0.0 {
                    format_age_ms(now_ms - r.trashed_at)
                } else {
                    "-".to_string()
                },
                r.trashed_by.clone().unwrap_or_else(|| "-".to_string()),
            ]
        })
        .collect();
    let header = ["ID", "Workspace", "Name", "Type", "Deleted", "By"].map(str::to_string);
    let mut widths = header.clone().map(|h| h.len());
    for row in &cells {
        for (w, cell) in widths.iter_mut().zip(row) {
            *w = (*w).max(cell.chars().count());
        }
    }
    let mut out = String::new();
    for row in std::iter::once(&header).chain(&cells) {
        let line: Vec<String> = row
            .iter()
            .zip(widths)
            .map(|(cell, w)| format!("{cell:<w$}"))
            .collect();
        out.push_str(line.join("  ").trim_end());
        out.push('\n');
    }
    out
}

async fn cmd_project_trash(workspace_ref: Option<&str>, json: bool) -> Result<()> {
    let client = signed_in_client()?;
    let rows = load_trash_rows(&client, workspace_ref).await?;
    if json {
        println!("{}", trash_json(&rows));
    } else if rows.is_empty() {
        println!("There is nothing in Trash.");
    } else {
        print!("{}", trash_table(&rows, now_ms()));
    }
    Ok(())
}

/// What a `project restore` argument matches in Trash.
#[derive(Debug)]
enum TrashMatch {
    One(TrashRow),
    Many(Vec<TrashRow>),
    None,
}

/// Find `hint` in Trash. It can be an ID, `workspace/project` or a name.
/// Trash keeps the name, not the slug, so a project matches by its name or
/// by the slug made from its name.
fn match_trash(rows: &[TrashRow], hint: &str) -> TrashMatch {
    let hint = hint.trim();
    if let Some(r) = rows.iter().find(|r| r.id == hint) {
        return TrashMatch::One(r.clone());
    }
    let names_match = |row: &TrashRow, given: &str| {
        row.name.trim().eq_ignore_ascii_case(given)
            || statecraft_sync_core::serializer::slugify(&row.name) == given.to_ascii_lowercase()
    };
    let mut found: Vec<TrashRow> = match parse_workspace_ref(hint) {
        WorkspaceRef::Full { workspace, name } => rows
            .iter()
            .filter(|r| r.workspace_slug == workspace || r.workspace_id == workspace)
            .filter(|r| names_match(r, name))
            .cloned()
            .collect(),
        WorkspaceRef::Bare(name) => rows.iter().filter(|r| names_match(r, name)).cloned().collect(),
    };
    match found.len() {
        0 => TrashMatch::None,
        1 => TrashMatch::One(found.remove(0)),
        _ => TrashMatch::Many(found),
    }
}

async fn cmd_project_restore(hint: &str) -> Result<()> {
    let client = signed_in_client()?;
    let rows = load_trash_rows(&client, None).await?;
    let row = match match_trash(&rows, hint) {
        TrashMatch::One(row) => row,
        TrashMatch::Many(rows) => {
            let lines: Vec<String> = rows
                .iter()
                .map(|r| format!("  {}  {}/{}  {}", r.id, r.workspace_slug, r.name, r.kind_text()))
                .collect();
            bail!(
                "More than 1 item in Trash matches '{}'. Give the ID of the one to restore:\n{}",
                hint.trim(),
                lines.join("\n")
            );
        }
        TrashMatch::None => bail!(
            "Nothing in Trash matches '{}'. Run `statecraft project trash` to see what is in \
             Trash, then give its ID or its `workspace/project` name.",
            hint.trim()
        ),
    };
    let result = client.restore_project(&row.id).await?;
    if let Some(name) = result.blocked.first() {
        bail!(
            "\"{name}\" already has a pending edit. Revert or hand off that edit, then restore \
             this one."
        );
    }
    if result.gone > 0.0 {
        bail!("This project was deleted for good.");
    }
    if result.restored == 0.0 {
        bail!("This project is not in Trash.");
    }
    println!("Restored \"{}\" in {}.", row.name, row.workspace_slug);
    Ok(())
}

/// Exit codes for `project errors`, in one place so the help text and the
/// code cannot drift apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ErrorsExit {
    Clean,
    HasErrors,
    /// Not signed in, the server cannot be reached, or another failure that
    /// stops the command from reading the errors.
    CannotCheck,
    NotFound,
    TimedOut,
}

impl ErrorsExit {
    fn code(self) -> i32 {
        match self {
            ErrorsExit::Clean => 0,
            ErrorsExit::HasErrors => 1,
            ErrorsExit::CannotCheck => 2,
            ErrorsExit::NotFound => 3,
            ErrorsExit::TimedOut => 124,
        }
    }
}

/// `project check` exits with this when it cannot render the states.
const PROJECT_CHECK_UNAVAILABLE: i32 = 2;

/// The exit code for a command that failed before it could give its answer,
/// for example because the user is not signed in or the server cannot be
/// reached. `None` for commands that do not document their exit codes, which
/// exit 1.
///
/// The commands listed here use 1 for an answer, such as "a state has an
/// error" or "the build failed". A sign-in failure that also exited 1 would
/// look like that answer to a script.
fn exit_code_when_command_fails(command: &Cmd) -> Option<i32> {
    match command {
        Cmd::Project { command: ProjectCmd::Errors { .. } } => Some(ErrorsExit::CannotCheck.code()),
        Cmd::Project { command: ProjectCmd::Check { .. } } => Some(PROJECT_CHECK_UNAVAILABLE),
        Cmd::DesignSystem {
            command: DesignSystemCmd::Rebuild(_) | DesignSystemCmd::Status(_),
        }
        | Cmd::Live { command: LiveCmd::Build(_) | LiveCmd::Status(_) } => Some(2),
        _ => None,
    }
}

/// The `--json` record for a project that could not be found.
fn project_not_found_record(project_ref: &str, reason: &str) -> serde_json::Value {
    serde_json::json!({
        "project": project_ref,
        "outcome": "not_found",
        "reason": reason,
    })
}

/// The `--json` record for `project errors` and `project check` when they
/// cannot read from the server.
fn project_unavailable_record(project_ref: &str, reason: &str) -> serde_json::Value {
    serde_json::json!({
        "project": project_ref,
        "outcome": "unavailable",
        "reason": reason,
    })
}

/// Print why the command cannot run and exit 2. With `--json`, the reason is
/// in a record on stdout.
fn exit_unavailable(project_ref: &str, reason: &str, json: bool) -> ! {
    if json {
        println!("{}", project_unavailable_record(project_ref, reason));
    } else {
        eprintln!("{reason}");
    }
    std::process::exit(ErrorsExit::CannotCheck.code());
}

/// A signed-in client, or exit 2 with the reason. `project errors` and
/// `project check` use 1 for "a state has an error", so a sign-in failure
/// must not exit 1.
fn signed_in_client_or_exit(project_ref: &str, json: bool) -> BackendHttpClient {
    match signed_in_client() {
        Ok(client) => client,
        Err(err) => exit_unavailable(project_ref, &format!("{err:#}"), json),
    }
}

/// Find the project, or say it was not found and exit 3. `project errors` and
/// `project check` both document 3 for a missing project, and a plain error
/// would exit 1, which they use for "a state has an error".
async fn resolve_project_or_exit(
    client: &BackendHttpClient,
    project_ref: &str,
    json: bool,
) -> ProjectSummary {
    match resolve_project_summary(client, project_ref).await {
        Ok(p) => p,
        Err(err) if err.downcast_ref::<NotFound>().is_some() => {
            if json {
                println!("{}", project_not_found_record(project_ref, &err.to_string()));
            } else {
                eprintln!("{err}");
            }
            std::process::exit(ErrorsExit::NotFound.code());
        }
        // The list of projects could not be read, so whether the project
        // exists is not known.
        Err(err) => {
            let err = friendly_auth_error(err);
            let reason = format!(
                "Could not read your projects from the server: {err:#}\n\
                 Check that this computer can reach the server, then try again."
            );
            exit_unavailable(project_ref, &reason, json)
        }
    }
}

/// The project's folder in the sync folder, when it is there.
fn synced_project_folder(project: &ProjectSummary) -> Option<PathBuf> {
    let folder = statecraft_sync_core::settings::load_sync_folder()?;
    // Folders are linked to projects by ID, so the folder name can differ
    // from the slug.
    let path = statecraft_sync_core::folder_links::find_project_folder(&folder, &project.id)?;
    path.exists().then_some(path)
}

/// The project's state names, from `_order.json` in the sync folder or, when
/// the project is not synced, from the server. `None` when neither can be
/// read, in which case states are shown by ID.
async fn load_state_labels(
    client: &BackendHttpClient,
    project: &ProjectSummary,
) -> Option<Vec<StateLabel>> {
    if let Some(labels) = synced_project_folder(project)
        .and_then(|f| statecraft_sync_core::state_status::read_state_labels(&f))
    {
        return Some(labels);
    }
    statecraft_sync_core::state_status::fetch_state_labels(client, &project.id)
        .await
        .ok()
}

/// What `--state` names.
enum StateChoice {
    Found(StateLabel),
    /// The project has no such state.
    NotFound,
    /// More than 1 state has this name. Holds the states, to list them.
    Ambiguous(Vec<StateLabel>),
    /// The project's states could not be read, so the value is used as an ID.
    Unchecked(String),
}

/// Match `--state` against the project's states, by ID, slug or name (see
/// [`statecraft_sync_core::state_status::match_state`]). Errors are stored by
/// state ID, so a slug or name has to be turned into an ID before it can
/// match anything.
async fn choose_state(
    client: &BackendHttpClient,
    project: &ProjectSummary,
    wanted: &str,
) -> StateChoice {
    use statecraft_sync_core::state_status::{
        fetch_state_labels, match_state, read_state_labels, StateMatch,
    };
    fn choice(m: StateMatch<'_>) -> StateChoice {
        match m {
            StateMatch::Found(l) => StateChoice::Found(l.clone()),
            StateMatch::Ambiguous(ls) => {
                StateChoice::Ambiguous(ls.into_iter().cloned().collect())
            }
            StateMatch::NotFound => StateChoice::NotFound,
        }
    }
    let local = synced_project_folder(project).and_then(|f| read_state_labels(&f));
    if let Some(l) = local.as_deref() {
        match choice(match_state(l, wanted)) {
            StateChoice::NotFound => {}
            found => return found,
        }
    }
    // The sync folder can lag behind a state just added in a browser, so ask
    // the server before saying the state does not exist.
    match fetch_state_labels(client, &project.id).await {
        Ok(server) => choice(match_state(&server, wanted)),
        Err(_) if local.is_some() => StateChoice::NotFound,
        Err(_) => StateChoice::Unchecked(wanted.trim().to_string()),
    }
}

/// The error for a `--state` that matches more than 1 state.
fn ambiguous_state_text(wanted: &str, matches: &[StateLabel]) -> String {
    let refs: Vec<&StateLabel> = matches.iter().collect();
    statecraft_sync_core::state_status::ambiguous_state_message(wanted, &refs)
}

fn row_has_error(row: &StateRenderStatusRow) -> bool {
    row.parse_error.is_some() || row.runtime_error.is_some()
}

/// The stored rows that carry an error, for 1 state ID or for every state.
fn rows_with_errors(
    rows: &[StateRenderStatusRow],
    state_id: Option<&str>,
) -> Vec<StateRenderStatusRow> {
    rows.iter()
        .filter(|r| state_id.is_none_or(|id| r.state_id == id))
        .filter(|r| row_has_error(r))
        .cloned()
        .collect()
}

/// `project errors` without `--wait` exits 1 when any state has a stored
/// error, as the help says, so a script can rely on the exit code.
fn stored_errors_exit(failing: &[StateRenderStatusRow]) -> ErrorsExit {
    if failing.is_empty() {
        ErrorsExit::Clean
    } else {
        ErrorsExit::HasErrors
    }
}

/// How to name a state to a person: its name when known, else its ID.
fn state_label_text(state_id: &str, labels: Option<&[StateLabel]>) -> String {
    match labels.and_then(|l| l.iter().find(|l| l.id == state_id)) {
        Some(l) => format!("\"{}\"", l.display()),
        None => format!("State with ID {state_id}"),
    }
}

/// Where a stored error came from, as a sentence opening.
fn stored_error_source(source: Option<&str>) -> &'static str {
    match source {
        Some("daemon") => "Found by sync when the state was saved",
        Some("agent") => "Found when an agent built the state",
        _ => "Seen in a browser",
    }
}

/// Stored errors as text, 1 block per state.
fn stored_errors_text(
    rows: &[StateRenderStatusRow],
    labels: Option<&[StateLabel]>,
    now_ms: f64,
    indent: &str,
) -> String {
    let mut out = String::new();
    for row in rows {
        out.push_str(&format!("{indent}{}\n", state_label_text(&row.state_id, labels)));
        if let Some(p) = &row.parse_error {
            let at = p.line.map(|l| format!(" (line {})", l as u64)).unwrap_or_default();
            out.push_str(&format!("{indent}  Code error: {}{at}\n", p.message));
        }
        if let Some(rt) = &row.runtime_error {
            out.push_str(&format!("{indent}  Render error: {}\n", rt.message));
            if let Some(h) = &rt.hint_title {
                out.push_str(&format!("{indent}    {h}\n"));
            }
        }
        out.push_str(&format!(
            "{indent}  {}, {}.\n",
            stored_error_source(row.source.as_deref()),
            format_age_ms((now_ms - row.reported_at).max(0.0))
        ));
    }
    out
}

fn stored_error_json(row: &StateRenderStatusRow, labels: Option<&[StateLabel]>) -> serde_json::Value {
    let label = labels.and_then(|l| l.iter().find(|l| l.id == row.state_id));
    serde_json::json!({
        "stateId": row.state_id,
        "stateName": label.map(|l| l.display()),
        "stateSlug": label.map(|l| l.slug.as_str()),
        "source": row.source,
        "parseError": row.parse_error.as_ref().map(|e| serde_json::json!({
            "message": e.message,
            "line": e.line,
            "column": e.column,
        })),
        "runtimeError": row.runtime_error.as_ref().map(|e| serde_json::json!({
            "message": e.message,
            "hintTitle": e.hint_title,
            "hintSuggestion": e.hint_suggestion,
            "offendingComponent": e.offending_component,
        })),
        "reportedAt": row.reported_at,
    })
}

fn stored_errors_json(
    rows: Option<&[StateRenderStatusRow]>,
    labels: Option<&[StateLabel]>,
) -> serde_json::Value {
    match rows {
        Some(rows) => serde_json::Value::Array(
            rows.iter().map(|r| stored_error_json(r, labels)).collect(),
        ),
        None => serde_json::Value::Null,
    }
}

/// The `project errors --json` record without `--wait`. `rows` holds every
/// state's stored row, with or without errors, as `project status --json`
/// always has. `errors` holds only the rows with an error.
fn project_errors_record(
    project_id: &str,
    state_filter: Option<&str>,
    all_rows: &[StateRenderStatusRow],
    state_id: Option<&str>,
    labels: Option<&[StateLabel]>,
    has_fresh_presence: bool,
) -> serde_json::Value {
    let shown: Vec<StateRenderStatusRow> = all_rows
        .iter()
        .filter(|r| state_id.is_none_or(|id| r.state_id == id))
        .cloned()
        .collect();
    let failing = rows_with_errors(&shown, None);
    serde_json::json!({
        "projectId": project_id,
        "outcome": if stored_errors_exit(&failing) == ErrorsExit::Clean { "ok" } else { "failed" },
        "state": state_filter,
        "rows": stored_errors_json(Some(&shown), labels),
        "errors": stored_errors_json(Some(&failing), labels),
        "hasFreshPresence": has_fresh_presence,
    })
}

/// Show the errors stored on the server for a project's states. With
/// `--wait`, wait for a new report first.
///
/// The errors come from 3 places: sync, after each save (code that does not
/// parse, or a component the design system does not have); a browser showing
/// the state; and the journey worker after it builds states. All land in
/// `stateRenderStatus`, keyed by state ID.
async fn cmd_project_errors(
    project_ref: &str,
    state_filter: Option<&str>,
    wait: bool,
    timeout_secs: Option<u64>,
    json: bool,
) -> Result<()> {
    let client = signed_in_client_or_exit(project_ref, json);
    let project = resolve_project_or_exit(&client, project_ref, json).await;

    let chosen: Option<(String, Option<StateLabel>)> = match state_filter {
        None => None,
        Some(wanted) => match choose_state(&client, &project, wanted).await {
            StateChoice::Found(label) => Some((label.id.clone(), Some(label))),
            StateChoice::Unchecked(id) => Some((id, None)),
            StateChoice::Ambiguous(matches) => {
                let message = ambiguous_state_text(wanted, &matches);
                if json {
                    let states: Vec<_> = matches
                        .iter()
                        .map(|l| serde_json::json!({ "id": l.id, "slug": l.slug, "name": l.name }))
                        .collect();
                    println!(
                        "{}",
                        serde_json::json!({
                            "project": project_ref,
                            "projectId": project.id,
                            "outcome": "state_ambiguous",
                            "state": wanted,
                            "matches": states,
                            "message": message,
                        })
                    );
                } else {
                    eprintln!("{message}");
                }
                std::process::exit(ErrorsExit::NotFound.code());
            }
            StateChoice::NotFound => {
                if json {
                    println!(
                        "{}",
                        serde_json::json!({
                            "project": project_ref,
                            "projectId": project.id,
                            "outcome": "state_not_found",
                            "state": wanted,
                        })
                    );
                } else {
                    eprintln!(
                        "Project {project_ref} has no state called `{wanted}`. Give the \
                         state's name, its slug in `_order.json`, or its ID."
                    );
                }
                std::process::exit(ErrorsExit::NotFound.code());
            }
        },
    };
    let state_id = chosen.as_ref().map(|(id, _)| id.as_str());
    let chosen_labels: Option<Vec<StateLabel>> =
        chosen.as_ref().and_then(|(_, l)| l.clone()).map(|l| vec![l]);

    if !wait {
        let list = client
            .list_state_render_status_for_project(&project.id, None)
            .await?;
        let failing = rows_with_errors(&list.rows, state_id);
        let labels = match &chosen_labels {
            Some(l) => Some(l.clone()),
            None if !failing.is_empty() || (json && !list.rows.is_empty()) => {
                load_state_labels(&client, &project).await
            }
            None => None,
        };
        let exit = stored_errors_exit(&failing);
        if json {
            // `listForProject` no longer reports presence, so read it from
            // its own query to keep `hasFreshPresence` accurate.
            let has_fresh_presence = client
                .project_has_fresh_presence(&project.id)
                .await
                .unwrap_or(false);
            println!(
                "{}",
                project_errors_record(
                    &project.id,
                    state_filter,
                    &list.rows,
                    state_id,
                    labels.as_deref(),
                    has_fresh_presence,
                )
            );
        } else if failing.is_empty() {
            match &chosen {
                Some((id, _)) => println!(
                    "{} has no stored errors.",
                    state_label_text(id, labels.as_deref())
                ),
                None => println!(
                    "No stored errors for this project. Errors are stored when sync saves a \
                     state, when a browser shows it, or when an agent builds it. To render \
                     every state now, run `statecraft project check {project_ref}`."
                ),
            }
        } else {
            print!("{}", stored_errors_text(&failing, labels.as_deref(), now_ms(), ""));
            let n = failing.len();
            println!(
                "\n{n} {} stored errors.",
                if n == 1 { "state has" } else { "states have" }
            );
        }
        if exit != ErrorsExit::Clean {
            std::process::exit(exit.code());
        }
        return Ok(());
    }

    let config = wait::WaitConfig::for_passive_status(parse_timeout_flag(timeout_secs));
    let stream_to_stderr = !json && is_tty();
    let outcome = wait::wait_for_project_render(&client, &project.id, state_id, config, |event| {
        let wait::ProjectWaitEvent::WaitingForFreshSignal = event;
        if stream_to_stderr {
            eprintln!("Waiting for a new report from sync, a browser or an agent…");
        }
    })
    .await?;

    match outcome {
        wait::ProjectRenderOutcome::Ok => {
            if json {
                println!(
                    "{}",
                    serde_json::json!({
                        "projectId": project.id,
                        "outcome": "ok",
                        "state": state_filter,
                    })
                );
            } else {
                println!("The new report has no errors.");
            }
            std::process::exit(ErrorsExit::Clean.code());
        }
        wait::ProjectRenderOutcome::Failed(f) => {
            let labels = match &chosen_labels {
                Some(l) => Some(l.clone()),
                None => load_state_labels(&client, &project).await,
            };
            if json {
                let label = labels
                    .as_deref()
                    .and_then(|l| l.iter().find(|l| l.id == f.state_id));
                println!(
                    "{}",
                    serde_json::json!({
                        "projectId": project.id,
                        "outcome": "failed",
                        "stateId": f.state_id,
                        "stateName": label.map(|l| l.display()),
                        "parseError": f.parse_error,
                        "runtimeError": f.runtime_error.as_ref().map(|e| serde_json::json!({
                            "message": e.message,
                            "hintTitle": e.hint_title,
                        })),
                    })
                );
            } else {
                println!("{}", state_label_text(&f.state_id, labels.as_deref()));
                if let Some(msg) = &f.parse_error {
                    println!("  Code error: {msg}");
                }
                if let Some(rt) = &f.runtime_error {
                    println!("  Render error: {}", rt.message);
                }
            }
            std::process::exit(ErrorsExit::HasErrors.code());
        }
        wait::ProjectRenderOutcome::Timeout => {
            if json {
                println!(
                    "{}",
                    serde_json::json!({
                        "projectId": project.id,
                        "outcome": "timeout",
                    })
                );
            } else {
                eprintln!(
                    "Timed out. No new report arrived for {project_ref}. `--wait` waits for a \
                     new report, so it times out when nobody is editing the project.\n\
                     \n\
                     To see the errors stored now, run `statecraft project errors {project_ref}`. \
                     To render every state now, run `statecraft project check {project_ref}`."
                );
            }
            std::process::exit(ErrorsExit::TimedOut.code());
        }
    }
}

/// Said with every `project check` result. The check renders in Node, which can
/// load things a browser cannot, so a pass here does not prove the canvas
/// renders.
const PROJECT_CHECK_NODE_ONLY: &str = "This check renders in Node, not a browser. It does not \
     show effects, layout, or a bundle that a browser cannot load, such as one that imports a \
     Node built-in module like `node:http`.";

/// The `project check --json` record. `renderedIn` and `note` say the render
/// ran in Node, so a reader does not take `ok` as proof the canvas renders.
/// `storedErrors` holds the errors `project errors` shows, or null when they
/// could not be read.
fn project_check_record(
    project_ref: &str,
    project_id: &str,
    design_system: &str,
    report: &statecraft_sync_core::render_check::RenderReport,
    stored_errors: serde_json::Value,
) -> serde_json::Value {
    serde_json::json!({
        "project": project_ref,
        "projectId": project_id,
        "outcome": if report.ok { "ok" } else { "failed" },
        "renderedIn": "node",
        "note": PROJECT_CHECK_NODE_ONLY,
        "designSystem": design_system,
        "durationMs": report.duration_ms,
        "fatal": report.fatal.as_ref().map(|f| serde_json::json!({
            "message": f.message,
            "module": f.module,
        })),
        "states": report.results.iter().map(|r| serde_json::json!({
            "stateId": r.state_id,
            "name": r.name,
            "ok": r.ok,
            "error": r.error.as_ref().map(|e| serde_json::json!({
                "message": e.message,
                "category": e.category,
                "module": e.module,
            })),
        })).collect::<Vec<_>>(),
        "storedErrors": stored_errors,
    })
}

/// The `project check --json` record when the states could not be rendered.
fn project_check_unavailable_record(
    project_ref: &str,
    project_id: &str,
    reason: &str,
    stored_errors: serde_json::Value,
) -> serde_json::Value {
    serde_json::json!({
        "project": project_ref,
        "projectId": project_id,
        "outcome": "unavailable",
        "reason": reason,
        "storedErrors": stored_errors,
    })
}

/// The stored-errors part of `project check`'s text output. Empty when they
/// could not be read, because a note about that already went to stderr.
fn project_check_stored_text(
    stored: Option<&[StateRenderStatusRow]>,
    labels: Option<&[StateLabel]>,
    now_ms: f64,
) -> String {
    match stored {
        None => String::new(),
        Some([]) => "No errors stored on the server.\n".to_string(),
        Some(rows) => format!(
            "Errors stored on the server, from sync, a browser or an agent:\n{}",
            stored_errors_text(rows, labels, now_ms, "  ")
        ),
    }
}

/// Render every state of a project against its design system's locally built
/// bundle and report the ones that throw. Also show the errors stored on the
/// server, which is what `project errors` shows.
///
/// Reads the project's states off the sync folder, finds the design system's
/// locally built bundle, and renders each state through the same harness the
/// import agents use. Reports per state.
///
/// Deliberately on demand rather than on a loop. The audience is agents: a
/// person editing a state has the canvas open and can see the frame, so the
/// gap this closes is only ever an agent's. Running it on every save would
/// spawn a process per cycle to answer a question nobody asked.
///
/// Exit codes, matching the `ProjectCmd::Check` help: 0 = every state
/// rendered, 1 = at least one did not, 2 = the states could not be rendered,
/// 3 = project not found. Stored errors never change the exit code: a browser
/// error stays stored until a browser renders the state again, so it can be
/// older than the code just rendered. Every non-zero path emits the
/// documented `--json` shape, because a consumer that gets a bare anyhow
/// message for one class of failure and JSON for another has to parse both.
async fn cmd_project_check(project_ref: &str, json: bool) -> Result<()> {
    use statecraft_sync_core::render_check::{self, Outcome, StateToCheck};

    let client = signed_in_client_or_exit(project_ref, json);
    let project = resolve_project_or_exit(&client, project_ref, json).await;

    // Read first, so they are shown even when the render cannot run.
    let stored: Option<Vec<StateRenderStatusRow>> = match client
        .list_state_render_status_for_project(&project.id, None)
        .await
    {
        Ok(list) => Some(rows_with_errors(&list.rows, None)),
        Err(err) => {
            if !json {
                eprintln!("Could not read the errors stored on the server: {err:#}");
            }
            None
        }
    };
    let stored_labels = match &stored {
        Some(rows) if !rows.is_empty() => load_state_labels(&client, &project).await,
        _ => None,
    };
    let stored_json = stored_errors_json(stored.as_deref(), stored_labels.as_deref());

    // Every failure below reports through this, so a `--json` consumer gets
    // the same shape whatever went wrong. An `anyhow` bail here would exit 1
    // — which this command defines as "a state did not render" — and print no
    // JSON at all.
    let unavailable = |reason: String| -> ! {
        if json {
            println!(
                "{}",
                project_check_unavailable_record(project_ref, &project.id, &reason, stored_json.clone())
            );
        } else {
            print!(
                "{}",
                project_check_stored_text(stored.as_deref(), stored_labels.as_deref(), now_ms())
            );
            eprintln!("Could not render the states: {reason}");
        }
        std::process::exit(PROJECT_CHECK_UNAVAILABLE);
    };

    let Some(folder) = statecraft_sync_core::settings::load_sync_folder() else {
        unavailable(
            "no sync folder is set up. Run `statecraft sync <folder>` first. The check \
             reads the states from that folder."
                .to_string(),
        )
    };
    let Some(project_folder) =
        statecraft_sync_core::folder_links::find_project_folder(&folder, &project.id)
    else {
        unavailable(format!(
            "{project_ref} has no folder in {}. Run `statecraft sync` and wait for the project \
             to appear there.",
            folder.display()
        ))
    };

    // `read_states_on_disk` answers `Ok(vec![])` for an unreadable `_order.json`,
    // which is the right answer for the `_status.md` writer and exactly the
    // wrong one here: an empty slice short-circuits to `ok: true`, so a project
    // folder that never finished materialising would report "0 state(s)
    // rendered" and exit 0. The order file is the list of states, so without
    // it there is no question to answer, and that is `unavailable`, not a pass.
    let order_path = project_folder.join("states").join("_order.json");
    if !order_path.exists() {
        unavailable(format!(
            "{} does not exist, so the project's states could not be listed. Run \
             `statecraft sync` and wait for the project to appear.",
            order_path.display()
        ))
    }

    let framework = statecraft_sync_core::state_status::read_project_framework(&project_folder);
    let source_ext = if framework == "vue" { "vue" } else { "jsx" };
    let on_disk =
        match statecraft_sync_core::state_status::read_states_on_disk(&project_folder, source_ext) {
            Ok(states) => states,
            Err(err) => unavailable(format!(
                "reading the project's states from the sync folder: {err:#}"
            )),
        };

    let ds_slug =
        match resolve_project_design_system_slug(&client, &project, &project_folder).await {
            Ok(slug) => slug,
            // "which design system?" is a precondition of the check, not a
            // verdict on a state, so it is `unavailable` like the rest.
            Err(err) => unavailable(format!("{err:#}")),
        };
    let bundle = match render_check::bundle_source::locate(&project.workspace_id, &ds_slug) {
        Ok(b) => b,
        Err(reason) => unavailable(reason),
    };

    let states: Vec<StateToCheck> = on_disk
        .iter()
        .map(|s| StateToCheck {
            state_id: if s.state_id.is_empty() { s.slug.clone() } else { s.state_id.clone() },
            name: s.display_name.clone(),
            code: s.code.clone(),
        })
        .collect();

    if !json {
        eprintln!(
            "Rendering {} state(s) in Node with {}…",
            states.len(),
            bundle.bundle_js.display()
        );
    }

    let report = match render_check::check_states(&framework, &bundle.bundle_js, &states).await {
        Outcome::Ok(report) => report,
        Outcome::Unavailable { reason } => unavailable(reason),
    };

    if json {
        println!(
            "{}",
            project_check_record(project_ref, &project.id, &bundle.slug, &report, stored_json.clone())
        );
    } else {
        // A bundle that will not load fans one cause out to every state, so it
        // is said once at the top rather than repeated per row.
        if let Some(fatal) = &report.fatal {
            eprintln!("\nThe design system's bundle could not be loaded, so no state was rendered.");
            eprintln!("  {}", fatal.message);
            if let Some(m) = &fatal.module {
                eprintln!("  in {m}");
            }
        }
        for r in &report.results {
            if r.ok {
                println!("  ok    {}", r.name);
            } else {
                let e = r.error.as_ref();
                println!(
                    "  FAIL  {} — {}",
                    r.name,
                    e.map(|e| e.message.as_str()).unwrap_or("render failed")
                );
                if let Some(m) = e.and_then(|e| e.module.as_deref()) {
                    println!("        in {m}");
                }
            }
        }
        let failed = report.results.iter().filter(|r| !r.ok).count();
        if failed == 0 {
            println!("\n{} state(s) rendered in Node.", report.results.len());
        } else {
            println!("\n{failed} of {} state(s) failed to render in Node.", report.results.len());
        }
        println!("{PROJECT_CHECK_NODE_ONLY}");
        let stored_text =
            project_check_stored_text(stored.as_deref(), stored_labels.as_deref(), now_ms());
        if !stored_text.is_empty() {
            print!("\n{stored_text}");
        }
    }

    if report.ok {
        Ok(())
    } else {
        std::process::exit(1);
    }
}

/// The design system a project is bound to, by slug.
///
/// `project.json` carries the id, and the slug is what the local registry and
/// the build scratch are keyed on, so this is one lookup rather than a stored
/// mapping.
async fn resolve_project_design_system_slug(
    client: &BackendHttpClient,
    project: &statecraft_sync_core::backend_client::ProjectSummary,
    project_folder: &std::path::Path,
) -> Result<String> {
    #[derive(serde::Deserialize)]
    struct Meta {
        #[serde(rename = "designSystemId", default)]
        design_system_id: Option<String>,
    }
    let raw = std::fs::read_to_string(project_folder.join("project.json"))
        .context("reading project.json from the sync folder")?;
    let meta: Meta = serde_json::from_str(&raw).context("parsing project.json")?;
    let ds_id = meta.design_system_id.unwrap_or_default();
    if ds_id.is_empty() {
        bail!("project.json does not name a design system, so there is nothing to render against.");
    }
    let metas = client
        .list_design_systems_meta_for_workspace(&project.workspace_id)
        .await
        .context("listing the workspace's design systems")?;
    metas
        .into_iter()
        .find(|m| m.id == ds_id)
        .map(|m| m.slug)
        .ok_or_else(|| {
            anyhow::anyhow!(
                "the design system this project points at ({ds_id}) is not in this workspace."
            )
        })
}

/// Send a project's edited files to the server now, and write the app's changes
/// to the files. Says why if an edit cannot be sent. Safe to run again, and
/// while the Mac app is syncing the same folder.
async fn cmd_project_resync(project_ref: &str, json: bool) -> Result<()> {
    let mut project_id = None;
    let result = project_resync(project_ref, json, &mut project_id).await;
    if let (true, Err(err)) = (json, &result) {
        println!("{}", project_resync_failed_record(project_ref, project_id.as_deref(), err));
    }
    result
}

/// The `project resync --json` record when the resync failed. `project_id` is
/// `None` when the project could not be found.
fn project_resync_failed_record(
    project_ref: &str,
    project_id: Option<&str>,
    err: &anyhow::Error,
) -> serde_json::Value {
    serde_json::json!({
        "project": project_ref,
        "projectId": project_id,
        "outcome": "failed",
        "reason": format!("{err:#}"),
    })
}

async fn project_resync(project_ref: &str, json: bool, project_id: &mut Option<String>) -> Result<()> {
    let client = signed_in_client()?;
    let project = resolve_project_summary(&client, project_ref).await?;
    *project_id = Some(project.id.clone());

    let folder = statecraft_sync_core::settings::load_sync_folder().context(
        "No sync folder configured. Run `statecraft sync <folder>` first so there are \
         local files to push.",
    )?;
    // Opening the links also checks that the sync folder is the same one.
    let server_id = client.server_id().await?;
    drop(statecraft_sync_core::folder_links::FolderLinks::open(&folder, &server_id)?);
    let Some(project_folder) =
        statecraft_sync_core::folder_links::find_project_folder(&folder, &project.id)
    else {
        bail!(
            "{project_ref} has no folder in {}, so there is nothing to send. Run \
             `statecraft sync` and wait for the project to appear there.",
            folder.display()
        );
    };

    let session_id = session::load_or_create()?;
    if !json {
        eprintln!("→ comparing {project_ref} with its files…");
    }
    let engine = SyncEngine::start(
        project.id.clone(),
        project_folder,
        client.clone(),
        session_id,
    )
    .await
    .context("starting one-shot sync engine for resync")?;

    let pass = engine.sync_files().await;
    let failed = engine.send_failures() > 0;
    // Stop the engine before returning, so the process can end.
    engine.stop().await;
    pass.context("writing the project's files")?;
    if failed {
        bail!(
            "Some edits in {project_ref} could not be sent. They are still in the files. The \
             reason is in the log above."
        );
    }

    if json {
        println!(
            "{}",
            serde_json::json!({
                "project": project_ref,
                "projectId": project.id,
                "outcome": "resynced",
            })
        );
    } else {
        println!("✓ {project_ref} and its files match.");
    }
    Ok(())
}

struct DsCreateArgs {
    workspace: Option<String>,
    name: String,
    framework: Option<String>,
    from: DsTemplateArg,
    package: Option<String>,
    version: Option<String>,
    stylesheet: Option<String>,
    components: Vec<String>,
}

async fn cmd_design_system_create(args: DsCreateArgs) -> Result<()> {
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

fn require_flag<'a>(
    flag: &str,
    value: &'a Option<String>,
    context: &str,
) -> Result<&'a str> {
    match value.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => Ok(s),
        None => anyhow::bail!("{flag} is required {context}"),
    }
}

fn ensure_unset(flag: &str, value: &Option<String>) -> Result<()> {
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
async fn cmd_design_system_connect(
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

/// Long help for `statecraft component`. [`with_team_help`] adds a sentence
/// on a team server.
const COMPONENT_HELP: &str = "\
Change a design system's components by drawing them on the canvas.

A pending edit is a project for 1 component. Its states show how the component
should look, which can differ from its code. Live is the design system as last
published from its code.

1. Run `component edit <design-system> <component>`. It makes the project and
   prints its folder. The folder holds `_component.json`, which names the
   component's source file. A new project has no states.
2. Write the states as `states/*.jsx`, or `states/*.vue` for a Vue design
   system.
3. Hand off the change in 1 of 3 ways:
   - Run `statecraft export <workspace>/<component-project> --repo <owner/name>`.
     This opens a pull request.
   - Hand off in the editor. For a design system from GitHub or GitLab, this
     opens a pull request. For one added from a folder, it writes into that
     folder.
   - Ask your coding agent. It lists pending edits with the
     `list_pending_component_edits` tool, changes the files and publishes
     with `publish_local_design_system`.
4. End the pending edit when the change is merged and published. Handing off
   does not end it. A CI job ends every pending edit in the design system
   with `design-system publish --clear-pending-edits`. Or end 1 by hand with
   `component revert`.

`component list` shows which components have pending edits, and whether the
design system's preview includes them.

If this computer rebuilds the design system on save (added with
`design-system add`), you can also change the component's code directly. Each
rebuild changes Live.

EXAMPLES:

  statecraft component list acme/bazaar-ui
  statecraft component edit acme/bazaar-ui Button
  statecraft component edit acme/bazaar-ui Button --source src/ui/Button.tsx
  statecraft component revert acme/bazaar-ui Button
";

/// Long help for `statecraft component revert`. [`with_team_help`] adds a
/// sentence on a team server.
const COMPONENT_REVERT_HELP: &str = "\
Delete a component's pending edit.

This deletes its project, states, saved versions and comments, and cannot be
undone. If it was the last pending edit, the design system's preview is also
deleted. Runs that use the project are stopped.

Asks you to confirm first. Pass --yes to skip the question.";

/// Added on a team server, where pending edits are shared. Local mode has 1
/// person, so the editor leaves the same sentence out there.
const TEAM_PENDING_EDITS_NOTE: &str = "Everyone in the workspace sees pending edits.";

/// The CLI with the sentences that only hold on a team server. Help is
/// written for Local mode, which this computer uses unless it has signed in
/// to a team server.
fn with_team_help(cli: clap::Command, team: bool) -> clap::Command {
    if !team {
        return cli;
    }
    let group = COMPONENT_HELP.replace(
        "Each\nrebuild changes Live.",
        "Each\nrebuild changes Live for everyone in the workspace.",
    );
    let group = group.replace(
        "published from its code.\n",
        &format!("published from its code. {TEAM_PENDING_EDITS_NOTE}\n"),
    );
    let revert = COMPONENT_REVERT_HELP.replace(
        "cannot be\nundone.",
        "cannot be\nundone. This deletes it for everyone in the workspace.",
    );
    cli.mut_subcommand("component", |c| {
        c.long_about(group).mut_subcommand("revert", |r| r.long_about(revert))
    })
}

/// A component a design system declares in its YAML. Several catalog entries
/// can share one name, as `Button`, "Icon button" and "Button with icon" do in
/// a YAML that lists variants. They are one component: one project and one
/// source file.
#[derive(Debug, Clone, PartialEq, Eq)]
struct DeclaredComponent {
    /// The name in the code, such as `AuthNotice`: the entries' `tagName`.
    name: String,
    /// The catalog labels of the entries with this name, in YAML order and
    /// without repeats. An entry with no label adds the name.
    labels: Vec<String>,
}

impl DeclaredComponent {
    /// `AuthNotice ("Auth notice")`, `Button ("Icon button", "Button with
    /// icon")`, or the name alone when no label differs from it.
    fn describe(&self) -> String {
        let other: Vec<String> =
            self.labels.iter().filter(|l| **l != self.name).map(|l| format!("\"{l}\"")).collect();
        if other.is_empty() {
            self.name.clone()
        } else {
            format!("{} ({})", self.name, other.join(", "))
        }
    }
}

/// The pending edit for `component`. An edit is keyed by the name. Edits saved
/// before 13 December 2026 are keyed by a label, so a label match counts when
/// no edit has the name. A label that is also the name of a declared
/// component belongs to that component, so it never matches here: with
/// `{tagName: Panel, label: Card}` and `{tagName: Card}`, the edit keyed
/// `Card` is `Card`'s.
fn pending_edit_for<'a>(
    edits: &'a [ComponentEditRow],
    component: &DeclaredComponent,
    declared: &[DeclaredComponent],
) -> Option<&'a ComponentEditRow> {
    edits.iter().find(|e| e.component_name == component.name).or_else(|| {
        edits.iter().find(|e| {
            component.labels.contains(&e.component_name)
                && !declared.iter().any(|c| c.name == e.component_name)
        })
    })
}

/// One line of `component list`: a declared component and its pending edit,
/// or a pending edit whose component is no longer in the YAML.
#[derive(Debug)]
struct ComponentListRow<'a> {
    component: Option<&'a DeclaredComponent>,
    edit: Option<&'a ComponentEditRow>,
}

fn component_list_rows<'a>(
    declared: &'a [DeclaredComponent],
    edits: &'a [ComponentEditRow],
) -> Vec<ComponentListRow<'a>> {
    let mut rows: Vec<ComponentListRow<'a>> = declared
        .iter()
        .map(|c| ComponentListRow { component: Some(c), edit: pending_edit_for(edits, c, declared) })
        .collect();
    for edit in edits {
        if !rows.iter().any(|r| r.edit.is_some_and(|e| e.project_id == edit.project_id)) {
            rows.push(ComponentListRow { component: None, edit: Some(edit) });
        }
    }
    rows
}

/// The key of the pending edit `component revert` removes, or `None` when the
/// component has none. An edit whose key is exactly `input` comes first, so an
/// edit for a component that was renamed or removed, or one saved under a
/// label, can still be removed. Otherwise `input` is resolved against the YAML.
fn revert_target(
    declared: &[DeclaredComponent],
    edits: &[ComponentEditRow],
    input: &str,
    ds_label: &str,
) -> Result<Option<String>> {
    let input = input.trim();
    if let Some(edit) = edits.iter().find(|e| e.component_name == input) {
        return Ok(Some(edit.component_name.clone()));
    }
    if declared.is_empty() {
        return Ok(None);
    }
    let component = resolve_declared_component(declared, input, ds_label)?;
    Ok(pending_edit_for(edits, component, declared).map(|e| e.component_name.clone()))
}

/// The components a design system declares, read out of its YAML, by name.
///
/// Reads `components:` only, deliberately not the bundle's export list. A
/// component the design system does not declare is not in the canvas palette
/// either, so offering to edit it would produce a project whose frames can
/// never render.
///
/// `components:` is a sequence of maps rather than a mapping keyed by name.
/// See `ComponentZ` and `components: z.array(ComponentZ)` in
/// `src/adapters/yamlSchema.ts`, the schema's only definition. The name is each
/// entry's `tagName`, because that is what the design system page's Edit
/// action uses (`componentTarget` in
/// `src/components/componentEditing/componentTarget.ts`) and therefore what is
/// stored as `componentContext.componentName`. The server finds an open
/// component project by that name, so the CLI must use the same one.
fn declared_components(yaml: &str) -> Vec<DeclaredComponent> {
    let Ok(doc) = serde_yaml::from_str::<serde_yaml::Value>(yaml) else {
        return Vec::new();
    };
    let Some(seq) = doc.get("components").and_then(|c| c.as_sequence()) else {
        return Vec::new();
    };
    let mut components: Vec<DeclaredComponent> = Vec::new();
    for entry in seq {
        let Some(name) = entry.get("tagName").and_then(|t| t.as_str()) else {
            continue;
        };
        let label = entry
            .get("label")
            .and_then(|l| l.as_str())
            .filter(|l| !l.is_empty())
            .unwrap_or(name)
            .to_string();
        match components.iter_mut().find(|c| c.name == name) {
            Some(c) => {
                if !c.labels.contains(&label) {
                    c.labels.push(label);
                }
            }
            None => components.push(DeclaredComponent { name: name.to_string(), labels: vec![label] }),
        }
    }
    components.sort_by(|a, b| a.name.cmp(&b.name));
    components
}

/// The declared component `input` names. An exact name match comes first; an
/// exact label match is used only when no name matches. Refuses an input that
/// matches no component, or labels of more than one name. No partial or
/// case-insensitive matching: the result picks which project to open. Spaces
/// around `input` are ignored, as the server ignores them.
fn resolve_declared_component<'a>(
    declared: &'a [DeclaredComponent],
    input: &str,
    ds_label: &str,
) -> Result<&'a DeclaredComponent> {
    let input = input.trim();
    let by_name: Vec<&DeclaredComponent> = declared.iter().filter(|c| c.name == input).collect();
    let matches = if by_name.is_empty() {
        declared.iter().filter(|c| c.labels.iter().any(|l| l == input)).collect()
    } else {
        by_name
    };
    match matches.as_slice() {
        [one] => Ok(one),
        [] => bail!(
            "'{input}' is not a component of {ds_label}. Use one of these names: {}.",
            declared.iter().map(DeclaredComponent::describe).collect::<Vec<_>>().join(", ")
        ),
        several => bail!(
            "'{input}' matches more than one component of {ds_label}: {}. Change the \
             design system's YAML so each component has its own name and label.",
            several.iter().map(|c| c.describe()).collect::<Vec<_>>().join(", ")
        ),
    }
}

/// Where this machine keeps the design system's checkout.
///
/// Two registries, because a design system arrives one of two ways: `kind:
/// live` registers a repo root for continuous publishing, and a folder import
/// (#223) records a binding for serving over the relay. Either is a real
/// checkout, and neither is on the server, which is why `--repo` exists as a
/// third option.
fn resolve_local_checkout(ds: &DesignSystemRow, explicit: Option<PathBuf>) -> Result<PathBuf> {
    if let Some(path) = explicit {
        if !path.is_dir() {
            bail!("--repo {} is not a directory.", path.display());
        }
        return Ok(path);
    }
    if let Ok(entries) = registry::for_workspace(&ds.workspace_id) {
        if let Some(entry) = entries.iter().find(|e| e.slug == ds.slug) {
            return Ok(entry.repo_root.clone());
        }
    }
    if let Ok(Some(entry)) = statecraft_sync_core::folder_sources::resolve(&ds.id) {
        return Ok(entry.root);
    }
    bail!(
        "This machine has no checkout registered for '{}'. Pass --repo <path> to the \
         repository that holds the design system's source.",
        ds.slug
    )
}

/// Find the component's source file inside the design system's own tree.
///
/// Scoped to the tree the manifest's `entry` points at rather than the whole
/// repo. That is the same boundary the write guard uses, so what the CLI will
/// read and what a handoff will write cannot disagree.
///
/// Returns an error rather than guessing when there are several candidates. The
/// path is persisted as the handoff's write scope, so a wrong pick does not
/// fail now; it fails much later by rewriting the wrong file. `--source` is the
/// escape hatch, per "ask, don't detect".
///
/// Either way, the file's real path must be in the repository and outside
/// every `node_modules` folder ([`check_component_source`]). The returned
/// path is that real path, relative to the repository.
///
/// [`check_component_source`]: statecraft_sync_core::component_source::check_component_source
fn locate_component_source(
    repo_root: &Path,
    component: &str,
    explicit: Option<&str>,
) -> Result<String> {
    let found = match explicit {
        Some(source) => source.to_string(),
        None => statecraft_sync_core::component_source::find_component_source(repo_root, component)
            .map_err(|e| anyhow::anyhow!(e))?,
    };
    Ok(statecraft_sync_core::component_source::check_component_source(repo_root, &found)?)
}

async fn cmd_component_list(ds_ref: &str, json: bool) -> Result<()> {
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;
    let edits = client.list_component_edits(&ds.id).await?;
    let preview = client.preview_status_for_design_system(&ds.id).await?;
    let declared = declared_components(&ds.yaml);
    let rows = component_list_rows(&declared, &edits);

    if json {
        println!("{}", serde_json::to_string_pretty(&component_list_json(&rows, &preview))?);
        return Ok(());
    }

    let team = !client.local_single_user().await?;
    for line in component_list_text(&format!("{ws_slug}/{}", ds.slug), &rows, &preview, team, now_ms()) {
        println!("{line}");
    }
    Ok(())
}

/// Whether the preview includes this row's pending edit. The preview records
/// each edit by its key, as the editor's "In preview" tag reads it.
fn row_in_preview(row: &ComponentListRow<'_>, preview: &PreviewStatus) -> bool {
    match (row.edit, &preview.preview) {
        (Some(edit), Some(built)) => built.covered_components.contains(&edit.component_name),
        _ => false,
    }
}

/// `component list --json`: 1 record for each row. `preview` repeats on each
/// record, so the output stays a list.
fn component_list_json(rows: &[ComponentListRow<'_>], preview: &PreviewStatus) -> serde_json::Value {
    let preview_json = serde_json::json!({
        "builtAt": preview.preview.as_ref().map(|p| p.built_at),
        "building": preview.active_run.is_some(),
    });
    serde_json::Value::Array(
        rows.iter()
            .map(|r| {
                serde_json::json!({
                    "component": r.component.map_or_else(
                        || r.edit.map(|e| e.component_name.clone()),
                        |c| Some(c.name.clone()),
                    ),
                    "labels": r.component.map(|c| c.labels.clone()).unwrap_or_default(),
                    "declared": r.component.is_some(),
                    "pending": r.edit.is_some(),
                    "editKey": r.edit.map(|e| e.component_name.clone()),
                    "projectSlug": r.edit.map(|e| e.project_slug.clone()),
                    "sourcePath": r.edit.map(|e| e.component_source_path.clone()),
                    "inPreview": row_in_preview(r, preview),
                    "preview": preview_json.clone(),
                })
            })
            .collect(),
    )
}

/// The lines `component list` prints. `team` adds the sentence that only
/// holds on a team server. `now_ms` dates the preview.
fn component_list_text(
    ds_label: &str,
    rows: &[ComponentListRow<'_>],
    preview: &PreviewStatus,
    team: bool,
    now_ms: f64,
) -> Vec<String> {
    let mut lines = Vec::new();
    if rows.is_empty() {
        lines.push(format!(
            "'{ds_label}' declares no components, so there is nothing to edit. Add a \
             `components:` block to its YAML first."
        ));
        return lines;
    }

    let shown: Vec<String> = rows
        .iter()
        .map(|r| match (r.component, r.edit) {
            (Some(c), _) => c.describe(),
            (None, Some(e)) => e.component_name.clone(),
            (None, None) => String::new(),
        })
        .collect();
    let width = shown.iter().map(|s| s.chars().count()).max().unwrap_or(12);
    // As in the editor, a row says whether the preview includes it only when
    // there is a preview.
    let preview_width = "waiting for preview".len();
    for (r, name) in rows.iter().zip(&shown) {
        let note = match (r.component, r.edit) {
            (None, Some(_)) => "  not in the YAML any more".to_string(),
            (Some(c), Some(e)) if e.component_name != c.name => {
                format!("  saved under \"{}\"", e.component_name)
            }
            _ => String::new(),
        };
        let Some(edit) = r.edit else {
            lines.push(format!("{name:<width$}  live"));
            continue;
        };
        let in_preview = match &preview.preview {
            None => String::new(),
            Some(_) if row_in_preview(r, preview) => format!("{:<preview_width$}  ", "in preview"),
            Some(_) => format!("{:<preview_width$}  ", "waiting for preview"),
        };
        let source = if edit.component_source_path.is_empty() {
            "source file not recorded"
        } else {
            edit.component_source_path.as_str()
        };
        lines.push(format!(
            "{name:<width$}  pending edit  {in_preview}{}  ({source}){note}",
            edit.project_slug
        ));
    }

    let pending = rows.iter().filter(|r| r.edit.is_some()).count();
    if pending > 0 {
        lines.push(String::new());
        lines.push(format!(
            "{pending} pending edit{}. {} not in the code yet.{}",
            if pending == 1 { "" } else { "s" },
            if pending == 1 { "It is" } else { "They are" },
            if team { " Everyone in this workspace sees them." } else { "" },
        ));
    }
    match &preview.preview {
        Some(built) => {
            lines.push(format!(
                "Preview built {}. It shows the pending edits as they were then.",
                format_age_ms(now_ms - built.built_at)
            ));
        }
        None if pending > 0 => lines.push("No preview built. Build one in the editor.".to_string()),
        None => {}
    }
    if preview.active_run.is_some() {
        lines.push("A new preview is being built.".to_string());
    }
    lines
}

/// What `component edit` says when it cannot use the sync folder.
fn sync_folder_unusable_message(err: &anyhow::Error) -> String {
    format!(
        "Cannot use your sync folder: {err:#}. No pending edit was made. If the folder is on a \
         drive, connect the drive and try again. Or choose a sync folder with \
         `statecraft config set sync-folder <folder>`."
    )
}

/// What to say when the server would not change an existing edit's source
/// file. A server older than `replaceSourcePath` refuses the argument.
fn replace_source_refused(component: &str, err: &anyhow::Error) -> String {
    let text = format!("{err:#}");
    if statecraft_sync_core::backend_client::is_unknown_argument_error(&text, "replaceSourcePath") {
        format!(
            "Your team's Statecraft server is older and kept the stored source file for {component}. \
             Update the server, or discard the edit and start again."
        )
    } else {
        format!("Statecraft could not change the stored source file for {component}: {text}")
    }
}

async fn cmd_component_edit(
    ds_ref: &str,
    component: &str,
    repo: Option<PathBuf>,
    source: Option<&str>,
) -> Result<()> {
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;

    // The server reuses an open project only for the same key, so a label
    // must become the name before it is sent. An edit saved under a label
    // before 13 December 2026 keeps its label as the key.
    let declared = declared_components(&ds.yaml);
    let component = component.trim();
    let (component, key) = if declared.is_empty() {
        (component.to_string(), component.to_string())
    } else {
        let found = resolve_declared_component(&declared, component, &format!("{ws_slug}/{}", ds.slug))?;
        let edits = client.list_component_edits(&ds.id).await?;
        let key = match pending_edit_for(&edits, found, &declared) {
            Some(edit) if edit.component_name != found.name => {
                println!(
                    "'{}' has a pending edit saved under its label \"{}\". Opening that edit.",
                    found.name, edit.component_name
                );
                edit.component_name.clone()
            }
            _ => found.name.clone(),
        };
        (found.name.clone(), key)
    };
    let component = component.as_str();

    if source.is_none() {
        if let Some(pkg) = ds
            .package_exports
            .as_deref()
            .and_then(|list| list.iter().find(|pe| pe.name == component))
            .map(|pe| pe.package.as_str())
        {
            bail!(
                "'{component}' comes from {pkg}, an installed package, so its source is not in this repository and cannot be edited here."
            );
        }
    }

    let repo_root = resolve_local_checkout(&ds, repo)?;
    let source_path = locate_component_source(&repo_root, component, source)?;

    // Check the sync folder before the server makes anything, so a missing
    // folder or marker leaves nothing behind.
    let sync_root = statecraft_sync_core::settings::load_sync_folder();
    if let Some(root) = &sync_root {
        let server_id = client.server_id().await?;
        if let Err(err) = statecraft_sync_core::folder_links::FolderLinks::open(root, &server_id) {
            bail!("{}", sync_folder_unusable_message(&err));
        }
    }

    // The first call never asks to replace the stored path, so a first edit
    // works on a server that does not know `replaceSourcePath`.
    let mut created = client
        .create_local_component_edit(&ds.workspace_id, &ds.id, &key, &source_path, false)
        .await?;
    if created.already_editing && source.is_some() {
        match client
            .create_local_component_edit(&ds.workspace_id, &ds.id, &key, &source_path, true)
            .await
        {
            Ok(replaced) => created = replaced,
            Err(err) => println!("{}", replace_source_refused(component, &err)),
        }
    }

    if created.source_path_changed {
        println!("The pending edit for '{component}' now uses {source_path} as its source file.");
    }

    // Seed the folder directly, exactly as `project create` does and for the
    // same reason: the daemon's reconcile is the only other path and it lagged
    // 3-15 minutes in trial runs, which is unusable for a verb whose entire
    // output is a folder you're about to work in. The daemon adopts what it
    // finds; nothing here writes content it owns.
    if let Some(sync_root) = sync_root {
        let linked = link_new_project(
            &client,
            &sync_root,
            &ds.workspace_id,
            &ws_slug,
            &created.project_id,
            &created.slug,
        )
        .await;
        // The pending edit exists now. Running this command again opens it.
        let project_folder = match linked {
            Ok(folder) => folder,
            Err(err) => {
                println!(
                    "Made the pending edit for '{component}' in project {}, but could not make its \
                     folder: {err:#}. Sync makes the folder when it next runs, or run this \
                     command again.",
                    created.slug
                );
                return Ok(());
            }
        };
        if let Err(e) = statecraft_sync_core::serializer::seed_component_json(
            &project_folder,
            &ds.id,
            Some(&ds.slug),
            &key,
            &source_path,
        ) {
            tracing::warn!("Couldn't seed _component.json: {e:#}");
        }
        if created.already_editing {
            println!("'{component}' already has a pending edit. Opening its project.");
        }
        println!("Project folder: {}", project_folder.display());
        let top = statecraft_sync_core::component_source::repository_root(&repo_root).unwrap_or(repo_root.clone());
        println!("Source file:    {}/{}", top.display(), source_path);
        // Framework-aware, because the daemon serializes Vue states as `.vue`
        // `<template>` source and React ones as `.jsx` — telling a Vue user to
        // write JSX sends them to a file the watcher will never adopt.
        if ds.framework.as_deref() == Some("vue") {
            println!(
                "\nNext, read the source file and write 1 state in `states/*.vue` for each \
                 variant, such as default, disabled and each size. Each state is a \
                 `<template>` block. Write each variant out in full, with no shared helpers."
            );
        } else {
            println!(
                "\nNext, read the source file and write 1 state in `states/*.jsx` for each \
                 variant, such as default, disabled and each size. Each state is a single \
                 expression, so write each variant out in full, with no shared helpers."
            );
        }
    } else {
        println!(
            "Made the project {}. This computer has no sync folder, so the project has no \
             folder to edit. Run `statecraft sync <folder>` first.",
            created.slug
        );
    }
    Ok(())
}

async fn cmd_component_revert(ds_ref: &str, component: &str, yes: bool) -> Result<()> {
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;

    let declared = declared_components(&ds.yaml);
    let edits = client.list_component_edits(&ds.id).await?;
    let Some(component) =
        revert_target(&declared, &edits, component, &format!("{ws_slug}/{}", ds.slug))?
    else {
        println!("'{}' has no pending edit, so there is nothing to revert.", component.trim());
        return Ok(());
    };
    let component = component.as_str();

    let team = !client.local_single_user().await?;
    let prompt = revert_prompt(component, &format!("{ws_slug}/{}", ds.slug), team);
    if !confirm_destructive(&prompt, yes)? {
        println!("Pending edit kept.");
        std::process::exit(1);
    }

    client.revert_component_to_live(&ds.id, component).await?;
    println!("Deleted the pending edit for '{component}'. It shows as Live again.");
    Ok(())
}

/// The question `component revert` asks before it deletes anything.
fn revert_prompt(component: &str, ds_label: &str, team: bool) -> String {
    format!(
        "Delete the pending edit for '{component}' in {ds_label}? This deletes its project, \
         states, saved versions and comments, and cannot be undone.{}",
        if team { " This deletes it for everyone in the workspace." } else { "" }
    )
}

async fn cmd_preview_status(ds_ref: &str, json: bool) -> Result<()> {
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;
    let status = client.preview_status_for_design_system(&ds.id).await?;

    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "designSystem": format!("{}/{}", ws_slug, ds.slug),
                "pendingComponentCount": status.pending_component_count,
                "building": status.active_run.as_ref().map(|r| r.status.clone()),
                "preview": status.preview.as_ref().map(|p| serde_json::json!({
                    "builtAt": p.built_at,
                    "coveredComponents": p.covered_components,
                })),
            }))?
        );
        return Ok(());
    }

    println!("{}/{}", ws_slug, ds.slug);
    println!("  pending edits: {}", status.pending_component_count);
    if let Some(run) = &status.active_run {
        println!(
            "  building now:  {}{}",
            run.status,
            run.current_phase
                .as_deref()
                .map(|p| format!(" ({p})"))
                .unwrap_or_default()
        );
    }
    match &status.preview {
        Some(p) => {
            println!("  preview:       built, covering {}", p.covered_components.join(", "));
            // A preview serves whatever the last build produced until someone
            // rebuilds it. Say so, because the count above can already have
            // moved past it.
            println!("  note:          a snapshot of those edits at build time, not a live view");
        }
        None => println!("  preview:       none built"),
    }
    Ok(())
}

async fn cmd_design_system_list(workspace_ref: Option<&str>, json: bool) -> Result<()> {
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
async fn resolve_design_system(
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
async fn design_system_full_names(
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

async fn cmd_design_system_rename(ds_ref: &str, new_name: &str) -> Result<()> {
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

async fn cmd_design_system_rm(ds_ref: &str, yes: bool) -> Result<()> {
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

struct InstallPromptInputs<'a> {
    repo_root: &'a Path,
    install_cwd: Option<String>,
    install_command: Option<String>,
    package_manager: Option<String>,
    skip_install: bool,
    run_install_scripts: bool,
    workspace_build_command: Option<String>,
    non_interactive: bool,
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
fn collect_install_config(inputs: InstallPromptInputs<'_>) -> Result<InstallConfig> {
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
fn package_json_package_manager(dir: &Path) -> Option<&'static str> {
    use statecraft_sync_core::importer::bundler::{declared_package_manager, InstallOverrides};
    declared_package_manager(dir, &InstallOverrides::default()).map(|(pm, _, _)| pm.as_str())
}

/// Flags for `design-system add`.
///
/// Holds only the settings that apply to every bundler. The settings that
/// apply only to the built-in bundler (Tailwind, CSS engine, UnoCSS, Panda,
/// SCSS and resolve conditions) stay on the hidden `live register`.
#[derive(Args)]
struct AddArgs {
    /// The folder that holds your component library. Type `.` for the
    /// current folder.
    #[arg(value_name = "FOLDER")]
    folder: PathBuf,
    /// Use this statecraft.yaml, relative to the folder. It holds every
    /// setting, and its `slug:` names the design system. Nothing is asked.
    #[arg(long, value_name = "PATH")]
    manifest: Option<PathBuf>,
    /// Workspace, as a slug or ID. Needed only if you belong to more than 1.
    #[arg(long, alias = "ws")]
    workspace: Option<String>,
    /// Short name for the design system: lower case with hyphens, 3 to 32
    /// characters. With `--manifest`, only needed when statecraft.yaml has
    /// no `slug:`.
    #[arg(long)]
    slug: Option<String>,
    /// Display name. Defaults to the slug in title case.
    #[arg(long, conflicts_with = "manifest")]
    name: Option<String>,
    /// `react` or `vue`, to match the components.
    #[arg(long, value_parser = ["react", "vue"], conflicts_with = "manifest")]
    framework: Option<String>,
    /// The file that exports every component to show on the canvas,
    /// relative to the folder.
    #[arg(long, conflicts_with = "manifest")]
    entry: Option<PathBuf>,
    /// The bundler your repository uses, or `none` for Statecraft's
    /// built-in bundler. Statecraft does not work this out for you.
    #[arg(long, value_parser = bundler_values(), conflicts_with = "manifest")]
    bundler: Option<String>,
    /// The bundler's config file, relative to the folder, such as
    /// `vite.config.ts`.
    #[arg(long, conflicts_with = "manifest")]
    bundler_config: Option<PathBuf>,
    /// A file whose default export wraps every state, for example in your
    /// theme provider. In React it renders `{children}`. In a Vue file it
    /// renders `<slot/>`.
    #[arg(long = "frame", conflicts_with = "manifest")]
    frame_component: Option<PathBuf>,
    /// A file whose default export is `(app) => void`. Statecraft calls it on
    /// the Vue app before it mounts, for plugins such as Vuetify.
    #[arg(long = "frame-install", conflicts_with = "manifest")]
    frame_install: Option<PathBuf>,
    /// Exact Vue version to build and render with, such as `3.5.13`. Only
    /// with `--framework vue`.
    #[arg(long = "vue-version", conflicts_with = "manifest")]
    vue_version: Option<String>,
    /// Folder to install packages from, relative to the folder you add.
    #[arg(long, conflicts_with = "manifest")]
    install_cwd: Option<String>,
    /// Command to install packages in place of the package manager's own.
    #[arg(long, conflicts_with = "manifest")]
    install_command: Option<String>,
    /// `npm`, `pnpm`, `yarn` or `bun`, optionally with `@<version>`.
    #[arg(long, value_parser = parse_package_manager_flag, conflicts_with = "manifest")]
    package_manager: Option<String>,
    /// Do not install packages. Use it when you manage `node_modules`
    /// yourself.
    #[arg(long, conflicts_with = "manifest")]
    skip_install: bool,
    /// Run install scripts such as `postinstall`. Off by default.
    #[arg(long, conflicts_with = "manifest")]
    run_install_scripts: bool,
    /// Command to run after the install and before the build, such as
    /// `pnpm -r build` in a monorepo.
    #[arg(long = "workspace-build-cmd", conflicts_with = "manifest")]
    workspace_build_command: Option<String>,
    /// Import alias as `name=path`. Repeat it for more.
    #[arg(long = "alias", value_parser = parse_alias_flag, conflicts_with = "manifest")]
    aliases: Vec<(String, String)>,
    /// Build-time constant as `KEY=VALUE`, where VALUE is JSON. Repeat it
    /// for more.
    #[arg(long = "define", value_parser = parse_define_flag, conflicts_with = "manifest")]
    defines: Vec<(String, String)>,
    /// Replace a statecraft.yaml that is already in the folder.
    #[arg(long, conflicts_with = "manifest")]
    force: bool,
    /// Wait until the first build ends.
    ///
    /// Exit codes: 0 the build worked, 1 the build failed, 4 someone else
    /// published the design system while this waited, 124 the wait timed out.
    #[arg(long)]
    wait: bool,
    /// Seconds to wait with `--wait`. `0` waits with no limit. Defaults to
    /// 900.
    #[arg(long)]
    timeout: Option<u64>,
    /// Print 1 JSON record on stdout, in place of progress lines on stderr.
    #[arg(long)]
    json: bool,
}

/// The `--bundler` values: every bundler the build driver runs, plus `none`
/// for the built-in bundler. Read from the build driver's own list.
fn bundler_values() -> Vec<clap::builder::PossibleValue> {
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
fn add_missing_flags(args: &AddArgs) -> Vec<&'static str> {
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
fn check_add_can_run(args: &AddArgs, can_prompt: bool) -> Result<()> {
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
fn add_folder(folder: &Path) -> Result<PathBuf> {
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
fn add_manifest_slug(manifest: &Path, slug_flag: Option<&str>) -> Result<String> {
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

async fn cmd_design_system_add(args: AddArgs) -> Result<()> {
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
struct AddAnswers {
    slug: String,
    name: Option<String>,
    framework: String,
    entry: PathBuf,
    /// `None` for the built-in bundler.
    bundler: Option<String>,
    bundler_config: Option<PathBuf>,
    frame_component: Option<PathBuf>,
    frame_install: Option<PathBuf>,
    vue_version: Option<String>,
    install: statecraft_sync_core::live_source::init::InstallConfig,
    aliases: Vec<(String, String)>,
    defines: Vec<(String, String)>,
    /// Tailwind, CSS engine and the rest. Asked only for the built-in
    /// bundler, because a repo's own bundler already handles them.
    built_in_css: Option<BuiltInCss>,
    force: bool,
}

/// The CSS settings only the built-in bundler needs.
#[derive(Debug, Clone, PartialEq)]
struct BuiltInCss {
    tailwind_mode: Option<String>,
    tailwind_globals_css: Vec<String>,
    tailwind_config: Option<String>,
    css_engine: Option<String>,
    panda_config: Option<String>,
    css_engine_imports: Vec<String>,
    css_engine_imports_replace_defaults: bool,
}

impl AddAnswers {
    fn into_generate_args(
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
fn ask_add_questions(folder: &Path, args: AddArgs) -> Result<AddAnswers> {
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

async fn cmd_rebuild(args: RebuildArgs) -> Result<()> {
    let (workspace, slug) = resolve_live_ref(args.design_system).await?;
    cmd_local_build(slug, workspace, args.wait, args.timeout, args.json).await
}

async fn cmd_build_status(args: BuildStatusArgs) -> Result<()> {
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
fn status_workspace_id(workspaces: &[WorkspaceSummary], hint: &str) -> Result<String> {
    find_workspace(workspaces, hint)
        .map(|w| w.id.clone())
        .map_err(|e| NotFound(e.to_string()).into())
}

/// A name that matched nothing, or more than 1 thing. Commands that document
/// exit 3 for "not found" check for it.
#[derive(Debug)]
struct NotFound(String);

impl std::fmt::Display for NotFound {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for NotFound {}

async fn cmd_stop_building(design_system: LiveDesignSystemRef) -> Result<()> {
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
struct LiveRegisterArgs {
    /// Path to the repo that holds your component library. If you leave it
    /// out, the CLI asks, with the current folder as the suggestion. It fails
    /// when it cannot ask.
    #[arg(long = "repo-root")]
    repo_root: Option<PathBuf>,
    /// Short name for the design system in the workspace: lower case with
    /// hyphens, 3 to 32 characters. Commands use it to find the design system.
    #[arg(long)]
    slug: String,
    /// Use an existing statecraft.yaml. It holds the entry, framework, frame,
    /// install and CSS settings. Sync reads it at each rebuild. Cannot be used with
    /// the build flags below (`--entry`, `--framework`, `--tailwind` and the rest),
    /// which write a statecraft.yaml for you. Statecraft does not search the repo
    /// for one.
    #[arg(long)]
    manifest: Option<PathBuf>,
    /// Where to write the new statecraft.yaml when you do not pass
    /// `--manifest`. Defaults to `<repo-root>/statecraft.yaml`. Paths in it are
    /// relative to the repo, so keep it at the repo root.
    #[arg(long = "manifest-out")]
    manifest_out: Option<PathBuf>,
    /// Replace a file that is already at that path.
    #[arg(long)]
    force: bool,
    /// Path to the entry file, usually one that exports every component you
    /// want on the canvas. Needed unless you pass `--manifest`.
    #[arg(long)]
    entry: Option<PathBuf>,
    /// A file whose default export wraps every state, for example in your
    /// `<ThemeProvider>`, query client or route mocks. In React it renders
    /// `{children}`. In a Vue file it renders `<slot/>`.
    ///
    /// Also use it when your entry file imports no CSS, which is common for a
    /// library styled by the app's Tailwind. Point it at a file that imports your
    /// `globals.css` or `tailwind.css`. Otherwise components show with no styles,
    /// and `_status.md` says `bundle has 0 KB CSS`.
    #[arg(long = "frame")]
    frame_component: Option<PathBuf>,
    /// Repo-relative path to a file whose default export is `(app) => void`.
    /// Statecraft calls it on the Vue app before it mounts. Use it for a library
    /// you install as a plugin, such as Vuetify (`app.use(createVuetify())`),
    /// PrimeVue or vue-i18n. `--frame` cannot call `app.use()`. Vuetify needs
    /// both: a `<v-app>` wrapper in `--frame` and `createVuetify()` in
    /// `--frame-install`.
    #[arg(long = "frame-install")]
    frame_install: Option<PathBuf>,
    /// Workspace, as a slug or ID. Needed only if you belong to more than 1.
    #[arg(long)]
    workspace: Option<String>,
    /// Name of the design system. Defaults to the slug in title case
    /// (`acme-ui` becomes `Acme Ui`).
    #[arg(long)]
    name: Option<String>,
    /// `react` or `vue`, to match the components in `--entry`. A Vue project
    /// can use only a Vue design system, and a React project only a React one. If
    /// you leave it out, the CLI asks, or fails when it cannot ask.
    #[arg(long, value_parser = ["react", "vue"])]
    framework: Option<String>,
    /// Exact Vue version to build and render with, such as `3.5.13`. Only
    /// with `--framework vue`. Leave it out to use Statecraft's version, which
    /// suits nearly every repo. The build fails early if npm does not have the
    /// version.
    #[arg(long = "vue-version")]
    vue_version: Option<String>,
    /// Repo-relative folder to install packages from. Defaults to the folder
    /// you ran this command in. Set it when `package.json` is somewhere else. For a
    /// package in a pnpm monorepo that uses `catalog:` or `workspace:*`, point it
    /// at the monorepo root, for example `--install-cwd ..`.
    #[arg(long)]
    install_cwd: Option<String>,
    /// Command to install packages in place of the package manager's own,
    /// for example `pnpm install --filter directus-app...`. Overrides
    /// `--package-manager` and `--skip-install`. Most monorepos need only
    /// `--install-cwd`.
    #[arg(long)]
    install_command: Option<String>,
    /// The package manager that installs the repo's packages (`npm`, `pnpm`,
    /// `yarn` or `bun`, optionally with `@<version>` such as `pnpm@9.15.0`).
    /// Written to `install.packageManager`. Without it, the build uses the
    /// `packageManager` field in package.json. Statecraft does not read
    /// lockfiles to choose one, so a repo with neither must set this.
    #[arg(long, value_parser = parse_package_manager_flag)]
    package_manager: Option<String>,
    /// Do not install packages. Use it when you manage `node_modules`
    /// yourself. The build fails if packages are missing.
    #[arg(long)]
    skip_install: bool,
    /// Run install scripts such as `postinstall`. Off by default, which is
    /// safer for repos you do not trust. Turn it on for projects that need a
    /// script to make files, such as Nuxt (`nuxt prepare`), husky,
    /// patch-package or native modules.
    #[arg(long)]
    run_install_scripts: bool,
    /// Command to run after the install and before the build, from the
    /// install folder. Use it in a monorepo where the entry needs other packages
    /// built first. For example `--workspace-build-cmd 'pnpm -r build'`,
    /// `'turbo run build --filter=@plane/ui...'` or
    /// `'nx run-many --target=build'`.
    #[arg(long = "workspace-build-cmd")]
    workspace_build_command: Option<String>,
    /// Repo-relative SCSS file to add to the start of every
    /// `<style lang="scss">` block. The same as Vite's
    /// `css.preprocessorOptions.scss.additionalData`. Set it when your
    /// `vite.config.ts` adds shared variables or mixins to every component.
    /// Otherwise the build fails with "undefined variable".
    ///
    /// Repeat it for more files. Order matters: a file that uses another must come
    /// after it.
    #[arg(long = "scss-shared")]
    scss_shared: Vec<PathBuf>,
    /// Repo-relative folder for Sass to look in, so a shared file's own
    /// `@use 'abstracts/mixins'` works. Repeat it for more. The same as Vite's
    /// `css.preprocessorOptions.scss.loadPaths`.
    #[arg(long = "scss-load-path")]
    scss_load_paths: Vec<PathBuf>,
    /// Import alias as `name=path`. Repeat it for more. Use it for aliases in
    /// your `vite.config.ts` that are not in `tsconfig.json` `paths`, which are
    /// read already. These win over `tsconfig.json`. For example
    /// `--alias @=src --alias @acme=packages/shared`. Paths are relative to the
    /// repo and must exist.
    #[arg(long = "alias", value_parser = parse_alias_flag)]
    aliases: Vec<(String, String)>,
    /// Extra condition to use when reading `exports` in package.json, added
    /// to Vite's own. Repeat it for more, for example
    /// `--resolve-condition code --resolve-condition source`. Needed for a
    /// library whose `exports` points to source code under its own condition, such
    /// as Storybook's `code` or MUI's `development`. Without it, the build may
    /// look for `./dist` files that do not exist.
    #[arg(long = "resolve-condition")]
    resolve_conditions: Vec<String>,
    /// Tailwind version: `v3`, `v4` or `none`. If you leave it out, the CLI
    /// asks, or uses `none` when it cannot ask. Choose `v3` if the repo has a
    /// `tailwind.config.*` file and `@tailwind` lines in its CSS. Choose `v4` if
    /// its CSS has `@import "tailwindcss"` or a `@theme` block.
    #[arg(long = "tailwind", value_parser = ["v3", "v4", "none"])]
    tailwind: Option<String>,
    /// Repo-relative path to your Tailwind CSS file. Repeat it if you have
    /// more than 1. Needed with `--tailwind v3` or `v4`. When the CLI asks, it
    /// lists the usual paths it found, but you type the path.
    #[arg(long = "tailwind-css")]
    tailwind_css: Vec<PathBuf>,
    /// Repo-relative path to your `tailwind.config.*` file. Needed with
    /// `--tailwind v3`. When the CLI asks, it lists the usual paths it found.
    #[arg(long = "tailwind-config")]
    tailwind_config: Option<PathBuf>,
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
    css_engine: Option<String>,
    /// Repo-relative path to `panda.config.*`. Needed with
    /// `--css-engine panda`. When the CLI asks, it lists the usual paths it
    /// found.
    #[arg(long = "panda-config")]
    panda_config: Option<PathBuf>,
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
    css_engine_imports: Vec<String>,
    /// Import only the `--css-engine-import` values, not the engine's usual
    /// imports. For setups such as Panda with a different `outdir`.
    #[arg(long = "css-engine-imports-replace-defaults")]
    css_engine_imports_replace_defaults: bool,
    /// Repo-relative path to `uno.config.*`. Turns on UnoCSS for the build.
    #[arg(long = "unocss-config")]
    unocss_config: Option<PathBuf>,
    /// CSS file to import with UnoCSS, such as resets or typography. Repeat it
    /// for more. Most UnoCSS projects do not need it.
    #[arg(long = "unocss-globals-css")]
    unocss_globals_css: Vec<PathBuf>,
    /// UnoCSS preset name, such as `uno`, `attributify`, `icons` or
    /// `web-fonts`. Repeat it for more. Leave it out if your `uno.config.*`
    /// already lists its presets.
    #[arg(long = "unocss-preset")]
    unocss_presets: Vec<String>,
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
    defines: Vec<(String, String)>,
    /// Do not ask for the install settings above. Use it in scripts where the
    /// flags or `packageManager` in package.json already give them. Statecraft
    /// does not choose from lockfiles.
    #[arg(long)]
    non_interactive: bool,
    /// Wait until the first build ends.
    ///
    /// Exit codes: 0 the build worked, 1 the build failed, 4 someone else
    /// published the design system while this waited, 124 the wait timed out.
    #[arg(long)]
    wait: bool,
    /// Seconds to wait with `--wait`. `0` waits with no limit. Defaults to
    /// 900.
    #[arg(long)]
    timeout: Option<u64>,
    /// Print 1 JSON record on stdout, in place of progress lines on stderr.
    /// Use it with `--wait`.
    #[arg(long)]
    json: bool,
}

/// Custom value parser for `--alias name=path`. Splits on the first `=`,
/// trims both sides, and rejects empties. Path-side validation (file/dir
/// exists) happens later in `validate_bundle_config` against the resolved
/// repo root. Used by both `Cmd::Import` and `LiveCmd::Update::add_alias`.
fn parse_alias_flag(raw: &str) -> std::result::Result<(String, String), String> {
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
fn parse_define_flag(raw: &str) -> std::result::Result<(String, String), String> {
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
fn parse_package_manager_flag(raw: &str) -> std::result::Result<String, String> {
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

async fn cmd_import(args: LiveRegisterArgs) -> Result<()> {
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
struct AddReport {
    /// The command wrote statecraft.yaml.
    generated: bool,
    /// The user named a frame file.
    frame_given: bool,
    wait: bool,
    timeout: Option<u64>,
    json: bool,
}

/// Print what happened after `design-system add` (or `live register`) and
/// what to do next. With `--wait`, wait for the first build and exit with its
/// code.
async fn report_added(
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
fn mention_old_live_files() {
    match registry::old_files_to_mention() {
        Ok(files) => {
            for old in files {
                eprintln!("{}", registry::old_file_message(&old));
            }
        }
        Err(err) => tracing::debug!("checking for old live.json files: {err:#}"),
    }
}

async fn cmd_local_list(json: bool) -> Result<()> {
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

async fn cmd_local_build(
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
async fn cmd_local_status(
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
const REBUILD_LIST_READ: &str = "Could not read the list of design systems that rebuild on this computer";

/// The progress line while `--wait` waits for sync to start a build.
const WAITING_FOR_SYNC_LINE: &str = "→ waiting for sync on this computer to start the build…";

/// The progress line while sync on this computer is still starting up.
/// `phase` is what it is doing, such as "starting up".
fn sync_starting_line(phase: &str) -> String {
    format!("→ sync on this computer is not ready yet ({phase}). Still waiting…")
}

/// Translate the `--timeout <n>` flag to a `Duration` per the contract
/// in [`wait::WaitConfig`]: `Some(0)` → no timeout, `Some(n)` → that many
/// seconds, `None` → fall back to the WaitConfig default.
fn parse_timeout_flag(secs: Option<u64>) -> Option<std::time::Duration> {
    match secs {
        None => None,
        Some(0) => Some(std::time::Duration::from_secs(60 * 60 * 24 * 365)), // ~1 year — effectively "forever"
        Some(n) => Some(std::time::Duration::from_secs(n)),
    }
}

async fn resolve_workspace_for_status(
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
fn log_on_this_computer(log_path: &str, home: Option<&std::path::Path>) -> Option<std::path::PathBuf> {
    let path = match (log_path.strip_prefix("~/"), home) {
        (Some(rest), Some(home)) => home.join(rest),
        (Some(_), None) => return None,
        (None, _) => std::path::PathBuf::from(log_path),
    };
    path.is_file().then_some(path)
}

/// The `--json` output of `design-system status` without `--wait`.
fn status_snapshot_json(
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
fn status_warnings_text(meta: &statecraft_sync_core::backend_client::DesignSystemMetaSlim) -> String {
    meta.warnings.iter().map(|w| format!("  Warning: {}\n", w.message)).collect()
}

fn print_status_snapshot(meta: &statecraft_sync_core::backend_client::DesignSystemMetaSlim) {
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

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// Shared wait runner. Polls until terminal, streams phase transitions
/// to stderr on TTY (non-JSON mode), emits the structured result on
/// stdout when `json` is set, and finally `process::exit`s with the
/// appropriate code (0 / 1 / 4 / 124 / 3).
async fn run_live_status_wait(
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

fn emit_terminal_json(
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
async fn registry_workspace_filter(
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
enum WorkspaceLookup {
    Found(Vec<WorkspaceSummary>),
    SignedOut,
    Failed(String),
}

/// Resolve a named workspace (slug or ID) to the ID stored on this computer.
/// Fails when it cannot be resolved. It never falls back to every workspace.
fn resolve_registry_workspace(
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

async fn cmd_local_rm(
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

/// The error for a user who belongs to no workspace.
const NO_WORKSPACE_MESSAGE: &str =
    "You are not in a workspace yet. Create one with `statecraft workspace create --name <name>`.";

/// Find the workspace the user named, as a slug or ID.
fn find_workspace<'a>(
    workspaces: &'a [WorkspaceSummary],
    hint: &str,
) -> Result<&'a WorkspaceSummary> {
    let hint = hint.trim();
    if let Some(w) = workspaces.iter().find(|w| w.id == hint || w.slug == hint) {
        return Ok(w);
    }
    if workspaces.is_empty() {
        anyhow::bail!("Workspace '{hint}' not found. {NO_WORKSPACE_MESSAGE}");
    }
    anyhow::bail!(
        "Workspace '{hint}' not found. Your workspaces: {}.",
        workspace_slugs(workspaces)
    );
}

fn workspace_slugs(workspaces: &[WorkspaceSummary]) -> String {
    workspaces
        .iter()
        .map(|w| w.slug.as_str())
        .collect::<Vec<_>>()
        .join(", ")
}

/// The workspace to use when the user did not name one: their only
/// workspace. With 0 or more than 1 it fails, listing the workspaces to
/// choose from. It never shows a picker.
///
/// `flag` is how the user names a workspace, such as `--workspace` or the
/// MCP tools' `workspaceId`.
fn default_workspace<'a>(
    workspaces: &'a [WorkspaceSummary],
    flag: &str,
) -> Result<&'a WorkspaceSummary> {
    match workspaces {
        [] => anyhow::bail!("{NO_WORKSPACE_MESSAGE}"),
        [only] => Ok(only),
        many => anyhow::bail!(
            "You belong to {} workspaces. Say which one to use with `{flag}`: {}.",
            many.len(),
            workspace_slugs(many)
        ),
    }
}

/// The workspace a command that creates something works in.
///
/// A named workspace is always used. With none named, Local mode uses the
/// user's only workspace (see [`default_workspace`]). A team server needs
/// the workspace named, because a user invited to a teammate's workspace
/// may have only that one.
fn choose_workspace<'a>(
    workspaces: &'a [WorkspaceSummary],
    hint: Option<&str>,
    local: bool,
) -> Result<&'a WorkspaceSummary> {
    match hint.map(str::trim).filter(|h| !h.is_empty()) {
        Some(h) => find_workspace(workspaces, h),
        None if local => default_workspace(workspaces, "--workspace"),
        None => anyhow::bail!(
            "Say which workspace to use with `--workspace <workspace>`. A team server \
             needs it. Run `statecraft workspace list` to see your workspaces."
        ),
    }
}

/// Resolve the `--workspace` of a command that creates something, with the
/// rules of [`choose_workspace`]. Prints the workspace's name when it was
/// not named.
async fn resolve_workspace_for_create(
    client: &BackendHttpClient,
    hint: Option<&str>,
) -> Result<WorkspaceSummary> {
    let named = hint.is_some_and(|h| !h.trim().is_empty());
    // Only an unnamed workspace needs to know the server's mode.
    let local = !named && client.local_single_user().await?;
    let workspaces = client.list_my_workspaces().await?;
    let ws = choose_workspace(&workspaces, hint, local)?.clone();
    if !named {
        eprintln!("Using workspace {}.", ws.name);
    }
    Ok(ws)
}

/// Resolve an optional workspace slug or ID, returning `(id, slug)`. With
/// none given, uses the user's only workspace on any server (see
/// [`default_workspace`]). Used by `design-system add`, `publish` and
/// `pr-review`.
async fn resolve_workspace_with_slug(
    client: &BackendHttpClient,
    hint: Option<&str>,
) -> Result<(String, String)> {
    let workspaces = client.list_my_workspaces().await?;
    let ws = match hint.map(str::trim).filter(|h| !h.is_empty()) {
        Some(h) => find_workspace(&workspaces, h)?,
        None => {
            let ws = default_workspace(&workspaces, "--workspace")?;
            eprintln!("Using workspace {}.", ws.name);
            ws
        }
    };
    Ok((ws.id.clone(), ws.slug.clone()))
}

/// Resolve a workspace slug or ID that the user must give. Returns the full
/// summary so callers can show the name in prompts and errors.
async fn resolve_workspace_summary(
    client: &BackendHttpClient,
    hint: &str,
) -> Result<WorkspaceSummary> {
    let workspaces = client.list_my_workspaces().await?;
    Ok(find_workspace(&workspaces, hint)?.clone())
}

/// Resolve a design system in a known workspace. `hint` is an ID, a slug or
/// `workspace/slug`, the form `design-system list` prints. The workspace in
/// `workspace/slug` must be this one. Returns the full row so callers can
/// show the name in prompts.
///
/// Every command that takes a design system resolves it here, or through
/// [`resolve_design_system`] when it has no workspace yet.
async fn resolve_design_system_row(
    client: &BackendHttpClient,
    workspace_id: &str,
    hint: &str,
) -> Result<DesignSystemRow> {
    let hint = match parse_workspace_ref(hint) {
        WorkspaceRef::Full { workspace, name } => {
            let workspaces = client.list_my_workspaces().await?;
            let named = find_workspace(&workspaces, workspace)?;
            if named.id != workspace_id {
                let this = workspaces
                    .iter()
                    .find(|w| w.id == workspace_id)
                    .map_or(workspace_id, |w| w.slug.as_str());
                anyhow::bail!(
                    "The design system '{workspace}/{name}' is in workspace '{}', but this \
                     command uses workspace '{this}'. Give a design system in '{this}', or \
                     use `--workspace {}`.",
                    named.slug,
                    named.slug,
                );
            }
            name
        }
        WorkspaceRef::Bare(name) => name,
    };
    let rows = client.list_design_systems_for_workspace(workspace_id).await?;
    if let Some(r) = rows.iter().find(|r| r.id == hint || r.slug == hint) {
        return Ok(r.clone());
    }
    let avail = rows
        .iter()
        .map(|r| r.slug.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    if avail.is_empty() {
        anyhow::bail!(
            "Design system '{hint}' not found. This workspace has no design systems yet. \
             {ADD_DESIGN_SYSTEM_FIRST}"
        );
    }
    anyhow::bail!("Design system '{hint}' not found in this workspace. Available: {avail}");
}

/// The workspace and design system for a command that takes `--workspace`
/// and a design system, such as `journey survey` or `project import`. The
/// design system is an ID, a slug or `workspace/slug`. Without
/// `--workspace`, the workspace comes from `workspace/slug` or from the
/// design system's ID.
async fn resolve_workspace_and_design_system(
    client: &BackendHttpClient,
    workspace: Option<&str>,
    design_system: &str,
) -> Result<(WorkspaceSummary, DesignSystemRow)> {
    let mut hint = workspace_for_design_system(workspace, design_system).map(str::to_string);
    if hint.is_none() {
        // The server refuses a slug as an ID, so an error means a slug.
        if let Ok(row) = client.get_design_system_by_id(design_system.trim()).await {
            hint = Some(row.workspace_id);
        }
    }
    let ws = resolve_workspace_for_create(client, hint.as_deref()).await?;
    let row = resolve_design_system_row(client, &ws.id, design_system).await?;
    Ok((ws, row))
}

/// The workspace a command works in when it takes `--workspace` and a design
/// system. `--workspace` wins. Without it, the workspace in a
/// `workspace/slug` design system is used.
fn workspace_for_design_system<'a>(workspace: Option<&'a str>, design_system: &'a str) -> Option<&'a str> {
    match workspace.map(str::trim).filter(|w| !w.is_empty()) {
        Some(w) => Some(w),
        None => match parse_workspace_ref(design_system) {
            WorkspaceRef::Full { workspace, .. } => Some(workspace),
            WorkspaceRef::Bare(_) => None,
        },
    }
}

const ADD_DESIGN_SYSTEM_FIRST: &str =
    "Add a design system first: `statecraft design-system add <folder>`.";

/// The error for `project create` without `--design-system`. The project
/// keeps its design system for good, so the CLI never picks one.
fn missing_design_system_message(rows: &[DesignSystemRow]) -> String {
    if rows.is_empty() {
        return ADD_DESIGN_SYSTEM_FIRST.to_string();
    }
    let slugs = rows.iter().map(|r| r.slug.as_str()).collect::<Vec<_>>().join(", ");
    format!(
        "Say which design system the project uses with `--design-system`. \
         The project keeps it for good. Design systems in this workspace: {slugs}."
    )
}

/// Resolve a project reference: an ID, `<workspace>/<project>`, or a bare
/// project name when the user belongs to exactly 1 workspace (see
/// [`parse_workspace_ref`]).
async fn resolve_project_summary(
    client: &BackendHttpClient,
    hint: &str,
) -> Result<ProjectSummary> {
    let projects = client.list_accessible_projects().await?;
    if let Some(p) = projects.iter().find(|p| p.id == hint.trim()) {
        return Ok(p.clone());
    }
    let name = match parse_workspace_ref(hint) {
        WorkspaceRef::Full { workspace, name } => {
            if let Some(p) = projects.iter().find(|p| {
                (p.workspace_slug == workspace || p.workspace_id == workspace) && p.slug == name
            }) {
                return Ok(p.clone());
            }
            // A folder name, which differs from the slug when the name was in use.
            if let Some(root) = statecraft_sync_core::settings::load_sync_folder() {
                let folder = root.join(&workspace).join(&name);
                let ids = statecraft_sync_core::serializer::read_folder_ids(&folder);
                if let Some(p) = projects.iter().find(|p| ids.project_id.as_deref() == Some(&p.id)) {
                    return Ok(p.clone());
                }
            }
            return Err(NotFound(format!(
                "Project '{hint}' not found. Give it as `workspace/project` or an ID. \
                 Run `statecraft project list` to see your projects."
            ))
            .into());
        }
        WorkspaceRef::Bare(name) => name,
    };
    let workspaces = client.list_my_workspaces().await?;
    if let Some(ws) = sole_workspace(&workspaces) {
        if let Some(p) = projects
            .iter()
            .find(|p| p.workspace_id == ws.id && p.slug == name)
        {
            return Ok(p.clone());
        }
    }
    let full_names: Vec<String> = projects
        .iter()
        .filter(|p| p.slug == name)
        .map(|p| format!("{}/{}", p.workspace_slug, p.slug))
        .collect();
    Err(bare_name_error(
        "project",
        name,
        workspaces.len(),
        &full_names,
        "statecraft project list",
    ))
}

/// How a user names something that belongs to a workspace, such as a design
/// system or a project.
///
/// Commands that look up an existing thing take one positional argument in
/// one of these forms:
///
/// - `workspace/name`, where the workspace is a slug or ID
/// - an ID
/// - a bare name, which works only when the user belongs to exactly 1
///   workspace, so joining a second workspace never changes what a command
///   acts on
///
/// Try an ID before a bare name. Use [`sole_workspace`] and
/// [`bare_name_error`] for the bare-name rule.
#[derive(Debug, PartialEq, Eq)]
enum WorkspaceRef<'a> {
    /// `workspace/name`.
    Full { workspace: &'a str, name: &'a str },
    /// A name or an ID, with no workspace.
    Bare(&'a str),
}

fn parse_workspace_ref(input: &str) -> WorkspaceRef<'_> {
    let input = input.trim();
    match input.split_once('/') {
        Some((workspace, name)) => WorkspaceRef::Full {
            workspace: workspace.trim(),
            name: name.trim(),
        },
        None => WorkspaceRef::Bare(input),
    }
}

/// The workspace a bare name belongs to: the user's only workspace, or
/// `None` when they belong to none or to more than 1.
fn sole_workspace(workspaces: &[WorkspaceSummary]) -> Option<&WorkspaceSummary> {
    match workspaces {
        [only] => Some(only),
        _ => None,
    }
}

/// The error for a bare name that cannot be used, because the user belongs
/// to 0 or several workspaces, or because nothing has that name.
///
/// `kind` is singular, such as "design system". `full_names` lists
/// `workspace/name` for each match, for the user to choose from.
/// `list_command` is the command that lists every full name.
fn bare_name_error(
    kind: &str,
    name: &str,
    workspace_count: usize,
    full_names: &[String],
    list_command: &str,
) -> anyhow::Error {
    let message = if workspace_count == 0 {
        NO_WORKSPACE_MESSAGE.to_string()
    } else if full_names.is_empty() {
        format!(
            "No {kind} called '{name}' was found. Give it as `workspace/name` or an ID. \
             Run `{list_command}` to see the full names."
        )
    } else if workspace_count == 1 {
        format!("No {kind} called '{name}' was found. Did you mean {}?", full_names.join(" or "))
    } else {
        format!(
            "Give the {kind} as `workspace/name`: {}. A name alone works only when you \
             belong to 1 workspace, and you belong to {workspace_count}.",
            full_names.join(" or ")
        )
    };
    NotFound(message).into()
}

/// The workspace and name that `design-system rebuild`, `status` and
/// `stop-building` look up, as `(workspace, name)`. The workspace is a slug or ID, or `None`
/// for the older `--slug` form given without `--workspace`.
async fn resolve_live_ref(r: LiveDesignSystemRef) -> Result<(Option<String>, String)> {
    let Some(input) = r.design_system else {
        // The older `--slug` form keeps its own lookup unchanged.
        return Ok((r.workspace, r.slug.unwrap_or_default()));
    };
    let name = match parse_workspace_ref(&input) {
        WorkspaceRef::Full { workspace, name } => {
            return Ok((Some(workspace.to_string()), name.to_string()))
        }
        WorkspaceRef::Bare(name) => name.to_string(),
    };
    // Signed out or offline, the workspaces this computer rebuilds for stand
    // in for the user's workspaces, so `live build` and `live rm` still work.
    let offline = || -> Result<(Option<String>, String)> {
        let entries = registry::read().context(REBUILD_LIST_READ)?;
        live_bare_name_offline(&name, &entries)
    };
    let Ok(client) = signed_in_client() else {
        return offline();
    };
    let Ok(workspaces) = client.list_my_workspaces().await else {
        return offline();
    };
    resolve_bare_live_name(&client, &workspaces, name).await
}

/// [`resolve_live_ref`] for commands that read the server and so have no
/// signed-out fallback. It fails when the workspaces cannot be listed.
async fn resolve_live_ref_online(
    client: &BackendHttpClient,
    r: LiveDesignSystemRef,
) -> Result<(Option<String>, String)> {
    let Some(input) = r.design_system else {
        return Ok((r.workspace, r.slug.unwrap_or_default()));
    };
    let name = match parse_workspace_ref(&input) {
        WorkspaceRef::Full { workspace, name } => {
            return Ok((Some(workspace.to_string()), name.to_string()))
        }
        WorkspaceRef::Bare(name) => name.to_string(),
    };
    let workspaces = client.list_my_workspaces().await?;
    resolve_bare_live_name(client, &workspaces, name).await
}

/// A bare design system name, or ID, as `(workspace, name)`.
async fn resolve_bare_live_name(
    client: &BackendHttpClient,
    workspaces: &[WorkspaceSummary],
    name: String,
) -> Result<(Option<String>, String)> {
    if let Ok(row) = client.get_design_system_by_id(&name).await {
        return Ok((Some(row.workspace_id), row.slug));
    }
    if let Some(ws) = sole_workspace(workspaces) {
        return Ok((Some(ws.id.clone()), name));
    }
    let full_names = design_system_full_names(client, workspaces, &name).await;
    Err(bare_name_error(
        "design system",
        &name,
        workspaces.len(),
        &full_names,
        "statecraft design-system list",
    ))
}

/// The bare-name rule for `live` commands when signed out: a bare name works
/// when every design system on this computer is in the same workspace.
fn live_bare_name_offline(
    name: &str,
    entries: &[registry::RegistryEntry],
) -> Result<(Option<String>, String)> {
    let mut workspace_ids: Vec<&str> = entries.iter().map(|e| e.workspace_id.as_str()).collect();
    workspace_ids.sort_unstable();
    workspace_ids.dedup();
    match workspace_ids.as_slice() {
        [] => anyhow::bail!(
            "No design system rebuilds on this computer. Run `statecraft design-system list --this-computer` to check."
        ),
        [only] => return Ok((Some(only.to_string()), name.to_string())),
        _ => {}
    }
    let full_names: Vec<String> = entries
        .iter()
        .filter(|e| e.slug == name)
        .map(|e| format!("{}/{}", e.workspace_id, e.slug))
        .collect();
    Err(bare_name_error(
        "design system",
        name,
        workspace_ids.len(),
        &full_names,
        "statecraft design-system list --this-computer",
    ))
}

/// Resolve the repo root for `import`. The flag (`--repo-root`) is the
/// canonical input. If absent on a TTY, we prompt with the cwd as the
/// suggested default; off-TTY we error out so scripts can't accidentally
/// register the wrong directory. Past detection has rabbit-holed (per the
/// "ask, don't detect" memo), so we never silently fall back to cwd.
/// `--repo-root` and `--scratch-dir` with every symlink resolved, so every
/// path the build computes from them uses the same real folders.
fn resolve_publish_paths(args: &mut PublishCliArgs) {
    use statecraft_sync_core::importer::bundler::real_path;
    args.repo_root = args.repo_root.as_deref().map(real_path);
    args.scratch_dir = args.scratch_dir.as_deref().map(real_path);
}

fn resolve_repo_root(flag: Option<PathBuf>, cwd: &Path) -> Result<PathBuf> {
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
fn looks_like_repo(p: &Path) -> bool {
    p.join(".git").exists()
        || p.join("package.json").is_file()
        || p.join("Cargo.toml").is_file()
        || p.join("pnpm-workspace.yaml").is_file()
}

/// Resolve a user-supplied path (e.g. `--entry`, `--frame`) against the
/// repo root. Absolute paths flow through unchanged; relative paths are
/// joined to the root so `import` can be invoked from anywhere on disk
/// and still accept `./src/index.ts`-style flags.
fn absolutise_against_root(repo_root: &Path, p: &Path) -> PathBuf {
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        repo_root.join(p)
    }
}

/// Resolve the authoring framework for `import`. Required input
/// (no default) — when omitted on a TTY we prompt; off-TTY we error.
fn resolve_framework(flag: Option<String>) -> Result<String> {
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

fn validate_framework(s: &str) -> Result<()> {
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
struct ResolvedTailwind {
    mode: Option<String>,
    globals_css: Vec<String>,
    config: Option<String>,
}

/// Resolve the Tailwind setup for `import` — flag-then-prompt for the
/// mode, then conditional flag-then-prompt for the globals path(s) and
/// (v3 only) the config path. Off-TTY without `--tailwind` silently
/// defaults to `none` (most DSes don't use Tailwind; this is the
/// happy-path default). Off-TTY with `--tailwind v3|v4` but no
/// `--tailwind-css`, we hard-error pointing at the flag — that's the
/// silent-miss case the rewrite exists to prevent.
fn resolve_tailwind(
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
struct ResolvedCssEngine {
    id: Option<String>,
    panda_config: Option<String>,
    imports: Vec<String>,
    imports_replace_defaults: bool,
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
fn resolve_css_engine(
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
fn print_tailwind_path_hint(label: &str, found: &[&'static str], conventions: &[&str]) {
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
struct PublishArgs {
    /// Name of the design system in the token's workspace. If there is
    /// none with this name yet, the publish creates one, with the
    /// framework and display name from statecraft.yaml. Not needed with
    /// `--dry-run`.
    #[arg(long)]
    slug: Option<String>,
    /// Path to statecraft.yaml. It holds the design system's settings
    /// and its `build:` block (entry, framework, frame). Commit it to the
    /// repo.
    #[arg(long)]
    manifest: PathBuf,
    /// Workspace token, from `statecraft tokens create`. Or set
    /// `STATECRAFT_TOKEN`. Not needed with `--dry-run` or `--build-only`.
    /// Your sign-in is not used. To publish from your own computer without
    /// a token, run `statecraft design-system add`.
    #[arg(long)]
    token: Option<String>,
    /// Check that statecraft.yaml is valid, then stop. Does not build or
    /// upload.
    #[arg(long = "dry-run", conflicts_with = "build_only")]
    dry_run: bool,
    /// Build the design system but do not upload it. Use this to test a
    /// build.
    #[arg(long = "build-only", conflicts_with = "dry_run")]
    build_only: bool,
    /// A separate YAML file to store as the design system's settings.
    ///
    /// Without it, the CLI stores statecraft.yaml without its build-only
    /// blocks (`build`, `install`, `cssEngine`, `pandaConfig`,
    /// `resolveConditions` and `tailwind.build`). One statecraft.yaml for
    /// both is the usual setup. With it, the CLI stores this file as it is.
    #[arg(long = "yaml-for-row", hide = true)]
    yaml_for_row: Option<PathBuf>,
    /// Address of your team's Statecraft server, the one you open the
    /// editor at. For example `https://editor.example.com`. Or set
    /// `STATECRAFT_SERVER`. Defaults to the server this computer uses.
    #[arg(long)]
    server: Option<String>,
    /// The server's backend address, used as given. `--server` and
    /// `STATECRAFT_SERVER` take priority over it.
    #[arg(long, hide = true)]
    url: Option<String>,
    /// Fail if the build exports a name that is not in the `scope:` block
    /// of statecraft.yaml. Without it, the publish warns and goes ahead.
    /// Use it in CI to catch a new component left out of statecraft.yaml.
    #[arg(long)]
    strict_scope: bool,
    /// Do not install packages. Use it when an earlier CI step runs
    /// `npm ci` or `pnpm install`. Set every other build setting in the
    /// `install:` and `build:` blocks of statecraft.yaml.
    #[arg(long)]
    skip_install: bool,
    /// Write the structured JSON result to <path> in addition to stdout
    /// (where it always goes). Useful as a GitHub Actions artifact.
    #[arg(long = "status-file")]
    status_file: Option<PathBuf>,
    /// With `--build-only`, save the built JavaScript to <path>.
    #[arg(long = "emit-bundle", requires = "build_only", hide = true)]
    emit_bundle: Option<PathBuf>,
    /// With `--build-only`, save the built CSS to <path>, if the build
    /// made any.
    #[arg(long = "emit-css", requires = "build_only", hide = true)]
    emit_css: Option<PathBuf>,
    /// After publishing, delete every pending component edit in this
    /// design system, for everyone. Use this in a job that runs after a
    /// merge.
    #[arg(long = "clear-pending-edits")]
    clear_pending_edits: bool,
    /// The repository the manifest describes. Relative paths in the
    /// manifest resolve against it, and the build runs from it. Defaults to
    /// the manifest's own folder. Use it with a manifest kept outside the
    /// repository, so the build writes no file into it.
    #[arg(long = "repo-root")]
    repo_root: Option<PathBuf>,
    /// The build's scratch folder, used as given. Defaults to
    /// `<repo>/.statecraft-ci-build/<slug>`. Install and build logs land in
    /// it.
    #[arg(long = "scratch-dir", hide = true)]
    scratch_dir: Option<PathBuf>,
    /// Run no command that writes into the repository: no package install,
    /// no workspace build and no CSS-engine codegen. A repository with no
    /// `node_modules` fails with the commands to run in it. Statecraft's
    /// Local mode uses this to build a folder the user chose.
    #[arg(long = "leave-repo-unchanged", hide = true)]
    leave_repo_unchanged: bool,
    /// The repository is a clone or copy that Statecraft made. Statecraft
    /// records each package install it finishes there, and installs again
    /// when the record is missing, so an install that stopped part way is
    /// not used. Do not pass it for your own folder.
    #[arg(long = "statecraft-clone", conflicts_with = "leave_repo_unchanged", hide = true)]
    statecraft_clone: bool,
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
const PUBLISH_NEEDS_TOKEN: &str = "A workspace token is needed to publish. Pass `--token <value>` or set \
     STATECRAFT_TOKEN. Create one with `statecraft tokens create`. To publish from your own computer \
     without a token, run `statecraft design-system add <folder>`, or ask your coding agent to use the \
     `publish_local_design_system` tool.";

/// Every place `design-system publish` can take the server's address from.
struct PublishAddress {
    /// `--server`: the editor address.
    server: Option<String>,
    /// `STATECRAFT_SERVER`: the editor address.
    env_server: Option<String>,
    /// `--url`: the backend address.
    url: Option<String>,
    /// `VITE_BACKEND_URL`: the backend address. Statecraft's own worker sets it.
    env_backend_url: Option<String>,
    /// The backend of the server this computer uses, or the built-in default.
    saved: String,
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
async fn publish_backend_url(address: PublishAddress) -> Result<String> {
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
struct PublishCliArgs {
    slug: Option<String>,
    manifest: PathBuf,
    token: Option<String>,
    /// `--dry-run` — schema-validate the manifest, exit.
    dry_run: bool,
    /// `--build-only` — full install + build, no upload. Mutually
    /// exclusive with `dry_run` (enforced by clap).
    build_only: bool,
    /// `--yaml-for-row` — alternative yaml uploaded as the row's
    /// `yaml` field. See the Publish command's flag docstring.
    yaml_for_row: Option<PathBuf>,
    /// `--server`: the editor address, looked up through `/config.json`.
    server: Option<String>,
    /// `--url`: the backend address, used as given.
    url: Option<String>,
    strict_scope: bool,
    skip_install: bool,
    status_file: Option<PathBuf>,
    /// `--emit-bundle` — write the built JS bundle to this path (BuildOnly).
    emit_bundle: Option<PathBuf>,
    /// `--emit-css` — write the built CSS bundle to this path (BuildOnly).
    emit_css: Option<PathBuf>,
    /// `--clear-pending-edits` — resolve this design system's pending component
    /// edits after a successful publish (issue #164, decision 11). Never set by
    /// the daemon's continuous publish.
    clear_pending_edits: bool,
    /// `--repo-root`: the repository the manifest describes.
    repo_root: Option<PathBuf>,
    /// `--scratch-dir`: the build scratch folder.
    scratch_dir: Option<PathBuf>,
    /// `--leave-repo-unchanged`: run no command that writes into the repository.
    leave_repo_unchanged: bool,
    /// `--statecraft-clone`: the repository is a clone Statecraft made.
    statecraft_clone: bool,
}

/// CI-mode publish. Non-interactive by design — every config field comes
/// from a flag or env var; no sidecar, no registry, no prompts. Emits a
/// single-line JSON object to stdout describing the outcome (always, even
/// on failure) plus optionally a copy to `--status-file`. Exit code is
/// 0 for `published` / `nochange` and 1 for `failed`.
async fn cmd_publish(mut args: PublishCliArgs) -> Result<()> {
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

// -----------------------------------------------------------------------------
// `statecraft journey ...` — CLI front-end to the journey worker.
//
// These verbs are thin wrappers around the same Backend mutations the editor
// uses (`journeyImports:create`, `markJourneysPicked`, `submitRefinement`).
// The agent runs on the server's worker; the CLI just triggers and observes.
// -----------------------------------------------------------------------------

/// Validate a repo argument, mirroring `backend/lib/repoPath.ts`.
///
/// GitHub really is exactly two segments and stays strict — loosening it there
/// would accept paths the GitHub API can't address, failing much later as a
/// confusing 404. Any other host may nest (issue #207): GitLab groups go
/// several deep. No regex dep on the CLI crate, so this is a manual check.
fn validate_repo_spec(repo: &str, host: Option<&str>) -> Result<()> {
    let parts: Vec<&str> = repo.split('/').collect();
    let segments_ok = parts.iter().all(|p| is_valid_repo_segment(p));
    match host {
        None => {
            if parts.len() != 2 || !segments_ok {
                anyhow::bail!(
                    "Repo must be in `owner/name` form (got: {repo}). Example: `vercel/next.js`. \
                     For a repo on another host, pass --host (e.g. --host gitlab.com) and a path \
                     on that host.",
                );
            }
        }
        Some(h) => {
            if parts.len() < 2 || !segments_ok {
                anyhow::bail!(
                    "Repo must be a path on {h} with at least two segments (got: {repo}). \
                     Example: `group/subgroup/project`.",
                );
            }
        }
    }
    Ok(())
}

/// Reject an unusable `--host` before it reaches the server, with the git
/// address rules the server uses (`statecraft_sync_core::git_address`, a copy of
/// `backend/lib/ssrfGuard.ts`). The server checks again with its own settings,
/// and the worker checks the addresses the host resolves to. So this allows
/// private hosts and SSH addresses, which a server may refuse.
fn validate_host(host: Option<&str>) -> Result<()> {
    let Some(h) = host else { return Ok(()) };
    let opts = statecraft_sync_core::git_address::GitHostOptions { allow_private: true, allow_ssh: true };
    statecraft_sync_core::git_address::check_git_host(h, opts).map_err(|e| anyhow::anyhow!("--host {h:?}: {e}"))
}

/// Trim + bound-check the optional `--message` brief on `propose`/`export`.
/// Mirrors the Backend-side cap (brief-too-long at 4000 chars) so bad input
/// fails here with a friendly message instead of a server validation error.
fn validate_outbound_message(message: Option<&str>) -> Result<Option<&str>> {
    match message.map(str::trim) {
        None | Some("") => Ok(None),
        Some(m) if m.chars().count() > 4_000 => {
            anyhow::bail!("--message must be 4000 characters or fewer")
        }
        Some(m) => Ok(Some(m)),
    }
}

fn is_valid_repo_segment(seg: &str) -> bool {
    if seg.is_empty() {
        return false;
    }
    let chars: Vec<char> = seg.chars().collect();
    // First and last char must be alphanumeric; middle chars can also be
    // `.`, `_`, or `-`. Matches GitHub's user/repo naming with a tightened
    // boundary that matches the editor form's regex.
    let head_tail_ok = chars[0].is_ascii_alphanumeric()
        && chars[chars.len() - 1].is_ascii_alphanumeric();
    let mid_ok = chars
        .iter()
        .all(|c| c.is_ascii_alphanumeric() || matches!(*c, '.' | '_' | '-'));
    head_tail_ok && mid_ok
}

#[allow(clippy::too_many_arguments)]
async fn cmd_journey_import(
    repo: Option<&str>,
    folder: Option<&Path>,
    host: Option<&str>,
    workspace: Option<&str>,
    design_system: &str,
    journey: &str,
    summary: &str,
    repo_ref: Option<&str>,
    agent: Option<&str>,
    wait: bool,
    timeout: Option<u64>,
    json: bool,
) -> Result<()> {
    let journey_trimmed = journey.trim();
    let summary_trimmed = summary.trim();
    if journey_trimmed.is_empty() {
        anyhow::bail!("--journey cannot be empty");
    }
    if summary_trimmed.is_empty() {
        anyhow::bail!("--summary cannot be empty");
    }
    // Resolve the folder BEFORE the run row exists, the same ordering
    // `cmd_ds_import_start` uses: a typo'd path should fail here rather than
    // leave a queued run nobody will ever serve.
    let folder_root = match folder {
        Some(f) => Some(resolve_import_folder(f)?),
        None => None,
    };
    let source = match (&folder_root, repo) {
        (Some((_, label)), _) => AgentImportSource::Folder { label },
        (None, Some(r)) => {
            validate_host(host)?;
            validate_repo_spec(r, host)?;
            AgentImportSource::Repo {
                repo_path: r,
                host,
                git_ref: repo_ref,
            }
        }
        (None, None) => anyhow::bail!("Give a repository (`owner/name`) or a folder on this machine (`--folder .`)."),
    };
    let label = match &source {
        AgentImportSource::Repo { repo_path, .. } => (*repo_path).to_string(),
        AgentImportSource::Folder { label } => format!("folder `{label}`"),
    };
    let client = signed_in_client()?;
    let (ws, ds_row) = resolve_workspace_and_design_system(&client, workspace, design_system).await?;
    let framework = ds_row
        .framework
        .clone()
        .unwrap_or_else(|| "react".into());
    if !json {
        eprintln!("→ starting targeted run on {label}");
    }
    let (run_id, coding_agent) = create_journey_run(
        &client,
        &ws.id,
        &ds_row.id,
        &framework,
        &source,
        Some((journey_trimmed, summary_trimmed)),
        agent,
        coding_agent::pick_agent,
    )
    .await?;
    // Start serving immediately: the worker may be on an ephemeral machine
    // that is already booting, and it blocks on the relay pairing.
    let serve = match &folder_root {
        Some((root, _)) => start_folder_serve(&client, &run_id, "journey", root).await?,
        None => None,
    };
    if json {
        // `repo` stays on the repo arm rather than being renamed: it is a
        // documented `--json` key and a script reading it predates --folder.
        let mut rec = serde_json::json!({ "runId": run_id, "mode": "import" });
        match &source {
            AgentImportSource::Repo { repo_path, .. } => {
                rec["repo"] = serde_json::json!(repo_path);
            }
            AgentImportSource::Folder { label } => {
                rec["folderLabel"] = serde_json::json!(label);
            }
        }
        println!("{rec}");
    } else {
        eprintln!("→ run id: {run_id}");
        eprintln!(
            "→ open: <editor>/w/{}/journey-import/{run_id}", ws.slug,
        );
        if serve.is_some() {
            eprintln!("→ serving {label} — keep this command running until the run finishes");
        }
    }
    // The coding agent runs inside this process, so wait for the run to end.
    let wait = wait || coding_agent.is_some();
    let running_agent = start_journey_agent(&client, &run_id, coding_agent, "builds the journey", NO_KEY, json)?;
    let result = if wait {
        journey_wait(&client, std::slice::from_ref(&run_id), json, timeout, running_agent, "statecraft journey import").await
    } else {
        if serve.is_some() && !json {
            eprintln!(
                "→ without --wait this command exits now and the folder stops being \
                 served. Re-run with --wait for a folder import."
            );
        }
        Ok(())
    };
    if let Some(handle) = serve {
        handle.abort();
    }
    result
}

/// Which journeys `journey survey --pick` builds once the survey finishes.
#[derive(Debug, PartialEq)]
enum JourneyPick {
    All,
    Ids(Vec<String>),
}

/// Read the `--pick` values: `all`, or journey IDs separated by commas.
fn parse_journey_pick(values: &[String]) -> Result<JourneyPick> {
    let ids: Vec<String> = values
        .iter()
        .map(|v| v.trim())
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .collect();
    if ids.is_empty() {
        anyhow::bail!("--pick needs `all` or at least 1 journey ID, for example `--pick j-checkout-00`.");
    }
    if ids.iter().any(|id| id == "all") {
        if ids.len() > 1 {
            anyhow::bail!("--pick takes `all` or a list of journey IDs, not both.");
        }
        return Ok(JourneyPick::All);
    }
    Ok(JourneyPick::Ids(ids))
}

/// Why a team server cannot survey a folder. Each picked journey builds as
/// its own run, and on a team server each run needs this command to serve the
/// folder over the relay while it builds.
const SURVEY_FOLDER_NEEDS_LOCAL_MODE: &str = "`journey survey --folder` only works in Local mode. \
On a team server, each journey you pick builds as a separate run, and each run needs this command \
to send it the folder. Survey a repository instead, or build 1 journey with \
`statecraft journey import --folder <path> --wait`.";

/// Refuse `journey survey --folder` unless the server runs in Local mode.
async fn check_survey_folder_allowed(client: &BackendHttpClient) -> Result<()> {
    if !client.local_single_user().await? {
        anyhow::bail!("{SURVEY_FOLDER_NEEDS_LOCAL_MODE}");
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn cmd_journey_survey(
    repo: Option<&str>,
    folder: Option<&Path>,
    host: Option<&str>,
    workspace: Option<&str>,
    design_system: &str,
    repo_ref: Option<&str>,
    pick: Option<&[String]>,
    agent: Option<&str>,
    wait: bool,
    timeout: Option<u64>,
    json: bool,
) -> Result<()> {
    // Check every argument before the run exists, so a mistake does not leave
    // a survey running that nobody will pick from.
    let pick = pick.map(parse_journey_pick).transpose()?;
    let folder_root = match folder {
        Some(f) => Some(resolve_import_folder(f)?),
        None => None,
    };
    let source = match (&folder_root, repo) {
        (Some((_, label)), _) => AgentImportSource::Folder { label },
        (None, Some(r)) => {
            validate_host(host)?;
            validate_repo_spec(r, host)?;
            AgentImportSource::Repo {
                repo_path: r,
                host,
                git_ref: repo_ref,
            }
        }
        (None, None) => anyhow::bail!("Give a repository (`owner/name`) or, in Local mode, a folder on this machine (`--folder .`)."),
    };
    let label = match &source {
        AgentImportSource::Repo { repo_path, .. } => (*repo_path).to_string(),
        AgentImportSource::Folder { label } => format!("folder `{label}`"),
    };
    let client = signed_in_client()?;
    if folder_root.is_some() {
        check_survey_folder_allowed(&client).await?;
    }
    let (ws, ds_row) = resolve_workspace_and_design_system(&client, workspace, design_system).await?;
    let framework = ds_row
        .framework
        .clone()
        .unwrap_or_else(|| "react".into());
    if !json {
        eprintln!("→ starting survey run on {label}");
    }
    let (run_id, coding_agent) = create_journey_run(
        &client,
        &ws.id,
        &ds_row.id,
        &framework,
        &source,
        None, // survey mode
        agent,
        coding_agent::pick_agent,
    )
    .await?;
    // Local mode only, checked above: this records the path on the run and
    // returns no handle. Each journey picked later builds from the same path,
    // copied by `markJourneysPicked`.
    if let Some((root, _)) = &folder_root {
        start_folder_serve(&client, &run_id, "journey", root).await?;
    }
    if json {
        let mut rec = serde_json::json!({ "runId": run_id, "mode": "survey" });
        match &source {
            AgentImportSource::Repo { repo_path, .. } => {
                rec["repo"] = serde_json::json!(repo_path);
            }
            AgentImportSource::Folder { label } => {
                rec["folderLabel"] = serde_json::json!(label);
            }
        }
        println!("{rec}");
    } else {
        eprintln!("→ run id: {run_id}");
    }
    // The coding agent runs inside this process, so wait for the survey to
    // end. It stops by itself once the list of journeys is ready, so the
    // builds below start it again.
    let wait = wait || coding_agent.is_some();
    let build_agent = coding_agent.clone();
    let running_agent = start_journey_agent(&client, &run_id, coding_agent, "lists the journeys", NO_KEY, json)?;
    if !wait {
        return Ok(());
    }
    journey_wait(&client, std::slice::from_ref(&run_id), json, timeout, running_agent, "statecraft journey survey").await?;
    let Some(pick) = pick else {
        return Ok(());
    };
    let run = match client.journey_get(&run_id).await? {
        Some(r) => r,
        None => anyhow::bail!("Run {run_id} is no longer there, so no journeys were picked."),
    };
    if run.status != "awaiting_pick" {
        anyhow::bail!(
            "The survey ended as `{}` without a list of journeys, so none were picked.",
            run.status
        );
    }
    let journey_ids: Vec<String> = match pick {
        JourneyPick::All => run.journeys.iter().map(|j| j.id.clone()).collect(),
        JourneyPick::Ids(ids) => ids,
    };
    if !json {
        eprintln!(
            "→ picked {} of {} journeys. Starting {} build{}.",
            journey_ids.len(),
            run.journeys.len(),
            journey_ids.len(),
            if journey_ids.len() == 1 { "" } else { "s" }
        );
    }
    let child_run_ids = client.journey_pick(&run_id, &journey_ids).await?;
    emit_journey_picked(&run_id, &child_run_ids, json);
    if build_agent.is_none() {
        return Ok(());
    }
    let running_agent = start_journey_agent(&client, &run_id, build_agent, "builds the journeys", NO_KEY, json)?;
    journey_wait(&client, &child_run_ids, json, timeout, running_agent, "statecraft journey survey").await
}

async fn cmd_journey_pick(
    parent_run_id: &str,
    journey_ids: &[String],
    agent: Option<&str>,
    timeout: Option<u64>,
    json: bool,
) -> Result<()> {
    if journey_ids.is_empty() {
        anyhow::bail!("Provide at least one journey id");
    }
    let client = signed_in_client()?;
    // Choose the agent before the builds start, so a missing agent fails here.
    let handoff = client.handoff_run_for(parent_run_id).await?;
    let coding_agent = agent_for_journey_run(handoff.as_ref(), agent, coding_agent::pick_agent)?;
    let child_run_ids = client
        .journey_pick(parent_run_id, journey_ids)
        .await?;
    emit_journey_picked(parent_run_id, &child_run_ids, json);
    let Some((agent_run_id, _)) = handoff else {
        return Ok(());
    };
    let running_agent =
        start_journey_agent(&client, &agent_run_id, coding_agent, "builds the journeys", SURVEY_USES_AGENT, json)?;
    journey_wait(&client, &child_run_ids, json, timeout, running_agent, "statecraft journey pick").await
}

/// Why the coding agent does the work, after "because".
const NO_KEY: &str = "Statecraft has no Anthropic key";
const SURVEY_USES_AGENT: &str = "the run uses your coding agent in place of an Anthropic key";

/// Choose the coding agent and create a journey run. The run is handed to
/// the agent only when Statecraft has no Anthropic key. Returns the run ID
/// and the agent's ID and name.
#[allow(clippy::too_many_arguments)]
async fn create_journey_run(
    client: &BackendHttpClient,
    workspace_id: &str,
    design_system_id: &str,
    framework: &str,
    source: &AgentImportSource<'_>,
    targeted_journey: Option<(&str, &str)>,
    wanted: Option<&str>,
    pick: impl FnOnce(Option<&str>) -> Result<(String, String)>,
) -> Result<(String, Option<(String, String)>)> {
    let agent = coding_agent::agent_for_run(client, wanted, pick).await?;
    let run_id = client
        .journey_create(
            workspace_id,
            design_system_id,
            framework,
            source,
            targeted_journey,
            agent.as_ref().map(|(_, label)| label.as_str()),
        )
        .await?;
    Ok((run_id, agent))
}

/// The coding agent for picked journeys or a refinement. A run keeps the
/// route it started with: it needs an agent only when it was handed to one,
/// whether or not Statecraft has a key now.
fn agent_for_journey_run(
    handoff: Option<&(String, String)>,
    wanted: Option<&str>,
    pick: impl FnOnce(Option<&str>) -> Result<(String, String)>,
) -> Result<Option<(String, String)>> {
    match handoff {
        Some(_) => pick(wanted).map(Some),
        None => Ok(None),
    }
}

/// Start the user's coding agent on a journey run, and say which agent
/// started, because the run uses the user's own agent subscription.
fn start_journey_agent(
    client: &BackendHttpClient,
    agent_run_id: &str,
    agent: Option<(String, String)>,
    what: &str,
    why: &str,
    json: bool,
) -> Result<Option<coding_agent::RunningAgent>> {
    let Some((client_id, label)) = agent else {
        return Ok(None);
    };
    if !json {
        eprintln!("→ {label} {what} on this computer, because {why}");
    }
    Ok(Some(coding_agent::start_agent(client, agent_run_id, client_id, LocalAgentTaskKind::JourneyRun)?))
}

/// Print the build runs a pick started: 1 JSON record, or 1 run ID per line
/// on stdout with a count on stderr.
fn emit_journey_picked(parent_run_id: &str, child_run_ids: &[String], json: bool) {
    if json {
        println!(
            "{}",
            serde_json::json!({
                "parentRunId": parent_run_id,
                "childRunIds": child_run_ids,
            })
        );
    } else {
        eprintln!(
            "→ started {} build run{}",
            child_run_ids.len(),
            if child_run_ids.len() == 1 { "" } else { "s" }
        );
        for id in child_run_ids {
            println!("{id}");
        }
    }
}

async fn cmd_journey_refine(
    run_id: &str,
    text: &str,
    agent: Option<&str>,
    wait: bool,
    timeout: Option<u64>,
    json: bool,
) -> Result<()> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        anyhow::bail!("Refinement text cannot be empty");
    }
    let client = signed_in_client()?;
    // Choose the agent before the refinement is queued, so a missing agent
    // fails here.
    let handoff = client.handoff_run_for(run_id).await?;
    let coding_agent = agent_for_journey_run(handoff.as_ref(), agent, coding_agent::pick_agent)?;
    client.journey_submit_refinement(run_id, trimmed).await?;
    if json {
        println!(
            "{}",
            serde_json::json!({ "runId": run_id, "queued": true })
        );
    } else {
        eprintln!("→ refinement queued");
    }
    let wait = wait || coding_agent.is_some();
    let running_agent = match &handoff {
        Some((agent_run_id, _)) => {
            start_journey_agent(&client, agent_run_id, coding_agent, "makes the change", SURVEY_USES_AGENT, json)?
        }
        None => None,
    };
    if wait {
        journey_wait(&client, &[run_id.to_string()], json, timeout, running_agent, "statecraft journey refine").await
    } else {
        Ok(())
    }
}

async fn cmd_journey_status(
    run_id: &str,
    wait: bool,
    json: bool,
    timeout_seconds: Option<u64>,
) -> Result<()> {
    let client = signed_in_client()?;
    if !wait {
        let run = match client.journey_get(run_id).await? {
            Some(r) => r,
            None => {
                if json {
                    println!(
                        "{}",
                        serde_json::json!({ "runId": run_id, "error": "not_found" })
                    );
                } else {
                    eprintln!("Run not found: {run_id}");
                }
                std::process::exit(3);
            }
        };
        emit_journey_status(&run, json);
        match run.status.as_str() {
            "failed" => std::process::exit(1),
            _ => Ok(()),
        }
    } else {
        journey_wait(&client, &[run_id.to_string()], json, timeout_seconds, None, "statecraft journey status").await
    }
}

/// Print one snapshot of a journey-import run. JSON mode is one record on
/// stdout; TTY mode is a small multi-line summary on stderr (so callers
/// that capture stdout for piping aren't polluted).
fn emit_journey_status(run: &JourneyImportRun, json: bool) {
    if json {
        let mut obj = serde_json::Map::new();
        obj.insert("runId".into(), serde_json::json!(run.id));
        obj.insert("status".into(), serde_json::json!(run.status));
        obj.insert("framework".into(), serde_json::json!(run.framework));
        if let Some(h) = &run.host_kind {
            obj.insert("hostKind".into(), serde_json::json!(h));
        }
        obj.insert("workspaceId".into(), serde_json::json!(run.workspace_id));
        if let Some(p) = &run.current_phase {
            obj.insert("currentPhase".into(), serde_json::json!(p));
        }
        if let Some(e) = &run.last_error {
            obj.insert("lastError".into(), serde_json::json!(e));
        }
        if let Some(pid) = &run.project_id {
            obj.insert("projectId".into(), serde_json::json!(pid));
        }
        if let Some(parent) = &run.parent_run_id {
            obj.insert("parentRunId".into(), serde_json::json!(parent));
        }
        if let Some(j) = &run.targeted_journey {
            obj.insert(
                "targetedJourney".into(),
                serde_json::json!({ "name": j.name, "summary": j.summary }),
            );
        }
        if !run.journeys.is_empty() {
            obj.insert(
                "journeys".into(),
                serde_json::json!(run
                    .journeys
                    .iter()
                    .map(|j| serde_json::json!({
                        "id": j.id,
                        "name": j.name,
                        "summary": j.summary,
                        "estStateCount": j.est_state_count,
                        "picked": j.picked,
                        "childRunId": j.child_run_id,
                    }))
                    .collect::<Vec<_>>()),
            );
        }
        obj.insert("updatedAt".into(), serde_json::json!(run.updated_at));
        println!("{}", serde_json::Value::Object(obj));
    } else {
        eprintln!("Run {}", run.id);
        eprintln!("  status: {}", run.status);
        if let Some(p) = &run.current_phase {
            eprintln!("  phase:  {p}");
        }
        if let Some(j) = &run.targeted_journey {
            eprintln!("  journey: {} — {}", j.name, j.summary);
        }
        if let Some(pid) = &run.project_id {
            eprintln!("  project: {pid}");
        }
        if let Some(e) = &run.last_error {
            eprintln!("  error:  {e}");
        }
        if !run.journeys.is_empty() {
            eprintln!("  proposed journeys ({}):", run.journeys.len());
            for j in &run.journeys {
                let pick_mark = if j.picked { " ✓" } else { "" };
                eprintln!(
                    "    {}{pick_mark}  {} — {}",
                    j.id, j.name, j.summary
                );
            }
        }
    }
}

/// Is a journey run's wait over? `awaiting_pick` ends a survey, `idle` and
/// `done` end a build, and `failed` ends either.
fn journey_run_ended(status: &str) -> bool {
    matches!(status, "idle" | "done" | "awaiting_pick" | "failed")
}

/// How the wait for journey runs ended.
enum JourneyWaitEnd {
    /// Every run ended. Holds each run as it ended.
    Ended(Vec<JourneyImportRun>),
    /// This run is no longer there.
    NotFound(String),
    TimedOut(std::time::Duration),
    /// A stop signal arrived. Holds the exit code for it.
    Stopped(i32),
}

/// Poll journey runs until all have ended, the limit passes or `stop`
/// resolves. Cadence: 500ms < 30s elapsed; 1s < 5min; 2s after.
async fn poll_journey_runs(
    client: &BackendHttpClient,
    run_ids: &[String],
    json: bool,
    limit: Option<std::time::Duration>,
    stop: impl std::future::Future<Output = i32>,
) -> Result<JourneyWaitEnd> {
    let start = std::time::Instant::now();
    let mut last_phase: Vec<Option<String>> = vec![None; run_ids.len()];
    tokio::pin!(stop);

    loop {
        let elapsed = start.elapsed();
        if limit.is_some_and(|t| elapsed >= t) {
            return Ok(JourneyWaitEnd::TimedOut(elapsed));
        }

        let mut runs = Vec::with_capacity(run_ids.len());
        for (i, run_id) in run_ids.iter().enumerate() {
            let Some(run) = client.journey_get(run_id).await? else {
                return Ok(JourneyWaitEnd::NotFound(run_id.clone()));
            };
            // A phase line on stderr when the phase changes. JSON mode stays
            // quiet until the end.
            if !json {
                let phase = run.current_phase.clone().unwrap_or_else(|| run.status.clone());
                if last_phase[i].as_deref() != Some(phase.as_str()) {
                    if run_ids.len() == 1 {
                        eprintln!("→ {phase}");
                    } else {
                        eprintln!("→ {run_id}: {phase}");
                    }
                    last_phase[i] = Some(phase);
                }
            }
            runs.push(run);
        }
        if runs.iter().all(|r| journey_run_ended(&r.status)) {
            return Ok(JourneyWaitEnd::Ended(runs));
        }

        let sleep_for = if elapsed < std::time::Duration::from_secs(30) {
            std::time::Duration::from_millis(500)
        } else if elapsed < std::time::Duration::from_secs(5 * 60) {
            std::time::Duration::from_secs(1)
        } else {
            std::time::Duration::from_secs(2)
        };
        let sleep_for = match limit {
            Some(t) => sleep_for.min(t.saturating_sub(elapsed)),
            None => sleep_for,
        };
        tokio::select! {
            _ = tokio::time::sleep(sleep_for) => {}
            code = &mut stop => return Ok(JourneyWaitEnd::Stopped(code)),
        }
    }
}

/// The JSON record for a wait that ended without the runs ending: `runId`
/// for 1 run, `runIds` for the builds of several picked journeys.
fn journey_wait_error(run_ids: &[String], error: &str) -> serde_json::Value {
    match run_ids {
        [one] => serde_json::json!({ "runId": one, "error": error }),
        many => serde_json::json!({ "runIds": many, "error": error }),
    }
}

/// Why this command stopped the coding agent, as the run page shows it.
fn journey_agent_stop_reason(end: &Result<JourneyWaitEnd>, command: &str) -> String {
    match end {
        Ok(JourneyWaitEnd::TimedOut(elapsed)) => format!(
            "`{command}` stopped waiting after {} seconds, so it stopped the coding agent.",
            elapsed.as_secs()
        ),
        Ok(JourneyWaitEnd::Stopped(_)) => format!("`{command}` was stopped, so it stopped the coding agent."),
        Ok(JourneyWaitEnd::Ended(_) | JourneyWaitEnd::NotFound(_)) => "The run ended.".to_string(),
        Err(e) => format!("`{command}` could not read the run, so it stopped the coding agent: {e:#}"),
    }
}

/// Wait for journey runs to end, then stop the coding agent, if one runs,
/// and tell the server why it stopped.
async fn wait_journey_runs(
    client: &BackendHttpClient,
    run_ids: &[String],
    json: bool,
    timeout_seconds: Option<u64>,
    agent: Option<coding_agent::RunningAgent>,
    command: &str,
    stop: impl std::future::Future<Output = i32>,
) -> Result<JourneyWaitEnd> {
    let limit = outbound_wait_limit(timeout_seconds, agent.is_some());
    let end = poll_journey_runs(client, run_ids, json, limit, stop).await;
    if let Some(agent) = agent {
        if !json && !matches!(end, Ok(JourneyWaitEnd::Ended(_))) {
            eprintln!("→ stopping the coding agent");
        }
        agent.stop(journey_agent_stop_reason(&end, command)).await;
    }
    end
}

/// Wait for journey runs to end, and print each one.
///
/// The default limit is 15 minutes, or none while the user's coding agent
/// works on the runs. `--timeout 0` waits with no limit.
///
/// `agent` is the user's coding agent, running inside this process. Before
/// this process exits for any reason, the agent is stopped and the server is
/// told, so the runs do not wait for an agent that is no longer there.
///
/// Exit codes (process::exit):
///   0 — every run landed in `idle` / `done` / `awaiting_pick`
///   1 — a run landed in `failed`
///   3 — run not found
/// 124 — timeout reached
/// 130 — Ctrl-C while the coding agent works on the runs
async fn journey_wait(
    client: &BackendHttpClient,
    run_ids: &[String],
    json: bool,
    timeout_seconds: Option<u64>,
    agent: Option<coding_agent::RunningAgent>,
    command: &str,
) -> Result<()> {
    // Without an agent, Ctrl-C ends the process as usual: there is nothing
    // to stop.
    let has_agent = agent.is_some();
    let stop = async move {
        if has_agent {
            stop_signal().await
        } else {
            std::future::pending().await
        }
    };
    let end = wait_journey_runs(client, run_ids, json, timeout_seconds, agent, command, stop).await;
    match end? {
        JourneyWaitEnd::Ended(runs) => {
            for run in &runs {
                emit_journey_status(run, json);
            }
            if runs.iter().any(|r| r.status == "failed") {
                std::process::exit(1);
            }
            Ok(())
        }
        JourneyWaitEnd::NotFound(run_id) => {
            if json {
                println!("{}", serde_json::json!({ "runId": run_id, "error": "not_found" }));
            } else {
                eprintln!("→ run not found: {run_id}");
            }
            std::process::exit(3);
        }
        JourneyWaitEnd::TimedOut(elapsed) => {
            if json {
                println!("{}", journey_wait_error(run_ids, "timeout"));
            } else {
                eprintln!("→ timed out after {}s", elapsed.as_secs());
            }
            std::process::exit(124);
        }
        JourneyWaitEnd::Stopped(code) => {
            if json {
                println!("{}", journey_wait_error(run_ids, "stopped"));
            } else {
                eprintln!("→ stopped");
            }
            std::process::exit(code);
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// `statecraft design-system import ...` — CLI front-end to the brownfield
// design-system import agent (issue #247).
//
// This was the last agent run in the product that required a browser, which
// mattered more than the asymmetry suggests: a design system is the first
// thing a workspace needs (`project create` and `journey import` both require
// `--design-system`), so a terminal-driven setup stopped at step one.
//
// Shape follows `journey import` above — same user-auth mutations the editor
// calls, same adaptive wait, same exit codes. The one thing it does that the
// journey verbs don't is serve a local folder itself; see
// `start_folder_serve`.
// ─────────────────────────────────────────────────────────────────────────────

/// What a wait loop is waiting *for*. The two goals differ only in whether
/// `idle` counts as arrival: the agent parks there deliberately, holding a
/// staged manifest for the user to review, so it's the finish line for `start`
/// and a waypoint for `--publish`.
#[derive(Debug, Clone, Copy, PartialEq)]
enum DsImportGoal {
    /// Agent has staged a config (or given up).
    Staged,
    /// Design system is live in the workspace (or the publish failed).
    Published,
}

/// Make `root` readable by an import agent. `run_kind` is `"designSystem"` or
/// `"journey"`; it only steers which `authorizeFolderServe` mutation is
/// called, and the enforcement boundary inside `serve_folder_run` is the same
/// for both.
///
/// Local mode: records the path on the run before returning, so the command
/// can exit straight away and the worker on this machine still reads the
/// folder. Returns `None`. Recording it on a background task instead let a
/// command without `--wait` exit before the path was saved, and the run then
/// waited for ever.
///
/// Team server: serves the folder over the relay on a background task and
/// returns its handle. The serve ends when this process exits.
///
/// The tray guards the equivalent call with `is_authorized_import_root`,
/// because there the request arrives over IPC from a cross-origin editor page
/// that chose the path. Here the path came from this process's own argv — the
/// user typed it — so the picker check has nothing to add. Everything that
/// actually protects the folder (confinement, the secret deny-list, the
/// `.gitignore` prune, the size cap) lives inside `serve_folder_run` and
/// applies identically.
async fn start_folder_serve(
    client: &BackendHttpClient,
    run_id: &str,
    run_kind: &'static str,
    root: &Path,
) -> Result<Option<tokio::task::JoinHandle<()>>> {
    if statecraft_sync_core::folder_serve::record_local_folder_if_local(client, run_id, run_kind, root)
        .await
        .context("Could not give the folder to the run")?
    {
        return Ok(None);
    }
    let client = client.clone();
    let run_id = run_id.to_string();
    let root = root.to_path_buf();
    Ok(Some(tokio::spawn(async move {
        if let Err(err) =
            statecraft_sync_core::folder_serve::serve_folder_run(&client, &run_id, run_kind, &root)
                .await
        {
            // Not fatal on its own: the run row carries the real verdict, and
            // the wait loop is watching it. A serve that never paired shows up
            // there as a clone/read failure with a message the user can act on.
            eprintln!("→ folder serve ended: {err:#}");
        }
    })))
}

/// Canonicalize a `--folder` argument the same way the serve loop will, and
/// derive the display label. Rejecting here (rather than after the run row
/// exists) keeps a typo'd path from costing a queued run.
fn resolve_import_folder(folder: &Path) -> Result<(PathBuf, String)> {
    let root = std::fs::canonicalize(folder)
        .with_context(|| format!("Not a folder: {}", folder.display()))?;
    if !root.is_dir() {
        anyhow::bail!("Not a folder: {}", root.display());
    }
    let label = root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "folder".to_string());
    Ok((root, label))
}

#[allow(clippy::too_many_arguments)]
async fn cmd_ds_import_start(
    repo: Option<&str>,
    folder: Option<&Path>,
    host: Option<&str>,
    workspace: Option<&str>,
    repo_ref: Option<&str>,
    framework: Option<&str>,
    publish: bool,
    wait: bool,
    json: bool,
    timeout: Option<u64>,
) -> Result<()> {
    // clap enforces that --folder excludes the rest; this catches the other
    // half — neither source given.
    if repo.is_none() && folder.is_none() {
        anyhow::bail!(
            "Give a repository (`acme/bazaar-ui`) or a local checkout (`--folder .`)."
        );
    }
    validate_host(host)?;
    if let Some(r) = repo {
        validate_repo_spec(r, host)?;
    }

    let client = signed_in_client()?;
    let ws = resolve_workspace_for_create(&client, workspace).await?;

    // Resolve the folder BEFORE creating the run, so a bad path fails without
    // leaving a queued row nobody will ever serve.
    let folder_root = match folder {
        Some(f) => Some(resolve_import_folder(f)?),
        None => None,
    };

    let source = match (&folder_root, repo) {
        (Some((_, label)), _) => AgentImportSource::Folder { label },
        (None, Some(r)) => AgentImportSource::Repo {
            repo_path: r,
            host,
            git_ref: repo_ref,
        },
        (None, None) => unreachable!("guarded above"),
    };

    if !json {
        match &folder_root {
            Some((root, _)) => eprintln!("→ importing from {}", root.display()),
            None => eprintln!("→ importing from {}", repo.unwrap_or("")),
        }
    }

    let run_id = client
        .ds_import_create(&ws.id, &source, framework)
        .await?;

    // Start serving immediately. The relay holds a serve socket for ~120s
    // waiting for the worker to join, and the worker can be dispatched the
    // moment the row lands — so this races the worker and needs to be
    // first. (Same ordering the editor uses.)
    let serve = match &folder_root {
        Some((root, _)) => start_folder_serve(&client, &run_id, "designSystem", root).await?,
        None => None,
    };

    if json {
        // Seed record, mirroring `journey import` / `propose` / `export`.
        println!(
            "{}",
            serde_json::json!({
                "runId": run_id,
                "workspaceId": ws.id,
                "source": match &folder_root {
                    Some((_, label)) => serde_json::json!({ "kind": "folder", "label": label }),
                    None => serde_json::json!({ "kind": "repo", "repo": repo, "host": host }),
                },
            })
        );
    } else {
        eprintln!("→ run id: {run_id}");
        eprintln!("→ open: <editor>/w/{}/design-system-import/{run_id}", ws.slug);
        if serve.is_some() {
            eprintln!("→ serving this folder to the agent — keep this terminal open");
        }
    }

    if !wait && !publish {
        if serve.is_some() && !json {
            eprintln!(
                "→ note: a folder import needs this command running. Re-run with --wait, or accept it later with `statecraft design-system import accept {run_id} --folder <path>`."
            );
        }
        return Ok(());
    }

    // --publish is "don't stop for review", not "don't wait" — it implies the
    // wait, otherwise the process would exit before there was anything to
    // publish.
    ds_import_wait_for_terminal(&client, &run_id, DsImportGoal::Staged, json, timeout).await?;

    if !publish {
        return Ok(());
    }

    let run = ds_import_require_run(&client, &run_id).await?;
    if run.generated_manifest.is_none() {
        // Staged-goal wait returns Ok on `idle`, but idle without a manifest
        // means the agent gave up rather than paused for review, and there is
        // nothing to publish.
        if !json {
            eprintln!("→ nothing staged to publish");
        }
        std::process::exit(1);
    }

    ds_import_publish_and_wait(
        &client,
        &run_id,
        folder_root.as_ref().map(|(root, _)| root.as_path()),
        true,
        json,
        timeout,
    )
    .await
}

async fn cmd_ds_import_status(
    run_id: &str,
    wait: bool,
    json: bool,
    timeout: Option<u64>,
) -> Result<()> {
    let client = signed_in_client()?;
    if wait {
        return ds_import_wait_for_terminal(&client, run_id, DsImportGoal::Staged, json, timeout)
            .await;
    }
    let run = ds_import_require_run(&client, run_id).await?;
    emit_ds_import_status(&run, json);
    Ok(())
}

async fn cmd_ds_import_accept(
    run_id: &str,
    folder: Option<&Path>,
    wait: bool,
    write_manifest: Option<&Path>,
    force: bool,
    json: bool,
    timeout: Option<u64>,
) -> Result<()> {
    // Check before signing in or publishing, so nothing happens when the
    // file cannot be written.
    if let Some(path) = write_manifest {
        check_manifest_target(path, force)?;
    }
    let client = signed_in_client()?;
    let run = ds_import_require_run(&client, run_id).await?;

    // A folder run's publish is a SECOND worker invocation that re-materializes
    // the tree, so somebody has to be serving again. If this process didn't
    // start the run it has no idea where the checkout is — say so rather than
    // flipping the run to `publishing` and letting it time out at the relay.
    let root = match (run.repo_source.kind.as_str(), folder) {
        ("folder", Some(f)) => Some(resolve_import_folder(f)?.0),
        ("folder", None) => anyhow::bail!(
            "This run imported a local folder, so accepting it needs the folder again. \
             Give `--folder <path>`."
        ),
        _ => None,
    };
    // Check before publishing, so a run with nothing to save fails first.
    if write_manifest.is_some() && run.generated_manifest.is_none() {
        anyhow::bail!(
            "This run has no statecraft.yaml to save. Check it with \
             `statecraft design-system import status {run_id}`."
        );
    }

    // With `--wait`, the wait exits the process when the run fails or times
    // out, so the manifest is saved only after a publish that worked.
    ds_import_publish_and_wait(&client, run_id, root.as_deref(), wait, json, timeout).await?;
    let Some(path) = write_manifest else {
        return Ok(());
    };
    let run = ds_import_require_run(&client, run_id).await?;
    let Some(staged) = run.generated_manifest.as_ref() else {
        anyhow::bail!("This run has no statecraft.yaml to save.");
    };
    // The design system's slug is known only once it exists on the server.
    let slug = match run.final_design_system_id.as_deref() {
        Some(id) => client.get_design_system_by_id(id).await.ok().map(|row| row.slug),
        None => None,
    };
    let yaml = match slug.as_deref() {
        Some(slug) => manifest_with_slug(&staged.statecraft_yaml, slug),
        None => staged.statecraft_yaml.clone(),
    };
    std::fs::write(path, yaml).with_context(|| format!("writing {}", path.display()))?;
    eprintln!("Saved statecraft.yaml to {}.", path.display());
    if slug.is_none() {
        eprintln!(
            "It has no `slug:` yet, because the design system is not published yet. \
             Add `slug: <name>` to it, or run this again with `--wait`."
        );
    }
    Ok(())
}

/// Refuse to replace an existing `--write-manifest` file unless `--force`
/// is given.
fn check_manifest_target(path: &Path, force: bool) -> Result<()> {
    if path.exists() && !force {
        bail!(
            "{} already exists. To replace it, add `--force`. To keep it, give \
             `--write-manifest` a different path.",
            path.display()
        );
    }
    Ok(())
}

/// `yaml` with a top-level `slug:` line, unless it already has one. The line
/// goes just before `name:`, or after the leading comments when there is no
/// `name:`.
fn manifest_with_slug(yaml: &str, slug: &str) -> String {
    if yaml.lines().any(|l| l.starts_with("slug:")) {
        return yaml.to_string();
    }
    let line = format!("slug: {slug}\n");
    let mut out = String::with_capacity(yaml.len() + line.len());
    let mut placed = false;
    for l in yaml.split_inclusive('\n') {
        if !placed && l.starts_with("name:") {
            out.push_str(&line);
            placed = true;
        }
        out.push_str(l);
    }
    if !placed {
        // No `name:`: put it after the leading comment block.
        let body_start = yaml
            .split_inclusive('\n')
            .take_while(|l| l.starts_with('#') || l.trim().is_empty())
            .map(str::len)
            .sum::<usize>();
        let mut out = String::with_capacity(yaml.len() + line.len());
        out.push_str(&yaml[..body_start]);
        out.push_str(&line);
        out.push_str(&yaml[body_start..]);
        return out;
    }
    out
}

async fn cmd_ds_import_refine(
    run_id: &str,
    text: &str,
    folder: Option<&Path>,
    wait: bool,
    json: bool,
    timeout: Option<u64>,
) -> Result<()> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        anyhow::bail!("Refinement text cannot be empty");
    }
    let client = signed_in_client()?;
    let run = ds_import_require_run(&client, run_id).await?;

    // Same story as publish: re-running the agent means re-reading the code.
    let root = match (run.repo_source.kind.as_str(), folder) {
        ("folder", Some(f)) => Some(resolve_import_folder(f)?.0),
        ("folder", None) => anyhow::bail!(
            "This run imported a local folder, so refining needs it served again — pass `--folder <path>`."
        ),
        _ => None,
    };

    let _serve = match &root {
        Some(r) => start_folder_serve(&client, run_id, "designSystem", r).await?,
        None => None,
    };

    client.ds_import_submit_refinement(run_id, trimmed).await?;
    if !json {
        eprintln!("→ refinement submitted");
    }
    if wait {
        ds_import_wait_for_terminal(&client, run_id, DsImportGoal::Staged, json, timeout).await
    } else {
        Ok(())
    }
}

async fn cmd_ds_import_cancel(run_id: &str, json: bool) -> Result<()> {
    let client = signed_in_client()?;
    client.ds_import_cancel(run_id).await?;
    if json {
        println!(
            "{}",
            serde_json::json!({ "runId": run_id, "status": "cancel_requested" })
        );
    } else {
        eprintln!("→ cancellation requested; the worker stops at its next turn");
    }
    Ok(())
}

/// Fetch a run or exit 3. `getById` returns null both for a missing row and for
/// one the caller can't see, so the two collapse into the same message.
async fn ds_import_require_run(
    client: &BackendHttpClient,
    run_id: &str,
) -> Result<DesignSystemImportRun> {
    match client.ds_import_get(run_id).await? {
        Some(r) => Ok(r),
        None => {
            eprintln!("→ run not found: {run_id}");
            std::process::exit(3);
        }
    }
}

/// Re-serve (folder runs), flip the run to `publishing`, optionally wait.
///
/// Serving comes first and deliberately so: `publishToWorkspace` schedules the
/// worker immediately, so the daemon has to be parked at the relay before the
/// flip, not after. This mirrors `DesignSystemImportRoute.tsx`'s `onPublish`.
async fn ds_import_publish_and_wait(
    client: &BackendHttpClient,
    run_id: &str,
    folder_root: Option<&Path>,
    wait: bool,
    json: bool,
    timeout: Option<u64>,
) -> Result<()> {
    let _serve = match folder_root {
        Some(root) => start_folder_serve(client, run_id, "designSystem", root).await?,
        None => None,
    };

    let ack = client.ds_import_publish(run_id).await?;
    if !json {
        match ack.status.as_deref() {
            Some("done") => eprintln!("→ already published"),
            _ => eprintln!("→ publishing"),
        }
    }
    if wait {
        ds_import_wait_for_terminal(client, run_id, DsImportGoal::Published, json, timeout).await
    } else {
        if json {
            println!(
                "{}",
                serde_json::json!({
                    "runId": run_id,
                    "status": ack.status,
                    "designSystemId": ack.design_system_id,
                })
            );
        }
        Ok(())
    }
}

/// Adaptive poll loop, same cadence + timeout semantics as
/// [`poll_journey_runs`]: 500ms < 30s elapsed; 1s < 5min; 2s after.
///
/// Exit codes (process::exit):
///   0 — reached the goal
///   1 — landed in `failed`
///   3 — run not found
/// 124 — timeout reached
async fn ds_import_wait_for_terminal(
    client: &BackendHttpClient,
    run_id: &str,
    goal: DsImportGoal,
    json: bool,
    timeout_seconds: Option<u64>,
) -> Result<()> {
    let timeout = match timeout_seconds {
        Some(0) => None,
        Some(s) => Some(std::time::Duration::from_secs(s)),
        None => Some(std::time::Duration::from_secs(15 * 60)),
    };
    let start = std::time::Instant::now();
    let mut last_phase: Option<String> = None;

    loop {
        let elapsed = start.elapsed();
        if let Some(t) = timeout {
            if elapsed >= t {
                if json {
                    println!(
                        "{}",
                        serde_json::json!({ "runId": run_id, "error": "timeout" })
                    );
                } else {
                    eprintln!("→ timed out after {}s", elapsed.as_secs());
                }
                std::process::exit(124);
            }
        }

        let run = ds_import_require_run(client, run_id).await?;

        if !json {
            let phase_label = run
                .current_phase
                .clone()
                .unwrap_or_else(|| run.status.clone());
            if last_phase.as_deref() != Some(phase_label.as_str()) {
                eprintln!("→ {phase_label}");
                last_phase = Some(phase_label);
            }
        }

        match run.status.as_str() {
            "failed" => {
                emit_ds_import_status(&run, json);
                std::process::exit(1);
            }
            "done" => {
                emit_ds_import_status(&run, json);
                return Ok(());
            }
            // The review pause. Terminal for `start`, a waypoint for --publish.
            "idle" if goal == DsImportGoal::Staged => {
                emit_ds_import_status(&run, json);
                return Ok(());
            }
            _ => {}
        }

        let sleep_for = if elapsed < std::time::Duration::from_secs(30) {
            std::time::Duration::from_millis(500)
        } else if elapsed < std::time::Duration::from_secs(5 * 60) {
            std::time::Duration::from_secs(1)
        } else {
            std::time::Duration::from_secs(2)
        };
        tokio::time::sleep(sleep_for).await;
    }
}

/// One snapshot of a DS-import run. JSON mode is a single record on stdout;
/// human mode is stderr lines, so `--json` stays pipeable.
fn emit_ds_import_status(run: &DesignSystemImportRun, json: bool) {
    let included: Vec<&DsImportProposedComponent> =
        run.proposed_components.iter().filter(|c| c.included).collect();

    if json {
        let mut obj = serde_json::Map::new();
        obj.insert("runId".into(), serde_json::json!(run.id));
        obj.insert("status".into(), serde_json::json!(run.status));
        obj.insert("workspaceId".into(), serde_json::json!(run.workspace_id));
        obj.insert("sourceKind".into(), serde_json::json!(run.repo_source.kind));
        if let Some(p) = &run.current_phase {
            obj.insert("currentPhase".into(), serde_json::json!(p));
        }
        if let Some(e) = &run.last_error {
            obj.insert("lastError".into(), serde_json::json!(e));
        }
        if let Some(h) = &run.classified_hint {
            obj.insert("classifiedHint".into(), serde_json::json!(h));
        }
        obj.insert(
            "staged".into(),
            serde_json::json!(run.generated_manifest.is_some()),
        );
        if !run.proposed_components.is_empty() {
            obj.insert(
                "components".into(),
                serde_json::json!(included
                    .iter()
                    .map(|c| serde_json::json!({ "name": c.name, "category": c.category }))
                    .collect::<Vec<_>>()),
            );
        }
        if let Some(id) = &run.final_design_system_id {
            obj.insert("designSystemId".into(), serde_json::json!(id));
        }
        obj.insert("updatedAt".into(), serde_json::json!(run.updated_at));
        println!("{}", serde_json::Value::Object(obj));
    } else {
        eprintln!("Run {}", run.id);
        eprintln!("  status: {}", run.status);
        if let Some(p) = &run.current_phase {
            eprintln!("  phase:  {p}");
        }
        if !included.is_empty() {
            eprintln!("  components ({}):", included.len());
            for chunk in included.chunks(6) {
                eprintln!(
                    "    {}",
                    chunk
                        .iter()
                        .map(|c| c.name.as_str())
                        .collect::<Vec<&str>>()
                        .join("  ")
                );
            }
        }
        if let Some(id) = &run.final_design_system_id {
            eprintln!("  design system: {id}");
        }
        if let Some(e) = &run.last_error {
            eprintln!("  error:  {e}");
        }
        if let Some(h) = &run.classified_hint {
            eprintln!("  hint:   {h}");
        }
        // The one thing the status line can't convey on its own: `idle` means
        // two different things depending on whether a manifest got staged.
        if run.status == "idle" {
            if run.generated_manifest.is_some() {
                eprintln!(
                    "  → ready for you to accept: `statecraft design-system import accept {}`",
                    run.id
                );
            } else {
                eprintln!("  → the agent stopped without a workable config");
            }
        }
        if run.generated_manifest.is_some() && matches!(run.status.as_str(), "idle" | "done") {
            eprintln!(
                "  → get statecraft.yaml from the Download button on the import's page in the \
                 editor, or with `statecraft design-system import accept {} --wait \
                 --write-manifest statecraft.yaml`",
                run.id
            );
        }
    }
}

// ── Outbound agents (issue #208 propose / #186 export) ──────────────────────

/// The project `propose` and `export` act on: the positional
/// `workspace/project`, or the older `--project` with `--workspace`, which is
/// hidden from help and keeps working.
enum ProjectArg {
    Ref(String),
    Flags { project: String, workspace: String },
}

impl ProjectArg {
    /// Clap makes sure one form is present, so the fallback is unreachable.
    fn new(project_ref: Option<String>, project: Option<String>, workspace: Option<String>) -> Self {
        match (project_ref, project, workspace) {
            (Some(r), _, _) => Self::Ref(r),
            (None, Some(project), Some(workspace)) => Self::Flags { project, workspace },
            (None, project, _) => Self::Ref(project.unwrap_or_default()),
        }
    }

    async fn resolve(&self, client: &BackendHttpClient) -> Result<ProjectSummary> {
        match self {
            Self::Ref(r) => resolve_project_summary(client, r).await,
            Self::Flags { project, workspace } => {
                let ws = resolve_workspace_summary(client, workspace).await?;
                resolve_project_in_workspace(client, &ws.id, project).await
            }
        }
    }
}

/// Resolve a project reference (slug / id / name) within a workspace.
async fn resolve_project_in_workspace(
    client: &BackendHttpClient,
    workspace_id: &str,
    hint: &str,
) -> Result<ProjectSummary> {
    let projects = client.list_accessible_projects().await?;
    let in_ws: Vec<&ProjectSummary> = projects
        .iter()
        .filter(|p| p.workspace_id == workspace_id)
        .collect();
    if let Some(p) = in_ws
        .iter()
        .find(|p| p.id == hint || p.slug == hint || p.name == hint)
    {
        return Ok((*p).clone());
    }
    let avail = in_ws
        .iter()
        .map(|p| p.slug.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    if avail.is_empty() {
        anyhow::bail!("Project '{hint}' not found in this workspace (it has no projects yet).");
    }
    anyhow::bail!("Project '{hint}' not found in this workspace. Available: {avail}");
}

/// What `export` writes. `route` is sent as `feature` and `file` as
/// `single`, the server's names. The hidden `--unit` takes those names too.
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
enum ExportAs {
    /// The states in 1 route (a page).
    #[value(alias = "feature")]
    Route,
    /// 1 state as a new component file.
    #[value(alias = "single")]
    File,
}

impl ExportAs {
    fn server_unit(self) -> &'static str {
        match self {
            Self::Route => "feature",
            Self::File => "single",
        }
    }
}

/// The unit `export` sends to the server.
///
/// A component project always hands off as a change to that component, so
/// `--as` and `--state` are refused for it. Otherwise `--as file` writes 1
/// file from 1 state, so it needs exactly 1.
fn export_server_unit(
    is_component_project: bool,
    export_as: Option<ExportAs>,
    states: &[String],
) -> Result<&'static str> {
    if is_component_project {
        if export_as.is_some() || !states.is_empty() {
            anyhow::bail!(
                "This is a component's pending edit. The handoff covers the whole component, \
                 so `--as` and `--state` do not apply."
            );
        }
        return Ok("component");
    }
    let export_as = export_as.unwrap_or(ExportAs::Route);
    if export_as == ExportAs::File && states.len() != 1 {
        anyhow::bail!(
            "--as file needs exactly 1 --state, the state to write as a new component file. \
             To use more states, leave out --as file."
        );
    }
    Ok(export_as.server_unit())
}

/// The repository `export` opens its change request in.
///
/// The command line cannot write into a folder, so a design system added from
/// a folder still needs `--repo`. `design_system_source` is where the design
/// system was added from, as the server records it.
fn export_repo<'a>(repo: Option<&'a str>, design_system_source: Option<&str>) -> Result<&'a str> {
    match repo {
        Some(repo) => Ok(repo),
        None if design_system_source == Some("folder") => anyhow::bail!(
            "Statecraft cannot write into a folder from the command line. \
             Pass `--repo` to open a pull request, hand off in the editor, \
             or ask your coding agent to make the change."
        ),
        None => anyhow::bail!("Pass `--repo <owner/name>`, the repository to open the pull request in."),
    }
}

/// The state a plan covers, or `None` for the whole project. The server plans
/// the whole project or 1 state, so `propose` takes 1 --state at most. The
/// hidden `--unit` is the older form: `state` needs a --state, and `project`
/// cannot have one.
fn proposal_state(states: &[String], unit: Option<&str>) -> Result<Option<String>> {
    if states.len() > 1 {
        anyhow::bail!(
            "A plan covers the whole project or 1 state. Give --state once, or leave it out \
             to plan the whole project."
        );
    }
    let state = states.first().cloned();
    match (unit, &state) {
        (Some("state"), None) => anyhow::bail!("Give the state to plan with --state."),
        (Some("project"), Some(_)) => anyhow::bail!(
            "--unit project plans the whole project, so it cannot take --state. Leave out --unit."
        ),
        _ => Ok(state),
    }
}

/// Turn each `--state` (a name, an `_order.json` slug or an ID) into the
/// state's ID. When the project's states cannot be read, the value is sent as
/// an ID and the server checks it.
async fn resolve_state_ids(
    client: &BackendHttpClient,
    project: &ProjectSummary,
    wanted: &[String],
) -> Result<Vec<String>> {
    let mut ids = Vec::with_capacity(wanted.len());
    for w in wanted {
        match choose_state(client, project, w).await {
            StateChoice::Found(label) => ids.push(label.id),
            StateChoice::Unchecked(id) => ids.push(id),
            StateChoice::Ambiguous(matches) => anyhow::bail!("{}", ambiguous_state_text(w, &matches)),
            StateChoice::NotFound => anyhow::bail!(
                "Project {} has no state called `{w}`. Give the state's name, its slug in \
                 `_order.json`, or its ID.",
                project.slug
            ),
        }
    }
    Ok(ids)
}

/// The coding agent for a handoff run, or `None` when Statecraft has an
/// Anthropic key. Uses the same rule as `pr-review`.
async fn handoff_agent(
    client: &BackendHttpClient,
    wanted: Option<&str>,
) -> Result<Option<(String, String)>> {
    coding_agent::agent_for_run(client, wanted, coding_agent::pick_agent).await
}

#[allow(clippy::too_many_arguments)]
async fn cmd_propose(
    project: ProjectArg,
    repo: &str,
    host: Option<&str>,
    base: Option<&str>,
    state: Option<String>,
    destination: &str,
    team: Option<&str>,
    parent: Option<&str>,
    message: Option<&str>,
    agent: Option<&str>,
    out: Option<&str>,
    wait: bool,
    timeout: Option<u64>,
    json: bool,
) -> Result<()> {
    validate_host(host)?;
    validate_repo_spec(repo, host)?;
    let message = validate_outbound_message(message)?;
    const DESTINATIONS: [&str; 4] = ["github-issue", "markdown", "linear", "notion"];
    if !DESTINATIONS.contains(&destination) {
        anyhow::bail!(
            "--destination must be one of: {}",
            DESTINATIONS.join(", ")
        );
    }
    // The id-carrying destinations need their coordinate, and it's specific to
    // them — reject a mismatched flag loudly rather than dropping it silently,
    // and catch the missing one here so it fails before the network call rather
    // than as an opaque server ArgumentValidationError (the C2 bug).
    match destination {
        "linear" if team.is_none() => {
            anyhow::bail!("--destination linear requires --team <teamId>")
        }
        "notion" if parent.is_none() => {
            anyhow::bail!("--destination notion requires --parent <parentId>")
        }
        _ => {}
    }
    if team.is_some() && destination != "linear" {
        anyhow::bail!("--team only applies to --destination linear");
    }
    if parent.is_some() && destination != "notion" {
        anyhow::bail!("--parent only applies to --destination notion");
    }
    if out.is_some() && !wait {
        anyhow::bail!("--out requires --wait (the plan isn't ready until the run finishes)");
    }
    let client = signed_in_client()?;
    let proj = project.resolve(&client).await?;
    let state_id = match &state {
        Some(s) => resolve_state_ids(&client, &proj, std::slice::from_ref(s)).await?.pop(),
        None => None,
    };
    let coding_agent = handoff_agent(&client, agent).await?;
    if !json {
        eprintln!("→ proposing {} to {repo} ({destination})", proj.slug);
        match base {
            Some(b) => eprintln!("→ reading branch {b}"),
            None => eprintln!("→ reading the repo's default branch. Use --base to read another branch."),
        }
    }
    let run_id = client
        .proposal_create(
            &proj.workspace_id,
            &proj.id,
            state_id.as_deref(),
            repo,
            host,
            base,
            destination,
            team,
            parent,
            message,
            coding_agent.as_ref().map(|(_, label)| label.as_str()),
        )
        .await?;
    if json {
        println!(
            "{}",
            serde_json::json!({ "runId": run_id, "mode": "propose", "repo": repo, "destination": destination })
        );
    } else {
        eprintln!("→ run id: {run_id}");
        eprintln!("→ open: <editor>/w/{}/proposal/{run_id}", proj.workspace_slug);
    }
    // The coding agent runs inside this process, so wait for the run to end.
    let wait = wait || coding_agent.is_some();
    let running_agent = match coding_agent {
        Some((client_id, label)) => {
            if !json {
                eprintln!("→ {label} writes the plan, because Statecraft has no Anthropic key");
            }
            Some(coding_agent::start_agent(&client, &run_id, client_id, LocalAgentTaskKind::Proposal)?)
        }
        None => None,
    };
    if !wait {
        return Ok(());
    }
    outbound_wait_for_terminal(&client, &run_id, "proposal", json, timeout, running_agent).await?;
    // Reaching here means the run landed idle/done (failed/timeout/not-found
    // exit the process inside the wait loop). If asked, write the plan out.
    if let Some(out_path) = out {
        match client.proposal_get(&run_id).await? {
            Some(run) => match run.plan_markdown {
                Some(md) => {
                    std::fs::write(out_path, md)
                        .with_context(|| format!("writing plan to {out_path}"))?;
                    if !json {
                        eprintln!("→ wrote plan to {out_path}");
                    }
                }
                None => {
                    if !json {
                        eprintln!("→ no plan Markdown to write (the run produced none)");
                    }
                }
            },
            None => {
                if !json {
                    eprintln!("→ run not found when reading plan: {run_id}");
                }
            }
        }
    }
    Ok(())
}

/// Printed after a component handoff starts. The run does not end the edit.
const COMPONENT_HANDOFF_PENDING_NOTE: &str = "The pending edit stays until the change is published \
     with `design-system publish --clear-pending-edits`, or you run `component revert`.";

#[allow(clippy::too_many_arguments)]
async fn cmd_export(
    project: ProjectArg,
    repo: Option<&str>,
    host: Option<&str>,
    base: &str,
    export_as: Option<ExportAs>,
    states: &[String],
    verify_cmd: Option<&str>,
    allow_dependency_changes: bool,
    message: Option<&str>,
    agent: Option<&str>,
    wait: bool,
    timeout: Option<u64>,
    json: bool,
) -> Result<()> {
    // The same two guards `propose` runs. Whether a host can actually TAKE a
    // change request isn't decided here — the CLI can't know a connection's
    // provider, so `exportRuns:create` refuses a non-GitLab git host at create
    // time (`git-write-unsupported`), before any tokens are spent.
    validate_host(host)?;
    if let Some(repo) = repo {
        validate_repo_spec(repo, host)?;
    }
    let message = validate_outbound_message(message)?;
    let client = signed_in_client()?;
    let proj = project.resolve(&client).await?;
    let component = proj.component_context.as_ref();
    let unit = export_server_unit(component.is_some(), export_as, states)?;
    let repo = match repo {
        Some(repo) => repo,
        None => {
            let ds_id = component
                .map(|c| c.design_system_id.as_str())
                .or(proj.design_system_id.as_deref());
            let source = match ds_id {
                Some(id) => client.design_system_source_kind(id).await.unwrap_or(None),
                None => None,
            };
            export_repo(None, source.as_deref())?
        }
    };
    let state_ids = resolve_state_ids(&client, &proj, states).await?;
    let coding_agent = handoff_agent(&client, agent).await?;
    // What to CALL the target. On another host the repo argument is only half
    // the coordinates, so print (and report in --json) the same `host/path`
    // string the run page and Activity feed show.
    let target_display = match host {
        Some(h) => format!("{h}/{repo}"),
        None => repo.to_string(),
    };
    if !json {
        eprintln!("→ exporting {} to {target_display}", proj.slug);
        eprintln!("→ base branch: {base}. Use --base to change it.");
    }
    let run_id = client
        .export_create(
            &proj.workspace_id,
            &proj.id,
            unit,
            &state_ids,
            repo,
            host,
            base,
            verify_cmd,
            allow_dependency_changes,
            message,
            coding_agent.as_ref().map(|(_, label)| label.as_str()),
        )
        .await?;
    if json {
        println!(
            "{}",
            serde_json::json!({ "runId": run_id, "mode": "export", "repo": target_display })
        );
    } else {
        eprintln!("→ run id: {run_id}");
        eprintln!("→ open: <editor>/w/{}/export/{run_id}", proj.workspace_slug);
    }
    // On stderr even with --json, which keeps stdout for JSON records.
    if component.is_some() {
        eprintln!("{COMPONENT_HANDOFF_PENDING_NOTE}");
    }
    // The coding agent runs inside this process, so wait for the run to end.
    let wait = wait || coding_agent.is_some();
    let running_agent = match coding_agent {
        Some((client_id, label)) => {
            if !json {
                eprintln!("→ {label} writes the code, because Statecraft has no Anthropic key");
            }
            Some(coding_agent::start_agent(&client, &run_id, client_id, LocalAgentTaskKind::Export)?)
        }
        None => None,
    };
    if wait {
        outbound_wait_for_terminal(&client, &run_id, "export", json, timeout, running_agent).await
    } else {
        Ok(())
    }
}

fn emit_outbound_status(run: &OutboundRun, kind: &str, json: bool) {
    let link = run.issue_url.clone().or_else(|| run.pr_url.clone());
    if json {
        println!(
            "{}",
            serde_json::json!({
                "runId": run.id,
                "status": run.status,
                "currentPhase": run.current_phase,
                "issueNumber": run.issue_number,
                "issueUrl": run.issue_url,
                "prNumber": run.pr_number,
                "prUrl": run.pr_url,
                "planTitle": run.plan_title,
                "hasPlan": run.plan_markdown.is_some(),
                "lastError": run.last_error,
            })
        );
    } else {
        eprintln!("→ {kind} {} ({})", run.status, run.id);
        if let Some(url) = link {
            eprintln!("→ {url}");
        } else if run.plan_markdown.is_some() {
            // Markdown destination — no external link. Point at the app (or
            // suggest --out to save it locally).
            eprintln!("→ plan ready — view/copy it in the app, or re-run with --out <file>");
        }
        if let Some(err) = &run.last_error {
            eprintln!("→ error: {err}");
        }
    }
}

/// How long `export` and `propose` wait for their run. `--timeout 0` waits
/// with no limit. With no `--timeout`, the wait is 15 minutes, or no limit
/// while the user's coding agent works on the run inside this process.
fn outbound_wait_limit(timeout_seconds: Option<u64>, agent_running: bool) -> Option<std::time::Duration> {
    match timeout_seconds {
        Some(0) => None,
        Some(s) => Some(std::time::Duration::from_secs(s)),
        None if agent_running => None,
        None => Some(std::time::Duration::from_secs(15 * 60)),
    }
}

/// How an outbound run's wait ended.
enum OutboundWaitEnd {
    /// The run is idle or done.
    Finished(OutboundRun),
    Failed(OutboundRun),
    NotFound,
    TimedOut(std::time::Duration),
    /// A stop signal arrived. Holds the exit code for it.
    Stopped(i32),
}

/// Poll an outbound run until it ends, the limit passes or `stop` resolves.
async fn poll_outbound_run(
    client: &BackendHttpClient,
    run_id: &str,
    kind: &str,
    json: bool,
    limit: Option<std::time::Duration>,
    stop: impl std::future::Future<Output = i32>,
) -> Result<OutboundWaitEnd> {
    let start = std::time::Instant::now();
    let mut last_phase: Option<String> = None;
    tokio::pin!(stop);

    loop {
        let elapsed = start.elapsed();
        if limit.is_some_and(|t| elapsed >= t) {
            return Ok(OutboundWaitEnd::TimedOut(elapsed));
        }

        let run = if kind == "proposal" {
            client.proposal_get(run_id).await?
        } else {
            client.export_get(run_id).await?
        };
        let Some(run) = run else {
            return Ok(OutboundWaitEnd::NotFound);
        };

        if !json {
            let phase_label = run.current_phase.clone().unwrap_or_else(|| run.status.clone());
            if last_phase.as_deref() != Some(phase_label.as_str()) {
                eprintln!("→ {phase_label}");
                last_phase = Some(phase_label);
            }
        }

        match run.status.as_str() {
            "idle" | "done" => return Ok(OutboundWaitEnd::Finished(run)),
            "failed" => return Ok(OutboundWaitEnd::Failed(run)),
            _ => {}
        }

        let sleep_for = if elapsed < std::time::Duration::from_secs(30) {
            std::time::Duration::from_millis(500)
        } else if elapsed < std::time::Duration::from_secs(5 * 60) {
            std::time::Duration::from_secs(1)
        } else {
            std::time::Duration::from_secs(2)
        };
        let sleep_for = match limit {
            Some(t) => sleep_for.min(t.saturating_sub(elapsed)),
            None => sleep_for,
        };
        tokio::select! {
            _ = tokio::time::sleep(sleep_for) => {}
            code = &mut stop => return Ok(OutboundWaitEnd::Stopped(code)),
        }
    }
}

/// Wait for an outbound run to end. Exit codes mirror the import taxonomy:
/// 0 = idle/done, 1 = failed, 3 = not found, 124 = timeout, and 130 for
/// Ctrl-C while the user's coding agent works on the run.
///
/// `agent` is the user's coding agent, running inside this process. Before
/// this process exits for any reason, the agent is stopped and the server is
/// told, so the run does not wait for an agent that is no longer there.
async fn outbound_wait_for_terminal(
    client: &BackendHttpClient,
    run_id: &str,
    kind: &str,
    json: bool,
    timeout_seconds: Option<u64>,
    agent: Option<coding_agent::RunningAgent>,
) -> Result<()> {
    let limit = outbound_wait_limit(timeout_seconds, agent.is_some());
    // Without an agent, Ctrl-C ends the process as usual: there is nothing
    // to stop.
    let has_agent = agent.is_some();
    let stop = async move {
        if has_agent {
            stop_signal().await
        } else {
            std::future::pending().await
        }
    };
    let end = poll_outbound_run(client, run_id, kind, json, limit, stop).await;
    let command = if kind == "proposal" { "statecraft propose" } else { "statecraft export" };
    if let Some(agent) = agent {
        let reason = match &end {
            Ok(OutboundWaitEnd::TimedOut(elapsed)) => format!(
                "`{command}` stopped waiting after {} seconds, so it stopped the coding agent.",
                elapsed.as_secs()
            ),
            Ok(OutboundWaitEnd::Stopped(_)) => format!("`{command}` was stopped, so it stopped the coding agent."),
            Ok(OutboundWaitEnd::Finished(_) | OutboundWaitEnd::Failed(_) | OutboundWaitEnd::NotFound) => {
                "The run ended.".to_string()
            }
            Err(e) => format!("`{command}` could not read the run, so it stopped the coding agent: {e:#}"),
        };
        if !json && !matches!(end, Ok(OutboundWaitEnd::Finished(_))) {
            eprintln!("→ stopping the coding agent");
        }
        agent.stop(reason).await;
    }
    match end? {
        OutboundWaitEnd::Finished(run) => {
            emit_outbound_status(&run, kind, json);
            Ok(())
        }
        OutboundWaitEnd::Failed(run) => {
            emit_outbound_status(&run, kind, json);
            std::process::exit(1);
        }
        OutboundWaitEnd::NotFound => {
            if json {
                println!("{}", serde_json::json!({ "runId": run_id, "error": "not_found" }));
            } else {
                eprintln!("→ run not found: {run_id}");
            }
            std::process::exit(3);
        }
        OutboundWaitEnd::TimedOut(elapsed) => {
            if json {
                println!("{}", serde_json::json!({ "runId": run_id, "error": "timeout" }));
            } else {
                eprintln!("→ timed out after {}s", elapsed.as_secs());
            }
            std::process::exit(124);
        }
        OutboundWaitEnd::Stopped(code) => {
            if json {
                println!("{}", serde_json::json!({ "runId": run_id, "error": "stopped" }));
            } else {
                eprintln!("→ stopped");
            }
            std::process::exit(code);
        }
    }
}

/// Printed by `tokens create` in Local mode. The token works, but only on
/// this computer, because Local mode's server listens on loopback.
const LOCAL_MODE_TOKEN_NOTE: &str = "Statecraft on this computer can only be reached from this computer. \
     CI on another machine cannot use this token.";

/// The note `tokens create` prints when the server runs in Local mode.
async fn local_mode_token_note(client: &BackendHttpClient) -> Result<Option<&'static str>> {
    Ok(client
        .local_single_user()
        .await?
        .then_some(LOCAL_MODE_TOKEN_NOTE))
}

async fn cmd_tokens_create(
    workspace_ref: &str,
    name: &str,
    scopes: &[String],
) -> Result<()> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }
    // De-dupe scopes client-side so `--scope bundle:publish --scope bundle:publish`
    // doesn't trip the server-side "no duplicates" guard. Clap already
    // restricted to the allowed value set via `value_parser`.
    let mut deduped: Vec<String> = Vec::new();
    for s in scopes {
        if !deduped.iter().any(|x| x == s) {
            deduped.push(s.clone());
        }
    }
    // `None` lets the server default to `['bundle:publish']` (back-compat
    // for existing CI scripts that pre-date the PR-review feature).
    let scopes_arg: Option<&[String]> = if deduped.is_empty() {
        None
    } else {
        Some(&deduped)
    };
    let client = signed_in_client()?;
    if let Some(note) = local_mode_token_note(&client).await? {
        eprintln!("{note}");
    }
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;
    let created = client
        .create_workspace_api_token(&ws.id, trimmed, scopes_arg, None)
        .await
        .context("workspaceApiTokens:create")?;
    let effective_scopes = if deduped.is_empty() {
        vec!["bundle:publish".to_string()]
    } else {
        deduped
    };
    println!();
    println!(
        "API token created for workspace '{}' ({}).",
        ws.name, ws.slug
    );
    println!("Scopes: {}", effective_scopes.join(", "));
    println!("Save this token NOW — it can't be shown again:");
    println!();
    println!("  {}", created.token);
    println!();
    println!("Token id: {}", created.token_id);
    let env_hint = if effective_scopes.iter().any(|s| s == "pr-review:run")
        && !effective_scopes.iter().any(|s| s == "bundle:publish")
    {
        "STATECRAFT_PR_REVIEW_TOKEN"
    } else {
        "STATECRAFT_TOKEN"
    };
    println!("Suggested env var: {}", env_hint);
    Ok(())
}

async fn cmd_tokens_list(workspace_ref: &str, json: bool) -> Result<()> {
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;
    let rows = client
        .list_workspace_api_tokens(&ws.id)
        .await
        .context("workspaceApiTokens:list")?;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0);
    if json {
        let out: Vec<serde_json::Value> = rows
            .iter()
            .map(|r| {
                serde_json::json!({
                    "id": r.id,
                    "name": r.name,
                    "scopes": r.scopes,
                    "lastUsedAt": r.last_used_at,
                    "expiresAt": r.expires_at,
                    "revokedAt": r.revoked_at,
                    "status": token_status(r.revoked_at, r.expires_at, now_ms),
                })
            })
            .collect();
        println!("{}", serde_json::Value::Array(out));
        return Ok(());
    }
    if rows.is_empty() {
        println!(
            "No API tokens for workspace '{}'. Create one with `statecraft tokens create --workspace {} --name <label>`.",
            ws.name, ws.slug
        );
        return Ok(());
    }
    println!(
        "{:<32} {:<24} {:<32} {:<20} STATUS",
        "ID", "NAME", "SCOPES", "LAST USED",
    );
    for r in rows {
        let status = if let Some(rev) = r.revoked_at {
            format!("revoked ({})", relative_time(rev, now_ms))
        } else if r.expires_at.map(|e| e < now_ms).unwrap_or(false) {
            "expired".to_string()
        } else {
            "active".to_string()
        };
        let last_used = match r.last_used_at {
            Some(ts) => relative_time(ts, now_ms),
            None => "never".to_string(),
        };
        let scopes = if r.scopes.is_empty() {
            "(none)".to_string()
        } else {
            r.scopes.join(",")
        };
        println!(
            "{:<32} {:<24} {:<32} {:<20} {}",
            r.id, r.name, scopes, last_used, status
        );
    }
    Ok(())
}

/// A token's state for `tokens list --json`: `revoked`, `expired` or `active`.
fn token_status(revoked_at: Option<f64>, expires_at: Option<f64>, now_ms: f64) -> &'static str {
    if revoked_at.is_some() {
        "revoked"
    } else if expires_at.map(|e| e < now_ms).unwrap_or(false) {
        "expired"
    } else {
        "active"
    }
}

async fn cmd_tokens_revoke(workspace_ref: &str, token_ref: &str, yes: bool) -> Result<()> {
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;
    let rows = client.list_workspace_api_tokens(&ws.id).await?;
    let row = rows
        .iter()
        .find(|r| r.id == token_ref || r.name == token_ref)
        .ok_or_else(|| {
            let names = rows
                .iter()
                .filter(|r| r.revoked_at.is_none())
                .map(|r| r.name.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            if names.is_empty() {
                anyhow::anyhow!("No matching token. Workspace '{}' has no active tokens.", ws.slug)
            } else {
                anyhow::anyhow!(
                    "Token '{token_ref}' not found in workspace '{}'. Active: {names}",
                    ws.slug
                )
            }
        })?;
    if row.revoked_at.is_some() {
        println!("Token '{}' is already revoked.", row.name);
        return Ok(());
    }
    if !confirm_destructive(
        &format!("Revoke token '{}' in workspace '{}'?", row.name, ws.slug),
        yes,
    )? {
        println!("Aborted.");
        return Ok(());
    }
    client.revoke_workspace_api_token(&row.id).await?;
    println!("Revoked token '{}'.", row.name);
    Ok(())
}

fn relative_time(ts_ms: f64, now_ms: f64) -> String {
    let delta = (now_ms - ts_ms).max(0.0);
    let secs = (delta / 1000.0) as u64;
    if secs < 60 {
        format!("{secs}s ago")
    } else if secs < 3600 {
        format!("{}m ago", secs / 60)
    } else if secs < 86400 {
        format!("{}h ago", secs / 3600)
    } else {
        format!("{}d ago", secs / 86400)
    }
}

/// Interactive y/N prompt for destructive operations. `--yes` short-circuits
/// the prompt; otherwise the user must type `y`/`yes` (case-insensitive).
/// Returns `Ok(true)` if confirmed, `Ok(false)` if declined.
///
/// Off-TTY (or with `--non-interactive`) and no `--yes`, returns a
/// helpful error rather than hanging on stdin — scripts must opt in to
/// destructive actions explicitly.
fn confirm_destructive(prompt: &str, yes_flag: bool) -> Result<bool> {
    if yes_flag {
        return Ok(true);
    }
    if !can_prompt() {
        anyhow::bail!(
            "Refusing to delete without confirmation in non-interactive mode. \
             Pass --yes to confirm."
        );
    }
    use dialoguer::{theme::ColorfulTheme, Confirm};
    let confirmed = Confirm::with_theme(&ColorfulTheme::default())
        .with_prompt(prompt)
        .default(false)
        .interact()
        .context("reading confirmation")?;
    Ok(confirmed)
}



// ---------------------------------------------------------------------------
// statecraft local
// ---------------------------------------------------------------------------

async fn cmd_local_stack_start(bundle: Option<PathBuf>, no_open: bool, port: Option<u16>) -> Result<()> {
    use statecraft_sync_core::local_stack;
    let opts = local_stack::StartOptions {
        bundle,
        editor_port: port,
        canvas_port: port.map(|p| p + 1),
        backend_port: None,
        // Folder sync runs as a child of the stack, so the sync folder works
        // with no desktop app.
        sync: true,
    };
    let (mut child, ready) = local_stack::start(&opts, std::process::Stdio::inherit()).await?;
    let editor = ready.editor_url.clone().unwrap_or_default();
    // The stack runs as this process's child and stops when this process
    // exits. A failed sign-in must not end this process, or it takes a
    // working stack down with it. Every later `statecraft` command signs in
    // to a running stack by itself, so a warning is enough.
    let adopted = local_stack::adopt(&ready).await;
    // The launcher has already printed the address on stderr.
    println!("{}", start_message(&editor, adopted.as_ref().err()));
    mention_old_live_files();
    println!();
    println!("Next, import your components:");
    println!("  1. Run `statecraft mcp install` to connect Claude Code, Codex or Cursor.");
    println!("  2. Open your component repository in that agent.");
    println!("  3. Ask it: \"Import this repo's components into Statecraft\"");
    if !no_open {
        let _ = std::process::Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" })
            .arg(&editor)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
    }
    // The launcher exits straight away when a stack was already running, and
    // that is success: there is nothing left to wait for.
    if child.try_wait()?.is_some() {
        return Ok(());
    }
    println!("Press Ctrl-C to stop.");
    // Ctrl-C reaches the launcher too (same process group), and it stops its
    // children. Waiting here keeps this command in the foreground until then.
    let status = child.wait().await?;
    if !status.success() {
        bail!("local Statecraft stopped ({status})");
    }
    Ok(())
}

/// What `statecraft local start` prints once the stack is ready.
/// `sign_in_error` is set when this command could not sign in to the stack.
fn start_message(editor: &str, sign_in_error: Option<&anyhow::Error>) -> String {
    match sign_in_error {
        None => format!("Statecraft is running at {editor}. The statecraft command now uses it."),
        Some(err) => format!(
            "Statecraft is running at {editor}. The statecraft command could not sign in to it: {err:#}. \
             It will try again the next time you run a statecraft command."
        ),
    }
}

fn cmd_local_stack_stop() -> Result<()> {
    use statecraft_sync_core::local_stack::{stop_and_wait, Stopped, STOP_WAIT};
    match stop_and_wait(STOP_WAIT)? {
        Stopped::NotRunning => println!("Local Statecraft is not running."),
        Stopped::Stopped => println!("Local Statecraft has stopped."),
        Stopped::StillStopping { pid } => bail!(
            "Local Statecraft is still stopping after {} seconds (process {pid}). Run `statecraft local status` \
             to check, then start it again once it says it is not running.",
            STOP_WAIT.as_secs()
        ),
    }
    Ok(())
}

fn cmd_local_stack_status(json: bool) -> Result<()> {
    let running = statecraft_sync_core::local_stack::running();
    if json {
        let body = match &running {
            Some((pid, r)) => serde_json::json!({
                "running": true,
                "pid": pid,
                "editorUrl": r.editor_url,
                "backendUrl": r.backend_url,
                "version": r.version,
            }),
            None => serde_json::json!({ "running": false }),
        };
        println!("{}", serde_json::to_string_pretty(&body)?);
        return Ok(());
    }
    match running {
        Some((_, r)) => println!(
            "Running at {}",
            r.editor_url.as_deref().unwrap_or(&r.backend_url)
        ),
        None => {
            println!("Not running. Start it with `statecraft local start`.");
            std::process::exit(1);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;

async fn cmd_design_system_serve(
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

const LOCAL_MODE_UPDATE_REFUSAL: &str = "Local mode does not update design systems from a repository. \
Add the folder on this computer instead, with `statecraft design-system add <folder>`.";

async fn cmd_design_system_update(ds_ref: &str, wait: bool) -> Result<()> {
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
