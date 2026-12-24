import { v } from '../server/runtime/values';
import { internal } from './_generated/api';
import { internalMutation, type MutationCtx } from './_generated/server';
import { CANCEL_REQUESTED, isTerminal, isWorkerHeld, type RunDoc } from './lib/runs';

// The one terminal-failure writer for a run row, whatever its kind.
//
// Callers: the boot sweep (`workerSession.startSession`), the worker's own
// crash and timeout report (`workerSession.failRun`), and each module's
// `cancel` for a row no worker is holding.
//
// Idempotent: a no-op if the row is already terminal, so it cannot overwrite a
// real success or failure.
//
// For a DS-import row spawned by a PR-review parent, the failure
// cascades to the parent's `dsBuildStatus`, so the parent's poll loop in
// `prReview/processRun.ts` stops waiting. It also schedules the DS-import
// completion notification.

/** Read a run row, or null if `runId` is not a `runs` id. */
export async function getRunRow(ctx: MutationCtx, runId: string): Promise<RunDoc | null> {
  const id = ctx.db.normalizeId('runs', runId);
  return id ? ctx.db.get(id) : null;
}

export interface FailRunOpts {
  reason: string;
  /** Written to `currentPhase`. Defaults to `failed`. */
  phase?: string;
  /** Skip the write unless the row is still on this attempt. */
  expectedAttemptId?: string;
}

/** Mark a run failed. Returns true if this call wrote the failure. */
export async function failRunRow(
  ctx: MutationCtx,
  row: RunDoc,
  opts: FailRunOpts,
): Promise<boolean> {
  if (isTerminal(row.status)) return false;
  if (opts.expectedAttemptId !== undefined && row.attemptId !== opts.expectedAttemptId) {
    return false;
  }
  const now = Date.now();
  const currentPhase = opts.phase ?? 'failed';

  if (row.kind !== 'dsImport') {
    await ctx.db.patch(row._id, {
      status: 'failed',
      currentPhase,
      lastError: opts.reason,
      updatedAt: now,
    });
    return true;
  }

  await ctx.db.patch(row._id, {
    status: 'failed',
    currentPhase,
    lastError: opts.reason,
    publishingClaimedAtMs: undefined,
    updatedAt: now,
  });
  await ctx.scheduler.runAfter(0, internal.dsImportNotify.reconcile, { runId: row._id });
  if (row.prReviewParentId) {
    const parent = await ctx.db.get(row.prReviewParentId);
    if (parent && parent.kind === 'prReview' && parent.status === 'building_ds') {
      await ctx.db.patch(row.prReviewParentId, {
        dsBuildStatus: 'failed',
        lastError: `Design system build failed: ${opts.reason}`,
        updatedAt: now,
      });
    }
  }
  return true;
}

export type CancelOutcome = 'noop' | 'requested' | 'cancelled' | 'reverted';

/**
 * A user's cancel, for any run kind.
 *
 *  - Terminal, `idle`, or already `cancel_requested`: nothing to do.
 *  - Held by the worker: set `cancel_requested`. The processor sees it at its
 *    next boundary and ends the run itself.
 *  - Not held by anyone (`queued`, `awaiting_pick`, an unclaimed DS publish):
 *    end it here, because no worker will ever look at it. A queued refinement
 *    goes back to `idle`, so the earlier result stays usable. An unclaimed
 *    publish goes back to `idle` awaiting confirmation. Anything else is failed
 *    with phase `cancelled`.
 */
export async function cancelRunRow(
  ctx: MutationCtx,
  row: RunDoc,
): Promise<CancelOutcome> {
  if (isTerminal(row.status)) return 'noop';
  if (row.status === 'idle' || row.status === CANCEL_REQUESTED) return 'noop';
  const now = Date.now();

  if (isWorkerHeld(row)) {
    await ctx.db.patch(row._id, { status: CANCEL_REQUESTED, updatedAt: now });
    return 'requested';
  }

  if (row.status === 'queued' && row.currentPhase === 'refinement_queued') {
    await ctx.db.patch(row._id, {
      status: 'idle',
      currentPhase: 'refinement_cancelled',
      updatedAt: now,
    });
    return 'reverted';
  }

  if (row.kind === 'dsImport' && row.status === 'publishing') {
    if (!row.prReviewParentId && row.generatedManifest) {
      await ctx.db.patch(row._id, {
        status: 'idle',
        currentPhase: 'awaiting_publish_confirmation',
        updatedAt: now,
      });
      return 'reverted';
    }
  }

  await failRunRow(ctx, row, { reason: 'Cancelled.', phase: 'cancelled' });
  return 'cancelled';
}

// Operator tool: `npx backend run runFailure:markRunFailed '{...}'`.
export const markRunFailed = internalMutation({
  args: {
    runId: v.string(),
    reason: v.string(),
    phase: v.optional(v.string()),
  },
  handler: async (ctx, { runId, reason, phase }) => {
    const row = await getRunRow(ctx, runId);
    if (!row) return { failed: false };
    return { failed: await failRunRow(ctx, row, { reason, phase }) };
  },
});
