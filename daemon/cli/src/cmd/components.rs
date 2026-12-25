use std::path::{Path, PathBuf};

use anyhow::{bail, Result};
use statecraft_sync_core::backend_client::{
    ComponentEditRow, DesignSystemRow, PreviewStatus,
};
use statecraft_sync_core::live_source::registry;

use super::*;

/// Long help for `statecraft component`. [`with_team_help`] adds a sentence
/// on a team server.
pub(crate) const COMPONENT_HELP: &str = "\
Change a design system's components by drawing them on the canvas.

A pending edit is a project for 1 component. Its states show how the component
should look, which can differ from its code. Live is the design system as last
published from its code.

1. Run `component edit <design-system> <component>`. It makes the project and
   prints its folder. The folder holds `_component.json`, which names the
   component's source file. A new project has no states.
2. Write the states as `states/*.jsx`, or `states/*.vue` for a Vue design
   system.
3. Hand off the change in 1 of 3 ways:
   - Run `statecraft export <workspace>/<component-project> --repo <owner/name>`.
     This opens a pull request.
   - Hand off in the editor. For a design system from GitHub or GitLab, this
     opens a pull request. For one added from a folder, it writes into that
     folder.
   - Ask your coding agent. It lists pending edits with the
     `list_pending_component_edits` tool, changes the files and publishes
     with `publish_local_design_system`.
4. End the pending edit when the change is merged and published. Handing off
   does not end it. A CI job ends every pending edit in the design system
   with `design-system publish --clear-pending-edits`. Or end 1 by hand with
   `component revert`.

`component list` shows which components have pending edits, and whether the
design system's preview includes them.

If this computer rebuilds the design system on save (added with
`design-system add`), you can also change the component's code directly. Each
rebuild changes Live.

EXAMPLES:

  statecraft component list acme/bazaar-ui
  statecraft component edit acme/bazaar-ui Button
  statecraft component edit acme/bazaar-ui Button --source src/ui/Button.tsx
  statecraft component revert acme/bazaar-ui Button
";

/// Long help for `statecraft component revert`. [`with_team_help`] adds a
/// sentence on a team server.
pub(crate) const COMPONENT_REVERT_HELP: &str = "\
Delete a component's pending edit.

This deletes its project, states, saved versions and comments, and cannot be
undone. If it was the last pending edit, the design system's preview is also
deleted. Runs that use the project are stopped.

Asks you to confirm first. Pass --yes to skip the question.";

/// Added on a team server, where pending edits are shared. Local mode has 1
/// person, so the editor leaves the same sentence out there.
pub(crate) const TEAM_PENDING_EDITS_NOTE: &str = "Everyone in the workspace sees pending edits.";

/// The CLI with the sentences that only hold on a team server. Help is
/// written for Local mode, which this computer uses unless it has signed in
/// to a team server.
pub(crate) fn with_team_help(cli: clap::Command, team: bool) -> clap::Command {
    if !team {
        return cli;
    }
    let group = COMPONENT_HELP.replace(
        "Each\nrebuild changes Live.",
        "Each\nrebuild changes Live for everyone in the workspace.",
    );
    let group = group.replace(
        "published from its code.\n",
        &format!("published from its code. {TEAM_PENDING_EDITS_NOTE}\n"),
    );
    let revert = COMPONENT_REVERT_HELP.replace(
        "cannot be\nundone.",
        "cannot be\nundone. This deletes it for everyone in the workspace.",
    );
    cli.mut_subcommand("component", |c| {
        c.long_about(group).mut_subcommand("revert", |r| r.long_about(revert))
    })
}

/// A component a design system declares in its YAML. Several catalog entries
/// can share one name, as `Button`, "Icon button" and "Button with icon" do in
/// a YAML that lists variants. They are one component: one project and one
/// source file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DeclaredComponent {
    /// The name in the code, such as `AuthNotice`: the entries' `tagName`.
    pub(crate) name: String,
    /// The catalog labels of the entries with this name, in YAML order and
    /// without repeats. An entry with no label adds the name.
    pub(crate) labels: Vec<String>,
}

impl DeclaredComponent {
    /// `AuthNotice ("Auth notice")`, `Button ("Icon button", "Button with
    /// icon")`, or the name alone when no label differs from it.
    pub(crate) fn describe(&self) -> String {
        let other: Vec<String> =
            self.labels.iter().filter(|l| **l != self.name).map(|l| format!("\"{l}\"")).collect();
        if other.is_empty() {
            self.name.clone()
        } else {
            format!("{} ({})", self.name, other.join(", "))
        }
    }
}

