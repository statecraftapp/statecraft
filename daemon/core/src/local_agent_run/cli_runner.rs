//! Headless CLI coding-agent execution (`claude-code`, `codex`), MCP config,
//! cancellation watching, and task-verdict settlement.

use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::watch;

use crate::locks::lock_recover;

use super::git::working_tree_fingerprint_off_thread;
use super::stream_parser::{
    apply_claude_stream_line, apply_codex_stream_line, list_unfinished_calls, StreamTracker,
};
use super::{
    json_quote, now_ms, signed_in_client, LocalAgentPhase, LocalAgentRunSnapshot,
    LocalAgentRunState, LocalAgentTaskKind,
};

/// How long a cancelled agent's group has to exit after SIGTERM before it gets
/// SIGKILL. With the 1 second check for a cancel in Statecraft
/// (`CANCEL_POLL`), every process is gone within about 4 seconds of Cancel.
#[cfg(unix)]
const AGENT_STOP_GRACE: std::time::Duration = std::time::Duration::from_secs(3);

/// How long the agent's output is still read after an agent working on a
/// copy exits and its process group is stopped.
const AGENT_OUTPUT_DRAIN: std::time::Duration = std::time::Duration::from_secs(2);

/// Stop a cancelled agent. With its own process group, send SIGTERM to the
/// group, wait up to `AGENT_STOP_GRACE` for the agent to exit, then send
/// SIGKILL to whatever is left in the group. Otherwise kill the agent itself.
pub(super) async fn stop_agent(child: &mut tokio::process::Child, own_process_group: bool) {
    #[cfg(unix)]
    if own_process_group {
        crate::process_registry::stop_process_group(child, AGENT_STOP_GRACE).await;
        return;
    }
    let _ = own_process_group;
    let _ = child.kill().await;
}

/// Stop a cancelled agent, mark the run cancelled and tell the listener.
async fn stop_cancelled_agent(
    child: &mut tokio::process::Child,
    own_process_group: bool,
    snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>,
    on_update: Option<&Arc<dyn Fn(&LocalAgentRunSnapshot) + Send + Sync>>,
) -> LocalAgentRunSnapshot {
    stop_agent(child, own_process_group).await;
    let out = {
        let mut snap = lock_recover(snapshot);
        snap.state = LocalAgentRunState::Cancelled;
        snap.headline = "Cancelled.".to_string();
        snap.detail = None;
        snap.updated_at_ms = now_ms();
        snap.clone()
    };
    if let Some(cb) = on_update {
        cb(&out);
    }
    out
}

/// Stop a cancelled agent working on a handoff copy without marking the shared
/// snapshot cancelled yet, so `note_discarded_copy` can count any discarded
/// changes before the UI stops polling.
async fn stop_cancelled_copy_agent(
    child: &mut tokio::process::Child,
    own_process_group: bool,
    snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>,
) -> LocalAgentRunSnapshot {
    stop_agent(child, own_process_group).await;
    let mut out = lock_recover(snapshot).clone();
    out.state = LocalAgentRunState::Cancelled;
    out.headline = "Cancelled.".to_string();
    out.detail = None;
    out.updated_at_ms = now_ms();
    out
}

/// Stop every other process in this process's group, and this process with
/// them, when it leads the group. Does nothing otherwise.
///
/// `statecraft local run-agent` calls this once a cancelled run has ended.
/// The agent shares the command's group, so programs the agent started stop
/// too, even when Statecraft cancelled the run rather than the editor
/// stopping the command. Call it last: this process does not survive it.
#[cfg(unix)]
pub fn stop_own_process_group() {
    use nix::sys::signal::{killpg, Signal};
    use nix::unistd::{getpgrp, getpid};
    let group = getpgrp();
    if group == getpid() {
        let _ = killpg(group, Signal::SIGKILL);
    }
}

#[cfg(not(unix))]
pub fn stop_own_process_group() {}

