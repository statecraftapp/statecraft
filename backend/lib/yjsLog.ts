// Collaborative-doc update log: `yjsUpdates` (metadata) + `yjsUpdateBodies`
// (update blobs). Storing bytes in a separate table keeps metadata scans fast
// without loading blobs. All reads, writes, and deletes go through this module
// (enforced by `scripts/check-yjs-log-guard.ts`).

import * as Y from 'yjs';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { internal } from '../_generated/api';

export type YjsKind = 'update' | 'snapshot';

export type YjsMeta = {
  _id: Id<'yjsUpdates'>;
  _creationTime: number;
  clientId: string;
  kind: YjsKind;
  byteLength?: number;
};

export type YjsBytesRow = {
  _id: Id<'yjsUpdates'>;
  clientId: string;
  kind: YjsKind;
  bytes: ArrayBuffer;
};

/** Max total bytes per byte-read call (fits an 8-row chunk of MAX_ROW_BYTES each). */
export const YJS_BYTES_BUDGET = 128 * 1024 * 1024;

/**
 * Ceiling on a compacted row (12 MiB).
 * Exceeds the daemon's `MAX_APPEND_BYTES` (8 MiB, `daemon/core/src/sync_engine.rs`)
 * so large daemon appends can still be merged with neighbours during compaction.
 */
export const MAX_ROW_BYTES = 12 * 1024 * 1024;

/** Compact down to this many rows. */
export const COMPACT_TARGET_ROWS = 32;

/** Start compacting once a log exceeds this. */
export const COMPACT_TRIGGER_ROWS = 64;

/** `clientId` of a merged row. No client may use it, because clients skip their own rows. */
export const COMPACTED = 'server:compact';

/** Check compaction roughly once per N appends to avoid patching the projects row on every write. */
export const TRIGGER_SAMPLE_RATE = 64;

// Defined here (re-exported by `backend/yjsCompaction.ts`) to avoid circular imports.

/**
 * Append an update and its body in one transaction, returning the metadata id.
 * Metadata ids are the stable row identity across compaction and `getBytes({ids})` calls.
 */
export async function appendYjsRow(
  ctx: MutationCtx,
  args: {
    projectId: Id<'projects'>;
    clientId: string;
    bytes: ArrayBuffer;
    kind: YjsKind;
  },
): Promise<Id<'yjsUpdates'>> {
  const updateId = await ctx.db.insert('yjsUpdates', {
    projectId: args.projectId,
    clientId: args.clientId,
    kind: args.kind,
    byteLength: args.bytes.byteLength,
  });
  // Track contentChangedAt on component-import projects because compaction
  // merges rows into the oldest timestamp. Other project types stay unpatched.
  // includes-trash: a room may still be saving.
  const project = await ctx.db.get(args.projectId);
  if (project?.source === 'component-import') {
    await ctx.db.patch(args.projectId, { contentChangedAt: Date.now() });
  }
  await ctx.db.insert('yjsUpdateBodies', {
    updateId,
    projectId: args.projectId,
    bytes: args.bytes,
  });
  await maybeScheduleCompaction(ctx, args.projectId);
  return updateId;
}

/** Sampled compaction trigger; `backend/crons.ts` is the backstop for quiet projects. */
async function maybeScheduleCompaction(
  ctx: MutationCtx,
  projectId: Id<'projects'>,
): Promise<void> {
  if (Math.random() >= 1 / TRIGGER_SAMPLE_RATE) return;
  if (!(await yjsRowCountAtLeast(ctx, projectId, COMPACT_TRIGGER_ROWS))) return;
  await ctx.scheduler.runAfter(0, internal.yjsCompaction.compactProject, { projectId });
}

/** True if the project has any log rows (reads a single metadata row). */
export async function hasYjsRows(
  ctx: QueryCtx,
  projectId: Id<'projects'>,
): Promise<boolean> {
  const first = await ctx.db
    .query('yjsUpdates')
    .withIndex('by_project', (q) => q.eq('projectId', projectId))
    .first();
  return first !== null;
}

/**
 * Metadata for a project's log, sorted oldest first for causal apply order.
 * `since` is an exclusive lower bound on `_creationTime`.
 */
