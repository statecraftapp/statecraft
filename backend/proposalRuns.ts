// Proposal runs: clone the user's repo read-only for conventions, read the
// Statecraft project Y.Doc, generate a Markdown plan, and publish it (e.g. GitHub issue).
//
//   queued -> cloning_repo -> reading_project -> generating -> publishing_issue -> idle
//     ^_____________ submitRefinement (idle -> queued, PATCH issue) ________________|
//   any non-terminal -> cancel_requested -> idle | failed;  idle -> done (terminal)
//
// Worker auth uses `journey:run`; write access is gated by the GitHub App's Issues:Write scope.

import { v } from '../server/runtime/values';
import { openLocalAgentHandoff } from './localAgentTasks';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery, mutation } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import { peekLiveRunToken, requireRunToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import {
  pendingEditsFor,
  coveredComponentsFrom,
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
import {
  proposalDestinationValidator,
  proposalRepoSourceValidator,
  queuedUserPromptValidator,
} from './runFields';
import { getLiveProject } from './lib/liveProject';

// Facade for `runs` rows with `kind: 'proposal'`.
const KIND = 'proposal' as const;
const runIdArg = v.id('runs');

const EXPORT_UNIT_VALIDATOR = v.union(
  v.object({ kind: v.literal('project') }),
  v.object({ kind: v.literal('state'), stateId: v.string() }),
);

// Grounding repo: `repo` (`owner/name`) for github, or `host` + `repoPath` for git.
const REPO_SOURCE_VALIDATOR = proposalRepoSourceValidator;

// Publish target for the plan; absent defaults to 'github-issue'.
const DESTINATION_VALIDATOR = proposalDestinationValidator;

// Attempt fencing: refinement bumps attemptId so stale workers are rejected on write.
function ensureAttemptId(row: { attemptId?: string }, expectedAttemptId: string): void {
  ensureOutboundAttemptId(row, expectedAttemptId, 'proposal');
}

// -----------------------------------------------------------------------------
// User-facing (session-authed): create / cancel / refine / queue / reads
// -----------------------------------------------------------------------------

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    sourceProjectId: v.id('projects'),
    exportUnit: EXPORT_UNIT_VALIDATOR,
    repoSource: REPO_SOURCE_VALIDATOR,
    destination: v.optional(DESTINATION_VALIDATOR),
    // Optional creation-time context ("Context for the agent" in the Handoff
    // modal / --message on the CLI). Same 4k cap as refinement text.
    brief: v.optional(v.string()),
    // The name of the user's coding agent, when it writes the plan in place
    // of an Anthropic key. See `localAgentTasks.ts`.
    codingAgent: v.optional(v.string()),
  },
  handler: async (ctx, { workspaceId, sourceProjectId, exportUnit, repoSource, destination, brief: rawBrief, codingAgent }) => {
    const member = await requireMembership(ctx, workspaceId, 'editor');

    const project = await getLiveProject(ctx, sourceProjectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    if (project.workspaceId !== workspaceId) {
      throwAppError('VALIDATION', { resource: 'proposal', hint: 'project-workspace-mismatch' });
    }

    const brief = rawBrief?.trim() || undefined;
    if (brief && brief.length > 4_000) {
      throwAppError('VALIDATION', { resource: 'proposal', hint: 'brief-too-long' });
    }
    const resolvedRepoSource = await resolveOutboundRepoSource(ctx, member.userId, repoSource, {
      resource: 'proposal',
      verb: 'proposing',
      // Only `github-issue` writes to the repo; other destinations clone read-only for grounding.
      writes: (destination?.kind ?? 'github-issue') === 'github-issue',
    });

    const { designSystemId, framework } = await resolveProjectDesign(ctx, project);

    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId,
      userId: member.userId,
      status: 'queued',
      sourceProjectId,
      exportUnit,
      designSystemId,
      framework,
      repoSource: resolvedRepoSource,
      destination: destination ?? { kind: 'github-issue' },
      brief,
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
    if (codingAgent) {
      await openLocalAgentHandoff(ctx, { runId, userId: member.userId, workspaceId, agentName: codingAgent });
    }
    return { runId };
  },
});

/**
 * Plan-side twin of `exportRuns.createForDesignSystem`: produces one unified
 * proposal covering all pending component edits for a design system. Always
 * requires a repo to ground the plan (no folder arm).
 */
