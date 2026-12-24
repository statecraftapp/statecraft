//! Run the build's own styling checks against a bundle already on disk.
//!
//! ```text
//! cargo run -p statecraft-sync-core --example scan_bundle_warnings -- \
//!     bundle.js [bundle.css]
//! ```
//!
//! This calls the same function `build_live_bundle` does, so it prints exactly
//! what a build would have warned. Omit the CSS argument (or pass a path that
//! does not exist) to model a build that emitted none. Two of the six repos in
//! issue #256 did that, reporting `buildonly_ok` and an empty `warnings` array
//! while shipping zero bytes of CSS.
//!
//! Get a bundle to point at with:
//! `statecraft publish --build-only --manifest <path> --emit-bundle b.js --emit-css b.css`
//!
//! Four env vars model the manifest, so the manifest-aware checks can be
//! calibrated without a rebuild:
//!
//! ```text
//! STATECRAFT_SCOPE=Icon,Button     the `scope:` block
//! STATECRAFT_FONTS=Roboto          the `fonts:` block
//! STATECRAFT_STYLESHEETS=1         a non-empty `stylesheets:` block
//! STATECRAFT_CSS_ENGINE=aphrodite  the `cssEngine:` key
//! STATECRAFT_REPO_ROOT=~/repo      the checkout the bundle was built from
//! STATECRAFT_ENTRY_SOURCE="..."     the `build.entrySource:` block
//! STATECRAFT_ENTRY=path            the `build.entry:` path, when inline is unset
//! ```
//!
//! The thresholds in `scan_css_warnings` were set with this, measured against
//! the before/after bundles of all six repos. Use it again to re-check them if
//! a false positive ever shows up. Same purpose as `dump_utility_surface`.

use statecraft_sync_core::importer::bundler::scan_css_warnings;

fn main() {
    let mut args = std::env::args().skip(1);
    let Some(js_path) = args.next() else {
        eprintln!(
            "usage: scan_bundle_warnings <bundle.js> [bundle.css]\n\
             \n\
             Pass no CSS path to model a build that emitted none."
        );
        std::process::exit(2);
    };
    let css_path = args.next();

    let js = match std::fs::read(&js_path) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("could not read {js_path}: {e}");
            std::process::exit(1);
        }
    };
    // A missing or empty CSS file is the same thing to the bundler, which
    // normalises both to `None` before it scans.
    let css: Option<Vec<u8>> = css_path
        .as_deref()
        .and_then(|p| std::fs::read(p).ok())
        .filter(|b| !b.is_empty());

    println!(
        "{js_path}: {} bytes JS, {}",
        js.len(),
        match &css {
            Some(c) => format!("{} bytes CSS", c.len()),
            None => "no CSS".to_string(),
        }
    );

    if std::env::var("STATECRAFT_DEBUG_TOKENS").is_ok() {
        let toks = statecraft_sync_core::importer::bundler::debug_applied_class_tokens(&js);
        let mut v: Vec<&String> = toks.iter().collect();
        v.sort();
        println!("\nharvested {} class token(s): {:?}", v.len(), v);
        if let Some(c) = css.as_deref() {
            let (defined, missing) =
                statecraft_sync_core::importer::bundler::debug_class_coverage(&js, c);
            let total = defined.len() + missing.len();
            if total > 0 {
                println!(
                    "class coverage: {}/{} = {}%   missing: {:?}",
                    defined.len(),
                    total,
                    defined.len() * 100 / total,
                    missing
                );
            }
        }
    }

    // `STATECRAFT_CSS_ENGINE` models the manifest's `cssEngine:`. Without it
    // this passed `runtime_css_in_js: false` unconditionally and reported
    // `css_empty` on every runtime CSS-in-JS bundle, where 0 KB is correct —
    // so the harness disagreed with the build it exists to reproduce.
    let runtime_css_in_js = std::env::var("STATECRAFT_CSS_ENGINE")
        .ok()
        .and_then(|id| statecraft_sync_core::importer::css_engines::lookup(&id).map(|e| e.runtime))
        .unwrap_or(false);
    let mut warnings = scan_css_warnings(&js, css.as_deref(), runtime_css_in_js);
    // #262. Not a styling check, but the same shape: it reads the emitted
    // bytes, warns, and cannot fail a build. Its false-positive rate was
    // measured here, across the bundles on disk.
    if let Some(w) = statecraft_sync_core::importer::bundler::scan_external_default_imports(&js, &[]) {
        warnings.push(w);
    }
    // #303. The font check asks whether the *repo* ships a webfont before
    // blaming the bundle, so it needs one. Point `STATECRAFT_REPO_ROOT` at the
    // real checkout; with nothing set it falls back to the current directory,
    // which is the repo you are standing in and therefore has fonts — i.e. the
    // pre-#303 behaviour, so an existing calibration run reads the same.
    let repo_root = std::path::PathBuf::from(
        std::env::var("STATECRAFT_REPO_ROOT").unwrap_or_else(|_| ".".to_string()),
    );
    // #267. Reads the same bytes. `STATECRAFT_FONTS` models the manifest's
    // `fonts:` block (comma-separated families) so the "silent after the fix"
    // half can be checked without a rebuild.
    if let Some(c) = css.as_deref() {
        let declared: Vec<String> = std::env::var("STATECRAFT_FONTS")
            .unwrap_or_default()
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if let Some(w) = statecraft_sync_core::importer::bundler::scan_missing_font_faces(
            c,
            &repo_root,
            &declared,
            std::env::var("STATECRAFT_STYLESHEETS").is_ok(),
        ) {
            warnings.push(w);
        }
    }
    // #302. Needs the repo, not the manifest: it reads the package.json
    // `sideEffects` fields and the stylesheets they import.
    if let Some(c) = css.as_deref() {
        // `STATECRAFT_ENTRY_SOURCE` / `STATECRAFT_ENTRY` model the manifest's
        // entry, which is what scopes the scan to the package whose
        // `sideEffects` field governs the barrel.
        let entry_source = std::env::var("STATECRAFT_ENTRY_SOURCE").ok();
        let entry_abs = std::path::PathBuf::from(
            std::env::var("STATECRAFT_ENTRY").unwrap_or_else(|_| "index.ts".to_string()),
        );
        if let Some(w) =
            statecraft_sync_core::importer::bundler::scan_dropped_css_imports_for_test(
                c,
                &repo_root,
                &entry_abs,
                entry_source.as_deref(),
            )
        {
            warnings.push(w);
        }
    }
    // #267 icon arm. `STATECRAFT_SCOPE` models the manifest's `scope:` block.
    {
        let scope: Vec<String> = std::env::var("STATECRAFT_SCOPE")
            .unwrap_or_default()
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if let Some(w) = statecraft_sync_core::importer::bundler::scan_missing_icon_source(
            &js,
            css.as_deref(),
            &scope,
            std::env::var("STATECRAFT_FONTS").is_ok()
                || std::env::var("STATECRAFT_STYLESHEETS").is_ok(),
        ) {
            warnings.push(w);
        }
    }
    if warnings.is_empty() {
        println!("\nno warnings");
        return;
    }
    println!("\n{} warning(s):", warnings.len());
    for w in &warnings {
        println!("\n  [{}]\n  {}", w.code, w.message);
    }
}
