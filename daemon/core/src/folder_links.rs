//! Which folder belongs to which project.
//!
//! A folder belongs to a project by ID. Its name is only a label, chosen once
//! from the project's name. Two records hold each link, and either can repair
//! the other:
//!
//! - `sync-folders.json` in the settings folder. It survives when a project
//!   folder is deleted.
//! - `.sync-state.json` in the project folder. It survives when the project
//!   folder is moved or the settings are lost.
//!
//! The sync folder has a marker file with a random ID. Links are stored against
//! that ID, so they still match when the whole sync folder moves. If the marker
//! disappears, the folder was replaced or emptied, and sync pauses.
//!
//! A folder without a link is never written to, moved or removed.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::serializer::{self, atomic_write, name_key, FolderIds};

/// The file that marks a sync folder.
pub const MARKER_FILE: &str = ".statecraft-sync.json";
const LINKS_FILE: &str = "sync-folders.json";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Marker {
    id: String,
    #[serde(default)]
    workspaces: Vec<WorkspaceLink>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceLink {
    server_id: String,
    workspace_id: String,
    /// The workspace's slug when the folder was last named.
    slug: String,
    folder: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectLink {
    /// The ID in the sync folder's marker.
    root_id: String,
    server_id: String,
    project_id: String,
    /// The project's slug when the folder was last named.
    slug: String,
    /// Relative to the sync folder, with `/` between names.
    folder: String,
    /// Set when the project is in Trash or deleted for good.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    removal: Option<Removal>,
    /// Which folder on disk it is, from [`folder_id`]. A copy of the folder has
    /// the same project ID, and another one of these.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    disk_id: Option<String>,
}

/// How far sync is with removing a project's files.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Removal {
    /// Some may be gone. The person did not delete them.
    Started,
    /// Anything in the folder now is left alone.
    Done,
}

/// A linked folder whose project is not in the project list.
#[derive(Debug, Clone)]
pub struct Unlisted {
    pub project_id: String,
    pub folder: PathBuf,
    pub removal: Option<Removal>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Links {
    /// Marker ID last seen at each sync folder path.
    #[serde(default)]
    roots: BTreeMap<String, String>,
    #[serde(default)]
    projects: Vec<ProjectLink>,
    /// Folders that became new projects. They are not offered again.
    #[serde(default)]
    imported: Vec<ImportedFolder>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportedFolder {
    root_id: String,
    folder: String,
}

/// What is known about the folders of a sync folder, by lower-case path.
#[derive(Debug, Default)]
pub struct LinkedFolders {
    /// Folder to `(server ID, project ID)`.
    pub owners: HashMap<String, (String, String)>,
    /// Folders that sync may still change or remove.
    pub in_use: HashSet<String>,
    pub imported: HashSet<String>,
}

/// A project that needs a folder.
#[derive(Debug, Clone)]
pub struct Wanted<'a> {
    pub project_id: &'a str,
    pub workspace_id: &'a str,
    pub workspace_slug: &'a str,
    pub slug: &'a str,
}

/// What the server lists now. Links to anything else keep their folder, but a
/// link whose folder is gone gives its name back.
#[derive(Debug, Default)]
pub struct Live {
    pub workspace_ids: HashSet<String>,
    pub project_ids: HashSet<String>,
    /// Projects in Trash keep their folder's name for a restore.
    pub trashed_ids: HashSet<String>,
    /// `(workspace ID, slug)` of every project. A numbered name never takes a
    /// name that another project has as its own.
    pub project_slugs: HashSet<(String, String)>,
}

/// The links of one sync folder for one server, held under a lock between
/// processes until it is dropped.
pub struct FolderLinks {
    root: PathBuf,
    server_id: String,
    links_path: PathBuf,
    marker: Marker,
    links: Links,
    saved_marker: Option<Marker>,
    saved_links: Links,
    _lock: Option<std::fs::File>,
}

fn links_path() -> Result<PathBuf> {
    Ok(crate::auth::state_dir()?.join(LINKS_FILE))
}

/// Is `folder` inside a sync folder that still has its marker?
pub fn in_sync_folder(folder: &Path) -> bool {
    folder.ancestors().skip(1).any(|a| a.join(MARKER_FILE).is_file())
}

/// The person chose `root` as the sync folder. If it has no marker, they accept
/// it as a new one, so sync stops waiting for the old one to return.
pub fn accept_folder(root: &Path) -> Result<()> {
    accept_folder_at(&links_path()?, root)
}

fn accept_folder_at(links_path: &Path, root: &Path) -> Result<()> {
    if root.join(MARKER_FILE).exists() {
        return Ok(());
    }
    let _lock = lock(links_path);
    let mut links = read_links(links_path);
    if links.roots.remove(&root_key(root)).is_some() {
        write_json(links_path, &links)?;
    }
    Ok(())
}

/// The folder of a project, or `None` when sync has not made one.
pub fn find_project_folder(root: &Path, project_id: &str) -> Option<PathBuf> {
    find_project_folder_at(&links_path().ok()?, root, project_id)
}

fn find_project_folder_at(links_path: &Path, root: &Path, project_id: &str) -> Option<PathBuf> {
    if let Some(marker) = read_marker(root).ok().flatten() {
        let links = read_links(links_path);
        let linked = links
            .projects
            .iter()
            .filter(|l| l.root_id == marker.id && l.project_id == project_id)
            .map(|l| root.join(&l.folder))
            .find(|p| p.is_dir() && !belongs_to_another(&serializer::read_folder_ids(p), project_id));
        if linked.is_some() {
            return linked;
        }
    }
    scan(root)
        .into_iter()
        .find(|(_, ids)| ids.project_id.as_deref() == Some(project_id))
        .map(|(rel, _)| root.join(rel))
}

pub fn linked_folders(root: &Path) -> LinkedFolders {
    match (read_marker(root), links_path()) {
        (Ok(Some(marker)), Ok(path)) => {
            let links = read_links(&path);
            LinkedFolders {
                in_use: links
                    .projects
                    .iter()
                    .filter(|l| l.root_id == marker.id && l.removal != Some(Removal::Done))
                    .map(|l| name_key(&l.folder))
                    .collect(),
                owners: links
                    .projects
                    .into_iter()
                    .filter(|l| l.root_id == marker.id)
                    .map(|l| (name_key(&l.folder), (l.server_id, l.project_id)))
                    .collect(),
                imported: links
                    .imported
                    .into_iter()
                    .filter(|i| i.root_id == marker.id)
                    .map(|i| name_key(&i.folder))
                    .collect(),
            }
        }
        _ => LinkedFolders::default(),
    }
}

/// Is `folder` the folder of a project that syncs? Deleting it would move that
/// project to Trash.
pub fn is_in_use(root: &Path, folder: &Path) -> bool {
    let (Ok(root), Ok(folder)) = (root.canonicalize(), folder.canonicalize()) else {
        return false;
    };
    folder.strip_prefix(&root).is_ok_and(|rel| {
        linked_folders(&root).in_use.contains(&name_key(&rel.display().to_string()))
    })
}

/// `folder` became a new project. A folder outside the sync folder is never
/// offered, so there is nothing to record.
pub fn mark_imported(root: &Path, folder: &Path) -> Result<()> {
    let (Ok(root), Ok(folder)) = (root.canonicalize(), folder.canonicalize()) else {
        return Ok(());
    };
    let (Ok(rel), Some(marker)) = (folder.strip_prefix(&root), read_marker(&root)?) else {
        return Ok(());
    };
    let path = links_path()?;
    let _lock = lock(&path);
    let mut links = read_links(&path);
    let entry = ImportedFolder { root_id: marker.id, folder: rel.display().to_string() };
    if !links.imported.contains(&entry) {
        links.imported.push(entry);
        write_json(&path, &links)?;
    }
    Ok(())
}

/// The folder of a workspace. `slug` is the answer when no link exists yet.
pub fn find_workspace_folder(root: &Path, workspace_id: &str, slug: &str) -> PathBuf {
    let linked = read_marker(root).ok().flatten().and_then(|m| {
        m.workspaces.into_iter().find(|w| w.workspace_id == workspace_id).map(|w| w.folder)
    });
    root.join(linked.unwrap_or_else(|| slug.to_string()))
}

impl FolderLinks {
    /// Open the links of the sync folder `root`. Makes the marker the first
    /// time. Fails when a folder that had a marker has none.
    pub fn open(root: &Path, server_id: &str) -> Result<Self> {
        Self::open_at(&links_path()?, root, server_id)
    }

    fn open_at(links_path: &Path, root: &Path, server_id: &str) -> Result<Self> {
        if !root.is_dir() {
            bail!("the sync folder {} does not exist", root.display());
        }
        let lock = lock(links_path);
        let links = read_links(links_path);
        let known = links.roots.get(&root_key(root)).cloned();
        let saved_marker = read_marker(root)?;
        let marker = match (&saved_marker, known) {
            (Some(marker), _) if !marker.id.is_empty() => marker.clone(),
            // The marker is there but damaged. The folder is the same one.
            (Some(_), known) => Marker {
                id: known.unwrap_or_else(new_id),
                workspaces: Vec::new(),
            },
            (None, Some(_)) => bail!(
                "Your sync folder, {}, was replaced or emptied: its {MARKER_FILE} file is missing. \
                 Syncing is paused. Put the folder back, or choose it again to start from \
                 what is in the app.",
                root.display()
            ),
            (None, None) => Marker { id: new_id(), workspaces: Vec::new() },
        };
        let mut out = Self {
            root: root.to_path_buf(),
            server_id: server_id.to_string(),
            links_path: links_path.to_path_buf(),
            saved_links: links.clone(),
            links,
            marker,
            saved_marker,
            _lock: lock,
        };
        out.links.roots.insert(root_key(root), out.marker.id.clone());
        out.save()?;
        Ok(out)
    }

    /// Write what changed. The marker comes first: links mean nothing without it.
    fn save(&mut self) -> Result<()> {
        if self.saved_marker.as_ref() != Some(&self.marker) {
            write_json(&self.root.join(MARKER_FILE), &self.marker)?;
            self.saved_marker = Some(self.marker.clone());
        }
        if self.saved_links != self.links {
            write_json(&self.links_path, &self.links)?;
            self.saved_links = self.links.clone();
        }
        Ok(())
    }

    fn project(&self, project_id: &str) -> Option<usize> {
        self.links.projects.iter().position(|l| {
            l.root_id == self.marker.id
                && l.server_id == self.server_id
                && l.project_id == project_id
        })
    }

    /// Has the project been renamed since its folder was named, or does it have
    /// no link? Choosing the sync folder again can drop the links.
    pub fn needs_link(&self, project_id: &str, slug: &str) -> bool {
        self.project(project_id).is_none_or(|i| self.links.projects[i].slug != slug)
    }

    /// Give one workspace a folder, and change no other link.
    pub fn link_new_workspace(&mut self, id: &str, slug: &str) -> Result<()> {
        let live = Live {
            workspace_ids: self.marker.workspaces.iter().map(|w| w.workspace_id.clone()).collect(),
            ..Live::default()
        };
        self.link_workspaces(&[(id, slug)], &live, false).map(|_| ())
    }

    /// Give every workspace a folder. With `may_move`, a folder named after the
    /// old slug follows a rename. Only safe while nothing is syncing.
    pub fn link_workspaces(
        &mut self,
        wanted: &[(&str, &str)],
        live: &Live,
        may_move: bool,
    ) -> Result<HashMap<String, PathBuf>> {
        let (server, root) = (self.server_id.clone(), self.root.clone());
        self.marker.workspaces.retain(|w| {
            w.server_id != server
                || live.workspace_ids.contains(&w.workspace_id)
                || holds_files(&root.join(&w.folder))
        });
        for (id, slug) in wanted {
            if !is_plain_name(slug) {
                tracing::error!("workspace {id} has the name {slug:?}, which cannot be a folder");
                continue;
            }
            let at = self
                .marker
                .workspaces
                .iter()
                .position(|w| w.server_id == self.server_id && w.workspace_id == *id);
            let Some(at) = at else {
                let folder = self.free_workspace_name(slug);
                self.marker.workspaces.push(WorkspaceLink {
                    server_id: self.server_id.clone(),
                    workspace_id: id.to_string(),
                    slug: slug.to_string(),
                    folder,
                });
                continue;
            };
            let link = self.marker.workspaces[at].clone();
            if may_move && link.slug != *slug {
                self.marker.workspaces[at].slug = slug.to_string();
                if is_name_for(&link.folder, &link.slug) {
                    let to = self.free_workspace_name(slug);
                    let moved = !holds_files(&self.root.join(&to))
                        && rename_folder(&self.root.join(&link.folder), &self.root.join(&to));
                    if moved {
                        let old = format!("{}/", link.folder);
                        for p in &mut self.links.projects {
                            if p.root_id == self.marker.id {
                                if let Some(rest) = p.folder.strip_prefix(&old) {
                                    p.folder = format!("{to}/{rest}");
                                }
                            }
                        }
                        self.marker.workspaces[at].folder = to;
                    }
                }
            }
        }
        self.save()?;
        Ok(self
            .marker
            .workspaces
            .iter()
            .filter(|w| w.server_id == self.server_id)
            .map(|w| (w.workspace_id.clone(), self.root.join(&w.folder)))
            .collect())
    }

    /// A workspace folder also holds folders that nobody has linked, so an
    /// existing folder is used unless another workspace has it.
    fn free_workspace_name(&self, slug: &str) -> String {
        let taken: HashSet<String> =
            self.marker.workspaces.iter().map(|w| name_key(&w.folder)).collect();
        numbered(slug).find(|n| !taken.contains(&name_key(n))).expect("endless names")
    }

    /// Give each wanted project a folder, and record the link in both places.
    /// Nothing may be syncing these projects. `live` is `None` when the caller
    /// has no full list, and then no old link is dropped.
    pub fn link_projects(
        &mut self,
        wanted: &[Wanted<'_>],
        live: Option<&Live>,
    ) -> Result<HashMap<String, PathBuf>> {
        if let Some(live) = live {
            let (root, root_id, server) =
                (self.root.clone(), self.marker.id.clone(), self.server_id.clone());
            self.links.projects.retain(|l| {
                l.root_id != root_id
                    || l.server_id != server
                    || live.project_ids.contains(&l.project_id)
                    || live.trashed_ids.contains(&l.project_id)
                    || holds_files(&root.join(&l.folder))
            });
        }

        // Folders that exist come first, so a new name never takes one of them.
        let mut unplaced: Vec<&Wanted<'_>> = Vec::new();
        let mut found: Option<Vec<(String, FolderIds)>> = None;
        for w in wanted {
            let recorded = self.project(w.project_id);
            if let Some(i) = recorded {
                if self.is_linked_folder(&self.links.projects[i]) {
                    self.follow_rename(i, w, live);
                    continue;
                }
            }
            let folders = found.get_or_insert_with(|| scan(&self.root));
            if let Some(folder) = self.find_by_id(folders, w) {
                tracing::info!("project {} is in the folder {folder}", w.project_id);
                self.set_folder(w, folder);
                continue;
            }
            if let Some(i) = recorded {
                // The folder was deleted. It comes back where it was, unless
                // something else is there now.
                if !holds_files(&self.root.join(&self.links.projects[i].folder)) {
                    self.follow_rename(i, w, live);
                    continue;
                }
                self.links.projects.remove(i);
            }
            unplaced.push(w);
        }
        for w in unplaced {
            if !is_plain_name(w.slug) || !is_plain_name(w.workspace_slug) {
                tracing::error!(
                    "project {} has the name {:?}, which cannot be a folder. It does not sync.",
                    w.project_id,
                    w.slug
                );
                continue;
            }
            let parent = self.workspace_name(w);
            let folder = self.free_project_name(&parent, w, live);
            if folder != format!("{parent}/{}", w.slug) {
                tracing::info!(
                    "project {} syncs to {folder}, because {parent}/{} is in use",
                    w.project_id,
                    w.slug
                );
            }
            self.set_folder(w, folder);
        }
        self.save()?;

        let mut out = HashMap::new();
        for w in wanted {
            let Some(i) = self.project(w.project_id) else { continue };
            let path = self.root.join(&self.links.projects[i].folder);
            if self.links.projects[i].removal.take().is_some() {
                crate::project_files::forget_missing(&path)
                    .with_context(|| format!("restoring {}", path.display()))?;
            }
            serializer::write_folder_ids(&path, &self.server_id, w.project_id)
                .with_context(|| format!("linking {}", path.display()))?;
            self.links.projects[i].disk_id = folder_id(&path);
            out.insert(w.project_id.to_string(), path);
        }
        self.save()?;
        Ok(out)
    }

    /// Links to projects that are not in `listed`. That alone never means that a
    /// project was deleted: ask the server.
    pub fn unlisted(&self, listed: &HashSet<String>) -> Vec<Unlisted> {
        self.links
            .projects
            .iter()
            .filter(|l| l.root_id == self.marker.id && l.server_id == self.server_id)
            .filter(|l| !listed.contains(&l.project_id))
            .map(|l| Unlisted {
                project_id: l.project_id.clone(),
                folder: self.root.join(&l.folder),
                removal: l.removal,
            })
            .collect()
    }

    /// Projects in `listed` whose folder is gone, and is nowhere else in the sync
    /// folder. A person deleted it, unless it comes back in a moment.
    pub fn missing(&self, listed: &HashSet<String>) -> HashSet<String> {
        let mut gone: Vec<&ProjectLink> = self
            .links
            .projects
            .iter()
            .filter(|l| l.root_id == self.marker.id && l.server_id == self.server_id)
            .filter(|l| l.removal.is_none() && listed.contains(&l.project_id))
            .filter(|l| {
                std::fs::symlink_metadata(self.root.join(&l.folder))
                    .is_err_and(|err| err.kind() == std::io::ErrorKind::NotFound)
            })
            .collect();
        if !gone.is_empty() {
            let folders = scan(&self.root);
            gone.retain(|l| {
                !folders.iter().any(|(rel, ids)| {
                    ids.project_id.as_ref() == Some(&l.project_id)
                        && !self.is_foreign(ids, &l.project_id)
                        && self.is_same_folder(l, rel)
                })
            });
        }
        gone.into_iter().map(|l| l.project_id.clone()).collect()
    }

    pub fn set_removal(&mut self, project_ids: &[String], removal: Removal) -> Result<()> {
        for id in project_ids {
            if let Some(i) = self.project(id) {
                self.links.projects[i].removal = Some(removal);
            }
        }
        self.save()
    }

    fn workspace_name(&self, w: &Wanted<'_>) -> String {
        self.marker
            .workspaces
            .iter()
            .find(|l| l.server_id == self.server_id && l.workspace_id == w.workspace_id)
            .map(|l| l.folder.clone())
            .unwrap_or_else(|| w.workspace_slug.to_string())
    }

    fn set_folder(&mut self, w: &Wanted<'_>, folder: String) {
        let link = ProjectLink {
            root_id: self.marker.id.clone(),
            server_id: self.server_id.clone(),
            project_id: w.project_id.to_string(),
            slug: w.slug.to_string(),
            folder,
            // Files that sync removed are still gone after the folder moves.
            removal: self.project(w.project_id).and_then(|i| self.links.projects[i].removal),
            disk_id: None,
        };
        match self.project(w.project_id) {
            Some(i) => self.links.projects[i] = link,
            None => self.links.projects.push(link),
        }
    }

    fn is_foreign(&self, ids: &FolderIds, project_id: &str) -> bool {
        belongs_to_another(ids, project_id)
            || ids.server_id.as_ref().is_some_and(|s| *s != self.server_id)
    }

    /// Is the folder at the link's path still the project's? A person can delete
    /// it and make another with the same name. That one is theirs.
    fn is_linked_folder(&self, link: &ProjectLink) -> bool {
        let path = self.root.join(&link.folder);
        if !path.is_dir() {
            return false;
        }
        let ids = serializer::read_folder_ids(&path);
        if ids.project_id.is_some() || !holds_files(&path) {
            return !self.is_foreign(&ids, &link.project_id);
        }
        match &link.disk_id {
            Some(id) => folder_id(&path).as_ref() == Some(id),
            None => link.removal.is_none(),
        }
    }

    /// Is the folder at `rel` the one in `link`, after a move? A copy is not, so
    /// it is left alone when the original is deleted.
    fn is_same_folder(&self, link: &ProjectLink, rel: &str) -> bool {
        link.disk_id.is_none() || folder_id(&self.root.join(rel)) == link.disk_id
    }

    /// The folder on disk that names this project. If there is no link yet, a
    /// copy could be found too, so prefer the one with the project's own name.
    fn find_by_id(&self, folders: &[(String, FolderIds)], w: &Wanted<'_>) -> Option<String> {
        let usual = format!("{}/{}", self.workspace_name(w), w.slug);
        let linked = self.linked_folders(Some(w.project_id));
        let link = self.project(w.project_id).map(|i| &self.links.projects[i]);
        folders
            .iter()
            .filter(|(rel, ids)| {
                ids.project_id.as_deref() == Some(w.project_id)
                    && !self.is_foreign(ids, w.project_id)
                    && !linked.contains(&name_key(rel))
                    && link.is_none_or(|l| self.is_same_folder(l, rel))
            })
            .map(|(rel, _)| rel)
            .min_by_key(|rel| (**rel != usual, !rel.split('/').all(is_plain_name), rel.len(), rel.as_str()))
            .cloned()
    }

    /// Every linked folder here, for any server. Lower case, because a Mac
    /// treats `Checkout` and `checkout` as one folder.
    fn linked_folders(&self, except: Option<&str>) -> HashSet<String> {
        self.links
            .projects
            .iter()
            .filter(|l| l.root_id == self.marker.id)
            .filter(|l| l.server_id != self.server_id || Some(l.project_id.as_str()) != except)
            .map(|l| name_key(&l.folder))
            .collect()
    }

    fn free_project_name(&self, parent: &str, w: &Wanted<'_>, live: Option<&Live>) -> String {
        let linked = self.linked_folders(Some(w.project_id));
        numbered(w.slug)
            .filter(|name| {
                name == w.slug
                    || !live.is_some_and(|l| {
                        l.project_slugs.contains(&(w.workspace_id.to_string(), name.clone()))
                    })
            })
            .map(|name| format!("{parent}/{name}"))
            .find(|rel| {
                !linked.contains(&name_key(&rel)) && !holds_files(&self.root.join(rel))
            })
            .expect("endless names")
    }

    /// A folder that still has the name Statecraft gave it follows the project's
    /// new name. One that the person named keeps its name.
    fn follow_rename(&mut self, i: usize, w: &Wanted<'_>, live: Option<&Live>) {
        let link = self.links.projects[i].clone();
        // A caller without the full list is not sync, and sync may be using the
        // folder.
        if link.slug == w.slug || live.is_none() {
            return;
        }
        self.links.projects[i].slug = w.slug.to_string();
        let Some((parent, leaf)) = link.folder.rsplit_once('/') else { return };
        if !is_name_for(leaf, &link.slug) || !is_plain_name(w.slug) {
            return;
        }
        let to = self.free_project_name(parent, w, live);
        let from = self.root.join(&link.folder);
        if !from.exists() || rename_folder(&from, &self.root.join(&to)) {
            tracing::info!("project {} moved from {} to {to}", w.project_id, link.folder);
            self.links.projects[i].folder = to;
        }
    }
}

/// Names a folder on disk. It stays the same when the folder is renamed, and a
/// copy has another one. `None` where the system has no such ID.
fn folder_id(path: &Path) -> Option<String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = std::fs::metadata(path).ok()?;
        // Linux gives the number of a deleted folder to a new one.
        let made = meta.created().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
        Some(format!("{}-{}", meta.ino(), made.map_or(0, |d| d.as_nanos())))
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
        };
        let file = std::fs::OpenOptions::new()
            .access_mode(0)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
            .ok()?;
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: `file` is an open Win32 directory handle and `info` is a valid out-pointer.
        let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut info) };
        if ok == 0 {
            return None;
        }
        let index = ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64);
        let created = ((info.ftCreationTime.dwHighDateTime as u64) << 32)
            | (info.ftCreationTime.dwLowDateTime as u64);
        Some(format!("{:x}-{:x}-{:x}", info.dwVolumeSerialNumber, index, created))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        None
    }
}

