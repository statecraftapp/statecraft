//! Does sync keep an edit across a restart?
//!
//! The tests run the real `SyncEngine` against a small in-process stand-in
//! for the server's HTTP API (`/api/query`, `/api/mutation`). Each engine gets
//! its own URL prefix (`/daemon`, `/restart`) so the stand-in can refuse
//! appends from one engine while accepting them from another, even though
//! they share one client ID, as the CLI does.
//!
//! Steps that stand in for parts of the real sync process:
//! - `SyncEngine::rescan_disk` stands in for the file watcher. Both call
//!   `apply_state_code_from_disk` under the local origin.
//! - "Kill" is `SyncEngine::stop` plus refusing that engine's appends for
//!   ever, so nothing it holds in memory can reach the server afterwards.
//!
//! - The live connection (`WS /api/yjs/<project>`) is refused unless a test
//!   turns it on for a prefix. When on, the stand-in speaks the room's
//!   handshake: it answers `auth` with `authAck`, sends its state vector, and
//!   stores each update that adds content as a row.
//!
//! Each engine saves its document to a temporary directory shared by the
//! engines of one test, as the daemon does under `<state-dir>/docs/`.
//!
//! Run with
//! `cargo test -p statecraft-sync-core --test resync_edit_loss -- --nocapture --test-threads=1`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Doc, OffsetKind, Options, ReadTxn, StateVector, Transact, Update};

use statecraft_sync_core::convex_client::ConvexHttpClient;
use statecraft_sync_core::saved_doc;
use statecraft_sync_core::serializer::{
    adopt_orphans_from_disk, read_sync_baseline_ms, write_ydoc_to_folder,
};
use statecraft_sync_core::sync_engine::SyncEngine;

const PROJECT_ID: &str = "proj_test";
const SERVER_TEXT: &str = "SERVER_V1";
const USER_EDIT: &str = "USER_EDIT_1";
const NEVER_WRITTEN: &str = "NEVER_WRITTEN_MARKER";

fn state_code(marker: &str) -> String {
    format!("export default function Home() {{\n  return <h1>{marker}</h1>;\n}}\n")
}

fn new_doc() -> Doc {
    Doc::with_options(Options {
        offset_kind: OffsetKind::Utf16,
        ..Options::default()
    })
}

// ---------------------------------------------------------------------------
// Stand-in server
// ---------------------------------------------------------------------------

struct Row {
    id: String,
    creation_time: f64,
    client_id: String,
    bytes: Vec<u8>,
}

#[derive(Default)]
struct MockServer {
    rows: Mutex<Vec<Row>>,
    /// URL prefixes whose `yjsUpdates:append` calls are refused with HTTP 503.
    blocked_prefixes: Mutex<HashSet<String>>,
    next_id: AtomicU64,
    /// One line per append attempt, for the report.
    append_log: Mutex<Vec<String>>,
    /// URL prefixes allowed to open the live connection.
    ws_prefixes: Mutex<HashSet<String>>,
    /// Drop the live connection on the next update that adds content, without
    /// storing it. Cleared when it fires.
    drop_next_ws_edit: AtomicBool,
    /// Live connections authenticated so far.
    ws_joins: AtomicU64,
}

impl MockServer {
    fn add_row(&self, client_id: &str, bytes: Vec<u8>) {
        let n = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        self.rows.lock().unwrap().push(Row {
            id: format!("row{n}"),
            creation_time: 1_000.0 + n as f64,
            client_id: client_id.to_string(),
            bytes,
        });
    }

    fn block(&self, prefix: &str) {
        self.blocked_prefixes.lock().unwrap().insert(prefix.to_string());
    }

    fn row_count(&self) -> usize {
        self.rows.lock().unwrap().len()
    }

    fn append_count(&self) -> usize {
        self.append_log.lock().unwrap().len()
    }

    /// Replace the whole log with one new row, as a framework rebase does.
    /// The oldest row id, and so the log generation, changes.
    fn reset_log(&self, bytes: Vec<u8>) {
        self.rows.lock().unwrap().clear();
        self.add_row("server-reset", bytes);
    }

