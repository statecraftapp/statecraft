//! `statecraft login` via the system browser (PKCE handoff).
//!
//! The CLI could only ever sign in with email + password, which meant anyone
//! who signed up with Google or GitHub had no way to authenticate it at all.
//! This is the tray's browser handoff (`.claude/docs/tray.md`) with a loopback
//! HTTP redirect standing in for the deep link:
//!
//! 1. Bind `127.0.0.1:0`, mint `state` + `codeVerifier`.
//! 2. Open the browser at the editor's `/auth/desktop`, handing it
//!    `challenge` + `redirect=http://127.0.0.1:<port>/callback`. The page walks
//!    the user through password / OAuth / sign-up / reset as needed, then mints
//!    a one-shot ticket and navigates to the redirect.
//! 3. Accept one connection, check `state`, redeem `(ticket, verifier)` for a
//!    session of our own.
//!
//! The ticket is useless without the verifier we never transmitted, so it is
//! safe to carry in a URL. That is the PKCE property. The session we get is
//! independent of the browser's and of the tray's: Convex Auth refresh tokens
//! are single-use, so sharing one would log the other out (see issue #248 for
//! what that looks like when it goes wrong).

use std::time::Duration;

use anyhow::{bail, Context, Result};
use statecraft_sync_core::auth::StoredAuth;
use statecraft_sync_core::convex_client::ConvexHttpClient;
use statecraft_sync_core::pkce::{
    handoff_url, pkce_challenge, random_token, PendingLoopbackCallback,
};

/// How long to wait for the browser to come back. Generous: the user may have
/// to sign in, do an OAuth round trip, and pick an account. The ticket itself
/// expires server-side after 2 minutes, so a slow return fails at redemption
/// with a clear message rather than hanging here forever.
const CALLBACK_TIMEOUT: Duration = Duration::from_secs(180);

/// Run the whole handoff and return the tokens for a fresh session.
pub async fn sign_in_via_browser(
    deployment_url: &str,
    site_url: &str,
    open_browser: bool,
    port: u16,
) -> Result<StoredAuth> {
    let pending = PendingLoopbackCallback::bind(port).await?;
    let state = random_token();
    let verifier = random_token();
    let url = handoff_url(
        site_url,
        &state,
        &pkce_challenge(&verifier),
        &pending.redirect_url,
    );

    if open_browser {
        println!("Opening your browser to sign in…");
        if let Err(err) = open_url(&url) {
            // Not fatal: the URL is all the user actually needs.
            eprintln!("Could not open a browser automatically ({err:#}).");
            println!("Open this URL to continue:\n\n  {url}\n");
        }
    } else {
        println!("Open this URL to continue signing in:\n\n  {url}\n");
    }
    println!("Waiting for the browser… (Ctrl-C to cancel)");

    let (callback, responder) =
        tokio::time::timeout(CALLBACK_TIMEOUT, pending.accept_ticket(&state))
            .await
            .map_err(|_| {
                anyhow::anyhow!(
                    "Timed out after {}s waiting for the browser. Re-run `statecraft login`, \
                     or sign in with a password: `statecraft login --email <you@example.com>`.",
                    CALLBACK_TIMEOUT.as_secs(),
                )
            })??;
    responder
        .html(
            200,
            "Signed in. You can close this tab and return to your terminal.",
        )
        .await;

    let client = ConvexHttpClient::new(deployment_url);
    let result = client
        .redeem_desktop_ticket(&callback, &verifier)
        .await
        .context("redeeming the sign-in ticket")?;
    let tokens = result
        .tokens
        .context("sign-in returned no tokens for the redeemed ticket")?;

    Ok(StoredAuth {
        deployment_url: client.base_url().to_string(),
        token: tokens.token,
        refresh_token: tokens.refresh_token,
        // The session's userId lives only inside the JWT and this is a display
        // hint; the tray's ticket path leaves it None for the same reason.
        user_id: None,
        expired: false,
        expired_at_ms: None,
    })
}

/// Hand a URL to the platform's default browser. The tray uses Tauri's opener;
/// the CLI must not take a Tauri dependency, and this is all that opener does.
fn open_url(url: &str) -> Result<()> {
    let (program, args): (&str, &[&str]) = if cfg!(target_os = "macos") {
        ("open", &[])
    } else if cfg!(target_os = "windows") {
        ("cmd", &["/C", "start", ""])
    } else {
        ("xdg-open", &[])
    };
    let status = std::process::Command::new(program)
        .args(args)
        .arg(url)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .with_context(|| format!("spawning {program}"))?;
    if !status.success() {
        bail!("{program} exited with {status}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use statecraft_sync_core::pkce::query_param;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    /// The `state` nonce stops acceptance of a ticket from a handoff started by
    /// another session. Drive the listener loop over a real socket.
    #[tokio::test]
    async fn a_callback_with_the_wrong_state_is_refused() {
        let pending = PendingLoopbackCallback::bind(0).await.unwrap();
        let port = pending.port;

        tokio::spawn(async move {
            let mut sock = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            sock.write_all(b"GET /callback?ticket=t1&state=someone-elses HTTP/1.1\r\n\r\n")
                .await
                .unwrap();
        });

        let err = pending
            .accept_ticket("ours")
            .await
            .expect_err("a mismatched state must not yield a ticket");
        assert!(format!("{err:#}").contains("different session"), "{err:#}");
    }

    /// Happy path over loopback, including ignoring a browser's speculative
    /// `/favicon.ico` hit and testing `LoopbackResponder::redirect`.
    #[tokio::test]
    async fn the_matching_callback_yields_its_ticket_past_stray_requests() {
        let pending = PendingLoopbackCallback::bind(0).await.unwrap();
        let port = pending.port;

        let client_task = tokio::spawn(async move {
            let mut noise = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            noise
                .write_all(b"GET /favicon.ico HTTP/1.1\r\n\r\n")
                .await
                .unwrap();
            let mut sink = Vec::new();
            let _ = noise.read_to_end(&mut sink).await;

            let mut sock = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            sock.write_all(b"GET /callback?ticket=tkt-123&state=ours HTTP/1.1\r\n\r\n")
                .await
                .unwrap();
            let mut body = Vec::new();
            let _ = sock.read_to_end(&mut body).await;
            String::from_utf8_lossy(&body).into_owned()
        });

        let (ticket, responder) = pending.accept_ticket("ours").await.unwrap();
        assert_eq!(ticket, "tkt-123");
        responder.redirect("http://editor.team.localhost:8090/").await;
        let raw_res = client_task.await.unwrap();
        assert!(raw_res.starts_with("HTTP/1.1 303 See Other\r\n"), "{raw_res}");
        assert!(
            raw_res.contains("Location: http://editor.team.localhost:8090/\r\n"),
            "{raw_res}"
        );
    }

    #[test]
    fn query_values_are_percent_decoded() {
        assert_eq!(
            query_param("ticket=a%2Fb%2Bc&state=x", "ticket").as_deref(),
            Some("a/b+c"),
        );
        assert_eq!(query_param("ticket=t&state=s", "state").as_deref(), Some("s"));
        assert_eq!(query_param("ticket=t", "state"), None);
    }
}
