//! Manual "rebuild now" trigger shared by the CLI's `statecraft live build`
//! verb and the tray's per-row Rebuild button.
//!
//! The mechanism is intentionally tiny: bump the mtime of the registered
//! manifest file. The daemon's workspace watcher already debounces and
//! fires `schedule_live_build` on any source change inside a watched repo,
//! so a synthetic touch is enough to nudge a build without inventing new
//! IPC.
//!
//! Resolution is `(workspace_id, slug)` → registry → repo_root → sidecar
//! entry → absolute `statecraft.yaml` path. Failures (slug not registered
//! on this machine, sidecar missing, manifest path no longer exists)
//! surface as `anyhow::Error` so both the CLI and the tray can render them.
//!
//! Caveat: if the daemon isn't running, the touch is harmless. The
//! resume-on-startup mtime walk in `build_loop` will pick it up on next
//! daemon start. If the daemon is running but hasn't yet added the repo
//! to its watcher (just-imported case), the reconcile loop in
//! `workspace_watcher` adds the watch and also calls `schedule_live_build`
//! directly via the issue-1 wire, so that path does not depend on the
//! touch alone.
//!
//! ## Saying that a human asked
//!
//! An mtime bump is byte-identical to a source save, so the watcher cannot tell
//! a `statecraft live build` from a formatter pass. A build the user asked for
//! therefore queued behind the backlog and, on a repo that had failed three
//! times, waited out an exponential backoff of up to five minutes (issue #265).
//! So the touch also drops a marker file, and the watcher consumes it when the
//! matching build event arrives.
//!
//! A file rather than a channel because the two ends are separate processes:
//! the CLI is short-lived and the tray's Rebuild button goes through this same
//! function, so neither holds the engine. The marker is consumed rather than
//! compared, because one request should buy one build, and it is time-bounded
//! so a marker left behind while the daemon was down doesn't silently promote
//! the next unrelated save weeks later.

use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use anyhow::{bail, Context, Result};

use super::{registry, sidecar};
use crate::auth;


/// Directory holding one marker per outstanding manual build request.
const REQUEST_DIR: &str = "live-build-requests";

/// How long a marker may sit unclaimed. Comfortably longer than the watcher's
/// 150ms debounce plus the 500ms build debounce, and far shorter than the gap
/// that makes a leftover marker meaningless.
const REQUEST_TTL: Duration = Duration::from_secs(60);

/// One marker path per `(workspace, slug)`. Both halves are already constrained
/// to identifier-ish characters, but anything else is folded to `_` rather than
/// trusted, since this becomes a filesystem path.
fn request_path(workspace_id: &str, slug: &str) -> Option<PathBuf> {
    let safe = |s: &str| -> String {
        s.chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect()
    };
    Some(
        auth::state_dir()
            .ok()?
            .join(REQUEST_DIR)
            .join(format!("{}__{}", safe(workspace_id), safe(slug))),
    )
}

/// Record that a human asked for this slug to be rebuilt.
///
/// Best-effort: a failure here costs the build its priority lane, not the
/// build, so it warns rather than propagating.
fn mark_requested(workspace_id: &str, slug: &str) {
    let Some(path) = request_path(workspace_id, slug) else {
        return;
    };
    if let Some(parent) = path.parent() {
        if let Err(err) = std::fs::create_dir_all(parent) {
            tracing::warn!("couldn't create {}: {err:#}", parent.display());
            return;
        }
    }
    if let Err(err) = std::fs::write(&path, b"") {
        tracing::warn!("couldn't mark {slug} as a manual build request: {err:#}");
    }
}

/// Claim an outstanding manual request for `(workspace_id, slug)`, if there is
/// a fresh one. Removes the marker either way, so a stale marker is spent
/// rather than left to promote some later save.
pub fn take_manual_request(workspace_id: &str, slug: &str) -> bool {
    let Some(path) = request_path(workspace_id, slug) else {
        return false;
    };
    let Ok(meta) = std::fs::metadata(&path) else {
        return false;
    };
    let fresh = meta
        .modified()
        .ok()
        .and_then(|m| SystemTime::now().duration_since(m).ok())
        .is_some_and(|age| age <= REQUEST_TTL);
    let _ = std::fs::remove_file(&path);
    if fresh {
        tracing::debug!("[{workspace_id}] {slug}: claiming a manual build request");
    }
    fresh
}

