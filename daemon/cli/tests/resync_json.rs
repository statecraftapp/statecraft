//! `statecraft project resync --json` prints only 1 JSON record on stdout,
//! including when it fails. Log lines go to stderr. It runs the real binary
//! with `HOME` set to an empty folder that holds a session for a server that
//! does not answer, so it reads nothing from this machine.

use std::process::Command;

use serde_json::Value;

#[test]
fn a_failed_resync_prints_only_a_json_record_on_stdout() {
    // Nothing listens on this port, so every request fails.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let server = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);

    let home = tempfile::tempdir().unwrap();
    let state = home.path().join(".statecraft");
    std::fs::create_dir_all(&state).unwrap();
    std::fs::write(
        state.join("settings.json"),
        serde_json::json!({
            "deployment": {
                "backendUrl": server,
                "siteUrl": server,
                "canvasUrl": server,
                "local": true,
            }
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        state.join("cli-auth.json"),
        serde_json::json!({ "deploymentUrl": server, "token": "test", "refreshToken": null }).to_string(),
    )
    .unwrap();

    let out = Command::new(env!("CARGO_BIN_EXE_statecraft"))
        .args(["project", "resync", "acme/checkout", "--json"])
        .env("HOME", home.path())
        .env("STATECRAFT_HOME", home.path())
        // Debug logging makes the HTTP client write log lines.
        .env("RUST_LOG", "debug")
        .env_remove("STATECRAFT_TOKEN")
        .env_remove("STATECRAFT_SERVER")
        .env_remove("VITE_BACKEND_URL")
        .output()
        .expect("run statecraft");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);

    assert_eq!(out.status.code(), Some(1), "stdout: {stdout} stderr: {stderr}");
    let record: Value = serde_json::from_str(stdout.trim())
        .unwrap_or_else(|e| panic!("stdout is not 1 JSON record ({e}). stdout: {stdout} stderr: {stderr}"));
    assert_eq!(record["outcome"], "failed", "{record}");
    assert_eq!(record["project"], "acme/checkout", "{record}");
    assert!(record["reason"].as_str().is_some_and(|r| !r.is_empty()), "{record}");
    assert!(stderr.contains("DEBUG"), "log lines must go to stderr. stderr: {stderr}");
}
