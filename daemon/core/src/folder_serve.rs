//! Folder-import file server (issue #223) — the trust boundary.
//!
//! When a user picks a local folder to import, the journey-import agent still
//! runs on the Fly worker; this module serves that folder's files to the agent
//! on demand over the relay socket. The worker asks and the daemon decides.
//! Because the worker runs a potentially prompt-injected LLM loop (see
//! `.claude/docs/agent-security.md`), enforcement lives here and is
//! non-bypassable by the agent. Every requested path passes, in order:
//!
//!   1. **Canonicalize** the agent-supplied relative path (strip `./`, drop
//!      `.`/empty segments, reject `..` and absolute paths), mirroring
//!      `export/writeGuard.ts:canonicalizeRel`.
//!   2. **Confinement** to the chosen root via `fs::canonicalize` (realpath),
//!      requiring the result to stay under the canonical root. This defeats
//!      symlink escape (a live working tree can contain a symlink pointing at
//!      `~/.ssh`, which a shallow clone never would).
//!   3. **Secret deny-list** — `.env*`, `*.pem/.key/.p12/.pfx`, `id_rsa*`,
//!      `.npmrc`/`.netrc`, `.git/`, and `secret`/`credential`/`password`
//!      substrings — ported from `src/untrusted.ts:SENSITIVE_FILE_PATTERNS`.
//!      This matters more here than for a clone: a working tree carries
//!      gitignored, uncommitted `.env` files a clone never had.
//!   4. **`.gitignore` prune** (+ the hardcoded deny-list, [`is_pruned_rel`])
//!      via the `ignore` crate, so `node_modules`/build output/gitignored
//!      files never appear in the manifest and can't be read.
//!   5. **Size cap** — refuse files over [`MAX_FILE_BYTES`] (text) or
//!      [`MAX_BINARY_FILE_BYTES`] (base64); the manifest ships sizes so the
//!      agent can avoid a 5 MB lockfile before asking.
//!
//! The manifest is produced through the same filter, and the read path serves
//! only paths in that filtered allow-set (see [`build_manifest`] /
//! [`resolve_confined`]). A path the agent can never read never appears in the
//! tree, and a path that isn't in the tree (a gitignored `terraform.tfstate`, a
//! secret with a non-obvious name) cannot be read by guessing its name either.
//! `.gitignore` enforcement therefore holds on the read path as well as in the
//! manifest.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use globset::{Glob, GlobSet, GlobSetBuilder};
use ignore::WalkBuilder;
use regex::RegexBuilder;
use serde_json::{json, Value};

use crate::convex_client::{ConvexHttpClient, FolderServeGrant};
use crate::folder_apply::{
    check_preconditions, commit_staged, sha256_hex, vet_plan_with_limits, ApplyLimits, ApplySession,
    PlannedFile, ServeMode,
};
use crate::relay_client::RelayConnection;

// Keep these in lockstep with the worker's caps (fileSource.ts) so folder runs
// behave like github/local runs.
const MAX_FILE_CHARS: usize = 12_000;
const MAX_GREP_RESULTS: usize = 80;
const MAX_GREP_LINE: usize = 240;
// A hard byte ceiling for a single text read. The manifest advertises sizes so
// the agent normally avoids big files; this refuses the pathological case (a
// generated bundle / lockfile the agent stumbles into) rather than streaming
// megabytes just to truncate at 12k chars.
const MAX_FILE_BYTES: u64 = 2_000_000;
// The ceiling for the binary (base64) read path, used by the DS-import
// materializer, which downloads the whole filtered tree to build against. It is
// much higher than the text ceiling because these bytes do not go into anyone's
// context; they go onto disk to be compiled. A repo's committed package-manager
// binary (Yarn Berry's `.yarn/releases/yarn-4.x.cjs` is ~5.8 MB), a >2 MB font
// or a large icon sprite are all build inputs whose absence fails the build,
// and under the old shared 2 MB cap every one of them was silently dropped.
// Reads above this are still refused (`too_large`).
const MAX_BINARY_FILE_BYTES: u64 = 16_000_000;
// Raw bytes returned per base64 read frame. The relay caps a frame at 8 MB
// (`services/relay/src/index.ts`) and base64 inflates ~1.33×, so a whole-file
// response above ~6 MB would be dropped by the socket rather than the guard.
// The worker reads a large file in successive `offset` requests instead
// (`truncated` tells it to come back for more).
const MAX_BASE64_CHUNK_BYTES: usize = 3_000_000;
// Cap the manifest so a giant monorepo can't blow the frame. The agent gets a
// `truncated` flag (plus per-directory drop counts) when this bites. The
// agent's own view is capped far lower and separately, by `MAX_LIST_RESULTS` in
// the worker's `remoteSource.ts`, so this number covers the wire frame and the
// materializer's download volume rather than context.
const MAX_MANIFEST_FILES: usize = 40_000;
// Companion byte budget, so the count cap can't outrun the relay's 8 MB frame
// on a repo with very long paths. Roughly `{"path":"…","size":N},` per entry.
const MAX_MANIFEST_BYTES: usize = 6_000_000;
const MANIFEST_ENTRY_OVERHEAD_BYTES: usize = 32;
// The worker's default grep glob (code files only). Kept identical.
const DEFAULT_GREP_GLOB: &str = "**/*.{ts,tsx,js,jsx,vue,mjs,cjs,html,json}";

