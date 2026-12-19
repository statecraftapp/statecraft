// Background deletion of agent runs and their transcripts, for a deleted
// project or a deleted workspace.
//
// `deleteProjectCascade` schedules `sweepProject`, which finds runs through
// `runs.by_project` (the kinds that carry `projectId`: figma import, trace,
// component import, export, journey import). `cascadeDeleteWorkspace` schedules
// `sweepWorkspace`, which finds every run of the workspace through
// `runs.by_workspace`. Account deletion reaches runs only through
// `cascadeDeleteWorkspace`. A run is deleted once its `runTurns` are gone, a
// bounded batch per call.
//
// A run the worker is still holding is not deleted. Every processor stops on
// `status === 'cancel_requested'`, so deleting a held export or proposal
// outright would let it carry on and open its pull request or issue anyway.
// Instead the sweep requests a cancel (`runFailure.cancelRunRow`), leaves the
// row, and comes back every `HELD_RETRY_MS` until the worker has ended it. The
// worker's own time limit (at most 120 minutes) or the next boot sweep always
// ends a held row, so after `MAX_HELD_PASSES` the sweep deletes whatever is
// left: no worker is running it.

import { v, type Infer } from '../server/runtime/values';
import { internalMutation, type MutationCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { CANCEL_REQUESTED, isWorkerHeld } from './lib/runs';
import { cancelRunRow } from './runFailure';
import { deleteLocalAgentHandoff } from './localAgentTasks';

// Documents deleted per call, and runs read per page.
const RUN_SWEEP_BUDGET = 500;
const RUN_SWEEP_BATCH = 50;

const HELD_RETRY_MS = 60_000;
// 3 hours of passes, past the longest per-kind time limit.
const MAX_HELD_PASSES = 180;

const passArgs = {
  cursor: v.optional(v.string()),
  // A held run was seen earlier in this pass.
  heldSeen: v.optional(v.boolean()),
  pass: v.optional(v.number()),
};
const _passValidator = v.object(passArgs);
type Pass = Infer<typeof _passValidator>;

type Scope =
  | { kind: 'project'; projectId: Id<'projects'> }
  | { kind: 'workspace'; workspaceId: Id<'workspaces'> };

function pageOf(ctx: MutationCtx, scope: Scope, cursor: string | undefined) {
  const opts = { cursor: cursor ?? null, numItems: RUN_SWEEP_BATCH };
  return scope.kind === 'project'
    ? ctx.db
        .query('runs')
        .withIndex('by_project', (q) => q.eq('projectId', scope.projectId))
        .paginate(opts)
    : ctx.db
        .query('runs')
        .withIndex('by_workspace', (q) => q.eq('workspaceId', scope.workspaceId))
        .paginate(opts);
}

async function reschedule(ctx: MutationCtx, scope: Scope, delayMs: number, next: Pass) {
  if (scope.kind === 'project') {
    await ctx.scheduler.runAfter(delayMs, internal.runSweep.sweepProject, {
      projectId: scope.projectId,
      ...next,
    });
  } else {
    await ctx.scheduler.runAfter(delayMs, internal.runSweep.sweepWorkspace, {
      workspaceId: scope.workspaceId,
      ...next,
    });
  }
}

async function sweep(ctx: MutationCtx, scope: Scope, { cursor, heldSeen, pass }: Pass) {
  const passNo = pass ?? 0;
  const force = passNo >= MAX_HELD_PASSES;
  let held = heldSeen ?? false;
  let budget = RUN_SWEEP_BUDGET;

  const page = await pageOf(ctx, scope, cursor);

  for (const run of page.page) {
    if (!force && isWorkerHeld(run)) {
      if (run.status !== CANCEL_REQUESTED) await cancelRunRow(ctx, run);
      held = true;
      continue;
    }
    const turns = await ctx.db
      .query('runTurns')
      .withIndex('by_run', (q) => q.eq('runId', run._id))
      .take(budget);
    for (const turn of turns) await ctx.db.delete(turn._id);
    budget -= turns.length;
    if (budget > 0) {
      await deleteLocalAgentHandoff(ctx, run._id);
      await ctx.db.delete(run._id);
      budget -= 1;
    }
    if (budget <= 0) {
      // Same page again. Deleted rows do not come back, and a held row seen
      // twice is a no-op the second time.
      await reschedule(ctx, scope, 0, { cursor, heldSeen: held, pass: passNo });
      return;
    }
  }

  if (!page.isDone) {
    await reschedule(ctx, scope, 0, {
      cursor: page.continueCursor,
      heldSeen: held,
      pass: passNo,
    });
    return;
  }
  if (held) {
    await reschedule(ctx, scope, HELD_RETRY_MS, { pass: passNo + 1 });
  }
}

export const sweepProject = internalMutation({
  args: { projectId: v.id('projects'), ...passArgs },
  handler: (ctx, { projectId, ...pass }) => sweep(ctx, { kind: 'project', projectId }, pass),
});

export const sweepWorkspace = internalMutation({
  args: { workspaceId: v.id('workspaces'), ...passArgs },
  handler: (ctx, { workspaceId, ...pass }) =>
    sweep(ctx, { kind: 'workspace', workspaceId }, pass),
});
