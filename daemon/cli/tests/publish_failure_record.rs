//! `statecraft design-system publish` writes 1 JSON failure record to stdout
//! and to `--status-file` whenever it fails, including the checks it runs
//! before the build. The publish GitHub Action and the PR review action read
//! the status file, and the design-system import worker reads stdout. It runs
//! the real binary with `HOME` set to an empty folder, so it reads no settings
//! or sign-in from this machine.

use std::path::Path;
use std::process::Command;

use serde_json::Value;

/// Run a real publish of `manifest` with `extra` arguments, and return the
/// exit code, the last line of stdout and the status file.
fn publish(home: &Path, manifest: &str, extra: &[&str]) -> (Option<i32>, Value, Value) {
    let manifest_path = home.join("statecraft.yaml");
    std::fs::write(&manifest_path, manifest).unwrap();
    std::fs::write(home.join("x.ts"), "export const Button = () => null;\n").unwrap();
    let status_path = home.join("status.json");
    let out = Command::new(env!("CARGO_BIN_EXE_statecraft"))
        .args(["design-system", "publish", "--manifest"])
        .arg(&manifest_path)
        .arg("--status-file")
        .arg(&status_path)
        .args(extra)
        .env("HOME", home)
        .env("STATECRAFT_HOME", home)
        .env_remove("STATECRAFT_TOKEN")
        .env_remove("STATECRAFT_SERVER")
        .env_remove("VITE_BACKEND_URL")
        .output()
        .expect("run statecraft");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    let last = stdout
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
        .unwrap_or_else(|| panic!("no JSON on stdout. stdout: {stdout} stderr: {stderr}"));
    let printed: Value = serde_json::from_str(last).unwrap();
    let written = std::fs::read_to_string(&status_path)
        .unwrap_or_else(|e| panic!("no status file ({e}). stderr: {stderr}"));
    let written: Value = serde_json::from_str(written.trim()).unwrap();
    (out.status.code(), printed, written)
}

fn assert_failure(code: Option<i32>, printed: &Value, written: &Value, title: &str, detail_has: &str) {
    assert_eq!(code, Some(1), "{printed}");
    assert_eq!(printed, written, "stdout and the status file must match");
    assert_eq!(printed["status"], "failed", "{printed}");
    assert_eq!(printed["mode"], "real", "{printed}");
    assert_eq!(printed["error"]["title"], title, "{printed}");
    let detail = printed["error"]["detail"].as_str().unwrap_or_default();
    assert!(detail.contains(detail_has), "{printed}");
}

const WITH_SLUG: &str = "name: Acme UI\nslug: acme-ui\nbuild:\n  framework: react\n  entry: x.ts\n";
const WITHOUT_SLUG: &str = "name: Acme UI\nbuild:\n  framework: react\n  entry: x.ts\n";

#[test]
fn a_publish_with_no_token_writes_a_failure_record() {
    let home = tempfile::tempdir().unwrap();
    let (code, printed, written) = publish(home.path(), WITH_SLUG, &[]);
    assert_failure(code, &printed, &written, "No workspace token", "STATECRAFT_TOKEN");
    assert_eq!(printed["designSystem"], "acme-ui", "{printed}");
}

#[test]
fn a_publish_with_no_slug_writes_a_failure_record() {
    let home = tempfile::tempdir().unwrap();
    let (code, printed, written) = publish(home.path(), WITHOUT_SLUG, &["--token", "sct_test"]);
    assert_failure(code, &printed, &written, "No design system name", "`--slug`");
}

#[test]
fn a_publish_to_a_server_that_cannot_be_found_writes_a_failure_record() {
    // Nothing listens on this port, so the server lookup fails.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    drop(listener);
    let server = format!("http://{addr}");
    let home = tempfile::tempdir().unwrap();
    let (code, printed, written) =
        publish(home.path(), WITH_SLUG, &["--token", "sct_test", "--server", &server]);
    assert_failure(code, &printed, &written, "Cannot find the Statecraft server", "");
    assert!(printed["error"]["suggestion"].as_str().unwrap_or_default().contains("--server"), "{printed}");
}