export async function readYjsMetasForProject(
  ctx: QueryCtx,
  projectId: Id<'projects'>,
  since?: number,
): Promise<YjsMeta[]> {
  const rows =
    since !== undefined
      ? await ctx.db
          .query('yjsUpdates')
          .withIndex('by_project', (q) =>
            q.eq('projectId', projectId).gt('_creationTime', since),
          )
          .collect()
      : await ctx.db
          .query('yjsUpdates')
          .withIndex('by_project', (q) => q.eq('projectId', projectId))
          .collect();
  rows.sort((a, b) => a._creationTime - b._creationTime);
  return rows.map((r) => ({
    _id: r._id,
    _creationTime: r._creationTime,
    clientId: r.clientId,
    kind: r.kind,
    byteLength: r.byteLength,
  }));
}

/** Return the body document for an update id (used by compaction to patch in place). */
export async function readYjsBodyRow(
  ctx: QueryCtx,
  updateId: Id<'yjsUpdates'>,
): Promise<Doc<'yjsUpdateBodies'> | null> {
  return await ctx.db
    .query('yjsUpdateBodies')
    .withIndex('by_update', (q) => q.eq('updateId', updateId))
    .unique();
}

/** Return bytes for an update id, or null if missing (callers skip nulls and re-request). */
export async function readYjsBodyById(
  ctx: QueryCtx,
  updateId: Id<'yjsUpdates'>,
): Promise<ArrayBuffer | null> {
  const body = await readYjsBodyRow(ctx, updateId);
  return body?.bytes ?? null;
}

/**
 * Read update bodies for a batch of ids up to `YJS_BYTES_BUDGET`.
 * Checks `byteLength` on metadata before reading blobs (falling back to body size
 * on legacy rows). Always serves at least one row so oversized rows remain readable.
 */
export async function readYjsBytesByIds(
  ctx: QueryCtx,
  ids: Array<Id<'yjsUpdates'>>,
  filter?: (row: Doc<'yjsUpdates'>) => Promise<boolean> | boolean,
): Promise<YjsBytesRow[]> {
  const results: YjsBytesRow[] = [];
  let total = 0;
  for (const id of ids) {
    const row = await ctx.db.get(id);
    if (!row) continue;
    if (filter && !(await filter(row))) continue;
    if (
      results.length > 0 &&
      row.byteLength !== undefined &&
      total + row.byteLength > YJS_BYTES_BUDGET
    ) {
      break;
    }
    const bytes = await readYjsBodyById(ctx, row._id);
    if (!bytes) continue;
    // Legacy rows without byteLength: enforce budget after reading.
    if (results.length > 0 && total + bytes.byteLength > YJS_BYTES_BUDGET) break;
    total += bytes.byteLength;
    results.push({
      _id: row._id,
      clientId: row.clientId,
      kind: row.kind,
      bytes,
    });
  }
  return results;
}

/** Delete one log row and its body. */
export async function deleteYjsRow(
  ctx: MutationCtx,
  id: Id<'yjsUpdates'>,
): Promise<void> {
  const body = await readYjsBodyRow(ctx, id);
  if (body) await ctx.db.delete(body._id);
  await ctx.db.delete(id);
}

/**
 * Bodies deleted per background sweep pass. Matches the chunk size used by
 * `src/collab/chunk.ts` and `daemon/core/src/backend_client.rs`.
 */
export const YJS_SWEEP_BATCH = 8;

/**
 * Drop a project's update metadata immediately so the log is empty to all
 * readers (`listIdsForProject`, run wrappers, Play, and `rebaseFramework`).
 * The orphaned body blobs are reclaimed asynchronously by `sweepOrphanBodies`.
 */
export async function deleteYjsMetasForProject(
  ctx: MutationCtx,
  projectId: Id<'projects'>,
): Promise<number> {
  const metas = await ctx.db
    .query('yjsUpdates')
    .withIndex('by_project', (q) => q.eq('projectId', projectId))
    .collect();
  for (const m of metas) await ctx.db.delete(m._id);
  return metas.length;
}

/**
 * Delete one page of orphaned body rows (those whose metadata row no longer exists).
 * Uses pagination because live rows are skipped and `.take()` would stall on them.
 */
export async function sweepOrphanBodies(
  ctx: MutationCtx,
  projectId: Id<'projects'>,
  cursor: string | null,
  batch: number = YJS_SWEEP_BATCH,
): Promise<{ done: boolean; cursor: string; deleted: number }> {
  const page = await ctx.db
    .query('yjsUpdateBodies')
    .withIndex('by_project', (q) => q.eq('projectId', projectId))
    .paginate({ cursor, numItems: batch });
  let deleted = 0;
  for (const body of page.page) {
    const meta = await ctx.db.get(body.updateId);
    if (meta) continue;
    await ctx.db.delete(body._id);
    deleted++;
  }
  return { done: page.isDone, cursor: page.continueCursor, deleted };
}

