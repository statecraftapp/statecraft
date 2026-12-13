//! Shared design-system bundling primitives.
//!
//! These modules power the `kind: live` continuous-publish path: the
//! live-source build loop behind `statecraft live register` / `live build` and the
//! CI `statecraft publish` verb (see [`bundler::build_live_bundle`]).
//!
//! The legacy one-shot `import-snapshot` importer (the seven "shapes",
//! per-shape YAML synthesis, monorepo preflight, and bundle-and-upload
//! orchestration) was removed. Left behind is the build / error-classification
//! / CSS-engine machinery the live path reuses, plus the shared
//! [`ImportError`] type that both paths surface to the user.

pub mod build_errors;
pub mod bundler;
pub mod css_engines;
pub mod native_build;
pub mod dev_server;
pub mod uploader;
pub mod utility_surface;
pub mod workspace;

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

/// User-facing error shape with a concrete suggestion. Produced by the
/// bundler / error classifier and surfaced by the live build loop, CI
/// publish, and the editor banner.
#[derive(Debug, Clone, Serialize)]
pub struct ImportError {
    pub title: String,
    pub detail: String,
    pub suggestion: Option<String>,
    /// When set, points to `<scratch>/build.log` for the user to inspect.
    pub log_path: Option<PathBuf>,
    /// A command the user can choose to run before building again, such as
    /// the folder's install command. Never run without the user choosing it.
    /// See [`crate::setup_command`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<crate::setup_command::SetupCommand>,
}

/// Non-fatal diagnostic produced while loading a manifest or building a
/// bundle. The bundle is published and the canvas works; something about it
/// is likely wrong in a way only a human looking at the frame would otherwise
/// notice.
///
/// Deliberately not an [`ImportError`] with a severity flag. Every CSS check
/// that came before this one (issue #179's C1/C2, the Tailwind-mode guard)
/// chose to hard-fail, because there was no warning channel and adding one
/// costs four hops: `BundleArtifacts` → `run_ci_publish`'s status JSON /
/// `run_live_build` → `DesignSystemStatus.warnings` → `_status.md`. The
/// channel exists because of issue #256, where five of the six repos that
/// "built green and shipped no usable styling" had a manifest error rather
/// than a broken build. Refusing to publish would have been the wrong answer
/// to every one of them, so the warning names the problem and the build still
/// ships.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BuildWarning {
    /// Stable machine-readable identifier: `unknown_manifest_key`,
    /// `css_empty`, `css_undefined_custom_properties`, `css_class_coverage`.
    /// CI workflows and the DS-import agent branch on this, never on the
    /// message text.
    pub code: String,
    /// One self-contained sentence naming what we saw and what to do. Rendered
    /// verbatim into `_status.md`, the CLI status JSON, and the agent's
    /// `try_build` result, so it carries its own context. There is no
    /// `detail`/`suggestion` split here.
    pub message: String,
}

impl BuildWarning {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self { code: code.into(), message: message.into() }
    }
}

impl ImportError {
    pub fn plain(title: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            title: title.into(),
            detail: detail.into(),
            suggestion: None,
            log_path: None,
            command: None,
        }
    }
}

impl std::fmt::Display for ImportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.title, self.detail)?;
        if let Some(s) = &self.suggestion {
            write!(f, " — {s}")?;
        }
        Ok(())
    }
}

impl std::error::Error for ImportError {}
