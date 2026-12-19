import { v } from '../server/runtime/values';
import { internalMutation, internalQuery, mutation, query } from './_generated/server';
import { auth } from './auth';
import { requireMembership } from './workspaces';
import { throwAppError } from './lib/appErrors';
import {
  appendYjsRow,
  deleteYjsRow,
  hasYjsRows,
  readLatestYjsWatermarkForProject,
  readYjsBytesByIds,
  readYjsGeneration,
  readYjsMetasForProject,
} from './lib/yjsLog';

export const seedIfEmpty = mutation({
  args: {
    projectId: v.id('projects'),
    clientId: v.string(),
    bytes: v.bytes(),
  },
  handler: async (ctx, { projectId, clientId, bytes }) => {
    const project = await ctx.db.get(projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, project.workspaceId, 'editor');
    if (await hasYjsRows(ctx, projectId)) return { seeded: false };
    await appendYjsRow(ctx, { projectId, clientId, bytes, kind: 'snapshot' });
    return { seeded: true };
  },
});

/**
 * Collapse a set of updates into one snapshot row.
 *
 * @deprecated The browser compactor that was this mutation's only caller has
 * been removed — compaction is server-side now (see `convex/yjsCompaction.ts`),
 * because the browser one was gated on being solo, counted the daemon as a
 * collaborator, and so never ran for the projects with the largest logs. Kept
 * for one release so a tab still running pre-deploy JS doesn't error, then
 * deleted.
 */
export const replace = mutation({
  args: {
    projectId: v.id('projects'),
    clientId: v.string(),
    bytes: v.bytes(),
    replacedIds: v.array(v.id('yjsUpdates')),
  },
  handler: async (ctx, { projectId, clientId, bytes, replacedIds }) => {
    const project = await ctx.db.get(projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, project.workspaceId, 'editor');
    for (const id of replacedIds) {
      // Reads the metadata row only — ~150 bytes since the bytes moved to
      // `yjsUpdateBodies`, so validating a long id list is no longer what
      // pushed this mutation past the read cap.
      const row = await ctx.db.get(id);
      if (!row) continue;
      if (row.projectId !== projectId) {
        throwAppError('CONFLICT', { resource: 'yjs-update', hint: 'cross-project-replace' });
      }
      await deleteYjsRow(ctx, id);
    }
    await appendYjsRow(ctx, { projectId, clientId, bytes, kind: 'snapshot' });
  },
});

export const append = mutation({
  args: {
    projectId: v.id('projects'),
    clientId: v.string(),
    bytes: v.bytes(),
    // Post-flush doc lengths, for the Home-list counts (issue #288). Optional
    // because an older daemon does not send them, and because a caller that
    // does not know the counts must not be able to zero them.
    //
    // The daemon is the only writer of project content that never goes through
    // a `projects` mutation — its content write is this log and nothing else —
    // so a project whose states were authored through the sync folder kept
    // whatever count `create` derived from the starter body, forever.
    // `statecraft project list` reported "(1 states)" for a project with eight.
    //
    // The counts ride the append rather than getting their own mutation because
    // this handler already loads the project row, so the patch is free, and
    // because a separate call could fail on its own and leave the two
    // disagreeing. Deriving them server-side from the log instead is what issue
    // #196 exists to prevent: this list must never materialise a doc.
    statesCount: v.optional(v.number()),
    transitionsCount: v.optional(v.number()),
    // The log generation the caller's doc was built from (its oldest row id).
    // Optional for older clients. When given and the log has since been reset,
    // the append is refused so content from before the reset is never merged
    // back in; the caller must rebuild its doc from the current log.
    generation: v.optional(v.union(v.id('yjsUpdates'), v.null())),
  },
  handler: async (ctx, { projectId, clientId, bytes, statesCount, transitionsCount, generation }) => {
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
 * Reactive subscription: metadata only (no bytes). Clients watch this to
 * know when new updates exist, then fetch the bytes imperatively via
 * `getBytes` for only the ids they haven't applied yet. This avoids the
 * O(N) per-keystroke bandwidth of shipping the entire update history on
 * every append.
 *
 * The update bytes live in `yjsUpdateBodies`, so this reads ~150 bytes per row.
 * Until issue #266 they were inline on the row and `.collect()` materialises
 * whole documents before the projection drops them — Convex charges bytes read,
 * not bytes returned — so a project with a large history could not be listed at
 * all. `since` still narrows the scan, but it is now an optimisation rather than
 * the only thing keeping this query under the cap.
 */
export const listIdsForProject = query({
  args: {
    projectId: v.id('projects'),
    // Optional exclusive lower bound on _creationTime. Clients track the
    // max _creationTime they've applied and pass it back so the query
    // touches only new rows.
    since: v.optional(v.number()),
  },
  handler: async (ctx, { projectId, since }) => {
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
  args: { ids: v.array(v.id('yjsUpdates')) },
  handler: async (ctx, { ids }) => {
    // Callers chunk a single project's id list, so every id normally resolves
    // to the same project/workspace. Memoize the project lookup and the
    // membership check per id-batch so we don't re-read the project row and
    // re-run `requireMembership` for every row (on project open this loops over
    // the whole update history). Still keyed per distinct workspace, so a caller
    // that mixes in ids from a workspace they can't access is still rejected for
    // those rows — the security check is per-workspace, just not per-row.
    const projectCache = new Map<string, boolean>();
    return await readYjsBytesByIds(ctx, ids, async (row) => {
      const cached = projectCache.get(row.projectId);
      if (cached !== undefined) return cached;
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
 * Constant-size reactive watermark for `projectId`, with the log generation.
 * Replaces static-`since` `listIdsForProject` subscriptions on `WS /api/sync`
 * so reactive wakeups perform two `LIMIT 1` index seeks with zero `O(N²)`
 * bandwidth amplification, and observers learn about log resets.
 */
export const latestWatermarkForProject = query({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    const empty = { latestCreationTime: 0, lastId: null, generation: null };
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
      workspaceId: null as string | null,
    };
    const project = await ctx.db.get(projectId);
    if (!project) return denied;
    const base = { ...denied, projectExists: true, workspaceId: project.workspaceId as string };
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
 * Internal log reader for `YDocRoomManager` hydration and external-commit sync.
 *
 * `since` makes the read incremental. Rows written by `excludeClientId` (the
 * room's own flushes, already in its doc) are listed as metadata so the room
 * can advance its watermark, but their bytes are not read. Always returns the
 * current generation so the room can detect a reset.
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
 *
 * Refuses to write when the project is gone (`missing`) or the log has been
 * reset since the room hydrated (`stale`), so an in-memory edit made before a
 * rebase can never land in the new log.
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
    const project = await ctx.db.get(projectId);
    if (!project) return { status: 'missing' as const };
    const current = await readYjsGeneration(ctx, projectId);
    // An empty log the room hydrated (null) may have been seeded by someone
    // else since; that seed is a new generation the room has not merged.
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
