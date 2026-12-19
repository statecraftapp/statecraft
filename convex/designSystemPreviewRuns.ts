// Component editing (issue #164): the preview build.
//
// One artifact per design system, covering every component with pending edits
// (decision 6). It clones the repo once and lets the export agent write all of
// them into a single tree, then builds that tree and publishes it onto a preview
// design-system row. Any project using the parent system can then view against
// Preview instead of Live and see the changes everywhere they land rather than
// in isolation.
//
// One run covers all components because the deliverable is a single bundle. N
// runs would mean N clones and N verified trees with no coherent way to combine
// them, and the merge would be the second interpretation of one edit that
// decision 1 exists to eliminate.
//
// The preview is built from the files the PR would contain: the same
// export-agent run, stopped one step before `open_pr`. Verification stands in
// for Statecraft understanding the component. A change that cannot be expressed
// cleanly fails loudly and shows no preview, rather than rendering a plausible
// approximation the designer approves and later finds was never achievable.
//
// The UI must respect one consequence: a preview costs a full agent run plus
// install and build. Editing a frame is instant, and seeing it everywhere is
// deliberate and paid for. Never imply the preview is live, and never
// auto-rebuild.
//
// Lifecycle:  queued → building → idle → done
//                          │
//                          ├─ failed
//                          └─ cancel_requested → idle | failed

import { v } from '../server/runtime/values';
import { cancelRunRow } from './runFailure';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { QueryCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import { requireServiceToken, normalizeBearer, peekServiceToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { readDesignSystemBody, writeDesignSystemBody } from './lib/designSystemBodies';

import { readYjsIdsForProject, readYjsBytesForProject } from './lib/yjsRunReads';
import { assertComponentPreviewable } from './componentImports';
import { mintFolderGrant, recordLocalFolder } from './lib/folderRelay';
import { resolveRepoCredential, toRepoRef } from './lib/gitCredential';
import type { RepoCredential, RepoRef } from './lib/repoCredential';
import {
  deletePreviewRowsFor,
  pendingEditsFor,
  resolveComponentSetContext,
} from './lib/pendingEdits';
import {
  appendRunTurn,
  getRunOfKind,
  insertRun,
  isTerminal,
  listRunTurns,
  listWorkspaceRuns,
  patchRun,
  requireRunOfKind,
  type RunOf,
  type RunPatch,
  VANISHED_RUN_STATUS,
} from './lib/runs';

// This module is the facade for `runs` rows with `kind: 'previewBuild'`.
// Function names are unchanged; every run id is checked to be this kind.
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

    // Same gate as the inline half, deliberately shared rather than re-checked
    // (decision 8: the repo is a prerequisite for the preview as well as the
    // handoff, since this build is an export-agent run against a clone, or
    // since issue #244 against a folder materialized over the relay).
    assertComponentPreviewable(ds!);

    // One in-flight build per design system. The preview is a single shared
    // artifact, so two concurrent builds would race the same row and the
    // loser's bundle would silently overwrite the winner's.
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

export const cancel = mutation({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, row.workspaceId, 'editor');
    // A held row gets `cancel_requested` and the worker stops at its next
    // boundary. A row no worker holds is ended here. See `cancelRunRow`.
    await cancelRunRow(ctx, row);
  },
});

/**
 * Folder-imported design systems (issue #244). The preview build needs the whole
 * tree on disk to install and compile, so unlike the inline half it materializes
 * the folder rather than streaming reads, the same way DS-import publish already
 * does. It still only reads, so the grant stays `read`.
 *
 * See the identical mutation on `componentImports`.
 */
export const authorizeFolderServe = mutation({
  // `localPath`: Local mode only. See `journeyImports.authorizeFolderServe`.
  args: { runId: runIdArg, localPath: v.optional(v.string()) },
  handler: async (ctx, { runId, localPath }) => {
    const row = await requireRunOfKind(ctx, runId, KIND);
    const member = await requireMembership(ctx, row.workspaceId, 'editor');
    if (row.userId !== member.userId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'preview-build' });
    }
    if (localPath !== undefined) {
      const fields = recordLocalFolder(row, 'preview-build', localPath);
      await patchRun(ctx, runId, KIND, { ...fields, updatedAt: Date.now() });
      return { runId, direct: true as const };
    }
    const grant = await mintFolderGrant(row, 'preview-build');
    await patchRun(ctx, runId, KIND, {
      folderRendezvous: {
        secretHash: grant.secretHash,
        expiresAt: grant.expiresAt,
        mode: grant.mode,
      },
      updatedAt: Date.now(),
    });
    return {
      runId,
      secret: grant.secret,
      relayUrl: grant.relayUrl,
      expiresAt: grant.expiresAt,
    };
  },
});

