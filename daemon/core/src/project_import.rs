//! Read a project folder that Statecraft does not know, so it can become a new
//! project. Nothing here changes a file in that folder.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::confined_fs;
use crate::folder_links;
use crate::serializer::{name_key, read_folder_ids, scan_source_slugs, StateOrderEntry};

const MAX_FRAMES: usize = 500;
const MAX_FILE_BYTES: usize = 1024 * 1024;
/// The server stores a new project as 1 row, and a row holds 12 MB.
const MAX_TOTAL_BYTES: usize = 10 * 1024 * 1024;

/// A project folder in the sync folder that can be imported.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FoundFolder {
    /// Absolute path.
    pub path: String,
    /// The path from the sync folder, such as `acme/checkout`.
    pub folder: String,
    /// The project's name, or the folder's name when it has none.
    pub name: String,
    pub framework: String,
    pub frames: usize,
    pub last_changed_ms: u64,
    /// The project this folder is linked to. Import it only if the server no
    /// longer has that project.
    pub linked_server_id: Option<String>,
    pub linked_project_id: Option<String>,
    /// A copy of the folder that `linked_project_id` uses.
    pub is_copy: bool,
    /// Sync may still change it, or remove it if its project was deleted.
    pub in_use: bool,
    /// Why it cannot be imported as it is.
    pub problem: Option<String>,
}

/// The content of a folder, ready for `projects:create`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedProject {
    pub name: String,
    pub goal: String,
    pub description: String,
    pub framework: String,
    /// JSON text, as `projects:create` takes it.
    pub body: String,
    pub frames: usize,
    /// Files that `_order.json` names and the folder does not have.
    pub missing: Vec<String>,
}

/// Every project folder in `<root>/<name>` and `<root>/<workspace>/<name>`.
/// Leaves out folders that were imported before.
pub fn list(root: &Path) -> Vec<FoundFolder> {
    let links = folder_links::linked_folders(root);
    let mut out = Vec::new();
    for (name, path) in plain_folders(root) {
        if path.join("project.json").is_file() {
            out.push((name, path));
            continue;
        }
        for (child, path) in plain_folders(&path) {
            if path.join("project.json").is_file() {
                out.push((format!("{name}/{child}"), path));
            }
        }
    }
    let mut found: Vec<FoundFolder> = out
        .into_iter()
        .filter(|(rel, _)| !links.imported.contains(&name_key(&rel)))
        .map(|(rel, path)| {
            let owner = links.owners.get(&name_key(&rel)).cloned();
            let in_use = links.in_use.contains(&name_key(&rel));
            let mut found = describe(rel, &path);
            found.in_use = in_use;
            if let Some((server, project)) = owner {
                found.linked_server_id = Some(server);
                found.linked_project_id = Some(project);
            } else if let Some(id) = &found.linked_project_id {
                found.is_copy = links.owners.values().any(|(_, project)| project == id);
            }
            found
        })
        .collect();
    found.sort_by(|a, b| a.folder.cmp(&b.folder));
    found
}

/// Is `folder` one that [`list`] offers?
pub fn is_listed(root: &Path, folder: &Path) -> bool {
    list(root).iter().any(|f| {
        Path::new(&f.path).canonicalize().ok().as_deref() == folder.canonicalize().ok().as_deref()
    })
}

fn describe(rel: String, path: &Path) -> FoundFolder {
    let (meta, problem) = match read_meta(path) {
        Ok(meta) => (meta, None),
        Err(err) => (Map::new(), Some(format!("{err:#}"))),
    };
    let folder_name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
    let ids = read_folder_ids(path);
    FoundFolder {
        name: text(&meta, "name").unwrap_or(folder_name),
        framework: framework(&meta),
        frames: scan_source_slugs(&path.join("states")).len(),
        last_changed_ms: last_changed_ms(path),
        path: path.display().to_string(),
        folder: rel,
        linked_server_id: ids.server_id,
        linked_project_id: ids.project_id,
        is_copy: false,
        in_use: false,
        problem,
    }
}

