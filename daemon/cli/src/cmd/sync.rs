use std::path::PathBuf;

use anyhow::{bail, Context, Result};
use statecraft_sync_core::auth::{self, StoredAuth};
use statecraft_sync_core::backend_client::BackendHttpClient;
use tracing::{info, warn};

use crate::{ENV_LOCAL_BACKEND_URL, ENV_LOCAL_SIGNIN_SECRET};

/// How `statecraft sync` was asked to run.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct SyncOptions {
    /// Sign in as the local stack's user (see `Cmd::Sync::local`).
    pub(crate) local: bool,
    /// Stop when the parent process goes away.
    pub(crate) exit_with_parent: bool,
}

/// Where `sync --local` gets its session: the local stack's single-user
/// sign-in, which needs no password and can be repeated whenever the session
/// is gone.
pub(crate) struct LocalSignIn {
    pub(crate) backend_url: String,
    pub(crate) secret: String,
}

impl LocalSignIn {
    pub(crate) fn from_env() -> Result<Self> {
        let secret = ENV_LOCAL_SIGNIN_SECRET.get().cloned().context(
            "needs STATECRAFT_LOCAL_SIGNIN_SECRET; this command is started by the local stack",
        )?;
        let backend_url = ENV_LOCAL_BACKEND_URL
            .get()
            .cloned()
            .unwrap_or_else(statecraft_sync_core::deployment::backend_url);
        Ok(Self { backend_url, secret })
    }

    /// Sign in and save the session to `cli-auth.json`.
    pub(crate) async fn sign_in(&self) -> Result<StoredAuth> {
        let client = BackendHttpClient::new(&self.backend_url);
        let result = client.sign_in_local(&self.secret).await?;
        let tokens = result
            .tokens
            .ok_or_else(|| anyhow::anyhow!("local sign-in returned no tokens"))?;
        let stored = StoredAuth {
            deployment_url: client.base_url().to_string(),
            token: tokens.token,
            refresh_token: tokens.refresh_token,
            user_id: None,
            expired: false,
            expired_at_ms: None,
        };
        auth::save(&stored)?;
        Ok(stored)
    }
}


/// `statecraft sync now`: the same signal as `local sync-now`, with plain
/// output and a non-zero exit when there is no sync to ask.
pub(crate) fn cmd_sync_now() -> Result<()> {
    use statecraft_sync_core::daemon_status;
    let Some(status) = daemon_status::read().filter(|s| daemon_status::pid_alive(s.pid)) else {
        bail!(
            "Sync is not running on this computer. Start it with the desktop app, \
             `statecraft local start` or `statecraft sync <folder>`."
        );
    };
    daemon_status::signal_sync_now(status.pid)?;
    println!(
        "Asked sync to send and fetch changes now. Run `statecraft sync status` \
         to check the result."
    );
    Ok(())
}


/// Wait for SIGTERM or SIGINT (Ctrl+C on Windows). Returns the exit code for
/// a process stopped by that signal.
pub(crate) async fn stop_signal() -> i32 {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        match (signal(SignalKind::terminate()), signal(SignalKind::interrupt())) {
            (Ok(mut term), Ok(mut int)) => tokio::select! {
                _ = term.recv() => 128 + 15,
                _ = int.recv() => 128 + 2,
            },
            _ => std::future::pending().await,
        }
    }
    #[cfg(not(unix))]
    {
        match tokio::signal::ctrl_c().await {
            Ok(()) => 130,
            Err(_) => std::future::pending().await,
        }
    }
}

