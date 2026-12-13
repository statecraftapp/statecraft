//! Run the bundle-load check over emitted bundles and print the verdict.
//!
//! Issue #275's calibration harness. It sits beside `scan_bundle_warnings`
//! rather than inside it: that one is a synchronous byte scan, this spawns
//! `node` against the embedded parser bundle.
//!
//! It runs the bundle the daemon ships. Measuring a re-implementation would
//! prove nothing about what users get.
//!
//!     cargo run -p statecraft-sync-core --example scan_bundle_load -- \
//!         ~/vue-batch/batch2/run-1/*/bundle.js \
//!         ~/vue-batch/run-20260905/*/bundle.js
//!
//! `STATECRAFT_DEFINES=a,b` supplies manifest `defines:` keys.
//! `STATECRAFT_FRAMEWORK=vue` checks bare imports against a Vue frame's
//! import map. The default is React.
//!
//! The bar this has to clear, per issue #256's rule: 0 fatal across every
//! bundle that builds and renders today. Six of those 35 report free
//! identifiers and all six work, so a check that fails any of them is refusing
//! working design systems. The only artifact that may come back fatal is a
//! deliberately broken one, such as the Vuetify manifest with its `defines:`
//! block removed.

use std::path::PathBuf;

use statecraft_sync_core::bundle_load_check::{check_bundle, Outcome};
use statecraft_sync_core::importer::bundler::Framework;

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("usage: scan_bundle_load <bundle.js>...");
        std::process::exit(2);
    }
    let defines: Vec<String> = std::env::var("STATECRAFT_DEFINES")
        .ok()
        .map(|v| v.split(',').filter(|s| !s.is_empty()).map(str::to_string).collect())
        .unwrap_or_default();

    let (mut fatal, mut warned, mut clean, mut broken) = (0usize, 0usize, 0usize, 0usize);

    for arg in &args {
        let path = PathBuf::from(arg);
        // Name it after the nearest enclosing directory that isn't scaffolding.
        // A repo build lands in `<repo>/.statecraft-ci-build/<slug>/dist/`, so
        // the parent alone reads "dist" for every one of them.
        let label = path
            .ancestors()
            .skip(1)
            .filter_map(|p| p.file_name())
            .map(|n| n.to_string_lossy().to_string())
            .find(|n| n != "dist" && !n.starts_with(".statecraft"))
            .unwrap_or_else(|| arg.clone());

        let framework = Framework::from_str_or_default(std::env::var("STATECRAFT_FRAMEWORK").ok().as_deref());
        match check_bundle(&path, &defines, &[], framework, None).await {
            Outcome::InfraError { reason } => {
                broken += 1;
                println!("{label:<24} COULD NOT RUN — {reason}");
            }
            Outcome::Ok(r) => {
                let mut fatals: Vec<String> =
                    r.fatal_identifiers.iter().map(|f| format!("{}({})", f.name, f.count)).collect();
                fatals.extend(
                    r.fatal_missing_exports.iter().map(|m| format!("{}.{}", m.module, m.name)),
                );
                fatals.extend(r.fatal_unprovided_imports.iter().map(|u| format!("import:{}", u.module)));
                let mut warns: Vec<String> =
                    r.warn_identifiers.iter().map(|f| format!("{}({})", f.name, f.count)).collect();
                warns.extend(
                    r.warn_missing_exports.iter().map(|m| format!("{}.{}", m.module, m.name)),
                );

                if !fatals.is_empty() {
                    fatal += 1;
                } else if !warns.is_empty() {
                    warned += 1;
                } else {
                    clean += 1;
                }

                print!(
                    "{label:<24} chunks={:<4} {:>5}ms",
                    r.chunks_scanned, r.duration_ms
                );
                if r.missing_chunks > 0 {
                    print!("  missing={}", r.missing_chunks);
                }
                if let Some(s) = &r.skipped {
                    print!("  SKIPPED={s}");
                }
                if !fatals.is_empty() {
                    print!("  FATAL: {}", fatals.join(" "));
                }
                if !warns.is_empty() {
                    print!("  warn: {}", warns.join(" "));
                }
                // Not a finding. This is the tier the plain path deliberately
                // does not report, shown here because calibration needs it.
                if !r.other_free.is_empty() {
                    let names: Vec<String> = r
                        .other_free
                        .iter()
                        .take(6)
                        .map(|f| format!("{}({})", f.name, f.count))
                        .collect();
                    print!("  [in-function: {}]", names.join(" "));
                }
                println!();
            }
        }
    }

    println!("\n{} bundle(s): {fatal} fatal, {warned} warn, {clean} clean, {broken} unrunnable", args.len());
    if fatal > 0 {
        println!(
            "\nA fatal verdict on a bundle that renders today is a stop-ship, not a finding.\n\
             Re-read the reference site before changing a threshold."
        );
    }
}
