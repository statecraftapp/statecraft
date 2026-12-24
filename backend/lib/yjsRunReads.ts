// Shared Y.Doc hydration reads for the worker-facing run queries. Three run
// families read a project's `yjsUpdates` out of Backend: journey-import (its own
// `run.projectId`, nullable), proposal (`run.sourceProjectId`), and export
// (`run.projectId`). All three list the update ids in creation order, then
// fetch the bytes in chunks so no single Backend query trips the 16 MB
// per-execution read limit (a heavily-edited project would throw "Too many
// bytes read" on an all-at-once fetch).
//
// The per-module query wrappers keep their own service-token gate and their own
// `run → projectId` resolution (journey-import returns [] for a null
// projectId). This module owns the invariants that were triplicated: the
// creation-order sort, the 15 MB running cap, and the cross-project scoping
// guard that keeps bytes from leaking across projects.

import type { QueryCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { throwAppError } from './appErrors';
import { readYjsBytesByIds, readYjsMetasForProject } from './yjsLog';

/**
 * Which project this read is for, given a run that owns either one project or a
 * covered set of them (a collective component handoff, issue #164).
 *
 * `requested` absent means "the run's own project", the ordinary single-project
 * case. When present it must appear in `covered`. That check is the only thing
 * standing between a run id and any project in the database, so it guards rather
 * than looks up. A collective run must always name the project it wants; there
 * is no sensible default when a run covers several.
 */
export function resolveRunProjectId(
  own: Id<'projects'> | undefined,
  covered: Array<{ projectId: Id<'projects'> }> | undefined,
  requested: Id<'projects'> | undefined,
): Id<'projects'> {
  if (!requested) {
    if (own) return own;
    throwAppError('VALIDATION', {
      message: 'This run covers several projects — name the one to read.',
    });
  }
  if (own && requested === own) return requested;
  if (covered?.some((c) => c.projectId === requested)) return requested;
  throwAppError('FORBIDDEN_ROLE', { message: 'That project is not covered by this run.' });
}

export async function readYjsIdsForProject(
  ctx: QueryCtx,
  projectId: Id<'projects'>,
): Promise<Array<{ _id: Id<'yjsUpdates'>; _creationTime: number; kind: 'update' | 'snapshot' }>> {
  // Metadata only; the bytes live in `yjsUpdateBodies` (issue #266). This used
  // to `.collect()` whole documents with the blob still inline, so listing a
  // large project's ids read its entire history and tripped the 16 MB cap
  // before any chunked fetch could help. The helper preserves creation order,
  // which snapshot-then-update apply ordering depends on.
  const metas = await readYjsMetasForProject(ctx, projectId);
  return metas.map((m) => ({ _id: m._id, _creationTime: m._creationTime, kind: m.kind }));
}

export async function readYjsBytesForProject(
  ctx: QueryCtx,
  projectId: Id<'projects'>,
  ids: Array<Id<'yjsUpdates'>>,
): Promise<Array<{ _id: Id<'yjsUpdates'>; kind: 'update' | 'snapshot'; bytes: ArrayBuffer }>> {
  // Scope to this run's project so bytes never leak across projects.
  const rows = await readYjsBytesByIds(ctx, ids, (row) => row.projectId === projectId);
  return rows.map((r) => ({ _id: r._id, kind: r.kind, bytes: r.bytes }));
}
