//! Folder-per-project ↔ Y.Doc serialization.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde_json::{json, Value};
use similar::algorithms::{diff_slices, Algorithm, DiffHook};
use yrs::{
    Any, Array, Doc, GetString, Map, MapPrelim, MapRef, Out, ReadTxn, Text, TextPrelim, Transact,
};

use crate::jsx_sanitize::{collect_pids, sanitize_state_jsx};
use crate::yjs_schema::{
    each_state_map, find_state_index, get_comments, get_meta, get_snapshots, get_states,
    get_sticky_notes, get_transitions, map_number, map_string, map_string_opt, map_width,
    state_code_string, state_code_text, ORIGIN_LOCAL,
};

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct StateOrderEntry {
    pub id: String,
    pub name: String,
    pub slug: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub width: Option<Value>,
    // Artboard height in px. Unlike `width` (which can be the string `'auto'`),
    // height is always numeric, so `Option<f64>`.
    // Carried so an editor-set frame height survives the daemon round-trip
    // instead of being clobbered back to the 600 default on reconcile (#190).
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub height: Option<f64>,
}

/// Hidden per-project record of the slugs the daemon last wrote to disk,
/// stored at `<project_folder>/.sync-state.json`. A dotfile so the watcher's
/// `handle_path` ignores it. Loaded at startup by `adopt_orphans_from_disk`
/// to distinguish a never-synced orphan file (adopt it) from a slug the
/// editor or remote deliberately deleted (archive it rather than
/// resurrecting it).
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStateManifest {
    #[serde(default)]
    pub state_slugs: Vec<String>,
    /// Epoch-ms of the daemon's last disk write. Persisted so a restart can
    /// tell which on-disk files were edited after that write (that is, while
    /// the daemon was down) and re-ingest them instead of clobbering them with
    /// the just-pulled cloud copy (#189). Defaults to `0` on an old or missing
    /// manifest, the safe direction: every file is treated as possibly-newer,
    /// so the startup reconcile re-ingests rather than overwrites.
    #[serde(default)]
    pub last_write_ms: u64,
}

/// Filename of the known-slugs manifest, relative to the project folder.
const SYNC_STATE_FILE: &str = ".sync-state.json";

/// File extension for state source files based on the project's
/// framework. Vue projects get `.vue` so coding-agent editors (Cursor /
/// Claude Code / VS Code) treat the SFC source as Vue rather than mis-
/// applying JSX language servers / formatters. React stays on `.jsx`.
pub fn state_file_ext(framework: &str) -> &'static str {
    if framework == "vue" { "vue" } else { "jsx" }
}

/// True if `name` looks like a state source file we own (matches
/// either supported extension). Used by prune passes that need to find any
/// previously-written source file regardless of framework, which covers
/// the edge case where a project was synced before the Vue switchover and
/// stale `.jsx` files linger in a Vue project's states/.
fn is_state_source_file(name: &str) -> bool {
    name.ends_with(".jsx") || name.ends_with(".vue")
}

/// Read the project's framework from the yjs meta map and return the
/// state-file extension. Used by read-back paths that don't already have
/// the framework string in scope.
pub fn state_file_ext_from_doc(doc: &Doc) -> &'static str {
    let meta = get_meta(doc);
    let tx = doc.transact();
    let framework = map_string_opt(&tx, &meta, "framework").unwrap_or_else(|| "react".to_string());
    state_file_ext(&framework)
}

pub fn slugify(name: &str) -> String {
    let mut s = String::with_capacity(name.len());
    let mut prev_dash = true;
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            s.push(c.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash {
            s.push('-');
            prev_dash = true;
        }
    }
    while s.ends_with('-') {
        s.pop();
    }
    if s.is_empty() {
        "state".into()
    } else {
        s
    }
}

/// Roughly the inverse of `slugify`: make a Title-Case display name from a
/// slug, for use when an agent drops a `<slug>.jsx` into the sync folder without
/// pre-writing `_order.json`. Splits on `-` / `_`, capitalises each word,
/// collapses repeats. `"wandering-state"` → `"Wandering State"`.
pub fn title_case_from_slug(slug: &str) -> String {
    let parts: Vec<String> = slug
        .split(|c: char| c == '-' || c == '_')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let mut chars = p.chars();
            match chars.next() {
                Some(first) => {
                    first.to_ascii_uppercase().to_string() + chars.as_str()
                }
                None => String::new(),
            }
        })
        .collect();
    if parts.is_empty() {
        "Untitled state".into()
    } else {
        parts.join(" ")
    }
}

fn dedupe_slug(base: &str, taken: &HashSet<String>) -> String {
    if !taken.contains(base) {
        return base.into();
    }
    let mut i = 2u32;
    loop {
        let candidate = format!("{base}-{i}");
        if !taken.contains(&candidate) {
            return candidate;
        }
        i += 1;
    }
}

/// Derive (and reserve) the on-disk slug for a state Map, exactly as
/// `write_ydoc_to_folder` does. Shared so `adopt_orphans_from_disk` computes
/// byte-identical filenames and the two can never drift. Inserts the result
/// into `taken` for dedupe of the next element.
fn state_slug_dedup(id: &str, name: &str, taken: &mut HashSet<String>) -> String {
    let base = slugify(if name.is_empty() { id } else { name });
    let slug = dedupe_slug(&base, taken);
    taken.insert(slug.clone());
    slug
}

/// Write `contents` to `path` via tmp + rename so a crash never leaves a
/// half-written file.
pub fn atomic_write(path: &Path, contents: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
    }
    let tmp = path.with_extension(match path.extension() {
        Some(ext) => format!("{}.tmp", ext.to_string_lossy()),
        None => "tmp".into(),
    });
    std::fs::write(&tmp, contents).with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, path)
        .with_context(|| format!("renaming {} → {}", tmp.display(), path.display()))?;
    Ok(())
}

/// Move `<sync_root>/<relative>` aside into `<sync_root>/_archived/<relative>`,
/// timestamping the leaf so a project/workspace folder is never silently
/// destroyed when it disappears from the user's Convex view. They keep a
/// recoverable copy under `_archived/`. The reconcile loops call this for
/// projects/workspaces the user deleted or lost access to.
///
/// Returns `Ok(None)` when the source doesn't exist, which is a no-op.
/// Tries `fs::rename` first (instant on the same filesystem); on failure
/// (e.g. a cross-device `EXDEV`) it falls back to a recursive copy followed
/// by `remove_dir_all`, so the source is only removed after a successful
/// copy. The `_archived/` tree mirrors the source's parent layout, so a
/// project lands at `_archived/<ws-slug>/<proj-slug>-<stamp>/` and a whole
/// workspace at `_archived/<ws-slug>-<stamp>/`.
pub fn archive_folder(sync_root: &Path, relative: &Path) -> Result<Option<PathBuf>> {
    let src = sync_root.join(relative);
    if !src.exists() {
        return Ok(None);
    }
    let leaf = relative
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "folder".into());
    let parent = relative.parent().unwrap_or_else(|| Path::new(""));
    let dest_dir = sync_root.join("_archived").join(parent);
    std::fs::create_dir_all(&dest_dir)
        .with_context(|| format!("creating {}", dest_dir.display()))?;
    let dest = dest_dir.join(format!("{leaf}-{}", utc_stamp()));

    if std::fs::rename(&src, &dest).is_ok() {
        return Ok(Some(dest));
    }
    // Rename failed, most likely because the sync root and `_archived/`
    // straddle a filesystem boundary (`EXDEV`). Copy the tree, then remove the
    // source so we never delete without first relocating.
    copy_dir_recursive(&src, &dest)
        .with_context(|| format!("copying {} → {}", src.display(), dest.display()))?;
    std::fs::remove_dir_all(&src)
        .with_context(|| format!("removing {} after archive copy", src.display()))?;
    Ok(Some(dest))
}

/// Move a project's whole sync folder from `from` to `to`. Used when a project
/// is renamed while still "untitled" and its slug (and so its folder) changes
/// (see `projects.ts` `update`: slug-follows-name-until-real), so the on-disk
/// folder follows `untitled-project` → `checkout-flow` instead of going stale.
///
/// Mirrors `archive_folder`'s mechanics: `rename` first (instant on the same
/// filesystem), with a recursive copy + `remove_dir_all` fallback for a
/// cross-device `EXDEV` so the source is only removed after a successful copy.
/// Creates the destination's parent (the workspace folder) if needed. Errors if
/// `from` is missing or `to` already exists, so the caller can never clobber
/// another project's folder (slugs are unique, so this is defense-in-depth).
pub fn move_project_folder(from: &Path, to: &Path) -> Result<()> {
    if !from.exists() {
        anyhow::bail!("source {} does not exist", from.display());
    }
    if to.exists() {
        anyhow::bail!("destination {} already exists", to.display());
    }
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
    }
    if std::fs::rename(from, to).is_ok() {
        return Ok(());
    }
    copy_dir_recursive(from, to)
        .with_context(|| format!("copying {} → {}", from.display(), to.display()))?;
    std::fs::remove_dir_all(from)
        .with_context(|| format!("removing {} after move copy", from.display()))?;
    Ok(())
}

/// Recursively copy a directory tree (files + nested dirs). Used only as the
/// cross-device fallback in `archive_folder`.
fn copy_dir_recursive(src: &Path, dest: &Path) -> Result<()> {
    std::fs::create_dir_all(dest)
        .with_context(|| format!("creating {}", dest.display()))?;
    for entry in std::fs::read_dir(src).with_context(|| format!("reading {}", src.display()))? {
        let entry = entry?;
        let from = entry.path();
        let to = dest.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else {
            std::fs::copy(&from, &to)
                .with_context(|| format!("copying {} → {}", from.display(), to.display()))?;
        }
    }
    Ok(())
}

