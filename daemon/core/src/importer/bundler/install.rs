//! Package manager detection, registry/corepack preflight, dependency
//! installation (`install_phase`, `workspace_build_phase`,
//! `stop_if_folder_needs_setup`), and scratch toolchain installation.

use super::*;

// Wall-clock cap on repo dependency install (15 min), below the worker's
// 20-minute `BUILD_TIMEOUT_MS` so timeouts are classified cleanly with `install.log`.
pub(super) const INSTALL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15 * 60);

#[derive(Debug, Clone)]
pub struct ToolchainInfo {
    pub node_version: String,
    pub package_manager: PackageManager,
    /// Wrap the package-manager binary with `corepack <pm>` so `package.json#packageManager`
    /// pins route to the declared version. Cleared on an explicit `--package-manager` override.
    pub corepack: bool,
    /// Exact package-manager version for `corepack <pm>@<version>`, set from
    /// `install.packageManager`. `None` uses Corepack's default or the system binary.
    pub pinned_version: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageManager {
    Npm,
    Pnpm,
    Yarn,
    Bun,
}

impl PackageManager {
    pub fn binary(self) -> &'static str {
        match self {
            PackageManager::Npm => "npm",
            PackageManager::Pnpm => "pnpm",
            PackageManager::Yarn => "yarn",
            PackageManager::Bun => "bun",
        }
    }

    pub fn as_str(self) -> &'static str {
        self.binary()
    }

    /// Parse `"npm"` / `"pnpm"` / `"yarn"` / `"bun"` case-insensitively.
    pub fn from_str_opt(s: &str) -> Option<Self> {
        match s.trim().to_lowercase().as_str() {
            "npm" => Some(PackageManager::Npm),
            "pnpm" => Some(PackageManager::Pnpm),
            "yarn" => Some(PackageManager::Yarn),
            "bun" => Some(PackageManager::Bun),
            _ => None,
        }
    }
}

/// Install configuration passed into [`build_live_bundle`]. Mirrors
/// [`crate::live_source::init::InstallConfig`].
#[derive(Debug, Clone, Default)]
pub struct InstallOverrides {
    /// Path relative to the repo root (may include `../`) where install runs.
    /// `None` uses the repo root.
    pub install_cwd: Option<String>,
    /// Verbatim install command run via `sh -c` from `install_cwd`.
    pub install_command: Option<String>,
    /// `install.packageManager`. `None` falls back to `package.json#packageManager`
    /// (see [`declared_package_manager`]).
    pub package_manager: Option<PackageManager>,
    /// Skip the install step and build against existing `node_modules`.
    pub skip_install: bool,
    /// Run install lifecycle scripts (`postinstall`, etc.). Off by default.
    pub run_install_scripts: bool,
    /// Optional shell command run after install and before `vite build` from `install_cwd`.
    pub workspace_build_command: Option<String>,
    /// Scope -> registry URL (`default` / `*` sets the base registry).
    pub registry: std::collections::BTreeMap<String, String>,
    /// Version from `install.packageManager: <pm>@<version>`. pnpm and Yarn
    /// run through Corepack at this version; Bun must already be at it.
    pub package_manager_version: Option<String>,
    /// Top-level `env:` from the manifest, set on spawned build processes.
    pub env: std::collections::BTreeMap<String, String>,
    /// Top-level `node:` from the manifest (version manager and exact Node version).
    pub node: Option<crate::node_manager::NodeBlock>,
    /// Do not run any command that writes into the repo (no install, workspace
    /// build, or CSS-engine codegen). Missing `node_modules` fails with
    /// [`FOLDER_SETUP_NEEDED_TITLE`].
    pub leave_repo_unchanged: bool,
    /// True when the repo is a Statecraft-managed clone (`--statecraft-clone`).
    /// Finished installs are stamped with [`INSTALL_DONE_MARKER`] so partial
    /// installs are re-run. Never set for user-owned folders.
    pub statecraft_clone: bool,
}

/// Marker file in `node_modules` recording a finished install in a Statecraft clone.
pub const INSTALL_DONE_MARKER: &str = ".statecraft-install-done";

/// True when `install_cwd` has installed packages (and [`INSTALL_DONE_MARKER`]
/// in a Statecraft clone).
pub(super) fn packages_installed(install_cwd: &Path, install: &InstallOverrides) -> bool {
    has_node_modules(install_cwd)
        && (!install.statecraft_clone || install_cwd.join("node_modules").join(INSTALL_DONE_MARKER).is_file())
}

/// Stamp [`INSTALL_DONE_MARKER`] in a Statecraft clone; no-op otherwise.
pub(super) fn record_install_done(install_cwd: &Path, install: &InstallOverrides) {
    if !install.statecraft_clone {
        return;
    }
    let nm = install_cwd.join("node_modules");
    if nm.is_dir() {
        if let Err(e) = fs::write(nm.join(INSTALL_DONE_MARKER), b"") {
            tracing::warn!("[bundler] could not record the finished install in {}: {e}", nm.display());
        }
    }
}

/// Clear [`INSTALL_DONE_MARKER`] before an install in a Statecraft clone.
pub(super) fn clear_install_done(install_cwd: &Path, install: &InstallOverrides) {
    if install.statecraft_clone {
        let _ = fs::remove_file(install_cwd.join("node_modules").join(INSTALL_DONE_MARKER));
    }
}

/// Hint appended to a failed build that used pre-existing user-installed
/// packages, suggesting the install command in case an earlier install was partial.
pub(super) fn packages_not_installed_by_statecraft_hint(install_cwd: &Path, install: &InstallOverrides) -> Option<String> {
    if install.statecraft_clone || install.skip_install || !has_node_modules(install_cwd) {
        return None;
    }
    if !install.leave_repo_unchanged && install_will_run(install_cwd, install) {
        return None;
    }
    let cmd = install_command_for(install_cwd, install)?;
    let dir = install_cwd.display();
    Some(format!(
        "Statecraft did not install the packages in {dir}. If an earlier install there stopped before \
         it finished, run `{cmd}` in {dir}, then try again."
    ))
}

/// Extract a missing bare package name from build error text when no ancestor
/// `node_modules` contains it. Returns `None` for relative/absolute paths or
/// packages that are present on disk.
pub(super) fn package_missing_from_install(text: &str, install_cwd: &Path) -> Option<String> {
    const OPENERS: [(&str, char); 6] = [
        ("Cannot find package '", '\''),
        ("Cannot find module '", '\''),
        ("Could not resolve \"", '"'),
        ("Failed to resolve import \"", '"'),
        ("failed to resolve import \"", '"'),
        ("Can't resolve '", '\''),
    ];
    for (opener, close) in OPENERS {
        for (idx, _) in text.match_indices(opener) {
            let rest = &text[idx + opener.len()..];
            let Some(end) = rest.find(close) else { continue };
            let spec = &rest[..end];
            if spec.is_empty() || spec.starts_with('.') || spec.starts_with('/') || spec.contains(':') || spec.contains('\\') {
                continue;
            }
            let mut parts = spec.split('/');
            let first = parts.next().unwrap_or_default();
            let name = if first.starts_with('@') {
                match parts.next() {
                    Some(second) if !second.is_empty() => format!("{first}/{second}"),
                    _ => continue,
                }
            } else {
                first.to_string()
            };
            let installed = install_cwd
                .ancestors()
                .any(|dir| dir.join("node_modules").join(&name).exists());
            if !installed {
                return Some(name);
            }
        }
    }
    None
}

/// Append [`packages_not_installed_by_statecraft_hint`] and attach an install
/// setup command when the error names a package missing from `node_modules`.
pub(super) fn with_install_hint(mut err: ImportError, hint: Option<String>, install_cwd: &Path, install: &InstallOverrides) -> ImportError {
    let Some(hint) = hint else { return err };
    if [FOLDER_SETUP_NEEDED_TITLE, PACKAGE_MANAGER_MISSING_TITLE].contains(&err.title.as_str()) {
        return err;
    }
    let text = format!("{}\n{}", err.title, err.detail);
    let Some(missing) = package_missing_from_install(&text, install_cwd) else { return err };
    let hint = format!("The build could not find `{missing}`, and it is not in node_modules. {hint}");
    err.suggestion = Some(match err.suggestion.take() {
        Some(s) if !s.trim().is_empty() => format!("{s}\n\n{hint}"),
        _ => hint,
    });
    if err.command.is_none() && install.leave_repo_unchanged {
        err.command = crate::setup_command::install(install_cwd, install);
    }
    err
}

/// Error title for a build that needs setup in the user's folder. Matched by
/// the DS-import worker, so keep stable.
pub const FOLDER_SETUP_NEEDED_TITLE: &str = "Folder needs setting up";

/// Error title for a build whose package manager is not declared.
pub const PACKAGE_MANAGER_MISSING_TITLE: &str = "Package manager not set";

/// Remediation text shown when no package manager is declared.
pub const PACKAGE_MANAGER_MISSING_FIX: &str = "Add `install.packageManager: pnpm` (or npm, yarn, bun) to statecraft.yaml, \
     or set `packageManager` in package.json.";

/// Error returned when an install is required but no package manager is
/// declared (Statecraft does not infer from lockfiles or fall back to npm).
pub fn package_manager_missing_error(install_cwd: &Path) -> ImportError {
    ImportError {
        command: None,
        title: PACKAGE_MANAGER_MISSING_TITLE.to_string(),
        detail: format!(
            "Statecraft does not know which package manager {} uses. It does not guess from lockfiles.",
            install_cwd.display()
        ),
        suggestion: Some(PACKAGE_MANAGER_MISSING_FIX.to_string()),
        log_path: None,
    }
}

/// Declared package manager for `install_cwd`:
/// 1. `install.packageManager` in `statecraft.yaml`.
/// 2. `packageManager` in `<install_cwd>/package.json`.
///
/// Returns `(pm, manifest_version, from_package_json)`. Lockfiles are not read.
pub fn declared_package_manager(
    install_cwd: &Path,
    install: &InstallOverrides,
) -> Option<(PackageManager, Option<String>, bool)> {
    if let Some(pm) = install.package_manager {
        return Some((pm, install.package_manager_version.clone(), false));
    }
    read_package_manager_field(install_cwd).map(|pm| (pm, None, true))
}

/// Human-readable install command for `install_cwd` from `install.installCommand`,
/// `install.packageManager`, or `package.json#packageManager`.
///
/// pnpm/Yarn from `package.json` and Yarn with `yarnPath` in `.yarnrc.yml` use
/// `corepack <pm> install`; version-pinned non-Bun managers use `corepack <pm>@<v> install`.
pub fn install_command_for(install_cwd: &Path, install: &InstallOverrides) -> Option<String> {
    if let Some(cmd) = install.install_command.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
        return Some(cmd.to_string());
    }
    let (pm, version, from_package_json) = declared_package_manager(install_cwd, install)?;
    let corepack_pm = matches!(pm, PackageManager::Pnpm | PackageManager::Yarn);
    Some(match version {
        // npm with a version runs through Corepack too (`explicit_toolchain`).
        Some(v) if corepack_pm || pm == PackageManager::Npm => format!("corepack {}@{v} install", pm.binary()),
        _ if corepack_pm && from_package_json => format!("corepack {} install", pm.binary()),
        _ if pm == PackageManager::Yarn && yarn_path_declared(install_cwd) => "corepack yarn install".to_string(),
        _ => format!("{} install", pm.binary()),
    })
}

/// True if `.yarnrc.yml` in `install_cwd` or any ancestor up to `.git` sets `yarnPath:`.
pub(super) fn yarn_path_declared(install_cwd: &Path) -> bool {
    for dir in install_cwd.ancestors() {
        if let Ok(text) = fs::read_to_string(dir.join(".yarnrc.yml")) {
            if text.lines().any(|l| l.trim_start().starts_with("yarnPath:")) {
                return true;
            }
        }
        if dir.join(".git").exists() {
            break;
        }
    }
    false
}

/// True when [`install_phase`] would run an install (ignoring `leave_repo_unchanged`).
pub fn install_will_run(install_cwd: &Path, install: &InstallOverrides) -> bool {
    !install.skip_install
        && (install.install_command.is_some()
            || install.workspace_build_command.is_some()
            || !packages_installed(install_cwd, install))
}

pub(super) fn runs_through_corepack(command: &str) -> bool {
    command.split_whitespace().next() == Some("corepack")
}

/// Error for a missing `node_modules` in a `leave_repo_unchanged` build.
/// When the install command needs Corepack and `corepack_installed` is false,
/// lists `npm install -g corepack` first and offers only that setup command.
pub(super) fn folder_setup_error(install_cwd: &Path, install: &InstallOverrides, corepack_installed: bool) -> ImportError {
    let dir = install_cwd.display();
    let install_cmd = install_command_for(install_cwd, install);
    let corepack_missing = !corepack_installed && install_cmd.as_deref().is_some_and(runs_through_corepack);
    let detail = match install_cmd {
        Some(cmd) => {
            let mut steps = Vec::new();
            if corepack_missing {
                steps.push(crate::setup_command::COREPACK_INSTALL.to_string());
            }
            steps.push(cmd.clone());
            if let Some(ws) = install.workspace_build_command.as_deref() {
                steps.push(ws.to_string());
            }
            let list = steps.iter().map(|s| format!("  {s}")).collect::<Vec<_>>().join("\n");
            let what = if steps.len() == 1 { "this command" } else { "these commands, in order" };
            let corepack_note = if corepack_missing {
                format!(
                    " `{cmd}` needs Corepack, and Corepack is not installed for the Node this build uses."
                )
            } else {
                String::new()
            };
            format!(
                "The packages in {dir} are not installed, and Statecraft does not install them without asking.{corepack_note} \
                 Run {what} in {dir}, then try again:\n\n{list}"
            )
        }
        None => format!(
            "The packages in {dir} are not installed, and Statecraft does not install them without asking. \
             Statecraft does not know which package manager {dir} uses. {PACKAGE_MANAGER_MISSING_FIX} \
             Then install the packages in {dir} and try again."
        ),
    };
    // Offer a single setup command: `npm install -g corepack` when Corepack is
    // missing for a Corepack-routed manager, otherwise the install command.
    let command = if corepack_missing {
        declared_package_manager(install_cwd, install)
            .filter(|(pm, version, _)| *pm != PackageManager::Npm || version.is_some())
            .map(|(pm, _, _)| crate::setup_command::corepack(install_cwd, pm.binary()))
    } else {
        crate::setup_command::install(install_cwd, install)
    };
    ImportError {
        title: FOLDER_SETUP_NEEDED_TITLE.to_string(),
        detail,
        suggestion: None,
        log_path: None,
        command,
    }
}

/// [`folder_setup_error`] after checking Corepack availability under the build's Node.
pub(super) async fn folder_setup_error_checked(install_cwd: &Path, install: &InstallOverrides) -> ImportError {
    let needs_corepack = install_command_for(install_cwd, install).as_deref().is_some_and(runs_through_corepack);
    let corepack_installed = !needs_corepack || crate::node_manager::corepack_available_for(install_cwd).await;
    folder_setup_error(install_cwd, install, corepack_installed)
}

/// Build [`ToolchainInfo`] for an explicit `install.packageManager`.
/// Version-pinned pnpm/Yarn/npm run via `corepack <pm>@<version>`; Bun must
/// already match the requested version on PATH.
pub(in crate::importer) fn explicit_toolchain(
    pm: PackageManager,
    version: Option<&str>,
) -> Result<ToolchainInfo, ImportError> {
    let node_version = probe_node_version()?;
    let Some(version) = version else {
        return Ok(ToolchainInfo { node_version, package_manager: pm, corepack: false, pinned_version: None });
    };
    if pm == PackageManager::Bun {
        let found = std::process::Command::new("bun")
            .arg("--version")
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
        if found.as_deref() != Some(version) {
            return Err(ImportError {
                command: None,
                title: "Wrong Bun version".into(),
                detail: format!(
                    "`install.packageManager` asks for bun@{version}, but the installed Bun is {}.",
                    found.as_deref().unwrap_or("not found")
                ),
                suggestion: Some(format!(
                    "Install Bun {version} on this machine, or change `install.packageManager` in statecraft.yaml."
                )),
                log_path: None,
            });
        }
        return Ok(ToolchainInfo { node_version, package_manager: pm, corepack: false, pinned_version: None });
    }
    Ok(ToolchainInfo { node_version, package_manager: pm, corepack: true, pinned_version: Some(version.to_string()) })
}

