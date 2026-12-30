//! Keeps a project folder and the app the same.
//!
//! Sync never changes its copy of the document. [`read`] finds what changed in
//! the files since they last matched the app, and the server applies it with
//! `sync.applyEdits`. [`write`] then writes the document to the files. It only
//! replaces a file that still holds what was last read or written here, so an
//! edit that is not sent yet stays in its file.
//!
//! What each file held when it last matched is in `.sync-state.json`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map as JsonMap, Value};
use sha2::{Digest, Sha256};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Array, Doc, GetString, MapRef, Out, ReadTxn, StateVector, Transact};

use crate::jsx_sanitize::{collect_pids, sanitize_state_jsx};
use crate::serializer::{
    dedupe_slug, is_plain_slug, is_state_source_file, map_opt_number, map_to_json,
    name_key, read_json_file, read_project_file, read_sync_state_manifest, slugify, state_file_ext, title_case_from_slug, utc_stamp,
    write_in_folder, write_matched, JsonFile, StateOrderEntry, SyncStateManifest, ORDER_FILE,
};
use crate::yjs_schema::{
    get_comments, get_meta, get_snapshots, get_states, get_sticky_notes, get_transitions,
    in_trash, map_number, map_string, map_string_opt, map_width, state_code_text,
};

type Entry = JsonMap<String, Value>;

const MAX_MESSAGES: usize = 20;
/// Longer than an editor takes to open a file and write to it.
const SAVE_TIME: std::time::Duration = std::time::Duration::from_millis(20);

/// One change made in a project file. See `backend/lib/syncEdits.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Edit {
    Code {
        frame_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        base_hash: Option<String>,
        code: String,
        file_time: u64,
    },
    AddFrame {
        frame_id: String,
        name: String,
        code: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        width: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        height: Option<f64>,
        file_time: u64,
    },
    FrameField { frame_id: String, field: &'static str, base: Value, value: Value },
    Order { base: Vec<String>, value: Vec<String> },
    ProjectField { field: &'static str, base: Value, value: Value },
    Transition { id: String, base: Value, value: Value },
    Note { id: String, base: Value, value: Value },
}

impl Edit {
    /// Roughly how many bytes it takes to send.
    pub fn size(&self) -> usize {
        match self {
            Edit::Code { code, .. } | Edit::AddFrame { code, .. } => code.len() + 200,
            _ => 500,
        }
    }
}

/// The file of 1 frame, and what it held when it last matched the app.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct FrameFile {
    /// File name in `states/`.
    pub file: String,
    /// The frame's name when the file was named.
    pub name: String,
    /// Hash of the file. `None` if it has never matched.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw: Option<String>,
    /// Hash of the code that the app got from the file. It differs from `raw`
    /// when repeated element IDs were replaced.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// Sync removed the file, because the frame is in Trash. The name stays
    /// taken, so a restore brings back the same file.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub removed: bool,
    /// Sync is removing the file, because the frame is in Trash or was deleted.
    /// If sync stops part of the way, the missing file is no delete by a person,
    /// and the next pass tries again.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub removing: bool,
    /// A person renamed the file, and the app does not have the new name yet.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub renamed: bool,
}

/// What the files of a project held when they last matched the app.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Matched {
    generation: Option<String>,
    /// Which changes of the document the folder has.
    state_vector: Option<String>,
    /// By frame ID. A file with no known frame has the ID `file:<name>`.
    frames: BTreeMap<String, FrameFile>,
    /// IDs given to new files before the server was told, by file name. The
    /// same ID is sent again if the reply is lost.
    adding: BTreeMap<String, String>,
    /// Files that sync made or is replacing, and that no frame has, with their
    /// hashes. Sync removes them. They are never new frames, even if sync
    /// stopped part of the way through a rename.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    spare: BTreeMap<String, String>,
    project: Option<Entry>,
    order: Option<Vec<StateOrderEntry>>,
    transitions: Option<BTreeMap<String, Entry>>,
    notes: Option<BTreeMap<String, Entry>>,
    /// What to tell a person who reads `_status.md`.
    messages: Vec<String>,
}

impl Matched {
    /// Does `server` include every change that the folder has? False if the
    /// folder never matched.
    pub fn is_within(&self, server: &StateVector) -> bool {
        let known = self.state_vector.as_ref().and_then(|v| B64.decode(v).ok());
        known
            .and_then(|b| StateVector::decode_v1(&b).ok())
            .is_some_and(|known| has_all(server, &known))
    }

    /// Add the changes in `more` to the folder's state vector. A larger state
    /// vector only makes sync more careful: it removes fewer files after "delete
    /// for good", and compares more files with a server restored from a backup.
    fn add_changes(&mut self, more: StateVector) {
        let mut known = self
            .state_vector
            .as_ref()
            .and_then(|v| B64.decode(v).ok())
            .and_then(|b| StateVector::decode_v1(&b).ok())
            .unwrap_or_default();
        known.merge(more);
        self.state_vector = Some(B64.encode(known.encode_v1()));
    }

    pub fn file_of(&self, frame_id: &str) -> Option<&str> {
        self.frames.get(frame_id).map(|f| f.file.as_str())
    }

    /// The files of these frames are gone for a known reason, so a later pass
    /// writes them again if the app still has the frames.
    pub fn forget_files(&mut self, frames: &[String]) {
        for id in frames {
            if let Some(file) = self.frames.get_mut(id) {
                file.raw = None;
            }
        }
    }

    pub fn messages(&self) -> &[String] {
        &self.messages
    }

    fn tell(&mut self, message: String) {
        self.messages.push(format!("{}: {message}", utc_stamp()));
        let extra = self.messages.len().saturating_sub(MAX_MESSAGES);
        self.messages.drain(..extra);
    }
}

/// Hashes of files that have not been saved since they were read, so each pass
/// does not read every file again.
#[derive(Default)]
pub struct HashCache(HashMap<String, (SystemTime, u64, String)>);

/// What [`read`] found.
pub struct Reading {
    pub edits: Vec<Edit>,
    /// The record to keep once the server has the edits.
    after: Matched,
    /// The server was restored from an older copy.
    pub older: bool,
    /// Files that sync could not read or use, and why.
    pub problems: Vec<String>,
    /// Frames in the app whose files are gone. A person deleted them, unless they
    /// come back in a moment.
    pub missing: Vec<String>,
}

pub fn hash(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// Does `doc` hold every change that `wanted` names?
pub fn has_all(doc: &StateVector, wanted: &StateVector) -> bool {
    wanted.iter().all(|(client, clock)| doc.get(client) >= *clock)
}

enum Look {
    Missing,
    /// It holds what the record says.
    Same,
    Changed { text: String, raw: String, time: u64 },
    Unreadable(String),
}

/// Did iCloud Drive move the file off this Mac? Before macOS 14, iCloud Drive
/// replaces a file that it has not opened for some time with a small file
/// called `.<name>.icloud`, in the same folder. From macOS 14 the file keeps its
/// name, and reading it downloads it, so it is never missing.
pub fn in_icloud_only(path: &Path) -> bool {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else { return false };
    let stub = dir.join(format!(".{}.icloud", name.to_string_lossy()));
    std::fs::symlink_metadata(stub).is_ok_and(|m| m.is_file())
}

const IN_ICLOUD_ONLY: &str =
    "iCloud Drive moved it off this Mac. Open it in Finder to download it.";

fn look(cache: &mut HashCache, folder: &Path, file: &str, known: Option<&str>) -> Look {
    let rel = format!("states/{file}");
    let meta = match std::fs::symlink_metadata(folder.join(&rel)) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if in_icloud_only(&folder.join(&rel)) {
                return Look::Unreadable(IN_ICLOUD_ONLY.to_string());
            }
            return Look::Missing;
        }
        Err(err) => return Look::Unreadable(err.to_string()),
    };
    let saved = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
    if let Some((at, len, raw)) = cache.0.get(file) {
        if *at == saved && *len == meta.len() && Some(raw.as_str()) == known {
            return Look::Same;
        }
    }
    let text = match read_project_file(folder, &rel) {
        Ok(text) => text,
        Err(err) => return Look::Unreadable(format!("{err:#}")),
    };
    let raw = hash(text.as_bytes());
    // A file saved moments ago can be saved again with the same time.
    if saved.elapsed().is_ok_and(|age| age > Duration::from_secs(2)) {
        cache.0.insert(file.to_string(), (saved, meta.len(), raw.clone()));
    }
    if known == Some(raw.as_str()) {
        return Look::Same;
    }
    let time = saved
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    Look::Changed { text, raw, time }
}

/// Was the server restored from a copy older than the folder?
fn is_older(doc: &Doc, record: &Matched, generation: Option<&str>) -> bool {
    record.generation.as_deref() == generation
        && record.state_vector.as_ref().is_some_and(|known| {
            let known = B64.decode(known).ok().and_then(|b| StateVector::decode_v1(&b).ok());
            known.is_some_and(|known| !has_all(&doc.transact().state_vector(), &known))
        })
}

/// A frame as the app has it.
struct Frame {
    id: String,
    name: String,
    width: Option<Value>,
    height: Option<f64>,
    /// `None` if the document has no code for it, which is a fault in the
    /// document. Its file is left alone.
    code: Option<String>,
}

/// The app's copy of everything that is also in a file people can edit.
struct App {
    ext: &'static str,
    ids: [String; 3],
    project: Entry,
    /// In the order that people see them.
    frames: Vec<Frame>,
    trashed: Vec<Frame>,
    transitions: Vec<(String, Entry)>,
    notes: Vec<(String, Entry)>,
    comments: Vec<Value>,
    snapshots: Vec<Value>,
}

const PROJECT_TEXTS: [&str; 4] = ["name", "goal", "description", "designSystemId"];
const TRANSITION_TEXTS: [&str; 4] = ["fromStateId", "toStateId", "label", "fromElementPid"];
const NOTE_TEXTS: [&str; 2] = ["text", "color"];
const NOTE_NUMBERS: [&str; 4] = ["x", "y", "width", "height"];

impl App {
    fn of(doc: &Doc) -> App {
        // Getting a list takes a write lock the first time, so get them all
        // before the read transaction.
        let (meta, states) = (get_meta(doc), get_states(doc));
        let (transitions, notes) = (get_transitions(doc), get_sticky_notes(doc));
        let (comments, snapshots) = (get_comments(doc), get_snapshots(doc));
        let tx = doc.transact();

        let framework =
            map_string_opt(&tx, &meta, "framework").unwrap_or_else(|| "react".to_string());
        let mut project: Entry =
            PROJECT_TEXTS.iter().map(|k| (k.to_string(), json!(map_string(&tx, &meta, k)))).collect();
        if map_string_opt(&tx, &meta, "description").is_none() {
            if let Some(legacy) = map_string_opt(&tx, &meta, "constraints") {
                project.insert("description".into(), json!(legacy));
            }
        }
        project.insert("version".into(), json!(map_number(&tx, &meta, "version", 1.0)));

        let maps = |list: &yrs::ArrayRef| -> Vec<MapRef> {
            list.iter(&tx)
                .filter_map(|item| if let Out::YMap(m) = item { Some(m) } else { None })
                .collect()
        };
        // Transitions that join a frame in Trash are hidden until it is restored.
        let hidden: HashSet<String> = maps(&states)
            .iter()
            .filter(|m| in_trash(&tx, m))
            .map(|m| map_string(&tx, m, "id"))
            .collect();
        let joined: Vec<MapRef> = maps(&transitions)
            .into_iter()
            .filter(|t| {
                !hidden.contains(&map_string(&tx, t, "fromStateId"))
                    && !hidden.contains(&map_string(&tx, t, "toStateId"))
            })
            .collect();
        // A frame that was never moved in the list uses its place in the array.
        // See `orderedFrames` in backend/yjsSchema.ts.
        let mut frames: Vec<(f64, MapRef)> = maps(&states)
            .into_iter()
            .enumerate()
            .map(|(at, m)| (map_opt_number(&tx, &m, "listPosition").unwrap_or(at as f64), m))
            .collect();
        frames.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut seen = HashSet::new();
        let (trashed, frames): (Vec<_>, Vec<_>) =
            frames.into_iter().map(|(_, m)| m).partition(|m| in_trash(&tx, m));
        let mut of = |maps: Vec<MapRef>| -> Vec<Frame> {
            maps.into_iter()
                .map(|m| Frame {
                    id: map_string(&tx, &m, "id"),
                    name: map_string(&tx, &m, "name"),
                    width: map_width(&tx, &m),
                    height: map_opt_number(&tx, &m, "height"),
                    code: state_code_text(&tx, &m).map(|t| t.get_string(&tx)),
                })
                .filter(|f| !f.id.is_empty() && seen.insert(f.id.clone()))
                .collect()
        };
        let (frames, trashed) = (of(frames), of(trashed));

        let entries = |list: &[MapRef], texts: &[&str], numbers: &[&str]| {
            list.iter()
                .map(|m| {
                    let Value::Object(raw) = map_to_json(&tx, m) else { unreachable!() };
                    (map_string(&tx, m, "id"), entry_of(&raw, texts, numbers, None))
                })
                .collect()
        };
        App {
            ext: state_file_ext(&framework),
            ids: [map_string(&tx, &meta, "id"), map_string(&tx, &meta, "slug"), framework],
            project,
            frames,
            trashed,
            transitions: entries(&joined, &TRANSITION_TEXTS, &[]),
            notes: entries(&maps(&notes), &NOTE_TEXTS, &NOTE_NUMBERS),
            comments: maps(&comments).iter().map(|m| map_to_json(&tx, m)).collect(),
            snapshots: maps(&snapshots).iter().map(|m| map_to_json(&tx, m)).collect(),
        }
    }

