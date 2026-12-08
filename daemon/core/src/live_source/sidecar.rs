//! Read/write/upsert the per-repo `<repo>/.statecraft/live.json` sidecar
//! that records which `kind: live` design systems an engineer's repo is
//! publishing, and where each one's `statecraft.yaml` manifest lives.
//!
//! As of issue #49 the sidecar is a thin pointer: build config no
//! longer lives here. The manifest (`statecraft.yaml`) is the single
//! source of truth for the build, read identically by the desktop daemon
//! on every rebuild and by `statecraft publish` from CI. The sidecar only
//! records the `(workspaceId, slug)` registration and the repo-relative
//! path to that DS's manifest.
//!
//! Sidecar shape (one per repo, gitignored):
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
//! Paths inside the sidecar are repo-relative so `git mv` of the repo doesn't
//! break the registration. Each entry carries its own `workspaceId`, so
//! the same repo can publish to multiple workspaces (e.g. a personal
//! sandbox + a team workspace) without conflict. Within a single
//! `(workspaceId, slug)` pair, [`upsert_entry`] replaces in place rather
//! than appending: same-slug-same-workspace is treated as an update.
//!
//! `workspaceId` lives on each entry. (A long-retired layout kept a single
//! top-level `workspaceId` for all entries; that shim has been removed.)
//!
//! All functions are pure I/O over the filesystem; no Convex calls or async.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

pub const SIDECAR_DIR: &str = ".statecraft";
pub const SIDECAR_FILENAME: &str = "live.json";
pub const SIDECAR_VERSION: u32 = 2;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Sidecar {
    pub version: u32,
    #[serde(rename = "designSystems")]
    pub design_systems: Vec<SidecarEntry>,
}

/// A thin registration pointer. Build config lives in the manifest at
/// `manifest_path`, not here (issue #49).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SidecarEntry {
    /// Workspace this DS publishes to. Set by [`upsert_entry`] and always
    /// emitted on [`write`]; `Option` only so the field can be filled in
    /// after the entry struct is constructed.
    #[serde(rename = "workspaceId", default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub slug: String,
    /// Repo-relative path to this DS's `statecraft.yaml` manifest (e.g.
    /// `./statecraft.yaml` or `./packages/ui/statecraft.yaml`). The daemon
    /// resolves it against the repo root and `load_manifest`s it on every
    /// rebuild; `statecraft publish` reads the same file from CI.
    #[serde(rename = "manifestPath")]
    pub manifest_path: String,
    /// Epoch milliseconds captured at `import` time. Display-only.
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

pub fn sidecar_path(repo_root: &Path) -> PathBuf {
    repo_root.join(SIDECAR_DIR).join(SIDECAR_FILENAME)
}

/// Read the sidecar at `<repo_root>/.statecraft/live.json`. Returns Ok(None)
/// when the file doesn't exist (a repo that hasn't been initialised yet).
/// Bubbles up parse errors so a corrupted sidecar fails loudly rather than
/// silently dropping the engineer's previous registrations.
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

/// Write a sidecar to disk. Stamps the current `SIDECAR_VERSION`; every
/// entry carries its own `workspaceId`.
pub fn write(repo_root: &Path, sidecar: &Sidecar) -> Result<()> {
    let dir = repo_root.join(SIDECAR_DIR);
    fs::create_dir_all(&dir).with_context(|| format!("creating {}", dir.display()))?;
    let path = sidecar_path(repo_root);
    let to_write = Sidecar {
        version: SIDECAR_VERSION,
        design_systems: sidecar.design_systems.clone(),
    };
    let body =
        serde_json::to_string_pretty(&to_write).context("serializing sidecar")?;
    fs::write(&path, body).with_context(|| format!("writing {}", path.display()))?;
    Ok(())
}

/// Strip the `(workspace_id, slug)` entry from the sidecar at `repo_root`.
/// Returns `Ok(true)` if a matching entry was removed and the sidecar
/// rewritten; `Ok(false)` when the sidecar didn't exist or didn't carry
/// that pair. Other workspaces' entries are left untouched.
pub fn strip_entry(repo_root: &Path, workspace_id: &str, slug: &str) -> Result<bool> {
    let Some(mut sc) = read(repo_root)
        .with_context(|| format!("reading sidecar at {}", sidecar_path(repo_root).display()))?
    else {
        return Ok(false);
    };
    let before = sc.design_systems.len();
    sc.design_systems.retain(|e| {
        !(e.slug == slug && e.workspace_id.as_deref() == Some(workspace_id))
    });
    if sc.design_systems.len() == before {
        return Ok(false);
    }
    write(repo_root, &sc).with_context(|| {
        format!("writing sidecar at {}", sidecar_path(repo_root).display())
    })?;
    Ok(true)
}

