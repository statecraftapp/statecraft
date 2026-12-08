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

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::watch;

use crate::auth;
use crate::locks::lock_recover;
use crate::mcp_config;

const MAX_RESULT_TEXT_BYTES: usize = 65_536;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum LocalAgentTaskKind {
    #[default]
    DesignSystemImport,
    JourneyImport,
    HandoffPlan,
    HandoffCode,
    ComponentEdits,
    EditorChat,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentTaskOptions {
    #[serde(default)]
    pub kind: LocalAgentTaskKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub design_system_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub selected_state_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clear_pending_edits: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalAgentRunState {
    Running,
    LaunchedExternal,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalAgentPhase {
    Survey,
    Manifest,
    Check,
    Publish,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentActivity {
    pub id: String,
    /// `"phase" | "tool" | "message"` — maps directly onto Chalk's `ActivityEntry`.
    pub kind: String,
    pub at: f64,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentRunSnapshot {
    pub run_id: String,
    #[serde(default)]
    pub task_kind: LocalAgentTaskKind,
    pub client_id: String,
    pub client_label: String,
    pub folder: String,
    pub repo_name: String,
    pub started_at_ms: f64,
    pub updated_at_ms: f64,
    pub state: LocalAgentRunState,
    pub phase: LocalAgentPhase,
    pub headline: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_text: Option<String>,
    pub activities: Vec<LocalAgentActivity>,
}

pub struct RunningAgentHandle {
    snapshot: Arc<Mutex<LocalAgentRunSnapshot>>,
    cancel_tx: watch::Sender<bool>,
}

impl RunningAgentHandle {
    pub fn snapshot(&self) -> LocalAgentRunSnapshot {
        lock_recover(&self.snapshot).clone()
    }

    pub fn cancel(&self) {
        let _ = self.cancel_tx.send(true);
        let mut snap = lock_recover(&self.snapshot);
        if matches!(
            snap.state,
            LocalAgentRunState::Running | LocalAgentRunState::LaunchedExternal
        ) {
            snap.state = LocalAgentRunState::Cancelled;
            snap.headline = "Cancelled.".to_string();
            snap.detail = None;
            snap.updated_at_ms = now_ms();
        }
    }
}

pub struct StartAgentImportSpec {
    pub run_id: Option<String>,
    pub client_id: String,
    pub folder: Option<PathBuf>,
    pub workspace_ref: Option<String>,
    pub task: LocalAgentTaskOptions,
    pub statecraft_bin: Option<PathBuf>,
    pub on_update: Option<Arc<dyn Fn(&LocalAgentRunSnapshot) + Send + Sync>>,
}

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
    parts.join(", ")
}

fn build_task_prompt(
    workspace_ref: Option<&str>,
    task: &LocalAgentTaskOptions,
    folder_for_desktop: Option<&Path>,
    is_scratch: bool,
) -> String {
    let ws = workspace_ref.map(str::trim).filter(|s| !s.is_empty());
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
            format!(
                "Import {target_clause}'s React or Vue components{ws_clause} using the `statecraft` MCP server: \
                 call `design_system_guide` first, inspect the codebase and write `statecraft.yaml` (`source: {{ live: true }}`), \
                 verify it with `check_local_design_system` (fixing any schema, alias, CSS, or frame provider issues until clean), \
                 and publish it with `publish_local_design_system`."
            )
        }
        LocalAgentTaskKind::JourneyImport => {
            let ws_hint = ws
                .map(|w| format!("workspaceId `{w}`"))
                .unwrap_or_else(|| "the user's workspace from `list_workspaces`".to_string());
            let ds_hint = task
                .design_system_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|d| format!("designSystemId `{d}`"))
                .unwrap_or_else(|| "an installed design system from `list_workspaces` (or import the repository's components first if none exists)".to_string());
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
            format!(
                "Import a user journey from {target_clause} into Statecraft using the `statecraft` MCP server (do not modify repository files): \
                 1) call `journey_import_guide` first; \
                 2) inspect {target_clause}'s routes, pages, layout chrome, and copy for: {focus}; \
                 3) create a new project via `create_project` using {ws_hint} and {ds_hint}.{name_hint} \
                 4) call `read_design_system` on the new `projectId` and author each key screen in the flow via `commit_state` (using only components in `scope:`); \
                 5) wire interactive transitions (`data-transition`) across states via `commit_transition` and `commit_state`; \
                 6) call `editor_link` and summarize the imported states."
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
            format!(
                "Produce a complete Markdown implementation plan from Statecraft using the `statecraft` MCP server: \
                 1) call `read_handoff_context` with {{ {args_hint} }}; \
                 2) {repo_step} \
                 3) return ONLY the polished Markdown implementation plan (Summary, Files to Create or Modify, Screen & Transition Breakdown, Edge Cases & Review Comments, Verification Steps) as the final response."
            )
        }
        LocalAgentTaskKind::HandoffCode => {
            let args_hint = build_handoff_args_hint(task);
            format!(
                "Implement this Statecraft design in {target_clause} using the `statecraft` MCP server: \
                 1) call `read_handoff_context` with {{ {args_hint} }}; \
                 2) inspect {target_clause}'s existing architecture, routing, styling, and component conventions; \
                 3) implement the screens, states, transitions, and open review comments idiomatically in the working tree; \
                 4) run the repository's existing typecheck/build/test commands to verify the implementation compiles cleanly (do not create git commits or push branches unless explicitly requested in the brief); \
                 5) summarize the modified files and verification results."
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
            let clear_flag = if task.clear_pending_edits.unwrap_or(true) {
                ", \"clearPendingEdits\": true"
            } else {
                ""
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
    }
}

fn percent_encode_query(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 2);
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn open_os_target(target: &str, app_name: Option<&str>) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if let Some(app) = app_name {
            cmd.arg("-a").arg(app);
        }
        cmd.arg(target);
        let status = cmd
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .context("invoking macOS `open`")?;
        if !status.success() {
            bail!("macOS `open` exited with {status}");
        }
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    {
        let _ = app_name;
        std::process::Command::new("xdg-open")
            .arg(target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .context("invoking `xdg-open`")?;
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        let _ = app_name;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", target])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .context("invoking Windows `start`")?;
        return Ok(());
    }
    #[allow(unreachable_code)]
    Ok(())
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
    }
}

fn external_detail_for(task_kind: LocalAgentTaskKind, app_label: &str) -> String {
    match task_kind {
        LocalAgentTaskKind::DesignSystemImport => format!(
            "Press Enter in {app_label} to start — this screen opens Projects automatically once published."
        ),
        LocalAgentTaskKind::JourneyImport => format!(
            "Press Enter in {app_label} to import the journey into a new Statecraft project."
        ),
        LocalAgentTaskKind::HandoffPlan => format!(
            "Press Enter in {app_label} to generate the implementation plan."
        ),
        LocalAgentTaskKind::HandoffCode => format!(
            "Press Enter in {app_label} to implement the Statecraft design in the repository."
        ),
        LocalAgentTaskKind::ComponentEdits => format!(
            "Press Enter in {app_label} to apply the pending component edits and republish."
        ),
        LocalAgentTaskKind::EditorChat => format!(
            "Press Enter in {app_label} to run the request against the open project."
        ),
    }
}

/// Start an in-app coding-agent task run (or launch a GUI agent via deeplink).
/// Returns a handle for reading live snapshots or cancelling, plus a future that
/// resolves when the subprocess (if any) finishes.
pub fn start(
    spec: StartAgentImportSpec,
) -> Result<(
    RunningAgentHandle,
    std::pin::Pin<Box<dyn std::future::Future<Output = LocalAgentRunSnapshot> + Send>>,
)> {
    let label = client_label_for(&spec.client_id)?;
    let task_kind = spec.task.kind;

    let (folder, is_scratch) = match spec.folder.as_deref() {
        Some(raw) if !raw.as_os_str().is_empty() => (validate_import_folder(raw)?, false),
        _ if matches!(
            task_kind,
            LocalAgentTaskKind::EditorChat | LocalAgentTaskKind::HandoffPlan
        ) =>
        {
            (ensure_agent_scratch_dir()?, true)
        }
        _ => bail!("Choose a repository folder first."),
    };

    let repo_name = if is_scratch {
        match task_kind {
            LocalAgentTaskKind::EditorChat => "Canvas chat".to_string(),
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
        phase: LocalAgentPhase::Survey,
        headline: format!("Starting {label}…"),
        detail: Some(initial_detail_for(task_kind, &repo_name, is_scratch)),
        error: None,
        created_project_id: None,
        result_text: None,
        activities: vec![LocalAgentActivity {
            id: "act-0".to_string(),
            kind: "phase".to_string(),
            at: started_at_ms,
            text: if is_scratch {
                format!("Started {label}")
            } else {
                format!("Started {label} in {repo_name}")
            },
            detail: (!is_scratch).then(|| folder.display().to_string()),
            icon: None,
        }],
    };

    let snapshot = Arc::new(Mutex::new(initial.clone()));
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let handle = RunningAgentHandle {
        snapshot: Arc::clone(&snapshot),
        cancel_tx,
    };

    if let Some(cb) = spec.on_update.as_ref() {
        cb(&initial);
    }

    match spec.client_id.as_str() {
        "cursor" => {
            let prompt = build_task_prompt(
                spec.workspace_ref.as_deref(),
                &spec.task,
                None,
                is_scratch,
            );
            let deeplink = format!(
                "cursor://anysphere.cursor-deeplink/prompt?text={}",
                percent_encode_query(&prompt)
            );
            if !is_scratch {
                let _ = open_os_target(&folder.display().to_string(), Some("Cursor"));
            }
            open_os_target(&deeplink, None)
                .context("opening Cursor prompt deeplink (`cursor://`)")?;

            let mut snap = lock_recover(&snapshot);
            snap.state = LocalAgentRunState::LaunchedExternal;
            snap.phase = LocalAgentPhase::Publish;
            snap.headline = "Opened in Cursor.".to_string();
            snap.detail = Some(external_detail_for(task_kind, "Cursor Composer"));
            let ts = now_ms();
            snap.updated_at_ms = ts;
            snap.activities.push(LocalAgentActivity {
                id: "act-1".to_string(),
                kind: "tool".to_string(),
                at: ts,
                text: "Opened Cursor with prompt pre-filled".to_string(),
                detail: None,
                icon: Some("laptop".to_string()),
            });
            let done_snap = snap.clone();
            drop(snap);
            if let Some(cb) = spec.on_update.as_ref() {
                cb(&done_snap);
            }
            return Ok((handle, Box::pin(async move { done_snap })));
        }
        "claude-desktop" => {
            let prompt = build_task_prompt(
                spec.workspace_ref.as_deref(),
                &spec.task,
                Some(&folder),
                is_scratch,
            );
            let deeplink = format!("claude://new?q={}", percent_encode_query(&prompt));
            open_os_target(&deeplink, None)
                .context("opening Claude Desktop deeplink (`claude://`)")?;

            let mut snap = lock_recover(&snapshot);
            snap.state = LocalAgentRunState::LaunchedExternal;
            snap.phase = LocalAgentPhase::Publish;
            snap.headline = "Opened in Claude Desktop.".to_string();
            snap.detail = Some(external_detail_for(task_kind, "Claude Desktop"));
            let ts = now_ms();
            snap.updated_at_ms = ts;
            snap.activities.push(LocalAgentActivity {
                id: "act-1".to_string(),
                kind: "tool".to_string(),
                at: ts,
                text: "Opened Claude Desktop with prompt pre-filled".to_string(),
                detail: None,
                icon: Some("laptop".to_string()),
            });
            let done_snap = snap.clone();
            drop(snap);
            if let Some(cb) = spec.on_update.as_ref() {
                cb(&done_snap);
            }
            return Ok((handle, Box::pin(async move { done_snap })));
        }
        _ => {}
    }

    let cli_bin = mcp_config::find_agent_cli_binary(&spec.client_id, None).ok_or_else(|| {
        anyhow::anyhow!(
            "{label} CLI executable was not found on this machine. Install `{}` first or pick another coding agent.",
            if spec.client_id == "claude-code" { "claude" } else { "codex" }
        )
    })?;

    let prompt = build_task_prompt(spec.workspace_ref.as_deref(), &spec.task, None, is_scratch);
    let snap_for_task = Arc::clone(&snapshot);
    let client_id = spec.client_id;
    let on_update = spec.on_update;

    let fut = Box::pin(async move {
        run_cli_subprocess(
            &client_id,
            task_kind,
            is_scratch,
            &cli_bin,
            &statecraft_cmd,
            &folder,
            &prompt,
            snap_for_task,
            cancel_rx,
            on_update,
        )
        .await
    });

    Ok((handle, fut))
}

fn configure_claude_args(
    cmd: &mut Command,
    task_kind: LocalAgentTaskKind,
    is_scratch: bool,
    inline_mcp: &str,
    prompt: &str,
) {
    cmd.args([
        "-p",
        "--verbose",
        "--output-format",
        "stream-json",
        "--no-session-persistence",
        "--permission-mode",
        "dontAsk",
        "--strict-mcp-config",
        "--mcp-config",
        inline_mcp,
    ]);

    match task_kind {
        LocalAgentTaskKind::DesignSystemImport => {
            cmd.args([
                "--tools",
                "Read,Glob,Grep,Write,Edit",
                "--allowedTools",
                "Read",
                "Glob",
                "Grep",
                "Write(statecraft.yaml)",
                "Edit(statecraft.yaml)",
                "Write(**/statecraft.yaml)",
                "Edit(**/statecraft.yaml)",
                "mcp__statecraft__*",
            ]);
        }
        LocalAgentTaskKind::JourneyImport => {
            cmd.args([
                "--tools",
                "Read,Glob,Grep",
                "--allowedTools",
                "Read",
                "Glob",
                "Grep",
                "mcp__statecraft__*",
            ]);
        }
        LocalAgentTaskKind::HandoffPlan => {
            if is_scratch {
                cmd.args(["--tools", "", "--allowedTools", "mcp__statecraft__*"]);
            } else {
                cmd.args([
                    "--tools",
                    "Read,Glob,Grep",
                    "--allowedTools",
                    "Read",
                    "Glob",
                    "Grep",
                    "mcp__statecraft__*",
                ]);
            }
        }
        LocalAgentTaskKind::HandoffCode => {
            cmd.args([
                "--tools",
                "Read,Glob,Grep,Write,Edit,Bash",
                "--allowedTools",
                "Read",
                "Glob",
                "Grep",
                "Write",
                "Edit",
                "Bash",
                "mcp__statecraft__*",
            ]);
        }
        LocalAgentTaskKind::ComponentEdits => {
            cmd.args([
                "--tools",
                "Read,Glob,Grep,Write,Edit",
                "--allowedTools",
                "Read",
                "Glob",
                "Grep",
                "Write",
                "Edit",
                "mcp__statecraft__*",
            ]);
        }
        LocalAgentTaskKind::EditorChat => {
            cmd.args([
                "--tools",
                "",
                "--allowedTools",
                "mcp__statecraft__list_projects",
                "mcp__statecraft__read_design_system",
                "mcp__statecraft__read_project",
                "mcp__statecraft__commit_state",
                "mcp__statecraft__delete_state",
                "mcp__statecraft__commit_transition",
                "mcp__statecraft__delete_transition",
                "mcp__statecraft__get_render_errors",
            ]);
        }
    }

    cmd.args(["--", prompt]);
}

fn configure_codex_args(
    cmd: &mut Command,
    task_kind: LocalAgentTaskKind,
    folder: &Path,
    prompt: &str,
) {
    let sandbox = match task_kind {
        LocalAgentTaskKind::DesignSystemImport
        | LocalAgentTaskKind::HandoffCode
        | LocalAgentTaskKind::ComponentEdits => "workspace-write",
        LocalAgentTaskKind::JourneyImport
        | LocalAgentTaskKind::HandoffPlan
        | LocalAgentTaskKind::EditorChat => "read-only",
    };
    cmd.args(["exec", "--json", "--sandbox", sandbox]);
    if !folder.join(".git").exists() {
        cmd.arg("--skip-git-repo-check");
    }
    cmd.args(["-C", &folder.display().to_string(), prompt]);
}

#[allow(clippy::too_many_arguments)]
async fn run_cli_subprocess(
    client_id: &str,
    task_kind: LocalAgentTaskKind,
    is_scratch: bool,
    cli_bin: &Path,
    statecraft_cmd: &str,
    folder: &Path,
    prompt: &str,
    snapshot: Arc<Mutex<LocalAgentRunSnapshot>>,
    mut cancel_rx: watch::Receiver<bool>,
    on_update: Option<Arc<dyn Fn(&LocalAgentRunSnapshot) + Send + Sync>>,
) -> LocalAgentRunSnapshot {
    let mut cmd = Command::new(cli_bin);
    cmd.current_dir(folder)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        // Clear nested-session markers so launching `claude` from a terminal that
        // itself ran inside Claude Code works cleanly.
        .env_remove("CLAUDECODE")
        .env_remove("CLAUDE_CODE_ENTRYPOINT");

    if client_id == "claude-code" {
        let inline_mcp = json!({
            "mcpServers": {
                "statecraft": {
                    "type": "stdio",
                    "command": statecraft_cmd,
                    "args": ["mcp"],
                }
            }
        })
        .to_string();
        configure_claude_args(&mut cmd, task_kind, is_scratch, &inline_mcp, prompt);
    } else {
        configure_codex_args(&mut cmd, task_kind, folder, prompt);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            let mut snap = lock_recover(&snapshot);
            snap.state = LocalAgentRunState::Failed;
            snap.headline = "Could not launch coding agent.".to_string();
            snap.error = Some(format!("Failed to start `{}`: {err}", cli_bin.display()));
            snap.updated_at_ms = now_ms();
            let out = snap.clone();
            drop(snap);
            if let Some(cb) = on_update.as_ref() {
                cb(&out);
            }
            return out;
        }
    };

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let stderr_task = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(se) = stderr {
            let mut lines = BufReader::new(se).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if buf.len() < 8192 {
                    if !buf.is_empty() {
                        buf.push('\n');
                    }
                    buf.push_str(&line);
                }
            }
        }
        buf
    });

    let mut parser_state = StreamTracker::default();
    let mut stdout_lines = stdout.map(|so| BufReader::new(so).lines());

    loop {
        tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_ok() && *cancel_rx.borrow() {
                    let _ = child.kill().await;
                    let mut snap = lock_recover(&snapshot);
                    snap.state = LocalAgentRunState::Cancelled;
                    snap.headline = "Cancelled.".to_string();
                    snap.detail = None;
                    snap.updated_at_ms = now_ms();
                    let out = snap.clone();
                    drop(snap);
                    if let Some(cb) = on_update.as_ref() {
                        cb(&out);
                    }
                    return out;
                }
            }
            next_line = async {
                match stdout_lines.as_mut() {
                    Some(lines) => lines.next_line().await,
                    None => Ok(None),
                }
            } => {
                match next_line {
                    Ok(Some(line)) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let updated = {
                            let mut snap = lock_recover(&snapshot);
                            if client_id == "claude-code" {
                                apply_claude_stream_line(&mut snap, &mut parser_state, folder, trimmed);
                            } else {
                                apply_codex_stream_line(&mut snap, &mut parser_state, folder, trimmed);
                            }
                            snap.clone()
                        };
                        if let Some(cb) = on_update.as_ref() {
                            cb(&updated);
                        }
                    }
                    Ok(None) | Err(_) => break,
                }
            }
        }
    }

    let exit_status = child.wait().await.ok();
    let stderr_text = stderr_task.await.unwrap_or_default();

    let final_snap = {
        let mut snap = lock_recover(&snapshot);
        if snap.state == LocalAgentRunState::Cancelled {
            return snap.clone();
        }
        snap.updated_at_ms = now_ms();
        if let Some(full) = parser_state.last_full_text.take() {
            snap.result_text = Some(full);
        }
        if snap.created_project_id.is_none() {
            snap.created_project_id = parser_state.created_project_id.clone();
        }

        let sidecar_exists = !is_scratch && folder.join(".statecraft/live.json").is_file();
        let exit_ok = exit_status.is_some_and(|s| s.success());

        if let Some(err_msg) = parser_state.explicit_error.take() {
            snap.state = LocalAgentRunState::Failed;
            snap.headline = "Agent run failed.".to_string();
            snap.error = Some(err_msg);
        } else if !exit_ok {
            snap.state = LocalAgentRunState::Failed;
            snap.headline = "Agent exited with an error.".to_string();
            let fallback = parser_state
                .last_agent_text
                .filter(|s| !s.is_empty())
                .or_else(|| (!stderr_text.trim().is_empty()).then(|| stderr_text.trim().to_string()))
                .unwrap_or_else(|| {
                    format!(
                        "{} exited with status {:?}",
                        snap.client_label,
                        exit_status.and_then(|s| s.code())
                    )
                });
            snap.error = Some(fallback);
        } else {
            finalize_task_verdict(&mut snap, &parser_state, task_kind, sidecar_exists);
        }
        snap.clone()
    };

    if let Some(cb) = on_update.as_ref() {
        cb(&final_snap);
    }
    final_snap
}

