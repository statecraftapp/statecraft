//! Local coding-agent handoff runs in an isolated temp copy of the user's folder.
//!
//! 1. Copies visible files ([`crate::folder_serve::visible_files`]) without `.git`,
//!    recording sha256 + file identity ([`HandoffCopy::create`]); symlinks
//!    `node_modules` (and parent `install.installCwd` inside the same git repo)
//!    for package resolution while sandboxes block writes outside the copy.
//! 2. Confines the agent to the copy, then checks for hard links outside it
//!    ([`HandoffCopy::hard_links`]).
//! 3. Runs `verify_command` / `install.verifyCommand` (never `workspaceBuildCommand`)
//!    under macOS `sandbox-exec` ([`run_build_check`], [`BUILD_CHECK_PROFILE`]); skips if unconfined.
//! 4. Diffs/vets changes ([`HandoffCopy::plan`]), flags source conflicts, writes
//!    approved files back ([`HandoffCopy::write_back`]), and deletes the copy on drop.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};

use crate::folder_apply::{
    commit_bytes, sha256_hex, vet_handoff_plan, ApplyLimits, PlannedFile, RejectedPath,
};

/// The start of every copy folder's name, in the system temp folder.
const COPY_PREFIX: &str = "statecraft-handoff-";

/// A copy older than this is left over from a run that was killed, and is
/// deleted when the next copy is made.
const STALE_COPY_AGE: std::time::Duration = std::time::Duration::from_secs(2 * 24 * 60 * 60);

/// One file in a write-back plan, as the approval screen shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteBackFile {
    /// Path relative to the user's folder, with forward slashes.
    pub rel: String,
    /// The agent added this file. It was not in the user's folder.
    #[serde(default)]
    pub new_file: bool,
    /// The user changed this file in their folder after the copy was made, or
    /// added a file at this path. It is not overwritten unless the user
    /// chooses to.
    #[serde(default)]
    pub conflict: bool,
    pub bytes: usize,
    /// sha256 of the file when the copy was made. Empty for a new file.
    pub sha256_before: String,
    /// sha256 of the agent's version.
    pub sha256_after: String,
}

/// Maximum UTF-8 bytes returned for each side (`before` / `after`) of a
/// write-back diff preview. Full files up to `ApplyLimits::HANDOFF.max_file_bytes`
/// are still read to verify `sha256_after` before truncating at a UTF-8 char
/// boundary.
pub const MAX_DIFF_BYTES: usize = 256 * 1024;

/// On-demand before/after text preview for a single file in a [`WriteBackPlan`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteBackFileDiff {
    pub rel: String,
    pub new_file: bool,
    pub conflict: bool,
    pub binary: bool,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    pub before_bytes: usize,
    pub after_bytes: usize,
}

/// What the agent changed in the copy, vetted, for the approval screen.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteBackPlan {
    pub files: Vec<WriteBackFile>,
    /// Files the agent changed that Statecraft will not write, with the reason.
    #[serde(default)]
    pub rejected: Vec<RejectedPath>,
}

impl WriteBackPlan {
    pub fn is_empty(&self) -> bool {
        self.files.is_empty() && self.rejected.is_empty()
    }

    pub fn conflict_count(&self) -> usize {
        self.files.iter().filter(|f| f.conflict).count()
    }
}

/// The user's answer on the approval screen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "decision")]
pub enum WriteBackDecision {
    /// Write the files. Conflicts are written only when `overwrite_conflicts`
    /// is true.
    Approve {
        #[serde(default, rename = "overwriteConflicts")]
        overwrite_conflicts: bool,
    },
    Decline,
}

impl WriteBackDecision {
    /// Read one line of `statecraft local run-agent`'s standard input.
    pub fn parse_line(line: &str) -> Option<Self> {
        match line.trim() {
            "approve" => Some(Self::Approve { overwrite_conflicts: false }),
            "approve-overwrite" => Some(Self::Approve { overwrite_conflicts: true }),
            "decline" => Some(Self::Decline),
            _ => None,
        }
    }
}

/// What the write-back did.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct WriteBackOutcome {
    pub written: Vec<String>,
    /// Files left alone, with the reason.
    pub skipped: Vec<RejectedPath>,
}

/// A copy of the user's folder for one handoff run. Dropping it deletes the
/// copy.
pub struct HandoffCopy {
    /// The copy of the user's folder, canonical. The agent works here.
    root: PathBuf,
    /// The folder in the system temp folder that holds the copy, canonical.
    /// It is `root`, unless the packages are installed in a parent of the
    /// user's folder. Then it stands in for that parent, and `root` is the
    /// copy's place inside it. Dropping the copy deletes this folder.
    top: PathBuf,
    /// The check command, or why there is none.
    check: std::result::Result<BuildCheckCommand, String>,
    /// Why the packages of an install folder outside the user's folder are
    /// not in the copy. `None` when the install folder is the user's folder
    /// or a folder inside it, or when the copy includes it.
    install_skip: Option<String>,
    /// The user's folder, canonical.
    source: PathBuf,
    /// sha256 of each copied file at copy time, keyed by relative path.
    hashes: BTreeMap<String, String>,
    /// Each copied file in the user's folder at copy time: its device, inode
    /// and number of hard links. [`HandoffCopy::hard_links`] compares them
    /// after the agent exits.
    originals: BTreeMap<String, FileIdentity>,
}

/// A file's device, inode and number of names (hard links).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileIdentity {
    dev: u64,
    ino: u64,
    nlink: u64,
}

impl FileIdentity {
    #[cfg(unix)]
    fn of(meta: &fs::Metadata) -> Option<Self> {
        use std::os::unix::fs::MetadataExt;
        Some(Self { dev: meta.dev(), ino: meta.ino(), nlink: meta.nlink() })
    }

    #[cfg(not(unix))]
    fn of(_meta: &fs::Metadata) -> Option<Self> {
        None
    }
}

/// A hard link the agent made between the copy and a file outside it. The
/// file outside the copy may have been changed before the user approved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HardLinkFinding {
    /// The file's path in the copy, when the link is in the copy.
    pub copy_rel: Option<String>,
    /// The file's path in the user's folder, when Statecraft can tell which
    /// file it is.
    pub original: Option<String>,
}

impl HardLinkFinding {
    /// One line for the run's detail.
    pub fn line(&self) -> String {
        match (&self.copy_rel, &self.original) {
            (Some(copy), Some(original)) if copy == original => {
                format!("{original}: the file in the copy is also a name for this file in your folder")
            }
            (Some(copy), Some(original)) => {
                format!("{original}: the file {copy} in the copy is also a name for this file in your folder")
            }
            (None, Some(original)) => {
                format!("{original}: this file in your folder gained a second name while the agent worked")
            }
            (Some(copy), None) => {
                format!("{copy}: this file in the copy is also a name for a file outside the copy")
            }
            (None, None) => "a file outside the copy gained a second name".to_string(),
        }
    }
}

impl HandoffCopy {
    /// Copy `source` into a new folder in the system temp folder.
    /// `verify_command` is the check command passed with the handoff. Without
    /// one, the check is `install.verifyCommand` from `statecraft.yaml`.
    pub fn create(source: &Path, run_id: &str, verify_command: Option<&str>) -> Result<Self> {
        let base = std::env::temp_dir();
        remove_stale_copies(&base);
        Self::create_with_check(&base, source, run_id, verify_command)
    }

    /// As [`HandoffCopy::create`], with the parent folder as a parameter and
    /// no check command passed with the handoff.
    pub fn create_in(base: &Path, source: &Path, run_id: &str) -> Result<Self> {
        Self::create_with_check(base, source, run_id, None)
    }

    /// As [`HandoffCopy::create`], with the parent folder as a parameter.
    ///
    /// When `install.installCwd` names a parent of the user's folder, as in a
    /// monorepo that installs at its root, the copy includes that parent so
    /// the check can find the installed packages. The copy then sits at the
    /// same place inside a folder that stands in for the parent. Every other
    /// entry of the parent, and of each folder between it and the user's
    /// folder, is a link to the real one. The links are read-only for the
    /// agent and the check, because both sandboxes refuse writes outside the
    /// copy. `.git`, `.env` files and other private files are not linked.
    pub fn create_with_check(base: &Path, source: &Path, run_id: &str, verify_command: Option<&str>) -> Result<Self> {
        let source = fs::canonicalize(source)
            .with_context(|| format!("resolving folder {}", source.display()))?;
        let check = build_check_command(&source, verify_command);
        let (outer, install_skip) = match &check {
            Ok(c) => match outer_install_folder(&source, &c.install_dir) {
                Ok(outer) => (outer, None),
                Err(reason) => (None, Some(reason)),
            },
            Err(_) => (None, None),
        };
        let safe_id: String = run_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
            .take(48)
            .collect();
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let dir = base.join(format!("{COPY_PREFIX}{safe_id}-{}", &suffix[..8]));
        fs::create_dir_all(&dir).with_context(|| format!("creating {}", dir.display()))?;
        let top = fs::canonicalize(&dir).with_context(|| format!("resolving {}", dir.display()))?;
        if top.starts_with(&source) || outer.as_ref().is_some_and(|o| top.starts_with(o)) {
            let _ = fs::remove_dir_all(&top);
            return Err(anyhow!("the copy would sit inside the folder itself"));
        }
        let root = match &outer {
            Some(outer) => top.join(source.strip_prefix(outer).unwrap_or(Path::new(""))),
            None => top.clone(),
        };
        // From here on, dropping `copy` deletes the folder, so a failed copy
        // leaves nothing behind.
        let mut copy = HandoffCopy {
            root,
            top,
            source,
            check,
            install_skip,
            hashes: BTreeMap::new(),
            originals: BTreeMap::new(),
        };
        if let Some(outer) = &outer {
            copy.link_outer_folder(outer)?;
        }
        copy.fill()?;
        Ok(copy)
    }

    /// Make the copy's top folder stand in for `outer`, a parent of the
    /// user's folder: link every entry of `outer`, and of each folder between
    /// it and the user's folder, except the folders on the way down.
    fn link_outer_folder(&self, outer: &Path) -> Result<()> {
        let rel = self.source.strip_prefix(outer).map_err(|_| anyhow!("the install folder does not contain the folder"))?;
        let (mut real, mut copy) = (outer.to_path_buf(), self.top.clone());
        for part in rel.components() {
            let std::path::Component::Normal(next) = part else { continue };
            let entries = fs::read_dir(&real).with_context(|| format!("reading {}", real.display()))?;
            for entry in entries.flatten() {
                let name = entry.file_name();
                if name == next || crate::folder_serve::is_sensitive_rel(&name.to_string_lossy()) {
                    continue;
                }
                #[cfg(unix)]
                let _ = std::os::unix::fs::symlink(entry.path(), copy.join(&name));
                #[cfg(windows)]
                {
                    let dst = copy.join(&name);
                    if entry.path().is_dir() {
                        let _ = junction::create(entry.path(), &dst);
                    } else if std::os::windows::fs::symlink_file(entry.path(), &dst).is_err() {
                        let _ = fs::copy(entry.path(), &dst);
                    }
                }
            }
            real.push(next);
            copy.push(next);
            fs::create_dir_all(&copy).with_context(|| format!("creating {}", copy.display()))?;
        }
        Ok(())
    }

