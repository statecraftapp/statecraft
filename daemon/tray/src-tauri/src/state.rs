//! Application state for the desktop app: auth, browser handoffs, import
//! roots, and what it started. On this Mac that is the local stack, whose
//! `statecraft sync --local` child runs folder sync. On a team server it is a
//! `statecraft sync` process of its own (`TeamSync`). Either way
//! `sync_process` is this app's view of folder sync.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use tokio::sync::Mutex;

use statecraft_sync_core::auth::{self, StoredAuth};
use statecraft_sync_core::backend_client::BackendHttpClient;

pub use statecraft_sync_core::sync_daemon::StatusSnapshot;

/// Lifetime of an in-memory pending browser-handoff entry. Matches the
/// server-side ticket TTL; once this elapses, any deep-link callback with
/// the matching `state` is treated as a timed-out handoff and rejected.
const PENDING_HANDOFF_TTL: Duration = Duration::from_secs(180);

/// Desktop-auth handoff in flight: the tray has opened the browser and is
/// waiting for a `statecraft://auth-callback?ticket=…&state=…` deep link.
/// `state` pairs the incoming URL to this record (CSRF-style); the
/// `code_verifier` proves possession to the Backend `consumeTicket` mutation.
#[derive(Clone)]
struct PendingHandoff {
    state: String,
    code_verifier: String,
    created_at: Instant,
}

#[derive(Default)]
pub struct AppState {
    inner: Mutex<Inner>,
    /// The local stack this app started (database, worker, editor). Held
    /// behind its own lock so a slow first start (the backend download) never
    /// blocks the sync engine's state.
    local: Mutex<LocalSlot>,
    /// Folder sync against a team server, when this Mac uses one.
    team_sync: Mutex<Option<TeamSync>>,
    /// Active or finished in-app coding-agent runs started from `/start`.
    agent_runs: Mutex<
        HashMap<String, Arc<statecraft_sync_core::local_agent_run::RunningAgentHandle>>,
    >,
    /// Current state of the manual tray "Check for updates…" flow.
    update_status: Mutex<crate::updater::UpdateStatus>,
    /// Set right before `update.install()` so `RunEvent::ExitRequested` lets
    /// the installer exit cleanly without re-entering `prevent_exit()`.
    update_installing: std::sync::atomic::AtomicBool,
}

/// Where this Mac's Statecraft runs. Read from the `deployment` key of
/// `settings.json`, which the CLI shares, so `statecraft login --server` and
/// the app's own choice are the same setting.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    /// No deployment saved: first launch. The splash asks.
    Unchosen,
    /// The one-machine stack.
    ThisMac,
    /// A team server, by its saved URLs.
    TeamServer,
}

pub fn mode() -> Mode {
    match statecraft_sync_core::deployment::load_override() {
        None => Mode::Unchosen,
        Some(o) if o.local => Mode::ThisMac,
        Some(_) => Mode::TeamServer,
    }
}

/// `settings.json` key holding the sync folder this Mac used before it joined
/// a team server, so switching back restores it. A team server syncs into a
/// folder of its own: two deployments in one folder would put two workspaces
/// with the same slug in the same directory.
const LOCAL_SYNC_FOLDER_KEY: &str = "localSyncFolder";

/// The sync folder for a team server: `~/Statecraft-editor.example.com`.
fn team_sync_folder(site_url: &str) -> Result<PathBuf> {
    let host = statecraft_sync_core::deployment::display_host(site_url).replace(':', "-");
    let home = directories::BaseDirs::new()
        .context("no home directory")?
        .home_dir()
        .to_path_buf();
    Ok(home.join(format!("Statecraft-{host}")))
}

/// The session in `store`, if it belongs to the deployment at `backend_url`. A
/// session for another deployment (left from before a switch) is not one.
fn session_for(store: auth::Store, backend_url: &str) -> Option<StoredAuth> {
    let stored = auth::load_from(store).ok().flatten()?;
    let same = stored.deployment_url.trim_end_matches('/') == backend_url.trim_end_matches('/');
    same.then_some(stored)
}