/// Move a pruned source file aside into
/// `<project_folder>/_trash/<sub>/<stem>-<stamp>.<ext>` instead of unlinking it,
/// so a stale-prune (issue #178: a file dropped while the watcher was dead is
/// not in the doc and would otherwise be hard-deleted) or any legitimate
/// delete/rename is always recoverable. `_trash/` is a 3-component relative
/// path the watcher's `handle_path` ignores, and `write_ydoc_to_folder` only
/// scans `states/`, so the archived copy stays inert.
///
/// Best-effort, mirroring `archive_folder`: `rename` first (instant on the same
/// filesystem), falling back to copy+remove on a cross-device `EXDEV`. The
/// stem is timestamped so repeated prunes of the same slug never collide.
///
/// Returns the archived copy's path relative to `project_folder` (for example
/// `_trash/states/home-20261221-143005.jsx`), or `None` when there was no file.
fn trash_file(project_folder: &Path, sub: &str, file_name: &str) -> Result<Option<String>> {
    let src = project_folder.join(sub).join(file_name);
    if !src.exists() {
        return Ok(None);
    }
    let dest_dir = project_folder.join("_trash").join(sub);
    std::fs::create_dir_all(&dest_dir)
        .with_context(|| format!("creating {}", dest_dir.display()))?;
    let dest_name = match file_name.rsplit_once('.') {
        Some((stem, ext)) => format!("{stem}-{}.{ext}", utc_stamp()),
        None => format!("{file_name}-{}", utc_stamp()),
    };
    let dest = dest_dir.join(&dest_name);
    let relative = format!("_trash/{sub}/{dest_name}");
    if std::fs::rename(&src, &dest).is_ok() {
        return Ok(Some(relative));
    }
    // Rename failed, likely because the sync root and `_trash/` straddle a
    // filesystem boundary. Copy, then remove the source so we never delete
    // without first relocating.
    std::fs::copy(&src, &dest)
        .with_context(|| format!("copying {} → {}", src.display(), dest.display()))?;
    std::fs::remove_file(&src)
        .with_context(|| format!("removing {} after trash copy", src.display()))?;
    Ok(Some(relative))
}

/// Last-resort safety net before `write_ydoc_to_folder` overwrites a source
/// file (#189). When the existing on-disk file is non-empty and differs from
/// the content we're about to write, archive the current copy to `_trash/`
/// first via [`trash_file`], so a cloud-wins write can never silently destroy
/// local content: the prior bytes are always recoverable. Returns true when an
/// archive copy was made.
///
/// In the healthy path the startup reconcile re-applies local-newer files into
/// the doc before writing, so disk == doc and this no-ops (no `_trash/` spam).
/// It fires only for a genuine clobber, as the residual net for any path that
/// still reaches a differing overwrite. Cheap: reads the file only when it
/// exists; skips entirely when bytes already match.
///
/// Returns the archived copy's path relative to `project_folder` when one was
/// made.
fn archive_before_overwrite(
    project_folder: &Path,
    sub: &str,
    file_name: &str,
    new_code: &str,
) -> Option<String> {
    let path = project_folder.join(sub).join(file_name);
    let existing = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(_) => return None, // no existing file → nothing to clobber
    };
    if existing.is_empty() || existing == new_code.as_bytes() {
        return None; // empty (handled by the failure-as-noop guard) or unchanged
    }
    match trash_file(project_folder, sub, file_name) {
        Ok(Some(relative)) => {
            tracing::warn!(
                "[serializer] archived differing local {sub}/{file_name} to _trash before overwrite (#189)"
            );
            Some(relative)
        }
        Ok(None) => None,
        Err(err) => {
            tracing::warn!(
                "[serializer] archive-before-overwrite failed for {sub}/{file_name}: {err:#}"
            );
            None
        }
    }
}

/// A local file that `write_ydoc_to_folder` replaced with the document's
/// version, after moving the local copy to `_trash/`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplacedFile {
    /// The file that was replaced, relative to the project folder, for
    /// example `states/home.jsx`.
    pub file: String,
    /// Where the local copy went, relative to the project folder, for example
    /// `_trash/states/home-20261221-143005.jsx`.
    pub trash: String,
}

/// What [`write_ydoc_to_folder_reporting`] did.
#[derive(Debug, Default)]
pub struct FolderWrite {
    /// Absolute paths written, for self-echo suppression on the watcher.
    pub written: HashSet<PathBuf>,
    /// Local files with different content that were moved to `_trash/` before
    /// being overwritten. Pruned files (states no longer in the document) are
    /// not listed.
    pub replaced: Vec<ReplacedFile>,
}

/// `YYYYMMDD-HHMMSS` in UTC. The daemon deliberately avoids a `chrono`
/// dependency (the rest of the crate gets by on `std::time`), so this does the
/// civil-date conversion by hand via Howard Hinnant's `civil_from_days`
/// algorithm. Used to suffix archived-folder names so repeated deletes of the
/// same slug never collide.
fn utc_stamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let sod = secs % 86_400;
    let (hh, mm, ss) = (sod / 3600, (sod % 3600) / 60, sod % 60);

    // civil_from_days: days since 1970-01-01 → (year, month, day), UTC.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}{m:02}{d:02}-{hh:02}{mm:02}{ss:02}")
}

/// Seed a freshly-created project's `project.json` directly on disk
/// without waiting for the daemon's reconcile loop to pick it up from
/// Convex. Called by the CLI's `project create` after the
/// `projects:create` mutation returns so the sync folder isn't a
/// half-empty stub until the next reconcile pass. In the round-3 trial run
/// CLI-created projects took 3-15 min to fully materialise, which made it
/// look like the create had silently failed. The daemon's later reconcile
/// sees the same content and is a no-op.
///
/// Mirrors the `project.json` shape from [`write_ydoc_to_folder`], so keep
/// the two in sync if you add fields. Empty `goal` / `description` are
/// stamped as empty strings to match the daemon's write.
pub fn seed_project_json(
    project_folder: &Path,
    id: &str,
    slug: &str,
    name: &str,
    goal: &str,
    description: &str,
    design_system_id: &str,
    framework: &str,
) -> Result<()> {
    let meta_obj = serde_json::json!({
        "id": id,
        "slug": slug,
        "name": name,
        "goal": goal,
        "description": description,
        "designSystemId": design_system_id,
        "framework": framework,
        "version": 1.0,
    });
    let path = project_folder.join("project.json");
    atomic_write(
        &path,
        (serde_json::to_string_pretty(&meta_obj)? + "\n").as_bytes(),
    )?;
    Ok(())
}

/// Write `_component.json` into a component project's folder (issue #164,
/// decision 5).
///
/// A component project is an ordinary project folder: flat at
/// `<workspace>/component-<name>/`, through the same writer, with no daemon path
/// changes at all. The only thing that distinguishes it on disk is this file.
/// It exists because one fact a local coding agent needs is not derivable from
/// anything else in the folder: which file in the repo these frames came from,
/// and therefore which file a handoff will rewrite.
///
/// Safe to leave alongside `project.json`: the prune pass reads and trashes only
/// inside `states/` (see `write_ydoc_to_folder`), so an unknown file at a
/// project root is never touched.
pub fn seed_component_json(
    project_folder: &Path,
    design_system_id: &str,
    design_system_slug: Option<&str>,
    component_name: &str,
    component_source_path: &str,
) -> Result<()> {
    let meta_obj = serde_json::json!({
        "componentName": component_name,
        // Repo-relative, so it means the same thing on every machine.
        "componentSourcePath": component_source_path,
        "designSystemId": design_system_id,
        // Absent when the daemon writes this during an ordinary sync: it
        // enumerates projects, not design systems, and fetching the DS row per
        // project to fill in a display slug would be a query per component for
        // a field nothing reads programmatically.
        "designSystemSlug": design_system_slug,
        // Stated rather than computed: a component project's contents are
        // not yet in the repo, and an agent reading this folder has no other
        // way to learn that.
        "pending": true,
    });
    let path = project_folder.join("_component.json");
    atomic_write(
        &path,
        (serde_json::to_string_pretty(&meta_obj)? + "\n").as_bytes(),
    )?;
    Ok(())
}

/// Persist the slugs just materialized to the hidden known-slugs manifest.
/// Called at the tail of `write_ydoc_to_folder` from the `order` already built,
/// so it stays in lock-step with what's on disk.
fn write_sync_state_manifest(
    project_folder: &Path,
    order: &[StateOrderEntry],
) -> Result<()> {
    // Stamped here, at the tail of `write_ydoc_to_folder`, so every source file
    // we just wrote has an mtime <= this value (#189). The startup reconcile
    // loads it as the baseline to tell our own writes from files edited while
    // the daemon was down.
    let last_write_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let manifest = SyncStateManifest {
        state_slugs: order.iter().map(|e| e.slug.clone()).collect(),
        last_write_ms,
    };
    let path = project_folder.join(SYNC_STATE_FILE);
    atomic_write(
        &path,
        (serde_json::to_string_pretty(&manifest)? + "\n").as_bytes(),
    )
}

/// Load the known-slugs manifest. `None` when absent (first run) or
/// unparseable; both bias `adopt_orphans_from_disk` toward adopting, so a
/// missing or corrupt manifest never causes a delete.
fn read_sync_state_manifest(project_folder: &Path) -> Option<SyncStateManifest> {
    let raw = std::fs::read_to_string(project_folder.join(SYNC_STATE_FILE)).ok()?;
    serde_json::from_str(&raw).ok()
}

