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

/// Probe the editor's reachability and, if it's up, return its URL for
/// the splash bundle to navigate to. Invoked by the local splash on first paint
/// (issue #221): the window starts on the bundled splash, calls this, and
/// either navigates itself to the returned URL (the splash bundle unloads) or
/// gets `Err("offline")` back so it can show the offline shell + a Retry
/// button. The daemon keeps syncing regardless; this only governs what the
/// `main` window renders.
///
/// We hand the URL back for the frontend to navigate via `window.location`
/// rather than driving `WebviewWindow::navigate()` from inside this invoke
/// handler: navigating the same webview that is mid-IPC-call, on a cold first
/// launch, was leaving the window blank until a relaunch. A plain top-level
/// navigation from the splash page is the ordinary browser path, and the nav
/// guard already allows the editor origin. The dev/prod `DEFAULT_SITE_URL`
/// feature flag stays authoritative (the frontend never hardcodes the origin).
#[tauri::command]
pub async fn load_editor(state: State<'_, Arc<AppState>>) -> Result<String, String> {
    // A team server's editor opens in the browser (see `open_editor_in_browser`).
    // Starting the local stack here would undo the user's choice.
    if crate::state::mode() == crate::state::Mode::TeamServer {
        return Err("This Mac uses a team server.".to_string());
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
    // reachable; we only need to avoid navigating into a WKWebView
    // network-error page while the editor is down/offline. A short timeout
    // keeps the splash snappy on a flaky connection.
    let reachable = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(4))
        .build()
    {
        Ok(client) => match client.get(url).send().await {
            Ok(resp) => {
                tracing::info!("load_editor: reachable (HTTP {})", resp.status());
                true
            }
            Err(e) => {
                tracing::warn!("load_editor: editor unreachable: {e}");
                false
            }
        },
        Err(e) => {
            tracing::warn!("load_editor: could not build http client: {e}");
            false
        }
    };
    if !reachable {
        return Err("offline".to_string());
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

/// Kick off a browser-handoff sign-in over a loopback `127.0.0.1:<port>/callback`
/// receiver. Binds an ephemeral loopback listener, opens the editor's
/// `/auth/desktop` page in the default browser, redeems the returned one-shot
/// PKCE ticket in the background, and responds with `303 See Other` directly to
/// the team server's editor (`<site_url>/`) — avoiding custom-scheme OS dialogs
/// and dead-end confirmation tabs.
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

/// Redeem a `desktop-ticket` for a fresh daemon session and start engines.
/// Shared by the native browser-handoff return leg (`handle_deep_link_url`,
/// which supplies the verifier it stashed in `begin_browser_auth`) and the
/// webview-driven daemon provisioning flow (`complete_daemon_provision`,
/// issue #221). Exchanges `(ticket, verifier)` for tokens via the
/// `desktop-ticket` BackendCredentials provider, saves auth, starts engines.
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
    // No deterministic email is known here: the session's userId lives only
    // inside the JWT. `StoredAuth.user_id` is a display hint, so leaving it
    // None is harmless; a real email will re-populate on next logout/login.
    finish_sign_in(app, state, &client, tokens, "").await
}

// --- Desktop-editor auth glue (issue #221) ------------------------------
//
// When the editor runs inside the desktop shell there are two Backend
// sessions: (A) the editor webview's own `server/auth` session in
// WKWebView localStorage, and (B) the daemon's session in `auth.json`. The
// webview is the primary/verifier-holder and provisions the daemon locally.
//
// OAuth (Google/GitHub) can't run inside an embedded WKWebView (Google
// blocks it), so the webview hands off to the system browser and does the
// redeeming: it generates `state` + `codeVerifier`, opens the browser here,
// and `handle_deep_link_url` relays the returned ticket back to it (session
// A). Daemon provisioning (session B) is a separate, browser-free ticket
// exchange the webview drives against its authed client.

/// Open the system browser to the editor's `/auth/desktop` handoff for a
/// webview-initiated OAuth sign-in. Unlike `begin_browser_auth` (which mints
/// the PKCE pair in Rust for the native tray flow), here the webview owns
/// `state` + `codeVerifier`, so Rust only builds the URL from the
/// compile-time site + deep-link scheme and opens the browser. The return
/// leg lands in `handle_deep_link_url`, which relays the ticket to the
/// webview via the `oauth-ticket` event.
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

/// PKCE challenge the webview mints a `desktop-ticket` against when
/// provisioning the daemon session.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonProvisionChallenge {
    pub challenge: String,
}

