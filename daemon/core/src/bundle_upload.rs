//! Upload a built bundle and publish it to its design system.
//!
//! Three callers share this: the live build loop, the MCP publish tool and CI
//! publish. Each passes in what differs:
//!
//! - how it signs in ([`UploadAuth`]),
//! - the call that publishes the uploaded blobs,
//! - what to tell the user about retrying.
//!
//! The steps are the same for all three:
//!
//! 1. Read the server's bundle caps and check the bundle against them.
//! 2. Upload the blobs. A single-file build uploads `bundle.js` and an
//!    optional `bundle.css`. A code-split build uploads every file in `dist/`.
//! 3. Run the caller's publish call with the storage ids.
//!
//! When a step fails after an upload, the blobs uploaded so far are deleted,
//! if the sign-in allows it. A workspace token cannot delete blobs, so the
//! server's storage sweep removes them instead.

use std::future::Future;

use tracing::debug;

use crate::convex_client::{BundleAssetUpload, ConvexHttpClient};
use crate::importer::bundler::{BundleArtifacts, BundleAsset};
use crate::importer::uploader::{
    check_bundle_asset_count, check_bundle_size, check_bundle_total_size, BundleLimits,
};
use crate::importer::ImportError;

/// Path of the entry file in a code-split bundle.
const ENTRY_PATH: &str = "bundle.js";

/// How the caller signs in to the server.
#[derive(Debug, Clone, Copy)]
pub enum UploadAuth<'a> {
    /// A signed-in session (the desktop daemon and the MCP tool), acting in
    /// this workspace.
    Session { workspace_id: &'a str },
    /// A workspace API token (CI).
    Token(&'a str),
}

/// The built files to upload.
pub struct BundleUpload {
    pub js_bytes: Vec<u8>,
    pub css_bytes: Option<Vec<u8>>,
    /// Every file in `dist/` and their content hash, for a code-split build.
    /// `None` for a single-file build.
    pub split: Option<(Vec<BundleAsset>, String)>,
}

impl BundleUpload {
    pub fn from_artifacts(artifacts: BundleArtifacts) -> Self {
        let split = artifacts
            .is_multi_asset()
            .then(|| artifacts.content_hash());
        Self {
            js_bytes: artifacts.js_bytes,
            css_bytes: artifacts.css_bytes,
            split: split.map(|hash| (artifacts.assets, hash)),
        }
    }
}

/// The uploaded blobs, handed to the caller's publish call.
#[derive(Debug, Clone)]
pub struct UploadedBundle {
    /// The entry blob. For a code-split build it is also in `assets`.
    pub js_storage_id: String,
    pub css_storage_id: Option<String>,
    /// Every uploaded file of a code-split build. `None` for a single file.
    pub assets: Option<Vec<BundleAssetUpload>>,
    pub content_hash: Option<String>,
}

impl UploadedBundle {
    /// The entry path the publish mutation records. Only set for a
    /// code-split build.
    pub fn entry_path(&self) -> Option<&'static str> {
        self.assets.as_ref().map(|_| ENTRY_PATH)
    }

    fn storage_ids(&self) -> Vec<String> {
        match &self.assets {
            Some(assets) => assets.iter().map(|a| a.storage_id.clone()).collect(),
            None => std::iter::once(self.js_storage_id.clone())
                .chain(self.css_storage_id.clone())
                .collect(),
        }
    }
}

/// A failed upload or publish.
#[derive(Debug)]
pub struct UploadFailure {
    /// Text for the user.
    pub error: ImportError,
    /// The error underneath, for logs. `None` when the bundle itself is at
    /// fault (over a cap, or no entry file), so the caller can report it as a
    /// build failure.
    pub source: Option<anyhow::Error>,
}

impl UploadFailure {
    fn bundle(error: ImportError) -> Self {
        Self { error, source: None }
    }
}

/// What the user sees when an upload step fails.
struct FailureText<'a> {
    local_mode: bool,
    retry_hint: Option<&'a str>,
}

