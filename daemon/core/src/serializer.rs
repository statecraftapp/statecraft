//! Folder-per-project ↔ Y.Doc serialization.

use std::collections::HashSet;
use std::path::Path;

use anyhow::{Context, Result};
use serde_json::Value;
use yrs::{Any, Array, GetString, Map, MapRef, Out, ReadTxn};

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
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

/// Sync's record for 1 project folder, in `.sync-state.json`. The watcher
/// ignores files whose name starts with a dot.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStateManifest {
    /// Files that version 2.0.1 wrote, by name. Read once, when `matched` is
    /// made. The time of its last write is ignored: it can be later than an edit
    /// that the server refused.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub state_slugs: Vec<String>,
    /// What each file held when it last matched the app. See `project_files`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched: Option<crate::project_files::Matched>,
    /// The server and project this folder belongs to. See `folder_links`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

/// The server and project a folder says it belongs to.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FolderIds {
    pub server_id: Option<String>,
    pub project_id: Option<String>,
}

/// Read a folder's IDs. Folders from version 2.0.1 have no record of their own,
/// so the ID in `project.json` counts when there is none.
pub fn read_folder_ids(project_folder: &Path) -> FolderIds {
    let state = read_sync_state_manifest(project_folder).unwrap_or_default();
    let project_id = state.project_id.or_else(|| {
        match read_json_file::<Value>(project_folder, "project.json") {
            JsonFile::Value(meta) => meta.get("id").and_then(Value::as_str).map(str::to_string),
            _ => None,
        }
    });
    FolderIds {
        server_id: state.server_id,
        project_id: project_id.filter(|id| !id.is_empty()),
    }
}

/// Record which server and project a folder belongs to. Makes the folder if it
/// is missing, and keeps the rest of the record.
pub fn write_folder_ids(project_folder: &Path, server_id: &str, project_id: &str) -> Result<()> {
    let mut state = read_sync_state_manifest(project_folder).unwrap_or_default();
    if state.server_id.as_deref() == Some(server_id)
        && state.project_id.as_deref() == Some(project_id)
    {
        return Ok(());
    }
    state.server_id = Some(server_id.to_string());
    state.project_id = Some(project_id.to_string());
    atomic_write(
        &project_folder.join(SYNC_STATE_FILE),
        (serde_json::to_string_pretty(&state)? + "\n").as_bytes(),
    )
}

/// Filename of the known-slugs manifest, relative to the project folder.
pub const SYNC_STATE_FILE: &str = ".sync-state.json";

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
pub(crate) fn is_state_source_file(name: &str) -> bool {
    name.ends_with(".jsx") || name.ends_with(".vue")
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

/// What a Mac compares when it looks for a file. `Café` and `café` are 1 file,
/// and so are the 2 ways to store an accented letter.
pub fn name_key(name: &str) -> String {
    icu_normalizer::ComposingNormalizerBorrowed::new_nfc().normalize(name).to_lowercase()
}

pub(crate) fn dedupe_slug(base: &str, taken: &HashSet<String>) -> String {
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

/// Write `contents` to `path`, and make its folder if it is missing.
pub fn atomic_write(path: &Path, contents: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
    }
    write_in_folder(path, contents)
}

/// Write `contents` to `path` via tmp + rename so a crash never leaves a
/// half-written file. Fails if the folder is missing. Use it for files that sync
/// keeps up to date: a person can move the folder at any moment, and making it
/// again would leave a second one in the old place.
pub(crate) fn write_in_folder(path: &Path, contents: &[u8]) -> Result<()> {
    let tmp = path.with_extension(match path.extension() {
        Some(ext) => format!("{}.tmp", ext.to_string_lossy()),
        None => "tmp".into(),
    });
    std::fs::write(&tmp, contents).with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, path)
        .with_context(|| format!("renaming {} → {}", tmp.display(), path.display()))?;
    Ok(())
}