fn belongs_to_another(ids: &FolderIds, project_id: &str) -> bool {
    ids.project_id.as_ref().is_some_and(|p| p != project_id)
}

/// `checkout`, `checkout-2`, `checkout-3` and so on.
fn numbered(slug: &str) -> impl Iterator<Item = String> + '_ {
    std::iter::once(slug.to_string()).chain((2..).map(move |n: u64| format!("{slug}-{n}")))
}

/// Is `name` the name Statecraft would give a folder for `slug`?
fn is_name_for(name: &str, slug: &str) -> bool {
    match name.strip_prefix(slug) {
        Some("") => true,
        Some(rest) => rest
            .strip_prefix('-')
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())),
        None => false,
    }
}

/// Names that start with `_` or `.` are Statecraft's own or hidden.
fn is_plain_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with(['.', '_'])
        && !name.contains(['/', '\\', '\0'])
}

/// Is there anything at `path` that a person could lose? An empty folder, or
/// one that only holds the file macOS adds to folders, has nothing in it.
fn is_os_folder_junk(name: &std::ffi::OsStr) -> bool {
    name == ".DS_Store"
        || name.eq_ignore_ascii_case("Thumbs.db")
        || name.eq_ignore_ascii_case("desktop.ini")
}

fn holds_files(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Err(err) => err.kind() != std::io::ErrorKind::NotFound,
        Ok(meta) if !meta.is_dir() => true,
        Ok(_) => match std::fs::read_dir(path) {
            Ok(entries) => entries
                .into_iter()
                .any(|e| e.map(|e| !is_os_folder_junk(&e.file_name())).unwrap_or(true)),
            Err(_) => true,
        },
    }
}

