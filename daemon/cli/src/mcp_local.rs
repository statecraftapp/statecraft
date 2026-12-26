//! Hybrid local MCP tools served directly by `statecraft mcp` over stdio.
//!
//! Project and state tools execute on the Backend deployment via `mcp:rpc`, while
//! local repository inspection, Vite bundling (reusing existing `node_modules`),
//! headless component render verification, and live design-system publishing
//! execute locally on the developer's machine and upload compiled bundles to the
//! active deployment (either local or team server).

use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use statecraft_sync_core::bundle_upload::{upload_and_publish, BundleUpload, UploadAuth};
use statecraft_sync_core::confined_fs;
use statecraft_sync_core::backend_client::{
    BuildStateUpdate, BackendHttpClient, DesignSystemStatus, WorkspaceSummary,
};
use statecraft_sync_core::folder_sources::{self, FolderSourceEntry};
use statecraft_sync_core::importer::bundler::{
    build_live_bundle, scan_manifest_aware_warnings, scratch_dir_for, LiveBundleSpec,
    LIVE_SCRATCH_DIR,
};
use statecraft_sync_core::importer::uploader::check_bundle_asset_count;
use statecraft_sync_core::importer::{BuildWarning, ImportError};
use statecraft_sync_core::live_source::build_loop::{source_stamp, write_build_marker};
use statecraft_sync_core::live_source::init::{init_live, InitLiveArgs, ManifestSource};
use statecraft_sync_core::live_source::manifest::{
    load_manifest, rewrite_import_seed_preamble, strip_ci_only_blocks, Manifest,
    ManifestBundleInputs,
};
use statecraft_sync_core::live_source::{
    registry, row_schema_check, scope_detect, yaml_is_live_source,
};
use statecraft_sync_core::render_check::{self, StateToCheck};

const PROTOCOL_VERSIONS: [&str; 4] = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];

const LOCAL_INSTRUCTIONS_SUFFIX: &str = "\
To import a local repository's components as a design system: call `start_design_system_import` first and give the user the run link it returns. Then call `design_system_guide` for the exact `statecraft.yaml` schema, write `statecraft.yaml` in the repository, and run `check_local_design_system` with the `runId` until it passes, calling `report_import_progress` with a short line at each step. Then call `wait_for_user` (again on \"waiting\") while the user reviews the import in Statecraft. Call `publish_local_design_system` with the `runId` only when `wait_for_user` says the user pressed Publish. To republish an existing design system, call `publish_local_design_system` without a `runId`.";

pub fn is_local_tool(name: &str) -> bool {
    matches!(
        name,
        "design_system_guide"
            | "check_local_design_system"
            | "publish_local_design_system"
            | "list_local_design_systems"
            | "save_handoff_images"
    )
}

/// Whether this server was started for a code handoff that works on a copy
/// of the user's folder. Statecraft sets [`MCP_WRITE_ROOT_ENV`] when it
/// starts the agent, and the agent cannot change this process's environment.
///
/// [`MCP_WRITE_ROOT_ENV`]: statecraft_sync_core::local_agent_run::MCP_WRITE_ROOT_ENV
pub fn started_for_handoff_copy() -> bool {
    std::env::var_os(statecraft_sync_core::local_agent_run::MCP_WRITE_ROOT_ENV).is_some_and(|v| !v.is_empty())
}

/// The reply that refuses a tool call, or `None` when the tool may run.
/// A server started for a handoff on a copy runs only the tools in
/// `HANDOFF_COPY_MCP_TOOLS`. That holds whatever the agent's allow list
/// says, so a changed allow list cannot let the agent build or run
/// repository code outside its sandbox.
pub fn refuse_tool_call(name: &str, handoff_copy: bool) -> Option<Value> {
    if !handoff_copy || statecraft_sync_core::local_agent_run::handoff_copy_allows_mcp_tool(name) {
        return None;
    }
    Some(tool_err(
        format!(
            "Statecraft does not allow `{name}` while an agent works on a copy of your folder. \
             Use read_handoff_context and save_handoff_images."
        ),
        None,
    ))
}

/// Remove from a `tools/list` reply every tool that a server started for a
/// handoff on a copy refuses.
pub fn filter_tools_list_reply(mut reply: Value, handoff_copy: bool) -> Value {
    if !handoff_copy {
        return reply;
    }
    if let Some(tools) = reply
        .get_mut("result")
        .and_then(Value::as_object_mut)
        .and_then(|res| res.get_mut("tools"))
        .and_then(Value::as_array_mut)
    {
        tools.retain(|t| {
            t.get("name")
                .and_then(Value::as_str)
                .is_some_and(statecraft_sync_core::local_agent_run::handoff_copy_allows_mcp_tool)
        });
    }
    reply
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
            "description": "Validate a local `statecraft.yaml` against the canvas schema, build the design-system bundle (reusing existing `node_modules`), verify `scope:` exports, and headlessly render every component snippet to catch missing providers or broken props before publishing. The check leaves the repository unchanged: it installs no packages and runs no workspace build. When packages are missing it stops with `Folder needs setting up` and the `command` for the user to run.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "manifestPath": {
                        "type": "string",
                        "description": "Path to `statecraft.yaml` (absolute or relative to current directory)."
                    },
                    "slug": {
                        "type": "string",
                        "description": "Optional 3-32 char lowercase kebab-case slug override (defaults to `slug:` in `statecraft.yaml`, which is required when this is left out)."
                    },
                    "runId": {
                        "type": "string",
                        "description": "The import run from `start_design_system_import`. Records this check on the run page so the user can follow it."
                    }
                },
                "required": ["manifestPath"]
            }
        }),
        json!({
            "name": "publish_local_design_system",
            "title": "Publish local design system",
            "description": "Run `check_local_design_system`, register the repository for continuous live rebuilds on this machine, and upload the compiled JS/CSS bundle + component catalog to Statecraft so the editor opens ready to design. For a new import, pass the `runId` and call this only after `wait_for_user` says the user pressed Publish.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "manifestPath": {
                        "type": "string",
                        "description": "Path to `statecraft.yaml` (absolute or relative to current directory)."
                    },
                    "slug": {
                        "type": "string",
                        "description": "3-32 char lowercase kebab-case design-system slug (defaults to `slug:` in `statecraft.yaml`, which is required when this is left out)."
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
                    },
                    "clearPendingEditsFor": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Clear only the pending edits for these component names after publishing. The others stay pending. Takes the place of `clearPendingEdits`."
                    },
                    "runId": {
                        "type": "string",
                        "description": "The import run from `start_design_system_import`. Required for a new import: publishing only works once `wait_for_user` says the user pressed Publish. Leave it out when republishing an existing design system."
                    }
                },
                "required": ["manifestPath"]
            }
        }),
        json!({
            "name": "list_local_design_systems",
            "title": "List local design systems",
            "description": "List live design systems registered on this machine (`live-sources.json`).",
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
        json!({
            "name": "save_handoff_images",
            "title": "Copy handoff images into the repository",
            "description": "Copy a design's images from Statecraft into the repository during a code handoff. Pass the `images` list from `read_handoff_context` unchanged.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "repoRoot": {
                        "type": "string",
                        "description": "Absolute path of the repository."
                    },
                    "images": {
                        "type": "array",
                        "description": "The `images` list from `read_handoff_context`.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "storageId": { "type": "string" },
                                "path": { "type": "string", "description": "Repository-relative path for the copy." }
                            },
                            "required": ["storageId", "path"]
                        }
                    }
                },
                "required": ["repoRoot", "images"]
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
    F: std::future::Future<Output = Result<BackendHttpClient>>,
{
    if let Some(refused) = refuse_tool_call(name, started_for_handoff_copy()) {
        return refused;
    }
    match name {
        "design_system_guide" => tool_ok(DESIGN_SYSTEM_GUIDE.to_string(), None),
        "list_local_design_systems" => match run_list_local(args) {
            Ok((summary, structured)) => tool_ok(summary, Some(structured)),
            Err(err) => tool_err(format!("{err:#}"), None),
        },
        "check_local_design_system" => {
            let run_id = run_id_arg(args);
            let started_ms = now_epoch_ms_f64();
            let (ok, mut summary, structured, record) = match run_check_tool(args).await {
                Ok(out) => out,
                Err(err) => {
                    let msg = format!("{err:#}");
                    let record = CheckRecord::failure("manifest_path", &msg);
                    (false, msg, Value::Null, record)
                }
            };
            if let Some(run_id) = run_id {
                let recorded = match resolve_client.await {
                    Ok(client) => record_check(&client, &run_id, started_ms, ok, &summary, &record).await,
                    Err(err) => Err(err),
                };
                if let Err(err) = recorded {
                    summary.push_str(&format!(
                        "\n\nThe run page in Statecraft was not updated: {err:#}"
                    ));
                }
            }
            let structured = if structured.is_null() { None } else { Some(structured) };
            if ok {
                tool_ok(summary, structured)
            } else {
                tool_err(summary, structured)
            }
        }
        "publish_local_design_system" => {
            let client = match resolve_client.await {
                Ok(c) => c,
                Err(err) => return tool_err(format!("{err:#}"), None),
            };
            let run_id = run_id_arg(args);
            if let Some(run_id) = run_id.as_deref() {
                match client
                    .mutation("agentRuns:beginPublish", json!({ "runId": run_id }))
                    .await
                {
                    Ok(reply) if reply.get("ok").and_then(Value::as_bool) == Some(true) => {}
                    Ok(reply) => {
                        let msg = reply
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("The user has not pressed Publish yet. Call wait_for_user with this runId.");
                        return tool_err(msg.to_string(), None);
                    }
                    Err(err) => return tool_err(format!("Could not check the import run: {err:#}"), None),
                }
            }
            let outcome = run_publish_tool(&client, args, signal_sync).await;
            let Some(run_id) = run_id else {
                return match outcome {
                    Ok((true, summary, structured)) => tool_ok(summary, Some(structured)),
                    Ok((false, summary, structured)) => tool_err(summary, Some(structured)),
                    Err(err) => tool_err(format!("{err:#}"), None),
                };
            };
            let (summary, structured, failure) = match outcome {
                Ok((true, summary, structured)) => {
                    let ds_id = structured
                        .get("designSystemId")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    match client
                        .mutation(
                            "agentRuns:completePublish",
                            json!({ "runId": run_id, "designSystemId": ds_id }),
                        )
                        .await
                    {
                        Ok(_) => return tool_ok(summary, Some(structured)),
                        Err(err) => {
                            let msg = format!(
                                "{summary}\n\nThe design system is published, but the run page in Statecraft was not updated: {err:#}"
                            );
                            return tool_ok(msg, Some(structured));
                        }
                    }
                }
                Ok((false, summary, structured)) => (summary.clone(), Some(structured), summary),
                Err(err) => {
                    let msg = format!("{err:#}");
                    (msg.clone(), None, msg)
                }
            };
            let _ = client
                .mutation(
                    "agentRuns:failPublish",
                    json!({ "runId": run_id, "error": failure }),
                )
                .await;
            tool_err(
                format!(
                    "{summary}\n\nPublishing failed. The user can press Publish again on the run page, or ask for changes. Fix what you can, then call wait_for_user with this runId."
                ),
                structured,
            )
        }
        "save_handoff_images" => {
            let request = match parse_image_request(args) {
                Ok(r) => r,
                Err(err) => return tool_err(format!("{err:#}"), None),
            };
            let client = match resolve_client.await {
                Ok(c) => c,
                Err(err) => return tool_err(format!("{err:#}"), None),
            };
            let (copied, failed) = save_handoff_images(&client, &request).await;
            let mut summary = format!(
                "Copied {} of {} image(s) into the repository.",
                copied.len(),
                request.images.len()
            );
            for (path, why) in &failed {
                summary.push_str(&format!("\n{path}: {why}"));
            }
            let structured = json!({
                "copied": copied,
                "failed": failed
                    .iter()
                    .map(|(p, w)| json!({ "path": p, "error": w }))
                    .collect::<Vec<_>>(),
            });
            if failed.is_empty() {
                tool_ok(summary, Some(structured))
            } else {
                tool_err(summary, Some(structured))
            }
        }
        other => tool_err(format!("Unknown local tool `{other}`."), None),
    }
}

