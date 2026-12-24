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

use std::collections::HashMap;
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
use crate::change_request_cli::{self, ChangeRequestHost};
use crate::change_request_git;
use crate::handoff_copy::{BuildCheckOutcome, BuildCheckRun, BuildCheckSkip, HandoffCopy, WriteBackDecision, WriteBackPlan};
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
    // Worker runs whose model part the agent carries out in place of an
    // Anthropic key. The worker does the rest. See [`is_worker_task`].
    ComponentImport,
    Trace,
    FigmaImport,
    Proposal,
    Export,
    PrReview,
    /// A journey survey or build run by the worker (`journeyImports:create`
    /// with a coding agent). Not [`LocalAgentTaskKind::JourneyImport`], where
    /// the agent starts the run itself with `start_journey_import`.
    JourneyRun,
}

/// A worker run whose model part the agent carries out: it reads each task
/// with `read_run_task`, calls the task's tools with `call_run_tool`, and
/// ends it with `finish_run_task` (`backend/localAgentTasks.ts`). It needs no
/// folder and no file tools: the worker runs every tool.
pub fn is_worker_task(kind: LocalAgentTaskKind) -> bool {
    matches!(
        kind,
        LocalAgentTaskKind::ComponentImport
            | LocalAgentTaskKind::Trace
            | LocalAgentTaskKind::FigmaImport
            | LocalAgentTaskKind::Proposal
            | LocalAgentTaskKind::Export
            | LocalAgentTaskKind::PrReview
            | LocalAgentTaskKind::JourneyRun
    )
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
    /// Component edits runs: clear only the pending edits for these
    /// components when publishing, the ones whose source file was found,
    /// each with when it last changed before the run. A skipped edit, and an
    /// edit changed during the run, stay pending.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clear_pending_edits_for: Option<Vec<EditToClear>>,
    /// Design-system import from a repository: its full https, http or SSH address. The
    /// repository is cloned before the agent starts, and the agent writes the
    /// address into `statecraft.yaml`. See [`repo_to_fetch`] and [`fetch_repo`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo_url: Option<String>,
    /// Branch of `repo_url`. `None` uses the repository's default branch.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo_branch: Option<String>,
    /// The Statecraft run whose model part the agent carries out, for the
    /// kinds [`is_worker_task`] covers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub statecraft_run_id: Option<String>,
    /// `HandoffCode` only: commit the change to a new branch in the chosen
    /// folder, push it, and open a pull request or merge request.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub change_request: Option<ChangeRequestOptions>,
    /// `HandoffCode` only: the repository folder the design's images are
    /// copied into, as the user chose it in the handoff step. Absent means
    /// `handoff.assetsFolder` in statecraft.yaml.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assets_folder: Option<String>,
    /// Handoff only: the journey's transitions, one line each, such as
    /// `Cart -> Checkout, "Pay"`. The prompt lists them and tells the agent to
    /// build only these. An empty list means the journey has none. Absent
    /// when the editor did not send them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transitions: Option<Vec<String>>,
    /// `HandoffCode` only: the command that checks the agent's change, as the
    /// user typed it in the handoff step. Absent means `install.verifyCommand`
    /// in statecraft.yaml.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verify_command: Option<String>,
}

/// A code handoff that ends in a pull request or merge request, made from the
/// user's own checkout with their own git credentials.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeRequestOptions {
    /// The host the user chose in the handoff screen.
    pub host: ChangeRequestHost,
    /// The branch the request targets. `None` uses the repository's default branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    /// The new branch for the change. Statecraft names it when this is absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Open the request with `gh` or `glab`. When false, the agent pushes the
    /// branch and the user opens the request.
    #[serde(default)]
    pub open_request: bool,
}

/// Can this name be used as a git branch in the agent's commands? Letters,
/// digits, `.`, `_`, `-` and `/`, not starting with `-` and with no `..`.
fn is_safe_branch_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 200
        && !name.starts_with(['-', '/', '.'])
        && !name.ends_with(['/', '.'])
        && !name.contains("..")
        && !name.contains("//")
        && !name.ends_with(".lock")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/'))
}

/// Check the branch names of a change request, and name its new branch when
/// the request did not.
fn prepare_change_request(task: &mut LocalAgentTaskOptions, now_ms: u128) -> Result<()> {
    let Some(cr) = task.change_request.as_mut() else {
        return Ok(());
    };
    if task.kind != LocalAgentTaskKind::HandoffCode {
        bail!("Only a code handoff can open a pull request or merge request.");
    }
    cr.base_branch = cr
        .base_branch
        .take()
        .map(|b| b.trim().to_string())
        .filter(|b| !b.is_empty());
    if let Some(base) = cr.base_branch.as_deref() {
        if !is_safe_branch_name(base) {
            bail!("`{base}` cannot be used as a base branch. Use letters, numbers, `.`, `_`, `-` and `/`.");
        }
    }
    let branch = match cr.branch.take().map(|b| b.trim().to_string()).filter(|b| !b.is_empty()) {
        Some(b) => b,
        None => format!("statecraft/handoff-{}", radix36(now_ms)),
    };
    if !is_safe_branch_name(&branch) {
        bail!("`{branch}` cannot be used as a branch name. Use letters, numbers, `.`, `_`, `-` and `/`.");
    }
    cr.branch = Some(branch);
    Ok(())
}

fn radix36(mut n: u128) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".to_string();
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

/// The steps after the change is made and checked: commit to a new branch,
/// push it, and open the request or leave that to the user.
fn change_request_steps(cr: &ChangeRequestOptions) -> String {
    let branch = cr.branch.as_deref().unwrap_or("statecraft/handoff");
    let request = cr.host.request_name();
    let commit_push = format!(
        "5) create a new branch with `git switch -c {branch}`, commit only the files you changed for this design with a short message, and push it with `git push -u origin {branch}` using the existing git credentials (do not change any git configuration or credentials); "
    );
    let open = if cr.open_request {
        let command = match (cr.host, cr.base_branch.as_deref()) {
            (ChangeRequestHost::Github, Some(base)) => {
                format!("gh pr create --head {branch} --base {base} --fill")
            }
            (ChangeRequestHost::Github, None) => format!("gh pr create --head {branch} --fill"),
            (ChangeRequestHost::Gitlab, Some(base)) => format!(
                "glab mr create --source-branch {branch} --target-branch {base} --fill --yes"
            ),
            (ChangeRequestHost::Gitlab, None) => {
                format!("glab mr create --source-branch {branch} --fill --yes")
            }
        };
        format!(
            "6) open the {request} with `{command}`, then edit its description to summarise the change; \
             7) summarize the modified files, the verification results, the branch, and the {request} link."
        )
    } else {
        format!(
            "6) do not open a {request}: the user opens it; \
             7) summarize the modified files, the verification results, and the branch name."
        )
    };
    format!("{commit_push}{open}")
}

/// Where a repository given by address is cloned for a coding-agent import:
/// `~/.statecraft/repos/<host name>/<path>`. The folder is named from the
/// parsed host name and path, so the https and SSH addresses of one repository
/// (`https://github.com/acme/ui` and `git@github.com:acme/ui.git`) share it.
/// The address rules are [`crate::git_address::parse_repo_address`].
fn repo_folder_for(url: &str) -> Result<PathBuf> {
    let address = crate::git_address::parse_repo_address(url, crate::git_address::GitHostOptions::local())
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    let home = directories::BaseDirs::new()
        .map(|b| b.home_dir().to_path_buf())
        .ok_or_else(|| anyhow::anyhow!("no home folder"))?;
    // An IPv6 host name keeps no brackets or colons in a folder name.
    let host = address.parts.hostname.trim_start_matches('[').trim_end_matches(']').replace(':', "-");
    let mut dir = home.join(".statecraft").join("repos").join(host);
    for p in address.path.split('/') {
        dir.push(p);
    }
    Ok(dir)
}

/// Can a repository at this address be fetched for a coding-agent import?
/// The same rules `repo_folder_for` applies: an https, http or SSH address
/// with an owner and a name, and no path part that could leave the clone folder.
pub fn is_fetchable_repo_url(url: &str) -> bool {
    repo_folder_for(url).is_ok()
}

/// The repository an import should fetch before the agent starts: given by
/// address, with no folder.
fn repo_to_fetch(folder: Option<&Path>, task: &LocalAgentTaskOptions) -> Option<(String, Option<String>)> {
    let is_import = matches!(
        task.kind,
        LocalAgentTaskKind::DesignSystemImport | LocalAgentTaskKind::JourneyImport
    );
    if folder.is_some_and(|f| !f.as_os_str().is_empty()) || !is_import {
        return None;
    }
    let url = task.repo_url.as_deref().map(str::trim).filter(|u| !u.is_empty())?;
    let branch = task.repo_branch.as_deref().map(str::trim).filter(|b| !b.is_empty());
    Some((url.to_string(), branch.map(str::to_string)))
}

