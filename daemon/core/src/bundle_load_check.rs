//! "Can the bundle we just built actually evaluate?" — Rust side.
//!
//! Issue #275. `vuetifyjs/vuetify` built green, published, reported OK in
//! `_status.md`, and every frame on the canvas was blank. The only signal was
//! `__VUETIFY_VERSION__ is not defined` in a browser console: a module-scope
//! read of a build-time constant our generated Vite config never replaced,
//! because the manifest declared no `defines:`. The repo's own dev server fails
//! identically without it, so the omission was the author's; the defect was
//! that nothing told them.
//!
//! A parser that catches exactly this already existed
//! (`services/journey-worker/src/dsImport/freeIdentifiers.ts`) but ran only
//! under the DS-import agent. The path a real user takes ran
//! `BUILD_TIME_SENTINEL_GLOBALS`, an eight-name lexical scan, and
//! `__VUETIFY_VERSION__` was not one of the eight. The strict check was gated
//! on an agent being present, and an agent is who least needs it.
//!
//! So the same TypeScript is built into `bundle_load_check.mjs`
//! (`npm run build:bundle-load-check`), `include_str!`-ed here, and spawned
//! after every successful live build. Both paths now run one parser, so they
//! cannot give two answers; that divergence was the underlying bug.
//!
//! It answers two questions, because the sweep that found Vuetify found the
//! same symptom from a second cause. `nuxt-ui-dashboard` wrote
//! `import { useState } from 'vue'` (its `#imports` shim opens
//! `export * from 'vue'`, which silently promises every name asked of it), and
//! the browser refuses the whole module: 'vue' does not provide an export
//! named 'useState'. The build was green and the bundle was dead, with no
//! signal in between.
//!
//! ## Tiers
//!
//! Not every undefined name is fatal, and treating them alike would refuse
//! design systems that work. Measured across the 35 emitted bundles on disk,
//! six report free identifiers and all six build and render, because in all
//! six every reference is inside a function body, in a branch that is never
//! taken, or on a name the bundle plants on the global object itself.
//!
//! - **Fatal** — the reference is unconditionally evaluated at module scope, in
//!   a chunk reachable from the entry by static import. It throws before a
//!   component exists. Likewise a named import of a pinned peer that the peer
//!   does not export. The build is refused.
//!   A static import of a Node built-in module (`node:http`, `fs`) in that
//!   closure is fatal too: a browser cannot load one, although Node, where
//!   `project check` renders, can. An `import()` of a built-in is allowed,
//!   because it runs only when the code calls it.
//!   A static import of a bare package that nothing gives the frame is fatal
//!   for the same reason. A package is given when it is a declared peer, in
//!   the frame's import map, or a file under the bundle's `peers/` folder.
//! - **Warn** — the same, but only reachable through a dynamic `import()`. It
//!   throws when that route is opened, which may be never.
//! - **Neither** — a free name inside a function body. Reported in the build
//!   log and nowhere else. The agent path has a runtime probe
//!   (`applyRuntimeProbe`) that clears these; this path structurally cannot, so
//!   we stay quiet rather than ship the noise. On the corpus that costs
//!   nothing: six bundles fire, zero are broken.
//!
//! Mirrors [`crate::state_validator`]'s shape: the same `Outcome` split and the
//! same content-addressed tmp-bundle spill (now shared, in
//! [`crate::embedded_node`]). It differs in two ways: a longer deadline,
//! because this parses a whole chunk graph rather than one state, and a pure
//! [`classify`] so the tier logic is testable without spawning anything.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result};
use serde::Deserialize;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::timeout;

use crate::importer::{BuildWarning, ImportError};

/// The Node bundle, produced by `npm run build:bundle-load-check`.
/// If this fails to resolve at `cargo build` time, you haven't built it yet:
/// run the npm command in the repo root and retry.
const BUNDLE_LOAD_CHECK_BUNDLE: &str =
    include_str!("bundle_load_check_embedded/bundle_load_check.mjs");

