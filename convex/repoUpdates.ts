// "Update from repo" on a team server.
//
// Someone presses the button on a design system's settings page, or runs
// `statecraft design-system update`. That records a request on the design
// system. The worker claims it and:
//
// 1. Clones the design system's repo into a folder it keeps, using the
//    requester's git credentials.
// 2. Runs `statecraft publish` there with a short-lived publish token.
// 3. Starts the repo's dev server and records it in `devServer`, so frames
//    load from it.
//
// Nothing updates on its own. The worker only acts on a request.

import { planHosting } from './lib/hostingPlan';
import { v } from '../server/runtime/values';
import { internal } from './_generated/api';
import { action, internalQuery, mutation, query } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import type { QueryCtx } from './_generated/server';
import { requireMembership } from './workspaces';
import { requireServiceToken, peekServiceToken, normalizeBearer } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { resolveRepoCredential, toRepoRef } from './lib/gitCredential';
import type { RepoCredential, RepoRef } from './lib/repoCredential';
import { DEV_SERVER_SHAPE, cleanDevServer, signedDevServerPath } from './lib/devServerAccess';
import { localModeHostingCleanup, queueRepoUpdate, repoUpdatesEnabled } from './lib/repoUpdate';
import { readDesignSystemBody } from './lib/designSystemBodies';

const SCOPE = 'journey:run';

const LOCAL_MODE_REFUSAL =
  'Local mode does not update design systems from a repository. Publish from the folder on this computer instead, for example with `statecraft publish`.';

/** Ask the worker to update the design system from its repo. */
export const requestRepoUpdate = mutation({
  args: { designSystemId: v.id('designSystems') },
  handler: async (ctx, { designSystemId }) => {
    const row = await ctx.db.get(designSystemId);
    if (!row) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const member = await requireMembership(ctx, row.workspaceId, 'editor');
    if (!repoUpdatesEnabled()) {
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'local-mode',
        message: LOCAL_MODE_REFUSAL,
      });
    }
    if (!row.repoSource || row.repoSource.kind === 'folder') {
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'no-repo-source',
        message: 'This design system is not connected to a GitHub or GitLab repository.',
      });
    }
    const current = row.repoUpdate;
    if (current && (current.status === 'queued' || current.status === 'running')) {
      return { status: current.status };
    }
    await queueRepoUpdate(ctx, designSystemId, member.userId);
    return { status: 'queued' as const };
  },
});

/** The latest update request, for the CLI to wait on. */
export const getRepoUpdate = query({
  args: { designSystemId: v.id('designSystems') },
  handler: async (ctx, { designSystemId }) => {
    const row = await ctx.db.get(designSystemId);
    if (!row) throwAppError('NOT_FOUND', { resource: 'design-system' });
    await requireMembership(ctx, row.workspaceId);
    return row.repoUpdate ?? null;
  },
});

// ---------------------------------------------------------------------------
// Worker side. Every function takes the worker's service token.

/** Take the oldest queued request, or `null` when there is none. */
export const claimRepoUpdate = mutation({
  args: { serviceToken: v.string() },
  handler: async (ctx, { serviceToken }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), SCOPE);
    const queued = await ctx.db
      .query('designSystems')
      .withIndex('by_repo_update_status', (q) => q.eq('repoUpdate.status', 'queued'))
      .collect();
    const row = queued.sort((a, b) => a.repoUpdate!.requestedAtMs - b.repoUpdate!.requestedAtMs)[0];
    if (!row || !row.repoUpdate) return null;
    const attemptId = crypto.randomUUID();
    await ctx.db.patch(row._id, {
      repoUpdate: { ...row.repoUpdate, status: 'running', attemptId, claimedAtMs: Date.now(), error: undefined },
    });
    return {
      designSystemId: row._id,
      workspaceId: row.workspaceId,
      slug: row.slug,
      attemptId,
      repoSource: row.repoSource ?? null,
      manifestPath: row.manifestPath ?? 'statecraft.yaml',
      // Used when the repo has no manifest of its own, as with a design
      // system an agent imported.
      storedManifest: await storedManifest(ctx, row),
    };
  },
});

/** The full `statecraft.yaml` last published or generated for the row. */
async function storedManifest(ctx: QueryCtx, row: Doc<'designSystems'>): Promise<string | null> {
  const body = await readDesignSystemBody(ctx, row);
  return body.manifestYaml ?? body.generatedStatecraftYaml ?? null;
}

