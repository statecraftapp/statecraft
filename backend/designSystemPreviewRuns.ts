// Design-system preview builds: one shared preview DS row per design system,
// covering all components with pending edits. Clones the repo once, runs the
// export agent (stopping before `open_pr`), builds the bundle, and publishes it
// to the preview row so projects can toggle Live <-> Preview.
//
// Rebuilds are explicit (never auto-triggered) because each costs a full agent run + build.
// Lifecycle: queued -> building -> idle -> done | failed | cancel_requested -> idle | failed

import { v } from '../server/runtime/values';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { QueryCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import { peekLiveRunToken, peekRunToken, requireRunToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { readDesignSystemBody, writeDesignSystemBody } from './lib/designSystemBodies';

import { readYjsIdsForProject, readYjsBytesForProject } from './lib/yjsRunReads';
import { assertComponentPreviewable } from './componentImports';
import { resolveRepoCredential, toRepoRef } from './lib/gitCredential';
import type { RepoCredential, RepoRef } from './lib/repoCredential';
import {
  deletePreviewRowsFor,
  pendingEditsFor,
  resolveComponentSetContext,
} from './lib/pendingEdits';
import {
  getRunOfKind,
  insertRun,
  isTerminal,
  patchRun,
  requireRunOfKind,
  type RunOf,
  type RunPatch,
  VANISHED_RUN_STATUS,
} from './lib/runs';
import {
  makeRunAppendTurn,
  makeRunAuthorizeFolderServe,
  makeRunCancel,
  makeRunGetById,
  makeRunGetTurnsFull,
  makeRunListAllForWorkspace,
  makeRunListTurns,
} from './lib/runEndpointFactories';

// Facade for `runs` rows with `kind: 'previewBuild'`.
const KIND = 'previewBuild' as const;
type PreviewRun = RunOf<typeof KIND>;
const runIdArg = v.id('runs');

/** A design system's preview builds, in no particular order. */
async function previewRunsFor(
  ctx: QueryCtx,
  designSystemId: Id<'designSystems'>,
): Promise<PreviewRun[]> {
  const rows = await ctx.db
    .query('runs')
    .withIndex('by_design_system', (q) =>
      q.eq('designSystemId', designSystemId).eq('kind', KIND),
    )
    .collect();
  return rows as PreviewRun[];
}


// -----------------------------------------------------------------------------
// User-facing
// -----------------------------------------------------------------------------

export const create = mutation({
  args: { designSystemId: v.id('designSystems') },
  handler: async (ctx, { designSystemId }) => {
    const ds = await ctx.db.get(designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const member = await requireMembership(ctx, ds!.workspaceId, 'editor');

    // Shared prerequisite check: preview builds require a cloneable repo or relay-served folder.
    assertComponentPreviewable(ds!);

    // One in-flight build per design system so concurrent builds cannot race the shared preview row.
    const inFlight = await previewRunsFor(ctx, designSystemId);
    const active = inFlight.find(
      (r) => r.status === 'queued' || r.status === 'building' || r.status === 'cancel_requested',
    );
    if (active) {
      throwAppError('CONFLICT', {
        resource: 'preview-build',
        hint: 'already-building',
        message: 'A preview for this design system is already building.',
      });
    }

    const pending = await pendingEditsFor(ctx, ds!);
    if (pending.length === 0) {
      throwAppError('PRECONDITION', {
        resource: 'preview-build',
        hint: 'no-pending-edits',
        message: 'There are no pending component edits to preview.',
      });
    }


    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: ds!.workspaceId,
      userId: member.userId,
      designSystemId,
      status: 'queued',
      repoSource: ds!.repoSource!,
      coveredComponents: pending.map((p) => ({
        projectId: p._id,
        componentName: p.componentContext!.componentName,
      })),
      createdAt: now,
      updatedAt: now,
    });
    return { runId };
  },
});

export const cancel = makeRunCancel(KIND);

/** Authorize read-only folder relay so the worker can materialize a folder-imported DS on disk. */
export const authorizeFolderServe = makeRunAuthorizeFolderServe(KIND, { includeMode: true });

/**
 * Preview status for the DS detail page (active build, latest live preview, pending count).
 * Deliberately omits a staleness flag: frame edits live in Y.Doc without bumping
 * `projects.updatedAt`, so detecting staleness would require scanning yjs rows on every load.
 */
export const getStatusForDesignSystem = query({
  args: { designSystemId: v.id('designSystems') },
  handler: async (ctx, { designSystemId }) => {
    const ds = await ctx.db.get(designSystemId);
    if (!ds) return null;
    const member = await requireMembership(ctx, ds.workspaceId);
    if (!member) return null;

    const runs = await previewRunsFor(ctx, designSystemId);
    runs.sort((a, b) => b.createdAt - a.createdAt);

    const activeRun =
      runs.find(
        (r) => r.status === 'queued' || r.status === 'building' || r.status === 'cancel_requested',
      ) ?? null;
    // Verify the preview DS row still exists; runs are history and aren't cleared
    // when `reapPreviewIfNoPendingEdits` or a parent-DS cascade deletes the row.
    let lastBuilt: (typeof runs)[number] | null = null;
    for (const r of runs) {
      if (!r.previewDesignSystemId) continue;
      if (r.status !== 'idle' && r.status !== 'done') continue;
      if ((await ctx.db.get(r.previewDesignSystemId)) === null) continue;
      lastBuilt = r;
      break;
    }

    // Surface a no-op terminal run (edited components already matched source) until superseded.
    const lastTerminal =
      runs.find((r) => r.status === 'idle' || r.status === 'done' || r.status === 'failed') ?? null;
    const lastNoChange =
      lastTerminal && lastTerminal.status !== 'failed' && !lastTerminal.previewDesignSystemId
        ? { runId: lastTerminal._id }
        : null;

    // Deliberately omits `lastFailure`: failed runs produce no preview and are shown in Activity.

    const pending = await pendingEditsFor(ctx, ds);

    return {
      pendingComponentCount: pending.length,
      activeRun: activeRun
        ? { runId: activeRun._id, status: activeRun.status, currentPhase: activeRun.currentPhase ?? null }
        : null,
      preview: lastBuilt
        ? {
            runId: lastBuilt._id,
            previewDesignSystemId: lastBuilt.previewDesignSystemId!,
            builtAt: lastBuilt.updatedAt,
            coveredComponents: lastBuilt.coveredComponents.map((c) => c.componentName),
          }
        : null,
      lastNoChange,
    };
  },
});

export const getById = makeRunGetById(KIND);
export const listForWorkspace = makeRunListAllForWorkspace(KIND);

/**
 * Discard the preview. Deletes the preview design-system row; no project cleanup
 * is needed because the Live ⇄ Preview override simply stops resolving.
 */
export const discard = mutation({
  args: { designSystemId: v.id('designSystems') },
  handler: async (ctx, { designSystemId }) => {
    const ds = await ctx.db.get(designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    await requireMembership(ctx, ds!.workspaceId, 'editor');
    return { discarded: await deletePreviewRowsFor(ctx, designSystemId) };
  },
});

// -----------------------------------------------------------------------------
// Worker-facing
// -----------------------------------------------------------------------------

export const update = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    patch: v.object({
      status: v.optional(
        v.union(
          v.literal('building'),
          v.literal('idle'),
          v.literal('done'),
          v.literal('failed'),
        ),
      ),
      currentPhase: v.optional(v.string()),
      lastError: v.optional(v.string()),
      previewBundleHash: v.optional(v.string()),
    }),
  },
  handler: async (ctx, { serviceToken, runId, patch }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);

    if (patch.status !== undefined) {
      if (isTerminal(row.status)) {
        throwAppError('CONFLICT', {
          resource: 'preview-build',
          hint: 'terminal-state',
          message: `Cannot transition out of terminal state ${row.status}.`,
        });
      }
      if (
        row.status === 'cancel_requested' &&
        patch.status !== 'idle' &&
        patch.status !== 'failed' &&
        patch.status !== 'done'
      ) {
        throwAppError('CONFLICT', {
          resource: 'preview-build',
          hint: 'cancel-state-transition',
          message: `From cancel_requested, only idle/failed/done are allowed (got ${patch.status}).`,
        });
      }
    }

    const merged: RunPatch<typeof KIND> = { updatedAt: Date.now() };
    if (patch.status !== undefined) merged.status = patch.status;
    if (patch.currentPhase !== undefined) merged.currentPhase = patch.currentPhase;
    if (patch.lastError !== undefined) merged.lastError = patch.lastError;
    if (patch.previewBundleHash !== undefined) merged.previewBundleHash = patch.previewBundleHash;
    await patchRun(ctx, runId, KIND, merged);

    // Stamp `previewCoveredComponents` from the run row only once the bundle is built
    // (never at token mint time, and never trusting worker input).
    if (patch.currentPhase === 'preview_built' && row.previewDesignSystemId) {
      await ctx.db.patch(row.previewDesignSystemId, {
        previewCoveredComponents: row.coveredComponents.map((c) => c.componentName).sort(),
        updatedAt: Date.now(),
      });
    }
  },
});