/// Begin provisioning the daemon's own Backend session (session B) once the
/// webview is authenticated. Generates a fresh PKCE pair, stashes the
/// verifier in the single pending-handoff slot, and returns the challenge so
/// the webview can `mintTicket({ challenge })` against its authed client. The
/// two sessions stay independent (anti-replay: never share a refresh token).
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

/// Complete daemon provisioning: redeem the ticket the webview minted against
/// the stashed verifier, mint the daemon session, persist it, and start the
/// sync engines. Sourced from an in-process handoff (no browser round-trip),
/// so there's no `state` to match; see `take_pending_handoff_any`.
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
    // On a team server the app runs folder sync itself. A no-op on this Mac,
    // where the local stack's sync child signs itself in.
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
    // Folder sync on a team server keeps its session in memory, so it has to
    // stop as well. A no-op on this Mac.
    state.stop_team_sync().await;
    // Signs the machine out: `auth::clear()` clears the CLI's credential
    // alongside the tray's. Clearing only ours would leave a CLI on the same
    // machine still syncing the projects the user just signed out of, and
    // wouldn't even stick: `state::bootstrap` would silently re-provision from
    // the CLI's session on the next launch.
    let _ = auth::clear();
    let _ = crate::tray::rebuild_menu(&app, &state).await;
    Ok(state.snapshot().await)
}

// --- Where Statecraft runs: this Mac or a team server ---------------------
//
// These are granted to the bundled splash only (`capabilities/default.json`),
// never to remote content (`remote.json`). The team server's editor is not
// loaded in this window at all: it opens in the browser, because its origin is
// not known at build time and granting IPC to it would let whoever controls
// that server drive native commands on this Mac.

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

/// Hint-text suggestions the LiveSourceWizard surfaces next to its
/// Tailwind path inputs. Mirrors the CLI's on-TTY prompt orientation: it
/// lists every conventional path that exists on disk (or none, when
/// nothing matches) so the user has anchor candidates without the UI
/// silently pre-filling and getting accepted-through. The inputs start
/// blank and the user types explicitly, because an earlier
/// "first-found → pre-fill the input" shape sent engineers down the wrong
/// path in monorepo subpackages whose globals/config lived outside the
/// conventional set. Wraps the Rust helpers (`existing_tailwind_globals` /
/// `existing_tailwind_config`) so the wizard, CLI prompt, and Rust
/// validators all agree on what "conventional" means.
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

/// Hint-text candidates for the wizard's `panda.config.*` input. Same
/// shape as [`TailwindPathSuggestions`]: `found` lists conventional
/// paths that exist on disk; `conventions` lists everything the
/// daemon would check so the wizard can render a "none found
/// (checked: …)" line as orientation. The input itself stays blank
/// so the user types or pastes the path explicitly (same anti-pattern
/// avoidance as the Tailwind globals prompt).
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

/// User-triggered full sync. Reconciles the project/workspace list and
/// forces a `pull_and_apply` on every running workspace engine so DS
/// changes made via the CLI or web editor land in the tray immediately,
/// without waiting on each engine's back-off poll (up to 90s when idle).
/// Stamps `last_sync_at_ms` on completion; the Synced badge reads that
/// for its "Last synced X ago" tooltip.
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
    // Canonicalise before persisting so this writer and the CLI's
    // (`config set sync-folder`, which already canonicalises) agree on the
    // spelling of a path. The tray now adopts folder changes from
    // `settings.json` on every discovery tick, and two spellings of the same
    // directory would otherwise read as a change every 8s forever. Creating the
    // directory first mirrors the CLI: canonicalize fails on a path that
    // doesn't exist yet.
    let raw = PathBuf::from(path);
    let folder = std::fs::create_dir_all(&raw)
        .and_then(|()| raw.canonicalize())
        .unwrap_or(raw);
    crate::state::save_folder(&folder).map_err(|e| format!("{e:#}"))?;

    // The sync process adopts the folder from settings.json when told to sync
    // now. It may not be up yet; it reads the setting when it starts.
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

/// Folder import (issue #223): open a native folder picker owned by the daemon
/// and record the canonical choice as an authorized import root. Returns the
/// chosen path (or `None` if the user cancelled).
///
/// The pick lives here rather than in editor JS via the dialog plugin, so the
/// daemon is the authority on which folder may be served.
/// `start_folder_import_serve` then only serves a root this recorded. Without
/// this, remote editor content (which is granted this command) could hand the
/// daemon an arbitrary path it never chose. The native dialog also means a
/// hostile origin can't auto-select a folder, since a real user has to click.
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
        return Ok(None); // user cancelled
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

