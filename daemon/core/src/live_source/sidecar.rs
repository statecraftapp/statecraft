//! Read the old per-repo `<repo>/.statecraft/live.json` file.
//!
//! Older versions wrote this file into the user's repo to record which
//! `kind: live` design systems it publishes and where each `statecraft.yaml`
//! is. Statecraft now keeps that in the per-machine registry
//! (`live-sources.json`, see [`super::registry`]) and writes nothing into the
//! repo. This module only reads the old file, so that
//! [`super::registry::read`] can move an existing registration across once.
//! Nothing here writes or deletes it.
//!
//! Old file shape:
//!
//! ```json
//! {
//!   "version": 2,
//!   "designSystems": [
//!     { "workspaceId": "j5701y…",
//!       "slug": "acme-ui",
//!       "manifestPath": "./statecraft.yaml",
//!       "createdAt": 1714003200000 }
//!   ]
//! }
//! ```
//!
//! The module also holds the Tailwind-mode and CSS-engine normalisers that
//! the CLI and manifest generator share.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

pub const SIDECAR_DIR: &str = ".statecraft";
pub const SIDECAR_FILENAME: &str = "live.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Sidecar {
    pub version: u32,
    #[serde(rename = "designSystems")]
    pub design_systems: Vec<SidecarEntry>,
}

/// One registration in the old file.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SidecarEntry {
    #[serde(rename = "workspaceId", default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub slug: String,
    /// Repo-relative path to this design system's `statecraft.yaml`.
    #[serde(rename = "manifestPath")]
    pub manifest_path: String,
    /// Epoch milliseconds captured at registration. Display only.
    #[serde(rename = "createdAt")]
    pub created_at: f64,
}

/// Canonical accepted values for a Tailwind mode string. Centralised so
/// CLI parsing and the manifest generator all check against the same set.
pub const TAILWIND_MODES: &[&str] = &["v3", "v4", "none"];

/// Normalise a user-supplied tailwind mode string. Accepts any casing of
/// `v3` / `v4` / `none` and trims whitespace. Returns `Err` for anything
/// else so a typo at the CLI is rejected before it lands in the manifest.
pub fn normalise_tailwind_mode(raw: &str) -> Result<String> {
    let trimmed = raw.trim().to_lowercase();
    if !TAILWIND_MODES.contains(&trimmed.as_str()) {
        anyhow::bail!(
            "tailwind mode `{trimmed}` is not supported — pick one of {}",
            TAILWIND_MODES.join(" | "),
        );
    }
    Ok(trimmed)
}

/// Normalise a user-supplied CSS-in-JS engine string. Accepts any casing
/// of the registered ids plus `none` / empty (both collapse to
/// `Ok(None)`). Thin wrapper around
/// [`crate::importer::css_engines::normalise_id`] so CLI parsing and the
/// manifest generator share one source of truth for the accepted set.
pub fn normalise_css_engine(raw: &str) -> Result<Option<String>> {
    crate::importer::css_engines::normalise_id(raw).map_err(anyhow::Error::msg)
}

/// Where an older version wrote the file for `repo_root`.
pub fn sidecar_path(repo_root: &Path) -> PathBuf {
    repo_root.join(SIDECAR_DIR).join(SIDECAR_FILENAME)
}

/// Read the old file in `repo_root`. `Ok(None)` when there is none.
pub fn read(repo_root: &Path) -> Result<Option<Sidecar>> {
    let path = sidecar_path(repo_root);
    if !path.exists() {
        return Ok(None);
    }
    let bytes = fs::read(&path).with_context(|| format!("reading {}", path.display()))?;
    let parsed: Sidecar = serde_json::from_slice(&bytes)
        .with_context(|| format!("parsing {}", path.display()))?;
    Ok(Some(parsed))
}

/// The old file's entry for `(workspace_id, slug)` in `repo_root`. `None` when
/// there is no file, it cannot be read, or it has no such entry.
pub fn read_entry(repo_root: &Path, workspace_id: &str, slug: &str) -> Option<SidecarEntry> {
    let sidecar = match read(repo_root) {
        Ok(s) => s?,
        Err(err) => {
            tracing::warn!("{err:#}");
            return None;
        }
    };
    sidecar
        .design_systems
        .into_iter()
        .find(|e| e.slug == slug && e.workspace_id.as_deref() == Some(workspace_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_entry_matches_workspace_and_slug() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert!(read_entry(root, "ws", "ui").is_none());
        fs::create_dir_all(root.join(".statecraft")).unwrap();
        fs::write(
            sidecar_path(root),
            r#"{"version":2,"designSystems":[
                {"workspaceId":"ws_a","slug":"ui","manifestPath":"./a.yaml","createdAt":1},
                {"workspaceId":"ws_b","slug":"ui","manifestPath":"./b.yaml","createdAt":2}
            ]}"#,
        )
        .unwrap();
        assert_eq!(read_entry(root, "ws_b", "ui").unwrap().manifest_path, "./b.yaml");
        assert!(read_entry(root, "ws_c", "ui").is_none());
        fs::write(sidecar_path(root), "not json").unwrap();
        assert!(read_entry(root, "ws_a", "ui").is_none());
    }

    #[test]
    fn normalise_tailwind_mode_accepts_three_values() {
        assert_eq!(normalise_tailwind_mode("v3").unwrap(), "v3");
        assert_eq!(normalise_tailwind_mode("V4").unwrap(), "v4");
        assert_eq!(normalise_tailwind_mode("  none  ").unwrap(), "none");
        assert!(normalise_tailwind_mode("v5").is_err());
        assert!(normalise_tailwind_mode("").is_err());
    }
}
