//! Folder-import file server: trust boundary between the worker and the local tree.
//!
//! Enforces path normalization (no `..` or absolute paths), `fs::canonicalize`
//! confinement under root, secret deny-list, `.gitignore` + [`is_pruned_rel`],
//! and size caps ([`MAX_FILE_BYTES`] / [`MAX_BINARY_FILE_BYTES`]).
//! [`build_manifest`] and [`resolve_confined`] share the same filtered allow-set
//! so unmanifested paths cannot be read by guessing their names.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use globset::{Glob, GlobSet, GlobSetBuilder};
use ignore::WalkBuilder;
use regex::RegexBuilder;
use serde_json::{json, Value};

use crate::backend_client::{BackendHttpClient, FolderServeGrant};
use crate::folder_apply::{
    check_preconditions, commit_staged, sha256_hex, vet_plan_with_limits, ApplyLimits, ApplySession,
    PlannedFile, ServeMode,
};
use crate::relay_client::RelayConnection;

// Match worker caps in `fileSource.ts`.
const MAX_FILE_CHARS: usize = 12_000;
const MAX_GREP_RESULTS: usize = 80;
const MAX_GREP_LINE: usize = 240;
// Hard byte ceiling for text reads (avoids streaming large bundles before 12k char truncation).
const MAX_FILE_BYTES: u64 = 2_000_000;
// Ceiling for binary (base64) reads used by the DS-import materializer.
const MAX_BINARY_FILE_BYTES: u64 = 16_000_000;
// Raw bytes per base64 read frame; stays under the relay's 8 MB frame cap after ~1.33x inflation.
const MAX_BASE64_CHUNK_BYTES: usize = 3_000_000;
// Wire-frame and materializer manifest caps (agent context is capped separately by `MAX_LIST_RESULTS`).
const MAX_MANIFEST_FILES: usize = 40_000;
const MAX_MANIFEST_BYTES: usize = 6_000_000;
const MANIFEST_ENTRY_OVERHEAD_BYTES: usize = 32;
// Matches the worker's default grep glob.
const DEFAULT_GREP_GLOB: &str = "**/*.{ts,tsx,js,jsx,vue,mjs,cjs,html,json}";

/// Returns true for paths too broad to serve as a project root (filesystem root,
/// `$HOME`, or shallow/system paths). Expects a canonical path.
pub fn is_dangerous_import_root(path: &Path) -> bool {
    let path = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let depth = path
        .components()
        .filter(|c| matches!(c, std::path::Component::Normal(_)))
        .count();
    if depth < 2 {
        return true;
    }
    #[cfg(windows)]
    let norm = |p: &Path| {
        dunce::canonicalize(p)
            .unwrap_or_else(|_| p.to_path_buf())
            .to_string_lossy()
            .to_ascii_lowercase()
    };
    if let Some(home) = directories::BaseDirs::new().map(|b| b.home_dir().to_path_buf()) {
        #[cfg(windows)]
        if norm(&path) == norm(&home) {
            return true;
        }
        #[cfg(not(windows))]
        {
            let home = dunce::canonicalize(&home).unwrap_or(home);
            if path == home {
                return true;
            }
        }
    }
    #[cfg(windows)]
    {
        let p_norm = norm(&path);
        for var in [
            "SystemRoot",
            "WINDIR",
            "ProgramFiles",
            "ProgramFiles(x86)",
            "ProgramData",
        ] {
            if let Some(val) = std::env::var_os(var) {
                let b_norm = norm(Path::new(&val));
                if !b_norm.is_empty()
                    && (p_norm == b_norm || p_norm.starts_with(&format!("{b_norm}\\")))
                {
                    return true;
                }
            }
        }
        for var in ["APPDATA", "LOCALAPPDATA", "TEMP", "TMP"] {
            if let Some(val) = std::env::var_os(var) {
                let b_norm = norm(Path::new(&val));
                if !b_norm.is_empty() && p_norm == b_norm {
                    return true;
                }
            }
        }
    }
    const BLOCKED: &[&str] = &[
        "/", "/System", "/Library", "/Applications", "/private", "/Volumes", "/usr", "/bin",
        "/sbin", "/etc", "/var", "/tmp", "/Users", "/home", "/opt", "/private/tmp",
        "/private/var", "/private/etc",
    ];
    BLOCKED.iter().any(|b| path == Path::new(b))
}

/// Authorize the serve grant, build the filtered manifest, dial the relay, and
/// answer file requests until the run ends or the socket drops.
/// `run_kind` (`"journey"` or `"designSystem"`) selects the `authorizeFolderServe`
/// mutation; the serve loop and enforcement boundary are identical.
pub async fn serve_folder_run(
    client: &BackendHttpClient,
    run_id: &str,
    run_kind: &str,
    folder: &Path,
) -> Result<()> {
    serve_folder_run_with_mode(client, run_id, run_kind, folder, ServeMode::ReadOnly).await
}

/// As [`serve_folder_run`], with an explicit [`ServeMode`].
/// Import callers pass [`ServeMode::ReadOnly`] so apply frames are unreachable;
/// only the tray's apply command constructs [`ServeMode::Apply`] after native
/// confirmation.
pub async fn serve_folder_run_with_mode(
    client: &BackendHttpClient,
    run_id: &str,
    run_kind: &str,
    folder: &Path,
    mode: ServeMode,
) -> Result<()> {
    serve_inner(client, run_id, run_kind, folder, mode, None).await
}

/// As [`serve_folder_run`], read-only, using a pre-authorized grant from
/// [`BackendHttpClient::authorize_folder_serve`] so grant refusals surface
/// synchronously to the caller before spawning the loop.
pub async fn serve_folder_run_with_grant(
    client: &BackendHttpClient,
    run_id: &str,
    run_kind: &str,
    folder: &Path,
    grant: FolderServeGrant,
) -> Result<()> {
    serve_inner(client, run_id, run_kind, folder, ServeMode::ReadOnly, Some(grant)).await
}

/// As [`serve_folder_run_with_mode`], with a pre-authorized grant. Used by
/// `statecraft local apply-folder` so `localApi.mjs` gets grant errors synchronously.
pub async fn serve_folder_run_with_grant_and_mode(
    client: &BackendHttpClient,
    run_id: &str,
    run_kind: &str,
    folder: &Path,
    grant: FolderServeGrant,
    mode: ServeMode,
) -> Result<()> {
    serve_inner(client, run_id, run_kind, folder, mode, Some(grant)).await
}

