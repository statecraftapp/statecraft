//! JSX sanitization at the daemon's file-ingress boundary.
//!
//! When a user edits a synced `.jsx` state file in an external text editor
//! (Cursor, Claude Code, …) and duplicates a block, the raw text carries
//! duplicate `data-pid` and `data-transition` attributes. Those break two
//! invariants enforced by the browser:
//!   - `data-pid` must be unique project-wide (comments anchor to pids).
//!   - `data-transition` must have a single carrier element per transition id
//!     (see `src/store/ProjectContext.tsx:setTransitionAttribute`).
//!
//! The sanitizer runs in `apply_state_code_from_disk` before the ydoc write,
//! treating filesystem content as foreign the same way the browser treats
//! clipboard content in `insertSnippetAtPosition`.
//!
//! Intentionally regex/parser-free: string-scan with a tiny JSX tag state
//! machine. Scope is narrow (two specific attribute names with string-literal
//! values), so a full JSX parser would be disproportionate binary-size cost.
//! If broader JSX manipulation is ever needed daemon-side, swap to swc here.

use std::collections::HashSet;

use uuid::Uuid;

#[derive(Clone, Copy, Debug)]
enum AttrName {
    Pid,
    Transition,
}

struct AttrMatch {
    name: AttrName,
    val_start: usize,
    val_end: usize,
    after: usize,
}

enum Edit {
    Replace { start: usize, end: usize, text: String },
    Remove { start: usize, end: usize },
}

impl Edit {
    fn start(&self) -> usize {
        match self {
            Edit::Replace { start, .. } | Edit::Remove { start, .. } => *start,
        }
    }
}

/// Scan `code` and rewrite the minimum number of attribute values needed to
/// re-establish the project's pid-uniqueness and single-transition-carrier
/// invariants.
///
/// `other_state_pids` is the set of pids already present in other states
/// in the same project. The first occurrence of a pid inside `code` that
/// also appears in that set is re-minted. Within `code`, the first
/// occurrence of any pid wins and subsequent occurrences are re-minted.
/// For `data-transition`, the first occurrence of a given transition id
/// wins and subsequent occurrences have the entire attribute stripped.
///
/// Returns `code` unchanged (owned) if no edits are needed.
pub fn sanitize_state_jsx(code: &str, other_state_pids: &HashSet<String>) -> String {
    let mut seen_pids: HashSet<String> = other_state_pids.clone();
    let mut seen_transitions: HashSet<String> = HashSet::new();
    let mut edits: Vec<Edit> = Vec::new();

    walk_target_attrs(code, |name, ws_start, val_start, val_end, after| {
        let val = std::str::from_utf8(&code.as_bytes()[val_start..val_end])
            .unwrap_or("")
            .to_string();
        match name {
            AttrName::Pid => {
                if seen_pids.contains(&val) {
                    let fresh = fresh_pid();
                    seen_pids.insert(fresh.clone());
                    edits.push(Edit::Replace {
                        start: val_start,
                        end: val_end,
                        text: fresh,
                    });
                } else {
                    seen_pids.insert(val);
                }
            }
            AttrName::Transition => {
                if seen_transitions.contains(&val) {
                    edits.push(Edit::Remove {
                        start: ws_start,
                        end: after,
                    });
                } else {
                    seen_transitions.insert(val);
                }
            }
        }
    });

    if edits.is_empty() {
        return code.to_string();
    }

    // Apply back-to-front so earlier offsets stay valid. Edits never overlap
    // because each one is the span of exactly one attribute value / attribute.
    edits.sort_by(|a, b| b.start().cmp(&a.start()));
    let mut out = code.to_string();
    for edit in edits {
        match edit {
            Edit::Replace { start, end, text } => out.replace_range(start..end, &text),
            Edit::Remove { start, end } => out.replace_range(start..end, ""),
        }
    }
    out
}

/// Collect every `data-pid="…"` value in `code` into `out`. Uses the same
/// tag-scoped scanner as `sanitize_state_jsx` so attribute-like strings
/// inside JSX expression containers don't produce false positives.
pub fn collect_pids(code: &str, out: &mut HashSet<String>) {
    walk_target_attrs(code, |name, _ws, val_start, val_end, _after| {
        if matches!(name, AttrName::Pid) {
            if let Ok(s) = std::str::from_utf8(&code.as_bytes()[val_start..val_end]) {
                out.insert(s.to_string());
            }
        }
    });
}

