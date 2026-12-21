//! Per-project sync engine.
//!
//! Uses HTTP polling of `listIdsForProject`, backing off from `POLL_MIN_MS` to
//! `POLL_MAX_MS` while idle. Local Y.Doc updates are
//! batched and flushed to `yjsUpdates.append`.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::{mpsc, Notify};
use tokio::time::{sleep, Instant};
use tracing::{error, info, warn};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{merge_updates_v1, Array, Doc, ReadTxn, StateVector, Transact, Update};

use crate::convex_client::{
    ConvexHttpClient, QueryWakeSubscription, StateRenderParseErrorPayload, UpdateMeta,
};
use crate::locks::lock_recover;
use crate::serializer::{
    FolderWrite,
    adopt_orphans_from_disk, apply_meta_from_disk, apply_state_code_from_disk,
    apply_states_order_from_disk, apply_sticky_notes_from_disk, apply_transitions_from_disk,
    doc_source_slugs, read_sync_baseline_ms,
    reconcile_offline_deletions, scan_source_slugs_with_mtime, write_ydoc_to_folder_reporting,
    ReplacedFile,
};
use crate::saved_doc;
use crate::state_status::{
    validate_and_write_status_file_with_replaced, RuntimeStatusSnapshot, StateValidationResult,
};
use crate::yjs_schema::{get_states, get_transitions, ORIGIN_REMOTE, ORIGIN_SEED};

const POLL_MIN_MS: u64 = 2_000;
// Idle cap for the yjs poll. A teammate's edit reaches this folder within this
// time. Local edits are picked up at once by the disk watcher and flush loop.
// The backoff snaps back to POLL_MIN_MS the moment a row is applied.
const POLL_MAX_MS: u64 = 10_000;
// After this many consecutive empty polls, double the interval (up to the cap).
const BACKOFF_AFTER_EMPTY: u32 = 3;
const FLUSH_MS: u64 = 150;
const DISK_DEBOUNCE_MS: u64 = 200;
// Disk-rescan safety net cadence. A low-frequency backstop (issue #178): if
// the filesystem watcher silently stalls, this loop still re-ingests on-disk
// source edits so local work isn't dropped indefinitely. The apply_* path is
// idempotent (no-op when disk == doc), so a healthy project rescans for free.
const RESCAN_INTERVAL_MS: u64 = 20_000;
// Validate is fired by the disk loop after each rewrite. Debounce a bit
// longer than disk so a burst of state edits coalesces into one validator
// pass; tens of milliseconds per state, so the whole pass is sub-second.
const VALIDATE_DEBOUNCE_MS: u64 = 500;
// Runtime status poll cadence — the SyncEngine fetches `stateRenderStatus`
// rows from Convex on this interval so canvas errors flow into _status.md.
// Same backoff curve as the yjs poll loop: tighten when a row changes and
// slow down when nothing is moving.
const RUNTIME_POLL_MIN_MS: u64 = 3_000;
// Idle cap, matching POLL_MAX_MS. The poll resets to MIN whenever a row
// changes.
const RUNTIME_POLL_MAX_MS: u64 = 10_000;
const RUNTIME_POLL_BACKOFF_AFTER_QUIET: u32 = 3;
const ECHO_WINDOW_MS: u64 = 800;
// attendance rows go stale at 60s on the server. We ping at 45s, comfortably
// under that window so the workspace "Synced" indicator (daemonsForProject /
// daemonsForWorkspace) stays lit. The park tier stops this loop for idle
// projects.
const PRESENCE_PING_MS: u64 = 45_000;
// Max byte budget for a single `yjsUpdates:append`. Updates travel as base64,
// which is about 4/3 larger, so an 8 MiB batch is about 11 MiB on the wire.
// That stays under the request limits: 64 MiB in Local mode
// (`MAX_RPC_BODY_BYTES` in `server/runtime/httpServer.ts`) and 32 MB behind
// the team server's Caddy (`deploy/Caddyfile`). It also stays under
// `MAX_ROW_BYTES = 12 MiB` in `convex/lib/yjsLog.ts`.
const MAX_APPEND_BYTES: usize = 8 * 1024 * 1024;
// Flush-retry backstop cadence. The flush loop only runs when the observer
// pokes it on a doc change, so a swallowed append failure with no later edit
// would never retry. This timer re-pokes while `pending` is non-empty,
// starting tight (recover from a transient blip within ~2s) and backing off
// toward the poll cap during a sustained outage. Mirrors POLL_MIN/MAX_MS.
const FLUSH_RETRY_MIN_MS: u64 = 2_000;
const FLUSH_RETRY_MAX_MS: u64 = 30_000;
// Park idle projects. The daemon runs a sync engine for every accessible
// project. After a project sees no doc activity (no local edit ingested, no
// remote update pulled) for `PARK_AFTER_MS`, its loops go dormant. Presence
// and runtime-status polls pause, and the yjs poll drops to a wake-poll. Any
// doc change (local or remote) bumps `last_activity` through the update
// observer and un-parks the engine. Files stay mirrored on disk for every
// project.
const PARK_AFTER_MS: u64 = 5 * 60_000;
// Wake-poll cadence for a parked project's yjs loop. This loop keeps running
// so a remote edit is noticed and un-parks the engine.
const PARK_POLL_MS: u64 = 20_000;

pub type WrittenPaths = Arc<Mutex<Vec<(Instant, PathBuf)>>>;

pub struct SyncEngine {
    pub project_id: String,
    pub project_folder: PathBuf,
    pub doc: Arc<Doc>,
    client: ConvexHttpClient,
    client_id: String,
    applied_ids: Arc<Mutex<HashSet<String>>>,
    /// Max `_creationTime` (ms since epoch as f64) we've applied from Convex.
    /// Used as the `since` lower bound on future `listIdsForProject` calls so
    /// idle polls are indexed range scans that touch zero rows.
    last_creation_time: Arc<Mutex<Option<f64>>>,
    pending: Arc<Mutex<Vec<Vec<u8>>>>,
    written_paths: WrittenPaths,
    /// Canvas-side render status fetched from Convex by the runtime poll
    /// loop. The validate loop reads this snapshot every cycle so disk
    /// triggers (no fresh poll) still merge in the latest known runtime
    /// info. Default-empty until the first poll completes.
    runtime_status: Arc<Mutex<RuntimeStatusSnapshot>>,
    stop_tx: mpsc::Sender<()>,
    /// Fan-out stop signal for loops that the single-consumer `stop_tx` mpsc
    /// can't reach (the poll loop already owns that receiver). The disk-rescan
    /// loop waits on this so it terminates on `stop()`, before reconcile
    /// archives a removed project's folder, rather than racing the move.
    stop_notify: Arc<Notify>,
    /// Epoch-ms of the last successful `write_to_disk`. The rescan backstop
    /// only re-ingests on-disk files whose mtime is *newer* than this, so it
    /// never reverts a remote edit that's reached the doc but not yet been
    /// flushed to disk (the ~200ms disk-debounce window). Only genuine
    /// external edits, whose mtime postdates our own last write, are applied.
    last_disk_write_ms: Arc<AtomicU64>,
    /// Consecutive `flush_pending` failures (an append rejected, or the network
    /// down). `0` = healthy. Surfaced in `_status.md` so a local doc that's
    /// ahead of Convex shows as degraded instead of cleanly synced, and read by
    /// the tray's "Sync now" to decide whether a project needs a full-state
    /// re-push. The flush-retry backstop keeps trying until `pending` drains.
    flush_failures: Arc<AtomicU64>,
    /// Last parse status pushed to Convex per `stateId`, so
    /// `push_parse_results_to_convex` can skip re-reporting an unchanged
    /// result. The validate loop re-parses every state on each cycle (fired
    /// by disk writes, the presence loop, and the runtime poll), but a
    /// state's parse result only changes when its code is edited — without
    /// this dedup, every cycle re-wrote the identical `stateRenderStatus`
    /// row for every clean state, which was the single largest source of
    /// `stateRenderStatus:reportParse` function calls.
    last_pushed_parse: Arc<Mutex<HashMap<String, Option<StateRenderParseErrorPayload>>>>,
    /// Epoch-ms of the last doc activity (any update, local edit ingested or
    /// remote row applied, seen by the update observer). Drives F5 parking:
    /// once this is older than `PARK_AFTER_MS`, the polling loops go dormant.
    /// Seeded to "now" at construction so a freshly-started engine has its
    /// full startup window before it can park.
    last_activity: Arc<AtomicU64>,
    hydrated: Arc<AtomicBool>,
    yjs_room_active: Arc<AtomicBool>,
    yjs_room_tx: mpsc::Sender<Vec<u8>>,
    /// The Yjs log generation (oldest row id) this doc was built from. Sent
    /// with appends and room auth, so the server can refuse a doc built before
    /// a reset (`rebaseFramework`).
    generation: Arc<Mutex<Option<String>>>,
    /// Set once the log has been reset under this engine. The doc holds the
    /// old content and must never be merged again: syncing stops and the
    /// daemon restarts the engine (see [`SyncEngine::needs_restart`]).
    generation_stale: Arc<AtomicBool>,
    /// Where the engine saves its whole document (see [`crate::saved_doc`]).
    /// `None` turns saving off.
    docs_dir: Option<PathBuf>,
    /// Hash of the last document and generation saved, so an unchanged
    /// document is not written again on every folder write.
    last_saved_hash: Mutex<Option<u64>>,
    /// Set after the engine's first folder write. Files that write moved to
    /// `_trash/` are listed in `startup_replaced`.
    first_write_done: AtomicBool,
    /// Local files the first folder write replaced with the server's version.
    /// Shown in `_status.md` until the engine stops.
    startup_replaced: Mutex<Vec<ReplacedFile>>,
    /// Set when a folder write was skipped because the document could not be
    /// saved while edits were waiting to be sent. The flush loop runs the
    /// write once `pending` drains.
    disk_write_deferred: AtomicBool,
}

