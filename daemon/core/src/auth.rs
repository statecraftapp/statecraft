//! Auth token persistence.
//!
//! Stored as plain JSON under the state dir: `~/.statecraft/` for production
//! builds, `~/.statecraft-dev/` for dev builds (see `crate::build_info`).
//!
//! There are two credential files, one per client (see [`Store`]). They hold
//! different Backend Auth sessions for the same user, deliberately: refresh
//! tokens are single-use and rotate on every exchange, so two processes
//! sharing one take turns over a credential that self-destructs if they
//! mistime it. `refreshSessionImpl` also deletes the session and every
//! refresh token under it whenever validation fails, so a shared file means
//! one bad CLI refresh signs the desktop app out too.
//!
//! Separate sessions remove the shared mutable credential rather than
//! coordinating access to it, which is what `gh`, Stripe, Heroku, Fly and
//! Supabase all do. `browser_login.rs` and `ARCHITECTURE.md` already
//! described this arrangement; until the split, the shared file quietly
//! defeated it, because `adopt_disk_tokens` made whichever process refreshed
//! second migrate onto the other's session.
//!
//! Signing in stays a single step: whichever file exists can silently mint the
//! other one a session of its own (`provision_from`), with no browser.

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};

use crate::build_info::STATE_DIR_NAME;
use crate::backend_client::{BackendHttpClient, LoadTokensFn, PersistTokensFn, Tokens};

/// Which client's credential file to read and write.
///
/// A process is one or the other for its whole life, never both, so this is
/// set once at startup via [`use_store`] rather than threaded through the ~24
/// call sites, which would only create opportunities to pass the wrong one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Store {
    /// The desktop tray: `auth.json`. The default, so any code path that
    /// forgets to declare itself keeps the historical behaviour.
    Tray,
    /// The `statecraft` CLI: `cli-auth.json`.
    Cli,
}

impl Store {
    fn auth_file(self) -> &'static str {
        match self {
            Store::Tray => "auth.json",
            Store::Cli => "cli-auth.json",
        }
    }

    /// The refresh lease for this store. Separate files mean separate leases,
    /// so the tray and the CLI have nothing left to serialize between them,
    /// while two concurrent CLI invocations (a running `statecraft sync` plus
    /// a one-shot command) still do.
    fn lock_file(self) -> &'static str {
        match self {
            Store::Tray => "auth.lock",
            Store::Cli => "cli-auth.lock",
        }
    }

    /// The other one. Bootstrap reads across the seam exactly once.
    pub fn peer(self) -> Store {
        match self {
            Store::Tray => Store::Cli,
            Store::Cli => Store::Tray,
        }
    }
}

static STORE: OnceLock<Store> = OnceLock::new();

/// Declare which credential file this process owns. Call once, early in
/// `main()`, before anything touches auth. Later calls are ignored, so a test
/// or a second call can't silently repoint a running process at another file.
pub fn use_store(store: Store) {
    let _ = STORE.set(store);
}