/// The persisted baseline: epoch-ms of the daemon's last disk write for this
/// project, or `0` when the manifest is absent, old or corrupt (#189). `0` is
/// the safe default: the startup reconcile then treats every on-disk file as
/// possibly-newer and re-ingests it (idempotent when disk == doc) rather than
/// overwriting local work with the cloud copy.
pub fn read_sync_baseline_ms(project_folder: &Path) -> u64 {
    read_sync_state_manifest(project_folder)
        .map(|m| m.last_write_ms)
        .unwrap_or(0)
}

/// List the slugs (filename stems, `.jsx`/`.vue` stripped) of source files in
/// `dir`. Mirrors the prune scan's file filter and the watcher's slug parse.
pub(crate) fn scan_source_slugs(dir: &Path) -> Vec<String> {
    scan_source_slugs_with_mtime(dir)
        .into_iter()
        .map(|(slug, _)| slug)
        .collect()
}

/// Like `scan_source_slugs` but pairs each slug with its file mtime in epoch
/// milliseconds (`0` when the timestamp can't be read). The rescan backstop
/// uses the mtime to skip files the daemon itself just wrote: a remote edit
/// lands in the doc ~200ms before it's flushed to disk, so during that window
/// the on-disk file is older than the doc and re-ingesting it would revert the
/// edit. Comparing against the engine's last disk-write time skips exactly
/// those files while still picking up genuine external edits (mtime newer).
pub(crate) fn scan_source_slugs_with_mtime(dir: &Path) -> Vec<(String, u64)> {
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(dir) {
        for entry in rd.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                if is_state_source_file(name) {
                    let slug =
                        name.trim_end_matches(".jsx").trim_end_matches(".vue").to_string();
                    let mtime = entry
                        .metadata()
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    out.push((slug, mtime));
                }
            }
        }
    }
    out
}

/// The state slugs the doc currently materializes, derived identically
/// to `write_ydoc_to_folder` (same iteration order + dedupe) so on-disk
/// filenames line up exactly. Shared by `adopt_orphans_from_disk` (to tell a
/// never-synced orphan from a synced file) and the sync engine's periodic
/// disk rescan (to apply modifications only to files already in the doc,
/// without resurrecting a remotely-deleted one). The read tx is scoped and
/// dropped before the caller opens any write tx.
pub(crate) fn doc_source_slugs(doc: &Doc) -> HashSet<String> {
    let states = get_states(doc);
    let tx = doc.transact();
    let mut state_slugs: HashSet<String> = HashSet::new();
    let mut taken: HashSet<String> = HashSet::new();
    for i in 0..states.len(&tx) {
        let Some(Out::YMap(m)) = states.get(&tx, i) else { continue };
        let id = map_string(&tx, &m, "id");
        let name = map_string(&tx, &m, "name");
        state_slugs.insert(state_slug_dedup(&id, &name, &mut taken));
    }
    state_slugs
}

/// Every state in the doc with its ID, file slug and display name, in doc
/// order. Slugs are derived exactly as `write_ydoc_to_folder` names files, so
/// they match `_order.json` in a synced folder.
pub fn doc_state_labels(doc: &Doc) -> Vec<crate::state_status::StateLabel> {
    let states = get_states(doc);
    let tx = doc.transact();
    let mut taken: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for i in 0..states.len(&tx) {
        let Some(Out::YMap(m)) = states.get(&tx, i) else { continue };
        let id = map_string(&tx, &m, "id");
        let name = map_string(&tx, &m, "name");
        let slug = state_slug_dedup(&id, &name, &mut taken);
        out.push(crate::state_status::StateLabel { id, slug, name });
    }
    out
}

/// The id of the doc state that materialises as `slug`, derived exactly as
/// `write_ydoc_to_folder` names files. `None` when no state does.
fn doc_state_id_for_slug(doc: &Doc, slug: &str) -> Option<String> {
    let states = get_states(doc);
    let tx = doc.transact();
    let mut taken: HashSet<String> = HashSet::new();
    for i in 0..states.len(&tx) {
        let Some(Out::YMap(m)) = states.get(&tx, i) else { continue };
        let id = map_string(&tx, &m, "id");
        let name = map_string(&tx, &m, "name");
        if state_slug_dedup(&id, &name, &mut taken) == slug {
            return Some(id);
        }
    }
    None
}

/// On startup, before the first `write_to_disk` and before any watcher
/// exists, adopt source files dropped into `states/` while the
/// daemon (or its watcher) was down, so the destructive prune in
/// `write_ydoc_to_folder` never hard-deletes never-synced work (issue #178).
///
/// For each on-disk source file, by slug:
///   - already in the doc → synced, skip.
///   - not in the doc but in the known-slugs manifest → a deliberate deletion
///     (editor/remote removed it) → skip; the prune archives it to `_trash/`.
///   - not in the doc and not in the manifest → a never-synced orphan → adopt
///     via the live-watcher mint path (`apply_state_code_from_disk`, whose
///     None-branch creates the entry). The mutation runs under `ORIGIN_LOCAL`,
///     so it flushes to Convex like any local edit.
///
/// Manifest absent (first run) → bias to adopt; never delete an unknown file.
pub fn adopt_orphans_from_disk(doc: &Doc, project_folder: &Path) -> Result<()> {
    let manifest = read_sync_state_manifest(project_folder).unwrap_or_default();

    // Slugs the doc currently materializes. The read tx inside is scoped +
    // dropped before the `apply_*` calls below, which open their own write tx.
    let doc_state_slugs = doc_source_slugs(doc);

    for slug in scan_source_slugs(&project_folder.join("states")) {
        if doc_state_slugs.contains(&slug) || manifest.state_slugs.contains(&slug) {
            continue;
        }
        tracing::info!("[serializer] adopting unsynced state '{slug}' from disk (issue #178)");
        apply_state_code_from_disk(doc, project_folder, &slug)?;
    }
    Ok(())
}

/// Startup-only counterpart to `adopt_orphans_from_disk` (#189): detect
/// source files the user deleted while the daemon was down and propagate the
/// deletion instead of resurrecting it from the just-pulled cloud copy.
///
/// A slug that is (a) in the known-slugs manifest, so the daemon synced it
/// before, and (b) no longer on disk was deliberately deleted offline. We drop
/// it from the on-disk `_order.json`; the caller's subsequent
/// `apply_states_order_from_disk` rebuild then removes it from the doc, which
/// flushes the deletion to Convex. Routing the delete through `_order.json`
/// keeps a single deletion code path.
///
/// It runs only at startup because during normal operation a file is
/// transiently absent mid-save (atomic write = unlink + rename), so inferring
/// a delete from file-absence would destroy a live state. The periodic rescan
/// therefore reconciles deletions only through the deliberate `_order.json`
/// signal. This pass is safe only because at startup nothing is mid-write.
///
/// The manifest guard also protects freshly hand-added `_order.json` entries
/// whose `.jsx` hasn't been written yet (not in the manifest → never treated as
/// a delete). Returns the number of entries dropped. The doc mutation happens
/// in the caller's subsequent `apply_states_order_from_disk` rebuild, so this
/// only rewrites the on-disk `_order.json`.
pub fn reconcile_offline_deletions(project_folder: &Path) -> Result<usize> {
    let manifest = match read_sync_state_manifest(project_folder) {
        Some(m) => m,
        // No manifest means this is the first sync for the folder. There is
        // no "previously synced" baseline, so nothing can be a deletion.
        // Bias toward keeping.
        None => return Ok(0),
    };

    let mut dropped = 0usize;

    // states/_order.json — drop entries previously-synced but now missing.
    let states_dir = project_folder.join("states");
    let states_order_path = states_dir.join("_order.json");
    if states_order_path.exists() {
        let on_disk: std::collections::HashSet<String> =
            scan_source_slugs(&states_dir).into_iter().collect();
        let original: Vec<StateOrderEntry> = read_json(&states_order_path);
        let original_len = original.len();
        let kept: Vec<StateOrderEntry> = original
            .into_iter()
            .filter(|e| !(manifest.state_slugs.contains(&e.slug) && !on_disk.contains(&e.slug)))
            .collect();
        if kept.len() < original_len {
            dropped += original_len - kept.len();
            atomic_write(
                &states_order_path,
                (serde_json::to_string_pretty(&kept)? + "\n").as_bytes(),
            )?;
        }
    }

    if dropped > 0 {
        tracing::info!(
            "[serializer] reconciled {dropped} offline deletion(s) — dropped from _order.json (#189)"
        );
    }
    Ok(dropped)
}

/// Write the entire Y.Doc to `project_folder` in folder-per-project format.
/// Returns the set of absolute paths written; callers use this for
/// self-echo suppression on the watcher.
pub fn write_ydoc_to_folder(doc: &Doc, project_folder: &Path) -> Result<HashSet<PathBuf>> {
    write_ydoc_to_folder_reporting(doc, project_folder).map(|w| w.written)
}