async fn serve_inner(
    client: &BackendHttpClient,
    run_id: &str,
    run_kind: &str,
    folder: &Path,
    mut mode: ServeMode,
    grant: Option<FolderServeGrant>,
) -> Result<()> {
    // Canonicalize root once so all per-file `starts_with` confinement checks compare realpaths.
    let root = std::fs::canonicalize(folder)
        .with_context(|| format!("resolving folder {}", folder.display()))?;
    if !root.is_dir() {
        return Err(anyhow!("{} is not a directory", root.display()));
    }

    let grant = match grant {
        Some(g) => g,
        None => client
            .authorize_folder_serve(run_id, run_kind)
            .await
            .context("authorizing folder serve")?,
    };

    let FolderManifest {
        files,
        truncated,
        dropped_by_dir,
        allowed,
    } = build_manifest(&root);
    tracing::info!(
        run_id,
        file_count = files.len(),
        allowed = allowed.len(),
        truncated,
        dropped = ?dropped_by_dir,
        "folder-serve: manifest built"
    );

    // Apply mode reconnects because the worker connects once to materialize
    // and again later to apply edits; read-only sessions use one connection.
    let mut attempts_left = if matches!(mode, ServeMode::Apply(_)) { 3 } else { 1 };
    let mut applied = false;
    loop {
    let grant = if attempts_left == 3 || matches!(mode, ServeMode::ReadOnly) {
        grant.clone()
    } else {
        // Re-authorize per reconnect; refusal signals the run is terminal.
        match client.authorize_folder_serve(run_id, run_kind).await {
            Ok(g) => g,
            Err(e) => {
                tracing::info!(run_id, error = %e, "folder-serve: re-authorize refused, stopping");
                break;
            }
        }
    };
    let mut conn = match RelayConnection::connect_serve(&grant.relay_url, run_id, &grant.secret).await
    {
        Ok(c) => c,
        Err(e) => {
            attempts_left -= 1;
            if attempts_left == 0 {
                return Err(e).context("connecting to relay");
            }
            tracing::info!(run_id, error = %e, "folder-serve: reconnect failed, retrying");
            continue;
        }
    };

    let manifest_frame = json!({
        "type": "manifest",
        "files": files.iter().map(|f| json!({ "path": f.0, "size": f.1 })).collect::<Vec<_>>(),
        "truncated": truncated,
        "truncatedDirs": dropped_by_dir
            .iter()
            .map(|(dir, n)| json!({ "dir": dir, "dropped": n }))
            .collect::<Vec<_>>(),
    });
    conn.send_json(&manifest_frame).await?;
    tracing::info!(run_id, "folder-serve: paired, manifest sent; serving");

    loop {
        let frame = match conn.recv_json().await {
            Ok(Some(v)) => v,
            Ok(None) => {
                tracing::info!(run_id, "folder-serve: socket closed, done serving");
                break;
            }
            Err(e) => {
                tracing::warn!(run_id, error = %e, "folder-serve: socket error, stopping");
                break;
            }
        };
        let ty = frame.get("type").and_then(|x| x.as_str()).unwrap_or("");
        match ty {
            "read" => {
                let id = frame.get("id").cloned().unwrap_or(Value::Null);
                let rel = frame.get("rel").and_then(|x| x.as_str()).unwrap_or("");
                let offset = frame
                    .get("offset")
                    .and_then(|x| x.as_u64())
                    .unwrap_or(0) as usize;
                let as_base64 =
                    frame.get("encoding").and_then(|x| x.as_str()) == Some("base64");
                let resp = handle_read(&root, &allowed, rel, offset, as_base64, id);
                if let Err(e) = conn.send_json(&resp).await {
                    tracing::warn!(run_id, error = %e, "folder-serve: send failed");
                    break;
                }
            }
            "grep" => {
                let id = frame.get("id").cloned().unwrap_or(Value::Null);
                let pattern = frame.get("pattern").and_then(|x| x.as_str()).unwrap_or("");
                let glob = frame.get("glob").and_then(|x| x.as_str());
                let flags = frame.get("flags").and_then(|x| x.as_str()).unwrap_or("i");
                let resp = handle_grep(&root, pattern, glob, flags, id);
                if let Err(e) = conn.send_json(&resp).await {
                    tracing::warn!(run_id, error = %e, "folder-serve: send failed");
                    break;
                }
            }
            // Apply frames are ignored on read-only sockets.
            "apply_plan" => {
                let id = frame.get("id").cloned().unwrap_or(Value::Null);
                if let ServeMode::Apply(session) = &mut mode {
                    let limits = Some(ApplyLimits::RELAY);
                    let resp =
                        handle_apply_plan(&root, &allowed, session, &frame, id, limits).await;
                    if let Err(e) = conn.send_json(&resp).await {
                        tracing::warn!(run_id, error = %e, "folder-apply: send failed");
                        break;
                    }
                }
            }
            "apply_chunk" => {
                if let ServeMode::Apply(session) = &mut mode {
                    if let Err(e) = handle_apply_chunk(session, &frame) {
                        tracing::warn!(run_id, error = %e, "folder-apply: staging failed");
                    }
                }
            }
            "apply_commit" => {
                let id = frame.get("id").cloned().unwrap_or(Value::Null);
                if let ServeMode::Apply(session) = &mut mode {
                    let resp = handle_apply_commit(&root, run_id, session, id);
                    applied = resp.get("status").and_then(|s| s.as_str()) == Some("applied");
                    if let Err(e) = conn.send_json(&resp).await {
                        tracing::warn!(run_id, error = %e, "folder-apply: send failed");
                        break;
                    }
                }
            }
            _ => {}
        }
    }

    conn.close().await;
    attempts_left -= 1;
    if applied || attempts_left == 0 || matches!(mode, ServeMode::ReadOnly) {
        break;
    }
    tracing::info!(run_id, attempts_left, "folder-apply: worker disconnected, waiting for it to come back");
    }
    Ok(())
}

// ---- Local mode -------------------------------------------------------------
// Local worker reads the folder directly; write-back goes through the daemon's
// atomic-rename mailbox (`apply_state_dir("apply-mailbox", run_id)`):
// daemon refreshes `daemon.json` → worker writes `plan.json` → daemon claims,
// vets/confirms, writes `plan-result.json` → worker stages + `commit.json` →
// daemon re-hashes, commits, writes `result.json`.

/// Local mode: record `folder` on the run so the worker on this machine reads
/// it directly. Returns `false` on a team server. Nothing is recorded there and
/// the caller serves over the relay as before.
pub async fn record_local_folder_if_local(
    client: &BackendHttpClient,
    run_id: &str,
    run_kind: &str,
    folder: &Path,
) -> Result<bool> {
    if !client
        .local_single_user()
        .await
        .context("asking the server whether it runs in Local mode")?
    {
        return Ok(false);
    }
    let root = std::fs::canonicalize(folder)
        .with_context(|| format!("resolving folder {}", folder.display()))?;
    if !root.is_dir() {
        return Err(anyhow!("{} is not a directory", root.display()));
    }
    client.record_local_folder(run_id, run_kind, &root, None).await?;
    Ok(true)
}

const MAILBOX_HEARTBEAT: &str = "daemon.json";
const MAILBOX_STALE: &[&str] = &[
    "plan.json",
    "plan.claimed.json",
    "plan-result.json",
    "commit.json",
    "commit.claimed.json",
    "result.json",
];

/// How long each step of the mailbox exchange waits.
#[derive(Debug, Clone, Copy)]
pub struct MailboxWaits {
    /// For the worker's plan. The run reads, edits and verifies first.
    pub plan: std::time::Duration,
    /// For the bodies, once the user has approved.
    pub commit: std::time::Duration,
    pub poll: std::time::Duration,
    pub heartbeat: std::time::Duration,
}

impl MailboxWaits {
    pub const DEFAULT: MailboxWaits = MailboxWaits {
        plan: std::time::Duration::from_secs(2 * 60 * 60),
        commit: std::time::Duration::from_secs(10 * 60),
        poll: std::time::Duration::from_millis(500),
        heartbeat: std::time::Duration::from_secs(2),
    };
}

fn write_json_atomic(path: &Path, value: &Value) -> Result<()> {
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec(value)?)
        .with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("renaming into {}", path.display()))?;
    Ok(())
}

fn write_heartbeat(mailbox: &Path) -> Result<()> {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    write_json_atomic(
        &mailbox.join(MAILBOX_HEARTBEAT),
        &json!({ "pid": std::process::id(), "updatedAt": now_ms }),
    )
}

/// Create the mailbox, clear what an earlier exchange left behind, and write
/// the first heartbeat. Call before recording the mailbox on the run, so a
/// worker that finds it there also finds the daemon waiting.
pub fn prepare_apply_mailbox(mailbox: &Path) -> Result<()> {
    std::fs::create_dir_all(mailbox)
        .with_context(|| format!("creating {}", mailbox.display()))?;
    for name in MAILBOX_STALE {
        let _ = std::fs::remove_file(mailbox.join(name));
    }
    let _ = std::fs::remove_dir_all(mailbox.join("staging"));
    write_heartbeat(mailbox)
}

/// Wait for a file to appear, then claim it by renaming. `None` on timeout.
async fn wait_and_claim(
    from: &Path,
    to: &Path,
    wait: std::time::Duration,
    poll: std::time::Duration,
) -> Option<Value> {
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        if std::fs::rename(from, to).is_ok() {
            let parsed = std::fs::read(to)
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
            return Some(parsed.unwrap_or_else(|| json!({ "malformed": true })));
        }
        if tokio::time::Instant::now() >= deadline {
            return None;
        }
        tokio::time::sleep(poll).await;
    }
}

/// Local mode write-back: answer one plan through the mailbox. See the
/// section comment above for the protocol. Call [`prepare_apply_mailbox`]
/// first.
pub async fn apply_via_mailbox(
    root: &Path,
    run_id: &str,
    mailbox: &Path,
    session: ApplySession,
) -> Result<()> {
    apply_via_mailbox_with(root, run_id, mailbox, session, MailboxWaits::DEFAULT).await
}

