//! Per-project sync engine.
//!
//! Uses HTTP polling of `listIdsForProject`, backing off from `POLL_MIN_MS` to
//! `POLL_MAX_MS` while idle. The document only changes when the server sends a
//! change. Edits in the files go to the server with `sync.applyEdits`.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::{mpsc, Notify};
use tokio::time::sleep;
use tracing::{error, info, warn};
use yrs::updates::decoder::Decode;
use yrs::{Doc, ReadTxn, StateVector, Transact, Update};

use crate::backend_client::{
    BackendHttpClient, QueryWakeSubscription, StateRenderParseErrorPayload, SyncSubHandle,
    SyncWsMultiplexer, UpdateMeta,
};
use crate::locks::lock_recover;
use crate::project_files::{self, has_all, HashCache, Matched};
use crate::serializer::{read_sync_state_manifest, write_matched, SyncStateManifest};
use crate::state_status::{
    validate_for_status_file, write_status_file, RuntimeStatusSnapshot, StateValidationResult,
};
use crate::yjs_schema::ORIGIN_REMOTE;

const POLL_MIN_MS: u64 = 2_000;
// Idle cap for the yjs poll. A teammate's edit reaches this folder within this
// time. Local edits are picked up at once by the disk watcher and flush loop.
// The backoff snaps back to POLL_MIN_MS the moment a row is applied.
const POLL_MAX_MS: u64 = 10_000;
// After this many consecutive empty polls, double the interval (up to the cap).
const BACKOFF_AFTER_EMPTY: u32 = 3;
const DISK_DEBOUNCE_MS: u64 = 200;
// Low-frequency disk-rescan backstop: if the filesystem watcher silently stalls,
// this re-ingests on-disk edits. `apply_*` is idempotent (no-op when disk == doc).
const RESCAN_INTERVAL_MS: u64 = 20_000;
// Validate is fired by the disk loop after each rewrite. Debounce a bit
// longer than disk so a burst of state edits coalesces into one validator
// pass; tens of milliseconds per state, so the whole pass is sub-second.
const VALIDATE_DEBOUNCE_MS: u64 = 500;
// Runtime status poll cadence for `stateRenderStatus` rows (same backoff curve as yjs poll).
const RUNTIME_POLL_MIN_MS: u64 = 3_000;
const RUNTIME_POLL_MAX_MS: u64 = 10_000;
const RUNTIME_POLL_BACKOFF_AFTER_QUIET: u32 = 3;
// Server expires attendance rows at 60s; ping at 45s while unparked.
const PRESENCE_PING_MS: u64 = 45_000;
// Most bytes and edits to send in 1 call. The server accepts 1,000 edits.
const MAX_SEND_BYTES: usize = 4 * 1024 * 1024;
const MAX_SEND_EDITS: usize = 500;
// How long to wait before sending again after a failure. Doubles each time.
const RETRY_MIN_MS: u64 = 2_000;
const RETRY_MAX_MS: u64 = 30_000;
// Park idle projects after PARK_AFTER_MS with no doc activity: pause presence
// and runtime polls, disconnect the Yjs room, and slow yjs polling to PARK_POLL_MS.
const PARK_AFTER_MS: u64 = 5 * 60_000;
// Yjs poll cadence while parked.
const PARK_POLL_MS: u64 = 20_000;

