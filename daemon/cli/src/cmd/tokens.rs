
use anyhow::{Context, Result};
use statecraft_sync_core::backend_client::BackendHttpClient;

use super::*;

/// Printed by `tokens create` in Local mode. The token works, but only on
/// this computer, because Local mode's server listens on loopback.
pub(crate) const LOCAL_MODE_TOKEN_NOTE: &str = "Statecraft on this computer can only be reached from this computer. \
     CI on another machine cannot use this token.";

/// The note `tokens create` prints when the server runs in Local mode.
pub(crate) async fn local_mode_token_note(client: &BackendHttpClient) -> Result<Option<&'static str>> {
    Ok(client
        .local_single_user()
        .await?
        .then_some(LOCAL_MODE_TOKEN_NOTE))
}

pub(crate) async fn cmd_tokens_create(
    workspace_ref: &str,
    name: &str,
    scopes: &[String],
) -> Result<()> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }
    // De-dupe scopes client-side so `--scope bundle:publish --scope bundle:publish`
    // doesn't trip the server-side "no duplicates" guard. Clap already
    // restricted to the allowed value set via `value_parser`.
    let mut deduped: Vec<String> = Vec::new();
    for s in scopes {
        if !deduped.iter().any(|x| x == s) {
            deduped.push(s.clone());
        }
    }
    // `None` lets the server default to `['bundle:publish']` (back-compat
    // for existing CI scripts that pre-date the PR-review feature).
    let scopes_arg: Option<&[String]> = if deduped.is_empty() {
        None
    } else {
        Some(&deduped)
    };
    let client = signed_in_client()?;
    if let Some(note) = local_mode_token_note(&client).await? {
        eprintln!("{note}");
    }
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;
    let created = client
        .create_workspace_api_token(&ws.id, trimmed, scopes_arg, None)
        .await
        .context("workspaceApiTokens:create")?;
    let effective_scopes = if deduped.is_empty() {
        vec!["bundle:publish".to_string()]
    } else {
        deduped
    };
    println!();
    println!(
        "API token created for workspace '{}' ({}).",
        ws.name, ws.slug
    );
    println!("Scopes: {}", effective_scopes.join(", "));
    println!("Save this token NOW — it can't be shown again:");
    println!();
    println!("  {}", created.token);
    println!();
    println!("Token id: {}", created.token_id);
    let env_hint = if effective_scopes.iter().any(|s| s == "pr-review:run")
        && !effective_scopes.iter().any(|s| s == "bundle:publish")
    {
        "STATECRAFT_PR_REVIEW_TOKEN"
    } else {
        "STATECRAFT_TOKEN"
    };
    println!("Suggested env var: {}", env_hint);
    Ok(())
}

pub(crate) async fn cmd_tokens_list(workspace_ref: &str, json: bool) -> Result<()> {
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;
    let rows = client
        .list_workspace_api_tokens(&ws.id)
        .await
        .context("workspaceApiTokens:list")?;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0);
    if json {
        let out: Vec<serde_json::Value> = rows
            .iter()
            .map(|r| {
                serde_json::json!({
                    "id": r.id,
                    "name": r.name,
                    "scopes": r.scopes,
                    "lastUsedAt": r.last_used_at,
                    "expiresAt": r.expires_at,
                    "revokedAt": r.revoked_at,
                    "status": token_status(r.revoked_at, r.expires_at, now_ms),
                })
            })
            .collect();
        println!("{}", serde_json::Value::Array(out));
        return Ok(());
    }
    if rows.is_empty() {
        println!(
            "No API tokens for workspace '{}'. Create one with `statecraft tokens create --workspace {} --name <label>`.",
            ws.name, ws.slug
        );
        return Ok(());
    }
    println!(
        "{:<32} {:<24} {:<32} {:<20} STATUS",
        "ID", "NAME", "SCOPES", "LAST USED",
    );
    for r in rows {
        let status = if let Some(rev) = r.revoked_at {
            format!("revoked ({})", relative_time(rev, now_ms))
        } else if r.expires_at.map(|e| e < now_ms).unwrap_or(false) {
            "expired".to_string()
        } else {
            "active".to_string()
        };
        let last_used = match r.last_used_at {
            Some(ts) => relative_time(ts, now_ms),
            None => "never".to_string(),
        };
        let scopes = if r.scopes.is_empty() {
            "(none)".to_string()
        } else {
            r.scopes.join(",")
        };
        println!(
            "{:<32} {:<24} {:<32} {:<20} {}",
            r.id, r.name, scopes, last_used, status
        );
    }
    Ok(())
}

/// A token's state for `tokens list --json`: `revoked`, `expired` or `active`.
pub(crate) fn token_status(revoked_at: Option<f64>, expires_at: Option<f64>, now_ms: f64) -> &'static str {
    if revoked_at.is_some() {
        "revoked"
    } else if expires_at.map(|e| e < now_ms).unwrap_or(false) {
        "expired"
    } else {
        "active"
    }
}

pub(crate) async fn cmd_tokens_revoke(workspace_ref: &str, token_ref: &str, yes: bool) -> Result<()> {
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;
    let rows = client.list_workspace_api_tokens(&ws.id).await?;
    let row = rows
        .iter()
        .find(|r| r.id == token_ref || r.name == token_ref)
        .ok_or_else(|| {
            let names = rows
                .iter()
                .filter(|r| r.revoked_at.is_none())
                .map(|r| r.name.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            if names.is_empty() {
                anyhow::anyhow!("No matching token. Workspace '{}' has no active tokens.", ws.slug)
            } else {
                anyhow::anyhow!(
                    "Token '{token_ref}' not found in workspace '{}'. Active: {names}",
                    ws.slug
                )
            }
        })?;
    if row.revoked_at.is_some() {
        println!("Token '{}' is already revoked.", row.name);
        return Ok(());
    }
    if !confirm_destructive(
        &format!("Revoke token '{}' in workspace '{}'?", row.name, ws.slug),
        yes,
    )? {
        println!("Aborted.");
        return Ok(());
    }
    client.revoke_workspace_api_token(&row.id).await?;
    println!("Revoked token '{}'.", row.name);
    Ok(())
}

