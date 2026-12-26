// Outbound code-generation runs: read a project's Y.Doc, clone the target repo,
// generate code, verify against repo checks, and open a PR (or apply to a local
// folder). PR-only: no code path updates the base branch. Authenticated via
// `journey:run` service token; write capability comes from the GitHub App's
// granted permissions (Contents + Pull requests: Write).
//
//   queued ─► cloning_repo ─► reading_project ─► generating ─► verifying ─►
//     ▲                                                    │        opening_pr
//     └──── submitRefinement (idle→queued, push onto PR) ◄─┘ (idle)  │
//    any non-terminal ─► cancel_requested ─► idle | failed   idle ─► done

import { v } from '../server/runtime/values';
import { openLocalAgentHandoff } from './localAgentTasks';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import { peekLiveRunToken, peekRunToken, requireRunToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import {
  pendingEditsFor,
  coveredComponentsFrom,
  exportScopeFor,
} from './lib/pendingEdits';
import { resolveRepoCredential, toRepoRef } from './lib/gitCredential';
import type { RepoCredential, RepoRef } from './lib/repoCredential';
import {
  resolveProjectDesign,
  resolveOutboundRepoSource,
  assertStatusTransition,
  ensureOutboundAttemptId,
} from './lib/outboundRun';
import {
  appendRunTurn,
  getRunOfKind,
  insertRun,
  lastRunTurnIndex,
  patchRun,
  requireRunOfKind,
  type RunOf,
  type RunPatch,
} from './lib/runs';
import {
  makeOutboundRunAppendTurn,
  makeOutboundRunDrainQueuedPrompts,
  makeOutboundRunGetComponentSet,
  makeOutboundRunGetDs,
  makeOutboundRunGetStatus,
  makeOutboundRunYjsReads,
  makeRunAppendQueuedPrompt,
  makeRunCancel,
  makeRunGetById,
  makeRunGetTurns,
  makeRunListForWorkspace,
  makeRunListTurns,
} from './lib/runEndpointFactories';
import { queuedUserPromptValidator, verifySetupCommandValidator } from './runFields';
import { storedImagesForWorkspace } from './projectImages';
import { normaliseAssetsFolder } from './lib/handoffImages';
import { getLiveProject } from './lib/liveProject';

// This module is the facade for `runs` rows with `kind: 'export'`. Function
// names are unchanged; every run id is checked to be this kind.
const KIND = 'export' as const;
const runIdArg = v.id('runs');

/**
 * Where a code handoff ends: `folder` writes into the user's working tree over
 * the folder relay; `repo` opens a change request on the host. When omitted,
 * defaults to `folder` if the design system is folder-served (`statecraft
 * export` always sends `repo` because the CLI cannot serve a folder handoff).
 * Requesting `folder` against a non-folder-served design system is rejected.
 */
const handoffTargetArg = v.optional(v.union(v.literal('folder'), v.literal('repo')));

/**
 * Resolve that choice, and refuse the impossible one. Both create mutations run
 * this so they cannot drift on the question of where a run ends.
 */
function resolveFolderHandoff(
  target: 'folder' | 'repo' | undefined,
  ds: Doc<'designSystems'> | null,
): boolean {
  const folderServed = ds?.repoSource?.kind === 'folder';
  if (target === 'folder' && !folderServed) {
    throwAppError('VALIDATION', { resource: 'export', hint: 'folder-target-unavailable' });
  }
  return target ? target === 'folder' : folderServed;
}

// Attempt fencing. A refinement re-dispatch bumps the attemptId, so any stale
// worker still mid-generation on the prior attempt is rejected on its next
// write and bows out. Thin wrapper over the shared core so call sites stay
// `ensureAttemptId(row, expectedAttemptId)`; see backend/lib/outboundRun.ts.
function ensureAttemptId(row: { attemptId?: string }, expectedAttemptId: string): void {
  ensureOutboundAttemptId(row, expectedAttemptId, 'export');
}

// -----------------------------------------------------------------------------
// User-facing (session-authed)
// -----------------------------------------------------------------------------

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    exportUnit: v.union(v.literal('single'), v.literal('feature'), v.literal('component')),
    selectedStateIds: v.optional(v.array(v.string())),
    // Where this run ends. See `handoffTargetArg`.
    target: handoffTargetArg,
    targetRepo: v.string(),
    // Present for non-GitHub hosts; `targetRepo` is then display-only.
    gitSource: v.optional(
      v.object({
        host: v.string(),
        repoPath: v.string(),
        connectionId: v.optional(v.id('gitConnections')),
      }),
    ),
    baseBranch: v.string(),
    verifyCommands: v.optional(v.array(v.string())),
    allowDependencyChanges: v.optional(v.boolean()),
    allowedPathPrefixes: v.optional(v.array(v.string())),
    // The repository folder the design's images are copied into. See
    // `lib/handoffImages.ts`.
    assetsFolder: v.optional(v.string()),
    // Optional creation-time context ("Context for the agent" in the Handoff
    // modal / --message on the CLI). Same 4k cap as refinement text.
    brief: v.optional(v.string()),
    // The name of the user's coding agent, when it writes the code in place
    // of an Anthropic key. See `localAgentTasks.ts`.
    codingAgent: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const member = await requireMembership(ctx, args.workspaceId, 'editor');

    const project = await getLiveProject(ctx, args.projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    if (project.workspaceId !== args.workspaceId) {
      throwAppError('VALIDATION', { resource: 'export', hint: 'project-workspace-mismatch' });
    }

    // A component project always hands off as a change to that component.
    // See `exportScopeFor`.
    const scope = exportScopeFor(project!, args);
    if (scope.exportUnit === 'single' && (scope.selectedStateIds?.length ?? 0) !== 1) {
      throwAppError('VALIDATION', { resource: 'export', hint: 'single-needs-one-state' });
    }

    const baseBranch = args.baseBranch.trim();
    if (!baseBranch) throwAppError('VALIDATION', { resource: 'export', hint: 'base-branch-empty' });

    const brief = args.brief?.trim() || undefined;
    if (brief && brief.length > 4_000) {
      throwAppError('VALIDATION', { resource: 'export', hint: 'brief-too-long' });
    }

    let assetsFolder: string | undefined;
    if (args.assetsFolder !== undefined && args.assetsFolder.trim()) {
      assetsFolder = normaliseAssetsFolder(args.assetsFolder) ?? undefined;
      if (!assetsFolder) {
        throwAppError('VALIDATION', {
          resource: 'export',
          hint: 'bad-assets-folder',
          message: 'Enter a folder inside the repository for images, for example public/images.',
        });
      }
    }

    let { designSystemId, framework } = await resolveProjectDesign(ctx, project);
    if (scope.component) {
      // The component's own design system, which the project records in its
      // component context.
      const componentDs = await ctx.db.get(scope.component.designSystemId);
      if (!componentDs || componentDs.workspaceId !== args.workspaceId) {
        throwAppError('NOT_FOUND', { resource: 'design-system' });
      }
      designSystemId = componentDs!._id;
      framework = componentDs!.framework ?? framework;
    }

    const ds = designSystemId ? await ctx.db.get(designSystemId) : null;
    const isFolderHandoff = resolveFolderHandoff(args.target, ds);

    let repoSource: RunOf<typeof KIND>['repoSource'];
    if (isFolderHandoff) {
      repoSource = { kind: 'folder', label: ds!.repoSource!.label };
    } else {
      repoSource = await resolveOutboundRepoSource(
        ctx,
        member.userId,
        // Non-GitHub targets send coordinates in `gitSource` (`targetRepo` is display-only).
        args.gitSource
          ? { kind: 'git', ...args.gitSource }
          : { kind: 'github', repo: args.targetRepo },
        { resource: 'export', verb: 'exporting', writes: true },
      );
    }

    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: args.workspaceId,
      userId: member.userId,
      status: 'queued',
      projectId: args.projectId,
      exportUnit: scope.exportUnit,
      selectedStateIds: scope.selectedStateIds,
      coveredComponents: scope.component?.coveredComponents,
      designSystemId,
      framework,
      // For a folder handoff there is no repo; keep the column populated with
      // the folder's display label so run pages and Activity have something
      // honest to show. It is never parsed as a repo; `repoSource.kind` decides
      // that everywhere.
      targetRepo: isFolderHandoff
        ? (ds!.repoSource!.label ?? 'your local folder')
        : args.targetRepo.trim(),
      repoSource,
      baseBranch,
      verifyCommands: args.verifyCommands,
      allowDependencyChanges: args.allowDependencyChanges,
      assetsFolder,
      brief,
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
    // Deterministic work branch, stored so refinement pushes land on the same
    // branch/PR rather than opening a second.
    const workBranch = `statecraft/export-${project.slug}-${String(runId).slice(-8)}`;
    await patchRun(ctx, runId, KIND, { workBranch });
    if (args.codingAgent) {
      await openLocalAgentHandoff(ctx, {
        runId,
        userId: member.userId,
        workspaceId: args.workspaceId,
        agentName: args.codingAgent,
      });
    }
    return { runId };
  },
});