    /// The frame with this ID, live or in Trash.
    fn frame(&self, id: &str) -> Option<&Frame> {
        self.frames.iter().chain(&self.trashed).find(|f| f.id == id)
    }

    fn in_trash(&self, id: &str) -> bool {
        self.trashed.iter().any(|f| f.id == id)
    }

    fn order(&self) -> Vec<StateOrderEntry> {
        self.frames
            .iter()
            .map(|f| StateOrderEntry {
                id: f.id.clone(),
                name: f.name.clone(),
                slug: String::new(),
                width: f.width.clone(),
                height: f.height,
            })
            .collect()
    }
}

/// The fields of a transition or note that sync knows. Empty text is the same
/// as no text. A number that the file leaves out is not a request to clear it,
/// so it comes from `base`.
fn entry_of(raw: &Entry, texts: &[&str], numbers: &[&str], base: Option<&Entry>) -> Entry {
    let text = |k: &&str| {
        raw.get(*k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(|s| (k.to_string(), json!(s)))
    };
    let number = |k: &&str| {
        let n = raw.get(*k).and_then(Value::as_f64);
        let n = n.or_else(|| base?.get(*k)?.as_f64());
        n.map(|n| (k.to_string(), json!(n)))
    };
    texts.iter().filter_map(text).chain(numbers.iter().filter_map(number)).collect()
}

fn stem(file: &str) -> &str {
    file.rsplit_once('.').map_or(file, |(stem, _)| stem)
}

fn source_files(folder: &Path) -> BTreeSet<String> {
    let Ok(entries) = std::fs::read_dir(folder.join("states")) else { return BTreeSet::new() };
    entries
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| is_state_source_file(name) && is_plain_slug(name))
        .collect()
}

/// The first record for a folder. Which file belongs to which frame comes from
/// `_order.json`. Nothing counts as matched, so each file that differs from the
/// app is compared as if both changed.
fn first_record(
    app: &App,
    order: &[StateOrderEntry],
    written: &[String],
    files: &BTreeSet<String>,
) -> Matched {
    let mut frames: BTreeMap<String, FrameFile> = BTreeMap::new();
    let mut taken: HashSet<String> = HashSet::new();
    let mut add = |id: &str, name: &str, slug: &str| {
        if !frames.contains_key(id) && taken.insert(slug.to_string()) {
            let other = if app.ext == "vue" { "jsx" } else { "vue" };
            let names = [format!("{slug}.{}", app.ext), format!("{slug}.{other}")];
            let file = names
                .iter()
                .find_map(|n| files.get(n).or_else(|| files.iter().find(|f| name_key(f) == name_key(n))))
                .unwrap_or(&names[0])
                .clone();
            frames.insert(id.to_string(), FrameFile { file, name: name.to_string(), ..FrameFile::default() });
        }
    };
    for e in order.iter().filter(|e| !e.id.is_empty() && is_plain_slug(&e.slug)) {
        // An entry for a frame that the app does not have is a new frame, unless
        // sync wrote its file. Then the frame was deleted in the app.
        if app.frame(&e.id).is_some() || written.contains(&e.slug) {
            add(&e.id, &e.name, &e.slug);
        }
    }
    let mut named: HashSet<String> = order.iter().map(|e| e.slug.clone()).collect();
    for frame in &app.frames {
        if !order.iter().any(|e| e.id == frame.id && is_plain_slug(&e.slug)) {
            let slug = dedupe_slug(&frame_slug(frame), &named);
            add(&frame.id, &frame.name, &slug);
            named.insert(slug);
        }
    }
    for slug in written {
        if is_plain_slug(slug) {
            add(&format!("file:{slug}"), slug, slug);
        }
    }
    Matched { frames, ..Matched::default() }
}

fn frame_slug(frame: &Frame) -> String {
    slugify(if frame.name.is_empty() { &frame.id } else { &frame.name })
}

/// An editable JSON file, or `None` if it is missing or cannot be read.
fn json_file<T: serde::de::DeserializeOwned>(
    folder: &Path,
    rel: &str,
    problems: &mut Vec<String>,
) -> Option<T> {
    match read_json_file(folder, rel) {
        JsonFile::Value(value) => Some(value),
        JsonFile::Missing => None,
        JsonFile::Unreadable(why) => {
            problems.push(format!(
                "`{rel}` cannot be read, so changes to it are not in the app: {why}"
            ));
            None
        }
    }
}

/// Entries by ID. An entry with no ID gets one from its content, so that
/// sending it again does not add it twice.
fn entries_by_id(
    entries: Vec<Value>,
    texts: &[&str],
    numbers: &[&str],
    base: Option<&BTreeMap<String, Entry>>,
) -> BTreeMap<String, Entry> {
    let mut out = BTreeMap::new();
    for (at, value) in entries.iter().enumerate() {
        let Some(raw) = value.as_object() else { continue };
        let id = match raw.get("id").and_then(Value::as_str) {
            Some(id) if !id.is_empty() => id.to_string(),
            _ => hash(format!("{at} {value}").as_bytes())[..24].to_string(),
        };
        let entry = entry_of(raw, texts, numbers, base.and_then(|b| b.get(&id)));
        out.entry(id).or_insert(entry);
    }
    out
}

/// The differences between a list in a file and what it last held.
fn entry_edits(
    now: &BTreeMap<String, Entry>,
    matched: Option<&BTreeMap<String, Entry>>,
    app: &[(String, Entry)],
    older: bool,
    edit: fn(String, Value, Value) -> Edit,
    edits: &mut Vec<Edit>,
) {
    let in_app = |id: &str| app.iter().find(|(known, _)| known == id).map(|(_, e)| e);
    let value = |e: Option<&Entry>| e.map_or(Value::Null, |e| Value::Object(e.clone()));
    for (id, entry) in now {
        let before = matched.and_then(|m| m.get(id));
        let current = in_app(id);
        if current == Some(entry) || (before == Some(entry) && !older) {
            continue;
        }
        let base = if older { current } else { before };
        edits.push(edit(id.clone(), value(base), value(Some(entry))));
    }
    // An older server may never have had the entry, so nothing is removed.
    for (id, entry) in matched.into_iter().flatten().filter(|_| !older) {
        if !now.contains_key(id) && in_app(id).is_some() {
            edits.push(edit(id.clone(), value(Some(entry)), Value::Null));
        }
    }
}

fn same_value(a: &Value, b: &Value) -> bool {
    match (a.as_f64(), b.as_f64()) {
        (Some(a), Some(b)) => a == b,
        _ => a == b,
    }
}

/// Find what changed in the files since they last matched. Changes `record`
/// only to note new files, and the caller must save it before it sends
/// anything. `None` means that the first record cannot be made yet.
pub fn read(
    doc: &Doc,
    folder: &Path,
    record: &mut Option<Matched>,
    old: &SyncStateManifest,
    generation: Option<&str>,
    cache: &mut HashCache,
) -> Option<Reading> {
    let app = App::of(doc);
    let mut problems = Vec::new();
    let files = source_files(folder);
    let mut order: Option<Vec<StateOrderEntry>> = json_file(folder, ORDER_FILE, &mut problems);
    if record.is_none() && !problems.is_empty() {
        // Without the file there is no telling which frame each file belongs to.
        return None;
    }
    let record = record.get_or_insert_with(|| {
        first_record(&app, order.as_deref().unwrap_or_default(), &old.state_slugs, &files)
    });

    for entry in order.iter_mut().flatten() {
        if entry.width.as_ref().is_none_or(|w| w.is_number() || w == "auto") {
            continue;
        }
        // The server refuses the value, and every other edit sent with it.
        problems.push(format!(
            "`{ORDER_FILE}` has the width {} for \"{}\", so that width is not in the app. Use a \
             number or \"auto\".",
            entry.width.take().unwrap_or_default(),
            entry.name
        ));
        let before = record.order.iter().flatten().find(|e| e.id == entry.id);
        entry.width = match before {
            Some(before) => before.width.clone(),
            None => app.frame(&entry.id).and_then(|f| f.width.clone()),
        };
    }

    let older = is_older(doc, record, generation);

    let entry_for = |id: &str| order.iter().flatten().find(|e| e.id == id);
    // A person renamed a file and changed its name in `_order.json`.
    let owned: HashSet<String> = record.frames.values().map(|f| f.file.clone()).collect();
    for (id, frame) in record.frames.iter_mut().filter(|(_, f)| !files.contains(&f.file)) {
        let Some(entry) = entry_for(id).filter(|e| is_plain_slug(&e.slug)) else { continue };
        let moved = files.iter().find(|f| name_key(stem(f)) == name_key(&entry.slug) && !owned.contains(*f));
        if let Some(file) = moved {
            frame.file = file.clone();
        }
    }
    // A Mac treats `cart.jsx` and `Cart.jsx` as 1 file. See [`name_key`].
    let owned: HashSet<String> = record.frames.values().map(|f| f.file.clone()).collect();
    for frame in record.frames.values_mut().filter(|f| !files.contains(&f.file)) {
        let name = name_key(&frame.file);
        if let Some(file) = files.iter().find(|f| name_key(f) == name && !owned.contains(*f)) {
            frame.file = file.clone();
        }
    }
    find_renamed(&app, folder, record, &files, cache);

    let mut missing = Vec::new();
    let mut after = record.clone();
    let mut edits = Vec::new();
    // Element IDs must be different in every frame, so that none repeat after a
    // restore.
    let mut pids: HashMap<String, HashSet<String>> = HashMap::new();
    for frame in app.frames.iter().chain(&app.trashed) {
        collect_pids(frame.code.as_deref().unwrap_or_default(), pids.entry(frame.id.clone()).or_default());
    }
    let mut clean = |id: &str, text: &str| {
        let others: HashSet<String> =
            pids.iter().filter(|(k, _)| *k != id).flat_map(|(_, v)| v.iter().cloned()).collect();
        let code = sanitize_state_jsx(text, &others);
        let mut own = HashSet::new();
        collect_pids(&code, &mut own);
        pids.insert(id.to_string(), own);
        code
    };

    for (id, known) in record.frames.iter().filter(|(_, f)| f.renamed) {
        let Some(frame) = app.frame(id) else { continue };
        let name = title_case_from_slug(stem(&known.file));
        if frame_slug(frame) != stem(&known.file) {
            edits.push(Edit::FrameField {
                frame_id: id.clone(),
                field: "name",
                base: json!(frame.name),
                value: json!(name),
            });
        }
        let file = after.frames.get_mut(id).expect("cloned from record");
        (file.name, file.renamed) = (name, false);
    }

    for (id, known) in &record.frames {
        let in_app = app.frame(id);
        let size = entry_for(id);
        // With an older server, read every file and compare it with the app.
        let seen = look(cache, folder, &known.file, known.raw.as_deref().filter(|_| !older));
        if known.removed && app.in_trash(id) {
            if !matches!(seen, Look::Missing) {
                problems.push(format!(
                    "`states/{}` is not in the app, because \"{}\" is in Trash. Restore it in the \
                     app, or save the file with a new file name to add it as a new frame.",
                    known.file, known.name
                ));
            }
            continue;
        }
        match (seen, in_app) {
            (Look::Same, _) => {}
            (Look::Missing, Some(_)) => {
                if known.raw.is_some() && !known.removed && !known.removing && !older {
                    missing.push(id.clone());
                }
            }
            (Look::Missing, None) if app.in_trash(id) => {
                let file = after.frames.get_mut(id).expect("cloned from record");
                (file.removed, file.removing) = (true, false);
            }
            (Look::Missing, None) => {
                after.frames.remove(id);
            }
            (Look::Unreadable(why), _) => problems.push(format!(
                "`states/{}` cannot be read, so changes to it are not in the app: {why}",
                known.file
            )),
            (Look::Changed { text, raw, time }, Some(frame)) => {
                let code = clean(id, &text);
                let sent = hash(code.as_bytes());
                let same = frame.code.as_deref() == Some(code.as_str())
                    || (known.code.as_ref() == Some(&sent) && !older);
                if !same {
                    // A file saved while the frame was in Trash may not be based
                    // on the frame's code. With no base, the server compares
                    // times and keeps the other version in Frame history.
                    edits.push(Edit::Code {
                        frame_id: id.clone(),
                        base_hash: known.code.clone().filter(|_| !older && !known.removed),
                        code,
                        file_time: time,
                    });
                }
                let file = after.frames.get_mut(id).expect("cloned from record");
                (file.raw, file.code) = (Some(raw), Some(sent));
            }
            (Look::Changed { text, raw, time }, None) => {
                if older && !id.starts_with("file:") {
                    let code = clean(id, &text);
                    let file = after.frames.get_mut(id).expect("cloned from record");
                    (file.raw, file.code) = (Some(raw), Some(hash(code.as_bytes())));
                    edits.push(Edit::AddFrame {
                        frame_id: id.clone(),
                        name: known.name.clone(),
                        code,
                        width: size.and_then(|e| e.width.clone()),
                        height: size.and_then(|e| e.height),
                        file_time: time,
                    });
                } else {
                    problems.push(format!(
                        "`states/{}` has changes, but its frame was deleted in the app. The file \
                         is left as it is. To add it as a new frame, save it with a new file name.",
                        known.file
                    ));
                }
            }
        }
    }

    let owned: HashSet<String> = record.frames.values().map(|f| f.file.clone()).collect();
    record.adding.retain(|file, _| files.contains(file) && !owned.contains(file));
    for file in files.iter().filter(|f| !owned.contains(*f)) {
        let (text, raw, time) = match look(cache, folder, file, None) {
            // Sync's own file. The next write removes it.
            Look::Changed { raw, .. } if record.spare.get(file) == Some(&raw) => continue,
            Look::Changed { text, raw, time } => (text, raw, time),
            Look::Unreadable(why) => {
                problems.push(format!("`states/{file}` cannot be read, so it is not in the app: {why}"));
                continue;
            }
            Look::Missing | Look::Same => continue,
        };
        let entry = order.iter().flatten().find(|e| name_key(&e.slug) == name_key(stem(file)));
        let id = record.adding.entry(file.clone()).or_insert_with(|| {
            entry
                .map(|e| e.id.clone())
                .filter(|id| !id.is_empty() && !record.frames.contains_key(id))
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
        });
        let name = entry
            .map(|e| e.name.clone())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| title_case_from_slug(stem(file)));
        let code = clean(id, &text);
        after.frames.insert(
            id.clone(),
            FrameFile {
                file: file.clone(),
                name: name.clone(),
                raw: Some(raw),
                code: Some(hash(code.as_bytes())),
                removed: false,
                removing: false,
                renamed: false,
            },
        );
        edits.push(Edit::AddFrame {
            frame_id: id.clone(),
            name,
            code,
            width: entry.and_then(|e| e.width.clone()),
            height: entry.and_then(|e| e.height),
            file_time: time,
        });
    }
    after.adding.clear();

    if let Some(order) = order {
        order_edits(&app, &order, record.order.as_deref(), &after, older, &mut edits);
        after.order = Some(order);
    }

    if let Some(raw) = json_file::<Entry>(folder, "project.json", &mut problems) {
        let now = project_of(&raw, &app.project);
        for field in PROJECT_TEXTS.into_iter().chain(["version"]) {
            let (value, current) = (&now[field], &app.project[field]);
            let before = record.project.as_ref().and_then(|p| p.get(field));
            if same_value(value, current) || (before.is_some_and(|b| same_value(b, value)) && !older) {
                continue;
            }
            let base = if older { current.clone() } else { before.cloned().unwrap_or(Value::Null) };
            edits.push(Edit::ProjectField { field, base, value: value.clone() });
        }
        after.project = Some(now);
    }
    if let Some(raw) = json_file::<Vec<Value>>(folder, "transitions.json", &mut problems) {
        let now = entries_by_id(raw, &TRANSITION_TEXTS, &[], None);
        let edit = |id, base, value| Edit::Transition { id, base, value };
        entry_edits(&now, record.transitions.as_ref(), &app.transitions, older, edit, &mut edits);
        after.transitions = Some(now);
    }
    if let Some(raw) = json_file::<Vec<Value>>(folder, "stickyNotes.json", &mut problems) {
        let now = entries_by_id(raw, &NOTE_TEXTS, &NOTE_NUMBERS, record.notes.as_ref());
        let edit = |id, base, value| Edit::Note { id, base, value };
        entry_edits(&now, record.notes.as_ref(), &app.notes, older, edit, &mut edits);
        after.notes = Some(now);
    }
    Some(Reading { edits, after, older, problems, missing })
}

