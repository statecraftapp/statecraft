//! Hybrid local MCP tools served directly by `statecraft mcp` over stdio.
//!
//! Project and state tools execute on the Convex deployment via `mcp:rpc`, while
//! local repository inspection, Vite bundling (reusing existing `node_modules`),
//! headless component render verification, and live design-system publishing
//! execute locally on the developer's machine and upload compiled bundles to the
//! active deployment (either local or team server).

use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use statecraft_sync_core::convex_client::{
    BuildStateUpdate, BundleAssetUpload, ConvexHttpClient, DesignSystemStatus, WorkspaceSummary,
};
use statecraft_sync_core::folder_sources::{self, FolderSourceEntry};
use statecraft_sync_core::importer::bundler::{
    build_live_bundle, scan_manifest_aware_warnings, scratch_dir_for, LiveBundleSpec,
    LIVE_SCRATCH_DIR,
};
use statecraft_sync_core::importer::uploader::{
    check_bundle_asset_count, check_bundle_size, check_bundle_total_size,
};
use statecraft_sync_core::importer::{BuildWarning, ImportError};
use statecraft_sync_core::live_source::build_loop::{max_mtime_under, write_build_marker};
use statecraft_sync_core::live_source::init::{init_live, InitLiveArgs, ManifestSource};
use statecraft_sync_core::live_source::manifest::{
    load_manifest, rewrite_import_seed_preamble, strip_ci_only_blocks, Manifest,
};
use statecraft_sync_core::live_source::{
    registry, row_schema_check, scope_detect, sidecar, yaml_is_live_source,
};
use statecraft_sync_core::render_check::{self, StateToCheck};

const PROTOCOL_VERSIONS: [&str; 4] = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];

const LOCAL_INSTRUCTIONS_SUFFIX: &str = "\
Local design-system import tools run directly on this machine: call `design_system_guide` first for the exact `statecraft.yaml` schema, author `statecraft.yaml` in the repository, run `check_local_design_system` to verify YAML schema + Vite bundle + headless component rendering (reusing existing `node_modules`), and once clean call `publish_local_design_system` to publish and register live rebuilds.";

pub fn is_local_tool(name: &str) -> bool {
    matches!(
        name,
        "design_system_guide"
            | "check_local_design_system"
            | "publish_local_design_system"
            | "list_local_design_systems"
    )
}

pub fn local_tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "design_system_guide",
            "title": "Design system manifest guide",
            "description": "Read the exact `statecraft.yaml` authoring guide and schema rules before importing a local repository's components into Statecraft.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        }),
        json!({
            "name": "check_local_design_system",
            "title": "Check local design system",
            "description": "Validate a local `statecraft.yaml` against the canvas schema, build the Vite bundle (reusing existing `node_modules`), verify `scope:` exports, and headlessly render every component snippet to catch missing providers or broken props before publishing.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "manifestPath": {
                        "type": "string",
                        "description": "Path to `statecraft.yaml` (absolute or relative to current directory)."
                    },
                    "slug": {
                        "type": "string",
                        "description": "Optional 3-32 char lowercase kebab-case slug override (defaults to `slug:` in `statecraft.yaml` or the repository folder name)."
                    }
                },
                "required": ["manifestPath"]
            }
        }),
        json!({
            "name": "publish_local_design_system",
            "title": "Publish local design system",
            "description": "Run `check_local_design_system`, register the repository for continuous live rebuilds on this machine, and upload the compiled JS/CSS bundle + component catalog to Statecraft so the editor opens ready to design.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "manifestPath": {
                        "type": "string",
                        "description": "Path to `statecraft.yaml` (absolute or relative to current directory)."
                    },
                    "slug": {
                        "type": "string",
                        "description": "3-32 char lowercase kebab-case design-system slug (defaults to `slug:` in `statecraft.yaml`)."
                    },
                    "workspaceId": {
                        "type": "string",
                        "description": "Workspace ID or slug from `list_workspaces`. Optional when the signed-in account belongs to a single workspace."
                    },
                    "repoRoot": {
                        "type": "string",
                        "description": "Optional repository root path. Defaults to the directory containing `manifestPath`."
                    },
                    "allowRenderFailures": {
                        "type": "boolean",
                        "description": "Publish even if a subset of component snippets threw during headless render verification (defaults to false; fix providers or snippets first whenever possible)."
                    },
                    "clearPendingEdits": {
                        "type": "boolean",
                        "description": "Clear pending visual component edits on this design system after publishing (defaults to false; set to true only after porting pending component edits into the repository source files)."
                    }
                },
                "required": ["manifestPath"]
            }
        }),
        json!({
            "name": "list_local_design_systems",
            "title": "List local design systems",
            "description": "List `kind: live` design systems registered on this machine (`live-sources.json` and `.statecraft/live.json`).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspaceId": {
                        "type": "string",
                        "description": "Optional workspace ID filter."
                    }
                }
            }
        }),
    ]
}

pub fn augment_initialize_reply(mut reply: Value) -> Value {
    if let Some(instructions) = reply
        .get_mut("result")
        .and_then(Value::as_object_mut)
        .and_then(|res| res.get_mut("instructions"))
    {
        if let Some(existing) = instructions.as_str() {
            *instructions = Value::String(format!("{existing} {LOCAL_INSTRUCTIONS_SUFFIX}"));
        }
    }
    reply
}

pub fn local_initialize_reply(id: Value, params: Option<&Value>) -> Value {
    let asked = params
        .and_then(|p| p.get("protocolVersion"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let version = if PROTOCOL_VERSIONS.contains(&asked) {
        asked
    } else {
        PROTOCOL_VERSIONS[0]
    };
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "protocolVersion": version,
            "capabilities": { "tools": {} },
            "serverInfo": {
                "name": "statecraft",
                "title": "Statecraft",
                "version": env!("CARGO_PKG_VERSION"),
            },
            "instructions": format!(
                "Statecraft holds multi-screen product journeys built from a real component library. {LOCAL_INSTRUCTIONS_SUFFIX}"
            ),
        }
    })
}

