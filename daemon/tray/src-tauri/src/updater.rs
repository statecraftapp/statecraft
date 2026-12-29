//! Manual-only desktop app update checker and installer.
//!
//! Zero background timers and zero unsolicited outbound requests: Statecraft
//! only contacts GitHub when the user explicitly clicks "Check for updates…"
//! in the system tray menu.
//!
//! Security & platform invariants:
//! - Driven strictly from Rust (tray menu + native dialogs); no updater or
//!   process permissions are exposed to the remote or local webview ACLs.
//! - Dev builds (`--features dev`) never register the updater plugin.
//! - Pre-download installability checks prevent downloading >100 MB only to
//!   fail on read-only `/Applications`, App Translocation, Homebrew Cask, or
//!   Linux `.deb` installs (degrading cleanly to a GitHub Releases link).
//! - Stops owned AND adopted CLI-started `local_stack` + `team_sync` before
//!   swapping binaries, and uses `exec($APPIMAGE)` on Linux to avoid
//!   `tauri-plugin-single-instance` D-Bus deadlocks.

#[cfg(any(target_os = "macos", target_os = "linux", test))]
use std::path::Path;
#[cfg(all(not(feature = "dev"), any(target_os = "macos", target_os = "linux")))]
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

#[cfg(not(feature = "dev"))]
use crate::state::Mode;
use crate::state::AppState;

pub const RELEASES_LATEST_URL: &str =
    "https://github.com/statecraftapp/statecraft/releases/latest";

#[cfg(not(feature = "dev"))]
const UPDATER_MANIFEST_URL: &str =
    "https://github.com/statecraftapp/statecraft/releases/latest/download/latest.json";

const GITHUB_API_LATEST_URL: &str =
    "https://api.github.com/repos/statecraftapp/statecraft/releases/latest";

#[cfg(not(feature = "dev"))]
const STOP_WAIT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[cfg_attr(feature = "dev", allow(dead_code))]
pub enum UpdateStatus {
    #[default]
    Idle,
    Checking,
    /// A cryptographically verifiable in-app update is available.
    Available { version: String },
    /// A newer release exists, but this install method (`.deb`, Homebrew Cask,
    /// read-only `/Applications`, or build without `STATECRAFT_UPDATER_PUBKEY`)
    /// should update manually via GitHub Releases.
    DownloadOnly { version: String },
    Installing { version: String },
    UpToDate,
    Error(String),
}

impl UpdateStatus {
    pub fn has_update(&self) -> bool {
        matches!(
            self,
            Self::Available { .. } | Self::DownloadOnly { .. }
        )
    }
}

/// Optional Ed25519 minisign public key injected at compile time in CI via
/// `STATECRAFT_UPDATER_PUBKEY`. When absent (e.g. local source builds), manual
/// checks still work via GitHub Releases API and offer a Download link.
#[cfg(not(feature = "dev"))]
fn updater_pubkey() -> Option<&'static str> {
    option_env!("STATECRAFT_UPDATER_PUBKEY")
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

#[cfg(any(target_os = "macos", test))]
fn is_macos_path_auto_updatable(exe_path: &Path) -> bool {
    let s = exe_path.to_string_lossy();
    if s.contains("/AppTranslocation/")
        || s.starts_with("/Volumes/")
        || s.starts_with("/opt/homebrew/Caskroom/")
        || s.starts_with("/usr/local/Caskroom/")
    {
        return false;
    }
    true
}

/// Homebrew Cask moves `Statecraft.app` into `/Applications/Statecraft.app`
/// rather than running it from Caskroom, so check the Caskroom receipt
/// directories to avoid overwriting a Homebrew-managed bundle in place.
#[cfg(any(target_os = "macos", test))]
fn is_macos_homebrew_cask_install(app_root: &Path, caskroom_dirs: &[&Path]) -> bool {
    if app_root != Path::new("/Applications/Statecraft.app") {
        return false;
    }
    caskroom_dirs.iter().any(|dir| dir.is_dir())
}

