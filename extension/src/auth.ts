import { SITE_URL } from './config'
import { ext, launchWebAuthFlow, getRedirectURL } from './browserApi'
import {
  backendAction,
  backendQuery,
  backendMutation,
  BackendUnauthenticated,
  BackendError,
} from './backendHttp'

// The extension's own Backend session. It reuses the desktop tray's PKCE ticket
// exchange end-to-end: the `/auth/extension` page mints a one-shot
// `desktopAuthTickets` row, and the `desktop-ticket` BackendCredentials provider
// redeems (ticketId, codeVerifier) for a fresh session. That session is
// independent of any browser tab's, so refresh-token anti-replay never logs the
// user out of the web app. See `ARCHITECTURE.md` and backend/desktopAuth.ts.

const TOKENS_KEY = 'sc_tokens'

interface Tokens {
  token: string
  refreshToken: string
}

// -- token storage ------------------------------------------------------------

async function getStoredTokens(): Promise<Tokens | null> {
  const out = await ext.storage.local.get(TOKENS_KEY)
  const t = out[TOKENS_KEY] as Tokens | undefined
  return t && t.token ? t : null
}

async function setStoredTokens(tokens: Tokens): Promise<void> {
  await ext.storage.local.set({ [TOKENS_KEY]: tokens })
}

export async function clearTokens(): Promise<void> {
  await ext.storage.local.remove(TOKENS_KEY)
}

export async function isSignedIn(): Promise<boolean> {
  return (await getStoredTokens()) !== null
}

// -- PKCE helpers -------------------------------------------------------------

function base64Url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function randomBase64Url(nBytes: number): string {
  const b = new Uint8Array(nBytes)
  crypto.getRandomValues(b)
  return base64Url(b)
}

async function sha256Base64Url(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return base64Url(new Uint8Array(buf))
}

// -- sign in ------------------------------------------------------------------

/**
 * Interactive sign-in: open the `/auth/extension` handoff in a WebAuthFlow
 * window, redeem the returned ticket for a session, persist the tokens. Returns
 * the signed-in email. Throws on cancel / state-mismatch / redeem failure.
 */
export async function signInInteractive(): Promise<string | null> {
  const codeVerifier = randomBase64Url(32) // 43-char base64url — matches CHALLENGE_PATTERN
  const state = randomBase64Url(16)
  const challenge = await sha256Base64Url(codeVerifier)
  const redirectUri = getRedirectURL()

  const authUrl =
    `${SITE_URL}/auth/extension` +
    `?state=${encodeURIComponent(state)}` +
    `&challenge=${encodeURIComponent(challenge)}` +
    `&redirect=${encodeURIComponent(redirectUri)}`

  const returned = await launchWebAuthFlow({ url: authUrl, interactive: true })

  let params: URLSearchParams
  try {
    params = new URL(returned).searchParams
  } catch {
    throw new Error('Sign-in returned an unexpected URL.')
  }
  const ticketId = params.get('ticket')
  const returnedState = params.get('state')
  if (!ticketId) throw new Error('Sign-in did not return a ticket.')
  // Guard against a cross-flow / injected callback: the state must match the
  // one we generated for this attempt.
  if (returnedState !== state) throw new Error('Sign-in state mismatch — please retry.')

  const value = (await backendAction(
    'auth:signIn',
    { provider: 'desktop-ticket', params: { ticketId, codeVerifier } },
    null,
  )) as { tokens?: Tokens | null }
  if (!value.tokens?.token) throw new Error('Sign-in did not return a session.')
  await setStoredTokens(value.tokens)

  return getSignedInEmail()
}

export async function signOut(): Promise<void> {
  await clearTokens()
}

// -- refresh + authenticated calls -------------------------------------------

// Single-flight refresh. Backend Auth rotates the refresh token, so two
// concurrent `authed` calls that both 401 (e.g. the popup's parallel
// LIST_DESIGN_SYSTEMS + LIST_PROJECTS) must not each present the same stored
// refresh token: the second would replay an already-consumed token, fail, and
// clear the session mid-use. Coalesce concurrent callers onto one rotation.
let inflightRefresh: Promise<string> | null = null

function refresh(): Promise<string> {
  if (!inflightRefresh) {
    inflightRefresh = doRefresh().finally(() => {
      inflightRefresh = null
    })
  }
  return inflightRefresh
}

async function doRefresh(): Promise<string> {
  const stored = await getStoredTokens()
  if (!stored?.refreshToken) throw new BackendUnauthenticated('No refresh token — sign in again.')
  const value = (await backendAction('auth:signIn', { refreshToken: stored.refreshToken }, null)) as {
    tokens?: Tokens | null
  }
  if (!value.tokens?.token) {
    await clearTokens()
    throw new BackendUnauthenticated('Session expired — sign in again.')
  }
  await setStoredTokens(value.tokens)
  return value.tokens.token
}

// Run an authenticated query/mutation, refreshing once on a 401. On a refresh
// failure the tokens are cleared so the popup falls back to the sign-in state.
async function authed<T>(
  fn: (path: string, args: Record<string, unknown>, token: string | null) => Promise<unknown>,
  path: string,
  args: Record<string, unknown>,
): Promise<T> {
  const stored = await getStoredTokens()
  if (!stored) throw new BackendUnauthenticated('Not signed in.')
  try {
    return (await fn(path, args, stored.token)) as T
  } catch (err) {
    if (err instanceof BackendUnauthenticated) {
      const fresh = await refresh() // throws + clears on failure
      return (await fn(path, args, fresh)) as T
    }
    throw err
  }
}

export const authedQuery = <T>(path: string, args: Record<string, unknown> = {}) =>
  authed<T>(backendQuery, path, args)

export const authedMutation = <T>(path: string, args: Record<string, unknown> = {}) =>
  authed<T>(backendMutation, path, args)

export async function getSignedInEmail(): Promise<string | null> {
  try {
    const me = await authedQuery<{ email?: string | null } | null>('users:me', {})
    return me?.email ?? null
  } catch (err) {
    if (err instanceof BackendError) return null
    throw err
  }
}
