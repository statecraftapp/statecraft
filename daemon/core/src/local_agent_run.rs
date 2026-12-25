//! In-app local coding-agent runner for design-system import, journey import,
//! handoff (plans and local repository code), component editing, and editor chat
//! without manual prompt copy/paste or an extra `ANTHROPIC_API_KEY`.
//!
//! - CLI agents (`claude-code`, `codex`) run headlessly as child processes inside
//!   the chosen repository folder (or an isolated scratch directory for canvas-only
//!   tasks), using the developer's existing CLI login and confined to the tools
//!   required by each task kind.
//! - GUI agents (`cursor`, `claude-desktop`) register `statecraft mcp`, open the
//!   repository / application, and pre-fill the task request via native URI
//!   deeplinks (`cursor://anysphere.cursor-deeplink/prompt?text=...`,
//!   `claude://new?q=...`).

mod cli_runner;
mod component_edits;
mod deeplink;
mod git;
mod prompts;
mod stream_parser;
mod types;
mod writeback;
#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use tokio::sync::watch;

use crate::auth;
use crate::change_request_git;
use crate::locks::lock_recover;
use crate::mcp_config;

use cli_runner::run_cli_subprocess;
use component_edits::{check_component_edit_sources, clear_ported_edits, note_skipped_edits};
use deeplink::open_external;
use git::{
    fetch_repo, finish_change_request, mark_fetch_ended, prepare_change_request, repo_folder_for,
    repo_to_fetch,
};
use prompts::{build_task_prompt, copy_prompt, worker_task_label, PromptAgent};
use writeback::{
    copy_goes_to_review, finish_handoff_copy, handoff_check_skip_without_copy, make_handoff_copy,
    note_discarded_copy, review_after_agent_error,
};

pub use cli_runner::{
    handoff_copy_allows_mcp_tool, stop_own_process_group, HANDOFF_COPY_MCP_TOOLS,
    MCP_IMAGE_ROOT_ENV, MCP_WRITE_ROOT_ENV,
};
pub use git::is_fetchable_repo_url;
pub use types::{
    is_worker_task, ChangeRequestOptions, ConfirmWriteBack, EditToClear, LocalAgentActivity,
    LocalAgentPhase, LocalAgentRunSnapshot, LocalAgentRunState, LocalAgentTaskKind,
    LocalAgentTaskOptions, RunningAgentHandle, StartAgentImportSpec, WriteBackReview,
};
pub use writeback::write_back_dialog_body;

type OnUpdate = Arc<dyn Fn(&LocalAgentRunSnapshot) + Send + Sync>;

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

fn client_label_for(id: &str) -> Result<&'static str> {
    match id {
        "claude-code" => Ok("Claude Code"),
        "codex" => Ok("Codex"),
        "cursor" => Ok("Cursor"),
        "claude-desktop" => Ok("Claude Desktop"),
        other => bail!(
            "Unsupported coding agent `{other}`. Expected claude-code, codex, cursor, or claude-desktop."
        ),
    }
}

pub fn ensure_agent_scratch_dir() -> Result<PathBuf> {
    let base = auth::state_dir().unwrap_or_else(|_| std::env::temp_dir().join("statecraft"));
    let dir = base.join("agent-scratch");
    std::fs::create_dir_all(&dir)
        .with_context(|| format!("creating scratch directory `{}`", dir.display()))?;
    Ok(dir.canonicalize().unwrap_or(dir))
}

pub fn validate_import_folder(raw: &Path) -> Result<PathBuf> {
    let canon = raw
        .canonicalize()
        .with_context(|| format!("Folder `{}` does not exist", raw.display()))?;
    if !canon.is_dir() {
        bail!("`{}` is not a directory", canon.display());
    }
    if canon.parent().is_none() {
        bail!("Choose a project repository folder, not the filesystem root.");
    }
    if let Some(home) = directories::BaseDirs::new().map(|b| b.home_dir().to_path_buf()) {
        if canon == home {
            bail!("Choose a specific repository folder inside your home directory, not your entire home folder.");
        }
    }
    Ok(canon)
}

/// A value quoted as a JSON string, so it cannot break out of the prompt's
/// argument list.
fn json_quote(raw: &str) -> String {
    serde_json::to_string(raw).unwrap_or_else(|_| "\"\"".to_string())
}

