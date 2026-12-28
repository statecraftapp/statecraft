//! A command that a build needs run before it can go on, which the user can
//! choose to run from the editor or the desktop app.
//!
//! A build never runs these by itself. It stops with an [`ImportError`] whose
//! `command` names the exact command, the folder and the reason. The editor
//! shows a "Run `<command>` in <folder>" button. Only a click runs it, through
//! [`run`], and only after [`find_allowed`] has rebuilt the same command from
//! what the repo declares.
//!
//! The command text comes only from:
//!
//! - `install.installCommand` in statecraft.yaml
//! - the standard install command of the declared package manager
//!   (`install.packageManager` or `packageManager` in package.json)
//! - the version manager install command for the `node:` block
//! - `npm install -g corepack`, when the declared package manager runs
//!   through Corepack
//!
//! Nothing else in the repo can put text into a command.
//!
//! [`ImportError`]: crate::importer::ImportError

use std::path::{Path, PathBuf};
use std::process::Stdio;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

use crate::importer::bundler::{
    declared_package_manager, install_command_for, resolve_install_cwd, InstallOverrides,
    PackageManager,
};
use crate::live_source::manifest::Manifest;
use crate::node_manager::NodeSetting;
#[cfg(not(windows))]
use crate::node_manager::VersionManager;

/// The command that installs Corepack.
pub const COREPACK_INSTALL: &str = "npm install -g corepack";

/// Where the command text came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SetupCommandSource {
    /// `install.installCommand` in statecraft.yaml.
    InstallCommand,
    /// The declared package manager's standard install command.
    PackageManager,
    /// The `node:` block's version manager.
    NodeVersionManager,
    /// `npm install -g corepack`.
    Corepack,
}

/// A command the user can choose to run, the folder to run it in, and why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupCommand {
    pub command: String,
    pub cwd: PathBuf,
    pub reason: String,
    pub source: SetupCommandSource,
}

/// The install command for `install_cwd`, from what the repo declares.
pub fn install(install_cwd: &Path, install: &InstallOverrides) -> Option<SetupCommand> {
    let command = install_command_for(install_cwd, install)?;
    let custom = install
        .install_command
        .as_deref()
        .is_some_and(|c| !c.trim().is_empty());
    Some(SetupCommand {
        command,
        cwd: install_cwd.to_path_buf(),
        reason: "The packages in this folder are not installed.".to_string(),
        source: if custom { SetupCommandSource::InstallCommand } else { SetupCommandSource::PackageManager },
    })
}

/// The version manager command that installs the `node:` block's version.
pub fn node(install_cwd: &Path, setting: &NodeSetting) -> SetupCommand {
    SetupCommand {
        command: setting.manager.install_command(&setting.version),
        cwd: install_cwd.to_path_buf(),
        reason: format!(
            "statecraft.yaml asks for Node {} through {}, and it is not installed.",
            setting.version,
            setting.manager.name()
        ),
        source: SetupCommandSource::NodeVersionManager,
    }
}

/// `npm install -g corepack`, for a package manager that needs Corepack.
pub fn corepack(install_cwd: &Path, package_manager: &str) -> SetupCommand {
    SetupCommand {
        command: COREPACK_INSTALL.to_string(),
        cwd: install_cwd.to_path_buf(),
        reason: format!(
            "This folder uses {package_manager}, which runs through Corepack, and Corepack is not installed."
        ),
        source: SetupCommandSource::Corepack,
    }
}

/// The install folder for a manifest.
pub fn install_cwd_for(manifest: &Manifest) -> Option<PathBuf> {
    let repo_root = manifest.path.parent()?;
    resolve_install_cwd(repo_root, manifest.install.install_cwd.as_deref()).ok()
}

/// Every command Statecraft may offer for this manifest.
pub fn allowed_commands(manifest: &Manifest) -> Vec<SetupCommand> {
    match manifest.path.parent() {
        Some(repo_root) => allowed_commands_in(manifest, repo_root),
        None => Vec::new(),
    }
}

