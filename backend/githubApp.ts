// Stateful GitHub App operations: installation token caching, repo cache
// updates, and webhook handling. See `backend/lib/githubApp.ts` for network
// and crypto helpers.

import { v } from '../server/runtime/values';
import { internalAction, internalMutation, internalQuery } from './_generated/server';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx } from './_generated/server';
import {
  decryptToken,
  encryptToken,
  mintInstallationToken,
  listInstallationRepos,
  permissionsCacheKey,
  GithubTokenScopeError,
} from './lib/githubApp';

// Treat tokens as expired 60s early to avoid boundary races during long clones.
const TOKEN_EXPIRY_SAFETY_MS = 60_000;

// Keyed by (installationId, repoId, permissionsKey); `repoId` undefined = install-wide.
export const _getCachedInstallationToken = internalQuery({
  args: {
    installationId: v.number(),
    repoId: v.optional(v.number()),
    permissionsKey: v.string(),
  },
  handler: async (ctx, { installationId, repoId, permissionsKey }) => {
    return await ctx.db
      .query('githubInstallationTokens')
      .withIndex('by_installation_repo', (q) =>
        q
          .eq('installationId', installationId)
          .eq('repoId', repoId)
          .eq('permissionsKey', permissionsKey),
      )
      .order('desc')
      .first();
  },
});

export const _storeInstallationToken = internalMutation({
  args: {
    installationId: v.number(),
    repoId: v.optional(v.number()),
    permissionsKey: v.string(),
    accessTokenCipher: v.string(),
    expiresAt: v.number(),
    replaceId: v.optional(v.id('githubInstallationTokens')),
  },
  handler: async (ctx, args) => {
    if (args.replaceId) {
      const old = await ctx.db.get(args.replaceId);
      if (old) await ctx.db.delete(args.replaceId);
    }
    await ctx.db.insert('githubInstallationTokens', {
      installationId: args.installationId,
      repoId: args.repoId,
      permissionsKey: args.permissionsKey,
      accessTokenCipher: args.accessTokenCipher,
      expiresAt: args.expiresAt,
      createdAt: Date.now(),
    });
  },
});

// Returns a plaintext installation access token, minting and caching one if
// expired or absent. Pass `repositoryIds` and `permissions` for a scoped token,
// or omit both for an install-wide token. Returns `{ ok: false, reason: 'scope_insufficient' }`
// on 403/422 so callers can route to reconnect.
export const getInstallationToken = internalAction({
  args: {
    installationId: v.number(),
    repositoryIds: v.optional(v.array(v.number())),
    permissions: v.optional(v.record(v.string(), v.string())),
  },
  returns: v.union(
    v.object({ ok: v.literal(true), token: v.string() }),
    v.object({ ok: v.literal(false), reason: v.literal('scope_insufficient') }),
  ),
  handler: async (
    ctx,
    { installationId, repositoryIds, permissions },
  ): Promise<
    { ok: true; token: string } | { ok: false; reason: 'scope_insufficient' }
  > => {
    // Only single-repo tokens are cached per repo; multi-repo collapses to install-wide.
    const repoId =
      repositoryIds && repositoryIds.length === 1 ? repositoryIds[0] : undefined;
    const permissionsKey = permissionsCacheKey(permissions);

    const cached: Doc<'githubInstallationTokens'> | null = await ctx.runQuery(
      internal.githubApp._getCachedInstallationToken,
      { installationId, repoId, permissionsKey },
    );
    const now = Date.now();
    if (cached && cached.expiresAt > now + TOKEN_EXPIRY_SAFETY_MS) {
      return { ok: true, token: await decryptToken(cached.accessTokenCipher) };
    }
    let minted;
    try {
      minted = await mintInstallationToken(installationId, { repositoryIds, permissions });
    } catch (err) {
      if (err instanceof GithubTokenScopeError) {
        return { ok: false, reason: 'scope_insufficient' };
      }
      throw err;
    }
    const cipher = await encryptToken(minted.token);
    await ctx.runMutation(internal.githubApp._storeInstallationToken, {
      installationId,
      repoId,
      permissionsKey,
      accessTokenCipher: cipher,
      expiresAt: minted.expiresAt,
      replaceId: cached?._id,
    });
    return { ok: true, token: minted.token };
  },
});

// Resolve a repo's numeric GitHub id from the install cache (refreshing once on miss).
// Returns null if the repo is not in the installation; callers must fail closed.
export const _findRepoIdInCache = internalQuery({
  args: { installationId: v.number(), fullName: v.string() },
  returns: v.union(v.number(), v.null()),
  handler: async (ctx, { installationId, fullName }) => {
    const row = await ctx.db
      .query('githubInstallations')
      .withIndex('by_installation', (q) => q.eq('installationId', installationId))
      .first();
    const target = fullName.toLowerCase();
    const hit = row?.repositoriesCache?.find((r) => r.fullName.toLowerCase() === target);
    return hit ? hit.repoId : null;
  },
});

export const resolveInstallationRepoId = internalAction({
  args: { installationId: v.number(), fullName: v.string() },
  returns: v.union(v.number(), v.null()),
  handler: async (ctx, { installationId, fullName }): Promise<number | null> => {
    const cached: number | null = await ctx.runQuery(internal.githubApp._findRepoIdInCache, {
      installationId,
      fullName,
    });
    if (cached != null) return cached;
    // Refresh repo cache with a metadata:read token (mandatory App permission).
    const tokenRes = await ctx.runAction(internal.githubApp.getInstallationToken, {
      installationId,
      permissions: { metadata: 'read' },
    });
    if (!tokenRes.ok) return null;
    const repos = await listInstallationRepos(tokenRes.token);
    await ctx.runMutation(internal.githubApp._setRepositoriesCache, { installationId, repos });
    const target = fullName.toLowerCase();
    const hit = repos.find((r) => r.fullName.toLowerCase() === target);
    return hit ? hit.repoId : null;
  },
});