/// How long we wait for `node` before giving up.
///
/// Measured worst case in the corpus is `vue3-element-admin`: 135 chunks and
/// ~17 MB, parsed and walked in 3.2 s. 30 s is ten times that, against a build
/// measured in minutes.
const BUNDLE_LOAD_CHECK_TIMEOUT: Duration = Duration::from_secs(30);

/// How many findings a message lists before it says "and N more".
const REPORT_MAX: usize = 12;

/// A name the bundle references and nothing defines.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FreeIdentifier {
    pub name: String,
    pub count: u32,
    #[serde(default)]
    pub module_scope: bool,
    #[serde(default)]
    pub load_fatal: bool,
}

/// A name imported from a pinned peer that the peer does not export.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MissingExport {
    pub module: String,
    pub name: String,
}

/// An import of a Node built-in module, such as `node:http`.
///
/// A browser cannot load a Node built-in. A static import of one in a chunk the
/// entry loads stops the whole bundle loading on the canvas, while a check that
/// renders in Node still passes.
#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodeImport {
    pub module: String,
    /// The chunk that holds the import, relative to the entry's folder.
    pub chunk: String,
    /// The source file that brought the import in, when the bundle says.
    #[serde(default)]
    pub source: Option<String>,
    /// The package `source` belongs to, when it is a built file of another
    /// package with no source map to name its own source file.
    #[serde(default)]
    pub package: Option<String>,
}

impl NodeImport {
    /// "`node:http`, from `src/actions.ts`", or the chunk when the source is unknown.
    fn describe(&self) -> String {
        match (&self.source, &self.package) {
            (Some(source), Some(package)) => {
                format!("`{}`, from `{}` in the package `{}`", self.module, source, package)
            }
            (Some(source), None) => format!("`{}`, from `{}`", self.module, source),
            (None, _) => format!("`{}`, in the built file `{}`", self.module, self.chunk),
        }
    }

    /// Where the import comes from, for a title: the source file, or the
    /// package when the source is one of its built files.
    fn origin(&self) -> Option<String> {
        match (&self.source, &self.package) {
            (Some(_), Some(package)) => Some(format!("the package `{package}`")),
            (Some(source), None) => Some(format!("`{source}`")),
            (None, _) => None,
        }
    }
}

/// The origins of a list of imports for a title, such as "`src/a.ts`" or
/// "`src/a.ts` and `src/b.ts`". `None` when any import has no known origin.
fn origins_for_title(origins: Vec<Option<String>>) -> Option<String> {
    let mut known: Vec<String> = Vec::new();
    for origin in origins {
        let origin = origin?;
        if !known.contains(&origin) {
            known.push(origin);
        }
    }
    if known.is_empty() || known.len() > 3 {
        return None;
    }
    Some(join_names(&known))
}

/// A static import of a bare package that the frame cannot resolve.
///
/// The package is not a declared peer, not in the frame's import map, not a
/// file under the bundle's `peers/` folder and not a Node built-in. The browser
/// refuses the module with "Failed to resolve module specifier".
#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UnprovidedImport {
    pub module: String,
    /// The chunk that holds the import, relative to the entry's folder.
    pub chunk: String,
    /// The source file that brought the import in, when the bundle says.
    #[serde(default)]
    pub source: Option<String>,
}

impl UnprovidedImport {
    /// "`pkg`, from `src/actions.ts`", or the chunk when the source is unknown.
    fn describe(&self) -> String {
        match &self.source {
            Some(source) => format!("`{}`, from `{}`", self.module, source),
            None => format!("`{}`, in the built file `{}`", self.module, self.chunk),
        }
    }
}

