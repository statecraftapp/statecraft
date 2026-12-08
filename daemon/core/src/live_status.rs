//! `<state-dir>/live-status.json`: what each workspace engine knows about its
//! design systems, published by the sync process for the desktop app.
//!
//! The desktop app's design-systems panel used to read this straight off the
//! engines in its own process. Sync now runs as `statecraft sync`, so the
//! process with the engines writes the rows here (at most every 250ms per
//! engine, and only when they change) and the desktop app reads and watches
//! the file. Same reasoning as `daemon_status`: a file, not a socket.

use std::path::PathBuf;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::workspace_sync_engine::DsRowSnapshot;

const FILE_NAME: &str = "live-status.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveStatus {
    pub pid: u32,
    pub workspaces: Vec<LiveWorkspace>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveWorkspace {
    pub workspace_id: String,
    pub slug: String,
    pub name: String,
    /// `<sync-root>/<ws-slug>/_design-systems`.
    pub ds_folder: PathBuf,
    pub rows: Vec<DsRowSnapshot>,
}

pub fn path() -> Option<PathBuf> {
    crate::auth::state_dir().ok().map(|d| d.join(FILE_NAME))
}

/// Atomic write: temp file in the same directory, then rename.
pub fn write(status: &LiveStatus) -> Result<()> {
    let path = path().context("no state dir for live status")?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(status)?)
        .with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, &path).with_context(|| format!("renaming into {}", path.display()))?;
    Ok(())
}

pub fn read() -> Option<LiveStatus> {
    let raw = std::fs::read_to_string(path()?).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn clear() {
    if let Some(p) = path() {
        let _ = std::fs::remove_file(p);
    }
}

/// Modification time, for a reader polling for changes.
pub fn modified() -> Option<std::time::SystemTime> {
    std::fs::metadata(path()?).ok()?.modified().ok()
}
