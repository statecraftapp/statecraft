// Figma account connection (Import-from-Figma flow). The authorization-code
// OAuth dance + encrypted token storage + lazy refresh, modeled on the GitHub
// App user-to-server flow (convex/http.ts /api/github/oauth-callback +
// convex/users.ts startGithubManageRepos) for the authorize/state/exchange
// machinery, and on convex/integrations.ts for encrypted at-rest storage and
// the service-token worker handoff.
//
// Divergences from the GitHub App: there's no webhook, so the connection row is
// created in the OAuth callback itself; and tokens are stored server-side
// encrypted (never handed to the SPA in a URL fragment) and refreshed on
// expiry via the stored refresh token (Figma access tokens are ~90d-lived).

import { v } from '../server/runtime/values';
import { action, internalAction, internalMutation, internalQuery, mutation, query } from './_generated/server';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { auth } from './auth';
import { normalizeBearer, peekServiceToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { assertFigmaAccess, figmaAccessAllowed, figmaConfigured } from './lib/figmaAccess';
import { getRunOfKind } from './lib/runs';
import { encryptSecret, decryptSecret } from './lib/secretBox';
import {
  exchangeFigmaCode,
  refreshFigmaToken,
  buildFigmaAuthorizeUrl,
  fetchFigmaIdentity,
  FIGMA_OAUTH_SCOPE,
  FigmaOAuthError,
  type FigmaTokenResponse,
} from './lib/figma';

// Refresh the access token this far before its stored expiry, so a token
// doesn't expire mid-run.
const REFRESH_SAFETY_MARGIN_MS = 5 * 60 * 1000;
const OAUTH_STATE_MAX_AGE_MS = 10 * 60 * 1000;

// AES-GCM secret for the token blobs. Prefer a dedicated key; fall back to the
// integration/BYO-key secrets so the feature works before a dedicated one is
// provisioned (both dev + prod already have AGENT_KEY_ENC_SECRET).
function encSecret(): string {
  const secret =
    process.env.FIGMA_TOKEN_ENC_SECRET ??
    process.env.INTEGRATION_ENC_SECRET ??
    process.env.AGENT_KEY_ENC_SECRET;
  if (!secret) {
    throwAppError('PRECONDITION', {
      hint: 'figma-enc-secret-missing',
      message:
        'None of FIGMA_TOKEN_ENC_SECRET / INTEGRATION_ENC_SECRET / AGENT_KEY_ENC_SECRET is configured — cannot store Figma tokens.',
    });
  }
  return secret;
}

function redirectUri(): string {
  const siteUrl = process.env.CONVEX_SITE_URL;
  if (!siteUrl) throwAppError('PRECONDITION', { hint: 'convex-site-url-missing' });
  return `${siteUrl}/api/figma/oauth-callback`;
}

function figmaClient(): { clientId: string; clientSecret: string } {
  const clientId = process.env.FIGMA_CLIENT_ID;
  const clientSecret = process.env.FIGMA_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throwAppError('PRECONDITION', {
      hint: 'figma-oauth-not-configured',
      message: 'This server has no Figma app set up. Connect Figma with a personal access token instead.',
    });
  }
  return { clientId, clientSecret };
}

// -----------------------------------------------------------------------------
// Access gate (lib/figmaAccess.ts: is a Figma app configured). `getFigmaAccess`
// is what the SPA hangs Figma UI visibility off; `_assertFigmaAccess` is the action-callable
// form, since actions have no `ctx.db`.
// -----------------------------------------------------------------------------

export const getFigmaAccess = query({
  args: {},
  returns: v.boolean(),
  handler: async (ctx) => figmaAccessAllowed(ctx),
});

// Which connect routes this server offers. `oauth` is false when no Figma app
// is configured; a personal access token always works.
export const getFigmaConnectOptions = query({
  args: {},
  returns: v.object({ oauth: v.boolean() }),
  handler: async () => ({ oauth: figmaConfigured() }),
});

export const _assertFigmaAccess = internalQuery({
  args: {},
  returns: v.id('users'),
  handler: async (ctx) => assertFigmaAccess(ctx),
});