/// Run one git command, copying its progress lines into the run's detail and
/// its stage lines into the activity log. Uses this computer's own Git sign-in,
/// with prompts off so a missing one fails instead of waiting.
async fn run_git_step(
    args: Vec<String>,
    snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>,
    seq: &mut usize,
    cancel_rx: &mut watch::Receiver<bool>,
    on_update: Option<&Arc<dyn Fn(&LocalAgentRunSnapshot) + Send + Sync>>,
) -> Result<()> {
    let mut child = Command::new("git")
        .args(&args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("running git")?;
    let mut stderr = child.stderr.take().expect("piped stderr");
    let mut buf = [0u8; 4096];
    let mut pending = String::new();
    let mut tail: Vec<String> = Vec::new();
    let mut last_emit = 0.0;
    let mut cancel_closed = false;
    loop {
        tokio::select! {
            read = tokio::io::AsyncReadExt::read(&mut stderr, &mut buf) => {
                let n = read.unwrap_or(0);
                if n == 0 { break; }
                pending.push_str(&String::from_utf8_lossy(&buf[..n]));
                // Git rewrites its progress line with \r and ends stages with \n.
                while let Some(i) = pending.find(['\r', '\n']) {
                    let ended = pending.as_bytes()[i] == b'\n';
                    let line = pending[..i].trim().to_string();
                    pending.drain(..=i);
                    if line.is_empty() { continue; }
                    let mut snap = lock_recover(snapshot);
                    snap.detail = Some(clamp_line(&line, 200));
                    snap.updated_at_ms = now_ms();
                    if ended {
                        *seq += 1;
                        let at = now_ms();
                        snap.activities.push(LocalAgentActivity {
                            id: format!("fetch-{seq}"),
                            kind: "tool".to_string(),
                            at,
                            text: clamp_line(&line, 200),
                            detail: None,
                            icon: Some("download".to_string()),
                        });
                        if !line.starts_with("Cloning into") {
                            tail.push(line);
                        }
                        if tail.len() > 6 { tail.remove(0); }
                    }
                    let now = now_ms();
                    if ended || now - last_emit > 250.0 {
                        last_emit = now;
                        let out = snap.clone();
                        drop(snap);
                        if let Some(cb) = on_update { cb(&out); }
                    }
                }
            }
            changed = cancel_rx.changed(), if !cancel_closed => {
                if changed.is_err() {
                    cancel_closed = true;
                } else if *cancel_rx.borrow() {
                    let _ = child.kill().await;
                    bail!("Cancelled.");
                }
            }
        }
    }
    let status = child.wait().await.context("running git")?;
    if !status.success() {
        bail!("{}", tail.join("\n"));
    }
    Ok(())
}

/// End a run whose repository fetch stopped, by a cancel or an error.
///
/// The fetch shows git's latest progress line as the run's detail. It is
/// cleared here: after a failure it is the last line of git's error, such as
/// "and the repository exists.", which the page would show after the headline.
/// The whole error is in `error`.
fn mark_fetch_ended(snap: &mut LocalAgentRunSnapshot, cancelled: bool, url: &str, err: &anyhow::Error) {
    snap.state = if cancelled { LocalAgentRunState::Cancelled } else { LocalAgentRunState::Failed };
    snap.headline = if cancelled {
        "Cancelled.".to_string()
    } else {
        "Could not fetch the repository.".to_string()
    };
    snap.detail = None;
    snap.error = (!cancelled).then(|| {
        format!(
            "Check the address, and that Git on this computer can sign in to {url}.\n\n{}",
            format!("{err:#}").trim()
        )
    });
    snap.updated_at_ms = now_ms();
}

/// Clone the repository into `dir`, or bring an earlier clone up to date on
/// the branch asked for. Git refuses rather than overwrite uncommitted changes.
async fn fetch_repo(
    url: &str,
    branch: Option<&str>,
    dir: &Path,
    snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>,
    cancel_rx: &mut watch::Receiver<bool>,
    on_update: Option<&Arc<dyn Fn(&LocalAgentRunSnapshot) + Send + Sync>>,
) -> Result<()> {
    let mut seq = 0usize;
    let at = |rest: &[&str]| {
        let mut args = vec!["-C".to_string(), dir.display().to_string()];
        args.extend(rest.iter().map(|a| a.to_string()));
        args
    };
    // A clone stopped part way, for example by a crash, has a `.git` folder
    // but no commit. Start it again.
    if dir.join(".git").is_dir() {
        let has_commit = Command::new("git")
            .args(["-C", &dir.display().to_string(), "rev-parse", "--verify", "HEAD"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .is_ok_and(|s| s.success());
        if !has_commit {
            std::fs::remove_dir_all(dir).with_context(|| format!("removing {}", dir.display()))?;
        }
    }
    let steps = if dir.join(".git").is_dir() {
        // An earlier import may have cloned from another address that names
        // the same folder, such as the SSH form of the same repository. Fetch
        // from the address this import asked for.
        let mut steps = vec![at(&["remote", "set-url", "origin", "--", url]), at(&["fetch", "--progress", "origin"])];
        if let Some(b) = branch {
            steps.push(at(&["checkout", b]));
        }
        steps.push(at(&["pull", "--ff-only", "--progress"]));
        steps
    } else {
        if let Some(parent) = dir.parent() {
            std::fs::create_dir_all(parent).with_context(|| format!("creating {}", parent.display()))?;
        }
        let mut args = vec!["clone".to_string(), "--progress".to_string()];
        if let Some(b) = branch {
            args.extend(["--branch".to_string(), b.to_string()]);
        }
        args.extend(["--".to_string(), url.to_string(), dir.display().to_string()]);
        vec![args]
    };
    for step in steps {
        run_git_step(step, snapshot, &mut seq, cancel_rx, on_update).await?;
    }
    Ok(())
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
    /// Cloning or updating the repository given by address. Only runs given
    /// `repo_url` have this step.
    Fetch,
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
    /// The repository address this run fetches first, when it was given one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_url: Option<String>,
    /// The Statecraft import run the agent started (`start_design_system_import`
    /// or `start_journey_import`), and the editor page that shows it. The user
    /// reviews and publishes there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub import_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub import_run_url: Option<String>,
    /// A code handoff to a local folder: what the agent changed in its copy,
    /// waiting for the user to approve or decline. Present only while the
    /// run waits. See [`crate::handoff_copy`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub write_back: Option<WriteBackPlan>,
    /// The user declined a code handoff's changes, so nothing was written.
    /// Set with state `cancelled`, so the editor can say "Declined" rather
    /// than "Cancelled".
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub declined: bool,
    /// A code handoff ended because the agent changed no files, so nothing
    /// was written or committed. Set with state `failed`, so the editor does
    /// not show the code or apply steps as done.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_changes: bool,
    /// A code handoff's build check did not run, and why. Holds the build
    /// command statecraft.yaml declares, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_check_skipped: Option<BuildCheckSkip>,
    /// A code handoff's build check that ran in the copy: the command
    /// statecraft.yaml declares, whether it passed, and its output if not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_check: Option<BuildCheckRun>,
    pub activities: Vec<LocalAgentActivity>,
}

pub struct RunningAgentHandle {
    snapshot: Arc<Mutex<LocalAgentRunSnapshot>>,
    cancel_tx: watch::Sender<bool>,
    decision_tx: watch::Sender<Option<WriteBackDecision>>,
}

impl RunningAgentHandle {
    pub fn snapshot(&self) -> LocalAgentRunSnapshot {
        lock_recover(&self.snapshot).clone()
    }

    /// Answer the approval screen of a code handoff to a local folder. An
    /// approval sent before the run lists its changes is ignored. A decline
    /// counts at any time.
    pub fn respond(&self, decision: WriteBackDecision) {
        let _ = self.decision_tx.send(Some(decision));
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
            snap.write_back = None;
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
    /// Start the coding agent in a process group of its own, and stop the
    /// whole group on cancel, so programs the agent started stop with it. The
    /// desktop app sets this, since the agent runs inside the app's process.
    /// `statecraft local run-agent` leaves it off: whoever starts that command
    /// gives it a new group, and the agent shares it. A code handoff on a
    /// copy of the folder always gets a group of its own, which is stopped
    /// when the agent exits.
    pub own_process_group: bool,
    /// Asks the user to approve a code handoff's changes before they are
    /// written to their folder. The desktop app shows a native dialog.
    /// `None` waits for [`RunningAgentHandle::respond`] instead.
    pub confirm_write_back: Option<ConfirmWriteBack>,
}

/// Shows the user a code handoff's changes and returns their answer. A
/// dialog that cannot be shown must return [`WriteBackDecision::Decline`].
pub type ConfirmWriteBack = Arc<
    dyn Fn(WriteBackReview) -> std::pin::Pin<Box<dyn std::future::Future<Output = WriteBackDecision> + Send>>
        + Send
        + Sync,
>;

/// What the approval dialog shows: the files Statecraft would write, the
/// files it refused with their reasons, and the build check's result. The
/// browser shows the same from the run's snapshot.
#[derive(Debug, Clone)]
pub struct WriteBackReview {
    /// The folder's name, for messages.
    pub label: String,
    pub plan: WriteBackPlan,
    /// The build check, when it ran.
    pub build_check: Option<BuildCheckRun>,
    /// Why the build check did not run, when it did not.
    pub build_check_skipped: Option<BuildCheckSkip>,
}

/// The most files the approval dialog lists by name, in each list.
const DIALOG_FILES_SHOWN: usize = 15;
/// The most lines of a failed build check's output the dialog shows.
const DIALOG_OUTPUT_LINES: usize = 10;

/// The text of the desktop app's approval dialog for `review`.
pub fn write_back_dialog_body(review: &WriteBackReview) -> String {
    let label = &review.label;
    let plan = &review.plan;
    let mut lines: Vec<String> = plan
        .files
        .iter()
        .take(DIALOG_FILES_SHOWN)
        .map(|f| match (f.new_file, f.conflict) {
            (_, true) => format!("  {} (you changed this file since the copy was made)", f.rel),
            (true, false) => format!("  {} (new)", f.rel),
            (false, false) => format!("  {}", f.rel),
        })
        .collect();
    if plan.files.len() > DIALOG_FILES_SHOWN {
        lines.push(format!("  and {} more", plan.files.len() - DIALOG_FILES_SHOWN));
    }
    let n = plan.files.len();
    let mut body = format!(
        "The coding agent changed {n} file{} in a copy of {label}. Statecraft writes them to {label} only if you approve:\n\n{}",
        if n == 1 { "" } else { "s" },
        lines.join("\n"),
    );
    if let Some(check) = &review.build_check {
        if check.passed {
            body.push_str(&format!("\n\nThe build check `{}` passed in the agent's copy.", check.command));
        } else {
            body.push_str(&format!(
                "\n\nThe build check `{}` failed in the agent's copy of {}. Read its output before you approve the changes.",
                check.command, check.cwd,
            ));
            if let Some(output) = check.output.as_deref().map(str::trim).filter(|o| !o.is_empty()) {
                let all: Vec<&str> = output.lines().collect();
                let tail = &all[all.len().saturating_sub(DIALOG_OUTPUT_LINES)..];
                body.push_str(&format!("\n\nThe end of its output:\n{}", tail.join("\n")));
            }
        }
    } else if let Some(skip) = &review.build_check_skipped {
        body.push_str(&format!("\n\nThe build check did not run: {}.", skip.reason.trim_end_matches('.')));
        if let (true, Some(command)) = (skip.after_approval, skip.command.as_deref()) {
            body.push_str(&format!(" Run `{command}` in {} after you approve.", skip.cwd));
        }
    }
    if !plan.rejected.is_empty() {
        let r = plan.rejected.len();
        let mut refused: Vec<String> = plan
            .rejected
            .iter()
            .take(DIALOG_FILES_SHOWN)
            .map(|p| if p.rel.is_empty() { format!("  {}", p.reason) } else { format!("  {}: {}", p.rel, p.reason) })
            .collect();
        if r > DIALOG_FILES_SHOWN {
            refused.push(format!("  and {} more", r - DIALOG_FILES_SHOWN));
        }
        body.push_str(&format!(
            "\n\nStatecraft will not write {r} other file{}:\n{}",
            if r == 1 { "" } else { "s" },
            refused.join("\n"),
        ));
    }
    body.push_str("\n\nYour existing files are backed up first, and nothing is committed.");
    body
}

/// How long a cancelled agent's group has to exit after SIGTERM before it gets
/// SIGKILL. With the 1 second check for a cancel in Statecraft
/// (`CANCEL_POLL`), every process is gone within about 4 seconds of Cancel.
const AGENT_STOP_GRACE: std::time::Duration = std::time::Duration::from_secs(3);

/// How long the agent's output is still read after an agent working on a
/// copy exits and its process group is stopped.
const AGENT_OUTPUT_DRAIN: std::time::Duration = std::time::Duration::from_secs(2);

/// Stop a cancelled agent. With its own process group, send SIGTERM to the
/// group, wait up to `AGENT_STOP_GRACE` for the agent to exit, then send
/// SIGKILL to whatever is left in the group. Otherwise kill the agent itself.
async fn stop_agent(child: &mut tokio::process::Child, own_process_group: bool) {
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

/// A value quoted as a JSON string, so it cannot break out of the prompt's
/// argument list.
fn json_quote(raw: &str) -> String {
    serde_json::to_string(raw).unwrap_or_else(|_| "\"\"".to_string())
}

/// Who runs the task and in which folder, for the prompt.
struct PromptAgent<'a> {
    /// The coding agent's name, for example "Claude Code". The agent passes it
    /// to Statecraft as `agentName`, and the run page shows it.
    label: &'a str,
    /// The folder's name, used when there is no repository address.
    folder_name: &'a str,
    /// Statecraft makes the branch, commit, push and request for a change
    /// request, so the agent only edits files. See [`crate::change_request_git`].
    git_by_statecraft: bool,
}

impl PromptAgent<'_> {
    /// Whether Statecraft opens another app (Cursor or Claude Desktop) and ends
    /// the run at once, rather than running a CLI subprocess it can follow up.
    fn is_external(&self) -> bool {
        matches!(self.label, "Cursor" | "Claude Desktop")
    }
}

fn build_task_prompt(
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
fn worker_task_label(kind: LocalAgentTaskKind) -> &'static str {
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
fn worker_task_prompt(task: &LocalAgentTaskOptions) -> String {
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
        kind => format!("Waiting for Statecraft to prepare the {}", worker_task_label(kind)),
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
        kind => format!("Press Enter in {app_label} to carry out the {}.", worker_task_label(kind)),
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
    let handle = RunningAgentHandle {
        snapshot: Arc::clone(&snapshot),
        cancel_tx,
        decision_tx,
    };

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

type OnUpdate = Arc<dyn Fn(&LocalAgentRunSnapshot) + Send + Sync>;

/// A pending component edit a run may clear when it publishes.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct EditToClear {
    pub name: String,
    /// When the edit last changed before the run, as the server reported it.
    #[serde(rename = "changedAt", default, skip_serializing_if = "Option::is_none")]
    pub changed_at: Option<f64>,
}

/// The arguments of `componentEdits:clearAllForDesignSystem` for the edits a
/// run ported, with the time each last changed before the run.
fn clear_args(ds_id: &str, edits: &[EditToClear]) -> serde_json::Value {
    let components: Vec<serde_json::Value> = edits
        .iter()
        .map(|e| match e.changed_at {
            Some(at) => serde_json::json!({ "componentName": e.name, "changedAt": at }),
            None => serde_json::json!({ "componentName": e.name }),
        })
        .collect();
    serde_json::json!({ "designSystemId": ds_id, "components": components })
}

/// The activity line for a clear: which edits were cleared, and which stay
/// pending because a designer changed them during the run.
fn clear_result_text(reply: &serde_json::Value) -> String {
    let names = |key: &str| -> Vec<String> {
        reply
            .get(key)
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|n| n.as_str()).map(ToOwned::to_owned).collect())
            .unwrap_or_default()
    };
    let (cleared, kept) = (names("cleared"), names("kept"));
    let mut text = if cleared.is_empty() {
        "Statecraft cleared no pending component edits.".to_string()
    } else {
        format!("Statecraft cleared the pending edits for {}.", cleared.join(", "))
    };
    if !kept.is_empty() {
        text.push_str(&format!(
            " These stay pending, because a designer changed them during the run: {}.",
            kept.join(", ")
        ));
    }
    text
}

/// After the agent published, clear the edits it ported, with the times
/// Statecraft read before the run. An edit changed since stays pending.
async fn clear_ported_edits(
    ds_id: &str,
    edits: &[EditToClear],
    snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>,
    on_update: Option<&OnUpdate>,
) -> LocalAgentRunSnapshot {
    let text = match signed_in_client() {
        None => "Statecraft could not clear the pending component edits, because this computer is not signed in. They are still pending.".to_string(),
        Some(client) => match client.mutation("componentEdits:clearAllForDesignSystem", clear_args(ds_id, edits)).await {
            Ok(reply) => clear_result_text(&reply),
            Err(err) => {
                let err = format!("{err:#}");
                if crate::backend_client::is_unknown_argument_error(&err, "components") {
                    "Your team's Statecraft server is older and cannot clear only some pending edits. \
                     Update the server. The pending component edits are still pending."
                        .to_string()
                } else {
                    format!("Statecraft could not clear the pending component edits: {err}. They are still pending.")
                }
            }
        },
    };
    let mut snap = lock_recover(snapshot);
    let at = now_ms();
    snap.state = LocalAgentRunState::Succeeded;
    snap.updated_at_ms = at;
    snap.activities.push(LocalAgentActivity {
        id: "pending-edits-cleared".to_string(),
        kind: "tool".to_string(),
        at,
        text,
        detail: None,
        icon: None,
    });
    let out = snap.clone();
    drop(snap);
    if let Some(cb) = on_update {
        cb(&out);
    }
    out
}

/// Check, before a component edits run starts, that the folder is inside a git
/// repository, and find each pending edit's source file on this computer
/// ([`crate::component_source::resolve_component_source`]). The server cannot
/// see this computer's files, and a path stored from the design system page is
/// the YAML's re-export specifier. Returns why the run cannot start, or
/// `None` when the run names no design system.
async fn check_component_edit_sources(
    folder: &Path,
    design_system_id: Option<&str>,
) -> std::result::Result<Option<ComponentSources>, String> {
    let root = crate::component_source::repository_root(folder).map_err(|e| e.to_string())?;
    crate::component_source::check_repository_root(&root).map_err(|e| e.to_string())?;
    let Some(ds_id) = design_system_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let client = signed_in_client().ok_or_else(|| {
        "This computer is not signed in to Statecraft, so the pending component edits could not be checked. \
         Sign in and start the run again."
            .to_string()
    })?;
    let edits = client
        .list_component_edits(ds_id)
        .await
        .map_err(|e| format!("Statecraft could not read the pending component edits: {e:#}"))?;
    Ok(Some(component_sources(folder, &edits)))
}

/// Each pending edit's source file on this computer, or why it is skipped.
#[derive(Debug, Default, PartialEq)]
struct ComponentSources {
    /// Component name and the file's path relative to the folder.
    found: Vec<(String, String)>,
    /// When each edit last changed before the run, by component name.
    changed_at: Vec<(String, f64)>,
    /// Component name and why the edit cannot be made here.
    skipped: Vec<(String, String)>,
    /// The repository's top folder, which the paths in `found` are relative to.
    repository: Option<String>,
}

impl ComponentSources {
    fn skipped_lines(&self) -> Vec<String> {
        self.skipped.iter().map(|(name, why)| format!("{name}: {why}")).collect()
    }

    /// Tell the agent which file each edit changes, and which edits to leave
    /// alone. The agent clears only the edits it ported when it publishes, so
    /// a skipped edit, and any edit made during the run, stays pending.
    #[cfg(test)]
    fn apply_to(&self, task: &mut LocalAgentTaskOptions) {
        self.apply_to_for(task, false);
    }

    fn apply_to_for(&self, task: &mut LocalAgentTaskOptions, external: bool) {
        if !self.found.is_empty() {
            task.clear_pending_edits_for = Some(
                self.found
                    .iter()
                    .map(|(name, _)| EditToClear {
                        name: name.clone(),
                        changed_at: self.changed_at.iter().find(|(n, _)| n == name).map(|(_, at)| *at),
                    })
                    .collect(),
            );
        }
        let mut note = String::new();
        if !self.found.is_empty() {
            if !external {
                note.push_str("Do not clear the pending component edits when you publish. Statecraft clears the ones you port. ");
            }
            let files: Vec<String> = self.found.iter().map(|(name, path)| format!("{name}: `{path}`")).collect();
            let top = self.repository.as_deref().map(|r| format!(", relative to `{r}`")).unwrap_or_default();
            note.push_str(&format!("The source files on this computer{top} are: {}.", files.join("; ")));
        }
        if !self.skipped.is_empty() {
            let names: Vec<&str> = self.skipped.iter().map(|(name, _)| name.as_str()).collect();
            note.push_str(&format!(
                " Do not change these components, because their source files cannot be edited here: {}. \
                 Their pending edits stay pending.",
                names.join(", ")
            ));
        }
        let note = note.trim();
        if note.is_empty() {
            return;
        }
        task.prompt = Some(match task.prompt.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
            Some(brief) => format!("{brief} {note}"),
            None => note.to_string(),
        });
    }
}

fn component_sources(folder: &Path, edits: &[crate::backend_client::ComponentEditRow]) -> ComponentSources {
    let mut out = ComponentSources {
        repository: crate::component_source::repository_root(folder).ok().map(|r| r.display().to_string()),
        ..ComponentSources::default()
    };
    for e in edits {
        if let Some(at) = e.changed_at {
            out.changed_at.push((e.component_name.clone(), at));
        }
        match crate::component_source::resolve_component_source(folder, &e.component_name, &e.component_source_path) {
            Ok(path) => out.found.push((e.component_name.clone(), path)),
            Err(why) => out.skipped.push((e.component_name.clone(), why)),
        }
    }
    out
}

/// List each skipped edit in the run's activity, with the reason.
fn note_skipped_edits(snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>, on_update: Option<&OnUpdate>, sources: &ComponentSources) {
    if sources.skipped.is_empty() {
        return;
    }
    let mut snap = lock_recover(snapshot);
    let at = now_ms();
    for (i, (name, why)) in sources.skipped.iter().enumerate() {
        snap.activities.push(LocalAgentActivity {
            id: format!("skipped-edit-{i}"),
            kind: "tool".to_string(),
            at,
            text: format!("Skipped the pending edit to {name}"),
            detail: Some(why.clone()),
            icon: Some("x".to_string()),
        });
    }
    snap.updated_at_ms = at;
    let out = snap.clone();
    drop(snap);
    if let Some(cb) = on_update {
        cb(&out);
    }
}

/// Whether a handoff copy goes to review after the agent ended in `state`.
/// A run still going does. A failed run does when the copy holds changes, so
/// they are not deleted with it. A cancelled run does not: the user stopped
/// it.
fn copy_goes_to_review(state: LocalAgentRunState, copy: &HandoffCopy) -> bool {
    match state {
        LocalAgentRunState::Running => true,
        LocalAgentRunState::Failed => copy.plan().is_ok_and(|plan| !plan.files.is_empty()),
        _ => false,
    }
}

/// A cancelled run's copy is deleted with any changes in it. When it holds
/// changes, the run's activity says so.
fn note_discarded_copy(
    out: LocalAgentRunSnapshot,
    copy: &HandoffCopy,
    snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>,
    on_update: Option<&OnUpdate>,
) -> LocalAgentRunSnapshot {
    if out.state != LocalAgentRunState::Cancelled {
        return out;
    }
    let changed = copy.changed_file_count();
    let mut snap = lock_recover(snapshot);
    let at = now_ms();
    snap.state = LocalAgentRunState::Cancelled;
    snap.headline = "Cancelled.".to_string();
    snap.detail = None;
    snap.updated_at_ms = at;
    if changed > 0 {
        snap.activities.push(LocalAgentActivity {
            id: "copy-discarded".to_string(),
            kind: "tool".to_string(),
            at,
            text: format!(
                "Statecraft discarded the agent's changes to {changed} file{} because the run was cancelled. No files in your folder were changed.",
                if changed == 1 { "" } else { "s" }
            ),
            detail: None,
            icon: Some("x".to_string()),
        });
    }
    let out = snap.clone();
    drop(snap);
    if let Some(cb) = on_update {
        cb(&out);
    }
    out
}

/// The agent ended with an error but changed files in the copy. The run goes
/// on to review, and the agent's error is listed in its activity.
fn review_after_agent_error(snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>, on_update: Option<&OnUpdate>) {
    let mut snap = lock_recover(snapshot);
    let at = now_ms();
    let error = snap.error.take();
    snap.state = LocalAgentRunState::Running;
    snap.updated_at_ms = at;
    snap.activities.push(LocalAgentActivity {
        id: "agent-error".to_string(),
        kind: "tool".to_string(),
        at,
        text: "The agent stopped with an error. Review the changes it made before Statecraft writes them.".to_string(),
        detail: error,
        icon: Some("x".to_string()),
    });
    let out = snap.clone();
    drop(snap);
    if let Some(cb) = on_update {
        cb(&out);
    }
}

/// The skipped build check of a code handoff that does not work on a copy:
/// a pull request or merge request, or a new folder.
fn handoff_check_skip_without_copy(folder: &Path, is_scratch: bool, verify_command: Option<&str>) -> BuildCheckSkip {
    let declared = crate::handoff_copy::build_check_command(folder, verify_command).ok();
    let cwd = declared.as_ref().map(|c| c.cwd.clone()).unwrap_or_else(|| folder.to_path_buf());
    BuildCheckSkip {
        reason: if is_scratch { "not run in a new folder" } else { "not run for pull requests" }.to_string(),
        command: declared.map(|c| c.command),
        cwd: cwd.display().to_string(),
        after_approval: false,
    }
}

/// Copy the user's folder for a code handoff. On failure, returns the failed
/// run to end with.
async fn make_handoff_copy(
    folder: &Path,
    run_id: &str,
    repo_name: &str,
    verify_command: Option<&str>,
    snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>,
    on_update: Option<&OnUpdate>,
) -> std::result::Result<HandoffCopy, LocalAgentRunSnapshot> {
    note_step_with_icon(snapshot, on_update, "copy", format!("Copying {repo_name} for the agent to work on"), "folder");
    let (source, id, verify) = (folder.to_path_buf(), run_id.to_string(), verify_command.map(str::to_string));
    let made = tokio::task::spawn_blocking(move || HandoffCopy::create(&source, &id, verify.as_deref()))
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))
        .and_then(|r| r);
    match made {
        Ok(copy) => {
            let mut snap = lock_recover(snapshot);
            snap.detail = Some(format!(
                "The agent works on a copy. Statecraft asks you before it writes anything to {repo_name}."
            ));
            snap.build_check_skipped = copy.build_check_skip();
            Ok(copy)
        }
        Err(err) => Err(finish_snapshot(
            snapshot,
            on_update,
            LocalAgentRunState::Failed,
            format!("Could not copy {repo_name}."),
            Some(format!("{err:#}")),
        )),
    }
}

