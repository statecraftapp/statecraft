//! Package manager detection, registry/corepack preflight, dependency
//! installation (`install_phase`, `workspace_build_phase`,
//! `stop_if_folder_needs_setup`), and scratch toolchain installation.

use super::*;

// Wall-clock cap on the repo's own dependency install.
//
// This was unbounded (`output_grouped`, i.e. `timeout: None`) while the Vite
// build had a 10-minute cap, so a wedged install was invisible to the daemon:
// only the worker's outer 20-minute SIGKILL fired, with no classification and
// no logs. With a cap here a slow install fails as "the install timed out" and
// leaves `install.log` on disk.
//
// 15 minutes sits below the worker's outer cap (`BUILD_TIMEOUT_MS`, 20 min in
// services/journey-worker/src/dsImport/bundlerRunner.ts) so the daemon always
// wins the race to classify. For scale, a 28-workspace Yarn Berry monorepo
// installs in well under a minute when build scripts are skipped.
pub(super) const INSTALL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15 * 60);

#[derive(Debug, Clone)]
pub struct ToolchainInfo {
    pub node_version: String,
    pub package_manager: PackageManager,
    /// When true, install commands wrap the package-manager binary with
    /// `corepack <pm>` so the project's `package.json#packageManager`
    /// pin (e.g. `yarn@4.14.1`) routes to the right version. Set when
    /// the field is present and Corepack is on PATH; cleared when
    /// the user passes an explicit `--package-manager` override, which
    /// asks for the system binary rather than the pinned version.
    /// Added after mastodon and outline failed: the daemon shelled out to
    /// system yarn 1.x against repos pinning `yarn@4.x`.
    pub corepack: bool,
    /// Exact package-manager version to run, as `corepack <pm>@<version>`.
    /// `None` leaves the choice where it has always been — corepack's Last
    /// Known Good file, or the system binary. Set only from a version in
    /// `install.packageManager`.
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

    /// Lowercase label for the package manager. Used by the importer's
    /// detection report and any other display surface that wants the
    /// "npm" / "pnpm" / "yarn" / "bun" string.
    pub fn as_str(self) -> &'static str {
        self.binary()
    }

    /// Parse a sidecar string (`"npm"` / `"pnpm"` / `"yarn"` / `"bun"`)
    /// case-insensitively. Returns `None` for anything else.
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

/// Daemon-side install configuration captured at `init-live` time and
/// mirrored from the sidecar's four install fields. Pure data: the
/// build loop builds one of these per fire and hands it to
/// [`build_live_bundle`] (which honours it inside `install_deps` and
/// the install short-circuit).
///
/// Mirrors [`crate::live_source::init::InstallConfig`] so the same
/// values flow daemon-wide without re-validating.
#[derive(Debug, Clone, Default)]
pub struct InstallOverrides {
    /// Path *relative to the repo root* (may include `../`) where install
    /// runs. `None` → install runs in the repo root, matching pre-change
    /// behaviour.
    pub install_cwd: Option<String>,
    /// Verbatim install command override. When set, suppresses the other
    /// fields (we shell out to `sh -c "<this>"` from `install_cwd` and
    /// trust the user knows what they're doing).
    pub install_command: Option<String>,
    /// `install.packageManager`. `None` means the `packageManager` field in
    /// package.json decides, and a build that installs fails when that is
    /// missing too. See [`declared_package_manager`].
    pub package_manager: Option<PackageManager>,
    /// Skip the install step entirely (the user manages `node_modules`
    /// themselves; daemon proceeds straight to `vite build`).
    pub skip_install: bool,
    /// Run install lifecycle scripts (`postinstall` etc.). Off by default
    /// to keep arbitrary postinstalls from executing on import; opt in
    /// for repos that need a generated artifact (Nuxt's `.nuxt/`,
    /// patch-package, husky, native rebuilds).
    pub run_install_scripts: bool,
    /// Optional shell command run after install + before `vite build`,
    /// shelled from `install_cwd`. For monorepos that need to build
    /// workspace siblings before the entry can be bundled. See
    /// [`crate::live_source::sidecar::SidecarEntry::workspace_build_command`]
    /// for the full rationale.
    pub workspace_build_command: Option<String>,
    /// Scope → registry URL (issue #278). `default` / `*` sets the base
    /// registry; anything else is treated as a scope. See
    /// [`crate::live_source::manifest::ManifestInstall::registry`].
    pub registry: std::collections::BTreeMap<String, String>,
    /// The version from `install.packageManager: <pm>@<version>`. pnpm and
    /// Yarn run through Corepack at this version. Bun must already be at it.
    pub package_manager_version: Option<String>,
    /// Top-level `env:` from the manifest, set on every process the build
    /// starts (see [`crate::node_manager::register_manifest_env`]).
    pub env: std::collections::BTreeMap<String, String>,
    /// Top-level `node:` from the manifest: the version manager and exact
    /// Node version to build with (see
    /// [`crate::node_manager::register_manifest_node`]).
    pub node: Option<crate::node_manager::NodeBlock>,
    /// Run no command that writes into the repository: no install, no
    /// workspace build and no CSS-engine codegen. Set for every live build by
    /// the sync daemon (see `Manifest::live_build_inputs`) and by `statecraft
    /// publish --leave-repo-unchanged`, which Local mode uses to build the
    /// user's own folder. A folder with no `node_modules` fails with
    /// [`FOLDER_SETUP_NEEDED_TITLE`] and the commands to run. A folder that
    /// has them builds with what is there.
    pub leave_repo_unchanged: bool,
    /// The repository is a clone or copy that Statecraft made, such as the
    /// worker's clone of a repository (`statecraft publish
    /// --statecraft-clone`). Statecraft records each install it finishes there
    /// in [`INSTALL_DONE_MARKER`], and installs again when the record is
    /// missing, so an install that stopped part way is not used. Never set
    /// for the user's own folder: Statecraft writes no record there.
    pub statecraft_clone: bool,
}

/// The file in `node_modules` that records a finished install in a clone
/// Statecraft made. See [`InstallOverrides::statecraft_clone`].
pub const INSTALL_DONE_MARKER: &str = ".statecraft-install-done";

/// Whether the packages in `install_cwd` count as installed. In a clone
/// Statecraft made, that needs the record of a finished install too.
pub(super) fn packages_installed(install_cwd: &Path, install: &InstallOverrides) -> bool {
    has_node_modules(install_cwd)
        && (!install.statecraft_clone || install_cwd.join("node_modules").join(INSTALL_DONE_MARKER).is_file())
}

/// Record a finished install in a clone Statecraft made. Does nothing in any
/// other folder.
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

/// Remove the record before an install in a clone Statecraft made, so an
/// install that stops part way leaves no record behind.
pub(super) fn clear_install_done(install_cwd: &Path, install: &InstallOverrides) {
    if install.statecraft_clone {
        let _ = fs::remove_file(install_cwd.join("node_modules").join(INSTALL_DONE_MARKER));
    }
}

/// What to add to a failed build that used packages Statecraft did not
/// install, such as those in the user's own folder: the install command, in
/// case an earlier install stopped part way. `None` in a clone Statecraft
/// made, when Statecraft installed, or when the install command is not
/// known.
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

/// The package a build error says it cannot find, when no `node_modules`
/// folder from `install_cwd` upwards has it. That is the evidence that the
/// install is missing or stopped part way. `None` for any other error: a
/// relative or absolute path, a package that is installed but not built, or a
/// failure that has nothing to do with packages.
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

/// Add [`packages_not_installed_by_statecraft_hint`] to a failed build, and
/// offer the install command, only when the error names a package that is
/// not installed. Any other failure keeps its own message, because the
/// install would not fix it. Errors about setting up the folder or the
/// package manager already say what to do, so they are left as they are.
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

/// Error title for a build that needs a command run in the user's folder
/// first. The DS-import worker matches on it, so keep it stable.
pub const FOLDER_SETUP_NEEDED_TITLE: &str = "Folder needs setting up";

/// Error title for a build whose package manager is not declared.
pub const PACKAGE_MANAGER_MISSING_TITLE: &str = "Package manager not set";

/// What to add so Statecraft knows the package manager. Shown in every error
/// about a missing package manager.
pub const PACKAGE_MANAGER_MISSING_FIX: &str = "Add `install.packageManager: pnpm` (or npm, yarn, bun) to statecraft.yaml, \
     or set `packageManager` in package.json.";

/// The error for a build that must install packages in `install_cwd` when
/// nothing declares the package manager. Statecraft does not read lockfiles
/// to choose one, and it does not fall back to npm.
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

/// The package manager the repo declares, in this order:
///
/// 1. `install.packageManager` in statecraft.yaml.
/// 2. The `packageManager` field in `<install_cwd>/package.json`.
///
/// Returns the manager, the version given in statecraft.yaml if any, and
/// whether the choice came from package.json. `None` when neither is set.
/// Lockfiles are never read.
pub fn declared_package_manager(
    install_cwd: &Path,
    install: &InstallOverrides,
) -> Option<(PackageManager, Option<String>, bool)> {
    if let Some(pm) = install.package_manager {
        return Some((pm, install.package_manager_version.clone(), false));
    }
    read_package_manager_field(install_cwd).map(|pm| (pm, None, true))
}

/// The install command for `install_cwd`, taken only from what the repo
/// declares: `install.installCommand`, `install.packageManager`, or the
/// `packageManager` field in package.json. `None` when none of those is set.
///
/// pnpm and Yarn declared in package.json run through Corepack, so the command
/// shown is `corepack <pm> install`. Any package manager but Bun declared with
/// a version in `install.packageManager` runs as `corepack <pm>@<v> install`. A bare `yarn` may not be on PATH. That is
/// also why Yarn with `yarnPath` in `.yarnrc.yml` gets `corepack yarn install`.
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

/// Whether a `.yarnrc.yml` in `install_cwd`, or a folder above it, sets
/// `yarnPath`. Yarn reads that file from the folder it runs in and every
/// folder above, so this looks in the same places. The search stops at the
/// first folder with a `.git`, which is the top of the repository.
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

/// Whether [`install_phase`] runs an install in `install_cwd` for these
/// settings. Ignores `leave_repo_unchanged`, which never installs.
pub fn install_will_run(install_cwd: &Path, install: &InstallOverrides) -> bool {
    !install.skip_install
        && (install.install_command.is_some()
            || install.workspace_build_command.is_some()
            || !packages_installed(install_cwd, install))
}

/// Whether `command` runs through Corepack, such as `corepack yarn install`.
pub(super) fn runs_through_corepack(command: &str) -> bool {
    command.split_whitespace().next() == Some("corepack")
}

/// The error for a folder with no `node_modules` in a build that must leave
/// the folder unchanged. It names the folder and the commands to run there.
///
/// `corepack_installed` says whether Corepack runs under the Node this build
/// uses. When the install command needs Corepack and it is missing, the error
/// says so, lists `npm install -g corepack` first, and offers only that
/// command to run, since the install command would fail.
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
    // Only one command is offered to run. A workspace build command is shown,
    // and the user runs it. When Corepack is missing, the install command
    // cannot run, so the offer is `npm install -g corepack`, and only when
    // the declared package manager is one that runs through Corepack.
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

/// [`folder_setup_error`], checking Corepack under the Node this build uses
/// when the install command needs it. Checks only. Installs nothing.
pub(super) async fn folder_setup_error_checked(install_cwd: &Path, install: &InstallOverrides) -> ImportError {
    let needs_corepack = install_command_for(install_cwd, install).as_deref().is_some_and(runs_through_corepack);
    let corepack_installed = !needs_corepack || crate::node_manager::corepack_available_for(install_cwd).await;
    folder_setup_error(install_cwd, install, corepack_installed)
}

