//! Commands that document their exit codes use 1 for "found a problem", such
//! as a state with an error or a failed build. A sign-in or network failure
//! must not look like that, so it exits 2. These tests run the real binary
//! with `HOME` set to an empty folder, so they read nothing from this machine.

use std::path::Path;
use std::process::{Command, Output};

/// Run `statecraft` with `home` as `HOME`.
fn run(home: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_statecraft"))
        .args(args)
        .env("HOME", home)
        .env("STATECRAFT_HOME", home)
        .env_remove("STATECRAFT_TOKEN")
        .env_remove("STATECRAFT_SERVER")
        .env_remove("STATECRAFT_BACKEND_URL")
        .env_remove("VITE_BACKEND_URL")
        .output()
        .expect("run statecraft")
}

/// A home that holds a session for a server that does not answer.
fn home_with_dead_server() -> tempfile::TempDir {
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
        serde_json::json!({ "deploymentUrl": server, "token": "test", "refreshToken": null })
            .to_string(),
    )
    .unwrap();
    home
}

const COMMANDS: &[&[&str]] = &[
    &["project", "errors", "acme/checkout"],
    &["project", "errors", "acme/checkout", "--json"],
    &["project", "check", "acme/checkout"],
    &["project", "check", "acme/checkout", "--json"],
    &["design-system", "status", "acme/buttons"],
    &["design-system", "status", "acme/buttons", "--json"],
];

fn assert_exit_2(out: &Output, args: &[&str], what: &str) {
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(
        out.status.code(),
        Some(2),
        "`statecraft {}` {what} should exit 2.\nstdout: {stdout}\nstderr: {stderr}",
        args.join(" "),
    );
}

/// `project errors --json` and `project check --json` print 1 record that
/// says the command could not run.
fn assert_unavailable_record(out: &Output, args: &[&str]) {
    if args[0] != "project" || !args.contains(&"--json") {
        return;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let record: serde_json::Value = serde_json::from_str(stdout.trim())
        .unwrap_or_else(|e| panic!("`{}` stdout is not 1 JSON record ({e}): {stdout}", args.join(" ")));
    assert_eq!(record["outcome"], "unavailable", "{record}");
    assert!(record["reason"].as_str().is_some_and(|r| !r.is_empty()), "{record}");
}

#[test]
fn signed_out_exits_2_not_1() {
    let home = tempfile::tempdir().unwrap();
    for args in COMMANDS {
        let out = run(home.path(), args);
        assert_exit_2(&out, args, "when signed out");
        let stderr = String::from_utf8_lossy(&out.stderr);
        let said = format!("{}{stderr}", String::from_utf8_lossy(&out.stdout));
        assert!(said.contains("statecraft login"), "the output should say what to do: {said}");
        assert_unavailable_record(&out, args);
    }
}

#[test]
fn unreachable_server_exits_2_not_1_or_3() {
    let home = home_with_dead_server();
    for args in COMMANDS {
        let out = run(home.path(), args);
        assert_exit_2(&out, args, "when the server cannot be reached");
        assert_unavailable_record(&out, args);
    }
}
