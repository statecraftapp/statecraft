import { v } from '../server/runtime/values';
import { internalQuery, mutation, query, type QueryCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { auth } from './auth';
import { hasMembership, requireMembership } from './workspaces';
import { readDesignSystemBody } from './lib/designSystemBodies';
import { parseDs } from './lib/dsScope';
import type { StoredImage } from './lib/handoffImages';
import { throwAppError, isAppErrorData, type AppErrorData } from './lib/appErrors';
import { limitImageUpload } from './rateLimits';
import { getLiveProject } from './lib/liveProject';

// Canvas image drop / paste (issue #198). The canvas iframe is cross-origin and
// unauthenticated, so it ships the dropped `File` up to the editor over the
// command port; the editor (which holds Backend auth) drives this flow: mint an
// upload URL, POST the bytes, `record` the blob, and bake the returned serving
// URL into an `<img>` snippet that commits through the normal drop path.
//
// Mirrors the avatar flow in `backend/users.ts` and the externalized-snapshot
// flow in `backend/projectSnapshots.ts`.
//
// On a team server any editor can upload, so two bounds stop one member
// filling the disk: `record` refuses a blob over `IMAGE_MAX_BYTES`, and
// `generateUploadUrl` is rate-limited per user (`limitImageUpload`). The limit
// sits on the upload URL, not on `record`, because a client can POST bytes and
// never call `record`.

const IMAGE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB, matched by the editor's message

// Best-effort allow-list over the declared type, not a hard security guarantee.
// Both `meta.contentType` (the upload POST's Content-Type header) and the
// client's `mime` arg are client-controlled, and Backend mutations can't read the
// blob bytes (`ctx.storage.get` is action-only) to sniff magic numbers, so a
// determined client could upload a non-image under an `image/*` type. That is
// tolerable here because the blob is only ever consumed via `<img src>`, which
// won't execute SVG/script; a byte-sniffing action is a possible follow-up if a
// hard guarantee is ever needed. SVG is still listed out to reject the honest
// case.
const ALLOWED_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
]);

/**
 * Result of `record`. On failure we return a structured error rather than
 * throwing, so the blob-freeing `ctx.storage.delete` commits; a throw would roll
 * the whole transaction back, deletes included, orphaning the uploaded blob.
 */
type RecordResult =
  | { ok: true; url: string; storageId: Id<'_storage'> }
  | { ok: false; error: AppErrorData };

export const generateUploadUrl = mutation({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const project = await getLiveProject(ctx, projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, project.workspaceId, 'editor');
    await limitImageUpload(ctx, userId);
    return ctx.storage.generateUploadUrl();
  },
});

export const record = mutation({
  args: {
    projectId: v.id('projects'),
    storageId: v.id('_storage'),
    fileName: v.string(),
    mime: v.string(),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
  },
  handler: async (ctx, { projectId, storageId, fileName, mime, width, height }): Promise<RecordResult> => {
    // The blob already exists (client POSTed it before calling `record`). Every
    // failure below must free it, and a `throw` rolls back `ctx.storage.delete`
    // with the transaction, so we catch, delete, and return the error instead.
    // All fallible checks run before the row insert (getUrl included), so the
    // insert is the last thing that happens on the success path.
    try {
      const userId = await auth.getUserId(ctx);
      if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
      const project = await getLiveProject(ctx, projectId);
      if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
      await requireMembership(ctx, project.workspaceId, 'editor');

      // Trust the stored blob's declared metadata over the client's claims.
      const meta = await ctx.storage.getMetadata(storageId);
      if (!meta) throwAppError('VALIDATION', { resource: 'image', hint: 'missing-blob' });
      const contentType = meta.contentType ?? mime;
      if (!ALLOWED_MIME.has(contentType)) {
        throwAppError('VALIDATION', { resource: 'image', hint: 'unsupported-type' });
      }
      if (meta.size > IMAGE_MAX_BYTES) {
        throwAppError('VALIDATION', { resource: 'image', hint: 'too-large' });
      }
      // Resolve the serving URL before inserting so every fallible step precedes
      // the row write. The insert is the last operation on the success path.
      const url = await ctx.storage.getUrl(storageId);
      if (!url) throwAppError('INTERNAL', { resource: 'image', hint: 'url-unavailable' });

      await ctx.db.insert('projectImages', {
        projectId,
        workspaceId: project.workspaceId,
        storageId,
        fileName: fileName.slice(0, 200),
        mime: contentType,
        size: meta.size,
        width,
        height,
        createdAt: Date.now(),
        createdBy: userId,
      });

      return { ok: true, url, storageId };
    } catch (err) {
      // Free the orphaned blob and return rather than rethrow, so the delete
      // commits.
      await ctx.storage.delete(storageId).catch(() => {});
      const data = (err as { data?: unknown })?.data;
      return {
        ok: false,
        error: isAppErrorData(data) ? data : { code: 'INTERNAL', message: 'Could not save image.' },
      };
    }
  },
});

