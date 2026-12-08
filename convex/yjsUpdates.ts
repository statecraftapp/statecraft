import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import { requireMembership } from './workspaces';
import { throwAppError } from './lib/appErrors';
import { appendYjsRow, deleteYjsRow, hasYjsRows, readYjsBytesByIds, readYjsMetasForProject } from './lib/yjsLog';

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
  },
  handler: async (ctx, { projectId, clientId, bytes, statesCount, transitionsCount }) => {
    const project = await ctx.db.get(projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, project.workspaceId, 'editor');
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