/// As [`apply_via_mailbox`], with the waits as a parameter.
pub async fn apply_via_mailbox_with(
    root: &Path,
    run_id: &str,
    mailbox: &Path,
    mut session: ApplySession,
    waits: MailboxWaits,
) -> Result<()> {
    let root = std::fs::canonicalize(root)
        .with_context(|| format!("resolving folder {}", root.display()))?;
    // The uncapped allow-set from the same walk the read path uses. A path the
    // worker could not have read can never be written.
    let allowed = build_manifest(&root).allowed;
    session.staging_dir = mailbox.join("staging");

    let beat_dir = mailbox.to_path_buf();
    let heartbeat = tokio::spawn(async move {
        loop {
            if let Err(e) = write_heartbeat(&beat_dir) {
                tracing::warn!(error = %e, "folder-apply: heartbeat write failed");
            }
            tokio::time::sleep(waits.heartbeat).await;
        }
    });

    let outcome = mailbox_exchange(&root, run_id, mailbox, &allowed, &mut session, waits).await;

    heartbeat.abort();
    let _ = heartbeat.await;
    let _ = std::fs::remove_file(mailbox.join(MAILBOX_HEARTBEAT));
    outcome
}

async fn mailbox_exchange(
    root: &Path,
    run_id: &str,
    mailbox: &Path,
    allowed: &HashSet<String>,
    session: &mut ApplySession,
    waits: MailboxWaits,
) -> Result<()> {
    let Some(plan) = wait_and_claim(
        &mailbox.join("plan.json"),
        &mailbox.join("plan.claimed.json"),
        waits.plan,
        waits.poll,
    )
    .await
    else {
        tracing::info!(run_id, "folder-apply: no plan arrived, stopping");
        return Ok(());
    };
    let resp = if plan.get("malformed").is_some() {
        json!({ "type": "apply_plan_result", "id": Value::Null,
            "status": "rejected", "reason": "malformed plan" })
    } else {
        handle_apply_plan(root, allowed, session, &plan, Value::Null, None).await
    };
    write_json_atomic(&mailbox.join("plan-result.json"), &resp)?;
    if resp.get("status").and_then(|s| s.as_str()) != Some("accepted") {
        return Ok(());
    }

    if wait_and_claim(
        &mailbox.join("commit.json"),
        &mailbox.join("commit.claimed.json"),
        waits.commit,
        waits.poll,
    )
    .await
    .is_none()
    {
        tracing::info!(run_id, "folder-apply: the change was approved but never arrived");
        return Ok(());
    }
    let _ = std::fs::remove_file(mailbox.join("commit.claimed.json"));
    let result = handle_apply_commit(root, run_id, session, Value::Null);
    write_json_atomic(&mailbox.join("result.json"), &result)?;
    Ok(())
}

// ---- manifest -------------------------------------------------------------

/// The result of the manifest walk.
pub struct FolderManifest {
    /// `(relative_path, size_bytes)` for every file advertised to the agent,
    /// sorted by path. Capped; see [`FolderManifest::truncated`].
    files: Vec<(String, u64)>,
    /// True when the cap dropped at least one file from `files`.
    truncated: bool,
    /// When truncated: `top-two-path-segments → dropped count`, so a partially
    /// served package is visible rather than silently short. Empty otherwise.
    dropped_by_dir: Vec<(String, usize)>,
    /// The full set of allowed relative paths, uncapped. The read path gates
    /// on this, so a file the walk excluded (gitignored, secret,
    /// symlink-escaping) can never be read even by a guessed name, while a real
    /// file past the advertised cap still can.
    allowed: HashSet<String>,
}

/// Every file the serve walk lets an agent see in `root`, as relative paths.
/// A coding-agent handoff copies exactly these files
/// (see [`crate::handoff_copy`]).
pub fn visible_files(root: &Path) -> HashSet<String> {
    build_manifest(root).allowed
}

/// As [`visible_files`], for a folder with no `.git` of its own, such as a
/// handoff copy. Its `.gitignore` files still apply, without climbing into
/// unrelated parent folders (such as `/tmp`).
pub fn visible_files_without_git(root: &Path) -> HashSet<String> {
    build_manifest_with(root, false, false).allowed
}

/// As [`visible_files_without_git`], also applying ignore rules from `source`'s
/// enclosing git repository (parent `.gitignore` / `.ignore` files up to `.git`
/// and `.git/info/exclude`) so build artefacts ignored at a monorepo root are
/// not offered for write-back from a package subfolder copy.
pub fn visible_files_for_copy(copy_root: &Path, source: &Path) -> HashSet<String> {
    let mut allowed = build_manifest_with(copy_root, false, false).allowed;
    if let Some(ancestor_gi) = ancestor_git_ignores(source) {
        let local_gi = copy_local_ignores(copy_root);
        allowed.retain(|rel| {
            if let Some(local) = &local_gi {
                if local.matched_path_or_any_parents(copy_root.join(rel), false).is_whitelist() {
                    return true;
                }
            }
            !ancestor_gi.matched_path_or_any_parents(source.join(rel), false).is_ignore()
        });
    }
    allowed
}

/// Ignore rules that sit outside `source` inside its git repository:
/// `.git/info/exclude` plus `.gitignore` / `.ignore` files in ancestor folders
/// from the repository root down to `source`'s parent.
fn ancestor_git_ignores(source: &Path) -> Option<ignore::gitignore::Gitignore> {
    let git_top = source.ancestors().find(|d| d.join(".git").exists())?;
    let mut builder = ignore::gitignore::GitignoreBuilder::new(git_top);
    let mut any = false;

    let exclude = git_top.join(".git").join("info").join("exclude");
    if exclude.is_file() {
        let _ = builder.add(exclude);
        any = true;
    }

    // Add outer-to-inner so deeper parent folders override shallower ones.
    let mut parents: Vec<&Path> = source
        .ancestors()
        .skip(1)
        .take_while(|d| d.starts_with(git_top))
        .collect();
    parents.reverse();
    for dir in parents {
        for name in [".gitignore", ".ignore"] {
            let file = dir.join(name);
            if file.is_file() {
                let _ = builder.add(file);
                any = true;
            }
        }
    }

    if !any {
        return None;
    }
    builder.build().ok()
}

/// Ignore rules inside `copy_root` itself, used so `!pattern` whitelists in a
/// package `.gitignore` still override a parent monorepo `.gitignore`.
fn copy_local_ignores(copy_root: &Path) -> Option<ignore::gitignore::Gitignore> {
    let mut files: Vec<PathBuf> = Vec::new();
    collect_ignore_files(copy_root, copy_root, &mut files);
    if files.is_empty() {
        return None;
    }
    files.sort_by_key(|p| p.components().count());
    let mut builder = ignore::gitignore::GitignoreBuilder::new(copy_root);
    for f in files {
        let _ = builder.add(f);
    }
    builder.build().ok()
}

fn collect_ignore_files(root: &Path, dir: &Path, out: &mut Vec<PathBuf>) {
    for name in [".gitignore", ".ignore"] {
        let candidate = dir.join(name);
        if matches!(std::fs::symlink_metadata(&candidate), Ok(m) if m.is_file()) {
            out.push(candidate);
        }
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        if !meta.is_dir() {
            continue;
        }
        if let Ok(rel) = path.strip_prefix(root) {
            if is_pruned_rel(rel) {
                continue;
            }
        }
        collect_ignore_files(root, &path, out);
    }
}

/// Walk the root through the filter and build the manifest.
fn build_manifest(root: &Path) -> FolderManifest {
    build_manifest_with(root, true, true)
}

fn build_manifest_with(root: &Path, require_git: bool, climb_parents: bool) -> FolderManifest {
    let mut out: Vec<(String, u64)> = Vec::new();
    let mut allowed: HashSet<String> = HashSet::new();

    let walk = WalkBuilder::new(root)
        // Respect .gitignore / .ignore / global gitignore: the default prune.
        .require_git(require_git)
        .git_ignore(true)
        .git_exclude(true)
        .ignore(true)
        // Include dotfiles/dirs (e.g. `.storybook`); the deny-list and
        // IGNORED_DIR_NAMES handle the dangerous ones explicitly.
        .hidden(false)
        .parents(climb_parents)
        // Always prune hardcoded deny-list directories (node_modules, .git, build output)
        // regardless of .gitignore.
        .filter_entry({
            let root = root.to_path_buf();
            move |entry| keep_walk_entry(&root, entry)
        })
        .build();

    for entry in walk.flatten() {
        let ft = match entry.file_type() {
            Some(ft) => ft,
            None => continue,
        };
        if !ft.is_file() {
            continue;
        }
        let path = entry.path();
        let rel = match path.strip_prefix(root) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if is_sensitive_rel(&rel_str) {
            continue;
        }
        // Reject symlinks escaping `root` or targeting pruned/sensitive paths.
        match std::fs::canonicalize(path) {
            Ok(real) => {
                if !real.starts_with(root) {
                    continue;
                }
                if let Ok(real_rel) = real.strip_prefix(root) {
                    if is_pruned_rel(real_rel) || is_sensitive_rel(&real_rel.to_string_lossy()) {
                        continue;
                    }
                }
            }
            Err(_) => continue,
        }
        allowed.insert(rel_str.clone());
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        out.push((rel_str, size));
    }

    let (files, truncated, dropped_by_dir) = cap_manifest(out);
    FolderManifest {
        files,
        truncated,
        dropped_by_dir,
        allowed,
    }
}