/// Read a folder for import. Fails on a file that cannot be read in full,
/// because a new project with part of the old one would look complete.
pub fn read(folder: &Path) -> Result<ImportedProject> {
    let folder = folder
        .canonicalize()
        .with_context(|| format!("There is no folder at {}.", folder.display()))?;
    if !folder.join("project.json").exists() {
        bail!("{} is not a Statecraft project: it has no project.json.", folder.display());
    }
    let mut total = 0usize;
    let mut read = |rel: &str| -> Result<String> {
        let text = read_text(&folder, rel)?;
        total += text.len();
        if total > MAX_TOTAL_BYTES {
            bail!(
                "This folder has more than {} MB of project files. It cannot be imported.",
                MAX_TOTAL_BYTES / 1024 / 1024
            );
        }
        Ok(text)
    };
    let meta: Map<String, Value> = parse("project.json", &read("project.json")?)?;
    let framework = framework(&meta);

    let order: Vec<StateOrderEntry> = match folder.join("states/_order.json").exists() {
        true => parse("_order.json", &read("states/_order.json")?)?,
        false => Vec::new(),
    };
    let on_disk: HashMap<String, String> = source_files(&folder, &framework);
    let mut names: Vec<StateOrderEntry> = order;
    let listed: HashSet<String> = names.iter().map(|e| e.slug.clone()).collect();
    let mut unlisted: Vec<&String> = on_disk.keys().filter(|s| !listed.contains(*s)).collect();
    unlisted.sort();
    for slug in unlisted {
        names.push(StateOrderEntry {
            id: String::new(),
            name: title(slug),
            slug: slug.clone(),
            width: None,
            height: None,
        });
    }
    if names.len() > MAX_FRAMES {
        bail!("This folder has more than {MAX_FRAMES} frames. It cannot be imported.");
    }

    let mut states = Vec::new();
    let mut missing = Vec::new();
    let mut ids: HashSet<String> = HashSet::new();
    for entry in names {
        let Some(file) = on_disk.get(&entry.slug) else {
            let ext = if framework == "vue" { "vue" } else { "jsx" };
            missing.push(format!("{}.{ext}", entry.slug));
            continue;
        };
        let code = read(&format!("states/{file}"))?;
        let mut id = entry.id;
        if id.is_empty() || !ids.insert(id.clone()) {
            id = uuid::Uuid::new_v4().to_string();
            ids.insert(id.clone());
        }
        let name = if entry.name.is_empty() { title(&entry.slug) } else { entry.name };
        let mut state = json!({ "id": id, "name": name, "nodes": [], "code": code });
        if let Some(width) = entry.width.filter(|w| w.is_number() || w.is_string()) {
            state["width"] = width;
        }
        if let Some(height) = entry.height {
            state["height"] = json!(height);
        }
        states.push(state);
    }

    let mut optional = |rel: &str| -> Result<Vec<Map<String, Value>>> {
        if !folder.join(rel).exists() {
            return Ok(Vec::new());
        }
        parse(rel, &read(rel)?)
    };
    // A transition from or to a missing frame has nothing to join.
    let transitions: Vec<Value> = optional("transitions.json")?
        .iter()
        .filter(|t| {
            ["fromStateId", "toStateId"]
                .iter()
                .all(|k| t.get(*k).and_then(Value::as_str).is_some_and(|id| ids.contains(id)))
        })
        .map(|t| keep(t, &["id", "fromStateId", "toStateId", "label", "fromElementPid"], &[]))
        .collect();
    let notes: Vec<Value> = optional("stickyNotes.json")?
        .iter()
        .map(|n| keep(n, &["id", "text", "color"], &["x", "y", "width", "height"]))
        .collect();
    let comments: Vec<Value> =
        optional("comments.json")?.iter().filter_map(imported_comment).collect();

    let frames = states.len();
    Ok(ImportedProject {
        name: text(&meta, "name").unwrap_or_else(|| {
            folder.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
        }),
        goal: text(&meta, "goal").unwrap_or_default(),
        description: text(&meta, "description").unwrap_or_default(),
        framework,
        body: json!({
            "states": states,
            "transitions": transitions,
            "snapshots": [],
            "comments": comments,
            "stickyNotes": notes,
        })
        .to_string(),
        frames,
        missing,
    })
}

/// A file can name any author, so an imported comment is marked as one and is
/// tied to no account.
fn imported_comment(c: &Map<String, Value>) -> Option<Value> {
    let mut out = keep(c, &["id", "text", "stateId", "targetId", "parentId"], &["timestamp"]);
    if text(c, "id").is_none() || text(c, "text").is_none() {
        return None;
    }
    let target = text(c, "targetType").filter(|t| matches!(t.as_str(), "state" | "element"));
    out["targetType"] = json!(target.as_deref().unwrap_or("project"));
    out["author"] = json!(text(c, "author").unwrap_or_default());
    out["resolved"] = json!(c.get("resolved").and_then(Value::as_bool).unwrap_or(false));
    if out.get("timestamp").is_none() {
        out["timestamp"] = json!(0);
    }
    out["snapshotId"] = Value::Null;
    out["imported"] = json!(true);
    Some(out)
}

