// Trash: projects a person deleted and can still restore.
import { v } from '../server/runtime/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { throwAppError } from './lib/appErrors';
import { getLiveProject } from './lib/liveProject';
import { byProject, changeProjectDoc, moveProjectsToTrash, restoreProject } from './lib/trash';
import { deleteProjectCascade } from './projects';
import { TRASHED_FROM } from './schema';
import { auth } from './auth';
import { hasMembership, requireMembership } from './workspaces';
import { findFrame, restoreFrame, trashedFrames } from './yjsSchema';

const MAX_ITEMS = 500;

/** What a restore did. `blocked` names edits to a component that has another pending edit. */
const restoreResult = v.object({
  restored: v.number(),
  gone: v.number(),
  blocked: v.array(v.string()),
  /** Frames restored, and frames that were deleted for good. */
  frames: v.optional(v.number()),
  framesGone: v.optional(v.number()),
  /** Projects still in Trash that had a frame restored. */
  stillInTrash: v.optional(v.array(v.string())),
});

/** Move projects of 1 workspace to Trash. Repeating a call with the same `batchId` is safe. */
export const moveToTrash = mutation({
  args: { projectIds: v.array(v.id('projects')), from: TRASHED_FROM, batchId: v.string() },
  returns: v.object({ batchId: v.string(), moved: v.number() }),
  handler: async (ctx, { projectIds, from, batchId }) => {
    limit(projectIds);
    const earlier = await batchOf(ctx, batchId);
    if (earlier) {
      await requireMembership(ctx, earlier.workspaceId, 'editor');
      return { batchId, moved: earlier.projectIds.length };
    }
    const projects: Doc<'projects'>[] = [];
    for (const id of new Set(projectIds)) {
      const project = await getLiveProject(ctx, id);
      if (project) projects.push(project);
    }
    if (projects.length === 0) return { batchId, moved: 0 };
    const { workspaceId } = projects[0];
    if (projects.some((p) => p.workspaceId !== workspaceId)) {
      throwAppError('VALIDATION', { resource: 'project', hint: 'more-than-1-workspace' });
    }
    const { userId } = await requireMembership(ctx, workspaceId, 'editor');
    await moveProjectsToTrash(ctx, { projects, userId, from, batchId });
    return { batchId, moved: projects.length };
  },
});

export const restore = mutation({
  args: { projectIds: v.array(v.id('projects')) },
  returns: restoreResult,
  handler: async (ctx, { projectIds }) => {
    limit(projectIds);
    return restoreAll(ctx, projectIds, () => true);
  },
});

/** Undo 1 set of deletes. Items restored and deleted again since then are left. */
export const undoBatch = mutation({
  args: { batchId: v.string() },
  returns: restoreResult,
  handler: async (ctx, { batchId }) => {
    const batch = await batchOf(ctx, batchId);
    if (!batch) throwAppError('NOT_FOUND', { resource: 'trash' });
    await requireMembership(ctx, batch.workspaceId, 'editor');
    const projects = await restoreAll(ctx, batch.projectIds, (p) => p.trashBatch === batchId);
    const result = batch.frames ? { ...projects, ...(await restoreFrames(ctx, batch)) } : projects;
    if (batch.undoneAt === undefined) await ctx.db.patch(batch._id, { undoneAt: Date.now() });
    return result;
  },
});

/** Delete projects in Trash for good. Refuses a project that is not in Trash. */
export const deleteForever = mutation({
  args: { projectIds: v.array(v.id('projects')) },
  returns: v.null(),
  handler: async (ctx, { projectIds }) => {
    limit(projectIds);
    for (const id of new Set(projectIds)) {
      // includes-trash: only these may be deleted for good.
      const project = await ctx.db.get(id);
      if (!project) continue;
      await requireMembership(ctx, project.workspaceId, 'editor');
      if (project.trashedAt === undefined) {
        throwAppError('PRECONDITION', { resource: 'project', hint: 'not-in-trash' });
      }
      await deleteProjectCascade(ctx, id);
    }
    return null;
  },
});

/**
 * What this person has not dismissed about folders and files deleted on disk.
 * A set that was undone is left out.
 */