/// Milliseconds since the Unix epoch (`0` if the clock is before it).
fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// File mtime in epoch milliseconds, `0` when the timestamp can't be read
/// (missing file / unreadable). Mirrors the conversion in
/// `serializer::scan_source_slugs_with_mtime` so the rescan's order-file gate
/// compares against `last_disk_write_ms` on the same scale (#189).
fn file_mtime_ms(path: &std::path::Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|md| md.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// How many updates from the front of `pending` to merge into the next append,
/// greedily filling up to `max_bytes` (budgeted by the sum of update lengths,
/// a safe upper bound on the merged size). Always returns at least 1 for a
/// non-empty slice: a single update can't be split, so an over-budget update
/// is appended alone (and surfaces the clearest error if it is too big for
/// the server to accept). Returns 0 only for an empty slice.
/// Lock the outbound update queue, treating a poisoned lock as a possible
/// *loss* of updates.
///
/// `pending` is the one mutex here where recovery is not the whole story. Its
/// contents cannot be structurally corrupt, since `push` and `drain` on a
/// `Vec<Vec<u8>>` always leave a valid `Vec`, but a `drain` interrupted by a
/// panic may have taken updates that were never sent. We cannot tell which, so
/// we assume the worst and bump `flush_failures`, which routes into the existing
/// repair path: `sync_now` force-pushes full state for any engine with failures,
/// and a full-state push is the CRDT-correct answer to a possibly-lost delta.
///
/// Cheap on the happy path: `is_poisoned` is a relaxed atomic load.
fn lock_pending<'a>(
    pending: &'a Mutex<Vec<Vec<u8>>>,
    flush_failures: &AtomicU64,
) -> std::sync::MutexGuard<'a, Vec<Vec<u8>>> {
    if pending.is_poisoned() {
        warn!(
            "[sync] outbound queue lock was poisoned — assuming updates may have been \
             lost and scheduling a full-state push"
        );
        flush_failures.fetch_add(1, Ordering::Relaxed);
    }
    lock_recover(pending)
}

fn append_batch_len(pending: &[Vec<u8>], max_bytes: usize) -> usize {
    let mut budget: usize = 0;
    let mut count: usize = 0;
    for upd in pending {
        if count > 0 && budget + upd.len() > max_bytes {
            break;
        }
        budget += upd.len();
        count += 1;
    }
    count
}

/// The doc's state and transition counts, ridden along on every append
/// (issue #288) so the denormalised Home-list numbers on the `projects` row
/// track what the daemon actually wrote.
///
/// **Materialises the root containers before opening the read tx, and that
/// ordering is the whole function.** `get_states` is `get_or_insert_array`,
/// whose `transact_mut()` argument is evaluated unconditionally — even when
/// the container already exists — and that takes the doc store's write lock.
/// The lock is not reentrant, so calling it while an outer `doc.transact()`
/// read guard is alive blocks the thread on itself and never returns. Same
/// rule, same reason, as `serializer::write_ydoc_to_folder`; having it in one
/// function is what makes it testable.
fn doc_counts(doc: &Doc) -> (u32, u32) {
    let states = get_states(doc);
    let transitions = get_transitions(doc);
    let txn = doc.transact();
    (states.len(&txn), transitions.len(&txn))
}