/// True for a root too broad to ever be a legitimate "import this project"
/// pick: the filesystem root, the user's home dir, or a shallow/system path.
/// Every front door that lets a page choose the folder (the desktop app's
/// picker, the local stack's `local serve-folder`) refuses these, so a folder
/// import can never expose `$HOME` or `/`. Expects a canonical path.
pub fn is_dangerous_import_root(path: &Path) -> bool {
    // Depth 0/1 ("/", "/Users", "/Volumes") is never a project folder.
    let depth = path
        .components()
        .filter(|c| matches!(c, std::path::Component::Normal(_)))
        .count();
    if depth < 2 {
        return true;
    }
    if let Some(home) = directories::BaseDirs::new().map(|b| b.home_dir().to_path_buf()) {
        let home = std::fs::canonicalize(&home).unwrap_or(home);
        if path == home {
            return true;
        }
    }
    const BLOCKED: &[&str] = &[
        "/", "/System", "/Library", "/Applications", "/private", "/Volumes", "/usr", "/bin",
        "/sbin", "/etc", "/var", "/tmp", "/Users", "/home", "/opt", "/private/tmp",
        "/private/var", "/private/etc",
    ];
    BLOCKED.iter().any(|b| path == Path::new(b))
}

/// Entry point invoked by the tray command. Authorizes the serve grant, builds
/// the filtered manifest, dials the relay, and answers file requests until the
/// run ends or the socket drops. `folder` is the user-picked directory.
///
/// `run_kind` selects which run table the id lives in: `"journey"` (journey
/// import) or `"designSystem"` (DS import, issue #223). It only steers which
/// `authorizeFolderServe` mutation the daemon calls; the serve loop + the whole
/// enforcement boundary are identical for both.
pub async fn serve_folder_run(
    client: &ConvexHttpClient,
    run_id: &str,
    run_kind: &str,
    folder: &Path,
) -> Result<()> {
    serve_folder_run_with_mode(client, run_id, run_kind, folder, ServeMode::ReadOnly).await
}

/// As [`serve_folder_run`], but with an explicit mode.
///
/// The `mode` parameter carries the write authorization (issue #244). Import
/// callers use [`serve_folder_run`], which passes [`ServeMode::ReadOnly`] as a
/// literal, so the apply frames below are unreachable for them rather than
/// merely rejected. Only the tray's apply command constructs
/// [`ServeMode::Apply`], and only after a native confirmation.
pub async fn serve_folder_run_with_mode(
    client: &ConvexHttpClient,
    run_id: &str,
    run_kind: &str,
    folder: &Path,
    mode: ServeMode,
) -> Result<()> {
    serve_inner(client, run_id, run_kind, folder, mode, None).await
}

/// As [`serve_folder_run`], read-only, with a grant the caller has already
/// obtained from [`ConvexHttpClient::authorize_folder_serve`].
///
/// This lets a tray command authorize while the editor waits, so a refused
/// grant reaches the user as an error, and spawn only the serve loop. When the
/// command spawned the whole of [`serve_folder_run`] instead, it returned `Ok`
/// before authorizing, and a refusal was a log line nobody saw.
pub async fn serve_folder_run_with_grant(
    client: &ConvexHttpClient,
    run_id: &str,
    run_kind: &str,
    folder: &Path,
    grant: FolderServeGrant,
) -> Result<()> {
    serve_inner(client, run_id, run_kind, folder, ServeMode::ReadOnly, Some(grant)).await
}

