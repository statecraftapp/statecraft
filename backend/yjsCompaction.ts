// Server-side compaction of a project's yjs update log.
//
// Why this exists (issue #266): the log grew unbounded. Compaction lived only in
// the browser (`src/collab/useProjectYDoc.ts`), gated on the tab being solo,
// and `hasCollaborators` deliberately counts the desktop daemon, so it never ran
// for the exact population with the largest logs. The daemon never compacted at
// all (`daemon/README.md`: "log grows forever until a browser session compacts.
// Add before shipping."). And when it did run it collapsed the whole log into a
// single row via `Y.encodeStateAsUpdate` with no size cap, so any doc over
// Backend's ~1 MiB document limit failed the insert forever, with the error
// reaching only a console log.
//
// This runs regardless of who is attached, merges a bounded window at a time,
// and can never produce an oversized row.
//
// The key decision is to merge a window in place: patch the window's oldest row
// with the merged bytes and delete the rest, rather than inserting a new
// snapshot and deleting the originals.
//
//   * It removes the mid-flight race outright. A reader that listed
//     `[.., w0, w1, w2, ..]` before the transaction and calls `getBytes` after
//     receives `w0`, now holding `merge(w0,w1,w2)`, and simply does not get
//     `w1,w2`. Applying what it got yields exactly the state it would have had.
//     Under insert-and-delete that reader is short of content until its next
//     poll, and a truly solo browser subscribes to nothing and never polls.
//   * `_creationTime` is preserved (verified: `ctx.db.patch` does not alter it),
//     so every `since`-bounded poller keeps its watermark instead of
//     re-downloading the merged snapshot after each compaction.
//   * Creation order is preserved, so no client starts depending on Yjs
//     `pendingStructs` buffering to converge. `backend/lib/yjsRunReads.ts` calls
//     creation order critical, and three independent client implementations
//     rely on it.
//
// Backend mutations are serializable transactions, so no reader ever observes an
// intermediate state within a merge.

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
 * Merges per invocation: one. The binding constraint is CPU, not reads.
 * `Y.mergeUpdates` over a ~700 KB window is expensive, and Backend caps a
 * mutation at 1 second of execution. Eight merges per run timed out on a real
 * 265-row log, and a timed-out mutation aborts its transaction, so the run
 * accomplishes nothing and never even reaches the line that reschedules it.
 * Doing one merge and rescheduling is slower in wall-clock time, but far more
 * likely to finish.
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
