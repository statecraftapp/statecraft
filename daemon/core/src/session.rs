//! Persistent per-install daemon session id.
//!
//! Stored at `<state-dir>/session.txt` (see `crate::auth::state_dir`).
//! Format is the full `statecraft-daemon:<uuid>` string so it can be
//! passed directly as the Backend `sessionId` arg. Persisting (rather
//! than re-minting per launch) means the attendance row count stays at
//! one-per-install instead of accumulating a new ghost on every
//! relaunch / folder change.
//!
//! The auth module's legacy-migration also carries session.txt forward
//! when the stored deployment URL matches the current build.

use std::path::PathBuf;

use anyhow::{Context, Result};
use uuid::Uuid;

use crate::auth;

const PREFIX: &str = "statecraft-daemon:";

fn session_path() -> Result<PathBuf> {
    Ok(auth::state_dir()?.join("session.txt"))
}

/// Load the session id from disk, minting + persisting a fresh one the
/// first time the daemon runs.
pub fn load_or_create() -> Result<String> {
    let p = session_path()?;
    if p.exists() {
        let raw = std::fs::read_to_string(&p)
            .with_context(|| format!("reading {}", p.display()))?;
        let trimmed = raw.trim();
        if trimmed.starts_with(PREFIX) && trimmed.len() > PREFIX.len() {
            return Ok(trimmed.to_string());
        }
    }
    let fresh = format!("{PREFIX}{}", Uuid::new_v4());
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
    }
    std::fs::write(&p, &fresh)
        .with_context(|| format!("writing {}", p.display()))?;
    Ok(fresh)
}
