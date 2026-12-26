//! Validate the exact YAML bytes destined for a design-system row against the
//! canvas's `DesignSystemYamlZ` schema (`src/adapters/yamlSchema.ts`) via the
//! embedded `validator` bundle.
//!
//! The daemon's own serde structs only partially inspect `statecraft.yaml`
//! (e.g. `components` is server-owned), so invalid `components[].props` would
//! otherwise publish green and blank the canvas. Callers pass the exact bytes
//! that land on the row: `strip_ci_only_blocks(manifest.yaml)` in the build
//! loop, or `--yaml-for-row` in `statecraft publish`.

use crate::live_source::manifest::Manifest;
use crate::validator::{self, Outcome, ValidateOptions};

/// A schema failure, phrased for whichever caller reports it.
pub struct RowSchemaFailure {
    pub summary: String,
}

/// What the caller should do about the result.
pub enum RowSchemaVerdict {
    /// The row YAML parses under the canvas's schema. `warnings` carries
    /// non-fatal validator findings (e.g. self-referential `tokens:` entries).
    Ok { warnings: Vec<crate::importer::BuildWarning> },
    /// The row YAML is invalid under the canvas schema; the build must fail.
    Invalid(RowSchemaFailure),
    /// The check could not run (Node missing, spawn failure, timeout). Never
    /// fails the build; callers emit a warning instead.
    Unavailable { reason: String },
}

/// Validate the stripped row YAML for `manifest`. Convenience for callers
/// whose row body is exactly that — the daemon's build loop.
pub async fn check_row_schema(manifest: &Manifest) -> RowSchemaVerdict {
    check_row_yaml(&super::manifest::strip_ci_only_blocks(&manifest.yaml)).await
}

/// Validate the bytes that will land on the design-system row.
///
/// `skip_bundle_fetch` is set: this runs before the bundle exists, and the
/// question being asked is about document shape, not about a published
/// artifact. It also keeps the build loop off the network.
pub async fn check_row_yaml(row_yaml: &str) -> RowSchemaVerdict {
    match validator::validate(row_yaml, ValidateOptions {
        skip_bundle_fetch: true,
    })
    .await
    {
        Outcome::Ok(result) if result.ok => RowSchemaVerdict::Ok {
            warnings: result.warnings.iter().map(validator_warning).collect(),
        },
        Outcome::Ok(result) => RowSchemaVerdict::Invalid(RowSchemaFailure {
            summary: result.human_summary(),
        }),
        Outcome::InfraError { reason } => RowSchemaVerdict::Unavailable { reason },
    }
}

/// Carry a validator warning into the build's own warning channel, so it
/// reaches `_status.md` and the publish status JSON like every other one.
///
/// One code for all of them rather than a code per validator rule: the
/// validator owns the taxonomy, and mirroring it here would be a second list to
/// keep in step with a schema in another language.
fn validator_warning(e: &crate::backend_client::DesignSystemStatusError) -> crate::importer::BuildWarning {
    let hint = match (&e.hint_title, &e.hint_suggestion) {
        (Some(t), Some(sug)) => format!(" {t} {sug}"),
        (Some(t), None) => format!(" {t}"),
        (None, Some(sug)) => format!(" {sug}"),
        (None, None) => String::new(),
    };
    crate::importer::BuildWarning::new("design_system_yaml_warning", format!("{}{hint}", e.message))
}

/// The warning emitted when the check could not run.
pub fn unavailable_warning(reason: &str) -> crate::importer::BuildWarning {
    crate::importer::BuildWarning::new(
        "row_schema_check_skipped",
        format!(
            "Could not check this manifest against the schema the canvas enforces: {reason}. \
             The build is unaffected, but a bad `components[].props` entry (for example \
             `type: enum`, or `options:` as bare strings rather than `{{label, value}}` \
             objects) would publish green and then blank every frame in the workspace."
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Validator warnings must reach the build's warning channel.
    #[test]
    fn a_validator_warning_becomes_a_build_warning() {
        let w = validator_warning(&crate::backend_client::DesignSystemStatusError {
            command: None,
            path: "tokens.colors.stuck-red".to_string(),
            message: "reads itself".to_string(),
            hint_title: Some("A token that passes itself through deletes itself.".to_string()),
            hint_suggestion: Some("Delete the entry.".to_string()),
        });
        assert_eq!(w.code, "design_system_yaml_warning");
        assert!(w.message.contains("reads itself"), "{}", w.message);
        assert!(w.message.contains("Delete the entry."), "{}", w.message);
    }

    /// Every known-good manifest in the corpus must pass after
    /// `strip_ci_only_blocks` (raw manifests contain `build:` blocks that never
    /// reach the canvas).
    #[tokio::test]
    async fn real_manifests_pass_the_row_schema() {
        let corpus = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/manifest_corpus");
        let Ok(entries) = std::fs::read_dir(&corpus) else {
            return; // fixtures not vendored in this checkout
        };
        let mut checked = 0;
        let mut failures: Vec<String> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("yaml") {
                continue;
            }
            let yaml = std::fs::read_to_string(&path).unwrap();
            let row_yaml = crate::live_source::manifest::strip_ci_only_blocks(&yaml);
            match validator::validate(
                &row_yaml,
                ValidateOptions {
                    skip_bundle_fetch: true,
                },
            )
            .await
            {
                Outcome::Ok(result) if result.ok => checked += 1,
                Outcome::Ok(result) => {
                    failures.push(format!("{}: {}", path.display(), result.human_summary()));
                }
                // Node absent on this machine.
                Outcome::InfraError { .. } => return,
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
        assert!(
            checked >= 20,
            "expected the sweep corpus, got {checked} manifests"
        );
    }

    /// Invalid prop types (`type: enum`) and bare-string `options:` must be
    /// refused with their offending paths named.
    #[tokio::test]
    async fn a_bad_prop_schema_is_refused() {
        let yaml = r#"
name: Demo
kind: live
scope:
  - Button
components:
  - name: Button
    label: Button
    tagName: Button
    category: Actions
    snippet: <Button>Click</Button>
    props:
      - name: size
        type: enum
        label: Size
        options:
          - sm
          - lg
        default: sm
"#;
        let outcome = validator::validate(
            yaml,
            ValidateOptions {
                skip_bundle_fetch: true,
            },
        )
        .await;
        let result = match outcome {
            Outcome::Ok(r) => r,
            Outcome::InfraError { .. } => return, // no node on this machine
        };
        assert!(!result.ok, "expected a refusal, got {result:?}");
        let paths: Vec<&str> = result.errors.iter().map(|e| e.path.as_str()).collect();
        assert!(
            paths.contains(&"components.0.props.0.type"),
            "the offending path must be named, got {paths:?}"
        );
        assert!(
            paths.iter().any(|p| p.starts_with("components.0.props.0.options")),
            "bare-string options must be named too, got {paths:?}"
        );
    }
}
