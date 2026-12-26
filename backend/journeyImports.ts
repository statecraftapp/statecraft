import { v } from '../server/runtime/values';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import { peekLiveRunToken, peekRunToken, requireRunToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { readDesignSystemBody } from './lib/designSystemBodies';
import { pickedJourneyRun } from './lib/journeyPick';
import { clearServingAgentError, openLocalAgentHandoff } from './localAgentTasks';
import { parseOwnerRepo } from './lib/repoPath';
import { gitRepoSourceFields } from './repoSourceFields';
import { assertGitRepoSource, findServerInstallationForOwner, resolveRepoCredential, toRepoRef } from './lib/gitCredential';
import type { RepoCredential, RepoRef } from './lib/repoCredential';
import {
  findAvailableProjectSlug,
  insertSeedSnapshotRow,
  mintUniqueShareSlug,
  slugify,
} from './projects';
import {
  appendRunTurn,
  getRunOfKind,
  insertRun,
  lastRunTurnIndex,
  listRunTurns,
  patchRun,
  requireProjectInRunWorkspace,
  requireRunOfKind,
  type RunOf,
} from './lib/runs';
import {
  makeRunAppendQueuedPrompt,
  makeRunAppendTurn,
  makeRunAuthorizeFolderServe,
  makeRunCancel,
  makeRunDrainQueuedPrompts,
  makeRunGetById,
  makeRunGetStatus,
  makeRunGetTurns,
  makeRunListForWorkspace,
  makeRunListTurns,
  makeRunYjsReads,
  makeRunYjsWrites,
} from './lib/runEndpointFactories';
import { bundleUrlsForWorker } from './lib/bundlePeers';

const KIND = 'journeyImport' as const;
const runIdArg = v.id('runs');

// Run lifecycle:
//   queued ─► (single-shot) building ─► idle ◄── (refinement loops) ─► done
//          └► (survey) surveying ─► awaiting_pick ─► (spawns queued children)
//   any active ─► failed | (cancel_requested ─► idle | failed)

// User-facing mutations

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    designSystemId: v.id('designSystems'),
    framework: v.union(v.literal('react'), v.literal('vue')),
    repoSource: v.object({
      kind: v.union(
        v.literal('github'),
        v.literal('git'),
        v.literal('folder'),
      ),
      repo: v.optional(v.string()),
      ref: v.optional(v.string()),
      label: v.optional(v.string()),
      ...gitRepoSourceFields,
    }),
    // Retired. Accepted and ignored so older clients still validate.
    hostKind: v.optional(v.union(v.literal('server'), v.literal('daemon'))),
    // When set, skips survey and builds directly; when absent, runs survey first.
    targetedJourney: v.optional(
      v.object({
        name: v.string(),
        summary: v.string(),
      }),
    ),
    // Local coding agent name when running without an Anthropic key (see `localAgentTasks.ts`).
    codingAgent: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const member = await requireMembership(ctx, args.workspaceId, 'editor');

    if (args.repoSource.kind === 'folder') {
      // Daemon serves files over the relay; only `label` is stored.
    } else if (args.repoSource.kind === 'git') {
      const checked = await assertGitRepoSource(ctx, member.userId, args.repoSource, 'journey-import');
      // Use normalized path so `group/name.git` isn't cloned as `group/name.git.git`.
      args.repoSource = { ...args.repoSource, repoPath: checked.repoPath };
    } else if (args.repoSource.kind === 'github') {
      if (!args.repoSource.repo) {
        throwAppError('VALIDATION', { resource: 'journey-import', hint: 'github-repo-required' });
      }
      // Only validate owner/name shape; public repos clone anonymously, and
      // private repos without an app install fail at clone time with guidance.
      const parsedRepo = parseOwnerRepo(args.repoSource.repo);
      if (!parsedRepo) {
        throwAppError('VALIDATION', {
          resource: 'journey-import',
          hint: 'github-repo-shape',
          message: `repoSource.repo must be in "owner/name" form (got: ${args.repoSource.repo}).`,
        });
      }
    }

    const ds = await ctx.db.get(args.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    if (ds.workspaceId !== args.workspaceId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'design-system' });
    }
    const dsFramework = ds.framework ?? 'react';
    if (dsFramework !== args.framework) {
      throwAppError('VALIDATION', {
        resource: 'journey-import',
        hint: 'framework-mismatch',
        message: `Framework mismatch: design system is ${dsFramework} but run requested ${args.framework}.`,
      });
    }

    const now = Date.now();
    const status = args.targetedJourney ? 'queued' : 'queued';
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: args.workspaceId,
      userId: member.userId,
      status,
      repoSource: args.repoSource,
      designSystemId: args.designSystemId,
      framework: args.framework,
      journeys: [],
      targetedJourney: args.targetedJourney,
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
    // Create handoff in the same transaction so the worker sees it on claim.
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