// -- Handoff images ----------------------------------------------------------
//
// An image on the canvas is stored by Statecraft, and in Local mode its address
// stops working when Statecraft stops. A code handoff copies each image into the
// repository. `read_handoff_context` decides each copy's path
// (`backend/lib/handoffImages.ts`). This tool downloads the files and writes them.

/// Most images one call copies.
const MAX_HANDOFF_IMAGES: usize = 200;
/// The largest image Statecraft accepts is 10 MB (`backend/projectImages.ts`).
const MAX_HANDOFF_IMAGE_BYTES: usize = 10 * 1024 * 1024;
/// Extensions a copy may have. Matches `IMAGE_EXTENSIONS` in `handoffImages.ts`.
const IMAGE_EXTENSIONS: &[&str] = &["png", "jpg", "gif", "webp", "avif"];

struct ImageRequest {
    root: PathBuf,
    /// Storage id and repository-relative path of each copy.
    images: Vec<(String, String)>,
}

fn parse_image_request(args: &Value) -> Result<ImageRequest> {
    use statecraft_sync_core::local_agent_run::{MCP_IMAGE_ROOT_ENV, MCP_WRITE_ROOT_ENV};
    let from_env = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
    let write_root = from_env(MCP_WRITE_ROOT_ENV).or_else(|| from_env(MCP_IMAGE_ROOT_ENV));
    parse_image_request_within(args, write_root.as_deref())
}

/// As [`parse_image_request`]. The MCP server runs outside the agent's
/// sandbox, so this check is what limits where an image is written.
///
/// - When Statecraft started the agent, `write_root` is the run's folder, or
///   the copy of it for a code handoff, and `repoRoot` must be inside it.
/// - Otherwise, such as for an agent the user started, `repoRoot` must be the
///   top folder of a git repository.
///
/// No image is written inside a `node_modules` folder.
fn parse_image_request_within(args: &Value, write_root: Option<&Path>) -> Result<ImageRequest> {
    let raw_root = args
        .get("repoRoot")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .context("Pass `repoRoot`, the repository's absolute path.")?;
    let root_path = Path::new(raw_root);
    if !root_path.is_absolute() {
        bail!("`repoRoot` must be an absolute path.");
    }
    let root = root_path
        .canonicalize()
        .with_context(|| format!("`{raw_root}` is not a folder on this computer."))?;
    if !root.is_dir() || root.parent().is_none() {
        bail!("`{raw_root}` is not a repository folder.");
    }
    match write_root {
        Some(allowed) => {
            let allowed = allowed
                .canonicalize()
                .context("The folder this run may write to no longer exists.")?;
            if !root.starts_with(&allowed) {
                bail!("This run may write images only in `{}`. Pass it as `repoRoot`.", allowed.display());
            }
        }
        None => {
            let top = statecraft_sync_core::component_source::repository_root(&root).ok();
            if top.as_deref() != Some(root.as_path()) {
                bail!("`{raw_root}` is not the top folder of a git repository. Pass the repository's top folder as `repoRoot`.");
            }
        }
    }
    if root.components().any(|c| c.as_os_str().eq_ignore_ascii_case("node_modules")) {
        bail!("`{raw_root}` is inside a `node_modules` folder. Pass the repository's own folder as `repoRoot`.");
    }
    let list = args
        .get("images")
        .and_then(Value::as_array)
        .context("Pass `images`, the list from read_handoff_context.")?;
    if list.len() > MAX_HANDOFF_IMAGES {
        bail!("Copy at most {MAX_HANDOFF_IMAGES} images at a time.");
    }
    let mut images = Vec::new();
    for item in list {
        let id = item.get("storageId").and_then(Value::as_str).unwrap_or("").trim();
        let rel = item.get("path").and_then(Value::as_str).unwrap_or("").trim();
        if id.is_empty() {
            bail!("Each image needs a `storageId`.");
        }
        check_image_path(rel)?;
        images.push((id.to_string(), rel.to_string()));
    }
    Ok(ImageRequest { root, images })
}

/// Is this a safe repository-relative path for a copied image? Plain folder
/// names, no `..`, nothing inside `.git`, and an image extension.
fn check_image_path(rel: &str) -> Result<()> {
    if rel.is_empty()
        || rel.len() > 300
        || rel.starts_with('/')
        || rel.contains('\\')
        || rel.contains(':')
    {
        bail!("`{rel}` is not a repository-relative path.");
    }
    let bad_part = |p: &&str| {
        p.is_empty()
            || *p == "."
            || *p == ".."
            || p.eq_ignore_ascii_case(".git")
            || p.eq_ignore_ascii_case("node_modules")
            || p.starts_with('~')
    };
    if rel.split('/').any(|p| bad_part(&p)) {
        bail!("`{rel}` is not a plain path inside the repository.");
    }
    let ext = rel
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    if !IMAGE_EXTENSIONS.contains(&ext.as_str()) {
        bail!("`{rel}` is not an image path. Use the paths read_handoff_context returned.");
    }
    Ok(())
}

/// Write `bytes` to `rel` under `root`. The MCP server runs outside the
/// agent's sandbox, and the agent can make links in the repository, so no
/// link on the path is followed: not a linked folder, not a link at the
/// image's name, and not a link at the temporary file's name
/// ([`confined_fs::write_file`]).
fn write_image(root: &Path, rel: &str, bytes: &[u8]) -> Result<()> {
    check_image_path(rel)?;
    confined_fs::write_file(root, rel, bytes, confined_fs::Target::Either, true)
}

async fn save_handoff_images(
    client: &BackendHttpClient,
    request: &ImageRequest,
) -> (Vec<String>, Vec<(String, String)>) {
    let mut copied = Vec::new();
    let mut failed = Vec::new();
    let ids: Vec<&str> = request.images.iter().map(|(id, _)| id.as_str()).collect();
    let urls = match client
        .query("projectImages:handoffImageUrls", json!({ "storageIds": ids }))
        .await
    {
        Ok(v) => v,
        Err(err) => {
            let why = format!("Statecraft did not return the images: {err:#}");
            let failed = request.images.iter().map(|(_, p)| (p.clone(), why.clone())).collect();
            return (copied, failed);
        }
    };
    let url_for = |id: &str| -> Option<String> {
        urls.as_array()?.iter().find_map(|row| {
            if row.get("storageId").and_then(Value::as_str) == Some(id) {
                row.get("url").and_then(Value::as_str).map(str::to_string)
            } else {
                None
            }
        })
    };
    for (id, rel) in &request.images {
        let Some(url) = url_for(id) else {
            failed.push((rel.clone(), "Statecraft no longer stores this image.".to_string()));
            continue;
        };
        let outcome = match client.download(&url, MAX_HANDOFF_IMAGE_BYTES).await {
            Ok(bytes) => write_image(&request.root, rel, &bytes),
            Err(err) => Err(err),
        };
        match outcome {
            Ok(()) => copied.push(rel.clone()),
            Err(err) => failed.push((rel.clone(), format!("{err:#}"))),
        }
    }
    (copied, failed)
}