impl SyncEngine {
    pub async fn start(
        project_id: String,
        project_folder: PathBuf,
        client: ConvexHttpClient,
        session_id: String,
        docs_dir: Option<PathBuf>,
    ) -> Result<Arc<Self>> {
        std::fs::create_dir_all(&project_folder)?;
        // yrs defaults to OffsetKind::Bytes (UTF-8); we override to Utf16 so
        // Text indices match the browser's JS Yjs semantics and the
        // UTF-16-based diff in serializer::apply_text_diff.
        let doc_opts = yrs::Options {
            offset_kind: yrs::OffsetKind::Utf16,
            ..yrs::Options::default()
        };
        let doc = Arc::new(Doc::with_options(doc_opts));
        // Persistent per-install session id (minted once, stored on disk).
        // Shared across all engines so one daemon = one attendance row per
        // project, and so stop_all can leave them all with a single mutation.
        let client_id = session_id;
        let applied_ids: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
        let pending: Arc<Mutex<Vec<Vec<u8>>>> = Arc::new(Mutex::new(Vec::new()));
        let written_paths: WrittenPaths = Arc::new(Mutex::new(Vec::new()));
        // F5 activity clock, bumped by the update observer on every doc change.
        let last_activity: Arc<AtomicU64> = Arc::new(AtomicU64::new(epoch_ms()));
        // Constructed here rather than inline in the struct literal below so the
        // update observer can share it. See `lock_pending`.
        let flush_failures: Arc<AtomicU64> = Arc::new(AtomicU64::new(0));

        let (flush_tx, mut flush_rx) = mpsc::channel::<()>(32);
        let (disk_tx, mut disk_rx) = mpsc::channel::<()>(32);
        let (validate_tx, mut validate_rx) = mpsc::channel::<()>(32);
        let (stop_tx, mut stop_rx) = mpsc::channel::<()>(4);
        let (yjs_room_tx, yjs_room_rx) = mpsc::channel::<Vec<u8>>(64);
        let yjs_room_active = Arc::new(AtomicBool::new(false));
        let generation: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let generation_stale = Arc::new(AtomicBool::new(false));

        // Hook the doc's update observer to batch outgoing updates and
        // schedule disk writes.
        let pending_clone = Arc::clone(&pending);
        let flush_failures_observer = Arc::clone(&flush_failures);
        let flush_tx_clone = flush_tx.clone();
        let disk_tx_clone = disk_tx.clone();
        let last_activity_observer = Arc::clone(&last_activity);
        let observer_project_id = project_id.clone();
        let update_sub = doc
            .observe_update_v1(move |_tx, e| {
                // Any doc update, whether a local edit ingested from disk, an
                // in-app write, or a remote row applied, counts as activity for
                // F5 parking. Bump unconditionally so a parked project wakes on
                // the first change of any kind.
                last_activity_observer.store(epoch_ms(), Ordering::Relaxed);
                // e.origin is Option<&Origin>. Skip remote/seed echoes for
                // the outgoing queue but always ping the disk writer.
                let origin_bytes = _tx
                    .origin()
                    .map(|o| o.as_ref().to_vec())
                    .unwrap_or_default();
                let is_remote = origin_bytes == ORIGIN_REMOTE || origin_bytes == ORIGIN_SEED;
                tracing::debug!(
                    "[observer] update {} bytes, origin={:?}, is_remote={}",
                    e.update.len(),
                    String::from_utf8_lossy(&origin_bytes),
                    is_remote,
                );
                if !is_remote {
                    lock_pending(&pending_clone, &flush_failures_observer).push(e.update.clone());
                    // These channels carry a wake-up ping rather than the
                    // payload, which lives in `pending` and the doc. A `Full`
                    // error means a ping is already queued and the loop will
                    // drain everything anyway: benign backpressure, and common
                    // during the initial seed burst. Only `Closed` means the
                    // receiving loop is gone and updates have stopped, which is
                    // the issue #178 silent-stall signal worth warning on.
                    if let Err(TrySendError::Closed(())) = flush_tx_clone.try_send(()) {
                        tracing::warn!(
                            "[observer:{}] flush channel closed — outgoing updates have stopped",
                            observer_project_id,
                        );
                    }
                }
                // Same: `Full` is benign (a write is already pending and
                // coalesces every change); `Closed` means the disk loop died and
                // the folder has silently stopped syncing — the #178 stall path.
                if let Err(TrySendError::Closed(())) = disk_tx_clone.try_send(()) {
                    tracing::warn!(
                        "[observer:{}] disk channel closed — folder writes have stopped (issue #178)",
                        observer_project_id,
                    );
                }
            })
            .context("observe_update_v1")?;
        // yrs `Subscription` is a Drop guard that removes the observer when
        // dropped, but it isn't Send/Sync so we can't hold it on a struct
        // that will be cloned into tokio tasks. Leaking it is safe: the
        // daemon is a long-lived process and the observer needs to live for
        // the entire lifetime of the engine anyway.
        std::mem::forget(update_sub);

        let engine = Arc::new(Self {
            project_id: project_id.clone(),
            project_folder: project_folder.clone(),
            doc: Arc::clone(&doc),
            client: client.clone(),
            client_id: client_id.clone(),
            applied_ids: Arc::clone(&applied_ids),
            last_creation_time: Arc::new(Mutex::new(None)),
            pending: Arc::clone(&pending),
            written_paths: Arc::clone(&written_paths),
            runtime_status: Arc::new(Mutex::new(RuntimeStatusSnapshot::default())),
            stop_tx,
            stop_notify: Arc::new(Notify::new()),
            last_disk_write_ms: Arc::new(AtomicU64::new(0)),
            flush_failures: Arc::clone(&flush_failures),
            last_pushed_parse: Arc::new(Mutex::new(HashMap::new())),
            last_activity: Arc::clone(&last_activity),
            hydrated: Arc::new(AtomicBool::new(false)),
            yjs_room_active: Arc::clone(&yjs_room_active),
            yjs_room_tx,
            generation: Arc::clone(&generation),
            generation_stale: Arc::clone(&generation_stale),
            docs_dir,
            last_saved_hash: Mutex::new(None),
            first_write_done: AtomicBool::new(false),
            startup_replaced: Mutex::new(Vec::new()),
            disk_write_deferred: AtomicBool::new(false),
        });
        // The flush-retry backstop (spawned below) re-pokes the flush loop
        // while `pending` is non-empty, so clone a sender for it before the
        // top-level handles are dropped.
        let flush_tx_retry = flush_tx.clone();
        // flush_tx / disk_tx fall out of scope here. The observer holds its
        // own clones (leaked via mem::forget above) so the channels stay
        // open for the spawned receivers below. validate_tx is kept alive
        // by the disk loop's clone (below).
        let _ = (flush_tx, disk_tx);

        // Initial sync: pull everything, apply, materialize. If the
        // yjsUpdates table is empty (CLI-created project that no
        // browser client has opened yet), seed it server-side from the
        // project's `body` before the disk write. Otherwise
        // `_order.json` stays `[]` and every state file stays
        // unmaterialised on disk. The browser does the same seed
        // lazily on first open via `yjsUpdates:seedIfEmpty`; the
        // server-side mutation runs the same encoder so the resulting
        // bytes are identical. Idempotent: the mutation no-ops if any
        // updates already exist for this project.
        let had_updates = engine.pull_and_apply(true).await?;
        if !had_updates {
            match engine
                .client
                .seed_yjs_from_body_if_empty(&engine.project_id)
                .await
            {
                Ok(res) if res.seeded => {
                    tracing::info!(
                        "[sync:{}] seeded yjsUpdates from project body",
                        engine.project_id,
                    );
                    // Re-pull so the engine's local doc picks up the
                    // newly-inserted snapshot.
                    let _ = engine.pull_and_apply(true).await?;
                }
                Ok(_) => {
                    // Concurrent seed by a browser client is fine,
                    // their seed is the same bytes.
                }
                Err(err) => {
                    warn!(
                        "[sync:{}] seedYjsFromBodyIfEmpty failed: {err:#}",
                        engine.project_id,
                    );
                }
            }
        }
        // Bring back anything the last run of sync held but had not sent (see
        // `restore_saved_doc`). Before the reconcile below, so a file this run
        // would otherwise overwrite already matches the doc.
        engine.restore_saved_doc();
        // Startup reconcile (#189). The doc has just been hydrated from Convex.
        // Rather than blindly writing it to disk (cloud-wins, which silently
        // clobbered newer local files and resurrected local deletions on every
        // restart-to-recover), reconcile disk against the doc using the
        // persisted baseline so local work made while the daemon was down wins:
        //
        //   1. Load the baseline (epoch-ms of our last disk write) so "newer
        //      than our last write" is meaningful across restarts. Defaults to
        //      0 on a missing/old manifest, so everything looks newer and gets
        //      re-ingested (idempotent when disk == doc), the safe direction.
        //   2. Adopt never-synced orphan files (issue #178) so the write below
        //      doesn't archive them away as "removed".
        //   3. Reconcile offline *deletions*: a previously-synced slug now
        //      missing from disk is dropped from `_order.json`. Startup-only:
        //      file-absence is a delete signal only when nothing is mid-write.
        //   4. Rescan: re-apply files edited after the baseline (local wins) and
        //      re-apply `_order.json` incl. the just-pruned deletions. `false`
        //      suppresses the "watcher may have stalled" warning, since a cold
        //      start finding offline edits is expected, not a stall.
        //   5. Write the reconciled doc to disk (stamps a fresh baseline).
        //
        // Conflict policy: the newer local copy wins. This is a single-user
        // tool, so the user's last local edit is what they expect to keep, and
        // any overwritten cloud revision is preserved as immutable
        // projectSnapshots and agent-turn version checkpoints.
        engine
            .last_disk_write_ms
            .store(read_sync_baseline_ms(&engine.project_folder), Ordering::Relaxed);
        if let Err(err) = adopt_orphans_from_disk(&engine.doc, &engine.project_folder) {
            warn!(
                "[sync:{}] orphan adoption failed: {err:#}",
                engine.project_id
            );
        }
        match reconcile_offline_deletions(&engine.project_folder) {
            Ok(n) if n > 0 => info!(
                "[sync:{}] startup reconcile dropped {n} offline deletion(s)",
                engine.project_id
            ),
            Ok(_) => {}
            Err(err) => warn!(
                "[sync:{}] offline-deletion reconcile failed: {err:#}",
                engine.project_id
            ),
        }
        engine.rescan_disk_inner(false);
        engine.write_to_disk().context("initial disk write")?;
        // The initial `_status.md` write is *scheduled*, not awaited. See the
        // ping just after the validate loop is spawned. It is two per-state
        // serial loops (a `node` spawn each, then a Convex mutation each, none
        // of which dedupe on a cold start), and this function is awaited once
        // per project by the daemon's startup reconcile. On a sync root with
        // ~1,769 states that put roughly an hour of `node` spawns and Convex
        // round trips in front of the moment the daemon starts listening for
        // build requests at all (issue #265).
        //
        // Nothing depends on it having happened by the time we return: no Rust
        // reads `_status.md` back, and `project errors --wait` baselines the
        // existing `stateRenderStatus` rows and waits for a *fresh* report, so
        // a report arriving 500ms later satisfies it either way.

        // Presence ping so the "Synced" indicator shows this daemon.
        // Immediate first ping, then every PRESENCE_PING_MS.
        if let Err(err) = client
            .attendance_ping(&project_id, &client_id)
            .await
        {
            warn!("[presence:{}] initial ping failed: {err:#}", project_id);
        }
        // Seed the cached "is a browser watching" flag once up front so the
        // first runtime-driven `_status.md` write reflects an open canvas
        // without waiting a full PRESENCE_PING_MS. Best-effort. This flag
        // used to ride along on every render-status poll, but reading the
        // churny `presence` table there made that hot query uncacheable, so
        // it's sourced here, on the slow attendance cadence, instead.
        match client.project_has_fresh_presence(&project_id).await {
            Ok(fresh) => {
                let flipped = {
                    let mut snap = lock_recover(&engine.runtime_status);
                    let flipped = snap.has_fresh_presence != fresh;
                    snap.has_fresh_presence = fresh;
                    flipped
                };
                if flipped {
                    let _ = validate_tx.try_send(());
                }
            }
            Err(err) => warn!(
                "[presence:{}] initial freshness poll failed: {err:#}",
                project_id
            ),
        }
        let validate_tx_for_presence = validate_tx.clone();
        let presence_engine = Arc::clone(&engine);
        tokio::spawn(async move {
            loop {
                sleep(Duration::from_millis(PRESENCE_PING_MS)).await;
                // F5: a parked project stops pinging presence entirely. The
                // workspace "Synced" indicator goes stale after 60s, but no
                // one is meaningfully watching a project untouched for minutes;
                // the first edit (local or remote) bumps `last_activity` and
                // this resumes on the next tick.
                if presence_engine.is_parked() {
                    continue;
                }
                if let Err(err) = presence_engine
                    .client
                    .attendance_ping(&presence_engine.project_id, &presence_engine.client_id)
                    .await
                {
                    warn!(
                        "[presence:{}] ping failed: {err:#}",
                        presence_engine.project_id
                    );
                }
                // Refresh the presence-freshness flag that drives the
                // `_status.md` runtime footer. Only ping the validate loop
                // when it actually flips, so we don't rewrite the file every
                // PRESENCE_PING_MS for nothing.
                match presence_engine
                    .client
                    .project_has_fresh_presence(&presence_engine.project_id)
                    .await
                {
                    Ok(fresh) => {
                        let flipped = {
                            let mut snap =
                                lock_recover(&presence_engine.runtime_status);
                            let flipped = snap.has_fresh_presence != fresh;
                            snap.has_fresh_presence = fresh;
                            flipped
                        };
                        if flipped {
                            let _ = validate_tx_for_presence.try_send(());
                        }
                    }
                    Err(err) => warn!(
                        "[presence:{}] freshness poll failed: {err:#}",
                        presence_engine.project_id
                    ),
                }
            }
        });

        // Native binary Yjs room stream (`WS /api/yjs/<project_id>`): exchanges
        // raw Yjs v1 state-vector diffs (`0x01`) and updates (`0x02`) in `<5ms`
        // without base64 JSON encoding.
        engine.client.spawn_yjs_room_client(
            engine.project_id.clone(),
            engine.client_id.clone(),
            Arc::clone(&engine.doc),
            ORIGIN_REMOTE,
            Arc::clone(&engine.yjs_room_active),
            Arc::clone(&engine.generation),
            Arc::clone(&engine.generation_stale),
            yjs_room_rx,
            Arc::clone(&engine.stop_notify),
        );

        // Reactive WebSocket wakeup listener (`WS /api/sync`) using the constant-size
        // (~48-byte) `yjsUpdates:latestWatermarkForProject` query (zero `O(N²)`
        // traffic amplification) + `stateRenderStatus:listForProject`.
        let yjs_wake = Arc::new(Notify::new());
        let runtime_wake = Arc::new(Notify::new());
        engine.client.spawn_query_wake_listener(
            vec![
                QueryWakeSubscription {
                    path: "yjsUpdates:latestWatermarkForProject".to_string(),
                    args: serde_json::json!({
                        "projectId": engine.project_id,
                    }),
                    wake: Arc::clone(&yjs_wake),
                },
                QueryWakeSubscription {
                    path: "stateRenderStatus:listForProject".to_string(),
                    args: serde_json::json!({
                        "projectId": engine.project_id,
                    }),
                    wake: Arc::clone(&runtime_wake),
                },
            ],
            Arc::clone(&engine.stop_notify),
        );

        // Poll loop with reactive WS wakeup + exponential HTTP back-off fallback.
        // While the binary Yjs room WS is live, skip redundant 2s HTTP polls and
        // run `pull_and_apply` only on explicit watermark wakeups (e.g. external
        // server-side `mcpWrite` / worker mutations) or slow safety backstop.
        let poll_engine = Arc::clone(&engine);
        let yjs_wake_for_poll = Arc::clone(&yjs_wake);
        tokio::spawn(async move {
            let mut interval_ms: u64 = POLL_MIN_MS;
            let mut empty_streak: u32 = 0;
            loop {
                let room_live = poll_engine.yjs_room_active.load(Ordering::Relaxed);
                let effective_interval = if poll_engine.is_parked() || room_live {
                    PARK_POLL_MS
                } else {
                    interval_ms
                };
                let woke_by_ws;
                tokio::select! {
                    w = async {
                        tokio::select! {
                            _ = sleep(Duration::from_millis(effective_interval)) => false,
                            _ = yjs_wake_for_poll.notified() => true,
                        }
                    } => { woke_by_ws = w; }
                    _ = stop_rx.recv() => { info!("[sync:{}] stop", poll_engine.project_id); break; }
                }
                if room_live && !woke_by_ws {
                    continue;
                }
                match poll_engine.pull_and_apply(false).await {
                    Ok(true) => {
                        interval_ms = POLL_MIN_MS;
                        empty_streak = 0;
                    }
                    Ok(false) => {
                        empty_streak = empty_streak.saturating_add(1);
                        if empty_streak >= BACKOFF_AFTER_EMPTY {
                            let next = (interval_ms.saturating_mul(2)).min(POLL_MAX_MS);
                            if next != interval_ms {
                                tracing::debug!(
                                    "[sync:{}] idle, backing off poll {}ms → {}ms",
                                    poll_engine.project_id, interval_ms, next
                                );
                            }
                            interval_ms = next;
                        }
                    }
                    Err(err) => {
                        warn!("[sync:{}] poll error: {err:#}", poll_engine.project_id);
                        empty_streak = empty_streak.saturating_add(1);
                    }
                }
            }
        });

        // Flush loop: debounce rapid local updates, merge, append.
        let flush_engine = Arc::clone(&engine);
        tokio::spawn(async move {
            loop {
                match flush_rx.recv().await {
                    Some(_) => {
                        sleep(Duration::from_millis(FLUSH_MS)).await;
                        // drain any further pokes that arrived during the sleep.
                        while flush_rx.try_recv().is_ok() {}
                        if let Err(err) = flush_engine.flush_pending().await {
                            warn!("[sync:{}] flush error: {err:#}", flush_engine.project_id);
                        }
                    }
                    None => break,
                }
            }
        });

        // Disk loop: debounce and rewrite folder on local or remote changes.
        // After every successful rewrite, ping the validate loop so the
        // _status.md gets refreshed too.
        let disk_engine = Arc::clone(&engine);
        let validate_tx_for_disk = validate_tx.clone();
        tokio::spawn(async move {
            loop {
                match disk_rx.recv().await {
                    Some(_) => {
                        sleep(Duration::from_millis(DISK_DEBOUNCE_MS)).await;
                        while disk_rx.try_recv().is_ok() {}
                        match disk_engine.write_to_disk() {
                            Ok(()) => {
                                let _ = validate_tx_for_disk.try_send(());
                            }
                            Err(err) => warn!(
                                "[sync:{}] disk error: {err:#}",
                                disk_engine.project_id
                            ),
                        }
                    }
                    None => break,
                }
            }
        });

        // Validate loop: debounce, then re-run static validation across
        // every state and rewrite `_status.md`, merging in whatever runtime
        // status the poll loop has cached. Cheap enough to redo in full
        // each time (single Node spawn per state, ms-scale parse).
        let validate_engine = Arc::clone(&engine);
        // The cold-start pass, deferred off `start`'s critical path. Same call
        // with the same arguments the loop would make (`runtime_status` is
        // still empty here, so its `runtime_ref` is `None` either way), just
        // 500ms later and not blocking the caller.
        let _ = validate_tx.try_send(());
        tokio::spawn(async move {
            loop {
                match validate_rx.recv().await {
                    Some(_) => {
                        sleep(Duration::from_millis(VALIDATE_DEBOUNCE_MS)).await;
                        while validate_rx.try_recv().is_ok() {}
                        let snapshot = lock_recover(&validate_engine.runtime_status).clone();
                        let runtime_ref = if snapshot.fetched_at_ms > 0.0 {
                            Some(&snapshot)
                        } else {
                            None
                        };
                        let replaced = lock_recover(&validate_engine.startup_replaced).clone();
                        match validate_and_write_status_file_with_replaced(
                            &validate_engine.project_folder,
                            runtime_ref,
                            validate_engine.flush_failures.load(Ordering::Relaxed),
                            validate_engine.is_hydrated(),
                            &replaced,
                        )
                        .await
                        {
                            Ok(results) => {
                                push_parse_results_to_convex(
                                    &validate_engine.client,
                                    &validate_engine.project_id,
                                    &validate_engine.last_pushed_parse,
                                    &results,
                                )
                                .await;
                            }
                            Err(err) => {
                                warn!(
                                    "[sync:{}] state-status error: {err:#}",
                                    validate_engine.project_id
                                );
                            }
                        }
                    }
                    None => break,
                }
            }
        });

        // Runtime status poll loop: fetch `stateRenderStatus` rows from
        // Convex on a backoff schedule, update the cache, and ping the
        // validate loop so the file gets rewritten with the merged data.
        // Same backoff curve as the yjs poll: tighten when a row changes,
        // slow down otherwise. Idle polls then hit Convex's result cache
        // (presence freshness is driven separately by the attendance loop).
        let runtime_engine = Arc::clone(&engine);
        let validate_tx_for_runtime = validate_tx.clone();
        let runtime_wake_for_poll = Arc::clone(&runtime_wake);
        tokio::spawn(async move {
            let stop = runtime_engine.stop_notify.notified();
            tokio::pin!(stop);
            let mut interval_ms: u64 = RUNTIME_POLL_MIN_MS;
            let mut quiet_streak: u32 = 0;
            loop {
                let woke_by_ws = tokio::select! {
                    _ = &mut stop => break,
                    _ = sleep(Duration::from_millis(interval_ms)) => false,
                    _ = runtime_wake_for_poll.notified() => true,
                };
                // F5: pause timer-based runtime-status polling while parked,
                // unless an explicit reactive WS invalidation just arrived.
                if runtime_engine.is_parked() && !woke_by_ws {
                    continue;
                }
                match runtime_engine.poll_runtime_status().await {
                    Ok(changed) => {
                        if changed {
                            interval_ms = RUNTIME_POLL_MIN_MS;
                            quiet_streak = 0;
                            let _ = validate_tx_for_runtime.try_send(());
                        } else {
                            quiet_streak = quiet_streak.saturating_add(1);
                            if quiet_streak >= RUNTIME_POLL_BACKOFF_AFTER_QUIET {
                                interval_ms =
                                    interval_ms.saturating_mul(2).min(RUNTIME_POLL_MAX_MS);
                            }
                        }
                    }
                    Err(err) => {
                        warn!(
                            "[sync:{}] runtime-status poll error: {err:#}",
                            runtime_engine.project_id
                        );
                        quiet_streak = quiet_streak.saturating_add(1);
                    }
                }
            }
        });

        // Disk-rescan safety net (issue #178): a low-frequency backstop that
        // re-ingests on-disk source state directly, bypassing the watcher,
        // so a silently-stalled watcher can't drop local edits indefinitely.
        // `rescan_disk` is idempotent, so a healthy project costs nothing.
        // Stops on `stop()` (before reconcile archives the folder): the pinned
        // `notified()` future stays registered across iterations so a
        // `notify_waiters()` fired while we're mid-rescan is never missed.
        let rescan_engine = Arc::clone(&engine);
        tokio::spawn(async move {
            let stop = rescan_engine.stop_notify.notified();
            tokio::pin!(stop);
            loop {
                tokio::select! {
                    _ = &mut stop => {
                        info!("[sync:{}] rescan loop stop", rescan_engine.project_id);
                        break;
                    }
                    _ = sleep(Duration::from_millis(RESCAN_INTERVAL_MS)) => {
                        rescan_engine.rescan_disk();
                    }
                }
            }
        });

        // Flush-retry backstop. The flush loop only advances when the observer
        // pokes it on a doc change, so a swallowed append failure (an oversized
        // burst before this fix, a transient 5xx, the network down) with no
        // subsequent edit would never retry, leaving the edit sitting unsent in
        // `pending`. This timer re-pokes the flush loop while `pending` is
        // non-empty, backing off MIN→MAX during a sustained outage and snapping
        // back to MIN once it drains. Stops on `stop()` like the rescan loop.
        let retry_engine = Arc::clone(&engine);
        tokio::spawn(async move {
            let stop = retry_engine.stop_notify.notified();
            tokio::pin!(stop);
            let mut interval_ms = FLUSH_RETRY_MIN_MS;
            loop {
                tokio::select! {
                    _ = &mut stop => {
                        info!("[sync:{}] flush-retry loop stop", retry_engine.project_id);
                        break;
                    }
                    _ = sleep(Duration::from_millis(interval_ms)) => {
                        let pending_nonempty =
                            !lock_pending(&retry_engine.pending, &retry_engine.flush_failures).is_empty();
                        if pending_nonempty {
                            let _ = flush_tx_retry.try_send(());
                            interval_ms =
                                interval_ms.saturating_mul(2).min(FLUSH_RETRY_MAX_MS);
                        } else {
                            interval_ms = FLUSH_RETRY_MIN_MS;
                        }
                    }
                }
            }
        });

        // The validate_tx clones above keep the channel alive. Drop our
        // top-level handle so it doesn't outlive the loops unnecessarily.
        drop(validate_tx);

        Ok(engine)
    }

