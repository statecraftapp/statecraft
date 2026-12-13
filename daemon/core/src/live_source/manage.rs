//! Higher-level verbs for an existing `kind: live` registration.
//!
//! The CLI's `live rm` and the tray's `unregister_live_source` Tauri command
//! both call into here. There is no "update" verb: the manifest
//! (`statecraft.yaml`) is the build-config edit surface. Edit it and save (the
//! daemon rebuilds), or commit and run `statecraft publish`.

use anyhow::{Context, Result};

use super::registry::{self, RegistryEntry};

#[derive(Debug)]
pub struct UnregisterLocalOutcome {
    pub registry_entry: RegistryEntry,
    /// Whether `registry::remove` actually deleted a row (false means the
    /// entry vanished mid-call, racing with another caller).
    pub registry_removed: bool,
}

/// Remove the registry entry for `(workspace_id, slug)`. Errors if no entry
/// matches. Nothing in the repo is changed.
pub fn unregister_live(workspace_id: &str, slug: &str) -> Result<UnregisterLocalOutcome> {
    let entry = registry::find(workspace_id, slug)
        .context("reading live-sources registry")?
        .ok_or_else(|| {
            anyhow::anyhow!(
                "No registry entry for slug `{slug}` in workspace `{workspace_id}`."
            )
        })?;

    let registry_removed = registry::remove(&entry.workspace_id, &entry.slug)
        .context("removing registry entry")?;

    Ok(UnregisterLocalOutcome { registry_entry: entry, registry_removed })
}
