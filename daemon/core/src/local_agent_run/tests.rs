use super::cli_runner::*;
use super::component_edits::*;
use super::git::*;
use super::prompts::*;
use super::stream_parser::*;
use super::writeback::*;
use super::*;

use serde_json::{json, Value};
use tokio::process::Command;
use crate::change_request_cli::ChangeRequestHost;
use crate::handoff_copy::{BuildCheckRun, BuildCheckSkip, HandoffCopy, WriteBackDecision, WriteBackPlan};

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
const CLAUDE_WRITE_REFUSED: &str = include_str!("../../tests/fixtures/agent_streams/claude_write_refused.jsonl");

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