/// As [`allowed_commands`], for a manifest that lives outside the folder it
/// builds, such as the one a folder import writes into Statecraft's own build
/// folder. `install.installCwd` resolves against `repo_root`.
pub fn allowed_commands_in(manifest: &Manifest, repo_root: &Path) -> Vec<SetupCommand> {
    let Ok(install_cwd) = resolve_install_cwd(repo_root, manifest.install.install_cwd.as_deref()) else {
        return Vec::new();
    };
    let inputs = manifest.bundle_inputs();
    let mut out = Vec::new();
    if let Some(cmd) = install(&install_cwd, &inputs.install) {
        out.push(cmd);
    }
    if let Some(setting) = inputs.install.node.as_ref().and_then(|n| n.managed()) {
        out.push(node(&install_cwd, &setting));
    }
    if let Some((pm, version, _)) = declared_package_manager(&install_cwd, &inputs.install) {
        // npm needs Corepack only when a version is declared.
        if pm != PackageManager::Npm || version.is_some() {
            out.push(corepack(&install_cwd, pm.binary()));
        }
    }
    out
}

/// Why a command was not run.
pub const NOT_ALLOWED: &str = "Statecraft runs only the install command from statecraft.yaml or package.json, \
     the Node version manager command from statecraft.yaml, or `npm install -g corepack`.";

/// The allowed command for this manifest that matches `command` in `cwd`
/// exactly. Errors with the reason when there is none.
pub fn find_allowed(manifest: &Manifest, command: &str, cwd: &Path) -> Result<SetupCommand, String> {
    pick_allowed(allowed_commands(manifest), command, cwd)
}

fn pick_allowed(allowed: Vec<SetupCommand>, command: &str, cwd: &Path) -> Result<SetupCommand, String> {
    let same_dir = |a: &Path, b: &Path| match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    };
    allowed
        .into_iter()
        .find(|c| c.command == command && same_dir(&c.cwd, cwd))
        .ok_or_else(|| format!("`{command}` was not run in {}. {NOT_ALLOWED}", cwd.display()))
}

/// Why nothing runs on a computer joined to a team server.
pub const TEAM_SERVER_REFUSAL: &str =
    "This computer is joined to a team server, so Statecraft does not run commands for it. \
     Run the command yourself in that folder.";

/// Check a request to run `command` in `cwd` for the design system registered
/// as `(workspace_id, slug)` on this computer. Returns the command and its
/// manifest when the request may run. Refuses on a team server, for a folder
/// too broad to be a project, and for any command [`find_allowed`] does not
/// rebuild from the manifest.
pub fn prepare_registered(
    workspace_id: &str,
    slug: &str,
    command: &str,
    cwd: &Path,
) -> Result<(SetupCommand, Manifest), String> {
    if crate::deployment::team_server().is_some() {
        return Err(TEAM_SERVER_REFUSAL.to_string());
    }
    let canonical = cwd
        .canonicalize()
        .map_err(|e| format!("Statecraft cannot open {}: {e}", cwd.display()))?;
    if crate::folder_serve::is_dangerous_import_root(&canonical) {
        return Err(format!("Statecraft does not run commands in {}.", canonical.display()));
    }
    let entry = crate::live_source::registry::find(workspace_id, slug)
        .map_err(|e| format!("{e:#}"))?
        .ok_or_else(|| format!("`{slug}` is not registered on this computer."))?;
    let manifest_abs = entry
        .manifest_abs()
        .ok_or_else(|| format!("The registration for `{slug}` does not say where its statecraft.yaml is."))?;
    let manifest = crate::live_source::manifest::load_manifest(&manifest_abs)
        .map_err(|e| format!("{e:#}"))?;
    let cmd = find_allowed(&manifest, command, cwd)?;
    Ok((cmd, manifest))
}

