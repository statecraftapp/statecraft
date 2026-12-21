// Export runs: issue #186. The "production code" outbound agent: read a
// Statecraft project out of its Y.Doc, clone the user's real repo read-only for
// conventions, generate idiomatic code, verify it against the repo's own
// typecheck/lint/build, and open a pull request. The agent gains repo write and
// PR-open capability, so the threat model flips from validate-on-emit to
// gate-on-write (see .claude/docs/export.md + agent-security.md).
//
//   queued ─► cloning_repo ─► reading_project ─► generating ─► verifying ─►
//     ▲                                                    │        opening_pr
//     └──── submitRefinement (idle→queued, push onto PR) ◄─┘ (idle)  │
//    any non-terminal ─► cancel_requested ─► idle | failed           │
//    idle ─► done  (user closes; terminal)              ◄────────────┘
//
// PR-only: no code path ever updates the base branch. Run by the agent worker,
// which reuses the `journey:run` service-token scope. The write capability lives in
// the GitHub App's granted permissions (Contents + Pull requests: Write) rather
// than in the token. Copy-from-precedent of journeyImports.ts + prReviewRuns.ts
// + proposalRuns.ts (issue #208).

import { v } from '../server/runtime/values';
import { openLocalAgentHandoff } from './localAgentTasks';
import { cancelRunRow } from './runFailure';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import { peekLiveRunToken, peekRunToken, requireRunToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import {
  readYjsIdsForProject,
  readYjsBytesForProject,
  resolveRunProjectId,
} from './lib/yjsRunReads';
import {
  pendingEditsFor,
  coveredComponentsFrom,
  exportScopeFor,
  resolveComponentSetContext,
} from './lib/pendingEdits';
import { resolveRepoCredential, toRepoRef } from './lib/gitCredential';
import type { RepoCredential, RepoRef } from './lib/repoCredential';
import {
  resolveProjectDesign,
  resolveOutboundRepoSource,
  assertStatusTransition,
  ensureOutboundAttemptId,
  loadDsProjectionForRun,
  drainPrompts,
} from './lib/outboundRun';
import {
  appendRunTurn,
  getRunOfKind,
  insertRun,
  lastRunTurnIndex,
  listRunTurns,
  listWorkspaceRuns,
  patchRun,
  requireRunOfKind,
  type RunOf,
  type RunPatch,
  VANISHED_RUN_STATUS,
} from './lib/runs';
import { queuedUserPromptValidator, verifySetupCommandValidator } from './runFields';
import { storedImagesForWorkspace } from './projectImages';
import { normaliseAssetsFolder } from './lib/handoffImages';
import { getLiveProject } from './lib/liveProject';

// This module is the facade for `runs` rows with `kind: 'export'`. Function
// names are unchanged; every run id is checked to be this kind.
const KIND = 'export' as const;
const runIdArg = v.id('runs');

/**
 * Where a code handoff ends. `folder` writes the verified change into the
 * user's own working tree over the #223 relay; `repo` opens a change request on
 * the host (issue #244).
 *
 * Optional, and omitting it keeps the original behaviour: derive it from the
 * design system, folder-served ⇒ folder. That was the only rule until the
 * Handoff popover grew a `local-folder` destination beside pull request and
 * merge request. A folder is usually a checkout of a repo, and nothing
 * downstream needed the restriction that stopped a PR being opened against one.
 * The editor always sends it. `statecraft export` always sends `repo`, because
 * the CLI cannot serve a folder handoff; without it, a folder-served design
 * system would turn a CLI export into a folder run that fails.
 *
 * The reverse is not a choice: `folder` against a design system that isn't
 * folder-served has no relay to write through, and is refused here rather than
 * left to fail mid-run.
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
// `ensureAttemptId(row, expectedAttemptId)`; see convex/lib/outboundRun.ts.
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
    // Issue #207. Present when the target repo lives on a non-GitHub host; then
    // `targetRepo` is a display string only and these are the real coordinates.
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

    // Issue #244: where does this handoff end?
    //
    // A folder-imported design system has no repo and no installation of its
    // own, so it can write its verified change into the user's own working tree
    // instead of opening a pull request. `target` says which the caller picked;
    // absent, it falls back to the original rule (folder-served ⇒ folder).
    const ds = designSystemId ? await ctx.db.get(designSystemId) : null;
    const isFolderHandoff = resolveFolderHandoff(args.target, ds);

    let repoSource: RunOf<typeof KIND>['repoSource'];
    if (isFolderHandoff) {
      repoSource = { kind: 'folder', label: ds!.repoSource!.label };
    } else {
      repoSource = await resolveOutboundRepoSource(
        ctx,
        member.userId,
        // Issue #207: a non-GitHub target sends its coordinates in `gitSource`
        // and leaves `targetRepo` carrying only the display string. GitHub
        // targets keep sending just `targetRepo`, unchanged.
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
 * A collective component handoff (issue #164): one run covering every pending
 * edit against a design system, so Badge and Button going pill land in one pull
 * request instead of two.
 *
 * Its own mutation rather than optional args on `create`, for two reasons. The
 * scope is always "every pending edit" and is not the caller's to choose, so the
 * set is derived here and a client-supplied list would only be an id it could
 * forge. And `create`'s single-project path stays exactly as it was, with no new
 * "is this the collective one?" branching through its validation.
 *
 * Everything downstream of the read is identical to a single-component handoff:
 * same `exportUnit: 'component'`, same DS-source-tree write guard, same verify,
 * same PR-or-folder-apply ending.
 */
export const createForDesignSystem = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    designSystemId: v.id('designSystems'),
    // Where this run ends. See `handoffTargetArg`.
    target: handoffTargetArg,
    targetRepo: v.string(),
    // Issue #207. Present when the target repo lives on a non-GitHub host; then
    // `targetRepo` is a display string only and these are the real coordinates.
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
    // Same question, answer and helper as `create`; see #244 there.
    const isFolderHandoff = resolveFolderHandoff(args.target, ds!);

    let repoSource: RunOf<typeof KIND>['repoSource'];
    if (isFolderHandoff) {
      repoSource = { kind: 'folder', label: ds!.repoSource!.label };
    } else {
      repoSource = await resolveOutboundRepoSource(
        ctx,
        member.userId,
        // Issue #207: a non-GitHub target sends its coordinates in `gitSource`
        // and leaves `targetRepo` carrying only the display string. GitHub
        // targets keep sending just `targetRepo`, unchanged.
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
    // A run cancelled before it produced anything lands idle with neither a PR
    // nor written files. Without this guard a "refine" would re-queue it, and
    // the worker, seeing no prior output, would start over as if it were new.
    // Mirrors proposalRuns' refine-no-issue guard.
    //
    // "Produced anything" covers more than "opened a PR": a folder-served
    // handoff (#244) never opens one, it writes into the user's working tree and
    // records `writtenFiles`. Testing only `prNumber` left every successful
    // local write permanently unrefinable.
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

export const appendQueuedPrompt = mutation({
  args: { runId: runIdArg, text: v.string() },
  handler: async (ctx, { runId, text }) => {
    const trimmed = text.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'export', hint: 'prompt-empty' });
    if (trimmed.length > 4_000) throwAppError('VALIDATION', { resource: 'export', hint: 'prompt-too-long' });
    const row = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, row.workspaceId, 'editor');
    const now = Date.now();
    const id = `qup_${now}_${Math.random().toString(36).slice(2, 10)}`;
    await patchRun(ctx, runId, KIND, {
      queuedUserPrompts: row.queuedUserPrompts.concat({ id, text: trimmed, ts: now, consumedAt: undefined }),
      updatedAt: now,
    });
    return { promptId: id };
  },
});