export const diskDeletes = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId || !(await hasMembership(ctx, workspaceId))) return [];
    const unread = await ctx.db
      .query('notifications')
      .withIndex('by_user_read', (q) => q.eq('userId', userId).eq('read', false))
      .order('desc')
      .filter((q) => q.eq(q.field('kind'), 'trash'))
      .collect();
    const out = [];
    for (const { _id, title, href, batchId } of unread) {
      const batch = batchId ? await batchOf(ctx, batchId) : null;
      if (!batch || batch.workspaceId !== workspaceId || batch.undoneAt !== undefined) continue;
      out.push({ _id, title, href, batchId: batch.batchId });
    }
    return out;
  },
});

export const list = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    if (!(await hasMembership(ctx, workspaceId))) return [];
    // includes-trash: these are the projects in Trash.
    const rows = await ctx.db
      .query('projects')
      .withIndex('by_workspace_trashed', (q) =>
        q.eq('workspaceId', workspaceId).gt('trashedAt', 0),
      )
      .order('desc')
      .collect();
    return Promise.all(rows.map((p) => describe(ctx, p)));
  },
});

/** The project if it is in Trash, for the page that takes the editor's place. */
export const forProject = query({
  args: { projectId: v.string() },
  handler: async (ctx, { projectId }) => {
    const id = ctx.db.normalizeId('projects', projectId);
    // includes-trash: asks whether it is there.
    const project = id ? await ctx.db.get(id) : null;
    if (!project || project.trashedAt === undefined) return null;
    if (!(await hasMembership(ctx, project.workspaceId))) return null;
    return describe(ctx, project);
  },
});

/** Restore the frames that are still in Trash from this set. */
async function restoreFrames(ctx: MutationCtx, batch: Doc<'trashBatches'>) {
  const result = { frames: 0, framesGone: 0, stillInTrash: [] as string[] };
  for (const [projectId, frameIds] of byProject(batch.frames ?? [])) {
    // includes-trash: the project can be in Trash from another delete.
    const project = await ctx.db.get(projectId);
    const before = result.frames;
    const doc =
      project &&
      (await changeProjectDoc(ctx, projectId, (doc) => {
        const trashed = trashedFrames(doc);
        for (const id of frameIds) {
          const frame = trashed.find((m) => m.get('id') === id);
          if (frame?.get('deletedBatch') === batch.batchId) {
            restoreFrame(frame);
            result.frames += 1;
          } else if (!frame && !findFrame(doc, id)) result.framesGone += 1;
        }
      }));
    if (!doc) result.framesGone += frameIds.length;
    if (project?.trashedAt !== undefined && result.frames > before) {
      result.stillInTrash.push(project.name);
    }
  }
  return result;
}

async function describe(ctx: QueryCtx, p: Doc<'projects'>) {
  const user = p.trashedBy ? await ctx.db.get(p.trashedBy) : null;
  return {
    _id: p._id,
    workspaceId: p.workspaceId,
    name: p.name,
    trashedAt: p.trashedAt ?? 0,
    trashedFrom: p.trashedFrom ?? ('app' as const),
    trashedBy: user?.name || user?.email || null,
    /** Set for a component edit: the design system it changes. */
    editsDesignSystem: p.componentContext?.designSystemId ?? null,
  };
}

async function restoreAll(
  ctx: MutationCtx,
  projectIds: Id<'projects'>[],
  wanted: (project: Doc<'projects'>) => boolean,
) {
  const result = { restored: 0, gone: 0, blocked: [] as string[] };
  for (const id of new Set(projectIds)) {
    // includes-trash: these are being restored.
    const project = await ctx.db.get(id);
    if (!project) {
      result.gone += 1;
      continue;
    }
    await requireMembership(ctx, project.workspaceId, 'editor');
    if (project.trashedAt === undefined || !wanted(project)) continue;
    if (await restoreProject(ctx, project)) result.restored += 1;
    else result.blocked.push(project.name);
  }
  return result;
}

function batchOf(ctx: QueryCtx | MutationCtx, batchId: string) {
  return ctx.db
    .query('trashBatches')
    .withIndex('by_batch', (q) => q.eq('batchId', batchId))
    .first();
}

function limit(projectIds: unknown[]): void {
  if (projectIds.length > MAX_ITEMS) {
    throwAppError('VALIDATION', { resource: 'project', hint: 'too-many' });
  }
}