/**
 * Collective component handoff covering all pending edits for a design system
 * in a single PR/folder-apply. Separate from `create` so the pending set is
 * derived server-side (not forgeable by the caller) and `create`'s single-project
 * validation stays unbranched. Downstream execution is identical to a
 * single-component handoff (`exportUnit: 'component'`).
 */
export const createForDesignSystem = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    designSystemId: v.id('designSystems'),
    // Where this run ends. See `handoffTargetArg`.
    target: handoffTargetArg,
    targetRepo: v.string(),
    // Present for non-GitHub hosts; `targetRepo` is then display-only.
    gitSource: v.optional(
      v.object({
        host: v.string(),
        repoPath: v.string(),
        connectionId: v.optional(v.id('gitConnections')),
      }),
    ),
    baseBranch: v.string(),
    verifyCommands: v.optional(v.array(v.string())),
    allowDependencyChanges: v.optional(v.boolean()),
    brief: v.optional(v.string()),
    // The name of the user's coding agent, when it writes the code in place
    // of an Anthropic key. See `localAgentTasks.ts`.
    codingAgent: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const member = await requireMembership(ctx, args.workspaceId, 'editor');

    const ds = await ctx.db.get(args.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    if (ds!.workspaceId !== args.workspaceId) {
      throwAppError('VALIDATION', { resource: 'export', hint: 'ds-workspace-mismatch' });
    }

    const pending = await pendingEditsFor(ctx, ds!);
    if (pending.length === 0) {
      throwAppError('VALIDATION', { resource: 'export', hint: 'no-pending-edits' });
    }

    const baseBranch = args.baseBranch.trim();
    if (!baseBranch) throwAppError('VALIDATION', { resource: 'export', hint: 'base-branch-empty' });

    const brief = args.brief?.trim() || undefined;
    if (brief && brief.length > 4_000) {
      throwAppError('VALIDATION', { resource: 'export', hint: 'brief-too-long' });
    }

    // Framework comes from the components themselves (they are all inlined from
    // this design system, so they agree), not from a project the run doesn't
    // have.
    const framework = pending[0].framework === 'vue' ? ('vue' as const) : ('react' as const);
    const isFolderHandoff = resolveFolderHandoff(args.target, ds!);

    let repoSource: RunOf<typeof KIND>['repoSource'];
    if (isFolderHandoff) {
      repoSource = { kind: 'folder', label: ds!.repoSource!.label };
    } else {
      repoSource = await resolveOutboundRepoSource(
        ctx,
        member.userId,
        // Non-GitHub targets send coordinates in `gitSource` (`targetRepo` is display-only).
        args.gitSource
          ? { kind: 'git', ...args.gitSource }
          : { kind: 'github', repo: args.targetRepo },
        { resource: 'export', verb: 'exporting', writes: true },
      );
    }

    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: args.workspaceId,
      userId: member.userId,
      status: 'queued',
      coveredComponents: coveredComponentsFrom(pending),
      exportUnit: 'component',
      designSystemId: args.designSystemId,
      framework,
      targetRepo: isFolderHandoff
        ? (ds!.repoSource!.label ?? 'your local folder')
        : args.targetRepo.trim(),
      repoSource,
      baseBranch,
      verifyCommands: args.verifyCommands,
      allowDependencyChanges: args.allowDependencyChanges,
      brief,
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
    // Named for the design system, since there is no project slug here.
    const workBranch = `statecraft/export-${ds!.slug}-${String(runId).slice(-8)}`;
    await patchRun(ctx, runId, KIND, { workBranch });
    if (args.codingAgent) {
      await openLocalAgentHandoff(ctx, {
        runId,
        userId: member.userId,
        workspaceId: args.workspaceId,
        agentName: args.codingAgent,
      });
    }
    return { runId };
  },
});