/// The app's `statecraft sync` child on a team server, and how to stop it.
struct TeamSync {
    stop: tokio::sync::oneshot::Sender<()>,
    task: tokio::task::JoinHandle<()>,
}

#[derive(Default)]
struct LocalSlot {
    child: Option<tokio::process::Child>,
    ready: Option<statecraft_sync_core::local_stack::Ready>,
}

/// Deep-link payload from
/// `statecraft://import-components?server=…&workspace=…&task=…&repo=…&branch=…&designSystem=…`,
/// consumed by the desktop companion UI to open the local coding-agent import
/// picker against a team server.
///
/// Any web page can open this link, so every field is checked and anything
/// that fails is dropped. The link carries no free text: nothing in it reaches
/// the agent's prompt except a checked repository address and branch.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingImportRequest {
    pub server: Option<String>,
    pub workspace_ref: Option<String>,
    /// `journey_import` for `task=journey`; otherwise `design_system_import`.
    /// Matches `LocalAgentTaskKind`'s JSON names.
    pub task: &'static str,
    /// An https repository address the import can clone.
    pub repo: Option<String>,
    pub branch: Option<String>,
    /// The design system a journey import builds on, as a Backend id.
    pub design_system: Option<String>,
}

impl PendingImportRequest {
    /// Read and check the link's query.
    pub fn from_url(url: &url::Url) -> Self {
        let mut out = PendingImportRequest { task: "design_system_import", ..Default::default() };
        for (k, v) in url.query_pairs() {
            let value = v.trim();
            match k.as_ref() {
                "server" => out.server = server_origin(value),
                "workspace" => {
                    if !value.is_empty()
                        && value.len() <= 128
                        && value.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                    {
                        out.workspace_ref = Some(value.to_string());
                    }
                }
                "task" => {
                    if value == "journey" {
                        out.task = "journey_import";
                    }
                }
                "repo" => {
                    if value.len() <= 500
                        && statecraft_sync_core::local_agent_run::is_fetchable_repo_url(value)
                    {
                        out.repo = Some(value.to_string());
                    }
                }
                "branch" => {
                    if is_safe_branch(value) {
                        out.branch = Some(value.to_string());
                    }
                }
                "designSystem" => {
                    if !value.is_empty()
                        && value.len() <= 64
                        && value.chars().all(|c| c.is_ascii_alphanumeric())
                    {
                        out.design_system = Some(value.to_string());
                    }
                }
                _ => {}
            }
        }
        // A branch means nothing without a repository.
        if out.repo.is_none() {
            out.branch = None;
        }
        // Only a journey import builds on an existing design system.
        if out.task != "journey_import" {
            out.design_system = None;
        }
        out
    }
}

/// `scheme://host[:port]` of an http or https address.
fn server_origin(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?;
    Some(match parsed.port() {
        Some(p) => format!("{}://{host}:{p}", parsed.scheme()),
        None => format!("{}://{host}", parsed.scheme()),
    })
}

/// 1 to 200 characters of letters, digits, `.`, `_`, `/` and `-`, with no
/// `..` and no leading `-` or `/`, so it cannot read as a git option or path.
fn is_safe_branch(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 200
        && !raw.contains("..")
        && !raw.starts_with(['-', '/'])
        && raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '-'))
}

#[cfg(test)]
mod import_request_tests {
    use super::PendingImportRequest;

    fn parse(query: &str) -> PendingImportRequest {
        let url = url::Url::parse(&format!("statecraft://import-components?{query}")).unwrap();
        PendingImportRequest::from_url(&url)
    }

    #[test]
    fn reads_a_full_request() {
        let r = parse(
            "server=https%3A%2F%2Fteam.example.com%2Fw%2Fx&workspace=acme&task=journey&repo=https%3A%2F%2Fgithub.com%2Facme%2Fapp&branch=release%2F2.0",
        );
        assert_eq!(r.server.as_deref(), Some("https://team.example.com"));
        assert_eq!(r.workspace_ref.as_deref(), Some("acme"));
        assert_eq!(r.task, "journey_import");
        assert_eq!(r.repo.as_deref(), Some("https://github.com/acme/app"));
        assert_eq!(r.branch.as_deref(), Some("release/2.0"));
    }

