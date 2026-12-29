//! IPC commands invoked by the React frontend.

use std::path::PathBuf;
use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::oneshot;

use statecraft_sync_core::auth::{self, StoredAuth};
use statecraft_sync_core::build_info;
use statecraft_sync_core::deployment;
use statecraft_sync_core::backend_client::{
    BackendHttpClient, DesignSystemStatus, LastBuild, PublishedBundle, SignInFlow, SignInResult, Tokens,
    WorkspaceSummary,
};
use statecraft_sync_core::live_source::init::{
    init_live as core_init_live, AliasEntry as CoreAliasEntry,
    BundleConfig as CoreBundleConfig, GenerateArgs as CoreGenerateArgs,
    InitLiveArgs as CoreInitLiveArgs, InitLiveOutcome, InstallConfig as CoreInstallConfig,
    ManifestSource as CoreManifestSource,
};
use statecraft_sync_core::live_source::manifest::load_manifest as core_load_manifest;
// Shared with the CLI's `statecraft login` so the two handoffs can't drift.
use statecraft_sync_core::pkce::{
    handoff_url, pkce_challenge, random_token, PendingLoopbackCallback,
};
use statecraft_sync_core::live_source::{
    manage as core_manage, manual_trigger as core_manual_trigger,
};
use statecraft_sync_core::workspace_sync_engine::BuildPhaseInfo;

use tauri::Emitter;

use crate::state::{AppState, StatusSnapshot};

#[tauri::command]
pub async fn get_status(state: State<'_, Arc<AppState>>) -> Result<StatusSnapshot, String> {
    Ok(state.snapshot().await)
}

/// Probe the editor's reachability and return its URL for the splash page to
/// navigate via `window.location`, or `Err("offline")` to show the offline
/// shell.
///
/// Returning the URL rather than calling `WebviewWindow::navigate()` from
/// inside this invoke handler avoids leaving the window blank on a cold launch
/// while keeping `DEFAULT_SITE_URL` authoritative in Rust.
#[tauri::command]
pub async fn load_editor(state: State<'_, Arc<AppState>>) -> Result<String, String> {
    // A team server's editor opens in the browser (see `open_editor_in_browser`).
    // Starting the local stack here would undo the user's choice.
    if crate::state::mode() == crate::state::Mode::TeamServer {
        return Err(if cfg!(target_os = "macos") {
            "This Mac uses a team server.".to_string()
        } else {
            "This computer uses a team server.".to_string()
        });
    }
    // Statecraft runs locally: make sure the stack is up (starting it if a
    // previous start failed, which is what the splash's Retry relies on).
    let url = state.ensure_local_stack().await.map_err(|e| {
        tracing::warn!("load_editor: local stack did not start: {e:#}");
        format!("{e:#}")
    })?;
    let url = url.as_str();
    tracing::info!("load_editor: probing editor reachability at {url}");
    // Any HTTP response, including a 4xx or a redirect, proves the origin is
    // reachable; we only need to avoid navigating into a webview
    // network-error page while the editor is down/offline. A short timeout
    // keeps the splash snappy on a flaky connection.
    let probe_err: Option<String> = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(4))
        .build()
    {
        Ok(client) => match client.get(url).send().await {
            Ok(resp) => {
                tracing::info!("load_editor: reachable (HTTP {})", resp.status());
                None
            }
            Err(e) => {
                tracing::warn!("load_editor: editor unreachable: {e}");
                let detail = format!("{e:#}");
                let is_localhost_dns = url.contains(".localhost")
                    && (detail.contains("dns error")
                        || detail.contains("failed to lookup address")
                        || detail.contains("Name or service not known")
                        || detail.contains("nodename nor servname"));
                if is_localhost_dns {
                    Some(
                        "Could not resolve `editor.localhost`. On Linux without systemd-resolved \
                         or nss-myhostname, add `127.0.0.1 editor.localhost canvas.localhost` to \
                         `/etc/hosts` and retry."
                            .to_string(),
                    )
                } else {
                    Some("offline".to_string())
                }
            }
        },
        Err(e) => {
            tracing::warn!("load_editor: could not build http client: {e}");
            Some("offline".to_string())
        }
    };
    if let Some(err) = probe_err {
        return Err(err);
    }
    // A `statecraft://open` link that launched the app named a page to open.
    // Taken only once the editor is reachable, so an offline Retry keeps it.
    match state.take_pending_open_path().await {
        Some(path) => {
            tracing::info!("load_editor: opening {path} from a statecraft://open link");
            Ok(format!("{url}{path}"))
        }
        None => Ok(url.to_string()),
    }
}

/// Handle `statecraft://open?path=/w/…`: show the main window on that editor
/// page. Links in the web editor use it to send a user to the desktop app for
/// what only the desktop app can do, such as publishing a folder import.
///
/// `path` must be an app-relative path. It is appended to `DEFAULT_SITE_URL`,
/// so a link can only choose a page on our own editor, never another origin.
/// If the editor is already showing, navigate it. Otherwise (a cold start, or
/// the splash still loading) leave the path for `load_editor`.
pub async fn open_editor_path(app: &AppHandle, path: &str) {
    if !is_app_relative_path(path) {
        tracing::warn!("deep-link: refusing open path {path:?}");
        return;
    }
    // On a team server the editor is in the browser, not this window.
    if crate::state::mode() == crate::state::Mode::TeamServer {
        if let Err(e) = open_in_browser(app, path) {
            tracing::warn!("deep-link: could not open {path} in the browser: {e}");
        }
        return;
    }
    let _ = show_main_window_inner(app.clone());
    let on_editor = app
        .get_webview_window("main")
        .and_then(|w| w.url().ok())
        .is_some_and(|u| u.as_str().starts_with(&deployment::site_url()));
    if !on_editor {
        tracing::info!("deep-link: editor not loaded yet; {path} will open after the splash");
        let app_state = app.state::<Arc<AppState>>().inner().clone();
        app_state.set_pending_open_path(path.to_string()).await;
        // The splash may already have taken its URL from `load_editor` and be
        // mid-handoff, in which case nothing will take the path. Watch for the
        // editor to appear, and navigate if the path is still waiting then.
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            for _ in 0..30 {
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                let loaded = handle
                    .get_webview_window("main")
                    .and_then(|w| w.url().ok())
                    .is_some_and(|u| u.as_str().starts_with(&deployment::site_url()));
                if !loaded {
                    continue;
                }
                if let Some(path) = app_state.take_pending_open_path().await {
                    tracing::info!("deep-link: splash had already handed off; navigating to {path}");
                    navigate_main(&handle, &path);
                }
                return;
            }
        });
        return;
    }
    tracing::info!("deep-link: navigating the editor to {path}");
    navigate_main(app, path);
}

/// Send the main window to `path` on the editor. A plain `location.assign`
/// rather than `WebviewWindow::navigate`, for the reason given on `load_editor`.
fn navigate_main(app: &AppHandle, path: &str) {
    let target = format!("{}{path}", deployment::site_url());
    if let Some(window) = app.get_webview_window("main") {
        let js = format!(
            "window.location.assign({})",
            serde_json::to_string(&target).unwrap_or_default()
        );
        if let Err(e) = window.eval(&js) {
            tracing::warn!("deep-link: could not navigate to {target}: {e}");
        }
    }
}

/// A path on the editor's own origin: starts with one `/`, and carries no
/// scheme, authority or backslash that could make the joined URL point
/// elsewhere.
fn is_app_relative_path(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && !path.contains('\\')
        && !path.contains("://")
        && !path.chars().any(|c| c.is_control() || c.is_whitespace())
}

/// The editor path of `url` when it is on the team server at `site_url`.
/// `None` for any other site, so a run link cannot open somewhere else.
fn team_server_path_of(site_url: &str, url: &str) -> Option<String> {
    let base = site_url.trim_end_matches('/');
    let rest = url.trim().strip_prefix(base)?;
    if rest.is_empty() {
        return Some("/".to_string());
    }
    is_app_relative_path(rest).then(|| rest.to_string())
}

#[cfg(test)]
mod open_path_tests {
    use super::{is_app_relative_path, team_server_path_of};

    #[test]
    fn run_links_must_be_on_the_team_server() {
        let site = "https://team.example.com";
        assert_eq!(
            team_server_path_of(site, "https://team.example.com/w/ws1/design-system-import/r1").as_deref(),
            Some("/w/ws1/design-system-import/r1")
        );
        assert_eq!(team_server_path_of(site, "https://team.example.com.evil.io/w/x"), None);
        assert_eq!(team_server_path_of(site, "https://evil.io/https://team.example.com/w"), None);
        assert_eq!(team_server_path_of(site, "https://team.example.com//evil.io"), None);
        assert_eq!(team_server_path_of("https://team.example.com/", "https://team.example.com/w/x").as_deref(), Some("/w/x"));
    }

    #[test]
    fn accepts_editor_paths() {
        assert!(is_app_relative_path("/w/kx7/design-system-import/mx7"));
        assert!(is_app_relative_path("/"));
    }

    #[test]
    fn refuses_anything_that_could_leave_the_origin() {
        for p in ["", "w/x", "//evil.com", "/\\evil.com", "https://evil.com", "/x y", "/a\nb"] {
            assert!(!is_app_relative_path(p), "{p:?}");
        }
    }
}

/// Outcome of a password sign-in attempt.
///
/// The server responds with `tokens: None, started: true` when the account
/// exists but the email isn't verified yet (it just sent a numeric OTP). The
/// frontend needs to know the difference between "done" and "now prompt the
/// user for the code" without string-matching an error message, so this is a
/// tagged enum.
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LoginOutcome {
    SignedIn { status: StatusSnapshot },
    VerificationRequired { email: String },
}

#[tauri::command]
pub async fn login(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    deployment_url: String,
    email: String,
    password: String,
) -> Result<LoginOutcome, String> {
    let client = BackendHttpClient::new(deployment_url);
    let result = client
        .sign_in_password(&email, &password, SignInFlow::SignIn)
        .await
        .map_err(|e| format!("{e:#}"))?;
    outcome_from_sign_in(&app, &state, &client, result, &email).await
}

#[tauri::command]
pub async fn verify_email_code(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    deployment_url: String,
    email: String,
    code: String,
) -> Result<LoginOutcome, String> {
    let client = BackendHttpClient::new(deployment_url);
    let result = client
        .verify_email_code(&email, &code)
        .await
        .map_err(|e| format!("{e:#}"))?;
    outcome_from_sign_in(&app, &state, &client, result, &email).await
}

async fn outcome_from_sign_in(
    app: &AppHandle,
    state: &Arc<AppState>,
    client: &BackendHttpClient,
    result: SignInResult,
    email: &str,
) -> Result<LoginOutcome, String> {
    match result.tokens {
        Some(tokens) => {
            let snapshot = finish_sign_in(app, state, client, tokens, email).await?;
            Ok(LoginOutcome::SignedIn { status: snapshot })
        }
        None => Ok(LoginOutcome::VerificationRequired {
            email: email.to_string(),
        }),
    }
}

/// Start browser-handoff sign-in over a loopback `127.0.0.1:<port>/callback`
/// listener. Opens `<site_url>/auth/desktop` in the default browser, redeems
/// the one-shot PKCE ticket, and redirects (`303 See Other`) into `<site_url>/`.
pub async fn begin_browser_auth_inner(
    app: &AppHandle,
    state: &Arc<AppState>,
) -> Result<(), String> {
    let auth_gen = state.next_browser_auth_generation().await;
    let pending = PendingLoopbackCallback::bind(0)
        .await
        .map_err(|e| format!("{e:#}"))?;

    let handoff_state = random_token();
    let code_verifier = random_token();
    let challenge = pkce_challenge(&code_verifier);
    let site_url = deployment::site_url();
    let url = handoff_url(
        &site_url,
        &handoff_state,
        &challenge,
        &pending.redirect_url,
    );

    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| format!("{e:#}"))?;

    let app_handle = app.clone();
    let app_state = state.clone();
    let editor_root = format!("{}/", site_url.trim_end_matches('/'));
    let task = tauri::async_runtime::spawn(async move {
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(180),
            pending.accept_ticket(&handoff_state),
        )
        .await;

        match outcome {
            Ok(Ok((ticket, responder))) => {
                match redeem_ticket_and_finish(&app_handle, &app_state, &ticket, &code_verifier)
                    .await
                {
                    Ok(_snap) => {
                        app_state.clear_browser_auth_abort(auth_gen).await;
                        responder.redirect(&editor_root).await;
                        tracing::info!("loopback browser auth complete; redirected into editor");
                        let _ = crate::tray::rebuild_menu(&app_handle, &app_state).await;
                        let _ = app_handle.emit("auth-changed", ());
                    }
                    Err(err) => {
                        app_state.clear_browser_auth_abort(auth_gen).await;
                        responder
                            .html(
                                400,
                                "Could not complete sign-in. Return to the Statecraft app to try again.",
                            )
                            .await;
                        tracing::warn!("loopback browser auth failed: {err}");
                        let _ = app_handle.emit("auth-handoff-failed", err);
                    }
                }
            }
            Ok(Err(err)) => {
                app_state.clear_browser_auth_abort(auth_gen).await;
                let msg = format!("{err:#}");
                tracing::warn!("loopback browser auth callback error: {msg}");
                let _ = app_handle.emit("auth-handoff-failed", msg);
            }
            Err(_) => {
                app_state.clear_browser_auth_abort(auth_gen).await;
                let _ = app_handle.emit(
                    "auth-handoff-failed",
                    "Timed out waiting for sign-in in the browser. Click Sign in to try again."
                        .to_string(),
                );
            }
        }
    });
    state
        .set_browser_auth_abort(auth_gen, task.inner().abort_handle())
        .await;
    Ok(())
}