fn initial_detail_for(task_kind: LocalAgentTaskKind, repo_name: &str, is_scratch: bool) -> String {
    match task_kind {
        LocalAgentTaskKind::DesignSystemImport => format!("Inspecting {repo_name}"),
        LocalAgentTaskKind::JourneyImport => format!("Surveying routes and flows in {repo_name}"),
        LocalAgentTaskKind::HandoffPlan => {
            if is_scratch {
                "Reading Statecraft handoff specification".to_string()
            } else {
                format!("Reading Statecraft design and {repo_name}")
            }
        }
        LocalAgentTaskKind::HandoffCode => format!("Reading design and implementing in {repo_name}"),
        LocalAgentTaskKind::ComponentEdits => format!("Reading pending component edits for {repo_name}"),
        LocalAgentTaskKind::EditorChat => "Reading project states on canvas".to_string(),
        kind => format!("Waiting for Statecraft to prepare the {}", worker_task_label(kind)),
    }
}

/// Start an in-app coding-agent task run (or launch a GUI agent via deeplink).
/// Returns a handle for reading live snapshots or cancelling, plus a future that
/// resolves when the subprocess (if any) finishes.
pub fn start(
    mut spec: StartAgentImportSpec,
) -> Result<(
    RunningAgentHandle,
    std::pin::Pin<Box<dyn std::future::Future<Output = LocalAgentRunSnapshot> + Send>>,
)> {
    let label = client_label_for(&spec.client_id)?;
    let task_kind = spec.task.kind;
    prepare_change_request(&mut spec.task, now_ms() as u128)?;
    // Codex keeps its `workspace-write` sandbox, which cannot write to `.git`
    // or reach the network, so Statecraft does the git steps for it.
    let git_by_statecraft = spec.client_id == "codex" && spec.task.change_request.is_some();

    if is_worker_task(task_kind)
        && spec.task.statecraft_run_id.as_deref().map(str::trim).unwrap_or("").is_empty()
    {
        bail!("This task needs the Statecraft run it belongs to.");
    }
    let fetch = repo_to_fetch(spec.folder.as_deref(), &spec.task);
    let (folder, is_scratch) = match spec.folder.as_deref() {
        Some(raw) if !raw.as_os_str().is_empty() => (validate_import_folder(raw)?, false),
        // Statecraft makes this folder itself, so it needs no picker approval.
        _ if fetch.is_some() => (repo_folder_for(&fetch.as_ref().expect("checked").0)?, false),
        _ if matches!(
            task_kind,
            LocalAgentTaskKind::EditorChat | LocalAgentTaskKind::HandoffPlan
        ) || is_worker_task(task_kind) =>
        {
            (ensure_agent_scratch_dir()?, true)
        }
        _ => bail!("Choose a repository folder first."),
    };

    let repo_name = if is_scratch {
        match task_kind {
            LocalAgentTaskKind::EditorChat => "Canvas chat".to_string(),
            kind if is_worker_task(kind) => "Statecraft run".to_string(),
            _ => "Statecraft project".to_string(),
        }
    } else {
        folder
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("repository")
            .to_string()
    };

    // Ensure `statecraft mcp` is configured for this coding agent so both this
    // run and future sessions have the MCP tools registered.
    let mcp_status = mcp_config::install(Some(&spec.client_id), spec.statecraft_bin.as_deref())
        .with_context(|| format!("configuring `statecraft mcp` for {label}"))?;
    let statecraft_cmd = mcp_status.command;

    let run_id = spec
        .run_id
        .unwrap_or_else(|| format!("agent-{}", uuid::Uuid::new_v4().simple()));
    let started_at_ms = now_ms();

    let initial = LocalAgentRunSnapshot {
        run_id: run_id.clone(),
        task_kind,
        client_id: spec.client_id.clone(),
        client_label: label.to_string(),
        folder: folder.display().to_string(),
        repo_name: repo_name.clone(),
        started_at_ms,
        updated_at_ms: started_at_ms,
        state: LocalAgentRunState::Running,
        phase: if fetch.is_some() { LocalAgentPhase::Fetch } else { LocalAgentPhase::Survey },
        headline: if fetch.is_some() {
            "Fetching the repository…".to_string()
        } else {
            format!("Starting {label}…")
        },
        detail: Some(match &fetch {
            Some((url, _)) => url.clone(),
            None => initial_detail_for(task_kind, &repo_name, is_scratch),
        }),
        error: None,
        created_project_id: None,
        result_text: None,
        repo_url: fetch.as_ref().map(|(url, _)| url.clone()),
        import_run_id: None,
        import_run_url: None,
        write_back: None,
        declined: false,
        no_changes: false,
        build_check_skipped: None,
        build_check: None,
        activities: vec![LocalAgentActivity {
            id: "act-0".to_string(),
            kind: "phase".to_string(),
            at: started_at_ms,
            text: match (&fetch, is_scratch) {
                (Some((url, Some(b))), _) => format!("Fetching {url}, branch {b}"),
                (Some((url, None)), _) => format!("Fetching {url}"),
                (None, true) => format!("Started {label}"),
                (None, false) => format!("Started {label} in {repo_name}"),
            },
            detail: (!is_scratch).then(|| folder.display().to_string()),
            icon: None,
        }],
    };

    let snapshot = Arc::new(Mutex::new(initial.clone()));
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let (decision_tx, decision_rx) = watch::channel(None);
    let handle = RunningAgentHandle::new(Arc::clone(&snapshot), cancel_tx, decision_tx);

    if let Some(cb) = spec.on_update.as_ref() {
        cb(&initial);
    }

    let external = matches!(spec.client_id.as_str(), "cursor" | "claude-desktop");
    let on_update = spec.on_update;
    let own_process_group = spec.own_process_group;
    let workspace_ref = spec.workspace_ref;
    let task = spec.task;
    let client_id = spec.client_id;
    let confirm_write_back = spec.confirm_write_back;
    // A code handoff to a local folder works on a copy, and writes back only
    // what the user approves. A pull request or merge request works in the
    // checkout, because it writes to a new branch.
    let uses_copy = task_kind == LocalAgentTaskKind::HandoffCode && task.change_request.is_none() && !is_scratch;
    let verify_command = task.verify_command.as_deref().map(str::trim).filter(|c| !c.is_empty()).map(str::to_string);

    // Component edits check their source files first, in the run's task.
    if external && fetch.is_none() && task_kind != LocalAgentTaskKind::ComponentEdits {
        let done = open_external(
            &client_id, task_kind, workspace_ref.as_deref(), &task, &folder, is_scratch, &snapshot, on_update.as_ref(),
        )?;
        return Ok((handle, Box::pin(async move { done })));
    }

    let cli_bin = if external { None } else { Some(mcp_config::find_agent_cli_binary(&client_id, None).ok_or_else(|| {
        anyhow::anyhow!(
            "{label} CLI executable was not found on this machine. Install `{}` first or pick another coding agent.",
            if client_id == "claude-code" { "claude" } else { "codex" }
        )
    })?) };

    let prompt = build_task_prompt(
        workspace_ref.as_deref(),
        &task,
        None,
        is_scratch,
        &PromptAgent { label, folder_name: &repo_name, git_by_statecraft },
    );
    let snap_for_task = Arc::clone(&snapshot);
    let mut cancel_rx = cancel_rx;

    let fut = Box::pin(async move {
        if let Some((url, branch)) = &fetch {
            if let Err(err) =
                fetch_repo(url, branch.as_deref(), &folder, &snap_for_task, &mut cancel_rx, on_update.as_ref()).await
            {
                let cancelled = *cancel_rx.borrow();
                let mut snap = lock_recover(&snap_for_task);
                mark_fetch_ended(&mut snap, cancelled, url, &err);
                let out = snap.clone();
                drop(snap);
                if let Some(cb) = on_update.as_ref() {
                    cb(&out);
                }
                return out;
            }
            let mut snap = lock_recover(&snap_for_task);
            snap.phase = LocalAgentPhase::Survey;
            snap.headline = format!("Starting {label}…");
            snap.detail = Some(initial_detail_for(task_kind, &repo_name, is_scratch));
            let at = now_ms();
            snap.updated_at_ms = at;
            snap.activities.push(LocalAgentActivity {
                id: "fetch-done".to_string(),
                kind: "phase".to_string(),
                at,
                text: format!("Started {label} in {repo_name}"),
                detail: Some(folder.display().to_string()),
                icon: None,
            });
            let out = snap.clone();
            drop(snap);
            if let Some(cb) = on_update.as_ref() {
                cb(&out);
            }
        }
        let mut task = task;
        let mut prompt = prompt;
        if task_kind == LocalAgentTaskKind::ComponentEdits {
            let sources = match check_component_edit_sources(&folder, task.design_system_id.as_deref()).await {
                Ok(sources) => sources,
                Err(why) => {
                    return finish_snapshot(
                        &snap_for_task,
                        on_update.as_ref(),
                        LocalAgentRunState::Failed,
                        "Statecraft did not start the agent.".to_string(),
                        Some(why),
                    );
                }
            };
            if let Some(sources) = sources {
                if sources.found.is_empty() && !sources.skipped.is_empty() {
                    return finish_snapshot(
                        &snap_for_task,
                        on_update.as_ref(),
                        LocalAgentRunState::Failed,
                        "Statecraft did not start the agent.".to_string(),
                        Some(format!(
                            "No pending component edit can be made on this computer.\n{}",
                            sources.skipped_lines().join("\n")
                        )),
                    );
                }
                note_skipped_edits(&snap_for_task, on_update.as_ref(), &sources);
                sources.apply_to_for(&mut task, external);
                prompt = build_task_prompt(
                    workspace_ref.as_deref(),
                    &task,
                    None,
                    is_scratch,
                    &PromptAgent { label, folder_name: &repo_name, git_by_statecraft },
                );
            }
        }
        if external {
            return match open_external(
                &client_id, task_kind, workspace_ref.as_deref(), &task, &folder, is_scratch, &snap_for_task,
                on_update.as_ref(),
            ) {
                Ok(done) => done,
                Err(err) => {
                    let mut snap = lock_recover(&snap_for_task);
                    snap.state = LocalAgentRunState::Failed;
                    snap.headline = format!("Could not open {label}.");
                    snap.error = Some(format!("{err:#}"));
                    snap.updated_at_ms = now_ms();
                    let out = snap.clone();
                    drop(snap);
                    if let Some(cb) = on_update.as_ref() {
                        cb(&out);
                    }
                    out
                }
            };
        }
        let untracked_before = if git_by_statecraft {
            let branch = task.change_request.as_ref().and_then(|cr| cr.branch.as_deref()).unwrap_or_default();
            match change_request_git::prepare_branch(&folder, branch).await {
                Ok(files) => files,
                Err(err) => {
                    return finish_snapshot(
                        &snap_for_task,
                        on_update.as_ref(),
                        LocalAgentRunState::Failed,
                        "Could not create the branch.".to_string(),
                        Some(format!("{err:#}")),
                    );
                }
            }
        } else {
            Vec::new()
        };
        let copy = if uses_copy {
            match make_handoff_copy(&folder, &run_id, &repo_name, verify_command.as_deref(), &snap_for_task, on_update.as_ref()).await {
                Ok(copy) => Some(copy),
                Err(out) => return out,
            }
        } else {
            None
        };
        // Statecraft runs the build check only in a copy. A pull request or
        // merge request works in the checkout, so the check is reported as
        // not run rather than left to look done.
        if task_kind == LocalAgentTaskKind::HandoffCode && copy.is_none() {
            lock_recover(&snap_for_task).build_check_skipped =
                Some(handoff_check_skip_without_copy(&folder, is_scratch, verify_command.as_deref()));
        }
        let (agent_folder, prompt) = match copy.as_ref() {
            Some(copy) => (
                copy.root().to_path_buf(),
                copy_prompt(&prompt, copy.root(), copy.has_installed_packages()),
            ),
            None => (folder.clone(), prompt),
        };
        let after_agent = git_by_statecraft.then(|| (Arc::clone(&snap_for_task), on_update.clone(), cancel_rx.clone()));
        // A component edits run clears the edits it ported once the agent
        // has published. Unless the user asked to keep every edit.
        let clear_after = (task_kind == LocalAgentTaskKind::ComponentEdits && task.clear_pending_edits.unwrap_or(true))
            .then(|| task.clear_pending_edits_for.clone())
            .flatten()
            .filter(|edits| !edits.is_empty());
        let (snap_for_clear, on_update_for_clear) = (Arc::clone(&snap_for_task), on_update.clone());
        let after_copy = copy.as_ref().map(|_| (Arc::clone(&snap_for_task), on_update.clone(), cancel_rx.clone()));
        let worker_run = is_worker_task(task_kind)
            .then(|| task.statecraft_run_id.as_deref().map(str::trim).unwrap_or_default().to_string());
        let clears_edits = clear_after.is_some() && task.design_system_id.is_some();
        let out = run_cli_subprocess(
            &client_id,
            task_kind,
            worker_run.as_deref(),
            is_scratch,
            git_by_statecraft || copy.is_some() || clears_edits,
            copy.as_ref().map(|c| c.root()),
            cli_bin.as_deref().expect("CLI agents have a binary"),
            &statecraft_cmd,
            &agent_folder,
            &prompt,
            snap_for_task,
            cancel_rx,
            on_update,
            own_process_group,
        )
        .await;
        if let (Some(copy), Some((snapshot, on_update, cancel_rx))) = (copy, after_copy) {
            // The copy is deleted when this returns. A copy that holds
            // changes goes to review, even when the agent ended with an error.
            // Check off-thread so hashing a large tree does not block Tokio.
            let out_state = out.state;
            let (copy, goes_to_review) = tokio::task::spawn_blocking(move || {
                let review = copy_goes_to_review(out_state, &copy);
                (copy, review)
            })
            .await
            .expect("checking handoff copy changes");
            if !goes_to_review {
                if out.state == LocalAgentRunState::Cancelled {
                    return note_discarded_copy(out, &copy, &snapshot, on_update.as_ref());
                }
                return finish_snapshot(
                    &snapshot,
                    on_update.as_ref(),
                    LocalAgentRunState::Failed,
                    out.headline,
                    out.error,
                );
            }
            if out.state == LocalAgentRunState::Failed {
                lock_recover(&snapshot).error = out.error;
                review_after_agent_error(&snapshot, on_update.as_ref());
            }
            return finish_handoff_copy(
                copy,
                &run_id,
                snapshot,
                on_update,
                cancel_rx,
                decision_rx,
                confirm_write_back,
            )
            .await;
        }
        if let (Some(clear), Some(ds_id)) = (&clear_after, task.design_system_id.as_deref()) {
            if out.state == LocalAgentRunState::Running || out.state == LocalAgentRunState::Succeeded {
                return clear_ported_edits(ds_id, clear, &snap_for_clear, on_update_for_clear.as_ref()).await;
            }
        }
        match (after_agent, task.change_request.as_ref()) {
            (Some((snapshot, on_update, cancel_rx)), Some(cr)) if out.state == LocalAgentRunState::Running => {
                finish_change_request(cr, &folder, &untracked_before, snapshot, on_update, cancel_rx).await
            }
            _ => out,
        }
    });

    Ok((handle, fut))
}

