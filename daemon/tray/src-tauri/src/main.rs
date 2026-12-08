// Prevents additional console window on Windows in release, do not remove!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod nav_guard;
mod state;
mod sync_process;
mod tray;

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

    // The tray owns `auth.json`; the CLI owns `cli-auth.json`. `Store::Tray` is
    // already the default, so this line is a declaration rather than a switch.
    // Stating it keeps the pairing visible from both binaries' entry points
    // instead of resting on which variant happens to be the default.
    statecraft_sync_core::auth::use_store(statecraft_sync_core::auth::Store::Tray);

    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| "info,statecraft_sync_core=info,statecraft_tray=info".into());

    // Persistent rolling file log alongside the existing console layer. A tray
    // launched from Finder has its stdout/stderr discarded, so without this a
    // silent watcher stall (issue #178) leaves no trail to diagnose. The
    // non-blocking writer's WorkerGuard must outlive the process, so we leak
    // it (same rationale as the engine observer's mem::forget) and buffered
    // lines aren't dropped on a long-lived daemon.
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
    // Volta, etc.). Without this enrichment, every kind:live build fails
    // with "Node.js not found" even though the user has Node installed.
    // No-op on non-macOS targets.
    statecraft_sync_core::macos_env::ensure_path_for_tooling();
    // The Node runtime this app carries goes LAST on PATH: design-system
    // builds should use the user's own Node when they have one (a repo may pin
    // a version), and fall back to ours when they have none.
    if let Some(bin) = statecraft_sync_core::local_stack::bundled_node_bin_dir() {
        let path = std::env::var("PATH").unwrap_or_default();
        std::env::set_var("PATH", format!("{path}:{}", bin.display()));
    }

    // Identify the build variant up-front so terminal launches (for
    // debugging) are unambiguous when both prod and dev apps are installed.
    tracing::info!(
        "statecraft-tray build: {} (convex={}, state={})",
        statecraft_sync_core::build_info::BUILD_VARIANT,
        statecraft_sync_core::deployment::convex_url(),
        statecraft_sync_core::build_info::STATE_DIR_NAME,
    );

    tauri::Builder::default()
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        // Keep the main window pinned to the editor (+ canvas) origin; route
        // any other top-level/frame navigation to the system browser (#221).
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
            commands::start_folder_import_serve,
            commands::resume_folder_import_serve,
            commands::bind_design_system_folder,
            commands::resolve_design_system_folder,
            commands::serve_folder_for_design_system,
            commands::start_component_apply,
            commands::list_workspaces,
            commands::init_live,
            commands::register_live_manifest,
            commands::list_live_design_systems,
            commands::unregister_live_source,
            commands::trigger_live_build,
            commands::reveal_in_finder,
            commands::open_external_url,
            commands::restart_tray,
            commands::cli_install_status,
            commands::install_cli,
            commands::uninstall_cli,
            commands::mcp_install_status,
            commands::install_mcp,
            commands::start_local_agent_import,
            commands::get_local_agent_import,
            commands::cancel_local_agent_import,
            commands::get_mode,
            commands::join_team_server,
            commands::show_join_team_server,
            commands::take_pending_import_request,
            commands::use_this_mac,
            commands::open_editor_in_browser,
        ])
        .setup(|app| {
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

            // macOS: run as a regular Dock app. Earlier builds started as
            // Accessory (tray-only, no Dock slot) and only briefly promoted
            // to Regular while the settings window was visible. The tray has
            // since grown into a first-class UI (folder chooser, importer
            // wizard, per-project sync status) that benefits from Dock-icon
            // discovery and Cmd+Tab. The tray icon still works; it's
            // independent of activation policy.

            // Intercept the main window's close button so closing the
            // settings window only hides it. Otherwise macOS's "last window
            // closed quits the app" rule would kill sync.
            //
            // Then make the window visible at launch. The Tauri config
            // pins `visible: false` so the window doesn't flash before
            // the close-button interceptor wires up; with the interceptor
            // in place it's safe to surface it. Without this, users had
            // to click the tray icon or Dock icon every launch just to
            // see the panel.
            if let Some(window) = app.get_webview_window("main") {
                let app_handle = app.handle().clone();
                window.on_window_event(move |event| match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        if let Some(w) = app_handle.get_webview_window("main") {
                            let _ = w.hide();
                        }
                    }
                    _ => {}
                });

                // At first paint the window shows the local splash bundle
                // (frontendDist). Its JS calls the `load_editor` command, which
                // probes the hosted editor's reachability and navigates the
                // window there once it's up, or leaves the offline shell
                // showing with a Retry when it isn't (see commands::load_editor
                // + daemon/tray/src/SplashOffline.tsx). Showing the window now
                // paints the splash immediately instead of a blank WKWebView
                // while the remote editor loads. The native shell stays thin:
                // the editor auto-updates via normal web deploys, and at its
                // real origin the CSP, the same-origin /api/ds-assets proxy, the
                // cross-origin canvas iframe, OAuth redirects, and the
                // isAppHost() host check all keep working unchanged. Runtime
                // navigate rather than a static config `url` keeps the dev/prod
                // build_info feature flag authoritative. (Issue #221.)
                // Maximize before showing so the shell fills the available
                // screen area on first paint. The window hosts the entire web
                // editor, so a small fixed frame felt cramped. Maximize adapts
                // to whatever display the user is on (a fixed larger size would
                // overflow smaller laptop screens); the config width/height act
                // as the restore size once the user un-maximizes. (Issue #221.)
                let _ = window.maximize();
                let _ = window.show();
                let _ = window.set_focus();
            }

            // Build the initial tray menu. The menu content is rebuilt on
            // state changes via tray::rebuild_menu.
            let quit_item = MenuItem::with_id(app, "quit", "Quit Statecraft", true, None::<&str>)?;
            let show_main_item =
                MenuItem::with_id(app, "show_main", "Show Statecraft", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_main_item, &quit_item])?;

            // macOS menu-bar template image: monochrome PNG that the system
            // auto-recolors for light/dark/menu-open. We embed the 44×44
            // (@2x) PNG and tell macOS it's a template via
            // icon_as_template(true).
            let tray_icon = tauri::include_image!("icons/tray/trayIcon@2x.png");

            let _tray = TrayIconBuilder::with_id("main")
                .icon(tray_icon)
                .icon_as_template(true)
                .menu(&menu)
                .show_menu_on_left_click(true)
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
                    other => {
                        tracing::debug!("unhandled tray menu id: {other}");
                    }
                })
                .build(app)?;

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
                // Quit (Cmd+Q / Quit Statecraft menu item) gives in-flight
                // live builds 3 seconds to wind down before letting the app
                // exit. Without this, vite's sass-embedded / dart-sass
                // grandchildren can survive as zombies reparented to launchd,
                // holding open file handles on `node_modules/`, which is the
                // trash-emptying bug that motivated this work.
                // See `core/src/process_registry.rs`.
                //
                // The `shutdown_started` flag exists because
                // `AppHandle::exit(0)` re-emits `RunEvent::ExitRequested`.
                // Without it, the second pass through this branch would
                // prevent_exit() again, spawn another wind-down task,
                // exit() again, and recurse forever. The original symptom
                // was "the Quit menu item does nothing."
                if let RunEvent::ExitRequested { api, .. } = &event {
                    if !shutdown_started.swap(true, Ordering::SeqCst) {
                        api.prevent_exit();
                        let st = app.state::<Arc<state::AppState>>().inner().clone();
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            // Stopping the stack stops its sync child, which
                            // winds down its own builds and clears the heartbeat.
                            st.stop_local_stack(std::time::Duration::from_secs(10)).await;
                            st.stop_team_sync().await;
                            handle.exit(0);
                        });
                    }
                    // Second pass: flag was already true. Don't call
                    // prevent_exit; let the runtime tear the app down.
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
        let mut server: Option<String> = None;
        let mut workspace_ref: Option<String> = None;
        for (k, v) in url.query_pairs() {
            match k.as_ref() {
                "server" => {
                    let trimmed = v.trim();
                    if let Ok(parsed) = url::Url::parse(trimmed) {
                        if matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some()
                        {
                            let origin = match parsed.port() {
                                Some(p) => {
                                    format!("{}://{}:{p}", parsed.scheme(), parsed.host_str().unwrap_or_default())
                                }
                                None => {
                                    format!("{}://{}", parsed.scheme(), parsed.host_str().unwrap_or_default())
                                }
                            };
                            server = Some(origin);
                        }
                    }
                }
                "workspace" => {
                    let trimmed = v.trim();
                    if !trimmed.is_empty()
                        && trimmed.len() <= 128
                        && trimmed
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                    {
                        workspace_ref = Some(trimmed.to_string());
                    }
                }
                _ => {}
            }
        }
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let app_state = handle.state::<Arc<state::AppState>>().inner().clone();
            app_state
                .set_pending_import_request(state::PendingImportRequest {
                    server,
                    workspace_ref,
                })
                .await;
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

        // Two possible initiators (issue #221):
        //   - The native tray flow (`begin_browser_auth`) stashed the verifier
        //     in Rust. `take_pending_handoff(state)` returns it, so we redeem
        //     here exactly as before, minting the daemon session.
        //   - The webview OAuth flow (`open_oauth_handoff`) generated `state` +
        //     `codeVerifier` in JS and holds the verifier itself, so Rust has
        //     no matching pending handoff → relay the ticket to the webview,
        //     which redeems via `signIn('desktop-ticket')` to mint its own
        //     session. The ticketId is useless without the verifier the webview
        //     holds, so relaying is as safe as the old Rust-side redeem.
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

/// Payload for the `oauth-ticket` event that relays a browser-minted ticket
/// to the editor webview (issue #221). The webview verifies `state` matches
/// the one it generated, then redeems the ticket with its held verifier.
#[derive(Clone, serde::Serialize)]
struct OauthTicketRelay {
    ticket: String,
    state: String,
}
