// Credentials for non-GitHub git hosts (issue #207): gitlab.com, self-hosted
// GitLab, Gitea, Bitbucket, any HTTPS remote.
//
// Deliberately modelled on `integrations.ts` rather than on `githubApp.ts`:
// the same `lib/secretBox` crypto, the same never-persist-an-unverified-token
// discipline, the same "only label/last4 reach the browser, plaintext travels
// to the worker exclusively over the service-token channel" split. What differs
// is cardinality: `integrationCredentials` is one row per (user, provider),
// while a user can hold credentials for several git hosts at once, so this
// gets its own table instead of widening that one's unique index.
//
// The GitHub App is not folded in here and shouldn't be. Nothing about it is
// held at rest: tokens are minted on demand from a private key, live ~1h, and
// are scoped per-repo per-permission. See `lib/gitCredential.ts`, which
// dispatches between the two.

import { v } from 'convex/values';
import { action, internalAction, internalMutation, internalQuery, mutation, query } from './_generated/server';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { auth } from './auth';
import { throwAppError } from './lib/appErrors';
import type { SecretBlob } from './lib/secretBox';
import { encryptConnectionSecret } from './lib/gitConnectionSecrets';
import {
  checkGitHostForSsrf,
  checkGitHostTokenTransport,
  gitHostBaseUrl,
  gitHostOptions,
  normalizeGitHost,
} from './lib/ssrfGuard';
import { githubApiUrl, githubHost, gitlabHost, gitlabUrl } from './lib/providerUrls';
import { parseRepoPath } from './lib/repoPath';
import { generateOAuthState } from './lib/oauthState';
import {
  parseGitlabTokenSelf,
  type CredentialScheme,
} from './lib/repoCredential';
import { fetchRefAdvertisement } from './lib/refAdvertisement';
import { findGithubTokenConnection, resolveConnectionAccessToken } from './lib/gitCredential';

type StoredAuthScheme = Extract<CredentialScheme, 'oauth2' | 'basic' | 'bearer'>;

const PROVIDER = v.union(v.literal('gitlab'), v.literal('generic'));
const AUTH_SCHEME = v.union(v.literal('oauth2'), v.literal('basic'), v.literal('bearer'));
const SCOPE_KIND = v.union(v.literal('host'), v.literal('repo'));

export type GitProvider = 'gitlab' | 'generic';

// Key separation is preferred, but fall back down the same chain
// `integrations.ts` uses so the feature works before a dedicated secret is
// provisioned. Every deployment already has AGENT_KEY_ENC_SECRET.
// -----------------------------------------------------------------------------
// Host + path validation. Runs at save time here and again at use time in
// `lib/gitCredential.ts`: a host that was public when it was saved can point
// somewhere private by the time a run clones it.
// -----------------------------------------------------------------------------

function requireSafeHost(rawHost: string): string {
  // A stored credential is a token, which an SSH address cannot carry, and
  // which goes over http only to a loopback or private address.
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

// -----------------------------------------------------------------------------
// Verification, and the line it draws.
//
// The host tells us what it is; the token tells us what it can do. Those
// used to be the same question: one 200 from `/api/v4/user` both proved the
// token worked and proved the host was a GitLab. GitLab's fine-grained personal
// access tokens (beta 18.10, GA 19.2) broke that, because `/user` needs
// `read_user` on the User boundary and a properly-minimal token (one project,
// `download_code`) doesn't have it. Inferring from that 403 that gitlab.com
// isn't a GitLab stored the connection as `generic`, which silently withdrew
// merge requests, issues and MR review while imports carried on working.
//
// The two questions are now answered separately:
//
//   What is the host: the user says, on the connect form.
//     `probeGitlabIdentity` may confirm it and may upgrade 'generic' →
//     'gitlab', but its failure is never fatal and it can never downgrade.
//   Does the token work: one probe for every host, the git smart-HTTP ref
//     discovery endpoint, authenticating exactly the way the clone will. It
//     needs only `download_code`, which is the floor for any useful token here.
//   What may the token do: `personal_access_tokens/self`, best-effort. See
//     `introspectGitlabToken`.
// -----------------------------------------------------------------------------

interface VerifiedCredential {
  provider: GitProvider;
  // The subset of CredentialScheme a stored connection can use.
  // 'x-access-token' is excluded: that is the GitHub App path, which stores
  // nothing.
  authScheme: StoredAuthScheme;
  label: string;
  externalUserId?: string;
  externalUsername?: string;
}

async function safeFetch(host: string, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    return throwAppError('EXTERNAL_SERVICE', {
      resource: 'git-connection',
      hint: 'host-unreachable',
      message: `Couldn't reach ${host}. Check the host is right and that the Statecraft server can reach it.`,
    });
  }
}

