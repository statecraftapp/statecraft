//! Per-machine registry binding a folder-imported design system (issue #223) to
//! the local checkout it came from. Lives at `<state-dir>/folder-sources.json`
//! (i.e. `~/.statecraft/` for prod and `~/.statecraft-dev/` for dev, sharing
//! dirs with `auth.json` + `live-sources.json` via [`crate::auth::state_dir`]).
//!
//! # Why this exists
//!
//! Folder import persists no path server-side; only a display `label` reaches
//! Backend, which is what #223 is for. Component editing (#164, extended to
//! folder systems by #244) still needs to reach the same source again later: an
//! inline run happens days after the import, under a different run id, quite
//! possibly after an app restart.
//!
//! The existing `runId → path` map on `AppState` cannot answer that. It is
//! in-memory and session-scoped: it exists so the DS-import publish step can
//! re-serve the folder minutes after the analyze step, and it evaporates on
//! quit. This registry is the durable half, keyed by the design-system id a
//! later run carries.
//!
//! Registry shape (a flat array, one entry per (workspace, design system)):
//!
//! ```json
//! [
//!   { "workspaceId": "j5701y…", "designSystemId": "k17abc…",
//!     "root": "/Users/sam/code/acme", "manifestPath": "statecraft.yaml",
//!     "label": "acme", "recordedAt": 1730000000000 }
//! ]
//! ```
//!
//! Keyed by `designSystemId` rather than `live-sources.json`'s
//! `(workspaceId, slug)`: a design-system id survives a rename, and it is what
//! a component-edit or preview run carries.
//!
//! # Security note
//!
//! This file is a persistent authorization to serve a directory, where the
//! session-scoped map was not. Three things keep that honest:
//!
//! 1. Every serve still runs the full read filter in [`crate::folder_serve`]:
//!    confinement, symlink defeat, secret deny-list, `.gitignore` prune.
//! 2. A binding grants read serving only. The write half of component handoff
//!    requires a separate per-apply native confirmation, so persistence can
//!    never turn into a silent write.
//! 3. Recording a binding requires the folder to already be an authorized
//!    import root, meaning the user picked it through the daemon-owned native
//!    picker this session. We never learn a path any other way.
//!
//! When the engineer moves the repo, the recorded `root` goes stale; callers
//! detect that via [`resolve`] returning `None` and fall back to a re-pick,
//! rather than silently serving the wrong tree.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::auth::state_dir;

pub const REGISTRY_FILENAME: &str = "folder-sources.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FolderSourceEntry {
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "designSystemId")]
    pub design_system_id: String,
    /// Absolute path to the local checkout the design system was imported from.
    pub root: PathBuf,
    /// Repo-relative path to the manifest that builds this design system, or
    /// empty when unknown.
    ///
    /// Empty is the common case for a brownfield folder import, and is not a
    /// defect: the DS-import agent generates the manifest and `publish` writes
    /// it into the worker's temp copy of the tree, which is thrown away. The
    /// user's own folder never receives one unless they later adopt
    /// `kind: live`. So the path is a sanity check when we have it and is
    /// skipped when we do not. Treating "no manifest" as "wrong folder" would
    /// reject most of the bindings we make.
    #[serde(rename = "manifestPath", default)]
    pub manifest_path: String,
    /// Display name (usually the folder's basename), mirroring the `label` the
    /// server holds. Lets the UI name the folder without re-reading disk.
    pub label: String,
    #[serde(rename = "recordedAt")]
    pub recorded_at: i64,
}

pub fn registry_path() -> Result<PathBuf> {
    Ok(state_dir()?.join(REGISTRY_FILENAME))
}

pub fn read() -> Result<Vec<FolderSourceEntry>> {
    let path = registry_path()?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let bytes = fs::read(&path).with_context(|| format!("reading {}", path.display()))?;
    let parsed: Vec<FolderSourceEntry> = serde_json::from_slice(&bytes)
        .with_context(|| format!("parsing {}", path.display()))?;
    Ok(parsed)
}

pub fn write(entries: &[FolderSourceEntry]) -> Result<()> {
    let path = registry_path()?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    let body = serde_json::to_string_pretty(entries).context("serializing registry")?;
    fs::write(&path, body).with_context(|| format!("writing {}", path.display()))?;
    Ok(())
}

/// Insert or replace by `designSystemId`.
pub fn upsert(entry: FolderSourceEntry) -> Result<()> {
    let mut entries = read()?;
    if let Some(existing) = entries
        .iter_mut()
        .find(|e| e.design_system_id == entry.design_system_id)
    {
        *existing = entry;
    } else {
        entries.push(entry);
    }
    write(&entries)
}

/// Display name for a folder: its basename, or a safe fallback. Never a path,
/// because the label crosses to the server and the path does not.
pub fn folder_label(root: &Path) -> String {
    root.file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "local folder".to_string())
}