    /// Re-ingest on-disk source files directly (bypassing the watcher) as a
    /// backstop against a silently-stalled watcher (issue #178). Idempotent:
    /// the `apply_*` path no-ops when disk already matches the doc.
    ///
    /// - **Creates** (never-synced files dropped while the watcher was deaf)
    ///   go through `adopt_orphans_from_disk`, which is manifest-guarded so a
    ///   deliberately-deleted slug is not resurrected.
    /// - **Modifications** are re-applied only for slugs already in the doc,
    ///   and only when the on-disk file's mtime is newer than our last disk
    ///   write. Restricting to `doc_source_slugs` means an on-disk file that is
    ///   not in the doc (e.g. a remote delete the stalled prune hasn't
    ///   reached) is never re-minted here. The mtime gate means a remote edit
    ///   that's landed in the doc but not yet been flushed to disk (the
    ///   ~200ms debounce window) is never reverted to its stale on-disk copy;
    ///   only a genuine external edit, whose mtime postdates our last write,
    ///   is applied.
    /// - **Deletions / reorders / renames** are reconciled by re-applying
    ///   `states/_order.json` when its mtime is newer than our last
    ///   write (#189). `apply_states_order_from_disk` rebuilds the doc's list from
    ///   the file, so a slug dropped from `_order.json` is dropped from the
    ///   doc: the canonical deletion path. This runs after the per-slug
    ///   code re-apply so a freshly-edited `.jsx` is already in the doc when the
    ///   order rebuild preserves code by id. This reconciles deletions
    ///   only through the deliberate `_order.json` signal; it must not infer a
    ///   delete from a missing file, because a normal atomic save (unlink +
    ///   rename) makes a file transiently absent. The one place file-absence is
    ///   treated as a delete is the startup-only [`reconcile_offline_deletions`].
    ///
    /// A net change to the doc means the watcher missed something, logged as a
    /// stall signal (suppressed on the cold-start reconcile via `warn_on_change`).
    /// Mutations run under `ORIGIN_LOCAL`, so the observer flushes them to
    /// Convex + disk like any local edit.
    ///
    /// `pub` so the folder watcher's stall path and the startup reconcile can
    /// drive it directly (#189).
    pub fn rescan_disk(&self) {
        self.rescan_disk_inner(true);
    }

