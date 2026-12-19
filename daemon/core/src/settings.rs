//! Per-machine settings shared across the tray app and the CLI.
//!
//! `folder` is the sync root the tray (or `statecraft sync`) materialises
//! projects into; `deployment` points every binary at a deployment other
//! than the compiled-in one (see `deployment.rs`). Persisted at
//! `<state-dir>/settings.json` so both binaries (and prod / dev builds)
//! stay isolated through the existing `auth::state_dir()` split.
//!
//! Settings are advisory, so both readers and writers tolerate a
//! missing or malformed file by returning `None` or erroring soft.
//! The `import` CLI verb uses [`load_sync_folder`] to
//! print a fully-resolved `_status.md` path when the user has already
//! configured a sync folder; the tray uses the same fns at startup
//! and from `choose_folder`.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

use crate::auth;

fn settings_path() -> Option<PathBuf> {
    auth::state_dir().ok().map(|d| d.join("settings.json"))
}

/// Read the sync folder the user previously configured (via the tray's
/// "Choose folder…" or `statecraft sync <folder>`). Returns `None`
/// if the settings file is missing, unreadable, or doesn't carry a
/// `folder` key. Never errors, since settings are advisory.
pub fn load_sync_folder() -> Option<PathBuf> {
    let p = settings_path()?;
    let raw = std::fs::read_to_string(p).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.get("folder")
        .and_then(|v| v.as_str())
        .map(PathBuf::from)
}

/// Persist the sync folder. Used by the tray when the user picks one in
/// the "Choose folder…" dialog. Writes the file pretty-printed for
/// hand-editability, keeping every other key.
pub fn save_sync_folder(folder: &Path) -> Result<()> {
    set_key("folder", Some(serde_json::json!(folder.to_string_lossy())))
}

/// The person chose this sync folder just now. Saves it, and lets sync use it
/// even if an earlier sync folder at the same place had a marker that is gone.
pub fn choose_sync_folder(folder: &Path) -> Result<()> {
    save_sync_folder(folder)?;
    crate::folder_links::accept_folder(folder)
}

/// Read one top-level key. `None` for a missing file, malformed file or
/// missing key, since settings are advisory.
pub fn load_key(key: &str) -> Option<serde_json::Value> {
    let p = settings_path()?;
    let raw = std::fs::read_to_string(p).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.get(key).cloned()
}

/// Write (`Some`) or remove (`None`) one top-level key, keeping the others.
/// The file used to hold only `folder`, and `save_sync_folder` rewrote it
/// whole; with a second key (`deployment`) that would silently drop it.
pub fn set_key(key: &str, value: Option<serde_json::Value>) -> Result<()> {
    let p = settings_path().context("no settings path")?;
    let mut val: serde_json::Value = match std::fs::read_to_string(&p) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_else(|_| serde_json::json!({})),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
        Err(e) => return Err(e).with_context(|| format!("reading {}", p.display())),
    };
    if !val.is_object() {
        val = serde_json::json!({});
    }
    let obj = val.as_object_mut().expect("object");
    match value {
        Some(v) => {
            obj.insert(key.to_string(), v);
        }
        None => {
            if obj.remove(key).is_none() {
                return Ok(());
            }
        }
    }
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&p, serde_json::to_string_pretty(&val)?)
        .with_context(|| format!("writing {}", p.display()))?;
    Ok(())
}

/// Remove the `folder` key from settings.json. Idempotent: a missing
/// file or missing key is a no-op success. Preserves any other keys so
/// future settings stay intact.
pub fn clear_sync_folder() -> Result<()> {
    set_key("folder", None)
}