/// The pending edit for `component`. An edit is keyed by the name. Edits saved
/// before 13 December 2026 are keyed by a label, so a label match counts when
/// no edit has the name. A label that is also the name of a declared
/// component belongs to that component, so it never matches here: with
/// `{tagName: Panel, label: Card}` and `{tagName: Card}`, the edit keyed
/// `Card` is `Card`'s.
pub(crate) fn pending_edit_for<'a>(
    edits: &'a [ComponentEditRow],
    component: &DeclaredComponent,
    declared: &[DeclaredComponent],
) -> Option<&'a ComponentEditRow> {
    edits.iter().find(|e| e.component_name == component.name).or_else(|| {
        edits.iter().find(|e| {
            component.labels.contains(&e.component_name)
                && !declared.iter().any(|c| c.name == e.component_name)
        })
    })
}

/// One line of `component list`: a declared component and its pending edit,
/// or a pending edit whose component is no longer in the YAML.
#[derive(Debug)]
pub(crate) struct ComponentListRow<'a> {
    pub(crate) component: Option<&'a DeclaredComponent>,
    pub(crate) edit: Option<&'a ComponentEditRow>,
}

pub(crate) fn component_list_rows<'a>(
    declared: &'a [DeclaredComponent],
    edits: &'a [ComponentEditRow],
) -> Vec<ComponentListRow<'a>> {
    let mut rows: Vec<ComponentListRow<'a>> = declared
        .iter()
        .map(|c| ComponentListRow { component: Some(c), edit: pending_edit_for(edits, c, declared) })
        .collect();
    for edit in edits {
        if !rows.iter().any(|r| r.edit.is_some_and(|e| e.project_id == edit.project_id)) {
            rows.push(ComponentListRow { component: None, edit: Some(edit) });
        }
    }
    rows
}

/// The key of the pending edit `component revert` removes, or `None` when the
/// component has none. An edit whose key is exactly `input` comes first, so an
/// edit for a component that was renamed or removed, or one saved under a
/// label, can still be removed. Otherwise `input` is resolved against the YAML.
pub(crate) fn revert_target(
    declared: &[DeclaredComponent],
    edits: &[ComponentEditRow],
    input: &str,
    ds_label: &str,
) -> Result<Option<String>> {
    let input = input.trim();
    if let Some(edit) = edits.iter().find(|e| e.component_name == input) {
        return Ok(Some(edit.component_name.clone()));
    }
    if declared.is_empty() {
        return Ok(None);
    }
    let component = resolve_declared_component(declared, input, ds_label)?;
    Ok(pending_edit_for(edits, component, declared).map(|e| e.component_name.clone()))
}

/// The components a design system declares, read out of its YAML, by name.
///
/// Reads `components:` only, deliberately not the bundle's export list. A
/// component the design system does not declare is not in the canvas palette
/// either, so offering to edit it would produce a project whose frames can
/// never render.
///
/// `components:` is a sequence of maps rather than a mapping keyed by name.
/// See `ComponentZ` and `components: z.array(ComponentZ)` in
/// `src/adapters/yamlSchema.ts`, the schema's only definition. The name is each
/// entry's `tagName`, because that is what the design system page's Edit
/// action uses (`componentTarget` in
/// `src/components/componentEditing/componentTarget.ts`) and therefore what is
/// stored as `componentContext.componentName`. The server finds an open
/// component project by that name, so the CLI must use the same one.
pub(crate) fn declared_components(yaml: &str) -> Vec<DeclaredComponent> {
    let Ok(doc) = serde_yaml::from_str::<serde_yaml::Value>(yaml) else {
        return Vec::new();
    };
    let Some(seq) = doc.get("components").and_then(|c| c.as_sequence()) else {
        return Vec::new();
    };
    let mut components: Vec<DeclaredComponent> = Vec::new();
    for entry in seq {
        let Some(name) = entry.get("tagName").and_then(|t| t.as_str()) else {
            continue;
        };
        let label = entry
            .get("label")
            .and_then(|l| l.as_str())
            .filter(|l| !l.is_empty())
            .unwrap_or(name)
            .to_string();
        match components.iter_mut().find(|c| c.name == name) {
            Some(c) => {
                if !c.labels.contains(&label) {
                    c.labels.push(label);
                }
            }
            None => components.push(DeclaredComponent { name: name.to_string(), labels: vec![label] }),
        }
    }
    components.sort_by(|a, b| a.name.cmp(&b.name));
    components
}