/** Read credentials for the repo, as the person who asked for the update. */
export const getRepoCredentialForUpdate = action({
  args: { serviceToken: v.string(), designSystemId: v.id('designSystems'), attemptId: v.string() },
  handler: async (ctx, args): Promise<RepoCredential | null> => {
    const resolved: { userId: Id<'users'>; repoRef: RepoRef | null } = await ctx.runQuery(
      internal.repoUpdates._resolveForCredential,
      args,
    );
    return resolveRepoCredential(ctx, resolved.userId, resolved.repoRef, {
      permissions: { contents: 'read', metadata: 'read' },
      scopeToRepo: false,
    });
  },
});

export const _resolveForCredential = internalQuery({
  args: { serviceToken: v.string(), designSystemId: v.id('designSystems'), attemptId: v.string() },
  handler: async (ctx, { serviceToken, designSystemId, attemptId }) => {
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved || !resolved.scopes.includes(SCOPE)) throwAppError('TOKEN_INVALID', { hint: 'service' });
    const row = await ctx.db.get(designSystemId);
    if (!row?.repoUpdate || row.repoUpdate.attemptId !== attemptId) {
      throwAppError('CONFLICT', { resource: 'design-system', hint: 'stale-repo-update' });
    }
    return { userId: row.repoUpdate.requestedBy, repoRef: toRepoRef(row.repoSource) };
  },
});

/** A 45-minute publish token for the running update, owned by the requester. */
export const mintPublishTokenForUpdate = mutation({
  args: { serviceToken: v.string(), designSystemId: v.id('designSystems'), attemptId: v.string() },
  handler: async (ctx, { serviceToken, designSystemId, attemptId }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), SCOPE);
    const row = await ctx.db.get(designSystemId);
    if (!row?.repoUpdate || row.repoUpdate.status !== 'running' || row.repoUpdate.attemptId !== attemptId) {
      throwAppError('CONFLICT', { resource: 'design-system', hint: 'stale-repo-update' });
    }
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    const plaintext = 'sck_' + btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(plaintext)));
    let tokenHash = '';
    for (const b of digest) tokenHash += b.toString(16).padStart(2, '0');
    const now = Date.now();
    const tokenId = await ctx.db.insert('workspaceApiTokens', {
      workspaceId: row.workspaceId,
      createdBy: row.repoUpdate.requestedBy,
      name: `[auto] Update from repo — ${row.slug}`,
      tokenHash,
      scopes: ['bundle:publish'],
      createdAt: now,
      expiresAt: now + 45 * 60 * 1000,
    });
    return { token: plaintext, tokenId };
  },
});

/** Finish the running update, record the dev server, and revoke the token. */
export const finishRepoUpdate = mutation({
  args: {
    serviceToken: v.string(),
    designSystemId: v.id('designSystems'),
    attemptId: v.string(),
    ok: v.boolean(),
    commit: v.optional(v.string()),
    error: v.optional(v.string()),
    tokenIdToRevoke: v.optional(v.id('workspaceApiTokens')),
    devServer: v.optional(v.union(DEV_SERVER_SHAPE, v.null())),
  },
  handler: async (ctx, args) => {
    await requireServiceToken(ctx, normalizeBearer(args.serviceToken), SCOPE);
    const now = Date.now();
    if (args.tokenIdToRevoke) {
      const tok = await ctx.db.get(args.tokenIdToRevoke);
      if (tok && tok.revokedAt === undefined) await ctx.db.patch(args.tokenIdToRevoke, { revokedAt: now });
    }
    const row = await ctx.db.get(args.designSystemId);
    if (!row?.repoUpdate || row.repoUpdate.attemptId !== args.attemptId) return;
    await ctx.db.patch(args.designSystemId, {
      repoUpdate: {
        ...row.repoUpdate,
        status: args.ok ? 'done' : 'failed',
        completedAtMs: now,
        commit: args.commit ?? row.repoUpdate.commit,
        error: args.ok ? undefined : (args.error ?? 'The update failed.'),
      },
      ...(args.devServer !== undefined
        ? { devServer: args.devServer ? cleanDevServer(args.devServer) : undefined }
        : {}),
    });
  },
});