export const createForDesignSystem = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    designSystemId: v.id('designSystems'),
    repoSource: REPO_SOURCE_VALIDATOR,
    destination: v.optional(DESTINATION_VALIDATOR),
    brief: v.optional(v.string()),
    // The name of the user's coding agent, when it writes the plan in place
    // of an Anthropic key. See `localAgentTasks.ts`.
    codingAgent: v.optional(v.string()),
  },
  handler: async (ctx, { workspaceId, designSystemId, repoSource, destination, brief: rawBrief, codingAgent }) => {
    const member = await requireMembership(ctx, workspaceId, 'editor');

    const ds = await ctx.db.get(designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    if (ds!.workspaceId !== workspaceId) {
      throwAppError('VALIDATION', { resource: 'proposal', hint: 'ds-workspace-mismatch' });
    }

    const pending = await pendingEditsFor(ctx, ds!);
    if (pending.length === 0) {
      throwAppError('VALIDATION', { resource: 'proposal', hint: 'no-pending-edits' });
    }

    const brief = rawBrief?.trim() || undefined;
    if (brief && brief.length > 4_000) {
      throwAppError('VALIDATION', { resource: 'proposal', hint: 'brief-too-long' });
    }
    const resolvedRepoSource = await resolveOutboundRepoSource(ctx, member.userId, repoSource, {
      resource: 'proposal',
      verb: 'proposing',
      // Only `github-issue` writes to the repo; other destinations clone read-only for grounding.
      writes: (destination?.kind ?? 'github-issue') === 'github-issue',
    });

    const framework = pending[0].framework === 'vue' ? ('vue' as const) : ('react' as const);

    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId,
      userId: member.userId,
      status: 'queued',
      coveredComponents: coveredComponentsFrom(pending),
      exportUnit: { kind: 'components' },
      designSystemId,
      framework,
      repoSource: resolvedRepoSource,
      destination: destination ?? { kind: 'github-issue' },
      brief,
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
    if (codingAgent) {
      await openLocalAgentHandoff(ctx, { runId, userId: member.userId, workspaceId, agentName: codingAgent });
    }
    return { runId };
  },
});

export const cancel = makeRunCancel(KIND);

// Refinement: from `idle` with a published issue, the user types a follow-up
// and we flip back to `queued`; the worker re-claims, revises, and PATCHes
// the same issue (idempotent via the stored issueNumber).
export const submitRefinement = mutation({
  args: { runId: runIdArg, text: v.string() },
  handler: async (ctx, { runId, text }) => {
    const trimmed = text.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'proposal', hint: 'refinement-empty' });
    if (trimmed.length > 4_000) throwAppError('VALIDATION', { resource: 'proposal', hint: 'refinement-too-long' });
    const row = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, row.workspaceId, 'editor');
    if (row.status !== 'idle') {
      throwAppError('CONFLICT', {
        resource: 'proposal',
        hint: 'refine-not-idle',
        message: `Run is in ${row.status} — wait for the current plan to finish.`,
      });
    }
    if (row.issueNumber === undefined && row.planMarkdown === undefined) {
      throwAppError('CONFLICT', {
        resource: 'proposal',
        hint: 'refine-no-plan',
        message: 'Refinement only works after a plan has been produced.',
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
          v.literal('publishing_issue'),
          v.literal('idle'),
          v.literal('done'),
          v.literal('failed'),
        ),
      ),
      currentPhase: v.optional(v.string()),
      lastError: v.optional(v.string()),
      issueNumber: v.optional(v.number()),
      issueUrl: v.optional(v.string()),
      publishResult: v.optional(
        v.object({ externalId: v.optional(v.string()), url: v.optional(v.string()) }),
      ),
      planTitle: v.optional(v.string()),
      planMarkdown: v.optional(v.string()),
      queuedUserPrompts: v.optional(v.array(queuedUserPromptValidator)),
    }),
  },
  handler: async (ctx, { serviceToken, runId, expectedAttemptId, patch }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    ensureAttemptId(row, expectedAttemptId);
    assertStatusTransition(row.status, patch.status, 'proposal');

    const merged: RunPatch<typeof KIND> = { updatedAt: Date.now() };
    if (patch.status !== undefined) merged.status = patch.status;
    if (patch.currentPhase !== undefined) merged.currentPhase = patch.currentPhase;
    if (patch.lastError !== undefined) merged.lastError = patch.lastError;
    if (patch.issueNumber !== undefined) merged.issueNumber = patch.issueNumber;
    if (patch.issueUrl !== undefined) merged.issueUrl = patch.issueUrl;
    if (patch.publishResult !== undefined) merged.publishResult = patch.publishResult;
    if (patch.planTitle !== undefined) merged.planTitle = patch.planTitle;
    if (patch.planMarkdown !== undefined) merged.planMarkdown = patch.planMarkdown;
    if (patch.queuedUserPrompts !== undefined) merged.queuedUserPrompts = patch.queuedUserPrompts;
    await patchRun(ctx, runId, KIND, merged);
  },
});