/// The file a folder import keeps when its build stops with a command to run:
/// the manifest it built with, in the run's folder under Statecraft's build
/// cache. The design system is not registered yet, so the command is checked
/// against this file.
pub const IMPORT_SETUP_MANIFEST: &str = "setup-manifest.yaml";

/// Where the import run `run_id` keeps [`IMPORT_SETUP_MANIFEST`]: the worker's
/// `<cache>/ds-build/<run_id>/`. Refuses a run id that is not a plain id.
pub fn import_run_manifest(cache_dir: &Path, run_id: &str) -> Result<PathBuf, String> {
    let plain = !run_id.is_empty()
        && run_id.len() <= 64
        && run_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !plain {
        return Err(format!("`{run_id}` is not an import run."));
    }
    Ok(cache_dir.join("ds-build").join(run_id).join(IMPORT_SETUP_MANIFEST))
}

/// Check a request to run `command` in `cwd` for a folder import that is not
/// registered yet. `manifest_path` is the manifest the import built with (see
/// [`import_run_manifest`]) and `repo_root` the folder it imports. Refuses on a
/// team server, for a folder too broad to be a project, for a `cwd` outside
/// `repo_root`, and for any command [`allowed_commands_in`] does not rebuild
/// from the manifest.
pub fn prepare_import_run(
    manifest_path: &Path,
    repo_root: &Path,
    command: &str,
    cwd: &Path,
) -> Result<(SetupCommand, Manifest), String> {
    if crate::deployment::team_server().is_some() {
        return Err(TEAM_SERVER_REFUSAL.to_string());
    }
    let open = |p: &Path| {
        p.canonicalize()
            .map_err(|e| format!("Statecraft cannot open {}: {e}", p.display()))
    };
    let root = open(repo_root)?;
    let canonical = open(cwd)?;
    for dir in [&root, &canonical] {
        if crate::folder_serve::is_dangerous_import_root(dir) {
            return Err(format!("Statecraft does not run commands in {}.", dir.display()));
        }
    }
    if !canonical.starts_with(&root) {
        return Err(format!(
            "Statecraft runs commands for this import only inside {}.",
            root.display()
        ));
    }
    if !manifest_path.is_file() {
        return Err("This import has no command waiting to run. Publish it again.".to_string());
    }
    let manifest = crate::live_source::manifest::load_manifest_with_root(manifest_path, Some(&root))
        .map_err(|e| format!("{e:#}"))?;
    let cmd = pick_allowed(allowed_commands_in(&manifest, &root), command, cwd)?;
    Ok((cmd, manifest))
}

/// The process for `cmd`. Node version manager commands run outside any
/// version manager wrap, since the version they install is not there yet.
/// The rest run under the Node the build uses, with the manifest's `env:`.
fn command_for(cmd: &SetupCommand, manifest: &Manifest) -> Command {
    let mut c = match cmd.source {
        SetupCommandSource::NodeVersionManager => {
            #[cfg(windows)]
            {
                let mut c = Command::new("cmd");
                c.args(["/C", &cmd.command]);
                c
            }
            #[cfg(not(windows))]
            {
                let nvm = manifest.install.node.as_ref().is_some_and(|n| n.manager == Some(VersionManager::Nvm));
                if nvm {
                    // nvm is a shell function, so it needs nvm.sh loaded first.
                    let script = format!(
                        "export NVM_DIR=\"${{NVM_DIR:-$HOME/.nvm}}\"; . \"$NVM_DIR/nvm.sh\"; {}",
                        cmd.command
                    );
                    let mut c = Command::new("bash");
                    c.args(["-lc", &script]);
                    c
                } else {
                    let mut c = Command::new("sh");
                    c.args(["-c", &cmd.command]);
                    c
                }
            }
        }
        _ => {
            crate::node_manager::register_manifest_env(&cmd.cwd, &manifest.install.env);
            crate::node_manager::register_manifest_node(&cmd.cwd, manifest.install.node.as_ref());
            crate::node_manager::build_sh_command(&cmd.command, &cmd.cwd)
        }
    };
    c.current_dir(&cmd.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    c
}

/// How long a cancelled command's process group has to exit after SIGTERM
/// before it gets SIGKILL. The local API uses the same time
/// (`SETUP_STOP_GRACE_MS` in `scripts/local/lib/localApi.mjs`).
pub const SETUP_STOP_GRACE: std::time::Duration = std::time::Duration::from_secs(3);

/// How a setup command ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunOutcome {
    Succeeded,
    Failed,
    /// The user cancelled it, and its process group has been stopped.
    Cancelled,
}