/// `YYYYMMDD-HHMMSS` in UTC. The daemon deliberately avoids a `chrono`
/// dependency (the rest of the crate gets by on `std::time`), so this does the
/// civil-date conversion by hand via Howard Hinnant's `civil_from_days`
/// algorithm. Used to suffix archived-folder names so repeated deletes of the
/// same slug never collide.
pub(crate) fn utc_stamp() -> String {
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
/// Backend. Called by the CLI's `project create` after the
/// `projects:create` mutation returns so the sync folder isn't a
/// half-empty stub until the next reconcile pass. In the round-3 trial run
/// CLI-created projects took 3-15 min to fully materialise, which made it
/// look like the create had silently failed. The daemon's later reconcile
/// sees the same content and is a no-op.
///
/// A `project.json` that names a project is left alone. Either the daemon has
/// already written it, or the folder belongs to another project.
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
    let named = read_json_value(&path)
        .and_then(|old| old.get("id").and_then(Value::as_str).map(|id| !id.is_empty()))
        .unwrap_or(false);
    if named {
        return Ok(());
    }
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

/// Save what each file holds. Keeps the rest of the record.
pub(crate) fn write_matched(
    project_folder: &Path,
    matched: &crate::project_files::Matched,
) -> Result<()> {
    let mut state = read_sync_state_manifest(project_folder).unwrap_or_default();
    if state.matched.as_ref() == Some(matched) {
        return Ok(());
    }
    state.matched = Some(matched.clone());
    state.state_slugs.clear();
    write_in_folder(
        &project_folder.join(SYNC_STATE_FILE),
        (serde_json::to_string_pretty(&state)? + "\n").as_bytes(),
    )
}

/// `None` when the record is missing or cannot be read. Then no file counts as
/// matched, so sync removes nothing.
pub(crate) fn read_sync_state_manifest(project_folder: &Path) -> Option<SyncStateManifest> {
    let raw = std::fs::read_to_string(project_folder.join(SYNC_STATE_FILE)).ok()?;
    serde_json::from_str(&raw).ok()
}

/// List the slugs (filename stems, `.jsx`/`.vue` stripped) of source files in
/// `dir`. Mirrors the prune scan's file filter and the watcher's slug parse.
pub(crate) fn scan_source_slugs(dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    entries
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| is_state_source_file(name))
        .map(|name| name.trim_end_matches(".jsx").trim_end_matches(".vue").to_string())
        .collect()
}

/// Read a number key as an Option: `None` if missing or not numeric.
/// Unlike `map_number`, this preserves the absent-vs-zero distinction, which
/// matters for a frame's width/height (absent = auto-fit).
pub(crate) fn map_opt_number<T: ReadTxn>(tx: &T, map: &MapRef, key: &str) -> Option<f64> {
    match map.get(tx, key) {
        Some(Out::Any(Any::Number(n))) => Some(n),
        Some(Out::Any(Any::BigInt(i))) => Some(i as f64),
        _ => None,
    }
}

/// Convert a Y.Map to a best-effort JSON object by reading its entries.
/// Used for snapshots/comments (round-tripped but not diff-applied).
pub(crate) fn map_to_json<T: ReadTxn>(tx: &T, map: &MapRef) -> Value {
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

/// What a JSON file in a project folder holds.
#[derive(Debug)]
pub(crate) enum JsonFile<T> {
    Missing,
    /// The file is there, but it is half-written, is not the expected JSON, or
    /// cannot be read safely.
    Unreadable(String),
    Value(T),
}

/// Largest project file sync reads.
const MAX_PROJECT_FILE_BYTES: usize = 8 * 1024 * 1024;

/// Read `rel` in the project folder, without following a link out of it.
pub(crate) fn read_project_file(project_folder: &Path, rel: &str) -> Result<String> {
    let bytes =
        crate::confined_fs::read_regular_file(project_folder, rel, MAX_PROJECT_FILE_BYTES)?;
    String::from_utf8(bytes).with_context(|| format!("`{rel}` is not UTF-8 text"))
}

pub(crate) fn read_json_file<T: serde::de::DeserializeOwned>(project_folder: &Path, rel: &str) -> JsonFile<T> {
    match std::fs::symlink_metadata(project_folder.join(rel)) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return JsonFile::Missing,
        Err(err) => return JsonFile::Unreadable(err.to_string()),
        Ok(_) => {}
    }
    match read_project_file(project_folder, rel)
        .and_then(|raw| serde_json::from_str(&raw).map_err(Into::into))
    {
        Ok(value) => JsonFile::Value(value),
        Err(err) => JsonFile::Unreadable(format!("{err:#}")),
    }
}

pub(crate) const ORDER_FILE: &str = "states/_order.json";

/// Is `slug` a plain file name? An entry in `_order.json` must not lead to a
/// file outside `states/`.
pub(crate) fn is_plain_slug(slug: &str) -> bool {
    !slug.is_empty() && !slug.starts_with('.') && !slug.contains(['/', '\\', '\0'])
}

fn read_json_value(path: &Path) -> Option<Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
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
mod stamp_tests {
    use super::*;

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

#[cfg(test)]
mod seed_tests {
    use super::*;

    #[test]
    fn a_new_folder_gets_its_project_json_straight_away() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("checkout");
        seed_project_json(&folder, "new", "checkout", "Checkout", "", "", "ds-new", "react").unwrap();
        assert_eq!(read_json_value(&folder.join("project.json")).unwrap()["id"], "new");
    }
}
