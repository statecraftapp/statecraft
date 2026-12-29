//! Detection and non-destructive configuration of the `statecraft mcp` stdio
//! server across local coding agents (Claude Code, Cursor, Claude Desktop, and
//! Codex).
//!
//! Existing settings in each client's configuration file are preserved. If an
//! existing file cannot be parsed, installation refuses to overwrite it rather
//! than risking data loss in a user-owned configuration file.

use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

#[cfg(not(feature = "dev"))]
const FALLBACK_COMMAND: &str = "statecraft";
#[cfg(feature = "dev")]
const FALLBACK_COMMAND: &str = "statecraft-dev";

const SERVER_NAME: &str = "statecraft";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ClientKind {
    ClaudeCode,
    Cursor,
    ClaudeDesktop,
    Codex,
}

impl ClientKind {
    const ALL: [ClientKind; 4] = [
        ClientKind::ClaudeCode,
        ClientKind::Cursor,
        ClientKind::ClaudeDesktop,
        ClientKind::Codex,
    ];

    fn from_id(id: &str) -> Result<Self> {
        match id {
            "claude-code" => Ok(Self::ClaudeCode),
            "cursor" => Ok(Self::Cursor),
            "claude-desktop" => Ok(Self::ClaudeDesktop),
            "codex" => Ok(Self::Codex),
            other => bail!(
                "Unknown MCP client `{other}`. Expected one of: claude-code, cursor, claude-desktop, codex."
            ),
        }
    }