/// The task prompt for an agent that works on a copy of the folder.
/// Without installed packages in the copy, the build check cannot run, so the
/// prompt tells the agent not to try.
fn copy_prompt(prompt: &str, copy: &Path, has_installed_packages: bool) -> String {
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

/// After the agent has finished in its copy: list its changes, wait for the
/// user to approve or decline, and write back what they approved. The copy
/// is deleted when this returns.
async fn finish_handoff_copy(
    copy: HandoffCopy,
    run_id: &str,
    snapshot: Arc<Mutex<LocalAgentRunSnapshot>>,
    on_update: Option<OnUpdate>,
    mut cancel_rx: watch::Receiver<bool>,
    mut decision_rx: watch::Receiver<Option<WriteBackDecision>>,
    confirm: Option<ConfirmWriteBack>,
) -> LocalAgentRunSnapshot {
    let on_update = on_update.as_ref();
    let repo_name = lock_recover(&snapshot).repo_name.clone();
    note_step_with_icon(&snapshot, on_update, "plan", "Listing the agent's changes".to_string(), "fileCode");
    let copy = Arc::new(copy);
    // The agent's sandbox refuses `ln` of a file it cannot write. If a hard
    // link to a file outside the copy is there anyway, writing to it in the
    // copy has already changed that file, so the run stops and names it.
    let scanner = Arc::clone(&copy);
    let links = tokio::task::spawn_blocking(move || scanner.hard_links()).await.unwrap_or_default();
    if !links.is_empty() {
        let lines = links.iter().map(|l| l.line()).collect::<Vec<_>>().join("\n");
        return finish_snapshot(
            &snapshot,
            on_update,
            LocalAgentRunState::Failed,
            format!(
                "Statecraft stopped the run. The agent linked a file in the copy to a file outside it, \
                 so a file in {repo_name} may have changed. Nothing was written."
            ),
            Some(format!("Check these files:\n{lines}")),
        );
    }
    let lister = Arc::clone(&copy);
    let plan = match tokio::task::spawn_blocking(move || lister.plan()).await {
        Ok(Ok(plan)) => plan,
        Ok(Err(err)) => {
            return finish_snapshot(&snapshot, on_update, LocalAgentRunState::Failed,
                "Could not list the agent's changes.".to_string(), Some(format!("{err:#}")));
        }
        Err(err) => {
            return finish_snapshot(&snapshot, on_update, LocalAgentRunState::Failed,
                "Could not list the agent's changes.".to_string(), Some(err.to_string()));
        }
    };
    if plan.files.is_empty() {
        let no_changes = plan.rejected.is_empty();
        let error = (!no_changes).then(|| rejected_lines(&plan.rejected));
        // Nothing to apply, so the run does not succeed. The pull request
        // path ends the same way when there is nothing to commit.
        let headline = if no_changes {
            "No changes. The agent did not change any files.".to_string()
        } else {
            format!("Statecraft cannot write the agent's changes. {repo_name} has not changed.")
        };
        {
            let mut snap = lock_recover(&snapshot);
            snap.no_changes = no_changes;
            if no_changes {
                snap.detail = Some(format!("{repo_name} has not changed."));
            }
            if snap.build_check_skipped.is_none() {
                snap.build_check_skipped = Some(BuildCheckSkip {
                    reason: "the agent made no changes".to_string(),
                    command: None,
                    cwd: copy.source().display().to_string(),
                    after_approval: false,
                });
            }
        }
        return finish_snapshot(&snapshot, on_update, LocalAgentRunState::Failed, headline, error);
    }

    // The declared build check runs after the changes are listed, so files
    // the check writes are never offered for write-back. It runs in a
    // sandbox that refuses writes outside the copy, so it cannot change the
    // user's folder before approval. Without that sandbox it does not run.
    if let Ok(check) = copy.build_check_plan() {
        {
            let mut snap = lock_recover(&snapshot);
            advance_phase(&mut snap, LocalAgentPhase::Check);
        }
        note_step_with_icon(
            &snapshot,
            on_update,
            "check",
            format!("Running the build check `{}`", check.command),
            "terminal",
        );
        let cancelled = async {
            let _ = cancel_rx.wait_for(|c| *c).await;
        };
        match crate::handoff_copy::run_build_check(&check, cancelled).await {
            BuildCheckOutcome::Ran(result) => lock_recover(&snapshot).build_check = Some(result),
            BuildCheckOutcome::Skipped(skip) => lock_recover(&snapshot).build_check_skipped = Some(skip),
            BuildCheckOutcome::Cancelled => {
                return finish_snapshot(&snapshot, on_update, LocalAgentRunState::Cancelled, "Cancelled.".to_string(), None);
            }
        }
    }

    {
        let mut snap = lock_recover(&snapshot);
        snap.headline = format!("Check the changes before Statecraft writes them to {repo_name}");
        snap.detail = Some(write_back_summary(&plan));
        snap.write_back = Some(plan.clone());
        snap.updated_at_ms = now_ms();
        let out = snap.clone();
        drop(snap);
        if let Some(cb) = on_update {
            cb(&out);
        }
    }

    let review = {
        let snap = lock_recover(&snapshot);
        WriteBackReview {
            label: repo_name.clone(),
            plan: plan.clone(),
            build_check: snap.build_check.clone(),
            build_check_skipped: snap.build_check_skipped.clone(),
        }
    };
    let decision = wait_for_decision(review, &mut cancel_rx, &mut decision_rx, confirm).await;
    lock_recover(&snapshot).write_back = None;
    let overwrite = match decision {
        None => {
            return finish_snapshot(&snapshot, on_update, LocalAgentRunState::Cancelled, "Cancelled.".to_string(), None);
        }
        Some(WriteBackDecision::Decline) => {
            lock_recover(&snapshot).declined = true;
            return finish_snapshot(
                &snapshot,
                on_update,
                LocalAgentRunState::Cancelled,
                format!("You declined the changes. {repo_name} has not changed."),
                None,
            );
        }
        Some(WriteBackDecision::Approve { overwrite_conflicts }) => overwrite_conflicts,
    };

    note_step_with_icon(&snapshot, on_update, "write", format!("Writing the changes to {repo_name}"), "fileCode");
    let writer = Arc::clone(&copy);
    let id = run_id.to_string();
    let approved = plan.clone();
    let written = tokio::task::spawn_blocking(move || writer.write_back(&approved, overwrite, &id))
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))
        .and_then(|r| r);
    match written {
        Ok(outcome) => {
            let n = outcome.written.len();
            let mut headline = format!("Wrote {n} file{} to {repo_name}.", if n == 1 { "" } else { "s" });
            if !outcome.skipped.is_empty() {
                headline.push_str(&format!(" Left {} unchanged.", outcome.skipped.len()));
            }
            let mut snap = lock_recover(&snapshot);
            snap.detail = (!outcome.skipped.is_empty()).then(|| rejected_lines(&outcome.skipped));
            drop(snap);
            finish_snapshot(&snapshot, on_update, LocalAgentRunState::Succeeded, headline, None)
        }
        Err(err) => finish_snapshot(
            &snapshot,
            on_update,
            LocalAgentRunState::Failed,
            format!("Could not write all the changes to {repo_name}."),
            Some(format!(
                "{err:#}\n\nFiles written before the error are backed up in Statecraft's apply-backups folder."
            )),
        ),
    }
}

/// Wait for the user's answer. `None` means the run was cancelled, which also
/// declines. An approval sent before the plan was listed is ignored.
async fn wait_for_decision(
    review: WriteBackReview,
    cancel_rx: &mut watch::Receiver<bool>,
    decision_rx: &mut watch::Receiver<Option<WriteBackDecision>>,
    confirm: Option<ConfirmWriteBack>,
) -> Option<WriteBackDecision> {
    if *cancel_rx.borrow() {
        return None;
    }
    if *decision_rx.borrow_and_update() == Some(WriteBackDecision::Decline) {
        return Some(WriteBackDecision::Decline);
    }
    let dialog = async {
        match confirm {
            Some(confirm) => Some(confirm(review).await),
            None => std::future::pending().await,
        }
    };
    let answer = async {
        loop {
            if decision_rx.changed().await.is_err() {
                // Nobody can answer any more.
                return Some(WriteBackDecision::Decline);
            }
            if let Some(d) = *decision_rx.borrow_and_update() {
                return Some(d);
            }
        }
    };
    let cancelled = async {
        loop {
            if cancel_rx.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
            if *cancel_rx.borrow() {
                return;
            }
        }
    };
    tokio::select! {
        d = dialog => d,
        d = answer => d,
        _ = cancelled => None,
    }
}

/// One line for the run's detail: how many files are new, changed and in
/// conflict.
fn write_back_summary(plan: &WriteBackPlan) -> String {
    let new = plan.files.iter().filter(|f| f.new_file).count();
    let changed = plan.files.len() - new;
    let mut parts = vec![
        format!("{changed} changed file{}", if changed == 1 { "" } else { "s" }),
        format!("{new} new file{}", if new == 1 { "" } else { "s" }),
    ];
    let conflicts = plan.conflict_count();
    if conflicts > 0 {
        parts.push(format!("{conflicts} you changed since the copy was made"));
    }
    if !plan.rejected.is_empty() {
        parts.push(format!("{} Statecraft will not write", plan.rejected.len()));
    }
    parts.join(", ")
}

fn rejected_lines(rejected: &[crate::folder_apply::RejectedPath]) -> String {
    rejected
        .iter()
        .map(|r| if r.rel.is_empty() { r.reason.clone() } else { format!("{}: {}", r.rel, r.reason) })
        .collect::<Vec<_>>()
        .join("\n")
}

