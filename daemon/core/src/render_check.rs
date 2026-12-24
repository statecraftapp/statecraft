//! Render every state of a project and report the ones that throw (issue #285).
//!
//! # Why this exists
//!
//! A state that throws when it mounts was invisible to everything an agent can
//! reach. The static check (`state_validator`) parses the source and looks the
//! component names up in the design system's scope, so a component that exists,
//! resolves, and then throws for want of a context provider passes it. The
//! runtime check (`stateRenderStatus`) is fed by a browser, so it reports only
//! while somebody has the canvas open — which for an agent or a CI job is
//! never. `_status.md` said `Status: **OK**` for five states of which three
//! rendered "This state can't render", and the only evidence anywhere was a
//! line in a browser console:
//!
//! ```text
//! Error: `FormField` must be used within `Form`
//! ```
//!
//! # Why it is a command and not a loop
//!
//! The audience is agents. A person editing a state has the canvas open and can
//! see the frame; an agent has no eyes. So this runs when asked, and the answer
//! goes back on stdout — no scheduling, no cache invalidation, no question
//! about when it last ran. It also has to answer in seconds, which is why it is
//! a local `node` spawn against a bundle already on disk rather than a queued
//! job on a machine that takes the better part of a minute to wake up.
//!
//! # What it can and cannot see
//!
//! The renderer is `services/journey-worker/src/renderHarness.ts`, unchanged —
//! the same one the journey-import and DS-import agents have used since
//! 2026-05, mounting each state through the bundle's own `frameComponent` and
//! the canvas's router isolation. It catches anything that throws while
//! rendering. It cannot catch effects, layout, or anything that needs a real
//! laid-out page, because there is no browser here; nor a component that
//! silently renders the wrong thing without throwing. `renderHarness.ts` states
//! that boundary in full and this module does not restate it.
//!
//! # The bundle it needs
//!
//! Only a locally built one. `renderDsComponents` resolves a bundle's relative
//! chunks against the directory it was read from, so a design system that
//! code-splits is checkable from the build's kept `dist/` folder
//! (`kept_live_build_dir`) and not
//! over HTTP, where the chunks are separate URLs with no local tree to walk.
//! That covers exactly the libraries most likely to need checking.
//!
//! Peers are compiled into the embedded bundle (`embeddedPeers.ts`) rather than
//! resolved from disk, since there is no `node_modules` beside a `.mjs` inside
//! a binary. That is only possible because issue #280 narrowed a `kind: live`
//! build's externals to the identity set. A design system that repoints a
//! specifier with `peers:`, or a `kind: npm` one that keeps the full set, can
//! still emit a bare import we do not hold — reported as an unreadable bundle
//! rather than as a broken state.

pub mod bundle_source;

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::timeout;

/// The Node bundle, produced by `npm run build:render-check`.
/// If this fails to resolve at `cargo build` time, you haven't built it yet:
/// run the npm command in the repo root and retry.
const RENDER_CHECK_BUNDLE: &str = include_str!("render_check_embedded/render_check.mjs");

/// How long we wait for `node`.
///
/// Loading the bundle is the expensive part and it happens once; each state is
/// then a synchronous render. Measured at ~100 ms for a two-state project
/// against a real design system, so this is generous by two orders of
/// magnitude — sized for a large code-split library on a cold filesystem, not
/// for the common case.
const RENDER_CHECK_TIMEOUT: Duration = Duration::from_secs(120);

/// One state to render.
#[derive(Debug, Clone, Serialize)]
pub struct StateToCheck {
    #[serde(rename = "stateId")]
    pub state_id: String,
    pub name: String,
    pub code: String,
}

/// Why a state failed, as classified by `renderErrors.ts`.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RenderError {
    pub message: String,
    /// `parse_error`, `undefined_access`, `unknown_component`,
    /// `invalid_element_type`, `render_threw`, `bundle_load_failed`.
    pub category: String,
    #[serde(default)]
    pub module: Option<String>,
}

/// One state's verdict.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateRenderResult {
    pub state_id: String,
    pub name: String,
    pub ok: bool,
    #[serde(default)]
    pub error: Option<RenderError>,
}

/// What the Node side reports. Field names match `scripts/renderCheck.ts`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderReport {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub results: Vec<StateRenderResult>,
    /// Set when the bundle itself would not load, so no state was reached.
    /// Distinguished from per-state failure because one cause fans out to N
    /// identical errors and none of them says what threw.
    #[serde(default)]
    pub fatal: Option<RenderFatal>,
    #[serde(default)]
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderFatal {
    pub message: String,
    #[serde(default)]
    pub module: Option<String>,
}

#[derive(Debug)]
pub enum Outcome {
    Ok(Box<RenderReport>),
    /// The check could not run. Never the same as "your states are broken":
    /// no Node on this machine, or no locally built bundle for this design
    /// system, says nothing about the states at all.
    Unavailable { reason: String },
}

