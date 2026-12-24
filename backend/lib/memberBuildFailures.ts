import type { Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';

/**
 * Delete every member's recorded build failure for a design system. Call it
 * wherever a design system row is deleted, so no failure text outlives it.
 */
export async function deleteMemberBuildFailures(ctx: MutationCtx, designSystemId: Id<'designSystems'>) {
  const rows = await ctx.db
    .query('memberBuildFailures')
    .withIndex('by_design_system_user', (q) => q.eq('designSystemId', designSystemId))
    .collect();
  for (const r of rows) await ctx.db.delete(r._id);
}
