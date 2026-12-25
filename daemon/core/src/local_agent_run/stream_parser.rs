//! Claude Code and Codex JSONL stream parsers and tool-activity trackers.

use std::collections::HashMap;
use std::path::Path;

use serde_json::Value;

use super::{
    advance_phase, clamp_line, is_worker_task, now_ms, LocalAgentActivity, LocalAgentPhase,
    LocalAgentRunSnapshot, LocalAgentRunState, LocalAgentTaskKind,
};

const MAX_RESULT_TEXT_BYTES: usize = 65_536;

#[derive(Default)]
pub(super) struct StreamTracker {
    pub(super) next_seq: usize,
    pub(super) saw_publish_call: bool,
    /// A `publish_local_design_system` call returned without an error.
    pub(super) publish_succeeded: bool,
    /// A `finish_import` call without `failed: true` returned without an error.
    pub(super) finish_succeeded: bool,
    /// The last `read_run_task` result told the agent to stop: Statecraft has
    /// no more work for it on the run.
    pub(super) run_task_stopped: bool,
    /// Tool calls waiting for their result: id to (tool name, `failed` argument).
    pub(super) pending_calls: HashMap<String, (String, bool)>,
    /// Activity entries waiting for their tool call's result, by call id. A
    /// short call is listed once its result says whether it worked. A long
    /// one is listed as running at once, and the entry changes when the
    /// result arrives.
    pub(super) pending_activities: HashMap<String, PendingActivity>,
    /// Calls that came back with an error, by call id: the activity entry and
    /// its text if the agent's permission rules refused the call. Claude Code
    /// names the refused calls only in its last event
    /// ([`apply_permission_denials`]).
    pub(super) failed_activities: HashMap<String, (String, String)>,
    pub(super) saw_create_project_call: bool,
    pub(super) saw_state_commit: bool,
    pub(super) saw_repo_write: bool,
    /// File writes that failed or were refused.
    pub(super) failed_writes: usize,
    /// The agent ran a shell command, which may have changed files.
    pub(super) ran_command: bool,
    /// The run's diff decides whether it changed anything: a code handoff on
    /// a copy, or on a branch Statecraft commits.
    pub(super) diff_decides: bool,
    /// A code handoff in the folder itself: whether git saw any file change
    /// between the start and the end of the run. `None` when git could not
    /// tell, for example in a folder that is not a git repository.
    pub(super) tree_changed: Option<bool>,
    pub(super) created_project_id: Option<String>,
    pub(super) last_agent_text: Option<String>,
    pub(super) last_full_text: Option<String>,
    pub(super) explicit_error: Option<String>,
}

/// The activity entry for a tool call, in its forms.
pub(super) struct PendingActivity {
    /// Order of the call, so calls that never finish are listed in order.
    seq: usize,
    done: String,
    failed: String,
    /// The text when the agent's permission rules refused the call.
    refused: String,
    /// The text when the run ended before the call returned.
    unfinished: String,
    icon: Option<&'static str>,
    /// The entry listed while the call runs, for a long call.
    running_id: Option<String>,
}

impl StreamTracker {
    fn next_id(&mut self) -> String {
        self.next_seq += 1;
        format!("act-{}", self.next_seq)
    }

    fn record_full_text(&mut self, raw: &str) {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return;
        }
        if trimmed.len() <= MAX_RESULT_TEXT_BYTES {
            self.last_full_text = Some(trimmed.to_string());
        } else {
            let mut end = MAX_RESULT_TEXT_BYTES;
            while !trimmed.is_char_boundary(end) {
                end -= 1;
            }
            self.last_full_text = Some(trimmed[..end].to_string());
        }
    }
}

fn extract_created_project_id_from_text(text: &str) -> Option<String> {
    let marker = "Its projectId is ";
    let idx = text.find(marker)?;
    let rest = &text[idx + marker.len()..];
    let id: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    (!id.is_empty()).then_some(id)
}

fn push_activity(
    snap: &mut LocalAgentRunSnapshot,
    tracker: &mut StreamTracker,
    kind: &str,
    text: String,
    detail: Option<String>,
    icon: Option<&str>,
) {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return;
    }
    if snap
        .activities
        .last()
        .is_some_and(|last| last.kind == kind && last.text == trimmed)
    {
        return;
    }
    let at = now_ms();
    snap.updated_at_ms = at;
    let id = tracker.next_id();
    snap.activities.push(LocalAgentActivity {
        id,
        kind: kind.to_string(),
        at,
        text: trimmed.to_string(),
        detail,
        icon: icon.map(ToOwned::to_owned),
    });
}

/// Lists a tool call in the activity list. With a call id the entry waits for
/// the call's result (`finish_tool_activity`), so a refused or failed call
/// never reads as done. Without one it is listed straight away.
fn tool_activity(
    snap: &mut LocalAgentRunSnapshot,
    tracker: &mut StreamTracker,
    call_id: Option<&str>,
    done: String,
    failed: String,
    icon: Option<&'static str>,
) {
    let refused = format!("{failed}: not allowed");
    wait_for_tool_result(snap, tracker, call_id, None, done, failed, refused, icon);
}

