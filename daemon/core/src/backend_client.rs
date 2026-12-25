//! Statecraft HTTP + reactive WebSocket (`/api/sync`) client.
//!
//! Covers `/api/query`, `/api/mutation`, `/api/action`, the encoded JSON format
//! for binary blobs (`{"$bytes": "<base64>"}`), and multiplexed reactive query
//! wakeups over `WS /api/sync`.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context, Result};
use base64::{
    engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD as B64_URL},
    Engine as _,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use tokio::sync::Notify;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;

use crate::locks::lock_recover;

/// The server refuses `rust-statecraft-0.0.1`, which 2.0.1 and earlier send.
const BACKEND_CLIENT_HEADER: &str = "rust-statecraft-3";
/// The version of the rules this sync follows. The server refuses a lower
/// number. Keep it equal to `SYNC_VERSION` in backend/lib/syncVersion.ts.
pub const SYNC_VERSION: u32 = 4;
const OLD_SERVER_MESSAGE: &str = "This Statecraft server is an older version. Syncing is paused. \
     Your files have not been changed. Ask the person who runs the server to update it.";

/// Deserialize a Backend `v.number()` into an integer.
///
/// Backend numbers are float64 and arrive on the wire as `0.0`, so a field
/// typed `u32`/`i64` fails outright with `invalid type: floating point 0.0,
/// expected u32`, which is how `design-system preview status` shipped unable
/// to return anything. Nothing in a `tsc`/`cargo check` pass sees this; only a
/// real round trip does. Deserializing as `f64` accepts both encodings, since
/// serde's `f64` visitor takes JSON integers too.
fn de_backend_int<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    Ok(f64::deserialize(d)? as i64)
}

/// Render a `BackendError` payload (`backend/lib/appErrors.ts`'s `AppErrorData`,
/// `{code, message?, resource?, hint?, action?}`) as a line the user can act on.
///
/// The web app does this in `src/utils/errorMessages.ts`; the wording here mirrors
/// it deliberately, so the same failure reads the same whether you hit it in the
/// editor or the CLI. Returns `None` for anything that isn't one of ours, so an
/// unrecognised payload falls through to `errorMessage` rather than being swallowed.
fn app_error_message(data: &Value) -> Option<String> {
    let code = data.get("code").and_then(Value::as_str)?;
    let field = |k: &str| data.get(k).and_then(Value::as_str);
    let (message, hint, resource) = (field("message"), field("hint"), field("resource"));

    let body = match code {
        "UNAUTHENTICATED" => "You're signed out. Run `statecraft login` to sign back in.".into(),
        "FORBIDDEN_MEMBERSHIP" => {
            format!("You're not a member of this {}.", resource.unwrap_or("workspace"))
        }
        "FORBIDDEN_ROLE" => format!(
            "This action needs the {} role. Ask an owner to upgrade your access.",
            hint.unwrap_or("higher"),
        ),
        "NOT_FOUND" => format!(
            "{} not found. It may have been deleted, or you may have lost access.",
            resource.unwrap_or("resource"),
        ),
        "RATE_LIMIT" => "You're doing that too often. Try again in a moment.".into(),
        "TOKEN_INVALID" => match hint {
            Some(h) => format!("The token doesn't have the required scope ({h})."),
            None => "That token isn't recognised, or has been revoked.".into(),
        },
        "PRECONDITION" => message
            .unwrap_or("Something needs setting up before this can run.")
            .to_string(),
        // VALIDATION / CONFLICT / EXTERNAL_SERVICE / INTERNAL and anything
        // added later: use the backend's own `message`/`hint` rather than
        // guessing here.
        _ => match (message, hint) {
            (Some(m), _) => m.to_string(),
            (None, Some(h)) => format!("{code} ({h})"),
            (None, None) => code.to_string(),
        },
    };

    // The action the backend named, as the CLI's equivalent of the app's button.
    let next = match data.get("action").and_then(Value::as_str) {
        Some("sign-in") => Some("run `statecraft login`"),
        Some("add-byo-key") => Some("add an Anthropic key in Account → Integrations"),
        Some("reconnect-github") => Some("reconnect GitHub in the app"),
        _ => None,
    };

    Some(match next {
        Some(n) => format!("{body}\n  → {n}"),
        None => body,
    })
}

/// How close to JWT expiry we'll proactively refresh.
///
/// Sized for the CLI rather than the daemon. A `statecraft` invocation lives
/// for a second or two, so with the old 120s value against a 24h JWT
/// (`backend/auth.ts`) a given run landed inside the refresh window about 0.1%
/// of the time, and the CLI almost always arrived after true expiry and
/// recovered via a 401 instead. An hour costs at most one extra refresh per day
/// and makes the proactive path fire.
///
/// `botocore` uses a fuller two-tier advisory/mandatory version of this. One
/// tier is enough while a single lease serializes refreshes.
const PROACTIVE_REFRESH_BUFFER: Duration = Duration::from_secs(60 * 60);

/// Sent as `calledBy` on the refresh exchange. `auth:signIn` logs it at INFO,
/// so a deployment's logs show which binary refreshed a session.
const REFRESH_CALLER: &str = concat!("statecraft-rust/", env!("CARGO_PKG_VERSION"));

/// The session is gone server-side: `auth:signIn` returned `{ tokens: null }`,
/// which `server/auth` only does after deleting the session row and every
/// refresh token under it. Terminal by construction: retrying cannot help, and
/// this is the only outcome allowed to reach `auth::mark_expired()`.
///
/// A transport 401, a 5xx or a dropped connection are all recoverable and must
/// never be confused with this. They were, until #248: the old code keyed
/// terminality off the string `"HTTP 401 calling auth:signIn"`, which after the
/// bearer fix above is no longer even reachable for a real expiry.
#[derive(Debug, Clone, Copy)]
pub struct SessionGone;

impl std::fmt::Display for SessionGone {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the session is no longer valid")
    }
}

impl std::error::Error for SessionGone {}

/// True when `err` carries a [`SessionGone`] anywhere in its cause chain.
///
/// Walks the chain rather than inspecting the outermost error because
/// `refresh_tokens`' callers wrap it (`.context("token refresh failed")`), and
/// a downcast of the wrapper alone would silently answer `false`.
pub fn is_session_gone(err: &anyhow::Error) -> bool {
    err.chain().any(|cause| cause.is::<SessionGone>())
}

/// Process-wide refresh serialization. Each `BackendHttpClient` carries its
/// own in-memory token state, but they all share the same on-disk
/// `auth.json`. Without this lock, two clients hitting expired JWTs at the
/// same time can both call `auth:signIn` with the same refresh token. The
/// loser sends a now-rotated token (Backend Auth's 10s reuse window helps,
/// but doesn't cover all races) and gets 401, surfacing as "session
/// expired" to the user even though the session is fine.
///
/// This covers one binary only. The cross-process half, where the tray daemon
/// and a `statecraft` CLI invocation share one `auth.json`, is
/// [`crate::auth_lock`], taken inside this one. See issue #248.
static REFRESH_LOCK: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));

/// Called after a successful token refresh so the caller can persist the new
/// tokens (e.g. rewrite auth.json).
pub type PersistTokensFn = Arc<dyn Fn(&Tokens) + Send + Sync>;

/// Called inside the refresh path so the client can pick up tokens that
/// another in-process client (or a previous run) has written to disk. This
/// avoids a redundant network refresh and, crucially, avoids POSTing a
/// rotated refresh token after a sibling has already swapped it.
pub type LoadTokensFn = Arc<dyn Fn() -> Option<Tokens> + Send + Sync>;

#[derive(Clone)]
pub struct BackendHttpClient {
    base_url: String,
    token: Arc<Mutex<Option<String>>>,
    refresh_token: Arc<Mutex<Option<String>>>,
    on_tokens_updated: Option<PersistTokensFn>,
    on_tokens_load: Option<LoadTokensFn>,
    http: reqwest::Client,
}

impl BackendHttpClient {
    pub fn new(base_url: impl Into<String>) -> Self {
        let mut base = base_url.into();
        while base.ends_with('/') {
            base.pop();
        }
        Self {
            base_url: base,
            token: Arc::new(Mutex::new(None)),
            refresh_token: Arc::new(Mutex::new(None)),
            on_tokens_updated: None,
            on_tokens_load: None,
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .build()
                .expect("reqwest client"),
        }
    }

    pub fn with_token(self, token: impl Into<String>) -> Self {
        *lock_recover(&self.token) = Some(token.into());
        self
    }

    /// Build a client for one-shot CI publishes. The bearer token is passed
    /// inside each mutation's args (see `publish_live_bundle_via_token`)
    /// rather than in an `Authorization` header, so this client carries no
    /// auth state, no refresh token, no persist callbacks. Both refresh paths in
    /// `call` (proactive + 401 retry) short-circuit naturally because
    /// `has_refresh_token()` returns false. Never reads or writes
    /// `~/.statecraft/auth.json`.
    pub fn for_ci(base_url: impl Into<String>) -> Self {
        Self::new(base_url)
    }

    pub fn with_refresh_token(self, rt: Option<String>) -> Self {
        *lock_recover(&self.refresh_token) = rt;
        self
    }

    pub fn with_persist_callback(mut self, cb: PersistTokensFn) -> Self {
        self.on_tokens_updated = Some(cb);
        self
    }

    /// Hook so the refresh path can re-read disk before POSTing. It picks up
    /// tokens written by another in-process client and skips the network
    /// call when our in-memory refresh token is stale. Without this, every
    /// `BackendHttpClient` instance refreshes independently and races.
    pub fn with_load_callback(mut self, cb: LoadTokensFn) -> Self {
        self.on_tokens_load = Some(cb);
        self
    }

    pub fn set_token(&self, token: Option<String>) {
        *lock_recover(&self.token) = token;
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// The session and refresh tokens this client holds, to keep out of text
    /// that leaves this computer. See [`crate::secrets`].
    pub fn secret_values(&self) -> Vec<String> {
        [lock_recover(&self.token).clone(), lock_recover(&self.refresh_token).clone()]
            .into_iter()
            .flatten()
            .collect()
    }

    /// Encode binary bytes in Backend's JSON format.
    pub fn encode_bytes(bytes: &[u8]) -> Value {
        json!({ "$bytes": B64.encode(bytes) })
    }

    /// Decode `{"$bytes": "<base64>"}` back to a Vec<u8>.
    pub fn decode_bytes(v: &Value) -> Result<Vec<u8>> {
        let s = v
            .get("$bytes")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("expected {{\"$bytes\":...}}, got {}", v))?;
        B64.decode(s).context("base64 decode $bytes")
    }