/// What the Node side reports. Field names match `bundleLoadCheck.ts`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleLoadReport {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub fatal_identifiers: Vec<FreeIdentifier>,
    #[serde(default)]
    pub fatal_missing_exports: Vec<MissingExport>,
    #[serde(default)]
    pub warn_identifiers: Vec<FreeIdentifier>,
    #[serde(default)]
    pub warn_missing_exports: Vec<MissingExport>,
    #[serde(default)]
    pub fatal_node_imports: Vec<NodeImport>,
    #[serde(default)]
    pub warn_node_imports: Vec<NodeImport>,
    #[serde(default)]
    pub fatal_unprovided_imports: Vec<UnprovidedImport>,
    #[serde(default)]
    pub warn_unprovided_imports: Vec<UnprovidedImport>,
    #[serde(default)]
    pub other_free: Vec<FreeIdentifier>,
    #[serde(default)]
    pub chunks_scanned: u32,
    #[serde(default)]
    pub missing_chunks: u32,
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default)]
    pub skipped: Option<String>,
}

#[derive(Debug)]
pub enum Outcome {
    Ok(Box<BundleLoadReport>),
    InfraError { reason: String },
}

/// Run the check against an emitted bundle.
///
/// `entry_js` is the built `dist/bundle.js`; the scan follows its chunk graph,
/// so a code-split design system is covered too. The lexical scan this replaces
/// never was, because it only ever saw the entry's bytes. `define_keys` are
/// the manifest's `defines:` keys, already substituted by the build and
/// therefore forgiven.
///
/// `overridden_specifiers` are the manifest's `peers:` specifiers. The
/// missing-export half of the check is skipped for those, because the export
/// table it consults (`src/adapters/peerExports.json`) describes the URL the
/// host pins — which is precisely the URL a `peers:` entry says not to use.
/// Same rule as an unrecorded specifier, and the same reason: it is not our
/// URL, so we do not know what it exports.
///
/// `framework` chooses the frame's import map, which decides which bare
/// imports a frame can resolve. `vue_version` is the manifest's `vueVersion:`:
/// the Vue frame has no runtime for a version Statecraft does not ship, unless
/// the bundle brings its own `vue`.
pub async fn check_bundle(
    entry_js: &Path,
    define_keys: &[String],
    overridden_specifiers: &[String],
    framework: crate::importer::bundler::Framework,
    vue_version: Option<&str>,
) -> Outcome {
    match run_check(entry_js, define_keys, overridden_specifiers, framework, vue_version).await {
        Ok(report) => Outcome::Ok(Box::new(report)),
        Err(err) => Outcome::InfraError {
            reason: format!("{err:#}"),
        },
    }
}

async fn run_check(
    entry_js: &Path,
    define_keys: &[String],
    overridden_specifiers: &[String],
    framework: crate::importer::bundler::Framework,
    vue_version: Option<&str>,
) -> Result<BundleLoadReport> {
    let bundle_path: PathBuf =
        crate::embedded_node::ensure_embedded_bundle("bundle-load-check", BUNDLE_LOAD_CHECK_BUNDLE)
            .await?;

    let stdin_envelope = serde_json::to_string(&serde_json::json!({
        "entryJs": entry_js.to_string_lossy(),
        "defineKeys": define_keys,
        "overriddenSpecifiers": overridden_specifiers,
        "framework": framework.as_str(),
        "vueVersion": vue_version,
    }))
    .context("building bundle-load-check stdin envelope")?;

    // Bare `node`, deliberately not `node_manager::build_command`. That routes
    // through the repo's pinned Node version, which is right for running the
    // repo's own toolchain and wrong here: this bundle is ours, built for
    // node18, and a repo pinning something older would break our check rather
    // than its own build. `probe_node_version` has already succeeded by the
    // time a build reaches this point.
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
            .context("writing stdin to bundle-load-check")?;
        drop(stdin);
    }

    let output = match timeout(BUNDLE_LOAD_CHECK_TIMEOUT, child.wait_with_output()).await {
        Ok(res) => res.context("awaiting bundle-load-check output")?,
        Err(_) => {
            anyhow::bail!(
                "bundle-load-check exceeded {}s deadline",
                BUNDLE_LOAD_CHECK_TIMEOUT.as_secs()
            );
        }
    };

    // Exit 0 = nothing fatal, 1 = fatal findings (JSON still on stdout),
    // 2 = infra failure (no JSON, reason on stderr).
    if output.status.code() == Some(2) {
        let stderr = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!(
            "bundle-load-check reported infra failure (exit 2): {}",
            stderr.trim()
        );
    }

    let stdout = String::from_utf8(output.stdout)
        .context("bundle-load-check stdout was not valid UTF-8")?;
    serde_json::from_str::<BundleLoadReport>(stdout.trim())
        .with_context(|| format!("parsing bundle-load-check output: {}", stdout.trim()))
}

