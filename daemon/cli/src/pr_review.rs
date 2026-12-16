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

use statecraft_sync_core::convex_client::ConvexHttpClient;
use statecraft_sync_core::local_agent_run::{
    self, LocalAgentRunState, LocalAgentTaskKind, LocalAgentTaskOptions, StartAgentImportSpec,
};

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
    pub timeout: u64,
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
    let (workspace_id, _) = crate::resolve_workspace_with_slug(&client, args.workspace.as_deref()).await?;

    let key = client.query("agentKeys:getAnthropicKeyInfo", json!({})).await?;
    let has_key = key.get("hasKey").and_then(Value::as_bool).unwrap_or(false)
        || key.get("platformKeyConfigured").and_then(Value::as_bool).unwrap_or(false);
    let agent = if has_key { None } else { Some(pick_agent(args.agent.as_deref())?) };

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

    if let Some((client_id, label)) = agent {
        if !args.json {
            eprintln!("→ {label} carries out the review, because Statecraft has no Anthropic key");
        }
        start_agent(&client, &run_id, client_id).await?;
    }

    let deadline = (args.timeout > 0).then(|| Instant::now() + Duration::from_secs(args.timeout));
    let mut last_phase = String::new();
    let (status, row) = loop {
        let row = client.query("prReviewRuns:localStatus", json!({ "runId": run_id })).await?;
        let status = row.get("status").and_then(Value::as_str).unwrap_or("").to_string();
        let phase = row.get("currentPhase").and_then(Value::as_str).unwrap_or("").to_string();
        if !args.json && !phase.is_empty() && phase != last_phase {
            eprintln!("[{status}] phase: {phase}");
            last_phase = phase;
        }
        if matches!(status.as_str(), "done" | "failed" | "cancel_requested") {
            break (status, row);
        }
        if deadline.is_some_and(|d| Instant::now() >= d) {
            break ("timeout".to_string(), row);
        }
        tokio::time::sleep(POLL_EVERY).await;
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
                args.timeout,
            )
        );
    }
    if status != "done" {
        std::process::exit(1);
    }
    Ok(())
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

/// The coding agent to use: the one named by `--agent`, or the first one
/// Statecraft can run on this computer. Returns its id and name.
fn pick_agent(wanted: Option<&str>) -> Result<(String, String)> {
    let status = statecraft_sync_core::mcp_config::status(None)?;
    let runnable: Vec<_> = status.clients.into_iter().filter(|c| c.can_run_in_app).collect();
    let picked = match wanted {
        Some(id) => runnable.into_iter().find(|c| c.id == id),
        None => runnable.into_iter().next(),
    };
    match picked {
        Some(c) => Ok((c.id, c.label)),
        None if wanted.is_some() => bail!(
            "Statecraft cannot run `{}` on this computer. Install it, or leave out --agent.",
            wanted.unwrap_or_default()
        ),
        None => bail!(
            "Statecraft has no Anthropic key, and this computer has no coding agent that Statecraft \
             can run. Add a key under Account, or install Claude Code or Codex."
        ),
    }
}

/// Start the coding agent on the run. When it stops, the run is told, so the
/// worker fails it with the agent's reason rather than waiting.
async fn start_agent(client: &ConvexHttpClient, run_id: &str, client_id: String) -> Result<()> {
    let task = LocalAgentTaskOptions {
        kind: LocalAgentTaskKind::PrReview,
        statecraft_run_id: Some(run_id.to_string()),
        ..LocalAgentTaskOptions::default()
    };
    let (handle, fut) = local_agent_run::start(StartAgentImportSpec {
        run_id: None,
        client_id,
        folder: None,
        workspace_ref: None,
        task,
        statecraft_bin: None,
        on_update: None,
        own_process_group: false,
        confirm_write_back: None,
    })?;
    let client = client.clone();
    let run_id = run_id.to_string();
    tokio::spawn(async move {
        let _keep_handle = handle;
        let snap = fut.await;
        let error = match snap.state {
            LocalAgentRunState::Succeeded | LocalAgentRunState::LaunchedExternal => None,
            _ => Some(snap.error.unwrap_or(snap.headline)),
        };
        let mut args = json!({ "runId": run_id });
        if let Some(e) = error {
            args["error"] = json!(e);
        }
        let _ = client.mutation("localAgentTasks:reportAgentStopped", args).await;
    });
    Ok(())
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
    timeout_secs: u64,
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
        "timeout" => body.push_str(&format!(
            "**Statecraft preview still running** after {timeout_secs}s. The agent may still complete; check the workspace's PR Reviews surface for the latest status.\n"
        )),
        other => body.push_str(&format!("**Statecraft preview** ended with unexpected status: `{other}`.\n")),
    }
    body
}

/// An older server's `createLocal` has no `manifestPath` argument and refuses
/// the whole call. Say what to do in place of Convex's validator text.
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
        let body = review_summary("done", &links, &[], None, false, 600);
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
        let body = review_summary("done", &links, &not_rendered, None, false, 600);
        assert!(
            body.contains("Also affected, but not rendered: Sign in, Settings."),
            "{body}"
        );
        assert!(not_rendered_journeys(&json!({})).is_empty());
    }

    #[test]
    fn summary_shows_the_error_when_the_review_fails() {
        let body = review_summary("failed", &[], &[], Some("boom"), true, 600);
        assert!(body.contains("design system build failed"));
        assert!(body.contains("```\nboom\n```"));
    }
}
