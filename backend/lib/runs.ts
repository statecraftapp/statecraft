// Typed access to the unified `runs` table.
//
// `Doc<'runs'>` is a union of one arm per kind. Everything here takes a `kind`
// and hands back that kind's arm, so a module never reads a field off the
// wrong shape. The arms are defined in `../runFields.ts`.
//
// Each per-kind module (`figmaImports.ts`, ...) stays the public facade for its
// kind and uses these helpers for the row and its transcript. The cross-kind
// writers (`runFailure.failRunRow` / `cancelRunRow`, the boot sweep in
// `workerSession.ts`, the claim in `workerClaims.ts`) read `row.kind`.

import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { throwAppError } from './appErrors';
import { getLiveProject } from './liveProject';

export type RunDoc = Doc<'runs'>;
export type RunKind = RunDoc['kind'];
export type RunOf<K extends RunKind> = Extract<RunDoc, { kind: K }>;
export type RunStatusOf<K extends RunKind> = RunOf<K>['status'];

/** Fields a caller may patch. `kind` is fixed at insert. */
export type RunPatch<K extends RunKind> = Partial<
  Omit<RunOf<K>, '_id' | '_creationTime' | 'kind'>
>;

/** The `resource` name each kind reports in an AppError. */
export const RUN_RESOURCE: Record<RunKind, string> = {
  figmaImport: 'figma-import',
  trace: 'trace',
  componentImport: 'component-import',
  previewBuild: 'preview-build',
  proposal: 'proposal',
  export: 'export',
  journeyImport: 'journey-import',
  dsImport: 'design-system-import',
  prReview: 'pr-review',
};

/**
 * Statuses in which the worker is holding a row of this kind. A row in one of
 * these when the worker starts was left by the previous worker process, and the
 * boot sweep fails it. `queued`, `idle` and `awaiting_pick` are never listed.
 * `cancel_requested` is treated as worker-held everywhere, so it is not
 * repeated here. See `ARCHITECTURE.md`.
 */
export const WORKER_OWNED: { [K in RunKind]: readonly RunStatusOf<K>[] } = {
  figmaImport: ['surveying', 'building'],
  trace: ['capturing', 'building'],
  componentImport: ['building'],
  previewBuild: ['building'],
  proposal: ['cloning_repo', 'reading_project', 'generating', 'publishing_issue'],
  export: ['cloning_repo', 'reading_project', 'generating', 'verifying', 'opening_pr'],
  journeyImport: ['surveying', 'building'],
  // `publishing` is worker-held only once claimed (`publishingClaimedAtMs`).
  // `isWorkerHeld` applies that rule.
  dsImport: ['analyzing', 'building', 'publishing'],
  prReview: ['cloning_repo', 'surveying', 'building_ds', 'rendering'],
};

/** Which service-token scope the worker needs to act on a run of this kind. */
export const WORKER_SCOPE: Record<RunKind, 'journey:run' | 'prreview:run'> = {
  figmaImport: 'journey:run',
  trace: 'journey:run',
  componentImport: 'journey:run',
  previewBuild: 'journey:run',
  proposal: 'journey:run',
  export: 'journey:run',
  journeyImport: 'journey:run',
  dsImport: 'journey:run',
  prReview: 'prreview:run',
};

/** The cancellation status every run kind shares. */
export const CANCEL_REQUESTED = 'cancel_requested';

/**
 * What a worker's `getRunStatus` poll returns for a run that no longer exists.
 * A run is deleted only when its project or workspace is, so a processor that
 * finds its row gone stops at its next boundary, as it does on a cancel,
 * rather than carrying on to open a pull request or issue.
 */
export const VANISHED_RUN_STATUS = {
  status: CANCEL_REQUESTED,
  queuedCount: 0,
} as const;

/**
 * Is the worker holding this row right now?
 *
 * Never, for a run the user's coding agent is carrying out.
 * A DS-import row in `publishing` is worker-held only when
 * `publishingClaimedAtMs` is set. Without it the row is waiting to be claimed.
 * `cancel_requested` is set only on worker-held rows, so it counts as held.
 */
export function isWorkerHeld(row: RunDoc): boolean {
  if (isCodingAgentRun(row)) return false;
  if (row.status === CANCEL_REQUESTED) return true;
  const held: readonly string[] = WORKER_OWNED[row.kind];
  if (!held.includes(row.status)) return false;
  if (row.kind === 'dsImport' && row.status === 'publishing') {
    return row.publishingClaimedAtMs !== undefined;
  }
  return true;
}

