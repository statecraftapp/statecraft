//! The user's coding agent, for runs that need a model when Statecraft has no
//! Anthropic key. `pr-review`, `export` and `propose` share this code, so they
//! check for a key, choose an agent and start it in the same way.

use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{bail, Result};
use serde_json::{json, Value};

use statecraft_sync_core::backend_client::BackendHttpClient;
use statecraft_sync_core::locks::lock_recover;
use statecraft_sync_core::local_agent_run::{
    self, LocalAgentRunSnapshot, LocalAgentRunState, LocalAgentTaskKind, LocalAgentTaskOptions, StartAgentImportSpec,
};
use statecraft_sync_core::mcp_config::McpClientStatus;

/// The agents `--agent` accepts, for help text and error messages.
pub const AGENT_IDS: &str = "`claude-code` or `codex`";

/// True when Statecraft has an Anthropic key: the user's own, or the server's.
pub async fn has_anthropic_key(client: &BackendHttpClient) -> Result<bool> {
    let key = client.query("agentKeys:getAnthropicKeyInfo", json!({})).await?;
    Ok(key.get("hasKey").and_then(Value::as_bool).unwrap_or(false)
        || key.get("platformKeyConfigured").and_then(Value::as_bool).unwrap_or(false))
}

/// The coding agent a run needs: none when Statecraft has an Anthropic key,
/// otherwise the one `pick` chooses. Returns the agent's ID and name.
pub async fn agent_for_run(
    client: &BackendHttpClient,
    wanted: Option<&str>,
    pick: impl FnOnce(Option<&str>) -> Result<(String, String)>,
) -> Result<Option<(String, String)>> {
    if has_anthropic_key(client).await? {
        return Ok(None);
    }
    pick(wanted).map(Some)
}

/// The coding agent to use. Returns its ID and name.
///
/// - With `--agent`, that agent, which must be installed.
/// - Without it, the only supported agent installed on this computer.
/// - With more than 1 installed, it fails and asks for `--agent`. It never
///   prompts, so scripts and other programs get the same answer.
pub fn pick_agent(wanted: Option<&str>) -> Result<(String, String)> {
    let status = statecraft_sync_core::mcp_config::status(None)?;
    choose_agent(status.clients, wanted)
}

/// The rule behind [`pick_agent`], apart from reading this computer.
fn choose_agent(clients: Vec<McpClientStatus>, wanted: Option<&str>) -> Result<(String, String)> {
    let runnable: Vec<McpClientStatus> = clients.into_iter().filter(|c| c.can_run_in_app).collect();
    if let Some(id) = wanted.map(str::trim) {
        return match runnable.into_iter().find(|c| c.id == id) {
            Some(c) => Ok((c.id, c.label)),
            None => bail!(
                "`{id}` is not installed on this computer, or Statecraft cannot run it. \
                 Use {AGENT_IDS}, and install it first."
            ),
        };
    }
    match runnable.as_slice() {
        [] => bail!(
            "Statecraft has no LLM provider configured, and this computer has no coding agent that \
             Statecraft can run. Add a provider under Account → Integrations, or install Claude Code or Codex."
        ),
        [only] => Ok((only.id.clone(), only.label.clone())),
        many => {
            let names: Vec<String> =
                many.iter().map(|c| format!("`{}` ({})", c.id, c.label)).collect();
            bail!(
                "This computer has {} coding agents: {}. Say which one to use with `--agent`.",
                many.len(),
                names.join(", ")
            )
        }
    }
}

