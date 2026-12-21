//! The sync engine's own copy of each project's document, kept in the state
//! directory at `<state-dir>/docs/<project-id>.bin`.
//!
//! Sync reads a local edit into its in-memory document and then rewrites the
//! folder, which moves the "last disk write" time past the edited file. If the
//! process stops before the edit reaches the server, the edit is no longer
//! newer than that time, so the next start would not read it back from the
//! folder. Saving the whole document before each folder write keeps the edit
//! in one of two places: the folder (still newer than the saved time) or this
//! file. On start, [`missing_from_server`] works out what the saved document
//! holds that the server does not, and the engine applies that as a local
//! change.
//!
//! Each file records the server log generation (the id of the oldest log row)
//! its document was built from. A document from another generation holds
//! content from before a reset and must not be merged.

use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use yrs::updates::decoder::Decode;
use yrs::{Doc, OffsetKind, Options, ReadTxn, StateVector, Transact, Update};

/// File header, followed by the generation and the document bytes.
const MAGIC: &[u8; 8] = b"SCDOC01\n";

/// A document read back from disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedDoc {
    /// The server log generation the document was built from. `None` when the
    /// log was empty.
    pub generation: Option<String>,
    /// The whole document, as a Yjs v1 update.
    pub update: Vec<u8>,
}

/// `<state-dir>/docs`.
pub fn default_dir() -> Result<PathBuf> {
    Ok(crate::auth::state_dir()?.join("docs"))
}

/// Project ids are server ids (letters and digits). Anything else is replaced
/// so an id can never name a path outside `dir`.
fn file_stem(project_id: &str) -> String {
    project_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect()
}

pub fn path_for(dir: &Path, project_id: &str) -> PathBuf {
    dir.join(format!("{}.bin", file_stem(project_id)))
}

/// Where [`set_aside`] moves a saved document that cannot be merged. One copy
/// per project: a later one replaces it.
pub fn set_aside_path_for(dir: &Path, project_id: &str) -> PathBuf {
    dir.join(format!("{}.set-aside.bin", file_stem(project_id)))
}