    #[test]
    fn keeps_a_design_system_only_for_a_journey_import() {
        assert_eq!(
            parse("task=journey&designSystem=k57abc123").design_system.as_deref(),
            Some("k57abc123")
        );
        assert_eq!(parse("designSystem=k57abc123").design_system, None);
        assert_eq!(parse("task=journey&designSystem=k57%22%3B").design_system, None);
    }

    #[test]
    fn anything_but_journey_is_a_design_system_import() {
        assert_eq!(parse("task=handoff_code").task, "design_system_import");
        assert_eq!(parse("").task, "design_system_import");
    }

    #[test]
    fn keeps_http_and_ssh_repositories_in_local_mode() {
        // The desktop app runs in Local mode, where core's git address rules
        // accept http and SSH as well as https.
        for repo in ["http://github.com/acme/ui", "ssh://git@github.com/acme/ui.git"] {
            let q = format!("repo={}", urlencode(repo));
            assert_eq!(parse(&q).repo.as_deref(), Some(repo), "{repo}");
        }
    }

    #[test]
    fn drops_unsafe_repositories() {
        for repo in [
            "https://github.com/acme",
            "https://github.com/acme/../../etc",
            "https://user@github.com/acme/ui",
            "https://github.com/acme/ui?x=1",
            "file:///etc/passwd",
        ] {
            let q = format!("repo={}", urlencode(repo));
            assert_eq!(parse(&q).repo, None, "{repo}");
        }
    }

    #[test]
    fn drops_unsafe_branches_and_branches_without_a_repository() {
        let repo = urlencode("https://github.com/acme/ui");
        for branch in ["", "-upload-pack=x", "a..b", "/abs", "has space", "semi;colon", &"x".repeat(201)] {
            let q = format!("repo={repo}&branch={}", urlencode(branch));
            assert_eq!(parse(&q).branch, None, "{branch}");
        }
        assert_eq!(parse("branch=main").branch, None);
        assert_eq!(parse(&format!("repo={repo}&branch=main")).branch.as_deref(), Some("main"));
    }

    #[test]
    fn drops_unsafe_servers_and_workspaces() {
        assert_eq!(parse("server=javascript%3Aalert(1)").server, None);
        assert_eq!(parse("workspace=a%2Fb").workspace_ref, None);
    }

    fn urlencode(raw: &str) -> String {
        url::form_urlencoded::byte_serialize(raw.as_bytes()).collect()
    }
}

#[derive(Default)]
struct Inner {
    /// The session this app's own Backend calls use (importer commands,
    /// `list_workspaces`). The sync daemon keeps its own copy, set alongside.
    auth: Option<StoredAuth>,
    /// Single in-flight browser-handoff. Clicking an OAuth / "Create
    /// account" / "Forgot password" button overwrites any previous
    /// pending handoff; the deep-link handler's `state` check then
    /// silently drops the stale callback.
    pending_handoff: Option<PendingHandoff>,
    /// Active loopback browser-auth listener task (`begin_browser_auth`),
    /// tagged with a monotonic generation id so a finishing task never clears
    /// a newer replacement.
    browser_auth_abort: Option<(u64, tokio::task::AbortHandle)>,
    next_browser_auth_id: u64,
    /// Canonical paths the user has picked via the daemon-owned folder-import
    /// picker (`pick_import_folder`, issue #223). `start_folder_import_serve`
    /// serves only a root in this set, so the "which folder gets served" trust
    /// decision lives in the daemon + a native OS dialog, never in editor JS.
    /// Grows for the app's lifetime; entries are cheap (a few `PathBuf`s).
    authorized_import_roots: Vec<PathBuf>,
    /// Remembers which local folder each folder-import run is serving, keyed by
    /// runId (issue #223). A DS-import run publishes in a separate, later worker
    /// step (`processPublishRun`) that needs the tree again after the analyze
    /// socket closed; `resume_folder_import_serve` looks the path up here so the
    /// user doesn't have to re-pick. In-memory only: the path never leaves the
    /// machine, and a restart just falls back to a re-pick prompt.
    folder_import_paths: HashMap<String, PathBuf>,
    /// An editor page a `statecraft://open` link asked for before the editor
    /// had loaded (a cold start). `load_editor` takes it, so the splash hands
    /// off to that page instead of the home page.
    pending_open_path: Option<String>,
    /// A `statecraft://import-components` request from the browser editor on a
    /// team server.
    pending_import_request: Option<PendingImportRequest>,
}

