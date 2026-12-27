use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use statecraft_sync_core::backend_client::BackendHttpClient;
use statecraft_sync_core::live_source::manual_trigger;

use super::*;

/// Canonicalize a folder a page chose, and refuse one too broad to be a
/// project (the same rule as the desktop app's picker).
pub(crate) fn resolve_servable_folder(folder: &Path) -> Result<PathBuf> {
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
pub(crate) async fn cmd_local_serve_folder(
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

pub(crate) fn cmd_local_bind_folder(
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

pub(crate) fn cmd_local_resolve_folder(design_system_id: &str) -> Result<()> {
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
pub(crate) fn planned_file_is_new(root: &Path, f: &statecraft_sync_core::folder_apply::PlannedFile) -> bool {
    f.create || std::fs::symlink_metadata(root.join(&f.rel)).is_err()
}

/// "1 changed file, 2 new files", as the approval screen counts them.
pub(crate) fn apply_confirm_summary(new: usize, changed: usize) -> String {
    let plural = |n: usize| if n == 1 { "" } else { "s" };
    format!("{changed} changed file{}, {new} new file{}", plural(changed), plural(new))
}

/// The `confirm {…}` frame `statecraft local apply-folder` prints before it
/// writes. `newFiles` lists the new files again, so the prompt can mark them.
pub(crate) fn apply_confirm_frame(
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
pub(crate) fn apply_confirm_text(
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
pub(crate) async fn cmd_local_apply_folder(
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

pub(crate) fn build_local_machine_status_json() -> serde_json::Value {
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

pub(crate) fn signal_running_sync_daemon() {
    use statecraft_sync_core::daemon_status;
    if let Some(status) = daemon_status::read().filter(|s| daemon_status::pid_alive(s.pid)) {
        let _ = daemon_status::signal_sync_now(status.pid);
    }
}

pub(crate) fn cmd_local_machine_status() -> Result<()> {
    println!("{}", serde_json::to_string(&build_local_machine_status_json())?);
    Ok(())
}

pub(crate) fn cmd_local_set_sync_folder(raw: PathBuf) -> Result<()> {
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

pub(crate) fn cmd_local_sync_now() -> Result<()> {
    signal_running_sync_daemon();
    println!("{}", serde_json::to_string(&build_local_machine_status_json())?);
    Ok(())
}


pub(crate) fn manifest_install_json(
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

pub(crate) fn cmd_local_live_list() -> Result<()> {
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

pub(crate) async fn cmd_local_live_register(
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

pub(crate) fn cmd_local_live_build(workspace_id: &str, slug: &str) -> Result<()> {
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
pub(crate) enum SetupTarget {
    /// A design system registered on this computer.
    Registered { workspace: String, slug: String },
    /// A folder import that is not registered yet, with the manifest it
    /// built with.
    Import { manifest: PathBuf, repo_root: PathBuf },
}

pub(crate) async fn cmd_local_run_setup_command(target: &SetupTarget, command: &str, cwd: &Path) -> Result<()> {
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

pub(crate) async fn clear_personal_dev_server_when_no_daemon(workspace_id: &str, slug: &str) {
    if statecraft_sync_core::sync_lock::current_holder().is_some() {
        return;
    }
    let Ok(client) = signed_in_client() else { return };
    if let Ok(Some(meta)) = client.get_design_system_meta_by_slug(workspace_id, slug).await {
        let _ = client.set_dev_server(&meta.id, None).await;
    }
}

pub(crate) async fn cmd_local_live_unregister(workspace_id: &str, slug: &str) -> Result<()> {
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

pub(crate) async fn cmd_local_change_request_cli(host: &str) -> Result<()> {
    use statecraft_sync_core::change_request_cli::{check, ChangeRequestHost};
    let host = ChangeRequestHost::parse(host)
        .ok_or_else(|| anyhow::anyhow!("Expected --host github or --host gitlab"))?;
    println!("{}", serde_json::to_string(&check(host).await)?);
    Ok(())
}

pub(crate) fn cmd_local_manifest_slug(manifest: &Path) -> Result<()> {
    let slug = statecraft_sync_core::live_source::manifest::read_slug(manifest)?;
    println!("{}", serde_json::json!({ "slug": slug }));
    Ok(())
}

pub(crate) fn cmd_local_check_open_path(raw: &Path) -> Result<()> {
    let checked = statecraft_sync_core::open_path::check_open_path(raw)?;
    let out = serde_json::json!({
        "path": checked.path.display().to_string(),
        "isDir": checked.is_dir,
    });
    println!("{}", serde_json::to_string(&out)?);
    Ok(())
}

pub(crate) async fn cmd_local_run_agent(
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
    // input, one command per line (`approve`, `approve-overwrite`, `decline`,
    // or `diff <reqId> <json-rel>`). The editor's server relays it. When
    // standard input closes, the changes are declined, so a run with nobody to
    // answer never writes to the folder.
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
                        let trimmed = line.trim();
                        if let Some(rest) = trimmed.strip_prefix("diff ") {
                            if let Some((req_id, rel_json)) = rest.split_once(' ') {
                                let valid_req = !req_id.is_empty()
                                    && req_id.len() <= 64
                                    && req_id
                                        .chars()
                                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
                                if valid_req {
                                    let payload = match serde_json::from_str::<String>(rel_json) {
                                        Ok(rel) => match handle.read_writeback_diff(&rel) {
                                            Ok(diff) => serde_json::json!({ "ok": true, "diff": diff }),
                                            Err(err) => serde_json::json!({ "ok": false, "error": format!("{err:#}") }),
                                        },
                                        Err(err) => serde_json::json!({ "ok": false, "error": format!("Invalid diff path: {err}") }),
                                    };
                                    if let Ok(encoded) = serde_json::to_string(&payload) {
                                        // Lock stdout per complete line so `diff` and `snapshot` frames never interleave.
                                        let mut out = std::io::stdout().lock();
                                        let _ = writeln!(out, "diff {req_id} {encoded}");
                                        let _ = out.flush();
                                    }
                                }
                            }
                            continue;
                        }
                        if let Some(decision) = WriteBackDecision::parse_line(trimmed) {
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


// ---------------------------------------------------------------------------
// statecraft local
// ---------------------------------------------------------------------------

pub(crate) async fn cmd_local_stack_start(bundle: Option<PathBuf>, no_open: bool, port: Option<u16>) -> Result<()> {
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
pub(crate) fn start_message(editor: &str, sign_in_error: Option<&anyhow::Error>) -> String {
    match sign_in_error {
        None => format!("Statecraft is running at {editor}. The statecraft command now uses it."),
        Some(err) => format!(
            "Statecraft is running at {editor}. The statecraft command could not sign in to it: {err:#}. \
             It will try again the next time you run a statecraft command."
        ),
    }
}

pub(crate) fn cmd_local_stack_stop() -> Result<()> {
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

pub(crate) fn cmd_local_stack_status(json: bool) -> Result<()> {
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