/// As [`tool_activity`], for a call that can take minutes, such as a build or
/// a command. The call is listed as `running` at once, and that entry changes
/// when the result arrives.
#[allow(clippy::too_many_arguments)]
fn long_tool_activity(
    snap: &mut LocalAgentRunSnapshot,
    tracker: &mut StreamTracker,
    call_id: Option<&str>,
    running: String,
    done: String,
    failed: String,
    refused: String,
    icon: Option<&'static str>,
) {
    wait_for_tool_result(snap, tracker, call_id, Some(running), done, failed, refused, icon);
}

#[allow(clippy::too_many_arguments)]
fn wait_for_tool_result(
    snap: &mut LocalAgentRunSnapshot,
    tracker: &mut StreamTracker,
    call_id: Option<&str>,
    running: Option<String>,
    done: String,
    failed: String,
    refused: String,
    icon: Option<&'static str>,
) {
    let Some(id) = call_id else {
        push_activity(snap, tracker, "tool", done, None, icon);
        return;
    };
    let running_text = running.clone();
    let running_id = running.map(|text| {
        let at = now_ms();
        snap.updated_at_ms = at;
        let activity_id = tracker.next_id();
        snap.activities.push(LocalAgentActivity {
            id: activity_id.clone(),
            kind: "tool".to_string(),
            at,
            text,
            detail: None,
            icon: icon.map(ToOwned::to_owned),
        });
        activity_id
    });
    tracker.next_seq += 1;
    let seq = tracker.next_seq;
    let unfinished = unfinished_text(running_text.as_deref(), &failed);
    tracker
        .pending_activities
        .insert(id.to_string(), PendingActivity { seq, done, failed, refused, unfinished, icon, running_id });
}

/// "Did not finish: update src/Button.tsx", from the text listed while the
/// call ran, else from the text for a failure ("Could not update …").
fn unfinished_text(running: Option<&str>, failed: &str) -> String {
    let what = match running {
        Some(running) => running.strip_prefix("Running ").unwrap_or(running).to_string(),
        None => failed.strip_prefix("Could not ").unwrap_or(failed).to_string(),
    };
    let mut chars = what.chars();
    let what = match chars.next() {
        Some(first) => first.to_lowercase().chain(chars).collect::<String>(),
        None => what,
    };
    format!("Did not finish: {what}")
}

/// List a finished call. Calls are listed in the order they end: the entry
/// shown while a long call ran is removed, and the finished entry goes at the
/// end. Returns the entry's id.
fn settle_tool_activity(
    snap: &mut LocalAgentRunSnapshot,
    tracker: &mut StreamTracker,
    entry: &PendingActivity,
    text: String,
    detail: Option<String>,
) -> Option<String> {
    if let Some(running) = entry.running_id.as_deref() {
        snap.activities.retain(|a| a.id != running);
    }
    push_activity(snap, tracker, "tool", text, detail, entry.icon);
    snap.activities.last().map(|a| a.id.clone())
}

/// A tool call came back. Lists its waiting activity entry as done, or as not
/// done with the agent's own error as the reason.
fn finish_tool_activity(
    snap: &mut LocalAgentRunSnapshot,
    tracker: &mut StreamTracker,
    call_id: &str,
    is_error: bool,
    refused: bool,
    result_text: &str,
) {
    let Some(entry) = tracker.pending_activities.remove(call_id) else {
        return;
    };
    if !is_error {
        settle_tool_activity(snap, tracker, &entry, entry.done.clone(), None);
        return;
    }
    let detail = failure_detail(result_text);
    if refused {
        settle_tool_activity(snap, tracker, &entry, entry.refused.clone(), detail);
        return;
    }
    if let Some(activity_id) = settle_tool_activity(snap, tracker, &entry, entry.failed.clone(), detail) {
        tracker.failed_activities.insert(call_id.to_string(), (activity_id, entry.refused.clone()));
    }
}

/// The agent's error for a call that did not work, on one line.
fn failure_detail(result_text: &str) -> Option<String> {
    let reason = result_text
        .replace("<tool_use_error>", "")
        .replace("</tool_use_error>", "");
    let detail = clamp_line(&reason, 240);
    (!detail.is_empty()).then_some(detail)
}

/// Claude Code's last event lists the calls its permission rules refused,
/// in `permission_denials`, each with its `tool_use_id`. Their entries read
/// "…: not allowed", and keep the agent's error as the detail.
fn apply_permission_denials(snap: &mut LocalAgentRunSnapshot, tracker: &mut StreamTracker, denials: &[Value]) {
    for denial in denials {
        let Some(call_id) = denial.get("tool_use_id").and_then(Value::as_str) else {
            continue;
        };
        let Some((activity_id, refused)) = tracker.failed_activities.remove(call_id) else {
            continue;
        };
        if let Some(a) = snap.activities.iter_mut().find(|a| a.id == activity_id) {
            a.text = refused;
        }
    }
    // The last event: no later one names a refusal.
    tracker.failed_activities.clear();
}

