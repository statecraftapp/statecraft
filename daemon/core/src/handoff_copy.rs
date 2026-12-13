//! A coding-agent handoff to a local folder works on a copy of the folder.
//!
//! Claude Code and Codex write files directly. Without an Anthropic key they
//! are the only route for a handoff to a local folder, so they must not
//! write into the user's folder before the user approves. Statecraft:
//!
//! 1. copies the files the serve walk shows an agent
//!    ([`crate::folder_serve::visible_files`]) into a new folder in the
//!    system temp folder, and records each file's sha256 ([`HandoffCopy::create`]);
//! 2. runs the agent in the copy, with its file tools and shell confined to
//!    it (`configure_claude_args` and `configure_codex_args` in
//!    [`crate::local_agent_run`]);
//!    The sandboxes refuse `ln` of a file the agent cannot write, so the
//!    agent cannot give a file in the user's folder a second name in the
//!    copy and change it there. After the agent exits, Statecraft still
//!    looks for such hard links ([`HandoffCopy::hard_links`]), and stops the
//!    run and names the file if it finds one;
//! 3. lists the files the agent changed or added ([`HandoffCopy::plan`]) and
//!    vets them with [`crate::folder_apply::vet_handoff_plan`];
//! 4. marks a file as a conflict when the user changed it in their folder
//!    after the copy was made;
//! 5. writes the approved files back ([`HandoffCopy::write_back`]), leaving
//!    conflicts alone unless the user chose to overwrite them;
//! 6. deletes the copy in every outcome. Dropping a [`HandoffCopy`] deletes it.
//!
//! The copy has no `.git`, so nothing is written into the user's repository
//! metadata, as `git worktree` would. Each `node_modules` folder beside a
//! copied `package.json` is linked into the copy, so the agent can run the
//! repository's checks. The agent's sandbox refuses writes through those
//! links, because they lead outside the copy.
//!
//! After the agent finishes, Statecraft runs the build command that
//! `statecraft.yaml` declares in the copy ([`run_build_check`]). On macOS it
//! runs under `sandbox-exec`, which refuses writes outside the copy and the
//! check's own temporary folder, including writes through the
//! `node_modules` links. The sandbox also refuses network access and the
//! tools that start processes outside it, and the command gets no
//! credentials from Statecraft's environment ([`BUILD_CHECK_PROFILE`]).
//! Where no such sandbox is available, the command
//! does not run and the user is shown it to run after approval.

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
    /// The copy, canonical.
    root: PathBuf,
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
    pub fn create(source: &Path, run_id: &str) -> Result<Self> {
        let base = std::env::temp_dir();
        remove_stale_copies(&base);
        Self::create_in(&base, source, run_id)
    }

    /// As [`HandoffCopy::create`], with the parent folder as a parameter.
    pub fn create_in(base: &Path, source: &Path, run_id: &str) -> Result<Self> {
        let source = fs::canonicalize(source)
            .with_context(|| format!("resolving folder {}", source.display()))?;
        let safe_id: String = run_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
            .take(48)
            .collect();
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let dir = base.join(format!("{COPY_PREFIX}{safe_id}-{}", &suffix[..8]));
        fs::create_dir_all(&dir).with_context(|| format!("creating {}", dir.display()))?;
        let root = fs::canonicalize(&dir).with_context(|| format!("resolving {}", dir.display()))?;
        if root.starts_with(&source) {
            let _ = fs::remove_dir_all(&root);
            return Err(anyhow!("the copy would sit inside the folder itself"));
        }
        // From here on, dropping `copy` deletes the folder, so a failed copy
        // leaves nothing behind.
        let mut copy = HandoffCopy { root, source, hashes: BTreeMap::new(), originals: BTreeMap::new() };
        copy.fill()?;
        Ok(copy)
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
            let _ = std::os::windows::fs::symlink_dir(&from, &to);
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
    /// It can only when a `node_modules` folder was linked beside the copy's
    /// top `package.json`. A design system folder inside a monorepo usually
    /// has none, because its packages are installed at the repository root.
    pub fn has_installed_packages(&self) -> bool {
        fs::symlink_metadata(self.root.join("node_modules")).is_ok()
    }

    /// Why the build check cannot run in the copy, and the command that runs
    /// it in the user's folder. `None` when it can run.
    pub fn build_check_skip(&self) -> Option<BuildCheckSkip> {
        self.build_check_plan().err()
    }

    /// The build check `statecraft.yaml` declares, and the folder in the copy
    /// it runs in. It cannot run when the folder declares no command, when
    /// the command runs outside the copied folder, or when the folder it runs
    /// in has no installed packages.
    pub fn build_check_plan(&self) -> std::result::Result<BuildCheckPlan, BuildCheckSkip> {
        let skip = |reason: &str, command: Option<String>, cwd: &Path| BuildCheckSkip {
            reason: reason.to_string(),
            command,
            cwd: cwd.display().to_string(),
            after_approval: false,
        };
        let Some((command, cwd)) = build_check_command(&self.source) else {
            return Err(skip("statecraft.yaml declares no build command", None, &self.source));
        };
        let Some(rel) = relative_inside(&self.source, &cwd) else {
            return Err(skip("the build command runs outside this folder", Some(command), &cwd));
        };
        let copy_cwd = self.root.join(&rel);
        if fs::symlink_metadata(copy_cwd.join("node_modules")).is_err() {
            return Err(skip("no installed packages", Some(command), &cwd));
        }
        Ok(BuildCheckPlan { command, copy_root: self.root.clone(), copy_cwd, user_cwd: cwd })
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
    /// The command `install.workspaceBuildCommand` declares.
    pub command: String,
    /// The copy. The command may write only inside it.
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

/// The sandbox profile for the build check. The command runs code the agent
/// may have changed, such as `package.json` scripts and bundler configs, so
/// the profile refuses each way it could reach outside the copy:
///
/// - file writes, except inside the copy, the check's own temporary folder
///   and `/dev`. Seatbelt matches a write against the real path of the file,
///   so a write through a `node_modules` link in the copy is matched against
///   the user's folder and refused. It also refuses `ln` of a file outside
///   those folders;
/// - starting `launchctl`, `open`, `osascript` and the other tools that ask
///   macOS to start a process outside the sandbox;
/// - Apple Events, and the Launch Services and Apple Events services that
///   `open` and `osascript` use;
/// - all network access, including connections to localhost. This covers
///   the local editor server and the local API. A Vite or `tsc` build does
///   not need the network.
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

/// Variable names that look like a credential. The build check never gets
/// one, even when Statecraft sets it for the check.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn looks_like_credential(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    ["TOKEN", "KEY", "SECRET", "PASSWORD", "CREDENTIAL", "AUTH"].iter().any(|w| upper.contains(w))
}

/// The build check's environment: the allowed variables from `inherited`,
/// then the values Statecraft sets for the check in `set`. A credential-like
/// name is left out of both.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn build_check_env<'a>(
    inherited: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
    set: impl IntoIterator<Item = (&'a std::ffi::OsStr, Option<&'a std::ffi::OsStr>)>,
) -> BTreeMap<std::ffi::OsString, std::ffi::OsString> {
    let mut env = BTreeMap::new();
    for (key, value) in inherited {
        let name = key.to_string_lossy();
        if BUILD_CHECK_ENV_ALLOWED.contains(&name.as_ref()) && !looks_like_credential(&name) {
            env.insert(key, value);
        }
    }
    for (key, value) in set {
        if looks_like_credential(&key.to_string_lossy()) {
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
    let mut path = vec![cwd.join("node_modules").join(".bin")];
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

#[cfg(not(unix))]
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

/// The build command that `folder/statecraft.yaml` declares in
/// `install.workspaceBuildCommand`, and the folder it runs in. Statecraft
/// does not guess a command from `package.json` scripts or the package
/// manager, so a folder without a declared command gets `None`.
pub fn build_check_command(folder: &Path) -> Option<(String, PathBuf)> {
    crate::live_source::manifest::read_workspace_build_command(&folder.join("statecraft.yaml"))
}

impl HandoffCopy {

    /// List what the agent changed or added in the copy, vet it, and mark
    /// conflicts with the user's folder. Files the agent deleted are left
    /// alone: Statecraft never deletes.
    pub fn plan(&self) -> Result<WriteBackPlan> {
        let mut seen: Vec<String> = crate::folder_serve::visible_files_without_git(&self.root).into_iter().collect();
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

    /// Delete the copy now. Dropping it does the same.
    pub fn remove(self) {
        drop(self);
    }
}

impl Drop for HandoffCopy {
    fn drop(&mut self) {
        if let Err(err) = fs::remove_dir_all(&self.root) {
            if err.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("handoff copy: could not delete {}: {err}", self.root.display());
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
    fn the_copy_has_the_visible_files_and_their_hashes() {
        let fx = fixture();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-1").unwrap();
        assert_eq!(read(&copy.root().join("src/App.tsx")), b"app v1");
        assert_eq!(copy.hashes().get("src/App.tsx").unwrap(), &sha256_hex(b"app v1"));
        // A secret is not copied, and node_modules is a link rather than a copy.
        assert!(!copy.root().join(".env").exists());
        assert!(fs::symlink_metadata(copy.root().join("node_modules")).unwrap().file_type().is_symlink());
        assert!(!copy.hashes().contains_key("node_modules/react/index.js"));
        assert!(!copy.root().starts_with(&fx.repo));
    }

    #[test]
    fn a_copy_with_installed_packages_and_a_declared_command_runs_the_build_check() {
        let fx = fixture();
        fs::write(fx.repo.join("statecraft.yaml"), b"install:\n  workspaceBuildCommand: npm run build\n").unwrap();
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
                reason: "statecraft.yaml declares no build command".to_string(),
                command: None,
                cwd: fx.repo.display().to_string(),
                after_approval: false,
            })
        );
    }

    fn yaml_command(fx: &Fixture, command: &str) {
        let yaml = format!("install:\n  workspaceBuildCommand: {}\n", serde_json::to_string(command).unwrap());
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
        assert!(fs::symlink_metadata(copy.root().join("node_modules")).unwrap().file_type().is_symlink());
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
                reason: "statecraft.yaml declares no build command".to_string(),
                command: None,
                cwd: fx.repo.display().to_string(),
                after_approval: false,
            })
        );
    }

    #[test]
    fn a_skipped_build_check_names_the_command_statecraft_yaml_declares() {
        let fx = fixture();
        fs::remove_dir_all(fx.repo.join("node_modules")).unwrap();
        fs::write(
            fx.repo.join("statecraft.yaml"),
            b"install:\n  installCwd: ../\n  workspaceBuildCommand: pnpm -r build\n",
        )
        .unwrap();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-bc3").unwrap();
        let skip = copy.build_check_skip().unwrap();
        assert_eq!(skip.command.as_deref(), Some("pnpm -r build"));
        assert_eq!(skip.cwd, fx.repo.join("../").display().to_string());
        assert_eq!(skip.reason, "the build command runs outside this folder");
    }

    #[test]
    fn a_declared_command_with_no_installed_packages_is_skipped_for_that_reason() {
        let fx = fixture();
        fs::remove_dir_all(fx.repo.join("node_modules")).unwrap();
        fs::write(fx.repo.join("statecraft.yaml"), b"install:\n  workspaceBuildCommand: pnpm -r build\n").unwrap();
        let copy = HandoffCopy::create_in(&fx.base, &fx.repo, "agent-bc7").unwrap();
        let skip = copy.build_check_skip().unwrap();
        assert_eq!(skip.reason, "no installed packages");
        assert_eq!(skip.command.as_deref(), Some("pnpm -r build"));
    }

    #[test]
    fn the_build_check_command_comes_only_from_statecraft_yaml() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path();
        fs::write(folder.join("tsconfig.json"), b"{}").unwrap();
        fs::write(folder.join("package.json"), br#"{"packageManager":"pnpm@9.0.0","scripts":{"build":"vite build"}}"#).unwrap();
        assert_eq!(build_check_command(folder), None);
        fs::write(folder.join("statecraft.yaml"), b"install:\n  workspaceBuildCommand: \"  \"\n").unwrap();
        assert_eq!(build_check_command(folder), None);
        fs::write(folder.join("statecraft.yaml"), b"install:\n  workspaceBuildCommand: npx nx build ui\n").unwrap();
        assert_eq!(build_check_command(folder), Some(("npx nx build ui".to_string(), folder.to_path_buf())));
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
            "SSH_AUTH_SOCK", "ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY", "NPM_TOKEN", "CONVEX_URL",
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
        fs::write(repo.join("statecraft.yaml"), b"install:\n  workspaceBuildCommand: tsc -p . && vite build\n").unwrap();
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

    fn cleanup_state(run_id: &str) {
        let _ = fs::remove_dir_all(crate::folder_apply::apply_state_dir("apply-backups", run_id).unwrap());
        let _ = fs::remove_file(crate::folder_apply::journal_path(run_id).unwrap());
    }
}
