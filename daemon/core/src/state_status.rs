//! Per-project state-render status orchestration.
//!
//! The pieces this module ties together:
//!   - `state_validator` — the Node-bundle Babel parser + identifier check
//!   - `agent_docs::state_status_md` — the markdown renderer
//!   - on-disk state files (`<project>/states/<slug>.jsx`) and DS YAMLs
//!     (`<workspace>/_design-systems/<slug>.yaml`)
//!
//! Layer 1 of the agent-feedback loop. The flow is:
//!   1. Daemon writes Y.Doc → disk (`serializer::write_ydoc_to_folder`).
//!   2. SyncEngine debounces and calls `validate_and_write_status_file`.
//!   3. We read every `states/*.jsx`, read every sibling
//!      `../_design-systems/*.yaml` for the union scope, run the validator
//!      on each state, and rewrite `<project>/_status.md`.
//!
//! Scope sourcing is intentionally over-permissive: we union the `scope:`
//! arrays of every DS YAML in the workspace rather than resolving the
//! project's specific design system. A false negative ("warning silenced
//! because Component X is in some other DS") costs less than a false
//! positive in the agent's feedback loop. Layer 2 plus a per-project DS
//! lookup can refine this later.

use std::collections::HashMap;
use std::path::Path;
use std::time::SystemTime;

use anyhow::{Context, Result};
use serde::Deserialize;

use crate::agent_docs::{
    state_status_md, write_if_changed, RuntimeStatus, StateStatusItem, StaticStatus,
};
use crate::convex_client::{
    StateRenderParseErrorPayload, StateRenderRuntimeError, StateRenderStatusRow,
};
use crate::state_validator::{
    validate_state, ErrorClass, Framework, Outcome, StateError, StateValidateInput,
};