    /// Plain unauthenticated GET against an HTTP route on the same deployment
    /// (e.g. `/api/agent-docs/sync-root`). Used for public endpoints that live
    /// alongside the Backend function endpoints but don't go through the
    /// function-call envelope. Shorter timeout than `call_once`, because
    /// failures here fall back to embedded content and giving up quickly
    /// beats stalling daemon startup.
    pub async fn get_public_json<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
    ) -> Result<T> {
        let url = format!("{}{}", http_actions_base(&self.base_url), path);
        let res = self
            .http
            .get(&url)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .with_context(|| format!("GET {url}"))?;
        let status = res.status();
        let text = res.text().await.context("reading response body")?;
        if !status.is_success() {
            bail!("HTTP {} from GET {url}: {text}", status.as_u16());
        }
        serde_json::from_str(&text)
            .with_context(|| format!("parsing JSON from {url}: {text}"))
    }

    async fn call(&self, endpoint: &str, path: &str, args: Value) -> Result<Value> {
        // Proactive refresh: if the JWT is about to expire (or already has),
        // refresh now so the request goes out with a fresh token instead of
        // hitting a 401 and recovering after the fact. Skipped for the
        // refresh endpoint itself to avoid recursion.
        if path != "auth:signIn"
            && self.has_refresh_token()
            && self.jwt_needs_refresh(PROACTIVE_REFRESH_BUFFER)
        {
            if let Err(err) = self.refresh_tokens().await {
                // Don't bail: the request may work on the existing token
                // (e.g. server clock skew said we needed to refresh when we
                // didn't). The reactive 401 path below still runs.
                tracing::warn!("[backend] proactive refresh failed: {err:#}");
            }
        }

        match self.call_once(endpoint, path, &args).await {
            Err(err) => {
                if is_unauthenticated(&err) && self.has_refresh_token() && path != "auth:signIn"
                {
                    tracing::info!("[backend] 401 on {path}, refreshing token");
                    self.refresh_tokens().await.context("token refresh failed")?;
                    self.call_once(endpoint, path, &args).await
                } else {
                    Err(err)
                }
            }
            ok => ok,
        }
    }

    async fn call_once(&self, endpoint: &str, path: &str, args: &Value) -> Result<Value> {
        let bearer = lock_recover(&self.token).clone();
        self.post_call(endpoint, path, args, bearer).await
    }

    /// A call that deliberately carries no `Authorization` header.
    ///
    /// The refresh exchange is the only caller, and it has to be. Backend
    /// authenticates the request before dispatching to the function
    /// (`public_action_post` does `authenticate(..).await?` ahead of
    /// `execute_public_action`), so an expired-but-validly-signed JWT 401s the
    /// whole request and `auth:signIn` never runs. Attaching the very token
    /// we're trying to replace makes the refresh impossible at exactly the
    /// moment it's needed. That is the second half of issue #248, and why a
    /// CLI left alone for a day could never recover on its own.
    ///
    /// This mirrors `server/auth`'s own client, which routes the refresh
    /// through `unauthenticatedCall`, a brand-new `BackendHttpClient` with auth
    /// never set (`dist/react/index.js:48`), while interactive sign-in/out use
    /// the authenticated path. Sending no bearer is a first-class case
    /// server-side (`Identity::Unknown(None)`) rather than an error. It is also
    /// what RFC 6749 §3.2 describes: the access token is the token endpoint's
    /// output, never an input to it.
    async fn call_once_unauthenticated(
        &self,
        endpoint: &str,
        path: &str,
        args: &Value,
    ) -> Result<Value> {
        self.post_call(endpoint, path, args, None).await
    }

    /// The shared request path. `bearer` is passed explicitly rather than read
    /// from `self` so that the one caller that must not send it can't forget.
    async fn post_call(
        &self,
        endpoint: &str,
        path: &str,
        args: &Value,
        bearer: Option<String>,
    ) -> Result<Value> {
        let url = format!("{}/{}", self.base_url, endpoint);
        let body = json!({
            "path": path,
            "format": "backend_encoded_json",
            "args": [args],
        });

        let mut req = self
            .http
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Backend-Client", BACKEND_CLIENT_HEADER)
            .body(body.to_string());
        if let Some(t) = bearer {
            req = req.header("Authorization", format!("Bearer {t}"));
        }

        let res = req.send().await.context("POST failed")?;
        let status = res.status();
        let text = res.text().await.context("reading response body")?;

        if !status.is_success() {
            bail!("HTTP {} calling {path}: {text}", status.as_u16());
        }
        let resp: Value = serde_json::from_str(&text)
            .with_context(|| format!("parsing JSON response from {path}: {text}"))?;
        match resp.get("status").and_then(Value::as_str) {
            Some("success") => resp
                .get("value")
                .cloned()
                .ok_or_else(|| anyhow!("missing 'value' in success response")),
            Some("error") => {
                // A `BackendError` carries its payload in `errorData` rather than
                // `errorMessage`, which Backend redacts to a bare "Server Error" on
                // production deployments. The payload is the only place the real
                // cause survives the wire, and reading `errorMessage` alone turns
                // every actionable failure (not a member, wrong role, no
                // GitHub install) into "Server Error". Decode it, exactly as the web
                // client does (src/utils/errorMessages.ts).
                if let Some(msg) = resp.get("errorData").and_then(app_error_message) {
                    bail!("{msg}");
                }
                let msg = resp
                    .get("errorMessage")
                    .and_then(Value::as_str)
                    .unwrap_or("(no errorMessage)");
                if msg.contains("extra field `syncVersion`") {
                    bail!(OLD_SERVER_MESSAGE);
                }
                bail!("Backend {path} error: {msg}");
            }
            other => bail!("unexpected status {:?} in response: {text}", other),
        }
    }

    /// Re-read the shared credential file and, if it holds a refresh token
    /// that isn't the one we're carrying, adopt it into our in-memory state
    /// and hand it back.
    ///
    /// `None` means disk agrees with us, or has nothing to say. The caller
    /// should go to the network, or, if it already did and failed, treat that
    /// failure as real. Used from both sides of the POST in [`Self::refresh_tokens`]:
    /// before, to skip a redundant refresh; after, to survive a lost race.
    fn adopt_disk_tokens(&self) -> Option<Tokens> {
        let disk = self.on_tokens_load.as_ref()?()?;
        disk.refresh_token.as_ref()?;
        if disk.refresh_token == *lock_recover(&self.refresh_token) {
            return None;
        }
        *lock_recover(&self.token) = Some(disk.token.clone());
        *lock_recover(&self.refresh_token) = disk.refresh_token.clone();
        Some(disk)
    }

    fn has_refresh_token(&self) -> bool {
        lock_recover(&self.refresh_token)
            .as_ref()
            .is_some_and(|s| !s.is_empty())
    }

    /// Exchange the stored refresh token for a fresh JWT. Updates `self.token`
    /// and invokes the persist callback (if set) so the caller can write the
    /// new tokens to disk.
    ///
    /// Serialized process-wide via [`REFRESH_LOCK`] and across processes via
    /// [`crate::auth_lock`] (issue #248). The order is: in-process mutex,
    /// cross-process lease, re-read disk, POST, persist, drop lease. The sibling
    /// check must happen under the lease; reading it outside is TOCTOU, and
    /// losing that race spends a refresh token that has already been rotated.
    ///
    /// The disk re-read, via the load callback if set, lets a client that
    /// waited on the lock skip the network: the winner has already written the
    /// new pair by the time it releases.
    ///
    /// The POST carries no bearer (see [`Self::call_once_unauthenticated`]),
    /// so it still works once the JWT has expired.
    ///
    /// The failure modes differ. [`SessionGone`] means the server destroyed the
    /// session and nothing can revive it; everything else is transient and the
    /// next invocation should try again. Callers must branch with
    /// [`is_session_gone`], never on message text.
    pub async fn refresh_tokens(&self) -> Result<Tokens> {
        let _guard = REFRESH_LOCK.lock().await;

        // Cross-process lease over `auth.json`, held for the whole read → POST
        // → write cycle. Gated on the persist callback, since that callback means
        // this client writes the shared credential file: `for_ci` clients and
        // bare test clients neither read nor write it and must not queue behind
        // a running tray. `spawn_blocking` because a contended `flock` waits out
        // the winner's network round-trip, which must not park a runtime worker.
        let _lease = if self.on_tokens_updated.is_some() {
            let store = crate::auth::current_store();
            tokio::task::spawn_blocking(move || crate::auth_lock::acquire(store))
                .await
                .ok()
                .flatten()
        } else {
            None
        };

        // Sibling-refresh check: if disk has a refresh token we don't have
        // in memory, adopt it. Two cases this catches:
        //   1. We waited on the lock while a sibling refreshed, so our cached
        //      refresh token is now rotated and would 401 if we POSTed it.
        //   2. The proactive-refresh path fired in two clients at once;
        //      one wins, the other should fall through to the new token.
        if let Some(disk) = self.adopt_disk_tokens() {
            tracing::info!("[backend] adopting refreshed tokens from disk (sibling refreshed)");
            return Ok(disk);
        }

        let rt = lock_recover(&self.refresh_token)
            .clone()
            .ok_or_else(|| anyhow!("no refresh token"))?;
        let v = match self
            .call_once_unauthenticated(
                "api/action",
                "auth:signIn",
                // `calledBy` is logged at INFO by `auth:signIn` itself, so the
                // deployment's logs name which binary refreshed. Debugging #248
                // was materially harder without it.
                &json!({ "refreshToken": rt, "calledBy": REFRESH_CALLER }),
            )
            .await
        {
            Ok(v) => v,
            Err(err) => {
                // A lost race must not be terminal. Re-read disk: if it now
                // holds a different refresh token from the one the server just
                // rejected, a sibling won and its pair is valid, so adopt it
                // and succeed.
                //
                // This arm is only reachable for transport failures (5xx,
                // connection reset). The request no longer carries a bearer, so
                // it cannot 401 on our own expiry, and a dead session comes
                // back as a 200 handled below. Only `SessionGone` reaches
                // `mark_expired()` now.
                //
                // Redundant with the lease above once every process on the
                // machine has it, and still needed until then, because the tray
                // and the CLI are installed and updated separately.
                if let Some(disk) = self.adopt_disk_tokens() {
                    tracing::info!(
                        "[backend] refresh lost a race (sibling rotated the token first); \
                         adopting the winner's tokens instead of failing"
                    );
                    return Ok(disk);
                }
                return Err(err);
            }
        };
        let result: SignInResult = serde_json::from_value(v)?;
        // `auth:signIn` answers a dead session with HTTP 200 and
        // `{ tokens: null }`, never a 401. By then the server has deleted the
        // session row and every refresh token under it, so this is the one
        // terminal outcome and a retry cannot succeed. Typed rather than a
        // message, because three call sites branch on it and string-matching an
        // error that gets `.context()`-wrapped is how the first version got it
        // backwards.
        let tokens = result.tokens.ok_or_else(|| anyhow!(SessionGone))?;
        *lock_recover(&self.token) = Some(tokens.token.clone());
        if let Some(new_rt) = &tokens.refresh_token {
            *lock_recover(&self.refresh_token) = Some(new_rt.clone());
        }
        if let Some(cb) = &self.on_tokens_updated {
            cb(&tokens);
        }
        Ok(tokens)
    }

    /// True when the current JWT expires within `buffer` (or has already
    /// expired, or can't be parsed). Returns false when there's no token at
    /// all: there is nothing to refresh, and the request will fail at the
    /// `Authorization` header step or be unauthenticated by design.
    fn jwt_needs_refresh(&self, buffer: Duration) -> bool {
        let token = match lock_recover(&self.token).clone() {
            Some(t) => t,
            None => return false,
        };
        let exp = match jwt_exp_seconds(&token) {
            Some(exp) => exp,
            // An unparseable token counts as needs-refresh so we don't sit on
            // a malformed JWT forever; the refresh path straightens it out or
            // surfaces a real error.
            None => return true,
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let cutoff = now.saturating_add(buffer.as_secs());
        exp <= cutoff
    }

    pub async fn query(&self, path: &str, args: Value) -> Result<Value> {
        self.call("api/query", path, args).await
    }

    pub async fn mutation(&self, path: &str, args: Value) -> Result<Value> {
        self.call("api/mutation", path, args).await
    }

    pub async fn action(&self, path: &str, args: Value) -> Result<Value> {
        self.call("api/action", path, args).await
    }

    /// Spawn a background WebSocket task against `ws(s)://<base_url>/api/sync`
    /// that subscribes to one or more queries and triggers each item's
    /// [`Notify`] handle whenever the server pushes a reactive invalidation
    /// batch (`<20ms` end-to-end wakeup).
    ///
    /// Reconnects automatically with exponential backoff on disconnects,
    /// refreshes expired JWTs via [`Self::refresh_tokens`], and exits cleanly
    /// as soon as `stop.notify_waiters()` fires.
    ///
    /// Prefer [`SyncWsMultiplexer`] when multiple engines share the same server
    /// session so all subscriptions multiplex over a single `/api/sync` socket.
    pub fn spawn_query_wake_listener(
        &self,
        subs: Vec<QueryWakeSubscription>,
        stop: Arc<Notify>,
    ) {
        if subs.is_empty() {
            return;
        }
        let mux = SyncWsMultiplexer::start(self.clone(), None);
        let handles: Vec<SyncSubHandle> = subs
            .into_iter()
            .map(|sub| mux.subscribe(sub.path, sub.args, sub.wake))
            .collect();
        tokio::spawn(async move {
            stop.notified().await;
            drop(handles);
            mux.stop();
        });
    }

    /// Spawn a background binary Yjs room client against `ws(s)://<base_url>/api/yjs/<project_id>`.
    ///
    /// Receives live changes (`0x02 || update`) from `YDocRoomManager` and
    /// applies them to `doc`. It sends no changes. `room_active` is true while
    /// it is connected. `server_behind` is told when the server's document has
    /// fewer changes than `doc`.
    pub fn spawn_yjs_room_client(
        &self,
        project_id: String,
        client_id: String,
        doc: Arc<yrs::Doc>,
        remote_origin: &'static [u8],
        room_active: Arc<std::sync::atomic::AtomicBool>,
        generation: Arc<Mutex<Option<String>>>,
        stale: Arc<std::sync::atomic::AtomicBool>,
        server_behind: Arc<Notify>,
        stop: Arc<Notify>,
    ) {
        use std::sync::atomic::Ordering;
        use yrs::updates::decoder::Decode;
        use yrs::updates::encoder::Encode;
        use yrs::{ReadTxn, StateVector, Transact, Update};

        let Some(ws_url) = ws_yjs_room_url(&self.base_url, &project_id) else {
            return;
        };
        let client = self.clone();
        tokio::spawn(async move {
            let stop_fut = stop.notified();
            tokio::pin!(stop_fut);

            let mut backoff_ms: u64 = 1_000;
            // Set when the room rejects the token, so the next attempt refreshes
            // it first instead of retrying the same rejected token forever.
            let mut force_refresh = false;
            // The room told this doc its log generation is gone (a reset). The
            // doc must never be merged again: stop and let the engine restart.
            let mark_stale = |room_active: &Arc<std::sync::atomic::AtomicBool>| {
                stale.store(true, Ordering::Relaxed);
                room_active.store(false, Ordering::Relaxed);
            };

            loop {
                room_active.store(false, Ordering::Relaxed);
                if stale.load(Ordering::Relaxed) {
                    return;
                }

                if client.has_refresh_token()
                    && (force_refresh || client.jwt_needs_refresh(PROACTIVE_REFRESH_BUFFER))
                {
                    force_refresh = false;
                    if let Err(err) = client.refresh_tokens().await {
                        if is_session_gone(&err) {
                            return;
                        }
                    }
                }

                let connect_res = tokio::select! {
                    _ = &mut stop_fut => return,
                    res = tokio::time::timeout(Duration::from_secs(10), connect_async(&ws_url)) => res,
                };

                let mut ws = match connect_res {
                    Ok(Ok((stream, _resp))) => stream,
                    _ => {
                        tokio::select! {
                            _ = &mut stop_fut => return,
                            _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                        }
                        backoff_ms = (backoff_ms.saturating_mul(2)).min(30_000);
                        continue;
                    }
                };

                let current_token = lock_recover(&client.token).clone();
                let current_generation = lock_recover(&generation).clone();
                let mut auth_msg = json!({
                    "type": "auth",
                    "token": current_token,
                    "syncVersion": SYNC_VERSION,
                    "clientId": client_id,
                    "reqId": 1,
                });
                if let Some(gen) = &current_generation {
                    auth_msg["generation"] = json!(gen);
                }
                let mut auth_ok = false;
                if ws
                    .send(Message::Text(auth_msg.to_string().into()))
                    .await
                    .is_ok()
                {
                    match wait_for_ws_auth_reply(&mut ws, &mut stop_fut).await {
                        WsAuthOutcome::Stopped => return,
                        WsAuthOutcome::Ack => auth_ok = true,
                        WsAuthOutcome::Reset => {
                            mark_stale(&room_active);
                            let _ = ws.close(None).await;
                            return;
                        }
                        WsAuthOutcome::Rejected => {
                            if client.has_refresh_token() {
                                match client.refresh_tokens().await {
                                    Ok(fresh) => {
                                        let mut retry = json!({
                                            "type": "auth",
                                            "token": fresh.token,
                                            "syncVersion": SYNC_VERSION,
                                            "clientId": client_id,
                                            "reqId": 2,
                                        });
                                        if let Some(gen) = &current_generation {
                                            retry["generation"] = json!(gen);
                                        }
                                        if ws
                                            .send(Message::Text(retry.to_string().into()))
                                            .await
                                            .is_ok()
                                        {
                                            match wait_for_ws_auth_reply(&mut ws, &mut stop_fut)
                                                .await
                                            {
                                                WsAuthOutcome::Stopped => return,
                                                WsAuthOutcome::Ack => auth_ok = true,
                                                WsAuthOutcome::Reset => {
                                                    mark_stale(&room_active);
                                                    let _ = ws.close(None).await;
                                                    return;
                                                }
                                                _ => {}
                                            }
                                        }
                                    }
                                    Err(err) if is_session_gone(&err) => return,
                                    Err(_) => {}
                                }
                            }
                        }
                        WsAuthOutcome::Disconnected => {}
                    }
                }

                if !auth_ok {
                    tokio::select! {
                        _ = &mut stop_fut => return,
                        _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                    }
                    backoff_ms = (backoff_ms.saturating_mul(2)).min(30_000);
                    continue;
                }

                // Send Sync Step 1 (`0x01 || local_state_vector`).
                let local_sv = doc.transact().state_vector().encode_v1();
                let mut step1 = Vec::with_capacity(1 + local_sv.len());
                step1.push(0x01);
                step1.extend_from_slice(&local_sv);
                if ws.send(Message::Binary(step1.into())).await.is_err() {
                    continue;
                }

                backoff_ms = 1_000;
                room_active.store(true, Ordering::Relaxed);

                let mut ping_interval = tokio::time::interval(Duration::from_secs(30));
                ping_interval.tick().await;

                loop {
                    tokio::select! {
                        _ = &mut stop_fut => {
                            room_active.store(false, Ordering::Relaxed);
                            let _ = ws.close(None).await;
                            return;
                        }
                        _ = ping_interval.tick() => {
                            if client.has_refresh_token()
                                && client.jwt_needs_refresh(PROACTIVE_REFRESH_BUFFER)
                            {
                                if let Ok(fresh) = client.refresh_tokens().await {
                                    let reauth = json!({
                                        "type": "auth",
                                        "token": fresh.token,
                                        "syncVersion": SYNC_VERSION,
                                        "clientId": client_id,
                                    });
                                    let _ = ws.send(Message::Text(reauth.to_string().into())).await;
                                }
                            }
                            let ping = json!({ "type": "ping" });
                            if ws.send(Message::Text(ping.to_string().into())).await.is_err() {
                                break;
                            }
                        }
                        maybe_msg = ws.next() => {
                            match maybe_msg {
                                Some(Ok(Message::Binary(bytes))) => {
                                    if bytes.is_empty() {
                                        continue;
                                    }
                                    let opcode = bytes[0];
                                    let payload = &bytes[1..];
                                    if opcode == 0x01 {
                                        let sv = if payload.is_empty() {
                                            StateVector::default()
                                        } else {
                                            match StateVector::decode_v1(payload) {
                                                Ok(sv) => sv,
                                                Err(_) => continue,
                                            }
                                        };
                                        // Only the server changes this document, so
                                        // there is nothing to send. If the server
                                        // has less, it may be an older copy.
                                        let here = doc.transact().state_vector();
                                        if !crate::project_files::has_all(&sv, &here) {
                                            server_behind.notify_one();
                                        }
                                    } else if opcode == 0x02 && !payload.is_empty() {
                                        if let Ok(update) = Update::decode_v1(payload) {
                                            let mut tx = doc.transact_mut_with(remote_origin);
                                            if let Err(err) = tx.apply_update(update) {
                                                tracing::warn!("[sync:{project_id}] a live change could not be applied: {err}");
                                            }
                                        }
                                    }
                                }
                                Some(Ok(Message::Text(txt))) => {
                                    if let Ok(v) = serde_json::from_str::<Value>(txt.as_str()) {
                                        match v.get("type").and_then(Value::as_str) {
                                            Some("reset") => {
                                                mark_stale(&room_active);
                                                let _ = ws.close(None).await;
                                                return;
                                            }
                                            Some("authError") => {
                                                let reason = v.get("reason").and_then(Value::as_str);
                                                if !matches!(
                                                    reason,
                                                    Some("forbidden") | Some("project_deleted") | Some("project_in_trash")
                                                ) {
                                                    force_refresh = true;
                                                }
                                                break;
                                            }
                                            _ => {}
                                        }
                                    }
                                }
                                Some(Ok(Message::Ping(p))) => {
                                    if ws.send(Message::Pong(p)).await.is_err() {
                                        break;
                                    }
                                }
                                Some(Ok(Message::Close(frame))) => {
                                    // 4000: the log was reset and this doc is stale.
                                    if frame.as_ref().map(|f| u16::from(f.code)) == Some(4000) {
                                        mark_stale(&room_active);
                                        return;
                                    }
                                    break;
                                }
                                None | Some(Err(_)) => {
                                    break;
                                }
                                _ => {}
                            }
                        }
                    }
                }

                room_active.store(false, Ordering::Relaxed);
                tokio::select! {
                    _ = &mut stop_fut => return,
                    _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                }
                backoff_ms = (backoff_ms.saturating_mul(2)).min(30_000);
            }
        });
    }

    /// Download a file Statecraft stores, such as an image, from the address
    /// a query returned. Refuses a body larger than `max_bytes`.
    pub async fn download(&self, url: &str, max_bytes: usize) -> Result<Vec<u8>> {
        let mut res = self
            .http
            .get(url)
            .send()
            .await
            .with_context(|| format!("downloading {url}"))?;
        if !res.status().is_success() {
            bail!("downloading {url}: HTTP {}", res.status());
        }
        let mut out = Vec::new();
        while let Some(chunk) = res.chunk().await.with_context(|| format!("downloading {url}"))? {
            if out.len() + chunk.len() > max_bytes {
                bail!("downloading {url}: the file is larger than {max_bytes} bytes");
            }
            out.extend_from_slice(&chunk);
        }
        Ok(out)
    }

    /* ----- typed wrappers for the five calls we need ----- */

    pub async fn sign_in_password(
        &self,
        email: &str,
        password: &str,
        flow: SignInFlow,
    ) -> Result<SignInResult> {
        let flow_str = match flow {
            SignInFlow::SignIn => "signIn",
            SignInFlow::SignUp => "signUp",
        };
        let v = self
            .action(
                "auth:signIn",
                json!({
                    "provider": "password",
                    "params": { "email": email, "password": password, "flow": flow_str },
                }),
            )
            .await?;
        serde_json::from_value(v).context("parsing signIn response")
    }

    /// Sign in as the single user of a local install (`backend/localUser.ts`).
    /// `secret` is the per-install sign-in secret the local launcher reports
    /// on its `ready` line; the provider refuses without it.
    pub async fn sign_in_local(&self, secret: &str) -> Result<SignInResult> {
        let v = self
            .action(
                "auth:signIn",
                json!({ "provider": "local-user", "params": { "secret": secret } }),
            )
            .await?;
        serde_json::from_value(v).context("parsing signIn response (local-user)")
    }

    /// Submit the numeric OTP the server emailed when `sign_in_password`
    /// returned `tokens: None`. The Password provider's `email-verification`
    /// flow takes `{ email, code }` and completes the sign-in.
    pub async fn verify_email_code(
        &self,
        email: &str,
        code: &str,
    ) -> Result<SignInResult> {
        let v = self
            .action(
                "auth:signIn",
                json!({
                    "provider": "password",
                    "params": { "email": email, "code": code, "flow": "email-verification" },
                }),
            )
            .await?;
        serde_json::from_value(v).context("parsing signIn response (email-verification)")
    }

    /// Mint a one-shot desktop-auth ticket bound to `challenge`, on behalf of
    /// whoever this client is signed in as.
    ///
    /// Server-side this needs only a signed-in user (`backend/desktopAuth.ts`),
    /// which lets one local client bootstrap a session for the other without a
    /// browser (see [`crate::auth::provision_from`]). The browser sign-in page
    /// calls the same mutation after the user clicks "Authorize".
    pub async fn mint_desktop_ticket(&self, challenge: &str) -> Result<String> {
        let v = self
            .mutation("desktopAuth:mintTicket", json!({ "challenge": challenge }))
            .await?;
        v.get("ticketId")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| anyhow!("mintTicket returned no ticketId: {v}"))
    }

    /// Exchange a PKCE-style desktop-auth ticket for a fresh session. The
    /// server-side `desktop-ticket` BackendCredentials provider validates the
    /// (ticketId, codeVerifier) pair against a `desktopAuthTickets` row and,
    /// on success, lets `server/auth` issue a new session, so this
    /// returns the same `SignInResult` shape as a normal password sign-in.
    pub async fn redeem_desktop_ticket(
        &self,
        ticket_id: &str,
        code_verifier: &str,
    ) -> Result<SignInResult> {
        let v = self
            .action(
                "auth:signIn",
                json!({
                    "provider": "desktop-ticket",
                    "params": { "ticketId": ticket_id, "codeVerifier": code_verifier },
                }),
            )
            .await?;
        serde_json::from_value(v).context("parsing signIn response (desktop-ticket)")
    }

    pub async fn list_accessible_projects(&self) -> Result<Vec<ProjectSummary>> {
        let v = self
            .query("projects:listAllAccessible", json!({ "syncVersion": SYNC_VERSION }))
            .await?;
        serde_json::from_value(v).context("parsing listAllAccessible")
    }

    /// The server's ID, which sync stores beside each folder link.
    pub async fn server_id(&self) -> Result<String> {
        let v = self.query("sync:serverInfo", json!({ "syncVersion": SYNC_VERSION })).await?;
        v.get("serverId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .ok_or_else(|| anyhow!("sync:serverInfo: no server ID in {v}"))
    }

    pub async fn list_yjs_update_ids(
        &self,
        project_id: &str,
        since: Option<f64>,
    ) -> Result<Vec<UpdateMeta>> {
        let mut args = json!({ "projectId": project_id, "syncVersion": SYNC_VERSION });
        if let Some(ts) = since {
            args["since"] = json!(ts);
        }
        let v = self.query("yjsUpdates:listIdsForProject", args).await?;
        serde_json::from_value(v).context("parsing listIdsForProject")
    }

    pub async fn get_yjs_bytes(&self, ids: &[String]) -> Result<Vec<UpdateBytesRow>> {
        // Backend caps a single function execution at 16 MB of reads, and each
        // `yjsUpdates` row's `bytes` is up to ~1 MB. Fetching a heavily-edited
        // project's whole history in one `getBytes` call (the cold-start case)
        // trips "Too many bytes read in a single function execution" and kills
        // the sync engine for that project, so it never attends and the editor
        // shows "Local sync disabled" for it (hit on the marketing-pages dogfood
        // while verifying #190). Fan the id list out across chunks of 8
        // (~8 MB/call), mirroring the editor's `YJS_BYTES_CHUNK_SIZE`
        // (`src/collab/chunk.ts`). If the server's own byte-budget guardrail
        // omits ids from a chunk, they stay unapplied and are re-requested on
        // the next poll, so a short chunk self-heals.
        const YJS_BYTES_CHUNK_SIZE: usize = 8;
        let mut rows = Vec::with_capacity(ids.len());
        for slice in ids.chunks(YJS_BYTES_CHUNK_SIZE) {
            let v = self
                .query("yjsUpdates:getBytes", json!({ "ids": slice, "syncVersion": SYNC_VERSION }))
                .await?;
            let arr = v
                .as_array()
                .ok_or_else(|| anyhow!("getBytes: expected array, got {v}"))?;
            for item in arr {
                let id = item
                    .get("_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("getBytes: row missing _id"))?
                    .to_string();
                let client_id = item
                    .get("clientId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("getBytes: row missing clientId"))?
                    .to_string();
                let kind = item
                    .get("kind")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("getBytes: row missing kind"))?
                    .to_string();
                let bytes_val = item
                    .get("bytes")
                    .ok_or_else(|| anyhow!("getBytes: row missing bytes"))?;
                let bytes = Self::decode_bytes(bytes_val)?;
                rows.push(UpdateBytesRow {
                    id,
                    client_id,
                    kind,
                    bytes,
                });
            }
        }
        Ok(rows)
    }

    /// What happened to projects that the project list leaves out, in the order
    /// asked. See `backend/sync.ts`.
    pub async fn project_states(&self, ids: &[String]) -> Result<Vec<ProjectState>> {
        let mut states = Vec::with_capacity(ids.len());
        for ids in ids.chunks(200) {
            let args = json!({ "projectIds": ids, "syncVersion": SYNC_VERSION });
            let v = self.query("sync:projectStates", args).await?;
            let rows = v.as_array().context("projectStates: expected a list")?;
            for (id, row) in ids.iter().zip(rows) {
                if row["id"].as_str() != Some(id) {
                    bail!("projectStates: the answer is for another project");
                }
                states.push(match row["state"].as_str() {
                    Some("live") => ProjectState::Live,
                    Some("trash") => ProjectState::Trash,
                    Some("deleted") => ProjectState::Deleted(
                        row.get("stateVector").map(Self::decode_bytes).transpose()?,
                    ),
                    _ => ProjectState::Unknown,
                });
            }
        }
        if states.len() != ids.len() {
            bail!("projectStates: the server answered {} of {}", states.len(), ids.len());
        }
        Ok(states)
    }

    /// Move projects and frames to Trash because their folders and files were
    /// deleted. `frames` has `(project ID, frame ID)`. See `backend/sync.ts`.
    pub async fn delete_items(
        &self,
        batch_id: &str,
        workspace_id: &str,
        projects: &[String],
        frames: &[(String, String)],
    ) -> Result<DeletedItems> {
        let frames: Vec<Value> =
            frames.iter().map(|(p, f)| json!({ "projectId": p, "frameId": f })).collect();
        let args = json!({
            "batchId": batch_id,
            "workspaceId": workspace_id,
            "projectIds": projects,
            "frames": frames,
            "syncVersion": SYNC_VERSION,
        });
        let v = self.mutation("sync:deleteItems", args).await?;
        let text = |v: &Value| v.as_str().map(str::to_string).context("deleteItems: expected text");
        let list = |key: &str| v[key].as_array().with_context(|| format!("deleteItems: no {key}"));
        Ok(DeletedItems {
            repeated: v["repeated"].as_bool().context("deleteItems: repeated")?,
            projects: list("projectIds")?.iter().map(text).collect::<Result<_>>()?,
            frames: list("frames")?
                .iter()
                .map(|f| Ok((text(&f["projectId"])?, text(&f["frameId"])?)))
                .collect::<Result<_>>()?,
            state_vectors: list("stateVectors")?
                .iter()
                .map(|s| Ok((text(&s["projectId"])?, Self::decode_bytes(&s["stateVector"])?)))
                .collect::<Result<_>>()?,
        })
    }

    /// Send edits made in a project's files. See `backend/sync.ts`.
    pub async fn apply_edits(
        &self,
        project_id: &str,
        generation: Option<&str>,
        edits: &[crate::project_files::Edit],
    ) -> Result<AppliedEdits> {
        let args = json!({
            "projectId": project_id,
            "syncVersion": SYNC_VERSION,
            "generation": generation,
            // The server uses this to correct the file times.
            "sentAt": SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |d| d.as_millis() as u64),
            "edits": edits,
        });
        let v = self.mutation("sync:applyEdits", args).await?;
        let state_vector = v.get("stateVector").context("applyEdits: no stateVector")?;
        Ok(AppliedEdits {
            statuses: serde_json::from_value(v["statuses"].clone()).context("applyEdits: statuses")?,
            state_vector: Self::decode_bytes(state_vector)?,
        })
    }

    /// The project's current Yjs log generation (its oldest row id), or `None`
    /// for an empty log or a project this account cannot read.
    pub async fn yjs_generation(&self, project_id: &str) -> Result<Option<String>> {
        let v = self
            .query(
                "yjsUpdates:latestWatermarkForProject",
                json!({ "projectId": project_id, "syncVersion": SYNC_VERSION }),
            )
            .await?;
        Ok(v.get("generation").and_then(Value::as_str).map(str::to_string))
    }

    pub async fn seed_yjs_if_empty(
        &self,
        project_id: &str,
        client_id: &str,
        bytes: &[u8],
    ) -> Result<SeedResult> {
        let v = self
            .mutation(
                "yjsUpdates:seedIfEmpty",
                json!({
                    "projectId": project_id,
                    "clientId": client_id,
                    "bytes": Self::encode_bytes(bytes),
                    "syncVersion": SYNC_VERSION,
                }),
            )
            .await?;
        serde_json::from_value(v).context("parsing seedIfEmpty response")
    }

    /// Server-side seed: the Backend mutation reads `projects.body`, encodes it
    /// into y.js update bytes using the same encoder the browser runs, and
    /// writes one snapshot row to `yjsUpdates`, but only when the table is
    /// empty for this project. Idempotent.
    ///
    /// The daemon calls this on first `SyncEngine::start` for projects whose
    /// `yjsUpdates` table is empty (CLI-created projects, until the
    /// bidirectional sync fix in `plans/`). Without it, a project would sit
    /// unmaterialised until a browser opened it, leaving `_order.json` at `[]`
    /// indefinitely.
    pub async fn seed_yjs_from_body_if_empty(&self, project_id: &str) -> Result<SeedResult> {
        let v = self
            .mutation(
                "projects:seedYjsFromBodyIfEmpty",
                json!({ "projectId": project_id }),
            )
            .await?;
        serde_json::from_value(v).context("parsing seedYjsFromBodyIfEmpty response")
    }

    /// Tier-1 presence ping. Without this the browser's useProjectYDoc treats
    /// itself as solo and never subscribes to live yjsUpdates, so our appends
    /// only show after a refresh.
    pub async fn attendance_ping(&self, project_id: &str, session_id: &str) -> Result<()> {
        self.mutation(
            "attendance:ping",
            json!({ "projectId": project_id, "sessionId": session_id }),
        )
        .await?;
        Ok(())
    }

    /// Workspace-scoped presence ping. The project-scoped `attendance_ping`
    /// only fires once per `SyncEngine`; a workspace with zero projects has
    /// no engines and would otherwise never appear in `daemonsForWorkspace`,
    /// leaving the Design Systems page stuck on "Local sync disabled" even
    /// when DS sync is healthy. Called from the workspace engine's ping loop.
    pub async fn attendance_ping_workspace(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<()> {
        self.mutation(
            "attendance:pingWorkspace",
            json!({ "workspaceId": workspace_id, "sessionId": session_id }),
        )
        .await?;
        Ok(())
    }

    pub async fn attendance_leave(&self, session_id: &str) -> Result<()> {
        self.mutation(
            "attendance:leave",
            json!({ "sessionId": session_id }),
        )
        .await?;
        Ok(())
    }

    pub async fn list_design_systems_for_workspace(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<DesignSystemRow>> {
        let v = self
            .query(
                "designSystems:listForWorkspace",
                json!({ "workspaceId": workspace_id }),
            )
            .await?;
        serde_json::from_value(v).context("parsing listForWorkspace")
    }

    /// Cheap meta-only listing, paired with `get_design_systems_yaml_by_ids`
    /// to avoid re-downloading yaml bodies on every idle poll.
    pub async fn list_design_systems_meta_for_workspace(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<DesignSystemMeta>> {
        let v = self
            .query(
                "designSystems:listMetaForWorkspace",
                json!({ "workspaceId": workspace_id }),
            )
            .await?;
        serde_json::from_value(v).context("parsing listMetaForWorkspace")
    }

    pub async fn get_design_systems_yaml_by_ids(
        &self,
        ids: &[String],
    ) -> Result<Vec<DesignSystemRow>> {
        let v = self
            .query("designSystems:getYamlByIds", json!({ "ids": ids }))
            .await?;
        serde_json::from_value(v).context("parsing getYamlByIds")
    }

    pub async fn update_design_system(
        &self,
        design_system_id: &str,
        name: Option<&str>,
        yaml: Option<&str>,
    ) -> Result<()> {
        let mut args = json!({ "designSystemId": design_system_id });
        if let Some(n) = name {
            args["name"] = json!(n);
        }
        if let Some(y) = yaml {
            args["yaml"] = json!(y);
        }
        self.mutation("designSystems:update", args).await?;
        Ok(())
    }

    /// Publish a [`DesignSystemStatus`] for a DS row. Used by the CLI
    /// import flow, the tray watcher, and the periodic health check.
    /// The Backend-side `updateStatus` handler drops the write if it's
    /// older than the existing row's `checkedAt`, so a late poll won't
    /// clobber a fresh resolver result written by the browser.
    pub async fn update_design_system_status(
        &self,
        design_system_id: &str,
        status: &DesignSystemStatus,
    ) -> Result<()> {
        self.mutation(
            "designSystems:updateStatus",
            json!({
                "designSystemId": design_system_id,
                "status": status,
            }),
        )
        .await?;
        Ok(())
    }

    /// Push a build-state update for a `kind: live` DS row. Called by the
    /// daemon's `run_live_build` at four discrete moments: build start,
    /// phase transition (build → publish), terminal-ok, terminal-failed.
    /// The CLI's `--wait` verbs poll [`get_design_system_meta_by_slug`]
    /// against the same row.
    ///
    /// The mutation is fire-and-forget from the daemon's perspective: a
    /// network failure here doesn't stop the build, it just means a
    /// future poll won't see the latest phase. Callers log+swallow.
    pub async fn record_build_state(
        &self,
        design_system_id: &str,
        update: BuildStateUpdate<'_>,
    ) -> Result<()> {
        self.mutation(
            "designSystems:recordBuildState",
            json!({
                "designSystemId": design_system_id,
                "update": update.to_json(),
            }),
        )
        .await?;
        Ok(())
    }

    /// Token-authed sibling of [`record_build_state`]. Not wired into the
    /// CI publish path yet (see the plan's "Follow-ups"), but plumbed
    /// here so we don't need a schema migration to enable it.
    #[allow(dead_code)]
    pub async fn record_build_state_via_token(
        &self,
        token: &str,
        design_system_id: &str,
        update: BuildStateUpdate<'_>,
    ) -> Result<()> {
        self.mutation(
            "designSystems:recordBuildStateViaToken",
            json!({
                "token": token,
                "designSystemId": design_system_id,
                "update": update.to_json(),
            }),
        )
        .await?;
        Ok(())
    }

    /// Record, or clear with `None`, the dev server the daemon runs for a
    /// design system. Running records let the canvas load frames from the
    /// server; failed records and warnings appear on the settings page.
    pub async fn set_dev_server(
        &self,
        design_system_id: &str,
        record: Option<&crate::importer::dev_server::DevServerRecord>,
    ) -> Result<()> {
        use crate::importer::dev_server::DevServerRecord;
        let legacy_running = |info: &crate::importer::dev_server::DevServerInfo, started_at_ms: f64| {
            json!({
                "origin": info.origin,
                "entry": info.entry,
                "peers": info.peers.iter().map(|(s, p)| json!({ "specifier": s, "path": p })).collect::<Vec<_>>(),
                "preambles": info.preambles,
                "startedAtMs": started_at_ms,
            })
        };
        let dev_server = record.map(|r| match r {
            DevServerRecord::Running { info, started_at_ms } => {
                let mut obj = legacy_running(info, *started_at_ms);
                // Omit `status` when there are no warnings so older Backend
                // servers accept clean starts without a retry.
                if !info.warnings.is_empty() {
                    obj["status"] = json!("running");
                    obj["warnings"] = json!(info.warnings);
                }
                obj
            }
            DevServerRecord::Failed { failure, started_at_ms } => {
                let mut err = json!({
                    "title": failure.error.title,
                    "detail": failure.error.detail,
                });
                if let Some(suggestion) = &failure.error.suggestion {
                    err["suggestion"] = json!(suggestion);
                }
                let mut obj = json!({
                    "status": "failed",
                    "startedAtMs": started_at_ms,
                    "error": err,
                });
                if !failure.warnings.is_empty() {
                    obj["warnings"] = json!(failure.warnings);
                }
                obj
            }
        });
        let machine_id = crate::auth::machine_id().ok();
        let make_args = |ds_val: serde_json::Value| {
            let mut args = json!({ "designSystemId": design_system_id, "devServer": ds_val });
            if let Some(id) = &machine_id {
                args["machineId"] = json!(id);
            }
            args
        };
        match self.mutation("designSystems:setDevServer", make_args(json!(dev_server))).await {
            Ok(_) => Ok(()),
            Err(err) => {
                let msg = format!("{err:#}");
                if record.is_some() && (msg.contains("ArgumentValidationError") || msg.contains("Validator error")) {
                    let fallback = match record {
                        Some(DevServerRecord::Running { info, started_at_ms }) => json!(legacy_running(info, *started_at_ms)),
                        _ => serde_json::Value::Null,
                    };
                    self.mutation("designSystems:setDevServer", make_args(fallback)).await?;
                    return Ok(());
                }
                Err(err)
            }
        }
    }

    /// Slim polling target for `statecraft live status --wait`. Returns
    /// `None` when (workspace, slug) doesn't resolve; the CLI maps this to
    /// exit code 3.
    pub async fn get_design_system_meta_by_slug(
        &self,
        workspace_id: &str,
        slug: &str,
    ) -> Result<Option<DesignSystemMetaSlim>> {
        let v = self
            .query(
                "designSystems:getMetaBySlug",
                json!({ "workspaceId": workspace_id, "slug": slug }),
            )
            .await?;
        if v.is_null() {
            return Ok(None);
        }
        serde_json::from_value(v)
            .context("parsing getMetaBySlug response")
            .map(Some)
    }

    /// Daemon-side parse-error writer for `stateRenderStatus`. Paired with
    /// the browser's `report` mutation (which owns the `runtimeError`
    /// slot); the daemon's Layer 1 check (`state_status::validate_state`)
    /// owns the `parseError` slot via this endpoint. Pass `parse_error:
    /// None` to clear the daemon's parse error (e.g. after the JSX starts
    /// parsing cleanly again).
    pub async fn report_state_render_parse(
        &self,
        project_id: &str,
        state_id: &str,
        parse_error: Option<&StateRenderParseErrorPayload>,
        client_version: &str,
    ) -> Result<()> {
        let parse_value = match parse_error {
            Some(p) => serde_json::to_value(p).context("serialising parseError")?,
            None => Value::Null,
        };
        self.mutation(
            "stateRenderStatus:reportParse",
            json!({
                "projectId": project_id,
                "stateId": state_id,
                "parseError": parse_value,
                "clientVersion": client_version,
            }),
        )
        .await?;
        Ok(())
    }

    /// Fetch state-render-status rows for a project + a heartbeat that
    /// tells the daemon whether anyone has the project open in a browser.
    /// Used by the per-project state-status loop to merge runtime errors
    /// into `_status.md`. Pass `since_ms` for incremental polls; pass
    /// `None` on the first poll of a freshly started engine.
    pub async fn list_state_render_status_for_project(
        &self,
        project_id: &str,
        since_ms: Option<f64>,
    ) -> Result<StateRenderStatusList> {
        let mut args = json!({ "projectId": project_id });
        if let Some(ts) = since_ms {
            args["sinceMs"] = json!(ts);
        }
        let v = self
            .query("stateRenderStatus:listForProject", args)
            .await?;
        serde_json::from_value(v).context("parsing stateRenderStatus:listForProject")
    }

    /// Whether a browser currently has this project open (any `presence`
    /// row seen in the last 60s). Polled on the slow attendance cadence to
    /// drive the `_status.md` "runtime fresh from canvas" footer, kept
    /// separate from `list_state_render_status_for_project` so that hot
    /// poll stays cacheable (the `presence` table churns ~1×/sec).
    pub async fn project_has_fresh_presence(&self, project_id: &str) -> Result<bool> {
        let v = self
            .query("presence:freshnessForProject", json!({ "projectId": project_id }))
            .await?;
        let parsed: PresenceFreshness =
            serde_json::from_value(v).context("parsing presence:freshnessForProject")?;
        Ok(parsed.fresh)
    }

    /// Returns the list of workspaces the signed-in user belongs to. Used by
    /// `statecraft live register` and the wizard's workspace picker.
    pub async fn list_my_workspaces(&self) -> Result<Vec<WorkspaceSummary>> {
        let v = self.query("workspaces:list", json!({})).await?;
        serde_json::from_value(v).context("parsing workspaces:list")
    }

    // -------------------------------------------------------------------------
    // Journey import — CLI front-end to the cloud journey-worker. These methods
    // all hit the same user-auth-gated mutations the editor uses. None of them
    // need the worker's service token.
    // -------------------------------------------------------------------------

    /// Trigger a journey-import run. `targeted_journey` set → single-shot
    /// (agent skips survey and builds the named journey). Omitted → survey
    /// mode (agent enumerates candidate journeys and lands in
    /// `awaiting_pick`). `coding_agent` is the name of the user's coding
    /// agent, given only when Statecraft has no Anthropic key. The server
    /// then hands the survey and build to that agent.
    #[allow(clippy::too_many_arguments)]
    pub async fn journey_create(
        &self,
        workspace_id: &str,
        design_system_id: &str,
        framework: &str,
        source: &AgentImportSource<'_>,
        targeted_journey: Option<(&str, &str)>,
        coding_agent: Option<&str>,
    ) -> Result<String> {
        let repo_source = build_agent_repo_source(source);
        let mut args = serde_json::Map::new();
        args.insert("workspaceId".into(), json!(workspace_id));
        args.insert("designSystemId".into(), json!(design_system_id));
        args.insert("framework".into(), json!(framework));
        args.insert("repoSource".into(), Value::Object(repo_source));
        if let Some((name, summary)) = targeted_journey {
            args.insert(
                "targetedJourney".into(),
                json!({ "name": name, "summary": summary }),
            );
        }
        if let Some(agent) = coding_agent {
            args.insert("codingAgent".into(), json!(agent));
        }
        let v = self
            .mutation("journeyImports:create", Value::Object(args))
            .await?;
        let run_id = v
            .get("runId")
            .and_then(|x| x.as_str())
            .ok_or_else(|| anyhow!("journeyImports:create did not return runId"))?;
        Ok(run_id.to_string())
    }

    /// Folder import (issue #223): authorize this signed-in user's daemon to
    /// serve files for a `kind:'folder'` run. Mints a fresh rendezvous secret
    /// (Backend stores only its hash) and returns it plus the relay endpoint;
    /// the daemon presents the secret to the relay to prove it owns the serve
    /// side of this run. User-JWT gated + run-ownership checked server-side.
    ///
    /// `run_kind` selects the run table. Every one of these exposes an
    /// identical `authorizeFolderServe` mutation returning the same grant
    /// shape, so only the name differs.
    ///
    /// An unknown kind is an error rather than a fallback. This was `if kind ==
    /// "designSystem" { … } else { journey }`, which worked with two kinds and
    /// broke with four: a typo, or a new kind added on the TS side, would
    /// silently authorize against the journey table, fail the ownership check
    /// with a confusing message, and look like a relay bug.
    pub async fn authorize_folder_serve(
        &self,
        run_id: &str,
        run_kind: &str,
    ) -> Result<FolderServeGrant> {
        let mutation = folder_serve_mutation(run_kind)?;
        let v = self
            .mutation(mutation, json!({ "runId": run_id }))
            .await?;
        serde_json::from_value(v).context("parsing authorizeFolderServe result")
    }

    /// Whether this deployment runs in Local mode (`LOCAL_SINGLE_USER=1`). The
    /// server says so through the public `signInOptions:get` query. A missing
    /// field reads as `false`, so a team server is never sent a local path.
    pub async fn local_single_user(&self) -> Result<bool> {
        let v = self.query("signInOptions:get", json!({})).await?;
        Ok(v.get("localSingleUser").and_then(|x| x.as_bool()).unwrap_or(false))
    }

    /// Local mode only: record the folder's canonical path on the run, so the
    /// worker on this machine reads the folder directly instead of through the
    /// relay. `apply_dir` is the write-back mailbox, sent for `componentApply`
    /// only. Callers check [`Self::local_single_user`] first.
    pub async fn record_local_folder(
        &self,
        run_id: &str,
        run_kind: &str,
        folder: &std::path::Path,
        apply_dir: Option<&std::path::Path>,
    ) -> Result<()> {
        let mutation = folder_serve_mutation(run_kind)?;
        let mut args = json!({
            "runId": run_id,
            "localPath": folder.to_string_lossy(),
        });
        if let Some(dir) = apply_dir {
            args["localApplyDir"] = json!(dir.to_string_lossy());
        }
        self.mutation(mutation, args)
            .await
            .context("recording the local folder on the run")?;
        Ok(())
    }

    /// Fetch a run's current state. Returns `None` when the row doesn't
    /// exist or the caller lacks workspace membership.
    pub async fn journey_get(&self, run_id: &str) -> Result<Option<JourneyImportRun>> {
        let v = self
            .query("journeyImports:getById", json!({ "runId": run_id }))
            .await?;
        if v.is_null() {
            return Ok(None);
        }
        serde_json::from_value(v)
            .context("parsing journeyImports:getById")
            .map(Some)
    }
}

/// The mutation that authorizes a folder serve for `run_kind`. In Local mode
/// the same mutation records the folder's path instead.
fn folder_serve_mutation(run_kind: &str) -> Result<&'static str> {
    Ok(match run_kind {
        "journey" => "journeyImports:authorizeFolderServe",
        "designSystem" => "designSystemImports:authorizeFolderServe",
        // Issue #244, component editing on folder-imported design systems.
        "componentImport" => "componentImports:authorizeFolderServe",
        // The only apply-mode grant (issue #244). Mints a write-capable
        // rendezvous, and lives on componentEdits rather than any
        // authorizeFolderServe so reuse can't turn a read socket into one.
        "componentApply" => "componentEdits:authorizeFolderApply",
        "designSystemPreview" => "designSystemPreviewRuns:authorizeFolderServe",
        other => anyhow::bail!("unknown folder run kind: {other}"),
    })
}

/// Build a `repoSource` object for the journey/proposal create mutations.
///
/// Issue #207: `host: None` is the GitHub App arm and keeps the exact shape it
/// always had (`{kind:'github', repo}`), so no stored row or server branch
/// changes. `host: Some(..)` is the credential-holding arm, which carries
/// `repoPath` instead of `repo` because a GitLab path may contain slashes.
fn build_repo_source(
    repo_path: &str,
    host: Option<&str>,
    repo_ref: Option<&str>,
) -> serde_json::Map<String, Value> {
    let mut repo_source = serde_json::Map::new();
    match host {
        Some(h) => {
            repo_source.insert("kind".into(), json!("git"));
            repo_source.insert("host".into(), json!(h));
            repo_source.insert("repoPath".into(), json!(repo_path));
        }
        None => {
            repo_source.insert("kind".into(), json!("github"));
            repo_source.insert("repo".into(), json!(repo_path));
        }
    }
    if let Some(r) = repo_ref {
        repo_source.insert("ref".into(), json!(r));
    }
    repo_source
}

/// The `repoSource` object for an agent run, from either arm of
/// [`AgentImportSource`]. Shared by `designSystemImports:create` and
/// `journeyImports:create`, which validate the shape identically.
fn build_agent_repo_source(source: &AgentImportSource<'_>) -> serde_json::Map<String, Value> {
    match source {
        AgentImportSource::Repo {
            repo_path,
            host,
            git_ref,
        } => build_repo_source(repo_path, *host, *git_ref),
        AgentImportSource::Folder { label } => {
            // The path never crosses the wire — only a display label. The
            // server rejects a folder run that carries a `path`
            // (`folder-path-forbidden`).
            let mut m = serde_json::Map::new();
            m.insert("kind".into(), json!("folder"));
            m.insert("label".into(), json!(label));
            m
        }
    }
}

/// Build the `(targetRepo, gitSource)` pair for `exportRuns:create`.
///
/// A sibling of `build_repo_source` rather than a reuse of it, because the two
/// mutations genuinely differ in shape: `proposalRuns:create` takes a
/// `repoSource` union, while `exportRuns:create` takes a flat `targetRepo`
/// string plus an optional `gitSource`. They sit together so the mapping is one
/// thing to read, the same reason the editor keeps its two copies adjacent in
/// `src/components/handoff/useHandoffRun.ts`.
///
/// Issue #207: `host: None` sends exactly what it always sent, so the GitHub
/// payload is unchanged. With a host, `targetRepo` becomes a display string
/// (`host/repoPath`, what run pages and the Activity feed render, matching
/// `repoDisplay` editor-side) and `gitSource` carries the real coordinates.
/// No `connectionId`: the server resolves the credential from host + path
/// (`findGitConnection`), same as the proposal arm relies on.
fn build_export_target(repo_path: &str, host: Option<&str>) -> (String, Option<Value>) {
    match host {
        Some(h) => (
            format!("{h}/{repo_path}"),
            Some(json!({ "host": h, "repoPath": repo_path })),
        ),
        None => (repo_path.to_string(), None),
    }
}

/// The arguments for `exportRuns:create`. `target` is always `repo`: the CLI
/// opens a change request, never a handoff into a local folder, even when the
/// design system was added from a folder.
#[allow(clippy::too_many_arguments)]
fn build_export_args(
    workspace_id: &str,
    project_id: &str,
    unit: &str,
    state_ids: &[String],
    target_repo: &str,
    repo_host: Option<&str>,
    base_branch: &str,
    verify_cmd: Option<&str>,
    allow_dependency_changes: bool,
    brief: Option<&str>,
    coding_agent: Option<&str>,
) -> serde_json::Map<String, Value> {
    let mut args = serde_json::Map::new();
    args.insert("workspaceId".into(), json!(workspace_id));
    args.insert("projectId".into(), json!(project_id));
    args.insert("exportUnit".into(), json!(unit));
    if !state_ids.is_empty() {
        args.insert("selectedStateIds".into(), json!(state_ids));
    }
    args.insert("target".into(), json!("repo"));
    let (target, git_source) = build_export_target(target_repo, repo_host);
    args.insert("targetRepo".into(), json!(target));
    if let Some(gs) = git_source {
        args.insert("gitSource".into(), gs);
    }
    args.insert("baseBranch".into(), json!(base_branch));
    if let Some(cmd) = verify_cmd {
        args.insert("verifyCommands".into(), json!([cmd]));
    }
    if allow_dependency_changes {
        args.insert("allowDependencyChanges".into(), json!(true));
    }
    if let Some(b) = brief {
        args.insert("brief".into(), json!(b));
    }
    if let Some(agent) = coding_agent {
        args.insert("codingAgent".into(), json!(agent));
    }
    args
}

/// Build the `destination` object for `proposalRuns:create`.
///
/// The server's `DESTINATION_VALIDATOR` (`backend/proposalRuns.ts`) is a
/// discriminated union: `github-issue` and `markdown` are bare `{ kind }`, but
/// `linear` requires a `teamId` and `notion` a `parentId`. A bare
/// `{ kind: "linear" }`, which is what shipped before this helper, is rejected
/// at create with an `ArgumentValidationError`, so the id-carrying kinds fold
/// their coordinate in here. `team` and `parent` are assumed present for the
/// kind that needs them; `cmd_propose` bails first if they are not.
fn build_destination(destination: &str, team: Option<&str>, parent: Option<&str>) -> Value {
    match destination {
        "linear" => json!({ "kind": "linear", "teamId": team.unwrap_or_default() }),
        "notion" => json!({ "kind": "notion", "parentId": parent.unwrap_or_default() }),
        other => json!({ "kind": other }),
    }
}

impl BackendHttpClient {
    /// Seed a proposal run (issue #208, publish a plan as a GitHub issue).
    /// With `state_id` the plan covers that state, otherwise the whole
    /// project. `coding_agent` names the user's coding agent when it does the
    /// model work in place of an Anthropic key. Returns the new run id.
    #[allow(clippy::too_many_arguments)]
    pub async fn proposal_create(
        &self,
        workspace_id: &str,
        source_project_id: &str,
        state_id: Option<&str>,
        repo_owner_slash_name: &str,
        repo_host: Option<&str>,
        repo_ref: Option<&str>,
        destination: &str,
        team: Option<&str>,
        parent: Option<&str>,
        brief: Option<&str>,
        coding_agent: Option<&str>,
    ) -> Result<String> {
        let export_unit = match state_id {
            Some(id) => json!({ "kind": "state", "stateId": id }),
            None => json!({ "kind": "project" }),
        };
        let repo_source = build_repo_source(repo_owner_slash_name, repo_host, repo_ref);
        let mut args = serde_json::Map::new();
        args.insert("workspaceId".into(), json!(workspace_id));
        args.insert("sourceProjectId".into(), json!(source_project_id));
        args.insert("exportUnit".into(), export_unit);
        args.insert("repoSource".into(), Value::Object(repo_source));
        args.insert(
            "destination".into(),
            build_destination(destination, team, parent),
        );
        if let Some(b) = brief {
            args.insert("brief".into(), json!(b));
        }
        if let Some(agent) = coding_agent {
            args.insert("codingAgent".into(), json!(agent));
        }
        let v = self
            .mutation("proposalRuns:create", Value::Object(args))
            .await?;
        let run_id = v
            .get("runId")
            .and_then(|x| x.as_str())
            .ok_or_else(|| anyhow!("proposalRuns:create did not return runId"))?;
        Ok(run_id.to_string())
    }

    pub async fn proposal_get(&self, run_id: &str) -> Result<Option<OutboundRun>> {
        let v = self
            .query("proposalRuns:getById", json!({ "runId": run_id }))
            .await?;
        if v.is_null() {
            return Ok(None);
        }
        serde_json::from_value(v)
            .context("parsing proposalRuns:getById")
            .map(Some)
    }

    /// Seed an export run (issue #186, open a change request of production
    /// code: a pull request on GitHub, a merge request on GitLab).
    /// `unit` is "single" (1 state, 1 component file, needs exactly 1 state
    /// ID) or "feature" (1 route). With `state_ids`, "feature" uses only those
    /// states, as the editor does; without, it uses every state.
    /// `repo_host` set → the `gitSource` arm (issue #207). `coding_agent`
    /// names the user's coding agent when it does the model work in place of
    /// an Anthropic key.
    #[allow(clippy::too_many_arguments)]
    pub async fn export_create(
        &self,
        workspace_id: &str,
        project_id: &str,
        unit: &str,
        state_ids: &[String],
        target_repo: &str,
        repo_host: Option<&str>,
        base_branch: &str,
        verify_cmd: Option<&str>,
        allow_dependency_changes: bool,
        brief: Option<&str>,
        coding_agent: Option<&str>,
    ) -> Result<String> {
        let args = build_export_args(
            workspace_id,
            project_id,
            unit,
            state_ids,
            target_repo,
            repo_host,
            base_branch,
            verify_cmd,
            allow_dependency_changes,
            brief,
            coding_agent,
        );
        let v = self
            .mutation("exportRuns:create", Value::Object(args))
            .await?;
        let run_id = v
            .get("runId")
            .and_then(|x| x.as_str())
            .ok_or_else(|| anyhow!("exportRuns:create did not return runId"))?;
        Ok(run_id.to_string())
    }

    pub async fn export_get(&self, run_id: &str) -> Result<Option<OutboundRun>> {
        let v = self
            .query("exportRuns:getById", json!({ "runId": run_id }))
            .await?;
        if v.is_null() {
            return Ok(None);
        }
        serde_json::from_value(v)
            .context("parsing exportRuns:getById")
            .map(Some)
    }

    /// Pick journeys from a survey parent. Spawns one child build run per
    /// pick. Returns the new child run ids.
    pub async fn journey_pick(
        &self,
        parent_run_id: &str,
        journey_ids: &[String],
    ) -> Result<Vec<String>> {
        let v = self
            .mutation(
                "journeyImports:markJourneysPicked",
                json!({
                    "parentRunId": parent_run_id,
                    "journeyIds": journey_ids,
                }),
            )
            .await?;
        let arr = v
            .get("childRunIds")
            .and_then(|x| x.as_array())
            .ok_or_else(|| anyhow!("markJourneysPicked did not return childRunIds"))?;
        Ok(arr
            .iter()
            .filter_map(|x| x.as_str().map(|s| s.to_string()))
            .collect())
    }

    /// The run a coding agent must be started on to carry out this run's
    /// model part, and the agent's name. A journey picked from a survey gives
    /// the survey's run. `None` when the run uses Statecraft's key.
    pub async fn handoff_run_for(&self, run_id: &str) -> Result<Option<(String, String)>> {
        let v = self
            .query("localAgentTasks:handoffRunFor", json!({ "runId": run_id }))
            .await?;
        let run = v.get("runId").and_then(Value::as_str);
        let name = v.get("agentName").and_then(Value::as_str).unwrap_or("Coding agent");
        Ok(run.map(|r| (r.to_string(), name.to_string())))
    }

    /// Submit a refinement to an `idle` run. Worker re-claims on the next
    /// poll. The user-auth mutation enforces ownership.
    pub async fn journey_submit_refinement(&self, run_id: &str, text: &str) -> Result<()> {
        self.mutation(
            "journeyImports:submitRefinement",
            json!({ "runId": run_id, "text": text }),
        )
        .await?;
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Design-system import (issue #247), CLI front-end to the same cloud
    // worker, hitting the same user-auth-gated mutations the editor's
    // `ImportFromRepoForm` calls. No service token: these are the user's own
    // runs. The folder arm (issue #223) additionally needs
    // `authorize_folder_serve` above, which already knows the "designSystem"
    // run kind.
    // -------------------------------------------------------------------------

    /// Start a brownfield design-system import run.
    ///
    /// `source` is one of three arms, mirroring `designSystemImports:create`:
    /// a GitHub `owner/name` (`host: None`), a path on some other host
    /// (`host: Some(..)`, credential-gated server-side), or a local folder.
    ///
    /// The folder arm sends **only a display label** — never the path. The
    /// server's validator has no `path` field at all, so this isn't merely a
    /// convention we're keeping: a bug here is rejected by Backend rather than
    /// silently leaking a filesystem path off the user's machine.
    pub async fn ds_import_create(
        &self,
        workspace_id: &str,
        source: &AgentImportSource<'_>,
        framework_hint: Option<&str>,
    ) -> Result<String> {
        let repo_source = build_agent_repo_source(source);
        let mut args = serde_json::Map::new();
        args.insert("workspaceId".into(), json!(workspace_id));
        args.insert("repoSource".into(), Value::Object(repo_source));
        if let Some(fw) = framework_hint {
            args.insert("frameworkHint".into(), json!(fw));
        }
        let v = self
            .mutation("designSystemImports:create", Value::Object(args))
            .await?;
        let run_id = v
            .get("runId")
            .and_then(|x| x.as_str())
            .ok_or_else(|| anyhow!("designSystemImports:create did not return runId"))?;
        Ok(run_id.to_string())
    }

    /// Fetch a DS-import run. `None` when the row doesn't exist or the caller
    /// lacks workspace membership (the query returns null for both).
    pub async fn ds_import_get(&self, run_id: &str) -> Result<Option<DesignSystemImportRun>> {
        let v = self
            .query("designSystemImports:getById", json!({ "runId": run_id }))
            .await?;
        if v.is_null() {
            return Ok(None);
        }
        serde_json::from_value(v)
            .context("parsing designSystemImports:getById")
            .map(Some)
    }

    /// Confirm the staged manifest and publish the design system into the
    /// workspace. Idempotent server-side: a second call while the worker is
    /// mid-publish is a no-op that reports `publishing`, and once the row is
    /// minted it returns the existing id.
    pub async fn ds_import_publish(&self, run_id: &str) -> Result<DsImportPublishAck> {
        let v = self
            .mutation(
                "designSystemImports:publishToWorkspace",
                json!({ "runId": run_id }),
            )
            .await?;
        serde_json::from_value(v).context("parsing designSystemImports:publishToWorkspace")
    }

    /// Submit a refinement to an `idle` DS-import run; the worker re-claims on
    /// its next poll and re-stages the manifest.
    pub async fn ds_import_submit_refinement(&self, run_id: &str, text: &str) -> Result<()> {
        self.mutation(
            "designSystemImports:submitRefinement",
            json!({ "runId": run_id, "text": text }),
        )
        .await?;
        Ok(())
    }

    /// Request cancellation. The worker exits cleanly at its next turn
    /// boundary; already-terminal runs are a no-op server-side.
    pub async fn ds_import_cancel(&self, run_id: &str) -> Result<()> {
        self.mutation(
            "designSystemImports:cancel",
            json!({ "runId": run_id }),
        )
        .await?;
        Ok(())
    }

    /// YAML-only design system creation (tokens-only imports, or any case
    /// where there's no bundle to adopt). For bundle-backed imports use
    /// [`create_design_system_with_bundle`].
    ///
    /// `framework` defaults to `"react"` server-side when omitted. Pass
    /// `Some("vue")` for `init-live --framework vue`; the column drives
    /// the project-creation framework filter on the editor side.
    ///
    /// `slug` pins the row's slug. Pass `Some(&args.slug)` from `init-live` so
    /// the Backend row matches the slug the daemon already honored locally
    /// (sidecar + registry + sync-folder filename); omitting it lets the server
    /// derive the slug from `name`, which silently diverges when `--slug` and
    /// `--name` disagree (#183 Bug A). The server re-slugifies as a guard.
    pub async fn create_design_system(
        &self,
        workspace_id: &str,
        name: &str,
        yaml: &str,
        framework: Option<&str>,
        slug: Option<&str>,
        // Display label for a local repo backing a `kind: live` design system
        // (issue #244). Sends `{ kind: 'folder', label }`, a display name
        // rather than the path. Without it the server has no `repoSource` and
        // component editing refuses the design system, even though we know
        // where it is.
        folder_label: Option<&str>,
    ) -> Result<DesignSystemCreated> {
        let mut payload = json!({
            "workspaceId": workspace_id,
            "name": name,
            "yaml": yaml,
        });
        if let Some(fw) = framework {
            payload
                .as_object_mut()
                .expect("payload is an object")
                .insert("framework".to_string(), json!(fw));
        }
        if let Some(s) = slug {
            payload
                .as_object_mut()
                .expect("payload is an object")
                .insert("slug".to_string(), json!(s));
        }
        if let Some(label) = folder_label {
            payload.as_object_mut().expect("payload is an object").insert(
                "repoSource".to_string(),
                json!({ "kind": "folder", "label": label }),
            );
        }
        let v = self.mutation("designSystems:create", payload).await?;
        serde_json::from_value(v).context("parsing designSystems:create response")
    }

    /// Produce presigned upload URLs for a bundle's JS + CSS blobs. The
    /// caller PUTs each blob directly to the returned URL, then calls
    /// `create_design_system_with_bundle` with the resulting storage ids.
    pub async fn generate_bundle_upload_urls(
        &self,
        workspace_id: &str,
    ) -> Result<BundleUploadUrls> {
        let v = self
            .mutation(
                "designSystems:generateBundleUploadUrls",
                json!({ "workspaceId": workspace_id }),
            )
            .await?;
        serde_json::from_value(v).context("parsing generateBundleUploadUrls response")
    }

    /// The bundle caps this server applies, from the public
    /// `designSystems:bundleLimits` query. A `None` cap is no cap.
    pub async fn bundle_limits(&self) -> Result<crate::importer::uploader::BundleLimits> {
        let v = self.query("designSystems:bundleLimits", json!({})).await?;
        serde_json::from_value(v).context("parsing bundleLimits response")
    }

    /// Upload raw bytes to a presigned URL returned by
    /// `generate_bundle_upload_urls`. The returned `storageId` goes into the
    /// subsequent `createWithBundle` call.
    pub async fn put_to_upload_url(
        &self,
        upload_url: &str,
        content_type: &str,
        bytes: Vec<u8>,
    ) -> Result<String> {
        let res = self
            .http
            .post(upload_url)
            .header("Content-Type", content_type)
            .body(bytes)
            .send()
            .await
            .context("bundle blob PUT")?;
        if !res.status().is_success() {
            let status = res.status();
            let body = res.text().await.unwrap_or_default();
            bail!("upload failed: HTTP {status}: {body}");
        }
        #[derive(Deserialize)]
        struct UploadResp {
            #[serde(rename = "storageId")]
            storage_id: String,
        }
        let payload: UploadResp = res.json().await.context("parsing upload response")?;
        Ok(payload.storage_id)
    }

    /// Mint `count` presigned upload URLs for a multi-asset (code-split)
    /// bundle — one per emitted file. Sibling of `generate_bundle_upload_urls`
    /// for the code-split path; the server returns an array of URL strings.
    pub async fn generate_bundle_asset_upload_urls(
        &self,
        workspace_id: &str,
        count: usize,
    ) -> Result<Vec<String>> {
        let v = self
            .mutation(
                "designSystems:generateBundleAssetUploadUrls",
                json!({ "workspaceId": workspace_id, "count": count }),
            )
            .await?;
        serde_json::from_value(v).context("parsing generateBundleAssetUploadUrls response")
    }

    /// Token-authed sibling of `generate_bundle_asset_upload_urls` (CI path).
    pub async fn generate_bundle_asset_upload_urls_via_token(
        &self,
        token: &str,
        count: usize,
    ) -> Result<Vec<String>> {
        let v = self
            .mutation(
                "designSystems:generateBundleAssetUploadUrlsViaToken",
                json!({ "token": token, "count": count }),
            )
            .await?;
        serde_json::from_value(v)
            .context("parsing generateBundleAssetUploadUrlsViaToken response")
    }

    /// PUT every asset of a multi-asset bundle to its matching presigned URL,
    /// in order, returning the manifest the publish mutation records. Sequential
    /// by design for a first cut — a design system that splits into many chunks
    /// (e.g. Shiki's grammars) would benefit from bounded concurrency later, but
    /// correctness first. The caller is responsible for cleaning up on a later
    /// publish rejection (the orphaned blobs are otherwise swept server-side).
    /// How many bundle files `put_all_assets` sends at once.
    const PARALLEL_ASSET_UPLOADS: usize = 8;

    async fn put_all_assets(
        &self,
        urls: Vec<String>,
        assets: Vec<crate::importer::bundler::BundleAsset>,
    ) -> Result<Vec<BundleAssetUpload>> {
        if urls.len() != assets.len() {
            bail!(
                "expected {} asset upload urls, server returned {}",
                assets.len(),
                urls.len()
            );
        }
        use futures_util::{StreamExt, TryStreamExt};
        // A bundle with lazy chunks can have hundreds of small files, and each
        // PUT is a round trip. Send several at once. `buffered` keeps the
        // results in the order of `assets`.
        futures_util::stream::iter(urls.into_iter().zip(assets))
            .map(|(url, asset)| async move {
                let crate::importer::bundler::BundleAsset {
                    relative_path,
                    bytes,
                    content_type,
                } = asset;
                let size = bytes.len() as f64;
                let storage_id = self
                    .put_to_upload_url(&url, &content_type, bytes)
                    .await
                    .with_context(|| format!("PUT bundle asset {relative_path}"))?;
                Ok::<_, anyhow::Error>(BundleAssetUpload {
                    path: relative_path,
                    storage_id,
                    content_type,
                    size,
                })
            })
            .buffered(Self::PARALLEL_ASSET_UPLOADS)
            .try_collect()
            .await
    }

    /// Upload every asset of a multi-asset bundle: mint one URL per asset and
    /// PUT each. Returns the manifest for `publish_live_bundle`.
    pub async fn upload_bundle_assets(
        &self,
        workspace_id: &str,
        assets: Vec<crate::importer::bundler::BundleAsset>,
    ) -> Result<Vec<BundleAssetUpload>> {
        let urls = self
            .generate_bundle_asset_upload_urls(workspace_id, assets.len())
            .await?;
        self.put_all_assets(urls, assets).await
    }

    /// Token-authed sibling of `upload_bundle_assets` (CI path).
    pub async fn upload_bundle_assets_via_token(
        &self,
        token: &str,
        assets: Vec<crate::importer::bundler::BundleAsset>,
    ) -> Result<Vec<BundleAssetUpload>> {
        let urls = self
            .generate_bundle_asset_upload_urls_via_token(token, assets.len())
            .await?;
        self.put_all_assets(urls, assets).await
    }

    pub async fn update_design_system_bundle(
        &self,
        design_system_id: &str,
        bundle_storage_id: &str,
        bundle_css_storage_id: Option<&str>,
        yaml: Option<&str>,
    ) -> Result<()> {
        let mut args = json!({
            "designSystemId": design_system_id,
            "bundleStorageId": bundle_storage_id,
        });
        if let Some(css) = bundle_css_storage_id {
            args["bundleCssStorageId"] = json!(css);
        }
        if let Some(y) = yaml {
            args["yaml"] = json!(y);
        }
        self.mutation("designSystems:updateBundle", args).await?;
        Ok(())
    }

    /// Continuous-publish path for `kind: live` design systems. Calls the
    /// `designSystems:publishLiveBundle` mutation which (a) rotates the
    /// bundle storage ids patch-before-delete, (b) writes `publishedBundle`
    /// metadata (jsHash + cssHash + publishedAt + publishedBy), and (c)
    /// rejects the call if the row's YAML isn't `kind: live`.
    ///
    /// `js_hash` and `css_hash` are SHA-256 of the bundle bytes — used by
    /// the daemon's no-op-rebuild check (skip upload when the new hash
    /// matches the row's `publishedBundle.jsHash`) and surfaced in
    /// `_status.md` so engineers can see "last published 2 minutes ago".
    pub async fn publish_live_bundle(
        &self,
        design_system_id: &str,
        bundle_storage_id: &str,
        bundle_css_storage_id: Option<&str>,
        js_hash: &str,
        css_hash: Option<&str>,
        bundle_exports: &[String],
        // The exports that come from an installed npm package. Always sent,
        // so a build with none clears the previous build's list.
        package_exports: &[crate::importer::bundler::PackageExport],
        // Stripped manifest YAML (`strip_ci_only_blocks`) to mirror onto the
        // row so `scope:`/`components:` edits reach the palette and the row
        // flips to `manifestSource: 'desktop'` (issue #49 follow-up). `None`
        // leaves the row's YAML untouched (pre-mirror behaviour).
        row_yaml: Option<&str>,
        // Full unstripped `statecraft.yaml` for the in-app YAML view (the
        // copy-friendly source-of-truth view). Optional for symmetry with
        // `row_yaml`; both are typically sent together.
        manifest_yaml: Option<&str>,
        // Whether the manifest declares a frame wrapper (path or inline
        // source). Stamped onto the row so row-only consumers (journey
        // import) know the canvas already supplies global theme context.
        has_frame: bool,
        // Multi-asset (code-split / Web Worker) manifest. `None` for the
        // single-file path (the row keeps reading `bundleStorageId`). When
        // `Some`, the server records the per-asset storage ids + the entry
        // path + a content hash so the `/api/ds-assets/` route can serve the
        // whole tree under one base. `bundle_storage_id` above is still set to
        // the entry's storage id so legacy readers keep working.
        bundle_assets: Option<&[BundleAssetUpload]>,
        bundle_entry_path: Option<&str>,
        bundle_content_hash: Option<&str>,
    ) -> Result<()> {
        let mut args = json!({
            "designSystemId": design_system_id,
            "bundleStorageId": bundle_storage_id,
            "jsHash": js_hash,
            // Always sent (even when empty) so the server stamps the
            // current build's exports rather than carrying over a stale
            // `bundleExports` from a previous build.
            "bundleExports": bundle_exports,
            "packageExports": package_exports,
            "hasFrame": has_frame,
        });
        if let Some(css) = bundle_css_storage_id {
            args["bundleCssStorageId"] = json!(css);
        }
        if let Some(h) = css_hash {
            args["cssHash"] = json!(h);
        }
        if let Some(y) = row_yaml {
            args["yaml"] = json!(y);
        }
        if let Some(m) = manifest_yaml {
            args["manifestYaml"] = json!(m);
        }
        if let Some(a) = bundle_assets {
            args["bundleAssets"] = json!(a);
        }
        if let Some(p) = bundle_entry_path {
            args["bundleEntryPath"] = json!(p);
        }
        if let Some(h) = bundle_content_hash {
            args["bundleContentHash"] = json!(h);
        }
        self.mutation("designSystems:publishLiveBundle", args).await?;
        Ok(())
    }

    /// Mirror the stripped manifest YAML onto a `kind: live` row without
    /// rotating the bundle — the no-op-rebuild counterpart to
    /// [`Self::publish_live_bundle`]. Stamps `manifestSource: 'desktop'`
    /// server-side; idempotent when the row already matches (issue #49
    /// follow-up). `bundle_exports` is sent so the row's scope-vs-export
    /// diff reflects the current build.
    pub async fn push_live_manifest(
        &self,
        design_system_id: &str,
        row_yaml: &str,
        // Full unstripped `statecraft.yaml` mirrored alongside `row_yaml`
        // so the in-app YAML view sees the source-of-truth manifest. `None`
        // skips the field, preserving any value the row already carries.
        manifest_yaml: Option<&str>,
        bundle_exports: &[String],
        has_frame: bool,
        // Repo-relative path to the manifest (issue #164, decision 8). The
        // preview build spawns `statecraft publish` inside a clone and has to
        // be told where to find it, since `statecraft.yaml` at the root is a
        // convention rather than a guarantee. `None` leaves whatever the row
        // holds and never clears it.
        manifest_path: Option<&str>,
    ) -> Result<()> {
        let mut args = json!({
            "designSystemId": design_system_id,
            "yaml": row_yaml,
            "bundleExports": bundle_exports,
            "hasFrame": has_frame,
        });
        if let Some(m) = manifest_yaml {
            args["manifestYaml"] = json!(m);
        }
        if let Some(p) = manifest_path {
            args["manifestPath"] = json!(p);
        }
        self.mutation("designSystems:pushLiveManifest", args)
            .await?;
        Ok(())
    }

    /// Token-authed sibling of `generate_bundle_upload_urls`. The bearer token
    /// authenticates via the `workspaceApiTokens` table, and the server
    /// resolves `workspaceId` from the token row, so it is not passed
    /// separately.
    pub async fn generate_bundle_upload_urls_via_token(
        &self,
        token: &str,
    ) -> Result<BundleUploadUrls> {
        let v = self
            .mutation(
                "designSystems:generateBundleUploadUrlsViaToken",
                json!({ "token": token }),
            )
            .await?;
        serde_json::from_value(v).context("parsing generateBundleUploadUrlsViaToken response")
    }

    /// Token-authed sibling of `publish_live_bundle`. Same args + same
    /// behavior, plus the bearer token. Server-side, the token resolves to
    /// the creator's userId and workspaceId; the mutation verifies the
    /// design system belongs to that workspace. Stamps `publisherKind: 'ci'`
    /// + `publisherTokenId` on the published bundle.
    pub async fn publish_live_bundle_via_token(
        &self,
        token: &str,
        design_system_id: &str,
        bundle_storage_id: &str,
        bundle_css_storage_id: Option<&str>,
        js_hash: &str,
        css_hash: Option<&str>,
        bundle_exports: &[String],
    ) -> Result<()> {
        let mut args = json!({
            "token": token,
            "designSystemId": design_system_id,
            "bundleStorageId": bundle_storage_id,
            "jsHash": js_hash,
            "bundleExports": bundle_exports,
        });
        if let Some(css) = bundle_css_storage_id {
            args["bundleCssStorageId"] = json!(css);
        }
        if let Some(h) = css_hash {
            args["cssHash"] = json!(h);
        }
        self.mutation("designSystems:publishLiveBundleViaToken", args)
            .await?;
        Ok(())
    }

    /// Repo-authored manifest publish. v2 of the CI flow: instead of
    /// `publish_live_bundle_via_token` (bundle only) followed by
    /// `auto_populate_scope_via_token` (scope only, one-shot, dumps every
    /// export), this single mutation takes the manifest YAML, the bundle
    /// blobs, and the bundle's named exports together and writes them
    /// atomically. Stamps `manifestSource: 'ci'` server-side so the web
    /// editor flips read-only.
    pub async fn publish_live_manifest_via_token(
        &self,
        token: &str,
        design_system_id: &str,
        yaml: &str,
        // Full unstripped `statecraft.yaml`. Sent alongside the stripped
        // `yaml` so the in-app YAML view shows the source-of-truth manifest.
        // `None` for back-compat callers; old daemons leave it unset.
        manifest_yaml: Option<&str>,
        bundle_exports: &[String],
        // See `publish_live_bundle`.
        package_exports: &[crate::importer::bundler::PackageExport],
        bundle_storage_id: &str,
        bundle_css_storage_id: Option<&str>,
        js_hash: &str,
        css_hash: Option<&str>,
        has_frame: bool,
        // Multi-asset (code-split / Web Worker) manifest — see
        // `publish_live_bundle`. `None` for single-file publishes.
        bundle_assets: Option<&[BundleAssetUpload]>,
        bundle_entry_path: Option<&str>,
        bundle_content_hash: Option<&str>,
    ) -> Result<()> {
        let mut args = json!({
            "token": token,
            "designSystemId": design_system_id,
            "yaml": yaml,
            "bundleExports": bundle_exports,
            "packageExports": package_exports,
            "bundleStorageId": bundle_storage_id,
            "jsHash": js_hash,
            "hasFrame": has_frame,
        });
        if let Some(css) = bundle_css_storage_id {
            args["bundleCssStorageId"] = json!(css);
        }
        if let Some(h) = css_hash {
            args["cssHash"] = json!(h);
        }
        if let Some(m) = manifest_yaml {
            args["manifestYaml"] = json!(m);
        }
        if let Some(a) = bundle_assets {
            args["bundleAssets"] = json!(a);
        }
        if let Some(p) = bundle_entry_path {
            args["bundleEntryPath"] = json!(p);
        }
        if let Some(h) = bundle_content_hash {
            args["bundleContentHash"] = json!(h);
        }
        self.mutation("designSystems:publishLiveManifestViaToken", args)
            .await?;
        Ok(())
    }


    /// Save the manifest's `repo:` block as the design system's repository.
    /// `manifest_path` is where the manifest sits in that repository.
    pub async fn set_repo_from_manifest(
        &self,
        design_system_id: &str,
        repo: Option<&crate::live_source::manifest::ManifestRepo>,
        manifest_path: Option<&str>,
    ) -> Result<()> {
        let mut args = json!({ "designSystemId": design_system_id, "repo": repo });
        if let Some(p) = manifest_path {
            args["manifestPath"] = json!(p);
        }
        self.mutation("designSystems:setRepoFromManifest", args).await?;
        Ok(())
    }

    /// `set_repo_from_manifest` for `statecraft publish` with a token.
    pub async fn set_repo_from_manifest_via_token(
        &self,
        token: &str,
        design_system_id: &str,
        repo: Option<&crate::live_source::manifest::ManifestRepo>,
        manifest_path: Option<&str>,
    ) -> Result<()> {
        let mut args = json!({ "token": token, "designSystemId": design_system_id, "repo": repo });
        if let Some(p) = manifest_path {
            args["manifestPath"] = json!(p);
        }
        self.mutation("designSystems:setRepoFromManifestViaToken", args).await?;
        Ok(())
    }
    /// Manifest-only mutation paired with `publish_live_manifest_via_token`.
    /// Used by `statecraft publish` when the bundle hash matches the row's
    /// current `published_js_hash`: the bundle bytes don't need to roll, but
    /// the engineer's manifest edits (scope, name, components, providers,
    /// …) still need to land. The full publish mutation requires fresh
    /// storage IDs; this one rewrites only `yaml` / `bundleExports` /
    /// `manifestSource: 'ci'` and leaves the bundle pointer + publishedBundle
    /// metadata alone.
    pub async fn update_manifest_via_token(
        &self,
        token: &str,
        design_system_id: &str,
        yaml: &str,
        // Full unstripped `statecraft.yaml`; sibling of `yaml` for the
        // editor's source-of-truth view. Optional for back-compat.
        manifest_yaml: Option<&str>,
        bundle_exports: &[String],
        package_exports: &[crate::importer::bundler::PackageExport],
        has_frame: bool,
        // Repo-relative manifest path — see `push_live_manifest`.
        manifest_path: Option<&str>,
    ) -> Result<()> {
        let mut args = json!({
            "token": token,
            "designSystemId": design_system_id,
            "yaml": yaml,
            "bundleExports": bundle_exports,
            "packageExports": package_exports,
            "hasFrame": has_frame,
        });
        if let Some(m) = manifest_yaml {
            args["manifestYaml"] = json!(m);
        }
        if let Some(p) = manifest_path {
            args["manifestPath"] = json!(p);
        }
        match self.mutation("designSystems:updateManifestViaToken", args.clone()).await {
            Ok(_) => Ok(()),
            Err(err) if is_unknown_argument_error(&format!("{err:#}"), "packageExports") => {
                if let Some(obj) = args.as_object_mut() {
                    obj.remove("packageExports");
                }
                self.mutation("designSystems:updateManifestViaToken", args).await?;
                Ok(())
            }
            Err(err) => Err(err),
        }
    }

    /// Create a new workspace-scoped API token. The returned `token` plaintext
    /// is only shown once — the server stores `sha256(token)` and discards
    /// the plaintext. Caller is responsible for surfacing the value to the
    /// user with the appropriate "save this now" warning.
    ///
    /// `scopes`: pass `None` to inherit the server-side default
    /// (`['bundle:publish']`, preserved for back-compat with pre-PR-review
    /// callers). Pass `Some(vec![...])` to request a specific scope set —
    /// validation of allowed values lives on the Backend side.
    pub async fn create_workspace_api_token(
        &self,
        workspace_id: &str,
        name: &str,
        scopes: Option<&[String]>,
        expires_at: Option<f64>,
    ) -> Result<CreatedApiToken> {
        let mut args = json!({
            "workspaceId": workspace_id,
            "name": name,
        });
        if let Some(s) = scopes {
            args["scopes"] = json!(s);
        }
        if let Some(exp) = expires_at {
            args["expiresAt"] = json!(exp);
        }
        let v = self
            .mutation("workspaceApiTokens:create", args)
            .await?;
        serde_json::from_value(v).context("parsing workspaceApiTokens:create response")
    }

    pub async fn list_workspace_api_tokens(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<ApiTokenSummary>> {
        let v = self
            .query(
                "workspaceApiTokens:list",
                json!({ "workspaceId": workspace_id }),
            )
            .await?;
        serde_json::from_value(v).context("parsing workspaceApiTokens:list response")
    }

    pub async fn revoke_workspace_api_token(&self, token_id: &str) -> Result<()> {
        self.mutation(
            "workspaceApiTokens:revoke",
            json!({ "tokenId": token_id }),
        )
        .await?;
        Ok(())
    }

    /// Look up a design system by slug under the token's workspace. Returns
    /// `None` both for unknown or mismatched tokens and for missing slugs; the
    /// server gives no further detail, to avoid leaking workspace membership.
    /// The CI publisher calls this before `publish_live_bundle_via_token`
    /// so a typo in `--slug` surfaces a clean "not found" message instead
    /// of a generic Backend id error from the publish mutation.
    pub async fn resolve_design_system_for_token(
        &self,
        token: &str,
        slug: &str,
    ) -> Result<Option<ResolvedDesignSystemForToken>> {
        let v = self
            .query(
                "designSystems:resolveDesignSystemForToken",
                json!({ "token": token, "slug": slug }),
            )
            .await?;
        if v.is_null() {
            return Ok(None);
        }
        serde_json::from_value(v)
            .context("parsing resolveDesignSystemForToken response")
            .map(Some)
    }

    /// First-publish bootstrap for `statecraft publish`. Called when
    /// `resolve_design_system_for_token` returns `None`: inserts an
    /// empty-but-claimed `designSystems` row in the token's workspace at the
    /// given slug, with `manifestSource: 'ci'`. The caller then re-resolves
    /// and runs the existing publish flow against the new row. Bundle fields
    /// are intentionally absent on the bootstrapped row — they're populated
    /// by the subsequent `publish_live_manifest_via_token` call.
    pub async fn bootstrap_design_system_for_token(
        &self,
        token: &str,
        slug: &str,
        yaml: &str,
        // Full unstripped `statecraft.yaml`; seeded on the new row so the
        // in-app YAML view shows the source-of-truth from the very first
        // publish, before the subsequent `publish_live_manifest_via_token`.
        manifest_yaml: Option<&str>,
        framework: &str,
        name: Option<&str>,
    ) -> Result<()> {
        let mut args = json!({
            "token": token,
            "slug": slug,
            "yaml": yaml,
            "framework": framework,
        });
        if let Some(m) = manifest_yaml {
            args["manifestYaml"] = json!(m);
        }
        if let Some(n) = name {
            args["name"] = json!(n);
        }
        self.mutation("designSystems:bootstrapDesignSystemForToken", args)
            .await?;
        Ok(())
    }

    /// Best-effort cleanup for orphaned upload blobs when an importer run
    /// dies between blob upload and `createWithBundle`. The server silently
    /// ignores missing ids, so this is always safe to call.
    pub async fn delete_storage_ids(
        &self,
        workspace_id: &str,
        ids: &[String],
    ) -> Result<()> {
        self.mutation(
            "designSystems:deleteStorageIds",
            json!({ "workspaceId": workspace_id, "ids": ids }),
        )
        .await?;
        Ok(())
    }

    pub async fn create_workspace(&self, name: &str) -> Result<String> {
        let v = self
            .mutation("workspaces:create", json!({ "name": name }))
            .await?;
        // The mutation returns the raw `_id` string.
        v.as_str()
            .map(str::to_owned)
            .ok_or_else(|| anyhow!("workspaces:create: expected string id, got {v}"))
    }

    pub async fn rename_workspace(&self, workspace_id: &str, name: &str) -> Result<()> {
        self.mutation(
            "workspaces:rename",
            json!({ "workspaceId": workspace_id, "name": name }),
        )
        .await?;
        Ok(())
    }

    pub async fn remove_workspace(&self, workspace_id: &str) -> Result<()> {
        self.mutation(
            "workspaces:remove",
            json!({ "workspaceId": workspace_id }),
        )
        .await?;
        Ok(())
    }

    pub async fn create_project(
        &self,
        workspace_id: &str,
        name: &str,
        goal: &str,
        description: &str,
        design_system_id: &str,
        body: &str,
        framework: Option<&str>,
    ) -> Result<ProjectCreated> {
        let mut args = json!({
            "workspaceId": workspace_id,
            "name": name,
            "goal": goal,
            "description": description,
            "designSystemId": design_system_id,
            "body": body,
        });
        if let Some(f) = framework {
            args["framework"] = json!(f);
        }
        let v = self.mutation("projects:create", args).await?;
        serde_json::from_value(v).context("parsing projects:create response")
    }

    pub async fn update_project(
        &self,
        project_id: &str,
        name: Option<&str>,
        goal: Option<&str>,
        description: Option<&str>,
        design_system_id: Option<&str>,
    ) -> Result<()> {
        let mut args = json!({ "projectId": project_id });
        if let Some(n) = name {
            args["name"] = json!(n);
        }
        if let Some(g) = goal {
            args["goal"] = json!(g);
        }
        if let Some(d) = description {
            args["description"] = json!(d);
        }
        if let Some(d) = design_system_id {
            args["designSystemId"] = json!(d);
        }
        self.mutation("projects:update", args).await?;
        Ok(())
    }

    pub async fn move_project_to_trash(&self, project_id: &str) -> Result<()> {
        self.mutation(
            "trash:moveToTrash",
            json!({
                "projectIds": [project_id],
                "from": "cli",
                "batchId": uuid::Uuid::new_v4().to_string(),
            }),
        )
        .await?;
        Ok(())
    }

    /// The projects in a workspace's Trash, newest first.
    pub async fn list_trash(&self, workspace_id: &str) -> Result<Vec<TrashedProject>> {
        let v = self
            .query("trash:list", json!({ "workspaceId": workspace_id }))
            .await?;
        serde_json::from_value(v).context("parsing trash:list")
    }

    pub async fn restore_project(&self, project_id: &str) -> Result<RestoreResult> {
        let v = self
            .mutation("trash:restore", json!({ "projectIds": [project_id] }))
            .await?;
        serde_json::from_value(v).context("parsing trash:restore")
    }

    /// Record where a design system's source lives (issue #164/#244).
    ///
    /// `source` is the mutation's own union — `{kind:'github', repo, ref?}`,
    /// `{kind:'git', host, repoPath, ref?}` (issue #207) or
    /// `{kind:'folder', label}` — passed through verbatim so the CLI can't
    /// disagree with the editor about the shape. Both remote arms assert access
    /// server-side (a GitHub App installation, or a stored credential for the
    /// host) and fail if there isn't any.
    ///
    /// This records a LOCATION; it does not re-read the catalogue. A row whose
    /// components no longer match its repo is fixed by re-importing, not here.
    pub async fn connect_repo_source(
        &self,
        workspace_id: &str,
        design_system_id: &str,
        source: Value,
    ) -> Result<()> {
        self.mutation(
            "designSystems:connectRepoSource",
            json!({
                "workspaceId": workspace_id,
                "designSystemId": design_system_id,
                "source": source,
            }),
        )
        .await?;
        Ok(())
    }

    /// Fetch a single design-system row by id. Used by the CLI's design-system
    /// resolvers when the user passes a Backend id rather than a slug pair.
    pub async fn get_design_system_by_id(&self, design_system_id: &str) -> Result<DesignSystemRow> {
        let v = self
            .query(
                "designSystems:get",
                json!({ "designSystemId": design_system_id }),
            )
            .await?;
        if v.is_null() {
            bail!("Design system '{design_system_id}' not found.");
        }
        serde_json::from_value(v).context("parsing designSystems:get response")
    }

    /// Where a design system was added from: `github`, `git` or `folder`.
    /// `None` when the design system records no source or is not found.
    pub async fn design_system_source_kind(&self, design_system_id: &str) -> Result<Option<String>> {
        let v = self
            .query(
                "designSystems:get",
                json!({ "designSystemId": design_system_id }),
            )
            .await?;
        Ok(v.get("repoSource")
            .and_then(|s| s.get("kind"))
            .and_then(|k| k.as_str())
            .map(str::to_string))
    }

    /// Delete a design-system row. Backend throws if any project still
    /// references it; surface that error verbatim.
    pub async fn delete_design_system(&self, design_system_id: &str) -> Result<()> {
        self.mutation(
            "designSystems:remove",
            json!({ "designSystemId": design_system_id }),
        )
        .await?;
        Ok(())
    }

    // -- Component editing (issue #164) ---------------------------------------

    /// Every component of a design system with a pending edit. The catalog
    /// itself comes from the DS YAML, so this is an overlay on it: a component
    /// absent here has no pending edit, which is all "live" means.
    pub async fn list_component_edits(
        &self,
        design_system_id: &str,
    ) -> Result<Vec<ComponentEditRow>> {
        let v = self
            .query(
                "componentEdits:listForDesignSystem",
                json!({ "designSystemId": design_system_id }),
            )
            .await?;
        serde_json::from_value(v).context("parsing componentEdits:listForDesignSystem")
    }

    /// Mint a component project with no agent run — the CLI half of
    /// decision 5. Returns the existing project instead when one
    /// is already open, so the verb is idempotent. With
    /// `replace_source_path`, an existing project takes the new path.
    pub async fn create_local_component_edit(
        &self,
        workspace_id: &str,
        design_system_id: &str,
        component_name: &str,
        component_source_path: &str,
        replace_source_path: bool,
    ) -> Result<LocalComponentEdit> {
        let mut args = json!({
            "workspaceId": workspace_id,
            "designSystemId": design_system_id,
            "componentName": component_name,
            "componentSourcePath": component_source_path,
        });
        // Sent only when set, so a server without the argument still
        // accepts the call.
        if replace_source_path {
            args["replaceSourcePath"] = json!(true);
        }
        let v = self.mutation("componentImports:createLocalEdit", args).await?;
        serde_json::from_value(v).context("parsing componentImports:createLocalEdit")
    }

    /// Drop one component's pending edit. Destructive and workspace-wide — the
    /// project, its frames, its history and its comments all go.
    pub async fn revert_component_to_live(
        &self,
        design_system_id: &str,
        component_name: &str,
    ) -> Result<()> {
        self.mutation(
            "componentEdits:revertToLive",
            json!({
                "designSystemId": design_system_id,
                "componentName": component_name,
            }),
        )
        .await?;
        Ok(())
    }

    /// Clear a design system's pending component edits with a workspace API
    /// token — `statecraft publish --clear-pending-edits` (decision 11).
    ///
    /// Token-authenticated rather than session-authenticated because the caller
    /// is CI, which has no session. Returns the component names cleared so the
    /// command can name them: this deletes work belonging to the whole
    /// workspace, and the log is the only record anyone gets.
    pub async fn clear_pending_component_edits(
        &self,
        token: &str,
        design_system_id: &str,
    ) -> Result<Vec<String>> {
        let v = self
            .mutation(
                "componentEdits:clearAllViaToken",
                json!({ "token": token, "designSystemId": design_system_id }),
            )
            .await?;
        let cleared = v
            .get("cleared")
            .and_then(|c| c.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        Ok(cleared)
    }

    /// Read-only preview state for a design system. Information a local agent
    /// can't get any other way, because it describes what the *workspace* is
    /// seeing rather than what's on this machine.
    pub async fn preview_status_for_design_system(
        &self,
        design_system_id: &str,
    ) -> Result<PreviewStatus> {
        let v = self
            .query(
                "designSystemPreviewRuns:getStatusForDesignSystem",
                json!({ "designSystemId": design_system_id }),
            )
            .await?;
        serde_json::from_value(v)
            .context("parsing designSystemPreviewRuns:getStatusForDesignSystem")
    }
}

/// Whether a Backend error says a mutation was sent the argument `name`,
/// which it does not declare. An older server says this of a newer option:
/// "ArgumentValidationError: Object contains extra field `name` that is not
/// in the validator." The argument's name must be in the error, so another
/// validation error is not mistaken for an older server.
pub fn is_unknown_argument_error(text: &str, name: &str) -> bool {
    text.contains(name) && (text.contains("extra field") || text.contains("ArgumentValidationError"))
}

#[derive(Debug, Deserialize, Clone)]
pub struct ComponentEditRow {
    #[serde(rename = "componentName")]
    pub component_name: String,
    #[serde(rename = "componentSourcePath")]
    pub component_source_path: String,
    #[serde(rename = "projectId")]
    pub project_id: String,
    #[serde(rename = "projectSlug")]
    pub project_slug: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: f64,
    /// When the edit last changed, frames included. `None` from a server
    /// that does not send it.
    #[serde(rename = "changedAt", default)]
    pub changed_at: Option<f64>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct LocalComponentEdit {
    #[serde(rename = "alreadyEditing")]
    pub already_editing: bool,
    #[serde(rename = "projectId")]
    pub project_id: String,
    pub slug: String,
    /// True when an existing edit took the new source path.
    #[serde(rename = "sourcePathChanged", default)]
    pub source_path_changed: bool,
}

#[derive(Debug, Deserialize, Clone)]
pub struct PreviewStatus {
    #[serde(rename = "pendingComponentCount", deserialize_with = "de_backend_int")]
    pub pending_component_count: i64,
    #[serde(rename = "activeRun", default)]
    pub active_run: Option<PreviewActiveRun>,
    #[serde(default)]
    pub preview: Option<PreviewBuilt>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct PreviewActiveRun {
    pub status: String,
    #[serde(rename = "currentPhase", default)]
    pub current_phase: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct PreviewBuilt {
    #[serde(rename = "builtAt")]
    pub built_at: f64,
    #[serde(rename = "coveredComponents")]
    pub covered_components: Vec<String>,
}

fn is_unauthenticated(err: &anyhow::Error) -> bool {
    let msg = format!("{err:#}");
    msg.contains("HTTP 401") || msg.contains("Unauthenticated")
}

/// Best-effort `exp` claim extraction. JWT = `header.payload.signature`,
/// payload is base64url JSON. Returns `None` for malformed tokens — the
/// caller decides whether that means "refresh now" or "skip the check".
///
/// Public so `statecraft auth status` can report expiry without a network
/// round-trip. That is the point of the command: the answer to "is my session
/// alive?" is on disk and should not require asking the server.
pub fn jwt_exp_seconds(token: &str) -> Option<u64> {
    let payload_b64 = token.split('.').nth(1)?;
    let payload_bytes = B64_URL.decode(payload_b64).ok()?;
    let payload: Value = serde_json::from_slice(&payload_bytes).ok()?;
    payload.get("exp")?.as_u64()
}

#[derive(Debug, Clone, Copy)]
pub enum SignInFlow {
    SignIn,
    SignUp,
}

#[derive(Debug, Deserialize)]
pub struct SignInResult {
    pub tokens: Option<Tokens>,
    #[serde(default)]
    pub started: bool,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct Tokens {
    pub token: String,
    #[serde(rename = "refreshToken")]
    pub refresh_token: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct ProjectSummary {
    #[serde(rename = "_id")]
    pub id: String,
    pub slug: String,
    pub name: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "workspaceSlug")]
    pub workspace_slug: String,
    #[serde(rename = "workspaceName", default)]
    pub workspace_name: String,
    #[serde(default)]
    pub goal: Option<String>,
    /// `"react"` or `"vue"`, straight off the row. The folder's own
    /// `project.json` carries the same value, but it is written by the disk
    /// loop some time after the project's `SyncEngine` starts, so anything
    /// that runs in the reconcile pass itself has to read it from here.
    #[serde(default = "default_framework")]
    pub framework: String,
    /// Backend serialises JS numbers as `f64`; we round on display.
    #[serde(default, rename = "statesCount")]
    pub states_count: Option<f64>,
    /// Set only on a component-editing project (issue #164). Its presence is
    /// what makes the daemon write `_component.json` into the folder — the one
    /// fact a local coding agent can't derive from anything else there, namely
    /// which file in the repo these frames have to reconcile with.
    #[serde(default, rename = "componentContext")]
    pub component_context: Option<ComponentContext>,
    /// The design system the project uses, as stored on the row.
    #[serde(default, rename = "designSystemId")]
    pub design_system_id: Option<String>,
}

fn default_framework() -> String {
    "react".to_string()
}

#[derive(Debug, Deserialize, Clone)]
pub struct ComponentContext {
    #[serde(rename = "designSystemId")]
    pub design_system_id: String,
    #[serde(rename = "componentName")]
    pub component_name: String,
    #[serde(rename = "componentSourcePath")]
    pub component_source_path: String,
}

#[derive(Debug, Deserialize, Clone)]
pub struct ProjectCreated {
    #[serde(rename = "_id")]
    pub id: String,
    pub slug: String,
}


#[derive(Debug, Deserialize, Clone)]
pub struct DesignSystemRow {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    pub name: String,
    pub slug: String,
    pub yaml: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: f64,
    #[serde(rename = "builtinKey", default)]
    pub builtin_key: Option<String>,
    /// Validation status published by the frontend / CLI import / tray
    /// watcher / periodic health check. Optional for legacy rows.
    #[serde(default)]
    pub status: Option<DesignSystemStatus>,
    /// Daemon-managed publish metadata for `kind: live` rows. Populated
    /// by `publishLocalBundle` after each successful build. Absent for
    /// every other source kind, and for `kind: live` rows that haven't
    /// been published yet.
    #[serde(rename = "publishedBundle", default)]
    pub published_bundle: Option<PublishedBundle>,
    /// Bundle export snapshot from the most recent publish — written to
    /// disk as `_design-systems/<slug>.exports.txt` so coding agents
    /// authoring `scope:` have a copy-from list. Absent for non-live
    /// rows and for live rows that haven't been published since this
    /// column was added.
    #[serde(rename = "bundleExports", default)]
    pub bundle_exports: Option<Vec<String>>,
    /// Exports the last publish recorded as coming from an npm package. A
    /// build compares its own record with this, so a changed record is
    /// published even when the bundle bytes are the same.
    #[serde(rename = "packageExports", default)]
    pub package_exports: Option<Vec<crate::importer::bundler::PackageExport>>,
    /// `'ci'` if the manifest was last pushed by `statecraft publish`;
    /// `'web'` (or absent, which the editor treats as `'web'`) for rows
    /// edited through the workspace's design-systems page.
    #[serde(rename = "manifestSource", default)]
    pub manifest_source: Option<String>,
    /// Authoring framework — `"react"` or `"vue"`. Defaulted server-side
    /// to `"react"` for pre-Vue-support rows (see `backend/designSystems.ts`
    /// list/get queries). Read by the CLI's `project create` so a new
    /// project inherits the DS's framework rather than defaulting to
    /// React. The Backend `projects` table enforces "Vue projects can
    /// only bind to Vue DSes and vice versa" so getting this wrong is
    /// a contract violation.
    #[serde(default)]
    pub framework: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct WorkspaceSummary {
    #[serde(rename = "_id")]
    pub id: String,
    pub name: String,
    pub slug: String,
    pub role: String,
}

#[derive(Debug, Deserialize, Clone)]
pub struct TrashedProject {
    #[serde(rename = "_id")]
    pub id: String,
    pub name: String,
    /// When it moved to Trash, in milliseconds since 1970.
    #[serde(rename = "trashedAt", default)]
    pub trashed_at: f64,
    /// The name or email of the person who moved it to Trash.
    #[serde(rename = "trashedBy", default)]
    pub trashed_by: Option<String>,
    /// Set for a component edit: the ID of the design system it changes.
    #[serde(rename = "editsDesignSystem", default)]
    pub edits_design_system: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct RestoreResult {
    // The server sends every number as a float.
    pub restored: f64,
    pub gone: f64,
    /// Component edits that stay in Trash, because the component has another one.
    pub blocked: Vec<String>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct BundleUploadUrls {
    pub js: String,
    pub css: String,
}

/// One uploaded asset of a multi-asset (code-split) bundle: the storage id
/// the blob landed at plus the metadata the publish mutation records into the
/// row's `bundleAssets` manifest and the `/api/ds-assets/` route serves back.
/// Serialized directly into the mutation args, so the field names match the
/// Backend schema (`path` / `storageId` / `contentType` / `size`).
#[derive(Debug, Clone, Serialize)]
pub struct BundleAssetUpload {
    pub path: String,
    #[serde(rename = "storageId")]
    pub storage_id: String,
    #[serde(rename = "contentType")]
    pub content_type: String,
    pub size: f64,
}

#[derive(Debug, Deserialize, Clone)]
pub struct CreatedApiToken {
    #[serde(rename = "tokenId")]
    pub token_id: String,
    pub token: String,
}

#[derive(Debug, Deserialize, Clone)]
pub struct ApiTokenSummary {
    #[serde(rename = "_id")]
    pub id: String,
    pub name: String,
    #[serde(rename = "createdBy")]
    pub created_by: String,
    #[serde(rename = "createdAt")]
    pub created_at: f64,
    #[serde(rename = "lastUsedAt")]
    pub last_used_at: Option<f64>,
    #[serde(rename = "expiresAt")]
    pub expires_at: Option<f64>,
    #[serde(rename = "revokedAt")]
    pub revoked_at: Option<f64>,
    pub scopes: Vec<String>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct ResolvedDesignSystemForToken {
    #[serde(rename = "designSystemId")]
    pub design_system_id: String,
    pub framework: String,
    #[serde(rename = "publishedJsHash", default)]
    pub published_js_hash: Option<String>,
    // Published CSS bundle hash, so the no-change check can detect a
    // CSS-only rebuild (byte-identical JS, changed CSS). `default` to
    // None keeps back-compat with deployments whose
    // `resolveDesignSystemForToken` predates this field — there the
    // absent value reads as None, which never matches a real CSS hash, so
    // the publisher errs toward re-uploading rather than wrongly skipping.
    #[serde(rename = "publishedCssHash", default)]
    pub published_css_hash: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct DesignSystemCreated {
    #[serde(rename = "_id")]
    pub id: String,
    pub slug: String,
}

#[derive(Debug, Deserialize, Clone)]
pub struct DesignSystemMeta {
    #[serde(rename = "_id")]
    pub id: String,
    pub slug: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: f64,
    #[serde(rename = "builtinKey", default)]
    pub builtin_key: Option<String>,
    /// Validation status — see [`DesignSystemRow::status`].
    #[serde(default)]
    pub status: Option<DesignSystemStatus>,
    /// Daemon-managed publish metadata — see [`DesignSystemRow::published_bundle`].
    #[serde(rename = "publishedBundle", default)]
    pub published_bundle: Option<PublishedBundle>,
}

/// Daemon-managed `publishedBundle` metadata, mirrored from Backend's
/// `designSystems.publishedBundle` column. The daemon's build loop
/// compares `js_hash` against the freshly-built bundle's hash to skip
/// uploads when nothing changed.
#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct PublishedBundle {
    #[serde(rename = "jsHash")]
    pub js_hash: String,
    #[serde(rename = "cssHash", skip_serializing_if = "Option::is_none", default)]
    pub css_hash: Option<String>,
    /// Size of the published CSS chunk in bytes, or `None` for rows
    /// published before this field shipped. The renderer in
    /// `agent_docs::ds_status_md` treats `Some(0)` and `None` differently:
    /// `Some(0)` means "we know the build produced no CSS" (fires the
    /// no-CSS hint), `None` means "this row predates the field" (no
    /// inference). Stored as `f64` because Backend `v.number()` round-trips
    /// JS numbers as floats — `u64` was the original choice but Backend's
    /// JSON wire format would deser-error on every `cssBytes` value
    /// (`floating point 78930.0, expected u64`, 2026-05 round-6 trial).
    #[serde(rename = "cssBytes", skip_serializing_if = "Option::is_none", default)]
    pub css_bytes: Option<f64>,
    #[serde(rename = "publishedAt")]
    pub published_at: f64,
    #[serde(rename = "publishedBy")]
    pub published_by: String,
    /// Set by the publish mutation: `"desktop"` when the tray daemon called
    /// `publishLocalBundle`, `"ci"` when a CI runner called
    /// `publishLocalBundleViaToken`. Optional because rows written before the
    /// CI publisher feature shipped don't have it; readers treat absent as
    /// `"desktop"` for back-compat.
    #[serde(rename = "publisherKind", skip_serializing_if = "Option::is_none", default)]
    pub publisher_kind: Option<String>,
    /// Set only when `publisher_kind == "ci"`. References the
    /// `workspaceApiTokens` row whose bearer authenticated the publish.
    #[serde(rename = "publisherTokenId", skip_serializing_if = "Option::is_none", default)]
    pub publisher_token_id: Option<String>,
}

/// Validation status published by the frontend resolver, the CLI import
/// flow, the tray watcher, or the periodic health check. Mirrors the
/// `designSystems.status` column in Backend and the `ValidationResult`
/// emitted by the Node validator; see `src/adapters/validateForCli.ts`
/// and `backend/designSystems.ts:updateStatus` for the authoritative
/// shapes. Keep these three in lockstep — the JSON round-trips them all.
#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct DesignSystemStatus {
    pub ok: bool,
    pub phase: String,
    pub errors: Vec<DesignSystemStatusError>,
    /// Non-fatal findings (issue #256). Independent of `ok`: a row can be
    /// `ok: true` and still carry these, meaning the build worked but the
    /// manifest, or the bundle it produced, is probably not what the author
    /// meant. Rendered in `_status.md` under the status line.
    ///
    /// Skipped when empty so the mutation argument matches rows written by
    /// binaries that predate the field.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<crate::importer::BuildWarning>,
    #[serde(rename = "checkedAt")]
    pub checked_at: f64,
    pub source: String,
    #[serde(rename = "writerVersion", skip_serializing_if = "Option::is_none", default)]
    pub writer_version: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct DesignSystemStatusError {
    pub path: String,
    pub message: String,
    #[serde(rename = "hintTitle", skip_serializing_if = "Option::is_none", default)]
    pub hint_title: Option<String>,
    #[serde(
        rename = "hintSuggestion",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub hint_suggestion: Option<String>,
    /// A command the user can choose to run before building again. See
    /// [`crate::setup_command`].
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub command: Option<crate::setup_command::SetupCommand>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateMeta {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(rename = "_creationTime")]
    pub creation_time: f64,
    #[serde(rename = "clientId")]
    pub client_id: String,
    pub kind: String,
}

/// The reply to `sync:deleteItems`.
#[derive(Debug, Clone, Default)]
pub struct DeletedItems {
    /// The server had this set already, and changed nothing.
    pub repeated: bool,
    pub projects: HashSet<String>,
    pub frames: HashSet<(String, String)>,
    pub state_vectors: HashMap<String, Vec<u8>>,
}

/// Only `Trash` and `Deleted` let sync remove files.
#[derive(Debug, Clone, PartialEq)]
pub enum ProjectState {
    Live,
    Trash,
    /// Deleted for good, with the state vector of what the server had.
    Deleted(Option<Vec<u8>>),
    /// The server does not have it, or this account cannot open it.
    Unknown,
}

/// The reply to `sync:applyEdits`.
#[derive(Debug, Clone)]
pub struct AppliedEdits {
    /// 1 for each edit: `applied`, `same`, `keptApp`, `keptFile` or `unknown`.
    pub statuses: Vec<String>,
    pub state_vector: Vec<u8>,
}

#[derive(Debug)]
pub struct UpdateBytesRow {
    pub id: String,
    pub client_id: String,
    pub kind: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Deserialize)]
pub struct SeedResult {
    #[serde(default)]
    pub seeded: bool,
}

/// Wire shape returned by `stateRenderStatus:listForProject`. NOTE:
/// `has_fresh_presence` is now always `false` on the wire — the query was
/// made presence-free so its result is cacheable. Real presence freshness
/// comes from [`BackendHttpClient::project_has_fresh_presence`]. The field is
/// kept (with `#[serde(default)]`) only for wire-shape stability across
/// daemon/Backend versions.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateRenderStatusList {
    #[serde(default)]
    pub rows: Vec<StateRenderStatusRow>,
    #[serde(default)]
    pub has_fresh_presence: bool,
}

/// Wire shape returned by `presence:freshnessForProject`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceFreshness {
    #[serde(default)]
    pub fresh: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateRenderStatusRow {
    pub state_id: String,
    #[serde(default)]
    pub parse_error: Option<StateRenderParseError>,
    #[serde(default)]
    pub runtime_error: Option<StateRenderRuntimeError>,
    pub reported_at: f64,
    /// What reported the errors: `daemon` (sync, on save), `browser` or
    /// `agent` (the journey worker).
    #[serde(default)]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateRenderParseError {
    pub message: String,
    #[serde(default)]
    pub line: Option<f64>,
    #[serde(default)]
    pub column: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateRenderRuntimeError {
    pub message: String,
    #[serde(default)]
    pub hint_title: Option<String>,
    #[serde(default)]
    pub hint_suggestion: Option<String>,
    #[serde(default)]
    pub offending_component: Option<String>,
}

/// Payload for [`BackendHttpClient::report_state_render_parse`]. Mirrors
/// the Backend `PARSE_ERROR_SHAPE` in `backend/stateRenderStatus.ts`.
///
/// `PartialEq` lets the sync engine dedup parse pushes: a state's parse
/// result only changes when its code is edited, so unchanged results are
/// skipped instead of re-writing the identical `stateRenderStatus` row every
/// validate cycle (see `push_parse_results_to_backend`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StateRenderParseErrorPayload {
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column: Option<f64>,
}

/// Wire payload for the `designSystems:recordBuildState` mutation. The
/// Backend side discriminates on `kind` and ignores extra fields. Borrowed
/// strings keep daemon call sites cheap (no clone per mutation).
pub enum BuildStateUpdate<'a> {
    Starting {
        started_at_ms: f64,
        phase: &'a str,
        publisher_kind: Option<&'a str>,
    },
    Phase {
        phase: &'a str,
    },
    Ok {
        completed_at_ms: f64,
    },
    /// The build stopped before it finished, for example because the app
    /// quit. Ends the attempt without recording a failure of the change.
    Cancelled {
        completed_at_ms: f64,
    },
    Failed {
        completed_at_ms: f64,
        title: &'a str,
        detail: &'a str,
        suggestion: Option<&'a str>,
        log_path: Option<&'a str>,
    },
}

impl<'a> BuildStateUpdate<'a> {
    fn to_json(&self) -> Value {
        match self {
            Self::Starting {
                started_at_ms,
                phase,
                publisher_kind,
            } => {
                let mut v = json!({
                    "kind": "starting",
                    "startedAtMs": started_at_ms,
                    "phase": phase,
                });
                if let Some(pk) = publisher_kind {
                    v["publisherKind"] = json!(pk);
                }
                v
            }
            Self::Phase { phase } => json!({
                "kind": "phase",
                "phase": phase,
            }),
            Self::Ok { completed_at_ms } => json!({
                "kind": "ok",
                "completedAtMs": completed_at_ms,
            }),
            Self::Cancelled { completed_at_ms } => json!({
                "kind": "cancelled",
                "completedAtMs": completed_at_ms,
            }),
            Self::Failed {
                completed_at_ms,
                title,
                detail,
                suggestion,
                log_path,
            } => {
                let mut err = json!({
                    "title": title,
                    "detail": detail,
                });
                if let Some(s) = suggestion {
                    err["suggestion"] = json!(s);
                }
                if let Some(p) = log_path {
                    err["logPath"] = json!(p);
                }
                json!({
                    "kind": "failed",
                    "completedAtMs": completed_at_ms,
                    "error": err,
                })
            }
        }
    }
}

/// Slim shape returned by `designSystems:getMetaBySlug`. The CLI's
/// `--wait` poll loop reads this every 500ms-to-2s; keep the field set
/// minimal so each poll moves ~200 bytes.
#[derive(Debug, Clone, Deserialize)]
pub struct DesignSystemMetaSlim {
    #[serde(rename = "_id")]
    pub id: String,
    pub slug: String,
    #[serde(rename = "lastBuild", default)]
    pub last_build: Option<LastBuild>,
    /// `publishedBundle.publishedAt`, hoisted to the top level so the
    /// foreign-publish detector can compare timestamps without pulling
    /// the rest of `publishedBundle`.
    #[serde(rename = "publishedAt", default)]
    pub published_at: Option<f64>,
    #[serde(rename = "publisherKind", default)]
    pub publisher_kind: Option<String>,
    /// The warnings in the design system's status, such as a stopped rebuild
    /// loop. Empty from a server that does not send them.
    #[serde(default)]
    pub warnings: Vec<crate::importer::BuildWarning>,
}

/// Status of an outbound run (proposal #208 / export #186). Shared shape —
/// proposals carry `issue_*`, exports carry `pr_*`; the rest overlap.
#[derive(Debug, Deserialize, Clone)]
pub struct OutboundRun {
    #[serde(rename = "_id")]
    pub id: String,
    pub status: String,
    #[serde(rename = "currentPhase", default)]
    pub current_phase: Option<String>,
    #[serde(rename = "lastError", default)]
    pub last_error: Option<String>,
    #[serde(rename = "issueNumber", default)]
    pub issue_number: Option<f64>,
    #[serde(rename = "issueUrl", default)]
    pub issue_url: Option<String>,
    #[serde(rename = "prNumber", default)]
    pub pr_number: Option<f64>,
    #[serde(rename = "prUrl", default)]
    pub pr_url: Option<String>,
    // The produced implementation plan (proposal runs, both destinations).
    // Present once the plan has been generated; used by `propose --out`.
    #[serde(rename = "planTitle", default)]
    pub plan_title: Option<String>,
    #[serde(rename = "planMarkdown", default)]
    pub plan_markdown: Option<String>,
    #[serde(rename = "updatedAt", default)]
    pub updated_at: f64,
}

/// Mirrors a journey-import `runs` row (`kind: "journeyImport"`) for the fields the CLI
/// reads (status / phase / journeys[] etc). Extra fields on the row are
/// ignored via serde's default behavior — keeps the schema migration story
/// loose.
#[derive(Debug, Clone, Deserialize)]
pub struct JourneyImportRun {
    #[serde(rename = "_id")]
    pub id: String,
    pub status: String,
    #[serde(rename = "currentPhase", default)]
    pub current_phase: Option<String>,
    #[serde(rename = "lastError", default)]
    pub last_error: Option<String>,
    #[serde(rename = "projectId", default)]
    pub project_id: Option<String>,
    #[serde(rename = "parentRunId", default)]
    pub parent_run_id: Option<String>,
    #[serde(rename = "attemptId", default)]
    pub attempt_id: Option<String>,
    pub framework: String,
    /// Retired server-side; absent on new rows.
    #[serde(rename = "hostKind", default)]
    pub host_kind: Option<String>,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "repoSource")]
    pub repo_source: JourneyRepoSource,
    #[serde(rename = "targetedJourney", default)]
    pub targeted_journey: Option<JourneyTargeted>,
    #[serde(default)]
    pub journeys: Vec<ProposedJourneySummary>,
    #[serde(rename = "updatedAt")]
    pub updated_at: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct JourneyRepoSource {
    pub kind: String,
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(rename = "ref", default)]
    pub git_ref: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
}

/// Where an agent run should read its code from (issue #247).
///
/// Shared by design-system import and journey import: the two run tables
/// validate `repoSource` identically, and `folder_serve` already takes the run
/// kind as a parameter, so there was never a second shape to model.
///
/// An enum rather than three optional parameters because the arms are mutually
/// exclusive at the mutation too: a folder run that carried a `repo` is a
/// server-side validation error (`folder-repo-forbidden`), so making the
/// combination unrepresentable here means the CLI can't construct it.
#[derive(Debug, Clone)]
pub enum AgentImportSource<'a> {
    /// GitHub `owner/name` when `host` is None; a path on that host otherwise.
    Repo {
        repo_path: &'a str,
        host: Option<&'a str>,
        git_ref: Option<&'a str>,
    },
    /// A directory on this machine, served over the relay by `folder_serve`.
    /// Only the display label crosses the wire.
    Folder { label: &'a str },
}

/// Mirrors a DS-import `runs` row (`kind: "dsImport"`) for the fields the CLI
/// reads. Same loose-schema discipline as [`JourneyImportRun`] — unknown
/// columns are ignored, so a worker-side column addition doesn't break an
/// older binary.
#[derive(Debug, Clone, Deserialize)]
pub struct DesignSystemImportRun {
    #[serde(rename = "_id")]
    pub id: String,
    pub status: String,
    #[serde(rename = "currentPhase", default)]
    pub current_phase: Option<String>,
    #[serde(rename = "lastError", default)]
    pub last_error: Option<String>,
    #[serde(rename = "classifiedHint", default)]
    pub classified_hint: Option<String>,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "repoSource")]
    pub repo_source: JourneyRepoSource,
    /// Present once the agent has staged a config it stands behind — this is
    /// the gate `publishToWorkspace` checks, so the CLI reads it to tell
    /// "parked awaiting your confirmation" from "gave up".
    #[serde(rename = "generatedManifest", default)]
    pub generated_manifest: Option<DsImportGeneratedManifest>,
    #[serde(rename = "proposedComponents", default)]
    pub proposed_components: Vec<DsImportProposedComponent>,
    #[serde(rename = "finalDesignSystemId", default)]
    pub final_design_system_id: Option<String>,
    #[serde(rename = "updatedAt", default)]
    pub updated_at: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DsImportGeneratedManifest {
    #[serde(rename = "statecraftYaml")]
    pub statecraft_yaml: String,
    #[serde(rename = "dsYaml")]
    pub ds_yaml: String,
}

/// Only the fields the CLI prints. The full row carries per-prop schemas and
/// snippets the terminal has no use for.
#[derive(Debug, Clone, Deserialize)]
pub struct DsImportProposedComponent {
    pub name: String,
    #[serde(default)]
    pub included: bool,
    #[serde(default)]
    pub category: Option<String>,
}

/// Result of `designSystemImports:publishToWorkspace`. Both fields are
/// optional because the mutation answers three ways: already-published (id +
/// `done`), accepted (`publishing`), or a retry landing mid-flight
/// (`publishing`, no id).
#[derive(Debug, Clone, Deserialize)]
pub struct DsImportPublishAck {
    #[serde(rename = "designSystemId", default)]
    pub design_system_id: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

/// Result of `journeyImports:authorizeFolderServe` — the rendezvous secret the
/// daemon presents to the relay + where to dial. Issue #223.
#[derive(Debug, Clone, Deserialize)]
pub struct FolderServeGrant {
    #[serde(rename = "runId")]
    pub run_id: String,
    pub secret: String,
    #[serde(rename = "relayUrl")]
    pub relay_url: String,
    #[serde(rename = "expiresAt")]
    pub expires_at: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct JourneyTargeted {
    pub name: String,
    pub summary: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProposedJourneySummary {
    pub id: String,
    pub name: String,
    pub summary: String,
    #[serde(rename = "keyFiles", default)]
    pub key_files: Vec<String>,
    #[serde(rename = "estStateCount", default, deserialize_with = "de_backend_int")]
    pub est_state_count: i64,
    pub picked: bool,
    #[serde(rename = "childRunId", default)]
    pub child_run_id: Option<String>,
}

/// Per-build progress snapshot. Written by the daemon at phase
/// boundaries via `recordBuildState`; read by the CLI's wait loop.
/// See `backend/schema.ts:designSystems.lastBuild` for the source of
/// truth on field semantics.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct LastBuild {
    #[serde(rename = "attemptId")]
    pub attempt_id: String,
    #[serde(rename = "startedAtMs")]
    pub started_at_ms: f64,
    pub phase: String,
    pub status: String,
    #[serde(rename = "completedAtMs", skip_serializing_if = "Option::is_none", default)]
    pub completed_at_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub error: Option<LastBuildError>,
    #[serde(rename = "publisherKind", skip_serializing_if = "Option::is_none", default)]
    pub publisher_kind: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct LastBuildError {
    pub title: String,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub suggestion: Option<String>,
    #[serde(rename = "logPath", skip_serializing_if = "Option::is_none", default)]
    pub log_path: Option<String>,
    /// A command this computer can run before building again. Only this
    /// daemon's own record carries it. The server's `lastBuild` does not.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub command: Option<crate::setup_command::SetupCommand>,
}

/// Where a deployment serves its HTTP routes (`backend/http.ts`), given the
/// URL its functions are called on. The embedded MIT Statecraft backend serves
/// both RPC (`/api/query`, `/api/mutation`, `/api/action`) and custom HTTP
/// routes on the exact same single port, so loopback and single-origin URLs
/// remain unchanged. Split-origin team servers (`api.<domain>` -> `site.<domain>`)
/// and legacy `.backend.cloud` -> `.backend.site` hosts continue to map cleanly.
pub fn http_actions_base(api_url: &str) -> String {
    let trimmed = api_url.trim_end_matches('/');
    let Ok(mut url) = reqwest::Url::parse(trimmed) else {
        return trimmed.to_string();
    };
    let Some(host) = url.host_str().map(str::to_string) else {
        return trimmed.to_string();
    };
    if let Some(name) = host.strip_suffix(".backend.cloud") {
        let _ = url.set_host(Some(&format!("{name}.backend.site")));
    } else if let Some(domain) = host.strip_prefix("api.") {
        let _ = url.set_host(Some(&format!("site.{domain}")));
    }
    url.as_str().trim_end_matches('/').to_string()
}

/// Reactive query wakeup descriptor passed to
/// [`BackendHttpClient::spawn_query_wake_listener`].
#[derive(Clone)]
pub struct QueryWakeSubscription {
    pub path: String,
    pub args: Value,
    pub wake: Arc<Notify>,
}

/// Callback invoked when the multiplexed `/api/sync` WebSocket discovers
/// that the server permanently ended the session ([`SessionGone`]).
pub type SessionGoneFn = Arc<dyn Fn() + Send + Sync>;

struct SubEntry {
    path: String,
    args: Value,
    wake: Arc<Notify>,
    has_since_arg: bool,
    seen_initial: bool,
    wake_on_initial: bool,
}

enum MuxCommand {
    Subscribe {
        id: u64,
        path: String,
        args: Value,
    },
    Unsubscribe {
        id: u64,
    },
}

/// RAII handle for a subscription registered on a [`SyncWsMultiplexer`].
///
/// Dropping the handle removes the entry from the multiplexer registry and
/// enqueues an `unsub` frame over the shared `/api/sync` socket so stopped
/// engines never leak server-side subscriptions.
pub struct SyncSubHandle {
    id: u64,
    subs: Arc<Mutex<HashMap<u64, SubEntry>>>,
    cmd_tx: tokio::sync::mpsc::UnboundedSender<MuxCommand>,
}

impl Drop for SyncSubHandle {
    fn drop(&mut self) {
        lock_recover(&self.subs).remove(&self.id);
        let _ = self.cmd_tx.send(MuxCommand::Unsubscribe { id: self.id });
    }
}

/// Multiplexed `/api/sync` WebSocket client shared across all project and
/// workspace engines for one server session.
///
/// Maintains a single persistent `WS /api/sync` connection, assigns monotonic
/// `u64` subscription IDs, dynamically sends `sub` / `unsub` frames as engines
/// come and go, re-registers all active subscriptions on reconnect (preserving
/// `is_reconnect` wakeup semantics), refreshes expiring JWTs in-place, and
/// surfaces [`SessionGone`] via `on_session_gone`.
pub struct SyncWsMultiplexer {
    next_sub_id: AtomicU64,
    subs: Arc<Mutex<HashMap<u64, SubEntry>>>,
    cmd_tx: tokio::sync::mpsc::UnboundedSender<MuxCommand>,
    stopped: Arc<AtomicBool>,
    stop_notify: Arc<Notify>,
}

impl SyncWsMultiplexer {
    pub fn start(
        client: BackendHttpClient,
        on_session_gone: Option<SessionGoneFn>,
    ) -> Arc<Self> {
        let subs: Arc<Mutex<HashMap<u64, SubEntry>>> = Arc::new(Mutex::new(HashMap::new()));
        let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::unbounded_channel::<MuxCommand>();
        let stopped = Arc::new(AtomicBool::new(false));
        let stop_notify = Arc::new(Notify::new());

        if let Some(ws_url) = ws_sync_url(&client.base_url) {
            let subs_bg = Arc::clone(&subs);
            let stopped_bg = Arc::clone(&stopped);
            let stop_notify_bg = Arc::clone(&stop_notify);
            tokio::spawn(async move {
                let stop_fut = stop_notify_bg.notified();
                tokio::pin!(stop_fut);
                stop_fut.as_mut().enable();
                if stopped_bg.load(Ordering::Relaxed) {
                    return;
                }

                let notify_session_gone = || {
                    if let Some(cb) = &on_session_gone {
                        cb();
                    }
                };

                let mut backoff_ms: u64 = 1_000;
                let mut has_connected_before = false;

                loop {
                    if stopped_bg.load(Ordering::Relaxed) {
                        return;
                    }

                    if client.has_refresh_token()
                        && client.jwt_needs_refresh(PROACTIVE_REFRESH_BUFFER)
                    {
                        if let Err(err) = client.refresh_tokens().await {
                            if is_session_gone(&err) {
                                tracing::debug!("[ws-mux] session gone; stopping multiplexer");
                                notify_session_gone();
                                return;
                            }
                        }
                    }

                    let connect_res = tokio::select! {
                        _ = &mut stop_fut => return,
                        res = tokio::time::timeout(Duration::from_secs(10), connect_async(&ws_url)) => res,
                    };

                    let mut ws = match connect_res {
                        Ok(Ok((stream, _resp))) => stream,
                        Ok(Err(err)) => {
                            tracing::debug!("[ws-mux] connect {ws_url} failed: {err:#}");
                            tokio::select! {
                                _ = &mut stop_fut => return,
                                _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                            }
                            backoff_ms = (backoff_ms.saturating_mul(2)).min(30_000);
                            continue;
                        }
                        Err(_) => {
                            tracing::debug!("[ws-mux] connect {ws_url} timed out");
                            tokio::select! {
                                _ = &mut stop_fut => return,
                                _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                            }
                            backoff_ms = (backoff_ms.saturating_mul(2)).min(30_000);
                            continue;
                        }
                    };

                    // Authenticate if this client holds a bearer JWT.
                    let mut auth_ok = true;
                    let current_token = lock_recover(&client.token).clone();
                    if let Some(tok) = current_token {
                        let auth_msg = json!({
                            "type": "auth",
                            "token": tok,
                            "reqId": 1,
                        });
                        if ws
                            .send(Message::Text(auth_msg.to_string().into()))
                            .await
                            .is_err()
                        {
                            auth_ok = false;
                        } else {
                            match wait_for_ws_auth_reply(&mut ws, &mut stop_fut).await {
                                WsAuthOutcome::Stopped => return,
                                WsAuthOutcome::Ack => {}
                                WsAuthOutcome::Rejected => {
                                    if client.has_refresh_token() {
                                        match client.refresh_tokens().await {
                                            Ok(fresh) => {
                                                let retry_msg = json!({
                                                    "type": "auth",
                                                    "token": fresh.token,
                                                    "reqId": 2,
                                                });
                                                if ws
                                                    .send(Message::Text(retry_msg.to_string().into()))
                                                    .await
                                                    .is_ok()
                                                {
                                                    match wait_for_ws_auth_reply(
                                                        &mut ws,
                                                        &mut stop_fut,
                                                    )
                                                    .await
                                                    {
                                                        WsAuthOutcome::Stopped => return,
                                                        WsAuthOutcome::Ack => {}
                                                        WsAuthOutcome::Rejected
                                                        | WsAuthOutcome::Reset
                                                        | WsAuthOutcome::Disconnected => {
                                                            auth_ok = false;
                                                        }
                                                    }
                                                } else {
                                                    auth_ok = false;
                                                }
                                            }
                                            Err(err) if is_session_gone(&err) => {
                                                tracing::debug!(
                                                    "[ws-mux] session gone on authError; stopping"
                                                );
                                                notify_session_gone();
                                                return;
                                            }
                                            Err(_) => {
                                                auth_ok = false;
                                            }
                                        }
                                    } else {
                                        auth_ok = false;
                                    }
                                }
                                WsAuthOutcome::Disconnected | WsAuthOutcome::Reset => {
                                    auth_ok = false;
                                }
                            }
                        }
                    }

                    if !auth_ok {
                        tokio::select! {
                            _ = &mut stop_fut => return,
                            _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                        }
                        backoff_ms = (backoff_ms.saturating_mul(2)).min(30_000);
                        continue;
                    }

                    // Drain commands queued while disconnected; `subs_bg` is authoritative
                    // for all currently-active subscriptions.
                    while cmd_rx.try_recv().is_ok() {}

                    let is_reconnect = has_connected_before;
                    let initial_subs: Vec<(u64, String, Value)> = {
                        let mut guard = lock_recover(&subs_bg);
                        let mut list: Vec<(u64, String, Value)> = Vec::with_capacity(guard.len());
                        for (&id, entry) in guard.iter_mut() {
                            entry.seen_initial = false;
                            if is_reconnect {
                                entry.wake_on_initial = true;
                            }
                            list.push((id, entry.path.clone(), entry.args.clone()));
                        }
                        list.sort_by_key(|(id, _, _)| *id);
                        list
                    };

                    let mut sent_ids: HashSet<u64> = HashSet::with_capacity(initial_subs.len());
                    let mut send_failed = false;
                    for (id, path, args) in initial_subs {
                        let frame = json!({
                            "type": "sub",
                            "id": id,
                            "path": path,
                            "args": args,
                        });
                        if ws
                            .send(Message::Text(frame.to_string().into()))
                            .await
                            .is_err()
                        {
                            send_failed = true;
                            break;
                        }
                        sent_ids.insert(id);
                    }

                    if send_failed {
                        tokio::select! {
                            _ = &mut stop_fut => return,
                            _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                        }
                        backoff_ms = (backoff_ms.saturating_mul(2)).min(30_000);
                        continue;
                    }

                    // Connection and subscription handshake succeeded.
                    backoff_ms = 1_000;
                    has_connected_before = true;

                    let mut ping_interval = tokio::time::interval(Duration::from_secs(30));
                    ping_interval.tick().await; // consume immediate tick

                    loop {
                        tokio::select! {
                            _ = &mut stop_fut => {
                                let _ = ws.close(None).await;
                                return;
                            }
                            maybe_cmd = cmd_rx.recv() => {
                                match maybe_cmd {
                                    Some(MuxCommand::Subscribe { id, path, args }) => {
                                        if sent_ids.contains(&id) {
                                            continue;
                                        }
                                        if !lock_recover(&subs_bg).contains_key(&id) {
                                            continue;
                                        }
                                        let frame = json!({
                                            "type": "sub",
                                            "id": id,
                                            "path": path,
                                            "args": args,
                                        });
                                        if ws.send(Message::Text(frame.to_string().into())).await.is_err() {
                                            break;
                                        }
                                        sent_ids.insert(id);
                                    }
                                    Some(MuxCommand::Unsubscribe { id }) => {
                                        if sent_ids.remove(&id) {
                                            let frame = json!({
                                                "type": "unsub",
                                                "id": id,
                                            });
                                            if ws.send(Message::Text(frame.to_string().into())).await.is_err() {
                                                break;
                                            }
                                        }
                                    }
                                    None => {
                                        let _ = ws.close(None).await;
                                        return;
                                    }
                                }
                            }
                            _ = ping_interval.tick() => {
                                if client.has_refresh_token()
                                    && client.jwt_needs_refresh(PROACTIVE_REFRESH_BUFFER)
                                {
                                    match client.refresh_tokens().await {
                                        Ok(fresh) => {
                                            let reauth = json!({
                                                "type": "auth",
                                                "token": fresh.token,
                                            });
                                            if ws.send(Message::Text(reauth.to_string().into())).await.is_err() {
                                                break;
                                            }
                                        }
                                        Err(err) if is_session_gone(&err) => {
                                            tracing::debug!(
                                                "[ws-mux] session gone on proactive refresh; stopping"
                                            );
                                            notify_session_gone();
                                            let _ = ws.close(None).await;
                                            return;
                                        }
                                        Err(err) => {
                                            tracing::debug!(
                                                "[ws-mux] proactive refresh failed: {err:#}"
                                            );
                                        }
                                    }
                                }
                                let ping = json!({ "type": "ping" });
                                if ws.send(Message::Text(ping.to_string().into())).await.is_err() {
                                    break;
                                }
                            }
                            maybe_msg = ws.next() => {
                                match maybe_msg {
                                    Some(Ok(Message::Text(txt))) => {
                                        let Ok(v) = serde_json::from_str::<Value>(txt.as_str()) else {
                                            continue;
                                        };
                                        match v.get("type").and_then(Value::as_str) {
                                            Some("batch") => {
                                                if let Some(updates) = v.get("updates").and_then(Value::as_array) {
                                                    let wakes: Vec<Arc<Notify>> = {
                                                        let mut guard = lock_recover(&subs_bg);
                                                        let mut to_wake = Vec::new();
                                                        for item in updates {
                                                            let Some(id) = item.get("id").and_then(Value::as_u64) else {
                                                                continue;
                                                            };
                                                            let Some(entry) = guard.get_mut(&id) else {
                                                                continue;
                                                            };
                                                            if !entry.seen_initial {
                                                                entry.seen_initial = true;
                                                                let non_empty_since_delta = entry.has_since_arg
                                                                    && item
                                                                        .get("value")
                                                                        .and_then(Value::as_array)
                                                                        .is_some_and(|arr| !arr.is_empty());
                                                                if entry.wake_on_initial || non_empty_since_delta {
                                                                    entry.wake_on_initial = false;
                                                                    to_wake.push(Arc::clone(&entry.wake));
                                                                }
                                                            } else {
                                                                to_wake.push(Arc::clone(&entry.wake));
                                                            }
                                                        }
                                                        to_wake
                                                    };
                                                    for wake in wakes {
                                                        wake.notify_one();
                                                    }
                                                }
                                            }
                                            Some("authError") => {
                                                break;
                                            }
                                            _ => {}
                                        }
                                    }
                                    Some(Ok(Message::Ping(payload))) => {
                                        if ws.send(Message::Pong(payload)).await.is_err() {
                                            break;
                                        }
                                    }
                                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                                        break;
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }

                    tokio::select! {
                        _ = &mut stop_fut => return,
                        _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                    }
                    backoff_ms = (backoff_ms.saturating_mul(2)).min(30_000);
                }
            });
        }

        Arc::new(Self {
            next_sub_id: AtomicU64::new(1),
            subs,
            cmd_tx,
            stopped,
            stop_notify,
        })
    }

    /// Register a reactive query subscription on the shared `/api/sync` socket.
    /// Dropping the returned [`SyncSubHandle`] automatically sends `unsub` and
    /// removes the subscription from the registry.
    pub fn subscribe(
        &self,
        path: impl Into<String>,
        args: Value,
        wake: Arc<Notify>,
    ) -> SyncSubHandle {
        let id = self.next_sub_id.fetch_add(1, Ordering::Relaxed);
        let path = path.into();
        let has_since_arg = args.get("since").is_some();
        lock_recover(&self.subs).insert(
            id,
            SubEntry {
                path: path.clone(),
                args: args.clone(),
                wake,
                has_since_arg,
                seen_initial: false,
                wake_on_initial: false,
            },
        );
        let _ = self.cmd_tx.send(MuxCommand::Subscribe { id, path, args });
        SyncSubHandle {
            id,
            subs: Arc::clone(&self.subs),
            cmd_tx: self.cmd_tx.clone(),
        }
    }

    /// Close the shared WebSocket and terminate the background task.
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Relaxed);
        self.stop_notify.notify_waiters();
    }
}

impl Drop for SyncWsMultiplexer {
    fn drop(&mut self) {
        self.stop();
    }
}

enum WsAuthOutcome {
    Ack,
    Rejected,
    /// The Yjs room refused the peer's log generation: its doc must be rebuilt.
    Reset,
    Disconnected,
    Stopped,
}

async fn wait_for_ws_auth_reply<S, F>(ws: &mut S, stop_fut: &mut F) -> WsAuthOutcome
where
    S: futures_util::Stream<Item = std::result::Result<Message, tokio_tungstenite::tungstenite::Error>>
        + futures_util::Sink<Message>
        + Unpin,
    F: std::future::Future<Output = ()> + Unpin,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        tokio::select! {
            _ = &mut *stop_fut => return WsAuthOutcome::Stopped,
            _ = tokio::time::sleep_until(deadline) => return WsAuthOutcome::Disconnected,
            maybe_msg = ws.next() => {
                match maybe_msg {
                    Some(Ok(Message::Text(txt))) => {
                        if let Ok(v) = serde_json::from_str::<Value>(txt.as_str()) {
                            match v.get("type").and_then(Value::as_str) {
                                Some("authAck") => return WsAuthOutcome::Ack,
                                Some("authError") => return WsAuthOutcome::Rejected,
                                Some("reset") => return WsAuthOutcome::Reset,
                                _ => {}
                            }
                        }
                    }
                    Some(Ok(Message::Ping(p))) => {
                        let _ = ws.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                        return WsAuthOutcome::Disconnected;
                    }
                    _ => {}
                }
            }
        }
    }
}

/// Derive the multiplexed WebSocket sync endpoint (`ws(s)://<host>/api/sync`)
/// from an HTTP API base URL.
pub fn ws_sync_url(api_url: &str) -> Option<String> {
    let trimmed = api_url.trim_end_matches('/');
    let mut url = reqwest::Url::parse(trimmed).ok()?;
    let next_scheme = match url.scheme() {
        "http" | "ws" => "ws",
        "https" | "wss" => "wss",
        _ => return None,
    };
    url.set_scheme(next_scheme).ok()?;
    let base_path = url.path().trim_end_matches('/');
    url.set_path(&format!("{base_path}/api/sync"));
    Some(url.to_string())
}

/// Derive the binary Yjs room WebSocket endpoint (`ws(s)://<host>/api/yjs/<project_id>`).
pub fn ws_yjs_room_url(api_url: &str, project_id: &str) -> Option<String> {
    let trimmed = api_url.trim_end_matches('/');
    let mut url = reqwest::Url::parse(trimmed).ok()?;
    let next_scheme = match url.scheme() {
        "http" | "ws" => "ws",
        "https" | "wss" => "wss",
        _ => return None,
    };
    url.set_scheme(next_scheme).ok()?;
    let base_path = url.path().trim_end_matches('/');
    url.set_path(&format!("{base_path}/api/yjs/{project_id}"));
    Some(url.to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn http_actions_base_follows_each_deployment_shape() {
        use super::http_actions_base as f;
        assert_eq!(f("https://happy-otter-1.backend.cloud"), "https://happy-otter-1.backend.site");
        assert_eq!(f("http://127.0.0.1:3290"), "http://127.0.0.1:3290");
        assert_eq!(f("http://127.0.0.1:3290/"), "http://127.0.0.1:3290");
        assert_eq!(f("http://localhost:8080"), "http://localhost:8080");
        assert_eq!(f("https://api.statecraft.example.org"), "https://site.statecraft.example.org");
        assert_eq!(f("https://backend.internal:8443"), "https://backend.internal:8443");
    }

    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Journey and DS import runs are `runs` rows now: they carry `kind`, no
    /// `hostKind`, and PR-review fields the CLI ignores. These are rows read
    /// back from `journeyImports:getById` / `designSystemImports:getById` on a
    /// local stack.
    #[test]
    fn import_runs_deserialize_from_runs_rows() {
        let journey = json!({"_creationTime":1795644242199.872,"_id":"nh77cp0dm21cf7dcfyxrax9cbs8jwh4d","attemptId":"att_1795644243334_s3iu5qt9","createdAt":1795644242199u64,"currentPhase":"repo_clone_not_found","designSystemId":"k971ktfsq94ayea1fgjhxxz9d18jx567","framework":"react","journeys":[],"kind":"journeyImport","lastError":"Couldn't clone this repository.","queuedUserPrompts":[],"repoSource":{"kind":"github","repo":"nobody-here/does-not-exist-xyz"},"status":"failed","targetedJourney":{"name":"Checkout","summary":"x"},"updatedAt":1795644244088u64,"userId":"p173yveva8nrar7fsrkr7wf7dh8jw4ez","workspaceId":"ps7c8j399dmrbkfx5bv8zcve7s8jw2de"});
        let run: JourneyImportRun = serde_json::from_value(journey).unwrap();
        assert_eq!(run.status, "failed");
        assert_eq!(run.current_phase.as_deref(), Some("repo_clone_not_found"));
        assert!(run.host_kind.is_none());
        assert_eq!(run.repo_source.repo.as_deref(), Some("nobody-here/does-not-exist-xyz"));

        let ds = json!({"_creationTime":1795644244312.809,"_id":"nh7dv3m7pzbre4gmz2tcg7athx8jw81g","attemptId":"att_1795644245375_5vo5s8jc","createdAt":1795644244312u64,"currentPhase":"github_clone_not_found","kind":"dsImport","lastError":"Couldn't clone this repository.","notifiedPhase":"github_clone_not_found","queuedUserPrompts":[],"repoSource":{"kind":"github","repo":"nobody-here/does-not-exist-xyz"},"status":"failed","updatedAt":1795644246027u64,"userId":"p173yveva8nrar7fsrkr7wf7dh8jw4ez","workspaceId":"ps7c8j399dmrbkfx5bv8zcve7s8jw2de"});
        let run: DesignSystemImportRun = serde_json::from_value(ds).unwrap();
        assert_eq!(run.status, "failed");
        assert!(run.generated_manifest.is_none());
        assert!(run.proposed_components.is_empty());
    }

    /// Issue #207: the GitHub arm of `exportRuns:create` must keep sending
    /// exactly what it always sent — a bare `owner/name` and no `gitSource` —
    /// or every existing export changes shape for a feature it doesn't use.
    #[test]
    fn export_target_is_unchanged_for_github() {
        let (target, git_source) = build_export_target("acme/web-ui", None);
        assert_eq!(target, "acme/web-ui");
        assert!(git_source.is_none());
    }

    /// The git arm: `targetRepo` carries the display string (`host/path`, what
    /// the run page renders) while the real coordinates go in `gitSource`.
    /// Nested groups survive intact, which is why `repoPath` is one field
    /// rather than an `owner`/`repo` split.
    #[test]
    fn export_target_splits_display_from_coordinates_on_another_host() {
        let (target, git_source) =
            build_export_target("group/subgroup/project", Some("gitlab.com"));
        assert_eq!(target, "gitlab.com/group/subgroup/project");
        assert_eq!(
            git_source.expect("gitSource on the git arm"),
            json!({ "host": "gitlab.com", "repoPath": "group/subgroup/project" }),
        );
    }

    /// C2 / issue #208: `github-issue` and `markdown` are bare `{ kind }` — the
    /// shape that always shipped. Sending anything more would change every
    /// existing proposal payload for a field those kinds don't have.
    #[test]
    fn destination_is_bare_for_github_issue_and_markdown() {
        assert_eq!(
            build_destination("github-issue", None, None),
            json!({ "kind": "github-issue" }),
        );
        assert_eq!(
            build_destination("markdown", None, None),
            json!({ "kind": "markdown" }),
        );
    }

    /// The bug this fixes: `linear`/`notion` must fold their id into the
    /// destination, or the server's discriminated-union validator rejects the
    /// create. `cmd_propose` guarantees the id is present for its kind.
    #[test]
    fn destination_carries_the_id_for_linear_and_notion() {
        assert_eq!(
            build_destination("linear", Some("team_123"), None),
            json!({ "kind": "linear", "teamId": "team_123" }),
        );
        assert_eq!(
            build_destination("notion", None, Some("page_abc")),
            json!({ "kind": "notion", "parentId": "page_abc" }),
        );
    }

    /// The JSON body of a recorded request.
    fn request_body(raw: &str) -> Value {
        let body = raw.split("\r\n\r\n").nth(1).unwrap_or_default();
        serde_json::from_str(body).unwrap_or_else(|e| panic!("bad body {body}: {e}"))
    }

    /// A design system added from a folder used to turn every CLI export into
    /// a folder handoff that nothing served, so the run failed. The CLI always
    /// asks for a change request, and names the coding agent when there is one.
    #[tokio::test]
    async fn export_create_sends_target_repo_states_and_coding_agent() {
        let (url, _, seen) =
            recording_server(200, r#"{"status":"success","value":{"runId":"r1"}}"#).await;
        let client = BackendHttpClient::new(url).with_token("jwt");
        let states = vec!["s1".to_string(), "s2".to_string()];
        let run = client
            .export_create(
                "w1", "p1", "feature", &states, "acme/web", None, "main", None, false, None,
                Some("Claude Code"),
            )
            .await
            .unwrap();
        assert_eq!(run, "r1");
        let sent = request_body(&lock_recover(&seen)[0]);
        let args = &sent["args"][0];
        assert_eq!(sent["path"], "exportRuns:create");
        assert_eq!(args["target"], "repo");
        assert_eq!(args["exportUnit"], "feature");
        assert_eq!(args["selectedStateIds"], json!(["s1", "s2"]));
        assert_eq!(args["codingAgent"], "Claude Code");

        // With a key there is no agent, and with no states every state is used.
        let args = build_export_args(
            "w1", "p1", "feature", &[], "acme/web", None, "main", None, false, None, None,
        );
        assert_eq!(args["target"], "repo");
        assert!(!args.contains_key("selectedStateIds"));
        assert!(!args.contains_key("codingAgent"));
    }

    #[tokio::test]
    async fn journey_create_names_the_coding_agent_only_when_given_one() {
        let (url, _, seen) =
            recording_server(200, r#"{"status":"success","value":{"runId":"r3"}}"#).await;
        let client = BackendHttpClient::new(url).with_token("jwt");
        let source = AgentImportSource::Repo { repo_path: "acme/app", host: None, git_ref: None };
        let run = client
            .journey_create("w1", "ds1", "react", &source, Some(("Checkout", "Pay.")), Some("Codex"))
            .await
            .unwrap();
        assert_eq!(run, "r3");
        client.journey_create("w1", "ds1", "react", &source, None, None).await.unwrap();
        let seen = lock_recover(&seen).clone();
        let one = request_body(&seen[0]);
        assert_eq!(one["path"], "journeyImports:create");
        assert_eq!(one["args"][0]["codingAgent"], "Codex");
        assert_eq!(one["args"][0]["targetedJourney"]["name"], "Checkout");
        let two = request_body(&seen[1]);
        assert!(two["args"][0].get("codingAgent").is_none(), "{two}");
        assert!(two["args"][0].get("targetedJourney").is_none(), "{two}");
    }

    #[tokio::test]
    async fn proposal_create_sends_the_state_and_coding_agent() {
        let (url, _, seen) =
            recording_server(200, r#"{"status":"success","value":{"runId":"r2"}}"#).await;
        let client = BackendHttpClient::new(url).with_token("jwt");
        client
            .proposal_create(
                "w1", "p1", Some("s1"), "acme/web", None, None, "markdown", None, None, None,
                Some("Codex"),
            )
            .await
            .unwrap();
        client
            .proposal_create(
                "w1", "p1", None, "acme/web", None, None, "markdown", None, None, None, None,
            )
            .await
            .unwrap();
        let seen = lock_recover(&seen).clone();
        let one = request_body(&seen[0]);
        assert_eq!(one["path"], "proposalRuns:create");
        assert_eq!(one["args"][0]["exportUnit"], json!({ "kind": "state", "stateId": "s1" }));
        assert_eq!(one["args"][0]["codingAgent"], "Codex");
        let all = request_body(&seen[1]);
        assert_eq!(all["args"][0]["exportUnit"], json!({ "kind": "project" }));
        assert!(all["args"][0].get("codingAgent").is_none());
    }

    /// Stand up a throwaway HTTP server on loopback that answers every request
    /// with `status`/`body`, counting how many it saw. Returns its base URL and
    /// the counter. Enough of an HTTP server for `call_once`, which only reads
    /// the status line and the body.
    async fn fake_server(
        status: u16,
        body: &'static str,
    ) -> (String, std::sync::Arc<AtomicUsize>) {
        let (url, hits, _) = recording_server(status, body).await;
        (url, hits)
    }

    /// As [`fake_server`], but also hands back every request it received, raw.
    /// Needed because `a_refresh_never_carries_a_bearer` tests for a header
    /// that must be absent, which response-mocking cannot observe.
    async fn recording_server(
        status: u16,
        body: &'static str,
    ) -> (
        String,
        std::sync::Arc<AtomicUsize>,
        std::sync::Arc<Mutex<Vec<String>>>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits_bg = hits.clone();
        let seen = std::sync::Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_bg = seen.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    return;
                };
                hits_bg.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                lock_recover(&seen_bg)
                    .push(String::from_utf8_lossy(&buf[..n]).into_owned());
                let res = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\n\
                     Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len(),
                );
                let _ = sock.write_all(res.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        (format!("http://{addr}"), hits, seen)
    }

    /// Regression test for issue #248's second cause.
    ///
    /// `refresh_tokens` used to go through `call_once`, which attaches the
    /// current bearer to everything. Backend authenticates before dispatching,
    /// so once the JWT had expired the refresh request was rejected whole and
    /// `auth:signIn` never ran, leaving the CLI unable to recover however valid
    /// its refresh token was. Asserted on the wire, against the real
    /// `refresh_tokens`, because the bug is a header we must not send.
    #[tokio::test]
    async fn a_refresh_never_carries_a_bearer() {
        let (url, _, seen) = recording_server(
            200,
            r#"{"status":"success","value":{"tokens":{"token":"new-jwt","refreshToken":"new-rt"}}}"#,
        )
        .await;

        let client = BackendHttpClient::new(url)
            // Exactly the state that broke: a token we still hold, but which
            // the server will refuse.
            .with_token("an-expired-but-validly-signed-jwt")
            .with_refresh_token(Some("still-good-rt".to_string()));

        let tokens = client.refresh_tokens().await.expect("refresh must succeed");
        assert_eq!(tokens.token, "new-jwt");

        let requests = lock_recover(&seen).clone();
        assert_eq!(requests.len(), 1, "expected exactly one POST");
        let req = &requests[0];
        assert!(
            !req.to_lowercase().contains("authorization"),
            "the refresh must carry no Authorization header, or an expired JWT \
             makes recovery impossible (#248). Request was:\n{req}",
        );
        // The bearer's absence is only meaningful if the refresh token was
        // actually presented — otherwise a request that sent nothing at all
        // would pass this test.
        assert!(
            req.contains("still-good-rt"),
            "the refresh token belongs in the body: {req}",
        );
    }

    /// The two failures that look alike on the wire and must not be treated
    /// alike. A dead session is the ONLY thing allowed to reach
    /// `auth::mark_expired()` and tell the user to log in again; a transport
    /// failure must stay recoverable, because the next invocation will work.
    #[tokio::test]
    async fn a_dead_session_is_terminal_but_a_transport_failure_is_not() {
        // Server destroyed the session: HTTP 200, `tokens: null`.
        let (dead_url, _) = fake_server(200, r#"{"status":"success","value":{"tokens":null}}"#).await;
        let dead = BackendHttpClient::new(dead_url)
            .with_token("jwt")
            .with_refresh_token(Some("rt".to_string()));
        let err = dead
            .refresh_tokens()
            .await
            .expect_err("a null-tokens answer is a failure");
        assert!(
            is_session_gone(&err),
            "the one terminal outcome must be recognised: {err:#}",
        );
        // And it must survive being wrapped, which is how every caller sees it.
        let wrapped = Err::<(), _>(err)
            .context("token refresh failed")
            .unwrap_err();
        assert!(
            is_session_gone(&wrapped),
            "must still be detectable through .context(): {wrapped:#}",
        );

        // A 5xx is a transient server failure rather than the session ending.
        let (flaky_url, _) = fake_server(503, "upstream unavailable").await;
        let flaky = BackendHttpClient::new(flaky_url)
            .with_token("jwt")
            .with_refresh_token(Some("rt".to_string()));
        let err = flaky.refresh_tokens().await.expect_err("503 fails");
        assert!(
            !is_session_gone(&err),
            "a transient failure must never log the user out: {err:#}",
        );
    }

    /// Issue #248, the failure the user actually saw, modelled exactly: the
    /// TOCTOU. Disk **agrees** with us when we read it under the lock, so we go
    /// to the network — and by the time the POST lands a sibling has rotated
    /// the token and the server 401s. That is a *lost race*, not an expiry: the
    /// winner's pair is valid and now sitting on disk, so `refresh_tokens` must
    /// re-read, adopt it, and succeed. Before the fix the 401 propagated, the
    /// tray turned it into `mark_expired()`, and the CLI demanded a manual
    /// login while good credentials sat right there.
    ///
    /// The two-answer load callback IS the race — a callback that disagreed
    /// from the start would be caught by the pre-POST sibling check and never
    /// reach the branch under test (that path has its own test below).
    ///
    /// Asserted against the real `refresh_tokens` over a real socket, not a
    /// re-implementation of its logic.
    #[tokio::test]
    async fn a_refresh_that_loses_a_race_adopts_the_winners_tokens() {
        let (url, hits) = fake_server(401, r#"{"code":"Unauthenticated"}"#).await;

        let reads = std::sync::Arc::new(AtomicUsize::new(0));
        let reads_cb = reads.clone();
        let client = BackendHttpClient::new(url)
            .with_token("stale-jwt")
            .with_refresh_token(Some("ours-then-rotated".to_string()))
            .with_load_callback(Arc::new(move || {
                // First read: disk still holds our token — nothing to adopt.
                // Second read (after the 401): the sibling has won and written.
                let winner = reads_cb.fetch_add(1, Ordering::SeqCst) > 0;
                Some(if winner {
                    Tokens {
                        token: "winners-jwt".to_string(),
                        refresh_token: Some("winners-rt".to_string()),
                    }
                } else {
                    Tokens {
                        token: "stale-jwt".to_string(),
                        refresh_token: Some("ours-then-rotated".to_string()),
                    }
                })
            }));

        let tokens = client
            .refresh_tokens()
            .await
            .expect("a lost race must not surface as an error");

        assert_eq!(tokens.token, "winners-jwt");
        assert_eq!(tokens.refresh_token.as_deref(), Some("winners-rt"));
        // And the adoption must stick, or the next call re-POSTs the dead token.
        assert_eq!(
            lock_recover(&client.refresh_token).as_deref(),
            Some("winners-rt"),
        );
        assert_eq!(lock_recover(&client.token).as_deref(), Some("winners-jwt"));
        assert_eq!(
            hits.load(Ordering::SeqCst),
            1,
            "should have POSTed once and then read disk, not retried the network",
        );
        assert_eq!(
            reads.load(Ordering::SeqCst),
            2,
            "the race only exists if disk was read before AND after the POST",
        );
    }

    /// The other half of the same branch, and the one that keeps the fix
    /// honest: when disk still holds the very token the server rejected, nobody
    /// won a race — the session is genuinely gone. That error MUST propagate,
    /// because it's what the tray's `mark_expired()` and the CLI's "run
    /// `statecraft login`" message hang off.
    ///
    /// The server's answer here is the *real* shape of a dead session — HTTP
    /// 200 with `tokens: null` — not the 401 this test used to assert. A 401
    /// was only ever reachable because we sent our own expired bearer, and
    /// treating that as terminal is what locked people out.
    #[tokio::test]
    async fn a_genuine_expiry_still_fails() {
        let (url, _) =
            fake_server(200, r#"{"status":"success","value":{"tokens":null}}"#).await;

        let client = BackendHttpClient::new(url)
            .with_token("stale-jwt")
            .with_refresh_token(Some("the-dead-one".to_string()))
            .with_load_callback(Arc::new(|| {
                Some(Tokens {
                    token: "stale-jwt".to_string(),
                    // Same token we just presented — no sibling refreshed.
                    refresh_token: Some("the-dead-one".to_string()),
                })
            }));

        let err = client
            .refresh_tokens()
            .await
            .expect_err("a real expiry must not be swallowed");
        assert!(
            is_session_gone(&err),
            "the tray's is_auth_expired and the CLI's login prompt both key off \
             this: {err:#}",
        );
    }

    /// The pre-POST sibling check: if disk already disagrees with us when we
    /// take the lock, a sibling refreshed while we waited and there is nothing
    /// to ask the server. Guarded by hit count — the point is the network call
    /// that DOESN'T happen.
    #[tokio::test]
    async fn a_sibling_refresh_on_disk_skips_the_network_entirely() {
        let (url, hits) = fake_server(500, "boom").await;

        let client = BackendHttpClient::new(url)
            .with_token("stale-jwt")
            .with_refresh_token(Some("ours".to_string()))
            .with_load_callback(Arc::new(|| {
                Some(Tokens {
                    token: "fresh-jwt".to_string(),
                    refresh_token: Some("fresh-rt".to_string()),
                })
            }));

        let tokens = client.refresh_tokens().await.expect("adopts from disk");
        assert_eq!(tokens.token, "fresh-jwt");
        assert_eq!(hits.load(Ordering::SeqCst), 0, "must not hit the network");
    }

    /// Backend redacts `errorMessage` on a production deployment and the whole
    /// cause lives in `errorData`. This payload carries no `message`, only a
    /// code and an action, so it exercises the per-code wording, not the
    /// passthrough branch.
    #[test]
    fn app_error_reads_as_english_and_names_the_next_step() {
        let msg = app_error_message(&json!({
            "code": "FORBIDDEN_ROLE",
            "hint": "editor",
            "action": "add-byo-key",
        }))
        .expect("FORBIDDEN_ROLE is one of ours");

        assert!(msg.contains("editor"), "keeps the backend's own hint: {msg}");
        assert!(msg.contains("Integrations"), "names the action: {msg}");
        assert!(!msg.contains("Server Error"));
    }

    /// Anything we don't recognise must fall THROUGH to `errorMessage` rather than
    /// be swallowed — a new code added on the server should degrade, not vanish.
    #[test]
    fn a_payload_that_isnt_ours_falls_through() {
        assert!(app_error_message(&json!({ "detail": "something else" })).is_none());
        assert!(app_error_message(&json!("a bare string")).is_none());
    }

    /// When the backend supplies its own `message`, it wins — it knows more than a
    /// generic per-code sentence does.
    #[test]
    fn the_backends_own_message_wins() {
        let msg = app_error_message(&json!({
            "code": "PRECONDITION",
            "message": "Install Statecraft's GitHub App on \"acme\" before exporting to it.",
            "action": "reconnect-github",
        }))
        .unwrap();
        assert!(msg.starts_with("Install Statecraft's GitHub App"));
    }

    #[test]
    fn ws_sync_url_converts_http_and_https_origins() {
        assert_eq!(
            ws_sync_url("http://127.0.0.1:3290"),
            Some("ws://127.0.0.1:3290/api/sync".to_string())
        );
        assert_eq!(
            ws_sync_url("http://127.0.0.1:3290/"),
            Some("ws://127.0.0.1:3290/api/sync".to_string())
        );
        assert_eq!(
            ws_sync_url("https://api.statecraft.example.org"),
            Some("wss://api.statecraft.example.org/api/sync".to_string())
        );
    }

    #[tokio::test]
    async fn query_wake_listener_authenticates_subscribes_and_notifies_on_batch() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();

            // 1. Expect auth frame
            let auth_frame = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let auth_val: Value = serde_json::from_str(&auth_frame).unwrap();
            assert_eq!(auth_val["type"], "auth");
            assert_eq!(auth_val["token"], "test-jwt");
            ws.send(Message::Text(
                json!({ "type": "authAck", "ok": true, "reqId": 1 })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();

            // 2. Expect sub frame
            let sub_frame = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let sub_val: Value = serde_json::from_str(&sub_frame).unwrap();
            assert_eq!(sub_val["type"], "sub");
            assert_eq!(sub_val["id"], 1);
            assert_eq!(sub_val["path"], "yjsUpdates:listIdsForProject");

            // 3. Initial empty baseline batch (should not trigger wake)
            ws.send(Message::Text(
                json!({
                    "type": "batch",
                    "updates": [{ "id": 1, "status": "success", "value": [] }]
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();

            tokio::time::sleep(Duration::from_millis(25)).await;

            // 4. Subsequent mutation invalidation batch (must wake subscriber immediately)
            ws.send(Message::Text(
                json!({
                    "type": "batch",
                    "updates": [{ "id": 1, "status": "success", "value": [{ "_id": "u1" }] }]
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();

            // Keep socket open until client closes on stop_notify
            let _ = ws.next().await;
        });

        let wake = Arc::new(Notify::new());
        let stop = Arc::new(Notify::new());
        let client = BackendHttpClient::new(format!("http://{addr}")).with_token("test-jwt");
        client.spawn_query_wake_listener(
            vec![QueryWakeSubscription {
                path: "yjsUpdates:listIdsForProject".to_string(),
                args: json!({ "projectId": "p1", "since": 100.0 }),
                wake: Arc::clone(&wake),
            }],
            Arc::clone(&stop),
        );

        tokio::time::timeout(Duration::from_secs(2), wake.notified())
            .await
            .expect("wake notification must arrive on invalidation batch");

        stop.notify_waiters();
        let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
    }

    #[tokio::test]
    async fn yjs_room_client_receives_updates_and_sends_none() {
        use std::sync::atomic::AtomicBool;
        use yrs::{Array, Doc, ReadTxn, StateVector, Transact};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_doc = Doc::new();
        {
            let states = server_doc.get_or_insert_array("states");
            let mut txn = server_doc.transact_mut();
            states.push_back(&mut txn, "from-server");
        }
        let server_full = server_doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());

        let (received_tx, received_rx) = tokio::sync::oneshot::channel::<bool>();

        let server_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();

            // 1. Expect auth frame
            let auth_txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let auth_json: Value = serde_json::from_str(&auth_txt).unwrap();
            assert_eq!(auth_json["type"], "auth");
            ws.send(Message::Text(
                json!({ "type": "authAck", "ok": true, "canWrite": true })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();

            // 2. Expect binary `0x01 || client_sv`
            let step1 = ws.next().await.unwrap().unwrap().into_data();
            assert_eq!(step1[0], 0x01);

            // 3. Push binary `0x02 || server_full`
            let mut reply = Vec::with_capacity(1 + server_full.len());
            reply.push(0x02);
            reply.extend_from_slice(&server_full);
            ws.send(Message::Binary(reply.into())).await.unwrap();

            // 4. The client does not send its own change, even when asked.
            ws.send(Message::Binary(vec![0x01].into())).await.unwrap();
            let next = tokio::time::timeout(Duration::from_millis(300), ws.next()).await;
            let _ = received_tx.send(next.is_err());

            let _ = ws.next().await;
        });

        let client_doc = Arc::new(Doc::new());
        let room_active = Arc::new(AtomicBool::new(false));
        let behind = Arc::new(Notify::new());
        let stop = Arc::new(Notify::new());

        let client = BackendHttpClient::new(format!("http://{addr}")).with_token("test-jwt");
        client.spawn_yjs_room_client(
            "proj-1".to_string(),
            "daemon-1".to_string(),
            Arc::clone(&client_doc),
            b"remote",
            Arc::clone(&room_active),
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            Arc::clone(&behind),
            Arc::clone(&stop),
        );

        // Wait for server update (`"from-server"`) to apply to `client_doc`
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let len = {
                let states = client_doc.get_or_insert_array("states");
                let txn = client_doc.transact();
                states.len(&txn)
            };
            if len == 1 && room_active.load(Ordering::Relaxed) {
                break;
            }
            assert!(tokio::time::Instant::now() < deadline, "timed out waiting for server Yjs sync");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let sent_nothing =
            tokio::time::timeout(Duration::from_secs(2), received_rx).await.unwrap().unwrap();
        assert!(sent_nothing);
        // The server said that it has no changes, and this document has some.
        tokio::time::timeout(Duration::from_secs(2), behind.notified()).await.unwrap();

        stop.notify_waiters();
        let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
    }

    /// R2-C1: the room client reports its doc's log generation, and when the
    /// room answers `reset` it marks the engine stale, stops syncing, and
    /// applies nothing from the new log onto the old doc.
    #[tokio::test]
    async fn yjs_room_client_stops_and_marks_stale_on_reset() {
        use std::sync::atomic::AtomicBool;
        use yrs::{Array, Doc, ReadTxn, StateVector, Transact};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (gen_tx, gen_rx) = tokio::sync::oneshot::channel::<Value>();

        let new_doc = Doc::new();
        {
            let states = new_doc.get_or_insert_array("states");
            let mut txn = new_doc.transact_mut();
            states.push_back(&mut txn, "vue-clean-starter");
        }
        let new_full = new_doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());

        let server_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let auth_txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let auth_json: Value = serde_json::from_str(&auth_txt).unwrap();
            let _ = gen_tx.send(auth_json["generation"].clone());
            // The doc came from an older generation: reset, then (as an
            // out-of-order server might) push the new log anyway.
            ws.send(Message::Text(
                json!({ "type": "reset", "generation": "gen-new" }).to_string().into(),
            ))
            .await
            .unwrap();
            let mut frame = vec![0x02];
            frame.extend_from_slice(&new_full);
            let _ = ws.send(Message::Binary(frame.into())).await;
            let _ = ws.next().await;
        });

        let old_doc = Arc::new(Doc::new());
        {
            let states = old_doc.get_or_insert_array("states");
            let mut txn = old_doc.transact_mut();
            states.push_back(&mut txn, "react-initial-1");
        }
        let room_active = Arc::new(AtomicBool::new(false));
        let stale = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(Notify::new());

        let client = BackendHttpClient::new(format!("http://{addr}")).with_token("test-jwt");
        client.spawn_yjs_room_client(
            "proj-1".to_string(),
            "daemon-1".to_string(),
            Arc::clone(&old_doc),
            b"remote",
            Arc::clone(&room_active),
            Arc::new(Mutex::new(Some("gen-old".to_string()))),
            Arc::clone(&stale),
            Arc::new(Notify::new()),
            Arc::clone(&stop),
        );

        let sent_generation = tokio::time::timeout(Duration::from_secs(2), gen_rx)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(sent_generation, json!("gen-old"));

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while !stale.load(Ordering::Relaxed) {
            assert!(tokio::time::Instant::now() < deadline, "reset never marked the doc stale");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!room_active.load(Ordering::Relaxed));
        let states: Vec<String> = {
            let arr = old_doc.get_or_insert_array("states");
            let txn = old_doc.transact();
            arr.iter(&txn).map(|v| v.to_string(&txn)).collect()
        };
        assert_eq!(states, vec!["react-initial-1".to_string()]);

        stop.notify_waiters();
        let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
    }

    #[tokio::test]
    async fn sync_ws_multiplexer_shares_one_socket_and_unsubs_on_drop() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let (unsub_tx, unsub_rx) = tokio::sync::oneshot::channel::<u64>();
        let server_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();

            // 1. Auth handshake
            let auth_txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let auth_val: Value = serde_json::from_str(&auth_txt).unwrap();
            assert_eq!(auth_val["type"], "auth");
            ws.send(Message::Text(
                json!({ "type": "authAck", "ok": true, "reqId": 1 })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();

            // 2. Receive sub 1 (registered before/during connect)
            let sub1_txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let sub1: Value = serde_json::from_str(&sub1_txt).unwrap();
            assert_eq!(sub1["type"], "sub");
            assert_eq!(sub1["id"], 1);
            assert_eq!(sub1["path"], "yjsUpdates:latestWatermarkForProject");

            // Baseline for sub 1
            ws.send(Message::Text(
                json!({
                    "type": "batch",
                    "updates": [{ "id": 1, "status": "success", "value": { "ts": 1 } }]
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();

            // 3. Receive dynamically added sub 2 over the SAME socket
            let sub2_txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let sub2: Value = serde_json::from_str(&sub2_txt).unwrap();
            assert_eq!(sub2["type"], "sub");
            assert_eq!(sub2["id"], 2);
            assert_eq!(sub2["path"], "designSystems:listMetaForWorkspace");

            // Baseline + update for sub 2
            ws.send(Message::Text(
                json!({
                    "type": "batch",
                    "updates": [{ "id": 2, "status": "success", "value": [] }]
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
            ws.send(Message::Text(
                json!({
                    "type": "batch",
                    "updates": [{ "id": 2, "status": "success", "value": [{ "_id": "ds1" }] }]
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();

            // 4. Expect unsub for sub 1 when its RAII SyncSubHandle is dropped
            let unsub_txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let unsub_val: Value = serde_json::from_str(&unsub_txt).unwrap();
            assert_eq!(unsub_val["type"], "unsub");
            let _ = unsub_tx.send(unsub_val["id"].as_u64().unwrap());

            let _ = ws.next().await;
        });

        let client = BackendHttpClient::new(format!("http://{addr}")).with_token("test-jwt");
        let mux = SyncWsMultiplexer::start(client, None);

        let wake1 = Arc::new(Notify::new());
        let handle1 = mux.subscribe(
            "yjsUpdates:latestWatermarkForProject",
            json!({ "projectId": "p1" }),
            Arc::clone(&wake1),
        );

        // Give sub 1 a moment to register, then dynamically add sub 2 on the same socket
        tokio::time::sleep(Duration::from_millis(50)).await;
        let wake2 = Arc::new(Notify::new());
        let _handle2 = mux.subscribe(
            "designSystems:listMetaForWorkspace",
            json!({ "workspaceId": "w1" }),
            Arc::clone(&wake2),
        );

        tokio::time::timeout(Duration::from_secs(2), wake2.notified())
            .await
            .expect("sub 2 must wake on invalidation batch");

        // Drop handle1 -> must send `unsub` with id 1
        drop(handle1);
        let unsubbed_id = tokio::time::timeout(Duration::from_secs(2), unsub_rx)
            .await
            .expect("unsub frame must arrive")
            .unwrap();
        assert_eq!(unsubbed_id, 1);

        mux.stop();
        let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
    }

    #[tokio::test]
    async fn sync_ws_multiplexer_reregisters_active_subs_on_reconnect() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            // Connection #1: auth, accept sub 1, send baseline, then drop socket
            {
                let (tcp, _) = listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
                let _ = ws.next().await.unwrap().unwrap();
                ws.send(Message::Text(
                    json!({ "type": "authAck", "ok": true, "reqId": 1 })
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
                let sub_txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let sub_val: Value = serde_json::from_str(&sub_txt).unwrap();
                assert_eq!(sub_val["type"], "sub");
                assert_eq!(sub_val["id"], 1);
                ws.send(Message::Text(
                    json!({
                        "type": "batch",
                        "updates": [{ "id": 1, "status": "success", "value": { "ts": 1 } }]
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
                let _ = ws.close(None).await;
            }

            // Connection #2: expect reconnect auth + re-registered sub 1; baseline MUST wake
            {
                let (tcp, _) = listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
                let _ = ws.next().await.unwrap().unwrap();
                ws.send(Message::Text(
                    json!({ "type": "authAck", "ok": true, "reqId": 1 })
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
                let sub_txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let sub_val: Value = serde_json::from_str(&sub_txt).unwrap();
                assert_eq!(sub_val["type"], "sub");
                assert_eq!(sub_val["id"], 1);
                ws.send(Message::Text(
                    json!({
                        "type": "batch",
                        "updates": [{ "id": 1, "status": "success", "value": { "ts": 2 } }]
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
                let _ = ws.next().await;
            }
        });

        let client = BackendHttpClient::new(format!("http://{addr}")).with_token("test-jwt");
        let mux = SyncWsMultiplexer::start(client, None);
        let wake = Arc::new(Notify::new());
        let _handle = mux.subscribe(
            "yjsUpdates:latestWatermarkForProject",
            json!({ "projectId": "p1" }),
            Arc::clone(&wake),
        );

        // Wait for reconnect + baseline wakeup (1s initial reconnect backoff)
        tokio::time::timeout(Duration::from_secs(4), wake.notified())
            .await
            .expect("reconnect baseline must wake subscriber");

        mux.stop();
        let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
    }
}
