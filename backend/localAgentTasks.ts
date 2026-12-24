// Worker runs whose model part the user's own coding agent carries out.
//
// Component import, trace, Figma import, proposal, export and the PR-review
// survey call a model with a set of tools. Without an Anthropic key, the user
// can have their coding agent (Claude Code, Codex) do that part instead:
//
// 1. The run's `create` mutation is given `codingAgent` and calls
//    `openLocalAgentHandoff`, in the same transaction as the run.
// 2. The worker claims the run as usual and does everything that is not the
//    model: cloning, page capture, Figma fetches, render checks, git writes.
//    Where it would call the model, it publishes a task instead
//    (`workerPublishTask`): its own system prompt, first message and tools.
// 3. The user's agent, started by the desktop app, reads the task through
//    `statecraft mcp` (`read_run_task`), and calls the task's tools
//    (`call_run_tool`). The worker runs each call (`workerPoll`,
//    `workerCompleteCall`) through the same code and mutations it uses with
//    a key, so results land exactly as they would.
// 4. The agent ends the task with `finish_run_task`. The worker carries on.
//
// The MCP tools are in `mcp.ts`. The worker side is
// `services/journey-worker/src/localAgentBridge.ts`.

import { v } from '../server/runtime/values';
import { internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import { auth } from './auth';
import { peekRunToken, requireRunToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { isTerminal } from './lib/runs';
import {
  agentRunOutcome,
  agentWorkOpen,
  decideAgentTask,
  handoffParentRunId,
  handoffWorkRun,
  parseTaskTools,
  type AgentRunOutcome,
  type AgentTaskView,
} from './lib/localAgentTask';

const MAX_AGENT_NAME = 60;
const MAX_SUMMARY = 2_000;
const MAX_INPUT_CHARS = 8_000_000;
const MAX_RESULT_CHARS = 8_000_000;
const MAX_ERROR_CHARS = 4_000;

type Fail = { ok: false; error: string };

/**
 * Hand the model part of a new run to the user's coding agent. Called by a
 * run's `create` mutation, so the worker never sees the run without it.
 */
export async function openLocalAgentHandoff(
  ctx: MutationCtx,
  args: { runId: Id<'runs'>; userId: Id<'users'>; workspaceId: Id<'workspaces'>; agentName: string },
): Promise<void> {
  const name = args.agentName.trim().slice(0, MAX_AGENT_NAME) || 'Coding agent';
  const existing = await ctx.db
    .query('localAgentHandoffs')
    .withIndex('by_run', (q) => q.eq('runId', args.runId))
    .unique();
  if (existing) {
    await ctx.db.patch(existing._id, { agentName: name, agentError: undefined });
    return;
  }
  await ctx.db.insert('localAgentHandoffs', {
    runId: args.runId,
    userId: args.userId,
    workspaceId: args.workspaceId,
    agentName: name,
    createdAt: Date.now(),
  });
}

/** Delete a run's handoff, its tasks and their calls. */
export async function deleteLocalAgentHandoff(ctx: MutationCtx, runId: Id<'runs'>): Promise<void> {
  const handoff = await handoffForRun(ctx, runId);
  if (!handoff) return;
  for (const status of ['open', 'finished', 'cancelled'] as const) {
    const tasks = await ctx.db
      .query('localAgentTasks')
      .withIndex('by_handoff_status', (q) => q.eq('handoffId', handoff._id).eq('status', status))
      .collect();
    for (const task of tasks) {
      for (const callStatus of ['pending', 'done'] as const) {
        const calls = await ctx.db
          .query('localAgentToolCalls')
          .withIndex('by_task_status', (q) => q.eq('taskId', task._id).eq('status', callStatus))
          .collect();
        for (const call of calls) await ctx.db.delete(call._id);
      }
      await ctx.db.delete(task._id);
    }
  }
  await ctx.db.delete(handoff._id);
}

async function handoffForRun(ctx: QueryCtx, runId: Id<'runs'>) {
  return await ctx.db
    .query('localAgentHandoffs')
    .withIndex('by_run', (q) => q.eq('runId', runId))
    .unique();
}

/**
 * The handoff a run's tasks go to. A PR review's render runs use their
 * parent's, so one agent session carries out the survey and every render.
 * Journeys picked from a survey use the survey's in the same way.
 */
async function handoffServing(ctx: QueryCtx, runId: Id<'runs'>) {
  const own = await handoffForRun(ctx, runId);
  if (own) return own;
  const parentId = handoffParentRunId(await ctx.db.get(runId));
  return parentId ? await handoffForRun(ctx, parentId) : null;
}

/**
 * The handoff's run as its coding agent sees it. A survey whose journeys
 * were picked counts as building while any pick still builds.
 */
async function handoffWorkState(ctx: QueryCtx, handoff: Doc<'localAgentHandoffs'>) {
  const run = await ctx.db.get(handoff.runId);
  if (run?.kind !== 'journeyImport' || run.status !== 'done') return run;
  const children = await ctx.db
    .query('runs')
    .withIndex('by_parent', (q) => q.eq('parentRunId', handoff.runId))
    .collect();
  return handoffWorkRun(run, children);
}

/**
 * Clear what the last coding agent on a run's handoff reported when it
 * stopped. Called when the user gives the run new work, such as a
 * refinement or picked journeys, before a new agent starts.
 */
export async function clearServingAgentError(ctx: MutationCtx, runId: Id<'runs'>): Promise<void> {
  const handoff = await handoffServing(ctx, runId);
  if (handoff?.agentError) await ctx.db.patch(handoff._id, { agentError: undefined });
}

/**
 * True when a run on a shared coding agent must wait to be claimed. A
 * survey's picked journeys share the survey's agent session, and a PR
 * review's render runs share the review's. The agent works on 1 of them at
 * a time, so the worker claims one only when no sibling on the same handoff
 * is still held by a worker. A waiting run then holds none of the worker's
 * parallel slots.
 *
 * A sibling counts as held while its run has not ended and its run token is
 * still live. A run that fails or times out has ended, and a token lasts at
 * most 3 hours, so a stuck sibling cannot hold up the rest for longer.
 */
export async function waitsForAgentSibling(ctx: QueryCtx, run: Doc<'runs'>): Promise<boolean> {
  const parentId = handoffParentRunId(run);
  if (parentId === undefined) return false;
  if (await handoffForRun(ctx, run._id)) return false;
  if (!(await handoffForRun(ctx, parentId))) return false;
  const siblings =
    run.kind === 'journeyImport' && run.prReviewParentId !== undefined
      ? ctx.db.query('runs').withIndex('by_pr_review_parent', (q) => q.eq('prReviewParentId', parentId))
      : ctx.db.query('runs').withIndex('by_parent', (q) => q.eq('parentRunId', parentId));
  const now = Date.now();
  for await (const sibling of siblings) {
    // A PR review's design system build is not a sibling: it does not use the agent.
    if (sibling.kind !== 'journeyImport') continue;
    if (sibling._id === run._id || isTerminal(sibling.status)) continue;
    const tokens = await ctx.db
      .query('serviceTokens')
      .withIndex('by_run', (q) => q.eq('runId', sibling._id))
      .collect();
    if (tokens.some((t) => t.expiresAt === undefined || t.expiresAt > now)) return true;
  }
  return false;
}

// The task the agent works on next: the oldest open task whose run has not
// ended. A run that fails or times out can leave its task open, and the
// tasks queued behind it must not wait for it.
async function oldestOpenTask(ctx: QueryCtx, handoffId: Id<'localAgentHandoffs'>) {
  const open = ctx.db
    .query('localAgentTasks')
    .withIndex('by_handoff_status', (q) => q.eq('handoffId', handoffId).eq('status', 'open'))
    .order('asc');
  for await (const task of open) {
    const run = await ctx.db.get(task.runId);
    if (run && !isTerminal(run.status)) return task;
  }
  return null;
}

// ------------------------------------------------------------ worker side

/** Is the model part of this run carried out by the user's coding agent? */
export const workerHandoff = query({
  args: { serviceToken: v.string(), runId: v.id('runs') },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId);
    const handoff = await handoffServing(ctx, runId);
    return handoff ? { handoffId: handoff._id, agentName: handoff.agentName } : null;
  },
});