/// The sync folder for this run. An explicit folder is created if needed,
/// canonicalised and persisted to `settings.json`, so the next `import` or
/// `project create`, and the desktop app, use the same root. Otherwise the
/// stored one, and for `--local` `~/Statecraft` (outside the folders macOS
/// asks permission for), persisted the same way.
pub(crate) fn resolve_sync_folder(folder: Option<PathBuf>, local: bool) -> Result<PathBuf> {
    let (folder, persist) = match folder {
        Some(f) => (f, true),
        None => match statecraft_sync_core::settings::load_sync_folder() {
            Some(f) => (f, false),
            None if local => {
                let home = directories::BaseDirs::new()
                    .context("no home directory")?
                    .home_dir()
                    .to_path_buf();
                (home.join("Statecraft"), true)
            }
            None => bail!(
                "no sync folder configured — pass one (`statecraft sync <folder>`) or set it \
                 with `statecraft config set sync-folder <folder>`"
            ),
        },
    };
    // Only a folder named just now may be created. A saved one that is missing
    // was moved, or its drive is not connected: sync pauses until it is back.
    if !persist && !folder.exists() {
        return Ok(folder);
    }
    let folder = dunce::canonicalize(&folder)
        .or_else(|_| -> std::io::Result<PathBuf> {
            std::fs::create_dir_all(&folder)?;
            dunce::canonicalize(&folder)
        })
        .with_context(|| format!("resolving {}", folder.display()))?;
    if persist {
        if let Err(err) = statecraft_sync_core::settings::choose_sync_folder(&folder) {
            warn!("persisting sync folder to settings.json failed: {err:#}");
        }
    }
    Ok(folder)
}

/// Resolves when this process should stop: SIGINT, SIGTERM, or (with
/// `exit_with_parent`) the parent going away, which on Unix shows up as being
/// reparented.
///
/// Not an `async fn`: the signal handlers are installed here, when it is
/// called, rather than on first poll. Until a handler exists SIGTERM has its
/// default action, which kills the process without the cleanup below.
pub(crate) fn sync_shutdown_signal(
    exit_with_parent: bool,
) -> impl std::future::Future<Output = &'static str> {
    #[cfg(unix)]
    let signals = {
        use tokio::signal::unix::{signal, SignalKind};
        match (signal(SignalKind::terminate()), signal(SignalKind::interrupt())) {
            (Ok(term), Ok(int)) => Some((term, int)),
            _ => None,
        }
    };
    #[cfg(unix)]
    let parent = std::os::unix::process::parent_id();
    async move {
        let parent_gone = async move {
            if !exit_with_parent {
                return std::future::pending::<()>().await;
            }
            #[cfg(unix)]
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                if std::os::unix::process::parent_id() != parent {
                    return;
                }
            }
            #[cfg(windows)]
            {
                let exited = tokio::task::spawn_blocking(
                    statecraft_sync_core::process_registry::wait_for_parent_exit_blocking,
                )
                .await
                .unwrap_or(false);
                if exited {
                    return;
                }
                std::future::pending::<()>().await
            }
            #[cfg(not(any(unix, windows)))]
            std::future::pending::<()>().await
        };
        #[cfg(unix)]
        if let Some((mut term, mut int)) = signals {
            return tokio::select! {
                _ = term.recv() => "SIGTERM",
                _ = int.recv() => "SIGINT",
                _ = parent_gone => "parent exited",
            };
        }
        tokio::select! {
            _ = tokio::signal::ctrl_c() => "interrupt",
            _ = parent_gone => "parent exited",
        }
    }
}

