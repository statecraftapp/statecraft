//! Monorepo workspace-graph parsing, used only for preflight diagnostics.
//!
//! When a user points `statecraft live register` at a package that lives inside a
//! pnpm/yarn/npm monorepo, the Vite build frequently fails because a sibling
//! workspace package hasn't been built rather than because the importer is
//! wrong. For example, `@plane/ui` re-exports from `@plane/propel`, whose
//! `packages/propel/dist/` is empty until someone runs the workspace's
//! build script. Rollup's resulting "failed to resolve" is opaque.
//!
//! This module answers one focused question before we spawn Vite: given the
//! component files we're about to bundle, which workspace siblings do they
//! import from, and which of those aren't built yet?
//!
//! The helpers are intentionally shallow:
//!   - `find_workspace_root` walks up from the scan path, reading
//!     `pnpm-workspace.yaml` or `package.json#workspaces`.
//!   - We expand the declared workspace globs against the filesystem and
//!     materialise each member's name + declared entry (`main` /
//!     `module` / `exports["."].import`).
//!   - `missing_sibling_builds` scans each component file's top-of-file
//!     imports for `@scope/name` references that match a member, and
//!     checks that member's entry file exists on disk.
//!
//! Scope: direct imports only. Transitive graphs aren't walked. If a
//! first-order sibling is built, we assume its own transitive setup is
//! the maintainer's problem. Regex-free import scanning keeps the
//! runtime cost proportional to component count, which is fine for the
//! few-hundred-file case.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;

use super::bundler::PackageManager;

/// Resolved monorepo view. `members` is keyed by package name so the
/// import-scan step can look up `@scope/name` in O(1).
#[derive(Debug, Clone)]
pub struct WorkspaceRoot {
    pub root: PathBuf,
    pub package_manager: PackageManager,
    pub members: BTreeMap<String, WorkspaceMember>,
}

/// A single workspace package. `entry_abs` is the resolved main/module/
/// exports target; when it's `Some`, we can check `.exists()` to decide
/// whether the package is built.
#[derive(Debug, Clone)]
pub struct WorkspaceMember {
    pub name: String,
    pub dir: PathBuf,
    pub entry_abs: Option<PathBuf>,
}

/// Walk up from `scan_path` looking for a monorepo root. Recognised
/// markers:
///   - `pnpm-workspace.yaml` — pnpm
///   - `package.json` with a `workspaces` field — yarn / npm
///
/// Returns `None` if no workspace config is found before the filesystem
/// root. `PackageManager` is derived from lockfile presence at the found
/// root; unknown lockfiles fall back to npm (same rule as
/// `bundler::detect_toolchain`).
pub fn find_workspace_root(scan_path: &Path) -> Option<WorkspaceRoot> {
    for dir in scan_path.ancestors() {
        // pnpm's workspace file is the clearest signal, so prefer it when
        // present, even if package.json also declares workspaces (some
        // repos set both for mixed-PM compatibility).
        let pnpm_yaml = dir.join("pnpm-workspace.yaml");
        let root_pkg = dir.join("package.json");

        let globs = if pnpm_yaml.is_file() {
            parse_pnpm_workspace(&pnpm_yaml).ok()
        } else if root_pkg.is_file() {
            parse_package_json_workspaces(&root_pkg).ok().flatten()
        } else {
            None
        };

        let Some(globs) = globs else { continue };
        let pm = detect_package_manager(dir);
        let members = expand_workspace_members(dir, &globs);
        return Some(WorkspaceRoot {
            root: dir.to_path_buf(),
            package_manager: pm,
            members,
        });
    }
    None
}

// ---------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct PnpmWorkspace {
    #[serde(default)]
    packages: Vec<String>,
}

fn parse_pnpm_workspace(path: &Path) -> anyhow::Result<Vec<String>> {
    let src = fs::read_to_string(path)?;
    let parsed: PnpmWorkspace = serde_yaml::from_str(&src)?;
    Ok(parsed.packages)
}

/// package.json supports two `workspaces` shapes:
///   - `["packages/*"]` — the common form
///   - `{ "packages": ["packages/*"], "nohoist": [...] }` — yarn-classic form
///
/// We only care about the package glob list; `nohoist` is ignored.
fn parse_package_json_workspaces(path: &Path) -> anyhow::Result<Option<Vec<String>>> {
    let src = fs::read_to_string(path)?;
    let v: serde_json::Value = serde_json::from_str(&src)?;
    let Some(ws) = v.get("workspaces") else {
        return Ok(None);
    };
    if let Some(arr) = ws.as_array() {
        return Ok(Some(
            arr.iter()
                .filter_map(|s| s.as_str().map(String::from))
                .collect(),
        ));
    }
    if let Some(packages) = ws.get("packages").and_then(|p| p.as_array()) {
        return Ok(Some(
            packages
                .iter()
                .filter_map(|s| s.as_str().map(String::from))
                .collect(),
        ));
    }
    Ok(None)
}

