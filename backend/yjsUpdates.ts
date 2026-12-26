import { v } from '../server/runtime/values';
import { internalMutation, internalQuery, mutation, query } from './_generated/server';
import { auth } from './auth';
import { requireMembership } from './workspaces';
import { throwAppError } from './lib/appErrors';
import { requireSyncVersion, syncVersionArg } from './lib/syncVersion';
import {
  appendYjsRow,
  hasYjsRows,
  readLatestYjsWatermarkForProject,
  readYjsBytesByIds,
  readYjsGeneration,
  readYjsMetasForProject,
} from './lib/yjsLog';
import { getLiveProject, isLive } from './lib/liveProject';

export const seedIfEmpty = mutation({
  args: {
    projectId: v.id('projects'),
    clientId: v.string(),
    bytes: v.bytes(),
    syncVersion: syncVersionArg,
  },
  handler: async (ctx, { projectId, clientId, bytes, syncVersion }) => {
    requireSyncVersion(syncVersion);
    const project = await getLiveProject(ctx, projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, project.workspaceId, 'editor');
    if (await hasYjsRows(ctx, projectId)) return { seeded: false };
    await appendYjsRow(ctx, { projectId, clientId, bytes, kind: 'snapshot' });
    return { seeded: true };
  },
});

export const append = mutation({
  args: {
    projectId: v.id('projects'),
    clientId: v.string(),
    bytes: v.bytes(),
    // Optional post-flush counts patched onto the project row atomically with
    // the update (avoids materializing Yjs docs on list queries and lets
    // callers without counts omit them without zeroing).
    statesCount: v.optional(v.number()),
    transitionsCount: v.optional(v.number()),
    // Oldest row id of the log the caller's doc was built from. Rejected with
    // CONFLICT if the log was reset, preventing pre-reset content from merging back.
    generation: v.optional(v.union(v.id('yjsUpdates'), v.null())),
    // Optional so a tab opened before a server upgrade can flush final edits on close.
    syncVersion: syncVersionArg,
  },
  handler: async (
    ctx,
    { projectId, clientId, bytes, statesCount, transitionsCount, generation, syncVersion },
  ) => {
    if (syncVersion !== undefined) requireSyncVersion(syncVersion);
    // includes-trash: an edit made just before the delete must not be lost.
    const project = await ctx.db.get(projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, project.workspaceId, 'editor');
    if (typeof generation === 'string') {
      const current = await readYjsGeneration(ctx, projectId);
      if (current !== generation) {
        throwAppError('CONFLICT', { resource: 'yjs-update', hint: 'stale-generation' });
      }
    }
    await appendYjsRow(ctx, { projectId, clientId, bytes, kind: 'update' });
    if (statesCount !== undefined || transitionsCount !== undefined) {
      const patch: { statesCount?: number; transitionsCount?: number } = {};
      if (statesCount !== undefined) patch.statesCount = statesCount;
      if (transitionsCount !== undefined) patch.transitionsCount = transitionsCount;
      await ctx.db.patch(projectId, patch);
    }
  },
});

/**
 * Metadata-only subscription for new updates. Clients fetch unapplied payloads
 * separately via `getBytes` to avoid resending the full history on every append.
 * Payloads live in `yjsUpdateBodies`, so each metadata row is ~150 bytes.
 */
export const listIdsForProject = query({
  args: {
    projectId: v.id('projects'),
    // Exclusive lower bound on _creationTime to read only newer rows.
    since: v.optional(v.number()),
    syncVersion: syncVersionArg,
  },
  handler: async (ctx, { projectId, since, syncVersion }) => {
    requireSyncVersion(syncVersion);
    // includes-trash: other computers finish reading it.
    const project = await ctx.db.get(projectId);
    if (!project) return [];
    try {
      await requireMembership(ctx, project.workspaceId);
    } catch {
      return [];
    }
    const metas = await readYjsMetasForProject(ctx, projectId, since);
    return metas.map((m) => ({
      _id: m._id,
      _creationTime: m._creationTime,
      clientId: m.clientId,
      kind: m.kind,
    }));
  },
});

export const getBytes = query({
  args: { ids: v.array(v.id('yjsUpdates')), syncVersion: syncVersionArg },
  handler: async (ctx, { ids, syncVersion }) => {
    requireSyncVersion(syncVersion);
    // Memoize membership checks per projectId across the batch so opening a
    // project doesn't re-read the project row for every update while still
    // rejecting mixed-workspace ids.
    const projectCache = new Map<string, boolean>();
    return await readYjsBytesByIds(ctx, ids, async (row) => {
      const cached = projectCache.get(row.projectId);
      if (cached !== undefined) return cached;
      // includes-trash: other computers finish reading it.
      const project = await ctx.db.get(row.projectId);
      let allowed = false;
      if (project) {
        try {
          await requireMembership(ctx, project.workspaceId);
          allowed = true;
        } catch {
          allowed = false;
        }
      }
      projectCache.set(row.projectId, allowed);
      return allowed;
    });
  },
});

