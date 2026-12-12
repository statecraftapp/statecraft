// What the user's coding agent should do next on a worker run whose model
// part it carries out. Pure, so it can be tested without a database. See
// `convex/localAgentTasks.ts`.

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
      tools: AgentTaskTool[];
      imageUrl?: string;
    }
  | { state: 'waiting'; message: string }
  | { state: 'stop'; message: string };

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
      tools: parseTaskTools(openTask.tools),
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
export function formatAgentTask(task: Extract<AgentTaskView, { state: 'task' }>): string {
  const tools = task.tools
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
