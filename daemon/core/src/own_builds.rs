//! `<state-dir>/own-builds.json`: the result of this computer's own last build
//! of each design system, for the "On this Mac" row.
//!
//! The server's `lastBuild` is shared by every computer that builds a design
//! system, so the row reads this record instead. It is kept on disk so a
//! restart does not leave the row without it. Entries are keyed by design
//! system id, so a design system deleted and created again with the same slug
//! does not inherit the old result, and an entry whose design system is gone
//! is dropped on the next write.
//!
//! The file is readable only by the user. Secret values are removed from the
//! text before it is recorded (see `build_loop`). This computer's paths stay,
//! because only this computer reads the file.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::backend_client::LastBuild;
use crate::locks::lock_recover;

const FILE_NAME: &str = "own-builds.json";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnBuilds {
    /// Design system id to its entry.
    pub builds: BTreeMap<String, OwnBuild>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnBuild {
    pub workspace_id: String,
    pub build: LastBuild,
}

pub fn path() -> Option<PathBuf> {
    crate::auth::state_dir().ok().map(|d| d.join(FILE_NAME))
}

/// The entries for `workspace_id` in the file at `path`, keyed by design
/// system id. Empty when the file is missing or cannot be read.
pub fn load(path: &Path, workspace_id: &str) -> HashMap<String, LastBuild> {
    read(path)
        .builds
        .into_iter()
        .filter(|(_, e)| e.workspace_id == workspace_id)
        .map(|(id, e)| (id, e.build))
        .collect()
}

/// The file at `path`. A file that cannot be parsed is moved to
/// `own-builds.json.corrupt`, with a warning, so the next save does not
/// silently replace every workspace's entries with nothing.
fn read(path: &Path) -> OwnBuilds {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return OwnBuilds::default();
    };
    match serde_json::from_str(&raw) {
        Ok(file) => file,
        Err(err) => {
            let aside = path.with_extension("json.corrupt");
            tracing::warn!(
                "{} could not be read ({err}). Moved it to {} and started a new one.",
                path.display(),
                aside.display()
            );
            let _ = std::fs::rename(path, &aside);
            OwnBuilds::default()
        }
    }
}

/// `file` with the entries for `workspace_id` replaced by `builds`, keeping
/// only the design systems in `known_ids`. Other workspaces' entries stay.
pub fn merge(
    mut file: OwnBuilds,
    workspace_id: &str,
    builds: &HashMap<String, LastBuild>,
    known_ids: &HashSet<String>,
) -> OwnBuilds {
    file.builds.retain(|_, e| e.workspace_id != workspace_id);
    for (id, build) in builds.iter().filter(|(id, _)| known_ids.contains(*id)) {
        file.builds.insert(
            id.clone(),
            OwnBuild { workspace_id: workspace_id.to_string(), build: build.clone() },
        );
    }
    file
}

/// Write `builds` as the entries for `workspace_id` in the file at `path`.
/// Engines for several workspaces share the file, so the read and the write
/// happen under one lock. Atomic, through a temporary file with a unique
/// name, and readable only by the user.
pub fn save(
    path: &Path,
    workspace_id: &str,
    builds: &HashMap<String, LastBuild>,
    known_ids: &HashSet<String>,
) -> Result<()> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = lock_recover(&LOCK);
    let next = merge(read(path), workspace_id, builds, known_ids);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).with_context(|| format!("creating {}", parent.display()))?;
    }
    crate::auth::write_atomic(path, serde_json::to_string_pretty(&next)?.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build(status: &str) -> LastBuild {
        LastBuild {
            attempt_id: String::new(),
            started_at_ms: 1.0,
            phase: "build".into(),
            status: status.into(),
            completed_at_ms: Some(1.0),
            error: None,
            publisher_kind: Some("desktop".into()),
        }
    }

    #[test]
    fn the_record_survives_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let builds = HashMap::from([("ds1".to_string(), build("failed"))]);
        let known = HashSet::from(["ds1".to_string()]);
        save(&path, "ws1", &builds, &known).unwrap();
        assert_eq!(load(&path, "ws1"), builds);
        assert!(load(&path, "ws2").is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn the_file_is_readable_only_by_the_user() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        save(&path, "ws1", &HashMap::from([("ds1".to_string(), build("ok"))]), &HashSet::from(["ds1".to_string()]))
            .unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn a_corrupt_file_is_kept_aside_rather_than_lost() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        std::fs::write(&path, "{ not json").unwrap();
        assert!(load(&path, "ws1").is_empty());
        assert_eq!(std::fs::read_to_string(path.with_extension("json.corrupt")).unwrap(), "{ not json");
    }

    #[test]
    fn a_deleted_design_system_loses_its_record_and_other_workspaces_keep_theirs() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        save(&path, "ws2", &HashMap::from([("other".to_string(), build("ok"))]), &HashSet::from(["other".to_string()]))
            .unwrap();
        let builds = HashMap::from([("gone".to_string(), build("failed")), ("ds1".to_string(), build("ok"))]);
        save(&path, "ws1", &builds, &HashSet::from(["ds1".to_string()])).unwrap();
        assert_eq!(load(&path, "ws1").keys().collect::<Vec<_>>(), vec!["ds1"]);
        assert_eq!(load(&path, "ws2").len(), 1);
    }
}
