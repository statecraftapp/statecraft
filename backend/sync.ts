// The calls that only sync makes.
import * as Y from 'yjs';
import { normalizeIdForTable, v } from '../server/runtime/values';
import { internalMutation, mutation, query } from './_generated/server';
import { auth } from './auth';
import { throwAppError } from './lib/appErrors';
import { saveFrameVersion } from './lib/frameVersions';
import {
  byProject,
  changeProjectDoc,
  deletedOnDiskText,
  moveProjectsToTrash,
  type FrameRef,
} from './lib/trash';
import { isLive } from './lib/liveProject';
import { applySyncEdits, syncEdit, syncStatus } from './lib/syncEdits';
import { requireSyncVersion, syncVersionArg } from './lib/syncVersion';
import {
  appendYjsRow,
  lastChangeBefore,
  loadProjectDoc,
  readYjsGeneration,
  stateVectorOf,
} from './lib/yjsLog';
import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx } from './_generated/server';
import { hasMembership, requireMembership } from './workspaces';
import { findFrame, orderedFrames, trashFrame, visibleTransitions } from './yjsSchema';

const MAX_EDITS = 1000;

/**
 * The server's ID. Sync stores it beside each folder link, so a folder of one
 * server is never used for a project of another.
 */
export const serverInfo = query({
  args: { syncVersion: syncVersionArg },
  returns: v.object({ serverId: v.string() }),
  handler: async (ctx, { syncVersion }) => {
    requireSyncVersion(syncVersion);
    if (!(await auth.getUserId(ctx))) throwAppError('UNAUTHENTICATED', { resource: 'sync' });
    const row = await ctx.db.query('serverIdentity').first();
    if (!row) throwAppError('NOT_FOUND', { resource: 'serverIdentity' });
    return { serverId: row.serverId };
  },
});

/**
 * Which of these projects this server has. The app uses it to offer Import only
 * for folders whose project is not here. Every project counts, including ones
 * the caller cannot open, so their folders are not offered as lost.
 */
export const folderProjects = query({
  args: { projectIds: v.array(v.string()) },
  returns: v.object({
    serverId: v.union(v.string(), v.null()),
    existing: v.array(v.string()),
    /** Deleted for good. Sync removes their folders, or leaves them in place. */
    deleted: v.array(v.string()),
  }),
  handler: async (ctx, { projectIds }) => {
    if (!(await auth.getUserId(ctx))) throwAppError('UNAUTHENTICATED', { resource: 'sync' });
    const existing: string[] = [];
    const deleted: string[] = [];
    for (const raw of new Set(projectIds)) {
      const id = normalizeIdForTable('projects', raw);
      if (!id) continue;
      // includes-trash: a folder in Trash is not lost.
      if (await ctx.db.get(id)) existing.push(raw);
      else {
        const row = await ctx.db
          .query('deletedProjects')
          .withIndex('by_project', (q) => q.eq('projectId', id))
          .first();
        if (row) deleted.push(raw);
      }
    }
    const server = await ctx.db.query('serverIdentity').first();
    return { serverId: server?.serverId ?? null, existing, deleted };
  },
});

/**
 * What happened to projects that a computer has folders for and the project
 * list leaves out. Only `trash` and `deleted` let sync remove files.
 * `stateVector` is what a project deleted for good held. A computer with later
 * changes keeps its folder.
 */
export const projectStates = query({
  args: { projectIds: v.array(v.string()), syncVersion: syncVersionArg },
  returns: v.array(
    v.object({
      id: v.string(),
      state: v.union(
        v.literal('live'),
        v.literal('trash'),
        v.literal('deleted'),
        // The server does not have it, or the caller cannot open it.
        v.literal('unknown'),
      ),
      stateVector: v.optional(v.bytes()),
    }),
  ),
  handler: async (ctx, { projectIds, syncVersion }) => {
    requireSyncVersion(syncVersion);
    if (!(await auth.getUserId(ctx))) throwAppError('UNAUTHENTICATED', { resource: 'sync' });
    if (projectIds.length > MAX_EDITS) {
      throwAppError('VALIDATION', { resource: 'sync', hint: 'too-many-projects' });
    }
    return Promise.all(
      projectIds.map(async (id) => {
        const projectId = normalizeIdForTable('projects', id);
        if (!projectId) return { id, state: 'unknown' as const };
        // includes-trash: says which projects are in Trash.
        const project = await ctx.db.get(projectId);
        if (project) {
          if (!(await hasMembership(ctx, project.workspaceId))) {
            return { id, state: 'unknown' as const };
          }
          return { id, state: isLive(project) ? ('live' as const) : ('trash' as const) };
        }
        const deleted = await ctx.db
          .query('deletedProjects')
          .withIndex('by_project', (q) => q.eq('projectId', projectId))
          .first();
        if (!deleted || !(await hasMembership(ctx, deleted.workspaceId))) {
          return { id, state: 'unknown' as const };
        }
        const { stateVector } = deleted;
        return { id, state: 'deleted' as const, ...(stateVector ? { stateVector } : {}) };
      }),
    );
  },
});

