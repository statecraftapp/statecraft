// Imports carried out by the user's own coding agent.
//
// A design-system or journey import normally runs in the worker with an
// Anthropic key. This module lets the user's coding agent (Claude Code, Codex,
// Cursor, ...) carry out the same run through `statecraft mcp`, signed in as
// the user, with no key on the server.
//
// The run is an ordinary `dsImport` or `journeyImport` row with `codingAgent`
// set. The worker never claims or sweeps it (`isCodingAgentRun` in
// `lib/runs.ts`). The run page, review, publish and refinement work as for a
// worker run. The agent reads the user's decisions from the same fields the
// worker would:
//
// - Design system: `start_design_system_import` makes the run.
//   `check_local_design_system` reports each check through `recordCheck`.
//   `wait_for_user` hands the run to the user for review, then returns
//   "publish" once they press Publish (status `publishing`) or "change" once
//   they ask for changes (`submitRefinement` puts the run back to `analyzing`
//   with phase `refinement_queued`). `publish_local_design_system` then calls
//   `beginPublish`, and `completePublish` or `failPublish`.
// - Journey: `start_journey_import` makes the run. A survey run lists its
//   candidates with `propose_journeys`; `wait_for_user` returns the child runs
//   once the user picks (`journeyImports.markJourneysPicked`).
//   `create_project` with a `runId` links the project to its run, and
//   `finish_import` ends it.
//
// The MCP tools themselves are in `mcp.ts`. The CLI's local tools call the
// public mutations at the end of this file.