// -----------------------------------------------------------------------------
// Kick off the connect flow. Returns the Figma authorize URL; the SPA navigates
// there, Figma redirects to /api/figma/oauth-callback which exchanges the code,
// persists the encrypted tokens, and redirects back to `redirectTo`.
// -----------------------------------------------------------------------------

export const startFigmaConnect = action({
  args: { redirectTo: v.string() },
  returns: v.string(),
  handler: async (ctx, { redirectTo }): Promise<string> => {
    const userId: Id<'users'> = await ctx.runQuery(internal.figma._assertFigmaAccess, {});
    const { clientId } = figmaClient();
    const stateBytes = new Uint8Array(32);
    crypto.getRandomValues(stateBytes);
    let bin = '';
    for (let i = 0; i < stateBytes.length; i++) bin += String.fromCharCode(stateBytes[i]);
    const state = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    await ctx.runMutation(internal.figma._createOAuthState, { userId, state, redirectTo });
    return buildFigmaAuthorizeUrl({ clientId, redirectUri: redirectUri(), state });
  },
});

export const _createOAuthState = internalMutation({
  args: { userId: v.id('users'), state: v.string(), redirectTo: v.string() },
  handler: async (ctx, args) => {
    await ctx.db.insert('figmaOAuthStates', {
      state: args.state,
      userId: args.userId,
      redirectTo: args.redirectTo,
      createdAt: Date.now(),
    });
  },
});

export const _consumeOAuthState = internalMutation({
  args: { state: v.string() },
  returns: v.union(v.null(), v.object({ userId: v.id('users'), redirectTo: v.string() })),
  handler: async (ctx, { state }) => {
    const row = await ctx.db
      .query('figmaOAuthStates')
      .withIndex('by_state', (q) => q.eq('state', state))
      .unique();
    if (!row) return null;
    await ctx.db.delete(row._id);
    if (Date.now() - row.createdAt > OAUTH_STATE_MAX_AGE_MS) return null;
    return { userId: row.userId, redirectTo: row.redirectTo };
  },
});

// Called by the OAuth callback HTTP route (an action, since it does the code
// exchange). Internal — only the callback route invokes it. Exchanges the code,
// fetches identity, and upserts the encrypted connection.
export const completeFigmaConnect = internalAction({
  args: { state: v.string(), code: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { state, code }): Promise<string | null> => {
    const consumed = await ctx.runMutation(internal.figma._consumeOAuthState, { state });
    if (!consumed) return null;
    const { clientId, clientSecret } = figmaClient();
    const tokens = await exchangeFigmaCode({ clientId, clientSecret, code, redirectUri: redirectUri() });
    const identity = await fetchFigmaIdentity(tokens.accessToken);
    const access = await encryptSecret(encSecret(), tokens.accessToken);
    const refresh = await encryptSecret(encSecret(), tokens.refreshToken ?? '');
    await ctx.runMutation(internal.figma._upsertConnection, {
      userId: consumed.userId,
      accessTokenCipher: access.ciphertext,
      accessTokenIv: access.iv,
      refreshTokenCipher: refresh.ciphertext,
      refreshTokenIv: refresh.iv,
      accessTokenExpiresAt: tokens.expiresAt,
      tokenKind: 'oauth',
      figmaUserId: identity.id,
      handle: identity.handle,
      email: identity.email,
      scope: FIGMA_OAUTH_SCOPE,
    });
    return consumed.redirectTo;
  },
});

