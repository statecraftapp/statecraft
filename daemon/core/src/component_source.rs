//! Checks that a component's source file can be edited in the repository.
//!
//! The only rule: the file's real path, after following every symbolic link,
//! must be inside the repository and must not be inside a `node_modules`
//! folder. A file in `node_modules` comes from a package. Changing it changes
//! nothing in the repository, is lost on the next install, and can break the
//! build. A linked workspace package whose real path is in the repository,
//! outside `node_modules`, passes.

use std::fmt;
use std::path::{Component, Path, PathBuf};

/// Why a source file cannot be edited.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceRefusal {
    /// The file does not exist, or its real path cannot be read.
    Missing { path: String, repo: PathBuf },
    /// The file's real path is outside the repository.
    OutsideRepo { path: String, repo: PathBuf },
    /// The file's real path is inside a `node_modules` folder.
    FromPackage { path: String },
}

impl fmt::Display for SourceRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SourceRefusal::Missing { path, repo } => write!(
                f,
                "{path} does not exist in the repository at {}. No files were changed.",
                repo.display()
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
        }
    }
}

impl std::error::Error for SourceRefusal {}

/// Check a component's source file against the repository at `repo_root`.
///
/// `source` is relative to the repository, or absolute. Returns the file's
/// real path relative to the repository's real path, with `/` separators. A
/// path through a link to a workspace package comes back as the package's
/// own path, so whoever edits it edits the real file.
pub fn check_component_source(repo_root: &Path, source: &str) -> Result<String, SourceRefusal> {
    let shown = source.to_string();
    let repo = repo_root.canonicalize().map_err(|_| SourceRefusal::Missing {
        path: shown.clone(),
        repo: repo_root.to_path_buf(),
    })?;
    let joined = repo.join(source);
    let real = joined.canonicalize().map_err(|_| SourceRefusal::Missing {
        path: shown.clone(),
        repo: repo.clone(),
    })?;
    if !real.is_file() {
        return Err(SourceRefusal::Missing { path: shown, repo });
    }
    let rel = real
        .strip_prefix(&repo)
        .map_err(|_| SourceRefusal::OutsideRepo { path: shown.clone(), repo: repo.clone() })?;
    if rel.components().any(|c| matches!(c, Component::Normal(n) if n == "node_modules")) {
        return Err(SourceRefusal::FromPackage { path: shown });
    }
    Ok(rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn repo() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("acme");
        fs::create_dir_all(root.join("src/components")).unwrap();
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
}