/// Rank, cap, and sort manifest entries. Keeps all repo metadata, orders
/// remaining files by depth then path for deterministic truncation, and
/// returns per-directory dropped counts.
fn cap_manifest(all: Vec<(String, u64)>) -> (Vec<(String, u64)>, bool, Vec<(String, usize)>) {
    let total = all.len();
    let mut ranked: Vec<(u8, usize, String, u64)> = all
        .into_iter()
        .map(|(rel, size)| {
            let tier = if is_repo_metadata(&rel) { 0 } else { 1 };
            let depth = rel.matches('/').count();
            (tier, depth, rel, size)
        })
        .collect();
    ranked.sort();

    let mut files: Vec<(String, u64)> = Vec::with_capacity(total.min(MAX_MANIFEST_FILES));
    let mut bytes = 0usize;
    let mut dropped: std::collections::BTreeMap<String, usize> = std::collections::BTreeMap::new();
    for (_, _, rel, size) in ranked {
        let cost = rel.len() + MANIFEST_ENTRY_OVERHEAD_BYTES;
        if files.len() < MAX_MANIFEST_FILES && bytes + cost <= MAX_MANIFEST_BYTES {
            bytes += cost;
            files.push((rel, size));
        } else {
            *dropped.entry(dir_bucket(&rel)).or_insert(0) += 1;
        }
    }
    files.sort();
    let truncated = files.len() < total;

    let mut dropped_by_dir: Vec<(String, usize)> = dropped.into_iter().collect();
    dropped_by_dir.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    dropped_by_dir.truncate(10);

    (files, truncated, dropped_by_dir)
}

/// Build/config metadata files preserved ahead of regular source files when
/// capping the manifest.
fn is_repo_metadata(rel: &str) -> bool {
    if rel.starts_with(".yarn/") || rel.contains("/.yarn/") {
        return true;
    }
    let base = rel.rsplit('/').next().unwrap_or(rel).to_ascii_lowercase();
    if matches!(
        base.as_str(),
        "package.json"
            | "package-lock.json"
            | "pnpm-lock.yaml"
            | "pnpm-workspace.yaml"
            | "yarn.lock"
            | "bun.lock"
            | "bun.lockb"
            | ".yarnrc.yml"
            | ".nvmrc"
            | ".node-version"
            | ".tool-versions"
    ) {
        return true;
    }
    if base.starts_with("tsconfig") && base.ends_with(".json") {
        return true;
    }
    if base.starts_with("readme") {
        return true;
    }
    if let Some((stem, ext)) = base.rsplit_once('.') {
        if matches!(ext, "ts" | "js" | "mjs" | "cjs" | "mts" | "cts") && stem.ends_with(".config") {
            return true;
        }
    }
    false
}

/// Reporting bucket for a dropped path: first two path segments (package level in monorepos).
fn dir_bucket(rel: &str) -> String {
    let mut segs = rel.split('/');
    match (segs.next(), segs.next(), segs.next()) {
        (Some(a), Some(b), Some(_)) => format!("{a}/{b}"),
        (Some(a), Some(_), None) => a.to_string(),
        _ => "(repo root)".to_string(),
    }
}

// ---- read -----------------------------------------------------------------

fn handle_read(
    root: &Path,
    allowed: &HashSet<String>,
    rel: &str,
    offset: usize,
    as_base64: bool,
    id: Value,
) -> Value {
    match resolve_confined(root, allowed, rel) {
        Err(ReadDeny::Denied) => json!({ "type": "read_result", "id": id, "status": "denied" }),
        Err(ReadDeny::NotFound) => {
            json!({ "type": "read_result", "id": id, "status": "not_found" })
        }
        Ok(real) => {
            let meta = match std::fs::metadata(&real) {
                Ok(m) => m,
                Err(_) => return json!({ "type": "read_result", "id": id, "status": "not_found" }),
            };
            if !meta.is_file() {
                return json!({ "type": "read_result", "id": id, "status": "not_file" });
            }
            let ceiling = if as_base64 {
                MAX_BINARY_FILE_BYTES
            } else {
                MAX_FILE_BYTES
            };
            if meta.len() > ceiling {
                return json!({
                    "type": "read_result", "id": id, "status": "too_large", "size": meta.len(),
                });
            }
            let bytes = match std::fs::read(&real) {
                Ok(b) => b,
                Err(e) => {
                    return json!({
                        "type": "read_result", "id": id, "status": "error",
                        "message": format!("read failed: {e}"),
                    })
                }
            };
            if as_base64 {
                // Chunk raw bytes on `offset` so base64 responses stay under the
                // relay's 8 MB frame cap; caller loops until `truncated` is false.
                let start = offset.min(bytes.len());
                let end = (start + MAX_BASE64_CHUNK_BYTES).min(bytes.len());
                let encoded =
                    base64::engine::general_purpose::STANDARD.encode(&bytes[start..end]);
                return json!({
                    "type": "read_result",
                    "id": id,
                    "status": "ok",
                    "content": encoded,
                    "totalBytes": bytes.len(),
                    "truncated": end < bytes.len(),
                });
            }
            // Lossy UTF-8 char-sliced to mirror the worker's `buf.slice(offset, offset + MAX_FILE_CHARS)`.
            let content = String::from_utf8_lossy(&bytes);
            let chars: Vec<char> = content.chars().collect();
            let total = chars.len();
            let slice: String = chars.iter().skip(offset).take(MAX_FILE_CHARS).collect();
            let truncated = total > offset + MAX_FILE_CHARS;
            json!({
                "type": "read_result",
                "id": id,
                "status": "ok",
                "content": slice,
                "totalChars": total,
                "truncated": truncated,
            })
        }
    }
}

enum ReadDeny {
    Denied,
    NotFound,
}

/// Canonicalize, confine, and check a requested path against `allowed` and the
/// sensitive/pruned deny-lists.
///
/// `allowed` is the uncapped set of paths accepted by the manifest walk; paths
/// absent from it are denied before touching disk so gitignored files cannot be
/// read by guessed names. Realpath and deny-list checks remain as defense-in-depth.
fn resolve_confined(root: &Path, allowed: &HashSet<String>, rel: &str) -> Result<PathBuf, ReadDeny> {
    let norm = normalize_rel(rel).ok_or(ReadDeny::Denied)?;
    if !allowed.contains(&norm) {
        return Err(ReadDeny::Denied);
    }
    if is_sensitive_rel(&norm) {
        return Err(ReadDeny::Denied);
    }
    let candidate = root.join(&norm);
    let real = match std::fs::canonicalize(&candidate) {
        Ok(p) => p,
        Err(_) => return Err(ReadDeny::NotFound),
    };
    if !real.starts_with(root) {
        return Err(ReadDeny::Denied);
    }
    // Re-check resolved symlink target against pruned/sensitive rules.
    if let Ok(real_rel) = real.strip_prefix(root) {
        if is_pruned_rel(real_rel) || is_sensitive_rel(&real_rel.to_string_lossy()) {
            return Err(ReadDeny::Denied);
        }
    }
    Ok(real)
}

/// Normalize a relative path (mirrors `export/writeGuard.ts:canonicalizeRel`):
/// converts backslashes, strips `./` and empty segments, and returns `None`
/// for absolute paths, `..` segments, or empty paths.
fn normalize_rel(rel: &str) -> Option<String> {
    let slashed = rel.replace('\\', "/");
    let mut s = slashed.trim();
    while let Some(rest) = s.strip_prefix("./") {
        s = rest;
    }
    if s.starts_with('/') {
        return None;
    }
    let mut segs: Vec<&str> = Vec::new();
    for seg in s.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return None;
        }
        segs.push(seg);
    }
    if segs.is_empty() {
        return None;
    }
    Some(segs.join("/"))
}

