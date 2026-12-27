//! Public and shared types for local coding-agent runs.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::change_request_cli::ChangeRequestHost;
use crate::handoff_copy::{
    BuildCheckRun, BuildCheckSkip, HandoffCopy, WriteBackDecision, WriteBackFileDiff, WriteBackPlan,
};
use crate::locks::lock_recover;

use super::now_ms;

type DiffSourceEntry = (Arc<HandoffCopy>, WriteBackPlan);

fn diff_registry() -> &'static Mutex<HashMap<usize, DiffSourceEntry>> {
    static REGISTRY: OnceLock<Mutex<HashMap<usize, DiffSourceEntry>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn snapshot_key(snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>) -> usize {
    Arc::as_ptr(snapshot) as usize
}

/// RAII drop guard that unconditionally clears the diff source for a run when
/// `wait_for_decision()` returns, is cancelled, or is dropped — preventing
/// leaked `Arc<HandoffCopy>` handles from keeping `/tmp/statecraft-handoff-*`
/// alive.
pub(super) struct ClearDiffSourceOnDrop {
    key: usize,
}

impl Drop for ClearDiffSourceOnDrop {
    fn drop(&mut self) {
        lock_recover(diff_registry()).remove(&self.key);
    }
}

pub(super) fn register_diff_source(
    snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>,
    copy: Arc<HandoffCopy>,
    plan: WriteBackPlan,
) -> ClearDiffSourceOnDrop {
    let key = snapshot_key(snapshot);
    lock_recover(diff_registry()).insert(key, (copy, plan));
    ClearDiffSourceOnDrop { key }
}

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
    pub(super) fn new(
        snapshot: Arc<Mutex<LocalAgentRunSnapshot>>,
        cancel_tx: watch::Sender<bool>,
        decision_tx: watch::Sender<Option<WriteBackDecision>>,
    ) -> Self {
        Self {
            snapshot,
            cancel_tx,
            decision_tx,
        }
    }

    pub fn snapshot(&self) -> LocalAgentRunSnapshot {
        lock_recover(&self.snapshot).clone()
    }

    /// Answer the approval screen of a code handoff to a local folder. An
    /// approval sent before the run lists its changes is ignored. A decline
    /// counts at any time.
    pub fn respond(&self, decision: WriteBackDecision) {
        let _ = self.decision_tx.send(Some(decision));
    }

    /// Read the before/after diff preview for `rel` while this run is paused
    /// awaiting write-back approval.
    pub fn read_writeback_diff(&self, rel: &str) -> anyhow::Result<WriteBackFileDiff> {
        let entry = lock_recover(diff_registry())
            .get(&snapshot_key(&self.snapshot))
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("This run is not waiting for write-back approval."))?;
        let (copy, plan) = entry;
        copy.read_file_diff(&plan, rel)
    }

    pub fn cancel(&self) {
        lock_recover(diff_registry()).remove(&snapshot_key(&self.snapshot));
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

/// A pending component edit a run may clear when it publishes.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct EditToClear {
    pub name: String,
    /// When the edit last changed before the run, as the server reported it.
    #[serde(rename = "changedAt", default, skip_serializing_if = "Option::is_none")]
    pub changed_at: Option<f64>,
}
