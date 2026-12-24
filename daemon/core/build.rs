use std::path::PathBuf;
use std::process::Command;

const EMBEDDED_BUNDLES: &[&str] = &[
    "src/build_driver_embedded/build_driver.mjs",
    "src/bundle_load_check_embedded/bundle_load_check.mjs",
    "src/render_check_embedded/render_check.mjs",
    "src/state_validator_embedded/state_validator.mjs",
    "src/validator_embedded/validator.mjs",
];

fn main() {
    let manifest_dir = PathBuf::from(
        std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR must be set"),
    );

    for rel in EMBEDDED_BUNDLES {
        println!("cargo:rerun-if-changed={rel}");
    }
    println!("cargo:rerun-if-env-changed=STATECRAFT_SKIP_EMBEDDED_BUILD");

    let missing: Vec<&str> = EMBEDDED_BUNDLES
        .iter()
        .copied()
        .filter(|rel| !manifest_dir.join(rel).is_file())
        .collect();

    if missing.is_empty() {
        return;
    }

    let skip = std::env::var("STATECRAFT_SKIP_EMBEDDED_BUILD")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);

    let repo_root = manifest_dir.join("../..");
    if !skip && repo_root.join("package.json").is_file() && repo_root.join("node_modules").is_dir() {
        let npm = if cfg!(windows) { "npm.cmd" } else { "npm" };
        let status = Command::new(npm)
            .args(["run", "build:embedded"])
            .current_dir(&repo_root)
            .status();

        match status {
            Ok(s) if s.success() => return,
            Ok(s) => panic!(
                "Failed to build embedded JS bundles via `npm run build:embedded` (exit {}). \
                 Run `npm ci && npm --prefix services/journey-worker ci && npm run build:embedded` \
                 from the repository root.",
                s
            ),
            Err(err) => panic!(
                "Could not invoke `{npm} run build:embedded` ({err}). \
                 Run `npm run build:embedded` from the repository root before building Rust."
            ),
        }
    }

    panic!(
        "Missing embedded JS bundle(s): {}. \
         Run `npm ci && npm --prefix services/journey-worker ci && npm run build:embedded` \
         from the repository root before building `statecraft-sync-core`.",
        missing.join(", ")
    );
}
