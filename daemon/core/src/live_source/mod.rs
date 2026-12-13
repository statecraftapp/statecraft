//! `kind: live` design-system support — registry I/O, CLI init flow,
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

/// Quick check that a YAML body declares `source.kind === 'live'`. Mirrors
/// the same line-scan helper in `convex/designSystems.ts` so Rust- and
/// server-side reasoning agree on what counts as a live source.
///
/// Recognises four spellings during the rename transition window:
///   - `source.kind: live` (canonical parsed form)
///   - `source.live: true` (canonical shorthand)
///   - `source.kind: local` (legacy parsed form)
///   - `source.local: true` (legacy shorthand)
/// Scoped to the `source:` block so a stray `local: true` / `live: true`
/// elsewhere in the YAML can't trick the check. Legacy spellings are dropped
/// in the hard-cutover follow-up PR.
pub fn yaml_is_live_source(yaml: &str) -> bool {
    let mut in_source = false;
    for line in yaml.lines() {
        // Top-level YAML keys start at column 0 with an ASCII letter.
        if line
            .chars()
            .next()
            .map(|c| c.is_ascii_alphabetic())
            .unwrap_or(false)
        {
            if line.trim_start().starts_with("source:")
                || line.trim_start().starts_with("source :")
            {
                in_source = true;
                continue;
            }
            if in_source {
                return false; // exited source block without a match
            }
            continue;
        }
        if !in_source {
            continue;
        }
        let trimmed = line.trim_start();
        if trimmed.starts_with("kind:") || trimmed.starts_with("kind :") {
            let value = trimmed
                .splitn(2, ':')
                .nth(1)
                .map(str::trim)
                .unwrap_or("");
            if value == "live" {
                return true;
            }
        }
        if trimmed.starts_with("live:") || trimmed.starts_with("live :") {
            let value = trimmed
                .splitn(2, ':')
                .nth(1)
                .map(str::trim)
                .unwrap_or("");
            if value == "true" {
                return true;
            }
        }
    }
    false
}

/// Parse `source.kind` out of a YAML body and return a stable kind token:
/// `"live" | "npm" | "css" | "none" | "host" | "unknown"`. Mirrors the same
/// line-scan style as [`yaml_is_live_source`] (no full YAML parse, because the
/// `serde_yaml` dep isn't pulled into this crate) and recognises both the
/// canonical `source.kind: <name>` form and the boolean / value shorthands
/// (`source.live: true`, `source.npm: <pkg>`,
/// `source.css: true`, `source.none: true`, `source.host: <name>`). Returns
/// `"unknown"` when the YAML doesn't parse or no recognised key was found
/// inside the `source:` block — callers should render that as a neutral
/// badge rather than guessing.
pub fn yaml_source_kind(yaml: &str) -> &'static str {
    let mut in_source = false;
    for line in yaml.lines() {
        if line
            .chars()
            .next()
            .map(|c| c.is_ascii_alphabetic())
            .unwrap_or(false)
        {
            if line.trim_start().starts_with("source:")
                || line.trim_start().starts_with("source :")
            {
                in_source = true;
                continue;
            }
            if in_source {
                return "unknown";
            }
            continue;
        }
        if !in_source {
            continue;
        }
        let trimmed = line.trim_start();
        if trimmed.starts_with("kind:") || trimmed.starts_with("kind :") {
            let value = trimmed.splitn(2, ':').nth(1).map(str::trim).unwrap_or("");
            match value {
                "live" => return "live",
                "npm" => return "npm",
                "css" => return "css",
                "none" => return "none",
                "host" => return "host",
                _ => {}
            }
        }
        if (trimmed.starts_with("live:") || trimmed.starts_with("live :"))
            && trimmed.splitn(2, ':').nth(1).map(str::trim) == Some("true")
        {
            return "live";
        }
        if (trimmed.starts_with("none:") || trimmed.starts_with("none :"))
            && trimmed.splitn(2, ':').nth(1).map(str::trim) == Some("true")
        {
            return "none";
        }
        if (trimmed.starts_with("css:") || trimmed.starts_with("css :"))
            && trimmed.splitn(2, ':').nth(1).map(str::trim) == Some("true")
        {
            return "css";
        }
        if trimmed.starts_with("npm:") || trimmed.starts_with("npm :") {
            return "npm";
        }
        if trimmed.starts_with("host:") || trimmed.starts_with("host :") {
            return "host";
        }
    }
    "unknown"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_kind_live() {
        assert!(yaml_is_live_source(
            "name: Acme\nsource:\n  kind: live\nscope: []\n"
        ));
    }

    #[test]
    fn detects_live_shorthand() {
        assert!(yaml_is_live_source(
            "name: Acme\nsource:\n  live: true\nscope: []\n"
        ));
    }

    #[test]
    fn rejects_other_kinds() {
        assert!(!yaml_is_live_source(
            "name: Acme\nsource:\n  npm: react-aria\n  version: 3.0.0\n"
        ));
        assert!(!yaml_is_live_source(
            "name: Acme\nsource:\n  url: https://example.com/bundle.js\n"
        ));
        assert!(!yaml_is_live_source(
            "name: Acme\nsource:\n  none: true\n"
        ));
    }

    #[test]
    fn ignores_live_outside_source_block() {
        // A `live: true` in some other YAML field shouldn't match.
        assert!(!yaml_is_live_source(
            "name: Acme\nsource:\n  npm: foo\n  version: 1.0.0\nfeatures:\n  live: true\n"
        ));
    }

    #[test]
    fn yaml_source_kind_canonical_forms() {
        assert_eq!(
            yaml_source_kind("name: Acme\nsource:\n  kind: live\n"),
            "live"
        );
        assert_eq!(
            yaml_source_kind("name: Acme\nsource:\n  kind: npm\n"),
            "npm"
        );
        assert_eq!(
            yaml_source_kind("name: Acme\nsource:\n  kind: css\n"),
            "css"
        );
        assert_eq!(
            yaml_source_kind("name: Acme\nsource:\n  kind: none\n"),
            "none"
        );
        assert_eq!(
            yaml_source_kind("name: Acme\nsource:\n  kind: host\n"),
            "host"
        );
    }

    #[test]
    fn yaml_source_kind_shorthand_forms() {
        assert_eq!(
            yaml_source_kind("name: Acme\nsource:\n  live: true\n"),
            "live"
        );
        assert_eq!(
            yaml_source_kind("name: Acme\nsource:\n  npm: react-aria\n  version: 3\n"),
            "npm"
        );
        assert_eq!(
            yaml_source_kind("name: Acme\nsource:\n  css: true\n"),
            "css"
        );
        assert_eq!(
            yaml_source_kind("name: Acme\nsource:\n  none: true\n"),
            "none"
        );
        assert_eq!(
            yaml_source_kind("name: Acme\nsource:\n  host: shadcn\n"),
            "host"
        );
    }

    #[test]
    fn yaml_source_kind_returns_unknown_when_no_source_block() {
        assert_eq!(yaml_source_kind("name: Acme\nscope: []\n"), "unknown");
        assert_eq!(yaml_source_kind(""), "unknown");
    }
}
