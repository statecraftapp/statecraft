//! Node version checks and version-manager wrapping for builds.
//!
//! The daemon's bundler spawns `npm` / `pnpm` / `yarn` / `vite` and
//! user-supplied install commands. The only place Statecraft reads a Node
//! version from is the `node:` block of `statecraft.yaml`, which can also name
//! a version manager to run it with. Statecraft does not read `.nvmrc`,
//! `.node-version`, `volta.node` or `engines.node`: a repo's setup comes from
//! `statecraft.yaml`, never from guesses about the repo's files.
//!
//! Statecraft never installs Node and never searches for a version manager,
//! with one opt-in exception: when `STATECRAFT_NODE_AUTO_FETCH=1` (set by the
//! team-server container image, where nobody can run an install command by
//! hand) and `node.manager` is `volta` with an exact `major.minor.patch`
//! version, a missing version is fetched with `volta fetch`, which downloads
//! the official Node build without changing any default.
//!
//!   1. [`choose_node`] decides. With no `node:` block the running Node is
//!      used. With one, the running Node is used when it is that version.
//!      Otherwise the block's manager runs the exact version, but only when
//!      that version is already installed. A block with no manager only
//!      checks the running Node.
//!   2. [`build_command`] / [`build_sh_command`] wrap each spawn with the
//!      manager named in `node:` when the running Node is not that version.
//!
//! None of the commands used here download Node: `fnm exec --using`,
//! `nvm use`, `nvm which` and `fnm list` fail or report when a version is
//! missing. `volta run` would download a missing version, so it is only used
//! after `volta list` shows the version is already there.

use std::path::Path;
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

// `Command` returned to callers is `tokio::process::Command`, which the
// bundler's spawn helpers (`output_grouped`, `output_grouped_with_timeout`)
// require. Internal synchronous probes (`current_node_version`,
// `version_installed`) use `std::process::Command` explicitly.
use tokio::process::Command;

/// A Node version manager named in `statecraft.yaml` `node.manager`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VersionManager {
    Fnm,
    Volta,
    Nvm,
}

impl VersionManager {
    /// Parse the `node.manager` value. Only the three supported names.
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "fnm" => Some(VersionManager::Fnm),
            "volta" => Some(VersionManager::Volta),
            "nvm" => Some(VersionManager::Nvm),
            _ => None,
        }
    }

    /// Display name suitable for messages.
    pub fn name(self) -> &'static str {
        match self {
            VersionManager::Fnm => "fnm",
            VersionManager::Volta => "volta",
            VersionManager::Nvm => "nvm",
        }
    }

    /// The command the user runs to install `version` with this manager.
    /// `volta fetch` downloads without changing the user's default Node,
    /// which `volta install` would.
    pub fn install_command(self, version: &str) -> String {
        match self {
            VersionManager::Fnm => format!("fnm install {version}"),
            VersionManager::Volta => format!("volta fetch node@{version}"),
            VersionManager::Nvm => format!("nvm install {version}"),
        }
    }
}

/// The `node:` block of `statecraft.yaml`: a version manager and an exact
/// Node version such as `22.12.0`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeSetting {
    pub manager: VersionManager,
    pub version: String,
}

/// The `node:` block of `statecraft.yaml` as written. `manager` is optional:
/// `node: { version: 22.12.0 }` means "build with the Node on PATH, and check
/// that it is this version". Statecraft never switches or downloads Node for
/// a block with no manager.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeBlock {
    pub manager: Option<VersionManager>,
    pub version: String,
}

impl NodeBlock {
    /// The manager and version to run through, when the block names a manager.
    pub fn managed(&self) -> Option<NodeSetting> {
        self.manager.map(|manager| NodeSetting { manager, version: self.version.clone() })
    }
}

impl From<NodeSetting> for NodeBlock {
    fn from(s: NodeSetting) -> Self {
        NodeBlock { manager: Some(s.manager), version: s.version }
    }
}

/// The `node:` block for each install folder, registered once per build in
/// the same way as the manifest's `env:`.
static MANIFEST_NODE: OnceLock<Mutex<HashMap<PathBuf, NodeBlock>>> = OnceLock::new();