/// Whether `entries` lacks a binding of `design_system_id` to `root` with
/// `manifest_path`, so one must be written.
pub fn needs_binding(entries: &[FolderSourceEntry], design_system_id: &str, root: &Path, manifest_path: &str) -> bool {
    !entries
        .iter()
        .any(|e| e.design_system_id == design_system_id && e.root == root && e.manifest_path == manifest_path)
}

/// Bind a design system to the folder a live build on this machine built it
/// from, unless that binding is already recorded. The user registered the
/// folder with Statecraft, which is the authorization a binding needs. Best
/// effort: a failure costs a later "Locate folder…" prompt.
pub fn ensure_bound(workspace_id: &str, design_system_id: &str, root: &Path, manifest_path: &str, label: &str) {
    let entries = read().unwrap_or_default();
    if !needs_binding(&entries, design_system_id, root, manifest_path) {
        return;
    }
    let entry = FolderSourceEntry {
        workspace_id: workspace_id.to_string(),
        design_system_id: design_system_id.to_string(),
        root: root.to_path_buf(),
        manifest_path: manifest_path.to_string(),
        label: label.to_string(),
        recorded_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
    };
    if let Err(err) = upsert(entry) {
        tracing::warn!(error = %err, design_system_id, "folder-sources: could not record the folder binding");
    }
}

/// Look up the binding for a design system, if this machine has one.
///
/// Returns `None`, meaning "ask the user to locate it", when the design system
/// was never bound here, when the recorded root has since been moved or
/// deleted, or when the manifest is no longer where we recorded it. That last
/// check stops a moved-and-replaced directory being served as if it were still
/// the design system's repo.
pub fn resolve(design_system_id: &str) -> Result<Option<FolderSourceEntry>> {
    let Some(entry) = read()?
        .into_iter()
        .find(|e| e.design_system_id == design_system_id)
    else {
        return Ok(None);
    };
    if !entry.root.is_dir() {
        tracing::info!(
            design_system_id,
            root = %entry.root.display(),
            "folder-sources: recorded root is gone — needs a re-pick"
        );
        return Ok(None);
    }
    if !entry.manifest_path.is_empty() && !manifest_exists(&entry.root, &entry.manifest_path) {
        tracing::info!(
            design_system_id,
            root = %entry.root.display(),
            manifest = %entry.manifest_path,
            "folder-sources: manifest missing under recorded root — needs a re-pick"
        );
        return Ok(None);
    }
    Ok(Some(entry))
}

/// Remove the binding for a design system. No-op if not registered; the
/// returned `bool` says whether something was actually removed.
pub fn remove(design_system_id: &str) -> Result<bool> {
    let mut entries = read()?;
    let before = entries.len();
    entries.retain(|e| e.design_system_id != design_system_id);
    let removed = entries.len() != before;
    if removed {
        write(&entries)?;
    }
    Ok(removed)
}

/// True if `manifest_path` (repo-relative) names a file under `root`.
///
/// Joins defensively: a manifest path is recorded from our own side, but it
/// round-trips through the server, so treat it as untrusted and refuse anything
/// that escapes the root.
pub fn manifest_exists(root: &Path, manifest_path: &str) -> bool {
    let rel = manifest_path.replace('\\', "/");
    if rel.is_empty() || rel.starts_with('/') || rel.split('/').any(|s| s == "..") {
        return false;
    }
    root.join(rel).is_file()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_exists_rejects_escapes_and_absolutes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("statecraft.yaml"), b"source:\n  live: true\n").unwrap();

        assert!(manifest_exists(root, "statecraft.yaml"));
        assert!(!manifest_exists(root, "missing.yaml"));
        // Traversal, absolute, and empty must never resolve, even if a file
        // happens to exist at the escaped location.
        assert!(!manifest_exists(root, "../statecraft.yaml"));
        assert!(!manifest_exists(root, "a/../../statecraft.yaml"));
        assert!(!manifest_exists(root, "/etc/passwd"));
        assert!(!manifest_exists(root, ""));
    }

    #[test]
    fn manifest_exists_requires_a_file_not_a_dir() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("statecraft.yaml")).unwrap();
        assert!(!manifest_exists(root, "statecraft.yaml"));
    }

    #[test]
    fn a_live_build_binds_its_folder_only_when_the_binding_is_missing_or_different() {
        let entry = FolderSourceEntry {
            workspace_id: "w".into(),
            design_system_id: "ds1".into(),
            root: PathBuf::from("/Users/a/vben/packages/ui"),
            manifest_path: "statecraft.yaml".into(),
            label: "ui".into(),
            recorded_at: 0,
        };
        let root = Path::new("/Users/a/vben/packages/ui");
        assert!(needs_binding(&[], "ds1", root, "statecraft.yaml"));
        assert!(!needs_binding(std::slice::from_ref(&entry), "ds1", root, "statecraft.yaml"));
        assert!(needs_binding(std::slice::from_ref(&entry), "ds1", Path::new("/Users/a/other"), "statecraft.yaml"));
        assert!(needs_binding(std::slice::from_ref(&entry), "ds2", root, "statecraft.yaml"));
        assert_eq!(folder_label(root), "ui");
    }
}
