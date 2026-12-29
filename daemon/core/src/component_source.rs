//! Checks that a component's source file can be edited in the repository.
//!
//! The rule: the file's real path, after following every symbolic link, must
//! be inside the git repository that holds the folder, must not be inside a
//! `node_modules` folder, and must not be a file git ignores. The repository
//! is the folder's git root (`git rev-parse --show-toplevel`), so a sibling
//! workspace package outside the folder stays editable. A folder that is not
//! inside a git repository has no files that can be edited.
//!
//! A file in `node_modules` comes from a package. Changing it changes nothing
//! in the repository, is lost on the next install, and can break the build. A
//! file git ignores, such as `dist/` or `.statecraft-live-build/`, is built
//! output, and the next build replaces it. A linked workspace package whose
//! real path is in the repository, outside `node_modules`, passes.

use std::fmt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

/// Why a source file cannot be edited.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceRefusal {
    /// The file does not exist, or its real path cannot be read.
    Missing { path: String, repo: PathBuf },
    /// The folder is not inside a git repository.
    NotInRepository { folder: PathBuf },
    /// The file's real path is outside the repository.
    OutsideRepo { path: String, repo: PathBuf },
    /// The file's real path is inside a `node_modules` folder.
    FromPackage { path: String },
    /// Git ignores the file. `rule` is the pattern and the file it is in.
    Ignored { path: String, rule: String },
    /// The git repository is the home folder, holds it, or is the root of
    /// the file system.
    RepositoryTooWide { repo: PathBuf },
}

impl fmt::Display for SourceRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SourceRefusal::Missing { path, repo } => write!(
                f,
                "{path} does not exist in the repository at {}. No files were changed.",
                repo.display()
            ),
            SourceRefusal::NotInRepository { folder } => write!(
                f,
                "{} is not inside a git repository, so its files cannot be edited here. No files were changed.",
                folder.display()
            ),
            SourceRefusal::OutsideRepo { path, repo } => write!(
                f,
                "{path} is outside the repository at {}, so it cannot be edited here. No files were changed.",
                repo.display()
            ),
            SourceRefusal::FromPackage { path } => write!(
                f,
                "{path} comes from a package, so it cannot be edited here. No files were changed."
            ),
            SourceRefusal::Ignored { path, rule } => write!(
                f,
                "git ignores {path} ({rule}), so it cannot be edited here. No files were changed."
            ),
            SourceRefusal::RepositoryTooWide { repo } => write!(
                f,
                "The git repository at {} holds your home folder, so Statecraft does not let an agent edit files in it. \
                 Give the design system its own git repository. No files were changed.",
                repo.display()
            ),
        }
    }
}

impl std::error::Error for SourceRefusal {}