/// Record the manifest's `node:` block for commands run from `install_cwd`.
/// `None` clears it.
pub fn register_manifest_node(install_cwd: &Path, node: Option<&NodeBlock>) {
    let mut map = MANIFEST_NODE.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    match node {
        Some(n) => {
            map.insert(env_key(install_cwd), n.clone());
        }
        None => {
            map.remove(&env_key(install_cwd));
        }
    }
}

/// The `node:` block registered for `install_cwd`, if any.
pub fn manifest_node_block(install_cwd: &Path) -> Option<NodeBlock> {
    let lock = MANIFEST_NODE.get()?;
    let map = lock.lock().unwrap_or_else(|e| e.into_inner());
    map.get(&env_key(install_cwd)).cloned()
}

/// The version manager and version registered for `install_cwd`, when its
/// `node:` block names a manager.
pub fn manifest_node(install_cwd: &Path) -> Option<NodeSetting> {
    manifest_node_block(install_cwd)?.managed()
}

fn nvm_script_exists() -> bool {
    if let Ok(dir) = std::env::var("NVM_DIR") {
        if Path::new(&dir).join("nvm.sh").is_file() {
            return true;
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        if Path::new(&home).join(".nvm/nvm.sh").is_file() {
            return true;
        }
    }
    false
}

/// Is `setting.version` already installed in `setting.manager`? Uses only
/// commands that do not download. `Err` means the manager could not be run.
pub fn version_installed(setting: &NodeSetting) -> Result<bool, String> {
    let v = &setting.version;
    match setting.manager {
        VersionManager::Fnm => {
            let out = std::process::Command::new("fnm")
                .arg("list")
                .stdin(std::process::Stdio::null())
                .output()
                .map_err(|e| format!("`fnm list` could not start: {e}"))?;
            if !out.status.success() {
                return Err(format!("`fnm list` exited with {}", out.status));
            }
            Ok(fnm_list_has(&String::from_utf8_lossy(&out.stdout), v))
        }
        VersionManager::Volta => {
            let out = std::process::Command::new("volta")
                .args(["list", "node", "--format", "plain"])
                .stdin(std::process::Stdio::null())
                .output()
                .map_err(|e| format!("`volta list` could not start: {e}"))?;
            if !out.status.success() {
                return Err(format!("`volta list` exited with {}", out.status));
            }
            Ok(volta_list_has(&String::from_utf8_lossy(&out.stdout), v))
        }
        VersionManager::Nvm => {
            if !nvm_script_exists() {
                return Err("nvm.sh is not in $NVM_DIR or ~/.nvm".to_string());
            }
            // `nvm which` prints the path of an installed version and fails
            // for a missing one. It never downloads.
            let script = format!(
                "export NVM_DIR=\"${{NVM_DIR:-$HOME/.nvm}}\"; \
                 . \"$NVM_DIR/nvm.sh\" >/dev/null; \
                 nvm which {v} >/dev/null 2>&1",
                v = shell_quote(v),
            );
            let status = std::process::Command::new("bash")
                .args(["-c", &script])
                .stdin(std::process::Stdio::null())
                .status()
                .map_err(|e| format!("bash could not start: {e}"))?;
            Ok(status.success())
        }
    }
}

/// `fnm list` prints one installed version per line, such as
/// `* v22.12.0 default`.
fn fnm_list_has(output: &str, version: &str) -> bool {
    let want = format!("v{}", version.trim_start_matches('v'));
    output.lines().any(|l| l.split_whitespace().any(|t| t == want))
}

/// `volta list node --format plain` prints lines such as
/// `runtime node@22.12.0 (default)`.
fn volta_list_has(output: &str, version: &str) -> bool {
    let want = format!("node@{}", version.trim_start_matches('v'));
    output.lines().any(|l| l.split_whitespace().any(|t| t == want))
}

/// `node --version` returns e.g. `v25.7.0\n`. Strip the leading `v`
/// and trailing whitespace. Returns `None` if Node isn't on PATH (the
/// install would then fail with a different error path; better to let
/// that route through to its own classifier).
///
/// The check runs in `install_cwd`, the folder the build's commands run in.
/// Volta's `node` shim picks the version from the nearest `package.json`, so
/// run anywhere else it reports Volta's default, not the repo's pin.
pub fn current_node_version(install_cwd: &Path) -> Option<String> {
    node_version_from("node", install_cwd)
}

fn node_version_from(program: &str, install_cwd: &Path) -> Option<String> {
    let out = std::process::Command::new(program)
        .arg("--version")
        .current_dir(install_cwd)
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
    Some(raw.trim_start_matches('v').to_string())
}

/// Node floor for the scratch Vite build, mirroring Vite 7's own
/// `engines.node`: `^20.19.0 || >=22.12.0`. That excludes all of 21.x
/// and 22.0–22.11, which is Vite's rule rather than ours.
///
/// The scratch build runs under whatever Node the repo pins, because the same
/// wrapper serves the repo's install and our bundle build, so a repo pinning
/// Node 18 makes our own toolchain unrunnable. Caught here, it is one sentence
/// naming the file to edit. Missed, it is a syntax error from inside Vite's ESM
/// entry with nothing pointing at the cause.
///
/// Only rejects what it can prove is below the floor. A bare major (`20`,
/// `22`) resolves to the latest of that line, which always clears it, so a
/// pin with no minor is accepted.
pub fn check_pin_runs_vite(required: &str) -> Result<(), String> {
    let mut parts = required.split('.');
    let Some(major) = parts.next().and_then(|p| p.parse::<u64>().ok()) else {
        return Ok(()); // unparseable, so nothing to prove
    };
    let minor = parts.next().and_then(|p| p.parse::<u64>().ok());
    let below = match (major, minor) {
        (m, _) if m < 20 => true,
        (20, Some(n)) if n < 19 => true,
        (21, _) => true,
        (22, Some(n)) if n < 12 => true,
        _ => false,
    };
    if below {
        return Err(format!(
            "Node {required} cannot run Statecraft's bundler. The design-system \
             build uses Vite 7, which requires Node ^20.19.0 || >=22.12.0"
        ));
    }
    Ok(())
}

/// Node floor for Statecraft's build driver, which runs the repo's own bundler.
/// The driver is compiled for Node 20. The repo's bundler may need more, and
/// reports that itself.
pub fn check_pin_runs_driver(required: &str) -> Result<(), String> {
    let Some(major) = required.split('.').next().and_then(|p| p.parse::<u64>().ok()) else {
        return Ok(());
    };
    if major < 20 {
        return Err(format!(
            "Node {required} cannot run Statecraft's build driver, which needs Node 20 or later"
        ));
    }
    Ok(())
}

/// `22`, `22.12` or `22.12.0`, with an optional `v`.
pub fn is_exact_version(s: &str) -> bool {
    let bare = s.trim().trim_start_matches('v');
    !bare.is_empty()
        && bare.split('.').count() <= 3
        && bare.split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

/// Is `s` an exact `major.minor.patch` version? `node.version` must be one.
pub fn is_full_version(s: &str) -> bool {
    let bare = s.trim();
    is_exact_version(bare) && !bare.starts_with('v') && bare.split('.').count() == 3
}

/// Which Node a build runs under.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NodeChoice {
    /// The Node Statecraft is running.
    Running,
    /// The version named in `node:`, run through its manager.
    Manager(NodeSetting),
}

/// Why a build cannot run under the Node it needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NodeProblem {
    /// `node:` names a version its manager does not have.
    NotInstalled(NodeSetting),
    /// `node:` names a manager that cannot be run.
    ManagerUnavailable { setting: NodeSetting, reason: String },
    /// `node:` gives a version and no manager, and the Node on PATH is a
    /// different version.
    RunningDiffers { version: String, running: String },
}

