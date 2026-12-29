//! `design-system stop-building` and `rebuild` with a `workspace/name` must
//! act only in that workspace. Signed out, a workspace slug cannot be checked
//! against the workspace IDs stored on this computer, so the command fails and
//! changes nothing. It runs the real binary with `HOME` set to an empty folder.

use std::process::Command;

fn write_registry(home: &std::path::Path) -> std::path::PathBuf {
    let dir = home.join(".statecraft");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("live-sources.json");
    let repo = home.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let body = serde_json::json!([{
        "workspaceId": "ws_beta_id",
        "slug": "foo",
        "repoRoot": repo,
        "manifestPath": "./statecraft.yaml",
    }]);
    std::fs::write(&path, serde_json::to_vec_pretty(&body).unwrap()).unwrap();
    path
}

fn run(home: &std::path::Path, args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_statecraft"))
        .args(args)
        .env("HOME", home)
        .env("STATECRAFT_HOME", home)
        .env_remove("STATECRAFT_TOKEN")
        .output()
        .expect("run statecraft")
}

#[test]
fn stop_building_with_an_unknown_workspace_changes_nothing() {
    let home = tempfile::tempdir().expect("temp home");
    let registry = write_registry(home.path());
    let before = std::fs::read(&registry).unwrap();

    let out = run(home.path(), &["design-system", "stop-building", "acme/foo"]);
    assert!(!out.status.success(), "must fail: {:?}", out.status);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("Cannot check workspace `acme`"), "{stderr}");
    assert!(stderr.contains("statecraft login"), "{stderr}");
    assert_eq!(std::fs::read(&registry).unwrap(), before, "the entry must stay");

    // The older `--slug` and `--workspace` form follows the same rule.
    let out = run(
        home.path(),
        &["live", "rm", "--slug", "foo", "--workspace", "acme"],
    );
    assert!(!out.status.success(), "must fail: {:?}", out.status);
    assert_eq!(std::fs::read(&registry).unwrap(), before, "the entry must stay");
}

#[test]
fn rebuild_with_an_unknown_workspace_fails() {
    let home = tempfile::tempdir().expect("temp home");
    write_registry(home.path());
    let out = run(home.path(), &["design-system", "rebuild", "acme/foo"]);
    assert!(!out.status.success(), "must fail: {:?}", out.status);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("Cannot check workspace `acme`"), "{stderr}");
    assert!(!stderr.contains("Asked for a rebuild"), "{stderr}");
}

#[test]
fn stop_building_with_the_workspace_id_still_works_signed_out() {
    let home = tempfile::tempdir().expect("temp home");
    let registry = write_registry(home.path());
    let out = run(home.path(), &["design-system", "stop-building", "ws_beta_id/foo"]);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let left: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&registry).unwrap()).unwrap();
    assert_eq!(left, serde_json::json!([]));
}

#[test]
fn status_signed_out_says_it_needs_sign_in() {
    let home = tempfile::tempdir().expect("temp home");
    let out = run(home.path(), &["design-system", "status", "foo"]);
    assert!(!out.status.success(), "must fail: {:?}", out.status);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("needs you to sign in"), "{stderr}");
    assert!(stderr.contains("statecraft login"), "{stderr}");
    assert!(!stderr.contains("rebuilds on this computer"), "{stderr}");
}