// Folder-import relay rendezvous (see `backend/folderRelay.ts`).
export const authorizeFolderServe = makeRunAuthorizeFolderServe(KIND);

export const cancel = makeRunCancel(KIND);

// Post-build refinement: appends a user turn and moves idle -> queued so the worker hydrates the existing project.
export const submitRefinement = mutation({
  args: {
    runId: runIdArg,
    text: v.string(),
  },
  handler: async (ctx, { runId, text }) => {
    const trimmed = text.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'journey-import', hint: 'refinement-empty' });
    if (trimmed.length > 4_000) throwAppError('VALIDATION', { resource: 'journey-import', hint: 'refinement-too-long' });
    const row = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, row.workspaceId, 'editor');
    if (row.status !== 'idle') {
      throwAppError('CONFLICT', {
        resource: 'journey-import',
        hint: 'refine-not-idle',
        message: `Run is in ${row.status} — wait for the current build to finish.`,
      });
    }
    if (!row.projectId) {
      throwAppError('CONFLICT', {
        resource: 'journey-import',
        hint: 'refine-no-project',
        message: 'Refinement only works on runs that successfully minted a project.',
      });
    }
    const nextIdx = (await lastRunTurnIndex(ctx, runId)) + 1;
    await appendRunTurn(ctx, runId, {
      turnIndex: nextIdx,
      role: 'user',
      content: trimmed,
      kind: 'message',
    });
    // Clear any prior local-agent error so refinement can be picked up.
    await clearServingAgentError(ctx, runId);
    await patchRun(ctx, runId, KIND, {
      status: 'queued',
      currentPhase: 'refinement_queued',
      lastError: undefined,
      updatedAt: Date.now(),
    });
  },
});

export const appendQueuedPrompt = makeRunAppendQueuedPrompt(KIND);

// Spawn one queued child run per picked journey id and mark the survey parent done.
export const markJourneysPicked = mutation({
  args: {
    parentRunId: runIdArg,
    journeyIds: v.array(v.string()),
  },
  handler: async (ctx, { parentRunId, journeyIds }) => {
    if (journeyIds.length === 0) throwAppError('VALIDATION', { resource: 'journey-import', hint: 'no-journeys-picked' });
    const parent = await requireRunOfKind(ctx, parentRunId, KIND);
    await requireMembership(ctx, parent.workspaceId, 'editor');
    if (parent.status !== 'awaiting_pick') {
      throwAppError('CONFLICT', {
        resource: 'journey-import',
        hint: 'pick-wrong-status',
        message: `Run is in ${parent.status} (must be awaiting_pick).`,
      });
    }

    const idSet = new Set(journeyIds);
    const unknown = [...idSet].filter(
      (id) => !parent.journeys.some((j) => j.id === id),
    );
    if (unknown.length > 0) {
      throwAppError('VALIDATION', {
        resource: 'journey-import',
        hint: 'unknown-journey-ids',
        message: `Unknown journey id(s): ${unknown.join(', ')}.`,
      });
    }

    const now = Date.now();
    const childRunIds: Id<'runs'>[] = [];
    for (const j of parent.journeys) {
      if (!idSet.has(j.id)) continue;
      const childRunId = await insertRun<typeof KIND>(ctx, {
        kind: KIND,
        ...pickedJourneyRun(parent, parentRunId, j, now),
      });
      childRunIds.push(childRunId);
    }

    const pickedById = new Map<string, Id<'runs'>>();
    {
      let i = 0;
      for (const j of parent.journeys) {
        if (idSet.has(j.id)) pickedById.set(j.id, childRunIds[i++]);
      }
    }
    const nextJourneys = parent.journeys.map((j) =>
      idSet.has(j.id)
        ? { ...j, picked: true, childRunId: pickedById.get(j.id) }
        : { ...j, picked: false },
    );
    await patchRun(ctx, parentRunId, KIND, {
      journeys: nextJourneys,
      status: 'done',
      updatedAt: now,
    });
    // Clear any error from the survey's local agent so builds can proceed.
    await clearServingAgentError(ctx, parentRunId);
    return { childRunIds };
  },
});