/// Run folder sync until told to stop. Hosts the same supervisor as the
/// desktop app (`sync_daemon::SyncDaemon`), so a terminal, the local stack's
/// child and the desktop app all sync identically.
///
/// Talks to other processes through files and signals only:
/// `daemon-status.json` (heartbeat, with the project list), `live-status.json`
/// (design-system rows), `sync.lock` (one sync per machine), and SIGUSR1,
/// which means "sync now", including adopting a folder change in
/// `settings.json`.
pub(crate) async fn cmd_sync(folder: Option<PathBuf>, opts: SyncOptions) -> Result<()> {
    use statecraft_sync_core::sync_daemon::{SyncDaemon, SyncHooks};
    use std::sync::Arc;

    // Before any watcher or socket: a launchd-started parent passes on a soft
    // limit of 256 open files, which a large sync root exhausts.
    let _ = statecraft_sync_core::fd_limit::raise_open_file_limit();

    let local = if opts.local { Some(Arc::new(LocalSignIn::from_env()?)) } else { None };
    let folder = resolve_sync_folder(folder, opts.local)?;
    let daemon = Arc::new(SyncDaemon::new());
    let shutdown = sync_shutdown_signal(opts.exit_with_parent);
    tokio::pin!(shutdown);

    // One sync per machine. A terminal user is told who has it; the local
    // stack's child waits, because the stack restarts it anyway and a desktop
    // app that is still handing over will let go.
    loop {
        match daemon.claim_sync_lock(&folder) {
            Ok(()) => break,
            Err(err) => {
                let Some(held) = err.downcast_ref::<statecraft_sync_core::sync_lock::Held>() else {
                    return Err(err);
                };
                if !opts.local {
                    bail!("{held}. Stop it before starting another.");
                }
                warn!("{held}; waiting for it to stop");
                tokio::select! {
                    reason = &mut shutdown => {
                        info!("stopping before sync started ({reason})");
                        return Ok(());
                    }
                    _ = tokio::time::sleep(std::time::Duration::from_secs(10)) => {}
                }
            }
        }
    }
    statecraft_sync_core::daemon_status::write_starting(Some(folder.display().to_string()));

    let stored = match &local {
        Some(l) => l.sign_in().await.context("signing in to the local stack")?,
        None => match auth::load()? {
            Some(a) if !a.expired => a,
            Some(_) => bail!("Session expired. Run `statecraft login` to re-authenticate."),
            None => bail!("Not signed in. Run `statecraft login` first."),
        },
    };

    let live_changed = Arc::new(tokio::sync::Notify::new());
    let auth_gone = Arc::new(tokio::sync::Notify::new());
    {
        let live_changed = Arc::clone(&live_changed);
        let auth_gone = Arc::clone(&auth_gone);
        daemon.set_hooks(SyncHooks {
            on_state_change: Some(Arc::new(move || live_changed.notify_one())),
            on_health_change: None,
            on_auth_gone: Some(Arc::new(move || auth_gone.notify_one())),
        });
    }

    daemon.set_auth(Some(stored)).await;
    daemon.set_folder(Some(folder.clone())).await;
    println!("Syncing {}.", folder.display());

    let mut tasks = tokio::task::JoinSet::new();
    // The first pass runs as a task so a SIGTERM during a long first
    // materialisation still reaches the cleanup below.
    {
        let daemon = Arc::clone(&daemon);
        let folder = folder.clone();
        tasks.spawn(async move {
            if let Err(err) = daemon.start_engines(folder).await {
                // Not fatal: the discovery loop retries every tick.
                warn!("first sync pass failed: {err:#}");
            }
        });
    }
    tasks.spawn(Arc::clone(&daemon).run_discovery_loop());
    tasks.spawn(Arc::clone(&daemon).run_health_loop());
    tasks.spawn(Arc::clone(&daemon).run_live_status_writer(Arc::clone(&live_changed)));
    live_changed.notify_one();

    // A session the server ended. With `--local` sign in again, which is the
    // whole of what the local user's session is for. Otherwise say so and
    // pick up a fresh `statecraft login` when one lands.
    {
        let daemon = Arc::clone(&daemon);
        let local = local.clone();
        let auth_gone = Arc::clone(&auth_gone);
        tasks.spawn(async move {
            loop {
                tokio::select! {
                    _ = auth_gone.notified() => {}
                    _ = tokio::time::sleep(std::time::Duration::from_secs(8)) => {}
                }
                if daemon.signed_in().await {
                    continue;
                }
                let fresh = match &local {
                    Some(l) => match l.sign_in().await {
                        Ok(a) => Some(a),
                        Err(err) => {
                            warn!("signing in to the local stack again failed: {err:#}");
                            None
                        }
                    },
                    None => match auth::load() {
                        Ok(Some(a)) if !a.expired => Some(a),
                        _ => {
                            warn!("Session expired. Run `statecraft login` to resume syncing.");
                            None
                        }
                    },
                };
                if let Some(a) = fresh {
                    info!("signed in again; resuming sync");
                    daemon.set_auth(Some(a)).await;
                    if let Some(folder) = daemon.folder().await {
                        if let Err(err) = daemon.start_engines(folder).await {
                            warn!("restarting sync after sign-in failed: {err:#}");
                        }
                    }
                }
            }
        });
    }

    // SIGUSR1: "sync now". Also how a folder change in settings.json is
    // adopted without waiting for the health loop's anti-thrash floor.
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let daemon = Arc::clone(&daemon);
        match signal(SignalKind::user_defined1()) {
            Ok(mut usr1) => {
                tasks.spawn(async move {
                    while usr1.recv().await.is_some() {
                        info!("SIGUSR1: syncing now");
                        let daemon = Arc::clone(&daemon);
                        tokio::spawn(async move {
                            if let Err(err) = daemon.sync_now().await {
                                warn!("sync now failed: {err:#}");
                            }
                            daemon.write_heartbeat().await;
                        });
                    }
                });
            }
            Err(err) => warn!("cannot listen for SIGUSR1: {err}"),
        }
    }

    // Windows (no SIGUSR1): poll `<state-dir>/sync-trigger` written by
    // `daemon_status::signal_sync_now()`.
    #[cfg(not(unix))]
    {
        let daemon = Arc::clone(&daemon);
        tasks.spawn(async move {
            let Some(trigger_path) = statecraft_sync_core::daemon_status::sync_trigger_path() else {
                return;
            };
            let mut last_seen = std::fs::read(&trigger_path).ok();
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(300));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                let current = std::fs::read(&trigger_path).ok();
                if current.is_some() && current != last_seen {
                    last_seen = current;
                    info!("sync-trigger: syncing now");
                    let daemon = Arc::clone(&daemon);
                    tokio::spawn(async move {
                        if let Err(err) = daemon.sync_now().await {
                            warn!("sync now failed: {err:#}");
                        }
                        daemon.write_heartbeat().await;
                    });
                }
            }
        });
    }

    println!("Sync running. Edit files here or in the browser — changes propagate.");
    println!("Deleting a project in the browser removes its files here. Restoring it from Trash brings them back.");
    println!("Deleting a project folder or a frame's file here moves it to Trash for everyone in the workspace.");
    println!("Press Ctrl+C to stop.");

    let reason = (&mut shutdown).await;
    info!("stopping sync ({reason})");
    // Stop the loops first, so nothing restarts an engine or rewrites the
    // heartbeat behind the teardown.
    tasks.abort_all();
    // Builds get 3s to wind down, then are killed with their process group, so
    // vite's sass grandchildren do not outlive us. Everything is bounded: the
    // local stack waits 10s before it sends SIGKILL.
    daemon.shutdown_in_flight_builds(std::time::Duration::from_secs(3)).await;
    if tokio::time::timeout(std::time::Duration::from_secs(5), daemon.stop_all())
        .await
        .is_err()
    {
        warn!("stopping the engines took longer than 5s; exiting anyway");
    }
    statecraft_sync_core::daemon_status::clear();
    statecraft_sync_core::live_status::clear();
    info!("bye");
    Ok(())
}