impl FailureText<'_> {
    /// Suggestion for a failure while talking to the server. Advice about the
    /// network only makes sense when the server is somewhere else.
    fn transport_suggestion(&self) -> Option<String> {
        let network = (!self.local_mode).then_some("Check your network connection.");
        join_sentences([network, self.retry_hint])
    }

    fn publish_suggestion(&self) -> Option<String> {
        join_sentences([
            Some("Check the design system isn't oversized or marked read-only."),
            self.retry_hint,
        ])
    }

    fn transport(&self, title: &str, detail: String, source: anyhow::Error) -> UploadFailure {
        UploadFailure {
            error: ImportError {
                command: None,
                title: title.to_string(),
                detail,
                suggestion: self.transport_suggestion(),
                log_path: None,
            },
            source: Some(source),
        }
    }
}

fn join_sentences<const N: usize>(parts: [Option<&str>; N]) -> Option<String> {
    let joined = parts.into_iter().flatten().collect::<Vec<_>>().join(" ");
    (!joined.is_empty()).then_some(joined)
}

/// Check the bundle against the server's caps, upload it, and publish it with
/// `publish`. `retry_hint` ends the suggestion on a failure, such as "The next
/// save will retry.".
///
/// When the server does not report its caps, no byte check runs here and the
/// server decides. The file-count cap always applies.
pub async fn upload_and_publish<F, Fut>(
    client: &ConvexHttpClient,
    auth: UploadAuth<'_>,
    bundle: BundleUpload,
    retry_hint: Option<&str>,
    publish: F,
) -> Result<UploadedBundle, UploadFailure>
where
    F: FnOnce(UploadedBundle) -> Fut,
    Fut: Future<Output = anyhow::Result<()>>,
{
    let limits = match client.bundle_limits().await {
        Ok(l) => l,
        Err(e) => {
            debug!("[bundle_upload] server did not report bundle caps: {e:#}");
            BundleLimits::default()
        }
    };
    let text = FailureText {
        local_mode: limits.local_mode,
        retry_hint,
    };

    // The server checks the entry and CSS blobs against these caps for both
    // kinds of build.
    check_bundle_size(
        bundle.js_bytes.len(),
        bundle.css_bytes.as_ref().map_or(0, Vec::len),
        &limits,
    )
    .map_err(UploadFailure::bundle)?;

    let uploaded = match bundle.split {
        Some((assets, content_hash)) => {
            let total: usize = assets.iter().map(|a| a.bytes.len()).sum();
            check_bundle_total_size(total, &limits)
                .and_then(|()| check_bundle_asset_count(assets.len()))
                .map_err(UploadFailure::bundle)?;
            let result = match auth {
                UploadAuth::Session { workspace_id } => {
                    client.upload_bundle_assets(workspace_id, assets).await
                }
                UploadAuth::Token(token) => client.upload_bundle_assets_via_token(token, assets).await,
            };
            let uploaded = result.map_err(|e| {
                text.transport(
                    "Bundle upload failed",
                    format!("multi-asset upload failed: {e:#}"),
                    e.context("uploading code-split bundle assets"),
                )
            })?;
            // bundle.js is always emitted. Fail rather than publish a row
            // whose entry pointer is missing.
            let Some(entry) = uploaded.iter().find(|a| a.path == ENTRY_PATH) else {
                let ids: Vec<String> = uploaded.iter().map(|a| a.storage_id.clone()).collect();
                delete_uploaded(client, auth, &ids).await;
                return Err(UploadFailure::bundle(ImportError {
                    command: None,
                    title: "Bundle entry missing".to_string(),
                    detail: "The code-split build produced no bundle.js entry.".to_string(),
                    suggestion: None,
                    log_path: None,
                }));
            };
            let js_storage_id = entry.storage_id.clone();
            let css_storage_id = uploaded
                .iter()
                .find(|a| a.path == "bundle.css")
                .map(|a| a.storage_id.clone());
            UploadedBundle {
                js_storage_id,
                css_storage_id,
                assets: Some(uploaded),
                content_hash: Some(content_hash),
            }
        }
        None => {
            let urls = match auth {
                UploadAuth::Session { workspace_id } => {
                    client.generate_bundle_upload_urls(workspace_id).await
                }
                UploadAuth::Token(token) => client.generate_bundle_upload_urls_via_token(token).await,
            }
            .map_err(|e| {
                text.transport(
                    "Bundle upload setup failed",
                    format!("generateBundleUploadUrls returned an error: {e:#}"),
                    e.context("requesting bundle upload URLs"),
                )
            })?;
            let js_storage_id = client
                .put_to_upload_url(&urls.js, "application/javascript", bundle.js_bytes)
                .await
                .map_err(|e| {
                    text.transport(
                        "Bundle upload failed",
                        format!("PUT bundle.js failed: {e:#}"),
                        e.context("PUT bundle.js"),
                    )
                })?;
            let css_storage_id = match bundle.css_bytes {
                Some(bytes) => match client.put_to_upload_url(&urls.css, "text/css", bytes).await {
                    Ok(id) => Some(id),
                    Err(e) => {
                        delete_uploaded(client, auth, &[js_storage_id]).await;
                        return Err(text.transport(
                            "Bundle upload failed",
                            format!("PUT bundle.css failed: {e:#}"),
                            e.context("PUT bundle.css"),
                        ));
                    }
                },
                None => None,
            };
            UploadedBundle {
                js_storage_id,
                css_storage_id,
                assets: None,
                content_hash: None,
            }
        }
    };

    if let Err(e) = publish(uploaded.clone()).await {
        // Server-side rejection (size cap, kind: live check, and so on). Drop
        // the uploaded blobs so a bad publish does not leak storage.
        delete_uploaded(client, auth, &uploaded.storage_ids()).await;
        return Err(UploadFailure {
            error: ImportError {
                command: None,
                title: "Bundle publish rejected".to_string(),
                detail: format!("{e:#}"),
                suggestion: text.publish_suggestion(),
                log_path: None,
            },
            source: Some(e),
        });
    }
    Ok(uploaded)
}

