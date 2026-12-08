//! Extract the named exports from a `kind: live` bundle's JS bytes, for
//! stamping on the design-system row's `bundleExports` column. The values
//! are pure metadata: surfaced in `_design-systems/<slug>.exports.txt` and
//! the editor's "available exports" hint, used by `statecraft publish` to
//! warn when the manifest's `scope:` doesn't list a name the bundle
//! exports. They are never written into the YAML body.
//!
//! This module used to also auto-populate `scope:` on the YAML. That was
//! removed: it dumped every named export in one shot, with no PascalCase
//! filter and no component detection, so pseudo-components (`useToast`,
//! `cn`, `buttonVariants`, `ThemeContext`) leaked into the canvas as broken
//! `<useToast />` palette entries. Engineers (with agents) hand-author
//! `scope:` instead; the exports list above is their copy-from source.

/// Identifiers we never want in `scope`, even if they appear as bundle
/// exports. `frameComponent` is the engineer's wrapper module re-exported
/// by `synthesise_local_entry`; `installFrame` is its app-install
/// counterpart (a plugin installer, not a component); `default` is the
/// unnamed default export (engineers can hand-add `"default as Foo"` if
/// they want one).
const FILTERED_NAMES: &[&str] = &["frameComponent", "installFrame", "default"];

/// Scan a Vite library-mode JS bundle for the consolidated `export { … }`
/// block at the bottom and return the list of exported identifiers.
///
/// Vite's minified library output looks like:
///
/// ```js
/// export {
///   p as Badge,
///   l as Button,
///   f as Card,
///   u as frameComponent
/// };
/// ```
///
/// We look for the last `export {` block in the file (Vite normally
/// emits exactly one when `inlineDynamicImports: true`, but a safety
/// fallback to "the last one wins" handles the rare multi-block case).
/// We collect each entry's exported name, meaning the part after ` as `
/// or the whole entry, since that is the identifier the consumer's JSX
/// will reference.
pub fn extract_named_exports(bundle: &str) -> Vec<String> {
    let mut last_block: Option<&str> = None;
    let bytes = bundle.as_bytes();
    let mut idx = 0usize;
    while idx < bytes.len() {
        let Some(rel) = bundle[idx..].find("export") else { break };
        let start = idx + rel;
        // Word-boundary check: don't match "exports" or "export_foo".
        let before_ok = start == 0 || !is_ident_char(bytes[start - 1]);
        if !before_ok {
            idx = start + "export".len();
            continue;
        }
        // After "export", skip whitespace and check for `{`.
        let after = &bundle[start + "export".len()..];
        let after_trimmed = after.trim_start();
        if !after_trimmed.starts_with('{') {
            idx = start + "export".len();
            continue;
        }
        let brace_open = start + "export".len() + (after.len() - after_trimmed.len());
        let Some(brace_close) = find_matching_brace(bundle, brace_open) else { break };
        last_block = Some(&bundle[brace_open + 1..brace_close]);
        idx = brace_close + 1;
    }

    let Some(block) = last_block else { return Vec::new() };
    parse_export_block(block)
}

/// Parse the inside of an `export { ... }` block into a list of exported
/// names. Each entry is one of:
///
/// - `Foo` — exported as `Foo`
/// - `Foo as Bar` — local `Foo`, exported as `Bar` (we want `Bar`)
/// - `default as Bar` — default export, exported as `Bar` (`Bar` is fine)
///
/// Filters out `frameComponent`, bare `default`, and anything that isn't
/// a valid JS identifier. Order is preserved from the bundle so engineers
/// see a stable result across reruns.
fn parse_export_block(block: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for raw in block.split(',') {
        let entry = raw.trim();
        if entry.is_empty() {
            continue;
        }
        // `Foo as Bar` → take `Bar`; `Foo` → take `Foo`.
        let exported = entry
            .rsplit_once(" as ")
            .map(|(_, name)| name)
            .unwrap_or(entry)
            .trim();
        if !is_valid_identifier(exported) {
            continue;
        }
        if FILTERED_NAMES.iter().any(|n| *n == exported) {
            continue;
        }
        if seen.insert(exported.to_string()) {
            out.push(exported.to_string());
        }
    }
    out
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn is_valid_identifier(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' || c == '$' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

fn find_matching_brace(src: &str, open: usize) -> Option<usize> {
    let bytes = src.as_bytes();
    let mut depth: i32 = 0;
    for (idx, b) in bytes.iter().enumerate().skip(open) {
        match *b {
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(idx);
                }
            }
            _ => {}
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_vite_minified_export_block() {
        let bundle = r#"
const x = 1;
function p() {}
function l() {}
function f() {}
function u() {}
export {
  p as Badge,
  l as Button,
  f as Card,
  u as frameComponent
};
"#;
        let names = extract_named_exports(bundle);
        assert_eq!(names, vec!["Badge", "Button", "Card"]);
    }

    #[test]
    fn extracts_unminified_one_liner() {
        let bundle = "const Button = ()=>null;export { Button };";
        assert_eq!(extract_named_exports(bundle), vec!["Button"]);
    }

    #[test]
    fn ignores_export_word_inside_identifiers() {
        // `exports` and `_export` shouldn't trip the matcher.
        let bundle = "var exports = {}; const _export = 1; export { Foo };";
        assert_eq!(extract_named_exports(bundle), vec!["Foo"]);
    }

    #[test]
    fn last_block_wins_when_multiple_present() {
        let bundle = r#"
export { A };
const B = 1;
export { B };
"#;
        // The consolidated block is the last one, which is what Vite emits.
        assert_eq!(extract_named_exports(bundle), vec!["B"]);
    }

    #[test]
    fn handles_default_alias() {
        let bundle = "export { default as Foo, Bar };";
        assert_eq!(extract_named_exports(bundle), vec!["Foo", "Bar"]);
    }

    #[test]
    fn filters_default_and_frame_component() {
        let bundle = "export { default, frameComponent, Button };";
        assert_eq!(extract_named_exports(bundle), vec!["Button"]);
    }

    #[test]
    fn dedupes_repeats() {
        let bundle = "export { Button };\nexport { Button };";
        // Last block wins; even within one block dedupe is on.
        let result = extract_named_exports(bundle);
        assert_eq!(result, vec!["Button"]);
    }

    #[test]
    fn returns_empty_for_no_exports() {
        let bundle = "const x = 1;";
        assert!(extract_named_exports(bundle).is_empty());
    }

}
