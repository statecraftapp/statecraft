// A project in Trash keeps its row and its content. Everything that lists,
// opens or works on projects must leave it out, so read projects through here.
// `scripts/check-live-project-guard.ts` fails on a read that does not.
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';

export function isLive(project: Doc<'projects'>): boolean {
  return project.trashedAt === undefined;
}

/** The project, or null if it is in Trash or does not exist. */
export async function getLiveProject(
  ctx: QueryCtx | MutationCtx,
  projectId: Id<'projects'>,
): Promise<Doc<'projects'> | null> {
  // includes-trash: this is the check itself.
  const project = await ctx.db.get(projectId);
  return project && isLive(project) ? project : null;
}

/** A workspace's projects, without those in Trash. */
export async function liveProjectsIn(
  ctx: QueryCtx | MutationCtx,
  workspaceId: Id<'workspaces'>,
): Promise<Doc<'projects'>[]> {
  return ctx.db
    // includes-trash: the index leaves them out.
    .query('projects')
    .withIndex('by_workspace_trashed', (q) =>
      q.eq('workspaceId', workspaceId).eq('trashedAt', undefined),
    )
    .collect();
}

/** The pending edit for a component. An edit in Trash is not pending. */
export async function liveComponentProject(
  ctx: QueryCtx | MutationCtx,
  designSystemId: Id<'designSystems'>,
  componentName: string,
): Promise<Doc<'projects'> | null> {
  const rows = await ctx.db
    // includes-trash: filtered below.
    .query('projects')
    .withIndex('by_component', (q) =>
      q
        .eq('componentContext.designSystemId', designSystemId)
        .eq('componentContext.componentName', componentName),
    )
    .collect();
  return rows.find(isLive) ?? null;
}
