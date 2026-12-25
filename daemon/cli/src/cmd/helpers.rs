
use anyhow::{Context, Result};
use statecraft_sync_core::auth;
use statecraft_sync_core::backend_client::{
    BackendHttpClient, DesignSystemRow, ProjectSummary, WorkspaceSummary,
};
use statecraft_sync_core::live_source::registry;

use super::*;
use crate::cli::*;

pub(crate) fn rprompt(msg: &str) -> Result<String> {
    use std::io::{self, Write};
    print!("{msg}");
    io::stdout().flush().ok();
    let mut buf = String::new();
    io::stdin().read_line(&mut buf).context("stdin")?;
    Ok(buf.trim().to_string())
}


/// Auth-wrapped Backend client bootstrap. Lifts the same boilerplate that
/// `cmd_sync` does so the new subcommands aren't forced to duplicate it.
pub(crate) fn signed_in_client() -> Result<BackendHttpClient> {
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


/// The error for a user who belongs to no workspace.
pub(crate) const NO_WORKSPACE_MESSAGE: &str =
    "You are not in a workspace yet. Create one with `statecraft workspace create --name <name>`.";

/// Find the workspace the user named, as a slug or ID.
pub(crate) fn find_workspace<'a>(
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

pub(crate) fn workspace_slugs(workspaces: &[WorkspaceSummary]) -> String {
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
pub(crate) fn default_workspace<'a>(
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
pub(crate) fn choose_workspace<'a>(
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
pub(crate) async fn resolve_workspace_for_create(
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
pub(crate) async fn resolve_workspace_with_slug(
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
pub(crate) async fn resolve_workspace_summary(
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
pub(crate) async fn resolve_design_system_row(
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
pub(crate) async fn resolve_workspace_and_design_system(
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
pub(crate) fn workspace_for_design_system<'a>(workspace: Option<&'a str>, design_system: &'a str) -> Option<&'a str> {
    match workspace.map(str::trim).filter(|w| !w.is_empty()) {
        Some(w) => Some(w),
        None => match parse_workspace_ref(design_system) {
            WorkspaceRef::Full { workspace, .. } => Some(workspace),
            WorkspaceRef::Bare(_) => None,
        },
    }
}

pub(crate) const ADD_DESIGN_SYSTEM_FIRST: &str =
    "Add a design system first: `statecraft design-system add <folder>`.";

/// The error for `project create` without `--design-system`. The project
/// keeps its design system for good, so the CLI never picks one.
pub(crate) fn missing_design_system_message(rows: &[DesignSystemRow]) -> String {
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
pub(crate) async fn resolve_project_summary(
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
pub(crate) enum WorkspaceRef<'a> {
    /// `workspace/name`.
    Full { workspace: &'a str, name: &'a str },
    /// A name or an ID, with no workspace.
    Bare(&'a str),
}

pub(crate) fn parse_workspace_ref(input: &str) -> WorkspaceRef<'_> {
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
pub(crate) fn sole_workspace(workspaces: &[WorkspaceSummary]) -> Option<&WorkspaceSummary> {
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
pub(crate) fn bare_name_error(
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
pub(crate) async fn resolve_live_ref(r: LiveDesignSystemRef) -> Result<(Option<String>, String)> {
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
pub(crate) async fn resolve_live_ref_online(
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
pub(crate) async fn resolve_bare_live_name(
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
pub(crate) fn live_bare_name_offline(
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
pub(crate) fn validate_repo_spec(repo: &str, host: Option<&str>) -> Result<()> {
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
pub(crate) fn validate_host(host: Option<&str>) -> Result<()> {
    let Some(h) = host else { return Ok(()) };
    let opts = statecraft_sync_core::git_address::GitHostOptions { allow_private: true, allow_ssh: true };
    statecraft_sync_core::git_address::check_git_host(h, opts).map_err(|e| anyhow::anyhow!("--host {h:?}: {e}"))
}

/// Trim + bound-check the optional `--message` brief on `propose`/`export`.
/// Mirrors the Backend-side cap (brief-too-long at 4000 chars) so bad input
/// fails here with a friendly message instead of a server validation error.
pub(crate) fn validate_outbound_message(message: Option<&str>) -> Result<Option<&str>> {
    match message.map(str::trim) {
        None | Some("") => Ok(None),
        Some(m) if m.chars().count() > 4_000 => {
            anyhow::bail!("--message must be 4000 characters or fewer")
        }
        Some(m) => Ok(Some(m)),
    }
}

pub(crate) fn is_valid_repo_segment(seg: &str) -> bool {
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


pub(crate) fn relative_time(ts_ms: f64, now_ms: f64) -> String {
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
pub(crate) fn confirm_destructive(prompt: &str, yes_flag: bool) -> Result<bool> {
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