export const _upsertConnection = internalMutation({
  args: {
    userId: v.id('users'),
    accessTokenCipher: v.string(),
    accessTokenIv: v.string(),
    refreshTokenCipher: v.optional(v.string()),
    refreshTokenIv: v.optional(v.string()),
    accessTokenExpiresAt: v.optional(v.number()),
    tokenKind: v.union(v.literal('oauth'), v.literal('pat')),
    figmaUserId: v.string(),
    handle: v.string(),
    email: v.optional(v.string()),
    scope: v.string(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const existing = await ctx.db
      .query('figmaConnections')
      .withIndex('by_user', (q) => q.eq('userId', args.userId))
      .unique();
    const fields = {
      accessTokenCipher: args.accessTokenCipher,
      accessTokenIv: args.accessTokenIv,
      refreshTokenCipher: args.refreshTokenCipher,
      refreshTokenIv: args.refreshTokenIv,
      accessTokenExpiresAt: args.accessTokenExpiresAt,
      tokenKind: args.tokenKind,
      figmaUserId: args.figmaUserId,
      handle: args.handle,
      email: args.email,
      scope: args.scope,
      updatedAt: now,
    };
    if (existing) {
      await ctx.db.patch(existing._id, fields);
      return;
    }
    await ctx.db.insert('figmaConnections', { userId: args.userId, createdAt: now, ...fields });
  },
});

// -----------------------------------------------------------------------------
// Connect with a personal access token. Works with or without a Figma app, so
// it is not behind the access gate: holding a token is what grants access on a
// server with no app. Verified with GET /v1/me, which needs the token's
// `current_user:read` scope.
// -----------------------------------------------------------------------------

export const connectFigmaWithToken = action({
  args: { token: v.string() },
  returns: v.object({ handle: v.string() }),
  handler: async (ctx, args): Promise<{ handle: string }> => {
    const { userId } = await ctx.runQuery(internal.users.requireAuthedUser, {});
    const token = args.token.trim();
    if (token.length < 8) {
      throwAppError('VALIDATION', {
        resource: 'figma-connection',
        hint: 'token-too-short',
        message: 'That token looks too short to be valid.',
      });
    }
    let identity;
    try {
      identity = await fetchFigmaIdentity(token, 'pat');
    } catch (e) {
      const status = e instanceof FigmaOAuthError ? e.status : 0;
      if (status === 401 || status === 403) {
        throwAppError('VALIDATION', {
          resource: 'figma-connection',
          hint: 'token-invalid',
          message:
            'Figma did not accept that token. Check it has not expired and has the current user, file content and file metadata read scopes.',
        });
      }
      return throwAppError('EXTERNAL_SERVICE', {
        resource: 'figma-connection',
        hint: 'figma-unavailable',
        message: 'Could not reach Figma. Try again in a minute.',
      });
    }
    const access = await encryptSecret(encSecret(), token);
    await ctx.runMutation(internal.figma._upsertConnection, {
      userId,
      accessTokenCipher: access.ciphertext,
      accessTokenIv: access.iv,
      tokenKind: 'pat',
      figmaUserId: identity.id,
      handle: identity.handle,
      email: identity.email,
      scope: 'pat',
    });
    return { handle: identity.handle };
  },
});

// -----------------------------------------------------------------------------
// UI: connection status + disconnect
// -----------------------------------------------------------------------------

export const getFigmaConnection = query({
  args: {},
  returns: v.union(
    v.null(),
    v.object({
      handle: v.string(),
      email: v.union(v.string(), v.null()),
      connectedAt: v.number(),
      kind: v.union(v.literal('oauth'), v.literal('pat')),
    }),
  ),
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return null;
    const row = await ctx.db
      .query('figmaConnections')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .unique();
    if (!row) return null;
    return {
      handle: row.handle,
      email: row.email ?? null,
      connectedAt: row.createdAt,
      kind: row.tokenKind ?? 'oauth',
    };
  },
});

// Deliberately not behind the access gate (lib/figmaAccess.ts), so revoking
// stays as easy as connecting. If an account is dropped from the allow-list
// while connected, gating this would strand its encrypted tokens in the table
// with no user-facing way to delete them. The mutation can only ever delete the
// caller's own row, so leaving it open costs nothing.
export const disconnectFigma = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const row = await ctx.db
      .query('figmaConnections')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .unique();
    if (row) await ctx.db.delete(row._id);
  },
});

// -----------------------------------------------------------------------------
// Worker handoff. After claiming a run the worker fetches the run-owner's Figma
// access token (refreshing it first if it's expiring). Plaintext travels only
// over the service-token channel. Mirrors integrations.getIntegrationTokenForRun.
// -----------------------------------------------------------------------------