/// The toolchain for an explicit `install.packageManager`. With a version,
/// pnpm and Yarn run as `corepack <pm>@<version>`. Bun has no Corepack
/// support, so the installed `bun` must report that version.
pub(in crate::importer) fn explicit_toolchain(
    pm: PackageManager,
    version: Option<&str>,
) -> Result<ToolchainInfo, ImportError> {
    let node_version = probe_node_version()?;
    let Some(version) = version else {
        // An explicit `install.packageManager` with no version means "run
        // this binary".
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

/// Normalise a `install.registry` key to a scope with its leading `@`, or
/// `None` for the base-registry entry. Keys are taken verbatim apart from the
/// `@` being optional, so a manifest may write either `"@nulogy"` or
/// `"nulogy"`.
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
/// npm and pnpm both accept `--registry <url>` for the base and
/// `--@scope:registry=<url>` for a scope; pnpm additionally accepts the
/// `--config.` prefix, and that is the form measured to work against a
/// project `.npmrc` that disagrees. The env-var form does not: setting
/// `npm_config_@scope:registry` had no effect under pnpm with a project
/// `.npmrc` in play, which is what forced `installCommand` on the repo that
/// reported this.
///
/// **Bun takes the base entry only.** `bun --@scope:registry=<url> install`
/// is not a parse error — it is silently ignored, measured against bun 1.2.9:
/// the install went on resolving the scoped package from
/// `registry.npmjs.org`, while `--registry=<url>` reached the URL given. Bun's
/// scoped-registry lever is `[install.scopes]` in `bunfig.toml`, a file in the
/// repo, and Statecraft does not write into the repo it builds. So the scoped
/// entry is dropped here and reported by [`registry_support_warnings`], on the
/// rule that a build which ignores something says so.
///
/// **Yarn takes neither**, and is handled by [`registry_env`]: Berry rejects
/// `--registry` as deprecated and reads `YARN_NPM_REGISTRY_SERVER` instead.
pub fn registry_flags(
    registry: &std::collections::BTreeMap<String, String>,
    pm: PackageManager,
) -> Vec<String> {
    if pm == PackageManager::Yarn {
        return Vec::new();
    }
    let mut out = Vec::new();
    for (key, url) in registry {
        // `--config.` is pnpm's spelling and the one that beats a project
        // `.npmrc`. npm and bun read the plain form.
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

/// Render `install.registry` as environment variables, for the managers whose
/// levers are not flags.
///
/// Yarn only. Berry answers `--registry` with `YN0050: The --registry option
/// is deprecated; prefer setting npmRegistryServer in your .yarnrc.yml file`,
/// and reads `YARN_NPM_REGISTRY_SERVER` from the environment instead
/// (measured against yarn 3.8.3). Yarn Classic has no `--registry` on
/// `install` either but does read npm's `npm_config_registry`, so both are
/// set: each manager ignores the other's.
///
/// The base entry only. Berry's env-var override flattens a setting name to
/// SCREAMING_SNAKE, and `npmScopes` is a *map*, so there is no name for one of
/// its members — `YARN_NPM_SCOPES_<SCOPE>_NPM_REGISTRY_SERVER` is refused
/// outright (`Unrecognized or legacy configuration settings found:
/// npmScopesScopeyNpmRegistryServer`). Expressing it needs `.yarnrc.yml`, a
/// file in the repo. See [`registry_support_warnings`].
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

/// Report the `install.registry` entries this package manager was not given.
///
/// A manifest key that parses, validates, renders into `statecraft.yaml` and
/// then changes nothing is the failure #256 exists to prevent — and the
/// auth-failure suggestion in `classify_install_error` sends people to this
/// exact key, so the silence would land on someone who was following our own
/// advice.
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

/// The toolchain for the package manager the repo declares. See
/// [`declared_package_manager`] for where it comes from. Fails with
/// [`package_manager_missing_error`] when nothing declares one.
///
/// `install.packageManager` runs that binary, or `corepack <pm>@<version>`
/// when it gives a version (see [`explicit_toolchain`]). The `packageManager`
/// field in package.json runs through Corepack when Corepack is on PATH, so
/// the pinned version runs. Without Corepack it runs the system binary.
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

/// `node --version` probe. Every build runs it first, so a missing Node is
/// reported before anything else.
pub fn probe_node_version() -> Result<String, ImportError> {
    match std::process::Command::new("node").arg("--version").output() {
        Ok(out) if out.status.success() => {
            Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
        }
        // A spawn that fails for a reason other than "no such binary" is not a
        // missing Node, and saying it is sends the engineer to install software
        // they already have. The case that showed this: at the
        // launchd-inherited `RLIMIT_NOFILE` of 256, `spawn` returns EMFILE and
        // this arm reported "Node.js not found — install Node 18 or later"
        // against a `node` that was installed and on `PATH`. See
        // `crate::fd_limit`.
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

/// Read the `packageManager` field from `<install_cwd>/package.json` and
/// map it to a `PackageManager` enum. Returns `None` when the file is
/// missing, unparseable, the field is absent, or the package-manager
/// name is not npm, pnpm, yarn or bun. The version part is ignored here:
/// Corepack reads it directly from the same package.json when run from
/// `install_cwd`.
pub(crate) fn read_package_manager_field(install_cwd: &Path) -> Option<PackageManager> {
    let pkg_json_path = install_cwd.join("package.json");
    let content = fs::read_to_string(&pkg_json_path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&content).ok()?;
    let raw = value.get("packageManager")?.as_str()?;
    // Strip the optional `+sha512-...` integrity suffix that Corepack
    // accepts (and pnpm/yarn write) so the leading `<pm>@<v>` parses.
    let spec = raw.split('+').next().unwrap_or(raw);
    let (name, _version) = spec.split_once('@')?;
    PackageManager::from_str_opt(name.trim())
}

/// Probe Corepack at toolchain-detect time. We call `corepack --version`
/// rather than just checking PATH so the result reflects what would
/// actually run when the install fires (caches the answer in the
/// returned `ToolchainInfo`). Failures (binary missing, non-zero exit,
/// IO error) all fall through to "no Corepack", and the system binary
/// runs instead.
pub(super) fn corepack_available() -> bool {
    std::process::Command::new("corepack")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Probe a system `pnpm` on PATH. Used by the npm 11 `ruleset` auto-retry
/// ([`run_repo_pnpm_fallback_install`]), which deliberately prefers the
/// system binary over `corepack pnpm`: empirically, Corepack consumes
/// `COREPACK_ENABLE_STRICT` for its own pm-matching and its bundled pnpm
/// still hard-errors on a repo's npm-pinned `packageManager` field, while
/// system pnpm honours `COREPACK_ENABLE_STRICT=0` and downgrades that to a
/// warning. Same probe shape as [`corepack_available`].
pub(super) fn system_pnpm_available() -> bool {
    std::process::Command::new("pnpm")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Error title for a build that needs Corepack, which is not installed.
pub const COREPACK_MISSING_TITLE: &str = "Corepack is not installed";

/// The error for a build whose package manager runs through Corepack when
/// Corepack is missing. It offers `npm install -g corepack` for the user to
/// choose to run.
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

/// Last-chance gate before [`install_deps`]: make sure the resolved
/// package manager can actually run. npm always ships with Node, but
/// yarn/pnpm/bun may be absent, and a newer Node may not bundle Corepack to
/// run them (nvm's Node 26 ships only node/npm/npx). When the bare binary
/// won't run under the build's Node, the install goes through
/// `corepack <pm> install` (which `install_deps` already knows how to do once
/// `corepack == true`).
///
/// Statecraft does not install Corepack. When the install needs it and it is
/// missing, the build stops with [`corepack_missing_error`].
pub(super) async fn preflight_package_manager(
    toolchain: &mut ToolchainInfo,
    install_cwd: &Path,
) -> Result<(), ImportError> {
    let pm = toolchain.package_manager;
    // npm ships with Node, unless a version is declared: `npm@<v>` runs
    // through Corepack, so Corepack is checked for it too.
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

/// Whether `<bin> --version` runs successfully under the Node
/// [`node_manager::build_command`] selects for `install_cwd`. Distinct
/// from [`corepack_available`] (which probes the daemon's global PATH):
/// this honours a repo's Node pin, so a binary that only exists under the
/// pinned Node is still found.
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
    // An empty `node_modules/` (left over from a previous `rm -rf` that
    // hit a permission glitch, or a fresh `mkdir node_modules` someone
    // ran by mistake) should not short-circuit install: it is
    // indistinguishable from "missing" for our purposes. npm writes
    // `.package-lock.json` and pnpm writes `.modules.yaml` when an install
    // finishes. pnpm creates `.pnpm/` when it starts, so a failed pnpm install
    // leaves `.pnpm/` alone, which must not count as installed.
    let has_lock = nm.join(".package-lock.json").exists() || nm.join(".modules.yaml").exists();
    if !has_lock {
        // No lockfile-derived marker. Fall back to "any non-dot entry".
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


/// Process-global mutex serialising scratch-toolchain `npm install`
/// invocations. The scratch pkg.json is identical across slugs (vite +
/// plugin-react/vue + tsconfig-paths + sass-embedded), and concurrent
/// installs all hit `~/.npm` cache: npm's cache locking isn't robust
/// enough for our N-builds-at-once shape. Round-2 onboarding observed
/// transitive `ETARGET nanoid@3.3.12` errors during simultaneous
/// installs that disappeared when the same scratch dir's install ran
/// solo. Serialising trades parallelism for reliability; the per-call
/// cost stays small after the first install warms `~/.npm`. (The user-
/// repo install path in `install_deps` isn't serialised: pnpm and
/// yarn-Berry have their own content-addressed stores that handle
/// concurrency cleanly, and only npm benefits from this.)
pub(super) fn scratch_install_mutex() -> &'static Mutex<()> {
    static MUTEX: OnceLock<Mutex<()>> = OnceLock::new();
    MUTEX.get_or_init(|| Mutex::new(()))
}

/// Where Statecraft keeps its own build tools for builds in the user's own
/// folder: `~/.statecraft/build-toolchains/<key>/`, one folder for each
/// distinct scratch `package.json`.
pub(crate) fn shared_toolchain_root() -> Result<PathBuf, ImportError> {
    crate::auth::state_dir()
        .map(|d| d.join("build-toolchains"))
        .map_err(|e| ImportError::plain("Couldn't find Statecraft's data folder", format!("{e:#}")))
}

/// The npm that installs Statecraft's own build tools: Vite, its plugins
/// and `build.extraPackages`. These are Statecraft's tools, not the
/// repository's, so the repository's package manager is never used, and no
/// npm is picked from the user's PATH when Statecraft carries its own:
///
/// - inside the desktop app, the npm beside the Node the app carries;
/// - otherwise the `npm` on PATH, which belongs to the Node Statecraft
///   itself runs on: the team server's image, or the Node a CLI on its own
///   was installed with.
pub(crate) fn statecraft_npm() -> PathBuf {
    match crate::local_stack::bundled_node_bin_dir() {
        Some(bin) if bin.join("npm").is_file() => bin.join("npm"),
        _ => PathBuf::from("npm"),
    }
}

/// The Corepack beside the Node the desktop app carries, when there is one.
pub(super) fn statecraft_corepack() -> Option<PathBuf> {
    crate::local_stack::bundled_node_bin_dir()
        .map(|bin| bin.join("corepack"))
        .filter(|p| p.is_file())
}

/// Where the build tools for a scratch are installed.
#[derive(Debug, Clone, Copy)]
pub(crate) enum ToolchainHome<'a> {
    /// In the scratch's own `node_modules`. Used for the worker's clones
    /// and copies, which are Statecraft's own folders.
    InScratch,
    /// In a folder under this root, outside the user's folder. The scratch
    /// gets a `node_modules` link to it. Used for builds in the user's own
    /// folder, so no package is installed there.
    Shared(&'a Path),
}

/// The folder name for a toolchain: the start of the sha256 of its
/// `package.json`, so builds that need the same tools share one install.
pub(super) fn toolchain_key(package_json: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(package_json.as_bytes());
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// A shared toolchain not used for this long is deleted.
pub(super) const SHARED_TOOLCHAIN_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(30 * 24 * 60 * 60);
/// An install folder left this long by a stopped install is deleted.
pub(super) const SHARED_TOOLCHAIN_STAGING_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// Install the build toolchain (Vite, the framework plugin and
/// `build.extraPackages`) for `scratch`, and make it resolvable from the
/// scratch as `scratch/node_modules`.
///
/// Uses Statecraft's own npm ([`statecraft_npm`]) because the scratch is a
/// stand-alone tree with its own package.json: the enclosing repo's pnpm
/// workspaces or yarn linking must not engage. The user's components still
/// resolve their deps via Node's upward search into the repo's own
/// `node_modules/`.
///
/// With [`ToolchainHome::Shared`], the install runs in Statecraft's data
/// folder and the scratch gets only a link, so nothing is installed in the
/// user's folder.
pub(super) async fn ensure_scratch_toolchain(
    scratch: &Path,
    // `build.extraPackages`. These are merged into the scratch
    // `package.json`, so a failure here is not necessarily ours (issue #263).
    extra_packages: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
    home: ToolchainHome<'_>,
) -> Result<(), ImportError> {
    match home {
        ToolchainHome::InScratch => {
            // See `install_toolchain_in` for why the marker is compared.
            if toolchain_matches_marker(scratch) {
                return Ok(());
            }
            // Hold the mutex for the full duration of `npm install`; see the
            // doc comment on `scratch_install_mutex` for why.
            let _guard = scratch_install_mutex().lock().await;
            if toolchain_matches_marker(scratch) {
                return Ok(());
            }
            install_toolchain_in(scratch, extra_packages, registry).await
        }
        ToolchainHome::Shared(root) => ensure_shared_toolchain(scratch, root, extra_packages, registry).await,
    }
}

/// [`ToolchainHome::Shared`]: install the scratch's `package.json` into
/// `root/<key>/` unless that folder already holds it, then link
/// `scratch/node_modules` to its `node_modules`.
///
/// The install runs in a new folder under `root` and is renamed into place
/// only when it succeeds, so another build, or another Statecraft process,
/// never sees a half-installed toolchain.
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
                // Another Statecraft process installed the same tools first.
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

/// Point `scratch/node_modules` at `target`. A real `node_modules` folder an
/// older build installed in the scratch is removed first. The scratch is
/// Statecraft's own folder, so this removes nothing of the user's.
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
    let made = std::os::windows::fs::symlink_dir(target, &link);
    made.map_err(failed)
}

/// Delete shared toolchains not used for [`SHARED_TOOLCHAIN_MAX_AGE`], and
/// install folders a stopped install left behind. `keep` is never deleted.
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

/// Install the toolchain from `dir/package.json` into `dir/node_modules`,
/// with the auto-retries below, and stamp the marker when it succeeds.
///
/// The marker matters. A bare "does .bin/vite exist?" check missed the case
/// where the user flipped `tailwindMode: none → v4` via `live update`: the
/// next build wrote a new package.json with `@tailwindcss/vite` as a devDep,
/// but the cached node_modules from the pre-flip build was still there and
/// the install was skipped, making the build fail with `Cannot find package
/// '@tailwindcss/vite'` (caught smoke-testing the Plane fix, 2026-05). The
/// current package.json is compared against a marker file written after the
/// last successful install; equal → cached; differ → reinstall.
pub(super) async fn install_toolchain_in(
    scratch: &Path,
    extra_packages: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    let output = run_scratch_npm_install(scratch, registry, false).await?;
    if !output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        // Auto-retry on ENOTEMPTY rmdir: npm hits this when a previous
        // install left behind directories that the new dep layout
        // expects empty (Affine round-7: previous round's `rxjs/dist/
        // cjs/internal/ajax` survived into a fresh install that wanted
        // to remove it). Recover by wiping `node_modules` +
        // `package-lock.json` and re-running once. Distinct from the
        // generic "transient install failure" hint we'd otherwise emit
        // because this one is deterministically fixable without user
        // action.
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
            // Retry also failed. Fall through to the original error
            // path with the retry's stderr so the user sees the
            // most recent failure.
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
        // Auto-recover from npm's rollup-native `Invalid Version` arborist
        // bug by retrying the scratch toolchain install with pnpm (which
        // doesn't share npm's arborist resolver). The scratch
        // `package.json` is package-manager-agnostic: all plain semver
        // pins, no lockfile, so pnpm installs it cleanly and still
        // produces `node_modules/.bin/vite` (what `toolchain_matches_marker`
        // keys on). Mirrors the ENOTEMPTY wipe-and-retry above. No agent /
        // repo config can fix this signature (the scratch install is
        // hardcoded to npm), so the retry is the only recovery short of a
        // manual report.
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
        // Auto-retry on ETARGET ("No matching version found"): npm resolved a
        // pinned dependency against a stale or mid-propagation packument
        // cache, most often right after a fresh `vue` patch publish, where
        // the lockstep `@vue/compiler-*` siblings haven't propagated yet
        // (#177). The exact-version compiler pin makes this rare, but a
        // stale local cache can still miss a just-published exact version.
        // Wipe the lock (so npm re-resolves rather than trusting a lock that
        // pins the unfound version) and retry once with `--prefer-online` to
        // force fresh registry metadata. Unlike the arborist/ENOTEMPTY bugs
        // this is genuinely transient, so the retry frequently succeeds.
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
    // Stamp the marker so the next build can short-circuit. Best-effort:
    // a failed stamp just means the next build re-checks via the slow
    // path (full `npm install`), which is still correct.
    let _ = write_toolchain_marker(scratch);
    Ok(())
}

/// Verify the engine's `host_peer_deps` exist in `<install_cwd>/node_modules/`.
///
/// Called after `install_deps` (the user's repo install) and before
/// `vite build`. The peers are packages whose lookup is anchored at
/// `install_cwd` rather than the scratch: for Macaron this includes
/// `@macaron-css/core` (user-declared, plus its transitive
/// `@vanilla-extract/css`) and `@babel/preset-typescript` (userland
/// peer the demo author has to add directly). A missing peer at this
/// stage means the user's `npm install` either failed silently or the
/// package isn't declared in their `package.json`; either way, surface
/// it now with a clean remediation rather than letting vite fail later
/// with a misleading engine-config error.
///
/// Returns `Ok(())` for engines with no `host_peer_deps` (the common
/// case: most engines resolve everything relative to their own plugin
/// location in the scratch).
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
        // `package.json` presence is the canonical "this package is
        // installed" signal. Don't trust the directory alone: some
        // partial-install failure modes leave an empty dir behind.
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
             relative to your demo, not Statecraft's scratch toolchain), \
             but they aren't there:\n\n{missing_list}\n\nThis usually \
             means your demo's `npm install` failed partway, or your \
             `package.json` doesn't declare every peer the engine needs.",
            install_cwd.display(),
            engine.id,
        ),
        suggestion: Some(format!(
            "Add the missing package{} to your demo's `package.json` (if \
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

/// Spawn the scratch-toolchain `npm install` and capture its output.
/// Extracted so the `ENOTEMPTY` retry path can re-run the exact same
/// command without duplicating the args.
pub(super) async fn run_scratch_npm_install(
    scratch: &Path,
    registry: Option<&Arc<BuildProcessRegistry>>,
    prefer_online: bool,
) -> Result<std::process::Output, ImportError> {
    // `--prefer-offline` (default) uses the local packument cache when
    // present, which is fast and correct for the warm case. `--prefer-online`
    // forces a fresh metadata fetch, used only by the ETARGET auto-retry,
    // where the cause is a stale-cache or mid-propagation view of a
    // just-published version (#177).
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

/// Spawn the scratch-toolchain install using pnpm instead of npm.
/// Used only as the auto-recovery path when the npm install hits the
/// rollup-native "Invalid Version" arborist bug (see
/// [`is_npm_arborist_invalid_version`]): pnpm doesn't share npm's
/// arborist resolver and installs the same scratch `package.json`
/// cleanly. Prefers `corepack pnpm` (matching the user-repo install path)
/// so we don't depend on a globally-installed pnpm shim.
///
/// Deliberately runs under the daemon's / container's Node (no
/// `node_manager` wrapping): like `run_scratch_npm_install`, this installs
/// Statecraft's own Vite toolchain, which only has to run under the
/// repo-pinned Node when `vite build` later executes. The install step
/// itself is Node-version-agnostic, the same seam as the npm scratch install.
pub(super) async fn run_scratch_pnpm_install(
    scratch: &Path,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<std::process::Output, ImportError> {
    let mut cmd = if let Some(corepack) = statecraft_corepack() {
        let mut c = Command::new(corepack);
        c.arg("pnpm");
        c
    } else if corepack_available() {
        let mut c = Command::new("corepack");
        c.arg("pnpm");
        c
    } else {
        Command::new("pnpm")
    };
    // pnpm has no `--no-audit` / `--no-fund` (it neither audits nor solicits
    // funding by default), so the flag set is narrower than npm's. Mirrors
    // the user-repo pnpm branch in `run_install`.
    cmd.args(["install", "--prefer-offline", "--ignore-scripts"])
        .current_dir(scratch)
        // Stop Corepack blocking on stdin when it needs to download the
        // pnpm version: the daemon has no stdin to answer the prompt.
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    output_grouped(cmd, registry).await.map_err(|e| {
        ImportError::plain(
            "Couldn't spawn `pnpm install` for the build toolchain",
            format!("{e}"),
        )
    })
}

/// Re-run the repo install with pnpm after npm hit the npm 11 `ruleset`
/// resolver bug ([`is_npm11_ruleset_bug`]). The repro repo (`primer/react`,
/// lockfile-less, `packageManager: npm@11`) pins npm, so the hard part is
/// getting pnpm to run at all against that field (sibling issue #170's "This
/// project is configured to use npm" hard error).
///
/// The knob is the env var `COREPACK_ENABLE_STRICT=0`: pnpm's
/// `package-manager-strict` setting defaults to
/// `process.env.COREPACK_ENABLE_STRICT !== "0"`, so setting it to `0`
/// downgrades the hard error to a warning and lets pnpm install.
///
/// This prefers system `pnpm` over `corepack pnpm`, unlike
/// [`run_scratch_pnpm_install`]. Verified with pnpm 10.33 against an
/// npm@11-pinned package.json: `corepack pnpm` consumes
/// `COREPACK_ENABLE_STRICT` for its own pm-matching and its bundled pnpm still
/// hard-errors on the field, even with `COREPACK_ENABLE_PROJECT_SPEC=0`, while
/// system pnpm honours the var and installs cleanly. Corepack is a last resort
/// when no system pnpm is on PATH.
///
/// The strict-check bypass lives only here, in the auto-retry path. The
/// explicit `install.packageManager` override path is left untouched (#170 is
/// tracked separately).
///
/// Routes through `node_manager::build_command` so the repo's Node-version
/// pin is honoured, matching the primary install path in [`install_deps`].
pub(super) async fn run_repo_pnpm_fallback_install(
    install_cwd: &Path,
    run_install_scripts: bool,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<std::process::Output, ImportError> {
    let mut cmd = if system_pnpm_available() {
        crate::node_manager::build_command("pnpm", install_cwd)
    } else {
        // Best-effort fallback: corepack's bundled pnpm tends to ignore
        // COREPACK_ENABLE_STRICT (see doc above), but it's better than not
        // attempting the retry when no system pnpm exists.
        let mut c = crate::node_manager::build_command("corepack", install_cwd);
        c.arg("pnpm");
        c
    };
    cmd.current_dir(install_cwd)
        .args(["install", "--prefer-offline"])
        // pnpm's `package-manager-strict` defaults to
        // `COREPACK_ENABLE_STRICT !== "0"`; `0` turns the repo's npm-pinned
        // `packageManager` field from a hard error into a warning so the
        // fallback can run (#170 wall).
        .env("COREPACK_ENABLE_STRICT", "0")
        // For the corepack last-resort branch: ignore the field for version
        // selection and don't block on a download prompt (no-ops for system
        // pnpm).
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

/// Which (if any) auto-recovery the daemon already attempted before
/// giving up on the scratch-toolchain install. Threaded into
/// [`toolchain_install_error`] so the surfaced suggestion accurately
/// describes what's already been tried (and isn't worth the engineer's
/// time to redo).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ScratchRetryContext {
    /// First failure: no auto-recovery attempted yet.
    None,
    /// Already wiped node_modules + lockfile and re-ran npm after an
    /// ENOTEMPTY rmdir error; this is the second npm failure.
    AfterEnotempty,
    /// Already auto-retried with pnpm after npm hit the rollup-native
    /// "Invalid Version" arborist bug; this is the pnpm failure.
    AfterNpmBugPnpm,
    /// Already wiped the lockfile and re-ran npm with `--prefer-online`
    /// after an ETARGET; this is the second (post-refresh) failure.
    AfterEtarget,
}

/// Compose the user-facing `ImportError` for a scratch-toolchain
/// install failure. Tailors the suggestion to the failure signature and
/// to which auto-recovery (if any) already ran, so the engineer / agent
/// isn't told to "try again" when retrying can't possibly help.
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

    // The rollup-native "Invalid Version" arborist bug is not transient and
    // is not fixable by any repo / agent config. The scratch toolchain
    // install is Statecraft's own, and it always starts with npm (the
    // user's `install.packageManager` governs only the repo install).
    // Give it a distinct, stable title and an explicit "don't retry, this is
    // ours" suggestion so the DS-import agent stops retrying and reports
    // accurately instead of mislabeling it as transient infrastructure.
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

    // ETARGET ("No matching version found") is a transient class, not the
    // permanent toolchain-bug class below, so it gets its own title and a
    // "this can clear on its own" suggestion. The daemon already auto-retried
    // once with `--prefer-online` (fresh metadata) before reaching here, so a
    // surviving ETARGET means either the registry is still mid-propagation
    // (wait and retry) or an explicit `--vue-version` was set to a version
    // that isn't actually published. Retrying is not wasted effort here:
    // once the registry settles, a re-run succeeds.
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

    // ERESOLVE with `extraPackages` declared. The generic arm below says no
    // manifest change can fix a scratch-install failure, true when the
    // scratch `package.json` is entirely ours, and false the moment the author
    // declares `extraPackages`, because those entries are merged into that
    // very file, last, so they win (issue #263). `insub/shadcn-nuxt-starter`
    // pinned `unocss@0.61.5` against the `vite@7.3.6` we install beside it;
    // removing the entry fixed the build the generic text said was unfixable.
    // It matters more than a wording slip: `bundlerRunner.ts` reads the
    // generic title as "stop, do not touch proposed_config", so the DS-import
    // agent gave up on a one-line manifest edit. Hence a distinct title.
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

    // The two claims below are only true when the scratch `package.json` is
    // entirely Statecraft's, i.e. when the author declared no
    // `extraPackages`. Stated unconditionally they told the author (and the
    // DS-import agent) to stop looking at the one file that could fix it.
    let mut suggestion = if extra_packages.is_empty() {
        String::from(
            "The bundler couldn't install its OWN Vite toolchain into the build scratch \
             dir — this is Statecraft's own toolchain (the scratch `package.json` is \
             all plain semver pins, install hardcoded to npm), NOT your repo's \
             dependencies. No `statecraft.yaml` / `proposed_config` change can fix it \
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

/// True when the install stderr indicates an `ENOTEMPTY` from `rmdir`,
/// npm's "I tried to clean up a directory but it wasn't empty"
/// shape. Matching both the textual code and the `errno -66` form
/// because npm's logging style has shifted between versions.
pub(super) fn is_enotempty_rmdir(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("enotempty") && (lower.contains("rmdir") || lower.contains("errno -66"))
}

/// True when the install stderr is an npm `ETARGET`, "No matching version
/// found for <pkg>@<range>". This is the transient registry-propagation /
/// stale-cache class (#177): the version exists on the registry but npm's
/// view (local cache or a mid-propagation mirror) hasn't caught up. Matched
/// on either the error code or the message text, since npm's wording has
/// shifted across versions.
pub(super) fn is_etarget(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("etarget") || lower.contains("no matching version found")
}

/// True when the install stderr is an npm `ERESOLVE`, a peer-dependency
/// conflict npm couldn't reconcile. Unlike every other signature in this
/// file, an ERESOLVE in the scratch install can be the author's fault:
/// `build.extraPackages` entries are merged into the scratch `package.json`
/// last, so an entry pinned against the wrong major conflicts with the Vite
/// we install beside it (issue #263, `insub/shadcn-nuxt-starter`:
/// `unocss@0.61.5` against `vite@7.3.6`). Matched on the code and the message
/// text, since npm prints both.
pub(super) fn is_eresolve(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("eresolve") || lower.contains("could not resolve dependency")
}

/// True when the install stderr is npm's rollup-native "Invalid Version"
/// arborist bug: npm 11 (and adjacent versions) on Node 22+ chokes
/// resolving rollup's platform-specific optional native packages
/// (`@rollup/rollup-<platform>`) and emits a bare `npm error Invalid
/// Version:` with an empty version string. pnpm/yarn don't share
/// arborist and install the same tree cleanly, so the scratch-toolchain
/// install auto-recovers by retrying with pnpm.
///
/// We require the `invalid version` text plus either an arborist/rollup
/// tell or the bare empty-version signature, so we don't misfire on
/// unrelated "invalid version" strings, notably the pnpm `catalog:`
/// protocol error, which we explicitly exclude.
///
/// The bare-empty-version branch matters because npm's default loglevel
/// routes the arborist/rollup stack to the debug log file, not stderr:
/// all stderr carries is `npm error Invalid Version:` with nothing after
/// the colon. semver only throws an empty-string `Invalid Version` on the
/// rollup-native `canDedupe` path, so the bare form is itself a sufficient
/// tell once `catalog:` is excluded.
pub(super) fn is_npm_arborist_invalid_version(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    if !lower.contains("invalid version") {
        return false;
    }
    // Disjoint pnpm-only failure that also mentions "version"; never
    // treat it as the npm arborist bug.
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
    // Bare empty-version signature: a line whose remainder after
    // `invalid version:` is empty/whitespace. This is the form that
    // actually reaches stderr at npm's default loglevel: genuine
    // user-dep errors name the bad version after the colon.
    lower
        .lines()
        .filter_map(|line| line.split_once("invalid version:"))
        .any(|(_, rest)| rest.trim().is_empty())
}

/// True when stderr carries npm 11's `ruleset`-undefined arborist crash:
///
/// ```text
/// npm error Cannot read properties of undefined (reading 'ruleset')
/// ```
///
/// A second npm-11 resolver bug (distinct from the `Link.matches` null
/// crash classified in [`classify_install_error`] and the rollup-native
/// `Invalid Version` bug in [`is_npm_arborist_invalid_version`]) that
/// fires on lockfile-less repos pinning `packageManager: npm@11`. npm
/// exits non-zero before installing anything; pnpm/yarn don't share
/// arborist and resolve the same `package.json` cleanly. The repo
/// install auto-recovers by retrying with pnpm; see the retry branch in
/// [`install_deps`]. Single source of truth for the signature so the
/// classifier arm and the retry gate can't drift.
pub(super) fn is_npm11_ruleset_bug(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("cannot read properties of undefined") && lower.contains("ruleset")
}

/// True when the cached scratch `node_modules` matches the
/// `package.json` we just wrote. Compared via a marker file containing
/// the package.json contents at last successful install: equality
/// means the install can be skipped. Returns false on any I/O error,
/// missing file, or content mismatch (all of which force a fresh
/// install, which is the safe direction).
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

/// Write the marker file recording which `package.json` content the
/// current `node_modules` was installed from. Called only after a
/// successful `npm install`.
pub(super) fn write_toolchain_marker(scratch: &Path) -> std::io::Result<()> {
    let pkg = fs::read_to_string(scratch.join("package.json"))?;
    fs::write(scratch.join(".toolchain-pkg-json.cache"), pkg)
}

/// Turn a [`crate::node_manager::NodeProblem`] into the build error.
/// `install_cwd` is the folder the build runs in, where the offered command
/// runs too.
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
        // The same command is offered to run, in the build's folder.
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

/// Pre-flight Node-version gate, run once per build before the install
/// dispatch, so it covers every install mode: default install, custom
/// `installCommand`, `--skip-install`, and the shortcut for an already
/// populated `node_modules`. The wrapped `vite build` and workspace-build
/// spawns downstream need the right Node in all of those branches.
///
/// See [`crate::node_manager::choose_node`]. Only the `node:` block of
/// statecraft.yaml is read: without one, the running Node is used. With one,
/// the running Node is used when it is that version. Otherwise the block's
/// manager runs its exact version, if that version is installed. Every other
/// case stops the build with a message naming what to do. Nothing here
/// installs Node.
pub(super) async fn preflight_node_pin(
    install_cwd: &Path,
    repo_bundler: bool,
) -> Result<(), ImportError> {
    let setting = match crate::node_manager::choose_node_for(install_cwd) {
        Ok(crate::node_manager::NodeChoice::Running) => return Ok(()),
        Ok(crate::node_manager::NodeChoice::Manager(s)) => s,
        Err(problem) => return Err(node_problem_error(&problem, install_cwd)),
    };
    // The `node:` version is what the build runs under. With the repo's own
    // bundler, only Statecraft's build driver has a floor of its own. The
    // built-in bundler uses Vite 7, which has a higher floor.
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

/// Parse the major version from `yarn --version` stdout (`"1.22.19"` → `1`,
/// `"3.6.4"` → `3`). Takes the first non-empty line; `None` when unparseable.
pub(super) fn parse_yarn_major(version_output: &str) -> Option<u32> {
    let line = version_output
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())?;
    line.split('.').next()?.parse::<u32>().ok()
}

/// Ask the actual yarn binary its major version, invoked exactly the way the
/// install will (Corepack vs direct, from `install_cwd`, with the same
/// download-prompt suppression). This is the "ask, don't guess" replacement for
/// the old lockfile-header / `.yarnrc.yml` heuristics (#179 A2): only Yarn 1
/// (Classic) both needs and accepts `--ignore-optional`; Yarn 2+ (Berry)
/// rejects it. A lockfile or repo marker can lie about which yarn actually
/// runs (neo-brutalism ships a v1-format lockfile but the installed yarn is
/// Berry); only the binary itself can't. Returns `None` when yarn can't be run
/// or its output is unparseable; callers treat that as "unknown, add no
/// Classic-only flags", so the install then fails for the real reason (e.g.
/// yarn-not-on-PATH) rather than on a bogus flag.
///
/// **`pinned` is not optional context, it is the answer.** Issue #294 pins
/// yarn classic for a v1 lockfile, and the install then runs
/// `corepack yarn@1.22.22`. Asking a bare `corepack yarn` its version resolves
/// through the Last Known Good file instead — the exact Berry 3.8.3 the pin
/// exists to displace — so the probe reported 3 for an install about to run 1,
/// which skips `--ignore-optional` and `--pure-lockfile` and passes
/// `--mode=skip-build` to a binary that rejects it. The pin *is* the version
/// that will run, so it is read directly; the binary is only asked when nothing
/// pinned one, and a pin we cannot parse falls through to asking that pin.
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
        // Same spec the install will use, so the two cannot disagree.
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

/// Bound on the pre-install toolchain probe. The probe runs the same package
/// manager the install is about to run, so through a cold corepack shim it can
/// trigger a download: work the install would do anyway, just moved earlier.
/// It is still bounded, because a diagnostic must never be the thing that hangs
/// a build.
pub(super) const TOOLCHAIN_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);

pub(super) const TOOLCHAIN_PROBE_SCRIPT: &str = r#"
b=$(command -v __PM__ 2>/dev/null || true)
printf 'bin=%s\n' "$b"
if [ -n "$b" ]; then printf 'real=%s\n' "$(readlink -f "$b" 2>/dev/null || echo "$b")"; fi
printf 'version=%s\n' "$(__PM__ --version 2>/dev/null | tail -1)"
"#;

/// Read corepack's Last Known Good file, which decides which package-manager
/// version runs when a repo pins none.
///
/// Corepack resolves in three steps: this file if it exists, then its own
/// bundled default if `COREPACK_DEFAULT_TO_LATEST=0`, then whatever the npm
/// registry currently calls `latest`. Step one never re-checks, so a version
/// cached once stays pinned indefinitely. One machine ran a pnpm build with a
/// crashing `doFetchToStore` for eleven weeks after it had been superseded.
///
/// This only reads the file. Editing it would change the package manager for
/// every other project on the machine, and concurrent builds are not serialised
/// against each other.
pub(super) fn corepack_last_known_good() -> Option<String> {
    let base = std::env::var_os("COREPACK_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .map(|h| PathBuf::from(h).join(".cache").join("node").join("corepack"))
        })?;
    let raw = fs::read_to_string(base.join("lastKnownGood.json")).ok()?;
    // Collapse to one line: this lands in a log header.
    Some(raw.split_whitespace().collect::<Vec<_>>().join(" "))
}

/// Answer "which package-manager build is about to run, and who chose it?"
/// before running it.
///
/// Nothing used to record this. The name (`pnpm`) comes from the lockfile, but
/// the version behind that name is corepack's business, and until a build
/// crashed inside pnpm's own code the only trace of which version had run was a
/// path buried in a stack frame. The most useful line here is the resolved
/// path: a corepack shim and a real binary of the same name behave very
/// differently when the version is wrong, and they routinely sit one PATH entry
/// apart.
///
/// Resolution goes through `build_sh_command` so the PATH assembly matches the
/// one the install will use. The daemon's own PATH answers a different question
/// whenever the repo pins a Node version. Best-effort throughout: every failure
/// degrades to a shorter string rather than an error.
pub(super) async fn probe_toolchain_provenance(bin: &str, install_cwd: &Path) -> String {
    let mut out = String::new();
    // `bin` is a fixed binary name from `PackageManager::binary()`, or a token
    // the caller has already checked against that set, never a user string.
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
    // A corepack shim takes its version from the Last Known Good file rather
    // than from the binary on disk, so this one bit decides where to look when
    // the version is wrong.
    if real.contains("corepack") || resolved.contains("corepack") {
        out.push_str("  (corepack shim — the version above comes from corepack, not this file)\n");
        if let Some(lkg) = corepack_last_known_good() {
            out.push_str(&format!("  corepack lastKnownGood.json: {lkg}\n"));
        }
    }
    out
}

/// The package-manager version the daemon falls back to when the one the
/// environment chose turns out to be a broken build (see
/// [`is_package_manager_internal_crash`]).
///
/// Deliberately not required to match the worker image's corepack pin. This is
/// only a retry target, and coupling the two would invent a sync burden with no
/// payoff. The versions here are exact rather than ranges: an exact spec
/// resolves out of corepack's on-disk cache, while a range re-hits the
/// registry on every retry and so defeats the point on the machine least
/// likely to have a healthy network.
pub(super) const KNOWN_GOOD_PNPM: &str = "11.23.0";
pub(super) const KNOWN_GOOD_YARN: &str = "4.18.0";

pub(super) fn known_good_version(pm: PackageManager) -> Option<&'static str> {
    match pm {
        PackageManager::Pnpm => Some(KNOWN_GOOD_PNPM),
        PackageManager::Yarn => Some(KNOWN_GOOD_YARN),
        // npm ships with Node, so there is no separate version for corepack to
        // have chosen badly; its own crash signatures already have dedicated
        // handling (`is_npm_arborist_invalid_version`, `is_npm11_ruleset_bug`).
        // bun is a single static binary with no corepack path at all.
        PackageManager::Npm | PackageManager::Bun => None,
    }
}

/// Does this output show the package manager crashing inside its own code,
/// as opposed to reporting a problem with the repo?
///
/// The two need opposite responses. A repo problem is fixed by changing the
/// repo or the config; a broken package-manager build is fixed only by running
/// a different version, and re-running or changing config will not get past it.
/// A design-system import once burned its whole attempt budget on the latter
/// while being told to try lockfile flags.
///
/// Three gates, in order of signal strength:
///
/// 1. **A diagnostic code means it did not crash.** A package manager that got
///    far enough to classify a failure emits `ERR_PNPM_*` or a lifecycle marker
///    instead of a stack trace. These never accompany an uncaught throw and are
///    the higher-confidence branch, so they win outright. They are also the
///    false-positive guard: a repo's own postinstall script can throw an
///    identical `TypeError`, but both pnpm and npm always label a lifecycle
///    failure as one.
/// 2. **A JavaScript runtime-error marker** must be present.
/// 3. **The topmost stack frame** must sit inside a package-manager
///    distribution. This gate does most of the work: a dependency's install
///    script that throws has its top frame in the script, with package-manager
///    frames only further down, if at all.
///
/// npm's own `node_modules/npm/lib` and `@npmcli/arborist` paths are
/// deliberately absent from the frame list. Those crashes have narrower
/// predicates with better advice, and matching them here would let this steal
/// their classification depending on arm ordering.
pub(super) fn is_package_manager_internal_crash(output: &str) -> bool {
    let lower = output.to_lowercase();

    // Gate 1: a classified failure rather than a crash.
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

    // Gate 2: an uncaught JavaScript throw.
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

    // Gate 3: the topmost frame is inside the package manager itself.
    output
        .lines()
        .map(str::trim)
        .find(|l| l.starts_with("at "))
        .is_some_and(frame_is_package_manager_dist)
}

/// A crash inside the package manager's content-addressable store, rather
/// than a broken build of the package manager itself.
///
/// The two look identical to [`is_package_manager_internal_crash`]: an
/// uncaught JS throw with its top frame in the manager's own dist, but they
/// have opposite remedies, and the generic advice ("your machine has cached a
/// broken build; pin a version") is actively wrong here. Two design-system
/// imports followed it and reported a broken `pnpm@11.24.0` to the user; the
/// real cause was a corrupt `~/Library/pnpm/store/v11/index.db`, the pinned
/// retry to `11.23.0` failed at the identical line, and every version would
/// have. The store is shared by every project on the machine, so the failure
/// follows the user around until someone names it.
///
/// Deliberately narrow: the message must name the store-fetch path and read
/// like a missing entry. A broad "mentions the store" match would swallow
/// genuine package-manager bugs whose stack happens to pass through it.
pub(super) fn is_package_manager_store_corruption(output: &str) -> bool {
    let lower = output.to_lowercase();
    if !is_package_manager_internal_crash(output) {
        return false;
    }
    // pnpm's store-write path. `doFetchToStore` destructures the index entry it
    // just read back; an entry the index cannot supply is `undefined`.
    lower.contains("dofetchtostore")
        || (lower.contains("index.db") && lower.contains("undefined"))
}

/// Is this stack frame inside a package manager's own distribution?
pub(super) fn frame_is_package_manager_dist(frame: &str) -> bool {
    let f = frame.to_lowercase();
    // Corepack-managed installs of any manager, any version:
    //   …/corepack/v1/pnpm/11.5.2/dist/pnpm.mjs
    f.contains("/corepack/v")
        // A pnpm installed as a dependency, or Homebrew's layout.
        || f.contains("/node_modules/pnpm/dist/")
        || f.contains("/libexec/dist/pnpm.")
        // Yarn Berry ships as a checked-in release; Classic as lib/cli.js.
        || f.contains("/.yarn/releases/yarn-")
        || f.contains("/yarn/lib/cli.js")
}

/// Re-run the repo install with an explicitly pinned package-manager version,
/// after the one the environment chose crashed inside its own code.
///
/// `corepack <pm>@<version>` is the only form immune to a poisoned Last Known
/// Good file: an explicit command-line spec outranks both that file and the
/// repo's `packageManager` field in corepack's resolution order. No environment
/// variable achieves this: `COREPACK_DEFAULT_TO_LATEST=0` governs a later step
/// and cannot dislodge a cached version.
///
/// Deliberately does not touch `node_modules` or any lockfile. The npm-11
/// retry wipes both, but only because lockfile-lessness is that bug's
/// precondition; this signature says nothing at all about the state of the
/// repo, and a wipe would turn a recoverable crash into a missing-lockfile
/// failure for every repo installing with `--frozen-lockfile`.
pub(super) async fn run_pinned_pm_install(
    install_cwd: &Path,
    pm: PackageManager,
    version: &str,
    run_install_scripts: bool,
    // The retry must install from the same registries the first attempt did,
    // or a recovery path silently resolves from somewhere else (issue #278).
    npm_registries: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<std::process::Output, ImportError> {
    let bin = pm.binary();
    let mut cmd = crate::node_manager::build_command("corepack", install_cwd);
    cmd.arg(format!("{bin}@{version}"))
        .arg("install")
        .current_dir(install_cwd)
        // Same rationale as `run_repo_pnpm_fallback_install`: a repo whose
        // `packageManager` field names something else must not turn the retry
        // into a hard error, and nothing can answer a download prompt.
        .env("COREPACK_ENABLE_STRICT", "0")
        .env("COREPACK_ENABLE_PROJECT_SPEC", "0")
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    if pm == PackageManager::Pnpm {
        cmd.args([
            "--prefer-offline",
            "--config.confirm-modules-purge=false",
            "--config.strict-dep-builds=false",
            // Same rationale as `install_deps` (issue #287), and it matters
            // more here: this retry exists because the package manager already
            // crashed once, and letting the repo's `packageManager` pin re-fetch
            // is one of the ways it does that.
            "--config.manage-package-manager-versions=false",
        ]);
    }
    // Outside the pnpm block on purpose. The retry must install from the same
    // registries the first attempt did whichever manager it is: an npm repo
    // with a scope redirect would otherwise resolve `@scope` from the repo's
    // own `.npmrc` again and fail with an auth error that masks the crash this
    // retry exists to recover from.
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

/// Write a shim that makes a bare `<pm>` resolve to a pinned version, and
/// return the directory to put in front of PATH.
///
/// Needed because a custom `installCommand` is an opaque shell string that may
/// name its package manager any number of times, with flags we must not
/// disturb (`pnpm install --filter x... && pnpm -F y build`). Substituting a
/// binary is impossible there; substituting what the name resolves to is not.
pub(super) fn write_pm_pin_shim(scratch: &Path, pm: &str, version: &str) -> Option<PathBuf> {
    let dir = scratch.join("pm-pin");
    fs::create_dir_all(&dir).ok()?;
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
    Some(dir)
}

/// Lockfiles a package manager rewrites as a side effect of installing.
///
/// `bun.lockb` is binary and `bun.lock` is its text form; both are listed
/// because which one a repo carries depends on the bun version that wrote it.
pub(super) const LOCKFILE_NAMES: &[&str] = &[
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lockb",
    "bun.lock",
];

/// Preserve the repo's lockfiles across an install.
///
/// Statecraft must not modify the repo it builds, and installing is the one
/// step that does. A package manager treats the lockfile as its output, so
/// `npm install` in a brownfield checkout leaves a diff behind whether or not
/// anyone asked. Measured on `baserow`: the manifest's own
/// `npm install --ignore-scripts --legacy-peer-deps` rewrote the repo's
/// `yarn.lock` by 2,037 insertions / 4,166 deletions (npm 7+ keeps a yarn.lock
/// in sync with its own resolution) and dropped a `package-lock.json` beside
/// it, on every build. Someone who never ran an install could then commit a
/// corrupted dependency graph.
///
/// Flags do not fix it, and this was measured rather than assumed: `--no-save`
/// rewrote that yarn.lock byte-for-byte identically to the control, and
/// `--no-package-lock` left it alone but failed the install outright
/// (`ERR_INVALID_ARG_TYPE`). npm has no read-but-do-not-write mode short of
/// `npm ci`, which deletes `node_modules` and hard-fails on a stale lockfile,
/// too destructive for a build the engineer did not ask for. Only yarn classic
/// has a clean flag (`--pure-lockfile`).
///
/// So capture and restore instead. The scope is deliberately narrow: only files
/// a package manager owns, only around the install spawn, and only in the two
/// directories an install can write one: the install cwd, and the repo root
/// above it, since a pnpm/yarn workspace keeps its lockfile at the root while
/// `install.installCwd` points at a package.
///
/// A file that was absent before and exists after is removed rather than kept.
/// An unexpected `package-lock.json` in a yarn repo is the same defect as a
/// rewritten one, and it is the form the daemon actually produced.
pub(super) struct LockfileGuard {
    /// `None` means the file did not exist when we captured. The `SystemTime`
    /// is the file's mtime, restored alongside the bytes; see `restore`.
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
                // `read` failing for any reason other than absence still
                // records `None`, and the restore below only acts when the
                // after-state differs, so an unreadable file is left alone.
                let before = fs::read(&path).ok().map(|bytes| {
                    let mtime = fs::metadata(&path).and_then(|m| m.modified()).ok();
                    (bytes, mtime)
                });
                entries.push((path.clone(), before));
            }
        }
        Self { entries }
    }

    /// Put back anything the install changed. Best-effort and silent on
    /// success. A failure to restore must not fail a build that otherwise
    /// worked, so it warns instead; a lockfile we could not put back is
    /// something the engineer needs to know about.
    fn restore(&self) {
        for (path, before) in &self.entries {
            let after = fs::read(path).ok();
            if after.as_ref() == before.as_ref().map(|(bytes, _)| bytes) {
                continue;
            }
            let outcome = match before {
                Some((bytes, mtime)) => fs::write(path, bytes).and_then(|()| {
                    // Put the timestamp back too. "We did not modify your repo"
                    // should be true of the mtime and not only of the bytes: a
                    // build tool that stats the lockfile sees a fresh write, and
                    // so does anyone reading `ls -l` after a build they did not
                    // run. Best-effort: a file we could rewrite but not
                    // re-stamp is still restored, so this must not turn into a
                    // failure.
                    if let Some(t) = mtime {
                        let _ = fs::File::options()
                            .write(true)
                            .open(path)
                            .and_then(|f| f.set_modified(*t));
                    }
                    Ok(())
                }),
                // Absent before, present now: the install created it.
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

/// Restore happens on `Drop` rather than at the end of the happy path. A failed
/// install is when a half-rewritten lockfile is most likely, and every `?` in
/// these two functions returns past any explicit call site we could write.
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
        // The baserow case: the install rewrites a lockfile it does not own.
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
        // Also baserow: `npm install` in a yarn repo leaves a package-lock.json
        // that was never there. Same defect, different shape.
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
        // Restoring must be a no-op when nothing changed, otherwise the guard
        // itself becomes a source of mtime bumps, which is the other half of
        // the bug it exists to fix.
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
        // "We did not modify your repo" has to be true of the timestamp as
        // well. Anything that stats the lockfile, a build tool's cache key, an
        // engineer reading `ls -l` after a build they never ran, sees a fresh
        // write otherwise, and the bytes being identical does not help it.
        let dir = tmp("mtime");
        let lock = dir.join("yarn.lock");
        fs::write(&lock, b"# original\n").unwrap();
        // Backdate it, so "restored" is distinguishable from "written now".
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
        // pnpm and yarn workspaces keep one lockfile at the root while
        // `install.installCwd` points at a package below it, so capturing only
        // the install cwd would miss the common monorepo shape entirely.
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
    // The manifest's `install.registry` map (issue #278), rendered to flags by
    // `registry_flags` on the arm for whichever package manager is chosen.
    npm_registries: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    // See `LockfileGuard`: the install writes into the repo on every build.
    let _lockfiles = LockfileGuard::capture(install_cwd, repo_root);
    // Node-version pin handling happens in `preflight_node_pin`,
    // called once per build in `build_live_bundle` (so it also covers
    // the custom-install / skip-install / cached-node_modules branches
    // that never reach this function). By the time this runs, the Node
    // from `node:` (if one is needed) is installed and
    // `node_manager::build_command` wraps the spawns below with it.
    let bin = toolchain.package_manager.binary();
    // When the project pins a `packageManager` and Corepack is on PATH
    // we invoke `corepack <pm> install ...`. This bypasses the
    // `corepack enable`-installed shims (and the system pm fallback)
    // entirely: Corepack reads the version straight from the
    // package.json under `cwd` and downloads it on demand. The bin
    // string we surface to the classifier and install.log stays
    // `<pm>` (not `corepack <pm>`) since that's what the user thinks
    // of their package manager as.
    //
    // `node_manager::build_command` wraps the binary with the version
    // manager named in statecraft.yaml `node:` when the running Node is
    // not that version. No-op otherwise.
    // Record which build of `<pm>` is about to run before running it; see
    // `probe_toolchain_provenance`. Cheap, bounded, and the only thing that
    // names the cause when the package manager itself is the problem.
    let provenance = probe_toolchain_provenance(bin, install_cwd).await;
    tracing::info!(
        "[bundler] install toolchain in {}: {}",
        install_cwd.display(),
        provenance.trim().replace('\n', " | "),
    );

    let mut cmd = if toolchain.corepack {
        let mut c = crate::node_manager::build_command("corepack", install_cwd);
        // `corepack <pm>@<exact>` outranks both corepack's Last Known Good file
        // and an absent `packageManager` field — the two things that between
        // them ran Berry 3.8.3 against a v1 yarn.lock in issue #294. With no
        // pin this is the bare `corepack <pm>` it has always been.
        match &toolchain.pinned_version {
            Some(v) => c.arg(format!("{bin}@{v}")),
            None => c.arg(bin),
        };
        c
    } else {
        crate::node_manager::build_command(bin, install_cwd)
    };
    cmd.current_dir(install_cwd);
    // Corepack prompts on stdin when the pinned PM version isn't yet
    // downloaded ("? Do you want to continue? [Y/n]"). The daemon
    // never has a stdin to answer, so the install hangs / errors.
    // `COREPACK_ENABLE_DOWNLOAD_PROMPT=0` short-circuits the prompt
    // and proceeds with the download. Set it unconditionally: if
    // we're not going through Corepack the env var is a no-op.
    cmd.env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    // Statecraft owns the install, and the build needs dev dependencies.
    // `NODE_ENV=production`, from `env:` in statecraft.yaml or the daemon's
    // own environment, makes npm, pnpm and Yarn 1 leave them out.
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
            // pnpm ≥9.3 refuses to run when a `packageManager` field names a
            // different manager ("This project is configured to use npm…").
            // It walks up from cwd, so the offending field can live at a
            // workspace root above `install_cwd`, which we can't reliably read
            // ourselves. Whenever we're invoking the system pnpm directly
            // (`corepack == false`, i.e. the manifest's explicit
            // `install.packageManager: pnpm` override, our own documented
            // recovery for the npm-11 arborist crash), disable the strict
            // check: the override is intentional, and the flag is a no-op on
            // repos with no `packageManager` field. Going through Corepack
            // instead means the field said pnpm, so the check can't fire.
            if !toolchain.corepack {
                cmd.arg("--config.package-manager-strict=false");
            }
            // pnpm asks before purging a `node_modules` it doesn't recognise,
            // which it finds whenever the previous install used a different
            // pnpm version or store layout. The daemon has no terminal to
            // answer with, so pnpm aborts
            // (`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`) and the build
            // fails for a reason unrelated to the repo. Answer it up front.
            // A machine hits this the first time its pnpm version changes,
            // so immediately after any pin lands.
            cmd.arg("--config.confirm-modules-purge=false");
            // pnpm 11 turned "a dependency wanted to run a build script and I
            // skipped it" from a warning into a hard error
            // (`ERR_PNPM_IGNORED_BUILDS`). For Statecraft that is pure noise:
            // the install above already passes `--ignore-scripts` by default,
            // so we are being failed for doing exactly what we asked for. It is
            // also not rare: 5 of the 22 demo repos hit it on esbuild alone,
            // and an arbitrary brownfield repo has no reason to carry the
            // `onlyBuiltDependencies` allow-list that would satisfy it.
            // Restores pnpm 10's behaviour: still warns, doesn't fail.
            cmd.arg("--config.strict-dep-builds=false");
            // A repo's `packageManager` field re-triggers pnpm's own
            // self-switcher, which fetches that exact version and runs it. We
            // have already chosen the version by this point — that is the whole
            // of "the package-manager version is chosen, never inherited" — so
            // the switcher can only disagree with us. When it disagrees badly
            // the failure is opaque: `element-hq/compound-web` pins
            // `pnpm@12.3.4`, the fetch lands a shim with no shebang, and every
            // install dies `ENOEXEC` naming the shim rather than the pin
            // (issue #287). The documented escape hatch was an explicit
            // `installCommand`, which is a bad trade: it suppresses
            // `install.packageManager` entirely, so the author loses the
            // version selection they were reaching for.
            cmd.arg("--config.manage-package-manager-versions=false");
            // Issue #278. A private scope routed by a committed `.npmrc` is
            // ordinary for a company design system, and the packages are just
            // as ordinarily mirrored on public npm at matching versions, so a
            // scope redirect is all an import needs. The `--config.` form is
            // the one measured to beat a project `.npmrc`; the env-var form
            // does not.
            for flag in registry_flags(npm_registries, PackageManager::Pnpm) {
                cmd.arg(flag);
            }
            if !run_install_scripts {
                cmd.arg("--ignore-scripts");
            }
        }
        PackageManager::Yarn => {
            // Issue #278. Yarn takes neither of `registry_flags`' forms; see
            // `registry_env` for the measurements. Berry reads
            // `YARN_NPM_REGISTRY_SERVER`, Classic reads `npm_config_registry`,
            // and a scoped entry reaches neither — `registry_support_warnings`
            // reports that rather than letting the key look applied.
            for (k, v) in registry_env(npm_registries, PackageManager::Yarn) {
                cmd.env(k, v);
            }
            cmd.args(["install", "--silent"]);
            // Ask the actual binary its version rather than guessing from the
            // lockfile header or repo config (#179 A2: neo-brutalism ships a
            // v1-format lockfile but the installed yarn is Berry, so every
            // file/marker heuristic misfires; only the binary knows).
            let yarn_major = yarn_major_version(
                install_cwd,
                toolchain.corepack,
                toolchain.pinned_version.as_deref(),
            )
            .await;
            if !run_install_scripts {
                // `npm_config_ignore_scripts` is a Yarn 1 mechanism; Berry
                // does not read it. On a Berry monorepo every package's build
                // script still ran, so a design-system import sat through
                // node-gyp compiles (`ttf2woff2`) and React Native
                // postinstalls it believed it had disabled, and blew the
                // 20-minute build cap on install alone.
                //
                // Berry's equivalent is `--mode=skip-build`, not
                // `enableScripts: false`: yarn's docs note that setting
                // changes the content of the generated artifacts, while
                // skip-build only skips running the scripts, which is what a
                // throwaway CI install wants.
                //
                // On an unknown version, add nothing, as with
                // `--ignore-optional` below: `--mode=skip-build` breaks a
                // Yarn 1 install, while a missing flag only means a slow one.
                cmd.env("npm_config_ignore_scripts", "true");
                if matches!(yarn_major, Some(major) if major >= 2) {
                    cmd.arg("--mode=skip-build");
                }
            }
            // Yarn 1 (Classic) has a cache-lookup bug where platform-specific
            // optional deps (e.g. `@rollup/rollup-openbsd-x64` on macOS) hit
            // ENOENT in the local `.yarn-tarball.tgz` cache and abort the whole
            // install; `--ignore-optional` works around it. Yarn 2+ (Berry)
            // skips mismatched optional deps cleanly and rejects the flag
            // outright. Unknown version → don't add it: a missing flag is the
            // pre-existing optional-dep friction (clear workaround), a wrong
            // flag hard-breaks the Berry install.
            if yarn_major == Some(1) {
                cmd.arg("--ignore-optional");
                // Yarn classic is the only manager with a clean
                // read-but-don't-write flag. `LockfileGuard` restores the file
                // either way, but not writing it in the first place is better:
                // the restore still bumps an mtime, and a guard that never has
                // to fire cannot fire late. Berry rejects this flag outright,
                // which is why it is inside the `Some(1)` arm.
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
            // Two different failures arrive here. A timeout is not a spawn
            // failure and must not be classified as one: the classifier's
            // advice ("is the package manager installed?") would send the
            // agent chasing the wrong thing entirely.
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
            // ENOENT here = `<pm>` binary not on PATH. The classifier picks
            // this up from stderr too (we synthesise a stderr line so it lands
            // in the same code path).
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
        // Some package managers (notably pnpm) report fatal errors on
        // stdout: `ERR_PNPM_NO_PKG_MANIFEST`, `ERR_PNPM_OUTDATED_LOCKFILE`,
        // etc. Combine both streams so the classifier sees the failure
        // text whichever way it landed.
        let combined = if stderr.trim().is_empty() {
            stdout.clone()
        } else if stdout.trim().is_empty() {
            stderr.clone()
        } else {
            format!("{stdout}\n{stderr}")
        };
        // Auto-recover from npm 11's `ruleset`-undefined arborist crash by
        // retrying the repo install with pnpm (which doesn't share npm's
        // arborist resolver). Fires only when the install we just ran was
        // npm; if the user already forced pnpm/yarn this signature can't
        // apply. Mirrors the scratch-toolchain pnpm retry
        // (`ensure_scratch_toolchain` → `is_npm_arborist_invalid_version`),
        // applied to the user's repo. The fallback install ignores the
        // repo's `packageManager` field and disables pnpm's strict check
        // so it can run against an npm-pinned, lockfile-less repo, see
        // `run_repo_pnpm_fallback_install`. Keep this signature in sync
        // with the classifier arm in `classify_install_error`.
        if toolchain.package_manager == PackageManager::Npm && is_npm11_ruleset_bug(&combined) {
            tracing::info!(
                "[bundler] npm install hit the npm 11 `ruleset` resolver bug at {}; \
                 wiping node_modules + package-lock.json and retrying once with pnpm",
                install_cwd.display(),
            );
            // The repo is lockfile-less (that's the bug's precondition), so
            // there's no committed lockfile to clobber, only npm's partial
            // output from the crashed run.
            let _ = fs::remove_dir_all(install_cwd.join("node_modules"));
            let _ = fs::remove_file(install_cwd.join("package-lock.json"));
            let retry =
                run_repo_pnpm_fallback_install(install_cwd, run_install_scripts, registry).await?;
            if retry.status.success() {
                return Ok(());
            }
            // pnpm also failed. Surface the pnpm failure classified as pnpm
            // (so pnpm-specific patterns fire), but with a title that records
            // the auto-retry already happened: neither a human nor the
            // DS-import agent should be told to "switch to pnpm" when we just
            // did exactly that.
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
        // Auto-recover from a package manager that crashed inside its own code
        // rather than reporting a problem with the repo. Nothing about the
        // config can fix that: the version is chosen by the environment, so
        // re-running the identical command resolves the identical broken build.
        // The only escape is to name a version explicitly. Keep this
        // signature in sync with the classifier arm in `classify_install_error`.
        if let Some(pinned) = known_good_version(toolchain.package_manager)
            // A corrupt store crashes identically on every version, so the
            // pinned retry is minutes of wall clock that cannot succeed, and
            // its failure previously read as confirming the generic "broken
            // build" message.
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
                // Record the recovery even on success: the build worked, but
                // the machine is still resolving a broken package manager for
                // every other project on it, and that only ever gets fixed if
                // somebody is told.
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

/// Run an arbitrary user-supplied install command via `sh -c` from the
/// given `install_cwd`. The command string is treated as opaque shell
/// input: no parsing, no flag injection. Used when the sidecar carries
/// `installCommand` (advanced override). Surfaces failures through the
/// same classifier as the built-in install path so a `pnpm: command not
/// found` from a custom command still produces the actionable message.
pub(super) async fn run_install_command(
    install_cwd: &Path,
    repo_root: &Path,
    scratch: &Path,
    command: &str,
    // The manifest's `install.registry` (issue #278). Only the default entry
    // is deliverable here: `npm_config_registry` is read from the environment
    // by every manager, but the per-scope form is not (verified against pnpm
    // with a project `.npmrc` in play), and a flag cannot be added to an
    // opaque shell string. A repo that needs a SCOPE override and a custom
    // install command therefore has to put the flag in the command itself —
    // which is what this key exists to avoid, so the manifest docs say to
    // prefer dropping the custom command.
    npm_registries: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    // The author's own command string, so there is no flag to add. This is
    // the case that produced the measurement in `LockfileGuard`'s docs.
    let _lockfiles = LockfileGuard::capture(install_cwd, repo_root);
    // Which package manager this command names, if it names one we recognise.
    // Only ever compared against the fixed set: the command itself is a user
    // string and never reaches a shell through this value.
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

    // `build_sh_command` wraps `sh -c "<command>"` with the user's
    // version manager when the repo's Node pin doesn't match the
    // daemon's. The wrap covers every binary the user's command
    // pipeline names (`pnpm install`, `npm install --filter ...`,
    // etc.), since the wrapped subprocess gets the right Node on
    // PATH ahead of inheritance.
    let mut cmd = crate::node_manager::build_sh_command(command, install_cwd);
    cmd.current_dir(install_cwd)
        // See `install_deps` for the rationale: Corepack will prompt
        // for download permission without this when the pinned PM
        // version isn't local yet.
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0")
        // See `install_deps`: the build needs dev dependencies.
        .env_remove("NODE_ENV");
    if let Some(url) = npm_registries
        .get("default")
        .or_else(|| npm_registries.get("*"))
    {
        cmd.env("npm_config_registry", url);
        // Yarn Berry does not read `npm_config_registry`; its lever is this.
        // Set unconditionally — every other manager ignores it, and the
        // command is an opaque string, so we cannot tell which one it names
        // any more precisely than `named_pm` already does.
        cmd.env("YARN_NPM_REGISTRY_SERVER", url);
    }
    // The same node_modules-purge prompt `install_deps` answers with a flag.
    // We can't add a flag to an opaque shell string, and pnpm ignores
    // `npm_config_confirm_modules_purge` (verified), so `CI` is the only lever.
    // Set it for pnpm only: Yarn Berry also reads `CI`, and there it silently
    // turns `yarn install` into an immutable install that fails whenever the
    // lockfile would change.
    if named_pm == Some(PackageManager::Pnpm) {
        cmd.env("CI", "true");
        // NOTE: `install_deps`' other pnpm guard (`--config.strict-dep-builds=false`,
        // which stops pnpm 11 hard-failing on build scripts it was told to skip)
        // has no working equivalent here. `npm_config_strict_dep_builds` is not
        // read from the environment (verified against pnpm 11.23.0; an early
        // test appeared to pass only because the install was already
        // up-to-date and never re-evaluated build scripts), and a flag cannot
        // be added to an opaque shell string. A repo that supplies its own
        // `installCommand` therefore owns this: it needs `allowBuilds:` in its
        // `pnpm-workspace.yaml` (pnpm 11's replacement for
        // `onlyBuiltDependencies`, and for the `pnpm` block in package.json,
        // which pnpm 11 ignores entirely).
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
        // Best-guess PM label from the first whitespace-delimited token:
        // makes the classified hints (catalog:, workspace:*, etc.) still
        // fire even though the user typed the command verbatim.
        let pm_label = command.split_whitespace().next().unwrap_or("install");
        let combined = if stderr.trim().is_empty() {
            stdout.clone()
        } else if stdout.trim().is_empty() {
            stderr.clone()
        } else {
            format!("{stdout}\n{stderr}")
        };
        // Same auto-recovery as `install_deps`, reached differently. A custom
        // command can't have its binary swapped: it's an opaque shell string
        // that may name its package manager repeatedly, with flags we must not
        // disturb. So pin what the name resolves to instead, by putting a shim
        // directory in front of PATH. The prepend has to happen inside the
        // script rather than via `.env("PATH", …)`: `build_sh_command` wraps
        // with `fnm exec` / `nvm use`, and both prepend their own Node bin
        // directory to whatever PATH the parent handed them.
        if let Some((pm, pinned)) = named_pm
            .and_then(|pm| known_good_version(pm).map(|v| (pm, v)))
            // A corrupt store crashes identically on every version, so the
            // pinned retry is minutes of wall clock that cannot succeed, and
            // its failure previously read as confirming the generic "broken
            // build" message.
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
                    // The retry runs a different pnpm version than the attempt
                    // that just failed, so the node_modules-purge prompt is
                    // likelier here than anywhere. Same pnpm-only narrowing as
                    // the first attempt above.
                    retry_cmd.env("CI", "true");
                }
                let spawned = output_grouped(retry_cmd, registry).await;
                if let Err(e) = &spawned {
                    // Never silent. A retry that can't even start used to fall
                    // through to the generic classification, which would then
                    // describe the original failure as if nothing had been
                    // tried, the same shape of missing signal that made this
                    // whole class of bug take an hour to find.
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

/// Build a PATH value with `<install_cwd>/node_modules/.bin` prepended
/// to the daemon's inherited PATH. Lets `--workspace-build-cmd` invoke
/// workspace-local CLIs (`turbo`, `nx`, `lerna`, `tsc`, ...) without a
/// `pnpm exec` / `npx` wrapper, mirroring what `npm run` / `pnpm exec`
/// do under the hood. The install step that ran before us populates
/// `node_modules/.bin/`; if install was skipped or `install_cwd` has no
/// `node_modules`, the prepended path simply doesn't exist and
/// resolution falls through to the inherited PATH.
pub(super) fn workspace_build_path_with_node_modules_bin(install_cwd: &Path) -> std::ffi::OsString {
    use std::env;
    let bin_dir = install_cwd.join("node_modules").join(".bin");
    let mut parts = vec![bin_dir];
    if let Some(current) = env::var_os("PATH") {
        parts.extend(env::split_paths(&current));
    }
    env::join_paths(parts).unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default())
}

/// Run the engineer's `--workspace-build-cmd` shell command from
/// `install_cwd`. Sits between dependency install and `vite build`: the
/// engineer names a command (`pnpm -r build`, `turbo run build`, etc.)
/// the daemon shells verbatim so workspace-internal packages whose
/// `main`/`exports` point at `dist/` are populated before the bundler
/// tries to resolve them. Failures land in
/// `<scratch>/workspace-build.log` so they don't get confused with
/// install-phase or vite-phase failures.
/// The package manager and exact version `install.packageManager` names, such
/// as `pnpm@10.33.0`. Bun has no Corepack route, and its version is checked
/// before install instead.
pub(super) fn manifest_pm_pin(install: &InstallOverrides) -> Option<(&'static str, &str)> {
    let pm = install.package_manager?;
    let version = install.package_manager_version.as_deref()?;
    (pm != PackageManager::Bun).then(|| (pm.binary(), version))
}

pub(super) async fn run_workspace_build_command(
    install_cwd: &Path,
    scratch: &Path,
    command: &str,
    pin: Option<(&str, &str)>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    // With a pinned package manager, a bare `pnpm` in the command runs the
    // pinned version too, as the install did. The prepend is inside the
    // script, for the reason given in `run_install_command`.
    let pinned_script;
    let script = match pin.and_then(|(pm, version)| write_pm_pin_shim(scratch, pm, version)) {
        Some(dir) => {
            pinned_script = format!("PATH=\"{}:$PATH\"; {command}", dir.display());
            pinned_script.as_str()
        }
        None => command,
    };
    // Same wrap as `run_install_command`: version-manager-routed when
    // the repo pins a Node version that doesn't match the daemon's.
    // The `PATH` env we set below is preserved through fnm/volta's
    // exec (they prepend the version's bin dir to whatever PATH the
    // parent passed) and through nvm's `nvm use` (which prepends
    // similarly inside its bash wrapper).
    let mut cmd = crate::node_manager::build_sh_command(script, install_cwd);
    cmd.current_dir(install_cwd)
        // See `install_deps` for the rationale: Corepack will prompt
        // for download permission without this when the pinned PM
        // version isn't local yet.
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0")
        // Prepend `<install_cwd>/node_modules/.bin` to PATH so bare
        // workspace-local CLIs (`turbo`, `nx`, ...) resolve without
        // needing a `pnpm exec` / `npx` wrapper.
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
        // Workspace builds use whichever runner the user picked (pnpm /
        // turbo / nx / make / a custom script), so there's no single
        // error vocabulary. We classify the most common monorepo
        // failure mode (subpackage `node_modules` missing → `tsc /
        // next / etc command not found`); everything else falls back
        // to the head-of-stderr surface.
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
        // Monorepo tools print each package's output to stdout, so the
        // error is read from both streams.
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

/// Recognise the `pnpm -r build` (or equivalent) failure pattern where
/// workspace subpackages don't have their own `node_modules` populated,
/// so subpackage build scripts can't find their devDependency binaries
/// (`tsc`, `next`, `react-router`, etc.). Round-3 onboarding hit this on
/// supabase, langfuse, plane, and dify: the daemon ran `pnpm install`
/// at the workspace root but the user's prior install state had stripped
/// per-package `node_modules`. The fix this points the user at is
/// removing `<repo>/node_modules` and re-importing so install runs
/// cleanly across all subpackages, or passing `--run-install-scripts`
/// so postinstall hooks (which often own per-package linking) run.
pub(super) fn classify_workspace_build_error(
    command: &str,
    install_cwd: &Path,
    exit_code: Option<i32>,
    combined: &str,
) -> Option<ImportError> {
    let lower = combined.to_ascii_lowercase();
    // Both signals must fire: a subpackage warning that its
    // node_modules is missing, and a "command not found" for one of the
    // common build-script bins. (Either signal alone is too noisy:
    // pnpm prints the warning sometimes for harmless reasons, and
    // "command not found" can come from a typoed user script.)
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

/// Persist `--workspace-build-cmd` stdout/stderr to
/// `<scratch>/workspace-build.log`. Same shape as `write_install_log`
/// but a separate file so install-phase, workspace-build-phase, and
/// vite-phase failures are clearly distinguishable on disk.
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

/// Persist install stdout/stderr to `<scratch>/install.log` so a failure
/// surfaced in `_status.md` carries a `log_path` an agent can open. Best-
/// effort: I/O errors here are swallowed (returning `None`), since a
/// log-write failure should not also fail the install it was meant to
/// document.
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

/// Same, but adds to the existing log rather than replacing it. Used by the
/// auto-recovery retries: a retry that clobbered the log would delete the
/// evidence of the failure that triggered it, and that evidence is what a
/// human needs to see. It appends rather than writing a second file because
/// the worker ships a fixed whitelist of log filenames to the import agent
/// (`SCRATCH_LOGS` in `dsImport/bundlerRunner.ts`), so a new filename would
/// not be picked up.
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
    // Which package-manager build ran, and who chose it. First, because when
    // an install fails inside the package manager itself this is the only
    // section that names the cause rather than the symptom.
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

/// Extract the most informative excerpt from install stderr for the
/// `_status.md` block. Many install failures (npm git-dep preparation,
/// pnpm engine checks, yarn registry errors) print 5–10 lines of
/// warnings before the actionable error line — naively taking the
/// first N lines truncates the real cause off the bottom. Scan the
/// full stderr for known error-code markers and, if found, return the
/// marker line plus the next few lines (which usually carry the detail
/// message — `No matching version found for foo@1.2.3`, `Cannot find
/// module ...`, etc.). Falls back to [`error_lines_excerpt`] when no
/// marker is present.
pub(super) fn install_failure_excerpt(stderr: &str) -> String {
    const CONTEXT_LINES: usize = 4;
    let lines: Vec<&str> = stderr.lines().collect();
    if let Some(idx) = lines.iter().position(|line| is_priority_install_error_line(line)) {
        let end = (idx + 1 + CONTEXT_LINES).min(lines.len());
        return lines[idx..end].join("\n");
    }
    error_lines_excerpt(stderr)
}

/// The `wanted` engines in a pnpm ERR_PNPM_UNSUPPORTED_ENGINE message, such
/// as `{"pnpm":"12.3.4"}`. `text` is lowercased.
pub(super) fn pnpm_wanted_engines(text: &str) -> Option<std::collections::BTreeMap<String, String>> {
    let start = text.find("wanted: {")? + "wanted: ".len();
    let end = start + text[start..].find('}')? + 1;
    serde_json::from_str(&text[start..end]).ok()
}

/// The lines of a command's output that report an error, from the end, where
/// the cause usually is. Tools print progress and warnings first, so the
/// first lines are rarely the error. Falls back to the last 8 lines.
pub(crate) fn error_lines_excerpt(output: &str) -> String {
    const MAX_LINES: usize = 10;
    let is_error = |line: &str| {
        let l = line.to_ascii_lowercase();
        // Size reports such as `dist/loggable-error.js  0.70 kB` are not errors.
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
        let script = std::fs::read_to_string(dir.join("pnpm")).unwrap();
        assert_eq!(script, "#!/bin/sh\nexec corepack pnpm@10.33.0 \"$@\"\n");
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

/// Match the first line of an actionable install error across the
/// three major package managers. Mattermost trial (round-4) surfaced
/// the failure mode: an `npm error code ETARGET` line buried under
/// EBADENGINE / integrity-skip warnings was missed by the first-8
/// slice.
pub(super) fn is_priority_install_error_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    // npm: `npm error code <ECODE>`. The code is a short
    // uppercase identifier (ETARGET, E404, EAUTH, ENOENT, EINTEGRITY,
    // ELOCKVERIFY, ERESOLVE, EPERM, EJSONPARSE, ...). Accept any
    // uppercase token — we want this list to grow naturally as npm
    // adds new codes.
    //
    // npm git-dep preparation runs a nested install whose stderr is
    // re-prefixed by the outer process: `npm error npm error code
    // ETARGET`. Strip leading `npm error ` segments before matching.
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
        // A failed lifecycle script reports a numeric code (`npm error code 1`),
        // which the rule above rejects for being too short. That sent the
        // excerpt to its first-8-lines fallback, and npm's first eight lines
        // are deprecation warnings, so a `node-sass` build failure was
        // reported as eight paragraphs about `inflight` leaking memory with
        // the actual error nowhere in the message.
        if !code.is_empty() && code.chars().all(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    // node-gyp's own banner, for the case where npm's `code` line is absent
    // or scrolled past: the first `gyp ERR!` is where a native build's real
    // cause starts.
    if probe.starts_with("gyp ERR!") {
        return true;
    }
    // pnpm: every diagnostic code is `ERR_PNPM_<NAME>`. The marker can
    // appear anywhere on the line (pnpm prefixes with a tag /
    // timestamp depending on log level).
    if line.contains("ERR_PNPM_") {
        return true;
    }
    // yarn 1: `error <pkg>@<v>: <reason>` or `error An unexpected
    // error occurred: ...`. Both shapes show up before the install
    // exits, and either is more useful than the leading
    // `info Visit https://yarnpkg.com/...` chatter.
    if let Some(rest) = trimmed.strip_prefix("error ") {
        if rest.starts_with("An unexpected error") {
            return true;
        }
        if rest.contains('@') && rest.contains(':') {
            return true;
        }
    }
    // yarn 4 / berry: prints `➤ YN<NNNN>:` codes (e.g. `YN0001`).
    if trimmed.starts_with("➤ YN") || trimmed.starts_with("YN") && trimmed.contains(':') {
        // Only match when there's actually a YN code: starts_with("YN") +
        // 4 digits + ":".
        if let Some(after_yn) = trimmed.strip_prefix("➤ YN").or_else(|| trimmed.strip_prefix("YN")) {
            let digits: String = after_yn.chars().take(4).collect();
            if digits.len() == 4 && digits.chars().all(|c| c.is_ascii_digit()) {
                return true;
            }
        }
    }
    false
}

/// Pattern-match install stderr for known failure modes and return a
/// richer [`ImportError`]. This is pure UX: it never modifies runtime
/// behaviour, and the raw stderr is always preserved in `detail` so the
/// classification cannot hide the underlying cause. Falls back to the
/// original "Dependency install failed" shape when no pattern matches.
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

    // Yarn Berry's pinned release binary isn't there. `.yarnrc.yml` says
    // `yarnPath: .yarn/releases/yarn-4.x.cjs`; the Corepack/yarn shim reads
    // that, stats the file, and dies before doing anything else.
    //
    // On a folder import this used to mean our own tree was missing it (we
    // pruned all of `.yarn/` — issue #249, fixed in `folder_serve.rs`). It
    // still fires for a repo that gitignores its own release binary. Either
    // way the diagnosis has nothing to do with which package manager to use.
    // The arm exists because its absence sent the agent to npm and then
    // pnpm, burning three of five build attempts, when yarn was right all
    // along.
    // A dependency's own build script failed. The default install path
    // passes `--ignore-scripts`, so this can only happen on the
    // `installCommand` branch, which is verbatim by contract. The author who
    // reached for `installCommand` was almost certainly solving something
    // else (a peer conflict, a custom flag) and did not mean to give up
    // script skipping along with it. `@vueform/multiselect` is the shape: a
    // `--legacy-peer-deps` command, and `node-sass@7` then fails node-gyp
    // because Python 3.12 dropped `distutils`. A design system does not need
    // the native module; the components are `.vue` source.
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

    // npm asked to install a `workspace:` dep. npm has no such protocol, so it
    // fails with EUNSUPPORTEDPROTOCOL before touching the network. The package
    // manager is wrong for the repo, not the repo itself, which is the wall an
    // agent hits after being told to "try npm".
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

    // pnpm pointed at a directory with no `package.json`. Almost always
    // a wrong `--install-cwd` — fencepost in the user's `../`-counting,
    // typo, or pointing the wrong direction in a monorepo.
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

    // pnpm / yarn `catalog:` deps. Resolved at workspace root only — if
    // the user pointed install at a non-workspace dir this fails with a
    // catalog error. Only error lines count: a repo that uses catalogs prints
    // `catalog:` in progress output that failed for another reason, such as a
    // pnpm version the repo does not accept.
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

    // workspace:* protocol. Same general fix as catalog: deps.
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

    // pnpm's packageManager strict check. pnpm ≥9.3 bails before installing
    // anything when a `package.json` (it walks UP from cwd, so possibly a
    // workspace root) pins a different manager. We pass
    // `--config.package-manager-strict=false` on the direct-pnpm path, so
    // hitting this means an older pnpm that doesn't know the flag, or an
    // invocation that bypassed install_deps (custom installCommand).
    // Message varies by pnpm version: some append "…because package.json has
    // a \"packageManager\" field", some stop at the manager name. The leading
    // phrase is stable across versions.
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

    // Registry 404 / no-matching-version on a dependency. In a monorepo
    // subpackage installed standalone, this is almost always an unpublished
    // internal workspace package listed with a plain version string (often
    // `^0.0.x`); it only resolves inside the workspace, never from the
    // registry. (primer/react: `@primer/doc-gen@^0.0.1`,
    // `rollup-plugin-import-css@^0.0.0`.) The raw registry 404 gives the
    // user nothing actionable, so name the likely cause and the flag.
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

    // Yarn Berry's CLI parser (clipanion) says "Unknown Syntax Error: Command
    // not found; did you mean one of:" when the subcommand or its flags don't
    // parse, even though the binary ran fine. That string used to fall
    // straight into the "`yarn` not installed on this machine" arm below,
    // which told the user to install Corepack and told the agent to change
    // package manager, neither of which relates to the actual fault.
    // Observed live on `yarn workspaces focus <pkgs> --production=false`
    // (Berry wants `--no-production`; `--production=false` is not a valid
    // form).
    //
    // Check this before the missing-binary arm; it is the more specific match.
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

    // The package manager crashed inside its own code rather than reporting a
    // problem with the repo. This must sit ahead of the "not installed on
    // this machine" arm below: a raw Node stack trace carries no
    // `command not found` marker, but it can carry a `no such file or
    // directory` line from deep inside the crash and would then be
    // classified as a missing binary, even though the binary is present and
    // running.
    // Keep the signature in sync with the retry in `install_deps` /
    // `run_install_command`.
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
            // This file pinned the broken version, is never re-checked once
            // written, and deleting it is the whole repair, so name it
            // directly instead of leaving the reader to find it.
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

    // The repo's `packageManager` pin fetched a version this machine cannot
    // execute (issue #287). pnpm's self-switcher downloads the pinned release
    // and runs it; when what lands is a shim with no shebang, the exec fails
    // `ENOEXEC` and names the shim under `~/.cache`, which says nothing about
    // the pin that asked for it. Placed ahead of the missing-binary arm below,
    // whose "no such file or directory" match is broad enough to swallow this.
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

    // PM binary missing on PATH. Either install spawned (got an exit
    // code) and the wrapper PM bailed, or the spawn itself failed with
    // ENOENT. Match both shapes.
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

    // Registry auth — npm/pnpm/yarn all use these codes.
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
                // Don't send someone to a key their manager will ignore. A
                // scoped entry is only deliverable on the command line for npm
                // and pnpm; see `registry_support_warnings`.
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

    // Yarn 4's engines-node check has a different stderr shape from pnpm's
    // `ERR_PNPM_UNSUPPORTED_ENGINE`: Yarn 4 prints `The current Node version
    // vX does not satisfy the required version Y` and bails before the
    // resolution step. The round-3 rocketchat trial hit this hard: their
    // package.json pins node 22.22.2 exactly, the daemon was running on
    // node 25, and the generic "Install failed" fallback didn't surface
    // the version mismatch.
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

    // Yarn 1 cache lookup failed on a platform-specific optional dep.
    // Round-3 dashy trial: Yarn 1 tried to fetch
    // `@rollup/rollup-openbsd-x64` (irrelevant on macOS) and hit an
    // ENOENT on its own `.yarn-tarball.tgz` cache entry. Known Yarn 1
    // bug — gracefully skipping a platform-mismatched optional dep is
    // a Yarn-4-era feature. The `--ignore-optional` workaround is
    // benign on macOS / Linux dev machines.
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

    // npm 11 arborist crash on `Link.matches`: a known bug in npm 11's
    // dedup pass that fires on dep trees that mix root-installed
    // packages with would-be-deduped Links (often around platform-
    // specific optional deps like rollup's native binaries on Node
    // 22+). Stack trace shows
    // `TypeError: Cannot read properties of null (reading 'matches')`
    // at `@npmcli/arborist/lib/node.js:1184 Link.matches`. npm exits 1
    // before installing anything. The repo remains installable: pnpm
    // and yarn don't share arborist and resolve the same tree cleanly.
    // Surfaced 2026-05 by demo-stripe-macaron in the CSS-engine sweep.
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

    // npm 11 `ruleset`-undefined arborist crash: a second known npm 11
    // resolver bug (`Cannot read properties of undefined (reading
    // 'ruleset')`) that fires on lockfile-less repos pinning
    // `packageManager: npm@11`. Unlike the `Link.matches` arm above, the
    // repo install auto-retries this with pnpm (see `install_deps` +
    // `run_repo_pnpm_fallback_install`), so reaching this classifier arm
    // means either that the pnpm retry also failed, or that npm failed
    // somewhere the retry doesn't cover (e.g. spawn). Either way the
    // user/agent has already had pnpm tried for them, so the suggestion
    // must not tell them to "switch to pnpm". Signature kept in sync via
    // `is_npm11_ruleset_bug`.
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

    // EEXIST during the link step. Yarn 4 emits this when a
    // workspace symlink already exists at the target — usually the
    // residue of an aborted parallel install (the install retry-thrash
    // bug we fixed in Phase 3A). With the per-slug build lock that
    // path is harder to hit, but stale state from before the fix can
    // still trip it once. Surface the cleanup recipe.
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

    // pnpm engines.node mismatch. The repo pins a specific Node major
    // via `engines.node` but the daemon is running under a different
    // Node. Round-2 onboarding hit this on rallly (pinned 24, daemon
    // running 25). pnpm halts cleanly here; npm and yarn typically
    // warn rather than fail, so the pattern is pnpm-specific.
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

    // Yarn 1 hit a Berry-pinned `packageManager` field. The user's
    // package.json declares `packageManager: yarn@<modern-version>`
    // (Corepack contract), but the daemon shelled out to whatever
    // `yarn` is on PATH — which on most macOS dev boxes is yarn 1.x.
    // Yarn 1 prints a specific error pointing at Corepack. We can't
    // (yet) honour the field automatically, but a clear hint is much
    // better than the fallthrough.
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

    // Fallthrough: no known pattern matched. Surface the captured
    // stderr head in `detail` so `_status.md` is self-sufficient even
    // when the classifier doesn't recognise the failure mode. Without
    // this the user sees `pnpm install exited Some(1)` and has nowhere
    // to go for diagnosis.
    //
    // For npm-specific fallthroughs we also suggest pnpm. npm 11 on Node 22+
    // has a growing list of resolver bugs (the arborist `Link.matches` and
    // `ruleset`-undefined crashes classified above, ETARGET cascades on
    // semver-leading caret ranges, the Invalid Version rollup-native-deps
    // issue) that pnpm and yarn navigate cleanly, because they don't share
    // arborist. Switching is one CLI call and doesn't touch the user's authored
    // package.json; Statecraft generates its own lockfile alongside.
    //
    // Two npm bugs self-heal via auto-retry rather than this hint:
    //   - the Invalid Version rollup-native-deps issue also hits the
    //     scratch toolchain install (Statecraft's own Vite deps), which
    //     is hardcoded to npm and can't switch via repo config, so it is
    //     retried with pnpm in `ensure_scratch_toolchain`
    //     (`is_npm_arborist_invalid_version`);
    //   - the npm 11 `ruleset` crash hits the repo install and is
    //     retried with pnpm in `install_deps` (`is_npm11_ruleset_bug` +
    //     `run_repo_pnpm_fallback_install`).
    // Keep those signatures in sync with their retry branches if the npm
    // bug text shifts.
    //
    // A third case self-heals the same way but is not npm-specific, and must
    // not suggest another manager: a package manager crashing inside its own
    // code (`is_package_manager_internal_crash`). There the version is broken
    // rather than the choice of tool, so it is retried with a pinned version in
    // both `install_deps` and `run_install_command`, and classified before the
    // "not installed on this machine" arm.
    //
    // The suggestion is also withheld when the repo has already told us which
    // manager it requires. A repo that pins `packageManager` or uses
    // `workspace:` deps has exactly one package manager that can install it,
    // and the suggestion would otherwise read as authoritative. The Twenty CRM
    // import (issue #249) spent three of its five attempts moving away from
    // the yarn it needed.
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

/// In a build that must leave the folder unchanged, stop with the "Folder
/// needs setting up" error before the build folder is created, so a folder
/// with no `node_modules` stays as it was. A Node version problem is reported
/// first, as [`install_phase`] does. Shared like [`install_phase`].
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
/// and by the build that uses the repo's own bundler
/// (`super::native_build`). Returns warnings to fold into the build's warnings.
pub(in crate::importer) async fn install_phase(
    spec: &LiveBundleSpec<'_>,
    install_cwd: &Path,
    run_install_scripts: bool,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<Vec<BuildWarning>, ImportError> {
    // A fresh checkout with a workspace build installs again, so the build's
    // devDependencies are there. Never in a build that leaves the folder
    // unchanged, which covers every live build of the user's own folder.
    let force_install_for_workspace_build = spec.install.workspace_build_command.is_some()
        && !spec.install.leave_repo_unchanged
        && !spec.install.skip_install
        && spec.install.install_command.is_none();
    // Issue #278 follow-up. Collected at the install branch, where the package
    // manager is known, and folded into the build's warnings below. Declared
    // ahead of `preflight_node_pin` because that runs before every install
    // branch and has a contradiction of its own to report (#300).
    let mut install_warnings: Vec<BuildWarning> = Vec::new();
    // Node pin gate before any install branch (including skip-install
    // and cached-node_modules, whose later vite/workspace-build spawns
    // still wrap with the chosen Node): use the running Node or the
    // installed `node:` version, or stop with a message.
    let repo_bundler = spec.native.as_ref().is_some_and(|o| o.bundler.is_repo_bundler());
    preflight_node_pin(&install_cwd, repo_bundler).await?;
    // A build that must leave the repo unchanged installs nothing. It stops
    // when there is nothing installed, and otherwise uses what is there.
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
    // Snapshot the working tree around the whole install branch, so whatever
    // the install writes into the repo is named rather than silent (#294).
    // Outside the branches on purpose: a custom `installCommand` is the arm
    // most likely to write, and it is the one arm with no package-manager
    // knowledge to guard it. Diffed after `LockfileGuard` has dropped, so a
    // lockfile it already restored is not reported.
    let repo_writes = RepoWriteProbe::capture(spec.repo_root);
    if spec.install.skip_install {
        // No-op. Vite will fail later with a clear error if dependencies
        // really are missing — that's the engineer's signal that they
        // need to remove --skip-install or run install themselves.
    } else if let Some(cmd) = spec.install.install_command.as_deref() {
        tracing::info!(
            "[bundler] running custom install command in {}",
            install_cwd.display()
        );
        // A custom command is an opaque shell string, so only the base entry
        // is deliverable (as an env var). Report the scoped entries the same
        // way the package-manager arms do, keyed on whichever manager the
        // command names.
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
        // The package manager comes from statecraft.yaml or package.json.
        // Nothing declares one: stop and say where to declare it.
        let mut toolchain = resolve_toolchain(install_cwd, &spec.install)?;
        // Make sure the package manager can run before it is spawned,
        // routing the install through Corepack when the bare binary is missing.
        // Stops, offering `npm install -g corepack`, when Corepack is missing
        // too. May flip `toolchain.corepack`.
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

/// Run the manifest's `install.workspaceBuildCommand`, then check the entry and
/// any path aliases exist. Shared like [`install_phase`].
pub(in crate::importer) async fn workspace_build_phase(
    spec: &LiveBundleSpec<'_>,
    install_cwd: &Path,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    if let Some(cmd) = spec.install.workspace_build_command.as_deref() {
        // The command is not run, so its output is not checked either. An
        // entry it should have made, and that is missing, stops the build
        // with the command to run. `install_phase` warns about the rest.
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

        // Deferred entry-existence check (issue #249). `load_manifest` skips
        // its parse-time check when a workspace build command is set, because
        // the entry is allowed to be that command's output, and this is the
        // first moment the question has a real answer.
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

        // Same deferral for `aliases:`. An alias may point at something this
        // command generates. The Nuxt shape needs exactly that (`#build` is
        // a copied `.nuxt/`, `#imports` a generated shim), so
        // `load_manifest` skips its existence check whenever a workspace
        // build command is set, and this is where the question gets its
        // real answer.
        for alias in &spec.aliases {
            // An inline alias has nothing on disk to check; we synthesise it
            // into the scratch ourselves. With the old two-field model this
            // arm joined an empty path onto repo_root, which exists, so the
            // check passed for the wrong reason.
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
