import { v } from '../server/runtime/values';
import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { auth } from './auth';
import { cascadeDeleteWorkspace } from './workspaces';
import { throwAppError } from './lib/appErrors';
import { serverOwnerId } from './lib/serverAdmin';
import { localSingleUserEnabled } from './localUser';
import { generateOAuthState } from './lib/oauthState';
import { githubWebUrl } from './lib/providerUrls';
import {
  listInstallationRepos as fetchInstallationReposFromGithub,
  type InstallationRepoEntry,
} from './lib/githubApp';

const NAME_MAX = 80;
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

// user.image stores either a Backend _storage id (uploaded avatar) or an
// external URL (OAuth-provided picture, e.g. from Google/GitHub). Storage
// ids need resolving at read time; URLs pass through.
export async function resolveImageUrl(
  ctx: QueryCtx,
  image: string | null | undefined,
): Promise<string | null> {
  if (!image) return null;
  if (image.startsWith('http://') || image.startsWith('https://')) return image;
  try {
    const url = await ctx.storage.getUrl(image as Id<'_storage'>);
    return url ?? null;
  } catch {
    return null;
  }
}

export const me = query({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return null;
    const user = await ctx.db.get(userId);
    if (!user) return null;
    const imageUrl = await resolveImageUrl(ctx, user.image);
    return {
      _id: user._id,
      name: user.name ?? null,
      email: user.email ?? null,
      image: user.image ?? null,
      imageUrl,
    };
  },
});

// The sign-in identities linked to the current user, read straight off the
// Backend-Auth `authAccounts` table (one row per provider). Read-only display
// for Account → Profile → "Connected accounts" (issue #235); connect/disconnect
// management is deferred. Providers configured in backend/auth.ts are
// 'github' / 'google' / 'password'.
export const myConnectedAccounts = query({
  args: {},
  handler: async (ctx): Promise<{ provider: string }[]> => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return [];
    const accounts = await ctx.db
      .query('authAccounts')
      .withIndex('userIdAndProvider', (q) => q.eq('userId', userId))
      .collect();
    const seen = new Set<string>();
    const out: { provider: string }[] = [];
    for (const acc of accounts) {
      if (seen.has(acc.provider)) continue;
      seen.add(acc.provider);
      out.push({ provider: acc.provider });
    }
    return out;
  },
});

export const updateProfile = mutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const trimmed = name.trim().slice(0, NAME_MAX);
    if (!trimmed) throwAppError('VALIDATION', { resource: 'user', hint: 'name-empty' });
    await ctx.db.patch(userId, { name: trimmed });
  },
});

export const generateAvatarUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    return ctx.storage.generateUploadUrl();
  },
});

export const setAvatar = mutation({
  args: { storageId: v.id('_storage') },
  handler: async (ctx, { storageId }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });

    const meta = await ctx.storage.getMetadata(storageId);
    if (!meta) throwAppError('NOT_FOUND', { resource: 'upload' });
    if (!meta.contentType?.startsWith('image/')) {
      await ctx.storage.delete(storageId);
      throwAppError('VALIDATION', { resource: 'avatar', hint: 'must-be-image' });
    }
    if (meta.size > AVATAR_MAX_BYTES) {
      await ctx.storage.delete(storageId);
      throwAppError('VALIDATION', { resource: 'avatar', hint: 'must-be-under-2mb' });
    }

    const user = await ctx.db.get(userId);
    const prior = user?.image;
    await ctx.db.patch(userId, { image: storageId });

    if (prior && !prior.startsWith('http://') && !prior.startsWith('https://')) {
      try {
        await ctx.storage.delete(prior as Id<'_storage'>);
      } catch {
        // Prior blob may already be gone; don't fail the update.
      }
    }
  },
});

export const removeAvatar = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const user = await ctx.db.get(userId);
    const prior = user?.image;
    if (!prior) return;
    await ctx.db.patch(userId, { image: undefined });
    if (!prior.startsWith('http://') && !prior.startsWith('https://')) {
      try {
        await ctx.storage.delete(prior as Id<'_storage'>);
      } catch {
        // Ignore — already deleted.
      }
    }
  },
});

