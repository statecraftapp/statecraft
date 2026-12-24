//! `statecraft pr-review`: review the change in a local checkout against a
//! base ref, in Local mode.
//!
//! The run is the same `prReview` run CI starts through `/api/pr-reviews/run`.
//! The worker reads the diff and renders the affected journeys from this
//! folder instead of cloning the repository. When Statecraft has no Anthropic
//! key, the user's coding agent carries out the survey through the run's
//! task tools, the same route the editor uses.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};

use statecraft_sync_core::local_agent_run::LocalAgentTaskKind;

use crate::coding_agent;

/// How often the run's status is read.
const POLL_EVERY: Duration = Duration::from_secs(3);

pub struct PrReviewArgs {
    pub base: String,
    pub path: Option<PathBuf>,
    pub manifest: Option<PathBuf>,
    pub repo: Option<String>,
    pub design_system: Option<String>,
    pub workspace: Option<String>,
    pub pr: Option<u32>,
    pub scope: Option<String>,
    pub agent: Option<String>,
    pub timeout: Option<u64>,
    pub json: bool,
}

pub async fn cmd_pr_review(args: PrReviewArgs) -> Result<()> {
    let start_dir = match &args.path {
        Some(p) => p.clone(),
        None => std::env::current_dir().context("reading the current folder")?,
    };
    let checkout = PathBuf::from(git(&start_dir, &["rev-parse", "--show-toplevel"])?);
    let manifest_path = match &args.manifest {
        Some(m) => m.clone(),
        None => checkout.join("statecraft.yaml"),
    };
    let manifest = if manifest_path.exists() {
        Some(
            statecraft_sync_core::live_source::manifest::load_manifest(&manifest_path)
                .with_context(|| format!("reading {}", manifest_path.display()))?,
        )
    } else {
        None
    };

    let design_system = match args.design_system.clone().or_else(|| manifest.as_ref().and_then(|m| m.slug.clone())) {
        Some(s) => s,
        None => bail!(
            "No design system. Add `slug:` to {} or pass --design-system <slug>.",
            manifest_path.display()
        ),
    };
    let repo = match args.repo.clone() {
        Some(r) => r,
        None => match manifest.as_ref().and_then(|m| m.repo.as_ref()) {
            Some(r) => repo_path_from_url(&r.url).with_context(|| {
                format!("`repo.url` in {} has no owner/name path", manifest_path.display())
            })?,
            None => bail!(
                "No repository. Add a `repo:` block to {} or pass --repo <owner/name>.",
                manifest_path.display()
            ),
        },
    };

    let head_sha = git(&checkout, &["rev-parse", "HEAD"])?;
    let base_commit = format!("{}^{{commit}}", args.base);
    git(&checkout, &["rev-parse", "--verify", &base_commit])
        .with_context(|| format!("`{}` is not a branch or commit in this checkout", args.base))?;
    // The pull request's change is everything since the branch left the base.
    let base_sha = git(&checkout, &["merge-base", &args.base, "HEAD"])?;

    let client = crate::signed_in_client()?;
    let workspace = crate::workspace_for_design_system(args.workspace.as_deref(), &design_system);
    let (workspace_id, _) = crate::resolve_workspace_with_slug(&client, workspace).await?;
    // The server looks the design system up by slug, so send the slug of
    // whatever reference was given.
    let design_system = crate::resolve_design_system_row(&client, &workspace_id, &design_system).await?.slug;

    let agent = coding_agent::agent_for_run(&client, args.agent.as_deref(), coding_agent::pick_agent).await?;

    let mut create = json!({
        "workspaceId": workspace_id,
        "repo": repo,
        "baseRef": args.base,
        "baseSha": base_sha,
        "headSha": head_sha,
        "checkoutPath": checkout.display().to_string(),
        "designSystemSlug": design_system,
    });
    // The design system build reads the manifest from the checkout, so it
    // needs the path when the manifest is in a package folder.
    if let Some(rel) = manifest_path_in_checkout(&checkout, &manifest_path)? {
        create["manifestPath"] = json!(rel);
    }
    if let Some(n) = args.pr {
        create["prNumber"] = json!(n);
    }
    if let Some(s) = &args.scope {
        create["scope"] = json!(s);
    }
    if let Some((_, label)) = &agent {
        create["codingAgent"] = json!(label);
    }
    let sent_manifest = create.get("manifestPath").is_some();
    let created = client
        .mutation("prReviewRuns:createLocal", create)
        .await
        .map_err(|err| explain_create_error(err, sent_manifest))?;
    let run_id = created
        .get("runId")
        .and_then(Value::as_str)
        .context("the server did not return a run")?
        .to_string();
    let reused = created.get("reused").and_then(Value::as_bool).unwrap_or(false);
    if !args.json {
        eprintln!("{}", run_id_line(&run_id, reused, args.pr, &repo, &head_sha));
    }

    let running = match agent {
        Some((client_id, label)) => {
            if !args.json {
                eprintln!("→ {label} carries out the review, because Statecraft has no Anthropic key");
            }
            Some(coding_agent::start_agent(&client, &run_id, client_id, LocalAgentTaskKind::PrReview)?)
        }
        None => None,
    };

    let limit = wait_limit(args.timeout, running.is_some());
    // Without a coding agent, Ctrl-C ends the process as usual: the review
    // goes on in Statecraft and there is nothing here to stop.
    let has_agent = running.is_some();
    let stop = async move {
        if has_agent {
            crate::stop_signal().await
        } else {
            std::future::pending().await
        }
    };
    let (end, agent_stopped) = wait_then_stop_agent(&client, &run_id, args.json, limit, running, stop).await;
    let (status, row, exit_code) = match end? {
        WaitEnd::Ended(status, row) => (status, row, None),
        WaitEnd::TimedOut(row) => ("timeout".to_string(), row, None),
        WaitEnd::Stopped(row, code) => ("stopped".to_string(), row, Some(code)),
    };

    let site = statecraft_sync_core::deployment::site_url();
    let workspace = row.get("workspaceId").and_then(Value::as_str).unwrap_or(&workspace_id);
    let links = preview_links(&row, site.trim_end_matches('/'), workspace);
    let not_rendered = not_rendered_journeys(&row);
    if args.json {
        println!(
            "{}",
            json!({
                "runId": run_id,
                "status": status,
                "previewLinks": links.iter().map(|(name, url)| json!({ "journeyName": name, "url": url })).collect::<Vec<_>>(),
                "notRenderedJourneys": not_rendered,
                "lastError": row.get("lastError"),
            })
        );
    } else {
        println!(
            "{}",
            review_summary(
                &status,
                &links,
                &not_rendered,
                row.get("lastError").and_then(Value::as_str),
                row.get("dsBuildStatus").and_then(Value::as_str) == Some("failed"),
                limit.map(|l| l.as_secs()),
                agent_stopped,
            )
        );
    }
    if let Some(code) = exit_code {
        std::process::exit(code);
    }
    if status != "done" {
        std::process::exit(1);
    }
    Ok(())
}