// -----------------------------------------------------------------------------
// Transcript (non-refinable; no queued-prompt path)
// -----------------------------------------------------------------------------

export const listTurns = makeRunListTurns(KIND);
export const appendTurn = makeRunAppendTurn(KIND);

/**
 * Service-token-gated status poll for the worker (which has no user session for `getById`).
 * Returns `{ status, queuedCount: 0 }` to match the shared worker loop contract.
 */
export const getRunStatus = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await getRunOfKind(ctx, runId, KIND);
    if (!run) return VANISHED_RUN_STATUS;
    return { status: run.status, queuedCount: 0 };
  },
});

export const getTurnsForRun = makeRunGetTurnsFull(KIND);

export const getBuildContextForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    const ds = await ctx.db.get(run.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });

    const components = await resolveComponentSetContext(ctx, run.coveredComponents);

    return {
      repoSource: ds!.repoSource ?? null,
      manifestPath: ds!.manifestPath ?? 'statecraft.yaml',
      framework: ds!.framework ?? 'react',
      // Read yaml from the body table (carries the component allow-list scoping the agent).
      dsYaml: (await readDesignSystemBody(ctx, ds!)).yaml,
      dsName: ds!.name,
      components,
    };
  },
});

/**
 * Assert `projectId` is in `run.coveredComponents`. Required because preview runs
 * take an explicit `projectId` for multi-component Y.js reads; without this check
 * a service token could read arbitrary projects in any workspace.
 */
