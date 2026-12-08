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
//!   canvasElements : legacy Array<Map<id, x, y, width?, height?, code: Text,
//!                    order>>. Free-floating "canvas elements" were unified
//!                    into ordinary `states`; this array is only read by the
//!                    one-time fold migration in `sync_engine.rs`.

use yrs::{Array, ArrayRef, Doc, GetString, Map, MapRef, Out, ReadTxn, TextRef, TransactionMut};

pub const ORIGIN_LOCAL: &[u8] = b"sc-local";
pub const ORIGIN_REMOTE: &[u8] = b"sc-remote";
pub const ORIGIN_SEED: &[u8] = b"sc-seed";

pub fn get_meta(doc: &Doc) -> MapRef {
    doc.get_or_insert_map("meta")
}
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
/// Convert the `code` child of a state Map to a String. Returns empty string
/// if the field is missing or not a Text.
pub fn state_code_string<T: ReadTxn>(tx: &T, state_map: &MapRef) -> String {
    match state_map.get(tx, "code") {
        Some(Out::YText(text)) => text.get_string(tx),
        _ => String::new(),
    }
}

/// Get the `Y.Text` inside a state Map, if present.
pub fn state_code_text<T: ReadTxn>(tx: &T, state_map: &MapRef) -> Option<TextRef> {
    match state_map.get(tx, "code") {
        Some(Out::YText(text)) => Some(text),
        _ => None,
    }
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

/// Find the index of the state whose `id` matches.
pub fn find_state_index<T: ReadTxn>(tx: &T, states: &ArrayRef, state_id: &str) -> Option<u32> {
    for i in 0..states.len(tx) {
        let Some(Out::YMap(m)) = states.get(tx, i) else { continue };
        if map_string(tx, &m, "id") == state_id {
            return Some(i);
        }
    }
    None
}

/// Iterate every state map with an index.
pub fn each_state_map<T: ReadTxn, F: FnMut(u32, MapRef)>(
    tx: &T,
    states: &ArrayRef,
    mut f: F,
) {
    for i in 0..states.len(tx) {
        if let Some(Out::YMap(m)) = states.get(tx, i) {
            f(i, m);
        }
    }
}

/* ---- setters ---- */

pub fn set_map_string(tx: &mut TransactionMut, map: &MapRef, key: &str, value: &str) {
    map.insert(tx, key, value.to_string());
}
pub fn set_map_number(tx: &mut TransactionMut, map: &MapRef, key: &str, value: f64) {
    map.insert(tx, key, value);
}