pub fn augment_tools_list_reply(mut reply: Value) -> Value {
    if let Some(tools) = reply
        .get_mut("result")
        .and_then(Value::as_object_mut)
        .and_then(|res| res.get_mut("tools"))
        .and_then(Value::as_array_mut)
    {
        tools.extend(local_tool_definitions());
    }
    reply
}

pub async fn call_local_tool<F>(
    name: &str,
    args: &Value,
    resolve_client: F,
    signal_sync: fn(),
) -> Value
where
    F: std::future::Future<Output = Result<ConvexHttpClient>>,
{
    match name {
        "design_system_guide" => tool_ok(DESIGN_SYSTEM_GUIDE.to_string(), None),
        "list_local_design_systems" => match run_list_local(args) {
            Ok((summary, structured)) => tool_ok(summary, Some(structured)),
            Err(err) => tool_err(format!("{err:#}"), None),
        },
        "check_local_design_system" => match run_check_tool(args).await {
            Ok((ok, summary, structured)) => {
                if ok {
                    tool_ok(summary, Some(structured))
                } else {
                    tool_err(summary, Some(structured))
                }
            }
            Err(err) => tool_err(format!("{err:#}"), None),
        },
        "publish_local_design_system" => {
            let client = match resolve_client.await {
                Ok(c) => c,
                Err(err) => return tool_err(format!("{err:#}"), None),
            };
            match run_publish_tool(&client, args, signal_sync).await {
                Ok((ok, summary, structured)) => {
                    if ok {
                        tool_ok(summary, Some(structured))
                    } else {
                        tool_err(summary, Some(structured))
                    }
                }
                Err(err) => tool_err(format!("{err:#}"), None),
            }
        }
        other => tool_err(format!("Unknown local tool `{other}`."), None),
    }
}

fn tool_ok(text: String, structured: Option<Value>) -> Value {
    let mut out = json!({
        "content": [{ "type": "text", "text": text }],
    });
    if let Some(s) = structured {
        out["structuredContent"] = s;
    }
    out
}

fn tool_err(text: String, structured: Option<Value>) -> Value {
    let mut out = json!({
        "content": [{ "type": "text", "text": text }],
        "isError": true,
    });
    if let Some(s) = structured {
        out["structuredContent"] = s;
    }
    out
}

fn now_epoch_ms_f64() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

fn now_epoch_ms_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn sanitize_slug_fallback(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    let mut slug = if trimmed.len() < 3 {
        format!("{trimmed}-ui").trim_matches('-').to_string()
    } else {
        trimmed
    };
    if slug.len() < 3 {
        slug = "app-ui".to_string();
    }
    if slug.len() > 32 {
        slug.truncate(32);
        slug = slug.trim_end_matches('-').to_string();
    }
    slug
}

fn resolve_manifest_path(raw: &str) -> Result<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("`manifestPath` is required (path to `statecraft.yaml`).");
    }
    let candidate = PathBuf::from(trimmed);
    let abs = if candidate.is_absolute() {
        candidate
    } else {
        std::env::current_dir()
            .context("resolving current working directory")?
            .join(candidate)
    };
    if abs.is_dir() {
        let joined = abs.join("statecraft.yaml");
        if joined.is_file() {
            return Ok(joined.canonicalize().unwrap_or(joined));
        }
        bail!(
            "`{}` is a directory with no `statecraft.yaml` inside. Author `{}` first (call `design_system_guide` for the exact schema).",
            abs.display(),
            joined.display()
        );
    }
    if !abs.is_file() {
        bail!(
            "No manifest file found at `{}`. Write `statecraft.yaml` first (call `design_system_guide` for the schema).",
            abs.display()
        );
    }
    Ok(abs.canonicalize().unwrap_or(abs))
}

struct CheckedBundle {
    manifest: Manifest,
    manifest_dir: PathBuf,
    scratch: PathBuf,
    slug: String,
    row_yaml: String,
    has_frame: bool,
    js_bytes: Vec<u8>,
    css_bytes: Option<Vec<u8>>,
    assets: Vec<statecraft_sync_core::importer::bundler::BundleAsset>,
    is_multi_asset: bool,
    total_asset_bytes: usize,
    content_hash: String,
    js_hash: String,
    css_hash: Option<String>,
    bundle_exports: Vec<String>,
    warnings: Vec<BuildWarning>,
    component_count: usize,
    render_summary: RenderSummary,
    duration_ms: u128,
}