/// Look up the manifest file for `(workspace_id, slug)` and bump its mtime.
/// Returns the absolute manifest path so callers can echo it back to the user.
pub fn touch_entry_for_slug(workspace_id: &str, slug: &str) -> Result<PathBuf> {
    let registry_entries = registry::for_workspace(workspace_id)
        .context("reading live-sources registry")?;
    let registry_entry = registry_entries
        .into_iter()
        .find(|e| e.slug == slug)
        .ok_or_else(|| {
            anyhow::anyhow!(
                "slug `{slug}` isn't registered on this machine for workspace `{workspace_id}` \
                 (looked in `live-sources.json`). If you registered on another machine, run \
                 `statecraft live register` here first."
            )
        })?;

    let sidecar_doc = sidecar::read(&registry_entry.repo_root)
        .with_context(|| {
            format!(
                "reading sidecar at {}",
                sidecar::sidecar_path(&registry_entry.repo_root).display()
            )
        })?
        .ok_or_else(|| {
            anyhow::anyhow!(
                "no sidecar at {} — the registry points here but the file is missing. \
                 Re-run `statecraft live register` to recreate it.",
                sidecar::sidecar_path(&registry_entry.repo_root).display()
            )
        })?;

    let entry = sidecar_doc
        .design_systems
        .iter()
        .find(|e| {
            e.workspace_id.as_deref() == Some(workspace_id) && e.slug == slug
        })
        .ok_or_else(|| {
            anyhow::anyhow!(
                "sidecar at {} has no entry for workspace `{workspace_id}` / slug `{slug}`",
                sidecar::sidecar_path(&registry_entry.repo_root).display()
            )
        })?;

    let manifest_abs = registry_entry.repo_root.join(&entry.manifest_path);
    if !manifest_abs.exists() {
        bail!(
            "manifest {} doesn't exist on disk (sidecar's `manifestPath: \"{}\"` is stale). \
             Re-run `statecraft live register --manifest <path>` to repoint it.",
            manifest_abs.display(),
            entry.manifest_path,
        );
    }

    // Before the touch, so the marker is already on disk when the watcher
    // dispatches the event it is about.
    mark_requested(workspace_id, slug);

    bump_mtime(&manifest_abs).with_context(|| {
        format!("bumping mtime on {}", manifest_abs.display())
    })?;

    Ok(manifest_abs)
}

/// Metadata-only touch. Verified (macOS FSEvents via notify, #172 repro)
/// to reach the workspace watcher. The historical "nudge does nothing"
/// failure was the watcher's yaml-extension dispatch swallowing manifest
/// events (`workspace_watcher::classify_event`) rather than a missing event.
fn bump_mtime(path: &Path) -> std::io::Result<()> {
    let file = OpenOptions::new().append(true).open(path)?;
    file.set_modified(SystemTime::now())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_path_is_scoped_and_filesystem_safe() {
        // The two halves come from a Convex id and a slug, both already
        // identifier-ish. This becomes a path, so anything that could walk
        // out of the directory is folded away rather than trusted.
        let p = request_path("ws123", "../../etc/passwd").expect("state dir");
        let name = p.file_name().unwrap().to_string_lossy().to_string();
        assert!(!name.contains('/'), "no separator survives: {name}");
        assert!(!name.contains(".."), "no traversal survives: {name}");
        assert!(name.starts_with("ws123__"), "still scoped to the workspace: {name}");

        // Two slugs in one workspace never collide.
        let a = request_path("ws123", "bazaar").unwrap();
        let b = request_path("ws123", "northwind").unwrap();
        assert_ne!(a, b);
        // Nor does one slug across two workspaces: the same repo can be
        // registered in several, and only the one asked for should jump.
        let c = request_path("ws456", "bazaar").unwrap();
        assert_ne!(a, c);
    }

    #[test]
    fn a_request_is_spent_by_the_first_build_that_claims_it() {
        // One request buys one promoted build. Without this, a single
        // `live build` would promote every save for the next minute.
        let slug = format!("sc265-consume-{}", std::process::id());
        mark_requested("ws-test", &slug);
        assert!(take_manual_request("ws-test", &slug), "the first claim wins");
        assert!(
            !take_manual_request("ws-test", &slug),
            "and there is nothing left for the next save to claim",
        );
    }

    #[test]
    fn an_unclaimed_request_expires_rather_than_lingering() {
        // A marker left behind because the daemon was down must not promote
        // some unrelated save whenever the daemon next comes up. Stale is still
        // consumed, so it can't sit there being re-tested forever.
        let slug = format!("sc265-stale-{}", std::process::id());
        mark_requested("ws-test", &slug);
        let path = request_path("ws-test", &slug).expect("state dir");
        let stale = SystemTime::now() - (REQUEST_TTL + Duration::from_secs(30));
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(stale)
            .unwrap();

        assert!(!take_manual_request("ws-test", &slug), "too old to claim");
        assert!(!path.exists(), "and spent, not left to be re-tested");
    }

    #[test]
    fn no_request_at_all_is_not_a_manual_build() {
        let slug = format!("sc265-absent-{}", std::process::id());
        assert!(!take_manual_request("ws-test", &slug));
    }
}