/// Folder import (issue #223): begin serving a locally-picked folder's files to
/// the import worker for `run_id`. The editor creates the `kind:'folder'` run via
/// Backend (it holds the user JWT), then hands us the run id + the local path over
/// this IPC, so the path never leaves the machine. We authorize a rendezvous
/// secret, dial the relay, and answer the worker's file reads under the
/// daemon-side deny-list/confinement guard until the run finishes.
///
/// `run_kind` is `"journey"` (journey import) or `"designSystem"` (DS import);
/// it only steers which `authorizeFolderServe` mutation we call. Defaults to
/// `"journey"` when omitted.
///
/// The `path` must be one the user chose via `pick_import_folder` this session.
/// We canonicalize and check it against the authorized set, so a hostile editor
/// origin can't ask us to serve `/` or `$HOME`. We also remember runId → path so
/// a later `resume_folder_import_serve` (the DS publish step) can re-serve
/// without a re-pick.
///
/// Returns as soon as the serve loop is spawned; the editor watches progress on
/// the run route. The folder must stay reachable (app open) for the import.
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
    // The folder must be one the user picked through the daemon-owned picker.
    if !state.is_authorized_import_root(&folder).await {
        return Err(
            "That folder wasn't chosen via the import picker; pick it again.".to_string(),
        );
    }
    let kind = run_kind.unwrap_or_else(|| "journey".to_string());
    // Remember the path for this run so the DS publish step can re-serve it.
    state
        .record_folder_import_path(run_id.clone(), folder.clone())
        .await;
    // Local mode: the worker on this machine reads the folder directly, so
    // the path goes on the run and the app does not need to stay open.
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

/// Authorize the serve grant while the editor waits, then spawn the serve loop.
///
/// The serve loop runs for the whole import, so the caller must not block on it.
/// Authorizing is quick, and doing it here means a refused grant reaches the
/// user as an error. When the whole serve was spawned, this command returned
/// `Ok` before asking, the editor reported "served", and a refusal was a
/// `tracing::warn!` in a log nobody reads.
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

/// Folder import (issue #223): re-serve a folder for a run we already served this
/// session, without a re-pick. Used by the DS-import publish step, where the
/// real `statecraft publish` runs in a separate, later worker invocation
/// (`processPublishRun`), by which time the analyze socket has closed, so the
/// worker re-materializes the tree and the daemon must serve it again. The run is
/// `idle`/non-terminal at publish time, so `authorizeFolderServe` re-mints a
/// fresh grant.
///
/// Returns the string error `"NEEDS_REPICK"` when this session has no remembered
/// path for the run (e.g. the app was restarted) or the folder is gone. The
/// editor catches that and falls back to `pick_import_folder` +
/// `start_folder_import_serve`.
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
    // Local mode: the run already carries the folder's path, so there is
    // nothing to re-serve and no reason to ask for the folder again. A path
    // this session still knows is recorded again; otherwise the worker reads
    // the recorded one and names it if it has gone.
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
    // Belt-and-suspenders: the remembered path must still be a directory and an
    // authorized root (both true when it was recorded, but the folder could have
    // been moved/deleted since).
    if !folder.is_dir() || !state.is_authorized_import_root(&folder).await {
        return Err("NEEDS_REPICK".to_string());
    }
    spawn_folder_serve_authorized(client, run_id, kind, folder).await
}

/// Canonicalize an explicitly-supplied folder and require that the user chose
/// it through the daemon-owned picker this session. Shared by the two bind
/// paths so the authorization check can't be forgotten on one of them.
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

/// What `resolve_design_system_folder` hands back to the editor.
#[derive(serde::Serialize)]
pub struct FolderBinding {
    pub root: String,
    pub label: String,
    #[serde(rename = "manifestPath")]
    pub manifest_path: String,
}

/// Component editing on a folder-imported design system (issue #244): record
/// that `design_system_id` lives in the local folder `path`, durably, so a run
/// created days later under a different id can serve it without a re-pick.
///
/// Called by the editor immediately after a folder DS-import publish succeeds,
/// the only moment both halves are known on this machine. The run predates
/// the design-system row (there is no `designSystemId` until publish returns),
/// and the session-scoped `runId → path` map is still warm because the user
/// picked that folder minutes ago. Binding later needs a fresh gesture, and
/// binding earlier has nothing to key on.
///
/// The folder is resolved one of two ways, in order:
///
/// 1. **From `run_id`**: the session map the DS-import run already populated.
///    This is the normal path, so the editor never has to hold or pass a
///    filesystem path. It knows the run, and we know the folder.
/// 2. **From `path`**: the explicit "Locate folder…" fallback, for a design
///    system imported on another machine or before this feature existed. The
///    path must be an authorized import root (i.e. it came from
///    `pick_import_folder` this session), for exactly the reason
///    `start_folder_import_serve` requires it: remote editor content must not
///    be able to name a directory the user never chose.
///
/// Returns the `"NEEDS_REPICK"` sentinel when neither resolves, so the caller
/// can prompt a pick and retry with `path`.
///
/// `manifest_path` may be empty; see the note on `FolderSourceEntry`.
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
            // Fall through to the explicit path when this session has forgotten
            // the run (app restarted between import and publish).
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