    fn server_doc(&self) -> Doc {
        let doc = new_doc();
        for row in self.rows.lock().unwrap().iter() {
            let mut tx = doc.transact_mut();
            tx.apply_update(Update::decode_v1(&row.bytes).unwrap()).unwrap();
        }
        doc
    }

    /// The state code the server holds, decoded the way a fresh client would:
    /// apply every row to an empty doc and write it out with the product's
    /// serializer.
    fn server_state_code(&self) -> String {
        let doc = self.server_doc();
        let out = tempfile::tempdir().unwrap();
        write_ydoc_to_folder(&doc, out.path()).unwrap();
        std::fs::read_to_string(out.path().join("states").join("home.jsx")).unwrap_or_default()
    }

    fn handle(&self, prefix: &str, fn_path: &str, args: &Value) -> Result<Value, (u16, String)> {
        match fn_path {
            "yjsUpdates:listIdsForProject" => {
                let since = args.get("since").and_then(Value::as_f64);
                let rows = self.rows.lock().unwrap();
                let list: Vec<Value> = rows
                    .iter()
                    .filter(|r| since.map_or(true, |s| r.creation_time > s))
                    .map(|r| {
                        json!({"_id": r.id, "_creationTime": r.creation_time,
                               "clientId": r.client_id, "kind": "update"})
                    })
                    .collect();
                Ok(Value::Array(list))
            }
            "yjsUpdates:getBytes" => {
                let ids: Vec<String> = args["ids"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_str().unwrap().to_string())
                    .collect();
                let rows = self.rows.lock().unwrap();
                let out: Vec<Value> = rows
                    .iter()
                    .filter(|r| ids.contains(&r.id))
                    .map(|r| {
                        json!({"_id": r.id, "clientId": r.client_id, "kind": "update",
                               "bytes": {"$bytes": B64.encode(&r.bytes)}})
                    })
                    .collect();
                Ok(Value::Array(out))
            }
            "yjsUpdates:latestWatermarkForProject" => {
                let rows = self.rows.lock().unwrap();
                Ok(json!({"generation": rows.first().map(|r| r.id.clone())}))
            }
            "yjsUpdates:append" => {
                let blocked = self.blocked_prefixes.lock().unwrap().contains(prefix);
                self.append_log.lock().unwrap().push(format!(
                    "append from /{prefix}: {}",
                    if blocked { "refused (503)" } else { "accepted" }
                ));
                if blocked {
                    return Err((503, "test: appends refused".into()));
                }
                let bytes = B64
                    .decode(args["bytes"]["$bytes"].as_str().unwrap())
                    .unwrap();
                let client_id = args["clientId"].as_str().unwrap().to_string();
                self.add_row(&client_id, bytes);
                Ok(Value::Null)
            }
            "projects:seedYjsFromBodyIfEmpty" => Ok(json!({"seeded": false})),
            "presence:freshnessForProject" => Ok(json!({"fresh": false})),
            "attendance:ping" => Ok(Value::Null),
            // Runtime render status and parse reports are not part of this
            // test. An error here only logs a warning in the engine.
            other => Err((404, format!("test server: {other} not implemented"))),
        }
    }
}

