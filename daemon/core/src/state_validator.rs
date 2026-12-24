//! State JSX validator — Rust side.
//!
//! Layer 1 of the agent-feedback loop (see plan
//! `let-s-think-a-little-iridescent-sonnet.md`). The heavy lifting
//! (Babel parse + identifier cross-check against the project's design
//! system scope) lives in a Node bundle produced by
//! `npm run build:state-validator`. The .mjs output is `include_str!`-ed
//! here so the daemon ships as a single binary; at runtime we spill the
//! bundle to `$TMPDIR/statecraft-state-validator-<hash>.mjs` (content-
//! addressed so we don't rewrite on every call) and invoke `node <path>`.
//!
//! Mirrors `validator.rs`'s shape: the same Outcome / InfraError split,
//! the same content-addressed tmp-bundle pattern. Differences:
//! - No esm.sh loader: the bundle is pure Babel parse, no network.
//! - Shorter deadline: parse + walk is ~milliseconds; 5s is generous.
//! - Different result shape: per-error `class`, `line`, `column`, hints.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::timeout;

/// The Node validator bundle, produced by `npm run build:state-validator`.
/// If this fails to resolve at `cargo build` time, you haven't built the
/// bundle yet; run the npm command in the repo root and retry.
const STATE_VALIDATOR_BUNDLE: &str =
    include_str!("state_validator_embedded/state_validator.mjs");

/// How long we wait for `node` to finish before giving up. The validator
/// is pure parse + AST walk on a single state's JSX, and should complete in
/// tens of milliseconds. 5s catches truly stuck node spawns.
const STATE_VALIDATOR_TIMEOUT: Duration = Duration::from_secs(5);

/// Class of error the static validator can emit. `Runtime` is reserved
/// for Layer 2 (frontend → Backend → daemon) and is never produced by
/// this validator directly; it appears in the merged status output.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorClass {
    /// Security-policy violation: the user wrote a banned global / member
    /// pattern that could exfiltrate auth tokens or hit the network from
    /// the editor's realm. See `BANNED_GLOBALS` / `BANNED_MEMBER_PATTERNS`
    /// in `scripts/validate-state.ts`. Sorts highest priority in
    /// `_status.md` so agents see the policy error before any other noise.
    BannedIdentifier,
    Parse,
    UnresolvedIdentifier,
    Runtime,
}

impl ErrorClass {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::BannedIdentifier => "banned-identifier",
            Self::Parse => "parse",
            Self::UnresolvedIdentifier => "unresolved-identifier",
            Self::Runtime => "runtime",
        }
    }
}

/// One error reported against a state. `line`/`column` are 1-based to
/// match what editors and the runtime error card surface to the user.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateError {
    pub class: ErrorClass,
    pub line: u32,
    pub column: u32,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint_suggestion: Option<String>,
}

/// Input to a single validation call.
#[derive(Debug, Clone)]
pub struct StateValidateInput<'a> {
    pub code: &'a str,
    /// Identifier names in the project's DS scope (top-level + every
    /// `additionalModules[].scope`, deduplicated). Empty when the
    /// project has no DS; the validator treats empty as "no DS, skip
    /// the unresolved-identifier check entirely."
    pub scope: &'a [String],
    /// Namespace aliases (e.g. "Icons" from `additionalModules[].scopeNamespace`).
    /// Used to allow `<Icons.HeartIcon />` references when only the
    /// namespace is in scope.
    pub scope_namespaces: &'a [String],
    /// Project framework — selects the parser path (`react` → Babel JSX,
    /// `vue` → `@vue/compiler-dom` for the template + Babel for embedded
    /// expressions). Defaults to React for back-compat with older
    /// callers.
    pub framework: Framework,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Framework {
    React,
    Vue,
}

impl Framework {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::React => "react",
            Self::Vue => "vue",
        }
    }
}

impl Default for Framework {
    fn default() -> Self {
        Self::React
    }
}

/// Outcome of invoking the state validator. Mirrors `validator::Outcome`:
/// `Ok` = Node ran and returned JSON; `InfraError` = Node didn't run or
/// returned junk. We deliberately keep the two distinct so callers can
/// avoid replacing a real status with a transient infra blip.
#[derive(Debug)]
pub enum Outcome {
    Ok { errors: Vec<StateError> },
    InfraError { reason: String },
}

#[derive(Debug, Deserialize)]
struct ValidationResultJson {
    #[allow(dead_code)]
    ok: bool,
    errors: Vec<StateError>,
}