/** Publish one model task. Ends any task this run left open. */
export const workerPublishTask = mutation({
  args: {
    serviceToken: v.string(),
    runId: v.id('runs'),
    title: v.string(),
    instructions: v.string(),
    message: v.string(),
    tools: v.string(),
    imageUrl: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireRunToken(ctx, args.serviceToken, args.runId);
    const handoff = await handoffServing(ctx, args.runId);
    if (!handoff) throwAppError('NOT_FOUND', { resource: 'run', message: 'This run is not handed to a coding agent.' });
    const stale = await ctx.db
      .query('localAgentTasks')
      .withIndex('by_run', (q) => q.eq('runId', args.runId))
      .collect();
    const now = Date.now();
    for (const t of stale) {
      if (t.status === 'open') await ctx.db.patch(t._id, { status: 'cancelled', updatedAt: now });
    }
    return await ctx.db.insert('localAgentTasks', {
      handoffId: handoff._id,
      runId: args.runId,
      status: 'open',
      title: args.title.slice(0, 200),
      instructions: args.instructions,
      message: args.message,
      tools: args.tools,
      imageUrl: args.imageUrl,
      createdAt: now,
      updatedAt: now,
    });
  },
});

/** The task's state and the calls waiting for the worker to run them. */
export const workerPoll = query({
  args: { serviceToken: v.string(), taskId: v.id('localAgentTasks') },
  handler: async (ctx, { serviceToken, taskId }) => {
    const task = await ctx.db.get(taskId);
    if (!task) return null;
    await peekRunToken(ctx, serviceToken, task.runId);
    const handoff = await ctx.db.get(task.handoffId);
    const calls = await ctx.db
      .query('localAgentToolCalls')
      .withIndex('by_task_status', (q) => q.eq('taskId', taskId).eq('status', 'pending'))
      .order('asc')
      .take(20);
    // Tasks on 1 handoff are read oldest first. A task behind another open
    // task waits, and the worker does not count that wait against its pickup
    // limit. Picked journeys and PR review renders rarely wait here:
    // `waitsForAgentSibling` keeps one unclaimed while a sibling runs.
    const front = task.status === 'open' ? await oldestOpenTask(ctx, task.handoffId) : null;
    return {
      status: task.status,
      queuedBehind: !!front && front._id !== task._id,
      summary: task.summary ?? null,
      createdAt: task.createdAt,
      lastSeenAt: handoff?.lastSeenAt ?? null,
      agentName: handoff?.agentName ?? 'Coding agent',
      agentError: handoff?.agentError ?? null,
      calls: calls.map((c) => ({ callId: c._id, name: c.name, input: c.input })),
    };
  },
});