#[tauri::command]
pub async fn begin_browser_auth(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    begin_browser_auth_inner(&app, &state).await
}

/// Redeem a `desktop-ticket` for a daemon session and start sync engines.
/// Shared by `handle_deep_link_url` and `complete_daemon_provision`.
pub async fn redeem_ticket_and_finish(
    app: &AppHandle,
    state: &Arc<AppState>,
    ticket: &str,
    verifier: &str,
) -> Result<StatusSnapshot, String> {
    let client = BackendHttpClient::new(deployment::backend_url());
    let result = client
        .redeem_desktop_ticket(ticket, verifier)
        .await
        .map_err(|e| format!("{e:#}"))?;
    let tokens = result.tokens.ok_or_else(|| {
        "Server did not return tokens for the redeemed ticket.".to_string()
    })?;
    // Email is not returned by ticket redemption; `StoredAuth.user_id` is display-only.
    finish_sign_in(app, state, &client, tokens, "").await
}

// --- Desktop-editor auth glue -------------------------------------------
// Desktop shell maintains two independent sessions: the editor webview's
// `server/auth` session (WKWebView localStorage) and the daemon's `auth.json`.
// OAuth runs in the system browser (Google blocks embedded WKWebViews), returning
// a ticket relayed to the webview; daemon provisioning is a separate ticket
// exchange driven by the authenticated webview.

/// Open the system browser to `/auth/desktop` for a webview-initiated OAuth
/// sign-in. The webview owns `state` and `codeVerifier`; `handle_deep_link_url`
/// relays the returned ticket via the `oauth-ticket` event.
#[tauri::command]
pub async fn open_oauth_handoff(
    app: AppHandle,
    state: String,
    challenge: String,
) -> Result<(), String> {
    let redirect = format!("{}://auth-callback", build_info::DEEP_LINK_SCHEME);
    let url = handoff_url(&deployment::site_url(), &state, &challenge, &redirect);
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| format!("{e:#}"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonProvisionChallenge {
    pub challenge: String,
}

/// Begin provisioning the daemon's independent Backend session (never shares
/// refresh tokens with the webview). Stashes the PKCE verifier and returns the
/// challenge for the webview's `mintTicket({ challenge })`.
#[tauri::command]
pub async fn begin_daemon_provision(
    state: State<'_, Arc<AppState>>,
) -> Result<DaemonProvisionChallenge, String> {
    let handoff_state = random_token();
    let code_verifier = random_token();
    let challenge = pkce_challenge(&code_verifier);
    state.set_pending_handoff(handoff_state, code_verifier).await;
    Ok(DaemonProvisionChallenge { challenge })
}

/// Redeem the webview-minted ticket against the stashed verifier, persist the
/// daemon session, and start sync engines.
#[tauri::command]
pub async fn complete_daemon_provision(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    ticket: String,
) -> Result<StatusSnapshot, String> {
    let verifier = state
        .take_pending_handoff_any()
        .await
        .ok_or_else(|| "No daemon provisioning in progress (or it timed out). Retry.".to_string())?;
    redeem_ticket_and_finish(&app, &state, &ticket, &verifier).await
}

async fn finish_sign_in(
    app: &AppHandle,
    state: &Arc<AppState>,
    client: &BackendHttpClient,
    tokens: Tokens,
    email: &str,
) -> Result<StatusSnapshot, String> {
    let stored = StoredAuth {
        deployment_url: client.base_url().to_string(),
        token: tokens.token,
        refresh_token: tokens.refresh_token,
        user_id: Some(email.to_string()),
        expired: false,
        expired_at_ms: None,
    };
    auth::save(&stored).map_err(|e| format!("{e:#}"))?;
    state.set_auth(Some(stored)).await;
    // Starts team-server folder sync (no-op in local mode).
    state.start_team_sync().await;
    let _ = crate::tray::rebuild_menu(app, state).await;
    Ok(state.snapshot().await)
}

#[tauri::command]
pub async fn logout(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<StatusSnapshot, String> {
    state.set_auth(None).await;
    state.stop_team_sync().await;
    // Clears the shared CLI/tray credential so `state::bootstrap` does not
    // re-provision from the CLI session on next launch.
    let _ = auth::clear();
    let _ = crate::tray::rebuild_menu(&app, &state).await;
    Ok(state.snapshot().await)
}

// --- Where Statecraft runs: this Mac or a team server ---------------------
//
// Granted only to the bundled splash (`capabilities/default.json`), never to
// remote content (`remote.json`). A team server's editor opens in the browser
// because its origin is not known at build time and must not get native IPC.

/// What the splash shows: where Statecraft runs, and on a team server, the
/// sign-in and sync state.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModeInfo {
    pub mode: crate::state::Mode,
    /// The team server's editor URL.
    pub server: Option<String>,
    /// The team server's host, for headings.
    pub server_host: Option<String>,
    pub signed_in: bool,
    pub auth_expired: bool,
    pub waiting_for_auth: bool,
    pub folder: Option<String>,
    pub projects: usize,
    pub workspaces: usize,
    pub projects_loaded: bool,
}

async fn mode_info(state: &Arc<AppState>) -> ModeInfo {
    let mode = crate::state::mode();
    let server = deployment::team_server().map(|o| o.site_url);
    let snap = state.snapshot().await;
    let waiting_for_auth = state.has_pending_browser_auth().await;
    ModeInfo {
        mode,
        server_host: server.as_deref().map(deployment::display_host),
        server,
        signed_in: snap.signed_in,
        auth_expired: snap.auth_expired,
        waiting_for_auth,
        folder: snap.folder,
        projects: snap.projects.len(),
        workspaces: snap.workspaces.len(),
        projects_loaded: snap.projects_loaded,
    }
}

#[tauri::command]
pub async fn get_mode(state: State<'_, Arc<AppState>>) -> Result<ModeInfo, String> {
    Ok(mode_info(&state).await)
}

/// Point this Mac at a team server, by the address of its editor, and start
/// browser sign-in immediately so connecting is a single flow.
#[tauri::command]
pub async fn join_team_server(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    address: String,
) -> Result<ModeInfo, String> {
    let address = address.trim();
    if address.is_empty() {
        return Err("Enter the server address.".to_string());
    }
    // Accept `editor.example.com` as well as the full URL.
    let address = if address.contains("://") {
        address.to_string()
    } else {
        format!("https://{address}")
    };
    state.join_team_server(&address).await.map_err(|e| format!("{e:#}"))?;
    let _ = crate::tray::rebuild_menu(&app, &state).await;
    if let Err(err) = begin_browser_auth_inner(&app, &state).await {
        tracing::warn!("could not auto-open browser auth after joining server: {err}");
        let _ = app.emit("auth-handoff-failed", err);
    }
    Ok(mode_info(&state).await)
}

/// Navigate the desktop window to the "Join a team server" screen from inside
/// the local editor (`Account → App settings` or the user menu).
#[tauri::command]
pub fn show_join_team_server(app: AppHandle) {
    show_splash(&app, "join");
}

/// Consume a pending `statecraft://import-components` deep-link payload so the
/// desktop companion window can target the requested team server and workspace.
#[tauri::command]
pub async fn take_pending_import_request(
    state: State<'_, Arc<AppState>>,
) -> Result<Option<crate::state::PendingImportRequest>, String> {
    Ok(state.take_pending_import_request().await)
}

/// Stop using a team server. The splash then calls `load_editor`, which
/// starts the local stack.
#[tauri::command]
pub async fn use_this_mac(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    state.use_this_mac().await.map_err(|e| format!("{e:#}"))?;
    let _ = crate::tray::rebuild_menu(&app, &state).await;
    Ok(())
}

/// Open the team server's editor in the browser.
#[tauri::command]
pub fn open_editor_in_browser(app: AppHandle) -> Result<(), String> {
    open_in_browser(&app, "/")
}

/// Open an import run's page (`importRunUrl` from a coding-agent run) in the
/// browser. Only a page on the signed-in team server opens.
#[tauri::command]
pub fn open_import_run_in_browser(app: AppHandle, url: String) -> Result<(), String> {
    let server = deployment::team_server().ok_or("This Mac does not use a team server.")?;
    let path = team_server_path_of(&server.site_url, &url)
        .ok_or_else(|| format!("That link is not on {}.", server.site_url))?;
    open_in_browser(&app, &path)
}

/// Open `path` on the team server's editor in the browser. `path` must be
/// app-relative, so the URL stays on the saved server.
pub fn open_in_browser(app: &AppHandle, path: &str) -> Result<(), String> {
    let server = deployment::team_server().ok_or("This Mac does not use a team server.")?;
    if !is_app_relative_path(path) {
        return Err(format!("Refusing to open {path:?}."));
    }
    let url = format!("{}{path}", server.site_url.trim_end_matches('/'));
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| format!("{e:#}"))
}

/// Show the main window on one of the splash's screens (`choose`, `join`,
/// `this-mac`). The window may be on the local editor, so this navigates it
/// back to the bundled splash, which only the `default` capability reaches.
pub fn show_splash(app: &AppHandle, screen: &str) {
    let base = if tauri::is_dev() {
        app.config().build.dev_url.clone()
    } else {
        tauri::Url::parse("tauri://localhost/").ok()
    };
    let Some(mut url) = base else {
        tracing::warn!("no splash URL to show {screen}");
        return;
    };
    url.set_fragment(Some(screen));
    let _ = show_main_window_inner(app.clone());
    if let Some(window) = app.get_webview_window("main") {
        if let Err(e) = window.navigate(url) {
            tracing::warn!("could not show the {screen} screen: {e}");
        }
    }
}

/// Conventional Tailwind path hints for the LiveSourceWizard inputs.
/// Inputs start blank; suggestions are display-only hints wrapping the Rust
/// helpers so wizard, CLI, and validators share one list of conventions.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TailwindPathSuggestions {
    pub globals: Vec<String>,
    pub config: Vec<String>,
    pub globals_conventions: Vec<String>,
    pub config_conventions: Vec<String>,
}

#[tauri::command]
pub fn suggest_tailwind_paths(repo_root: String) -> TailwindPathSuggestions {
    let path = std::path::PathBuf::from(repo_root);
    TailwindPathSuggestions {
        globals: statecraft_sync_core::importer::bundler::existing_tailwind_globals(&path)
            .into_iter()
            .map(|s| s.to_string())
            .collect(),
        config: statecraft_sync_core::importer::bundler::existing_tailwind_config(&path)
            .into_iter()
            .map(|s| s.to_string())
            .collect(),
        globals_conventions:
            statecraft_sync_core::importer::bundler::TAILWIND_GLOBALS_CSS_CONVENTIONS
                .iter()
                .map(|s| s.to_string())
                .collect(),
        config_conventions: statecraft_sync_core::importer::bundler::TAILWIND_CONFIG_CONVENTIONS
            .iter()
            .map(|s| s.to_string())
            .collect(),
    }
}

/// Conventional `panda.config.*` path hints for the wizard input (same shape as
/// [`TailwindPathSuggestions`]).
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PandaConfigPathSuggestions {
    pub found: Vec<String>,
    pub conventions: Vec<String>,
}

#[tauri::command]
pub fn suggest_panda_config_paths(repo_root: String) -> PandaConfigPathSuggestions {
    let path = std::path::PathBuf::from(repo_root);
    PandaConfigPathSuggestions {
        found: statecraft_sync_core::importer::css_engines::existing_panda_config(&path)
            .into_iter()
            .map(|s| s.to_string())
            .collect(),
        conventions: statecraft_sync_core::importer::css_engines::PANDA_CONFIG_CONVENTIONS
            .iter()
            .map(|s| s.to_string())
            .collect(),
    }
}

/// Trigger an immediate full sync across all running workspace engines without
/// waiting for the idle backoff poll.
#[tauri::command]
pub async fn sync_now(
    state: State<'_, Arc<AppState>>,
) -> Result<StatusSnapshot, String> {
    state.sync_now()?;
    Ok(state.snapshot().await)
}

#[tauri::command]
pub async fn choose_folder(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<StatusSnapshot, String> {
    // Create and canonicalize before persisting so this matches `config set sync-folder`
    // and the discovery tick does not treat two spellings of the same path as a change.
    let raw = PathBuf::from(path);
    let folder = std::fs::create_dir_all(&raw)
        .and_then(|()| raw.canonicalize())
        .unwrap_or(raw);
    crate::state::save_folder(&folder).map_err(|e| format!("{e:#}"))?;

    if let Err(err) = state.sync_now() {
        tracing::info!("choose_folder: {err}");
    }
    let _ = crate::tray::rebuild_menu(&app, &state).await;

    Ok(state.snapshot().await)
}

#[tauri::command]
pub fn open_folder(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| format!("{e:#}"))
}

