import { v } from '../server/runtime/values';
import { mutation, query } from './_generated/server';
import { auth } from './auth';
import { requireMembership } from './workspaces';
import { resolveImageUrl } from './users';
import { throwAppError } from './lib/appErrors';
import { getLiveProject } from './lib/liveProject';

const STALE_MS = 15_000;

const presenceData = v.object({
  color: v.string(),
  activeStateId: v.optional(v.string()),
  selectedElementIds: v.array(v.string()),
  enteredContainerId: v.optional(v.string()),
  editingElementId: v.optional(v.string()),
  canvasCursor: v.optional(
    v.object({
      x: v.number(),
      y: v.number(),
    }),
  ),
});

export const heartbeat = mutation({
  args: {
    projectId: v.id('projects'),
    sessionId: v.string(),
    data: presenceData,
  },
  handler: async (ctx, { projectId, sessionId, data }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    // Best-effort: drop the heartbeat silently when over budget rather than
    // throw (see `attendance.ping`). The next tick re-sends within 1–5s.
    const project = await getLiveProject(ctx, projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, project.workspaceId);

    const existing = await ctx.db
      .query('presence')
      .withIndex('by_project_session', (q) =>
        q.eq('projectId', projectId).eq('sessionId', sessionId),
      )
      .unique();
    const now = Date.now();
    const patch: { lastSeen: number; data: typeof data; userId: typeof userId; name?: string } = {
      lastSeen: now,
      data,
      userId,
    };
    if (!existing || !existing.name) {
      const user = await ctx.db.get(userId);
      patch.name = user?.name ?? user?.email ?? 'Anonymous';
    }
    if (existing) {
      await ctx.db.patch(existing._id, patch);
    } else {
      await ctx.db.insert('presence', {
        projectId,
        userId,
        sessionId,
        lastSeen: now,
        data,
        name: patch.name,
      });
    }
  },
});

export const leave = mutation({
  args: { sessionId: v.string() },
  handler: async (ctx, { sessionId }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return;
    const rows = await ctx.db
      .query('presence')
      .withIndex('by_session', (q) => q.eq('sessionId', sessionId))
      .collect();
    for (const row of rows) {
      if (row.userId === userId) await ctx.db.delete(row._id);
    }
  },
});

export const forProject = query({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) return [];
    try {
      await requireMembership(ctx, project.workspaceId);
    } catch {
      return [];
    }
    const cutoff = Date.now() - STALE_MS;
    const rows = await ctx.db
      .query('presence')
      .withIndex('by_project', (q) => q.eq('projectId', projectId))
      .collect();
    const active = rows.filter((r) => r.lastSeen > cutoff);
    // Join on users to surface live avatar URLs. They are not denormalized onto
    // presence rows, so an avatar change propagates to peers on the next
    // tick instead of requiring a heartbeat-rewrite dance.
    return Promise.all(
      active.map(async (r) => {
        const user = await ctx.db.get(r.userId);
        const imageUrl = await resolveImageUrl(ctx, user?.image);
        return {
          _id: r._id,
          userId: r.userId,
          sessionId: r.sessionId,
          name: r.name ?? 'Anonymous',
          email: user?.email ?? null,
          data: r.data,
          lastSeen: r.lastSeen,
          imageUrl,
        };
      }),
    );
  },
});

/**
 * Minimal "is a browser watching this project" check. The daemon polls
 * this on a slow (~20s) cadence to decide whether `_status.md` should say
 * "runtime fresh from canvas" or "no canvas open". It used to be bundled
 * into `stateRenderStatus:listForProject`, but reading the churny
 * `presence` table there made that query uncacheable. Split out here it
 * costs one cheap, slow-cadence query instead of busting the hot
 * render-status poll's cache on every heartbeat.
 *
 * Uses a 60s freshness window (vs `forProject`'s 15s) to match the
 * original `listForProject` semantics, and returns a bare boolean with no
 * user/avatar join.
 */
export const freshnessForProject = query({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) return { fresh: false };
    try {
      await requireMembership(ctx, project.workspaceId);
    } catch {
      return { fresh: false };
    }
    const cutoff = Date.now() - 60_000;
    const row = await ctx.db
      .query('presence')
      .withIndex('by_project', (q) => q.eq('projectId', projectId))
      .filter((q) => q.gt(q.field('lastSeen'), cutoff))
      .first();
    return { fresh: row !== null };
  },
});
