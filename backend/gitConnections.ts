// Credentials for non-GitHub git hosts (gitlab.com, self-hosted GitLab, Gitea,
// Bitbucket, any HTTPS remote). Uses `lib/secretBox` encryption and never returns
// plaintext to the browser (only to the worker over service-token channels).
// Stored separately from `integrationCredentials` because a user can hold
// credentials for multiple hosts/repos. GitHub App tokens are minted on demand
// and dispatched via `lib/gitCredential.ts` instead.

import { v } from '../server/runtime/values';
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type ActionCtx,
} from './_generated/server';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { auth } from './auth';
import { throwAppError } from './lib/appErrors';
import type { SecretBlob } from './lib/secretBox';
import { encryptConnectionSecret } from './lib/gitConnectionSecrets';
import {
  checkGitHostForSsrf,
  checkGitHostTokenTransport,
  gitHostOptions,
  normalizeGitHost,
} from './lib/ssrfGuard';
import { githubApiUrl, githubHost, gitlabHost, gitlabUrl } from './lib/providerUrls';
import { parseRepoPath } from './lib/repoPath';
import { generateOAuthState } from './lib/oauthState';
import { probeGitlabIdentity, type StoredAuthScheme } from './lib/gitHostProbes';
import { findGithubTokenConnection, resolveConnectionAccessToken } from './lib/gitCredential';
import { runOnWorker, throwWorkerFailure } from './gitHostRequests';

const PROVIDER = v.union(v.literal('gitlab'), v.literal('generic'));
const AUTH_SCHEME = v.union(v.literal('oauth2'), v.literal('basic'), v.literal('bearer'));
const SCOPE_KIND = v.union(v.literal('host'), v.literal('repo'));

export type GitProvider = 'gitlab' | 'generic';

// Host and path validation (re-checked at use time in `lib/gitCredential.ts` in case DNS changes).

function requireSafeHost(rawHost: string): string {
  // Reject SSH (cannot carry tokens) and public HTTP IPs; private HTTP hostnames
  // are verified on the worker after DNS resolution.
  const ssrf = checkGitHostForSsrf(rawHost, { ...gitHostOptions(process.env), allowSsh: false });
  const check = ssrf.ok ? checkGitHostTokenTransport(rawHost) : ssrf;
  if (!check.ok) {
    throwAppError('VALIDATION', {
      resource: 'git-connection',
      hint: `host-${check.reason}`,
      message: check.message ?? 'That host cannot be used.',
    });
  }
  const host = normalizeGitHost(rawHost);
  if (!host) {
    throwAppError('VALIDATION', {
      resource: 'git-connection',
      hint: 'host-not-a-url',
      message: 'Enter just the host — for example gitlab.com or git.acme.com.',
    });
  }
  return host;
}

function requireRepoPath(raw: string, field: string): string {
  const parsed = parseRepoPath(raw);
  if (!parsed) {
    throwAppError('VALIDATION', {
      resource: 'git-connection',
      hint: 'bad-repo-path',
      message: `${field} must look like group/project (nested groups are fine, e.g. group/subgroup/project).`,
    });
  }
  return parsed.path;
}

// Verification splits host identity, token validity, and permissions into three checks
// (all executed on the worker via `lib/gitHostProbes.checkGitCredential`):
// - Host type: chosen by the user; `probeGitlabIdentity` may upgrade `generic` → `gitlab`
//   but never downgrades (fine-grained GitLab PATs with only `download_code` lack `/user`).
// - Token validity: git smart-HTTP ref discovery using the same auth scheme as `git clone`.
// - Permissions: best-effort `personal_access_tokens/self` introspection (`introspectGitlabToken`).

interface VerifiedCredential {
  provider: GitProvider;
  // Stored schemes only ('x-access-token' is used by GitHub App and never stored).
  authScheme: StoredAuthScheme;
  label: string;
  externalUserId?: string;
  externalUsername?: string;
}