/// A Backend client signed in as the user, or `None` when this computer is
/// not signed in.
fn signed_in_client() -> Option<crate::backend_client::BackendHttpClient> {
    let stored = auth::load().ok().flatten()?;
    Some(
        crate::backend_client::BackendHttpClient::new(stored.deployment_url)
            .with_token(&stored.token)
            .with_refresh_token(stored.refresh_token)
            .with_persist_callback(auth::persist_refresh_callback())
            .with_load_callback(auth::load_callback()),
    )
}

/// Set the run's final state, tell the listener, and return the snapshot.
fn finish_snapshot(
    snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>,
    on_update: Option<&Arc<dyn Fn(&LocalAgentRunSnapshot) + Send + Sync>>,
    state: LocalAgentRunState,
    headline: String,
    error: Option<String>,
) -> LocalAgentRunSnapshot {
    let mut snap = lock_recover(snapshot);
    snap.state = state;
    snap.headline = headline;
    snap.error = error;
    snap.updated_at_ms = now_ms();
    let out = snap.clone();
    drop(snap);
    if let Some(cb) = on_update {
        cb(&out);
    }
    out
}

/// Show a step of the git work in the run's headline and activity log.
fn note_step(
    snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>,
    on_update: Option<&Arc<dyn Fn(&LocalAgentRunSnapshot) + Send + Sync>>,
    id: &str,
    text: String,
) {
    note_step_with_icon(snapshot, on_update, id, text, "gitBranch");
}

/// Show a step Statecraft does around the agent in the run's headline and
/// activity log.
fn note_step_with_icon(
    snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>,
    on_update: Option<&Arc<dyn Fn(&LocalAgentRunSnapshot) + Send + Sync>>,
    id: &str,
    text: String,
    icon: &str,
) {
    let mut snap = lock_recover(snapshot);
    let at = now_ms();
    snap.state = LocalAgentRunState::Running;
    snap.headline = text.clone();
    snap.detail = None;
    snap.updated_at_ms = at;
    snap.activities.push(LocalAgentActivity {
        id: id.to_string(),
        kind: "tool".to_string(),
        at,
        text,
        detail: None,
        icon: Some(icon.to_string()),
    });
    let out = snap.clone();
    drop(snap);
    if let Some(cb) = on_update {
        cb(&out);
    }
}

fn advance_phase(snap: &mut LocalAgentRunSnapshot, next: LocalAgentPhase) {
    if next > snap.phase {
        snap.phase = next;
    }
}

fn clamp_line(raw: &str, max_chars: usize) -> String {
    let single = raw
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if single.chars().count() <= max_chars {
        single
    } else {
        let mut s: String = single.chars().take(max_chars).collect();
        s.push('…');
        s
    }
}