export const _resolveConnectionForRun = internalQuery({
  args: { serviceToken: v.string(), runId: v.id('runs') },
  handler: async (ctx, { serviceToken, runId }) => {
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('journey:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:journey:run' });
    }
    const run = await getRunOfKind(ctx, runId, 'figmaImport');
    const userId: Id<'users'> | null = run?.userId ?? null;
    if (!userId) return null;
    const row = await ctx.db
      .query('figmaConnections')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .unique();
    if (!row) return null;
    return {
      connectionId: row._id,
      tokenKind: row.tokenKind ?? ('oauth' as const),
      accessTokenCipher: row.accessTokenCipher,
      accessTokenIv: row.accessTokenIv,
      refreshTokenCipher: row.refreshTokenCipher,
      refreshTokenIv: row.refreshTokenIv,
      accessTokenExpiresAt: row.accessTokenExpiresAt,
    };
  },
});

export const _storeRefreshedToken = internalMutation({
  args: {
    connectionId: v.id('figmaConnections'),
    accessTokenCipher: v.string(),
    accessTokenIv: v.string(),
    accessTokenExpiresAt: v.number(),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.connectionId, {
      accessTokenCipher: args.accessTokenCipher,
      accessTokenIv: args.accessTokenIv,
      accessTokenExpiresAt: args.accessTokenExpiresAt,
      updatedAt: Date.now(),
    });
  },
});

// `kind` tells the worker which header to send. A worker built before
// personal tokens ignores it and sends Bearer, which Figma refuses for a PAT,
// so a PAT connection needs a current worker.
export const getFigmaTokenForRun = action({
  args: { serviceToken: v.string(), runId: v.id('runs') },
  returns: v.object({
    token: v.union(v.string(), v.null()),
    kind: v.union(v.literal('oauth'), v.literal('pat')),
    requiresReconnect: v.boolean(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{ token: string | null; kind: 'oauth' | 'pat'; requiresReconnect: boolean }> => {
    const conn = await ctx.runQuery(internal.figma._resolveConnectionForRun, args);
    if (!conn) return { token: null, kind: 'oauth', requiresReconnect: true };
    const kind = conn.tokenKind;

    // A personal access token has nothing to refresh from.
    if (
      kind === 'pat' ||
      (conn.accessTokenExpiresAt != null &&
        conn.accessTokenExpiresAt - Date.now() > REFRESH_SAFETY_MARGIN_MS)
    ) {
      const token = await decryptSecret(encSecret(), {
        ciphertext: conn.accessTokenCipher,
        iv: conn.accessTokenIv,
      });
      return { token, kind, requiresReconnect: false };
    }

    // Expiring/expired — refresh via the stored refresh token.
    if (!conn.refreshTokenCipher || !conn.refreshTokenIv) {
      return { token: null, kind, requiresReconnect: true };
    }
    const refreshToken = await decryptSecret(encSecret(), {
      ciphertext: conn.refreshTokenCipher,
      iv: conn.refreshTokenIv,
    });
    if (!refreshToken) return { token: null, kind, requiresReconnect: true };
    const { clientId, clientSecret } = figmaClient();
    let refreshed: FigmaTokenResponse;
    try {
      refreshed = await refreshFigmaToken({ clientId, clientSecret, refreshToken });
    } catch {
      // Refresh token revoked/invalid — the user must reconnect.
      return { token: null, kind, requiresReconnect: true };
    }
    const enc = await encryptSecret(encSecret(), refreshed.accessToken);
    await ctx.runMutation(internal.figma._storeRefreshedToken, {
      connectionId: conn.connectionId,
      accessTokenCipher: enc.ciphertext,
      accessTokenIv: enc.iv,
      accessTokenExpiresAt: refreshed.expiresAt,
    });
    return { token: refreshed.accessToken, kind, requiresReconnect: false };
  },
});

// Cascade helper for account deletion (called from users.deleteAccount).
export const _deleteConnectionsForUser = internalMutation({
  args: { userId: v.id('users') },
  handler: async (ctx, { userId }) => {
    const conns = await ctx.db
      .query('figmaConnections')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .collect();
    for (const c of conns) await ctx.db.delete(c._id);
    const states = await ctx.db.query('figmaOAuthStates').collect();
    for (const s of states) if (s.userId === userId) await ctx.db.delete(s._id);
  },
});
