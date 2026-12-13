//! Node version checks and version-manager wrapping for builds.
//!
//! The daemon's bundler spawns `npm` / `pnpm` / `yarn` / `vite` and
//! user-supplied install commands. A repo can declare the Node it needs in
//! `.nvmrc`, `.node-version`, `package.json` `volta.node` or `engines.node`.
//! `statecraft.yaml` can give a Node version in its `node:` block, and
//! optionally a version manager to run it with.
//!
//! Statecraft never installs Node and never searches for a version manager.
//!
//!   1. [`declared_node`] reads what the repo declares. `node.version` from
//!      `statecraft.yaml` wins when it is set.
//!   2. [`choose_node`] decides. The running Node is used when it satisfies
//!      the declaration. Otherwise the `node:` block's manager runs the exact
//!      version, but only when that version is already installed. A `node:`
//!      block with no manager only checks the running Node. A range is
//!      checked against the running Node and is never used to pick a version.
//!   3. [`build_command`] / [`build_sh_command`] wrap each spawn with the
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

/// Where `declared_node` says a version from the `node:` block came from.
pub const NODE_BLOCK_SOURCE: &str = "statecraft.yaml `node.version`";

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

/// Look for a Node version pin in this repo. Precedence:
///   1. `.nvmrc` (most explicit user intent) — **unless an `engines.node`
///      range excludes it**, see below
///   2. `.node-version`, on the same terms as `.nvmrc`
///   3. `package.json` `volta.node` (project-locked)
///   4. `package.json` `engines.node` (only when an exact pin — semver
///      ranges fall through)
///
/// Returns `(version, source)` where `source` is a human-readable
/// pointer at the originating file (used in error messages).
///
/// **The `.nvmrc` carve-out (issue #300).** "Most explicit user intent" holds
/// when the two files agree, or when only one exists. It does not hold when
/// `engines.node` names a range the `.nvmrc` value does not satisfy: that is
/// not two opinions, it is evidence that one of the two files is stale, and
/// the range is the one the repo's own tooling enforces. Khan Academy's
/// `wonder-blocks` has `.nvmrc` → 16 against `engines.node` →
/// `>=24.18 <25`, so we provisioned a Node that predates the pnpm and the Vite
/// the repo builds with, silently and in favour of the file nothing checks.
///
/// `volta.node` is deliberately **not** dropped the same way. It sits in the
/// same `package.json` as `engines`, and volta enforces it on every command the
/// repo's own developers run — a contradiction there is live and would have
/// been noticed. A `.nvmrc` is the one nothing reads. Both are reported by
/// [`node_pin_contradiction`]; only the `.nvmrc` is overridden.
pub fn required_node_pin(install_cwd: &Path) -> Option<(String, String)> {
    for pin in [read_nvmrc(install_cwd), read_node_version_file(install_cwd)]
        .into_iter()
        .flatten()
    {
        if !pin_excluded_by_engines_range(install_cwd, &pin.0) {
            return Some(pin);
        }
        // Fall through, so the range becomes the requirement instead.
    }
    if let Some(pin) = read_volta_node(install_cwd) {
        return Some(pin);
    }
    if let Some(pin) = read_engines_node_if_exact(install_cwd) {
        return Some(pin);
    }
    None
}

/// Does an `engines.node` range exist that `version` does not satisfy?
///
/// `None` from `node_range_satisfied` means we could not translate the range,
/// which is not evidence of anything — the pin stands.
fn pin_excluded_by_engines_range(install_cwd: &Path, version: &str) -> bool {
    let Some((range, _)) = read_engines_node_range(install_cwd) else {
        return false;
    };
    let Some(parsed) = parse_loose_version(version) else {
        return false;
    };
    node_range_satisfied(&range, &parsed) == Some(false)
}

/// A repo whose Node pin and `engines.node` range contradict each other.
#[derive(Debug, Clone)]
pub struct NodePinContradiction {
    /// The pinned version, as written.
    pub pin: String,
    /// Where the pin came from (`.nvmrc`, `package.json volta.node`).
    pub pin_source: String,
    /// The `engines.node` range that excludes it.
    pub range: String,
    /// The version or range the build checks the running Node against, once
    /// precedence has been applied.
    pub resolved: Option<String>,
}