    fn id(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude-code",
            Self::Cursor => "cursor",
            Self::ClaudeDesktop => "claude-desktop",
            Self::Codex => "codex",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::ClaudeCode => "Claude Code",
            Self::Cursor => "Cursor",
            Self::ClaudeDesktop => "Claude Desktop",
            Self::Codex => "Codex",
        }
    }

    fn config_path(self, home: &Path) -> PathBuf {
        match self {
            Self::ClaudeCode => home.join(".claude.json"),
            Self::Cursor => home.join(".cursor").join("mcp.json"),
            Self::ClaudeDesktop => {
                #[cfg(target_os = "macos")]
                {
                    home.join("Library")
                        .join("Application Support")
                        .join("Claude")
                        .join("claude_desktop_config.json")
                }
                #[cfg(target_os = "windows")]
                {
                    std::env::var_os("APPDATA")
                        .map(PathBuf::from)
                        .unwrap_or_else(|| home.join("AppData").join("Roaming"))
                        .join("Claude")
                        .join("claude_desktop_config.json")
                }
                #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                {
                    home.join(".config")
                        .join("Claude")
                        .join("claude_desktop_config.json")
                }
            }
            Self::Codex => home.join(".codex").join("config.toml"),
        }
    }

    fn is_detected(self, home: &Path, config_path: &Path) -> bool {
        if config_path.is_file() {
            return true;
        }
        if self.can_run_in_app(home) || self.can_open_app(home) {
            return true;
        }
        match self {
            Self::ClaudeCode => home.join(".claude").is_dir(),
            Self::Cursor => home.join(".cursor").is_dir(),
            Self::ClaudeDesktop => config_path.parent().is_some_and(Path::is_dir),
            Self::Codex => home.join(".codex").is_dir(),
        }
    }

    fn can_run_in_app(self, home: &Path) -> bool {
        find_agent_cli_binary(self.id(), Some(home)).is_some()
    }

    fn can_open_app(self, home: &Path) -> bool {
        match self {
            Self::Cursor => {
                home.join("Applications/Cursor.app").exists()
                    || Path::new("/Applications/Cursor.app").exists()
                    || find_on_path("cursor").is_some()
            }
            Self::ClaudeDesktop => {
                home.join("Applications/Claude.app").exists()
                    || Path::new("/Applications/Claude.app").exists()
            }
            Self::ClaudeCode | Self::Codex => false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpClientStatus {
    pub id: String,
    pub label: String,
    pub config_path: String,
    pub detected: bool,
    pub installed: bool,
    pub configured_command: Option<String>,
    /// True when Statecraft can run this agent headlessly in-app (`claude -p` or `codex exec`).
    #[serde(default)]
    pub can_run_in_app: bool,
    /// True when Statecraft can launch this GUI agent via OS opener + deeplink (`cursor://`, `claude://`).
    #[serde(default)]
    pub can_open_app: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSetupStatus {
    pub command: String,
    pub clients: Vec<McpClientStatus>,
}

fn resolve_home_dir() -> Result<PathBuf> {
    if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(home));
    }
    Ok(directories::BaseDirs::new()
        .context("Could not determine home directory")?
        .home_dir()
        .to_path_buf())
}

fn find_on_path(binary: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(binary);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Locate the executable for a CLI coding agent (`claude-code` or `codex`),
/// checking explicit test/override environment variables, `PATH`, and common
/// user-scoped install directories (`~/.local/bin`, `~/.claude/local`, Homebrew)
/// that macOS GUI launches omit from `PATH`.
pub fn find_agent_cli_binary(client_id: &str, home_override: Option<&Path>) -> Option<PathBuf> {
    let home = home_override
        .map(Path::to_path_buf)
        .or_else(|| resolve_home_dir().ok());

    match client_id {
        "claude-code" => {
            if let Some(explicit) = std::env::var_os("STATECRAFT_CLAUDE_BIN")
                .map(PathBuf::from)
                .filter(|p| p.is_file())
            {
                return Some(explicit);
            }
            if let Some(h) = home.as_ref() {
                #[cfg(windows)]
                let user_locals = [
                    h.join(".local/bin/claude.exe"),
                    h.join(".claude/local/claude.exe"),
                    h.join("AppData/Roaming/npm/claude.cmd"),
                ];
                #[cfg(not(windows))]
                let user_locals = [h.join(".local/bin/claude"), h.join(".claude/local/claude")];
                for user_local in user_locals {
                    if user_local.is_file() {
                        return Some(user_local);
                    }
                }
            }
            #[cfg(windows)]
            if let Some(found) = find_on_path("claude.exe").or_else(|| find_on_path("claude.cmd")) {
                return Some(found);
            }
            #[cfg(not(windows))]
            if let Some(found) = find_on_path("claude") {
                return Some(found);
            }
            #[cfg(not(windows))]
            {
                [
                    PathBuf::from("/opt/homebrew/bin/claude"),
                    PathBuf::from("/usr/local/bin/claude"),
                ]
                .into_iter()
                .find(|p| p.is_file())
            }
            #[cfg(windows)]
            {
                std::env::var_os("APPDATA")
                    .map(|a| PathBuf::from(a).join("npm").join("claude.cmd"))
                    .filter(|p| p.is_file())
            }
        }
        "codex" => {
            if let Some(explicit) = std::env::var_os("STATECRAFT_CODEX_BIN")
                .map(PathBuf::from)
                .filter(|p| p.is_file())
            {
                return Some(explicit);
            }
            #[cfg(windows)]
            if let Some(found) = find_on_path("codex.exe").or_else(|| find_on_path("codex.cmd")) {
                return Some(found);
            }
            #[cfg(not(windows))]
            if let Some(found) = find_on_path("codex") {
                return Some(found);
            }
            let mut candidates = Vec::new();
            if let Some(h) = home.as_ref() {
                #[cfg(windows)]
                {
                    candidates.push(h.join(".local/bin/codex.exe"));
                    candidates.push(h.join("AppData/Roaming/npm/codex.cmd"));
                }
                #[cfg(not(windows))]
                {
                    candidates.push(h.join(".local/bin/codex"));
                    candidates.push(h.join(".npm-global/bin/codex"));
                }
            }
            #[cfg(windows)]
            if let Some(appdata) = std::env::var_os("APPDATA") {
                candidates.push(PathBuf::from(appdata).join("npm").join("codex.cmd"));
            }
            #[cfg(not(windows))]
            {
                candidates.push(PathBuf::from("/opt/homebrew/bin/codex"));
                candidates.push(PathBuf::from("/usr/local/bin/codex"));
            }
            candidates.into_iter().find(|p| p.is_file())
        }
        _ => None,
    }
}

fn is_running_from_appimage() -> bool {
    #[cfg(target_os = "linux")]
    {
        std::env::var_os("APPIMAGE").is_some_and(|v| !v.is_empty())
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Stable Homebrew symlink paths that survive `brew upgrade` (unlike versioned
/// `Cellar/statecraft/<ver>/libexec/statecraft` paths). Checked in preference
/// order after `cli_install_path()`.
fn homebrew_stable_cli_paths() -> Vec<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        vec![
            PathBuf::from("/opt/homebrew/opt/statecraft/bin/statecraft"),
            PathBuf::from("/opt/homebrew/bin/statecraft"),
            PathBuf::from("/usr/local/opt/statecraft/bin/statecraft"),
        ]
    }
    #[cfg(target_os = "linux")]
    {
        vec![
            PathBuf::from("/home/linuxbrew/.linuxbrew/opt/statecraft/bin/statecraft"),
            PathBuf::from("/home/linuxbrew/.linuxbrew/bin/statecraft"),
        ]
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Vec::new()
    }
}

/// Resolve the executable path written into MCP client configs.
///
/// Prefers `cli_install_path()` (`/usr/local/bin/statecraft` on macOS,
/// `$XDG_BIN_HOME/statecraft` or `~/.local/bin/statecraft` on Linux) or a
/// stable Homebrew `opt`/`bin` symlink when it already points at the active
/// binary, so future app updates and `brew upgrade` keep the config valid.
/// Otherwise falls back directly to the active CLI binary path (including
/// `Statecraft.app/Contents/Resources/statecraft`), requiring zero
/// administrator escalation. Inside a Linux AppImage, skips the bundled binary
/// fallback because the FUSE mount path disappears on exit.
pub fn resolve_mcp_command(explicit_bin: Option<&Path>) -> String {
    let mut candidates = vec![crate::build_info::cli_install_path()];
    for path in homebrew_stable_cli_paths() {
        if !candidates.contains(&path) {
            candidates.push(path);
        }
    }
    let is_appimage = is_running_from_appimage();
    let bundled = if explicit_bin.is_none() && !is_appimage {
        crate::local_stack::statecraft_bin()
    } else {
        None
    };
    resolve_mcp_command_from(explicit_bin, bundled, &candidates, is_appimage)
}

fn resolve_mcp_command_from(
    explicit_bin: Option<&Path>,
    bundled_bin: Option<PathBuf>,
    stable_candidates: &[PathBuf],
    is_appimage: bool,
) -> String {
    let source = explicit_bin
        .map(Path::to_path_buf)
        .or_else(|| (!is_appimage).then_some(bundled_bin).flatten());

    for candidate in stable_candidates {
        if candidate.is_file() {
            match source.as_ref() {
                Some(src) => {
                    if let (Ok(sym_canon), Ok(src_canon)) =
                        (candidate.canonicalize(), src.canonicalize())
                    {
                        if sym_canon == src_canon {
                            return candidate.display().to_string();
                        }
                    }
                }
                None => return candidate.display().to_string(),
            }
        }
    }

    if let Some(src) = source.filter(|p| p.is_file()) {
        return src.display().to_string();
    }

    FALLBACK_COMMAND.to_string()
}

fn is_configured_command_usable(cmd: &str) -> bool {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        Path::new(trimmed).is_file()
    } else {
        find_on_path(trimmed).is_some() || crate::build_info::cli_install_path().is_file()
    }
}

/// Inspect MCP configuration status across all supported coding agents.
pub fn status(explicit_bin: Option<&Path>) -> Result<McpSetupStatus> {
    let home = resolve_home_dir()?;
    status_for_home(&home, &resolve_mcp_command(explicit_bin))
}

fn status_for_home(home: &Path, command: &str) -> Result<McpSetupStatus> {
    let mut clients = Vec::with_capacity(ClientKind::ALL.len());
    for kind in ClientKind::ALL {
        let config_path = kind.config_path(home);
        let configured_command = inspect_client_command(kind, &config_path);
        let installed = configured_command
            .as_deref()
            .is_some_and(is_configured_command_usable);
        let detected = installed || kind.is_detected(home, &config_path);
        let can_run_in_app = kind.can_run_in_app(home);
        let can_open_app = kind.can_open_app(home);
        clients.push(McpClientStatus {
            id: kind.id().to_string(),
            label: kind.label().to_string(),
            config_path: config_path.display().to_string(),
            detected,
            installed,
            configured_command,
            can_run_in_app,
            can_open_app,
        });
    }
    Ok(McpSetupStatus {
        command: command.to_string(),
        clients,
    })
}

/// Install or repair the `statecraft` MCP server entry for one coding agent (by
/// `client_id`) or for every detected coding agent on this machine when
/// `client_id` is `None`.
pub fn install(client_id: Option<&str>, explicit_bin: Option<&Path>) -> Result<McpSetupStatus> {
    let home = resolve_home_dir()?;
    let command = resolve_mcp_command(explicit_bin);
    install_for_home(&home, client_id, &command)
}

fn install_for_home(
    home: &Path,
    client_id: Option<&str>,
    command: &str,
) -> Result<McpSetupStatus> {
    let targets: Vec<ClientKind> = match client_id {
        Some(id) => vec![ClientKind::from_id(id)?],
        None => {
            let detected: Vec<ClientKind> = ClientKind::ALL
                .into_iter()
                .filter(|k| {
                    let path = k.config_path(home);
                    k.is_detected(home, &path) || inspect_client_command(*k, &path).is_some()
                })
                .collect();
            if detected.is_empty() {
                bail!(
                    "No supported coding agent was detected on this machine. \
                     Pass `--client claude-code`, `--client cursor`, `--client claude-desktop`, or `--client codex` to create one explicitly."
                );
            }
            detected
        }
    };

    for kind in targets {
        let config_path = kind.config_path(home);
        write_client_config(kind, &config_path, command)
            .with_context(|| format!("configuring {} ({})", kind.label(), config_path.display()))?;
    }

    status_for_home(home, command)
}

fn inspect_client_command(kind: ClientKind, config_path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(config_path).ok()?;
    match kind {
        ClientKind::ClaudeCode | ClientKind::Cursor | ClientKind::ClaudeDesktop => {
            let parsed: Value = serde_json::from_str(&raw).ok()?;
            let entry = parsed
                .as_object()?
                .get("mcpServers")?
                .as_object()?
                .get(SERVER_NAME)?
                .as_object()?;
            let cmd = entry.get("command")?.as_str()?.to_string();
            let has_mcp_arg = entry
                .get("args")
                .and_then(Value::as_array)
                .is_some_and(|args| args.iter().any(|a| a.as_str() == Some("mcp")));
            has_mcp_arg.then_some(cmd)
        }
        ClientKind::Codex => inspect_codex_toml_command(&raw),
    }
}

fn write_client_config(kind: ClientKind, config_path: &Path, command: &str) -> Result<()> {
    if let Some(parent) = config_path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
    }

    match kind {
        ClientKind::ClaudeCode | ClientKind::Cursor | ClientKind::ClaudeDesktop => {
            let mut root_map: Map<String, Value> = if config_path.is_file() {
                let raw = std::fs::read_to_string(config_path)
                    .with_context(|| format!("reading {}", config_path.display()))?;
                if raw.trim().is_empty() {
                    Map::new()
                } else {
                    let parsed: Value = serde_json::from_str(&raw).with_context(|| {
                        format!(
                            "{} is not valid JSON; refusing to overwrite",
                            config_path.display()
                        )
                    })?;
                    match parsed {
                        Value::Object(map) => map,
                        _ => bail!(
                            "{} does not contain a JSON object at top level",
                            config_path.display()
                        ),
                    }
                }
            } else {
                Map::new()
            };

            let servers_val = root_map
                .entry("mcpServers".to_string())
                .or_insert_with(|| Value::Object(Map::new()));
            let Some(servers_map) = servers_val.as_object_mut() else {
                bail!(
                    "`mcpServers` in {} is not a JSON object",
                    config_path.display()
                );
            };

            let entry = if kind == ClientKind::ClaudeCode {
                json!({
                    "type": "stdio",
                    "command": command,
                    "args": ["mcp"],
                })
            } else {
                json!({
                    "command": command,
                    "args": ["mcp"],
                })
            };
            servers_map.insert(SERVER_NAME.to_string(), entry);

            let mut serialized = serde_json::to_string_pretty(&Value::Object(root_map))?;
            serialized.push('\n');
            atomic_write(config_path, serialized.as_bytes())
        }
        ClientKind::Codex => {
            let existing = if config_path.is_file() {
                std::fs::read_to_string(config_path)
                    .with_context(|| format!("reading {}", config_path.display()))?
            } else {
                String::new()
            };
            let updated = upsert_codex_toml(&existing, command);
            atomic_write(config_path, updated.as_bytes())
        }
    }
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("mcp-config");
    let tmp = parent.join(format!(".{file_name}.statecraft-tmp-{}", std::process::id()));
    std::fs::write(&tmp, bytes).with_context(|| format!("writing {}", tmp.display()))?;
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err).with_context(|| format!("replacing {}", path.display()));
    }
    Ok(())
}

