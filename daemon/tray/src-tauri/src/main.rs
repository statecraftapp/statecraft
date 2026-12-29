// Prevents additional console window on Windows in release, do not remove!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod nav_guard;
mod state;
mod sync_process;
mod tray;
mod updater;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Emitter, Manager, RunEvent, WindowEvent,
};
use tauri_plugin_deep_link::DeepLinkExt;

/// Where the rolling daemon log lives. macOS uses the conventional
/// `~/Library/Logs/<app>/`; other platforms fall back under the per-variant
/// state dir. `None` only if the home directory can't be resolved.
fn resolve_log_dir() -> Option<std::path::PathBuf> {
    let home = directories::BaseDirs::new()?.home_dir().to_path_buf();
    #[cfg(target_os = "macos")]
    let dir = home
        .join("Library")
        .join("Logs")
        .join(statecraft_sync_core::build_info::LOG_DIR_NAME);
    #[cfg(not(target_os = "macos"))]
    let dir = home
        .join(statecraft_sync_core::build_info::STATE_DIR_NAME)
        .join("logs");
    Some(dir)
}

fn main() {
    use tracing_subscriber::prelude::*;

    // On Windows, `restart_tray` spawns the new instance with
    // `--relaunch-after-pid <pid>` so we wait for the previous instance to
    // release the `tauri-plugin-single-instance` mutex before initializing it.
    #[cfg(windows)]
    {
        let mut args = std::env::args().skip(1);
        while let Some(arg) = args.next() {
            if arg == "--relaunch-after-pid" {
                if let Some(pid) = args.next().and_then(|s| s.parse::<u32>().ok()) {
                    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
                    while statecraft_sync_core::daemon_status::pid_alive(pid)
                        && std::time::Instant::now() < deadline
                    {
                        std::thread::sleep(std::time::Duration::from_millis(100));
                    }
                }
                break;
            }
        }
    }

    // The tray owns `auth.json`; the CLI owns `cli-auth.json`. `Store::Tray` is
    // already the default, so this line is a declaration rather than a switch.
    // Stating it keeps the pairing visible from both binaries' entry points
    // instead of resting on which variant happens to be the default.
    statecraft_sync_core::auth::use_store(statecraft_sync_core::auth::Store::Tray);

    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| "info,statecraft_sync_core=info,statecraft_tray=info".into());

    // Rolling file log alongside console output (Finder launches discard stdout/stderr).
    // Leak WorkerGuard so buffered lines aren't dropped while the daemon runs.
    let file_layer = resolve_log_dir()
        .filter(|dir| std::fs::create_dir_all(dir).is_ok())
        .map(|dir| {
            let appender = tracing_appender::rolling::daily(&dir, "daemon.log");
            let (non_blocking, guard) = tracing_appender::non_blocking(appender);
            std::mem::forget(guard);
            tracing_subscriber::fmt::layer()
                .with_ansi(false)
                .with_writer(non_blocking)
        });

    tracing_subscriber::registry()
        .with(filter)
        .with(tracing_subscriber::fmt::layer())
        .with(file_layer)
        .init();

    // Must follow `.init()`: a panic logged before there is a subscriber goes
    // nowhere, which is the hole this closes.
    statecraft_sync_core::panic_log::install("tray");

    // A launchd-started process (which a `.app` is) inherits a soft
    // RLIMIT_NOFILE of 256 on macOS, against 1,048,576 in a login shell. At
    // this sync root's size that runs out, and EMFILE then surfaces as
    // "Node.js not found" because a failed spawn cannot say which errno it
    // was. Raise it before any watcher or socket is opened.
    let _ = statecraft_sync_core::fd_limit::raise_open_file_limit();

    // macOS apps launched from Finder / dock / open(1) inherit a minimal
    // PATH that doesn't include user-installed Node (Homebrew, nvm, fnm,
    // Volta, etc.). On Linux, desktop launchers (.desktop) similarly omit
    // ~/.local/bin and version-manager dirs; we append them after existing
    // PATH entries without spawning a login shell. Both run strictly here
    // while single-threaded before Tauri/GTK/Tokio threads start.
    statecraft_sync_core::macos_env::ensure_path_for_tooling();
    statecraft_sync_core::macos_env::ensure_linux_gui_path();
    // The Node runtime this app carries goes LAST on PATH: design-system
    // builds should use the user's own Node when they have one (a repo may pin
    // a version), and fall back to ours when they have none.
    if let Some(bin) = statecraft_sync_core::local_stack::bundled_node_bin_dir() {
        let existing = std::env::var_os("PATH").unwrap_or_default();
        let mut paths: Vec<std::path::PathBuf> = std::env::split_paths(&existing).collect();
        if !paths.contains(&bin) {
            paths.push(bin);
        }
        if let Ok(joined) = std::env::join_paths(paths) {
            std::env::set_var("PATH", joined);
        }
    }

    // Identify the build variant up-front so terminal launches (for
    // debugging) are unambiguous when both prod and dev apps are installed.
    tracing::info!(
        "statecraft-tray build: {} (backend={}, state={})",
        statecraft_sync_core::build_info::BUILD_VARIANT,
        statecraft_sync_core::deployment::backend_url(),
        statecraft_sync_core::build_info::STATE_DIR_NAME,
    );

    let builder = tauri::Builder::default()
        // Must be registered first: on Linux/Windows, clicking a deep link or
        // re-launching from the app menu starts a second process; this plugin
        // forwards deep links to `on_open_url` and wakes the existing instance.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let scheme_prefix = format!(
                "{}://",
                statecraft_sync_core::build_info::DEEP_LINK_SCHEME
            );
            let is_deep_link = argv
                .iter()
                .skip(1)
                .any(|arg| arg.starts_with(&scheme_prefix));
            if !is_deep_link {
                let _ = commands::show_main_window_inner(app.clone());
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init());
    #[cfg(not(feature = "dev"))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    builder
        // Keep the main window pinned to the editor (+ canvas) origin; route
        // any other top-level/frame navigation to the system browser.
        .plugin(nav_guard::init())
        .manage(Arc::new(state::AppState::default()))
        .invoke_handler(tauri::generate_handler![
            commands::get_status,
            commands::load_editor,
            commands::login,
            commands::verify_email_code,
            commands::begin_browser_auth,
            commands::open_oauth_handoff,
            commands::begin_daemon_provision,
            commands::complete_daemon_provision,
            commands::logout,
            commands::choose_folder,
            commands::sync_now,
            commands::suggest_tailwind_paths,
            commands::suggest_panda_config_paths,
            commands::open_folder,
            commands::pick_import_folder,
            commands::list_project_folders,
            commands::read_project_folder,
            commands::project_folder_imported,
            commands::start_folder_import_serve,
            commands::resume_folder_import_serve,
            commands::bind_design_system_folder,
            commands::resolve_design_system_folder,
            commands::serve_folder_for_design_system,
            commands::start_component_apply,
            commands::list_workspaces,
            commands::init_live,
            commands::register_live_manifest,
            commands::read_manifest_slug,
            commands::list_live_design_systems,
            commands::unregister_live_source,
            commands::trigger_live_build,
            commands::start_setup_command,
            commands::get_setup_command,
            commands::current_setup_command,
            commands::cancel_setup_command,
            commands::reveal_in_finder,
            commands::resolve_synced_state_file,
            commands::detect_installed_editors,
            commands::open_in_editor,
            commands::open_external_url,
            commands::restart_tray,
            commands::cli_install_status,
            commands::install_cli,
            commands::uninstall_cli,
            commands::mcp_install_status,
            commands::install_mcp,
            commands::change_request_cli_status,
            commands::start_local_agent_import,
            commands::get_local_agent_import,
            commands::cancel_local_agent_import,
            commands::get_local_agent_writeback_diff,
            commands::request_write_back_confirm,
            commands::decline_local_agent_writeback,
            commands::get_mode,
            commands::join_team_server,
            commands::show_join_team_server,
            commands::take_pending_import_request,
            commands::use_this_mac,
            commands::open_editor_in_browser,
            commands::open_import_run_in_browser,
        ])
        .setup(|app| {
            // Register Tauri's resolved resource directory strictly in-process
            // so `local_stack` finds bundled `local/`, `node/`, and `statecraft`
            // across macOS (.app) and Linux (.deb / .AppImage) layouts.
            if let Ok(res_dir) = app.path().resource_dir() {
                statecraft_sync_core::local_stack::set_resource_dir(res_dir);
            }

            // Register the deep-link handler as early as possible: on macOS
            // the OS may deliver a cold-start URL (app launched via
            // statecraft://... from Finder) before `setup()` returns. The
            // plugin buffers the event and replays it only to listeners
            // attached via `on_open_url`, so registering here guarantees we
            // catch it.
            let deep_link_handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    handle_deep_link_url(&deep_link_handle, &url);
                }
            });
            // On Linux, `.deb` installs register the URL scheme via the system
            // `.desktop` file; calling `register_all()` there would shadow it
            // with a leftover `~/.local/share/applications/` entry. Only
            // register dynamically for AppImage or debug builds.
            #[cfg(target_os = "linux")]
            if std::env::var_os("APPIMAGE").is_some() || cfg!(debug_assertions) {
                if let Err(err) = app.deep_link().register_all() {
                    tracing::debug!("deep-link: register_all failed: {err}");
                }
            }
            // On Windows, NSIS registers the URL scheme on install; register
            // dynamically in debug builds so `cargo tauri dev` receives links.
            #[cfg(all(target_os = "windows", debug_assertions))]
            if let Err(err) = app.deep_link().register_all() {
                tracing::debug!("deep-link: register_all failed: {err}");
            }
            // Cold-start case on Linux/Windows (macOS goes through the
            // RunEvent::Opened path above). Harmless to call on macOS too:
            // `get_current` will be None there if the app started without
            // a URL.
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                let handle = app.handle().clone();
                for url in urls {
                    handle_deep_link_url(&handle, &url);
                }
            }

            // Build the initial tray menu. The menu content is rebuilt on
            // state changes via tray::rebuild_menu. On Linux environments
            // without a StatusNotifier/AppIndicator host (e.g. minimal WMs or
            // headless CI), tray creation can fail; degrade gracefully instead
            // of aborting startup.
            let quit_item = MenuItem::with_id(app, "quit", "Quit Statecraft", true, None::<&str>)?;
            let show_main_item =
                MenuItem::with_id(app, "show_main", "Show Statecraft", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_main_item, &quit_item])?;

            #[allow(unused_mut)]
            let mut tray_builder = TrayIconBuilder::with_id("main")
                .icon(tray::default_tray_icon())
                .menu(&menu)
                .show_menu_on_left_click(!cfg!(target_os = "windows"))
                .on_tray_icon_event(|tray, event| {
                    #[cfg(target_os = "windows")]
                    {
                        use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            let _ = commands::show_main_window_inner(tray.app_handle().clone());
                        }
                    }
                    #[cfg(not(target_os = "windows"))]
                    let _ = (tray, event);
                })
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "quit" => app.exit(0),
                    "show_main" => {
                        // Bring the editor window back (the close button only
                        // hides it; see the CloseRequested interceptor).
                        let _ = commands::show_main_window_inner(app.clone());
                    }
                    "join_team" => commands::show_splash(app, "join"),
                    "use_this_mac" => commands::show_splash(app, "this-mac"),
                    "open_editor_browser" => {
                        if let Err(e) = commands::open_editor_in_browser(app.clone()) {
                            tracing::warn!("could not open the editor: {e}");
                        }
                    }
                    "sync_now" => {
                        let st = app.state::<Arc<state::AppState>>().inner().clone();
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(e) = st.sync_now() {
                                tracing::warn!("tray sync_now failed: {e}");
                            }
                            let _ = tray::rebuild_menu(&handle, &st).await;
                        });
                    }
                    "open_folder" => {
                        use tauri_plugin_opener::OpenerExt;
                        let st = app.state::<Arc<state::AppState>>().inner().clone();
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Some(folder) = st.folder() {
                                let _ = handle.opener().open_path(
                                    folder.to_string_lossy().to_string(),
                                    None::<&str>,
                                );
                            }
                        });
                    }
                    "check_updates" => {
                        let st = app.state::<Arc<state::AppState>>().inner().clone();
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            updater::check_for_updates(handle, st).await;
                        });
                    }
                    "install_update" => {
                        let st = app.state::<Arc<state::AppState>>().inner().clone();
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            updater::install_update(handle, st).await;
                        });
                    }
                    "open_releases" => {
                        updater::open_releases_page(app);
                    }
                    other => {
                        tracing::debug!("unhandled tray menu id: {other}");
                    }
                });
            #[cfg(target_os = "macos")]
            {
                tray_builder = tray_builder.icon_as_template(true);
            }
            let tray_created = match tray_builder.build(app) {
                Ok(_) => true,
                Err(err) => {
                    tracing::warn!(
                        "system tray unavailable ({err}); closing the main window will quit"
                    );
                    false
                }
            };

            // Intercept close to hide instead of quitting when a system tray is
            // present so sync keeps running. If no tray exists (e.g. a trayless
            // Linux WM or GNOME without AppIndicator), let close quit normally
            // so the app isn't stranded.
            if let Some(window) = app.get_webview_window("main") {
                let app_handle = app.handle().clone();
                window.on_window_event(move |event| match event {
                    WindowEvent::CloseRequested { api, .. }
                        if tray_created && has_system_tray_host() =>
                    {
                        api.prevent_close();
                        if let Some(w) = app_handle.get_webview_window("main") {
                            let _ = w.hide();
                        }
                    }
                    _ => {}
                });

                // Show the local splash bundle first so the webview paints immediately while
                // `load_editor` probes reachability and navigates to the editor origin (runtime
                // navigation keeps the dev/prod `build_info` feature flag authoritative).
                // Maximize before showing so the editor fills any display; config width/height
                // remain the un-maximized restore size.
                let _ = window.maximize();
                let _ = window.show();
                let _ = window.set_focus();
            }

            // Kick off the sync runtime. If we're already signed in and a
            // folder is saved, engines start immediately. If bootstrap
            // detects an expired session, surface it by opening the
            // settings window so the login callout is visible.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                if let Err(err) = state::bootstrap(&handle).await {
                    tracing::warn!("bootstrap failed: {err:#}");
                }
                let st = handle.state::<Arc<state::AppState>>().inner().clone();
                let snap = st.snapshot().await;
                if snap.auth_expired {
                    let _ = tray::rebuild_menu(&handle, &st).await;
                    let _ = commands::show_main_window_inner(handle.clone());
                }
            });

            // Folder sync runs in the local stack's `statecraft sync` child,
            // or on a team server in this app's own.
            // Follow what it publishes, for the menu and the design-systems
            // panel.
            let watch_handle = app.handle().clone();
            tauri::async_runtime::spawn(sync_process::watch(watch_handle));

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error building Statecraft tray")
        .run({
            // Flips to `true` the first time `ExitRequested` fires so the
            // follow-up `handle.exit(0)` (after the in-flight-build wind-
            // down) doesn't get prevent_exit'd recursively. Without this
            // flag the handler loops indefinitely and the tray never quits.
            let shutdown_started = Arc::new(AtomicBool::new(false));
            move |app, event| {
                // macOS: clicking the Dock icon on a running app (whose main
                // window is hidden because the user previously closed it) is
                // the standard gesture for "bring this app's window back".
                // Without this handler the Dock icon click does nothing and
                // the app feels broken.
                #[cfg(target_os = "macos")]
                if let RunEvent::Reopen { has_visible_windows, .. } = &event {
                    if !has_visible_windows {
                        let _ = commands::show_main_window_inner(app.clone());
                    }
                }
                // Give in-flight builds time to wind down before exiting so vite's
                // sass-embedded grandchildren don't survive as zombies holding open
                // `node_modules/` handles. `shutdown_started` guards against recursion
                // because `AppHandle::exit(0)` re-emits `RunEvent::ExitRequested`.
                if let RunEvent::ExitRequested { api, .. } = &event {
                    let st = app.state::<Arc<state::AppState>>().inner().clone();
                    if !st.is_update_installing()
                        && !shutdown_started.swap(true, Ordering::SeqCst)
                    {
                        api.prevent_exit();
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            // Stopping the stack stops its sync child, which
                            // winds down its own builds and clears the heartbeat.
                            st.stop_local_stack(std::time::Duration::from_secs(10)).await;
                            st.stop_team_sync().await;
                            handle.exit(0);
                        });
                    }
                    // Second pass (or updater already stopped children): let the
                    // runtime tear the app down cleanly.
                }
                let _ = (app, event);
            }
        });
}

