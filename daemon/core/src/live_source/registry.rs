//! Per-machine registry of `kind: live` design-system sidecars, used by the
//! daemon to discover repos to watch on startup. Lives at
//! `<state-dir>/live-sources.json` (i.e. `~/.statecraft/` for prod and
//! `~/.statecraft-dev/` for dev, sharing dirs with auth.json + session.txt
//! via [`crate::auth::state_dir`]) so a dev daemon never trips over a prod
//! daemon's registration and vice versa.
//!
//! Registry shape (a flat array, one entry per (workspace, slug) pair):
//!
//! ```json
//! [
//!   { "workspaceId": "j5701y…", "slug": "acme-ui",
//!     "repoRoot": "/Users/sam/code/acme" }
//! ]
//! ```
//!
//! When the engineer moves a repo, the recorded `repoRoot` goes stale; the
//! daemon detects this on next reconcile, logs a hand-off hint, and skips the
//! entry rather than silently dropping the registration.

use std::fs;
use std::path::PathBuf;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::auth::state_dir;

pub const REGISTRY_FILENAME: &str = "live-sources.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RegistryEntry {
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    pub slug: String,
    /// Absolute path to the repo root (the directory containing
    /// `.statecraft/local.json`).
    #[serde(rename = "repoRoot")]
    pub repo_root: PathBuf,
}

pub fn registry_path() -> Result<PathBuf> {
    Ok(state_dir()?.join(REGISTRY_FILENAME))
}

pub fn read() -> Result<Vec<RegistryEntry>> {
    let path = registry_path()?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let bytes = fs::read(&path).with_context(|| format!("reading {}", path.display()))?;
    let parsed: Vec<RegistryEntry> = serde_json::from_slice(&bytes)
        .with_context(|| format!("parsing {}", path.display()))?;
    Ok(parsed)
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