/// Aggregated scope drawn from every DS YAML in a workspace.
/// Empty vectors mean "no DS or no scope"; the validator reads that as
/// "skip the unresolved-identifier check entirely" (parse-only).
#[derive(Debug, Clone, Default)]
pub struct DesignSystemScope {
    pub scope: Vec<String>,
    pub namespaces: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct YamlDsRoot {
    #[serde(default)]
    scope: Vec<String>,
    #[serde(default, rename = "scopeNamespace")]
    scope_namespace: Option<String>,
    #[serde(default, rename = "additionalModules")]
    additional_modules: Vec<YamlAdditionalModule>,
}

#[derive(Debug, Deserialize)]
struct YamlAdditionalModule {
    #[serde(default)]
    scope: Vec<String>,
    #[serde(default, rename = "scopeNamespace")]
    scope_namespace: Option<String>,
}

/// Read every `*.yaml` in `<workspace>/_design-systems/` and union their
/// scopes. Files that fail to parse are skipped (logged via tracing) so
/// one broken YAML doesn't blank the whole scope.
pub fn read_workspace_scope(workspace_dir: &Path) -> DesignSystemScope {
    let ds_dir = workspace_dir.join("_design-systems");
    let mut scope = Vec::<String>::new();
    let mut namespaces = Vec::<String>::new();
    let read = match std::fs::read_dir(&ds_dir) {
        Ok(rd) => rd,
        Err(_) => {
            return DesignSystemScope::default();
        }
    };
    for entry in read.flatten() {
        let path = entry.path();
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else { continue };
        if !ext.eq_ignore_ascii_case("yaml") && !ext.eq_ignore_ascii_case("yml") {
            continue;
        }
        let body = match std::fs::read_to_string(&path) {
            Ok(s) => s,
            Err(err) => {
                tracing::debug!(
                    "[state-status] skip unreadable DS yaml {}: {err}",
                    path.display()
                );
                continue;
            }
        };
        match serde_yaml::from_str::<YamlDsRoot>(&body) {
            Ok(parsed) => {
                for s in parsed.scope {
                    if !s.is_empty() {
                        scope.push(s);
                    }
                }
                if let Some(ns) = parsed.scope_namespace {
                    if !ns.is_empty() {
                        namespaces.push(ns);
                    }
                }
                for m in parsed.additional_modules {
                    for s in m.scope {
                        if !s.is_empty() {
                            scope.push(s);
                        }
                    }
                    if let Some(ns) = m.scope_namespace {
                        if !ns.is_empty() {
                            namespaces.push(ns);
                        }
                    }
                }
            }
            Err(err) => {
                tracing::debug!(
                    "[state-status] skip unparseable DS yaml {}: {err}",
                    path.display()
                );
            }
        }
    }
    scope.sort();
    scope.dedup();
    namespaces.sort();
    namespaces.dedup();
    DesignSystemScope { scope, namespaces }
}

#[derive(Debug, Deserialize)]
struct StateOrderEntry {
    #[serde(default)]
    slug: String,
    #[serde(default)]
    name: String,
    /// Stable Convex `stateId` (UUID) for the row. Surfaced through
    /// `StateOnDisk.state_id` so the per-state Convex parse-error
    /// reporter can target the correct `stateRenderStatus` row.
    #[serde(default)]
    id: String,
}

/// Snapshot of a state's on-disk content + metadata, ready for the validator.
/// Public because `project check` reads the same files for the render check
/// (issue #285) — the two layers ask different questions about one source.
#[derive(Debug, Clone)]
pub struct StateOnDisk {
    pub slug: String,
    pub state_id: String,
    pub display_name: String,
    pub code: String,
}

/// Per-state validation result returned from
/// [`validate_and_write_status_file`]. The sync engine forwards each
/// entry to Convex via `stateRenderStatus:reportParse` so the CLI's
/// `project status --wait` can observe daemon-side parse errors
/// without polling `_status.md`. `state_id` is empty for states whose
/// `_order.json` entry predated the id field — those are skipped by
/// the forwarder.
#[derive(Debug, Clone)]
pub struct StateValidationResult {
    pub state_id: String,
    pub slug: String,
    pub parse_error: Option<StateRenderParseErrorPayload>,
}

/// Read the project's framework string from `project.json`. Defaults to
/// "react" when the file is missing or doesn't carry a `framework` field
/// (covers projects synced before Vue support shipped). The caller picks
/// file extension + validation strategy from this string.
pub fn read_project_framework(project_folder: &Path) -> String {
    #[derive(Deserialize)]
    struct Meta {
        #[serde(default)]
        framework: Option<String>,
    }
    let path = project_folder.join("project.json");
    let raw = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(_) => return "react".to_string(),
    };
    let meta: Meta = match serde_json::from_str(&raw) {
        Ok(m) => m,
        Err(_) => return "react".to_string(),
    };
    meta.framework.unwrap_or_else(|| "react".to_string())
}

pub fn read_states_on_disk(project_folder: &Path, source_ext: &str) -> Result<Vec<StateOnDisk>> {
    let states_dir = project_folder.join("states");
    let order_path = states_dir.join("_order.json");

    // Without _order.json we'd lose the project's intended state order and
    // names. Falling back to filesystem read order would also include
    // generated files like `_order.json` itself; safer to bail.
    let order_raw = match std::fs::read_to_string(&order_path) {
        Ok(s) => s,
        Err(_) => return Ok(vec![]),
    };
    let entries: Vec<StateOrderEntry> = serde_json::from_str(&order_raw)
        .with_context(|| format!("parsing {}", order_path.display()))?;

    let mut out = Vec::with_capacity(entries.len());
    for e in entries {
        if e.slug.is_empty() {
            continue;
        }
        // Try the project's framework extension first, fall back to the
        // other so a stale file from before a framework migration still
        // shows up in the status report.
        let primary = states_dir.join(format!("{}.{}", e.slug, source_ext));
        let fallback_ext = if source_ext == "vue" { "jsx" } else { "vue" };
        let fallback = states_dir.join(format!("{}.{}", e.slug, fallback_ext));
        let path = if primary.exists() { primary } else { fallback };
        let code = match std::fs::read_to_string(&path) {
            Ok(s) => s,
            Err(err) => {
                tracing::debug!(
                    "[state-status] state file missing {}: {err}",
                    path.display()
                );
                continue;
            }
        };
        let display_name = if e.name.is_empty() { e.slug.clone() } else { e.name };
        out.push(StateOnDisk {
            slug: e.slug,
            state_id: e.id,
            display_name,
            code,
        });
    }
    Ok(out)
}

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