/// Open a native folder picker owned by the daemon and record the canonical
/// choice as an authorized import root (or `None` if cancelled). Keeping the
/// pick daemon-owned ensures remote editor content cannot request arbitrary
/// paths or auto-select a folder without user interaction.
#[tauri::command]
pub async fn pick_import_folder(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<Option<String>, String> {
    let (tx, rx) = oneshot::channel();
    app.dialog()
        .file()
        .set_title("Choose a folder to import")
        .pick_folder(move |picked| {
            let _ = tx.send(picked);
        });
    let picked = rx
        .await
        .map_err(|_| "folder picker closed unexpectedly".to_string())?;
    let Some(file_path) = picked else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|e| format!("unexpected folder path: {e}"))?;
    let canon = std::fs::canonicalize(&path).map_err(|e| format!("resolving folder: {e:#}"))?;
    if !canon.is_dir() {
        return Err(format!("Not a folder: {}", canon.display()));
    }
    if statecraft_sync_core::folder_serve::is_dangerous_import_root(&canon) {
        return Err("Choose a specific project folder, not your home or a system root.".to_string());
    }
    state.record_import_root(canon.clone()).await;
    Ok(Some(canon.to_string_lossy().to_string()))
}

/// The project folders in the sync folder, for the Import page.
#[tauri::command]
pub async fn list_project_folders(
) -> Result<Vec<statecraft_sync_core::project_import::FoundFolder>, String> {
    Ok(statecraft_sync_core::settings::load_sync_folder()
        .map(|root| statecraft_sync_core::project_import::list(&root))
        .unwrap_or_default())
}

/// Read a project folder for import. Only one that `list_project_folders`
/// offers, or that the user picked in the folder dialog.
#[tauri::command]
pub async fn read_project_folder(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<statecraft_sync_core::project_import::ImportedProject, String> {
    use statecraft_sync_core::{project_import, settings};
    let listed = settings::load_sync_folder()
        .is_some_and(|root| project_import::is_listed(&root, std::path::Path::new(&path)));
    let folder = if listed {
        PathBuf::from(&path)
    } else {
        resolve_picked_root(&state, Some(&path)).await?
    };
    project_import::read(&folder).map_err(|e| format!("{e:#}"))
}

/// Record that a folder was imported, so it is not offered again.
#[tauri::command]
pub async fn project_folder_imported(path: String) -> Result<(), String> {
    use statecraft_sync_core::{folder_links, settings};
    match settings::load_sync_folder() {
        Some(root) => folder_links::mark_imported(&root, std::path::Path::new(&path))
            .map_err(|e| format!("{e:#}")),
        None => Ok(()),
    }
}

/// Begin serving a locally-picked folder to the import worker for `run_id`.
///
/// `run_kind` is `"journey"` (default) or `"designSystem"` and selects the
/// `authorizeFolderServe` mutation. `path` must be in the session's authorized
/// set from `pick_import_folder` (canonicalized) so a hostile editor origin
/// cannot request arbitrary paths like `/` or `$HOME`. Records `runId -> path`
/// so `resume_folder_import_serve` can re-serve without re-picking.
#[tauri::command]
pub async fn start_folder_import_serve(
    state: State<'_, Arc<AppState>>,
    run_id: String,
    run_kind: Option<String>,
    path: String,
) -> Result<(), String> {
    let client = state
        .build_client()
        .await
        .ok_or_else(|| "Not signed in".to_string())?;
    let folder = std::fs::canonicalize(&path).map_err(|_| format!("Not a folder: {path}"))?;
    if !folder.is_dir() {
        return Err(format!("Not a folder: {path}"));
    }
    if !state.is_authorized_import_root(&folder).await {
        return Err(
            "That folder wasn't chosen via the import picker; pick it again.".to_string(),
        );
    }
    let kind = run_kind.unwrap_or_else(|| "journey".to_string());
    state
        .record_folder_import_path(run_id.clone(), folder.clone())
        .await;
    // Local mode: worker reads the folder directly from the path recorded on the run.
    if statecraft_sync_core::folder_serve::record_local_folder_if_local(
        &client, &run_id, &kind, &folder,
    )
    .await
    .map_err(|e| format!("Could not start serving the folder: {e:#}"))?
    {
        return Ok(());
    }
    spawn_folder_serve_authorized(client, run_id, kind, folder).await
}

/// Authorize the serve grant synchronously so refusals surface as command
/// errors, then spawn the long-running serve loop in the background.
async fn spawn_folder_serve_authorized(
    client: statecraft_sync_core::backend_client::BackendHttpClient,
    run_id: String,
    kind: String,
    folder: PathBuf,
) -> Result<(), String> {
    let grant = client
        .authorize_folder_serve(&run_id, &kind)
        .await
        .map_err(|e| format!("Could not start serving the folder: {e:#}"))?;
    tauri::async_runtime::spawn(async move {
        if let Err(err) = statecraft_sync_core::folder_serve::serve_folder_run_with_grant(
            &client, &run_id, &kind, &folder, grant,
        )
        .await
        {
            tracing::warn!(run_id, error = format!("{err:#}"), "folder-serve ended with error");
        }
    });
    Ok(())
}

/// Re-serve a folder for a run already served this session without re-picking
/// (used by DS-import publish, which runs in a later worker invocation after
/// the analyze socket closes). Returns `"NEEDS_REPICK"` if the session forgot
/// the path or the folder no longer exists.
#[tauri::command]
pub async fn resume_folder_import_serve(
    state: State<'_, Arc<AppState>>,
    run_id: String,
    run_kind: Option<String>,
) -> Result<(), String> {
    let client = state
        .build_client()
        .await
        .ok_or_else(|| "Not signed in".to_string())?;
    let kind = run_kind.unwrap_or_else(|| "designSystem".to_string());
    // Local mode: re-record the path if still known; otherwise the worker uses the recorded path.
    let local = client
        .local_single_user()
        .await
        .map_err(|e| format!("Could not start serving the folder: {e:#}"))?;
    if local {
        if let Some(folder) = state.folder_import_path(&run_id).await {
            if folder.is_dir() {
                client
                    .record_local_folder(&run_id, &kind, &folder, None)
                    .await
                    .map_err(|e| format!("Could not start serving the folder: {e:#}"))?;
            }
        }
        return Ok(());
    }
    let Some(folder) = state.folder_import_path(&run_id).await else {
        return Err("NEEDS_REPICK".to_string());
    };
    if !folder.is_dir() || !state.is_authorized_import_root(&folder).await {
        return Err("NEEDS_REPICK".to_string());
    }
    spawn_folder_serve_authorized(client, run_id, kind, folder).await
}

/// Canonicalize `path` and require that it was chosen through `pick_import_folder`
/// in this session.
async fn resolve_picked_root(
    state: &State<'_, Arc<AppState>>,
    path: Option<&str>,
) -> Result<PathBuf, String> {
    let Some(path) = path else {
        return Err("NEEDS_REPICK".to_string());
    };
    let folder = std::fs::canonicalize(path).map_err(|_| "NEEDS_REPICK".to_string())?;
    if !state.is_authorized_import_root(&folder).await {
        return Err("That folder wasn't chosen via the import picker; pick it again.".to_string());
    }
    Ok(folder)
}

#[derive(serde::Serialize)]
pub struct FolderBinding {
    pub root: String,
    pub label: String,
    #[serde(rename = "manifestPath")]
    pub manifest_path: String,
}

/// Durably bind `design_system_id` to a local folder so future runs can serve
/// it without re-picking. Resolves from `run_id` in session memory first, then
/// falls back to `path` (which must be an authorized import root from
/// `pick_import_folder`). Returns `"NEEDS_REPICK"` if neither resolves.
#[tauri::command]
pub async fn bind_design_system_folder(
    state: State<'_, Arc<AppState>>,
    workspace_id: String,
    design_system_id: String,
    manifest_path: Option<String>,
    run_id: Option<String>,
    path: Option<String>,
) -> Result<(), String> {
    let folder = if let Some(run_id) = run_id.as_deref() {
        match state.folder_import_path(run_id).await {
            Some(p) => p,
            None => resolve_picked_root(&state, path.as_deref()).await?,
        }
    } else {
        resolve_picked_root(&state, path.as_deref()).await?
    };
    if !folder.is_dir() {
        return Err("NEEDS_REPICK".to_string());
    }
    let manifest = manifest_path.unwrap_or_default().trim().to_string();
    if !manifest.is_empty()
        && !statecraft_sync_core::folder_sources::manifest_exists(&folder, &manifest)
    {
        return Err(format!(
            "Couldn't find {manifest} in that folder — is it the right repository?"
        ));
    }
    let label = folder
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "folder".to_string());
    statecraft_sync_core::folder_sources::upsert(
        statecraft_sync_core::folder_sources::FolderSourceEntry {
            workspace_id,
            design_system_id,
            root: folder,
            manifest_path: manifest,
            label,
            recorded_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0),
        },
    )
    .map_err(|e| format!("{e:#}"))?;
    Ok(())
}

/// Return the local folder bound to `design_system_id` on this machine, or
/// `None` if unbound or moved.
#[tauri::command]
pub async fn resolve_design_system_folder(
    design_system_id: String,
) -> Result<Option<FolderBinding>, String> {
    let entry = statecraft_sync_core::folder_sources::resolve(&design_system_id)
        .map_err(|e| format!("{e:#}"))?;
    Ok(entry.map(|e| FolderBinding {
        root: e.root.to_string_lossy().to_string(),
        label: e.label,
        manifest_path: e.manifest_path,
    }))
}

/// Serve the folder bound to `design_system_id` (from `folder-sources.json`)
/// for a new run such as component edit or preview. Returns `"NEEDS_REPICK"`
/// when no usable binding exists.
#[tauri::command]
pub async fn serve_folder_for_design_system(
    state: State<'_, Arc<AppState>>,
    design_system_id: String,
    run_id: String,
    run_kind: String,
) -> Result<(), String> {
    let client = state
        .build_client()
        .await
        .ok_or_else(|| "Not signed in".to_string())?;
    let Some(entry) = statecraft_sync_core::folder_sources::resolve(&design_system_id)
        .map_err(|e| format!("{e:#}"))?
    else {
        return Err("NEEDS_REPICK".to_string());
    };
    // Re-admit the durably bound folder into this session's authorized set.
    state.record_import_root(entry.root.clone()).await;
    let folder = entry.root;
    if statecraft_sync_core::folder_serve::record_local_folder_if_local(
        &client, &run_id, &run_kind, &folder,
    )
    .await
    .map_err(|e| format!("Could not start serving the folder: {e:#}"))?
    {
        return Ok(());
    }
    tauri::async_runtime::spawn(async move {
        if let Err(err) = statecraft_sync_core::folder_serve::serve_folder_run(
            &client, &run_id, &run_kind, &folder,
        )
        .await
        {
            tracing::warn!(
                run_id,
                error = format!("{err:#}"),
                "folder-serve (design system) ended with error"
            );
        }
    });
    Ok(())
}