impl NodePinContradiction {
    /// Did the pin we are reporting survive precedence?
    ///
    /// The two arms answer opposite questions and the warning has to say which
    /// happened. A `.nvmrc` excluded by `engines.node` is dropped, so the
    /// sentence is "the pin is not used". A `volta.node` in the same state is
    /// deliberately kept (see `required_node_pin`), so the same sentence would
    /// be the opposite of what the build just did.
    pub fn pin_was_used(&self) -> bool {
        match (&self.resolved, parse_loose_version(&self.pin)) {
            (Some(r), Some(pin)) => parse_loose_version(r) == Some(pin),
            _ => false,
        }
    }
}

/// Report a `.nvmrc` or `volta.node` pin that an `engines.node` range excludes.
///
/// Split out from [`required_node_pin`] rather than folded into it because the
/// two answer different questions and only one of them has somewhere to put a
/// sentence: pin discovery runs inside `build_command`, which has no warning
/// channel, while the preflight has the build's warning vec. Per the "a build
/// that ignores something says so" rule, resolving a contradiction silently is
/// the defect even when the version we now choose is the right one.
pub fn node_pin_contradiction(install_cwd: &Path) -> Option<NodePinContradiction> {
    let (range, _) = read_engines_node_range(install_cwd)?;
    for (pin, source) in [
        read_nvmrc(install_cwd),
        read_node_version_file(install_cwd),
        read_volta_node(install_cwd),
    ]
    .into_iter()
    .flatten()
    {
        let Some(parsed) = parse_loose_version(&pin) else {
            continue;
        };
        if node_range_satisfied(&range, &parsed) == Some(false) {
            return Some(NodePinContradiction {
                pin,
                pin_source: source,
                range,
                resolved: repo_node_requirement(install_cwd).map(|d| d.version),
            });
        }
    }
    None
}

fn read_nvmrc(install_cwd: &Path) -> Option<(String, String)> {
    let path = install_cwd.join(".nvmrc");
    let raw = std::fs::read_to_string(&path).ok()?;
    let version = resolve_nvmrc_pin(raw.trim())?;
    Some((version, ".nvmrc".to_string()))
}

/// `.node-version` holds a bare version, read the same way as `.nvmrc`.
fn read_node_version_file(install_cwd: &Path) -> Option<(String, String)> {
    let raw = std::fs::read_to_string(install_cwd.join(".node-version")).ok()?;
    let version = resolve_nvmrc_pin(raw.trim())?;
    Some((version, ".node-version".to_string()))
}

/// LTS codenames, from `nodejs/Release`'s `schedule.json`. Only the
/// even (LTS) majors have one, and nvm's `lts/<codename>` spelling
/// names exactly one of them.
const LTS_CODENAMES: &[(&str, u64)] = &[
    ("argon", 4),
    ("boron", 6),
    ("carbon", 8),
    ("dubnium", 10),
    ("erbium", 12),
    ("fermium", 14),
    ("gallium", 16),
    ("hydrogen", 18),
    ("iron", 20),
    ("jod", 22),
    ("krypton", 24),
];

/// Turn a `.nvmrc` line into a version pin, or `None` when it isn't one.
///
/// nvm accepts aliases as well as versions, and an alias is not a pin.
/// elk's `.nvmrc` holds `lts/*`, which names no version to compare the
/// running Node against.
///
/// `lts/<codename>` names one specific LTS line, so it is a pin and
/// resolves to that major. Everything else non-numeric (the floating
/// aliases `lts/*`, `node`, `latest`, `stable`, nvm's own `system` /
/// `default`, and any user-defined alias) names no version we can
/// resolve without asking nvm. Those return `None`, which lets
/// [`required_node_pin`] fall through to `volta.node` / exact
/// `engines.node` as if the file were absent. An unrecognised codename
/// returns `None` too, since building on the daemon's own Node is safer
/// than guessing a major from a name we do not know.
fn resolve_nvmrc_pin(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // A version, with or without nvm's optional `v` prefix.
    let bare = trimmed.trim_start_matches('v');
    if !bare.is_empty()
        && bare
            .split('.')
            .next()
            .is_some_and(|major| !major.is_empty() && major.bytes().all(|b| b.is_ascii_digit()))
    {
        return Some(bare.to_string());
    }
    // `lts/<codename>` — case-insensitive, as nvm treats it.
    let lower = trimmed.to_ascii_lowercase();
    let codename = lower.strip_prefix("lts/")?;
    LTS_CODENAMES
        .iter()
        .find(|(name, _)| codename == *name)
        .map(|(_, major)| major.to_string())
}