/// Snapshot of the canvas-side render-status info the daemon last fetched
/// from Convex. Cached on the SyncEngine so disk-only triggers (no fresh
/// poll) still reflect the most recent runtime info instead of clearing it
/// out.
#[derive(Debug, Default, Clone)]
pub struct RuntimeStatusSnapshot {
    pub rows: Vec<StateRenderStatusRow>,
    pub has_fresh_presence: bool,
    /// Wall-clock time (ms since epoch) when this snapshot was fetched.
    /// Used to compute per-row `age_seconds` shown to agents.
    pub fetched_at_ms: f64,
}

/// Convex's runtime row maps to a public-facing [`StateError`] so the
/// renderer can treat it uniformly with static errors.
fn runtime_error_to_state_error(err: &StateRenderRuntimeError) -> StateError {
    StateError {
        class: ErrorClass::Runtime,
        // Runtime errors don't carry source-line info today (react-live's
        // exception messages don't preserve user-code locations after
        // Babel transform). Render as "0:0" → the renderer will surface
        // it without a line pointer.
        line: 0,
        column: 0,
        message: err.message.clone(),
        identifier: err.offending_component.clone(),
        hint_title: err.hint_title.clone(),
        hint_suggestion: err.hint_suggestion.clone(),
    }
}

const RUNTIME_STALE_AFTER_MS: f64 = 60_000.0;

fn build_runtime_status(
    state_id: &str,
    snapshot: Option<&RuntimeStatusSnapshot>,
) -> Option<RuntimeStatus> {
    let Some(snap) = snapshot else { return None };
    // Find the row for this state, if any.
    let row = snap.rows.iter().find(|r| r.state_id == state_id);
    match (row, snap.has_fresh_presence) {
        (Some(r), _) => {
            // The row exists, so surface the runtime error with its age. We mark
            // stale only if the row itself is older than 60s (separate from
            // presence: an old error from a now-closed canvas is still real
            // information).
            let age_ms = (snap.fetched_at_ms - r.reported_at).max(0.0);
            let stale = age_ms > RUNTIME_STALE_AFTER_MS;
            let combined = r.runtime_error.as_ref().map(runtime_error_to_state_error);
            // Parse error from the runtime side overrides if there's no
            // runtime exception (parse fails before render). Layer 1 also
            // catches these so usually the static side reports them; we
            // surface the runtime parse here too in case the client's
            // parser disagrees.
            let final_err = combined.or_else(|| {
                r.parse_error.as_ref().map(|p| StateError {
                    class: ErrorClass::Parse,
                    line: p.line.map(|l| l as u32).unwrap_or(0),
                    column: p.column.map(|c| c as u32).unwrap_or(0),
                    message: p.message.clone(),
                    identifier: None,
                    hint_title: None,
                    hint_suggestion: None,
                })
            });
            Some(RuntimeStatus {
                error: final_err,
                age_seconds: (age_ms / 1000.0) as u64,
                stale,
            })
        }
        (None, true) => {
            // No row + fresh presence = canvas is open and reporting clean.
            Some(RuntimeStatus {
                error: None,
                age_seconds: 0,
                stale: false,
            })
        }
        (None, false) => {
            // No row + stale presence = no canvas to consult. Renderer will
            // emit "no runtime report from a canvas" footer.
            None
        }
    }
}