/** True if the project's log has more than `limit` rows (bounded `.take(limit + 1)`). */
export async function yjsRowCountAtLeast(
  ctx: QueryCtx,
  projectId: Id<'projects'>,
  limit: number,
): Promise<boolean> {
  const rows = await ctx.db
    .query('yjsUpdates')
    .withIndex('by_project', (q) => q.eq('projectId', projectId))
    .take(limit + 1);
  return rows.length > limit;
}

/**
 * When the project last changed before `time`, or `time` if that is not known.
 * Compaction merges rows into the oldest one, so the time of a merged row is
 * too early to use.
 */
export async function lastChangeBefore(
  ctx: QueryCtx,
  projectId: Id<'projects'>,
  time: number,
): Promise<number> {
  const last = await ctx.db
    .query('yjsUpdates')
    .withIndex('by_project', (q) => q.eq('projectId', projectId).lt('_creationTime', time))
    .order('desc')
    .first();
  return last && last.clientId !== COMPACTED ? last._creationTime : time;
}

/**
 * Log generation: id of the oldest metadata row, or null when empty.
 * Stable across compaction (which keeps the oldest row) and changes on full
 * resets (e.g. `rebaseFramework`), allowing writes from stale generations to be rejected.
 */
export async function readYjsGeneration(
  ctx: QueryCtx,
  projectId: Id<'projects'>,
): Promise<Id<'yjsUpdates'> | null> {
  const oldest = await ctx.db
    .query('yjsUpdates')
    .withIndex('by_project', (q) => q.eq('projectId', projectId))
    .order('asc')
    .first();
  return oldest ? oldest._id : null;
}

/**
 * Constant-size (`O(1)` index seeks, ~80 bytes wire payload) watermark for
 * reactive wakeup subscriptions so `WS /api/sync` observers never
 * re-serialize `O(N)` metadata rows per keystroke. Carries the generation so
 * observers also learn about resets.
 */
export async function readLatestYjsWatermarkForProject(
  ctx: QueryCtx,
  projectId: Id<'projects'>,
): Promise<{
  latestCreationTime: number;
  lastId: Id<'yjsUpdates'> | null;
  generation: Id<'yjsUpdates'> | null;
}> {
  const latest = await ctx.db
    .query('yjsUpdates')
    .withIndex('by_project', (q) => q.eq('projectId', projectId))
    .order('desc')
    .first();
  return {
    latestCreationTime: latest ? latest._creationTime : 0,
    lastId: latest ? latest._id : null,
    generation: await readYjsGeneration(ctx, projectId),
  };
}

/**
 * The project's whole document, or null if its log cannot be read in full. The
 * caller destroys it.
 */
export async function loadProjectDoc(
  ctx: QueryCtx,
  projectId: Id<'projects'>,
): Promise<Y.Doc | null> {
  const ids = (await readYjsMetasForProject(ctx, projectId)).map((m) => m._id);
  const rows = await readYjsBytesByIds(ctx, ids);
  if (rows.length < ids.length) return null;
  const doc = new Y.Doc();
  for (const row of rows) Y.applyUpdate(doc, new Uint8Array(row.bytes));
  return doc;
}

export function stateVectorOf(doc: Y.Doc): ArrayBuffer {
  return new Uint8Array(Y.encodeStateVector(doc)).buffer;
}

/**
 * Rewrite the log from `doc`'s current state so deleted content is purged from storage.
 * Keeps the first row's id (emptied) to preserve the log generation, and appends the
 * encoded state as a new row so lagging clients still receive it.
 */
export async function rewriteYjsLog(
  ctx: MutationCtx,
  projectId: Id<'projects'>,
  clientId: string,
  doc: Y.Doc,
): Promise<void> {
  const [head, ...rest] = await readYjsMetasForProject(ctx, projectId);
  for (const row of rest) await deleteYjsRow(ctx, row._id);
  const body = head && (await readYjsBodyRow(ctx, head._id));
  if (body) {
    const empty = new Y.Doc();
    const bytes = new Uint8Array(Y.encodeStateAsUpdate(empty)).buffer;
    empty.destroy();
    await ctx.db.patch(body._id, { bytes });
    await ctx.db.patch(head._id, { byteLength: bytes.byteLength });
  }
  const bytes = new Uint8Array(Y.encodeStateAsUpdate(doc)).buffer;
  await appendYjsRow(ctx, { projectId, clientId, bytes, kind: 'update' });
}
