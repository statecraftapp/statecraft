//! Bundle size caps shared by the upload pipelines.
//!
//! The daemon checks a bundle against these caps before it uploads, so a
//! refusal arrives early with the sizes in it, instead of after the server
//! rejects the upload.
//!
//! The byte caps belong to the server. A team server's operator sets them
//! (`backend/lib/operatorLimits.ts`), and Local mode has none. The daemon reads
//! them with the `designSystems:bundleLimits` query, as [`BundleLimits`]. When
//! the server does not say, the daemon makes no byte check of its own and
//! leaves the decision to the server.
//!
//! The file-count cap is fixed in every mode, so it lives here as a constant.

use serde::Deserialize;

use super::ImportError;

const MB: f64 = 1024.0 * 1024.0;

/// The caps the server applies to a bundle upload. `None` is no cap.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleLimits {
    /// Largest single-file JS bundle (`STATECRAFT_BUNDLE_JS_MAX_MB`).
    #[serde(default)]
    pub js_max_bytes: Option<u64>,
    /// Largest CSS bundle (`STATECRAFT_BUNDLE_CSS_MAX_MB`).
    #[serde(default)]
    pub css_max_bytes: Option<u64>,
    /// Largest code-split bundle, all files together
    /// (`STATECRAFT_BUNDLE_TOTAL_MAX_MB`).
    #[serde(default)]
    pub total_max_bytes: Option<u64>,
    /// The server runs in Local mode, on this machine. Upload errors then
    /// leave out advice about the network.
    #[serde(default)]
    pub local_mode: bool,
}

fn over(len: usize, cap: Option<u64>) -> Option<u64> {
    cap.filter(|&c| len as u64 > c)
}

fn near(len: usize, cap: Option<u64>) -> Option<u64> {
    cap.filter(|&c| (len as u64) * 5 > c * 4)
}

