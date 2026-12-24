// What the user's coding agent should do next on a worker run whose model
// part it carries out. Pure, so it can be tested without a database. See
// `backend/localAgentTasks.ts`.

/**
 * Who carries out the model part of a run, the same way the editor chat
 * decides: the server when it has an Anthropic key (the user's own or the
 * server's), otherwise the user's coding agent when this computer has one
 * that runs in the app, otherwise nobody until a key is added.
 */
export type AgentRoute<Agent> =
  | { kind: 'server' }
  | { kind: 'codingAgent'; agent: Agent }
  | { kind: 'needsKey' };

export function chooseAgentRoute<Agent>(args: {
  hasKey: boolean;
  localMachine: boolean;
  codingAgent: Agent | null;
}): AgentRoute<Agent> {
  if (args.hasKey) return { kind: 'server' };
  if (args.localMachine && args.codingAgent) return { kind: 'codingAgent', agent: args.codingAgent };
  return { kind: 'needsKey' };
}

/**
 * The coding agent that carries on a run already handed to one. A run keeps
 * the route it started with, so a key added since does not matter. Prefers
 * the agent the run started with, then any agent the app can start.
 */
export function pickRunAgent<Agent extends { label: string; canRunInApp?: boolean }>(
  clients: Agent[],
  agentName?: string,
): Agent | null {
  const usable = clients.filter((c) => c.canRunInApp);
  return usable.find((c) => c.label === agentName) ?? usable[0] ?? null;
}

/**
 * Why the coding agent cannot be started for a run handed to it, or null
 * when it can. The run fails with this message straight away, instead of
 * waiting for an agent that will not come.
 */
export function agentStartProblem(args: {
  localMachine: boolean;
  agentFound: boolean;
  agentName?: string;
}): string | null {
  const name = args.agentName?.trim() || 'your coding agent';
  if (!args.localMachine) {
    return `This run uses ${name} on your computer. Open the run in the Statecraft desktop app and try again.`;
  }
  if (!args.agentFound) {
    return `Statecraft cannot start ${name} on this computer. Check that it is installed and signed in, then try again.`;
  }
  return null;
}

/**
 * The error to record when the coding agent working on a run has stopped:
 * the agent run's own words, so the run page shows what went wrong rather
 * than a stock message. A failed or cancelled agent run gives its error, its
 * detail or its headline. An agent run that ended cleanly gives its final
 * reply, which says why it stopped when the run's work is still open.
 * Undefined when there is nothing to say.
 */
export function agentStopError(snap: {
  state: string;
  headline?: string;
  detail?: string;
  error?: string;
  resultText?: string;
}): string | undefined {
  const first = (...texts: Array<string | undefined>) =>
    texts.map((t) => t?.trim()).find((t): t is string => !!t);
  if (snap.state === 'succeeded') return first(snap.resultText);
  return first(snap.error, snap.detail, snap.headline);
}

/**
 * How a run stands, as the coding agent working on it reports its own end:
 *
 * - `cancelled`: the user cancelled the run, or deleted it.
 * - `failed`: the run failed.
 * - `succeeded`: the run finished, or is ready for the user.
 * - `running`: the worker still has the run.
 *
 * The desktop app stops the agent as soon as it reads `cancelled`.
 */
export type AgentRunOutcome = 'running' | 'succeeded' | 'failed' | 'cancelled';

export function agentRunOutcome(run: { status: string; currentPhase?: string | null } | null): AgentRunOutcome {
  if (!run) return 'cancelled';
  if (run.status === 'cancel_requested' || run.currentPhase === 'cancelled') return 'cancelled';
  if (run.currentPhase === 'refinement_cancelled') return 'cancelled';
  if (run.status === 'failed') return 'failed';
  if (run.status === 'done' || STOP_STATUSES.has(run.status)) return 'succeeded';
  return 'running';
}

/**
 * The run whose handoff a run without its own uses. A PR review's render runs
 * use the review's. Journeys picked from a survey use the survey's, so one
 * coding agent session builds every pick.
 */
export function handoffParentRunId<RunId>(run: {
  kind: string;
  prReviewParentId?: RunId;
  parentRunId?: RunId;
} | null): RunId | undefined {
  if (run?.kind !== 'journeyImport') return undefined;
  return run.prReviewParentId ?? run.parentRunId;
}

/**
 * How a run with a handoff stands for its coding agent. A survey ends as
 * `done` once journeys are picked, but its agent still has work while any
 * picked journey builds or waits to build. Every other run stands as it is.
 */
export function handoffWorkRun<R extends { status: string }>(
  run: R | null,
  children: ReadonlyArray<{ status: string }>,
): R | null {
  if (!run || run.status !== 'done' || children.length === 0) return run;
  const building = children.some((c) => !CHILD_ENDED.has(c.status));
  return building ? { ...run, status: 'building' } : run;
}

/** Statuses where a picked journey has nothing more for the agent. */
const CHILD_ENDED = new Set(['idle', 'done', 'failed']);

/** Run statuses where the worker is not working on the run, so no task can come. */
const STOP_STATUSES = new Set([
  'idle',
  'done',
  'failed',
  'cancel_requested',
  'awaiting_pick',
]);

export interface AgentTaskTool {
  name: string;
  description: string;
  inputSchema: unknown;
}

export type AgentTaskView<TaskId extends string = string> =
  | {
      state: 'task';
      taskId: TaskId;
      title: string;
      instructions: string;
      message: string;
      /**
       * The tools as the worker stored them: JSON text of `AgentTaskTool[]`.
       * It stays text because a JSON Schema has fields such as `$schema`,
       * `$ref` and `$defs`, and Backend rejects any value with a field name
       * that starts with `$`. `agentTaskReply` parses it once the task has
       * left Backend.
       */
      toolsJson: string;
      imageUrl?: string;
    }
  | { state: 'waiting'; message: string }
  | { state: 'stop'; message: string };

