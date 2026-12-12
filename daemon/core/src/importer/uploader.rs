//! Bundle size caps shared by the upload pipelines.
//!
//! The one-shot `import-snapshot` upload-and-create flow was removed; what
//! remains is the pre-flight size check the `kind: live` build loop and CI
//! publish run before PUTting a bundle, so the daemon refuses early with a
//! useful error instead of pushing multiple megabytes for the server to
//! reject. The caps mirror the server-side limits in `convex/designSystems.ts`.

use super::ImportError;

/// Hard cap on the JS bundle size. Mirrors `BUNDLE_JS_MAX_BYTES` in
/// `convex/designSystems.ts:30` — that's the source-of-truth, enforced
/// server-side by `publishLocalBundle` / `updateBundle` before adopting an
/// uploaded blob. Matching it here
/// lets the daemon refuse early with a useful error instead of pushing
/// the bundle through the network for the server to reject (round-2
/// excalidraw-app's failure mode, where `publish failed: PUT bundle.js`
/// surfaced no size info). Raised from 20→30 MB in 2026-05 to fit
/// genuinely large single-component DSes (Excalidraw, ~27 MB).
pub const BUNDLE_JS_MAX_BYTES: usize = 30 * 1024 * 1024;
/// Hard cap on the CSS bundle size. Mirrors `BUNDLE_CSS_MAX_BYTES` in
/// `convex/designSystems.ts:31`. Raised from 4→16 MB in 2026-05 once
/// Affine's import landed (its theme inlines ~22 variable fonts as
/// base64 data URLs via `@font-face url(...)`, totalling ~7 MB of CSS,
/// all of it theming content the canvas needs). Build-time CSS-in-JS
/// engines (vanilla-extract et al.) also expand the realistic CSS
/// footprint beyond the Tailwind-utility-class baseline the original 4
/// MB cap was sized for.
pub const BUNDLE_CSS_MAX_BYTES: usize = 16 * 1024 * 1024;

/// Pre-upload size check. Returns an `ImportError` when either blob
/// exceeds its cap; emits a `tracing::warn!` when usage crosses 80% of
/// the cap so a follow-up failure has context already in the daemon
/// log. Public because the `kind: live` build loop and CI publish use it
/// as a pre-flight — both upload pipelines share the same caps.
pub fn check_bundle_size(js_len: usize, css_len: usize) -> Result<(), ImportError> {
    let js_mb = js_len as f64 / (1024.0 * 1024.0);
    let css_mb = css_len as f64 / (1024.0 * 1024.0);
    let js_cap_mb = BUNDLE_JS_MAX_BYTES as f64 / (1024.0 * 1024.0);
    let css_cap_mb = BUNDLE_CSS_MAX_BYTES as f64 / (1024.0 * 1024.0);

    if js_len > BUNDLE_JS_MAX_BYTES || css_len > BUNDLE_CSS_MAX_BYTES {
        let mut detail = String::new();
        if js_len > BUNDLE_JS_MAX_BYTES {
            detail.push_str(&format!(
                "JS bundle is {js_mb:.1} MB; the per-bundle cap is {js_cap_mb:.0} MB.\n",
            ));
        }
        if css_len > BUNDLE_CSS_MAX_BYTES {
            detail.push_str(&format!(
                "CSS bundle is {css_mb:.1} MB; the per-bundle cap is {css_cap_mb:.0} MB.\n",
            ));
        }
        return Err(ImportError {
            title: "Bundle too large".to_string(),
            detail,
            suggestion: Some(
                "Mark heavy deps external so the canvas resolver fetches them at render time \
                 instead of bundling them. Edit the design system's YAML and add the heavy \
                 packages to `additionalModules:` (or pass `--external <pkg>` at import time). \
                 The biggest contributors are usually charting libs (recharts, d3), icon kits \
                 (lucide-react when imported as a barrel), date pickers, and rich-text editors. \
                 Inspect `<scratch>/dist/bundle.js` to see what landed in this build."
                    .to_string(),
            ),
            log_path: None,
        });
    }

    // Soft warning at 80% of cap.
    if js_len * 5 > BUNDLE_JS_MAX_BYTES * 4 {
        tracing::warn!(
            "[uploader] JS bundle is {:.1} MB (>{:.0}% of {:.0} MB cap); next size bump may exceed the limit",
            js_mb,
            (js_len as f64 / BUNDLE_JS_MAX_BYTES as f64) * 100.0,
            js_cap_mb,
        );
    }
    if css_len * 5 > BUNDLE_CSS_MAX_BYTES * 4 {
        tracing::warn!(
            "[uploader] CSS bundle is {:.1} MB (>{:.0}% of {:.0} MB cap); next size bump may exceed the limit",
            css_mb,
            (css_len as f64 / BUNDLE_CSS_MAX_BYTES as f64) * 100.0,
            css_cap_mb,
        );
    }
    Ok(())
}

