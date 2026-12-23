import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  agentRunOutcome,
  agentStartProblem,
  agentStopError,
  chooseAgentRoute,
  decideAgentTask,
  handoffParentRunId,
  handoffWorkRun,
  agentTaskReply,
  agentWorkOpen,
  MAX_INLINE_MCP_CHARS,
  parseTaskTools,
  pickRunAgent,
} from '../localAgentTask';

test('a key on the server or the user keeps the run on the server', () => {
  assert.equal(chooseAgentRoute({ hasKey: true, localMachine: true, codingAgent: 'claude-code' }).kind, 'server');
});

test('with no key, a coding agent on this computer carries out the model part', () => {
  const route = chooseAgentRoute({ hasKey: false, localMachine: true, codingAgent: 'claude-code' });
  assert.deepEqual(route, { kind: 'codingAgent', agent: 'claude-code' });
});

test('with no key and no coding agent here, the run needs a key', () => {
  assert.equal(chooseAgentRoute({ hasKey: false, localMachine: true, codingAgent: null }).kind, 'needsKey');
  assert.equal(chooseAgentRoute({ hasKey: false, localMachine: false, codingAgent: 'claude-code' }).kind, 'needsKey');
});

const task = {
  _id: 't1',
  title: 'Build the states',
  instructions: 'You build states.',
  message: 'Build the sign-in page.',
  tools: JSON.stringify([{ name: 'commit_state', description: 'Saves a state.', inputSchema: { type: 'object' } }]),
};

test('an open task is handed to the agent with its tools', () => {
  const view = decideAgentTask({ status: 'building' }, task);
  assert.equal(view.state, 'task');
  assert.equal(view.state === 'task' ? parseTaskTools(view.toolsJson)[0].name : null, 'commit_state');
});

test('the agent waits while the worker is still preparing', () => {
  assert.equal(decideAgentTask({ status: 'queued' }, null).state, 'waiting');
  assert.equal(decideAgentTask({ status: 'capturing' }, null).state, 'waiting');
  assert.equal(decideAgentTask({ status: 'rendering' }, null).state, 'waiting');
});

test('the agent stops when the run is idle, waiting for the user, ended or cancelled', () => {
  for (const status of ['idle', 'awaiting_pick', 'done', 'failed', 'cancel_requested']) {
    assert.equal(decideAgentTask({ status }, null).state, 'stop', status);
  }
  assert.equal(decideAgentTask(null, null).state, 'stop');
});

test('a cancelled or ended run stops the agent even with a task open', () => {
  assert.equal(decideAgentTask({ status: 'cancel_requested' }, task).state, 'stop');
  assert.equal(decideAgentTask({ status: 'failed' }, task).state, 'stop');
});

test('a task the worker has published while the run is idle is still handed over', () => {
  assert.equal(decideAgentTask({ status: 'idle' }, task).state, 'task');
});

test('a malformed tool list reads as no tools', () => {
  assert.deepEqual(parseTaskTools('not json'), []);
  assert.deepEqual(parseTaskTools('{"name":"x"}'), []);
});

