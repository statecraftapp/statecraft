// The pending-edit set for a design system: every component project that has
// been inlined from it and not yet resolved.
//
// Shared because three run families need the same set and must not disagree
// about it: the preview build (which components a bundle covers) and the two
// collective handoffs (which components a PR or plan covers). If the handoff
// covered a different set than the preview the designer approved, "preview it,
// then hand it off" would break with no error.
//
// Always derived server-side from `source: 'component-import'` rather than taken
// from the caller. The scope is every pending edit, so there is nothing for a
// client to choose, and a client-supplied list would be an id it could forge.

import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import {
  deleteDesignSystemBody,
  deleteDesignSystemBundleBlobs,
} from './designSystemBodies';
import { getLiveProject, liveProjectsIn } from './liveProject';

/**
 * A component edit's source path for an agent to read: the path in
 * backticks, or a note that the design system does not record one. A
 * catalog edit has no path when the YAML's entry does not name the file.
 */
export function sourcePathText(componentSourcePath: string): string {
  return componentSourcePath
    ? `\`${componentSourcePath}\``
    : 'source file not recorded: find it by the component name';
}

export async function pendingEditsFor(
  ctx: QueryCtx,
  ds: Doc<'designSystems'>,
): Promise<Doc<'projects'>[]> {
  const projects = await liveProjectsIn(ctx, ds.workspaceId);
  return projects
    .filter(
      (p) => p.source === 'component-import' && p.componentContext?.designSystemId === ds._id,
    )
    .sort((a, b) =>
      (a.componentContext?.componentName ?? '').localeCompare(
        b.componentContext?.componentName ?? '',
      ),
    );
}

/**
 * Per-component context the agent needs to read frames as a change rather than
 * a fresh design: where the component lives, and its "before" text.
 *
 * Shared by the preview build and both collective handoffs. They hand the same
 * facts to the same agent, so a difference between them could only be a bug.
 * Read off each component project rather than the run, because the run covers
 * many.
 */
export async function resolveComponentSetContext(
  ctx: QueryCtx,
  covered: Array<{ projectId: Doc<'projects'>['_id']; componentName: string }>,
): Promise<
  Array<{
    projectId: Doc<'projects'>['_id'];
    componentName: string;
    componentSourcePath: string;
    baseSource: string | null;
  }>
> {
  const components = [];
  for (const c of covered) {
    const project = await getLiveProject(ctx, c.projectId);
    if (!project?.componentContext) continue;
    // The "before" text lives on the import run that minted this project rather
    // than on the project itself. Absent is survivable: the agent is told to
    // read the file from the repo instead, which is more current anyway.
    const importRun = await ctx.db
      .query('runs')
      .withIndex('by_project', (q) => q.eq('projectId', c.projectId).eq('kind', 'componentImport'))
      .first();
    components.push({
      projectId: c.projectId,
      componentName: c.componentName,
      componentSourcePath: project.componentContext.componentSourcePath,
      baseSource:
        importRun?.kind === 'componentImport'
          ? baselineFor(importRun, project.componentContext.componentSourcePath)
          : null,
    });
  }
  return components;
}

/**
 * The import run's "before" text, when it is the text of `componentSourcePath`.
 * After `statecraft component edit --source` names another file, the run's
 * text is of the old file, so there is no baseline and the agent reads the
 * file from the repository.
 */
export function baselineFor(
  run: { baseSource?: string; componentSourcePath?: string },
  componentSourcePath: string,
): string | null {
  if (!run.baseSource) return null;
  return run.componentSourcePath === componentSourcePath ? run.baseSource : null;
}

/**
 * Delete a design system's preview rows, bodies included.
 *
 * One copy, because there are three callers: explicit Discard, the parent
 * system's delete cascade, and the reaper below. A fourth hand-rolled copy is
 * how `projectImages` got forgotten from the project cascade. The body row is
 * easy to miss, and an orphaned body outlives its design system forever.
 */
export async function deletePreviewRowsFor(
  ctx: MutationCtx,
  designSystemId: Id<'designSystems'>,
): Promise<number> {
  const previews = await ctx.db
    .query('designSystems')
    .withIndex('by_preview_of', (q) => q.eq('previewOfDesignSystemId', designSystemId))
    .collect();
  for (const p of previews) {
    await deleteDesignSystemBody(ctx, p._id);
    await deleteDesignSystemBundleBlobs(ctx, p);
    await ctx.db.delete(p._id);
  }
  return previews.length;
}

/**
 * Reap the preview once the last pending edit is gone (decision 6: the preview
 * exists to represent the pending edits, so its life is tied to theirs rather
 * than to a clock).
 *
 * `PendingEditsSection` renders nothing at zero edits, and the Discard button
 * lives inside it, so a surviving preview row is unreachable as well as stale,
 * while `listForWorkspace` keeps returning it and the Live ⇄ Preview switcher
 * keeps offering a bundle built from edits that no longer exist.
 *
 * Call after the projects are deleted, so the count reflects what is left.
 */
export async function reapPreviewIfNoPendingEdits(
  ctx: MutationCtx,
  ds: Doc<'designSystems'>,
): Promise<boolean> {
  const remaining = await pendingEditsFor(ctx, ds);
  if (remaining.length > 0) return false;
  await deletePreviewRowsFor(ctx, ds._id);
  return true;
}

/** The `coveredComponents` column shape, from that set. */
export function coveredComponentsFrom(
  projects: Array<Pick<Doc<'projects'>, '_id' | 'componentContext'>>,
): Array<{ projectId: Doc<'projects'>['_id']; componentName: string }> {
  return projects.map((p) => ({
    projectId: p._id,
    componentName: p.componentContext!.componentName,
  }));
}

/**
 * What a code handoff of one project covers.
 *
 * A component project (`source: 'component-import'`) is a pending edit to a
 * component that already exists in the repository. Handing it off always
 * changes that component's source, whatever unit the caller asked for: a
 * `feature` would tell the agent to build a new route, and a `single` would
 * write a new file. So the run is a `component` run with the same
 * `coveredComponents` a collective handoff stores, and the worker gives the
 * agent the component's name and source path the same way.
 *
 * Any other project keeps the unit and states the caller sent.
 */
export function exportScopeFor(
  project: Pick<Doc<'projects'>, '_id' | 'source' | 'componentContext'>,
  requested: {
    exportUnit: 'single' | 'feature' | 'component';
    selectedStateIds?: string[];
  },
): {
  exportUnit: 'single' | 'feature' | 'component';
  selectedStateIds?: string[];
  component?: {
    designSystemId: Id<'designSystems'>;
    coveredComponents: Array<{ projectId: Doc<'projects'>['_id']; componentName: string }>;
  };
} {
  if (project.source === 'component-import' && project.componentContext) {
    return {
      exportUnit: 'component',
      component: {
        designSystemId: project.componentContext.designSystemId,
        coveredComponents: coveredComponentsFrom([project]),
      },
    };
  }
  return { exportUnit: requested.exportUnit, selectedStateIds: requested.selectedStateIds };
}