import { v } from '../server/runtime/values';
import { internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { requireMembership } from './workspaces';
import { auth } from './auth';
import { throwAppError } from './lib/appErrors';
import { repoSourceFromUrl } from './lib/repoUrl';
import { githubWebUrl } from './lib/providerUrls';
import { gitHostBaseUrl } from './lib/ssrfGuard';
import {
  appendRunTurn,
  insertRun,
  lastRunTurnIndex,
  listRunTurns,
  patchRun,
  type RunDoc,
  type RunOf,
  type RunPatch,
} from './lib/runs';
import { decideForAgent, feedbackSince, type WaitDecision as AgentWaitDecision } from './lib/agentRunDecision';
import { getLiveProject } from './lib/liveProject';

type DsRun = RunOf<'dsImport'>;
type JourneyRun = RunOf<'journeyImport'>;
type AgentRun = DsRun | JourneyRun;
type RepoSource = DsRun['repoSource'];

/** How long `wait_for_user` waits before telling the agent to call it again. */
export const WAIT_FOR_USER_MS = 20_000;
/** How often `wait_for_user` looks at the run while it waits. */
export const WAIT_POLL_MS = 2_000;

const MAX_AGENT_NAME = 60;
const MAX_MESSAGE = 4_000;
const MAX_BUILD_ATTEMPTS = 50;
const MAX_JOURNEYS = 20;

/** The phase turn written when the agent hands a run to the user. */
const REVIEW_REQUESTED_TURN = 'Waiting for you to review the import.';

type Fail = { ok: false; error: string };

function agentName(raw: string | undefined): string {
  const name = raw?.trim().slice(0, MAX_AGENT_NAME);
  return name || 'Coding agent';
}

function clip(text: string): string {
  return text.trim().slice(0, MAX_MESSAGE);
}

// ---------------------------------------------------------------- helpers

/** A workspace the user can edit, by id or slug, or their only one. */
async function resolveWorkspace(
  ctx: QueryCtx,
  userId: Id<'users'>,
  ref: string | undefined,
): Promise<{ ok: true; workspace: Doc<'workspaces'> } | Fail> {
  const memberships = await ctx.db
    .query('workspaceMembers')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();
  const editable = memberships.filter((m) => m.role === 'owner' || m.role === 'editor');
  const workspaces: Doc<'workspaces'>[] = [];
  for (const m of editable) {
    const ws = await ctx.db.get(m.workspaceId);
    if (ws) workspaces.push(ws);
  }
  const wanted = ref?.trim();
  if (wanted) {
    const hit = workspaces.find((w) => w._id === wanted || w.slug === wanted);
    if (hit) return { ok: true, workspace: hit };
    return { ok: false, error: `No workspace "${wanted}" that the user can edit. Call list_workspaces.` };
  }
  if (workspaces.length === 1) return { ok: true, workspace: workspaces[0] };
  if (workspaces.length === 0) {
    return { ok: false, error: 'The user cannot edit any workspace. Ask them to open Statecraft once.' };
  }
  return {
    ok: false,
    error: `The user can edit ${workspaces.length} workspaces. Pass workspaceId, from list_workspaces.`,
  };
}

/** Where the run reads its code from, for display on the run page. */
function repoSourceFor(args: { repoUrl?: string; branch?: string; folderName?: string }): RepoSource {
  const url = args.repoUrl?.trim();
  if (url) return repoSourceFromUrl({ url, branch: args.branch }, 'connect', 'design-system-import');
  const label = args.folderName?.trim().slice(0, 120);
  return { kind: 'folder', label: label || undefined };
}

/** The run, if it is an agent run owned by this user. */
async function ownAgentRun(
  ctx: QueryCtx,
  userId: Id<'users'>,
  runId: string,
): Promise<{ ok: true; run: AgentRun } | Fail> {
  const id = ctx.db.normalizeId('runs', runId);
  const row: RunDoc | null = id ? await ctx.db.get(id) : null;
  if (!row || (row.kind !== 'dsImport' && row.kind !== 'journeyImport') || !row.codingAgent) {
    return { ok: false, error: 'No import run with that runId. Start one with start_design_system_import or start_journey_import.' };
  }
  if (row.userId !== userId) {
    return { ok: false, error: 'That import run belongs to someone else.' };
  }
  return { ok: true, run: row };
}

async function touch(ctx: MutationCtx, run: AgentRun) {
  const now = Date.now();
  await ctx.db.patch(run._id, {
    codingAgent: { name: run.codingAgent!.name, lastSeenAt: now },
    updatedAt: now,
  });
}

async function addTurn(
  ctx: MutationCtx,
  runId: Id<'runs'>,
  role: Doc<'runTurns'>['role'],
  kind: Doc<'runTurns'>['kind'],
  content: string,
) {
  const turnIndex = (await lastRunTurnIndex(ctx, runId)) + 1;
  await appendRunTurn(ctx, runId, { turnIndex, role, kind, content });
}

/** The editor page that shows a run. */
function runPath(run: { _id: Id<'runs'>; workspaceId: Id<'workspaces'>; kind: 'dsImport' | 'journeyImport' }) {
  const segment = run.kind === 'dsImport' ? 'design-system-import' : 'journey-import';
  return `/w/${run.workspaceId}/${segment}/${run._id}`;
}

/** What the user asked for on the run page since the agent last handed it over. */
async function feedbackSinceReview(ctx: QueryCtx, runId: Id<'runs'>): Promise<string[]> {
  return feedbackSince(await listRunTurns(ctx, runId), REVIEW_REQUESTED_TURN);
}

// ------------------------------------------------------- start (MCP tools)

export const _startDsImport = internalMutation({
  args: {
    userId: v.id('users'),
    workspaceId: v.optional(v.string()),
    repoUrl: v.optional(v.string()),
    branch: v.optional(v.string()),
    folderName: v.optional(v.string()),
    agentName: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ ok: true; runId: Id<'runs'>; path: string; workspaceSlug: string } | Fail> => {
    const ws = await resolveWorkspace(ctx, args.userId, args.workspaceId);
    if (!ws.ok) return ws;
    let repoSource: RepoSource;
    try {
      repoSource = repoSourceFor(args);
    } catch {
      return { ok: false, error: 'repoUrl must be a full repository address, for example https://github.com/acme/ui.' };
    }
    const now = Date.now();
    const name = agentName(args.agentName);
    const runId = await insertRun<'dsImport'>(ctx, {
      kind: 'dsImport',
      workspaceId: ws.workspace._id,
      userId: args.userId,
      status: 'analyzing',
      currentPhase: 'agent_started',
      repoSource,
      queuedUserPrompts: [],
      codingAgent: { name, lastSeenAt: now },
      createdAt: now,
      updatedAt: now,
    });
    await addTurn(ctx, runId, 'system', 'phase', `${name} started the import.`);
    return {
      ok: true,
      runId,
      path: runPath({ _id: runId, workspaceId: ws.workspace._id, kind: 'dsImport' }),
      workspaceSlug: ws.workspace.slug,
    };
  },
});

export const _startJourneyImport = internalMutation({
  args: {
    userId: v.id('users'),
    workspaceId: v.optional(v.string()),
    designSystemId: v.optional(v.string()),
    repoUrl: v.optional(v.string()),
    branch: v.optional(v.string()),
    folderName: v.optional(v.string()),
    journeyName: v.optional(v.string()),
    journeySummary: v.optional(v.string()),
    agentName: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ ok: true; runId: Id<'runs'>; path: string; survey: boolean } | Fail> => {
    const ws = await resolveWorkspace(ctx, args.userId, args.workspaceId);
    if (!ws.ok) return ws;
    const workspaceId = ws.workspace._id;
    const systems = (
      await ctx.db
        .query('designSystems')
        .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
        .collect()
    ).filter((d) => !d.isEphemeral && !d.previewOfDesignSystemId);
    let ds: Doc<'designSystems'> | undefined;
    if (args.designSystemId?.trim()) {
      ds = systems.find((d) => d._id === args.designSystemId!.trim());
      if (!ds) return { ok: false, error: 'No design system with that id in the workspace. Call list_workspaces.' };
    } else if (systems.length === 1) {
      ds = systems[0];
    } else if (systems.length === 0) {
      return {
        ok: false,
        error: 'The workspace has no design system. Import one first with start_design_system_import.',
      };
    } else {
      return { ok: false, error: 'The workspace has several design systems. Pass designSystemId, from list_workspaces.' };
    }
    let repoSource: RepoSource;
    try {
      repoSource = repoSourceFor(args);
    } catch {
      return { ok: false, error: 'repoUrl must be a full repository address, for example https://github.com/acme/app.' };
    }
    const journeyName = args.journeyName?.trim().slice(0, 120);
    const now = Date.now();
    const name = agentName(args.agentName);
    const runId = await insertRun<'journeyImport'>(ctx, {
      kind: 'journeyImport',
      workspaceId,
      userId: args.userId,
      status: journeyName ? 'building' : 'surveying',
      currentPhase: 'agent_started',
      repoSource,
      designSystemId: ds._id,
      framework: ds.framework ?? 'react',
      journeys: [],
      targetedJourney: journeyName
        ? { name: journeyName, summary: args.journeySummary?.trim().slice(0, 1_000) ?? '' }
        : undefined,
      queuedUserPrompts: [],
      codingAgent: { name, lastSeenAt: now },
      createdAt: now,
      updatedAt: now,
    });
    await addTurn(
      ctx,
      runId,
      'system',
      'phase',
      journeyName ? `${name} started importing "${journeyName}".` : `${name} started looking for journeys.`,
    );
    return { ok: true, runId, path: runPath({ _id: runId, workspaceId, kind: 'journeyImport' }), survey: !journeyName };
  },
});

// --------------------------------------------------- progress (MCP tools)

/** Notes from the user the agent has not read yet, marked read. */
async function takeQueuedPrompts(ctx: MutationCtx, run: AgentRun): Promise<string[]> {
  const unread = run.queuedUserPrompts.filter((p) => p.consumedAt === undefined);
  if (unread.length === 0) return [];
  const now = Date.now();
  await ctx.db.patch(run._id, {
    queuedUserPrompts: run.queuedUserPrompts.map((p) => (p.consumedAt === undefined ? { ...p, consumedAt: now } : p)),
  });
  for (const p of unread) await addTurn(ctx, run._id, 'user', 'message', p.text);
  return unread.map((p) => p.text);
}

export const _reportProgress = internalMutation({
  args: { userId: v.id('users'), runId: v.string(), message: v.string() },
  handler: async (
    ctx,
    { userId, runId, message },
  ): Promise<{ ok: true; status: string; stopped: boolean; notes: string[] } | Fail> => {
    const owned = await ownAgentRun(ctx, userId, runId);
    if (!owned.ok) return owned;
    const run = owned.run;
    const stopped = run.status === 'failed' || run.status === 'done';
    if (!stopped && message.trim()) await addTurn(ctx, run._id, 'assistant', 'message', clip(message));
    await touch(ctx, run);
    const notes = stopped ? [] : await takeQueuedPrompts(ctx, run);
    return { ok: true, status: run.status, stopped, notes };
  },
});

export const _proposeJourneys = internalMutation({
  args: {
    userId: v.id('users'),
    runId: v.string(),
    journeys: v.array(
      v.object({
        name: v.string(),
        summary: v.string(),
        keyFiles: v.optional(v.array(v.string())),
        estStateCount: v.optional(v.number()),
      }),
    ),
  },
  handler: async (ctx, { userId, runId, journeys }): Promise<{ ok: true; count: number } | Fail> => {
    const owned = await ownAgentRun(ctx, userId, runId);
    if (!owned.ok) return owned;
    const run = owned.run;
    if (run.kind !== 'journeyImport' || run.targetedJourney || run.parentRunId) {
      return { ok: false, error: 'propose_journeys only works on a run started without journeyName.' };
    }
    if (run.status !== 'surveying' && run.status !== 'awaiting_pick') {
      return { ok: false, error: `The run is ${run.status}, so it cannot take a new list of journeys.` };
    }
    const list = journeys
      .filter((j) => j.name.trim())
      .slice(0, MAX_JOURNEYS)
      .map((j, i) => ({
        id: `j${i + 1}`,
        name: j.name.trim().slice(0, 120),
        summary: j.summary.trim().slice(0, 1_000),
        keyFiles: (j.keyFiles ?? []).slice(0, 20).map((f) => f.slice(0, 300)),
        estStateCount: Math.max(1, Math.min(30, Math.round(j.estStateCount ?? 4))),
        picked: false,
      }));
    if (list.length === 0) return { ok: false, error: 'Give at least one journey with a name.' };
    await patchRun(ctx, run._id, 'journeyImport', {
      journeys: list,
      status: 'awaiting_pick',
      currentPhase: 'awaiting_pick',
      updatedAt: Date.now(),
    });
    await addTurn(ctx, run._id, 'assistant', 'message', `Found ${list.length} journeys: ${list.map((j) => j.name).join(', ')}.`);
    await touch(ctx, run);
    return { ok: true, count: list.length };
  },
});

export const _finishImport = internalMutation({
  args: { userId: v.id('users'), runId: v.string(), failed: v.boolean(), message: v.string() },
  handler: async (ctx, { userId, runId, failed, message }): Promise<{ ok: true } | Fail> => {
    const owned = await ownAgentRun(ctx, userId, runId);
    if (!owned.ok) return owned;
    const run = owned.run;
    if (run.status === 'done' || run.status === 'failed') return { ok: true };
    const now = Date.now();
    if (run.kind === 'dsImport') {
      if (!failed) {
        return { ok: false, error: 'A design-system import ends when publish_local_design_system succeeds. Pass failed: true to give up.' };
      }
      await patchRun(ctx, run._id, 'dsImport', {
        status: 'failed',
        currentPhase: 'agent_gave_up',
        lastError: clip(message) || 'The coding agent stopped the import.',
        updatedAt: now,
      });
      await ctx.scheduler.runAfter(0, internal.dsImportNotify.reconcile, { runId: run._id });
    } else {
      if (!failed && !run.projectId) {
        return { ok: false, error: 'Create the project with create_project, passing this runId, before finishing.' };
      }
      await patchRun(ctx, run._id, 'journeyImport', failed
        ? { status: 'failed', currentPhase: 'agent_gave_up', lastError: clip(message) || 'The coding agent stopped the import.', updatedAt: now }
        : { status: 'done', currentPhase: 'agent_finished', updatedAt: now });
    }
    if (message.trim()) await addTurn(ctx, run._id, 'assistant', 'message', clip(message));
    await touch(ctx, run);
    return { ok: true };
  },
});

/** `create_project` with a `runId`: tie the new project to its journey run. */
export const _linkProjectToRun = internalMutation({
  args: { userId: v.id('users'), runId: v.string(), projectId: v.id('projects') },
  handler: async (ctx, { userId, runId, projectId }): Promise<{ ok: true } | Fail> => {
    const owned = await ownAgentRun(ctx, userId, runId);
    if (!owned.ok) return owned;
    const run = owned.run;
    if (run.kind !== 'journeyImport') return { ok: false, error: 'That runId is a design-system import.' };
    const project = await getLiveProject(ctx, projectId);
    if (!project || project.workspaceId !== run.workspaceId) {
      return { ok: false, error: 'The project is not in the run’s workspace.' };
    }
    await ctx.db.patch(projectId, { source: 'journey-import' });
    await patchRun(ctx, run._id, 'journeyImport', {
      projectId,
      status: run.status === 'surveying' ? 'building' : run.status,
      currentPhase: 'building',
      updatedAt: Date.now(),
    });
    await touch(ctx, run);
    return { ok: true };
  },
});

/** Which workspace and design system `create_project` should use for a run. */
export const _runTarget = internalQuery({
  args: { userId: v.id('users'), runId: v.string() },
  handler: async (
    ctx,
    { userId, runId },
  ): Promise<{ ok: true; workspaceId: Id<'workspaces'>; designSystemId: Id<'designSystems'>; journeyName?: string; projectId?: Id<'projects'> } | Fail> => {
    const owned = await ownAgentRun(ctx, userId, runId);
    if (!owned.ok) return owned;
    const run = owned.run;
    if (run.kind !== 'journeyImport') return { ok: false, error: 'That runId is a design-system import.' };
    if (!run.targetedJourney) {
      return { ok: false, error: 'This run lists journeys for the user to pick. Build each picked journey under the runId that wait_for_user returned for it.' };
    }
    return {
      ok: true,
      workspaceId: run.workspaceId,
      designSystemId: run.designSystemId,
      journeyName: run.targetedJourney.name,
      projectId: run.projectId,
    };
  },
});

/** `resume_import`: where a run stands, and what the agent should do next. */
export const _resumeInfo = internalMutation({
  args: { userId: v.id('users'), runId: v.string(), agentName: v.optional(v.string()) },
  handler: async (ctx, { userId, runId, agentName: rawName }): Promise<{ ok: true; text: string; status: string } | Fail> => {
    const owned = await ownAgentRun(ctx, userId, runId);
    if (!owned.ok) return owned;
    const run = owned.run;
    const name = rawName?.trim() ? agentName(rawName) : run.codingAgent!.name;
    await ctx.db.patch(run._id, { codingAgent: { name, lastSeenAt: Date.now() }, updatedAt: Date.now() });
    const ws = await ctx.db.get(run.workspaceId);
    const where =
      run.repoSource.kind === 'github'
        ? `the repository ${githubWebUrl()}/${run.repoSource.repo}`
        : run.repoSource.kind === 'git'
          ? `the repository ${gitHostBaseUrl(run.repoSource.host ?? '')}/${run.repoSource.repoPath}`
          : `the folder ${run.repoSource.label ? `"${run.repoSource.label}"` : 'the user chose'}`;
    const lines = [`This is a ${run.kind === 'dsImport' ? 'design-system' : 'journey'} import of ${where}, in workspace "${ws?.slug ?? run.workspaceId}". It is ${run.status}.`];
    if (run.status === 'done' || run.status === 'failed') {
      lines.push('It has ended. There is nothing to continue. Start a new import if the user wants one.');
    } else if (run.kind === 'dsImport') {
      if (run.status === 'publishing') {
        lines.push('The user pressed Publish. Call publish_local_design_system with this runId and the statecraft.yaml in that code.');
      } else if (run.status === 'idle') {
        lines.push('It is waiting for the user to review it. Call wait_for_user with this runId.');
      } else {
        lines.push('Work in that code: call design_system_guide, check statecraft.yaml with check_local_design_system and this runId until it passes, then call wait_for_user.');
      }
    } else if (run.status === 'awaiting_pick') {
      lines.push('It is waiting for the user to pick journeys. Call wait_for_user with this runId.');
    } else if (run.status === 'surveying') {
      lines.push('Find the main journeys in that code and call propose_journeys, then wait_for_user.');
    } else {
      lines.push(
        run.projectId
          ? `Its project is ${run.projectId}. Call read_project, finish the states, then call finish_import with this runId.`
          : 'Call create_project with this runId, write the states, then call finish_import.',
      );
    }
    return { ok: true, text: lines.join('\n'), status: run.status };
  },
});

// ------------------------------------------------- wait_for_user (MCP tool)

export type WaitDecision = AgentWaitDecision<Id<'runs'>>;

/**
 * Start waiting: hand a checked design-system import to the user for review.
 * Returns an error when there is nothing for the user to look at yet.
 */
export const _beginWait = internalMutation({
  args: { userId: v.id('users'), runId: v.string() },
  handler: async (ctx, { userId, runId }): Promise<{ ok: true; runId: Id<'runs'> } | Fail> => {
    const owned = await ownAgentRun(ctx, userId, runId);
    if (!owned.ok) return owned;
    const run = owned.run;
    await touch(ctx, run);
    if (run.kind === 'journeyImport') {
      if (run.targetedJourney) {
        return { ok: false, error: 'There is nothing to wait for on this run. Build the journey, then call finish_import.' };
      }
      if (run.status === 'surveying') {
        return { ok: false, error: 'Call propose_journeys with the journeys you found first.' };
      }
      return { ok: true, runId: run._id };
    }
    // A change request the agent has not picked up yet: `_waitDecision`
    // hands it over. Moving the run back to review here would lose it.
    if (run.status === 'analyzing' && run.currentPhase === 'refinement_queued') {
      return { ok: true, runId: run._id };
    }
    if (run.status === 'analyzing' || run.status === 'building') {
      const last = run.buildAttempts?.[run.buildAttempts.length - 1];
      if (!run.generatedManifest || !last?.ok) {
        return {
          ok: false,
          error:
            'Run check_local_design_system with this runId and fix every error first. If check_local_design_system does not accept a runId, update the statecraft CLI.',
        };
      }
      await patchRun(ctx, run._id, 'dsImport', {
        status: 'idle',
        currentPhase: 'awaiting_publish_confirmation',
        lastError: undefined,
        classifiedHint: undefined,
        lastErrorCommand: undefined,
        updatedAt: Date.now(),
      });
      await addTurn(ctx, run._id, 'system', 'phase', REVIEW_REQUESTED_TURN);
      await ctx.scheduler.runAfter(0, internal.dsImportNotify.reconcile, { runId: run._id });
    }
    return { ok: true, runId: run._id };
  },
});

/** What the user has decided so far. `waiting` until they act. */
export const _waitDecision = internalQuery({
  args: { runId: v.id('runs') },
  handler: async (ctx, { runId }): Promise<WaitDecision> => {
    const run = await ctx.db.get(runId);
    if (!run || (run.kind !== 'dsImport' && run.kind !== 'journeyImport')) return decideForAgent(null, []);
    const wantsChange = run.kind === 'dsImport' && run.status === 'analyzing' && run.currentPhase === 'refinement_queued';
    return decideForAgent<Id<'runs'>>(run, wantsChange ? await feedbackSinceReview(ctx, run._id) : []);
  },
});

/** The agent picked up a "change" request: back to work. */
export const _ackChange = internalMutation({
  args: { runId: v.id('runs') },
  handler: async (ctx, { runId }) => {
    const run = await ctx.db.get(runId);
    if (run?.kind !== 'dsImport' || run.currentPhase !== 'refinement_queued') return;
    await patchRun(ctx, runId, 'dsImport', { currentPhase: 'agent_refining', updatedAt: Date.now() });
  },
});

// ----------------------------------------------- CLI local tools (public)

async function requireOwnDsRun(ctx: MutationCtx, runId: Id<'runs'>): Promise<DsRun> {
  const row = await ctx.db.get(runId);
  if (!row || row.kind !== 'dsImport' || !row.codingAgent) {
    throwAppError('NOT_FOUND', { resource: 'design-system-import' });
  }
  const member = await requireMembership(ctx, row.workspaceId, 'editor');
  if (member.userId !== row.userId) throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'design-system-import' });
  return row;
}

