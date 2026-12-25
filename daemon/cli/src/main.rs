//! statecraft — Rust CLI for the local sync daemon + importer.
//!
//! Usage:
//!   statecraft login [<server>] [--email <address>]
//!   statecraft logout
//!   statecraft sync <folder>
//!   statecraft workspace     create|list|rename|rm ...
//!   statecraft project       create|list|update|rm ...
//!   statecraft design-system add|create|list|rebuild|status|stop-building|publish|rename|rm ...


mod mcp_local;
mod coding_agent;
mod pr_review;

use anyhow::Result;
use clap::{CommandFactory, FromArgMatches};

use statecraft_sync_core::auth;

mod browser_login;
mod wait;

mod cli;
use cli::*;

mod cmd;
use cmd::*;

/// `STATECRAFT_TOKEN`, captured and removed from the environment at start.
pub(crate) static ENV_TOKEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// `STATECRAFT_LOCAL_SIGNIN_SECRET` and `STATECRAFT_BACKEND_URL`, which the
/// local stack hands `sync --local`. Captured and removed at start, like
/// `STATECRAFT_TOKEN`, so the design-system builds sync runs never see them.
pub(crate) static ENV_LOCAL_SIGNIN_SECRET: std::sync::OnceLock<String> = std::sync::OnceLock::new();
pub(crate) static ENV_LOCAL_BACKEND_URL: std::sync::OnceLock<String> = std::sync::OnceLock::new();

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
pub(crate) async fn ensure_cli_session(command: &Cmd) {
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
pub(crate) fn friendly_auth_error(err: anyhow::Error) -> anyhow::Error {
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


#[cfg(test)]
mod tests;
