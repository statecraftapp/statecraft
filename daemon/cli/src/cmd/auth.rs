
use anyhow::{bail, Context, Result};
use statecraft_sync_core::auth::{self, StoredAuth};
use statecraft_sync_core::backend_client::{
    BackendHttpClient,
    SignInFlow,
};

use super::*;
use crate::cli::*;
use crate::browser_login;

/// The server `statecraft login` signs in to: its backend and the editor
/// that serves its sign-in page. The two must belong to the same server,
/// because the page mints the ticket on its own backend and a mismatched pair
/// gives a ticket the redemption cannot find.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LoginTarget {
    pub(crate) backend_url: String,
    pub(crate) site_url: String,
}

/// The text shown when `statecraft login` has no address to sign in to.
pub(crate) const LOGIN_NEEDS_ADDRESS: &str = "Give the address of your team's Statecraft server, for example \
     `statecraft login https://editor.example.com`. To use Statecraft on this computer only, \
     run `statecraft local start`.";

/// Decide which server `statecraft login` signs in to.
///
/// 1. An address given on the command line, as found from that server. The
///    environment variables are ignored, so they cannot pair this server
///    with a different backend.
/// 2. `VITE_BACKEND_URL`, with the sign-in page from `STATECRAFT_SITE_URL`
///    or the saved server. These are for working on Statecraft itself.
/// 3. The saved server, including Statecraft on this computer.
/// 4. In a development build, the compiled-in addresses.
///
/// Anything else is an error that asks for an address.
pub(crate) fn login_target(
    given: Option<statecraft_sync_core::deployment::DeploymentOverride>,
    saved: Option<statecraft_sync_core::deployment::DeploymentOverride>,
    env_backend_url: Option<String>,
    env_site_url: Option<String>,
    dev_build: bool,
) -> Result<LoginTarget> {
    use statecraft_sync_core::build_info;
    if let Some(found) = given {
        return Ok(LoginTarget {
            backend_url: found.backend_url,
            site_url: found.site_url,
        });
    }
    let saved_site = saved.as_ref().map(|o| o.site_url.clone());
    if let Some(backend_url) = env_backend_url {
        let site_url = env_site_url
            .or(saved_site)
            .unwrap_or_else(|| build_info::DEFAULT_SITE_URL.to_string());
        return Ok(LoginTarget {
            backend_url,
            site_url,
        });
    }
    if let Some(o) = saved {
        return Ok(LoginTarget {
            backend_url: o.backend_url,
            site_url: env_site_url.unwrap_or(o.site_url),
        });
    }
    if dev_build {
        return Ok(LoginTarget {
            backend_url: build_info::DEFAULT_BACKEND_URL.to_string(),
            site_url: env_site_url.unwrap_or_else(|| build_info::DEFAULT_SITE_URL.to_string()),
        });
    }
    bail!("{LOGIN_NEEDS_ADDRESS}")
}

/// An environment variable's value, or `None` when it is unset or empty.
pub(crate) fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

/// Turn the server's answer to a password sign-in for an unknown email into
/// a step the user can take. Other errors pass through unchanged.
pub(crate) fn password_sign_in_error(err: anyhow::Error, site_url: &str) -> anyhow::Error {
    if format!("{err:#}").contains("InvalidAccountId") {
        return anyhow::anyhow!(
            "There is no account for that email. Create an account in your browser at \
             {site_url}, then run this again."
        );
    }
    err
}