/// Rename within the sync folder. `false`, with nothing changed, if it fails.
fn rename_folder(from: &Path, to: &Path) -> bool {
    if holds_files(to) {
        return false;
    }
    // Replacing an empty folder fails when it holds OS metadata files.
    for junk in [".DS_Store", "Thumbs.db", "desktop.ini"] {
        let p = to.join(junk);
        #[cfg(windows)]
        if let Ok(meta) = std::fs::symlink_metadata(&p) {
            let mut perms = meta.permissions();
            if perms.readonly() {
                perms.set_readonly(false);
                let _ = std::fs::set_permissions(&p, perms);
            }
        }
        let _ = std::fs::remove_file(&p);
    }
    // On Windows, `std::fs::rename` fails with ERROR_ACCESS_DENIED when the
    // destination already exists as an empty directory.
    #[cfg(windows)]
    if to.exists() {
        let _ = std::fs::remove_dir(to);
    }
    match std::fs::rename(from, to) {
        Ok(()) => true,
        Err(err) => {
            tracing::warn!("renaming {} to {} failed: {err}", from.display(), to.display());
            false
        }
    }
}

/// Every project folder under `root`, however deep and whatever its name, so a
/// folder that a person moved is found by its ID. Skips the folders where
/// earlier versions kept copies, and the bins of other disks.
fn scan(root: &Path) -> Vec<(String, FolderIds)> {
    fn walk(dir: &Path, rel: &str, out: &mut Vec<(String, FolderIds)>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let Ok(name) = entry.file_name().into_string() else { continue };
            if matches!(&*name, "_trash" | "_archived" | "_design-systems" | ".git" | "node_modules")
                || name.starts_with(".Trash")
                || !entry.file_type().is_ok_and(|t| t.is_dir())
            {
                continue;
            }
            let rel = if rel.is_empty() { name } else { format!("{rel}/{name}") };
            let path = entry.path();
            let ids = serializer::read_folder_ids(&path);
            if ids.project_id.is_some() {
                out.push((rel, ids));
            } else {
                walk(&path, &rel, out);
            }
        }
    }
    let mut out = Vec::new();
    walk(root, "", &mut out);
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn root_key(root: &Path) -> String {
    root.canonicalize().unwrap_or_else(|_| root.to_path_buf()).display().to_string()
}

