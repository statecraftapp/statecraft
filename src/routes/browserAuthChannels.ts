// Channel configs for the PKCE browser-auth handoff (`browserAuthHandoff.tsx`).
// Kept in a component-free module so the handoff file exports only its React
// component (react-refresh/fast-refresh friendliness).
//
// Two channels share the handoff page: `desktop` (`/auth/desktop`, serving BOTH
// the tray's deep-link redirect and the CLI's loopback one) and the browser
// extension (`/auth/extension`, WebAuthFlow redirect). All of them mint the same
// one-shot `desktopAuthTickets` row and are redeemed by the same
// `desktop-ticket` provider — only the redirect whitelist and on-page copy
// differ. See `.claude/docs/tray.md`.

// `import.meta.env` is Vite's, and this module is deliberately importable
// outside a bundler so `scripts/check-auth-redirects.ts` can assert the
// redirect whitelists against the real functions. Outside Vite every field
// reads undefined — which means `PROD` is falsy, so the extension channel's
// fail-closed prod branch is NOT exercised there; that check-script only
// covers the desktop channel, and says so.
const ENV: Record<string, string | boolean | undefined> = import.meta.env ?? {}

export interface HandoffChannel {
  id: 'desktop' | 'extension'
  // Returns the sanitized redirect (scheme/origin + path, no query/fragment)
  // or null if the raw value isn't an allowed target for this channel.
  validateRedirect: (raw: string) => string | null
  appName: string
  confirmBody: string
  authorizedBody: string
  missingLinkError: string
  badRedirectError: string
}

// -- Desktop channel (tray app + `statecraft` CLI) ----------------------------
//
// Two native surfaces share this page, because they run the same handoff and
// differ only in how the ticket gets back to them:
//
//   - the macOS tray, via a `statecraft://auth-callback` deep link;
//   - the CLI's `statecraft login`, via a loopback HTTP redirect to a port it
//     bound before opening the browser.
//
// The page can't tell them apart and doesn't try — its copy covers both.

const ALLOWED_DEEPLINK_SCHEMES = ['statecraft://', 'statecraft-dev://'] as const
const EXPECTED_DEEPLINK_HOST = 'auth-callback'

function validateDeepLinkRedirect(raw: string): string | null {
  const scheme = ALLOWED_DEEPLINK_SCHEMES.find((s) => raw.startsWith(s))
  if (!scheme) return null
  const rest = raw.slice(scheme.length)
  // Must be exactly <scheme>//<host> or <scheme>//<host>/… — reject anything
  // with a query string or fragment already (we'll append ours).
  const [hostAndPath] = rest.split('?')
  const host = hostAndPath.split('/')[0]
  if (host !== EXPECTED_DEEPLINK_HOST) return null
  return scheme + hostAndPath
}

// The CLI's loopback receiver. Pinned to the literal `127.0.0.1` rather than
// `localhost`, which is a *name*: it can resolve to `::1` (a different listener)
// or be repointed in `/etc/hosts`, so allowing it would widen the target beyond
// "a socket on this machine" for no gain. Path is fixed too, so the whitelist
// describes one endpoint rather than a family of them.
const LOOPBACK_CALLBACK_PATH = '/callback'

function validateLoopbackRedirect(raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:') return null
  if (url.hostname !== '127.0.0.1') return null
  if (url.pathname !== LOOPBACK_CALLBACK_PATH) return null
  // An ephemeral port, which is all `bind(127.0.0.1:0)` ever hands out.
  // Rejecting the privileged range keeps a handoff from being aimed at a
  // system service that happens to be listening.
  const port = Number(url.port)
  if (!Number.isInteger(port) || port <= 1024 || port > 65535) return null
  // Rebuild without query/fragment — the page appends `?ticket=…&state=…`.
  return `http://127.0.0.1:${port}${LOOPBACK_CALLBACK_PATH}`
}

export function validateDesktopRedirect(raw: string): string | null {
  return validateDeepLinkRedirect(raw) ?? validateLoopbackRedirect(raw)
}

