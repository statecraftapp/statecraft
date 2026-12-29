//! Design-system YAML validator (Rust side).
//!
//! Embeds the Node validator bundle (`npm run build:validator`) via `include_str!`,
//! spills it to a content-addressed path under `$TMPDIR`, and runs `node <path>`.
//! `Outcome::Ok` is always published to Backend; `Outcome::InfraError` (spawn
//! failure, non-JSON output, or timeout) leaves prior status untouched.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result};
use serde::Deserialize;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::timeout;

use crate::backend_client::{DesignSystemStatus, DesignSystemStatusError};

/// The Node validator bundle, produced by `npm run build:validator`. If this
/// fails to resolve at `cargo build` time, the bundle has not been built:
/// run the npm command in the repo root and retry.
const VALIDATOR_BUNDLE: &str = include_str!("validator_embedded/validator.mjs");

/// Node ESM loader hook that lets the validator bundle dynamic-import
/// `https://esm.sh/…` URLs (Node rejects HTTPS specifiers by default).
/// Passed to `node --experimental-loader=…` at spawn time.
const VALIDATOR_LOADER: &str =
    include_str!("../../../scripts/validate-ds-loader.mjs");

/// Version of this crate, reported in `DesignSystemStatus.writerVersion`
/// so agents can tell which binary produced a status record. Bumped
/// automatically with `daemon/Cargo.toml` workspace version.
const THIS_BINARY_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Upper bound on `node` execution (generous because esm.sh fetches can stall).
const VALIDATOR_TIMEOUT: Duration = Duration::from_secs(60);

/// Source tag written into the published `DesignSystemStatus`. Matches the
/// union in `backend/schema.ts:designSystems.status.source`.
#[derive(Debug, Clone, Copy)]
pub enum ValidatorSource {
    CliImport,
    DaemonWatcher,
    DaemonHealth,
}

impl ValidatorSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::CliImport => "cli-import",
            Self::DaemonWatcher => "daemon-watcher",
            Self::DaemonHealth => "daemon-health",
        }
    }
}

