// The one place that turns a stored `repoSource` into a usable credential
// (issue #207). Every run family's `getRepoCredentialForRun` action is a thin
// shell over this.
//
// Before this module there were seven near-identical `getGithubTokenForRun`
// actions; five already delegated their GitHub half to
// `outboundRun.resolveOutboundGithubToken`, three still rolled their own. This
// keeps that consolidation and adds the second arm.
//
// The dispatch is not symmetric. The two arms are different security models and
// the code keeps them apart rather than papering over the difference:
//
//   kind 'github' → mint a short-lived (~1h) App installation token from a
//     private key that never leaves Backend, optionally scoped to one repo and
//     one permission set. Nothing is stored.
//     If no installation covers the repo, fall back to the user's GitHub
//     personal access token (a `gitConnections` row with provider 'github'),
//     for servers with no GitHub App. The App always goes first.
//   kind 'git'    → decrypt a credential the user gave us and handed us
//     responsibility for. Long-lived, and how narrow depends on which kind:
//     a GitLab OAuth grant is as broad as `api`, because GitLab shipped no
//     fine-grained OAuth scopes and nothing narrower can open a merge request;
//     a fine-grained personal access token (GA 19.2) carries exactly the named
//     permissions the run will use, on one project. The gate below reads at
//     whichever resolution the connection can support: specific permissions when
//     we could introspect them, the coarse `grantedScope` otherwise. A
//     read-only consent is never spent on a write.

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
   * The GitHub App permission map — `{ contents: 'read' }`,
   * `{ issues: 'write', contents: 'read' }`, … Also drives the `git` arm's
   * read-vs-write decision via `permissionsNeedWrite`, so there is one input
   * rather than two that could disagree.
   */
  permissions: Record<string, string>;
  /**
   * GitHub only: mint a token scoped to just this repo (issue #210 Finding 4).
   *
   * The outbound and component families do. The import family deliberately does
   * not: an install-wide read token preserves the existing
   * "repo-not-in-install → clone 404 → install-the-App message" path, whereas
   * failing earlier here would replace an actionable error with a vaguer one.
   */
  scopeToRepo: boolean;
}

/**
 * Resolve a credential for a run.
 *
 * Returns `null` for "no credential is available for this source", which is not
 * an error. Public repos clone anonymously on every host, so the import
 * families treat null as "clone without auth" and only the outbound families
 * treat it as fatal. That asymmetry predates #207 and is preserved exactly.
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

// -- GitHub: App first, then a personal access token ---------------------------
//
// The App is preferred whenever it can serve the repo: its tokens are
// short-lived and scoped to one repo and one permission set, a PAT is neither.
// A PAT is used when the App has no installation on the owner, or its
// installation cannot serve this request (suspended, repo not selected,
// permission not granted). When both fail, the App's reason wins, since that
// is the path the user set up on purpose.
//
// When the person has no working credential of their own, an installation that
// someone else on the server made for the repo's owner serves them. On a team
// server the installer is often one admin, and everyone else signs in with a
// password. That token is always scoped to the one repository.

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
      // Fail closed. Never fall back to an install-wide token (issue #210).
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

  // Use-time re-guard. The save-time check in `gitConnections.addPatConnection`
  // is not sufficient on its own: DNS for a host that was public when it was
  // saved can be repointed at 10.x or the metadata IP afterwards. This catches
  // the literal and known-name cases; the worker catches the resolved-address
  // case immediately before it spawns `git`.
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

  // The scope gate, in two resolutions.
  //
  // Precise: a fine-grained GitLab token whose permissions we could read. We
  // check the exact names this operation will use, so the refusal can say which
  // permission is missing rather than "reconnect for write access". This catches
  // read operations too: a token with `create_merge_request` but no
  // `download_code` cannot be cloned with, and run start is a better place to
  // find that out than inside a `git` subprocess.
  //
  // Coarse: everything else. OAuth (GitLab never shipped fine-grained OAuth
  // scopes, so `api`-vs-`read_api` is all there is), a legacy PAT, a pre-19.2
  // instance, a non-GitLab host. An absent permission list means "unknown"
  // rather than "empty", so it must fall through here rather than refuse.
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

  // Renew eagerly, once, here at the start of the run, rather than lazily
  // mid-clone. A GitLab access token lives ~2h; an export that clones, reads,
  // generates and verifies can outlive one. Refreshing up front means a run
  // holds a single token for its whole life instead of racing an expiry
  // halfway through.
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
 * A live plaintext access token for a connection, refreshing first if needed.
 * Null means the connection cannot be used and needs reconnecting.
 *
 * Exported because the session-authed pickers (`listGitlabProjects`) need the
 * same renew-then-decrypt path a run does. A picker that skipped the refresh
 * would 401 on a two-hour-old tab.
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
 * Make sure the connection's stored access token is live, refreshing it if not.
 *
 * Concurrency is why this is not three lines. GitLab refresh tokens rotate on
 * use: spending one invalidates it. Two runs starting together against the same
 * connection would each spend the same token, GitLab would honour one and reject
 * the other, and the connection would be left dead with nothing pointing at why.
 *
 * The refresh is therefore claimed first (`_claimRefresh` takes a short lease
 * inside a mutation, which is serializable) and only the claimant talks to
 * GitLab. Everyone else waits for the claimant to land and re-reads. A worker
 * that dies mid-refresh unblocks the next caller when its lease expires rather
 * than wedging the connection forever.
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
 * Create-time validation for the `git` arm, the counterpart to
 * `outboundRun.assertGithubInstall`.
 *
 * Checks the three things that must be true before a run is worth queueing:
 * the host is safe to reach, the path parses (allowing nested groups), and the
 * user actually holds a credential for it. The last one is a real precondition.
 * On GitHub a public repo clones anonymously and a missing install only matters
 * for private repos, but a non-GitHub host is here because the user connected
 * it, so having no connection at all almost always means they picked the wrong
 * source.
 *
 * Returns the normalized `{ host, repoPath, connectionId, gitProvider }` to
 * store, so the caller cannot persist a differently-normalized copy of what was
 * just validated.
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
