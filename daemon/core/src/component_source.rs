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
    /// Git ignores the file.
    Ignored { path: String },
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
            SourceRefusal::Ignored { path } => write!(
                f,
                "{path} is ignored by git, so it is built output and cannot be edited here. No files were changed."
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
    let out = Command::new("git")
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

/// Whether git ignores `rel`, a path relative to the repository at `root`.
/// A tracked file is never ignored.
fn ignored_by_git(root: &Path, rel: &Path) -> bool {
    Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["check-ignore", "-q", "--"])
        .arg(rel)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.code() == Some(0))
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
/// path relative to the folder's real path, with `/` separators, and `..`
/// for a file in a sibling package. A path through a link to a workspace
/// package comes back as the package's own path, so whoever edits it edits
/// the real file.
pub fn check_component_source(folder: &Path, source: &str) -> Result<String, SourceRefusal> {
    let shown = source.to_string();
    let folder_real = folder.canonicalize().map_err(|_| SourceRefusal::Missing {
        path: shown.clone(),
        repo: folder.to_path_buf(),
    })?;
    let repo = repository_root(&folder_real)?;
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
    if ignored_by_git(&repo, in_repo) {
        return Err(SourceRefusal::Ignored { path: shown });
    }
    Ok(relative_path(&folder_real, &real))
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
            "../tokens/src/Colour.tsx"
        );
        assert_eq!(check_component_source(&ui, "src/Badge.tsx").unwrap(), "src/Badge.tsx");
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
            assert_eq!(err, SourceRefusal::Ignored { path: path.into() });
            assert_eq!(
                err.to_string(),
                format!("{path} is ignored by git, so it is built output and cannot be edited here. No files were changed.")
            );
        }
        assert!(check_component_source(&root, "src/components/Button.tsx").is_ok());
    }
}