/// Where the bundle lands, and how it gets there. Shared with
/// [`crate::validator`] and [`crate::bundle_load_check`], which all need the
/// same content-addressed spill. See [`crate::embedded_node`].
async fn ensure_bundle_on_disk() -> Result<PathBuf> {
    crate::embedded_node::ensure_embedded_bundle("state-validator", STATE_VALIDATOR_BUNDLE).await
}

/// Validate a single state's JSX. Returns [`Outcome::InfraError`] if
/// Node couldn't run; [`Outcome::Ok`] with the errors list otherwise.
/// An empty errors list inside `Ok` means "valid"; there is no separate
/// `ok: bool` flag at the Rust level (we trust the JSON's `errors.is_empty()`).
///
/// Code that is empty or only whitespace is valid. A new project's first
/// state has no code, and the editor shows it as an empty state. The Node
/// parser would report "Unexpected token" for it.
pub async fn validate_state(input: StateValidateInput<'_>) -> Outcome {
    if input.code.trim().is_empty() {
        return Outcome::Ok { errors: Vec::new() };
    }
    match run_validator(input).await {
        Ok(errors) => Outcome::Ok { errors },
        Err(err) => Outcome::InfraError {
            reason: format!("{err:#}"),
        },
    }
}

/// Ceiling on `node` validator processes alive at once, across every project.
///
/// `validate_and_write_status_file` walks a project's states serially, which
/// bounded the process count only by accident: one engine at a time, one state
/// at a time. Once the cold-start pass moved off `SyncEngine::start` (issue
/// #265) that accident stopped holding, because every project's validate loop
/// wakes at roughly the same moment, and on a sync root with ~1,769 states the
/// serial spawns would have become concurrent ones. Deferring the work needs
/// this cap to be worth doing at all.
///
/// Sized to the machine because a validator run is a short CPU-bound parse, not
/// a network wait. Falls back to 4 where the count is unavailable.
fn validator_permits() -> std::sync::Arc<tokio::sync::Semaphore> {
    static PERMITS: std::sync::OnceLock<std::sync::Arc<tokio::sync::Semaphore>> =
        std::sync::OnceLock::new();
    std::sync::Arc::clone(PERMITS.get_or_init(|| {
        let n = default_validator_concurrency(std::thread::available_parallelism().ok());
        tracing::debug!("state validator capped at {n} concurrent node processes");
        std::sync::Arc::new(tokio::sync::Semaphore::new(n))
    }))
}

/// Pure so the fallback is testable on any machine.
pub(crate) fn default_validator_concurrency(
    parallelism: Option<std::num::NonZeroUsize>,
) -> usize {
    parallelism.map(|n| n.get()).unwrap_or(4)
}

