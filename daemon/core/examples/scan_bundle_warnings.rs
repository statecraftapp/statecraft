//! Run the build's styling and bundle checks against a bundle already on disk.
//!
//! ```text
//! cargo run -p statecraft-sync-core --example scan_bundle_warnings -- \
//!     bundle.js [bundle.css]
//! ```
//!
//! Calls the same checks as `build_live_bundle`. Omit the CSS path (or pass a
//! nonexistent path) to model a build that emitted no CSS. Emit a bundle with:
//! `statecraft publish --build-only --manifest <path> --emit-bundle b.js --emit-css b.css`
//!
//! Optional env vars model manifest fields without a rebuild:
//!
//! ```text
//! STATECRAFT_SCOPE=Icon,Button     the `scope:` block
//! STATECRAFT_FONTS=Roboto          the `fonts:` block
//! STATECRAFT_STYLESHEETS=1         a non-empty `stylesheets:` block
//! STATECRAFT_CSS_ENGINE=aphrodite  the `cssEngine:` key
//! STATECRAFT_REPO_ROOT=~/repo      the checkout the bundle was built from
//! STATECRAFT_ENTRY_SOURCE="..."    the `build.entrySource:` block
//! STATECRAFT_ENTRY=path            the `build.entry:` path, when inline is unset
//! ```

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

    // `STATECRAFT_CSS_ENGINE` models `cssEngine:` so runtime CSS-in-JS bundles
    // (where 0 KB CSS is expected) don't trigger `css_empty`.
    let runtime_css_in_js = std::env::var("STATECRAFT_CSS_ENGINE")
        .ok()
        .and_then(|id| statecraft_sync_core::importer::css_engines::lookup(&id).map(|e| e.runtime))
        .unwrap_or(false);
    let mut warnings = scan_css_warnings(&js, css.as_deref(), runtime_css_in_js);
    if let Some(w) = statecraft_sync_core::importer::bundler::scan_external_default_imports(&js, &[]) {
        warnings.push(w);
    }
    // Repo-aware checks (webfont / sideEffects) default to `.` when
    // `STATECRAFT_REPO_ROOT` is unset.
    let repo_root = std::path::PathBuf::from(
        std::env::var("STATECRAFT_REPO_ROOT").unwrap_or_else(|_| ".".to_string()),
    );
    // `STATECRAFT_FONTS` models `fonts:` (comma-separated families).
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
    if let Some(c) = css.as_deref() {
        // `STATECRAFT_ENTRY_SOURCE` / `STATECRAFT_ENTRY` scope the scan to the
        // package whose `sideEffects` field governs the barrel.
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
    // `STATECRAFT_SCOPE` models the manifest's `scope:` block.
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
