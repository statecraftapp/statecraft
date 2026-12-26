// Pending component-edit surface (paired with `componentImports.ts`, which creates edits).
//
// Model: a component either has a pending edit (a live component project exists) or it
// does not—there is no separate status enum. Edits end only via `revertToLive` or
// `clearAllForDesignSystem` / `clearAllViaToken` on publish.
//
// Pending edits are workspace-scoped (same as the design system), so one editor's
// pending change is visible in everyone's Preview and clearing/reverting is shared.

import { v } from '../server/runtime/values';
import { mutation, query } from './_generated/server';
import type { QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { requireMembership, requireMembershipForUser } from './workspaces';
import { requirePublishToken } from './workspaceApiTokens';
import { throwAppError } from './lib/appErrors';
import { checkLocalPath, mintFolderGrant, recordLocalFolder } from './lib/folderRelay';
import { readDesignSystemBody } from './lib/designSystemBodies';
import { parseDs } from './lib/dsScope';
import { patchRun, requireRunOfKind } from './lib/runs';
import { reapPreviewIfNoPendingEdits } from './lib/pendingEdits';
import {
  deleteProjectCascade,
  findAvailableProjectSlug,
  insertSeedSnapshotRow,
  slugify,
} from './projects';
import { assertComponentInRepository } from './componentImports';
import { liveComponentProject, liveProjectsIn } from './lib/liveProject';

export type ComponentEditRow = {
  componentName: string;
  componentSourcePath: string;
  projectId: Id<'projects'>;
  projectSlug: string;
  updatedAt: number;
  /**
   * When the edit last changed: its row, or its frames, whichever is later.
   * A component edits run records it, so publishing does not clear an edit
   * a designer changed during the run.
   */
  changedAt?: number;
};

function rowFor(project: Doc<'projects'>, changedAt?: number): ComponentEditRow {
  const cc = project.componentContext!;
  return {
    componentName: cc.componentName,
    componentSourcePath: cc.componentSourcePath,
    projectId: project._id,
    projectSlug: project.slug,
    updatedAt: project.updatedAt,
    ...(changedAt !== undefined ? { changedAt } : {}),
  };
}

/**
 * When a component edit last changed: its row, or its frames, whichever is
 * later. Both are whole milliseconds of server time stored on the row.
 */
export function lastChangedAt(project: { updatedAt: number; contentChangedAt?: number }): number {
  return Math.max(project.updatedAt, project.contentChangedAt ?? 0);
}

/**
 * Every component project belonging to a design system. Takes a `QueryCtx` so
 * both the queries and the mutations here share it: `DatabaseWriter` extends
 * `DatabaseReader`, so a mutation ctx satisfies it for reads.
 */
async function pendingEditProjects(
  ctx: QueryCtx,
  designSystemId: Id<'designSystems'>,
  workspaceId: Id<'workspaces'>,
): Promise<Doc<'projects'>[]> {
  const projects = await liveProjectsIn(ctx, workspaceId);
  return projects.filter(
    (p) => p.source === 'component-import' && p.componentContext?.designSystemId === designSystemId,
  );
}

/**
 * Every pending edit against a design system. The Components list overlays this
 * onto the DS's declared catalog: a component with no row here has no pending
 * edit, which is all "live" means.
 *
 * Returns pending edits rather than the whole catalog, because the catalog comes
 * from the DS YAML the caller already has, and joining them here would mean
 * parsing YAML in a Backend query.
 */
export const listForDesignSystem = query({
  args: { designSystemId: v.id('designSystems') },
  handler: async (ctx, { designSystemId }): Promise<ComponentEditRow[]> => {
    const ds = await ctx.db.get(designSystemId);
    if (!ds) return [];
    await requireMembership(ctx, ds.workspaceId);
    const projects = await pendingEditProjects(ctx, designSystemId, ds.workspaceId);
    const rows: ComponentEditRow[] = [];
    for (const p of projects) rows.push(rowFor(p, lastChangedAt(p)));
    return rows.sort((a, b) => a.componentName.localeCompare(b.componentName));
  },
});

/** Single-component read, for the entry point's Edit-vs-Open branch. */
export const getForComponent = query({
  args: { designSystemId: v.id('designSystems'), componentName: v.string() },
  handler: async (ctx, { designSystemId, componentName }): Promise<ComponentEditRow | null> => {
    const ds = await ctx.db.get(designSystemId);
    if (!ds) return null;
    await requireMembership(ctx, ds.workspaceId);
    const project = await liveComponentProject(ctx, designSystemId, componentName);
    return project ? rowFor(project) : null;
  },
});

/**
 * Revert to Live — delete one component's pending edit project (and its frames,
 * version history, and comments via cascade). Local and unconditional: does not
 * touch any open PR, and is workspace-wide (use `describeRevertImpact` for
 * confirmation details).
 */
export const revertToLive = mutation({
  args: { designSystemId: v.id('designSystems'), componentName: v.string() },
  handler: async (ctx, { designSystemId, componentName }) => {
    const ds = await ctx.db.get(designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    await requireMembership(ctx, ds!.workspaceId, 'editor');

    const project = await liveComponentProject(ctx, designSystemId, componentName);
    // Idempotent: reverting a component with no pending edit is a no-op rather
    // than an error. Two people hitting Revert on the same row is a normal race
    // given that edits are workspace-wide, and the second should see success.
    if (!project) return { reverted: false as const };

    await deleteProjectCascade(ctx, project._id);
    // If that was the last one, the preview it fed goes too; see
    // `reapPreviewIfNoPendingEdits`. Reverting the last edit otherwise hides the
    // Discard button and strands a Preview toggle serving edits that no longer
    // exist.
    const previewReaped = await reapPreviewIfNoPendingEdits(ctx, ds!);
    return { reverted: true as const, previewReaped };
  },
});

/**
 * Clear pending edits against a design system once changes have landed in the repo.
 *
 * Caller constraints:
 * - Never call from the desktop daemon's continuous save-publish loop.
 * - Workspace-wide and destructive (cascades frames, snapshots, comments); when
 *   omitting `components`, clears every pending edit on the design system, so
 *   CLI/Action flags must remain opt-in (default off).
 */
export const clearAllForDesignSystem = mutation({
  args: {
    designSystemId: v.id('designSystems'),
    /**
     * Clear only the edits for these components. A local run passes the
     * edits it ported, each with the `changedAt` it read when it started. An
     * edit not named, or changed since, stays pending.
     */
    components: v.optional(
      v.array(v.object({ componentName: v.string(), changedAt: v.optional(v.number()) })),
    ),
  },
  handler: async (ctx, { designSystemId, components }) => {
    const ds = await ctx.db.get(designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    await requireMembership(ctx, ds!.workspaceId, 'editor');

    const all = await pendingEditProjects(ctx, designSystemId, ds!.workspaceId);
    const withTimes = [];
    for (const p of all) withTimes.push({ project: p, changedAt: lastChangedAt(p) });
    const { clear, kept } = editsToClear(withTimes, components);
    const projects = clear.map((e) => e.project);
    const cleared = projects.map((p) => p.componentContext!.componentName).sort();
    for (const p of projects) await deleteProjectCascade(ctx, p._id);
    // The preview described exactly these edits, so it goes with them.
    const previewReaped = await reapPreviewIfNoPendingEdits(ctx, ds!);
    return { clearedCount: projects.length, cleared, kept, previewReaped };
  },
});

/**
 * Token-authenticated twin of `clearAllForDesignSystem` for
 * `statecraft publish --clear-pending-edits`. Kept separate from the
 * session-authenticated mutation so workspace API tokens cannot share a
 * looser auth branch with user-initiated mutations. Never call from the
 * daemon's continuous save-publish loop.
 */
export const clearAllViaToken = mutation({
  args: { token: v.string(), designSystemId: v.id('designSystems') },
  handler: async (ctx, { token, designSystemId }) => {
    const resolved = await requirePublishToken(ctx, token, designSystemId);

    const ds = await ctx.db.get(designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    if (ds!.workspaceId !== resolved.workspaceId) {
      throwAppError('TOKEN_INVALID', {
        hint: 'wrong-workspace',
        message: `Design system '${ds!.slug}' is not in this token's workspace`,
      });
    }
    await requireMembershipForUser(ctx, ds!.workspaceId, resolved.userId, 'editor');

    const projects = await pendingEditProjects(ctx, designSystemId, ds!.workspaceId);
    const cleared = projects.map((p) => p.componentContext!.componentName).sort();
    for (const p of projects) await deleteProjectCascade(ctx, p._id);
    const previewReaped = await reapPreviewIfNoPendingEdits(ctx, ds!);
    return { clearedCount: projects.length, cleared, previewReaped };
  },
});

/**
 * Mint an apply-mode rendezvous grant for writing a verified change into the
 * user's working tree. Kept separate from read-only `authorizeFolderServe`
 * grants. `mode: 'apply'` is audit/defense-in-depth; actual write enforcement
 * is the daemon's local `ServeMode` enum after native user confirmation.
 */
export const authorizeFolderApply = mutation({
  // Local mode only: `localPath` is the folder and `localApplyDir` is the
  // daemon's own directory where the worker leaves the proposed change for it.
  // The daemon still checks the change and asks the user before writing.
  args: {
    runId: v.id('runs'),
    localPath: v.optional(v.string()),
    localApplyDir: v.optional(v.string()),
  },
  handler: async (ctx, { runId, localPath, localApplyDir }) => {
    const run = await requireRunOfKind(ctx, runId, 'export');
    const member = await requireMembership(ctx, run.workspaceId, 'editor');
    // Bound to the person who started the run rather than to any member: this
    // writes to one specific machine, and it should be that person's machine.
    if (run.userId !== member.userId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'export' });
    }
    if (localPath !== undefined) {
      if (localApplyDir === undefined) {
        throwAppError('VALIDATION', { resource: 'component-apply', hint: 'no-apply-dir' });
      }
      const fields = recordLocalFolder(
        { repoSource: { kind: 'folder' }, status: run.status },
        'component-apply',
        localPath,
      );
      await patchRun(ctx, runId, 'export', {
        ...fields,
        folderApplyDir: checkLocalPath(localApplyDir, 'component-apply'),
        updatedAt: Date.now(),
      });
      return { runId, direct: true as const };
    }
    const grant = await mintFolderGrant(
      // Older export runs may omit `repoSource`; a local apply is by definition
      // folder-served, so satisfy the shared check explicitly.
      { repoSource: { kind: 'folder' }, status: run.status },
      'component-apply',
      { mode: 'apply' },
    );
    await patchRun(ctx, runId, 'export', {
      folderRendezvous: {
        secretHash: grant.secretHash,
        expiresAt: grant.expiresAt,
        mode: grant.mode,
      },
      updatedAt: Date.now(),
    });
    return { runId, secret: grant.secret, relayUrl: grant.relayUrl, expiresAt: grant.expiresAt };
  },
});

export const describeRevertImpact = query({
  args: {
    designSystemId: v.id('designSystems'),
    componentName: v.optional(v.string()),
  },
  handler: async (ctx, { designSystemId, componentName }) => {
    const ds = await ctx.db.get(designSystemId);
    if (!ds) return null;
    await requireMembership(ctx, ds.workspaceId);

    const all = await pendingEditProjects(ctx, designSystemId, ds.workspaceId);
    const targets = componentName
      ? all.filter((p) => p.componentContext!.componentName === componentName)
      : all;
    if (targets.length === 0) return null;

    const components = [];
    for (const p of targets) {
      // Read frame count from the denormalized column rather than loading the
      // full project body, since this renders in a confirmation dialog.
      const snapshots = await ctx.db
        .query('projectSnapshots')
        .withIndex('by_project', (q) => q.eq('projectId', p._id))
        .collect();
      components.push({
        componentName: p.componentContext!.componentName,
        projectId: p._id,
        projectName: p.name,
        frameCount: p.statesCount ?? 0,
        versionCount: snapshots.length,
        lastEditedAt: p.updatedAt,
      });
    }
    components.sort((a, b) => a.componentName.localeCompare(b.componentName));
    return { designSystemName: ds.name, components };
  },
});

/**
 * Which edits a clear deletes. With no `components`, all of them. Otherwise
 * only the named ones, and of those only the ones not changed after the
 * given `changedAt`. `kept` names the edits that were named but changed.
 */
export function editsToClear<E extends { project: { componentContext?: { componentName: string } }; changedAt: number }>(
  edits: E[],
  components: readonly { componentName: string; changedAt?: number }[] | undefined,
): { clear: E[]; kept: string[] } {
  if (!components) return { clear: edits, kept: [] };
  const wanted = new Map(components.map((c) => [c.componentName.trim(), c.changedAt]));
  const clear: E[] = [];
  const kept: string[] = [];
  for (const e of edits) {
    const name = e.project.componentContext?.componentName;
    if (name === undefined || !wanted.has(name)) continue;
    const seen = wanted.get(name);
    if (seen !== undefined && e.changedAt > seen) kept.push(name);
    else clear.push(e);
  }
  return { clear, kept: kept.sort() };
}

/**
 * The catalog entry whose specimens seed a component project named `name`.
 * Matches the entry's `tagName` only: callers send the name, and a label can
 * equal another entry's name. The first entry wins when several share a name,
 * as the variants of one component do.
 */
export function catalogEntryFor<T extends { tagName: string }>(components: readonly T[], name: string): T | undefined {
  return components.find((c) => c.tagName === name);
}

/**
 * The source path the design system's YAML records for a component: the
 * module an inline entry re-exports it from, such as `./src/Button` or
 * `@/components/ui/button`. An empty string when the YAML does not name one,
 * for example when the entry is a file. The computer that runs the edit then
 * finds the file by the component's name, or refuses with a message. A path
 * is never made up here.
 */
export function recordedComponentSourcePath(manifestYaml: string | undefined, componentName: string): string {
  if (!manifestYaml) return '';
  const escaped = componentName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reExport = new RegExp(
    `export\\s*\\{[^}]*\\b${escaped}\\b[^}]*\\}\\s*from\\s*['"]([^'"]+)['"]`,
  ).exec(manifestYaml);
  if (reExport?.[1]) {
    return reExport[1].replace(/^\.\//, '');
  }
  return '';
}

function buildCatalogSpecimens(
  componentName: string,
  framework: 'react' | 'vue',
  snippet: string | undefined,
  props: Array<{ name: string; options?: Array<{ label: string; value: string }> }>,
): Array<{ id: string; name: string; nodes: never[]; code: string; width: number }> {
  const baseSnippet =
    snippet?.trim() || `<${componentName}>${componentName}</${componentName}>`;
  const wrap = (inner: string) =>
    framework === 'vue'
      ? `<div style="padding: 32px; display: flex; align-items: center; justify-content: center;">\n  ${inner}\n</div>`
      : `<div style={{ padding: 32, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>\n  ${inner}\n</div>`;

  const states: Array<{ id: string; name: string; nodes: never[]; code: string; width: number }> = [
    {
      id: 'state-default',
      name: 'Default',
      nodes: [],
      code: wrap(baseSnippet),
      width: 420,
    },
  ];

  const variantProp = props.find((p) => p.options && p.options.length > 1);
  if (variantProp?.options) {
    const attrPattern = new RegExp(`\\b${variantProp.name}=(["'])([^"']*)\\1`);
    if (attrPattern.test(baseSnippet)) {
      const seen = new Set<string>();
      for (const opt of variantProp.options.slice(0, 5)) {
        const replaced = baseSnippet.replace(
          attrPattern,
          `${variantProp.name}="${opt.value}"`,
        );
        if (replaced !== baseSnippet && !seen.has(replaced)) {
          seen.add(replaced);
          states.push({
            id: `state-${opt.value.replace(/[^a-zA-Z0-9_-]/g, '-')}`,
            name: opt.label || opt.value,
            nodes: [],
            code: wrap(replaced),
            width: 420,
          });
        }
      }
    }
  }

  return states;
}

/**
 * Key-free component-edit project creation directly from the design system's
 * catalog (`components[].snippet` and prop options), requiring no external
 * worker or `ANTHROPIC_API_KEY`. Used on local and desktop installations when
 * no Anthropic key is configured so designers can edit component specimens on
 * the canvas immediately and port changes back to the repository via a local
 * coding agent (`list_pending_component_edits` + `publish_local_design_system`).
 */
export const openFromCatalog = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    designSystemId: v.id('designSystems'),
    componentName: v.string(),
  },
  handler: async (ctx, { workspaceId, designSystemId, componentName }) => {
    const member = await requireMembership(ctx, workspaceId, 'editor');
    const name = componentName.trim();
    if (!name || name.length > 200) {
      throwAppError('VALIDATION', {
        resource: 'component-import',
        hint: 'component-name',
        message: 'A component name is required.',
      });
    }

    const ds = await ctx.db.get(designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    if (ds!.workspaceId !== workspaceId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', {
        resource: 'design-system',
        hint: 'cross-workspace',
      });
    }
    if (ds!.builtinKey) {
      throwAppError('PRECONDITION', {
        resource: 'component-import',
        hint: 'builtin-not-editable',
        message: `"${ds!.name}" is a built-in design system — its components live in Statecraft, not in a repository.`,
      });
    }
    assertComponentInRepository(ds!, name);

    const existing = await liveComponentProject(ctx, designSystemId, name);
    if (existing) {
      return { alreadyEditing: true as const, projectId: existing._id };
    }

    const framework = (ds!.framework ?? 'react') as 'react' | 'vue';
    const dsBody = await readDesignSystemBody(ctx, ds!);
    const parsed = parseDs({
      yaml: dsBody.yaml,
      framework,
      bundleExports: ds!.bundleExports ?? [],
      hasFrame: ds!.hasFrame ?? false,
    });
    const comp = catalogEntryFor(parsed.components, name);
    const states = buildCatalogSpecimens(name, framework, comp?.snippet, comp?.props ?? []);
    const componentSourcePath = recordedComponentSourcePath(dsBody.manifestYaml, name);

    const projectName = `${name} (${ds!.name})`;
    const slug = await findAvailableProjectSlug(ctx, workspaceId, slugify(projectName));
    const projectId = await ctx.db.insert('projects', {
      workspaceId,
      slug,
      name: projectName,
      goal: `Visual component edit for ${name}`,
      description: `Pending component edits against ${ds!.name}.`,
      designSystemId,
      version: 1,
      statesCount: states.length,
      transitionsCount: 0,
      createdBy: member.userId,
      updatedAt: Date.now(),
      framework,
      source: 'component-import',
      componentContext: {
        designSystemId,
        componentName: name,
        componentSourcePath,
      },
    });
    // includes-trash: the row was just made or is being seeded.
    const seedRow = await ctx.db.get(projectId);
    if (seedRow) {
      await insertSeedSnapshotRow(
        ctx,
        seedRow,
        JSON.stringify({ states, transitions: [] }),
        'catalog-inline',
      );
    }
    return { alreadyEditing: false as const, projectId };
  },
});
