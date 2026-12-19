// Saves code to a frame's history.
import type { Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import type { ReplacedCode } from './syncEdits';

/** Saves the code once. Sync sends an edit again when it did not get a reply. */
export async function saveFrameVersion(
  ctx: MutationCtx,
  projectId: Id<'projects'>,
  replacedBy: 'newer' | 'restore',
  version: ReplacedCode,
): Promise<void> {
  const saved = await ctx.db
    .query('frameVersions')
    .withIndex('by_project_frame', (q) =>
      q.eq('projectId', projectId).eq('frameId', version.frameId),
    )
    .collect();
  if (saved.some((s) => s.code === version.code && s.changedAt === version.changedAt)) return;
  await ctx.db.insert('frameVersions', {
    projectId,
    ...version,
    replacedBy,
    savedAt: Date.now(),
  });
}