/// True when a trimmed line is a TOML table header (`[foo]` or `[[foo]]`) outside
/// a multiline array value.
fn is_toml_table_header(trimmed: &str) -> bool {
    if !trimmed.starts_with('[') {
        return false;
    }
    let without_comment = strip_toml_line_comment(trimmed).trim_end();
    if without_comment.starts_with("[[") {
        without_comment.len() > 4 && without_comment.ends_with("]]")
    } else {
        without_comment.len() > 2 && without_comment.ends_with(']')
    }
}

fn is_statecraft_codex_header(trimmed: &str) -> bool {
    let without_comment = strip_toml_line_comment(trimmed).trim();
    matches!(
        without_comment,
        "[mcp_servers.statecraft]" | "[mcp_servers.\"statecraft\"]" | "[mcp_servers.'statecraft']"
    )
}

fn is_statecraft_codex_subtable(trimmed: &str) -> bool {
    let without_comment = strip_toml_line_comment(trimmed).trim();
    without_comment.starts_with("[mcp_servers.statecraft.")
        || without_comment.starts_with("[mcp_servers.\"statecraft\".")
        || without_comment.starts_with("[mcp_servers.'statecraft'.")
}

fn strip_toml_line_comment(line: &str) -> &str {
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if in_double {
            if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
        } else if in_single {
            if ch == '\'' {
                in_single = false;
            }
        } else if ch == '"' {
            in_double = true;
        } else if ch == '\'' {
            in_single = true;
        } else if ch == '#' {
            return &line[..idx];
        }
    }
    line
}