/// The local folder bound to `design_system_id` on this machine, or `None` when
/// there is none: never bound here, bound on another machine, or the repo has
/// since moved. `None` is the editor's cue to offer "Locate folder…" instead
/// of "Edit", rather than starting a run that could only fail to connect.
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

/// Serve the folder bound to `design_system_id` for a new run (issue #244).
///
/// This is `resume_folder_import_serve`'s durable sibling: that one re-serves a
/// run this session already served, resolving `runId → path` from memory; this
/// one serves a run that has never been served at all, resolving
/// `designSystemId → path` from `folder-sources.json`. Component-edit and
/// preview runs are always the latter case.
///
/// Returns the `"NEEDS_REPICK"` sentinel when no usable binding exists, so the
/// editor can fall back to `pick_import_folder` + `bind_design_system_folder`
/// with the same handling it already has for the import path.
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
    // A binding recorded in an earlier session was never in this session's
    // authorized set. Re-admit it here: the durable registry is itself the
    // record that the user chose this folder through the native picker, and
    // every serve still runs the full read filter regardless.
    state.record_import_root(entry.root.clone()).await;
    let folder = entry.root;
    // Local mode: the worker reads the bound folder directly from its path on
    // the run, so nothing is served.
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

/// Component handoff for a folder-imported design system (issue #244): serve
/// the bound folder in **apply** mode so a verified change can be written back
/// into the user's real working tree.
///
/// This is the only constructor of `ServeMode::Apply` anywhere. Every import
/// path calls `serve_folder_run`, which passes `ServeMode::ReadOnly` as a
/// literal, so on those sockets the apply frames are unreachable code rather
/// than a check a later edit could invert.
///
/// Before a single byte moves, the daemon shows the user a native list of the
/// files about to change and waits for an explicit yes. That dialog is
/// deliberately non-suppressible: there is no "don't ask again", because each
/// apply is a separate decision about their own disk. The decision lives here
/// rather than in editor JS for the same reason `pick_import_folder` does: a
/// hostile origin must not be able to drive it.
#[tauri::command]
pub async fn start_component_apply(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    design_system_id: String,
    run_id: String,
    // Deliberately not taken from the caller. A scope supplied by the agent's
    // side would be self-authorising, so it is derived below from the repo's own
    // manifest. An earlier parameter here was documented as "advisory" and then
    // passed straight through as the real scope. It was removed rather than
    // ignored, because an ignored parameter invites the next reader to start
    // trusting it.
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
                // Show the first handful by name plus a count. A designer
                // approving 17 paths needs to recognise the change without
                // reading a wall of text.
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
                // A dialog we can't show must read as "no". Defaulting to yes
                // on a broken channel would turn a UI failure into a silent
                // write.
                rx.await.unwrap_or(false)
            })
                as std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send>>
        },
    );

    // Repo content, on this machine, read fresh. Never anything the run said.
    // `None` denies every path in `reject_reason`, so a repo we can't scope
    // gives a refused apply rather than an unscoped one.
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

    // Local mode: the worker on this machine reads the folder itself and hands
    // its change over through a mailbox. The same vetting and the same native
    // confirmation run here before anything is written.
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

