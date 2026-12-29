//! Compile-time dev/prod constants. The `dev` cargo feature gives a build its
//! own state directory, app name and editor ports, so a dev build can coexist
//! on the same machine as a release install without stepping on its auth /
//! settings / sync folder.
//!
//! Prefer these constants over hardcoding URLs or directory names in
//! downstream crates; they are the single source of truth.

/// The backend used when no deployment is saved in settings
/// (`deployment.rs`): the one-machine stack `statecraft local start` runs. A
/// team server is chosen with `statecraft login`. Both variants use
/// the local stack's default port; a dev build differs only in the editor
/// and canvas ports, which are `npm run dev`'s.
pub const DEFAULT_BACKEND_URL: &str = "http://127.0.0.1:3290";

/// Directory under `$HOME` where auth, session id, and tray settings are
/// stored. Prod and dev builds use distinct directories so they don't
/// clobber each other's tokens when both are installed.
#[cfg(not(feature = "dev"))]
pub const STATE_DIR_NAME: &str = ".statecraft";

#[cfg(feature = "dev")]
pub const STATE_DIR_NAME: &str = ".statecraft-dev";

/// Human-readable name for this build variant. Appears in a log line on
/// startup so tray launches from the command line self-identify.
#[cfg(not(feature = "dev"))]
pub const BUILD_VARIANT: &str = "production";

#[cfg(feature = "dev")]
pub const BUILD_VARIANT: &str = "development";

/// Installed app display name, used as the subdirectory under the OS log
/// location (`~/Library/Logs/<LOG_DIR_NAME>/` on macOS). Matches the Tauri
/// app name in `tauri.conf.json` / `tauri.dev.conf.json` so prod and dev
/// builds write to separate log folders.
#[cfg(not(feature = "dev"))]
pub const LOG_DIR_NAME: &str = "Statecraft";

#[cfg(feature = "dev")]
pub const LOG_DIR_NAME: &str = "Statecraft Dev";

/// The editor host that owns the auth handoff page at `/auth/desktop`. Must
/// match the Backend deployment the tray is configured against, because the
/// handoff calls `api.desktopAuth.mintTicket` on that deployment's backend.
#[cfg(not(feature = "dev"))]
pub const DEFAULT_SITE_URL: &str = "http://editor.localhost:6310";

#[cfg(feature = "dev")]
pub const DEFAULT_SITE_URL: &str = "http://editor.localhost:4200";

/// Origin of the cross-origin canvas iframe the editor mounts. The desktop
/// shell's navigation guard (issue #221) allows top-level/frame navigations to
/// this origin to load in the WKWebView; everything else opens in the system
/// browser. Feature-gated exactly like `DEFAULT_SITE_URL` so a prod build never
/// allow-lists dev origins. Mirrors `VITE_CANVAS_ORIGIN` / the dev default in
/// `src/bridge/origins.ts`.
#[cfg(not(feature = "dev"))]
pub const DEFAULT_CANVAS_URL: &str = "http://canvas.localhost:6311";

#[cfg(feature = "dev")]
pub const DEFAULT_CANVAS_URL: &str = "http://canvas.localhost:4201";

/// Custom URL scheme the OS routes back to this tray after the browser
/// completes the auth handoff. Prod and dev use distinct schemes so a
/// developer can have both installed without LaunchServices arbitrating
/// between them.
#[cfg(not(feature = "dev"))]
pub const DEEP_LINK_SCHEME: &str = "statecraft";

#[cfg(feature = "dev")]
pub const DEEP_LINK_SCHEME: &str = "statecraft-dev";

/// Binary name for the installed CLI symlink. Prod and dev use distinct names
/// so both builds can coexist on PATH.
#[cfg(not(feature = "dev"))]
pub const CLI_BIN_NAME: &str = "statecraft";

#[cfg(feature = "dev")]
pub const CLI_BIN_NAME: &str = "statecraft-dev";

/// Target path for the user-installed CLI symlink.
///
/// - macOS: `/usr/local/bin/statecraft` (or `statecraft-dev`)
/// - Linux: `$XDG_BIN_HOME/statecraft` (only when `XDG_BIN_HOME` is an absolute
///   path per the XDG spec), otherwise `$HOME/.local/bin/statecraft` (requires
///   no root/polkit elevation).
pub fn cli_install_path() -> std::path::PathBuf {
    #[cfg(target_os = "macos")]
    {
        std::path::PathBuf::from("/usr/local/bin").join(CLI_BIN_NAME)
    }
    #[cfg(target_os = "windows")]
    {
        let base = std::env::var_os("LOCALAPPDATA")
            .map(std::path::PathBuf::from)
            .or_else(|| {
                directories::BaseDirs::new()
                    .map(|b| b.home_dir().join("AppData").join("Local"))
            })
            .unwrap_or_else(|| std::path::PathBuf::from("."));
        base.join(LOG_DIR_NAME).join(format!("{CLI_BIN_NAME}.exe"))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        cli_install_path_for(
            std::env::var_os("XDG_BIN_HOME").map(std::path::PathBuf::from).as_deref(),
            directories::BaseDirs::new().map(|b| b.home_dir().to_path_buf()).as_deref(),
        )
    }
}

#[cfg(any(not(any(target_os = "macos", target_os = "windows")), test))]
pub(crate) fn cli_install_path_for(
    xdg_bin_home: Option<&std::path::Path>,
    home_dir: Option<&std::path::Path>,
) -> std::path::PathBuf {
    if let Some(xdg) = xdg_bin_home.filter(|p| p.is_absolute()) {
        return xdg.join(CLI_BIN_NAME);
    }
    if let Some(home) = home_dir {
        return home.join(".local").join("bin").join(CLI_BIN_NAME);
    }
    std::path::PathBuf::from("/usr/local/bin").join(CLI_BIN_NAME)
}

#[cfg(all(test, unix))]
mod cli_install_path_tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn prefers_absolute_xdg_bin_home() {
        let p = cli_install_path_for(Some(Path::new("/custom/bin")), Some(Path::new("/home/alice")));
        assert_eq!(p, Path::new("/custom/bin").join(CLI_BIN_NAME));
    }

    #[test]
    fn ignores_relative_xdg_bin_home() {
        let p = cli_install_path_for(Some(Path::new("./bin")), Some(Path::new("/home/alice")));
        assert_eq!(p, Path::new("/home/alice/.local/bin").join(CLI_BIN_NAME));
    }

    #[test]
    fn defaults_to_dot_local_bin_under_home() {
        let p = cli_install_path_for(None, Some(Path::new("/home/alice")));
        assert_eq!(p, Path::new("/home/alice/.local/bin").join(CLI_BIN_NAME));
    }
}