/// Decide which Node to build with.
///
/// With no `node:` block the running Node is used: Statecraft does not read a
/// Node version from anywhere else. `installed` asks the manager whether a
/// version is present. It is only called when the running Node is not the
/// block's version and the block names a manager. Nothing here installs Node.
pub fn choose_node(
    running: Option<&str>,
    block: Option<&NodeBlock>,
    installed: impl FnOnce(&NodeSetting) -> Result<bool, String>,
) -> Result<NodeChoice, NodeProblem> {
    let Some(block) = block else {
        return Ok(NodeChoice::Running);
    };
    if running.is_some_and(|r| node_versions_match(&block.version, r)) {
        return Ok(NodeChoice::Running);
    }
    let running = running.unwrap_or("unknown").to_string();
    match block.managed() {
        Some(s) => match installed(&s) {
            Ok(true) => Ok(NodeChoice::Manager(s)),
            Ok(false) => Err(NodeProblem::NotInstalled(s)),
            Err(reason) => Err(NodeProblem::ManagerUnavailable { setting: s, reason }),
        },
        None => Err(NodeProblem::RunningDiffers { version: block.version.clone(), running }),
    }
}

/// [`choose_node`] for `install_cwd`, with the registered `node:` block, the
/// running Node and the real manager probe. The running Node is only asked
/// for when a `node:` block is registered.
pub fn choose_node_for(install_cwd: &Path) -> Result<NodeChoice, NodeProblem> {
    let Some(block) = manifest_node_block(install_cwd) else {
        return Ok(NodeChoice::Running);
    };
    let running = current_node_version(install_cwd);
    choose_node(running.as_deref(), Some(&block), |setting| {
        let have = version_installed(setting)?;
        if have || !auto_fetch_permitted(setting) {
            return Ok(have);
        }
        fetch_version(setting)?;
        version_installed(setting)
    })
}