function assertCovers(
  run: PreviewRun,
  projectId: Id<'projects'>,
): void {
  if (!run.coveredComponents.some((c) => c.projectId === projectId)) {
    throwAppError('FORBIDDEN_MEMBERSHIP', {
      resource: 'preview-build',
      hint: 'project-not-covered',
      message: 'This preview run does not cover that project.',
    });
  }
}

/**
 * Least-privilege read-only repo credential (`contents: 'read'`, repo-scoped);
 * previews never push. Returns null for folder-served design systems.
 */
export const getRepoCredentialForRun = action({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }): Promise<RepoCredential | null> => {
    const resolved: { userId: Id<'users'>; repoRef: RepoRef | null } = await ctx.runQuery(
      internal.designSystemPreviewRuns._resolveRunForRepoCredential,
      { serviceToken, runId },
    );
    return resolveRepoCredential(ctx, resolved.userId, resolved.repoRef, {
      permissions: { contents: 'read' },
      scopeToRepo: true,
    });
  },
});

export const _resolveRunForRepoCredential = internalQuery({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekLiveRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    // Null for folder-served design systems (materialized over the folder relay).
    return { userId: run.userId, repoRef: toRepoRef(run.repoSource) };
  },
});

export const listYjsIdsForRun = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    projectId: v.id('projects'),
  },
  handler: async (ctx, { serviceToken, runId, projectId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    assertCovers(run, projectId);
    return readYjsIdsForProject(ctx, projectId);
  },
});

