
use anyhow::{Context, Result};
use clap::ValueEnum;
use statecraft_sync_core::backend_client::{
    BackendHttpClient, OutboundRun, ProjectSummary,
};
use statecraft_sync_core::local_agent_run::LocalAgentTaskKind;

use super::*;
use crate::coding_agent;

// ── Outbound agents (issue #208 propose / #186 export) ──────────────────────

/// The project `propose` and `export` act on: the positional
/// `workspace/project`, or the older `--project` with `--workspace`, which is
/// hidden from help and keeps working.
pub(crate) enum ProjectArg {
    Ref(String),
    Flags { project: String, workspace: String },
}

impl ProjectArg {
    /// Clap makes sure one form is present, so the fallback is unreachable.
    pub(crate) fn new(project_ref: Option<String>, project: Option<String>, workspace: Option<String>) -> Self {
        match (project_ref, project, workspace) {
            (Some(r), _, _) => Self::Ref(r),
            (None, Some(project), Some(workspace)) => Self::Flags { project, workspace },
            (None, project, _) => Self::Ref(project.unwrap_or_default()),
        }
    }

    pub(crate) async fn resolve(&self, client: &BackendHttpClient) -> Result<ProjectSummary> {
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
pub(crate) async fn resolve_project_in_workspace(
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
pub(crate) enum ExportAs {
    /// The states in 1 route (a page).
    #[value(alias = "feature")]
    Route,
    /// 1 state as a new component file.
    #[value(alias = "single")]
    File,
}

impl ExportAs {
    pub(crate) fn server_unit(self) -> &'static str {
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
pub(crate) fn export_server_unit(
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
pub(crate) fn export_repo<'a>(repo: Option<&'a str>, design_system_source: Option<&str>) -> Result<&'a str> {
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
pub(crate) fn proposal_state(states: &[String], unit: Option<&str>) -> Result<Option<String>> {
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
pub(crate) async fn resolve_state_ids(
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
pub(crate) async fn handoff_agent(
    client: &BackendHttpClient,
    wanted: Option<&str>,
) -> Result<Option<(String, String)>> {
    coding_agent::agent_for_run(client, wanted, coding_agent::pick_agent).await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn cmd_propose(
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
pub(crate) const COMPONENT_HANDOFF_PENDING_NOTE: &str = "The pending edit stays until the change is published \
     with `design-system publish --manifest statecraft.yaml --clear-pending-edits`, or you run `component revert`.";

#[allow(clippy::too_many_arguments)]
pub(crate) async fn cmd_export(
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

pub(crate) fn emit_outbound_status(run: &OutboundRun, kind: &str, json: bool) {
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
pub(crate) fn outbound_wait_limit(timeout_seconds: Option<u64>, agent_running: bool) -> Option<std::time::Duration> {
    match timeout_seconds {
        Some(0) => None,
        Some(s) => Some(std::time::Duration::from_secs(s)),
        None if agent_running => None,
        None => Some(std::time::Duration::from_secs(15 * 60)),
    }
}

/// How an outbound run's wait ended.
pub(crate) enum OutboundWaitEnd {
    /// The run is idle or done.
    Finished(OutboundRun),
    Failed(OutboundRun),
    NotFound,
    TimedOut(std::time::Duration),
    /// A stop signal arrived. Holds the exit code for it.
    Stopped(i32),
}

/// Poll an outbound run until it ends, the limit passes or `stop` resolves.
pub(crate) async fn poll_outbound_run(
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
pub(crate) async fn outbound_wait_for_terminal(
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