#[derive(Clone)]
struct RenderSummary {
    ran: bool,
    unavailable_reason: Option<String>,
    fatal: Option<String>,
    total: usize,
    passed: usize,
    failed: Vec<RenderFailureItem>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RenderFailureItem {
    name: String,
    category: String,
    message: String,
    module: Option<String>,
}

impl RenderSummary {
    fn to_json(&self) -> Value {
        json!({
            "ran": self.ran,
            "unavailableReason": self.unavailable_reason,
            "fatal": self.fatal,
            "total": self.total,
            "passed": self.passed,
            "failedCount": self.failed.len(),
            "failures": self.failed,
        })
    }
}

enum CheckFailure {
    Failed { summary: String, structured: Value },
}

async fn check_manifest_and_build(
    manifest_abs: &Path,
    slug_override: Option<&str>,
) -> std::result::Result<CheckedBundle, CheckFailure> {
    let started = Instant::now();
    let manifest = match load_manifest(manifest_abs) {
        Ok(m) => m,
        Err(err) => {
            let msg = format!(
                "Manifest parse error in `{}`:\n{err}\n\nCall `design_system_guide` to review the `build:` and `source: {{ live: true }}` format.",
                manifest_abs.display()
            );
            return Err(CheckFailure::Failed {
                summary: msg.clone(),
                structured: json!({
                    "ok": false,
                    "stage": "manifest_parse",
                    "error": err.to_string(),
                }),
            });
        }
    };

    if !yaml_is_live_source(&manifest.yaml) {
        let msg = format!(
            "`{}` must declare `source: {{ live: true }}` (or `source:\\n  kind: live`) for local component bundles.",
            manifest_abs.display()
        );
        return Err(CheckFailure::Failed {
            summary: msg,
            structured: json!({
                "ok": false,
                "stage": "source_kind",
            }),
        });
    }

    let manifest_dir = manifest
        .path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));

    let fallback_dir_name = manifest_dir
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("design-system");
    let slug = slug_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| manifest.slug.clone())
        .unwrap_or_else(|| sanitize_slug_fallback(fallback_dir_name));

    let row_yaml = rewrite_import_seed_preamble(&strip_ci_only_blocks(&manifest.yaml));
    let mut warnings: Vec<BuildWarning> = manifest.warnings.clone();

    match row_schema_check::check_row_yaml(&row_yaml).await {
        row_schema_check::RowSchemaVerdict::Ok { warnings: w } => warnings.extend(w),
        row_schema_check::RowSchemaVerdict::Invalid(failure) => {
            let summary = format!(
                "Canvas schema validation failed for `{}`:\n\n{}\n\n\
                 Common fixes:\n\
                 - `components[]` requires `label`, `tagName`, `category`, and `snippet`.\n\
                 - `components[].props[].type` accepts only `string | number | boolean | expression | color | token | icon` (use `type: string` with `options: [{{ label, value }}]` for enums).\n\
                 - Use `defaultValue:` (not `default:`) on prop definitions.",
                manifest_abs.display(),
                failure.summary
            );
            return Err(CheckFailure::Failed {
                summary,
                structured: json!({
                    "ok": false,
                    "stage": "row_schema",
                    "slug": slug,
                    "error": failure.summary,
                }),
            });
        }
        row_schema_check::RowSchemaVerdict::Unavailable { reason } => {
            warnings.push(row_schema_check::unavailable_warning(&reason));
        }
    }

    let scratch = scratch_dir_for(
        &manifest_dir,
        manifest.install.install_cwd.as_deref(),
        &slug,
        LIVE_SCRATCH_DIR,
    );
    let inputs = manifest.bundle_inputs();
    let has_frame = inputs.frame_abs.is_some() || inputs.frame_source.is_some();
    let css_engine = inputs
        .css_engine_id
        .as_deref()
        .and_then(statecraft_sync_core::importer::css_engines::lookup);
    let run_install_scripts = inputs.install.run_install_scripts;

    let artifacts = match build_live_bundle(
        LiveBundleSpec {
            repo_root: &manifest_dir,
            scratch: scratch.clone(),
            entry_abs: inputs.entry_abs.clone(),
            entry_source: inputs.entry_source.clone(),
            frame_abs: inputs.frame_abs.clone(),
            frame_source: inputs.frame_source.clone(),
            frame_language: inputs.frame_language.clone(),
            frame_install_abs: inputs.frame_install_abs.clone(),
            frame_install_source: inputs.frame_install_source.clone(),
            plugins_abs: inputs.plugins_abs.clone(),
            plugins_source: inputs.plugins_source.clone(),
            extra_packages: inputs.extra_packages.clone(),
            user_peers: &inputs.user_peers,
            framework: inputs.framework,
            vue_version: inputs.vue_version.clone(),
            install: inputs.install.clone(),
            scss_shared: inputs.scss_shared.clone(),
            scss_load_paths: inputs.scss_load_paths.clone(),
            aliases: inputs.aliases.clone(),
            resolve_conditions: inputs.resolve_conditions.clone(),
            tailwind_mode: inputs.tailwind_mode,
            tailwind_globals_css: inputs.tailwind_globals_css.clone(),
            tailwind_config: inputs.tailwind_config.clone(),
            tailwind_content: inputs.tailwind_content.clone(),
            css_engine,
            panda_config: inputs.panda_config.clone(),
            css_engine_imports: inputs.css_engine_imports.clone(),
            css_engine_imports_replace_defaults: inputs.css_engine_imports_replace_defaults,
            unocss_build: inputs.unocss_build.clone(),
            unocss_extra_safelist: manifest.unocss_extra_safelist.clone(),
            defines: &inputs.defines,
            sourcemap: true,
        },
        run_install_scripts,
        None,
    )
    .await
    {
        Ok(a) => a,
        Err(import_err) => {
            let summary = format_import_error(&import_err);
            return Err(CheckFailure::Failed {
                summary,
                structured: json!({
                    "ok": false,
                    "stage": "vite_build",
                    "slug": slug,
                    "error": {
                        "title": import_err.title,
                        "detail": import_err.detail,
                        "suggestion": import_err.suggestion,
                        "logPath": import_err.log_path.as_ref().map(|p| p.display().to_string()),
                    }
                }),
            });
        }
    };

    warnings.extend(artifacts.warnings.iter().cloned());

    let bundle_exports = match std::str::from_utf8(&artifacts.js_bytes) {
        Ok(s) => scope_detect::extract_named_exports(s),
        Err(_) => Vec::new(),
    };

    let missing_scope: Vec<String> = manifest
        .scope
        .iter()
        .filter(|name| !bundle_exports.iter().any(|e| e == *name))
        .cloned()
        .collect();
    if !missing_scope.is_empty() {
        let preview_exports: Vec<&str> = bundle_exports.iter().take(40).map(String::as_str).collect();
        let summary = format!(
            "Scope mismatch: `scope:` declares {} identifier(s) not exported by the built bundle: {}.\n\
             Bundle named exports ({} total): {}{}\n\n\
             Fix `build.entry` / `build.entrySource` so those components are exported by name, or remove non-exported names from `scope:` and `components:`.",
            missing_scope.len(),
            missing_scope.join(", "),
            bundle_exports.len(),
            preview_exports.join(", "),
            if bundle_exports.len() > 40 { ", …" } else { "" },
        );
        return Err(CheckFailure::Failed {
            summary,
            structured: json!({
                "ok": false,
                "stage": "scope_exports",
                "slug": slug,
                "missingScopeExports": missing_scope,
                "bundleExports": bundle_exports,
            }),
        });
    }

    warnings.extend(scan_manifest_aware_warnings(
        &artifacts.js_bytes,
        artifacts.css_bytes.as_deref(),
        &manifest_dir,
        &manifest.build.entry_abs,
        manifest.build.entry_source.as_deref(),
        &manifest.scope,
        manifest.scope_namespace.as_deref(),
        &bundle_exports,
        &manifest.font_families,
        manifest.has_stylesheets,
    ));

    let is_multi_asset = artifacts.is_multi_asset();
    let total_asset_bytes = artifacts.total_bytes();
    let content_hash = artifacts.content_hash();

    let size_check = if is_multi_asset {
        check_bundle_total_size(total_asset_bytes)
            .and_then(|()| check_bundle_asset_count(artifacts.assets.len()))
    } else {
        check_bundle_size(
            artifacts.js_bytes.len(),
            artifacts.css_bytes.as_deref().map_or(0, <[u8]>::len),
        )
    };
    if let Err(import_err) = size_check {
        let summary = format_import_error(&import_err);
        return Err(CheckFailure::Failed {
            summary,
            structured: json!({
                "ok": false,
                "stage": "bundle_size",
                "slug": slug,
                "jsBytes": artifacts.js_bytes.len(),
                "cssBytes": artifacts.css_bytes.as_ref().map(Vec::len),
                "error": import_err.detail,
            }),
        });
    }

    let framework_str = manifest.build.framework.as_str();
    let (states_to_check, component_count) =
        extract_component_states(&row_yaml, &manifest.scope, framework_str);
    let bundle_js_path = scratch.join("dist").join("bundle.js");
    let render_summary = run_headless_render_check(framework_str, &bundle_js_path, &states_to_check).await;

    let js_hash = format!("{:x}", Sha256::digest(&artifacts.js_bytes));
    let css_hash = artifacts
        .css_bytes
        .as_ref()
        .map(|b| format!("{:x}", Sha256::digest(b)));

    Ok(CheckedBundle {
        manifest,
        manifest_dir,
        scratch,
        slug,
        row_yaml,
        has_frame,
        js_bytes: artifacts.js_bytes,
        css_bytes: artifacts.css_bytes,
        assets: artifacts.assets,
        is_multi_asset,
        total_asset_bytes,
        content_hash,
        js_hash,
        css_hash,
        bundle_exports,
        warnings,
        component_count,
        render_summary,
        duration_ms: started.elapsed().as_millis(),
    })
}