export const getById = query({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return null;
    await requireMembership(ctx, row.workspaceId);
    return row;
  },
});

export const listForWorkspace = query({
  args: { workspaceId: v.id('workspaces'), limit: v.optional(v.number()) },
  handler: async (ctx, { workspaceId, limit }) => {
    await requireMembership(ctx, workspaceId);
    return listWorkspaceRuns(ctx, workspaceId, KIND, Math.min(limit ?? 50, 200));
  },
});

export const listTurns = query({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return [];
    await requireMembership(ctx, row.workspaceId);
    return listRunTurns(ctx, runId);
  },
});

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

export const getRunStatus = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return { ...VANISHED_RUN_STATUS, attemptId: undefined };
    return {
      status: row.status,
      attemptId: row.attemptId,
      queuedCount: row.queuedUserPrompts.filter((p) => p.consumedAt === undefined).length,
    };
  },
});

export const getTurnsForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    if (!(await getRunOfKind(ctx, runId, KIND))) return [];
    const turns = await listRunTurns(ctx, runId);
    return turns.map((t) => ({
      _id: t._id,
      turnIndex: t.turnIndex,
      role: t.role,
      content: t.content,
      kind: t.kind,
    }));
  },
});

export const appendTurn = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    expectedAttemptId: v.string(),
    turnIndex: v.number(),
    role: v.union(v.literal('user'), v.literal('assistant'), v.literal('system'), v.literal('tool')),
    content: v.string(),
    kind: v.union(v.literal('message'), v.literal('tool_use'), v.literal('tool_result'), v.literal('phase')),
  },
  handler: async (ctx, args) => {
    await requireRunToken(ctx, args.serviceToken, args.runId, 'journey:run');
    const row = await requireRunOfKind(ctx, args.runId, KIND);
    ensureAttemptId(row, args.expectedAttemptId);
    await appendRunTurn(ctx, args.runId, {
      turnIndex: args.turnIndex,
      role: args.role,
      content: args.content,
      kind: args.kind,
    });
  },
});

