//! Navigation guard for the desktop shell's main window (issue #221).
//!
//! The window loads the local stack's editor as remote content. We keep the WKWebView
//! pinned to the editor (and its cross-origin canvas iframe) and send every
//! other top-level/frame navigation (Google OAuth, github.com, docs) to the
//! system browser instead of letting it hijack the
//! editor webview.
//!
//! Mechanism: a plugin `on_navigation` handler composes onto every webview the
//! manager creates, including the config-defined `main` window. (Tauri 2.11's
//! `WebviewWindowBuilder::on_navigation` is builder-only with no runtime
//! setter, but the plugin hook runs for config windows too, so we don't have
//! to rebuild the window programmatically.) The handler fires for top-level
//! and iframe document navigations (wry's macOS policy has no main-frame
//! filter) but not for subresource loads, so bundled `/vendor/` importmap
//! entries, the same-origin `/api/ds-assets` proxy, Backend WSS, and
//! fonts/CSS are unaffected. The cross-origin canvas iframe does hit this and
//! must be allow-listed, or it would be kicked out to a browser tab.

use statecraft_sync_core::build_info;
use statecraft_sync_core::deployment;
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Manager, Runtime, Url, Webview};
use tauri_plugin_opener::OpenerExt;

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// Schemes the OS owns, not the webview. WKWebView cannot load these at all, so
/// leaving them "internal" means the navigation is allowed and then silently
/// does nothing. That is how the "Contact support" mailto link and the
/// imprint's support address used to fail. Handing them to the opener launches
/// the user's mail/phone app instead.
///
/// Deliberately a narrow allow-list rather than "anything that isn't http(s)":
/// routing arbitrary unknown schemes to the OS opener would let page content
/// launch other applications.
const OS_HANDLED_SCHEMES: [&str; 2] = ["mailto", "tel"];

/// A navigation stays inside the WKWebView iff it targets a non-http(s) scheme
/// the webview itself renders (the `tauri://` splash, `about:srcdoc` state
/// frames, `blob:`/`data:` URLs, the `statecraft(-dev)://` deep link), or it is
/// the editor origin, or it is the canvas origin. The last two hold for the
/// current build variant only (a prod tray never loads dev origins; both
/// constants are feature-gated in `build_info`). `mailto:`/`tel:` are the
/// exception: they're non-http(s) but belong to the OS, so they go out to the
/// opener.
///
/// If a future editor feature embeds a third-party http(s) iframe (an
/// embedded video, Calendly), it would be diverted to the system
/// browser. Extend this allow-list for that origin when adding one.
fn is_internal(url: &Url) -> bool {
    is_internal_with(url, &deployment_origins())
}

/// The saved deployment's editor and canvas, when it is the local stack. A
/// team server's origins are deliberately absent: its editor opens in the
/// browser, so a navigation to it from this window (a link, a redirect) goes
/// there too, and the window never renders content from an origin chosen at
/// run time.
fn deployment_origins() -> Vec<String> {
    if deployment::team_server().is_some() {
        return Vec::new();
    }
    vec![deployment::site_url(), deployment::canvas_url()]
}