/// [`write_ydoc_to_folder`], also listing the local files it moved to
/// `_trash/` before overwriting them.
pub fn write_ydoc_to_folder_reporting(doc: &Doc, project_folder: &Path) -> Result<FolderWrite> {
    // Materialize root containers before opening the read tx. `get_or_insert_*`
    // grabs an internal write lock to create missing containers; nesting that
    // under an outer `doc.transact()` (a read lock) deadlocks on first use.
    let meta = get_meta(doc);
    let transitions = get_transitions(doc);
    let sticky_notes = get_sticky_notes(doc);
    let snapshots = get_snapshots(doc);
    let comments = get_comments(doc);
    let states = get_states(doc);

    let tx = doc.transact();
    let mut written: HashSet<PathBuf> = HashSet::new();

    // Per-project framework picks the file extension for state
    // source: `.vue` for Vue (so coding-agent editors syntax-highlight as
    // Vue SFC) and `.jsx` for React. Statecraft is single-framework per
    // project (immutable post-creation), so this stays stable for the
    // project's lifetime.
    let framework = map_string_opt(&tx, &meta, "framework").unwrap_or_else(|| "react".to_string());
    let state_ext = state_file_ext(&framework);

    // project.json. Include framework so external readers (coding agents
    // introspecting the synced folder) can tell which framework the
    // .vue/.jsx files inside should be parsed as without round-tripping
    // through Convex.
    let description = map_string_opt(&tx, &meta, "description").unwrap_or_default();
    let meta_obj = json!({
        "id": map_string(&tx, &meta, "id"),
        "slug": map_string(&tx, &meta, "slug"),
        "name": map_string(&tx, &meta, "name"),
        "goal": map_string(&tx, &meta, "goal"),
        "description": description,
        "designSystemId": map_string(&tx, &meta, "designSystemId"),
        "framework": framework,
        "version": map_number(&tx, &meta, "version", 1.0),
    });
    let p = project_folder.join("project.json");
    atomic_write(&p, (serde_json::to_string_pretty(&meta_obj)? + "\n").as_bytes())?;
    written.insert(p);

    // transitions.json
    let mut transitions_arr: Vec<Value> = Vec::new();
    for i in 0..transitions.len(&tx) {
        let Some(Out::YMap(m)) = transitions.get(&tx, i) else { continue };
        let mut obj = json!({
            "id": map_string(&tx, &m, "id"),
            "fromStateId": map_string(&tx, &m, "fromStateId"),
            "toStateId": map_string(&tx, &m, "toStateId"),
            "label": map_string(&tx, &m, "label"),
        });
        if let Some(pid) = map_string_opt(&tx, &m, "fromElementPid") {
            obj["fromElementPid"] = Value::String(pid);
        }
        transitions_arr.push(obj);
    }
    let p = project_folder.join("transitions.json");
    atomic_write(
        &p,
        (serde_json::to_string_pretty(&transitions_arr)? + "\n").as_bytes(),
    )?;
    written.insert(p);

    // stickyNotes.json
    let mut notes_arr: Vec<Value> = Vec::new();
    let notes = &sticky_notes;
    for i in 0..notes.len(&tx) {
        let Some(Out::YMap(m)) = notes.get(&tx, i) else { continue };
        notes_arr.push(json!({
            "id": map_string(&tx, &m, "id"),
            "x": map_number(&tx, &m, "x", 0.0),
            "y": map_number(&tx, &m, "y", 0.0),
            "width": map_number(&tx, &m, "width", 0.0),
            "height": map_number(&tx, &m, "height", 0.0),
            "text": map_string(&tx, &m, "text"),
            "color": map_string(&tx, &m, "color"),
        }));
    }
    let p = project_folder.join("stickyNotes.json");
    atomic_write(
        &p,
        (serde_json::to_string_pretty(&notes_arr)? + "\n").as_bytes(),
    )?;
    written.insert(p);

    // snapshots.json (round-tripped as JSON Any-tree; not diffed)
    let mut snapshots_arr: Vec<Value> = Vec::new();
    for i in 0..snapshots.len(&tx) {
        let Some(Out::YMap(m)) = snapshots.get(&tx, i) else { continue };
        snapshots_arr.push(map_to_json(&tx, &m));
    }
    let p = project_folder.join("snapshots.json");
    atomic_write(
        &p,
        (serde_json::to_string_pretty(&snapshots_arr)? + "\n").as_bytes(),
    )?;
    written.insert(p);

    // comments.json
    let mut comments_arr: Vec<Value> = Vec::new();
    for i in 0..comments.len(&tx) {
        let Some(Out::YMap(m)) = comments.get(&tx, i) else { continue };
        comments_arr.push(map_to_json(&tx, &m));
    }
    let p = project_folder.join("comments.json");
    atomic_write(
        &p,
        (serde_json::to_string_pretty(&comments_arr)? + "\n").as_bytes(),
    )?;
    written.insert(p);

    // Count of files we archived to `_trash/` because the doc was about to
    // overwrite differing non-empty local content (#189). Logged once at the
    // end; stays 0 in the steady state.
    let mut replaced: Vec<ReplacedFile> = Vec::new();

    // states/
    let states_dir = project_folder.join("states");
    std::fs::create_dir_all(&states_dir)
        .with_context(|| format!("creating {}", states_dir.display()))?;

    // Snapshot existing source files so we can prune stale ones. Match
    // both extensions to also clean up `.jsx` leftovers in projects that
    // existed before Vue support (or vice versa).
    let mut existing: HashSet<String> = HashSet::new();
    if let Ok(rd) = std::fs::read_dir(&states_dir) {
        for entry in rd.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                if is_state_source_file(name) {
                    existing.insert(name.to_string());
                }
            }
        }
    }

    let mut taken: HashSet<String> = HashSet::new();
    let mut order: Vec<StateOrderEntry> = Vec::new();
    for i in 0..states.len(&tx) {
        let Some(Out::YMap(m)) = states.get(&tx, i) else { continue };
        let id = map_string(&tx, &m, "id");
        let name = map_string(&tx, &m, "name");
        let slug = state_slug_dedup(&id, &name, &mut taken);
        let width = map_width(&tx, &m);
        let height = map_opt_number(&tx, &m, "height");
        let code = state_code_string(&tx, &m);
        let path = states_dir.join(format!("{slug}.{state_ext}"));
        // Failure-as-noop ([[project_failure_as_noop_principle]]): if the yjs
        // state Map has no body content but the disk file already has content,
        // refuse to clobber. This happens at startup when yjsUpdates have
        // hydrated the state's structural fields (id/name) but the `code` YText
        // either hasn't arrived or was never persisted; writing "" here used
        // to destroy the on-disk JSX. The disk file is preserved as
        // last-known-good; the next legitimate canvas write will fill yjs and
        // we'll start syncing again. Brand-new states (no disk file yet) still
        // get their initial empty file written normally.
        if code.is_empty() {
            let existing_nonempty = std::fs::metadata(&path)
                .map(|md| md.len() > 0)
                .unwrap_or(false);
            if existing_nonempty {
                tracing::warn!(
                    "[serializer] yjs has empty body for state '{slug}' but disk file is non-empty — preserving disk content (not overwriting with empty)"
                );
                written.insert(path.clone());
                order.push(StateOrderEntry { id, name, slug, width, height });
                continue;
            }
        }
        let file_name = format!("{slug}.{state_ext}");
        if let Some(trash) = archive_before_overwrite(project_folder, "states", &file_name, &code) {
            replaced.push(ReplacedFile { file: format!("states/{file_name}"), trash });
        }
        atomic_write(&path, code.as_bytes())?;
        written.insert(path.clone());
        order.push(StateOrderEntry {
            id,
            name,
            slug,
            width,
            height,
        });
    }

    // _order.json
    let order_path = states_dir.join("_order.json");
    atomic_write(
        &order_path,
        (serde_json::to_string_pretty(&order)? + "\n").as_bytes(),
    )?;
    written.insert(order_path);

    // Prune stale source files (covers framework switches, deleted states,
    // and slug renames). Archive to `_trash/` instead of unlinking so a
    // stale-prune (issue #178) or a legitimate delete is always recoverable.
    for name in &existing {
        let path = states_dir.join(name);
        if !written.contains(&path) {
            if let Err(err) = trash_file(project_folder, "states", name) {
                tracing::warn!("[serializer] failed to trash stale state file {name}: {err:#}");
            }
        }
    }

    // Record the slugs we just materialized so the next startup can tell a
    // never-synced orphan (adopt) from a deliberately-deleted slug (don't
    // resurrect); see `adopt_orphans_from_disk`. Best-effort: a write failure
    // only biases the next startup toward adopting, never toward deleting.
    if let Err(err) = write_sync_state_manifest(project_folder, &order) {
        tracing::warn!("[serializer] failed to write sync-state manifest: {err:#}");
    }

    if !replaced.is_empty() {
        tracing::info!(
            "[serializer] archived {} differing local file(s) to _trash before overwrite (#189)",
            replaced.len()
        );
    }

    Ok(FolderWrite { written, replaced })
}

/// Read a number key as an Option: `None` if missing or not numeric.
/// Unlike `map_number`, this preserves the absent-vs-zero distinction, which
/// matters for a frame's width/height (absent = auto-fit).
fn map_opt_number<T: ReadTxn>(tx: &T, map: &MapRef, key: &str) -> Option<f64> {
    match map.get(tx, key) {
        Some(Out::Any(Any::Number(n))) => Some(n),
        Some(Out::Any(Any::BigInt(i))) => Some(i as f64),
        _ => None,
    }
}

/// Convert a Y.Map to a best-effort JSON object by reading its entries.
/// Used for snapshots/comments (round-tripped but not diff-applied).
fn map_to_json<T: ReadTxn>(tx: &T, map: &MapRef) -> Value {
    let mut obj = serde_json::Map::new();
    for (key, val) in map.iter(tx) {
        obj.insert(key.to_string(), out_to_json(tx, val));
    }
    Value::Object(obj)
}

