//! Prompt construction for each local coding-agent task kind.

use std::path::Path;

use super::git::change_request_steps;
use super::{clamp_line, json_quote, LocalAgentTaskKind, LocalAgentTaskOptions};

fn build_handoff_args_hint(task: &LocalAgentTaskOptions) -> String {
    let mut parts = Vec::new();
    if let Some(pid) = task.project_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("`projectId`: `\"{pid}\"`"));
    } else if let Some(ds_id) = task
        .design_system_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        parts.push(format!("`designSystemId`: `\"{ds_id}\"`"));
    }
    if !task.selected_state_ids.is_empty() {
        let quoted = task
            .selected_state_ids
            .iter()
            .map(|s| format!("\"{s}\""))
            .collect::<Vec<_>>()
            .join(", ");
        parts.push(format!("`selectedStateIds`: `[{quoted}]`"));
    }
    if let Some(brief) = task.prompt.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let clean = clamp_line(brief, 400);
        parts.push(format!("`brief`: `{}`", serde_json::to_string(&clean).unwrap_or_default()));
    }
    if task.kind == LocalAgentTaskKind::HandoffCode {
        if let Some(folder) = task.assets_folder.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let clean = clamp_line(folder, 200);
            parts.push(format!("`assetsFolder`: `{}`", json_quote(&clean)));
        }
    }
    parts.join(", ")
}

/// The most transitions a handoff prompt lists. The specification from
/// `read_handoff_context` lists every one.
const MAX_PROMPT_TRANSITIONS: usize = 60;

/// The sentence that limits a handoff to the journey's own transitions, so
/// the agent does not add navigation the design does not have.
fn handoff_transitions_clause(task: &LocalAgentTaskOptions) -> String {
    let Some(list) = task.transitions.as_ref() else {
        return String::new();
    };
    let lines: Vec<String> = list
        .iter()
        .map(|t| clamp_line(t, 160))
        .filter(|t| !t.is_empty())
        .collect();
    if lines.is_empty() {
        return " The journey has no transitions, so do not add any navigation between screens.".to_string();
    }
    let more = lines.len().saturating_sub(MAX_PROMPT_TRANSITIONS);
    let shown = lines
        .iter()
        .take(MAX_PROMPT_TRANSITIONS)
        .map(|l| json_quote(l))
        .collect::<Vec<_>>()
        .join("; ");
    let tail = if more > 0 {
        format!(" and {more} more listed in the specification")
    } else {
        String::new()
    };
    format!(
        " The journey has these transitions: {shown}{tail}. Build only these transitions. \
         Do not add any other navigation between screens, such as a Back link."
    )
}

/// Who runs the task and in which folder, for the prompt.
pub(super) struct PromptAgent<'a> {
    /// The coding agent's name, for example "Claude Code". The agent passes it
    /// to Statecraft as `agentName`, and the run page shows it.
    pub(super) label: &'a str,
    /// The folder's name, used when there is no repository address.
    pub(super) folder_name: &'a str,
    /// Statecraft makes the branch, commit, push and request for a change
    /// request, so the agent only edits files. See [`crate::change_request_git`].
    pub(super) git_by_statecraft: bool,
}

impl PromptAgent<'_> {
    /// Whether Statecraft opens another app (Cursor or Claude Desktop) and ends
    /// the run at once, rather than running a CLI subprocess it can follow up.
    fn is_external(&self) -> bool {
        matches!(self.label, "Cursor" | "Claude Desktop")
    }
}