test('the task text names the task, the worker prompt and every tool', () => {
  const view = decideAgentTask({ status: 'building' }, task);
  assert.equal(view.state, 'task');
  if (view.state !== 'task') return;
  const text = String(agentTaskReply(view).content[0].text);
  assert.match(text, /Task t1: Build the states/);
  assert.match(text, /You build states\./);
  assert.match(text, /### commit_state/);
});

test('an agent that exits leaves work open unless the run told it to stop', () => {
  assert.equal(agentWorkOpen({ status: 'building' }, task), true);
  assert.equal(agentWorkOpen({ status: 'building' }, null), true);
  assert.equal(agentWorkOpen({ status: 'idle' }, null), false);
  assert.equal(agentWorkOpen({ status: 'done' }, task), false);
  assert.equal(agentWorkOpen({ status: 'cancel_requested' }, task), false);
  assert.equal(agentWorkOpen(null, null), false);
});

test('the task reply has no structured part, so Claude Code shows the agent the whole task', () => {
  const view = decideAgentTask({ status: 'building' }, task);
  if (view.state !== 'task') return assert.fail('expected a task');
  const reply = agentTaskReply(view);
  assert.deepEqual(Object.keys(reply), ['content']);
  const text = String(reply.content[0].text);
  assert.match(text, /## Request\nBuild the sign-in page\./);
  assert.match(text, /Input schema: \{"type":"object"\}/);
});

test('a follow-up goes to the agent the run started with, with or without a key', () => {
  const clients = [
    { id: 'cursor', label: 'Cursor', canRunInApp: false },
    { id: 'claude-code', label: 'Claude Code', canRunInApp: true },
    { id: 'codex', label: 'Codex', canRunInApp: true },
  ];
  assert.equal(pickRunAgent(clients, 'Codex')?.id, 'codex');
  assert.equal(pickRunAgent(clients, 'Cursor')?.id, 'claude-code');
  assert.equal(pickRunAgent(clients)?.id, 'claude-code');
  assert.equal(pickRunAgent([{ label: 'Cursor', canRunInApp: false }], 'Cursor'), null);
});

test('a run fails at once when its coding agent cannot be started', () => {
  assert.equal(agentStartProblem({ localMachine: true, agentFound: true, agentName: 'Codex' }), null);
  assert.match(
    agentStartProblem({ localMachine: false, agentFound: false, agentName: 'Codex' }) ?? '',
    /Codex.*desktop app/,
  );
  assert.match(
    agentStartProblem({ localMachine: true, agentFound: false, agentName: 'Claude Code' }) ?? '',
    /cannot start Claude Code/,
  );
});

test('the agent reads a cancelled run as cancelled, before and after the worker ends it', () => {
  assert.equal(agentRunOutcome({ status: 'cancel_requested' }), 'cancelled');
  assert.equal(agentRunOutcome({ status: 'idle', currentPhase: 'cancelled' }), 'cancelled');
  assert.equal(agentRunOutcome({ status: 'failed', currentPhase: 'cancelled' }), 'cancelled');
  assert.equal(agentRunOutcome({ status: 'idle', currentPhase: 'refinement_cancelled' }), 'cancelled');
  assert.equal(agentRunOutcome(null), 'cancelled');
});

test('the agent reads a failed run as failed and a finished run as succeeded', () => {
  assert.equal(agentRunOutcome({ status: 'failed', currentPhase: 'no_pr' }), 'failed');
  assert.equal(agentRunOutcome({ status: 'idle', currentPhase: 'pr_opened' }), 'succeeded');
  assert.equal(agentRunOutcome({ status: 'done' }), 'succeeded');
  assert.equal(agentRunOutcome({ status: 'building' }), 'running');
  assert.equal(agentRunOutcome({ status: 'verifying' }), 'running');
});

test('a stopped coding agent reports its own words, not a stock message', () => {
  assert.equal(
    agentStopError({
      state: 'failed',
      headline: 'The coding agent ended before its task was done.',
      error: 'read_run_task: no task for run k57abc',
    }),
    'read_run_task: no task for run k57abc',
  );
  assert.equal(
    agentStopError({ state: 'failed', headline: 'Could not open Codex.', error: '  ' }),
    'Could not open Codex.',
  );
  assert.equal(
    agentStopError({
      state: 'succeeded',
      headline: 'Finished its part of the run.',
      resultText: 'The export task asked for a branch, but gh is not signed in.',
    }),
    'The export task asked for a branch, but gh is not signed in.',
  );
  assert.equal(agentStopError({ state: 'succeeded', headline: 'Finished its part of the run.' }), undefined);
});

test('a large task is paged below Claude Code inline MCP threshold so --tools "" agents read every page inline', () => {
  const bigTask = {
    ...task,
    message: `Pre-read translation bundle:\n${'x'.repeat(MAX_INLINE_MCP_CHARS * 2 + 500)}`,
  };
  const view = decideAgentTask({ status: 'building' }, bigTask);
  if (view.state !== 'task') return assert.fail('expected a task');

  const page0 = String(agentTaskReply(view, { runId: 'p97run', offset: 0 }).content[0].text);
  assert.ok(page0.length < MAX_INLINE_MCP_CHARS + 400, `page0 too large: ${page0.length}`);
  assert.match(page0, /Call read_run_task with \{ "runId": "p97run", "offset": 20000 \}/);

  const page1 = String(agentTaskReply(view, { runId: 'p97run', offset: 20_000 }).content[0].text);
  assert.match(page1, /"offset": 40000/);

  const page2 = String(agentTaskReply(view, { runId: 'p97run', offset: 40_000 }).content[0].text);
  assert.match(page2, /### commit_state/);
  assert.match(page2, /End of text:/);
});

test('a picked journey and a PR review render use their parent run\'s handoff', () => {
  assert.equal(handoffParentRunId({ kind: 'journeyImport', parentRunId: 'survey' }), 'survey');
  assert.equal(handoffParentRunId({ kind: 'journeyImport', prReviewParentId: 'review' }), 'review');
  assert.equal(handoffParentRunId({ kind: 'journeyImport' }), undefined);
  assert.equal(handoffParentRunId({ kind: 'figmaImport', parentRunId: 'survey' }), undefined);
  assert.equal(handoffParentRunId(null), undefined);
});

test('a picked survey has work for its agent while any pick still builds', () => {
  const survey = { status: 'done' };
  assert.equal(handoffWorkRun(survey, [{ status: 'idle' }, { status: 'queued' }])?.status, 'building');
  assert.equal(handoffWorkRun(survey, [{ status: 'idle' }, { status: 'failed' }, { status: 'done' }])?.status, 'done');
  assert.equal(handoffWorkRun(survey, [])?.status, 'done');
  assert.equal(handoffWorkRun({ status: 'awaiting_pick' }, [{ status: 'building' }])?.status, 'awaiting_pick');
  assert.equal(handoffWorkRun(null, [{ status: 'building' }]), null);
});