/// The real path of the git repository that holds `folder`: `git rev-parse
/// --show-toplevel`, with every link followed. Refuses a folder that is not
/// inside a git repository.
pub fn repository_root(folder: &Path) -> Result<PathBuf, SourceRefusal> {
    let not_in_repo = || SourceRefusal::NotInRepository { folder: folder.to_path_buf() };
    let mut cmd = Command::new("git");
    crate::process_registry::configure_no_window_std(&mut cmd);
    let out = cmd
        .arg("-C")
        .arg(folder)
        .args(["rev-parse", "--show-toplevel"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|_| not_in_repo())?;
    if !out.status.success() {
        return Err(not_in_repo());
    }
    let top = String::from_utf8(out.stdout).map_err(|_| not_in_repo())?;
    let top = top.trim_end_matches(['\n', '\r']);
    if top.is_empty() {
        return Err(not_in_repo());
    }
    PathBuf::from(top).canonicalize().map_err(|_| not_in_repo())
}

/// Refuse a git repository at the home folder, at a folder that holds it,
/// or at the root of the file system. A repository there, such as one for
/// dotfiles, would open every other project to the agent.
pub fn check_repository_root(root: &Path) -> Result<(), SourceRefusal> {
    let too_wide = root.parent().is_none()
        || directories::BaseDirs::new()
            .map(|b| b.home_dir().to_path_buf())
            .and_then(|home| home.canonicalize().ok())
            .is_some_and(|home| home.starts_with(root));
    if too_wide {
        return Err(SourceRefusal::RepositoryTooWide { repo: root.to_path_buf() });
    }
    Ok(())
}

/// The rule by which git ignores `rel`, a path relative to the repository at
/// `root`, as "rule `dist/` in .gitignore". `None` when git does not ignore
/// it. A tracked file is never ignored. Only the name of the file that holds
/// the rule is given, not its folder.
fn ignored_by_git(root: &Path, rel: &Path) -> Option<String> {
    let mut cmd = Command::new("git");
    crate::process_registry::configure_no_window_std(&mut cmd);
    let out = cmd
        .arg("-C")
        .arg(root)
        .args(["check-ignore", "-v", "--"])
        .arg(rel)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if out.status.code() != Some(0) {
        return None;
    }
    // `<source>:<line>:<pattern>\t<path>`
    let line = String::from_utf8_lossy(&out.stdout).into_owned();
    let (rule, _) = line.split_once('\t').unwrap_or((line.as_str(), ""));
    let mut parts = rule.splitn(3, ':');
    let (source, _, pattern) = (parts.next().unwrap_or(""), parts.next(), parts.next().unwrap_or(""));
    let file = Path::new(source).file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default();
    Some(format!("rule `{pattern}` in {file}"))
}

/// `to` relative to `from`, both real absolute paths, with `/` separators.
/// Uses `..` when `to` is not inside `from`.
fn relative_path(from: &Path, to: &Path) -> String {
    let from: Vec<Component> = from.components().collect();
    let to: Vec<Component> = to.components().collect();
    let common = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let mut parts: Vec<String> = vec!["..".to_string(); from.len() - common];
    parts.extend(to[common..].iter().map(|c| c.as_os_str().to_string_lossy().into_owned()));
    parts.join("/")
}

/// Check a component's source file against the folder at `folder`.
///
/// `source` is relative to the folder, or absolute. Returns the file's real
/// path relative to the top folder of the git repository, with `/`
/// separators, so a file in a sibling package has no `..` and a worker at the
/// repository's top reads the same path. A path through a link to a
/// workspace package comes back as the package's own path, so whoever edits
/// it edits the real file.
pub fn check_component_source(folder: &Path, source: &str) -> Result<String, SourceRefusal> {
    let shown = source.to_string();
    let folder_real = folder.canonicalize().map_err(|_| SourceRefusal::Missing {
        path: shown.clone(),
        repo: folder.to_path_buf(),
    })?;
    let repo = repository_root(&folder_real)?;
    check_repository_root(&repo)?;
    let real = folder_real.join(source).canonicalize().map_err(|_| SourceRefusal::Missing {
        path: shown.clone(),
        repo: folder_real.clone(),
    })?;
    if !real.is_file() {
        return Err(SourceRefusal::Missing { path: shown, repo: folder_real });
    }
    let in_repo = real
        .strip_prefix(&repo)
        .map_err(|_| SourceRefusal::OutsideRepo { path: shown.clone(), repo: repo.clone() })?;
    if in_repo.components().any(|c| matches!(c, Component::Normal(n) if n == "node_modules")) {
        return Err(SourceRefusal::FromPackage { path: shown });
    }
    if let Some(rule) = ignored_by_git(&repo, in_repo) {
        return Err(SourceRefusal::Ignored { path: shown, rule });
    }
    Ok(relative_path(&repo, &real))
}

/// Search the design system's tree for a file named after the component: the
/// lookup `statecraft component edit` uses when no `--source` is given.
///
/// Scoped to the tree the manifest's `entry` points at rather than the whole
/// repo. Returns an error rather than guessing when there are several
/// candidates.
pub fn find_component_source(repo_root: &Path, component: &str) -> Result<String, String> {
    if let Some(direct) = find_component_in_manifest_entry(repo_root, component) {
        return direct;
    }
    let (scope, mut matches) = component_source_matches(repo_root, component)?;
    match matches.len() {
        1 => Ok(matches.remove(0)),
        0 => Err(format!(
            "Couldn't find a source file named '{component}' under {}/{scope}. \
             Pass --source <repo-relative-path>.",
            repo_root.display()
        )),
        _ => Err(format!(
            "Several files could be '{component}':\n  {}\nPass --source to say which.",
            matches.join("\n  ")
        )),
    }
}

fn to_kebab_case(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    let mut out = String::with_capacity(name.len() + 4);
    for (i, &c) in chars.iter().enumerate() {
        if i > 0 && c.is_ascii_uppercase() {
            let prev = chars[i - 1];
            let next_lower = chars.get(i + 1).is_some_and(|n| n.is_ascii_lowercase());
            if prev.is_ascii_lowercase() || prev.is_ascii_digit() || (prev.is_ascii_uppercase() && next_lower) {
                out.push('-');
            }
        }
        out.push(c.to_ascii_lowercase());
    }
    out
}

fn bare_package_name(spec: &str) -> Option<&str> {
    if spec.starts_with('.') || spec.starts_with('/') || spec.contains(':') {
        return None;
    }
    let mut parts = spec.split('/');
    let first = parts.next()?;
    if first.is_empty() || first == "@" {
        return None;
    }
    if first.starts_with('@') {
        let second = parts.next()?;
        if second.is_empty() {
            return None;
        }
        Some(&spec[..first.len() + 1 + second.len()])
    } else {
        Some(first)
    }
}

fn direct_reexport_specifier(barrel: &str, exported_name: &str) -> Option<(String, String)> {
    let mut rest = barrel;
    while let Some(exp_idx) = rest.find("export") {
        let after_exp = &rest[exp_idx + "export".len()..];
        let trimmed = after_exp.trim_start();
        if let Some(after_brace) = trimmed.strip_prefix('{') {
            if let Some(close_idx) = after_brace.find('}') {
                let list = &after_brace[..close_idx];
                let after_close = after_brace[close_idx + 1..].trim_start();
                if let Some(after_from) = after_close.strip_prefix("from") {
                    let q = after_from.trim_start();
                    if let Some(quote) = q.chars().next().filter(|&c| c == '\'' || c == '"') {
                        let body = &q[quote.len_utf8()..];
                        if let Some(end_q) = body.find(quote) {
                            let spec = &body[..end_q];
                            for raw in list.split(',') {
                                let item = raw.trim().strip_prefix("type ").unwrap_or(raw.trim()).trim();
                                if item.is_empty() {
                                    continue;
                                }
                                if let Some((inner, outer)) = item.split_once(" as ") {
                                    let inner = inner.trim();
                                    let outer = outer.trim();
                                    if outer == exported_name && !inner.is_empty() {
                                        return Some((spec.to_string(), inner.to_string()));
                                    }
                                } else if item == exported_name {
                                    return Some((spec.to_string(), exported_name.to_string()));
                                }
                            }
                        }
                    }
                }
            }
        }
        rest = &rest[exp_idx + "export".len()..];
    }
    None
}

fn resolve_entry_candidate(repo_root: &Path, base_rel: &str, inner_name: &str) -> Option<String> {
    let exts = component_extensions();
    let rel_of = |p: &Path| {
        p.strip_prefix(repo_root)
            .unwrap_or(p)
            .to_string_lossy()
            .replace('\\', "/")
    };
    let candidate = repo_root.join(base_rel);
    if candidate.is_file() {
        return Some(rel_of(&candidate));
    }
    for ext in &exts {
        let with_ext = repo_root.join(format!("{base_rel}.{ext}"));
        if with_ext.is_file() {
            return Some(rel_of(&with_ext));
        }
    }
    if candidate.is_dir() {
        for stem in [inner_name, "index"] {
            if stem == "default" {
                continue;
            }
            for ext in &exts {
                let inside = candidate.join(format!("{stem}.{ext}"));
                if inside.is_file() {
                    return Some(rel_of(&inside));
                }
            }
        }
    }
    None
}

fn find_component_in_manifest_entry(repo_root: &Path, component: &str) -> Option<Result<String, String>> {
    let manifest_path = ["statecraft.yaml", "statecraft.yml"]
        .iter()
        .map(|n| repo_root.join(n))
        .find(|p| p.is_file())?;
    let manifest = crate::live_source::manifest::load_manifest(&manifest_path).ok()?;
    let (barrel_text, barrel_dir) = match manifest.build.entry_source.as_ref() {
        Some(src) => (src.clone(), repo_root.to_path_buf()),
        None => {
            let text = std::fs::read_to_string(&manifest.build.entry_abs).ok()?;
            let dir = manifest.build.entry_abs.parent().unwrap_or(repo_root).to_path_buf();
            (text, dir)
        }
    };
    let (spec, inner) = direct_reexport_specifier(&barrel_text, component)?;
    let aliases = manifest_path_aliases(repo_root);
    let aliased = apply_manifest_alias(&aliases, &spec);
    if aliased.is_none() {
        if let Some(pkg) = bare_package_name(&spec) {
            return Some(Err(format!(
                "'{component}' comes from {pkg}, an installed package, so its source is not in this repository and cannot be edited here."
            )));
        }
    }
    let resolved_rel = match aliased {
        Some(a) => a.trim_start_matches("./").to_string(),
        None => {
            let joined = barrel_dir.join(&spec);
            let mut norm = PathBuf::new();
            for c in joined.components() {
                match c {
                    Component::CurDir => {}
                    Component::ParentDir => {
                        norm.pop();
                    }
                    other => norm.push(other.as_os_str()),
                }
            }
            let root_canon = repo_root.canonicalize().ok();
            norm.strip_prefix(repo_root)
                .ok()
                .or_else(|| root_canon.as_deref().and_then(|rc| norm.strip_prefix(rc).ok()))?
                .to_string_lossy()
                .replace('\\', "/")
        }
    };
    resolve_entry_candidate(repo_root, &resolved_rel, &inner).map(Ok)
}

/// The file types a React or Vue component can be written in. One list,
/// shared with the worker's search
/// (`services/journey-worker/src/componentImport/componentExtensions.json`).
pub fn component_extensions() -> Vec<String> {
    serde_json::from_str(include_str!(
        "../../../services/journey-worker/src/componentImport/componentExtensions.json"
    ))
    .expect("componentExtensions.json is a list of strings")
}

/// The files under `scope` in the repository at `folder` that git does not
/// ignore, tracked or not, relative to `folder`. Built output such as `dist/`
/// is left out by the repository's own ignore rules. `None` when git cannot
/// list them.
fn files_git_does_not_ignore(folder: &Path, scope: &str) -> Option<Vec<String>> {
    let mut cmd = Command::new("git");
    crate::process_registry::configure_no_window_std(&mut cmd);
    let out = cmd
        .arg("-C")
        .arg(folder)
        .args(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--"])
        .arg(if scope.is_empty() { "." } else { scope })
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let mut files: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .split('\0')
        .filter(|f| !f.is_empty())
        .map(ToOwned::to_owned)
        .collect();
    files.dedup();
    Some(files)
}

/// The files under the design system's tree named after the component,
/// sorted, with the tree searched. See [`find_component_source`].
fn component_source_matches(repo_root: &Path, component: &str) -> Result<(String, Vec<String>), String> {
    let scopes = crate::folder_apply::derive_ds_source_tree(repo_root)
        .filter(|dirs| !dirs.is_empty())
        .ok_or_else(|| {
            format!(
                "Couldn't work out which directory holds this design system's components: \
                 no readable statecraft.yaml at {}. Pass --source <repo-relative-path>.",
                repo_root.display()
            )
        })?;
    let scope_label = scopes.join(", ");

    let exts = component_extensions();
    let kebab = to_kebab_case(component);
    let has_ext = |path: &Path| {
        path.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| exts.iter().any(|x| x == e))
    };
    // Files in `node_modules` come from a package and cannot be edited.
    let in_packages = |rel: &str| rel.split('/').any(|part| part == "node_modules" || part == ".git");
    let mut exact_matches: Vec<String> = Vec::new();
    let mut kebab_matches: Vec<String> = Vec::new();

    for scope in &scopes {
        match files_git_does_not_ignore(repo_root, scope) {
            Some(files) => {
                for rel in files {
                    if in_packages(&rel) || !repo_root.join(&rel).is_file() {
                        continue;
                    }
                    let path = Path::new(&rel);
                    if !has_ext(path) {
                        continue;
                    }
                    if path.file_stem().is_some_and(|s| s == component) {
                        exact_matches.push(rel);
                    } else if kebab != component && path.file_stem().is_some_and(|s| s == kebab.as_str()) {
                        kebab_matches.push(rel);
                    }
                }
            }
            // Not a git checkout: every file under the tree.
            None => {
                let mut stack = vec![repo_root.join(scope)];
                while let Some(dir) = stack.pop() {
                    let Ok(entries) = std::fs::read_dir(&dir) else {
                        continue;
                    };
                    for entry in entries.flatten() {
                        let path = entry.path();
                        let Ok(rel) = path.strip_prefix(repo_root) else {
                            continue;
                        };
                        let rel = rel.to_string_lossy().replace('\\', "/");
                        if in_packages(&rel) {
                            continue;
                        }
                        if path.is_dir() {
                            stack.push(path);
                        } else if has_ext(&path) {
                            if path.file_stem().is_some_and(|s| s == component) {
                                exact_matches.push(rel);
                            } else if kebab != component && path.file_stem().is_some_and(|s| s == kebab.as_str()) {
                                kebab_matches.push(rel);
                            }
                        }
                    }
                }
            }
        }
    }

    let mut matches = if !exact_matches.is_empty() { exact_matches } else { kebab_matches };
    matches.sort();
    matches.dedup();
    Ok((scope_label, matches))
}


/// The `aliases:` of the `statecraft.yaml` in `folder` that point at a path:
/// name and path, as written.
fn manifest_path_aliases(folder: &Path) -> Vec<(String, String)> {
    let Some(raw) = ["statecraft.yaml", "statecraft.yml"]
        .iter()
        .find_map(|name| std::fs::read_to_string(folder.join(name)).ok())
    else {
        return Vec::new();
    };
    let Ok(doc) = serde_yaml::from_str::<serde_yaml::Value>(&raw) else {
        return Vec::new();
    };
    doc.get("aliases")
        .and_then(|a| a.as_sequence())
        .map(|list| {
            list.iter()
                .filter_map(|a| {
                    let name = a.get("name")?.as_str()?.trim().to_string();
                    let path = a.get("path")?.as_str()?.trim().to_string();
                    (!name.is_empty() && !path.is_empty()).then_some((name, path))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `spec` with the longest matching alias from `statecraft.yaml` applied, as
/// the build applies it: an alias matches its name and anything under it.
fn apply_manifest_alias(aliases: &[(String, String)], spec: &str) -> Option<String> {
    aliases
        .iter()
        .filter_map(|(name, path)| {
            let rest = if spec == name {
                ""
            } else if let Some(rest) = spec.strip_prefix(name.as_str()) {
                if name.ends_with('/') {
                    rest
                } else {
                    rest.strip_prefix('/')?
                }
            } else {
                return None;
            };
            let base = path.trim_end_matches('/');
            Some((name.len(), if rest.is_empty() { base.to_string() } else { format!("{base}/{rest}") }))
        })
        .max_by_key(|(len, _)| *len)
        .map(|(_, out)| out)
}

/// The files in `dir` whose name without its last extension is `stem`, sorted.
fn files_named(dir: &Path, stem: &str) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_file() && p.file_stem().is_some_and(|s| s == stem))
                .collect()
        })
        .unwrap_or_default();
    found.sort();
    found
}

/// The file a stored source path means, read from the disk rather than
/// guessed. The server stores the re-export specifier from the design
/// system's YAML, which can have no extension (`src/components/Button`), an
/// alias (`@/components/ui/button`) or name a package.
///
/// 1. The path itself, when it is a file.
/// 2. The path with an alias from `statecraft.yaml` applied: that file; in a
///    folder, the one file named after the component, else the one `index`
///    file; else the one file in the parent folder named like the last part.
/// 3. The file [`find_component_source`] finds by the component's name.
///
/// The file found is then checked with [`check_component_source`]. Returns
/// its path relative to the repository's top folder, or why the edit cannot
/// be made.
pub fn resolve_component_source(folder: &Path, component: &str, stored: &str) -> Result<String, String> {
    let check = |path: &str| check_component_source(folder, path).map_err(|e| e.to_string());
    let rel_of = |p: &Path| p.strip_prefix(folder).unwrap_or(p).to_string_lossy().replace('\\', "/");
    let stored = stored.trim();
    let set_source = format!("To set the file, run `statecraft component edit` for {component} with `--source <path>`.");
    // Files that each could be the source, when a step found more than one.
    let mut several: Vec<String> = Vec::new();
    // An empty path means the design system does not record the file, so
    // only the search by name is used.
    if !stored.is_empty() {
        if folder.join(stored).is_file() {
            return check(stored);
        }
        // A path stored relative to the repository's top folder.
        if let Some(top) = repository_root(folder).ok().map(|top| top.join(stored)).filter(|p| p.is_file()) {
            return check(&top.to_string_lossy());
        }
        let aliased = apply_manifest_alias(&manifest_path_aliases(folder), stored);
        let candidate = folder.join(aliased.as_deref().unwrap_or(stored));
        if candidate.is_file() {
            return check(&rel_of(&candidate));
        }
        let named = if candidate.is_dir() {
            let named = files_named(&candidate, component);
            let index = files_named(&candidate, "index");
            if named.len() == 1 || (index.len() != 1 && !named.is_empty()) {
                named
            } else {
                index
            }
        } else if let (Some(parent), Some(last)) = (candidate.parent(), candidate.file_name()) {
            files_named(parent, &last.to_string_lossy())
        } else {
            Vec::new()
        };
        match named.as_slice() {
            [one] => return check(&rel_of(one)),
            [] => {}
            more => several = more.iter().map(|p| rel_of(p)).collect(),
        }
    }
    let matches = component_source_matches(folder, component).map(|(_, m)| m).unwrap_or_default();
    match matches.as_slice() {
        [one] => return check(one),
        [] => {}
        more => several = more.to_vec(),
    }
    if !several.is_empty() {
        return Err(format!(
            "Statecraft found more than one file that could be the source of {component}: {}. {set_source}",
            several.iter().map(|p| format!("`{p}`")).collect::<Vec<_>>().join(", ")
        ));
    }
    if stored.is_empty() {
        Err(format!(
            "Statecraft could not find the source file for {component} on this computer. \
             The design system does not record which file it is in. {set_source}"
        ))
    } else {
        Err(format!(
            "Statecraft could not find the source file for {component} on this computer. \
             The design system's YAML names `{stored}`. {set_source}"
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn git_init(dir: &Path) {
        let ok = Command::new("git").arg("-C").arg(dir).args(["init", "-q"]).status().unwrap().success();
        assert!(ok);
    }

    fn repo() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("acme");
        fs::create_dir_all(root.join("src/components")).unwrap();
        git_init(&root);
        fs::write(root.join("src/components/Button.tsx"), "export const Button = 1;").unwrap();
        fs::create_dir_all(root.join("node_modules/@acme/fakeui/src")).unwrap();
        fs::write(root.join("node_modules/@acme/fakeui/src/Card.tsx"), "").unwrap();
        fs::create_dir_all(root.join("packages/ui/src")).unwrap();
        fs::write(root.join("packages/ui/src/Badge.tsx"), "").unwrap();
        (dir, root)
    }

    #[test]
    fn a_plain_file_in_the_repository_passes() {
        let (_d, root) = repo();
        assert_eq!(check_component_source(&root, "src/components/Button.tsx").unwrap(), "src/components/Button.tsx");
        let abs = root.join("src/components/Button.tsx");
        assert_eq!(check_component_source(&root, abs.to_str().unwrap()).unwrap(), "src/components/Button.tsx");
    }

    #[test]
    fn a_file_in_node_modules_is_refused() {
        let (_d, root) = repo();
        let err = check_component_source(&root, "node_modules/@acme/fakeui/src/Card.tsx").unwrap_err();
        assert_eq!(err, SourceRefusal::FromPackage { path: "node_modules/@acme/fakeui/src/Card.tsx".into() });
        assert_eq!(
            err.to_string(),
            "node_modules/@acme/fakeui/src/Card.tsx comes from a package, so it cannot be edited here. No files were changed."
        );
    }

    #[test]
    fn a_nested_node_modules_folder_is_refused() {
        let (_d, root) = repo();
        fs::create_dir_all(root.join("packages/ui/node_modules/x")).unwrap();
        fs::write(root.join("packages/ui/node_modules/x/A.tsx"), "").unwrap();
        assert!(matches!(
            check_component_source(&root, "packages/ui/node_modules/x/A.tsx"),
            Err(SourceRefusal::FromPackage { .. })
        ));
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_workspace_package_in_the_repository_passes_as_its_real_path() {
        let (_d, root) = repo();
        std::os::unix::fs::symlink(root.join("packages/ui"), root.join("node_modules/@acme/ui")).unwrap();
        assert_eq!(
            check_component_source(&root, "node_modules/@acme/ui/src/Badge.tsx").unwrap(),
            "packages/ui/src/Badge.tsx"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_link_that_points_outside_the_repository_is_refused() {
        let (d, root) = repo();
        let outside = d.path().join("elsewhere");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("Card.tsx"), "").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("src/linked")).unwrap();
        assert!(matches!(
            check_component_source(&root, "src/linked/Card.tsx"),
            Err(SourceRefusal::OutsideRepo { .. })
        ));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_into_node_modules_is_refused() {
        let (_d, root) = repo();
        std::os::unix::fs::symlink(
            root.join("node_modules/@acme/fakeui/src/Card.tsx"),
            root.join("src/components/Card.tsx"),
        )
        .unwrap();
        assert!(matches!(
            check_component_source(&root, "src/components/Card.tsx"),
            Err(SourceRefusal::FromPackage { .. })
        ));
    }

    #[test]
    fn dot_dot_paths_are_checked_after_they_are_resolved() {
        let (d, root) = repo();
        fs::write(d.path().join("Outside.tsx"), "").unwrap();
        assert!(matches!(check_component_source(&root, "../Outside.tsx"), Err(SourceRefusal::OutsideRepo { .. })));
        assert!(matches!(
            check_component_source(&root, "src/../node_modules/@acme/fakeui/src/Card.tsx"),
            Err(SourceRefusal::FromPackage { .. })
        ));
        assert_eq!(
            check_component_source(&root, "src/components/../components/Button.tsx").unwrap(),
            "src/components/Button.tsx"
        );
    }

    #[test]
    fn a_missing_file_or_a_folder_is_refused() {
        let (_d, root) = repo();
        assert!(matches!(check_component_source(&root, "src/Nope.tsx"), Err(SourceRefusal::Missing { .. })));
        assert!(matches!(check_component_source(&root, "src/components"), Err(SourceRefusal::Missing { .. })));
    }

    #[test]
    fn a_sibling_package_in_the_same_git_repository_passes() {
        let (_d, root) = repo();
        fs::create_dir_all(root.join("packages/tokens/src")).unwrap();
        fs::write(root.join("packages/tokens/src/Colour.tsx"), "").unwrap();
        let ui = root.join("packages/ui");
        assert_eq!(
            check_component_source(&ui, "../tokens/src/Colour.tsx").unwrap(),
            "packages/tokens/src/Colour.tsx"
        );
        assert_eq!(check_component_source(&ui, "src/Badge.tsx").unwrap(), "packages/ui/src/Badge.tsx");
        // A path stored relative to the repository's top folder is found too.
        assert_eq!(
            resolve_component_source(&ui, "Colour", "packages/tokens/src/Colour.tsx").unwrap(),
            "packages/tokens/src/Colour.tsx"
        );
    }

    #[test]
    fn a_folder_outside_any_git_repository_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("Button.tsx"), "").unwrap();
        let err = check_component_source(dir.path(), "Button.tsx").unwrap_err();
        assert!(matches!(err, SourceRefusal::NotInRepository { .. }), "{err:?}");
        assert!(err.to_string().ends_with(
            "is not inside a git repository, so its files cannot be edited here. No files were changed."
        ));
    }

    #[test]
    fn a_file_git_ignores_is_refused() {
        let (_d, root) = repo();
        fs::write(root.join(".gitignore"), "dist/\n.statecraft-live-build/\n").unwrap();
        fs::create_dir_all(root.join("dist")).unwrap();
        fs::write(root.join("dist/Button.js"), "").unwrap();
        fs::create_dir_all(root.join(".statecraft-live-build/ui")).unwrap();
        fs::write(root.join(".statecraft-live-build/ui/entry.tsx"), "").unwrap();
        for path in ["dist/Button.js", ".statecraft-live-build/ui/entry.tsx"] {
            let err = check_component_source(&root, path).unwrap_err();
            let rule = if path.starts_with("dist") { "dist/" } else { ".statecraft-live-build/" };
            assert_eq!(
                err.to_string(),
                format!("git ignores {path} (rule `{rule}` in .gitignore), so it cannot be edited here. No files were changed.")
            );
        }
        assert!(check_component_source(&root, "src/components/Button.tsx").is_ok());
    }

    /// A repository whose `statecraft.yaml` has its entry in `src`, so the
    /// search by name looks there.
    fn repo_with_manifest(files: &[&str]) -> (tempfile::TempDir, PathBuf) {
        let (d, root) = repo();
        let root = root.canonicalize().unwrap();
        fs::write(
            root.join("statecraft.yaml"),
            "name: T\nslug: t\nsource:\n  live: true\nbuild:\n  framework: react\n  entry: src/index.ts\n",
        )
        .unwrap();
        fs::write(root.join("src/index.ts"), "").unwrap();
        for f in files {
            fs::create_dir_all(root.join(f).parent().unwrap()).unwrap();
            fs::write(root.join(f), "").unwrap();
        }
        (d, root)
    }

    #[test]
    fn an_edit_with_no_recorded_path_is_found_by_the_component_name() {
        let (_d, root) = repo_with_manifest(&[]);
        assert_eq!(resolve_component_source(&root, "Button", "").unwrap(), "src/components/Button.tsx");
        let err = resolve_component_source(&root, "Card", "").unwrap_err();
        assert_eq!(
            err,
            "Statecraft could not find the source file for Card on this computer. \
             The design system does not record which file it is in. \
             To set the file, run `statecraft component edit` for Card with `--source <path>`."
        );
    }

    #[test]
    fn a_source_file_that_does_not_exist_is_refused() {
        let (_d, root) = repo_with_manifest(&[]);
        let err = resolve_component_source(&root, "Card", "src/components/Card.tsx").unwrap_err();
        assert!(err.starts_with("Statecraft could not find the source file for Card on this computer."), "{err}");
        assert!(err.contains("`src/components/Card.tsx`"), "{err}");
        assert!(matches!(
            check_component_source(&root, "src/components/Card.tsx"),
            Err(SourceRefusal::Missing { .. })
        ));
    }

    #[test]
    fn two_files_named_after_the_component_are_reported_as_a_choice() {
        let (_d, root) = repo_with_manifest(&["src/widgets/Toggle.vue", "src/widgets/Toggle.ts"]);
        let want = "Statecraft found more than one file that could be the source of Toggle: \
                    `src/widgets/Toggle.ts`, `src/widgets/Toggle.vue`. \
                    To set the file, run `statecraft component edit` for Toggle with `--source <path>`.";
        assert_eq!(resolve_component_source(&root, "Toggle", "src/widgets/Toggle").unwrap_err(), want);
        assert_eq!(resolve_component_source(&root, "Toggle", "").unwrap_err(), want);
        // In a folder named after the component with no index file.
        let (_d2, root2) = repo_with_manifest(&["src/Toggle/Toggle.vue", "src/Toggle/Toggle.ts"]);
        let err = resolve_component_source(&root2, "Toggle", "src/Toggle").unwrap_err();
        assert!(err.contains("`src/Toggle/Toggle.ts`, `src/Toggle/Toggle.vue`"), "{err}");
    }

    #[test]
    fn the_search_by_name_skips_what_git_ignores_and_reads_the_shared_extensions() {
        let (_d, root) = repo_with_manifest(&["src/dist/Toggle.js", "src/build/Pill.tsx", "src/Pill.mjs"]);
        fs::write(root.join(".gitignore"), "dist/\n").unwrap();
        // `dist/` is ignored. `build/` is not, so its file is found.
        assert!(find_component_source(&root, "Toggle").is_err());
        assert_eq!(component_extensions(), ["tsx", "jsx", "ts", "js", "vue", "mjs", "cjs"]);
        let err = resolve_component_source(&root, "Pill", "").unwrap_err();
        assert!(err.contains("`src/Pill.mjs`, `src/build/Pill.tsx`"), "{err}");
    }

    #[test]
    fn a_repository_at_the_home_folder_or_the_disk_root_is_refused() {
        let home = directories::BaseDirs::new().unwrap().home_dir().canonicalize().unwrap();
        for wide in [home.clone(), home.parent().unwrap().to_path_buf(), PathBuf::from("/")] {
            let err = check_repository_root(&wide).unwrap_err();
            assert!(err.to_string().contains("holds your home folder"), "{err}");
        }
        assert!(check_repository_root(&home.join("code/acme")).is_ok());
    }

    #[test]
    fn entry_source_resolves_kebab_case_and_default_aliased_exports_and_refuses_npm_packages() {
        let (_d, root) = repo();
        let root = root.canonicalize().unwrap();
        fs::create_dir_all(root.join("src/components/ui")).unwrap();
        fs::create_dir_all(root.join("src/components/common")).unwrap();
        fs::write(root.join("src/components/ui/status-pill.tsx"), "export function StatusPill() {}").unwrap();
        fs::write(root.join("src/components/common/copy.tsx"), "export default function Copy() {}").unwrap();
        fs::write(
            root.join("statecraft.yaml"),
            "source:\n  live: true\nbuild:\n  framework: react\n  entrySource: |\n    export { StatusPill } from './src/components/ui/status-pill';\n    export { default as CopyTextButton } from '@/components/common/copy';\n    export { Button } from '@mantine/core';\naliases:\n  - name: \"@\"\n    path: ./src\n",
        )
        .unwrap();

        assert_eq!(find_component_source(&root, "StatusPill").unwrap(), "src/components/ui/status-pill.tsx");
        assert_eq!(find_component_source(&root, "CopyTextButton").unwrap(), "src/components/common/copy.tsx");
        let err = find_component_source(&root, "Button").unwrap_err();
        assert!(err.contains("@mantine/core"), "{err}");
    }
}