/// Code-file extensions exempt from fuzzy secret-name checks (`password`,
/// `secret`, `credential`). Mirrors `untrusted.ts:CODE_EXTENSIONS`; excludes
/// data/config extensions (`json`, `yaml`, `txt`).
fn has_code_extension(lower_rel: &str) -> bool {
    let base = lower_rel.rsplit('/').next().unwrap_or(lower_rel);
    let Some((_, ext)) = base.rsplit_once('.') else {
        return false;
    };
    matches!(
        ext,
        "tsx" | "jsx" | "ts" | "js" | "mjs" | "cjs" | "vue" | "svelte" | "css" | "scss" | "sass"
            | "less"
    )
}

/// Public wrapper so the apply path canonicalizes identically to the read path.
pub fn normalize_rel_pub(rel: &str) -> Option<String> {
    normalize_rel(rel)
}

/// Port of `services/journey-worker/src/untrusted.ts:isSensitivePath` (keep in sync).
pub(crate) fn is_sensitive_rel(rel: &str) -> bool {
    let lower = rel.replace('\\', "/").to_lowercase();
    if lower.contains(".tfstate") {
        return true;
    }
    // Fuzzy name hints apply only to non-code files to avoid false positives on
    // UI components like `PasswordField.tsx`.
    if !has_code_extension(&lower)
        && (lower.contains("secret")
            || lower.contains("credential")
            || lower.contains("password")
            || lower.contains("service-account")
            || lower.contains("serviceaccount"))
    {
        return true;
    }
    for suf in [
        ".pem", ".key", ".p12", ".pfx", ".p8", ".ppk", ".jks", ".keystore",
    ] {
        if lower.ends_with(suf) {
            return true;
        }
    }
    for seg in lower.split('/') {
        if seg == ".env" || seg.starts_with(".env.") {
            return true;
        }
        if seg.starts_with("id_rsa")
            || seg.starts_with("id_ed25519")
            || seg.starts_with("id_ecdsa")
            || seg.starts_with("id_dsa")
        {
            return true;
        }
        if matches!(
            seg,
            ".npmrc" | ".netrc" | ".git" | ".pgpass" | ".dockercfg" | ".htpasswd"
        ) {
            return true;
        }
    }
    false
}

/// Committed `.yarn/` subdirectories required for Yarn Berry installs
/// (`releases/`, `patches/`, `plugins/`, `versions/`). Other `.yarn/` entries
/// remain pruned.
const YARN_SERVED_SUBDIRS: &[&str] = &["releases", "patches", "plugins", "versions"];

/// Derived `.nx/` subdirectories to prune; committed files like `.nx/nxw.js` are served.
const NX_PRUNED_SUBDIRS: &[&str] = &["cache", "workspace-data", "installation"];

/// Whether `rel` should be pruned from the served tree. Uses
/// [`crate::workspace_watcher::IGNORED_DIR_NAMES`] with exceptions for `.yarn`
/// ([`YARN_SERVED_SUBDIRS`]) and `.nx` ([`NX_PRUNED_SUBDIRS`]).
pub(crate) fn is_pruned_rel(rel: &Path) -> bool {
    let segs: Vec<&str> = rel
        .components()
        .filter_map(|c| match c {
            std::path::Component::Normal(n) => n.to_str(),
            _ => None,
        })
        .collect();
    for (i, seg) in segs.iter().enumerate() {
        // Must precede `IGNORED_DIR_NAMES` check because `.yarn` and `.nx` are in that list.
        if *seg == ".yarn" {
            return match segs.get(i + 1) {
                Some(next) => !YARN_SERVED_SUBDIRS.contains(next),
                None => false,
            };
        }
        if *seg == ".nx" {
            return match segs.get(i + 1) {
                Some(next) => NX_PRUNED_SUBDIRS.contains(next),
                None => false,
            };
        }
        if crate::workspace_watcher::IGNORED_DIR_NAMES
            .iter()
            .any(|d| d == seg)
        {
            return true;
        }
    }
    false
}

/// Directory filter shared by manifest and grep walks. File-level rechecks in
/// [`build_manifest`] catch files directly under partially served dirs (e.g. `.yarn/install-state.gz`).
fn keep_walk_entry(root: &Path, entry: &ignore::DirEntry) -> bool {
    let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
    if !is_dir {
        return true;
    }
    match entry.path().strip_prefix(root) {
        Ok(rel) => !is_pruned_rel(rel),
        Err(_) => true,
    }
}

// ---- grep -----------------------------------------------------------------

fn handle_grep(root: &Path, pattern: &str, glob: Option<&str>, flags: &str, id: Value) -> Value {
    // Supports i/m/s flags to match worker semantics.
    let case_insensitive = flags.contains('i');
    let multi_line = flags.contains('m');
    let dot_all = flags.contains('s');
    let regex = match RegexBuilder::new(pattern)
        .case_insensitive(case_insensitive)
        .multi_line(multi_line)
        .dot_matches_new_line(dot_all)
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            return json!({
                "type": "grep_result", "id": id, "status": "error",
                "message": format!("Invalid regex: {e}"),
            })
        }
    };

    let globset = match build_globset(glob.unwrap_or(DEFAULT_GREP_GLOB)) {
        Ok(g) => g,
        Err(_) => {
            build_globset(DEFAULT_GREP_GLOB).expect("default grep glob is valid")
        }
    };

    let mut hits: Vec<String> = Vec::new();
    let walk = WalkBuilder::new(root)
        .git_ignore(true)
        .git_exclude(true)
        .ignore(true)
        .hidden(false)
        .parents(true)
        .filter_entry({
            let root = root.to_path_buf();
            move |entry| keep_walk_entry(&root, entry)
        })
        .build();

    'outer: for entry in walk.flatten() {
        if hits.len() >= MAX_GREP_RESULTS {
            break;
        }
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let path = entry.path();
        let rel = match path.strip_prefix(root) {
            Ok(r) => r.to_string_lossy().replace('\\', "/"),
            Err(_) => continue,
        };
        if is_sensitive_rel(&rel) || is_pruned_rel(Path::new(&rel)) || !globset.is_match(&rel) {
            continue;
        }
        // Cap per-file size to bound daemon RSS; `follow_links` is false by
        // default so symlinks are skipped by the `is_file` check above.
        if entry.metadata().map(|m| m.len()).unwrap_or(0) > MAX_FILE_BYTES {
            continue;
        }
        let content = match std::fs::read(path) {
            Ok(b) => String::from_utf8_lossy(&b).into_owned(),
            Err(_) => continue,
        };
        for (i, line) in content.lines().enumerate() {
            if hits.len() >= MAX_GREP_RESULTS {
                break 'outer;
            }
            if regex.is_match(line) {
                let trimmed: String = line.trim().chars().take(MAX_GREP_LINE).collect();
                hits.push(format!("{}:{}: {}", rel, i + 1, trimmed));
            }
        }
    }

    let capped = hits.len() >= MAX_GREP_RESULTS;
    json!({
        "type": "grep_result",
        "id": id,
        "status": "ok",
        "hits": hits,
        "capped": capped,
    })
}

fn build_globset(glob: &str) -> Result<GlobSet> {
    let mut b = GlobSetBuilder::new();
    b.add(Glob::new(glob).with_context(|| format!("bad glob: {glob}"))?);
    b.build().context("building globset")
}

// ---- apply handlers -------------------------------------------------------