/// `statecraft auth status` — a local-only report on both credential stores.
///
/// Deliberately reads both the CLI's and the desktop app's files, and names the
/// build variant and deployment. Each of those has been a silent mismatch at
/// some point: a dev CLI on `$PATH` talking to the dev deployment while the prod
/// app was the one in use, or a credential nothing had refreshed in two days
/// sitting beside a fresh one in the other state directory. None of it was
/// visible from any command.
///
/// Never hits the network. Expiry lives in the JWT's own `exp` claim, and a
/// diagnostic that needed a working session to report a broken session would
/// fail exactly when it is needed.
/// The first line of `sync status`. `status` is the last report sync wrote,
/// if there is one.
pub(crate) fn sync_status_headline(
    state: statecraft_sync_core::daemon_status::DaemonState,
    status: Option<&statecraft_sync_core::daemon_status::DaemonStatus>,
) -> String {
    use statecraft_sync_core::daemon_status::DaemonState;
    let Some(s) = status else {
        return "Sync: not running (it has not reported a status)".to_string();
    };
    let process = format!("process {}, {} {}", s.pid, s.variant, s.version);
    match state {
        DaemonState::NotRunning => "Sync: not running (its process has ended)".to_string(),
        DaemonState::Wedged => format!("Sync: not responding ({process})"),
        DaemonState::Degraded => format!("Sync: degraded ({process})"),
        DaemonState::Paused => format!("Sync: paused ({process})"),
        DaemonState::Running => format!("Sync: running ({process})"),
    }
}