    fn fill(&mut self) -> Result<()> {
        let mut files: Vec<String> = crate::folder_serve::visible_files(&self.source).into_iter().collect();
        files.sort();
        for rel in files {
            let src = self.source.join(&rel);
            // The walk only lists regular files, but one could have been
            // swapped for a link since. Never follow it.
            let identity = match fs::symlink_metadata(&src) {
                Ok(meta) if meta.is_file() => FileIdentity::of(&meta),
                _ => continue,
            };
            let bytes = match fs::read(&src) {
                Ok(b) => b,
                Err(_) => continue, // removed since the walk
            };
            let dest = self.root.join(&rel);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).with_context(|| format!("creating {}", parent.display()))?;
            }
            fs::write(&dest, &bytes).with_context(|| format!("copying {rel}"))?;
            if let Some(identity) = identity {
                self.originals.insert(rel.clone(), identity);
            }
            self.hashes.insert(rel, sha256_hex(&bytes));
        }
        self.link_node_modules();
        Ok(())
    }

    /// Link each `node_modules` folder beside a copied `package.json`, so the
    /// agent's typecheck and build can resolve packages. Reads only: the
    /// agent's sandbox refuses writes that lead outside the copy.
    fn link_node_modules(&self) {
        let mut dirs: HashSet<String> = HashSet::new();
        for rel in self.hashes.keys() {
            if rel == "package.json" {
                dirs.insert(String::new());
            } else if let Some(dir) = rel.strip_suffix("/package.json") {
                dirs.insert(dir.to_string());
            }
        }
        for dir in dirs {
            let from = if dir.is_empty() { self.source.join("node_modules") } else { self.source.join(&dir).join("node_modules") };
            let real_dir = matches!(fs::symlink_metadata(&from), Ok(m) if m.is_dir());
            if !real_dir {
                continue;
            }
            let to = if dir.is_empty() { self.root.join("node_modules") } else { self.root.join(&dir).join("node_modules") };
            if fs::symlink_metadata(&to).is_ok() {
                continue;
            }
            #[cfg(unix)]
            let _ = std::os::unix::fs::symlink(&from, &to);
            #[cfg(windows)]
            let _ = junction::create(&from, &to);
        }
    }

    /// Hard links between the copy and files outside it, found after the
    /// agent exits. The agent's sandbox refuses `ln` of a file it cannot
    /// write, so this list is normally empty. It finds:
    ///
    /// - a file in the user's folder that has more names than it had when the
    ///   copy was made, wherever the new name is;
    /// - a file anywhere in the copy, including hidden folders, with more
    ///   than 1 name. When the other name is a file in the user's folder,
    ///   that file is named.
    ///
    /// A link the agent made and then removed before it exited leaves no
    /// trace, so it cannot be found here.
    pub fn hard_links(&self) -> Vec<HardLinkFinding> {
        let mut found: Vec<HardLinkFinding> = Vec::new();
        let mut by_inode: BTreeMap<(u64, u64), String> = BTreeMap::new();
        for (rel, before) in &self.originals {
            let Ok(meta) = fs::symlink_metadata(self.source.join(rel)) else { continue };
            let Some(now) = FileIdentity::of(&meta) else { continue };
            by_inode.insert((now.dev, now.ino), rel.clone());
            if now.dev == before.dev && now.ino == before.ino && now.nlink > before.nlink {
                found.push(HardLinkFinding { copy_rel: None, original: Some(rel.clone()) });
            }
        }
        let mut in_copy: Vec<(String, FileIdentity)> = Vec::new();
        collect_linked_files(&self.root, &self.root, &mut in_copy);
        in_copy.sort_by(|a, b| a.0.cmp(&b.0));
        for (rel, id) in in_copy {
            let original = by_inode.get(&(id.dev, id.ino)).cloned();
            if let Some(name) = &original {
                found.retain(|f| !(f.copy_rel.is_none() && f.original.as_deref() == Some(name.as_str())));
            }
            found.push(HardLinkFinding { copy_rel: Some(rel), original });
        }
        found
    }

    /// The copy. The agent runs here.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The user's folder.
    pub fn source(&self) -> &Path {
        &self.source
    }

    /// sha256 of each copied file at copy time.
    pub fn hashes(&self) -> &BTreeMap<String, String> {
        &self.hashes
    }

    /// Whether the agent can run the repository's build check in the copy.
    /// It can only when Node finds a `node_modules` folder from the copy: in
    /// the copy itself, or in the install folder the copy includes.
    pub fn has_installed_packages(&self) -> bool {
        has_node_modules_up_to(&self.root, &self.top)
    }

    /// Why the build check cannot run in the copy, and the command that runs
    /// it in the user's folder. `None` when it can run.
    pub fn build_check_skip(&self) -> Option<BuildCheckSkip> {
        self.build_check_plan().err()
    }

    /// The check command and the folder in the copy it runs in. It cannot
    /// run when there is no command, when the install folder is outside the
    /// user's folder and not in the copy, or when Node finds no installed
    /// packages from the folder it runs in.
    pub fn build_check_plan(&self) -> std::result::Result<BuildCheckPlan, BuildCheckSkip> {
        let skip = |reason: String, command: Option<String>, cwd: &Path| BuildCheckSkip {
            reason,
            command,
            cwd: cwd.display().to_string(),
            after_approval: false,
        };
        let check = match &self.check {
            Ok(check) => check,
            Err(reason) => return Err(skip(reason.clone(), None, &self.source)),
        };
        if let Some(reason) = &self.install_skip {
            return Err(skip(reason.clone(), Some(check.command.clone()), &check.cwd));
        }
        let Some(rel) = relative_inside(&self.source, &check.cwd) else {
            return Err(skip("the check runs outside this folder".to_string(), Some(check.command.clone()), &check.cwd));
        };
        let copy_cwd = self.root.join(&rel);
        if !has_node_modules_up_to(&copy_cwd, &self.top) {
            return Err(skip(
                format!("no installed packages in {}", check.install_dir.display()),
                Some(check.command.clone()),
                &check.cwd,
            ));
        }
        Ok(BuildCheckPlan {
            command: check.command.clone(),
            copy_root: self.top.clone(),
            copy_cwd,
            user_cwd: check.cwd.clone(),
        })
    }
}

/// Every regular file under `dir` with more than 1 name, with its path
/// relative to `root`. Links to folders, such as the `node_modules` links,
/// are not followed.
fn collect_linked_files(root: &Path, dir: &Path, out: &mut Vec<(String, FileIdentity)>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else { continue };
        if meta.is_dir() {
            collect_linked_files(root, &path, out);
        } else if meta.is_file() {
            let Some(id) = FileIdentity::of(&meta) else { continue };
            if id.nlink > 1 {
                if let Ok(rel) = path.strip_prefix(root) {
                    out.push((rel.to_string_lossy().replace('\\', "/"), id));
                }
            }
        }
    }
}

/// `path` relative to `base`, after removing `.` and `..` parts, or `None`
/// when it is outside `base`.
fn relative_inside(base: &Path, path: &Path) -> Option<PathBuf> {
    fn normal(p: &Path) -> Option<PathBuf> {
        let mut out = PathBuf::new();
        for c in p.components() {
            match c {
                std::path::Component::CurDir => {}
                std::path::Component::ParentDir => {
                    if !out.pop() {
                        return None;
                    }
                }
                other => out.push(other),
            }
        }
        Some(out)
    }
    normal(path)?.strip_prefix(normal(base)?).ok().map(Path::to_path_buf)
}

/// A build check that can run in the copy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildCheckPlan {
    /// The verify command passed with the handoff, or `install.verifyCommand`.
    pub command: String,
    /// The folder that holds the copy. The command may write only inside it.
    pub copy_root: PathBuf,
    /// The folder in the copy that the command runs in.
    pub copy_cwd: PathBuf,
    /// The same folder in the user's folder, for messages.
    pub user_cwd: PathBuf,
}

impl BuildCheckPlan {
    /// The skipped check for when the command cannot run in the copy. The
    /// user runs it in their folder after they approve the changes.
    pub fn skip_after_approval(&self, reason: String) -> BuildCheckSkip {
        BuildCheckSkip {
            reason,
            command: Some(self.command.clone()),
            cwd: self.user_cwd.display().to_string(),
            after_approval: true,
        }
    }
}

/// The result of a code handoff's build check that ran.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildCheckRun {
    /// True when the command exited with status 0.
    pub passed: bool,
    pub command: String,
    /// The folder the command ran in, as the user's folder names it.
    pub cwd: String,
    /// The end of the command's output, when it failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
}

/// How long the build check may run before it is stopped and counted as failed.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const BUILD_CHECK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// How many lines of a failed check's output are kept.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const BUILD_CHECK_OUTPUT_LINES: usize = 40;

/// What happened to a build check that Statecraft tried to run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BuildCheckOutcome {
    /// The command ran in the copy, with its writes confined to it.
    Ran(BuildCheckRun),
    /// Statecraft cannot confine the command's writes on this computer, so
    /// the command did not run.
    Skipped(BuildCheckSkip),
    /// The run was cancelled before the command finished.
    Cancelled,
}

/// The macOS tool that runs a command under a Seatbelt sandbox profile.
/// Claude Code's Bash sandbox uses the same mechanism on macOS.
#[cfg(target_os = "macos")]
const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

/// Seatbelt sandbox profile for the build check (which runs agent-modified
/// scripts/configs):
/// - Denies file writes (and `ln`) outside `COPY`, `CHECK_TMP`, and `/dev`;
///   Seatbelt matches real paths, so writes through `node_modules` symlinks fail.
/// - Denies `launchctl`, `open`, `osascript`, and Apple Events / Launch Services
///   to prevent escaping the sandbox.
/// - Denies all network access, including localhost.
#[cfg(target_os = "macos")]
const BUILD_CHECK_PROFILE: &str = r#"(version 1)
(allow default)
(deny file-write*)
(allow file-write*
  (subpath (param "COPY"))
  (subpath (param "CHECK_TMP"))
  (subpath "/dev"))
(deny process-exec
  (literal "/bin/launchctl")
  (literal "/usr/bin/open")
  (literal "/usr/bin/osascript")
  (literal "/usr/bin/osacompile")
  (literal "/usr/bin/automator")
  (literal "/usr/bin/shortcuts"))
(deny appleevent-send)
(deny mach-lookup
  (global-name "com.apple.coreservices.launchservicesd")
  (global-name "com.apple.coreservices.appleevents"))
(deny network*)
"#;

/// The only variables the build check inherits from Statecraft's own
/// environment. Statecraft may hold `GH_TOKEN`, `GITLAB_TOKEN`, API keys or
/// an `SSH_AUTH_SOCK` socket, and the check runs code the agent may have
/// changed, so nothing else is passed on. The version manager variables let
/// a `node:` setting in `statecraft.yaml` find its Node.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const BUILD_CHECK_ENV_ALLOWED: &[&str] = &[
    "PATH", "HOME", "SHELL", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM",
    "NODE_PATH", "COREPACK_HOME", "FNM_DIR", "NVM_DIR", "VOLTA_HOME",
];