fn format_import_error(err: &ImportError) -> String {
    let mut out = format!("{}\n{}", err.title, err.detail);
    if let Some(s) = err.suggestion.as_deref() {
        out.push_str("\n\nSuggestion: ");
        out.push_str(s);
    }
    if let Some(log_path) = err.log_path.as_ref() {
        out.push_str(&format!("\nFull build log: {}", log_path.display()));
    }
    out
}

fn extract_component_states(
    row_yaml: &str,
    scope: &[String],
    framework: &str,
) -> (Vec<StateToCheck>, usize) {
    let mut states = Vec::new();
    let mut component_count = 0usize;

    if let Ok(doc) = serde_yaml::from_str::<serde_yaml::Value>(row_yaml) {
        if let Some(items) = doc
            .as_mapping()
            .and_then(|m| m.get(serde_yaml::Value::String("components".into())))
            .and_then(serde_yaml::Value::as_sequence)
        {
            component_count = items.len();
            for (idx, item) in items.iter().enumerate() {
                let Some(map) = item.as_mapping() else {
                    continue;
                };
                let str_field = |k: &str| -> Option<&str> {
                    map.get(serde_yaml::Value::String(k.into()))
                        .and_then(serde_yaml::Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                };
                let name = str_field("tagName")
                    .or_else(|| str_field("label"))
                    .unwrap_or("Component");
                let Some(raw_snippet) = str_field("snippet") else {
                    continue;
                };
                let code = normalize_snippet_for_harness(raw_snippet, framework);
                states.push(StateToCheck {
                    state_id: format!("component-{idx}-{name}"),
                    name: name.to_string(),
                    code,
                });
            }
        }
    }

    if states.is_empty() {
        for (idx, ident) in scope.iter().enumerate() {
            if ident
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_uppercase())
            {
                let snippet = format!("<{ident} />");
                states.push(StateToCheck {
                    state_id: format!("scope-{idx}-{ident}"),
                    name: ident.clone(),
                    code: normalize_snippet_for_harness(&snippet, framework),
                });
            }
        }
    }

    (states, component_count)
}

fn normalize_snippet_for_harness(snippet: &str, framework: &str) -> String {
    let trimmed = snippet.trim();
    if framework == "vue" {
        if trimmed.contains("<template") {
            trimmed.to_string()
        } else {
            format!("<template>\n{trimmed}\n</template>")
        }
    } else {
        // Wrap multi-line / multi-sibling JSX in a fragment only if needed; a
        // fragment `<>...</>` safely wraps both single and sibling JSX elements
        // inside `(() => (<>...</>))`.
        format!("<>{trimmed}</>")
    }
}

