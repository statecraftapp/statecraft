import { v } from '../server/runtime/values';
import { mutation, query } from './_generated/server';
import type { Id } from './_generated/dataModel';
import type { MutationCtx } from './_generated/server';
import { auth } from './auth';
import { requireMembership } from './workspaces';
import { throwAppError, isAppErrorData, type AppErrorData } from './lib/appErrors';

// Cached screenshots of a design system's palette components.
// Captured by the browser editor (the Rust daemon has no browser and the worker
// uses jsdom). Mirrors the mint -> POST -> record flow in `backend/projectImages.ts`,
// returning a structured result on `record` so storage cleanup commits on failure.

const SHOT_MAX_BYTES = 2 * 1024 * 1024;

// Bounded per call so sweeping large catalogs stays within the mutation time budget.
const SWEEP_BATCH = 64;

type RecordResult =
  | { ok: true; url: string }
  | { ok: false; error: AppErrorData };

async function requireDesignSystem(ctx: MutationCtx, designSystemId: Id<'designSystems'>) {
  const row = await ctx.db.get(designSystemId);
  if (!row) throwAppError('NOT_FOUND', { resource: 'design system' });
  return row!;
}

/**
 * Return signed serving URLs for all captured shots in `(designSystemId, ns)`.
 * URLs expire, so this must be consumed as a live query.
 */
export const listForNamespace = query({
  args: { designSystemId: v.id('designSystems'), ns: v.string() },
  handler: async (ctx, { designSystemId, ns }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return [];
    const row = await ctx.db.get(designSystemId);
    if (!row) return [];
    await requireMembership(ctx, row.workspaceId, 'viewer');
    const rows = await ctx.db
      .query('designSystemComponentShots')
      .withIndex('by_ds_ns', (q) => q.eq('designSystemId', designSystemId).eq('ns', ns))
      .collect();
    const out: Array<{ snippetHash: string; url: string; width: number; height: number }> = [];
    for (const r of rows) {
      const url = await ctx.storage.getUrl(r.storageId);
      if (url) out.push({ snippetHash: r.snippetHash, url, width: r.width, height: r.height });
    }
    return out;
  },
});

export const generateUploadUrl = mutation({
  args: { designSystemId: v.id('designSystems') },
  handler: async (ctx, { designSystemId }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const row = await requireDesignSystem(ctx, designSystemId);
    await requireMembership(ctx, row.workspaceId, 'editor');
    return ctx.storage.generateUploadUrl();
  },
});

/**
 * Store a captured screenshot, replacing any existing row for `(designSystemId, ns, snippetHash)`
 * and deleting its old blob.
 */
export const record = mutation({
  args: {
    designSystemId: v.id('designSystems'),
    ns: v.string(),
    snippetHash: v.string(),
    storageId: v.id('_storage'),
    width: v.number(),
    height: v.number(),
  },
  handler: async (ctx, { designSystemId, ns, snippetHash, storageId, width, height }): Promise<RecordResult> => {
    try {
      const userId = await auth.getUserId(ctx);
      if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
      const row = await requireDesignSystem(ctx, designSystemId);
      await requireMembership(ctx, row.workspaceId, 'editor');

      const meta = await ctx.storage.getMetadata(storageId);
      if (!meta) throwAppError('VALIDATION', { resource: 'shot', hint: 'missing-blob' });
      const contentType = meta!.contentType ?? '';
      if (contentType !== 'image/png') {
        throwAppError('VALIDATION', { resource: 'shot', hint: 'unsupported-type' });
      }
      if (meta!.size > SHOT_MAX_BYTES) {
        throwAppError('VALIDATION', { resource: 'shot', hint: 'too-large' });
      }

      const url = await ctx.storage.getUrl(storageId);
      if (!url) throwAppError('INTERNAL', { resource: 'shot', hint: 'url-unavailable' });

      const existing = await ctx.db
        .query('designSystemComponentShots')
        .withIndex('by_ds_ns', (q) => q.eq('designSystemId', designSystemId).eq('ns', ns))
        .filter((q) => q.eq(q.field('snippetHash'), snippetHash))
        .first();

      await ctx.db.insert('designSystemComponentShots', {
        designSystemId,
        workspaceId: row.workspaceId,
        ns,
        snippetHash,
        storageId,
        width,
        height,
        size: meta!.size,
        createdAt: Date.now(),
        createdBy: userId,
      });

      if (existing) {
        await ctx.db.delete(existing._id);
        await ctx.storage.delete(existing.storageId).catch(() => {});
      }

      return { ok: true, url: url! };
    } catch (err) {
      // Return a structured error instead of rethrowing so the storage delete commits.
      await ctx.storage.delete(storageId).catch(() => {});
      const data = (err as { data?: unknown })?.data;
      return {
        ok: false,
        error: isAppErrorData(data) ? data : { code: 'INTERNAL', message: 'Could not save preview.' },
      };
    }
  },
});

/**
 * Delete up to `SWEEP_BATCH` shots whose namespace differs from `keepNs`.
 * Callers loop while `more` is true so large catalogs stay within the mutation time budget.
 */
export const sweepStaleNamespaces = mutation({
  args: { designSystemId: v.id('designSystems'), keepNs: v.string() },
  handler: async (ctx, { designSystemId, keepNs }): Promise<{ swept: number; more: boolean }> => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return { swept: 0, more: false };
    const row = await ctx.db.get(designSystemId);
    if (!row) return { swept: 0, more: false };
    await requireMembership(ctx, row.workspaceId, 'editor');

    const stale = await ctx.db
      .query('designSystemComponentShots')
      .withIndex('by_ds', (q) => q.eq('designSystemId', designSystemId))
      .filter((q) => q.neq(q.field('ns'), keepNs))
      .take(SWEEP_BATCH);

    for (const r of stale) {
      await ctx.db.delete(r._id);
      await ctx.storage.delete(r.storageId).catch(() => {});
    }
    return { swept: stale.length, more: stale.length === SWEEP_BATCH };
  },
});

/** Unbounded delete of all shots for a design system, called from the delete cascade. */
export async function deleteShotsFor(
  ctx: MutationCtx,
  designSystemId: Id<'designSystems'>,
): Promise<void> {
  const rows = await ctx.db
    .query('designSystemComponentShots')
    .withIndex('by_ds', (q) => q.eq('designSystemId', designSystemId))
    .collect();
  for (const r of rows) {
    await ctx.db.delete(r._id);
    await ctx.storage.delete(r.storageId).catch(() => {});
  }
}