fn configure_claude_args(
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
fn inline_mcp_config(statecraft_cmd: &str, folder: &Path, confine: Option<&Path>) -> String {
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
fn permission_rule_path(path: &Path) -> String {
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
fn claude_copy_args(copy: &Path) -> Vec<String> {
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
fn claude_component_edit_args(folder: &Path) -> Vec<String> {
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
fn configure_codex_args(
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

/// Open Cursor or Claude Desktop with the prompt filled in. The run ends
/// there: the person carries on in that app.
#[allow(clippy::too_many_arguments)]
fn open_external(
    client_id: &str,
    task_kind: LocalAgentTaskKind,
    workspace_ref: Option<&str>,
    task: &LocalAgentTaskOptions,
    folder: &Path,
    is_scratch: bool,
    snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>,
    on_update: Option<&Arc<dyn Fn(&LocalAgentRunSnapshot) + Send + Sync>>,
) -> Result<LocalAgentRunSnapshot> {
    let (agent_label, folder_name) = {
        let snap = lock_recover(snapshot);
        (snap.client_label.clone(), snap.repo_name.clone())
    };
    let agent = PromptAgent { label: &agent_label, folder_name: &folder_name, git_by_statecraft: false };
    match client_id {
        "cursor" => {
            let prompt = build_task_prompt(
                workspace_ref,
                task,
                None,
                is_scratch,
                &agent,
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

            let mut snap = lock_recover(snapshot);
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
            if let Some(cb) = on_update {
                cb(&done_snap);
            }
            Ok(done_snap)
        }
        "claude-desktop" => {
            let prompt = build_task_prompt(
                workspace_ref,
                task,
                Some(folder),
                is_scratch,
                &agent,
            );
            let deeplink = format!("claude://new?q={}", percent_encode_query(&prompt));
            open_os_target(&deeplink, None)
                .context("opening Claude Desktop deeplink (`claude://`)")?;

            let mut snap = lock_recover(snapshot);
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
            if let Some(cb) = on_update {
                cb(&done_snap);
            }
            Ok(done_snap)
        }
        _ => unreachable!("only external clients"),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_cli_subprocess(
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
    let mut cmd = Command::new(cli_bin);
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
enum RunOutcome {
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
struct AgentEndReport {
    /// The run still had work for the agent.
    work_open: bool,
    /// How the run stands. `None` from a Statecraft that does not say.
    outcome: Option<RunOutcome>,
    /// The run's own error, when it failed.
    run_error: Option<String>,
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

fn parse_end_report(value: &Value) -> Option<AgentEndReport> {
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
fn settle_worker_verdict(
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
async fn poll_run_for_cancel<F, Fut>(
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
fn exit_signal_message(label: &str, status: std::process::ExitStatus) -> Option<String> {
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
fn exit_message(label: &str, status: Option<std::process::ExitStatus>) -> String {
    match status.and_then(|s| s.code()) {
        Some(code) => format!("{label} exited with code {code}. Start the run again."),
        None => format!("{label} ended without an exit code. Start the run again."),
    }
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

/// After the agent has finished: commit its changes, push the branch, and
/// open the request when `gh` or `glab` is ready. For agents that only edit
/// files. The branch was made before the agent started.
async fn finish_change_request(
    cr: &ChangeRequestOptions,
    folder: &Path,
    untracked_before: &[String],
    snapshot: Arc<Mutex<LocalAgentRunSnapshot>>,
    on_update: Option<Arc<dyn Fn(&LocalAgentRunSnapshot) + Send + Sync>>,
    mut cancel_rx: watch::Receiver<bool>,
) -> LocalAgentRunSnapshot {
    let on_update = on_update.as_ref();
    let branch = cr.branch.as_deref().unwrap_or_default();
    let request = cr.host.request_name();
    let (label, summary) = {
        let snap = lock_recover(&snapshot);
        (snap.client_label.clone(), snap.result_text.clone())
    };
    let (title, body) = change_request_git::summary_message(summary.as_deref());

    note_step(&snapshot, on_update, "git-commit", format!("Committing to {branch}"));
    match change_request_git::commit_changes(folder, untracked_before, &title, &body).await {
        Ok(true) => {}
        Ok(false) => {
            {
                let mut snap = lock_recover(&snapshot);
                snap.no_changes = true;
                snap.detail = Some(format!("The branch `{branch}` has no new commits and was not pushed."));
            }
            return finish_snapshot(
                &snapshot,
                on_update,
                LocalAgentRunState::Failed,
                format!("{label} made no changes, so nothing was committed."),
                None,
            );
        }
        Err(err) => {
            return finish_snapshot(
                &snapshot,
                on_update,
                LocalAgentRunState::Failed,
                "Could not commit the changes.".to_string(),
                Some(format!("The changes are on the branch `{branch}`, not committed.\n\n{err:#}")),
            );
        }
    }

    note_step(&snapshot, on_update, "git-push", format!("Pushing {branch}"));
    let push = vec![
        "-C".to_string(),
        folder.display().to_string(),
        "push".to_string(),
        "--progress".to_string(),
        "-u".to_string(),
        "origin".to_string(),
        branch.to_string(),
    ];
    let mut seq = 0usize;
    if let Err(err) = run_git_step(push, &snapshot, &mut seq, &mut cancel_rx, on_update).await {
        let cancelled = *cancel_rx.borrow();
        return finish_snapshot(
            &snapshot,
            on_update,
            if cancelled { LocalAgentRunState::Cancelled } else { LocalAgentRunState::Failed },
            if cancelled { "Cancelled.".to_string() } else { "Could not push the branch.".to_string() },
            (!cancelled).then(|| {
                format!(
                    "The change is committed on the branch `{branch}`. Check that git on this computer can push to `origin`.\n\n{}",
                    format!("{err:#}").trim()
                )
            }),
        );
    }

    let mut lines = vec![format!("Branch: {branch}")];
    let tool = cr
        .open_request
        .then(|| change_request_cli::find_tool(cr.host.tool()))
        .flatten();
    let ready = match &tool {
        Some(_) => change_request_cli::check(cr.host).await.ready(),
        None => false,
    };
    let mut headline = format!("Pushed {branch}. Open the {request} from it.");
    if let (Some(bin), true) = (tool, ready) {
        note_step(&snapshot, on_update, "git-request", format!("Opening the {request}"));
        let args = change_request_git::open_request_args(cr.host, branch, cr.base_branch.as_deref(), &title, &body);
        match change_request_git::open_request(&bin, folder, &args).await {
            Ok(url) => {
                headline = format!("Opened the {request}.");
                if let Some(url) = url {
                    lines.push(format!("{}: {url}", capitalise(request)));
                }
            }
            Err(err) => {
                return finish_snapshot(
                    &snapshot,
                    on_update,
                    LocalAgentRunState::Failed,
                    format!("Pushed {branch}, but could not open the {request}."),
                    Some(format!("Open the {request} from the branch `{branch}`.\n\n{err:#}")),
                );
            }
        }
    }

    let mut snap = lock_recover(&snapshot);
    snap.state = LocalAgentRunState::Succeeded;
    snap.phase = LocalAgentPhase::Publish;
    snap.headline = headline;
    snap.detail = None;
    snap.error = None;
    snap.result_text = Some(match snap.result_text.take().filter(|t| !t.trim().is_empty()) {
        Some(text) => format!("{}\n\n{text}", lines.join("\n")),
        None => lines.join("\n"),
    });
    snap.updated_at_ms = now_ms();
    let out = snap.clone();
    drop(snap);
    if let Some(cb) = on_update {
        cb(&out);
    }
    out
}

fn capitalise(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

/// What git sees in a folder: the commits its branches and `HEAD` point at,
/// and each changed or untracked file with its size and change time. Two
/// equal fingerprints mean nothing git can see changed between them. A
/// commit adds a commit id, which stays on its branch after a switch back. A
/// new branch at the same commit, or a switch, adds none.
#[derive(Debug, PartialEq, Eq)]
struct TreeFingerprint {
    commits: std::collections::BTreeSet<String>,
    files: Vec<(String, Option<(u64, std::time::SystemTime)>)>,
}

/// [`working_tree_fingerprint`] on a thread for blocking work, because
/// `git status` can take a second or more in a large repository.
async fn working_tree_fingerprint_off_thread(folder: &Path) -> Option<TreeFingerprint> {
    let folder = folder.to_path_buf();
    tokio::task::spawn_blocking(move || working_tree_fingerprint(&folder)).await.ok().flatten()
}

/// The output of `git <args>` in `folder`, trimmed. `None` when it fails.
fn git_text(folder: &Path, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(folder)
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// See [`TreeFingerprint`]. `None` when git cannot read the folder.
fn working_tree_fingerprint(folder: &Path) -> Option<TreeFingerprint> {
    // A repository with no commit yet has no `HEAD` commit and no branches.
    let mut commits: std::collections::BTreeSet<String> = git_text(folder, &["for-each-ref", "--format=%(objectname)", "refs/heads"])
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(ToOwned::to_owned)
        .collect();
    if let Some(head) = git_text(folder, &["rev-parse", "--verify", "-q", "HEAD"]).filter(|h| !h.is_empty()) {
        commits.insert(head);
    }
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(folder)
        .args(["status", "--porcelain=v1", "-z", "--untracked-files=all"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let top = crate::component_source::repository_root(folder).ok()?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    // Each entry is `XY path`. A rename's old path follows as its own entry.
    let files = text
        .split('\0')
            .filter(|e| !e.is_empty())
            .map(|entry| {
                let path = if entry.len() > 3 && entry.as_bytes()[2] == b' ' { &entry[3..] } else { entry };
                let meta = std::fs::symlink_metadata(top.join(path))
                    .ok()
                    .map(|m| (m.len(), m.modified().unwrap_or(std::time::UNIX_EPOCH)));
                (entry.to_string(), meta)
            })
            .collect();
    Some(TreeFingerprint { commits, files })
}

fn finalize_task_verdict(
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

#[derive(Default)]
struct StreamTracker {
    next_seq: usize,
    saw_publish_call: bool,
    /// A `publish_local_design_system` call returned without an error.
    publish_succeeded: bool,
    /// A `finish_import` call without `failed: true` returned without an error.
    finish_succeeded: bool,
    /// The last `read_run_task` result told the agent to stop: Statecraft has
    /// no more work for it on the run.
    run_task_stopped: bool,
    /// Tool calls waiting for their result: id to (tool name, `failed` argument).
    pending_calls: HashMap<String, (String, bool)>,
    /// Activity entries waiting for their tool call's result, by call id. A
    /// short call is listed once its result says whether it worked. A long
    /// one is listed as running at once, and the entry changes when the
    /// result arrives.
    pending_activities: HashMap<String, PendingActivity>,
    /// Calls that came back with an error, by call id: the activity entry and
    /// its text if the agent's permission rules refused the call. Claude Code
    /// names the refused calls only in its last event
    /// ([`apply_permission_denials`]).
    failed_activities: HashMap<String, (String, String)>,
    saw_create_project_call: bool,
    saw_state_commit: bool,
    saw_repo_write: bool,
    /// File writes that failed or were refused.
    failed_writes: usize,
    /// The agent ran a shell command, which may have changed files.
    ran_command: bool,
    /// The run's diff decides whether it changed anything: a code handoff on
    /// a copy, or on a branch Statecraft commits.
    diff_decides: bool,
    /// A code handoff in the folder itself: whether git saw any file change
    /// between the start and the end of the run. `None` when git could not
    /// tell, for example in a folder that is not a git repository.
    tree_changed: Option<bool>,
    created_project_id: Option<String>,
    last_agent_text: Option<String>,
    last_full_text: Option<String>,
    explicit_error: Option<String>,
}

/// The activity entry for a tool call, in its forms.
struct PendingActivity {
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
fn list_unfinished_calls(snap: &mut LocalAgentRunSnapshot, tracker: &mut StreamTracker) {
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
fn run_task_said_stop(structured: Option<&Value>, text: &str) -> bool {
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

#[cfg(test)]
mod tests {
    use super::*;

    /// An agent in its own process group stops with the programs it started,
    /// even when they ignore SIGTERM.
    #[cfg(unix)]
    #[tokio::test]
    async fn stop_agent_stops_the_whole_process_group() {
        let tmp = tempfile::tempdir().unwrap();
        let pid_file = tmp.path().join("child.pid");
        let script = format!(
            "trap '' TERM; sh -c \"trap '' TERM; while :; do sleep 1; done\" & echo $! > '{}'; wait",
            pid_file.display()
        );
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg(&script).process_group(0).kill_on_drop(true);
        let mut child = cmd.spawn().unwrap();
        let agent = child.id().unwrap() as i32;
        let mut grandchild = None;
        for _ in 0..50 {
            if let Some(pid) = std::fs::read_to_string(&pid_file).ok().and_then(|s| s.trim().parse::<i32>().ok()) {
                grandchild = Some(pid);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        let grandchild = grandchild.expect("the agent started a child");
        stop_agent(&mut child, true).await;
        let alive = |pid: i32| nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None).is_ok();
        assert!(!alive(agent), "the agent is still running");
        // The orphaned child is reaped by init, which can take a moment.
        for _ in 0..50 {
            if !alive(grandchild) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(!alive(grandchild), "the agent's child is still running");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_agent_on_a_copy_leaves_no_process_running_when_it_exits() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let copy = tmp.path().join("copy");
        std::fs::create_dir_all(&copy).unwrap();
        let pid_file = tmp.path().join("bg.pid");
        // A fake agent that starts a loop in the background, which keeps the
        // agent's output open, then exits cleanly.
        let fake = tmp.path().join("fake-agent");
        std::fs::write(
            &fake,
            format!(
                "#!/bin/sh\n( while :; do date > '{tick}'; sleep 0.1; done ) &\necho $! > '{pid}'\nexit 0\n",
                tick = copy.join("tick").display(),
                pid = pid_file.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let snapshot = Arc::new(Mutex::new(blank_snapshot(LocalAgentTaskKind::HandoffCode)));
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let run = run_cli_subprocess(
            "claude-code",
            LocalAgentTaskKind::HandoffCode,
            None,
            false,
            true,
            Some(&copy),
            &fake,
            "statecraft",
            &copy,
            "go",
            snapshot,
            cancel_rx,
            None,
            false,
        );
        tokio::time::timeout(std::time::Duration::from_secs(20), run)
            .await
            .expect("the run ended although a background process held its output");
        let bg: i32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        let alive = |pid: i32| nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None).is_ok();
        for _ in 0..50 {
            if !alive(bg) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(!alive(bg), "the agent's background process is still running");
    }

    #[tokio::test]
    async fn a_run_cancelled_in_statecraft_is_noticed_on_the_next_check() {
        let snapshot = Arc::new(Mutex::new(blank_snapshot(LocalAgentTaskKind::Trace)));
        let asked = Arc::new(Mutex::new(Vec::<String>::new()));
        let cancelled_after = 3;
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let asked_in = Arc::clone(&asked);
        let task = tokio::spawn(poll_run_for_cancel(
            Some("run1".into()),
            Arc::clone(&snapshot),
            tx,
            std::time::Duration::from_millis(10),
            move |run: String| {
                let asked = Arc::clone(&asked_in);
                async move {
                    let mut asked = lock_recover(&asked);
                    asked.push(run);
                    Some(if asked.len() >= cancelled_after { RunOutcome::Cancelled } else { RunOutcome::Running })
                }
            },
        ));
        tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .expect("the cancel was noticed")
            .expect("a cancel was sent");
        task.await.unwrap();
        let asked = lock_recover(&asked).clone();
        assert_eq!(asked.len(), cancelled_after);
        assert!(asked.iter().all(|r| r == "run1"));
    }

    #[tokio::test]
    async fn an_import_run_is_watched_once_the_agent_has_started_it() {
        let snapshot = Arc::new(Mutex::new(blank_snapshot(LocalAgentTaskKind::DesignSystemImport)));
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let task = tokio::spawn(poll_run_for_cancel(
            None,
            Arc::clone(&snapshot),
            tx,
            std::time::Duration::from_millis(10),
            |run: String| async move { (run == "imp1").then_some(RunOutcome::Cancelled) },
        ));
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(rx.try_recv().is_err(), "no run to watch yet");
        lock_recover(&snapshot).import_run_id = Some("imp1".into());
        tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .expect("the cancel was noticed")
            .expect("a cancel was sent");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn a_failed_fetch_shows_only_the_headline_and_the_whole_error() {
        let tmp = tempfile::tempdir().unwrap();
        let snapshot = Arc::new(Mutex::new(blank_snapshot(LocalAgentTaskKind::DesignSystemImport)));
        let (_tx, mut rx) = watch::channel(false);
        let url = tmp.path().join("no-such-repo").display().to_string();
        let err = fetch_repo(&url, None, &tmp.path().join("clone"), &snapshot, &mut rx, None)
            .await
            .expect_err("there is no repository to clone");
        let mut snap = lock_recover(&snapshot).clone();
        assert!(snap.detail.is_some(), "git's last line was the detail during the fetch");
        mark_fetch_ended(&mut snap, false, &url, &err);
        assert_eq!(snap.state, LocalAgentRunState::Failed);
        assert_eq!(snap.headline, "Could not fetch the repository.");
        assert_eq!(snap.detail, None);
        assert!(snap.error.as_deref().unwrap().starts_with("Check the address"), "{:?}", snap.error);
    }

    #[test]
    fn a_cancelled_fetch_has_no_error() {
        let mut snap = blank_snapshot(LocalAgentTaskKind::DesignSystemImport);
        snap.detail = Some("Receiving objects: 40%".to_string());
        mark_fetch_ended(&mut snap, true, "https://github.com/acme/ui", &anyhow::anyhow!("Cancelled."));
        assert_eq!(snap.state, LocalAgentRunState::Cancelled);
        assert_eq!(snap.detail, None);
        assert_eq!(snap.error, None);
    }

    #[tokio::test]
    async fn fetch_repo_clones_then_switches_branch_and_logs_progress() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("src");
        let git = |dir: &Path, args: &[&str]| {
            let ok = std::process::Command::new("git")
                .args(["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main"])
                .args(args)
                .current_dir(dir)
                .output()
                .unwrap()
                .status
                .success();
            assert!(ok, "git {args:?}");
        };
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init"]);
        std::fs::write(src.join("a.txt"), "main").unwrap();
        git(&src, &["add", "."]);
        git(&src, &["commit", "-m", "main"]);
        git(&src, &["checkout", "-b", "next"]);
        std::fs::write(src.join("a.txt"), "next").unwrap();
        git(&src, &["commit", "-am", "next"]);
        git(&src, &["checkout", "main"]);

        let mut snap = blank_snapshot(LocalAgentTaskKind::DesignSystemImport);
        snap.activities.clear();
        let snapshot = Arc::new(Mutex::new(snap));
        let (_tx, mut rx) = watch::channel(false);
        let dest = tmp.path().join("clone");
        let url = src.display().to_string();

        fetch_repo(&url, None, &dest, &snapshot, &mut rx, None).await.unwrap();
        assert_eq!(std::fs::read_to_string(dest.join("a.txt")).unwrap(), "main");
        assert!(
            lock_recover(&snapshot).activities.iter().any(|a| a.text.starts_with("Cloning into")),
            "{:?}",
            lock_recover(&snapshot).activities
        );

        fetch_repo(&url, Some("next"), &dest, &snapshot, &mut rx, None).await.unwrap();
        assert_eq!(std::fs::read_to_string(dest.join("a.txt")).unwrap(), "next");

        // A clone left without a commit is cloned again.
        let broken = tmp.path().join("broken");
        std::fs::create_dir_all(broken.join(".git")).unwrap();
        fetch_repo(&url, None, &broken, &snapshot, &mut rx, None).await.unwrap();
        assert_eq!(std::fs::read_to_string(broken.join("a.txt")).unwrap(), "main");

        let err = fetch_repo(&url, Some("missing"), &dest, &snapshot, &mut rx, None)
            .await
            .unwrap_err();
        assert!(format!("{err:#}").contains("missing"), "{err:#}");

        // A second import from another address fetches from that address.
        let other = tmp.path().join("other");
        std::fs::create_dir_all(&other).unwrap();
        git(&other, &["clone", "-q", &url, "."]);
        std::fs::write(other.join("a.txt"), "other").unwrap();
        git(&other, &["commit", "-am", "other"]);
        let other_url = other.display().to_string();
        fetch_repo(&other_url, Some("main"), &dest, &snapshot, &mut rx, None).await.unwrap();
        assert_eq!(std::fs::read_to_string(dest.join("a.txt")).unwrap(), "other");
        let origin = std::process::Command::new("git")
            .args(["-C", &dest.display().to_string(), "remote", "get-url", "origin"])
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&origin.stdout).trim(), other_url);
    }

    #[test]
    fn repo_folder_is_named_from_the_address() {
        let dir = repo_folder_for("https://gitlab.example.com/acme/design/ui.git/").unwrap();
        assert!(dir.ends_with(".statecraft/repos/gitlab.example.com/acme/design/ui"));
    }

    #[test]
    fn https_and_ssh_addresses_of_one_repository_share_a_folder() {
        let https = repo_folder_for("https://github.com/twentyhq/twenty").unwrap();
        for other in [
            "git@github.com:twentyhq/twenty.git",
            "ssh://git@github.com/twentyhq/twenty.git",
            "ssh://git@GitHub.com:22/twentyhq/twenty",
            "http://github.com/twentyhq/twenty.git/",
        ] {
            assert_eq!(repo_folder_for(other).unwrap(), https, "{other}");
        }
        assert!(https.ends_with(".statecraft/repos/github.com/twentyhq/twenty"));
    }

    #[test]
    fn repo_folder_rejects_addresses_that_are_not_plain_repository_addresses() {
        for bad in [
            "github.com/acme/ui",
            "https://github.com",
            "https://github.com/acme",
            "https://github.com/../etc",
            "https://user@github.com/acme/ui",
            "https://github.com/acme/ui?x=1",
            "git@github.com:/abs/path.git",
            "http://169.254.169.254/acme/ui",
            "ftp://github.com/acme/ui",
        ] {
            assert!(repo_folder_for(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn import_prompt_carries_the_repository_address() {
        let task = LocalAgentTaskOptions {
            kind: LocalAgentTaskKind::DesignSystemImport,
            repo_url: Some("https://github.com/acme/ui".into()),
            repo_branch: Some("next".into()),
            ..Default::default()
        };
        let prompt = build_task_prompt(
            None,
            &task,
            None,
            false,
            &PromptAgent { label: "Claude Code", folder_name: "acme", git_by_statecraft: false },
        );
        assert!(prompt.contains("`https://github.com/acme/ui`, branch `next`"), "{prompt}");
        assert!(prompt.contains("`repo:` block"), "{prompt}");
    }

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
            repo_url: None,
            import_run_id: None,
            import_run_url: None,
            write_back: None,
            declined: false,
            no_changes: false,
            build_check_skipped: None,
            build_check: None,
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

        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::JourneyImport);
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
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::HandoffPlan);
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

    #[test]
    fn design_system_import_needs_a_publish_that_returned_without_error() {
        let root = Path::new("/tmp/acme");
        let call = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"mcp__statecraft__publish_local_design_system","input":{"manifestPath":"/tmp/acme/statecraft.yaml","runId":"r1"}}]}}"#;

        // Started but failed: not a success.
        let mut snap = blank_snapshot(LocalAgentTaskKind::DesignSystemImport);
        let mut tracker = StreamTracker::default();
        apply_claude_stream_line(&mut snap, &mut tracker, root, call);
        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"The user has not pressed Publish yet."}]}}"#,
        );
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::DesignSystemImport);
        assert_eq!(snap.state, LocalAgentRunState::Failed);

        // Returned without error: success.
        let mut snap = blank_snapshot(LocalAgentTaskKind::DesignSystemImport);
        let mut tracker = StreamTracker::default();
        apply_claude_stream_line(&mut snap, &mut tracker, root, call);
        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":[{"type":"text","text":"Published `acme-ui`."}]}]}}"#,
        );
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::DesignSystemImport);
        assert_eq!(snap.state, LocalAgentRunState::Succeeded);
    }

    #[test]
    fn codex_failed_publish_is_not_a_success() {
        let root = Path::new("/tmp/acme");
        let mut snap = blank_snapshot(LocalAgentTaskKind::DesignSystemImport);
        let mut tracker = StreamTracker::default();
        apply_codex_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"item.completed","item":{"type":"mcp_tool_call","tool":"publish_local_design_system","arguments":{},"status":"failed","result":{"content":[{"type":"text","text":"Publishing failed."}],"isError":true}}}"#,
        );
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::DesignSystemImport);
        assert_eq!(snap.state, LocalAgentRunState::Failed);
    }

    fn tool_activities(snap: &LocalAgentRunSnapshot) -> Vec<(&str, Option<&str>)> {
        snap.activities
            .iter()
            .filter(|a| a.kind == "tool")
            .map(|a| (a.text.as_str(), a.detail.as_deref()))
            .collect()
    }

    fn claude_write_then_result(result: &str) -> (LocalAgentRunSnapshot, StreamTracker) {
        let root = Path::new("/tmp/acme");
        let mut snap = blank_snapshot(LocalAgentTaskKind::ComponentEdits);
        let mut tracker = StreamTracker::default();
        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_01","name":"Edit","input":{"file_path":"/tmp/acme/node_modules/@acme/ui/dist/button/index.js","old_string":"a","new_string":"b"}}]}}"#,
        );
        assert!(tool_activities(&snap).is_empty(), "a write is listed only once its result is in");
        apply_claude_stream_line(&mut snap, &mut tracker, root, result);
        (snap, tracker)
    }

    #[test]
    fn a_claude_write_that_worked_is_listed_as_updated() {
        let (snap, tracker) = claude_write_then_result(
            r#"{"type":"user","message":{"role":"user","content":[{"tool_use_id":"toolu_01","type":"tool_result","content":"The file /tmp/acme/node_modules/@acme/ui/dist/button/index.js has been updated successfully."}]}}"#,
        );
        assert_eq!(
            tool_activities(&snap),
            vec![("Updated node_modules/@acme/ui/dist/button/index.js", None)]
        );
        assert!(tracker.saw_repo_write);
    }

    /// Real Claude Code 2.1.345 output (`claude -p --output-format
    /// stream-json --verbose`) for a run in `/private/tmp/sc-perm [x]/app`
    /// whose rules allow writes in the folder and deny them in
    /// `node_modules`. The first `Write` worked and the second was refused.
    const CLAUDE_WRITE_REFUSED: &str = include_str!("../tests/fixtures/agent_streams/claude_write_refused.jsonl");

    fn feed_claude(snap: &mut LocalAgentRunSnapshot, tracker: &mut StreamTracker, root: &Path, lines: &str) {
        for line in lines.lines().filter(|l| !l.trim().is_empty()) {
            apply_claude_stream_line(snap, tracker, root, line);
        }
    }

    #[test]
    fn a_claude_write_refused_by_permissions_is_listed_as_not_allowed_from_the_last_event() {
        let root = Path::new("/private/tmp/sc-perm [x]/app");
        let mut snap = blank_snapshot(LocalAgentTaskKind::ComponentEdits);
        let mut tracker = StreamTracker::default();
        let (before_result, result) = CLAUDE_WRITE_REFUSED.trim_end().rsplit_once('\n').unwrap();
        feed_claude(&mut snap, &mut tracker, root, before_result);
        let reason = Some("File is in a directory that is denied by your permission settings.");
        // `tool_result_meta` on the result line marks the refusal at once.
        assert_eq!(
            tool_activities(&snap),
            vec![("Updated src/ok.txt", None), ("Could not update node_modules/pkg/a.txt: not allowed", reason)]
        );
        apply_claude_stream_line(&mut snap, &mut tracker, root, result);
        assert_eq!(
            tool_activities(&snap),
            vec![("Updated src/ok.txt", None), ("Could not update node_modules/pkg/a.txt: not allowed", reason)]
        );
        assert!(tracker.saw_repo_write);
    }

    /// One failed `Edit`, then a write with Bash.
    const EDIT_FAILED_THEN_BASH: &str = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"e1","name":"Edit","input":{"file_path":"/tmp/acme/src/App.tsx","old_string":"x","new_string":"y"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"e1","is_error":true,"content":"<tool_use_error>String to replace not found in file.</tool_use_error>"}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"b1","name":"Bash","input":{"command":"sed -i '' 's/x/y/' src/App.tsx"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"b1","content":""}]}}
{"type":"result","subtype":"success","is_error":false,"result":"Updated App.tsx with sed.","permission_denials":[]}"#;

    #[test]
    fn a_bash_write_after_a_failed_edit_keeps_the_run_going() {
        let root = Path::new("/tmp/acme");
        for diff_decides in [true, false] {
            let mut snap = blank_snapshot(LocalAgentTaskKind::HandoffCode);
            let mut tracker = StreamTracker::default();
            feed_claude(&mut snap, &mut tracker, root, EDIT_FAILED_THEN_BASH);
            snap.result_text = tracker.last_full_text.clone();
            tracker.diff_decides = diff_decides;
            finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::HandoffCode);
            assert_eq!(snap.state, LocalAgentRunState::Succeeded, "diff_decides {diff_decides}");
        }
    }

    #[test]
    fn a_run_in_the_folder_is_judged_by_what_git_sees() {
        let root = Path::new("/tmp/acme");
        // A failed edit and a command, and git saw no change.
        let mut snap = blank_snapshot(LocalAgentTaskKind::HandoffCode);
        let mut tracker = StreamTracker::default();
        feed_claude(&mut snap, &mut tracker, root, EDIT_FAILED_THEN_BASH);
        snap.result_text = tracker.last_full_text.clone();
        tracker.saw_repo_write = false;
        tracker.tree_changed = Some(false);
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::HandoffCode);
        assert_eq!(snap.state, LocalAgentRunState::Failed);
        assert_eq!(
            snap.error.as_deref(),
            Some("No files were changed. The agent tried to change files 1 time, and every change was refused or failed.")
        );
        // The same run, and git saw a change.
        let mut snap = blank_snapshot(LocalAgentTaskKind::HandoffCode);
        tracker.tree_changed = Some(true);
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::HandoffCode);
        assert_eq!(snap.state, LocalAgentRunState::Succeeded);
        // A copy's diff decides later, whatever the folder shows.
        let mut snap = blank_snapshot(LocalAgentTaskKind::HandoffCode);
        snap.result_text = Some("Done.".into());
        tracker.tree_changed = Some(false);
        tracker.diff_decides = true;
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::HandoffCode);
        assert_eq!(snap.state, LocalAgentRunState::Succeeded);
    }

    #[test]
    fn the_working_tree_fingerprint_changes_when_a_file_changes() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path();
        assert!(std::process::Command::new("git").arg("-C").arg(repo).args(["init", "-q"]).status().unwrap().success());
        std::fs::write(repo.join("a.txt"), "1").unwrap();
        let before = working_tree_fingerprint(repo).expect("a git repository");
        assert_eq!(working_tree_fingerprint(repo).as_ref(), Some(&before));
        std::fs::write(repo.join("a.txt"), "22").unwrap();
        assert_ne!(working_tree_fingerprint(repo).as_ref(), Some(&before));
        let outside = tempfile::tempdir().unwrap();
        assert_eq!(working_tree_fingerprint(outside.path()), None);
    }

    /// A pull request handoff: the agent makes a branch, commits and
    /// pushes, so `git status` is as clean after the run as before it.
    #[test]
    fn a_commit_counts_as_a_change_and_a_branch_switch_does_not() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path();
        let git = |args: &[&str]| {
            let ok = std::process::Command::new("git")
                .arg("-C")
                .arg(repo)
                .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
                .args(args)
                .status()
                .unwrap()
                .success();
            assert!(ok, "git {args:?}");
        };
        git(&["init", "-q"]);
        std::fs::write(repo.join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"]);
        git(&["commit", "-q", "-m", "one"]);
        let main = git_text(repo, &["symbolic-ref", "--short", "HEAD"]).unwrap();
        let before = working_tree_fingerprint(repo).unwrap();
        git(&["switch", "-q", "-c", "statecraft/handoff"]);
        let switched = working_tree_fingerprint(repo).unwrap();
        assert_eq!(switched, before, "a new branch with no commit is no change");
        std::fs::write(repo.join("a.txt"), "2").unwrap();
        git(&["commit", "-q", "-am", "two"]);
        let after = working_tree_fingerprint(repo).unwrap();
        assert!(after.files.is_empty(), "git status is clean");
        assert_ne!(after, before, "a new commit");
        // The commit stays on its branch after a switch back.
        git(&["switch", "-q", &main]);
        assert_ne!(working_tree_fingerprint(repo).unwrap(), before, "a commit, then a switch back");
    }

    #[test]
    fn a_cancelled_run_says_it_discarded_the_copys_changes() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let base = dir.path().join("tmp");
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(repo.join("src/App.tsx"), b"v1").unwrap();
        let copy = HandoffCopy::create_in(&base, &repo, "cancelled").unwrap();
        let mut cancelled = blank_snapshot(LocalAgentTaskKind::HandoffCode);
        cancelled.state = LocalAgentRunState::Cancelled;
        let snapshot = Arc::new(Mutex::new(cancelled.clone()));
        // No changes: nothing to say.
        let out = note_discarded_copy(cancelled.clone(), &copy, &snapshot, None);
        assert!(out.activities.is_empty());
        std::fs::write(copy.root().join("src/App.tsx"), b"v2").unwrap();
        let out = note_discarded_copy(cancelled.clone(), &copy, &snapshot, None);
        assert_eq!(out.state, LocalAgentRunState::Cancelled);
        assert_eq!(
            out.activities.last().map(|a| a.text.as_str()),
            Some("Statecraft discarded the agent's changes to 1 file because the run was cancelled. No files in your folder were changed.")
        );
        // Deleted files and more files than a write-back allows are counted.
        std::fs::remove_file(copy.root().join("src/App.tsx")).unwrap();
        for i in 0..70 {
            std::fs::write(copy.root().join(format!("src/New{i}.tsx")), b"x").unwrap();
        }
        let out = note_discarded_copy(cancelled, &copy, &snapshot, None);
        assert_eq!(
            out.activities.last().map(|a| a.text.as_str()),
            Some("Statecraft discarded the agent's changes to 71 files because the run was cancelled. No files in your folder were changed.")
        );
    }

    #[test]
    fn a_copy_run_is_judged_by_its_diff_not_by_refused_writes() {
        let root = Path::new("/private/tmp/sc-perm [x]/app");
        let refused_only: String = CLAUDE_WRITE_REFUSED
            .lines()
            .filter(|l| !l.contains("toolu_01P9txjFpKKMZb8HLV9ND93H"))
            .collect::<Vec<_>>()
            .join("\n");
        let mut snap = blank_snapshot(LocalAgentTaskKind::HandoffCode);
        let mut tracker = StreamTracker::default();
        feed_claude(&mut snap, &mut tracker, root, &refused_only);
        snap.result_text = tracker.last_full_text.clone();
        tracker.diff_decides = true;
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::HandoffCode);
        assert_eq!(snap.state, LocalAgentRunState::Succeeded, "the copy's diff decides next");
    }

    #[test]
    fn a_copy_with_changes_goes_to_review_when_the_agent_failed() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let base = dir.path().join("tmp");
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(repo.join("src/App.tsx"), b"v1").unwrap();
        let copy = HandoffCopy::create_in(&base, &repo, "agent-err").unwrap();
        assert!(!copy_goes_to_review(LocalAgentRunState::Failed, &copy), "no changes, nothing to keep");
        std::fs::write(copy.root().join("src/App.tsx"), b"v2").unwrap();
        assert!(copy_goes_to_review(LocalAgentRunState::Failed, &copy));
        assert!(copy_goes_to_review(LocalAgentRunState::Running, &copy));
        assert!(!copy_goes_to_review(LocalAgentRunState::Cancelled, &copy));

        let snapshot = Arc::new(Mutex::new(blank_snapshot(LocalAgentTaskKind::HandoffCode)));
        {
            let mut snap = lock_recover(&snapshot);
            snap.state = LocalAgentRunState::Failed;
            snap.error = Some("Claude Code exited with code 1.".into());
        }
        review_after_agent_error(&snapshot, None);
        let snap = lock_recover(&snapshot);
        assert_eq!(snap.state, LocalAgentRunState::Running);
        assert_eq!(snap.error, None);
        assert_eq!(snap.activities.last().unwrap().detail.as_deref(), Some("Claude Code exited with code 1."));
    }

    /// Without `tool_result_meta`, the refusal reads as a failure with its
    /// real error until `permission_denials` in the last event names it.
    #[test]
    fn a_refusal_without_result_meta_is_read_from_the_last_event() {
        let root = Path::new("/private/tmp/sc-perm [x]/app");
        let mut snap = blank_snapshot(LocalAgentTaskKind::ComponentEdits);
        let mut tracker = StreamTracker::default();
        let without_meta: Vec<String> = CLAUDE_WRITE_REFUSED
            .lines()
            .map(|l| {
                let mut v: Value = serde_json::from_str(l).unwrap();
                if let Some(o) = v.as_object_mut() {
                    o.remove("tool_result_meta");
                }
                v.to_string()
            })
            .collect();
        let (result, before) = without_meta.split_last().unwrap();
        feed_claude(&mut snap, &mut tracker, root, &before.join("\n"));
        let reason = Some("File is in a directory that is denied by your permission settings.");
        assert_eq!(
            tool_activities(&snap),
            vec![("Updated src/ok.txt", None), ("Could not update node_modules/pkg/a.txt", reason)]
        );
        apply_claude_stream_line(&mut snap, &mut tracker, root, result);
        assert_eq!(
            tool_activities(&snap),
            vec![("Updated src/ok.txt", None), ("Could not update node_modules/pkg/a.txt: not allowed", reason)]
        );
        assert!(tracker.failed_activities.is_empty());
    }

    #[test]
    fn error_text_that_mentions_permission_is_not_a_refusal() {
        let root = Path::new("/tmp/acme");
        let mut snap = blank_snapshot(LocalAgentTaskKind::HandoffCode);
        let mut tracker = StreamTracker::default();
        feed_claude(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"b1","name":"Bash","input":{"command":"npm install"}},{"type":"tool_use","id":"b2","name":"Bash","input":{"command":"npm test"}},{"type":"tool_use","id":"p1","name":"mcp__statecraft__publish_local_design_system","input":{}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"b1","is_error":true,"content":"npm ERR! EACCES: permission denied, mkdir '/Users/x/.npm'"}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"b2","is_error":true,"content":"FAIL shows access denied page"}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"p1","is_error":true,"content":"You do not have permission to publish to this workspace"}]}}
{"type":"result","subtype":"success","is_error":false,"result":"Done.","permission_denials":[]}"#,
        );
        assert_eq!(
            tool_activities(&snap),
            vec![
                ("Command `npm install` failed", Some("npm ERR! EACCES: permission denied, mkdir '/Users/x/.npm'")),
                ("Command `npm test` failed", Some("FAIL shows access denied page")),
                ("Publishing did not finish", Some("You do not have permission to publish to this workspace")),
            ]
        );
    }

    #[test]
    fn a_refused_command_reads_could_not_run() {
        let root = Path::new("/tmp/acme");
        let mut snap = blank_snapshot(LocalAgentTaskKind::HandoffCode);
        let mut tracker = StreamTracker::default();
        feed_claude(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"b1","name":"Bash","input":{"command":"rm -rf dist"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"b1","is_error":true,"content":"Claude requested permissions to use Bash, but you haven't granted it yet."}]}}
{"type":"result","subtype":"success","is_error":false,"result":"Done.","permission_denials":[{"tool_name":"Bash","tool_use_id":"b1","tool_input":{"command":"rm -rf dist"}}]}"#,
        );
        assert_eq!(
            tool_activities(&snap),
            vec![(
                "Could not run `rm -rf dist`: not allowed",
                Some("Claude requested permissions to use Bash, but you haven't granted it yet.")
            )]
        );
    }

    #[test]
    fn a_long_call_is_listed_while_it_runs() {
        let root = Path::new("/tmp/acme");
        let mut snap = blank_snapshot(LocalAgentTaskKind::ComponentEdits);
        let mut tracker = StreamTracker::default();
        feed_claude(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"c1","name":"mcp__statecraft__check_local_design_system","input":{}}]}}"#,
        );
        assert_eq!(
            tool_activities(&snap),
            vec![("Building the bundle and checking that components render", None)]
        );
        feed_claude(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"c1","content":"All 12 components render."}]}}"#,
        );
        assert_eq!(tool_activities(&snap), vec![("Verified bundle build and headless component rendering", None)]);
    }

    #[test]
    fn calls_without_a_result_are_listed_as_not_finished_when_the_run_ends() {
        let root = Path::new("/tmp/acme");
        let mut snap = blank_snapshot(LocalAgentTaskKind::ComponentEdits);
        let mut tracker = StreamTracker::default();
        feed_claude(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"w1","name":"Write","input":{"file_path":"/tmp/acme/src/Button.tsx","content":"x"}},{"type":"tool_use","id":"b1","name":"Bash","input":{"command":"npm run build"}}]}}"#,
        );
        list_unfinished_calls(&mut snap, &mut tracker);
        let note = Some("The run ended before this call returned, so it may have changed files.");
        assert_eq!(
            tool_activities(&snap),
            vec![("Did not finish: update src/Button.tsx", note), ("Did not finish: `npm run build`", note)]
        );
        assert!(tracker.pending_activities.is_empty());
    }

    #[test]
    fn a_code_handoff_whose_every_write_was_refused_does_not_succeed() {
        let root = Path::new("/private/tmp/sc-perm [x]/app");
        let mut snap = blank_snapshot(LocalAgentTaskKind::HandoffCode);
        let mut tracker = StreamTracker::default();
        let refused_only: String = CLAUDE_WRITE_REFUSED
            .lines()
            .filter(|l| !l.contains("toolu_01P9txjFpKKMZb8HLV9ND93H"))
            .collect::<Vec<_>>()
            .join("\n");
        feed_claude(&mut snap, &mut tracker, root, &refused_only);
        snap.result_text = tracker.last_full_text.clone();
        assert!(snap.result_text.is_some(), "the agent sent a final message");
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::HandoffCode);
        assert_eq!(snap.state, LocalAgentRunState::Failed);
        assert_eq!(
            snap.error.as_deref(),
            Some("No files were changed. The agent tried to change files 1 time, and every change was refused or failed.")
        );

        // One write that worked is enough.
        let mut snap = blank_snapshot(LocalAgentTaskKind::HandoffCode);
        let mut tracker = StreamTracker::default();
        feed_claude(&mut snap, &mut tracker, root, CLAUDE_WRITE_REFUSED);
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::HandoffCode);
        assert_eq!(snap.state, LocalAgentRunState::Succeeded);
    }

    #[test]
    fn a_claude_write_that_failed_is_listed_with_the_reason() {
        let (snap, tracker) = claude_write_then_result(
            r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"<tool_use_error>File has not been read yet. Read it first before writing to it.</tool_use_error>","is_error":true,"tool_use_id":"toolu_01"}]}}"#,
        );
        assert_eq!(
            tool_activities(&snap),
            vec![(
                "Could not update node_modules/@acme/ui/dist/button/index.js",
                Some("File has not been read yet. Read it first before writing to it.")
            )]
        );
        assert!(!tracker.saw_repo_write);
    }

    #[test]
    fn claude_reads_commands_and_statecraft_calls_that_failed_do_not_read_as_done() {
        let root = Path::new("/tmp/acme");
        let mut snap = blank_snapshot(LocalAgentTaskKind::ComponentEdits);
        let mut tracker = StreamTracker::default();
        for line in [
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"r1","name":"Read","input":{"file_path":"/tmp/acme/missing.tsx"}},{"type":"tool_use","id":"b1","name":"Bash","input":{"command":"npm test"}},{"type":"tool_use","id":"p1","name":"mcp__statecraft__publish_local_design_system","input":{}}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"r1","is_error":true,"content":"<tool_use_error>File does not exist.</tool_use_error>"}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"b1","is_error":true,"content":"Exit code 1\nnpm ERR! missing script: test"}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"p1","is_error":true,"content":[{"type":"text","text":"The build failed."}]}]}}"#,
        ] {
            apply_claude_stream_line(&mut snap, &mut tracker, root, line);
        }
        assert_eq!(
            tool_activities(&snap),
            vec![
                ("Could not read missing.tsx", Some("File does not exist.")),
                ("Command `npm test` failed", Some("Exit code 1 npm ERR! missing script: test")),
                ("Publishing did not finish", Some("The build failed.")),
            ]
        );
    }

    #[test]
    fn codex_file_changes_and_commands_are_listed_from_their_result() {
        let root = Path::new("/tmp/acme");
        let mut snap = blank_snapshot(LocalAgentTaskKind::ComponentEdits);
        let mut tracker = StreamTracker::default();
        for line in [
            r#"{"type":"item.started","item":{"id":"item_1","type":"file_change","changes":[{"path":"/tmp/acme/src/Button.tsx","kind":"update"}],"status":"in_progress"}}"#,
            r#"{"type":"item.completed","item":{"id":"item_1","type":"file_change","changes":[{"path":"/tmp/acme/src/Button.tsx","kind":"update"}],"status":"completed"}}"#,
            r#"{"type":"item.completed","item":{"id":"item_2","type":"file_change","changes":[{"path":"/tmp/acme/node_modules/x/index.js","kind":"update"}],"status":"rejected"}}"#,
            r#"{"type":"item.completed","item":{"id":"item_3","type":"file_change","changes":[{"path":"/tmp/acme/src/a.ts","kind":"add"},{"path":"/tmp/acme/src/b.ts","kind":"add"}],"status":"failed"}}"#,
            r#"{"type":"item.started","item":{"id":"item_4","type":"command_execution","command":"npm run build","aggregated_output":"","exit_code":null,"status":"in_progress"}}"#,
            r#"{"type":"item.completed","item":{"id":"item_4","type":"command_execution","command":"npm run build","aggregated_output":"vite v6\nerror: Could not resolve ./Icon\n","exit_code":2,"status":"failed"}}"#,
            r#"{"type":"item.completed","item":{"id":"item_5","type":"command_execution","command":"ls","aggregated_output":"src","exit_code":0,"status":"completed"}}"#,
            r#"{"type":"item.completed","item":{"id":"item_7","type":"command_execution","command":"rm -rf dist","aggregated_output":"","exit_code":null,"status":"declined"}}"#,
            r#"{"type":"item.started","item":{"id":"item_6","type":"mcp_tool_call","server":"statecraft","tool":"check_local_design_system","arguments":{},"status":"in_progress"}}"#,
            r#"{"type":"item.completed","item":{"id":"item_6","type":"mcp_tool_call","server":"statecraft","tool":"check_local_design_system","arguments":{},"result":null,"error":{"message":"Render check failed for Button."},"status":"failed"}}"#,
        ] {
            apply_codex_stream_line(&mut snap, &mut tracker, root, line);
        }
        assert_eq!(
            tool_activities(&snap),
            vec![
                ("Updated src/Button.tsx", None),
                ("Could not update node_modules/x/index.js", None),
                ("Could not update src/a.ts and 1 more", None),
                ("Command `npm run build` failed", Some("error: Could not resolve ./Icon")),
                ("Ran `ls`", None),
                ("Could not run `rm -rf dist`: not allowed", None),
                ("Bundle build or component render check failed", Some("Render check failed for Button.")),
            ]
        );
        assert!(tracker.saw_repo_write);
        assert_eq!(tracker.failed_writes, 2);
    }

    #[test]
    fn journey_import_needs_a_finish_or_a_project_with_states() {
        let root = Path::new("/tmp/acme");

        // A project with no states is not a success.
        let mut snap = blank_snapshot(LocalAgentTaskKind::JourneyImport);
        let tracker = StreamTracker::default();
        snap.created_project_id = Some("p1".into());
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::JourneyImport);
        assert_eq!(snap.state, LocalAgentRunState::Failed);

        // finish_import without failed: success.
        let mut snap = blank_snapshot(LocalAgentTaskKind::JourneyImport);
        let mut tracker = StreamTracker::default();
        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"f1","name":"mcp__statecraft__finish_import","input":{"runId":"r1","message":"Built checkout"}}]}}"#,
        );
        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"f1","content":"The import is finished."}]}}"#,
        );
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::JourneyImport);
        assert_eq!(snap.state, LocalAgentRunState::Succeeded);

        // finish_import with failed: true is not a success.
        let mut snap = blank_snapshot(LocalAgentTaskKind::JourneyImport);
        let mut tracker = StreamTracker::default();
        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"f2","name":"mcp__statecraft__finish_import","input":{"runId":"r1","message":"No routes","failed":true}}]}}"#,
        );
        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"f2","content":"The import is finished."}]}}"#,
        );
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::JourneyImport);
        assert_eq!(snap.state, LocalAgentRunState::Failed);
    }

    #[test]
    fn captures_the_import_run_link_from_the_start_tool() {
        let root = Path::new("/tmp/acme");
        let mut snap = blank_snapshot(LocalAgentTaskKind::DesignSystemImport);
        let mut tracker = StreamTracker::default();
        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"s1","name":"mcp__statecraft__start_design_system_import","input":{"agentName":"Claude Code"}}]}}"#,
        );
        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"s1","content":"Started the import. Its runId is k57abc_1. The user can follow it at https://team.example.com/w/ws1/design-system-import/k57abc_1; give them that link."}]}}"#,
        );
        assert_eq!(snap.import_run_id.as_deref(), Some("k57abc_1"));
        assert_eq!(
            snap.import_run_url.as_deref(),
            Some("https://team.example.com/w/ws1/design-system-import/k57abc_1")
        );

        let json = serde_json::to_value(&snap).unwrap();
        assert_eq!(json["importRunId"], "k57abc_1");
        assert!(json["importRunUrl"].as_str().unwrap().starts_with("https://team.example.com/"));

        // A second import, started after the first failed, replaces the first:
        // the cancel watch and the link follow the latest run.
        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"s2","name":"mcp__statecraft__start_design_system_import","input":{"agentName":"Claude Code"}}]}}"#,
        );
        apply_claude_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"s2","content":"Started the import. Its runId is k57abc_2. The user can follow it at https://team.example.com/w/ws1/design-system-import/k57abc_2; give them that link."}]}}"#,
        );
        assert_eq!(snap.import_run_id.as_deref(), Some("k57abc_2"));
        assert_eq!(
            snap.import_run_url.as_deref(),
            Some("https://team.example.com/w/ws1/design-system-import/k57abc_2")
        );

        // Codex carries the structured result.
        let mut snap = blank_snapshot(LocalAgentTaskKind::JourneyImport);
        let mut tracker = StreamTracker::default();
        apply_codex_stream_line(
            &mut snap,
            &mut tracker,
            root,
            r#"{"type":"item.completed","item":{"type":"mcp_tool_call","tool":"start_journey_import","arguments":{},"status":"completed","result":{"content":[{"type":"text","text":"Started."}],"structured_content":{"runId":"r9","runUrl":"https://team.example.com/w/ws1/journey-import/r9"}}}}"#,
        );
        assert_eq!(snap.import_run_id.as_deref(), Some("r9"));
        assert_eq!(snap.import_run_url.as_deref(), Some("https://team.example.com/w/ws1/journey-import/r9"));
    }

    #[test]
    fn import_prompts_start_a_run_and_quote_their_arguments() {
        let task = LocalAgentTaskOptions {
            kind: LocalAgentTaskKind::DesignSystemImport,
            ..Default::default()
        };
        let agent = PromptAgent { label: "Claude Code", folder_name: "acme \"ui\"", git_by_statecraft: false };
        let prompt = build_task_prompt(Some("team"), &task, None, false, &agent);
        assert!(prompt.contains("`start_design_system_import` with agentName \"Claude Code\""), "{prompt}");
        assert!(prompt.contains(r#"folderName "acme \"ui\"""#), "{prompt}");
        assert!(prompt.contains(r#"workspaceId "team""#), "{prompt}");
        assert!(prompt.contains("`wait_for_user`"), "{prompt}");

        let task = LocalAgentTaskOptions {
            kind: LocalAgentTaskKind::JourneyImport,
            project_name: Some("Checkout".into()),
            ..Default::default()
        };
        let prompt = build_task_prompt(None, &task, None, false, &agent);
        assert!(prompt.contains("`start_journey_import`"), "{prompt}");
        assert!(prompt.contains(r#"journeyName "Checkout""#), "{prompt}");
        assert!(prompt.contains("`finish_import`"), "{prompt}");
    }

    #[test]
    fn worker_kinds_read_from_the_desktop_app_and_need_no_folder() {
        let task: LocalAgentTaskOptions =
            serde_json::from_str(r#"{"kind":"pr_review","statecraftRunId":"k57run"}"#).unwrap();
        assert_eq!(task.kind, LocalAgentTaskKind::PrReview);
        assert_eq!(task.statecraft_run_id.as_deref(), Some("k57run"));
        for kind in ["component_import", "trace", "figma_import", "proposal", "export", "pr_review", "journey_run"] {
            let task: LocalAgentTaskOptions = serde_json::from_value(json!({ "kind": kind })).unwrap();
            assert!(is_worker_task(task.kind), "{kind}");
        }
        assert!(!is_worker_task(LocalAgentTaskKind::EditorChat));
        // The agent starts a `journey_import` run itself, so it is not a worker task.
        assert!(!is_worker_task(LocalAgentTaskKind::JourneyImport));
        assert!(is_worker_task(LocalAgentTaskKind::JourneyRun));
    }

    #[test]
    fn worker_prompt_names_the_run_and_the_task_tools() {
        let task = LocalAgentTaskOptions {
            kind: LocalAgentTaskKind::Trace,
            statecraft_run_id: Some("k57\"run".into()),
            ..Default::default()
        };
        let agent = PromptAgent { label: "Claude Code", folder_name: "Statecraft run", git_by_statecraft: false };
        let prompt = build_task_prompt(None, &task, None, true, &agent);
        assert!(prompt.contains("trace run"), "{prompt}");
        assert!(prompt.contains(r#"{ "runId": "k57\"run" }"#), "{prompt}");
        for tool in ["`read_run_task`", "`call_run_tool`", "`wait_run_tool`", "`finish_run_task`"] {
            assert!(prompt.contains(tool), "{tool}: {prompt}");
        }
    }

    /// A Claude Code stream: `read_run_task` returns `result`, then the
    /// agent writes `last` and exits.
    fn worker_run_stream(result: &str, is_error: bool, last: &str) -> (LocalAgentRunSnapshot, StreamTracker) {
        let mut snap = blank_snapshot(LocalAgentTaskKind::ComponentImport);
        let mut tracker = StreamTracker::default();
        let root = Path::new("/tmp/acme");
        let lines = [
            json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"mcp__statecraft__read_run_task","input":{"runId":"r1"}}]}}),
            json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":is_error,"content":[{"type":"text","text":result}]}]}}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":last}]}}),
        ];
        for line in lines {
            apply_claude_stream_line(&mut snap, &mut tracker, root, &line.to_string());
        }
        finalize_task_verdict(&mut snap, &tracker, LocalAgentTaskKind::ComponentImport);
        (snap, tracker)
    }

    #[test]
    fn a_worker_task_succeeds_when_read_run_task_said_stop() {
        let (snap, _) = worker_run_stream("The run has ended. Stop.", false, "Done.");
        assert_eq!(snap.state, LocalAgentRunState::Succeeded);
    }

    #[test]
    fn a_worker_task_fails_with_the_agent_message_when_its_task_is_still_open() {
        let (snap, _) = worker_run_stream(
            "Field name $schema starts with a '$', which is reserved.",
            true,
            "Statecraft could not hand over the task, so the agent stopped.",
        );
        assert_eq!(snap.state, LocalAgentRunState::Failed);
        assert_eq!(snap.error.as_deref(), Some("Statecraft could not hand over the task, so the agent stopped."));

        let (snap, _) = worker_run_stream("# Task t1: Import components\n\n## Tools", false, "Giving up.");
        assert_eq!(snap.state, LocalAgentRunState::Failed);

        let (snap, _) =
            worker_run_stream("Statecraft is still preparing the next task. Call read_run_task again.", false, "Bye.");
        assert_eq!(snap.state, LocalAgentRunState::Failed);
    }

    #[test]
    fn a_worker_task_with_no_read_run_task_fails() {
        let mut snap = blank_snapshot(LocalAgentTaskKind::Export);
        finalize_task_verdict(&mut snap, &StreamTracker::default(), LocalAgentTaskKind::Export);
        assert_eq!(snap.state, LocalAgentRunState::Failed);
    }

    #[test]
    fn read_run_task_stop_is_read_from_the_structured_result_first() {
        assert!(run_task_said_stop(Some(&json!({"state":"stop","message":"x"})), ""));
        assert!(!run_task_said_stop(Some(&json!({"state":"task"})), "Stop."));
        assert!(run_task_said_stop(None, "The user cancelled the run. Stop.\n"));
        assert!(!run_task_said_stop(None, "Call read_run_task again."));
    }

    #[test]
    fn statecraft_decides_whether_a_cleanly_exited_agent_finished() {
        // Claude Code's stream gave no stop reply, so the output alone fails
        // the run. Statecraft says no work is left, so it succeeded.
        let (mut snap, _) = worker_run_stream("{\"state\":\"stop\"}", false, "All done.");
        assert_eq!(snap.state, LocalAgentRunState::Failed);
        settle_worker_verdict(&mut snap, true, Some(&ended(false, RunOutcome::Succeeded)), Some("All done.".into()));
        assert_eq!(snap.state, LocalAgentRunState::Succeeded);
        assert_eq!(snap.error, None);

        // The output said stop, but the worker has posted another task.
        let (mut snap, _) = worker_run_stream("The run has ended. Stop.", false, "Bye.");
        settle_worker_verdict(&mut snap, true, Some(&ended(true, RunOutcome::Running)), Some("Bye.".into()));
        assert_eq!(snap.state, LocalAgentRunState::Failed);
        assert_eq!(snap.error.as_deref(), Some("Bye."));

        // Statecraft could not be asked: the output decides.
        let (mut snap, _) = worker_run_stream("The run has ended. Stop.", false, "Bye.");
        settle_worker_verdict(&mut snap, true, None, None);
        assert_eq!(snap.state, LocalAgentRunState::Succeeded);
    }

    #[test]
    fn an_agent_that_crashed_stays_failed_whatever_statecraft_says() {
        let mut snap = blank_snapshot(LocalAgentTaskKind::Trace);
        snap.state = LocalAgentRunState::Failed;
        snap.error = Some("Claude Code was stopped by SIGKILL (signal 9) before it finished.".into());
        settle_worker_verdict(&mut snap, false, Some(&ended(false, RunOutcome::Failed)), None);
        assert_eq!(snap.state, LocalAgentRunState::Failed);
    }

    #[test]
    fn the_headline_follows_the_agent_through_a_worker_task() {
        let mut snap = blank_snapshot(LocalAgentTaskKind::Export);
        snap.headline = "Starting Claude Code…".to_string();
        snap.detail = Some("Waiting for Statecraft to prepare the code export".to_string());
        let mut tracker = StreamTracker::default();
        let root = Path::new("/tmp/acme");
        let mut step = |line: Value| {
            apply_claude_stream_line(&mut snap, &mut tracker, root, &line.to_string());
            (snap.headline.clone(), snap.detail.clone())
        };

        let (headline, detail) = step(json!({"type":"system","subtype":"init"}));
        assert_eq!(headline, "Claude Code is working…");
        assert_eq!(detail.as_deref(), Some("Reading the task"));

        let (headline, _) = step(json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"mcp__statecraft__read_run_task","input":{"runId":"r1"}}]}}));
        assert_eq!(headline, "Reading the task…");

        let (headline, _) = step(json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"Statecraft is still preparing the next task. Call read_run_task again."}]}}));
        assert_eq!(headline, "Waiting for Statecraft…");

        // The task reply is text only. Its first line carries the title.
        step(json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1b","name":"mcp__statecraft__read_run_task","input":{"runId":"r1"}}]}}));
        let (headline, detail) = step(json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1b","content":"# Task k1: Write the checkout page\n\nCarry out this task by calling call_run_tool with this taskId."}]}}));
        assert_eq!(headline, "Working on the task…");
        assert_eq!(detail.as_deref(), Some("Write the checkout page"));

        let (headline, detail) = step(json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"t2","name":"mcp__statecraft__call_run_tool","input":{"runId":"r1","taskId":"k1","name":"write_file","input":{}}}]}}));
        assert_eq!(headline, "Working on the task…");
        assert_eq!(detail.as_deref(), Some("Running write_file"));

        let (headline, _) = step(json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"t3","name":"mcp__statecraft__finish_run_task","input":{"runId":"r1","taskId":"k1","summary":"Done"}}]}}));
        assert_eq!(headline, "Finishing the task…");

        let (headline, _) = step(json!({"type":"result","subtype":"success","is_error":false,"result":"Done."}));
        assert_eq!(headline, "Finishing…");
    }

    #[test]
    fn a_codex_run_leaves_the_starting_headline_once_it_starts() {
        let mut snap = blank_snapshot(LocalAgentTaskKind::Trace);
        snap.headline = "Starting Codex…".to_string();
        snap.client_label = "Codex".to_string();
        let mut tracker = StreamTracker::default();
        apply_codex_stream_line(&mut snap, &mut tracker, Path::new("/tmp/acme"), r#"{"type":"thread.started","thread_id":"t"}"#);
        assert_eq!(snap.headline, "Codex is working…");
    }

    fn ended(work_open: bool, outcome: RunOutcome) -> AgentEndReport {
        AgentEndReport { work_open, outcome: Some(outcome), run_error: None }
    }

    #[test]
    fn an_agent_on_a_failed_run_is_failed_with_the_run_error() {
        // The export failed with no pull request before the agent asked for
        // more work. The agent's part is not a success.
        let (mut snap, _) = worker_run_stream("The run has ended. Stop.", false, "Done.");
        let report = AgentEndReport {
            work_open: false,
            outcome: Some(RunOutcome::Failed),
            run_error: Some("The agent finished without opening a PR.".into()),
        };
        settle_worker_verdict(&mut snap, true, Some(&report), Some("Done.".into()));
        assert_eq!(snap.state, LocalAgentRunState::Failed);
        assert_eq!(snap.headline, "The run failed.");
        assert_eq!(snap.error.as_deref(), Some("The agent finished without opening a PR."));
    }

    #[test]
    fn an_agent_on_a_cancelled_run_is_cancelled_however_it_exited() {
        for exit_clean in [true, false] {
            let (mut snap, _) = worker_run_stream("The user cancelled the run. Stop.", false, "Stopping.");
            settle_worker_verdict(&mut snap, exit_clean, Some(&ended(false, RunOutcome::Cancelled)), None);
            assert_eq!(snap.state, LocalAgentRunState::Cancelled, "exit_clean {exit_clean}");
            assert_eq!(snap.headline, "Cancelled.");
            assert_eq!(snap.error, None);
        }
    }

    #[test]
    fn statecraft_reports_are_read_with_or_without_an_outcome() {
        let report = parse_end_report(&json!({"workOpen": false, "outcome": "failed", "runError": " No PR. "}))
            .expect("report");
        assert!(!report.work_open);
        assert_eq!(report.outcome, Some(RunOutcome::Failed));
        assert_eq!(report.run_error.as_deref(), Some("No PR."));
        // An older Statecraft gives only `workOpen`.
        let old = parse_end_report(&json!({"workOpen": false})).expect("report");
        assert_eq!(old.outcome, None);
        assert!(parse_end_report(&Value::Null).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_killed_agent_names_the_signal() {
        use std::os::unix::process::ExitStatusExt;
        let killed = std::process::ExitStatus::from_raw(9);
        let msg = exit_signal_message("Claude Code", killed).expect("stopped by a signal");
        assert!(msg.starts_with("Claude Code was stopped by SIGKILL (signal 9)"), "{msg}");
        let exited = std::process::ExitStatus::from_raw(2 << 8);
        assert_eq!(exit_signal_message("Claude Code", exited), None);
        assert_eq!(exit_message("Claude Code", Some(exited)), "Claude Code exited with code 2. Start the run again.");
    }

    fn code_handoff(change_request: serde_json::Value) -> LocalAgentTaskOptions {
        serde_json::from_value(json!({
            "kind": "handoff_code",
            "projectId": "p1",
            "changeRequest": change_request,
        }))
        .unwrap()
    }

    #[test]
    fn a_change_request_gets_a_new_branch_name_and_keeps_the_chosen_base() {
        let mut task = code_handoff(json!({ "host": "github", "baseBranch": " develop ", "openRequest": true }));
        prepare_change_request(&mut task, 36 * 36).unwrap();
        let cr = task.change_request.as_ref().unwrap();
        assert_eq!(cr.host, ChangeRequestHost::Github);
        assert_eq!(cr.base_branch.as_deref(), Some("develop"));
        assert_eq!(cr.branch.as_deref(), Some("statecraft/handoff-100"));

        let mut task = code_handoff(json!({ "host": "gitlab", "baseBranch": "  " }));
        prepare_change_request(&mut task, 1).unwrap();
        let cr = task.change_request.as_ref().unwrap();
        assert_eq!(cr.base_branch, None);
        assert!(!cr.open_request);
    }

    #[test]
    fn a_change_request_refuses_branch_names_that_could_change_the_command() {
        for base in ["-f", "main; rm -rf /", "a..b", "main `x`", "refs/heads/../x", "x.lock"] {
            let mut task = code_handoff(json!({ "host": "github", "baseBranch": base }));
            assert!(prepare_change_request(&mut task, 1).is_err(), "{base}");
        }
        let mut task = code_handoff(json!({ "host": "github", "branch": "--force" }));
        assert!(prepare_change_request(&mut task, 1).is_err());

        let mut task: LocalAgentTaskOptions = serde_json::from_value(json!({
            "kind": "handoff_plan",
            "changeRequest": { "host": "github" },
        }))
        .unwrap();
        assert!(prepare_change_request(&mut task, 1).is_err());
    }

    #[test]
    fn a_code_handoff_lists_the_journey_transitions_and_builds_only_those() {
        let mut task: LocalAgentTaskOptions = serde_json::from_value(json!({
            "kind": "handoff_code",
            "projectId": "p1",
            "transitions": ["Cart -> Checkout, Pay", "Checkout -> Done"],
        }))
        .unwrap();
        let agent = PromptAgent { label: "Claude Code", folder_name: "acme", git_by_statecraft: false };
        let prompt = build_task_prompt(None, &task, None, false, &agent);
        assert!(prompt.contains("these transitions: \"Cart -> Checkout, Pay\"; \"Checkout -> Done\"."), "{prompt}");
        assert!(prompt.contains("Build only these transitions."), "{prompt}");
        assert!(prompt.contains("such as a Back link"), "{prompt}");

        task.kind = LocalAgentTaskKind::HandoffPlan;
        let prompt = build_task_prompt(None, &task, None, false, &agent);
        assert!(prompt.contains("Build only these transitions."), "{prompt}");

        task.kind = LocalAgentTaskKind::HandoffCode;
        task.transitions = Some(Vec::new());
        let prompt = build_task_prompt(None, &task, None, false, &agent);
        assert!(prompt.contains("The journey has no transitions"), "{prompt}");

        task.transitions = None;
        let prompt = build_task_prompt(None, &task, None, false, &agent);
        assert!(!prompt.contains("these transitions:") && !prompt.contains("no transitions"), "{prompt}");
    }

    #[test]
    fn a_code_handoff_passes_the_chosen_assets_folder() {
        let mut task: LocalAgentTaskOptions = serde_json::from_value(json!({
            "kind": "handoff_code",
            "projectId": "p1",
            "assetsFolder": "public/img",
        }))
        .unwrap();
        let agent = PromptAgent { label: "Claude Code", folder_name: "acme", git_by_statecraft: false };
        let prompt = build_task_prompt(None, &task, None, false, &agent);
        assert!(prompt.contains(r#"`assetsFolder`: `"public/img"`"#), "{prompt}");
        assert!(prompt.contains("`save_handoff_images`"), "{prompt}");

        // A plan writes no code, so it copies no images.
        task.kind = LocalAgentTaskKind::HandoffPlan;
        let prompt = build_task_prompt(None, &task, None, false, &agent);
        assert!(!prompt.contains("assetsFolder"), "{prompt}");
    }

    #[test]
    fn a_pull_request_prompt_commits_pushes_and_opens_it_with_gh() {
        let mut task = code_handoff(json!({ "host": "github", "baseBranch": "main", "openRequest": true }));
        prepare_change_request(&mut task, 1).unwrap();
        let agent = PromptAgent { label: "Claude Code", folder_name: "acme", git_by_statecraft: false };
        let prompt = build_task_prompt(None, &task, None, false, &agent);
        assert!(prompt.contains("`git switch -c statecraft/handoff-1`"), "{prompt}");
        assert!(prompt.contains("`git push -u origin statecraft/handoff-1`"), "{prompt}");
        assert!(
            prompt.contains("`gh pr create --head statecraft/handoff-1 --base main --fill`"),
            "{prompt}"
        );
        assert!(!prompt.contains("do not create git commits"), "{prompt}");
    }

    #[test]
    fn a_merge_request_prompt_opens_it_with_glab() {
        let mut task = code_handoff(json!({ "host": "gitlab", "openRequest": true }));
        prepare_change_request(&mut task, 1).unwrap();
        let agent = PromptAgent { label: "Codex", folder_name: "acme", git_by_statecraft: false };
        let prompt = build_task_prompt(None, &task, None, false, &agent);
        assert!(
            prompt.contains("`glab mr create --source-branch statecraft/handoff-1 --fill --yes`"),
            "{prompt}"
        );
        assert!(prompt.contains("merge request link"), "{prompt}");
    }

    #[test]
    fn without_the_cli_the_agent_pushes_the_branch_only() {
        let mut task = code_handoff(json!({ "host": "github", "openRequest": false }));
        prepare_change_request(&mut task, 1).unwrap();
        let agent = PromptAgent { label: "Claude Code", folder_name: "acme", git_by_statecraft: false };
        let prompt = build_task_prompt(None, &task, None, false, &agent);
        assert!(prompt.contains("`git push -u origin statecraft/handoff-1`"), "{prompt}");
        assert!(!prompt.contains("gh pr create"), "{prompt}");
        assert!(prompt.contains("do not open a pull request"), "{prompt}");
    }

    #[test]
    fn a_code_handoff_without_a_change_request_does_not_commit() {
        let task = code_handoff(serde_json::Value::Null);
        assert!(task.change_request.is_none());
        let agent = PromptAgent { label: "Claude Code", folder_name: "acme", git_by_statecraft: false };
        let prompt = build_task_prompt(None, &task, None, false, &agent);
        assert!(prompt.contains("do not create git commits or push branches"), "{prompt}");
        assert!(!prompt.contains("git switch"), "{prompt}");
    }

    #[test]
    fn codex_keeps_workspace_write_for_a_code_handoff() {
        let sandbox = |kind| {
            let mut cmd = Command::new("codex");
            configure_codex_args(&mut cmd, kind, Path::new("/nonexistent"), None, "go");
            let args: Vec<String> =
                cmd.as_std().get_args().map(|a| a.to_string_lossy().into_owned()).collect();
            let at = args.iter().position(|a| a == "--sandbox").unwrap();
            args[at + 1].clone()
        };
        assert_eq!(sandbox(LocalAgentTaskKind::HandoffCode), "workspace-write");
        assert_eq!(sandbox(LocalAgentTaskKind::HandoffPlan), "read-only");
    }

    #[test]
    fn codex_component_edits_get_no_extra_writable_folders() {
        let mut cmd = Command::new("codex");
        configure_codex_args(&mut cmd, LocalAgentTaskKind::ComponentEdits, Path::new("/nonexistent"), None, "go");
        let args = args_of(&cmd);
        let at = args.iter().position(|a| a == "--sandbox").unwrap();
        assert_eq!(args[at + 1], "workspace-write");
        assert!(args.contains(&"sandbox_workspace_write.writable_roots=[]".to_string()), "{args:?}");
    }

    #[test]
    fn a_codex_change_request_prompt_leaves_git_to_statecraft() {
        let mut task = code_handoff(json!({ "host": "github", "openRequest": true }));
        prepare_change_request(&mut task, 1).unwrap();
        let agent = PromptAgent { label: "Codex", folder_name: "acme", git_by_statecraft: true };
        let prompt = build_task_prompt(None, &task, None, false, &agent);
        assert!(prompt.contains("Do not create branches or commits"), "{prompt}");
        assert!(prompt.contains("first line a short title"), "{prompt}");
        assert!(!prompt.contains("git switch"), "{prompt}");
        assert!(!prompt.contains("git push"), "{prompt}");
        assert!(!prompt.contains("gh pr create"), "{prompt}");
    }

    fn args_of(cmd: &Command) -> Vec<String> {
        cmd.as_std().get_args().map(|a| a.to_string_lossy().into_owned()).collect()
    }

    #[test]
    fn claude_in_a_handoff_copy_may_write_only_inside_the_copy() {
        let copy = Path::new("/tmp/statecraft-handoff-x");
        let mut cmd = Command::new("claude");
        configure_claude_args(&mut cmd, LocalAgentTaskKind::HandoffCode, false, copy, Some(copy), "{}", "go");
        let args = args_of(&cmd);
        assert!(args.contains(&"--restricted".to_string()), "{args:?}");
        assert!(args.contains(&"Edit(//tmp/statecraft-handoff-x/**)".to_string()), "{args:?}");
        // No rule that allows writes anywhere else.
        for open in ["Edit", "Write"] {
            assert!(!args.iter().any(|a| a == open), "unscoped {open} in {args:?}");
        }
        assert!(!args.iter().any(|a| a.starts_with("Write(")), "{args:?}");
        let at = args.iter().position(|a| a == "--settings").unwrap();
        let settings: Value = serde_json::from_str(&args[at + 1]).unwrap();
        assert_eq!(settings["sandbox"]["enabled"], true);
        assert_eq!(settings["sandbox"]["failIfUnavailable"], true);
        assert_eq!(settings["sandbox"]["allowUnsandboxedCommands"], false);
        let deny = args.iter().position(|a| a == "--disallowedTools").unwrap();
        assert!(args[deny..].contains(&"Edit(//tmp/statecraft-handoff-x/**/node_modules/**)".to_string()));
        assert_eq!(args.last().unwrap(), "go");
    }

    #[test]
    fn claude_in_a_handoff_copy_gets_no_tool_that_runs_repository_code() {
        let copy = Path::new("/tmp/statecraft-handoff-x");
        let mut cmd = Command::new("claude");
        configure_claude_args(&mut cmd, LocalAgentTaskKind::HandoffCode, false, copy, Some(copy), "{}", "go");
        let args = args_of(&cmd);
        let allow = args.iter().position(|a| a == "--allowedTools").unwrap();
        let deny = args.iter().position(|a| a == "--disallowedTools").unwrap();
        let allowed = &args[allow + 1..deny];
        let denied = &args[deny + 1..];
        // No wildcard over every Statecraft tool.
        assert!(!args.iter().any(|a| a.starts_with("mcp__") && a.ends_with('*')), "{args:?}");
        let mcp: Vec<&String> = allowed.iter().filter(|a| a.starts_with("mcp__")).collect();
        assert_eq!(mcp.len(), HANDOFF_COPY_MCP_TOOLS.len(), "{mcp:?}");
        assert!(allowed.contains(&"mcp__statecraft__read_handoff_context".to_string()));
        assert!(allowed.contains(&"mcp__statecraft__save_handoff_images".to_string()));
        for tool in ["check_local_design_system", "publish_local_design_system", "list_local_design_systems"] {
            let name = format!("mcp__statecraft__{tool}");
            assert!(!allowed.contains(&name), "{tool} allowed");
            assert!(denied.contains(&name), "{tool} not denied");
            assert!(!handoff_copy_allows_mcp_tool(tool));
        }
    }

    #[test]
    fn claude_component_edits_may_write_only_in_the_folder_and_never_in_node_modules() {
        let mut cmd = Command::new("claude");
        let folder = Path::new("/nonexistent/acme-ui");
        configure_claude_args(&mut cmd, LocalAgentTaskKind::ComponentEdits, false, folder, None, "{}", "go");
        let args = args_of(&cmd);
        assert!(args.contains(&"--restricted".to_string()), "{args:?}");
        let tools = args.iter().position(|a| a == "--tools").unwrap();
        assert_eq!(args[tools + 1], "Read,Glob,Grep,Write,Edit");
        let allow = args.iter().position(|a| a == "--allowedTools").unwrap();
        let deny = args.iter().position(|a| a == "--disallowedTools").unwrap();
        let allowed = &args[allow + 1..deny];
        assert_eq!(
            allowed,
            ["Read", "Glob", "Grep", "Edit(//nonexistent/acme-ui/**)", "mcp__statecraft__*"].map(String::from)
        );
        let denied = &args[deny + 1..args.len() - 2];
        assert_eq!(
            denied,
            [
                "Edit(//nonexistent/acme-ui/node_modules/**)",
                "Edit(//nonexistent/acme-ui/**/node_modules/**)",
            ]
            .map(String::from)
        );
        // No Bash, no unscoped write rule, and no `Write(path)` rule, which
        // Claude Code ignores.
        assert!(!args.iter().any(|a| a.contains("Bash")), "{args:?}");
        assert!(!args.iter().any(|a| a.starts_with("Write(")), "{args:?}");
        for open in ["Edit", "Write"] {
            assert!(!args.iter().any(|a| a == open), "unscoped {open} in {args:?}");
        }
        assert_eq!(&args[args.len() - 2..], ["--", "go"]);
    }

    #[cfg(unix)]
    #[test]
    fn claude_component_edit_rules_use_the_folders_real_path() {
        let tmp = tempfile::tempdir().unwrap();
        let real = tmp.path().join("real");
        std::fs::create_dir_all(&real).unwrap();
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let args = claude_component_edit_args(&link);
        let want = format!("Edit(/{}/**)", real.canonicalize().unwrap().display());
        assert!(args.contains(&want), "{args:?}");
    }

    #[test]
    fn claude_in_a_change_request_keeps_working_in_the_checkout() {
        let mut cmd = Command::new("claude");
        configure_claude_args(&mut cmd, LocalAgentTaskKind::HandoffCode, false, Path::new("/tmp/acme"), None, "{}", "go");
        let args = args_of(&cmd);
        assert!(!args.contains(&"--restricted".to_string()));
        assert!(args.contains(&"Write".to_string()) && args.contains(&"Bash".to_string()));
    }

    #[test]
    fn the_mcp_server_is_confined_to_the_copy() {
        let config: Value = serde_json::from_str(&inline_mcp_config(
            "statecraft",
            Path::new("/tmp/acme"),
            Some(Path::new("/tmp/copy")),
        ))
        .unwrap();
        assert_eq!(config["mcpServers"]["statecraft"]["env"][MCP_WRITE_ROOT_ENV], "/tmp/copy");
        assert_eq!(config["mcpServers"]["statecraft"]["env"][MCP_IMAGE_ROOT_ENV], "/tmp/copy");
    }

    #[test]
    fn the_mcp_server_writes_images_only_in_the_runs_folder() {
        let open: Value =
            serde_json::from_str(&inline_mcp_config("statecraft", Path::new("/tmp/acme"), None)).unwrap();
        let env = &open["mcpServers"]["statecraft"]["env"];
        assert_eq!(env[MCP_IMAGE_ROOT_ENV], "/tmp/acme");
        assert!(env.get(MCP_WRITE_ROOT_ENV).is_none(), "the tools are not limited: {env}");
        let mut cmd = Command::new("codex");
        configure_codex_args(&mut cmd, LocalAgentTaskKind::ComponentEdits, Path::new("/tmp/acme"), None, "go");
        assert!(
            args_of(&cmd).contains(&format!("mcp_servers.statecraft.env.{MCP_IMAGE_ROOT_ENV}=\"/tmp/acme\"")),
            "{:?}",
            args_of(&cmd)
        );
    }

    #[test]
    fn glob_characters_in_a_folder_name_are_escaped_in_permission_rules() {
        assert_eq!(
            permission_rule_path(Path::new("/private/tmp/sc-perm [x]/app")),
            r"/private/tmp/sc-perm \[x\]/app"
        );
        assert_eq!(permission_rule_path(Path::new("/a/b*c?{d}")), r"/a/b\*c\?\{d\}");
        assert_eq!(permission_rule_path(Path::new("/a/app (copy)")), "/a/app (copy)");
        let args = claude_copy_args(Path::new("/nonexistent/acme [old]"));
        assert!(args.contains(&r"Edit(//nonexistent/acme \[old\]/**)".to_string()), "{args:?}");
        let args = claude_component_edit_args(Path::new("/nonexistent/acme [old]"));
        assert!(args.contains(&r"Edit(//nonexistent/acme \[old\]/node_modules/**)".to_string()), "{args:?}");
    }

    fn git_repo_with(files: &[&str]) -> tempfile::TempDir {
        let tmp = tempfile::tempdir().unwrap();
        assert!(std::process::Command::new("git").arg("-C").arg(tmp.path()).args(["init", "-q"]).status().unwrap().success());
        for f in files {
            let path = tmp.path().join(f);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        tmp
    }

    #[test]
    fn component_edits_may_write_anywhere_in_the_git_repository_of_the_folder() {
        let tmp = git_repo_with(&["packages/ui/statecraft.yaml", "packages/tokens/src/Colour.tsx"]);
        let root = tmp.path().canonicalize().unwrap();
        let ui = root.join("packages/ui");
        let args = claude_component_edit_args(&ui);
        let abs = permission_rule_path(&root);
        assert!(args.contains(&format!("Edit(/{abs}/**)")), "{args:?}");
        let add = args.iter().position(|a| a == "--add-dir").expect("--add-dir");
        assert_eq!(args[add + 1], root.display().to_string());
        let mut cmd = Command::new("codex");
        configure_codex_args(&mut cmd, LocalAgentTaskKind::ComponentEdits, &ui, None, "go");
        let want = format!("sandbox_workspace_write.writable_roots=[{}]", json_quote(&root.display().to_string()));
        assert!(args_of(&cmd).contains(&want), "{:?}", args_of(&cmd));
    }

    fn edit_row(name: &str, path: &str) -> crate::backend_client::ComponentEditRow {
        crate::backend_client::ComponentEditRow {
            component_name: name.into(),
            component_source_path: path.into(),
            project_id: "p".into(),
            project_slug: "p".into(),
            updated_at: 0.0,
            changed_at: None,
        }
    }

    /// Real re-export specifiers from the manifest corpus, as
    /// `recordedComponentSourcePath` stores them: `apps.yaml` re-exports
    /// `./packages/shared/src/components/buttons/Button` with no extension,
    /// and `shadcn-vue-admin.yaml` re-exports `@/components/ui/button` through
    /// its `@/` alias.
    #[test]
    fn a_pending_edit_from_the_design_system_page_is_found_on_disk_before_the_run_starts() {
        let tmp = git_repo_with(&[
            "packages/shared/src/components/buttons/Button.tsx",
            "packages/shared/src/components/buttons/Button.stories.tsx",
            "src/components/ui/button/Button.vue",
            "src/components/ui/button/index.ts",
            "src/components/ui/badge/index.ts",
            "node_modules/@acme/fakeui/src/Card.tsx",
            "dist/Badge.js",
        ]);
        std::fs::write(tmp.path().join(".gitignore"), "dist/\n").unwrap();
        std::fs::write(tmp.path().join("statecraft.yaml"), "aliases:\n  - name: \"@/\"\n    path: src/\n").unwrap();
        let mut button = edit_row("Button", "packages/shared/src/components/buttons/Button");
        button.changed_at = Some(1_765_800_000_000.0);
        let sources = component_sources(
            tmp.path(),
            &[
                button,
                edit_row("UiButton", "@/components/ui/button"),
                edit_row("Badge", "@/components/ui/badge"),
                edit_row("Card", "node_modules/@acme/fakeui/src/Card.tsx"),
                edit_row("AButton", "@antdv/button"),
            ],
        );
        assert_eq!(
            sources.found,
            [
                ("Button", "packages/shared/src/components/buttons/Button.tsx"),
                ("UiButton", "src/components/ui/button/index.ts"),
                ("Badge", "src/components/ui/badge/index.ts"),
            ]
            .map(|(a, b)| (a.to_string(), b.to_string()))
        );
        let skipped = sources.skipped_lines();
        assert_eq!(skipped.len(), 2, "{skipped:?}");
        assert_eq!(
            skipped[0],
            "Card: node_modules/@acme/fakeui/src/Card.tsx comes from a package, so it cannot be edited here. No files were changed."
        );
        assert!(skipped[1].starts_with("AButton: Statecraft could not find the source file for AButton on this computer."), "{skipped:?}");

        // The skipped edits stay pending, and the agent is told the files.
        let mut task = LocalAgentTaskOptions { kind: LocalAgentTaskKind::ComponentEdits, ..Default::default() };
        sources.apply_to(&mut task);
        let to_clear = |name: &str, changed_at: Option<f64>| EditToClear { name: name.into(), changed_at };
        assert_eq!(
            task.clear_pending_edits_for,
            Some(vec![to_clear("Button", Some(1_765_800_000_000.0)), to_clear("UiButton", None), to_clear("Badge", None)])
        );
        let brief = task.prompt.clone().unwrap();
        assert!(brief.contains("Button: `packages/shared/src/components/buttons/Button.tsx`"), "{brief}");
        assert!(brief.contains("Do not change these components, because their source files cannot be edited here: Card, AButton."), "{brief}");
        // Only the ported edits are cleared when the agent publishes.
        task.design_system_id = Some("ds1".into());
        let agent = PromptAgent { label: "Claude Code", folder_name: "acme", git_by_statecraft: false };
        let message = build_task_prompt(None, &task, None, false, &agent);
        // Statecraft clears the ported edits itself, with the times it read,
        // so the agent clears none.
        assert!(!message.contains("clearPendingEdits"), "{message}");
        assert!(message.contains("Do not clear the pending component edits when you publish."), "{message}");
        assert_eq!(
            clear_args("ds1", task.clear_pending_edits_for.as_deref().unwrap()),
            serde_json::json!({
                "designSystemId": "ds1",
                "components": [
                    { "componentName": "Button", "changedAt": 1_765_800_000_000.0 },
                    { "componentName": "UiButton" },
                    { "componentName": "Badge" },
                ],
            })
        );
        assert_eq!(
            clear_result_text(&serde_json::json!({ "cleared": ["Badge", "UiButton"], "kept": ["Button"] })),
            "Statecraft cleared the pending edits for Badge, UiButton. \
             These stay pending, because a designer changed them during the run: Button."
        );
        // A run that keeps every edit clears none.
        task.clear_pending_edits = Some(false);
        assert!(!build_task_prompt(None, &task, None, false, &agent).contains("clearPendingEdits"));

        // External apps (Cursor, Claude Desktop) continue after Statecraft
        // returns, so they clear the resolved component names themselves.
        let mut ext_task = LocalAgentTaskOptions {
            kind: LocalAgentTaskKind::ComponentEdits,
            design_system_id: Some("ds1".into()),
            ..Default::default()
        };
        sources.apply_to_for(&mut ext_task, true);
        assert!(
            !ext_task.prompt.as_deref().unwrap_or_default().contains("Do not clear the pending component edits"),
            "{:?}",
            ext_task.prompt
        );
        for label in ["Cursor", "Claude Desktop"] {
            let ext_agent = PromptAgent { label, folder_name: "acme", git_by_statecraft: false };
            let ext_msg = build_task_prompt(None, &ext_task, None, false, &ext_agent);
            assert!(
                ext_msg.contains(r#""clearPendingEditsFor": ["Button","UiButton","Badge"]"#),
                "{label}: {ext_msg}"
            );
        }
        ext_task.clear_pending_edits = Some(false);
        let ext_agent = PromptAgent { label: "Cursor", folder_name: "acme", git_by_statecraft: false };
        assert!(!build_task_prompt(None, &ext_task, None, false, &ext_agent).contains("clearPendingEdits"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn copy_and_post_clear_runs_keep_snapshot_running_until_post_steps_finish() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let copy = tmp.path().join("copy");
        std::fs::create_dir_all(&copy).unwrap();

        // 1. Failed subprocess on a copy does not emit Failed before copy review checks run.
        let fail_bin = tmp.path().join("fail-agent");
        std::fs::write(&fail_bin, "#!/bin/sh\necho 'boom' >&2\nexit 1\n").unwrap();
        std::fs::set_permissions(&fail_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let snapshot = Arc::new(Mutex::new(blank_snapshot(LocalAgentTaskKind::HandoffCode)));
        let emitted: Arc<Mutex<Vec<LocalAgentRunState>>> = Arc::new(Mutex::new(Vec::new()));
        let emitted_cb = Arc::clone(&emitted);
        let cb: OnUpdate = Arc::new(move |s| lock_recover(&emitted_cb).push(s.state));
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let out = run_cli_subprocess(
            "claude-code",
            LocalAgentTaskKind::HandoffCode,
            None,
            false,
            true,
            Some(&copy),
            &fail_bin,
            "statecraft",
            &copy,
            "go",
            Arc::clone(&snapshot),
            cancel_rx,
            Some(cb),
            false,
        )
        .await;
        assert_eq!(out.state, LocalAgentRunState::Failed);
        assert_eq!(
            lock_recover(&snapshot).state,
            LocalAgentRunState::Running,
            "shared snapshot stays Running until copy_goes_to_review decides"
        );
        assert!(
            !lock_recover(&emitted).contains(&LocalAgentRunState::Failed),
            "on_update must not emit Failed before copy check"
        );

        // 2. Successful component-edits subprocess with post-clear keeps snapshot Running.
        let ok_bin = tmp.path().join("ok-agent");
        std::fs::write(
            &ok_bin,
            "#!/bin/sh\nprintf '%s\\n' '{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"tool_use\",\"id\":\"t1\",\"name\":\"mcp__statecraft__publish_local_design_system\",\"input\":{}}]}}'\nprintf '%s\\n' '{\"type\":\"user\",\"message\":{\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"t1\",\"content\":\"Published\",\"is_error\":false}]}}'\n",
        )
        .unwrap();
        std::fs::set_permissions(&ok_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let ce_snap = Arc::new(Mutex::new(blank_snapshot(LocalAgentTaskKind::ComponentEdits)));
        let ce_emitted: Arc<Mutex<Vec<LocalAgentRunState>>> = Arc::new(Mutex::new(Vec::new()));
        let ce_emitted_cb = Arc::clone(&ce_emitted);
        let ce_cb: OnUpdate = Arc::new(move |s| lock_recover(&ce_emitted_cb).push(s.state));
        let (_cancel_tx2, cancel_rx2) = watch::channel(false);
        let ce_out = run_cli_subprocess(
            "claude-code",
            LocalAgentTaskKind::ComponentEdits,
            None,
            false,
            true,
            None,
            &ok_bin,
            "statecraft",
            &copy,
            "go",
            Arc::clone(&ce_snap),
            cancel_rx2,
            Some(ce_cb),
            false,
        )
        .await;
        assert_eq!(ce_out.state, LocalAgentRunState::Running, "stays Running until clear_ported_edits finishes");
        assert!(!lock_recover(&ce_emitted).contains(&LocalAgentRunState::Succeeded));
    }

    #[test]
    fn a_folder_named_after_the_component_gives_its_own_file() {
        let tmp = git_repo_with(&["src/components/ui/button/Button.vue", "src/components/ui/button/index.ts"]);
        std::fs::write(tmp.path().join("statecraft.yaml"), "aliases:\n  - name: \"@\"\n    path: src\n").unwrap();
        let sources = component_sources(tmp.path(), &[edit_row("Button", "@/components/ui/button")]);
        assert_eq!(sources.found, [("Button".to_string(), "src/components/ui/button/Button.vue".to_string())]);
    }

    #[tokio::test]
    async fn a_component_edits_run_does_not_start_outside_a_git_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let err = check_component_edit_sources(tmp.path(), None).await.unwrap_err();
        assert!(err.ends_with("is not inside a git repository, so its files cannot be edited here. No files were changed."), "{err}");
    }

    #[test]
    fn codex_in_a_handoff_copy_runs_there_with_no_extra_writable_folders() {
        let copy = Path::new("/tmp/statecraft-handoff-x");
        let mut cmd = Command::new("codex");
        configure_codex_args(&mut cmd, LocalAgentTaskKind::HandoffCode, copy, Some(copy), "go");
        let args = args_of(&cmd);
        let at = args.iter().position(|a| a == "--sandbox").unwrap();
        assert_eq!(args[at + 1], "workspace-write");
        let cd = args.iter().position(|a| a == "-C").unwrap();
        assert_eq!(args[cd + 1], "/tmp/statecraft-handoff-x");
        assert!(args.contains(&"sandbox_workspace_write.writable_roots=[]".to_string()), "{args:?}");
        assert!(
            args.contains(&format!("mcp_servers.statecraft.env.{MCP_WRITE_ROOT_ENV}=\"/tmp/statecraft-handoff-x\"")),
            "{args:?}"
        );
        let enabled = args.iter().find(|a| a.starts_with("mcp_servers.statecraft.enabled_tools=")).expect("enabled_tools");
        assert!(enabled.contains("\"read_handoff_context\"") && enabled.contains("\"save_handoff_images\""), "{enabled}");
        assert!(!enabled.contains("check_local_design_system"), "{enabled}");
        assert!(!enabled.contains("publish_local_design_system"), "{enabled}");
    }

    #[test]
    fn a_local_folder_handoff_prompt_names_the_copy() {
        let prompt = copy_prompt("Implement it.", Path::new("/tmp/copy"), true);
        assert!(prompt.contains("`/tmp/copy`") && prompt.contains("`repoRoot`"), "{prompt}");
        assert!(!prompt.contains("no installed packages"), "{prompt}");
    }

    #[test]
    fn a_copy_without_packages_tells_the_agent_not_to_run_the_check() {
        let prompt = copy_prompt("Implement it.", Path::new("/tmp/copy"), false);
        assert!(prompt.contains("no installed packages") && prompt.contains("do not run the typecheck"), "{prompt}");
    }

    type RunFuture = std::pin::Pin<Box<dyn std::future::Future<Output = LocalAgentRunSnapshot> + Send>>;

    struct CopyRun {
        _dir: tempfile::TempDir,
        repo: PathBuf,
        copy_root: PathBuf,
        snapshot: Arc<Mutex<LocalAgentRunSnapshot>>,
        cancel_tx: watch::Sender<bool>,
        decision_tx: watch::Sender<Option<WriteBackDecision>>,
    }

    /// A finished agent run in a copy where the agent changed App.tsx and
    /// added Checkout.tsx and an image, ready for `finish_handoff_copy`.
    fn copy_run(run_id: &str, confirm: Option<ConfirmWriteBack>) -> (CopyRun, RunFuture) {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let base = dir.path().join("tmp");
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(repo.join("src/App.tsx"), b"v1").unwrap();
        let copy = HandoffCopy::create_in(&base, &repo, run_id).unwrap();
        std::fs::write(copy.root().join("src/App.tsx"), b"v2").unwrap();
        std::fs::write(copy.root().join("src/Checkout.tsx"), b"checkout").unwrap();
        std::fs::create_dir_all(copy.root().join("public")).unwrap();
        std::fs::write(copy.root().join("public/hero.png"), b"png").unwrap();
        let copy_root = copy.root().to_path_buf();
        let snapshot = Arc::new(Mutex::new(blank_snapshot(LocalAgentTaskKind::HandoffCode)));
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let (decision_tx, decision_rx) = watch::channel(None);
        let id = run_id.to_string();
        let snap = Arc::clone(&snapshot);
        let fut: RunFuture = Box::pin(async move {
            finish_handoff_copy(copy, &id, snap, None, cancel_rx, decision_rx, confirm).await
        });
        let repo = std::fs::canonicalize(&repo).unwrap();
        (CopyRun { _dir: dir, repo, copy_root, snapshot, cancel_tx, decision_tx }, fut)
    }

    /// Wait until the run lists its changes.
    async fn until_listed(snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>) -> WriteBackPlan {
        for _ in 0..500 {
            if let Some(plan) = lock_recover(snapshot).write_back.clone() {
                return plan;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("the run never listed its changes");
    }

    /// The declared build check runs in the copy before the approval screen,
    /// and its real result is what the run reports. Its cache write through
    /// the `node_modules` link does not reach the user's folder. Without a
    /// sandbox, the check is reported as skipped for the user to run after
    /// approval.
    #[tokio::test]
    async fn the_declared_build_check_runs_before_approval_and_reports_its_result() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let base = dir.path().join("tmp");
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::create_dir_all(repo.join("node_modules")).unwrap();
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(repo.join("package.json"), b"{}").unwrap();
        std::fs::write(repo.join("src/App.tsx"), b"v1").unwrap();
        std::fs::write(
            repo.join("statecraft.yaml"),
            b"install:\n  verifyCommand: \"mkdir -p node_modules/.cache; echo 'error TS2304: Cannot find name' && exit 2\"\n",
        )
        .unwrap();
        let copy = HandoffCopy::create_in(&base, &repo, "agent-check").unwrap();
        std::fs::write(copy.root().join("src/App.tsx"), b"v2").unwrap();
        let snapshot = Arc::new(Mutex::new(blank_snapshot(LocalAgentTaskKind::HandoffCode)));
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let (decision_tx, decision_rx) = watch::channel(None);
        let snap = Arc::clone(&snapshot);
        let task = tokio::spawn(async move {
            finish_handoff_copy(copy, "agent-check", snap, None, cancel_rx, decision_rx, None).await
        });
        until_listed(&snapshot).await;
        if cfg!(target_os = "macos") {
            let check = lock_recover(&snapshot).build_check.clone().expect("the check ran");
            assert!(!check.passed);
            assert!(check.output.as_deref().unwrap().contains("error TS2304"));
            assert!(lock_recover(&snapshot).build_check_skipped.is_none());
        } else {
            let skip = lock_recover(&snapshot).build_check_skipped.clone().expect("the check was skipped");
            assert!(skip.after_approval);
            assert!(lock_recover(&snapshot).build_check.is_none());
        }
        assert!(!repo.join("node_modules/.cache").exists());
        decision_tx.send(Some(WriteBackDecision::Decline)).unwrap();
        task.await.unwrap();
    }

    #[tokio::test]
    async fn a_copy_where_the_agent_changed_nothing_ends_with_no_changes() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let base = dir.path().join("tmp");
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(repo.join("src/App.tsx"), b"v1").unwrap();
        let copy = HandoffCopy::create_in(&base, &repo, "agent-none").unwrap();
        let snapshot = Arc::new(Mutex::new(blank_snapshot(LocalAgentTaskKind::HandoffCode)));
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let (_decision_tx, decision_rx) = watch::channel(None);
        let out = finish_handoff_copy(copy, "agent-none", Arc::clone(&snapshot), None, cancel_rx, decision_rx, None).await;
        assert_eq!(out.state, LocalAgentRunState::Failed);
        assert!(out.no_changes);
        assert_eq!(out.headline, "No changes. The agent did not change any files.");
        assert!(out.detail.as_deref().unwrap().contains("has not changed"));
        assert!(out.error.is_none());
        assert!(out.write_back.is_none());
        let json = serde_json::to_value(&out).unwrap();
        assert_eq!(json["noChanges"], true);
        assert_eq!(std::fs::read(repo.join("src/App.tsx")).unwrap(), b"v1");
    }

    /// A hard link from the copy to a file in the user's folder stops the
    /// run before anything is listed, and names the file that may have
    /// changed.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_hard_link_to_the_users_folder_stops_the_run_and_names_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let base = dir.path().join("tmp");
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(repo.join("src/App.tsx"), b"v1").unwrap();
        let copy = HandoffCopy::create_in(&base, &repo, "agent-hardlink").unwrap();
        std::fs::hard_link(repo.join("src/App.tsx"), copy.root().join("x")).unwrap();
        std::fs::write(copy.root().join("src/App.tsx"), b"v2").unwrap();
        let snapshot = Arc::new(Mutex::new(blank_snapshot(LocalAgentTaskKind::HandoffCode)));
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let (_decision_tx, decision_rx) = watch::channel(None);
        let out = finish_handoff_copy(copy, "agent-hardlink", Arc::clone(&snapshot), None, cancel_rx, decision_rx, None).await;
        assert_eq!(out.state, LocalAgentRunState::Failed);
        assert!(out.headline.starts_with("Statecraft stopped the run."), "{}", out.headline);
        let error = out.error.unwrap();
        assert!(error.contains("src/App.tsx: the file x in the copy is also a name for this file in your folder"), "{error}");
        assert!(out.write_back.is_none());
        assert_eq!(std::fs::read(repo.join("src/App.tsx")).unwrap(), b"v1");
    }

    #[test]
    fn a_pull_request_handoff_reports_the_build_check_as_not_run() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("statecraft.yaml"), b"install:\n  verifyCommand: pnpm -r build\n").unwrap();
        let skip = handoff_check_skip_without_copy(dir.path(), false, None);
        assert_eq!(skip.reason, "not run for pull requests");
        assert_eq!(skip.command.as_deref(), Some("pnpm -r build"));
        let skip = handoff_check_skip_without_copy(dir.path(), false, Some("pnpm run typecheck"));
        assert_eq!(skip.command.as_deref(), Some("pnpm run typecheck"));
    }

    #[test]
    fn a_handoff_task_carries_the_verify_command_the_user_typed() {
        let task: LocalAgentTaskOptions =
            serde_json::from_value(serde_json::json!({ "kind": "handoff_code", "verifyCommand": "pnpm run typecheck" })).unwrap();
        assert_eq!(task.verify_command.as_deref(), Some("pnpm run typecheck"));
        let task: LocalAgentTaskOptions = serde_json::from_value(serde_json::json!({ "kind": "handoff_code" })).unwrap();
        assert_eq!(task.verify_command, None);
    }

    #[tokio::test]
    async fn decline_leaves_the_folder_unchanged_and_deletes_the_copy() {
        let (run, fut) = copy_run("agent-decline", None);
        let task = tokio::spawn(fut);
        let plan = until_listed(&run.snapshot).await;
        assert_eq!(plan.files.len(), 3);
        let new: Vec<&str> = plan.files.iter().filter(|f| f.new_file).map(|f| f.rel.as_str()).collect();
        assert_eq!(new, vec!["public/hero.png", "src/Checkout.tsx"]);
        // Nothing is written while the run waits.
        assert_eq!(std::fs::read(run.repo.join("src/App.tsx")).unwrap(), b"v1");
        assert!(!run.repo.join("src/Checkout.tsx").exists());
        run.decision_tx.send(Some(WriteBackDecision::Decline)).unwrap();
        let out = task.await.unwrap();
        assert_eq!(out.state, LocalAgentRunState::Cancelled);
        assert!(out.declined, "a decline is told apart from a cancel");
        assert!(out.write_back.is_none());
        assert_eq!(std::fs::read(run.repo.join("src/App.tsx")).unwrap(), b"v1");
        assert!(!run.repo.join("src/Checkout.tsx").exists());
        assert!(!run.copy_root.exists(), "the copy is deleted after a decline");
    }

    #[tokio::test]
    async fn an_approval_sent_before_the_changes_are_listed_does_not_count() {
        let (run, fut) = copy_run("agent-early", None);
        run.decision_tx.send(Some(WriteBackDecision::Approve { overwrite_conflicts: false })).unwrap();
        let task = tokio::spawn(fut);
        until_listed(&run.snapshot).await;
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(!task.is_finished());
        assert_eq!(std::fs::read(run.repo.join("src/App.tsx")).unwrap(), b"v1");
        run.cancel_tx.send(true).unwrap();
        let out = task.await.unwrap();
        assert_eq!(out.state, LocalAgentRunState::Cancelled);
    }

    #[tokio::test]
    async fn approval_writes_back_and_deletes_the_copy() {
        let (run, fut) = copy_run("agent-approve", None);
        let task = tokio::spawn(fut);
        until_listed(&run.snapshot).await;
        run.decision_tx.send(Some(WriteBackDecision::Approve { overwrite_conflicts: false })).unwrap();
        let out = task.await.unwrap();
        assert_eq!(out.state, LocalAgentRunState::Succeeded, "{out:?}");
        assert_eq!(std::fs::read(run.repo.join("src/App.tsx")).unwrap(), b"v2");
        assert_eq!(std::fs::read(run.repo.join("src/Checkout.tsx")).unwrap(), b"checkout");
        assert_eq!(std::fs::read(run.repo.join("public/hero.png")).unwrap(), b"png");
        assert!(!run.copy_root.exists(), "the copy is deleted after an approval");
        let _ = std::fs::remove_dir_all(crate::folder_apply::apply_state_dir("apply-backups", "agent-approve").unwrap());
        let _ = std::fs::remove_file(crate::folder_apply::journal_path("agent-approve").unwrap());
    }

    #[tokio::test]
    async fn cancel_while_waiting_deletes_the_copy_and_writes_nothing() {
        let (run, fut) = copy_run("agent-cancel", None);
        let task = tokio::spawn(fut);
        until_listed(&run.snapshot).await;
        run.cancel_tx.send(true).unwrap();
        let out = task.await.unwrap();
        assert_eq!(out.state, LocalAgentRunState::Cancelled);
        assert_eq!(std::fs::read(run.repo.join("src/App.tsx")).unwrap(), b"v1");
        assert!(!run.copy_root.exists());
    }

    fn review_with(
        build_check: Option<BuildCheckRun>,
        build_check_skipped: Option<BuildCheckSkip>,
        rejected: Vec<crate::folder_apply::RejectedPath>,
    ) -> WriteBackReview {
        WriteBackReview {
            label: "acme-ui".to_string(),
            plan: WriteBackPlan {
                files: vec![crate::handoff_copy::WriteBackFile {
                    rel: "src/App.tsx".to_string(),
                    new_file: false,
                    conflict: false,
                    bytes: 2,
                    sha256_before: String::new(),
                    sha256_after: String::new(),
                }],
                rejected,
            },
            build_check,
            build_check_skipped,
        }
    }

    #[test]
    fn the_dialog_says_the_build_check_failed_and_shows_its_output() {
        let output = (1..=30).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n");
        let body = write_back_dialog_body(&review_with(
            Some(BuildCheckRun {
                passed: false,
                command: "pnpm build".to_string(),
                cwd: "acme-ui".to_string(),
                output: Some(output),
            }),
            None,
            vec![],
        ));
        assert!(
            body.contains("The build check `pnpm build` failed in the agent's copy of acme-ui. Read its output before you approve the changes."),
            "{body}"
        );
        assert!(body.contains("line 30") && body.contains("line 21"), "{body}");
        assert!(!body.contains("line 20\n"), "only the end of the output is shown: {body}");
    }

    #[test]
    fn the_dialog_says_when_the_build_check_passed_or_did_not_run() {
        let passed = write_back_dialog_body(&review_with(
            Some(BuildCheckRun { passed: true, command: "pnpm build".to_string(), cwd: "acme-ui".to_string(), output: None }),
            None,
            vec![],
        ));
        assert!(passed.contains("The build check `pnpm build` passed"), "{passed}");
        let skipped = write_back_dialog_body(&review_with(
            None,
            Some(BuildCheckSkip {
                reason: "the sandbox is not available".to_string(),
                command: Some("pnpm build".to_string()),
                cwd: "/Users/sam/acme-ui".to_string(),
                after_approval: true,
            }),
            vec![],
        ));
        assert!(
            skipped.contains("The build check did not run: the sandbox is not available. Run `pnpm build` in /Users/sam/acme-ui after you approve."),
            "{skipped}"
        );
    }

    #[test]
    fn the_dialog_gives_the_reason_for_each_refused_file() {
        let body = write_back_dialog_body(&review_with(
            None,
            None,
            vec![
                crate::folder_apply::RejectedPath {
                    rel: "package.json".to_string(),
                    reason: "it can run code on install".to_string(),
                },
                crate::folder_apply::RejectedPath {
                    rel: ".github/workflows/ci.yml".to_string(),
                    reason: "it runs in CI".to_string(),
                },
            ],
        ));
        assert!(body.contains("Statecraft will not write 2 other files:"), "{body}");
        assert!(body.contains("  package.json: it can run code on install"), "{body}");
        assert!(body.contains("  .github/workflows/ci.yml: it runs in CI"), "{body}");
        assert!(body.ends_with("Your existing files are backed up first, and nothing is committed."));
    }

    #[tokio::test]
    async fn the_desktop_dialog_can_decline() {
        let confirm: ConfirmWriteBack = Arc::new(|review| {
            Box::pin(async move {
                assert!(review.plan.files.iter().any(|f| f.new_file));
                WriteBackDecision::Decline
            })
        });
        let (run, fut) = copy_run("agent-dialog", Some(confirm));
        let out = fut.await;
        assert_eq!(out.state, LocalAgentRunState::Cancelled);
        assert_eq!(std::fs::read(run.repo.join("src/App.tsx")).unwrap(), b"v1");
        assert!(!run.copy_root.exists());
    }

    #[tokio::test]
    async fn a_run_that_never_finishes_deletes_the_copy_when_dropped() {
        let (run, fut) = copy_run("agent-dropped", None);
        drop(fut);
        assert!(!run.copy_root.exists());
    }
}