impl AppState {
    /// What the tray UI shows about folder sync, read from the sync process.
    pub async fn snapshot(&self) -> StatusSnapshot {
        let signed_in = self.inner.lock().await.auth.is_some();
        crate::sync_process::snapshot(signed_in)
    }

    pub async fn set_auth(&self, auth: Option<StoredAuth>) {
        self.inner.lock().await.auth = auth;
    }

    /// The configured sync folder.
    pub fn folder(&self) -> Option<PathBuf> {
        statecraft_sync_core::settings::load_sync_folder()
    }

    /// Ask the sync process to sync now, adopting any folder change.
    pub fn sync_now(&self) -> Result<(), String> {
        crate::sync_process::sync_now()
    }

    /// Record a pending browser-handoff. Overwrites any previous entry:
    /// clicking "Continue with Google" after "Continue with GitHub" means
    /// the user changed their mind, so the earlier handoff's verifier is
    /// dropped on the floor.
    pub async fn set_pending_handoff(&self, state: String, code_verifier: String) {
        self.inner.lock().await.pending_handoff = Some(PendingHandoff {
            state,
            code_verifier,
            created_at: Instant::now(),
        });
    }

    /// Consume the pending handoff matching `state` and return its
    /// `code_verifier`. Returns `None` if no handoff is pending, if the
    /// `state` doesn't match (stale or unsolicited deep link), or if the
    /// entry is older than [`PENDING_HANDOFF_TTL`].
    pub async fn take_pending_handoff(&self, state: &str) -> Option<String> {
        let mut g = self.inner.lock().await;
        let entry = g.pending_handoff.as_ref()?;
        if entry.state != state {
            return None;
        }
        if entry.created_at.elapsed() > PENDING_HANDOFF_TTL {
            g.pending_handoff = None;
            return None;
        }
        let verifier = entry.code_verifier.clone();
        g.pending_handoff = None;
        Some(verifier)
    }

    pub async fn next_browser_auth_generation(&self) -> u64 {
        let mut g = self.inner.lock().await;
        if let Some((_, prev)) = g.browser_auth_abort.take() {
            prev.abort();
        }
        g.next_browser_auth_id = g.next_browser_auth_id.wrapping_add(1);
        g.next_browser_auth_id
    }

    pub async fn set_browser_auth_abort(&self, id: u64, handle: tokio::task::AbortHandle) {
        let mut g = self.inner.lock().await;
        if g.next_browser_auth_id == id {
            g.browser_auth_abort = Some((id, handle));
        } else {
            handle.abort();
        }
    }

    pub async fn clear_browser_auth_abort(&self, id: u64) {
        let mut g = self.inner.lock().await;
        if g.browser_auth_abort.as_ref().is_some_and(|(cur, _)| *cur == id) {
            g.browser_auth_abort = None;
        }
    }

    pub async fn cancel_browser_auth(&self) {
        let mut g = self.inner.lock().await;
        if let Some((_, prev)) = g.browser_auth_abort.take() {
            prev.abort();
        }
    }

    pub async fn has_pending_browser_auth(&self) -> bool {
        self.inner.lock().await.browser_auth_abort.is_some()
    }