/// How long to wait for the review. `--timeout 0` waits with no limit.
/// Without `--timeout`, it waits 1800 seconds, or with no limit while the
/// user's coding agent does the review, as `export` and `propose` do.
fn wait_limit(timeout: Option<u64>, agent_running: bool) -> Option<Duration> {
    match timeout {
        Some(0) => None,
        Some(s) => Some(Duration::from_secs(s)),
        None if agent_running => None,
        None => Some(Duration::from_secs(1800)),
    }
}

/// How the wait for a review ended. Each holds the run's last status record.
enum WaitEnd {
    /// The run is done, failed or cancelled. Holds its status.
    Ended(String, Value),
    TimedOut(Value),
    /// A stop signal arrived. Holds the exit code for it.
    Stopped(Value, i32),
}

/// Read the run's status every few seconds until it ends, `limit` passes or
/// `stop` resolves.
async fn wait_for_review(
    client: &statecraft_sync_core::backend_client::BackendHttpClient,
    run_id: &str,
    json: bool,
    limit: Option<Duration>,
    stop: impl std::future::Future<Output = i32>,
) -> Result<WaitEnd> {
    let deadline = limit.map(|l| Instant::now() + l);
    let mut last_phase = String::new();
    tokio::pin!(stop);
    loop {
        let row = client.query("prReviewRuns:localStatus", json!({ "runId": run_id })).await?;
        let status = row.get("status").and_then(Value::as_str).unwrap_or("").to_string();
        let phase = row.get("currentPhase").and_then(Value::as_str).unwrap_or("").to_string();
        if !json && !phase.is_empty() && phase != last_phase {
            eprintln!("[{status}] phase: {phase}");
            last_phase = phase;
        }
        if matches!(status.as_str(), "done" | "failed" | "cancel_requested") {
            return Ok(WaitEnd::Ended(status, row));
        }
        let sleep_for = match deadline {
            Some(d) => {
                let left = d.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Ok(WaitEnd::TimedOut(row));
                }
                POLL_EVERY.min(left)
            }
            None => POLL_EVERY,
        };
        tokio::select! {
            _ = tokio::time::sleep(sleep_for) => {}
            code = &mut stop => return Ok(WaitEnd::Stopped(row, code)),
        }
    }
}