async function verifyCredential(
  ctx: ActionCtx,
  args: {
    host: string;
    token: string;
    provider: GitProvider;
    tokenUsername?: string;
    repoPath: string;
  },
): Promise<VerifiedCredential & { grantedScope: 'read' | 'write'; grantedPermissions?: string[] }> {
  // Derive auth scheme from provider before probing so probe and clone match.
  const tokenUsername = args.tokenUsername?.trim() || undefined;
  const authScheme: StoredAuthScheme =
    args.provider === 'gitlab' ? 'oauth2' : tokenUsername ? 'basic' : 'bearer';

  const result = await runOnWorker(ctx, {
    kind: 'verify',
    target: args.host,
    repoPath: args.repoPath,
    scheme: authScheme,
    username: tokenUsername,
    provider: args.provider,
    token: args.token,
  });
  if (!result.ok) throwWorkerFailure(result, args.host);
  const check = result.kind === 'verify' ? result.check : null;
  if (check && !check.ok && check.error === 'unreachable') {
    throwWorkerFailure({ ok: false, reason: 'unreachable', message: '' }, args.host);
  }
  if (!check?.ok) {
    return throwAppError('VALIDATION', {
      resource: 'git-connection',
      hint: 'token-invalid',
      message:
        `${args.host} rejected that credential for ${args.repoPath}. Check the token, the username if the host needs one, and that it grants read access to this repository` +
        (args.provider === 'gitlab'
          ? ' — on a fine-grained GitLab token that is the Code: Download permission, on the project or a group above it.'
          : '.'),
    });
  }

  // Upgrade `generic` to `gitlab` if `/user` responded; never downgrade (fine-grained tokens may omit `/user`).
  const identity = check.identity;
  const provider: GitProvider = identity ? 'gitlab' : args.provider;
  const introspected = provider === 'gitlab' ? check.grant : null;

  return {
    provider,
    authScheme,
    label: identity?.label ?? args.host,
    externalUserId: identity?.externalUserId,
    externalUsername: identity?.externalUsername,
    // Default unknown scope to 'write' so working tokens aren't blocked; over-granted tokens fail at API time.
    grantedScope: introspected?.scope ?? 'write',
    grantedPermissions: introspected?.permissions.length ? introspected.permissions : undefined,
  };
}

// User-facing actions, mutations, and queries

export const addPatConnection = action({
  args: {
    host: v.string(),
    token: v.string(),
    provider: PROVIDER,
    // Optional username for hosts requiring basic auth (e.g. Bitbucket app passwords).
    tokenUsername: v.optional(v.string()),
    // 'host' covers all repos on the host; 'repo' covers only `repoPath`.
    scopeKind: SCOPE_KIND,
    // Repository used to verify the credential before storing.
    repoPath: v.string(),
    label: v.optional(v.string()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ id: Id<'gitConnections'>; provider: GitProvider; host: string; label: string }> => {
    const token = args.token.trim();
    if (token.length < 8) {
      throwAppError('VALIDATION', {
        resource: 'git-connection',
        hint: 'token-too-short',
        message: 'That token looks too short to be valid.',
      });
    }
    const { userId } = await ctx.runQuery(internal.users.requireAuthedUser, {});
    const host = requireSafeHost(args.host);
    const repoPath = requireRepoPath(args.repoPath, 'Repository');

    const verified = await verifyCredential(ctx, {
      host,
      token,
      provider: args.provider,
      tokenUsername: args.tokenUsername,
      repoPath,
    });
    const { ciphertext, iv } = await encryptConnectionSecret(token);
    const id: Id<'gitConnections'> = await ctx.runMutation(internal.gitConnections._upsert, {
      userId,
      provider: verified.provider,
      host,
      label: args.label?.trim() || verified.label,
      authScheme: verified.authScheme,
      tokenUsername: args.tokenUsername?.trim() || undefined,
      ciphertext,
      iv,
      last4: token.slice(-4),
      grantedScope: verified.grantedScope,
      grantedPermissions: verified.grantedPermissions,
      externalUserId: verified.externalUserId,
      externalUsername: verified.externalUsername,
      scopeKind: args.scopeKind,
      repoPath: args.scopeKind === 'repo' ? repoPath : undefined,
    });
    return { id, provider: verified.provider, host, label: args.label?.trim() || verified.label };
  },
});

export const deleteConnection = mutation({
  args: { id: v.id('gitConnections') },
  handler: async (ctx, { id }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const row = await ctx.db.get(id);
    if (!row) return;
    if (row.userId !== userId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'git-connection' });
    }
    await ctx.db.delete(id);
  },
});

