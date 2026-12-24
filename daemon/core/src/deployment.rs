//! Which Statecraft deployment this machine talks to.
//!
//! Hosted builds compile their deployment in (`build_info::DEFAULT_*`). A
//! local install (`statecraft local start`, or the desktop app running the
//! local stack) runs its own backend on loopback, so the URLs are only known
//! at runtime. They are written to the `deployment` key of `settings.json`,
//! shared by the CLI and the tray, and every reader goes through here so the
//! override cannot be honoured in one place and missed in another.
//!
//! `statecraft config unset deployment` returns to the compiled-in deployment.

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::{build_info, settings};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentOverride {
    /// Backend API origin, e.g. `http://127.0.0.1:3290`.
    pub backend_url: String,
    /// The editor's origin, e.g. `http://editor.localhost:6310`.
    pub site_url: String,
    /// The canvas iframe's origin, e.g. `http://canvas.localhost:6311`.
    pub canvas_url: String,
    /// True for the single-user local stack.
    #[serde(default)]
    pub local: bool,
}

pub fn load_override() -> Option<DeploymentOverride> {
    serde_json::from_value(settings::load_key("deployment")?).ok()
}

pub fn save_override(o: &DeploymentOverride) -> Result<()> {
    settings::set_key("deployment", Some(serde_json::to_value(o)?))
}

pub fn clear_override() -> Result<()> {
    settings::set_key("deployment", None)
}

pub fn backend_url() -> String {
    load_override()
        .map(|o| o.backend_url)
        .unwrap_or_else(|| build_info::DEFAULT_BACKEND_URL.to_string())
}

pub fn site_url() -> String {
    load_override()
        .map(|o| o.site_url)
        .unwrap_or_else(|| build_info::DEFAULT_SITE_URL.to_string())
}

pub fn canvas_url() -> String {
    load_override()
        .map(|o| o.canvas_url)
        .unwrap_or_else(|| build_info::DEFAULT_CANVAS_URL.to_string())
}

pub fn is_local() -> bool {
    load_override().is_some_and(|o| o.local)
}

/// The team server this machine is pointed at, if any: a saved deployment
/// that is not the one-machine stack. `statecraft login` and the
/// desktop app's "Join a team server" both write it.
pub fn team_server() -> Option<DeploymentOverride> {
    load_override().filter(|o| !o.local)
}

/// The host a team server's editor lives on, for display and for naming its
/// sync folder: `https://editor.example.com` gives `editor.example.com`.
pub fn display_host(site_url: &str) -> String {
    reqwest::Url::parse(site_url)
        .ok()
        .and_then(|u| {
            let host = u.host_str()?.to_string();
            Some(match u.port() {
                Some(p) => format!("{host}:{p}"),
                None => host,
            })
        })
        .unwrap_or_else(|| site_url.to_string())
}

/// The public part of a server's runtime config, as its editor serves it at
/// `/config.json` (`scripts/local/lib/server.mjs`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerConfig {
    backend_url: String,
    editor_origin: String,
    canvas_origin: String,
}

/// Ask a team server, by its editor URL, where its backend and canvas live.
pub async fn discover(editor_url: &str) -> Result<DeploymentOverride> {
    let base = editor_url.trim().trim_end_matches('/');
    if !(base.starts_with("https://") || base.starts_with("http://")) {
        bail!("`{editor_url}` is not a URL. Give the address you open the editor at, such as https://editor.example.com.");
    }
    let url = format!("{base}/config.json");
    let res = reqwest::Client::new()
        .get(&url)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .with_context(|| format!("could not reach {url}"))?;
    if !res.status().is_success() {
        bail!("{url} answered {}. Is {base} a Statecraft editor?", res.status());
    }
    let cfg: ServerConfig = res
        .json()
        .await
        .with_context(|| format!("{url} is not a Statecraft server config"))?;
    Ok(DeploymentOverride {
        backend_url: cfg.backend_url,
        site_url: cfg.editor_origin,
        canvas_url: cfg.canvas_origin,
        local: false,
    })
}

#[cfg(test)]
mod discover_tests {
    use super::*;

    #[test]
    fn server_config_reads_the_public_keys() {
        let cfg: ServerConfig = serde_json::from_str(
            r#"{"backendUrl":"https://editor.example.com","backendSiteUrl":"https://editor.example.com","editorOrigin":"https://editor.example.com","canvasOrigin":"https://canvas.example.com","playOrigin":"https://canvas.example.com","version":"x"}"#,
        )
        .unwrap();
        assert_eq!(cfg.backend_url, "https://editor.example.com");
        assert_eq!(cfg.editor_origin, "https://editor.example.com");
        assert_eq!(cfg.canvas_origin, "https://canvas.example.com");
    }
}

#[cfg(test)]
mod host_tests {
    use super::display_host;

    #[test]
    fn display_host_keeps_a_port_and_drops_the_scheme() {
        assert_eq!(display_host("https://editor.example.com"), "editor.example.com");
        assert_eq!(display_host("http://editor.team.localhost:8090/"), "editor.team.localhost:8090");
        assert_eq!(display_host("not a url"), "not a url");
    }
}