fn is_internal_with(url: &Url, deployment_origins: &[String]) -> bool {
    if OS_HANDLED_SCHEMES.contains(&url.scheme()) {
        return false;
    }
    if !matches!(url.scheme(), "http" | "https") {
        return true;
    }
    // The app's own splash bundle: macOS/Linux packaged builds serve it over
    // `tauri://` (handled above), Windows WebView2 serves it over
    // `http://tauri.localhost/`, and `cargo tauri dev` serves it from
    // `http://localhost:1420`. Allow `localhost` and `tauri.localhost` so the
    // initial splash load isn't diverted to the browser. This never matches
    // the editor/canvas (`editor.localhost` / `canvas.localhost` are distinct
    // hosts, matched below), and the remote editor never navigates to either
    // host, so it can't leak an external link.
    if matches!(url.host_str(), Some("localhost" | "tauri.localhost")) {
        return true;
    }
    // The compiled-in origins, plus the local stack's when it is saved.
    [
        build_info::DEFAULT_SITE_URL.to_string(),
        build_info::DEFAULT_CANVAS_URL.to_string(),
    ]
    .iter()
    .chain(deployment_origins)
    .filter_map(|s| Url::parse(s).ok())
    .any(|allowed| same_origin(url, &allowed))
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("nav-guard")
        .on_navigation(|webview: &Webview<R>, url: &Url| {
            if is_internal(url) {
                return true; // allow the navigation to load in the WKWebView
            }
            // External http(s) link: open it in the system browser and cancel
            // the in-webview navigation so the editor never leaves its origin.
            if let Err(e) = webview
                .app_handle()
                .opener()
                .open_url(url.as_str(), None::<&str>)
            {
                tracing::warn!("nav-guard: failed to open external url in browser: {e:#}");
            }
            false
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(s: &str) -> Url {
        Url::parse(s).expect("test url should parse")
    }

    /// The two origins the desktop shell is allowed to render. Asserted against
    /// the same `build_info` constants the guard reads, so this test follows the
    /// dev/prod feature flag instead of hard-coding either variant's hosts.
    #[test]
    fn editor_and_canvas_origins_stay_in_the_webview() {
        assert!(is_internal(&parse(build_info::DEFAULT_SITE_URL)));
        assert!(is_internal(&parse(build_info::DEFAULT_CANVAS_URL)));
        // Paths and query strings don't change the origin decision.
        let deep = format!("{}/w/abc/p/def?x=1", build_info::DEFAULT_SITE_URL);
        assert!(is_internal(&parse(&deep)));
    }

    #[test]
    fn third_party_https_goes_to_the_browser() {
        assert!(!is_internal(&parse("https://github.com/org/repo/pull/1")));
        assert!(!is_internal(&parse("https://linear.app/team/issue/ENG-1")));
        // A look-alike host must not match on suffix.
        assert!(!is_internal(&parse("https://evil-statecraft.example.com/")));
    }

    /// The `cargo tauri dev` splash is served from bare `localhost`, and
    /// Windows WebView2 serves packaged assets from `http://tauri.localhost/`.
    #[test]
    fn bare_localhost_is_internal() {
        assert!(is_internal(&parse("http://localhost:1420/index.html")));
        assert!(is_internal(&parse("http://tauri.localhost/index.html")));
        assert!(is_internal(&parse("https://tauri.localhost/index.html")));
    }

    #[test]
    fn webview_rendered_schemes_stay_internal() {
        assert!(is_internal(&parse("about:srcdoc")));
        assert!(is_internal(&parse("about:blank")));
        assert!(is_internal(&parse("data:text/html,<p>hi</p>")));
        assert!(is_internal(&parse("blob:https://example.com/abc-123")));
        assert!(is_internal(&parse("tauri://localhost/index.html")));
        let deep = format!("{}://auth-callback?ticket=x", build_info::DEEP_LINK_SCHEME);
        assert!(is_internal(&parse(&deep)));
    }

    /// The regression this module gained tests for: WKWebView can't load these,
    /// so treating them as internal made "Contact support" do nothing.
    /// A team server's editor opens in the browser. Its origin is never
    /// rendered in this window, whatever `settings.json` says.
    #[test]
    fn a_team_server_is_not_internal() {
        let team = parse("https://editor.example.com/w/abc");
        assert!(!is_internal_with(&team, &[]));
        // The local stack's saved origins are.
        let local = vec!["http://editor.localhost:6390".to_string()];
        assert!(is_internal_with(&parse("http://editor.localhost:6390/w/x"), &local));
    }

    #[test]
    fn os_handled_schemes_go_out_to_the_opener() {
        assert!(!is_internal(&parse("mailto:support@example.com")));
        assert!(!is_internal(&parse("tel:+441234567890")));
    }
}