/// Start the coding agent on the run. When it stops, the run is told, so the
/// worker fails it with the agent's reason rather than waiting.
///
/// The agent runs inside this process, so the command must keep running until
/// the run ends, or call [`RunningAgent::stop`] before it exits.
pub fn start_agent(
    client: &BackendHttpClient,
    run_id: &str,
    client_id: String,
    kind: LocalAgentTaskKind,
) -> Result<RunningAgent> {
    let task = LocalAgentTaskOptions {
        kind,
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
    let handle = Arc::new(handle);
    let keep = handle.clone();
    Ok(watch_agent(client, run_id, move || handle.cancel(), async move {
        let _keep_handle = keep;
        fut.await
    }))
}

/// The coding agent working on a run, started by [`start_agent`].
pub struct RunningAgent {
    cancel: Box<dyn Fn() + Send + Sync>,
    /// The error to report in place of the agent's own, once this process
    /// stops the agent.
    reason: Arc<Mutex<Option<String>>>,
    reported: tokio::task::JoinHandle<()>,
}

impl RunningAgent {
    /// Stop the agent and tell the server it stopped, with `reason` as the
    /// error. Waits for both, up to 15 seconds, so the command can exit after.
    /// Does nothing more when the agent has already stopped and been reported.
    pub async fn stop(self, reason: String) {
        if !self.reported.is_finished() {
            *lock_recover(&self.reason) = Some(reason);
            (self.cancel)();
        }
        let _ = tokio::time::timeout(Duration::from_secs(15), self.reported).await;
    }
}

/// Wait for the agent's run `fut` to end, then tell the server it stopped.
pub(crate) fn watch_agent(
    client: &BackendHttpClient,
    run_id: &str,
    cancel: impl Fn() + Send + Sync + 'static,
    fut: impl Future<Output = LocalAgentRunSnapshot> + Send + 'static,
) -> RunningAgent {
    let client = client.clone();
    let run_id = run_id.to_string();
    let reason = Arc::new(Mutex::new(None::<String>));
    let stop_reason = reason.clone();
    let reported = tokio::spawn(async move {
        let snap = fut.await;
        let stopped_here = lock_recover(&stop_reason).take();
        let error = match (stopped_here, snap.state) {
            (Some(reason), _) => Some(reason),
            (None, LocalAgentRunState::Succeeded | LocalAgentRunState::LaunchedExternal) => None,
            (None, _) => Some(snap.error.unwrap_or(snap.headline)),
        };
        let mut args = json!({ "runId": run_id });
        if let Some(e) = error {
            args["error"] = json!(e);
        }
        let _ = client.mutation("localAgentTasks:reportAgentStopped", args).await;
    });
    RunningAgent { cancel: Box::new(cancel), reason, reported }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn agent(id: &str, label: &str, can_run: bool) -> McpClientStatus {
        McpClientStatus {
            id: id.into(),
            label: label.into(),
            config_path: String::new(),
            detected: true,
            installed: true,
            configured_command: None,
            can_run_in_app: can_run,
            can_open_app: false,
        }
    }

    /// `pr-review`, `export` and `propose` all use this rule: the agent named
    /// by `--agent`, or else the only one installed. With 2 installed and no
    /// `--agent`, nothing is chosen.
    #[test]
    fn the_named_agent_wins_and_otherwise_the_only_installed_one() {
        let both = || {
            vec![
                agent("cursor", "Cursor", false),
                agent("claude-code", "Claude Code", true),
                agent("codex", "Codex", true),
            ]
        };
        let err = choose_agent(both(), None).unwrap_err().to_string();
        assert!(err.contains("2 coding agents"), "{err}");
        assert!(err.contains("`claude-code` (Claude Code), `codex` (Codex)"), "{err}");
        assert!(err.contains("`--agent`"), "{err}");
        assert_eq!(
            choose_agent(both(), Some("codex")).unwrap(),
            ("codex".to_string(), "Codex".to_string())
        );
        let err = choose_agent(both(), Some("cursor")).unwrap_err().to_string();
        assert!(err.contains("`cursor` is not installed"), "{err}");

        let one = || vec![agent("claude-code", "Claude Code", false), agent("codex", "Codex", true)];
        assert_eq!(choose_agent(one(), None).unwrap().0, "codex");
        let err = choose_agent(one(), Some("claude-code")).unwrap_err().to_string();
        assert!(err.contains("`claude-code` is not installed"), "{err}");

        let err = choose_agent(vec![agent("codex", "Codex", false)], None).unwrap_err().to_string();
        assert!(err.contains("no coding agent"), "{err}");
        assert!(err.contains("Claude Code or Codex"), "{err}");
    }

    /// A server on loopback that answers every request with `body`.
    async fn json_server(body: &'static str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let res = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
                     Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len(),
                );
                let _ = sock.write_all(res.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        format!("http://{addr}")
    }

    /// A server on loopback that answers every request with `body` and keeps
    /// each request's body.
    pub(crate) async fn recording_server(body: &'static str) -> (String, Arc<Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let seen = Arc::new(Mutex::new(Vec::new()));
        let kept = seen.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut req = Vec::new();
                let mut buf = [0u8; 4096];
                loop {
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    req.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&req).to_string();
                    if let Some(end) = text.find("\r\n\r\n") {
                        let len = text[..end]
                            .lines()
                            .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().to_string()))
                            .and_then(|v| v.parse::<usize>().ok())
                            .unwrap_or(0);
                        if req.len() >= end + 4 + len {
                            lock_recover(&kept).push(text[end + 4..].to_string());
                            break;
                        }
                    }
                }
                let res = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
                     Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len(),
                );
                let _ = sock.write_all(res.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        (format!("http://{addr}"), seen)
    }

    pub(crate) fn snapshot(state: &str, headline: &str) -> LocalAgentRunSnapshot {
        serde_json::from_value(json!({
            "runId": "local-1", "clientId": "claude-code", "clientLabel": "Claude Code",
            "folder": "", "repoName": "", "startedAtMs": 0.0, "updatedAtMs": 0.0,
            "state": state, "phase": "survey", "headline": headline, "activities": [],
        }))
        .unwrap()
    }

    /// `export` and `propose` stop the agent before they exit on a timeout or
    /// Ctrl-C. The agent must stop, and the server must hear why, or the run
    /// waits for an agent that is no longer there.
    #[tokio::test]
    async fn stopping_the_agent_stops_it_and_tells_the_server_why() {
        let (url, seen) = recording_server(r#"{"status":"success","value":null}"#).await;
        let client = BackendHttpClient::new(url).with_token("jwt");
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let tx = Mutex::new(Some(tx));
        let agent = watch_agent(
            &client,
            "run-1",
            move || {
                if let Some(tx) = lock_recover(&tx).take() {
                    let _ = tx.send(());
                }
            },
            async move {
                // The agent works until it is cancelled.
                let _ = rx.await;
                snapshot("cancelled", "Cancelled.")
            },
        );
        tokio::time::timeout(Duration::from_secs(10), agent.stop("Stopped after 60 seconds.".to_string()))
            .await
            .expect("the agent did not stop");
        let seen = lock_recover(&seen);
        assert_eq!(seen.len(), 1, "{seen:?}");
        let body: Value = serde_json::from_str(&seen[0]).unwrap();
        assert_eq!(body["path"], "localAgentTasks:reportAgentStopped", "{body}");
        assert_eq!(body["args"][0]["runId"], "run-1", "{body}");
        assert_eq!(body["args"][0]["error"], "Stopped after 60 seconds.", "{body}");
    }

    /// An agent that ends by itself reports its own result, with no error
    /// when it succeeded.
    #[tokio::test]
    async fn an_agent_that_finishes_reports_no_error() {
        let (url, seen) = recording_server(r#"{"status":"success","value":null}"#).await;
        let client = BackendHttpClient::new(url).with_token("jwt");
        let agent = watch_agent(&client, "run-1", || {}, async { snapshot("succeeded", "Done.") });
        tokio::time::sleep(Duration::from_millis(200)).await;
        agent.stop("not used".to_string()).await;
        let seen = lock_recover(&seen);
        assert_eq!(seen.len(), 1, "{seen:?}");
        let body: Value = serde_json::from_str(&seen[0]).unwrap();
        assert!(body["args"][0].get("error").is_none(), "{body}");
    }

    #[tokio::test]
    async fn an_agent_is_chosen_only_when_there_is_no_key() {
        let pick = |wanted: Option<&str>| Ok((wanted.unwrap_or("claude-code").to_string(), "Claude Code".to_string()));

        let no_key = BackendHttpClient::new(
            json_server(r#"{"status":"success","value":{"hasKey":false,"platformKeyConfigured":false}}"#).await,
        )
        .with_token("jwt");
        assert_eq!(
            agent_for_run(&no_key, None, pick).await.unwrap(),
            Some(("claude-code".to_string(), "Claude Code".to_string()))
        );

        let own_key =
            BackendHttpClient::new(json_server(r#"{"status":"success","value":{"hasKey":true}}"#).await)
                .with_token("jwt");
        let never = |_: Option<&str>| -> Result<(String, String)> { panic!("no agent is needed with a key") };
        assert_eq!(agent_for_run(&own_key, Some("codex"), never).await.unwrap(), None);

        let server_key = BackendHttpClient::new(
            json_server(r#"{"status":"success","value":{"hasKey":false,"platformKeyConfigured":true}}"#).await,
        )
        .with_token("jwt");
        assert_eq!(agent_for_run(&server_key, None, never).await.unwrap(), None);
    }
}