fn detect_package_manager(root: &Path) -> PackageManager {
    if root.join("pnpm-lock.yaml").is_file() {
        PackageManager::Pnpm
    } else if root.join("yarn.lock").is_file() {
        PackageManager::Yarn
    } else if root.join("bun.lockb").is_file() {
        PackageManager::Bun
    } else {
        PackageManager::Npm
    }
}

/// Expand workspace globs against the filesystem and materialise each
/// member's name + entry file. We support the three patterns found in
/// real repos: exact path (`packages/ui`), single-segment glob
/// (`packages/*`), and recursive glob (`packages/**/*`). Negations
/// (`!foo`) are dropped from the positive set.
fn expand_workspace_members(
    root: &Path,
    globs: &[String],
) -> BTreeMap<String, WorkspaceMember> {
    let mut out: BTreeMap<String, WorkspaceMember> = BTreeMap::new();

    // Split into positive and negative patterns so a `!packages/excluded`
    // entry doesn't get treated as an exact-match member.
    let (positives, negatives): (Vec<&str>, Vec<&str>) = globs
        .iter()
        .map(|s| s.as_str())
        .partition(|s| !s.starts_with('!'));
    let negatives: Vec<&str> = negatives.iter().map(|s| &s[1..]).collect();

    for pat in positives {
        for dir in expand_pattern(root, pat) {
            let rel = dir.strip_prefix(root).unwrap_or(&dir);
            let rel_str = rel.to_string_lossy();
            if negatives
                .iter()
                .any(|n| glob_matches(n, &rel_str))
            {
                continue;
            }
            let pkg_json = dir.join("package.json");
            if let Some(member) = read_member(&dir, &pkg_json) {
                // First-win: don't let a later glob overwrite an earlier
                // matching member.
                out.entry(member.name.clone()).or_insert(member);
            }
        }
    }

    out
}

fn expand_pattern(root: &Path, pat: &str) -> Vec<PathBuf> {
    if !pat.contains('*') {
        let p = root.join(pat);
        if p.is_dir() {
            return vec![p];
        }
        return Vec::new();
    }
    let segments: Vec<&str> = pat.split('/').collect();
    let mut current: Vec<PathBuf> = vec![root.to_path_buf()];
    for seg in segments {
        let mut next: Vec<PathBuf> = Vec::new();
        for base in &current {
            match seg {
                "*" => {
                    if let Ok(entries) = fs::read_dir(base) {
                        for entry in entries.flatten() {
                            let p = entry.path();
                            if p.is_dir() {
                                next.push(p);
                            }
                        }
                    }
                }
                "**" => {
                    // Recursive: include base + every descendant dir.
                    // Bounded depth prevents pathological repos from
                    // DoSing the walker.
                    collect_descendants(base, 0, 4, &mut next);
                }
                lit => {
                    let p = base.join(lit);
                    if p.is_dir() {
                        next.push(p);
                    }
                }
            }
        }
        current = next;
    }
    current
}

fn collect_descendants(
    dir: &Path,
    depth: u32,
    max_depth: u32,
    out: &mut Vec<PathBuf>,
) {
    if depth > max_depth {
        return;
    }
    out.push(dir.to_path_buf());
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
                // Cheap prune to match the main walker's behaviour. It is
                // not authoritative: the preflight only cares about
                // package.json-bearing dirs, and those don't live under
                // node_modules / .git.
                if name == "node_modules" || name == ".git" {
                    continue;
                }
                collect_descendants(&p, depth + 1, max_depth, out);
            }
        }
    }
}

fn glob_matches(pat: &str, rel: &str) -> bool {
    // Very small matcher: only handles the `*` wildcard within a single
    // path segment. Enough for negation patterns we expect.
    let pat_segs: Vec<&str> = pat.split('/').collect();
    let rel_segs: Vec<&str> = rel.split('/').collect();
    if pat_segs.len() != rel_segs.len() {
        return false;
    }
    for (p, r) in pat_segs.iter().zip(rel_segs.iter()) {
        if *p == "*" {
            continue;
        }
        if p != r {
            return false;
        }
    }
    true
}

