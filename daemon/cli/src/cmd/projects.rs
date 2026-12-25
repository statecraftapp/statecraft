use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use statecraft_sync_core::backend_client::{
    BackendHttpClient, ProjectSummary, StateRenderStatusRow,
};
use statecraft_sync_core::session;
use statecraft_sync_core::state_status::StateLabel;
use statecraft_sync_core::sync_engine::SyncEngine;

use super::*;
use crate::cli::*;
use crate::{friendly_auth_error, wait};

/// JSON body for a freshly-created project. Mirrors what the editor writes
/// when the user creates a project from the Home screen — one empty
/// `Initial State` frame, no transitions, no snapshots.
pub(crate) fn empty_project_body() -> String {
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

pub(crate) async fn cmd_project_create(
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

pub(crate) async fn cmd_project_import(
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

pub(crate) fn framework_name(framework: &str) -> &'static str {
    if framework == "vue" { "Vue" } else { "React" }
}

/// Give a project its folder now, under the same rules as sync.
pub(crate) async fn link_new_project(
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

pub(crate) async fn cmd_project_list(workspace_ref: Option<&str>, json: bool) -> Result<()> {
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

pub(crate) async fn cmd_project_update(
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

pub(crate) async fn cmd_project_rm(project_ref: &str, yes: bool) -> Result<()> {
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
pub(crate) struct TrashRow {
    pub(crate) id: String,
    pub(crate) workspace_id: String,
    pub(crate) workspace_slug: String,
    pub(crate) name: String,
    /// Set for a component edit: the slug of the design system it changes,
    /// or its ID when the slug cannot be read.
    pub(crate) design_system: Option<String>,
    pub(crate) trashed_at: f64,
    pub(crate) trashed_by: Option<String>,
}

impl TrashRow {
    pub(crate) fn kind(&self) -> &'static str {
        if self.design_system.is_some() { "component_edit" } else { "project" }
    }

    pub(crate) fn kind_text(&self) -> String {
        match &self.design_system {
            Some(ds) => format!("Component edit ({ds})"),
            None => "Project".to_string(),
        }
    }
}

/// Everything in Trash in the given workspace, or in all of the user's
/// workspaces.
pub(crate) async fn load_trash_rows(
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
pub(crate) fn trash_json(rows: &[TrashRow]) -> serde_json::Value {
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
pub(crate) fn trash_table(rows: &[TrashRow], now_ms: f64) -> String {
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

pub(crate) async fn cmd_project_trash(workspace_ref: Option<&str>, json: bool) -> Result<()> {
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
pub(crate) enum TrashMatch {
    One(TrashRow),
    Many(Vec<TrashRow>),
    None,
}

/// Find `hint` in Trash. It can be an ID, `workspace/project` or a name.
/// Trash keeps the name, not the slug, so a project matches by its name or
/// by the slug made from its name.
pub(crate) fn match_trash(rows: &[TrashRow], hint: &str) -> TrashMatch {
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

pub(crate) async fn cmd_project_restore(hint: &str) -> Result<()> {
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
pub(crate) enum ErrorsExit {
    Clean,
    HasErrors,
    /// Not signed in, the server cannot be reached, or another failure that
    /// stops the command from reading the errors.
    CannotCheck,
    NotFound,
    TimedOut,
}

impl ErrorsExit {
    pub(crate) fn code(self) -> i32 {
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
pub(crate) const PROJECT_CHECK_UNAVAILABLE: i32 = 2;

/// The exit code for a command that failed before it could give its answer,
/// for example because the user is not signed in or the server cannot be
/// reached. `None` for commands that do not document their exit codes, which
/// exit 1.
///
/// The commands listed here use 1 for an answer, such as "a state has an
/// error" or "the build failed". A sign-in failure that also exited 1 would
/// look like that answer to a script.
pub(crate) fn exit_code_when_command_fails(command: &Cmd) -> Option<i32> {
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
pub(crate) fn project_not_found_record(project_ref: &str, reason: &str) -> serde_json::Value {
    serde_json::json!({
        "project": project_ref,
        "outcome": "not_found",
        "reason": reason,
    })
}

/// The `--json` record for `project errors` and `project check` when they
/// cannot read from the server.
pub(crate) fn project_unavailable_record(project_ref: &str, reason: &str) -> serde_json::Value {
    serde_json::json!({
        "project": project_ref,
        "outcome": "unavailable",
        "reason": reason,
    })
}

/// Print why the command cannot run and exit 2. With `--json`, the reason is
/// in a record on stdout.
pub(crate) fn exit_unavailable(project_ref: &str, reason: &str, json: bool) -> ! {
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
pub(crate) fn signed_in_client_or_exit(project_ref: &str, json: bool) -> BackendHttpClient {
    match signed_in_client() {
        Ok(client) => client,
        Err(err) => exit_unavailable(project_ref, &format!("{err:#}"), json),
    }
}

/// Find the project, or say it was not found and exit 3. `project errors` and
/// `project check` both document 3 for a missing project, and a plain error
/// would exit 1, which they use for "a state has an error".
pub(crate) async fn resolve_project_or_exit(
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
pub(crate) fn synced_project_folder(project: &ProjectSummary) -> Option<PathBuf> {
    let folder = statecraft_sync_core::settings::load_sync_folder()?;
    // Folders are linked to projects by ID, so the folder name can differ
    // from the slug.
    let path = statecraft_sync_core::folder_links::find_project_folder(&folder, &project.id)?;
    path.exists().then_some(path)
}

/// The project's state names, from `_order.json` in the sync folder or, when
/// the project is not synced, from the server. `None` when neither can be
/// read, in which case states are shown by ID.
pub(crate) async fn load_state_labels(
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
pub(crate) enum StateChoice {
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
pub(crate) async fn choose_state(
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
pub(crate) fn ambiguous_state_text(wanted: &str, matches: &[StateLabel]) -> String {
    let refs: Vec<&StateLabel> = matches.iter().collect();
    statecraft_sync_core::state_status::ambiguous_state_message(wanted, &refs)
}

pub(crate) fn row_has_error(row: &StateRenderStatusRow) -> bool {
    row.parse_error.is_some() || row.runtime_error.is_some()
}

/// The stored rows that carry an error, for 1 state ID or for every state.
pub(crate) fn rows_with_errors(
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
pub(crate) fn stored_errors_exit(failing: &[StateRenderStatusRow]) -> ErrorsExit {
    if failing.is_empty() {
        ErrorsExit::Clean
    } else {
        ErrorsExit::HasErrors
    }
}

/// How to name a state to a person: its name when known, else its ID.
pub(crate) fn state_label_text(state_id: &str, labels: Option<&[StateLabel]>) -> String {
    match labels.and_then(|l| l.iter().find(|l| l.id == state_id)) {
        Some(l) => format!("\"{}\"", l.display()),
        None => format!("State with ID {state_id}"),
    }
}

/// Where a stored error came from, as a sentence opening.
pub(crate) fn stored_error_source(source: Option<&str>) -> &'static str {
    match source {
        Some("daemon") => "Found by sync when the state was saved",
        Some("agent") => "Found when an agent built the state",
        _ => "Seen in a browser",
    }
}

/// Stored errors as text, 1 block per state.
pub(crate) fn stored_errors_text(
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

pub(crate) fn stored_error_json(row: &StateRenderStatusRow, labels: Option<&[StateLabel]>) -> serde_json::Value {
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

pub(crate) fn stored_errors_json(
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
pub(crate) fn project_errors_record(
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
pub(crate) async fn cmd_project_errors(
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
pub(crate) const PROJECT_CHECK_NODE_ONLY: &str = "This check renders in Node, not a browser. It does not \
     show effects, layout, or a bundle that a browser cannot load, such as one that imports a \
     Node built-in module like `node:http`.";

/// The `project check --json` record. `renderedIn` and `note` say the render
/// ran in Node, so a reader does not take `ok` as proof the canvas renders.
/// `storedErrors` holds the errors `project errors` shows, or null when they
/// could not be read.
pub(crate) fn project_check_record(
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
pub(crate) fn project_check_unavailable_record(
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
pub(crate) fn project_check_stored_text(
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
pub(crate) async fn cmd_project_check(project_ref: &str, json: bool) -> Result<()> {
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
pub(crate) async fn resolve_project_design_system_slug(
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
pub(crate) async fn cmd_project_resync(project_ref: &str, json: bool) -> Result<()> {
    let mut project_id = None;
    let result = project_resync(project_ref, json, &mut project_id).await;
    if let (true, Err(err)) = (json, &result) {
        println!("{}", project_resync_failed_record(project_ref, project_id.as_deref(), err));
    }
    result
}

/// The `project resync --json` record when the resync failed. `project_id` is
/// `None` when the project could not be found.
pub(crate) fn project_resync_failed_record(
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

pub(crate) async fn project_resync(project_ref: &str, json: bool, project_id: &mut Option<String>) -> Result<()> {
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

