import type { Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';

/**
 * Whether this deployment updates design systems from their repos. Local mode
 * (`LOCAL_SINGLE_USER=1`) does not: the user's folder is the source, and the
 * desktop daemon runs its dev server. Only a team server clones repos.
 */
export function repoUpdatesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.LOCAL_SINGLE_USER !== '1';
}

/**
 * Ask the team server to fetch the repo, publish it and start its dev server.
 * A new request replaces a running one: the worker ignores the result of an
 * attempt that is no longer current. Does nothing in Local mode. Returns
 * whether it queued an update.
 */
export async function queueRepoUpdate(
  ctx: Pick<MutationCtx, 'db'>,
  designSystemId: Id<'designSystems'>,
  userId: Id<'users'>,
  env: Record<string, string | undefined> = process.env,
): Promise<boolean> {
  if (!repoUpdatesEnabled(env)) return false;
  await ctx.db.patch(designSystemId, {
    repoUpdate: { status: 'queued', requestedAtMs: Date.now(), requestedBy: userId },
  });
  return true;
}