/// Append a new entry, or replace one with the same `(workspace_id, slug)`
/// pair. Returns the updated sidecar so the caller can act on it.
/// `entry.workspace_id` is set from the `workspace_id` argument; any value
/// already on the entry is overwritten so callers don't need to keep the
/// two in sync.
pub fn upsert_entry(
    repo_root: &Path,
    workspace_id: &str,
    mut entry: SidecarEntry,
) -> Result<Sidecar> {
    entry.workspace_id = Some(workspace_id.to_string());
    let mut sidecar = read(repo_root)?.unwrap_or_else(|| Sidecar {
        version: SIDECAR_VERSION,
        design_systems: Vec::new(),
    });
    if let Some(existing) = sidecar.design_systems.iter_mut().find(|e| {
        e.slug == entry.slug && e.workspace_id.as_deref() == Some(workspace_id)
    }) {
        *existing = entry;
    } else {
        sidecar.design_systems.push(entry);
    }
    write(repo_root, &sidecar)?;
    Ok(sidecar)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn make_entry(slug: &str) -> SidecarEntry {
        SidecarEntry {
            workspace_id: None,
            slug: slug.into(),
            manifest_path: "./statecraft.yaml".into(),
            created_at: 0.0,
        }
    }

    #[test]
    fn roundtrip_empty_then_upsert() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        assert!(read(root).unwrap().is_none());

        let entry = SidecarEntry {
            workspace_id: None,
            slug: "acme-ui".into(),
            manifest_path: "./packages/ui/statecraft.yaml".into(),
            created_at: 1714003200000.0,
        };
        let sidecar = upsert_entry(root, "ws_123", entry).unwrap();
        assert_eq!(sidecar.design_systems.len(), 1);
        assert_eq!(
            sidecar.design_systems[0].workspace_id.as_deref(),
            Some("ws_123"),
        );

        let reread = read(root).unwrap().unwrap();
        assert_eq!(reread.design_systems[0].slug, "acme-ui");
        assert_eq!(
            reread.design_systems[0].manifest_path,
            "./packages/ui/statecraft.yaml",
        );
        assert_eq!(
            reread.design_systems[0].workspace_id.as_deref(),
            Some("ws_123"),
        );
    }

    #[test]
    fn upsert_replaces_same_slug() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        upsert_entry(root, "ws_1", make_entry("ui")).unwrap();
        let mut updated = make_entry("ui");
        updated.manifest_path = "./other.yaml".into();
        let updated = upsert_entry(root, "ws_1", updated).unwrap();
        assert_eq!(updated.design_systems.len(), 1);
        assert_eq!(updated.design_systems[0].manifest_path, "./other.yaml");
    }

    #[test]
    fn thin_entry_serialises_minimally() {
        let entry = make_entry("x");
        let json = serde_json::to_string(&entry).unwrap();
        assert!(json.contains("manifestPath"), "got {json}");
        // No build fields leak into the thin sidecar.
        assert!(!json.contains("install"), "got {json}");
        assert!(!json.contains("tailwind"), "got {json}");
        assert!(!json.contains("cssEngine"), "got {json}");
        assert!(!json.contains("entry"), "got {json}");
    }

    #[test]
    fn normalise_tailwind_mode_accepts_three_values() {
        assert_eq!(normalise_tailwind_mode("v3").unwrap(), "v3");
        assert_eq!(normalise_tailwind_mode("V4").unwrap(), "v4");
        assert_eq!(normalise_tailwind_mode("  none  ").unwrap(), "none");
        assert!(normalise_tailwind_mode("v5").is_err());
        assert!(normalise_tailwind_mode("").is_err());
    }

    #[test]
    fn cross_workspace_registrations_coexist() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        upsert_entry(root, "ws_a", make_entry("x")).unwrap();
        let final_sidecar = upsert_entry(root, "ws_b", make_entry("y")).unwrap();
        assert_eq!(final_sidecar.design_systems.len(), 2);

        let reread = read(root).unwrap().unwrap();
        let slug_workspaces: Vec<_> = reread
            .design_systems
            .iter()
            .map(|e| (e.slug.as_str(), e.workspace_id.as_deref().unwrap()))
            .collect();
        assert!(slug_workspaces.contains(&("x", "ws_a")));
        assert!(slug_workspaces.contains(&("y", "ws_b")));
    }

    #[test]
    fn same_slug_in_two_workspaces_coexists() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        upsert_entry(root, "ws_a", make_entry("ui")).unwrap();
        upsert_entry(root, "ws_b", make_entry("ui")).unwrap();
        let reread = read(root).unwrap().unwrap();
        assert_eq!(reread.design_systems.len(), 2);
        let mut updated = make_entry("ui");
        updated.manifest_path = "./changed.yaml".into();
        upsert_entry(root, "ws_a", updated).unwrap();
        let reread = read(root).unwrap().unwrap();
        assert_eq!(reread.design_systems.len(), 2);
        let ws_a_entry = reread
            .design_systems
            .iter()
            .find(|e| e.workspace_id.as_deref() == Some("ws_a"))
            .unwrap();
        assert_eq!(ws_a_entry.manifest_path, "./changed.yaml");
    }

    #[test]
    fn strip_entry_removes_only_named_slug() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        upsert_entry(root, "ws", make_entry("a")).unwrap();
        upsert_entry(root, "ws", make_entry("b")).unwrap();
        let removed = strip_entry(root, "ws", "a").unwrap();
        assert!(removed);
        let reread = read(root).unwrap().unwrap();
        assert_eq!(reread.design_systems.len(), 1);
        assert_eq!(reread.design_systems[0].slug, "b");
        let removed_again = strip_entry(root, "ws", "a").unwrap();
        assert!(!removed_again);
    }

    #[test]
    fn strip_entry_no_sidecar_returns_false() {
        let tmp = TempDir::new().unwrap();
        let removed = strip_entry(tmp.path(), "ws", "a").unwrap();
        assert!(!removed);
    }
}