/// The declared component `input` names. An exact name match comes first; an
/// exact label match is used only when no name matches. Refuses an input that
/// matches no component, or labels of more than one name. No partial or
/// case-insensitive matching: the result picks which project to open. Spaces
/// around `input` are ignored, as the server ignores them.
pub(crate) fn resolve_declared_component<'a>(
    declared: &'a [DeclaredComponent],
    input: &str,
    ds_label: &str,
) -> Result<&'a DeclaredComponent> {
    let input = input.trim();
    let by_name: Vec<&DeclaredComponent> = declared.iter().filter(|c| c.name == input).collect();
    let matches = if by_name.is_empty() {
        declared.iter().filter(|c| c.labels.iter().any(|l| l == input)).collect()
    } else {
        by_name
    };
    match matches.as_slice() {
        [one] => Ok(one),
        [] => bail!(
            "'{input}' is not a component of {ds_label}. Use one of these names: {}.",
            declared.iter().map(DeclaredComponent::describe).collect::<Vec<_>>().join(", ")
        ),
        several => bail!(
            "'{input}' matches more than one component of {ds_label}: {}. Change the \
             design system's YAML so each component has its own name and label.",
            several.iter().map(|c| c.describe()).collect::<Vec<_>>().join(", ")
        ),
    }
}

/// Where this machine keeps the design system's checkout.
///
/// Two registries, because a design system arrives one of two ways: `kind:
/// live` registers a repo root for continuous publishing, and a folder import
/// (#223) records a binding for serving over the relay. Either is a real
/// checkout, and neither is on the server, which is why `--repo` exists as a
/// third option.
pub(crate) fn resolve_local_checkout(ds: &DesignSystemRow, explicit: Option<PathBuf>) -> Result<PathBuf> {
    if let Some(path) = explicit {
        if !path.is_dir() {
            bail!("--repo {} is not a directory.", path.display());
        }
        return Ok(path);
    }
    if let Ok(entries) = registry::for_workspace(&ds.workspace_id) {
        if let Some(entry) = entries.iter().find(|e| e.slug == ds.slug) {
            return Ok(entry.repo_root.clone());
        }
    }
    if let Ok(Some(entry)) = statecraft_sync_core::folder_sources::resolve(&ds.id) {
        return Ok(entry.root);
    }
    bail!(
        "This machine has no checkout registered for '{}'. Pass --repo <path> to the \
         repository that holds the design system's source.",
        ds.slug
    )
}

/// Find the component's source file inside the design system's own tree.
///
/// Scoped to the tree the manifest's `entry` points at rather than the whole
/// repo. That is the same boundary the write guard uses, so what the CLI will
/// read and what a handoff will write cannot disagree.
///
/// Returns an error rather than guessing when there are several candidates. The
/// path is persisted as the handoff's write scope, so a wrong pick does not
/// fail now; it fails much later by rewriting the wrong file. `--source` is the
/// escape hatch, per "ask, don't detect".
///
/// Either way, the file's real path must be in the repository and outside
/// every `node_modules` folder ([`check_component_source`]). The returned
/// path is that real path, relative to the repository.
///
/// [`check_component_source`]: statecraft_sync_core::component_source::check_component_source
pub(crate) fn locate_component_source(
    repo_root: &Path,
    component: &str,
    explicit: Option<&str>,
) -> Result<String> {
    let found = match explicit {
        Some(source) => source.to_string(),
        None => statecraft_sync_core::component_source::find_component_source(repo_root, component)
            .map_err(|e| anyhow::anyhow!(e))?,
    };
    Ok(statecraft_sync_core::component_source::check_component_source(repo_root, &found)?)
}

pub(crate) async fn cmd_component_list(ds_ref: &str, json: bool) -> Result<()> {
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;
    let edits = client.list_component_edits(&ds.id).await?;
    let preview = client.preview_status_for_design_system(&ds.id).await?;
    let declared = declared_components(&ds.yaml);
    let rows = component_list_rows(&declared, &edits);

    if json {
        println!("{}", serde_json::to_string_pretty(&component_list_json(&rows, &preview))?);
        return Ok(());
    }

    let team = !client.local_single_user().await?;
    for line in component_list_text(&format!("{ws_slug}/{}", ds.slug), &rows, &preview, team, now_ms()) {
        println!("{line}");
    }
    Ok(())
}