async fn run_headless_render_check(
    framework: &str,
    bundle_js_path: &Path,
    states: &[StateToCheck],
) -> RenderSummary {
    if states.is_empty() {
        return RenderSummary {
            ran: true,
            unavailable_reason: None,
            fatal: None,
            total: 0,
            passed: 0,
            failed: Vec::new(),
        };
    }

    match render_check::check_states(framework, bundle_js_path, states).await {
        render_check::Outcome::Unavailable { reason } => RenderSummary {
            ran: false,
            unavailable_reason: Some(reason),
            fatal: None,
            total: states.len(),
            passed: 0,
            failed: Vec::new(),
        },
        render_check::Outcome::Ok(report) => {
            let fatal = report.fatal.as_ref().map(|f| match f.module.as_deref() {
                Some(m) => format!("{} (in {m})", f.message),
                None => f.message.clone(),
            });
            let mut passed = 0usize;
            let mut failed = Vec::new();
            for res in &report.results {
                if res.ok {
                    passed += 1;
                } else {
                    let (category, message, module) = match res.error.as_ref() {
                        Some(e) => (e.category.clone(), e.message.clone(), e.module.clone()),
                        None => ("render_threw".to_string(), "Unknown render failure".to_string(), None),
                    };
                    failed.push(RenderFailureItem {
                        name: res.name.clone(),
                        category,
                        message,
                        module,
                    });
                }
            }
            RenderSummary {
                ran: true,
                unavailable_reason: None,
                fatal,
                total: states.len(),
                passed,
                failed,
            }
        }
    }
}

fn format_check_report(checked: &CheckedBundle, strict_render: bool) -> (bool, String, Value) {
    let render_blocked = checked.render_summary.fatal.is_some()
        || (strict_render && !checked.render_summary.failed.is_empty());
    let ok = !render_blocked;

    let js_kb = (checked.js_bytes.len() as f64) / 1024.0;
    let css_kb = checked.css_bytes.as_ref().map_or(0.0, |b| (b.len() as f64) / 1024.0);

    let mut lines = Vec::new();
    if ok {
        lines.push(format!(
            "Check passed for `{}` ({}) in {:.1}s.",
            checked.slug,
            checked.manifest.build.framework.as_str(),
            (checked.duration_ms as f64) / 1000.0
        ));
    } else {
        lines.push(format!(
            "Bundle built for `{}` ({:.1}s), but headless component rendering reported errors that must be fixed before publishing.",
            checked.slug,
            (checked.duration_ms as f64) / 1000.0
        ));
    }

    lines.push(format!(
        "- Bundle: {:.1} KB JS, {:.1} KB CSS ({} named exports, {} in `scope:`, {} in `components:`)",
        js_kb,
        css_kb,
        checked.bundle_exports.len(),
        checked.manifest.scope.len(),
        checked.component_count,
    ));

    if checked.render_summary.ran {
        if let Some(fatal) = checked.render_summary.fatal.as_deref() {
            lines.push(format!("- Render check FATAL (bundle evaluation threw): {fatal}"));
        } else {
            lines.push(format!(
                "- Render check: {}/{} component snippets mounted cleanly.",
                checked.render_summary.passed, checked.render_summary.total
            ));
            for f in &checked.render_summary.failed {
                let mod_suffix = f
                    .module
                    .as_deref()
                    .map(|m| format!(" [{m}]"))
                    .unwrap_or_default();
                lines.push(format!("  * {} ({}){}: {}", f.name, f.category, mod_suffix, f.message));
            }
            if !checked.render_summary.failed.is_empty() {
                lines.push(
                    "  Hint: context/provider throws (`useContext`, theme, query client, Pinia, i18n) belong in `build.frame` or inline `build.frameSource`. Missing required prop throws belong in that component's `snippet` in `statecraft.yaml`."
                        .to_string(),
                );
            }
        }
    } else if let Some(reason) = checked.render_summary.unavailable_reason.as_deref() {
        lines.push(format!("- Render check unavailable: {reason}"));
    }

    if !checked.warnings.is_empty() {
        lines.push(format!("- Warnings ({}):", checked.warnings.len()));
        for w in &checked.warnings {
            lines.push(format!("  * [{}] {}", w.code, w.message));
        }
    }

    if checked.component_count == 0 {
        lines.push(
            "- Note: `components:` is currently empty. Populate `components:` with `label`, `tagName`, `category`, `snippet`, and `props` so the canvas palette and Properties Inspector work."
                .to_string(),
        );
    }

    let structured = json!({
        "ok": ok,
        "slug": checked.slug,
        "framework": checked.manifest.build.framework.as_str(),
        "manifestPath": checked.manifest.path.display().to_string(),
        "jsBytes": checked.js_bytes.len(),
        "cssBytes": checked.css_bytes.as_ref().map(Vec::len),
        "isMultiAsset": checked.is_multi_asset,
        "totalAssetBytes": checked.total_asset_bytes,
        "scopeCount": checked.manifest.scope.len(),
        "componentCount": checked.component_count,
        "bundleExports": checked.bundle_exports,
        "warnings": checked.warnings,
        "renderCheck": checked.render_summary.to_json(),
        "durationMs": checked.duration_ms,
    });

    (ok, lines.join("\n"), structured)
}

async fn run_check_tool(args: &Value) -> Result<(bool, String, Value)> {
    let raw_manifest = args
        .get("manifestPath")
        .and_then(Value::as_str)
        .unwrap_or("");
    let slug_override = args.get("slug").and_then(Value::as_str);
    let manifest_abs = resolve_manifest_path(raw_manifest)?;

    match check_manifest_and_build(&manifest_abs, slug_override).await {
        Ok(checked) => Ok(format_check_report(&checked, true)),
        Err(CheckFailure::Failed { summary, structured }) => Ok((false, summary, structured)),
    }
}

