//! Auth token persistence under `~/.statecraft/` (prod) or `~/.statecraft-dev/`
//! (dev, see `crate::build_info`).
//!
//! Tray and CLI use separate credential files ([`Store`]) with independent
//! Backend Auth sessions. Refresh tokens are single-use and rotate on every
//! exchange, and `refreshSessionImpl` invalidates the entire session on
//! validation failure, so separate sessions prevent cross-process races and
//! cross-client sign-out. Either store can silently mint a session for the
//! other via [`provision_from`] without a browser.

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};

use crate::build_info::STATE_DIR_NAME;
use crate::backend_client::{BackendHttpClient, LoadTokensFn, PersistTokensFn, Tokens};

/// Which client's credential file to read and write, set once at process
/// startup via [`use_store`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Store {
    /// Desktop tray (`auth.json`). Default when [`use_store`] is not called.
    Tray,
    /// The `statecraft` CLI (`cli-auth.json`).
    Cli,
}

impl Store {
    fn auth_file(self) -> &'static str {
        match self {
            Store::Tray => "auth.json",
            Store::Cli => "cli-auth.json",
        }
    }

    /// Per-store refresh lock file. Separate lock files keep tray and CLI
    /// refreshes independent while serializing concurrent CLI processes.
    fn lock_file(self) -> &'static str {
        match self {
            Store::Tray => "auth.lock",
            Store::Cli => "cli-auth.lock",
        }
    }

    /// The other store, used by [`provision_from`].
    pub fn peer(self) -> Store {
        match self {
            Store::Tray => Store::Cli,
            Store::Cli => Store::Tray,
        }
    }
}

static STORE: OnceLock<Store> = OnceLock::new();

/// Set the credential store for this process. Call once at startup; later calls
/// are ignored.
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
    /// Set by [`mark_expired`] on refresh failure or 401 so callers can distinguish
    /// an expired session from never-signed-in. Omitted when false.
    #[serde(default, skip_serializing_if = "is_false")]
    pub expired: bool,
    /// Epoch-ms timestamp when expiration was recorded. Absent when `expired` is false.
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

/// Absolute path to this build's state directory.
pub fn state_dir() -> Result<PathBuf> {
    #[cfg(windows)]
    if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(home).join(STATE_DIR_NAME));
    }
    let home = directories::BaseDirs::new()
        .context("no home directory")?
        .home_dir()
        .to_path_buf();
    Ok(home.join(STATE_DIR_NAME))
}

/// Random per-machine ID stored in `<state_dir>/machine-id`, created on first use.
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

/// Read a specific store regardless of [`current_store`] (used by [`provision_from`]).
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

/// Atomically write the credential file (temp file + rename) so concurrent
/// readers never see a partial file. Because rename replaces the inode, the
/// refresh lease locks a separate lock file ([`crate::auth_lock`]).
pub fn save(auth: &StoredAuth) -> Result<()> {
    save_to(current_store(), auth)
}

/// Write a specific store (used by [`provision_from`]).
pub fn save_to(store: Store, auth: &StoredAuth) -> Result<()> {
    let p = auth_path_for(store)?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
    }
    let json = serde_json::to_string_pretty(auth)?;
    write_atomic(&p, json.as_bytes())
}

/// Write `contents` to a unique mode-0600 temp file in the same directory and
/// rename it over `path`.
pub(crate) fn write_atomic(path: &Path, contents: &[u8]) -> Result<()> {
    use std::io::Write;
    let dir = path
        .parent()
        .with_context(|| format!("{} has no parent folder", path.display()))?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("auth");
    // PID + per-process counter ensures a unique temp filename.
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

/// Remove credentials for both stores.
///
/// Both stores must be cleared together because [`provision_from`] allows
/// either store to mint a new session for the other.
pub fn clear() -> Result<()> {
    // Attempt both removals before propagating the first error.
    let first = clear_store(Store::Cli);
    let second = clear_store(Store::Tray);
    first.and(second)
}

/// Remove a single store's credential file.
fn clear_store(store: Store) -> Result<()> {
    let p = auth_path_for(store)?;
    if p.exists() {
        std::fs::remove_file(&p).with_context(|| format!("removing {}", p.display()))?;
    }
    Ok(())
}

/// Mark persisted auth as expired without removing the file so callers can
/// distinguish expired sessions from never-signed-in.
///
/// Best-effort: returns `Ok(())` if the file is missing or unreadable. Acquires
/// the refresh lease around the read-modify-write so it cannot overwrite a
/// concurrently rotated token pair.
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

/// Persist-tokens callback for `BackendHttpClient::with_persist_callback`.
/// Merges refreshed tokens into the on-disk `StoredAuth`, keeping the existing
/// refresh token if the server omits one.
pub fn persist_refresh_callback() -> PersistTokensFn {
    persist_refresh_callback_for(current_store())
}

/// [`persist_refresh_callback`] bound to a specific store, used while
/// [`provision_from`] drives a client on the peer's credentials.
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
            // Clear any prior expiry marker after a successful refresh.
            expired: false,
            expired_at_ms: None,
        };
        if let Err(err) = save_to(store, &next) {
            tracing::warn!("persist refreshed token failed: {err:#}");
        }
    })
}

/// Load callback paired with [`persist_refresh_callback`], allowing the HTTP
/// client to pick up tokens refreshed by another process before POSTing.
pub fn load_callback() -> LoadTokensFn {
    load_callback_for(current_store())
}

/// [`load_callback`] bound to a specific store (used by [`provision_from`]).
pub fn load_callback_for(store: Store) -> LoadTokensFn {
    Arc::new(move || {
        load_from(store).ok().flatten().map(|stored| Tokens {
            token: stored.token,
            refresh_token: stored.refresh_token,
        })
    })
}

/// Mint an independent Backend Auth session for `target` using `peer`'s
/// session via the PKCE `desktop-ticket` flow, without a browser. Returns
/// `None` if `peer` has no usable credential.
///
/// Flow:
/// 1. Generate `verifier` and `challenge = sha256(verifier)`.
/// 2. Call `desktopAuth:mintTicket { challenge }` authorized by `peer`.
/// 3. Redeem `(ticket, verifier)` on a fresh, unauthenticated client so the
///    new session is not entangled with `peer`'s bearer.
pub async fn provision_from(peer: Store, target: Store) -> Result<Option<StoredAuth>> {
    let Some(source) = load_from(peer)? else {
        return Ok(None);
    };
    if source.refresh_token.is_none() && source.expired {
        return Ok(None);
    }

    // Bind refresh callbacks to `peer` so any token rotation during ticket
    // minting persists to the peer's credential file.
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

    /// Auth and lock filenames for both stores must all be distinct.
    #[test]
    fn the_two_stores_never_share_a_file() {
        assert_ne!(Store::Cli.auth_file(), Store::Tray.auth_file());
        assert_ne!(Store::Cli.lock_file(), Store::Tray.lock_file());
        // Lock files must not collide with auth files because `save` renames over the auth path.
        for store in [Store::Cli, Store::Tray] {
            assert_ne!(store.auth_file(), store.lock_file());
            assert_ne!(store.auth_file(), store.peer().lock_file());
        }
    }

    #[test]
    fn peer_is_the_other_store() {
        assert_eq!(Store::Cli.peer(), Store::Tray);
        assert_eq!(Store::Tray.peer(), Store::Cli);
        assert_eq!(Store::Cli.peer().peer(), Store::Cli);
    }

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

    #[test]
    fn the_default_store_is_the_historical_one() {
        assert_eq!(Store::Tray.auth_file(), "auth.json");
        assert_eq!(current_store(), Store::Tray);
    }
}
