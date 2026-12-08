//! PKCE-style browser sign-in handoff primitives.
//!
//! Shared by every native surface that hands sign-in off to the system browser
//! rather than collecting a password itself: the macOS tray
//! (`statecraft://auth-callback` deep link) and the CLI (a loopback HTTP
//! redirect). Both open the editor's `/auth/desktop` page, which mints a
//! one-shot `desktopAuthTickets` row against the challenge, redeemable only by
//! whoever holds the matching verifier. Tokens never travel in a URL, so a
//! leaked redirect is useless on replay. See `.claude/docs/tray.md`.
//!
//! Lives in `core` so the two surfaces cannot drift: a CLI that hashed its
//! verifier differently would fail redemption with no useful error.

use anyhow::{bail, Context, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// 32 random bytes, base64url, used for both the `state` nonce and the PKCE
/// `codeVerifier`. 43 chars, which is what the editor's `CHALLENGE_PATTERN`
/// expects.
pub fn random_token() -> String {
    let mut bytes = [0u8; 32];
    // `getrandom` via the OS RNG, the same source `rand::thread_rng` pulls
    // from. Called directly so we don't carry a `rand` dep just for this.
    getrandom::getrandom(&mut bytes).expect("OS RNG unavailable");
    URL_SAFE_NO_PAD.encode(bytes)
}

/// `base64url(sha256(verifier))`, the value that goes in the URL. It must
/// match what `desktopAuth.consumeTicket` recomputes server-side.
pub fn pkce_challenge(verifier: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(hasher.finalize())
}

/// Minimal percent-encoding sufficient for URL query components. The tokens we
/// pass are already base64url so only `=` and `+` matter in theory, but escape
/// anything outside unreserved characters anyway so the function is reusable
/// for `redirect` (which contains `:` and `/`).
pub fn urlencode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// Build the editor handoff URL for a native surface.
///
/// `redirect` is where the page sends the ticket back: a deep link for the
/// tray, a `http://127.0.0.1:<port>/callback` loopback for the CLI. The editor
/// validates it against its own whitelist (`src/routes/browserAuthChannels.ts`)
/// before it will mint anything, so an unrecognised value fails on the page
/// rather than silently handing a ticket somewhere unexpected.
pub fn handoff_url(site: &str, state: &str, challenge: &str, redirect: &str) -> String {
    format!(
        "{}/auth/desktop?state={}&challenge={}&redirect={}",
        site.trim_end_matches('/'),
        urlencode(state),
        urlencode(challenge),
        urlencode(redirect),
    )
}

/// Bound `127.0.0.1:<port>` listener for a browser PKCE `/callback` return.
///
/// Used by both `statecraft login` and the desktop app's team-server sign-in so
/// neither triggers an OS custom-URL-scheme confirmation dialog and the desktop
/// app can respond with an HTTP `303 See Other` straight into the editor.
#[derive(Debug)]
pub struct PendingLoopbackCallback {
    listener: TcpListener,
    pub port: u16,
    pub redirect_url: String,
}

/// Open HTTP socket waiting for the caller to redeem the received ticket and
/// send either an HTML confirmation (CLI) or an HTTP redirect into the editor
/// (desktop app).
#[derive(Debug)]
pub struct LoopbackResponder {
    sock: TcpStream,
}

impl PendingLoopbackCallback {
    /// Bind `127.0.0.1:<port>` (`0` selects an ephemeral port) before opening
    /// the browser so a bind failure never strands a browser tab.
    pub async fn bind(port: u16) -> Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", port))
            .await
            .with_context(|| {
                if port == 0 {
                    "binding a loopback port for the sign-in callback".to_string()
                } else {
                    format!(
                        "binding 127.0.0.1:{port} for the sign-in callback — is it already in use?"
                    )
                }
            })?;
        let actual_port = listener.local_addr()?.port();
        let redirect_url = format!("http://127.0.0.1:{actual_port}/callback");
        Ok(Self {
            listener,
            port: actual_port,
            redirect_url,
        })
    }

    /// Accept loopback connections until a valid `/callback` arrives carrying
    /// `expected_state`, returning `(ticket, responder)`.
    ///
    /// Loops past speculative browser connections and `/favicon.ico` requests;
    /// fails immediately if `/callback` arrives with a mismatched `state`.
    pub async fn accept_ticket(self, expected_state: &str) -> Result<(String, LoopbackResponder)> {
        loop {
            let (mut sock, _) = self
                .listener
                .accept()
                .await
                .context("accepting the sign-in callback")?;
            let Some(target) = read_request_target(&mut sock).await else {
                write_html(&mut sock, 400, "Bad request.").await;
                continue;
            };

            let (path, query) = match target.split_once('?') {
                Some((p, q)) => (p, q),
                None => (target.as_str(), ""),
            };
            if path != "/callback" {
                write_html(&mut sock, 404, "Not found.").await;
                continue;
            }

            let ticket = query_param(query, "ticket");
            let state = query_param(query, "state");

            match (ticket, state) {
                (Some(ticket), Some(state)) if state == expected_state => {
                    return Ok((ticket, LoopbackResponder { sock }));
                }
                (_, Some(_)) => {
                    write_html(
                        &mut sock,
                        400,
                        "This sign-in link belongs to a different session.",
                    )
                    .await;
                    bail!("The browser returned a sign-in callback for a different session.");
                }
                _ => {
                    write_html(&mut sock, 400, "Incomplete sign-in callback.").await;
                    bail!("The browser returned a sign-in callback without a ticket.");
                }
            }
        }
    }
}