async fn resolve_target_workspace(
    client: &ConvexHttpClient,
    hint: Option<&str>,
) -> Result<WorkspaceSummary> {
    let mut workspaces = client.list_my_workspaces().await?;
    if workspaces.is_empty() {
        let _ = client
            .mutation("workspaces:ensurePersonal", serde_json::json!({}))
            .await;
        workspaces = client.list_my_workspaces().await?;
    }
    if workspaces.is_empty() {
        bail!("No workspaces exist for this account yet. Open the Statecraft editor once to create a workspace.");
    }
    if let Some(h) = hint.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(w) = workspaces
            .iter()
            .find(|w| w.id == h || w.slug == h || w.name.eq_ignore_ascii_case(h))
        {
            return Ok(w.clone());
        }
        let avail = workspaces
            .iter()
            .map(|w| format!("{} ({})", w.slug, w.id))
            .collect::<Vec<_>>()
            .join(", ");
        bail!("Workspace `{h}` was not found. Accessible workspaces: {avail}");
    }
    if workspaces.len() == 1 {
        return Ok(workspaces[0].clone());
    }
    let avail = workspaces
        .iter()
        .map(|w| format!("{} ({})", w.slug, w.id))
        .collect::<Vec<_>>()
        .join(", ");
    bail!("Multiple workspaces are accessible ({avail}); pass `workspaceId` explicitly.");
}

async fn run_publish_tool(
    client: &ConvexHttpClient,
    args: &Value,
    signal_sync: fn(),
) -> Result<(bool, String, Value)> {
    let raw_manifest = args
        .get("manifestPath")
        .and_then(Value::as_str)
        .unwrap_or("");
    let slug_override = args.get("slug").and_then(Value::as_str);
    let workspace_hint = args.get("workspaceId").and_then(Value::as_str);
    let allow_render_failures = args
        .get("allowRenderFailures")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let clear_pending_edits = args
        .get("clearPendingEdits")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let manifest_abs = resolve_manifest_path(raw_manifest)?;
    let workspace = resolve_target_workspace(client, workspace_hint).await?;

    let checked = match check_manifest_and_build(&manifest_abs, slug_override).await {
        Ok(c) => c,
        Err(CheckFailure::Failed { summary, structured }) => {
            return Ok((false, summary, structured));
        }
    };

    let (check_ok, check_text, check_structured) =
        format_check_report(&checked, !allow_render_failures);
    if !check_ok {
        return Ok((false, check_text, check_structured));
    }

    let repo_root = match args
        .get("repoRoot")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => {
            let p = PathBuf::from(raw);
            let abs = if p.is_absolute() {
                p
            } else {
                std::env::current_dir()?.join(p)
            };
            abs.canonicalize()
                .with_context(|| format!("resolving repoRoot `{}`", abs.display()))?
        }
        None => checked
            .manifest_dir
            .canonicalize()
            .unwrap_or_else(|_| checked.manifest_dir.clone()),
    };

    // 1. Register / confirm the `kind: live` row + `.statecraft/live.json` +
    //    `live-sources.json` so subsequent edits in the repository rebuild live.
    let init_outcome = init_live(InitLiveArgs {
        client,
        workspace_id: workspace.id.clone(),
        repo_root: repo_root.clone(),
        slug: checked.slug.clone(),
        manifest: ManifestSource::Existing {
            manifest_path: manifest_abs.clone(),
        },
    })
    .await
    .context("registering live design system")?;

    let ds_id = init_outcome.design_system_id.clone();

    // 2. Bind `folder-sources.json` so component editing and local handoff know
    //    which checkout owns this design system on this machine.
    let repo_label = repo_root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&checked.slug)
        .to_string();
    let _ = folder_sources::upsert(FolderSourceEntry {
        workspace_id: workspace.id.clone(),
        design_system_id: ds_id.clone(),
        root: repo_root.clone(),
        manifest_path: init_outcome.manifest_path.clone(),
        label: repo_label,
        recorded_at: now_epoch_ms_i64(),
    });

    // 3. Upload compiled JS + CSS (or multi-asset code-split tree) and rotate
    //    the published bundle pointer immediately so the editor renders now,
    //    without waiting on a separate background sync daemon.
    let started_ms = now_epoch_ms_f64();
    let _ = client
        .record_build_state(
            &ds_id,
            BuildStateUpdate::Starting {
                started_at_ms: started_ms,
                phase: "publish",
                publisher_kind: Some("desktop"),
            },
        )
        .await;

    let js_size = checked.js_bytes.len();
    let css_size = checked.css_bytes.as_ref().map(Vec::len);

    let (js_storage_id, css_storage_id, bundle_assets, content_hash): (
        String,
        Option<String>,
        Option<Vec<BundleAssetUpload>>,
        Option<String>,
    ) = if checked.is_multi_asset {
        let uploaded = client
            .upload_bundle_assets(&workspace.id, checked.assets.clone())
            .await
            .context("uploading code-split bundle assets")?;
        let Some(entry_asset) = uploaded.iter().find(|a| a.path == "bundle.js") else {
            let ids: Vec<String> = uploaded.iter().map(|a| a.storage_id.clone()).collect();
            let _ = client.delete_storage_ids(&workspace.id, &ids).await;
            bail!("Code-split build emitted no `bundle.js` entry asset.");
        };
        let entry_id = entry_asset.storage_id.clone();
        let css_id = uploaded
            .iter()
            .find(|a| a.path == "bundle.css")
            .map(|a| a.storage_id.clone());
        (
            entry_id,
            css_id,
            Some(uploaded),
            Some(checked.content_hash.clone()),
        )
    } else {
        let urls = client
            .generate_bundle_upload_urls(&workspace.id)
            .await
            .context("requesting bundle upload URLs")?;
        let js_id = client
            .put_to_upload_url(&urls.js, "application/javascript", checked.js_bytes.clone())
            .await
            .context("uploading bundle.js")?;
        let css_id = match checked.css_bytes.clone() {
            Some(css) => match client.put_to_upload_url(&urls.css, "text/css", css).await {
                Ok(id) => Some(id),
                Err(err) => {
                    let _ = client.delete_storage_ids(&workspace.id, &[js_id]).await;
                    return Err(err).context("uploading bundle.css");
                }
            },
            None => None,
        };
        (js_id, css_id, None, None)
    };

    if let Err(err) = client
        .publish_live_bundle(
            &ds_id,
            &js_storage_id,
            css_storage_id.as_deref(),
            &checked.js_hash,
            checked.css_hash.as_deref(),
            &checked.bundle_exports,
            Some(checked.row_yaml.as_str()),
            Some(checked.manifest.yaml.as_str()),
            checked.has_frame,
            bundle_assets.as_deref(),
            bundle_assets.as_ref().map(|_| "bundle.js"),
            content_hash.as_deref(),
        )
        .await
    {
        let mut cleanup = vec![js_storage_id];
        if let Some(c) = css_storage_id {
            cleanup.push(c);
        }
        if let Some(assets) = bundle_assets.as_ref() {
            cleanup = assets.iter().map(|a| a.storage_id.clone()).collect();
        }
        let _ = client.delete_storage_ids(&workspace.id, &cleanup).await;
        return Err(err).context("publishing live bundle to workspace");
    }

    if let Some(mtime) = max_mtime_under(&repo_root) {
        let _ = write_build_marker(&checked.scratch, mtime);
    }

    let now_ms = now_epoch_ms_f64();
    let status = DesignSystemStatus {
        ok: true,
        phase: "resolver".to_string(),
        errors: Vec::new(),
        warnings: checked.warnings.clone(),
        checked_at: now_ms,
        source: "daemon-watcher".to_string(),
        writer_version: Some(env!("CARGO_PKG_VERSION").to_string()),
    };
    let _ = client.update_design_system_status(&ds_id, &status).await;
    let _ = client
        .record_build_state(&ds_id, BuildStateUpdate::Ok { completed_at_ms: now_ms })
        .await;

    // Wake any running `statecraft sync` daemon so it attaches a file watcher
    // to the newly registered repository immediately.
    signal_sync();

    let mut cleared_pending: Vec<String> = Vec::new();
    if clear_pending_edits {
        if let Ok(resp) = client
            .mutation(
                "componentEdits:clearAllForDesignSystem",
                json!({ "designSystemId": ds_id }),
            )
            .await
        {
            if let Some(arr) = resp.get("cleared").and_then(Value::as_array) {
                cleared_pending = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect();
            }
        }
    }

    let editor_url = format!(
        "{}/w/{}",
        statecraft_sync_core::deployment::site_url().trim_end_matches('/'),
        workspace.slug
    );

    let cleared_line = if clear_pending_edits {
        if cleared_pending.is_empty() {
            "\n- Pending component edits: none remaining".to_string()
        } else {
            format!(
                "\n- Cleared {} pending component edit(s): {}",
                cleared_pending.len(),
                cleared_pending.join(", ")
            )
        }
    } else {
        String::new()
    };

    let summary = format!(
        "Published `{}` (`{}`) to workspace `{}`.\n\
         - Bundle: {:.1} KB JS, {:.1} KB CSS ({} components, {}/{} snippets verified)\n\
         - Live rebuilds registered at `{}`{}\n\
         - Editor URL: {}",
        checked.slug,
        ds_id,
        workspace.name,
        (js_size as f64) / 1024.0,
        (css_size.unwrap_or(0) as f64) / 1024.0,
        checked.component_count,
        checked.render_summary.passed,
        checked.render_summary.total,
        init_outcome.manifest_path,
        cleared_line,
        editor_url,
    );

    let structured = json!({
        "ok": true,
        "designSystemId": ds_id,
        "workspaceId": workspace.id,
        "workspaceSlug": workspace.slug,
        "workspaceName": workspace.name,
        "slug": checked.slug,
        "manifestPath": init_outcome.manifest_path,
        "repoRoot": repo_root.display().to_string(),
        "alreadyInitialised": init_outcome.already_initialised,
        "jsBytes": js_size,
        "cssBytes": css_size,
        "jsHash": checked.js_hash,
        "cssHash": checked.css_hash,
        "componentCount": checked.component_count,
        "scopeCount": checked.manifest.scope.len(),
        "warnings": checked.warnings,
        "renderCheck": checked.render_summary.to_json(),
        "clearedPendingComponents": cleared_pending,
        "editorUrl": editor_url,
    });

    Ok((true, summary, structured))
}