export const workerCompleteCall = mutation({
  args: {
    serviceToken: v.string(),
    callId: v.id('localAgentToolCalls'),
    result: v.string(),
    isError: v.boolean(),
  },
  handler: async (ctx, { serviceToken, callId, result, isError }) => {
    const call = await ctx.db.get(callId);
    const task = call ? await ctx.db.get(call.taskId) : null;
    if (!call || !task) return;
    await requireRunToken(ctx, serviceToken, task.runId);
    if (call.status === 'done') return;
    await ctx.db.patch(callId, {
      status: 'done',
      result: result.slice(0, MAX_RESULT_CHARS),
      isError,
    });
  },
});

export const workerEndTask = mutation({
  args: {
    serviceToken: v.string(),
    taskId: v.id('localAgentTasks'),
    status: v.union(v.literal('finished'), v.literal('cancelled')),
  },
  handler: async (ctx, { serviceToken, taskId, status }) => {
    const task = await ctx.db.get(taskId);
    if (!task) return;
    await requireRunToken(ctx, serviceToken, task.runId);
    if (task.status !== 'open') return;
    await ctx.db.patch(taskId, { status, updatedAt: Date.now() });
  },
});

// ------------------------------------------------- agent side (MCP tools)

async function ownHandoff(
  ctx: QueryCtx,
  userId: Id<'users'>,
  runId: string,
): Promise<{ ok: true; handoff: Doc<'localAgentHandoffs'> } | Fail> {
  const id = ctx.db.normalizeId('runs', runId);
  const handoff = id ? await handoffForRun(ctx, id) : null;
  if (!handoff) return { ok: false, error: 'No run with that runId is waiting for a coding agent.' };
  if (handoff.userId !== userId) return { ok: false, error: 'That run belongs to someone else.' };
  return { ok: true, handoff };
}

