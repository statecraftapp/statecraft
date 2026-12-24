// The collaborative-doc update log: `yjsUpdates` (metadata) + `yjsUpdateBodies`
// (the bytes). Every insert, byte-read and delete goes through this module.
//
// Why the split (issue #266): `listIdsForProject` returns metadata but its
// handler `.collect()`s whole documents, and Backend charges bytes read rather
// than bytes returned. With the blob inline, listing a project's update ids read
// its entire history, so a heavily-edited project crossed the 16 MB
// per-execution cap and became unopenable in the editor, unsyncable by the
// daemon, and undeletable. Ten separate call sites did that same unbounded
// `.collect()`; moving the bytes off the row fixes all of them at once, and
// fixes already-installed daemon binaries the moment it deploys.
//
// Why one module: the previous side-table split (`designSystemBodies`) drifted
// because a second hand-rolled copy of the write path forgot a table. A site
// that writes the metadata row but not the body would serve empty updates with
// no error, far from the cause. `scripts/check-yjs-log-guard.ts` enforces that
// nothing outside this file touches either table
// directly, which is the only defence that catches a site added later.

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

/**
 * Defensive ceiling on total bytes returned by one byte-read call.
 *
 * Callers chunk their id lists (8 ids per call — `src/collab/chunk.ts`,
 * `daemon/core/src/backend_client.rs`) and each body is up to `MAX_ROW_BYTES`
 * (12 MiB), so 128 MiB comfortably accommodates a full 8-row chunk while still
 * bounding an unchunked caller to a re-fetchable response.
 */
export const YJS_BYTES_BUDGET = 128 * 1024 * 1024;

/**
 * Ceiling on a compacted row (12 MiB).
 *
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

/**
 * Sampling rate for the append-time compaction trigger: roughly one check per
 * this many appends. Sampling rather than a denormalised row count on the
 * `projects` row, which would patch a hot document on every append and produce
 * OCC conflicts on the interactive editing path.
 */
export const TRIGGER_SAMPLE_RATE = 64;

// These live here rather than in `backend/yjsCompaction.ts` so the append path
// can read them without the two modules importing each other. `yjsCompaction`
// re-exports them.

/**
 * Append one update to a project's log.
 *
 * Writes the metadata row and its body as one transaction, and records
 * `byteLength` on the metadata row so readers can budget without touching a
 * blob. Returns the metadata id, which is the log's stable identity: clients
 * hold these ids across calls (`getBytes({ids})`) and the ids must survive
 * compaction, which is why the durable ids live on the metadata table rather
 * than the body table.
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
  // A component edit records when its content changed on its own row. The
  // log's times do not do: compaction merges rows into the oldest one. Only
  // component edits are patched, so other projects' rows stay cold.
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

/**
 * Occasionally check whether this project's log needs compacting.
 *
 * Sampled rather than checked on every append: the check is cheap but not free,
 * and the alternative, a denormalised row count on the `projects` row, would
 * patch a hot document on every keystroke-driven append and produce OCC
 * conflicts on the interactive editing path.
 *
 * `Math.random()` is deterministic per execution in Backend and legal in a
 * mutation (verified). Sampling only delays compaction; the cron in
 * `backend/crons.ts` is the backstop for a project that stops being edited just
 * under the sample rate.
 */
async function maybeScheduleCompaction(
  ctx: MutationCtx,
  projectId: Id<'projects'>,
): Promise<void> {
  if (Math.random() >= 1 / TRIGGER_SAMPLE_RATE) return;
  if (!(await yjsRowCountAtLeast(ctx, projectId, COMPACT_TRIGGER_ROWS))) return;
  await ctx.scheduler.runAfter(0, internal.yjsCompaction.compactProject, { projectId });
}

/**
 * Does this project's log have any rows at all?
 *
 * The seed paths use this to decide whether to write a bootstrap snapshot, so it
 * runs on projects whose log may be enormous. `.first()` reads one metadata row
 * and nothing else, which holds only because the bytes left the row.
 */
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
 * Metadata for a project's log, oldest first.
 *
 * `since` is an exclusive lower bound on `_creationTime`; the `by_project` index
 * doubles as `(projectId, _creationTime)` under Backend's auto-append rule, so
 * the same index serves both the bounded and unbounded scan. Sorted explicitly
 * because apply order is causal order, which `snapshot`-then-`update`
 * sequencing depends on.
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

/**
 * The body row for an update id, or null.
 *
 * The single place either table is addressed by update id. Compaction needs the
 * row itself (it patches the bytes in place), everything else needs only the
 * bytes, so both spellings exist rather than one caller reaching past the other.
 */
export async function readYjsBodyRow(
  ctx: QueryCtx,
  updateId: Id<'yjsUpdates'>,
): Promise<Doc<'yjsUpdateBodies'> | null> {
  return await ctx.db
    .query('yjsUpdateBodies')
    .withIndex('by_update', (q) => q.eq('updateId', updateId))
    .unique();
}

