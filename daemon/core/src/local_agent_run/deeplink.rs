//! External GUI coding-agent launching via OS URI deeplinks (Cursor, Claude Desktop).

use std::path::Path;
#[cfg(not(target_os = "windows"))]
use std::process::Stdio;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
#[cfg(target_os = "macos")]
use anyhow::bail;

use crate::locks::lock_recover;

use super::prompts::{build_task_prompt, worker_task_label, PromptAgent};
use super::{
    now_ms, LocalAgentActivity, LocalAgentPhase, LocalAgentRunSnapshot, LocalAgentRunState,
    LocalAgentTaskKind, LocalAgentTaskOptions,
};

pub(super) fn percent_encode_query(s: &str) -> String {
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
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let verb: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
        let file: Vec<u16> = OsStr::new(target).encode_wide().chain(Some(0)).collect();
        // ShellExecuteW bypasses cmd.exe entirely, avoiding metacharacter
        // injection (&, |, %VAR%, ^) in URI query strings.
        // Return value > 32 indicates success per Win32 documentation.
        let rc = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if (rc as isize) <= 32 {
            anyhow::bail!("ShellExecuteW failed with code {}", rc as isize);
        }
        return Ok(());
    }
    #[allow(unreachable_code)]
    Ok(())
}

pub(super) fn external_detail_for(task_kind: LocalAgentTaskKind, app_label: &str) -> String {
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

/// Open Cursor or Claude Desktop with the prompt filled in. The run ends
/// there: the person carries on in that app.
#[allow(clippy::too_many_arguments)]
pub(super) fn open_external(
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