    /// Consume the pending handoff's `code_verifier` without matching a
    /// `state`. Used by the local daemon-provisioning flow (issue #221),
    /// where the tray both generates and redeems the handoff in-process.
    /// There is no browser round-trip echoing `state` back, so there is
    /// nothing to match against. Single-slot; returns `None` when nothing is
    /// pending
    /// or the entry has expired past [`PENDING_HANDOFF_TTL`].
    pub async fn take_pending_handoff_any(&self) -> Option<String> {
        let mut g = self.inner.lock().await;
        let entry = g.pending_handoff.as_ref()?;
        if entry.created_at.elapsed() > PENDING_HANDOFF_TTL {
            g.pending_handoff = None;
            return None;
        }
        let verifier = entry.code_verifier.clone();
        g.pending_handoff = None;
        Some(verifier)
    }

    /// Record a folder the user picked via the daemon-owned import picker
    /// (`pick_import_folder`). `start_folder_import_serve` will only serve a
    /// root that appears here, so a compromised or hostile editor origin can't
    /// hand the daemon an arbitrary path (`/`, `$HOME`) it never chose. Store
    /// the canonical path so the membership check is stable across `.`/symlink
    /// spellings.
    pub async fn record_import_root(&self, path: PathBuf) {
        let mut g = self.inner.lock().await;
        if !g.authorized_import_roots.contains(&path) {
            g.authorized_import_roots.push(path);
        }
    }

    /// True if `path` (already canonicalized by the caller) was recorded by
    /// `record_import_root` this session.
    pub async fn is_authorized_import_root(&self, path: &std::path::Path) -> bool {
        self.inner
            .lock()
            .await
            .authorized_import_roots
            .iter()
            .any(|p| p == path)
    }

    /// Remember the folder a given folder-import run is serving, so a later
    /// `resume_folder_import_serve` (DS publish step, issue #223) can re-serve
    /// without a re-pick. `path` is the canonical, already-authorized root.
    pub async fn record_folder_import_path(&self, run_id: String, path: PathBuf) {
        self.inner.lock().await.folder_import_paths.insert(run_id, path);
    }

    /// Remember an editor path for the splash to open. See `pending_open_path`.
    pub async fn set_pending_open_path(&self, path: String) {
        self.inner.lock().await.pending_open_path = Some(path);
    }

    pub async fn set_pending_import_request(&self, req: PendingImportRequest) {
        self.inner.lock().await.pending_import_request = Some(req);
    }

    pub async fn take_pending_import_request(&self) -> Option<PendingImportRequest> {
        self.inner.lock().await.pending_import_request.take()
    }

    pub async fn take_pending_open_path(&self) -> Option<String> {
        self.inner.lock().await.pending_open_path.take()
    }

    /// The folder remembered for `run_id`, or `None` if this session never
    /// served it (e.g. the app was restarted). The caller then prompts a
    /// re-pick.
    pub async fn folder_import_path(&self, run_id: &str) -> Option<PathBuf> {
        self.inner.lock().await.folder_import_paths.get(run_id).cloned()
    }

    /// Build a Backend client seeded with the currently stored auth. Returns
    /// `None` when the user isn't signed in. The importer commands call
    /// this rather than reaching into the engine pool, because the importer
    /// doesn't need (or want) to re-use the same client instance. Signatures
    /// are cheap to rebuild and Arc-shared state lives inside the client via
    /// its internal Mutex-wrapped token.
    pub async fn build_client(&self) -> Option<BackendHttpClient> {
        let g = self.inner.lock().await;
        let auth = g.auth.as_ref()?;
        Some(
            BackendHttpClient::new(auth.deployment_url.clone())
                .with_token(&auth.token)
                .with_refresh_token(auth.refresh_token.clone())
                .with_persist_callback(auth::persist_refresh_callback())
                .with_load_callback(auth::load_callback()),
        )
    }
}