    fn rescan_disk_inner(&self, warn_on_change: bool) {
        let before = self.doc.transact().state_vector().encode_v1();

        // Every disk→doc path below that can *create* doc entries is held back
        // until the doc provably holds the whole server log. They all answer
        // "is this on disk but not in the doc?" with "then it is new", and
        // while the doc is short of history that answer is wrong: the entry
        // exists server-side and simply has not been downloaded. Acting on it
        // re-creates the entry with the id read off disk, so the project ends
        // up holding two of everything under one id. See the `hydrated` field.
        //
        // Nothing is lost by waiting. We skip without writing to disk, so
        // `last_disk_write_ms` does not move and every file here still reads as
        // newer than our last write — the next rescan after a complete pull
        // picks up exactly the same set.
        let hydrated = self.is_hydrated();
        if !hydrated {
            info!(
                "[sync:{}] skipping disk→doc rebuild until the project is fully downloaded",
                self.project_id
            );
        }

        if hydrated {
            if let Err(err) = adopt_orphans_from_disk(&self.doc, &self.project_folder) {
                warn!("[sync:{}] rescan adopt failed: {err:#}", self.project_id);
            }
        }

        // Only files touched *after* our last disk write are external edits;
        // anything older is our own write or a not-yet-flushed remote edit.
        let last_write = self.last_disk_write_ms.load(Ordering::Relaxed);
        let doc_states = doc_source_slugs(&self.doc);
        for (slug, mtime) in scan_source_slugs_with_mtime(&self.project_folder.join("states")) {
            if !doc_states.contains(&slug) || mtime <= last_write {
                continue;
            }
            if let Err(err) = apply_state_code_from_disk(&self.doc, &self.project_folder, &slug) {
                warn!("[sync:{}] rescan state '{slug}' failed: {err:#}", self.project_id);
            }
        }

        // Reconcile order changes (incl. deletions) after the code re-apply.
        // Gated on the order file's mtime so we never re-apply our own writes
        // (`write_to_disk` stamps `last_disk_write_ms` *after* rewriting
        // `_order.json`, so its mtime is always <= last_write).
        if hydrated
            && file_mtime_ms(&self.project_folder.join("states").join("_order.json")) > last_write
        {
            if let Err(err) = apply_states_order_from_disk(&self.doc, &self.project_folder) {
                warn!("[sync:{}] rescan states order failed: {err:#}", self.project_id);
            }
        }

        // The project's three top-level JSON files. These used to be reachable
        // only through the filesystem watcher, so a deaf watcher meant renames,
        // transition edits and sticky notes never synced at all, while state
        // code quietly kept working via the loop above, which made the failure
        // look like a partial glitch rather than a dead watcher. Same mtime
        // gate as `_order.json`: `write_to_disk` stamps `last_disk_write_ms`
        // after rewriting them, so our own writes never re-ingest.
        //
        // The `bool` is "this one rebuilds its array from scratch, so it needs
        // a complete doc". `apply_meta_from_disk` is a key-by-key diff and
        // creates nothing, so it runs either way; the other two drop their
        // whole array and re-push it from the file, ids included, which is the
        // transition and sticky-note half of the duplication.
        type ApplyFromDisk = fn(&Doc, &std::path::Path) -> Result<()>;
        let top_level: [(&str, ApplyFromDisk, bool); 3] = [
            ("project.json", apply_meta_from_disk, false),
            ("transitions.json", apply_transitions_from_disk, true),
            ("stickyNotes.json", apply_sticky_notes_from_disk, true),
        ];
        for (name, apply, rebuilds) in top_level {
            if rebuilds && !hydrated {
                continue;
            }
            if file_mtime_ms(&self.project_folder.join(name)) <= last_write {
                continue;
            }
            if let Err(err) = apply(&self.doc, &self.project_folder) {
                warn!("[sync:{}] rescan {name} failed: {err:#}", self.project_id);
            }
        }

        let after = self.doc.transact().state_vector().encode_v1();
        if warn_on_change && before != after {
            warn!(
                "[sync:{}] periodic rescan ingested disk changes the watcher missed \
                 — watcher may have stalled",
                self.project_id
            );
        }
    }

    /// Fetch `stateRenderStatus` rows for this project, update the cached
    /// snapshot's rows, and return `true` if the rendered `_status.md`
    /// content might change as a result. The caller uses that flag to
    /// throttle: no change → back off; changed → ping the validate loop.
    /// (Presence freshness is refreshed separately by the attendance loop.)
    async fn poll_runtime_status(&self) -> Result<bool> {
        let resp = self
            .client
            .list_state_render_status_for_project(&self.project_id, None)
            .await?;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs_f64() * 1000.0)
            .unwrap_or(0.0);