/// Run the static validator over every state on disk for this project,
/// merge in any runtime info from Convex (via `runtime`), and return the text
/// for `<project>/_status.md`. A project with no states has no text.
///
/// `runtime: None` means "no Convex poll has happened yet", and the renderer
/// emits the no-canvas-report footer for every state. Pass a real snapshot
/// once the poll loop has fetched at least once.
pub async fn validate_for_status_file(
    project_folder: &Path,
    runtime: Option<&RuntimeStatusSnapshot>,
    send_failures: u64,
    notes: &[String],
    hydrated: bool,
) -> Result<(Vec<StateValidationResult>, Option<String>)> {
    // Per-project framework drives the on-disk file extension and which
    // parser Layer 1 uses: Babel for JSX, `@vue/compiler-dom` for a
    // `<template>`. Both frameworks get the full static check; Layer 2
    // runtime errors from the canvas are merged in on top.
    let framework = read_project_framework(project_folder);
    let is_vue = framework == "vue";
    let source_ext = if is_vue { "vue" } else { "jsx" };

    let states = read_states_on_disk(project_folder, source_ext)?;
    if states.is_empty() {
        // Don't blank or write a file for an empty project; the file just
        // won't exist until the project has at least one state.
        return Ok((Vec::new(), None));
    }
    let workspace_dir = project_folder
        .parent()
        .ok_or_else(|| anyhow::anyhow!("project_folder has no parent: {}", project_folder.display()))?;
    let scope = read_workspace_scope(workspace_dir);

    let mut items = Vec::with_capacity(states.len());
    let mut results = Vec::with_capacity(states.len());
    for state in states {
        let framework = if is_vue { Framework::Vue } else { Framework::React };
        // Vue path runs the banned-identifier walker only, because the Vue
        // validator currently skips the unresolved-identifier check
        // (no React-equivalent JSX scope walker). React path runs both
        // the ban check and the unresolved-identifier check.
        let outcome = validate_state(StateValidateInput {
            code: &state.code,
            scope: &scope.scope,
            scope_namespaces: &scope.namespaces,
            framework,
        })
        .await;
        let parse_error_payload = match &outcome {
            Outcome::Ok { errors } => parse_error_payload_from_errors(errors),
            // Infra-error states are noisy and not the user's fault, so
            // don't push them to Convex; they would thrash the row on every
            // missing-Node-binary daemon. Surfaced in _status.md only.
            Outcome::InfraError { .. } => None,
        };
        results.push(StateValidationResult {
            state_id: state.state_id.clone(),
            slug: state.slug.clone(),
            parse_error: parse_error_payload,
        });
        let static_status = match outcome {
            Outcome::Ok { errors } => StaticStatus::Checked {
                errors,
                checked_at_ms: now_ms(),
            },
            Outcome::InfraError { reason } => StaticStatus::InfraError { reason },
        };
        // Layer-2 lookup keys on the Y.Doc state id (what the browser writes
        // via stateRenderStatus:report), not the file slug. The two are
        // different namespaces; see the matching state_id pass-through on
        // line ~389 just above for the daemon-side parse-error writes.
        let runtime_status = build_runtime_status(&state.state_id, runtime);
        items.push(StateStatusItem {
            slug: state.slug,
            display_name: state.display_name,
            static_status,
            runtime_status,
            source_ext,
        });
    }

    // Items already follow _order.json ordering (read_states_on_disk
    // preserves it); no resort needed here.

    let md = state_status_md(&items, send_failures, notes, hydrated, source_ext);
    Ok((results, Some(md)))
}

pub fn write_status_file(project_folder: &Path, text: &str) -> Result<()> {
    write_if_changed(&project_folder.join("_status.md"), text).map(|_| ())
}

/// Compress a vector of `StateError`s into the Convex `parseError`
/// shape: `{ message, line?, column? }`. Picks the first error
/// (matching what the browser-side reporter does). Returns `None`
/// when there are no errors so the caller can pass `parseError: null`
/// to the Convex mutation and clear any prior daemon-written parse
/// error for the same state.
fn parse_error_payload_from_errors(
    errors: &[StateError],
) -> Option<StateRenderParseErrorPayload> {
    let first = errors.first()?;
    Some(StateRenderParseErrorPayload {
        message: first.message.clone(),
        line: Some(first.line as f64),
        column: Some(first.column as f64),
    })
}