/// Serve the bound folder in apply mode so verified changes can be written
/// back to the user's working tree.
///
/// Sole constructor of `ServeMode::Apply`; all import paths pass
/// `ServeMode::ReadOnly`. Displays a non-suppressible native confirmation
/// dialog owned in Rust before writing. Write scope is derived locally from the
/// repo's manifest, never accepted from the caller.
#[tauri::command]
pub async fn start_component_apply(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    design_system_id: String,
    run_id: String,
) -> Result<(), String> {
    let client = state
        .build_client()
        .await
        .ok_or_else(|| "Not signed in".to_string())?;
    let Some(entry) = statecraft_sync_core::folder_sources::resolve(&design_system_id)
        .map_err(|e| format!("{e:#}"))?
    else {
        return Err("NEEDS_REPICK".to_string());
    };
    state.record_import_root(entry.root.clone()).await;

    let staging = statecraft_sync_core::folder_apply::apply_state_dir("apply-staging", &run_id)
        .map_err(|e| format!("{e:#}"))?;
    let folder = entry.root.clone();
    let folder_label = entry.label.clone();
    let app_for_confirm = app.clone();

    let confirm: statecraft_sync_core::folder_apply::ConfirmApply = std::sync::Arc::new(
        move |files: Vec<statecraft_sync_core::folder_apply::PlannedFile>| {
            let app = app_for_confirm.clone();
            let label = folder_label.clone();
            Box::pin(async move {
                const SHOWN: usize = 15;
                let mut lines: Vec<String> = files
                    .iter()
                    .take(SHOWN)
                    .map(|f| {
                        if f.create {
                            format!("  {} (new image)", f.rel)
                        } else {
                            format!("  {}", f.rel)
                        }
                    })
                    .collect();
                if files.len() > SHOWN {
                    lines.push(format!("  …and {} more", files.len() - SHOWN));
                }
                let body = format!(
                    "Statecraft wants to write {} file{} into {}:\n\n{}\n\nYour existing files are backed up first, and nothing is committed — review with `git diff`.",
                    files.len(),
                    if files.len() == 1 { "" } else { "s" },
                    label,
                    lines.join("\n"),
                );
                let (tx, rx) = oneshot::channel();
                app.dialog()
                    .message(body)
                    .title("Apply changes to your repository?")
                    .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom(
                        "Apply".to_string(),
                        "Cancel".to_string(),
                    ))
                    .show(move |approved| {
                        let _ = tx.send(approved);
                    });
                // Fail closed if the dialog channel closes without a response.
                rx.await.unwrap_or(false)
            })
                as std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send>>
        },
    );

    // Derive write scope from the local repo manifest. `None` denies all paths in `reject_reason`.
    let allowed_prefixes = statecraft_sync_core::folder_apply::derive_ds_source_tree(&entry.root);
    tracing::info!(
        "folder-apply: write scope for {} resolved to {:?}",
        entry.root.display(),
        allowed_prefixes
    );

    let session = statecraft_sync_core::folder_apply::ApplySession {
        allowed_prefixes,
        staging_dir: staging,
        plan: Vec::new(),
        confirmed: false,
        confirm,
    };

    // Local mode: worker writes through the apply mailbox under the same vetting and confirmation.
    if client.local_single_user().await.map_err(|e| format!("{e:#}"))? {
        let mailbox =
            statecraft_sync_core::folder_apply::apply_state_dir("apply-mailbox", &run_id)
                .map_err(|e| format!("{e:#}"))?;
        statecraft_sync_core::folder_serve::prepare_apply_mailbox(&mailbox)
            .map_err(|e| format!("{e:#}"))?;
        let canonical = std::fs::canonicalize(&folder)
            .map_err(|_| format!("Not a folder: {}", folder.display()))?;
        client
            .record_local_folder(&run_id, "componentApply", &canonical, Some(&mailbox))
            .await
            .map_err(|e| format!("Could not start serving the folder: {e:#}"))?;
        tauri::async_runtime::spawn(async move {
            if let Err(err) = statecraft_sync_core::folder_serve::apply_via_mailbox(
                &canonical, &run_id, &mailbox, session,
            )
            .await
            {
                tracing::warn!(run_id, error = format!("{err:#}"), "folder-apply ended with error");
            }
        });
        return Ok(());
    }

    tauri::async_runtime::spawn(async move {
        if let Err(err) = statecraft_sync_core::folder_serve::serve_folder_run_with_mode(
            &client,
            &run_id,
            "componentApply",
            &folder,
            statecraft_sync_core::folder_apply::ServeMode::Apply(session),
        )
        .await
        {
            tracing::warn!(run_id, error = format!("{err:#}"), "folder-apply ended with error");
        }
    });
    Ok(())
}

/// Show and focus the main editor window (called from tray menu, Dock Reopen,
/// auth-expiry bootstrap, and deep-link return).
pub fn show_main_window_inner(app: AppHandle) -> anyhow::Result<()> {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        window.show()?;
        window.set_focus()?;
    }
    Ok(())
}

/// Lightweight workspace row for the wizard picker. The core client's
/// `WorkspaceSummary` has `role: String` coming from Backend, and we relay
/// it verbatim since the dropdown shows it for disambiguation.
#[derive(Serialize)]
pub struct WorkspaceRow {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub role: String,
}

impl From<WorkspaceSummary> for WorkspaceRow {
    fn from(w: WorkspaceSummary) -> Self {
        Self {
            id: w.id,
            slug: w.slug,
            name: w.name,
            role: w.role,
        }
    }
}

#[tauri::command]
pub async fn list_workspaces(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<WorkspaceRow>, String> {
    let client = state
        .build_client()
        .await
        .ok_or_else(|| "Not signed in".to_string())?;
    let workspaces = client
        .list_my_workspaces()
        .await
        .map_err(|e| format!("{e:#}"))?;
    Ok(workspaces.into_iter().map(Into::into).collect())
}

// --- Local design-system registration ----------------------------------

/// Wire-friendly mirror of [`InitLiveOutcome`]. Same fields, camelCase.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveInitResult {
    pub design_system_id: String,
    pub slug: String,
    pub already_initialised: bool,
    /// Repo-relative path to the generated/registered `statecraft.yaml`.
    pub manifest_path: String,
    pub generated_manifest: bool,
}

impl From<InitLiveOutcome> for LiveInitResult {
    fn from(o: InitLiveOutcome) -> Self {
        Self {
            design_system_id: o.design_system_id,
            slug: o.slug,
            already_initialised: o.already_initialised,
            manifest_path: o.manifest_path,
            generated_manifest: o.generated_manifest,
        }
    }
}

/// Wire-friendly mirror of [`CoreAliasEntry`]. Same fields, camelCase
/// JSON keys (Tauri serde defaults).
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WireAliasEntry {
    pub name: String,
    pub path: String,
}

/// Register a `kind: live` design system by generating `statecraft.yaml`,
/// updating `<state-dir>/live-sources.json`, and creating the Backend row.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn init_live(
    state: State<'_, Arc<AppState>>,
    repo_root: String,
    workspace_id: String,
    slug: String,
    entry: String,
    frame_component: Option<String>,
    name: Option<String>,
    framework: String,
    install_cwd: Option<String>,
    install_command: Option<String>,
    package_manager: Option<String>,
    skip_install: Option<bool>,
    run_install_scripts: Option<bool>,
    workspace_build_command: Option<String>,
    scss_shared: Option<Vec<String>>,
    scss_load_paths: Option<Vec<String>>,
    aliases: Option<Vec<WireAliasEntry>>,
    tailwind_mode: Option<String>,
    tailwind_globals_css: Option<Vec<String>>,
    tailwind_config: Option<String>,
    css_engine: Option<String>,
    panda_config: Option<String>,
) -> Result<LiveInitResult, String> {
    let client = state
        .build_client()
        .await
        .ok_or_else(|| "Not signed in".to_string())?;
    let outcome = core_init_live(CoreInitLiveArgs {
        client: &client,
        workspace_id,
        repo_root: PathBuf::from(repo_root),
        slug,
        manifest: CoreManifestSource::Generate(CoreGenerateArgs {
            entry: PathBuf::from(entry),
            frame_component: frame_component.map(PathBuf::from),
            frame_install: None,
            name,
            framework,
            bundler: None,
            bundler_config: None,
            install: CoreInstallConfig {
                install_cwd,
                install_command,
                package_manager,
                skip_install: skip_install.unwrap_or(false),
                run_install_scripts: run_install_scripts.unwrap_or(false),
                workspace_build_command,
            },
            bundle: CoreBundleConfig {
                vue_version: None,
                scss_shared: scss_shared.unwrap_or_default(),
                scss_load_paths: scss_load_paths.unwrap_or_default(),
                aliases: aliases
                    .unwrap_or_default()
                    .into_iter()
                    .map(|a| CoreAliasEntry { name: a.name, path: a.path })
                    .collect(),
                resolve_conditions: Vec::new(),
                tailwind_mode,
                tailwind_globals_css: tailwind_globals_css.unwrap_or_default(),
                tailwind_config,
                css_engine,
                panda_config,
                css_engine_imports: Vec::new(),
                css_engine_imports_replace_defaults: false,
                unocss_build_config: None,
                unocss_build_globals_css: Vec::new(),
                unocss_build_presets: Vec::new(),
                defines: Vec::new(),
            },
            manifest_out: None,
            force_overwrite: true,
        }),
    })
    .await
    .map_err(|e| format!("{e:#}"))?;
    Ok(outcome.into())
}

/// Register an existing `statecraft.yaml` as a `kind: live` design system.
/// Validates that `manifest_path` resolves inside `repo_root` without writing
/// to the repo (`generated_manifest: false`).
#[tauri::command]
pub async fn register_live_manifest(
    state: State<'_, Arc<AppState>>,
    repo_root: String,
    workspace_id: String,
    slug: String,
    manifest_path: String,
) -> Result<LiveInitResult, String> {
    let client = state
        .build_client()
        .await
        .ok_or_else(|| "Not signed in".to_string())?;
    let outcome = core_init_live(CoreInitLiveArgs {
        client: &client,
        workspace_id,
        repo_root: PathBuf::from(repo_root),
        slug,
        manifest: CoreManifestSource::Existing {
            manifest_path: PathBuf::from(manifest_path),
        },
    })
    .await
    .map_err(|e| format!("{e:#}"))?;
    Ok(outcome.into())
}

/// The `slug:` declared in the statecraft.yaml at `manifest_path`, to fill the
/// connect dialog's name field. `None` when it declares none, and the user
/// types a name. Only reads `.yaml` and `.yml` files, as the local API does.
#[tauri::command]
pub fn read_manifest_slug(manifest_path: String) -> Result<Option<String>, String> {
    let path = PathBuf::from(&manifest_path);
    if !path.is_absolute() {
        return Err("Expected a full path to a statecraft.yaml file".to_string());
    }
    let real = path
        .canonicalize()
        .map_err(|e| format!("Statecraft cannot open {manifest_path}: {e}"))?;
    let is_yaml = real
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("yaml") || e.eq_ignore_ascii_case("yml"));
    if !real.is_file() || !is_yaml {
        return Err("Choose a .yaml or .yml manifest file".to_string());
    }
    statecraft_sync_core::live_source::manifest::read_slug(&real).map_err(|e| e.to_string())
}

// --- CLI install --------------------------------------------------------