pub(crate) async fn cmd_login(
    target: LoginTarget,
    email: Option<String>,
    no_browser: bool,
    port: Option<u16>,
) -> Result<()> {
    // Which sign-in path to take. The browser handoff is the default because it
    // is the only one that covers Google and GitHub accounts. The password flow
    // stays for the cases a browser cannot serve: an explicit `--email`, a
    // password already in the environment, and anything headless such as CI
    // or an agent, where the loopback redirect has nothing to redirect to.
    //
    // `--no-browser` and `--port` override the headless inference, because they
    // are themselves the headless answer: printing the URL and listening on a
    // port is how you sign in over an `ssh -L` tunnel, and it is the only route
    // for an account with no password. Inferring password-flow from a missing
    // TTY there would ignore the flags and then demand an `--email` the user
    // does not have.
    let browser_requested = no_browser || port.is_some();
    let password_flow = email.is_some()
        || (!browser_requested
            && (std::env::var("STATECRAFT_PASSWORD").is_ok_and(|p| !p.is_empty())
                || !can_prompt()));
    if !password_flow {
        let stored = browser_login::sign_in_via_browser(
            &target.backend_url,
            &target.site_url,
            !no_browser,
            port.unwrap_or(0),
        )
        .await?;
        auth::save(&stored)?;
        println!("Signed in. Session saved for {}", stored.deployment_url);
        return Ok(());
    }

    let email = match email {
        Some(e) => e,
        None => {
            if !can_prompt() {
                bail!(
                    "--email is required in non-interactive mode. \
                     Pass `--email <address>` (and provide the password via the \
                     `STATECRAFT_PASSWORD` env var)."
                );
            }
            rprompt("Email: ")?
        }
    };
    let password = match std::env::var("STATECRAFT_PASSWORD") {
        Ok(p) if !p.is_empty() => p,
        _ => {
            if !can_prompt() {
                bail!(
                    "Password not provided in non-interactive mode. \
                     Set the `STATECRAFT_PASSWORD` env var, or run interactively."
                );
            }
            rpassword::prompt_password("Password: ").context("reading password")?
        }
    };

    let client = BackendHttpClient::new(&target.backend_url);
    let result = client
        .sign_in_password(&email, &password, SignInFlow::SignIn)
        .await
        .map_err(|e| password_sign_in_error(e, &target.site_url))?;
    let tokens = result.tokens.ok_or_else(|| {
        anyhow::anyhow!(
            "The server needs a code from your email to finish signing in. \
             Run `statecraft login` without `--email` to sign in in your browser."
        )
    })?;
    let stored = StoredAuth {
        deployment_url: client.base_url().to_string(),
        token: tokens.token,
        refresh_token: tokens.refresh_token,
        user_id: None,
        expired: false,
        expired_at_ms: None,
    };
    auth::save(&stored)?;
    println!("Signed in. Token saved for {}", stored.deployment_url);
    Ok(())
}