/// A new file with the code of a missing one is the same frame, renamed.
fn find_renamed(
    app: &App,
    folder: &Path,
    record: &mut Matched,
    files: &BTreeSet<String>,
    cache: &mut HashCache,
) {
    let gone = |f: &FrameFile| {
        f.raw.is_some()
            && !f.removed
            && !f.removing
            && !files.contains(&f.file)
            && !in_icloud_only(&folder.join("states").join(&f.file))
    };
    if !record.frames.values().any(gone) {
        return;
    }
    let owned: HashSet<String> = record.frames.values().map(|f| f.file.clone()).collect();
    for file in files.iter().filter(|f| !owned.contains(*f) && !record.adding.contains_key(*f)) {
        let Look::Changed { raw, .. } = look(cache, folder, file, None) else { continue };
        let found = record.frames.iter_mut().find(|(id, f)| {
            gone(f) && app.frame(id).is_some_and(|frame| {
                // Sync can have stopped after it wrote the app's code to a new name.
                let app_code = frame.code.as_ref().map(|c| hash(c.as_bytes()));
                f.raw.as_ref() == Some(&raw) || app_code.as_ref() == Some(&raw)
            })
        });
        if let Some((_, frame)) = found {
            (frame.file, frame.raw, frame.renamed) = (file.clone(), Some(raw), true);
        }
    }
}

/// The editable fields of `project.json`. A field that is left out keeps the
/// value in `base`.
fn project_of(raw: &Entry, base: &Entry) -> Entry {
    let mut out = base.clone();
    for (field, value) in &mut out {
        match raw.get(field) {
            Some(new @ Value::String(_)) if value.is_string() => *value = new.clone(),
            Some(new @ Value::Number(_)) if value.is_number() => *value = new.clone(),
            _ => {}
        }
    }
    out
}

/// Names, sizes and the order of frames. An entry that is missing is not a
/// delete: the file may be an older copy.
fn order_edits(
    app: &App,
    order: &[StateOrderEntry],
    matched: Option<&[StateOrderEntry]>,
    after: &Matched,
    older: bool,
    edits: &mut Vec<Edit>,
) {
    let mut seen = HashSet::new();
    let order: Vec<&StateOrderEntry> =
        order.iter().filter(|e| !e.id.is_empty() && seen.insert(e.id.as_str())).collect();
    let app_order = app.order();
    let matched = if older { Some(app_order.as_slice()) } else { matched };
    let number = |n: Option<f64>| n.map_or(Value::Null, |n| json!(n));
    for e in &order {
        let Some(frame) = app.frame(&e.id) else { continue };
        let before = matched.into_iter().flatten().find(|b| b.id == e.id);
        let mut field = |field, value: Value, base: Option<Value>, current: Value| {
            // A name or size that is missing from the file is not a request to
            // clear it.
            let empty = value.is_null() || value == "";
            if empty
                || same_value(&value, &current)
                || base.as_ref().is_some_and(|b| same_value(b, &value))
            {
                return;
            }
            let base = base.unwrap_or(Value::Null);
            edits.push(Edit::FrameField { frame_id: e.id.clone(), field, base, value });
        };
        let size = |width: &Option<Value>| width.clone().unwrap_or(Value::Null);
        field("name", json!(e.name), before.map(|b| json!(b.name)), json!(frame.name));
        field("width", size(&e.width), before.map(|b| size(&b.width)), size(&frame.width));
        field("height", number(e.height), before.map(|b| number(b.height)), number(frame.height));
    }

    let Some(matched) = matched else { return };
    // Use the file's entry for a new frame even if its ID is missing there.
    let value: Vec<String> = order
        .iter()
        .map(|e| e.id.clone())
        .filter(|id| after.frames.contains_key(id) || app.frame(id).is_some())
        .collect();
    let base: Vec<String> = matched.iter().map(|e| e.id.clone()).collect();
    let in_file: Vec<&String> = base.iter().filter(|id| value.contains(id)).collect();
    if value.iter().collect::<Vec<_>>() != in_file {
        edits.push(Edit::Order { base, value });
    }
}

/// Record that the server has answered. `statuses` has 1 for each edit.
/// `reply` is the server's state vector after the edits. The record gets the
/// files' new hashes, so its state vector must name the changes that hold them.
pub fn settle(record: &mut Matched, reading: Reading, statuses: &[String], reply: Option<&StateVector>) {
    let Reading { edits, mut after, .. } = reading;
    if let Some(reply) = reply {
        after.add_changes(reply.clone());
    }
    for (edit, status) in edits.iter().zip(statuses) {
        let kept_app = status == "keptApp";
        match edit {
            Edit::Code { frame_id, .. } | Edit::AddFrame { frame_id, .. } => {
                let file = after.frames.get(frame_id).map(|f| f.file.clone()).unwrap_or_default();
                match status.as_str() {
                    // The frame was deleted a moment ago. The file keeps its edit.
                    "unknown" => {
                        if let Some(known) = record.frames.get(frame_id) {
                            after.frames.insert(frame_id.clone(), known.clone());
                        }
                    }
                    "keptApp" => after.tell(format!(
                        "`states/{file}` and its frame in the app were different. The app's \
                         version was newer, or the times were not known, so it is in the file \
                         now. The other version is in **Frame history** in the app."
                    )),
                    "keptFile" => after.tell(format!(
                        "`states/{file}` and its frame in the app both changed. The file was \
                         newer. The app's version is in **Frame history** in the app."
                    )),
                    _ => {}
                }
            }
            Edit::Transition { id, base, value } | Edit::Note { id, base, value } => {
                let file = match edit {
                    Edit::Note { .. } => "stickyNotes.json",
                    _ => "transitions.json",
                };
                if value.is_null() && status == "applied" {
                    after.tell(format!("Removed from the app, because it was removed from `{file}`: {}", with_id(id, base)));
                } else if kept_app && !value.is_null() {
                    after.tell(format!(
                        "The app had another change to the same entry of `{file}`, and kept it. \
                         The file had: {}",
                        with_id(id, value)
                    ));
                }
            }
            Edit::ProjectField { field, value, .. } if kept_app => after.tell(format!(
                "The app had another change to `{field}` in `project.json`, and kept it. The file \
                 had: {value}"
            )),
            Edit::FrameField { field, value, .. } if kept_app => after.tell(format!(
                "The app had another change to a frame's `{field}` in `states/_order.json`, and \
                 kept it. The file had: {value}"
            )),
            _ => {}
        }
    }
    *record = after;
}

fn with_id(id: &str, entry: &Value) -> Value {
    let mut entry = entry.clone();
    if let Some(map) = entry.as_object_mut() {
        map.insert("id".into(), json!(id));
    }
    entry
}

/// Replace `rel` if it still holds `expected`, or make it if it is missing.
/// Returns false if someone saved it in the meantime.
fn replace(folder: &Path, rel: &str, expected: Option<&str>, text: &str) -> Result<bool> {
    match put(folder, rel, expected, text)? {
        Put::Refused => Ok(false),
        Put::Done => Ok(true),
        Put::Swapped(old) => old.settle(),
    }
}

enum Put {
    /// Someone saved the file in the meantime, and it is as they left it.
    Refused,
    Done,
    /// The new text is in place. [`Aside::settle`] checks the old file.
    Swapped(Aside),
}

/// A file that was swapped out. An editor that opened it before the swap can
/// still save to it.
struct Aside {
    aside: PathBuf,
    path: PathBuf,
    expected: String,
}

impl Aside {
    /// Remove the old file. If it has a save in it, put it back and return false.
    fn settle(self) -> Result<bool> {
        let Aside { aside, path, expected } = self;
        let same = std::fs::read(&aside).is_ok_and(|now| now == expected.as_bytes());
        if !same {
            swap(&aside, &path).with_context(|| format!("putting back {}", path.display()))?;
        }
        std::fs::remove_file(&aside).with_context(|| format!("removing {}", aside.display()))?;
        Ok(same)
    }
}

/// Write `text` to `rel`. The old and new files change places in 1 step, so a
/// save is never written over.
fn put(folder: &Path, rel: &str, expected: Option<&str>, text: &str) -> Result<Put> {
    if expected == Some(text) {
        return Ok(Put::Done);
    }
    let path = folder.join(rel);
    let parent = path.parent().context("a project file has a folder")?;
    let name = path.file_name().context("a project file has a name")?;
    let tmp = parent.join(format!(".{}.tmp", name.to_string_lossy()));
    let failed = || format!("writing {}", path.display());
    // A new file, because the last one can still be open in an editor.
    let _ = std::fs::remove_file(&tmp);
    std::fs::write(&tmp, text).with_context(|| format!("writing {}", tmp.display()))?;
    let rename = |done| match std::fs::rename(&tmp, &path) {
        Ok(()) => Ok(done),
        Err(err) => {
            let _ = std::fs::remove_file(&tmp);
            Err(err).with_context(failed)
        }
    };
    let Some(expected) = expected else {
        // A link fails if the file is there.
        let made = std::fs::hard_link(&tmp, &path);
        if made.is_ok() || std::fs::symlink_metadata(&path).is_ok() {
            std::fs::remove_file(&tmp).with_context(failed)?;
            return Ok(if made.is_ok() { Put::Done } else { Put::Refused });
        }
        return rename(Put::Done);
    };
    if !std::fs::read(&path).is_ok_and(|now| now == expected.as_bytes()) {
        let _ = std::fs::remove_file(&tmp);
        return Ok(Put::Refused);
    }
    match swap(&tmp, &path) {
        Ok(()) => {
            let old = Aside { aside: tmp, path, expected: expected.to_string() };
            // A save that was made after the check above.
            if !std::fs::read(&old.aside).is_ok_and(|now| now == expected.as_bytes()) {
                old.settle()?;
                return Ok(Put::Refused);
            }
            Ok(Put::Swapped(old))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let _ = std::fs::remove_file(&tmp);
            Ok(Put::Refused)
        }
        // The disk cannot swap files, such as some network drives.
        Err(_) => rename(Put::Done),
    }
}

