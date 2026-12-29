//! Dynamic tray menu that reflects current state (signed-in status, folder,
//! per-project rows). Rebuilt after login / logout / folder-change.
//!
//! The tray icon itself is also state-driven: orange when an update is
//! available, red when the session has expired, otherwise the default
//! template icon that auto-adapts to the menu bar's light/dark appearance.
//! The recolored variants are generated once from the base PNG and cached
//! in `ATTENTION_ICONS`; swapping is just a reference to the cached bytes.

use std::sync::{Arc, OnceLock};

use anyhow::{Context, Result};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    AppHandle,
};

use crate::state::AppState;

/// Raw PNG bytes for the base (template-mode) tray icon.
const BASE_ICON_PNG: &[u8] = include_bytes!("../icons/tray/trayIcon@2x.png");

/// macOS system orange (matches Apple's "warning" tint). Used for degraded
/// file-watcher state so users notice sync needs attention.
const ORANGE_RGB: (u8, u8, u8) = (0xff, 0x95, 0x00);
/// macOS system red. Used for auth expiry, a stronger signal than
/// degraded watcher or update-available because sync is actually blocked.
const RED_RGB: (u8, u8, u8) = (0xff, 0x3b, 0x30);
/// macOS system blue. Used when a manual update check finds a newer release,
/// kept distinct from orange (degraded watcher) and red (auth expiry).
const BLUE_RGB: (u8, u8, u8) = (0x00, 0x7a, 0xff);

/// High-contrast light tint used on non-macOS panels (Linux AppIndicator /
/// StatusNotifierItem ignores template mode, so a monochrome black icon
/// disappears on dark panels).
#[cfg(not(target_os = "macos"))]
const LIGHT_RGB: (u8, u8, u8) = (0xf2, 0xf2, 0xf7);

/// Cache for the recolored icon variants. Computed lazily on first access
/// so the startup path stays cheap even if the tray never needs to show
/// an attention state. `Arc` so we can hand cheap clones to
/// `Image::new` without reallocating the RGBA buffer.
struct AttentionIcons {
    orange: (Arc<Vec<u8>>, u32, u32),
    red: (Arc<Vec<u8>>, u32, u32),
    blue: (Arc<Vec<u8>>, u32, u32),
    #[cfg(not(target_os = "macos"))]
    light: (Arc<Vec<u8>>, u32, u32),
}

static ATTENTION_ICONS: OnceLock<AttentionIcons> = OnceLock::new();

fn attention_icons() -> &'static AttentionIcons {
    ATTENTION_ICONS.get_or_init(|| AttentionIcons {
        orange: recolor(ORANGE_RGB).expect("recoloring tray icon (orange)"),
        red: recolor(RED_RGB).expect("recoloring tray icon (red)"),
        blue: recolor(BLUE_RGB).expect("recoloring tray icon (blue)"),
        #[cfg(not(target_os = "macos"))]
        light: recolor(LIGHT_RGB).expect("recoloring tray icon (light)"),
    })
}

/// Default tray icon: monochrome template PNG on macOS, high-contrast light
/// variant on Linux/other platforms where template recoloring is unsupported.
pub fn default_tray_icon() -> Image<'static> {
    #[cfg(target_os = "macos")]
    {
        tauri::include_image!("icons/tray/trayIcon@2x.png")
    }
    #[cfg(not(target_os = "macos"))]
    {
        let (bytes, w, h) = &attention_icons().light;
        Image::new(bytes.as_slice(), *w, *h)
    }
}

/// Decode the base PNG and replace every non-transparent pixel's RGB with
/// the target color, preserving alpha so anti-aliased edges stay smooth.
/// Returns `(rgba_bytes, width, height)` ready to feed to `Image::new`.
fn recolor(rgb: (u8, u8, u8)) -> Result<(Arc<Vec<u8>>, u32, u32)> {
    let img = image::load_from_memory(BASE_ICON_PNG)
        .context("decoding base tray icon PNG")?
        .to_rgba8();
    let (w, h) = img.dimensions();
    let mut buf = img.into_raw();
    for chunk in buf.chunks_exact_mut(4) {
        if chunk[3] > 0 {
            chunk[0] = rgb.0;
            chunk[1] = rgb.1;
            chunk[2] = rgb.2;
        }
    }
    Ok((Arc::new(buf), w, h))
}

