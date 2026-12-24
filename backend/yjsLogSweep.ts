// Background collection of orphaned `yjsUpdateBodies` rows.
//
// A project's log is dropped in two halves (see `backend/lib/yjsLog.ts`): the
// metadata rows go inline, immediately, because they are ~150 bytes each and
// deleting them makes the log gone for every reader; the bodies are left
// orphaned and collected here. Deleting a body requires reading it and Backend
// caps one execution at 16 MB of reads, so a large log cannot be deleted in a
// single mutation. Before issue #266 that made a project too big to open also
// too big to delete or rebase.

import { v } from '../server/runtime/values';
import { internalMutation } from './_generated/server';
import { internal } from './_generated/api';
import { sweepOrphanBodies } from './lib/yjsLog';

export const sweepProject = internalMutation({
  args: {
    projectId: v.id('projects'),
    cursor: v.optional(v.string()),
  },
  handler: async (ctx, { projectId, cursor }) => {
    const result = await sweepOrphanBodies(ctx, projectId, cursor ?? null);
    if (!result.done) {
      await ctx.scheduler.runAfter(0, internal.yjsLogSweep.sweepProject, {
        projectId,
        cursor: result.cursor,
      });
    }
    return result;
  },
});