/// Show + focus the main window (which now hosts the editor). Called from the
/// tray "Show Statecraft" item, the Dock-icon Reopen gesture, the auth-expiry
/// bootstrap branch, and the deep-link return leg so the user always lands back
/// on a visible editor. (Renamed from `show_settings_window_inner` when the
/// window stopped being the native settings panel, issue #221.)
pub fn show_main_window_inner(app: AppHandle) -> anyhow::Result<()> {
    if let Some(window) = app.get_webview_window("main") {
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

/// Register a `kind: live` design system from the tray UI. Wraps the same
/// core `init_live` the CLI calls — writes `statecraft.yaml` when the
/// wizard generates one, the per-machine registry
/// (`<state-dir>/live-sources.json`), and creates the Backend row with
/// starter YAML. The daemon's reconcile loop picks the new entry up within
/// ~5s and starts watching/building.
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
    // Optional on the wire so the webview can omit them entirely; the tray's
    // Add wizard doesn't surface either field today.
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
    // The wizard collects the build shape; init_live generates a
    // `statecraft.yaml` from it and records it in the registry
    // (issue #49). The manifest is the build source of truth thereafter:
    // the daemon reads it on every rebuild, and it's the same file CI
    // publish reads.
    let outcome = core_init_live(CoreInitLiveArgs {
        client: &client,
        workspace_id,
        repo_root: PathBuf::from(repo_root),
        slug,
        manifest: CoreManifestSource::Generate(CoreGenerateArgs {
            entry: PathBuf::from(entry),
            frame_component: frame_component.map(PathBuf::from),
            // The tray wizard has no app-install-hook field yet; a Vue DS
            // that needs one authors `build.frameInstall:` in the manifest.
            frame_install: None,
            name,
            framework,
            // The tray wizard uses the built-in bundler.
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
                // Tray wizard doesn't surface a Vue-version override yet.
                // Engineers needing it use the CLI's `--vue-version` or edit
                // the generated `statecraft.yaml`. None → host default.
                vue_version: None,
                scss_shared: scss_shared.unwrap_or_default(),
                scss_load_paths: scss_load_paths.unwrap_or_default(),
                aliases: aliases
                    .unwrap_or_default()
                    .into_iter()
                    .map(|a| CoreAliasEntry { name: a.name, path: a.path })
                    .collect(),
                // Tray wizard doesn't surface these yet. Engineers needing
                // them edit the generated `statecraft.yaml` directly (or use
                // the CLI). Empty defaults keep BundleConfig consistent.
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
            // Default output: <repo_root>/statecraft.yaml. The wizard
            // doesn't offer a custom location, and overwriting is fine for
            // a re-register from the same repo (idempotent).
            manifest_out: None,
            force_overwrite: true,
        }),
    })
    .await
    .map_err(|e| format!("{e:#}"))?;
    Ok(outcome.into())
}

/// Register an existing `statecraft.yaml` as a `kind: live` design system
/// (issue #221 Phase 2). Unlike [`init_live`], this collects no build shape:
/// the manifest at `manifest_path` is the single source of truth (#49), so the
/// editor only supplies where it lives, which workspace, and the slug. The
/// core validates that the manifest resolves inside `repo_root` and reads
/// framework/entry/install/tailwind straight out of it. Nothing is written to
/// the repo (`generated_manifest: false`). The daemon's reconcile loop picks
/// the new registry entry up within ~5s and starts watching/building.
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

/// Where we install the CLI symlink on macOS. `/usr/local/bin` is the
/// convention Homebrew and Rustup both use; every user's shell already
/// has it on PATH. Writing there typically requires admin, so the
/// install flow goes through osascript's privilege-escalation prompt.
///
/// The dev build installs under a different name. When both builds claimed
/// `statecraft`, whichever app you last clicked "Install CLI" in silently
/// owned the global command. The two builds talk to different deployments
/// (`build_info::DEFAULT_BACKEND_URL`) and keep credentials in different state
/// dirs (`.statecraft` vs `.statecraft-dev`), so typing `statecraft` could
/// reach a deployment you weren't looking at, with a credential nothing was
/// keeping warm. That is a large part of what made #248 feel like "the CLI
/// logs itself out while I'm using the app": the app being used was the other
/// build. Suffixing matches how the state dir, log dir, deep link scheme and
/// `.app` name are already disambiguated, and lets both be installed at
/// once.
#[cfg(not(feature = "dev"))]
const CLI_INSTALL_PATH: &str = "/usr/local/bin/statecraft";
#[cfg(feature = "dev")]
const CLI_INSTALL_PATH: &str = "/usr/local/bin/statecraft-dev";

/// Status of the `statecraft` symlink shown in the settings view.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliInstallStatus {
    /// Where we'd install the symlink (`/usr/local/bin/statecraft`).
    pub target_path: String,
    /// The CLI binary we'd install from, inside the .app bundle.
    /// None when the binary can't be located (e.g. dev `cargo tauri
    /// dev` where Contents/Resources isn't populated).
    pub source_path: Option<String>,
    /// True when the symlink exists and points at our bundled binary.
    /// A symlink pointing somewhere else (stale install, user-curated)
    /// is reported as `installed: false` with `other_target` populated
    /// so the UI can warn before we overwrite.
    pub installed: bool,
    /// When the install target is a symlink pointing at a different path
    /// than ours, surface it so the UI can ask before replacing.
    pub other_target: Option<String>,
}