fn out_to_json<T: ReadTxn>(tx: &T, out: Out) -> Value {
    match out {
        Out::Any(a) => any_to_json(a),
        Out::YText(t) => Value::String(t.get_string(tx)),
        Out::YMap(m) => map_to_json(tx, &m),
        Out::YArray(a) => {
            let mut items = Vec::with_capacity(a.len(tx) as usize);
            for i in 0..a.len(tx) {
                if let Some(v) = a.get(tx, i) {
                    items.push(out_to_json(tx, v));
                }
            }
            Value::Array(items)
        }
        _ => Value::Null,
    }
}

fn any_to_json(a: Any) -> Value {
    match a {
        Any::Null | Any::Undefined => Value::Null,
        Any::Bool(b) => Value::Bool(b),
        Any::Number(n) => {
            if n.is_finite() {
                serde_json::Number::from_f64(n).map(Value::Number).unwrap_or(Value::Null)
            } else {
                Value::Null
            }
        }
        Any::BigInt(i) => Value::Number(i.into()),
        Any::String(s) => Value::String(s.to_string()),
        Any::Buffer(b) => Value::String(base64::engine::general_purpose::STANDARD.encode(b.as_ref())),
        Any::Array(items) => Value::Array(items.iter().cloned().map(any_to_json).collect()),
        Any::Map(m) => {
            let mut obj = serde_json::Map::new();
            for (k, v) in m.as_ref().iter() {
                obj.insert(k.to_string(), any_to_json(v.clone()));
            }
            Value::Object(obj)
        }
    }
}

use base64::Engine as _;

/* ================= reverse direction: apply disk → Y.Doc ================= */

fn read_json<T: serde::de::DeserializeOwned + Default>(path: &Path) -> T {
    match std::fs::read_to_string(path) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_default(),
        Err(_) => T::default(),
    }
}

fn read_json_value(path: &Path) -> Option<Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn apply_meta_from_disk(doc: &Doc, project_folder: &Path) -> Result<()> {
    let Some(obj) = read_json_value(&project_folder.join("project.json")) else {
        return Ok(());
    };
    let Some(map) = obj.as_object() else { return Ok(()) };
    let meta = get_meta(doc);
    let mut tx = doc.transact_mut_with(ORIGIN_LOCAL);
    for key in ["name", "goal", "description", "designSystemId"] {
        if let Some(Value::String(s)) = map.get(key) {
            if map_string(&tx, &meta, key) != *s {
                meta.insert(&mut tx, key, s.clone());
            }
        }
    }
    if let Some(v) = map.get("version") {
        if let Some(n) = v.as_f64() {
            if (map_number(&tx, &meta, "version", 1.0) - n).abs() > f64::EPSILON {
                meta.insert(&mut tx, "version", n);
            }
        }
    }
    Ok(())
}

pub fn apply_transitions_from_disk(doc: &Doc, project_folder: &Path) -> Result<()> {
    let arr = read_json_value(&project_folder.join("transitions.json"))
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    let transitions = get_transitions(doc);
    let mut tx = doc.transact_mut_with(ORIGIN_LOCAL);
    let len = transitions.len(&tx);
    if len > 0 {
        transitions.remove_range(&mut tx, 0, len);
    }
    for item in arr {
        let Some(obj) = item.as_object() else { continue };
        let prelim = transition_prelim(obj);
        transitions.push_back(&mut tx, prelim);
    }
    Ok(())
}

pub fn apply_sticky_notes_from_disk(doc: &Doc, project_folder: &Path) -> Result<()> {
    let arr = read_json_value(&project_folder.join("stickyNotes.json"))
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    let notes = get_sticky_notes(doc);
    let mut tx = doc.transact_mut_with(ORIGIN_LOCAL);
    let len = notes.len(&tx);
    if len > 0 {
        notes.remove_range(&mut tx, 0, len);
    }
    for item in arr {
        let Some(obj) = item.as_object() else { continue };
        let prelim = sticky_note_prelim(obj);
        notes.push_back(&mut tx, prelim);
    }
    Ok(())
}

pub fn apply_state_code_from_disk(
    doc: &Doc,
    project_folder: &Path,
    slug: &str,
) -> Result<()> {
    let order: Vec<StateOrderEntry> =
        read_json(&project_folder.join("states").join("_order.json"));
    // Pick the right extension based on project framework. Try the other
    // extension as a fallback so a stale file from before a framework
    // switch (or migration) doesn't silently get ignored.
    let states_dir = project_folder.join("states");
    let primary_ext = state_file_ext_from_doc(doc);
    let fallback_ext = if primary_ext == "vue" { "jsx" } else { "vue" };
    let primary = states_dir.join(format!("{slug}.{primary_ext}"));
    let fallback = states_dir.join(format!("{slug}.{fallback_ext}"));
    let state_path = if primary.exists() { primary } else { fallback };
    let new_code = match std::fs::read_to_string(&state_path) {
        Ok(s) => s,
        Err(_) => return Ok(()),
    };

    // Resolve (or mint) the order metadata for this slug.
    //
    // Three shapes converge here:
    //   1. `_order.json` already lists the slug and the y.doc already has the
    //      state. This is the common case: an agent edited an existing
    //      `.jsx`.
    //   2. `_order.json` lists the slug but the state hasn't materialised in
    //      the y.doc yet (the `_order.json` watcher hasn't fired, or the
    //      remote pull hasn't seen it). Backfill it.
    //   3. No `_order.json` entry exists, so an agent dropped a brand-new
    //      `<slug>.jsx`. Mint a uuid + Title-Case the slug as a display name
    //      and create the state. The daemon's next `write_to_disk` will
    //      materialise the entry into `_order.json` (echo-suppressed so we
    //      don't re-fire the watcher).
    //
    // Before minting, ask the doc. `_order.json` lags the doc by one disk
    // write, so a state adopted moments ago is in the doc and not yet in the
    // file. `SyncEngine::start` hits exactly that window: it adopts an orphan,
    // then its rescan re-applies every file newer than the baseline (0 on a
    // fresh project) before the first `write_to_disk`. Minting there created a
    // second state for the same file, which the next write materialised as
    // `<slug>-2`.
    let (entry_id, entry_name, entry_width, entry_height) = match order.iter().find(|e| e.slug == slug) {
        Some(e) => (e.id.clone(), e.name.clone(), e.width.clone(), e.height),
        None => match doc_state_id_for_slug(doc, slug) {
            Some(id) => (id, String::new(), None, None),
            None => (
                uuid::Uuid::new_v4().to_string(),
                title_case_from_slug(slug),
                None,
                None,
            ),
        },
    };

    let states = get_states(doc);
    let mut tx = doc.transact_mut_with(ORIGIN_LOCAL);
    let existing_idx = find_state_index(&tx, &states, &entry_id);

    // Treat the on-disk text as foreign content: an external editor may have
    // duplicated a block, carrying identifiers that break project-wide
    // invariants. Sanitize before writing to the ydoc. The scoped block
    // drops the read borrow from `each_state_map` before `apply_text_diff`
    // takes `&mut tx`.
    let sanitized = {
        let mut other_pids: HashSet<String> = HashSet::new();
        each_state_map(&tx, &states, |i, m| {
            if Some(i) == existing_idx {
                return;
            }
            let other_code = state_code_string(&tx, &m);
            collect_pids(&other_code, &mut other_pids);
        });
        sanitize_state_jsx(&new_code, &other_pids)
    };

    match existing_idx {
        Some(idx) => {
            // Existing state: diff in place.
            let Some(Out::YMap(state_map)) = states.get(&tx, idx) else {
                return Ok(());
            };
            let Some(y_text) = state_code_text(&tx, &state_map) else {
                return Ok(());
            };
            let current = y_text.get_string(&tx);
            if current == sanitized {
                return Ok(());
            }
            apply_text_diff(&mut tx, &y_text, &current, &sanitized);
        }
        None => {
            // The state doesn't exist in the y.doc yet, so create it. This
            // is the new-state-from-disk path that closes Stage 4's gap.
            let prelim = state_prelim(&entry_id, &entry_name, entry_width.as_ref(), entry_height, &sanitized);
            states.push_back(&mut tx, prelim);
        }
    }
    Ok(())
}

/// Diff two strings as UTF-16 code-unit sequences and apply the minimal
/// edit to `y_text`. Units match yrs's `OffsetKind::Utf16` configuration
/// in sync_engine.rs (and the browser's JS Yjs, which uses UTF-16 natively).
///
/// If the resulting `y_text` doesn't match `new` for any reason (bug in
/// our op translation, surprise yrs behavior, etc.), we fall back to a
/// full delete+insert so the Doc always ends up in the correct state.
/// The fallback logs a warning so we notice and can fix the root cause.
fn apply_text_diff(
    tx: &mut yrs::TransactionMut,
    y_text: &yrs::TextRef,
    old: &str,
    new: &str,
) {
    if old == new {
        return;
    }

    let old_u16: Vec<u16> = old.encode_utf16().collect();
    let new_u16: Vec<u16> = new.encode_utf16().collect();

    let mut sink = DiffSink::default();
    // diff_slices is infallible for our sink's Error = Infallible.
    let _ = diff_slices(Algorithm::Myers, &mut sink, &old_u16, &new_u16);

    let mut cursor: u32 = 0;
    for op in &sink.ops {
        match *op {
            DiffOp::Equal { len } => cursor += len as u32,
            DiffOp::Delete { len } => y_text.remove_range(tx, cursor, len as u32),
            DiffOp::Insert { new_index, len } => {
                let slice = &new_u16[new_index..new_index + len];
                let s = String::from_utf16_lossy(slice);
                y_text.insert(tx, cursor, &s);
                cursor += len as u32;
            }
        }
    }

    // Safety net: verify our ops produced the intended string. If not, fall
    // back to full-replace so production is never garbled.
    let result = y_text.get_string(tx);
    if result != new {
        tracing::warn!(
            "apply_text_diff: post-diff Y.Text mismatch (expected {} u16, got {} u16, ops={}); falling back to full-replace",
            new_u16.len(),
            result.encode_utf16().count(),
            sink.ops.len(),
        );
        full_replace_text(tx, y_text, new);
    }
}