/// The title and detail of a failed publish as every member may read them:
/// no secret values, repository paths relative, and this computer's home
/// folder as `~`.
fn shared_failure_text(
    shareable: &statecraft_sync_core::live_source::build_loop::Shareable,
    title: &str,
    detail: &str,
) -> (String, String) {
    (shareable.text(title), shareable.text(detail))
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

/// The slug for a check or publish: the `slug` argument, else `slug:` in
/// statecraft.yaml. Never derived from the folder name, which often differs
/// from the design system's name (`client` for `librechat-client`).
fn resolve_slug(slug_override: Option<&str>, manifest_slug: Option<&str>) -> Option<String> {
    slug_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| manifest_slug.map(str::trim).filter(|s| !s.is_empty()))
        .map(ToOwned::to_owned)
}

/// What to tell the agent when neither the argument nor the manifest names a
/// slug.
fn slug_missing_message(manifest_abs: &Path) -> String {
    format!(
        "`{}` has no `slug:`. Add `slug:` to statecraft.yaml with the design system's name in \
         lower-case kebab case, such as `slug: acme-ui`, or pass `slug`. Ask the user for the name \
         if the repository does not make it clear.",
        manifest_abs.display()
    )
}

/// The bundle inputs for a check or publish. The build reads the user's own
/// folder, so like a live build it leaves the folder unchanged: no install,
/// no workspace build and no CSS-engine codegen. A folder with no
/// `node_modules` stops with the "Folder needs setting up" error and its
/// offered `command`.
fn check_bundle_inputs(manifest: &Manifest) -> ManifestBundleInputs {
    manifest.live_build_inputs()
}