pub(super) fn build_task_prompt(
    workspace_ref: Option<&str>,
    task: &LocalAgentTaskOptions,
    folder_for_desktop: Option<&Path>,
    is_scratch: bool,
    agent: &PromptAgent<'_>,
) -> String {
    let ws = workspace_ref.map(str::trim).filter(|s| !s.is_empty());
    let label = json_quote(agent.label);
    let source_args = match task.repo_url.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
        Some(url) => {
            let branch = task
                .repo_branch
                .as_deref()
                .map(str::trim)
                .filter(|b| !b.is_empty())
                .map(|b| format!(", branch {}", json_quote(b)))
                .unwrap_or_default();
            format!("repoUrl {}{branch}", json_quote(url))
        }
        None => format!("folderName {}", json_quote(agent.folder_name)),
    };
    let ws_arg = ws.map(|w| format!(", workspaceId {}", json_quote(w))).unwrap_or_default();
    let target_clause = match folder_for_desktop {
        Some(folder) if !is_scratch => format!("the repository at `{}`", folder.display()),
        _ => "this repository".to_string(),
    };

    match task.kind {
        LocalAgentTaskKind::DesignSystemImport => {
            let ws_clause = match ws {
                Some(w) => format!(" into Statecraft workspace `{w}`"),
                None => " into Statecraft".to_string(),
            };
            let repo_clause = match task.repo_url.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
                Some(url) => {
                    let branch = task
                        .repo_branch
                        .as_deref()
                        .map(str::trim)
                        .filter(|b| !b.is_empty())
                        .map(|b| format!(", branch `{b}`"))
                        .unwrap_or_default();
                    format!(
                        " The repository's address is `{url}`{branch}. Add it to `statecraft.yaml` as the `repo:` block, exactly as given."
                    )
                }
                None => String::new(),
            };
            format!(
                "Import {target_clause}'s React or Vue components{ws_clause} using the `statecraft` MCP server: \
                 1) call `start_design_system_import` with agentName {label}, {source_args}{ws_arg}, and give the user the run link it returns; \
                 2) call `design_system_guide`, inspect the codebase and write `statecraft.yaml` (`source: {{ live: true }}`); \
                 3) run `check_local_design_system` with the runId until it passes (fixing any schema, alias, CSS, or frame provider issues), calling `report_import_progress` with a short line at each step; \
                 4) call `wait_for_user` with the runId, again each time it says \"waiting\", while the user reviews the import in Statecraft; on \"change\", make the changes, check again and wait again; \
                 5) only when it says \"publish\", call `publish_local_design_system` with the runId.{repo_clause}"
            )
        }
        LocalAgentTaskKind::JourneyImport => {
            let name_hint = task
                .project_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|n| format!(" Name the project `{n}`."))
                .unwrap_or_default();
            let focus = task
                .prompt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("the primary user flow in this application");
            let ds_arg = task
                .design_system_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|d| format!(", designSystemId {}", json_quote(d)))
                .unwrap_or_default();
            let journey_arg = task
                .project_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|n| format!(", journeyName {}", json_quote(n)))
                .unwrap_or_default();
            format!(
                "Import a user journey from {target_clause} into Statecraft using the `statecraft` MCP server (do not modify repository files): \
                 1) call `journey_import_guide` first; \
                 2) call `start_journey_import` with agentName {label}, {source_args}{ws_arg}{ds_arg}{journey_arg}, and give the user the run link it returns. Pass journeyName when the request below names a single journey. Without a journey name, propose the main journeys with `propose_journeys` and call `wait_for_user` (again each time it says \"waiting\") until the user picks; \
                 3) inspect {target_clause}'s routes, pages, layout chrome, and copy for: {focus}; \
                 4) for each journey, call `create_project` with that journey's runId.{name_hint} \
                 5) call `read_design_system` on the new `projectId` and author each key screen in the flow via `commit_state` (using only components in `scope:`), calling `report_import_progress` with a short line as you go; \
                 6) wire interactive transitions (`data-transition`) across states via `commit_transition` and `commit_state`; \
                 7) call `finish_import` with the runId and a one-line summary, then call `editor_link` and summarize the imported states."
            )
        }
        LocalAgentTaskKind::HandoffPlan => {
            let args_hint = build_handoff_args_hint(task);
            let repo_step = if is_scratch {
                "Do not access local files; ground the plan strictly in the Statecraft specification.".to_string()
            } else {
                format!(
                    "Inspect {target_clause} read-only (do not modify any files) to match existing routes, component conventions, state management, and tests, citing concrete file paths."
                )
            };
            let transitions = handoff_transitions_clause(task);
            format!(
                "Produce a complete Markdown implementation plan from Statecraft using the `statecraft` MCP server: \
                 1) call `read_handoff_context` with {{ {args_hint} }}; \
                 2) {repo_step}{transitions} \
                 3) return ONLY the polished Markdown implementation plan (Summary, Files to Create or Modify, Screen & Transition Breakdown, Edge Cases & Review Comments, Verification Steps) as the final response."
            )
        }
        LocalAgentTaskKind::HandoffCode => {
            let args_hint = build_handoff_args_hint(task);
            let steps = match task.change_request.as_ref() {
                Some(_) if agent.git_by_statecraft => "4) run the repository's existing typecheck/build/test commands to verify the implementation compiles cleanly. Do not create branches or commits, and do not push: Statecraft does that when you finish; \
                     5) end with a summary of the change. Make its first line a short title for the commit, under 72 characters, then list the modified files and the verification results."
                    .to_string(),
                Some(cr) => format!(
                    "4) run the repository's existing typecheck/build/test commands to verify the implementation compiles cleanly; \
                     {}",
                    change_request_steps(cr)
                ),
                None => "4) run the repository's existing typecheck/build/test commands to verify the implementation compiles cleanly (do not create git commits or push branches unless explicitly requested in the brief); \
                         5) summarize the modified files and verification results."
                    .to_string(),
            };
            let transitions = handoff_transitions_clause(task);
            format!(
                "Implement this Statecraft design in {target_clause} using the `statecraft` MCP server: \
                 1) call `read_handoff_context` with {{ {args_hint} }}; \
                 2) inspect {target_clause}'s existing architecture, routing, styling, and component conventions; \
                 3) copy the design's images with `save_handoff_images` when the specification lists any, then implement the screens, states, transitions, and open review comments idiomatically in the working tree.{transitions} \
                 {steps}"
            )
        }
        LocalAgentTaskKind::ComponentEdits => {
            let ds_id = task
                .design_system_id
                .as_deref()
                .map(str::trim)
                .unwrap_or("");
            let ws_arg = ws
                .map(|w| format!(", \"workspaceId\": \"{w}\""))
                .unwrap_or_default();
            // For CLI agents, Statecraft clears the ported edits itself after
            // the publish, with the times it read before the run. External
            // apps (Cursor, Claude Desktop) carry on after Statecraft returns,
            // so their prompt passes `clearPendingEditsFor` directly.
            let clear = task.clear_pending_edits.unwrap_or(true);
            let clear_flag = match &task.clear_pending_edits_for {
                Some(edits) if !edits.is_empty() && agent.is_external() && clear => {
                    let names: Vec<&str> = edits.iter().map(|e| e.name.as_str()).collect();
                    format!(
                        ", \"clearPendingEditsFor\": {}",
                        serde_json::to_string(&names).unwrap_or_else(|_| "[]".to_string())
                    )
                }
                Some(edits) if !edits.is_empty() => String::new(),
                _ if clear => ", \"clearPendingEdits\": true".to_string(),
                _ => String::new(),
            };
            let brief_suffix = task
                .prompt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|b| format!(" Extra instructions: {b}"))
                .unwrap_or_default();
            format!(
                "Port the pending visual component edits for designSystemId `{ds_id}` into {target_clause} and publish the updated live bundle using the `statecraft` MCP server: \
                 1) call `list_pending_component_edits` with {{ \"designSystemId\": \"{ds_id}\" }}; \
                 2) inspect each edited component's source file in {target_clause} alongside its baseline snapshot, edited specimen code, and open review comments, and apply the visual/prop updates cleanly (updating `statecraft.yaml` snippets or prop definitions if prop signatures changed); \
                 3) verify the bundle with `check_local_design_system` against `statecraft.yaml`, fixing any build or headless render errors; \
                 4) publish the updated bundle with `publish_local_design_system` passing `{{ \"manifestPath\": \"statecraft.yaml\"{ws_arg}{clear_flag} }}`.{brief_suffix}"
            )
        }
        LocalAgentTaskKind::EditorChat => {
            let pid = task.project_id.as_deref().map(str::trim).unwrap_or("");
            let selected_hint = if task.selected_state_ids.is_empty() {
                String::new()
            } else {
                format!(
                    " Currently selected state id(s) on the canvas: {}.",
                    task.selected_state_ids.join(", ")
                )
            };
            let user_request = task
                .prompt
                .as_deref()
                .map(str::trim)
                .unwrap_or("Inspect the project and summarize its current states.");
            format!(
                "Act as the in-editor Statecraft design assistant for project `{pid}`.{selected_hint} \
                 Use ONLY the `statecraft` MCP tools (`read_design_system`, `read_project`, `commit_state`, `delete_state`, `commit_transition`, `delete_transition`, `get_render_errors`). \
                 Before writing or modifying states, call `read_design_system` and `read_project` so every state strictly obeys the design system's `scope:` and authoring rules. \
                 Changes made via `commit_state` and `commit_transition` appear live on the open canvas; do not call `editor_link`. \
                 Reply concisely in Markdown.\n\nRequest:\n{user_request}"
            )
        }
        LocalAgentTaskKind::ComponentImport
        | LocalAgentTaskKind::Trace
        | LocalAgentTaskKind::FigmaImport
        | LocalAgentTaskKind::Proposal
        | LocalAgentTaskKind::Export
        | LocalAgentTaskKind::PrReview
        | LocalAgentTaskKind::JourneyRun => worker_task_prompt(task),
    }
}