/**
 * Everything the DS detail page's Preview section needs: whether a preview
 * exists, when it was built, which components it covers, and any build
 * currently running.
 *
 * There is deliberately no staleness signal. Comparing a digest of the
 * pending-edit set against the one a build consumed cannot work: frame content
 * lives in the Y.Doc and `projects.version`/`updatedAt` never move when it
 * changes, so the flag could not fire on the one event it existed to detect.
 * Tracking it accurately would mean reading yjs update ids on every load of this
 * page to power a nudge. Same call as the component states (see
 * `componentEdits.ts`).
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
    // The preview row is the artifact; this run is only its history. A run that
    // recorded a `previewDesignSystemId` proves a preview was built at some
    // point, not that one still exists: `reapPreviewIfNoPendingEdits` deletes
    // the row when the last edit clears, and the parent-DS cascade takes it
    // too, neither of which touches the run. Reporting the run alone showed
    // "built, covering Badge, Button" for a row that had already been reaped,
    // handing every caller a dangling id. Resolve the row instead and let a
    // missing one mean "no preview", which holds whichever path removed it.
    let lastBuilt: (typeof runs)[number] | null = null;
    for (const r of runs) {
      if (!r.previewDesignSystemId) continue;
      if (r.status !== 'idle' && r.status !== 'done') continue;
      if ((await ctx.db.get(r.previewDesignSystemId)) === null) continue;
      lastBuilt = r;
      break;
    }

    // A run can finish non-failed having written nothing (the edited components
    // already matched the real source). That is neither a failure nor a built
    // preview, so it falls through both fields above and is surfaced
    // separately; otherwise the build would appear to have done nothing at all.
    // Scoped to the most recent terminal run so it disappears as soon as
    // anything supersedes it.
    const lastTerminal =
      runs.find((r) => r.status === 'idle' || r.status === 'done' || r.status === 'failed') ?? null;
    const lastNoChange =
      lastTerminal && lastTerminal.status !== 'failed' && !lastTerminal.previewDesignSystemId
        ? { runId: lastTerminal._id }
        : null;

    // There is deliberately no `lastFailure` here. This query describes the
    // preview: whether one exists, what it covers, and whether a build is
    // running. A build that failed produced no preview, so it has nothing to
    // contribute to that description. Failures are runs, and runs are reported
    // by the Activity feed and their own run page, where the transcript and the
    // reason live.
    //
    // It was returned once, and unscoped: `runs.find(status === 'failed')` over
    // all history meant one failure ever pinned "Last build failed" under the
    // design system's card forever, next to a preview that had rebuilt cleanly
    // three times since.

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

export const getById = query({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const run = await getRunOfKind(ctx, runId, KIND);
    if (!run) return null;
    const member = await requireMembership(ctx, run.workspaceId);
    if (!member) return null;
    return run;
  },
});

export const listForWorkspace = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    await requireMembership(ctx, workspaceId);
    return listWorkspaceRuns(ctx, workspaceId, KIND, 200);
  },
});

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
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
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

    // The preview row claims a covered set only once a bundle exists behind it.
    // This used to be written when the publish token was minted, which is
    // before the build runs, so a rebuild that failed to compile left the row
    // describing components its bundle didn't contain. The field captions the
    // editor's Live ⇄ Preview switcher and is stamped onto every comment
    // written while previewing.
    //
    // Read from the run's own `coveredComponents`, never from the worker, for
    // the same reason `mintPreviewPublishTokenForRun` resolves its target
    // server-side.
    if (patch.currentPhase === 'preview_built' && row.previewDesignSystemId) {
      await ctx.db.patch(row.previewDesignSystemId, {
        previewCoveredComponents: row.coveredComponents.map((c) => c.componentName).sort(),
        updatedAt: Date.now(),
      });
    }
  },
});

/**
 * Everything the worker needs to clone and build: the repo, the manifest path,
 * and the components to write with their edited frames' project ids.
 */
// -----------------------------------------------------------------------------
// Transcript (issue #164, added after the first real failure)
//
// Mirrors every other run family's turn surface. A preview is non-refinable
// (decision 6), so there is no queued-prompt path here. It is also the most
// failure-prone run in the product, and without a transcript a failure is a
// single opaque string.
// -----------------------------------------------------------------------------

export const listTurns = query({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const run = await getRunOfKind(ctx, runId, KIND);
    if (!run) return [];
    await requireMembership(ctx, run.workspaceId);
    return listRunTurns(ctx, runId);
  },
});

export const appendTurn = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    turnIndex: v.number(),
    role: v.union(
      v.literal('user'),
      v.literal('assistant'),
      v.literal('system'),
      v.literal('tool'),
    ),
    content: v.string(),
    kind: v.union(
      v.literal('message'),
      v.literal('tool_use'),
      v.literal('tool_result'),
      v.literal('phase'),
    ),
  },
  handler: async (ctx, { serviceToken, runId, turnIndex, role, content, kind }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    await requireRunOfKind(ctx, runId, KIND);
    await appendRunTurn(ctx, runId, { turnIndex, role, content, kind });
  },
});

