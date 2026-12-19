import { v } from '../server/runtime/values';
import { mutation, query } from './_generated/server';
import { requireMembership } from './workspaces';
import { throwAppError } from './lib/appErrors';
import { getLiveProject } from './lib/liveProject';

// Externalized snapshot bodies (see the `projectSnapshots` table in schema.ts).
// The synced Y.Doc holds only snapshot metadata; the full project copy for each
// version lives in `_storage`, uploaded by the client via the upload-URL flow
// (mirrors `designSystems` bundle uploads and `users.generateAvatarUploadUrl`).

const SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024;

export const generateUploadUrl = mutation({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, project.workspaceId, 'editor');
    return ctx.storage.generateUploadUrl();
  },
});

// Record (or replace) the externalized body for a snapshot id. Idempotent: a
// second call for the same (projectId, snapshotId) — e.g. the lazy migration
// re-running — deletes the prior blob and points at the new one.
export const record = mutation({
  args: {
    projectId: v.id('projects'),
    snapshotId: v.string(),
    dataStorageId: v.id('_storage'),
    dataHash: v.string(),
    createdAt: v.number(),
  },
  handler: async (ctx, { projectId, snapshotId, dataStorageId, dataHash, createdAt }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) {
      // Orphan the just-uploaded blob rather than leak it.
      await ctx.storage.delete(dataStorageId);
      throwAppError('NOT_FOUND', { resource: 'project' });
    }
    await requireMembership(ctx, project.workspaceId, 'editor');
    const meta = await ctx.storage.getMetadata(dataStorageId);
    if (!meta) {
      throwAppError('VALIDATION', { resource: 'snapshot', hint: 'missing-blob' });
    }
    if (meta.size > SNAPSHOT_MAX_BYTES) {
      throwAppError('VALIDATION', { resource: 'snapshot', hint: 'too-large' });
    }
    const existing = await ctx.db
      .query('projectSnapshots')
      .withIndex('by_project_snapshot', (q) =>
        q.eq('projectId', projectId).eq('snapshotId', snapshotId),
      )
      .first();
    if (existing) {
      if (existing.dataStorageId !== dataStorageId) {
        await ctx.storage.delete(existing.dataStorageId);
      }
      await ctx.db.patch(existing._id, { dataStorageId, dataHash, createdAt });
      return;
    }
    await ctx.db.insert('projectSnapshots', {
      projectId,
      snapshotId,
      dataStorageId,
      dataHash,
      createdAt,
    });
  },
});

// Resolve a snapshot's body to a short-lived download URL. The client fetches
// the URL and parses the JSON to drive a restore.
export const getData = query({
  args: { projectId: v.id('projects'), snapshotId: v.string() },
  handler: async (ctx, { projectId, snapshotId }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) return null;
    try {
      await requireMembership(ctx, project.workspaceId);
    } catch {
      return null;
    }
    const row = await ctx.db
      .query('projectSnapshots')
      .withIndex('by_project_snapshot', (q) =>
        q.eq('projectId', projectId).eq('snapshotId', snapshotId),
      )
      .first();
    if (!row) return null;
    const url = await ctx.storage.getUrl(row.dataStorageId);
    if (!url) return null;
    return { url, dataHash: row.dataHash };
  },
});

export const remove = mutation({
  args: { projectId: v.id('projects'), snapshotId: v.string() },
  handler: async (ctx, { projectId, snapshotId }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) return;
    await requireMembership(ctx, project.workspaceId, 'editor');
    const row = await ctx.db
      .query('projectSnapshots')
      .withIndex('by_project_snapshot', (q) =>
        q.eq('projectId', projectId).eq('snapshotId', snapshotId),
      )
      .first();
    if (!row) return;
    await ctx.storage.delete(row.dataStorageId);
    await ctx.db.delete(row._id);
  },
});