/// The calls Claude Code's permission rules refused, from `tool_result_meta`
/// on a result line: `{"id": …, "permission_decision": {"decision": "reject"}}`.
fn refused_call_ids(val: &Value) -> Vec<&str> {
    val.get("tool_result_meta")
        .and_then(Value::as_array)
        .map(|meta| {
            meta.iter()
                .filter(|m| {
                    m.get("permission_decision").and_then(|d| d.get("decision")).and_then(Value::as_str)
                        == Some("reject")
                })
                .filter_map(|m| m.get("id").and_then(Value::as_str))
                .collect()
        })
        .unwrap_or_default()
}

/// The run ended (finished, cancelled or crashed) with calls still waiting
/// for their result. Each is listed with "Did not finish", in call order. A
/// call that did not finish may still have changed files.
pub(super) fn list_unfinished_calls(snap: &mut LocalAgentRunSnapshot, tracker: &mut StreamTracker) {
    let mut left: Vec<PendingActivity> = tracker.pending_activities.drain().map(|(_, e)| e).collect();
    left.sort_by_key(|e| e.seq);
    for entry in left {
        let text = entry.unfinished.clone();
        settle_tool_activity(
            snap,
            tracker,
            &entry,
            text,
            Some("The run ended before this call returned, so it may have changed files.".to_string()),
        );
    }
}

fn rel_display(folder: &Path, candidate: &str) -> String {
    let p = Path::new(candidate);
    if let Ok(rel) = p.strip_prefix(folder) {
        let s = rel.display().to_string();
        if !s.is_empty() {
            return s;
        }
    }
    candidate.to_string()
}