/// As [`serve_folder_run_with_mode`], with a grant the caller has already
/// obtained from [`ConvexHttpClient::authorize_folder_serve`]. Used by
/// `statecraft local apply-folder` so `localApi.mjs` learns whether the
/// initial grant succeeded before returning to the browser.
pub async fn serve_folder_run_with_grant_and_mode(
    client: &ConvexHttpClient,
    run_id: &str,
    run_kind: &str,
    folder: &Path,
    grant: FolderServeGrant,
    mode: ServeMode,
) -> Result<()> {
    serve_inner(client, run_id, run_kind, folder, mode, Some(grant)).await
}

async fn serve_inner(
    client: &ConvexHttpClient,
    run_id: &str,
    run_kind: &str,
    folder: &Path,
    mut mode: ServeMode,
    grant: Option<FolderServeGrant>,
) -> Result<()> {
    // Canonicalize the root once. All confinement checks compare against this
    // realpath, so a symlinked project dir is handled correctly and every
    // per-file `canonicalize` result can be `starts_with`-checked against it.
    let root = std::fs::canonicalize(folder)
        .with_context(|| format!("resolving folder {}", folder.display()))?;
    if !root.is_dir() {
        return Err(anyhow!("{} is not a directory", root.display()));
    }

    // Get the rendezvous secret + relay endpoint (user-JWT gated server-side).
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

    // In apply mode the worker connects twice for one run: once to materialize
    // the tree, then again minutes later, after the agent has written and
    // verified, to apply the result. `materializeFolderToTemp` closes the
    // socket as soon as the download finishes, which would end this loop and
    // leave nobody at the relay for the second connection.
    //
    // So an apply session re-dials and waits instead of returning. Having the
    // editor re-serve when it notices the run reach the applying phase races a
    // 90-second pairing window for no benefit, and it would make a single user
    // gesture ("apply this") depend on the editor still being open at the right
    // moment.
    //
    // Read-only sessions keep the old behaviour: one connection, then done.
    let mut attempts_left = if matches!(mode, ServeMode::Apply(_)) { 3 } else { 1 };
    let mut applied = false;
    loop {
    let grant = if attempts_left == 3 || matches!(mode, ServeMode::ReadOnly) {
        grant.clone()
    } else {
        // A fresh grant per reconnect: the first secret may have expired, and
        // re-minting is refused server-side once the run is terminal, which is
        // the signal to stop waiting.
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

    // Stream the manifest once, up front, so the worker can navigate/glob
    // without round-trips.
    let manifest_frame = json!({
        "type": "manifest",
        "files": files.iter().map(|f| json!({ "path": f.0, "size": f.1 })).collect::<Vec<_>>(),
        "truncated": truncated,
        // Which directories lost files to the cap, loudest first. The worker
        // shows this to the agent, since "this list is short" is only useful
        // alongside where it is short.
        "truncatedDirs": dropped_by_dir
            .iter()
            .map(|(dir, n)| json!({ "dir": dir, "dropped": n }))
            .collect::<Vec<_>>(),
    });
    conn.send_json(&manifest_frame).await?;
    tracing::info!(run_id, "folder-serve: paired, manifest sent; serving");

    // Serve loop: answer read/grep until the worker closes the socket (run
    // done) or it drops. Requests are handled sequentially: a folder import is
    // one agent, and ordering keeps the code simple.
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
                // Binary-safe mode: the worker's folder materializer (DS import)
                // asks for raw bytes base64-encoded; everything else gets the
                // utf8-lossy text path. Same gate either way.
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
            // ---- apply (issue #244) ------------------------------------
            // Every arm is inside `if let ServeMode::Apply`, so on a read-only
            // socket these frames fall through to the ignore arm below exactly
            // like any unknown verb. There is no "apply is disabled" branch to
            // get inverted by a later edit.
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
            // `list_files`/glob are answered by the worker from the manifest;
            // it never asks us. Anything else is noise; ignore it.
            _ => {}
        }
    }

    conn.close().await;
    // Read-only: one connection and we're done. Apply: the first disconnect is
    // the materialize finishing, so come back for the write, unless the apply
    // already landed or attempts have run out.
    attempts_left -= 1;
    if applied || attempts_left == 0 || matches!(mode, ServeMode::ReadOnly) {
        break;
    }
    tracing::info!(run_id, attempts_left, "folder-apply: worker disconnected, waiting for it to come back");
    }
    Ok(())
}

