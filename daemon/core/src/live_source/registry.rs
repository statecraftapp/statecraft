//! Per-machine registry of `kind: live` design systems. The daemon reads it
//! to find the repos to watch, and every other surface reads it to find a
//! design system's `statecraft.yaml`. Lives at `<state-dir>/live-sources.json`
//! (`~/.statecraft/` for prod and `~/.statecraft-dev/` for dev, beside
//! auth.json and session.txt, see [`crate::auth::state_dir`]), so a dev daemon
//! never reads a prod daemon's registrations.
//!
//! Registry shape (a flat array, one entry per (workspace, slug) pair):
//!
//! ```json
//! [
//!   { "workspaceId": "j5701y…", "slug": "acme-ui",
//!     "repoRoot": "/Users/sam/code/acme",
//!     "manifestPath": "./statecraft.yaml",
//!     "createdAt": 1714003200000 }
//! ]
//! ```
//!
//! Statecraft writes nothing into the repo to register it. Older versions
//! wrote `<repo>/.statecraft/live.json`. [`read`] takes the manifest path
//! from that file once, for an entry that has none, and saves it here. The
//! old file is never written or deleted: [`old_files_to_mention`] lets the CLI
//! tell the user once that it can go.
//!
//! When the engineer moves a repo, the recorded `repoRoot` goes stale; the
//! daemon detects this on next reconcile, logs a hand-off hint, and skips the
//! entry rather than silently dropping the registration.

use std::fs;
use std::path::PathBuf;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use super::sidecar;
use crate::auth::state_dir;

pub const REGISTRY_FILENAME: &str = "live-sources.json";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct RegistryEntry {
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    pub slug: String,
    /// Absolute path to the repo root.
    #[serde(rename = "repoRoot")]
    pub repo_root: PathBuf,
    /// Repo-relative path to this design system's `statecraft.yaml`, such as
    /// `./statecraft.yaml` or `./packages/ui/statecraft.yaml`. `None` only for
    /// an entry written by an older version whose old per-repo file is gone.
    #[serde(rename = "manifestPath", default, skip_serializing_if = "Option::is_none")]
    pub manifest_path: Option<String>,
    /// Epoch milliseconds when the design system was registered. Display only.
    #[serde(rename = "createdAt", default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<f64>,
    /// Whether the CLI has told the user that the old
    /// `<repo>/.statecraft/live.json` is no longer used.
    #[serde(rename = "oldFileMentioned", default, skip_serializing_if = "std::ops::Not::not")]
    pub old_file_mentioned: bool,
}

impl RegistryEntry {
    /// Absolute path to this design system's `statecraft.yaml`.
    pub fn manifest_abs(&self) -> Option<PathBuf> {
        self.manifest_path.as_ref().map(|p| self.repo_root.join(p))
    }
}

pub fn registry_path() -> Result<PathBuf> {
    Ok(state_dir()?.join(REGISTRY_FILENAME))
}

/// Read the registry. An entry with no manifest path takes it from the old
/// per-repo file, and the registry is saved with it.
pub fn read() -> Result<Vec<RegistryEntry>> {
    let path = registry_path()?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let bytes = fs::read(&path).with_context(|| format!("reading {}", path.display()))?;
    let mut parsed: Vec<RegistryEntry> = serde_json::from_slice(&bytes)
        .with_context(|| format!("parsing {}", path.display()))?;
    if migrate_from_old_files(&mut parsed) {
        if let Err(err) = write(&parsed) {
            tracing::warn!("saving manifest paths moved from .statecraft/live.json: {err:#}");
        }
    }
    Ok(parsed)
}

/// Fill in `manifest_path` and `created_at` from the old
/// `<repo>/.statecraft/live.json` for every entry that has no manifest path.
/// Reads the old file only. Returns whether any entry changed.
pub fn migrate_from_old_files(entries: &mut [RegistryEntry]) -> bool {
    let mut changed = false;
    for entry in entries.iter_mut().filter(|e| e.manifest_path.is_none()) {
        if let Some(old) = sidecar::read_entry(&entry.repo_root, &entry.workspace_id, &entry.slug) {
            entry.manifest_path = Some(old.manifest_path);
            entry.created_at = Some(old.created_at);
            changed = true;
        }
    }
    changed
}

pub fn write(entries: &[RegistryEntry]) -> Result<()> {
    let path = registry_path()?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    let body = serde_json::to_string_pretty(entries).context("serializing registry")?;
    fs::write(&path, body).with_context(|| format!("writing {}", path.display()))?;
    Ok(())
}

/// Insert or replace by `(workspaceId, slug)`.
pub fn upsert(entry: RegistryEntry) -> Result<()> {
    let mut entries = read()?;
    if let Some(existing) = entries
        .iter_mut()
        .find(|e| e.workspace_id == entry.workspace_id && e.slug == entry.slug)
    {
        *existing = entry;
    } else {
        entries.push(entry);
    }
    write(&entries)
}

/// Subset matching a workspace — what the daemon's startup reconcile uses to
/// decide which repos it needs to watch.
pub fn for_workspace(workspace_id: &str) -> Result<Vec<RegistryEntry>> {
    Ok(read()?
        .into_iter()
        .filter(|e| e.workspace_id == workspace_id)
        .collect())
}

/// The entry for `(workspace_id, slug)`, if registered.
pub fn find(workspace_id: &str, slug: &str) -> Result<Option<RegistryEntry>> {
    Ok(read()?
        .into_iter()
        .find(|e| e.workspace_id == workspace_id && e.slug == slug))
}