// Webhook handling (`installation` and `installation_repositories` events;
// signature is verified in `backend/http.ts` before invoking `applyWebhook`).

interface InstallationPayload {
  id: number;
  account?: { login?: string; id?: number; type?: string };
  repository_selection?: string;
}

interface WebhookEnvelope {
  action?: string;
  installation?: InstallationPayload;
  sender?: { id?: number; login?: string };
}

async function findUserByGithubId(
  ctx: MutationCtx,
  githubUserId: number,
): Promise<Id<'users'> | null> {
  const row = await ctx.db
    .query('authAccounts')
    .withIndex('providerAndAccountId', (q) =>
      q.eq('provider', 'github').eq('providerAccountId', String(githubUserId)),
    )
    .unique();
  return row?.userId ?? null;
}

async function applyInstallationEvent(ctx: MutationCtx, payload: WebhookEnvelope): Promise<void> {
  const install = payload.installation;
  if (!install || typeof install.id !== 'number') return;
  const action = payload.action;
  const installationId = install.id;
  const now = Date.now();

  if (action === 'created') {
    const senderId = payload.sender?.id;
    if (typeof senderId !== 'number') return;
    const userId = await findUserByGithubId(ctx, senderId);
    if (!userId) return;
    const accountLogin = install.account?.login;
    const accountId = install.account?.id;
    const accountType = install.account?.type === 'Organization' ? 'Organization' : 'User';
    if (!accountLogin || typeof accountId !== 'number') return;
    const repositorySelection = install.repository_selection === 'all' ? 'all' : 'selected';
    const existing = await ctx.db
      .query('githubInstallations')
      .withIndex('by_user_installation', (q) =>
        q.eq('userId', userId).eq('installationId', installationId),
      )
      .unique();
    const accountLoginLower = accountLogin.toLowerCase();
    if (existing) {
      await ctx.db.patch(existing._id, {
        accountLogin,
        accountLoginLower,
        accountType,
        accountId,
        repositorySelection,
        suspendedAt: undefined,
        repositoriesCache: undefined,
        repositoriesCacheUpdatedAt: undefined,
        updatedAt: now,
      });
    } else {
      await ctx.db.insert('githubInstallations', {
        userId,
        installationId,
        accountLogin,
        accountLoginLower,
        accountType,
        accountId,
        repositorySelection,
        createdAt: now,
        updatedAt: now,
      });
    }
    return;
  }

  if (action === 'deleted') {
    const rows = await ctx.db
      .query('githubInstallations')
      .withIndex('by_installation', (q) => q.eq('installationId', installationId))
      .collect();
    for (const row of rows) await ctx.db.delete(row._id);
    const tokens = await ctx.db
      .query('githubInstallationTokens')
      .withIndex('by_installation', (q) => q.eq('installationId', installationId))
      .collect();
    for (const t of tokens) await ctx.db.delete(t._id);
    return;
  }

  if (action === 'suspend' || action === 'unsuspend') {
    const rows = await ctx.db
      .query('githubInstallations')
      .withIndex('by_installation', (q) => q.eq('installationId', installationId))
      .collect();
    for (const row of rows) {
      await ctx.db.patch(row._id, {
        suspendedAt: action === 'suspend' ? now : undefined,
        updatedAt: now,
      });
    }
    return;
  }
}

async function applyInstallationReposEvent(
  ctx: MutationCtx,
  payload: WebhookEnvelope,
): Promise<void> {
  const installationId = payload.installation?.id;
  if (typeof installationId !== 'number') return;
  const rows = await ctx.db
    .query('githubInstallations')
    .withIndex('by_installation', (q) => q.eq('installationId', installationId))
    .collect();
  const now = Date.now();
  for (const row of rows) {
    await ctx.db.patch(row._id, {
      repositoriesCache: undefined,
      repositoriesCacheUpdatedAt: undefined,
      updatedAt: now,
    });
  }
}

export const applyWebhook = internalMutation({
  args: {
    event: v.string(),
    deliveryId: v.optional(v.string()),
    payload: v.any(),
  },
  handler: async (ctx, { event, payload }) => {
    const envelope = payload as WebhookEnvelope;
    if (event === 'installation') {
      await applyInstallationEvent(ctx, envelope);
    } else if (event === 'installation_repositories') {
      await applyInstallationReposEvent(ctx, envelope);
    }
  },
});

// Repositories-cache writes (called after force-refresh from GitHub)

export const _setRepositoriesCache = internalMutation({
  args: {
    installationId: v.number(),
    repos: v.array(
      v.object({
        repoId: v.number(),
        fullName: v.string(),
        private: v.boolean(),
        defaultBranch: v.string(),
        pushedAt: v.optional(v.string()),
        language: v.optional(v.string()),
      }),
    ),
  },
  handler: async (ctx, { installationId, repos }) => {
    const rows = await ctx.db
      .query('githubInstallations')
      .withIndex('by_installation', (q) => q.eq('installationId', installationId))
      .collect();
    const now = Date.now();
    for (const row of rows) {
      await ctx.db.patch(row._id, {
        repositoriesCache: repos,
        repositoriesCacheUpdatedAt: now,
        updatedAt: now,
      });
    }
  },
});