/// Called for every URL delivered to the deep-link plugin (cold start and
/// while-running). Filters to our scheme + `auth-callback` host, spawns an
/// async task to redeem the ticket, and brings the settings window forward
/// so the user sees the result. Unknown URLs are logged and dropped.
fn handle_deep_link_url(app: &tauri::AppHandle, url: &url::Url) {
    let scheme = url.scheme();
    if scheme != statecraft_sync_core::build_info::DEEP_LINK_SCHEME {
        tracing::debug!("deep-link: ignoring unexpected scheme {scheme}");
        return;
    }
    if url.host_str() == Some("open") {
        let Some(path) = url
            .query_pairs()
            .find(|(k, _)| k == "path")
            .map(|(_, v)| v.into_owned())
        else {
            tracing::warn!("deep-link: open link without a path: {url}");
            return;
        };
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            commands::open_editor_path(&handle, &path).await;
        });
        return;
    }
    if url.host_str() == Some("import-components") {
        let request = state::PendingImportRequest::from_url(url);
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let app_state = handle.state::<Arc<state::AppState>>().inner().clone();
            app_state.set_pending_import_request(request).await;
            commands::show_splash(&handle, "import");
            let _ = handle.emit("import-components-requested", ());
        });
        return;
    }
    if url.host_str() != Some("auth-callback") {
        tracing::debug!("deep-link: ignoring unexpected host {:?}", url.host_str());
        return;
    }

    let mut ticket: Option<String> = None;
    let mut state: Option<String> = None;
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "ticket" => ticket = Some(v.into_owned()),
            "state" => state = Some(v.into_owned()),
            _ => {}
        }
    }
    let (Some(ticket), Some(state)) = (ticket, state) else {
        tracing::warn!("deep-link: missing ticket/state in {url}");
        return;
    };

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let app_state = handle.state::<Arc<state::AppState>>().inner().clone();
        // Surface the window first so the user sees the outcome. Cheap no-op
        // if already visible.
        let _ = commands::show_main_window_inner(handle.clone());

        // Two initiators: native tray flow (`begin_browser_auth`) stashed its
        // verifier in Rust and redeems here; webview OAuth flow (`open_oauth_handoff`)
        // holds its own verifier in JS, so we relay the ticket to the webview.
        if let Some(verifier) = app_state.take_pending_handoff(&state).await {
            match commands::redeem_ticket_and_finish(&handle, &app_state, &ticket, &verifier).await
            {
                Ok(_snap) => {
                    tracing::info!("deep-link: native browser auth complete");
                    let _ = tray::rebuild_menu(&handle, &app_state).await;
                    let _ = handle.emit("auth-changed", ());
                }
                Err(err) => {
                    tracing::warn!("deep-link: native browser auth failed: {err}");
                    let _ = handle.emit("auth-handoff-failed", err);
                }
            }
        } else {
            tracing::info!("deep-link: relaying oauth ticket to webview");
            let _ = handle.emit("oauth-ticket", OauthTicketRelay { ticket, state });
        }
    });
}