/// Knobs the Node bundle accepts on stdin alongside the YAML body.
#[derive(Debug, Default, Clone)]
pub struct ValidateOptions {
    /// Skip bundle fetch when validating a `source: { local: true }` YAML before upload.
    pub skip_bundle_fetch: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidationResultJson {
    ok: bool,
    phase: String,
    errors: Vec<ValidationErrorJson>,
    #[serde(default)]
    warnings: Vec<ValidationErrorJson>,
    #[serde(default)]
    #[allow(dead_code)]
    meta: Option<ValidationMetaJson>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidationErrorJson {
    path: String,
    message: String,
    #[serde(default)]
    hint_title: Option<String>,
    #[serde(default)]
    hint_suggestion: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ValidationMetaJson {
    validator_version: String,
    duration_ms: f64,
    yaml_bytes: f64,
}

/// Outcome of invoking the validator. See module docs for the difference
/// between `Ok(result)` (Node ran) and `InfraError` (Node didn't).
#[derive(Debug)]
pub enum Outcome {
    Ok(ValidationResult),
    InfraError { reason: String },
}

/// Structured result of a validator run that succeeded at the infra level.
/// `ok` distinguishes "YAML passed" from "YAML failed validation".
#[derive(Debug, Clone)]
pub struct ValidationResult {
    pub ok: bool,
    pub phase: String,
    pub errors: Vec<DesignSystemStatusError>,
    /// Non-fatal findings (e.g. a self-referential `tokens:` entry that drops
    /// a token without making the document invalid).
    pub warnings: Vec<DesignSystemStatusError>,
}

impl ValidationResult {
    /// Convert to [`DesignSystemStatus`] for `update_design_system_status`
    /// with caller-supplied `source` and `checked_at_ms`.
    pub fn into_status(self, source: ValidatorSource, checked_at_ms: f64) -> DesignSystemStatus {
        DesignSystemStatus {
            warnings: Vec::new(),
            ok: self.ok,
            phase: self.phase,
            errors: self.errors,
            checked_at: checked_at_ms,
            source: source.as_str().to_string(),
            writer_version: Some(THIS_BINARY_VERSION.to_string()),
        }
    }

    /// Render a short human summary: one error per line, with the hint
    /// included when present. Used by the CLI for the "Validation failed"
    /// block.
    pub fn human_summary(&self) -> String {
        if self.ok {
            return "Validation passed.".to_string();
        }
        let mut out = format!("Validation failed (phase: {}).\n", self.phase);
        for err in &self.errors {
            if err.path.is_empty() {
                out.push_str(&format!("  - {}\n", err.message));
            } else {
                out.push_str(&format!("  - {}: {}\n", err.path, err.message));
            }
            if let Some(title) = &err.hint_title {
                out.push_str(&format!("    Hint: {title}\n"));
            }
            if let Some(suggestion) = &err.hint_suggestion {
                // Indent multi-line suggestions so they read as a block.
                for line in suggestion.lines() {
                    out.push_str(&format!("    {line}\n"));
                }
            }
        }
        out
    }
}

/// Content-addressed paths for the two embedded files, hashed independently so
/// an update to either invalidates only itself. The spill itself is shared with
/// [`crate::state_validator`] and [`crate::bundle_load_check`]; see
/// [`crate::embedded_node`].
fn bundle_tmp_path() -> PathBuf {
    crate::embedded_node::bundle_tmp_path("validator", VALIDATOR_BUNDLE)
}

fn loader_tmp_path() -> PathBuf {
    crate::embedded_node::bundle_tmp_path("validator-loader", VALIDATOR_LOADER)
}

async fn ensure_file_on_disk(path: PathBuf, content: &str) -> Result<PathBuf> {
    crate::embedded_node::ensure_file_on_disk(path, content).await
}

/// Invoke the validator on a YAML string. Returns [`Outcome::InfraError`]
/// if Node couldn't run or returned something unparseable; returns
/// [`Outcome::Ok`] with a parsed result otherwise.
pub async fn validate(yaml: &str, options: ValidateOptions) -> Outcome {
    match run_validator(yaml, options).await {
        Ok(result) => Outcome::Ok(result),
        Err(err) => Outcome::InfraError {
            reason: format!("{err:#}"),
        },
    }
}

async fn run_validator(yaml: &str, options: ValidateOptions) -> Result<ValidationResult> {
    let bundle_path = ensure_file_on_disk(bundle_tmp_path(), VALIDATOR_BUNDLE).await?;
    let loader_path = ensure_file_on_disk(loader_tmp_path(), VALIDATOR_LOADER).await?;

    let stdin_envelope = serde_json::to_string(&serde_json::json!({
        "yaml": yaml,
        "skipBundleFetch": options.skip_bundle_fetch,
    }))
    .context("building validator stdin envelope")?;

    // `--experimental-loader=…` is the stable-enough-since-Node-16 way to
    // install a custom ESM resolve/load hook. Node 20+ prefers the
    // in-script `register()` API, but --experimental-loader still works
    // and keeps this path single-command regardless of Node version.
    let loader_spec = url::Url::from_file_path(&loader_path)
        .map(|u| u.to_string())
        .unwrap_or_else(|()| loader_path.display().to_string());
    let loader_arg = format!("--experimental-loader={loader_spec}");
    let mut cmd = Command::new("node");
    crate::process_registry::configure_no_window(&mut cmd);
    cmd.arg(&loader_arg)
        // Silence the "ExperimentalWarning: Custom ESM Loaders is an
        // experimental feature…" that Node prints to stderr on every
        // invocation. Doesn't affect validator behaviour; without this
        // the warning would pollute the daemon's own logs.
        .arg("--no-warnings=ExperimentalWarning")
        .arg(&bundle_path)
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
            .context("writing stdin to validator")?;
        drop(stdin);
    }

    let output = match timeout(VALIDATOR_TIMEOUT, child.wait_with_output()).await {
        Ok(res) => res.context("awaiting validator output")?,
        Err(_) => {
            anyhow::bail!(
                "validator exceeded {}s deadline — esm.sh slow or node hung",
                VALIDATOR_TIMEOUT.as_secs()
            );
        }
    };

    // Exit 0 = ok, 1 = validation failed (JSON still on stdout),
    // 2 = infra failure (no JSON on stdout, reason on stderr).
    let code = output.status.code();
    if code == Some(2) {
        let stderr = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!(
            "validator reported infra failure (exit 2): {}",
            stderr.trim()
        );
    }

    let stdout = String::from_utf8(output.stdout).context("validator stdout was not utf-8")?;
    let last_line = stdout.lines().rev().find(|l| !l.trim().is_empty()).ok_or_else(|| {
        anyhow::anyhow!(
            "validator produced no stdout (exit {:?}, stderr={})",
            code,
            String::from_utf8_lossy(&output.stderr)
        )
    })?;

    let parsed: ValidationResultJson = serde_json::from_str(last_line).with_context(|| {
        format!(
            "parsing validator stdout as JSON: {}",
            last_line.chars().take(400).collect::<String>()
        )
    })?;

    Ok(ValidationResult {
        ok: parsed.ok,
        phase: parsed.phase,
        errors: parsed
            .errors
            .into_iter()
            .map(|e| DesignSystemStatusError {
                command: None,
                path: e.path,
                message: e.message,
                hint_title: e.hint_title,
                hint_suggestion: e.hint_suggestion,
            })
            .collect(),
        warnings: parsed
            .warnings
            .into_iter()
            .map(|e| DesignSystemStatusError {
                command: None,
                path: e.path,
                message: e.message,
                hint_title: e.hint_title,
                hint_suggestion: e.hint_suggestion,
            })
            .collect(),
    })
}

/// Same as [`bundle_tmp_path`] but exposed for tests that want to clear it.
#[cfg(test)]
pub fn bundle_tmp_path_for_test() -> PathBuf {
    bundle_tmp_path()
}

#[cfg(test)]
pub fn loader_tmp_path_for_test() -> PathBuf {
    loader_tmp_path()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now_ms() -> f64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as f64
    }

    #[tokio::test]
    async fn validates_a_minimal_yaml() {
        // Input schema uses the flat `{ none: true }` shape rather than
        // `{ kind: 'none' }`. The Zod transform canonicalises one into the
        // other before the discriminated-union check runs.
        let yaml = "name: test\nsource:\n  none: true\n";
        let outcome = validate(yaml, ValidateOptions::default()).await;
        match outcome {
            Outcome::Ok(result) => assert!(result.ok, "expected ok, got {result:?}"),
            Outcome::InfraError { reason } => {
                panic!("infra failure — is `node` on PATH? {reason}")
            }
        }
    }

    #[tokio::test]
    async fn rejects_a_locked_peer_override() {
        let yaml = "name: test\nsource:\n  none: true\npeers:\n  - specifier: react\n    url: https://esm.sh/react@18.3.1\n";
        let outcome = validate(yaml, ValidateOptions::default()).await;
        match outcome {
            Outcome::Ok(result) => {
                assert!(!result.ok);
                assert_eq!(result.phase, "yaml");
                assert!(!result.errors.is_empty());
                let msg = &result.errors[0].message;
                assert!(msg.contains("locked"), "unexpected error msg: {msg}");
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    /// Network test: fetches lucide-react from esm.sh and verifies a missing
    /// `scope` export is reported with a hint. Run with `--include-ignored`.
    #[tokio::test]
    #[ignore = "network: hits https://esm.sh — run with --include-ignored"]
    async fn phase2_detects_missing_named_export() {
        let yaml = "name: Bad\nscope: [ThisDoesNotExist]\nsource:\n  npm: lucide-react\n  version: 0.344.0\n";
        let outcome = validate(yaml, ValidateOptions::default()).await;
        match outcome {
            Outcome::Ok(result) => {
                assert!(!result.ok, "expected fail, got {result:?}");
                assert_eq!(result.phase, "resolver");
                let err = &result.errors[0];
                assert!(err.message.contains("ThisDoesNotExist"), "msg: {}", err.message);
                assert!(err.hint_title.is_some(), "expected a hint");
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    #[ignore = "network: hits https://esm.sh — run with --include-ignored"]
    async fn phase2_passes_when_exports_exist() {
        let yaml =
            "name: Good\nscope: [Star, Heart]\nsource:\n  npm: lucide-react\n  version: 0.344.0\n";
        let outcome = validate(yaml, ValidateOptions::default()).await;
        match outcome {
            Outcome::Ok(result) => {
                assert!(result.ok, "expected ok, got {result:?}");
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn skip_bundle_fetch_short_circuits_phase2() {
        // Even though `kind: live` would otherwise fail resolver test-load
        // (no fetchBundleUrls available in the CLI context), skipBundleFetch=true
        // returns ok. This is the CLI-import path.
        let yaml = "name: test\nsource:\n  live: true\n";
        let outcome = validate(
            yaml,
            ValidateOptions {
                skip_bundle_fetch: true,
            },
        )
        .await;
        match outcome {
            Outcome::Ok(result) => assert!(result.ok, "expected ok: {result:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[test]
    fn status_round_trip_preserves_checked_at() {
        let result = ValidationResult {
            ok: false,
            phase: "yaml".to_string(),
            errors: vec![DesignSystemStatusError {
                command: None,
                path: "source.version".to_string(),
                message: "ranges rejected".to_string(),
                hint_title: None,
                hint_suggestion: None,
            }],
            warnings: Vec::new(),
        };
        let t = now_ms();
        let status = result.into_status(ValidatorSource::CliImport, t);
        assert_eq!(status.checked_at, t);
        assert_eq!(status.source, "cli-import");
        assert_eq!(status.phase, "yaml");
        assert_eq!(status.errors.len(), 1);
    }

    #[test]
    fn human_summary_includes_phase_and_error_messages() {
        let result = ValidationResult {
            ok: false,
            phase: "resolver".to_string(),
            errors: vec![DesignSystemStatusError {
                command: None,
                path: "source.npm".to_string(),
                message: "Named exports not found".to_string(),
                hint_title: Some("esm.sh can't see named export".to_string()),
                hint_suggestion: None,
            }],
            warnings: Vec::new(),
        };
        let summary = result.human_summary();
        assert!(summary.contains("resolver"));
        assert!(summary.contains("source.npm"));
        assert!(summary.contains("Named exports not found"));
        assert!(summary.contains("Hint"));
    }
}
