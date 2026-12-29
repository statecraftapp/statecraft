//! Git clone/fetch, change-request branching, and working-tree fingerprinting.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};

use anyhow::{bail, Context, Result};
use tokio::process::Command;
use tokio::sync::watch;

use crate::change_request_cli::{self, ChangeRequestHost};
use crate::change_request_git;
use crate::locks::lock_recover;

use super::{
    clamp_line, finish_snapshot, note_step, now_ms, ChangeRequestOptions, LocalAgentActivity,
    LocalAgentPhase, LocalAgentRunSnapshot, LocalAgentRunState, LocalAgentTaskKind,
    LocalAgentTaskOptions,
};

/// Can this name be used as a git branch in the agent's commands? Letters,
/// digits, `.`, `_`, `-` and `/`, not starting with `-` and with no `..`.
pub(super) fn is_safe_branch_name(name: &str) -> bool {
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
pub(super) fn prepare_change_request(task: &mut LocalAgentTaskOptions, now_ms: u128) -> Result<()> {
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
pub(super) fn change_request_steps(cr: &ChangeRequestOptions) -> String {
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
pub(super) fn repo_folder_for(url: &str) -> Result<PathBuf> {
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
pub(super) fn repo_to_fetch(folder: Option<&Path>, task: &LocalAgentTaskOptions) -> Option<(String, Option<String>)> {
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
pub(super) async fn run_git_step(
    args: Vec<String>,
    snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>,
    seq: &mut usize,
    cancel_rx: &mut watch::Receiver<bool>,
    on_update: Option<&Arc<dyn Fn(&LocalAgentRunSnapshot) + Send + Sync>>,
) -> Result<()> {
    let mut cmd = Command::new("git");
    crate::process_registry::configure_no_window(&mut cmd);
    let mut child = cmd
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
pub(super) fn mark_fetch_ended(snap: &mut LocalAgentRunSnapshot, cancelled: bool, url: &str, err: &anyhow::Error) {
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
pub(super) async fn fetch_repo(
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
        let mut cmd = Command::new("git");
        crate::process_registry::configure_no_window(&mut cmd);
        let has_commit = cmd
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

/// After the agent has finished: commit its changes, push the branch, and
/// open the request when `gh` or `glab` is ready. For agents that only edit
/// files. The branch was made before the agent started.
pub(super) async fn finish_change_request(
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
pub(super) struct TreeFingerprint {
    commits: std::collections::BTreeSet<String>,
    pub(super) files: Vec<(String, Option<(u64, std::time::SystemTime)>)>,
}

/// [`working_tree_fingerprint`] on a thread for blocking work, because
/// `git status` can take a second or more in a large repository.
pub(super) async fn working_tree_fingerprint_off_thread(folder: &Path) -> Option<TreeFingerprint> {
    let folder = folder.to_path_buf();
    tokio::task::spawn_blocking(move || working_tree_fingerprint(&folder)).await.ok().flatten()
}

/// The output of `git <args>` in `folder`, trimmed. `None` when it fails.
pub(super) fn git_text(folder: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = std::process::Command::new("git");
    crate::process_registry::configure_no_window_std(&mut cmd);
    let out = cmd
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
pub(super) fn working_tree_fingerprint(folder: &Path) -> Option<TreeFingerprint> {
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
    let mut cmd = std::process::Command::new("git");
    crate::process_registry::configure_no_window_std(&mut cmd);
    let out = cmd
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