// For the two enrichment probes only. A network failure there means "don't
// know" rather than a reason to refuse a credential we have already proved
// works, so they cannot use `safeFetch`, which throws. That behaviour is right
// for verification and wrong here.
async function tryFetch(url: string, init: RequestInit): Promise<Response | null> {
  try {
    return await fetch(url, init);
  } catch {
    return null;
  }
}

/**
 * Who does this token belong to? Best-effort; nothing depends on the answer.
 *
 * `/api/v4/user` answers for legacy PATs (`PRIVATE-TOKEN`), OAuth access tokens
 * (`Bearer`), and any fine-grained token carrying `read_user`. It gives a nicer
 * connection label than the bare host, and confirms the host is a GitLab.
 *
 * It does not verify the credential: a fine-grained token scoped to one project
 * can clone perfectly while 403ing here. Null means there is no identity to
 * show, never that the token is bad.
 */
async function probeGitlabIdentity(
  host: string,
  token: string,
): Promise<{ label: string; externalUserId?: string; externalUsername?: string } | null> {
  const attempts: Array<Record<string, string>> = [
    { 'private-token': token },
    { authorization: `Bearer ${token}` },
  ];
  for (const headers of attempts) {
    const res = await tryFetch(`${gitHostBaseUrl(host)}/api/v4/user`, { headers });
    if (!res?.ok) continue;
    const json = (await res.json().catch(() => null)) as {
      id?: number;
      username?: string;
      name?: string;
    } | null;
    if (!json?.username) continue;
    return {
      label: json.username,
      externalUserId: json.id != null ? String(json.id) : undefined,
      externalUsername: json.username,
    };
  }
  return null;
}

/**
 * What is this token allowed to do?
 *
 * `GET /personal_access_tokens/self` reports `scopes[]` for a legacy token and
 * `granular_scopes[].permissions` for a fine-grained one (the latter added in
 * GitLab 19.2). We ask rather than assume: the previous code stored every PAT
 * as write-capable because "we can't introspect that portably", which is no
 * longer true, and which since fine-grained tokens exist would let a genuinely
 * read-only token sail through the write gate and 403 mid-run.
 *
 * Returning null is the normal case, not an error. Introspection is itself
 * permission-gated (`Personal Access Token: Read` on the User boundary), absent
 * before 19.2, and meaningless off GitLab. Callers must read null as "unknown"
 * and fall back, never as "this token has no permissions".
 */
async function introspectGitlabToken(
  host: string,
  token: string,
): Promise<{ scope: 'read' | 'write'; permissions: string[] } | null> {
  const attempts: Array<Record<string, string>> = [
    { 'private-token': token },
    { authorization: `Bearer ${token}` },
  ];
  for (const headers of attempts) {
    const res = await tryFetch(`${gitHostBaseUrl(host)}/api/v4/personal_access_tokens/self`, {
      headers: { ...headers, accept: 'application/json' },
    });
    if (!res?.ok) continue;
    const self = (await res.json().catch(() => null)) as { id?: number } | null;

    // `/self` answers "which token is this" but not "what may it do".
    // Measured on gitlab.com 2026-07-22: for a fine-grained token it returns
    // `scopes: ['granular'], granular: true` and omits `granular_scopes`
    // altogether, while `GET /personal_access_tokens/:id` returns the same row
    // with the permission list. Reading the grant off `/self` alone learns
    // nothing about permissions on the exact tokens this exists to serve. One
    // extra request, at connect only, and only when `/self` answered.
    let body: unknown = self;
    if (typeof self?.id === 'number') {
      const byId = await tryFetch(`${gitHostBaseUrl(host)}/api/v4/personal_access_tokens/${self.id}`, {
        headers: { ...headers, accept: 'application/json' },
      });
      if (byId?.ok) body = (await byId.json().catch(() => null)) ?? self;
    }

    const parsed = parseGitlabTokenSelf(body);
    if (parsed) return parsed;
  }
  return null;
}

