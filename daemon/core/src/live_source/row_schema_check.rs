//! Validate the YAML a build is about to put on the design-system row against
//! the schema the canvas enforces (issue #283).
//!
//! The daemon reads `statecraft.yaml` through its own serde structs, which are
//! a partial view: `ComponentRaw` reads `snippet` and nothing else, and
//! `components` sits in `SERVER_OWNED_KEYS`, so the unknown-key warning pass
//! deliberately says nothing about anything nested under it. The editor reads
//! the same document through `DesignSystemYamlZ` in
//! `src/adapters/yamlSchema.ts`, and that one is the authority at render time.
//!
//! Where the two disagreed, nothing reported it. A `components[].props` entry
//! written as `type: enum`, or with `options:` as bare strings, built green,
//! published, and reported `Status: **OK**` — and then the canvas refused the
//! whole document and fell back to the placeholder adapter, so every frame in
//! the workspace was blank with "Design system YAML invalid" repeated once per
//! state. It cost two brownfield imports a full build-and-screenshot round trip
//! on the same day.
//!
//! The schema was already written and the daemon was already shipping it: the
//! `validator` embedded bundle is built from `yamlSchema.ts`. It just was not
//! on this path. Its only callers validate the mirrored
//! `_design-systems/<slug>.yaml` that the sync folder exposes for editing; a
//! repo's own `statecraft.yaml` never went through it.
//!
//! So this is a missing call rather than a new check, and it deliberately
//! validates the exact bytes that land on the row, and therefore the exact
//! document the canvas will parse. That is `check_row_yaml`, and the caller
//! decides what those bytes are: the daemon build loop mirrors
//! `strip_ci_only_blocks(manifest.yaml)`, while `statecraft publish` uploads
//! `--yaml-for-row` when it is set. Validating the manifest in that second
//! case would miss the flow this issue is about — `--yaml-for-row` is the
//! DS-import worker's finalize path, the one path that authors
//! `components[].props` at all.

use crate::live_source::manifest::Manifest;
use crate::validator::{self, Outcome, ValidateOptions};

/// A schema failure, phrased for whichever caller reports it.
pub struct RowSchemaFailure {
    pub summary: String,
}

/// What the caller should do about the result.
pub enum RowSchemaVerdict {
    /// The row YAML parses under the canvas's schema. `warnings` carries
    /// anything the validator noticed that does not make the document invalid
    /// — a self-referential `tokens:` entry, today (issue #301).
    Ok { warnings: Vec<crate::importer::BuildWarning> },
    /// It does not. The build must fail: a green publish is the defect here,
    /// and per the `defines:` precedent (issue #258) a key we recognise,
    /// written in a shape the canvas refuses, cannot be a warning.
    Invalid(RowSchemaFailure),
    /// The check could not run — Node missing, spawn failure, timeout. Never a
    /// build failure: a check that cannot run has said nothing about the
    /// manifest. It warns instead, because an unreported no-op is the whole of
    /// what issue #275 cost.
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

    /// A validator warning has to reach the build's warning channel, or the
    /// whole point of #301 is lost: the entry is dropped either way, and the
    /// only thing that tells anyone is this.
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

    /// The check must be silent on every manifest we know builds (issue #283).
    ///
    /// This is the calibration that decides whether the check is shippable at
    /// all: it hard-fails a build, so one false positive stops a design system
    /// that works today. Run against the sweep corpus — the same 30-odd real
    /// manifests `real_manifests_have_no_misplaced_keys` uses — rather than
    /// against a fixture written to pass.
    ///
    /// Note what it validates: `strip_ci_only_blocks` output, not the file.
    /// The two are different documents and only the stripped one reaches the
    /// canvas, so validating the file instead would fail on every `build:`
    /// block in the corpus.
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
                // Node absent on this machine. Reporting that as a corpus
                // failure would be a lie about the manifests.
                Outcome::InfraError { .. } => return,
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
        assert!(
            checked >= 20,
            "expected the sweep corpus, got {checked} manifests"
        );
    }

    /// And it must fire on the shapes that produced the issue. Without this
    /// the corpus test above passes just as well with the check deleted.
    ///
    /// All three are drawn from the two brownfield imports that hit it:
    /// `type: enum` (not a prop type), `options:` as bare strings rather than
    /// `{label, value}` objects, and a `default:` key — of which only the
    /// first two actually blank the canvas, since Zod drops the unknown third
    /// in silence. That asymmetry is the reason this cost a build-and-
    /// screenshot round trip to find.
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