const renderStatusValidator = v.object({
  name: v.string(),
  status: v.union(v.literal('ok'), v.literal('error'), v.literal('skipped')),
  message: v.optional(v.string()),
});

/**
 * `check_local_design_system` with a `runId`: record one check on the run, so
 * the run page shows its components, render results and manifest.
 */
export const recordCheck = mutation({
  args: {
    runId: v.id('runs'),
    ok: v.boolean(),
    summary: v.string(),
    framework: v.optional(v.union(v.literal('react'), v.literal('vue'))),
    name: v.optional(v.string()),
    slug: v.optional(v.string()),
    statecraftYaml: v.optional(v.string()),
    dsYaml: v.optional(v.string()),
    components: v.optional(
      v.array(
        v.object({
          name: v.string(),
          description: v.optional(v.string()),
          category: v.optional(v.string()),
          snippet: v.optional(v.string()),
        }),
      ),
    ),
    renderStatus: v.optional(v.array(renderStatusValidator)),
    stage: v.optional(v.string()),
    error: v.optional(v.string()),
    startedAtMs: v.number(),
  },
  handler: async (ctx, args) => {
    const run = await requireOwnDsRun(ctx, args.runId);
    if (run.status !== 'analyzing' && run.status !== 'building' && run.status !== 'idle') {
      return { recorded: false, status: run.status };
    }
    const now = Date.now();
    const attempt = {
      attemptId: `chk_${now}_${Math.random().toString(36).slice(2, 8)}`,
      startedAtMs: args.startedAtMs,
      completedAtMs: now,
      phase: args.ok ? ('done' as const) : ('build' as const),
      ok: args.ok,
      classifiedError: args.ok ? undefined : (args.stage ?? 'check_failed').slice(0, 200),
      hint: args.ok ? undefined : args.error?.slice(0, 2_000),
    };
    const attempts = [...(run.buildAttempts ?? []), attempt].slice(-MAX_BUILD_ATTEMPTS);
    const patch: RunPatch<'dsImport'> = {
      buildAttempts: attempts,
      // A check after the user's review means the agent is changing it again.
      status: run.status === 'idle' ? 'analyzing' : run.status,
      // Keep a change request the agent has not picked up yet.
      currentPhase:
        run.currentPhase === 'refinement_queued'
          ? 'refinement_queued'
          : args.ok
            ? 'agent_check_passed'
            : 'agent_check_failed',
      updatedAt: now,
    };
    if (args.ok && args.statecraftYaml) {
      patch.generatedManifest = { statecraftYaml: args.statecraftYaml, dsYaml: args.dsYaml ?? '' };
    }
    if (args.framework || args.name || args.slug) {
      patch.proposedConfig = {
        ...(run.proposedConfig ?? {}),
        ...(args.framework ? { framework: args.framework } : {}),
        ...(args.name ? { name: args.name.slice(0, 120) } : {}),
        ...(args.slug ? { slug: args.slug.slice(0, 64) } : {}),
      };
    }
    if (args.components) {
      patch.proposedComponents = args.components.slice(0, 500).map((c) => ({
        name: c.name.slice(0, 200),
        description: (c.description ?? '').slice(0, 1_000),
        category: c.category?.slice(0, 100),
        snippet: c.snippet?.slice(0, 4_000),
        included: true,
      }));
    }
    if (args.renderStatus) {
      patch.componentRenderStatus = args.renderStatus.slice(0, 500).map((s) => ({
        ...s,
        message: s.message?.slice(0, 2_000),
      }));
    }
    await patchRun(ctx, run._id, 'dsImport', patch);
    await addTurn(ctx, run._id, 'tool', 'tool_result', clip(args.summary));
    await touch(ctx, run);
    return { recorded: true, status: patch.status ?? run.status };
  },
});