/// Best-effort delete of blobs a failed publish left behind. Only a session
/// can delete. Blobs a token uploaded wait for the server's storage sweep.
async fn delete_uploaded(client: &ConvexHttpClient, auth: UploadAuth<'_>, ids: &[String]) {
    if let UploadAuth::Session { workspace_id } = auth {
        let _ = client.delete_storage_ids(workspace_id, ids).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_mode_leaves_out_network_advice() {
        let local = FailureText { local_mode: true, retry_hint: Some("The next save will retry.") };
        assert_eq!(local.transport_suggestion().as_deref(), Some("The next save will retry."));

        let team = FailureText { local_mode: false, retry_hint: Some("The next save will retry.") };
        assert_eq!(
            team.transport_suggestion().as_deref(),
            Some("Check your network connection. The next save will retry."),
        );
    }

    #[test]
    fn no_suggestion_when_there_is_nothing_to_say() {
        let local = FailureText { local_mode: true, retry_hint: None };
        assert_eq!(local.transport_suggestion(), None);
        assert_eq!(
            local.publish_suggestion().as_deref(),
            Some("Check the design system isn't oversized or marked read-only."),
        );
    }

    #[test]
    fn storage_ids_cover_every_uploaded_blob() {
        let single = UploadedBundle {
            js_storage_id: "js".into(),
            css_storage_id: Some("css".into()),
            assets: None,
            content_hash: None,
        };
        assert_eq!(single.storage_ids(), vec!["js", "css"]);
        assert_eq!(single.entry_path(), None);

        let asset = |path: &str, id: &str| BundleAssetUpload {
            path: path.into(),
            storage_id: id.into(),
            content_type: "application/javascript".into(),
            size: 1.0,
        };
        let split = UploadedBundle {
            js_storage_id: "a".into(),
            css_storage_id: None,
            assets: Some(vec![asset("bundle.js", "a"), asset("assets/chunk.js", "b")]),
            content_hash: Some("h".into()),
        };
        assert_eq!(split.storage_ids(), vec!["a", "b"]);
        assert_eq!(split.entry_path(), Some("bundle.js"));
    }
}
