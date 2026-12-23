//! Y.Doc structure helpers — mirrors src/collab/yjsSchema.ts.
//!
//! Y.Doc shape:
//!   meta           : Map<id, slug, name, goal, description, designSystemId, version>
//!                    (legacy key `constraints` may still be present in
//!                    pre-rename docs; readers fall back to it.)
//!   states         : Array<Map<id, name, width?, height?, code: Text>>
//!   transitions    : Array<Map<id, fromStateId, toStateId, label, fromElementPid?>>
//!   snapshots      : Array<Map<...>>  (immutable; data as JSON-ish Any)
//!   comments       : Array<Map<...>>
//!   stickyNotes    : Array<Map<...>>
//!
//! A frame can also have `listPosition`, `codeChangedAt`, `codeChangedBy` and
//! `codeSource`. A frame in Trash has `deletedAt`, and `deletedBy` if known.

use yrs::{ArrayRef, Doc, Map, MapRef, Out, ReadTxn, TextRef};

pub const ORIGIN_REMOTE: &[u8] = b"sc-remote";

pub fn get_meta(doc: &Doc) -> MapRef {
    doc.get_or_insert_map("meta")
}
/// Every frame, with those in Trash. See [`in_trash`].
pub fn get_states(doc: &Doc) -> ArrayRef {
    doc.get_or_insert_array("states")
}
pub fn get_transitions(doc: &Doc) -> ArrayRef {
    doc.get_or_insert_array("transitions")
}
pub fn get_snapshots(doc: &Doc) -> ArrayRef {
    doc.get_or_insert_array("snapshots")
}
pub fn get_comments(doc: &Doc) -> ArrayRef {
    doc.get_or_insert_array("comments")
}
pub fn get_sticky_notes(doc: &Doc) -> ArrayRef {
    doc.get_or_insert_array("stickyNotes")
}
/// Get the `Y.Text` inside a state Map, if present.
pub fn state_code_text<T: ReadTxn>(tx: &T, state_map: &MapRef) -> Option<TextRef> {
    match state_map.get(tx, "code") {
        Some(Out::YText(text)) => Some(text),
        _ => None,
    }
}

/// A deleted frame stays in the document until it is deleted for good.
pub fn in_trash<T: ReadTxn>(tx: &T, frame: &MapRef) -> bool {
    frame.get(tx, "deletedAt").is_some()
}

/// Read a string key off a Map (missing → empty).
pub fn map_string<T: ReadTxn>(tx: &T, map: &MapRef, key: &str) -> String {
    match map.get(tx, key) {
        Some(Out::Any(any)) => match any {
            yrs::Any::String(s) => s.to_string(),
            yrs::Any::Null | yrs::Any::Undefined => String::new(),
            other => other.to_string(),
        },
        _ => String::new(),
    }
}

/// Read an optional string key (None when missing or null).
pub fn map_string_opt<T: ReadTxn>(tx: &T, map: &MapRef, key: &str) -> Option<String> {
    match map.get(tx, key) {
        Some(Out::Any(yrs::Any::String(s))) => Some(s.to_string()),
        _ => None,
    }
}

/// Read a width field, which is either a number or the string "auto".
pub fn map_width<T: ReadTxn>(tx: &T, map: &MapRef) -> Option<serde_json::Value> {
    match map.get(tx, "width") {
        Some(Out::Any(yrs::Any::Number(n))) => Some(serde_json::json!(n)),
        Some(Out::Any(yrs::Any::BigInt(i))) => Some(serde_json::json!(i)),
        Some(Out::Any(yrs::Any::String(s))) => Some(serde_json::Value::String(s.to_string())),
        _ => None,
    }
}

/// Read a numeric key (version, timestamp, etc.) with a default.
pub fn map_number<T: ReadTxn>(tx: &T, map: &MapRef, key: &str, default: f64) -> f64 {
    match map.get(tx, key) {
        Some(Out::Any(yrs::Any::Number(n))) => n,
        Some(Out::Any(yrs::Any::BigInt(i))) => i as f64,
        _ => default,
    }
}