// Any git host: the smart-HTTP ref-discovery endpoint every server implements.
// We send the same Basic credentials git would derive from the URL userinfo.
// `fetchRefAdvertisement` derives them via the shared `userinfoUserFor`, so the
// two cannot drift, which makes this a true dress rehearsal for the clone
// rather than a plausible-looking check.
//
// This is the only thing that verifies a credential, on every host including
// GitLab. On a fine-grained token it needs exactly `Code: Download`, which is
// the floor for any token that's any use to us at all.
//
// The request itself now lives in `lib/refAdvertisement.ts`, shared with the
// branch pickers (`gitRefs.listGitRefs`): same endpoint, same auth derivation,
// one copy. What stays here is the connect-time reaction to a network failure:
// unreachable has to throw and name the host, because this call decides whether
// to store a credential at all. A picker, asking the same question, just shows a
// shorter list.
async function probeGitSmartHttp(
  host: string,
  repoPath: string,
  scheme: StoredAuthScheme,
  username: string | undefined,
  token: string,
): Promise<boolean> {
  const res = await fetchRefAdvertisement({
    host,
    repoPath,
    credential: { accessToken: token, scheme, username },
  });
  if (!res.ok && res.error === 'unreachable') {
    return throwAppError('EXTERNAL_SERVICE', {
      resource: 'git-connection',
      hint: 'host-unreachable',
      message: `Couldn't reach ${host}. Check the host is right and that the Statecraft server can reach it.`,
    });
  }
  return res.ok;
}

async function verifyCredential(args: {
  host: string;
  token: string;
  provider: GitProvider;
  tokenUsername?: string;
  repoPath: string;
}): Promise<VerifiedCredential & { grantedScope: 'read' | 'write'; grantedPermissions?: string[] }> {
  // The scheme follows from the provider, and decides the clone URL's userinfo
  // user, so it has to be settled before the probe, which must authenticate
  // identically.
  const tokenUsername = args.tokenUsername?.trim() || undefined;
  const authScheme: StoredAuthScheme =
    args.provider === 'gitlab' ? 'oauth2' : tokenUsername ? 'basic' : 'bearer';

  const ok = await probeGitSmartHttp(
    args.host,
    args.repoPath,
    authScheme,
    tokenUsername,
    args.token,
  );
  if (!ok) {
    throwAppError('VALIDATION', {
      resource: 'git-connection',
      hint: 'token-invalid',
      message:
        `${args.host} rejected that credential for ${args.repoPath}. Check the token, the username if the host needs one, and that it grants read access to this repository` +
        (args.provider === 'gitlab'
          ? ' — on a fine-grained GitLab token that is the Code: Download permission, on the project or a group above it.'
          : '.'),
    });
  }

  // Everything below is enrichment. None of it can fail the connect.
  //
  // The identity probe runs on every host rather than only the ones the user
  // called GitLab, because it is the one direction detection may move in: a
  // host answering `/api/v4/user` with a GitLab user object is a GitLab, and
  // recording that unlocks merge requests. That covers a self-hosted instance at
  // `git.acme.com`, which the form defaults to "another git server" because of
  // its name. The reverse does not hold: a silent `/user` is the expected shape
  // of a well-scoped fine-grained token rather than evidence against the user's
  // own answer.
  const identity = await probeGitlabIdentity(args.host, args.token);
  const provider: GitProvider = identity ? 'gitlab' : args.provider;
  const introspected = provider === 'gitlab' ? await introspectGitlabToken(args.host, args.token) : null;

  return {
    provider,
    // Whatever the provider turns out to be, the scheme stays the one the probe
    // just succeeded with. It is what was proved to work; deriving it from an
    // upgraded provider afterwards would hand the clone a userinfo user nothing
    // ever tested.
    authScheme,
    label: identity?.label ?? args.host,
    externalUserId: identity?.externalUserId,
    externalUsername: identity?.externalUsername,
    // Unknown means 'write', which is what this stored before introspection
    // existed. An over-granted token still fails visibly at the API with
    // `forbidden_needs_write`, while a wrongly-inferred 'read' blocks a
    // working token at create time with nothing the user can do about it, so
    // defaulting to 'write' when unknown avoids the costlier failure.
    grantedScope: introspected?.scope ?? 'write',
    grantedPermissions: introspected?.permissions.length ? introspected.permissions : undefined,
  };
}

