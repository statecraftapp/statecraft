//! Pending component-edit source resolution and post-publish clearing.

use std::path::Path;
use std::sync::{Arc, Mutex};

use crate::locks::lock_recover;

use super::{
    now_ms, signed_in_client, EditToClear, LocalAgentActivity, LocalAgentRunSnapshot,
    LocalAgentRunState, LocalAgentTaskOptions, OnUpdate,
};

/// The arguments of `componentEdits:clearAllForDesignSystem` for the edits a
/// run ported, with the time each last changed before the run.
pub(super) fn clear_args(ds_id: &str, edits: &[EditToClear]) -> serde_json::Value {
    let components: Vec<serde_json::Value> = edits
        .iter()
        .map(|e| match e.changed_at {
            Some(at) => serde_json::json!({ "componentName": e.name, "changedAt": at }),
            None => serde_json::json!({ "componentName": e.name }),
        })
        .collect();
    serde_json::json!({ "designSystemId": ds_id, "components": components })
}

/// The activity line for a clear: which edits were cleared, and which stay
/// pending because a designer changed them during the run.
pub(super) fn clear_result_text(reply: &serde_json::Value) -> String {
    let names = |key: &str| -> Vec<String> {
        reply
            .get(key)
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|n| n.as_str()).map(ToOwned::to_owned).collect())
            .unwrap_or_default()
    };
    let (cleared, kept) = (names("cleared"), names("kept"));
    let mut text = if cleared.is_empty() {
        "Statecraft cleared no pending component edits.".to_string()
    } else {
        format!("Statecraft cleared the pending edits for {}.", cleared.join(", "))
    };
    if !kept.is_empty() {
        text.push_str(&format!(
            " These stay pending, because a designer changed them during the run: {}.",
            kept.join(", ")
        ));
    }
    text
}

/// After the agent published, clear the edits it ported, with the times
/// Statecraft read before the run. An edit changed since stays pending.
pub(super) async fn clear_ported_edits(
    ds_id: &str,
    edits: &[EditToClear],
    snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>,
    on_update: Option<&OnUpdate>,
) -> LocalAgentRunSnapshot {
    let text = match signed_in_client() {
        None => "Statecraft could not clear the pending component edits, because this computer is not signed in. They are still pending.".to_string(),
        Some(client) => match client.mutation("componentEdits:clearAllForDesignSystem", clear_args(ds_id, edits)).await {
            Ok(reply) => clear_result_text(&reply),
            Err(err) => {
                let err = format!("{err:#}");
                if crate::backend_client::is_unknown_argument_error(&err, "components") {
                    "Your team's Statecraft server is older and cannot clear only some pending edits. \
                     Update the server. The pending component edits are still pending."
                        .to_string()
                } else {
                    format!("Statecraft could not clear the pending component edits: {err}. They are still pending.")
                }
            }
        },
    };
    let mut snap = lock_recover(snapshot);
    let at = now_ms();
    snap.state = LocalAgentRunState::Succeeded;
    snap.updated_at_ms = at;
    snap.activities.push(LocalAgentActivity {
        id: "pending-edits-cleared".to_string(),
        kind: "tool".to_string(),
        at,
        text,
        detail: None,
        icon: None,
    });
    let out = snap.clone();
    drop(snap);
    if let Some(cb) = on_update {
        cb(&out);
    }
    out
}

/// Check, before a component edits run starts, that the folder is inside a git
/// repository, and find each pending edit's source file on this computer
/// ([`crate::component_source::resolve_component_source`]). The server cannot
/// see this computer's files, and a path stored from the design system page is
/// the YAML's re-export specifier. Returns why the run cannot start, or
/// `None` when the run names no design system.
pub(super) async fn check_component_edit_sources(
    folder: &Path,
    design_system_id: Option<&str>,
) -> std::result::Result<Option<ComponentSources>, String> {
    let root = crate::component_source::repository_root(folder).map_err(|e| e.to_string())?;
    crate::component_source::check_repository_root(&root).map_err(|e| e.to_string())?;
    let Some(ds_id) = design_system_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let client = signed_in_client().ok_or_else(|| {
        "This computer is not signed in to Statecraft, so the pending component edits could not be checked. \
         Sign in and start the run again."
            .to_string()
    })?;
    let edits = client
        .list_component_edits(ds_id)
        .await
        .map_err(|e| format!("Statecraft could not read the pending component edits: {e:#}"))?;
    Ok(Some(component_sources(folder, &edits)))
}