fn resolve_cli_source(app: &AppHandle) -> Option<PathBuf> {
    // Shipped inside the .app at Contents/Resources/statecraft. In dev
    // (`cargo tauri dev`) this dir only exists after a full `cargo
    // tauri build`, so the button stays disabled on dev launches.
    let resource_dir = app.path().resource_dir().ok()?;
    let candidate = resource_dir.join("statecraft");
    candidate.is_file().then_some(candidate)
}

#[tauri::command]
pub fn cli_install_status(app: AppHandle) -> Result<CliInstallStatus, String> {
    let source = resolve_cli_source(&app);
    let target = std::path::Path::new(CLI_INSTALL_PATH);
    let mut installed = false;
    let mut other_target: Option<String> = None;
    if let Ok(link) = std::fs::read_link(target) {
        match source.as_ref() {
            Some(src) if link == *src => installed = true,
            _ => other_target = Some(link.display().to_string()),
        }
    }
    Ok(CliInstallStatus {
        target_path: CLI_INSTALL_PATH.to_string(),
        source_path: source.map(|p| p.display().to_string()),
        installed,
        other_target,
    })
}

/// Install (or repair) the `statecraft` symlink at `/usr/local/bin/statecraft`.
/// Uses osascript's admin-prompt flow so the user sees a native password
/// dialog instead of having to open a terminal. `-f` on `ln` forces the
/// overwrite so a stale symlink (e.g. from a previous install pointing at
/// an older .app path) gets refreshed.
#[tauri::command]
pub async fn install_cli(app: AppHandle) -> Result<CliInstallStatus, String> {
    let source = resolve_cli_source(&app).ok_or_else(|| {
        "Bundled CLI not found — run `cargo tauri build` to produce a bundle that includes it."
            .to_string()
    })?;

    // Escape both paths for embedding inside a single-quoted AppleScript
    // string. AppleScript treats backslash as a literal character so
    // only single quotes need escaping. Refuse paths containing single
    // quotes outright rather than playing escape roulette.
    if source.to_string_lossy().contains('\'')
        || CLI_INSTALL_PATH.contains('\'')
    {
        return Err("Install path contains an apostrophe — refusing to run escalated shell.".to_string());
    }

    let shell = format!(
        "mkdir -p $(dirname '{target}') && ln -sfn '{src}' '{target}'",
        src = source.display(),
        target = CLI_INSTALL_PATH,
    );
    // `do shell script "…" with administrator privileges` pops a native
    // auth dialog the first time it's called in a session. Subsequent
    // calls within the same session are remembered for ~5 minutes.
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
        // User hitting Cancel on the auth dialog produces a specific
        // AppleScript error code we translate to a friendlier message.
        if stderr.contains("-128") {
            return Err("Install cancelled.".to_string());
        }
        return Err(format!("Install failed: {}", stderr.trim()));
    }

    cli_install_status(app)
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
            if !state.is_authorized_import_root(&canon).await {
                return Err(
                    "That folder wasn't chosen via the import picker; pick it again.".to_string(),
                );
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
        // A code handoff to a local folder asks in a native dialog before
        // writing, for the same reason `start_component_apply` does.
        confirm_write_back: Some(native_write_back_confirm(app.clone())),
    })
    .map_err(|e| format!("{e:#}"))?;

    let initial = handle.snapshot();
    let run_id = initial.run_id.clone();
    state.insert_agent_run(run_id, Arc::new(handle)).await;
    tauri::async_runtime::spawn(async move {
        let _ = fut.await;
    });
    Ok(initial)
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