/// Track net square-bracket delta on value lines (`args = [`) so multiline
/// arrays inside a section are never confused with a `[table]` header.
fn bracket_delta(line: &str) -> i32 {
    let code = strip_toml_line_comment(line);
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    let mut delta = 0i32;
    for ch in code.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if in_double {
            if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
        } else if in_single {
            if ch == '\'' {
                in_single = false;
            }
        } else if ch == '"' {
            in_double = true;
        } else if ch == '\'' {
            in_single = true;
        } else if ch == '[' {
            delta += 1;
        } else if ch == ']' {
            delta -= 1;
        }
    }
    delta
}

fn escape_toml_basic_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out
}

fn unescape_toml_string_literal(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('\'') && trimmed.ends_with('\'') {
        return Some(trimmed[1..trimmed.len() - 1].to_string());
    }
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        serde_json::from_str::<String>(trimmed).ok()
    } else {
        None
    }
}

fn inspect_codex_toml_command(raw: &str) -> Option<String> {
    let mut in_target = false;
    let mut array_depth = 0i32;
    let mut command: Option<String> = None;
    let mut has_mcp_arg = false;

    for line in raw.lines() {
        let trimmed = line.trim();
        if array_depth == 0 && is_toml_table_header(trimmed) {
            in_target = is_statecraft_codex_header(trimmed);
            continue;
        }
        if !in_target {
            continue;
        }

        let code = strip_toml_line_comment(trimmed).trim();
        if array_depth == 0 {
            if let Some((key, value)) = code.split_once('=') {
                let key = key.trim();
                let value = value.trim();
                if key == "command" {
                    command = unescape_toml_string_literal(value);
                } else if key == "args" && (value.contains("\"mcp\"") || value.contains("'mcp'")) {
                    has_mcp_arg = true;
                }
                array_depth = (array_depth + bracket_delta(value)).max(0);
                continue;
            }
        } else {
            if code.contains("\"mcp\"") || code.contains("'mcp'") {
                has_mcp_arg = true;
            }
            array_depth = (array_depth + bracket_delta(code)).max(0);
        }
    }

    has_mcp_arg.then_some(command).flatten()
}