/// Each pending edit's source file on this computer, or why it is skipped.
#[derive(Debug, Default, PartialEq)]
pub(super) struct ComponentSources {
    /// Component name and the file's path relative to the folder.
    pub(super) found: Vec<(String, String)>,
    /// When each edit last changed before the run, by component name.
    pub(super) changed_at: Vec<(String, f64)>,
    /// Component name and why the edit cannot be made here.
    pub(super) skipped: Vec<(String, String)>,
    /// The repository's top folder, which the paths in `found` are relative to.
    pub(super) repository: Option<String>,
}

impl ComponentSources {
    pub(super) fn skipped_lines(&self) -> Vec<String> {
        self.skipped.iter().map(|(name, why)| format!("{name}: {why}")).collect()
    }

    /// Tell the agent which file each edit changes, and which edits to leave
    /// alone. The agent clears only the edits it ported when it publishes, so
    /// a skipped edit, and any edit made during the run, stays pending.
    #[cfg(test)]
    pub(super) fn apply_to(&self, task: &mut LocalAgentTaskOptions) {
        self.apply_to_for(task, false);
    }

    pub(super) fn apply_to_for(&self, task: &mut LocalAgentTaskOptions, external: bool) {
        if !self.found.is_empty() {
            task.clear_pending_edits_for = Some(
                self.found
                    .iter()
                    .map(|(name, _)| EditToClear {
                        name: name.clone(),
                        changed_at: self.changed_at.iter().find(|(n, _)| n == name).map(|(_, at)| *at),
                    })
                    .collect(),
            );
        }
        let mut note = String::new();
        if !self.found.is_empty() {
            if !external {
                note.push_str("Do not clear the pending component edits when you publish. Statecraft clears the ones you port. ");
            }
            let files: Vec<String> = self.found.iter().map(|(name, path)| format!("{name}: `{path}`")).collect();
            let top = self.repository.as_deref().map(|r| format!(", relative to `{r}`")).unwrap_or_default();
            note.push_str(&format!("The source files on this computer{top} are: {}.", files.join("; ")));
        }
        if !self.skipped.is_empty() {
            let names: Vec<&str> = self.skipped.iter().map(|(name, _)| name.as_str()).collect();
            note.push_str(&format!(
                " Do not change these components, because their source files cannot be edited here: {}. \
                 Their pending edits stay pending.",
                names.join(", ")
            ));
        }
        let note = note.trim();
        if note.is_empty() {
            return;
        }
        task.prompt = Some(match task.prompt.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
            Some(brief) => format!("{brief} {note}"),
            None => note.to_string(),
        });
    }
}

pub(super) fn component_sources(folder: &Path, edits: &[crate::backend_client::ComponentEditRow]) -> ComponentSources {
    let mut out = ComponentSources {
        repository: crate::component_source::repository_root(folder).ok().map(|r| r.display().to_string()),
        ..ComponentSources::default()
    };
    for e in edits {
        if let Some(at) = e.changed_at {
            out.changed_at.push((e.component_name.clone(), at));
        }
        match crate::component_source::resolve_component_source(folder, &e.component_name, &e.component_source_path) {
            Ok(path) => out.found.push((e.component_name.clone(), path)),
            Err(why) => out.skipped.push((e.component_name.clone(), why)),
        }
    }
    out
}

/// List each skipped edit in the run's activity, with the reason.
pub(super) fn note_skipped_edits(snapshot: &Arc<Mutex<LocalAgentRunSnapshot>>, on_update: Option<&OnUpdate>, sources: &ComponentSources) {
    if sources.skipped.is_empty() {
        return;
    }
    let mut snap = lock_recover(snapshot);
    let at = now_ms();
    for (i, (name, why)) in sources.skipped.iter().enumerate() {
        snap.activities.push(LocalAgentActivity {
            id: format!("skipped-edit-{i}"),
            kind: "tool".to_string(),
            at,
            text: format!("Skipped the pending edit to {name}"),
            detail: Some(why.clone()),
            icon: Some("x".to_string()),
        });
    }
    snap.updated_at_ms = at;
    let out = snap.clone();
    drop(snap);
    if let Some(cb) = on_update {
        cb(&out);
    }
}