fn is_running_from_appimage() -> bool {
    #[cfg(target_os = "linux")]
    {
        std::env::var_os("APPIMAGE").is_some_and(|v| !v.is_empty())
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliInstallStatus {
    pub target_path: String,
    /// Bundled CLI binary inside the app's resource directory.
    /// `None` in `cargo tauri dev` when resources are not populated, or when
    /// running from an ephemeral Linux AppImage FUSE mount.
    pub source_path: Option<String>,
    /// True when the symlink exists and points at `source_path`.
    pub installed: bool,
    /// Populated when `target_path` is a symlink pointing elsewhere.
    pub other_target: Option<String>,
    /// Set to `"homebrew"` when the CLI symlink is managed by Homebrew (Cask
    /// or Formula) so the UI avoids clobbering or removing it out from under `brew`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub managed_by: Option<String>,
}

fn resolve_cli_source(app: &AppHandle) -> Option<PathBuf> {
    // Inside a Linux AppImage, `resource_dir()` points to a temporary FUSE
    // mount (`/tmp/.mount_StatecXXXXXX/...`) that disappears on exit. Refusing
    // to treat it as a persistent CLI path prevents writing broken symlinks
    // and broken MCP client configs.
    if is_running_from_appimage() {
        return None;
    }
    #[cfg(windows)]
    const BIN_NAME: &str = "statecraft.exe";
    #[cfg(not(windows))]
    const BIN_NAME: &str = "statecraft";
    let resource_dir = app.path().resource_dir().ok()?;
    let candidate = resource_dir.join(BIN_NAME);
    candidate
        .is_file()
        .then(|| dunce::canonicalize(&candidate).unwrap_or(candidate))
}

#[cfg(not(windows))]
fn paths_match_canonical(a: &std::path::Path, b: &std::path::Path) -> bool {
    if a == b {
        return true;
    }
    matches!((a.canonicalize(), b.canonicalize()), (Ok(ca), Ok(cb)) if ca == cb)
}

#[cfg(windows)]
fn normalize_win_path_entry(p: &str) -> String {
    p.trim()
        .trim_matches('"')
        .trim_end_matches(['\\', '/'])
        .to_ascii_lowercase()
}

#[cfg(windows)]
async fn read_windows_user_path() -> Result<String, String> {
    // Read HKCU\Environment\Path without expanding %VAR% entries so writing it
    // back preserves unexpanded REG_EXPAND_SZ values.
    const SCRIPT: &str = "$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false); \
        if ($k) { $v = $k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); \
        if ($null -ne $v) { [Console]::Out.Write($v) } }";
    let mut cmd = tokio::process::Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT]);
    statecraft_sync_core::process_registry::configure_no_window(&mut cmd);
    let out = cmd
        .output()
        .await
        .map_err(|e| format!("Couldn't read User PATH: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "Couldn't read User PATH: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[cfg(windows)]
async fn write_windows_user_path(new_path: &str) -> Result<(), String> {
    // Pass the new PATH via an environment variable so arbitrary directory
    // characters cannot break PowerShell quoting, preserve REG_EXPAND_SZ, and
    // broadcast WM_SETTINGCHANGE so Explorer and new terminals pick it up.
    const SCRIPT: &str = "$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment'); \
        $k.SetValue('Path', $env:STATECRAFT_NEW_USER_PATH, [Microsoft.Win32.RegistryValueKind]::ExpandString); \
        $k.Close(); \
        try { \
          $sig = '[DllImport(\"user32.dll\", SetLastError=true, CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'; \
          $w = Add-Type -MemberDefinition $sig -Name 'ScWin32Env' -Namespace 'Statecraft' -PassThru; \
          $r = [UIntPtr]::Zero; \
          [void]$w::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$r) \
        } catch {}";
    let mut cmd = tokio::process::Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
        .env("STATECRAFT_NEW_USER_PATH", new_path);
    statecraft_sync_core::process_registry::configure_no_window(&mut cmd);
    let out = cmd
        .output()
        .await
        .map_err(|e| format!("Couldn't update User PATH: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "Couldn't update User PATH: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

#[cfg(not(windows))]
fn homebrew_cli_candidates() -> Vec<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        vec![
            PathBuf::from("/opt/homebrew/bin/statecraft"),
            PathBuf::from("/opt/homebrew/opt/statecraft/bin/statecraft"),
            PathBuf::from("/usr/local/opt/statecraft/bin/statecraft"),
        ]
    }
    #[cfg(target_os = "linux")]
    {
        vec![
            PathBuf::from("/home/linuxbrew/.linuxbrew/bin/statecraft"),
            PathBuf::from("/home/linuxbrew/.linuxbrew/opt/statecraft/bin/statecraft"),
        ]
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Vec::new()
    }
}

#[cfg(not(windows))]
fn is_homebrew_managed_link(link_path: &std::path::Path, raw_target: &std::path::Path) -> bool {
    let link_str = link_path.to_string_lossy();
    let target_str = raw_target.to_string_lossy();
    if link_str.starts_with("/opt/homebrew/")
        || link_str.starts_with("/home/linuxbrew/.linuxbrew/")
        || link_str.starts_with("/usr/local/opt/statecraft/")
    {
        return true;
    }
    if target_str.contains("/Cellar/") || target_str.contains("/Caskroom/") {
        return true;
    }
    // On Intel macOS, Homebrew Cask's `binary` stanza symlinks `/usr/local/bin/statecraft`
    // directly to `/Applications/Statecraft.app/Contents/Resources/statecraft`.
    #[cfg(target_os = "macos")]
    if link_path == std::path::Path::new("/usr/local/bin/statecraft")
        && std::path::Path::new("/usr/local/Caskroom/statecraft").is_dir()
    {
        return true;
    }
    false
}

#[cfg(not(windows))]
fn inspect_cli_install_status(
    source: Option<&std::path::Path>,
    default_target: &std::path::Path,
    homebrew_candidates: &[PathBuf],
) -> CliInstallStatus {
    let mut installed = false;
    let mut other_target: Option<String> = None;
    let mut target_path = default_target.to_path_buf();
    let mut managed_by: Option<String> = None;

    if let Ok(link) = std::fs::read_link(default_target) {
        let resolved_link = if link.is_relative() {
            default_target
                .parent()
                .map(|p| p.join(&link))
                .unwrap_or(link.clone())
        } else {
            link.clone()
        };
        match source {
            Some(src) if paths_match_canonical(&resolved_link, src) => {
                installed = true;
                if is_homebrew_managed_link(default_target, &link) {
                    managed_by = Some("homebrew".to_string());
                }
            }
            _ => other_target = Some(link.display().to_string()),
        }
    }

    if !installed {
        if let Some(src) = source {
            for candidate in homebrew_candidates {
                if let Ok(link) = std::fs::read_link(candidate) {
                    let resolved_link = if link.is_relative() {
                        candidate
                            .parent()
                            .map(|p| p.join(&link))
                            .unwrap_or(link.clone())
                    } else {
                        link.clone()
                    };
                    if paths_match_canonical(&resolved_link, src) {
                        installed = true;
                        other_target = None;
                        target_path = candidate.clone();
                        managed_by = Some("homebrew".to_string());
                        break;
                    }
                }
            }
        }
    }

    CliInstallStatus {
        target_path: target_path.display().to_string(),
        source_path: source.map(|p| p.display().to_string()),
        installed,
        other_target,
        managed_by,
    }
}

#[tauri::command]
pub async fn cli_install_status(app: AppHandle) -> Result<CliInstallStatus, String> {
    let source = resolve_cli_source(&app);
    let target = statecraft_sync_core::build_info::cli_install_path();

    #[cfg(windows)]
    {
        let mut installed = false;
        if let Some(src) = source.as_ref() {
            if let Some(dir) = src.parent() {
                let want = normalize_win_path_entry(&dir.display().to_string());
                if let Ok(user_path) = read_windows_user_path().await {
                    installed = user_path
                        .split(';')
                        .any(|entry| normalize_win_path_entry(entry) == want);
                }
            }
        }
        return Ok(CliInstallStatus {
            target_path: source
                .as_ref()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| target.display().to_string()),
            source_path: source.map(|p| p.display().to_string()),
            installed,
            other_target: None,
            managed_by: None,
        });
    }

    #[cfg(not(windows))]
    {
        Ok(inspect_cli_install_status(
            source.as_deref(),
            &target,
            &homebrew_cli_candidates(),
        ))
    }
}

/// Install or update the CLI on PATH.
/// - macOS: symlink at `/usr/local/bin/statecraft` via `osascript` elevation.
/// - Linux: user-owned symlink in `$XDG_BIN_HOME` / `~/.local/bin`.
/// - Windows: adds the bundled `statecraft.exe` directory to User `PATH`
///   (`HKCU\Environment\Path`), preserving `REG_EXPAND_SZ` and broadcasting
///   `WM_SETTINGCHANGE`.
#[tauri::command]
pub async fn install_cli(app: AppHandle) -> Result<CliInstallStatus, String> {
    if is_running_from_appimage() {
        return Err(
            "Cannot symlink the CLI from a temporary AppImage mount. Install the Statecraft \
             .deb package or the standalone Linux CLI archive instead."
                .to_string(),
        );
    }
    let current = cli_install_status(app.clone()).await?;
    if current.installed && current.managed_by.as_deref() == Some("homebrew") {
        return Ok(current);
    }
    let source = resolve_cli_source(&app).ok_or_else(|| {
        "Bundled CLI not found — run `cargo tauri build` to produce a bundle that includes it."
            .to_string()
    })?;
    #[cfg(not(windows))]
    let target = statecraft_sync_core::build_info::cli_install_path();

    #[cfg(target_os = "macos")]
    {
        let target_str = target.to_string_lossy();
        // Reject single quotes before embedding paths into a single-quoted shell command.
        if source.to_string_lossy().contains('\'') || target_str.contains('\'') {
            return Err(
                "Install path contains an apostrophe — refusing to run escalated shell."
                    .to_string(),
            );
        }

        let shell = format!(
            "mkdir -p $(dirname '{target}') && ln -sfn '{src}' '{target}'",
            src = source.display(),
            target = target_str,
        );
        let osa = format!(
            "do shell script \"{}\" with administrator privileges",
            shell.replace('\\', "\\\\").replace('"', "\\\"")
        );

        let output = tokio::process::Command::new("osascript")
            .arg("-e")
            .arg(&osa)
            .output()
            .await
            .map_err(|e| format!("Couldn't run osascript: {e}"))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            // AppleScript error -128 indicates user cancellation.
            if stderr.contains("-128") {
                return Err("Install cancelled.".to_string());
            }
            return Err(format!("Install failed: {}", stderr.trim()));
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        install_cli_symlink_direct(&source, &target)?;
    }

    #[cfg(windows)]
    {
        let dir = source
            .parent()
            .ok_or_else(|| format!("Invalid bundled CLI path: {}", source.display()))?
            .display()
            .to_string();
        let want = normalize_win_path_entry(&dir);
        let existing = read_windows_user_path().await?;
        let mut entries: Vec<String> = existing
            .split(';')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        if !entries.iter().any(|e| normalize_win_path_entry(e) == want) {
            entries.push(dir);
            write_windows_user_path(&entries.join(";")).await?;
        }
    }

    cli_install_status(app).await
}

#[cfg(all(unix, not(target_os = "macos")))]
fn install_cli_symlink_direct(
    source: &std::path::Path,
    target: &std::path::Path,
) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Couldn't create {}: {e}", parent.display()))?;
    }
    if let Ok(meta) = std::fs::symlink_metadata(target) {
        if !meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to overwrite existing non-symlink file at {}. Remove it manually first.",
                target.display()
            ));
        }
    }
    let parent = target
        .parent()
        .ok_or_else(|| format!("Invalid CLI install path: {}", target.display()))?;
    let mut rand_bytes = [0u8; 4];
    let _ = getrandom::getrandom(&mut rand_bytes);
    let rand_hex = format!(
        "{:02x}{:02x}{:02x}{:02x}",
        rand_bytes[0], rand_bytes[1], rand_bytes[2], rand_bytes[3]
    );
    let tmp = parent.join(format!(
        ".statecraft-cli-link.{}.{}.tmp",
        std::process::id(),
        rand_hex
    ));
    std::os::unix::fs::symlink(source, &tmp)
        .map_err(|e| format!("Couldn't create symlink {}: {e}", tmp.display()))?;
    if let Err(e) = std::fs::rename(&tmp, target) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!(
            "Couldn't install CLI symlink at {}: {e}",
            target.display()
        ));
    }
    Ok(())
}

#[tauri::command]
pub fn mcp_install_status(
    app: AppHandle,
) -> Result<statecraft_sync_core::mcp_config::McpSetupStatus, String> {
    let cli_source = resolve_cli_source(&app);
    statecraft_sync_core::mcp_config::status(cli_source.as_deref()).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn install_mcp(
    app: AppHandle,
    client: Option<String>,
) -> Result<statecraft_sync_core::mcp_config::McpSetupStatus, String> {
    if is_running_from_appimage() && !statecraft_sync_core::build_info::cli_install_path().is_file()
    {
        return Err(
            "Cannot configure MCP from a temporary AppImage mount. Install the Statecraft \
             .deb package or the standalone Linux CLI archive instead."
                .to_string(),
        );
    }
    let cli_source = resolve_cli_source(&app);
    statecraft_sync_core::mcp_config::install(client.as_deref(), cli_source.as_deref())
        .map_err(|e| format!("{e:#}"))
}

/// Whether `gh` (`host` "github") or `glab` (`host` "gitlab") is installed
/// and signed in, for a handoff that opens a pull request or merge request.
#[tauri::command]
pub async fn change_request_cli_status(
    host: String,
) -> Result<statecraft_sync_core::change_request_cli::ChangeRequestCliStatus, String> {
    use statecraft_sync_core::change_request_cli::{check, ChangeRequestHost};
    let host = ChangeRequestHost::parse(&host).ok_or_else(|| format!("Unknown git host `{host}`"))?;
    Ok(check(host).await)
}

#[tauri::command]
pub async fn start_local_agent_import(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    client: String,
    folder: Option<String>,
    workspace_ref: Option<String>,
    task: Option<statecraft_sync_core::local_agent_run::LocalAgentTaskOptions>,
) -> Result<statecraft_sync_core::local_agent_run::LocalAgentRunSnapshot, String> {
    use statecraft_sync_core::local_agent_run::{
        LocalAgentTaskKind, LocalAgentTaskOptions, StartAgentImportSpec,
    };

    let task_opts = task.unwrap_or_else(LocalAgentTaskOptions::default);
    // An import given a repository address works in a clone that the run
    // makes itself, so it needs no picker approval.
    let fetches_repo = matches!(
        task_opts.kind,
        LocalAgentTaskKind::DesignSystemImport | LocalAgentTaskKind::JourneyImport
    ) && task_opts.repo_url.as_deref().is_some_and(|u| !u.trim().is_empty());
    let resolved_folder = if fetches_repo && folder.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_none() {
        None
    } else { match folder.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let canon =
                std::fs::canonicalize(raw).map_err(|_| format!("Not a folder: {raw}"))?;
            if !canon.is_dir() {
                return Err(format!("Not a folder: {raw}"));
            }
            if !state.is_authorized_import_root(&canon).await && !is_durable_authorized_root(&canon) {
                return Err("NEEDS_REPICK".to_string());
            }
            Some(canon)
        }
        None if matches!(
            task_opts.kind,
            LocalAgentTaskKind::EditorChat | LocalAgentTaskKind::HandoffPlan
        ) || statecraft_sync_core::local_agent_run::is_worker_task(task_opts.kind) =>
        {
            None
        }
        None => return Err("Choose a repository folder first.".to_string()),
    } };

    let cli_source = resolve_cli_source(&app);
    let (handle, fut) = statecraft_sync_core::local_agent_run::start(StartAgentImportSpec {
        run_id: None,
        client_id: client,
        folder: resolved_folder,
        workspace_ref,
        task: task_opts,
        statecraft_bin: cli_source,
        on_update: None,
        // Cancel stops the agent and everything it started.
        own_process_group: true,
        // Pause at `wait_for_decision()` so the editor can inspect per-file
        // diffs first; approval still goes exclusively through the native OS
        // dialog in `request_write_back_confirm`.
        confirm_write_back: None,
    })
    .map_err(|e| format!("{e:#}"))?;

    let initial = handle.snapshot();
    let run_id = initial.run_id.clone();
    let handle = Arc::new(handle);
    state.insert_agent_run(run_id.clone(), Arc::clone(&handle)).await;
    agent_handles().lock().await.insert(run_id.clone(), handle);
    let cleanup_id = run_id;
    tauri::async_runtime::spawn(async move {
        let _ = fut.await;
        agent_handles().lock().await.remove(&cleanup_id);
    });
    Ok(initial)
}