/**
 * Apply edits made in a project's files. See lib/syncEdits.ts for which side
 * stays when both changed. The edit waits in the file until this succeeds, and
 * sending it again changes nothing more.
 */
export const applyEdits = mutation({
  args: {
    projectId: v.id('projects'),
    syncVersion: syncVersionArg,
    /** The log the files came from. Refused if the project was reset since. */
    generation: v.union(v.id('yjsUpdates'), v.null()),
    /** The time on the sender's clock. Its file times are from the same clock. */
    sentAt: v.number(),
    edits: v.array(syncEdit),
  },
  returns: v.object({
    statuses: v.array(syncStatus),
    stateVector: v.bytes(),
  }),
  handler: async (ctx, { projectId, syncVersion, generation, sentAt, edits }) => {
    requireSyncVersion(syncVersion);
    // includes-trash: unsent edits reach the copy in Trash before files go.
    const project = await ctx.db.get(projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    const { userId } = await requireMembership(ctx, project.workspaceId, 'editor');
    if (edits.length > MAX_EDITS) {
      throwAppError('VALIDATION', { resource: 'sync', hint: 'too-many-edits' });
    }
    if ((await readYjsGeneration(ctx, projectId)) !== generation) {
      throwAppError('CONFLICT', { resource: 'yjs-update', hint: 'stale-generation' });
    }
    const doc = await loadProjectDoc(ctx, projectId);
    if (!doc) throwAppError('INTERNAL', { message: 'The project history cannot be read.' });

    const now = Date.now();
    const before = Y.encodeStateVector(doc);
    const server = await ctx.db.query('serverIdentity').first();
    const { statuses, replaced } = await applySyncEdits(doc, edits, {
      userId,
      // Version 2 kept no edit times. Without this, every edit made in a file
      // before the upgrade would be older than the app.
      codeTimesFrom: await lastChangeBefore(ctx, projectId, server?.codeTimesFrom ?? now),
      now,
      clockBehind: now - sentAt,
    });
    for (const version of replaced) await saveFrameVersion(ctx, projectId, 'newer', version);
    if (statuses.some((s) => s === 'applied' || s === 'keptFile')) {
      const bytes = new Uint8Array(Y.encodeStateAsUpdate(doc, before)).buffer;
      await appendYjsRow(ctx, { projectId, clientId: 'sync', bytes, kind: 'update' });
      await ctx.db.patch(projectId, {
        statesCount: orderedFrames(doc).length,
        transitionsCount: visibleTransitions(doc).length,
      });
    }
    const stateVector = stateVectorOf(doc);
    doc.destroy();
    return { statuses, stateVector };
  },
});

const frameRef = v.object({ projectId: v.string(), frameId: v.string() });

/**
 * Move projects and frames to Trash because a person deleted their folders and
 * files. Everything in a call is 1 set with 1 Undo. The reply lists the items
 * that are in Trash now, or were in the set before. Sync writes the files of
 * the others again, unless `repeated` is true: then the set was here already,
 * nothing changed, and new items need a set of their own.
 */
export const deleteItems = mutation({
  args: {
    batchId: v.string(),
    workspaceId: v.id('workspaces'),
    projectIds: v.array(v.string()),
    frames: v.array(frameRef),
    syncVersion: syncVersionArg,
  },
  returns: v.object({
    repeated: v.boolean(),
    projectIds: v.array(v.string()),
    frames: v.array(frameRef),
    /** Sync waits for these changes before it writes files. */
    stateVectors: v.array(v.object({ projectId: v.string(), stateVector: v.bytes() })),
  }),
  handler: async (ctx, { batchId, workspaceId, projectIds, frames, syncVersion }) => {
    requireSyncVersion(syncVersion);
    const { userId, role } = await requireMembership(ctx, workspaceId);
    if (projectIds.length + frames.length > MAX_EDITS) {
      throwAppError('VALIDATION', { resource: 'sync', hint: 'too-many-items' });
    }
    const reply = async (done: { repeated: boolean; projectIds: string[]; frames: FrameRef[] }) => {
      const stateVectors: { projectId: string; stateVector: ArrayBuffer }[] = [];
      for (const projectId of byProject(done.frames).keys()) {
        const doc = await loadProjectDoc(ctx, projectId);
        if (doc) stateVectors.push({ projectId, stateVector: stateVectorOf(doc) });
      }
      return { ...done, stateVectors };
    };
    const earlier = await ctx.db
      .query('trashBatches')
      .withIndex('by_batch', (q) => q.eq('batchId', batchId))
      .first();
    if (earlier) {
      if (earlier.workspaceId !== workspaceId) {
        throwAppError('VALIDATION', { resource: 'sync', hint: 'another-workspace' });
      }
      return reply({ repeated: true, projectIds: earlier.projectIds, frames: earlier.frames ?? [] });
    }
    // Their files come back, because they cannot delete anything.
    if (role === 'viewer') return reply({ repeated: false, projectIds: [], frames: [] });

    const here = async (raw: string): Promise<Doc<'projects'> | null> => {
      const id = normalizeIdForTable('projects', raw);
      // includes-trash: an item that is in Trash already is done.
      const project = id ? await ctx.db.get(id) : null;
      return project?.workspaceId === workspaceId ? project : null;
    };
    const now = Date.now();
    const projects: Doc<'projects'>[] = [];
    const done: { projectIds: string[]; frames: FrameRef[] } = { projectIds: [], frames: [] };
    for (const raw of new Set(projectIds)) {
      const project = await here(raw);
      if (!project) continue;
      done.projectIds.push(project._id);
      // Another person's set keeps its own items.
      if (isLive(project)) projects.push(project);
    }
    const moved: (FrameRef & { name: string; project: string })[] = [];
    const wanted = new Map<string, Set<string>>();
    for (const f of frames) {
      wanted.set(f.projectId, (wanted.get(f.projectId) ?? new Set()).add(f.frameId));
    }
    for (const [raw, ids] of wanted) {
      const project = await here(raw);
      if (!project) continue;
      const doc = await changeProjectDoc(ctx, project._id, (doc) => {
        for (const frameId of ids) {
          done.frames.push({ projectId: project._id, frameId });
          const frame = findFrame(doc, frameId);
          // Not live: it is in Trash already, or was deleted for good.
          if (!frame) continue;
          trashFrame(frame, { at: now, userId, batchId });
          moved.push({
            projectId: project._id,
            frameId,
            name: String(frame.get('name') ?? ''),
            project: project.name,
          });
        }
      });
      if (!doc) throwAppError('INTERNAL', { message: 'The project history cannot be read.' });
    }
    await moveProjectsToTrash(ctx, {
      projects,
      userId,
      from: 'folder',
      batchId,
      workspaceId,
      frames: moved.map(({ projectId, frameId }) => ({ projectId, frameId })),
    });
    await tellMembers(ctx, { workspaceId, userId, batchId, projects, frames: moved });
    return reply({ repeated: false, ...done });
  },
});

/** 1 notice for each member. It can be a large set, and a mistake. */
async function tellMembers(
  ctx: MutationCtx,
  set: {
    workspaceId: Id<'workspaces'>;
    userId: Id<'users'>;
    batchId: string;
    projects: Doc<'projects'>[];
    frames: (FrameRef & { name: string; project: string })[];
  },
): Promise<void> {
  const { workspaceId, userId, batchId, projects, frames } = set;
  if (projects.length + frames.length === 0) return;
  const user = await ctx.db.get(userId);
  const who = user?.name || user?.email || 'another person';
  const workspace = `/w/${workspaceId}`;
  const places = [...byProject(frames).keys()];
  // Frames are in their project's own Trash.
  const oneProject = places.length === 1 ? `${workspace}/p/${places[0]}` : workspace;
  const href = projects.length > 0 ? `${workspace}/trash` : oneProject;
  const names = projects.map((p) => p.name);
  const members = await ctx.db
    .query('workspaceMembers')
    .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
    .collect();
  for (const member of members) {
    await ctx.db.insert('notifications', {
      userId: member.userId,
      kind: 'trash',
      title: deletedOnDiskText(names, frames, member.userId === userId ? null : who),
      body: '',
      href,
      batchId,
      read: false,
    });
  }
}

/** Runs each time the server starts. The ID is made once and kept in backups. */
export const ensureServerIdentity = internalMutation({
  args: {},
  handler: async (ctx) => {
    const row = await ctx.db.query('serverIdentity').first();
    const codeTimesFrom = Date.now();
    if (!row) {
      await ctx.db.insert('serverIdentity', { serverId: crypto.randomUUID(), codeTimesFrom });
    } else if (row.codeTimesFrom === undefined) {
      await ctx.db.patch(row._id, { codeTimesFrom });
    }
  },
});
