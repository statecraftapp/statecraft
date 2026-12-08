//! Pure collision guard for project sync-folder claims.
//!
//! Every synced project materializes at `<sync_root>/<workspace_slug>/<slug>/`,
//! and the [`crate::watcher::EngineRoutes`] map is keyed by that folder. Two
//! projects that resolve to the same folder would both route into one
//! [`crate::sync_engine::SyncEngine`] and materialize into one directory,
//! last-write-wins, silently, with no log.
//!
//! Convex de-dupes slugs at creation (`findAvailableProjectSlug`), so this can't
//! happen through normal project creation. This is defense-in-depth for a
//! duplicate slug reaching the daemon by other means (manual DB edit, import
//! bug, race): the first claimant of a folder wins, and any later collider is
//! reported so the caller can skip it and log loudly rather than clobber.
//!
//! Kept pure (no I/O, no daemon state) so it can be unit-tested in isolation and
//! shared by both the tray reconcile loop and the `statecraft sync` CLI.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// The single definition of where a project's folder lives. Every project sits
/// exactly one level below its workspace, and that flatness lets component
/// projects (issue #164) sync with no daemon change at all.
///
/// One function, because the formula used to exist twice: here, and hardcoded
/// in the CLI's `project create` seed. [`FolderClaim::Available`] requires that
/// detection and use never diverge, and two copies is how that breaks: the CLI
/// would seed `project.json` somewhere the daemon never adopts, and since the
/// writer only prunes inside `states/`, the stray file would persist forever.
pub fn project_folder_path(sync_root: &Path, workspace_slug: &str, slug: &str) -> PathBuf {
    sync_root.join(workspace_slug).join(slug)
}

/// Outcome of checking one project's folder against the already-claimed set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FolderClaim {
    /// The folder is free, so start the engine here. Carries the computed
    /// absolute folder so the caller hands the same path to `SyncEngine::start`
    /// and to the routes map; detection and use must never diverge.
    Available(PathBuf),
    /// The folder is already claimed by `owner_project_id`. Skip this project.
    Collision {
        folder: PathBuf,
        owner_project_id: String,
    },
}

/// Tracks which absolute project folders are already claimed and by whom.
///
/// Seed it with every currently-live engine's `(folder, project_id)`, then
/// [`claim`](Self::claim) each project the caller wants to (re)start. Earlier
/// claims within the same batch are honored too, so two new colliding projects
/// also resolve deterministically, with the first one winning.
#[derive(Debug, Default)]
pub struct FolderClaims {
    by_folder: HashMap<PathBuf, String>,
}

impl FolderClaims {
    pub fn new() -> Self {
        Self {
            by_folder: HashMap::new(),
        }
    }

    /// Record an already-live engine's claim on `folder`. Idempotent for
    /// re-seeds (a folder is only ever owned by one engine in practice).
    pub fn seed(&mut self, folder: PathBuf, project_id: String) {
        self.by_folder.insert(folder, project_id);
    }

    /// Compute `<sync_root>/<workspace_slug>/<slug>` and try to claim it for
    /// `project_id`. On success the folder is recorded so later calls collide;
    /// on collision nothing is mutated and the existing owner is reported.
    pub fn claim(
        &mut self,
        sync_root: &Path,
        workspace_slug: &str,
        slug: &str,
        project_id: &str,
    ) -> FolderClaim {
        let folder = project_folder_path(sync_root, workspace_slug, slug);
        match self.by_folder.get(&folder) {
            Some(owner) => FolderClaim::Collision {
                folder,
                owner_project_id: owner.clone(),
            },
            None => {
                self.by_folder.insert(folder.clone(), project_id.to_string());
                FolderClaim::Available(folder)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> PathBuf {
        PathBuf::from("/sync")
    }

    #[test]
    fn two_projects_same_folder_second_collides() {
        let mut claims = FolderClaims::new();
        let first = claims.claim(&root(), "acme", "checkout", "p1");
        assert_eq!(
            first,
            FolderClaim::Available(root().join("acme").join("checkout"))
        );
        let second = claims.claim(&root(), "acme", "checkout", "p2");
        assert_eq!(
            second,
            FolderClaim::Collision {
                folder: root().join("acme").join("checkout"),
                owner_project_id: "p1".to_string(),
            }
        );
    }

    #[test]
    fn three_projects_only_genuine_clash_flagged() {
        let mut claims = FolderClaims::new();
        assert!(matches!(
            claims.claim(&root(), "acme", "checkout", "p1"),
            FolderClaim::Available(_)
        ));
        assert!(matches!(
            claims.claim(&root(), "acme", "settings", "p2"),
            FolderClaim::Available(_)
        ));
        // p3 collides with p1, not p2.
        assert_eq!(
            claims.claim(&root(), "acme", "checkout", "p3"),
            FolderClaim::Collision {
                folder: root().join("acme").join("checkout"),
                owner_project_id: "p1".to_string(),
            }
        );
    }

    #[test]
    fn all_distinct_folders_pass_through() {
        let mut claims = FolderClaims::new();
        for (ws, slug, id) in [
            ("acme", "checkout", "p1"),
            ("acme", "settings", "p2"),
            ("globex", "checkout", "p3"), // same slug, different workspace → distinct folder
        ] {
            assert_eq!(
                claims.claim(&root(), ws, slug, id),
                FolderClaim::Available(root().join(ws).join(slug))
            );
        }
    }

    #[test]
    fn seeded_live_engine_blocks_a_later_add() {
        let mut claims = FolderClaims::new();
        claims.seed(root().join("acme").join("checkout"), "live1".to_string());
        assert_eq!(
            claims.claim(&root(), "acme", "checkout", "p2"),
            FolderClaim::Collision {
                folder: root().join("acme").join("checkout"),
                owner_project_id: "live1".to_string(),
            }
        );
    }
}