// Never returns ciphertext, iv, or token.
export const listConnections = query({
  args: {},
  handler: async (
    ctx,
  ): Promise<
    Array<{
      id: Id<'gitConnections'>;
      provider: GitProvider;
      host: string;
      label: string;
      last4: string;
      scopeKind: 'host' | 'repo';
      repoPath?: string;
      grantedScope: 'read' | 'write';
      grantedPermissions?: string[];
      requiresReconnect: boolean;
      createdAt: number;
    }>
  > => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return [];
    const rows = await ctx.db
      .query('gitConnections')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .collect();
    // Exclude GitHub tokens (queried separately via `getGithubTokenConnection`).
    return rows.filter(isGitHostConnection).map((r) => ({
      id: r._id,
      provider: r.provider,
      host: r.host,
      label: r.label,
      last4: r.last4,
      scopeKind: r.scopeKind,
      repoPath: r.repoPath,
      grantedScope: r.grantedScope ?? 'write',
      grantedPermissions: r.grantedPermissions,
      requiresReconnect: r.requiresReconnect ?? false,
      createdAt: r.createdAt,
    }));
  },
});

function isGitHostConnection(
  r: Doc<'gitConnections'>,
): r is Doc<'gitConnections'> & { provider: GitProvider } {
  return r.provider !== 'github';
}

export const _upsert = internalMutation({
  args: {
    userId: v.id('users'),
    provider: PROVIDER,
    host: v.string(),
    label: v.string(),
    authScheme: AUTH_SCHEME,
    tokenUsername: v.optional(v.string()),
    ciphertext: v.string(),
    iv: v.string(),
    last4: v.string(),
    grantedScope: v.union(v.literal('read'), v.literal('write')),
    grantedPermissions: v.optional(v.array(v.string())),
    externalUserId: v.optional(v.string()),
    externalUsername: v.optional(v.string()),
    scopeKind: SCOPE_KIND,
    repoPath: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<Id<'gitConnections'>> => {
    const now = Date.now();
    // One credential per (user, host, repoPath) so reconnecting preserves `connectionId`.
    const existing = (
      await ctx.db
        .query('gitConnections')
        .withIndex('by_user_host', (q) => q.eq('userId', args.userId).eq('host', args.host))
        .collect()
    ).find((r) => r.provider !== 'github' && (r.repoPath ?? null) === (args.repoPath ?? null));
    const fields = {
      provider: args.provider,
      host: args.host,
      label: args.label,
      authScheme: args.authScheme,
      tokenUsername: args.tokenUsername,
      ciphertext: args.ciphertext,
      iv: args.iv,
      last4: args.last4,
      grantedScope: args.grantedScope,
      grantedPermissions: args.grantedPermissions,
      externalUserId: args.externalUserId,
      externalUsername: args.externalUsername,
      scopeKind: args.scopeKind,
      repoPath: args.repoPath,
      requiresReconnect: false,
      refreshCiphertext: undefined,
      refreshIv: undefined,
      accessTokenExpiresAt: undefined,
      updatedAt: now,
    };
    if (existing) {
      await ctx.db.patch(existing._id, fields);
      return existing._id;
    }
    return await ctx.db.insert('gitConnections', {
      userId: args.userId,
      ...fields,
      createdAt: now,
    });
  },
});

export const _markRequiresReconnect = internalMutation({
  args: { id: v.id('gitConnections') },
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (!row || row.requiresReconnect) return;
    await ctx.db.patch(id, { requiresReconnect: true, updatedAt: Date.now() });
  },
});

// Credential lookup (workers resolve via `lib/gitCredential.ts`)