/// Normalise an `install.registry` key to `@scope`, or `None` for `default`/`*`.
pub(super) fn registry_scope(key: &str) -> Option<String> {
    if key == "default" || key == "*" {
        None
    } else if key.starts_with('@') {
        Some(key.to_string())
    } else {
        Some(format!("@{key}"))
    }
}

/// Render `install.registry` as package-manager CLI flags.
///
/// - npm/pnpm: `--registry=` and `--@scope:registry=` (pnpm uses `--config.` so
///   CLI flags override a project `.npmrc`).
/// - Bun: base `--registry=` only (scoped registries require `bunfig.toml`).
/// - Yarn: empty; handled via [`registry_env`].
pub fn registry_flags(
    registry: &std::collections::BTreeMap<String, String>,
    pm: PackageManager,
) -> Vec<String> {
    if pm == PackageManager::Yarn {
        return Vec::new();
    }
    let mut out = Vec::new();
    for (key, url) in registry {
        let prefix = if pm == PackageManager::Pnpm { "--config." } else { "--" };
        match registry_scope(key) {
            None => out.push(format!("{prefix}registry={url}")),
            Some(scope) => {
                if pm == PackageManager::Bun {
                    continue;
                }
                out.push(format!("{prefix}{scope}:registry={url}"));
            }
        }
    }
    out
}

/// Render `install.registry` as environment variables (Yarn only).
///
/// Sets both `YARN_NPM_REGISTRY_SERVER` (Berry, which rejects `--registry`)
/// and `npm_config_registry` (Yarn Classic). Base registry only; scoped
/// registries require `.yarnrc.yml`.
pub fn registry_env(
    registry: &std::collections::BTreeMap<String, String>,
    pm: PackageManager,
) -> Vec<(String, String)> {
    if pm != PackageManager::Yarn {
        return Vec::new();
    }
    match registry
        .get("default")
        .or_else(|| registry.get("*"))
    {
        Some(url) => vec![
            ("YARN_NPM_REGISTRY_SERVER".to_string(), url.clone()),
            ("npm_config_registry".to_string(), url.clone()),
        ],
        None => Vec::new(),
    }
}

/// Warn on `install.registry` scope entries ignored by Yarn or Bun.
pub fn registry_support_warnings(
    registry: &std::collections::BTreeMap<String, String>,
    pm: PackageManager,
) -> Vec<BuildWarning> {
    let mut out = Vec::new();
    if !matches!(pm, PackageManager::Yarn | PackageManager::Bun) {
        return out;
    }
    let scopes: Vec<String> = registry
        .keys()
        .filter_map(|k| registry_scope(k))
        .collect();
    if !scopes.is_empty() {
        let (file, block) = match pm {
            PackageManager::Yarn => (".yarnrc.yml", "`npmScopes:`"),
            _ => ("bunfig.toml", "`[install.scopes]`"),
        };
        out.push(BuildWarning::new(
            "registry_scope_unsupported",
            format!(
                "`install.registry` names {} scope(s) ({}) that {} cannot be given on the \
                 command line, so the install resolved them from its default registry. {}'s \
                 scoped-registry setting lives in {block} in `{file}`, a file in your repo — \
                 Statecraft does not write there. Commit it yourself, or set \
                 `install.packageManager: npm` (or `pnpm`), which do take the flag.",
                scopes.len(),
                scopes.join(", "),
                pm.binary(),
                pm.binary(),
            ),
        ));
    }
    out
}

/// Resolve [`ToolchainInfo`] from [`declared_package_manager`], failing with
/// [`package_manager_missing_error`] if undeclared.
pub fn resolve_toolchain(install_cwd: &Path, install: &InstallOverrides) -> Result<ToolchainInfo, ImportError> {
    match declared_package_manager(install_cwd, install) {
        Some((pm, version, false)) => explicit_toolchain(pm, version.as_deref()),
        Some((pm, _, true)) => {
            let node_version = probe_node_version()?;
            tracing::info!(
                "[bundler] package manager `{}` from the packageManager field in {}",
                pm.binary(),
                install_cwd.join("package.json").display(),
            );
            Ok(ToolchainInfo {
                node_version,
                package_manager: pm,
                corepack: corepack_available(),
                pinned_version: None,
            })
        }
        None => Err(package_manager_missing_error(install_cwd)),
    }
}

/// Probe `node --version` so a missing Node is reported before install or build.
pub fn probe_node_version() -> Result<String, ImportError> {
    let mut cmd = std::process::Command::new("node");
    crate::process_registry::configure_no_window_std(&mut cmd);
    match cmd.arg("--version").output() {
        Ok(out) if out.status.success() => {
            Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
        }
        // Distinguish non-`NotFound` spawn failures (e.g. `EMFILE` under
        // launchd's 256 fd limit; see `crate::fd_limit`) from a missing binary.
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(ImportError {
            command: None,
            title: "Couldn't run `node`".to_string(),
            detail: format!(
                "`node --version` could not be started: {err}. This is not a missing Node — \
                 the binary was found and the operating system refused to run it."
            ),
            suggestion: Some(
                "If this says \"Too many open files\", the daemon is out of file descriptors: \
                 relaunch it, and check that the open-file limit was raised at start-up."
                    .to_string(),
            ),
            log_path: None,
        }),
        _ => Err(ImportError {
            command: None,
            title: "Node.js not found".to_string(),
            detail: "`node --version` failed. The importer spawns a local Vite build against your project's node_modules.".to_string(),
            suggestion: Some(
                "Install Node 18 or later (https://nodejs.org) and re-run the import.".to_string(),
            ),
            log_path: None,
        }),
    }
}

/// Read the `packageManager` field from `<install_cwd>/package.json`.
/// The version part is ignored here because Corepack reads it directly.
pub(crate) fn read_package_manager_field(install_cwd: &Path) -> Option<PackageManager> {
    let pkg_json_path = install_cwd.join("package.json");
    let content = fs::read_to_string(&pkg_json_path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&content).ok()?;
    let raw = value.get("packageManager")?.as_str()?;
    // Strip optional `+sha512-...` Corepack integrity suffix.
    let spec = raw.split('+').next().unwrap_or(raw);
    let (name, _version) = spec.split_once('@')?;
    PackageManager::from_str_opt(name.trim())
}

