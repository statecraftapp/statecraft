//! The command-line tool that opens a pull request (`gh`, for GitHub) or a
//! merge request (`glab`, for GitLab) from the user's own checkout.
//!
//! A handoff to a pull request or merge request in Local mode runs the user's
//! coding agent in a folder they chose. The change goes on a new branch,
//! which is pushed with the user's own git credentials, and the request is
//! opened with this tool. Claude Code does these steps itself. For Codex,
//! Statecraft does them (see [`crate::change_request_git`]). [`check`] tells the handoff screen whether the tool is installed
//! and signed in, and which command fixes it when it is not.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::process::Command;

/// How long `gh auth status` or `glab auth status` may take. Both can reach
/// the network.
const AUTH_STATUS_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeRequestHost {
    Github,
    Gitlab,
}

impl ChangeRequestHost {
    /// The command-line tool for this host.
    pub fn tool(self) -> &'static str {
        match self {
            ChangeRequestHost::Github => "gh",
            ChangeRequestHost::Gitlab => "glab",
        }
    }

    /// What this host calls a change request.
    pub fn request_name(self) -> &'static str {
        match self {
            ChangeRequestHost::Github => "pull request",
            ChangeRequestHost::Gitlab => "merge request",
        }
    }

    fn install_url(self) -> &'static str {
        match self {
            ChangeRequestHost::Github => "https://cli.github.com",
            ChangeRequestHost::Gitlab => "https://gitlab.com/gitlab-org/cli#installation",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "github" => Some(ChangeRequestHost::Github),
            "gitlab" => Some(ChangeRequestHost::Gitlab),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeRequestCliStatus {
    pub host: ChangeRequestHost,
    /// `gh` or `glab`.
    pub tool: String,
    pub installed: bool,
    pub signed_in: bool,
    /// The command that fixes the first problem. `None` when the tool is ready,
    /// or when this system has no single install command (see `install_url`).
    pub fix_command: Option<String>,
    /// Where to read how to install the tool.
    pub install_url: String,
}

impl ChangeRequestCliStatus {
    pub fn ready(&self) -> bool {
        self.installed && self.signed_in
    }
}

/// The status for a tool that is or is not installed and signed in.
pub fn status_for(host: ChangeRequestHost, installed: bool, signed_in: bool) -> ChangeRequestCliStatus {
    let tool = host.tool();
    let fix_command = if !installed {
        install_command(host)
    } else if !signed_in {
        Some(format!("{tool} auth login"))
    } else {
        None
    };
    ChangeRequestCliStatus {
        host,
        tool: tool.to_string(),
        installed,
        signed_in: installed && signed_in,
        fix_command,
        install_url: host.install_url().to_string(),
    }
}

/// The command that installs the tool on this system, where there is one.
fn install_command(host: ChangeRequestHost) -> Option<String> {
    if cfg!(target_os = "macos") {
        Some(format!("brew install {}", host.tool()))
    } else {
        None
    }
}

/// Find `gh` or `glab` on `PATH`, then in the Homebrew folders that an app
/// opened from the Dock does not have on its `PATH`.
pub fn find_tool(tool: &str) -> Option<PathBuf> {
    let on_path = std::env::var_os("PATH").and_then(|path| {
        std::env::split_paths(&path)
            .map(|dir| dir.join(tool))
            .find(|candidate| candidate.is_file())
    });
    on_path.or_else(|| {
        ["/opt/homebrew/bin", "/usr/local/bin"]
            .iter()
            .map(|dir| PathBuf::from(dir).join(tool))
            .find(|candidate| candidate.is_file())
    })
}

/// Check that the tool for `host` is installed and signed in.
pub async fn check(host: ChangeRequestHost) -> ChangeRequestCliStatus {
    let Some(bin) = find_tool(host.tool()) else {
        return status_for(host, false, false);
    };
    let signed_in = signed_in(&bin).await;
    status_for(host, true, signed_in)
}

/// `gh auth status` and `glab auth status` exit with 0 only when signed in.
async fn signed_in(bin: &PathBuf) -> bool {
    let mut cmd = Command::new(bin);
    cmd.args(["auth", "status"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    match tokio::time::timeout(AUTH_STATUS_TIMEOUT, cmd.status()).await {
        Ok(Ok(status)) => status.success(),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_tool_gives_the_install_command() {
        let status = status_for(ChangeRequestHost::Github, false, false);
        assert!(!status.ready());
        assert_eq!(status.tool, "gh");
        if cfg!(target_os = "macos") {
            assert_eq!(status.fix_command.as_deref(), Some("brew install gh"));
        } else {
            assert_eq!(status.fix_command, None);
        }
        assert_eq!(status.install_url, "https://cli.github.com");
    }

    #[test]
    fn a_signed_out_tool_gives_the_sign_in_command() {
        let status = status_for(ChangeRequestHost::Gitlab, true, false);
        assert!(!status.ready());
        assert_eq!(status.tool, "glab");
        assert_eq!(status.fix_command.as_deref(), Some("glab auth login"));
    }

    #[test]
    fn a_signed_in_tool_needs_no_fix() {
        let status = status_for(ChangeRequestHost::Github, true, true);
        assert!(status.ready());
        assert_eq!(status.fix_command, None);
    }

    #[test]
    fn hosts_parse_from_their_wire_names() {
        assert_eq!(ChangeRequestHost::parse("github"), Some(ChangeRequestHost::Github));
        assert_eq!(ChangeRequestHost::parse("gitlab"), Some(ChangeRequestHost::Gitlab));
        assert_eq!(ChangeRequestHost::parse("bitbucket"), None);
        let json = serde_json::to_value(status_for(ChangeRequestHost::Gitlab, true, true)).unwrap();
        assert_eq!(json["host"], "gitlab");
        assert_eq!(json["signedIn"], true);
    }
}