fn encode(generation: Option<&str>, update: &[u8]) -> Vec<u8> {
    let gen_bytes = generation.unwrap_or("").as_bytes();
    let mut out = Vec::with_capacity(MAGIC.len() + 5 + gen_bytes.len() + update.len());
    out.extend_from_slice(MAGIC);
    out.push(u8::from(generation.is_some()));
    out.extend_from_slice(&(gen_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(gen_bytes);
    out.extend_from_slice(update);
    out
}

fn decode(bytes: &[u8]) -> Result<SavedDoc> {
    let Some(rest) = bytes.strip_prefix(MAGIC.as_slice()) else {
        bail!("not a saved document");
    };
    if rest.len() < 5 {
        bail!("saved document is cut short");
    }
    let has_generation = rest[0] == 1;
    let len = u32::from_le_bytes([rest[1], rest[2], rest[3], rest[4]]) as usize;
    let rest = &rest[5..];
    if rest.len() < len {
        bail!("saved document is cut short");
    }
    let generation = std::str::from_utf8(&rest[..len])
        .context("saved document generation is not text")?
        .to_string();
    let update = rest[len..].to_vec();
    // Check the bytes decode, so a damaged file is set aside on load rather
    // than failing later.
    Update::decode_v1(&update).map_err(|e| anyhow::anyhow!("saved document is damaged: {e}"))?;
    Ok(SavedDoc {
        generation: has_generation.then_some(generation),
        update,
    })
}

/// Save a project's whole document. Writes a temporary file, flushes it to
/// the disk, then renames it over the old one, so a crash leaves either the
/// old file or the new one.
pub fn save(dir: &Path, project_id: &str, generation: Option<&str>, update: &[u8]) -> Result<()> {
    std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    let path = path_for(dir, project_id);
    let tmp = dir.join(format!("{}.bin.tmp", file_stem(project_id)));
    {
        let mut f = std::fs::File::create(&tmp)
            .with_context(|| format!("creating {}", tmp.display()))?;
        f.write_all(&encode(generation, update))
            .with_context(|| format!("writing {}", tmp.display()))?;
        f.sync_all().with_context(|| format!("flushing {}", tmp.display()))?;
    }
    std::fs::rename(&tmp, &path)
        .with_context(|| format!("renaming {} → {}", tmp.display(), path.display()))?;
    // Make the rename itself durable. Best-effort: not every platform lets a
    // directory be opened for this.
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
    Ok(())
}

/// Load a project's saved document. `Ok(None)` when there is none.
pub fn load(dir: &Path, project_id: &str) -> Result<Option<SavedDoc>> {
    let path = path_for(dir, project_id);
    match std::fs::read(&path) {
        Ok(bytes) => decode(&bytes).map(Some).with_context(|| format!("reading {}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
    }
}

/// Move a saved document that must not be merged out of the way, keeping it
/// for recovery. Returns the new path, or `None` when there was nothing saved.
pub fn set_aside(dir: &Path, project_id: &str) -> Result<Option<PathBuf>> {
    let from = path_for(dir, project_id);
    if !from.exists() {
        return Ok(None);
    }
    let to = set_aside_path_for(dir, project_id);
    std::fs::rename(&from, &to)
        .with_context(|| format!("renaming {} → {}", from.display(), to.display()))?;
    Ok(Some(to))
}

/// Delete everything saved for a project. Used when the project is removed
/// from sync.
pub fn remove(dir: &Path, project_id: &str) -> Result<()> {
    let stem = file_stem(project_id);
    for path in [
        path_for(dir, project_id),
        set_aside_path_for(dir, project_id),
        dir.join(format!("{stem}.bin.tmp")),
    ] {
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e).with_context(|| format!("removing {}", path.display())),
        }
    }
    Ok(())
}

/// The part of `saved` (a whole-document update) that a peer with state
/// vector `server_sv` lacks, as a Yjs v1 update. Same encoding the live
/// connection uses when the server sends its state vector.
pub fn missing_from_server(saved: &[u8], server_sv: &StateVector) -> Result<Vec<u8>> {
    let doc = Doc::with_options(Options {
        offset_kind: OffsetKind::Utf16,
        ..Options::default()
    });
    {
        let update =
            Update::decode_v1(saved).map_err(|e| anyhow::anyhow!("decoding saved document: {e}"))?;
        let mut tx = doc.transact_mut();
        tx.apply_update(update)
            .map_err(|e| anyhow::anyhow!("applying saved document: {e}"))?;
    }
    let diff = doc.transact().encode_state_as_update_v1(server_sv);
    Ok(diff)
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::{GetString, Text};

    fn doc_with(text: &str) -> Doc {
        let doc = Doc::with_options(Options {
            offset_kind: OffsetKind::Utf16,
            ..Options::default()
        });
        let t = doc.get_or_insert_text("t");
        t.insert(&mut doc.transact_mut(), 0, text);
        doc
    }

    fn full(doc: &Doc) -> Vec<u8> {
        doc.transact().encode_state_as_update_v1(&StateVector::default())
    }

    #[test]
    fn save_then_load_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = full(&doc_with("hello"));
        save(dir.path(), "proj1", Some("row1"), &bytes).unwrap();
        let loaded = load(dir.path(), "proj1").unwrap().unwrap();
        assert_eq!(loaded.generation.as_deref(), Some("row1"));
        assert_eq!(loaded.update, bytes);
        // No temporary file is left behind.
        assert!(!dir.path().join("proj1.bin.tmp").exists());

        save(dir.path(), "proj2", None, &bytes).unwrap();
        assert_eq!(load(dir.path(), "proj2").unwrap().unwrap().generation, None);
    }

    #[test]
    fn load_reports_missing_and_damaged_files() {
        let dir = tempfile::tempdir().unwrap();
        assert!(load(dir.path(), "nothing").unwrap().is_none());
        std::fs::write(path_for(dir.path(), "bad"), b"not a document").unwrap();
        assert!(load(dir.path(), "bad").is_err());
        let mut cut = encode(Some("row1"), &full(&doc_with("hello")));
        cut.truncate(MAGIC.len() + 3);
        std::fs::write(path_for(dir.path(), "cut"), cut).unwrap();
        assert!(load(dir.path(), "cut").is_err());
    }

    #[test]
    fn project_ids_cannot_leave_the_directory() {
        let dir = Path::new("/state/docs");
        assert_eq!(path_for(dir, "../../etc/x"), dir.join("______etc_x.bin"));
    }

    #[test]
    fn set_aside_and_remove() {
        let dir = tempfile::tempdir().unwrap();
        assert!(set_aside(dir.path(), "p").unwrap().is_none());
        save(dir.path(), "p", Some("g1"), &full(&doc_with("a"))).unwrap();
        let aside = set_aside(dir.path(), "p").unwrap().unwrap();
        assert!(aside.exists());
        assert!(load(dir.path(), "p").unwrap().is_none());
        save(dir.path(), "p", Some("g2"), &full(&doc_with("b"))).unwrap();
        remove(dir.path(), "p").unwrap();
        assert!(!path_for(dir.path(), "p").exists());
        assert!(!aside.exists());
        // Removing twice is fine.
        remove(dir.path(), "p").unwrap();
    }

    #[test]
    fn missing_from_server_holds_only_the_difference() {
        // The server has "hello". The saved document has that plus " world".
        let server = doc_with("hello");
        let local = Doc::with_options(Options {
            offset_kind: OffsetKind::Utf16,
            ..Options::default()
        });
        local
            .transact_mut()
            .apply_update(Update::decode_v1(&full(&server)).unwrap())
            .unwrap();
        let t = local.get_or_insert_text("t");
        t.insert(&mut local.transact_mut(), 5, " world");

        let server_sv = server.transact().state_vector();
        let diff = missing_from_server(&full(&local), &server_sv).unwrap();
        assert!(diff.len() < full(&local).len());
        // Applying the difference brings the server up to date.
        server
            .transact_mut()
            .apply_update(Update::decode_v1(&diff).unwrap())
            .unwrap();
        let st = server.get_or_insert_text("t");
        assert_eq!(st.get_string(&server.transact()), "hello world");

        // Nothing new: the difference carries no content.
        let server_sv = server.transact().state_vector();
        let diff = missing_from_server(&full(&local), &server_sv).unwrap();
        let decoded = Update::decode_v1(&diff).unwrap();
        assert!(decoded.state_vector().is_empty());
    }
}