impl AppState {
    /// Start the local stack if it is not running, sign in as its user, and
    /// return the editor URL. Idempotent and serialised: the splash's
    /// `load_editor` and the startup bootstrap both call it, and a second
    /// caller waits for the first. A stack started elsewhere (`statecraft
    /// local start`) is adopted rather than duplicated.
    pub async fn ensure_local_stack(&self) -> Result<String> {
        use statecraft_sync_core::local_stack;
        let mut slot = self.local.lock().await;
        let alive = match slot.child.as_mut() {
            Some(child) => child.try_wait().ok().flatten().is_none(),
            None => false,
        };
        if let (true, Some(ready)) = (alive, slot.ready.as_ref()) {
            if let Some(url) = ready.editor_url.clone() {
                return Ok(url);
            }
        }
        if let Some((_, ready)) = local_stack::running() {
            if !alive {
                // Running, but not ours (started from the CLI). Use it.
                let auth = local_stack::adopt(&ready).await?;
                self.set_auth(Some(auth)).await;
                slot.ready = Some(ready.clone());
                return ready.editor_url.context("local stack has no editor");
            }
        }
        let log = local_stack::launcher_log()?;
        let (child, ready) =
            local_stack::start(
                // The stack runs folder sync as its `sync` child.
                &local_stack::StartOptions { sync: true, ..Default::default() },
                std::process::Stdio::from(log),
            )
            .await?;
        let auth = local_stack::adopt(&ready).await?;
        self.set_auth(Some(auth)).await;
        let url = ready.editor_url.clone().context("local stack has no editor")?;
        slot.child = Some(child);
        slot.ready = Some(ready);
        Ok(url)
    }

    /// Stop the local stack if this app started it. Called on quit and when
    /// joining a team server.
    pub async fn stop_local_stack(&self, grace: Duration) {
        let mut slot = self.local.lock().await;
        if let Some(mut child) = slot.child.take() {
            tracing::info!("stopping the local stack");
            statecraft_sync_core::local_stack::terminate(&child);
            let _ = tokio::time::timeout(grace, child.wait()).await;
        }
        slot.ready = None;
    }

    /// Start folder sync against the team server, if this Mac uses one, the
    /// app is signed in, and it is not already running. The CLI half of the
    /// session (`cli-auth.json`) is minted from the app's here, so the child
    /// never borrows the app's refresh token.
    pub async fn start_team_sync(&self) {
        let Some(server) = statecraft_sync_core::deployment::team_server() else {
            return;
        };
        if self.inner.lock().await.auth.is_none() {
            return;
        }
        let mut slot = self.team_sync.lock().await;
        if slot.as_ref().is_some_and(|t| !t.task.is_finished()) {
            return;
        }
        if session_for(auth::Store::Cli, &server.backend_url).is_none() {
            if let Err(err) = auth::provision_from(auth::Store::Tray, auth::Store::Cli).await {
                // `statecraft sync` tries the same on start, so this is not fatal.
                tracing::warn!("could not mint a session for folder sync: {err:#}");
            }
        }
        let (stop, stop_rx) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(supervise_team_sync(stop_rx));
        *slot = Some(TeamSync { stop, task });
    }

    /// Stop the team server's folder sync, waiting for it to exit.
    pub async fn stop_team_sync(&self) {
        let Some(team) = self.team_sync.lock().await.take() else {
            return;
        };
        let _ = team.stop.send(());
        let _ = team.task.await;
    }

    pub async fn update_status(&self) -> crate::updater::UpdateStatus {
        self.update_status.lock().await.clone()
    }

    pub async fn set_update_status(&self, status: crate::updater::UpdateStatus) {
        *self.update_status.lock().await = status;
    }