fn format_codex_section(command: &str) -> Vec<String> {
    vec![
        "[mcp_servers.statecraft]".to_string(),
        format!("command = \"{}\"", escape_toml_basic_string(command)),
        "args = [\"mcp\"]".to_string(),
    ]
}

fn upsert_codex_toml(existing: &str, command: &str) -> String {
    let lines: Vec<&str> = existing.lines().collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len() + 5);
    let mut idx = 0;
    let mut replaced = false;
    let mut array_depth = 0i32;

    while idx < lines.len() {
        let line = lines[idx];
        let trimmed = line.trim();

        if array_depth == 0
            && is_toml_table_header(trimmed)
            && (is_statecraft_codex_header(trimmed) || is_statecraft_codex_subtable(trimmed))
        {
            if !replaced {
                out.extend(format_codex_section(command));
                replaced = true;
            }
            idx += 1;
            let mut inner_depth = 0i32;
            while idx < lines.len() {
                let next_trimmed = lines[idx].trim();
                if inner_depth == 0 && is_toml_table_header(next_trimmed) {
                    break;
                }
                let code = strip_toml_line_comment(next_trimmed);
                if let Some((_, rhs)) = (inner_depth == 0)
                    .then(|| code.split_once('='))
                    .flatten()
                {
                    inner_depth = (inner_depth + bracket_delta(rhs)).max(0);
                } else if inner_depth > 0 {
                    inner_depth = (inner_depth + bracket_delta(code)).max(0);
                }
                idx += 1;
            }
            if idx < lines.len() && !out.last().is_some_and(|l| l.trim().is_empty()) {
                out.push(String::new());
            }
            continue;
        }

        let code = strip_toml_line_comment(trimmed);
        if let Some((_, rhs)) = (array_depth == 0)
            .then(|| code.split_once('='))
            .flatten()
        {
            array_depth = (array_depth + bracket_delta(rhs)).max(0);
        } else if array_depth > 0 {
            array_depth = (array_depth + bracket_delta(code)).max(0);
        }

        out.push(line.to_string());
        idx += 1;
    }

    if !replaced {
        while out.last().is_some_and(|l| l.trim().is_empty()) {
            out.pop();
        }
        if !out.is_empty() {
            out.push(String::new());
        }
        out.extend(format_codex_section(command));
    }

    let mut joined = out.join("\n");
    if !joined.ends_with('\n') {
        joined.push('\n');
    }
    joined
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_toml_upsert_into_empty_and_idempotent() {
        let once = upsert_codex_toml("", "/Applications/Statecraft.app/Contents/Resources/statecraft");
        assert_eq!(
            once,
            "[mcp_servers.statecraft]\ncommand = \"/Applications/Statecraft.app/Contents/Resources/statecraft\"\nargs = [\"mcp\"]\n"
        );
        let twice = upsert_codex_toml(&once, "/Applications/Statecraft.app/Contents/Resources/statecraft");
        assert_eq!(once, twice);
        assert_eq!(
            inspect_codex_toml_command(&twice).as_deref(),
            Some("/Applications/Statecraft.app/Contents/Resources/statecraft")
        );
    }

    #[test]
    fn codex_toml_preserves_surrounding_tables_and_multiline_arrays() {
        let initial = "\
model = \"gpt-5\"
# Keep user comment

[mcp_servers.statecraft]
command = \"/old/path/statecraft\"
args = [
  \"mcp\",
]

[mcp_servers.github]
command = \"npx\"
args = [\"-y\", \"@modelcontextprotocol/server-github\"]
";
        let updated = upsert_codex_toml(initial, "/usr/local/bin/statecraft");
        assert!(updated.contains("model = \"gpt-5\""));
        assert!(updated.contains("# Keep user comment"));
        assert!(updated.contains("[mcp_servers.github]"));
        assert!(!updated.contains("/old/path/statecraft"));
        assert_eq!(
            inspect_codex_toml_command(&updated).as_deref(),
            Some("/usr/local/bin/statecraft")
        );
    }

    #[test]
    fn json_and_toml_install_preserves_existing_keys() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path();
        let fake_bin = home.join("bin-statecraft");
        std::fs::write(&fake_bin, "#!/bin/sh\n").expect("write fake bin");

        // Pre-populate ~/.claude.json with existing user config + another MCP server.
        std::fs::write(
            home.join(".claude.json"),
            r#"{"numStartups": 12, "mcpServers": {"linear": {"command": "npx", "args": ["linear-mcp"]}}}"#,
        )
        .expect("seed claude.json");

        let res = install_for_home(home, Some("claude-code"), &fake_bin.display().to_string())
            .expect("install claude-code");
        let claude = res
            .clients
            .iter()
            .find(|c| c.id == "claude-code")
            .expect("claude-code status");
        assert!(claude.installed);

        let parsed: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".claude.json")).expect("read"))
                .expect("json");
        assert_eq!(parsed["numStartups"], 12);
        assert_eq!(parsed["mcpServers"]["linear"]["command"], "npx");
        assert_eq!(parsed["mcpServers"]["statecraft"]["type"], "stdio");
        assert_eq!(
            parsed["mcpServers"]["statecraft"]["command"],
            fake_bin.display().to_string()
        );
        assert_eq!(parsed["mcpServers"]["statecraft"]["args"], json!(["mcp"]));

        // Install Codex explicitly too.
        let res2 = install_for_home(home, Some("codex"), &fake_bin.display().to_string())
            .expect("install codex");
        let codex = res2
            .clients
            .iter()
            .find(|c| c.id == "codex")
            .expect("codex status");
        assert!(codex.installed);
    }

    #[test]
    fn refuses_malformed_existing_json() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path();
        std::fs::write(home.join(".claude.json"), "{not-valid-json").expect("seed broken json");
        let err = install_for_home(home, Some("claude-code"), "statecraft")
            .expect_err("must refuse malformed json");
        assert!(format!("{err:#}").contains("not valid JSON"));
    }

    #[test]
    fn appimage_does_not_use_ephemeral_bundled_binary() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mount_bin = dir.path().join("mount/usr/lib/Statecraft/statecraft");
        std::fs::create_dir_all(mount_bin.parent().unwrap()).expect("mkdir mount");
        std::fs::write(&mount_bin, "#!/bin/sh\n").expect("write mount bin");

        let missing_symlink = dir.path().join("local/bin/statecraft");
        let cmd = resolve_mcp_command_from(
            None,
            Some(mount_bin.clone()),
            std::slice::from_ref(&missing_symlink),
            true,
        );
        assert_eq!(cmd, FALLBACK_COMMAND);

        // When a standalone CLI exists at cli_install_path(), AppImage uses it.
        std::fs::create_dir_all(missing_symlink.parent().unwrap()).expect("mkdir local/bin");
        std::fs::write(&missing_symlink, "#!/bin/sh\n").expect("write standalone cli");
        let cmd_with_standalone = resolve_mcp_command_from(
            None,
            Some(mount_bin),
            std::slice::from_ref(&missing_symlink),
            true,
        );
        assert_eq!(cmd_with_standalone, missing_symlink.display().to_string());
    }

    #[cfg(unix)]
    #[test]
    fn homebrew_cellar_binary_resolves_to_stable_opt_symlink() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cellar_bin = dir
            .path()
            .join("Cellar/statecraft/3.5.0/libexec/statecraft");
        std::fs::create_dir_all(cellar_bin.parent().unwrap()).expect("mkdir cellar");
        std::fs::write(&cellar_bin, "#!/bin/sh\n").expect("write cellar bin");

        let opt_link = dir.path().join("opt/statecraft/bin/statecraft");
        std::fs::create_dir_all(opt_link.parent().unwrap()).expect("mkdir opt");
        std::os::unix::fs::symlink(&cellar_bin, &opt_link).expect("symlink opt");

        let bin_link = dir.path().join("bin/statecraft");
        std::fs::create_dir_all(bin_link.parent().unwrap()).expect("mkdir bin");
        std::os::unix::fs::symlink(&cellar_bin, &bin_link).expect("symlink bin");

        let missing_default = dir.path().join("usr/local/bin/statecraft");
        let candidates = vec![missing_default, opt_link.clone(), bin_link];

        let cmd = resolve_mcp_command_from(None, Some(cellar_bin), &candidates, false);
        assert_eq!(cmd, opt_link.display().to_string());
    }
}