/**
 * Worker-side status poll, service-token gated.
 *
 * The worker has a service token and no user session, so it cannot call
 * `getById` (which is `requireMembership`-gated for the editor). Every other
 * run family has this same pair for the same reason; the preview build was
 * reaching for the user-facing query and dying on UNAUTHENTICATED at the
 * envelope's first cancellation check.
 *
 * Shaped like the others (`{ status, queuedCount }`) even though a preview can
 * never have queued prompts. The shared loop reads that field, and returning a
 * constant zero is accurate here rather than a special case downstream.
 */
export const getRunStatus = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requirePreviewScope(ctx, serviceToken);
    const run = await getRunOfKind(ctx, runId, KIND);
    if (!run) return VANISHED_RUN_STATUS;
    return { status: run.status, queuedCount: 0 };
  },
});

export const getTurnsForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requirePreviewScope(ctx, serviceToken);
    if (!(await getRunOfKind(ctx, runId, KIND))) return [];
    return listRunTurns(ctx, runId);
  },
});

export const getBuildContextForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requirePreviewScope(ctx, serviceToken);
    const run = await requireRunOfKind(ctx, runId, KIND);
    const ds = await ctx.db.get(run.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });

    const components = await resolveComponentSetContext(ctx, run.coveredComponents);

    return {
      repoSource: ds!.repoSource ?? null,
      manifestPath: ds!.manifestPath ?? 'statecraft.yaml',
      framework: ds!.framework ?? 'react',
      // Through the body table, never `ds.yaml`: the bodies moved off the row
      // in e68c516 and the column is gone. This yaml carries the component
      // allow-list the agent is scoped by, so reading an empty one degrades
      // silently into an unscoped run rather than failing.
      dsYaml: (await readDesignSystemBody(ctx, ds!)).yaml,
      dsName: ds!.name,
      components,
    };
  },
});

/**
 * yjs reads for a preview run. Unlike every other run family these take an
 * explicit `projectId`, because one preview run reads N component projects.
 *
 * The `coveredComponents` membership check below is what makes that safe: the
 * run may read exactly the projects it was created to cover and nothing else.
 * Without it, a service token plus any run id would read any project in any
 * workspace, because the shared helpers scope bytes to whichever projectId they
 * are handed, leaving the caller to prove that id is legitimate.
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
 * Least-privilege GitHub token for cloning the design system's repo.
 *
 * `contents: 'read'`. The preview build does write, but only into the worker's
 * own temp clone, which is thrown away after the bundle is built. Nothing is
 * ever pushed: the preview deliberately stops one step before `open_pr`, so
 * write access would be ambient authority with no use, which is what
 * agent-security.md exists to prevent.
 *
 * Returns null for a folder-served design system (issue #244), where there is
 * no repo and no installation and the worker materializes the tree over the
 * #223 relay instead of cloning.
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
    await requirePreviewScope(ctx, serviceToken);
    const run = await requireRunOfKind(ctx, runId, KIND);
    // Null for the folder arm, where the tree comes over the #223 relay rather
    // than from a clone.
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
    await requirePreviewScope(ctx, serviceToken);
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
    await requirePreviewScope(ctx, serviceToken);
    const run = await requireRunOfKind(ctx, runId, KIND);
    assertCovers(run, projectId);
    return readYjsBytesForProject(ctx, projectId, ids);
  },
});

/**
 * Mint the preview design-system row and a publish token bound to it.
 *
 * The publish target is resolved server-side from the run's own
 * `designSystemId`, never from anything the worker or agent can set. That is
 * `pr-review.md`'s token-binding model, and it stops a compromised worker from
 * redirecting a build onto a real design system.
 *
 * Reusing one preview row across rebuilds is deliberate: every client cache
 * layer keys on `updatedAt` / `bundleContentHash`, so replacing the bundle in
 * place on a stable id propagates everywhere without cache-busting.
 */
export const mintPreviewPublishTokenForRun = mutation({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    const parent = await ctx.db.get(run.designSystemId);
    if (!parent) throwAppError('NOT_FOUND', { resource: 'design-system' });

    const existing = await ctx.db
      .query('designSystems')
      .filter((q) => q.eq(q.field('previewOfDesignSystemId'), run.designSystemId))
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
        // Sweep discriminator only; this does not hide the row. Hiding is
        // carried by `previewOfDesignSystemId` via `isSelectableDesignSystem`.
        // The two jobs were fused when there was only one kind of
        // non-canonical row, and preview rows separated them.
        isEphemeral: true,
        previewOfDesignSystemId: run.designSystemId,
        // `previewCoveredComponents` is deliberately left unset here, and a
        // rebuild deliberately doesn't refresh it here either. This runs before
        // the tree is built, so writing the set now would claim a bundle that
        // may never exist. The `preview_built` branch in `update` is the only
        // place it's written. Absent reads as "unknown", which both consumers
        // already handle with a generic caption.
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

// Shared read-side service-token guard (queries can't mutate lastUsedAt).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function requirePreviewScope(ctx: any, serviceToken: string) {
  const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
  if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
  if (!resolved.scopes.includes('journey:run')) {
    throwAppError('TOKEN_INVALID', { hint: 'missing-scope:journey:run' });
  }
}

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