/// The structured result for a build that failed. Carries the command the
/// error offers, such as the folder's install command, so the agent can give
/// it to the user.
fn build_failure_structured(slug: &str, err: &ImportError) -> Value {
    json!({
        "ok": false,
        "stage": "vite_build",
        "slug": slug,
        "error": {
            "title": err.title,
            "detail": err.detail,
            "suggestion": err.suggestion,
            "logPath": err.log_path.as_ref().map(|p| p.display().to_string()),
        },
        "command": err.command,
    })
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
    package_exports: Vec<statecraft_sync_core::importer::bundler::PackageExport>,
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
            "`{}` must declare `source: {{ live: true }}` for local component bundles.",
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

    let Some(slug) = resolve_slug(slug_override, manifest.slug.as_deref()) else {
        return Err(CheckFailure::Failed {
            summary: slug_missing_message(manifest_abs),
            structured: json!({
                "ok": false,
                "stage": "slug_missing",
            }),
        });
    };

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
    let inputs = check_bundle_inputs(&manifest);
    let has_frame = inputs.frame_abs.is_some() || inputs.frame_source.is_some();
    let css_engine = inputs
        .css_engine_id
        .as_deref()
        .and_then(statecraft_sync_core::importer::css_engines::lookup);
    let run_install_scripts = inputs.install.run_install_scripts;

    // The sync program may be building in the same folder.
    let folder_lock = statecraft_sync_core::importer::bundler::lock_live_build(&scratch).await;
    let artifacts = build_live_bundle(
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
            runtime_style_cache: inputs.runtime_style_cache,
            panda_config: inputs.panda_config.clone(),
            css_engine_imports: inputs.css_engine_imports.clone(),
            css_engine_imports_replace_defaults: inputs.css_engine_imports_replace_defaults,
            unocss_build: inputs.unocss_build.clone(),
            unocss_extra_safelist: manifest.unocss_extra_safelist.clone(),
            defines: &inputs.defines,
            sourcemap: true,
            native: inputs.native.clone(),
        },
        run_install_scripts,
        None,
    )
    .await;
    // The repo must be left unchanged: the results move to a folder outside
    // it, and the build's working files go.
    let kept = statecraft_sync_core::importer::bundler::move_live_build_out_of_repo(&scratch);
    drop(folder_lock);
    let artifacts = match artifacts {
        Ok(a) => a,
        Err(mut import_err) => {
            if let Some(rel) = import_err.log_path.as_deref().and_then(|p| p.strip_prefix(&scratch).ok()) {
                import_err.log_path = Some(kept.join(rel));
            }
            return Err(CheckFailure::Failed {
                summary: format_import_error(&import_err),
                structured: build_failure_structured(&slug, &import_err),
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

    // The byte caps belong to the server, and the check makes no server
    // call, so only the fixed file-count cap applies here. Publishing checks
    // the byte caps (`bundle_upload`).
    let size_check = if is_multi_asset {
        check_bundle_asset_count(artifacts.assets.len())
    } else {
        Ok(())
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
    let bundle_js_path = kept.join("dist").join("bundle.js");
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
        package_exports: statecraft_sync_core::importer::bundler::read_package_exports(&kept),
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
    if let Some(cmd) = err.command.as_ref() {
        out.push_str(&format!(
            "\n\nThe check leaves the folder unchanged. Ask the user before running `{}` in {}. \
             Check again once it has run.",
            cmd.command,
            cmd.cwd.display(),
        ));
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
        // No states to render, but the bundle must still load.
        let (ran, unavailable_reason, fatal) = match render_check::bundle_load_error(framework, bundle_js_path).await {
            Ok(fatal) => (true, None, fatal.map(|m| format!("{m}\n\n{}", render_check::BUNDLE_LOAD_SUGGESTION))),
            Err(reason) => (false, Some(reason), None),
        };
        return RenderSummary { ran, unavailable_reason, fatal, total: 0, passed: 0, failed: Vec::new() };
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

async fn run_check_tool(args: &Value) -> Result<(bool, String, Value, CheckRecord)> {
    let raw_manifest = args
        .get("manifestPath")
        .and_then(Value::as_str)
        .unwrap_or("");
    let slug_override = args.get("slug").and_then(Value::as_str);
    let manifest_abs = resolve_manifest_path(raw_manifest)?;

    match check_manifest_and_build(&manifest_abs, slug_override).await {
        Ok(checked) => {
            let (ok, summary, structured) = format_check_report(&checked, true);
            let record = CheckRecord::from_checked(&checked, ok);
            Ok((ok, summary, structured, record))
        }
        Err(CheckFailure::Failed { summary, structured }) => {
            let record = CheckRecord::from_failure(&structured, &summary);
            Ok((false, summary, structured, record))
        }
    }
}

/// The `runId` argument, when given.
fn run_id_arg(args: &Value) -> Option<String> {
    args.get("runId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

/// What one check reports to its import run (`agentRuns:recordCheck`).
#[derive(Default)]
struct CheckRecord {
    framework: Option<String>,
    name: Option<String>,
    slug: Option<String>,
    statecraft_yaml: Option<String>,
    ds_yaml: Option<String>,
    components: Option<Vec<Value>>,
    render_status: Option<Vec<Value>>,
    stage: Option<String>,
    error: Option<String>,
}

impl CheckRecord {
    fn failure(stage: &str, error: &str) -> Self {
        CheckRecord {
            stage: Some(stage.to_string()),
            error: Some(error.to_string()),
            ..Default::default()
        }
    }

    fn from_failure(structured: &Value, summary: &str) -> Self {
        let stage = structured
            .get("stage")
            .and_then(Value::as_str)
            .unwrap_or("check_failed");
        let mut record = CheckRecord::failure(stage, summary);
        record.slug = structured.get("slug").and_then(Value::as_str).map(ToOwned::to_owned);
        record
    }

    fn from_checked(checked: &CheckedBundle, ok: bool) -> Self {
        let components = manifest_components(&checked.row_yaml);
        let render_status = render_statuses(&components, &checked.render_summary);
        let mut record = CheckRecord {
            framework: Some(checked.manifest.build.framework.as_str().to_string()),
            name: checked.manifest.name.clone(),
            slug: Some(checked.slug.clone()),
            components: Some(components.iter().map(ManifestComponent::to_json).collect()),
            render_status: Some(render_status),
            ..Default::default()
        };
        if ok {
            record.statecraft_yaml = Some(checked.manifest.yaml.clone());
            record.ds_yaml = Some(checked.row_yaml.clone());
        } else {
            record.stage = Some("render_check".to_string());
            record.error = Some(match checked.render_summary.fatal.as_deref() {
                Some(fatal) => format!("The bundle threw when it loaded: {fatal}"),
                None => format!(
                    "{} of {} components did not render.",
                    checked.render_summary.failed.len(),
                    checked.render_summary.total
                ),
            });
        }
        record
    }
}

/// One entry of `components:` in the design system's YAML.
#[derive(Debug, Clone, PartialEq)]
struct ManifestComponent {
    name: String,
    description: Option<String>,
    category: Option<String>,
    snippet: Option<String>,
}

impl ManifestComponent {
    fn to_json(&self) -> Value {
        let mut out = json!({ "name": self.name });
        if let Some(d) = &self.description {
            out["description"] = json!(d);
        }
        if let Some(c) = &self.category {
            out["category"] = json!(c);
        }
        if let Some(sn) = &self.snippet {
            out["snippet"] = json!(sn);
        }
        out
    }
}

/// The components listed in the design system's YAML, named as the render
/// check names them (`tagName`, else `label`).
fn manifest_components(row_yaml: &str) -> Vec<ManifestComponent> {
    let Ok(doc) = serde_yaml::from_str::<serde_yaml::Value>(row_yaml) else {
        return Vec::new();
    };
    let Some(items) = doc
        .as_mapping()
        .and_then(|m| m.get(serde_yaml::Value::String("components".into())))
        .and_then(serde_yaml::Value::as_sequence)
    else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let map = item.as_mapping()?;
            let field = |k: &str| -> Option<String> {
                map.get(serde_yaml::Value::String(k.into()))
                    .and_then(serde_yaml::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            };
            let name = field("tagName").or_else(|| field("label"))?;
            Some(ManifestComponent {
                name,
                description: field("description"),
                category: field("category"),
                snippet: field("snippet"),
            })
        })
        .collect()
}

/// Each component's render result, for the run page's component list.
fn render_statuses(components: &[ManifestComponent], summary: &RenderSummary) -> Vec<Value> {
    components
        .iter()
        .map(|c| {
            if !summary.ran {
                return json!({ "name": c.name, "status": "skipped" });
            }
            if let Some(fatal) = summary.fatal.as_deref() {
                return json!({ "name": c.name, "status": "error", "message": fatal });
            }
            if c.snippet.is_none() {
                return json!({ "name": c.name, "status": "skipped" });
            }
            match summary.failed.iter().find(|f| f.name == c.name) {
                Some(f) => json!({ "name": c.name, "status": "error", "message": f.message }),
                None => json!({ "name": c.name, "status": "ok" }),
            }
        })
        .collect()
}

async fn record_check(
    client: &BackendHttpClient,
    run_id: &str,
    started_ms: f64,
    ok: bool,
    summary: &str,
    record: &CheckRecord,
) -> Result<()> {
    let mut args = json!({
        "runId": run_id,
        "ok": ok,
        "summary": summary,
        "startedAtMs": started_ms,
    });
    let mut set = |key: &str, value: Option<Value>| {
        if let Some(v) = value {
            args[key] = v;
        }
    };
    set("framework", record.framework.clone().map(Value::String));
    set("name", record.name.clone().map(Value::String));
    set("slug", record.slug.clone().map(Value::String));
    set("statecraftYaml", record.statecraft_yaml.clone().map(Value::String));
    set("dsYaml", record.ds_yaml.clone().map(Value::String));
    set("components", record.components.clone().map(Value::Array));
    set("renderStatus", record.render_status.clone().map(Value::Array));
    set("stage", record.stage.clone().map(Value::String));
    set("error", record.error.clone().map(Value::String));
    client.mutation("agentRuns:recordCheck", args).await?;
    Ok(())
}

async fn resolve_target_workspace(
    client: &BackendHttpClient,
    hint: Option<&str>,
) -> Result<WorkspaceSummary> {
    let mut workspaces = client.list_my_workspaces().await?;
    if workspaces.is_empty() {
        let _ = client
            .mutation("workspaces:ensurePersonal", serde_json::json!({}))
            .await;
        workspaces = client.list_my_workspaces().await?;
    }
    if let Some(h) = hint.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(w) = workspaces
            .iter()
            .find(|w| w.id == h || w.slug == h || w.name.eq_ignore_ascii_case(h))
        {
            return Ok(w.clone());
        }
        // Fails, listing the workspaces to choose from.
        return Ok(crate::find_workspace(&workspaces, h)?.clone());
    }
    Ok(crate::default_workspace(&workspaces, "workspaceId")?.clone())
}

async fn run_publish_tool(
    client: &BackendHttpClient,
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
    let (clear_pending_edits, clear_only) = pending_edits_to_clear(args);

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

    // 1. Register / confirm the live row +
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

    let bundle = BundleUpload {
        js_bytes: checked.js_bytes.clone(),
        css_bytes: checked.css_bytes.clone(),
        split: checked
            .is_multi_asset
            .then(|| (checked.assets.clone(), checked.content_hash.clone())),
    };
    let checked_ref = &checked;
    let ds_id_ref = ds_id.as_str();
    let published = upload_and_publish(
        client,
        UploadAuth::Session {
            workspace_id: &workspace.id,
        },
        bundle,
        None,
        move |uploaded| async move {
            client
                .publish_live_bundle(
                    ds_id_ref,
                    &uploaded.js_storage_id,
                    uploaded.css_storage_id.as_deref(),
                    &checked_ref.js_hash,
                    checked_ref.css_hash.as_deref(),
                    &checked_ref.bundle_exports,
                    &checked_ref.package_exports,
                    Some(checked_ref.row_yaml.as_str()),
                    Some(checked_ref.manifest.yaml.as_str()),
                    checked_ref.has_frame,
                    uploaded.assets.as_deref(),
                    uploaded.entry_path(),
                    uploaded.content_hash.as_deref(),
                )
                .await
                .map_err(|e| e.context("publishing live bundle to workspace"))
        },
    )
    .await;
    if let Err(failure) = published {
        // The attempt started above. End it, so `--wait` and the pages do
        // not keep showing a build that is no longer running.
        // Every member can read this, so secrets, the repository folder and
        // this computer's home folder are removed first.
        let shareable =
            statecraft_sync_core::live_source::build_loop::Shareable::on_this_computer(&[repo_root.clone()], &client);
        let (title, detail) = shared_failure_text(&shareable, &failure.error.title, &failure.error.detail);
        let _ = client
            .record_build_state(
                &ds_id,
                BuildStateUpdate::Failed {
                    completed_at_ms: now_epoch_ms_f64(),
                    title: &title,
                    detail: &detail,
                    suggestion: None,
                    log_path: None,
                },
            )
            .await;
        let Some(source) = failure.source else {
            // The bundle is over the server's caps, or has no entry file.
            return Ok((
                false,
                format_import_error(&failure.error),
                json!({
                    "ok": false,
                    "stage": "bundle_size",
                    "slug": checked.slug,
                    "jsBytes": js_size,
                    "cssBytes": css_size,
                    "error": failure.error.detail,
                }),
            ));
        };
        return Err(source).context(failure.error.title);
    }

    // The bundle is published, so the attempt ended. Recorded before the
    // repository save below, which can return early.
    let _ = client
        .record_build_state(&ds_id, BuildStateUpdate::Ok { completed_at_ms: now_epoch_ms_f64() })
        .await;

    // The manifest's `repo:` block becomes the design system's repository, so
    // the team server fetches it and runs its dev server.
    let saved = client
        .set_repo_from_manifest(&ds_id, checked.manifest.repo.as_ref(), checked.manifest.path_in_repo().as_deref())
        .await;
    if checked.manifest.repo.is_some() {
        saved.context("saving the repository from statecraft.yaml")?;
    }

    if let Some(stamp) = source_stamp(&repo_root) {
        let _ = write_build_marker(&checked.scratch, &stamp);
    }

    let now_ms = now_epoch_ms_f64();
    // Every member can read the warnings, so secrets, the repository folder
    // and this computer's home folder are removed first, as for a failure.
    let shareable =
        statecraft_sync_core::live_source::build_loop::Shareable::on_this_computer(&[repo_root.clone()], client);
    let status = DesignSystemStatus {
        ok: true,
        phase: "resolver".to_string(),
        errors: Vec::new(),
        warnings: shareable.warnings(&checked.warnings),
        checked_at: now_ms,
        source: "daemon-watcher".to_string(),
        writer_version: Some(env!("CARGO_PKG_VERSION").to_string()),
    };
    let _ = client.update_design_system_status(&ds_id, &status).await;

    // Wake any running `statecraft sync` daemon so it attaches a file watcher
    // to the newly registered repository immediately.
    signal_sync();

    let mut cleared_pending: Vec<String> = Vec::new();
    let mut kept_pending: Vec<String> = Vec::new();
    let mut clear_failed: Option<String> = None;
    if clear_pending_edits {
        let mut clear_args = json!({ "designSystemId": ds_id });
        if let Some(edits) = &clear_only {
            clear_args["components"] =
                Value::Array(edits.iter().map(|name| json!({ "componentName": name })).collect());
        }
        match client.mutation("componentEdits:clearAllForDesignSystem", clear_args).await {
            Ok(resp) => {
                let names = |key: &str| -> Vec<String> {
                    resp.get(key)
                        .and_then(Value::as_array)
                        .map(|arr| arr.iter().filter_map(Value::as_str).map(ToOwned::to_owned).collect())
                        .unwrap_or_default()
                };
                cleared_pending = names("cleared");
                kept_pending = names("kept");
            }
            Err(err) => clear_failed = Some(clear_failure_text(&err, clear_only.is_some())),
        }
    }

    // Editor routes take the workspace's id, not its slug.
    let editor_url = format!(
        "{}/w/{}/design-systems/{}",
        statecraft_sync_core::deployment::site_url().trim_end_matches('/'),
        workspace.id,
        ds_id
    );

    let cleared_line = if !clear_pending_edits {
        String::new()
    } else if let Some(why) = &clear_failed {
        format!("\n- {why}")
    } else {
        let mut line = if cleared_pending.is_empty() {
            "\n- Cleared no pending component edits".to_string()
        } else {
            format!(
                "\n- Cleared {} pending component edit(s): {}",
                cleared_pending.len(),
                cleared_pending.join(", ")
            )
        };
        if !kept_pending.is_empty() {
            line.push_str(&format!(
                "\n- Still pending, because a designer changed them during the run: {}",
                kept_pending.join(", ")
            ));
        }
        line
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
        let manifest_rel = entry
            .manifest_path
            .clone()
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
        "No local live design systems are registered on this machine yet.".to_string()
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

Follow these steps to bring a checked-out React or Vue repository's real components into Statecraft. Everything builds on this computer, reusing existing `node_modules`, with no API key.

0. **Start the import run** (skip only when republishing a design system that already exists):
   - Call `start_design_system_import` with `repoUrl` (when the request gives one), `folderName`, `workspaceId` and your own name as `agentName`. Give the user the run link it returns: they follow the import, review it and press Publish there.
   - Call `report_import_progress` with the `runId` and one short line at each step below, for example "Found 24 components in src/components". It returns any notes the user typed for you. Act on them.

1. **Survey the repo**:
   - Check `package.json` for framework (`react` or `vue`), Tailwind (`v3` vs `v4`), or CSS-in-JS (`vanilla-extract`, `panda`, `linaria`, `stylex`, `compiled`, `pigment-css`, `macaron`, `unocss`).
   - Check `.storybook/preview.{ts,tsx,js}` and the app's root layout (`src/App.tsx`, `src/main.tsx`, `app/layout.tsx`) for global CSS imports and required context providers (`<ThemeProvider>`, `<TooltipProvider>`, `<QueryClientProvider>`, Pinia, Vuetify/PrimeVue `app.use(...)`).
   - Check `tsconfig.json` (`compilerOptions.paths`) and `vite.config.*` (`resolve.alias`) for path aliases like `@` -> `./src`.
   - Find exported UI components, their TypeScript prop types/variants, and design tokens (CSS custom properties in globals CSS or theme files).

2. **Write `statecraft.yaml` at the repository root** (or package root):
   - Always set `source: { live: true }`.
   - Set `install.packageManager` to the package manager the repo uses: `npm`, `pnpm`, `yarn` or `bun`. Statecraft does not guess it from lockfiles, and a build that installs packages stops without it. You may leave it out when `packageManager` in package.json already names one. If package.json does not name one, ask the user which to use.
   - Add a `repo:` block with the repository's https `url`, the `branch` if one was given, and `path`: the folder of this `statecraft.yaml` within the repository (leave it out at the root). Statecraft needs it to update the design system from the repository and to open pull requests.
     - If the import request gives the address, copy it exactly.
     - If it does not and the folder is a git checkout, ask the user for the address. Do not work it out from `git remote` or any other file.
     - If there is no repository, or the user does not give an address, leave `repo:` out.
   - If the repository already has a single barrel exporting all UI components, set `build.entry: ./src/components/index.ts`. If components live across separate files with no single barrel, use inline `build.entrySource:` to re-export them cleanly without modifying application source files.
   - Put global CSS imports and context providers in inline `build.frameSource:` (or `build.frame: ./path/to/Frame.tsx`). Every canvas frame wraps states inside that default-exported component (`({ children }) => ...`).
   - For Tailwind, configure `tailwind.build:` (`mode: v4` or `mode: v3`, `globalsCss: [...]`, plus `config:` for `v3`).
     Frames are not in the repository, so every build adds a fixed set of common Tailwind classes for them. A class outside that set, such as an exact value like `gap-[37px]`, is styled only if a component in the repository uses it. To style every class typed in a frame, build with the repository's own bundler and set `build.classScanner` (see below).
   - Declare every exported component identifier in `scope:` and populate `components:` + `tokens:` so the Statecraft palette and Properties Inspector work smoothly.

3. **Check**:
   - Call `check_local_design_system` with `{ "manifestPath": "<abs-path>/statecraft.yaml", "runId": "<runId>" }`. Each check shows on the run page.
   - Fix any schema errors, missing `aliases:`, missing `scope:` exports, or headless component render errors (add missing context providers to `build.frameSource` or required props to `components[].snippet`). Check again until it passes.

4. **Wait for the user's review**:
   - Call `wait_for_user` with the `runId`. The user reviews the components in Statecraft. On "waiting", call it again.
   - On "change", make the changes the user asked for, check again until it passes, then call `wait_for_user` again.
   - On "stop", stop.

5. **Publish**:
   - Only when `wait_for_user` returns "publish", call `publish_local_design_system` with `{ "manifestPath": "<abs-path>/statecraft.yaml", "slug": "<kebab-slug>", "workspaceId": "<workspace-id-or-slug>", "runId": "<runId>" }`.
   - If publishing fails, tell the user why, fix what you can, and call `wait_for_user` again.
   - If you cannot complete the import, call `finish_import` with the `runId`, `failed: true` and the reason.

---

## Reference `statecraft.yaml` (React + Tailwind v4 example)

```yaml
name: Acme UI
slug: acme-ui
source:
  live: true

# The repository's https address, as the request or the user gave it. The
# team server fetches this repository and keeps a dev server running for it.
repo:
  url: https://github.com/acme/ui
  branch: main
  # path: packages/ui   # the folder of this file, when it is not at the root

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

- **`slug`**: required. The design system's name, 3-32 characters. Statecraft does not take it from the folder name, so ask the user when the repository does not make the name clear. Lowercase ASCII letters, digits, and hyphens (`^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$`).
- **`components[]` required keys**: `label`, `tagName`, `category`, `snippet`.
- **`components[].props[].type`**: MUST be one of `string | number | boolean | expression | color | token | icon`. (`enum` is NOT a valid type; use `type: string` with `options: [{ label, value }]`).
- **`components[].props[].defaultValue`**: Use `defaultValue:` (never `default:`), holding a `string`, `number`, or `boolean`.
- **`components[].props[].group`** (optional): One of `layout | typography | appearance | content | state`.
- **Monorepos**: If `statecraft.yaml` sits in a subpackage (`packages/ui/statecraft.yaml`) whose `node_modules` is hoisted to the workspace root, set `install: { installCwd: ../.. }`. Existing `node_modules` directories are reused automatically without running `npm/pnpm/yarn install`.
- **Vue repositories**: Set `build.framework: vue`. Component `snippet` values use template markup (`<MyButton variant="primary">Save</MyButton>`). For Vue plugins like Vuetify or PrimeVue, use `build.frameInstallSource: |` exporting `export default (app) => { app.use(...); }`.
- **`handoff.assetsFolder`** (optional): the repository folder a code handoff copies canvas images into, for example `handoff: { assetsFolder: public/images }`. Without it, the handoff step asks for a folder.

## Building with the repo's own Vite (`build.bundler: vite`)

Use this for a React 18 or later, or Vue, repo that builds with Vite. Statecraft runs the repo's own Vite with its own `vite.config.*`, so aliases, plugins, Tailwind and PostCSS work as they do in the app. Frames use the repo's own React, or the repo's own Vue 3.

Statecraft does not work out which bundler a repo uses. Set `build.bundler` to the one the app's production build runs, from its `build` script in package.json. Ask the person if the script does not make it clear. Without `build.bundler`, Statecraft uses its built-in bundler.

With `bundler: vite`, Statecraft ignores `tailwind:`, `build.plugins` and `build.extraPackages`. Instead:

1. Set `build.bundler: vite`.
2. List the app's global stylesheets in `build.styles`. Find them in the app's entry file (for example `src/main.tsx`), which the bundle does not use. Include the stylesheet with the Tailwind import.
3. Set `build.classScanner` to the CSS tool that finds class names in files: `tailwind4` (the stylesheet has `@import "tailwindcss"` or imports `tailwindcss/theme.css` and `tailwindcss/utilities.css`), `{ tool: tailwind3, config: tailwind.config.js }` (the stylesheet has `@tailwind utilities`), `unocss` (the bundler config loads UnoCSS's plugin; list `uno.css` in `build.styles`), `{ tool: panda, config: panda.config.ts }` (the repo uses Panda CSS 2 or later), or `none`. Ask the person if none of these is clear. Without it, a class typed in a frame is styled only once a build has seen it.
4. Set `build.bundlerConfig` only if the config file is not in the manifest's folder under a standard name. Set `build.bundlerRoot` if it is in another package.
5. Run `check_local_design_system`. If it reports that a plugin failed, and that plugin only matters to the whole app (for example a PWA, Sentry upload or type-checker plugin), add its name to `build.pluginFilter.exclude`. Statecraft still applies the config settings an excluded plugin adds, such as the JSX runtime and `resolve.dedupe`, so a framework plugin such as React Router's `react-router` can be excluded too. The build output lists the settings it kept.

These settings work with every bundler:

- `aliases:` maps an import name to a path in the repo. Use it when the app imports a workspace design system from its built `dist` folder, so frames show edits to its source: `aliases: [{ name: "@acme/ui", path: ../../packages/ui/src }]`. Use it too for path aliases that `entrySource` needs but the bundler config does not provide.
- `env:` sets environment variables on every process the build starts. Use it when the build fails because a config checks for a variable such as `DATABASE_URL` or `NEXTAUTH_SECRET`. The file is committed, so give placeholder values, never real secrets. Statecraft sets `NODE_ENV` itself for the build and the dev server, and leaves it out of the install so dev dependencies are installed. A `NODE_ENV` in `env:` reaches only `install.workspaceBuildCommand`.
- `node:` gives the Node version to build with. It is the only place Statecraft reads a Node version from. It does not read `.nvmrc`, `.node-version` or `engines.node`. Without this block, Statecraft builds with the Node it is running. Put the version in quotes, because YAML reads an unquoted `22.10` as the number 22.1. The block has 2 forms:
  - `node: { version: "22.12.0" }` builds with the `node` on PATH and checks that it is this version. Use it when the person has no version manager. `"22"` or `"22.12"` is accepted too.
  - `node: { manager: fnm, version: "22.12.0" }` runs this exact version through a version manager. The manager is `nvm`, `fnm` or `volta`. If the version is not installed, the check names the command to install it.
  Statecraft does not install Node. Ask the person which version to name, and which version manager they use if any. Do not choose either yourself.
- `install.packageManager` takes a version, such as `pnpm@12.3.4`. Use it when the repo pins its package manager's version somewhere other than `packageManager` in package.json, for example in `engines` or `devEngines`.
- `install.workspaceBuildCommand` builds the repo's own packages before the bundle. Use it when the build cannot find a file in another package of the same workspace, usually under its `dist` folder. Use the command the repo uses, for example its Turborepo or Nx build of the app's dependencies.
- `install.verifyCommand` is the command a handoff runs to check the agent's change, for example `pnpm run typecheck`. It runs in the folder that holds `statecraft.yaml`. The build does not run it. Without it, and without a verify command passed with the handoff, the change is not checked. `install.workspaceBuildCommand` is never used as the check. Ask the person which command to use. Do not choose one from the package.json scripts.

Leave out `build.devServerMemoryMb` unless the person asks for a memory limit. It sets the most memory, in megabytes, the dev server may use for JavaScript.

```yaml
build:
  framework: react
  bundler: vite
  entry: ./src/components/index.ts
  styles:
    - ./src/index.css
  classScanner: tailwind4
  pluginFilter:
    exclude: [vite-plugin-pwa]
```

## Building with the repo's own webpack or Rspack (`build.bundler: webpack` or `rspack`)

Use this for a React 18 or later repo that builds with webpack 5 or Rspack 1 or later. It works like `bundler: vite`, with these differences:

1. Set `build.bundler: webpack` or `build.bundler: rspack`.
2. Set `build.bundlerConfig` to the config file the app's production build uses, for example `webpack.config.js` or `rspack.config.mjs`. It is required. The file must export one configuration, or a function that returns one.
3. Name plugins in `build.pluginFilter.exclude` by class name, for example `HtmlWebpackPlugin` or `HtmlRspackPlugin`. Leave out plugins that only build the app's HTML page or copy files.

Statecraft runs the config as a production build, from the config's folder. It sets only the output: entries, ES module output and one shared runtime.

A config that reads the command line, for example with `process.argv` or yargs, sees `webpack --mode production` (or `rspack`, `rsbuild build`, `next build`). Add other arguments it reads with `build.bundlerArgs`, for example `bundlerArgs: [--env, target=lib]`. The check names the config file and line that reads the command line.

For a repo that builds with Rsbuild, set `build.bundler: rsbuild`. Leave out `build.bundlerConfig` when the config is `rsbuild.config.*` in the manifest's folder: Rsbuild finds it. Rsbuild's HTML step runs as two plugins, `HtmlRspackPlugin` and `RsbuildHtmlPlugin`; list both in `build.pluginFilter.exclude`. Rsbuild also builds Vue components through `@rsbuild/plugin-vue`; set `build.framework: vue`.

```yaml
build:
  framework: react
  bundler: webpack
  bundlerConfig: ./webpack.config.js
  entry: ./src/components/index.ts
  styles:
    - ./src/index.css
  pluginFilter:
    exclude: [HtmlWebpackPlugin]
```

## Building a Next.js repo (`build.bundler: nextjs`)

Use this for a React repo that is a Next.js 15 or later app. Statecraft asks the repo's installed Next.js for the webpack config `next build --webpack` would use, for the browser only, and builds the components with it. Next's SWC compiler, `next/font`, CSS modules and the PostCSS config work as in the app. Tailwind set up in `next.config`'s `turbopack.rules` also runs.

1. Set `build.bundler: nextjs`. Leave out `build.bundlerConfig`. Set `build.bundlerRoot` if the Next app is in another package.
2. List the global stylesheets the root layout imports (for example `src/app/globals.css`) in `build.styles`.
3. Point `build.entry` at a file that exports the components. Do not export pages, layouts or server components: frames run in the browser.

Frames have no Next.js server or router:

- `next/image` shows each image at its own address.
- Files in `public/` are not available.
- `next/link`, `next/navigation` and `next/router` use Statecraft's stand-ins. Links do not navigate, and `usePathname` returns `/`.

```yaml
build:
  framework: react
  bundler: nextjs
  entry: ./src/components/index.ts
  styles:
    - ./src/app/globals.css
```

## Building a Nuxt repo (`build.bundler: nuxt`)

Use this for a Vue repo that is a Nuxt 3 or later app. Statecraft loads the repo's installed Nuxt and builds the components with Nuxt's own client Vite config, with its modules, layers, auto-imports and component registration. Each frame gets a Nuxt app, set up by the repo's own Nuxt plugins, so `useNuxtApp`, `NuxtLink` and module composables work.

1. Set `build.framework: vue` and `build.bundler: nuxt`. Leave out `build.bundlerConfig`. Set `build.bundlerRoot` if the Nuxt app is in another package.
2. List the stylesheets in `css:` in `nuxt.config` (for example `app/assets/css/main.css`) in `build.styles`.
3. Point `build.entry` at a file outside `components/` that exports the components, for example `app/statecraft.ts` with `export { default as UiButton } from './components/UiButton.vue'`. Nuxt treats every file in `components/` as a component. Do not export pages or layouts.

Frames have no Nuxt server, so server routes and data fetched from them do not work. Frames use the repo's own Vue.

```yaml
build:
  framework: vue
  bundler: nuxt
  entry: ./app/statecraft.ts
  styles:
    - ./app/assets/css/main.css
```

## Building an Astro repo (`build.bundler: astro`)

Use this for an Astro 3 or later app whose components are React or Vue, through `@astrojs/react` or `@astrojs/vue`. Statecraft loads the repo's installed Astro and builds with the Vite settings in `astro.config`, including `vite.plugins` (such as Tailwind) and the plugins the integrations add. `.astro` components cannot be used in frames.

1. Set `build.framework` to `react` or `vue`, and `build.bundler: astro`. Leave out `build.bundlerConfig`. Set `build.bundlerRoot` if the Astro app is in another package.
2. List the global stylesheet, for example `src/styles/global.css` with the Tailwind import, in `build.styles`.
3. Point `build.entry` at a file that exports the components, for example `src/components/index.ts`.

```yaml
build:
  framework: react
  bundler: astro
  entry: ./src/components/index.ts
  styles:
    - ./src/styles/global.css
```

## Building a component library with Rollup, tsdown or tsup (`build.bundler: rollup`, `tsdown` or `tsup`)

Use this for a React 18 or later, or Vue 3, component library that builds with Rollup 3 or later, tsdown, or tsup 8 or later. Statecraft runs the library's own config and plugins, and sets only the entries, the externals and the output.

1. Set `build.bundler` to `rollup`, `tsdown` or `tsup`.
2. Set `build.bundlerConfig` to the config file, for example `rollup.config.mjs`, `tsdown.config.ts` or `tsup.config.ts`. It is required. For tsdown or tsup options in package.json, use `package.json`.
3. If the config exports a list, for example one build for JavaScript and one for type declarations, set `build.bundlerConfigIndex` to the number of the JavaScript build, counting from 0. A name also works: the key of an object export, such as `renderer` in electron-vite, or the `name` of a configuration in a list, such as `client` in Rsbuild. The check lists the builds when it is needed.
4. List the library's global stylesheet, for example the one with the Tailwind import, in `build.styles`.

Library configs usually leave React out of the bundle. Statecraft bundles React and every other package into the design system, so frames use the library's React. A Rollup config needs `@rollup/plugin-node-resolve` and `@rollup/plugin-commonjs` for that. tsdown handles CSS only with the `@tsdown/css` package installed, and runs PostCSS plugins such as Tailwind only with `css: { transformer: 'postcss' }` in its config. Name plugins in `build.pluginFilter.exclude` by their `name`, for example `terser`.

For Vue, set `build.framework: vue`. The config needs a Vue plugin, such as `unplugin-vue`. Statecraft sets Vue's feature flags, such as `__VUE_OPTIONS_API__`, unless the config or `defines` sets them.

`build.classScanner` supports only `tailwind4` with tsup and tsdown, and only `tailwind4` or `tailwind3` with Rollup. UnoCSS and Panda stop the build with an error.

```yaml
build:
  framework: react
  bundler: rollup
  bundlerConfig: ./rollup.config.mjs
  bundlerConfigIndex: 0
  entry: ./src/index.ts
  styles:
    - ./src/styles.css
```

## Additional Schema Reference

Beyond the common repo-backed fields above, `statecraft.yaml` also supports:

- **Top-level metadata & docs:** `slug`, `name`, `repo: { url, branch, path }`, `docs` (Markdown guidelines injected into design agent prompts), `vueVersion` (exact Vue compiler/runtime version; non-default values load from `esm.sh`), `scopeNamespace` (whole-module namespace binding).
- **CSS engines & preprocessors (built-in bundler):** `cssEngine` (`vanilla-extract`, `panda`, `linaria`, `stylex`, `compiled`, `pigment-css`, `macaron`, `unocss`), `pandaConfig`, `unocss.build` (`config`, `globalsCss`, `presets`, `safelist`), `cssEngineImports` / `cssEngineImportsReplaceDefaults`, `scssShared` (string or list), `scssLoadPaths`, `resolveConditions`, `defines: [{ key, value }]`.
- **Runtime styling, theming & assets:** `styleCache: { kind: none | emotion | antd-cssinjs | griffel | styled-components | styletron }`, `providers: [{ import, props, siblings }]`, `themeModes: [light, dark]`, `stylesheets`, `fonts`, `assets`, `globalCss`, `shadcnTheme`, `typography: [{ label, snippet, description }]`.
- **Additional npm modules & importmap peers:** `additionalModules: [{ npm, version, scope, scopeNamespace }]` (exact semver `version`), `peers: [{ specifier, url }]` (locked host peers like React/Vue/routers cannot be overridden).
- **Additional `build:` / `install:` / `aliases:` / `tailwind:` options:** `build.bundler` also accepts `builtin` / `legacy`; `build.frameLanguage`, `build.frameInstall`, `build.plugins`, `build.pluginsSource`, `build.extraPackages`; `install.installCommand`, `install.skipInstall`, `install.runInstallScripts`, `install.registry`; `aliases[].source` (inline virtual module); `tailwind.build.content` and `tailwind.render: { enabled, config, customCss }`.
- **Full `tokens:` maps:** `colors`, `colorsDark`, `radii`, `spacing`, `fontFamilies`, `fontSizes`, `fontWeights`, `lineHeights`, `letterSpacing`, `shadows`, `borderWidths`, `breakpoints`, `zIndex`, `opacity`, `durations`, `easings`.
- **Additional `components[]` & `props[]` fields:** `components[].usage`, `components[].docsUrl`, `components[].requires`, `components[].cssMapping`, top-level `fallbackProps`, and `props[].{tokenKind, iconSource, iconNames, iconOptions, responsive}` (required/paired when `type` is `token` or `icon`).
"##;

/// The summary line when clearing pending edits failed. They are all still
/// pending.
fn clear_failure_text(err: &anyhow::Error, by_name: bool) -> String {
    let text = format!("{err:#}");
    if by_name && statecraft_sync_core::backend_client::is_unknown_argument_error(&text, "components") {
        "Your team's Statecraft server is older and cannot clear only some pending edits. \
         Update the server. The pending component edits are still pending."
            .to_string()
    } else {
        format!("Statecraft could not clear the pending component edits: {text}. They are still pending.")
    }
}

/// Which pending edits `publish_local_design_system` clears: whether to clear
/// any, and the component names when `clearPendingEditsFor` limits it.
/// `clearPendingEditsFor` takes the place of `clearPendingEdits`.
fn pending_edits_to_clear(args: &Value) -> (bool, Option<Vec<String>>) {
    let only: Option<Vec<String>> = args.get("clearPendingEditsFor").and_then(Value::as_array).map(|items| {
        items
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(ToOwned::to_owned)
            .collect()
    });
    match only {
        Some(names) => (!names.is_empty(), Some(names)),
        None => (args.get("clearPendingEdits").and_then(Value::as_bool).unwrap_or(false), None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROW_YAML: &str = r#"
components:
  - label: Button
    tagName: Button
    category: Actions
    description: Starts an action.
    snippet: "<Button>Save</Button>"
  - label: Badge
    tagName: Badge
    snippet: "<Badge>New</Badge>"
  - label: Divider
    tagName: Divider
"#;

    #[test]
    fn a_failed_clear_says_the_edits_are_still_pending() {
        let old = anyhow::anyhow!("ArgumentValidationError: Object contains extra field `components` that is not in the validator.");
        assert_eq!(
            clear_failure_text(&old, true),
            "Your team's Statecraft server is older and cannot clear only some pending edits. \
             Update the server. The pending component edits are still pending."
        );
        let other = anyhow::anyhow!("network down");
        assert_eq!(
            clear_failure_text(&other, false),
            "Statecraft could not clear the pending component edits: network down. They are still pending."
        );
    }

    #[test]
    fn publish_clears_only_the_named_pending_edits_when_given() {
        assert_eq!(pending_edits_to_clear(&json!({})), (false, None));
        assert_eq!(pending_edits_to_clear(&json!({ "clearPendingEdits": true })), (true, None));
        assert_eq!(
            pending_edits_to_clear(&json!({ "clearPendingEdits": true, "clearPendingEditsFor": ["Button", " Card "] })),
            (true, Some(vec!["Button".to_string(), "Card".to_string()]))
        );
        assert_eq!(pending_edits_to_clear(&json!({ "clearPendingEdits": true, "clearPendingEditsFor": [] })), (false, Some(vec![])));
    }

    #[test]
    fn a_failed_publish_sends_no_home_folder_or_repository_path() {
        let shareable = statecraft_sync_core::live_source::build_loop::Shareable::new(
            &[PathBuf::from("/Users/ana maria smith/code/app")],
            Some(Path::new("/Users/ana maria smith")),
            vec!["npm_abcdefgh1234".to_string()],
        );
        let (title, detail) = shared_failure_text(
            &shareable,
            "Upload failed for /Users/ana maria smith/code/app",
            "token npm_abcdefgh1234 rejected; cache at /Users/ana maria smith/.npm",
        );
        assert_eq!(title, "Upload failed for ~/code/app");
        assert_eq!(detail, "token [removed] rejected; cache at ~/.npm");
    }

    #[test]
    fn handoff_image_paths_stay_inside_the_repository() {
        assert!(check_image_path("public/images/logo-1234abcd.png").is_ok());
        assert!(check_image_path("assets/a.JPG").is_ok());
        for bad in [
            "",
            "/abs/a.png",
            "../a.png",
            "a/../b.png",
            "a//b.png",
            "./a.png",
            ".git/a.png",
            "a\\b.png",
            "C:/a.png",
            "~/a.png",
            "public/script.js",
            "public/noext",
            "node_modules/pkg/logo.png",
            "packages/ui/Node_Modules/x/a.png",
        ] {
            assert!(check_image_path(bad).is_err(), "accepted {bad}");
        }
    }

    #[test]
    fn handoff_images_are_written_under_the_root_only() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        write_image(&root, "public/images/a-1.png", b"png").unwrap();
        assert_eq!(std::fs::read(root.join("public/images/a-1.png")).unwrap(), b"png");
        // A second copy of the same image replaces the first.
        write_image(&root, "public/images/a-1.png", b"new").unwrap();
        assert_eq!(std::fs::read(root.join("public/images/a-1.png")).unwrap(), b"new");
        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(outside.path(), root.join("linked")).unwrap();
            assert!(write_image(&root, "linked/b.png", b"x").is_err());
            assert!(std::fs::read_dir(outside.path()).unwrap().next().is_none());
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_planted_link_never_redirects_an_image_write() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let victim = outside.path().join("App.tsx");
        std::fs::write(&victim, b"user code").unwrap();
        std::fs::create_dir_all(root.join("public/images")).unwrap();

        // A link at the temporary name an older version used.
        symlink(&victim, root.join("public/images/.hero.png.statecraft-tmp")).unwrap();
        write_image(&root, "public/images/hero.png", b"png").unwrap();
        assert_eq!(std::fs::read(&victim).unwrap(), b"user code");
        assert_eq!(std::fs::read(root.join("public/images/hero.png")).unwrap(), b"png");

        // A link at the image's own name.
        symlink(&victim, root.join("public/images/logo.png")).unwrap();
        assert!(write_image(&root, "public/images/logo.png", b"png").is_err());
        assert_eq!(std::fs::read(&victim).unwrap(), b"user code");

        // A linked parent folder, at the top and deeper down.
        symlink(outside.path(), root.join("assets")).unwrap();
        assert!(write_image(&root, "assets/a.png", b"png").is_err());
        assert!(write_image(&root, "assets/new/a.png", b"png").is_err());
        symlink(outside.path(), root.join("public/linked")).unwrap();
        assert!(write_image(&root, "public/linked/sub/a.png", b"png").is_err());
        let mut left: Vec<_> = std::fs::read_dir(outside.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        left.sort();
        assert_eq!(left, vec![std::ffi::OsString::from("App.tsx")]);
    }

    #[test]
    fn a_server_started_for_a_handoff_copy_refuses_tools_that_run_repository_code() {
        for tool in [
            "check_local_design_system",
            "publish_local_design_system",
            "list_local_design_systems",
            "design_system_guide",
            "start_design_system_import",
            "commit_state",
        ] {
            let refused = refuse_tool_call(tool, true).unwrap_or_else(|| panic!("{tool} was allowed"));
            assert_eq!(refused["isError"], true);
            assert!(refused["content"][0]["text"].as_str().unwrap().contains(tool));
            // Outside a handoff copy, nothing is refused here.
            assert!(refuse_tool_call(tool, false).is_none());
        }
        for tool in ["read_handoff_context", "save_handoff_images", "read_run_task", "finish_run_task"] {
            assert!(refuse_tool_call(tool, true).is_none(), "{tool} was refused");
        }
    }

    #[tokio::test]
    async fn call_local_tool_refuses_a_build_in_a_handoff_copy() {
        // A check that ran would fail on this manifest path with a different
        // message, so the text shows the refusal came first.
        let copy = tempfile::tempdir().unwrap();
        std::env::set_var(statecraft_sync_core::local_agent_run::MCP_WRITE_ROOT_ENV, copy.path());
        let reply = call_local_tool(
            "check_local_design_system",
            &json!({ "manifestPath": copy.path().join("statecraft.yaml").to_str().unwrap() }),
            async { Err(anyhow::anyhow!("no client in tests")) },
            || {},
        )
        .await;
        std::env::remove_var(statecraft_sync_core::local_agent_run::MCP_WRITE_ROOT_ENV);
        assert_eq!(reply["isError"], true);
        assert!(reply["content"][0]["text"].as_str().unwrap().contains("does not allow"), "{reply}");
    }

    #[test]
    fn a_server_started_for_a_handoff_copy_lists_only_the_tools_it_runs() {
        let mut tools = local_tool_definitions();
        tools.push(json!({ "name": "read_handoff_context" }));
        tools.push(json!({ "name": "commit_state" }));
        let reply = json!({ "jsonrpc": "2.0", "id": 1, "result": { "tools": tools } });
        let names = |v: &Value| -> Vec<String> {
            v["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|t| t["name"].as_str().unwrap().to_string())
                .collect()
        };
        let filtered = filter_tools_list_reply(reply.clone(), true);
        assert_eq!(names(&filtered), vec!["save_handoff_images", "read_handoff_context"]);
        assert_eq!(names(&filter_tools_list_reply(reply.clone(), false)).len(), names(&reply).len());
    }

    #[test]
    fn handoff_image_requests_need_an_absolute_repository_folder() {
        let tmp = tempfile::tempdir().unwrap();
        git_init(tmp.path());
        let ok = parse_image_request_within(&json!({
            "repoRoot": tmp.path().to_str().unwrap(),
            "images": [{ "storageId": "kg2", "path": "public/images/a.png" }],
        }), None)
        .unwrap();
        assert_eq!(ok.images.len(), 1);
        assert!(parse_image_request_within(&json!({ "repoRoot": "relative", "images": [] }), None).is_err());
        assert!(parse_image_request_within(&json!({
            "repoRoot": tmp.path().to_str().unwrap(),
            "images": [{ "storageId": "kg2", "path": "../a.png" }],
        }), None)
        .is_err());
    }

    #[test]
    fn a_handoff_on_a_copy_cannot_write_images_into_the_users_folder() {
        let user = tempfile::tempdir().unwrap();
        let copy = tempfile::tempdir().unwrap();
        let images = json!([{ "storageId": "kg2", "path": "public/images/a.png" }]);
        let into_user = json!({ "repoRoot": user.path().to_str().unwrap(), "images": images });
        let err = parse_image_request_within(&into_user, Some(copy.path())).err().unwrap();
        assert!(format!("{err:#}").contains("may write images only in"), "{err:#}");
        let into_copy = json!({ "repoRoot": copy.path().to_str().unwrap(), "images": images });
        assert!(parse_image_request_within(&into_copy, Some(copy.path())).is_ok());
    }

    fn git_init(dir: &Path) {
        assert!(std::process::Command::new("git").arg("-C").arg(dir).args(["init", "-q"]).status().unwrap().success());
    }

    #[test]
    fn without_a_run_folder_images_go_only_to_the_top_of_a_git_repository() {
        let images = json!([{ "storageId": "kg2", "path": "public/images/a.png" }]);
        let request = |root: &Path| json!({ "repoRoot": root.to_str().unwrap(), "images": images });
        let plain = tempfile::tempdir().unwrap();
        let err = parse_image_request_within(&request(plain.path()), None).err().unwrap();
        assert!(format!("{err:#}").contains("is not the top folder of a git repository"), "{err:#}");
        let repo = tempfile::tempdir().unwrap();
        git_init(repo.path());
        std::fs::create_dir_all(repo.path().join("src")).unwrap();
        assert!(parse_image_request_within(&request(&repo.path().join("src")), None).is_err());
        assert!(parse_image_request_within(&request(repo.path()), None).is_ok());
    }

    #[test]
    fn a_run_folder_limits_images_and_node_modules_is_refused() {
        let run = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        git_init(other.path());
        let images = json!([{ "storageId": "kg2", "path": "public/images/a.png" }]);
        let request = |root: &Path| json!({ "repoRoot": root.to_str().unwrap(), "images": images });
        assert!(parse_image_request_within(&request(other.path()), Some(run.path())).is_err());
        assert!(parse_image_request_within(&request(run.path()), Some(run.path())).is_ok());
        let pkg = run.path().join("node_modules/pkg");
        std::fs::create_dir_all(&pkg).unwrap();
        let err = parse_image_request_within(&request(&pkg), Some(run.path())).err().unwrap();
        assert!(format!("{err:#}").contains("node_modules"), "{err:#}");
    }

    fn summary(ran: bool, fatal: Option<&str>, failed: &[&str]) -> RenderSummary {
        RenderSummary {
            ran,
            unavailable_reason: None,
            fatal: fatal.map(ToOwned::to_owned),
            total: 2,
            passed: 2 - failed.len(),
            failed: failed
                .iter()
                .map(|n| RenderFailureItem {
                    name: (*n).to_string(),
                    category: "render_threw".into(),
                    message: format!("{n} threw"),
                    module: None,
                })
                .collect(),
        }
    }

    #[test]
    fn reads_components_from_the_row_yaml() {
        let components = manifest_components(ROW_YAML);
        assert_eq!(components.len(), 3);
        assert_eq!(components[0].name, "Button");
        assert_eq!(components[0].category.as_deref(), Some("Actions"));
        assert_eq!(components[0].description.as_deref(), Some("Starts an action."));
        assert_eq!(components[2].snippet, None);
    }

    #[test]
    fn render_status_per_component() {
        let components = manifest_components(ROW_YAML);

        let statuses = render_statuses(&components, &summary(true, None, &["Badge"]));
        assert_eq!(statuses[0]["status"], "ok");
        assert_eq!(statuses[1]["status"], "error");
        assert_eq!(statuses[1]["message"], "Badge threw");
        // No snippet, so nothing was rendered.
        assert_eq!(statuses[2]["status"], "skipped");

        let statuses = render_statuses(&components, &summary(false, None, &[]));
        assert!(statuses.iter().all(|s| s["status"] == "skipped"));

        let statuses = render_statuses(&components, &summary(true, Some("boom"), &[]));
        assert!(statuses.iter().all(|s| s["status"] == "error" && s["message"] == "boom"));
    }

    #[test]
    fn a_failed_check_records_its_stage() {
        let record = CheckRecord::from_failure(
            &json!({ "ok": false, "stage": "scope_exports", "slug": "acme-ui" }),
            "Scope mismatch",
        );
        assert_eq!(record.stage.as_deref(), Some("scope_exports"));
        assert_eq!(record.slug.as_deref(), Some("acme-ui"));
        assert_eq!(record.error.as_deref(), Some("Scope mismatch"));
        assert!(record.statecraft_yaml.is_none());
    }

    #[test]
    fn the_slug_never_comes_from_the_folder_name() {
        assert_eq!(resolve_slug(Some(" acme-ui "), Some("other")).as_deref(), Some("acme-ui"));
        assert_eq!(resolve_slug(None, Some("librechat-client")).as_deref(), Some("librechat-client"));
        assert_eq!(resolve_slug(Some("  "), Some("vben-shadcn-ui")).as_deref(), Some("vben-shadcn-ui"));
        assert_eq!(resolve_slug(None, None), None);
        assert_eq!(resolve_slug(Some(""), Some(" ")), None);
    }

    fn write(dir: &Path, rel: &str, body: &str) {
        let p = dir.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, body).unwrap();
    }

    #[test]
    fn the_check_build_leaves_the_folder_unchanged() {
        let tmp = tempfile::tempdir().unwrap();
        write(tmp.path(), "src/index.ts", "export const A = 1;\n");
        write(
            tmp.path(),
            "statecraft.yaml",
            "slug: acme-ui\nsource:\n  live: true\nbuild:\n  entry: src/index.ts\n  framework: react\n",
        );
        let manifest = load_manifest(&tmp.path().join("statecraft.yaml")).unwrap();
        assert!(check_bundle_inputs(&manifest).install.leave_repo_unchanged);
    }

    #[test]
    fn a_build_failure_carries_its_offered_command() {
        use statecraft_sync_core::setup_command::{SetupCommand, SetupCommandSource};
        let err = ImportError {
            title: "Folder needs setting up".into(),
            detail: "The packages in /r are not installed.".into(),
            suggestion: None,
            log_path: None,
            command: Some(SetupCommand {
                command: "pnpm install".into(),
                cwd: PathBuf::from("/r"),
                reason: "The packages in this folder are not installed.".into(),
                source: SetupCommandSource::PackageManager,
            }),
        };
        let v = build_failure_structured("acme-ui", &err);
        assert_eq!(v["stage"], "vite_build");
        assert_eq!(v["error"]["title"], "Folder needs setting up");
        assert_eq!(v["command"]["command"], "pnpm install");
        assert_eq!(v["command"]["cwd"], "/r");
        assert_eq!(v["command"]["source"], "packageManager");
        let text = format_import_error(&err);
        assert!(text.contains("Ask the user before running `pnpm install` in /r"), "{text}");

        let plain = ImportError { command: None, ..err };
        assert!(build_failure_structured("acme-ui", &plain)["command"].is_null());
    }

    #[tokio::test]
    async fn a_manifest_with_no_slug_stops_the_check() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("client");
        write(&repo, "src/index.ts", "export const A = 1;\n");
        write(&repo, "statecraft.yaml", "source:\n  live: true\nbuild:\n  entry: src/index.ts\n  framework: react\n");
        let Err(CheckFailure::Failed { summary, structured }) =
            check_manifest_and_build(&repo.join("statecraft.yaml"), None).await
        else {
            panic!("the check went on with no slug");
        };
        assert_eq!(structured["stage"], "slug_missing");
        assert!(summary.contains("Add `slug:` to statecraft.yaml"), "{summary}");
        assert!(!summary.contains("`client`"), "{summary}");
    }

    #[tokio::test]
    async fn a_check_with_no_packages_installs_nothing_and_offers_the_command() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        write(repo, "package.json", r#"{"name":"x","packageManager":"npm@10.9.0"}"#);
        write(repo, "src/index.ts", "export const A = 1;\n");
        write(
            repo,
            "statecraft.yaml",
            "name: Acme\nslug: acme-ui\nsource:\n  live: true\nbuild:\n  entry: src/index.ts\n  framework: react\n",
        );
        let Err(CheckFailure::Failed { structured, .. }) =
            check_manifest_and_build(&repo.join("statecraft.yaml"), None).await
        else {
            panic!("the check built with no packages");
        };
        assert_eq!(structured["error"]["title"], "Folder needs setting up", "{structured}");
        assert_eq!(structured["command"]["command"], "npm install", "{structured}");
        assert!(!repo.join("node_modules").exists(), "nothing was installed");
    }

    #[test]
    fn run_id_is_optional_and_trimmed() {
        assert_eq!(run_id_arg(&json!({ "runId": "  r1 " })).as_deref(), Some("r1"));
        assert_eq!(run_id_arg(&json!({ "runId": "" })), None);
        assert_eq!(run_id_arg(&json!({})), None);
    }
}