export const drainQueuedPrompts = mutation({
  args: { serviceToken: v.string(), runId: runIdArg, expectedAttemptId: v.string() },
  handler: async (ctx, { serviceToken, runId, expectedAttemptId }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    ensureAttemptId(row, expectedAttemptId);
    const now = Date.now();
    const { next, drained } = drainPrompts(row.queuedUserPrompts, now);
    if (drained.length === 0) return { drained: [] as Array<{ id: string; text: string; ts: number }> };
    await patchRun(ctx, runId, KIND, { queuedUserPrompts: next, updatedAt: now });
    return { drained };
  },
});

export const getDsForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    return loadDsProjectionForRun(ctx, run.designSystemId);
  },
});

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
//
// GitHub: a short-lived App installation token, least-privilege (issue #210
// Finding 4), scoped to this repo and to Contents+PRs:Write only. The worker's
// REST push/PR-open 403s + classifies (`forbidden_needs_write`) if the install
// predates the escalation.
//
// Non-GitHub: the user's stored credential for the host, refused up front if it
// was only granted read scope. Either way, null/suspended is a hard failure,
// because an export cannot proceed read-only.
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
    // `repoSource` is the #244 addition and is authoritative when present; older
    // rows carry only the flat `targetRepo`, which was always a GitHub spec.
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
export const getComponentSetForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.coveredComponents?.length) return null;
    const ds = run.designSystemId ? await ctx.db.get(run.designSystemId) : null;
    return {
      dsName: ds?.name ?? 'the design system',
      components: await resolveComponentSetContext(ctx, run.coveredComponents),
    };
  },
});

// Y.Doc hydration reads. `projectId` is optional so a single-project run reads
// exactly as before; a collective component handoff (issue #164) names which of
// its covered projects it wants, and `resolveRunProjectId` refuses any id the
// run doesn't cover.
export const listYjsIdsForRun = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    projectId: v.optional(v.id('projects')),
  },
  handler: async (ctx, { serviceToken, runId, projectId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    return readYjsIdsForProject(
      ctx,
      resolveRunProjectId(run.projectId, run.coveredComponents, projectId),
    );
  },
});

export const getYjsBytesForRun = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    ids: v.array(v.id('yjsUpdates')),
    projectId: v.optional(v.id('projects')),
  },
  handler: async (ctx, { serviceToken, runId, ids, projectId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    return readYjsBytesForProject(
      ctx,
      resolveRunProjectId(run.projectId, run.coveredComponents, projectId),
      ids,
    );
  },
});

// -----------------------------------------------------------------------------
// Dev-only helpers: bypass auth for `npx convex run` smoke tests.
// -----------------------------------------------------------------------------

export const _devCreateRun = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    projectId: v.id('projects'),
    exportUnit: v.union(v.literal('single'), v.literal('feature'), v.literal('component')),
    selectedStateIds: v.optional(v.array(v.string())),
    targetRepo: v.string(),
    // Issue #207. Present when the target repo lives on a non-GitHub host; then
    // `targetRepo` is a display string only and these are the real coordinates.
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