export const cancel = makeRunCancel(KIND);

export const submitRefinement = mutation({
  args: { runId: runIdArg, text: v.string() },
  handler: async (ctx, { runId, text }) => {
    const trimmed = text.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'export', hint: 'refinement-empty' });
    if (trimmed.length > 4_000) throwAppError('VALIDATION', { resource: 'export', hint: 'refinement-too-long' });
    const row = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, row.workspaceId, 'editor');
    if (row.status !== 'idle') {
      throwAppError('CONFLICT', {
        resource: 'export',
        hint: 'refine-not-idle',
        message: `Run is in ${row.status} — wait for the current export to finish.`,
      });
    }
    // Reject refining runs cancelled before producing output. Checks both
    // `prNumber` and `writtenFiles` since folder handoffs write to disk without a PR.
    if (row.prNumber === undefined && (row.writtenFiles?.length ?? 0) === 0) {
      throwAppError('CONFLICT', {
        resource: 'export',
        hint: 'refine-nothing-published',
        message:
          'Refinement only works after a pull request has been opened or a change has been written to disk.',
      });
    }
    await appendRunTurn(ctx, runId, {
      turnIndex: (await lastRunTurnIndex(ctx, runId)) + 1,
      role: 'user',
      content: trimmed,
      kind: 'message',
    });
    await patchRun(ctx, runId, KIND, {
      status: 'queued',
      currentPhase: 'refinement_queued',
      lastError: undefined,
      updatedAt: Date.now(),
    });
  },
});