/// The live connection, for a prefix that has it turned on.
async fn serve_room(sock: TcpStream, server: Arc<MockServer>) {
    let Ok(mut ws) = tokio_tungstenite::accept_async(sock).await else { return };
    let mut client_id = String::new();
    while let Some(Ok(msg)) = ws.next().await {
        match msg {
            Message::Text(txt) => {
                let v: Value = serde_json::from_str(txt.as_str()).unwrap_or(Value::Null);
                match v["type"].as_str() {
                    Some("auth") => {
                        client_id = v["clientId"].as_str().unwrap_or_default().to_string();
                        let ack = json!({"type": "authAck", "ok": true, "canWrite": true,
                                         "reqId": v["reqId"]});
                        if ws.send(Message::Text(ack.to_string().into())).await.is_err() {
                            return;
                        }
                        server.ws_joins.fetch_add(1, Ordering::SeqCst);
                        let sv = server.server_doc().transact().state_vector().encode_v1();
                        let mut frame = vec![0x01];
                        frame.extend_from_slice(&sv);
                        if ws.send(Message::Binary(frame.into())).await.is_err() {
                            return;
                        }
                    }
                    Some("ping") => {
                        let _ = ws.send(Message::Text(json!({"type": "pong"}).to_string().into())).await;
                    }
                    _ => {}
                }
            }
            Message::Binary(bytes) if !bytes.is_empty() => {
                let payload = &bytes[1..];
                if bytes[0] == 0x01 {
                    let sv = StateVector::decode_v1(payload).unwrap_or_default();
                    let diff = server.server_doc().transact().encode_state_as_update_v1(&sv);
                    let mut frame = vec![0x02];
                    frame.extend_from_slice(&diff);
                    if ws.send(Message::Binary(frame.into())).await.is_err() {
                        return;
                    }
                } else if bytes[0] == 0x02 {
                    // Store only updates that add content, as the room does:
                    // it persists on the doc's update event, which an update
                    // with nothing new does not fire.
                    let doc = server.server_doc();
                    let before = doc.transact().encode_state_as_update_v1(&StateVector::default());
                    let Ok(update) = Update::decode_v1(payload) else { continue };
                    let _ = doc.transact_mut().apply_update(update);
                    let after = doc.transact().encode_state_as_update_v1(&StateVector::default());
                    if before == after {
                        continue;
                    }
                    if server.drop_next_ws_edit.swap(false, Ordering::SeqCst) {
                        server
                            .append_log
                            .lock()
                            .unwrap()
                            .push("live update dropped before it was stored".into());
                        return; // drops the socket
                    }
                    server
                        .append_log
                        .lock()
                        .unwrap()
                        .push("live update stored".into());
                    server.add_row(&client_id, payload.to_vec());
                }
            }
            Message::Close(_) => return,
            _ => {}
        }
    }
}

