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

// Re-exported so `scripts/check-yjs-log-guard.ts` and any future reader can take
// the compaction policy from the module that implements it. They live in
// `lib/yjsLog.ts` because `appendYjsRow` needs the trigger thresholds, and
// importing them from here would make the two modules import each other.
export { COMPACT_TARGET_ROWS, COMPACT_TRIGGER_ROWS, MAX_ROW_BYTES };

/**
 * One merge per invocation: `Y.mergeUpdates` over a ~700 KB window is CPU-heavy,
 * and an aborted mutation rolls back the merge and its reschedule. Doing one
 * merge and rescheduling is slower in wall-clock time but completes reliably.
 */
const MERGES_PER_RUN = 1;

type Window = { start: number; end: number };

/**
 * The oldest run of >= 2 consecutive rows whose combined size fits in one row.
 *
 * Rows with no `byteLength` are treated as unmergeable rather than guessed at —
 * merging blind could produce a document Backend rejects, and the backfill gives
 * every row a size.
 *
 * If the head row is already at or over the cap it is skipped rather than
 * blocking: it is maximally compacted already, and a pure prefix-merge would
 * stall there forever.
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
 * Compact one project, then reschedule itself while there is more to do.
 *
 * Returns a `saturated` flag: the log is over target but no window is mergeable,
 * which means every remaining row is at the size cap. That is a real condition
 * (32 x 700 KB is ~22 MB of compacted state), and it is reported rather than
 * looped on, because a project in that state cannot be hydrated in one pass.
 */
export const compactProject = internalMutation({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    // Metadata only — ~150 bytes a row since the bytes moved to
    // `yjsUpdateBodies`. Reading the whole log to plan a merge is only
    // affordable because of that split, which is why the two changes belong
    // together.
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
        // A row whose body is missing cannot be merged, and merging around it
        // would silently drop its content. Abandon this window; the next pass
        // steps past it.
        if (!bytes) return { merged, rows: metas.length, saturated: false, done: false };
        updates.push(new Uint8Array(bytes));
      }

      const mergedBytes = Y.mergeUpdates(updates);
      // A merge only dedups and garbage-collects, so the output is never larger
      // than the inputs. Assert rather than assume, since exceeding the
      // document cap here would fail the whole mutation.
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
        // Not the merging identity's own id: `useProjectYDoc` skips rows whose
        // `clientId` matches the tab's own as self-echo, and a merged row must
        // never be skipped by anyone. A sentinel no client uses can't collide.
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
 * Compact every project whose log is over the trigger, oldest page first.
 *
 * The backstop for the sampled append-time trigger: a project that stopped being
 * edited just under the sample rate would otherwise sit over target forever.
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