export const getRunStatus = makeOutboundRunGetStatus(KIND);
export const getTurnsForRun = makeRunGetTurns(KIND);
export const appendTurn = makeOutboundRunAppendTurn(KIND);
export const drainQueuedPrompts = makeOutboundRunDrainQueuedPrompts(KIND);

// DS scope for the run, so `read_design` can reconcile Statecraft component
// names against the repo's real imports. Returns null when the source project
// resolved no DS row (plain HTML).
export const getDsForRun = makeOutboundRunGetDs(KIND);

// Resolve repo credential for the run (no anonymous fallback; null/suspended is fatal).
export const getRepoCredentialForRun = action({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }): Promise<RepoCredential | null> => {
    const resolved: {
      userId: Id<'users'>;
      repoRef: RepoRef | null;
      destinationKind: 'github-issue' | 'markdown' | 'linear' | 'notion';
    } = await ctx.runQuery(internal.proposalRuns._resolveRunForRepoCredential, {
      serviceToken,
      runId,
    });
    // Scope token to this repo; only `github-issue` needs Issues:Write, while
    // other destinations only clone read-only for grounding (`contents: 'read'`).
    const permissions: Record<string, string> =
      resolved.destinationKind === 'github-issue'
        ? { issues: 'write', contents: 'read' }
        : { contents: 'read' };
    return resolveRepoCredential(ctx, resolved.userId, resolved.repoRef, {
      permissions,
      scopeToRepo: true,
    });
  },
});

export const _resolveRunForRepoCredential = internalQuery({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekLiveRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    return {
      userId: run.userId,
      repoRef: toRepoRef(run.repoSource),
      destinationKind: run.destination?.kind ?? 'github-issue',
    };
  },
});

// Y.Doc hydration reads scoped to `sourceProjectId`, fetched in chunks.
/** Plan-side twin of `exportRuns.getComponentSetForRun`. */
export const getComponentSetForRun = makeOutboundRunGetComponentSet(KIND);

export const { listYjsIdsForRun, getYjsBytesForRun } = makeOutboundRunYjsReads(KIND);

// -----------------------------------------------------------------------------
// Internal test helpers (bypass user auth for smoke tests).
// -----------------------------------------------------------------------------

export const _devCreateRun = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    sourceProjectId: v.id('projects'),
    exportUnit: EXPORT_UNIT_VALIDATOR,
    repoSource: REPO_SOURCE_VALIDATOR,
    destination: v.optional(DESTINATION_VALIDATOR),
  },
  handler: async (ctx, { workspaceId, userId, sourceProjectId, exportUnit, repoSource, destination }) => {
    const project = await getLiveProject(ctx, sourceProjectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    const resolvedRepoSource = await resolveOutboundRepoSource(ctx, userId, repoSource, {
      resource: 'proposal',
      verb: 'proposing',
      writes: (destination?.kind ?? 'github-issue') === 'github-issue',
    });
    const { designSystemId, framework } = await resolveProjectDesign(ctx, project);
    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId,
      userId,
      status: 'queued',
      sourceProjectId,
      exportUnit,
      designSystemId,
      framework,
      repoSource: resolvedRepoSource,
      destination: destination ?? { kind: 'github-issue' },
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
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
      destination: row.destination?.kind ?? 'github-issue',
      issueNumber: row.issueNumber,
      issueUrl: row.issueUrl,
      planTitle: row.planTitle,
      planMarkdownLength: row.planMarkdown?.length,
    };
  },
});

export const _devSubmitRefinement = internalMutation({
  args: { runId: runIdArg, text: v.string() },
  handler: async (ctx, { runId, text }) => {
    await requireRunOfKind(ctx, runId, KIND);
    await appendRunTurn(ctx, runId, {
      turnIndex: (await lastRunTurnIndex(ctx, runId)) + 1,
      role: 'user',
      content: text.trim(),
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
