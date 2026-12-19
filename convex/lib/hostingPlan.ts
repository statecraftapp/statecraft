import type { Doc, Id } from '../_generated/dataModel';

type Row = Pick<
  Doc<'designSystems'>,
  '_id' | 'workspaceId' | 'slug' | 'manifestPath' | 'repoUpdate' | 'createdBy' | 'builtinKey' | 'prReviewRunId' | 'previewOfDesignSystemId' | 'isEphemeral'
>;

export interface HostingPlan {
  /** Design systems the team server has a clone of: run their dev servers. */
  serve: Array<{ designSystemId: Id<'designSystems'>; workspaceId: Id<'workspaces'>; slug: string; manifestPath: string }>;
  /** Design systems with no clone: fetch them, on behalf of `requestedBy`. */
  queue: Array<{ designSystemId: Id<'designSystems'>; requestedBy: Id<'users'> }>;
  /** Every design system that should have a dev server. Clones of any other are deleted. */
  connected: Array<Id<'designSystems'>>;
}

/**
 * What the team server should do for the design systems connected to a
 * repository, given the ones it has a clone of. Built-ins, pull-request
 * previews and temporary copies are left out. A design system whose update is
 * queued, running or failed is not queued again: a failed one waits for
 * someone to press "Update from repo".
 *
 * With `enabled` false (Local mode) the plan is empty. Nothing is cloned or
 * served, because the user's folder is the source.
 */
export function planHosting(rows: Row[], cloned: Set<string>, enabled = true): HostingPlan {
  if (!enabled) return { serve: [], queue: [], connected: [] };
  const hosted = rows.filter(
    (row) => !row.builtinKey && !row.prReviewRunId && !row.previewOfDesignSystemId && !row.isEphemeral,
  );
  const plan: HostingPlan = { serve: [], queue: [], connected: hosted.map((row) => row._id) };
  for (const row of hosted) {
    if (cloned.has(row._id)) {
      plan.serve.push({ designSystemId: row._id, workspaceId: row.workspaceId, slug: row.slug, manifestPath: row.manifestPath ?? 'statecraft.yaml' });
      continue;
    }
    const status = row.repoUpdate?.status;
    if (status === 'queued' || status === 'running' || status === 'failed') continue;
    const requestedBy = row.repoUpdate?.requestedBy ?? row.createdBy;
    if (requestedBy) plan.queue.push({ designSystemId: row._id, requestedBy });
  }
  return plan;
}
