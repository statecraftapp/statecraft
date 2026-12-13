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

use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use nix::fcntl::{Flock, FlockArg};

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
    read_at(&registry_path()?)
}

/// [`read`] for the registry at `path`. The file is replaced in one rename,
/// so a read never sees half a file and needs no lock. Only the move from the
/// old per-repo files writes, and it takes the lock and reads again first, so
/// it cannot overwrite an entry another process has just added.
fn read_at(path: &Path) -> Result<Vec<RegistryEntry>> {
    let parsed = read_file(path)?;
    if !parsed.iter().any(|e| e.manifest_path.is_none()) {
        return Ok(parsed);
    }
    let mut out = parsed;
    let saved = update_at(path, |entries| {
        let changed = migrate_from_old_files(entries);
        out = entries.clone();
        changed
    });
    if let Err(err) = saved {
        tracing::warn!("saving manifest paths moved from .statecraft/live.json: {err:#}");
        migrate_from_old_files(&mut out);
    }
    Ok(out)
}

/// The entries in the file at `path`, as they are. No file means none.
fn read_file(path: &Path) -> Result<Vec<RegistryEntry>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let bytes = fs::read(path).with_context(|| format!("reading {}", path.display()))?;
    serde_json::from_slice(&bytes).with_context(|| format!("parsing {}", path.display()))
}

/// Hold the registry's lock file, `live-sources.json.lock`, until the value is
/// dropped. `flock` is released by the kernel when the process exits, so a
/// crash never leaves it held. `None` when the lock cannot be taken, for
/// example on a filesystem without `flock`: the change then goes ahead
/// unlocked rather than not at all.
fn lock(path: &Path) -> Option<Flock<File>> {
    let lock_path = path.with_extension("json.lock");
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|err| tracing::debug!("registry lock: opening {} failed: {err}", lock_path.display()))
        .ok()?;
    Flock::lock(file, FlockArg::LockExclusive)
        .map_err(|(_, errno)| tracing::debug!("registry lock: flock failed: {errno}"))
        .ok()
}

/// Read, change and save the registry at `path` under its lock, so two
/// processes that change it at once both keep their change. `change` returns
/// whether it changed anything. The file is saved only when it did.
fn update_at(path: &Path, change: impl FnOnce(&mut Vec<RegistryEntry>) -> bool) -> Result<bool> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    let _lock = lock(path);
    let mut entries = read_file(path)?;
    // Entries written by an older version get their manifest path here too,
    // so a change never saves an entry that is missing one it could have.
    let migrated = migrate_from_old_files(&mut entries);
    let changed = change(&mut entries);
    if changed || migrated {
        write_at(path, &entries)?;
    }
    Ok(changed)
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

/// Replace the whole registry. Prefer a change made under the lock, such as
/// [`upsert`] or [`remove`].
pub fn write(entries: &[RegistryEntry]) -> Result<()> {
    write_at(&registry_path()?, entries)
}

/// Write to a new file beside the registry, then rename it into place. A
/// reader sees the old file or the new one, never half of either.
fn write_at(path: &Path, entries: &[RegistryEntry]) -> Result<()> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    let body = serde_json::to_string_pretty(entries).context("serializing registry")?;
    let tmp = path.with_extension(format!(
        "json.tmp-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    fs::write(&tmp, body).with_context(|| format!("writing {}", tmp.display()))?;
    fs::rename(&tmp, path).map_err(|err| {
        let _ = fs::remove_file(&tmp);
        err
    }).with_context(|| format!("replacing {}", path.display()))?;
    Ok(())
}

/// Insert or replace by `(workspaceId, slug)`.
pub fn upsert(entry: RegistryEntry) -> Result<()> {
    upsert_at(&registry_path()?, entry)
}

fn upsert_at(path: &Path, entry: RegistryEntry) -> Result<()> {
    update_at(path, |entries| {
        if let Some(existing) = entries
            .iter_mut()
            .find(|e| e.workspace_id == entry.workspace_id && e.slug == entry.slug)
        {
            *existing = entry;
        } else {
            entries.push(entry);
        }
        true
    })?;
    Ok(())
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
    update_at(&registry_path()?, |entries| {
        let before = entries.len();
        entries.retain(|e| !(e.workspace_id == workspace_id && e.slug == slug));
        entries.len() != before
    })
}

/// Old `<repo>/.statecraft/live.json` files the user has not been told about,
/// one per repo. Marks every entry in those repos as told, so each file is
/// named once. The files are left in place.
pub fn old_files_to_mention() -> Result<Vec<PathBuf>> {
    let mut found = Vec::new();
    update_at(&registry_path()?, |entries| {
        found = take_old_files_to_mention(entries);
        !found.is_empty()
    })?;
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

    /// Two processes that register at once both keep their entry. Threads
    /// with their own file handles stand in for the processes: `flock` locks
    /// per open file, so it blocks between them the same way.
    #[test]
    fn registrations_made_at_once_are_all_kept() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join(REGISTRY_FILENAME);
        let threads: Vec<_> = (0..8)
            .map(|i| {
                let path = path.clone();
                std::thread::spawn(move || {
                    for j in 0..10 {
                        let mut e = entry(Path::new("/r"), "ws", &format!("ui-{i}-{j}"));
                        e.manifest_path = Some("./statecraft.yaml".into());
                        upsert_at(&path, e).unwrap();
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        assert_eq!(read_at(&path).unwrap().len(), 80);
        // Every write went through a temporary file that was renamed into place.
        let left: Vec<_> = fs::read_dir(tmp.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".tmp-"))
            .collect();
        assert!(left.is_empty(), "{left:?}");
    }

    /// A read that moves manifest paths over from the old per-repo files saves
    /// them, and keeps an entry added since the file was first read.
    #[test]
    fn the_move_from_old_files_saves_under_the_lock() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        write_old_file(&root, OLD);
        let path = tmp.path().join(REGISTRY_FILENAME);
        write_at(&path, &[entry(&root, "ws_a", "ui")]).unwrap();
        let read = read_at(&path).unwrap();
        assert_eq!(read[0].manifest_path.as_deref(), Some("./packages/ui/statecraft.yaml"));
        // Saved, so the old file is not needed again.
        assert_eq!(read_file(&path).unwrap()[0].manifest_path.as_deref(), Some("./packages/ui/statecraft.yaml"));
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