fn keep(from: &Map<String, Value>, texts: &[&str], numbers: &[&str]) -> Value {
    let mut out = Map::new();
    for key in texts {
        if let Some(v @ Value::String(_)) = from.get(*key) {
            out.insert(key.to_string(), v.clone());
        }
    }
    for key in numbers {
        if let Some(v @ Value::Number(_)) = from.get(*key) {
            out.insert(key.to_string(), v.clone());
        }
    }
    Value::Object(out)
}

fn read_meta(folder: &Path) -> Result<Map<String, Value>> {
    parse("project.json", &read_text(folder, "project.json")?)
}

/// Refuses a link, so a project folder cannot bring in a private file.
fn read_text(folder: &Path, rel: &str) -> Result<String> {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    let bytes = confined_fs::read_regular_file(folder, rel, MAX_FILE_BYTES)
        .with_context(|| format!("`{name}` cannot be read"))?;
    String::from_utf8(bytes).with_context(|| format!("`{name}` is not text"))
}

fn parse<T: serde::de::DeserializeOwned>(rel: &str, raw: &str) -> Result<T> {
    serde_json::from_str(raw)
        .with_context(|| format!("`{rel}` cannot be read. Fix the file, then try again"))
}

/// Frame name to file name. The project's own extension wins.
fn source_files(folder: &Path, framework: &str) -> HashMap<String, String> {
    let own = if framework == "vue" { ".vue" } else { ".jsx" };
    let mut out: HashMap<String, String> = HashMap::new();
    let Ok(entries) = std::fs::read_dir(folder.join("states")) else { return out };
    for name in entries.flatten().filter_map(|e| e.file_name().into_string().ok()) {
        let Some(slug) = name.strip_suffix(".jsx").or_else(|| name.strip_suffix(".vue")) else {
            continue;
        };
        if slug.is_empty() || slug.starts_with('.') {
            continue;
        }
        if name.ends_with(own) || !out.contains_key(slug) {
            out.insert(slug.to_string(), name.clone());
        }
    }
    out
}

fn plain_folders(dir: &Path) -> Vec<(String, PathBuf)> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| Some((e.file_name().into_string().ok()?, e.path())))
        .filter(|(name, _)| !name.starts_with(['.', '_']))
        .collect()
}

fn framework(meta: &Map<String, Value>) -> String {
    let vue = meta.get("framework").and_then(Value::as_str) == Some("vue");
    if vue { "vue" } else { "react" }.to_string()
}

fn text(from: &Map<String, Value>, key: &str) -> Option<String> {
    from.get(key).and_then(Value::as_str).filter(|s| !s.trim().is_empty()).map(str::to_string)
}

/// `order-summary` becomes `Order summary`.
fn title(slug: &str) -> String {
    let words = slug.replace(['-', '_'], " ");
    let mut chars = words.chars();
    chars.next().map(|c| c.to_uppercase().chain(chars).collect()).unwrap_or_default()
}

