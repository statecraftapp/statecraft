import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { Id } from './_generated/dataModel';
import type { MutationCtx } from './_generated/server';
import { auth } from './auth';
import { requireMembership } from './workspaces';
import { throwAppError, isAppErrorData, type AppErrorData } from './lib/appErrors';

// Cached screenshots of a design system's palette components.
//
// The Components dock panel renders one <img> per component instead of one live
// iframe per component. The capture itself has to happen in a browser — the
// Rust daemon that builds bundles has none, and the worker's render harness is
// jsdom with no layout engine — so the editor captures and this file stores.
//
// Mirrors the mint → POST → record flow in `convex/projectImages.ts`, including
// its structured-result-instead-of-throw discipline on `record`: the blob
// already exists by then, and a throw would roll back the `ctx.storage.delete`
// that frees it.

/** A 256×96 tile at 2x. Real captures measure ~10-40 KB; the cap is a guard
 *  against a client posting something else entirely, not a target. */
const SHOT_MAX_BYTES = 2 * 1024 * 1024;

/** Rows deleted per sweep call. Bounded so a design system with a large catalog
 *  and several superseded generations can't blow the mutation's time budget;
 *  the client re-calls while `swept` comes back full. */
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
 * Every shot already captured for one design system in one namespace.
 *
 * The panel's only read. Returns serving URLs rather than storage ids: a
 * storage id is useless to an <img> and `ctx.storage.getUrl` is the only thing
 * that can mint one. The URLs are signed and expire, which is fine precisely
 * because this is a live query — a refreshed URL propagates to the tiles the
 * same way a new shot does.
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
      // A row whose blob has been swept out from under it is skipped rather
      // than reported: the component simply gets captured again.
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
    // Up-front gate, re-checked against the real blob size in `record`.
    return ctx.storage.generateUploadUrl();
  },
});

/**
 * Store one captured screenshot.
 *
 * Idempotent by (designSystemId, ns, snippetHash): a second client capturing
 * the same component — which is normal, since two people can have the panel
 * open on a cold catalog at once — replaces the row and frees the loser's blob
 * rather than accumulating both.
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

      // Trust the stored blob over the client's claims about it.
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

      // Supersede rather than duplicate. Everything fallible has already run,
      // so from here the row write and the old-blob delete both commit.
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
      // Free the orphaned blob and return rather than rethrow, so the delete
      // commits (a throw would roll it back with the transaction).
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
 * Delete shots for every namespace of this design system except `keepNs`.
 *
 * A namespace is superseded the moment the bundle is republished, a token is
 * edited, or the viewer switches theme — so without this, one design system
 * accumulates a full catalog of dead PNGs per generation, all of them counting
 * against the workspace's storage quota.
 *
 * Bounded per call and re-callable: returns how many rows it deleted, and the
 * client calls again while that comes back full. A blob has to be deleted one
 * at a time, so an unbounded sweep of a large catalog would run past the
 * mutation time budget and roll back, deleting nothing, forever.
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

/**
 * Drop every shot for a design system. Called from the design-system delete
 * cascade, where the row and its bundle blobs are already going.
 *
 * Not bounded, deliberately: it runs inside the cascade, which is already
 * deleting the row itself, and leaving shots behind would strand blobs no
 * query can ever reach again.
 */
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
