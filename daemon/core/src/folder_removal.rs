//! Removes the files of a project that is in Trash or was deleted for good.
//!
//! Only files that the server has a copy of are removed. For a project in Trash,
//! changed files are sent first. Files that Statecraft did not make stay, and so
//! does their folder.

use std::path::Path;

use anyhow::{bail, Context, Result};
use yrs::updates::decoder::Decode;
use yrs::{Doc, StateVector, Transact, Update};

use crate::backend_client::BackendHttpClient;
use crate::project_files::{self, HashCache, Matched};
use crate::serializer::{
    read_sync_state_manifest, write_in_folder, write_matched, SYNC_STATE_FILE,
};
use crate::sync_engine::send_edits;

/// Files that sync writes and people only read.
const OWN_FILES: [&str; 4] = ["comments.json", "snapshots.json", "_component.json", "_status.md"];

#[derive(Debug, PartialEq)]
pub enum Removed {
    /// No project file is left. The folder is there only if it holds other files.
    All,
    /// These stay, because the server does not have what they hold.
    Left(Vec<String>),
}

/// Send the changes in the folder of a project in Trash, then remove its files.
/// An error means that nothing was removed, or not everything. Try again later.
pub async fn remove_trashed(
    client: &BackendHttpClient,
    project_id: &str,
    folder: &Path,
) -> Result<Removed> {
    if !folder.is_dir() {
        return Ok(Removed::All);
    }
    project_files::put_back(folder)?;
    let mut metas = client.list_yjs_update_ids(project_id, None).await?;
    metas.sort_by(|a, b| a.creation_time.total_cmp(&b.creation_time));
    let Some(generation) = metas.first().map(|m| m.id.clone()) else {
        bail!("the server sent no content for the project");
    };
    let ids: Vec<String> = metas.into_iter().map(|m| m.id).collect();
    let rows = client.get_yjs_bytes(&ids).await?;
    if rows.len() < ids.len() {
        bail!("the server sent {} of {} parts of the project", rows.len(), ids.len());
    }
    let doc = Doc::new();
    for row in rows {
        doc.transact_mut().apply_update(Update::decode_v1(&row.bytes)?)?;
    }

    let old = read_sync_state_manifest(folder).unwrap_or_default();
    let mut record = old.matched.clone();
    let mut hashes = HashCache::default();
    let Some(reading) =
        project_files::read(&doc, folder, &mut record, &old, Some(&generation), &mut hashes)
    else {
        return left(folder, vec!["states/_order.json".to_string()], TRASH);
    };
    let mut record = record.context("read makes the record")?;
    if reading.older {
        bail!("the server was restored from an older copy, so the files stay");
    }
    let (mut statuses, mut reply) = (Vec::new(), None);
    if !reading.edits.is_empty() {
        // The IDs of new files must be on disk before the server has them.
        write_matched(folder, &record)?;
        let (sent, has) = send_edits(client, project_id, &reading.edits, Some(&generation)).await?;
        (statuses, reply) = (sent, Some(has));
    }
    let told = record.messages().len();
    project_files::settle(&mut record, reading, &statuses, reply.as_ref());
    for message in record.messages().iter().skip(told) {
        tracing::info!("[sync:{project_id}] {message}");
    }
    write_matched(folder, &record)?;
    remove_matched(folder, &record, TRASH)
}

/// Remove the files of a project that was deleted for good. `server` is the
/// state vector of what the server had. The whole folder stays if it holds a
/// change that the server lacked.
pub fn remove_deleted(folder: &Path, server: Option<&[u8]>) -> Result<Removed> {
    if !folder.is_dir() {
        return Ok(Removed::All);
    }
    project_files::put_back(folder)?;
    let record = read_sync_state_manifest(folder).unwrap_or_default().matched;
    let server = server.and_then(|bytes| StateVector::decode_v1(bytes).ok());
    match (record, server) {
        (Some(record), Some(server)) if record.is_within(&server) => {
            remove_matched(folder, &record, DELETED)
        }
        _ => {
            let (frames, json) = project_files::editable_files(folder);
            if frames.is_empty() && json.is_empty() {
                return Ok(Removed::All);
            }
            left(folder, frames.into_iter().chain(json).collect(), DELETED)
        }
    }
}

