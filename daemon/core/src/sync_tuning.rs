//! How often sync polls, by where the backend is.
//!
//! The defaults were set for a hosted backend, where every poll is billed by
//! the bytes it reads, so an idle project backs off to 90 s and a parked one
//! to 150 s. A backend on this machine costs nothing per poll, and that much
//! latency there reads as sync not working. A sync process calls [`init`]
//! once, before any engine starts, with the deployment URL it signed in to.
//! The presence ping is left alone: it marks the daemon as a collaborator,
//! and 45 s is already well inside the browser's timeout.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

static LOCAL_BACKEND: AtomicBool = AtomicBool::new(false);

/// Record where the backend is. A loopback host means this machine.
pub fn init(deployment_url: &str) {
    LOCAL_BACKEND.store(is_loopback(deployment_url), Ordering::Relaxed);
}

pub fn is_loopback(url: &str) -> bool {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .is_some_and(|h| matches!(h.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1"))
}

fn local() -> bool {
    LOCAL_BACKEND.load(Ordering::Relaxed)
}

/// Ceiling for an idle engine's poll back-off.
pub fn poll_max_ms(hosted: u64) -> u64 {
    if local() { hosted.min(10_000) } else { hosted }
}

/// Poll interval for a project parked after a long idle spell.
pub fn park_poll_ms(hosted: u64) -> u64 {
    if local() { hosted.min(20_000) } else { hosted }
}

/// How often the supervisor looks for new workspaces and projects.
pub fn discovery_interval(hosted: Duration) -> Duration {
    if local() { hosted.min(Duration::from_secs(5)) } else { hosted }
}

#[cfg(test)]
mod tests {
    #[test]
    fn loopback_hosts_are_this_machine() {
        assert!(super::is_loopback("http://127.0.0.1:3290"));
        assert!(super::is_loopback("http://localhost:3290/"));
        assert!(!super::is_loopback("https://api.statecraft.example.org"));
        assert!(!super::is_loopback("not a url"));
    }
}