/// Wait for the review, then stop the coding agent, if there is one, and tell
/// the server why. The agent must not outlive this command, or the run waits
/// for an agent that is no longer there. Also returns whether the agent was
/// stopped before the run ended.
async fn wait_then_stop_agent(
    client: &statecraft_sync_core::backend_client::BackendHttpClient,
    run_id: &str,
    json: bool,
    limit: Option<Duration>,
    agent: Option<coding_agent::RunningAgent>,
    stop: impl std::future::Future<Output = i32>,
) -> (Result<WaitEnd>, bool) {
    let end = wait_for_review(client, run_id, json, limit, stop).await;
    let agent_stopped = agent.is_some() && !matches!(end, Ok(WaitEnd::Ended(..)));
    if let Some(agent) = agent {
        if agent_stopped && !json {
            eprintln!("→ stopping the coding agent");
        }
        agent.stop(agent_stop_reason(&end)).await;
    }
    (end, agent_stopped)
}

/// The error the server records when this command stops the coding agent.
fn agent_stop_reason(end: &Result<WaitEnd>) -> String {
    match end {
        Ok(WaitEnd::Ended(..)) => "The run ended.".to_string(),
        Ok(WaitEnd::TimedOut(_)) => {
            "`statecraft pr-review` stopped waiting, so it stopped the coding agent.".to_string()
        }
        Ok(WaitEnd::Stopped(..)) => "`statecraft pr-review` was stopped, so it stopped the coding agent.".to_string(),
        Err(e) => format!("`statecraft pr-review` could not read the run, so it stopped the coding agent: {e:#}"),
    }
}

/// The line that names the run. A review is one run for each pull request, so
/// a second review of the same change updates the first and keeps its id.
/// With no `--pr`, every review of the repository is the same change.
fn run_id_line(run_id: &str, reused: bool, pr: Option<u32>, repo: &str, head_sha: &str) -> String {
    if !reused {
        return format!("→ run id: {run_id}");
    }
    let commit = &head_sha[..head_sha.len().min(7)];
    match pr {
        Some(n) => format!("→ run id: {run_id}. This updates the earlier review of PR #{n}, now at commit {commit}."),
        None => format!(
            "→ run id: {run_id}. This updates the earlier review of {repo} with no pull request number, now at \
             commit {commit}. Pass --pr <number> to keep reviews of different changes apart."
        ),
    }
}

/// The manifest's path relative to the checkout, written with `/`, or `None`
/// when it is the checkout's own `statecraft.yaml` or does not exist. A
/// manifest outside the checkout is an error, because the build reads the
/// checkout only.
fn manifest_path_in_checkout(checkout: &Path, manifest: &Path) -> Result<Option<String>> {
    let Ok(manifest) = manifest.canonicalize() else {
        return Ok(None);
    };
    let checkout = checkout
        .canonicalize()
        .with_context(|| format!("reading {}", checkout.display()))?;
    let rel = manifest.strip_prefix(&checkout).map_err(|_| {
        anyhow::anyhow!(
            "{} is not inside the checkout {}. Pass a manifest from this checkout with --manifest.",
            manifest.display(),
            checkout.display()
        )
    })?;
    let rel = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/");
    Ok((rel != "statecraft.yaml").then_some(rel))
}

