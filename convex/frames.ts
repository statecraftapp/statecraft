// A frame's history, and deleting a frame in Trash for good.
import { v } from '../server/runtime/values';
import { mutation, query } from './_generated/server';
import { throwAppError } from './lib/appErrors';
import { saveFrameVersion } from './lib/frameVersions';
import { getLiveProject } from './lib/liveProject';
import { loadProjectDoc, rewriteYjsLog } from './lib/yjsLog';
import { hasMembership, requireMembership } from './workspaces';
import {
  findFrame,
  getStates,
  getTransitions,
  inTrash,
  visibleTransitions,
  type CodeSource,
} from './yjsSchema';

const MAX_LISTED = 200;

/** Every replaced change in a project, newest first, without the code. */
export const listVersions = query({
  args: { projectId: v.string() },
  handler: async (ctx, { projectId }) => {
    const id = ctx.db.normalizeId('projects', projectId);
    const project = id ? await getLiveProject(ctx, id) : null;
    if (!project || !(await hasMembership(ctx, project.workspaceId))) return [];
    const rows = await ctx.db
      .query('frameVersions')
      .withIndex('by_project', (q) => q.eq('projectId', project._id))
      .order('desc')
      .take(MAX_LISTED);
    return Promise.all(
      rows.map(async ({ code: _code, changedBy, ...row }) => {
        const userId = changedBy ? ctx.db.normalizeId('users', changedBy) : null;
        const user = userId ? await ctx.db.get(userId) : null;
        return { ...row, changedBy: user?.name || user?.email || null };
      }),
    );
  },
});

export const getVersion = query({
  args: { versionId: v.id('frameVersions') },
  handler: async (ctx, { versionId }) => {
    const version = await ctx.db.get(versionId);
    const project = version && (await getLiveProject(ctx, version.projectId));
    if (!project || !(await hasMembership(ctx, project.workspaceId))) return null;
    return { code: version.code };
  },
});

/** Put a frame's current code in its history, before a restore replaces it. */
export const saveVersion = mutation({
  args: { projectId: v.id('projects'), frameId: v.string() },
  returns: v.null(),
  handler: async (ctx, { projectId, frameId }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, project.workspaceId, 'editor');
    const doc = await loadProjectDoc(ctx, projectId);
    if (!doc) throwAppError('INTERNAL', { message: 'The project history cannot be read.' });
    const frame = findFrame(doc, frameId);
    if (!frame) throwAppError('NOT_FOUND', { resource: 'frame' });
    const code = String(frame.get('code') ?? '');
    if (code !== '') {
      await saveFrameVersion(ctx, projectId, 'restore', {
        frameId,
        name: String(frame.get('name') ?? ''),
        code,
        changedAt: frame.get('codeChangedAt') as number | undefined,
        changedBy: frame.get('codeChangedBy') as string | undefined,
        source: (frame.get('codeSource') as CodeSource | undefined) ?? 'app',
      });
    }
    doc.destroy();
    return null;
  },
});

/** Delete a frame in Trash, with its transitions and history. Saved versions keep their copy. */
export const deleteForever = mutation({
  args: { projectId: v.id('projects'), frameId: v.string() },
  returns: v.null(),
  handler: async (ctx, { projectId, frameId }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, project.workspaceId, 'editor');
    const doc = await loadProjectDoc(ctx, projectId);
    if (!doc) throwAppError('INTERNAL', { message: 'The project history cannot be read.' });
    // includes-trash: only these may be deleted for good.
    const frames = getStates(doc);
    const at = frames.toArray().findIndex((m) => m.get('id') === frameId);
    // Someone else may have deleted it a moment ago.
    if (at < 0) return null;
    if (!inTrash(frames.get(at))) {
      throwAppError('PRECONDITION', { resource: 'frame', hint: 'not-in-trash' });
    }
    doc.transact(() => {
      frames.delete(at, 1);
      const transitions = getTransitions(doc);
      for (let i = transitions.length - 1; i >= 0; i--) {
        const t = transitions.get(i);
        if (t.get('fromStateId') === frameId || t.get('toStateId') === frameId) {
          transitions.delete(i, 1);
        }
      }
    });
    await rewriteYjsLog(ctx, projectId, 'trash', doc);
    await ctx.db.patch(projectId, { transitionsCount: visibleTransitions(doc).length });
    doc.destroy();
    const versions = await ctx.db
      .query('frameVersions')
      .withIndex('by_project_frame', (q) => q.eq('projectId', projectId).eq('frameId', frameId))
      .collect();
    for (const version of versions) await ctx.db.delete(version._id);
    return null;
  },
});