    pub fn is_update_installing(&self) -> bool {
        self.update_installing
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    #[cfg_attr(feature = "dev", allow(dead_code))]
    pub fn set_update_installing(&self, installing: bool) {
        self.update_installing
            .store(installing, std::sync::atomic::Ordering::SeqCst);
    }

    #[cfg_attr(feature = "dev", allow(dead_code))]
    pub async fn has_active_agent_runs(&self) -> bool {
        let runs = self.agent_runs.lock().await;
        runs.values().any(|handle| {
            handle.snapshot().state
                == statecraft_sync_core::local_agent_run::LocalAgentRunState::Running
        })
    }

    /// Point this Mac at the team server whose editor is at `address`. Stops
    /// the local stack, signs this Mac out of it, and gives the server its own
    /// sync folder. Signing in to the server is the next step.
    pub async fn join_team_server(&self, address: &str) -> Result<()> {
        use statecraft_sync_core::{deployment, local_stack, settings};
        let found = deployment::discover(address).await?;
        let was = mode();

        self.cancel_browser_auth().await;
        self.stop_team_sync().await;
        if was != Mode::TeamServer {
            self.stop_local_stack(Duration::from_secs(10)).await;
            // A stack started from the CLI (`statecraft local start`) holds
            // the sync lock too, through its sync child.
            if let Err(err) = local_stack::stop() {
                tracing::warn!("could not stop the local stack: {err:#}");
            }
            if settings::load_key(LOCAL_SYNC_FOLDER_KEY).is_none() {
                if let Some(folder) = settings::load_sync_folder() {
                    settings::set_key(
                        LOCAL_SYNC_FOLDER_KEY,
                        Some(serde_json::Value::String(folder.display().to_string())),
                    )?;
                }
            }
        }
        // Both sessions belong to the deployment being left.
        self.set_auth(None).await;
        auth::clear()?;
        deployment::save_override(&found)?;
        let folder = team_sync_folder(&found.site_url)?;
        std::fs::create_dir_all(&folder)
            .with_context(|| format!("creating {}", folder.display()))?;
        settings::save_sync_folder(&folder)?;
        tracing::info!(
            "joined the team server at {}; syncing into {}",
            found.site_url,
            folder.display()
        );
        Ok(())
    }

    /// Stop using a team server and go back to the local stack. The splash
    /// then starts the stack with `load_editor`. The server's sync folder is
    /// left where it is.
    pub async fn use_this_mac(&self) -> Result<()> {
        use statecraft_sync_core::{deployment, settings};
        if mode() != Mode::TeamServer {
            return Ok(());
        }
        self.cancel_browser_auth().await;
        self.stop_team_sync().await;
        self.set_auth(None).await;
        auth::clear()?;
        deployment::clear_override()?;
        match settings::load_key(LOCAL_SYNC_FOLDER_KEY).and_then(|v| v.as_str().map(PathBuf::from)) {
            Some(folder) => settings::save_sync_folder(&folder)?,
            // Never had one: `statecraft sync --local` picks `~/Statecraft`.
            None => settings::clear_sync_folder()?,
        }
        settings::set_key(LOCAL_SYNC_FOLDER_KEY, None)?;
        tracing::info!("left the team server; using Statecraft on this Mac");
        Ok(())
    }
}

/// Keep `statecraft sync --exit-with-parent` running until told to stop:
/// restart it with backoff when it exits, and SIGTERM it on stop. The binary
/// is the one the local stack would use, so the app and its sync agree on
/// version and build variant.
async fn supervise_team_sync(mut stop: tokio::sync::oneshot::Receiver<()>) {
    use statecraft_sync_core::local_stack;
    const MAX_BACKOFF: Duration = Duration::from_secs(60);
    let mut backoff = Duration::from_secs(1);
    loop {
        let started = Instant::now();
        match spawn_team_sync() {
            Ok(mut child) => {
                tracing::info!("team server sync started (pid {:?})", child.id());
                tokio::select! {
                    status = child.wait() => {
                        tracing::warn!("team server sync exited ({status:?}); restarting in {backoff:?}");
                    }
                    _ = &mut stop => {
                        tracing::info!("stopping team server sync");
                        local_stack::terminate(&child);
                        if tokio::time::timeout(Duration::from_secs(10), child.wait()).await.is_err() {
                            let _ = child.kill().await;
                        }
                        return;
                    }
                }
            }
            Err(err) => tracing::warn!("could not start team server sync: {err:#}"),
        }
        if started.elapsed() > MAX_BACKOFF {
            backoff = Duration::from_secs(1);
        }
        tokio::select! {
            _ = tokio::time::sleep(backoff) => {}
            _ = &mut stop => return,
        }
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }
}

fn spawn_team_sync() -> Result<tokio::process::Child> {
    let bin = statecraft_sync_core::local_stack::statecraft_bin()
        .context("could not find the statecraft binary")?;
    let dir = auth::state_dir()?.join("logs");
    std::fs::create_dir_all(&dir)?;
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("sync.log"))?;
    let child = tokio::process::Command::new(bin)
        .args(["sync", "--exit-with-parent"])
        .stdin(std::process::Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log)
        .kill_on_drop(true)
        .spawn()
        .context("starting statecraft sync")?;
    Ok(child)
}