/** What the agent should do now. Records that it is still there. */
export const _agentTask = internalMutation({
  args: { userId: v.id('users'), runId: v.string() },
  handler: async (ctx, { userId, runId }): Promise<AgentTaskView<Id<'localAgentTasks'>> | Fail> => {
    const own = await ownHandoff(ctx, userId, runId);
    if (!own.ok) return own;
    await ctx.db.patch(own.handoff._id, { lastSeenAt: Date.now(), agentError: undefined });
    const run = await handoffWorkState(ctx, own.handoff);
    const task = await oldestOpenTask(ctx, own.handoff._id);
    return decideAgentTask(run, task);
  },
});

export const _agentCall = internalMutation({
  args: {
    userId: v.id('users'),
    runId: v.string(),
    taskId: v.string(),
    name: v.string(),
    input: v.any(),
  },
  handler: async (ctx, args): Promise<{ ok: true; callId: Id<'localAgentToolCalls'> } | Fail> => {
    const own = await ownHandoff(ctx, args.userId, args.runId);
    if (!own.ok) return own;
    await ctx.db.patch(own.handoff._id, { lastSeenAt: Date.now() });
    const taskId = ctx.db.normalizeId('localAgentTasks', args.taskId);
    const task = taskId ? await ctx.db.get(taskId) : null;
    if (!task || task.handoffId !== own.handoff._id) {
      return { ok: false, error: 'No task with that taskId on this run. Call read_run_task.' };
    }
    if (task.status !== 'open') {
      return { ok: false, error: 'That task has ended. Call read_run_task for the next one.' };
    }
    const names = parseTaskTools(task.tools).map((t) => t.name);
    if (!names.includes(args.name)) {
      return { ok: false, error: `This task has no tool "${args.name}". Its tools are: ${names.join(', ')}.` };
    }
    const input = JSON.stringify(args.input ?? {});
    if (input.length > MAX_INPUT_CHARS) {
      return { ok: false, error: `The input is too large (${input.length} characters, at most ${MAX_INPUT_CHARS}).` };
    }
    const callId = await ctx.db.insert('localAgentToolCalls', {
      taskId: task._id,
      name: args.name,
      input,
      status: 'pending',
      createdAt: Date.now(),
    });
    return { ok: true, callId };
  },
});

export const _agentCallResult = internalQuery({
  args: { userId: v.id('users'), callId: v.string() },
  handler: async (ctx, { userId, callId }) => {
    const id = ctx.db.normalizeId('localAgentToolCalls', callId);
    const call = id ? await ctx.db.get(id) : null;
    if (!call) return { ok: false as const, error: 'No tool call with that callId.' };
    const task = await ctx.db.get(call.taskId);
    const handoff = task ? await ctx.db.get(task.handoffId) : null;
    if (!task || !handoff || handoff.userId !== userId) {
      return { ok: false as const, error: 'No tool call with that callId.' };
    }
    if (call.status === 'pending') {
      if (task.status !== 'open') {
        return { ok: false as const, error: 'The task ended before this call ran. Call read_run_task.' };
      }
      return { ok: true as const, done: false as const };
    }
    return { ok: true as const, done: true as const, result: call.result ?? '', isError: call.isError ?? false };
  },
});

export const _agentFinish = internalMutation({
  args: { userId: v.id('users'), runId: v.string(), taskId: v.string(), summary: v.string() },
  handler: async (ctx, args): Promise<{ ok: true } | Fail> => {
    const own = await ownHandoff(ctx, args.userId, args.runId);
    if (!own.ok) return own;
    const now = Date.now();
    await ctx.db.patch(own.handoff._id, { lastSeenAt: now });
    const taskId = ctx.db.normalizeId('localAgentTasks', args.taskId);
    const task = taskId ? await ctx.db.get(taskId) : null;
    if (!task || task.handoffId !== own.handoff._id) {
      return { ok: false, error: 'No task with that taskId on this run.' };
    }
    if (task.status === 'open') {
      await ctx.db.patch(task._id, {
        status: 'finished',
        summary: args.summary.trim().slice(0, MAX_SUMMARY),
        updatedAt: now,
      });
    }
    return { ok: true };
  },
});