/// Does this name look like a build-time constant a toolchain would `define`?
///
/// Used to choose wording, never to decide policy. `__VUETIFY_VERSION__` and
/// `ElMessage` are equally fatal when read at module scope; they just have
/// different fixes, and a message that offers a `defines:` block for
/// `ElMessage` misleads. `BUILD_TIME_SENTINEL_GLOBALS` gated the check itself
/// on name shape, one abstraction level up, and that is why Vuetify shipped
/// broken.
fn looks_like_build_time_constant(name: &str) -> bool {
    let inner = match name.strip_prefix("__").and_then(|n| n.strip_suffix("__")) {
        Some(i) if !i.is_empty() => i,
        _ => return false,
    };
    inner.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        && inner.chars().any(|c| c.is_ascii_uppercase())
}

fn join_names(names: &[String]) -> String {
    if names.len() <= REPORT_MAX {
        return names.join(", ");
    }
    format!(
        "{}, and {} more",
        names[..REPORT_MAX].join(", "),
        names.len() - REPORT_MAX
    )
}

/// Turn a report into either the build-stopping error or a set of warnings.
///
/// Pure: the caller does the I/O, this decides. The split lets the tier rules
/// be tested without a `node` on the machine.
pub fn classify(
    report: &BundleLoadReport,
    build_log: &Path,
) -> std::result::Result<Vec<BuildWarning>, Box<ImportError>> {
    if !report.fatal_node_imports.is_empty() {
        return Err(Box::new(node_import_error(report, build_log)));
    }
    if !report.fatal_unprovided_imports.is_empty() {
        return Err(Box::new(unprovided_import_error(report, build_log)));
    }
    if !report.fatal_identifiers.is_empty() || !report.fatal_missing_exports.is_empty() {
        return Err(Box::new(fatal_error(report, build_log)));
    }

    let mut warnings = Vec::new();

    if !report.warn_node_imports.is_empty() {
        let list: Vec<String> = report.warn_node_imports.iter().map(NodeImport::describe).collect();
        warnings.push(BuildWarning::new(
            "bundle_node_import",
            format!(
                "A part of the bundle that loads later imports a Node built-in module: {}. \
                 Browsers cannot load Node built-ins, so that part fails to load on the canvas \
                 when something opens it, such as a route or a tab. Stop importing the module \
                 in code the design system's components use.",
                join_names(&list)
            ),
        ));
    }

    if !report.warn_unprovided_imports.is_empty() {
        let list: Vec<String> =
            report.warn_unprovided_imports.iter().map(UnprovidedImport::describe).collect();
        warnings.push(BuildWarning::new(
            "bundle_unprovided_import",
            format!(
                "A part of the bundle that loads later imports a package the canvas cannot \
                 find: {}. That part fails to load on the canvas when something opens it, such \
                 as a route or a tab. Build the package so the bundle includes it, or declare \
                 it under `peers:` in statecraft.yaml.",
                join_names(&list)
            ),
        ));
    }

    if !report.warn_identifiers.is_empty() || !report.warn_missing_exports.is_empty() {
        let mut parts = Vec::new();
        if !report.warn_identifiers.is_empty() {
            let names: Vec<String> = report
                .warn_identifiers
                .iter()
                .map(|f| format!("`{}`", f.name))
                .collect();
            parts.push(format!(
                "reads {} at module scope",
                join_names(&names)
            ));
        }
        if !report.warn_missing_exports.is_empty() {
            let names: Vec<String> = report
                .warn_missing_exports
                .iter()
                .map(|m| format!("`{}` from `{}`", m.name, m.module))
                .collect();
            parts.push(format!("imports {}", join_names(&names)));
        }
        warnings.push(BuildWarning::new(
            "bundle_load_risk",
            format!(
                "A chunk the bundle loads LAZILY {} — names nothing defines. The design system \
                 loads and renders, and then throws `X is not defined` the first time something \
                 pulls that chunk in, which is usually a route or a tab. Nothing else reports \
                 this, because the build is genuinely fine and the entry chunk is genuinely \
                 clean. Same fixes as the fatal case: a missing `defines:` key, a build plugin \
                 the repo runs and `build.pluginsSource:` does not, or a global the app's own \
                 `index.html` supplied.",
                parts.join(" and ")
            ),
        ));
    }

    if report.missing_chunks > 0 {
        warnings.push(BuildWarning::new(
            "bundle_load_check_partial",
            format!(
                "The bundle-load check could not read {} of the bundle's chunks, so it covered \
                 only part of it. Treat a clean result as \"not checked\" rather than \"nothing \
                 found\".",
                report.missing_chunks
            ),
        ));
    }

    if let Some(reason) = &report.skipped {
        warnings.push(scan_unavailable_warning(reason));
    }

    Ok(warnings)
}