async fn serve(listener: TcpListener, server: Arc<MockServer>) {
    loop {
        let Ok((mut sock, _)) = listener.accept().await else { return };
        let server = Arc::clone(&server);
        tokio::spawn(async move {
            // A live-connection upgrade for a prefix that allows it goes to
            // the room. Peek, so the WebSocket handshake can read the request.
            let mut peek = [0u8; 512];
            if let Ok(n) = sock.peek(&mut peek).await {
                let line = String::from_utf8_lossy(&peek[..n]).to_string();
                let path = line.split_whitespace().nth(1).unwrap_or_default().to_string();
                let prefix = path.trim_start_matches('/').split('/').next().unwrap_or_default();
                if line.starts_with("GET ")
                    && path.contains("/api/yjs/")
                    && server.ws_prefixes.lock().unwrap().contains(prefix)
                {
                    serve_room(sock, server).await;
                    return;
                }
            }
            let mut buf = Vec::new();
            let mut chunk = [0u8; 8192];
            let header_end = loop {
                let n = match sock.read(&mut chunk).await {
                    Ok(0) | Err(_) => return,
                    Ok(n) => n,
                };
                buf.extend_from_slice(&chunk[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };
            let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
            let mut lines = head.lines();
            let request_line = lines.next().unwrap_or_default().to_string();
            let content_length: usize = lines
                .filter_map(|l| l.split_once(':'))
                .find(|(k, _)| k.trim().eq_ignore_ascii_case("content-length"))
                .and_then(|(_, v)| v.trim().parse().ok())
                .unwrap_or(0);
            while buf.len() < header_end + content_length {
                let n = match sock.read(&mut chunk).await {
                    Ok(0) | Err(_) => return,
                    Ok(n) => n,
                };
                buf.extend_from_slice(&chunk[..n]);
            }
            let body = &buf[header_end..header_end + content_length];

            let mut parts = request_line.split_whitespace();
            let method = parts.next().unwrap_or_default();
            let url_path = parts.next().unwrap_or_default();
            // `/daemon/api/query` -> prefix `daemon`.
            let prefix = url_path.trim_start_matches('/').split('/').next().unwrap_or_default();

            let (status, payload) = if method != "POST" {
                // WebSocket upgrades (`/api/sync`, `/api/yjs/...`) are refused,
                // so every engine uses the HTTP path.
                (404, "not found".to_string())
            } else {
                let req: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
                let fn_path = req["path"].as_str().unwrap_or_default();
                let args = req["args"][0].clone();
                match server.handle(prefix, fn_path, &args) {
                    Ok(v) => (200, json!({"status": "success", "value": v}).to_string()),
                    Err((code, msg)) => (code, msg),
                }
            };
            let resp = format!(
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                payload.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
        });
    }
}

struct Harness {
    server: Arc<MockServer>,
    port: u16,
    _sync_root: tempfile::TempDir,
    folder: PathBuf,
    /// Stands in for `<state-dir>/docs`.
    docs_dir: tempfile::TempDir,
}

impl Harness {
    /// A server holding one project with one state, `home`, whose code
    /// contains `SERVER_TEXT`, written by another client ("browser").
    async fn new() -> Self {
        let server = Arc::new(MockServer::default());

        let seed_dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(seed_dir.path().join("states")).unwrap();
        std::fs::write(seed_dir.path().join("states/home.jsx"), state_code(SERVER_TEXT)).unwrap();
        let seed_doc = new_doc();
        adopt_orphans_from_disk(&seed_doc, seed_dir.path()).unwrap();
        let bytes = seed_doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        server.add_row("browser", bytes);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(serve(listener, Arc::clone(&server)));

        let sync_root = tempfile::tempdir().unwrap();
        let folder = sync_root.path().join("ws").join("proj");
        let docs_dir = tempfile::tempdir().unwrap();
        Harness { server, port, _sync_root: sync_root, folder, docs_dir }
    }

    fn client(&self, prefix: &str) -> ConvexHttpClient {
        ConvexHttpClient::new(format!("http://127.0.0.1:{}/{prefix}", self.port))
    }

    async fn start_engine(&self, prefix: &str, session_id: &str) -> Arc<SyncEngine> {
        self.start_engine_saving_to(prefix, session_id, self.docs_dir.path().to_path_buf()).await
    }

    /// Start an engine that saves its document to `docs_dir`.
    async fn start_engine_saving_to(
        &self,
        prefix: &str,
        session_id: &str,
        docs_dir: PathBuf,
    ) -> Arc<SyncEngine> {
        SyncEngine::start(
            PROJECT_ID.to_string(),
            self.folder.clone(),
            self.client(prefix),
            session_id.to_string(),
            Some(docs_dir),
        )
        .await
        .unwrap()
    }

    fn home_path(&self) -> PathBuf {
        self.folder.join("states").join("home.jsx")
    }

    fn status_md(&self) -> String {
        std::fs::read_to_string(self.folder.join("_status.md")).unwrap_or_default()
    }

    // --- The checks ---------------------------------------------------------

    fn disk_has(&self, marker: &str) -> bool {
        std::fs::read_to_string(self.home_path()).unwrap_or_default().contains(marker)
    }

    fn server_has(&self, marker: &str) -> bool {
        self.server.server_state_code().contains(marker)
    }

    /// Any copy of `home` the serializer moved to `_trash/states/` before
    /// overwriting it.
    fn trash_has(&self, marker: &str) -> bool {
        trash_files(&self.folder)
            .iter()
            .any(|p| std::fs::read_to_string(p).unwrap_or_default().contains(marker))
    }

    fn report(&self, label: &str) {
        let disk = std::fs::read_to_string(self.home_path()).unwrap_or_default();
        let mtime = file_mtime_ms(&self.home_path());
        let baseline = read_sync_baseline_ms(&self.folder);
        println!("--- {label}");
        println!("  disk home.jsx  : {}", one_line(&disk));
        println!("  file mtime ms  : {mtime}   saved baseline ms: {baseline}   mtime > baseline: {}", mtime > baseline);
        println!("  server home.jsx: {}", one_line(&self.server.server_state_code()));
        println!("  server rows    : {}", self.server.row_count());
        for p in trash_files(&self.folder) {
            println!(
                "  trash          : {} = {}",
                p.file_name().unwrap().to_string_lossy(),
                one_line(&std::fs::read_to_string(&p).unwrap_or_default())
            );
        }
    }

    fn print_append_log(&self) {
        for line in self.server.append_log.lock().unwrap().iter() {
            println!("  {line}");
        }
    }

    /// Fail unless the edit is on disk and on the server. Prints the state
    /// first, so a failure shows where the edit went.
    fn assert_edit_kept(&self, label: &str) {
        self.report(label);
        self.print_append_log();
        assert!(
            self.disk_has(USER_EDIT),
            "{label}: the edit is no longer on disk (in _trash: {})",
            self.trash_has(USER_EDIT)
        );
        assert!(self.server_has(USER_EDIT), "{label}: the edit did not reach the server");
    }
}

fn trash_files(folder: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(folder.join("_trash").join("states"))
        .map(|rd| rd.flatten().map(|e| e.path()).collect())
        .unwrap_or_default()
}

fn file_mtime_ms(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Wait until `cond` holds, checking every 100 ms, up to `max`.
async fn wait_for(max: Duration, mut cond: impl FnMut() -> bool) -> bool {
    let deadline = tokio::time::Instant::now() + max;
    while tokio::time::Instant::now() < deadline {
        if cond() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    cond()
}

/// Start the daemon with its appends refused, make the user's edit, and let
/// the daemon read it. Returns the daemon engine.
async fn daemon_reads_edit_but_cannot_send(h: &Harness, session: &str) -> Arc<SyncEngine> {
    let docs_dir = h.docs_dir.path().to_path_buf();
    daemon_reads_edit_but_cannot_send_saving_to(h, session, docs_dir).await
}

/// Same as `daemon_reads_edit_but_cannot_send`, with the daemon saving its
/// document to `docs_dir`.
async fn daemon_reads_edit_but_cannot_send_saving_to(
    h: &Harness,
    session: &str,
    docs_dir: PathBuf,
) -> Arc<SyncEngine> {
    h.server.block("daemon");
    let daemon = h.start_engine_saving_to("daemon", session, docs_dir).await;
    assert!(
        wait_for(Duration::from_secs(5), || h.disk_has(SERVER_TEXT)).await,
        "setup: the daemon did not write the server copy to disk"
    );
    h.report("after daemon start");

    // Let the clock move past the daemon's last write, then edit.
    tokio::time::sleep(Duration::from_millis(50)).await;
    std::fs::write(h.home_path(), state_code(USER_EDIT)).unwrap();
    let edit_mtime = file_mtime_ms(&h.home_path());

    // The file watcher would now read the file. Same function call.
    daemon.rescan_disk();
    // Wait for the failed append and the disk loop's rewrite.
    let stuck = wait_for(Duration::from_secs(5), || daemon.flush_failures() > 0).await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    println!("  user edit written at mtime {edit_mtime}");
    h.report("after the daemon read the edit (appends refused)");
    assert!(stuck, "setup: the daemon's append was expected to fail");
    assert!(h.disk_has(USER_EDIT), "setup: the edit should still be on disk here");
    assert!(!h.server_has(USER_EDIT), "setup: the server should not have the edit yet");
    daemon
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/// The checks report a loss when the text is absent, and find it when present.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn checks_can_fail() {
    let h = Harness::new().await;
    // Nothing synced yet: no folder, so every check must report "absent".
    assert!(!h.disk_has(SERVER_TEXT));
    assert!(!h.trash_has(SERVER_TEXT));
    // The server holds SERVER_TEXT, never NEVER_WRITTEN.
    assert!(h.server_has(SERVER_TEXT));
    assert!(!h.server_has(NEVER_WRITTEN));

    // Healthy sync: an edit read by the daemon reaches the server, so the
    // checks can also report "present" for an edit.
    let daemon = h.start_engine("daemon", "sess-control").await;
    assert!(wait_for(Duration::from_secs(5), || h.disk_has(SERVER_TEXT)).await);
    assert!(!h.disk_has(NEVER_WRITTEN));
    tokio::time::sleep(Duration::from_millis(50)).await;
    std::fs::write(h.home_path(), state_code(USER_EDIT)).unwrap();
    daemon.rescan_disk();
    assert!(wait_for(Duration::from_secs(5), || h.server_has(USER_EDIT)).await);
    assert!(h.disk_has(USER_EDIT));
    assert!(!h.server_has(NEVER_WRITTEN));
    daemon.stop().await;
    h.report("control: healthy sync");
}

/// The sync process reads the edit, cannot send it, and is killed. Sync
/// restarts with the server reachable. The edit must survive on disk and
/// reach the server.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_after_kill_before_send() {
    let h = Harness::new().await;
    let session = "sess-2";
    let daemon = daemon_reads_edit_but_cannot_send(&h, session).await;

    // Kill: stop the loops; its appends stay refused for ever, so anything
    // left in its memory never reaches the server.
    daemon.stop().await;

    let server_sv = h.server.server_doc().transact().state_vector();
    let rows_before = h.server.row_count();
    let restarted = h.start_engine("restart", session).await;
    // The restarted engine reconciles and sends within about 1 second.
    wait_for(Duration::from_secs(5), || h.server_has(USER_EDIT)).await;
    restarted.stop().await;
    h.assert_edit_kept("after restart");

    // The restart sends only what the server lacked: no row it added starts
    // below the server's state vector for any client.
    let rows = h.server.rows.lock().unwrap();
    assert!(rows.len() > rows_before);
    for row in &rows[rows_before..] {
        let lower = Update::decode_v1(&row.bytes).unwrap().state_vector_lower();
        for (client, clock) in lower.iter() {
            assert!(
                *clock >= server_sv.get(client),
                "the restart resent content the server already had (client {client}, \
                 clock {clock} < {})",
                server_sv.get(client)
            );
        }
    }
}

/// The sync process cannot save its document (the docs directory cannot be
/// created, as when the disk is full or permissions are wrong). It reads the
/// edit, cannot send it, and is killed. The edit must survive on disk and
/// reach the server after a restart.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_after_kill_when_the_document_cannot_be_saved() {
    let h = Harness::new().await;
    let session = "sess-7";
    // A file where the docs directory should be, so every save fails.
    let blocked = h.docs_dir.path().join("blocked");
    std::fs::write(&blocked, b"not a directory").unwrap();
    let docs_dir = blocked.join("docs");

    let daemon = daemon_reads_edit_but_cannot_send_saving_to(&h, session, docs_dir.clone()).await;
    daemon.stop().await;

    let restarted = h.start_engine_saving_to("restart", session, docs_dir).await;
    wait_for(Duration::from_secs(5), || h.server_has(USER_EDIT)).await;
    restarted.stop().await;
    h.assert_edit_kept("after restart with no saved document");
}

/// The edit is made while sync is stopped, so nothing has read it. A restart
/// keeps it (the startup reconcile, issue #189).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_after_edit_made_while_stopped() {
    let h = Harness::new().await;
    let session = "sess-3";
    let first = h.start_engine("daemon", session).await;
    assert!(wait_for(Duration::from_secs(5), || h.disk_has(SERVER_TEXT)).await);
    tokio::time::sleep(Duration::from_millis(600)).await;
    first.stop().await;

    tokio::time::sleep(Duration::from_millis(50)).await;
    std::fs::write(h.home_path(), state_code(USER_EDIT)).unwrap();

    let restarted = h.start_engine("restart", session).await;
    wait_for(Duration::from_secs(5), || h.server_has(USER_EDIT)).await;
    restarted.stop().await;
    h.assert_edit_kept("after restart");
}

/// The server's log is reset (for example by a framework rebase) while an
/// edit is unsent. The saved document comes from the old log, so the restart
/// must not merge it: the old content stays off the server. The saved
/// document is moved aside, the local copy goes to `_trash/`, and
/// `_status.md` says where.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_after_log_reset_does_not_merge_the_old_document() {
    let h = Harness::new().await;
    let session = "sess-4";
    let daemon = daemon_reads_edit_but_cannot_send(&h, session).await;
    daemon.stop().await;
    assert!(
        saved_doc::load(h.docs_dir.path(), PROJECT_ID).unwrap().is_some(),
        "the daemon should have saved its document"
    );

    // Reset: one new row from a different lineage, with new text.
    let seed_dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(seed_dir.path().join("states")).unwrap();
    std::fs::write(seed_dir.path().join("states/home.jsx"), state_code("RESET_V2")).unwrap();
    let seed_doc = new_doc();
    adopt_orphans_from_disk(&seed_doc, seed_dir.path()).unwrap();
    h.server
        .reset_log(seed_doc.transact().encode_state_as_update_v1(&StateVector::default()));

    let restarted = h.start_engine("restart", session).await;
    let told = wait_for(Duration::from_secs(10), || {
        h.status_md().contains("was replaced by the version on the server")
    })
    .await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    restarted.stop().await;
    h.report("after restart on a reset log");
    h.print_append_log();

    assert!(!h.server_has(USER_EDIT), "content from before the reset reached the server");
    assert!(h.server_has("RESET_V2"));
    assert!(h.disk_has("RESET_V2"));
    assert!(h.trash_has(USER_EDIT), "the local copy should be in _trash");
    assert!(
        saved_doc::set_aside_path_for(h.docs_dir.path(), PROJECT_ID).exists(),
        "the old saved document should be kept aside"
    );
    let status = h.status_md();
    assert!(told, "_status.md did not mention the replaced file:\n{status}");
    assert!(status.contains("Your copy of `states/home.jsx` was replaced by the version on the server."));
    assert!(status.contains("Your copy is in `_trash/states/home-"));
}

/// A restart with nothing unsent sends nothing: the saved document matches
/// the server, so the merge adds nothing and no append is made.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_with_nothing_unsent_sends_nothing() {
    let h = Harness::new().await;
    let session = "sess-5";
    let first = h.start_engine("daemon", session).await;
    assert!(wait_for(Duration::from_secs(5), || h.disk_has(SERVER_TEXT)).await);
    tokio::time::sleep(Duration::from_millis(50)).await;
    std::fs::write(h.home_path(), state_code(USER_EDIT)).unwrap();
    first.rescan_disk();
    assert!(wait_for(Duration::from_secs(5), || h.server_has(USER_EDIT)).await);
    tokio::time::sleep(Duration::from_millis(600)).await;
    first.stop().await;
    assert!(saved_doc::load(h.docs_dir.path(), PROJECT_ID).unwrap().is_some());

    let rows = h.server.row_count();
    let appends = h.server.append_count();
    let restarted = h.start_engine("restart", session).await;
    // Longer than the flush debounce and the first flush-retry tick.
    tokio::time::sleep(Duration::from_millis(2_500)).await;
    restarted.stop().await;
    h.report("after a clean restart");
    h.print_append_log();
    assert_eq!(h.server.append_count(), appends, "the restart sent something");
    assert_eq!(h.server.row_count(), rows);
    assert!(h.disk_has(USER_EDIT));
    assert!(!h.status_md().contains("was replaced"));
}

