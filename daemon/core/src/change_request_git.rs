//! The git steps of a pull request or merge request that Statecraft does
//! itself, for coding agents that only edit files.
//!
//! Codex runs in its `workspace-write` sandbox, which cannot write to `.git`
//! or reach the network. For a Codex handoff that ends in a pull request or
//! merge request, Statecraft:
//!
//! 1. creates the new branch before Codex starts ([`prepare_branch`]);
//! 2. commits what Codex changed, with a message from its summary
//!    ([`commit_changes`], [`summary_message`]);
//! 3. pushes the branch with the user's own git credentials;
//! 4. opens the request with `gh` or `glab` when it is installed and signed in
//!    ([`open_request_args`]).
//!
//! Claude Code runs do these steps themselves.

use std::path::Path;
use std::process::Stdio;

use anyhow::{bail, Context, Result};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::change_request_cli::ChangeRequestHost;

/// The longest commit title and request title Statecraft writes.
const MAX_TITLE_CHARS: usize = 72;

/// The title used when the agent's summary has no usable first line.
const FALLBACK_TITLE: &str = "Implement the Statecraft design";

/// Run git in `folder` and return its standard output. Prompts are off, so a
/// missing sign-in fails instead of waiting. Paths are taken literally.
async fn git(folder: &Path, args: &[&str], stdin: Option<&[u8]>) -> Result<String> {
    let mut cmd = Command::new("git");
    crate::process_registry::configure_no_window(&mut cmd);
    cmd.arg("--literal-pathspecs")
        .arg("-C")
        .arg(folder)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().context("running git")?;
    if let Some(input) = stdin {
        let mut pipe = child.stdin.take().expect("piped stdin");
        pipe.write_all(input).await.context("writing to git")?;
        drop(pipe);
    }
    let out = child.wait_with_output().await.context("running git")?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        bail!("`git {}` failed: {err}", args.first().copied().unwrap_or_default());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Split NUL-separated git output into paths.
fn nul_paths(raw: &str) -> Vec<String> {
    raw.split('\0').filter(|p| !p.is_empty()).map(str::to_string).collect()
}

/// Files git does not track and does not ignore.
async fn untracked_files(folder: &Path) -> Result<Vec<String>> {
    Ok(nul_paths(&git(folder, &["ls-files", "--others", "--exclude-standard", "-z"], None).await?))
}

/// Create `branch` from the current commit and switch to it. Refuses when
/// tracked files have uncommitted changes, so the commit holds only the
/// agent's work. Returns the untracked files already in the folder: they are
/// the user's, and are left out of the commit.
pub async fn prepare_branch(folder: &Path, branch: &str) -> Result<Vec<String>> {
    git(folder, &["rev-parse", "--verify", "HEAD"], None)
        .await
        .context("The folder must be a git repository with at least one commit.")?;
    let changed = git(folder, &["status", "--porcelain", "--untracked-files=no"], None).await?;
    if !changed.trim().is_empty() {
        bail!(
            "The folder has uncommitted changes. Commit or stash them first, so that the new branch holds only the design's changes."
        );
    }
    let untracked = untracked_files(folder).await?;
    git(folder, &["switch", "-c", branch], None)
        .await
        .with_context(|| format!("Could not create the branch `{branch}`."))?;
    Ok(untracked)
}

/// Stage what the agent changed and commit it. Leaves out the untracked files
/// that were there before the agent started. Returns false, with nothing
/// committed, when the agent changed nothing.
pub async fn commit_changes(folder: &Path, untracked_before: &[String], title: &str, body: &str) -> Result<bool> {
    git(folder, &["add", "--update"], None).await?;
    let new_files: Vec<String> = untracked_files(folder)
        .await?
        .into_iter()
        .filter(|p| !untracked_before.contains(p))
        .collect();
    if !new_files.is_empty() {
        let list = new_files.join("\0");
        git(
            folder,
            &["add", "--pathspec-from-file=-", "--pathspec-file-nul"],
            Some(list.as_bytes()),
        )
        .await?;
    }
    let staged = git(folder, &["diff", "--cached", "--name-only"], None).await?;
    if staged.trim().is_empty() {
        return Ok(false);
    }
    let mut args = vec!["commit", "--quiet", "-m", title];
    if !body.trim().is_empty() {
        args.extend(["-m", body]);
    }
    git(folder, &args, None).await?;
    Ok(true)
}

/// The commit title and body from the agent's summary. The title is the first
/// line with Markdown heading and list marks removed, cut to 72 characters.
/// The body is the whole summary.
pub fn summary_message(summary: Option<&str>) -> (String, String) {
    let text = summary.map(str::trim).unwrap_or_default();
    let first = text
        .lines()
        .map(|l| l.trim().trim_start_matches(['#', '*', '-', '>', ' ']).trim().trim_matches('*').trim())
        .find(|l| !l.is_empty())
        .unwrap_or_default();
    let title = if first.is_empty() {
        FALLBACK_TITLE.to_string()
    } else if first.chars().count() > MAX_TITLE_CHARS {
        let cut: String = first.chars().take(MAX_TITLE_CHARS - 1).collect();
        format!("{}…", cut.trim_end())
    } else {
        first.to_string()
    };
    (title, text.to_string())
}

/// The `gh` or `glab` arguments that open the request.
pub fn open_request_args(
    host: ChangeRequestHost,
    branch: &str,
    base: Option<&str>,
    title: &str,
    body: &str,
) -> Vec<String> {
    let body = if body.trim().is_empty() { title } else { body };
    let mut args: Vec<String> = match host {
        ChangeRequestHost::Github => vec!["pr", "create", "--head", branch],
        ChangeRequestHost::Gitlab => vec!["mr", "create", "--source-branch", branch],
    }
    .into_iter()
    .map(str::to_string)
    .collect();
    if let Some(base) = base {
        let flag = match host {
            ChangeRequestHost::Github => "--base",
            ChangeRequestHost::Gitlab => "--target-branch",
        };
        args.extend([flag.to_string(), base.to_string()]);
    }
    let body_flag = match host {
        ChangeRequestHost::Github => "--body",
        ChangeRequestHost::Gitlab => "--description",
    };
    args.extend(["--title".to_string(), title.to_string(), body_flag.to_string(), body.to_string()]);
    if host == ChangeRequestHost::Gitlab {
        args.push("--yes".to_string());
    }
    args
}

/// Open the request with the tool at `bin`, in `folder`. Returns the
/// request's address when the tool prints one.
pub async fn open_request(bin: &Path, folder: &Path, args: &[String]) -> Result<Option<String>> {
    let out = Command::new(bin)
        .args(args)
        .current_dir(folder)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_PROMPT", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output()
        .await
        .with_context(|| format!("running {}", bin.display()))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let err = if stderr.trim().is_empty() { stdout.trim() } else { stderr.trim() };
        bail!("{err}");
    }
    Ok(stdout
        .split_whitespace()
        .rev()
        .find(|w| w.starts_with("https://") || w.starts_with("http://"))
        .map(str::to_string))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        git(p, &["init", "-q", "-b", "main"], None).await.unwrap();
        git(p, &["config", "user.name", "Test"], None).await.unwrap();
        git(p, &["config", "user.email", "test@example.com"], None).await.unwrap();
        git(p, &["config", "commit.gpgsign", "false"], None).await.unwrap();
        std::fs::write(p.join("app.ts"), "one\n").unwrap();
        git(p, &["add", "app.ts"], None).await.unwrap();
        git(p, &["commit", "-q", "-m", "first"], None).await.unwrap();
        dir
    }

    #[tokio::test]
    async fn commits_only_the_agents_changes_on_the_new_branch() {
        let dir = repo().await;
        let p = dir.path();
        std::fs::write(p.join("notes.txt"), "the user's own file\n").unwrap();
        let before = prepare_branch(p, "statecraft/handoff-1").await.unwrap();
        assert_eq!(before, vec!["notes.txt".to_string()]);
        let head = git(p, &["branch", "--show-current"], None).await.unwrap();
        assert_eq!(head.trim(), "statecraft/handoff-1");

        std::fs::write(p.join("app.ts"), "two\n").unwrap();
        std::fs::create_dir_all(p.join("public/img")).unwrap();
        std::fs::write(p.join("public/img/[logo].png"), "png").unwrap();
        let committed = commit_changes(p, &before, "Add the sign-in page", "Add the sign-in page\n\nDetails.")
            .await
            .unwrap();
        assert!(committed);
        let files = git(p, &["show", "--name-only", "--format=%s", "HEAD"], None).await.unwrap();
        assert!(files.starts_with("Add the sign-in page"), "{files}");
        assert!(files.contains("app.ts") && files.contains("public/img/[logo].png"), "{files}");
        assert!(!files.contains("notes.txt"), "{files}");
    }

    #[tokio::test]
    async fn nothing_is_committed_when_the_agent_changed_nothing() {
        let dir = repo().await;
        let p = dir.path();
        let before = prepare_branch(p, "statecraft/handoff-2").await.unwrap();
        assert!(!commit_changes(p, &before, "Title", "").await.unwrap());
        let log = git(p, &["log", "--format=%s"], None).await.unwrap();
        assert_eq!(log.trim(), "first");
    }

    #[tokio::test]
    async fn a_folder_with_uncommitted_changes_gets_no_branch() {
        let dir = repo().await;
        let p = dir.path();
        std::fs::write(p.join("app.ts"), "edited\n").unwrap();
        let err = prepare_branch(p, "statecraft/handoff-3").await.unwrap_err();
        assert!(format!("{err:#}").contains("uncommitted changes"), "{err:#}");
        let head = git(p, &["branch", "--show-current"], None).await.unwrap();
        assert_eq!(head.trim(), "main");
    }

    #[test]
    fn the_title_is_the_summarys_first_line() {
        let (title, body) = summary_message(Some("## Add the sign-in page\n\n- `src/SignIn.tsx`\n"));
        assert_eq!(title, "Add the sign-in page");
        assert!(body.starts_with("## Add the sign-in page"));

        let (title, _) = summary_message(Some("**Implemented checkout**"));
        assert_eq!(title, "Implemented checkout");

        let long = "x".repeat(100);
        let (title, _) = summary_message(Some(&long));
        assert_eq!(title.chars().count(), MAX_TITLE_CHARS);

        assert_eq!(summary_message(None).0, FALLBACK_TITLE);
        assert_eq!(summary_message(Some("  \n ")).0, FALLBACK_TITLE);
    }

    #[test]
    fn request_arguments_carry_the_title_and_body() {
        let args = open_request_args(ChangeRequestHost::Github, "statecraft/handoff-1", Some("main"), "T", "B");
        assert_eq!(
            args,
            ["pr", "create", "--head", "statecraft/handoff-1", "--base", "main", "--title", "T", "--body", "B"]
        );
        let args = open_request_args(ChangeRequestHost::Gitlab, "b", None, "T", "");
        assert_eq!(args, ["mr", "create", "--source-branch", "b", "--title", "T", "--description", "T", "--yes"]);
    }
}
