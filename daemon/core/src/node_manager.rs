//! Node version pin discovery, version-manager shell-out, and
//! on-demand Node provisioning.
//!
//! The daemon's bundler spawns `npm` / `pnpm` / `yarn` / `vite` /
//! user-supplied install commands. Many repos pin a specific Node version
//! (`.nvmrc`, `volta.node`, exact `engines.node`) or constrain it with an
//! `engines.node` range. When the daemon's own Node disagrees we want to
//! transparently install the pinned version through whatever version
//! manager the engineer has on disk (`fnm`, `volta`, or `nvm`) and
//! route every subprocess through it, instead of bailing and asking the
//! engineer to run `nvm install` + bounce the tray (issue #167).
//!
//! Three surfaces:
//!   1. [`effective_node_pin`] / [`node_versions_match`] — pin discovery.
//!      Exact pins are returned verbatim; a non-exact `engines.node`
//!      range that the running Node does not satisfy resolves to a
//!      target major via [`resolve_engines_range`]. Used by the
//!      `preflight_node_pin` gate in `bundler.rs` and by
//!      [`build_command`] below, so the version the preflight installs
//!      is exactly the version the spawn sites wrap with.
//!   2. [`ensure_pinned_node`] — the provisioning step: `fnm install` /
//!      `nvm install` / a `volta run` pre-warm. Idempotent (installing
//!      an already-present version is a fast no-op for all three).
//!   3. [`build_command`] — single entrypoint for spawn sites. Given a
//!      binary name and an `install_cwd`, returns a `Command` that is
//!      either:
//!        - `Command::new(bin)` when no pin exists or the pin matches the
//!          running Node (the happy path, with no manager involvement).
//!        - A version-manager-wrapped command when the pin mismatches
//!          and a manager is detected on PATH (or on disk for nvm).
//!        - `Command::new(bin)` when the pin mismatches but no manager
//!          is available. The existing bail-with-hint path in
//!          `preflight_node_pin` then surfaces the user-facing error
//!          before the spawn would have run.
//!
//! Manager detection is cached for the lifetime of the daemon process via
//! `OnceLock`. fnm/volta probe by spawning `<bin> --version`; nvm probes
//! by checking `$NVM_DIR/nvm.sh` exists (nvm ships as a shell function,
//! not a binary, so PATH lookups would always miss).

use std::path::Path;
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

// `Command` returned to callers is `tokio::process::Command`, which the
// bundler's spawn helpers (`output_grouped`, `output_grouped_with_timeout`)
// require. Internal synchronous probes (`binary_exists`,
// `current_node_version`) reach for `std::process::Command` explicitly
// since we don't have a runtime context yet at probe time.
use tokio::process::Command;

/// A detected user-side Node version manager. Preference order:
/// fnm (fast, binary-on-PATH) → volta (binary, but slower toolchain
/// dispatch) → nvm (shell function, requires bash + source). The first
/// one detected wins; if engineers have multiple installed we don't try
/// to figure out which "owns" the user's current Node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VersionManager {
    Fnm,
    Volta,
    Nvm,
}

impl VersionManager {
    /// Display name suitable for log lines.
    pub fn name(self) -> &'static str {
        match self {
            VersionManager::Fnm => "fnm",
            VersionManager::Volta => "volta",
            VersionManager::Nvm => "nvm",
        }
    }
}

static DETECTED: OnceLock<Option<VersionManager>> = OnceLock::new();

/// Return the first version manager available on this machine, or
/// `None` if none of the three are. Cached after first call; the
/// answer cannot change without a daemon restart (a fresh install
/// of fnm wouldn't be on the daemon's PATH).
pub fn detect_version_manager() -> Option<VersionManager> {
    *DETECTED.get_or_init(probe_version_manager)
}

fn probe_version_manager() -> Option<VersionManager> {
    if binary_exists("fnm") {
        return Some(VersionManager::Fnm);
    }
    if binary_exists("volta") {
        return Some(VersionManager::Volta);
    }
    if nvm_script_exists() {
        return Some(VersionManager::Nvm);
    }
    None
}