const TRASH: &str = "# This project is in Trash\n\n\
    Statecraft could not upload these files, so it has not removed them. Check that they can be \
    read. Statecraft tries again while it is running.\n\n";
const DELETED: &str = "# This project was deleted for good\n\n\
    These files may have changes that were never uploaded, so Statecraft has not removed them. To \
    keep them, import this folder as a new project in the app. If you do not need them, delete \
    this folder.\n\n";

fn left(folder: &Path, files: Vec<String>, why: &str) -> Result<Removed> {
    let list: String = files.iter().map(|f| format!("- `{f}`\n")).collect();
    write_in_folder(&folder.join("_status.md"), format!("{why}{list}").as_bytes())?;
    Ok(Removed::Left(files))
}

fn remove_unchanged(folder: &Path, files: &[(String, String)]) -> Result<()> {
    project_files::remove_unchanged(folder, files).1.map_or(Ok(()), Err)
}

/// Remove every file that holds what `record` says. If a frame's file has to
/// stay, so do the files that describe the project.
fn remove_matched(folder: &Path, record: &Matched, why: &str) -> Result<Removed> {
    remove_unchanged(folder, &project_files::matched_frame_files(record))?;
    let (frames, _) = project_files::editable_files(folder);
    if !frames.is_empty() {
        return left(folder, frames, why);
    }
    remove_unchanged(folder, &project_files::matched_json_files(folder, record))?;
    let (frames, json) = project_files::editable_files(folder);
    if !frames.is_empty() || !json.is_empty() {
        return left(folder, frames.into_iter().chain(json).collect(), why);
    }
    for rel in OWN_FILES.into_iter().chain([SYNC_STATE_FILE]) {
        match std::fs::remove_file(folder.join(rel)) {
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => {
                return Err(err).context(format!("removing {rel}"));
            }
            _ => {}
        }
    }
    remove_empty(&folder.join("states"));
    remove_empty(folder);
    Ok(Removed::All)
}