/// Probe `corepack --version` on the daemon's PATH.
pub(super) fn corepack_available() -> bool {
    std::process::Command::new("corepack")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Probe system `pnpm --version` on PATH. Used by [`run_repo_pnpm_fallback_install`]
/// because Corepack's bundled pnpm ignores `COREPACK_ENABLE_STRICT=0` on
/// npm-pinned repos, whereas system pnpm honours it.
pub(super) fn system_pnpm_available() -> bool {
    std::process::Command::new("pnpm")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Error title for a build that needs Corepack when it is not installed.
pub const COREPACK_MISSING_TITLE: &str = "Corepack is not installed";

/// Error for a Corepack-routed package manager when Corepack is missing.
pub fn corepack_missing_error(install_cwd: &Path, pm: PackageManager) -> ImportError {
    let bin = pm.binary();
    ImportError {
        title: COREPACK_MISSING_TITLE.to_string(),
        detail: format!(
            "{} uses {bin}. Statecraft runs {bin} through Corepack, and Corepack is not installed \
             for the Node this build uses. Statecraft does not install it without asking.",
            install_cwd.display(),
        ),
        suggestion: Some(format!(
            "Run `{}`, then build again.",
            crate::setup_command::COREPACK_INSTALL
        )),
        log_path: None,
        command: Some(crate::setup_command::corepack(install_cwd, bin)),
    }
}

/// Verify the resolved package manager can run under the build's Node, routing
/// through Corepack if the bare binary is absent. Fails with [`corepack_missing_error`]
/// if Corepack is also missing (e.g. Node 26 without Corepack).
pub(super) async fn preflight_package_manager(
    toolchain: &mut ToolchainInfo,
    install_cwd: &Path,
) -> Result<(), ImportError> {
    let pm = toolchain.package_manager;
    // npm ships with Node unless pinned to a specific version via Corepack.
    if pm == PackageManager::Npm && !toolchain.corepack {
        return Ok(());
    }
    if !toolchain.corepack {
        if binary_runs(pm.binary(), install_cwd).await {
            return Ok(());
        }
        tracing::info!(
            "[bundler] `{}` not runnable for {}; routing the install through corepack",
            pm.binary(),
            install_cwd.display(),
        );
    }
    if !crate::node_manager::corepack_available_for(install_cwd).await {
        return Err(corepack_missing_error(install_cwd, pm));
    }
    toolchain.corepack = true;
    Ok(())
}

/// True when `<bin> --version` exits 0 under the Node selected by
/// [`node_manager::build_command`] for `install_cwd`.
pub(super) async fn binary_runs(bin: &str, install_cwd: &Path) -> bool {
    let mut cmd = crate::node_manager::build_command(bin, install_cwd);
    cmd.arg("--version")
        .current_dir(install_cwd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    cmd.status().await.map(|s| s.success()).unwrap_or(false)
}

pub(super) fn has_node_modules(repo_root: &Path) -> bool {
    let nm = repo_root.join("node_modules");
    if !nm.is_dir() {
        return false;
    }
    // Check finished-install lockfile markers (`.package-lock.json` for npm,
    // `.modules.yaml` for pnpm); fall back to any non-dot entry so an empty
    // dir or an aborted pnpm install leaving only `.pnpm/` does not count.
    let has_lock = nm.join(".package-lock.json").exists() || nm.join(".modules.yaml").exists();
    if !has_lock {
        let Ok(mut entries) = fs::read_dir(&nm) else {
            return false;
        };
        return entries.any(|e| {
            e.as_ref()
                .ok()
                .and_then(|e| e.file_name().into_string().ok())
                .map(|n| !n.starts_with('.'))
                .unwrap_or(false)
        });
    }
    true
}

/// Process-global mutex serialising scratch-toolchain `npm install` calls.
/// Concurrent installs share `~/.npm` where npm's cache locking can fail with
/// spurious `ETARGET` errors. User-repo installs in `install_deps` are not
/// serialised (pnpm/Yarn Berry handle concurrency via content-addressed stores).
pub(super) fn scratch_install_mutex() -> &'static Mutex<()> {
    static MUTEX: OnceLock<Mutex<()>> = OnceLock::new();
    MUTEX.get_or_init(|| Mutex::new(()))
}

/// Directory holding shared build toolchains (`~/.statecraft/build-toolchains/<key>/`).
pub(crate) fn shared_toolchain_root() -> Result<PathBuf, ImportError> {
    crate::auth::state_dir()
        .map(|d| d.join("build-toolchains"))
        .map_err(|e| ImportError::plain("Couldn't find Statecraft's data folder", format!("{e:#}")))
}

/// npm binary used to install Statecraft's own build tools (Vite, plugins,
/// `build.extraPackages`): bundled desktop npm if present, else `npm` on PATH.
pub(crate) fn statecraft_npm() -> PathBuf {
    #[cfg(windows)]
    let name = "npm.cmd";
    #[cfg(not(windows))]
    let name = "npm";
    match crate::local_stack::bundled_node_bin_dir() {
        Some(bin) if bin.join(name).is_file() => bin.join(name),
        _ => PathBuf::from(name),
    }
}

/// Bundled desktop Corepack binary, if present.
pub(super) fn statecraft_corepack() -> Option<PathBuf> {
    #[cfg(windows)]
    let name = "corepack.cmd";
    #[cfg(not(windows))]
    let name = "corepack";
    crate::local_stack::bundled_node_bin_dir()
        .map(|bin| bin.join(name))
        .filter(|p| p.is_file())
}

/// Where build tools for a scratch directory are installed.
#[derive(Debug, Clone, Copy)]
pub(crate) enum ToolchainHome<'a> {
    /// Inside `scratch/node_modules` (used for Statecraft-managed clones).
    InScratch,
    /// Shared directory under this root, symlinked into `scratch/node_modules`
    /// (used for user-owned folders).
    Shared(&'a Path),
}

/// First 16 hex chars of SHA-256 of `package_json` for shared toolchain caching.
pub(super) fn toolchain_key(package_json: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(package_json.as_bytes());
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// Age after which unused shared toolchains are pruned.
pub(super) const SHARED_TOOLCHAIN_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(30 * 24 * 60 * 60);
/// Age after which abandoned `.installing-*` staging folders are pruned.
pub(super) const SHARED_TOOLCHAIN_STAGING_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// Install Vite, the framework plugin, and `build.extraPackages` for `scratch`
/// using [`statecraft_npm`] (avoiding workspace pnpm/yarn linking). With
/// [`ToolchainHome::Shared`], installs into Statecraft's data dir and symlinks
/// `scratch/node_modules`.
pub(super) async fn ensure_scratch_toolchain(
    scratch: &Path,
    extra_packages: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
    home: ToolchainHome<'_>,
) -> Result<(), ImportError> {
    match home {
        ToolchainHome::InScratch => {
            if toolchain_matches_marker(scratch) {
                return Ok(());
            }
            let _guard = scratch_install_mutex().lock().await;
            if toolchain_matches_marker(scratch) {
                return Ok(());
            }
            install_toolchain_in(scratch, extra_packages, registry).await
        }
        ToolchainHome::Shared(root) => ensure_shared_toolchain(scratch, root, extra_packages, registry).await,
    }
}

/// Install `scratch/package.json` into `root/<key>/` atomically via a staging
/// directory and symlink `scratch/node_modules` to it.
pub(super) async fn ensure_shared_toolchain(
    scratch: &Path,
    root: &Path,
    extra_packages: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    let io_error = |what: &str, e: std::io::Error| ImportError::plain(what.to_string(), e.to_string());
    let pkg = fs::read_to_string(scratch.join("package.json"))
        .map_err(|e| io_error("Couldn't read the scratch package.json", e))?;
    let dir = root.join(toolchain_key(&pkg));
    if !toolchain_matches_marker(&dir) {
        let _guard = scratch_install_mutex().lock().await;
        if !toolchain_matches_marker(&dir) {
            fs::create_dir_all(root).map_err(|e| io_error("Couldn't create Statecraft's build tools folder", e))?;
            let staging = root.join(format!(".installing-{}", uuid::Uuid::new_v4().simple()));
            fs::create_dir_all(&staging).map_err(|e| io_error("Couldn't create Statecraft's build tools folder", e))?;
            fs::write(staging.join("package.json"), &pkg)
                .map_err(|e| io_error("Couldn't write the build tools package.json", e))?;
            install_toolchain_in(&staging, extra_packages, registry).await?;
            if toolchain_matches_marker(&dir) {
                let _ = fs::remove_dir_all(&staging);
            } else {
                let _ = fs::remove_dir_all(&dir);
                fs::rename(&staging, &dir).map_err(|e| io_error("Couldn't move the build tools into place", e))?;
            }
        }
    }
    let _ = fs::write(dir.join(".last-used"), b"");
    prune_shared_toolchains(root, &dir);
    link_scratch_toolchain(scratch, &dir.join("node_modules"))
}

/// Symlink `scratch/node_modules` to `target`, removing any previous directory or link.
pub(super) fn link_scratch_toolchain(scratch: &Path, target: &Path) -> Result<(), ImportError> {
    let link = scratch.join("node_modules");
    let failed = |e: std::io::Error| {
        ImportError::plain(
            "Couldn't link the build tools into the scratch",
            format!("{} -> {}: {e}", link.display(), target.display()),
        )
    };
    match fs::symlink_metadata(&link) {
        Ok(meta) if meta.file_type().is_symlink() => {
            if fs::read_link(&link).ok().as_deref() == Some(target) {
                return Ok(());
            }
            fs::remove_file(&link).map_err(failed)?;
        }
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(&link).map_err(failed)?,
        Ok(_) => fs::remove_file(&link).map_err(failed)?,
        Err(_) => {}
    }
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(target, &link);
    #[cfg(windows)]
    let made = junction::create(target, &link);
    made.map_err(failed)
}

/// Prune stale shared toolchains and abandoned staging directories, skipping `keep`.
pub(super) fn prune_shared_toolchains(root: &Path, keep: &Path) {
    let Ok(entries) = fs::read_dir(root) else { return };
    let older_than = |path: &Path, age: std::time::Duration| {
        fs::metadata(path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|elapsed| elapsed > age)
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path == keep {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let stale = if name.starts_with(".installing-") {
            older_than(&path, SHARED_TOOLCHAIN_STAGING_MAX_AGE)
        } else {
            let used = path.join(".last-used");
            if used.exists() {
                older_than(&used, SHARED_TOOLCHAIN_MAX_AGE)
            } else {
                older_than(&path, SHARED_TOOLCHAIN_MAX_AGE)
            }
        };
        if stale {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

/// Install the toolchain from `scratch/package.json` into `scratch/node_modules`,
/// retrying known npm failures (`ENOTEMPTY`, arborist `Invalid Version`, `ETARGET`),
/// and write the cache marker on success.
pub(super) async fn install_toolchain_in(
    scratch: &Path,
    extra_packages: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    let output = run_scratch_npm_install(scratch, registry, false).await?;
    if !output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        // Retry once on `ENOTEMPTY` rmdir after wiping `node_modules` and lockfile.
        if is_enotempty_rmdir(&stderr) {
            tracing::info!(
                "[scratch:{}] npm install hit ENOTEMPTY rmdir; wiping node_modules + lockfile and retrying once",
                scratch.display()
            );
            let _ = fs::remove_dir_all(scratch.join("node_modules"));
            let _ = fs::remove_file(scratch.join("package-lock.json"));
            let retry = run_scratch_npm_install(scratch, registry, false).await?;
            if retry.status.success() {
                let _ = write_toolchain_marker(scratch);
                return Ok(());
            }
            let retry_stdout = String::from_utf8_lossy(&retry.stdout).into_owned();
            let retry_stderr = String::from_utf8_lossy(&retry.stderr).into_owned();
            return Err(toolchain_install_error(
                scratch,
                retry.status.code(),
                &retry_stdout,
                &retry_stderr,
                ScratchRetryContext::AfterEnotempty,
                extra_packages,
            ));
        }
        // Retry once with pnpm when npm hits its rollup-native `Invalid Version` arborist bug.
        if is_npm_arborist_invalid_version(&stderr) {
            tracing::info!(
                "[scratch:{}] npm install hit the rollup-native Invalid Version bug; wiping node_modules + lockfiles and retrying once with pnpm",
                scratch.display()
            );
            let _ = fs::remove_dir_all(scratch.join("node_modules"));
            let _ = fs::remove_file(scratch.join("package-lock.json"));
            let _ = fs::remove_file(scratch.join("pnpm-lock.yaml"));
            let retry = run_scratch_pnpm_install(scratch, registry).await?;
            if retry.status.success() {
                let _ = write_toolchain_marker(scratch);
                return Ok(());
            }
            let retry_stdout = String::from_utf8_lossy(&retry.stdout).into_owned();
            let retry_stderr = String::from_utf8_lossy(&retry.stderr).into_owned();
            return Err(toolchain_install_error(
                scratch,
                retry.status.code(),
                &retry_stdout,
                &retry_stderr,
                ScratchRetryContext::AfterNpmBugPnpm,
                extra_packages,
            ));
        }
        // Retry once with `--prefer-online` on ETARGET (stale/propagating packument cache).
        if is_etarget(&stderr) {
            tracing::info!(
                "[scratch:{}] npm install hit ETARGET (stale/propagating packument); wiping lockfile and retrying once with --prefer-online",
                scratch.display()
            );
            let _ = fs::remove_file(scratch.join("package-lock.json"));
            let retry = run_scratch_npm_install(scratch, registry, true).await?;
            if retry.status.success() {
                let _ = write_toolchain_marker(scratch);
                return Ok(());
            }
            let retry_stdout = String::from_utf8_lossy(&retry.stdout).into_owned();
            let retry_stderr = String::from_utf8_lossy(&retry.stderr).into_owned();
            return Err(toolchain_install_error(
                scratch,
                retry.status.code(),
                &retry_stdout,
                &retry_stderr,
                ScratchRetryContext::AfterEtarget,
                extra_packages,
            ));
        }
        return Err(toolchain_install_error(
            scratch,
            output.status.code(),
            &stdout,
            &stderr,
            ScratchRetryContext::None,
            extra_packages,
        ));
    }
    let _ = write_toolchain_marker(scratch);
    Ok(())
}

/// Verify that the engine's `host_peer_deps` exist in `<install_cwd>/node_modules/`
/// before `vite build`. No-op when `host_peer_deps` is empty.
pub(super) fn verify_host_peer_deps(
    install_cwd: &Path,
    css_engine: Option<&crate::importer::css_engines::CssEngineSpec>,
) -> Result<(), ImportError> {
    let Some(engine) = css_engine else {
        return Ok(());
    };
    if engine.host_peer_deps.is_empty() {
        return Ok(());
    }
    let node_modules = install_cwd.join("node_modules");
    let mut missing: Vec<&'static str> = Vec::new();
    for &pkg in engine.host_peer_deps {
        // Check `package.json` rather than directory existence (partial installs leave empty dirs).
        if !node_modules.join(pkg).join("package.json").exists() {
            missing.push(pkg);
        }
    }
    if missing.is_empty() {
        return Ok(());
    }
    let missing_list = missing
        .iter()
        .map(|p| format!("  • {p}"))
        .collect::<Vec<_>>()
        .join("\n");
    Err(ImportError {
        command: None,
        title: format!(
            "Your demo's install is missing {} peer{} for `--css-engine {}`",
            missing.len(),
            if missing.len() == 1 { "" } else { "s" },
            engine.id,
        ),
        detail: format!(
            "These packages must live in `{}/node_modules/` for the `{}` \
             build pipeline to work (the engine's plugin resolves them \
             relative to your repo, not Statecraft's scratch toolchain), \
             but they aren't there:\n\n{missing_list}\n\nThis usually \
             means your repo's `npm install` failed partway, or your \
             `package.json` doesn't declare every peer the engine needs.",
            install_cwd.display(),
            engine.id,
        ),
        suggestion: Some(format!(
            "Add the missing package{} to your repo's `package.json` (if \
             they aren't already there) and run `npm install` in `{}` \
             until it exits cleanly. Then re-trigger the Statecraft build. \
             If install keeps failing, check the install log for the real \
             error (Node/npm version mismatches, network blips, or \
             optional-dep edge cases are the usual culprits).",
            if missing.len() == 1 { "" } else { "s" },
            install_cwd.display(),
        )),
        log_path: None,
    })
}

/// Run `npm install` for the scratch toolchain.
pub(super) async fn run_scratch_npm_install(
    scratch: &Path,
    registry: Option<&Arc<BuildProcessRegistry>>,
    prefer_online: bool,
) -> Result<std::process::Output, ImportError> {
    let cache_pref = if prefer_online {
        "--prefer-online"
    } else {
        "--prefer-offline"
    };
    let mut cmd = Command::new(statecraft_npm());
    cmd.args([
        "install",
        cache_pref,
        "--no-audit",
        "--no-fund",
        "--ignore-scripts",
    ])
    .current_dir(scratch);
    output_grouped(cmd, registry).await.map_err(|e| {
        ImportError::plain(
            "Couldn't spawn `npm install` for the build toolchain",
            format!("{e}"),
        )
    })
}

/// Run `pnpm install` for the scratch toolchain as recovery when npm hits
/// [`is_npm_arborist_invalid_version`].
pub(super) async fn run_scratch_pnpm_install(
    scratch: &Path,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<std::process::Output, ImportError> {
    let mut cmd = if let Some(corepack) = statecraft_corepack() {
        let mut c = Command::new(corepack);
        c.arg("pnpm");
        c
    } else if corepack_available() {
        let mut c = Command::new(if cfg!(windows) { "corepack.cmd" } else { "corepack" });
        c.arg("pnpm");
        c
    } else {
        Command::new(if cfg!(windows) { "pnpm.cmd" } else { "pnpm" })
    };
    cmd.args(["install", "--prefer-offline", "--ignore-scripts"])
        .current_dir(scratch)
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    output_grouped(cmd, registry).await.map_err(|e| {
        ImportError::plain(
            "Couldn't spawn `pnpm install` for the build toolchain",
            format!("{e}"),
        )
    })
}

/// Retry the repo install with pnpm after npm hits [`is_npm11_ruleset_bug`].
/// Prefers system `pnpm` over `corepack pnpm` because Corepack's bundled pnpm
/// ignores `COREPACK_ENABLE_STRICT=0` on npm-pinned repos.
pub(super) async fn run_repo_pnpm_fallback_install(
    install_cwd: &Path,
    run_install_scripts: bool,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<std::process::Output, ImportError> {
    let mut cmd = if system_pnpm_available() {
        crate::node_manager::build_command("pnpm", install_cwd)
    } else {
        let mut c = crate::node_manager::build_command("corepack", install_cwd);
        c.arg("pnpm");
        c
    };
    cmd.current_dir(install_cwd)
        .args(["install", "--prefer-offline"])
        .env("COREPACK_ENABLE_STRICT", "0")
        .env("COREPACK_ENABLE_PROJECT_SPEC", "0")
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    if !run_install_scripts {
        cmd.arg("--ignore-scripts");
    }
    output_grouped(cmd, registry).await.map_err(|e| {
        ImportError::plain(
            "Couldn't spawn the pnpm fallback install",
            format!("{e}"),
        )
    })
}

/// Auto-recovery already attempted before [`toolchain_install_error`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ScratchRetryContext {
    None,
    AfterEnotempty,
    AfterNpmBugPnpm,
    AfterEtarget,
}

/// Build the user-facing [`ImportError`] for a failed scratch-toolchain install.
pub(super) fn toolchain_install_error(
    scratch: &Path,
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
    retry_context: ScratchRetryContext,
    extra_packages: &std::collections::BTreeMap<String, String>,
) -> ImportError {
    let head_source = if !stderr.trim().is_empty() {
        stderr
    } else {
        stdout
    };
    let head: String = head_source.lines().take(8).collect::<Vec<_>>().join("\n");
    let log_path =
        write_install_log(scratch, scratch, "npm install (scratch toolchain)", stdout, stderr, "");

    if is_npm_arborist_invalid_version(stderr) || retry_context == ScratchRetryContext::AfterNpmBugPnpm {
        let mut suggestion = String::from(
            "This is the known npm rollup-native `Invalid Version` bug (npm 11 / \
             Node 22+ arborist mis-resolving rollup's platform-specific optional \
             native packages) — hit while installing Statecraft's OWN Vite \
             toolchain, NOT your repo's dependencies. It is a Statecraft-side \
             toolchain issue: it cannot be fixed by editing your `statecraft.yaml` \
             (`install.packageManager` controls only your repo's install, not the \
             scratch toolchain). Retrying with the same config will fail \
             identically.",
        );
        if retry_context == ScratchRetryContext::AfterNpmBugPnpm {
            suggestion.push_str(
                "\n\nNote: the daemon already auto-retried this scratch install \
                 with pnpm (via Corepack) and it ALSO failed — so the recovery \
                 path is exhausted. Report this build log to Statecraft.",
            );
        } else {
            suggestion.push_str(
                "\n\nThe daemon normally auto-recovers this by retrying the scratch \
                 install with pnpm; if you're seeing this, that recovery didn't run \
                 or didn't apply. Report this build log to Statecraft.",
            );
        }
        return ImportError {
            command: None,
            title: "Build toolchain install hit npm's rollup-native bug".to_string(),
            detail: format!(
                "scratch-toolchain install exited {:?}\n\n{}",
                exit_code,
                head.trim_end(),
            ),
            suggestion: Some(suggestion),
            log_path,
        };
    }

    if is_etarget(stderr) || retry_context == ScratchRetryContext::AfterEtarget {
        let suggestion = String::from(
            "npm couldn't find a pinned version on the registry (ETARGET / \"No \
             matching version found\") while installing Statecraft's OWN Vite \
             toolchain. This is usually TRANSIENT: a just-published package whose \
             metadata is still propagating through the registry / npm's cache. The \
             daemon already auto-retried once with refreshed metadata \
             (`--prefer-online`); if it still failed, either the registry is mid- \
             propagation — wait a few minutes and re-run, the same config WILL \
             succeed once it settles — or, if you set an explicit `--vue-version` / \
             `vueVersion:`, double-check it's a real published version (the default \
             is always valid). This is not a `statecraft.yaml` build-config problem.",
        );
        return ImportError {
            command: None,
            title: "Build toolchain install hit a transient registry error".to_string(),
            detail: format!(
                "scratch-toolchain install exited {:?} (npm ETARGET)\n\n{}",
                exit_code,
                head.trim_end(),
            ),
            suggestion: Some(suggestion),
            log_path,
        };
    }

    // ERESOLVE with `extraPackages` gets a distinct title so `bundlerRunner.ts`
    // treats it as manifest-fixable.
    if is_eresolve(stderr) && !extra_packages.is_empty() {
        let declared = extra_packages
            .iter()
            .map(|(name, range)| format!("`{name}: \"{range}\"`"))
            .collect::<Vec<_>>()
            .join(", ");
        return ImportError {
            command: None,
            title: "Build toolchain install hit a dependency conflict with your `extraPackages`"
                .to_string(),
            detail: format!(
                "scratch-toolchain install exited {:?} (npm ERESOLVE)\n\n{}",
                exit_code,
                head.trim_end(),
            ),
            suggestion: Some(format!(
                "npm couldn't reconcile peer dependencies while installing the build \
                 scratch. Your `build.extraPackages` entries ({declared}) are installed \
                 into that scratch alongside Statecraft's own Vite toolchain, so they \
                 are the likeliest cause — the conflict named in the stderr above will \
                 usually be one of them against our Vite. THIS IS FIXABLE FROM YOUR \
                 MANIFEST: widen or correct the offending range, or remove the entry \
                 if the package was only needed transitively. Re-running with the same \
                 config will fail identically."
            )),
            log_path,
        };
    }

    let mut suggestion = if extra_packages.is_empty() {
        String::from(
            "The bundler couldn't install its OWN Vite toolchain into the build scratch \
             dir — this is Statecraft's own toolchain (the scratch `package.json` is \
             all plain semver pins, install hardcoded to npm), NOT your repo's \
             dependencies. No `statecraft.yaml` change can fix it \
             (`install.packageManager` governs only the repo install), and re-running \
             with the same config will fail identically — genuine network blips here \
             are rare, so retrying just burns attempts. The stderr above usually \
             pinpoints the real cause; report this build log to Statecraft."
        )
    } else {
        String::from(
            "The bundler couldn't install the build scratch — Statecraft's own Vite \
             toolchain PLUS your `build.extraPackages` entries, which are merged into \
             the same `package.json`. This is NOT your repo's own dependency install \
             (`install.packageManager` governs only that one). Check the stderr above: \
             if it names one of your `extraPackages`, correct or remove that entry, \
             which is a manifest change and will change the outcome. If it names only \
             packages you did not declare, the failure is Statecraft's — re-running \
             with the same config will fail identically, so report this build log \
             rather than retrying."
        )
    };
    if retry_context == ScratchRetryContext::AfterEnotempty {
        suggestion.push_str(
            "\n\nNote: the daemon already auto-wiped the scratch `node_modules` + \
             `package-lock.json` after the first attempt's ENOTEMPTY error and \
             retried — this is the second failure, not the first."
        );
    }
    ImportError {
        command: None,
        title: "Build toolchain install failed".to_string(),
        detail: format!(
            "`npm install` in the scratch dir exited {:?}\n\n{}",
            exit_code,
            head.trim_end(),
        ),
        suggestion: Some(suggestion),
        log_path,
    }
}

/// True when stderr indicates an `ENOTEMPTY` rmdir error (`rmdir` or `errno -66`).
pub(super) fn is_enotempty_rmdir(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("enotempty") && (lower.contains("rmdir") || lower.contains("errno -66"))
}

/// True when stderr is an npm `ETARGET` ("No matching version found").
pub(super) fn is_etarget(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("etarget") || lower.contains("no matching version found")
}

/// True when stderr is an npm `ERESOLVE` peer-dependency conflict.
pub(super) fn is_eresolve(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("eresolve") || lower.contains("could not resolve dependency")
}

/// True when stderr matches npm's rollup-native arborist `Invalid Version` bug
/// (Node 22+ / npm 11). Excludes pnpm `catalog:` errors and matches either an
/// arborist/rollup token or a bare `invalid version:` with an empty remainder.
pub(super) fn is_npm_arborist_invalid_version(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    if !lower.contains("invalid version") {
        return false;
    }
    if lower.contains("catalog:") {
        return false;
    }
    if lower.contains("@rollup/rollup-")
        || lower.contains("arborist")
        || lower.contains("idealtree")
        || lower.contains("reify")
    {
        return true;
    }
    lower
        .lines()
        .filter_map(|line| line.split_once("invalid version:"))
        .any(|(_, rest)| rest.trim().is_empty())
}

/// True when stderr matches npm 11's `ruleset`-undefined arborist crash on
/// lockfile-less repos. Shared by the retry gate and [`classify_install_error`].
pub(super) fn is_npm11_ruleset_bug(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("cannot read properties of undefined") && lower.contains("ruleset")
}

/// True when `scratch/node_modules/.bin/vite` exists and `package.json` matches
/// the `.toolchain-pkg-json.cache` marker from the last successful install.
pub(super) fn toolchain_matches_marker(scratch: &Path) -> bool {
    if !scratch.join("node_modules/.bin/vite").exists() {
        return false;
    }
    let Ok(current) = fs::read_to_string(scratch.join("package.json")) else {
        return false;
    };
    let Ok(marker) = fs::read_to_string(scratch.join(".toolchain-pkg-json.cache")) else {
        return false;
    };
    current == marker
}

/// Record `scratch/package.json` into `.toolchain-pkg-json.cache` after install.
pub(super) fn write_toolchain_marker(scratch: &Path) -> std::io::Result<()> {
    let pkg = fs::read_to_string(scratch.join("package.json"))?;
    fs::write(scratch.join(".toolchain-pkg-json.cache"), pkg)
}

/// Convert a [`crate::node_manager::NodeProblem`] into an [`ImportError`].
pub(crate) fn node_problem_error(
    problem: &crate::node_manager::NodeProblem,
    install_cwd: &Path,
) -> ImportError {
    use crate::node_manager::NodeProblem;
    match problem {
        NodeProblem::NotInstalled(s) => {
            let install = s.manager.install_command(&s.version);
            ImportError {
                command: Some(crate::setup_command::node(install_cwd, s)),
                title: format!("Node {} is not installed", s.version),
                detail: format!(
                    "statecraft.yaml asks for Node {v} through {m}. {m} does not have Node {v} \
                     installed, and Statecraft does not install Node without asking.",
                    v = s.version,
                    m = s.manager.name(),
                ),
                suggestion: Some(format!("Run `{install}`, then build again.")),
                log_path: None,
            }
        }
        NodeProblem::ManagerUnavailable { setting, reason } => ImportError {
            command: None,
            title: format!("Statecraft cannot run {}", setting.manager.name()),
            detail: format!(
                "statecraft.yaml names {m} in `node.manager`, but {m} cannot be run: {reason}.",
                m = setting.manager.name(),
            ),
            suggestion: Some(format!(
                "Install {m}, or change `node.manager` in statecraft.yaml to the version manager you use.",
                m = setting.manager.name(),
            )),
            log_path: None,
        },
        NodeProblem::RunningDiffers { version, running } => ImportError {
            command: None,
            title: format!("Node {version} is not the Node on PATH"),
            detail: format!(
                "statecraft.yaml `node.version` asks for Node {version}. The `node` on PATH is \
                 Node {running}. With no `node.manager`, Statecraft builds with the Node on PATH \
                 and does not switch or install Node."
            ),
            suggestion: Some(format!(
                "Make Node {version} the `node` on PATH, or change `node.version` in \
                 statecraft.yaml. To have a version manager run Node {version}, add \
                 `manager: nvm`, `fnm` or `volta` to the `node:` block."
            )),
            log_path: None,
        },
    }
}

#[cfg(test)]
mod node_problem_error_tests {
    use super::*;
    use crate::node_manager::{NodeProblem, NodeSetting, VersionManager};

    #[test]
    fn missing_version_names_the_install_command() {
        let err = node_problem_error(
            &NodeProblem::NotInstalled(NodeSetting {
                manager: VersionManager::Fnm,
                version: "22.12.0".into(),
            }),
            Path::new("/repo"),
        );
        assert_eq!(err.title, "Node 22.12.0 is not installed");
        assert_eq!(err.suggestion.as_deref(), Some("Run `fnm install 22.12.0`, then build again."));
        let offered = err.command.expect("offers the command");
        assert_eq!(offered.command, "fnm install 22.12.0");
        assert_eq!(offered.cwd, Path::new("/repo"));
        assert_eq!(offered.source, crate::setup_command::SetupCommandSource::NodeVersionManager);
    }

    #[test]
    fn node_block_without_manager_names_both_versions() {
        let err = node_problem_error(
            &NodeProblem::RunningDiffers { version: "22.12.0".into(), running: "20.11.1".into() },
            Path::new("/repo"),
        );
        assert!(err.command.is_none(), "nothing is installed or switched");
        assert_eq!(err.title, "Node 22.12.0 is not the Node on PATH");
        assert!(err.detail.contains("Node 20.11.1"), "{}", err.detail);
        assert!(err.suggestion.unwrap().contains("change `node.version`"));
    }
}

/// Pre-flight Node-version gate run once per build before install dispatch.
/// Validates the configured `node:` version against the bundler's Node floor.
pub(super) async fn preflight_node_pin(
    install_cwd: &Path,
    repo_bundler: bool,
) -> Result<(), ImportError> {
    let setting = match crate::node_manager::choose_node_for(install_cwd) {
        Ok(crate::node_manager::NodeChoice::Running) => return Ok(()),
        Ok(crate::node_manager::NodeChoice::Manager(s)) => s,
        Err(problem) => return Err(node_problem_error(&problem, install_cwd)),
    };
    let floor = if repo_bundler {
        crate::node_manager::check_pin_runs_driver(&setting.version)
    } else {
        crate::node_manager::check_pin_runs_vite(&setting.version)
    };
    if let Err(reason) = floor {
        return Err(ImportError {
            command: None,
            title: "Node version too old for the bundler".to_string(),
            detail: format!("{reason}.\n\nSource: statecraft.yaml `node.version`"),
            suggestion: Some(if repo_bundler {
                "Set `node.version` in statecraft.yaml to Node 20 or later.".to_string()
            } else {
                "Set `node.version` in statecraft.yaml to Node 20.19 or later, or 22.12 or later. \
                 Statecraft's bundler runs under the same Node."
                    .to_string()
            }),
            log_path: None,
        });
    }
    tracing::info!(
        "Building with Node {} through {}, from statecraft.yaml `node:`.",
        setting.version,
        setting.manager.name(),
    );
    Ok(())
}

/// Parse the major version from `yarn --version` stdout (`"1.22.19"` -> `1`).
pub(super) fn parse_yarn_major(version_output: &str) -> Option<u32> {
    let line = version_output
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())?;
    line.split('.').next()?.parse::<u32>().ok()
}

/// Determine the major version of the yarn binary that will run.
///
/// Parses `pinned` directly when present (probing bare `corepack yarn` would
/// read `lastKnownGood.json` instead of `yarn@<pinned>`). Otherwise queries
/// the binary directly so Yarn 1 (`--ignore-optional`, `--pure-lockfile`) and
/// Berry (`--mode=skip-build`) only receive flags they accept.
pub(super) async fn yarn_major_version(
    install_cwd: &Path,
    corepack: bool,
    pinned: Option<&str>,
) -> Option<u32> {
    if let Some(major) = pinned.and_then(parse_yarn_major) {
        return Some(major);
    }
    let mut cmd = if corepack {
        let mut c = crate::node_manager::build_command("corepack", install_cwd);
        match pinned {
            Some(v) => c.arg(format!("yarn@{v}")),
            None => c.arg("yarn"),
        };
        c
    } else {
        crate::node_manager::build_command("yarn", install_cwd)
    };
    cmd.arg("--version")
        .current_dir(install_cwd)
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    let output = cmd.output().await.ok()?;
    if !output.status.success() {
        return None;
    }
    parse_yarn_major(&String::from_utf8_lossy(&output.stdout))
}

/// Timeout on the pre-install toolchain provenance probe.
pub(super) const TOOLCHAIN_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);

pub(super) const TOOLCHAIN_PROBE_SCRIPT: &str = r#"
b=$(command -v __PM__ 2>/dev/null || true)
printf 'bin=%s\n' "$b"
if [ -n "$b" ]; then printf 'real=%s\n' "$(readlink -f "$b" 2>/dev/null || echo "$b")"; fi
printf 'version=%s\n' "$(__PM__ --version 2>/dev/null | tail -1)"
"#;

/// Read corepack's `lastKnownGood.json` for diagnostics (read-only).
pub(super) fn corepack_last_known_good() -> Option<String> {
    let base = std::env::var_os("COREPACK_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .map(|h| PathBuf::from(h).join(".cache").join("node").join("corepack"))
        })?;
    let raw = fs::read_to_string(base.join("lastKnownGood.json")).ok()?;
    Some(raw.split_whitespace().collect::<Vec<_>>().join(" "))
}

/// Probe resolved path, symlink target, and version of `bin` via `build_sh_command`
/// so PATH matches the install environment. Best-effort.
pub(super) async fn probe_toolchain_provenance(bin: &str, install_cwd: &Path) -> String {
    let mut out = String::new();
    // `bin` is a fixed `PackageManager::binary()` string, never raw user input.
    let script = TOOLCHAIN_PROBE_SCRIPT.replace("__PM__", bin);
    let mut cmd = crate::node_manager::build_sh_command(&script, install_cwd);
    cmd.current_dir(install_cwd)
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    let probed = tokio::time::timeout(TOOLCHAIN_PROBE_TIMEOUT, cmd.output())
        .await
        .ok()
        .and_then(|r| r.ok());

    let (mut resolved, mut real, mut version) = (String::new(), String::new(), String::new());
    if let Some(o) = probed {
        for line in String::from_utf8_lossy(&o.stdout).lines() {
            if let Some(v) = line.strip_prefix("bin=") {
                resolved = v.trim().to_string();
            } else if let Some(v) = line.strip_prefix("real=") {
                real = v.trim().to_string();
            } else if let Some(v) = line.strip_prefix("version=") {
                version = v.trim().to_string();
            }
        }
    }

    if version.is_empty() {
        out.push_str(&format!("{bin} (version probe failed)\n"));
    } else {
        out.push_str(&format!("{bin} {version}\n"));
    }
    if !resolved.is_empty() {
        out.push_str(&format!("  resolved: {resolved}\n"));
    }
    if !real.is_empty() && real != resolved {
        out.push_str(&format!("  -> {real}\n"));
    }
    if real.contains("corepack") || resolved.contains("corepack") {
        out.push_str("  (corepack shim — the version above comes from corepack, not this file)\n");
        if let Some(lkg) = corepack_last_known_good() {
            out.push_str(&format!("  corepack lastKnownGood.json: {lkg}\n"));
        }
    }
    out
}

/// Exact fallback package-manager versions used when the environment's PM
/// crashes internally ([`is_package_manager_internal_crash`]). Exact pins
/// resolve from Corepack's on-disk cache without hitting the registry.
pub(super) const KNOWN_GOOD_PNPM: &str = "11.23.0";
pub(super) const KNOWN_GOOD_YARN: &str = "4.18.0";

pub(super) fn known_good_version(pm: PackageManager) -> Option<&'static str> {
    match pm {
        PackageManager::Pnpm => Some(KNOWN_GOOD_PNPM),
        PackageManager::Yarn => Some(KNOWN_GOOD_YARN),
        PackageManager::Npm | PackageManager::Bun => None,
    }
}

/// True when install output indicates an uncaught crash inside the package
/// manager itself (not a diagnosed `ERR_PNPM_*` or lifecycle error), with a JS
/// runtime error and a top stack frame inside the PM's own distribution.
pub(super) fn is_package_manager_internal_crash(output: &str) -> bool {
    let lower = output.to_lowercase();

    const DIAGNOSED: &[&str] = &[
        "err_pnpm_",
        "elifecycle",
        "err_pnpm_prepare_package",
        "failed to run \"postinstall\"",
        "failed to run \"prepare\"",
        "`postinstall` script",
        "`prepare` script",
        "command failed with exit code",
    ];
    if DIAGNOSED.iter().any(|m| lower.contains(m)) {
        return false;
    }

    const RUNTIME_ERRORS: &[&str] = &[
        "typeerror",
        "cannot destructure property",
        "cannot read properties of undefined",
        "cannot read properties of null",
        "is not a function",
    ];
    if !RUNTIME_ERRORS.iter().any(|m| lower.contains(m)) {
        return false;
    }

    output
        .lines()
        .map(str::trim)
        .find(|l| l.starts_with("at "))
        .is_some_and(frame_is_package_manager_dist)
}

/// True when an internal PM crash stems from a corrupt shared store (e.g. pnpm's
/// `index.db` / `doFetchToStore`), which pinning another PM version cannot fix.
pub(super) fn is_package_manager_store_corruption(output: &str) -> bool {
    let lower = output.to_lowercase();
    if !is_package_manager_internal_crash(output) {
        return false;
    }
    lower.contains("dofetchtostore")
        || (lower.contains("index.db") && lower.contains("undefined"))
}

pub(super) fn frame_is_package_manager_dist(frame: &str) -> bool {
    let f = frame.to_lowercase();
    f.contains("/corepack/v")
        || f.contains("/node_modules/pnpm/dist/")
        || f.contains("/libexec/dist/pnpm.")
        || f.contains("/.yarn/releases/yarn-")
        || f.contains("/yarn/lib/cli.js")
}

/// Re-run the repo install with `corepack <pm>@<version>` after an internal PM
/// crash. Leaves `node_modules` and lockfiles intact.
pub(super) async fn run_pinned_pm_install(
    install_cwd: &Path,
    pm: PackageManager,
    version: &str,
    run_install_scripts: bool,
    npm_registries: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<std::process::Output, ImportError> {
    let bin = pm.binary();
    let mut cmd = crate::node_manager::build_command("corepack", install_cwd);
    cmd.arg(format!("{bin}@{version}"))
        .arg("install")
        .current_dir(install_cwd)
        .env("COREPACK_ENABLE_STRICT", "0")
        .env("COREPACK_ENABLE_PROJECT_SPEC", "0")
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    if pm == PackageManager::Pnpm {
        cmd.args([
            "--prefer-offline",
            "--config.confirm-modules-purge=false",
            "--config.strict-dep-builds=false",
            "--config.manage-package-manager-versions=false",
        ]);
    }
    // Preserve registries from the first attempt across all package managers.
    for flag in registry_flags(npm_registries, pm) {
        cmd.arg(flag);
    }
    for (k, v) in registry_env(npm_registries, pm) {
        cmd.env(k, v);
    }
    if !run_install_scripts {
        cmd.arg("--ignore-scripts");
    }
    output_grouped_with_timeout(cmd, registry, Some(INSTALL_TIMEOUT))
        .await
        .map_err(|e| {
            ImportError::plain(
                "Couldn't spawn the pinned package-manager retry install",
                format!("{e}"),
            )
        })
}

/// Write a PATH shim redirecting `<pm>` to `corepack <pm>@<version>` for opaque
/// shell commands (`installCommand`, `workspaceBuildCommand`).
pub(super) fn write_pm_pin_shim(scratch: &Path, pm: &str, version: &str) -> Option<PathBuf> {
    let dir = scratch.join("pm-pin");
    fs::create_dir_all(&dir).ok()?;
    #[cfg(windows)]
    {
        let shim = dir.join(format!("{pm}.cmd"));
        fs::write(&shim, format!("@echo off\r\ncorepack {pm}@{version} %*\r\n")).ok()?;
    }
    #[cfg(not(windows))]
    {
        let shim = dir.join(pm);
        fs::write(
            &shim,
            format!("#!/bin/sh\nexec corepack {pm}@{version} \"$@\"\n"),
        )
        .ok()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).ok()?;
        }
    }
    Some(dir)
}

/// Lockfiles that package managers rewrite or create during install.
pub(super) const LOCKFILE_NAMES: &[&str] = &[
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lockb",
    "bun.lock",
];

/// Snapshots and restores repo lockfiles (bytes and mtimes) in `install_cwd`
/// and `repo_root` on `Drop`, removing any lockfiles created during install.
pub(super) struct LockfileGuard {
    entries: Vec<(PathBuf, Option<(Vec<u8>, Option<std::time::SystemTime>)>)>,
}

impl LockfileGuard {
    fn capture(install_cwd: &Path, repo_root: &Path) -> Self {
        let mut dirs: Vec<&Path> = vec![install_cwd];
        if repo_root != install_cwd {
            dirs.push(repo_root);
        }
        let mut entries = Vec::new();
        for dir in dirs {
            for name in LOCKFILE_NAMES {
                let path = dir.join(name);
                let before = fs::read(&path).ok().map(|bytes| {
                    let mtime = fs::metadata(&path).and_then(|m| m.modified()).ok();
                    (bytes, mtime)
                });
                entries.push((path.clone(), before));
            }
        }
        Self { entries }
    }

    /// Best-effort restore of modified or newly-created lockfiles (and mtimes).
    fn restore(&self) {
        for (path, before) in &self.entries {
            let after = fs::read(path).ok();
            if after.as_ref() == before.as_ref().map(|(bytes, _)| bytes) {
                continue;
            }
            let outcome = match before {
                Some((bytes, mtime)) => fs::write(path, bytes).and_then(|()| {
                    if let Some(t) = mtime {
                        let _ = fs::File::options()
                            .write(true)
                            .open(path)
                            .and_then(|f| f.set_modified(*t));
                    }
                    Ok(())
                }),
                None => fs::remove_file(path),
            };
            match outcome {
                Ok(()) => tracing::info!(
                    "[bundler] restored {} — the install rewrote it, and we do not modify the repo",
                    path.display()
                ),
                Err(err) => tracing::warn!(
                    "[bundler] could not restore {} after the install: {err:#}",
                    path.display()
                ),
            }
        }
    }
}

#[cfg(test)]
mod lockfile_guard_tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sc-lockguard-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_rewritten_lockfile_is_put_back() {
        let dir = tmp("rewrite");
        let lock = dir.join("yarn.lock");
        fs::write(&lock, b"# original\n").unwrap();

        {
            let _guard = LockfileGuard::capture(&dir, &dir);
            fs::write(&lock, b"# rewritten by the package manager\n").unwrap();
        }

        assert_eq!(fs::read(&lock).unwrap(), b"# original\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_lockfile_the_install_invented_is_removed() {
        let dir = tmp("invented");
        let lock = dir.join("package-lock.json");

        {
            let _guard = LockfileGuard::capture(&dir, &dir);
            fs::write(&lock, b"{}").unwrap();
        }

        assert!(!lock.exists(), "a lockfile the build created is not left behind");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_untouched_lockfile_is_not_rewritten() {
        let dir = tmp("untouched");
        let lock = dir.join("pnpm-lock.yaml");
        fs::write(&lock, b"lockfileVersion: 9\n").unwrap();
        let before = fs::metadata(&lock).unwrap().modified().unwrap();

        drop(LockfileGuard::capture(&dir, &dir));

        assert_eq!(fs::metadata(&lock).unwrap().modified().unwrap(), before);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_restored_lockfile_keeps_its_original_mtime() {
        let dir = tmp("mtime");
        let lock = dir.join("yarn.lock");
        fs::write(&lock, b"# original\n").unwrap();
        let original = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        fs::File::options()
            .write(true)
            .open(&lock)
            .unwrap()
            .set_modified(original)
            .unwrap();
        let before = fs::metadata(&lock).unwrap().modified().unwrap();

        {
            let _guard = LockfileGuard::capture(&dir, &dir);
            fs::write(&lock, b"# rewritten by the package manager\n").unwrap();
        }

        assert_eq!(fs::read(&lock).unwrap(), b"# original\n");
        assert_eq!(fs::metadata(&lock).unwrap().modified().unwrap(), before);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_workspace_root_lockfile_is_covered_too() {
        let root = tmp("workspace");
        let app = root.join("apps/web");
        fs::create_dir_all(&app).unwrap();
        let lock = root.join("pnpm-lock.yaml");
        fs::write(&lock, b"lockfileVersion: 9\n").unwrap();

        {
            let _guard = LockfileGuard::capture(&app, &root);
            fs::write(&lock, b"lockfileVersion: 9\nrewritten: true\n").unwrap();
        }

        assert_eq!(fs::read(&lock).unwrap(), b"lockfileVersion: 9\n");
        let _ = fs::remove_dir_all(&root);
    }
}

impl Drop for LockfileGuard {
    fn drop(&mut self) {
        self.restore();
    }
}

pub(super) async fn install_deps(
    install_cwd: &Path,
    repo_root: &Path,
    scratch: &Path,
    toolchain: &ToolchainInfo,
    run_install_scripts: bool,
    npm_registries: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    let _lockfiles = LockfileGuard::capture(install_cwd, repo_root);
    let bin = toolchain.package_manager.binary();
    let provenance = probe_toolchain_provenance(bin, install_cwd).await;
    tracing::info!(
        "[bundler] install toolchain in {}: {}",
        install_cwd.display(),
        provenance.trim().replace('\n', " | "),
    );

    let mut cmd = if toolchain.corepack {
        let mut c = crate::node_manager::build_command("corepack", install_cwd);
        // `corepack <pm>@<exact>` overrides both `lastKnownGood.json` and `packageManager`.
        match &toolchain.pinned_version {
            Some(v) => c.arg(format!("{bin}@{v}")),
            None => c.arg(bin),
        };
        c
    } else {
        crate::node_manager::build_command(bin, install_cwd)
    };
    cmd.current_dir(install_cwd);
    // Avoid Corepack blocking on stdin when downloading a pinned PM version.
    cmd.env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    // Ensure devDependencies are installed even if `NODE_ENV=production` is set.
    cmd.env_remove("NODE_ENV");
    match toolchain.package_manager {
        PackageManager::Npm => {
            for flag in registry_flags(npm_registries, PackageManager::Npm) {
                cmd.arg(flag);
            }
            cmd.args(["install", "--prefer-offline", "--no-audit", "--no-fund"]);
            if !run_install_scripts {
                cmd.arg("--ignore-scripts");
            }
        }
        PackageManager::Pnpm => {
            cmd.args(["install", "--prefer-offline"]);
            // Disable pnpm >=9.3's strict `packageManager` check on explicit override.
            if !toolchain.corepack {
                cmd.arg("--config.package-manager-strict=false");
            }
            cmd.arg("--config.confirm-modules-purge=false");
            // Keep skipped build scripts warning-only under pnpm 11.
            cmd.arg("--config.strict-dep-builds=false");
            // Disable pnpm's self-switcher so it does not fetch an unexecutable shim.
            cmd.arg("--config.manage-package-manager-versions=false");
            // `--config.` flags override a project `.npmrc` (env vars do not).
            for flag in registry_flags(npm_registries, PackageManager::Pnpm) {
                cmd.arg(flag);
            }
            if !run_install_scripts {
                cmd.arg("--ignore-scripts");
            }
        }
        PackageManager::Yarn => {
            for (k, v) in registry_env(npm_registries, PackageManager::Yarn) {
                cmd.env(k, v);
            }
            cmd.args(["install", "--silent"]);
            // Query the binary directly; a repo can have a v1 lockfile while running Berry.
            let yarn_major = yarn_major_version(
                install_cwd,
                toolchain.corepack,
                toolchain.pinned_version.as_deref(),
            )
            .await;
            if !run_install_scripts {
                // `npm_config_ignore_scripts` is Yarn 1 only; Berry needs `--mode=skip-build`.
                cmd.env("npm_config_ignore_scripts", "true");
                if matches!(yarn_major, Some(major) if major >= 2) {
                    cmd.arg("--mode=skip-build");
                }
            }
            // Yarn 1 only (Berry rejects both flags): `--ignore-optional` works
            // around Yarn 1's platform-optional tarball cache ENOENT bug, and
            // `--pure-lockfile` avoids rewriting `yarn.lock`.
            if yarn_major == Some(1) {
                cmd.arg("--ignore-optional");
                cmd.arg("--pure-lockfile");
            }
        }
        PackageManager::Bun => {
            for flag in registry_flags(npm_registries, PackageManager::Bun) {
                cmd.arg(flag);
            }
            cmd.arg("install");
            if !run_install_scripts {
                cmd.arg("--ignore-scripts");
            }
        }
    }
    let output = output_grouped_with_timeout(cmd, registry, Some(INSTALL_TIMEOUT))
        .await
        .map_err(|e| {
            let stderr = format!("{e}");
            let log_path = write_install_log(scratch, install_cwd, bin, "", &stderr, &provenance);
            if e.kind() == std::io::ErrorKind::TimedOut {
                return ImportError {
                    command: None,
                    title: "Dependency install timed out".to_string(),
                    detail: format!(
                        "`{bin} install` in `{}` did not finish within {} minutes and was terminated.",
                        install_cwd.display(),
                        INSTALL_TIMEOUT.as_secs() / 60,
                    ),
                    suggestion: Some(
                        "This is a scope problem, not a config-guess problem — re-running the same \
                         install will hang the same way. Scope the install to the package that \
                         holds your entry (`pnpm install --filter <pkg>...`, \
                         `yarn workspaces focus <pkg>`) so the rest of the monorepo isn't \
                         installed. If the repo genuinely cannot be installed in parts, stop and \
                         report that rather than retrying."
                            .to_string(),
                    ),
                    log_path,
                };
            }
            let mut err = classify_install_error(
                bin,
                None,
                &stderr,
                "Dependency install failed to spawn",
            );
            err.log_path = log_path;
            err
        })?;
    if !output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        let log_path = write_install_log(scratch, install_cwd, bin, &stdout, &stderr, &provenance);
        // Combine stdout and stderr because pnpm prints `ERR_PNPM_*` to stdout.
        let combined = if stderr.trim().is_empty() {
            stdout.clone()
        } else if stdout.trim().is_empty() {
            stderr.clone()
        } else {
            format!("{stdout}\n{stderr}")
        };
        // Retry lockfile-less npm 11 `ruleset` crashes once with pnpm.
        // Keep in sync with the classifier arm in `classify_install_error`.
        if toolchain.package_manager == PackageManager::Npm && is_npm11_ruleset_bug(&combined) {
            tracing::info!(
                "[bundler] npm install hit the npm 11 `ruleset` resolver bug at {}; \
                 wiping node_modules + package-lock.json and retrying once with pnpm",
                install_cwd.display(),
            );
            let _ = fs::remove_dir_all(install_cwd.join("node_modules"));
            let _ = fs::remove_file(install_cwd.join("package-lock.json"));
            let retry =
                run_repo_pnpm_fallback_install(install_cwd, run_install_scripts, registry).await?;
            if retry.status.success() {
                return Ok(());
            }
            let r_stdout = String::from_utf8_lossy(&retry.stdout).into_owned();
            let r_stderr = String::from_utf8_lossy(&retry.stderr).into_owned();
            let r_log_path = append_install_log(
                scratch,
                install_cwd,
                "pnpm install (npm 11 ruleset auto-retry)",
                &r_stdout,
                &r_stderr,
                "",
            );
            let r_combined = if r_stderr.trim().is_empty() {
                r_stdout.clone()
            } else if r_stdout.trim().is_empty() {
                r_stderr.clone()
            } else {
                format!("{r_stdout}\n{r_stderr}")
            };
            let mut err = classify_install_error(
                "pnpm",
                retry.status.code(),
                &r_combined,
                "Dependency install failed (npm 11 ruleset bug; pnpm auto-retry also failed)",
            );
            err.log_path = r_log_path;
            return Err(err);
        }
        // Retry once with a pinned known-good PM version on internal PM crashes
        // (skipping corrupt-store crashes, which reproduce on every version).
        // Keep in sync with `classify_install_error`.
        if let Some(pinned) = known_good_version(toolchain.package_manager)
            .filter(|_| is_package_manager_internal_crash(&combined))
            .filter(|_| !is_package_manager_store_corruption(&combined))
        {
            tracing::warn!(
                "[bundler] `{bin}` crashed inside its own code at {}; retrying once with \
                 corepack {bin}@{pinned}. Toolchain was: {}",
                install_cwd.display(),
                provenance.trim().replace('\n', " | "),
            );
            let retry = run_pinned_pm_install(
                install_cwd,
                toolchain.package_manager,
                pinned,
                run_install_scripts,
                npm_registries,
                registry,
            )
            .await?;
            let r_label = format!("{bin}@{pinned} install (broken-package-manager auto-retry)");
            if retry.status.success() {
                let _ = append_install_log(
                    scratch,
                    install_cwd,
                    &r_label,
                    "",
                    "(succeeded after the environment's package manager crashed)",
                    "",
                );
                return Ok(());
            }
            let r_stdout = String::from_utf8_lossy(&retry.stdout).into_owned();
            let r_stderr = String::from_utf8_lossy(&retry.stderr).into_owned();
            let r_log_path =
                append_install_log(scratch, install_cwd, &r_label, &r_stdout, &r_stderr, "");
            let r_combined = if r_stderr.trim().is_empty() {
                r_stdout.clone()
            } else if r_stdout.trim().is_empty() {
                r_stderr.clone()
            } else {
                format!("{r_stdout}\n{r_stderr}")
            };
            let mut err = classify_install_error(
                bin,
                retry.status.code(),
                &r_combined,
                "Dependency install failed (package manager crashed; pinned-version retry also failed)",
            );
            err.log_path = r_log_path;
            return Err(err);
        }
        let mut err = classify_install_error(
            bin,
            output.status.code(),
            &combined,
            "Dependency install failed",
        );
        err.log_path = log_path;
        return Err(err);
    }
    Ok(())
}

/// Run a user-supplied `installCommand` verbatim via `sh -c` from `install_cwd`.
/// Only the default registry entry is forwarded via env vars (per-scope flags
/// cannot be injected into an opaque shell string).
pub(super) async fn run_install_command(
    install_cwd: &Path,
    repo_root: &Path,
    scratch: &Path,
    command: &str,
    npm_registries: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    let _lockfiles = LockfileGuard::capture(install_cwd, repo_root);
    let named_pm = command
        .split_whitespace()
        .next()
        .and_then(PackageManager::from_str_opt);
    let provenance = match named_pm {
        Some(pm) => probe_toolchain_provenance(pm.binary(), install_cwd).await,
        None => String::new(),
    };
    if !provenance.is_empty() {
        tracing::info!(
            "[bundler] custom install toolchain in {}: {}",
            install_cwd.display(),
            provenance.trim().replace('\n', " | "),
        );
    }

    let mut cmd = crate::node_manager::build_sh_command(command, install_cwd);
    cmd.current_dir(install_cwd)
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0")
        .env_remove("NODE_ENV");
    if let Some(url) = npm_registries
        .get("default")
        .or_else(|| npm_registries.get("*"))
    {
        cmd.env("npm_config_registry", url);
        cmd.env("YARN_NPM_REGISTRY_SERVER", url);
    }
    // Set `CI=true` for pnpm only (avoids interactive `node_modules` purge
    // prompt; Yarn Berry treats `CI=true` as `--immutable`).
    if named_pm == Some(PackageManager::Pnpm) {
        cmd.env("CI", "true");
    }
    let output = output_grouped(cmd, registry).await.map_err(|e| {
        let stderr = format!("`sh -c {command:?}`: {e}");
        let log_path = write_install_log(scratch, install_cwd, command, "", &stderr, &provenance);
        ImportError {
            command: None,
            title: "Custom install command failed to spawn".to_string(),
            detail: stderr,
            suggestion: None,
            log_path,
        }
    })?;
    if !output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        let log_path = write_install_log(scratch, install_cwd, command, &stdout, &stderr, &provenance);
        let pm_label = command.split_whitespace().next().unwrap_or("install");
        let combined = if stderr.trim().is_empty() {
            stdout.clone()
        } else if stdout.trim().is_empty() {
            stderr.clone()
        } else {
            format!("{stdout}\n{stderr}")
        };
        // Retry once on internal PM crashes by prepending a pinned-version PATH
        // shim inside the shell script (after `fnm`/`nvm` PATH setup).
        if let Some((pm, pinned)) = named_pm
            .and_then(|pm| known_good_version(pm).map(|v| (pm, v)))
            .filter(|_| is_package_manager_internal_crash(&combined))
            .filter(|_| !is_package_manager_store_corruption(&combined))
        {
            if let Some(shim_dir) = write_pm_pin_shim(scratch, pm.binary(), pinned) {
                tracing::warn!(
                    "[bundler] `{}` crashed inside its own code running the custom install \
                     command at {}; retrying once with {}@{pinned} pinned on PATH. \
                     Toolchain was: {}",
                    pm.binary(),
                    install_cwd.display(),
                    pm.binary(),
                    provenance.trim().replace('\n', " | "),
                );
                let script = format!("PATH=\"{}:$PATH\"; {command}", shim_dir.display());
                let mut retry_cmd = crate::node_manager::build_sh_command(&script, install_cwd);
                retry_cmd
                    .current_dir(install_cwd)
                    .env_remove("NODE_ENV")
                    .env("COREPACK_ENABLE_STRICT", "0")
                    .env("COREPACK_ENABLE_PROJECT_SPEC", "0")
                    .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
                if pm == PackageManager::Pnpm {
                    retry_cmd.env("CI", "true");
                }
                let spawned = output_grouped(retry_cmd, registry).await;
                if let Err(e) = &spawned {
                    tracing::warn!(
                        "[bundler] pinned-version retry could not be spawned at {}: {e}",
                        install_cwd.display(),
                    );
                }
                if let Ok(retry) = spawned {
                    let r_label =
                        format!("{command}  (with {}@{pinned} pinned)", pm.binary());
                    if retry.status.success() {
                        let _ = append_install_log(
                            scratch,
                            install_cwd,
                            &r_label,
                            "",
                            "(succeeded after the environment's package manager crashed)",
                            "",
                        );
                        return Ok(());
                    }
                    let r_stdout = String::from_utf8_lossy(&retry.stdout).into_owned();
                    let r_stderr = String::from_utf8_lossy(&retry.stderr).into_owned();
                    let r_log_path = append_install_log(
                        scratch,
                        install_cwd,
                        &r_label,
                        &r_stdout,
                        &r_stderr,
                        "",
                    );
                    let r_combined = if r_stderr.trim().is_empty() {
                        r_stdout.clone()
                    } else if r_stdout.trim().is_empty() {
                        r_stderr.clone()
                    } else {
                        format!("{r_stdout}\n{r_stderr}")
                    };
                    let mut err = classify_install_error(
                        pm_label,
                        retry.status.code(),
                        &r_combined,
                        "Custom install command failed (package manager crashed; pinned-version retry also failed)",
                    );
                    err.log_path = r_log_path;
                    return Err(err);
                }
            }
        }
        let mut err = classify_install_error(
            pm_label,
            output.status.code(),
            &combined,
            "Custom install command failed",
        );
        err.log_path = log_path;
        return Err(err);
    }
    Ok(())
}

/// Prepend `<install_cwd>/node_modules/.bin` to `PATH` so workspace build
/// commands can invoke local CLIs (`turbo`, `nx`, `tsc`) directly.
pub(super) fn workspace_build_path_with_node_modules_bin(install_cwd: &Path) -> std::ffi::OsString {
    use std::env;
    let bin_dir = install_cwd.join("node_modules").join(".bin");
    let mut parts = vec![bin_dir];
    if let Some(current) = env::var_os("PATH") {
        parts.extend(env::split_paths(&current));
    }
    env::join_paths(parts).unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default())
}

/// `(pm, version)` pin from `install.packageManager` for Corepack-routed
/// managers (excludes Bun).
pub(super) fn manifest_pm_pin(install: &InstallOverrides) -> Option<(&'static str, &str)> {
    let pm = install.package_manager?;
    let version = install.package_manager_version.as_deref()?;
    (pm != PackageManager::Bun).then(|| (pm.binary(), version))
}

/// Run `install.workspaceBuildCommand` verbatim from `install_cwd` between
/// dependency install and `vite build`, logging to `<scratch>/workspace-build.log`.
pub(super) async fn run_workspace_build_command(
    install_cwd: &Path,
    scratch: &Path,
    command: &str,
    pin: Option<(&str, &str)>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    let pinned_script;
    let script = match pin.and_then(|(pm, version)| write_pm_pin_shim(scratch, pm, version)) {
        Some(dir) => {
            pinned_script = format!("PATH=\"{}:$PATH\"; {command}", dir.display());
            pinned_script.as_str()
        }
        None => command,
    };
    let mut cmd = crate::node_manager::build_sh_command(script, install_cwd);
    cmd.current_dir(install_cwd)
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0")
        .env("PATH", workspace_build_path_with_node_modules_bin(install_cwd));
    let output = output_grouped(cmd, registry).await.map_err(|e| {
        let stderr = format!("`sh -c {command:?}`: {e}");
        let log_path = write_workspace_build_log(scratch, install_cwd, command, "", &stderr);
        ImportError {
            command: None,
            title: "Workspace build command failed to spawn".to_string(),
            detail: stderr,
            suggestion: None,
            log_path,
        }
    })?;
    if !output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        let log_path = write_workspace_build_log(scratch, install_cwd, command, &stdout, &stderr);
        let combined = if stderr.trim().is_empty() {
            stdout.clone()
        } else if stdout.trim().is_empty() {
            stderr.clone()
        } else {
            format!("{stdout}\n{stderr}")
        };
        if let Some(mut classified) =
            classify_workspace_build_error(command, install_cwd, output.status.code(), &combined)
        {
            classified.log_path = log_path;
            return Err(classified);
        }
        let excerpt = error_lines_excerpt(&combined);
        return Err(ImportError {
            command: None,
            title: "Workspace build command failed".to_string(),
            detail: format!(
                "`{command}` exited {:?} from `{}`\n\n{}",
                output.status.code(),
                install_cwd.display(),
                excerpt.trim_end(),
            ),
            suggestion: Some(
                "`install.workspaceBuildCommand` failed in one of the repo's own packages. \
                 Run the same command from the install folder to see the whole output, which is also in the log below. \
                 If a package needs an environment variable to build, set it in `env:` in statecraft.yaml."
                    .to_string(),
            ),
            log_path,
        });
    }
    Ok(())
}

/// Detect workspace build failures caused by missing per-subpackage `node_modules`
/// (requires both pnpm's missing-`node_modules` warning and a missing build binary).
pub(super) fn classify_workspace_build_error(
    command: &str,
    install_cwd: &Path,
    exit_code: Option<i32>,
    combined: &str,
) -> Option<ImportError> {
    let lower = combined.to_ascii_lowercase();
    let node_modules_missing = lower.contains("local package.json exists, but node_modules missing");
    let bin_not_found = ["tsc:", "next:", "react-router:", "vite:", "rollup:", "webpack:"]
        .iter()
        .any(|bin| lower.contains(&format!("command not found: {bin}")));
    if !(node_modules_missing && bin_not_found) {
        return None;
    }
    let head: String = combined
        .lines()
        .take(10)
        .collect::<Vec<_>>()
        .join("\n");
    Some(ImportError {
        command: None,
        title: "Workspace subpackages aren't fully installed".to_string(),
        detail: format!(
            "`{command}` exited {:?} from `{}`. pnpm reports `Local package.json exists, \
             but node_modules missing` for one or more subpackages, and the build script \
             then failed because a tool from those subpackages' devDependencies isn't on \
             PATH. The daemon's install ran at the workspace root, but per-subpackage \
             `node_modules` are stale or never populated.\n\n{}",
            exit_code,
            install_cwd.display(),
            head.trim_end(),
        ),
        suggestion: Some(
            "Two ways to fix:\n\
             1. Remove `<repo>/node_modules` (and any subpackage `node_modules`) and re-touch \
                the entry — the daemon will reinstall cleanly.\n\
             2. Set `install.runInstallScripts: true` in `statecraft.yaml` and run \
                `statecraft design-system rebuild <workspace>/<slug>`, so postinstall hooks run; many monorepos rely on a postinstall to link subpackage \
                bins.\n\
             If neither helps, the workspace-build command itself probably needs a tighter \
             filter (e.g. `pnpm --filter '...^@<your-pkg>' build` instead of `pnpm -r build`) \
             so it doesn't try to build app packages whose deps aren't installed."
                .to_string(),
        ),
        log_path: None,
    })
}

/// Write workspace build stdout/stderr to `<scratch>/workspace-build.log`.
pub(super) fn write_workspace_build_log(
    scratch: &Path,
    install_cwd: &Path,
    command_label: &str,
    stdout: &str,
    stderr: &str,
) -> Option<PathBuf> {
    if create_build_folder(scratch).is_err() {
        return None;
    }
    let log_path = scratch.join("workspace-build.log");
    let mut log = String::new();
    log.push_str(&format!("=== workspace build command ===\n{command_label}\n"));
    log.push_str(&format!("=== cwd ===\n{}\n", install_cwd.display()));
    log.push_str("\n=== stdout ===\n");
    log.push_str(stdout);
    log.push_str("\n=== stderr ===\n");
    log.push_str(stderr);
    fs::write(&log_path, &log).ok().map(|_| log_path)
}

/// Write install stdout/stderr to `<scratch>/install.log` (best-effort).
pub(super) fn write_install_log(
    scratch: &Path,
    install_cwd: &Path,
    command_label: &str,
    stdout: &str,
    stderr: &str,
    provenance: &str,
) -> Option<PathBuf> {
    write_install_log_inner(
        scratch,
        install_cwd,
        command_label,
        stdout,
        stderr,
        provenance,
        false,
    )
}

/// Append retry output to `<scratch>/install.log` so initial failure output is
/// preserved inside the worker's `SCRATCH_LOGS` allowlist (`bundlerRunner.ts`).
pub(super) fn append_install_log(
    scratch: &Path,
    install_cwd: &Path,
    command_label: &str,
    stdout: &str,
    stderr: &str,
    provenance: &str,
) -> Option<PathBuf> {
    write_install_log_inner(
        scratch,
        install_cwd,
        command_label,
        stdout,
        stderr,
        provenance,
        true,
    )
}

pub(super) fn write_install_log_inner(
    scratch: &Path,
    install_cwd: &Path,
    command_label: &str,
    stdout: &str,
    stderr: &str,
    provenance: &str,
    append: bool,
) -> Option<PathBuf> {
    if create_build_folder(scratch).is_err() {
        return None;
    }
    let log_path = scratch.join("install.log");
    let mut log = String::new();
    if !provenance.is_empty() {
        log.push_str("=== toolchain ===\n");
        log.push_str(provenance);
    }
    log.push_str(&format!("=== install command ===\n{command_label}\n"));
    log.push_str(&format!("=== install cwd ===\n{}\n", install_cwd.display()));
    log.push_str("\n=== stdout ===\n");
    log.push_str(stdout);
    log.push_str("\n=== stderr ===\n");
    log.push_str(stderr);
    if append {
        use std::io::Write;
        let appended = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .and_then(|mut f| write!(f, "\n\n{log}"));
        return appended.ok().map(|_| log_path);
    }
    fs::write(&log_path, &log).ok().map(|_| log_path)
}

/// Extract the first priority error line plus `CONTEXT_LINES` of context from
/// install stderr, falling back to [`error_lines_excerpt`].
pub(super) fn install_failure_excerpt(stderr: &str) -> String {
    const CONTEXT_LINES: usize = 4;
    let lines: Vec<&str> = stderr.lines().collect();
    if let Some(idx) = lines.iter().position(|line| is_priority_install_error_line(line)) {
        let end = (idx + 1 + CONTEXT_LINES).min(lines.len());
        return lines[idx..end].join("\n");
    }
    error_lines_excerpt(stderr)
}

/// Parse the `wanted: {...}` JSON object from pnpm's `ERR_PNPM_UNSUPPORTED_ENGINE`
/// output (`text` is lowercased).
pub(super) fn pnpm_wanted_engines(text: &str) -> Option<std::collections::BTreeMap<String, String>> {
    let start = text.find("wanted: {")? + "wanted: ".len();
    let end = start + text[start..].find('}')? + 1;
    serde_json::from_str(&text[start..end]).ok()
}

/// Collect up to 10 error-bearing lines from the end of command output,
/// falling back to the last 8 lines.
pub(crate) fn error_lines_excerpt(output: &str) -> String {
    const MAX_LINES: usize = 10;
    let is_error = |line: &str| {
        let l = line.to_ascii_lowercase();
        // Exclude Vite bundle size reports like `dist/loggable-error.js  0.70 kB`.
        if l.contains(" kb") || l.contains(" mb") {
            return false;
        }
        l.contains("error")
            || l.contains("err_")
            || l.contains("err!")
            || l.contains("failed")
            || l.contains("elifecycle")
            || l.contains("cannot find")
            || l.contains("not found")
    };
    let lines: Vec<&str> = output.lines().filter(|l| !l.trim().is_empty()).collect();
    let mut picked: Vec<&str> = Vec::new();
    for line in lines.iter().rev() {
        if is_error(line) && !picked.contains(line) {
            picked.push(line);
            if picked.len() == MAX_LINES {
                break;
            }
        }
    }
    if picked.is_empty() {
        let start = lines.len().saturating_sub(8);
        return lines[start..].join("\n");
    }
    picked.reverse();
    picked.join("\n")
}

#[cfg(test)]
mod manifest_pm_pin_tests {
    use super::*;

    #[test]
    fn the_pinned_version_applies_to_pnpm_and_yarn_but_not_bun() {
        let mut install = InstallOverrides {
            package_manager: Some(PackageManager::Pnpm),
            package_manager_version: Some("10.33.0".into()),
            ..Default::default()
        };
        assert_eq!(manifest_pm_pin(&install), Some(("pnpm", "10.33.0")));
        install.package_manager = Some(PackageManager::Bun);
        assert_eq!(manifest_pm_pin(&install), None);
        install.package_manager = Some(PackageManager::Yarn);
        install.package_manager_version = None;
        assert_eq!(manifest_pm_pin(&install), None);
    }

    #[test]
    fn the_pin_script_runs_the_named_version_through_corepack() {
        let scratch = tempfile::tempdir().unwrap();
        let dir = write_pm_pin_shim(scratch.path(), "pnpm", "10.33.0").unwrap();
        #[cfg(windows)]
        {
            let script = std::fs::read_to_string(dir.join("pnpm.cmd")).unwrap();
            assert_eq!(script, "@echo off\r\ncorepack pnpm@10.33.0 %*\r\n");
        }
        #[cfg(not(windows))]
        {
            let script = std::fs::read_to_string(dir.join("pnpm")).unwrap();
            assert_eq!(script, "#!/bin/sh\nexec corepack pnpm@10.33.0 \"$@\"\n");
        }
    }
}

#[cfg(test)]
mod error_lines_excerpt_tests {
    use super::error_lines_excerpt;

    #[test]
    fn takes_error_lines_from_the_end_and_skips_size_reports() {
        let out = "packages/logger build: vite v7.3.7 building\n\
packages/logger build: dist/loggable-error.js  0.70 kB\n\
packages/logger build: transforming...\n\
packages/database build: Error: PrismaConfigEnvError: Cannot resolve environment variable: DATABASE_URL.\n\
packages/database build: [ELIFECYCLE] Command failed with exit code 1.\n";
        let excerpt = error_lines_excerpt(out);
        assert!(excerpt.contains("DATABASE_URL"));
        assert!(excerpt.contains("ELIFECYCLE"));
        assert!(!excerpt.contains("loggable-error"));
        assert!(!excerpt.contains("transforming"));
    }

    #[test]
    fn reads_pnpm_wanted_engines() {
        let msg = "error: err_pnpm_unsupported_engine\n  unsupported engine for /repo: wanted: {\"pnpm\":\"12.3.4\"} (current: {\"node\":\"\",\"pnpm\":\"12.28.0\"})";
        let wanted = super::pnpm_wanted_engines(msg).unwrap();
        assert_eq!(wanted.get("pnpm").map(String::as_str), Some("12.3.4"));
        assert!(!wanted.contains_key("node"));
    }

    #[test]
    fn falls_back_to_the_last_lines() {
        let out = (1..=20).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n");
        let excerpt = error_lines_excerpt(&out);
        assert!(excerpt.starts_with("line 13"));
        assert!(excerpt.ends_with("line 20"));
    }
}

/// Match the first line of an actionable install error across npm, pnpm,
/// and yarn so priority excerpts skip leading warnings.
pub(super) fn is_priority_install_error_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    // npm: `npm error code <ECODE>`. Git-dep preparation runs a nested install
    // whose stderr is re-prefixed (`npm error npm error code ETARGET`), so
    // strip repeated leading `npm error ` prefixes first.
    let mut probe = trimmed;
    while let Some(rest) = probe.strip_prefix("npm error ") {
        probe = rest.trim_start();
    }
    if let Some(rest) = probe.strip_prefix("code ") {
        let code = rest.split_whitespace().next().unwrap_or("");
        let looks_like_code = code.len() >= 3
            && code
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit());
        if looks_like_code {
            return true;
        }
        // Failed lifecycle scripts report a numeric exit code (`npm error code 1`).
        if !code.is_empty() && code.chars().all(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    // node-gyp banner when npm's `code` line is absent or scrolled past.
    if probe.starts_with("gyp ERR!") {
        return true;
    }
    // pnpm diagnostic codes (`ERR_PNPM_<NAME>`) can appear after a log prefix.
    if line.contains("ERR_PNPM_") {
        return true;
    }
    // yarn 1: `error <pkg>@<v>: <reason>` or `error An unexpected error...`.
    if let Some(rest) = trimmed.strip_prefix("error ") {
        if rest.starts_with("An unexpected error") {
            return true;
        }
        if rest.contains('@') && rest.contains(':') {
            return true;
        }
    }
    // yarn Berry: `➤ YN<NNNN>:` or `YN<NNNN>:`.
    if trimmed.starts_with("➤ YN") || trimmed.starts_with("YN") && trimmed.contains(':') {
        if let Some(after_yn) = trimmed.strip_prefix("➤ YN").or_else(|| trimmed.strip_prefix("YN")) {
            let digits: String = after_yn.chars().take(4).collect();
            if digits.len() == 4 && digits.chars().all(|c| c.is_ascii_digit()) {
                return true;
            }
        }
    }
    false
}

/// Pattern-match install stderr for known failure modes and return a targeted
/// [`ImportError`], preserving raw stderr in `detail`. Falls back to
/// `fallback_title` when no pattern matches.
pub(super) fn classify_install_error(
    pm: &str,
    exit_code: Option<i32>,
    stderr: &str,
    fallback_title: &str,
) -> ImportError {
    let head = install_failure_excerpt(stderr);
    let lower = stderr.to_ascii_lowercase();
    let detail = format!(
        "`{pm} install` exited {:?}\n\n{}",
        exit_code,
        head.trim_end(),
    );

    // A dependency's native build script failed (typically on `installCommand`,
    // which runs verbatim without `--ignore-scripts`).
    if lower.contains("gyp err!")
        || lower.contains("node-pre-gyp")
        || (lower.contains("command failed") && lower.contains("node_modules"))
    {
        return ImportError {
            command: None,
            title: "A dependency's install script failed to build".to_string(),
            detail,
            suggestion: Some(
                "This is a package compiling a native module during install (node-gyp /                  node-pre-gyp), not a problem with the repo's dependency graph. Statecraft's                  default install passes `--ignore-scripts` and never hits this; a custom                  `install.installCommand` is run VERBATIM, so it opts out. Add                  `--ignore-scripts` (or the equivalent) to your command — a design-system                  build compiles the repo's own source and does not need the native binary.                  If you genuinely need install scripts to run, set `install.runInstallScripts:                  true` and drop `installCommand`, so the flag is managed for you."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    if lower.contains(".yarn/releases/") && lower.contains("enoent") {
        return ImportError {
            command: None,
            title: "Yarn's pinned release binary is missing".to_string(),
            detail,
            suggestion: Some(
                "This repo pins Yarn Berry via `yarnPath:` in `.yarnrc.yml`, and the file it \
                 names (`.yarn/releases/yarn-<version>.cjs`) wasn't in the tree Statecraft \
                 built against. Do NOT switch package manager — yarn is the correct one here; \
                 npm can't resolve this repo's `workspace:` deps and pnpm is blocked by its \
                 `packageManager` field. Check that `.yarn/releases/` is committed and not \
                 gitignored (Berry repos normally allow-list it: `.yarn/*` followed by \
                 `!.yarn/releases`). If you're on a Statecraft older than 3.6, update the \
                 desktop app — older versions pruned `.yarn/` from imported folders."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // npm does not implement the `workspace:` protocol.
    if lower.contains("eunsupportedprotocol") && lower.contains("workspace:") {
        return ImportError {
            command: None,
            title: "npm can't install a workspace: dependency".to_string(),
            detail,
            suggestion: Some(
                "`workspace:*` is a pnpm/yarn protocol that npm doesn't implement, so npm can \
                 never install this repo. Use the package manager the repo itself uses — check \
                 its lockfile (`pnpm-lock.yaml` / `yarn.lock`) and its `package.json` \
                 `packageManager` field — and set `install.packageManager` to match (or drop \
                 the override entirely and let the lockfile decide). If you also need the \
                 workspace root, set `install.installCwd` to the directory holding the lockfile."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // pnpm pointed at a directory with no `package.json` (usually a wrong `--install-cwd`).
    if lower.contains("err_pnpm_no_pkg_manifest")
        || (lower.contains("no package.json") && lower.contains("/"))
    {
        return ImportError {
            command: None,
            title: "No package.json at install-cwd".to_string(),
            detail,
            suggestion: Some(
                "The folder that `install.installCwd` in `statecraft.yaml` \
                 points at has no `package.json`. Correct the relative path \
                 and run `statecraft design-system rebuild <workspace>/<slug>`. \
                 Tip: it should resolve to the directory containing your \
                 lockfile (npm/yarn) or `pnpm-workspace.yaml` (pnpm)."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // pnpm / yarn `catalog:` deps resolve only at workspace root. Match error
    // lines only so progress output containing `catalog:` does not trigger this arm.
    if lower.contains("invalid version: catalog:")
        || lower.contains("unsupported url type \"catalog:\"")
        || lower.contains("err_pnpm_catalog")
        || lower.lines().any(|line| {
            line.contains("catalog:") && (line.contains("err_pnpm") || line.contains("error") || line.contains("err!"))
        })
    {
        return ImportError {
            command: None,
            title: "Catalog dependencies did not resolve".to_string(),
            detail,
            suggestion: Some(
                "`catalog:` dependencies resolve only from the workspace root, \
                 the folder with `pnpm-workspace.yaml`. Set `install.installCwd` \
                 in statecraft.yaml to that folder, for example `..`."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // `workspace:*` protocol; resolves only at workspace root.
    if lower.contains("workspace:") && lower.contains("not found") {
        return ImportError {
            command: None,
            title: "workspace:* dep didn't resolve".to_string(),
            detail,
            suggestion: Some(
                "`workspace:*` refs need the install to run at the \
                 workspace root. Re-run with --install-cwd pointing there."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // pnpm >=9.3 strict packageManager check. Normally disabled via
    // `--config.package-manager-strict=false`, so hitting this implies an older
    // pnpm or a custom `installCommand`. The leading phrase is stable across versions.
    if lower.contains("this project is configured to use") {
        return ImportError {
            command: None,
            title: "Repo's `packageManager` field blocks the override".to_string(),
            detail,
            suggestion: Some(
                "Your manifest forces a package manager that differs from the \
                 repo's `packageManager` field, and pnpm's strict check refused \
                 to run. Statecraft normally disables that check automatically \
                 (`--config.package-manager-strict=false`); if you're using a \
                 custom `install.installCommand`, add that flag to it (or set \
                 `package-manager-strict=false` in `.npmrc`). Otherwise update \
                 pnpm — versions that enforce the check also understand the flag."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // Registry 404 or no-matching-version. In a standalone monorepo subpackage
    // install, this is usually an unpublished internal workspace package.
    if lower.contains("err_pnpm_fetch_404")
        || lower.contains("err_pnpm_no_matching_version")
        || (lower.contains("404") && lower.contains("not found") && lower.contains("registry"))
        || lower.contains("no matching version found for")
    {
        return ImportError {
            command: None,
            title: "A dependency doesn't exist on the registry".to_string(),
            detail,
            suggestion: Some(
                "The failing package (named in the error above) most likely \
                 only exists INSIDE this repo's monorepo workspace — internal \
                 packages with placeholder versions (`^0.0.x`) are never \
                 published, so a standalone subpackage install 404s on them. \
                 Re-run with `--install-cwd <workspace-root>` (the directory \
                 with `pnpm-workspace.yaml` or the root `package.json`'s \
                 `workspaces` field), plus `--workspace-build-cmd` if siblings \
                 must build first. If the package is instead on a private \
                 registry, configure `.npmrc` auth for its scope."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // Yarn Berry's clipanion parser emits "Command not found; did you mean one of:"
    // for invalid subcommands/flags. Check before the missing-binary arm.
    if lower.contains("unknown syntax error")
        || (lower.contains("command not found") && lower.contains("did you mean one of"))
    {
        return ImportError {
            command: None,
            title: "Install command isn't valid for this package manager".to_string(),
            detail,
            suggestion: Some(format!(
                "{pm} ran, then rejected the command line it was given — this is a \
                 syntax problem in `installCommand`, NOT a missing package manager, \
                 and switching package manager will not help. Check the subcommand \
                 and the flag forms against the usage line above. The common one: \
                 Yarn Berry takes `--no-production`, not `--production=false`, and \
                 rejects `--ignore-optional` outright (that is Yarn 1 only)."
            )),
            log_path: None,
        };
    }

    // Package manager store corruption or internal crash. Checked ahead of the
    // missing-binary arm because Node stack traces can include "no such file or
    // directory". Keep in sync with retries in `install_deps` / `run_install_command`.
    if is_package_manager_store_corruption(stderr) {
        return ImportError {
            command: None,
            title: format!("{pm}'s package store is corrupt on this machine"),
            detail: install_failure_excerpt(stderr),
            suggestion: Some(format!(
                "This is NOT a problem with the repo, and NOT a broken {pm} version — the crash                  is in {pm}'s content-addressable store, which every project on this machine                  shares, and it reproduces on every {pm} version. Statecraft's pinned-version                  retry cannot help and neither can any change to the entry, install scoping or                  lockfile flags.\n\n                 Repair the store, then re-run: `{pm} store prune` rebuilds it (it is a cache, so                  nothing is lost beyond the download time). If that doesn't clear it, move the                  store directory aside — `{pm} store path` prints where it is — and let it                  rebuild from scratch.\n\n                 Do NOT add a `packageManager` field to pin a different version to work around                  this: the next version crashes in the same place."
            )),
            log_path: None,
        };
    }
    if is_package_manager_internal_crash(stderr) {
        let lkg = corepack_last_known_good();
        let mut suggestion = format!(
            "This is a broken build of {pm} itself, not a problem with the repo — the stack \
             trace above is inside {pm}'s own code, not in any project file. Statecraft has \
             already retried once with a pinned known-good version and that failed too, so \
             changing the entry, the install scoping or the lockfile flags will not help.\n\n\
             The version is chosen by whatever the machine has cached, not by the repo. The \
             durable fix is to name one: add `\"packageManager\": \"{pm}@<version>\"` to the \
             repo's package.json, which every package manager and Corepack honour."
        );
        if let Some(lkg) = lkg {
            // Name `lastKnownGood.json` directly so the user can reset it.
            suggestion.push_str(&format!(
                "\n\nThis machine's Corepack is pinned by its Last Known Good file, currently \
                 {lkg}. Corepack consults that file ahead of any registry lookup and never \
                 re-checks it, so a version cached once stays pinned indefinitely. \
                 `corepack install -g {pm}@<version>` repoints it; deleting \
                 `lastKnownGood.json` resets it."
            ));
        }
        return ImportError {
            command: None,
            title: format!("`{pm}` crashed inside its own code"),
            detail,
            suggestion: Some(suggestion),
            log_path: None,
        };
    }

    // `packageManager` pin fetched an unexecutable shim (`ENOEXEC`). Checked
    // ahead of the missing-binary arm.
    if lower.contains("enoexec") || lower.contains("exec format error") {
        return ImportError {
            command: None,
            title: format!("`{pm}` could not run the version this repo pins"),
            detail,
            suggestion: Some(
                "The repo's `packageManager` field in `package.json` names a version \
                 the local package manager fetched but cannot execute. Statecraft \
                 already chooses the package-manager version itself and passes \
                 `--config.manage-package-manager-versions=false` to stop the \
                 self-switcher re-fetching, so seeing this means the switcher ran \
                 anyway — most likely from a custom `install.installCommand`, which \
                 takes over the whole install line. Add the same flag there, or set \
                 `install.packageManager` and drop the custom command."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // Package manager binary missing on PATH (spawn ENOENT or shell command-not-found).
    if lower.contains("command not found")
        || lower.contains("no such file or directory (os error 2)")
        || (lower.contains("not recognized") && lower.contains("command"))
    {
        return ImportError {
            command: None,
            title: format!("`{pm}` not installed on this machine"),
            detail,
            suggestion: Some(format!(
                "Statecraft tried to provision {pm} via Corepack and couldn't. \
                 Install Corepack once (`npm install -g corepack && corepack \
                 enable`) — it supplies yarn/pnpm on demand — or install {pm} \
                 directly, then re-run. Or name a different package manager \
                 in `install.packageManager` in `statecraft.yaml`."
            )),
            log_path: None,
        };
    }

    // Registry auth error.
    if lower.contains("e401") || lower.contains("eneedauth") || lower.contains("401 unauthorized")
    {
        return ImportError {
            command: None,
            title: "Registry auth required".to_string(),
            detail,
            suggestion: Some(format!(
                "One of your dependencies lives on a private registry that needs auth. \
                 If the same packages are published on public npm at matching versions — \
                 which is common for a company design system whose `.npmrc` routes its own \
                 scope internally — redirect the scope instead of finding a token:\n\n\
                 \x20 install:\n\
                 \x20   registry:\n\
                 \x20     \"@yourscope\": https://registry.npmjs.org/\n\n\
                 {}\
                 Otherwise set up `.npmrc` (or `.yarnrc.yml` / `bunfig.toml`) with the right \
                 `_authToken` and re-run.",
                // Scoped registry redirects only work on the CLI for npm and pnpm;
                // see `registry_support_warnings`.
                if matches!(
                    PackageManager::from_str_opt(pm),
                    Some(PackageManager::Yarn) | Some(PackageManager::Bun)
                ) {
                    format!(
                        "That key takes a scope for npm and pnpm only — {pm} has no \
                         command-line form for it, so a scoped entry would be ignored. \
                         Either add `install.packageManager: npm` alongside it, or put the \
                         redirect in your repo's own {} instead.\n\n",
                        if pm == "yarn" { "`.yarnrc.yml`" } else { "`bunfig.toml`" },
                    )
                } else {
                    String::new()
                },
            )),
            log_path: None,
        };
    }

    // Yarn 4 `engines.node` mismatch (differs from pnpm's `ERR_PNPM_UNSUPPORTED_ENGINE`).
    if lower.contains("does not satisfy the required version") {
        return ImportError {
            command: None,
            title: "Repo pins a Node version the daemon doesn't have".to_string(),
            detail,
            suggestion: Some(
                "Yarn 4's engines.node check rejected the daemon's Node version. \
                 The stderr above names both the required and the installed \
                 versions. Install the required version via your version manager \
                 (`nvm install <v> && nvm alias default <v>`, `fnm install <v>`, \
                 or `volta install node@<v>`) and restart the tray so it picks \
                 the new Node up. Short-circuit for one-off testing: set \
                 `install.installCommand` in your `statecraft.yaml` to \
                 `PATH=\"$HOME/.nvm/versions/node/v<v>/bin:$PATH\" yarn install`."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // Yarn 1 cache-lookup ENOENT on platform-specific optional deps (e.g.
    // `@rollup/rollup-openbsd-x64` on macOS); `--ignore-optional` works around it.
    if lower.contains(".yarn-tarball.tgz") && lower.contains("enoent") {
        return ImportError {
            command: None,
            title: "Yarn 1 cache miss on a platform-optional dep".to_string(),
            detail,
            suggestion: Some(
                "Yarn 1 tried to download a platform-specific optional dep \
                 (look for `rollup-{os}-{arch}` or similar in the stderr above) \
                 and hit a cache lookup ENOENT — a known Yarn-1 bug. Workaround: \
                 set `install.installCommand: yarn install --ignore-optional` in \
                 your `statecraft.yaml` — `--ignore-optional` skips the \
                 platform-mismatched deps cleanly. Phase 4B of the round-3 \
                 followup auto-applies this for yarn.lock v1 repos."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // npm 11 arborist `Link.matches` crash on mixed root/deduped optional deps.
    // pnpm and yarn do not share arborist and resolve the same tree cleanly.
    if pm == "npm"
        && lower.contains("cannot read properties of null")
        && lower.contains("matches")
    {
        return ImportError {
            command: None,
            title: "npm 11 arborist bug (Link.matches null)".to_string(),
            detail,
            suggestion: Some(
                "This is a known npm 11 bug: arborist's dedup pass crashes \
                 on certain dep trees (typically those that pull rollup's \
                 platform-optional native binaries). Your repo IS installable \
                 — pnpm and yarn don't share arborist and resolve the same \
                 package.json cleanly. Switch the package manager Statecraft \
                 uses for THIS design system by setting \
                 `install.packageManager: pnpm` (or `yarn`) in your \
                 `statecraft.yaml`. Corepack ships with Node 22+ so `pnpm` works \
                 without a separate install. The change only affects \
                 Statecraft's build; your own dev workflow is untouched \
                 unless you commit a lockfile."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // npm 11 `ruleset`-undefined arborist crash on lockfile-less repos.
    // `install_deps` auto-retries this with pnpm, so reaching here means the
    // retry also failed (don't tell the user to switch to pnpm).
    if pm == "npm" && is_npm11_ruleset_bug(stderr) {
        return ImportError {
            command: None,
            title: "npm 11 resolver bug (ruleset undefined)".to_string(),
            detail,
            suggestion: Some(
                "This is a known npm 11 arborist bug — npm crashes resolving \
                 the dep tree before installing anything. Statecraft already \
                 auto-retries this install with pnpm (which doesn't share \
                 npm's resolver); if you're seeing this error, that pnpm \
                 retry ALSO failed — so the problem is no longer npm itself. \
                 Read the install log linked below for pnpm's actual error \
                 (a genuinely missing/unresolvable dependency, a private \
                 registry that needs auth, or a Node-version mismatch are the \
                 usual culprits)."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // EEXIST during link step: stale workspace symlinks in `node_modules/` from
    // a previously aborted install.
    if (lower.contains("eexist") && lower.contains("symlink"))
        || (lower.contains("while persisting") && lower.contains("symlink"))
    {
        return ImportError {
            command: None,
            title: "Stale workspace symlinks in node_modules".to_string(),
            detail,
            suggestion: Some(
                "An EEXIST symlink error during the install's link step usually \
                 means a prior install was aborted partway through and left \
                 stale entries in `node_modules/`. Cleanest fix: `rm -rf \
                 node_modules` in the repo, then re-trigger the build by \
                 touching the entry file. If this keeps happening it indicates \
                 two installs racing — file a bug; the per-slug build lock \
                 should prevent it."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // Postinstall script blew up.
    if lower.contains("elifecycle") || lower.contains("postinstall") {
        return ImportError {
            command: None,
            title: "Postinstall script failed".to_string(),
            detail,
            suggestion: Some(
                "A package's postinstall hook errored. Once you've \
                 finished install manually, set `install.skipInstall: true` \
                 in `statecraft.yaml` and run `statecraft design-system \
                 rebuild <workspace>/<slug>`, so the daemon doesn't try \
                 again."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // pnpm `engines.node` / `engines.pnpm` mismatch.
    if lower.contains("err_pnpm_unsupported_engine") {
        // pnpm names what it wanted, such as `wanted: {"pnpm":"12.3.4"}`. A
        // package-manager pin is not a Node problem.
        if let Some(wanted) = pnpm_wanted_engines(&lower) {
            if let Some(version) = wanted.get("pnpm").filter(|_| !wanted.contains_key("node")) {
                return ImportError {
                    command: None,
                    title: "Repo pins a pnpm version".to_string(),
                    detail,
                    suggestion: Some(
                        if version.chars().all(|c| c.is_ascii_digit() || c == '.') {
                            format!(
                                "The repo's `engines` asks for pnpm {version}. Statecraft does not read `engines`. \
                                 Set `install.packageManager: pnpm@{version}` in statecraft.yaml to run that version."
                            )
                        } else {
                            format!(
                                "The repo's `engines` asks for pnpm `{version}`. Statecraft does not read `engines`. \
                                 Set `install.packageManager` in statecraft.yaml to `pnpm@` followed by an exact \
                                 version in that range."
                            )
                        },
                    ),
                    log_path: None,
                };
            }
        }
        return ImportError {
            command: None,
            title: "Repo pins a Node version the daemon doesn't have".to_string(),
            detail,
            suggestion: Some(
                "This repo's `engines.node` pins a Node major different \
                 from the one the daemon is running on. Install the \
                 expected Node version (e.g. via `fnm install <v>` / \
                 `nvm install <v>` / `volta install node@<v>`) and \
                 restart the tray so it picks the new Node up. The \
                 stderr above shows both the expected and actual \
                 versions."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // Yarn 1 hit a Berry-pinned `packageManager` field when Corepack wasn't enabled.
    if lower.contains("corepack must currently be enabled")
        || (lower.contains("\"packagemanager\"") && lower.contains("corepack"))
    {
        return ImportError {
            command: None,
            title: "Repo's packageManager field needs Corepack".to_string(),
            detail,
            suggestion: Some(
                "This repo's `packageManager` in package.json pins a \
                 modern Yarn (Berry / yarn@4.x) that's only invokable \
                 via Corepack — but the daemon ran the system `yarn`, \
                 which is yarn 1.x. Run `corepack enable` once on this \
                 machine, then restart the tray. The Node distribution \
                 ships Corepack since 16.9 / 14.19."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // Fallthrough: suggest pnpm on npm failures unless the repo pins a package
    // manager or uses `workspace:` deps. (Arborist crashes and broken PM binaries
    // are retried upstream in `ensure_scratch_toolchain`, `install_deps`, and
    // `run_install_command`.)
    let repo_pins_a_package_manager =
        lower.contains("\"packagemanager\"") || lower.contains("workspace:");
    let fallback_suggestion = if pm == "npm" && !repo_pins_a_package_manager {
        "Install failed but didn't match a known pattern. The first \
         8 lines of stderr above usually tell you what's wrong; the \
         full log lives at the path printed below.\n\nIf the demo's \
         package.json installs cleanly with pnpm or yarn outside \
         Statecraft, switch the package manager Statecraft uses by setting \
         `install.packageManager: pnpm` (or `yarn`) in your `statecraft.yaml`. \
         npm 11 on Node 22+ has known resolver bugs that \
         pnpm/yarn don't share; switching is the standard workaround \
         and only affects Statecraft's build."
            .to_string()
    } else if pm == "npm" {
        "Install failed but didn't match a known pattern. The first \
         8 lines of stderr above usually tell you what's wrong; the \
         full log lives at the path printed below.\n\nNote that this repo \
         pins its own package manager (a `packageManager` field, or \
         `workspace:` deps that only pnpm/yarn understand), so switching \
         package managers is NOT the fix here — match what the repo declares."
            .to_string()
    } else {
        "Install failed but didn't match a known pattern. The first \
         8 lines of stderr above usually tell you what's wrong; the \
         full log lives at the path printed below."
            .to_string()
    };
    ImportError {
        command: None,
        title: fallback_title.to_string(),
        detail,
        suggestion: Some(fallback_suggestion),
        log_path: None,
    }
}

/// When `leave_repo_unchanged` is set and `node_modules` is absent, fail before
/// creating the build directory. Reports Node version mismatches first, matching
/// [`install_phase`].
pub(in crate::importer) async fn stop_if_folder_needs_setup(
    spec: &LiveBundleSpec<'_>,
    install_cwd: &Path,
) -> Result<(), ImportError> {
    if !spec.install.leave_repo_unchanged || spec.install.skip_install || has_node_modules(install_cwd) {
        return Ok(());
    }
    let repo_bundler = spec.native.as_ref().is_some_and(|o| o.bundler.is_repo_bundler());
    preflight_node_pin(install_cwd, repo_bundler).await?;
    Err(folder_setup_error_checked(install_cwd, &spec.install).await)
}

/// Install the repo's dependencies for a build. Shared by the built-in bundler
/// and `super::native_build`. Returns warnings to fold into the build output.
pub(in crate::importer) async fn install_phase(
    spec: &LiveBundleSpec<'_>,
    install_cwd: &Path,
    run_install_scripts: bool,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<Vec<BuildWarning>, ImportError> {
    // Re-install when a workspace build command is configured so its
    // devDependencies are present, unless leaving the repo unchanged.
    let force_install_for_workspace_build = spec.install.workspace_build_command.is_some()
        && !spec.install.leave_repo_unchanged
        && !spec.install.skip_install
        && spec.install.install_command.is_none();
    let mut install_warnings: Vec<BuildWarning> = Vec::new();
    // Check Node pin before any install branch (including skip-install and
    // cached node_modules, since later vite/workspace-build spawns use it).
    let repo_bundler = spec.native.as_ref().is_some_and(|o| o.bundler.is_repo_bundler());
    preflight_node_pin(&install_cwd, repo_bundler).await?;
    if spec.install.leave_repo_unchanged && !spec.install.skip_install {
        if !has_node_modules(install_cwd) {
            return Err(folder_setup_error_checked(install_cwd, &spec.install).await);
        }
        tracing::info!(
            "[bundler] leaving {} unchanged — using its installed node_modules",
            install_cwd.display()
        );
        if let Some(cmd) = spec.install.workspace_build_command.as_deref() {
            install_warnings.push(BuildWarning::new(
                "workspace_build_not_run",
                format!(
                    "Statecraft did not run `{cmd}` in {}, so that the folder stays unchanged. \
                     If the build cannot find a file from another package in the workspace, run \
                     `{cmd}` there, then try again.",
                    install_cwd.display()
                ),
            ));
        }
        return Ok(install_warnings);
    }
    // Snapshot working tree around install so unexpected repo writes are warned.
    // Diffed after `LockfileGuard` drops so restored lockfiles aren't reported.
    let repo_writes = RepoWriteProbe::capture(spec.repo_root);
    if spec.install.skip_install {
        // No-op; Vite will fail later if dependencies are missing.
    } else if let Some(cmd) = spec.install.install_command.as_deref() {
        tracing::info!(
            "[bundler] running custom install command in {}",
            install_cwd.display()
        );
        // Custom commands are opaque shell strings, so only the base registry is
        // passed via env vars. Emit scoped-registry warnings keyed on the command's PM.
        if let Some(pm) = cmd.split_whitespace().next().and_then(PackageManager::from_str_opt) {
            install_warnings.extend(registry_support_warnings(&spec.install.registry, pm));
        }
        clear_install_done(install_cwd, &spec.install);
        run_install_command(
            &install_cwd,
            spec.repo_root,
            &spec.scratch,
            cmd,
            &spec.install.registry,
            registry,
        )
        .await?;
        record_install_done(install_cwd, &spec.install);
    } else if force_install_for_workspace_build || !packages_installed(install_cwd, &spec.install) {
        let mut toolchain = resolve_toolchain(install_cwd, &spec.install)?;
        // Route through Corepack if the bare binary is missing; may flip `toolchain.corepack`.
        preflight_package_manager(&mut toolchain, install_cwd).await?;
        tracing::info!(
            "[bundler] running {} install in {} (run_install_scripts={}; force_for_workspace_build={})",
            toolchain.package_manager.binary(),
            install_cwd.display(),
            run_install_scripts,
            force_install_for_workspace_build,
        );
        install_warnings.extend(registry_support_warnings(
            &spec.install.registry,
            toolchain.package_manager,
        ));
        clear_install_done(install_cwd, &spec.install);
        install_deps(
            &install_cwd,
            spec.repo_root,
            &spec.scratch,
            &toolchain,
            run_install_scripts,
            &spec.install.registry,
            registry,
        )
        .await?;
        record_install_done(install_cwd, &spec.install);
    } else {
        tracing::info!(
            "[bundler] skipping install — node_modules already populated at {}",
            install_cwd.display()
        );
    }
    if let Some(w) = repo_write_warning(&repo_writes) {
        install_warnings.push(w);
    }
    Ok(install_warnings)
}

/// Run `install.workspaceBuildCommand`, then verify the entry and path aliases
/// exist. Shared with `super::native_build`.
pub(in crate::importer) async fn workspace_build_phase(
    spec: &LiveBundleSpec<'_>,
    install_cwd: &Path,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    if let Some(cmd) = spec.install.workspace_build_command.as_deref() {
        // When leaving the repo unchanged, skip running the command, but stop if
        // the build entry it produces is missing.
        if spec.install.leave_repo_unchanged {
            if !spec.entry_abs.exists() && spec.entry_source.is_none() {
                return Err(ImportError {
                    command: None,
                    title: FOLDER_SETUP_NEEDED_TITLE.to_string(),
                    detail: format!(
                        "The build entry {} does not exist. `{cmd}` makes it, and Statecraft does not \
                         run that command in your folder without asking. Run this in {}, then try \
                         again:\n\n  {cmd}",
                        spec.entry_abs.display(),
                        install_cwd.display(),
                    ),
                    suggestion: None,
                    log_path: None,
                });
            }
            return Ok(());
        }
        tracing::info!(
            "[bundler] running workspace build command in {}",
            install_cwd.display()
        );
        run_workspace_build_command(&install_cwd, &spec.scratch, cmd, manifest_pm_pin(&spec.install), registry).await?;

        // Deferred entry-existence check (`load_manifest` skips it when
        // `workspaceBuildCommand` is set because the entry may be generated here).
        if !spec.entry_abs.exists() {
            let entry_rel = spec
                .entry_abs
                .strip_prefix(spec.repo_root)
                .unwrap_or(&spec.entry_abs)
                .to_string_lossy()
                .replace('\\', "/");
            return Err(ImportError {
                command: None,
                title: "Build entry missing after the workspace build".to_string(),
                detail: format!(
                    "`{cmd}` finished, but `{entry_rel}` still doesn't exist.",
                ),
                suggestion: Some(format!(
                    "Your `build.entry` points at a build artifact, which is supported — but the \
                     workspace build command has to actually produce it. Check what `{cmd}` writes \
                     (its own vite/tsup/rollup config's `outDir` + output filename, which is often \
                     `.js`/`.cjs` rather than `.mjs`, or a `dist/` under the repo root rather than \
                     the package) and point `build.entry` at that exact path. The build log below \
                     has the command's output."
                )),
                log_path: None,
            });
        }

        // Deferred alias-existence check (skipped in `load_manifest` when
        // `workspaceBuildCommand` is set because aliases may point to generated files).
        for alias in &spec.aliases {
            // Inline aliases are synthesised into scratch and have no path on disk.
            let AliasTarget::Path(alias_path) = &alias.target else {
                continue;
            };
            let resolved = spec.repo_root.join(alias_path);
            if !resolved.exists() {
                return Err(ImportError {
                    command: None,
                    title: format!("Alias `{}` points at nothing", alias.name),
                    detail: format!(
                        "`{cmd}` finished, but `{}` (from `aliases:`) still doesn't exist.",
                        alias_path,
                    ),
                    suggestion: Some(format!(
                        "An alias is allowed to point at a path the workspace build command                          generates — but the command has to actually produce it. Check what                          `{cmd}` writes and point `{}` at that exact path, or drop the alias.                          The build log below has the command's output.",
                        alias.name,
                    )),
                    log_path: None,
                });
            }
        }
    }
    Ok(())
}
