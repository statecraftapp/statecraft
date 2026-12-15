//! Secret values to keep out of text that leaves this computer, such as a
//! failed build's output, which every member of a workspace can read.
//!
//! The values come from real data, using one rule for which names look like a
//! credential (the same rule that keeps variables out of the build check):
//!
//! - the environment variables a build runs with
//! - the variables in the repo's `.env` files, which Vite loads into a build
//! - the settings in `.npmrc` files, which npm reads when it installs
//! - Statecraft's own tokens
//!
//! Credentials written into a URL, as in
//! `https://x-access-token:<token>@github.com/…`, are removed by the URL's own
//! syntax.

use std::sync::OnceLock;

use regex::Regex;

/// What replaces a secret in shared text. Matches `REMOVED` in
/// `convex/lib/buildFailure.ts`.
pub const REMOVED: &str = "[removed]";

/// The shortest value treated as a secret. Shorter values, such as `1` or
/// `true`, would remove ordinary text. Matches `MIN_SECRET_LENGTH` in
/// `convex/lib/buildFailure.ts`.
pub const MIN_SECRET_LENGTH: usize = 8;

/// Variable names that look like a credential.
pub fn looks_like_credential(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    ["TOKEN", "KEY", "SECRET", "PASSWORD", "CREDENTIAL", "AUTH"].iter().any(|w| upper.contains(w))
}

/// The values of the variables in `vars` whose names look like a credential.
/// A build inherits this process's environment, so
/// `credential_values(std::env::vars_os())` is what it ran with.
pub fn credential_values(
    vars: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
) -> Vec<String> {
    vars.into_iter()
        .filter(|(k, _)| looks_like_credential(&k.to_string_lossy()))
        .map(|(_, v)| v.to_string_lossy().into_owned())
        .filter(|v| v.len() >= MIN_SECRET_LENGTH)
        .collect()
}

/// The values of the settings in the `KEY=value` file at `path` whose names
/// look like a credential. Reads `.env` files (`export KEY="value"` too) and
/// `.npmrc` files (`//registry.example.com/:_authToken=value`). Empty when the
/// file is missing.
pub fn file_credential_values(path: &std::path::Path) -> Vec<String> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    raw.lines()
        .map(str::trim)
        .filter(|line| !line.starts_with('#') && !line.starts_with(';'))
        .filter_map(|line| line.split_once('='))
        .map(|(k, v)| (k.trim().trim_start_matches("export ").trim(), v.trim()))
        .filter(|(k, _)| looks_like_credential(k))
        .map(|(_, v)| setting_value(v).to_string())
        .filter(|v| v.len() >= MIN_SECRET_LENGTH)
        .collect()
}

/// The value of a setting as `.env` readers take it: the text inside quotes,
/// or the text before a ` #` comment, as in `KEY=value # note`.
fn setting_value(raw: &str) -> &str {
    for quote in ['"', '\'', '`'] {
        if let Some(rest) = raw.strip_prefix(quote) {
            if let Some(end) = rest.find(quote) {
                return &rest[..end];
            }
        }
    }
    let end = raw
        .char_indices()
        .find(|&(i, c)| c == '#' && i > 0 && raw[..i].ends_with(char::is_whitespace))
        .map_or(raw.len(), |(i, _)| i);
    raw[..end].trim_end()
}

/// `text` with each of `secrets` replaced by [`REMOVED`], longest first, and
/// the user name and password of each URL removed.
pub fn redact(text: &str, secrets: &[String]) -> String {
    let mut values: Vec<&String> = secrets.iter().filter(|s| s.len() >= MIN_SECRET_LENGTH).collect();
    values.sort_by_key(|s| std::cmp::Reverse(s.len()));
    let mut out = text.to_string();
    for value in values {
        out = out.replace(value.as_str(), REMOVED);
    }
    static URL_CREDENTIALS: OnceLock<Regex> = OnceLock::new();
    let re = URL_CREDENTIALS.get_or_init(|| {
        Regex::new(r#"(?i)\b([a-z][a-z0-9+.-]*://)[^\s/?#'"`<>]+@"#).expect("valid regex")
    });
    re.replace_all(&out, format!("${{1}}{REMOVED}@").as_str()).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    #[test]
    fn credential_variables_give_their_values() {
        let vars = [
            ("NPM_TOKEN", "npm_abcdefgh1234"),
            ("GH_AUTH", "short"),
            ("PATH", "/usr/bin:/bin:/opt/secretish"),
        ]
        .map(|(k, v)| (OsString::from(k), OsString::from(v)));
        assert_eq!(credential_values(vars), vec!["npm_abcdefgh1234".to_string()]);
    }

    #[test]
    fn credential_settings_in_env_and_npmrc_files_give_their_values() {
        let dir = tempfile::tempdir().unwrap();
        let env = dir.path().join(".env.local");
        std::fs::write(
            &env,
            "# comment\nVITE_API_KEY=\"abcdefgh1234\"\nexport SENTRY_AUTH_TOKEN='sntrys_99999999'\nVITE_TITLE=Acme Design\n",
        )
        .unwrap();
        assert_eq!(
            file_credential_values(&env),
            vec!["abcdefgh1234".to_string(), "sntrys_99999999".to_string()]
        );
        let npmrc = dir.path().join(".npmrc");
        std::fs::write(&npmrc, "@acme:registry=https://npm.acme.dev/\n//npm.acme.dev/:_authToken=npm_zzzzzzzz9\n")
            .unwrap();
        assert_eq!(file_credential_values(&npmrc), vec!["npm_zzzzzzzz9".to_string()]);
        assert!(file_credential_values(&dir.path().join(".env")).is_empty());
    }

    #[test]
    fn a_comment_after_a_value_is_not_part_of_it() {
        let dir = tempfile::tempdir().unwrap();
        let env = dir.path().join(".env");
        std::fs::write(
            &env,
            "API_KEY=abcdefgh1234 # staging key\nSECRET_TOKEN=\"tok#en-5678 x\" # note\nOTHER_TOKEN=pass#word99\n",
        )
        .unwrap();
        assert_eq!(
            file_credential_values(&env),
            vec!["abcdefgh1234".to_string(), "tok#en-5678 x".to_string(), "pass#word99".to_string()]
        );
    }

    #[test]
    fn a_url_password_containing_an_at_sign_is_removed_whole() {
        assert_eq!(redact("https://user:p@ss@github.com/x", &[]), "https://[removed]@github.com/x");
    }

    #[test]
    fn an_at_sign_in_a_query_or_fragment_keeps_the_host() {
        assert_eq!(redact("https://api.x.com?email=a@b.com", &[]), "https://api.x.com?email=a@b.com");
        assert_eq!(redact("https://api.x.com#a@b.com", &[]), "https://api.x.com#a@b.com");
        assert_eq!(redact("https://u:pw@api.x.com?email=a@b.com", &[]), "https://[removed]@api.x.com?email=a@b.com");
    }

    #[test]
    fn secrets_and_url_credentials_are_removed() {
        let out = redact(
            "npm error 401 token npm_abcdefgh1234\n\
             fatal: https://x-access-token:ghs_xyz@github.com/acme/ui.git\n\
             see https://registry.npmjs.org/@acme/ui",
            &["npm_abcdefgh1234".to_string(), "1".to_string()],
        );
        assert_eq!(
            out,
            "npm error 401 token [removed]\n\
             fatal: https://[removed]@github.com/acme/ui.git\n\
             see https://registry.npmjs.org/@acme/ui",
        );
    }
}
