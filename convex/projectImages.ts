import { v } from 'convex/values';
import { mutation } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { auth } from './auth';
import { requireMembership } from './workspaces';
import { throwAppError, isAppErrorData, type AppErrorData } from './lib/appErrors';
import { limitImageUpload } from './rateLimits';

// Canvas image drop / paste (issue #198). The canvas iframe is cross-origin and
// unauthenticated, so it ships the dropped `File` up to the editor over the
// command port; the editor (which holds Convex auth) drives this flow: mint an
// upload URL, POST the bytes, `record` the blob, and bake the returned serving
// URL into an `<img>` snippet that commits through the normal drop path.
//
// Mirrors the avatar flow in `convex/users.ts` and the externalized-snapshot
// flow in `convex/projectSnapshots.ts`.
//
// On a team server any editor can upload, so two bounds stop one member
// filling the disk: `record` refuses a blob over `IMAGE_MAX_BYTES`, and
// `generateUploadUrl` is rate-limited per user (`limitImageUpload`). The limit
// sits on the upload URL, not on `record`, because a client can POST bytes and
// never call `record`.

const IMAGE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB, matched by the editor's message

// Best-effort allow-list over the declared type, not a hard security guarantee.
// Both `meta.contentType` (the upload POST's Content-Type header) and the
// client's `mime` arg are client-controlled, and Convex mutations can't read the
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
    const project = await ctx.db.get(projectId);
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
      const project = await ctx.db.get(projectId);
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
