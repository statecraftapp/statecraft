// Proposal runs (issue #208). The "plan" outbound agent: read a Statecraft
// project out of its Y.Doc, clone the user's real repo read-only for
// conventions, generate an implementation plan (Markdown), and publish it as a
// GitHub issue. No repo writes, no verify: the lower-risk first slice of
// the export-to-PR path (issue #186, see convex/exportRuns.ts).
//
//   queued ─► cloning_repo ─► reading_project ─► generating ─► publishing_issue
//     ▲                                                              │
//     └──────────── submitRefinement (idle→queued, PATCH issue) ◄────┘ (idle)
//    any non-terminal ─► cancel_requested ─► idle | failed
//    idle ─► done  (user closes; terminal)
//
// Run by the agent worker. Reuses the existing `journey:run` service-token
// scope; the read/write split lives in the GitHub App's granted permissions
// (Issues: Write), not the token. Modeled on `journeyImports.ts` (run
// mutations + Y.Doc reads) and `prReviewRuns.ts` (attemptId fencing +
// mandatory-install gate). See .claude/docs/proposal.md.

import { v } from '../server/runtime/values';
import { openLocalAgentHandoff } from './localAgentTasks';
import { cancelRunRow } from './runFailure';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { Id } from './_generated/dataModel';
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
  type RunPatch,
  VANISHED_RUN_STATUS,
} from './lib/runs';
import {
  proposalDestinationValidator,
  proposalRepoSourceValidator,
  queuedUserPromptValidator,
} from './runFields';
import { getLiveProject } from './lib/liveProject';

// This module is the facade for `runs` rows with `kind: 'proposal'`. Function
// names are unchanged; every run id is checked to be this kind.
const KIND = 'proposal' as const;
const runIdArg = v.id('runs');

const EXPORT_UNIT_VALIDATOR = v.union(
  v.object({ kind: v.literal('project') }),
  v.object({ kind: v.literal('state'), stateId: v.string() }),
);

// The repo the plan is grounded in. Since issue #207 this is no longer
// GitHub-only, which made the host-neutral destinations (Linear, Notion,
// Markdown) reachable for a GitLab user too. `repo` is the github arm's
// `owner/name`; the git arm carries `host` + `repoPath`, which may be a
// nested GitLab group.
const REPO_SOURCE_VALIDATOR = proposalRepoSourceValidator;

// Where the finished plan is published. The repo (REPO_SOURCE_VALIDATOR) is
// always cloned to ground the plan; the destination only decides where the
// plan lands. Native connectors (linear/notion/…) grow this union in later
// phases. Absent ⇒ 'github-issue' (back-compat for pre-destination rows).
const DESTINATION_VALIDATOR = proposalDestinationValidator;

// Attempt fencing: a refinement re-dispatch bumps the attemptId, so any stale
// worker still mid-generation on the prior attempt is rejected on its next
// write and bows out. Thin wrapper over the shared core so call sites stay
// `ensureAttemptId(row, expectedAttemptId)`; see convex/lib/outboundRun.ts.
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
      // Only `github-issue` writes to the repo. Linear, Notion and Markdown
      // clone it read-only to ground the plan, which is why issue #207 makes
      // them reachable on any host.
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
 * The plan-side twin of `exportRuns.createForDesignSystem` (issue #164): one
 * plan covering every pending edit against a design system.
 *
 * A plan spanning both components, rather than one per component, describes a
 * change like "here is the change across Badge and Button" better than two
 * tickets that each tell half the story. That is why the plan destinations
 * take this scope rather than greying out the way `scopeConflict` greys them
 * for a multi-frame selection.
 *
 * A repo is still required, for the same reason every plan needs one: to
 * ground the proposal in real files. Unlike the export twin there is no
 * folder arm, since a plan is published to GitHub/Linear/Notion/Markdown,
 * never written to disk.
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
      // Only `github-issue` writes to the repo. Linear, Notion and Markdown
      // clone it read-only to ground the plan, which is why issue #207 makes
      // them reachable on any host.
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

export const appendQueuedPrompt = mutation({
  args: { runId: runIdArg, text: v.string() },
  handler: async (ctx, { runId, text }) => {
    const trimmed = text.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'proposal', hint: 'prompt-empty' });
    if (trimmed.length > 4_000) throwAppError('VALIDATION', { resource: 'proposal', hint: 'prompt-too-long' });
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

// DS scope for the run, so `read_design` can reconcile Statecraft component
// names against the repo's real imports. Returns null when the source project
// resolved no DS row (plain HTML).
export const getDsForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    return loadDsProjectionForRun(ctx, run.designSystemId);
  },
});

// Mint a GitHub App installation token for the run's repo owner. Whether the
// token can post issues depends on the App's granted Issues: Write scope; the
// worker's issue POST 403s and classifies (`forbidden_needs_write`) if the
// install predates the escalation. Treats null/suspended as a hard failure
// (unlike journey-import, a proposal cannot fall back to anonymous access).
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
    // Least-privilege (issue #210 Finding 4): scope the token to just this repo.
    // Only the 'github-issue' destination writes an issue, so only it needs
    // Issues:Write. Every other destination clones read-only for grounding, so
    // Contents:Read suffices (and a read-only install, or a read-only non-GitHub
    // connection, can still complete it). Issue #207 made this arm reachable at
    // all because of that asymmetry: Linear, Notion and Markdown were already
    // host-neutral, and grounding was the only thing tying them to GitHub.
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

// Y.Doc hydration reads, scoped to `sourceProjectId` (the one place the copy
// must be edited carefully; journey-import reads its own `projectId`). The
// worker lists ids then fetches bytes in chunks (8 ids/query) to stay under
// Convex's per-execution read limit.
/** Plan-side twin of `exportRuns.getComponentSetForRun`. */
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
      resolveRunProjectId(run.sourceProjectId, run.coveredComponents, projectId),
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
      resolveRunProjectId(run.sourceProjectId, run.coveredComponents, projectId),
      ids,
    );
  },
});

// -----------------------------------------------------------------------------
// Dev-only helpers: bypass auth for `npx convex run` smoke tests (Phase 0).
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