/// Walk `code` as JSX, invoking `f(name, ws_start, val_start, val_end, after)`
/// for every occurrence of a target attribute (`data-pid` or
/// `data-transition`). `ws_start` is the byte index of the leading whitespace
/// run before the attribute name (useful for stripping the attribute
/// cleanly); `after` is the byte index immediately after the closing quote.
fn walk_target_attrs<F>(code: &str, mut f: F)
where
    F: FnMut(AttrName, usize, usize, usize, usize),
{
    let bytes = code.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut in_tag = false;

    while i < len {
        let c = bytes[i];
        if !in_tag {
            if c == b'<' && i + 1 < len && (is_tag_name_start(bytes[i + 1]) || bytes[i + 1] == b'/')
            {
                in_tag = true;
                i += 1;
            } else {
                i += 1;
            }
            continue;
        }

        match c {
            b'>' => {
                in_tag = false;
                i += 1;
            }
            b'/' if i + 1 < len && bytes[i + 1] == b'>' => {
                in_tag = false;
                i += 2;
            }
            b'"' | b'\'' => {
                // A string-literal we reach here is an attribute value we
                // don't care about (target attrs are matched via the
                // whitespace arm below before we land on their quote).
                let q = c;
                i += 1;
                while i < len && bytes[i] != q {
                    if bytes[i] == b'\\' && i + 1 < len {
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                if i < len {
                    i += 1;
                }
            }
            b'{' => {
                skip_expression(bytes, &mut i);
            }
            _ if is_ws(c) => {
                let ws_start = i;
                while i < len && is_ws(bytes[i]) {
                    i += 1;
                }
                if let Some(m) = match_target_attr(bytes, i) {
                    f(m.name, ws_start, m.val_start, m.val_end, m.after);
                    i = m.after;
                }
            }
            _ => {
                i += 1;
            }
        }
    }
}

fn fresh_pid() -> String {
    // Matches the 12-char lowercase-hex shape the browser produces in
    // `generatePid` (`src/utils/astUtils.ts:3`).
    Uuid::new_v4().simple().to_string()[..12].to_string()
}

fn is_tag_name_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r')
}

fn is_attr_name_cont(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_'
}

/// Advance `i` past a JSX expression container `{...}`, including balanced
/// nested braces and any string literals inside expressions.
fn skip_expression(bytes: &[u8], i: &mut usize) {
    let len = bytes.len();
    let mut depth = 1u32;
    *i += 1; // past opening '{'
    while *i < len && depth > 0 {
        match bytes[*i] {
            b'{' => {
                depth += 1;
                *i += 1;
            }
            b'}' => {
                depth -= 1;
                *i += 1;
            }
            b'"' | b'\'' => {
                let q = bytes[*i];
                *i += 1;
                while *i < len && bytes[*i] != q {
                    if bytes[*i] == b'\\' && *i + 1 < len {
                        *i += 2;
                    } else {
                        *i += 1;
                    }
                }
                if *i < len {
                    *i += 1;
                }
            }
            _ => *i += 1,
        }
    }
}

/// If `bytes[i..]` starts with `data-pid` or `data-transition` followed by
/// `=` and a quoted string literal, return the match; else `None`.
/// Rejects prefix-style matches (e.g. `data-pidgin`) by requiring the
/// character after the name to not be an identifier continuation.
fn match_target_attr(bytes: &[u8], i: usize) -> Option<AttrMatch> {
    const CANDIDATES: &[(&str, AttrName)] = &[
        ("data-pid", AttrName::Pid),
        ("data-transition", AttrName::Transition),
    ];
    for (name_str, attr_name) in CANDIDATES {
        let name_bytes = name_str.as_bytes();
        let end_name = i + name_bytes.len();
        if bytes.len() < end_name + 2 {
            continue;
        }
        if bytes[i..end_name] != *name_bytes {
            continue;
        }
        if is_attr_name_cont(bytes[end_name]) {
            continue;
        }
        let mut j = end_name;
        while j < bytes.len() && is_ws(bytes[j]) {
            j += 1;
        }
        if j >= bytes.len() || bytes[j] != b'=' {
            continue;
        }
        j += 1;
        while j < bytes.len() && is_ws(bytes[j]) {
            j += 1;
        }
        if j >= bytes.len() || (bytes[j] != b'"' && bytes[j] != b'\'') {
            continue;
        }
        let quote = bytes[j];
        let val_start = j + 1;
        let mut val_end = val_start;
        while val_end < bytes.len() && bytes[val_end] != quote {
            val_end += 1;
        }
        if val_end >= bytes.len() {
            continue;
        }
        return Some(AttrMatch {
            name: *attr_name,
            val_start,
            val_end,
            after: val_end + 1,
        });
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty() -> HashSet<String> {
        HashSet::new()
    }

    #[test]
    fn clean_input_unchanged() {
        let code = r#"<div data-pid="aaa111222333"><Button data-pid="bbb444555666">x</Button></div>"#;
        let out = sanitize_state_jsx(code, &empty());
        assert_eq!(out, code);
    }

    #[test]
    fn self_duplicate_pid_rewrites_second() {
        let code =
            r#"<div data-pid="aaa111222333"><Button data-pid="aaa111222333">x</Button></div>"#;
        let out = sanitize_state_jsx(code, &empty());
        // First occurrence untouched.
        assert!(out.contains(r#"<div data-pid="aaa111222333">"#));
        // Second occurrence rewritten to a different 12-hex value.
        let button_pid_start = out.find("<Button data-pid=\"").unwrap() + "<Button data-pid=\"".len();
        let button_pid_end = out[button_pid_start..].find('"').unwrap() + button_pid_start;
        let button_pid = &out[button_pid_start..button_pid_end];
        assert_eq!(button_pid.len(), 12);
        assert_ne!(button_pid, "aaa111222333");
        assert!(button_pid.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn collision_with_other_state_rewrites() {
        let mut others = HashSet::new();
        others.insert("aaa111222333".to_string());
        let code = r#"<div data-pid="aaa111222333">x</div>"#;
        let out = sanitize_state_jsx(code, &others);
        assert!(!out.contains(r#"data-pid="aaa111222333""#));
        assert!(out.starts_with("<div data-pid=\""));
    }

    #[test]
    fn duplicate_transition_strips_second_attribute() {
        let code = r#"<div><Button data-pid="aaa111222333" data-transition="t-1">a</Button><Button data-pid="bbb444555666" data-transition="t-1">b</Button></div>"#;
        let out = sanitize_state_jsx(code, &empty());
        // First carrier keeps its data-transition.
        assert!(out.contains(r#"data-pid="aaa111222333" data-transition="t-1""#));
        // Second carrier no longer has any data-transition attribute.
        let after_second = &out[out.find("bbb444555666").unwrap()..];
        assert!(!after_second.contains("data-transition"));
    }

    #[test]
    fn combined_pid_and_transition_dup() {
        let code = r#"<Button data-pid="aaa111222333" data-transition="t-1">a</Button><Button data-pid="aaa111222333" data-transition="t-1">b</Button>"#;
        let out = sanitize_state_jsx(code, &empty());
        // First button intact.
        assert!(out.contains(
            r#"<Button data-pid="aaa111222333" data-transition="t-1">a</Button>"#
        ));
        // Second button: pid rewritten, data-transition stripped.
        let second_idx = out.rfind("<Button").unwrap();
        let second = &out[second_idx..];
        assert!(!second.contains(r#"data-pid="aaa111222333""#));
        assert!(!second.contains("data-transition"));
    }

    #[test]
    fn attr_prefix_not_matched() {
        // A custom `data-pidgin` attribute must not be treated as data-pid.
        let code = r#"<Button data-pid="aaa111222333" data-pidgin="zzz">x</Button><Button data-pidgin="zzz">y</Button>"#;
        let out = sanitize_state_jsx(code, &empty());
        assert_eq!(out, code);
    }

    #[test]
    fn expression_container_contents_ignored() {
        // A string that looks like an attribute, inside a JSX expression, must
        // not be treated as an attribute.
        let code = r#"<Button onClick={() => log('data-pid="abc"')} data-pid="aaa111222333">x</Button><Button data-pid="aaa111222333">y</Button>"#;
        let out = sanitize_state_jsx(code, &empty());
        // The second occurrence (a real attribute) is rewritten; the string
        // inside the expression stays intact.
        assert!(out.contains(r#"log('data-pid="abc"')"#));
        // Count "aaa111222333": it should appear once, on the first button.
        assert_eq!(out.matches("aaa111222333").count(), 1);
    }

    #[test]
    fn single_quoted_attr_supported() {
        // Browser emits double quotes, but user-authored JSX could be single.
        let code = r#"<div data-pid='aaa111222333'><Button data-pid='aaa111222333'>x</Button></div>"#;
        let out = sanitize_state_jsx(code, &empty());
        assert_eq!(out.matches("aaa111222333").count(), 1);
    }

    #[test]
    fn fresh_pids_are_unique_on_repeated_collision() {
        // Three elements sharing a pid: the second and third must get
        // distinct fresh pids rather than the same generated value.
        let code = r#"<a data-pid="aaa111222333"/><b data-pid="aaa111222333"/><c data-pid="aaa111222333"/>"#;
        let out = sanitize_state_jsx(code, &empty());
        let mut pids = Vec::new();
        let mut rest = out.as_str();
        while let Some(start) = rest.find("data-pid=\"") {
            let after = &rest[start + "data-pid=\"".len()..];
            let end = after.find('"').unwrap();
            pids.push(after[..end].to_string());
            rest = &after[end + 1..];
        }
        assert_eq!(pids.len(), 3);
        let unique: HashSet<&String> = pids.iter().collect();
        assert_eq!(unique.len(), 3, "expected three distinct pids, got {:?}", pids);
    }
}