impl LoopbackResponder {
    /// Respond with a minimal HTML status message and close the connection.
    pub async fn html(mut self, status: u16, message: &str) {
        write_html(&mut self.sock, status, message).await;
    }

    /// Respond with `303 See Other` so the browser lands directly in the
    /// target editor URL after sign-in completes.
    pub async fn redirect(mut self, location: &str) {
        let safe_location: String = location
            .chars()
            .filter(|c| *c != '\r' && *c != '\n')
            .collect();
        let res = format!(
            "HTTP/1.1 303 See Other\r\nLocation: {safe_location}\r\n\
             Cache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        let _ = self.sock.write_all(res.as_bytes()).await;
        let _ = self.sock.shutdown().await;
    }
}

async fn read_request_target(sock: &mut TcpStream) -> Option<String> {
    let mut buf = vec![0u8; 8192];
    let mut filled = 0;
    loop {
        let n = sock.read(&mut buf[filled..]).await.ok()?;
        if n == 0 {
            break;
        }
        filled += n;
        if buf[..filled].contains(&b'\n') || filled == buf.len() {
            break;
        }
    }
    let text = String::from_utf8_lossy(&buf[..filled]);
    let line = text.lines().next()?;
    let mut parts = line.split_whitespace();
    let method = parts.next()?;
    if method != "GET" {
        return None;
    }
    Some(parts.next()?.to_string())
}

pub fn query_param(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        (k == key).then(|| percent_decode(v))
    })
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => match u8::from_str_radix(&value[i + 1..i + 3], 16) {
                Ok(b) => {
                    out.push(b);
                    i += 3;
                }
                Err(_) => {
                    out.push(bytes[i]);
                    i += 1;
                }
            },
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

async fn write_html(sock: &mut TcpStream, status: u16, message: &str) {
    let reason = match status {
        200 => "OK",
        404 => "Not Found",
        _ => "Bad Request",
    };
    let body = format!(
        "<!doctype html><meta charset=utf-8><title>Statecraft</title>\
         <body style=\"font:16px/1.5 -apple-system,system-ui,sans-serif;\
         display:grid;place-items:center;height:100vh;margin:0\">\
         <p>{message}</p>"
    );
    let res = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len(),
    );
    let _ = sock.write_all(res.as_bytes()).await;
    let _ = sock.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The challenge must be exactly what the server recomputes. Fixed vector
    /// so a swap of hash or encoding (base64 vs base64url, padding) fails here
    /// rather than as an opaque "invalid-verifier" at redemption time.
    #[test]
    fn challenge_is_base64url_sha256_unpadded() {
        // Independently derived, rather than copied from this function's output:
        //   printf 'abc' | openssl dgst -sha256 -binary | openssl base64 -A \
        //     | tr '+/' '-_' | tr -d '='
        assert_eq!(pkce_challenge("abc"), "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
        assert!(!pkce_challenge("abc").contains('='), "must be unpadded");
    }

    /// 43-char base64url is what the editor's CHALLENGE_PATTERN accepts, and
    /// a `state` that isn't unique per attempt would let one handoff's ticket
    /// be accepted by another.
    #[test]
    fn random_tokens_are_url_safe_and_unique() {
        let a = random_token();
        let b = random_token();
        assert_ne!(a, b);
        assert_eq!(a.len(), 43);
        assert!(a.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    }

    /// The redirect rides in a query param, so its `:` and `/` must survive
    /// encoding. An unencoded loopback URL would truncate at the `?` the page
    /// later appends.
    #[test]
    fn handoff_url_encodes_the_redirect() {
        let url = handoff_url(
            "https://editor.statecraft.example.com/",
            "st",
            "ch",
            "http://127.0.0.1:5555/callback",
        );
        assert_eq!(
            url,
            "https://editor.statecraft.example.com/auth/desktop?state=st&challenge=ch\
             &redirect=http%3A%2F%2F127.0.0.1%3A5555%2Fcallback"
        );
    }
}