pub struct SyncEngine {
    pub project_id: String,
    pub project_folder: PathBuf,
    pub doc: Arc<Doc>,
    client: BackendHttpClient,
    client_id: String,
    applied_ids: Arc<Mutex<HashSet<String>>>,
    /// Max `_creationTime` (ms since epoch as f64) we've applied from Backend.
    /// Used as the `since` lower bound on future `listIdsForProject` calls so
    /// idle polls are indexed range scans that touch zero rows.
    last_creation_time: Arc<Mutex<Option<f64>>>,
    /// Canvas-side render status fetched from Backend by the runtime poll
    /// loop. The validate loop reads this snapshot every cycle so disk
    /// triggers (no fresh poll) still merge in the latest known runtime
    /// info. Default-empty until the first poll completes.
    runtime_status: Arc<Mutex<RuntimeStatusSnapshot>>,
    stop_tx: mpsc::Sender<()>,
    /// Broadcast stop signal for background loops other than the poll loop
    /// (which owns `stop_rx`).
    stop_notify: Arc<Notify>,
    /// How many times in a row sending edits has failed. Shown in `_status.md`.
    send_failures: AtomicU64,
    /// Asks for another pass over the files.
    disk_tx: mpsc::Sender<()>,
    /// Last parse status pushed per `stateId` to skip redundant `reportParse`
    /// mutations on unchanged states.
    last_pushed_parse: Arc<Mutex<HashMap<String, Option<StateRenderParseErrorPayload>>>>,
    /// Epoch-ms of the last doc update; drives idle parking after `PARK_AFTER_MS`.
    last_activity: Arc<AtomicU64>,
    hydrated: Arc<AtomicBool>,
    /// Flipped to true once initial startup hydration + first `sync_files` pass
    /// completes. Used to distinguish post-hydration local edits from startup
    /// hydration so `/api/yjs/:projectId` stays disconnected until real activity.
    started: AtomicBool,
    yjs_room_active: Arc<AtomicBool>,
    /// Stop signal for the lazily-spawned `/api/yjs/:projectId` room client.
    /// `None` at startup and while parked so the server's `YDocRoomManager` can
    /// evict idle `Y.Doc` rooms cleanly.
    yjs_room_stop: Mutex<Option<Arc<Notify>>>,
    /// Signaled by the live Yjs room client when the server's state vector is
    /// behind our local doc.
    server_behind: Arc<Notify>,
    /// The Yjs log generation (oldest row id) this doc was built from. Sent
    /// with appends and room auth, so the server can refuse a doc built before
    /// a reset (`rebaseFramework`).
    generation: Arc<Mutex<Option<String>>>,
    /// Set once the log has been reset under this engine. The doc holds the
    /// old content and must never be merged again: syncing stops and the
    /// daemon restarts the engine (see [`SyncEngine::needs_restart`]).
    generation_stale: Arc<AtomicBool>,
    /// A write was skipped because syncing was paused. Done when it resumes.
    write_skipped: AtomicBool,
    /// Held for a whole pass over the files. See [`SyncEngine::sync_files`].
    files: tokio::sync::Mutex<Files>,
    /// What `_status.md` says about the files, besides errors in the code.
    notes: Mutex<Vec<String>>,
    missing: Mutex<MissingFrames>,
    /// Held while `_status.md` is written, so that nothing is written after
    /// `stop` returns.
    stopped: Mutex<bool>,
    /// RAII handles for subscriptions registered on the shared
    /// [`SyncWsMultiplexer`]. Cleared in `stop()` so stopped engines never leak
    /// server-side subscriptions.
    ws_subs: Mutex<Vec<SyncSubHandle>>,
}

#[derive(Default)]
struct Files {
    record: Option<Matched>,
    hashes: HashCache,
    /// The changes that the last reply from `sync.applyEdits` includes. Nothing
    /// is written until the document has them.
    waiting_for: Option<StateVector>,
}

/// Frames whose files are gone, with the file and when that was first seen.
type MissingFrames = HashMap<String, (String, Instant)>;