/**
 * `publish_local_design_system` with a `runId`: publish only once the user
 * has pressed Publish on the run page.
 */
export const beginPublish = mutation({
  args: { runId: v.id('runs') },
  handler: async (ctx, { runId }) => {
    const run = await requireOwnDsRun(ctx, runId);
    await touch(ctx, run);
    if (run.status === 'done' && run.finalDesignSystemId) {
      return { ok: false as const, message: 'This import is already published.' };
    }
    if (run.status !== 'publishing') {
      return {
        ok: false as const,
        message:
          'The user has not pressed Publish yet. Call wait_for_user with this runId and publish when it says so.',
      };
    }
    await patchRun(ctx, runId, 'dsImport', { currentPhase: 'agent_publishing', updatedAt: Date.now() });
    return { ok: true as const };
  },
});

export const completePublish = mutation({
  args: { runId: v.id('runs'), designSystemId: v.id('designSystems') },
  handler: async (ctx, { runId, designSystemId }) => {
    const run = await requireOwnDsRun(ctx, runId);
    const ds = await ctx.db.get(designSystemId);
    if (!ds || ds.workspaceId !== run.workspaceId) throwAppError('NOT_FOUND', { resource: 'design-system' });
    await patchRun(ctx, runId, 'dsImport', {
      status: 'done',
      currentPhase: 'published',
      finalDesignSystemId: designSystemId,
      lastError: undefined,
      updatedAt: Date.now(),
    });
    await addTurn(ctx, runId, 'system', 'phase', `Published ${ds.name}.`);
    await touch(ctx, run);
  },
});