/**
 * The bytes for one update id.
 *
 * Returns null when the body row does not exist, either a row mid-write or one
 * a missed delete site orphaned. Callers skip nulls rather than throwing: a
 * short read is already the contract (every caller re-requests unreturned ids),
 * whereas a throw would take down the whole project load.
 */
export async function readYjsBodyById(
  ctx: QueryCtx,
  updateId: Id<'yjsUpdates'>,
): Promise<ArrayBuffer | null> {
  const body = await readYjsBodyRow(ctx, updateId);
  return body?.bytes ?? null;
}

/**
 * Bytes for a batch of ids, budget-enforced.
 *
 * `filter` scopes the batch. Callers that know which project the ids must
 * belong to pass a predicate, so a caller mixing in another project's ids gets
 * them dropped rather than served.
 *
 * The budget is checked against `byteLength` on the metadata row before the body
 * is read, so an oversized batch costs metadata reads rather than blobs. Rows
 * predating the backfill have no `byteLength` and fall back to measuring the
 * body after reading it, which is what the old code did for every row.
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
    // Stop before we'd exceed the budget, using the metadata row's size hint so
    // an oversized batch costs metadata reads rather than blobs. Callers treat
    // unreturned ids as "not yet fetched" and re-request them on a later poll.
    // Never truncate to nothing: one oversized row must still be served, or it
    // could never be read at all.
    if (
      results.length > 0 &&
      row.byteLength !== undefined &&
      total + row.byteLength > YJS_BYTES_BUDGET
    ) {
      break;
    }
    const bytes = await readYjsBodyById(ctx, row._id);
    if (!bytes) continue;
    // Rows predating the `byteLength` backfill have no hint, so fall back to
    // measuring after the read, as every row used to do.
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
 * Bodies read per sweep pass. A body is <= ~1 MB and must be read to be
 * deleted (Backend has no id-only scan), so a pass reads at most ~8 MB, well
 * under the 16 MB cap this whole change exists to respect. Matches the chunk
 * size every other yjs byte path already uses (`src/collab/chunk.ts`,
 * `daemon/core/src/backend_client.rs`).
 */
export const YJS_SWEEP_BATCH = 8;

/**
 * Drop a project's whole log as clients see it, immediately.
 *
 * Only the metadata rows are deleted here. That is enough to make the log gone
 * for every reader, since `listIdsForProject`, the run wrappers and Play all
 * list metadata and fetch bytes by id, and it is affordable inline because
 * metadata rows are ~150 bytes. The bodies are left behind as orphans for
 * `sweepOrphanBodies` to collect in the background.
 *
 * Splitting it this way lets a large log be reset at all. Deleting the bodies
 * inline would need to read every one of them, which is the 16 MB failure that
 * made a too-big-to-open project also too big to delete or rebase. It also keeps
 * `rebaseFramework`'s semantics intact: the old log is invisible the instant the
 * mutation commits, so a client reloading afterwards applies the fresh seed
 * alone rather than merging the content the rebase was undoing.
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
 * Collect body rows whose metadata row is gone, one bounded page per call.
 *
 * A body is garbage exactly when its parent is gone, so this needs no "except
 * these ids" argument. `rebaseFramework` deletes the old metadata and inserts a
 * fresh seed in the same transaction, and the seed's body is kept because the
 * seed's metadata row exists.
 *
 * Paginated rather than repeatedly `.take()`-ing, because live bodies are
 * skipped rather than deleted, so a take-based loop would re-read the same live
 * prefix forever.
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

/**
 * Is this project's log over `limit` rows?
 *
 * `.take(limit + 1)` rather than a count: Backend has no count, and this must not
 * degrade into the full scan the split exists to avoid. Metadata rows are ~150
 * bytes, so even a large limit is cheap.
 */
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
 * The log's generation: the id of its oldest metadata row, or null when empty.
 *
 * Compaction merges rows into a surviving head row and never deletes the
 * oldest row, so the generation is stable across compaction. A reset
 * (`rebaseFramework`, or anything that drops the whole log and reseeds it)
 * replaces the oldest row, so the generation changes. Clients record the
 * generation they hydrated from, and writes stamped with an older generation
 * are refused, so content from before a reset can never be merged back in.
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

/** Which changes `doc` holds, as bytes that can be stored. */
export function stateVectorOf(doc: Y.Doc): ArrayBuffer {
  return new Uint8Array(Y.encodeStateVector(doc)).buffer;
}

/**
 * Replace the log with `doc` as it is now, so text deleted from it is gone from
 * the database. Merging rows keeps deleted text, and encoding the document does
 * not. The first row keeps its ID, because a new one tells clients that the
 * project was reset. The new last row holds everything, so a client that had
 * not read the removed rows still gets them.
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