pub async fn bootstrap(app: &tauri::AppHandle) -> Result<()> {
    use tauri::Manager;
    let state = app.state::<Arc<AppState>>().inner().clone();

    match mode() {
        // First launch: the splash asks where Statecraft runs.
        Mode::Unchosen => {
            tracing::info!("no deployment chosen yet");
            return Ok(());
        }
        Mode::TeamServer => return bootstrap_team_server(&state).await,
        Mode::ThisMac => {}
    }

    // Statecraft runs on this machine: start the local stack first, so the
    // session read below is the local user's.
    if let Err(err) = state.ensure_local_stack().await {
        tracing::warn!("local stack did not start: {err:#}");
    }

    // The mirror image of the CLI's bootstrap: if this machine has only ever
    // been signed in via `statecraft login`, borrow that session once so the
    // app's own Backend calls work. Best-effort.
    let stored = match auth::load()? {
        Some(auth) => Some(auth),
        None => match auth::provision_from(auth::Store::Cli, auth::Store::Tray).await {
            Ok(provisioned) => provisioned,
            Err(err) => {
                tracing::debug!("could not provision a tray session from the CLI: {err:#}");
                None
            }
        },
    };
    if let Some(auth) = stored {
        state.set_auth(Some(auth)).await;
    }
    Ok(())
}

/// On a team server: take the app's session (or mint one from a CLI that ran
/// `statecraft login --server`), and start folder sync if there is one.
async fn bootstrap_team_server(state: &Arc<AppState>) -> Result<()> {
    let Some(server) = statecraft_sync_core::deployment::team_server() else {
        return Ok(());
    };
    tracing::info!("using the team server at {}", server.site_url);
    let mut stored = session_for(auth::Store::Tray, &server.backend_url);
    if stored.is_none() && session_for(auth::Store::Cli, &server.backend_url).is_some() {
        stored = match auth::provision_from(auth::Store::Cli, auth::Store::Tray).await {
            Ok(provisioned) => provisioned,
            Err(err) => {
                tracing::debug!("could not provision a tray session from the CLI: {err:#}");
                None
            }
        };
    }
    if stored.is_some() {
        state.set_auth(stored).await;
        state.start_team_sync().await;
    }
    Ok(())
}

pub fn save_folder(folder: &std::path::Path) -> Result<()> {
    statecraft_sync_core::settings::choose_sync_folder(folder)
}

impl AppState {
    pub async fn insert_agent_run(
        &self,
        run_id: String,
        handle: Arc<statecraft_sync_core::local_agent_run::RunningAgentHandle>,
    ) {
        self.agent_runs.lock().await.insert(run_id, handle);
    }

    pub async fn get_agent_run_snapshot(
        &self,
        run_id: &str,
    ) -> Option<statecraft_sync_core::local_agent_run::LocalAgentRunSnapshot> {
        self.agent_runs
            .lock()
            .await
            .get(run_id)
            .map(|h| h.snapshot())
    }

    pub async fn cancel_agent_run(
        &self,
        run_id: &str,
    ) -> Option<statecraft_sync_core::local_agent_run::LocalAgentRunSnapshot> {
        let handle = self.agent_runs.lock().await.get(run_id).cloned()?;
        handle.cancel();
        Some(handle.snapshot())
    }
}