/// Opt-in on-demand fetch, for the container image only. See the module docs.
fn auto_fetch_permitted(setting: &NodeSetting) -> bool {
    std::env::var("STATECRAFT_NODE_AUTO_FETCH").is_ok_and(|v| v.trim() == "1")
        && setting.manager == VersionManager::Volta
        && is_full_version(&setting.version)
}

/// `volta fetch node@<version>`: downloads that exact version into the Volta
/// home without making it anyone's default.
fn fetch_version(setting: &NodeSetting) -> Result<(), String> {
    let status = std::process::Command::new("volta")
        .args(["fetch", &format!("node@{}", setting.version)])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .status()
        .map_err(|e| format!("`volta fetch` could not start: {e}"))?;
    if !status.success() {
        return Err(format!("`volta fetch node@{}` exited with {status}", setting.version));
    }
    Ok(())
}

/// Whether `corepack` runs under the Node [`build_command`] selects for
/// `install_cwd`.
///
/// Node bundled Corepack from 16.9, but newer releases no longer do: a fresh
/// nvm Node 26 ships only `node`, `npm` and `npx`. Statecraft does not install
/// Corepack. When it is missing, the build stops and offers
/// `npm install -g corepack` for the user to choose to run (see
/// [`crate::setup_command`]).
pub async fn corepack_available_for(install_cwd: &Path) -> bool {
    corepack_runs(install_cwd).await
}

/// Probe whether `corepack --version` succeeds under the Node
/// [`build_command`] picks for `install_cwd`. Honours a repo's Node pin
/// (a pinned Node may bundle corepack even when the daemon's default
/// doesn't), unlike the bundler's PATH-only `corepack_available()`.
async fn corepack_runs(install_cwd: &Path) -> bool {
    let mut cmd = build_command("corepack", install_cwd);
    cmd.arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    cmd.status().await.map(|s| s.success()).unwrap_or(false)
}

/// Exact-or-major-prefix match. `22.22.2` matches `22.22.2` (full),
/// matches `22.22` (major.minor prefix), matches `22` (major prefix).
/// This way `node.version: "22"` is satisfied by `22.22.2`.
pub fn node_versions_match(required: &str, actual: &str) -> bool {
    if required == actual {
        return true;
    }
    // Treat `required` as a dot-separated prefix that `actual` must
    // start with, but only on dot boundaries to avoid matching `2`
    // against `22.x.x`.
    let req_parts: Vec<&str> = required.split('.').collect();
    let act_parts: Vec<&str> = actual.split('.').collect();
    if req_parts.len() > act_parts.len() {
        return false;
    }
    req_parts
        .iter()
        .zip(act_parts.iter())
        .all(|(r, a)| r == a)
}

