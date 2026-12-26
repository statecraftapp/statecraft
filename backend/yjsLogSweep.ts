// Background sweep for orphaned `yjsUpdateBodies` rows.
// Project deletion/rebase drops metadata rows inline in `backend/lib/yjsLog.ts`
// and schedules this batched sweep to reclaim the body blobs asynchronously.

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
