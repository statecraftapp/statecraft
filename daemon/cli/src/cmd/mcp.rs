
use anyhow::Result;
use statecraft_sync_core::backend_client::BackendHttpClient;

use super::*;
use crate::cli::*;
use crate::{ensure_cli_session, mcp_local};

pub(crate) fn cmd_mcp_status(json: bool) -> Result<()> {
    let status = statecraft_sync_core::mcp_config::status(None)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&status)?);
        return Ok(());
    }
    println!("MCP server command: {} mcp", status.command);
    for c in &status.clients {
        let state = if c.installed {
            "connected"
        } else if c.detected {
            "detected (not configured)"
        } else {
            "not detected"
        };
        println!("  {:<16} {:<27} {}", c.label, state, c.config_path);
    }
    Ok(())
}

pub(crate) fn cmd_mcp_install(client: Option<&str>, json: bool) -> Result<()> {
    let status = statecraft_sync_core::mcp_config::install(client, None)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&status)?);
        return Ok(());
    }
    println!("Configured `{} mcp`:", status.command);
    for c in status.clients.iter().filter(|c| c.installed) {
        println!("  {:<16} {}", c.label, c.config_path);
    }
    Ok(())
}

pub(crate) async fn resolve_mcp_client() -> Result<BackendHttpClient> {
    ensure_cli_session(&Cmd::Mcp { command: None }).await;
    signed_in_client()
}

/// `statecraft mcp`: hybrid newline-delimited JSON-RPC server on stdin and
/// stdout (the MCP stdio transport). Local design-system inspection, bundling,
/// headless component rendering, and live publishing run in-process on this
/// machine; project and state tools forward to the active deployment's
/// `mcp:rpc` action. Logs go to stderr, since stdout belongs to the protocol.
pub(crate) async fn cmd_mcp() -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();
    // Started for a code handoff on a copy of the user's folder: only the
    // tools that cannot run repository code are listed or run.
    let handoff_copy = mcp_local::started_for_handoff_copy();
    while let Some(line) = lines.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let message: serde_json::Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => {
                let reply = serde_json::json!({
                    "jsonrpc": "2.0", "id": null,
                    "error": { "code": -32700, "message": "Parse error" },
                });
                stdout.write_all(format!("{reply}\n").as_bytes()).await?;
                stdout.flush().await?;
                continue;
            }
        };
        let id = message.get("id").cloned();
        let method = message
            .get("method")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");

        if method == "tools/call" {
            let name = message
                .get("params")
                .and_then(|p| p.get("name"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if let Some(refused) = mcp_local::refuse_tool_call(name, handoff_copy) {
                if let Some(id) = id {
                    let reply = serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": refused });
                    stdout.write_all(format!("{reply}\n").as_bytes()).await?;
                    stdout.flush().await?;
                }
                continue;
            }
        }

        // Local repository design-system tools execute directly on this machine.
        if method == "tools/call" {
            if let Some(tool_name) = message
                .get("params")
                .and_then(|p| p.get("name"))
                .and_then(serde_json::Value::as_str)
                .filter(|n| mcp_local::is_local_tool(n))
            {
                let empty_obj = serde_json::json!({});
                let args = message
                    .get("params")
                    .and_then(|p| p.get("arguments"))
                    .unwrap_or(&empty_obj);
                let result = mcp_local::call_local_tool(
                    tool_name,
                    args,
                    resolve_mcp_client(),
                    signal_running_sync_daemon,
                )
                .await;
                if let Some(id) = id {
                    let reply = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": result,
                    });
                    stdout.write_all(format!("{reply}\n").as_bytes()).await?;
                    stdout.flush().await?;
                }
                continue;
            }
        }

        let remote_result = match resolve_mcp_client().await {
            Ok(client) => {
                client
                    .action("mcp:rpc", serde_json::json!({ "message": message }))
                    .await
            }
            Err(err) => Err(err),
        };

        let reply = match remote_result {
            Ok(v) if v.is_null() => None,
            // Backend numbers are doubles, so an id of 1 comes back as 1.0.
            // Echo the caller's own id, which is what JSON-RPC requires.
            Ok(mut v) => {
                if let (Some(obj), Some(id)) = (v.as_object_mut(), id.clone()) {
                    obj.insert("id".into(), id);
                }
                let v = match method {
                    // The import instructions name tools a handoff on a copy refuses.
                    "initialize" if handoff_copy => v,
                    "initialize" => mcp_local::augment_initialize_reply(v),
                    "tools/list" => {
                        mcp_local::filter_tools_list_reply(mcp_local::augment_tools_list_reply(v), handoff_copy)
                    }
                    _ => v,
                };
                Some(v)
            }
            Err(err) => match method {
                // Keep the MCP stdio server alive even when an IDE spawns it
                // before `Statecraft.app`, `statecraft local start`, or
                // `statecraft login` has established a session.
                "initialize" => {
                    id.map(|id| mcp_local::local_initialize_reply(id, message.get("params")))
                }
                "tools/list" => id.map(|id| {
                    let reply = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "tools": mcp_local::local_tool_definitions() },
                    });
                    mcp_local::filter_tools_list_reply(reply, handoff_copy)
                }),
                "ping" => id.map(|id| {
                    serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {},
                    })
                }),
                _ => {
                    if id.is_some() {
                        eprintln!("statecraft mcp: {err:#}");
                    }
                    // A notification has no id and gets no reply, even on failure.
                    id.map(|id| {
                        serde_json::json!({
                            "jsonrpc": "2.0", "id": id,
                            "error": { "code": -32603, "message": format!("{err:#}") },
                        })
                    })
                }
            },
        };
        if let Some(reply) = reply {
            stdout.write_all(format!("{reply}\n").as_bytes()).await?;
            stdout.flush().await?;
        }
    }
    Ok(())
}