/// Milliseconds since the Unix epoch (`0` if the clock is before it).
fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl SyncEngine {
    pub async fn start(
        project_id: String,
        project_folder: PathBuf,
        client: BackendHttpClient,
        session_id: String,
    ) -> Result<Arc<Self>> {
        Self::start_with_multiplexer(project_id, project_folder, client, session_id, None).await
    }

    pub async fn start_with_multiplexer(
        project_id: String,
        project_folder: PathBuf,
        client: BackendHttpClient,
        session_id: String,
        ws_mux: Option<Arc<SyncWsMultiplexer>>,
    ) -> Result<Arc<Self>> {
        std::fs::create_dir_all(&project_folder)?;
        project_files::put_back(&project_folder)?;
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
        let last_activity: Arc<AtomicU64> = Arc::new(AtomicU64::new(epoch_ms()));
        let (disk_tx, mut disk_rx) = mpsc::channel::<()>(32);
        let (validate_tx, mut validate_rx) = mpsc::channel::<()>(32);
        let (stop_tx, mut stop_rx) = mpsc::channel::<()>(4);
        let yjs_room_active = Arc::new(AtomicBool::new(false));
        let server_behind = Arc::new(Notify::new());
        let generation: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let generation_stale = Arc::new(AtomicBool::new(false));

        // Write the files after each change to the document.
        let disk_tx_clone = disk_tx.clone();
        let last_activity_observer = Arc::clone(&last_activity);
        let observer_project_id = project_id.clone();
        let update_sub = doc
            .observe_update_v1(move |_, _| {
                last_activity_observer.store(epoch_ms(), Ordering::Relaxed);
                // `Full` is harmless (a pass is already queued); `Closed` means the
                // disk loop exited and folder writes have stopped.
                if let Err(TrySendError::Closed(())) = disk_tx_clone.try_send(()) {
                    tracing::warn!(
                        "[observer:{}] disk channel closed — folder writes have stopped (issue #178)",
                        observer_project_id,
                    );
                }
            })
            .context("observe_update_v1")?;
        // yrs Subscription is !Send/!Sync and unregisters on drop; leak it for the engine's lifetime.
        std::mem::forget(update_sub);

        let engine = Arc::new(Self {
            project_id: project_id.clone(),
            project_folder: project_folder.clone(),
            doc: Arc::clone(&doc),
            client: client.clone(),
            client_id: client_id.clone(),
            applied_ids: Arc::clone(&applied_ids),
            last_creation_time: Arc::new(Mutex::new(None)),
            runtime_status: Arc::new(Mutex::new(RuntimeStatusSnapshot::default())),
            stop_tx,
            stop_notify: Arc::new(Notify::new()),
            send_failures: AtomicU64::new(0),
            disk_tx,
            last_pushed_parse: Arc::new(Mutex::new(HashMap::new())),
            last_activity: Arc::clone(&last_activity),
            hydrated: Arc::new(AtomicBool::new(false)),
            started: AtomicBool::new(false),
            yjs_room_active: Arc::clone(&yjs_room_active),
            yjs_room_stop: Mutex::new(None),
            server_behind: Arc::clone(&server_behind),
            generation: Arc::clone(&generation),
            generation_stale: Arc::clone(&generation_stale),
            write_skipped: AtomicBool::new(false),
            files: tokio::sync::Mutex::default(),
            notes: Mutex::default(),
            missing: Mutex::default(),
            stopped: Mutex::new(false),
            ws_subs: Mutex::new(Vec::new()),
        });
        // Initial sync: pull, apply, materialize. If `yjsUpdates` is empty
        // (e.g. CLI-created project not yet opened in a browser), seed it
        // server-side from the project's `body` (idempotent) so state files
        // materialize on disk.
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
                    let _ = engine.pull_and_apply(true).await?;
                }
                Ok(_) => {
                }
                Err(err) => {
                    warn!(
                        "[sync:{}] seedYjsFromBodyIfEmpty failed: {err:#}",
                        engine.project_id,
                    );
                }
            }
        }
        engine.sync_files().await.context("first pass over the files")?;
        engine.started.store(true, Ordering::Relaxed);
        // Schedule the initial `_status.md` write on the validate loop instead of blocking startup reconcile.

        if let Err(err) = client
            .attendance_ping(&project_id, &client_id)
            .await
        {
            warn!("[presence:{}] initial ping failed: {err:#}", project_id);
        }
        // Seed browser-presence freshness up front (kept off the hot
        // render-status query so that query stays cacheable).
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
            let stop = presence_engine.stop_notify.notified();
            tokio::pin!(stop);
            loop {
                if *lock_recover(&presence_engine.stopped) {
                    break;
                }
                tokio::select! {
                    _ = &mut stop => break,
                    _ = sleep(Duration::from_millis(PRESENCE_PING_MS)) => {}
                }
                if *lock_recover(&presence_engine.stopped) {
                    break;
                }
                // Skip presence pings while parked.
                if presence_engine.is_parked() {
                    presence_engine.disconnect_yjs_room();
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
                // Refresh presence freshness; only trigger validate when it changes.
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

        // The `/api/yjs/<project_id>` room WS connects lazily on first
        // post-hydration activity and disconnects on park.

        // Reactive WebSocket wakeup listener (`WS /api/sync`) using the constant-size
        // (~48-byte) `yjsUpdates:latestWatermarkForProject` query + `stateRenderStatus:listForProject`.
        let yjs_wake = Arc::new(Notify::new());
        let runtime_wake = Arc::new(Notify::new());
        if let Some(mux) = ws_mux {
            let mut subs = lock_recover(&engine.ws_subs);
            subs.push(mux.subscribe(
                "yjsUpdates:latestWatermarkForProject",
                serde_json::json!({
                    "projectId": engine.project_id,
                    "syncVersion": crate::backend_client::SYNC_VERSION,
                }),
                Arc::clone(&yjs_wake),
            ));
            subs.push(mux.subscribe(
                "stateRenderStatus:listForProject",
                serde_json::json!({
                    "projectId": engine.project_id,
                }),
                Arc::clone(&runtime_wake),
            ));
        } else {
            engine.client.spawn_query_wake_listener(
                vec![
                    QueryWakeSubscription {
                        path: "yjsUpdates:latestWatermarkForProject".to_string(),
                        args: serde_json::json!({
                            "projectId": engine.project_id,
                            "syncVersion": crate::backend_client::SYNC_VERSION,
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
        }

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
                let parked = poll_engine.is_parked();
                if parked {
                    poll_engine.disconnect_yjs_room();
                }
                let room_live = poll_engine.yjs_room_active.load(Ordering::Relaxed);
                let effective_interval = if parked || room_live {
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
                if woke_by_ws {
                    poll_engine.last_activity.store(epoch_ms(), Ordering::Relaxed);
                    poll_engine.ensure_yjs_room_connected();
                }
                if room_live && !woke_by_ws {
                    continue;
                }
                match poll_engine.pull_and_apply(false).await {
                    Ok(true) => {
                        poll_engine.ensure_yjs_room_connected();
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

        // Disk loop: debounce, then send and write files. When a pass detects
        // or applies a change, ping the validate loop so `_status.md` gets
        // refreshed too.
        let disk_engine = Arc::clone(&engine);
        let validate_tx_for_disk = validate_tx.clone();
        tokio::spawn(async move {
            let stop_notify = Arc::clone(&disk_engine.stop_notify);
            loop {
                if *lock_recover(&disk_engine.stopped) {
                    break;
                }
                let stop_fut = stop_notify.notified();
                tokio::pin!(stop_fut);
                stop_fut.as_mut().enable();
                if *lock_recover(&disk_engine.stopped) {
                    break;
                }
                let msg = tokio::select! {
                    _ = &mut stop_fut => break,
                    msg = disk_rx.recv() => msg,
                };
                match msg {
                    Some(_) => {
                        sleep(Duration::from_millis(DISK_DEBOUNCE_MS)).await;
                        while disk_rx.try_recv().is_ok() {}
                        if *lock_recover(&disk_engine.stopped) {
                            break;
                        }
                        match disk_engine.sync_files_inner().await {
                            Ok(true) => {
                                let _ = validate_tx_for_disk.try_send(());
                            }
                            Ok(false) => {}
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

        // Validate loop: debounce, re-validate states, rewrite `_status.md`, and push parse status.
        let validate_engine = Arc::clone(&engine);
        // Trigger deferred cold-start validation.
        let _ = validate_tx.try_send(());
        tokio::spawn(async move {
            let stop_notify = Arc::clone(&validate_engine.stop_notify);
            loop {
                if *lock_recover(&validate_engine.stopped) {
                    break;
                }
                let stop_fut = stop_notify.notified();
                tokio::pin!(stop_fut);
                stop_fut.as_mut().enable();
                if *lock_recover(&validate_engine.stopped) {
                    break;
                }
                let msg = tokio::select! {
                    _ = &mut stop_fut => break,
                    msg = validate_rx.recv() => msg,
                };
                match msg {
                    Some(_) => {
                        sleep(Duration::from_millis(VALIDATE_DEBOUNCE_MS)).await;
                        while validate_rx.try_recv().is_ok() {}
                        if *lock_recover(&validate_engine.stopped)
                            || !validate_engine.can_write()
                        {
                            continue;
                        }
                        let snapshot = lock_recover(&validate_engine.runtime_status).clone();
                        let notes = lock_recover(&validate_engine.notes).clone();
                        let runtime_ref = if snapshot.fetched_at_ms > 0.0 {
                            Some(&snapshot)
                        } else {
                            None
                        };
                        match validate_for_status_file(
                            &validate_engine.project_folder,
                            runtime_ref,
                            validate_engine.send_failures(),
                            &notes,
                            validate_engine.is_hydrated(),
                        )
                        .await
                        {
                            Ok((results, text)) => {
                                if !validate_engine.write_status(text.as_deref()) {
                                    continue;
                                }
                                push_parse_results_to_backend(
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

        // Runtime status poll loop with reactive WS wakeup and exponential backoff.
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
                // Skip timer polls while parked unless woken by WS.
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

        // Check the files now and then, in case the watcher missed a change.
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
                        if !rescan_engine.is_parked() {
                            rescan_engine.check_files();
                        }
                    }
                }
            }
        });

        // Try again while the server does not have every edit.
        let retry_engine = Arc::clone(&engine);
        tokio::spawn(async move {
            let stop = retry_engine.stop_notify.notified();
            tokio::pin!(stop);
            let mut interval_ms = RETRY_MIN_MS;
            loop {
                tokio::select! {
                    _ = &mut stop => break,
                    _ = sleep(Duration::from_millis(interval_ms)) => {
                        if retry_engine.send_failures() > 0 {
                            retry_engine.check_files();
                            interval_ms = interval_ms.saturating_mul(2).min(RETRY_MAX_MS);
                        } else {
                            interval_ms = RETRY_MIN_MS;
                        }
                    }
                }
            }
        });

        // The live connection saw fewer changes on the server than here. Either
        // they are not saved yet, or the server was restored from an older copy.
        let behind_engine = Arc::clone(&engine);
        tokio::spawn(async move {
            let stop = behind_engine.stop_notify.notified();
            tokio::pin!(stop);
            loop {
                tokio::select! {
                    _ = &mut stop => break,
                    _ = server_behind.notified() => {}
                }
                sleep(Duration::from_secs(2)).await;
                match behind_engine.server_is_older().await {
                    Ok(true) => behind_engine.mark_generation_stale(),
                    Ok(false) => {}
                    Err(err) => warn!(
                        "[sync:{}] comparing with the server failed: {err:#}",
                        behind_engine.project_id
                    ),
                }
            }
        });

        drop(validate_tx);

        Ok(engine)
    }

    /// Ask for a pass over the files. The watcher calls this when a file
    /// changes. A pass that finds nothing new sends and writes nothing.
    pub fn check_files(&self) {
        // `Full` means that a pass is already waiting.
        let _ = self.disk_tx.try_send(());
    }

    /// Send the edits in the files to the server, then write the document to
    /// the files. An edit stays in its file until the server has it, and a file
    /// with an edit that is not sent is never written.
    ///
    /// An error means that files could not be written. A failure to send is in
    /// [`SyncEngine::send_failures`] and is tried again.
    pub async fn sync_files(&self) -> Result<()> {
        self.sync_files_inner().await.map(|_| ())
    }

    async fn sync_files_inner(&self) -> Result<bool> {
        let mut guard = self.files.lock().await;
        let files = &mut *guard;
        // Until the whole project is downloaded, a file that looks new may only
        // be missing from the document.
        if !self.is_hydrated() || !self.may_continue() {
            return Ok(false);
        }
        if !self.has_reply(files).await {
            return Ok(false);
        }

        let old: SyncStateManifest =
            read_sync_state_manifest(&self.project_folder).unwrap_or_default();
        if files.record.is_none() {
            files.record = old.matched.clone();
        }
        let prev_record = files.record.clone();
        let prev_send_failures = self.send_failures.load(Ordering::Relaxed);
        let generation = lock_recover(&self.generation).clone();
        let Some(reading) = project_files::read(
            &self.doc,
            &self.project_folder,
            &mut files.record,
            &old,
            generation.as_deref(),
            &mut files.hashes,
        ) else {
            let next_notes = vec![
                "`states/_order.json` cannot be read. Sync changes nothing in this project until \
                 it is fixed or removed."
                    .to_string(),
            ];
            let mut notes_guard = lock_recover(&self.notes);
            let notes_changed = *notes_guard != next_notes;
            *notes_guard = next_notes;
            return Ok(notes_changed);
        };
        let record = files.record.as_mut().expect("read makes the record");
        let missing = reading.missing.clone();
        {
            let mut seen = lock_recover(&self.missing);
            seen.retain(|id, _| missing.contains(id));
            for id in &missing {
                if let Some(file) = record.file_of(id) {
                    seen.entry(id.clone()).or_insert_with(|| (file.to_string(), Instant::now()));
                }
            }
        }
        let mut notes = reading.problems.clone();
        if reading.older {
            notes.push(
                "The server was restored from an older copy. Newer files on this computer are \
                 sent to it."
                    .to_string(),
            );
        }

        let had_edits = !reading.edits.is_empty();
        if !had_edits {
            project_files::settle(record, reading, &[], None);
            self.send_failures.store(0, Ordering::Relaxed);
        } else {
            self.last_activity.store(epoch_ms(), Ordering::Relaxed);
            if self.started.load(Ordering::Relaxed) {
                self.ensure_yjs_room_connected();
            }
            // The IDs of new files must be on disk before the server has them.
            write_matched(&self.project_folder, record)?;
            match send_edits(&self.client, &self.project_id, &reading.edits, generation.as_deref()).await {
                Ok((statuses, has)) => {
                    project_files::settle(record, reading, &statuses, Some(&has));
                    write_matched(&self.project_folder, record)?;
                    self.send_failures.store(0, Ordering::Relaxed);
                    files.waiting_for = Some(has);
                    if !self.has_reply(files).await {
                        return Ok(true);
                    }
                }
                Err(err) if format!("{err:#}").contains("stale-generation") => {
                    self.mark_generation_stale();
                    return Ok(false);
                }
                Err(err) => {
                    self.send_failures.fetch_add(1, Ordering::Relaxed);
                    warn!("[sync:{}] sending edits failed: {err:#}", self.project_id);
                    if reading.older {
                        *lock_recover(&self.notes) = notes;
                        return Ok(true);
                    }
                }
            }
        }

        // The folder can have gone while the server answered.
        if !self.may_continue() {
            return Ok(false);
        }
        let record = files.record.as_mut().expect("read makes the record");
        let written = project_files::write(
            &self.doc,
            &self.project_folder,
            record,
            generation.as_deref(),
            &mut files.hashes,
        );
        // Save the record even if a write failed part of the way.
        write_matched(&self.project_folder, record)?;
        notes.extend(record.messages().iter().cloned());
        let notes_changed = {
            let mut notes_guard = lock_recover(&self.notes);
            let changed = *notes_guard != notes;
            *notes_guard = notes;
            changed
        };
        let record_changed = prev_record.as_ref() != Some(&*record);
        let failures_changed = self.send_failures.load(Ordering::Relaxed) != prev_send_failures;
        written.map(|()| had_edits || record_changed || notes_changed || failures_changed)
    }

    /// Does the document have the changes in the last reply? Gets them if not.
    async fn has_reply(&self, files: &mut Files) -> bool {
        let Some(wanted) = &files.waiting_for else { return true };
        let here = || has_all(&self.doc.transact().state_vector(), wanted);
        if !here() {
            if let Err(err) = self.pull_and_apply(true).await {
                warn!("[sync:{}] getting sent edits back failed: {err:#}", self.project_id);
            }
        }
        // The server merges rows into older ones, which a pull of newer rows
        // does not list.
        if !here() {
            self.forget_pulled();
            if let Err(err) = self.pull_and_apply(true).await {
                warn!("[sync:{}] getting sent edits back failed: {err:#}", self.project_id);
            }
        }
        // The change that brings them starts the next pass.
        let has = here();
        if has {
            files.waiting_for = None;
        }
        has
    }

    /// Make the next pull read every row again. Changes that are already in the
    /// document are skipped.
    fn forget_pulled(&self) {
        lock_recover(&self.applied_ids).clear();
        *lock_recover(&self.last_creation_time) = None;
    }

    /// Can a pass read and write? Not after a stop or a reset, and not while
    /// syncing is paused.
    fn may_continue(&self) -> bool {
        if *lock_recover(&self.stopped) || self.needs_restart() {
            return false;
        }
        let can = self.can_write();
        if !can {
            self.write_skipped.store(true, Ordering::Relaxed);
        }
        can
    }

    /// Is the server's saved document missing changes that are here?
    async fn server_is_older(&self) -> Result<bool> {
        let before = self.doc.transact().state_vector();
        let ids: Vec<String> = self
            .client
            .list_yjs_update_ids(&self.project_id, None)
            .await?
            .into_iter()
            .map(|m| m.id)
            .collect();
        let rows = self.client.get_yjs_bytes(&ids).await?;
        if ids.is_empty() || rows.len() < ids.len() {
            return Ok(false);
        }
        let saved = Doc::new();
        for row in rows {
            saved.transact_mut().apply_update(Update::decode_v1(&row.bytes)?)?;
        }
        let has = saved.transact().state_vector();
        Ok(!has_all(&has, &before))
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

        // Update rows and fetch time without clobbering `has_fresh_presence`
        // (owned by the presence loop).
        let mut snap = lock_recover(&self.runtime_status);
        // Detect changes by row count and per-row `reportedAt` so idle polls back off.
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
        *lock_recover(&self.stopped) = true;
        self.disconnect_yjs_room();
        lock_recover(&self.ws_subs).clear();
        let _ = self.stop_tx.send(()).await;
        // Wake the rescan loop (and any other `stop_notify` waiter) so it
        // exits before the caller archives the folder out from under it.
        self.stop_notify.notify_waiters();
        // Let a pass finish, so the next engine for this folder starts after it.
        let _ = tokio::time::timeout(Duration::from_secs(5), self.files.lock()).await;
    }

    /// Lazily connect the binary `/api/yjs/<project_id>` room WebSocket once a
    /// project becomes active post-hydration (local disk edit or remote
    /// watermark wakeup). No-op if already connected, stopped, or stale.
    fn ensure_yjs_room_connected(&self) {
        if *lock_recover(&self.stopped) || self.needs_restart() {
            return;
        }
        let room_stop = {
            let mut slot = lock_recover(&self.yjs_room_stop);
            if slot.is_some() {
                return;
            }
            let stop = Arc::new(Notify::new());
            *slot = Some(Arc::clone(&stop));
            stop
        };
        tracing::debug!("[sync:{}] activating live Yjs room WS", self.project_id);
        self.client.spawn_yjs_room_client(
            self.project_id.clone(),
            self.client_id.clone(),
            Arc::clone(&self.doc),
            ORIGIN_REMOTE,
            Arc::clone(&self.yjs_room_active),
            Arc::clone(&self.generation),
            Arc::clone(&self.generation_stale),
            Arc::clone(&self.server_behind),
            room_stop,
        );
    }

    /// Disconnect the binary `/api/yjs/<project_id>` room WebSocket (when the
    /// project parks or stops) so the server's `YDocRoomManager` can evict the
    /// idle `Y.Doc` room from RAM.
    fn disconnect_yjs_room(&self) {
        let room_stop = lock_recover(&self.yjs_room_stop).take();
        if let Some(stop) = room_stop {
            tracing::debug!("[sync:{}] disconnecting idle Yjs room WS", self.project_id);
            stop.notify_waiters();
            self.yjs_room_active.store(false, Ordering::Relaxed);
        }
    }

    /// True when the project has had no doc activity for `PARK_AFTER_MS`.
    fn is_parked(&self) -> bool {
        let last = self.last_activity.load(Ordering::Relaxed);
        epoch_ms().saturating_sub(last) > PARK_AFTER_MS
    }

    /// Pull the newest Yjs updates from Backend and apply them. Returns `true`
    /// if any row was applied (resets poll backoff).
    ///
    /// `apply_own`: `false` on live polls (skip echoes of our own `client_id`),
    /// `true` on cold start (empty doc must reconstruct our own historical rows;
    /// uses `ORIGIN_REMOTE` so the observer never re-flushes).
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
            // Record row as applied only after decode and apply succeed so
            // failed rows stay before the `advance_since` watermark and get retried.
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
        // Advance only over rows we actually hold: `getBytes` truncates when a
        // batch exceeds its read budget, so advancing past unfetched metas would
        // hide them behind `since` permanently.
        self.advance_since(&metas);
        Ok(applied_any)
    }

    /// Latch `hydrated` once the doc holds every row Backend listed.
    ///
    /// Checked against listed metas (not fetched bytes) because `getBytes` may
    /// truncate. Safe on a `since`-windowed poll because `advance_since` stops
    /// at the first gap, so any unapplied row stays in future windows.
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

    /// Has a pull delivered every row Backend listed? See the `hydrated` field.
    pub fn is_hydrated(&self) -> bool {
        self.hydrated.load(Ordering::Relaxed)
    }

    /// Can this engine write? Not when the sync folder or its marker is gone,
    /// because the drive may be disconnected. Not when the project folder is
    /// gone either: it may have been moved, and the next pass of the project
    /// list finds it (see `folder_links`).
    fn can_write(&self) -> bool {
        self.project_folder.is_dir() && crate::folder_links::in_sync_folder(&self.project_folder)
    }

    /// Write `_status.md`. Returns false, and writes nothing, once sync stopped.
    fn write_status(&self, text: Option<&str>) -> bool {
        let stopped = lock_recover(&self.stopped);
        if *stopped || !self.can_write() {
            return false;
        }
        if let Some(Err(err)) = text.map(|t| write_status_file(&self.project_folder, t)) {
            warn!("[sync:{}] writing _status.md failed: {err:#}", self.project_id);
        }
        true
    }

    /// Frames whose files a person deleted, and how long ago that was noticed.
    pub fn missing_frames(&self) -> Vec<(String, Duration)> {
        if !self.can_write() {
            return Vec::new();
        }
        let states = self.project_folder.join("states");
        lock_recover(&self.missing)
            .iter()
            .filter(|(_, (file, _))| {
                let path = states.join(file);
                !path.exists() && !project_files::in_icloud_only(&path)
            })
            .map(|(id, (_, since))| (id.clone(), since.elapsed()))
            .collect()
    }

    /// The server answered about these missing frames. A later pass leaves the
    /// files of those in Trash, and writes the others again. `reply` is the
    /// state vector that the document must have first.
    pub async fn settle_missing(&self, frames: &[String], reply: Option<&[u8]>) -> Result<()> {
        {
            let mut files = self.files.lock().await;
            lock_recover(&self.missing).retain(|id, _| !frames.contains(id));
            if let Some(wanted) = reply.and_then(|b| StateVector::decode_v1(b).ok()) {
                files.waiting_for = Some(wanted);
            }
            if let Some(record) = files.record.as_mut() {
                record.forget_files(frames);
                write_matched(&self.project_folder, record)?;
            }
        }
        self.check_files();
        Ok(())
    }

    /// Do the pass that was skipped while syncing was paused.
    pub fn write_after_pause(&self) {
        if self.can_write() && self.write_skipped.swap(false, Ordering::Relaxed) {
            self.check_files();
        }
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
            self.disconnect_yjs_room();
            self.yjs_room_active.store(false, Ordering::Relaxed);
            info!(
                "[sync:{}] the project's history was reset on the server; \
                 restarting sync to rebuild this folder from the new history",
                self.project_id,
            );
        }
    }

    /// Force an immediate `pull_and_apply`, bypassing poll backoff and parking.
    pub async fn pull_now(&self) -> Result<()> {
        self.pull_and_apply(true).await.map(|_| ())
    }

    /// Move the `since` watermark over the longest contiguous prefix of
    /// `metas` (creation order) that we have actually applied. Stopping at the
    /// first gap costs one re-list of a few rows and prevents losing an update.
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

    /// How many times in a row sending edits has failed. 0 means that the
    /// server has every edit.
    pub fn send_failures(&self) -> u64 {
        self.send_failures.load(Ordering::Relaxed)
    }
}

/// Forward per-state Layer 1 parse results to Backend's `stateRenderStatus`
/// (`reportParse`). Patches only the daemon-owned `parseError` slot (preserving
/// browser-written `runtimeError`), skips states missing a Backend `id`, and
/// swallows transient errors for the next validate cycle.
async fn push_parse_results_to_backend(
    client: &BackendHttpClient,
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
        // Skip unchanged parse results; leave unrecorded on failure so the next cycle retries.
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

/// Send `edits`. Returns the result of each, and which changes the server's
/// document has now.
pub(crate) async fn send_edits(
    client: &BackendHttpClient,
    project_id: &str,
    edits: &[project_files::Edit],
    generation: Option<&str>,
) -> Result<(Vec<String>, StateVector)> {
    let mut statuses = Vec::with_capacity(edits.len());
    let mut has = StateVector::default();
    let mut rest = edits;
    while !rest.is_empty() {
        let mut bytes = 0;
        let count = rest
            .iter()
            .take(MAX_SEND_EDITS)
            .take_while(|e| {
                bytes += e.size();
                bytes <= MAX_SEND_BYTES
            })
            .count()
            .max(1);
        let (now, later) = rest.split_at(count);
        let reply = client.apply_edits(project_id, generation, now).await?;
        if reply.statuses.len() != now.len() {
            bail!("the server answered {} of {} edits", reply.statuses.len(), now.len());
        }
        statuses.extend(reply.statuses);
        has = StateVector::decode_v1(&reply.state_vector).context("reading the reply")?;
        rest = later;
    }
    Ok((statuses, has))
}

/// Count of listed rows not yet in `applied`. Safe on a `since`-windowed
/// listing because `contiguous_applied_ts` stops at the first gap, keeping
/// unapplied rows in future windows so `hydrated` cannot latch over a hole.
fn missing_count(metas: &[UpdateMeta], applied: &HashSet<String>) -> usize {
    metas.iter().filter(|m| !applied.contains(&m.id)).count()
}

/// Furthest `_creationTime` over the longest contiguous applied prefix of
/// `metas` (creation order). Stopping at the first gap prevents advancing
/// `since` past rows truncated by `getBytes`'s read budget.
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
    use super::{contiguous_applied_ts, missing_count};
    use crate::backend_client::UpdateMeta;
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

    /// A deleted field whose delete was merged with an older one must be gone.
    #[test]
    fn every_delete_in_a_merged_update_is_applied() {
        use yrs::{updates::decoder::Decode, Array, Doc, Map, Out, Transact, Update};
        let bytes: Vec<u8> = "010507000701067374617465730128000700026964017701612100070003776173010001280007000964656c657465644174017d010107010203"
            .as_bytes()
            .chunks(2)
            .map(|h| u8::from_str_radix(std::str::from_utf8(h).unwrap(), 16).unwrap())
            .collect();
        let doc = Doc::new();
        doc.transact_mut().apply_update(Update::decode_v1(&bytes).unwrap()).unwrap();
        let states = doc.get_or_insert_array("states");
        let tx = doc.transact();
        let Some(Out::YMap(frame)) = states.get(&tx, 0) else { panic!("the frame is missing") };
        assert!(frame.get(&tx, "deletedAt").is_none());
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
        // `getBytes` returned `a` and `c` (missing `b`); watermark must stop at `a`.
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

    #[test]
    fn nothing_missing_when_every_listed_row_is_applied() {
        let metas = [meta("a", 1.0), meta("b", 2.0)];
        assert_eq!(missing_count(&metas, &applied(&["a", "b"])), 0);
    }

    #[test]
    fn a_truncated_getbytes_reply_leaves_rows_missing() {
        let metas = [meta("a", 1.0), meta("b", 2.0), meta("c", 3.0)];
        assert_eq!(missing_count(&metas, &applied(&["a", "b"])), 1);
    }

    #[test]
    fn empty_listing_is_complete() {
        // Empty listing is hydrated (used by the early return in `pull_and_apply`).
        assert_eq!(missing_count(&[], &applied(&["a"])), 0);
    }

    #[test]
    fn a_gap_stays_visible_in_every_later_window() {
        // Row "b" failed to apply, so the watermark stops at "a" and "b" stays
        // visible in the next window.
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