/// The live connection drops after sync sends an edit and before the server
/// stores it. Sync has already taken the edit off its queue, so only the
/// reconnect handshake can deliver it: the server sends its state vector and
/// sync replies with what the server lacks. Appends over HTTP are refused,
/// so the edit can only arrive that way.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconnect_resends_an_edit_the_server_dropped() {
    let h = Harness::new().await;
    h.server.ws_prefixes.lock().unwrap().insert("daemon".into());
    h.server.block("daemon");
    let daemon = h.start_engine("daemon", "sess-6").await;
    assert!(wait_for(Duration::from_secs(5), || h.disk_has(SERVER_TEXT)).await);
    assert!(
        wait_for(Duration::from_secs(5), || h.server.ws_joins.load(Ordering::SeqCst) >= 1).await,
        "setup: the live connection did not open"
    );
    tokio::time::sleep(Duration::from_millis(300)).await;

    h.server.drop_next_ws_edit.store(true, Ordering::SeqCst);
    std::fs::write(h.home_path(), state_code(USER_EDIT)).unwrap();
    daemon.rescan_disk();
    assert!(
        wait_for(Duration::from_secs(5), || !h.server.drop_next_ws_edit.load(Ordering::SeqCst)).await,
        "setup: the edit was not sent over the live connection"
    );
    assert!(!h.server_has(USER_EDIT), "setup: the dropped edit should not be stored");

    let delivered = wait_for(Duration::from_secs(10), || h.server_has(USER_EDIT)).await;
    let joins = h.server.ws_joins.load(Ordering::SeqCst);
    daemon.stop().await;
    h.report("after the reconnect");
    h.print_append_log();
    assert!(joins >= 2, "sync did not reconnect");
    assert!(delivered, "the reconnect did not send the dropped edit");
    assert!(
        h.server.append_log.lock().unwrap().iter().all(|l| !l.contains("accepted")),
        "the edit should arrive over the live connection, not an HTTP append"
    );
}