/// Pre-upload size check for a single-file bundle. Returns an `ImportError`
/// when either blob exceeds the server's cap, and logs a warning when usage
/// passes 80% of a cap. Makes no check for a cap the server did not give.
pub fn check_bundle_size(
    js_len: usize,
    css_len: usize,
    limits: &BundleLimits,
) -> Result<(), ImportError> {
    let js_mb = js_len as f64 / MB;
    let css_mb = css_len as f64 / MB;
    let js_over = over(js_len, limits.js_max_bytes);
    let css_over = over(css_len, limits.css_max_bytes);

    if js_over.is_some() || css_over.is_some() {
        let mut detail = String::new();
        if let Some(cap) = js_over {
            detail.push_str(&format!(
                "JS bundle is {js_mb:.1} MB. This server's cap is {:.0} MB \
                 (STATECRAFT_BUNDLE_JS_MAX_MB).\n",
                cap as f64 / MB,
            ));
        }
        if let Some(cap) = css_over {
            detail.push_str(&format!(
                "CSS bundle is {css_mb:.1} MB. This server's cap is {:.0} MB \
                 (STATECRAFT_BUNDLE_CSS_MAX_MB).\n",
                cap as f64 / MB,
            ));
        }
        return Err(ImportError {
            command: None,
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

    if let Some(cap) = near(js_len, limits.js_max_bytes) {
        tracing::warn!(
            "[uploader] JS bundle is {:.1} MB (>{:.0}% of {:.0} MB cap); next size bump may exceed the limit",
            js_mb,
            (js_len as f64 / cap as f64) * 100.0,
            cap as f64 / MB,
        );
    }
    if let Some(cap) = near(css_len, limits.css_max_bytes) {
        tracing::warn!(
            "[uploader] CSS bundle is {:.1} MB (>{:.0}% of {:.0} MB cap); next size bump may exceed the limit",
            css_mb,
            (css_len as f64 / cap as f64) * 100.0,
            cap as f64 / MB,
        );
    }
    Ok(())
}

/// Hard cap on the *number* of emitted assets. Mirrors
/// `BUNDLE_MAX_ASSET_COUNT` in `backend/lib/operatorLimits.ts`, a sanity bound
/// so a pathological build can't mint thousands of upload URLs and storage
/// blobs.
///
/// Without this pre-flight, exceeding it surfaces as an opaque
/// `generateBundleAssetUploadUrls` mutation error, raised after the full walk
/// of `dist/` and before any PUT.
///
/// 2,000 keeps the asset list on the design-system row, at about 140 bytes per
/// file, well under Backend's 1 MB document limit.
pub const BUNDLE_MAX_ASSET_COUNT: usize = 2_000;

/// The advice attached to both multi-asset refusals.
///
/// It names two causes, because they want different answers: advice about the
/// code graph, and advice about files the build emitted.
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
/// summed asset bytes exceed the server's total cap, so the daemon doesn't PUT
/// dozens of chunks only for the server to reject the publish. Makes no check
/// when the server gave no total cap.
pub fn check_bundle_total_size(total_len: usize, limits: &BundleLimits) -> Result<(), ImportError> {
    let total_mb = total_len as f64 / MB;
    if let Some(cap) = over(total_len, limits.total_max_bytes) {
        return Err(ImportError {
            command: None,
            title: "Bundle too large".to_string(),
            detail: format!(
                "The code-split bundle totals {total_mb:.1} MB across all chunks. This server's \
                 cap is {:.0} MB (STATECRAFT_BUNDLE_TOTAL_MAX_MB).\n",
                cap as f64 / MB,
            ),
            suggestion: Some(TOTAL_SIZE_SUGGESTION.to_string()),
            log_path: None,
        });
    }
    if let Some(cap) = near(total_len, limits.total_max_bytes) {
        tracing::warn!(
            "[uploader] multi-asset bundle is {:.1} MB (>{:.0}% of {:.0} MB cap); next size bump may exceed the limit",
            total_mb,
            (total_len as f64 / cap as f64) * 100.0,
            cap as f64 / MB,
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
            command: None,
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

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: usize = 1024 * 1024;

    fn team_defaults() -> BundleLimits {
        BundleLimits {
            js_max_bytes: Some(30 * MIB as u64),
            css_max_bytes: Some(16 * MIB as u64),
            total_max_bytes: Some(40 * MIB as u64),
            local_mode: false,
        }
    }

    #[test]
    fn no_caps_means_no_byte_check() {
        let none = BundleLimits::default();
        assert!(check_bundle_size(106 * MIB, 50 * MIB, &none).is_ok());
        assert!(check_bundle_total_size(106 * MIB, &none).is_ok());
    }

    #[test]
    fn server_caps_are_enforced() {
        let limits = team_defaults();
        assert!(check_bundle_size(30 * MIB, 16 * MIB, &limits).is_ok());
        let err = check_bundle_size(31 * MIB, 0, &limits).unwrap_err();
        assert!(err.detail.contains("This server's cap is 30 MB"), "{}", err.detail);
        let err = check_bundle_size(0, 17 * MIB, &limits).unwrap_err();
        assert!(err.detail.contains("cap is 16 MB"), "{}", err.detail);
        let err = check_bundle_total_size(106 * MIB, &limits).unwrap_err();
        assert!(err.detail.contains("cap is 40 MB"), "{}", err.detail);
    }

    #[test]
    fn asset_count_cap_is_fixed() {
        assert!(check_bundle_asset_count(2_000).is_ok());
        assert!(check_bundle_asset_count(2_001).is_err());
    }

    #[test]
    fn limits_parse_from_the_server_reply() {
        let local: BundleLimits = serde_json::from_value(serde_json::json!({
            "jsMaxBytes": null,
            "cssMaxBytes": null,
            "totalMaxBytes": null,
            "maxAssetCount": 2000,
            "localMode": true,
        }))
        .unwrap();
        assert_eq!(local, BundleLimits { local_mode: true, ..BundleLimits::default() });

        let team: BundleLimits = serde_json::from_value(serde_json::json!({
            "jsMaxBytes": 31457280,
            "cssMaxBytes": 16777216,
            "totalMaxBytes": 41943040,
            "localMode": false,
        }))
        .unwrap();
        assert_eq!(team, team_defaults());

        // An older server that does not send a field reads as no cap.
        let empty: BundleLimits = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(empty, BundleLimits::default());
    }
}