pub(super) fn configure_claude_args(
    cmd: &mut Command,
    task_kind: LocalAgentTaskKind,
    is_scratch: bool,
    folder: &Path,
    confine: Option<&Path>,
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
        LocalAgentTaskKind::HandoffCode => match confine {
            Some(copy) => {
                cmd.args(claude_copy_args(copy));
            }
            // A pull request or merge request: the agent works in the
            // checkout on a new branch.
            None => {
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
        },
        LocalAgentTaskKind::ComponentEdits => {
            cmd.args(claude_component_edit_args(folder));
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
        // Every tool runs in the worker, so the agent gets no file tools.
        LocalAgentTaskKind::ComponentImport
        | LocalAgentTaskKind::Trace
        | LocalAgentTaskKind::FigmaImport
        | LocalAgentTaskKind::Proposal
        | LocalAgentTaskKind::Export
        | LocalAgentTaskKind::PrReview
        | LocalAgentTaskKind::JourneyRun => {
            cmd.args([
                "--tools",
                "",
                "--allowedTools",
                "mcp__statecraft__read_run_task",
                "mcp__statecraft__call_run_tool",
                "mcp__statecraft__wait_run_tool",
                "mcp__statecraft__finish_run_task",
            ]);
        }
    }

    cmd.args(["--", prompt]);
}

/// The environment variable that tells `statecraft mcp` it was started for a
/// code handoff that works on a copy of the user's folder, and names the
/// copy. The MCP server runs outside the agent's sandbox, so it checks this
/// itself:
///
/// - `save_handoff_images` writes only inside the copy;
/// - every tool not in [`HANDOFF_COPY_MCP_TOOLS`] is refused.
///
/// Statecraft sets it when it starts the agent. The agent cannot change the
/// environment of an MCP server that is already running.
pub const MCP_WRITE_ROOT_ENV: &str = "STATECRAFT_MCP_WRITE_ROOT";

/// The environment variable that names the folder of the run `statecraft mcp`
/// was started for. `save_handoff_images` writes only inside it. Unlike
/// [`MCP_WRITE_ROOT_ENV`], it does not limit which tools the agent may call.
pub const MCP_IMAGE_ROOT_ENV: &str = "STATECRAFT_MCP_IMAGE_ROOT";

/// The `statecraft` MCP tools an agent may call while it works on a copy of
/// the user's folder. They read the design or the run from Statecraft, or
/// copy the design's images into the copy. None of them builds, installs or
/// runs code from the repository, or writes outside the copy.
///
/// The local design system tools are left out on purpose:
/// `check_local_design_system` and `publish_local_design_system` build the
/// repository with Vite, and run `build.pluginsSource` as Node, in the MCP
/// server, which has no sandbox. Remote tools other than these are left out
/// too, so that no tool can start work on this computer for the agent.
pub const HANDOFF_COPY_MCP_TOOLS: &[&str] = &[
    "read_handoff_context",
    "read_run_task",
    "call_run_tool",
    "wait_run_tool",
    "finish_run_task",
    "save_handoff_images",
];

/// Whether an agent working on a copy of the user's folder may call the
/// `statecraft` MCP tool `name`.
pub fn handoff_copy_allows_mcp_tool(name: &str) -> bool {
    HANDOFF_COPY_MCP_TOOLS.contains(&name)
}

/// The local `statecraft mcp` tools for design system imports. A handoff on
/// a copy denies them by name as well as leaving them off the allow list.
const LOCAL_IMPORT_MCP_TOOLS: &[&str] = &[
    "check_local_design_system",
    "publish_local_design_system",
    "list_local_design_systems",
    "design_system_guide",
];

/// The `--mcp-config` for Claude Code. The MCP server is told the run's
/// folder, the only place it may write images. In a handoff copy, it is also
/// told it works for a copy.
pub(super) fn inline_mcp_config(statecraft_cmd: &str, folder: &Path, confine: Option<&Path>) -> String {
    let mut env = serde_json::Map::new();
    env.insert(MCP_IMAGE_ROOT_ENV.to_string(), json!(confine.unwrap_or(folder).display().to_string()));
    if let Some(copy) = confine {
        env.insert(MCP_WRITE_ROOT_ENV.to_string(), json!(copy.display().to_string()));
    }
    let server = json!({
        "type": "stdio",
        "command": statecraft_cmd,
        "args": ["mcp"],
        "env": env,
    });
    json!({ "mcpServers": { "statecraft": server } }).to_string()
}

/// `path` as it goes in a Claude Code permission rule. Claude Code reads a
/// rule's path as a glob pattern, so a folder named `app [x]` would match
/// `app x` and not itself. A backslash makes each glob character literal.
pub(super) fn permission_rule_path(path: &Path) -> String {
    let mut out = String::new();
    for c in path.display().to_string().chars() {
        // On Windows `\\` separates folders, so it stays as it is there.
        if matches!(c, '*' | '?' | '[' | ']' | '{' | '}') || (c == '\\' && !cfg!(windows)) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// Claude Code arguments for a code handoff that works on a copy of the
/// folder ([`crate::handoff_copy`]). The agent may write only inside the copy:
///
/// - `--restricted` ignores the user's and the repository's settings files,
///   which could allow writes elsewhere, and confines the file tools to the
///   working folder.
/// - `Edit(//<copy>/**)` is the only write rule. It covers `Write` too.
///   Writes through the `node_modules` links are refused.
/// - Bash runs in Claude Code's sandbox, which can write only to the working
///   folder and temporary folders. `failIfUnavailable` stops the run rather
///   than run Bash without the sandbox, and `allowUnsandboxedCommands: false`
///   removes the way out of it.
pub(super) fn claude_copy_args(copy: &Path) -> Vec<String> {
    // Permission rules match real paths, so follow links in the copy's own
    // path. `//` starts an absolute path in a permission rule.
    let real = copy.canonicalize().unwrap_or_else(|_| copy.to_path_buf());
    let abs = format!("/{}", permission_rule_path(&real));
    let settings = json!({
        "sandbox": {
            "enabled": true,
            "autoAllowBashIfSandboxed": true,
            "allowUnsandboxedCommands": false,
            "failIfUnavailable": true,
        }
    })
    .to_string();
    let mut args = vec![
        "--restricted".to_string(),
        "--settings".to_string(),
        settings,
        "--tools".to_string(),
        "Read,Glob,Grep,Write,Edit,Bash".to_string(),
        "--allowedTools".to_string(),
        "Read".to_string(),
        "Glob".to_string(),
        "Grep".to_string(),
        format!("Edit({abs}/**)"),
        "Bash".to_string(),
    ];
    // Only the MCP tools that cannot run repository code. The MCP server
    // refuses the others too ([`MCP_WRITE_ROOT_ENV`]).
    args.extend(HANDOFF_COPY_MCP_TOOLS.iter().map(|t| format!("mcp__statecraft__{t}")));
    args.extend([
        "--disallowedTools".to_string(),
        format!("Edit({abs}/node_modules/**)"),
        format!("Edit({abs}/**/node_modules/**)"),
    ]);
    args.extend(LOCAL_IMPORT_MCP_TOOLS.iter().map(|t| format!("mcp__statecraft__{t}")));
    args
}

/// Claude Code arguments for component edits. The agent works in the user's
/// folder with no copy, so Claude Code's own permission rules limit where it
/// may write. The area it may write in is the git repository that holds the
/// folder, so a sibling workspace package stays editable. The run does not
/// start in a folder outside a git repository ([`check_component_edit_sources`]).
///
/// - `--restricted` ignores the user's and the repository's settings files,
///   which could allow writes elsewhere, and confines the file tools to the
///   working folders: the folder, and the repository with `--add-dir`.
/// - `Edit(//<repository>/**)` is the only write rule. It covers `Write` too.
/// - Writes inside any `node_modules` folder are denied. A file there comes
///   from a package: changing it changes nothing in the repository, is lost
///   on the next install, and can break the build. Deny rules win over the
///   allow rule.
/// - The agent gets no Bash, so no shell command can write past these rules.
pub(super) fn claude_component_edit_args(folder: &Path) -> Vec<String> {
    // Permission rules match real paths, so follow links in the folder's own
    // path, such as `/tmp` on macOS.
    let real = folder.canonicalize().unwrap_or_else(|_| folder.to_path_buf());
    let root = crate::component_source::repository_root(&real)
        .ok()
        .filter(|r| crate::component_source::check_repository_root(r).is_ok())
        .unwrap_or_else(|| real.clone());
    // `//` starts an absolute path in a permission rule.
    let abs = format!("/{}", permission_rule_path(&root));
    let mut args = vec!["--restricted".to_string()];
    if root != real {
        args.extend(["--add-dir".to_string(), root.display().to_string()]);
    }
    args.extend([
        "--tools".to_string(),
        "Read,Glob,Grep,Write,Edit".to_string(),
        "--allowedTools".to_string(),
        "Read".to_string(),
        "Glob".to_string(),
        "Grep".to_string(),
        format!("Edit({abs}/**)"),
        "mcp__statecraft__*".to_string(),
        // `Edit` rules cover every file-editing tool. Claude Code ignores
        // `Write(path)` rules, and says so.
        "--disallowedTools".to_string(),
        format!("Edit({abs}/node_modules/**)"),
        format!("Edit({abs}/**/node_modules/**)"),
    ]);
    args
}

/// Codex arguments. A code handoff that ends in a pull request or merge
/// request keeps `workspace-write`: Statecraft does its git steps. A code
/// handoff to a local folder runs in the copy (`-C`), and `workspace-write`
/// lets it write only there and in temporary folders.
pub(super) fn configure_codex_args(
    cmd: &mut Command,
    task_kind: LocalAgentTaskKind,
    folder: &Path,
    confine: Option<&Path>,
    prompt: &str,
) {
    let sandbox = match task_kind {
        LocalAgentTaskKind::DesignSystemImport
        | LocalAgentTaskKind::HandoffCode
        | LocalAgentTaskKind::ComponentEdits => "workspace-write",
        LocalAgentTaskKind::JourneyImport
        | LocalAgentTaskKind::HandoffPlan
        | LocalAgentTaskKind::EditorChat
        | LocalAgentTaskKind::ComponentImport
        | LocalAgentTaskKind::Trace
        | LocalAgentTaskKind::FigmaImport
        | LocalAgentTaskKind::Proposal
        | LocalAgentTaskKind::Export
        | LocalAgentTaskKind::PrReview
        | LocalAgentTaskKind::JourneyRun => "read-only",
    };
    cmd.args(["exec", "--json", "--sandbox", sandbox]);
    if !folder.join(".git").exists() {
        cmd.arg("--skip-git-repo-check");
    }
    // Component edits work in the user's folder. Drop any extra writable
    // folders from the user's Codex settings, so the sandbox lets the agent
    // write only in the folder and temporary folders. Codex's
    // `workspace-write` sandbox has no setting that makes a folder inside the
    // working folder read-only, so it can still write in `node_modules`.
    // The git repository that holds the folder is writable too, so a sibling
    // workspace package stays editable.
    if task_kind == LocalAgentTaskKind::ComponentEdits {
        let real = folder.canonicalize().unwrap_or_else(|_| folder.to_path_buf());
        let roots = match crate::component_source::repository_root(&real) {
            Ok(root) if root != real && crate::component_source::check_repository_root(&root).is_ok() => {
                format!("[{}]", json_quote(&root.display().to_string()))
            }
            _ => "[]".to_string(),
        };
        cmd.args(["-c".to_string(), format!("sandbox_workspace_write.writable_roots={roots}")]);
    }
    if confine.is_none() {
        cmd.args([
            "-c".to_string(),
            format!("mcp_servers.statecraft.env.{MCP_IMAGE_ROOT_ENV}={}", json_quote(&folder.display().to_string())),
        ]);
    }
    if let Some(copy) = confine {
        let copy = copy.display().to_string();
        // Drop any extra writable folders from the user's Codex settings.
        // Tell the MCP server it works for a copy, which confines
        // `save_handoff_images` to the copy and refuses every tool that could
        // run repository code. Codex runs MCP servers outside its sandbox.
        let enabled = HANDOFF_COPY_MCP_TOOLS.iter().map(|t| json_quote(t)).collect::<Vec<_>>().join(",");
        cmd.args([
            "-c".to_string(),
            "sandbox_workspace_write.writable_roots=[]".to_string(),
            "-c".to_string(),
            format!("mcp_servers.statecraft.env.{MCP_WRITE_ROOT_ENV}={}", json_quote(&copy)),
            "-c".to_string(),
            format!("mcp_servers.statecraft.env.{MCP_IMAGE_ROOT_ENV}={}", json_quote(&copy)),
            "-c".to_string(),
            format!("mcp_servers.statecraft.enabled_tools=[{enabled}]"),
        ]);
    }
    cmd.args(["-C", &folder.display().to_string(), prompt]);
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn run_cli_subprocess(
    client_id: &str,
    task_kind: LocalAgentTaskKind,
    // The Statecraft run of a worker task. Statecraft is told when the agent
    // ends (`report_worker_agent_ended`).
    worker_run: Option<&str>,
    is_scratch: bool,
    // Statecraft has more steps after the agent (see `finish_change_request`),
    // so a successful agent leaves the run `Running` rather than `Succeeded`.
    more_steps: bool,
    // A code handoff's copy of the folder. The agent's file tools, shell and
    // `save_handoff_images` may write only inside it.
    confine: Option<&Path>,
    cli_bin: &Path,
    statecraft_cmd: &str,
    folder: &Path,
    prompt: &str,
    snapshot: Arc<Mutex<LocalAgentRunSnapshot>>,
    mut cancel_rx: watch::Receiver<bool>,
    on_update: Option<Arc<dyn Fn(&LocalAgentRunSnapshot) + Send + Sync>>,
    own_process_group: bool,
) -> LocalAgentRunSnapshot {
    #[cfg(windows)]
    let mut cmd = if let Some(js) = resolve_windows_npm_cmd_js(cli_bin) {
        let mut c = Command::new("node");
        c.arg(js);
        c
    } else {
        Command::new(cli_bin)
    };
    #[cfg(not(windows))]
    let mut cmd = Command::new(cli_bin);
    crate::process_registry::configure_no_window(&mut cmd);
    cmd.current_dir(folder)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        // Clear nested-session markers so launching `claude` from a terminal that
        // itself ran inside Claude Code works cleanly.
        .env_remove("CLAUDECODE")
        .env_remove("CLAUDE_CODE_ENTRYPOINT")
        .env_remove(MCP_WRITE_ROOT_ENV)
        .env(MCP_IMAGE_ROOT_ENV, confine.unwrap_or(folder));
    if let Some(copy) = confine {
        cmd.env(MCP_WRITE_ROOT_ENV, copy);
    }
    // An agent working on a copy always gets a process group of its own. The
    // whole group is stopped when the agent exits, whatever the outcome, so
    // nothing the agent started can change the copy while the user reviews
    // it or while Statecraft writes it back.
    let own_process_group = own_process_group || confine.is_some();
    #[cfg(unix)]
    if own_process_group {
        cmd.process_group(0);
    }

    // A code handoff with no copy and no branch changes the folder itself.
    // Git's view of it before and after decides whether anything changed.
    let tree_before = if task_kind == LocalAgentTaskKind::HandoffCode && !more_steps {
        working_tree_fingerprint_off_thread(folder).await
    } else {
        None
    };

    if client_id == "claude-code" {
        let inline_mcp = inline_mcp_config(statecraft_cmd, folder, confine);
        configure_claude_args(&mut cmd, task_kind, is_scratch, folder, confine, &inline_mcp, prompt);
    } else {
        configure_codex_args(&mut cmd, task_kind, folder, confine, prompt);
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

    let agent_group = if confine.is_some() { child.id() } else { None };
    let stop_left_behind = || {
        if let Some(pgid) = agent_group {
            crate::handoff_copy::stop_process_group(pgid);
        }
    };
    // Set once the agent has exited. A process it left running may keep
    // its output open, so the output is read until the group is stopped.
    let mut exited: Option<Option<std::process::ExitStatus>> = None;
    let mut drain_until: Option<tokio::time::Instant> = None;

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

    // A cancel from any Statecraft page reaches the agent through this.
    let (remote_cancel_tx, mut remote_cancel_rx) = tokio::sync::mpsc::channel::<()>(1);
    let _watch = watch_run_for_cancel(worker_run.map(str::to_owned), Arc::clone(&snapshot), remote_cancel_tx);
    let mut cancel_closed = false;

    loop {
        tokio::select! {
            changed = cancel_rx.changed(), if !cancel_closed => {
                if changed.is_err() {
                    cancel_closed = true;
                } else if *cancel_rx.borrow() {
                    list_unfinished_calls(&mut lock_recover(&snapshot), &mut parser_state);
                    let out = if confine.is_some() {
                        stop_cancelled_copy_agent(&mut child, own_process_group, &snapshot).await
                    } else {
                        stop_cancelled_agent(&mut child, own_process_group, &snapshot, on_update.as_ref()).await
                    };
                    if let Some(run) = worker_run {
                        let msg = format!("{} was stopped on this computer. Start the run again.", out.client_label);
                        let _ = report_worker_agent_ended(run, Some(&msg)).await;
                    }
                    return out;
                }
            }
            Some(()) = remote_cancel_rx.recv() => {
                // Statecraft already knows: the run was cancelled there.
                list_unfinished_calls(&mut lock_recover(&snapshot), &mut parser_state);
                if confine.is_some() {
                    return stop_cancelled_copy_agent(&mut child, own_process_group, &snapshot).await;
                }
                return stop_cancelled_agent(&mut child, own_process_group, &snapshot, on_update.as_ref()).await;
            }
            status = child.wait(), if agent_group.is_some() && exited.is_none() => {
                exited = Some(status.ok());
                stop_left_behind();
                drain_until = Some(tokio::time::Instant::now() + AGENT_OUTPUT_DRAIN);
            }
            // A process that left the group can keep the output open for
            // ever. Stop reading a short while after the agent exits.
            _ = tokio::time::sleep_until(drain_until.unwrap_or_else(tokio::time::Instant::now)), if drain_until.is_some() => break,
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

    let exit_status = match exited {
        Some(status) => status,
        None => child.wait().await.ok(),
    };
    stop_left_behind();
    let stderr_text = if agent_group.is_some() {
        tokio::time::timeout(AGENT_OUTPUT_DRAIN, stderr_task).await.ok().and_then(Result::ok).unwrap_or_default()
    } else {
        stderr_task.await.unwrap_or_default()
    };

    let tree_after = match &tree_before {
        Some(_) => working_tree_fingerprint_off_thread(folder).await,
        None => None,
    };

    let has_copy = confine.is_some();
    let exit_clean;
    let mut emit_final = true;
    let mut final_snap = {
        let mut snap = lock_recover(&snapshot);
        list_unfinished_calls(&mut snap, &mut parser_state);
        if snap.state == LocalAgentRunState::Cancelled {
            snap.updated_at_ms = now_ms();
            let mut cancelled = snap.clone();
            if has_copy {
                // Keep the shared snapshot `Running` until `note_discarded_copy`
                // records whether files in the copy were discarded.
                snap.state = LocalAgentRunState::Running;
                cancelled.state = LocalAgentRunState::Cancelled;
                drop(snap);
            } else {
                drop(snap);
                if let Some(cb) = on_update.as_ref() {
                    cb(&cancelled);
                }
            }
            return cancelled;
        }
        snap.updated_at_ms = now_ms();
        if let Some(full) = parser_state.last_full_text.take() {
            snap.result_text = Some(full);
        }
        if snap.created_project_id.is_none() {
            snap.created_project_id = parser_state.created_project_id.clone();
        }

        let exit_ok = exit_status.is_some_and(|s| s.success());
        exit_clean = exit_ok && parser_state.explicit_error.is_none();

        if let Some(err_msg) = parser_state.explicit_error.take() {
            if has_copy {
                emit_final = false;
                let mut failed = snap.clone();
                failed.state = LocalAgentRunState::Failed;
                failed.headline = "Agent run failed.".to_string();
                failed.error = Some(err_msg);
                failed
            } else {
                snap.state = LocalAgentRunState::Failed;
                snap.headline = "Agent run failed.".to_string();
                snap.error = Some(err_msg);
                snap.clone()
            }
        } else if !exit_ok {
            // A signal says more than the agent's last words: those were
            // written before it was stopped.
            let by_signal = exit_status.and_then(|s| exit_signal_message(&snap.client_label, s));
            let fallback = by_signal
                .or_else(|| parser_state.last_agent_text.clone().filter(|s| !s.is_empty()))
                .or_else(|| (!stderr_text.trim().is_empty()).then(|| stderr_text.trim().to_string()))
                .unwrap_or_else(|| exit_message(&snap.client_label, exit_status));
            if has_copy {
                emit_final = false;
                let mut failed = snap.clone();
                failed.state = LocalAgentRunState::Failed;
                failed.headline = "Agent exited with an error.".to_string();
                failed.error = Some(fallback);
                failed
            } else {
                snap.state = LocalAgentRunState::Failed;
                snap.headline = "Agent exited with an error.".to_string();
                snap.error = Some(fallback);
                snap.clone()
            }
        } else {
            parser_state.diff_decides = task_kind == LocalAgentTaskKind::HandoffCode && more_steps;
            parser_state.tree_changed = match (&tree_before, &tree_after) {
                (Some(before), Some(after)) => Some(before != after),
                _ => None,
            };
            finalize_task_verdict(&mut snap, &parser_state, task_kind);
            if more_steps && snap.state == LocalAgentRunState::Succeeded {
                snap.state = LocalAgentRunState::Running;
            }
            snap.clone()
        }
    };

    // Ask Statecraft whether the run still has work for the agent, rather
    // than reading the agent's output. The same call tells the worker, so an
    // open task fails at once even with no Statecraft page open.
    if let Some(run) = worker_run {
        let reason = final_snap.error.clone().or_else(|| parser_state.last_agent_text.clone());
        let report = report_worker_agent_ended(run, reason.as_deref()).await;
        let mut snap = lock_recover(&snapshot);
        if snap.state != LocalAgentRunState::Cancelled {
            settle_worker_verdict(&mut snap, exit_clean, report.as_ref(), parser_state.last_agent_text.clone());
            snap.updated_at_ms = now_ms();
        }
        final_snap = snap.clone();
    }

    if emit_final {
        if let Some(cb) = on_update.as_ref() {
            cb(&final_snap);
        }
    }
    final_snap
}

/// How long the app waits for Statecraft when it reports that a worker
/// run's agent ended.
const REPORT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);

/// How a Statecraft run stands, as `backend/lib/localAgentTask.ts`
/// (`agentRunOutcome`) reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RunOutcome {
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

impl RunOutcome {
    fn parse(value: Option<&Value>) -> Option<Self> {
        match value.and_then(Value::as_str)? {
            "running" => Some(Self::Running),
            "succeeded" => Some(Self::Succeeded),
            "failed" => Some(Self::Failed),
            "cancelled" => Some(Self::Cancelled),
            _ => None,
        }
    }
}

/// What Statecraft said when it was told the agent ended.
#[derive(Debug, Clone)]
pub(super) struct AgentEndReport {
    /// The run still had work for the agent.
    pub(super) work_open: bool,
    /// How the run stands. `None` from a Statecraft that does not say.
    pub(super) outcome: Option<RunOutcome>,
    /// The run's own error, when it failed.
    pub(super) run_error: Option<String>,
}

/// Tell Statecraft that the coding agent on a worker run has ended
/// (`localAgentTasks:reportAgentStopped`). When the run still has work for
/// the agent, the worker fails it with `reason` straight away. Returns what
/// Statecraft said, or `None` when it could not be asked.
async fn report_worker_agent_ended(run_id: &str, reason: Option<&str>) -> Option<AgentEndReport> {
    if run_id.is_empty() {
        return None;
    }
    let client = signed_in_client()?;
    let mut args = json!({ "runId": run_id });
    if let Some(r) = reason.map(str::trim).filter(|r| !r.is_empty()) {
        args["error"] = json!(r);
    }
    let call = client.mutation("localAgentTasks:reportAgentStopped", args);
    match tokio::time::timeout(REPORT_TIMEOUT, call).await {
        Ok(Ok(value)) => parse_end_report(&value),
        Ok(Err(err)) => {
            tracing::warn!("telling Statecraft the coding agent ended failed: {err:#}");
            None
        }
        Err(_) => {
            tracing::warn!("telling Statecraft the coding agent ended timed out");
            None
        }
    }
}

pub(super) fn parse_end_report(value: &Value) -> Option<AgentEndReport> {
    Some(AgentEndReport {
        work_open: value.get("workOpen").and_then(Value::as_bool)?,
        outcome: RunOutcome::parse(value.get("outcome")),
        run_error: value
            .get("runError")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
    })
}

/// The final state of a worker run's agent. It follows the run:
///
/// - The run was cancelled: the agent was cancelled, however it exited.
/// - The agent exited cleanly and left no work open: it failed when the run
///   failed, and succeeded otherwise.
/// - The agent exited cleanly but left work open: it failed.
///
/// When Statecraft could not be asked, the verdict from the agent's output
/// stands (`finalize_task_verdict`). An agent that crashed has already failed.
pub(super) fn settle_worker_verdict(
    snap: &mut LocalAgentRunSnapshot,
    exit_clean: bool,
    report: Option<&AgentEndReport>,
    last_agent_text: Option<String>,
) {
    let Some(report) = report else {
        return;
    };
    if report.outcome == Some(RunOutcome::Cancelled) {
        snap.state = LocalAgentRunState::Cancelled;
        snap.headline = "Cancelled.".to_string();
        snap.detail = None;
        snap.error = None;
        return;
    }
    if !exit_clean {
        return;
    }
    if report.work_open {
        snap.state = LocalAgentRunState::Failed;
        snap.headline = "The coding agent ended before its task was done.".to_string();
        snap.error = Some(last_agent_text.unwrap_or_else(|| {
            "The coding agent ended without finishing its task.".to_string()
        }));
        return;
    }
    if report.outcome == Some(RunOutcome::Failed) {
        snap.state = LocalAgentRunState::Failed;
        snap.headline = "The run failed.".to_string();
        snap.detail = None;
        snap.error = Some(
            report
                .run_error
                .clone()
                .unwrap_or_else(|| "The run failed in Statecraft. Its page says why.".to_string()),
        );
        return;
    }
    snap.state = LocalAgentRunState::Succeeded;
    snap.phase = LocalAgentPhase::Publish;
    snap.headline = "Finished its part of the run.".to_string();
    snap.detail = None;
    snap.error = None;
}

/// How often the app asks Statecraft whether the agent's run was cancelled.
const CANCEL_POLL: std::time::Duration = std::time::Duration::from_secs(1);

/// Stops the task it holds when dropped.
struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Watch the agent's Statecraft run, and send on `cancelled` once Statecraft
/// says the run was cancelled. The run is the worker run the agent carries
/// out, or the import run it started (`import_run_id`), once it has one.
///
/// Every run page's Cancel only cancels the run in Statecraft. This is how
/// that cancel reaches the agent's processes on this computer, in the
/// desktop app and in `statecraft local run-agent` alike, whether or not a
/// page is open. Returns `None` when this computer is not signed in.
fn watch_run_for_cancel(
    worker_run: Option<String>,
    snapshot: Arc<Mutex<LocalAgentRunSnapshot>>,
    cancelled: tokio::sync::mpsc::Sender<()>,
) -> Option<AbortOnDrop> {
    let client = Arc::new(signed_in_client()?);
    let ask = move |run: String| {
        let client = Arc::clone(&client);
        async move {
            let call = client.query("localAgentTasks:agentRunState", json!({ "runId": run }));
            match tokio::time::timeout(CANCEL_POLL * 2, call).await {
                Ok(Ok(value)) => RunOutcome::parse(value.get("outcome")),
                _ => None,
            }
        }
    };
    Some(AbortOnDrop(tokio::spawn(poll_run_for_cancel(
        worker_run, snapshot, cancelled, CANCEL_POLL, ask,
    ))))
}

/// Ask `ask` how the run stands every `every`, and send on `cancelled` once
/// it says `Cancelled`. A failed ask is tried again on the next tick.
pub(super) async fn poll_run_for_cancel<F, Fut>(
    worker_run: Option<String>,
    snapshot: Arc<Mutex<LocalAgentRunSnapshot>>,
    cancelled: tokio::sync::mpsc::Sender<()>,
    every: std::time::Duration,
    ask: F,
) where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Option<RunOutcome>>,
{
    let mut tick = tokio::time::interval(every);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        let run = worker_run.clone().or_else(|| lock_recover(&snapshot).import_run_id.clone());
        let Some(run) = run.filter(|r| !r.is_empty()) else {
            continue;
        };
        if ask(run).await == Some(RunOutcome::Cancelled) {
            let _ = cancelled.send(()).await;
            return;
        }
    }
}

/// What to say when the agent was stopped by a signal, or `None` when it
/// exited by itself.
#[cfg(unix)]
pub(super) fn exit_signal_message(label: &str, status: std::process::ExitStatus) -> Option<String> {
    use std::os::unix::process::ExitStatusExt;
    let sig = status.signal()?;
    let name = nix::sys::signal::Signal::try_from(sig)
        .map(|s| s.as_str().to_string())
        .unwrap_or_else(|_| format!("signal {sig}"));
    Some(format!(
        "{label} was stopped by {name} (signal {sig}) before it finished. Start the run again."
    ))
}

#[cfg(not(unix))]
fn exit_signal_message(_label: &str, _status: std::process::ExitStatus) -> Option<String> {
    None
}

/// What to say when the agent exited with an error and gave no reason.
pub(super) fn exit_message(label: &str, status: Option<std::process::ExitStatus>) -> String {
    match status.and_then(|s| s.code()) {
        Some(code) => format!("{label} exited with code {code}. Start the run again."),
        None => format!("{label} ended without an exit code. Start the run again."),
    }
}

pub(super) fn finalize_task_verdict(
    snap: &mut LocalAgentRunSnapshot,
    tracker: &StreamTracker,
    task_kind: LocalAgentTaskKind,
) {
    match task_kind {
        LocalAgentTaskKind::DesignSystemImport => {
            if tracker.publish_succeeded {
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
            if tracker.finish_succeeded
                || (snap.created_project_id.is_some() && tracker.saw_state_commit)
            {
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
            // A copy or a branch that Statecraft commits is judged by its
            // diff later. In the folder itself, git's view of the folder
            // before and after decides. When git cannot tell, a run whose
            // every file change was refused or failed, and that ran no
            // command, changed nothing.
            let in_folder = !tracker.diff_decides;
            let unchanged = in_folder
                && match tracker.tree_changed {
                    Some(changed) => !changed,
                    None => !tracker.ran_command && !tracker.saw_repo_write && tracker.failed_writes > 0,
                };
            if unchanged {
                snap.state = LocalAgentRunState::Failed;
                snap.headline = "Agent finished without applying changes.".to_string();
                snap.error = Some(if tracker.failed_writes > 0 {
                    format!(
                        "No files were changed. The agent tried to change files {} time{}, and every change was refused or failed.",
                        tracker.failed_writes,
                        if tracker.failed_writes == 1 { "" } else { "s" }
                    )
                } else {
                    "No files were changed. The agent did not change any files.".to_string()
                });
            } else if tracker.saw_repo_write
                || (in_folder && tracker.tree_changed == Some(true))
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
            if tracker.publish_succeeded {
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
        // The run's own page shows what was built. This verdict from the
        // agent's output is the fallback: when the agent exits, Statecraft is
        // asked whether work is still open (`settle_worker_verdict`). From
        // the output, the agent's part is done only when `read_run_task`
        // last told it to stop.
        LocalAgentTaskKind::ComponentImport
        | LocalAgentTaskKind::Trace
        | LocalAgentTaskKind::FigmaImport
        | LocalAgentTaskKind::Proposal
        | LocalAgentTaskKind::Export
        | LocalAgentTaskKind::PrReview
        | LocalAgentTaskKind::JourneyRun => {
            if tracker.run_task_stopped {
                snap.state = LocalAgentRunState::Succeeded;
                snap.phase = LocalAgentPhase::Publish;
                snap.headline = "Finished its part of the run.".to_string();
                snap.detail = None;
            } else {
                snap.state = LocalAgentRunState::Failed;
                snap.headline = "The coding agent ended before its task was done.".to_string();
                snap.error = Some(tracker.last_agent_text.clone().unwrap_or_else(|| {
                    "The coding agent ended without finishing its task.".to_string()
                }));
            }
        }
    }
}

/// Parse an npm-generated Windows `.cmd` shim (e.g. `%APPDATA%\npm\claude.cmd`
/// or `codex.cmd`) to find the underlying JS entrypoint referenced via
/// `%dp0%\...`. Spawning `node <script.js>` directly avoids `cmd.exe` and
/// Rust's CVE-2024-24576 `InvalidInput` rejection of multi-line prompts passed
/// to `.cmd` / `.bat` files.
#[cfg(any(windows, test))]
fn resolve_windows_npm_cmd_js(cmd_path: &Path) -> Option<std::path::PathBuf> {
    let ext = cmd_path.extension()?.to_str()?;
    if !ext.eq_ignore_ascii_case("cmd") && !ext.eq_ignore_ascii_case("bat") {
        return None;
    }
    let dir = cmd_path.parent()?;
    let contents = std::fs::read_to_string(cmd_path).ok()?;
    for line in contents.lines().rev() {
        let Some(pos) = line.find("%dp0%") else {
            continue;
        };
        let rest = &line[pos + "%dp0%".len()..];
        let end = rest.find(['"', '\r', '\n']).unwrap_or(rest.len());
        let rel = rest[..end].trim_start_matches(['\\', '/']);
        if rel.ends_with(".js") || rel.ends_with(".mjs") || rel.ends_with(".cjs") {
            let candidate = dir.join(rel.replace('\\', std::path::MAIN_SEPARATOR_STR));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(test)]
mod windows_cmd_shim_tests {
    use super::*;

    #[test]
    fn resolves_js_entrypoint_from_npm_cmd_shim() {
        let dir = tempfile::tempdir().unwrap();
        let js = dir.path().join("node_modules/@anthropic-ai/claude-code/cli.js");
        std::fs::create_dir_all(js.parent().unwrap()).unwrap();
        std::fs::write(&js, "console.log('hi');\n").unwrap();

        let shim = dir.path().join("claude.cmd");
        std::fs::write(
            &shim,
            "@ECHO off\r\n\
             GOTO start\r\n\
             :find_dp0\r\n\
             SET dp0=%~dp0\r\n\
             EXIT /b\r\n\
             :start\r\n\
             SETLOCAL\r\n\
             CALL :find_dp0\r\n\
             \"%_prog%\"  \"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js\" %*\r\n",
        )
        .unwrap();

        assert_eq!(resolve_windows_npm_cmd_js(&shim), Some(js));
        assert_eq!(resolve_windows_npm_cmd_js(&dir.path().join("claude.exe")), None);
    }
}