/// Single entrypoint for spawn sites. Returns a `Command` for running
/// `bin` under the Node the build needs. Caller chains
/// `.current_dir(...)`, `.args(...)`, `.env(...)` etc. as usual.
///
/// The command is wrapped with the manager from `statecraft.yaml` `node:`
/// only when that block is set and the running Node is not its version.
/// Otherwise `bin` runs as it is. `preflight_node_pin` in the bundler has
/// already stopped the build when the running Node does not satisfy the
/// repo, or when the `node:` version is not installed.
pub fn build_command(bin: &str, install_cwd: &Path) -> Command {
    let mut cmd = build_command_inner(bin, install_cwd);
    apply_manifest_env(&mut cmd, install_cwd);
    cmd
}

/// The `node:` block to wrap with, or `None` to use the running Node.
fn wrap_setting(install_cwd: &Path) -> Option<NodeSetting> {
    let setting = manifest_node(install_cwd)?;
    match current_node_version(install_cwd) {
        Some(actual) if node_versions_match(&setting.version, &actual) => None,
        _ => Some(setting),
    }
}

fn build_command_inner(bin: &str, install_cwd: &Path) -> Command {
    let Some(setting) = wrap_setting(install_cwd) else {
        return Command::new(bin);
    };
    let required = setting.version.as_str();
    match setting.manager {
        VersionManager::Fnm => wrap_with_fnm(bin, required),
        VersionManager::Volta => wrap_with_volta(bin, required),
        VersionManager::Nvm => wrap_with_nvm(bin, required),
    }
}

/// Like [`build_command`] but wraps a `sh -c <script>` invocation
/// instead of a single binary. Used for the two user-supplied-command
/// spawn sites (custom `installCommand`, `workspaceBuildCommand`) where
/// the engineer's shell pipeline may itself name `npm` / `pnpm` etc.
/// The wrap prepends the manager-selected Node `bin` dir to `PATH` so
/// every binary inside the shell pipeline sees the right Node, rather
/// than wrapping just the leading binary.
pub fn build_sh_command(script: &str, install_cwd: &Path) -> Command {
    let mut cmd = build_sh_command_inner(script, install_cwd);
    apply_manifest_env(&mut cmd, install_cwd);
    cmd
}

fn build_sh_command_inner(script: &str, install_cwd: &Path) -> Command {
    let Some(setting) = wrap_setting(install_cwd) else {
        return plain_sh(script);
    };
    let required = setting.version.as_str();
    match setting.manager {
        VersionManager::Fnm => {
            // `fnm exec --using <v> -- sh -c "<script>"` puts the
            // version's bin dir at the front of $PATH for the
            // subprocess. It fails rather than downloads when the
            // version is missing.
            let mut c = Command::new("fnm");
            c.args(["exec", "--using", required, "--", "sh", "-c", script]);
            c
        }
        VersionManager::Volta => {
            // `volta run` downloads a missing version. The preflight has
            // already checked that `volta list` shows this one.
            let mut c = Command::new("volta");
            c.args(["run", "--node", required, "--", "sh", "-c", script]);
            c
        }
        VersionManager::Nvm => {
            // Source nvm, switch Node, then exec the user's script.
            // `nvm use` fails rather than downloads when the version is
            // missing. `bash -lc` applies the user's login setup too.
            let wrapper = format!(
                "set -e; export NVM_DIR=\"${{NVM_DIR:-$HOME/.nvm}}\"; \
                 . \"$NVM_DIR/nvm.sh\" >/dev/null; \
                 nvm use {req} >/dev/null; \
                 {script}",
                req = shell_quote(required),
                script = script,
            );
            let mut c = Command::new("bash");
            c.args(["-lc", &wrapper]);
            c
        }
    }
}

fn plain_sh(script: &str) -> Command {
    let mut c = Command::new("sh");
    c.args(["-c", script]);
    c
}

fn wrap_with_fnm(bin: &str, version: &str) -> Command {
    let mut c = Command::new("fnm");
    c.args(["exec", "--using", version, "--", bin]);
    c
}