fn binary_exists(bin: &str) -> bool {
    std::process::Command::new(bin)
        .arg("--version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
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

/// `node --version` returns e.g. `v25.7.0\n`. Strip the leading `v`
/// and trailing whitespace. Returns `None` if Node isn't on PATH (the
/// install would then fail with a different error path; better to let
/// that route through to its own classifier).
pub fn current_node_version() -> Option<String> {
    let out = std::process::Command::new("node")
        .arg("--version")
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
///   2. `package.json` `volta.node` (project-locked)
///   3. `package.json` `engines.node` (only when an exact pin — semver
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
    if let Some(pin) = read_nvmrc(install_cwd) {
        if !pin_excluded_by_engines_range(install_cwd, &pin.0) {
            return Some(pin);
        }
        // Fall through, so `effective_node_pin` resolves the range instead.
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
    /// The version actually provisioned, once precedence has been applied.
    /// `None` when nothing could be resolved and the running Node is used.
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
    for (pin, source) in [read_nvmrc(install_cwd), read_volta_node(install_cwd)]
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
                resolved: effective_node_pin(install_cwd).map(|(v, _)| v),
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
/// Passing one through reaches [`check_pin_major`], which parses a major
/// out of the string and fails on anything non-numeric. elk's `.nvmrc`
/// holds `lts/*`, and every design-system import of it died at the
/// pre-install check with "couldn't parse a Node major version out of
/// `lts/*`", before any field the import config controls had run, so no
/// retry could have helped.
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
/// caret, tilde, range operators, or `||`. The loose cases route
/// through [`resolve_engines_range`] instead.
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

/// Majors we'll auto-download. The cap exists because the pin/range
/// comes from an arbitrary (possibly untrusted) repo. We'll fetch an
/// official Node release on its say-so, but not an ancient EOL line or
/// a nonsense future major. Bump `MAX_SUPPORTED_MAJOR` as new Node
/// majors ship.
pub const MIN_SUPPORTED_MAJOR: u64 = 16;
pub const MAX_SUPPORTED_MAJOR: u64 = 28;

/// The newest major we prefer when resolving a range: the latest
/// LTS line known to exist when this binary was built. Range
/// resolution picks the highest satisfying even (LTS) major up to this
/// bound, and only reaches above it when the range forces it (e.g.
/// `>=26`): majors above this may not have shipped yet, and asking fnm
/// to install one that hasn't would fail the build.
const PREFERRED_MAX_MAJOR: u64 = 24;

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
        return Ok(()); // unparseable — `check_pin_major` is the one that rejects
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

/// Parse the leading major out of a pin (`24`, `24.1.0`) and reject
/// out-of-range majors with a human-readable reason suitable for an
/// ImportError detail line.
pub fn check_pin_major(required: &str) -> Result<u64, String> {
    let major_str = required.split('.').next().unwrap_or("");
    let major: u64 = major_str.parse().map_err(|_| {
        format!("couldn't parse a Node major version out of `{required}`")
    })?;
    if !(MIN_SUPPORTED_MAJOR..=MAX_SUPPORTED_MAJOR).contains(&major) {
        return Err(format!(
            "Node {required} is outside the supported auto-install range \
             {MIN_SUPPORTED_MAJOR}–{MAX_SUPPORTED_MAJOR}"
        ));
    }
    Ok(major)
}

/// Outcome of evaluating a loose `engines.node` range against the
/// running Node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RangeResolution {
    /// The running Node satisfies the range, so there is nothing to do.
    Satisfied,
    /// The running Node does not satisfy the range; install + use this
    /// major instead (latest release of the line, e.g. `fnm install 24`).
    Resolved(u64),
    /// Couldn't parse the range, couldn't read the running version, or
    /// no supported major satisfies it. Caller falls back to today's
    /// behaviour: build on the current Node and let the post-failure
    /// classifiers catch real breakage.
    Unresolvable,
}

/// Evaluate a node-semver range (`>=20`, `^22.4`, `20 || 22`,
/// `>=14.17 <15`) against the running Node and, if unsatisfied, pick a
/// target major to provision. Preference order: highest satisfying
/// even (LTS) major ≤ [`PREFERRED_MAX_MAJOR`], then the lowest
/// satisfying even major above it, then the same two passes over odd
/// majors. So `>=20` resolves to 24 (newest LTS), `>=26` to 26, `<19`
/// to 18.
pub fn resolve_engines_range(range: &str, current: Option<&str>) -> RangeResolution {
    let Some(cur) = current.and_then(parse_loose_version) else {
        // Without knowing what we're running, skip the check rather than
        // guess (mirrors `current_node_version`'s contract).
        return RangeResolution::Unresolvable;
    };
    match node_range_satisfied(range, &cur) {
        Some(true) => return RangeResolution::Satisfied,
        Some(false) => {}
        None => return RangeResolution::Unresolvable,
    }
    // Probe each candidate major with a high fake patch release. We
    // install "latest of the line", so `20.99.99` is the right proxy
    // for "some 20.x" against ranges like `>=20.5`.
    let satisfies = |major: u64| {
        node_range_satisfied(range, &semver::Version::new(major, 99, 99)) == Some(true)
    };
    let even_pref = (MIN_SUPPORTED_MAJOR..=PREFERRED_MAX_MAJOR)
        .rev()
        .filter(|m| m % 2 == 0);
    let even_above = ((PREFERRED_MAX_MAJOR + 1)..=MAX_SUPPORTED_MAJOR).filter(|m| m % 2 == 0);
    let odd_pref = (MIN_SUPPORTED_MAJOR..=PREFERRED_MAX_MAJOR)
        .rev()
        .filter(|m| m % 2 == 1);
    let odd_above = ((PREFERRED_MAX_MAJOR + 1)..=MAX_SUPPORTED_MAJOR).filter(|m| m % 2 == 1);
    even_pref
        .chain(even_above)
        .chain(odd_pref)
        .chain(odd_above)
        .find(|&m| satisfies(m))
        .map(RangeResolution::Resolved)
        .unwrap_or(RangeResolution::Unresolvable)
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

/// The version every consumer should provision/wrap with, plus a
/// human-readable pin source for error messages. Exact pins
/// (`.nvmrc` > `volta.node` > exact `engines.node`) win and are
/// returned verbatim; otherwise an unsatisfied `engines.node` range
/// resolves to a bare target major. Returns `None` when there's no
/// pin, the running Node already satisfies it, or the range can't be
/// resolved (today's silent fall-through).
///
/// Shared by the bundler preflight (which installs the version) and
/// [`build_command`] / [`build_sh_command`] (which wrap with it) so the
/// two can never disagree about which Node a build targets.
pub fn effective_node_pin(install_cwd: &Path) -> Option<(String, String)> {
    if let Some(pin) = required_node_pin(install_cwd) {
        return Some(pin);
    }
    let (range, source) = read_engines_node_range(install_cwd)?;
    let current = current_node_version();
    match resolve_engines_range(&range, current.as_deref()) {
        RangeResolution::Resolved(major) => {
            Some((major.to_string(), format!("{source} (range `{range}`)")))
        }
        RangeResolution::Satisfied | RangeResolution::Unresolvable => None,
    }
}

/// Why a provisioning attempt failed, for ImportError construction.
#[derive(Debug)]
pub struct ProvisionError {
    /// One-line cause ("timed out…", "`fnm install 24` exited with…").
    pub detail: String,
    /// Last ~2 KB of the manager's combined stdout+stderr, for the
    /// node-provision.log file. Empty on timeout/spawn failure.
    pub output_tail: String,
}

/// Hard ceiling on a Node download+install. Generous, since a release
/// tarball is ~50 MB, but bounded so a dead mirror cannot hang a
/// build forever.
const PROVISION_TIMEOUT_SECS: u64 = 300;

/// Install the pinned Node via the given manager so the subsequent
/// [`build_command`] wraps can switch to it. Idempotent:
/// `fnm install` / `nvm install` of an already-present version is a
/// fast no-op, and the volta pre-warm just runs `node --version`.
///
/// volta has no separate step that fetches without also changing the
/// user's default toolchain (`volta install node@X` repoints the
/// default), so we pre-warm with a throwaway `volta run`, which
/// auto-fetches missing versions. Doing it here, rather than
/// letting the first wrapped `npm install` pay the download, means a
/// network failure surfaces as a clean provisioning error instead of
/// mid-install noise.
pub async fn ensure_pinned_node(
    mgr: VersionManager,
    required: &str,
) -> Result<(), ProvisionError> {
    let (mut cmd, label) = match mgr {
        VersionManager::Fnm => {
            let mut c = Command::new("fnm");
            c.args(["install", required]);
            (c, format!("fnm install {required}"))
        }
        VersionManager::Volta => {
            let mut c = Command::new("volta");
            c.args(["run", "--node", required, "--", "node", "--version"]);
            (c, format!("volta run --node {required} -- node --version"))
        }
        VersionManager::Nvm => {
            // Same source-the-shell-function dance as `wrap_with_nvm`.
            let script = format!(
                "set -e; export NVM_DIR=\"${{NVM_DIR:-$HOME/.nvm}}\"; \
                 . \"$NVM_DIR/nvm.sh\" >/dev/null; \
                 nvm install {v}",
                v = shell_quote(required),
            );
            let mut c = Command::new("bash");
            c.args(["-lc", &script]);
            (c, format!("nvm install {required}"))
        }
    };
    cmd.stdin(std::process::Stdio::null());
    // Without kill_on_drop the download would keep running orphaned
    // after the timeout fires and drops the future.
    cmd.kill_on_drop(true);
    let out = match tokio::time::timeout(
        std::time::Duration::from_secs(PROVISION_TIMEOUT_SECS),
        cmd.output(),
    )
    .await
    {
        Err(_) => {
            return Err(ProvisionError {
                detail: format!(
                    "`{label}` timed out after {PROVISION_TIMEOUT_SECS}s \
                     downloading Node {required}"
                ),
                output_tail: String::new(),
            })
        }
        Ok(Err(e)) => {
            return Err(ProvisionError {
                detail: format!("couldn't spawn `{label}`: {e}"),
                output_tail: String::new(),
            })
        }
        Ok(Ok(o)) => o,
    };
    if out.status.success() {
        return Ok(());
    }
    let mut combined = String::from_utf8_lossy(&out.stdout).into_owned();
    combined.push_str(&String::from_utf8_lossy(&out.stderr));
    let tail_start = combined
        .len()
        .saturating_sub(2048)
        .min(combined.len());
    // Don't slice mid-UTF-8-codepoint.
    let tail_start = (tail_start..combined.len())
        .find(|&i| combined.is_char_boundary(i))
        .unwrap_or(combined.len());
    Err(ProvisionError {
        detail: format!("`{label}` exited with {}", out.status),
        output_tail: combined[tail_start..].to_string(),
    })
}

/// Ensure `corepack` is runnable under the Node [`build_command`] selects
/// for `install_cwd`, installing it on demand when it isn't.
///
/// Node bundled corepack from 16.9, but newer releases have begun
/// unbundling it: a fresh nvm Node 26, for instance, ships only
/// `node`/`npm`/`npx`. A repo whose package manager is yarn/pnpm/bun is
/// then stranded, because the bare binary isn't installed and there's no
/// corepack to bootstrap it. This is the package-manager analogue of
/// [`ensure_pinned_node`]: a best-effort provisioning step so the
/// subsequent `corepack <pm> install` spawn can succeed.
///
/// `npm install -g corepack` targets the global prefix of the same Node
/// the build runs under (the install is wrapped via [`build_command`]), so
/// it lands where the later corepack spawn will look. We only reach the
/// install when corepack is genuinely absent under that Node, so there's no
/// EEXIST clash with a Node that already bundles it.
///
/// Returns whether corepack is available afterwards. Never errors: a
/// failed provision returns `false` and the caller falls through to the
/// existing "<pm> not installed" remediation (failure = no-op).
pub async fn ensure_corepack(install_cwd: &Path) -> bool {
    if corepack_runs(install_cwd).await {
        return true;
    }
    tracing::info!(
        "[node_manager] corepack not found for {}; provisioning via `npm install -g corepack`",
        install_cwd.display(),
    );
    let mut cmd = build_command("npm", install_cwd);
    cmd.args(["install", "-g", "corepack"])
        .stdin(std::process::Stdio::null())
        // Without kill_on_drop a slow registry fetch would keep running
        // orphaned after the timeout fires and drops the future.
        .kill_on_drop(true);
    let provisioned = match tokio::time::timeout(
        std::time::Duration::from_secs(PROVISION_TIMEOUT_SECS),
        cmd.output(),
    )
    .await
    {
        Ok(Ok(out)) if out.status.success() => true,
        Ok(Ok(out)) => {
            tracing::warn!(
                "[node_manager] `npm install -g corepack` exited with {}",
                out.status,
            );
            false
        }
        Ok(Err(e)) => {
            tracing::warn!("[node_manager] couldn't spawn `npm install -g corepack`: {e}");
            false
        }
        Err(_) => {
            tracing::warn!(
                "[node_manager] `npm install -g corepack` timed out after \
                 {PROVISION_TIMEOUT_SECS}s"
            );
            false
        }
    };
    provisioned && corepack_runs(install_cwd).await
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
/// `bin` with version-manager-aware Node, based on the repo's pin at
/// `install_cwd`. Caller chains `.current_dir(...)`, `.args(...)`,
/// `.env(...)` etc. as usual.
///
/// The wrap is a no-op when:
///   - the repo has no pin
///   - the pin matches the daemon's running Node
///   - no version manager is detected on this machine
///
/// In the third case (mismatch + no manager) the existing bail path in
/// `preflight_node_pin` already errors with a clear hint before the
/// spawn would have happened, so returning an un-wrapped Command here
/// is safe.
pub fn build_command(bin: &str, install_cwd: &Path) -> Command {
    let mut cmd = build_command_inner(bin, install_cwd);
    apply_manifest_env(&mut cmd, install_cwd);
    cmd
}

fn build_command_inner(bin: &str, install_cwd: &Path) -> Command {
    let pin = match effective_node_pin(install_cwd) {
        Some(p) => p,
        None => return Command::new(bin),
    };
    let (required, _source) = pin;
    if let Some(actual) = current_node_version() {
        if node_versions_match(&required, &actual) {
            return Command::new(bin);
        }
    }
    match detect_version_manager() {
        Some(VersionManager::Fnm) => wrap_with_fnm(bin, &required),
        Some(VersionManager::Volta) => wrap_with_volta(bin, &required),
        Some(VersionManager::Nvm) => wrap_with_nvm(bin, &required),
        None => Command::new(bin),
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
    let pin = match effective_node_pin(install_cwd) {
        Some(p) => p,
        None => return plain_sh(script),
    };
    let (required, _source) = pin;
    if let Some(actual) = current_node_version() {
        if node_versions_match(&required, &actual) {
            return plain_sh(script);
        }
    }
    match detect_version_manager() {
        Some(VersionManager::Fnm) => {
            // `fnm exec --using <v> -- sh -c "<script>"` puts the
            // version's bin dir at the front of $PATH for the
            // subprocess, which is what we want.
            let mut c = Command::new("fnm");
            c.args(["exec", "--using", &required, "--", "sh", "-c", script]);
            c
        }
        Some(VersionManager::Volta) => {
            let mut c = Command::new("volta");
            c.args(["run", "--node", &required, "--", "sh", "-c", script]);
            c
        }
        Some(VersionManager::Nvm) => {
            // Source nvm, switch Node, then exec the user's script. We
            // use `bash -lc` so the user's `.bashrc` Node-related setup
            // also applies if their `nvm use` is configured there.
            let wrapper = format!(
                "set -e; export NVM_DIR=\"${{NVM_DIR:-$HOME/.nvm}}\"; \
                 . \"$NVM_DIR/nvm.sh\" >/dev/null; \
                 nvm use {req} >/dev/null; \
                 {script}",
                req = required,
                script = script,
            );
            let mut c = Command::new("bash");
            c.args(["-lc", &wrapper]);
            c
        }
        None => plain_sh(script),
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
        v = version,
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
        // Unparseable is check_pin_major's business, not ours.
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
    fn check_pin_major_parses_and_caps() {
        assert_eq!(check_pin_major("24"), Ok(24));
        assert_eq!(check_pin_major("24.1.0"), Ok(24));
        assert_eq!(check_pin_major("16"), Ok(16));
        assert_eq!(check_pin_major("28"), Ok(28));
        assert!(check_pin_major("abc").is_err());
        assert!(check_pin_major("").is_err());
        assert!(check_pin_major("15").is_err());
        assert!(check_pin_major("15.9.0").is_err());
        assert!(check_pin_major("99").is_err());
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

    #[test]
    fn resolve_engines_range_prefers_newest_lts_within_known_majors() {
        // Current satisfies → nothing to do.
        assert_eq!(
            resolve_engines_range(">=20", Some("22.1.0")),
            RangeResolution::Satisfied
        );
        // Unsatisfied open range → newest known LTS, not an unshipped
        // major above PREFERRED_MAX_MAJOR.
        assert_eq!(
            resolve_engines_range(">=20", Some("18.0.0")),
            RangeResolution::Resolved(24)
        );
        // Range forcing past the preferred bound → lowest satisfying
        // even major above it.
        assert_eq!(
            resolve_engines_range(">=26", Some("24.1.0")),
            RangeResolution::Resolved(26)
        );
        // Bounded-above range → highest satisfying even major.
        assert_eq!(
            resolve_engines_range("<19", Some("22.0.0")),
            RangeResolution::Resolved(18)
        );
        // OR alternatives pick the newest satisfying LTS.
        assert_eq!(
            resolve_engines_range("18 || 20", Some("22.0.0")),
            RangeResolution::Resolved(20)
        );
        // Unparseable range / unknown current → leave it alone.
        assert_eq!(
            resolve_engines_range("garbage", Some("22.0.0")),
            RangeResolution::Unresolvable
        );
        assert_eq!(
            resolve_engines_range(">=20", None),
            RangeResolution::Unresolvable
        );
        // Nothing in the supported window satisfies.
        assert_eq!(
            resolve_engines_range(">=99", Some("22.0.0")),
            RangeResolution::Unresolvable
        );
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
