//! One folder-sync process per machine, and one per sync folder.
//!
//! The desktop app and `statecraft sync` each run a full set of sync engines
//! over the sync folder. Two of them at once means two writers to every
//! project folder and two pushes of every edit, each from its own Y.Doc, which
//! is how a project ends up with every state twice. So both take an exclusive
//! `flock` on `<state-dir>/sync.lock` before starting an engine and hold it for
//! the life of the process. The kernel drops it when the process exits, by any
//! route, so a crash cannot leave it held.
//!
//! A second lock, `.statecraft-sync.lock` in the sync folder, covers two
//! installations with separate settings that use the same folder.
//!
//! The file also records who holds it (pid and folder), so the loser can say
//! "sync is running in pid N" rather than only "busy".

use std::fs::{File, OpenOptions, TryLockError};
#[cfg(unix)]
use std::io::{Read, Seek, SeekFrom, Write};
#[cfg(not(unix))]
use std::io::Read;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

const FILE_NAME: &str = "sync.lock";
const FOLDER_FILE_NAME: &str = ".statecraft-sync.lock";

/// Who holds the lock, as recorded in the file.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Holder {
    pub pid: u32,
    #[serde(default)]
    pub folder: Option<String>,
}

/// The lock is held by another process.
#[derive(Debug, Clone)]
pub struct Held {
    pub holder: Option<Holder>,
}

impl std::fmt::Display for Held {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.holder {
            Some(Holder { pid, folder: Some(folder) }) => {
                write!(f, "sync is running in pid {pid} (folder {folder})")
            }
            Some(Holder { pid, folder: None }) => write!(f, "sync is running in pid {pid}"),
            None => write!(f, "sync is running in another process"),
        }
    }
}

impl std::error::Error for Held {}

/// An exclusive claim on folder sync for this machine. Released on drop.
#[derive(Debug)]
pub struct SyncLock {
    #[allow(dead_code)]
    file: File,
    #[cfg(not(unix))]
    path: PathBuf,
    recorded: Option<Option<PathBuf>>,
}

#[cfg(not(unix))]
fn holder_path_for(lock_path: &Path) -> PathBuf {
    let mut os = lock_path.as_os_str().to_os_string();
    os.push(".holder");
    PathBuf::from(os)
}

pub fn lock_path() -> Result<PathBuf> {
    Ok(crate::auth::state_dir()?.join(FILE_NAME))
}

/// Take the lock without waiting. `Err` carries [`Held`] when another process
/// has it (downcast to tell that apart from an I/O failure).
pub fn try_acquire(folder: Option<&Path>) -> Result<SyncLock> {
    try_acquire_at(&lock_path()?, folder)
}

/// Take the lock inside the sync folder. `None` when the drive has no locks, as
/// on some network drives: sync works there without this protection.
pub fn try_acquire_folder(folder: &Path) -> Result<Option<SyncLock>> {
    match try_acquire_at(&folder.join(FOLDER_FILE_NAME), Some(folder)) {
        Ok(lock) => Ok(Some(lock)),
        Err(err) if err.downcast_ref::<Held>().is_some() => Err(err),
        Err(err) => {
            tracing::warn!("no lock on the sync folder: {err:#}");
            Ok(None)
        }
    }
}

pub fn try_acquire_at(path: &Path, folder: Option<&Path>) -> Result<SyncLock> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
    }
    // Not truncated on open: until the lock is ours, the contents belong to
    // whoever holds it, and they are what the error message reports.
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .with_context(|| format!("opening {}", path.display()))?;
    match file.try_lock() {
        Ok(()) => {
            let mut lock = SyncLock {
                file,
                #[cfg(not(unix))]
                path: path.to_path_buf(),
                recorded: None,
            };
            lock.record(folder);
            Ok(lock)
        }
        Err(TryLockError::WouldBlock) => Err(anyhow::Error::new(Held {
            holder: read_holder_at(path),
        })),
        Err(TryLockError::Error(err)) => {
            Err(anyhow::anyhow!("locking {}: {err}", path.display()))
        }
    }
}

impl SyncLock {
    /// Rewrite the holder record, e.g. after the sync folder changed.
    /// Best-effort: the record is for messages, the lock is the file lock.
    pub fn record(&mut self, folder: Option<&Path>) {
        let wanted = folder.map(Path::to_path_buf);
        if self.recorded.as_ref() == Some(&wanted) {
            return;
        }
        self.recorded = Some(wanted);
        let holder = Holder {
            pid: std::process::id(),
            folder: folder.map(|p| p.display().to_string()),
        };
        let Ok(body) = serde_json::to_string(&holder) else {
            return;
        };
        #[cfg(unix)]
        {
            let f: &mut File = &mut self.file;
            let _ = f.set_len(0);
            let _ = f.seek(SeekFrom::Start(0));
            let _ = f.write_all(body.as_bytes());
            let _ = f.flush();
        }
        #[cfg(not(unix))]
        {
            // Windows mandatory file locks prevent other processes from reading
            // the locked file, so store holder metadata in a companion file.
            let _ = std::fs::write(holder_path_for(&self.path), body.as_bytes());
        }
    }
}

/// Who holds the lock right now, or `None` when nobody does. Takes and drops
/// the lock to find out, so it never reports a stale record as a holder.
pub fn current_holder() -> Option<Holder> {
    let path = lock_path().ok()?;
    if !path.exists() {
        return None;
    }
    let file = OpenOptions::new().read(true).write(true).open(&path).ok()?;
    match file.try_lock() {
        Ok(()) => None,
        Err(_) => read_holder_at(&path),
    }
}

fn read_holder_at(path: &Path) -> Option<Holder> {
    let mut raw = String::new();
    #[cfg(unix)]
    let read_path = path;
    #[cfg(not(unix))]
    let read_path = &holder_path_for(path);
    File::open(read_path).ok()?.read_to_string(&mut raw).ok()?;
    serde_json::from_str(raw.trim()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_claim_is_refused_and_names_the_holder() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sync.lock");
        let folder = dir.path().join("Statecraft");
        let _first = try_acquire_at(&path, Some(&folder)).expect("first claim");

        let err = try_acquire_at(&path, None).expect_err("second claim must fail");
        let held = err.downcast_ref::<Held>().expect("a Held error");
        let holder = held.holder.clone().expect("holder recorded");
        assert_eq!(holder.pid, std::process::id());
        assert_eq!(holder.folder.as_deref(), Some(folder.display().to_string().as_str()));
        assert!(held.to_string().starts_with(&format!("sync is running in pid {}", std::process::id())));
    }

    #[test]
    fn the_lock_is_free_again_once_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sync.lock");
        drop(try_acquire_at(&path, None).unwrap());
        try_acquire_at(&path, None).expect("free after drop");
    }

    #[test]
    fn one_folder_has_one_sync_process() {
        let dir = tempfile::tempdir().unwrap();
        let first = try_acquire_folder(dir.path()).unwrap().expect("a lock");
        let err = try_acquire_folder(dir.path()).expect_err("already syncing");
        assert!(err.downcast_ref::<Held>().is_some());
        drop(first);
        assert!(try_acquire_folder(dir.path()).unwrap().is_some());
    }

    #[test]
    fn re_recording_replaces_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sync.lock");
        let mut lock = try_acquire_at(&path, Some(Path::new("/a/long/original/folder"))).unwrap();
        lock.record(Some(Path::new("/b")));
        let holder = read_holder_at(&path).unwrap();
        assert_eq!(holder.folder.as_deref(), Some("/b"));
    }
}