export const _findForUser = internalQuery({
  args: {
    userId: v.id('users'),
    host: v.string(),
    repoPath: v.optional(v.string()),
    connectionId: v.optional(v.id('gitConnections')),
  },
  handler: async (ctx, args): Promise<Doc<'gitConnections'> | null> => {
    // Explicit connectionId takes precedence so mid-flight changes don't retarget a run.
    if (args.connectionId) {
      const pinned = await ctx.db.get(args.connectionId);
      if (pinned && pinned.userId === args.userId && isGitHostConnection(pinned)) return pinned;
      return null;
    }
    const rows = (
      await ctx.db
        .query('gitConnections')
        .withIndex('by_user_host', (q) => q.eq('userId', args.userId).eq('host', args.host))
        .collect()
    ).filter(isGitHostConnection);
    if (rows.length === 0) return null;
    // Prefer an exact repo-scoped connection over a host-wide one.
    const exact = args.repoPath
      ? rows.find((r) => r.scopeKind === 'repo' && r.repoPath === args.repoPath)
      : undefined;
    return exact ?? rows.find((r) => r.scopeKind === 'host') ?? null;
  },
});

export const _decryptForConnection = internalQuery({
  args: { id: v.id('gitConnections') },
  handler: async (ctx, { id }): Promise<SecretBlob | null> => {
    const row = await ctx.db.get(id);
    if (!row) return null;
    return { ciphertext: row.ciphertext, iv: row.iv };
  },
});

// GitLab OAuth (`GITLAB_URL`, defaulting to gitlab.com). Because GitLab has no
// fine-grained OAuth scopes, grants are two-tier:
//   read  → `read_api read_repository` (default; covers imports, previews, plans)
//   write → `api` (explicit opt-in for merge requests / MR notes)
// `resolveRepoCredential` rejects writes against `read` connections at run start.

const GITLAB_READ_SCOPES = 'read_api read_repository';
const GITLAB_WRITE_SCOPES = 'api';
// Refresh 5 minutes before expiry to avoid mid-clone expiration.
const TOKEN_EXPIRY_SAFETY_MS = 5 * 60 * 1000;
const REFRESH_LEASE_MS = 30_000;

function gitlabOAuthConfig(): { clientId: string; clientSecret: string; siteUrl: string } {
  const clientId = process.env.GITLAB_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GITLAB_OAUTH_CLIENT_SECRET;
  const siteUrl = process.env.BACKEND_SITE_URL;
  if (!clientId || !clientSecret) {
    throwAppError('PRECONDITION', {
      resource: 'git-connection',
      hint: 'gitlab-oauth-not-configured',
      message:
        `GitLab sign-in isn't configured on this deployment. Connect ${gitlabHost()} with an access token instead.`,
    });
  }
  if (!siteUrl) {
    throwAppError('PRECONDITION', { hint: 'backend-site-url-missing' });
  }
  return { clientId, clientSecret, siteUrl };
}

// Whether GitLab OAuth is configured on this deployment and its target host.
export const getGitlabConnectOptions = query({
  args: {},
  returns: v.object({ oauth: v.boolean(), host: v.string() }),
  handler: async () => ({
    oauth: Boolean(process.env.GITLAB_OAUTH_CLIENT_ID && process.env.GITLAB_OAUTH_CLIENT_SECRET),
    host: gitlabHost(),
  }),
});

/** The redirect_uri must be byte-identical on authorize and token exchange. */
export function gitlabRedirectUri(siteUrl: string): string {
  return `${siteUrl}/api/gitlab/oauth-callback`;
}

export const startGitlabConnect = action({
  args: {
    redirectTo: v.string(),
    // 'write' requests `api` scope (opt-in for merge requests).
    scope: v.optional(v.union(v.literal('read'), v.literal('write'))),
  },
  returns: v.string(),
  handler: async (ctx, { redirectTo, scope }): Promise<string> => {
    const { userId } = await ctx.runQuery(internal.users.requireAuthedUser, {});
    const { clientId, siteUrl } = gitlabOAuthConfig();
    const state = generateOAuthState();
    await ctx.runMutation(internal.oauthStates._create, {
      userId,
      state,
      redirectTo,
      provider: 'gitlab',
    });
    const u = new URL(`${gitlabUrl()}/oauth/authorize`);
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('redirect_uri', gitlabRedirectUri(siteUrl));
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('state', state);
    u.searchParams.set('scope', scope === 'write' ? GITLAB_WRITE_SCOPES : GITLAB_READ_SCOPES);
    return u.toString();
  },
});