fn read_volta_node(install_cwd: &Path) -> Option<(String, String)> {
    let pkg = install_cwd.join("package.json");
    let raw = std::fs::read_to_string(&pkg).ok()?;
    let json: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let node = json.get("volta")?.get("node")?.as_str()?;
    Some((node.to_string(), "package.json volta.node".to_string()))
}

/// Return `engines.node` only when it is an exact version pin: no
/// caret, tilde, range operators, or `||`. Ranges are read by
/// [`read_engines_node_range`] and only checked against the running Node.
fn read_engines_node_if_exact(install_cwd: &Path) -> Option<(String, String)> {
    let pkg = install_cwd.join("package.json");
    let raw = std::fs::read_to_string(&pkg).ok()?;
    let json: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let node = json.get("engines")?.get("node")?.as_str()?.trim();
    // Any non-exact marker => skip. `>=20`, `^22`, `~22.1`, `22 || 24`
    // etc all fall through.
    if node.contains([' ', '>', '<', '=', '^', '~', '|', '*', 'x', 'X']) {
        return None;
    }
    // At this point `node` is a bare version like `22.22.2` or `22`.
    Some((node.to_string(), "package.json engines.node".to_string()))
}

/// The non-exact counterpart of [`read_engines_node_if_exact`]: return
/// `engines.node` only when it is a range. Exactly one of the two
/// returns `Some` for any given `engines.node` value.
fn read_engines_node_range(install_cwd: &Path) -> Option<(String, String)> {
    let pkg = install_cwd.join("package.json");
    let raw = std::fs::read_to_string(&pkg).ok()?;
    let json: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let node = json.get("engines")?.get("node")?.as_str()?.trim();
    if node.is_empty()
        || !node.contains([' ', '>', '<', '=', '^', '~', '|', '*', 'x', 'X'])
    {
        return None;
    }
    Some((node.to_string(), "package.json engines.node".to_string()))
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

/// `25` → `25.0.0`, `25.7` → `25.7.0`, `25.7.0` → itself. Node version
/// strings are always plain triples-or-prefixes; anything else → None.
fn parse_loose_version(s: &str) -> Option<semver::Version> {
    let mut parts = s.trim().trim_start_matches('v').splitn(3, '.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next().map_or(Some(0), |p| p.parse().ok())?;
    let patch = parts.next().map_or(Some(0), |p| p.parse().ok())?;
    Some(semver::Version::new(major, minor, patch))
}

/// Does `version` satisfy the node-semver `range`? `None` when the
/// range doesn't translate.
///
/// The `semver` crate speaks Cargo ranges, not node-semver, but the
/// dialects are close: node's ` ` (AND) maps to Cargo's `, `, `||`
/// alternatives we split ourselves, and hyphen ranges `a - b` map to
/// `>=a, <=b`. Comparator semantics on partial versions (`>=20`,
/// `<15`, `<=20`, wildcards `20.x`) agree between the two for the
/// shapes that appear in real `engines.node` fields. Known divergence:
/// a bare `20.1` means `20.1.x` in node but `^20.1` in Cargo — both
/// accept any 20.x ≥ 20.1, close enough for picking a build Node.
fn node_range_satisfied(range: &str, version: &semver::Version) -> Option<bool> {
    let mut any = false;
    for alt in range.split("||") {
        let alt = alt.trim();
        if alt.is_empty() {
            return None;
        }
        // Hyphen range: `16 - 20` (spaces required in node-semver).
        let cargo_style = if let Some((lo, hi)) = alt.split_once(" - ") {
            format!(">={}, <={}", lo.trim(), hi.trim())
        } else {
            // node-semver separates ANDed comparators with whitespace;
            // Cargo wants commas.
            alt.split_whitespace().collect::<Vec<_>>().join(", ")
        };
        let req = semver::VersionReq::parse(&cargo_style).ok()?;
        if req.matches(version) {
            any = true;
        }
    }
    Some(any)
}

/// The Node a build needs, and the file that says so.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeclaredNode {
    /// An exact version (`22.12.0`), a version prefix (`22`) or an
    /// `engines.node` range (`>=20`), as written.
    pub version: String,
    /// Where it came from, for messages (`.nvmrc`, `package.json engines.node`).
    pub source: String,
}

impl DeclaredNode {
    /// Does `actual` satisfy this declaration? A range is checked as a range.
    /// A range that cannot be read is treated as satisfied: it gives no
    /// version to compare against, and blocking on it would stop builds that
    /// work.
    pub fn satisfied_by(&self, actual: &str) -> bool {
        if is_exact_version(&self.version) {
            return node_versions_match(self.version.trim_start_matches('v'), actual);
        }
        match parse_loose_version(actual) {
            Some(v) => node_range_satisfied(&self.version, &v) != Some(false),
            None => true,
        }
    }
}

/// `22`, `22.12` or `22.12.0`, with an optional `v`. Anything else is a range.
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

/// What the repo's own files declare: an exact pin from
/// [`required_node_pin`], else an `engines.node` range.
pub fn repo_node_requirement(install_cwd: &Path) -> Option<DeclaredNode> {
    if let Some((version, source)) = required_node_pin(install_cwd) {
        return Some(DeclaredNode { version, source });
    }
    let (version, source) = read_engines_node_range(install_cwd)?;
    Some(DeclaredNode { version, source })
}

/// The Node the build for `install_cwd` needs. `node.version` from
/// `statecraft.yaml` wins over the repo's files when it is set.
pub fn declared_node(install_cwd: &Path) -> Option<DeclaredNode> {
    if let Some(block) = manifest_node_block(install_cwd) {
        return Some(DeclaredNode { version: block.version, source: NODE_BLOCK_SOURCE.to_string() });
    }
    repo_node_requirement(install_cwd)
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
    /// The running Node does not satisfy the repo and `node:` is not set.
    Mismatch { declared: DeclaredNode, running: String },
    /// `node:` gives a version and no manager, and the Node on PATH is a
    /// different version.
    RunningDiffers { version: String, running: String },
}

/// Decide which Node to build with.
///
/// `installed` asks the manager whether a version is present. It is only
/// called when the running Node does not satisfy `declared` and `node:`
/// names a manager. Nothing here installs Node.
pub fn choose_node(
    declared: Option<&DeclaredNode>,
    running: Option<&str>,
    block: Option<&NodeBlock>,
    installed: impl FnOnce(&NodeSetting) -> Result<bool, String>,
) -> Result<NodeChoice, NodeProblem> {
    let Some(declared) = declared else {
        return Ok(NodeChoice::Running);
    };
    if running.is_some_and(|r| declared.satisfied_by(r)) {
        return Ok(NodeChoice::Running);
    }
    let running = running.unwrap_or("unknown").to_string();
    let Some(block) = block else {
        return Err(NodeProblem::Mismatch { declared: declared.clone(), running });
    };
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
/// running Node and the real manager probe.
pub fn choose_node_for(install_cwd: &Path) -> Result<NodeChoice, NodeProblem> {
    let block = manifest_node_block(install_cwd);
    let declared = declared_node(install_cwd);
    let running = current_node_version(install_cwd);
    choose_node(declared.as_ref(), running.as_deref(), block.as_ref(), version_installed)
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
/// This way `engines.node: "22"` is satisfied by `22.22.2` even
/// though we're not running a full semver engine.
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

    #[test]
    fn read_engines_node_skips_semver_ranges() {
        for ranged in [">=20", "^22", "~22.1", "22 || 24", "22.x", "*"] {
            let tmp = TempDir::new().unwrap();
            let pkg = format!("{{\"engines\": {{\"node\": \"{ranged}\"}}}}");
            std::fs::write(tmp.path().join("package.json"), pkg).unwrap();
            assert!(
                read_engines_node_if_exact(tmp.path()).is_none(),
                "expected `{ranged}` to be treated as a range",
            );
        }
    }

    #[test]
    fn read_engines_node_keeps_exact_pin() {
        let tmp = TempDir::new().unwrap();
        let pkg = r#"{"engines": {"node": "22.22.2"}}"#;
        std::fs::write(tmp.path().join("package.json"), pkg).unwrap();
        let (req, src) = read_engines_node_if_exact(tmp.path()).unwrap();
        assert_eq!(req, "22.22.2");
        assert!(src.contains("engines"), "got {src}");
    }

    #[test]
    fn read_volta_node_picks_up_pin() {
        let tmp = TempDir::new().unwrap();
        let pkg = r#"{"volta": {"node": "22.22.2", "yarn": "4.12.0"}}"#;
        std::fs::write(tmp.path().join("package.json"), pkg).unwrap();
        let (req, src) = read_volta_node(tmp.path()).unwrap();
        assert_eq!(req, "22.22.2");
        assert!(src.contains("volta"), "got {src}");
    }

    #[test]
    fn read_nvmrc_strips_v_prefix() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(tmp.path().join(".nvmrc"), "v22.22.2\n").unwrap();
        let (req, _src) = read_nvmrc(tmp.path()).unwrap();
        assert_eq!(req, "22.22.2");

        std::fs::write(tmp.path().join(".nvmrc"), "22.22.2").unwrap();
        let (req, _src) = read_nvmrc(tmp.path()).unwrap();
        assert_eq!(req, "22.22.2");
    }

    #[test]
    fn nvmrc_aliases_are_not_pins() {
        // `lts/<codename>` names one LTS line, so it is a pin.
        assert_eq!(resolve_nvmrc_pin("lts/iron").as_deref(), Some("20"));
        assert_eq!(resolve_nvmrc_pin("lts/Jod").as_deref(), Some("22"));
        assert_eq!(resolve_nvmrc_pin("LTS/hydrogen").as_deref(), Some("18"));
        assert_eq!(resolve_nvmrc_pin("lts/krypton").as_deref(), Some("24"));

        // Floating aliases name no version; elk's `.nvmrc` is the first of these.
        for alias in ["lts/*", "node", "latest", "stable", "--lts", "system", "default"] {
            assert!(
                resolve_nvmrc_pin(alias).is_none(),
                "`{alias}` should not resolve to a pin"
            );
        }
        // An unrecognised codename is deferred to, not guessed at.
        assert!(resolve_nvmrc_pin("lts/unobtanium").is_none());
        assert!(resolve_nvmrc_pin("").is_none());
    }

    #[test]
    fn nvmrc_alias_falls_through_to_the_next_source() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(tmp.path().join(".nvmrc"), "lts/*\n").unwrap();
        // A floating alias reads as "no pin here", so the file below speaks.
        assert!(read_nvmrc(tmp.path()).is_none());
        assert!(required_node_pin(tmp.path()).is_none());

        std::fs::write(
            tmp.path().join("package.json"),
            r#"{"volta": {"node": "22.11.0"}}"#,
        )
        .unwrap();
        let (req, src) = required_node_pin(tmp.path()).unwrap();
        assert_eq!(req, "22.11.0");
        assert!(src.contains("volta"), "got {src}");

        // A codename still wins over volta, the way a version does.
        std::fs::write(tmp.path().join(".nvmrc"), "lts/iron").unwrap();
        let (req, src) = required_node_pin(tmp.path()).unwrap();
        assert_eq!(req, "20");
        assert_eq!(src, ".nvmrc");
    }

    #[test]
    fn required_node_pin_precedence() {
        let tmp = TempDir::new().unwrap();
        // No pin → None
        assert!(required_node_pin(tmp.path()).is_none());

        // engines.node alone → that wins
        std::fs::write(
            tmp.path().join("package.json"),
            r#"{"engines": {"node": "20.0.0"}}"#,
        )
        .unwrap();
        let (req, src) = required_node_pin(tmp.path()).unwrap();
        assert_eq!(req, "20.0.0");
        assert!(src.contains("engines"));

        // Add volta.node → volta wins over engines
        std::fs::write(
            tmp.path().join("package.json"),
            r#"{"engines": {"node": "20.0.0"}, "volta": {"node": "21.0.0"}}"#,
        )
        .unwrap();
        let (req, src) = required_node_pin(tmp.path()).unwrap();
        assert_eq!(req, "21.0.0");
        assert!(src.contains("volta"));

        // Add .nvmrc → .nvmrc wins over everything
        std::fs::write(tmp.path().join(".nvmrc"), "22.22.2").unwrap();
        let (req, src) = required_node_pin(tmp.path()).unwrap();
        assert_eq!(req, "22.22.2");
        assert_eq!(src, ".nvmrc");
    }

    // ---- issue #300: a stale .nvmrc against an engines.node range ----------

    /// Khan Academy's `wonder-blocks`, verbatim: `.nvmrc` → 16 against
    /// `engines.node` → `>=24.18 <25`. Node 16 predates the pnpm and the Vite
    /// the repo builds with, and we provisioned it, silently, in favour of the
    /// file no tooling checks.
    #[test]
    fn an_nvmrc_the_engines_range_excludes_does_not_win() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(tmp.path().join(".nvmrc"), "16").unwrap();
        std::fs::write(
            tmp.path().join("package.json"),
            r#"{"engines": {"node": ">=24.18 <25"}}"#,
        )
        .unwrap();
        // The pin is dropped, so nothing exact remains and the range resolves.
        assert!(required_node_pin(tmp.path()).is_none());

        let c = node_pin_contradiction(tmp.path()).expect("should report");
        assert_eq!(c.pin, "16");
        assert_eq!(c.pin_source, ".nvmrc");
        assert_eq!(c.range, ">=24.18 <25");
    }

    /// The negative control, and the load-bearing one: a `.nvmrc` that the
    /// range permits must keep winning, exactly as before. Overreaching here
    /// would repoint every repo that has both files and agrees with itself.
    #[test]
    fn an_nvmrc_the_engines_range_permits_still_wins() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(tmp.path().join(".nvmrc"), "22.11.0").unwrap();
        std::fs::write(
            tmp.path().join("package.json"),
            r#"{"engines": {"node": ">=20"}}"#,
        )
        .unwrap();
        let (req, src) = required_node_pin(tmp.path()).unwrap();
        assert_eq!(req, "22.11.0");
        assert_eq!(src, ".nvmrc");
        assert!(node_pin_contradiction(tmp.path()).is_none());
    }

    #[test]
    fn an_nvmrc_with_no_engines_block_is_untouched() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(tmp.path().join(".nvmrc"), "16").unwrap();
        let (req, src) = required_node_pin(tmp.path()).unwrap();
        assert_eq!(req, "16");
        assert_eq!(src, ".nvmrc");
        assert!(node_pin_contradiction(tmp.path()).is_none());

        // An *exact* `engines.node` is not a range and never contradicts: it is
        // read by `read_engines_node_if_exact`, one rung below the `.nvmrc`.
        std::fs::write(
            tmp.path().join("package.json"),
            r#"{"engines": {"node": "20.0.0"}}"#,
        )
        .unwrap();
        assert_eq!(required_node_pin(tmp.path()).unwrap().0, "16");
        assert!(node_pin_contradiction(tmp.path()).is_none());
    }

    /// A range we cannot translate is not evidence of anything, so the pin
    /// stands and nothing is reported. Silence here is the honest answer.
    #[test]
    fn an_unparseable_engines_range_leaves_the_pin_alone() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(tmp.path().join(".nvmrc"), "16").unwrap();
        std::fs::write(
            tmp.path().join("package.json"),
            r#"{"engines": {"node": ">=lts/*"}}"#,
        )
        .unwrap();
        assert_eq!(required_node_pin(tmp.path()).unwrap().0, "16");
        assert!(node_pin_contradiction(tmp.path()).is_none());
    }

    /// `volta.node` is reported but not overridden. It lives in the same
    /// `package.json` as `engines` and volta enforces it on every command the
    /// repo's own developers run, so a contradiction there is live and someone
    /// has seen it. A `.nvmrc` is the one nothing reads.
    #[test]
    fn a_volta_pin_is_reported_but_still_wins() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(
            tmp.path().join("package.json"),
            r#"{"engines": {"node": ">=22"}, "volta": {"node": "18.0.0"}}"#,
        )
        .unwrap();
        let (req, src) = required_node_pin(tmp.path()).unwrap();
        assert_eq!(req, "18.0.0");
        assert!(src.contains("volta"), "got {src}");
        let c = node_pin_contradiction(tmp.path()).expect("should report");
        assert_eq!(c.pin, "18.0.0");
        assert!(c.pin_source.contains("volta"), "got {}", c.pin_source);
        // And the warning has to say so: reporting a pin that WON with the
        // `.nvmrc` arm's "so the pin is not used" is self-contradictory, and
        // says the opposite of what the build did.
        assert!(c.pin_was_used(), "volta pin won, resolved = {:?}", c.resolved);
    }

    #[test]
    fn node_range_satisfied_translates_node_semver() {
        let v = |s: &str| parse_loose_version(s).unwrap();
        assert_eq!(node_range_satisfied(">=20", &v("22.1.0")), Some(true));
        assert_eq!(node_range_satisfied(">=20", &v("18.0.0")), Some(false));
        assert_eq!(node_range_satisfied("^22", &v("22.5.1")), Some(true));
        assert_eq!(node_range_satisfied("^22", &v("23.0.0")), Some(false));
        assert_eq!(node_range_satisfied("20 || 22", &v("22.9.0")), Some(true));
        assert_eq!(node_range_satisfied("20 || 22", &v("21.0.0")), Some(false));
        assert_eq!(
            node_range_satisfied(">=14.17.0 <15 || >=16.13.0", &v("14.18.2")),
            Some(true)
        );
        assert_eq!(
            node_range_satisfied(">=14.17.0 <15 || >=16.13.0", &v("15.2.0")),
            Some(false)
        );
        assert_eq!(node_range_satisfied("16 - 20", &v("18.0.0")), Some(true));
        assert_eq!(node_range_satisfied("16 - 20", &v("21.0.0")), Some(false));
        assert_eq!(node_range_satisfied("20.x", &v("20.11.1")), Some(true));
        // Garbage doesn't translate.
        assert_eq!(node_range_satisfied("not-a-range", &v("20.0.0")), None);
        assert_eq!(node_range_satisfied("", &v("20.0.0")), None);
    }

    // ---- choosing a Node without installing one ----------------------------

    fn fnm_22() -> NodeSetting {
        NodeSetting { manager: VersionManager::Fnm, version: "22.12.0".to_string() }
    }

    fn declared(version: &str, source: &str) -> DeclaredNode {
        DeclaredNode { version: version.to_string(), source: source.to_string() }
    }

    fn never_probed(_: &NodeSetting) -> Result<bool, String> {
        panic!("the manager must not be asked when the running Node is used")
    }

    #[test]
    fn running_node_that_satisfies_the_repo_is_used() {
        let nvmrc = declared("22", ".nvmrc");
        assert_eq!(
            choose_node(Some(&nvmrc), Some("22.14.0"), None, never_probed),
            Ok(NodeChoice::Running)
        );
        // A range is checked against the running Node, even with `node:` set.
        let range = declared(">=20", "package.json engines.node");
        assert_eq!(
            choose_node(Some(&range), Some("26.15.0"), Some(&fnm_22().into()), never_probed),
            Ok(NodeChoice::Running)
        );
        // Nothing declared.
        assert_eq!(choose_node(None, Some("26.15.0"), None, never_probed), Ok(NodeChoice::Running));
    }

    #[test]
    fn node_block_with_installed_version_uses_the_manager() {
        let d = declared("22.12.0", "statecraft.yaml `node.version`");
        let got = choose_node(Some(&d), Some("26.15.0"), Some(&fnm_22().into()), |s| {
            assert_eq!(s, &fnm_22());
            Ok(true)
        });
        assert_eq!(got, Ok(NodeChoice::Manager(fnm_22())));
    }

    #[test]
    fn node_block_with_missing_version_stops_and_names_the_install_command() {
        let d = declared("22.12.0", "statecraft.yaml `node.version`");
        let got = choose_node(Some(&d), Some("26.15.0"), Some(&fnm_22().into()), |_| Ok(false));
        assert_eq!(got, Err(NodeProblem::NotInstalled(fnm_22())));
        assert_eq!(VersionManager::Fnm.install_command("22.12.0"), "fnm install 22.12.0");
        assert_eq!(VersionManager::Nvm.install_command("22.12.0"), "nvm install 22.12.0");
        assert_eq!(VersionManager::Volta.install_command("22.12.0"), "volta fetch node@22.12.0");
    }

    #[test]
    fn node_block_with_unrunnable_manager_stops() {
        let d = declared("22.12.0", "statecraft.yaml `node.version`");
        let got = choose_node(Some(&d), Some("26.15.0"), Some(&fnm_22().into()), |_| {
            Err("`fnm list` could not start".to_string())
        });
        assert!(matches!(got, Err(NodeProblem::ManagerUnavailable { .. })), "{got:?}");
    }

    #[test]
    fn mismatch_without_node_block_stops() {
        let d = declared("22.12.0", ".nvmrc");
        let got = choose_node(Some(&d), Some("26.15.0"), None, never_probed);
        assert_eq!(
            got,
            Err(NodeProblem::Mismatch { declared: d, running: "26.15.0".to_string() })
        );
    }

    #[test]
    fn node_block_without_manager_checks_the_running_node() {
        let block = NodeBlock { manager: None, version: "22.12.0".to_string() };
        let d = declared("22.12.0", NODE_BLOCK_SOURCE);
        assert_eq!(
            choose_node(Some(&d), Some("22.12.0"), Some(&block), never_probed),
            Ok(NodeChoice::Running)
        );
        // A different running Node stops the build. No manager is asked.
        assert_eq!(
            choose_node(Some(&d), Some("20.11.1"), Some(&block), never_probed),
            Err(NodeProblem::RunningDiffers {
                version: "22.12.0".to_string(),
                running: "20.11.1".to_string(),
            })
        );
        // A major version accepts any release of it.
        let major = NodeBlock { manager: None, version: "22".to_string() };
        assert_eq!(
            choose_node(Some(&declared("22", NODE_BLOCK_SOURCE)), Some("22.14.0"), Some(&major), never_probed),
            Ok(NodeChoice::Running)
        );
    }

    #[test]
    fn registered_node_block_without_manager_wins_and_wraps_nothing() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(tmp.path().join(".nvmrc"), "20").unwrap();
        let block = NodeBlock { manager: None, version: "16.0.0".to_string() };
        register_manifest_node(tmp.path(), Some(&block));
        assert_eq!(declared_node(tmp.path()), Some(declared("16.0.0", NODE_BLOCK_SOURCE)));
        assert_eq!(manifest_node(tmp.path()), None);
        assert_eq!(build_command("npm", tmp.path()).as_std().get_program(), "npm");
        register_manifest_node(tmp.path(), None);
    }

    /// An unsatisfied `engines.node` range is reported as the range. No major
    /// is picked from it.
    #[test]
    fn engines_range_is_not_used_to_pick_a_version() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(
            tmp.path().join("package.json"),
            r#"{"engines": {"node": ">=20.19 <21 || >=22.12"}}"#,
        )
        .unwrap();
        let d = repo_node_requirement(tmp.path()).unwrap();
        assert_eq!(d.version, ">=20.19 <21 || >=22.12");
        assert_eq!(d.source, "package.json engines.node");
        assert!(!d.satisfied_by("18.20.0"));
        assert!(d.satisfied_by("22.12.0"));
        let got = choose_node(Some(&d), Some("18.20.0"), None, never_probed);
        assert_eq!(
            got,
            Err(NodeProblem::Mismatch { declared: d, running: "18.20.0".to_string() })
        );
    }

    #[test]
    fn node_version_file_is_read() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(tmp.path().join(".node-version"), "v22.12.0\n").unwrap();
        let d = repo_node_requirement(tmp.path()).unwrap();
        assert_eq!(d, declared("22.12.0", ".node-version"));
    }

    #[test]
    fn registered_node_block_wins_and_wraps_commands() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(tmp.path().join(".nvmrc"), "20").unwrap();
        // A version no running Node will match, so the wrap always applies.
        let setting = NodeSetting { manager: VersionManager::Fnm, version: "16.0.0".to_string() };
        register_manifest_node(tmp.path(), Some(&setting.into()));
        assert_eq!(
            declared_node(tmp.path()),
            Some(declared("16.0.0", "statecraft.yaml `node.version`"))
        );
        let cmd = build_command("npm", tmp.path());
        let args: Vec<_> = cmd.as_std().get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(cmd.as_std().get_program(), "fnm");
        assert_eq!(args, ["exec", "--using", "16.0.0", "--", "npm"]);
        register_manifest_node(tmp.path(), None);
        assert_eq!(declared_node(tmp.path()), Some(declared("20", ".nvmrc")));
        // Without `node:` nothing is wrapped, whatever the repo declares.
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
    fn read_engines_node_range_complements_exact() {
        for (value, is_range) in [
            (">=20", true),
            ("^22", true),
            ("22 || 24", true),
            ("20.x", true),
            ("22.22.2", false),
            ("22", false),
        ] {
            let tmp = TempDir::new().unwrap();
            let pkg = format!("{{\"engines\": {{\"node\": \"{value}\"}}}}");
            std::fs::write(tmp.path().join("package.json"), pkg).unwrap();
            assert_eq!(
                read_engines_node_range(tmp.path()).is_some(),
                is_range,
                "range-ness of `{value}`",
            );
            assert_eq!(
                read_engines_node_if_exact(tmp.path()).is_some(),
                !is_range,
                "exact-ness of `{value}`",
            );
        }
    }

    #[test]
    fn parse_loose_version_pads_missing_parts() {
        assert_eq!(
            parse_loose_version("25"),
            Some(semver::Version::new(25, 0, 0))
        );
        assert_eq!(
            parse_loose_version("v25.7"),
            Some(semver::Version::new(25, 7, 0))
        );
        assert_eq!(
            parse_loose_version("25.7.1"),
            Some(semver::Version::new(25, 7, 1))
        );
        assert_eq!(parse_loose_version("abc"), None);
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
