//! `statecraft component edit` checks that it can use the sync folder before
//! it creates a pending edit. When the sync folder is missing, for example on
//! a drive that is not connected, it fails and creates nothing, every time.
//! It runs the real binary with `HOME` set to an empty folder, against a small
//! stand-in server in this test that counts the edits it is asked to create.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};

/// Answer the Backend HTTP calls `component edit` makes. Counts calls to
/// `componentImports:createLocalEdit`.
fn start_server(created: Arc<AtomicUsize>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut length = 0usize;
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    break;
                }
                let line = line.trim_end();
                if line.is_empty() {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("content-length") {
                        length = value.trim().parse().unwrap_or(0);
                    }
                }
            }
            let mut body = vec![0u8; length];
            let _ = reader.read_exact(&mut body);
            let request: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let value = match request["path"].as_str().unwrap_or_default() {
                "workspaces:list" => json!([{ "_id": "ws1", "name": "Acme", "slug": "acme", "role": "owner" }]),
                "designSystems:listForWorkspace" => json!([{
                    "_id": "ds1", "workspaceId": "ws1", "name": "UI", "slug": "ui", "yaml": "", "updatedAt": 1,
                }]),
                "sync:serverInfo" => json!({ "serverId": "server1" }),
                "componentImports:createLocalEdit" => {
                    let before = created.fetch_add(1, Ordering::SeqCst);
                    json!({ "alreadyEditing": before > 0, "projectId": "p1", "slug": "button-edit" })
                }
                _ => Value::Null,
            };
            let reply = if value.is_null() {
                json!({ "status": "error", "errorMessage": "not in this test" })
            } else {
                json!({ "status": "success", "value": value })
            }
            .to_string();
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{reply}",
                reply.len()
            );
        }
    });
    format!("http://{addr}")
}

#[test]
fn a_missing_sync_folder_stops_component_edit_before_it_creates_anything() {
    let created = Arc::new(AtomicUsize::new(0));
    let server = start_server(created.clone());

    let home = tempfile::tempdir().unwrap();
    let state = home.path().join(".statecraft");
    std::fs::create_dir_all(&state).unwrap();
    // The sync folder is on a drive that is not connected.
    let sync_folder = home.path().join("missing-drive").join("Statecraft");
    std::fs::write(
        state.join("settings.json"),
        json!({
            "folder": sync_folder,
            "deployment": { "backendUrl": server, "siteUrl": server, "canvasUrl": server, "local": true },
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        state.join("cli-auth.json"),
        json!({ "deploymentUrl": server, "token": "test", "refreshToken": null }).to_string(),
    )
    .unwrap();
    let repo = home.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).unwrap();
    std::fs::write(repo.join("src/Button.tsx"), "export const Button = () => null;\n").unwrap();
    let git = Command::new("git").args(["init", "-q"]).current_dir(&repo).status().expect("run git");
    assert!(git.success());

    for run in 1..=2 {
        let out = Command::new(env!("CARGO_BIN_EXE_statecraft"))
            .args(["component", "edit", "acme/ui", "Button", "--source", "src/Button.tsx", "--repo"])
            .arg(&repo)
            .env("HOME", home.path())
            .env("STATECRAFT_HOME", home.path())
            .env_remove("STATECRAFT_TOKEN")
            .env_remove("STATECRAFT_SERVER")
            .env_remove("VITE_BACKEND_URL")
            .output()
            .expect("run statecraft");
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(!out.status.success(), "run {run} must fail. stdout: {stdout} stderr: {stderr}");
        assert_eq!(
            created.load(Ordering::SeqCst),
            0,
            "run {run} created a pending edit. stdout: {stdout} stderr: {stderr}"
        );
        assert!(
            stderr.contains(&sync_folder.display().to_string()),
            "run {run} must name the sync folder. stderr: {stderr}"
        );
        assert!(
            stderr.contains("statecraft config set sync-folder"),
            "run {run} must say what to do next. stderr: {stderr}"
        );
    }
}