fn capture_followup_project_id(
    snap: &mut LocalAgentRunSnapshot,
    tracker: &mut StreamTracker,
    input: Option<&Value>,
) {
    if tracker.saw_create_project_call && tracker.created_project_id.is_none() {
        if let Some(pid) = input
            .and_then(|v| v.get("projectId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            tracker.created_project_id = Some(pid.to_string());
            snap.created_project_id = Some(pid.to_string());
        }
    }
}

fn apply_tool_call(
    snap: &mut LocalAgentRunSnapshot,
    tracker: &mut StreamTracker,
    folder: &Path,
    tool_name: &str,
    input: Option<&Value>,
    call_id: Option<&str>,
) {
    let short_name = tool_name
        .strip_prefix("mcp__statecraft__")
        .unwrap_or(tool_name);

    match short_name {
        "design_system_guide" => {
            advance_phase(snap, LocalAgentPhase::Survey);
            snap.headline = "Reading Statecraft manifest guide…".to_string();
            tool_activity(
                snap,
                tracker,
                call_id,
                "Read statecraft.yaml authoring guide".to_string(),
                "Could not read the statecraft.yaml authoring guide".to_string(),
                Some("fileCode"),
            );
        }
        "journey_import_guide" => {
            advance_phase(snap, LocalAgentPhase::Survey);
            snap.headline = "Reading Statecraft journey import guide…".to_string();
            tool_activity(
                snap,
                tracker,
                call_id,
                "Read journey import guide".to_string(),
                "Could not read the journey import guide".to_string(),
                Some("route"),
            );
        }
        "read_handoff_context" => {
            advance_phase(snap, LocalAgentPhase::Survey);
            snap.headline = "Reading Statecraft handoff specification…".to_string();
            tool_activity(
                snap,
                tracker,
                call_id,
                "Read project handoff specification".to_string(),
                "Could not read the project handoff specification".to_string(),
                Some("layers"),
            );
        }
        "list_pending_component_edits" => {
            advance_phase(snap, LocalAgentPhase::Survey);
            snap.headline = "Reading pending visual component edits…".to_string();
            tool_activity(
                snap,
                tracker,
                call_id,
                "Loaded pending component edits".to_string(),
                "Could not load pending component edits".to_string(),
                Some("layers"),
            );
        }
        "clear_pending_component_edits" => {
            advance_phase(snap, LocalAgentPhase::Publish);
            tool_activity(
                snap,
                tracker,
                call_id,
                "Cleared resolved pending component edits".to_string(),
                "Could not clear pending component edits".to_string(),
                Some("check"),
            );
        }
        "create_project" => {
            tracker.saw_create_project_call = true;
            advance_phase(snap, LocalAgentPhase::Manifest);
            let name = input
                .and_then(|v| v.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("project");
            snap.headline = format!("Creating project `{name}`…");
            tool_activity(
                snap,
                tracker,
                call_id,
                format!("Created project `{name}`"),
                format!("Could not create project `{name}`"),
                Some("layers"),
            );
        }
        "read_design_system" => {
            capture_followup_project_id(snap, tracker, input);
            if snap.task_kind == LocalAgentTaskKind::JourneyImport {
                advance_phase(snap, LocalAgentPhase::Manifest);
            }
            snap.headline = "Reading design-system component catalog…".to_string();
            tool_activity(
                snap,
                tracker,
                call_id,
                "Loaded design-system catalog and rules".to_string(),
                "Could not load the design-system catalog and rules".to_string(),
                Some("package"),
            );
        }
        "read_project" => {
            capture_followup_project_id(snap, tracker, input);
            snap.headline = "Reading project states…".to_string();
            tool_activity(
                snap,
                tracker,
                call_id,
                "Read project states and transitions".to_string(),
                "Could not read project states and transitions".to_string(),
                Some("layers"),
            );
        }
        "commit_state" => {
            capture_followup_project_id(snap, tracker, input);
            tracker.saw_state_commit = true;
            advance_phase(snap, LocalAgentPhase::Check);
            let st_name = input
                .and_then(|v| v.get("name").or_else(|| v.get("stateId")))
                .and_then(Value::as_str)
                .unwrap_or("state");
            snap.headline = format!("Authoring state `{st_name}`…");
            tool_activity(
                snap,
                tracker,
                call_id,
                format!("Committed state `{st_name}`"),
                format!("Could not commit state `{st_name}`"),
                Some("fileCode"),
            );
        }
        "delete_state" => {
            capture_followup_project_id(snap, tracker, input);
            tracker.saw_state_commit = true;
            let st_id = input
                .and_then(|v| v.get("stateId"))
                .and_then(Value::as_str)
                .unwrap_or("state");
            tool_activity(
                snap,
                tracker,
                call_id,
                format!("Deleted state `{st_id}`"),
                format!("Could not delete state `{st_id}`"),
                Some("x"),
            );
        }
        "commit_transition" => {
            capture_followup_project_id(snap, tracker, input);
            tracker.saw_state_commit = true;
            advance_phase(snap, LocalAgentPhase::Check);
            let label = input
                .and_then(|v| v.get("label"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("transition");
            snap.headline = format!("Wiring transition `{label}`…");
            tool_activity(
                snap,
                tracker,
                call_id,
                format!("Wired transition `{label}`"),
                format!("Could not wire transition `{label}`"),
                Some("route"),
            );
        }
        "delete_transition" => {
            capture_followup_project_id(snap, tracker, input);
            tracker.saw_state_commit = true;
            tool_activity(
                snap,
                tracker,
                call_id,
                "Deleted transition".to_string(),
                "Could not delete transition".to_string(),
                Some("x"),
            );
        }
        "get_render_errors" => {
            capture_followup_project_id(snap, tracker, input);
            tool_activity(
                snap,
                tracker,
                call_id,
                "Checked canvas render status".to_string(),
                "Could not check canvas render status".to_string(),
                Some("circleCheck"),
            );
        }
        "editor_link" => {
            capture_followup_project_id(snap, tracker, input);
            advance_phase(snap, LocalAgentPhase::Publish);
            tool_activity(
                snap,
                tracker,
                call_id,
                "Prepared editor link".to_string(),
                "Could not prepare editor link".to_string(),
                Some("globe"),
            );
        }
        "Read" | "read_file" => {
            let target = input
                .and_then(|v| v.get("file_path").or_else(|| v.get("path")))
                .and_then(Value::as_str)
                .map(|p| rel_display(folder, p))
                .unwrap_or_else(|| "file".to_string());
            if snap.task_kind == LocalAgentTaskKind::HandoffPlan {
                advance_phase(snap, LocalAgentPhase::Manifest);
            }
            snap.headline = "Inspecting repository files…".to_string();
            snap.detail = Some(format!("Reading {target}"));
            tool_activity(
                snap,
                tracker,
                call_id,
                format!("Read {target}"),
                format!("Could not read {target}"),
                Some("fileCode"),
            );
        }
        "Glob" | "LS" | "list_dir" => {
            let pattern = input
                .and_then(|v| v.get("pattern").or_else(|| v.get("path")))
                .and_then(Value::as_str)
                .map(|p| rel_display(folder, p))
                .unwrap_or_else(|| "repository".to_string());
            if snap.task_kind == LocalAgentTaskKind::HandoffPlan {
                advance_phase(snap, LocalAgentPhase::Manifest);
            }
            snap.headline = "Scanning repository layout…".to_string();
            snap.detail = Some(pattern.clone());
            tool_activity(
                snap,
                tracker,
                call_id,
                format!("Scanned {pattern}"),
                format!("Could not scan {pattern}"),
                Some("folder"),
            );
        }
        "Grep" => {
            let pat = input
                .and_then(|v| v.get("pattern"))
                .and_then(Value::as_str)
                .unwrap_or("exports");
            if snap.task_kind == LocalAgentTaskKind::HandoffPlan {
                advance_phase(snap, LocalAgentPhase::Manifest);
            }
            snap.headline = "Searching codebase…".to_string();
            snap.detail = Some(clamp_line(pat, 60));
            tool_activity(
                snap,
                tracker,
                call_id,
                format!("Searched for `{}`", clamp_line(pat, 48)),
                format!("Could not search for `{}`", clamp_line(pat, 48)),
                Some("fileCode"),
            );
        }
        "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => {
            let target = input
                .and_then(|v| v.get("file_path").or_else(|| v.get("path")))
                .and_then(Value::as_str)
                .map(|p| rel_display(folder, p))
                .unwrap_or_else(|| "file".to_string());
            advance_phase(snap, LocalAgentPhase::Manifest);
            snap.headline = format!("Updating {target}…");
            snap.detail = if snap.task_kind == LocalAgentTaskKind::DesignSystemImport {
                Some("Declaring build entry, scope, tokens, and components".to_string())
            } else {
                Some(format!("Editing {target}"))
            };
            tool_activity(
                snap,
                tracker,
                call_id,
                format!("Updated {target}"),
                format!("Could not update {target}"),
                Some("fileCode"),
            );
        }
        "Bash" => {
            tracker.ran_command = true;
            let command = input
                .and_then(|v| v.get("command"))
                .and_then(Value::as_str)
                .unwrap_or("verify");
            advance_phase(snap, LocalAgentPhase::Check);
            snap.headline = "Running verification command…".to_string();
            snap.detail = Some(clamp_line(command, 64));
            let shown = clamp_line(command, 56);
            long_tool_activity(
                snap,
                tracker,
                call_id,
                format!("Running `{shown}`"),
                format!("Ran `{shown}`"),
                format!("Command `{shown}` failed"),
                format!("Could not run `{shown}`: not allowed"),
                Some("terminal"),
            );
        }
        "start_design_system_import" | "start_journey_import" => {
            snap.headline = "Starting the import in Statecraft…".to_string();
            tool_activity(
                snap,
                tracker,
                call_id,
                "Started the import in Statecraft".to_string(),
                "Could not start the import in Statecraft".to_string(),
                Some("layers"),
            );
        }
        "read_run_task" => {
            advance_phase(snap, LocalAgentPhase::Survey);
            snap.headline = "Reading the task…".to_string();
            snap.detail = None;
        }
        "call_run_tool" => {
            let tool = input
                .and_then(|v| v.get("name"))
                .and_then(Value::as_str)
                .map(|t| clamp_line(t, 60))
                .unwrap_or_else(|| "a tool".to_string());
            snap.headline = "Working on the task…".to_string();
            snap.detail = Some(format!("Running {tool}"));
            long_tool_activity(
                snap,
                tracker,
                call_id,
                format!("Running {tool}"),
                format!("Ran {tool}"),
                format!("Could not run {tool}"),
                format!("Could not run {tool}: not allowed"),
                Some("terminal"),
            );
        }
        "wait_run_tool" => {
            snap.headline = "Working on the task…".to_string();
            snap.detail = Some("Waiting for a tool to finish".to_string());
        }
        "finish_run_task" => {
            snap.headline = "Finishing the task…".to_string();
            snap.detail = None;
            tool_activity(
                snap,
                tracker,
                call_id,
                "Finished a task".to_string(),
                "Could not finish the task".to_string(),
                Some("layers"),
            );
        }
        "wait_for_user" => {
            snap.headline = "Waiting for you in Statecraft…".to_string();
            snap.detail = Some("Review the import on its page in Statecraft.".to_string());
        }
        "check_local_design_system" => {
            advance_phase(snap, LocalAgentPhase::Check);
            snap.headline = "Building Vite bundle and render-checking components…".to_string();
            snap.detail = Some("Reusing existing node_modules".to_string());
            long_tool_activity(
                snap,
                tracker,
                call_id,
                "Building the bundle and checking that components render".to_string(),
                "Verified bundle build and headless component rendering".to_string(),
                "Bundle build or component render check failed".to_string(),
                "Could not check the bundle: not allowed".to_string(),
                Some("layers"),
            );
        }
        "publish_local_design_system" => {
            tracker.saw_publish_call = true;
            advance_phase(snap, LocalAgentPhase::Publish);
            snap.headline = "Publishing component bundle to workspace…".to_string();
            snap.detail = Some("Uploading compiled JS & CSS and registering live rebuilds".to_string());
            long_tool_activity(
                snap,
                tracker,
                call_id,
                "Publishing local design system to workspace".to_string(),
                "Published local design system to workspace".to_string(),
                "Publishing did not finish".to_string(),
                "Could not publish: not allowed".to_string(),
                Some("package"),
            );
        }
        "list_workspaces" | "list_local_design_systems" | "list_projects" => {
            tool_activity(
                snap,
                tracker,
                call_id,
                format!("Checked {}", short_name.replace('_', " ")),
                format!("Could not check {}", short_name.replace('_', " ")),
                Some("layers"),
            );
        }
        other => {
            tool_activity(
                snap,
                tracker,
                call_id,
                format!("Ran {other}"),
                format!("Could not run {other}"),
                Some("terminal"),
            );
        }
    }
}

/// Text after `marker`, up to the first character `stop` rejects.
fn text_after(text: &str, marker: &str, keep: impl Fn(char) -> bool) -> Option<String> {
    let idx = text.find(marker)?;
    let value: String = text[idx + marker.len()..].chars().take_while(|c| keep(*c)).collect();
    let value = value.trim_end_matches(['.', ',']).to_string();
    (!value.is_empty()).then_some(value)
}

/// The import run id and page from a `start_*_import` result. Reads the
/// structured result when the agent's stream carries it, else the text
/// (`Its runId is <id>. The user can follow it at <url>; ...`).
fn import_run_from_result(structured: Option<&Value>, text: &str) -> (Option<String>, Option<String>) {
    let field = |k: &str| {
        structured
            .and_then(|sc| sc.get(k))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
    };
    let id = field("runId").or_else(|| {
        text_after(text, "Its runId is ", |c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    });
    let url = field("runUrl").or_else(|| text_after(text, "follow it at ", |c| !c.is_whitespace() && c != ';'));
    (id, url)
}

/// A Statecraft tool call came back. Records the results the verdict and the
/// run page link depend on.
fn apply_tool_result(
    snap: &mut LocalAgentRunSnapshot,
    tracker: &mut StreamTracker,
    tool_name: &str,
    input_failed: bool,
    is_error: bool,
    structured: Option<&Value>,
    text: &str,
) {
    let short_name = tool_name.strip_prefix("mcp__statecraft__").unwrap_or(tool_name);
    match short_name {
        "publish_local_design_system" if !is_error => {
            tracker.publish_succeeded = true;
            snap.headline = "Published components to workspace.".to_string();
        }
        "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => {
            if is_error {
                tracker.failed_writes += 1;
            } else {
                tracker.saw_repo_write = true;
            }
        }
        "start_design_system_import" | "start_journey_import" if !is_error => {
            // The agent may start a second import after the first fails. The
            // latest run is the one the cancel watch polls and the link names.
            let (id, url) = import_run_from_result(structured, text);
            if id.is_some() {
                snap.import_run_id = id;
                snap.import_run_url = url;
            } else if url.is_some() {
                snap.import_run_url = url;
            }
        }
        "finish_import" if !is_error && !input_failed => {
            tracker.finish_succeeded = true;
        }
        "read_run_task" => {
            tracker.run_task_stopped = !is_error && run_task_said_stop(structured, text);
            if is_error {
                return;
            }
            let state = structured.and_then(|sc| sc.get("state")).and_then(Value::as_str);
            if tracker.run_task_stopped {
                snap.headline = "Finishing…".to_string();
                snap.detail = None;
            } else if state == Some("waiting") || (state.is_none() && text.contains("Call read_run_task again")) {
                snap.headline = "Waiting for Statecraft…".to_string();
                snap.detail = Some("Statecraft is preparing the next task".to_string());
            } else {
                snap.headline = "Working on the task…".to_string();
                snap.detail = structured
                    .and_then(|sc| sc.get("title"))
                    .and_then(Value::as_str)
                    .or_else(|| task_title_from_text(text))
                    .map(|t| clamp_line(t, 80))
                    .filter(|t| !t.is_empty());
            }
        }
        _ => {}
    }
}

/// The title from the first line of a `read_run_task` reply, which reads
/// `# Task <taskId>: <title>` (`formatAgentTask` in
/// `backend/lib/localAgentTask.ts`). The reply has no structured result, so
/// this is the only place the title is.
fn task_title_from_text(text: &str) -> Option<&str> {
    let first = text.lines().next()?.trim();
    let (_, title) = first.strip_prefix("# Task ")?.split_once(": ")?;
    Some(title.trim())
}

/// The agent has started work. Replaces the "Starting …" headline, which
/// otherwise stays until the agent's first Statecraft tool call.
fn note_agent_started(snap: &mut LocalAgentRunSnapshot) {
    if snap.state == LocalAgentRunState::Running && snap.headline.starts_with("Starting ") {
        snap.headline = format!("{} is working…", snap.client_label);
        if is_worker_task(snap.task_kind) {
            snap.detail = Some("Reading the task".to_string());
        }
    }
}

/// Did a `read_run_task` result tell the agent to stop? Reads the structured
/// result when the agent's stream carries it (`state: "stop"`), else the
/// text. Every stop message ends with "Stop." (`decideAgentTask` in
/// `backend/lib/localAgentTask.ts`).
pub(super) fn run_task_said_stop(structured: Option<&Value>, text: &str) -> bool {
    match structured.and_then(|sc| sc.get("state")).and_then(Value::as_str) {
        Some(state) => state == "stop",
        None => text.trim_end().ends_with("Stop."),
    }
}

fn inspect_tool_result_text(
    snap: &mut LocalAgentRunSnapshot,
    tracker: &mut StreamTracker,
    raw: &str,
) {
    if tracker.created_project_id.is_none() {
        if let Some(pid) = extract_created_project_id_from_text(raw) {
            tracker.created_project_id = Some(pid.clone());
            snap.created_project_id = Some(pid);
        }
    }
}

pub(super) fn apply_claude_stream_line(
    snap: &mut LocalAgentRunSnapshot,
    tracker: &mut StreamTracker,
    folder: &Path,
    line: &str,
) {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        // Plain-text diagnostic line (for example auth failure before JSON init).
        tracker.last_agent_text = Some(clamp_line(line, 240));
        return;
    };

    match val.get("type").and_then(Value::as_str).unwrap_or("") {
        // Claude Code's first event, once it has loaded its tools.
        "system" => note_agent_started(snap),
        "assistant" => {
            note_agent_started(snap);
            if let Some(content) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            {
                for block in content {
                    match block.get("type").and_then(Value::as_str).unwrap_or("") {
                        "text" => {
                            if let Some(t) = block.get("text").and_then(Value::as_str) {
                                tracker.record_full_text(t);
                                if snap.task_kind == LocalAgentTaskKind::HandoffPlan {
                                    advance_phase(snap, LocalAgentPhase::Check);
                                }
                                let cleaned = clamp_line(t, 240);
                                if !cleaned.is_empty() {
                                    tracker.last_agent_text = Some(cleaned.clone());
                                    push_activity(snap, tracker, "message", cleaned, None, None);
                                }
                            }
                        }
                        "tool_use" => {
                            if let Some(name) = block.get("name").and_then(Value::as_str) {
                                let call_id = block.get("id").and_then(Value::as_str);
                                if let Some(id) = call_id {
                                    let failed = block
                                        .get("input")
                                        .and_then(|i| i.get("failed"))
                                        .and_then(Value::as_bool)
                                        .unwrap_or(false);
                                    tracker.pending_calls.insert(id.to_string(), (name.to_string(), failed));
                                }
                                apply_tool_call(snap, tracker, folder, name, block.get("input"), call_id);
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        "user" => {
            let refused_ids = refused_call_ids(&val);
            if let Some(content) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            {
                for block in content {
                    if block.get("type").and_then(Value::as_str) == Some("tool_result") {
                        let mut text = String::new();
                        if let Some(s) = block.get("content").and_then(Value::as_str) {
                            text.push_str(s);
                        } else if let Some(arr) = block.get("content").and_then(Value::as_array) {
                            for item in arr {
                                if let Some(s) = item.get("text").and_then(Value::as_str) {
                                    text.push_str(s);
                                    text.push('\n');
                                }
                            }
                        }
                        inspect_tool_result_text(snap, tracker, &text);
                        let call_id = block.get("tool_use_id").and_then(Value::as_str);
                        let is_error = block.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                        if let Some(id) = call_id {
                            let refused = is_error && refused_ids.contains(&id);
                            finish_tool_activity(snap, tracker, id, is_error, refused, &text);
                        }
                        let pending = call_id.and_then(|id| tracker.pending_calls.remove(id));
                        if let Some((name, input_failed)) = pending {
                            apply_tool_result(snap, tracker, &name, input_failed, is_error, None, &text);
                        }
                    }
                }
            }
        }
        "result" => {
            if let Some(denials) = val.get("permission_denials").and_then(Value::as_array) {
                apply_permission_denials(snap, tracker, denials);
            }
            let is_err = val.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            let raw_result = val
                .get("result")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty());
            if let Some(raw) = raw_result {
                if !is_err {
                    tracker.record_full_text(raw);
                }
            }
            let result_text = raw_result.map(|s| clamp_line(s, 320));
            if let Some(ref t) = result_text {
                tracker.last_agent_text = Some(t.clone());
            }
            if is_err {
                tracker.explicit_error =
                    result_text.or_else(|| Some("Claude Code reported a run error.".to_string()));
            }
            // Claude Code's last event. The verdict replaces this once it exits.
            if snap.state == LocalAgentRunState::Running {
                snap.headline = "Finishing…".to_string();
                snap.detail = None;
            }
        }
        _ => {}
    }
}

/// The files a Codex `file_change` item names, relative to the folder, or
/// "repository files" when it names none.
fn codex_changed_paths(folder: &Path, item: &Value) -> String {
    let paths: Vec<String> = item
        .get("changes")
        .and_then(Value::as_array)
        .map(|changes| {
            changes
                .iter()
                .filter_map(|c| c.get("path").and_then(Value::as_str))
                .map(|p| rel_display(folder, p))
                .collect()
        })
        .unwrap_or_default();
    match paths.as_slice() {
        [] => "repository files".to_string(),
        [one] => one.clone(),
        [first, rest @ ..] => format!("{first} and {} more", rest.len()),
    }
}

pub(super) fn apply_codex_stream_line(
    snap: &mut LocalAgentRunSnapshot,
    tracker: &mut StreamTracker,
    folder: &Path,
    line: &str,
) {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        tracker.last_agent_text = Some(clamp_line(line, 240));
        return;
    };

    let event_type = val.get("type").and_then(Value::as_str).unwrap_or("");
    match event_type {
        "thread.started" | "turn.started" => note_agent_started(snap),
        "item.started" | "item.completed" => {
            note_agent_started(snap);
            let Some(item) = val.get("item") else {
                return;
            };
            let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
            let item_id = item.get("id").and_then(Value::as_str);
            let status = item.get("status").and_then(Value::as_str);
            match item_type {
                "agent_message" if event_type == "item.completed" => {
                    if let Some(text) = item.get("text").and_then(Value::as_str) {
                        tracker.record_full_text(text);
                        if snap.task_kind == LocalAgentTaskKind::HandoffPlan {
                            advance_phase(snap, LocalAgentPhase::Check);
                        }
                        let cleaned = clamp_line(text, 240);
                        if !cleaned.is_empty() {
                            tracker.last_agent_text = Some(cleaned.clone());
                            push_activity(snap, tracker, "message", cleaned, None, None);
                        }
                    }
                }
                "mcp_tool_call" => {
                    if event_type == "item.started" {
                        let tool = item
                            .get("tool")
                            .or_else(|| item.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or("mcp_tool");
                        apply_tool_call(snap, tracker, folder, tool, item.get("arguments"), item_id);
                    } else {
                        let tool = item
                            .get("tool")
                            .or_else(|| item.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or("mcp_tool");
                        let res = item.get("result");
                        let mut text = String::new();
                        if let Some(content) = res.and_then(|r| r.get("content")).and_then(Value::as_array) {
                            for block in content {
                                if let Some(s) = block.get("text").and_then(Value::as_str) {
                                    text.push_str(s);
                                    text.push('\n');
                                }
                            }
                        }
                        inspect_tool_result_text(snap, tracker, &text);
                        let is_error = matches!(status, Some("failed" | "declined"))
                            || item.get("error").is_some_and(|e| !e.is_null())
                            || res
                                .and_then(|r| r.get("isError").or_else(|| r.get("is_error")))
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                        let input_failed = item
                            .get("arguments")
                            .and_then(|a| a.get("failed"))
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let structured =
                            res.and_then(|r| r.get("structured_content").or_else(|| r.get("structuredContent")));
                        let reason = item
                            .get("error")
                            .and_then(|e| e.get("message").or(Some(e)))
                            .and_then(Value::as_str)
                            .unwrap_or(&text)
                            .to_string();
                        if let Some(id) = item_id {
                            finish_tool_activity(snap, tracker, id, is_error, false, &reason);
                        }
                        apply_tool_result(snap, tracker, tool, input_failed, is_error, structured, &text);
                    }
                    if let Some(res) = item.get("result").filter(|_| event_type == "item.completed") {
                        if let Some(pid) = res
                            .get("structured_content")
                            .or_else(|| res.get("structuredContent"))
                            .and_then(|sc| sc.get("projectId"))
                            .and_then(Value::as_str)
                        {
                            tracker.created_project_id = Some(pid.to_string());
                            snap.created_project_id = Some(pid.to_string());
                        }
                    }
                }
                "file_change" if event_type == "item.started" => {
                    advance_phase(snap, LocalAgentPhase::Manifest);
                    snap.headline = "Updating repository files…".to_string();
                }
                // Codex reports a patch as `completed` or `failed`
                // (`PatchApplyStatus` in codex-rs `exec_events.rs`). Only
                // `completed` counts as a write.
                "file_change" => {
                    let target = codex_changed_paths(folder, item);
                    let text = if status == Some("completed") {
                        tracker.saw_repo_write = true;
                        advance_phase(snap, LocalAgentPhase::Manifest);
                        format!("Updated {target}")
                    } else {
                        tracker.failed_writes += 1;
                        format!("Could not update {target}")
                    };
                    push_activity(snap, tracker, "tool", text, None, Some("fileCode"));
                }
                "command_execution" => {
                    tracker.ran_command = true;
                    let Some(cmd) = item.get("command").and_then(Value::as_str) else {
                        return;
                    };
                    let shown = clamp_line(cmd, 56);
                    if event_type == "item.started" {
                        advance_phase(snap, LocalAgentPhase::Check);
                        snap.headline = "Running verification command…".to_string();
                        snap.detail = Some(clamp_line(cmd, 64));
                        long_tool_activity(
                            snap,
                            tracker,
                            item_id,
                            format!("Running `{shown}`"),
                            format!("Ran `{shown}`"),
                            format!("Command `{shown}` failed"),
                            format!("Could not run `{shown}`: not allowed"),
                            Some("terminal"),
                        );
                        return;
                    }
                    if !item_id.is_some_and(|id| tracker.pending_activities.contains_key(id)) {
                        // No start event was seen for this command.
                        wait_for_tool_result(
                            snap,
                            tracker,
                            Some(item_id.unwrap_or("codex-command")),
                            None,
                            format!("Ran `{shown}`"),
                            format!("Command `{shown}` failed"),
                            format!("Could not run `{shown}`: not allowed"),
                            Some("terminal"),
                        );
                    }
                    let id = item_id.unwrap_or("codex-command");
                    // Codex marks a command its approval policy refused as
                    // `declined` (`CommandExecutionStatus` in codex-rs
                    // `exec_events.rs`).
                    if status == Some("declined") {
                        if let Some(entry) = tracker.pending_activities.remove(id) {
                            let refused = entry.refused.clone();
                            settle_tool_activity(snap, tracker, &entry, refused, None);
                        }
                        return;
                    }
                    let exit_code = item.get("exit_code").and_then(Value::as_i64);
                    let failed = status == Some("failed") || exit_code.is_some_and(|c| c != 0);
                    // The last line of the command's output says why it failed.
                    let output = item.get("aggregated_output").and_then(Value::as_str).unwrap_or("");
                    let last_line = output.lines().rev().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
                    finish_tool_activity(snap, tracker, id, failed, false, last_line);
                }
                _ => {}
            }
        }
        "error" | "turn.failed" => {
            let msg = val
                .get("message")
                .or_else(|| val.get("error").and_then(|e| e.get("message")))
                .and_then(Value::as_str)
                .unwrap_or("Codex reported an error.");
            tracker.explicit_error = Some(clamp_line(msg, 320));
        }
        _ => {}
    }
}
