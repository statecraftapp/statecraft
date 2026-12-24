//! Live design-system support — registry I/O, CLI init flow,
//! and the daemon's continuous build-and-publish loop.
//!
//! Module map:
//!   - `sidecar`           — reads the old per-repo `.statecraft/live.json` once
//!   - `registry`          — per-machine `<state-dir>/live-sources.json`
//!   - `init`              — `init_live()` action backing `live register`

pub mod build_loop;
pub mod export_shape;
pub mod init;
pub mod js_lex;
pub mod manage;
pub mod manifest;
pub mod build_echo;
pub mod manual_trigger;
pub mod registry;
pub mod row_schema_check;
pub mod scope_detect;
pub mod sidecar;

/// Whether a manifest declares a live source, in any YAML style.
pub fn yaml_is_live_source(yaml: &str) -> bool {
    yaml_source_kind(yaml) == "live"
}

/// The kind of source a manifest declares: `"live" | "npm" | "css" | "none" |
/// "host" | "unknown"`. The rule is the one `src/adapters/yamlSchema.ts`
/// (`SourceInputZ`) applies: exactly 1 of `live: true`, `none: true`,
/// `css: true`, `npm: <pkg>` or `host: <name>`. Anything else, including
/// `kind: live`, is `"unknown"`. `backend/lib/liveSource.ts` follows the same
/// rules.
pub fn yaml_source_kind(yaml: &str) -> &'static str {
    source_block(yaml).map_or("unknown", |source| source_kind(&source))
}

/// [`yaml_source_kind`] for a `source:` value that is already parsed.
pub fn source_kind(source: &serde_yaml::Value) -> &'static str {
    let Some(map) = source.as_mapping() else {
        return "unknown";
    };
    let get = |k: &str| map.get(serde_yaml::Value::String(k.to_string()));
    let flag = |k: &str| get(k).and_then(|v| v.as_bool()) == Some(true);
    let named = |k: &str| get(k).and_then(|v| v.as_str()).is_some_and(|v| !v.trim().is_empty());
    let kinds = [
        ("live", flag("live")),
        ("none", flag("none")),
        ("css", flag("css")),
        ("npm", named("npm")),
        ("host", named("host")),
    ];
    let mut set = kinds.iter().filter(|(_, on)| *on);
    match (set.next(), set.next()) {
        (Some((kind, _)), None) => kind,
        _ => "unknown",
    }
}

/// The value of the top-level `source:` key. When the whole file is not valid
/// YAML, only the `source:` block is read, so a mistake elsewhere in the file
/// does not change the answer.
fn source_block(yaml: &str) -> Option<serde_yaml::Value> {
    let yaml = yaml.strip_prefix('\u{feff}').unwrap_or(yaml);
    if let Ok(doc) = serde_yaml::from_str::<serde_yaml::Value>(yaml) {
        return doc.get("source").cloned();
    }
    // The block ends at the next line that starts at column 0 and is not a
    // comment or a flow collection's closing bracket.
    let ends_block = |line: &str| line.starts_with(|c: char| !c.is_whitespace() && !matches!(c, '#' | ']' | '}'));
    let is_source = |line: &str| {
        line.strip_prefix("source")
            .is_some_and(|rest| rest.trim_start().starts_with(':'))
    };
    let mut lines = yaml.lines().skip_while(|line| !is_source(line));
    let mut block = vec![lines.next()?];
    block.extend(lines.take_while(|line| !ends_block(line)));
    let parsed: serde_yaml::Value = serde_yaml::from_str(&block.join("\n")).ok()?;
    parsed.get("source").cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_live_in_every_yaml_style() {
        for source in [
            "source:\n  live: true",
            "source: { live: true }",
            "source: {live: true} # built from this repository",
            "source: {\n  live: true\n}",
            "source:\n  { live: true }",
            "source:\n  live: true # built from this repository",
            "source:\n  \"live\": true",
            "source:\r\n  live: true\r",
            "source:\n  live: true\n  deps: { react: \"^18\" }",
        ] {
            assert!(yaml_is_live_source(&format!("name: Acme\n{source}\nscope: []\n")), "{source}");
        }
    }

    #[test]
    fn the_start_and_end_of_the_file_do_not_change_the_answer() {
        assert!(yaml_is_live_source("\u{feff}source: { live: true }\nscope: []\n"));
        assert!(yaml_is_live_source("---\nsource:\n  live: true\n---\n"));
        assert!(yaml_is_live_source("---\nsource:\n  live: true\n...\n"));
        assert!(yaml_is_live_source("\"name\": Acme\n\"source\": { live: true }\n"));
    }

    #[test]
    fn other_sources_are_not_live() {
        for source in [
            "source: { none: true }",
            "source: { live: false }",
            "source:\n  npm: foo",
            "source:",
            "source: live",
            "source: { live: true",
            "source:\n  kind: live",
            "source: { kind: live }",
            "source: { live: true, npm: foo }",
            "source:\n  url: https://example.com/bundle.js",
        ] {
            assert!(!yaml_is_live_source(&format!("name: Acme\n{source}\nfeatures:\n  live: true\n")), "{source}");
        }
        assert!(!yaml_is_live_source("name: Acme\nfeatures: { live: true }\n"));
        assert!(!yaml_is_live_source("name: Acme\nfeatures:\n  source: { live: true }\n"));
        assert!(!yaml_is_live_source(""));
    }

    #[test]
    fn a_mistake_elsewhere_does_not_change_the_answer() {
        assert!(yaml_is_live_source("name: [Acme\nsource: { live: true }\nscope: [\n"));
        assert!(yaml_is_live_source("name: [Acme\nsource:\n  live: true\n_x: [\n"));
        assert!(yaml_is_live_source("name: [Acme\nsource:\n  live: true\n\"scope\": [\n"));
        assert!(yaml_is_live_source("name: [Acme\nsource:\n  live: true\n# a comment\n  # another\nscope: [\n"));
    }

    #[test]
    fn source_kinds() {
        assert_eq!(yaml_source_kind("name: Acme\nsource:\n  live: true\n"), "live");
        assert_eq!(yaml_source_kind("name: Acme\nsource:\n  npm: react-aria\n  version: 3\n"), "npm");
        assert_eq!(yaml_source_kind("name: Acme\nsource:\n  css: true\n"), "css");
        assert_eq!(yaml_source_kind("name: Acme\nsource:\n  none: true\n"), "none");
        assert_eq!(yaml_source_kind("name: Acme\nsource:\n  host: shadcn\n"), "host");
        assert_eq!(yaml_source_kind("name: Acme\nsource:\n  kind: npm\n"), "unknown");
        assert_eq!(yaml_source_kind("name: Acme\nsource: { npm: \"\" }\n"), "unknown");
        assert_eq!(yaml_source_kind("name: Acme\nscope: []\n"), "unknown");
        assert_eq!(yaml_source_kind(""), "unknown");
    }
}