/// `None` when there is no marker. A damaged marker reads as one with no ID.
fn read_marker(root: &Path) -> Result<Option<Marker>> {
    let path = root.join(MARKER_FILE);
    match std::fs::read_to_string(&path) {
        Ok(raw) => Ok(Some(serde_json::from_str(&raw).unwrap_or_else(|err| {
            tracing::warn!("{} is damaged and will be rewritten: {err}", path.display());
            Marker::default()
        }))),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err).with_context(|| format!("reading {}", path.display())),
    }
}

/// A damaged record reads as empty. The IDs in the project folders repair it.
fn read_links(path: &Path) -> Links {
    match std::fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_else(|err| {
            tracing::warn!("{} is damaged and will be rebuilt: {err}", path.display());
            Links::default()
        }),
        Err(_) => Links::default(),
    }
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    atomic_write(path, (serde_json::to_string_pretty(value)? + "\n").as_bytes())
}

/// Wait for other Statecraft processes to finish with the links. Without a lock
/// (some network drives have none) the work goes ahead.
fn lock(links_path: &Path) -> Option<std::fs::File> {
    let path = links_path.with_extension("lock");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let file =
        OpenOptions::new().read(true).write(true).create(true).truncate(false).open(&path).ok()?;
    file.lock().ok().map(|()| file)
}

