// Figma OAuth + REST helpers (Import-from-Figma flow). Pure network functions
// with no DB access, so they can run inside Backend actions (fetch is available
// there) and be unit-tested in isolation. Token storage/refresh orchestration
// lives in `backend/figma.ts`; the worker's own REST client is a separate copy
// under `services/journey-worker/src/outbound/figmaApi.ts`, because the worker
// cannot import from backend/.
//
// Figma OAuth is a standard authorization-code grant:
//   authorize → https://www.figma.com/oauth?...&response_type=code
//   exchange  → POST https://api.figma.com/v1/oauth/token   (code → tokens)
//   refresh   → POST https://api.figma.com/v1/oauth/refresh (refresh_token → new access token)
// Access tokens expire (~90d); refresh tokens are long-lived.

const OAUTH_TOKEN_URL = 'https://api.figma.com/v1/oauth/token';
const OAUTH_REFRESH_URL = 'https://api.figma.com/v1/oauth/refresh';
const API_BASE = 'https://api.figma.com/v1';

// The scopes we request, comma-separated (Figma accepts space- or
// comma-separated). All read-only; the importer never writes to a file.
//
// These are Figma's granular scopes. The old broad `files:read` is deprecated
// and the even older `file_read` is not a current scope name at all. The
// `current_user:read` entry is easy to miss and required: `completeFigmaConnect`
// calls GET /v1/me right after the code exchange to capture the handle for the
// account card. Without it that call 403s, which throws before the connection
// row is ever written, so the whole connect flow dead-ends at a 502 with
// nothing persisted.
//
//   current_user:read  → GET /v1/me                    (handle/email)
//   file_content:read  → GET /v1/files/:key/nodes, /v1/images/:key
//   file_metadata:read → GET /v1/files/:key            (the file name)
export const FIGMA_OAUTH_SCOPE = 'current_user:read,file_content:read,file_metadata:read';

export class FigmaOAuthError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'FigmaOAuthError';
  }
}

export interface FigmaTokenResponse {
  accessToken: string;
  // Absent on refresh (Figma only returns a new access token there).
  refreshToken?: string;
  // Epoch ms.
  expiresAt: number;
}

interface RawTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number; // seconds
  error?: string;
  message?: string;
}

function parseTokenResponse(raw: RawTokenResponse): FigmaTokenResponse {
  if (!raw.access_token) {
    throw new FigmaOAuthError(
      `Figma token response missing access_token: ${raw.error ?? raw.message ?? 'unknown'}`,
      502,
    );
  }
  // Default to 89 days if Figma omits expires_in, which it should not do. We
  // refresh lazily anyway, with a safety margin.
  const expiresInSec = typeof raw.expires_in === 'number' ? raw.expires_in : 89 * 24 * 60 * 60;
  return {
    accessToken: raw.access_token,
    refreshToken: raw.refresh_token,
    expiresAt: Date.now() + expiresInSec * 1000,
  };
}

// Build the authorize URL the SPA navigates to. `state` is a single-use CSRF
// token we persist server-side and verify on callback.
export function buildFigmaAuthorizeUrl(args: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const u = new URL('https://www.figma.com/oauth');
  u.searchParams.set('client_id', args.clientId);
  u.searchParams.set('redirect_uri', args.redirectUri);
  u.searchParams.set('scope', FIGMA_OAUTH_SCOPE);
  u.searchParams.set('state', args.state);
  u.searchParams.set('response_type', 'code');
  return u.toString();
}

// Exchange an authorization code for tokens (called once, on callback).
export async function exchangeFigmaCode(args: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
}): Promise<FigmaTokenResponse> {
  const body = new URLSearchParams({
    client_id: args.clientId,
    client_secret: args.clientSecret,
    redirect_uri: args.redirectUri,
    code: args.code,
    grant_type: 'authorization_code',
  });
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new FigmaOAuthError(`Figma code exchange failed (${res.status}): ${text.slice(0, 300)}`, res.status);
  }
  return parseTokenResponse((await res.json().catch(() => ({}))) as RawTokenResponse);
}

// Refresh an expired/expiring access token. Figma returns only a new access
// token (the refresh token is reused), so callers keep their stored refresh
// token.
export async function refreshFigmaToken(args: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}): Promise<FigmaTokenResponse> {
  const body = new URLSearchParams({
    client_id: args.clientId,
    client_secret: args.clientSecret,
    refresh_token: args.refreshToken,
  });
  const res = await fetch(OAUTH_REFRESH_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new FigmaOAuthError(`Figma token refresh failed (${res.status}): ${text.slice(0, 300)}`, res.status);
  }
  return parseTokenResponse((await res.json().catch(() => ({}))) as RawTokenResponse);
}

// An OAuth access token goes in `Authorization: Bearer`; a personal access
// token goes in `X-Figma-Token`. The worker's client
// (`services/journey-worker/src/outbound/figmaApi.ts`) makes the same choice.
export type FigmaTokenKind = 'oauth' | 'pat';

export function figmaAuthHeaders(token: string, kind: FigmaTokenKind): Record<string, string> {
  return kind === 'pat' ? { 'x-figma-token': token } : { authorization: `Bearer ${token}` };
}

export interface FigmaIdentity {
  id: string;
  handle: string;
  email?: string;
}

// GET /v1/me: confirms the token works and captures identity for the account
// card. Called once at connect time.
export async function fetchFigmaIdentity(
  accessToken: string,
  kind: FigmaTokenKind = 'oauth',
): Promise<FigmaIdentity> {
  const res = await fetch(`${API_BASE}/me`, { headers: figmaAuthHeaders(accessToken, kind) });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new FigmaOAuthError(`Figma /me failed (${res.status}): ${text.slice(0, 200)}`, res.status);
  }
  const json = (await res.json().catch(() => ({}))) as { id?: string; handle?: string; email?: string };
  return {
    id: String(json.id ?? ''),
    handle: json.handle ?? 'Figma user',
    email: json.email,
  };
}