// Queries

export const getById = makeRunGetById(KIND);
export const listForWorkspace = makeRunListForWorkspace(KIND);
export const listTurns = makeRunListTurns(KIND);

// Worker-facing endpoints (service-token authenticated)

export const update = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    patch: v.object({
      status: v.optional(
        v.union(
          v.literal('building'),
          v.literal('surveying'),
          v.literal('awaiting_pick'),
          v.literal('idle'),
          v.literal('done'),
          v.literal('failed'),
        ),
      ),
      currentPhase: v.optional(v.string()),
      lastError: v.optional(v.string()),
      projectId: v.optional(v.id('projects')),
      journeys: v.optional(
        v.array(
          v.object({
            id: v.string(),
            name: v.string(),
            summary: v.string(),
            keyFiles: v.array(v.string()),
            estStateCount: v.number(),
            picked: v.boolean(),
            childRunId: v.optional(runIdArg),
          }),
        ),
      ),
      queuedUserPrompts: v.optional(
        v.array(
          v.object({
            id: v.string(),
            text: v.string(),
            ts: v.number(),
            consumedAt: v.optional(v.number()),
          }),
        ),
      ),
    }),
  },
  handler: async (ctx, { serviceToken, runId, patch }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);

    if (patch.status !== undefined) {
      const terminal = row.status === 'done' || row.status === 'failed';
      if (terminal) {
        throwAppError('CONFLICT', {
          resource: 'journey-import',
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
          resource: 'journey-import',
          hint: 'cancel-state-transition',
          message: `From cancel_requested, only idle/failed/done are allowed (got ${patch.status}).`,
        });
      }
    }

    const merged: Partial<RunOf<typeof KIND>> = {
      updatedAt: Date.now(),
    };
    if (patch.status !== undefined) merged.status = patch.status;
    if (patch.currentPhase !== undefined) merged.currentPhase = patch.currentPhase;
    if (patch.lastError !== undefined) merged.lastError = patch.lastError;
    if (patch.projectId !== undefined) {
      await requireProjectInRunWorkspace(ctx, row, patch.projectId);
      merged.projectId = patch.projectId;
    }
    if (patch.journeys !== undefined) merged.journeys = patch.journeys;
    if (patch.queuedUserPrompts !== undefined)
      merged.queuedUserPrompts = patch.queuedUserPrompts;
    await patchRun(ctx, runId, KIND, merged);
  },
});

// Service-token-gated DS projection for the worker.
export const getDsForRun = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    const ds = await ctx.db.get(run.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const { bundleJsUrl, bundleCssUrl } = await bundleUrlsForWorker(ctx.storage, ds);
    const dsBody = await readDesignSystemBody(ctx, ds);
    return {
      yaml: dsBody.yaml,
      framework: ds.framework ?? 'react',
      bundleExports: ds.bundleExports ?? [],
      // Whether the DS manifest declares a frame wrapper (defaults false on older rows).
      hasFrame: ds.hasFrame ?? false,
      bundleJsUrl,
      bundleCssUrl,
      // Repo-relative manifest path for rooting layout chrome pre-reads in nested apps.
      manifestPath: ds.manifestPath ?? null,
    };
  },
});