fn last_changed_ms(folder: &Path) -> u64 {
    let files = std::fs::read_dir(folder.join("states")).into_iter().flatten().flatten();
    files
        .map(|e| e.path())
        .chain([folder.join("project.json")])
        .filter_map(|p| p.metadata().ok()?.modified().ok())
        .filter_map(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .max()
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, rel: &str, contents: &str) {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, contents).unwrap();
    }

    /// The files version 1 wrote.
    fn version_1(root: &Path, ext: &str, framework: &str) {
        write(
            root,
            "project.json",
            &format!(r#"{{"id":"old","name":"Checkout","goal":"Buy","framework":"{framework}"}}"#),
        );
        write(
            root,
            "states/_order.json",
            r#"[{"id":"s2","name":"Payment","slug":"payment","width":390,"height":844},{"id":"s1","name":"Basket","slug":"basket"}]"#,
        );
        write(root, &format!("states/basket.{ext}"), "<b/>");
        write(root, &format!("states/payment.{ext}"), "<p/>");
        write(root, "transitions.json", r#"[{"id":"t","fromStateId":"s1","toStateId":"s2","label":"Next"},{"id":"u","fromStateId":"s1","toStateId":"gone"}]"#);
        write(root, "stickyNotes.json", r#"[{"id":"n","x":1,"y":2,"width":3,"height":4,"text":"Note","color":"yellow"}]"#);
        write(root, "comments.json", r#"[{"id":"c","text":"Hi","author":"Priya Shah","createdBy":"someone","timestamp":5,"targetType":"state","stateId":"s1","resolved":true,"snapshotId":"gone"}]"#);
    }

    fn body(p: &ImportedProject) -> Value {
        serde_json::from_str(&p.body).unwrap()
    }

    #[test]
    fn a_version_1_folder_comes_across_in_full() {
        for (ext, framework) in [("jsx", "react"), ("vue", "vue")] {
            let dir = tempfile::tempdir().unwrap();
            version_1(dir.path(), ext, framework);
            let p = read(dir.path()).unwrap();
            assert_eq!((p.name.as_str(), p.goal.as_str()), ("Checkout", "Buy"));
            assert_eq!((p.framework.as_str(), p.frames), (framework, 2));
            assert!(p.missing.is_empty());
            let b = body(&p);
            assert_eq!(b["states"][0]["id"], "s2");
            assert_eq!(b["states"][0]["width"], 390);
            assert_eq!(b["states"][1]["code"], "<b/>");
            assert_eq!(b["transitions"].as_array().unwrap().len(), 1, "one had no end");
            assert_eq!(b["stickyNotes"][0]["text"], "Note");
            let c = &b["comments"][0];
            assert_eq!(c["author"], "Priya Shah");
            assert_eq!(c["imported"], true);
            assert_eq!(c["snapshotId"], Value::Null);
            assert!(c.get("createdBy").is_none(), "a file cannot name an account");
        }
    }

    #[test]
    fn a_missing_frame_is_named_and_a_frame_outside_the_list_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        version_1(dir.path(), "jsx", "react");
        std::fs::remove_file(dir.path().join("states/payment.jsx")).unwrap();
        write(dir.path(), "states/order-summary.jsx", "<o/>");
        let p = read(dir.path()).unwrap();
        assert_eq!(p.missing, ["payment.jsx"]);
        assert_eq!(body(&p)["states"][1]["name"], "Order summary");
        assert_eq!(body(&p)["transitions"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn a_broken_file_stops_the_import() {
        for rel in ["project.json", "states/_order.json", "transitions.json"] {
            let dir = tempfile::tempdir().unwrap();
            version_1(dir.path(), "jsx", "react");
            write(dir.path(), rel, "[{");
            let err = format!("{:#}", read(dir.path()).unwrap_err());
            assert!(err.contains("cannot be read"), "{err}");
        }
    }

    #[test]
    fn links_paths_large_files_and_too_many_frames_are_refused() {
        let secret = tempfile::tempdir().unwrap();
        write(secret.path(), "key", "private");
        let dir = tempfile::tempdir().unwrap();
        version_1(dir.path(), "jsx", "react");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(secret.path().join("key"), dir.path().join("states/leak.jsx"))
                .unwrap();
            assert!(read(dir.path()).is_err(), "a link to a private file");
            std::fs::remove_file(dir.path().join("states/leak.jsx")).unwrap();
        }
        #[cfg(not(unix))]
        let _ = secret;

        write(dir.path(), "states/big.jsx", &"x".repeat(2 * 1024 * 1024));
        assert!(read(dir.path()).is_err(), "a 2 MB file");
        std::fs::remove_file(dir.path().join("states/big.jsx")).unwrap();

        write(
            dir.path(),
            "states/_order.json",
            r#"[{"id":"s1","name":"Out","slug":"../../outside"}]"#,
        );
        let p = read(dir.path()).unwrap();
        assert_eq!(p.missing, ["../../outside.jsx"], "a path is not a frame's file");

        for i in 0..501 {
            write(dir.path(), &format!("states/f{i}.jsx"), "");
        }
        let err = read(dir.path()).unwrap_err().to_string();
        assert!(err.contains("more than 500 frames"), "{err}");
    }

    #[test]
    fn only_project_folders_are_listed() {
        let root = tempfile::tempdir().unwrap();
        version_1(&root.path().join("acme/checkout"), "jsx", "react");
        version_1(&root.path().join("loose"), "vue", "vue");
        version_1(&root.path().join("_archived/old"), "jsx", "react");
        write(root.path(), "acme/broken/project.json", "{");
        write(root.path(), "acme/notes/readme.txt", "mine");
        let found = list(root.path());
        let names: Vec<_> = found.iter().map(|f| (f.folder.as_str(), f.frames)).collect();
        assert_eq!(names, [("acme/broken", 0), ("acme/checkout", 2), ("loose", 2)]);
        assert!(found[0].problem.is_some() && found[1].problem.is_none());
        assert!(is_listed(root.path(), &root.path().join("loose")));
        assert!(!is_listed(root.path(), &root.path().join("acme/notes")));
    }
}