// ---- Local mode -------------------------------------------------------------
//
// In Local mode the worker runs on this machine. It reads the chosen folder
// directly, so nothing is served over the relay. The daemon records the
// folder's canonical path on the run, and that is the only fact the worker
// uses to find it.
//
// Write-back still goes through the daemon, because the daemon is what vets
// the paths and asks the user. The two sides talk through a mailbox directory
// the daemon owns (`apply_state_dir("apply-mailbox", run_id)`), recorded on the
// run next to the path. Every file is written to `<name>.tmp` and renamed:
//
//   1. The daemon clears the mailbox and keeps `daemon.json` fresh
//      (`{"pid", "updatedAt"}`, every 2 s) while it waits.
//   2. The worker writes `plan.json`: `{"summary", "files": [PlannedFile]}`.
//   3. The daemon claims it (renames it to `plan.claimed.json`), runs the same
//      vetting, staleness check and confirmation as the relay path, with no
//      size caps, and writes `plan-result.json`.
//   4. On `accepted`, the worker writes each body to `staging/<rel>` and then
//      `commit.json`. The daemon re-hashes the staged bodies, commits them, and
//      writes `result.json`. On anything else the exchange ends there.

/// Local mode: record `folder` on the run so the worker on this machine reads
/// it directly. Returns `false` on a team server. Nothing is recorded there and
/// the caller serves over the relay as before.
pub async fn record_local_folder_if_local(
    client: &ConvexHttpClient,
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
        // Prune the hardcoded deny-list directories (node_modules, .git, build
        // output, …) regardless of .gitignore, as belt and suspenders.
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
        // Secret deny-list — never advertise or serve a sensitive path.
        if is_sensitive_rel(&rel_str) {
            continue;
        }
        // Defense-in-depth: a symlinked file whose real target escapes the
        // root, or lands in an ignored/sensitive path, must not be listed.
        // Drop the entry if we can't even canonicalize it (the read path would
        // deny it anyway, so advertising it is pointless).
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
        // Passed every filter → readable. Record it in the allow-set (uncapped)
        // and as a candidate for the advertised list.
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

/// Rank, then cap, then sort.
///
/// Repo metadata is never dropped, everything else is ordered by depth then
/// path (shallower files are the navigable ones), and whatever still doesn't
/// fit is reported per directory. Capping before sorting (issue #249) instead
/// took whatever the walker reached first, so a repo bigger than the cap
/// advertised a tidy, alphabetical list while thousands of files were missing
/// by walk order: Twenty CRM has 26,668 eligible files against a 20,000 cap,
/// and whether its design-system package survived was luck, since it landed
/// at walk position 62. A repo whose DS package fell late in the walk would
/// fail to build with no visible cause, because the materializer copies only
/// what the manifest lists, and a file that isn't advertised isn't in the
/// tree the build compiles.
fn cap_manifest(all: Vec<(String, u64)>) -> (Vec<(String, u64)>, bool, Vec<(String, usize)>) {
    let total = all.len();
    // Decorate-sort-undecorate: (tier, depth, path) as one comparable tuple, so
    // the ranking is computed once per entry rather than per comparison.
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

    // Loudest buckets first, then capped. The count comes from `files` above
    // rather than this list, so trimming the report cannot flip `truncated`.
    let mut dropped_by_dir: Vec<(String, usize)> = dropped.into_iter().collect();
    dropped_by_dir.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    dropped_by_dir.truncate(10);

    (files, truncated, dropped_by_dir)
}

/// Files that carry how the repo builds rather than what it renders. Never
/// dropped by the cap: they are few, they are small, and losing one turns a
/// diagnosable failure into a mystery (a missing `package.json` reads as "this
/// package doesn't exist", a missing `.yarnrc.yml` as "this repo doesn't pin a
/// package manager").
fn is_repo_metadata(rel: &str) -> bool {
    // Everything we newly serve under `.yarn/` is here by definition.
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
    // `vite.config.ts`, `nx.json`-adjacent `*.config.mjs`, etc.
    if let Some((stem, ext)) = base.rsplit_once('.') {
        if matches!(ext, "ts" | "js" | "mjs" | "cjs" | "mts" | "cts") && stem.ends_with(".config") {
            return true;
        }
    }
    false
}

/// The reporting bucket for a dropped path: its first two segments, which in a
/// monorepo is the package (`packages/twenty-front`).
fn dir_bucket(rel: &str) -> String {
    let mut segs = rel.split('/');
    match (segs.next(), segs.next(), segs.next()) {
        // Three-or-more segments: the file is inside `a/b/…`.
        (Some(a), Some(b), Some(_)) => format!("{a}/{b}"),
        // Exactly two: the file is `a/b`, so its directory is `a`.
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
            // Two ceilings, because the two read modes spend the bytes
            // differently: a text read ends up in the agent's context (and is
            // truncated to 12k chars anyway), while a base64 read ends up on
            // disk as a build input.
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
                // Binary-safe path (folder materializer): return raw bytes so
                // fonts/images/package-manager binaries reconstruct exactly. No
                // utf8 lossy pass, no char slicing.
                //
                // Chunked on `offset`: base64 inflates ~1.33×, so a whole-file
                // response for anything past ~6 MB would exceed the relay's
                // 8 MB frame and be dropped by the socket rather than refused
                // by a guard. The worker loops until `truncated` is false.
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
            // Lossy UTF-8 (source files are text; a stray invalid byte
            // shouldn't fail the whole read). Char-slice to mirror the worker's
            // `buf.slice(offset, offset + MAX_FILE_CHARS)`.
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

/// Canonicalize + confine + deny-list a single requested path. Returns the
/// realpath on success. `NotFound` for a path that doesn't exist; `Denied` for
/// traversal, symlink escape, or a sensitive/ignored/gitignored path.
///
/// The authoritative gate is `allowed` — the set of relative paths the manifest
/// walk accepted (respecting `.gitignore`, the secret deny-list, and symlink
/// confinement). A path absent from it is denied before we touch the disk, so
/// a gitignored secret with a non-obvious name (e.g. `terraform.tfstate`) can't
/// be read by a guessed path even though the name-based deny-list wouldn't catch
/// it. The per-request `normalize_rel` / `is_sensitive_rel` / realpath checks
/// below remain as defense-in-depth.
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
    // Confinement — realpath (symlinks resolved) must stay under root.
    if !real.starts_with(root) {
        return Err(ReadDeny::Denied);
    }
    // Re-check the resolved path against the deny-list / ignore-list, so a
    // benign-looking symlink can't point at a secret or an ignored dir inside
    // the root.
    if let Ok(real_rel) = real.strip_prefix(root) {
        if is_pruned_rel(real_rel) || is_sensitive_rel(&real_rel.to_string_lossy()) {
            return Err(ReadDeny::Denied);
        }
    }
    Ok(real)
}

/// Mirror of `export/writeGuard.ts:canonicalizeRel` + the traversal rejection:
/// backslashes → `/`, strip leading `./`, drop `.`/empty segments, reject any
/// `..` segment or a leading `/` (absolute). Returns `None` when the path is
/// absolute, escapes, or is empty.
fn normalize_rel(rel: &str) -> Option<String> {
    let slashed = rel.replace('\\', "/");
    let mut s = slashed.trim();
    while let Some(rest) = s.strip_prefix("./") {
        s = rest;
    }
    if s.starts_with('/') {
        return None; // absolute
    }
    let mut segs: Vec<&str> = Vec::new();
    for seg in s.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return None; // traversal
        }
        segs.push(seg);
    }
    if segs.is_empty() {
        return None;
    }
    Some(segs.join("/"))
}