/**
 * Design systems the worker has a clone of, so it can start their dev servers
 * again after it restarts. Also fails updates the previous worker left running.
 */
export const startHosting = mutation({
  args: { serviceToken: v.string() },
  handler: async (ctx, { serviceToken }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), SCOPE);
    // An update the restart cut short runs again.
    const running = await ctx.db
      .query('designSystems')
      .withIndex('by_repo_update_status', (q) => q.eq('repoUpdate.status', 'running'))
      .collect();
    for (const row of running) {
      await ctx.db.patch(row._id, {
        repoUpdate: {
          status: 'queued',
          requestedAtMs: Date.now(),
          requestedBy: row.repoUpdate!.requestedBy,
          target: row.repoUpdate!.target,
        },
      });
    }
  },
});

/**
 * Clear the hosting state an older Local stack left: team dev server records
 * and updates that are still queued or running. A Local mode worker calls
 * this once at start. Refused on a team server, where the worker hosts. Local
 * mode has one person's design systems, so it reads them all.
 */
export const clearHostingForLocalMode = mutation({
  args: { serviceToken: v.string() },
  handler: async (ctx, { serviceToken }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), SCOPE);
    if (repoUpdatesEnabled()) {
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'team-server',
        message: 'This server hosts design systems from their repositories, so its hosting state is kept.',
      });
    }
    const now = Date.now();
    let cleared = 0;
    for (const row of await ctx.db.query('designSystems').collect()) {
      const patch = localModeHostingCleanup(row, now);
      if (!patch) continue;
      await ctx.db.patch(row._id, patch);
      cleared++;
    }
    return { cleared };
  },
});

/**
 * Every design system connected to a repo has a dev server on the team
 * server. The worker calls this regularly with the design systems it has a
 * clone of. It queues an update for each connected design system with no
 * clone, and returns:
 *
 * - `serve`: the connected design systems with a clone, whose dev server
 *   should be running.
 * - `connected`: every connected design system. The worker deletes clones of
 *   any others.
 *
 * A design system whose last update failed and has no clone waits for someone
 * to fix the repo and update again. Its settings page shows the error.
 *
 * In Local mode the plan is empty and nothing is queued.
 */
export const reconcileHosting = mutation({
  args: { serviceToken: v.string(), clones: v.array(v.string()) },
  handler: async (ctx, { serviceToken, clones }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), SCOPE);
    const rows = [
      ...(await ctx.db
        .query('designSystems')
        .withIndex('by_repo_source_kind', (q) => q.eq('repoSource.kind', 'github'))
        .collect()),
      ...(await ctx.db
        .query('designSystems')
        .withIndex('by_repo_source_kind', (q) => q.eq('repoSource.kind', 'git'))
        .collect()),
    ];
    const plan = planHosting(rows, new Set(clones), repoUpdatesEnabled());
    for (const { designSystemId, requestedBy } of plan.queue) {
      await queueRepoUpdate(ctx, designSystemId, requestedBy);
    }
    return { serve: plan.serve, connected: plan.connected };
  },
});

/**
 * The path browsers will use to reach a dev server the worker is about to
 * start on `port`, or `null` when this deployment has no proxy secret. The
 * worker passes it to Vite as `base`.
 */
export const devServerPath = mutation({
  args: { serviceToken: v.string(), designSystemId: v.id('designSystems'), port: v.number() },
  handler: async (ctx, { serviceToken, designSystemId, port }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), SCOPE);
    return signedDevServerPath(designSystemId, port);
  },
});

/** Record, or clear with `null`, a dev server the worker runs. */
export const setHostedDevServer = mutation({
  args: {
    serviceToken: v.string(),
    designSystemId: v.id('designSystems'),
    devServer: v.union(DEV_SERVER_SHAPE, v.null()),
  },
  handler: async (ctx, { serviceToken, designSystemId, devServer }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), SCOPE);
    const row = await ctx.db.get(designSystemId);
    if (!row) return;
    // The repository was removed while the server was starting. The next
    // reconcile stops it.
    const connected = row.repoSource?.kind === 'github' || row.repoSource?.kind === 'git';
    if (devServer && !connected) return;
    await ctx.db.patch(designSystemId, {
      devServer: devServer ? cleanDevServer(devServer) : undefined,
    });
  },
});