export const getYjsBytesForRun = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    projectId: v.id('projects'),
    ids: v.array(v.id('yjsUpdates')),
  },
  handler: async (ctx, { serviceToken, runId, projectId, ids }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    assertCovers(run, projectId);
    return readYjsBytesForProject(ctx, projectId, ids);
  },
});

/**
 * Mint (or reuse) the preview design-system row and a `bundle:publish` token
 * bound to it. The target is derived server-side from `run.designSystemId` so
 * the worker cannot redirect a publish onto a live design system.
 */
export const mintPreviewPublishTokenForRun = mutation({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    const parent = await ctx.db.get(run.designSystemId);
    if (!parent) throwAppError('NOT_FOUND', { resource: 'design-system' });

    const existing = await ctx.db
      .query('designSystems')
      .withIndex('by_preview_of', (q) => q.eq('previewOfDesignSystemId', run.designSystemId))
      .first();

    const now = Date.now();
    let previewId = existing?._id;
    let slug = existing?.slug;
    if (!previewId) {
      slug = `${parent!.slug}-preview`;
      previewId = await ctx.db.insert('designSystems', {
        workspaceId: run.workspaceId,
        name: `[Preview] ${parent!.name}`,
        slug,
        createdBy: run.userId,
        updatedAt: now,
        framework: parent!.framework,
        // Sweep discriminator only; hiding is driven by `previewOfDesignSystemId`.
        isEphemeral: true,
        previewOfDesignSystemId: run.designSystemId,
        // `previewCoveredComponents` is stamped in `update()` only once `preview_built` succeeds.
      });
      await writeDesignSystemBody(ctx, previewId, {
        yaml: 'source:\n  live: true\n',
      });
    }
    await patchRun(ctx, runId, KIND, { previewDesignSystemId: previewId, updatedAt: now });

    const TOKEN_PREFIX = 'sck_';
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    const plaintext =
      TOKEN_PREFIX + btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(plaintext));
    const view = new Uint8Array(buf);
    let tokenHash = '';
    for (const b of view) tokenHash += b.toString(16).padStart(2, '0');

    const tokenId = await ctx.db.insert('workspaceApiTokens', {
      workspaceId: run.workspaceId,
      createdBy: run.userId,
      name: `[auto] Preview publish — ${parent!.slug} (run ${String(runId).slice(-8)})`,
      tokenHash,
      scopes: ['bundle:publish'],
      createdAt: now,
      expiresAt: now + 45 * 60 * 1000,
      boundDesignSystemId: previewId,
    });

    return {
      token: plaintext,
      tokenId,
      designSystemId: previewId,
      slug: slug!,
      manifestPath: parent!.manifestPath ?? 'statecraft.yaml',
    };
  },
});

// -----------------------------------------------------------------------------
// Dev helpers
// -----------------------------------------------------------------------------

export const _devCreateRun = internalMutation({
  args: { designSystemId: v.id('designSystems'), userId: v.id('users') },
  handler: async (ctx, { designSystemId, userId }) => {
    const ds = await ctx.db.get(designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const pending = await pendingEditsFor(ctx, ds!);
    const now = Date.now();
    return await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: ds!.workspaceId,
      userId,
      designSystemId,
      status: 'queued',
      repoSource: ds!.repoSource!,
      coveredComponents: pending.map((p) => ({
        projectId: p._id,
        componentName: p.componentContext!.componentName,
      })),
      createdAt: now,
      updatedAt: now,
    });
  },
});