/// This process's store, defaulting to [`Store::Tray`].
pub fn current_store() -> Store {
    *STORE.get().unwrap_or(&Store::Tray)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredAuth {
    #[serde(rename = "deploymentUrl")]
    pub deployment_url: String,
    pub token: String,
    #[serde(rename = "refreshToken")]
    pub refresh_token: Option<String>,
    #[serde(rename = "userId", skip_serializing_if = "Option::is_none", default)]
    pub user_id: Option<String>,
    /// Set by [`mark_expired`] when a refresh failure or 401 surfaces.
    /// Preserved across launches so the CLI / tray can tell "session
    /// expired, run `statecraft login` to re-auth" apart from "never
    /// signed in" (the prior `auth::clear()` path made the two
    /// indistinguishable, a round-3 trial-run UX bug). Default `false`;
    /// skip-serialized when false so freshly-logged-in auth files
    /// stay byte-identical to the pre-feature shape.
    #[serde(default, skip_serializing_if = "is_false")]
    pub expired: bool,
    /// Epoch-ms stamp of when we noticed the session expired. Used in
    /// the user-facing error message ("Session expired Xh ago, run
    /// `statecraft login`"). Absent when `expired` is false.
    #[serde(
        rename = "expiredAtMs",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub expired_at_ms: Option<f64>,
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// Absolute path to this build's state directory. Callers typically want
/// `auth_path()` / `session_path()` / the tray's settings path, which are
/// just joins on top of this.
pub fn state_dir() -> Result<PathBuf> {
    let home = directories::BaseDirs::new()
        .context("no home directory")?
        .home_dir()
        .to_path_buf();
    Ok(home.join(STATE_DIR_NAME))
}

/// A random id for this computer, kept in `~/.statecraft/machine-id` and
/// made on first use. It tells one person's computers apart, for example in
/// their dev-server records. It says nothing about the computer itself.
pub fn machine_id() -> Result<String> {
    let path = state_dir()?.join("machine-id");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let id = existing.trim();
        if !id.is_empty() {
            return Ok(id.to_string());
        }
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    std::fs::write(&path, format!("{id}\n")).with_context(|| format!("writing {}", path.display()))?;
    Ok(id)
}

/// Absolute path to this process's credential file.
pub fn auth_path() -> Result<PathBuf> {
    auth_path_for(current_store())
}

fn auth_path_for(store: Store) -> Result<PathBuf> {
    Ok(state_dir()?.join(store.auth_file()))
}

/// Absolute path to a store's refresh lease. See [`crate::auth_lock`].
pub fn lock_path_for(store: Store) -> Result<PathBuf> {
    Ok(state_dir()?.join(store.lock_file()))
}

pub fn load() -> Result<Option<StoredAuth>> {
    load_from(current_store())
}

/// Read a specific store, regardless of which one this process owns. The only
/// legitimate cross-store read is [`provision_from`]'s bootstrap.
pub fn load_from(store: Store) -> Result<Option<StoredAuth>> {
    let p = auth_path_for(store)?;
    if !p.exists() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(&p)
        .with_context(|| format!("reading {}", p.display()))?;
    let auth: StoredAuth = serde_json::from_str(&raw)
        .with_context(|| format!("parsing {}", p.display()))?;
    Ok(Some(auth))
}

/// Write the credential file atomically (tmp + rename), so a reader in
/// another process can never observe a half-written or truncated `auth.json`.
/// Plain `fs::write` truncates first, and this file is read concurrently by
/// every `BackendHttpClient` in every Statecraft process on the machine.
///
/// The rename swaps the inode, which is why the refresh lease locks a
/// separate `auth.lock` (see [`crate::auth_lock`]) rather than this file.
pub fn save(auth: &StoredAuth) -> Result<()> {
    save_to(current_store(), auth)
}

/// Write a specific store. Used by [`provision_from`], which writes the store
/// it is provisioning for while running inside the peer's process.
pub fn save_to(store: Store, auth: &StoredAuth) -> Result<()> {
    let p = auth_path_for(store)?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
    }
    let json = serde_json::to_string_pretty(auth)?;
    write_atomic(&p, json.as_bytes())
}

/// Write `contents` to `path` through a temporary file with a unique name in
/// the same folder, then rename it over `path`. Two processes can save at the
/// same moment: each writes its own temporary file, and the last rename wins.
/// A reader sees the old file or a whole new one, never part of one. The
/// temporary file is readable only by the user, since it holds tokens.
pub(crate) fn write_atomic(path: &Path, contents: &[u8]) -> Result<()> {
    use std::io::Write;
    let dir = path
        .parent()
        .with_context(|| format!("{} has no parent folder", path.display()))?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("auth");
    // Unique across processes (the process id) and across threads and calls
    // in one process (the counter). `create_new` refuses a name that exists.
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = dir.join(format!(".{name}.{}.{n}.tmp", std::process::id()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options
        .open(&tmp)
        .and_then(|mut f| f.write_all(contents).and_then(|()| f.sync_all()))
        .with_context(|| format!("writing {}", tmp.display()))
        .and_then(|()| {
            std::fs::rename(&tmp, path)
                .with_context(|| format!("replacing {} with {}", path.display(), tmp.display()))
        });
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

/// Sign this machine out of both stores, from whichever process asks.
///
/// The split into two credential files is an implementation detail that keeps
/// the CLI and the desktop app from invalidating each other's tokens. It is not
/// two accounts. A user signing out has decided this machine should no longer
/// be signed in, and leaving the other half authenticated would be surprising
/// and a small security hole: a CLI that kept syncing the projects you just
/// signed out of.
///
/// It is also the only thing that makes signing out stick. Either store can
/// silently mint the other a session ([`provision_from`]), so clearing one
/// alone is undone by the next command or the next app launch.
pub fn clear() -> Result<()> {
    // Clear both even if the first fails, then report the first error. A
    // half-completed sign-out cannot be described honestly to the user.
    let first = clear_store(Store::Cli);
    let second = clear_store(Store::Tray);
    first.and(second)
}

/// Remove one store's credential. Prefer [`clear`], since signing out is a
/// whole-machine action. This exists for the internals of that.
fn clear_store(store: Store) -> Result<()> {
    let p = auth_path_for(store)?;
    if p.exists() {
        std::fs::remove_file(&p).with_context(|| format!("removing {}", p.display()))?;
    }
    Ok(())
}

/// Mark the persisted auth as expired without removing the file. The
/// next call to [`load`] returns the row with `expired: true` set, so
/// CLI / tray error paths can render "Session expired N hours ago,
/// run `statecraft login`" instead of the generic "Not signed in"
/// (which is identical to the never-logged-in case and confused
/// users during the round-3 trial run mid-session).
///
/// Best-effort: if the file is missing or unreadable we return Ok, since
/// there is nothing to mark and the next CLI call hits the "Not signed in"
/// path naturally.
///
/// Takes the refresh lease for its read-modify-write, so it can't interleave
/// with a refresh in another process and stamp `expired` over a pair that was
/// just successfully rotated (issue #248).
pub fn mark_expired() -> Result<()> {
    let _lease = crate::auth_lock::acquire(current_store());
    let stored = match load()? {
        Some(s) => s,
        None => return Ok(()),
    };
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0);
    let next = StoredAuth {
        expired: true,
        expired_at_ms: Some(now_ms),
        ..stored
    };
    save(&next)?;
    Ok(())
}

/// Persist-tokens callback suitable for `BackendHttpClient::with_persist_callback`.
/// Merges freshly refreshed tokens into the on-disk `StoredAuth` so the next
/// process launch picks up the new pair instead of the expired one.
///
/// Backend rotates the refresh token on each exchange; `.or(current.refresh_token)`
/// keeps the previous one if the server happens to omit it. That is defensive;
/// current server behavior always returns one.
pub fn persist_refresh_callback() -> PersistTokensFn {
    persist_refresh_callback_for(current_store())
}

/// [`persist_refresh_callback`] bound to a specific store. Only bootstrap needs
/// this: while provisioning, the CLI briefly drives a client over the tray's
/// credential, and any refresh that happens there must land in the tray's file.
pub fn persist_refresh_callback_for(store: Store) -> PersistTokensFn {
    Arc::new(move |tokens: &Tokens| {
        let current = match load_from(store) {
            Ok(Some(a)) => a,
            _ => return,
        };
        let next = StoredAuth {
            deployment_url: current.deployment_url,
            token: tokens.token.clone(),
            refresh_token: tokens.refresh_token.clone().or(current.refresh_token),
            user_id: current.user_id,
            // A successful refresh clears the expired marker, because the
            // session is alive again. mark_expired() flips it back if we
            // hit another 401 later.
            expired: false,
            expired_at_ms: None,
        };
        if let Err(err) = save_to(store, &next) {
            tracing::warn!("persist refreshed token failed: {err:#}");
        }
    })
}

/// Load callback paired with [`persist_refresh_callback`]. The Backend client
/// invokes this inside its refresh path so it can pick up tokens written by
/// a sibling client and skip a redundant (and potentially racing) network
/// refresh. Returns `None` when there is no auth file yet; the client then
/// falls through to the normal POST.
pub fn load_callback() -> LoadTokensFn {
    load_callback_for(current_store())
}

/// [`load_callback`] bound to a specific store. See
/// [`persist_refresh_callback_for`] for why bootstrap needs it.
pub fn load_callback_for(store: Store) -> LoadTokensFn {
    Arc::new(move || {
        load_from(store).ok().flatten().map(|stored| Tokens {
            token: stored.token,
            refresh_token: stored.refresh_token,
        })
    })
}

/// Mint this store a Backend Auth session of its own, using the peer store's
/// existing session as proof of identity. Returns `None` when the peer has no
/// credential to borrow; the caller then falls back to "run `statecraft
/// login`".
///
/// Silent by design: no browser, no prompt, no new server code. It drives the
/// same PKCE handoff the tray's browser sign-in uses, with this process playing
/// the part the browser normally plays:
///
///   1. mint `verifier` + `challenge = sha256(verifier)`;
///   2. `desktopAuth:mintTicket { challenge }`, a public mutation that needs
///      only a signed-in user, so the peer's session authorizes it;
///   3. redeem `(ticket, verifier)` through the `desktop-ticket` provider,
///      which hands the whole session lifecycle to `server/auth` and
///      returns a session fully independent of the peer's.
///
/// The ticket is worthless without the verifier, which never leaves this
/// process. The redemption deliberately runs on a fresh, unauthenticated
/// client: the new session must not be entangled with the old one's bearer.
///
/// This is not an escalation. Anyone who can read the peer's credential file
/// already holds its refresh token, which grants more.
pub async fn provision_from(peer: Store, target: Store) -> Result<Option<StoredAuth>> {
    let Some(source) = load_from(peer)? else {
        return Ok(None);
    };
    if source.refresh_token.is_none() && source.expired {
        // Nothing to borrow: the peer is expired with no way back either.
        return Ok(None);
    }

    // Writes land in the peer's file: this client is the peer's session, and
    // if the borrowed JWT needs refreshing to mint the ticket, that rotation
    // belongs to them. (It works at all only because the refresh no longer
    // sends its own dead bearer; see `backend_client::call_once_unauthenticated`.)
    let borrowed = BackendHttpClient::new(source.deployment_url.clone())
        .with_token(&source.token)
        .with_refresh_token(source.refresh_token.clone())
        .with_persist_callback(persist_refresh_callback_for(peer))
        .with_load_callback(load_callback_for(peer));

    let verifier = crate::pkce::random_token();
    let challenge = crate::pkce::pkce_challenge(&verifier);
    let ticket = borrowed
        .mint_desktop_ticket(&challenge)
        .await
        .context("minting a session for this client")?;

    let fresh = BackendHttpClient::new(source.deployment_url.clone());
    let result = fresh
        .redeem_desktop_ticket(&ticket, &verifier)
        .await
        .context("redeeming this client's own session")?;
    let tokens = result
        .tokens
        .ok_or_else(|| anyhow!("server returned no tokens for the redeemed ticket"))?;

    let stored = StoredAuth {
        deployment_url: source.deployment_url,
        token: tokens.token,
        refresh_token: tokens.refresh_token,
        user_id: source.user_id,
        expired: false,
        expired_at_ms: None,
    };
    save_to(target, &stored)?;
    tracing::info!(
        "provisioned an independent session for {:?} from {:?}",
        target,
        peer,
    );
    Ok(Some(stored))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The separation rests on these four names being four distinct names. A
    /// refactor that collapsed any pair (most plausibly the two lock files,
    /// which look incidental) would silently restore the shared-credential
    /// race this module exists to remove, and every other test would still
    /// pass. Asserted on the strings, since that is the invariant.
    #[test]
    fn the_two_stores_never_share_a_file() {
        assert_ne!(Store::Cli.auth_file(), Store::Tray.auth_file());
        assert_ne!(Store::Cli.lock_file(), Store::Tray.lock_file());
        // A lock must never collide with a credential file either. `save`
        // renames over the credential path, which would blow away a lock held
        // on it (the same reason the lease was split out in the first place).
        for store in [Store::Cli, Store::Tray] {
            assert_ne!(store.auth_file(), store.lock_file());
            assert_ne!(store.auth_file(), store.peer().lock_file());
        }
    }

    /// Bootstrap crosses the seam with `peer()`. If it ever returned the same
    /// store, `provision_from` would try to mint a session for itself out of a
    /// file that doesn't exist yet, and the silent bootstrap would never
    /// happen.
    #[test]
    fn peer_is_the_other_store() {
        assert_eq!(Store::Cli.peer(), Store::Tray);
        assert_eq!(Store::Tray.peer(), Store::Cli);
        assert_eq!(Store::Cli.peer().peer(), Store::Cli);
    }

    /// Two processes can save the same store at once: `statecraft local
    /// start` and the folder sync it starts both sign in to a new stack. Each
    /// write must succeed and leave a whole file, with no temporary files
    /// left behind.
    #[test]
    fn concurrent_saves_all_succeed_and_leave_a_whole_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cli-auth.json");
        std::fs::write(&path, r#"{"old":true}"#).unwrap();
        let handles: Vec<_> = (0..16)
            .map(|i| {
                let path = path.clone();
                std::thread::spawn(move || {
                    for j in 0..20 {
                        let body = serde_json::json!({ "writer": i, "n": j }).to_string();
                        write_atomic(&path, body.as_bytes()).unwrap();
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        let raw = std::fs::read_to_string(&path).unwrap();
        let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(v["n"], 19);
        let names: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["cli-auth.json".to_string()], "no temporary files left");
    }

    /// An unset store must resolve to the tray's file. Both binaries declare
    /// themselves in `main()`, but anything else linking this crate (a test, a
    /// future helper binary) inherits the pre-split behaviour rather than
    /// landing on a file nothing else reads.
    #[test]
    fn the_default_store_is_the_historical_one() {
        assert_eq!(Store::Tray.auth_file(), "auth.json");
        assert_eq!(current_store(), Store::Tray);
    }
}
