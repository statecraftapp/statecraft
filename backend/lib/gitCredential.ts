// Resolves a stored `repoSource` into a run credential.
//
//   kind 'github' -> short-lived App installation token (scoped to repo + permissions),
//     falling back to the user's GitHub PAT (`gitConnections`), then a server-wide
//     App installation for the owner (always single-repo scoped).
//   kind 'git'    -> decrypted `gitConnections` credential, checked against fine-grained
//     permissions when known or coarse `grantedScope` otherwise (read-only never writes).

import { internal } from '../_generated/api';
import type { ActionCtx, QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
export { toRepoRef } from './repoCredential';

import {
  gitlabPermissionsFor,
  hostOfRepoRef,
  missingGitlabPermissions,
  pathOfRepoRef,
  permissionsNeedWrite,
  type RepoCredential,
  type RepoRef,
} from './repoCredential';
import { parseOwnerRepo, parseRepoPath } from './repoPath';
import { checkGitHostForSsrf, checkGitHostTokenTransport, normalizeGitHost, gitHostOptions } from './ssrfGuard';
import { githubHost } from './providerUrls';
import { decryptConnectionToken } from './gitConnectionSecrets';
import { throwAppError } from './appErrors';

export interface ResolveOptions {
  /**
   * GitHub App permission map (e.g. `{ contents: 'read' }`); also drives the
   * `git` arm's read-vs-write check via `permissionsNeedWrite`.
   */
  permissions: Record<string, string>;
  /**
   * GitHub only: scope the minted token to just this repo. Outbound/component runs
   * set true; imports set false so repo-not-in-install surfaces as a clone 404
   * with an actionable install-App prompt.
   */
  scopeToRepo: boolean;
}

/**
 * Resolve a credential for a run. Returns `null` when unavailable; public repos
 * clone anonymously on import paths, while outbound paths treat null as fatal.
 */
export async function resolveRepoCredential(
  ctx: ActionCtx,
  userId: Id<'users'>,
  ref: RepoRef | null,
  opts: ResolveOptions,
): Promise<RepoCredential | null> {
  if (!ref) return null;
  if (ref.kind === 'folder' || ref.kind === 'local') return null;
  if (ref.kind === 'git') return resolveStoredCredential(ctx, userId, ref, opts);
  return resolveGithubCredential(ctx, userId, ref, opts);
}

// -- GitHub: own App -> own PAT -> server-shared App --------------------------
// Prefer the App (short-lived, repo/permission-scoped) over a PAT; fall back to
// another server user's installation for the same owner (always single-repo scoped).
// If all fail, return the App's error first since that is the primary configured path.

async function resolveGithubCredential(
  ctx: ActionCtx,
  userId: Id<'users'>,
  ref: RepoRef,
  opts: ResolveOptions,
): Promise<RepoCredential | null> {
  const app = await resolveGithubAppCredential(ctx, userId, ref, opts, 'own');
  if (app && !app.requiresReconnect) return app;
  if (!ref.repo || !parseOwnerRepo(ref.repo)) return app;
  const pat = await resolveGithubTokenCredential(ctx, userId, opts);
  if (pat && !pat.requiresReconnect) return pat;
  const shared = await resolveGithubAppCredential(ctx, userId, ref, opts, 'server');
  if (shared && !shared.requiresReconnect) return shared;
  return app ?? pat ?? shared;
}

async function resolveGithubTokenCredential(
  ctx: ActionCtx,
  userId: Id<'users'>,
  opts: ResolveOptions,
): Promise<RepoCredential | null> {
  const host = githubHost();
  const connection: Doc<'gitConnections'> | null = await ctx.runQuery(
    internal.gitConnections._findGithubTokenForUser,
    { userId },
  );
  if (!connection) return null;
  if (connection.requiresReconnect) {
    return { accessToken: null, host, scope: 'connection', requiresReconnect: true, reason: 'reconnect' };
  }
  if (permissionsNeedWrite(opts.permissions) && (connection.grantedScope ?? 'write') === 'read') {
    return { accessToken: null, host, scope: 'connection', requiresReconnect: true, reason: 'needs_write' };
  }
  const accessToken = await resolveConnectionAccessToken(ctx, connection);
  if (!accessToken) {
    return { accessToken: null, host, scope: 'connection', requiresReconnect: true, reason: 'reconnect' };
  }
  return {
    accessToken,
    scheme: connection.authScheme,
    username: connection.tokenUsername,
    host,
    scope: 'connection',
    requiresReconnect: false,
  };
}

/**
 * The user's GitHub personal access token connection, if any. Plain `ctx.db`
 * so the create-time gates (mutations) can call it.
 */
export async function findGithubTokenConnection(
  ctx: QueryCtx,
  userId: Id<'users'>,
): Promise<Doc<'gitConnections'> | null> {
  const rows = await ctx.db
    .query('gitConnections')
    .withIndex('by_user_host', (q) => q.eq('userId', userId).eq('host', githubHost()))
    .collect();
  return rows.find((r) => r.provider === 'github') ?? null;
}

/**
 * A working GitHub App installation on `accountLogin` that another account on
 * this server made, for a person who has none of their own. Null when the
 * person has no account here, or no such installation exists. Plain `ctx.db`
 * so the create-time gates (mutations) can call it.
 */
export async function findServerInstallationForOwner(
  ctx: QueryCtx,
  userId: Id<'users'>,
  accountLogin: string,
): Promise<Doc<'githubInstallations'> | null> {
  if (!(await ctx.db.get(userId))) return null;
  const owner = accountLogin.toLowerCase();
  const indexedRows = await ctx.db
    .query('githubInstallations')
    .withIndex('by_account_login_lower', (q) => q.eq('accountLoginLower', owner))
    .collect();
  const match = indexedRows.find((r) => r.userId !== userId && r.suspendedAt == null);
  if (match) return match;
  // Back-compat for rows written before `accountLoginLower` was populated:
  // only visits rows where `accountLoginLower` is unset.
  const legacyRows = await ctx.db
    .query('githubInstallations')
    .withIndex('by_account_login_lower', (q) => q.eq('accountLoginLower', undefined))
    .collect();
  return (
    legacyRows.find(
      (r) => r.userId !== userId && r.suspendedAt == null && r.accountLogin.toLowerCase() === owner,
    ) ?? null
  );
}

// -- GitHub App ---------------------------------------------------------------

/**
 * `own`: an installation the person made. `server`: one someone else on the
 * server made (see `findServerInstallationForOwner`), whose token is always
 * scoped to the one repository, whatever `opts.scopeToRepo` says.
 */
async function resolveGithubAppCredential(
  ctx: ActionCtx,
  userId: Id<'users'>,
  ref: RepoRef,
  opts: ResolveOptions,
  whose: 'own' | 'server',
): Promise<RepoCredential | null> {
  const host = githubHost();
  const repoSpec = ref.repo ?? null;
  if (!repoSpec) return null;
  const parsed = parseOwnerRepo(repoSpec);
  if (!parsed) return null;

  const install: Doc<'githubInstallations'> | null = await ctx.runQuery(
    whose === 'own'
      ? internal.journeyImports._findInstallationForOwner
      : internal.journeyImports._findServerInstallationForOwner,
    { userId, accountLogin: parsed.owner },
  );
  if (!install) return null;
  if (install.suspendedAt != null) {
    return { accessToken: null, host, scope: 'installation', requiresReconnect: true, reason: 'suspended' };
  }

  let repositoryIds: number[] | undefined;
  if (opts.scopeToRepo || whose === 'server') {
    const repoId: number | null = await ctx.runAction(internal.githubApp.resolveInstallationRepoId, {
      installationId: install.installationId,
      fullName: `${parsed.owner}/${parsed.repo}`,
    });
    if (repoId == null) {
      // Fail closed; never fall back to an install-wide token.
      return {
        accessToken: null,
        host,
        scope: 'installation',
        requiresReconnect: true,
        reason: 'repo_not_in_install',
      };
    }
    repositoryIds = [repoId];
  }

  const res = await ctx.runAction(internal.githubApp.getInstallationToken, {
    installationId: install.installationId,
    repositoryIds,
    permissions: opts.permissions,
  });
  if (!res.ok) {
    return { accessToken: null, host, scope: 'installation', requiresReconnect: true, reason: 'needs_write' };
  }
  return {
    accessToken: res.token,
    scheme: 'x-access-token',
    host,
    scope: 'installation',
    requiresReconnect: false,
  };
}

// -- Stored credential (gitConnections) ---------------------------------------

async function resolveStoredCredential(
  ctx: ActionCtx,
  userId: Id<'users'>,
  ref: RepoRef,
  opts: ResolveOptions,
): Promise<RepoCredential | null> {
  const host = hostOfRepoRef(ref);
  const repoPath = pathOfRepoRef(ref);
  if (!host || !repoPath) return null;

  // Use-time SSRF re-check (literal/known-name); the worker also checks the
  // resolved IP right before spawning `git` to defend against DNS rebinding.
  const guard = checkGitHostForSsrf(host, gitHostOptions(process.env));
  if (!guard.ok) {
    return { accessToken: null, host, scope: 'connection', requiresReconnect: true, reason: 'reconnect' };
  }
  // A token goes over http only to a loopback or private address.
  if (!checkGitHostTokenTransport(host).ok) {
    return { accessToken: null, host, scope: 'connection', requiresReconnect: true, reason: 'insecure_http' };
  }

  const connection: Doc<'gitConnections'> | null = await ctx.runQuery(
    internal.gitConnections._findForUser,
    {
      userId,
      host,
      repoPath,
      connectionId: (ref.connectionId as Id<'gitConnections'> | undefined) ?? undefined,
    },
  );
  // No credential is not an error: a public repo on any host clones anonymously.
  if (!connection) return null;

  if (connection.requiresReconnect) {
    return { accessToken: null, host, scope: 'connection', requiresReconnect: true, reason: 'reconnect' };
  }

  // Scope gate: check fine-grained GitLab permissions when introspected (catches
  // missing read perms like `download_code` before spawning git); otherwise fall
  // back to coarse `grantedScope` (OAuth, legacy PAT, non-GitLab). An absent
  // permission list means unknown, not empty.
  const granted = connection.grantedPermissions;
  if (granted && granted.length > 0) {
    const missing = missingGitlabPermissions(granted, gitlabPermissionsFor(opts.permissions));
    if (missing.length > 0) {
      return {
        accessToken: null,
        host,
        scope: 'connection',
        requiresReconnect: true,
        reason: 'needs_write',
        missingPermissions: missing,
      };
    }
  } else if (permissionsNeedWrite(opts.permissions) && (connection.grantedScope ?? 'write') === 'read') {
    return { accessToken: null, host, scope: 'connection', requiresReconnect: true, reason: 'needs_write' };
  }

  // Refresh eagerly at run start so long runs don't race a ~2h GitLab token expiry mid-clone.
  const accessToken = await resolveConnectionAccessToken(ctx, connection);
  if (!accessToken) {
    return { accessToken: null, host, scope: 'connection', requiresReconnect: true, reason: 'reconnect' };
  }
  return {
    accessToken,
    scheme: connection.authScheme,
    username: connection.tokenUsername,
    host,
    scope: 'connection',
    requiresReconnect: false,
  };
}

/**
 * Return a live plaintext access token for a connection, refreshing first if
 * needed (shared with session-authed pickers like `listGitlabProjects`).
 * Returns null if the connection needs reconnecting.
 */
export async function resolveConnectionAccessToken(
  ctx: ActionCtx,
  connection: Doc<'gitConnections'>,
): Promise<string | null> {
  // Every use of a stored token comes through here, so no token is sent over
  // http to a public address, whichever path asks for it.
  if (!checkGitHostTokenTransport(connection.host).ok) return null;
  const refreshed = await ensureLiveAccessToken(ctx, connection);
  if (!refreshed.ok) return null;
  const blob = await ctx.runQuery(internal.gitConnections._decryptForConnection, {
    id: connection._id,
  });
  if (!blob) return null;
  return decryptConnectionToken(blob);
}

/**
 * Ensure the connection's access token is live, refreshing if needed.
 * GitLab refresh tokens rotate on use, so concurrent runs must not spend the
 * same token: `_claimRefresh` acquires a short serializable lease so only the
 * claimant talks to GitLab while others wait and re-read.
 */
async function ensureLiveAccessToken(
  ctx: ActionCtx,
  connection: Doc<'gitConnections'>,
): Promise<{ ok: boolean }> {
  // A PAT has no expiry and nothing to refresh from.
  if (connection.provider !== 'gitlab' || !connection.refreshCiphertext) return { ok: true };

  for (let attempt = 0; attempt < REFRESH_WAIT_ATTEMPTS; attempt++) {
    const claim = await ctx.runMutation(internal.gitConnections._claimRefresh, {
      id: connection._id,
    });
    if (claim.action === 'use_existing') return { ok: true };
    if (claim.action === 'reconnect') return { ok: false };
    if (claim.action === 'wait') {
      await sleep(REFRESH_WAIT_MS);
      continue;
    }
    // We hold the lease. Spend the refresh token.
    try {
      const refreshToken = await decryptConnectionToken({
        ciphertext: claim.refreshCiphertext,
        iv: claim.refreshIv,
      });
      const token = await ctx.runAction(internal.gitConnections._refreshGitlabToken, {
        id: connection._id,
        refreshToken,
      });
      return { ok: token.ok };
    } catch {
      await ctx.runMutation(internal.gitConnections._failRefresh, { id: connection._id });
      return { ok: false };
    }
  }
  // The lease holder never landed within the window. Treat as unavailable
  // rather than spending the refresh token behind their back.
  return { ok: false };
}

const REFRESH_WAIT_ATTEMPTS = 6;
const REFRESH_WAIT_MS = 750;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Create-time validation for the `git` arm (SSRF host check, repo path parse,
 * and an active user connection). Returns the normalized source fields to persist.
 */
export async function assertGitRepoSource(
  ctx: QueryCtx,
  userId: Id<'users'>,
  source: { host?: string; repoPath?: string; connectionId?: Id<'gitConnections'> },
  resource: string,
): Promise<{
  host: string;
  repoPath: string;
  connectionId: Id<'gitConnections'>;
  gitProvider: 'gitlab' | 'generic';
}> {
  const checked = await checkGitRepoSource(ctx, userId, source, resource);
  if (!checked.connectionId) {
    return throwAppError('PRECONDITION', {
      resource,
      hint: 'git-not-connected',
      message: `You haven't connected ${checked.host} yet. Add a credential for it under Account → Integrations, then retry.`,
    });
  }
  return { ...checked, connectionId: checked.connectionId };
}

/**
 * Like {@link assertGitRepoSource}, but a missing credential is allowed: the
 * repository is then fetched without one, which works for a public one. A
 * credential that stopped working is still an error.
 */
export async function checkGitRepoSource(
  ctx: QueryCtx,
  userId: Id<'users'>,
  source: { host?: string; repoPath?: string; connectionId?: Id<'gitConnections'> },
  resource: string,
): Promise<{
  host: string;
  repoPath: string;
  connectionId?: Id<'gitConnections'>;
  gitProvider: 'gitlab' | 'generic';
}> {
  const host = source.host ? normalizeGitHost(source.host) : null;
  const guard = host ? checkGitHostForSsrf(host, gitHostOptions(process.env)) : { ok: false as const, message: undefined };
  if (!host || !guard.ok) {
    return throwAppError('VALIDATION', {
      resource,
      hint: 'bad-git-host',
      message: guard.message ?? 'Enter a valid git host, for example gitlab.com.',
    });
  }
  const parsed = source.repoPath ? parseRepoPath(source.repoPath) : null;
  if (!parsed) {
    return throwAppError('VALIDATION', {
      resource,
      hint: 'bad-repo-path',
      message:
        'The repository path must look like group/project. Nested groups are fine — group/subgroup/project.',
    });
  }
  const connection = await findGitConnection(ctx, userId, host, parsed.path, source.connectionId);
  if (!connection) {
    return { host, repoPath: parsed.path, gitProvider: 'generic' };
  }
  if (connection.requiresReconnect) {
    return throwAppError('PRECONDITION', {
      resource,
      hint: 'git-needs-reconnect',
      message: `Your ${host} credential stopped working. Reconnect it under Account → Integrations, then retry.`,
    });
  }
  return {
    host,
    repoPath: parsed.path,
    connectionId: connection._id,
    gitProvider: connection.provider === 'gitlab' ? 'gitlab' : 'generic',
  };
}

/**
 * The connection lookup, shared by the create-time gate above and the run-time
 * resolver below. Kept as a plain `ctx.db` read rather than the `internalQuery`
 * so a mutation can call it, since a mutation cannot `runQuery`.
 */
async function findGitConnection(
  ctx: QueryCtx,
  userId: Id<'users'>,
  host: string,
  repoPath: string,
  connectionId?: Id<'gitConnections'>,
): Promise<Doc<'gitConnections'> | null> {
  // A GitHub token backs `kind: 'github'` only; see `findGithubTokenConnection`.
  if (connectionId) {
    const pinned = await ctx.db.get(connectionId);
    return pinned && pinned.userId === userId && pinned.provider !== 'github' ? pinned : null;
  }
  const rows = (
    await ctx.db
      .query('gitConnections')
      .withIndex('by_user_host', (q) => q.eq('userId', userId).eq('host', host))
      .collect()
  ).filter((r) => r.provider !== 'github');
  const exact = rows.find((r) => r.scopeKind === 'repo' && r.repoPath === repoPath);
  return exact ?? rows.find((r) => r.scopeKind === 'host') ?? null;
}