fn full_replace_text(tx: &mut yrs::TransactionMut, y_text: &yrs::TextRef, new: &str) {
    let len = y_text.len(tx);
    if len > 0 {
        y_text.remove_range(tx, 0, len);
    }
    if !new.is_empty() {
        y_text.insert(tx, 0, new);
    }
}

/// Collected ops from a `similar::DiffHook`. Only Equal / Delete / Insert;
/// we let similar's default `replace` implementation decompose into
/// delete+insert so our walker has fewer cases.
enum DiffOp {
    Equal { len: usize },
    Delete { len: usize },
    Insert { new_index: usize, len: usize },
}

#[derive(Default)]
struct DiffSink {
    ops: Vec<DiffOp>,
}

impl DiffHook for DiffSink {
    type Error = std::convert::Infallible;

    fn equal(&mut self, _old_index: usize, _new_index: usize, len: usize) -> Result<(), Self::Error> {
        self.ops.push(DiffOp::Equal { len });
        Ok(())
    }
    fn delete(&mut self, _old_index: usize, old_len: usize, _new_index: usize) -> Result<(), Self::Error> {
        self.ops.push(DiffOp::Delete { len: old_len });
        Ok(())
    }
    fn insert(&mut self, _old_index: usize, new_index: usize, new_len: usize) -> Result<(), Self::Error> {
        self.ops.push(DiffOp::Insert { new_index, len: new_len });
        Ok(())
    }
    // Default `replace` implementation calls `delete` then `insert`, which is
    // exactly what we want.
}

#[cfg(test)]
mod slug_tests {
    use super::*;

    #[test]
    fn title_case_from_slug_basic() {
        assert_eq!(title_case_from_slug("wandering"), "Wandering");
        assert_eq!(title_case_from_slug("wandering-state"), "Wandering State");
        assert_eq!(title_case_from_slug("a-b-c"), "A B C");
    }

    #[test]
    fn title_case_from_slug_underscores_and_repeats() {
        assert_eq!(title_case_from_slug("hello_world"), "Hello World");
        assert_eq!(title_case_from_slug("foo--bar__baz"), "Foo Bar Baz");
        assert_eq!(title_case_from_slug("--foo--"), "Foo");
    }

    #[test]
    fn title_case_from_slug_empty_falls_back() {
        assert_eq!(title_case_from_slug(""), "Untitled state");
        assert_eq!(title_case_from_slug("---"), "Untitled state");
    }

    #[test]
    fn title_case_from_slug_preserves_inner_chars() {
        // Only the first char of each segment is upper-cased; we deliberately
        // don't lower-case the rest so an agent that writes `myAPI-config` as
        // a filename gets `MyAPI Config` rather than `Myapi Config`.
        assert_eq!(title_case_from_slug("myAPI-config"), "MyAPI Config");
    }
}

#[cfg(test)]
mod text_diff_tests {
    use super::*;
    use yrs::{GetString, Text, Transact};

    /// Build a Doc with the same OffsetKind (Utf16) that production uses, so
    /// our test fixture exercises the same indexing path as sync_engine.rs.
    fn apply(old: &str, new: &str) -> String {
        let opts = yrs::Options {
            offset_kind: yrs::OffsetKind::Utf16,
            ..yrs::Options::default()
        };
        let doc = yrs::Doc::with_options(opts);
        let text = doc.get_or_insert_text("t");
        {
            let mut tx = doc.transact_mut();
            text.insert(&mut tx, 0, old);
        }
        {
            let mut tx = doc.transact_mut();
            apply_text_diff(&mut tx, &text, old, new);
        }
        let tx = doc.transact();
        text.get_string(&tx)
    }

    #[test]
    fn identity() {
        assert_eq!(apply("hello", "hello"), "hello");
    }
    #[test]
    fn full_replace() {
        assert_eq!(apply("Your Bag", "Your Cart"), "Your Cart");
    }
    #[test]
    fn insert_prefix() {
        assert_eq!(apply("world", "hello world"), "hello world");
    }
    #[test]
    fn delete_suffix() {
        assert_eq!(apply("hello world", "hello"), "hello");
    }
    #[test]
    fn middle_change() {
        let old = "<button>Remove</button>";
        let new = "<button>Delete</button>";
        assert_eq!(apply(old, new), new);
    }
    #[test]
    fn large_jsx_change() {
        let old = "<h1>Your Bag</h1>\n<span>underline</span>\n<button>Remove</button>";
        let new = "<h1>Your Cart</h1>\n<span>underline</span>\n<button>Remove</button>";
        assert_eq!(apply(old, new), new);
    }
    #[test]
    fn empty_to_content() {
        assert_eq!(apply("", "hello"), "hello");
    }
    #[test]
    fn content_to_empty() {
        assert_eq!(apply("hello", ""), "");
    }

    /* ---------- multi-byte / multi-unit coverage ---------- */

    /// User's exact repro: a middle-dot (U+00B7, 2 UTF-8 bytes / 1 UTF-16
    /// unit) appears before the edit point. Under OffsetKind::Bytes + char
    /// diff this garbled everything after the dot; under OffsetKind::Utf16
    /// + u16 diff it should be exact.
    #[test]
    fn middle_dot_char() {
        let old = "\
<h1>Your Bag</h1>
<p>Eclipse / White · Size 9.5</p>
<span>underline</span>
<button>Remove</button>";
        let new = "\
<h1>Your Cart</h1>
<p>Eclipse / White · Size 9.5</p>
<span>underline</span>
<button>Remove</button>";
        assert_eq!(apply(old, new), new);
    }

    /// An astral character (👋, U+1F44B) is a surrogate pair in UTF-16, two
    /// code units per character. Edits either side of it must not split
    /// the surrogate pair.
    #[test]
    fn emoji_astral() {
        assert_eq!(apply("hello 👋 world", "hi 👋 world"), "hi 👋 world");
        assert_eq!(apply("hello 👋 world", "hello 👋 friend"), "hello 👋 friend");
    }

    /// Accented Latin: "é" in NFC is U+00E9 (1 char, 2 UTF-8 bytes, 1
    /// UTF-16 unit). Same byte/char mismatch that tripped the original
    /// similar + OffsetKind::Bytes combination.
    #[test]
    fn mixed_nfc_latin() {
        let old = "café menu: espresso, crème brûlée, tarte";
        let new = "café menu: espresso, crème brûlée, mille-feuille";
        assert_eq!(apply(old, new), new);
    }

    /// A large-ish JSX blob with two non-ASCII characters (· and −),
    /// mimicking the cart.jsx the user reported garbling on.
    #[test]
    fn cart_jsx_like() {
        let old = "\
<div className=\"mx-auto max-w-3xl space-y-6\">
  <h1>Your Bag</h1>
  <p>Eclipse / White · Size 9.5</p>
  <button>−</button>
  <span>1</span>
  <button>+</button>
  <button className=\"underline\">Remove</button>
</div>";
        let new = "\
<div className=\"mx-auto max-w-3xl space-y-6\">
  <h1>Your Cart</h1>
  <p>Eclipse / White · Size 9.5</p>
  <button>−</button>
  <span>1</span>
  <button>+</button>
  <button className=\"underline\">Remove</button>
</div>";
        assert_eq!(apply(old, new), new);
    }

    /// Exercise the `full_replace_text` helper that the fallback branch in
    /// `apply_text_diff` delegates to. Integration between them is a plain
    /// `if result != new { full_replace_text(...) }`, simple enough that a
    /// direct unit test of the helper is the coverage worth having.
    #[test]
    fn full_replace_helper() {
        let opts = yrs::Options {
            offset_kind: yrs::OffsetKind::Utf16,
            ..yrs::Options::default()
        };
        let doc = yrs::Doc::with_options(opts);
        let text = doc.get_or_insert_text("t");
        {
            let mut tx = doc.transact_mut();
            text.insert(&mut tx, 0, "original content here · with non-ASCII");
        }
        {
            let mut tx = doc.transact_mut();
            full_replace_text(&mut tx, &text, "replacement · 👋");
        }
        let tx = doc.transact();
        assert_eq!(text.get_string(&tx), "replacement · 👋");
    }
}

#[cfg(test)]
mod archive_tests {
    use super::*;