/**
 * Every stop message ends with "Stop.". The desktop app reads that to tell
 * an agent that ended cleanly from one that left its task open
 * (`run_task_said_stop` in `daemon/core/src/local_agent_run.rs`).
 */
export function decideAgentTask<TaskId extends string>(
  run: { status: string } | null,
  openTask: {
    _id: TaskId;
    title: string;
    instructions: string;
    message: string;
    tools: string;
    imageUrl?: string;
  } | null,
): AgentTaskView<TaskId> {
  if (!run) return { state: 'stop', message: 'The run was deleted. Stop.' };
  if (run.status === 'cancel_requested') {
    return { state: 'stop', message: 'The user cancelled the run. Stop.' };
  }
  if (run.status === 'done' || run.status === 'failed') {
    return { state: 'stop', message: 'The run has ended. Stop.' };
  }
  if (openTask) {
    return {
      state: 'task',
      taskId: openTask._id,
      title: openTask.title,
      instructions: openTask.instructions,
      message: openTask.message,
      toolsJson: openTask.tools,
      imageUrl: openTask.imageUrl,
    };
  }
  if (STOP_STATUSES.has(run.status)) {
    return { state: 'stop', message: 'Statecraft has no more work for you on this run. Stop.' };
  }
  return {
    state: 'waiting',
    message: 'Statecraft is still preparing the next task. Call read_run_task again.',
  };
}

/**
 * Does the run still have work for its coding agent? False only when
 * `read_run_task` would tell the agent to stop. An agent that exits while
 * this is true left its task open, or left before the next task came.
 */
export function agentWorkOpen(
  run: { status: string } | null,
  openTask: Parameters<typeof decideAgentTask>[1],
): boolean {
  return decideAgentTask(run, openTask).state !== 'stop';
}

export function parseTaskTools(raw: string): AgentTaskTool[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (t): t is AgentTaskTool =>
        !!t && typeof t === 'object' && typeof (t as AgentTaskTool).name === 'string',
    );
  } catch {
    return [];
  }
}

/**
 * The task as the agent reads it: the worker's own system prompt and first
 * message, then the tools it may call through `call_run_tool`.
 */
export function formatAgentTask(
  task: Omit<Extract<AgentTaskView, { state: 'task' }>, 'toolsJson'>,
  toolList: AgentTaskTool[],
): string {
  const tools = toolList
    .map((t) => `### ${t.name}\n${t.description}\nInput schema: ${JSON.stringify(t.inputSchema)}`)
    .join('\n\n');
  return [
    `# Task ${task.taskId}: ${task.title}`,
    'Carry out this task by calling call_run_tool with this taskId, a tool name from the list below, and its input. Use only these tools. When the task is complete, call finish_run_task with this taskId and a one-line summary. Then call read_run_task again.',
    `## Instructions\n${task.instructions}`,
    `## Request\n${task.message}`,
    task.imageUrl ? `## Image\nA picture of the target is at ${task.imageUrl}` : '',
    `## Tools\n${tools}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Maximum characters returned inline in one `read_run_task`, `call_run_tool`,
 * or `wait_run_tool` MCP reply.
 *
 * Worker-task coding agents run with `--tools ""` (no filesystem `Read` tool).
 * Claude Code spills large MCP tool outputs (> ~25 KB) to a local scratch file
 * and shows only a 2 KB preview inline, which an agent without `Read` cannot
 * open. Paging at 20,000 characters keeps every MCP reply inline.
 */
export const MAX_INLINE_MCP_CHARS = 20_000;

export function pageInlineMcpText(
  full: string,
  offset: number | undefined,
  nextCallHint: (nextOffset: number, total: number) => string,
): string {
  const start = typeof offset === 'number' && Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  if (full.length <= MAX_INLINE_MCP_CHARS && start === 0) return full;
  if (start >= full.length) {
    return `(End of text: offset ${start} is at or past total length ${full.length}.)`;
  }
  const end = Math.min(full.length, start + MAX_INLINE_MCP_CHARS);
  const slice = full.slice(start, end);
  if (end >= full.length) {
    return `${slice}\n\n---\n(End of text: characters ${start}..${end} of ${full.length}.)`;
  }
  return `${slice}\n\n---\nShowing characters ${start}..${end} of ${full.length}. ${nextCallHint(end, full.length)}`;
}

/**
 * The `read_run_task` reply for a task: text only, with the tool schemas
 * inside the text, paged to `MAX_INLINE_MCP_CHARS` when needed.
 *
 * The reply has no `structuredContent`. Claude Code passes the model only
 * the structured part of a result that has one, so the agent would never
 * see the instructions or the schemas. The schemas also stay out of object
 * fields because the reply leaves Backend as an action's return value, and
 * Backend rejects a field such as `$schema` or `$ref`.
 */
export function agentTaskReply(
  task: Extract<AgentTaskView, { state: 'task' }>,
  opts?: { runId?: string; offset?: number },
): {
  content: Array<Record<string, unknown>>;
} {
  const { toolsJson, ...rest } = task;
  const full = formatAgentTask(rest, parseTaskTools(toolsJson));
  const runIdArg = opts?.runId ? `"${opts.runId}"` : '"<runId>"';
  const paged = pageInlineMcpText(
    full,
    opts?.offset,
    (nextOffset) =>
      `Call read_run_task with { "runId": ${runIdArg}, "offset": ${nextOffset} } next to read the remaining instructions and tool list before calling any task tools.`,
  );
  return { content: [{ type: 'text', text: paged }] };
}
