//! Outbound WebSocket client for the folder-import relay (issue #223).
//!
//! The daemon has no inbound reachability (it dials out), and the ephemeral
//! Fly worker has no fixed address, so both meet at the always-on relay
//! (`services/relay`). This is the daemon's side: dial the relay over WSS,
//! authenticate as the serve side with the run's rendezvous secret, wait to be
//! paired with the worker, then exchange JSON frames.
//!
//! Intentionally thin: it knows nothing about files or the wire protocol above
//! the transport, which [`crate::folder_serve`] owns. This module only does
//! connect + handshake + framed send/recv, so it can be reused unchanged if a
//! self-hosted DS node (issue #224) grows its own serve loop.
//!
//! The daemon is all `reqwest`/HTTP by design; this is the first WS surface, so
//! it brings in `tokio-tungstenite` (rustls, matching reqwest's TLS stack).

use anyhow::{anyhow, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

/// How long the serve side waits to be paired with the worker before giving
/// up. Sits above the relay's own ~120s pairing timeout so the relay's clean
/// "peer did not connect" error wins the race when the worker never shows.
const PAIRING_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(150);

pub struct RelayConnection {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
}

impl RelayConnection {
    /// Dial the relay, send the serve-side `hello`, and block until the relay
    /// reports the worker has joined (`paired`). Errors if the relay refuses
    /// the credentials or closes before pairing.
    pub async fn connect_serve(relay_url: &str, run_id: &str, secret: &str) -> Result<Self> {
        let (mut ws, _resp) = connect_async(relay_url)
            .await
            .with_context(|| format!("dialing relay {relay_url}"))?;

        let hello = serde_json::json!({
            "type": "hello",
            "role": "serve",
            "runId": run_id,
            "secret": secret,
        });
        ws.send(Message::Text(hello.to_string().into()))
            .await
            .context("sending relay hello")?;

        // Bound the wait for the worker to join. Without this, a relay that
        // accepts the socket but never sends `paired` (or `error`, or a close)
        // pins the spawned serve task forever, and repeated failed imports
        // would leak tasks and sockets on the user's machine. The relay's own
        // pairing timeout is ~120s; give it headroom, then bail with a clear
        // error the run surfaces as "your machine couldn't reach the import
        // relay".
        let pair = async {
            loop {
                match ws.next().await {
                    Some(Ok(Message::Text(t))) => {
                        let v: Value = serde_json::from_str(t.as_str()).unwrap_or(Value::Null);
                        match v.get("type").and_then(|x| x.as_str()) {
                            Some("paired") => return Ok(ws),
                            Some("error") => {
                                let reason = v
                                    .get("reason")
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("unknown");
                                return Err(anyhow!("relay refused folder serve: {reason}"));
                            }
                            _ => continue, // ignore anything else pre-pairing
                        }
                    }
                    Some(Ok(Message::Ping(p))) => {
                        let _ = ws.send(Message::Pong(p)).await;
                    }
                    Some(Ok(_)) => continue,
                    Some(Err(e)) => return Err(anyhow!("relay socket error before pairing: {e}")),
                    None => return Err(anyhow!("relay closed before pairing")),
                }
            }
        };
        match tokio::time::timeout(PAIRING_TIMEOUT, pair).await {
            Ok(res) => res.map(|ws| Self { ws }),
            Err(_) => Err(anyhow!(
                "timed out waiting to pair with the import worker (relay {relay_url})"
            )),
        }
    }

    /// Send one JSON frame to the worker.
    pub async fn send_json(&mut self, v: &Value) -> Result<()> {
        self.ws
            .send(Message::Text(v.to_string().into()))
            .await
            .context("sending relay frame")?;
        Ok(())
    }

    /// Receive the next JSON frame from the worker. `Ok(None)` on clean close.
    /// Auto-answers pings and skips non-text frames.
    pub async fn recv_json(&mut self) -> Result<Option<Value>> {
        loop {
            match self.ws.next().await {
                Some(Ok(Message::Text(t))) => {
                    let v: Value =
                        serde_json::from_str(t.as_str()).context("parsing relay frame")?;
                    return Ok(Some(v));
                }
                Some(Ok(Message::Ping(p))) => {
                    let _ = self.ws.send(Message::Pong(p)).await;
                }
                Some(Ok(Message::Close(_))) => return Ok(None),
                Some(Ok(_)) => continue, // Binary / Pong / raw Frame — ignore
                Some(Err(e)) => return Err(anyhow!("relay socket error: {e}")),
                None => return Ok(None),
            }
        }
    }

    /// Best-effort graceful close.
    pub async fn close(mut self) {
        let _ = self.ws.close(None).await;
    }
}