/// Name the source file of each Node built-in import the check could trace
/// only to a built file. The build driver writes `node-imports.json` to the
/// scratch folder while it builds with Vite, Rollup or tsdown: the repo file
/// that imports each built-in, keyed without the `node:` prefix. Live builds
/// make no source map, so a bare `import "node:http"` hoisted above every
/// module's code is otherwise named only as `bundle.js`. A missing or
/// unreadable file changes nothing.
pub fn fill_node_import_sources(report: &mut BundleLoadReport, scratch: &Path) {
    let Ok(text) = std::fs::read_to_string(scratch.join("node-imports.json")) else {
        return;
    };
    /// A record is the file, or the file with the built file a source map
    /// mapped it from (`from`) or the package of a built file (`package`).
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Recorded {
        File(String),
        Detailed {
            source: String,
            #[serde(default)]
            package: Option<String>,
            #[serde(default)]
            from: Option<String>,
        },
    }
    let Ok(sources) = serde_json::from_str::<std::collections::BTreeMap<String, Recorded>>(&text) else {
        return;
    };
    for import in report.fatal_node_imports.iter_mut().chain(report.warn_node_imports.iter_mut()) {
        let key = import.module.strip_prefix("node:").unwrap_or(&import.module);
        match sources.get(key) {
            Some(Recorded::File(source)) if import.source.is_none() && !source.is_empty() => {
                import.source = Some(source.clone());
            }
            Some(Recorded::Detailed { source, package, from }) if !source.is_empty() => {
                // The bundle's `//#region` comments name a built file. The
                // record says more about that same file, so it replaces it.
                let same_file = import.source.is_none()
                    || import.source.as_deref() == Some(source.as_str())
                    || (from.is_some() && import.source.as_deref() == from.as_deref());
                if same_file {
                    import.source = Some(source.clone());
                    import.package = package.clone().filter(|p| !p.is_empty());
                }
            }
            _ => {}
        }
    }
}

/// `text` with its first letter in upper case, as a title starting "the
/// package" needs.
fn capitalise_first(text: String) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) if first.is_lowercase() => first.to_uppercase().chain(chars).collect(),
        _ => text,
    }
}