/// Make 2 files change places in 1 step.
fn swap(a: &Path, b: &Path) -> std::io::Result<()> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use std::os::unix::ffi::OsStrExt;
        let name = |p: &Path| std::ffi::CString::new(p.as_os_str().as_bytes());
        let (a, b) = (name(a)?, name(b)?);
        // SAFETY: both are C strings that live until the call returns.
        #[cfg(target_os = "macos")]
        let result = unsafe { nix::libc::renamex_np(a.as_ptr(), b.as_ptr(), nix::libc::RENAME_SWAP) };
        #[cfg(target_os = "linux")]
        let result = unsafe {
            nix::libc::syscall(
                nix::libc::SYS_renameat2,
                nix::libc::AT_FDCWD,
                a.as_ptr(),
                nix::libc::AT_FDCWD,
                b.as_ptr(),
                nix::libc::RENAME_EXCHANGE,
            )
        };
        if result == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (a, b);
        Err(std::io::ErrorKind::Unsupported.into())
    }
}

/// Write `value` to a JSON file that people can edit, if the file still holds
/// what was last read from it or written to it. Returns what it holds now.
fn write_json<T: serde::de::DeserializeOwned, M: PartialEq>(
    folder: &Path,
    rel: &str,
    matched: &mut Option<M>,
    value: &Value,
    as_matched: impl Fn(T) -> M,
) -> Result<()> {
    let text = serde_json::to_string_pretty(value)? + "\n";
    let now = match std::fs::symlink_metadata(folder.join(rel)) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        _ => match read_project_file(folder, rel) {
            Ok(now) => Some(now),
            Err(_) => return Ok(()),
        },
    };
    if let Some(now) = &now {
        // A file that cannot be read may be half-written.
        let Ok(parsed) = serde_json::from_str::<T>(now) else { return Ok(()) };
        if matched.as_ref() != Some(&as_matched(parsed)) {
            return Ok(());
        }
    }
    if replace(folder, rel, now.as_deref(), &text)? {
        *matched = Some(as_matched(serde_json::from_str(&text)?));
    }
    Ok(())
}

/// A frame's file that [`write`] is about to make or change.
struct Planned<'a> {
    frame: &'a Frame,
    code: &'a str,
    code_hash: String,
    known: Option<FrameFile>,
    file: String,
    /// The file gets a new name.
    moved: bool,
    /// There is no file with this name yet.
    create: bool,
}

/// Write the document to the files. Leaves every file that has an edit the
/// server does not have yet. Does not bring back a matched file that is
/// missing, because a person may have deleted or renamed it. That includes a
/// file that went while the server answered. The next read reports it. A file
/// that cannot be written does not stop the others: the first error is
/// returned at the end, and the next pass tries again.
pub fn write(
    doc: &Doc,
    folder: &Path,
    record: &mut Matched,
    generation: Option<&str>,
    cache: &mut HashCache,
) -> Result<()> {
    let app = App::of(doc);
    // With an older server, the folder counts as never matched.
    let older = is_older(doc, record, generation);
    // Files get the app's code from here on, even if a later write fails, so
    // the state vector must name the changes that hold it.
    record.add_changes(doc.transact().state_vector());
    // Frames added from new files. Their files are on disk already, and the
    // next read sends them again with the same IDs.
    let adding: HashSet<String> = record.adding.values().cloned().collect();
    // Makes `states` only. A project folder that has gone may have been moved.
    match std::fs::create_dir(folder.join("states")) {
        Err(err) if err.kind() != std::io::ErrorKind::AlreadyExists => {
            return Err(err).context(format!("creating {}", folder.join("states").display()));
        }
        _ => {}
    }

    let mut failed: Option<anyhow::Error> = None;
    remove_spare(folder, record, &mut failed);

    // A frame that was deleted in the app. Its file goes only if it is unchanged.
    // While the frame is in Trash the record stays, to keep the file name.
    let deleted: Vec<String> = record
        .frames
        .iter()
        .filter(|(id, f)| app.frame(id).is_none() || (app.in_trash(id) && !f.removed))
        .map(|(id, _)| id.clone())
        .collect();
    let mut gone = Vec::new();
    let mut unchanged = Vec::new();
    for id in deleted {
        let known = &record.frames[&id];
        match (look(cache, folder, &known.file, known.raw.as_deref()), &known.raw) {
            (Look::Missing, _) => gone.push(id),
            (Look::Same, Some(raw)) => {
                unchanged.push((id, (format!("states/{}", known.file), raw.clone())));
            }
            _ => {}
        }
    }
    let (ids, files): (Vec<_>, Vec<_>) = unchanged.into_iter().unzip();
    let set_removing = |record: &mut Matched, on: bool| {
        for id in &ids {
            record.frames.get_mut(id).expect("taken from the record").removing = on;
        }
    };
    // The record says which files are going before they go. If sync stops in
    // the meantime, the missing files are not read as deleted by a person.
    set_removing(record, true);
    let saved = if ids.is_empty() { Ok(()) } else { crate::serializer::write_matched(folder, record) };
    let removed = match saved {
        Ok(()) => {
            let (removed, error) = remove_unchanged(folder, &files);
            failed = failed.or(error);
            removed
        }
        Err(err) => {
            failed.get_or_insert(err);
            vec![false; ids.len()]
        }
    };
    set_removing(record, false);
    gone.extend(ids.iter().cloned().zip(removed).filter(|(_, removed)| *removed).map(|(id, _)| id));
    for id in gone {
        if app.in_trash(&id) {
            let file = record.frames.get_mut(&id).expect("taken from the record");
            (file.removed, file.removing) = (true, false);
        } else {
            record.frames.remove(&id);
        }
    }

    let mut plan = Vec::new();
    let mut taken: HashSet<String> =
        record.frames.values().map(|f| name_key(stem(&f.file))).collect();
    taken.extend(source_files(folder).iter().map(|f| name_key(stem(f))));
    for frame in &app.frames {
        let Some(code) = &frame.code else { continue };
        if adding.contains(&frame.id) {
            continue;
        }
        let code_hash = hash(code.as_bytes());
        let known = record.frames.get(&frame.id).cloned();
        let keeps_name = known.as_ref().is_some_and(|k| {
            k.file.ends_with(&format!(".{}", app.ext))
                && (k.name == frame.name
                    || slugify(&k.name) == frame_slug(frame)
                    || stem(&k.file) == frame_slug(frame))
        });
        let state = match &known {
            Some(k) => look(cache, folder, &k.file, k.raw.as_deref()),
            None => Look::Missing,
        };
        // Any other file holds an edit that is not sent yet, or is not readable.
        if !matches!(state, Look::Missing | Look::Same) {
            continue;
        }
        // A matched file that is missing waits for the next read. Only a frame
        // that sync removed, or whose file it was told to forget, is written.
        let matched = known.as_ref().is_some_and(|k| k.raw.is_some() && !k.removed && !k.removing);
        if matches!(state, Look::Missing) && matched && !older {
            continue;
        }
        let file = match &known {
            Some(k) if keeps_name => k.file.clone(),
            _ => {
                if let Some(k) = known.as_ref().filter(|k| !k.file.ends_with(app.ext)) {
                    // The same name with another extension.
                    taken.remove(&name_key(stem(&k.file)));
                }
                let slug = dedupe_slug(&frame_slug(frame), &taken);
                taken.insert(slug.clone());
                format!("{slug}.{}", app.ext)
            }
        };
        let moved = matches!(state, Look::Same) && known.as_ref().is_some_and(|k| k.file != file);
        let create = moved || matches!(state, Look::Missing);
        if create {
            record.spare.insert(file.clone(), code_hash.clone());
        }
        plan.push(Planned { frame, code, code_hash, known, file, moved, create });
    }
    if plan.iter().any(|p| p.create) {
        // If sync stops after it makes a file, the file must not become a frame.
        crate::serializer::write_matched(folder, record)?;
    }

    let mut swapped = Vec::new();
    for Planned { frame, code, code_hash, known, file, moved, create } in plan {
        let result = if create {
            replace(folder, &format!("states/{file}"), None, code)
        } else if known.as_ref().and_then(|k| k.raw.as_ref()) == Some(&code_hash) {
            Ok(true)
        } else {
            let rel = format!("states/{file}");
            match read_project_file(folder, &rel) {
                Ok(now) if Some(hash(now.as_bytes())) == known.as_ref().and_then(|k| k.raw.clone()) => {
                    put(folder, &rel, Some(&now), code).map(|done| match done {
                        Put::Refused => false,
                        Put::Done => true,
                        Put::Swapped(old) => {
                            swapped.push((frame.id.clone(), known.clone(), old));
                            true
                        }
                    })
                }
                _ => Ok(false),
            }
        };
        match result {
            Ok(true) => {}
            Ok(false) => {
                // Someone made a file with this name in the meantime.
                if create {
                    record.spare.remove(&file);
                }
                continue;
            }
            Err(err) => {
                failed.get_or_insert(err);
                continue;
            }
        }
        record.spare.remove(&file);
        if let Some(old) = known.filter(|_| moved) {
            record.spare.extend(old.raw.map(|raw| (old.file, raw)));
        }
        record.frames.insert(
            frame.id.clone(),
            FrameFile {
                file,
                name: frame.name.clone(),
                raw: Some(code_hash.clone()),
                code: Some(code_hash),
                removed: false,
                removing: false,
                renamed: false,
            },
        );
    }

    if !record.spare.is_empty() {
        // The new names are saved before the old files go, or a stop between the
        // two looks like a person deleted the files.
        match crate::serializer::write_matched(folder, record) {
            Ok(()) => remove_spare(folder, record, &mut failed),
            Err(err) => {
                failed.get_or_insert(err);
            }
        }
    }
    if !swapped.is_empty() {
        // Let editors that were part of the way through a save finish.
        std::thread::sleep(SAVE_TIME);
    }
    for (id, known, old) in swapped {
        let same = old.settle().unwrap_or_else(|err| {
            failed.get_or_insert(err);
            false
        });
        if let Some(known) = known.filter(|_| !same) {
            record.frames.insert(id, known);
        }
    }

    let mut order = app.order();
    order.retain_mut(|e| match record.frames.get(&e.id) {
        Some(f) => {
            e.slug = stem(&f.file).to_string();
            true
        }
        None => false,
    });
    write_json(folder, ORDER_FILE, &mut record.order, &json!(order), |v: Vec<StateOrderEntry>| v)?;

    let [id, slug, framework] = &app.ids;
    let mut project = json!({ "id": id, "slug": slug, "framework": framework });
    for (field, value) in &app.project {
        project[field] = value.clone();
    }
    write_json(folder, "project.json", &mut record.project, &project, |v: Entry| project_of(&v, &app.project))?;

    let list = |entries: &[(String, Entry)]| -> Value {
        entries.iter().map(|(id, e)| with_id(id, &Value::Object(e.clone()))).collect()
    };
    write_json(
        folder,
        "transitions.json",
        &mut record.transitions,
        &list(&app.transitions),
        |v: Vec<Value>| entries_by_id(v, &TRANSITION_TEXTS, &[], None),
    )?;
    write_json(folder, "stickyNotes.json", &mut record.notes, &list(&app.notes), |v: Vec<Value>| {
        entries_by_id(v, &NOTE_TEXTS, &NOTE_NUMBERS, None)
    })?;

    // Files that people only read.
    for (rel, value) in [("comments.json", &app.comments), ("snapshots.json", &app.snapshots)] {
        let text = serde_json::to_string_pretty(value)? + "\n";
        if std::fs::read(folder.join(rel)).ok().as_deref() != Some(text.as_bytes()) {
            write_in_folder(&folder.join(rel), text.as_bytes())?;
        }
    }

    if let Some(err) = failed {
        return Err(err);
    }
    record.generation = generation.map(str::to_string);
    record.state_vector = Some(B64.encode(doc.transact().state_vector().encode_v1()));
    Ok(())
}

const REMOVING: &str = ".removing";

/// Remove the files in `spare` that a person has not changed. A changed one
/// becomes a new frame in the next pass.
fn remove_spare(folder: &Path, record: &mut Matched, failed: &mut Option<anyhow::Error>) {
    let owned: HashSet<String> = record.frames.values().map(|f| name_key(&f.file)).collect();
    record.spare.retain(|file, raw| {
        if owned.contains(&name_key(file)) {
            return false;
        }
        let (_, error) = remove_unchanged(folder, &[(format!("states/{file}"), raw.clone())]);
        let Some(err) = error else { return false };
        failed.get_or_insert(err);
        true
    });
}