// -------------------------------------------------------- browser (public)

/** Who carries out the model part of this run, if a coding agent does. */
export const forRun = query({
  args: { runId: v.id('runs') },
  handler: async (ctx, { runId }) => {
    const handoff = await handoffForRun(ctx, runId);
    if (!handoff) return null;
    try {
      await requireMembership(ctx, handoff.workspaceId, 'viewer');
    } catch {
      return null;
    }
    return { name: handoff.agentName, lastSeenAt: handoff.lastSeenAt ?? null };
  },
});

/**
 * The run a coding agent must be started on to carry out this run's model
 * part, and the agent the run started with. A journey picked from a survey
 * gives the survey's run. Null when the run uses Statecraft's key, or the
 * handoff is someone else's. `statecraft journey pick` and `refine` use this.
 */
export const handoffRunFor = query({
  args: { runId: v.id('runs') },
  handler: async (ctx, { runId }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return null;
    const handoff = await handoffServing(ctx, runId);
    if (!handoff || handoff.userId !== userId) return null;
    return { runId: handoff.runId, agentName: handoff.agentName };
  },
});

/**
 * The desktop app starts the user's coding agent on this run. Clears what an
 * earlier agent session reported when it ended. Leaves `lastSeenAt` alone:
 * only the agent itself sets it, so the worker can tell whether an agent has
 * read a task.
 */
export const attachAgent = mutation({
  args: { runId: v.id('runs') },
  handler: async (ctx, { runId }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const handoff = await handoffForRun(ctx, runId);
    if (!handoff || handoff.userId !== userId) return;
    await ctx.db.patch(handoff._id, { agentError: undefined });
  },
});

/**
 * The desktop app reports that the coding agent session ended. When the run
 * still has work for the agent, the worker fails it with `error`, instead of
 * waiting for an agent that is no longer there.
 *
 * Returns whether the agent left work open, so the app can tell an agent
 * that ended cleanly from one that stopped part way. Null when this user has
 * no coding agent on the run.
 */
export const reportAgentStopped = mutation({
  args: { runId: v.id('runs'), error: v.optional(v.string()) },
  handler: async (
    ctx,
    { runId, error },
  ): Promise<{ workOpen: boolean; outcome: AgentRunOutcome; runError?: string } | null> => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const handoff = await handoffForRun(ctx, runId);
    if (!handoff || handoff.userId !== userId) return null;
    const run = await handoffWorkState(ctx, handoff);
    const task = await oldestOpenTask(ctx, handoff._id);
    const outcome = agentRunOutcome(run);
    if (!agentWorkOpen(run, task)) {
      return { workOpen: false, outcome, runError: outcome === 'failed' ? run?.lastError : undefined };
    }
    const message =
      error?.trim().slice(0, MAX_ERROR_CHARS) || 'The coding agent stopped before it finished the task.';
    await ctx.db.patch(handoff._id, { agentError: message });
    return { workOpen: true, outcome };
  },
});

/**
 * How a run the user's coding agent works on stands. The desktop app reads
 * this about once a second while the agent runs, and stops the agent's
 * processes when it says `cancelled`. Every run page's Cancel, and a cancel
 * from anywhere else, reaches the agent this way.
 *
 * Takes any run id as text, because the agent of a design-system or journey
 * import learns its run id from a tool result. Null when the id is not a run
 * id or the user cannot see the run.
 */
export const agentRunState = query({
  args: { runId: v.string() },
  handler: async (ctx, { runId }): Promise<{ outcome: AgentRunOutcome } | null> => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return null;
    const id = ctx.db.normalizeId('runs', runId);
    if (!id) return null;
    const run = await ctx.db.get(id);
    if (!run) return { outcome: 'cancelled' };
    if (run.userId !== userId) {
      try {
        await requireMembership(ctx, run.workspaceId, 'viewer');
      } catch {
        return null;
      }
    }
    return { outcome: agentRunOutcome(run) };
  },
});
