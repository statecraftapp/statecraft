//! Lexical check for whether an inline `statecraft.yaml` source block has a `default` export.
//!
//! The generated bundle barrel (`synthesise_local_entry` in `importer/bundler.rs`)
//! imports `installFrame`, `frameComponent`, and `statecraftExtraPlugins` as default
//! exports, so `load_manifest` validates this up front before starting a build.
//!
//! Uses [`crate::live_source::js_lex`] to strip comments and string/template literals
//! before scanning tokens. Deliberately generous to avoid false refusals.

use crate::live_source::js_lex;

/// True when `src` exports `default` in any ESM spelling:
/// `export default ...`, `export { x as default }`, `export { default } from '...'`,
/// or `export * as default from '...'`.
///
/// `.vue` SFCs are never passed here: their default export is implicit.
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