/// Code-file extensions, where a `password`/`secret`/`credential` in the name
/// is almost always a UI component or a helper rather than a stored
/// credential. Mirrors `untrusted.ts:CODE_EXTENSIONS` and deliberately excludes
/// data/config extensions (`json`, `yaml`, `txt`, …), which is where a real
/// secret carrying one of those words lives.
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

/// Public wrapper so the apply path (issue #244) canonicalizes identically to
/// the read path. One implementation, so the two gates can't disagree about
/// what a path is.
pub fn normalize_rel_pub(rel: &str) -> Option<String> {
    normalize_rel(rel)
}

/// Port of `services/journey-worker/src/untrusted.ts:isSensitivePath`
/// (keep the two in lockstep). Operates on a forward-slashed relative path.
/// Case-insensitive.
pub(crate) fn is_sensitive_rel(rel: &str) -> bool {
    let lower = rel.replace('\\', "/").to_lowercase();
    // Precise: Terraform state routinely carries live credentials and is
    // commonly gitignored in a working tree. Always applied.
    if lower.contains(".tfstate") {
        return true;
    }
    // Fuzzy name hints: a bare substring anywhere in the path. These earn
    // their keep on data/config files (`credentials.json`) but produce false
    // positives on source, where the same words name ordinary UI. The false
    // positive is expensive in both directions: the agent cannot read
    // `PasswordField.tsx`, and on the apply path it cannot write it either, so
    // a component the designer edited becomes one that can never ship.
    //
    // Residual risk accepted deliberately: a credential in a file named
    // `secrets.ts` inside a component library is already far outside any
    // practice this guard could rescue, while `.env`, the case that actually
    // happens, is matched precisely below, as is the `.gitignore` prune.
    if !has_code_extension(&lower)
        && (lower.contains("secret")
            || lower.contains("credential")
            || lower.contains("password")
            || lower.contains("service-account")
            || lower.contains("serviceaccount"))
    {
        return true;
    }
    // Suffixes: private-key / cert / keystore containers.
    for suf in [
        ".pem", ".key", ".p12", ".pfx", ".p8", ".ppk", ".jks", ".keystore",
    ] {
        if lower.ends_with(suf) {
            return true;
        }
    }
    // Per-segment: .env(.…), SSH private keys of every common algorithm, and
    // the well-known credential dotfiles.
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

/// Subdirectories of `.yarn/` that are committed and needed for an install, so
/// they must be served even though the watcher ignores `.yarn` wholesale.
///
/// - `releases/` holds the package-manager binary itself. A Yarn Berry repo
///   pins it with `yarnPath: .yarn/releases/yarn-4.x.cjs` in `.yarnrc.yml`;
///   without the file, install dies with `ENOENT` before resolving anything.
/// - `patches/` is required by any `resolutions` entry using the `patch:`
///   protocol, `plugins/` by any repo with a custom Berry plugin. Both are
///   committed for the same reason and fail the same way.
/// - `versions/` is Berry's release-notes folder, and is small enough to
///   serve.
///
/// Everything else under `.yarn/` (`cache/`, `unplugged/`, `install-state.gz`,
/// `build-state.yml`) is large and regenerable; it stays pruned.
const YARN_SERVED_SUBDIRS: &[&str] = &["releases", "patches", "plugins", "versions"];

/// The children of `.nx/` that are pure derived state, and the only ones we
/// prune. The inverse shape of [`YARN_SERVED_SUBDIRS`] — there the served
/// children are named, here the pruned ones are, because that is the way round
/// each tool documents its own `.gitignore`.
///
/// `.nx` is in [`crate::workspace_watcher::IGNORED_DIR_NAMES`] because nx
/// rewrites `workspace-data/` on every invocation and a repo whose
/// `install.workspaceBuildCommand` runs nx rebuilds forever (#277). Inheriting
/// that here wholesale would be the `.yarn/releases` mistake of #249 in a new
/// costume: when `nx.json` carries an `"installation"` key — the nx *wrapper*
/// shape, as dialpad/dialtone does — `.nx/nxw.js` and the root `nx` shim are
/// **committed**, and pruning them fails the install on the very wrapper it was
/// told to run. That is also why such a repo enumerates three sub-paths in its
/// `.gitignore` instead of writing `.nx/`.
///
/// Nothing else under `.nx/` is needed to serve a folder import: the caches are
/// derived (118 MB on dialtone, a large slice of the `MAX_MANIFEST_FILES`
/// budget), and `installation/` is npm-installed on demand by `nxw.js`.
const NX_PRUNED_SUBDIRS: &[&str] = &["cache", "workspace-data", "installation"];

/// Should this repo-relative path be pruned from the served tree?
///
/// The folder server used to share [`crate::workspace_watcher::IGNORED_DIR_NAMES`]
/// verbatim. That list is right for the watcher and wrong here: its `.yarn` entry
/// exists because Yarn's cache and install-state churn during every install, and
/// a burst of events mid-install used to pile up parallel installs. This module
/// has no watcher and no debounce, so the justification does not apply, and
/// inheriting it meant no Yarn Berry repo could be folder-imported at all
/// (issue #249).
///
/// So this is the same base list with two path-level exceptions (`.yarn`, and
/// `.nx` for the same reason — see [`NX_PRUNED_SUBDIRS`]). It takes the whole
/// relative path rather than a single name, which makes "prune `.yarn/cache`
/// but serve `.yarn/releases`" expressible.
pub(crate) fn is_pruned_rel(rel: &Path) -> bool {
    let segs: Vec<&str> = rel
        .components()
        .filter_map(|c| match c {
            std::path::Component::Normal(n) => n.to_str(),
            _ => None,
        })
        .collect();
    for (i, seg) in segs.iter().enumerate() {
        // `.yarn` is in IGNORED_DIR_NAMES, so this arm has to come first.
        if *seg == ".yarn" {
            return match segs.get(i + 1) {
                // The child decides, not the parent.
                Some(next) => !YARN_SERVED_SUBDIRS.contains(next),
                // `.yarn` itself: descend and judge each child.
                None => false,
            };
        }
        // `.nx` is in IGNORED_DIR_NAMES too, and for the same reason has to be
        // judged a child at a time. Inverse of the `.yarn` arm: here the named
        // children are the regenerable ones.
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

/// `filter_entry` predicate shared by the manifest walk and the grep walk.
/// Directories only. A file whose name happens to collide with an ignored
/// directory name is caught by the per-entry recheck in [`build_manifest`],
/// which is also what prunes `.yarn/install-state.gz` (a file sitting directly
/// under a directory we now descend into).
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
    // Build the regex with the worker's flag semantics (i/m/s only). Rust's
    // regex dialect differs slightly from JS but covers the common cases the
    // agent uses (classes, alternation, anchors).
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
            // Fall back to the default glob rather than erroring, matching the
            // worker's forgiving behaviour.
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
        // Per-file size cap (mirrors handle_read's MAX_FILE_BYTES): never slurp
        // a huge committed bundle/lockfile wholesale into memory just to grep
        // it. Without this a broad glob (`**/*` / `**/*.json`) over a repo with
        // a few large committed files could spike the daemon's RSS on the
        // user's own machine. Symlink escape is not a concern here: the walk
        // keeps `follow_links(false)` (the default), so a symlink is reported
        // as a non-`is_file` entry and skipped above, so grep only ever reads
        // real files rooted under `root`.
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

// ---- apply handlers (issue #244) ------------------------------------------

/// Vet a proposed set of writes, then ask the user.
///
/// Order matters: every gate runs before the dialog, so the user is shown a
/// decision that has already been validated, rather than a list containing
/// something we were going to refuse anyway. No byte has moved at this point;
/// the plan frame is metadata only.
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
        // Log the per-path reasons here, on the machine that made the decision.
        // The wire summary is deliberately coarse, and this is the only place
        // that knows which of the six rules fired; without it an apply refusal
        // is undiagnosable from the log alone.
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

    // Staleness interlock: refuse the whole plan if anything drifted, so a
    // change is never half-applied over a file someone edited underneath us.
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

/// Stage one file's body outside the repo. Never writes into the working tree;
/// that only happens in `apply_commit`, after every body has arrived.
fn handle_apply_chunk(session: &mut ApplySession, frame: &Value) -> Result<()> {
    if !session.confirmed {
        return Err(anyhow!("chunk before an accepted plan"));
    }
    let rel = frame.get("rel").and_then(|x| x.as_str()).unwrap_or("");
    // Only paths from the accepted plan. A chunk naming anything else is
    // either a bug or an attempt to smuggle a path past the vetting.
    if !session.plan.iter().any(|f| f.rel == rel) {
        return Err(anyhow!("chunk for an unplanned path: {rel}"));
    }
    let b64 = frame.get("contentBase64").and_then(|x| x.as_str()).unwrap_or("");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .context("decoding chunk")?;
    let dest = session.staging_dir.join(rel);
    // Confinement inside staging too: it is cheap, and staging paths come from
    // the same untrusted side as everything else.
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

/// Re-vet the staged set, then rename each file into place.
///
/// This is gate two, mirroring `open_pr`'s re-validation on the GitHub path:
/// the bodies that actually arrived are hashed and checked against what was
/// approved, so an accepted plan can't be followed by different content.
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

    /// The name hints must not fire on code files. Before this, a design system
    /// with a `PasswordField` component could be inlined but never written
    /// back: the read path hid it and the write guard refused it, so the
    /// component the designer edited could never ship.
    #[test]
    fn sensitive_allows_code_files_named_after_credentials() {
        for p in [
            "src/components/PasswordField.tsx",
            "src/components/PasswordInput.vue",
            "src/hooks/usePasswordStrength.ts",
            "src/components/CredentialForm.jsx",
            "styles/password-meter.css",
            "src/lib/ServiceAccountBadge.tsx",
            // Deliberate: a code file whose stem is the word. See the residual
            // risk note on `is_sensitive_rel`.
            "src/secrets.ts",
        ] {
            assert!(!is_sensitive_rel(p), "expected allowed: {p}");
        }
    }

    /// A code extension must not launder the precise rules; those apply to
    /// every file regardless of extension.
    #[test]
    fn code_extension_does_not_launder_precise_rules() {
        for p in [
            "src/.env.ts",       // .env(.) segment rule
            "infra/x.tfstate.ts", // .tfstate substring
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
            ".envrc", // not .env(.|$), must not match, mirrors the JS regex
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

        // The allow-set is what the manifest walk produced. `.env` /
        // `terraform.tfstate` are excluded from it (deny-list / would be
        // gitignored) even though they exist on disk; `ghost.tsx` is in the set
        // but not on disk (simulates a race: listed, then deleted).
        let allowed: HashSet<String> =
            ["src/App.tsx", "ghost.tsx"].iter().map(|s| s.to_string()).collect();

        // Normal file present in the allow-set resolves.
        assert!(resolve_confined(&root, &allowed, "src/App.tsx").is_ok());

        // Traversal is denied (normalize rejects `..`).
        assert!(matches!(
            resolve_confined(&root, &allowed, "../outside.txt"),
            Err(ReadDeny::Denied)
        ));

        // A secret that exists on disk but is absent from the allow-set is
        // denied. The read path enforces the manifest's filter as well as the
        // name-based deny-list.
        assert!(matches!(
            resolve_confined(&root, &allowed, ".env"),
            Err(ReadDeny::Denied)
        ));
        assert!(matches!(
            resolve_confined(&root, &allowed, "terraform.tfstate"),
            Err(ReadDeny::Denied)
        ));

        // A path not in the allow-set is denied even if it doesn't exist (no
        // filesystem probe / oracle).
        assert!(matches!(
            resolve_confined(&root, &allowed, "src/Missing.tsx"),
            Err(ReadDeny::Denied)
        ));

        // A path in the allow-set that vanished from disk is NotFound.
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
        // A benign-looking name inside the root that points at a secret outside.
        symlink(outside.path().join("id_rsa"), root.join("innocent.txt")).unwrap();

        // Even if the allow-set somehow contained the symlink name (it will not
        // in practice, since symlinks are skipped by the manifest walk), realpath
        // confinement resolves it and sees it escapes root. Defense-in-depth.
        let allowed: HashSet<String> = ["innocent.txt".to_string()].into_iter().collect();
        assert!(matches!(
            resolve_confined(&root, &allowed, "innocent.txt"),
            Err(ReadDeny::Denied)
        ));
    }

    /// Issue #249: a Yarn Berry repo pins its package manager at
    /// `.yarn/releases/yarn-4.x.cjs`. Pruning all of `.yarn/` (the watcher's
    /// rule, inherited here) meant install died with ENOENT on the very binary
    /// it was told to run, so no Berry repo could be folder-imported.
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
        // The rest of the watcher's list still applies unchanged.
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
        // #277 put `.nx` in IGNORED_DIR_NAMES for the watcher's sake. Inheriting
        // that here wholesale would repeat #249: when `nx.json` sets an
        // `"installation"` key, `.nx/nxw.js` and the root `nx` shim are
        // committed, and pruning them fails the install on its own wrapper.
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

    /// The manifest walk and the read gate have to agree: a path we advertise
    /// must be readable, and one we prune must be denied even by exact name.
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
        // The twin of the yarn pair above, which exists to catch the
        // "advertised in the manifest, then denied on read" drift.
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

    /// A file past the base64 chunk ceiling comes back in successive `offset`
    /// requests and reassembles byte-for-byte. Without this, Yarn's ~5.8 MB
    /// release binary would base64-inflate past the relay's 8 MB frame cap and
    /// be dropped by the socket rather than refused by a guard.
    #[test]
    fn base64_read_chunks_and_reassembles() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        // Two-and-a-bit chunks of non-utf8 bytes.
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

    /// Truncation must be deterministic and metadata-preserving. Before issue
    /// #249 the cap took walk order and the sort ran after, so the list looked
    /// complete while arbitrary files were missing.
    #[test]
    fn cap_keeps_metadata_and_reports_what_it_dropped() {
        let mut all: Vec<(String, u64)> = Vec::new();
        // One package.json buried deep, plus enough noise to blow any cap.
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
        // Sorted for the wire after the cap, not before it.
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
        // Binary-safety regression (issue #223, DS import): the materializer
        // reads with encoding:'base64' so fonts/images survive. A utf8-lossy read
        // would corrupt these bytes (0xFF/0xFE aren't valid UTF-8); base64 must
        // return them intact.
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

        // The text path on the same bytes is lossy and would not round-trip,
        // confirming the base64 branch ran rather than the text one.
        let text_resp = handle_read(&root, &allowed, "logo.woff2", 0, false, json!(2));
        assert!(text_resp.get("totalChars").is_some());
    }

    /// The worker keeps its own copy of these rules
    /// (`services/journey-worker/src/folderFilter.ts`) and tests it against the
    /// same file, so a rule changed on one side fails a test on the other.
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
