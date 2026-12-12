import type { Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';

/**
 * Ask the team server to fetch the repo, publish it and start its dev server.
 * A new request replaces a running one: the worker ignores the result of an
 * attempt that is no longer current.
 */
export async function queueRepoUpdate(ctx: MutationCtx, designSystemId: Id<'designSystems'>, userId: Id<'users'>) {
  await ctx.db.patch(designSystemId, {
    repoUpdate: { status: 'queued', requestedAtMs: Date.now(), requestedBy: userId },
  });
}