/// The desktop app's approval screen for a code handoff to a local folder
/// (`statecraft_sync_core::handoff_copy`). It lists each file and marks new
/// files and files the user changed since the copy was made. It gives the
/// build check's result and the reason for each file Statecraft will not
/// write, as the browser does. Conflicts are kept unless the user chooses to
/// overwrite them in a second dialog.
fn native_write_back_confirm(app: AppHandle) -> statecraft_sync_core::local_agent_run::ConfirmWriteBack {
    use statecraft_sync_core::handoff_copy::WriteBackDecision;
    use statecraft_sync_core::local_agent_run::{write_back_dialog_body, WriteBackReview};
    Arc::new(move |review: WriteBackReview| {
        let app = app.clone();
        Box::pin(async move {
            let body = write_back_dialog_body(&review);
            let plan = review.plan;
            if !ask_native(&app, "Write the agent's changes to your folder?", body, "Write changes", "Decline").await {
                return WriteBackDecision::Decline;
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
            WriteBackDecision::Approve { overwrite_conflicts }
        }) as std::pin::Pin<Box<dyn std::future::Future<Output = WriteBackDecision> + Send>>
    })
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
// These commands surface the per-workspace engine's in-memory state plus
// the per-machine registry so the tray's "Design systems on this
// machine" panel can render live build status and offer in-app
// remediations for failed builds. Engine state-change emits land via the
// `live-sources-changed` Tauri event (see `sync_daemon::coalesced_emitter`);
// `update_live_source` and `unregister_live_source` also emit
// synchronously after their registry writes so the UI doesn't
// wait on a daemon poll to refresh.

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveDsRow {
    pub design_system_id: String,
    pub workspace_id: String,
    pub workspace_slug: String,
    pub workspace_name: String,
    pub slug: String,
    pub display_name: String,
    /// Categorises the row from this machine's point of view, so the UI
    /// can decide which controls to mount:
    ///   - `"liveOnThisMachine"` — `kind: live` and this machine has a
    ///     registry entry. Full build controls + install editor + the
    ///     "Unregister on this machine" affordance apply.
    ///   - `"liveBuiltElsewhere"` — `kind: live` and this machine has no
    ///     registry entry. The bundle is published by CI or another
    ///     machine; render read-only metadata + an "Add to this machine…"
    ///     affordance.
    ///   - `"external"` — `kind: npm | css | host | none`. Render read-only
    ///     metadata only.
    pub category: String,
    /// Parsed `source.kind` from the YAML (`"live" | "npm" | "css" | "none"
    /// | "host" | "unknown"`). Drives the external badge's sub-label.
    pub source_kind: String,
    /// `"react"` or `"vue"`, read from the manifest. Defaults to
    /// `"react"` when the manifest cannot be read. `None`
    /// for rows in `liveBuiltElsewhere` or `external` (not registered on this
    /// machine).
    pub framework: Option<String>,
    /// Absolute repo root recorded in the per-machine registry. `None`
    /// for rows not registered on this machine.
    pub repo_root: Option<String>,
    /// Whether `repo_root` currently exists. False when the engineer has
    /// moved or deleted the working tree; the UI flags this with a
    /// "Locate…" affordance. `None` when there is no `repo_root`.
    pub repo_root_exists: Option<bool>,
    pub entry: Option<String>,
    pub frame_component: Option<String>,
    /// Install config from the manifest. `None` for non-local rows.
    pub install: Option<LiveInstallSnapshot>,
    pub status: Option<DesignSystemStatus>,
    pub published_bundle: Option<PublishedBundle>,
    pub foreign_publish_observed_at: Option<f64>,
    pub build_phase: Option<BuildPhaseInfo>,
    /// This computer's own last build, with a failure's title, detail and
    /// suggestion. `None` until the daemon has built it in this session.
    pub last_build: Option<LastBuild>,
    /// `<workspace>/_design-systems/<slug>.yaml` — what the editor reads
    /// to render the canvas.
    pub yaml_path: String,
    /// `<workspace>/_design-systems/_status.md` — workspace-wide,
    /// canonical agent feedback file.
    pub status_md_path: String,
    /// Absolute path to the design system's `statecraft.yaml`, from the
    /// per-machine registry. `None` for rows with no local registration.
    pub manifest_path: Option<String>,
    /// Registration time in epoch ms, from the registry. `None` when the row
    /// isn't local or the registry has no time for it.
    pub created_at: Option<f64>,
    /// Engine's last-observed Backend `updatedAt`. Useful for ordering and
    /// debug.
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

/// Walk every running workspace engine and return one row per design
/// system in the workspace, matching the web UI's `listForWorkspace`
/// query rather than filtering down to "what this daemon publishes".
/// Built-in template rows are skipped (they're seeded by the editor and
/// don't belong in a "your workspace" listing). Every remaining row is
/// categorised into one of three buckets so the panel can render the
/// right controls:
///
///   - `liveOnThisMachine` — `kind: live` with a matching per-machine
///     registry entry. Full build + unregister UI.
///   - `liveBuiltElsewhere` — `kind: live` with no local registry entry.
///     Could be CI-published (`publisherKind: 'ci'` on the published
///     bundle) or another machine's daemon. Read-only summary plus an
///     "Add to this machine…" affordance to take over local publishing.
///   - `external` — `kind: npm | css | host | none`. Read-only summary.
///
/// The result is sorted by `(workspace_slug, slug)` so the panel's row
/// order is stable across re-fetches.
#[tauri::command]
pub async fn list_live_design_systems() -> Result<Vec<LiveDsRow>, String> {
    // Folder sync runs in another process, which publishes each workspace's
    // design-system rows to live-status.json.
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
            // Built-in templates (the editor's seeded examples) belong to
            // the editor's seedBuiltins flow, not the per-workspace
            // listing. Hide them from the tray.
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
                        // liveOnThisMachine: the registry names the manifest;
                        // load it for the framework, entry, frame, and
                        // install/build config shown in the panel. A
                        // missing/invalid manifest degrades to defaults rather
                        // than failing the list.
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
                                        // The wire type carries a path because
                                        // that is what the tray shows. An
                                        // inline `source:` alias has none, so
                                        // say so rather than inventing one.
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

/// Remove the `(workspace_id, slug)` registration on this machine.
/// Doesn't touch the Backend row — collaborators keep rendering the last
/// good bundle. Mirrors the CLI's `live rm` verb. Emits
/// `live-sources-changed` so the panel refreshes immediately.
#[tauri::command]
pub async fn unregister_live_source(
    app: AppHandle,
    workspace_id: String,
    slug: String,
) -> Result<LocalUnregisterResult, String> {
    let outcome =
        core_manage::unregister_live(&workspace_id, &slug).map_err(|e| format!("{e:#}"))?;
    // Stop its dev server. A server that does not stop is logged and does not
    // fail the removal.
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

/// Manually nudge a rebuild for a registered `kind: live` slug. Bumps
/// the mtime of the registered statecraft.yaml so the daemon's watcher fires a
/// build within ~150ms. Returns the touched entry path so the UI can
/// echo it in a toast. Errors surface to the UI as plain strings.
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

    /// A page loaded while a command runs asks for it by folder, so it shows
    /// Running and Cancel in place of Run.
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
        // Another folder is not held up.
        runs.begin("c", Path::new("/other"), "npm install").unwrap();
        // Once the first finishes, the folder is free again.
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
        // A running command is never removed.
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
        // The run reads as running until its process group has gone.
        assert_eq!(runs.get("a").map(|r| r.state), Some("running"));
        runs.finish("a", "cancelled", None);
        assert_eq!(runs.get("a").map(|r| r.state), Some("cancelled"));
        // A finished or unknown run has nothing to stop.
        assert!(!runs.request_cancel("a"));
        assert!(!runs.request_cancel("missing"));
        // The folder is free for the command again.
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

/// Reveal a path in Finder. Wraps `open_folder` so the panel's "Reveal
/// status.md" / "Reveal yaml" / "Reveal manifest" buttons can stay typed
/// without each duplicating the opener boilerplate.
#[tauri::command]
pub fn reveal_in_finder(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| format!("{e:#}"))
}

/// Open an external URL in the user's default browser. Used by
/// remediation buttons that link to docs (pnpm install instructions,
/// `.npmrc` reference, etc.) and, since the editor-side
/// `externalLinkGuard`, by every `target="_blank"` link the editor
/// renders. Distinct from `reveal_in_finder`: the opener plugin treats
/// `open_path` and `open_url` as separate concerns (the latter handles
/// `https://` reliably across platforms).
///
/// The scheme is checked because the guard feeds this hrefs taken from
/// page content, some of which originate outside our control (a
/// component's `docsUrl` comes from design-system YAML that an import
/// agent may have authored). Without the check a crafted `file://` or
/// app-launching scheme would reach the OS opener. `reveal_in_finder` /
/// `open_folder` remain the only paths that open local paths.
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

/// Restart the tray app. Used by the failure-loop UX after the user has
/// installed Node / enabled Corepack externally: a fresh process re-runs
/// `macos_env::ensure_path_for_tooling` and picks up the new toolchain.
#[tauri::command]
pub fn restart_tray(app: AppHandle) {
    app.restart();
}

#[tauri::command]
pub async fn uninstall_cli(app: AppHandle) -> Result<CliInstallStatus, String> {
    let target = CLI_INSTALL_PATH;
    // Only remove if it's our symlink. Never delete a regular file or
    // someone else's link.
    let Ok(link) = std::fs::read_link(target) else {
        return cli_install_status(app);
    };
    let Some(source) = resolve_cli_source(&app) else {
        return cli_install_status(app);
    };
    if link != source {
        return Err(format!(
            "Refusing to remove — {target} points somewhere else: {}",
            link.display()
        ));
    }

    let shell = format!("rm -f '{target}'");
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
    cli_install_status(app)
}