async function ensurePrefsRow(ctx: MutationCtx, userId: Id<'users'>): Promise<string> {
  const existing = await ctx.db
    .query('emailPreferences')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .unique();
  if (existing) return existing.unsubscribeToken;
  const unsubscribeToken = crypto.randomUUID();
  await ctx.db.insert('emailPreferences', {
    userId,
    workspaceInvites: true,
    commentNotifications: true,
    runNotifications: true,
    unsubscribeToken,
  });
  return unsubscribeToken;
}

export const ensurePreferencesInternal = internalMutation({
  args: { userId: v.id('users') },
  handler: async (ctx, { userId }) => ensurePrefsRow(ctx, userId),
});

export const applyUnsubscribe = internalMutation({
  args: {
    token: v.string(),
    category: v.union(
      v.literal('invites'),
      v.literal('comments'),
      v.literal('runs'),
    ),
  },
  handler: async (ctx, { token, category }) => {
    const row = await ctx.db
      .query('emailPreferences')
      .withIndex('by_unsubscribe_token', (q) => q.eq('unsubscribeToken', token))
      .unique();
    if (!row) return false;
    // A lookup keyed by the category, so adding a fourth one is a single line
    // here rather than another arm on a chain that silently defaults.
    const column = {
      invites: 'workspaceInvites',
      comments: 'commentNotifications',
      runs: 'runNotifications',
    }[category];
    await ctx.db.patch(row._id, { [column]: false });
    return true;
  },
});

export const getNotificationPreferences = query({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return null;
    const prefs = await ctx.db
      .query('emailPreferences')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .unique();
    // Default-on so the UI can render without a prior write. `runNotifications`
    // is additionally optional on the row, so pre-existing rows also land here.
    return {
      workspaceInvites: prefs?.workspaceInvites ?? true,
      commentNotifications: prefs?.commentNotifications ?? true,
      runNotifications: prefs?.runNotifications ?? true,
    };
  },
});

/**
 * Workspaces this person owns alone that other people are in. Deleting the
 * account would delete each of them and everyone's work in it, so the
 * account cannot be deleted until someone else is made an owner.
 */
export async function sharedWorkspacesOwnedAlone(
  ctx: QueryCtx,
  userId: Id<'users'>,
): Promise<{ _id: Id<'workspaces'>; name: string }[]> {
  const memberships = await ctx.db
    .query('workspaceMembers')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();
  const found: { _id: Id<'workspaces'>; name: string }[] = [];
  for (const m of memberships) {
    if (m.role !== 'owner') continue;
    const members = await ctx.db
      .query('workspaceMembers')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', m.workspaceId))
      .collect();
    const otherOwner = members.some((o) => o.userId !== userId && o.role === 'owner');
    const others = members.some((o) => o.userId !== userId);
    if (!otherOwner && others) {
      const ws = await ctx.db.get(m.workspaceId);
      if (ws) found.push({ _id: ws._id, name: ws.name });
    }
  }
  return found;
}

/** For Profile: workspaces that stop the signed-in person deleting their account. */
export const mySharedWorkspacesOwnedAlone = query({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return [];
    return await sharedWorkspacesOwnedAlone(ctx, userId);
  },
});

/**
 * Deletes an account and everything that belongs only to it. A workspace the
 * person owns alone is deleted with them; in any other workspace they are just
 * removed. Used by Account > Profile (deleting your own account) and by a
 * server admin on the Server setup page.
 */