/// Exact canonical equality check against durable `folder_sources` and
/// `live_source` roots so remembered bound folders survive app restarts.
fn is_durable_authorized_root(canon: &std::path::Path) -> bool {
    if !canon.is_dir() {
        return false;
    }
    if let Ok(entries) = statecraft_sync_core::folder_sources::read() {
        if entries
            .into_iter()
            .filter_map(|e| e.root.canonicalize().ok())
            .any(|root| canon == root && canon.is_dir())
        {
            return true;
        }
    }
    if let Ok(entries) = statecraft_sync_core::live_source::registry::read() {
        if entries
            .into_iter()
            .filter_map(|e| e.repo_root.canonicalize().ok())
            .any(|root| canon == root && canon.is_dir())
        {
            return true;
        }
    }
    false
}

fn agent_handles() -> &'static tokio::sync::Mutex<
    std::collections::HashMap<String, Arc<statecraft_sync_core::local_agent_run::RunningAgentHandle>>,
> {
    static HANDLES: std::sync::OnceLock<
        tokio::sync::Mutex<
            std::collections::HashMap<
                String,
                Arc<statecraft_sync_core::local_agent_run::RunningAgentHandle>,
            >,
        >,
    > = std::sync::OnceLock::new();
    HANDLES.get_or_init(|| tokio::sync::Mutex::new(std::collections::HashMap::new()))
}

fn confirm_in_flight() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static IN_FLIGHT: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    IN_FLIGHT.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
}

struct ConfirmInFlightGuard {
    run_id: String,
}

impl Drop for ConfirmInFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = confirm_in_flight().lock() {
            set.remove(&self.run_id);
        }
    }
}

/// Show a two-button native dialog. A dialog that cannot be shown reads as
/// the second button.
async fn ask_native(app: &AppHandle, title: &str, body: String, yes: &str, no: &str) -> bool {
    let (tx, rx) = oneshot::channel();
    app.dialog()
        .message(body)
        .title(title)
        .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom(
            yes.to_string(),
            no.to_string(),
        ))
        .show(move |approved| {
            let _ = tx.send(approved);
        });
    rx.await.unwrap_or(false)
}

/// The second question when the user changed some of the files the agent
/// wants to write.
fn overwrite_conflicts_prompt(conflicts: usize) -> String {
    format!(
        "You changed {conflicts} of these files after the copy was made. Overwrite {} with the agent's version?",
        if conflicts == 1 { "it" } else { "them" },
    )
}

#[tauri::command]
pub async fn get_local_agent_writeback_diff(
    run_id: String,
    rel: String,
) -> Result<statecraft_sync_core::handoff_copy::WriteBackFileDiff, String> {
    let handle = agent_handles()
        .lock()
        .await
        .get(&run_id)
        .cloned()
        .ok_or_else(|| "This run is not waiting for write-back approval.".to_string())?;
    tokio::task::spawn_blocking(move || handle.read_writeback_diff(&rel))
        .await
        .map_err(|e| format!("{e}"))?
        .map_err(|e| format!("{e:#}"))
}

/// Trigger the native OS confirmation dialog for a paused code-handoff run.
/// Holds an atomic in-flight lock per `run_id` and always executes `ask_native`
/// in Rust before calling `handle.respond(WriteBackDecision::Approve { .. })`.
/// Returns `Ok(true)` if approved, `Ok(false)` if the user cancelled the dialog.
#[tauri::command]
pub async fn request_write_back_confirm(
    app: AppHandle,
    run_id: String,
) -> Result<bool, String> {
    use statecraft_sync_core::handoff_copy::WriteBackDecision;
    use statecraft_sync_core::local_agent_run::{
        write_back_dialog_body, LocalAgentRunState, WriteBackReview,
    };

    {
        let mut set = confirm_in_flight()
            .lock()
            .map_err(|_| "Could not acquire confirmation lock.".to_string())?;
        if !set.insert(run_id.clone()) {
            return Err("Confirmation dialog is already open for this run.".to_string());
        }
    }
    let _guard = ConfirmInFlightGuard {
        run_id: run_id.clone(),
    };

    let handle = agent_handles()
        .lock()
        .await
        .get(&run_id)
        .cloned()
        .ok_or_else(|| "This run is not waiting for approval.".to_string())?;

    let snap = handle.snapshot();
    let plan = match (snap.state, snap.write_back) {
        (LocalAgentRunState::Running, Some(plan)) => plan,
        _ => return Err("This run is not waiting for approval.".to_string()),
    };

    let review = WriteBackReview {
        label: snap.repo_name,
        plan: plan.clone(),
        build_check: snap.build_check,
        build_check_skipped: snap.build_check_skipped,
    };
    let body = write_back_dialog_body(&review);
    if !ask_native(
        &app,
        "Write the agent's changes to your folder?",
        body,
        "Write changes",
        "Cancel",
    )
    .await
    {
        return Ok(false);
    }

    let conflicts = plan.conflict_count();
    let overwrite_conflicts = conflicts > 0
        && ask_native(
            &app,
            "Overwrite files you changed?",
            overwrite_conflicts_prompt(conflicts),
            "Overwrite",
            "Keep my versions",
        )
        .await;

    handle.respond(WriteBackDecision::Approve {
        overwrite_conflicts,
    });
    Ok(true)
}

#[tauri::command]
pub async fn decline_local_agent_writeback(run_id: String) -> Result<(), String> {
    use statecraft_sync_core::handoff_copy::WriteBackDecision;
    let handle = agent_handles()
        .lock()
        .await
        .get(&run_id)
        .cloned()
        .ok_or_else(|| "This run is not waiting for approval.".to_string())?;
    if handle.snapshot().write_back.is_none() {
        return Err("This run is not waiting for approval.".to_string());
    }
    handle.respond(WriteBackDecision::Decline);
    Ok(())
}

#[tauri::command]
pub async fn get_local_agent_import(
    state: State<'_, Arc<AppState>>,
    run_id: String,
) -> Result<Option<statecraft_sync_core::local_agent_run::LocalAgentRunSnapshot>, String> {
    Ok(state.get_agent_run_snapshot(&run_id).await)
}

#[tauri::command]
pub async fn cancel_local_agent_import(
    state: State<'_, Arc<AppState>>,
    run_id: String,
) -> Result<Option<statecraft_sync_core::local_agent_run::LocalAgentRunSnapshot>, String> {
    Ok(state.cancel_agent_run(&run_id).await)
}

