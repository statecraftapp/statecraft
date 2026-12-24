//! Git address rules: which git hosts and repository addresses Statecraft may
//! use.
//!
//! A copy of the rules in `backend/lib/ssrfGuard.ts`. The local editor server
//! has a third copy (`scripts/local/lib/gitAddress.mjs`). All 3 run the cases
//! in `git_address_cases.json`, so change a rule in all 3 places and add a case
//! there.
//!
//! URLs are read with the `url` crate, which follows the same WHATWG URL
//! standard as JavaScript's `new URL`, so the copies read odd input the same
//! way. For example `https://2130706433` is `127.0.0.1` in both.
//!
//! Private and loopback hosts are allowed unless the operator sets
//! `STATECRAFT_BLOCK_PRIVATE_HOSTS=true`. Cloud metadata and link-local
//! addresses are always refused. SSH addresses need `allow_ssh`.

use std::fmt;

use url::Url;

/// What a git host check allows.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct GitHostOptions {
    /// Allow loopback and private addresses. Metadata and link-local
    /// addresses stay refused.
    pub allow_private: bool,
    /// Allow `ssh://` and `git@host:path` addresses.
    pub allow_ssh: bool,
}

impl GitHostOptions {
    /// The options for this machine, where git uses the user's own SSH setup:
    /// private hosts unless the operator blocks them, and SSH addresses.
    pub fn local() -> Self {
        let blocked = std::env::var("STATECRAFT_BLOCK_PRIVATE_HOSTS").is_ok_and(|v| v == "true");
        Self { allow_private: !blocked, allow_ssh: true }
    }
}

/// How git reaches a host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitTransport {
    Https,
    Http,
    Ssh,
}

impl GitTransport {
    pub fn as_str(self) -> &'static str {
        match self {
            GitTransport::Https => "https",
            GitTransport::Http => "http",
            GitTransport::Ssh => "ssh",
        }
    }

    fn default_port(self) -> u16 {
        match self {
            GitTransport::Https => 443,
            GitTransport::Http => 80,
            GitTransport::Ssh => 22,
        }
    }
}

/// A git host, read by [`parse_git_host`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitHostParts {
    pub transport: GitTransport,
    /// Lowercased, with no trailing dot. IPv6 literals keep their brackets.
    pub hostname: String,
    /// Empty for the transport's default port.
    pub port: String,
    /// SSH only: the user to sign in as, such as `git`. Empty when none is given.
    pub user: String,
}

/// Why an address was refused. `reason` matches the TypeScript `SsrfCheck`
/// reasons, such as `private_host` or `no_path`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AddressError {
    pub reason: &'static str,
    pub message: String,
}

impl fmt::Display for AddressError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AddressError {}

fn refuse(reason: &'static str, message: impl Into<String>) -> AddressError {
    AddressError { reason, message: message.into() }
}

fn strip_trailing_slashes(s: &str) -> &str {
    s.trim_end_matches('/')
}

/// Split `scheme://rest`, where the scheme is a letter followed by letters,
/// digits, `+`, `.` or `-`. The scheme comes back lowercased.
fn split_scheme(s: &str) -> Option<(String, &str)> {
    let i = s.find("://")?;
    let scheme = &s[..i];
    let mut chars = scheme.chars();
    let first = chars.next()?;
    if !first.is_ascii_alphabetic() || !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-')) {
        return None;
    }
    Some((scheme.to_ascii_lowercase(), &s[i + 3..]))
}

fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Read a git host in any form a person might type or Statecraft might store:
/// `gitlab.com`, `git.corp:8443`, `https://gitlab.com/`, `http://localhost:3000`
/// or `ssh://git@github.com`. `None` when it cannot be a host at all. This
/// does not authorize: run [`check_git_host`] too.
pub fn parse_git_host(raw: &str) -> Option<GitHostParts> {
    let stripped = strip_trailing_slashes(raw.trim());
    if stripped.is_empty() {
        return None;
    }
    let (transport, rest) = match split_scheme(stripped) {
        Some((s, rest)) if s == "https" => (GitTransport::Https, rest),
        Some((s, rest)) if s == "http" => (GitTransport::Http, rest),
        Some((s, rest)) if s == "ssh" => (GitTransport::Ssh, rest),
        _ => (GitTransport::Https, stripped),
    };
    let url = Url::parse(&format!("{}://{rest}", transport.as_str())).ok()?;
    let host = url.host_str()?.to_lowercase();
    let mut hostname = host.strip_suffix('.').unwrap_or(&host).to_string();
    if hostname.is_empty() {
        return None;
    }
    if transport == GitTransport::Ssh {
        match ssh_numeric_host(&hostname) {
            NumericHost::Name => {}
            NumericHost::Address(dotted) => hostname = dotted,
            NumericHost::Invalid => return None,
        }
    }
    let port = match url.port() {
        Some(p) if p != transport.default_port() => p.to_string(),
        _ => String::new(),
    };
    let mut user = String::new();
    if transport == GitTransport::Ssh && !url.username().is_empty() {
        user = percent_decode(url.username())?;
        if !user.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')) {
            return None;
        }
    }
    Some(GitHostParts { transport, hostname, port, user })
}

/// What an SSH host made only of numbers means.
enum NumericHost {
    /// Not made only of numbers: a host name.
    Name,
    /// The dotted IPv4 address it means.
    Address(String),
    /// Made of numbers, but not a valid address.
    Invalid,
}

/// `ssh` reads a host made only of numbers the way `inet_aton` does: 1 to 4
/// parts, each decimal, octal (a leading 0) or hex (a leading 0x). The `url`
/// crate keeps such a host as typed for `ssh://`, so `0251.0376.0251.0376`
/// would reach the address checks as a name while `ssh` connects to
/// 169.254.169.254.
fn ssh_numeric_host(h: &str) -> NumericHost {
    let parts: Vec<&str> = h.split('.').collect();
    let looks_numeric = |p: &&str| {
        if let Some(hex) = p.strip_prefix("0x") {
            hex.bytes().all(|b| b.is_ascii_hexdigit())
        } else {
            !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())
        }
    };
    if parts.len() > 4 || !parts.iter().all(looks_numeric) {
        return NumericHost::Name;
    }
    let mut nums: Vec<u64> = Vec::with_capacity(parts.len());
    for p in &parts {
        if p.len() > 12 {
            return NumericHost::Invalid;
        }
        let n = if let Some(hex) = p.strip_prefix("0x") {
            u64::from_str_radix(hex, 16).ok()
        } else if p.starts_with('0') {
            u64::from_str_radix(p, 8).ok()
        } else {
            p.parse::<u64>().ok()
        };
        match n {
            Some(n) => nums.push(n),
            None => return NumericHost::Invalid,
        }
    }
    let last = nums.len() - 1;
    if nums[..last].iter().any(|n| *n > 255) {
        return NumericHost::Invalid;
    }
    let last_bytes = (4 - last) as u32;
    if nums[last] >= 1u64 << (8 * last_bytes) {
        return NumericHost::Invalid;
    }
    let mut bytes: Vec<u64> = nums[..last].to_vec();
    for i in (0..last_bytes).rev() {
        bytes.push((nums[last] >> (8 * i)) & 0xff);
    }
    NumericHost::Address(bytes.iter().map(|b| b.to_string()).collect::<Vec<_>>().join("."))
}

/// The URL a git host's repositories sit under, with no trailing slash. For
/// example `https://gitlab.com`, `http://localhost:3000` or `ssh://git@github.com`.
pub fn git_host_base_url(raw: &str) -> String {
    let Some(p) = parse_git_host(raw) else { return format!("https://{raw}") };
    let port = if p.port.is_empty() { String::new() } else { format!(":{}", p.port) };
    let user = if p.user.is_empty() { String::new() } else { format!("{}@", p.user) };
    format!("{}://{user}{}{port}", p.transport.as_str(), p.hostname)
}