pub async fn rebuild_menu(app: &AppHandle, state: &Arc<AppState>) -> Result<()> {
    let snap = state.snapshot().await;
    let update_status = state.update_status().await;

    let mut items: Vec<Box<dyn tauri::menu::IsMenuItem<tauri::Wry>>> = Vec::new();
    let mode = crate::state::mode();
    let team = statecraft_sync_core::deployment::team_server();

    // Which deployment, on a team server. On this Mac it goes without saying.
    if let Some(server) = &team {
        items.push(Box::new(MenuItem::with_id(
            app,
            "server",
            format!(
                "Team server — {}",
                statecraft_sync_core::deployment::display_host(&server.site_url)
            ),
            false,
            None::<&str>,
        )?));
    }

    // Status line. Watcher health sits between "session expired" and the happy
    // path. A dead watcher used to read "Synced — /path" exactly like a healthy
    // one, so the failure went unnoticed for hours at a time.
    let status_label: String = match (&snap.folder, snap.signed_in, snap.auth_expired) {
        (_, false, true) => "Session expired — sign in again".to_string(),
        (Some(folder), true, _) if snap.watcher.sync_root_missing => {
            format!("Sync folder is missing — {folder}")
        }
        (Some(folder), true, _) if !snap.watcher.is_healthy() => {
            format!("Sync degraded — file watching stopped ({folder})")
        }
        (Some(folder), true, _) => format!("Synced — {folder}"),
        (_, false, _) if team.is_some() => "Not signed in".to_string(),
        (Some(_), false, _) => "Signed out".to_string(),
        (None, _, _) => "Choose a folder to start syncing".to_string(),
    };
    items.push(Box::new(MenuItem::with_id(
        app,
        "status",
        status_label,
        false,
        None::<&str>,
    )?));

    // Summary line sits directly under the status line (no separator
    // between them) so they read as a single "status block". A per-project
    // listing here used to exist but grew long in workspaces with many
    // projects; users open the Settings window when they want the full
    // list. The summary is a pluralization-friendly count.
    let project_count = snap.projects.len();
    let workspace_count = snap.workspaces.len();
    let summary_label = if project_count == 0 {
        "No projects synced".to_string()
    } else {
        format!(
            "{} project{} in {} workspace{} synced",
            project_count,
            if project_count == 1 { "" } else { "s" },
            workspace_count,
            if workspace_count == 1 { "" } else { "s" },
        )
    };
    items.push(Box::new(MenuItem::with_id(
        app,
        "sync_summary",
        summary_label,
        false,
        None::<&str>,
    )?));

    items.push(Box::new(PredefinedMenuItem::separator(app)?));
    // "Show Statecraft" brings the editor window back. The close button only
    // hides it (see the CloseRequested interceptor in main.rs), so without a
    // menu entry the only way back is the Dock icon. Native management (folder
    // picker, CLI install, live-DS wizard) moved out of the tray menu when the
    // window became the editor; those surfaces fold into the editor in Phase 2
    // (issue #221).
    items.push(Box::new(MenuItem::with_id(
        app,
        "show_main",
        "Show Statecraft",
        true,
        None::<&str>,
    )?));

    // "Sync now" forces a reconcile + pull on every running engine. Gated on
    // signed-in + folder because there's nothing to sync otherwise.
    if snap.signed_in && snap.folder.is_some() {
        // Same menu id either way, so the handler in `main.rs` is unchanged
        // and only the label shifts. When sync is degraded this is a repair
        // (rebuild the watcher, re-ingest missed edits) rather than a refresh,
        // and the label has to say so, or the user reaches for a relaunch.
        let label = if snap.watcher.is_healthy() {
            "Sync now"
        } else {
            "Restart file watching"
        };
        items.push(Box::new(MenuItem::with_id(
            app,
            "sync_now",
            label,
            true,
            None::<&str>,
        )?));
    }

    if snap.folder.is_some() {
        items.push(Box::new(MenuItem::with_id(
            app,
            "open_folder",
            "Open sync folder",
            true,
            None::<&str>,
        )?));
    }

    // On a team server the editor is in the browser, and "Show Statecraft"
    // shows the server's sign-in and sync screen.
    if team.is_some() && snap.signed_in {
        items.push(Box::new(MenuItem::with_id(
            app,
            "open_editor_browser",
            "Open the editor in your browser",
            true,
            None::<&str>,
        )?));
    }

    items.push(Box::new(PredefinedMenuItem::separator(app)?));
    let local_switch_label = if cfg!(target_os = "macos") {
        "Use Statecraft on this Mac…"
    } else {
        "Use Statecraft on this computer…"
    };
    let (switch_id, switch_label) = match mode {
        crate::state::Mode::TeamServer => ("use_this_mac", local_switch_label),
        _ => ("join_team", "Join a team server…"),
    };
    items.push(Box::new(MenuItem::with_id(
        app,
        switch_id,
        switch_label,
        true,
        None::<&str>,
    )?));

    let (update_id, update_label, update_enabled) = match &update_status {
        crate::updater::UpdateStatus::Checking => {
            ("check_updates", "Checking for updates…".to_string(), false)
        }
        crate::updater::UpdateStatus::Installing { version } => (
            "install_update",
            format!("Installing update (v{version})…"),
            false,
        ),
        crate::updater::UpdateStatus::Available { version } => (
            "install_update",
            format!("Install update (v{version}) & Restart"),
            true,
        ),
        crate::updater::UpdateStatus::DownloadOnly { version } => (
            "open_releases",
            format!("Update available (v{version}) — Download…"),
            true,
        ),
        crate::updater::UpdateStatus::Idle
        | crate::updater::UpdateStatus::UpToDate
        | crate::updater::UpdateStatus::Error(_) => {
            ("check_updates", "Check for updates…".to_string(), true)
        }
    };
    items.push(Box::new(MenuItem::with_id(
        app,
        update_id,
        update_label,
        update_enabled,
        None::<&str>,
    )?));

    items.push(Box::new(PredefinedMenuItem::separator(app)?));
    items.push(Box::new(MenuItem::with_id(
        app,
        "quit",
        "Quit Statecraft",
        true,
        None::<&str>,
    )?));

    let item_refs: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> =
        items.iter().map(|b| b.as_ref()).collect();
    let menu = Menu::with_items(app, &item_refs)?;

    if let Some(tray) = app.tray_by_id("main") {
        tray.set_menu(Some(menu))?;
        // Icon color tells the user at a glance that something needs
        // attention without requiring them to open the menu. Priority:
        // auth expiry (red) > degraded watcher (orange) > update available (blue).
        let watcher_needs_attention =
            snap.signed_in && snap.folder.is_some() && !snap.watcher.is_healthy();
        if snap.auth_expired {
            let (bytes, w, h) = &attention_icons().red;
            tray.set_icon(Some(Image::new(bytes, *w, *h)))?;
            #[cfg(target_os = "macos")]
            tray.set_icon_as_template(false)?;
        } else if watcher_needs_attention {
            let (bytes, w, h) = &attention_icons().orange;
            tray.set_icon(Some(Image::new(bytes, *w, *h)))?;
            #[cfg(target_os = "macos")]
            tray.set_icon_as_template(false)?;
        } else if update_status.has_update() {
            let (bytes, w, h) = &attention_icons().blue;
            tray.set_icon(Some(Image::new(bytes, *w, *h)))?;
            #[cfg(target_os = "macos")]
            tray.set_icon_as_template(false)?;
        } else {
            tray.set_icon(Some(default_tray_icon()))?;
            #[cfg(target_os = "macos")]
            tray.set_icon_as_template(true)?;
        }
        // With color signaling on the icon itself, the title hack is
        // redundant. Clear any previous title so old state doesn't stick.
        let _ = tray.set_title(None::<&str>);
    }
    Ok(())
}