        // Update rows + fetch time under a single lock, leaving
        // `has_fresh_presence` untouched — that field is owned by the
        // presence loop now (`resp.has_fresh_presence` is always false since
        // listForProject was made presence-free). Holding the lock across the
        // compare+write avoids clobbering a concurrent presence update.
        let mut snap = lock_recover(&self.runtime_status);
        // Compare on (row count, per-row reportedAt): cheap and good enough
        // to detect "anything visibly changed". A pure-time change with
        // identical rows won't trigger a rewrite, which is what we want for
        // backoff: those idle polls then hit Convex's result cache. The
        // renderer's write_if_changed gives us a second-line check anyway.
        let changed = snap.rows.len() != resp.rows.len()
            || !snap.rows.iter().zip(resp.rows.iter()).all(|(a, b)| {
                a.state_id == b.state_id
                    && (a.reported_at - b.reported_at).abs() < 1.0
            });
        snap.rows = resp.rows;
        snap.fetched_at_ms = now;
        Ok(changed)
    }

    pub async fn stop(&self) {
        let _ = self.stop_tx.send(()).await;
        // Wake the rescan loop (and any other `stop_notify` waiter) so it
        // exits before the caller archives the folder out from under it.
        self.stop_notify.notify_waiters();
    }

    /// F5: true when the project has seen no doc activity for `PARK_AFTER_MS`.
    /// A parked project's presence + runtime-status loops pause and its yjs
    /// poll drops to `PARK_POLL_MS`; the update observer bumps `last_activity`
    /// on any change, so the loops un-park on their next tick.
    fn is_parked(&self) -> bool {
        let last = self.last_activity.load(Ordering::Relaxed);
        epoch_ms().saturating_sub(last) > PARK_AFTER_MS
    }

    /// Called by the file watcher after handling an event, in case it wants
    /// to ask whether a path was a self-echo within the suppression window.
    pub fn is_suppressed(&self, path: &std::path::Path) -> bool {
        let now = Instant::now();
        let mut list = lock_recover(&self.written_paths);
        // Opportunistic GC
        list.retain(|(t, _)| now.duration_since(*t) < Duration::from_millis(ECHO_WINDOW_MS));
        list.iter().any(|(_, p)| p == path)
    }

    /// Pull the newest Yjs updates from Convex and apply them. Returns
    /// `true` if any row was applied (signals the caller to reset back-off
    /// to the minimum interval), `false` if the poll was empty.
    ///
    /// `apply_own` controls whether rows authored by this daemon's own
    /// (stable, disk-persisted) `client_id` are applied or skipped as echoes.
    /// The live poll loop passes `false`, skipping them for bandwidth since we
    /// already have what we just sent. The cold-start pulls pass `true`: on
    /// restart the doc is empty, so our own historical rows are the only copy
    /// of that content and must be re-applied to reconstruct state.
    /// Re-applying is an idempotent CRDT no-op and uses ORIGIN_REMOTE, which
    /// the observer ignores, so it never re-flushes.
    async fn pull_and_apply(&self, apply_own: bool) -> Result<bool> {
        if self.needs_restart() {
            return Ok(false);
        }
        let since = *lock_recover(&self.last_creation_time);
        // An incremental pull would apply a reseeded log on top of the old
        // doc. Check the generation first; a full pull (no `since`) learns it
        // from the oldest row below.
        if since.is_some() {
            if let Some(current) = self.client.yjs_generation(&self.project_id).await? {
                let known = lock_recover(&self.generation).clone();
                match known {
                    Some(g) if g != current => {
                        self.mark_generation_stale();
                        return Ok(false);
                    }
                    None => *lock_recover(&self.generation) = Some(current),
                    _ => {}
                }
            }
        }
        let mut metas = self
            .client
            .list_yjs_update_ids(&self.project_id, since)
            .await
            .context("listIdsForProject")?;
        // Creation order. The server sorts, but the watermark below depends on
        // it, so don't take that on trust.
        metas.sort_by(|a, b| {
            a.creation_time
                .partial_cmp(&b.creation_time)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        if since.is_none() {
            if let Some(first) = metas.first() {
                let mut gen = lock_recover(&self.generation);
                match gen.as_deref() {
                    Some(g) if g != first.id => {
                        drop(gen);
                        self.mark_generation_stale();
                        return Ok(false);
                    }
                    None => *gen = Some(first.id.clone()),
                    _ => {}
                }
            }
        }

        let to_fetch: Vec<String> = {
            let applied = lock_recover(&self.applied_ids);
            metas
                .iter()
                .filter(|m| !applied.contains(&m.id))
                .map(|m| m.id.clone())
                .collect()
        };
        if to_fetch.is_empty() {
            // Nothing new to apply, but everything listed is already applied, so
            // the watermark can still move forward past this batch.
            self.advance_since(&metas);
            self.note_hydration(&metas);
            return Ok(false);
        }
        let rows = self
            .client
            .get_yjs_bytes(&to_fetch)
            .await
            .context("getBytes")?;
        let mut applied_any = false;
        for row in rows {
            {
                let applied = lock_recover(&self.applied_ids);
                if applied.contains(&row.id) {
                    continue;
                }
            }
            // Our own echo (live loop only; cold start must rebuild from own
            // history). Nothing to apply, but we do hold its content, so it
            // counts as applied for the watermark and for hydration.
            if !apply_own && row.client_id == self.client_id {
                lock_recover(&self.applied_ids).insert(row.id.clone());
                applied_any = true;
                continue;
            }
            // Mark applied only once the bytes are actually in the doc. Marking
            // first meant a decode or apply failure was recorded as applied
            // forever: the row was never retried, and `advance_since` — which
            // walks the longest contiguous *applied* prefix — stepped straight
            // over the hole it left. The doc then silently lacked history it
            // believed it had, which is the state the disk→doc rebuild turns
            // into duplicate states.
            match Update::decode_v1(&row.bytes) {
                Ok(update) => {
                    let applied_ok = {
                        let mut tx = self.doc.transact_mut_with(ORIGIN_REMOTE);
                        match tx.apply_update(update) {
                            Ok(()) => true,
                            Err(err) => {
                                error!("[sync:{}] apply_update failed: {err}", self.project_id);
                                false
                            }
                        }
                    };
                    if applied_ok {
                        lock_recover(&self.applied_ids).insert(row.id.clone());
                        applied_any = true;
                    }
                }
                Err(err) => {
                    error!("[sync:{}] decode update failed: {err}", self.project_id);
                }
            }
        }
        self.note_hydration(&metas);
        // Only now, and only over rows we actually hold. `getBytes` truncates
        // when a batch would exceed its read budget and returns a short list;
        // advancing the watermark from the *listed* metas (which is what this
        // did until issue #266) put those rows permanently behind `since`, so
        // they were never listed again and their content was lost silently.
        self.advance_since(&metas);
        Ok(applied_any)
    }

    /// Record whether the doc now holds every row Convex listed.
    ///
    /// Measured against what the server **listed**, not what it returned:
    /// `getBytes` truncates a batch when it would exceed its read budget and
    /// replies short, which is otherwise indistinguishable from a complete
    /// reply. This is the only place that difference is visible.
    ///
    /// Safe on a `since`-windowed poll, and that rests on `advance_since` being
    /// contiguous: a row we failed to apply keeps the watermark behind it, so
    /// it is re-listed in every later window and cannot fall out of this test.
    /// A maximal watermark would let a gap scroll out of view and this check
    /// would then pass over a doc with a hole in it.
    ///
    /// Latches — a doc only grows, so once every row has been applied a later
    /// short poll cannot un-know them.
    fn note_hydration(&self, metas: &[UpdateMeta]) {
        if self.hydrated.load(Ordering::Relaxed) {
            return;
        }
        let (missing, total) = {
            let applied = lock_recover(&self.applied_ids);
            (missing_count(metas, &applied), metas.len())
        };
        if missing == 0 {
            self.hydrated.store(true, Ordering::Relaxed);
            return;
        }
        info!(
            "[sync:{}] pull incomplete — {missing} of {total} listed rows still missing; \
             holding off the disk rebuild and full-state push until they arrive",
            self.project_id,
        );
    }

    /// Has a pull delivered every row Convex listed? See the `hydrated` field.
    pub fn is_hydrated(&self) -> bool {
        self.hydrated.load(Ordering::Relaxed)
    }

    /// True once the project's Yjs log has been reset under this engine (for
    /// example by a framework rebase). The doc holds content from before the
    /// reset, so the engine has stopped syncing; the daemon restarts it, which
    /// rebuilds the doc from the current log and rewrites the folder.
    pub fn needs_restart(&self) -> bool {
        self.generation_stale.load(Ordering::Relaxed)
    }

    fn mark_generation_stale(&self) {
        if !self.generation_stale.swap(true, Ordering::Relaxed) {
            self.yjs_room_active.store(false, Ordering::Relaxed);
            info!(
                "[sync:{}] the project's history was reset on the server; \
                 restarting sync to rebuild this folder from the new history",
                self.project_id,
            );
        }
    }

    /// Pull once, now, outside the poll loop's cadence.
    ///
    /// The poll backs off to `POLL_MAX_MS` and a parked project stretches to
    /// `PARK_POLL_MS`, so anything that wants to act on a project's *current*
    /// cloud state — the tray's "Sync now" before it considers a full-state
    /// push — has to ask rather than assume. Mirrors `WorkspaceSyncEngine::pull_now`.
    pub async fn pull_now(&self) -> Result<()> {
        self.pull_and_apply(true).await.map(|_| ())
    }

    /// Move the `since` watermark over the longest **contiguous prefix** of
    /// `metas` (creation order) that we have actually applied.
    ///
    /// Contiguous, not maximal: if an older row is missing and a newer one
    /// applied, advancing to the newer one would step over the older one
    /// forever. Stopping at the first gap costs one re-list of a few rows on the
    /// next poll and cannot lose an update.
    fn advance_since(&self, metas: &[UpdateMeta]) {
        let watermark = {
            let applied = lock_recover(&self.applied_ids);
            contiguous_applied_ts(metas, &applied)
        };
        let Some(ts) = watermark else { return };
        if !ts.is_finite() {
            return;
        }
        let mut last = lock_recover(&self.last_creation_time);
        if last.map_or(true, |prev| ts > prev) {
            *last = Some(ts);
        }
    }

    /// Push queued local updates to the server, bounded by byte size. A burst
    /// of edits piles many updates into `pending`; merging them all into one
    /// blob can exceed the server's request limit (see `MAX_APPEND_BYTES`),
    /// which the server rejects outright. So we greedily form batches whose
    /// combined size stays under `MAX_APPEND_BYTES` and append each as its own
    /// row. (A single state's update is always small enough, which is why
    /// one-by-one edits already worked.)
    ///
    /// Non-lossy: we form each batch from the front of `pending` without
    /// draining, and only remove the updates a batch carried after its append
    /// succeeds. A failed append leaves everything still-unsent in `pending` and
    /// returns `Err`, so the flush-retry backstop re-attempts instead of
    /// silently dropping the edit. `merge_updates_v1` is order-independent (yrs
    /// merges by CRDT id), so updates the observer pushes during the await are
    /// safe to keep and merge on the next pass.
    async fn flush_pending(&self) -> Result<()> {
        loop {
            // After a reset nothing from this doc may be sent; the engine is
            // about to be restarted, which discards `pending` with the doc.
            if self.needs_restart() {
                return Ok(());
            }
            // Form the next size-bounded batch from the front of `pending`,
            // without draining (so a failed append loses nothing).
            let (merged, batch_len) = {
                let p = lock_pending(&self.pending, &self.flush_failures);
                if p.is_empty() {
                    // Fully drained — sync is healthy again.
                    self.flush_failures.store(0, Ordering::Relaxed);
                    drop(p);
                    // A folder write that waited for these edits can run now.
                    if self.disk_write_deferred.swap(false, Ordering::Relaxed) {
                        if let Err(err) = self.write_to_disk() {
                            warn!("[sync:{}] disk error: {err:#}", self.project_id);
                        }
                    }
                    return Ok(());
                }
                let count = append_batch_len(&p, MAX_APPEND_BYTES);
                let refs: Vec<&[u8]> = p[..count].iter().map(|v| v.as_slice()).collect();
                tracing::debug!("[flush] merging {count} of {} updates", p.len());
                (merge_updates_v1(&refs)?, count)
                // lock dropped here, before the await
            };

            // Post-flush doc lengths, ridden along on the append (issue #288).
            // The daemon's only content write is this log, and the log never
            // touched the `projects` row, so the denormalised Home-list counts
            // stayed at whatever `create` derived from the starter body: a
            // project with eight sync-authored states reported "(1 states)".
            // Cheap to read here — we already hold the doc — and the append's
            // handler already has the project row loaded, so the patch is free.
            // Fast-path: stream raw binary update directly over `WS /api/yjs/<project_id>`
            // when the room socket is authenticated and open (zero base64 HTTP RPC).
            if self.yjs_room_active.load(Ordering::Relaxed)
                && self.yjs_room_tx.try_send(merged.clone()).is_ok()
            {
                let mut p = lock_pending(&self.pending, &self.flush_failures);
                let drop_n = batch_len.min(p.len());
                p.drain(0..drop_n);
                continue;
            }

            let (states_count, transitions_count) = doc_counts(&self.doc);
            let generation = lock_recover(&self.generation).clone();

            tracing::debug!("[flush] appending {} bytes to Convex", merged.len());
            match self
                .client
                .append_yjs_update(
                    &self.project_id,
                    &self.client_id,
                    &merged,
                    states_count,
                    transitions_count,
                    generation.as_deref(),
                )
                .await
            {
                Ok(()) => {
                    tracing::debug!("[flush] append ok");
                    // Drop only the updates this batch carried; anything the
                    // observer pushed during the await (indices >= batch_len)
                    // stays for the next pass. Loop to flush the remainder.
                    let mut p = lock_pending(&self.pending, &self.flush_failures);
                    let drop_n = batch_len.min(p.len());
                    p.drain(0..drop_n);
                }
                Err(err) if format!("{err:#}").contains("stale-generation") => {
                    self.mark_generation_stale();
                    return Ok(());
                }
                Err(err) => {
                    self.flush_failures.fetch_add(1, Ordering::Relaxed);
                    return Err(err);
                }
            }
        }
    }

    /// Force-push the doc's entire current state to the server as a single
    /// CRDT update blob. Used by `SyncDaemon::sync_now` (the desktop app's
    /// "Sync now" and `statecraft sync now`) to recover a local doc that is
    /// ahead of the server after a failed append.
    ///
    /// **Refused unless the doc is hydrated, and that is the whole point.** The
    /// comment here used to promise "Idempotent: a peer that already has these
    /// updates merges it to a no-op". That is true only within one CRDT
    /// lineage. Yjs identifies items by (client, clock), never by content, so a
    /// doc holding locally-authored copies of states the server already has
    /// shares no identity with them, and this push appends the lot a second
    /// time under the same logical ids. It did exactly that to 47 projects on
    /// 2026-09-09. There is no state-vector exchange here to catch it — git
    /// refuses a non-fast-forward push for this reason — so the hydration flag
    /// stands in for the descendant check we do not have.
    ///
    /// The compact current-state encoding is typically *smaller* than the sum
    /// of the incremental updates that produced it (it carries no superseded
    /// history), so it usually fits in one row even when the original burst
    /// didn't. If it still exceeds `MAX_APPEND_BYTES` we push it anyway and let
    /// any rejection surface. The server's request limits are 64 MiB in Local
    /// mode and 32 MB behind the team server's Caddy, and the blob travels as
    /// base64 (about 4/3 larger), so a blob over about 24 MiB is refused by a
    /// team server. Splitting a single full-state blob is not supported.
    pub async fn push_full_state(&self) -> Result<()> {
        if self.needs_restart() {
            bail!(
                "Refusing to push {}: the project's history was reset on the server, so \
                 this machine's copy is out of date. Sync is restarting to fetch the new \
                 history.",
                self.project_id,
            );
        }
        if !self.is_hydrated() {
            bail!(
                "Refusing to push {}: this machine has not finished downloading the \
                 project's history, so its copy is not known to contain everything the \
                 cloud has. Pushing it would upload a second copy of anything missing. \
                 Leave the app running and try again once it has caught up.",
                self.project_id,
            );
        }
        let (states_count, transitions_count) = doc_counts(&self.doc);
        let full_state = {
            let txn = self.doc.transact();
            txn.encode_state_as_update_v1(&StateVector::default())
        };
        if full_state.len() > MAX_APPEND_BYTES {
            warn!(
                "[sync:{}] full-state blob is {} bytes (> {MAX_APPEND_BYTES} batch budget) \
                 — pushing anyway; the server refuses requests over 64 MiB in Local mode \
                 or 32 MB behind a team server, and the blob is sent as base64 (about 4/3 larger)",
                self.project_id,
                full_state.len(),
            );
        }
        let generation = lock_recover(&self.generation).clone();
        self.client
            .append_yjs_update(
                &self.project_id,
                &self.client_id,
                &full_state,
                states_count,
                transitions_count,
                generation.as_deref(),
            )
            .await?;
        self.flush_failures.store(0, Ordering::Relaxed);
        Ok(())
    }

    /// Consecutive flush failures (`0` = healthy). Read by the tray's "Sync
    /// now" to decide whether a project needs a full-state re-push, and
    /// threaded into `_status.md` as a degraded-sync banner.
    pub fn flush_failures(&self) -> u64 {
        self.flush_failures.load(Ordering::Relaxed)
    }

    fn write_to_disk(&self) -> Result<()> {
        // The doc→disk half of the same rule, and it matters more than it
        // looks. `write_ydoc_to_folder` prunes: a source file whose slug the
        // doc does not carry is archived to `_trash/`. Run that against a doc
        // that is merely short of history and it reads every state we have not
        // downloaded yet as deleted, and clears the user's folder of them.
        // Recoverable — that is what `_trash/` is for — but it is the same
        // mistaken inference as the disk→doc rebuild, pointed the other way.
        //
        // Nothing is stalled by waiting. The update observer pings the disk
        // loop on every update including remote ones, so the very updates that
        // complete hydration schedule the write that was skipped here.
        if !self.is_hydrated() {
            return Ok(());
        }
        // Save the whole doc before the folder write moves the "last disk
        // write" time past any file the user edited. From here on an edit the
        // server has not stored is either newer than that time on disk, or in
        // the saved doc, so the next start can bring it back.
        //
        // When the save fails and edits are still waiting to be sent, the
        // folder write waits. Writing now would move the "last disk write"
        // time past the edited file, and the edit would then be in neither
        // the saved doc nor, after a restart, the folder. The flush loop runs
        // the write once the edits reach the server. With nothing waiting,
        // the folder write is safe and goes ahead.
        if let Err(err) = self.save_local_doc() {
            if !lock_pending(&self.pending, &self.flush_failures).is_empty() {
                warn!(
                    "[sync:{}] saving the local document failed, so the folder is not updated \
                     until unsent edits reach the server: {err:#}",
                    self.project_id
                );
                self.disk_write_deferred.store(true, Ordering::Relaxed);
                return Ok(());
            }
            warn!("[sync:{}] saving the local document failed: {err:#}", self.project_id);
        }
        self.disk_write_deferred.store(false, Ordering::Relaxed);
        let FolderWrite { written, replaced } =
            write_ydoc_to_folder_reporting(&self.doc, &self.project_folder)?;
        if !self.first_write_done.swap(true, Ordering::Relaxed) && !replaced.is_empty() {
            for r in &replaced {
                warn!(
                    "[sync:{}] replaced {} with the server's version when sync started; \
                     the local copy is in {}",
                    self.project_id, r.file, r.trash,
                );
            }
            *lock_recover(&self.startup_replaced) = replaced;
        }
        // Stamp *after* the write returns, so every file we just wrote has an
        // mtime <= this value. The rescan backstop compares against it to skip
        // our own writes (and not-yet-flushed remote edits) while still picking
        // up genuine external edits, whose mtime postdates this.
        self.last_disk_write_ms
            .store(epoch_ms(), Ordering::Relaxed);
        let now = Instant::now();
        let mut list = lock_recover(&self.written_paths);
        for p in written {
            list.push((now, p));
        }
        // Trim old entries opportunistically.
        list.retain(|(t, _)| now.duration_since(*t) < Duration::from_millis(ECHO_WINDOW_MS * 2));
        Ok(())
    }

    /// Save the whole doc and its log generation to `docs_dir`. Skips the
    /// write when neither has changed since the last save.
    fn save_local_doc(&self) -> Result<()> {
        let Some(dir) = &self.docs_dir else { return Ok(()) };
        let generation = lock_recover(&self.generation).clone();
        let update = self
            .doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let hash = {
            use std::hash::{Hash, Hasher};
            let mut h = std::collections::hash_map::DefaultHasher::new();
            generation.hash(&mut h);
            update.hash(&mut h);
            h.finish()
        };
        let mut last = lock_recover(&self.last_saved_hash);
        if *last == Some(hash) {
            return Ok(());
        }
        saved_doc::save(dir, &self.project_id, generation.as_deref(), &update)?;
        *last = Some(hash);
        Ok(())
    }

    /// Merge the doc saved by the last run of sync into the doc just loaded
    /// from the server, so edits that run read but never sent are not lost.
    ///
    /// Only what the server lacks is applied: the difference between the
    /// saved doc and the server's state vector, which is the state vector of
    /// the doc just built from the whole log. It is applied as a local change,
    /// so the observer queues it and the normal append (or the live
    /// connection) sends it. When the saved doc holds nothing new, the
    /// difference changes nothing, the observer does not fire, and nothing is
    /// sent. The saved doc comes from the server's own history, so this cannot
    /// repeat the duplicate upload described on `push_full_state`.
    ///
    /// A saved doc from another log generation holds content from before a
    /// reset. It is not merged: it is moved aside for recovery.
    fn restore_saved_doc(&self) {
        let Some(dir) = &self.docs_dir else { return };
        let saved = match saved_doc::load(dir, &self.project_id) {
            Ok(Some(saved)) => saved,
            Ok(None) => return,
            Err(err) => {
                warn!(
                    "[sync:{}] the saved local document cannot be read, so it was moved aside: {err:#}",
                    self.project_id
                );
                let _ = saved_doc::set_aside(dir, &self.project_id);
                return;
            }
        };
        let server_generation = lock_recover(&self.generation).clone();
        if saved.generation.is_none() || saved.generation != server_generation {
            info!(
                "[sync:{}] the saved local document comes from log generation {:?}, the server \
                 has {:?}; moving it aside without merging",
                self.project_id, saved.generation, server_generation,
            );
            if let Err(err) = saved_doc::set_aside(dir, &self.project_id) {
                warn!("[sync:{}] moving the saved document aside failed: {err:#}", self.project_id);
            }
            return;
        }
        let server_sv = self.doc.transact().state_vector();
        let diff = match saved_doc::missing_from_server(&saved.update, &server_sv) {
            Ok(diff) => diff,
            Err(err) => {
                warn!(
                    "[sync:{}] the saved local document cannot be merged, so it was moved aside: {err:#}",
                    self.project_id
                );
                let _ = saved_doc::set_aside(dir, &self.project_id);
                return;
            }
        };
        let update = match Update::decode_v1(&diff) {
            Ok(u) => u,
            Err(err) => {
                warn!("[sync:{}] decoding the saved difference failed: {err}", self.project_id);
                return;
            }
        };
        let before = lock_pending(&self.pending, &self.flush_failures).len();
        {
            let mut tx = self.doc.transact_mut();
            if let Err(err) = tx.apply_update(update) {
                warn!("[sync:{}] merging the saved local document failed: {err}", self.project_id);
                return;
            }
        }
        if lock_pending(&self.pending, &self.flush_failures).len() > before {
            info!(
                "[sync:{}] restored local changes the server did not have; sending them",
                self.project_id
            );
        }
    }

}

/// Forward per-state Layer 1 parse results to Convex's `stateRenderStatus`
/// table via `reportParse`. The daemon owns the `parseError` slot;
/// browsers own `runtimeError`. The mutation patches our slot only,
/// preserving browser-written runtime errors on the same row. Skips
/// states whose `_order.json` entry is missing the Convex `id` field
/// (legacy rows pre-uuid, or freshly-minted local states that haven't
/// been seen on Convex yet) — those would write to a non-existent
/// stateId and the row would orphan.
///
/// Failures are warned and swallowed: a network blip during the
/// validate loop doesn't break `_status.md` writes or future
/// validation passes. The next validate cycle will retry.
async fn push_parse_results_to_convex(
    client: &ConvexHttpClient,
    project_id: &str,
    last_pushed: &Mutex<HashMap<String, Option<StateRenderParseErrorPayload>>>,
    results: &[StateValidationResult],
) {
    const CLIENT_VERSION: &str = "daemon-sync-engine-1";
    for result in results {
        if result.state_id.is_empty() {
            tracing::debug!(
                "[sync:{project_id}] skipping reportParse for slug `{}` (no stateId in _order.json)",
                result.slug
            );
            continue;
        }
        // Dedup: skip the mutation when this state's parse result is byte-for-
        // byte the same as the last one we pushed. The validate loop runs the
        // full parse pass on every cycle, but a state's result only changes
        // when its code is edited — so unchanged states (the overwhelming
        // majority every cycle) would otherwise re-write an identical row.
        // The first sight of a state is never in the map, so we still push
        // once to establish the baseline (clearing any stale row). On failure
        // we deliberately do NOT record the value, so the next cycle retries.
        {
            let map = lock_recover(&last_pushed);
            if map.get(&result.state_id) == Some(&result.parse_error) {
                continue;
            }
        }
        if let Err(err) = client
            .report_state_render_parse(
                project_id,
                &result.state_id,
                result.parse_error.as_ref(),
                CLIENT_VERSION,
            )
            .await
        {
            warn!(
                "[sync:{project_id}] reportParse for state `{}` failed: {err:#}",
                result.slug,
            );
        } else {
            lock_recover(&last_pushed)
                .insert(result.state_id.clone(), result.parse_error.clone());
        }
    }
}

/// How many of the listed rows are not in the doc.
///
/// The pair to `contiguous_applied_ts`, and they hold each other up. This is
/// the completeness test behind `hydrated`, and it is only trustworthy on a
/// `since`-windowed listing because that watermark stops at the first gap: a
/// row we failed to apply is therefore re-listed in every later window and
/// stays visible here. Pair this with a maximal watermark instead and a gap
/// scrolls out of the window, after which this reports zero over a doc with a
/// hole in it — which is the state that makes the daemon re-create states from
/// disk under ids the server already owns.
fn missing_count(metas: &[UpdateMeta], applied: &HashSet<String>) -> usize {
    metas.iter().filter(|m| !applied.contains(&m.id)).count()
}

/// The furthest `_creationTime` it is safe to move the `since` watermark to,
/// given the metas just listed (creation order) and the set already applied.
///
/// The longest CONTIGUOUS applied prefix — not the maximum. `getBytes` truncates
/// when a batch would exceed its read budget, so some listed ids are routinely
/// never fetched; advancing past them (which is what `pull_and_apply` did until
/// issue #266) puts those rows permanently behind `since`, so they are never
/// listed again and their content is lost with no error anywhere. Stopping at
/// the first gap costs one re-list of a few rows and cannot lose an update.
fn contiguous_applied_ts(
    metas: &[UpdateMeta],
    applied: &std::collections::HashSet<String>,
) -> Option<f64> {
    let mut watermark = None;
    for m in metas {
        if !applied.contains(&m.id) {
            break;
        }
        watermark = Some(m.creation_time);
    }
    watermark
}

#[cfg(test)]
mod tests {
    use super::{append_batch_len, contiguous_applied_ts, doc_counts, missing_count};
    use crate::yjs_schema::{get_states, get_transitions};
    use yrs::Doc;
    use crate::convex_client::UpdateMeta;
    use std::collections::HashSet;

    fn meta(id: &str, ts: f64) -> UpdateMeta {
        UpdateMeta {
            id: id.to_string(),
            creation_time: ts,
            client_id: String::new(),
            kind: "update".to_string(),
        }
    }

    fn applied(ids: &[&str]) -> HashSet<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }

    fn upd(n: usize) -> Vec<u8> {
        vec![0u8; n]
    }

    /// `doc_counts` must return. It reads the two root arrays and then opens a
    /// read transaction; doing those in the other order — `get_states(&doc)`
    /// evaluated while a `doc.transact()` guard is alive, which is what both
    /// call sites originally did — takes the store's non-reentrant write lock
    /// from a thread already holding it as a reader and blocks forever. That
    /// wedges the flush task for every project and the full-state push with it.
    ///
    /// Run on a worker thread against a deadline, so a regression fails the
    /// suite rather than hanging it.
    #[test]
    fn doc_counts_does_not_deadlock_on_its_own_read_txn() {
        use std::sync::mpsc;

        for (label, doc) in [
            ("fresh doc", Doc::new()),
            ("doc with containers already created", {
                let d = Doc::new();
                // Materialised once already: the write lock is still taken on
                // the second call, so an existing container does not save it.
                let _ = get_states(&d);
                let _ = get_transitions(&d);
                d
            }),
        ] {
            let (tx, rx) = mpsc::channel();
            std::thread::spawn(move || {
                let _ = tx.send(doc_counts(&doc));
            });
            match rx.recv_timeout(std::time::Duration::from_secs(5)) {
                Ok(counts) => assert_eq!(counts, (0, 0), "{label}"),
                Err(_) => panic!("doc_counts did not return within 5s ({label}) — deadlocked"),
            }
        }
    }

    #[test]
    fn empty_pending_is_zero() {
        assert_eq!(append_batch_len(&[], 512 * 1024), 0);
    }

    #[test]
    fn small_updates_fill_one_batch() {
        // Ten 1 KB updates fit comfortably under a 512 KB budget.
        let pending: Vec<Vec<u8>> = (0..10).map(|_| upd(1024)).collect();
        assert_eq!(append_batch_len(&pending, 512 * 1024), 10);
    }

    #[test]
    fn burst_splits_at_the_byte_budget() {
        // The bug: a burst merged into one oversized append. Two 400 KB updates
        // exceed a 512 KB budget, so only the first goes in the first batch —
        // the flush loop then sends the rest in the next pass.
        let pending = vec![upd(400 * 1024), upd(400 * 1024)];
        assert_eq!(append_batch_len(&pending, 512 * 1024), 1);
    }

    #[test]
    fn always_takes_at_least_one_even_when_oversized() {
        // A single update larger than the budget can't be split, so it's sent
        // alone rather than wedging the queue forever.
        let pending = vec![upd(2 * 1024 * 1024)];
        assert_eq!(append_batch_len(&pending, 512 * 1024), 1);
    }

    #[test]
    fn packs_then_stops_before_exceeding_budget() {
        // 1 KB + 1 KB + 450 KB = 452 KB fits under 512 KB (count 3); the next
        // 450 KB would push to 902 KB, so the batch stops at 3.
        let pending = vec![
            upd(1024),
            upd(1024),
            upd(450 * 1024),
            upd(450 * 1024),
        ];
        assert_eq!(append_batch_len(&pending, 512 * 1024), 3);
    }

    #[test]
    fn watermark_is_none_when_nothing_applied() {
        let metas = vec![meta("a", 1.0), meta("b", 2.0)];
        assert_eq!(contiguous_applied_ts(&metas, &applied(&[])), None);
    }

    #[test]
    fn watermark_advances_over_a_fully_applied_batch() {
        let metas = vec![meta("a", 1.0), meta("b", 2.0), meta("c", 3.0)];
        assert_eq!(
            contiguous_applied_ts(&metas, &applied(&["a", "b", "c"])),
            Some(3.0)
        );
    }

    #[test]
    fn watermark_stops_at_the_first_gap() {
        // The bug: `getBytes` truncated and returned only `a` and `c`. Advancing
        // to `c` would put `b` permanently behind `since` — never listed again,
        // its content lost with no error. Stop at `a`.
        let metas = vec![meta("a", 1.0), meta("b", 2.0), meta("c", 3.0)];
        assert_eq!(
            contiguous_applied_ts(&metas, &applied(&["a", "c"])),
            Some(1.0)
        );
    }

    #[test]
    fn watermark_does_not_move_when_the_very_first_row_is_missing() {
        let metas = vec![meta("a", 1.0), meta("b", 2.0)];
        assert_eq!(contiguous_applied_ts(&metas, &applied(&["b"])), None);
    }

    #[test]
    fn empty_listing_leaves_the_watermark_alone() {
        assert_eq!(contiguous_applied_ts(&[], &applied(&["a"])), None);
    }

    // --- hydration completeness (the `hydrated` latch) ---

    #[test]
    fn nothing_missing_when_every_listed_row_is_applied() {
        let metas = [meta("a", 1.0), meta("b", 2.0)];
        assert_eq!(missing_count(&metas, &applied(&["a", "b"])), 0);
    }

    #[test]
    fn a_truncated_getbytes_reply_leaves_rows_missing() {
        // Convex listed three; `getBytes` returned two. This is the case that
        // is otherwise indistinguishable from a complete reply.
        let metas = [meta("a", 1.0), meta("b", 2.0), meta("c", 3.0)];
        assert_eq!(missing_count(&metas, &applied(&["a", "b"])), 1);
    }

    #[test]
    fn empty_listing_is_complete() {
        // A project whose whole log is already applied lists nothing new. That
        // is hydrated, not unknown — the early-return path in `pull_and_apply`
        // depends on this.
        assert_eq!(missing_count(&[], &applied(&["a"])), 0);
    }

    #[test]
    fn a_gap_stays_visible_in_every_later_window() {
        // The property the two helpers hold up together, and the reason
        // `hydrated` can be decided on a `since`-windowed listing.
        //
        // Row "b" failed to apply. The watermark stops *before* it, so the next
        // poll's `since` re-lists b and c rather than skipping to d — and
        // `missing_count` still sees the hole. A maximal watermark would have
        // advanced to c's timestamp, dropped b from every later window, and
        // this would then report a complete doc that is missing an update.
        let metas = [meta("a", 1.0), meta("b", 2.0), meta("c", 3.0)];
        let have = applied(&["a", "c"]);
        assert_eq!(
            contiguous_applied_ts(&metas, &have),
            Some(1.0),
            "watermark must stop before the gap"
        );
        let next_window = [meta("b", 2.0), meta("c", 3.0), meta("d", 4.0)];
        assert!(
            missing_count(&next_window, &have) > 0,
            "the unapplied row must still be visible after the watermark moves"
        );
    }
}