// Service-token-gated GitHub App / git credential for the run's repo.
// Returns `null` (no install), `{ accessToken: null, requiresReconnect: true }`
// (suspended), or `{ accessToken, requiresReconnect: false, scope }`.
export const getRepoCredentialForRun = action({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }): Promise<RepoCredential | null> => {
    const resolved: {
      userId: Id<'users'>;
      repoRef: RepoRef | null;
    } = await ctx.runQuery(internal.journeyImports._resolveRunForRepoCredential, {
      serviceToken,
      runId,
    });
    // Read-only clone; `scopeToRepo: false` lets excluded repos hit the normal clone-404 install prompt.
    return resolveRepoCredential(ctx, resolved.userId, resolved.repoRef, {
      permissions: { contents: 'read', metadata: 'read' },
      scopeToRepo: false,
    });
  },
});

export const _resolveRunForRepoCredential = internalQuery({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekLiveRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    return { userId: run.userId, repoRef: toRepoRef(run.repoSource) };
  },
});

export const _findInstallationForOwner = internalQuery({
  args: { userId: v.id('users'), accountLogin: v.string() },
  handler: async (ctx, { userId, accountLogin }) => {
    const owner = accountLogin.toLowerCase();
    const rows = await ctx.db
      .query('githubInstallations')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .collect();
    return rows.find((r) => r.accountLogin.toLowerCase() === owner) ?? null;
  },
});

/** An installation on the owner that another account on this server made. */
export const _findServerInstallationForOwner = internalQuery({
  args: { userId: v.id('users'), accountLogin: v.string() },
  handler: async (ctx, { userId, accountLogin }) =>
    findServerInstallationForOwner(ctx, userId, accountLogin),
});

export const drainQueuedPrompts = makeRunDrainQueuedPrompts(KIND);
export const getRunStatus = makeRunGetStatus(KIND);
export const { listYjsIdsForRun, getYjsBytesForRun } = makeRunYjsReads(KIND);
export const getTurnsForRun = makeRunGetTurns(KIND);
export const appendTurn = makeRunAppendTurn(KIND);

// Mint a project for this run and seed its initial empty Y.Doc snapshot.
export const mintProjectForRun = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    name: v.string(),
    goal: v.string(),
    description: v.string(),
  },
  handler: async (ctx, { serviceToken, runId, name, goal, description }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (run.projectId) {
      return { projectId: run.projectId };
    }
    const ds = await ctx.db.get(run.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const dsFramework = ds.framework ?? 'react';
    if (dsFramework !== run.framework) {
      throwAppError('VALIDATION', {
        resource: 'journey-import',
        hint: 'framework-mismatch',
        message: `Framework mismatch when minting project: DS is ${dsFramework}, run is ${run.framework}.`,
      });
    }
    const slug = await findAvailableProjectSlug(
      ctx,
      run.workspaceId,
      slugify(name),
    );
    const shareSlug = await mintUniqueShareSlug(ctx);

    // Tag PR-review children with `source: 'pr-review'` and PR metadata.
    let source: 'journey-import' | 'pr-review' = 'journey-import';
    let prContext: Doc<'projects'>['prContext'];
    if (run.prReviewParentId) {
      const parent = await getRunOfKind(ctx, run.prReviewParentId, 'prReview');
      if (parent) {
        source = 'pr-review';
        prContext = {
          repo: parent.repo,
          prNumber: parent.prNumber,
          provider: parent.provider,
          host: parent.host,
        };
      } else {
        console.warn(
          `[mintProjectForRun] prReviewParentId ${run.prReviewParentId} not found for run ${run._id}; falling back to source='journey-import'.`,
        );
      }
    }

    const projectId = await ctx.db.insert('projects', {
      workspaceId: run.workspaceId,
      slug,
      name,
      goal,
      description,
      designSystemId: run.designSystemId,
      version: 1,
      statesCount: 0,
      transitionsCount: 0,
      createdBy: run.userId,
      updatedAt: Date.now(),
      framework: run.framework,
      shareSlug,
      source,
      prContext,
    });
    // Seed an empty Y.Doc snapshot so the log is non-empty before agent updates.
    // includes-trash: the row was just made or is being seeded.
    const seedRow = await ctx.db.get(projectId);
    if (seedRow) await insertSeedSnapshotRow(ctx, seedRow, '', `agent:${runId}`);
    await patchRun(ctx, runId, KIND, { projectId, updatedAt: Date.now() });
    return { projectId };
  },
});