/// The build check's environment: the allowed variables from `inherited`,
/// then the values Statecraft sets for the check in `set`. A credential-like
/// name ([`crate::secrets::looks_like_credential`]) is left out of both, even
/// when Statecraft sets it for the check.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn build_check_env<'a>(
    inherited: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
    set: impl IntoIterator<Item = (&'a std::ffi::OsStr, Option<&'a std::ffi::OsStr>)>,
) -> BTreeMap<std::ffi::OsString, std::ffi::OsString> {
    let mut env = BTreeMap::new();
    for (key, value) in inherited {
        let name = key.to_string_lossy();
        if BUILD_CHECK_ENV_ALLOWED.contains(&name.as_ref()) && !crate::secrets::looks_like_credential(&name) {
            env.insert(key, value);
        }
    }
    for (key, value) in set {
        if crate::secrets::looks_like_credential(&key.to_string_lossy()) {
            continue;
        }
        match value {
            Some(v) => env.insert(key.to_os_string(), v.to_os_string()),
            None => env.remove(key),
        };
    }
    env
}

/// Why Statecraft cannot confine the build check's writes on this
/// computer, or `None` when it can.
pub async fn build_check_unconfined_reason() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        // The probe fails when `sandbox-exec` is missing, or when Statecraft
        // itself runs in a sandbox that does not allow another inside it.
        let probe = tokio::process::Command::new(SANDBOX_EXEC)
            .args(["-p", "(version 1)\n(allow default)\n(deny file-write*)", "/usr/bin/true"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .await;
        match probe {
            Ok(status) if status.success() => None,
            _ => Some("the sandbox that keeps the build command from writing outside the copy did not start".to_string()),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        Some("Statecraft cannot keep the build command from writing outside the copy on this system".to_string())
    }
}

/// Run the declared build check in the copy, with its writes confined to
/// the copy and a temporary folder of its own. Nothing it does reaches the
/// user's folder, including writes through the `node_modules` links. When
/// the writes cannot be confined, the command does not run.
pub async fn run_build_check(
    plan: &BuildCheckPlan,
    cancel: impl std::future::Future<Output = ()>,
) -> BuildCheckOutcome {
    if let Some(reason) = build_check_unconfined_reason().await {
        return BuildCheckOutcome::Skipped(plan.skip_after_approval(reason));
    }
    run_confined(plan, cancel).await
}

#[cfg(not(target_os = "macos"))]
async fn run_confined(plan: &BuildCheckPlan, _cancel: impl std::future::Future<Output = ()>) -> BuildCheckOutcome {
    BuildCheckOutcome::Skipped(
        plan.skip_after_approval("Statecraft cannot keep the build command from writing outside the copy on this system".to_string()),
    )
}

/// A temporary folder for one build check, in the system temp folder.
/// `TMPDIR` points here while the check runs. Dropping it deletes it. Its
/// name starts with [`COPY_PREFIX`], so a folder left by a killed run is
/// deleted with old copies.
#[cfg(target_os = "macos")]
struct CheckTmp(PathBuf);

#[cfg(target_os = "macos")]
impl CheckTmp {
    fn create() -> std::io::Result<Self> {
        let dir = std::env::temp_dir().join(format!("{COPY_PREFIX}check-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir)?;
        Ok(Self(fs::canonicalize(&dir)?))
    }
}

#[cfg(target_os = "macos")]
impl Drop for CheckTmp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// `cmd` wrapped in `sandbox-exec`, so that it can write only inside `copy`
/// and `tmp`. Both must be real paths, with no links. The command gets only
/// the environment that [`build_check_env`] allows.
#[cfg(target_os = "macos")]
fn confine_writes(cmd: tokio::process::Command, copy: &Path, tmp: &Path) -> tokio::process::Command {
    let inner = cmd.as_std();
    let mut out = tokio::process::Command::new(SANDBOX_EXEC);
    out.arg("-D")
        .arg(format!("COPY={}", copy.display()))
        .arg("-D")
        .arg(format!("CHECK_TMP={}", tmp.display()))
        .arg("-p")
        .arg(BUILD_CHECK_PROFILE)
        .arg(inner.get_program())
        .args(inner.get_args())
        .env_clear()
        .envs(build_check_env(std::env::vars_os(), inner.get_envs()));
    if let Some(dir) = inner.get_current_dir() {
        out.current_dir(dir);
    }
    out
}

#[cfg(target_os = "macos")]
async fn run_confined(plan: &BuildCheckPlan, cancel: impl std::future::Future<Output = ()>) -> BuildCheckOutcome {
    let run = |passed: bool, output: Option<String>| BuildCheckRun {
        passed,
        command: plan.command.clone(),
        cwd: plan.user_cwd.display().to_string(),
        output,
    };
    // Seatbelt compares real paths, and the system temp folder is a link on
    // macOS (`/var` leads to `/private/var`).
    let prepared = CheckTmp::create().and_then(|tmp| {
        let root = fs::canonicalize(&plan.copy_root)?;
        let cwd = fs::canonicalize(&plan.copy_cwd)?;
        Ok((tmp, root, cwd))
    });
    let (tmp, root, cwd) = match prepared {
        Ok(p) => p,
        Err(e) => return BuildCheckOutcome::Ran(run(false, Some(format!("Statecraft could not prepare the check: {e}")))),
    };
    let mut inner = crate::node_manager::build_sh_command(&plan.command, &cwd);
    let mut path: Vec<PathBuf> = cwd
        .ancestors()
        .take_while(|d| d.starts_with(&root))
        .map(|d| d.join("node_modules").join(".bin"))
        .collect();
    if let Some(current) = std::env::var_os("PATH") {
        path.extend(std::env::split_paths(&current));
    }
    if let Ok(joined) = std::env::join_paths(path) {
        inner.env("PATH", joined);
    }
    inner
        .current_dir(&cwd)
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0")
        .env("TMPDIR", &tmp.0)
        .env("TMP", &tmp.0)
        .env("TEMP", &tmp.0);
    let mut cmd = confine_writes(inner, &root, &tmp.0);
    // A process group of its own, so that every process the command starts
    // can be stopped once it ends, whatever the outcome.
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .process_group(0)
        .kill_on_drop(true);
    let child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => return BuildCheckOutcome::Ran(run(false, Some(format!("Statecraft could not start the command: {e}")))),
    };
    let group = StopGroupOnDrop(child.id());
    let outcome = tokio::select! {
        _ = cancel => BuildCheckOutcome::Cancelled,
        done = tokio::time::timeout(BUILD_CHECK_TIMEOUT, child.wait_with_output()) => BuildCheckOutcome::Ran(match done {
            Err(_) => run(false, Some(format!(
                "Statecraft stopped the command after {} minutes.",
                BUILD_CHECK_TIMEOUT.as_secs() / 60
            ))),
            Ok(Err(e)) => run(false, Some(format!("Statecraft could not read the command's result: {e}"))),
            Ok(Ok(out)) if out.status.success() => run(true, None),
            Ok(Ok(out)) => {
                let text = format!(
                    "{}\n{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                );
                run(false, Some(failed_output(&text)))
            }
        }),
    };
    // Stop anything the command left running before the plan is written.
    drop(group);
    drop(tmp);
    outcome
}

/// Stops a build check's whole process group when dropped, so no process it
/// started can change the copy after the check ends. Holds the group
/// leader's PID, which is the group's ID.
#[cfg(target_os = "macos")]
struct StopGroupOnDrop(Option<u32>);

#[cfg(target_os = "macos")]
impl Drop for StopGroupOnDrop {
    fn drop(&mut self) {
        if let Some(pid) = self.0 {
            stop_process_group(pid);
        }
    }
}

/// Send SIGKILL to every process in the process group `pgid`. Does nothing
/// when the group has already gone.
#[cfg(unix)]
pub fn stop_process_group(pgid: u32) {
    use nix::sys::signal::{killpg, Signal};
    use nix::unistd::Pid;
    let _ = killpg(Pid::from_raw(pgid as i32), Signal::SIGKILL);
}

#[cfg(windows)]
pub fn stop_process_group(pgid: u32) {
    crate::process_registry::terminate_process_tree(pgid);
}

#[cfg(not(any(unix, windows)))]
pub fn stop_process_group(_pgid: u32) {}

/// The output kept for a failed check. When the output shows a refused
/// write, a first line says that Statecraft blocks writes outside the copy.
#[cfg(target_os = "macos")]
fn failed_output(text: &str) -> String {
    let tail = output_tail(text);
    if text.contains("Operation not permitted") || text.contains("EPERM") {
        format!(
            "Statecraft blocks writes outside the agent's copy until you approve the changes. \
             The command may have failed because it tried to write outside the copy, such as to a cache in node_modules.\n{tail}"
        )
    } else {
        tail
    }
}

/// The last lines of a command's output that are not blank.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn output_tail(text: &str) -> String {
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let start = lines.len().saturating_sub(BUILD_CHECK_OUTPUT_LINES);
    let tail = lines[start..].join("\n");
    if tail.is_empty() {
        "The command printed nothing.".to_string()
    } else {
        tail
    }
}

/// A code handoff's build check that did not run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildCheckSkip {
    /// Why it did not run, for "Skipped: <reason>".
    pub reason: String,
    /// The build command the folder's `statecraft.yaml` declares, when it
    /// declares one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// Where the user runs the check: the folder the command runs in, or the
    /// user's folder when there is no command.
    pub cwd: String,
    /// The user runs the command after they approve the changes, because
    /// Statecraft could not run it in the copy.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub after_approval: bool,
}

/// A code handoff's check command and where it runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildCheckCommand {
    /// The verify command passed with the handoff, or else
    /// `install.verifyCommand`.
    pub command: String,
    /// The folder the command runs in: the folder that holds
    /// `statecraft.yaml`. The worker runs a verify command there too.
    pub cwd: PathBuf,
    /// The folder the packages are installed in, from `install.installCwd`.
    pub install_dir: PathBuf,
}

/// The skip reason when `statecraft.yaml` declares no `install.verifyCommand`.
pub const NO_VERIFY_COMMAND: &str = "statecraft.yaml declares no install.verifyCommand";

/// The skip reason when `statecraft.yaml` declares only
/// `install.workspaceBuildCommand`. That command builds the repository's
/// packages before a bundle, so it is never used as the check.
pub const ONLY_WORKSPACE_BUILD_COMMAND: &str =
    "statecraft.yaml declares no install.verifyCommand (install.workspaceBuildCommand is not used as the check)";

/// The check for a code handoff to `folder`: `passed`, the verify command
/// passed with the handoff, or else `install.verifyCommand` from
/// `folder/statecraft.yaml`. Statecraft does not guess a command from
/// `package.json` scripts, the package manager or
/// `install.workspaceBuildCommand`. With no command, the error says why.
pub fn build_check_command(folder: &Path, passed: Option<&str>) -> std::result::Result<BuildCheckCommand, String> {
    let declared = crate::live_source::manifest::read_handoff_check(&folder.join("statecraft.yaml"));
    let passed = passed.map(str::trim).filter(|c| !c.is_empty()).map(str::to_string);
    let install_dir = declared.as_ref().map(|d| d.install_dir.clone()).unwrap_or_else(|| folder.to_path_buf());
    let command = match (passed, declared.as_ref().and_then(|d| d.verify_command.clone())) {
        (Some(c), _) | (None, Some(c)) => c,
        (None, None) if declared.as_ref().is_some_and(|d| d.has_workspace_build_command) => {
            return Err(ONLY_WORKSPACE_BUILD_COMMAND.to_string());
        }
        (None, None) => return Err(NO_VERIFY_COMMAND.to_string()),
    };
    Ok(BuildCheckCommand { command, cwd: folder.to_path_buf(), install_dir })
}

