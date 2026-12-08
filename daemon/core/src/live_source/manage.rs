//! Higher-level "edit an existing kind:local registration" verbs that
//! coordinate the per-machine registry with the per-repo sidecar.
//!
//! The CLI's `local rm` and the tray's `unregister_live_source` Tauri
//! command both call into here so the two surfaces produce byte-identical
//! sidecar output. As of issue #49 there is no "update" verb: the
//! manifest (`statecraft.yaml`) is the build-config edit surface. Edit it
//! and save (the daemon rebuilds), or commit + `statecraft publish`.

use std::path::PathBuf;

use anyhow::{Context, Result};

use super::registry::{self, RegistryEntry};
use super::sidecar;

#[derive(Debug)]
pub struct UnregisterLocalOutcome {
    pub registry_entry: RegistryEntry,
    /// Whether `registry::remove` actually deleted a row (false means the
    /// entry vanished mid-call, racing with another caller).
    pub registry_removed: bool,
    /// Whether the sidecar was rewritten to drop the slug. False when
    /// `keep_sidecar: true`, the sidecar didn't exist, or it didn't carry
    /// the slug.
    pub sidecar_stripped: bool,
    /// Set when reading or writing the sidecar errored after the registry
    /// row was removed. The registry change still stands. Surfaces the
    /// underlying error so the UI can show "registry cleared but sidecar
    /// edit failed: …" without losing the deregistration.
    pub sidecar_error: Option<String>,
    pub sidecar_path: PathBuf,
}

/// Remove the registry entry for `(workspace_id, slug)` and, unless
/// `keep_sidecar` is set, strip the slug from the per-repo sidecar.
/// Errors if no registry entry matches; otherwise removes the registry row
/// first and treats sidecar errors as soft (reported in the outcome) so a
/// missing-or-corrupt sidecar can't strand the registry row.
pub fn unregister_live(
    workspace_id: &str,
    slug: &str,
    keep_sidecar: bool,
) -> Result<UnregisterLocalOutcome> {
    let entries = registry::read().context("reading live-sources registry")?;
    let entry = entries
        .into_iter()
        .find(|e| e.workspace_id == workspace_id && e.slug == slug)
        .ok_or_else(|| {
            anyhow::anyhow!(
                "No registry entry for slug `{slug}` in workspace `{workspace_id}`."
            )
        })?;

    let registry_removed = registry::remove(&entry.workspace_id, &entry.slug)
        .context("removing registry entry")?;

    let sidecar_path = sidecar::sidecar_path(&entry.repo_root);
    let mut sidecar_stripped = false;
    let mut sidecar_error: Option<String> = None;

    if !keep_sidecar {
        match sidecar::strip_entry(&entry.repo_root, &entry.workspace_id, &entry.slug) {
            Ok(true) => sidecar_stripped = true,
            Ok(false) => {}
            Err(err) => sidecar_error = Some(format!("{err:#}")),
        }
    }

    Ok(UnregisterLocalOutcome {
        registry_entry: entry,
        registry_removed,
        sidecar_stripped,
        sidecar_error,
        sidecar_path,
    })
}
