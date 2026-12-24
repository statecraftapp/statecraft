// Periodic sweep for `_storage` blobs that were never recorded.
//
// Every upload in Statecraft is two steps: mint an upload URL, POST bytes to
// `/api/storage/upload`, then call a mutation (`record`, `setAvatar`,
// `dispatchClientRun`, `updateBundle`, `publishLocalBundle`, …) that validates
// size/type and writes the `_storage` id onto a row. A client that uploads and
// never calls the second mutation — or whose mutation throws, rolling back an
// inline `ctx.storage.delete` — leaves an unreferenced blob on disk.
//
// `storageSweepCursor` advances a `_creationTime` watermark across `_storage`
// once blobs are older than `GRACE_MS`, so idle intervals read only the cursor
// row and each uploaded blob is checked once in its lifetime.

import { internalMutation, type MutationCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { bundleByteLimits, largestBundleBlobBytes, overCap } from './lib/operatorLimits';

// Give slow or multi-asset bundle uploads plenty of headroom to finish before
// considering an unreferenced blob abandoned.
const GRACE_MS = 30 * 60 * 1000;

// Largest single blob a bundle upload can store, from the same operator
// settings `designSystems.ts` checks. Anything larger cannot have passed
// validation. `null` (Local mode) means there is no size to rule a blob out.
function maxSingleBlobBytes(): number | null {
  return largestBundleBlobBytes(bundleByteLimits());
}

const SWEEP_BATCH = 64;

async function collectBulkReferences(ctx: MutationCtx): Promise<Set<string>> {
  const refs = new Set<string>();
  const designSystems = await ctx.db.query('designSystems').collect();
  for (const ds of designSystems) {
    if (ds.bundleStorageId) refs.add(ds.bundleStorageId);
    if (ds.bundleCssStorageId) refs.add(ds.bundleCssStorageId);
    if (ds.bundleAssets) {
      for (const asset of ds.bundleAssets) refs.add(asset.storageId);
    }
  }
  const users = await ctx.db.query('users').collect();
  for (const user of users) {
    if (user.image && !user.image.startsWith('http://') && !user.image.startsWith('https://')) {
      refs.add(user.image);
    }
  }
  return refs;
}

async function isReferenced(
  ctx: MutationCtx,
  storageId: Id<'_storage'>,
  bulkRefs: Set<string>,
): Promise<boolean> {
  if (bulkRefs.has(storageId)) return true;
  const image = await ctx.db
    .query('projectImages')
    .withIndex('by_storage', (q) => q.eq('storageId', storageId))
    .first();
  if (image) return true;
  const shot = await ctx.db
    .query('designSystemComponentShots')
    .withIndex('by_storage', (q) => q.eq('storageId', storageId))
    .first();
  if (shot) return true;
  const snapshot = await ctx.db
    .query('projectSnapshots')
    .withIndex('by_storage', (q) => q.eq('dataStorageId', storageId))
    .first();
  if (snapshot) return true;
  const run = await ctx.db
    .query('runs')
    .withIndex('by_screenshot_storage', (q) => q.eq('screenshotStorageId', storageId))
    .first();
  return Boolean(run);
}

export const sweepUnrecorded = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ scanned: number; deleted: number }> => {
    const cutoff = Date.now() - GRACE_MS;
    const cursor = await ctx.db.query('storageSweepCursor').first();
    const afterCreationTime = cursor?.afterCreationTime ?? 0;
    if (cutoff < afterCreationTime) return { scanned: 0, deleted: 0 };

    const seen = new Set<string>(cursor?.seenAtBoundary ?? []);
    const raw = await ctx.db.system
      .query('_storage')
      .withIndex('by_creation_time', (q) =>
        q.gte('_creationTime', afterCreationTime).lte('_creationTime', cutoff),
      )
      .take(SWEEP_BATCH + seen.size);

    const candidates = raw.filter((row) => !seen.has(row._id)).slice(0, SWEEP_BATCH);
    if (candidates.length === 0) return { scanned: 0, deleted: 0 };

    const bulkRefs = await collectBulkReferences(ctx);
    const maxBlob = maxSingleBlobBytes();
    let nextAfter = afterCreationTime;
    let nextSeen: Array<Id<'_storage'>> = [...(cursor?.seenAtBoundary ?? [])];
    let deleted = 0;

    for (const blob of candidates) {
      if (blob._creationTime > nextAfter) {
        nextAfter = blob._creationTime;
        nextSeen = [];
      }
      const keep =
        !overCap(blob.size, maxBlob) && (await isReferenced(ctx, blob._id, bulkRefs));
      if (keep) {
        nextSeen.push(blob._id);
      } else {
        await ctx.storage.delete(blob._id).catch(() => {});
        deleted += 1;
      }
    }

    if (cursor) {
      await ctx.db.patch(cursor._id, {
        afterCreationTime: nextAfter,
        seenAtBoundary: nextSeen,
      });
    } else {
      await ctx.db.insert('storageSweepCursor', {
        afterCreationTime: nextAfter,
        seenAtBoundary: nextSeen,
      });
    }

    if (candidates.length === SWEEP_BATCH) {
      await ctx.scheduler.runAfter(0, internal.storageSweep.sweepUnrecorded, {});
    }

    return { scanned: candidates.length, deleted };
  },
});
