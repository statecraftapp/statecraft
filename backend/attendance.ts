import { v } from '../server/runtime/values';
import { mutation, query } from './_generated/server';
import { auth } from './auth';
import { requireMembership } from './workspaces';
import { throwAppError } from './lib/appErrors';
import { getLiveProject, liveProjectsIn } from './lib/liveProject';

const STALE_MS = 60_000;

/**
 * Tier-1 presence: one row per session, pinged infrequently. Used to
 * gate the richer `presence` (cursors/selection) subscription so solo
 * users don't pay for collaborative bandwidth.
 */
export const ping = mutation({
  args: {
    projectId: v.id('projects'),
    sessionId: v.string(),
  },
  handler: async (ctx, { projectId, sessionId }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const project = await getLiveProject(ctx, projectId);
    // Fire-and-forget ping: no-op if the project was deleted instead of throwing.
    if (!project) return;
    await requireMembership(ctx, project.workspaceId);

    const existing = await ctx.db
      .query('attendance')
      .withIndex('by_project_session', (q) =>
        q.eq('projectId', projectId).eq('sessionId', sessionId),
      )
      .unique();
    const now = Date.now();
    if (existing) {
      await ctx.db.patch(existing._id, { lastSeen: now });
    } else {
      await ctx.db.insert('attendance', {
        projectId,
        userId,
        sessionId,
        lastSeen: now,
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
      .query('attendance')
      .withIndex('by_session', (q) => q.eq('sessionId', sessionId))
      .collect();
    for (const row of rows) {
      if (row.userId === userId) await ctx.db.delete(row._id);
    }
    const wsRows = await ctx.db
      .query('workspaceAttendance')
      .withIndex('by_session', (q) => q.eq('sessionId', sessionId))
      .collect();
    for (const row of wsRows) {
      if (row.userId === userId) await ctx.db.delete(row._id);
    }
  },
});

/**
 * Workspace-scoped daemon ping for the "Synced" indicator on workspace-only
 * pages (e.g. Design Systems) when the workspace has no projects.
 */
export const pingWorkspace = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    sessionId: v.string(),
  },
  handler: async (ctx, { workspaceId, sessionId }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    await requireMembership(ctx, workspaceId);

    const existing = await ctx.db
      .query('workspaceAttendance')
      .withIndex('by_workspace_session', (q) =>
        q.eq('workspaceId', workspaceId).eq('sessionId', sessionId),
      )
      .unique();
    const now = Date.now();
    if (existing) {
      await ctx.db.patch(existing._id, { lastSeen: now });
    } else {
      await ctx.db.insert('workspaceAttendance', {
        workspaceId,
        userId,
        sessionId,
        lastSeen: now,
      });
    }
  },
});

/** Active session ids for checking whether collaborators are present. */
export const forProject = query({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) return [] as string[];
    try {
      await requireMembership(ctx, project.workspaceId);
    } catch {
      return [] as string[];
    }
    const cutoff = Date.now() - STALE_MS;
    const rows = await ctx.db
      .query('attendance')
      .withIndex('by_project', (q) => q.eq('projectId', projectId))
      .collect();
    return rows.filter((r) => r.lastSeen > cutoff).map((r) => r.sessionId);
  },
});

const DAEMON_PREFIX = 'statecraft-daemon:';

/** Active daemon sessions joined with user info for the "Synced" indicator tooltip. */
export const daemonsForProject = query({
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
      .query('attendance')
      .withIndex('by_project', (q) => q.eq('projectId', projectId))
      .collect();
    const daemons = rows.filter(
      (r) => r.lastSeen > cutoff && r.sessionId.startsWith(DAEMON_PREFIX),
    );
    const results = await Promise.all(
      daemons.map(async (r) => {
        const user = await ctx.db.get(r.userId);
        return {
          sessionId: r.sessionId,
          userId: r.userId,
          name: user?.name ?? user?.email ?? 'Anonymous',
          email: user?.email ?? null,
          lastSeen: r.lastSeen,
        };
      }),
    );
    return results;
  },
});

/**
 * Active daemon sessions for a workspace, unioning per-project pings and
 * workspace-scoped pings (for workspaces with no projects), deduped by sessionId.
 */
export const daemonsForWorkspace = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    try {
      await requireMembership(ctx, workspaceId);
    } catch {
      return [];
    }
    const projects = await liveProjectsIn(ctx, workspaceId);
    const cutoff = Date.now() - STALE_MS;
    const projectRows = (
      await Promise.all(
        projects.map((p) =>
          ctx.db
            .query('attendance')
            .withIndex('by_project', (q) => q.eq('projectId', p._id))
            .collect(),
        ),
      )
    ).flat();
    const wsRows = await ctx.db
      .query('workspaceAttendance')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
      .collect();
    type DaemonRow = {
      userId: (typeof projectRows)[number]['userId'];
      sessionId: string;
      lastSeen: number;
    };
    const bySession = new Map<string, DaemonRow>();
    const consider = (row: DaemonRow) => {
      if (row.lastSeen <= cutoff) return;
      if (!row.sessionId.startsWith(DAEMON_PREFIX)) return;
      const existing = bySession.get(row.sessionId);
      if (!existing || row.lastSeen > existing.lastSeen) {
        bySession.set(row.sessionId, row);
      }
    };
    for (const r of projectRows) consider(r);
    for (const r of wsRows) consider(r);
    return Promise.all(
      [...bySession.values()].map(async (r) => {
        const user = await ctx.db.get(r.userId);
        return {
          sessionId: r.sessionId,
          userId: r.userId,
          name: user?.name ?? user?.email ?? 'Anonymous',
          email: user?.email ?? null,
          lastSeen: r.lastSeen,
        };
      }),
    );
  },
});