// -- Handoff (see `lib/handoffImages.ts`) ------------------------------------

/** Most images one handoff copies. */
const MAX_HANDOFF_IMAGES = 200;

/**
 * The stored images among `storageIds` that belong to `workspaceId`, with the
 * address Statecraft serves each from. An id from another workspace, or one
 * with no row, is left out.
 */
export async function storedImagesForWorkspace(
  ctx: QueryCtx,
  workspaceId: Id<'workspaces'>,
  storageIds: string[],
): Promise<StoredImage[]> {
  const out: StoredImage[] = [];
  for (const raw of [...new Set(storageIds)].slice(0, MAX_HANDOFF_IMAGES)) {
    const storageId = ctx.db.system.normalizeId('_storage', raw);
    if (!storageId) continue;
    const row = await ctx.db
      .query('projectImages')
      .withIndex('by_storage', (q) => q.eq('storageId', storageId))
      .filter((q) => q.eq(q.field('workspaceId'), workspaceId))
      .first();
    if (!row) continue;
    const url = await ctx.storage.getUrl(storageId);
    if (!url) continue;
    out.push({ storageId: raw, fileName: row.fileName, mime: row.mime, url });
  }
  return out;
}

export const _storedImages = internalQuery({
  args: { workspaceId: v.id('workspaces'), storageIds: v.array(v.string()) },
  handler: async (ctx, { workspaceId, storageIds }) => storedImagesForWorkspace(ctx, workspaceId, storageIds),
});

/**
 * For the handoff step: does this project have images, and does its design
 * system's statecraft.yaml say which folder they go into? When it has images
 * and no folder is set, the handoff step asks for one.
 */
export const handoffAssets = query({
  args: { projectId: v.string() },
  handler: async (
    ctx,
    { projectId },
  ): Promise<{ hasImages: boolean; configuredFolder: string | null } | null> => {
    const id = ctx.db.normalizeId('projects', projectId);
    if (!id) return null;
    const project = await getLiveProject(ctx, id);
    if (!project || !(await hasMembership(ctx, project.workspaceId))) return null;
    const image = await ctx.db
      .query('projectImages')
      .withIndex('by_project', (q) => q.eq('projectId', id))
      .first();
    let configuredFolder: string | null = null;
    const dsId = project.designSystemId ? ctx.db.normalizeId('designSystems', project.designSystemId) : null;
    const ds = dsId ? await ctx.db.get(dsId) : null;
    if (ds && ds.workspaceId === project.workspaceId) {
      const body = await readDesignSystemBody(ctx, ds);
      configuredFolder =
        parseDs({ yaml: body.yaml, framework: ds.framework ?? 'react', bundleExports: [] }).handoffAssetsFolder ??
        null;
    }
    return { hasImages: image !== null, configuredFolder };
  },
});

/**
 * For `statecraft mcp`'s `save_handoff_images` tool: where to download each
 * image from. Only images in a workspace the signed-in user belongs to are
 * returned.
 */
export const handoffImageUrls = query({
  args: { storageIds: v.array(v.string()) },
  handler: async (ctx, { storageIds }): Promise<Array<{ storageId: string; url: string }>> => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const out: Array<{ storageId: string; url: string }> = [];
    for (const raw of [...new Set(storageIds)].slice(0, MAX_HANDOFF_IMAGES)) {
      const storageId = ctx.db.system.normalizeId('_storage', raw);
      if (!storageId) continue;
      const row = await ctx.db
        .query('projectImages')
        .withIndex('by_storage', (q) => q.eq('storageId', storageId))
        .first();
      if (!row || !(await hasMembership(ctx, row.workspaceId))) continue;
      const url = await ctx.storage.getUrl(storageId);
      if (url) out.push({ storageId: raw, url });
    }
    return out;
  },
});
