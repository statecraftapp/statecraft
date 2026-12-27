//! Handoff-copy sandboxing, build-check verification, and write-back review.

use std::path::Path;
use std::sync::{Arc, Mutex};

use tokio::sync::watch;

use crate::handoff_copy::{BuildCheckOutcome, BuildCheckSkip, HandoffCopy, WriteBackDecision, WriteBackPlan};
use crate::locks::lock_recover;

use super::{
    advance_phase, finish_snapshot, note_step_with_icon, now_ms, ConfirmWriteBack,
    LocalAgentActivity, LocalAgentPhase, LocalAgentRunSnapshot, LocalAgentRunState, OnUpdate,
    WriteBackReview,
};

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

/// Whether a handoff copy goes to review after the agent ended in `state`.
/// A run still going does. A failed run does when the copy holds changes, so
/// they are not deleted with it. A cancelled run does not: the user stopped
/// it.
pub(super) fn copy_goes_to_review(state: LocalAgentRunState, copy: &HandoffCopy) -> bool {
    match state {
        LocalAgentRunState::Running => true,
        LocalAgentRunState::Failed => copy.plan().is_ok_and(|plan| !plan.files.is_empty()),
        _ => false,
    }
}

/// A cancelled run's copy is deleted with any changes in it. When it holds
/// changes, the run's activity says so.
pub(super) fn note_discarded_copy(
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
pub(super) fn review_after_agent_error(snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>, on_update: Option<&OnUpdate>) {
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
pub(super) fn handoff_check_skip_without_copy(folder: &Path, is_scratch: bool, verify_command: Option<&str>) -> BuildCheckSkip {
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
pub(super) async fn make_handoff_copy(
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

/// After the agent has finished in its copy: list its changes, wait for the
/// user to approve or decline, and write back what they approved. The copy
/// is deleted when this returns.
pub(super) async fn finish_handoff_copy(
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
    let diff_guard = super::types::register_diff_source(&snapshot, Arc::clone(&copy), plan.clone());
    let decision = wait_for_decision(review, &mut cancel_rx, &mut decision_rx, confirm).await;
    drop(diff_guard);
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
pub(super) async fn wait_for_decision(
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
pub(super) fn write_back_summary(plan: &WriteBackPlan) -> String {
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
