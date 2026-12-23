// The worker's session with Convex.
//
// Statecraft runs exactly one agent worker, as a child of the local stack, on
// the same host as the backend. When it starts, any run it was holding belongs
// to a process that no longer exists. `startSession` fails those runs, so none
// is left showing a climbing timer. It requeues nothing, because several kinds
// have side effects (a pull request, an issue, a publish, a comment) that a
// second attempt would repeat.
//
// `failRun` is how the worker ends a run whose processor threw outside its own
// error handling, or ran past its time limit.
//
// See `.claude/docs/run-lifecycle.md`.

import { v } from '../server/runtime/values';
import { mutation, query, type MutationCtx } from './_generated/server';
import { peekWorkerToken, requireWorkerToken, deleteRunTokens } from './serviceTokens';
import { CANCEL_REQUESTED, WORKER_OWNED, type RunKind } from './lib/runs';
import { failRunRow, getRunRow } from './runFailure';
import type { Doc } from './_generated/dataModel';

// Rows failed per call. The worker calls again while `more` is true.
const SWEEP_BATCH = 100;

const RESTART_REASON = 'Statecraft restarted while this run was in progress.';

// The rows of one kind in one status. Worker-held statuses are per kind
// (`WORKER_OWNED` in lib/runs.ts), so the sweep walks kind by kind. An
// unclaimed DS publish (`publishing` with no `publishingClaimedAtMs`) is
// waiting for a worker, not held by one, so it is skipped.
async function runsInStatus(
  ctx: MutationCtx,
  kind: RunKind,
  status: string,
  limit: number,
): Promise<Doc<'runs'>[]> {
  let q = ctx.db
    .query('runs')
    .withIndex('by_status_kind', (idx) =>
      idx.eq('status', status as Doc<'runs'>['status']).eq('kind', kind),
    );
  if (kind === 'dsImport' && status === 'publishing') {
    q = q.filter((f) => f.neq(f.field('publishingClaimedAtMs'), undefined));
  }
  // A run the user's coding agent carries out was never held by a worker.
  if (kind === 'dsImport' || kind === 'journeyImport') {
    q = q.filter((f) => f.eq(f.field('codingAgent'), undefined));
  }
  return q.take(limit);
}

/** Every (kind, status) the boot sweep visits. */
function sweepTargets(): Array<{ kind: RunKind; status: string }> {
  const out: Array<{ kind: RunKind; status: string }> = [];
  for (const kind of Object.keys(WORKER_OWNED) as RunKind[]) {
    for (const status of [...WORKER_OWNED[kind], CANCEL_REQUESTED]) {
      out.push({ kind, status });
    }
  }
  return out;
}

/**
 * Fail every run left in a worker-held status by the previous worker process.
 * Bounded per call; returns `more: true` when the worker should call again.
 */
export const startSession = mutation({
  args: { serviceToken: v.string() },
  handler: async (ctx, { serviceToken }) => {
    await requireWorkerToken(ctx, serviceToken);
    let budget = SWEEP_BATCH;
    // No run is held, so no run token is in use.
    budget -= await deleteRunTokens(ctx, budget);
    let failed = 0;
    let cancelled = 0;
    for (const { kind, status } of sweepTargets()) {
      if (budget <= 0) return { failed, cancelled, more: true };
      const rows = await runsInStatus(ctx, kind, status, budget);
      for (const row of rows) {
        const isCancel = status === CANCEL_REQUESTED;
        const wrote = await failRunRow(ctx, row, {
          reason: isCancel ? 'Cancelled.' : RESTART_REASON,
          phase: isCancel ? 'cancelled' : 'worker_restarted',
        });
        if (wrote) {
          if (isCancel) cancelled += 1;
          else failed += 1;
        }
        budget -= 1;
      }
    }
    if (failed + cancelled > 0) {
      console.warn('[workerSession] ended runs left by the previous worker', { failed, cancelled });
    }
    return { failed, cancelled, more: false };
  },
});

/**
 * End a run the worker can no longer finish: its processor threw outside its
 * own error handling, or ran past its time limit. Fenced on `expectedAttemptId`
 * when given, so a report about an old attempt cannot fail a newer one.
 */
export const failRun = mutation({
  args: {
    serviceToken: v.string(),
    runId: v.string(),
    reason: v.string(),
    phase: v.optional(v.string()),
    expectedAttemptId: v.optional(v.string()),
  },
  handler: async (ctx, { serviceToken, runId, reason, phase, expectedAttemptId }) => {
    await requireWorkerToken(ctx, serviceToken);
    const row = await getRunRow(ctx, runId);
    if (!row) return { failed: false };
    const failed = await failRunRow(ctx, row, {
      reason,
      phase: phase ?? 'worker_crashed',
      expectedAttemptId,
    });
    return { failed };
  },
});

/**
 * A run's status, or null when the run does not exist. In Local mode the
 * worker uses this to find build folders left by runs that have ended.
 */
export const runStatus = query({
  args: { serviceToken: v.string(), runId: v.string() },
  handler: async (ctx, { serviceToken, runId }): Promise<string | null> => {
    await peekWorkerToken(ctx, serviceToken);
    const id = ctx.db.normalizeId('runs', runId);
    return (id ? await ctx.db.get(id) : null)?.status ?? null;
  },
});