/// Build an index from stateId → RuntimeStatusRow for cheap lookup. Public
/// because the SyncEngine and tests both want to slice these without
/// re-walking the vector. (Currently unused outside tests but cheap to
/// expose; kept as a forward-compatible utility.)
#[allow(dead_code)]
pub fn index_runtime_rows(rows: &[StateRenderStatusRow]) -> HashMap<&str, &StateRenderStatusRow> {
    rows.iter().map(|r| (r.state_id.as_str(), r)).collect()
}

#[cfg(test)]
mod tests {
    async fn validate_and_write_status_file(
        folder: &Path,
        runtime: Option<&RuntimeStatusSnapshot>,
        send_failures: u64,
        notes: &[String],
        hydrated: bool,
    ) -> Result<()> {
        let (_, text) =
            validate_for_status_file(folder, runtime, send_failures, notes, hydrated).await?;
        text.map_or(Ok(()), |text| write_status_file(folder, &text))
    }

    use super::*;
    use tempfile::tempdir;

    #[test]
    fn read_workspace_scope_unions_all_yamls() -> Result<()> {
        let dir = tempdir()?;
        let ds_dir = dir.path().join("_design-systems");
        std::fs::create_dir_all(&ds_dir)?;
        std::fs::write(
            ds_dir.join("alpha.yaml"),
            "name: Alpha\nscope:\n  - Button\n  - Card\n",
        )?;
        std::fs::write(
            ds_dir.join("beta.yaml"),
            "name: Beta\nscope:\n  - Card\n  - Modal\nadditionalModules:\n  - scope: [Heart]\n    scopeNamespace: Icons\n",
        )?;
        let scope = read_workspace_scope(dir.path());
        assert_eq!(scope.scope, vec!["Button", "Card", "Heart", "Modal"]);
        assert_eq!(scope.namespaces, vec!["Icons"]);
        Ok(())
    }

    #[test]
    fn read_workspace_scope_skips_unparseable() -> Result<()> {
        let dir = tempdir()?;
        let ds_dir = dir.path().join("_design-systems");
        std::fs::create_dir_all(&ds_dir)?;
        std::fs::write(ds_dir.join("ok.yaml"), "name: Ok\nscope:\n  - X\n")?;
        std::fs::write(ds_dir.join("broken.yaml"), "this: is: not: yaml:")?;
        let scope = read_workspace_scope(dir.path());
        assert_eq!(scope.scope, vec!["X"]);
        Ok(())
    }

    #[test]
    fn read_workspace_scope_returns_empty_when_no_dir() {
        let dir = tempdir().unwrap();
        let scope = read_workspace_scope(dir.path());
        assert!(scope.scope.is_empty());
        assert!(scope.namespaces.is_empty());
    }

    #[tokio::test]
    async fn validate_and_write_status_file_writes_ok_for_clean_project() -> Result<()> {
        let dir = tempdir()?;
        let workspace = dir.path();
        let project = workspace.join("p1");
        let states = project.join("states");
        std::fs::create_dir_all(&states)?;

        std::fs::create_dir_all(workspace.join("_design-systems"))?;
        std::fs::write(
            workspace.join("_design-systems/acme.yaml"),
            "name: Acme\nscope:\n  - Button\n",
        )?;

        let order = serde_json::json!([
            { "slug": "landing", "name": "Landing", "id": "s1" }
        ]);
        std::fs::write(states.join("_order.json"), serde_json::to_string(&order)?)?;
        std::fs::write(states.join("landing.jsx"), "<div><Button /></div>")?;

        validate_and_write_status_file(&project, None, 0, &[], true).await?;

        let status = std::fs::read_to_string(project.join("_status.md"))?;
        assert!(status.contains("## Landing  (`states/landing.jsx`)"));
        assert!(status.contains("Status: **OK**"));
        Ok(())
    }