// --- Local design-system management ------------------------------------
//
// Engine state changes emit `live-sources-changed` (see `sync_daemon::coalesced_emitter`);
// `update_live_source` and `unregister_live_source` also emit synchronously
// after writing the registry so the UI refreshes immediately.

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveDsRow {
    pub design_system_id: String,
    pub workspace_id: String,
    pub workspace_slug: String,
    pub workspace_name: String,
    pub slug: String,
    pub display_name: String,
    /// `"liveOnThisMachine"`, `"liveBuiltElsewhere"`, or `"external"`.
    pub category: String,
    /// Parsed `source.kind` from YAML (`"live" | "npm" | "css" | "none" | "host" | "unknown"`).
    pub source_kind: String,
    /// `"react"` or `"vue"` from the manifest (defaults to `"react"` if unreadable).
    /// `None` when not registered on this machine.
    pub framework: Option<String>,
    pub repo_root: Option<String>,
    /// False if `repo_root` was moved or deleted; `None` when `repo_root` is absent.
    pub repo_root_exists: Option<bool>,
    pub entry: Option<String>,
    pub frame_component: Option<String>,
    pub install: Option<LiveInstallSnapshot>,
    pub status: Option<DesignSystemStatus>,
    pub published_bundle: Option<PublishedBundle>,
    pub foreign_publish_observed_at: Option<f64>,
    pub build_phase: Option<BuildPhaseInfo>,
    /// This machine's last build in this session, if any.
    pub last_build: Option<LastBuild>,
    /// `<workspace>/_design-systems/<slug>.yaml`.
    pub yaml_path: String,
    /// `<workspace>/_design-systems/_status.md`.
    pub status_md_path: String,
    pub manifest_path: Option<String>,
    pub created_at: Option<f64>,
    pub updated_at: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveInstallSnapshot {
    pub install_cwd: Option<String>,
    pub install_command: Option<String>,
    pub package_manager: Option<String>,
    pub skip_install: bool,
    pub run_install_scripts: bool,
    pub workspace_build_command: Option<String>,
    pub scss_shared: Vec<String>,
    pub scss_load_paths: Vec<String>,
    pub aliases: Vec<WireAliasEntry>,
    pub tailwind_mode: Option<String>,
    pub tailwind_globals_css: Vec<String>,
    pub tailwind_config: Option<String>,
}

/// Return one row per non-template design system across running workspaces,
/// sorted by `(workspace_slug, slug)`.
#[tauri::command]
pub async fn list_live_design_systems() -> Result<Vec<LiveDsRow>, String> {
    let live = crate::sync_process::live_status().map(|l| l.workspaces).unwrap_or_default();

    let mut rows: Vec<LiveDsRow> = Vec::new();
    for ws in live {
        let workspace_id = ws.workspace_id.clone();
        let (workspace_slug, workspace_name) = (ws.slug.clone(), ws.name.clone());

        let registry_entries =
            statecraft_sync_core::live_source::registry::for_workspace(&workspace_id)
                .map_err(|e| format!("reading registry: {e:#}"))?;

        let snapshot = ws.rows;
        let ds_folder = ws.ds_folder.clone();
        let status_md_path = ds_folder.join("_status.md").display().to_string();

        for ds in snapshot {
            if ds.builtin_key.is_some() {
                continue;
            }

            let registry_entry = if ds.is_local {
                registry_entries.iter().find(|e| e.slug == ds.slug)
            } else {
                None
            };

            let (category, framework, repo_root, repo_root_exists, entry_path, frame_component, install, manifest_path, created_at) =
                match registry_entry {
                    Some(entry) => {
                        // Missing/invalid manifest degrades to defaults so the list still loads.
                        let manifest_abs = entry.manifest_abs();
                        let manifest =
                            manifest_abs.as_ref().and_then(|p| core_load_manifest(p).ok());

                        let framework = manifest
                            .as_ref()
                            .map(|m| m.build.framework.as_str().to_string())
                            .unwrap_or_else(|| "react".to_string());

                        let install = match manifest.as_ref() {
                            Some(m) => LiveInstallSnapshot {
                                install_cwd: m.install.install_cwd.clone(),
                                install_command: m.install.install_command.clone(),
                                package_manager: m.install.package_manager.clone(),
                                skip_install: m.install.skip_install,
                                run_install_scripts: m.install.run_install_scripts,
                                workspace_build_command: m.install.workspace_build_command.clone(),
                                scss_shared: m.scss_shared.clone(),
                                scss_load_paths: m.scss_load_paths.clone(),
                                aliases: m
                                    .aliases
                                    .iter()
                                    .map(|a| WireAliasEntry {
                                        name: a.name.clone(),
                                        path: match &a.target {
                                            statecraft_sync_core::importer::bundler::AliasTarget::Path(p) => p.clone(),
                                            statecraft_sync_core::importer::bundler::AliasTarget::Source(_) => {
                                                "<inline source>".to_string()
                                            }
                                        },
                                    })
                                    .collect(),
                                tailwind_mode: m
                                    .tailwind_build
                                    .as_ref()
                                    .map(|t| t.mode.clone()),
                                tailwind_globals_css: m
                                    .tailwind_build
                                    .as_ref()
                                    .map(|t| {
                                        t.globals_css
                                            .iter()
                                            .map(|p| p.display().to_string())
                                            .collect()
                                    })
                                    .unwrap_or_default(),
                                tailwind_config: m
                                    .tailwind_build
                                    .as_ref()
                                    .and_then(|t| t.config.as_ref())
                                    .map(|p| p.display().to_string()),
                            },
                            None => LiveInstallSnapshot {
                                install_cwd: None,
                                install_command: None,
                                package_manager: None,
                                skip_install: false,
                                run_install_scripts: false,
                                workspace_build_command: None,
                                scss_shared: Vec::new(),
                                scss_load_paths: Vec::new(),
                                aliases: Vec::new(),
                                tailwind_mode: None,
                                tailwind_globals_css: Vec::new(),
                                tailwind_config: None,
                            },
                        };

                        let entry_display = manifest
                            .as_ref()
                            .map(|m| m.build.entry_abs.display().to_string());
                        let frame_display = manifest
                            .as_ref()
                            .and_then(|m| m.build.frame_abs.as_ref().map(|p| p.display().to_string()));

                        (
                            "liveOnThisMachine".to_string(),
                            Some(framework),
                            Some(entry.repo_root.display().to_string()),
                            Some(entry.repo_root.is_dir()),
                            entry_display,
                            frame_display,
                            Some(install),
                            manifest_abs.map(|p| p.display().to_string()),
                            entry.created_at,
                        )
                    }
                    None => {
                        let category = if ds.is_local {
                            "liveBuiltElsewhere".to_string()
                        } else {
                            "external".to_string()
                        };
                        (category, None, None, None, None, None, None, None, None)
                    }
                };

            rows.push(LiveDsRow {
                design_system_id: ds.id,
                workspace_id: workspace_id.clone(),
                workspace_slug: workspace_slug.clone(),
                workspace_name: workspace_name.clone(),
                slug: ds.slug.clone(),
                display_name: ds.display_name,
                category,
                source_kind: ds.source_kind,
                framework,
                repo_root,
                repo_root_exists,
                entry: entry_path,
                frame_component,
                install,
                status: ds.status,
                published_bundle: ds.published_bundle,
                foreign_publish_observed_at: ds.foreign_publish_observed_at,
                build_phase: ds.build_phase,
                last_build: ds.last_build,
                yaml_path: ds_folder.join(format!("{}.yaml", ds.slug)).display().to_string(),
                status_md_path: status_md_path.clone(),
                manifest_path,
                created_at,
                updated_at: ds.updated_at,
            });
        }
    }

    rows.sort_by(|a, b| {
        a.workspace_slug
            .cmp(&b.workspace_slug)
            .then_with(|| a.slug.cmp(&b.slug))
    });
    Ok(rows)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUnregisterResult {
    pub registry_removed: bool,
    pub repo_root: String,
}

/// Remove the local registration for `(workspace_id, slug)` without modifying
/// the Backend row (mirrors `statecraft live rm`).
#[tauri::command]
pub async fn unregister_live_source(
    app: AppHandle,
    workspace_id: String,
    slug: String,
) -> Result<LocalUnregisterResult, String> {
    let outcome =
        core_manage::unregister_live(&workspace_id, &slug).map_err(|e| format!("{e:#}"))?;
    if let Err(e) =
        statecraft_sync_core::importer::dev_server::stop_for_removed_source(&workspace_id, &slug).await
    {
        tracing::warn!("{e:#}");
    }
    let _ = app.emit("live-sources-changed", ());
    Ok(LocalUnregisterResult {
        registry_removed: outcome.registry_removed,
        repo_root: outcome.registry_entry.repo_root.display().to_string(),
    })
}

/// Touch the registered `statecraft.yaml` mtime so the watcher triggers a
/// rebuild. Returns the touched path.
#[tauri::command]
pub fn trigger_live_build(
    workspace_id: String,
    slug: String,
) -> Result<String, String> {
    core_manual_trigger::touch_entry_for_slug(&workspace_id, &slug)
        .map(|p| p.display().to_string())
        .map_err(|e| format!("{e:#}"))
}

/// Progress of a setup command the user chose to run. Mirrors the local API's
/// `/local/machine/setup-command/*` snapshot.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupCommandRun {
    pub run_id: String,
    /// `running`, `succeeded`, `failed` or `cancelled`.
    pub state: &'static str,
    /// The command's output so far, one line per entry.
    pub output: Vec<String>,
    pub error: Option<String>,
}

/// Lines of output kept per run.
const MAX_SETUP_OUTPUT_LINES: usize = 500;

/// Finished runs kept for the page to read. Older ones are removed.
const MAX_FINISHED_SETUP_RUNS: usize = 20;

struct SetupRunEntry {
    run: SetupCommandRun,
    cwd: PathBuf,
    /// The order the run finished in. `None` while it runs.
    finished: Option<u64>,
    /// Stops the command. Taken when the user cancels.
    cancel: Option<tokio::sync::oneshot::Sender<()>>,
}

/// The setup command runs this app started. One folder runs one command at
/// a time, and only the last `MAX_FINISHED_SETUP_RUNS` finished runs are kept.
#[derive(Default)]
struct SetupRuns {
    runs: std::collections::HashMap<String, SetupRunEntry>,
    finished_count: u64,
}

impl SetupRuns {
    /// Record a new run in `cwd`, or refuse while another runs there. Two
    /// installs in one folder at once can corrupt `node_modules`.
    fn begin(&mut self, run_id: &str, cwd: &std::path::Path, command: &str) -> Result<SetupCommandRun, String> {
        if self.runs.values().any(|e| e.finished.is_none() && e.cwd == cwd) {
            return Err(format!(
                "A command is already running in {}. Wait for it to finish, then run `{command}`.",
                cwd.display()
            ));
        }
        let run = SetupCommandRun { run_id: run_id.to_string(), state: "running", output: Vec::new(), error: None };
        self.runs.insert(
            run_id.to_string(),
            SetupRunEntry { run: run.clone(), cwd: cwd.to_path_buf(), finished: None, cancel: None },
        );
        Ok(run)
    }

    /// Keep the sender that stops a run's command.
    fn set_cancel(&mut self, run_id: &str, cancel: tokio::sync::oneshot::Sender<()>) {
        if let Some(e) = self.runs.get_mut(run_id) {
            e.cancel = Some(cancel);
        }
    }

    /// Ask a running command to stop. Returns `false` for a run that is
    /// unknown or has finished.
    fn request_cancel(&mut self, run_id: &str) -> bool {
        match self.runs.get_mut(run_id) {
            Some(e) if e.finished.is_none() => {
                if let Some(cancel) = e.cancel.take() {
                    let _ = cancel.send(());
                }
                true
            }
            _ => false,
        }
    }

    fn push_line(&mut self, run_id: &str, line: &str) {
        if let Some(e) = self.runs.get_mut(run_id) {
            e.run.output.push(line.to_string());
            if e.run.output.len() > MAX_SETUP_OUTPUT_LINES {
                let extra = e.run.output.len() - MAX_SETUP_OUTPUT_LINES;
                e.run.output.drain(..extra);
            }
        }
    }

    /// Mark a run finished, then remove the oldest finished runs over the limit.
    fn finish(&mut self, run_id: &str, state: &'static str, error: Option<String>) {
        if let Some(e) = self.runs.get_mut(run_id) {
            self.finished_count += 1;
            e.finished = Some(self.finished_count);
            e.run.state = state;
            e.run.error = error;
            e.cancel = None;
        }
        let mut finished: Vec<(u64, String)> =
            self.runs.iter().filter_map(|(id, e)| e.finished.map(|n| (n, id.clone()))).collect();
        if finished.len() > MAX_FINISHED_SETUP_RUNS {
            finished.sort();
            for (_, id) in &finished[..finished.len() - MAX_FINISHED_SETUP_RUNS] {
                self.runs.remove(id);
            }
        }
    }

    fn get(&self, run_id: &str) -> Option<SetupCommandRun> {
        self.runs.get(run_id).map(|e| e.run.clone())
    }

    /// The run in progress in `cwd`, if there is one.
    fn running_in(&self, cwd: &std::path::Path) -> Option<SetupCommandRun> {
        self.runs.values().find(|e| e.finished.is_none() && e.cwd == cwd).map(|e| e.run.clone())
    }
}

fn setup_runs() -> std::sync::MutexGuard<'static, SetupRuns> {
    static RUNS: std::sync::OnceLock<std::sync::Mutex<SetupRuns>> = std::sync::OnceLock::new();
    RUNS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

/// What a setup command is checked against.
#[derive(Debug, PartialEq, Eq)]
enum SetupTarget {
    /// A registered design system.
    Registered { workspace_id: String, slug: String },
    /// A folder import that is not registered yet.
    ImportRun { run_id: String, repo_root: String },
}

/// The target from the page's arguments: a design system's workspace and
/// slug, or an import run and its folder. Any other mix is refused.
fn setup_target(
    workspace_id: Option<String>,
    slug: Option<String>,
    import_run_id: Option<String>,
    repo_root: Option<String>,
) -> Result<SetupTarget, String> {
    match (workspace_id, slug, import_run_id, repo_root) {
        (Some(workspace_id), Some(slug), None, None) => Ok(SetupTarget::Registered { workspace_id, slug }),
        (None, None, Some(run_id), Some(repo_root)) => Ok(SetupTarget::ImportRun { run_id, repo_root }),
        _ => Err("Expected a design system or an import run".to_string()),
    }
}

/// Run a command a build offered, such as the folder's install command, after
/// the user clicked its button. Core rebuilds the command from statecraft.yaml
/// and package.json and refuses anything else, refuses a folder too broad to
/// be a project, and refuses on a team server. Output streams into the run,
/// which `get_setup_command` returns. On success the build starts again.
///
/// A folder import that is not registered yet passes `import_run_id` and
/// `repo_root` in place of `workspace_id` and `slug`. The command is checked
/// against the manifest the import built with, which the worker keeps in the
/// local stack's build cache. Nothing rebuilds afterwards: the user publishes
/// again.
#[tauri::command]
pub async fn start_setup_command(
    app: AppHandle,
    workspace_id: Option<String>,
    slug: Option<String>,
    import_run_id: Option<String>,
    repo_root: Option<String>,
    command: String,
    cwd: String,
) -> Result<SetupCommandRun, String> {
    use statecraft_sync_core::setup_command;
    let cwd_path = std::path::Path::new(&cwd);
    let (registered, (cmd, manifest)) = match setup_target(workspace_id, slug, import_run_id, repo_root)? {
        SetupTarget::Registered { workspace_id, slug } => {
            let prepared = setup_command::prepare_registered(&workspace_id, &slug, &command, cwd_path)?;
            (Some((workspace_id, slug)), prepared)
        }
        SetupTarget::ImportRun { run_id, repo_root } => {
            let cache = statecraft_sync_core::local_stack::data_dir()
                .map_err(|e| format!("{e:#}"))?
                .join("cache");
            let manifest_path = setup_command::import_run_manifest(&cache, &run_id)?;
            let prepared = setup_command::prepare_import_run(
                &manifest_path,
                std::path::Path::new(&repo_root),
                &command,
                cwd_path,
            )?;
            (None, prepared)
        }
    };
    let run_id = random_token();
    let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel::<()>();
    let run = {
        let mut runs = setup_runs();
        let run = runs.begin(&run_id, &cmd.cwd, &cmd.command)?;
        runs.set_cancel(&run_id, cancel_tx);
        run
    };
    tracing::info!("running `{}` in {}", cmd.command, cmd.cwd.display());
    tauri::async_runtime::spawn(async move {
        let id = run_id.clone();
        // A dropped sender is not a cancel. Only `send` stops the command.
        let cancel = async move {
            if cancel_rx.await.is_err() {
                std::future::pending::<()>().await;
            }
        };
        let result =
            setup_command::run_cancellable(&cmd, &manifest, cancel, |line| setup_runs().push_line(&id, line)).await;
        match result {
            Ok(setup_command::RunOutcome::Cancelled) => {
                tracing::info!("cancelled `{}` in {}", cmd.command, cmd.cwd.display());
                setup_runs().finish(&run_id, "cancelled", None);
            }
            Ok(setup_command::RunOutcome::Succeeded) => {
                setup_runs().finish(&run_id, "succeeded", None);
                if let Some((workspace_id, slug)) = registered {
                    if let Err(e) = core_manual_trigger::touch_entry_for_slug(&workspace_id, &slug) {
                        tracing::warn!("the command worked, but the build did not start again: {e:#}");
                    }
                    let _ = app.emit("live-sources-changed", ());
                }
            }
            Ok(setup_command::RunOutcome::Failed) => setup_runs().finish(&run_id, "failed", None),
            Err(e) => setup_runs().finish(&run_id, "failed", Some(format!("Could not start `{}`: {e}", cmd.command))),
        }
    });
    Ok(run)
}

/// The progress of a run started by `start_setup_command`.
#[tauri::command]
pub fn get_setup_command(run_id: String) -> Option<SetupCommandRun> {
    setup_runs().get(&run_id)
}

/// The command running in `cwd`, so a page loaded while it runs shows
/// Running and Cancel in place of Run. `None` when none runs there.
#[tauri::command]
pub fn current_setup_command(cwd: String) -> Option<SetupCommandRun> {
    let given = std::path::Path::new(&cwd);
    let runs = setup_runs();
    runs.running_in(given)
        .or_else(|| std::fs::canonicalize(given).ok().and_then(|real| runs.running_in(&real)))
}

/// Stop a run started by `start_setup_command`. Core sends SIGTERM to the
/// command's whole process group, then SIGKILL after a short wait. Returns
/// the run once it has stopped, or `None` for an unknown run. A run that has
/// already finished is returned as it is.
#[tauri::command]
pub async fn cancel_setup_command(run_id: String) -> Option<SetupCommandRun> {
    use statecraft_sync_core::setup_command::SETUP_STOP_GRACE;
    if !setup_runs().request_cancel(&run_id) {
        return setup_runs().get(&run_id);
    }
    // Core stops the group within SETUP_STOP_GRACE, or soon after SIGKILL.
    let deadline = tokio::time::Instant::now() + SETUP_STOP_GRACE + std::time::Duration::from_secs(5);
    loop {
        let run = setup_runs().get(&run_id);
        let running = run.as_ref().is_some_and(|r| r.state == "running");
        if !running || tokio::time::Instant::now() >= deadline {
            return run;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
}

#[cfg(test)]
mod setup_run_tests {
    use super::{overwrite_conflicts_prompt, read_manifest_slug, setup_target, SetupRuns, SetupTarget, MAX_FINISHED_SETUP_RUNS};
    use std::path::Path;

    #[test]
    fn the_running_command_is_found_by_its_folder() {
        let mut runs = SetupRuns::default();
        assert!(runs.running_in(Path::new("/repo")).is_none());
        runs.begin("a", Path::new("/repo"), "pnpm install").unwrap();
        assert_eq!(runs.running_in(Path::new("/repo")).map(|r| r.run_id), Some("a".to_string()));
        assert!(runs.running_in(Path::new("/other")).is_none());
        runs.finish("a", "succeeded", None);
        assert!(runs.running_in(Path::new("/repo")).is_none());
    }

    #[test]
    fn a_folder_runs_one_command_at_a_time() {
        let mut runs = SetupRuns::default();
        runs.begin("a", Path::new("/repo"), "pnpm install").unwrap();
        let refused = runs.begin("b", Path::new("/repo"), "pnpm install").unwrap_err();
        assert!(refused.starts_with("A command is already running in /repo."), "{refused}");
        runs.begin("c", Path::new("/other"), "npm install").unwrap();
        runs.finish("a", "succeeded", None);
        runs.begin("d", Path::new("/repo"), "pnpm install").unwrap();
        assert_eq!(runs.get("a").map(|r| r.state), Some("succeeded"));
    }

    #[test]
    fn only_the_last_finished_runs_are_kept() {
        let mut runs = SetupRuns::default();
        runs.begin("still-running", Path::new("/busy"), "npm install").unwrap();
        for i in 0..MAX_FINISHED_SETUP_RUNS + 5 {
            let id = format!("run-{i}");
            runs.begin(&id, Path::new(&format!("/r{i}")), "npm install").unwrap();
            runs.push_line(&id, "added 1 package");
            runs.finish(&id, "failed", Some("exit 1".into()));
        }
        assert!(runs.get("run-0").is_none());
        assert!(runs.get("run-4").is_none());
        let last = runs.get(&format!("run-{}", MAX_FINISHED_SETUP_RUNS + 4)).unwrap();
        assert_eq!((last.state, last.output.len(), last.error.as_deref()), ("failed", 1, Some("exit 1")));
        assert!(runs.get("run-5").is_some());
        assert_eq!(runs.get("still-running").map(|r| r.state), Some("running"));
    }

    #[test]
    fn cancel_reaches_only_a_running_command() {
        let mut runs = SetupRuns::default();
        runs.begin("a", Path::new("/repo"), "npm install").unwrap();
        let (tx, mut rx) = tokio::sync::oneshot::channel::<()>();
        runs.set_cancel("a", tx);
        assert!(runs.request_cancel("a"));
        assert_eq!(rx.try_recv(), Ok(()), "the command was told to stop");
        assert_eq!(runs.get("a").map(|r| r.state), Some("running"));
        runs.finish("a", "cancelled", None);
        assert_eq!(runs.get("a").map(|r| r.state), Some("cancelled"));
        assert!(!runs.request_cancel("a"));
        assert!(!runs.request_cancel("missing"));
        runs.begin("b", Path::new("/repo"), "npm install").unwrap();
    }

    #[test]
    fn output_keeps_the_last_500_lines() {
        let mut runs = SetupRuns::default();
        runs.begin("a", Path::new("/repo"), "npm install").unwrap();
        for i in 0..600 {
            runs.push_line("a", &format!("line {i}"));
        }
        let out = runs.get("a").unwrap().output;
        assert_eq!((out.len(), out[0].as_str()), (500, "line 100"));
    }

    #[test]
    fn a_setup_command_needs_a_design_system_or_an_import_run() {
        let s = |v: &str| Some(v.to_string());
        assert_eq!(
            setup_target(s("ws"), s("acme"), None, None),
            Ok(SetupTarget::Registered { workspace_id: "ws".into(), slug: "acme".into() })
        );
        assert_eq!(
            setup_target(None, None, s("run1"), s("/repo")),
            Ok(SetupTarget::ImportRun { run_id: "run1".into(), repo_root: "/repo".into() })
        );
        for mixed in [
            setup_target(s("ws"), None, None, None),
            setup_target(s("ws"), s("acme"), s("run1"), None),
            setup_target(None, None, s("run1"), None),
            setup_target(None, None, None, None),
        ] {
            assert_eq!(mixed, Err("Expected a design system or an import run".to_string()));
        }
    }

    #[test]
    fn the_overwrite_prompt_counts_the_files() {
        assert_eq!(
            overwrite_conflicts_prompt(1),
            "You changed 1 of these files after the copy was made. Overwrite it with the agent's version?"
        );
        assert_eq!(
            overwrite_conflicts_prompt(3),
            "You changed 3 of these files after the copy was made. Overwrite them with the agent's version?"
        );
    }

    #[test]
    fn the_manifest_slug_is_read_with_the_real_parser() {
        let dir = std::env::temp_dir().join(format!("sc-tray-slug-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let yaml = dir.join("statecraft.yaml");
        std::fs::write(&yaml, "slug: acme-ui\nframework: react\n").unwrap();
        assert_eq!(read_manifest_slug(yaml.display().to_string()), Ok(Some("acme-ui".to_string())));
        std::fs::write(&yaml, "framework: react\n").unwrap();
        assert_eq!(read_manifest_slug(yaml.display().to_string()), Ok(None));
        let txt = dir.join("notes.txt");
        std::fs::write(&txt, "slug: x\n").unwrap();
        assert_eq!(
            read_manifest_slug(txt.display().to_string()),
            Err("Choose a .yaml or .yml manifest file".to_string())
        );
        assert!(read_manifest_slug("statecraft.yaml".to_string()).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

#[tauri::command]
pub fn reveal_in_finder(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let checked = statecraft_sync_core::open_path::check_open_path(std::path::Path::new(&path))
        .map_err(|e| format!("{e:#}"))?;
    if checked.is_dir {
        app.opener()
            .open_path(checked.path.display().to_string(), None::<&str>)
            .map_err(|e| format!("{e:#}"))
    } else {
        app.opener()
            .reveal_item_in_dir(&checked.path)
            .map_err(|e| format!("{e:#}"))
    }
}

#[tauri::command]
pub fn resolve_synced_state_file(
    project_id: String,
    state_id: String,
) -> Result<Option<String>, String> {
    Ok(
        statecraft_sync_core::open_path::resolve_synced_state_file(&project_id, &state_id)
            .map(|p| p.display().to_string()),
    )
}

#[tauri::command]
pub fn detect_installed_editors(
) -> Result<Vec<statecraft_sync_core::open_path::DetectedEditor>, String> {
    Ok(statecraft_sync_core::open_path::detect_installed_editors())
}

#[tauri::command]
pub fn open_in_editor(
    path: String,
    editor: statecraft_sync_core::open_path::LocalEditorApp,
) -> Result<(), String> {
    statecraft_sync_core::open_path::open_path_in_editor(std::path::Path::new(&path), editor)
        .map_err(|e| format!("{e:#}"))
}

/// Open an external URL in the default browser. Allow-lists schemes because
/// hrefs can come from untrusted YAML (`docsUrl`); local paths use
/// `reveal_in_finder` or `open_folder`.
#[tauri::command]
pub fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let scheme = url
        .split_once(':')
        .map(|(s, _)| s.to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(scheme.as_str(), "http" | "https" | "mailto" | "tel") {
        return Err(format!("refusing to open unsupported url scheme: {scheme:?}"));
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| format!("{e:#}"))
}

/// Restart the tray app so PATH enrichment picks up newly installed Node /
/// Corepack binaries.
///
/// On Linux, `app.restart()` spawns a child while this process still holds
/// `tauri-plugin-single-instance`'s D-Bus lock, causing the child to exit
/// immediately. Instead we stop the local stack + team sync cleanly and
/// replace this process in-place via `exec`.
#[tauri::command]
pub async fn restart_tray(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::process::CommandExt;
        state.stop_local_stack(std::time::Duration::from_secs(10)).await;
        state.stop_team_sync().await;
        let target = std::env::var_os("APPIMAGE")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::current_exe().ok());
        if let Some(exe) = target {
            let err = std::process::Command::new(&exe)
                .env_remove(statecraft_sync_core::macos_env::PATH_ENRICHED_ENV)
                .exec();
            tracing::error!("restart_tray: exec({}) failed: {err}", exe.display());
            return Err(format!("Failed to restart Statecraft: {err}"));
        }
        app.exit(1);
        Ok(())
    }
    #[cfg(target_os = "windows")]
    {
        state.stop_local_stack(std::time::Duration::from_secs(10)).await;
        state.stop_team_sync().await;
        if let Ok(exe) = std::env::current_exe() {
            let pid = std::process::id().to_string();
            let _ = std::process::Command::new(&exe)
                .args(["--relaunch-after-pid", &pid])
                .env_remove(statecraft_sync_core::macos_env::PATH_ENRICHED_ENV)
                .spawn();
        }
        app.exit(0);
        Ok(())
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = state;
        app.restart();
    }
}

#[tauri::command]
pub async fn uninstall_cli(app: AppHandle) -> Result<CliInstallStatus, String> {
    #[cfg(windows)]
    {
        if let Some(source) = resolve_cli_source(&app) {
            if let Some(dir) = source.parent() {
                let want = normalize_win_path_entry(&dir.display().to_string());
                let existing = read_windows_user_path().await?;
                let filtered: Vec<&str> = existing
                    .split(';')
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && normalize_win_path_entry(s) != want)
                    .collect();
                write_windows_user_path(&filtered.join(";")).await?;
            }
        }
        return cli_install_status(app).await;
    }

    #[cfg(not(windows))]
    {
        let current = cli_install_status(app.clone()).await?;
        if current.managed_by.as_deref() == Some("homebrew") {
            return Err(
                "The Statecraft CLI is managed by Homebrew. Run `brew uninstall --cask statecraft` \
                 (or `brew uninstall statecraft`) to remove it."
                    .to_string(),
            );
        }
        let target = statecraft_sync_core::build_info::cli_install_path();
        // Only remove our own symlink, never a regular file or another link.
        let Ok(link) = std::fs::read_link(&target) else {
            return cli_install_status(app).await;
        };
        let Some(source) = resolve_cli_source(&app) else {
            return cli_install_status(app).await;
        };
        let resolved_link = if link.is_relative() {
            target.parent().map(|p| p.join(&link)).unwrap_or(link.clone())
        } else {
            link.clone()
        };
        if !paths_match_canonical(&resolved_link, &source) {
            return Err(format!(
                "Refusing to remove — {} points somewhere else: {}",
                target.display(),
                link.display()
            ));
        }

        #[cfg(target_os = "macos")]
        {
            let target_str = target.to_string_lossy();
            let shell = format!("rm -f '{target_str}'");
            let osa = format!(
                "do shell script \"{}\" with administrator privileges",
                shell.replace('\\', "\\\\").replace('"', "\\\"")
            );
            let output = tokio::process::Command::new("osascript")
                .arg("-e")
                .arg(&osa)
                .output()
                .await
                .map_err(|e| format!("Couldn't run osascript: {e}"))?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                if stderr.contains("-128") {
                    return Err("Uninstall cancelled.".to_string());
                }
                return Err(format!("Uninstall failed: {}", stderr.trim()));
            }
        }

        #[cfg(not(target_os = "macos"))]
        {
            std::fs::remove_file(&target)
                .map_err(|e| format!("Couldn't remove {}: {e}", target.display()))?;
        }

        cli_install_status(app).await
    }
}

#[cfg(all(test, unix))]
mod cli_install_tests {
    use super::*;

    fn unique_test_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "statecraft-cli-test-{label}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create test dir");
        dir
    }

    #[test]
    fn detects_homebrew_candidate_symlink_when_default_missing() {
        let root = unique_test_dir("brew-candidate");
        let src = root.join("Statecraft.app/Contents/Resources/statecraft");
        std::fs::create_dir_all(src.parent().unwrap()).unwrap();
        std::fs::write(&src, "#!/bin/sh\n").unwrap();

        let default_target = root.join("usr/local/bin/statecraft");
        let brew_link = root.join("opt/homebrew/bin/statecraft");
        std::fs::create_dir_all(brew_link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&src, &brew_link).unwrap();

        let status = inspect_cli_install_status(
            Some(&src),
            &default_target,
            std::slice::from_ref(&brew_link),
        );
        assert!(status.installed);
        assert_eq!(status.managed_by.as_deref(), Some("homebrew"));
        assert_eq!(status.target_path, brew_link.display().to_string());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn detects_homebrew_cellar_link_at_default_target() {
        let root = unique_test_dir("brew-cellar");
        let src = root.join("Cellar/statecraft/3.5.0/libexec/statecraft");
        std::fs::create_dir_all(src.parent().unwrap()).unwrap();
        std::fs::write(&src, "#!/bin/sh\n").unwrap();

        let default_target = root.join("usr/local/bin/statecraft");
        std::fs::create_dir_all(default_target.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&src, &default_target).unwrap();

        let status = inspect_cli_install_status(Some(&src), &default_target, &[]);
        assert!(status.installed);
        assert_eq!(status.managed_by.as_deref(), Some("homebrew"));
        let _ = std::fs::remove_dir_all(&root);
    }
}