export const desktopChannel: HandoffChannel = {
  id: 'desktop',
  validateRedirect: validateDesktopRedirect,
  // Wording covers both surfaces on purpose — the page is handed a redirect,
  // not an identity, so it can't honestly say "the tray" or "the CLI". Claiming
  // the tray while the CLI is the caller would describe syncing that isn't
  // about to happen.
  appName: 'Statecraft on this computer',
  confirmBody:
    'Statecraft on this computer — the desktop app or the `statecraft` CLI — wants to sign in.',
  authorizedBody:
    'Statecraft on this computer should now be signed in. You can close this tab.',
  missingLinkError:
    'This page needs a valid handoff link from the Statecraft desktop app or CLI.',
  badRedirectError:
    'The handoff link points at an unrecognized app. Start sign-in from the Statecraft desktop app, or run `statecraft login`.',
}

// -- Browser extension channel ------------------------------------------------

// The extension redirect is the URL `chrome.identity.launchWebAuthFlow` (or the
// Firefox `browser.identity` equivalent) intercepts — never actually navigable,
// so the ticket handed to it can only be read by the extension that started the
// flow. We still restrict to the known WebAuthFlow origins as defense in depth.
//
//   - Chrome / Chromium / Edge : https://<extension-id>.chromiumapp.org/
//   - Firefox (getRedirectURL) : https://<uuid>.extensions.allizom.org/  OR
//                                moz-extension://<internal-uuid>/
const ALLOWED_EXTENSION_HOST_SUFFIXES = ['.chromiumapp.org', '.extensions.allizom.org'] as const

// Exact extension IDs allowed to complete the handoff, injected at build time
// (comma-separated), e.g. the published Chrome ID + the Firefox `allizom` ID.
// Matching only the host SUFFIX (`*.chromiumapp.org`) is not enough: EVERY
// Chrome extension gets a `<its-id>.chromiumapp.org` WebAuthFlow origin, so a
// different malicious installed extension could start the flow with its own
// PKCE pair, phish the victim's consent click, and redeem the ticket. Pinning
// the full ID closes that. Per-install `moz-extension://<uuid>` origins can't
// be pinned (the UUID is random per profile), so we accept them only in dev.
const ALLOWED_EXTENSION_IDS = String(ENV.VITE_EXTENSION_REDIRECT_IDS ?? '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean)

function validateExtensionRedirect(raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  const host = url.hostname.toLowerCase()
  const idForSuffix = (suffix: string) =>
    host.endsWith(suffix) ? host.slice(0, -suffix.length) : null

  let id: string | null = null
  if (url.protocol === 'https:') {
    id =
      idForSuffix(ALLOWED_EXTENSION_HOST_SUFFIXES[0]) ??
      idForSuffix(ALLOWED_EXTENSION_HOST_SUFFIXES[1])
    if (!id) return null
    if (ALLOWED_EXTENSION_IDS.length > 0) {
      if (!ALLOWED_EXTENSION_IDS.includes(id)) return null
    } else if (ENV.PROD) {
      // Fail closed in prod when no allow-list is configured — the IDs MUST be
      // set (VITE_EXTENSION_REDIRECT_IDS) before shipping. Dev falls through to
      // the known host suffixes so unpacked/dev extension IDs work.
      return null
    }
  } else if (url.protocol === 'moz-extension:') {
    // Unpinnable per-install origin — dev only.
    if (ENV.PROD) return null
  } else {
    return null
  }

  // Rebuild without query/fragment — we append `?ticket=…&state=…` ourselves.
  // Use protocol+host+pathname (not `url.origin`, which serializes to the
  // string "null" for a non-special scheme like moz-extension:).
  return `${url.protocol}//${url.host}${url.pathname}`
}

export const extensionChannel: HandoffChannel = {
  id: 'extension',
  validateRedirect: validateExtensionRedirect,
  appName: 'the Statecraft browser extension',
  confirmBody:
    'The Statecraft browser extension wants to sign in. Authorizing lets it capture pages into your workspaces from the Trace popup.',
  authorizedBody:
    'The Statecraft extension is now signed in. You can close this tab and start capturing pages.',
  missingLinkError: 'This page needs a valid handoff link from the Statecraft browser extension.',
  badRedirectError:
    'The handoff link points at an unrecognized target. Start sign-in from the Statecraft extension instead.',
}