fn wrap_with_volta(bin: &str, version: &str) -> Command {
    let mut c = Command::new("volta");
    c.args(["run", "--node", version, "--", bin]);
    c
}

fn wrap_with_nvm(bin: &str, version: &str) -> Command {
    // nvm is a shell function: source the script, switch, then exec
    // the target binary. `"$@"` carries the args passed through .args()
    // since Command appends those as positional args to bash.
    // `--` after the script blocks bash from treating user-supplied
    // arg0 as something special; `statecraft-node-wrap` is the
    // visible `$0` for error messages.
    let script = format!(
        "set -e; export NVM_DIR=\"${{NVM_DIR:-$HOME/.nvm}}\"; \
         . \"$NVM_DIR/nvm.sh\" >/dev/null; \
         nvm use {v} >/dev/null; \
         exec {bin_q} \"$@\"",
        v = shell_quote(version),
        bin_q = shell_quote(bin),
    );
    let mut c = Command::new("bash");
    c.args(["-lc", &script, "statecraft-node-wrap"]);
    c
}

/// Minimal POSIX shell single-quote escape. Wraps `s` in single quotes
/// and escapes any embedded single quotes. Used to keep paths with
/// spaces or special chars from breaking the bash `exec` line in the
/// nvm wrapper.
fn shell_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn vite_node_floor_rejects_what_it_can_prove() {
        // Below the floor outright.
        assert!(check_pin_runs_vite("16").is_err());
        assert!(check_pin_runs_vite("18.20.4").is_err());
        assert!(check_pin_runs_vite("20.18.0").is_err());
        // Vite 7 excludes all of 21.x and 22.0-22.11, not just old majors.
        assert!(check_pin_runs_vite("21.7.3").is_err());
        assert!(check_pin_runs_vite("22.11.0").is_err());
    }

    #[test]
    fn vite_node_floor_accepts_the_rest() {
        assert!(check_pin_runs_vite("20.19.0").is_ok());
        assert!(check_pin_runs_vite("22.12.0").is_ok());
        assert!(check_pin_runs_vite("24.1.0").is_ok());
        // A bare major resolves to the latest of its line, which clears the
        // floor, so it must not be rejected on the missing minor.
        assert!(check_pin_runs_vite("20").is_ok());
        assert!(check_pin_runs_vite("22").is_ok());
        assert!(check_pin_runs_driver("18.20.4").is_err());
        assert!(check_pin_runs_driver("20.5.1").is_ok());
        assert!(check_pin_runs_driver("24").is_ok());
        // Unparseable proves nothing, so it is not rejected.
        assert!(check_pin_runs_vite("lts/*").is_ok());
    }

    use super::*;
    use tempfile::TempDir;

    #[test]
    fn node_versions_match_handles_prefixes() {
        // Exact match.
        assert!(node_versions_match("22.22.2", "22.22.2"));
        assert!(node_versions_match("22.22", "22.22.2"));
        assert!(node_versions_match("22", "22.22.2"));
        // Mismatch.
        assert!(!node_versions_match("22.22.2", "22.22.1"));
        assert!(!node_versions_match("22.22", "22.23.0"));
        assert!(!node_versions_match("22", "21.5.0"));
        // No partial-digit matching.
        assert!(!node_versions_match("2", "22.22.2"));
        // Required can't be longer than actual.
        assert!(!node_versions_match("22.22.2.1", "22.22.2"));
    }

    // ---- choosing a Node without installing one ----------------------------

    fn fnm_22() -> NodeSetting {
        NodeSetting { manager: VersionManager::Fnm, version: "22.12.0".to_string() }
    }

    fn never_probed(_: &NodeSetting) -> Result<bool, String> {
        panic!("the manager must not be asked when the running Node is used")
    }

    #[test]
    fn without_a_node_block_the_running_node_is_used() {
        assert_eq!(choose_node(Some("26.15.0"), None, never_probed), Ok(NodeChoice::Running));
        assert_eq!(choose_node(None, None, never_probed), Ok(NodeChoice::Running));
    }

    /// A repo's own pin files are not read. Only the `node:` block counts.
    #[test]
    fn repo_pin_files_are_ignored() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(tmp.path().join(".nvmrc"), "16").unwrap();
        std::fs::write(tmp.path().join(".node-version"), "16.0.0").unwrap();
        std::fs::write(
            tmp.path().join("package.json"),
            r#"{"engines": {"node": "16.0.0"}, "volta": {"node": "16.0.0"}}"#,
        )
        .unwrap();
        // No Node 16 runs here, so a build that read the files would stop.
        assert_eq!(choose_node_for(tmp.path()), Ok(NodeChoice::Running));
        assert_eq!(build_command("npm", tmp.path()).as_std().get_program(), "npm");
    }

    #[test]
    fn node_block_on_the_running_version_is_used_without_asking_the_manager() {
        assert_eq!(
            choose_node(Some("22.12.0"), Some(&fnm_22().into()), never_probed),
            Ok(NodeChoice::Running)
        );
    }

    #[test]
    fn node_block_with_installed_version_uses_the_manager() {
        let got = choose_node(Some("26.15.0"), Some(&fnm_22().into()), |s| {
            assert_eq!(s, &fnm_22());
            Ok(true)
        });
        assert_eq!(got, Ok(NodeChoice::Manager(fnm_22())));
    }

    #[test]
    fn node_block_with_missing_version_stops_and_names_the_install_command() {
        let got = choose_node(Some("26.15.0"), Some(&fnm_22().into()), |_| Ok(false));
        assert_eq!(got, Err(NodeProblem::NotInstalled(fnm_22())));
        assert_eq!(VersionManager::Fnm.install_command("22.12.0"), "fnm install 22.12.0");
        assert_eq!(VersionManager::Nvm.install_command("22.12.0"), "nvm install 22.12.0");
        assert_eq!(VersionManager::Volta.install_command("22.12.0"), "volta fetch node@22.12.0");
    }

    #[test]
    fn node_block_with_unrunnable_manager_stops() {
        let got = choose_node(Some("26.15.0"), Some(&fnm_22().into()), |_| {
            Err("`fnm list` could not start".to_string())
        });
        assert!(matches!(got, Err(NodeProblem::ManagerUnavailable { .. })), "{got:?}");
    }

    #[test]
    fn node_block_without_manager_checks_the_running_node() {
        let block = NodeBlock { manager: None, version: "22.12.0".to_string() };
        assert_eq!(choose_node(Some("22.12.0"), Some(&block), never_probed), Ok(NodeChoice::Running));
        // A different running Node stops the build. No manager is asked.
        assert_eq!(
            choose_node(Some("20.11.1"), Some(&block), never_probed),
            Err(NodeProblem::RunningDiffers {
                version: "22.12.0".to_string(),
                running: "20.11.1".to_string(),
            })
        );
        // A major version accepts any release of it.
        let major = NodeBlock { manager: None, version: "22".to_string() };
        assert_eq!(choose_node(Some("22.14.0"), Some(&major), never_probed), Ok(NodeChoice::Running));
    }

    #[test]
    fn registered_node_block_without_manager_wraps_nothing() {
        let tmp = TempDir::new().unwrap();
        let block = NodeBlock { manager: None, version: "16.0.0".to_string() };
        register_manifest_node(tmp.path(), Some(&block));
        assert_eq!(manifest_node_block(tmp.path()), Some(block));
        assert_eq!(manifest_node(tmp.path()), None);
        assert_eq!(build_command("npm", tmp.path()).as_std().get_program(), "npm");
        register_manifest_node(tmp.path(), None);
    }

    #[test]
    fn registered_node_block_wraps_commands() {
        let tmp = TempDir::new().unwrap();
        // A version no running Node will match, so the wrap always applies.
        let setting = NodeSetting { manager: VersionManager::Fnm, version: "16.0.0".to_string() };
        register_manifest_node(tmp.path(), Some(&setting.into()));
        let cmd = build_command("npm", tmp.path());
        let args: Vec<_> = cmd.as_std().get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(cmd.as_std().get_program(), "fnm");
        assert_eq!(args, ["exec", "--using", "16.0.0", "--", "npm"]);
        register_manifest_node(tmp.path(), None);
        // Without `node:` nothing is wrapped.
        assert_eq!(build_command("npm", tmp.path()).as_std().get_program(), "npm");
    }

    /// Volta's shim answers with the version pinned in the folder it runs in,
    /// so the check must run in the build's folder.
    #[cfg(unix)]
    #[test]
    fn node_version_check_runs_in_the_build_folder() {
        use std::os::unix::fs::PermissionsExt;
        let bin = TempDir::new().unwrap();
        let fake = bin.path().join("node");
        // Prints the version written in the folder it runs in, as Volta's
        // shim reads the pin from the folder's package.json.
        std::fs::write(&fake, "#!/bin/sh\ncat ./pinned-node-version\n").unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let repo = TempDir::new().unwrap();
        std::fs::write(repo.path().join("pinned-node-version"), "v22.12.0\n").unwrap();
        assert_eq!(
            node_version_from(fake.to_str().unwrap(), repo.path()).as_deref(),
            Some("22.12.0")
        );
    }

    #[test]
    fn manager_list_output_is_matched_exactly() {
        let fnm = "* v20.11.1\n* v22.12.0 default\n* system\n";
        assert!(fnm_list_has(fnm, "22.12.0"));
        assert!(!fnm_list_has(fnm, "22.1.0"));
        let volta = "runtime node@20.11.1\nruntime node@22.12.0 (default)\n";
        assert!(volta_list_has(volta, "22.12.0"));
        assert!(!volta_list_has(volta, "22.12"));
    }

    #[test]
    fn full_version_check() {
        assert!(is_full_version("22.12.0"));
        for bad in ["22", "22.12", "v22.12.0", ">=22", "22.x.0", "lts/jod", ""] {
            assert!(!is_full_version(bad), "{bad}");
        }
    }

    #[test]
    fn shell_quote_escapes_single_quotes() {
        assert_eq!(shell_quote("foo"), "'foo'");
        assert_eq!(shell_quote("foo bar"), "'foo bar'");
        assert_eq!(shell_quote("it's"), "'it'\\''s'");
        assert_eq!(shell_quote("/a/b/c"), "'/a/b/c'");
    }
}