fn finalize_task_verdict(
    snap: &mut LocalAgentRunSnapshot,
    tracker: &StreamTracker,
    task_kind: LocalAgentTaskKind,
    sidecar_exists: bool,
) {
    match task_kind {
        LocalAgentTaskKind::DesignSystemImport => {
            if tracker.saw_publish_call || sidecar_exists {
                snap.state = LocalAgentRunState::Succeeded;
                snap.phase = LocalAgentPhase::Publish;
                snap.headline = "Published components to workspace.".to_string();
                snap.detail = Some("Opening Projects…".to_string());
            } else {
                snap.state = LocalAgentRunState::Failed;
                snap.headline = "Agent finished without publishing.".to_string();
                snap.error = Some(
                    tracker
                        .last_agent_text
                        .clone()
                        .unwrap_or_else(|| "No design system bundle was published.".to_string()),
                );
            }
        }
        LocalAgentTaskKind::JourneyImport => {
            if snap.created_project_id.is_some() || tracker.saw_state_commit {
                snap.state = LocalAgentRunState::Succeeded;
                snap.phase = LocalAgentPhase::Publish;
                snap.headline = "Imported user journey into Statecraft.".to_string();
                snap.detail = Some("Ready to open in the editor.".to_string());
            } else {
                snap.state = LocalAgentRunState::Failed;
                snap.headline = "Agent finished without creating journey states.".to_string();
                snap.error = Some(
                    tracker
                        .last_agent_text
                        .clone()
                        .unwrap_or_else(|| "No project states were committed.".to_string()),
                );
            }
        }
        LocalAgentTaskKind::HandoffPlan => {
            if snap
                .result_text
                .as_deref()
                .is_some_and(|t| !t.trim().is_empty())
            {
                snap.state = LocalAgentRunState::Succeeded;
                snap.phase = LocalAgentPhase::Publish;
                snap.headline = "Implementation plan ready.".to_string();
                snap.detail = Some("Copy or download the Markdown plan below.".to_string());
            } else {
                snap.state = LocalAgentRunState::Failed;
                snap.headline = "Agent finished without producing a plan.".to_string();
                snap.error = Some("No Markdown plan was returned by the coding agent.".to_string());
            }
        }
        LocalAgentTaskKind::HandoffCode => {
            if tracker.saw_repo_write
                || snap
                    .result_text
                    .as_deref()
                    .is_some_and(|t| !t.trim().is_empty())
            {
                snap.state = LocalAgentRunState::Succeeded;
                snap.phase = LocalAgentPhase::Publish;
                snap.headline = "Applied handoff changes to repository.".to_string();
                snap.detail = Some("Review the working tree changes in your editor or git diff.".to_string());
            } else {
                snap.state = LocalAgentRunState::Failed;
                snap.headline = "Agent finished without applying changes.".to_string();
                snap.error = Some("No files were modified in the repository.".to_string());
            }
        }
        LocalAgentTaskKind::ComponentEdits => {
            if tracker.saw_publish_call {
                snap.state = LocalAgentRunState::Succeeded;
                snap.phase = LocalAgentPhase::Publish;
                snap.headline = "Applied component edits and republished bundle.".to_string();
                snap.detail = Some("Live design system is up to date.".to_string());
            } else {
                snap.state = LocalAgentRunState::Failed;
                snap.headline = "Agent finished without republishing the design system.".to_string();
                snap.error = Some(
                    tracker
                        .last_agent_text
                        .clone()
                        .unwrap_or_else(|| "Updated component bundle was not published.".to_string()),
                );
            }
        }
        LocalAgentTaskKind::EditorChat => {
            if snap
                .result_text
                .as_deref()
                .is_some_and(|t| !t.trim().is_empty())
                || tracker.saw_state_commit
            {
                snap.state = LocalAgentRunState::Succeeded;
                snap.phase = LocalAgentPhase::Publish;
                snap.headline = "Completed.".to_string();
                snap.detail = None;
            } else {
                snap.state = LocalAgentRunState::Failed;
                snap.headline = "No response from coding agent.".to_string();
                snap.error = Some("The coding agent returned an empty reply.".to_string());
            }
        }
    }
}