// -----------------------------------------------------------------------------
// User-facing: connect / disconnect / list
// -----------------------------------------------------------------------------

export const addPatConnection = action({
  args: {
    host: v.string(),
    token: v.string(),
    // What kind of host this is, per the user, not inferred from what the
    // token happens to be allowed to read. See the verification block above.
    provider: PROVIDER,
    // Only for hosts that want a real username in the credential (Bitbucket app
    // passwords, some Gitea configs). Omit and we use a token-as-password form.
    tokenUsername: v.optional(v.string()),
    // 'host' — the credential covers every repo on this host.
    // 'repo' — it covers exactly `repoPath` (a project/deploy token).
    scopeKind: SCOPE_KIND,
    // Required on every host, GitLab included. It is the repository the
    // credential is proven against; an unproven credential should not be
    // stored.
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

    const verified = await verifyCredential({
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

// Never returns ciphertext, iv, or the token. Same contract as
// `integrations.listConnections`.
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
    // A GitHub token is not a git host: it backs `repoSource.kind: 'github'`
    // and has its own query (`getGithubTokenConnection`). Every consumer of
    // this list offers its rows as `kind: 'git'` sources.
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
    // One credential per (user, host, repoPath): reconnecting replaces in
    // place so runs holding a `connectionId` keep resolving.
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
      // A successful reconnect clears the flag and any stale OAuth material.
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

// -----------------------------------------------------------------------------
// Resolution for a run. Session-authed callers use `_findForUser`; the worker
// never touches this module directly, it asks its run table's
// `getRepoCredentialForRun`, which goes through `lib/gitCredential.ts`.
// -----------------------------------------------------------------------------

export const _findForUser = internalQuery({
  args: {
    userId: v.id('users'),
    host: v.string(),
    repoPath: v.optional(v.string()),
    connectionId: v.optional(v.id('gitConnections')),
  },
  handler: async (ctx, args): Promise<Doc<'gitConnections'> | null> => {
    // An explicit id wins: a run pins the credential it was created with so
    // that adding or removing another connection mid-flight can't re-point it.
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
    // A credential scoped to exactly this repo is more specific than a
    // host-wide one, so prefer it.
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

// -----------------------------------------------------------------------------
// GitLab OAuth (issue #207 Phase 2). A "Connect GitLab" button matching the
// GitHub App's connect UX, plus project autocomplete.
//
// The scope problem, stated plainly: GitLab has no fine-grained OAuth
// scopes. The narrowest grant that can open a merge request or post an MR note
// is `api`, full read/write across everything the user can reach. There is no
// GitLab equivalent of a GitHub App's per-repo, per-permission, 1-hour token.
//
// The grant is two-tier, and the user chooses which they're giving:
//   read  → read_api + read_repository. Covers import, DS import, component
//           import, preview builds, and every plan destination. The default.
//   write → api. Only requested when the user explicitly wants merge requests,
//           as a separate re-authorization.
// `resolveRepoCredential` refuses a write against a 'read' connection, so the
// narrower grant fails loudly at run start instead of as a mid-run 403.
//
// The GitLab is `GITLAB_URL` (`providerUrls.gitlabUrl`), gitlab.com by default,
// so a team server can sign people in to a GitLab it hosts.
// -----------------------------------------------------------------------------

const GITLAB_READ_SCOPES = 'read_api read_repository';
const GITLAB_WRITE_SCOPES = 'api';
// Refresh this far before the real expiry, so a long-running clone can't have
// its token die underneath it. Mirrors githubApp's TOKEN_EXPIRY_SAFETY_MS.
const TOKEN_EXPIRY_SAFETY_MS = 5 * 60 * 1000;
const REFRESH_LEASE_MS = 30_000;

function gitlabOAuthConfig(): { clientId: string; clientSecret: string; siteUrl: string } {
  const clientId = process.env.GITLAB_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GITLAB_OAUTH_CLIENT_SECRET;
  const siteUrl = process.env.CONVEX_SITE_URL;
  if (!clientId || !clientSecret) {
    throwAppError('PRECONDITION', {
      resource: 'git-connection',
      hint: 'gitlab-oauth-not-configured',
      message:
        `GitLab sign-in isn't configured on this deployment. Connect ${gitlabHost()} with an access token instead.`,
    });
  }
  if (!siteUrl) {
    throwAppError('PRECONDITION', { hint: 'convex-site-url-missing' });
  }
  return { clientId, clientSecret, siteUrl };
}

// Which GitLab connect routes this server offers. `oauth` is false when no
// GitLab OAuth app is configured; an access token always works. `host` is the
// GitLab that sign-in covers, in the stored form, such as `gitlab.com`.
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
    // 'write' asks for `api` and is only ever requested from an explicit
    // "allow merge requests" affordance, never as part of first connect.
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
 * What GitLab actually granted, as a scope list.
 *
 * The token response carries `scope`, and in practice always does: Doorkeeper
 * includes it for every grant type. But GitLab's own documented example for the
 * authorization-code exchange omits the field, and the cost of trusting it
 * blindly is asymmetric: an absent `scope` reads as "no api scope", we store
 * `read`, and the user is then stuck in a loop where re-authorizing for write
 * keeps landing them back on a read connection with nothing explaining why.
 *
 * `/oauth/token/info` is documented to return the granted scopes as an array,
 * so ask it rather than infer from silence. One extra request, once, at connect.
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
    // Fail closed: an unreadable scope means we store `read`, which under-
    // grants. The user sees "reconnect for merge requests", which is
    // recoverable, rather than a token that passes the write gate and 403s
    // mid-run.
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
      // OAuth grants have no fine-grained permissions to record: GitLab never
      // shipped them for OAuth, only for personal access tokens. Cleared rather
      // than left, so re-authorizing over a previous PAT connection can't leave
      // that PAT's permission list gating an OAuth token.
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

// -- Refresh: claim, then spend --------------------------------------------

/**
 * Decide what a caller needing a live access token should do, and, if it is to
 * refresh, hand it the lease.
 *
 * The lease has to be taken here. Reconciling after the network call is too
 * late: by then both callers have spent the same rotating refresh token and
 * GitLab has invalidated one of them.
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
    // Still comfortably valid, nobody needs to refresh.
    if (row.accessTokenExpiresAt == null || row.accessTokenExpiresAt > now + TOKEN_EXPIRY_SAFETY_MS) {
      return { action: 'use_existing' as const };
    }
    if (!row.refreshCiphertext || !row.refreshIv) {
      // Expired with nothing to refresh from (a PAT never has one, but a PAT
      // never sets an expiry either, so this is a broken OAuth row).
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

/**
 * A refresh that failed is terminal for the connection: the rotating token was
 * either already spent or revoked, and we cannot get another without the user.
 * Flagging it turns "every run against this host mysteriously fails" into one
 * Reconnect button.
 */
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
 * Spend a refresh token and store the rotated pair. Called only by a caller
 * holding the lease from `_claimRefresh`.
 *
 * Never throws to the caller: a failure here is a connection that needs
 * reconnecting, which is a UI state, not an exception.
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
 * Finish the OAuth dance: exchange the code, read the user's identity for a
 * label, and persist. Split out of the HTTP route because `httpAction` can't
 * hold the crypto + multi-step flow cleanly, and because the route should own
 * nothing but nonce-checking and redirects.
 *
 * The granted scope is read back from GitLab's response rather than from what
 * we asked for. If GitLab narrowed it, the stored value must reflect what we
 * actually hold, or the write gate would pass on a token that then 403s.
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
    // Unlike the PAT path, this identity probe is required, because both OAuth
    // tiers include `read_api`, which covers `/user`. A silent identity endpoint
    // here means the exchange returned something we cannot use rather than a
    // narrowly-scoped token.
    const identity = await probeGitlabIdentity(gitlabHost(), accessToken);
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
 * Project autocomplete for a connected GitLab account, on gitlab.com or a
 * GitLab the user's organisation hosts. With no `connectionId` it uses the
 * connection for `GITLAB_URL`.
 *
 * Feeds `src/components/github/RepoCombobox.tsx` unchanged. That component
 * takes no Convex queries and is already provider-neutral, so the only work was
 * shaping the response like `users.listInstallationRepos` does.
 *
 * Capped and paginated for the same reason the GitHub one is: an account with
 * thousands of projects would otherwise be a slow query returning a list nobody
 * scrolls. `membership=true` limits it to projects the user is actually on,
 * rather than every public project on the instance.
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
    // The connection's own host, so a self-hosted GitLab lists its projects.
    // Re-checked here because a host's DNS can change after it was saved.
    const host = connection.host;
    if (!checkGitHostForSsrf(host, { ...gitHostOptions(process.env), allowSsh: false }).ok) {
      return { connected: false, projects: [] };
    }
    const token = await resolveConnectionAccessToken(ctx, connection);
    if (!token) return { connected: false, projects: [] };

    const projects: Array<{ fullName: string; private: boolean; language: string | null }> = [];
    for (let page = 1; page <= GITLAB_PROJECT_PAGE_CAP; page++) {
      const u = new URL(`${gitHostBaseUrl(host)}/api/v4/projects`);
      u.searchParams.set('membership', 'true');
      u.searchParams.set('simple', 'true');
      u.searchParams.set('order_by', 'last_activity_at');
      u.searchParams.set('per_page', '100');
      u.searchParams.set('page', String(page));
      const res = await safeFetch(host, u.toString(), {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!res.ok) break;
      const rows = (await res.json().catch(() => null)) as Array<{
        path_with_namespace?: string;
        visibility?: string;
      }> | null;
      if (!rows?.length) break;
      for (const r of rows) {
        if (!r.path_with_namespace) continue;
        projects.push({
          fullName: r.path_with_namespace,
          // The combobox's only visual distinction. GitLab's `internal`
          // visibility is neither public nor private; grouping it with private
          // is the honest read, since it isn't world-readable.
          private: r.visibility !== 'public',
          language: null,
        });
      }
      if (rows.length < 100) break;
    }
    return { connected: true, projects };
  },
});

const GITLAB_PROJECT_PAGE_CAP = 5;

// -----------------------------------------------------------------------------
// GitHub personal access token.
//
// The GitHub App is the primary path for `repoSource.kind: 'github'`, but it
// needs an App registered for this server (GITHUB_APP_*). A solo user on their
// own machine has none, so they can paste a token instead. One per user, host
// github.com, host-scoped. `lib/gitCredential.ts` uses it only when no App
// installation covers the repo.
//
// Verified against `GET /user`, which answers for classic and fine-grained
// tokens alike and gives the login for the label. What the token may do cannot
// be read back for a fine-grained token, so it is stored as 'write' (unknown),
// the same rule as an un-introspectable GitLab token: a token that lacks a
// permission fails at the API with `forbidden_needs_write`.
// -----------------------------------------------------------------------------

function githubHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'statecraft',
  };
}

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
    const res = await safeFetch(githubHost(), `${githubApiUrl()}/user`, { headers: githubHeaders(token) });
    if (res.status === 401 || res.status === 403) {
      throwAppError('VALIDATION', {
        resource: 'git-connection',
        hint: 'token-invalid',
        message: 'GitHub did not accept that token. Check it has not expired, then paste it again.',
      });
    }
    if (!res.ok) {
      throwAppError('EXTERNAL_SERVICE', {
        resource: 'git-connection',
        hint: 'github-unavailable',
        message: `GitHub returned an error (HTTP ${res.status}). Try again in a minute.`,
      });
    }
    const json = (await res.json().catch(() => null)) as { id?: number; login?: string } | null;
    const login = json?.login;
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
        externalUserId: json?.id != null ? String(json.id) : undefined,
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
      // GitHub's documented form for a token over HTTPS: the login as the
      // username, the token as the password.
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
    const repos: Array<{ fullName: string; private: boolean; language: string | null }> = [];
    for (let page = 1; page <= GITHUB_REPO_PAGE_CAP; page++) {
      const u = new URL(`${githubApiUrl()}/user/repos`);
      u.searchParams.set('per_page', '100');
      u.searchParams.set('sort', 'pushed');
      u.searchParams.set('page', String(page));
      const res = await safeFetch(githubHost(), u.toString(), { headers: githubHeaders(token) });
      if (res.status === 401) {
        await ctx.runMutation(internal.gitConnections._markRequiresReconnect, { id: row._id });
        break;
      }
      if (!res.ok) break;
      const rows = (await res.json().catch(() => null)) as Array<{
        full_name?: string;
        private?: boolean;
        language?: string | null;
      }> | null;
      if (!rows?.length) break;
      for (const r of rows) {
        if (!r.full_name) continue;
        repos.push({ fullName: r.full_name, private: !!r.private, language: r.language ?? null });
      }
      if (rows.length < 100) break;
    }
    return repos;
  },
});

const GITHUB_REPO_PAGE_CAP = 5;