/// What a worker run is, in the prompt.
pub(super) fn worker_task_label(kind: LocalAgentTaskKind) -> &'static str {
    match kind {
        LocalAgentTaskKind::ComponentImport => "component import",
        LocalAgentTaskKind::Trace => "trace",
        LocalAgentTaskKind::FigmaImport => "Figma import",
        LocalAgentTaskKind::Proposal => "implementation plan",
        LocalAgentTaskKind::Export => "code export",
        LocalAgentTaskKind::PrReview => "pull request review",
        LocalAgentTaskKind::JourneyRun => "journey import",
        _ => "run",
    }
}

/// The prompt for a worker run: read each task Statecraft publishes, do it
/// with the task's tools, and finish it. See [`is_worker_task`].
pub(super) fn worker_task_prompt(task: &LocalAgentTaskOptions) -> String {
    let run = json_quote(task.statecraft_run_id.as_deref().map(str::trim).unwrap_or(""));
    let label = worker_task_label(task.kind);
    format!(
        "Carry out the model part of the Statecraft {label} run {run} using the `statecraft` MCP server. Statecraft does the rest of the run. \
         1) Call `read_run_task` with {{ \"runId\": {run} }}. Call it again each time it says \"waiting\". \
         2) When it returns a task, follow the task's instructions. Call the task's tools only through `call_run_tool`, with the runId, the taskId, the tool name and its input. When a call is still running, call `wait_run_tool` with its callId. \
         3) When the task is done, call `finish_run_task` with the runId, the taskId and a one-line summary. Then go back to step 1. \
         4) Stop when `read_run_task` says \"stop\". Do not read or change files on this computer."
    )
}

/// The task prompt for an agent that works on a copy of the folder.
/// Without installed packages in the copy, the build check cannot run, so the
/// prompt tells the agent not to try.
pub(super) fn copy_prompt(prompt: &str, copy: &Path, has_installed_packages: bool) -> String {
    let no_check = if has_installed_packages {
        ""
    } else {
        " The copy has no installed packages, so do not run the typecheck, build or tests, and do not install packages. \
         Statecraft tells the user the check was skipped."
    };
    format!(
        "{prompt}\n\nThe repository is a copy at `{}`. Work only inside it, and pass that path as `repoRoot`. \
         Statecraft shows the user your changes and writes them to their folder only if they approve.{no_check}",
        copy.display()
    )
}