export async function deleteUserAndData(ctx: MutationCtx, user: Doc<'users'>): Promise<void> {
  const userId = user._id;
  // For each workspace the user belongs to: if they're the sole owner,
  // cascade-delete the whole workspace; otherwise just drop their
  // membership and leave the workspace intact for the remaining owners.
  const memberships = await ctx.db
    .query('workspaceMembers')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();

  for (const m of memberships) {
    if (m.role === 'owner') {
      const coOwner = await ctx.db
        .query('workspaceMembers')
        .withIndex('by_workspace', (q) => q.eq('workspaceId', m.workspaceId))
        .filter((q) =>
          q.and(
            q.eq(q.field('role'), 'owner'),
            q.neq(q.field('userId'), userId),
          ),
        )
        .first();
      if (!coOwner) {
        await cascadeDeleteWorkspace(ctx, m.workspaceId);
        // cascadeDeleteWorkspace already removed this membership row.
        continue;
      }
    }
    await ctx.db.delete(m._id);
  }

  // Workspace invites this user sent (both pending and accepted). The
  // invitedBy field is non-optional so we can't null it out — delete the
  // rows. Accepted invites carry no operational state beyond the audit
  // trail, so dropping them is acceptable.
  const sentInvites = await ctx.db
    .query('workspaceInvites')
    .withIndex('by_invited_by', (q) => q.eq('invitedBy', userId))
    .collect();
  for (const inv of sentInvites) {
    await ctx.db.delete(inv._id);
  }

  // Per-user tables — straightforward.
  const resetLinks = await ctx.db
    .query('passwordResetLinks')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();
  for (const r of resetLinks) await ctx.db.delete(r._id);
  const prefs = await ctx.db
    .query('emailPreferences')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();
  for (const p of prefs) await ctx.db.delete(p._id);
  const agentConnections = await ctx.db
    .query('codingAgentConnections')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();
  for (const c of agentConnections) await ctx.db.delete(c._id);

  const notifs = await ctx.db
    .query('notifications')
    .withIndex('by_user_created', (q) => q.eq('userId', userId))
    .collect();
  for (const n of notifs) await ctx.db.delete(n._id);

  // Ephemeral: attendance + presence rows the user left behind.
  const attendanceRows = await ctx.db
    .query('attendance')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();
  for (const row of attendanceRows) {
    await ctx.db.delete(row._id);
  }
  const presenceRows = await ctx.db
    .query('presence')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();
  for (const row of presenceRows) {
    await ctx.db.delete(row._id);
  }

  // GitHub App installations the user owns. Drop the cached short-lived
  // tokens for each installation alongside the install row itself — the
  // tokens table is keyed by installationId, not userId, so we have to
  // walk through the install rows to find the right token rows. Pending
  // manage-repos OAuth state rows are user-scoped, drop those too.
  const installs = await ctx.db
    .query('githubInstallations')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();
  for (const install of installs) {
    const tokens = await ctx.db
      .query('githubInstallationTokens')
      .withIndex('by_installation', (q) =>
        q.eq('installationId', install.installationId),
      )
      .collect();
    for (const t of tokens) await ctx.db.delete(t._id);
    await ctx.db.delete(install._id);
  }
  const oauthStates = await ctx.db
    .query('githubUserOAuthStates')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();
  for (const s of oauthStates) {
    await ctx.db.delete(s._id);
  }

  // Figma account connection + any pending Figma OAuth state rows.
  const figmaConns = await ctx.db
    .query('figmaConnections')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();
  for (const c of figmaConns) await ctx.db.delete(c._id);
  const figmaStates = await ctx.db
    .query('figmaOAuthStates')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();
  for (const s of figmaStates) {
    await ctx.db.delete(s._id);
  }

  // Auth cleanup: accounts + verification codes tied to them, sessions +
  // refresh tokens/verifiers tied to them. Leaving any behind would
  // either orphan credentials or, worse, leave a valid session for a
  // deleted user.
  const accounts = await ctx.db
    .query('authAccounts')
    .withIndex('userIdAndProvider', (q) => q.eq('userId', userId))
    .collect();
  for (const acc of accounts) {
    const codes = await ctx.db
      .query('authVerificationCodes')
      .withIndex('accountId', (q) => q.eq('accountId', acc._id))
      .collect();
    for (const c of codes) await ctx.db.delete(c._id);
    await ctx.db.delete(acc._id);
  }

  const sessions = await ctx.db
    .query('authSessions')
    .withIndex('userId', (q) => q.eq('userId', userId))
    .collect();
  for (const sess of sessions) {
    const refresh = await ctx.db
      .query('authRefreshTokens')
      .withIndex('sessionId', (q) => q.eq('sessionId', sess._id))
      .collect();
    for (const r of refresh) await ctx.db.delete(r._id);
    const verifiers = await ctx.db
      .query('authVerifiers')
      .withIndex('sessionId', (q) => q.eq('sessionId', sess._id))
      .collect();
    for (const vfr of verifiers) {
      await ctx.db.delete(vfr._id);
    }
    await ctx.db.delete(sess._id);
  }

  // Avatar blob — only if it's a storage id, not an external URL.
  const image = user.image;
  if (image && !image.startsWith('http://') && !image.startsWith('https://')) {
    try {
      await ctx.storage.delete(image as Id<'_storage'>);
    } catch {
      // Blob may already be gone; don't block deletion on it.
    }
  }

  await ctx.db.delete(userId);
}