/// Run a git command in `dir` and return its trimmed output.
fn git(dir: &Path, args: &[&str]) -> Result<String> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .context("running git")?;
    if !out.status.success() {
        bail!(
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// `owner/name` from a repository address such as `https://github.com/acme/ui.git`.
fn repo_path_from_url(url: &str) -> Option<String> {
    let rest = url.trim().strip_prefix("https://")?;
    let (_, path) = rest.split_once('/')?;
    let path = path.trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    path.contains('/').then(|| path.to_string())
}

/// Each affected journey's name and editor address.
fn preview_links(row: &Value, site: &str, workspace_id: &str) -> Vec<(String, String)> {
    row.get("previewLinks")
        .and_then(Value::as_array)
        .map(|links| {
            links
                .iter()
                .filter_map(|l| {
                    let name = l.get("journeyName")?.as_str()?;
                    let project = l.get("projectId")?.as_str()?;
                    Some((name.to_string(), format!("{site}/w/{workspace_id}/p/{project}")))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The names of affected journeys the review did not render, because the
/// component-use check found more than it renders.
fn not_rendered_journeys(row: &Value) -> Vec<String> {
    row.get("notRenderedJourneys")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|j| j.get("name").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// The result in Markdown, with the same wording as the comment CI posts on
/// the pull request.
fn review_summary(
    status: &str,
    links: &[(String, String)],
    not_rendered: &[String],
    last_error: Option<&str>,
    ds_build_failed: bool,
    timeout_secs: Option<u64>,
    agent_stopped: bool,
) -> String {
    let mut body = String::new();
    match status {
        "done" if links.is_empty() => body.push_str(
            "**Statecraft preview** · this PR doesn't appear to touch any user journeys the survey agent recognised.\n",
        ),
        "done" => {
            let n = links.len();
            body.push_str(&format!(
                "**Statecraft preview** · {n} journey{} affected by this PR:\n\n",
                if n == 1 { "" } else { "s" }
            ));
            for (name, url) in links {
                body.push_str(&format!("- [{name}]({url})\n"));
            }
            if !not_rendered.is_empty() {
                body.push_str(&format!(
                    "\nAlso affected, but not rendered: {}. Statecraft renders at most 10 of the journeys \
                     that use a changed component.\n",
                    not_rendered.join(", "),
                ));
            }
        }
        "failed" => {
            if ds_build_failed {
                body.push_str("**Statecraft preview · design system build failed.**\n\n");
            } else {
                body.push_str("**Statecraft preview failed.**\n\n");
            }
            if let Some(e) = last_error.filter(|e| !e.is_empty()) {
                body.push_str(&format!("```\n{e}\n```\n"));
            }
        }
        "cancel_requested" => body.push_str("**Statecraft preview cancelled.**\n"),
        "timeout" if agent_stopped => body.push_str(&format!(
            "**Statecraft preview stopped** after {}s without a result. The coding agent was stopped, so the \
             review fails. Run the command again with a longer `--timeout`, or `--timeout 0` to wait with no limit.\n",
            timeout_secs.unwrap_or(0)
        )),
        "timeout" => body.push_str(&format!(
            "**Statecraft preview still running** after {}s. The review goes on in Statecraft. Open the \
             workspace in the editor to see the result.\n",
            timeout_secs.unwrap_or(0)
        )),
        "stopped" => body.push_str(
            "**Statecraft preview stopped.** The coding agent was stopped, so the review fails.\n",
        ),
        other => body.push_str(&format!("**Statecraft preview** ended with unexpected status: `{other}`.\n")),
    }
    body
}

/// An older server's `createLocal` has no `manifestPath` argument and refuses
/// the whole call. Say what to do in place of Backend's validator text.
fn explain_create_error(err: anyhow::Error, sent_manifest: bool) -> anyhow::Error {
    let text = format!("{err:#}");
    if sent_manifest && text.contains("manifestPath") && (text.contains("extra field") || text.contains("ArgumentValidationError")) {
        return anyhow::anyhow!(
            "This Statecraft server is too old for a statecraft.yaml outside the checkout's root folder. \
             Update the server, or run the review from a checkout with statecraft.yaml at its root."
        );
    }
    err
}

#[cfg(test)]
mod tests {
    #[test]
    fn an_older_server_that_refuses_the_manifest_path_says_to_update() {
        let refused = anyhow::anyhow!(
            "ArgumentValidationError: Object contains extra field `manifestPath` that is not in the validator."
        );
        let err = super::explain_create_error(refused, true);
        assert!(format!("{err}").starts_with("This Statecraft server is too old"), "{err}");
        // Any other error is passed on as it is.
        let other = super::explain_create_error(anyhow::anyhow!("Not authenticated"), true);
        assert_eq!(format!("{other}"), "Not authenticated");
        let unsent = super::explain_create_error(
            anyhow::anyhow!("ArgumentValidationError: extra field `manifestPath`"),
            false,
        );
        assert!(format!("{unsent}").starts_with("ArgumentValidationError"));
    }

    use super::*;

    #[test]
    fn repo_path_comes_from_the_manifest_address() {
        assert_eq!(repo_path_from_url("https://github.com/acme/ui").as_deref(), Some("acme/ui"));
        assert_eq!(repo_path_from_url("https://github.com/acme/ui.git/").as_deref(), Some("acme/ui"));
        assert_eq!(
            repo_path_from_url("https://gitlab.com/group/sub/project").as_deref(),
            Some("group/sub/project")
        );
        assert_eq!(repo_path_from_url("https://github.com/acme"), None);
        assert_eq!(repo_path_from_url("git@github.com:acme/ui.git"), None);
    }

    #[test]
    fn the_manifest_path_is_sent_relative_to_the_checkout() {
        let dir = tempfile::tempdir().unwrap();
        let checkout = dir.path().join("repo");
        std::fs::create_dir_all(checkout.join("packages/ui")).unwrap();
        std::fs::write(checkout.join("statecraft.yaml"), "").unwrap();
        std::fs::write(checkout.join("packages/ui/statecraft.yaml"), "").unwrap();
        std::fs::write(dir.path().join("outside.yaml"), "").unwrap();

        assert_eq!(
            manifest_path_in_checkout(&checkout, &checkout.join("packages/ui/statecraft.yaml")).unwrap(),
            Some("packages/ui/statecraft.yaml".to_string())
        );
        assert_eq!(manifest_path_in_checkout(&checkout, &checkout.join("statecraft.yaml")).unwrap(), None);
        assert_eq!(manifest_path_in_checkout(&checkout, &checkout.join("missing.yaml")).unwrap(), None);
        assert!(manifest_path_in_checkout(&checkout, &dir.path().join("outside.yaml")).is_err());
    }

    #[test]
    fn a_reused_run_says_it_updates_the_earlier_review() {
        assert_eq!(run_id_line("r1", false, None, "acme/web", "abcdef123456"), "→ run id: r1");
        let line = run_id_line("r1", true, None, "acme/web", "abcdef123456");
        assert!(line.contains("updates the earlier review of acme/web with no pull request number"), "{line}");
        assert!(line.contains("commit abcdef1."), "{line}");
        assert!(line.contains("--pr <number>"), "{line}");
        let line = run_id_line("r1", true, Some(42), "acme/web", "abcdef123456");
        assert!(line.contains("earlier review of PR #42, now at commit abcdef1."), "{line}");
    }

    #[test]
    fn preview_links_point_at_the_editor() {
        let row = json!({ "previewLinks": [{ "journeyName": "Checkout", "projectId": "p1" }] });
        assert_eq!(
            preview_links(&row, "https://editor.test", "w1"),
            vec![("Checkout".to_string(), "https://editor.test/w/w1/p/p1".to_string())]
        );
    }

    #[test]
    fn summary_lists_the_affected_journeys() {
        let links = vec![("Checkout".to_string(), "https://e/w/1/p/2".to_string())];
        let body = review_summary("done", &links, &[], None, false, Some(600), false);
        assert!(body.contains("1 journey affected by this PR"));
        assert!(body.contains("- [Checkout](https://e/w/1/p/2)"));
        assert!(!body.contains("not rendered"));
    }

    #[test]
    fn summary_lists_affected_journeys_that_were_not_rendered() {
        let links = vec![("Checkout".to_string(), "https://e/w/1/p/2".to_string())];
        let row = json!({ "notRenderedJourneys": [{ "slug": "a", "name": "Sign in" }, { "slug": "b", "name": "Settings" }] });
        let not_rendered = not_rendered_journeys(&row);
        assert_eq!(not_rendered, ["Sign in", "Settings"]);
        let body = review_summary("done", &links, &not_rendered, None, false, Some(600), false);
        assert!(
            body.contains("Also affected, but not rendered: Sign in, Settings."),
            "{body}"
        );
        assert!(not_rendered_journeys(&json!({})).is_empty());
    }

    #[test]
    fn summary_shows_the_error_when_the_review_fails() {
        let body = review_summary("failed", &[], &[], Some("boom"), true, Some(600), false);
        assert!(body.contains("design system build failed"));
        assert!(body.contains("```\nboom\n```"));
    }

    #[test]
    fn the_wait_has_no_limit_while_the_coding_agent_reviews() {
        assert_eq!(wait_limit(None, false), Some(Duration::from_secs(1800)));
        assert_eq!(wait_limit(None, true), None);
        assert_eq!(wait_limit(Some(60), true), Some(Duration::from_secs(60)));
        assert_eq!(wait_limit(Some(0), false), None);
    }

    #[test]
    fn a_timeout_says_whether_the_review_goes_on() {
        let body = review_summary("timeout", &[], &[], None, false, Some(60), true);
        assert!(body.contains("stopped** after 60s"), "{body}");
        assert!(body.contains("review fails"), "{body}");
        assert!(!body.contains("may still complete"), "{body}");
        let body = review_summary("timeout", &[], &[], None, false, Some(1800), false);
        assert!(body.contains("still running** after 1800s"), "{body}");
        assert!(body.contains("goes on in Statecraft"), "{body}");
        let body = review_summary("stopped", &[], &[], None, false, None, true);
        assert!(body.contains("coding agent was stopped"), "{body}");
    }

    /// The server answers every call, including `localStatus`, with a run
    /// that is still going.
    const RUNNING: &str = r#"{"status":"success","value":{"status":"surveying"}}"#;

    /// A coding agent that works until it is cancelled. The flag is set once
    /// it is cancelled.
    fn agent_until_cancelled(
        client: &statecraft_sync_core::backend_client::BackendHttpClient,
    ) -> (coding_agent::RunningAgent, std::sync::Arc<std::sync::atomic::AtomicBool>) {
        use std::sync::atomic::{AtomicBool, Ordering};
        let cancelled = std::sync::Arc::new(AtomicBool::new(false));
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let tx = std::sync::Mutex::new(Some(tx));
        let flag = cancelled.clone();
        let agent = coding_agent::watch_agent(
            client,
            "run-1",
            move || {
                flag.store(true, Ordering::SeqCst);
                if let Some(tx) = statecraft_sync_core::locks::lock_recover(&tx).take() {
                    let _ = tx.send(());
                }
            },
            async move {
                let _ = rx.await;
                coding_agent::tests::snapshot("cancelled", "Cancelled.")
            },
        );
        (agent, cancelled)
    }

    fn reported_errors(seen: &std::sync::Mutex<Vec<String>>) -> Vec<String> {
        statecraft_sync_core::locks::lock_recover(seen)
            .iter()
            .filter_map(|b| serde_json::from_str::<Value>(b).ok())
            .filter(|b| b["path"] == "localAgentTasks:reportAgentStopped")
            .map(|b| b["args"][0]["error"].as_str().unwrap_or_default().to_string())
            .collect()
    }

    #[tokio::test]
    async fn a_timeout_stops_the_coding_agent_and_tells_the_server() {
        let (url, seen) = coding_agent::tests::recording_server(RUNNING).await;
        let client = statecraft_sync_core::backend_client::BackendHttpClient::new(url).with_token("jwt");
        let (agent, cancelled) = agent_until_cancelled(&client);
        let (end, agent_stopped) = tokio::time::timeout(
            Duration::from_secs(20),
            wait_then_stop_agent(&client, "run-1", true, Some(Duration::from_millis(10)), Some(agent), std::future::pending()),
        )
        .await
        .expect("the wait did not end");
        assert!(matches!(end, Ok(WaitEnd::TimedOut(_))));
        assert!(agent_stopped);
        assert!(cancelled.load(std::sync::atomic::Ordering::SeqCst), "the agent must be cancelled");
        let errors = reported_errors(&seen);
        assert_eq!(errors.len(), 1, "{errors:?}");
        assert!(errors[0].contains("stopped waiting"), "{errors:?}");
    }

    #[tokio::test]
    async fn ctrl_c_stops_the_coding_agent_and_tells_the_server() {
        let (url, seen) = coding_agent::tests::recording_server(RUNNING).await;
        let client = statecraft_sync_core::backend_client::BackendHttpClient::new(url).with_token("jwt");
        let (agent, cancelled) = agent_until_cancelled(&client);
        let (end, agent_stopped) = tokio::time::timeout(
            Duration::from_secs(20),
            wait_then_stop_agent(&client, "run-1", true, None, Some(agent), async { 130 }),
        )
        .await
        .expect("the wait did not end");
        assert!(matches!(end, Ok(WaitEnd::Stopped(_, 130))));
        assert!(agent_stopped);
        assert!(cancelled.load(std::sync::atomic::Ordering::SeqCst), "the agent must be cancelled");
        let errors = reported_errors(&seen);
        assert_eq!(errors.len(), 1, "{errors:?}");
        assert!(errors[0].contains("was stopped"), "{errors:?}");
    }
}
