//! Spilling an embedded Node bundle to disk so `node` can run it.
//!
//! Three modules ship a JavaScript bundle inside the binary via `include_str!`
//! and invoke it as a subprocess: [`crate::validator`] (design-system YAML),
//! [`crate::state_validator`] (state JSX/template) and
//! [`crate::bundle_load_check`] (the emitted bundle, issue #275). All three
//! need the same thing: the bytes on disk at a stable path, written once,
//! safely under concurrent callers. The first two grew their own copy of it.
//!
//! The path is content-addressed, so a binary upgrade writes a new file rather
//! than racing an old one, and a second caller with the same bytes finds the
//! file already there and does nothing.

use std::path::PathBuf;
#[cfg(test)]
use std::path::Path;

use anyhow::{Context, Result};

/// Where an embedded bundle lands: `$TMPDIR/statecraft-<prefix>-<hash>.mjs`,
/// hashed over the contents.
pub fn bundle_tmp_path(prefix: &str, contents: &str) -> PathBuf {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(contents.as_bytes());
    let digest = hasher.finalize();
    std::env::temp_dir().join(format!("statecraft-{prefix}-{}.mjs", hex_encode(&digest[..8])))
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0xf) as usize] as char);
    }
    out
}

/// Make sure `contents` is on disk at `path`.
///
/// Idempotent and safe under concurrent callers: writes to a unique `.partial`
/// and renames, so a reader never sees a half-written file. A rename that loses
/// the race is fine, because the path is derived from the bytes, so the winner
/// wrote the same ones.
pub async fn ensure_file_on_disk(path: PathBuf, contents: &str) -> Result<PathBuf> {
    let want_len = contents.len() as u64;
    if let Ok(meta) = tokio::fs::metadata(&path).await {
        if meta.len() == want_len {
            return Ok(path);
        }
    }
    let partial = path.with_file_name(format!(
        "{}.{}.partial",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("embedded.mjs"),
        uuid::Uuid::new_v4().simple(),
    ));
    tokio::fs::write(&partial, contents.as_bytes())
        .await
        .with_context(|| format!("writing to {}", partial.display()))?;
    match tokio::fs::rename(&partial, &path).await {
        Ok(()) => Ok(path),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let _ = tokio::fs::remove_file(&partial).await;
            Ok(path)
        }
        Err(err) => {
            let _ = tokio::fs::remove_file(&partial).await;
            if let Ok(meta) = tokio::fs::metadata(&path).await {
                if meta.len() == want_len {
                    return Ok(path);
                }
            }
            Err(err).with_context(|| format!("renaming to {}", path.display()))
        }
    }
}

/// Convenience: content-address `contents` under `prefix` and spill it.
pub async fn ensure_embedded_bundle(prefix: &str, contents: &'static str) -> Result<PathBuf> {
    ensure_file_on_disk(bundle_tmp_path(prefix, contents), contents).await
}

/// True when `path` looks like a file this module wrote. Used by tests.
#[cfg(test)]
pub(crate) fn is_embedded_path(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.starts_with("statecraft-") && n.ends_with(".mjs"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_path_is_content_addressed() {
        let a = bundle_tmp_path("probe", "one");
        let b = bundle_tmp_path("probe", "two");
        assert_ne!(a, b, "different contents must not share a path");
        assert_eq!(a, bundle_tmp_path("probe", "one"), "same contents, same path");
        assert!(is_embedded_path(&a));
    }

    #[tokio::test]
    async fn spilling_twice_is_a_no_op() {
        let contents = "export const probe = 'embedded-node-test';\n";
        let first = ensure_embedded_bundle("test-embedded", contents).await.unwrap();
        let second = ensure_embedded_bundle("test-embedded", contents).await.unwrap();
        assert_eq!(first, second);
        assert_eq!(tokio::fs::read_to_string(&first).await.unwrap(), contents);
        let _ = tokio::fs::remove_file(&first).await;
    }
}