export const deleteAccount = mutation({
  args: { confirmEmail: v.string() },
  handler: async (ctx, { confirmEmail }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const user = await ctx.db.get(userId);
    if (!user) throwAppError('NOT_FOUND', { resource: 'user' });

    // Typed-email confirmation — proof-of-intent, case-insensitive.
    const typed = confirmEmail.trim().toLowerCase();
    const actual = user.email?.trim().toLowerCase() ?? '';
    if (!actual || typed !== actual) {
      throwAppError('VALIDATION', { resource: 'account', hint: 'email-mismatch' });
    }

    const blocking = await sharedWorkspacesOwnedAlone(ctx, userId);
    if (blocking.length > 0) {
      throwAppError('CONFLICT', {
        hint: 'only-owner-shared',
        message: `You are the only owner of ${blocking.map((w) => w.name).join(', ')}. Make someone else an owner first.`,
      });
    }

    // The server owner cannot leave without handing over, or admin rights
    // would pass to whoever has the next oldest account.
    if (!localSingleUserEnabled() && userId === (await serverOwnerId(ctx))) {
      const others = await ctx.db.query('users').take(2);
      if (others.length > 1) {
        throwAppError('CONFLICT', {
          hint: 'server-owner',
          message:
            'You are the server owner. Hand over ownership to someone else on the Server setup page before you delete your account.',
        });
      }
    }

    await deleteUserAndData(ctx, user);
  },
});

export const updateNotificationPreferences = mutation({
  args: {
    workspaceInvites: v.optional(v.boolean()),
    commentNotifications: v.optional(v.boolean()),
    runNotifications: v.optional(v.boolean()),
  },
  handler: async (ctx, { workspaceInvites, commentNotifications, runNotifications }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    await ensurePrefsRow(ctx, userId);
    const existing = await ctx.db
      .query('emailPreferences')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .unique();
    if (!existing) return; // ensurePrefsRow just inserted, defensive.
    const patch: Partial<{
      workspaceInvites: boolean;
      commentNotifications: boolean;
      runNotifications: boolean;
    }> = {};
    if (workspaceInvites !== undefined) patch.workspaceInvites = workspaceInvites;
    if (commentNotifications !== undefined) patch.commentNotifications = commentNotifications;
    if (runNotifications !== undefined) patch.runNotifications = runNotifications;
    if (Object.keys(patch).length > 0) await ctx.db.patch(existing._id, patch);
  },
});

// -----------------------------------------------------------------------------
// GitHub App — installation-based repo access.
//
// The editor uses `listGithubInstallations` for the Account → GitHub access
// section and the top-of-picker chip row in import forms;
// `listInstallationRepos` resolves the dropdown for the selected
// installation. Sign-in OAuth is identity-only (see `backend/auth.ts`) — repo
// access lives entirely on the App-installation side.
//
// `githubInstallations` row exists for the user.
// -----------------------------------------------------------------------------

// Public meta about the deployed GitHub App so the frontend can build the
// "Install GitHub App" link without hardcoding the slug. Returns the slug
// configured for this deployment (dev vs prod each have their own app).
export const githubAppMeta = query({
  args: {},
  returns: v.object({ slug: v.union(v.string(), v.null()), webUrl: v.string() }),
  handler: async () => {
    // Without the app ID, private key and webhook secret, an install is never
    // recorded and no token can be minted. Offering "Install GitHub App" then
    // sends people through GitHub for nothing, so report no app at all.
    const slug = process.env.GITHUB_APP_SLUG?.trim();
    const complete =
      !!slug &&
      !!process.env.GITHUB_APP_ID?.trim() &&
      !!process.env.GITHUB_APP_PRIVATE_KEY?.trim() &&
      !!process.env.GITHUB_APP_WEBHOOK_SECRET?.trim();
    return { slug: complete ? slug : null, webUrl: githubWebUrl() };
  },
});

