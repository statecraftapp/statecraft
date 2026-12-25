use std::path::Path;

use anyhow::Result;

use super::*;

pub(crate) async fn cmd_list_workspaces(json: bool) -> Result<()> {
    let client = signed_in_client()?;
    let workspaces = client.list_my_workspaces().await?;
    if json {
        let rows: Vec<serde_json::Value> = workspaces
            .iter()
            .map(|w| {
                serde_json::json!({ "id": w.id, "slug": w.slug, "name": w.name, "role": w.role })
            })
            .collect();
        println!("{}", serde_json::Value::Array(rows));
        return Ok(());
    }
    if workspaces.is_empty() {
        println!("{NO_WORKSPACE_MESSAGE}");
        return Ok(());
    }
    println!("{:<28} {:<20} {}", "ID", "SLUG", "NAME");
    for w in workspaces {
        println!("{:<28} {:<20} {} ({})", w.id, w.slug, w.name, w.role);
    }
    Ok(())
}

pub(crate) async fn cmd_workspace_create(name: String) -> Result<()> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }
    let client = signed_in_client()?;
    let workspace_id = client.create_workspace(trimmed).await?;
    // Re-read to surface the auto-generated slug to the caller.
    let workspaces = client.list_my_workspaces().await.unwrap_or_default();
    let row = workspaces.iter().find(|w| w.id == workspace_id);
    match row {
        Some(w) => println!(
            "Created workspace '{}' (slug: {}, id: {}).",
            w.name, w.slug, w.id
        ),
        None => println!("Created workspace '{trimmed}' (id: {workspace_id})."),
    }
    Ok(())
}

pub(crate) async fn cmd_workspace_rename(workspace_ref: &str, new_name: &str) -> Result<()> {
    let trimmed = new_name.trim();
    if trimmed.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;
    client.rename_workspace(&ws.id, trimmed).await?;
    println!("Renamed workspace '{}' → '{}'.", ws.name, trimmed);
    Ok(())
}

pub(crate) async fn cmd_workspace_rm(workspace_ref: &str, yes: bool) -> Result<()> {
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;

    let projects = client
        .list_accessible_projects()
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|p| p.workspace_id == ws.id)
        .count();

    let prompt = format!(
        "Delete workspace '{}' (slug: {})? This will permanently remove {} project(s), \
         all design systems, snapshots, comments, and members. Cannot be undone.",
        ws.name, ws.slug, projects
    );
    if !confirm_destructive(&prompt, yes)? {
        println!("Aborted. Workspace not deleted.");
        std::process::exit(1);
    }

    client.remove_workspace(&ws.id).await?;
    println!("Deleted workspace '{}' (slug: {}).", ws.name, ws.slug);
    if let Some(root) = statecraft_sync_core::settings::load_sync_folder() {
        let folder = statecraft_sync_core::folder_links::find_workspace_folder(&root, &ws.id, &ws.slug);
        if folder.is_dir() {
            println!("{}", workspace_rm_folder_note(&folder));
        }
    }
    Ok(())
}

/// What `workspace rm` says about the workspace's folder. Sync does not delete
/// it.
pub(crate) fn workspace_rm_folder_note(folder: &Path) -> String {
    format!(
        "Its folder stays on this computer, with its files: {}. Sync no longer updates it. \
         You can delete it.",
        folder.display()
    )
}

