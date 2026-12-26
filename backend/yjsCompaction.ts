// Server-side bounded-window compaction of a project's yjs update log.
//
// Merges each window in place (patches the oldest row and deletes the rest)
// inside a serializable transaction so:
//   - in-flight readers that listed ids pre-merge still reconstruct full state
//     from the patched head row without observing an intermediate state;
//   - `_creationTime` and creation order are preserved for `since`-bounded
//     pollers and CRDT replay.

import { v } from '../server/runtime/values';
import * as Y from 'yjs';
import { internalMutation } from './_generated/server';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import {
  COMPACTED,
  COMPACT_TARGET_ROWS,
  COMPACT_TRIGGER_ROWS,
  MAX_ROW_BYTES,
  readYjsBodyById,
  readYjsBodyRow,
  readYjsMetasForProject,
  yjsRowCountAtLeast,
  type YjsMeta,
} from './lib/yjsLog';

// Re-exported from `lib/yjsLog.ts` (which owns the constants to avoid a circular
// import with `appendYjsRow`) so guards and callers can import policy from here.
export { COMPACT_TARGET_ROWS, COMPACT_TRIGGER_ROWS, MAX_ROW_BYTES };

// One merge per run: `Y.mergeUpdates` on ~700 KB is CPU-heavy, and an aborted
// mutation rolls back both the merge and its reschedule.
const MERGES_PER_RUN = 1;

type Window = { start: number; end: number };

/**
 * Oldest run of >= 2 consecutive rows whose combined size fits in `MAX_ROW_BYTES`.
 * Rows without `byteLength` are skipped until backfilled, and rows already at or
 * above the cap are skipped so prefix compaction doesn't stall.
 */
export function findMergeWindow(metas: YjsMeta[]): Window | null {
  let i = 0;
  while (i < metas.length - 1) {
    const head = metas[i].byteLength;
    if (head === undefined || head >= MAX_ROW_BYTES) {
      i++;
      continue;
    }
    let total = head;
    let j = i + 1;
    while (j < metas.length) {
      const next = metas[j].byteLength;
      if (next === undefined || total + next > MAX_ROW_BYTES) break;
      total += next;
      j++;
    }
    if (j > i + 1) return { start: i, end: j };
    i++;
  }
  return null;
}

/**
 * Compact one project and reschedule while over target.
 * Returns `saturated: true` when over target with no mergeable window (all rows
 * at cap), stopping the reschedule loop.
 */
export const compactProject = internalMutation({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    // Metadata rows are ~150 bytes each (bytes live in `yjsUpdateBodies`).
    let metas = await readYjsMetasForProject(ctx, projectId);
    if (metas.length <= COMPACT_TARGET_ROWS) {
      return { merged: 0, rows: metas.length, saturated: false, done: true };
    }

    let merged = 0;
    for (let pass = 0; pass < MERGES_PER_RUN; pass++) {
      if (metas.length <= COMPACT_TARGET_ROWS) break;
      const win = findMergeWindow(metas);
      if (!win) {
        return { merged, rows: metas.length, saturated: true, done: true };
      }
      const slice = metas.slice(win.start, win.end);
      const updates: Uint8Array[] = [];
      for (const m of slice) {
        const bytes = await readYjsBodyById(ctx, m._id);
        // Abort this window if a body is missing so we don't drop its content.
        if (!bytes) return { merged, rows: metas.length, saturated: false, done: false };
        updates.push(new Uint8Array(bytes));
      }

      const mergedBytes = Y.mergeUpdates(updates);
      // Guard against exceeding the row cap even though merge normally shrinks.
      if (mergedBytes.byteLength > MAX_ROW_BYTES) {
        return { merged, rows: metas.length, saturated: true, done: true };
      }
      const buffer = mergedBytes.buffer.slice(
        mergedBytes.byteOffset,
        mergedBytes.byteOffset + mergedBytes.byteLength,
      ) as ArrayBuffer;

      const keep = slice[0];
      const keepBody = await readYjsBodyRow(ctx, keep._id);
      if (!keepBody) return { merged, rows: metas.length, saturated: false, done: false };

      await ctx.db.patch(keepBody._id, { bytes: buffer });
      await ctx.db.patch(keep._id, {
        byteLength: buffer.byteLength,
        kind: 'snapshot',
        // Use a sentinel `clientId` so `useProjectYDoc` never skips the merged row as self-echo.
        clientId: COMPACTED,
      });

      for (const m of slice.slice(1)) {
        const body = await readYjsBodyRow(ctx, m._id);
        if (body) await ctx.db.delete(body._id);
        await ctx.db.delete(m._id);
      }

      metas = [
        ...metas.slice(0, win.start),
        { ...keep, byteLength: buffer.byteLength, kind: 'snapshot' as const, clientId: COMPACTED },
        ...metas.slice(win.end),
      ];
      merged++;
    }

    const done = metas.length <= COMPACT_TARGET_ROWS;
    if (!done) {
      await ctx.scheduler.runAfter(0, internal.yjsCompaction.compactProject, { projectId });
    }
    return { merged, rows: metas.length, saturated: false, done };
  },
});

/**
 * Sweep all projects over the compaction trigger, catching projects that
 * stopped receiving edits before the sampled append-time trigger fired.
 */
export const sweepAll = internalMutation({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, { cursor }) => {
    // includes-trash: Trash still uses these.
    const page = await ctx.db
      .query('projects')
      .paginate({ cursor: cursor ?? null, numItems: 32 });
    let scheduled = 0;
    for (const project of page.page) {
      if (await yjsRowCountAtLeast(ctx, project._id, COMPACT_TRIGGER_ROWS)) {
        await ctx.scheduler.runAfter(0, internal.yjsCompaction.compactProject, {
          projectId: project._id as Id<'projects'>,
        });
        scheduled++;
      }
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.yjsCompaction.sweepAll, {
        cursor: page.continueCursor,
      });
    }
    return { scheduled, done: page.isDone };
  },
});