/// Remove each file that still has its hash. Says which were removed, with the
/// first error. One failure does not stop the others. A file is moved to a
/// hidden name before it is checked, so a save made in the meantime is a new file
/// and is kept. A save by an editor that already had the file open puts it back.
pub fn remove_unchanged(
    folder: &Path,
    files: &[(String, String)],
) -> (Vec<bool>, Option<anyhow::Error>) {
    let holds = |path: &Path, raw: &str| std::fs::read(path).is_ok_and(|now| hash(&now) == raw);
    let mut failed: Option<anyhow::Error> = None;
    let mut moved = Vec::with_capacity(files.len());
    for (rel, raw) in files {
        let path = folder.join(rel);
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        let aside = path.with_file_name(format!(".{name}{REMOVING}"));
        if !read_project_file(folder, rel).is_ok_and(|now| hash(now.as_bytes()) == *raw) {
            moved.push(None);
            continue;
        }
        match std::fs::rename(&path, &aside) {
            Ok(()) => moved.push(Some((aside, path))),
            Err(err) => {
                failed.get_or_insert(anyhow::Error::new(err).context(format!("removing {rel}")));
                moved.push(None);
            }
        }
    }
    if moved.iter().any(Option::is_some) {
        std::thread::sleep(SAVE_TIME);
    }
    let mut removed = Vec::with_capacity(files.len());
    for (moved, (rel, raw)) in moved.into_iter().zip(files) {
        let Some((aside, path)) = moved else {
            removed.push(false);
            continue;
        };
        let mut gone = holds(&aside, raw);
        if gone {
            if let Err(err) = std::fs::remove_file(&aside) {
                failed.get_or_insert(anyhow::Error::new(err).context(format!("removing {rel}")));
                gone = false;
            }
        }
        if !gone {
            // Sync's own text is no save to keep.
            let back = match std::fs::symlink_metadata(&path) {
                Ok(_) if holds(&aside, raw) => std::fs::remove_file(&aside).map_err(Into::into),
                _ => put_back_file(folder, &aside, &path),
            };
            if let Err(err) = back {
                failed.get_or_insert(err);
            }
        }
        removed.push(gone);
    }
    (removed, failed)
}

/// Move a file back. If there is a newer one in its place, move it to `_trash`,
/// because it can hold a save that is nowhere else.
fn put_back_file(folder: &Path, aside: &Path, path: &Path) -> Result<()> {
    let newer = std::fs::symlink_metadata(path).map(|_| std::fs::read(path).ok());
    match newer {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => std::fs::rename(aside, path),
        Ok(Some(now)) if std::fs::read(aside).is_ok_and(|old| old == now) => std::fs::remove_file(aside),
        _ => {
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            let trash = folder.join("_trash");
            let to = trash.join(format!("{}-{name}", uuid::Uuid::new_v4()));
            tracing::warn!("{} was saved twice. The older save is {}", path.display(), to.display());
            std::fs::create_dir_all(&trash).and_then(|()| std::fs::rename(aside, &to))
        }
    }
    .with_context(|| format!("putting back {}", path.display()))
}

/// Put back files that were being removed when sync last stopped.
pub fn put_back(folder: &Path) -> Result<()> {
    for dir in [folder.to_path_buf(), folder.join("states")] {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_str().and_then(|n| n.strip_prefix('.')?.strip_suffix(REMOVING));
            if let Some(name) = name {
                put_back_file(folder, &entry.path(), &dir.join(name))?;
            }
        }
    }
    Ok(())
}

/// Sync removed some of the project's files, so the missing ones are no reason
/// to delete frames.
pub fn forget_missing(folder: &Path) -> Result<()> {
    put_back(folder)?;
    let Some(mut record) = read_sync_state_manifest(folder).and_then(|m| m.matched) else {
        return Ok(());
    };
    let files = source_files(folder);
    let gone: Vec<String> = record
        .frames
        .iter()
        .filter(|(_, f)| !files.contains(&f.file))
        .map(|(id, _)| id.clone())
        .collect();
    record.forget_files(&gone);
    write_matched(folder, &record)
}

/// The frames' files that hold what `record` says, with their hashes.
pub fn matched_frame_files(record: &Matched) -> Vec<(String, String)> {
    let file = |f: &FrameFile| Some((format!("states/{}", f.file), f.raw.clone()?));
    record.frames.values().filter_map(file).collect()
}

/// The JSON files people can edit that hold what `record` says, with their
/// hashes.
pub fn matched_json_files(folder: &Path, record: &Matched) -> Vec<(String, String)> {
    fn same<T: serde::de::DeserializeOwned, M: PartialEq>(
        folder: &Path,
        rel: &str,
        matched: Option<&M>,
        as_matched: impl Fn(T) -> M,
    ) -> Option<(String, String)> {
        let text = read_project_file(folder, rel).ok()?;
        let now = as_matched(serde_json::from_str(&text).ok()?);
        (Some(&now) == matched).then(|| (rel.to_string(), hash(text.as_bytes())))
    }
    let project = record.project.clone().unwrap_or_default();
    [
        same(folder, ORDER_FILE, record.order.as_ref(), |v: Vec<StateOrderEntry>| v),
        same(folder, "transitions.json", record.transitions.as_ref(), |v: Vec<Value>| {
            entries_by_id(v, &TRANSITION_TEXTS, &[], None)
        }),
        same(folder, "stickyNotes.json", record.notes.as_ref(), |v: Vec<Value>| {
            entries_by_id(v, &NOTE_TEXTS, &NOTE_NUMBERS, record.notes.as_ref())
        }),
        same(folder, "project.json", record.project.as_ref(), |v: Entry| project_of(&v, &project)),
    ]
    .into_iter()
    .flatten()
    .collect()
}