/// The stored form of a git host: `host` or `host:port` for https, and a URL
/// for http and SSH. `None` when the input cannot be a host.
pub fn normalize_git_host(raw: &str) -> Option<String> {
    let p = parse_git_host(raw)?;
    Some(match p.transport {
        GitTransport::Https if p.port.is_empty() => p.hostname,
        GitTransport::Https => format!("{}:{}", p.hostname, p.port),
        _ => git_host_base_url(raw),
    })
}

/// Private hosts, unless allowed, and metadata hosts always.
pub fn is_blocked_host(host: &str, opts: GitHostOptions) -> bool {
    if opts.allow_private {
        is_metadata_host(host)
    } else {
        is_private_host(host)
    }
}

/// Check a git host, such as `gitlab.com`, `git.corp:8443`,
/// `http://localhost:3000` or `ssh://git@github.com`.
pub fn check_git_host(raw: &str, opts: GitHostOptions) -> Result<(), AddressError> {
    let trimmed = strip_trailing_slashes(raw.trim());
    if trimmed.is_empty() {
        return Err(refuse("no_host", "No host given."));
    }
    let (scheme, rest) = match split_scheme(trimmed) {
        Some((s, rest)) => (Some(s), rest),
        None => (None, trimmed),
    };
    let is_ssh = scheme.as_deref() == Some("ssh");
    if rest.contains(['/', '\\', '?', '#']) || rest.contains(char::is_whitespace) || (!is_ssh && rest.contains('@')) {
        return Err(refuse(
            "not_a_url",
            "Enter just the host. For example gitlab.com, git.acme.com:8443 or http://localhost:3000.",
        ));
    }
    if let Some(s) = scheme.as_deref() {
        if s != "https" && s != "http" && s != "ssh" {
            return Err(refuse("bad_scheme", format!("Git hosts must use https, http or ssh, not {s}.")));
        }
    }
    let parts = parse_git_host(trimmed).ok_or_else(|| refuse("not_a_url", format!("\"{trimmed}\" is not a valid host.")))?;
    if parts.transport == GitTransport::Ssh && !opts.allow_ssh {
        return Err(refuse(
            "bad_scheme",
            "This server cannot use SSH addresses. Use the https address of the repository.",
        ));
    }
    if is_blocked_host(&parts.hostname, opts) {
        let host = &parts.hostname;
        return Err(refuse(
            "private_host",
            if opts.allow_private {
                format!("Statecraft cannot reach {host}. Cloud metadata and link-local addresses are always blocked.")
            } else {
                format!("Statecraft cannot reach {host}, because this server does not allow private or internal addresses.")
            },
        ));
    }
    Ok(())
}

/// Turn an SSH address in scp form (`git@host:org/repo.git`) into the
/// equivalent `ssh://` URL. Other input comes back trimmed and unchanged.
pub fn scp_to_ssh_url(raw: &str) -> String {
    let t = raw.trim();
    let convert = || -> Option<String> {
        let (user, rest) = t.split_once('@')?;
        let (host, path) = rest.split_once(':')?;
        let user_ok = !user.is_empty() && user.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
        let host_ok = !host.is_empty() && !host.contains(['/', ':']) && !host.contains(char::is_whitespace);
        let path_ok = !path.is_empty() && !path.starts_with('/') && !path.contains(char::is_whitespace);
        (user_ok && host_ok && path_ok).then(|| format!("ssh://{user}@{host}/{path}"))
    };
    convert().unwrap_or_else(|| t.to_string())
}

/// A repository address, read by [`parse_repo_address`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoAddress {
    pub parts: GitHostParts,
    /// The host in the stored form [`normalize_git_host`] gives.
    pub host: String,
    /// The repository path, with no `.git` and no slashes at either end.
    pub path: String,
}

