//! `statecraft project resync` prints the recovery steps on stderr and exits
//! non-zero. It runs the real binary with `HOME` set to an empty folder, so it
//! reads no settings or sign-in from this machine.

use std::process::Command;

#[test]
fn project_resync_prints_the_steps_and_exits_non_zero() {
    let home = tempfile::tempdir().expect("temp home");
    let out = Command::new(env!("CARGO_BIN_EXE_statecraft"))
        .args(["project", "resync", "acme/checkout", "--json"])
        .env("HOME", home.path())
        .env_remove("STATECRAFT_TOKEN")
        .output()
        .expect("run statecraft");

    assert!(!out.status.success(), "must exit non-zero: {:?}", out.status);
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stdout.is_empty(), "nothing on stdout, so `--json` callers do not parse it");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("`statecraft sync now`"), "{stderr}");
    assert!(stderr.contains("`_trash/states/`"), "{stderr}");
    assert!(stderr.contains("including across a restart"), "{stderr}");
}