export const failPublish = mutation({
  args: { runId: v.id('runs'), error: v.string() },
  handler: async (ctx, { runId, error }) => {
    const run = await requireOwnDsRun(ctx, runId);
    if (run.status !== 'publishing') return;
    await patchRun(ctx, runId, 'dsImport', {
      status: 'failed',
      currentPhase: 'publish_failed',
      lastError: clip(error) || 'Publishing failed.',
      updatedAt: Date.now(),
    });
    await touch(ctx, run);
    await ctx.scheduler.runAfter(0, internal.dsImportNotify.reconcile, { runId });
  },
});

// -------------------------------------------------------- browser (public)

/**
 * The newest import the signed-in user's coding agent started in this
 * workspace since `since`. The "Import with your coding agent" screen watches
 * this and opens the run as soon as it appears.
 */
export const latestForMe = query({
  args: {
    workspaceId: v.id('workspaces'),
    kind: v.union(v.literal('dsImport'), v.literal('journeyImport')),
    since: v.number(),
  },
  handler: async (ctx, { workspaceId, kind, since }) => {
    let member;
    try {
      member = await requireMembership(ctx, workspaceId, 'viewer');
    } catch {
      return null;
    }
    const rows = await ctx.db
      .query('runs')
      .withIndex('by_workspace_kind', (q) => q.eq('workspaceId', workspaceId).eq('kind', kind))
      .order('desc')
      .take(20);
    const hit = rows.find(
      (r) =>
        r.userId === member.userId &&
        r.createdAt >= since &&
        (r.kind === 'dsImport' || r.kind === 'journeyImport') &&
        r.codingAgent !== undefined &&
        !(r.kind === 'journeyImport' && r.parentRunId),
    );
    return hit ? { runId: hit._id } : null;
  },
});

// ------------------------------------------------- connection (MCP + page)

/** Record that the user's coding agent started a session. At most once a minute. */
export const _recordConnection = internalMutation({
  args: { userId: v.id('users') },
  handler: async (ctx, { userId }) => {
    const now = Date.now();
    const row = await ctx.db
      .query('codingAgentConnections')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .unique();
    if (!row) {
      await ctx.db.insert('codingAgentConnections', { userId, lastConnectedAt: now });
    } else if (now - row.lastConnectedAt > 60_000) {
      await ctx.db.patch(row._id, { lastConnectedAt: now });
    }
  },
});

/** When the signed-in user's coding agent last connected to this server, or null. */
export const myConnection = query({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return null;
    const row = await ctx.db
      .query('codingAgentConnections')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .unique();
    return row ? { lastConnectedAt: row.lastConnectedAt } : null;
  },
});