/**
 * Return the scopes GitLab actually granted. Falls back to `/oauth/token/info`
 * if the token response omits `scope`, avoiding silently downgrading a write
 * grant to `read`.
 */
async function resolveGrantedScopes(
  accessToken: string,
  fromTokenResponse: string | undefined,
): Promise<string[]> {
  const declared = (fromTokenResponse ?? '').split(/\s+/).filter(Boolean);
  if (declared.length > 0) return declared;
  try {
    const res = await fetch(`${gitlabUrl()}/oauth/token/info`, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { scope?: string[] | string } | null;
    const scope = json?.scope;
    if (Array.isArray(scope)) return scope.filter((s): s is string => typeof s === 'string');
    if (typeof scope === 'string') return scope.split(/\s+/).filter(Boolean);
    return [];
  } catch {
    // Fail closed to `read` if scope introspection fails.
    return [];
  }
}

interface GitlabTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

/** Exchange an authorization code, or spend a refresh token. */
export async function gitlabTokenRequest(
  body: Record<string, string>,
): Promise<GitlabTokenResponse> {
  const res = await fetch(`${gitlabUrl()}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as GitlabTokenResponse | null;
  if (!res.ok || !json?.access_token) {
    const detail = json?.error_description ?? json?.error ?? `HTTP ${res.status}`;
    throwAppError('EXTERNAL_SERVICE', {
      resource: 'git-connection',
      hint: 'gitlab-token-request-failed',
      message: `GitLab rejected the sign-in: ${detail}`,
    });
  }
  return json;
}

/**
 * Persist a freshly-authorized GitLab connection. Called only from the callback
 * route, which has already consumed a provider-matched single-use nonce.
 */
export const _upsertOAuthConnection = internalMutation({
  args: {
    userId: v.id('users'),
    label: v.string(),
    externalUserId: v.optional(v.string()),
    externalUsername: v.optional(v.string()),
    ciphertext: v.string(),
    iv: v.string(),
    last4: v.string(),
    refreshCiphertext: v.optional(v.string()),
    refreshIv: v.optional(v.string()),
    accessTokenExpiresAt: v.optional(v.number()),
    grantedScope: v.union(v.literal('read'), v.literal('write')),
  },
  handler: async (ctx, args): Promise<Id<'gitConnections'>> => {
    const now = Date.now();
    const existing = (
      await ctx.db
        .query('gitConnections')
        .withIndex('by_user_host', (q) => q.eq('userId', args.userId).eq('host', gitlabHost()))
        .collect()
    ).find((r) => r.scopeKind === 'host');
    const fields = {
      provider: 'gitlab' as const,
      host: gitlabHost(),
      label: args.label,
      authScheme: 'oauth2' as const,
      tokenUsername: undefined,
      ciphertext: args.ciphertext,
      iv: args.iv,
      last4: args.last4,
      refreshCiphertext: args.refreshCiphertext,
      refreshIv: args.refreshIv,
      accessTokenExpiresAt: args.accessTokenExpiresAt,
      refreshLeaseUntil: undefined,
      grantedScope: args.grantedScope,
      // Clear PAT fine-grained permissions when overwriting with an OAuth grant.
      grantedPermissions: undefined,
      externalUserId: args.externalUserId,
      externalUsername: args.externalUsername,
      scopeKind: 'host' as const,
      repoPath: undefined,
      requiresReconnect: false,
      updatedAt: now,
    };
    if (existing) {
      await ctx.db.patch(existing._id, fields);
      return existing._id;
    }
    return await ctx.db.insert('gitConnections', {
      userId: args.userId,
      ...fields,
      createdAt: now,
    });
  },
});

// OAuth token refresh (lease-coordinated)

/**
 * Decide whether to reuse, wait, reconnect, or refresh an access token.
 * Acquires the refresh lease before the network call so concurrent callers
 * do not spend the same rotating refresh token.
 */
export const _claimRefresh = internalMutation({
  args: { id: v.id('gitConnections') },
  returns: v.union(
    v.object({ action: v.literal('use_existing') }),
    v.object({ action: v.literal('wait') }),
    v.object({ action: v.literal('reconnect') }),
    v.object({
      action: v.literal('refresh'),
      refreshCiphertext: v.string(),
      refreshIv: v.string(),
    }),
  ),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (!row) return { action: 'reconnect' as const };
    if (row.requiresReconnect) return { action: 'reconnect' as const };
    const now = Date.now();
    if (row.accessTokenExpiresAt == null || row.accessTokenExpiresAt > now + TOKEN_EXPIRY_SAFETY_MS) {
      return { action: 'use_existing' as const };
    }
    if (!row.refreshCiphertext || !row.refreshIv) {
      return { action: 'reconnect' as const };
    }
    if (row.refreshLeaseUntil != null && row.refreshLeaseUntil > now) {
      return { action: 'wait' as const };
    }
    await ctx.db.patch(id, { refreshLeaseUntil: now + REFRESH_LEASE_MS });
    return {
      action: 'refresh' as const,
      refreshCiphertext: row.refreshCiphertext,
      refreshIv: row.refreshIv,
    };
  },
});

export const _applyRefresh = internalMutation({
  args: {
    id: v.id('gitConnections'),
    ciphertext: v.string(),
    iv: v.string(),
    last4: v.string(),
    refreshCiphertext: v.optional(v.string()),
    refreshIv: v.optional(v.string()),
    accessTokenExpiresAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const { id, ...rest } = args;
    await ctx.db.patch(id, { ...rest, refreshLeaseUntil: undefined, updatedAt: Date.now() });
  },
});

/** Mark a connection as needing reconnect after a failed refresh. */
export const _failRefresh = internalMutation({
  args: { id: v.id('gitConnections') },
  handler: async (ctx, { id }) => {
    await ctx.db.patch(id, {
      requiresReconnect: true,
      refreshLeaseUntil: undefined,
      updatedAt: Date.now(),
    });
  },
});

/**
 * Spend a refresh token and store the rotated pair (caller must hold the
 * `_claimRefresh` lease). Returns `{ ok: false }` instead of throwing on failure.
 */
export const _refreshGitlabToken = internalAction({
  args: { id: v.id('gitConnections'), refreshToken: v.string() },
  returns: v.object({ ok: v.boolean() }),
  handler: async (ctx, { id, refreshToken }): Promise<{ ok: boolean }> => {
    const { clientId, clientSecret, siteUrl } = gitlabOAuthConfig();
    try {
      const token = await gitlabTokenRequest({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
        redirect_uri: gitlabRedirectUri(siteUrl),
      });
            const access = await encryptConnectionSecret(token.access_token!);
      const refresh = token.refresh_token
        ? await encryptConnectionSecret(token.refresh_token)
        : null;
      await ctx.runMutation(internal.gitConnections._applyRefresh, {
        id,
        ciphertext: access.ciphertext,
        iv: access.iv,
        last4: token.access_token!.slice(-4),
        refreshCiphertext: refresh?.ciphertext,
        refreshIv: refresh?.iv,
        accessTokenExpiresAt: token.expires_in
          ? Date.now() + token.expires_in * 1000
          : undefined,
      });
      return { ok: true };
    } catch {
      await ctx.runMutation(internal.gitConnections._failRefresh, { id });
      return { ok: false };
    }
  },
});

/**
 * Exchange a GitLab OAuth code, fetch user identity, and store the connection.
 * Stores the scope GitLab actually granted rather than the requested scope.
 */
export const _completeGitlabConnect = internalAction({
  args: { userId: v.id('users'), code: v.string() },
  handler: async (ctx, { userId, code }): Promise<{ id: Id<'gitConnections'> }> => {
    const { clientId, clientSecret, siteUrl } = gitlabOAuthConfig();
    const token = await gitlabTokenRequest({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: gitlabRedirectUri(siteUrl),
    });
    const accessToken = token.access_token!;
    // Both OAuth tiers include `read_api`, so `/user` must succeed here.
    const identity = await probeGitlabIdentity(gitlabHost(), accessToken, (url, init) => fetch(url, init));
    if (!identity) {
      throwAppError('EXTERNAL_SERVICE', {
        resource: 'git-connection',
        hint: 'gitlab-identity-unavailable',
        message: "GitLab accepted the sign-in but wouldn't identify the account.",
      });
    }
    const grantedScopes = await resolveGrantedScopes(accessToken, token.scope);
    const grantedScope = grantedScopes.includes('api') ? 'write' : 'read';

    const access = await encryptConnectionSecret(accessToken);
    const refresh = token.refresh_token
      ? await encryptConnectionSecret(token.refresh_token)
      : null;
    const id: Id<'gitConnections'> = await ctx.runMutation(
      internal.gitConnections._upsertOAuthConnection,
      {
        userId,
        label: identity.label,
        externalUserId: identity.externalUserId,
        externalUsername: identity.externalUsername,
        ciphertext: access.ciphertext,
        iv: access.iv,
        last4: accessToken.slice(-4),
        refreshCiphertext: refresh?.ciphertext,
        refreshIv: refresh?.iv,
        accessTokenExpiresAt: token.expires_in ? Date.now() + token.expires_in * 1000 : undefined,
        grantedScope,
      },
    );
    return { id };
  },
});

/**
 * Project autocomplete for a connected GitLab account (defaults to `GITLAB_URL`
 * if `connectionId` is omitted). Response shape matches `users.listInstallationRepos`
 * for `RepoCombobox`, capped and scoped to `membership=true`.
 */
export const listGitlabProjects = action({
  args: { connectionId: v.optional(v.id('gitConnections')) },
  handler: async (
    ctx,
    { connectionId },
  ): Promise<{
    connected: boolean;
    projects: Array<{ fullName: string; private: boolean; language: string | null }>;
  }> => {
    const { userId } = await ctx.runQuery(internal.users.requireAuthedUser, {});
    const connection: Doc<'gitConnections'> | null = await ctx.runQuery(
      internal.gitConnections._findForUser,
      { userId, host: gitlabHost(), connectionId },
    );
    if (!connection || connection.provider !== 'gitlab') {
      return { connected: false, projects: [] };
    }
    // Re-check SSRF in case the saved host's DNS changed.
    const host = connection.host;
    if (!checkGitHostForSsrf(host, { ...gitHostOptions(process.env), allowSsh: false }).ok) {
      return { connected: false, projects: [] };
    }
    const token = await resolveConnectionAccessToken(ctx, connection);
    if (!token) return { connected: false, projects: [] };
    const result = await runOnWorker(ctx, { kind: 'gitlabProjects', target: host, token });
    if (!result.ok) throwWorkerFailure(result, host);
    return { connected: true, projects: result.kind === 'gitlabProjects' ? result.projects : [] };
  },
});


// GitHub PAT fallback (one per user, host-scoped to github.com) for deployments
// without a registered GitHub App; `lib/gitCredential.ts` uses it only when no App
// installation covers the repo. Verified via `GET /user` and stored as `write`
// (fine-grained PAT permissions cannot be introspected; under-scoped tokens fail
// at the API with `forbidden_needs_write`).

export const addGithubTokenConnection = action({
  args: { token: v.string() },
  handler: async (ctx, args): Promise<{ id: Id<'gitConnections'>; label: string }> => {
    const token = args.token.trim();
    if (token.length < 8) {
      throwAppError('VALIDATION', {
        resource: 'git-connection',
        hint: 'token-too-short',
        message: 'That token looks too short to be valid.',
      });
    }
    const { userId } = await ctx.runQuery(internal.users.requireAuthedUser, {});
    const result = await runOnWorker(ctx, { kind: 'githubUser', target: githubApiUrl(), token });
    if (!result.ok) throwWorkerFailure(result, githubHost());
    const user = result.kind === 'githubUser' ? result.user : { status: 0 };
    if (user.status === 401 || user.status === 403) {
      throwAppError('VALIDATION', {
        resource: 'git-connection',
        hint: 'token-invalid',
        message: 'GitHub did not accept that token. Check it has not expired, then paste it again.',
      });
    }
    if (user.status < 200 || user.status >= 300) {
      throwAppError('EXTERNAL_SERVICE', {
        resource: 'git-connection',
        hint: 'github-unavailable',
        message: `GitHub returned an error (HTTP ${user.status}). Try again in a minute.`,
      });
    }
    const login = user.login;
    if (!login) {
      throwAppError('EXTERNAL_SERVICE', {
        resource: 'git-connection',
        hint: 'github-identity-unavailable',
        message: 'GitHub accepted the token but did not say which account it belongs to.',
      });
    }
    const { ciphertext, iv } = await encryptConnectionSecret(token);
    const id: Id<'gitConnections'> = await ctx.runMutation(
      internal.gitConnections._upsertGithubToken,
      {
        userId,
        label: login,
        externalUserId: user.id != null ? String(user.id) : undefined,
        externalUsername: login,
        ciphertext,
        iv,
        last4: token.slice(-4),
      },
    );
    return { id, label: login };
  },
});

export const _upsertGithubToken = internalMutation({
  args: {
    userId: v.id('users'),
    label: v.string(),
    externalUserId: v.optional(v.string()),
    externalUsername: v.string(),
    ciphertext: v.string(),
    iv: v.string(),
    last4: v.string(),
  },
  handler: async (ctx, args): Promise<Id<'gitConnections'>> => {
    const now = Date.now();
    const existing = (
      await ctx.db
        .query('gitConnections')
        .withIndex('by_user_host', (q) => q.eq('userId', args.userId).eq('host', githubHost()))
        .collect()
    ).find((r) => r.provider === 'github');
    const fields = {
      provider: 'github' as const,
      host: githubHost(),
      label: args.label,
      authScheme: 'basic' as const,
      tokenUsername: args.externalUsername,
      ciphertext: args.ciphertext,
      iv: args.iv,
      last4: args.last4,
      grantedScope: 'write' as const,
      grantedPermissions: undefined,
      externalUserId: args.externalUserId,
      externalUsername: args.externalUsername,
      scopeKind: 'host' as const,
      repoPath: undefined,
      requiresReconnect: false,
      refreshCiphertext: undefined,
      refreshIv: undefined,
      accessTokenExpiresAt: undefined,
      refreshLeaseUntil: undefined,
      updatedAt: now,
    };
    if (existing) {
      await ctx.db.patch(existing._id, fields);
      return existing._id;
    }
    return await ctx.db.insert('gitConnections', { userId: args.userId, ...fields, createdAt: now });
  },
});

/** The caller's GitHub token connection, if any. Never returns the token. */
export const getGithubTokenConnection = query({
  args: {},
  handler: async (
    ctx,
  ): Promise<{
    id: Id<'gitConnections'>;
    label: string;
    last4: string;
    requiresReconnect: boolean;
    createdAt: number;
  } | null> => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return null;
    const row = await findGithubTokenConnection(ctx, userId);
    if (!row) return null;
    return {
      id: row._id,
      label: row.label,
      last4: row.last4,
      requiresReconnect: row.requiresReconnect ?? false,
      createdAt: row.createdAt,
    };
  },
});

export const _findGithubTokenForUser = internalQuery({
  args: { userId: v.id('users') },
  handler: async (ctx, { userId }): Promise<Doc<'gitConnections'> | null> =>
    findGithubTokenConnection(ctx, userId),
});

/**
 * Repo autocomplete for a GitHub token, shaped like
 * `users.listInstallationRepos` so `RepoCombobox` takes it unchanged. A
 * fine-grained token lists only the repositories it was granted.
 */
export const listGithubTokenRepos = action({
  args: {},
  handler: async (
    ctx,
  ): Promise<Array<{ fullName: string; private: boolean; language: string | null }>> => {
    const { userId } = await ctx.runQuery(internal.users.requireAuthedUser, {});
    const row: Doc<'gitConnections'> | null = await ctx.runQuery(
      internal.gitConnections._findGithubTokenForUser,
      { userId },
    );
    if (!row || row.requiresReconnect) return [];
    const token = await resolveConnectionAccessToken(ctx, row);
    if (!token) return [];
    const result = await runOnWorker(ctx, { kind: 'githubRepos', target: githubApiUrl(), token });
    if (!result.ok || result.kind !== 'githubRepos') return [];
    if (result.listing.unauthorized) {
      await ctx.runMutation(internal.gitConnections._markRequiresReconnect, { id: row._id });
    }
    return result.listing.repos;
  },
});