/// The check could not run. This never fails a build, but it is never silent
/// either: an unreported no-op is what issue #275 cost.
pub fn scan_unavailable_warning(reason: &str) -> BuildWarning {
    BuildWarning::new(
        "bundle_load_check_skipped",
        format!(
            "The bundle-load check did not run ({reason}), so nothing verified that the emitted \
             bundle can evaluate. The build itself is unaffected. This is reported rather than \
             swallowed because a check that silently does not run looks exactly like a check \
             that passed."
        ),
    )
}

/// A static import of a Node built-in in a chunk the entry loads.
///
/// Reported on its own, ahead of any other finding: the browser refuses the
/// bundle before any other problem in it can show.
fn node_import_error(report: &BundleLoadReport, build_log: &Path) -> ImportError {
    let imports = &report.fatal_node_imports;
    let list: Vec<String> = imports.iter().map(NodeImport::describe).collect();
    // The editor's row shows the title, so it names where the import is.
    let origin = origins_for_title(imports.iter().map(NodeImport::origin).collect());
    let title = match (imports.len(), origin) {
        (1, Some(origin)) => format!("{origin} imports the Node built-in module `{}`", imports[0].module),
        (1, None) => format!("Bundle imports the Node built-in module `{}`", imports[0].module),
        (n, Some(origin)) => format!("{origin} import {n} Node built-in modules"),
        (n, None) => format!("Bundle imports {n} Node built-in modules"),
    };
    let title = capitalise_first(title);
    let detail = format!(
        "The bundle imports {}. Browsers cannot load Node built-in modules, so the canvas \
         cannot load the bundle and no component renders. `statecraft project check` renders \
         in Node, which has these modules, so it does not show this problem.",
        join_names(&list)
    );
    let suggestion = "Stop importing the module in code the design system's components use. \
         It often comes from a shared package that mixes browser code with server code, such as \
         an API client. Import only the browser part of that package, or move the server code \
         into its own file. Code that loads the module with `await import('node:…')` inside a \
         function is allowed, because it runs only when the function is called."
        .to_string();
    ImportError {
        command: None,
        title,
        detail,
        suggestion: Some(suggestion),
        log_path: Some(build_log.to_path_buf()),
    }
}

/// A static import of a bare package that nothing gives the frame, in a chunk
/// the entry loads.
fn unprovided_import_error(report: &BundleLoadReport, build_log: &Path) -> ImportError {
    let imports = &report.fatal_unprovided_imports;
    let list: Vec<String> = imports.iter().map(UnprovidedImport::describe).collect();
    // The editor's row shows the title, so it names where the import is.
    let origin = origins_for_title(imports.iter().map(|i| i.source.as_ref().map(|s| format!("`{s}`"))).collect());
    let title = match (imports.len(), origin) {
        (1, Some(origin)) => format!("{origin} imports `{}`, which the canvas cannot find", imports[0].module),
        (1, None) => format!("Bundle imports `{}`, which the canvas cannot find", imports[0].module),
        (n, Some(origin)) => format!("{origin} import {n} packages the canvas cannot find"),
        (n, None) => format!("Bundle imports {n} packages the canvas cannot find"),
    };
    let detail = format!(
        "The bundle imports {}. The build left the import in place instead of including the \
         package, and the canvas has no address for it. The browser stops loading the bundle \
         with \"Failed to resolve module specifier\", so no component renders.",
        join_names(&list)
    );
    let suggestion = "If the package is part of your repo, such as a workspace package, build \
         it first so its built files exist, then build the design system again. If the bundle \
         is meant to load the package from an address, declare it under `peers:` in \
         statecraft.yaml."
        .to_string();
    ImportError {
        command: None,
        title,
        detail,
        suggestion: Some(suggestion),
        log_path: Some(build_log.to_path_buf()),
    }
}