fn run_list_local(args: &Value) -> Result<(String, Value)> {
    let filter_ws = args
        .get("workspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let entries = registry::read().unwrap_or_default();
    let mut items = Vec::new();
    for entry in entries {
        if let Some(ws) = filter_ws {
            if entry.workspace_id != ws {
                continue;
            }
        }
        let sc = sidecar::read(&entry.repo_root).ok().flatten();
        let sc_entry = sc.as_ref().and_then(|doc| {
            doc.design_systems.iter().find(|e| {
                e.slug == entry.slug
                    && e.workspace_id.as_deref() == Some(entry.workspace_id.as_str())
            })
        });
        let manifest_rel = sc_entry
            .map(|e| e.manifest_path.clone())
            .unwrap_or_else(|| "statecraft.yaml".to_string());
        let manifest = load_manifest(&entry.repo_root.join(&manifest_rel)).ok();
        items.push(json!({
            "workspaceId": entry.workspace_id,
            "slug": entry.slug,
            "name": manifest.as_ref().and_then(|m| m.name.clone()).unwrap_or_else(|| entry.slug.clone()),
            "framework": manifest.as_ref().map(|m| m.build.framework.as_str()).unwrap_or("react"),
            "repoRoot": entry.repo_root.display().to_string(),
            "repoRootExists": entry.repo_root.is_dir(),
            "manifestPath": manifest_rel,
        }));
    }

    let summary = if items.is_empty() {
        "No local `kind: live` design systems are registered on this machine yet.".to_string()
    } else {
        let mut lines = vec![format!(
            "{} local design system(s) registered on this machine:",
            items.len()
        )];
        for item in &items {
            lines.push(format!(
                "- {} ({}) — {}/{}",
                item["slug"].as_str().unwrap_or(""),
                item["framework"].as_str().unwrap_or("react"),
                item["repoRoot"].as_str().unwrap_or(""),
                item["manifestPath"].as_str().unwrap_or("statecraft.yaml"),
            ));
        }
        lines.join("\n")
    };

    Ok((summary, json!({ "designSystems": items })))
}

const DESIGN_SYSTEM_GUIDE: &str = r##"# Importing a Local Component Repository into Statecraft (`statecraft.yaml`)

Follow this 3-step workflow to bring a checked-out React or Vue repository's real components into Statecraft in ~30 seconds (reusing existing `node_modules` with zero external API keys):

1. **Survey the repo**:
   - Check `package.json` for framework (`react` or `vue`), Tailwind (`v3` vs `v4`), or CSS-in-JS (`vanilla-extract`, `panda`, `linaria`, `stylex`, `compiled`, `pigment-css`, `macaron`, `unocss`).
   - Check `.storybook/preview.{ts,tsx,js}` and the app's root layout (`src/App.tsx`, `src/main.tsx`, `app/layout.tsx`) for global CSS imports and required context providers (`<ThemeProvider>`, `<TooltipProvider>`, `<QueryClientProvider>`, Pinia, Vuetify/PrimeVue `app.use(...)`).
   - Check `tsconfig.json` (`compilerOptions.paths`) and `vite.config.*` (`resolve.alias`) for path aliases like `@` -> `./src`.
   - Find exported UI components, their TypeScript prop types/variants, and design tokens (CSS custom properties in globals CSS or theme files).

2. **Write `statecraft.yaml` at the repository root** (or package root):
   - Always set `source: { live: true }`.
   - If the repository already has a single barrel exporting all UI components, set `build.entry: ./src/components/index.ts`. If components live across separate files with no single barrel, use inline `build.entrySource:` to re-export them cleanly without modifying application source files.
   - Put global CSS imports and context providers in inline `build.frameSource:` (or `build.frame: ./path/to/Frame.tsx`). Every canvas frame wraps states inside that default-exported component (`({ children }) => ...`).
   - For Tailwind, configure `tailwind.build:` (`mode: v4` or `mode: v3`, `globalsCss: [...]`, plus `config:` for `v3`).
   - Declare every exported component identifier in `scope:` and populate `components:` + `tokens:` so the Statecraft palette and Properties Inspector work smoothly.

3. **Verify and publish**:
   - Call `check_local_design_system` with `{ "manifestPath": "<abs-path>/statecraft.yaml" }`.
   - Fix any schema errors, missing `aliases:`, missing `scope:` exports, or headless component render errors (add missing context providers to `build.frameSource` or required props to `components[].snippet`).
   - Once `check_local_design_system` passes, call `publish_local_design_system` with `{ "manifestPath": "<abs-path>/statecraft.yaml", "slug": "<kebab-slug>", "workspaceId": "<optional-workspace-id-or-slug>" }`.

---

## Reference `statecraft.yaml` (React + Tailwind v4 example)

```yaml
name: Acme UI
slug: acme-ui
source:
  live: true

build:
  framework: react
  # Use `entry: ./src/components/index.ts` when a barrel exists, OR `entrySource:` inline:
  entrySource: |
    export { Button } from './src/components/ui/button';
    export { Badge } from './src/components/ui/badge';
    export { Card, CardHeader, CardTitle, CardContent } from './src/components/ui/card';
    export { Input } from './src/components/ui/input';
  # Optional wrapper supplying global CSS and required React contexts:
  frameSource: |
    import React from 'react';
    import './src/index.css';
    export default function StatecraftFrame({ children }: { children?: React.ReactNode }) {
      return <div className="min-h-screen bg-background text-foreground">{children}</div>;
    }

# Mirror tsconfig / vite path aliases when components import via `@/...`:
aliases:
  - name: "@"
    path: ./src

# Omit `tailwind:` when the repo does not use Tailwind.
# For Tailwind v3, use `mode: v3` and add `config: ./tailwind.config.ts`.
tailwind:
  build:
    mode: v4
    globalsCss:
      - ./src/index.css

# Every identifier state JSX may reference (must match named exports from build.entry / entrySource):
scope:
  - Button
  - Badge
  - Card
  - CardHeader
  - CardTitle
  - CardContent
  - Input

tokens:
  colors:
    background: "#ffffff"
    foreground: "#09090b"
    primary: "#18181b"
  radii:
    md: "6px"
    lg: "8px"
  spacing:
    sm: "8px"
    md: "16px"

components:
  - label: Button
    tagName: Button
    category: Actions
    description: Primary action trigger
    snippet: '<Button variant="default">Continue</Button>'
    props:
      - name: variant
        label: Variant
        type: string
        defaultValue: default
        group: appearance
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Outline, value: outline }
          - { label: Destructive, value: destructive }
      - name: disabled
        label: Disabled
        type: boolean
        defaultValue: false
        group: state
```

## Critical Schema Rules (enforced by `check_local_design_system`)

- **`slug`**: 3-32 characters, lowercase ASCII letters, digits, and hyphens (`^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$`).
- **`components[]` required keys**: `label`, `tagName`, `category`, `snippet`.
- **`components[].props[].type`**: MUST be one of `string | number | boolean | expression | color | token | icon`. (`enum` is NOT a valid type; use `type: string` with `options: [{ label, value }]`).
- **`components[].props[].defaultValue`**: Use `defaultValue:` (never `default:`), holding a `string`, `number`, or `boolean`.
- **`components[].props[].group`** (optional): One of `layout | typography | appearance | content | state`.
- **Monorepos**: If `statecraft.yaml` sits in a subpackage (`packages/ui/statecraft.yaml`) whose `node_modules` is hoisted to the workspace root, set `install: { installCwd: ../.. }`. Existing `node_modules` directories are reused automatically without running `npm/pnpm/yarn install`.
- **Vue repositories**: Set `build.framework: vue`. Component `snippet` values use template markup (`<MyButton variant="primary">Save</MyButton>`). For Vue plugins like Vuetify or PrimeVue, use `build.frameInstallSource: |` exporting `export default (app) => { app.use(...); }`.
"##;