/// Read a workspace member's package.json and derive its declared entry
/// file (the one we'll check for existence). Resolution order matches
/// Node's: `exports["."].import` or `exports["."]` (when it's a string)
/// beats `module`, which beats `main`. Falls back to `None` when
/// nothing points at a buildable target.
fn read_member(dir: &Path, pkg_json: &Path) -> Option<WorkspaceMember> {
    let src = fs::read_to_string(pkg_json).ok()?;
    let v: serde_json::Value = serde_json::from_str(&src).ok()?;
    let name = v.get("name")?.as_str()?.to_string();
    let entry_rel: Option<String> = entry_from_exports(&v)
        .or_else(|| v.get("module").and_then(|s| s.as_str()).map(String::from))
        .or_else(|| v.get("main").and_then(|s| s.as_str()).map(String::from));
    let entry_abs = entry_rel.map(|r| dir.join(r.trim_start_matches("./")));
    Some(WorkspaceMember {
        name,
        dir: dir.to_path_buf(),
        entry_abs,
    })
}

fn entry_from_exports(v: &serde_json::Value) -> Option<String> {
    let exports = v.get("exports")?;
    if let Some(s) = exports.as_str() {
        return Some(s.to_string());
    }
    if let Some(dot) = exports.get(".") {
        if let Some(s) = resolve_export_target(dot) {
            return Some(s);
        }
    }
    // Subpath-only exports map (`@plane/propel` style: `./tooltip`,
    // `./button`, … with no `.` root export). Pick the first target we
    // can resolve. The preflight needs only a single path to test for
    // existence: if the package ships all its subpaths from the same
    // `dist/`, a missing dist means every subpath is missing.
    if let Some(obj) = exports.as_object() {
        for (_key, val) in obj {
            if let Some(s) = resolve_export_target(val) {
                return Some(s);
            }
        }
    }
    None
}

fn resolve_export_target(val: &serde_json::Value) -> Option<String> {
    if let Some(s) = val.as_str() {
        return Some(s.to_string());
    }
    // `{ import: "./dist/index.js", require: "./dist/index.cjs" }`
    if let Some(import) = val.get("import") {
        if let Some(s) = import.as_str() {
            return Some(s.to_string());
        }
        if let Some(default) = import.get("default").and_then(|s| s.as_str()) {
            return Some(default.to_string());
        }
    }
    if let Some(default) = val.get("default").and_then(|s| s.as_str()) {
        return Some(default.to_string());
    }
    None
}





#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn write(p: &Path, s: &str) {
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(p, s).unwrap();
    }

    #[test]
    fn pnpm_workspace_yaml_parse() {
        let tmp = TempDir::new().unwrap();
        write(
            &tmp.path().join("pnpm-workspace.yaml"),
            "packages:\n  - 'packages/*'\n  - 'apps/*'\n",
        );
        let globs = parse_pnpm_workspace(&tmp.path().join("pnpm-workspace.yaml"))
            .unwrap();
        assert_eq!(globs, vec!["packages/*", "apps/*"]);
    }

    #[test]
    fn package_json_workspaces_array() {
        let tmp = TempDir::new().unwrap();
        write(
            &tmp.path().join("package.json"),
            r#"{ "workspaces": ["packages/*", "apps/*"] }"#,
        );
        let globs =
            parse_package_json_workspaces(&tmp.path().join("package.json"))
                .unwrap()
                .unwrap();
        assert_eq!(globs, vec!["packages/*", "apps/*"]);
    }

    #[test]
    fn package_json_workspaces_object() {
        let tmp = TempDir::new().unwrap();
        write(
            &tmp.path().join("package.json"),
            r#"{ "workspaces": { "packages": ["packages/*"] } }"#,
        );
        let globs =
            parse_package_json_workspaces(&tmp.path().join("package.json"))
                .unwrap()
                .unwrap();
        assert_eq!(globs, vec!["packages/*"]);
    }

    #[test]
    fn expand_pattern_single_glob() {
        let tmp = TempDir::new().unwrap();
        fs::create_dir_all(tmp.path().join("packages/a")).unwrap();
        fs::create_dir_all(tmp.path().join("packages/b")).unwrap();
        let dirs = expand_pattern(tmp.path(), "packages/*");
        let mut names: Vec<String> = dirs
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, vec!["a".to_string(), "b".to_string()]);
    }

}