/// Payload for `oauth-ticket` relaying a browser-minted ticket to the editor
/// webview, which verifies `state` and redeems it with its held verifier.
#[derive(Clone, serde::Serialize)]
struct OauthTicketRelay {
    ticket: String,
    state: String,
}

/// Returns true when the desktop environment can actually display the tray icon.
///
/// On Linux, `libayatana-appindicator3` returns `Ok` from `TrayIconBuilder::build`
/// even when no StatusNotifierWatcher host is running (e.g. GNOME without the
/// AppIndicator extension, minimal WMs, or headless Xvfb). Checking the session
/// D-Bus for an active `StatusNotifierWatcher` prevents hiding the last window
/// with no way to bring it back.
fn has_system_tray_host() -> bool {
    #[cfg(target_os = "linux")]
    {
        let Ok(conn) = zbus::blocking::Connection::session() else {
            return false;
        };
        let Ok(dbus) = zbus::blocking::fdo::DBusProxy::new(&conn) else {
            return false;
        };
        for name in [
            "org.kde.StatusNotifierWatcher",
            "org.freedesktop.StatusNotifierWatcher",
        ] {
            if let Ok(bus_name) = name.try_into() {
                if dbus.name_has_owner(bus_name).unwrap_or(false) {
                    return true;
                }
            }
        }
        tracing::info!(
            "no StatusNotifierWatcher registered on session D-Bus; closing the main window will quit"
        );
        false
    }
    #[cfg(not(target_os = "linux"))]
    {
        true
    }
}