/// Vet a proposed write plan and check preconditions before showing the user
/// confirmation dialog. The plan frame is metadata only; no files are written here.
async fn handle_apply_plan(
    root: &Path,
    allowed: &HashSet<String>,
    session: &mut ApplySession,
    frame: &Value,
    id: Value,
    limits: Option<ApplyLimits>,
) -> Value {
    let files: Vec<PlannedFile> = match frame.get("files").cloned() {
        Some(v) => match serde_json::from_value(v) {
            Ok(f) => f,
            Err(e) => {
                return json!({ "type": "apply_plan_result", "id": id,
                    "status": "rejected", "reason": format!("malformed plan: {e}") })
            }
        },
        None => {
            return json!({ "type": "apply_plan_result", "id": id,
                "status": "rejected", "reason": "plan had no files" })
        }
    };

    let rejected =
        vet_plan_with_limits(&files, allowed, session.allowed_prefixes.as_deref(), limits);
    if !rejected.is_empty() {
        // Log per-path refusal reasons locally since the wire summary is coarse.
        tracing::warn!(
            "folder-apply: refused {} of {} path(s); scope={:?}; {}",
            rejected.len(),
            files.len(),
            session.allowed_prefixes,
            rejected
                .iter()
                .map(|r| format!("{} ({})", r.rel, r.reason))
                .collect::<Vec<_>>()
                .join("; ")
        );
        return json!({ "type": "apply_plan_result", "id": id, "status": "rejected",
            "reason": "some paths are not writable", "rejectedPaths": rejected });
    }

    // Refuse the whole plan if any target file drifted on disk.
    match check_preconditions(root, &files) {
        Ok(drifted) if !drifted.is_empty() => {
            return json!({ "type": "apply_plan_result", "id": id, "status": "rejected",
                "reason": "files changed on disk since the preview was built",
                "conflicts": drifted });
        }
        Err(e) => {
            return json!({ "type": "apply_plan_result", "id": id, "status": "rejected",
                "reason": format!("could not read the current files: {e}") });
        }
        _ => {}
    }

    let approved = (session.confirm)(files.clone()).await;
    if !approved {
        return json!({ "type": "apply_plan_result", "id": id, "status": "rejected",
            "reason": "you declined the change" });
    }

    if let Err(e) = std::fs::create_dir_all(&session.staging_dir) {
        return json!({ "type": "apply_plan_result", "id": id, "status": "rejected",
            "reason": format!("could not prepare staging: {e}") });
    }
    session.plan = files;
    session.confirmed = true;
    json!({ "type": "apply_plan_result", "id": id, "status": "accepted" })
}

/// Stage one file body outside the repo. Working-tree writes happen only in `apply_commit`.
fn handle_apply_chunk(session: &mut ApplySession, frame: &Value) -> Result<()> {
    if !session.confirmed {
        return Err(anyhow!("chunk before an accepted plan"));
    }
    let rel = frame.get("rel").and_then(|x| x.as_str()).unwrap_or("");
    if !session.plan.iter().any(|f| f.rel == rel) {
        return Err(anyhow!("chunk for an unplanned path: {rel}"));
    }
    let b64 = frame.get("contentBase64").and_then(|x| x.as_str()).unwrap_or("");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .context("decoding chunk")?;
    let dest = session.staging_dir.join(rel);
    // Confine staged paths under `staging_dir`.
    let staging = std::fs::canonicalize(&session.staging_dir).unwrap_or(session.staging_dir.clone());
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).context("creating staging dir")?;
    }
    let resolved = dest.parent().and_then(|p| std::fs::canonicalize(p).ok());
    if let Some(p) = resolved {
        if !p.starts_with(&staging) {
            return Err(anyhow!("staged path escapes staging: {rel}"));
        }
    }
    let append = frame.get("seq").and_then(|x| x.as_u64()).unwrap_or(0) > 0;
    if append {
        use std::io::Write as _;
        let mut f = std::fs::OpenOptions::new().append(true).create(true).open(&dest)?;
        f.write_all(&bytes)?;
    } else {
        std::fs::write(&dest, &bytes)?;
    }
    Ok(())
}