export const appendQueuedPrompt = makeRunAppendQueuedPrompt(KIND);
export const getById = makeRunGetById(KIND);
export const listForWorkspace = makeRunListForWorkspace(KIND);
export const listTurns = makeRunListTurns(KIND);

// -----------------------------------------------------------------------------
// Worker-facing (service-token `journey:run`)
// -----------------------------------------------------------------------------

export const update = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    expectedAttemptId: v.string(),
    patch: v.object({
      status: v.optional(
        v.union(
          v.literal('cloning_repo'),
          v.literal('reading_project'),
          v.literal('generating'),
          v.literal('verifying'),
          v.literal('opening_pr'),
          v.literal('idle'),
          v.literal('done'),
          v.literal('failed'),
        ),
      ),
      currentPhase: v.optional(v.string()),
      lastError: v.optional(v.string()),
      workBranch: v.optional(v.string()),
      prNumber: v.optional(v.number()),
      prUrl: v.optional(v.string()),
      writtenFiles: v.optional(v.array(v.string())),
      queuedUserPrompts: v.optional(v.array(queuedUserPromptValidator)),
      // `null` clears it.
      verifySetupCommand: v.optional(v.union(v.null(), verifySetupCommandValidator)),
    }),
  },
  handler: async (ctx, { serviceToken, runId, expectedAttemptId, patch }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    ensureAttemptId(row, expectedAttemptId);
    assertStatusTransition(row.status, patch.status, 'export');

    const merged: RunPatch<typeof KIND> = { updatedAt: Date.now() };
    if (patch.status !== undefined) merged.status = patch.status;
    if (patch.currentPhase !== undefined) merged.currentPhase = patch.currentPhase;
    if (patch.lastError !== undefined) merged.lastError = patch.lastError;
    if (patch.workBranch !== undefined) merged.workBranch = patch.workBranch;
    if (patch.prNumber !== undefined) merged.prNumber = patch.prNumber;
    if (patch.prUrl !== undefined) merged.prUrl = patch.prUrl;
    if (patch.writtenFiles !== undefined) merged.writtenFiles = patch.writtenFiles;
    if (patch.queuedUserPrompts !== undefined) merged.queuedUserPrompts = patch.queuedUserPrompts;
    if (patch.verifySetupCommand !== undefined) merged.verifySetupCommand = patch.verifySetupCommand ?? undefined;
    await patchRun(ctx, runId, KIND, merged);
  },
});

export const getRunStatus = makeOutboundRunGetStatus(KIND);
export const getTurnsForRun = makeRunGetTurns(KIND);
export const appendTurn = makeOutboundRunAppendTurn(KIND);
export const drainQueuedPrompts = makeOutboundRunDrainQueuedPrompts(KIND);
export const getDsForRun = makeOutboundRunGetDs(KIND);