/// Remove the entry for `(workspaceId, slug)`. No-op if not registered.
/// Returned `bool` says whether something was actually removed.
pub fn remove(workspace_id: &str, slug: &str) -> Result<bool> {
    let mut entries = read()?;
    let before = entries.len();
    entries.retain(|e| !(e.workspace_id == workspace_id && e.slug == slug));
    let removed = entries.len() != before;
    if removed {
        write(&entries)?;
    }
    Ok(removed)
}

/// Old `<repo>/.statecraft/live.json` files the user has not been told about,
/// one per repo. Marks every entry in those repos as told, so each file is
/// named once. The files are left in place.
pub fn old_files_to_mention() -> Result<Vec<PathBuf>> {
    let mut entries = read()?;
    let found = take_old_files_to_mention(&mut entries);
    if !found.is_empty() {
        write(&entries)?;
    }
    Ok(found)
}

/// [`old_files_to_mention`] over a list of entries, without touching the
/// registry file.
pub fn take_old_files_to_mention(entries: &mut [RegistryEntry]) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = Vec::new();
    for entry in entries.iter_mut().filter(|e| !e.old_file_mentioned) {
        let old = sidecar::sidecar_path(&entry.repo_root);
        if old.is_file() {
            entry.old_file_mentioned = true;
            if !found.contains(&old) {
                found.push(old);
            }
        }
    }
    found
}

/// The CLI's one-time message about an old per-repo file.
pub fn old_file_message(old: &std::path::Path) -> String {
    format!(
        "Statecraft no longer uses {}. Design systems on this computer are listed in {}. \
         You can delete the old file.",
        old.display(),
        registry_path()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|_| REGISTRY_FILENAME.to_string()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(root: &std::path::Path, ws: &str, slug: &str) -> RegistryEntry {
        RegistryEntry {
            workspace_id: ws.into(),
            slug: slug.into(),
            repo_root: root.to_path_buf(),
            ..Default::default()
        }
    }

    fn write_old_file(root: &std::path::Path, body: &str) {
        fs::create_dir_all(root.join(".statecraft")).unwrap();
        fs::write(root.join(".statecraft/live.json"), body).unwrap();
    }

    const OLD: &str = r#"{"version":2,"designSystems":[
        {"workspaceId":"ws_a","slug":"ui","manifestPath":"./packages/ui/statecraft.yaml","createdAt":1714003200000},
        {"workspaceId":"ws_b","slug":"ui","manifestPath":"./other.yaml","createdAt":1}
    ]}"#;

    #[test]
    fn an_old_entry_takes_its_manifest_path_from_the_old_file_once() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write_old_file(root, OLD);
        let mut entries = vec![entry(root, "ws_a", "ui"), entry(root, "ws_b", "ui")];
        assert!(migrate_from_old_files(&mut entries));
        assert_eq!(entries[0].manifest_path.as_deref(), Some("./packages/ui/statecraft.yaml"));
        assert_eq!(entries[0].created_at, Some(1714003200000.0));
        assert_eq!(entries[1].manifest_path.as_deref(), Some("./other.yaml"));
        assert_eq!(entries[0].manifest_abs(), Some(root.join("./packages/ui/statecraft.yaml")));

        // Once moved, the old file is not read again, and it is left in place.
        fs::write(root.join(".statecraft/live.json"), "not json").unwrap();
        assert!(!migrate_from_old_files(&mut entries));
        assert!(root.join(".statecraft/live.json").exists());
    }

    #[test]
    fn a_new_entry_never_reads_the_repo() {
        let tmp = tempfile::tempdir().unwrap();
        let mut e = entry(tmp.path(), "ws_a", "ui");
        e.manifest_path = Some("./statecraft.yaml".into());
        write_old_file(tmp.path(), OLD);
        let mut entries = vec![e];
        assert!(!migrate_from_old_files(&mut entries));
        assert_eq!(entries[0].manifest_path.as_deref(), Some("./statecraft.yaml"));
    }

    #[test]
    fn an_entry_with_no_old_file_stays_without_a_manifest_path() {
        let tmp = tempfile::tempdir().unwrap();
        let mut entries = vec![entry(tmp.path(), "ws_a", "ui")];
        assert!(!migrate_from_old_files(&mut entries));
        assert_eq!(entries[0].manifest_path, None);
    }

    #[test]
    fn each_old_file_is_mentioned_once() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write_old_file(root, OLD);
        let mut entries = vec![entry(root, "ws_a", "ui"), entry(root, "ws_b", "ui")];
        let found = take_old_files_to_mention(&mut entries);
        assert_eq!(found, vec![root.join(".statecraft/live.json")]);
        assert!(entries.iter().all(|e| e.old_file_mentioned));
        assert!(take_old_files_to_mention(&mut entries).is_empty());
        assert!(root.join(".statecraft/live.json").exists(), "the old file is left in place");
    }

    #[test]
    fn the_registry_round_trips_the_new_fields() {
        let e = RegistryEntry {
            workspace_id: "ws".into(),
            slug: "ui".into(),
            repo_root: "/r".into(),
            manifest_path: Some("./statecraft.yaml".into()),
            created_at: Some(2.0),
            old_file_mentioned: false,
        };
        let json = serde_json::to_string(&e).unwrap();
        assert!(!json.contains("oldFileMentioned"), "{json}");
        let back: RegistryEntry = serde_json::from_str(&json).unwrap();
        assert_eq!(back, e);
        // An entry written by an older version still parses.
        let old: RegistryEntry =
            serde_json::from_str(r#"{"workspaceId":"ws","slug":"ui","repoRoot":"/r"}"#).unwrap();
        assert_eq!(old.manifest_path, None);
    }
}
