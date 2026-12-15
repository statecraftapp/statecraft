//! Secret values to keep out of text that leaves this computer, such as a
//! failed build's output, which every member of a workspace can read.
//!
//! The values come from real data: the environment variables a build runs
//! with whose names look like a credential (the same rule that keeps them out
//! of the build check), and Statecraft's own tokens. Credentials written into
//! a URL, as in `https://x-access-token:<token>@github.com/…`, are removed by
//! the URL's own syntax.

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
        Regex::new(r#"(?i)\b([a-z][a-z0-9+.-]*://)[^\s/@'"`<>]+@"#).expect("valid regex")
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