/// Files in the folder that a person can edit: frames and the 4 JSON files.
pub fn editable_files(folder: &Path) -> (Vec<String>, Vec<String>) {
    let frames = source_files(folder).into_iter().map(|f| format!("states/{f}")).collect();
    let json = [ORDER_FILE, "transitions.json", "stickyNotes.json", "project.json"];
    let there = |rel: &&str| std::fs::symlink_metadata(folder.join(rel)).is_ok();
    (frames, json.into_iter().filter(there).map(str::to_string).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::updates::decoder::Decode;
    use yrs::{Array, Map, MapPrelim, Out, Text, TextPrelim, Update};

    /// Someone saves at the same moment as sync writes. The save always stays.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn a_save_during_a_write_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.jsx");
        let mut lost = 0;
        for round in 0..3000 {
            std::fs::write(&file, "base").unwrap();
            let start = std::sync::Barrier::new(2);
            std::thread::scope(|s| {
                s.spawn(|| {
                    let tmp = dir.path().join("editor");
                    std::fs::write(&tmp, "saved").unwrap();
                    start.wait();
                    for _ in 0..(round % 60) * 40 {
                        std::hint::spin_loop();
                    }
                    std::fs::rename(&tmp, &file).unwrap();
                });
                start.wait();
                replace(dir.path(), "a.jsx", Some("base"), "from the app").unwrap();
            });
            lost += usize::from(std::fs::read_to_string(&file).unwrap() != "saved");
        }
        assert_eq!(lost, 0, "saves lost");
    }

    /// The editor opened the file before sync replaced it, and writes after.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn a_save_to_a_file_that_was_open_is_kept() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.jsx");
        std::fs::write(&path, "base").unwrap();
        let mut editor = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        let Put::Swapped(old) = put(dir.path(), "a.jsx", Some("base"), "from the app").unwrap()
        else {
            panic!("the file was not replaced")
        };
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "from the app");
        editor.set_len(0).unwrap();
        editor.write_all(b"saved").unwrap();
        assert!(!old.settle().unwrap());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "saved");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    /// The editor opened the file before sync removed it, and writes after.
    #[test]
    fn a_save_to_a_file_that_is_being_removed_is_kept() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.jsx");
        std::fs::write(&path, "base").unwrap();
        let mut editor = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        let removed = std::thread::scope(|s| {
            s.spawn(|| {
                while path.exists() {
                    std::hint::spin_loop();
                }
                editor.set_len(0).unwrap();
                editor.write_all(b"saved").unwrap();
            });
            remove_unchanged(dir.path(), &[("a.jsx".to_string(), hash(b"base"))]).0
        });
        assert_eq!(removed, [false]);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "saved");
    }

    /// Yjs joins deletes that are next to each other into 1 range. Here the
    /// range starts at content that was cleaned up and ends at the frame's
    /// `deletedAt`. A library that skips the range leaves the frame in Trash.
    #[test]
    fn a_restore_is_read_when_it_is_joined_to_an_older_delete() {
        let bytes: Vec<u8> = "010507000701067374617465730128000700026964017701612100070003776173010001280007000964656c657465644174017d010107010203"
            .as_bytes()
            .chunks(2)
            .map(|h| u8::from_str_radix(std::str::from_utf8(h).unwrap(), 16).unwrap())
            .collect();
        let doc = Doc::new();
        doc.transact_mut().apply_update(Update::decode_v1(&bytes).unwrap()).unwrap();
        let states = get_states(&doc);
        let tx = doc.transact();
        let Some(Out::YMap(frame)) = states.get(&tx, 0) else { panic!("the frame is missing") };
        assert!(!in_trash(&tx, &frame));
    }

    /// Stops a file from being written or removed, as a lock does.
    fn block(p: &Project, hidden: &str) {
        std::fs::create_dir_all(p.dir.path().join("states").join(hidden).join("x")).unwrap();
    }
    fn unblock(p: &Project, hidden: &str) {
        std::fs::remove_dir_all(p.dir.path().join("states").join(hidden)).unwrap();
    }

    /// Write as sync does: the record is saved even if a write fails.
    fn try_write(p: &mut Project) -> Result<()> {
        let record = p.record.as_mut().unwrap();
        let result = write(&p.doc, p.dir.path(), record, Some("g"), &mut p.cache);
        crate::serializer::write_matched(p.dir.path(), record).unwrap();
        result
    }

    #[test]
    fn a_file_that_cannot_be_written_does_not_stop_a_rename() {
        let mut p = Project::synced(&[("a", "Cart", "A"), ("b", "Pay", "B"), ("c", "Done", "C")]);
        p.set("a", "name", "Basket");
        p.set_code("b", "NEW B");
        p.set_code("c", "NEW C");
        block(&p, ".pay.jsx.tmp");
        assert!(try_write(&mut p).is_err());
        assert_eq!(p.files(), ["basket.jsx", "done.jsx", "pay.jsx"]);
        assert_eq!(p.file("states/done.jsx").as_deref(), Some("NEW C"));
        assert_eq!(p.read().unwrap().edits, [], "no frame is added");

        unblock(&p, ".pay.jsx.tmp");
        assert_eq!(p.pass(&[]), []);
        assert_eq!(p.file("states/pay.jsx").as_deref(), Some("NEW B"));
    }

    #[test]
    fn an_old_name_that_cannot_be_removed_is_not_a_new_frame() {
        let mut p = Project::synced(&TWO);
        let old = p.files()[0].clone();
        let id = p.record.as_ref().unwrap().frames.iter().find(|(_, f)| f.file == old).unwrap().0.clone();
        p.set(&id, "name", "Other");
        let hidden = format!(".{old}{REMOVING}");
        block(&p, &hidden);
        assert!(try_write(&mut p).is_err());
        assert_eq!(p.files().len(), 3);
        assert_eq!(p.read().unwrap().edits, []);
        unblock(&p, &hidden);
        assert_eq!(p.pass(&[]), []);
        assert_eq!(p.files().len(), 2);
        assert!(!p.files().contains(&old));
    }

    #[test]
    fn a_stop_during_a_rename_makes_no_frame() {
        let mut p = Project::synced(&TWO);
        let before = p.files();
        p.set("a", "name", "Other");
        p.add("new", "Extra", "E");
        // The record on disk is from before the first file was made.
        let mut known = p.record.clone().unwrap();
        known.spare.insert("other.jsx".into(), hash(p.file(&format!("states/{}", before[0])).unwrap().as_bytes()));
        known.spare.insert("extra.jsx".into(), hash(b"E"));
        let code = p.file(&format!("states/{}", known.frames["a"].file)).unwrap();
        known.spare.insert("other.jsx".into(), hash(code.as_bytes()));
        p.save("states/other.jsx", &code);
        p.save("states/extra.jsx", "E");
        p.record = Some(known);
        assert_eq!(p.pass(&[]), []);
        assert_eq!(p.files().len(), 3);
        assert!(p.files().contains(&"other.jsx".to_string()) && p.files().contains(&"extra.jsx".to_string()));
        assert!(p.record.as_ref().unwrap().spare.is_empty());
    }

    #[test]
    fn one_file_that_cannot_be_removed_leaves_the_others_right() {
        let mut p = Project::synced(&[("a", "Cart", "A"), ("b", "Pay", "B"), ("c", "Done", "C")]);
        for id in ["a", "b", "c"] {
            trash(&p, id);
        }
        block(&p, ".pay.jsx.removing");
        assert!(try_write(&mut p).is_err());
        assert_eq!(p.files(), ["pay.jsx"]);
        unblock(&p, ".pay.jsx.removing");
        for id in ["a", "b", "c"] {
            restore(&p, id);
        }
        assert!(p.read().unwrap().missing.is_empty(), "sync removed them, not a person");
        assert_eq!(p.pass(&[]), []);
        assert_eq!(p.files(), ["cart.jsx", "done.jsx", "pay.jsx"]);
    }

    #[test]
    fn a_name_with_other_capitals_is_the_same_file() {
        let mut p = Project::synced(&[("a", "Cart", "A")]);
        std::fs::rename(p.dir.path().join("states/cart.jsx"), p.dir.path().join("states/Cart.jsx")).unwrap();
        p.save("states/Cart.jsx", "EDITED");
        let edits = p.pass(&["applied"]);
        assert!(matches!(&edits[0], Edit::Code { frame_id, code, .. } if frame_id == "a" && code == "EDITED"));
        assert_eq!(p.files(), ["Cart.jsx"]);
        // A new frame does not take the name either.
        p.add("b", "Cart", "B");
        assert_eq!(p.pass(&[]), []);
        assert_eq!(p.files(), ["Cart.jsx", "cart-2.jsx"]);
    }

    /// A project folder and the app's document. `pass` does what the engine
    /// does, with `answer` in place of the server.
    struct Project {
        dir: tempfile::TempDir,
        doc: Doc,
        record: Option<Matched>,
        old: SyncStateManifest,
        cache: HashCache,
    }

    impl Project {
        fn new(frames: &[(&str, &str, &str)]) -> Project {
            let doc = Doc::new();
            get_meta(&doc).insert(&mut doc.transact_mut(), "name", "Checkout");
            let p = Project {
                dir: tempfile::tempdir().unwrap(),
                doc,
                record: None,
                old: SyncStateManifest::default(),
                cache: HashCache::default(),
            };
            for (id, name, code) in frames {
                p.add(id, name, code);
            }
            p
        }

        fn synced(frames: &[(&str, &str, &str)]) -> Project {
            let mut p = Project::new(frames);
            assert_eq!(p.pass(&[]), []);
            p
        }

        fn add(&self, id: &str, name: &str, code: &str) {
            let frame = MapPrelim::from([("id", id), ("name", name)]);
            let states = get_states(&self.doc);
            let mut tx = self.doc.transact_mut();
            let map = states.push_back(&mut tx, frame);
            map.insert(&mut tx, "code", TextPrelim::new(code));
        }

        fn frame(&self, id: &str) -> MapRef {
            let states = get_states(&self.doc);
            let tx = self.doc.transact();
            let found = states.iter(&tx).find_map(|item| match item {
                Out::YMap(m) if map_string(&tx, &m, "id") == id => Some(m),
                _ => None,
            });
            found.unwrap()
        }

        fn set_code(&self, id: &str, code: &str) {
            let frame = self.frame(id);
            frame.insert(&mut self.doc.transact_mut(), "code", TextPrelim::new(code));
        }

        fn set(&self, id: &str, field: &str, value: impl Into<yrs::Any>) {
            let frame = self.frame(id);
            frame.insert(&mut self.doc.transact_mut(), field, value.into());
        }

        fn delete(&self, index: u32) {
            let states = get_states(&self.doc);
            states.remove(&mut self.doc.transact_mut(), index);
        }

        fn read(&mut self) -> Option<Reading> {
            read(&self.doc, self.dir.path(), &mut self.record, &self.old, Some("g"), &mut self.cache)
        }

        fn write(&mut self) {
            let record = self.record.as_mut().unwrap();
            write(&self.doc, self.dir.path(), record, Some("g"), &mut self.cache).unwrap();
        }

        /// Send nothing, as when the server cannot be reached.
        fn offline(&mut self) -> Vec<Edit> {
            let reading = self.read().unwrap();
            if reading.edits.is_empty() {
                settle(self.record.as_mut().unwrap(), reading, &[], None);
                self.write();
                return Vec::new();
            }
            self.write();
            reading.edits
        }

        fn pass(&mut self, answer: &[&str]) -> Vec<Edit> {
            let reading = self.read().unwrap();
            let edits = reading.edits.clone();
            assert_eq!(edits.len(), answer.len(), "{edits:?}");
            for (edit, status) in edits.iter().zip(answer) {
                if !matches!(*status, "applied" | "keptFile") {
                    continue;
                }
                match edit {
                    Edit::Code { frame_id, code, .. } => self.set_code(frame_id, code),
                    Edit::AddFrame { frame_id, name, code, .. } => self.add(frame_id, name, code),
                    _ => {}
                }
            }
            let answer: Vec<String> = answer.iter().map(|s| s.to_string()).collect();
            settle(self.record.as_mut().unwrap(), reading, &answer, None);
            self.write();
            edits
        }

        fn save(&self, rel: &str, text: &str) {
            let path = self.dir.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }

        fn file(&self, rel: &str) -> Option<String> {
            std::fs::read_to_string(self.dir.path().join(rel)).ok()
        }

        fn files(&self) -> Vec<String> {
            source_files(self.dir.path()).into_iter().collect()
        }

        fn messages(&self) -> String {
            self.record.as_ref().unwrap().messages.join("\n")
        }
    }

    fn trash(p: &Project, id: &str) {
        p.set(id, "deletedAt", 1000.0);
    }

    fn restore(p: &Project, id: &str) {
        let frame = p.frame(id);
        frame.remove(&mut p.doc.transact_mut(), "deletedAt");
    }

    #[test]
    fn a_name_with_its_accents_stored_another_way_is_the_same_file() {
        let (one, two) = ("caf\u{e9}", "cafe\u{301}");
        let mut p = Project::synced(&TWO);
        p.save(&format!("states/{one}.jsx"), "ONE");
        p.pass(&["applied"]);
        let known = |p: &Project| p.record.as_ref().unwrap().frames.len();
        assert_eq!(known(&p), 3);
        for (from, to) in [(one, two), (two, one)] {
            std::fs::remove_file(p.dir.path().join(format!("states/{from}.jsx"))).unwrap();
            p.save(&format!("states/{to}.jsx"), &format!("SAVED {to}"));
            let edits = p.pass(&["applied"]);
            assert!(matches!(&edits[0], Edit::Code { .. }), "{edits:?}");
            assert_eq!((known(&p), p.files().len()), (3, 3));
        }
        assert_eq!(p.pass(&[]), []);
    }

    #[test]
    fn a_width_that_the_server_refuses_stops_nothing_else() {
        for bad in ["true", "\"375\"", r#"{"min":3}"#, "[1]"] {
            let mut p = Project::synced(&TWO);
            p.set("a", "width", 800.0);
            p.pass(&[]);
            let order = |a: &str, new: &str| {
                format!(
                    r#"[{{"id":"a","name":"Cart","slug":"cart","width":{a}}},
                    {{"id":"b","name":"Pay","slug":"pay"}},
                    {{"id":"n","name":"New","slug":"new","width":{new}}}]"#
                )
            };
            p.save("states/_order.json", &order(bad, bad));
            p.save("states/pay.jsx", "EDITED");
            p.save("states/new.jsx", "NEW");
            let reading = p.read().unwrap();
            assert_eq!(reading.problems.len(), 2, "{:?}", reading.problems);
            assert!(reading.problems[0].contains("\"Cart\""), "{:?}", reading.problems);
            let edits = p.pass(&["applied", "applied", "applied"]);
            assert!(matches!(&edits[0], Edit::Code { code, .. } if code == "EDITED"), "{edits:?}");
            assert!(matches!(&edits[1], Edit::AddFrame { width: None, .. }), "{edits:?}");
            p.save("states/_order.json", &order("375", "\"auto\""));
            let edits = p.read().unwrap().edits;
            assert!(edits.iter().any(|e| matches!(
                e,
                Edit::FrameField { field: "width", base, value, .. } if *base == json!(800.0) && *value == json!(375)
            )), "{edits:?}");
        }
    }

    #[test]
    fn a_late_save_is_kept_when_a_newer_file_is_in_its_place() {
        let dir = tempfile::tempdir().unwrap();
        let at = |name: &str| dir.path().join("states").join(name);
        std::fs::create_dir(dir.path().join("states")).unwrap();
        std::fs::write(at(".cart.jsx.removing"), "LATE").unwrap();
        std::fs::write(at("cart.jsx"), "NEWER").unwrap();
        put_back(dir.path()).unwrap();
        assert_eq!(std::fs::read_to_string(at("cart.jsx")).unwrap(), "NEWER");
        let kept: Vec<_> = std::fs::read_dir(dir.path().join("_trash")).unwrap().flatten().collect();
        assert_eq!(kept.len(), 1);
        assert_eq!(std::fs::read_to_string(kept[0].path()).unwrap(), "LATE");
        assert!(!at(".cart.jsx.removing").exists());
    }

    #[test]
    fn frames_with_the_same_name_keep_their_files() {
        let mut p = Project::synced(&[("a", "Payment", "AAA"), ("b", "Payment", "BBB")]);
        let file = |p: &Project, name: &str| p.file(&format!("states/{name}"));
        assert_eq!(p.files(), ["payment-2.jsx", "payment.jsx"]);

        trash(&p, "a");
        assert_eq!(p.pass(&[]), []);
        assert_eq!(p.files(), ["payment-2.jsx"]);
        assert_eq!(file(&p, "payment-2.jsx").as_deref(), Some("BBB"));
        assert!(!p.file("states/_order.json").unwrap().contains("\"a\""));

        // The name stays taken while the frame is in Trash.
        p.add("c", "Payment", "CCC");
        assert_eq!(p.pass(&[]), []);
        assert_eq!(p.files(), ["payment-2.jsx", "payment-3.jsx"]);

        restore(&p, "a");
        assert_eq!(p.pass(&[]), []);
        p.set("a", "listPosition", 9.0);
        assert_eq!(p.pass(&[]), []);
        assert_eq!(file(&p, "payment.jsx").as_deref(), Some("AAA"));
        assert_eq!(file(&p, "payment-2.jsx").as_deref(), Some("BBB"));
        assert_eq!(file(&p, "payment-3.jsx").as_deref(), Some("CCC"));
        assert_eq!(p.messages(), "");

        // Deleting for good frees the name.
        trash(&p, "a");
        p.pass(&[]);
        p.delete(0);
        p.pass(&[]);
        p.add("d", "Payment", "DDD");
        p.pass(&[]);
        assert_eq!(file(&p, "payment.jsx").as_deref(), Some("DDD"));
    }

    #[test]
    fn an_edit_is_sent_before_the_file_of_a_frame_in_trash_goes() {
        let mut p = Project::synced(&TWO);
        p.save("states/cart.jsx", "EDIT");
        trash(&p, "a");
        assert_eq!(p.offline().len(), 1);
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("EDIT"));
        let edits = p.pass(&["applied"]);
        assert!(matches!(&edits[..], [Edit::Code { frame_id, .. }] if frame_id == "a"), "{edits:?}");
        assert_eq!(p.files(), ["pay.jsx"]);
        restore(&p, "a");
        p.pass(&[]);
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("EDIT"));
    }

    #[test]
    fn a_file_put_back_for_a_frame_in_trash_is_left_alone() {
        for text in ["AAA", "OTHER"] {
            let mut p = Project::synced(&TWO);
            trash(&p, "a");
            p.pass(&[]);
            p.save("states/cart.jsx", text);
            let reading = p.read().unwrap();
            assert_eq!(reading.edits, []);
            assert!(reading.problems[0].contains("\"Cart\" is in Trash"), "{:?}", reading.problems);
            p.pass(&[]);
            assert_eq!(p.file("states/cart.jsx").as_deref(), Some(text));
        }
    }

    #[test]
    fn transitions_hide_while_a_frame_is_in_trash() {
        let mut p = Project::new(&TWO);
        let t = MapPrelim::from([("id", "t"), ("fromStateId", "a"), ("toStateId", "b"), ("label", "Next")]);
        get_transitions(&p.doc).push_back(&mut p.doc.transact_mut(), t);
        p.pass(&[]);
        let shown = |p: &Project| p.file("transitions.json").unwrap().contains("Next");
        assert!(shown(&p));
        trash(&p, "b");
        assert_eq!(p.pass(&[]), []);
        assert!(!shown(&p));
        assert_eq!(p.pass(&[]), []);
        restore(&p, "b");
        assert_eq!(p.pass(&[]), []);
        assert!(shown(&p));
    }

    const TWO: [(&str, &str, &str); 2] = [("a", "Cart", "AAA"), ("b", "Pay", "BBB")];

    #[test]
    fn a_folder_that_has_gone_is_not_made_again() {
        let root = tempfile::tempdir().unwrap();
        let gone = root.path().join("acme/checkout");
        let doc = Doc::new();
        let result =
            write(&doc, &gone, &mut Matched::default(), None, &mut HashCache::default());
        assert!(result.is_err());
        assert!(crate::serializer::write_matched(&gone, &Matched::default()).is_err());
        assert!(crate::agent_docs::write_if_changed(&gone.join("_status.md"), "text").is_err());
        assert!(!root.path().join("acme").exists());
    }

    #[test]
    fn writes_the_app_to_the_files_and_then_finds_nothing_to_send() {
        let mut p = Project::synced(&TWO);
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("AAA"));
        for rel in ["project.json", "transitions.json", "stickyNotes.json", "states/_order.json"] {
            assert!(p.file(rel).is_some(), "{rel}");
        }
        p.set_code("a", "APP");
        assert_eq!(p.pass(&[]), []);
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("APP"));
    }

    #[test]
    fn an_edit_is_sent_with_the_hash_of_what_the_file_held() {
        let mut p = Project::synced(&TWO);
        p.save("states/cart.jsx", "FILE");
        let edits = p.pass(&["applied"]);
        let Edit::Code { frame_id, base_hash, code, .. } = &edits[0] else { panic!("{edits:?}") };
        assert_eq!((frame_id.as_str(), code.as_str()), ("a", "FILE"));
        assert_eq!(base_hash.as_deref(), Some(hash(b"AAA").as_str()));
        assert_eq!(p.pass(&[]), []);
    }

    #[test]
    fn an_edit_that_is_not_sent_stays_in_its_file() {
        let mut p = Project::synced(&TWO);
        p.save("states/cart.jsx", "FILE");
        p.set_code("a", "APP");
        p.set_code("b", "APP TOO");
        for _ in 0..2 {
            let edits = p.offline();
            let Edit::Code { base_hash, .. } = &edits[0] else { panic!() };
            assert_eq!(base_hash.as_deref(), Some(hash(b"AAA").as_str()), "the same base each time");
            assert_eq!(p.file("states/cart.jsx").as_deref(), Some("FILE"));
            assert_eq!(p.file("states/pay.jsx").as_deref(), Some("APP TOO"), "other files go on");
        }
        // The app's change was newer.
        p.pass(&["keptApp"]);
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("APP"));
        assert!(p.messages().contains("Frame history"));
        assert!(!p.dir.path().join("_trash").exists());
    }

    #[test]
    fn a_save_while_the_server_answers_is_kept_and_sent_next() {
        let mut p = Project::synced(&TWO);
        p.save("states/cart.jsx", "ONE");
        let reading = p.read().unwrap();
        p.set_code("a", "ONE");
        p.save("states/cart.jsx", "TWO");
        settle(p.record.as_mut().unwrap(), reading, &["applied".into()], None);
        p.write();
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("TWO"));
        let edits = p.pass(&["applied"]);
        let Edit::Code { base_hash, .. } = &edits[0] else { panic!() };
        assert_eq!(base_hash.as_deref(), Some(hash(b"ONE").as_str()));
    }

    #[test]
    fn on_the_first_run_every_different_file_is_a_conflict() {
        let mut p = Project::new(&TWO);
        p.save("states/cart.jsx", "AAA");
        p.save("states/pay.jsx", "OLD");
        p.save("states/gone.jsx", "DELETED IN THE APP");
        p.save(
            "states/_order.json",
            r#"[{"id":"a","name":"Cart","slug":"cart"},{"id":"b","name":"Pay","slug":"pay"},
                {"id":"c","name":"Gone","slug":"gone"}]"#,
        );
        p.old.state_slugs = vec!["cart".into(), "pay".into(), "gone".into()];
        let edits = p.pass(&["keptApp"]);
        let Edit::Code { frame_id, base_hash, .. } = &edits[0] else { panic!("{edits:?}") };
        assert_eq!((frame_id.as_str(), base_hash), ("b", &None));
        assert_eq!(p.file("states/pay.jsx").as_deref(), Some("BBB"));
        // It is not made into a new frame, now or later.
        assert_eq!(p.file("states/gone.jsx").as_deref(), Some("DELETED IN THE APP"));
        let reading = p.read().unwrap();
        assert!(reading.edits.is_empty());
        assert!(reading.problems[0].contains("gone.jsx"));
    }

    #[test]
    fn without_a_readable_order_file_the_first_run_does_nothing() {
        let mut p = Project::new(&TWO);
        p.save("states/_order.json", "[{\"id\":");
        assert!(p.read().is_none());
        assert!(p.record.is_none());
    }

    #[test]
    fn a_new_file_keeps_its_id_until_the_server_answers() {
        let mut p = Project::synced(&TWO);
        p.save("states/thank-you.jsx", "NEW");
        let id = |edits: &[Edit]| match &edits[0] {
            Edit::AddFrame { frame_id, name, .. } => {
                assert_eq!(name, "Thank You");
                frame_id.clone()
            }
            other => panic!("{other:?}"),
        };
        let first = id(&p.offline());
        // Sync stops and starts again.
        let saved = serde_json::to_string(p.record.as_ref().unwrap()).unwrap();
        p.record = serde_json::from_str(&saved).unwrap();
        assert_eq!(id(&p.pass(&["applied"])), first);
        assert_eq!(p.files(), ["cart.jsx", "pay.jsx", "thank-you.jsx"]);
        assert_eq!(p.pass(&[]), []);
    }

    #[test]
    fn a_new_frame_goes_where_the_order_file_puts_it() {
        let mut p = Project::synced(&TWO);
        p.save("states/intro.jsx", "NEW");
        p.save(
            "states/_order.json",
            r#"[{"id":"new","name":"Welcome","slug":"intro","height":5000},
                {"id":"a","name":"Cart","slug":"cart"},{"id":"b","name":"Pay","slug":"pay"}]"#,
        );
        let edits = p.pass(&["applied", "applied"]);
        let Edit::AddFrame { frame_id, name, height, .. } = &edits[0] else { panic!("{edits:?}") };
        assert_eq!((frame_id.as_str(), name.as_str(), *height), ("new", "Welcome", Some(5000.0)));
        let order = |ids: &[&str]| ids.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(edits[1], Edit::Order { base: order(&["a", "b"]), value: order(&["new", "a", "b"]) });
    }

    #[test]
    fn names_belong_to_frames_and_do_not_depend_on_the_order() {
        let mut p = Project::synced(&[("a", "Payment", "ONE"), ("b", "Payment", "TWO")]);
        assert_eq!(p.files(), ["payment-2.jsx", "payment.jsx"]);
        p.set("a", "listPosition", 5.0);
        p.pass(&[]);
        assert_eq!(p.file("states/payment.jsx").as_deref(), Some("ONE"));
        p.delete(0);
        p.pass(&[]);
        assert_eq!(p.files(), ["payment-2.jsx"]);
        assert_eq!(p.file("states/payment-2.jsx").as_deref(), Some("TWO"));
    }

    #[test]
    fn renaming_a_frame_renames_its_file_after_its_edit_is_sent() {
        let mut p = Project::synced(&TWO);
        p.set("a", "name", "Basket");
        p.save("states/cart.jsx", "EDITED");
        p.offline();
        assert_eq!(p.files(), ["cart.jsx", "pay.jsx"]);
        p.pass(&["applied"]);
        assert_eq!(p.files(), ["basket.jsx", "pay.jsx"]);
        assert_eq!(p.file("states/basket.jsx").as_deref(), Some("EDITED"));
        // It never takes the place of another file.
        p.save("states/total.txt", "");
        p.set("a", "name", "Pay");
        p.pass(&[]);
        assert_eq!(p.files(), ["pay-2.jsx", "pay.jsx"]);
    }

    #[test]
    fn deleting_a_frame_in_the_app_removes_only_an_unchanged_file() {
        let mut p = Project::synced(&TWO);
        p.save("states/pay.jsx", "EDITED");
        p.delete(1);
        p.delete(0);
        let reading = p.read().unwrap();
        assert!(reading.edits.is_empty());
        assert!(reading.problems[0].contains("pay.jsx"));
        p.pass(&[]);
        assert_eq!(p.files(), ["pay.jsx"]);
        assert_eq!(p.pass(&[]), [], "it does not become a new frame");
    }

    #[test]
    fn only_what_changed_in_a_list_is_sent() {
        let mut p = Project::synced(&TWO);
        let entry = |label: &str| {
            MapPrelim::from([("id", "t1"), ("fromStateId", "a"), ("toStateId", "b"), ("label", label)])
        };
        let list = get_transitions(&p.doc);
        list.push_back(&mut p.doc.transact_mut(), entry("Next"));
        // An agent saves the file that it read before sync wrote the entry.
        p.save("transitions.json", "[]");
        assert_eq!(p.pass(&[]), []);
        assert!(p.file("transitions.json").unwrap().contains("Next"));

        p.save(
            "transitions.json",
            r#"[{"id":"t1","fromStateId":"a","toStateId":"b","label":"Go","fromElementPid":""},{"label":"No ID"}]"#,
        );
        let edits = p.offline();
        assert_eq!(edits.len(), 2);
        assert_eq!(p.offline(), edits, "an entry with no ID gets the same one each time");
        let edits: Vec<_> =
            edits.into_iter().filter(|e| matches!(e, Edit::Transition { id, .. } if id == "t1")).collect();
        let Edit::Transition { base, value, .. } = &edits[0] else { panic!() };
        assert_eq!((&base["label"], &value["label"]), (&json!("Next"), &json!("Go")));

        p.save("transitions.json", "[]");
        let edits = p.pass(&["applied"]);
        assert!(matches!(&edits[0], Edit::Transition { value: Value::Null, .. }));
        assert!(p.messages().contains(r#""label":"Next""#), "the removed entry can be put back");
    }

    #[test]
    fn a_note_with_a_missing_number_keeps_it() {
        let mut p = Project::synced(&[]);
        let notes = get_sticky_notes(&p.doc);
        {
            let mut tx = p.doc.transact_mut();
            let note = notes.push_back(&mut tx, MapPrelim::from([("id", "n"), ("text", "Hi")]));
            note.insert(&mut tx, "x", 4.0);
        }
        p.pass(&[]);
        p.save("stickyNotes.json", r#"[{"id":"n","text":"Hello"}]"#);
        let edits = p.pass(&["applied"]);
        let Edit::Note { value, .. } = &edits[0] else { panic!() };
        assert_eq!(value["x"], json!(4.0));
    }

    #[test]
    fn missing_or_broken_json_changes_nothing() {
        for rel in ["project.json", "states/_order.json", "transitions.json", "stickyNotes.json"] {
            for broken in ["", "[{\"id\":\"a\",", "7"] {
                let mut p = Project::synced(&TWO);
                p.save(rel, broken);
                let reading = p.read().unwrap();
                assert!(reading.edits.is_empty(), "{rel} {broken:?}");
                assert!(reading.problems[0].contains(rel));
                p.pass(&[]);
                assert_eq!(p.file(rel).as_deref(), Some(broken), "it is left as it is");

                std::fs::remove_file(p.dir.path().join(rel)).unwrap();
                assert_eq!(p.pass(&[]), []);
                assert!(p.file(rel).is_some(), "{rel} is written again");
            }
        }
    }

    #[test]
    fn names_and_sizes_are_sent_with_their_old_values() {
        let mut p = Project::synced(&TWO);
        p.save(
            "states/_order.json",
            r#"[{"id":"b","name":"Pay","slug":"pay"},{"id":"a","name":"Basket","slug":"cart","width":390}]"#,
        );
        p.save("project.json", r#"{"name":"Shop","goal":""}"#);
        let edits = p.offline();
        let field = |frame: &str, field, base, value| Edit::FrameField {
            frame_id: frame.to_string(),
            field,
            base,
            value,
        };
        assert_eq!(edits[0], field("a", "name", json!("Cart"), json!("Basket")));
        assert_eq!(edits[1], field("a", "width", Value::Null, json!(390)));
        assert!(matches!(&edits[2], Edit::Order { value, .. } if value == &["b", "a"]));
        assert_eq!(
            edits[3],
            Edit::ProjectField { field: "name", base: json!("Checkout"), value: json!("Shop") }
        );
        assert_eq!(edits.len(), 4);
    }

    #[test]
    fn repeated_element_ids_are_replaced_once() {
        let mut p = Project::synced(&[("a", "Cart", r#"<p data-pid="x1" />"#)]);
        p.save("states/copy.jsx", r#"<p data-pid="x1" />"#);
        p.save("states/copy-two.jsx", r#"<p data-pid="x1" />"#);
        let edits = p.pass(&["applied", "applied"]);
        let codes: HashSet<&str> = edits
            .iter()
            .map(|e| if let Edit::AddFrame { code, .. } = e { code.as_str() } else { panic!() })
            .collect();
        assert_eq!(codes.len(), 2);
        assert!(!codes.contains(r#"<p data-pid="x1" />"#));
        assert_eq!(p.pass(&[]), []);
    }

    #[test]
    fn an_older_server_gets_newer_files_back() {
        let mut p = Project::synced(&TWO);
        p.set_code("a", "NEWER");
        p.pass(&[]);
        // The backup has the first frame as it was, and not the second.
        let old = Project::new(&TWO[..1]);
        p.doc = old.doc;
        let reading = p.read().unwrap();
        assert!(reading.older);
        assert!(
            matches!(&reading.edits[0], Edit::Code { base_hash: None, code, .. } if code == "NEWER"),
            "{:?}",
            reading.edits
        );
        assert!(matches!(&reading.edits[1], Edit::AddFrame { frame_id, .. } if frame_id == "b"));
        p.pass(&["keptFile", "applied", "applied"]);
        assert_eq!(p.files(), ["cart.jsx", "pay.jsx"]);
        assert!(!p.read().unwrap().older);
    }

    #[test]
    fn a_change_that_only_removes_text_still_shows_in_the_state_vector() {
        let p = Project::new(&TWO);
        let before = p.doc.transact().state_vector();
        // The server sets the edit time with each change to the code.
        p.set("a", "codeChangedAt", 5.0);
        let frame = p.frame("a");
        let text = state_code_text(&p.doc.transact(), &frame).unwrap();
        text.remove_range(&mut p.doc.transact_mut(), 0, 1);
        assert!(!has_all(&before, &p.doc.transact().state_vector()));
    }

    #[cfg(unix)]
    #[test]
    fn links_out_of_the_project_are_not_read_or_replaced() {
        let mut p = Project::synced(&TWO);
        let outside = p.dir.path().join("private.txt");
        std::fs::write(&outside, "SECRET").unwrap();
        for name in ["linked.jsx", "cart.jsx"] {
            let path = p.dir.path().join("states").join(name);
            let _ = std::fs::remove_file(&path);
            std::os::unix::fs::symlink(&outside, path).unwrap();
        }
        let reading = p.read().unwrap();
        assert!(reading.edits.is_empty(), "{:?}", reading.edits);
        assert_eq!(reading.problems.len(), 2);
        p.set_code("a", "APP");
        p.pass(&[]);
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "SECRET");
    }

    #[test]
    fn a_deleted_file_is_reported_and_does_not_come_back() {
        let mut p = Project::synced(&[("a", "Cart", "A"), ("b", "Pay", "B")]);
        std::fs::remove_file(p.dir.path().join("states/pay.jsx")).unwrap();
        for _ in 0..2 {
            assert_eq!(p.read().unwrap().missing, ["b"]);
            p.pass(&[]);
            assert_eq!(p.files(), ["cart.jsx"]);
        }
        // The server marks the frame. Its name stays taken.
        trash(&p, "b");
        p.pass(&[]);
        assert!(p.read().unwrap().missing.is_empty());
        restore(&p, "b");
        p.pass(&[]);
        assert_eq!(p.file("states/pay.jsx").as_deref(), Some("B"));
    }

    #[test]
    fn a_file_comes_back_when_its_frame_stays() {
        let mut p = Project::synced(&[("a", "Cart", "A")]);
        std::fs::remove_dir_all(p.dir.path().join("states")).unwrap();
        assert_eq!(p.read().unwrap().missing, ["a"]);
        p.record.as_mut().unwrap().forget_files(&["a".to_string()]);
        p.pass(&[]);
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("A"));
    }

    #[test]
    fn a_renamed_file_keeps_its_frame() {
        let code = r#"<div data-pid="x"><b data-pid="y"/></div>"#;
        let mut p = Project::synced(&[("a", "Cart", code), ("b", "Pay", "B")]);
        let states = p.dir.path().join("states");
        std::fs::rename(states.join("cart.jsx"), states.join("shopping-basket.jsx")).unwrap();
        let name = Edit::FrameField {
            frame_id: "a".into(),
            field: "name",
            base: json!("Cart"),
            value: json!("Shopping Basket"),
        };
        // Nothing is lost if the server cannot be reached the first time.
        assert_eq!(p.offline(), [name.clone()]);
        assert_eq!(p.files(), ["pay.jsx", "shopping-basket.jsx"]);
        p.set("a", "name", "Shopping Basket");
        p.pass(&[]);
        assert_eq!(p.files(), ["pay.jsx", "shopping-basket.jsx"]);
        assert!(p.read().unwrap().missing.is_empty());
        assert!(p.read().unwrap().edits.is_empty());
    }

    #[test]
    fn files_that_sync_removed_are_not_deletes() {
        let mut p = Project::synced(&[("a", "Cart", "A"), ("b", "Pay", "B")]);
        write_matched(p.dir.path(), p.record.as_ref().unwrap()).unwrap();
        let states = p.dir.path().join("states");
        std::fs::remove_file(states.join("cart.jsx")).unwrap();
        std::fs::rename(states.join("pay.jsx"), states.join(".pay.jsx.removing")).unwrap();
        forget_missing(p.dir.path()).unwrap();
        p.record = read_sync_state_manifest(p.dir.path()).unwrap().matched;
        assert!(p.read().unwrap().missing.is_empty());
        p.pass(&[]);
        assert_eq!(p.files(), ["cart.jsx", "pay.jsx"]);
    }

    fn added_names(edits: &[Edit]) -> Vec<String> {
        let added = edits.iter().filter_map(|e| match e {
            Edit::AddFrame { name, .. } => Some(name.clone()),
            _ => None,
        });
        added.collect()
    }

    /// The file is renamed after sync reads it and before the server answers.
    #[test]
    fn a_file_renamed_while_the_server_answers_keeps_its_frame() {
        let mut p = Project::synced(&TWO);
        p.save("states/cart.jsx", "AAA2");
        let reading = p.read().unwrap();
        assert_eq!(reading.edits.len(), 1);
        let states = p.dir.path().join("states");
        std::fs::rename(states.join("cart.jsx"), states.join("basket.jsx")).unwrap();
        p.set_code("a", "AAA2");
        settle(p.record.as_mut().unwrap(), reading, &["applied".to_string()], None);
        p.write();
        assert_eq!(p.files(), ["basket.jsx", "pay.jsx"]);
        let next = p.read().unwrap();
        assert_eq!(added_names(&next.edits), Vec::<String>::new(), "{:?}", next.edits);
        assert!(
            matches!(&next.edits[..], [Edit::FrameField { frame_id, field: "name", .. }] if frame_id == "a"),
            "{:?}",
            next.edits
        );
    }

    /// The file is deleted after sync reads it and before the server answers.
    #[test]
    fn a_file_deleted_while_the_server_answers_does_not_come_back() {
        let mut p = Project::synced(&TWO);
        p.save("states/pay.jsx", "BBB2");
        let reading = p.read().unwrap();
        std::fs::remove_file(p.dir.path().join("states/cart.jsx")).unwrap();
        p.set_code("b", "BBB2");
        settle(p.record.as_mut().unwrap(), reading, &["applied".to_string()], None);
        p.write();
        assert_eq!(p.files(), ["pay.jsx"]);
        assert_eq!(p.read().unwrap().missing, ["a"]);
    }

    /// The server adds the frame but its reply is lost. The document gets the
    /// frame before sync writes the files.
    #[test]
    fn a_lost_reply_to_an_added_frame_makes_no_second_frame() {
        let mut p = Project::synced(&[("a", "Cart", "AAA")]);
        p.save("states/promo.jsx", "PROMO");
        let reading = p.read().unwrap();
        let Edit::AddFrame { frame_id, name, code, .. } = reading.edits[0].clone() else {
            panic!("{:?}", reading.edits)
        };
        // The send fails, so nothing is settled.
        drop(reading);
        p.add(&frame_id, &name, &code);
        p.write();
        assert_eq!(p.files(), ["cart.jsx", "promo.jsx"]);
        // The same ID is sent again, and the server finds the same code.
        let edits = p.pass(&["same"]);
        assert!(matches!(&edits[..], [Edit::AddFrame { frame_id: id, .. }] if *id == frame_id), "{edits:?}");
        assert_eq!(p.pass(&[]), []);
        assert_eq!(p.files(), ["cart.jsx", "promo.jsx"]);
    }

    /// A new file is saved under the name of a frame in Trash, then the frame is
    /// restored. The restore is the newer change, so the server keeps the
    /// frame's code and puts the file's code in Frame history. Sync then
    /// writes the frame's code to the file.
    #[test]
    fn restoring_a_frame_sends_a_new_file_under_its_name_as_a_conflict() {
        let mut p = Project::synced(&TWO);
        trash(&p, "a");
        p.pass(&[]);
        assert!(p.file("states/cart.jsx").is_none());
        p.save("states/cart.jsx", "NEW DESIGN");
        p.pass(&[]);
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("NEW DESIGN"), "left alone while in Trash");
        restore(&p, "a");
        // With no base, the server compares the file's time with the restore.
        let edits = p.pass(&["keptApp"]);
        assert!(
            matches!(
                &edits[..],
                [Edit::Code { frame_id, base_hash: None, code, .. }] if frame_id == "a" && code == "NEW DESIGN"
            ),
            "{edits:?}"
        );
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("AAA"));
        assert!(p.messages().contains("Frame history"), "{}", p.messages());
        assert!(!p.record.as_ref().unwrap().frames["a"].removed);
        assert_eq!(p.pass(&[]), []);
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("AAA"));
    }

    /// A file edit made after a restore is based on the restored code, so it
    /// wins as any other edit does.
    #[test]
    fn a_file_edit_after_a_restore_wins() {
        let mut p = Project::synced(&TWO);
        trash(&p, "a");
        p.pass(&[]);
        p.save("states/cart.jsx", "NEW DESIGN");
        p.pass(&[]);
        restore(&p, "a");
        p.pass(&["keptApp"]);
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("AAA"));
        p.save("states/cart.jsx", "LATER EDIT");
        let edits = p.pass(&["applied"]);
        let [Edit::Code { base_hash, code, .. }] = &edits[..] else { panic!("{edits:?}") };
        assert_eq!(base_hash.as_deref(), Some(hash(b"AAA").as_str()));
        assert_eq!(code, "LATER EDIT");
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("LATER EDIT"));
        assert_eq!(p.pass(&[]), []);
    }

    /// The server applies a file's edit, and sync records the file's new hash
    /// before the document gets the change. The folder's state vector must
    /// still name the change, or a server restored to before it could let
    /// "delete for good" remove the only copy.
    #[test]
    fn an_answered_edit_is_in_the_folder_state_vector() {
        let mut p = Project::synced(&TWO);
        let before = p.doc.transact().state_vector().encode_v1();
        p.save("states/cart.jsx", "ONLY COPY");
        let reading = p.read().unwrap();
        // The server applies the edit and answers with its state vector. Sync
        // records the answer, then stops before it writes the files.
        p.set_code("a", "ONLY COPY");
        let reply = p.doc.transact().state_vector();
        settle(p.record.as_mut().unwrap(), reading, &["applied".to_string()], Some(&reply));
        write_matched(p.dir.path(), p.record.as_ref().unwrap()).unwrap();
        // The server is restored to before the edit, then the project is
        // deleted for good.
        let done = crate::folder_removal::remove_deleted(p.dir.path(), Some(&before)).unwrap();
        assert!(matches!(done, crate::folder_removal::Removed::Left(_)), "{done:?}");
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("ONLY COPY"));
    }

    /// A write that fails part of the way still leaves files with the app's
    /// newer code. The folder's state vector must name those changes.
    #[test]
    fn files_written_before_a_failure_are_in_the_folder_state_vector() {
        let mut p = Project::synced(&TWO);
        let before = p.doc.transact().state_vector().encode_v1();
        p.set_code("a", "APP EDIT");
        p.set_code("b", "BBB2");
        block(&p, ".pay.jsx.tmp");
        assert!(try_write(&mut p).is_err());
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("APP EDIT"));
        let done = crate::folder_removal::remove_deleted(p.dir.path(), Some(&before)).unwrap();
        assert!(matches!(done, crate::folder_removal::Removed::Left(_)), "{done:?}");
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("APP EDIT"));
    }

    /// Sync stops after it removes the file of a frame in Trash and before it
    /// saves the record. Someone restores the frame before sync starts again.
    /// The missing file is not a delete by a person.
    #[test]
    fn a_stop_while_a_frame_file_is_removed_is_not_a_delete() {
        let mut p = Project::synced(&TWO);
        write_matched(p.dir.path(), p.record.as_ref().unwrap()).unwrap();
        trash(&p, "a");
        p.write();
        assert_eq!(p.files(), ["pay.jsx"]);
        // Sync stops here. It starts again with the record on disk.
        restore(&p, "a");
        p.record = read_sync_state_manifest(p.dir.path()).unwrap().matched;
        assert_eq!(p.read().unwrap().missing, Vec::<String>::new());
        assert_eq!(p.pass(&[]), []);
        assert_eq!(p.file("states/cart.jsx").as_deref(), Some("AAA"));
        assert!(p.read().unwrap().missing.is_empty());
    }

    /// Sync stops after it records that it is removing the file of a frame in
    /// Trash, and before the file goes. The next pass removes it.
    #[test]
    fn a_removal_that_did_not_finish_is_done_again() {
        let mut p = Project::synced(&TWO);
        trash(&p, "a");
        p.write();
        let mut stopped = p.record.clone().unwrap();
        let cart = stopped.frames.get_mut("a").unwrap();
        (cart.removed, cart.removing) = (false, true);
        p.record = Some(stopped);
        p.save("states/cart.jsx", "AAA");
        assert!(p.read().unwrap().problems.is_empty());
        assert_eq!(p.pass(&[]), []);
        assert_eq!(p.files(), ["pay.jsx"]);
        assert!(p.record.as_ref().unwrap().frames["a"].removed);
    }

    /// Before macOS 14, iCloud Drive moves a file off the Mac and leaves
    /// `.<name>.icloud` in its place. The frame stays, and the file is not
    /// written again.
    #[test]
    fn a_file_that_icloud_moved_off_the_mac_is_not_a_delete() {
        let mut p = Project::synced(&TWO);
        let states = p.dir.path().join("states");
        std::fs::rename(states.join("cart.jsx"), states.join(".cart.jsx.icloud")).unwrap();
        let reading = p.read().unwrap();
        assert!(reading.missing.is_empty(), "{:?}", reading.missing);
        assert!(reading.problems.iter().any(|m| m.contains("iCloud")), "{:?}", reading.problems);
        assert_eq!(p.pass(&[]), []);
        assert_eq!(p.files(), ["pay.jsx"]);
        // iCloud brings it back.
        std::fs::rename(states.join(".cart.jsx.icloud"), states.join("cart.jsx")).unwrap();
        assert_eq!(p.pass(&[]), []);
        assert!(p.read().unwrap().problems.is_empty());
    }
}