    fn write(path: &Path, contents: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, contents).unwrap();
    }

    #[test]
    fn missing_source_is_noop() {
        let root = tempfile::tempdir().unwrap();
        let res = archive_folder(root.path(), Path::new("ws/proj")).unwrap();
        assert!(res.is_none(), "missing source should return Ok(None)");
        assert!(!root.path().join("_archived").exists());
    }

    #[test]
    fn archives_project_folder_preserving_files() {
        let root = tempfile::tempdir().unwrap();
        let proj = root.path().join("acme").join("checkout");
        write(&proj.join("project.json"), "{}");
        write(&proj.join("states").join("idle.jsx"), "<div/>");

        let dest = archive_folder(root.path(), Path::new("acme/checkout"))
            .unwrap()
            .expect("should return the archived path");

        // Original is gone, archived copy exists with files intact.
        assert!(!proj.exists(), "source folder should be moved away");
        assert!(dest.starts_with(root.path().join("_archived").join("acme")));
        assert!(dest
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("checkout-"));
        assert_eq!(
            std::fs::read_to_string(dest.join("states").join("idle.jsx")).unwrap(),
            "<div/>"
        );
    }

    #[test]
    fn archives_whole_workspace_folder() {
        let root = tempfile::tempdir().unwrap();
        let ws = root.path().join("acme");
        write(&ws.join("checkout").join("project.json"), "{}");
        write(&ws.join("_design-systems").join("ui.yaml"), "kind: live");

        let dest = archive_folder(root.path(), Path::new("acme"))
            .unwrap()
            .expect("should archive the workspace");

        assert!(!ws.exists());
        assert!(dest.starts_with(root.path().join("_archived")));
        assert!(dest
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("acme-"));
        // Child project + design systems travel with the workspace.
        assert!(dest.join("checkout").join("project.json").exists());
        assert!(dest.join("_design-systems").join("ui.yaml").exists());
    }

    #[test]
    fn utc_stamp_is_well_formed() {
        let s = utc_stamp();
        // YYYYMMDD-HHMMSS = 8 + 1 + 6 chars.
        assert_eq!(s.len(), 15, "stamp `{s}` should be 15 chars");
        let (date, time) = s.split_once('-').unwrap();
        assert_eq!(date.len(), 8);
        assert_eq!(time.len(), 6);
        assert!(s.chars().all(|c| c.is_ascii_digit() || c == '-'));
        // Epoch 1970-01-01 is the algorithm's reference point, so sanity-check
        // that the conversion lands at least past the year 2000.
        let year: i32 = date[..4].parse().unwrap();
        assert!(year >= 2000, "year {year} should be sane");
    }
}

pub fn apply_states_order_from_disk(doc: &Doc, project_folder: &Path) -> Result<()> {
    let order: Vec<StateOrderEntry> =
        read_json(&project_folder.join("states").join("_order.json"));
    let states_dir = project_folder.join("states");
    let states = get_states(doc);
    // Resolve the framework extension before opening the write tx below.
    // `state_file_ext_from_doc` calls `get_meta`, which grabs an internal write
    // lock to materialize the `meta` container on a fresh doc; nesting that
    // under our open write tx deadlocks (the same hazard the
    // `write_ydoc_to_folder` header documents). Hoisting it out keeps this
    // safe even when the doc hasn't been hydrated yet.
    let primary_ext = state_file_ext_from_doc(doc);
    let fallback_ext = if primary_ext == "vue" { "jsx" } else { "vue" };
    let mut tx = doc.transact_mut_with(ORIGIN_LOCAL);

    // Index current state maps by id so a reorder/rename preserves code
    // without shipping a destroy+recreate op for unchanged states.
    struct Snap {
        code: String,
    }
    let mut current: Vec<(String, Snap)> = Vec::new();
    each_state_map(&tx, &states, |_, m| {
        current.push((
            map_string(&tx, &m, "id"),
            Snap {
                code: state_code_string(&tx, &m),
            },
        ));
    });

    let by_id: HashMap<String, Snap> = current.into_iter().collect();

    // Drop everything and rebuild according to _order.json.
    let len = states.len(&tx);
    if len > 0 {
        states.remove_range(&mut tx, 0, len);
    }

    for entry in &order {
        let code = match by_id.get(&entry.id) {
            Some(snap) => snap.code.clone(),
            None => {
                // New state: try reading its source file for initial code.
                // Try the project's framework extension first, then fall back
                // to the other (recovers from a framework-switch migration
                // where the old file is still on disk).
                let primary = states_dir.join(format!("{}.{}", entry.slug, primary_ext));
                let fallback = states_dir.join(format!("{}.{}", entry.slug, fallback_ext));
                let p = if primary.exists() { primary } else { fallback };
                std::fs::read_to_string(&p).unwrap_or_default()
            }
        };
        let prelim = state_prelim(&entry.id, &entry.name, entry.width.as_ref(), entry.height, &code);
        states.push_back(&mut tx, prelim);
    }

    Ok(())
}

/* ---- Prelim builders ---- */

fn state_prelim(
    id: &str,
    name: &str,
    width: Option<&Value>,
    height: Option<f64>,
    code: &str,
) -> MapPrelim {
    let mut items: Vec<(String, yrs::In)> = vec![
        ("id".into(), id.to_string().into()),
        ("name".into(), name.to_string().into()),
    ];
    if let Some(w) = width {
        if let Some(n) = w.as_f64() {
            items.push(("width".into(), n.into()));
        } else if let Some(s) = w.as_str() {
            items.push(("width".into(), s.to_string().into()));
        }
    }
    if let Some(h) = height {
        items.push(("height".into(), h.into()));
    }
    items.push(("code".into(), TextPrelim::new(code.to_string()).into()));
    MapPrelim::from_iter(items)
}

fn transition_prelim(obj: &serde_json::Map<String, Value>) -> MapPrelim {
    let mut items: Vec<(String, yrs::In)> = Vec::new();
    for key in ["id", "fromStateId", "toStateId", "label"] {
        if let Some(Value::String(s)) = obj.get(key) {
            items.push((key.into(), s.clone().into()));
        }
    }
    if let Some(Value::String(s)) = obj.get("fromElementPid") {
        items.push(("fromElementPid".into(), s.clone().into()));
    }
    MapPrelim::from_iter(items)
}

fn sticky_note_prelim(obj: &serde_json::Map<String, Value>) -> MapPrelim {
    let mut items: Vec<(String, yrs::In)> = Vec::new();
    if let Some(Value::String(s)) = obj.get("id") {
        items.push(("id".into(), s.clone().into()));
    }
    for key in ["x", "y", "width", "height"] {
        if let Some(n) = obj.get(key).and_then(Value::as_f64) {
            items.push((key.into(), n.into()));
        }
    }
    if let Some(Value::String(s)) = obj.get("text") {
        items.push(("text".into(), s.clone().into()));
    }
    if let Some(Value::String(s)) = obj.get("color") {
        items.push(("color".into(), s.clone().into()));
    }
    MapPrelim::from_iter(items)
}

#[cfg(test)]
mod reconcile_189_tests {
    use super::*;
    use yrs::updates::decoder::Decode;
    use yrs::{Doc, Transact};