fn is_repo_segment(s: &str) -> bool {
    let bytes = s.as_bytes();
    let (Some(first), Some(last)) = (bytes.first(), bytes.last()) else { return false };
    first.is_ascii_alphanumeric()
        && last.is_ascii_alphanumeric()
        && bytes.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

fn repo_path_of(pathname: &str) -> Option<String> {
    let trimmed = pathname.trim_matches('/');
    let trimmed = if trimmed.len() >= 4 && trimmed[trimmed.len() - 4..].eq_ignore_ascii_case(".git") {
        &trimmed[..trimmed.len() - 4]
    } else {
        trimmed
    };
    if trimmed.is_empty() || trimmed.len() > 512 {
        return None;
    }
    let segments: Vec<&str> = trimmed.split('/').collect();
    if segments.len() < 2 || segments.len() > 20 || !segments.iter().all(|s| is_repo_segment(s)) {
        return None;
    }
    Some(trimmed.to_string())
}

/// Read a full repository address: `https://host/org/repo`,
/// `http://host:3000/org/repo`, `ssh://git@host/org/repo.git` or
/// `git@host:org/repo.git`. SSH addresses need `allow_ssh`. The host goes
/// through [`check_git_host`], and the path must be 2 or more segments of
/// letters, digits, `.`, `_` and `-`.
pub fn parse_repo_address(raw: &str, opts: GitHostOptions) -> Result<RepoAddress, AddressError> {
    let full = "Give the full address, for example https://github.com/acme/ui.";
    let url = Url::parse(&scp_to_ssh_url(raw)).map_err(|_| refuse("not_a_url", full))?;
    let scheme = url.scheme();
    if scheme != "https" && scheme != "http" && scheme != "ssh" {
        return Err(refuse("bad_scheme", "Give an https, http or SSH address, for example https://github.com/acme/ui."));
    }
    let is_ssh = scheme == "ssh";
    if is_ssh && !opts.allow_ssh {
        return Err(refuse(
            "bad_scheme",
            "This server cannot use SSH addresses. Give the https address, for example https://github.com/acme/ui.",
        ));
    }
    let non_empty = |v: Option<&str>| v.is_some_and(|s| !s.is_empty());
    if (!is_ssh && !url.username().is_empty()) || non_empty(url.password()) || non_empty(url.query()) || non_empty(url.fragment()) {
        return Err(refuse(
            "not_a_url",
            "Give a plain address with no sign-in details, for example https://github.com/acme/ui.",
        ));
    }
    let user = if is_ssh && !url.username().is_empty() { format!("{}@", url.username()) } else { String::new() };
    let host = url.host_str().unwrap_or("");
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    let raw_host = format!("{scheme}://{user}{host}{port}");
    check_git_host(&raw_host, opts)?;
    let (Some(parts), Some(host)) = (parse_git_host(&raw_host), normalize_git_host(&raw_host)) else {
        return Err(refuse("not_a_url", full));
    };
    let path = repo_path_of(url.path()).ok_or_else(|| {
        refuse("no_path", "The address must include the repository path, for example https://gitlab.com/acme/ui.")
    })?;
    Ok(RepoAddress { parts, host, path })
}

fn parse_ipv4(h: &str) -> Option<[u32; 4]> {
    let parts: Vec<&str> = h.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut out = [0u32; 4];
    for (i, p) in parts.iter().enumerate() {
        if p.is_empty() || p.len() > 3 || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        out[i] = p.parse().ok()?;
        if out[i] > 255 {
            return None;
        }
    }
    Some(out)
}

/// Expand an IPv6 literal (no brackets, lowercased) to its 8 groups. Handles
/// `::` and a trailing dotted IPv4 part. `None` when malformed.
fn parse_ipv6(h: &str) -> Option<[u32; 8]> {
    let mut s = h.to_string();
    if let Some(colon) = s.rfind(':') {
        let tail = &s[colon + 1..];
        let looks_v4 = tail.split('.').count() == 4
            && tail.split('.').all(|p| !p.is_empty() && p.len() <= 3 && p.bytes().all(|b| b.is_ascii_digit()));
        if looks_v4 {
            let v4 = parse_ipv4(tail)?;
            let hi = (v4[0] << 8) | v4[1];
            let lo = (v4[2] << 8) | v4[3];
            s = format!("{}{hi:x}:{lo:x}", &s[..=colon]);
        }
    }
    let halves: Vec<&str> = s.split("::").collect();
    if halves.len() > 2 {
        return None;
    }
    let parse_chunk = |chunk: &str| -> Option<Vec<u32>> {
        if chunk.is_empty() {
            return Some(Vec::new());
        }
        chunk
            .split(':')
            .map(|g| {
                if g.is_empty() || g.len() > 4 || !g.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
                    None
                } else {
                    u32::from_str_radix(g, 16).ok()
                }
            })
            .collect()
    };
    let head = parse_chunk(halves[0])?;
    let groups = if halves.len() == 1 {
        if head.len() != 8 {
            return None;
        }
        head
    } else {
        let back = parse_chunk(halves[1])?;
        if head.len() + back.len() > 8 {
            return None;
        }
        let fill = 8 - head.len() - back.len();
        let mut all = head;
        all.extend(std::iter::repeat(0).take(fill));
        all.extend(back);
        all
    };
    let mut out = [0u32; 8];
    out.copy_from_slice(&groups);
    Some(out)
}