/// Hard cap on the *total* bytes of a multi-asset (code-split / Web Worker)
/// bundle — the sum across the entry, the worker chunk, and every split
/// chunk. Mirrors `BUNDLE_TOTAL_MAX_BYTES` in `convex/designSystems.ts`.
/// Sized above the single-file JS cap because a code-split design system
/// (e.g. a Shiki code block that ships dozens of language grammars) spreads
/// its weight across many chunks the single-blob cap never sees.
pub const BUNDLE_TOTAL_MAX_BYTES: usize = 40 * 1024 * 1024;

/// Hard cap on the *number* of emitted assets. Mirrors
/// `BUNDLE_MAX_ASSET_COUNT` in `convex/designSystems.ts` — a sanity bound so a
/// pathological build can't mint thousands of upload URLs and storage blobs.
///
/// The daemon had no pre-flight for this one, unlike both size caps, so
/// exceeding it surfaced as an opaque `generateBundleAssetUploadUrls` mutation
/// error, raised after the full walk of `dist/` and before any PUT.
/// TeyvatGuide's 8,735 files (issue #259) would have landed there had the size
/// cap not caught them first.
///
/// 2,000 keeps the asset list on the design-system row, at about 140 bytes per
/// file, well under Convex's 1 MB document limit.
pub const BUNDLE_MAX_ASSET_COUNT: usize = 2_000;

/// The advice attached to both multi-asset refusals.
///
/// It names two causes, because they want different answers. Earlier wording
/// covered only externals and syntax-highlighter grammars, which is advice
/// about the code graph; TeyvatGuide's 106.4 MB (issue #259) was emitted
/// assets, so neither suggestion could resolve the failure it was attached to.
const TOTAL_SIZE_SUGGESTION: &str = "Look at `<scratch>/dist/` and see which half is big. \
     If it's code, mark heavy deps external so the canvas resolver fetches them at render time \
     instead of bundling them (add them to `additionalModules:` / pass `--external <pkg>`); for \
     a syntax-highlighter code block, narrowing the set of bundled languages/grammars is usually \
     the biggest win. If it's `dist/assets/`, the weight is files the build emitted — fonts, \
     images and media imported from a component — and the fix is to import fewer of them, or to \
     serve them from a URL via the manifest's `assets:` block instead. With `build.bundler`, a \
     component that imports the app's stores, routes or editors pulls the app in with it: export \
     fewer components through `build.entrySource`.";

/// Pre-upload size check for the multi-asset path: refuses early when the
/// summed asset bytes exceed [`BUNDLE_TOTAL_MAX_BYTES`], so the daemon doesn't
/// PUT dozens of chunks only for the server to reject the publish.
pub fn check_bundle_total_size(total_len: usize) -> Result<(), ImportError> {
    let total_mb = total_len as f64 / (1024.0 * 1024.0);
    let cap_mb = BUNDLE_TOTAL_MAX_BYTES as f64 / (1024.0 * 1024.0);
    if total_len > BUNDLE_TOTAL_MAX_BYTES {
        return Err(ImportError {
            title: "Bundle too large".to_string(),
            detail: format!(
                "The code-split bundle totals {total_mb:.1} MB across all chunks; the cap is \
                 {cap_mb:.0} MB.\n",
            ),
            suggestion: Some(TOTAL_SIZE_SUGGESTION.to_string()),
            log_path: None,
        });
    }
    if total_len * 5 > BUNDLE_TOTAL_MAX_BYTES * 4 {
        tracing::warn!(
            "[uploader] multi-asset bundle is {:.1} MB (>{:.0}% of {:.0} MB cap); next size bump may exceed the limit",
            total_mb,
            (total_len as f64 / BUNDLE_TOTAL_MAX_BYTES as f64) * 100.0,
            cap_mb,
        );
    }
    Ok(())
}

/// Pre-upload count check for the multi-asset path, the companion to
/// [`check_bundle_total_size`]. Without it, a build that emits more than
/// [`BUNDLE_MAX_ASSET_COUNT`] files fails inside the upload-URL mutation with
/// no size or count in the message and no indication of which files are at
/// fault.
pub fn check_bundle_asset_count(count: usize) -> Result<(), ImportError> {
    if count > BUNDLE_MAX_ASSET_COUNT {
        return Err(ImportError {
            title: "Too many bundle assets".to_string(),
            detail: format!(
                "The build emitted {count} files; the cap is {BUNDLE_MAX_ASSET_COUNT}.\n",
            ),
            suggestion: Some(ASSET_COUNT_SUGGESTION.to_string()),
            log_path: None,
        });
    }
    Ok(())
}

/// Most files over the cap are chunks for lazy imports, which the bundler
/// writes one per imported module.
const ASSET_COUNT_SUGGESTION: &str = "Look in `<scratch>/dist/assets/` to see which package the files come from. \
Each lazy `import()` in the code the entry reaches makes a file of its own, such as one for every icon in \
`lucide-react/dynamic`, or one for every page when a component imports the app's routes. Export fewer components \
through `build.entrySource` in statecraft.yaml, leaving out those that load such a set.";