/**
 * Constant-size reactive watermark and log generation for `projectId`
 * (two `LIMIT 1` index seeks) used by `WS /api/sync` to detect new updates
 * and log resets.
 */
export const latestWatermarkForProject = query({
  args: { projectId: v.id('projects'), syncVersion: syncVersionArg },
  handler: async (ctx, { projectId, syncVersion }) => {
    requireSyncVersion(syncVersion);
    const empty = { latestCreationTime: 0, lastId: null, generation: null };
    // includes-trash: other computers finish reading it.
    const project = await ctx.db.get(projectId);
    if (!project) return empty;
    try {
      await requireMembership(ctx, project.workspaceId);
    } catch {
      return empty;
    }
    return await readLatestYjsWatermarkForProject(ctx, projectId);
  },
});

/** Internal room-access check for `YDocRoomManager` (`WS /api/yjs/:projectId`). */
export const roomAccessForProject = internalQuery({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    const denied = {
      canRead: false,
      canWrite: false,
      isEmpty: true,
      projectExists: false,
      inTrash: false,
      workspaceId: null as string | null,
    };
    // includes-trash: so the room can save its edits before it closes.
    const project = await ctx.db.get(projectId);
    if (!project) return denied;
    const base = { ...denied, projectExists: true, workspaceId: project.workspaceId as string };
    if (!isLive(project)) return { ...base, inTrash: true };
    const userId = await auth.getUserId(ctx);
    if (!userId) return base;
    try {
      await requireMembership(ctx, project.workspaceId);
    } catch {
      return base;
    }
    let canWrite = false;
    try {
      await requireMembership(ctx, project.workspaceId, 'editor');
      canWrite = true;
    } catch {
      canWrite = false;
    }
    const nonEmpty = await hasYjsRows(ctx, projectId);
    return { ...base, canRead: true, canWrite, isEmpty: !nonEmpty };
  },
});

/**
 * Internal log reader for `YDocRoomManager` hydration and sync.
 * Rows from `excludeClientId` are returned as metadata only (for watermark
 * advancement) without reading their bytes.
 */
export const readRoomLog = internalQuery({
  args: {
    projectId: v.id('projects'),
    since: v.optional(v.number()),
    excludeClientId: v.optional(v.string()),
  },
  handler: async (ctx, { projectId, since, excludeClientId }) => {
    const generation = await readYjsGeneration(ctx, projectId);
    const metas = await readYjsMetasForProject(ctx, projectId, since);
    if (metas.length === 0) return { generation, metas: [], rows: [] };
    const wanted = metas
      .filter((m) => excludeClientId === undefined || m.clientId !== excludeClientId)
      .map((m) => m._id);
    const rows = wanted.length > 0 ? await readYjsBytesByIds(ctx, wanted) : [];
    return {
      generation,
      metas: metas.map((m) => ({
        _id: m._id,
        _creationTime: m._creationTime,
        clientId: m.clientId,
      })),
      rows: rows.map((r) => ({ _id: r._id, bytes: r.bytes })),
    };
  },
});

/**
 * Internal persistence flush for `YDocRoomManager` (`WS /api/yjs/:projectId`).
 * Returns `missing` if the project is gone or `stale` if the log generation changed.
 */
export const persistRoomFlush = internalMutation({
  args: {
    projectId: v.id('projects'),
    clientId: v.string(),
    bytes: v.bytes(),
    generation: v.union(v.id('yjsUpdates'), v.null()),
    statesCount: v.optional(v.number()),
    transitionsCount: v.optional(v.number()),
  },
  handler: async (
    ctx,
    { projectId, clientId, bytes, generation, statesCount, transitionsCount },
  ) => {
    // includes-trash: the room saves its last edits.
    const project = await ctx.db.get(projectId);
    if (!project) return { status: 'missing' as const };
    const current = await readYjsGeneration(ctx, projectId);
    // A null generation also fails if another writer seeded the empty log since hydration.
    if (current !== generation) return { status: 'stale' as const };
    const updateId = await appendYjsRow(ctx, {
      projectId,
      clientId,
      bytes,
      kind: 'update',
    });
    if (statesCount !== undefined || transitionsCount !== undefined) {
      const patch: { statesCount?: number; transitionsCount?: number } = {};
      if (statesCount !== undefined) patch.statesCount = statesCount;
      if (transitionsCount !== undefined) patch.transitionsCount = transitionsCount;
      await ctx.db.patch(projectId, patch);
    }
    return { status: 'ok' as const, updateId };
  },
});