fn embedded_v4(g: &[u32; 8]) -> String {
    format!("{}.{}.{}.{}", g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff)
}

fn strip_brackets(h: &str) -> String {
    let lower = h.to_lowercase();
    let s = lower.strip_prefix('[').unwrap_or(&lower);
    s.strip_suffix(']').unwrap_or(s).to_string()
}

/// True when `host` is a loopback, private, link-local or metadata address,
/// as a literal IP or an obviously internal name.
pub fn is_private_host(host: &str) -> bool {
    let h = strip_brackets(host);
    if h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") || h.ends_with(".internal") {
        return true;
    }
    if h == "169.254.169.254" || h == "metadata.google.internal" || h == "metadata" {
        return true;
    }
    if let Some([a, b, c, _]) = parse_ipv4(&h) {
        return a == 0
            || a == 10
            || a == 127
            || (a == 169 && b == 254)
            || (a == 172 && (16..=31).contains(&b))
            || (a == 192 && b == 168)
            || (a == 192 && b == 0 && c == 0)
            || (a == 100 && (64..=127).contains(&b))
            || a >= 224;
    }
    if h.contains(':') {
        let Some(g) = parse_ipv6(&h) else { return true };
        if g[..7].iter().all(|x| *x == 0) && (g[7] == 0 || g[7] == 1) {
            return true;
        }
        if (g[0] & 0xfe00) == 0xfc00 || (g[0] & 0xffc0) == 0xfe80 {
            return true;
        }
        if g[..5].iter().all(|x| *x == 0) && (g[5] == 0xffff || g[5] == 0) {
            return is_private_host(&embedded_v4(&g));
        }
        if g[0] == 0x0064 && g[1] == 0xff9b {
            return is_private_host(&embedded_v4(&g));
        }
        return false;
    }
    false
}