#[cfg(all(not(feature = "dev"), any(target_os = "macos", target_os = "linux")))]
fn probe_dir_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(
        ".statecraft-update-probe-{}",
        std::process::id()
    ));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(all(not(feature = "dev"), target_os = "macos"))]
fn macos_app_bundle_root(exe_path: &Path) -> Option<PathBuf> {
    for ancestor in exe_path.ancestors() {
        if ancestor.extension().and_then(|e| e.to_str()) == Some("app") {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

/// Returns true only when this installation can be safely replaced in-place by
/// `tauri-plugin-updater` without privilege escalation or package-manager drift.
#[cfg(not(feature = "dev"))]
pub fn can_auto_install() -> bool {
    if cfg!(feature = "dev") {
        return false;
    }

    #[cfg(target_os = "macos")]
    {
        let Ok(exe) = std::env::current_exe() else {
            return false;
        };
        if !is_macos_path_auto_updatable(&exe) {
            return false;
        }
        let Some(app_root) = macos_app_bundle_root(&exe) else {
            return false;
        };
        if is_macos_homebrew_cask_install(
            &app_root,
            &[
                Path::new("/opt/homebrew/Caskroom/statecraft"),
                Path::new("/usr/local/Caskroom/statecraft"),
            ],
        ) {
            return false;
        }
        let Some(parent) = app_root.parent() else {
            return false;
        };
        probe_dir_writable(&app_root) && probe_dir_writable(parent)
    }

    #[cfg(target_os = "linux")]
    {
        let Some(appimage) = std::env::var_os("APPIMAGE").filter(|v| !v.is_empty()) else {
            // `.deb` or system install — never attempt self-overwrite.
            return false;
        };
        let path = PathBuf::from(appimage);
        path.parent().is_some_and(probe_dir_writable)
    }

    #[cfg(target_os = "windows")]
    {
        true
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        false
    }
}

pub fn is_newer_version(current_raw: &str, candidate_raw: &str) -> bool {
    let Ok(current) = semver::Version::parse(current_raw.trim_start_matches('v')) else {
        return false;
    };
    let Ok(candidate) = semver::Version::parse(candidate_raw.trim_start_matches('v')) else {
        return false;
    };
    // Never suggest prereleases on the stable channel.
    if !candidate.pre.is_empty() {
        return false;
    }
    candidate > current
}

#[derive(serde::Deserialize)]
struct GithubLatestRelease {
    tag_name: String,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    draft: bool,
}

async fn check_github_latest_version() -> anyhow::Result<Option<String>> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent(format!("statecraft-tray/{}", env!("CARGO_PKG_VERSION")))
        .build()?;
    let resp = client
        .get(GITHUB_API_LATEST_URL)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await?
        .error_for_status()?;
    let release: GithubLatestRelease = resp.json().await?;
    if release.draft || release.prerelease {
        return Ok(None);
    }
    let version = release.tag_name.trim_start_matches('v').to_string();
    if is_newer_version(env!("CARGO_PKG_VERSION"), &version) {
        Ok(Some(version))
    } else {
        Ok(None)
    }
}

pub fn open_releases_page(app: &AppHandle) {
    if let Err(err) = app.opener().open_url(RELEASES_LATEST_URL, None::<&str>) {
        tracing::warn!("updater: could not open releases page: {err}");
    }
}

/// Triggered manually from the system tray's "Check for updates…" menu item.
pub async fn check_for_updates(app: AppHandle, state: Arc<AppState>) {
    if matches!(
        state.update_status().await,
        UpdateStatus::Checking | UpdateStatus::Installing { .. }
    ) {
        return;
    }
    state.set_update_status(UpdateStatus::Checking).await;
    let _ = crate::tray::rebuild_menu(&app, &state).await;

    #[cfg(not(feature = "dev"))]
    if can_auto_install() {
        if let Some(pubkey) = updater_pubkey() {
            match check_with_tauri_updater(&app, pubkey).await {
                Ok(Some(version)) => {
                    state
                        .set_update_status(UpdateStatus::Available {
                            version: version.clone(),
                        })
                        .await;
                    let _ = crate::tray::rebuild_menu(&app, &state).await;
                    app.dialog()
                        .message(format!(
                            "Statecraft v{version} is available (you are running v{}).\n\n\
                             Choose \"Install update (v{version}) & Restart\" from the Statecraft menu to install it.",
                            env!("CARGO_PKG_VERSION")
                        ))
                        .title("Update available")
                        .kind(MessageDialogKind::Info)
                        .show(|_| {});
                    return;
                }
                Ok(None) => {
                    state.set_update_status(UpdateStatus::UpToDate).await;
                    let _ = crate::tray::rebuild_menu(&app, &state).await;
                    app.dialog()
                        .message(format!(
                            "Statecraft v{} is up to date.",
                            env!("CARGO_PKG_VERSION")
                        ))
                        .title("No updates available")
                        .kind(MessageDialogKind::Info)
                        .show(|_| {});
                    return;
                }
                Err(err) => {
                    tracing::warn!("updater: signed manifest check failed, falling back to GitHub API: {err:#}");
                }
            }
        }
    }

    match check_github_latest_version().await {
        Ok(Some(version)) => {
            state
                .set_update_status(UpdateStatus::DownloadOnly {
                    version: version.clone(),
                })
                .await;
            let _ = crate::tray::rebuild_menu(&app, &state).await;
            let app_for_dialog = app.clone();
            app.dialog()
                .message(format!(
                    "Statecraft v{version} is available (you are running v{}).\n\n\
                     Open the GitHub release page to download it?",
                    env!("CARGO_PKG_VERSION")
                ))
                .title("Update available")
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Open Releases".to_string(),
                    "Later".to_string(),
                ))
                .show(move |confirmed| {
                    if confirmed {
                        open_releases_page(&app_for_dialog);
                    }
                });
        }
        Ok(None) => {
            state.set_update_status(UpdateStatus::UpToDate).await;
            let _ = crate::tray::rebuild_menu(&app, &state).await;
            app.dialog()
                .message(format!(
                    "Statecraft v{} is up to date.",
                    env!("CARGO_PKG_VERSION")
                ))
                .title("No updates available")
                .kind(MessageDialogKind::Info)
                .show(|_| {});
        }
        Err(err) => {
            tracing::warn!("updater: update check failed: {err:#}");
            state
                .set_update_status(UpdateStatus::Error(err.to_string()))
                .await;
            let _ = crate::tray::rebuild_menu(&app, &state).await;
            app.dialog()
                .message(format!("Could not check for updates: {err}"))
                .title("Update check failed")
                .kind(MessageDialogKind::Error)
                .show(|_| {});
        }
    }
}