#[cfg(test)]
mod tests {
    use super::*;

    const WS: &str = "ws1";

    struct Setup {
        dir: tempfile::TempDir,
        root: PathBuf,
        links: PathBuf,
    }

    impl Setup {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("Statecraft");
            std::fs::create_dir(&root).unwrap();
            let links = dir.path().join("state").join(LINKS_FILE);
            Self { dir, root, links }
        }

        fn open(&self, server: &str) -> Result<FolderLinks> {
            FolderLinks::open_at(&self.links, &self.root, server)
        }

        /// Link these `(ID, slug)` projects of workspace `acme`, as sync does.
        fn link(&self, server: &str, projects: &[(&str, &str)]) -> Vec<String> {
            let live = live(projects);
            let mut links = self.open(server).unwrap();
            links.link_workspaces(&[(WS, "acme")], &live, true).unwrap();
            let folders = links.link_projects(&wanted(projects), Some(&live)).unwrap();
            projects
                .iter()
                .map(|(id, _)| {
                    let rel = folders[*id].strip_prefix(&self.root).unwrap();
                    rel.to_str().unwrap().to_string()
                })
                .collect()
        }

        fn write(&self, rel: &str, text: &str) {
            let path = self.root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }

        fn read(&self, rel: &str) -> String {
            std::fs::read_to_string(self.root.join(rel)).unwrap()
        }
    }

    fn wanted<'a>(projects: &[(&'a str, &'a str)]) -> Vec<Wanted<'a>> {
        projects
            .iter()
            .map(|(project_id, slug)| Wanted {
                project_id,
                workspace_id: WS,
                workspace_slug: "acme",
                slug,
            })
            .collect()
    }

    fn live(projects: &[(&str, &str)]) -> Live {
        Live {
            trashed_ids: HashSet::new(),
            workspace_ids: [WS.to_string()].into(),
            project_ids: projects.iter().map(|(id, _)| id.to_string()).collect(),
            project_slugs: projects.iter().map(|(_, s)| (WS.to_string(), s.to_string())).collect(),
        }
    }

    #[test]
    fn an_unknown_folder_keeps_its_name_and_its_files() {
        let s = Setup::new();
        s.write("acme/checkout/project.json", r#"{"id":"from-version-1"}"#);
        s.write("acme/checkout/states/a.jsx", "<a/>");
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/checkout-2"]);
        assert_eq!(s.read("acme/checkout/states/a.jsx"), "<a/>");
        assert!(!s.root.join("acme/checkout/.sync-state.json").exists());
        // The same again later, and after the project is deleted.
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/checkout-2"]);
        s.link("srv", &[]);
        assert_eq!(s.read("acme/checkout/project.json"), r#"{"id":"from-version-1"}"#);
    }

    #[test]
    fn a_version_2_folder_is_linked_by_the_id_in_project_json() {
        let s = Setup::new();
        s.write("acme/checkout/project.json", r#"{"id":"p1"}"#);
        s.write("acme/checkout/.sync-state.json", r#"{"stateSlugs":["a"],"lastWriteMs":42}"#);
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/checkout"]);
        let folder = s.root.join("acme/checkout");
        assert_eq!(serializer::read_sync_state_manifest(&folder).unwrap().state_slugs, ["a"]);
        assert_eq!(serializer::read_folder_ids(&folder).server_id.as_deref(), Some("srv"));
    }

    #[test]
    fn two_servers_with_the_same_names_use_two_folders() {
        let s = Setup::new();
        assert_eq!(s.link("srv-a", &[("p1", "checkout")]), ["acme/checkout"]);
        assert_eq!(s.link("srv-b", &[("p1", "checkout")]), ["acme-2/checkout"]);
        assert_eq!(s.link("srv-a", &[("p1", "checkout")]), ["acme/checkout"]);
        assert_eq!(s.link("srv-b", &[("p1", "checkout")]), ["acme-2/checkout"]);
    }

    #[test]
    fn another_servers_folder_is_unknown_even_with_the_same_project_id() {
        let s = Setup::new();
        s.link("srv-a", &[("p1", "checkout")]);
        // Both records of the workspace and project links are lost.
        std::fs::remove_file(&s.links).unwrap();
        std::fs::remove_file(s.root.join(MARKER_FILE)).unwrap();
        assert_eq!(s.link("srv-b", &[("p1", "checkout")]), ["acme/checkout-2"]);
    }

    #[test]
    fn either_record_finds_the_folder() {
        let s = Setup::new();
        s.link("srv", &[("p1", "checkout")]);
        std::fs::rename(s.root.join("acme/checkout"), s.root.join("acme/shop")).unwrap();
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/shop"], "moved folder");
        std::fs::remove_file(&s.links).unwrap();
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/shop"], "settings lost");
        std::fs::remove_file(s.root.join("acme/shop/.sync-state.json")).unwrap();
        s.write("acme/shop/states/a.jsx", "<a/>");
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/shop"], "folder record lost");
    }

    #[test]
    fn a_deleted_folder_comes_back_where_it_was() {
        let s = Setup::new();
        s.write("acme/checkout/notes.txt", "mine");
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/checkout-2"]);
        std::fs::remove_dir_all(s.root.join("acme/checkout")).unwrap();
        std::fs::remove_dir_all(s.root.join("acme/checkout-2")).unwrap();
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/checkout-2"]);
    }

    #[test]
    fn something_else_in_a_deleted_folders_place_is_left_alone() {
        let s = Setup::new();
        s.link("srv", &[("p1", "checkout")]);
        std::fs::remove_dir_all(s.root.join("acme/checkout")).unwrap();
        s.write("acme/checkout/project.json", r#"{"id":"other"}"#);
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/checkout-2"]);
        assert_eq!(s.read("acme/checkout/project.json"), r#"{"id":"other"}"#);
    }

    #[test]
    fn a_copied_folder_does_not_become_the_project() {
        let s = Setup::new();
        s.link("srv", &[("p1", "checkout")]);
        std::fs::create_dir(s.root.join("acme/a")).unwrap();
        std::fs::copy(
            s.root.join("acme/checkout/.sync-state.json"),
            s.root.join("acme/a/.sync-state.json"),
        )
        .unwrap();
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/checkout"]);
        std::fs::remove_file(&s.links).unwrap();
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/checkout"]);
    }

    #[test]
    fn a_numbered_name_does_not_take_another_projects_own_name() {
        let s = Setup::new();
        s.write("acme/checkout/notes.txt", "mine");
        assert_eq!(
            s.link("srv", &[("p1", "checkout"), ("p2", "checkout-2")]),
            ["acme/checkout-3", "acme/checkout-2"]
        );
    }

    #[test]
    fn a_renamed_project_takes_its_folder_with_it() {
        let s = Setup::new();
        s.link("srv", &[("p1", "untitled-project")]);
        s.write("acme/untitled-project/states/a.jsx", "<a/>");
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/checkout"]);
        assert_eq!(s.read("acme/checkout/states/a.jsx"), "<a/>");
        assert!(!s.root.join("acme/untitled-project").exists());
        // A name the person chose stays.
        std::fs::rename(s.root.join("acme/checkout"), s.root.join("acme/mine")).unwrap();
        assert_eq!(s.link("srv", &[("p1", "basket")]), ["acme/mine"]);
        assert_eq!(s.link("srv", &[("p1", "shop")]), ["acme/mine"]);
    }

    #[test]
    fn a_renamed_workspace_moves_only_while_nothing_syncs() {
        let s = Setup::new();
        s.link("srv", &[("p1", "checkout")]);
        let live = live(&[("p1", "checkout")]);
        let mut links = s.open("srv").unwrap();
        let running = links.link_workspaces(&[(WS, "globex")], &live, false).unwrap();
        assert_eq!(running[WS], s.root.join("acme"));
        let stopped = links.link_workspaces(&[(WS, "globex")], &live, true).unwrap();
        assert_eq!(stopped[WS], s.root.join("globex"));
        let folders = links.link_projects(&wanted(&[("p1", "checkout")]), Some(&live)).unwrap();
        assert_eq!(folders["p1"], s.root.join("globex/checkout"));
        assert!(!s.root.join("acme").exists());
    }

    #[test]
    fn a_deleted_workspace_keeps_its_folder() {
        let s = Setup::new();
        s.link("srv", &[("p1", "checkout")]);
        let none = Live { workspace_ids: ["ws2".to_string()].into(), ..Live::default() };
        let mut links = s.open("srv").unwrap();
        let folders = links.link_workspaces(&[("ws2", "acme")], &none, true).unwrap();
        assert_eq!(folders["ws2"], s.root.join("acme-2"));
        assert!(s.root.join("acme/checkout/.sync-state.json").exists());
    }

    #[test]
    fn a_name_is_free_again_once_the_project_and_its_folder_are_gone() {
        let s = Setup::new();
        s.link("srv", &[("p1", "checkout")]);
        assert_eq!(s.link("srv", &[("p2", "checkout")]), ["acme/checkout-2"]);
        std::fs::remove_dir_all(s.root.join("acme/checkout")).unwrap();
        assert_eq!(
            s.link("srv", &[("p2", "checkout"), ("p3", "checkout")]),
            ["acme/checkout-2", "acme/checkout"]
        );
    }

    #[test]
    fn a_missing_marker_pauses_until_the_folder_is_chosen_again() {
        let s = Setup::new();
        s.link("srv", &[("p1", "checkout")]);
        assert!(in_sync_folder(&s.root.join("acme/checkout")));
        std::fs::remove_file(s.root.join(MARKER_FILE)).unwrap();
        assert!(!in_sync_folder(&s.root.join("acme/checkout")));
        let err = s.open("srv").err().expect("paused").to_string();
        assert!(err.contains("Syncing is paused"), "{err}");
        assert!(!s.root.join(MARKER_FILE).exists(), "the marker does not come back by itself");
        accept_folder_at(&s.links, &s.root).unwrap();
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/checkout"]);
    }

    #[test]
    fn a_damaged_marker_or_record_is_repaired() {
        let s = Setup::new();
        s.link("srv", &[("p1", "checkout")]);
        s.write(MARKER_FILE, "{");
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/checkout"]);
        std::fs::write(&s.links, "").unwrap();
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/checkout"]);
    }

    #[test]
    fn links_survive_moving_the_sync_folder() {
        let mut s = Setup::new();
        s.write("acme/checkout/notes.txt", "mine");
        s.link("srv", &[("p1", "checkout")]);
        // Without its own record, only the settings can tell whose folder it is.
        std::fs::remove_file(s.root.join("acme/checkout-2/.sync-state.json")).unwrap();
        s.write("acme/checkout-2/states/a.jsx", "<a/>");
        let moved = s.dir.path().join("Moved");
        std::fs::rename(&s.root, &moved).unwrap();
        s.root = moved;
        assert_eq!(s.link("srv", &[("p1", "checkout")]), ["acme/checkout-2"]);
    }

    #[test]
    fn the_command_line_finds_a_folder_by_project_id() {
        let s = Setup::new();
        s.write("acme/checkout/notes.txt", "mine");
        s.link("srv", &[("p1", "checkout")]);
        let find = |id| find_project_folder_at(&s.links, &s.root, id);
        assert_eq!(find("p1"), Some(s.root.join("acme/checkout-2")));
        std::fs::remove_file(&s.links).unwrap();
        assert_eq!(find("p1"), Some(s.root.join("acme/checkout-2")));
        assert_eq!(find("nobody"), None);
    }

    #[test]
    fn a_name_that_is_a_path_is_refused() {
        let s = Setup::new();
        let projects = [("p1", "../../outside")];
        let mut links = s.open("srv").unwrap();
        let folders = links.link_projects(&wanted(&projects), Some(&live(&projects))).unwrap();
        assert!(folders.is_empty());
        assert!(!s.dir.path().join("outside").exists());
    }

    #[test]
    fn a_project_in_trash_keeps_its_folder_name_for_a_restore() {
        let setup = Setup::new();
        let projects = [("p1", "checkout")];
        let first = setup.root.join(&setup.link("server", &projects)[0]);
        std::fs::remove_dir_all(&first).unwrap();

        let mut links = FolderLinks::open_at(&setup.links, &setup.root, "server").unwrap();
        let listed: HashSet<String> = ["p2".to_string()].into();
        let found = links.unlisted(&listed);
        assert_eq!((found.len(), found[0].removal), (1, None));
        assert_eq!(found[0].folder, first);
        links.set_removal(&["p1".to_string()], Removal::Done).unwrap();

        let other = [("p2", "checkout")];
        let now = Live { trashed_ids: ["p1".to_string()].into(), ..live(&other) };
        let second = links.link_projects(&wanted(&other), Some(&now)).unwrap()["p2"].clone();
        assert!(second.ends_with("checkout-2"), "{}", second.display());
        assert_eq!(links.unlisted(&listed)[0].removal, Some(Removal::Done));

        let both = [("p1", "checkout"), ("p2", "checkout")];
        let back = links.link_projects(&wanted(&both), Some(&live(&both))).unwrap();
        assert_eq!((&back["p1"], &back["p2"]), (&first, &second));
        assert_eq!(links.project("p1").map(|i| links.links.projects[i].removal), Some(None));

        // Deleted for good, with nothing left in the folder: the name is free.
        std::fs::remove_dir_all(&first).unwrap();
        links.link_projects(&wanted(&other), Some(&live(&other))).unwrap();
        assert!(links.unlisted(&listed).is_empty());
    }

    #[test]
    fn choosing_the_folder_again_links_running_projects_again() {
        let setup = Setup::new();
        let projects = [("p1", "checkout")];
        let first = setup.link("server", &projects);
        assert!(!setup.open("server").unwrap().needs_link("p1", "checkout"));

        std::fs::remove_file(setup.root.join(MARKER_FILE)).unwrap();
        accept_folder_at(&setup.links, &setup.root).unwrap();
        assert!(setup.open("server").unwrap().needs_link("p1", "checkout"));
        assert_eq!(setup.link("server", &projects), first);
        let links = setup.open("server").unwrap();
        assert!(!links.needs_link("p1", "checkout") && links.needs_link("p1", "basket"));
        assert_eq!(links.unlisted(&HashSet::new()).len(), 1);
    }

    #[test]
    fn a_moved_folder_is_followed_however_deep_or_hidden() {
        let setup = Setup::new();
        let projects = [("p1", "checkout")];
        let listed: HashSet<String> = ["p1".to_string()].into();
        let mut at = setup.link("server", &projects)[0].clone();
        for to in ["acme/2026/q4/october/checkout", "_old/checkout", ".hold/checkout"] {
            std::fs::create_dir_all(setup.root.join(to).parent().unwrap()).unwrap();
            std::fs::rename(setup.root.join(&at), setup.root.join(to)).unwrap();
            assert!(setup.open("server").unwrap().missing(&listed).is_empty(), "{to}");
            assert_eq!(setup.link("server", &projects)[0], to);
            at = to.to_string();
        }
        assert!(is_in_use_of(&setup, &at));
        // A copy that an earlier version kept, or a bin, is not a move.
        for to in ["_trash/checkout", "_archived/checkout", ".Trash-1000/checkout"] {
            std::fs::create_dir_all(setup.root.join(to).parent().unwrap()).unwrap();
            std::fs::rename(setup.root.join(&at), setup.root.join(to)).unwrap();
            assert_eq!(setup.open("server").unwrap().missing(&listed), listed, "{to}");
            at = to.to_string();
        }
    }

    fn is_in_use_of(setup: &Setup, folder: &str) -> bool {
        setup.open("server").unwrap().links.projects.iter().any(|l| l.folder == folder)
    }

    #[test]
    fn files_that_sync_removed_are_not_missing_after_the_folder_moves() {
        let setup = Setup::new();
        let projects = [("p1", "checkout")];
        setup.link("server", &projects);
        setup.open("server").unwrap().set_removal(&["p1".to_string()], Removal::Done).unwrap();
        std::fs::rename(setup.root.join("acme/checkout"), setup.root.join("acme/kept")).unwrap();
        let mut links = setup.open("server").unwrap();
        let w = wanted(&projects);
        links.set_folder(&w[0], "acme/kept".to_string());
        let i = links.project("p1").unwrap();
        assert_eq!(links.links.projects[i].removal, Some(Removal::Done));
        drop(links);
        assert_eq!(setup.link("server", &projects)[0], "acme/kept");
        let links = setup.open("server").unwrap();
        assert_eq!(links.links.projects[links.project("p1").unwrap()].removal, None);
    }

    fn copy_folder(from: &Path, to: &Path) {
        std::fs::create_dir_all(to).unwrap();
        for e in std::fs::read_dir(from).unwrap().flatten() {
            std::fs::copy(e.path(), to.join(e.file_name())).unwrap();
        }
    }

    #[test]
    fn a_copy_is_left_alone_when_the_original_is_deleted() {
        let setup = Setup::new();
        let projects = [("p1", "checkout")];
        let listed: HashSet<String> = ["p1".to_string()].into();
        setup.link("server", &projects);
        let (first, copy) = (setup.root.join("acme/checkout"), setup.root.join("acme/checkout backup"));
        copy_folder(&first, &copy);
        std::fs::remove_dir_all(&first).unwrap();
        assert_eq!(setup.open("server").unwrap().missing(&listed), listed);
        // A restore makes the folder again, and does not use the copy.
        assert_eq!(setup.link("server", &projects)[0], "acme/checkout");
        // A copy put where the original was is the project's folder.
        std::fs::remove_dir_all(&first).unwrap();
        copy_folder(&copy, &first);
        assert!(setup.open("server").unwrap().missing(&listed).is_empty());
        assert_eq!(setup.link("server", &projects)[0], "acme/checkout");
        std::fs::rename(&first, setup.root.join("acme/shop")).unwrap();
        assert_eq!(setup.link("server", &projects)[0], "acme/shop", "a move is still followed");
    }

    #[test]
    fn a_restore_does_not_use_another_folder_with_the_same_name() {
        for removal in [Some(Removal::Done), None] {
            let setup = Setup::new();
            let projects = [("p1", "checkout")];
            setup.link("server", &projects);
            if let Some(removal) = removal {
                setup.open("server").unwrap().set_removal(&["p1".to_string()], removal).unwrap();
            }
            std::fs::remove_dir_all(setup.root.join("acme/checkout")).unwrap();
            setup.write("acme/checkout/project.json", r#"{"name":"Mine"}"#);
            setup.write("acme/checkout/states/cart.jsx", "MINE");
            assert_eq!(setup.link("server", &projects)[0], "acme/checkout-2");
            assert_eq!(setup.read("acme/checkout/project.json"), r#"{"name":"Mine"}"#);
            assert!(!setup.root.join("acme/checkout/.sync-state.json").exists());
        }
    }

    #[test]
    fn a_folder_that_kept_other_files_is_used_again() {
        let setup = Setup::new();
        let projects = [("p1", "checkout")];
        setup.link("server", &projects);
        setup.write("acme/checkout/notes.txt", "MINE");
        std::fs::remove_file(setup.root.join("acme/checkout/.sync-state.json")).unwrap();
        setup.open("server").unwrap().set_removal(&["p1".to_string()], Removal::Done).unwrap();
        assert_eq!(setup.link("server", &projects)[0], "acme/checkout");
    }

    #[test]
    fn only_a_folder_that_is_nowhere_is_missing() {
        let setup = Setup::new();
        let projects = [("p1", "checkout"), ("p2", "basket")];
        let listed: HashSet<String> = ["p1".to_string(), "p2".to_string()].into();
        let missing = || setup.open("server").unwrap().missing(&listed);
        setup.link("server", &projects);
        assert!(missing().is_empty());

        std::fs::rename(setup.root.join("acme/checkout"), setup.root.join("acme/shop")).unwrap();
        assert!(missing().is_empty(), "a moved folder is followed");
        std::fs::remove_dir_all(setup.root.join("acme/shop")).unwrap();
        assert_eq!(missing(), ["p1".to_string()].into());
        assert!(setup.open("other").unwrap().missing(&listed).is_empty());

        // Sync removed it. A restore makes the same folder again.
        setup.open("server").unwrap().set_removal(&["p1".to_string()], Removal::Done).unwrap();
        assert!(missing().is_empty());
        assert_eq!(setup.link("server", &projects)[0], "acme/checkout");

        std::fs::remove_dir_all(setup.root.join("acme")).unwrap();
        assert_eq!(missing(), listed);
        std::fs::remove_file(setup.root.join(MARKER_FILE)).unwrap();
        assert!(setup.open("server").is_err(), "an emptied sync folder pauses syncing");
    }
}