    fn write(path: &Path, contents: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, contents).unwrap();
    }

    fn state_count(doc: &Doc) -> u32 {
        let states = get_states(doc);
        let tx = doc.transact();
        states.len(&tx)
    }

    fn state_ids(doc: &Doc) -> Vec<String> {
        let states = get_states(doc);
        let tx = doc.transact();
        let mut ids = Vec::new();
        each_state_map(&tx, &states, |_, m| ids.push(map_string(&tx, &m, "id")));
        ids
    }

    fn code_of(doc: &Doc, id: &str) -> Option<String> {
        let states = get_states(doc);
        let tx = doc.transact();
        let mut found = None;
        each_state_map(&tx, &states, |_, m| {
            if map_string(&tx, &m, "id") == id {
                found = Some(state_code_string(&tx, &m));
            }
        });
        found
    }

    fn height_of(doc: &Doc, id: &str) -> Option<f64> {
        let states = get_states(doc);
        let tx = doc.transact();
        let mut found = None;
        each_state_map(&tx, &states, |_, m| {
            if map_string(&tx, &m, "id") == id {
                found = map_opt_number(&tx, &m, "height");
            }
        });
        found
    }

    /// B1 deletion contract: a slug dropped from `_order.json` is dropped from
    /// the doc on re-apply, surviving states keep their code.
    #[test]
    fn apply_states_order_from_disk_drops_missing_slug() {
        let root = tempfile::tempdir().unwrap();
        let states = root.path().join("states");
        write(&states.join("alpha.jsx"), "AAA");
        write(&states.join("beta.jsx"), "BBB");
        write(
            &states.join("_order.json"),
            r#"[{"id":"id1","name":"Alpha","slug":"alpha"},{"id":"id2","name":"Beta","slug":"beta"}]"#,
        );

        let doc = Doc::new();
        apply_states_order_from_disk(&doc, root.path()).unwrap();
        assert_eq!(state_count(&doc), 2, "both states seeded");

        write(
            &states.join("_order.json"),
            r#"[{"id":"id1","name":"Alpha","slug":"alpha"}]"#,
        );
        apply_states_order_from_disk(&doc, root.path()).unwrap();
        assert_eq!(state_count(&doc), 1, "beta dropped from doc");
        assert_eq!(code_of(&doc, "id1").as_deref(), Some("AAA"), "alpha code intact");
    }

    /// The duplication mechanism, pinned. This is what `SyncEngine`'s
    /// `hydrated` gate exists to prevent, and it is worth having as a test
    /// because the failure is invisible in every single-doc view: run the
    /// rebuild on one doc and the count looks right.
    ///
    /// A daemon whose pull under-delivered holds a doc short of history. The
    /// disk→doc rebuild then reads `_order.json`, finds states the doc lacks,
    /// concludes they are new, and re-creates them — **with the ids off disk**.
    /// Those are new CRDT items: yjs identifies items by (client, clock) and
    /// never by content, so when the server's original copies arrive they merge
    /// alongside rather than onto them, and the project ends up holding every
    /// state twice under one id. 47 projects reached that state on 2026-09-09.
    #[test]
    fn rebuilding_a_partially_hydrated_doc_duplicates_every_state() {
        let root = tempfile::tempdir().unwrap();
        let states = root.path().join("states");
        write(&states.join("alpha.jsx"), "AAA");
        write(&states.join("beta.jsx"), "BBB");
        write(
            &states.join("_order.json"),
            r#"[{"id":"id1","name":"Alpha","slug":"alpha"},{"id":"id2","name":"Beta","slug":"beta"}]"#,
        );

        // The cloud's copy: both states, authored by whoever created them.
        let cloud = Doc::new();
        apply_states_order_from_disk(&cloud, root.path()).unwrap();
        assert_eq!(state_count(&cloud), 2);

        // A daemon that downloaded none of it — the extreme of an
        // under-delivered pull, and the same shape as a partial one.
        let daemon = Doc::new();
        apply_states_order_from_disk(&daemon, root.path()).unwrap();

        // The cloud's updates arrive afterwards and merge.
        let cloud_update = cloud
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        daemon
            .transact_mut()
            .apply_update(yrs::Update::decode_v1(&cloud_update).unwrap())
            .unwrap();

        assert_eq!(
            state_count(&daemon),
            4,
            "two lineages of the same two states merge to four entries"
        );
        let ids = state_ids(&daemon);
        assert_eq!(
            ids,
            vec!["id1", "id2", "id1", "id2"],
            "and every id appears twice, which is what puts two frames on the canvas"
        );
    }

    /// A state file dropped into a project before its engine starts is adopted
    /// once. `SyncEngine::start` adopts the orphan and then re-applies every
    /// file newer than the baseline before `_order.json` has been written, so
    /// the second pass finds the slug in the doc but not in the file. It used
    /// to mint a fresh uuid there and leave the project with `pay` and `pay-2`.
    #[test]
    fn reapplying_an_adopted_file_before_order_is_written_does_not_duplicate() {
        let root = tempfile::tempdir().unwrap();
        let states = root.path().join("states");
        write(&states.join("pay.jsx"), "<div>Pay</div>");

        let doc = Doc::new();
        adopt_orphans_from_disk(&doc, root.path()).unwrap();
        assert_eq!(state_count(&doc), 1);
        assert!(!states.join("_order.json").exists());

        // The rescan's per-slug re-apply, in the same window.
        apply_state_code_from_disk(&doc, root.path(), "pay").unwrap();
        assert_eq!(state_count(&doc), 1, "the adopted state is reused, not minted again");

        // An edit in the same window still lands on that state.
        write(&states.join("pay.jsx"), "<div>Pay now</div>");
        apply_state_code_from_disk(&doc, root.path(), "pay").unwrap();
        assert_eq!(state_count(&doc), 1);
        write_ydoc_to_folder(&doc, root.path()).unwrap();
        assert!(!states.join("pay-2.jsx").exists());
        assert_eq!(std::fs::read_to_string(states.join("pay.jsx")).unwrap(), "<div>Pay now</div>");
    }

    /// B2 safety net: a differing non-empty local file is archived to `_trash/`
    /// before the doc overwrites it, so nothing is silently lost.
    #[test]
    fn write_archives_differing_existing_file() {
        let root = tempfile::tempdir().unwrap();
        let states = root.path().join("states");
        write(&states.join("idle.jsx"), "<div>A</div>");
        write(
            &states.join("_order.json"),
            r#"[{"id":"id1","name":"Idle","slug":"idle"}]"#,
        );
        let doc = Doc::new();
        apply_states_order_from_disk(&doc, root.path()).unwrap();
        write_ydoc_to_folder(&doc, root.path()).unwrap(); // disk == doc, no archive

        // A newer local edit the daemon never ingested.
        write(&states.join("idle.jsx"), "<div>LOCAL EDIT</div>");
        // Doc still holds "<div>A</div>" → next write would clobber it.
        write_ydoc_to_folder(&doc, root.path()).unwrap();

        assert_eq!(
            std::fs::read_to_string(states.join("idle.jsx")).unwrap(),
            "<div>A</div>",
            "doc content written"
        );
        let trash = root.path().join("_trash").join("states");
        let archived: Vec<_> = std::fs::read_dir(&trash).unwrap().flatten().collect();
        assert_eq!(archived.len(), 1, "one archived copy");
        assert_eq!(
            std::fs::read_to_string(archived[0].path()).unwrap(),
            "<div>LOCAL EDIT</div>",
            "prior local content recoverable in _trash"
        );
    }

    /// B2 safety net is silent in the steady state: an unchanged re-write makes
    /// no `_trash/` copy.
    #[test]
    fn write_does_not_archive_identical_file() {
        let root = tempfile::tempdir().unwrap();
        let states = root.path().join("states");
        write(&states.join("idle.jsx"), "<div>A</div>");
        write(
            &states.join("_order.json"),
            r#"[{"id":"id1","name":"Idle","slug":"idle"}]"#,
        );
        let doc = Doc::new();
        apply_states_order_from_disk(&doc, root.path()).unwrap();
        write_ydoc_to_folder(&doc, root.path()).unwrap();
        write_ydoc_to_folder(&doc, root.path()).unwrap();
        assert!(
            !root.path().join("_trash").exists(),
            "no _trash on identical re-write"
        );
    }

    /// B2 resurrection guard: a previously-synced slug deleted offline (file
    /// gone, but `_order.json` still lists it) is pruned from `_order.json`.
    #[test]
    fn reconcile_offline_deletions_prunes_missing_manifest_slug() {
        let root = tempfile::tempdir().unwrap();
        let states = root.path().join("states");
        write(&states.join("alpha.jsx"), "AAA");
        write(&states.join("beta.jsx"), "BBB");
        let order = r#"[{"id":"id1","name":"Alpha","slug":"alpha"},{"id":"id2","name":"Beta","slug":"beta"}]"#;
        write(&states.join("_order.json"), order);

        // Seed doc + write manifest (records alpha+beta as known-synced).
        let doc = Doc::new();
        apply_states_order_from_disk(&doc, root.path()).unwrap();
        write_ydoc_to_folder(&doc, root.path()).unwrap();

        // User deletes beta.jsx offline; _order.json still lists it.
        std::fs::remove_file(states.join("beta.jsx")).unwrap();
        write(&states.join("_order.json"), order);

        let dropped = reconcile_offline_deletions(root.path()).unwrap();
        assert_eq!(dropped, 1, "beta detected as an offline deletion");
        let pruned: Vec<StateOrderEntry> = read_json(&states.join("_order.json"));
        assert_eq!(pruned.len(), 1);
        assert_eq!(pruned[0].slug, "alpha");
    }

    /// B2 guard: a brand-new entry not yet in the manifest (e.g. an agent added
    /// it to `_order.json` before the daemon synced it) is not a deletion.
    #[test]
    fn reconcile_offline_deletions_keeps_new_unsynced_entry() {
        let root = tempfile::tempdir().unwrap();
        let states = root.path().join("states");
        write(&states.join("alpha.jsx"), "AAA");
        write(&states.join("_order.json"), r#"[{"id":"id1","name":"Alpha","slug":"alpha"}]"#);
        let doc = Doc::new();
        apply_states_order_from_disk(&doc, root.path()).unwrap();
        write_ydoc_to_folder(&doc, root.path()).unwrap(); // manifest = [alpha]

        // Fresh entry whose file is missing and which the manifest never recorded.
        write(
            &states.join("_order.json"),
            r#"[{"id":"id1","name":"Alpha","slug":"alpha"},{"id":"id2","name":"Gamma","slug":"gamma"}]"#,
        );
        let dropped = reconcile_offline_deletions(root.path()).unwrap();
        assert_eq!(dropped, 0, "new unsynced entry is not a deletion");
        let order: Vec<StateOrderEntry> = read_json(&states.join("_order.json"));
        assert_eq!(order.len(), 2);
    }

    /// #190: an artboard height authored in `_order.json` round-trips through
    /// the doc and back to disk instead of being dropped to the 600 default.
    /// Covers both halves the bug broke: disk→doc injection (so a sync/agent-
    /// created tall state is born with its height) and doc→disk persistence (so
    /// an editor-set height isn't clobbered on the next reconcile).
    #[test]
    fn state_height_round_trips_through_order_json() {
        let root = tempfile::tempdir().unwrap();
        let states = root.path().join("states");
        write(&states.join("tall.jsx"), "<div style={{height:5000}} />");
        // height is present; width is absent (the asymmetric real-world case).
        write(
            &states.join("_order.json"),
            r#"[{"id":"id1","name":"Tall","slug":"tall","height":5000.0}]"#,
        );

        // disk → doc: the minted state Map carries the height.
        let doc = Doc::new();
        apply_states_order_from_disk(&doc, root.path()).unwrap();
        assert_eq!(state_count(&doc), 1);
        assert_eq!(height_of(&doc, "id1"), Some(5000.0), "height injected into doc");

        // doc → disk: writing the doc back preserves the height in _order.json.
        // This round-trip previously reset it to undefined, and so to 600.
        write_ydoc_to_folder(&doc, root.path()).unwrap();
        let order: Vec<StateOrderEntry> = read_json(&states.join("_order.json"));
        assert_eq!(order.len(), 1);
        assert_eq!(order[0].height, Some(5000.0), "height persisted to _order.json");

        // A second reconcile (the clobber path) keeps it intact.
        let doc2 = Doc::new();
        apply_states_order_from_disk(&doc2, root.path()).unwrap();
        assert_eq!(height_of(&doc2, "id1"), Some(5000.0), "height survives re-apply");
    }
}