#[cfg(not(feature = "dev"))]
async fn check_with_tauri_updater(app: &AppHandle, pubkey: &str) -> anyhow::Result<Option<String>> {
    use tauri_plugin_updater::UpdaterExt;
    let endpoint = url::Url::parse(UPDATER_MANIFEST_URL)?;
    let updater = app
        .updater_builder()
        .pubkey(pubkey)
        .endpoints(vec![endpoint])?
        .build()?;
    let update = updater.check().await?;
    Ok(update.map(|u| u.version))
}

#[cfg(not(feature = "dev"))]
static INSTALL_IN_FLIGHT: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(not(feature = "dev"))]
struct InstallInFlightGuard;

#[cfg(not(feature = "dev"))]
impl Drop for InstallInFlightGuard {
    fn drop(&mut self) {
        INSTALL_IN_FLIGHT.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Triggered manually when the user clicks "Install update (vX.Y.Z) & Restart".
pub async fn install_update(app: AppHandle, state: Arc<AppState>) {
    #[cfg(feature = "dev")]
    {
        let _ = (app, state);
        return;
    }

    #[cfg(not(feature = "dev"))]
    {
        use std::sync::atomic::Ordering;
        use tauri_plugin_updater::UpdaterExt;

        if INSTALL_IN_FLIGHT.swap(true, Ordering::SeqCst) {
            return;
        }
        let _in_flight = InstallInFlightGuard;

        if matches!(
            state.update_status().await,
            UpdateStatus::Checking | UpdateStatus::Installing { .. }
        ) {
            return;
        }

        let Some(pubkey) = updater_pubkey() else {
            open_releases_page(&app);
            return;
        };
        if !can_auto_install() {
            open_releases_page(&app);
            return;
        }

        if state.has_active_agent_runs().await {
            let (tx, rx) = tokio::sync::oneshot::channel();
            app.dialog()
                .message(
                    "A coding-agent run is currently in progress. Installing the update will \
                     stop it and restart Statecraft. Continue?",
                )
                .title("Install update?")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Install & Restart".to_string(),
                    "Cancel".to_string(),
                ))
                .show(move |confirmed| {
                    let _ = tx.send(confirmed);
                });
            if !rx.await.unwrap_or(false) {
                return;
            }
        }

        let endpoint = match url::Url::parse(UPDATER_MANIFEST_URL) {
            Ok(u) => u,
            Err(err) => {
                tracing::error!("updater: invalid endpoint URL: {err}");
                return;
            }
        };
        let updater = match app
            .updater_builder()
            .pubkey(pubkey)
            .endpoints(vec![endpoint])
            .and_then(|b| b.build())
        {
            Ok(u) => u,
            Err(err) => {
                tracing::warn!("updater: failed to build updater: {err}");
                open_releases_page(&app);
                return;
            }
        };

        let update = match updater.check().await {
            Ok(Some(u)) => u,
            Ok(None) => {
                state.set_update_status(UpdateStatus::UpToDate).await;
                let _ = crate::tray::rebuild_menu(&app, &state).await;
                return;
            }
            Err(err) => {
                tracing::warn!("updater: check before install failed: {err}");
                open_releases_page(&app);
                return;
            }
        };

        let version = update.version.clone();
        state
            .set_update_status(UpdateStatus::Installing {
                version: version.clone(),
            })
            .await;
        let _ = crate::tray::rebuild_menu(&app, &state).await;

        // Download & verify signature BEFORE stopping local stack or team sync.
        let bytes = match update.download(|_, _| {}, || {}).await {
            Ok(b) => b,
            Err(err) => {
                tracing::warn!("updater: download/verification failed: {err}");
                state
                    .set_update_status(UpdateStatus::DownloadOnly {
                        version: version.clone(),
                    })
                    .await;
                let _ = crate::tray::rebuild_menu(&app, &state).await;
                app.dialog()
                    .message(format!(
                        "Could not download or verify Statecraft v{version}: {err}\n\n\
                         You can download it manually from GitHub Releases."
                    ))
                    .title("Update download failed")
                    .kind(MessageDialogKind::Error)
                    .show(|_| {});
                return;
            }
        };

        // Mark update-installing so RunEvent::ExitRequested doesn't re-enter prevent_exit().
        state.set_update_installing(true);

        // Stop owned stack, any adopted CLI-started stack, and team sync cleanly.
        state.stop_local_stack(STOP_WAIT).await;
        let _ = tokio::task::spawn_blocking(|| {
            let _ = statecraft_sync_core::local_stack::stop_and_wait(STOP_WAIT);
        })
        .await;
        state.stop_team_sync().await;

        if let Err(err) = update.install(&bytes) {
            tracing::error!("updater: install failed: {err}");
            state.set_update_installing(false);
            // Restore runtime for whichever mode the user is in.
            match crate::state::mode() {
                Mode::ThisMac => {
                    let _ = state.ensure_local_stack().await;
                }
                Mode::TeamServer => {
                    state.start_team_sync().await;
                }
                Mode::Unchosen => {}
            }
            state
                .set_update_status(UpdateStatus::DownloadOnly {
                    version: version.clone(),
                })
                .await;
            let _ = crate::tray::rebuild_menu(&app, &state).await;
            app.dialog()
                .message(format!(
                    "Could not install Statecraft v{version}: {err}\n\n\
                     You can download it manually from GitHub Releases."
                ))
                .title("Update install failed")
                .kind(MessageDialogKind::Error)
                .show(|_| {});
            return;
        }

        // Platform-specific relaunch:
        // - macOS: app.restart() relaunches the replaced .app cleanly.
        // - Linux AppImage: exec($APPIMAGE) in-place so tauri-plugin-single-instance's
        //   D-Bus lock is not held by a still-exiting parent, clearing FUSE mount vars.
        // - Windows NSIS (passive): installer exits & relaunches the app itself.
        #[cfg(target_os = "macos")]
        {
            app.restart();
        }

        #[cfg(target_os = "linux")]
        {
            use std::os::unix::process::CommandExt;
            if let Some(appimage) = std::env::var_os("APPIMAGE").filter(|v| !v.is_empty()) {
                let exe = PathBuf::from(appimage);
                let err = std::process::Command::new(&exe)
                    .env_remove(statecraft_sync_core::macos_env::PATH_ENRICHED_ENV)
                    .env_remove("APPDIR")
                    .env_remove("OWD")
                    .env_remove("ARGV0")
                    .exec();
                tracing::error!("updater: exec({}) failed: {err}", exe.display());
            }
            app.exit(0);
        }

        #[cfg(target_os = "windows")]
        {
            // NSIS passive installer handles exiting and relaunching.
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capabilities_never_grant_updater_or_process_permissions() {
        let default_cap = include_str!("../capabilities/default.json");
        let remote_cap = include_str!("../capabilities/remote.json");
        for (name, cap) in [("default.json", default_cap), ("remote.json", remote_cap)] {
            assert!(
                !cap.contains("\"updater:"),
                "{name} must not grant any updater:* capability to webview JS"
            );
            assert!(
                !cap.contains("\"process:"),
                "{name} must not grant any process:* capability to webview JS"
            );
        }
    }

    #[test]
    fn macos_install_path_rejects_caskroom_volumes_and_translocation() {
        assert!(is_macos_path_auto_updatable(Path::new(
            "/Applications/Statecraft.app/Contents/MacOS/statecraft-tray"
        )));
        assert!(!is_macos_path_auto_updatable(Path::new(
            "/opt/homebrew/Caskroom/statecraft/3.5.0/Statecraft.app/Contents/MacOS/statecraft-tray"
        )));
        assert!(!is_macos_path_auto_updatable(Path::new(
            "/usr/local/Caskroom/statecraft/3.5.0/Statecraft.app/Contents/MacOS/statecraft-tray"
        )));
        assert!(!is_macos_path_auto_updatable(Path::new(
            "/Volumes/Statecraft/Statecraft.app/Contents/MacOS/statecraft-tray"
        )));
        assert!(!is_macos_path_auto_updatable(Path::new(
            "/private/var/folders/xx/AppTranslocation/ABC/d/Statecraft.app/Contents/MacOS/statecraft-tray"
        )));
    }

    #[test]
    fn macos_homebrew_cask_detection_checks_caskroom_receipt() {
        let dir = std::env::temp_dir().join(format!(
            "statecraft-updater-cask-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let cask_dir = dir.join("Caskroom/statecraft");
        let missing_dir = dir.join("Caskroom/missing");
        std::fs::create_dir_all(&cask_dir).unwrap();

        assert!(is_macos_homebrew_cask_install(
            Path::new("/Applications/Statecraft.app"),
            &[missing_dir.as_path(), cask_dir.as_path()],
        ));
        assert!(!is_macos_homebrew_cask_install(
            Path::new("/Applications/Statecraft.app"),
            &[missing_dir.as_path()],
        ));
        assert!(!is_macos_homebrew_cask_install(
            Path::new("/Users/alice/Applications/Statecraft.app"),
            &[cask_dir.as_path()],
        ));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn semver_newer_comparison_skips_prereleases() {
        assert!(is_newer_version("3.5.0", "v3.6.0"));
        assert!(is_newer_version("3.5.0", "3.5.1"));
        assert!(!is_newer_version("3.5.0", "v3.5.0"));
        assert!(!is_newer_version("3.5.0", "v3.4.9"));
        assert!(!is_newer_version("3.5.0", "v3.6.0-rc.1"));
    }
}