/// Render `states` against the design system bundle at `bundle_js`.
///
/// `framework` must match the project's, since the harness picks its renderer
/// from it — React through `renderToStaticMarkup`, Vue through
/// `@vue/server-renderer`.
pub async fn check_states(
    framework: &str,
    bundle_js: &Path,
    states: &[StateToCheck],
) -> Outcome {
    if states.is_empty() {
        return Outcome::Ok(Box::new(RenderReport {
            ok: true,
            ..Default::default()
        }));
    }
    if !bundle_js.exists() {
        return Outcome::Unavailable {
            reason: format!(
                "no locally built bundle at {}. The check renders against the bundle on \
                 disk, so the design system has to have been built on this machine — \
                 `statecraft design-system rebuild <workspace>/<name> --wait`, or open the desktop app and let it rebuild.",
                bundle_js.display()
            ),
        };
    }
    match run_check(framework, bundle_js, states).await {
        Ok(report) => Outcome::Ok(Box::new(report)),
        Err(err) => Outcome::Unavailable {
            reason: format!("{err:#}"),
        },
    }
}

/// Load the bundle in the same browser-like realm the render check uses, and
/// render one empty state. `Ok(Some(message))` means loading the bundle threw,
/// so every frame would fail. `Err` means the check could not run.
///
/// A bundle can build and still fail to load. One example is a plugin that
/// replaces `vue` imports with `window.Vue`, which no frame sets.
pub async fn bundle_load_error(framework: &str, bundle_js: &Path) -> Result<Option<String>, String> {
    let code = if framework == "vue" {
        "<template><span></span></template>"
    } else {
        "<></>"
    };
    let probe = [StateToCheck {
        state_id: "statecraft-load-check".into(),
        name: "Bundle load".into(),
        code: code.into(),
    }];
    match check_states(framework, bundle_js, &probe).await {
        Outcome::Unavailable { reason } => Err(reason),
        Outcome::Ok(report) => Ok(report.fatal.as_ref().map(|f| match f.module.as_deref() {
            Some(m) if !f.message.contains(m) => format!("{} (in {m})", f.message),
            _ => f.message.clone(),
        })),
    }
}

/// The suggestion shown when the bundle fails to load.
pub const BUNDLE_LOAD_SUGGESTION: &str = "Loading the bundle threw before any component rendered, so every frame would fail. \
Look at the module named in the error. If a plugin that only the whole app needs produced it, add the plugin to \
`build.pluginFilter.exclude` in statecraft.yaml. If it is a module that only the server or the app's own page supplies, \
point it at a stub file with `aliases`. If it comes from an export a frame does not need, remove that export from \
`build.entrySource`.";

async fn run_check(
    framework: &str,
    bundle_js: &Path,
    states: &[StateToCheck],
) -> Result<RenderReport> {
    let bundle_path: PathBuf =
        crate::embedded_node::ensure_embedded_bundle("render-check", RENDER_CHECK_BUNDLE).await?;

    let stdin_envelope = serde_json::to_string(&serde_json::json!({
        "framework": framework,
        "bundleJsPath": bundle_js.to_string_lossy(),
        "states": states,
    }))
    .context("building render-check stdin envelope")?;

    // Bare `node`, for the reason `bundle_load_check` gives: this bundle is
    // ours and built for node18, so routing it through a repo's pinned Node
    // would let that repo break our check rather than its own build.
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
            .context("writing stdin to render-check")?;
        drop(stdin);
    }

    let output = match timeout(RENDER_CHECK_TIMEOUT, child.wait_with_output()).await {
        Ok(res) => res.context("awaiting render-check output")?,
        Err(_) => {
            anyhow::bail!(
                "render-check exceeded {}s deadline",
                RENDER_CHECK_TIMEOUT.as_secs()
            );
        }
    };

    // Exit 0 = everything rendered, 1 = something did not (JSON still on
    // stdout), 2 = infra failure (no JSON, reason on stderr).
    if output.status.code() == Some(2) {
        let stderr = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!("render-check reported infra failure (exit 2): {}", stderr.trim());
    }

    let stdout =
        String::from_utf8(output.stdout).context("render-check stdout was not valid UTF-8")?;
    serde_json::from_str::<RenderReport>(stdout.trim())
        .with_context(|| format!("parsing render-check output: {}", stdout.trim()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An absent bundle is `Unavailable`, never a verdict about the states.
    /// The distinction is the whole point: this check exists because something
    /// broken reported OK, and a check that reports broken when it simply could
    /// not look would be the same mistake pointing the other way.
    #[tokio::test]
    async fn a_missing_bundle_is_unavailable_not_a_failure() {
        let outcome = check_states(
            "react",
            Path::new("/nonexistent/dist/bundle.js"),
            &[StateToCheck {
                state_id: "s1".into(),
                name: "One".into(),
                code: "<div />".into(),
            }],
        )
        .await;
        match outcome {
            Outcome::Unavailable { reason } => {
                assert!(reason.contains("no locally built bundle"), "{reason}");
            }
            other => panic!("expected Unavailable, got {other:?}"),
        }
    }

    /// No states is a pass, and must not spawn anything.
    #[tokio::test]
    async fn an_empty_project_passes_without_spawning() {
        let outcome = check_states("react", Path::new("/nonexistent"), &[]).await;
        match outcome {
            Outcome::Ok(report) => assert!(report.ok),
            other => panic!("expected Ok, got {other:?}"),
        }
    }
}