    #[tokio::test]
    async fn validate_and_write_status_file_flags_typo() -> Result<()> {
        let dir = tempdir()?;
        let workspace = dir.path();
        let project = workspace.join("p1");
        let states = project.join("states");
        std::fs::create_dir_all(&states)?;

        std::fs::create_dir_all(workspace.join("_design-systems"))?;
        std::fs::write(
            workspace.join("_design-systems/acme.yaml"),
            "name: Acme\nscope:\n  - Button\n",
        )?;

        let order = serde_json::json!([
            { "slug": "broken", "name": "Broken", "id": "s2" }
        ]);
        std::fs::write(states.join("_order.json"), serde_json::to_string(&order)?)?;
        std::fs::write(states.join("broken.jsx"), "<div><Buton /></div>")?;

        validate_and_write_status_file(&project, None, 0, &[], true).await?;

        let status = std::fs::read_to_string(project.join("_status.md"))?;
        assert!(status.contains("Status: **FAIL**"));
        assert!(status.contains("Buton"));
        assert!(status.contains("Did you mean `Button`?"));
        Ok(())
    }

    #[tokio::test]
    async fn validate_and_write_status_file_merges_runtime_error() -> Result<()> {
        let dir = tempdir()?;
        let workspace = dir.path();
        let project = workspace.join("p1");
        let states = project.join("states");
        std::fs::create_dir_all(&states)?;
        std::fs::create_dir_all(workspace.join("_design-systems"))?;
        std::fs::write(
            workspace.join("_design-systems/acme.yaml"),
            "name: Acme\nscope:\n  - Button\n",
        )?;
        let order = serde_json::json!([
            { "slug": "form", "name": "Form", "id": "s1" }
        ]);
        std::fs::write(states.join("_order.json"), serde_json::to_string(&order)?)?;
        std::fs::write(states.join("form.jsx"), "<div><Button /></div>")?;

        let runtime = RuntimeStatusSnapshot {
            rows: vec![StateRenderStatusRow {
                state_id: "s1".into(),
                parse_error: None,
                runtime_error: Some(StateRenderRuntimeError {
                    message: "Cannot read properties of undefined".into(),
                    hint_title: Some("List items prop missing".into()),
                    hint_suggestion: None,
                    offending_component: None,
                }),
                reported_at: now_ms() - 4_000.0,
            }],
            has_fresh_presence: true,
            fetched_at_ms: now_ms(),
        };
        validate_and_write_status_file(&project, Some(&runtime), 0, &[], true).await?;
        let status = std::fs::read_to_string(project.join("_status.md"))?;
        assert!(status.contains("Status: **FAIL**"));
        assert!(status.contains("### runtime"));
        assert!(status.contains("Cannot read properties of undefined"));
        // Age is computed from fetched_at - reported_at; ours was 4s.
        assert!(status.contains("4s ago"));
        Ok(())
    }

    #[tokio::test]
    async fn validate_and_write_status_file_marks_runtime_clean_when_presence_fresh() -> Result<()> {
        let dir = tempdir()?;
        let workspace = dir.path();
        let project = workspace.join("p1");
        let states = project.join("states");
        std::fs::create_dir_all(&states)?;
        std::fs::create_dir_all(workspace.join("_design-systems"))?;
        std::fs::write(
            workspace.join("_design-systems/acme.yaml"),
            "name: Acme\nscope:\n  - Button\n",
        )?;
        let order = serde_json::json!([
            { "slug": "form", "name": "Form", "id": "s1" }
        ]);
        std::fs::write(states.join("_order.json"), serde_json::to_string(&order)?)?;
        std::fs::write(states.join("form.jsx"), "<div><Button /></div>")?;

        let runtime = RuntimeStatusSnapshot {
            rows: vec![],
            has_fresh_presence: true,
            fetched_at_ms: now_ms(),
        };
        validate_and_write_status_file(&project, Some(&runtime), 0, &[], true).await?;
        let status = std::fs::read_to_string(project.join("_status.md"))?;
        assert!(status.contains("Status: **OK**"));
        assert!(status.contains("runtime fresh from canvas"));
        assert!(!status.contains("No runtime report"));
        Ok(())
    }

