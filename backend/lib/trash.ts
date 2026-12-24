// Moving projects to Trash and back. A project in Trash keeps its row, content,
// name and share link, so a restore brings it back as it was.
import * as Y from 'yjs';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { cancelRunRow } from '../runFailure';
import { liveComponentProject } from './liveProject';
import { orderedFrames, visibleTransitions } from '../yjsSchema';
import { reapPreviewIfNoPendingEdits } from './pendingEdits';
import { appendYjsRow, loadProjectDoc } from './yjsLog';

export type TrashedFrom = NonNullable<Doc<'projects'>['trashedFrom']>;

export interface FrameRef {
  projectId: Id<'projects'>;
  frameId: string;
}

/** The frames of each project. */
export function byProject(frames: FrameRef[]): Map<Id<'projects'>, string[]> {
  const out = new Map<Id<'projects'>, string[]>();
  for (const f of frames) out.set(f.projectId, [...(out.get(f.projectId) ?? []), f.frameId]);
  return out;
}

/** Change a project's document and save what changed. Null if it cannot be read. */
export async function changeProjectDoc(
  ctx: MutationCtx,
  projectId: Id<'projects'>,
  change: (doc: Y.Doc) => void,
): Promise<Y.Doc | null> {
  const doc = await loadProjectDoc(ctx, projectId);
  if (!doc) return null;
  let changed = false;
  doc.on('update', () => {
    changed = true;
  });
  const before = Y.encodeStateVector(doc);
  doc.transact(() => change(doc));
  if (changed) {
    const bytes = new Uint8Array(Y.encodeStateAsUpdate(doc, before)).buffer;
    await appendYjsRow(ctx, { projectId, clientId: 'trash', bytes, kind: 'update' });
    await ctx.db.patch(projectId, {
      statesCount: orderedFrames(doc).length,
      transitionsCount: visibleTransitions(doc).length,
    });
  }
  return doc;
}

const some = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Says what a delete on disk moved to Trash. `who` is null for the person who did it. */
export function deletedOnDiskText(
  projects: string[],
  frames: { name: string; project: string }[],
  who: string | null,
): string {
  const [p, f] = [projects.length, frames.length];
  const cause = p > 0 && f > 0 ? 'folders or files' : p > 0 ? 'folder' : 'file';
  const one = p + f === 1;
  const inOne = new Set(frames.map((x) => x.project)).size === 1 ? ` in "${frames[0].project}"` : '';
  let what = `${some(p, 'project')} and ${some(f, 'frame')}`;
  if (f === 0) what = one ? `"${projects[0]}"` : some(p, 'project');
  else if (p === 0) what = (one ? `"${frames[0].name}"` : some(f, 'frame')) + inOne;
  const why = one ? `its ${cause} was` : `their ${cause}${p > 0 && f > 0 ? '' : 's'} were`;
  return (
    `${what} moved to Trash${who ? ' for everyone' : ''} because ${why} deleted` +
    `${who ? ` on ${who}'s computer` : ''}.`
  );
}

/** Caller owns authorization, and passes live projects of 1 workspace. */
export async function moveProjectsToTrash(
  ctx: MutationCtx,
  {
    projects,
    userId,
    from,
    batchId,
    frames = [],
    workspaceId = projects[0]?.workspaceId,
  }: {
    projects: Doc<'projects'>[];
    userId: Id<'users'>;
    from: TrashedFrom;
    batchId: string;
    /** Frames of the same set, already marked as deleted. */
    frames?: FrameRef[];
    workspaceId?: Id<'workspaces'>;
  },
): Promise<void> {
  if (!workspaceId || projects.length + frames.length === 0) return;
  const now = Date.now();
  for (const p of projects) {
    await ctx.db.patch(p._id, {
      trashedAt: now,
      trashedBy: userId,
      trashedFrom: from,
      trashBatch: batchId,
    });
  }
  await ctx.db.insert('trashBatches', {
    batchId,
    workspaceId,
    userId,
    from,
    projectIds: projects.map((p) => p._id),
    ...(frames.length > 0 ? { frames } : {}),
  });
  await cancelRunsFor(ctx, workspaceId, new Set(projects.map((p) => p._id)));

  // A component project is a pending edit, and the preview shows the pending
  // edits. With none left, nothing in the app could remove the preview.
  const systems = new Set(projects.flatMap((p) => p.componentContext?.designSystemId ?? []));
  for (const id of systems) {
    const ds = await ctx.db.get(id);
    if (ds) await reapPreviewIfNoPendingEdits(ctx, ds);
  }
}

/** Stop agents from working on these projects. */
async function cancelRunsFor(
  ctx: MutationCtx,
  workspaceId: Id<'workspaces'>,
  projectIds: Set<Id<'projects'>>,
): Promise<void> {
  for (const projectId of projectIds) {
    const runs = await ctx.db
      .query('runs')
      .withIndex('by_project', (q) => q.eq('projectId', projectId))
      .collect();
    for (const run of runs) await cancelRunRow(ctx, run);
  }
  // These 2 kinds name their projects in other fields.
  for (const kind of ['proposal', 'previewBuild'] as const) {
    const runs = await ctx.db
      .query('runs')
      .withIndex('by_workspace_kind', (q) => q.eq('workspaceId', workspaceId).eq('kind', kind))
      .collect();
    for (const run of runs) {
      const uses =
        run.kind === 'proposal'
          ? run.sourceProjectId !== undefined && projectIds.has(run.sourceProjectId)
          : run.kind === 'previewBuild' &&
            run.coveredComponents.some((c) => projectIds.has(c.projectId));
      if (uses) await cancelRunRow(ctx, run);
    }
  }
}

/**
 * Take a project out of Trash. Returns false, and changes nothing, if it is a
 * component edit and the component has another pending edit.
 */
export async function restoreProject(
  ctx: MutationCtx,
  project: Doc<'projects'>,
): Promise<boolean> {
  const component = project.componentContext;
  if (
    component &&
    (await liveComponentProject(ctx, component.designSystemId, component.componentName))
  ) {
    return false;
  }
  await ctx.db.patch(project._id, {
    trashedAt: undefined,
    trashedBy: undefined,
    trashedFrom: undefined,
    trashBatch: undefined,
  });
  return true;
}