#[derive(Default)]
struct StreamTracker {
    next_seq: usize,
    saw_publish_call: bool,
    saw_create_project_call: bool,
    saw_state_commit: bool,
    saw_repo_write: bool,
    created_project_id: Option<String>,
    last_agent_text: Option<String>,
    last_full_text: Option<String>,
    explicit_error: Option<String>,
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
) {
    let short_name = tool_name
        .strip_prefix("mcp__statecraft__")
        .unwrap_or(tool_name);

    match short_name {
        "design_system_guide" => {
            advance_phase(snap, LocalAgentPhase::Survey);
            snap.headline = "Reading Statecraft manifest guide…".to_string();
            push_activity(
                snap,
                tracker,
                "tool",
                "Read statecraft.yaml authoring guide".to_string(),
                None,
                Some("fileCode"),
            );
        }
        "journey_import_guide" => {
            advance_phase(snap, LocalAgentPhase::Survey);
            snap.headline = "Reading Statecraft journey import guide…".to_string();
            push_activity(
                snap,
                tracker,
                "tool",
                "Read journey import guide".to_string(),
                None,
                Some("route"),
            );
        }
        "read_handoff_context" => {
            advance_phase(snap, LocalAgentPhase::Survey);
            snap.headline = "Reading Statecraft handoff specification…".to_string();
            push_activity(
                snap,
                tracker,
                "tool",
                "Read project handoff specification".to_string(),
                None,
                Some("layers"),
            );
        }
        "list_pending_component_edits" => {
            advance_phase(snap, LocalAgentPhase::Survey);
            snap.headline = "Reading pending visual component edits…".to_string();
            push_activity(
                snap,
                tracker,
                "tool",
                "Loaded pending component edits".to_string(),
                None,
                Some("layers"),
            );
        }
        "clear_pending_component_edits" => {
            advance_phase(snap, LocalAgentPhase::Publish);
            push_activity(
                snap,
                tracker,
                "tool",
                "Cleared resolved pending component edits".to_string(),
                None,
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
            push_activity(
                snap,
                tracker,
                "tool",
                format!("Created project `{name}`"),
                None,
                Some("layers"),
            );
        }
        "read_design_system" => {
            capture_followup_project_id(snap, tracker, input);
            if snap.task_kind == LocalAgentTaskKind::JourneyImport {
                advance_phase(snap, LocalAgentPhase::Manifest);
            }
            snap.headline = "Reading design-system component catalog…".to_string();
            push_activity(
                snap,
                tracker,
                "tool",
                "Loaded design-system catalog and rules".to_string(),
                None,
                Some("package"),
            );
        }
        "read_project" => {
            capture_followup_project_id(snap, tracker, input);
            snap.headline = "Reading project states…".to_string();
            push_activity(
                snap,
                tracker,
                "tool",
                "Read project states and transitions".to_string(),
                None,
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
            push_activity(
                snap,
                tracker,
                "tool",
                format!("Committed state `{st_name}`"),
                None,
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
            push_activity(
                snap,
                tracker,
                "tool",
                format!("Deleted state `{st_id}`"),
                None,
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
            push_activity(
                snap,
                tracker,
                "tool",
                format!("Wired transition `{label}`"),
                None,
                Some("route"),
            );
        }
        "delete_transition" => {
            capture_followup_project_id(snap, tracker, input);
            tracker.saw_state_commit = true;
            push_activity(
                snap,
                tracker,
                "tool",
                "Deleted transition".to_string(),
                None,
                Some("x"),
            );
        }
        "get_render_errors" => {
            capture_followup_project_id(snap, tracker, input);
            push_activity(
                snap,
                tracker,
                "tool",
                "Checked canvas render status".to_string(),
                None,
                Some("circleCheck"),
            );
        }
        "editor_link" => {
            capture_followup_project_id(snap, tracker, input);
            advance_phase(snap, LocalAgentPhase::Publish);
            push_activity(
                snap,
                tracker,
                "tool",
                "Prepared editor link".to_string(),
                None,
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
            push_activity(
                snap,
                tracker,
                "tool",
                format!("Read {target}"),
                None,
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
            push_activity(
                snap,
                tracker,
                "tool",
                format!("Scanned {pattern}"),
                None,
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
            push_activity(
                snap,
                tracker,
                "tool",
                format!("Searched for `{}`", clamp_line(pat, 48)),
                None,
                Some("fileCode"),
            );
        }
        "Write" | "Edit" | "MultiEdit" => {
            tracker.saw_repo_write = true;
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
            push_activity(
                snap,
                tracker,
                "tool",
                format!("Updated {target}"),
                None,
                Some("fileCode"),
            );
        }
        "Bash" => {
            let command = input
                .and_then(|v| v.get("command"))
                .and_then(Value::as_str)
                .unwrap_or("verify");
            advance_phase(snap, LocalAgentPhase::Check);
            snap.headline = "Running verification command…".to_string();
            snap.detail = Some(clamp_line(command, 64));
            push_activity(
                snap,
                tracker,
                "tool",
                format!("Ran `{}`", clamp_line(command, 56)),
                None,
                Some("terminal"),
            );
        }
        "check_local_design_system" => {
            advance_phase(snap, LocalAgentPhase::Check);
            snap.headline = "Building Vite bundle and render-checking components…".to_string();
            snap.detail = Some("Reusing existing node_modules".to_string());
            push_activity(
                snap,
                tracker,
                "tool",
                "Verified bundle build and headless component rendering".to_string(),
                None,
                Some("layers"),
            );
        }
        "publish_local_design_system" => {
            tracker.saw_publish_call = true;
            advance_phase(snap, LocalAgentPhase::Publish);
            snap.headline = "Publishing component bundle to workspace…".to_string();
            snap.detail = Some("Uploading compiled JS & CSS and registering live rebuilds".to_string());
            push_activity(
                snap,
                tracker,
                "tool",
                "Published local design system to workspace".to_string(),
                None,
                Some("package"),
            );
        }
        "list_workspaces" | "list_local_design_systems" | "list_projects" => {
            push_activity(
                snap,
                tracker,
                "tool",
                format!("Checked {}", short_name.replace('_', " ")),
                None,
                Some("layers"),
            );
        }
        other => {
            push_activity(
                snap,
                tracker,
                "tool",
                format!("Ran {other}"),
                None,
                Some("terminal"),
            );
        }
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

fn apply_claude_stream_line(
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
        "assistant" => {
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
                                apply_tool_call(snap, tracker, folder, name, block.get("input"));
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        "user" => {
            if let Some(content) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            {
                for block in content {
                    if block.get("type").and_then(Value::as_str) == Some("tool_result") {
                        if let Some(s) = block.get("content").and_then(Value::as_str) {
                            inspect_tool_result_text(snap, tracker, s);
                        } else if let Some(arr) = block.get("content").and_then(Value::as_array) {
                            for item in arr {
                                if let Some(s) = item.get("text").and_then(Value::as_str) {
                                    inspect_tool_result_text(snap, tracker, s);
                                }
                            }
                        }
                    }
                }
            }
        }
        "result" => {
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
        }
        _ => {}
    }
}

fn apply_codex_stream_line(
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
        "item.started" | "item.completed" => {
            let Some(item) = val.get("item") else {
                return;
            };
            let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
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
                        apply_tool_call(snap, tracker, folder, tool, item.get("arguments"));
                    } else if let Some(res) = item.get("result") {
                        if let Some(content) = res.get("content").and_then(Value::as_array) {
                            for block in content {
                                if let Some(s) = block.get("text").and_then(Value::as_str) {
                                    inspect_tool_result_text(snap, tracker, s);
                                }
                            }
                        }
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
                "file_change" => {
                    tracker.saw_repo_write = true;
                    advance_phase(snap, LocalAgentPhase::Manifest);
                    snap.headline = "Updating repository files…".to_string();
                    push_activity(
                        snap,
                        tracker,
                        "tool",
                        "Updated repository files".to_string(),
                        None,
                        Some("fileCode"),
                    );
                }
                "command_execution" if event_type == "item.started" => {
                    if let Some(cmd) = item.get("command").and_then(Value::as_str) {
                        advance_phase(snap, LocalAgentPhase::Check);
                        push_activity(
                            snap,
                            tracker,
                            "tool",
                            format!("Ran `{}`", clamp_line(cmd, 56)),
                            None,
                            Some("terminal"),
                        );
                    }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn blank_snapshot(task_kind: LocalAgentTaskKind) -> LocalAgentRunSnapshot {
        LocalAgentRunSnapshot {
            run_id: "run-1".to_string(),
            task_kind,
            client_id: "claude-code".to_string(),
            client_label: "Claude Code".to_string(),
            folder: "/tmp/acme".to_string(),
            repo_name: "acme".to_string(),
            started_at_ms: 1000.0,
            updated_at_ms: 1000.0,
            state: LocalAgentRunState::Running,
            phase: LocalAgentPhase::Survey,
            headline: "Starting…".to_string(),
            detail: None,
            error: None,
            created_project_id: None,
            result_text: None,
            activities: Vec::new(),
        }
    }

    #[test]
    fn parses_claude_stream_json_phases_and_tools() {
        let mut snap = blank_snapshot(LocalAgentTaskKind::DesignSystemImport);
        let mut tracker = StreamTracker::default();
        let root = Path::new("/tmp/acme");

        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__statecraft__design_system_guide","input":{}},{"type":"tool_use","name":"Read","input":{"file_path":"/tmp/acme/package.json"}}]}}"#,
        );
        assert_eq!(snap.phase, LocalAgentPhase::Survey);
        assert_eq!(snap.activities.len(), 2);
        assert_eq!(snap.activities[1].text, "Read package.json");

        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Write","input":{"file_path":"/tmp/acme/statecraft.yaml"}}]}}"#,
        );
        assert_eq!(snap.phase, LocalAgentPhase::Manifest);

        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__statecraft__check_local_design_system","input":{"manifestPath":"/tmp/acme/statecraft.yaml"}}]}}"#,
        );
        assert_eq!(snap.phase, LocalAgentPhase::Check);

        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__statecraft__publish_local_design_system","input":{"manifestPath":"/tmp/acme/statecraft.yaml"}}]}}"#,
        );
        assert_eq!(snap.phase, LocalAgentPhase::Publish);
        assert!(tracker.saw_publish_call);
    }

    #[test]
    fn parses_journey_import_created_project_id_and_commits() {
        let mut snap = blank_snapshot(LocalAgentTaskKind::JourneyImport);
        let mut tracker = StreamTracker::default();
        let root = Path::new("/tmp/acme");

        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__statecraft__create_project","input":{"workspaceId":"ws1","designSystemId":"ds1","name":"Checkout"}}]}}"#,
        );
        assert_eq!(snap.phase, LocalAgentPhase::Manifest);

        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"Created the project. Its projectId is j97abc123. Call read_design_system next."}]}}"#,
        );
        assert_eq!(snap.created_project_id.as_deref(), Some("j97abc123"));

        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__statecraft__commit_state","input":{"projectId":"j97abc123","name":"Cart","code":"<div/>"}}]}}"#,
        );
        assert_eq!(snap.phase, LocalAgentPhase::Check);
        assert!(tracker.saw_state_commit);

        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::JourneyImport, false);
        assert_eq!(snap.state, LocalAgentRunState::Succeeded);
    }

    #[test]
    fn captures_untruncated_markdown_for_handoff_plan_and_chat() {
        let mut snap = blank_snapshot(LocalAgentTaskKind::HandoffPlan);
        let mut tracker = StreamTracker::default();
        let root = Path::new("/tmp/acme");
        let long_plan = format!("# Implementation Plan\n\n{}", "- Step detail line\n".repeat(40));

        let event = json!({
            "type": "result",
            "is_error": false,
            "result": long_plan,
        })
        .to_string();
        apply_claude_stream_line(&mut snap, &mut tracker, root, &event);
        snap.result_text = tracker.last_full_text.clone();
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::HandoffPlan, false);
        assert_eq!(snap.state, LocalAgentRunState::Succeeded);
        assert_eq!(snap.result_text.as_deref(), Some(long_plan.trim()));
    }

    #[test]
    fn parses_codex_jsonl_events() {
        let mut snap = blank_snapshot(LocalAgentTaskKind::DesignSystemImport);
        let mut tracker = StreamTracker::default();
        let root = Path::new("/tmp/acme");

        apply_codex_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"item.started","item":{"type":"mcp_tool_call","tool":"check_local_design_system","arguments":{}}}"#,
        );
        assert_eq!(snap.phase, LocalAgentPhase::Check);

        apply_codex_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"item.started","item":{"type":"mcp_tool_call","tool":"publish_local_design_system","arguments":{}}}"#,
        );
        assert_eq!(snap.phase, LocalAgentPhase::Publish);
        assert!(tracker.saw_publish_call);
    }
}