    #[tokio::test]
    async fn validate_and_write_status_file_no_runtime_when_presence_stale() -> Result<()> {
        let dir = tempdir()?;
        let workspace = dir.path();
        let project = workspace.join("p1");
        let states = project.join("states");
        std::fs::create_dir_all(&states)?;
        std::fs::create_dir_all(workspace.join("_design-systems"))?;
        std::fs::write(
            workspace.join("_design-systems/acme.yaml"),
            "name: Acme\nscope:\n  - Button\n",
        )?;
        let order = serde_json::json!([
            { "slug": "form", "name": "Form", "id": "s1" }
        ]);
        std::fs::write(states.join("_order.json"), serde_json::to_string(&order)?)?;
        std::fs::write(states.join("form.jsx"), "<div><Button /></div>")?;

        let runtime = RuntimeStatusSnapshot {
            rows: vec![],
            has_fresh_presence: false,
            fetched_at_ms: now_ms(),
        };
        validate_and_write_status_file(&project, Some(&runtime), 0, &[], true).await?;
        let status = std::fs::read_to_string(project.join("_status.md"))?;
        assert!(status.contains("No runtime report from a canvas"));
        Ok(())
    }

    #[tokio::test]
    async fn validate_and_write_status_file_skips_when_no_states() -> Result<()> {
        let dir = tempdir()?;
        let project = dir.path().join("p1");
        std::fs::create_dir_all(&project)?;
        validate_and_write_status_file(&project, None, 0, &[], true).await?;
        assert!(!project.join("_status.md").exists());
        Ok(())
    }

    /// Vue projects skip the Babel-based Layer 1 validator (it would flag
    /// since the security ban check needs to run on Vue too). The `.vue`
    /// source extension must round-trip into the markdown file path, the
    /// status line must say "static checked" (the validator ran), and a
    /// clean template must produce an overall OK status.
    #[tokio::test]
    async fn validate_and_write_status_file_runs_vue_ban_check() -> Result<()> {
        let dir = tempdir()?;
        let workspace = dir.path();
        let project = workspace.join("p1");
        let states = project.join("states");
        std::fs::create_dir_all(&states)?;
        std::fs::create_dir_all(workspace.join("_design-systems"))?;
        std::fs::write(
            workspace.join("_design-systems/acme.yaml"),
            "name: Acme\nscope:\n  - Button\nframework: vue\n",
        )?;
        std::fs::write(
            project.join("project.json"),
            r#"{"id":"p1","slug":"p1","name":"P1","framework":"vue"}"#,
        )?;

        let order = serde_json::json!([
            { "slug": "landing", "name": "Landing", "id": "s1" }
        ]);
        std::fs::write(states.join("_order.json"), serde_json::to_string(&order)?)?;
        // Clean Vue template: no banned identifiers, no parse error. The
        // `&amp;` matters, because an HTML entity used to reach the browser
        // entity decoder and fail the whole state with `document is not
        // defined` (issue #270).
        std::fs::write(
            states.join("landing.vue"),
            "<template><div>Hello, Vue &amp; friends!</div></template>",
        )?;

        validate_and_write_status_file(&project, None, 0, &[], true).await?;

        let status = std::fs::read_to_string(project.join("_status.md"))?;
        assert!(
            status.contains("## Landing  (`states/landing.vue`)"),
            "header should reference the .vue file path, got: {status}"
        );
        assert!(
            status.contains("Status: **OK**"),
            "Vue states with no runtime errors should be OK overall, got: {status}"
        );
        assert!(
            !status.contains("Status: **FAIL**"),
            "clean Vue template must not flip to FAIL, got: {status}"
        );
        Ok(())
    }
}
