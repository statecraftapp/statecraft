//! Does an inline manifest source block export a `default`?
//!
//! Three of the modules we synthesise from `statecraft.yaml` are consumed by
//! the generated bundle barrel through their default export
//! (`synthesise_local_entry` in `importer/bundler.rs`):
//!
//! ```text
//! export { default as installFrame } from './import-frame-install.ts';
//! export { default as frameComponent } from './import-frame.tsx';
//! import statecraftExtraPlugins from './statecraft.plugins.mjs';
//! ```
//!
//! Writing the obvious `export function installFrame(app)` instead fails with
//! `1 name imported but not exported: default`, several minutes into a build,
//! naming a scratch file the author never wrote (issue #260). The manifest
//! already carries the source, so the shape is decidable before the build
//! starts, and `load_manifest` refuses it there.
//!
//! The scan is lexical rather than a parser. Comments and string/template
//! literals are skipped so `// export default …` and `"export default"` do not
//! count; past that it is a token scan. The walk that finds them lives in
//! [`crate::live_source::js_lex`], shared with `rewrite_relative_specifiers`,
//! which makes the same trade on the same blobs and used to make it wrongly
//! (issue #293). It is calibrated the safe way round: this
//! answers "did we see a default export", and only a no refuses the manifest.
//! A form exotic enough to escape the scan would be a false refusal, so the
//! scan is deliberately generous, covering all four spellings below plus a bare
//! `export` followed by `default` on a later line.

use crate::live_source::js_lex;

/// True when `src` exports something as `default`, in any of the four
/// spellings ESM allows:
///
///   - `export default <expr>` / `export default function …`
///   - `export { foo as default }` (and `export { foo as default } from '…'`)
///   - `export { default } from '…'` — a straight re-export
///   - `export * as default from '…'`
///
/// A `.vue` SFC is never passed here: its default export is implicit and a
/// bare `<template>` block with no `<script>` is a legitimate frame wrapper.
pub fn has_default_export(src: &str) -> bool {
    let code = js_lex::strip_comments_and_literals(src);
    let bytes = code.as_bytes();
    let mut i = 0usize;
    while let Some(rel) = code[i..].find("export") {
        let start = i + rel;
        let after = start + "export".len();
        // Token boundaries: `reexport` / `exports` must not match.
        let before_ok = start == 0 || !is_ident_byte(bytes[start - 1]);
        let after_ok = after >= bytes.len() || !is_ident_byte(bytes[after]);
        i = after;
        if !(before_ok && after_ok) {
            continue;
        }
        // Everything up to the end of this export's clause. `;` and `}` both
        // close one, and a newline does not — `export {\n  foo as default,\n}`
        // is one statement.
        let rest = &code[after..];
        let clause_end = rest
            .find([';', '}'])
            .map(|p| p + 1)
            .unwrap_or(rest.len());
        let clause = &rest[..clause_end];
        if next_word_is(clause, "default") {
            return true; // `export default …`
        }
        if clause.contains("as default") || contains_braced_default(clause) {
            return true; // `export { x as default }`, `export { default } from`
        }
    }
    false
}

/// `export { default } from '…'` — a bare `default` specifier inside an
/// export clause's braces. Kept separate from the `as default` test so that
/// `export { default as Button } from './b.vue'` does not match: that is a
/// named export of someone else's default. An `entrySource` barrel is made of
/// those, and they are not a default export of ours.
fn contains_braced_default(clause: &str) -> bool {
    let Some(open) = clause.find('{') else {
        return false;
    };
    let inner = &clause[open + 1..];
    let inner = inner.split('}').next().unwrap_or(inner);
    inner.split(',').any(|spec| spec.trim() == "default")
}

/// The first identifier-ish word in `s`, compared against `word`.
fn next_word_is(s: &str, word: &str) -> bool {
    let s = s.trim_start();
    let Some(rest) = s.strip_prefix(word) else {
        return false;
    };
    rest.as_bytes().first().map(|b| !is_ident_byte(*b)).unwrap_or(true)
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_every_default_export_spelling() {
        for src in [
            "export default function installFrame(app) {}",
            "export default (app) => app.use(x);",
            "const f = (a) => a;\nexport default f;\n",
            "export default class Foo {}",
            "function f() {}\nexport { f as default };\n",
            "export { default } from './real-hook';",
            "export * as default from './real-hook';",
            "export{default as installFrame}from'./x';export default 1;",
        ] {
            assert!(has_default_export(src), "should accept:\n{src}");
        }
    }

    #[test]
    fn rejects_the_named_export_from_issue_260() {
        // The obvious reading, since the bundle's export is called
        // `installFrame`. It cost a full build to disprove.
        let src = "import type { App } from 'vue';\n\
                   export function installFrame(app: App) { app.use(createPinia()); }\n";
        assert!(!has_default_export(src));
    }

    #[test]
    fn a_named_reexport_of_someone_elses_default_is_not_a_default_export() {
        // This is what an `entrySource` barrel is made of. It exports
        // `Button` rather than `default`, so if it ever reached this check it
        // would have to fail it.
        let src = "export { default as Button } from 'primevue/button';\n\
                   export { default as Card } from 'primevue/card';\n";
        assert!(!has_default_export(src));
    }

    #[test]
    fn comments_and_strings_do_not_count() {
        for src in [
            "// export default (app) => {};\nexport function installFrame() {}\n",
            "/* export default x */\nexport const plugins = [];\n",
            "const doc = 'export default (app) => {}';\nexport function f() {}\n",
            "const doc = `export default ${x}`;\nexport function f() {}\n",
        ] {
            assert!(!has_default_export(src), "should reject:\n{src}");
        }
    }

    #[test]
    fn word_boundaries_are_respected() {
        assert!(!has_default_export("const exports = { default: 1 };\n"));
        assert!(!has_default_export("const reexported = defaults;\n"));
        // `exportDefault` is one identifier, not two tokens.
        assert!(!has_default_export("const exportDefault = 1;\n"));
    }

    #[test]
    fn a_multiline_export_clause_is_one_statement() {
        let src = "function hook() {}\nexport {\n  hook as default,\n};\n";
        assert!(has_default_export(src));
    }

    #[test]
    fn a_default_after_other_exports_still_counts() {
        let src = "export const a = 1;\nexport const b = 2;\nexport default () => {};\n";
        assert!(has_default_export(src));
    }
}