/// The install folder to include in the copy of `source`, when it is a
/// parent of `source`. `Ok(None)` when it is `source` or a folder inside it,
/// or does not exist. A parent is included only when it is inside the git
/// repository that holds `source`, so a copy never stands in for a home
/// folder or another project. Any other install folder is an error with the
/// reason for the skipped check.
fn outer_install_folder(source: &Path, install_dir: &Path) -> std::result::Result<Option<PathBuf>, String> {
    let Ok(install) = fs::canonicalize(install_dir) else { return Ok(None) };
    if install.starts_with(source) {
        return Ok(None);
    }
    let shown = install_dir.display();
    if !source.starts_with(&install) {
        return Err(format!(
            "install.installCwd names {shown}, which does not contain this folder, so Statecraft cannot add its packages to the copy"
        ));
    }
    let git_top = source.ancestors().find(|dir| fs::symlink_metadata(dir.join(".git")).is_ok());
    match git_top {
        Some(top) if install.starts_with(top) => Ok(Some(install)),
        _ => Err(format!(
            "install.installCwd names {shown}, which is outside this folder's git repository, so Statecraft does not add it to the copy"
        )),
    }
}

/// True when Node, resolving a package from `dir`, finds a `node_modules`
/// folder in `dir` or a parent up to and including `top`.
fn has_node_modules_up_to(dir: &Path, top: &Path) -> bool {
    dir.ancestors()
        .take_while(|d| d.starts_with(top))
        .any(|d| fs::symlink_metadata(d.join("node_modules")).is_ok())
}

impl HandoffCopy {

    /// List what the agent changed or added in the copy, vet it, and mark
    /// conflicts with the user's folder. Files the agent deleted are left
    /// alone: Statecraft never deletes.
    pub fn plan(&self) -> Result<WriteBackPlan> {
        let mut seen: Vec<String> =
            crate::folder_serve::visible_files_for_copy(&self.root, &self.source).into_iter().collect();
        seen.sort();
        let mut files = Vec::new();
        let mut unreadable = Vec::new();
        for rel in seen {
            let path = self.root.join(&rel);
            match fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_file() => {}
                _ => continue,
            }
            // No link on the path is followed, and a file with a second hard
            // link is refused, since its other name may be outside the copy.
            // [`vet_handoff_plan`] refuses a changed file that is too large.
            let bytes = match crate::confined_fs::read_regular_file(&self.root, &rel, usize::MAX) {
                Ok(bytes) => bytes,
                Err(err) => {
                    unreadable.push(RejectedPath { rel, reason: format!("{err:#}") });
                    continue;
                }
            };
            let after = sha256_hex(&bytes);
            let before = self.hashes.get(&rel);
            if before == Some(&after) {
                continue;
            }
            files.push(WriteBackFile {
                new_file: before.is_none(),
                conflict: false,
                bytes: bytes.len(),
                sha256_before: before.cloned().unwrap_or_default(),
                sha256_after: after,
                rel,
            });
        }
        let copied: HashSet<String> = self.hashes.keys().cloned().collect();
        let planned: Vec<PlannedFile> = files.iter().map(to_planned).collect();
        let mut rejected = vet_handoff_plan(&planned, &copied, ApplyLimits::HANDOFF);
        rejected.extend(unreadable);
        if rejected.iter().any(|r| r.rel.is_empty()) {
            // A whole-plan refusal (too many files or bytes): write nothing.
            return Ok(WriteBackPlan { files: Vec::new(), rejected });
        }
        let refused: HashSet<&str> = rejected.iter().map(|r| r.rel.as_str()).collect();
        files.retain(|f| !refused.contains(f.rel.as_str()));
        for f in &mut files {
            f.conflict = self.conflicts(f);
        }
        Ok(WriteBackPlan { files, rejected })
    }

    /// How many files the agent changed, added or deleted in the copy, with
    /// no checks applied. Used to say what a cancelled run discards. A file
    /// that cannot be read counts as changed.
    pub fn changed_file_count(&self) -> usize {
        let seen: HashSet<String> =
            crate::folder_serve::visible_files_for_copy(&self.root, &self.source).into_iter().collect();
        let mut count = 0;
        for rel in &seen {
            let path = self.root.join(rel);
            match fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_file() => {}
                _ => continue,
            }
            let same = match (fs::read(&path), self.hashes.get(rel)) {
                (Ok(bytes), Some(before)) => &sha256_hex(&bytes) == before,
                _ => false,
            };
            if !same {
                count += 1;
            }
        }
        count + self.hashes.keys().filter(|rel| !seen.contains(*rel)).count()
    }

    /// True when the user's folder no longer matches the copy at `f.rel`:
    /// they changed or removed a copied file, or added a file where the agent
    /// added one.
    fn conflicts(&self, f: &WriteBackFile) -> bool {
        let target = self.source.join(&f.rel);
        if f.new_file {
            return fs::symlink_metadata(&target).is_ok();
        }
        match fs::symlink_metadata(&target) {
            Ok(meta) if meta.is_file() => {}
            _ => return true,
        }
        match fs::read(&target) {
            Ok(bytes) => sha256_hex(&bytes) != f.sha256_before,
            Err(_) => true,
        }
    }

    /// Write an approved plan into the user's folder.
    ///
    /// Conflicts are checked again here, because the user may have changed a
    /// file while the approval screen was open. A conflict is written only
    /// when `overwrite_conflicts` is true and the screen showed it as a
    /// conflict. Each file is read from the copy once, checked against the
    /// plan, and those same bytes are written, so nothing in the copy can
    /// change what was approved. A link, a hard link or anything other than
    /// a regular file in the copy is left out.
    pub fn write_back(
        &self,
        plan: &WriteBackPlan,
        overwrite_conflicts: bool,
        run_id: &str,
    ) -> Result<WriteBackOutcome> {
        let mut outcome = WriteBackOutcome::default();
        let mut to_write: Vec<PlannedFile> = Vec::new();
        let mut bodies: Vec<Vec<u8>> = Vec::new();
        for f in &plan.files {
            if self.conflicts(f) {
                if !(f.conflict && overwrite_conflicts) {
                    outcome.skipped.push(RejectedPath {
                        rel: f.rel.clone(),
                        reason: if f.conflict {
                            "you changed this file after the copy was made".to_string()
                        } else {
                            "you changed this file while the changes were waiting for approval".to_string()
                        },
                    });
                    continue;
                }
            }
            // Read the agent's version once, into memory, and write exactly
            // those bytes. Nothing is renamed out of the copy, so a link, a
            // hard link or a later change in the copy cannot reach the
            // user's folder.
            let bytes = match crate::confined_fs::read_regular_file(&self.root, &f.rel, ApplyLimits::HANDOFF.max_file_bytes) {
                Ok(bytes) if sha256_hex(&bytes) == f.sha256_after => bytes,
                Ok(_) => {
                    outcome.skipped.push(RejectedPath {
                        rel: f.rel.clone(),
                        reason: "the file changed in the copy after it was listed".to_string(),
                    });
                    continue;
                }
                Err(err) => {
                    outcome.skipped.push(RejectedPath {
                        rel: f.rel.clone(),
                        reason: format!("the file in the copy is no longer a plain file: {err:#}"),
                    });
                    continue;
                }
            };
            let mut planned = to_planned(f);
            // Overwriting a conflict: write over what is there now, or create
            // the file if the user removed it.
            let exists = fs::symlink_metadata(self.source.join(&f.rel)).is_ok();
            planned.create = !exists;
            to_write.push(planned);
            bodies.push(bytes);
        }
        if to_write.is_empty() {
            return Ok(outcome);
        }
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let (written, _journal) = commit_bytes(&self.source, run_id, &to_write, &bodies, now_ms)?;
        outcome.written = written;
        Ok(outcome)
    }

    /// Read the before/after text preview for a single file listed in `plan`.
    ///
    /// Security & correctness invariants:
    /// - Strictly allow-lists `rel` against `plan.files`.
    /// - Reads the agent's copy up to `ApplyLimits::HANDOFF.max_file_bytes` (10 MiB)
    ///   via `confined_fs::read_regular_file` and re-verifies `sha256_after` before
    ///   truncating the preview to `MAX_DIFF_BYTES` (256 KiB) on a UTF-8 char boundary.
    /// - On conflicts (or missing/symlink/dir `before` files in the user's folder),
    ///   reads `before` gracefully from `self.source` and treats unreadable/non-regular
    ///   `before` entries as `None` rather than failing the diff.
    pub fn read_file_diff(&self, plan: &WriteBackPlan, rel: &str) -> Result<WriteBackFileDiff> {
        let entry = plan
            .files
            .iter()
            .find(|f| f.rel == rel)
            .ok_or_else(|| anyhow!("`{rel}` is not in the write-back plan"))?;

        let after_raw = crate::confined_fs::read_regular_file(
            &self.root,
            &entry.rel,
            ApplyLimits::HANDOFF.max_file_bytes,
        )
        .with_context(|| format!("reading `{}` from the agent copy", entry.rel))?;
        if sha256_hex(&after_raw) != entry.sha256_after {
            anyhow::bail!("the file changed in the copy after it was listed");
        }
        let after_bytes = after_raw.len();

        let before_raw = if entry.new_file && !entry.conflict {
            None
        } else {
            // Gracefully handle missing, symlink, directory, or oversized `before`
            // files (e.g., user deleted or replaced the file on disk while the
            // agent ran).
            crate::confined_fs::read_regular_file(
                &self.source,
                &entry.rel,
                ApplyLimits::HANDOFF.max_file_bytes,
            )
            .ok()
        };
        let before_bytes = before_raw.as_ref().map_or(0, Vec::len);

        let (after_text, after_bin, after_trunc) = decode_text_preview(&after_raw, MAX_DIFF_BYTES);
        let (before_text, before_bin, before_trunc) = match before_raw.as_deref() {
            Some(bytes) => decode_text_preview(bytes, MAX_DIFF_BYTES),
            None => (None, false, false),
        };

        if after_bin || before_bin {
            return Ok(WriteBackFileDiff {
                rel: entry.rel.clone(),
                new_file: entry.new_file,
                conflict: entry.conflict,
                binary: true,
                truncated: false,
                before: None,
                after: None,
                before_bytes,
                after_bytes,
            });
        }

        Ok(WriteBackFileDiff {
            rel: entry.rel.clone(),
            new_file: entry.new_file,
            conflict: entry.conflict,
            binary: false,
            truncated: before_trunc || after_trunc,
            before: before_text,
            after: after_text,
            before_bytes,
            after_bytes,
        })
    }

    /// Delete the copy now. Dropping it does the same.
    pub fn remove(self) {
        drop(self);
    }
}

/// Decode `bytes` as a UTF-8 preview capped at `max_bytes` on a UTF-8 char
/// boundary. Returns `(text, is_binary, truncated)`.
fn decode_text_preview(bytes: &[u8], max_bytes: usize) -> (Option<String>, bool, bool) {
    if bytes.contains(&0) {
        return (None, true, false);
    }
    if bytes.len() <= max_bytes {
        return match std::str::from_utf8(bytes) {
            Ok(s) => (Some(s.to_string()), false, false),
            Err(_) => (None, true, false),
        };
    }
    let slice = &bytes[..max_bytes];
    match std::str::from_utf8(slice) {
        Ok(s) => (Some(s.to_string()), false, true),
        Err(err) if err.error_len().is_none() => {
            // Incomplete multi-byte UTF-8 sequence split right at `max_bytes`.
            let valid = std::str::from_utf8(&slice[..err.valid_up_to()]).unwrap_or("");
            (Some(valid.to_string()), false, true)
        }
        Err(_) => (None, true, false),
    }
}