/// Whether the preview includes this row's pending edit. The preview records
/// each edit by its key, as the editor's "In preview" tag reads it.
pub(crate) fn row_in_preview(row: &ComponentListRow<'_>, preview: &PreviewStatus) -> bool {
    match (row.edit, &preview.preview) {
        (Some(edit), Some(built)) => built.covered_components.contains(&edit.component_name),
        _ => false,
    }
}

/// `component list --json`: 1 record for each row. `preview` repeats on each
/// record, so the output stays a list.
pub(crate) fn component_list_json(rows: &[ComponentListRow<'_>], preview: &PreviewStatus) -> serde_json::Value {
    let preview_json = serde_json::json!({
        "builtAt": preview.preview.as_ref().map(|p| p.built_at),
        "building": preview.active_run.is_some(),
    });
    serde_json::Value::Array(
        rows.iter()
            .map(|r| {
                serde_json::json!({
                    "component": r.component.map_or_else(
                        || r.edit.map(|e| e.component_name.clone()),
                        |c| Some(c.name.clone()),
                    ),
                    "labels": r.component.map(|c| c.labels.clone()).unwrap_or_default(),
                    "declared": r.component.is_some(),
                    "pending": r.edit.is_some(),
                    "editKey": r.edit.map(|e| e.component_name.clone()),
                    "projectSlug": r.edit.map(|e| e.project_slug.clone()),
                    "sourcePath": r.edit.map(|e| e.component_source_path.clone()),
                    "inPreview": row_in_preview(r, preview),
                    "preview": preview_json.clone(),
                })
            })
            .collect(),
    )
}

/// The lines `component list` prints. `team` adds the sentence that only
/// holds on a team server. `now_ms` dates the preview.
pub(crate) fn component_list_text(
    ds_label: &str,
    rows: &[ComponentListRow<'_>],
    preview: &PreviewStatus,
    team: bool,
    now_ms: f64,
) -> Vec<String> {
    let mut lines = Vec::new();
    if rows.is_empty() {
        lines.push(format!(
            "'{ds_label}' declares no components, so there is nothing to edit. Add a \
             `components:` block to its YAML first."
        ));
        return lines;
    }

    let shown: Vec<String> = rows
        .iter()
        .map(|r| match (r.component, r.edit) {
            (Some(c), _) => c.describe(),
            (None, Some(e)) => e.component_name.clone(),
            (None, None) => String::new(),
        })
        .collect();
    let width = shown.iter().map(|s| s.chars().count()).max().unwrap_or(12);
    // As in the editor, a row says whether the preview includes it only when
    // there is a preview.
    let preview_width = "waiting for preview".len();
    for (r, name) in rows.iter().zip(&shown) {
        let note = match (r.component, r.edit) {
            (None, Some(_)) => "  not in the YAML any more".to_string(),
            (Some(c), Some(e)) if e.component_name != c.name => {
                format!("  saved under \"{}\"", e.component_name)
            }
            _ => String::new(),
        };
        let Some(edit) = r.edit else {
            lines.push(format!("{name:<width$}  live"));
            continue;
        };
        let in_preview = match &preview.preview {
            None => String::new(),
            Some(_) if row_in_preview(r, preview) => format!("{:<preview_width$}  ", "in preview"),
            Some(_) => format!("{:<preview_width$}  ", "waiting for preview"),
        };
        let source = if edit.component_source_path.is_empty() {
            "source file not recorded"
        } else {
            edit.component_source_path.as_str()
        };
        lines.push(format!(
            "{name:<width$}  pending edit  {in_preview}{}  ({source}){note}",
            edit.project_slug
        ));
    }

    let pending = rows.iter().filter(|r| r.edit.is_some()).count();
    if pending > 0 {
        lines.push(String::new());
        lines.push(format!(
            "{pending} pending edit{}. {} not in the code yet.{}",
            if pending == 1 { "" } else { "s" },
            if pending == 1 { "It is" } else { "They are" },
            if team { " Everyone in this workspace sees them." } else { "" },
        ));
    }
    match &preview.preview {
        Some(built) => {
            lines.push(format!(
                "Preview built {}. It shows the pending edits as they were then.",
                format_age_ms(now_ms - built.built_at)
            ));
        }
        None if pending > 0 => lines.push("No preview built. Build one in the editor.".to_string()),
        None => {}
    }
    if preview.active_run.is_some() {
        lines.push("A new preview is being built.".to_string());
    }
    lines
}

/// What `component edit` says when it cannot use the sync folder.
pub(crate) fn sync_folder_unusable_message(err: &anyhow::Error) -> String {
    format!(
        "Cannot use your sync folder: {err:#}. No pending edit was made. If the folder is on a \
         drive, connect the drive and try again. Or choose a sync folder with \
         `statecraft config set sync-folder <folder>`."
    )
}

/// What to say when the server would not change an existing edit's source
/// file. A server older than `replaceSourcePath` refuses the argument.
pub(crate) fn replace_source_refused(component: &str, err: &anyhow::Error) -> String {
    let text = format!("{err:#}");
    if statecraft_sync_core::backend_client::is_unknown_argument_error(&text, "replaceSourcePath") {
        format!(
            "Your team's Statecraft server is older and kept the stored source file for {component}. \
             Update the server, or discard the edit and start again."
        )
    } else {
        format!("Statecraft could not change the stored source file for {component}: {text}")
    }
}

pub(crate) async fn cmd_component_edit(
    ds_ref: &str,
    component: &str,
    repo: Option<PathBuf>,
    source: Option<&str>,
) -> Result<()> {
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;

    // The server reuses an open project only for the same key, so a label
    // must become the name before it is sent. An edit saved under a label
    // before 13 December 2026 keeps its label as the key.
    let declared = declared_components(&ds.yaml);
    let component = component.trim();
    let (component, key) = if declared.is_empty() {
        (component.to_string(), component.to_string())
    } else {
        let found = resolve_declared_component(&declared, component, &format!("{ws_slug}/{}", ds.slug))?;
        let edits = client.list_component_edits(&ds.id).await?;
        let key = match pending_edit_for(&edits, found, &declared) {
            Some(edit) if edit.component_name != found.name => {
                println!(
                    "'{}' has a pending edit saved under its label \"{}\". Opening that edit.",
                    found.name, edit.component_name
                );
                edit.component_name.clone()
            }
            _ => found.name.clone(),
        };
        (found.name.clone(), key)
    };
    let component = component.as_str();

    if source.is_none() {
        if let Some(pkg) = ds
            .package_exports
            .as_deref()
            .and_then(|list| list.iter().find(|pe| pe.name == component))
            .map(|pe| pe.package.as_str())
        {
            bail!(
                "'{component}' comes from {pkg}, an installed package, so its source is not in this repository and cannot be edited here."
            );
        }
    }

    let repo_root = resolve_local_checkout(&ds, repo)?;
    let source_path = locate_component_source(&repo_root, component, source)?;

    // Check the sync folder before the server makes anything, so a missing
    // folder or marker leaves nothing behind.
    let sync_root = statecraft_sync_core::settings::load_sync_folder();
    if let Some(root) = &sync_root {
        let server_id = client.server_id().await?;
        if let Err(err) = statecraft_sync_core::folder_links::FolderLinks::open(root, &server_id) {
            bail!("{}", sync_folder_unusable_message(&err));
        }
    }

    // The first call never asks to replace the stored path, so a first edit
    // works on a server that does not know `replaceSourcePath`.
    let mut created = client
        .create_local_component_edit(&ds.workspace_id, &ds.id, &key, &source_path, false)
        .await?;
    if created.already_editing && source.is_some() {
        match client
            .create_local_component_edit(&ds.workspace_id, &ds.id, &key, &source_path, true)
            .await
        {
            Ok(replaced) => created = replaced,
            Err(err) => println!("{}", replace_source_refused(component, &err)),
        }
    }

    if created.source_path_changed {
        println!("The pending edit for '{component}' now uses {source_path} as its source file.");
    }

    // Seed the folder directly, exactly as `project create` does and for the
    // same reason: the daemon's reconcile is the only other path and it lagged
    // 3-15 minutes in trial runs, which is unusable for a verb whose entire
    // output is a folder you're about to work in. The daemon adopts what it
    // finds; nothing here writes content it owns.
    if let Some(sync_root) = sync_root {
        let linked = link_new_project(
            &client,
            &sync_root,
            &ds.workspace_id,
            &ws_slug,
            &created.project_id,
            &created.slug,
        )
        .await;
        // The pending edit exists now. Running this command again opens it.
        let project_folder = match linked {
            Ok(folder) => folder,
            Err(err) => {
                println!(
                    "Made the pending edit for '{component}' in project {}, but could not make its \
                     folder: {err:#}. Sync makes the folder when it next runs, or run this \
                     command again.",
                    created.slug
                );
                return Ok(());
            }
        };
        if let Err(e) = statecraft_sync_core::serializer::seed_component_json(
            &project_folder,
            &ds.id,
            Some(&ds.slug),
            &key,
            &source_path,
        ) {
            tracing::warn!("Couldn't seed _component.json: {e:#}");
        }
        if created.already_editing {
            println!("'{component}' already has a pending edit. Opening its project.");
        }
        println!("Project folder: {}", project_folder.display());
        let top = statecraft_sync_core::component_source::repository_root(&repo_root).unwrap_or(repo_root.clone());
        println!("Source file:    {}/{}", top.display(), source_path);
        // Framework-aware, because the daemon serializes Vue states as `.vue`
        // `<template>` source and React ones as `.jsx` — telling a Vue user to
        // write JSX sends them to a file the watcher will never adopt.
        if ds.framework.as_deref() == Some("vue") {
            println!(
                "\nNext, read the source file and write 1 state in `states/*.vue` for each \
                 variant, such as default, disabled and each size. Each state is a \
                 `<template>` block. Write each variant out in full, with no shared helpers."
            );
        } else {
            println!(
                "\nNext, read the source file and write 1 state in `states/*.jsx` for each \
                 variant, such as default, disabled and each size. Each state is a single \
                 expression, so write each variant out in full, with no shared helpers."
            );
        }
    } else {
        println!(
            "Made the project {}. This computer has no sync folder, so the project has no \
             folder to edit. Run `statecraft sync <folder>` first.",
            created.slug
        );
    }
    Ok(())
}

pub(crate) async fn cmd_component_revert(ds_ref: &str, component: &str, yes: bool) -> Result<()> {
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;

    let declared = declared_components(&ds.yaml);
    let edits = client.list_component_edits(&ds.id).await?;
    let Some(component) =
        revert_target(&declared, &edits, component, &format!("{ws_slug}/{}", ds.slug))?
    else {
        println!("'{}' has no pending edit, so there is nothing to revert.", component.trim());
        return Ok(());
    };
    let component = component.as_str();

    let team = !client.local_single_user().await?;
    let prompt = revert_prompt(component, &format!("{ws_slug}/{}", ds.slug), team);
    if !confirm_destructive(&prompt, yes)? {
        println!("Pending edit kept.");
        std::process::exit(1);
    }

    client.revert_component_to_live(&ds.id, component).await?;
    println!("Deleted the pending edit for '{component}'. It shows as Live again.");
    Ok(())
}

/// The question `component revert` asks before it deletes anything.
pub(crate) fn revert_prompt(component: &str, ds_label: &str, team: bool) -> String {
    format!(
        "Delete the pending edit for '{component}' in {ds_label}? This deletes its project, \
         states, saved versions and comments, and cannot be undone.{}",
        if team { " This deletes it for everyone in the workspace." } else { "" }
    )
}

pub(crate) async fn cmd_preview_status(ds_ref: &str, json: bool) -> Result<()> {
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;
    let status = client.preview_status_for_design_system(&ds.id).await?;

    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "designSystem": format!("{}/{}", ws_slug, ds.slug),
                "pendingComponentCount": status.pending_component_count,
                "building": status.active_run.as_ref().map(|r| r.status.clone()),
                "preview": status.preview.as_ref().map(|p| serde_json::json!({
                    "builtAt": p.built_at,
                    "coveredComponents": p.covered_components,
                })),
            }))?
        );
        return Ok(());
    }

    println!("{}/{}", ws_slug, ds.slug);
    println!("  pending edits: {}", status.pending_component_count);
    if let Some(run) = &status.active_run {
        println!(
            "  building now:  {}{}",
            run.status,
            run.current_phase
                .as_deref()
                .map(|p| format!(" ({p})"))
                .unwrap_or_default()
        );
    }
    match &status.preview {
        Some(p) => {
            println!("  preview:       built, covering {}", p.covered_components.join(", "));
            // A preview serves whatever the last build produced until someone
            // rebuilds it. Say so, because the count above can already have
            // moved past it.
            println!("  note:          a snapshot of those edits at build time, not a live view");
        }
        None => println!("  preview:       none built"),
    }
    Ok(())
}