/**
 * Is the user's own coding agent carrying out this run, in place of the
 * worker? The worker never claims, holds or sweeps such a run. See
 * `backend/agentRuns.ts`.
 */
export function isCodingAgentRun(row: RunDoc): boolean {
  return (row.kind === 'dsImport' || row.kind === 'journeyImport') && row.codingAgent !== undefined;
}

export function isTerminal(status: string): boolean {
  return status === 'done' || status === 'failed';
}

export function isRunOfKind<K extends RunKind>(
  row: RunDoc | null | undefined,
  kind: K,
): row is RunOf<K> {
  return !!row && row.kind === kind;
}

/** The run, or null if it does not exist or is another kind. */
export async function getRunOfKind<K extends RunKind>(
  ctx: QueryCtx,
  runId: Id<'runs'>,
  kind: K,
): Promise<RunOf<K> | null> {
  const row = await ctx.db.get(runId);
  return isRunOfKind(row, kind) ? row : null;
}

/** As `getRunOfKind`, but throws NOT_FOUND instead of returning null. */
export async function requireRunOfKind<K extends RunKind>(
  ctx: QueryCtx,
  runId: Id<'runs'>,
  kind: K,
): Promise<RunOf<K>> {
  const row = await getRunOfKind(ctx, runId, kind);
  if (!row) throwAppError('NOT_FOUND', { resource: RUN_RESOURCE[kind] });
  return row;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type RunInsert = DistributiveOmit<RunDoc, '_id' | '_creationTime'>;

export async function insertRun<K extends RunKind>(
  ctx: MutationCtx,
  row: Omit<RunOf<K>, '_id' | '_creationTime'>,
): Promise<Id<'runs'>> {
  // `Omit` over the union is not distributive, so the arm is cast to the
  // insert type here rather than at each call site.
  return ctx.db.insert('runs', row as RunInsert);
}

/**
 * Patch a run with fields of its own kind. The caller has read the row as
 * `RunOf<K>`, so `kind` is only here to type the patch.
 */
export async function patchRun<K extends RunKind>(
  ctx: MutationCtx,
  runId: Id<'runs'>,
  _kind: K,
  patch: RunPatch<K>,
): Promise<void> {
  await ctx.db.patch(runId, patch as Partial<RunDoc>);
}

/**
 * Refuse a project from another workspace. The worker can set a run's project,
 * and the run's token then reads and writes that project.
 */
export async function requireProjectInRunWorkspace(
  ctx: QueryCtx,
  run: Pick<RunDoc, 'workspaceId'>,
  projectId: Id<'projects'>,
): Promise<void> {
  const project = await getLiveProject(ctx, projectId);
  if (project?.workspaceId !== run.workspaceId) {
    throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'project' });
  }
}

/** A workspace's runs of one kind, newest first. */
export async function listWorkspaceRuns<K extends RunKind>(
  ctx: QueryCtx,
  workspaceId: Id<'workspaces'>,
  kind: K,
  limit: number,
): Promise<RunOf<K>[]> {
  const rows = await ctx.db
    .query('runs')
    .withIndex('by_workspace_kind', (q) => q.eq('workspaceId', workspaceId).eq('kind', kind))
    .order('desc')
    .take(limit);
  return rows as RunOf<K>[];
}

export function newAttemptId(now: number): string {
  return `att_${now}_${Math.random().toString(36).slice(2, 10)}`;
}

// ── Transcript ───────────────────────────────────────────────────────────────

export type RunTurnInput = Pick<Doc<'runTurns'>, 'turnIndex' | 'role' | 'content' | 'kind'>;

export async function appendRunTurn(
  ctx: MutationCtx,
  runId: Id<'runs'>,
  turn: RunTurnInput,
): Promise<void> {
  await ctx.db.insert('runTurns', { runId, ...turn, ts: Date.now() });
}

/** A run's transcript in `turnIndex` order. */
export async function listRunTurns(ctx: QueryCtx, runId: Id<'runs'>): Promise<Doc<'runTurns'>[]> {
  return ctx.db
    .query('runTurns')
    .withIndex('by_run', (q) => q.eq('runId', runId))
    .order('asc')
    .collect();
}

/** The highest `turnIndex` written so far, or -1. */
export async function lastRunTurnIndex(ctx: QueryCtx, runId: Id<'runs'>): Promise<number> {
  const last = await ctx.db
    .query('runTurns')
    .withIndex('by_run', (q) => q.eq('runId', runId))
    .order('desc')
    .first();
  return last?.turnIndex ?? -1;
}