// The stored images among `storageIds` that belong to the run's workspace, with
// the address to download each from. The worker copies them into the repository
// (`services/journey-worker/src/export/handoffImages.ts`).
export const getImagesForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg, storageIds: v.array(v.string()) },
  handler: async (ctx, { serviceToken, runId, storageIds }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    return storedImagesForWorkspace(ctx, run.workspaceId, storageIds);
  },
});

// Resolve the write credential for the run's target repo.
// GitHub: short-lived App installation token scoped to this repo with
// Contents+PRs:Write (older installs 403 and classify as `forbidden_needs_write`).
// Non-GitHub: stored host credential, refused up front if read-only.
export const getRepoCredentialForRun = action({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }): Promise<RepoCredential | null> => {
    const resolved: { userId: Id<'users'>; repoRef: RepoRef | null } = await ctx.runQuery(
      internal.exportRuns._resolveRunForRepoCredential,
      { serviceToken, runId },
    );
    return resolveRepoCredential(ctx, resolved.userId, resolved.repoRef, {
      permissions: { contents: 'write', pull_requests: 'write' },
      scopeToRepo: true,
    });
  },
});

export const _resolveRunForRepoCredential = internalQuery({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekLiveRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    // `repoSource` is authoritative when present; older rows carry only `targetRepo` (GitHub).
    const ref = toRepoRef(run.repoSource);
    if (ref && ref.kind !== 'github') return { userId: run.userId, repoRef: ref };
    return {
      userId: run.userId,
      repoRef: run.targetRepo ? ({ kind: 'github', repo: run.targetRepo } as RepoRef) : null,
    };
  },
});

/**
 * Per-component context for a collective handoff: where each component lives
 * and its "before" text. Returns null for a single-project run, which resolves
 * its component from its own project as it always has.
 */
export const getComponentSetForRun = makeOutboundRunGetComponentSet(KIND);

// Y.Doc hydration reads. `projectId` is optional for single-project runs;
// collective component handoffs specify a covered project id (`resolveRunProjectId`
// rejects ids outside the run's covered set).
export const { listYjsIdsForRun, getYjsBytesForRun } = makeOutboundRunYjsReads(KIND);

// -----------------------------------------------------------------------------
// Internal test helpers (bypass user auth for smoke tests).
// -----------------------------------------------------------------------------

export const _devCreateRun = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    projectId: v.id('projects'),
    exportUnit: v.union(v.literal('single'), v.literal('feature'), v.literal('component')),
    selectedStateIds: v.optional(v.array(v.string())),
    targetRepo: v.string(),
    // Present for non-GitHub hosts; `targetRepo` is then display-only.
    gitSource: v.optional(
      v.object({
        host: v.string(),
        repoPath: v.string(),
        connectionId: v.optional(v.id('gitConnections')),
      }),
    ),
    baseBranch: v.string(),
    verifyCommands: v.optional(v.array(v.string())),
    allowDependencyChanges: v.optional(v.boolean()),
    allowedPathPrefixes: v.optional(v.array(v.string())),
    brief: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const project = await getLiveProject(ctx, args.projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    const { designSystemId, framework } = await resolveProjectDesign(ctx, project);
    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: args.workspaceId,
      userId: args.userId,
      status: 'queued',
      projectId: args.projectId,
      exportUnit: args.exportUnit,
      selectedStateIds: args.selectedStateIds,
      designSystemId,
      framework,
      targetRepo: args.targetRepo.trim(),
      // Dev helper: skip the create-time gates (that's the point of it) but
      // still store a coherent repoSource, or the worker resolves a credential
      // for the wrong host.
      repoSource: args.gitSource
        ? { kind: 'git' as const, ...args.gitSource }
        : { kind: 'github' as const, repo: args.targetRepo.trim() },
      baseBranch: args.baseBranch.trim(),
      verifyCommands: args.verifyCommands,
      allowDependencyChanges: args.allowDependencyChanges,
      allowedPathPrefixes: args.allowedPathPrefixes,
      brief: args.brief,
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
    const workBranch = `statecraft/export-${project.slug}-${String(runId).slice(-8)}`;
    await patchRun(ctx, runId, KIND, { workBranch });
    return { runId };
  },
});

export const _devGetStatus = internalQuery({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return null;
    return {
      status: row.status,
      currentPhase: row.currentPhase,
      lastError: row.lastError,
      prNumber: row.prNumber,
      prUrl: row.prUrl,
      writtenFiles: row.writtenFiles,
    };
  },
});