/// Report the running daemon's sync health from its heartbeat file.
///
/// Reads `settings.json` itself rather than trusting the daemon's copy, so the
/// two can be compared. A daemon watching a different folder from the configured
/// one is the failure this verb exists for, and it is invisible from either side
/// alone.
///
/// Exits 0 when sync is working and 1 otherwise, so it is scriptable.
pub(crate) fn cmd_sync_status(as_json: bool) -> Result<()> {
    use statecraft_sync_core::daemon_status::{self, DaemonState};

    let configured = statecraft_sync_core::settings::load_sync_folder();
    let status = daemon_status::read();
    let state = match &status {
        Some(s) => s.classify(daemon_status::now_ms(), daemon_status::pid_alive(s.pid)),
        None => DaemonState::NotRunning,
    };
    let mismatch = status
        .as_ref()
        .is_some_and(|s| s.root_mismatch(configured.as_deref()));
    // Which deployment this machine is set to, and whether the running sync
    // is talking to it. A switch between this machine and a team server
    // restarts sync, so a mismatch means the old process is still running.
    let team = statecraft_sync_core::deployment::team_server();
    let configured_backend = statecraft_sync_core::deployment::backend_url();
    let synced_backend = status
        .as_ref()
        .and_then(|s| s.status.as_ref())
        .and_then(|snap| snap.deployment_url.clone());
    let server_mismatch = synced_backend
        .as_deref()
        .is_some_and(|u| u.trim_end_matches('/') != configured_backend.trim_end_matches('/'));

    if as_json {
        let mut payload = serde_json::json!({
            "state": state,
            "pausedReason": status.as_ref().and_then(|s| s.paused_reason()),
            "settingsSyncFolder": configured.map(|p| p.display().to_string()),
            "rootMismatch": mismatch,
            "server": team.as_ref().map(|o| o.site_url.clone()),
            "serverMismatch": server_mismatch,
        });
        if let Some(s) = &status {
            payload["daemon"] = serde_json::to_value(s)?;
        }
        println!("{}", serde_json::to_string_pretty(&payload)?);
        return exit_for(state);
    }

    let server_line = match &team {
        Some(o) => format!("{}   (team server)", o.site_url),
        None => "this machine".to_string(),
    };
    let Some(s) = status else {
        println!("{}", sync_status_headline(state, None));
        println!("  Server         {server_line}");
        if let Some(folder) = configured {
            println!("  Sync folder    {}", folder.display());
        }
        if let Some(advice) = state.advice() {
            println!("  → {advice}");
        }
        return exit_for(state);
    };

    println!("{}", sync_status_headline(state, Some(&s)));
    // Once the daemon is gone or wedged, everything below is what it last
    // reported, not what is true now. Saying so keeps a line like "file
    // watching ok" from reading as reassurance about a process that is dead.
    if matches!(state, DaemonState::NotRunning | DaemonState::Wedged) {
        println!("  (last reported before it stopped responding)");
    }
    if let Some(reason) = s.paused_reason() {
        println!("  Reason         {reason}");
    }

    let configured_str = configured
        .as_ref()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "(not set)".into());
    match (server_mismatch, synced_backend.as_deref()) {
        (true, Some(synced)) => println!("  Server         {server_line}   ← MISMATCH (syncing {synced})"),
        _ => println!("  Server         {server_line}"),
    }
    println!("  Sync folder    {configured_str}   (settings.json)");
    match (&s.watcher_root, mismatch) {
        (Some(root), true) => println!("  Watching       {root}   ← MISMATCH"),
        (Some(root), false) => println!("  Watching       {root}"),
        (None, _) => println!("  Watching       (no watcher)"),
    }

    let watching = if s.sync_root_missing {
        "MISSING — the sync folder is gone or unwritable".to_string()
    } else if !s.watcher_running {
        "STOPPED — no file watcher is running".to_string()
    } else if s.watcher_degraded {
        format!(
            "DEGRADED — last filesystem event {}",
            s.last_event_age_ms.map(human_ms).unwrap_or_else(|| "never".into()),
        )
    } else {
        format!(
            "ok — last filesystem event {}",
            s.last_event_age_ms.map(human_ms).unwrap_or_else(|| "never".into()),
        )
    };
    println!(
        "  File watching  {watching} ({} restart{}, {} panic{})",
        s.watcher_restarts,
        if s.watcher_restarts == 1 { "" } else { "s" },
        s.watcher_panics,
        if s.watcher_panics == 1 { "" } else { "s" },
    );

    let heartbeat = human_ms(daemon_status::now_ms().saturating_sub(s.updated_at_ms));
    println!(
        "  Projects       {} synced in {} workspace{} · heartbeat {heartbeat}",
        s.projects,
        s.workspaces,
        if s.workspaces == 1 { "" } else { "s" },
    );
    // Only while it means something. Printing "Startup ready" on every healthy
    // daemon forever would make the one line that matters harder to spot.
    if let Some(phase) = s.startup.filter(|p| *p != daemon_status::StartupPhase::Ready) {
        println!("  Startup        {}", phase.describe());
        if !phase.services_builds() {
            println!(
                "  → Not yet listening for builds. `design-system rebuild --wait` will wait \
                 rather than fail; give it a few seconds."
            );
        }
    }
    if !s.signed_in || s.auth_expired {
        println!(
            "  Session        {}",
            if s.auth_expired { "expired — sign in again" } else { "signed out" },
        );
    }
    if mismatch {
        println!(
            "  → Sync is watching a different folder from the one in your settings. \
             Edits in the folder in your settings are not syncing."
        );
    }
    if server_mismatch {
        println!(
            "  → Sync is using a different server from the one in your settings. \
             Quit and relaunch Statecraft."
        );
    }
    if let Some(advice) = state.advice() {
        println!("  → {advice}");
    }
    exit_for(state)
}

/// Exit 0 only when sync is genuinely working. `process::exit` rather than a
/// returned error so a degraded daemon isn't reported as a CLI failure.
pub(crate) fn exit_for(state: statecraft_sync_core::daemon_status::DaemonState) -> Result<()> {
    if state.is_ok() {
        Ok(())
    } else {
        std::process::exit(1);
    }
}

/// Coarse "how long ago", for a status line a human reads at a glance.
pub(crate) fn human_ms(ms: u64) -> String {
    let secs = ms / 1000;
    if secs < 60 {
        format!("{secs}s ago")
    } else if secs < 3600 {
        format!("{}m ago", secs / 60)
    } else {
        format!("{}h{}m ago", secs / 3600, (secs % 3600) / 60)
    }
}