export const _getInstallationForUser = internalQuery({
  args: { userId: v.id('users'), installationId: v.number() },
  handler: async (ctx, { userId, installationId }) => {
    return await ctx.db
      .query('githubInstallations')
      .withIndex('by_user_installation', (q) =>
        q.eq('userId', userId).eq('installationId', installationId),
      )
      .unique();
  },
});

// One row per (userId, installationId). The editor uses this for the Account
// → GitHub access section and the account-chip row at the top of the import
// pickers.
export const listGithubInstallations = query({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return [];
    const rows = await ctx.db
      .query('githubInstallations')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .collect();
    return rows.map((row) => ({
      installationId: row.installationId,
      accountLogin: row.accountLogin,
      accountType: row.accountType,
      accountId: row.accountId,
      repositorySelection: row.repositorySelection,
      suspended: row.suspendedAt != null,
      repositoryCount: row.repositoriesCache?.length ?? null,
    }));
  },
});

// Stale-while-revalidate window for the per-installation repo cache. Webhooks
// invalidate the cache (set to undefined) so a recent add/remove triggers an
// immediate refresh; otherwise we treat cached data as good for 5 min.
const REPO_CACHE_TTL_MS = 5 * 60 * 1000;

export const listInstallationRepos = action({
  args: { installationId: v.number() },
  handler: async (ctx, { installationId }): Promise<InstallationRepoEntry[]> => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const install = await ctx.runQuery(internal.users._getInstallationForUser, {
      userId,
      installationId,
    });
    if (!install) {
      throwAppError('NOT_FOUND', {
        resource: 'installation',
        action: 'reconnect-github',
      });
    }
    if (install.suspendedAt != null) {
      throwAppError('PRECONDITION', {
        resource: 'installation',
        hint: 'suspended',
        action: 'reconnect-github',
      });
    }
    const cacheAge = Date.now() - (install.repositoriesCacheUpdatedAt ?? 0);
    if (install.repositoriesCache && cacheAge < REPO_CACHE_TTL_MS) {
      return install.repositoriesCache;
    }
    // Install-wide by necessity (the picker lists every repo), but read-only:
    // metadata:read is the mandatory baseline and all `/installation/repositories`
    // needs (issue #210 Finding 4).
    const tokenRes = await ctx.runAction(internal.githubApp.getInstallationToken, {
      installationId,
      permissions: { metadata: 'read' },
    });
    if (!tokenRes.ok) {
      throwAppError('PRECONDITION', {
        resource: 'installation',
        hint: 'scope',
        action: 'reconnect-github',
      });
    }
    const repos = await fetchInstallationReposFromGithub(tokenRes.token);
    await ctx.runMutation(internal.githubApp._setRepositoriesCache, {
      installationId,
      repos,
    });
    return repos;
  },
});

// Kicks off the user-to-server OAuth dance for the manage-repos UI. Returns
// the GitHub auth URL; the SPA navigates there, GitHub redirects to our
// `/api/github/oauth-callback`, which exchanges the code and redirects back
// to `redirectTo` with the token in the URL fragment.
//
// `redirectTo` must match the allowlist in `backend/http.ts:isAllowedEditorOrigin`.
export const startGithubManageRepos = action({
  args: { redirectTo: v.string() },
  returns: v.string(),
  handler: async (ctx, { redirectTo }): Promise<string> => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const clientId = process.env.GITHUB_APP_CLIENT_ID;
    if (!clientId) {
      throwAppError('PRECONDITION', { hint: 'github-app-client-id-not-configured' });
    }
    const siteUrl = process.env.BACKEND_SITE_URL;
    if (!siteUrl) {
      throwAppError('PRECONDITION', { hint: 'backend-site-url-missing' });
    }
    const state = generateOAuthState();
    await ctx.runMutation(internal.oauthStates._create, {
      userId,
      state,
      redirectTo,
      provider: 'github',
    });
    const u = new URL(`${githubWebUrl()}/login/oauth/authorize`);
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('redirect_uri', `${siteUrl}/api/github/oauth-callback`);
    u.searchParams.set('state', state);
    return u.toString();
  },
});

// For Node actions, which cannot read `auth` off `ctx.db` and must go through
// `ctx.runQuery`.
export const requireAuthedUser = internalQuery({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    return { userId };
  },
});