pub(crate) fn cmd_auth_status(as_json: bool) -> Result<()> {
    use statecraft_sync_core::build_info;

    let state_dir = auth::state_dir()?;
    let describe = |store: auth::Store| -> Option<serde_json::Value> {
        let stored = auth::load_from(store).ok().flatten()?;
        let exp = statecraft_sync_core::backend_client::jwt_exp_seconds(&stored.token);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Some(serde_json::json!({
            "deploymentUrl": stored.deployment_url,
            "userId": stored.user_id,
            "hasRefreshToken": stored.refresh_token.is_some(),
            "expiredMarker": stored.expired,
            "tokenExpiresAtSeconds": exp,
            "tokenExpiresInSeconds": exp.map(|e| e as i64 - now as i64),
        }))
    };

    let cli = describe(auth::Store::Cli);
    let tray = describe(auth::Store::Tray);

    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "version": env!("CARGO_PKG_VERSION"),
                "buildVariant": build_info::BUILD_VARIANT,
                "stateDir": state_dir.display().to_string(),
                "defaultDeploymentUrl": statecraft_sync_core::deployment::backend_url(),
                "localDeployment": statecraft_sync_core::deployment::is_local(),
                "cli": cli,
                "desktopApp": tray,
            }))?,
        );
        return Ok(());
    }

    println!(
        "statecraft {} ({} build)",
        env!("CARGO_PKG_VERSION"),
        build_info::BUILD_VARIANT,
    );
    println!("State directory  {}", state_dir.display());
    println!();

    let render = |label: &str, file: &str, row: &Option<serde_json::Value>| {
        println!("{label}  ({file})");
        let Some(row) = row else {
            println!("  Not signed in");
            println!();
            return;
        };
        println!(
            "  Deployment     {}",
            row["deploymentUrl"].as_str().unwrap_or("(unknown)"),
        );
        // Blank for ticket-redeemed sessions: the userId lives inside the JWT
        // and `StoredAuth.user_id` is only ever a display hint. Skip rather
        // than print a dangling label.
        match row["userId"].as_str() {
            Some(uid) if !uid.is_empty() => println!("  User           {uid}"),
            _ => {}
        }
        match row["tokenExpiresInSeconds"].as_i64() {
            Some(secs) if secs > 0 => {
                println!("  Token expires  in {}", format_duration_secs(secs));
            }
            Some(secs) => {
                println!(
                    "  Token expires  EXPIRED {} ago{}",
                    format_duration_secs(-secs),
                    if row["hasRefreshToken"].as_bool() == Some(true) {
                        " (recoverable — the next command will refresh it)"
                    } else {
                        ""
                    },
                );
            }
            None => println!("  Token expires  (unreadable token)"),
        }
        println!(
            "  Refresh token  {}",
            if row["hasRefreshToken"].as_bool() == Some(true) {
                "present"
            } else {
                "MISSING — `statecraft login` required once this token expires"
            },
        );
        // The marker is advisory and only terminal alongside a missing refresh
        // token, which is how both real consumers read it: `auth::client_for`'s
        // `expired && refresh_token.is_none()`, and `provision_from`'s.
        // Reporting it as "run `statecraft login`" on the flag alone told a
        // working CLI holding a live refresh token to re-authenticate, the one
        // action #248 exists to avoid, on the machines carrying a stale marker.
        // Registry row A2.
        if let Some(line) = expired_marker_line(
            row["expiredMarker"].as_bool() == Some(true),
            row["hasRefreshToken"].as_bool() == Some(true),
        ) {
            println!("{line}");
        }
        println!();
    };

    render("This CLI", "cli-auth.json", &cli);
    render("Desktop app", "auth.json", &tray);

    if cli.is_none() && tray.is_some() {
        println!(
            "The CLI has no session of its own yet; it will mint one from the \
             desktop app's on the next command.",
        );
    }
    Ok(())
}

/// What `auth status` should say about the `expired` marker, if anything.
///
/// Pulled out of the renderer so the rule is testable: the marker is terminal
/// only without a refresh token, matching `auth::client_for` and
/// `auth::provision_from`. A third, separate reading of the same flag is how
/// this went wrong the first time.
pub(crate) fn expired_marker_line(expired: bool, has_refresh_token: bool) -> Option<&'static str> {
    match (expired, has_refresh_token) {
        (false, _) => None,
        (true, true) => Some("  Marked expired yes — stale marker, cleared by the next refresh"),
        (true, false) => Some("  Marked expired yes — run `statecraft login`"),
    }
}

/// Render a positive duration in seconds as a coarse human string. Shared by
/// both directions of `auth status` ("in 23 hours" / "EXPIRED 2 days ago").
pub(crate) fn format_duration_secs(secs: i64) -> String {
    let secs = secs.max(0);
    if secs < 60 {
        return format!("{secs} seconds");
    }
    let mins = secs / 60;
    if mins < 60 {
        return format!("{mins} minute{}", if mins == 1 { "" } else { "s" });
    }
    let hours = mins / 60;
    if hours < 48 {
        return format!("{hours} hour{}", if hours == 1 { "" } else { "s" });
    }
    format!("{} days", hours / 24)
}

/// Render a duration in ms as "Xh ago", "Xmin ago", or "just now".
/// Deliberately coarse: sub-minute resolution would be noisy in a CLI error
/// message that is almost always read minutes or hours after the expiry.
pub(crate) fn format_age_ms(ms: f64) -> String {
    let secs = (ms / 1000.0) as u64;
    if secs < 60 {
        return "just now".to_string();
    }
    let mins = secs / 60;
    if mins < 60 {
        return format!("{mins} minute{} ago", if mins == 1 { "" } else { "s" });
    }
    let hours = mins / 60;
    if hours < 24 {
        return format!("{hours} hour{} ago", if hours == 1 { "" } else { "s" });
    }
    let days = hours / 24;
    format!("{days} day{} ago", if days == 1 { "" } else { "s" })
}