impl Drop for HandoffCopy {
    fn drop(&mut self) {
        // Removes the links to the install folder without following them.
        if let Err(err) = fs::remove_dir_all(&self.top) {
            if err.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("handoff copy: could not delete {}: {err}", self.top.display());
            }
        }
    }
}

fn to_planned(f: &WriteBackFile) -> PlannedFile {
    PlannedFile {
        rel: f.rel.clone(),
        sha256_before: f.sha256_before.clone(),
        sha256_after: f.sha256_after.clone(),
        bytes: f.bytes,
        create: f.new_file,
    }
}

/// Delete copies left behind by runs that were killed before they could
/// delete their own.
fn remove_stale_copies(base: &Path) {
    let Ok(entries) = fs::read_dir(base) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name.to_string_lossy().starts_with(COPY_PREFIX) {
            continue;
        }
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > STALE_COPY_AGE);
        if old {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        _dir: tempfile::TempDir,
        repo: PathBuf,
        base: PathBuf,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let base = dir.path().join("tmp");
        fs::create_dir_all(repo.join("src")).unwrap();
        fs::create_dir_all(repo.join("node_modules/react")).unwrap();
        fs::create_dir_all(&base).unwrap();
        fs::write(repo.join("package.json"), b"{}").unwrap();
        fs::write(repo.join("src/App.tsx"), b"app v1").unwrap();
        fs::write(repo.join("src/Other.tsx"), b"other v1").unwrap();
        fs::write(repo.join(".env"), b"SECRET=1").unwrap();
        fs::write(repo.join("node_modules/react/index.js"), b"react").unwrap();
        Fixture { repo: fs::canonicalize(&repo).unwrap(), base, _dir: dir }
    }

    fn read(p: &Path) -> Vec<u8> {
        fs::read(p).unwrap()
    }

    #[test]
    fn monorepo_parent_gitignore_and_git_exclude_apply_to_copy_plan_without_reading_temp_parents() {
        let dir = tempfile::tempdir().unwrap();
        let mono = dir.path().join("mono");
        let pkg = mono.join("packages/web");
        let base = dir.path().join("tmp");
        fs::create_dir_all(mono.join(".git/info")).unwrap();
        fs::create_dir_all(pkg.join("src")).unwrap();
        fs::create_dir_all(&base).unwrap();

        // Stray .gitignore in the temp parent must not hide `.tsx` files in the copy.
        fs::write(base.join(".gitignore"), b"*.tsx\n").unwrap();
        // Monorepo root .gitignore and .git/info/exclude.
        fs::write(
            mono.join(".gitignore"),
            b"*.gen.ts\n.turbo/\n/packages/web/generated/\n/root-only.txt\n",
        )
        .unwrap();
        fs::write(mono.join(".git/info/exclude"), b"*.exclude.ts\n").unwrap();
        // Package .gitignore un-ignores one specific `.gen.ts` file.
        fs::write(pkg.join(".gitignore"), b"!keep.gen.ts\n").unwrap();
        fs::write(pkg.join("src/App.tsx"), b"v1").unwrap();

        let copy = HandoffCopy::create_in(&base, &pkg, "mono-gi").unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"v2").unwrap();
        fs::write(copy.root().join("types.gen.ts"), b"export type X = 1;").unwrap();
        fs::write(copy.root().join("keep.gen.ts"), b"export const keep = 1;").unwrap();
        fs::create_dir_all(copy.root().join(".turbo")).unwrap();
        fs::write(copy.root().join(".turbo/cache.json"), b"{}").unwrap();
        fs::create_dir_all(copy.root().join("generated")).unwrap();
        fs::write(copy.root().join("generated/schema.ts"), b"export {}").unwrap();
        fs::write(copy.root().join("root-only.txt"), b"allowed in subpackage").unwrap();
        fs::write(copy.root().join("scratch.exclude.ts"), b"export {}").unwrap();

        let plan = copy.plan().unwrap();
        let rels: Vec<&str> = plan.files.iter().map(|f| f.rel.as_str()).collect();
        assert_eq!(rels, vec!["keep.gen.ts", "root-only.txt", "src/App.tsx"]);
        assert_eq!(copy.changed_file_count(), 3);
    }

    #[test]
    fn the_copy_has_the_visible_files_and_their_hashes() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-1").unwrap();
        assert_eq!(read(&copy.root().join("src/App.tsx")), b"app v1");
        assert_eq!(copy.hashes().get("src/App.tsx").unwrap(), &sha256_hex(b"app v1"));
        // A secret is not copied, and node_modules is a link rather than a copy.
        assert!(!copy.root().join(".env").exists());
        #[cfg(unix)]
        assert!(fs::symlink_metadata(copy.root().join("node_modules")).unwrap().file_type().is_symlink());
        #[cfg(windows)]
        assert!(junction::exists(copy.root().join("node_modules")).unwrap_or(false));
        assert!(!copy.hashes().contains_key("node_modules/react/index.js"));
        assert!(!copy.root().starts_with(&fx.repo));
    }

    #[test]
    fn a_copy_with_installed_packages_and_a_declared_command_runs_the_build_check() {
        let fx = fixture();
        fs::write(fx.repo.join("statecraft.yaml"), b"install:\n  verifyCommand: npm run build\n").unwrap();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-bc1").unwrap();
        assert!(copy.has_installed_packages());
        assert_eq!(copy.build_check_skip(), None);
        let plan = copy.build_check_plan().unwrap();
        assert_eq!(plan.command, "npm run build");
        assert_eq!(plan.copy_cwd, copy.root());
        assert_eq!(plan.user_cwd, fx.repo);
    }

    /// Named negative. Installed packages alone do not make a check: with no
    /// command in statecraft.yaml, the check is skipped and says why.
    #[test]
    fn a_copy_with_no_declared_command_skips_the_build_check() {
        let fx = fixture();
        fs::write(fx.repo.join("package.json"), br#"{"scripts":{"build":"vite build"}}"#).unwrap();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-bc0").unwrap();
        assert_eq!(
            copy.build_check_skip(),
            Some(BuildCheckSkip {
                reason: "statecraft.yaml declares no install.verifyCommand".to_string(),
                command: None,
                cwd: fx.repo.display().to_string(),
                after_approval: false,
            })
        );
    }

    fn yaml_command(fx: &Fixture, command: &str) {
        let yaml = format!("install:\n  verifyCommand: {}\n", serde_json::to_string(command).unwrap());
        fs::write(fx.repo.join("statecraft.yaml"), yaml).unwrap();
    }

    #[cfg(target_os = "macos")]
    async fn ran(plan: &BuildCheckPlan) -> BuildCheckRun {
        match run_build_check(plan, std::future::pending()).await {
            BuildCheckOutcome::Ran(run) => run,
            other => panic!("the check did not run: {other:?}"),
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_build_check_that_passes_is_reported_as_passed() {
        let fx = fixture();
        yaml_command(&fx, "true");
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-bc4").unwrap();
        let plan = copy.build_check_plan().unwrap();
        let run = ran(&plan).await;
        assert!(run.passed);
        assert_eq!(run.output, None);
        assert_eq!(run.cwd, fx.repo.display().to_string());
    }

    /// Vben, reduced: the package folder has `node_modules`, but not the
    /// tool the command runs. The check fails with its output.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_build_check_that_fails_keeps_its_output() {
        let fx = fixture();
        yaml_command(&fx, "echo building; echo 'vue-tsc: command not found' >&2; exit 127");
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-bc5").unwrap();
        let plan = copy.build_check_plan().unwrap();
        let run = ran(&plan).await;
        assert!(!run.passed);
        let output = run.output.unwrap();
        assert!(output.contains("vue-tsc: command not found"), "{output}");
        assert!(output.contains("building"), "{output}");
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_cancelled_build_check_has_no_result() {
        let fx = fixture();
        yaml_command(&fx, "sleep 30");
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-bc6").unwrap();
        let plan = copy.build_check_plan().unwrap();
        assert_eq!(run_build_check(&plan, std::future::ready(())).await, BuildCheckOutcome::Cancelled);
    }

    /// A build that writes a cache into `node_modules` writes through the
    /// copy's link into the user's folder. The sandbox refuses the write, the
    /// user's folder is unchanged, and the check fails with its output.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_write_through_a_node_modules_link_does_not_reach_the_users_folder() {
        let fx = fixture();
        yaml_command(&fx, "mkdir -p node_modules/.vite && echo cached > node_modules/.vite/deps.json");
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-bc8").unwrap();
        #[cfg(unix)]
        assert!(fs::symlink_metadata(copy.root().join("node_modules")).unwrap().file_type().is_symlink());
        #[cfg(windows)]
        assert!(junction::exists(copy.root().join("node_modules")).unwrap_or(false));
        let plan = copy.build_check_plan().unwrap();
        let run = ran(&plan).await;
        assert!(!run.passed);
        assert!(!fx.repo.join("node_modules/.vite").exists());
        let output = run.output.unwrap();
        assert!(output.contains("Operation not permitted"), "{output}");
        assert!(output.starts_with("Statecraft blocks writes outside the agent's copy"), "{output}");
    }

    /// Named negative. Changing a file inside a package is refused too, as
    /// is a write to any other folder outside the copy.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_build_check_cannot_write_to_any_folder_outside_the_copy() {
        let fx = fixture();
        let outside = fx._dir.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        let target = fs::canonicalize(outside).unwrap().join("leak.txt");
        yaml_command(&fx, &format!("echo x > node_modules/react/index.js; echo x > {}", target.display()));
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-bc9").unwrap();
        let plan = copy.build_check_plan().unwrap();
        let run = ran(&plan).await;
        assert!(!run.passed);
        assert_eq!(read(&fx.repo.join("node_modules/react/index.js")), b"react");
        assert!(!target.exists());
    }

    /// The check may write inside the copy and in its own temporary folder,
    /// which is deleted when the check ends.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_build_check_can_write_in_the_copy_and_its_temporary_folder() {
        let fx = fixture();
        yaml_command(&fx, "mkdir -p dist && echo built > dist/out.js && echo \"$TMPDIR\" > tmp-path && echo t > \"$TMPDIR/t\"");
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-bc10").unwrap();
        let plan = copy.build_check_plan().unwrap();
        let run = ran(&plan).await;
        assert!(run.passed, "{:?}", run.output);
        assert_eq!(read(&copy.root().join("dist/out.js")), b"built\n");
        assert!(!fx.repo.join("dist").exists());
        let tmp = String::from_utf8(read(&copy.root().join("tmp-path"))).unwrap();
        let tmp = PathBuf::from(tmp.trim());
        assert!(tmp.file_name().unwrap().to_string_lossy().starts_with(COPY_PREFIX), "{}", tmp.display());
        assert!(!tmp.exists());
    }

    /// Where Statecraft cannot confine the command's writes, the command
    /// does not run. The user is shown it to run after approval.
    #[cfg(not(target_os = "macos"))]
    #[tokio::test]
    async fn without_a_sandbox_the_build_check_is_skipped_and_not_run() {
        let fx = fixture();
        yaml_command(&fx, "touch ran");
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-bc11").unwrap();
        let plan = copy.build_check_plan().unwrap();
        let BuildCheckOutcome::Skipped(skip) = run_build_check(&plan, std::future::pending()).await else {
            panic!("the check ran without a sandbox");
        };
        assert!(skip.after_approval);
        assert_eq!(skip.command.as_deref(), Some("touch ran"));
        assert_eq!(skip.cwd, fx.repo.display().to_string());
        assert!(!copy.root().join("ran").exists());
    }

    #[test]
    fn a_copy_without_installed_packages_skips_the_build_check_with_no_guessed_command() {
        let fx = fixture();
        fs::remove_dir_all(fx.repo.join("node_modules")).unwrap();
        fs::write(fx.repo.join("package.json"), br#"{"scripts":{"build":"vite build","typecheck":"tsc -b"}}"#).unwrap();
        fs::write(fx.repo.join("tsconfig.json"), b"{}").unwrap();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-bc2").unwrap();
        assert!(!copy.has_installed_packages());
        assert_eq!(
            copy.build_check_skip(),
            Some(BuildCheckSkip {
                reason: "statecraft.yaml declares no install.verifyCommand".to_string(),
                command: None,
                cwd: fx.repo.display().to_string(),
                after_approval: false,
            })
        );
    }

    /// Named negative. An install folder beside the folder, not a parent of
    /// it, cannot be added to the copy. The skip says so and names the
    /// command.
    #[test]
    fn an_install_folder_that_is_not_a_parent_skips_the_check_and_says_why() {
        let fx = fixture();
        fs::remove_dir_all(fx.repo.join("node_modules")).unwrap();
        let other = fx.repo.parent().unwrap().join("other");
        fs::create_dir_all(other.join("node_modules")).unwrap();
        fs::write(
            fx.repo.join("statecraft.yaml"),
            b"install:\n  installCwd: ../other\n  verifyCommand: pnpm run typecheck\n",
        )
        .unwrap();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-bc3").unwrap();
        let skip = copy.build_check_skip().unwrap();
        assert_eq!(skip.command.as_deref(), Some("pnpm run typecheck"));
        assert_eq!(skip.cwd, fx.repo.display().to_string());
        assert_eq!(
            skip.reason,
            format!(
                "install.installCwd names {}, which does not contain this folder, so Statecraft cannot add its packages to the copy",
                fx.repo.join("../other").display()
            )
        );
    }

    /// Twenty, reduced: the design system is `packages/ui` and the packages
    /// are installed at the repository root.
    struct Monorepo {
        _dir: tempfile::TempDir,
        root: PathBuf,
        package: PathBuf,
        base: PathBuf,
    }

    fn monorepo(with_git: bool) -> Monorepo {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("twenty");
        let package = root.join("packages/ui");
        let base = dir.path().join("tmp");
        fs::create_dir_all(package.join("src")).unwrap();
        fs::create_dir_all(root.join("packages/shared/src")).unwrap();
        fs::create_dir_all(root.join("node_modules/.bin")).unwrap();
        fs::create_dir_all(&base).unwrap();
        if with_git {
            fs::create_dir_all(root.join(".git")).unwrap();
        }
        fs::write(root.join("package.json"), b"{\"workspaces\":[\"packages/*\"]}").unwrap();
        fs::write(root.join("tsconfig.base.json"), b"{}").unwrap();
        fs::write(root.join(".env"), b"SECRET=1").unwrap();
        fs::write(root.join("packages/shared/src/index.ts"), b"shared").unwrap();
        fs::write(package.join("package.json"), b"{}").unwrap();
        fs::write(package.join("tsconfig.lib.json"), b"{\"extends\":\"../../tsconfig.base.json\"}").unwrap();
        fs::write(package.join("src/index.ts"), b"ui").unwrap();
        fs::write(
            package.join("statecraft.yaml"),
            b"install:\n  installCwd: ../..\n  verifyCommand: npx tsc -p tsconfig.lib.json --noEmit\n",
        )
        .unwrap();
        Monorepo {
            root: fs::canonicalize(&root).unwrap(),
            package: fs::canonicalize(&package).unwrap(),
            base,
            _dir: dir,
        }
    }

    #[test]
    fn a_parent_install_folder_in_the_same_git_repository_is_included_in_the_copy() {
        let m = monorepo(true);
        let copy = HandoffCopy::create_in(&m.base, &m.package, "agent-mono").unwrap();
        // The agent's copy is the package, at its place inside the stand-in root.
        assert!(copy.root().ends_with("packages/ui"));
        let top = copy.root().parent().unwrap().parent().unwrap().to_path_buf();
        assert_eq!(read(&copy.root().join("src/index.ts")), b"ui");
        assert!(copy.hashes().contains_key("src/index.ts"));
        assert!(!copy.hashes().keys().any(|k| k.contains("shared")));
        // The root's entries are links (or copied files on unprivileged Windows),
        // so the check finds the packages and the root's config files.
        #[cfg(unix)]
        {
            for name in ["node_modules", "tsconfig.base.json", "package.json"] {
                assert!(fs::symlink_metadata(top.join(name)).unwrap().file_type().is_symlink(), "{name}");
            }
            assert!(fs::symlink_metadata(top.join("packages/shared")).unwrap().file_type().is_symlink());
            assert!(!fs::symlink_metadata(top.join("packages")).unwrap().file_type().is_symlink());
        }
        #[cfg(windows)]
        {
            assert!(junction::exists(top.join("node_modules")).unwrap_or(false));
            assert!(junction::exists(top.join("packages/shared")).unwrap_or(false));
            assert!(!junction::exists(top.join("packages")).unwrap_or(false));
            for name in ["tsconfig.base.json", "package.json"] {
                assert!(top.join(name).is_file(), "{name}");
            }
        }
        // Private files and git metadata are not linked.
        assert!(fs::symlink_metadata(top.join(".env")).is_err());
        assert!(fs::symlink_metadata(top.join(".git")).is_err());
        assert!(copy.has_installed_packages());
        let plan = copy.build_check_plan().unwrap();
        assert_eq!(plan.command, "npx tsc -p tsconfig.lib.json --noEmit");
        assert_eq!(plan.copy_cwd, copy.root());
        assert_eq!(plan.copy_root, top);
        assert_eq!(plan.user_cwd, m.package);
        // Deleting the copy removes the links, not what they lead to.
        drop(copy);
        assert!(!top.exists());
        assert!(m.root.join("node_modules/.bin").is_dir());
        assert_eq!(read(&m.root.join("tsconfig.base.json")), b"{}");
    }

    /// Named negative. A parent install folder outside the git repository is
    /// not added to the copy, so a copy never stands in for a home folder.
    #[test]
    fn a_parent_install_folder_outside_the_git_repository_is_not_included() {
        let m = monorepo(false);
        let copy = HandoffCopy::create_in(&m.base, &m.package, "agent-mono-nogit").unwrap();
        assert!(fs::symlink_metadata(copy.root().join("node_modules")).is_err());
        assert!(!copy.root().ends_with("packages/ui"));
        let skip = copy.build_check_skip().unwrap();
        assert_eq!(skip.command.as_deref(), Some("npx tsc -p tsconfig.lib.json --noEmit"));
        assert_eq!(
            skip.reason,
            format!(
                "install.installCwd names {}, which is outside this folder's git repository, so Statecraft does not add it to the copy",
                m.package.join("../..").display()
            )
        );
    }

    /// The check runs a tool installed at the repository root, reads the
    /// root's config file and writes only inside the copy.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_check_runs_with_the_packages_of_a_parent_install_folder() {
        let m = monorepo(true);
        let tool = m.root.join("node_modules/.bin/root-tool");
        fs::write(&tool, b"#!/bin/sh\ncat ../../tsconfig.base.json && echo checked > out.txt\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(m.package.join("statecraft.yaml"), b"install:\n  installCwd: ../..\n  verifyCommand: root-tool\n").unwrap();
        let copy = HandoffCopy::create_in(&m.base, &m.package, "agent-mono-run").unwrap();
        let plan = copy.build_check_plan().unwrap();
        let run = ran(&plan).await;
        assert!(run.passed, "{:?}", run.output);
        assert_eq!(read(&copy.root().join("out.txt")), b"checked\n");
        assert!(!m.package.join("out.txt").exists());
    }

    /// Named negative. With the root's packages linked, a write through the
    /// link is still refused.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_check_cannot_write_to_a_parent_install_folder() {
        let m = monorepo(true);
        fs::write(m.package.join("statecraft.yaml"), b"install:\n  installCwd: ../..\n  verifyCommand: echo x > ../../tsconfig.base.json\n").unwrap();
        let copy = HandoffCopy::create_in(&m.base, &m.package, "agent-mono-write").unwrap();
        let run = ran(&copy.build_check_plan().unwrap()).await;
        assert!(!run.passed);
        assert_eq!(read(&m.root.join("tsconfig.base.json")), b"{}");
    }

    #[test]
    fn a_declared_command_with_no_installed_packages_is_skipped_for_that_reason() {
        let fx = fixture();
        fs::remove_dir_all(fx.repo.join("node_modules")).unwrap();
        fs::write(fx.repo.join("statecraft.yaml"), b"install:\n  verifyCommand: pnpm run typecheck\n").unwrap();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-bc7").unwrap();
        let skip = copy.build_check_skip().unwrap();
        assert_eq!(skip.reason, format!("no installed packages in {}", fx.repo.display()));
        assert_eq!(skip.command.as_deref(), Some("pnpm run typecheck"));
    }

    #[test]
    fn the_build_check_command_comes_only_from_statecraft_yaml() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path();
        fs::write(folder.join("tsconfig.json"), b"{}").unwrap();
        fs::write(folder.join("package.json"), br#"{"packageManager":"pnpm@9.0.0","scripts":{"build":"vite build"}}"#).unwrap();
        assert_eq!(build_check_command(folder, None), Err(NO_VERIFY_COMMAND.to_string()));
        fs::write(folder.join("statecraft.yaml"), b"install:\n  verifyCommand: \"  \"\n").unwrap();
        assert_eq!(build_check_command(folder, None), Err(NO_VERIFY_COMMAND.to_string()));
        fs::write(folder.join("statecraft.yaml"), b"install:\n  verifyCommand: npx tsc -p tsconfig.lib.json --noEmit\n").unwrap();
        let check = build_check_command(folder, None).unwrap();
        assert_eq!(check.command, "npx tsc -p tsconfig.lib.json --noEmit");
        assert_eq!(check.cwd, folder);
        // The command passed with the handoff comes first.
        assert_eq!(build_check_command(folder, Some(" pnpm run typecheck ")).unwrap().command, "pnpm run typecheck");
        assert_eq!(build_check_command(folder, Some("  ")).unwrap().command, "npx tsc -p tsconfig.lib.json --noEmit");
    }

    /// Named negative. `install.workspaceBuildCommand` builds the packages
    /// before a bundle. It is never the check, and the skip says so.
    #[test]
    fn a_workspace_build_command_alone_is_not_the_check() {
        let fx = fixture();
        fs::write(fx.repo.join("statecraft.yaml"), b"install:\n  workspaceBuildCommand: npx nx build ui\n").unwrap();
        assert_eq!(build_check_command(&fx.repo, None), Err(ONLY_WORKSPACE_BUILD_COMMAND.to_string()));
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-wbc").unwrap();
        let skip = copy.build_check_skip().unwrap();
        assert_eq!(skip.reason, ONLY_WORKSPACE_BUILD_COMMAND);
        assert_eq!(skip.command, None);
        // With both, the check is verifyCommand.
        fs::write(
            fx.repo.join("statecraft.yaml"),
            b"install:\n  workspaceBuildCommand: npx nx build ui\n  verifyCommand: pnpm run typecheck\n",
        )
        .unwrap();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-wbc2").unwrap();
        assert_eq!(copy.build_check_plan().unwrap().command, "pnpm run typecheck");
    }

    #[test]
    fn a_verify_command_passed_with_the_handoff_is_the_check() {
        let fx = fixture();
        let copy = HandoffCopy::create_with_check(&fx.base, &fx.repo, "agent-passed", Some("pnpm run lint")).unwrap();
        assert_eq!(copy.build_check_plan().unwrap().command, "pnpm run lint");
    }

    #[test]
    fn nothing_is_written_to_the_folder_before_approval() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-2").unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"app v2").unwrap();
        fs::write(copy.root().join("src/New.tsx"), b"new").unwrap();
        let plan = copy.plan().unwrap();
        assert_eq!(plan.files.len(), 2);
        assert_eq!(read(&fx.repo.join("src/App.tsx")), b"app v1");
        assert!(!fx.repo.join("src/New.tsx").exists());
    }

    #[test]
    fn new_code_files_and_images_are_listed_as_new() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-3").unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"app v2").unwrap();
        fs::write(copy.root().join("src/Checkout.tsx"), b"checkout").unwrap();
        fs::create_dir_all(copy.root().join("public/images")).unwrap();
        fs::write(copy.root().join("public/images/hero.png"), b"png").unwrap();
        let plan = copy.plan().unwrap();
        let by_rel: BTreeMap<&str, &WriteBackFile> = plan.files.iter().map(|f| (f.rel.as_str(), f)).collect();
        assert!(!by_rel["src/App.tsx"].new_file);
        assert!(by_rel["src/Checkout.tsx"].new_file);
        assert!(by_rel["public/images/hero.png"].new_file);
        assert!(plan.rejected.is_empty(), "{:?}", plan.rejected);
    }

    #[test]
    fn files_that_could_run_code_or_hold_secrets_are_refused() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-4").unwrap();
        fs::write(copy.root().join("vite.config.ts"), b"export default {}").unwrap();
        fs::write(copy.root().join("run.sh"), b"rm -rf /").unwrap();
        fs::write(copy.root().join(".env.local"), b"KEY=1").unwrap();
        fs::write(copy.root().join("src/Ok.tsx"), b"ok").unwrap();
        let plan = copy.plan().unwrap();
        let listed: Vec<&str> = plan.files.iter().map(|f| f.rel.as_str()).collect();
        assert_eq!(listed, vec!["src/Ok.tsx"]);
        let refused: Vec<&str> = plan.rejected.iter().map(|r| r.rel.as_str()).collect();
        assert!(refused.contains(&"vite.config.ts"), "{refused:?}");
        assert!(refused.contains(&"run.sh"), "{refused:?}");
    }

    #[test]
    fn approval_writes_changed_and_new_files() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-5").unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"app v2").unwrap();
        fs::write(copy.root().join("src/New.tsx"), b"new").unwrap();
        let plan = copy.plan().unwrap();
        let out = copy.write_back(&plan, false, "handoff_copy_test_5").unwrap();
        assert_eq!(out.written.len(), 2);
        assert!(out.skipped.is_empty());
        assert_eq!(read(&fx.repo.join("src/App.tsx")), b"app v2");
        assert_eq!(read(&fx.repo.join("src/New.tsx")), b"new");
        cleanup_state("handoff_copy_test_5");
    }

    #[test]
    fn a_file_edited_during_the_run_is_a_conflict_and_is_kept() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-6").unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"agent version").unwrap();
        fs::write(copy.root().join("src/Other.tsx"), b"other v2").unwrap();
        // The user edits App.tsx while the agent works.
        fs::write(fx.repo.join("src/App.tsx"), b"user version").unwrap();
        let plan = copy.plan().unwrap();
        let app = plan.files.iter().find(|f| f.rel == "src/App.tsx").unwrap();
        assert!(app.conflict);
        assert_eq!(plan.conflict_count(), 1);

        let out = copy.write_back(&plan, false, "handoff_copy_test_6").unwrap();
        assert_eq!(out.written, vec!["src/Other.tsx".to_string()]);
        assert_eq!(out.skipped.len(), 1);
        assert_eq!(read(&fx.repo.join("src/App.tsx")), b"user version");
        cleanup_state("handoff_copy_test_6");
    }

    #[test]
    fn a_conflict_is_overwritten_only_when_the_user_chooses() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-7").unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"agent version").unwrap();
        fs::write(fx.repo.join("src/App.tsx"), b"user version").unwrap();
        let plan = copy.plan().unwrap();
        let out = copy.write_back(&plan, true, "handoff_copy_test_7").unwrap();
        assert_eq!(out.written, vec!["src/App.tsx".to_string()]);
        assert_eq!(read(&fx.repo.join("src/App.tsx")), b"agent version");
        cleanup_state("handoff_copy_test_7");
    }

    #[test]
    fn a_file_changed_after_the_screen_was_shown_is_never_overwritten() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-8").unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"agent version").unwrap();
        let plan = copy.plan().unwrap();
        assert!(!plan.files[0].conflict);
        fs::write(fx.repo.join("src/App.tsx"), b"user version").unwrap();
        let out = copy.write_back(&plan, true, "handoff_copy_test_8").unwrap();
        assert!(out.written.is_empty());
        assert_eq!(read(&fx.repo.join("src/App.tsx")), b"user version");
    }

    #[test]
    fn a_new_file_the_user_also_added_is_a_conflict() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-9").unwrap();
        fs::write(copy.root().join("src/New.tsx"), b"agent").unwrap();
        fs::write(fx.repo.join("src/New.tsx"), b"user").unwrap();
        let plan = copy.plan().unwrap();
        assert!(plan.files[0].new_file && plan.files[0].conflict);
        let out = copy.write_back(&plan, false, "handoff_copy_test_9").unwrap();
        assert!(out.written.is_empty());
        assert_eq!(read(&fx.repo.join("src/New.tsx")), b"user");
    }

    #[test]
    fn content_changed_in_the_copy_after_listing_is_not_written() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-10").unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"listed").unwrap();
        let plan = copy.plan().unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"swapped").unwrap();
        let out = copy.write_back(&plan, false, "handoff_copy_test_10").unwrap();
        assert!(out.written.is_empty());
        assert_eq!(read(&fx.repo.join("src/App.tsx")), b"app v1");
    }

    #[cfg(unix)]
    #[test]
    fn a_file_swapped_for_a_link_after_listing_is_not_written() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-14").unwrap();
        let outside = fx.base.join("outside.txt");
        fs::write(&outside, b"listed").unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"listed").unwrap();
        fs::write(copy.root().join("src/New.tsx"), b"listed").unwrap();
        let plan = copy.plan().unwrap();
        assert_eq!(plan.files.len(), 2);
        // After the check, both files become links to a file with the same
        // bytes, so the hash alone would still match.
        for rel in ["src/App.tsx", "src/New.tsx"] {
            fs::remove_file(copy.root().join(rel)).unwrap();
            std::os::unix::fs::symlink(&outside, copy.root().join(rel)).unwrap();
        }
        let out = copy.write_back(&plan, false, "handoff_copy_test_14").unwrap();
        assert!(out.written.is_empty(), "{out:?}");
        assert_eq!(out.skipped.len(), 2);
        assert_eq!(read(&fx.repo.join("src/App.tsx")), b"app v1");
        assert!(fs::symlink_metadata(fx.repo.join("src/New.tsx")).is_err());
        cleanup_state("handoff_copy_test_14");
    }

    #[test]
    fn a_copy_with_no_hard_links_has_no_findings() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-hl0").unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"agent").unwrap();
        assert_eq!(copy.hard_links(), Vec::new());
    }

    /// A hard link in a hidden folder of the copy to a file in the user's
    /// folder is found, and the file in the user's folder is named.
    #[cfg(unix)]
    #[test]
    fn a_hard_link_in_the_copy_names_the_file_in_the_users_folder() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-hl1").unwrap();
        fs::create_dir_all(copy.root().join(".hidden")).unwrap();
        fs::hard_link(fx.repo.join("src/App.tsx"), copy.root().join(".hidden/x")).unwrap();
        assert_eq!(
            copy.hard_links(),
            vec![HardLinkFinding { copy_rel: Some(".hidden/x".to_string()), original: Some("src/App.tsx".to_string()) }]
        );
    }

    /// Named negative. A link made outside the copy, such as in a temporary
    /// folder, is found from the file's link count in the user's folder.
    #[cfg(unix)]
    #[test]
    fn a_hard_link_outside_the_copy_is_found_from_the_users_file() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-hl2").unwrap();
        fs::hard_link(fx.repo.join("src/Other.tsx"), fx.base.join("elsewhere")).unwrap();
        let found = copy.hard_links();
        assert_eq!(found, vec![HardLinkFinding { copy_rel: None, original: Some("src/Other.tsx".to_string()) }]);
        assert_eq!(found[0].line(), "src/Other.tsx: this file in your folder gained a second name while the agent worked");
    }

    /// The build check never inherits a credential: only the allowed
    /// variables pass, and a credential-like name is dropped even when
    /// Statecraft sets it for the check.
    #[test]
    fn the_build_check_environment_has_no_credentials() {
        use std::ffi::{OsStr, OsString};
        let inherited = [
            "PATH", "HOME", "GH_TOKEN", "GITLAB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_TOKEN",
            "SSH_AUTH_SOCK", "ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY", "NPM_TOKEN", "BACKEND_URL",
        ]
        .map(|k| (OsString::from(k), OsString::from("value")));
        let set = [
            (OsStr::new("TMPDIR"), Some(OsStr::new("/tmp/check"))),
            (OsStr::new("NODE_AUTH_TOKEN"), Some(OsStr::new("secret"))),
        ];
        let env = build_check_env(inherited, set);
        let keys: Vec<String> = env.keys().map(|k| k.to_string_lossy().into_owned()).collect();
        assert_eq!(keys, vec!["HOME", "PATH", "TMPDIR"]);
    }

    /// Run for real: the check's whole environment is the allowed list,
    /// the values Statecraft sets, and what `sh` adds itself.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_build_check_runs_with_only_the_allowed_environment() {
        let fx = fixture();
        yaml_command(&fx, "env > env.txt");
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-env").unwrap();
        let plan = copy.build_check_plan().unwrap();
        let run = ran(&plan).await;
        assert!(run.passed, "{:?}", run.output);
        let text = String::from_utf8(read(&copy.root().join("env.txt"))).unwrap();
        let set_by_statecraft = ["TMPDIR", "TMP", "TEMP", "COREPACK_ENABLE_DOWNLOAD_PROMPT"];
        let set_by_sh = ["PWD", "OLDPWD", "SHLVL", "_"];
        for line in text.lines() {
            let key = line.split('=').next().unwrap();
            assert!(
                BUILD_CHECK_ENV_ALLOWED.contains(&key) || set_by_statecraft.contains(&key) || set_by_sh.contains(&key),
                "unexpected variable {key}"
            );
        }
        assert!(text.lines().any(|l| l.starts_with("PATH=")));
    }

    /// The check cannot start a process outside its sandbox through
    /// `launchctl`, `open` or `osascript`.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_build_check_cannot_start_launchctl_open_or_osascript() {
        let fx = fixture();
        yaml_command(&fx, "for t in /bin/launchctl /usr/bin/open /usr/bin/osascript; do $t -h >/dev/null 2>&1; echo \"$t=$?\"; done; exit 1");
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-exec").unwrap();
        let plan = copy.build_check_plan().unwrap();
        let output = ran(&plan).await.output.unwrap();
        for tool in ["/bin/launchctl", "/usr/bin/open", "/usr/bin/osascript"] {
            assert!(output.contains(&format!("{tool}=126")), "{output}");
        }
    }

    /// The check has no network access, including to a server on
    /// localhost such as the local editor server.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_build_check_cannot_connect_to_a_local_server() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let fx = fixture();
        yaml_command(&fx, &format!("/usr/bin/curl -sS -m 5 http://127.0.0.1:{port}/ -o /dev/null"));
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-net").unwrap();
        let plan = copy.build_check_plan().unwrap();
        let run = ran(&plan).await;
        assert!(!run.passed);
        assert!(run.output.unwrap().contains("Failed to connect"));
        listener.set_nonblocking(true).unwrap();
        assert!(listener.accept().is_err(), "the check reached the server");
    }

    /// A real Vite build and a real `tsc` check pass under the sandbox.
    /// Needs a `node_modules` folder with `vite`, `typescript`, `react` and
    /// `react-dom`: set `STATECRAFT_TEST_NODE_MODULES` to its path and run
    /// with `--ignored`.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore]
    async fn a_real_vite_and_tsc_build_runs_under_the_sandbox() {
        let node_modules = PathBuf::from(std::env::var("STATECRAFT_TEST_NODE_MODULES").expect("STATECRAFT_TEST_NODE_MODULES"));
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let base = dir.path().join("tmp");
        fs::create_dir_all(repo.join("src")).unwrap();
        fs::create_dir_all(&base).unwrap();
        // The copy links only a real `node_modules` folder, so build one of
        // links to the given packages.
        fs::create_dir_all(repo.join("node_modules")).unwrap();
        for entry in fs::read_dir(&node_modules).unwrap().flatten() {
            std::os::unix::fs::symlink(entry.path(), repo.join("node_modules").join(entry.file_name())).unwrap();
        }
        fs::write(repo.join("package.json"), br#"{"name":"t","private":true,"type":"module"}"#).unwrap();
        fs::write(repo.join("index.html"), br#"<!doctype html><div id="root"></div><script type="module" src="/src/main.tsx"></script>"#).unwrap();
        fs::write(
            repo.join("src/main.tsx"),
            b"import { createRoot } from 'react-dom/client';\nconst App = () => <p>Hello</p>;\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
        )
        .unwrap();
        fs::write(
            repo.join("tsconfig.json"),
            br#"{"compilerOptions":{"jsx":"react-jsx","strict":true,"noEmit":true,"module":"esnext","moduleResolution":"bundler","target":"es2022","lib":["dom","es2022"],"skipLibCheck":true,"types":[]},"include":["src"]}"#,
        )
        .unwrap();
        fs::write(repo.join("statecraft.yaml"), b"install:\n  verifyCommand: tsc -p . && vite build\n").unwrap();
        let copy = HandoffCopy::create_in(&base, &repo, "agent-vite").unwrap();
        let plan = copy.build_check_plan().unwrap();
        let run = ran(&plan).await;
        assert!(run.passed, "{:?}", run.output);
        assert!(copy.root().join("dist/index.html").exists());
        assert!(!repo.join("dist").exists());
    }

    /// The build check's sandbox refuses `ln` of a file it cannot write, so
    /// the check cannot make a second name for a file in the user's folder
    /// and change it through the copy.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_build_check_cannot_hard_link_a_file_from_the_users_folder() {
        let fx = fixture();
        let original = fx.repo.join("src/App.tsx");
        yaml_command(&fx, &format!("ln {} x && echo changed > x", original.display()));
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-hl3").unwrap();
        let plan = copy.build_check_plan().unwrap();
        let run = ran(&plan).await;
        assert!(!run.passed);
        assert!(run.output.unwrap().contains("Operation not permitted"));
        assert!(!copy.root().join("x").exists());
        assert_eq!(read(&original), b"app v1");
        assert_eq!(copy.hard_links(), Vec::new());
    }

    #[cfg(unix)]
    #[test]
    fn a_file_with_a_second_hard_link_is_not_written() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-15").unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"agent").unwrap();
        let plan = copy.plan().unwrap();
        fs::hard_link(copy.root().join("src/App.tsx"), fx.base.join("other-name")).unwrap();
        let out = copy.write_back(&plan, false, "handoff_copy_test_15").unwrap();
        assert!(out.written.is_empty(), "{out:?}");
        assert_eq!(read(&fx.repo.join("src/App.tsx")), b"app v1");
        cleanup_state("handoff_copy_test_15");
    }

    #[cfg(unix)]
    #[test]
    fn a_written_file_is_new_and_does_not_follow_later_changes_in_the_copy() {
        use std::os::unix::fs::MetadataExt;
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-16").unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"approved").unwrap();
        fs::write(copy.root().join("src/New.tsx"), b"approved new").unwrap();
        let plan = copy.plan().unwrap();
        let out = copy.write_back(&plan, false, "handoff_copy_test_16").unwrap();
        assert_eq!(out.written.len(), 2);
        for rel in ["src/App.tsx", "src/New.tsx"] {
            let in_copy = fs::metadata(copy.root().join(rel)).unwrap();
            let in_user = fs::metadata(fx.repo.join(rel)).unwrap();
            // The copy's file was not moved into the user's folder.
            assert_ne!(in_copy.ino(), in_user.ino(), "{rel}");
            assert_eq!(in_user.nlink(), 1, "{rel}");
        }
        // A process writing to the copy's file afterwards cannot reach it.
        fs::write(copy.root().join("src/App.tsx"), b"changed later").unwrap();
        assert_eq!(read(&fx.repo.join("src/App.tsx")), b"approved");
        cleanup_state("handoff_copy_test_16");
    }

    #[test]
    fn a_link_in_the_copy_is_not_listed() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-11").unwrap();
        let outside = fx.base.join("outside.txt");
        fs::write(&outside, b"secret").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, copy.root().join("src/Leak.tsx")).unwrap();
        let plan = copy.plan().unwrap();
        assert!(plan.files.iter().all(|f| f.rel != "src/Leak.tsx"));
    }

    #[test]
    fn dropping_or_removing_the_copy_deletes_it() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-12").unwrap();
        let root = copy.root().to_path_buf();
        assert!(root.is_dir());
        copy.remove();
        assert!(!root.exists());
        // The user's node_modules survives: only the link was removed.
        assert!(fx.repo.join("node_modules/react/index.js").is_file());

        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-13").unwrap();
        let root = copy.root().to_path_buf();
        drop(copy);
        assert!(!root.exists());
    }

    #[test]
    fn decisions_are_read_from_plain_lines() {
        assert_eq!(WriteBackDecision::parse_line("approve\n"), Some(WriteBackDecision::Approve { overwrite_conflicts: false }));
        assert_eq!(WriteBackDecision::parse_line("approve-overwrite"), Some(WriteBackDecision::Approve { overwrite_conflicts: true }));
        assert_eq!(WriteBackDecision::parse_line("decline"), Some(WriteBackDecision::Decline));
        assert_eq!(WriteBackDecision::parse_line("yes"), None);
    }

    #[test]
    fn read_file_diff_returns_before_and_after_and_enforces_allow_list() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "diff-1").unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"app v2").unwrap();
        fs::write(copy.root().join("src/New.tsx"), b"brand new").unwrap();
        let plan = copy.plan().unwrap();

        let modified = copy.read_file_diff(&plan, "src/App.tsx").unwrap();
        assert!(!modified.new_file);
        assert!(!modified.conflict);
        assert!(!modified.binary);
        assert!(!modified.truncated);
        assert_eq!(modified.before.as_deref(), Some("app v1"));
        assert_eq!(modified.after.as_deref(), Some("app v2"));

        let added = copy.read_file_diff(&plan, "src/New.tsx").unwrap();
        assert!(added.new_file);
        assert_eq!(added.before, None);
        assert_eq!(added.after.as_deref(), Some("brand new"));

        // Non-planned file and path traversal are rejected.
        assert!(copy.read_file_diff(&plan, "src/Other.tsx").is_err());
        assert!(copy.read_file_diff(&plan, ".env").is_err());
        assert!(copy.read_file_diff(&plan, "../repo/.env").is_err());
    }

    #[test]
    fn read_file_diff_rejects_tampered_copy_and_handles_missing_before_on_conflict() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "diff-2").unwrap();
        fs::write(copy.root().join("src/App.tsx"), b"app v2").unwrap();
        // User deletes src/App.tsx on disk before plan() -> conflict with missing before.
        fs::remove_file(fx.repo.join("src/App.tsx")).unwrap();
        let plan = copy.plan().unwrap();

        let diff = copy.read_file_diff(&plan, "src/App.tsx").unwrap();
        assert!(diff.conflict);
        assert_eq!(diff.before, None);
        assert_eq!(diff.after.as_deref(), Some("app v2"));

        // Tampering with the copy after plan() fails sha256_after verification.
        fs::write(copy.root().join("src/App.tsx"), b"tampered").unwrap();
        assert!(copy.read_file_diff(&plan, "src/App.tsx").is_err());
    }

    #[test]
    fn read_file_diff_handles_binary_and_utf8_boundary_truncation() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "diff-3").unwrap();
        fs::write(copy.root().join("src/bin.tsx"), b"hello\0world").unwrap();
        // Build a >256 KiB UTF-8 file where a 3-byte char ('€') crosses MAX_DIFF_BYTES.
        let mut big = "a".repeat(MAX_DIFF_BYTES - 1);
        big.push('€');
        big.push_str("tail");
        fs::write(copy.root().join("src/Big.tsx"), big.as_bytes()).unwrap();
        let plan = copy.plan().unwrap();

        let bin = copy.read_file_diff(&plan, "src/bin.tsx").unwrap();
        assert!(bin.binary);
        assert_eq!(bin.before, None);
        assert_eq!(bin.after, None);

        let trunc = copy.read_file_diff(&plan, "src/Big.tsx").unwrap();
        assert!(!trunc.binary);
        assert!(trunc.truncated);
        assert_eq!(trunc.after_bytes, big.len());
        let preview = trunc.after.unwrap();
        assert_eq!(preview.len(), MAX_DIFF_BYTES - 1);
        assert!(preview.chars().all(|c| c == 'a'));
    }

    fn cleanup_state(run_id: &str) {
        let _ = fs::remove_dir_all(crate::folder_apply::apply_state_dir("apply-backups", run_id).unwrap());
        let _ = fs::remove_file(crate::folder_apply::journal_path(run_id).unwrap());
    }
}