/// Run `cmd`, which must come from [`find_allowed`], and pass each line of
/// output to `on_line`. Returns whether it succeeded.
///
/// The command stays in this process's process group. `statecraft local
/// run-setup-command` uses this: the local API starts it in a group of its
/// own and cancels the run by stopping that whole group.
pub async fn run(
    cmd: &SetupCommand,
    manifest: &Manifest,
    on_line: impl FnMut(&str),
) -> std::io::Result<bool> {
    let outcome = run_inner(cmd, manifest, false, std::future::pending(), on_line).await?;
    Ok(outcome == RunOutcome::Succeeded)
}

/// Run `cmd` like [`run`], in a process group of its own. When `cancel`
/// completes first, send SIGTERM to the whole group, then SIGKILL after
/// [`SETUP_STOP_GRACE`], and return [`RunOutcome::Cancelled`] once the group
/// has gone.
pub async fn run_cancellable(
    cmd: &SetupCommand,
    manifest: &Manifest,
    cancel: impl std::future::Future<Output = ()>,
    on_line: impl FnMut(&str),
) -> std::io::Result<RunOutcome> {
    run_inner(cmd, manifest, true, cancel, on_line).await
}

async fn run_inner(
    cmd: &SetupCommand,
    manifest: &Manifest,
    own_process_group: bool,
    cancel: impl std::future::Future<Output = ()>,
    mut on_line: impl FnMut(&str),
) -> std::io::Result<RunOutcome> {
    let mut command = command_for(cmd, manifest);
    #[cfg(unix)]
    if own_process_group {
        command.process_group(0);
    }
    #[cfg(not(unix))]
    let _ = own_process_group;
    crate::process_registry::configure_no_window(&mut command);
    let mut child = command.spawn()?;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    if let Some(out) = child.stdout.take() {
        let tx = tx.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = tx.send(line);
            }
        });
    }
    if let Some(err) = child.stderr.take() {
        let tx = tx.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = tx.send(line);
            }
        });
    }
    drop(tx);
    tokio::pin!(cancel);
    loop {
        tokio::select! {
            line = rx.recv() => match line {
                Some(line) => on_line(&line),
                None => break,
            },
            () = &mut cancel => {
                crate::process_registry::stop_process_group(&mut child, SETUP_STOP_GRACE).await;
                return Ok(RunOutcome::Cancelled);
            }
        }
    }
    tokio::select! {
        status = child.wait() => Ok(if status?.success() { RunOutcome::Succeeded } else { RunOutcome::Failed }),
        () = &mut cancel => {
            crate::process_registry::stop_process_group(&mut child, SETUP_STOP_GRACE).await;
            Ok(RunOutcome::Cancelled)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live_source::manifest::load_manifest;

    fn write(dir: &Path, rel: &str, body: &str) {
        let p = dir.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, body).unwrap();
    }

    fn manifest(dir: &Path, extra: &str) -> Manifest {
        write(dir, "src/index.ts", "export const A = 1;\n");
        write(
            dir,
            "statecraft.yaml",
            &format!("build:\n  entry: src/index.ts\n  framework: react\n{extra}"),
        );
        load_manifest(&dir.join("statecraft.yaml")).unwrap()
    }

    #[test]
    fn allowed_commands_come_only_from_declared_fields() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        write(dir, "package.json", r#"{"name":"x","packageManager":"pnpm@10.4.1"}"#);
        let m = manifest(dir, "node:\n  manager: fnm\n  version: 22.12.0\n");
        let cmds: Vec<(String, SetupCommandSource)> =
            allowed_commands(&m).into_iter().map(|c| (c.command, c.source)).collect();
        assert_eq!(
            cmds,
            vec![
                ("corepack pnpm install".to_string(), SetupCommandSource::PackageManager),
                ("fnm install 22.12.0".to_string(), SetupCommandSource::NodeVersionManager),
                (COREPACK_INSTALL.to_string(), SetupCommandSource::Corepack),
            ]
        );
    }

    #[test]
    fn a_declared_install_command_is_allowed_as_written() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        write(dir, "package.json", r#"{"name":"x"}"#);
        let m = manifest(dir, "install:\n  installCommand: make deps\n");
        let found = find_allowed(&m, "make deps", dir).unwrap();
        assert_eq!(found.source, SetupCommandSource::InstallCommand);
    }

    #[test]
    fn nothing_declared_means_nothing_allowed() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        write(dir, "package.json", r#"{"name":"x"}"#);
        write(dir, "pnpm-lock.yaml", "");
        let m = manifest(dir, "");
        assert!(allowed_commands(&m).is_empty(), "a lockfile is not a declaration");
    }

    #[test]
    fn other_commands_and_other_folders_are_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        write(dir, "package.json", r#"{"name":"x","packageManager":"npm@10.9.0"}"#);
        // A script in package.json is free text and never a command source.
        write(dir, "package.json", r#"{"name":"x","packageManager":"npm@10.9.0","scripts":{"setup":"rm -rf ~"}}"#);
        let m = manifest(dir, "");
        assert!(find_allowed(&m, "npm install", dir).is_ok());
        let err = find_allowed(&m, "npm run setup", dir).unwrap_err();
        assert!(err.contains(NOT_ALLOWED), "{err}");
        assert!(find_allowed(&m, "npm install; rm -rf ~", dir).is_err());
        assert!(find_allowed(&m, "npm install", &dir.join("src")).is_err(), "another folder");
        assert!(find_allowed(&m, COREPACK_INSTALL, dir).is_err(), "npm needs no Corepack");
    }

    #[test]
    fn npm_with_a_version_runs_through_corepack() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        write(dir, "package.json", r#"{"name":"x"}"#);
        let m = manifest(dir, "install:\n  packageManager: npm@10.9.0\n");
        assert!(find_allowed(&m, "corepack npm@10.9.0 install", dir).is_ok());
        assert!(find_allowed(&m, COREPACK_INSTALL, dir).is_ok(), "Corepack can be installed for it");
    }

    #[test]
    fn import_run_manifests_live_in_the_build_cache() {
        let cache = Path::new("/cache");
        assert_eq!(
            import_run_manifest(cache, "k57abc_1-2").unwrap(),
            Path::new("/cache/ds-build/k57abc_1-2/setup-manifest.yaml")
        );
        for bad in ["", "../x", "a/b", "a b", "a.b", &"a".repeat(65)] {
            assert!(import_run_manifest(cache, bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn an_import_command_is_checked_against_the_import_manifest() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let repo = home.join("me").join("LibreChat");
        write(&repo, "package.json", r#"{"name":"x","packageManager":"npm@10.9.0"}"#);
        write(&repo, "client/package.json", r#"{"name":"client","packageManager":"npm@10.9.0"}"#);
        write(&repo, "client/src/index.ts", "export const A = 1;\n");
        // The manifest sits in Statecraft's build folder, outside the repo.
        let build = tmp.path().join("cache").join("ds-build").join("run1");
        write(
            &build,
            IMPORT_SETUP_MANIFEST,
            "build:\n  entry: client/src/index.ts\n  framework: react\ninstall:\n  installCwd: client\n",
        );
        let manifest_path = build.join(IMPORT_SETUP_MANIFEST);
        let client = repo.join("client");

        let (cmd, _) = prepare_import_run(&manifest_path, &repo, "npm install", &client).unwrap();
        assert_eq!(cmd.command, "npm install");
        assert_eq!(cmd.cwd.canonicalize().unwrap(), client.canonicalize().unwrap());

        let err = prepare_import_run(&manifest_path, &repo, "npm install", &repo).unwrap_err();
        assert!(err.contains(NOT_ALLOWED), "the install folder is client/: {err}");
        let err = prepare_import_run(&manifest_path, &repo, "npm run setup", &client).unwrap_err();
        assert!(err.contains(NOT_ALLOWED), "{err}");
        let other = home.join("me").join("other");
        std::fs::create_dir_all(&other).unwrap();
        let err = prepare_import_run(&manifest_path, &repo, "npm install", &other).unwrap_err();
        assert!(err.contains("only inside"), "{err}");
        let err = prepare_import_run(&build.join("missing.yaml"), &repo, "npm install", &client).unwrap_err();
        assert!(err.contains("no command waiting"), "{err}");
    }

    #[tokio::test]
    async fn run_streams_output_and_reports_the_result() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        write(dir, "package.json", r#"{"name":"x"}"#);
        let m = manifest(dir, "install:\n  installCommand: echo one && echo two 1>&2\n");
        let cmd = find_allowed(&m, "echo one && echo two 1>&2", dir).unwrap();
        let mut lines = Vec::new();
        let ok = run(&cmd, &m, |l| lines.push(l.to_string())).await.unwrap();
        assert!(ok);
        lines.sort();
        assert_eq!(lines, vec!["one".to_string(), "two".to_string()]);

        let m = manifest(dir, "install:\n  installCommand: exit 3\n");
        let cmd = find_allowed(&m, "exit 3", dir).unwrap();
        assert!(!run(&cmd, &m, |_| {}).await.unwrap());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_cancelled_command_stops_with_everything_it_started() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        write(dir, "package.json", r#"{"name":"x"}"#);
        // The command starts a background process that ignores SIGTERM, so
        // only SIGKILL to the group stops it.
        let script = "trap '' TERM; sleep 30 & echo started $!; wait";
        let m = manifest(dir, &format!("install:\n  installCommand: \"{script}\"\n"));
        let cmd = find_allowed(&m, script, dir).unwrap();
        let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel::<()>();
        let mut cancel_tx = Some(cancel_tx);
        let mut sleep_pid = None;
        let outcome = run_cancellable(&cmd, &m, async { let _ = cancel_rx.await; }, |line| {
            if let Some(pid) = line.strip_prefix("started ") {
                sleep_pid = pid.trim().parse::<i32>().ok();
                if let Some(tx) = cancel_tx.take() {
                    let _ = tx.send(());
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(outcome, RunOutcome::Cancelled);
        let pid = nix::unistd::Pid::from_raw(sleep_pid.expect("the command printed its child"));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while nix::sys::signal::kill(pid, None).is_ok() && std::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert_eq!(nix::sys::signal::kill(pid, None), Err(nix::errno::Errno::ESRCH));
    }

    #[tokio::test]
    async fn a_command_that_finishes_is_not_cancelled() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        write(dir, "package.json", r#"{"name":"x"}"#);
        let m = manifest(dir, "install:\n  installCommand: echo done\n");
        let cmd = find_allowed(&m, "echo done", dir).unwrap();
        let outcome = run_cancellable(&cmd, &m, std::future::pending(), |_| {}).await.unwrap();
        assert_eq!(outcome, RunOutcome::Succeeded);
    }
}