fn fatal_error(report: &BundleLoadReport, build_log: &Path) -> ImportError {
    let ids: Vec<&str> = report
        .fatal_identifiers
        .iter()
        .map(|f| f.name.as_str())
        .collect();
    let missing = &report.fatal_missing_exports;

    let title = match (ids.len(), missing.len()) {
        (0, _) => "Bundle imports names its dependencies do not export".to_string(),
        (1, 0) => format!("Bundle references undefined build-time global `{}`", ids[0]),
        (_, 0) => format!("Bundle references {} undefined globals", ids.len()),
        _ => "Bundle cannot evaluate: undefined globals and missing exports".to_string(),
    };

    let mut detail = String::new();
    if !ids.is_empty() {
        let quoted: Vec<String> = ids.iter().map(|n| format!("`{n}`")).collect();
        let (defines_it, complete) = if ids.len() == 1 {
            ("it", "")
        } else {
            (
                "them",
                " This is the COMPLETE set for this build: a ReferenceError stops at the first \
                 name, so fixing them one at a time costs a full build each.",
            )
        };
        detail.push_str(&format!(
            "The built bundle reads {} at module scope but nothing defines {defines_it}, so it \
             throws `{} is not defined` the moment the canvas loads — nothing renders.{complete}",
            join_names(&quoted),
            ids[0],
        ));
    }
    if !missing.is_empty() {
        if !detail.is_empty() {
            detail.push_str("\n\n");
        }
        let quoted: Vec<String> = missing
            .iter()
            .map(|m| format!("`{}` from `{}`", m.name, m.module))
            .collect();
        detail.push_str(&format!(
            "The bundle imports {} — names those modules do not export. The canvas loads the \
             bundle as an ES module, so the browser refuses the whole module with \"does not \
             provide an export named '{}'\" and no component renders.",
            join_names(&quoted),
            missing[0].name,
        ));
    }

    let mut suggestion = String::new();
    let sentinels: Vec<&str> = ids
        .iter()
        .copied()
        .filter(|n| looks_like_build_time_constant(n))
        .collect();
    let others: Vec<&str> = ids
        .iter()
        .copied()
        .filter(|n| !looks_like_build_time_constant(n))
        .collect();

    if !sentinels.is_empty() {
        suggestion.push_str("Add them to the manifest's `defines:` block:\n\ndefines:\n");
        for name in &sentinels {
            suggestion.push_str(&format!("  - key: {name}\n    value: \"false\"\n"));
        }
        suggestion.push_str(
            "\nDeclare the value your build expects — Statecraft won't guess it, and the value \
             is embedded VERBATIM, so a string needs its own quotes inside it \
             (`value: '\"3.5.25\"'`).",
        );
    }
    if !others.is_empty() {
        if !suggestion.is_empty() {
            suggestion.push_str("\n\n");
        }
        suggestion.push_str(&format!(
            "{} {} not a build-time constant, so {} has one of two causes with two different \
             fixes. Either the repo's own build applies a transform ours does not — an \
             auto-import plugin is the usual one — in which case carry that plugin over with \
             `build.pluginsSource:`; or the app's own `index.html` supplied it with a script \
             tag, in which case declare it in `build.frameSource:` or drop the component that \
             needs it.",
            join_names(&others.iter().map(|n| format!("`{n}`")).collect::<Vec<_>>()),
            if others.len() == 1 { "is" } else { "are" },
            if others.len() == 1 { "it" } else { "they" },
        ));
    }
    if !missing.is_empty() {
        if !suggestion.is_empty() {
            suggestion.push_str("\n\n");
        }
        suggestion.push_str(
            "For the missing exports: the name is imported from a package the canvas provides \
             at a pinned URL, and that URL does not export it. A shim that opens `export * from \
             '<pkg>'` is the usual cause — a star re-export silently promises every name asked \
             of it. Define the name in the shim, or stop importing it.",
        );
    }

    ImportError {
        command: None,
        title,
        detail,
        suggestion: Some(suggestion),
        log_path: Some(build_log.to_path_buf()),
    }
}

#[cfg(test)]
mod tests;