/// Remove a folder that has nothing in it but the file macOS adds to folders.
fn remove_empty(folder: &Path) {
    let Ok(entries) = std::fs::read_dir(folder) else { return };
    if entries.flatten().all(|e| e.file_name() == ".DS_Store") {
        let _ = std::fs::remove_file(folder.join(".DS_Store"));
        // Fails if something was saved here in the meantime, which is right.
        let _ = std::fs::remove_dir(folder);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::serializer::SyncStateManifest;
    use crate::yjs_schema::{get_meta, get_states};
    use yrs::updates::encoder::Encode;
    use yrs::{Array, Map, MapPrelim, ReadTxn, TextPrelim};

    fn synced() -> (tempfile::TempDir, Doc, Matched) {
        let dir = tempfile::tempdir().unwrap();
        let doc = Doc::new();
        get_meta(&doc).insert(&mut doc.transact_mut(), "name", "Checkout");
        for id in ["cart", "pay"] {
            let states = get_states(&doc);
            let mut tx = doc.transact_mut();
            let map = states.push_back(&mut tx, MapPrelim::from([("id", id), ("name", id)]));
            map.insert(&mut tx, "code", TextPrelim::new(id));
        }
        let (mut record, old) = (None, SyncStateManifest::default());
        let mut cache = HashCache::default();
        let reading =
            project_files::read(&doc, dir.path(), &mut record, &old, Some("g"), &mut cache).unwrap();
        let mut record = record.unwrap();
        project_files::settle(&mut record, reading, &[], None);
        project_files::write(&doc, dir.path(), &mut record, Some("g"), &mut cache).unwrap();
        write_matched(dir.path(), &record).unwrap();
        std::fs::write(dir.path().join("_status.md"), "ok").unwrap();
        (dir, doc, record)
    }

    fn vector(doc: &Doc) -> Vec<u8> {
        doc.transact().state_vector().encode_v1()
    }

    fn files(dir: &Path) -> Vec<String> {
        let mut out: Vec<String> = [dir.to_path_buf(), dir.join("states")]
            .iter()
            .filter_map(|d| std::fs::read_dir(d).ok())
            .flat_map(|d| d.flatten().map(|e| e.file_name().into_string().unwrap()))
            .collect();
        out.sort();
        out
    }

    #[test]
    fn a_folder_that_matches_goes() {
        let (dir, doc, _) = synced();
        std::fs::write(dir.path().join(".DS_Store"), "x").unwrap();
        std::fs::write(dir.path().join("states/.DS_Store"), "x").unwrap();
        assert_eq!(remove_deleted(dir.path(), Some(&vector(&doc))).unwrap(), Removed::All);
        assert!(!dir.path().exists());
    }

    #[test]
    fn other_files_stay_with_their_folder() {
        let (dir, doc, _) = synced();
        std::fs::create_dir(dir.path().join("_trash")).unwrap();
        std::fs::write(dir.path().join("_trash/old.jsx"), "old").unwrap();
        std::fs::write(dir.path().join("notes.txt"), "mine").unwrap();
        assert_eq!(remove_deleted(dir.path(), Some(&vector(&doc))).unwrap(), Removed::All);
        assert_eq!(files(dir.path()), ["_trash", "notes.txt"]);
    }

    #[test]
    fn a_file_with_a_later_edit_stays_and_can_be_imported() {
        let (dir, doc, _) = synced();
        std::fs::write(dir.path().join("states/pay.jsx"), "EDIT").unwrap();
        let done = remove_deleted(dir.path(), Some(&vector(&doc))).unwrap();
        assert_eq!(done, Removed::Left(vec!["states/pay.jsx".into()]));
        assert!(!dir.path().join("states/cart.jsx").exists());
        assert_eq!(std::fs::read_to_string(dir.path().join("states/pay.jsx")).unwrap(), "EDIT");
        for rel in ["project.json", "states/_order.json", "transitions.json"] {
            assert!(dir.path().join(rel).exists(), "{rel}");
        }
        let status = std::fs::read_to_string(dir.path().join("_status.md")).unwrap();
        assert!(status.contains("deleted for good") && status.contains("- `states/pay.jsx`"));
    }

    #[test]
    fn an_edited_json_file_stays() {
        let (dir, doc, record) = synced();
        std::fs::write(dir.path().join("transitions.json"), r#"[{"id":"t","label":"New"}]"#).unwrap();
        std::fs::write(dir.path().join("stickyNotes.json"), "[ half").unwrap();
        let done = remove_matched(dir.path(), &record, TRASH).unwrap();
        assert_eq!(done, Removed::Left(vec!["transitions.json".into(), "stickyNotes.json".into()]));
        drop(doc);
    }

    #[test]
    fn the_whole_folder_stays_if_the_server_lacked_a_change() {
        let (dir, doc, _) = synced();
        let before = files(dir.path());
        let older = Doc::new();
        get_meta(&older).insert(&mut older.transact_mut(), "name", "Checkout");
        for server in [Some(vector(&older)), None, Some(vec![255])] {
            assert!(matches!(remove_deleted(dir.path(), server.as_deref()).unwrap(), Removed::Left(_)));
            assert_eq!(files(dir.path()), before);
        }
        std::fs::remove_file(dir.path().join(SYNC_STATE_FILE)).unwrap();
        let done = remove_deleted(dir.path(), Some(&vector(&doc))).unwrap();
        assert!(matches!(done, Removed::Left(_)), "a folder with no record stays");
    }

    #[test]
    fn a_file_being_removed_when_sync_stopped_is_put_back() {
        let (dir, doc, _) = synced();
        let states = dir.path().join("states");
        std::fs::rename(states.join("pay.jsx"), states.join(".pay.jsx.removing")).unwrap();
        std::fs::write(states.join(".pay.jsx.removing"), "EDIT").unwrap();
        // A newer save is in the place of this one.
        std::fs::write(states.join(".cart.jsx.removing"), "older").unwrap();
        let done = remove_deleted(dir.path(), Some(&vector(&doc))).unwrap();
        assert_eq!(done, Removed::Left(vec!["states/pay.jsx".into()]));
        assert_eq!(std::fs::read_to_string(states.join("pay.jsx")).unwrap(), "EDIT");
        assert!(!states.join(".cart.jsx.removing").exists());
        assert!(!states.join("cart.jsx").exists());
    }
}