async fn run_validator(input: StateValidateInput<'_>) -> Result<Vec<StateError>> {
    // Held for the whole spawn-and-wait. Taking it before
    // `ensure_bundle_on_disk` would be wrong: that writes a shared temp file
    // and is cheap. Taking it after means the permit covers the expensive part.
    let bundle_path = ensure_bundle_on_disk().await?;
    let _permit = validator_permits()
        .acquire_owned()
        .await
        .expect("the validator semaphore is never closed");

    let stdin_envelope = serde_json::to_string(&serde_json::json!({
        "code": input.code,
        "scope": input.scope,
        "scopeNamespaces": input.scope_namespaces,
        "framework": input.framework.as_str(),
    }))
    .context("building state-validator stdin envelope")?;

    let mut cmd = Command::new("node");
    cmd.arg(&bundle_path)
        .arg("--stdin-json")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .with_context(|| format!("spawning `node {}`", bundle_path.display()))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(stdin_envelope.as_bytes())
            .await
            .context("writing stdin to state-validator")?;
        drop(stdin);
    }

    let output = match timeout(STATE_VALIDATOR_TIMEOUT, child.wait_with_output()).await {
        Ok(res) => res.context("awaiting state-validator output")?,
        Err(_) => {
            anyhow::bail!(
                "state-validator exceeded {}s deadline",
                STATE_VALIDATOR_TIMEOUT.as_secs()
            );
        }
    };

    // Exit 0 = ok (no errors), 1 = had validation errors (JSON still on
    // stdout), 2 = infra failure (no JSON, reason on stderr).
    let code = output.status.code();
    if code == Some(2) {
        let stderr = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!(
            "state-validator reported infra failure (exit 2): {}",
            stderr.trim()
        );
    }

    let stdout = String::from_utf8(output.stdout)
        .context("state-validator stdout was not utf-8")?;
    let last_line = stdout
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .ok_or_else(|| {
            anyhow::anyhow!(
                "state-validator produced no stdout (exit {:?}, stderr={})",
                code,
                String::from_utf8_lossy(&output.stderr)
            )
        })?;

    let parsed: ValidationResultJson = serde_json::from_str(last_line).with_context(|| {
        format!(
            "parsing state-validator stdout as JSON: {}",
            last_line.chars().take(400).collect::<String>()
        )
    })?;

    Ok(parsed.errors)
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_validator_cap_always_has_a_number() {
        use std::num::NonZeroUsize;
        // `available_parallelism` is documented as fallible, and a zero-permit
        // semaphore would stop every `_status.md` write forever rather than
        // throttling it, so the unavailable case must land somewhere useful.
        assert_eq!(super::default_validator_concurrency(None), 4);
        assert_eq!(
            super::default_validator_concurrency(NonZeroUsize::new(8)),
            8,
        );
        assert_eq!(
            super::default_validator_concurrency(NonZeroUsize::new(1)),
            1,
        );
    }

    use super::*;

    fn scope(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[tokio::test]
    async fn parses_valid_jsx_returns_ok() {
        let scope_v = scope(&["Button"]);
        let input = StateValidateInput {
            code: "<div><Button /></div>",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "expected no errors, got {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure — is `node` on PATH? {reason}"),
        }
    }

    /// A new project's first state has no code. The editor shows it as an
    /// empty state, so sync must not store a code error for it.
    #[tokio::test]
    async fn an_empty_state_has_no_errors() {
        for framework in [Framework::React, Framework::Vue] {
            for code in ["", "  \n\t\n"] {
                let input = StateValidateInput {
                    code,
                    scope: &[],
                    scope_namespaces: &[],
                    framework,
                };
                match validate_state(input).await {
                    Outcome::Ok { errors } => {
                        assert!(errors.is_empty(), "{framework:?} {code:?}: {errors:?}")
                    }
                    Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
                }
            }
        }
    }

    #[tokio::test]
    async fn reports_syntax_error_with_loc() {
        let input = StateValidateInput {
            code: "<div><Button",
            scope: &[],
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => {
                assert_eq!(errors.len(), 1);
                assert_eq!(errors[0].class, ErrorClass::Parse);
                assert_eq!(errors[0].line, 1);
                assert!(errors[0].column > 0);
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn flags_unresolved_pascalcase_identifier() {
        let scope_v = scope(&["Card"]);
        let input = StateValidateInput {
            code: "<div><Button /></div>",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => {
                assert_eq!(errors.len(), 1);
                assert_eq!(errors[0].class, ErrorClass::UnresolvedIdentifier);
                assert_eq!(errors[0].identifier.as_deref(), Some("Button"));
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn accepts_identifier_in_provided_scope() {
        let scope_v = scope(&["Button", "Card"]);
        let input = StateValidateInput {
            code: "<Card><Button /></Card>",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn accepts_namespaced_member_when_namespace_in_scope() {
        let ns = scope(&["Icons"]);
        let input = StateValidateInput {
            code: "<div><Icons.Heart /></div>",
            scope: &[],
            scope_namespaces: &ns,
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn ignores_lowercase_html_tags() {
        let scope_v = scope(&["Button"]);
        let input = StateValidateInput {
            code: "<div><span>hi</span><img src=\"x\" /></div>",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn recognizes_locally_declared_components() {
        let scope_v = scope(&["Button"]);
        let input = StateValidateInput {
            code: "() => { const Foo = () => null; return <Foo />; }",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn suggests_levenshtein_match() {
        let scope_v = scope(&["Button"]);
        let input = StateValidateInput {
            code: "<Buton />",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => {
                assert_eq!(errors.len(), 1);
                let hint = errors[0].hint_title.as_deref().unwrap_or("");
                assert!(hint.contains("Button"), "expected Did-you-mean hint, got: {hint}");
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn skips_identifier_check_when_scope_empty_and_no_ds() {
        let input = StateValidateInput {
            code: "<div><Button /></div>",
            scope: &[],
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    // ---- Vue -----------------------------------------------------------
    //
    // Every test above is React, which is how issue #270 shipped: the bundle
    // resolved `@vue/compiler-dom` for a browser, so its entity decoder was
    // `document.createElement('div').innerHTML`, and any `&amp;` in a Vue
    // state came back as `parse: document is not defined` at 1:1, marking a
    // healthy state FAIL in `_status.md` with a message describing nothing an
    // agent could act on. These run `node` against the real embedded bundle,
    // so they cover the shipped bytes rather than a re-import of the source.

    #[tokio::test]
    async fn vue_template_with_html_entities_parses() {
        let input = StateValidateInput {
            code: "<template><div>Tools &amp; toys&nbsp;&#9670;</div></template>",
            scope: &[],
            scope_namespaces: &[],
            framework: Framework::Vue,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn vue_entity_in_bound_attribute_parses() {
        // The parser decodes attribute values on a separate path from text,
        // so an entity inside a binding is its own case.
        let input = StateValidateInput {
            code: r#"<template><div :title="'Tools &amp; toys'">x</div></template>"#,
            scope: &[],
            scope_namespaces: &[],
            framework: Framework::Vue,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn vue_syntax_error_still_reports_parse_class() {
        // Without this the two tests above could pass because the Vue parse
        // path went dead rather than because it works.
        let input = StateValidateInput {
            code: "<template><div>oops</template>",
            scope: &[],
            scope_namespaces: &[],
            framework: Framework::Vue,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => {
                assert_eq!(errors.len(), 1, "got: {errors:?}");
                assert_eq!(errors[0].class, ErrorClass::Parse);
                assert!(
                    !errors[0].message.contains("document is not defined"),
                    "browser-only parser path is back: {}",
                    errors[0].message
                );
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    // A state `.vue` file is a single `<template>` block, and both render
    // surfaces reach it through the same `extractTemplate`, which anchors on
    // `^<template`. Neither shape below was reported by anything before
    // 2026-09-08: the first throws on the canvas and was silent headlessly,
    // the second is discarded without an error anywhere. The 4 July import
    // feedback recorded the format as "`<template>` root + optional `<script
    // setup>`" and nothing contradicted it.

    #[tokio::test]
    async fn vue_script_before_the_template_is_a_parse_error() {
        let input = StateValidateInput {
            code: "<script setup>\nconst items = [1, 2]\n</script>\n<template>\n  <div>{{ items }}</div>\n</template>",
            scope: &[],
            scope_namespaces: &[],
            framework: Framework::Vue,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => {
                assert_eq!(errors.len(), 1, "got: {errors:?}");
                assert_eq!(errors[0].class, ErrorClass::Parse);
                assert_eq!(errors[0].line, 1);
                assert!(
                    errors[0].message.contains("has to START with <template>"),
                    "got: {}",
                    errors[0].message
                );
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn vue_blocks_after_the_template_are_reported_as_dropped() {
        let input = StateValidateInput {
            code: "<template>\n  <div>hi</div>\n</template>\n<style scoped>\n.a { color: red }\n</style>",
            scope: &[],
            scope_namespaces: &[],
            framework: Framework::Vue,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => {
                assert_eq!(errors.len(), 1, "got: {errors:?}");
                assert_eq!(errors[0].class, ErrorClass::Parse);
                assert_eq!(errors[0].line, 4, "should point at the block, not the file");
                assert!(errors[0].message.contains("dropped"), "got: {}", errors[0].message);
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn vue_nested_templates_are_not_sfc_blocks() {
        // The negative that keeps the check above from being a blanket refusal
        // of the word `template`. `<template v-if>` and `<template #slot>` are
        // ordinary template syntax and appear in most real states; flagging
        // either would fail a healthy project on every save.
        for code in [
            "<template><div><template v-if=\"true\"><span>a</span></template></div></template>",
            "<template><Card><template #icon><Icon /></template>body</Card></template>",
            "<Card><template #icon><Icon /></template>bare fragment</Card>",
            "<!-- a note -->\n<template><div>hi</div></template>",
        ] {
            let input = StateValidateInput {
                code,
                scope: &[],
                scope_namespaces: &[],
                framework: Framework::Vue,
            };
            match validate_state(input).await {
                Outcome::Ok { errors } => {
                    assert!(errors.is_empty(), "{code} → {errors:?}");
                }
                Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
            }
        }
    }

    #[tokio::test]
    async fn vue_unresolved_component_is_flagged() {
        let scope_v = scope(&["Card"]);
        let input = StateValidateInput {
            code: "<template><MyCard /></template>",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::Vue,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => {
                assert_eq!(errors.len(), 1, "got: {errors:?}");
                assert_eq!(errors[0].class, ErrorClass::UnresolvedIdentifier);
                assert_eq!(errors[0].identifier.as_deref(), Some("MyCard"));
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }
}
