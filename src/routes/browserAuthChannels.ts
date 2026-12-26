// Channel configs for the PKCE browser-auth handoff (`browserAuthHandoff.tsx`).
// Kept component-free for react-refresh.
//
// Both `desktop` (`/auth/desktop`, tray deep-link + CLI loopback) and `extension`
// (`/auth/extension`, WebAuthFlow) mint the same `desktopAuthTickets` row and
// redeem via `desktop-ticket`; only redirect validation and copy differ.

// Guard `import.meta.env` so `scripts/check-auth-redirects.ts` can import this
// module outside Vite. Outside Vite `PROD` is falsy, so the check script only
// covers the desktop channel.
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
// Shared by the macOS tray (`statecraft://auth-callback`) and `statecraft login`
// (loopback HTTP callback). Copy covers both surfaces.

const ALLOWED_DEEPLINK_SCHEMES = ['statecraft://', 'statecraft-dev://'] as const
const EXPECTED_DEEPLINK_HOST = 'auth-callback'

function validateDeepLinkRedirect(raw: string): string | null {
  const scheme = ALLOWED_DEEPLINK_SCHEMES.find((s) => raw.startsWith(s))
  if (!scheme) return null
  const rest = raw.slice(scheme.length)
  // Require <scheme>//<host> or <scheme>//<host>/... and strip query/fragment.
  const [hostAndPath] = rest.split('?')
  const host = hostAndPath.split('/')[0]
  if (host !== EXPECTED_DEEPLINK_HOST) return null
  return scheme + hostAndPath
}

// Pin CLI loopback to literal `127.0.0.1` (not `localhost`, which can resolve
// to `::1` or `/etc/hosts` overrides) and a fixed callback path.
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
  // Reject privileged ports (<= 1024); `bind(127.0.0.1:0)` only allocates ephemeral ports.
  const port = Number(url.port)
  if (!Number.isInteger(port) || port <= 1024 || port > 65535) return null
  // Rebuild without query/fragment; the page appends `?ticket=...&state=...`.
  return `http://127.0.0.1:${port}${LOOPBACK_CALLBACK_PATH}`
}

export function validateDesktopRedirect(raw: string): string | null {
  return validateDeepLinkRedirect(raw) ?? validateLoopbackRedirect(raw)
}

export const desktopChannel: HandoffChannel = {
  id: 'desktop',
  validateRedirect: validateDesktopRedirect,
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

// WebAuthFlow redirect URLs intercepted by chrome.identity / browser.identity:
//   - Chrome / Chromium / Edge : https://<extension-id>.chromiumapp.org/
//   - Firefox (getRedirectURL) : https://<uuid>.extensions.allizom.org/ or
//                                moz-extension://<internal-uuid>/
const ALLOWED_EXTENSION_HOST_SUFFIXES = ['.chromiumapp.org', '.extensions.allizom.org'] as const

// Build-time comma-separated allowlist of extension IDs (e.g. published Chrome
// and Firefox IDs). Pinning full IDs prevents other installed extensions from
// using their own `*.chromiumapp.org` origin to redeem tickets. Per-install
// `moz-extension://<uuid>` origins have random UUIDs and are allowed in dev only.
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
      // Fail closed in prod when VITE_EXTENSION_REDIRECT_IDS is unset.
      return null
    }
  } else if (url.protocol === 'moz-extension:') {
    // Unpinnable per-install origin; dev only.
    if (ENV.PROD) return null
  } else {
    return null
  }

  // Rebuild without query/fragment. Avoid `url.origin`, which is `"null"` for
  // non-special schemes like `moz-extension:`.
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