export const { seedYjsForRun, appendYjsUpdate, flushProjectBody } = makeRunYjsWrites(KIND);

// Internal dev/test helpers (bypass user auth)

export const _devGetStatus = internalQuery({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return null;
    return {
      status: row.status,
      projectId: row.projectId ?? null,
      currentPhase: row.currentPhase ?? null,
      lastError: row.lastError ?? null,
      attemptId: row.attemptId ?? null,
      framework: row.framework,
      updatedAt: row.updatedAt,
    };
  },
});

export const _devListRecent = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const rows: RunOf<typeof KIND>[] = [];
    for await (const r of ctx.db.query('runs').order('desc')) {
      if (r.kind === KIND) rows.push(r);
      if (rows.length >= (limit ?? 5)) break;
    }
    return rows.map((r) => ({
      _id: r._id,
      createdAt: r._creationTime,
      status: r.status,
      currentPhase: r.currentPhase ?? null,
      projectId: r.projectId ?? null,
      targetedJourney: r.targetedJourney ?? null,
      prReviewParentId: r.prReviewParentId ?? null,
    }));
  },
});

export const _devListTurns = internalQuery({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const turns = await listRunTurns(ctx, runId);
    return turns.map((t) => ({
      turnIndex: t.turnIndex,
      role: t.role,
      kind: t.kind,
      content: t.content,
      ts: t.ts,
    }));
  },
});

export const _devSubmitRefinement = internalMutation({
  args: {
    runId: runIdArg,
    text: v.string(),
  },
  handler: async (ctx, { runId, text }) => {
    const trimmed = text.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'journey-import', hint: 'refinement-empty' });
    const row = await requireRunOfKind(ctx, runId, KIND);
    if (row.status !== 'idle') {
      throwAppError('CONFLICT', {
        resource: 'journey-import',
        hint: 'refine-not-idle',
        message: `Run is in ${row.status}, expected idle.`,
      });
    }
    if (!row.projectId) {
      throwAppError('CONFLICT', { resource: 'journey-import', hint: 'refine-no-project' });
    }
    const existingTurnsNext = (await lastRunTurnIndex(ctx, runId)) + 1;
    await appendRunTurn(ctx, runId, {
      turnIndex: existingTurnsNext,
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
    return { ok: true };
  },
});

export const _devAppendQueuedPrompt = internalMutation({
  args: {
    runId: runIdArg,
    text: v.string(),
  },
  handler: async (ctx, { runId, text }) => {
    const trimmed = text.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'journey-import', hint: 'prompt-empty' });
    const row = await requireRunOfKind(ctx, runId, KIND);
    const now = Date.now();
    const id = `qup_${now}_${Math.random().toString(36).slice(2, 10)}`;
    const next = row.queuedUserPrompts.concat({
      id,
      text: trimmed,
      ts: now,
      consumedAt: undefined,
    });
    await patchRun(ctx, runId, KIND, {
      queuedUserPrompts: next,
      updatedAt: now,
    });
    return { promptId: id };
  },
});

export const _devCreateRun = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    designSystemId: v.id('designSystems'),
    framework: v.union(v.literal('react'), v.literal('vue')),
    repoSource: v.object({
      kind: v.literal('github'),
      repo: v.optional(v.string()),
      ref: v.optional(v.string()),
    }),
    targetedJourney: v.optional(
      v.object({
        name: v.string(),
        summary: v.string(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: args.workspaceId,
      userId: args.userId,
      status: 'queued',
      repoSource: args.repoSource,
      designSystemId: args.designSystemId,
      framework: args.framework,
      journeys: [],
      targetedJourney: args.targetedJourney,
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
    return { runId };
  },
});
