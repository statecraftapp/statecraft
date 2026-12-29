//! `project trash`, `project restore` and `project import` against a small
//! stand-in server in this test. Each test runs the real binary with `HOME`
//! set to an empty folder, so it reads nothing from this machine.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Command, Output};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

/// What the stand-in server was asked to do.
#[derive(Default)]
struct Calls {
    /// The `projectIds` of each `trash:restore` call.
    restored: Vec<Value>,
    /// The `workspaceId` of each `projects:create` call.
    created_in: Vec<String>,
}

/// 1 workspace, `acme`. Its Trash holds a project and a component edit.
fn start_server(local_mode: bool, calls: Arc<Mutex<Calls>>) -> String {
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
            let args = &request["args"];
            let args = if args.is_array() { &args[0] } else { args };
            let reply = match request["path"].as_str().unwrap_or_default() {
                "signInOptions:get" => Ok(json!({ "localSingleUser": local_mode })),
                "workspaces:list" => {
                    Ok(json!([{ "_id": "ws1", "name": "Acme", "slug": "acme", "role": "owner" }]))
                }
                "designSystems:listForWorkspace" => Ok(json!([{
                    "_id": "ds1", "workspaceId": "ws1", "name": "Buttons", "slug": "buttons",
                    "yaml": "", "updatedAt": 1, "framework": "react",
                }])),
                "trash:list" => Ok(json!([
                    {
                        "_id": "k17checkout", "workspaceId": "ws1", "name": "Checkout",
                        "trashedAt": 1_700_000_000_000.0_f64, "trashedFrom": "cli",
                        "trashedBy": "Ana", "editsDesignSystem": null,
                    },
                    {
                        "_id": "k17buttonedit", "workspaceId": "ws1", "name": "Button",
                        "trashedAt": 1_700_000_000_000.0_f64, "trashedFrom": "app",
                        "trashedBy": null, "editsDesignSystem": "ds1",
                    },
                ])),
                "trash:restore" => {
                    let ids = args["projectIds"].clone();
                    calls.lock().unwrap().restored.push(ids.clone());
                    let known = ["k17checkout", "k17buttonedit"];
                    match ids[0].as_str() {
                        Some(id) if known.contains(&id) => {
                            Ok(json!({ "restored": 1, "gone": 0, "blocked": [] }))
                        }
                        // What the real server says for a value that is not an ID.
                        other => Err(format!(
                            "ArgumentValidationError: Value {:?} is not a valid ID for table \"projects\"",
                            other.unwrap_or_default()
                        )),
                    }
                }
                "projects:create" => {
                    let ws = args["workspaceId"].as_str().unwrap_or_default().to_string();
                    calls.lock().unwrap().created_in.push(ws);
                    Ok(json!({ "_id": "k17new", "slug": "checkout-2" }))
                }
                _ => Err("not in this test".to_string()),
            };
            let reply = match reply {
                Ok(value) => json!({ "status": "success", "value": value }),
                Err(message) => json!({ "status": "error", "errorMessage": message }),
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

/// A home signed in to `server`.
fn home_for(server: &str) -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    let state = home.path().join(".statecraft");
    std::fs::create_dir_all(&state).unwrap();
    std::fs::write(
        state.join("settings.json"),
        json!({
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
    home
}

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

fn text(out: &Output) -> (String, String) {
    (
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

#[test]
fn restore_takes_a_workspace_and_project_name() {
    let calls = Arc::new(Mutex::new(Calls::default()));
    let server = start_server(true, calls.clone());
    let home = home_for(&server);

    for given in ["acme/checkout", "checkout", "Checkout", "k17checkout"] {
        let out = run(home.path(), &["project", "restore", given]);
        let (stdout, stderr) = text(&out);
        assert!(out.status.success(), "`project restore {given}` failed.\nstdout: {stdout}\nstderr: {stderr}");
        assert_eq!(
            calls.lock().unwrap().restored.pop(),
            Some(json!(["k17checkout"])),
            "`project restore {given}` should restore the trashed project's ID",
        );
    }
}

#[test]
fn restore_of_something_not_in_trash_gives_a_plain_error() {
    let calls = Arc::new(Mutex::new(Calls::default()));
    let server = start_server(true, calls.clone());
    let home = home_for(&server);

    for given in ["acme/nope", "not-an-id"] {
        let out = run(home.path(), &["project", "restore", given]);
        let (stdout, stderr) = text(&out);
        assert!(!out.status.success(), "stdout: {stdout}");
        assert!(
            !stderr.contains("ArgumentValidationError") && !stderr.contains("Backend"),
            "the error should not be a raw server error: {stderr}"
        );
        assert!(stderr.contains("statecraft project trash"), "the error should say what to do: {stderr}");
    }
}

#[test]
fn trash_lists_columns_and_labels_component_edits() {
    let calls = Arc::new(Mutex::new(Calls::default()));
    let server = start_server(true, calls);
    let home = home_for(&server);

    let out = run(home.path(), &["project", "trash"]);
    let (stdout, stderr) = text(&out);
    assert!(out.status.success(), "stdout: {stdout}\nstderr: {stderr}");
    let mut lines = stdout.lines();
    let header = lines.next().unwrap_or_default();
    for column in ["ID", "Workspace", "Name", "Type", "Deleted", "By"] {
        assert!(header.contains(column), "missing column `{column}` in header: {header}");
    }
    let edit = stdout.lines().find(|l| l.contains("k17buttonedit")).unwrap_or_default();
    assert!(edit.contains("Component edit"), "the component edit is not labelled: {edit}");
    let project = stdout.lines().find(|l| l.contains("k17checkout")).unwrap_or_default();
    assert!(project.contains("acme") && project.contains("Checkout"), "{project}");
    assert!(project.contains("Ana"), "{project}");

    let out = run(home.path(), &["project", "trash", "--json"]);
    let (stdout, stderr) = text(&out);
    assert!(out.status.success(), "stdout: {stdout}\nstderr: {stderr}");
    let rows: Value = serde_json::from_str(stdout.trim())
        .unwrap_or_else(|e| panic!("stdout is not JSON ({e}): {stdout}"));
    let rows = rows.as_array().expect("a JSON array");
    assert_eq!(rows.len(), 2, "{stdout}");
    let checkout = rows.iter().find(|r| r["id"] == "k17checkout").expect("the project");
    assert_eq!(checkout["kind"], "project");
    assert_eq!(checkout["workspace"], "acme");
    assert_eq!(checkout["trashedBy"], "Ana");
    assert_eq!(checkout["trashedAt"], 1_700_000_000_000u64);
    let edit = rows.iter().find(|r| r["id"] == "k17buttonedit").expect("the component edit");
    assert_eq!(edit["kind"], "component_edit");
    assert_eq!(edit["designSystem"], "buttons");
}

/// A project folder with 1 state.
fn project_folder(root: &Path) -> std::path::PathBuf {
    let folder = root.join("checkout");
    std::fs::create_dir_all(folder.join("states")).unwrap();
    std::fs::write(folder.join("project.json"), r#"{ "name": "Checkout" }"#).unwrap();
    std::fs::write(folder.join("states/start.jsx"), "export default () => <div />;\n").unwrap();
    folder
}

#[test]
fn import_uses_the_only_workspace_in_local_mode() {
    let calls = Arc::new(Mutex::new(Calls::default()));
    let server = start_server(true, calls.clone());
    let home = home_for(&server);
    let folder = project_folder(home.path());

    let out = run(
        home.path(),
        &["project", "import", folder.to_str().unwrap(), "--design-system", "buttons"],
    );
    let (stdout, stderr) = text(&out);
    assert!(out.status.success(), "stdout: {stdout}\nstderr: {stderr}");
    assert_eq!(calls.lock().unwrap().created_in, ["ws1"]);
    assert!(stderr.contains("Using workspace Acme"), "{stderr}");
}

#[test]
fn import_on_a_team_server_still_needs_a_workspace() {
    let calls = Arc::new(Mutex::new(Calls::default()));
    let server = start_server(false, calls.clone());
    let home = home_for(&server);
    let folder = project_folder(home.path());

    let out = run(
        home.path(),
        &["project", "import", folder.to_str().unwrap(), "--design-system", "buttons"],
    );
    let (stdout, stderr) = text(&out);
    assert!(!out.status.success(), "stdout: {stdout}");
    assert!(stderr.contains("--workspace"), "{stderr}");
    assert!(calls.lock().unwrap().created_in.is_empty());
}
