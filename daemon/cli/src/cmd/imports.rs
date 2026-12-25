use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use statecraft_sync_core::backend_client::{
    AgentImportSource, BackendHttpClient, DesignSystemImportRun,
    DsImportProposedComponent, JourneyImportRun,
};
use statecraft_sync_core::local_agent_run::LocalAgentTaskKind;

use super::*;
use crate::coding_agent;

#[allow(clippy::too_many_arguments)]
pub(crate) async fn cmd_journey_import(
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
pub(crate) enum JourneyPick {
    All,
    Ids(Vec<String>),
}

/// Read the `--pick` values: `all`, or journey IDs separated by commas.
pub(crate) fn parse_journey_pick(values: &[String]) -> Result<JourneyPick> {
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
pub(crate) const SURVEY_FOLDER_NEEDS_LOCAL_MODE: &str = "`journey survey --folder` only works in Local mode. \
On a team server, each journey you pick builds as a separate run, and each run needs this command \
to send it the folder. Survey a repository instead, or build 1 journey with \
`statecraft journey import --folder <path> --wait`.";

/// Refuse `journey survey --folder` unless the server runs in Local mode.
pub(crate) async fn check_survey_folder_allowed(client: &BackendHttpClient) -> Result<()> {
    if !client.local_single_user().await? {
        anyhow::bail!("{SURVEY_FOLDER_NEEDS_LOCAL_MODE}");
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn cmd_journey_survey(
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

pub(crate) async fn cmd_journey_pick(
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
pub(crate) const NO_KEY: &str = "Statecraft has no Anthropic key";
pub(crate) const SURVEY_USES_AGENT: &str = "the run uses your coding agent in place of an Anthropic key";

/// Choose the coding agent and create a journey run. The run is handed to
/// the agent only when Statecraft has no Anthropic key. Returns the run ID
/// and the agent's ID and name.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn create_journey_run(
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
pub(crate) fn agent_for_journey_run(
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
pub(crate) fn start_journey_agent(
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
pub(crate) fn emit_journey_picked(parent_run_id: &str, child_run_ids: &[String], json: bool) {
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

pub(crate) async fn cmd_journey_refine(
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

pub(crate) async fn cmd_journey_status(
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
pub(crate) fn emit_journey_status(run: &JourneyImportRun, json: bool) {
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
pub(crate) fn journey_run_ended(status: &str) -> bool {
    matches!(status, "idle" | "done" | "awaiting_pick" | "failed")
}

/// How the wait for journey runs ended.
pub(crate) enum JourneyWaitEnd {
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
pub(crate) async fn poll_journey_runs(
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
pub(crate) fn journey_wait_error(run_ids: &[String], error: &str) -> serde_json::Value {
    match run_ids {
        [one] => serde_json::json!({ "runId": one, "error": error }),
        many => serde_json::json!({ "runIds": many, "error": error }),
    }
}

/// Why this command stopped the coding agent, as the run page shows it.
pub(crate) fn journey_agent_stop_reason(end: &Result<JourneyWaitEnd>, command: &str) -> String {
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
pub(crate) async fn wait_journey_runs(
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
pub(crate) async fn journey_wait(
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
pub(crate) enum DsImportGoal {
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
pub(crate) async fn start_folder_serve(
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
pub(crate) fn resolve_import_folder(folder: &Path) -> Result<(PathBuf, String)> {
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
pub(crate) async fn cmd_ds_import_start(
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

pub(crate) async fn cmd_ds_import_status(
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

pub(crate) async fn cmd_ds_import_accept(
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
pub(crate) fn check_manifest_target(path: &Path, force: bool) -> Result<()> {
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
pub(crate) fn manifest_with_slug(yaml: &str, slug: &str) -> String {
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

pub(crate) async fn cmd_ds_import_refine(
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

pub(crate) async fn cmd_ds_import_cancel(run_id: &str, json: bool) -> Result<()> {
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
pub(crate) async fn ds_import_require_run(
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
pub(crate) async fn ds_import_publish_and_wait(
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
pub(crate) async fn ds_import_wait_for_terminal(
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
pub(crate) fn emit_ds_import_status(run: &DesignSystemImportRun, json: bool) {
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