/// The manifest's top-level `env:` for each install folder. Every process a
/// build starts is made by [`build_command`] or [`build_sh_command`] from the
/// install folder, so registering the map once per build reaches the install,
/// the workspace build, the bundler and the dev server.
static MANIFEST_ENV: OnceLock<Mutex<HashMap<PathBuf, BTreeMap<String, String>>>> = OnceLock::new();

fn env_key(install_cwd: &Path) -> PathBuf {
    install_cwd.canonicalize().unwrap_or_else(|_| install_cwd.to_path_buf())
}

/// Record the manifest's `env:` for commands run from `install_cwd`. An empty
/// map clears it.
pub fn register_manifest_env(install_cwd: &Path, env: &BTreeMap<String, String>) {
    let mut map = MANIFEST_ENV.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    if env.is_empty() {
        map.remove(&env_key(install_cwd));
    } else {
        map.insert(env_key(install_cwd), env.clone());
    }
}

fn apply_manifest_env(cmd: &mut Command, install_cwd: &Path) {
    let Some(lock) = MANIFEST_ENV.get() else { return };
    let map = lock.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(env) = map.get(&env_key(install_cwd)) {
        cmd.envs(env);
    }
}

#[cfg(test)]
mod manifest_env_tests {
    use super::*;

    #[test]
    fn registered_env_reaches_commands_from_that_folder_only() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let env = BTreeMap::from([("DATABASE_URL".to_string(), "postgresql://localhost/db".to_string())]);
        register_manifest_env(a.path(), &env);
        let has = |cmd: &Command| {
            cmd.as_std().get_envs().any(|(k, v)| k == "DATABASE_URL" && v.is_some())
        };
        assert!(has(&build_sh_command("true", a.path())));
        assert!(has(&build_command("node", a.path())));
        assert!(!has(&build_command("node", b.path())));
        register_manifest_env(a.path(), &BTreeMap::new());
        assert!(!has(&build_command("node", a.path())));
    }
}