/// Verify staged file hashes against the approved plan, then commit into `root`.
fn handle_apply_commit(
    root: &Path,
    run_id: &str,
    session: &mut ApplySession,
    id: Value,
) -> Value {
    if !session.confirmed {
        return json!({ "type": "apply_result", "id": id, "status": "rejected",
            "reason": "no approved plan" });
    }
    let mut skipped: Vec<Value> = Vec::new();
    for f in &session.plan {
        let staged = session.staging_dir.join(&f.rel);
        match std::fs::read(&staged) {
            Ok(bytes) => {
                if sha256_hex(&bytes) != f.sha256_after {
                    skipped.push(json!({ "rel": f.rel,
                        "reason": "staged content did not match the approved change" }));
                }
            }
            Err(_) => skipped.push(json!({ "rel": f.rel, "reason": "body never arrived" })),
        }
    }
    if !skipped.is_empty() {
        return json!({ "type": "apply_result", "id": id, "status": "rejected",
            "reason": "the change that arrived did not match what you approved",
            "skipped": skipped });
    }

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    match commit_staged(root, run_id, &session.plan, &session.staging_dir, now_ms) {
        Ok((written, journal)) => json!({ "type": "apply_result", "id": id, "status": "applied",
            "written": written, "journalPath": journal.to_string_lossy() }),
        Err(e) => json!({ "type": "apply_result", "id": id, "status": "partial",
            "reason": format!("{e:#}") }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn normalize_rejects_traversal_and_absolute() {
        assert_eq!(normalize_rel("../etc/passwd"), None);
        assert_eq!(normalize_rel("a/../../b"), None);
        assert_eq!(normalize_rel("/etc/passwd"), None);
        assert_eq!(normalize_rel(""), None);
        assert_eq!(normalize_rel("."), None);
    }

    #[test]
    fn normalize_strips_dot_noise() {
        assert_eq!(normalize_rel("./src/App.tsx").as_deref(), Some("src/App.tsx"));
        assert_eq!(normalize_rel("././src//App.tsx").as_deref(), Some("src/App.tsx"));
        assert_eq!(normalize_rel("src/./App.tsx").as_deref(), Some("src/App.tsx"));
        assert_eq!(normalize_rel("a\\b\\c").as_deref(), Some("a/b/c"));
    }

    #[test]
    fn sensitive_matches_secrets() {
        for p in [
            ".env",
            ".env.local",
            "config/.env.production",
            "id_rsa",
            "keys/id_rsa.pub",
            "keys/id_ed25519",
            "home/.ssh/id_ecdsa",
            "id_dsa",
            "server.pem",
            "tls/private.key",
            "cert.p12",
            "cert.pfx",
            "AuthKey_ABC123.p8",
            "putty.ppk",
            "release.keystore",
            "app.jks",
            "infra/terraform.tfstate",
            "infra/terraform.tfstate.backup",
            "gcp-service-account.json",
            "serviceAccount.json",
            ".npmrc",
            ".netrc",
            ".pgpass",
            ".dockercfg",
            ".htpasswd",
            ".git/config",
            // Name hints still fire on data/config extensions, which is where
            // a real secret with one of those words lives.
            "lib/credentials.json",
            "my-password-store.txt",
            "config/secrets.yaml",
            "deploy/service-account.json",
        ] {
            assert!(is_sensitive_rel(p), "expected sensitive: {p}");
        }
    }

    #[test]
    fn sensitive_allows_code_files_named_after_credentials() {
        for p in [
            "src/components/PasswordField.tsx",
            "src/components/PasswordInput.vue",
            "src/hooks/usePasswordStrength.ts",
            "src/components/CredentialForm.jsx",
            "styles/password-meter.css",
            "src/lib/ServiceAccountBadge.tsx",
            "src/secrets.ts",
        ] {
            assert!(!is_sensitive_rel(p), "expected allowed: {p}");
        }
    }

    #[test]
    fn code_extension_does_not_launder_precise_rules() {
        for p in [
            "src/.env.ts",
            "infra/x.tfstate.ts",
            ".git/hooks/pre-commit.js",
            "keys/id_rsa.js",
        ] {
            assert!(is_sensitive_rel(p), "expected sensitive: {p}");
        }
    }

    #[test]
    fn sensitive_allows_ordinary_source() {
        for p in [
            "src/App.tsx",
            "package.json",
            "app/layout.tsx",
            "styles/globals.css",
            ".envrc",
            "environment.ts",
        ] {
            assert!(!is_sensitive_rel(p), "expected allowed: {p}");
        }
    }

    #[test]
    fn confine_reads_within_root_and_denies_escapes() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/App.tsx"), "export const x = 1;\n").unwrap();
        fs::write(root.join(".env"), "SECRET=1\n").unwrap();
        fs::write(root.join("terraform.tfstate"), "creds\n").unwrap();

        // `ghost.tsx` is listed but missing on disk (simulates post-walk deletion).
        let allowed: HashSet<String> =
            ["src/App.tsx", "ghost.tsx"].iter().map(|s| s.to_string()).collect();

        assert!(resolve_confined(&root, &allowed, "src/App.tsx").is_ok());

        assert!(matches!(
            resolve_confined(&root, &allowed, "../outside.txt"),
            Err(ReadDeny::Denied)
        ));

        assert!(matches!(
            resolve_confined(&root, &allowed, ".env"),
            Err(ReadDeny::Denied)
        ));
        assert!(matches!(
            resolve_confined(&root, &allowed, "terraform.tfstate"),
            Err(ReadDeny::Denied)
        ));

        // Paths outside `allowed` return Denied even if absent (no existence oracle).
        assert!(matches!(
            resolve_confined(&root, &allowed, "src/Missing.tsx"),
            Err(ReadDeny::Denied)
        ));

        assert!(matches!(
            resolve_confined(&root, &allowed, "ghost.tsx"),
            Err(ReadDeny::NotFound)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn confine_defeats_symlink_escape() {
        use std::os::unix::fs::symlink;
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("id_rsa"), "PRIVATE KEY\n").unwrap();

        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        symlink(outside.path().join("id_rsa"), root.join("innocent.txt")).unwrap();

        // Even if the symlink were in `allowed`, realpath confinement rejects it.
        let allowed: HashSet<String> = ["innocent.txt".to_string()].into_iter().collect();
        assert!(matches!(
            resolve_confined(&root, &allowed, "innocent.txt"),
            Err(ReadDeny::Denied)
        ));
    }

    #[test]
    fn yarn_releases_are_served_but_the_cache_is_not() {
        for served in [
            ".yarn/releases/yarn-4.13.0.cjs",
            ".yarn/patches/react-npm-18.2.0-1234.patch",
            ".yarn/plugins/@yarnpkg/plugin-workspace-tools.cjs",
            ".yarn/versions/abc123.yml",
            "packages/ui/.yarn/releases/yarn-3.6.0.cjs",
        ] {
            assert!(
                !is_pruned_rel(Path::new(served)),
                "expected served: {served}"
            );
        }
        for pruned in [
            ".yarn/cache/react-npm-18.2.0-abc.zip",
            ".yarn/unplugged/esbuild-npm-0.19.0/node_modules/esbuild/bin",
            ".yarn/install-state.gz",
            ".yarn/build-state.yml",
        ] {
            assert!(is_pruned_rel(Path::new(pruned)), "expected pruned: {pruned}");
        }
        for pruned in [
            "node_modules/react/index.js",
            ".git/config",
            "packages/ui/dist/index.mjs",
            "apps/web/.next/server/page.js",
        ] {
            assert!(is_pruned_rel(Path::new(pruned)), "expected pruned: {pruned}");
        }
        for served in ["src/App.tsx", ".yarnrc.yml", "packages/ui/src/Button.tsx"] {
            assert!(
                !is_pruned_rel(Path::new(served)),
                "expected served: {served}"
            );
        }
    }

    #[test]
    fn nx_caches_are_pruned_but_the_wrapper_is_served() {
        for served in [".nx/nxw.js", "nx.json", "nx", "packages/ui/.nx/nxw.js"] {
            assert!(
                !is_pruned_rel(Path::new(served)),
                "expected served: {served}"
            );
        }
        for pruned in [
            ".nx/cache/run.json",
            ".nx/cache/terminalOutputs/2997071500146446309",
            ".nx/workspace-data/project-graph.json",
            ".nx/workspace-data/project-graph.json~6f9f8d13",
            ".nx/installation/package.json",
            "packages/ui/.nx/cache/run.json",
        ] {
            assert!(is_pruned_rel(Path::new(pruned)), "expected pruned: {pruned}");
        }
    }

    #[test]
    fn manifest_and_read_gate_agree_about_yarn() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        fs::create_dir_all(root.join(".yarn/releases")).unwrap();
        fs::create_dir_all(root.join(".yarn/cache")).unwrap();
        fs::write(root.join(".yarn/releases/yarn-4.13.0.cjs"), "// yarn\n").unwrap();
        fs::write(root.join(".yarn/cache/react.zip"), "PK\x03\x04").unwrap();
        fs::write(root.join(".yarn/install-state.gz"), "gz").unwrap();
        fs::write(root.join(".yarnrc.yml"), "yarnPath: .yarn/releases/yarn-4.13.0.cjs\n").unwrap();

        let manifest = build_manifest(&root);
        let listed: Vec<&str> = manifest.files.iter().map(|f| f.0.as_str()).collect();
        assert!(listed.contains(&".yarn/releases/yarn-4.13.0.cjs"), "{listed:?}");
        assert!(listed.contains(&".yarnrc.yml"), "{listed:?}");
        assert!(!listed.contains(&".yarn/cache/react.zip"), "{listed:?}");
        assert!(!listed.contains(&".yarn/install-state.gz"), "{listed:?}");

        assert!(resolve_confined(&root, &manifest.allowed, ".yarn/releases/yarn-4.13.0.cjs").is_ok());
        assert!(matches!(
            resolve_confined(&root, &manifest.allowed, ".yarn/cache/react.zip"),
            Err(ReadDeny::Denied)
        ));
    }

    #[test]
    fn manifest_and_read_gate_agree_about_nx() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        fs::create_dir_all(root.join(".nx/workspace-data")).unwrap();
        fs::create_dir_all(root.join(".nx/cache")).unwrap();
        fs::write(root.join(".nx/nxw.js"), "// nx wrapper\n").unwrap();
        fs::write(root.join(".nx/workspace-data/project-graph.json~6f9f8d13"), "{}").unwrap();
        fs::write(root.join(".nx/cache/run.json"), "{}").unwrap();
        fs::write(root.join("nx.json"), "{ \"installation\": { \"version\": \"19.8.0\" } }").unwrap();

        let manifest = build_manifest(&root);
        let listed: Vec<&str> = manifest.files.iter().map(|f| f.0.as_str()).collect();
        assert!(listed.contains(&".nx/nxw.js"), "{listed:?}");
        assert!(listed.contains(&"nx.json"), "{listed:?}");
        assert!(
            !listed.contains(&".nx/workspace-data/project-graph.json~6f9f8d13"),
            "{listed:?}"
        );
        assert!(!listed.contains(&".nx/cache/run.json"), "{listed:?}");

        assert!(resolve_confined(&root, &manifest.allowed, ".nx/nxw.js").is_ok());
        assert!(matches!(
            resolve_confined(&root, &manifest.allowed, ".nx/cache/run.json"),
            Err(ReadDeny::Denied)
        ));
    }

    #[test]
    fn base64_read_chunks_and_reassembles() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let raw: Vec<u8> = (0..(MAX_BASE64_CHUNK_BYTES * 2 + 1234))
            .map(|i| (i % 256) as u8)
            .collect();
        fs::write(root.join("big.cjs"), &raw).unwrap();
        let allowed: HashSet<String> = ["big.cjs".to_string()].into_iter().collect();

        let mut assembled: Vec<u8> = Vec::new();
        let mut offset = 0usize;
        loop {
            let resp = handle_read(&root, &allowed, "big.cjs", offset, true, json!(1));
            assert_eq!(resp.get("status").and_then(|s| s.as_str()), Some("ok"));
            assert_eq!(
                resp.get("totalBytes").and_then(|s| s.as_u64()),
                Some(raw.len() as u64)
            );
            let chunk = base64::engine::general_purpose::STANDARD
                .decode(resp.get("content").and_then(|s| s.as_str()).unwrap())
                .unwrap();
            assert!(chunk.len() <= MAX_BASE64_CHUNK_BYTES);
            offset += chunk.len();
            assembled.extend_from_slice(&chunk);
            if !resp.get("truncated").and_then(|t| t.as_bool()).unwrap_or(false) {
                break;
            }
        }
        assert_eq!(assembled, raw);
    }

    #[test]
    fn cap_keeps_metadata_and_reports_what_it_dropped() {
        let mut all: Vec<(String, u64)> = Vec::new();
        all.push(("packages/deep/nested/pkg/package.json".to_string(), 10));
        for i in 0..(MAX_MANIFEST_FILES + 500) {
            all.push((format!("packages/twenty-front/src/f{i}.tsx"), 1));
        }
        let (files, truncated, dropped) = cap_manifest(all);
        assert!(truncated);
        assert_eq!(files.len(), MAX_MANIFEST_FILES);
        assert!(
            files
                .iter()
                .any(|f| f.0 == "packages/deep/nested/pkg/package.json"),
            "metadata must survive the cap regardless of depth or walk order"
        );
        assert_eq!(dropped.first().map(|d| d.0.as_str()), Some("packages/twenty-front"));
        assert_eq!(dropped.iter().map(|d| d.1).sum::<usize>(), 501);
        let mut sorted = files.clone();
        sorted.sort();
        assert_eq!(files, sorted);
    }

    #[test]
    fn dir_bucket_names_the_package_not_the_file() {
        assert_eq!(dir_bucket("packages/twenty-ui/src/Button.tsx"), "packages/twenty-ui");
        assert_eq!(dir_bucket("packages/twenty-ui"), "packages");
        assert_eq!(dir_bucket("package.json"), "(repo root)");
    }

    #[test]
    fn read_base64_roundtrips_raw_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let raw: Vec<u8> = vec![0x00, 0xFF, 0xFE, 0x01, 0x80, b'h', b'i', 0x7F];
        fs::write(root.join("logo.woff2"), &raw).unwrap();
        let allowed: HashSet<String> = ["logo.woff2".to_string()].into_iter().collect();

        let resp = handle_read(&root, &allowed, "logo.woff2", 0, true, json!(1));
        assert_eq!(resp.get("status").and_then(|s| s.as_str()), Some("ok"));
        assert_eq!(resp.get("totalBytes").and_then(|s| s.as_u64()), Some(raw.len() as u64));
        assert_eq!(resp.get("truncated").and_then(|s| s.as_bool()), Some(false));
        let encoded = resp.get("content").and_then(|s| s.as_str()).unwrap();
        let decoded = base64::engine::general_purpose::STANDARD.decode(encoded).unwrap();
        assert_eq!(decoded, raw);

        let text_resp = handle_read(&root, &allowed, "logo.woff2", 0, false, json!(2));
        assert!(text_resp.get("totalChars").is_some());
    }

    /// Shared fixture with `services/journey-worker/src/folderFilter.ts`.
    #[test]
    fn filter_rules_match_the_shared_cases() {
        let cases: Value = serde_json::from_str(include_str!("folder_filter_cases.json")).unwrap();
        let names = |key: &str| -> Vec<String> {
            cases[key]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect()
        };
        let own = |list: &[&str]| -> Vec<String> { list.iter().map(|s| s.to_string()).collect() };
        assert_eq!(names("ignoredDirNames"), own(crate::workspace_watcher::IGNORED_DIR_NAMES));
        assert_eq!(names("yarnServedSubdirs"), own(YARN_SERVED_SUBDIRS));
        assert_eq!(names("nxPrunedSubdirs"), own(NX_PRUNED_SUBDIRS));
        for case in cases["sensitive"].as_array().unwrap() {
            let (rel, want) = (case[0].as_str().unwrap(), case[1].as_bool().unwrap());
            assert_eq!(is_sensitive_rel(rel), want, "sensitive: {rel}");
        }
        for case in cases["pruned"].as_array().unwrap() {
            let (rel, want) = (case[0].as_str().unwrap(), case[1].as_bool().unwrap());
            assert_eq!(is_pruned_rel(Path::new(rel)), want, "pruned: {rel}");
        }
    }

    // ---- Local-mode write-back mailbox ----

    const FAST: MailboxWaits = MailboxWaits {
        plan: std::time::Duration::from_secs(10),
        commit: std::time::Duration::from_secs(10),
        poll: std::time::Duration::from_millis(20),
        heartbeat: std::time::Duration::from_millis(50),
    };

    fn yes_session() -> ApplySession {
        ApplySession {
            allowed_prefixes: Some(vec!["src".to_string()]),
            staging_dir: PathBuf::new(),
            plan: Vec::new(),
            confirmed: false,
            confirm: std::sync::Arc::new(|_files| {
                Box::pin(async { true })
                    as std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send>>
            }),
        }
    }

    fn planned(rel: &str, before: &[u8], after: &[u8]) -> Value {
        json!({
            "rel": rel,
            "sha256Before": sha256_hex(before),
            "sha256After": sha256_hex(after),
            "bytes": after.len(),
        })
    }

    async fn wait_for(path: &Path) -> Value {
        for _ in 0..400 {
            if let Ok(b) = fs::read(path) {
                if let Ok(v) = serde_json::from_slice::<Value>(&b) {
                    return v;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        panic!("{} never appeared", path.display());
    }

    fn write_atomic(path: &Path, v: &Value) {
        write_json_atomic(path, v).unwrap();
    }

    #[tokio::test]
    async fn mailbox_applies_an_approved_change() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/Button.tsx"), b"old").unwrap();
        let mailbox = tmp.path().join("mailbox");
        prepare_apply_mailbox(&mailbox).unwrap();
        assert!(mailbox.join("daemon.json").is_file());

        let task = tokio::spawn({
            let (root, mailbox) = (root.clone(), mailbox.clone());
            async move {
                apply_via_mailbox_with(&root, "run1", &mailbox, yes_session(), FAST).await
            }
        });

        write_atomic(
            &mailbox.join("plan.json"),
            &json!({ "summary": "s", "files": [planned("src/Button.tsx", b"old", b"new")] }),
        );
        let plan = wait_for(&mailbox.join("plan-result.json")).await;
        assert_eq!(plan["status"], "accepted", "{plan}");
        fs::create_dir_all(mailbox.join("staging/src")).unwrap();
        fs::write(mailbox.join("staging/src/Button.tsx"), b"new").unwrap();
        write_atomic(&mailbox.join("commit.json"), &json!({}));
        let result = wait_for(&mailbox.join("result.json")).await;
        assert_eq!(result["status"], "applied", "{result}");
        task.await.unwrap().unwrap();
        assert_eq!(fs::read(root.join("src/Button.tsx")).unwrap(), b"new");
        assert!(!mailbox.join("daemon.json").exists(), "the heartbeat goes when the loop ends");
    }

    #[tokio::test]
    async fn mailbox_rejects_a_drifted_or_out_of_scope_plan() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/Button.tsx"), b"edited since").unwrap();
        fs::write(root.join("README.md"), b"x").unwrap();
        let mailbox = tmp.path().join("mailbox");
        prepare_apply_mailbox(&mailbox).unwrap();
        let task = tokio::spawn({
            let (root, mailbox) = (root.clone(), mailbox.clone());
            async move {
                apply_via_mailbox_with(&root, "run2", &mailbox, yes_session(), FAST).await
            }
        });
        write_atomic(
            &mailbox.join("plan.json"),
            &json!({ "summary": "s", "files": [planned("README.md", b"x", b"y")] }),
        );
        let plan = wait_for(&mailbox.join("plan-result.json")).await;
        assert_eq!(plan["status"], "rejected", "{plan}");
        task.await.unwrap().unwrap();
        assert_eq!(fs::read(root.join("README.md")).unwrap(), b"x");

        // A second exchange: in scope, but the file changed underneath.
        prepare_apply_mailbox(&mailbox).unwrap();
        let task = tokio::spawn({
            let (root, mailbox) = (root.clone(), mailbox.clone());
            async move {
                apply_via_mailbox_with(&root, "run2", &mailbox, yes_session(), FAST).await
            }
        });
        write_atomic(
            &mailbox.join("plan.json"),
            &json!({ "summary": "s", "files": [planned("src/Button.tsx", b"old", b"new")] }),
        );
        let plan = wait_for(&mailbox.join("plan-result.json")).await;
        assert_eq!(plan["status"], "rejected");
        assert_eq!(plan["conflicts"][0], "src/Button.tsx");
        task.await.unwrap().unwrap();
    }

    #[test]
    fn mailbox_vetting_has_no_size_caps() {
        let allowed: HashSet<String> = (0..65).map(|i| format!("src/f{i}.ts")).collect();
        let prefixes = vec!["src".to_string()];
        let plan: Vec<PlannedFile> = (0..65)
            .map(|i| PlannedFile {
                rel: format!("src/f{i}.ts"),
                sha256_before: String::new(),
                sha256_after: String::new(),
                bytes: 3_000_000,
                create: false,
            })
            .collect();
        assert!(!vet_plan_with_limits(&plan, &allowed, Some(&prefixes), Some(ApplyLimits::RELAY))
            .is_empty());
        assert!(vet_plan_with_limits(&plan, &allowed, Some(&prefixes), None).is_empty());
    }
}