/// True when `host` is a cloud metadata endpoint or a link-local address.
/// These are refused even where private hosts are allowed. Besides
/// link-local, the metadata addresses are Alibaba Cloud's 100.100.100.200,
/// Oracle Cloud's 192.0.0.192, AWS's fd00:ec2::254 and Google Cloud's
/// fd20:ce::254.
pub fn is_metadata_host(host: &str) -> bool {
    let stripped = strip_brackets(host);
    let h = stripped.strip_suffix('.').unwrap_or(&stripped);
    if h == "metadata.google.internal" || h == "metadata" || h.ends_with(".metadata.google.internal") {
        return true;
    }
    if let Some([a, b, _, _]) = parse_ipv4(h) {
        return (a == 169 && b == 254) || h == "100.100.100.200" || h == "192.0.0.192";
    }
    if h.contains(':') {
        let Some(g) = parse_ipv6(h) else { return true };
        if (g[0] & 0xffc0) == 0xfe80 {
            return true;
        }
        if g[0] == 0xfd00 && g[1] == 0x0ec2 {
            return true;
        }
        if g[0] == 0xfd20 && g[1] == 0x00ce {
            return true;
        }
        if g[..5].iter().all(|x| *x == 0) && (g[5] == 0xffff || g[5] == 0) {
            return is_metadata_host(&embedded_v4(&g));
        }
        if g[0] == 0x0064 && g[1] == 0xff9b {
            return is_metadata_host(&embedded_v4(&g));
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn cases() -> Value {
        serde_json::from_str(include_str!("git_address_cases.json")).unwrap()
    }

    fn opts(v: &Value) -> GitHostOptions {
        GitHostOptions {
            allow_private: v["allowPrivate"].as_bool().unwrap_or(false),
            allow_ssh: v["allowSsh"].as_bool().unwrap_or(false),
        }
    }

    fn parts_json(p: &GitHostParts) -> Value {
        serde_json::json!({
            "transport": p.transport.as_str(),
            "hostname": p.hostname,
            "port": p.port,
            "user": p.user,
        })
    }

    #[test]
    fn parse_git_host_reads_every_shared_case() {
        for c in cases()["parseGitHost"].as_array().unwrap() {
            let input = c["input"].as_str().unwrap();
            let got = parse_git_host(input).map(|p| parts_json(&p)).unwrap_or(Value::Null);
            assert_eq!(got, c["expect"], "{input:?}");
        }
    }

    #[test]
    fn normalize_git_host_gives_the_stored_form_for_every_shared_case() {
        for c in cases()["normalizeGitHost"].as_array().unwrap() {
            let input = c["input"].as_str().unwrap();
            assert_eq!(normalize_git_host(input).as_deref(), c["expect"].as_str(), "{input:?}");
        }
    }

    #[test]
    fn check_git_host_agrees_with_every_shared_case() {
        for c in cases()["checkGitHost"].as_array().unwrap() {
            let input = c["input"].as_str().unwrap();
            let got = check_git_host(input, opts(&c["opts"]));
            assert_eq!(got.is_ok(), c["ok"].as_bool().unwrap(), "{input:?} {}", c["opts"]);
            assert_eq!(got.err().map(|e| e.reason), c["reason"].as_str(), "{input:?} {}", c["opts"]);
        }
    }

    #[test]
    fn host_classes_agree_with_every_shared_case() {
        for c in cases()["hostClass"].as_array().unwrap() {
            let host = c["host"].as_str().unwrap();
            assert_eq!(is_private_host(host), c["private"].as_bool().unwrap(), "private {host}");
            assert_eq!(is_metadata_host(host), c["metadata"].as_bool().unwrap(), "metadata {host}");
        }
    }

    #[test]
    fn parse_repo_address_reads_every_shared_case() {
        for c in cases()["repoAddress"].as_array().unwrap() {
            let input = c["input"].as_str().unwrap();
            let got = match parse_repo_address(input, opts(&c["opts"])) {
                Ok(a) => {
                    let mut v = parts_json(&a.parts);
                    v["host"] = Value::String(a.host);
                    v["path"] = Value::String(a.path);
                    v
                }
                Err(e) => serde_json::json!({ "error": e.reason }),
            };
            assert_eq!(got, c["expect"], "{input:?} {}", c["opts"]);
        }
    }
}
