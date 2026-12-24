import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LocalAgentStoppedError,
  runTaskWithLocalAgent,
  type BridgeChannel,
  type BridgePoll,
  type BridgeTool,
} from '../localAgentBridge.js';
import { backendToJson, type Value } from '../../../../server/runtime/values.js';
import { agentTaskReply, decideAgentTask } from '../../../../backend/lib/localAgentTask.js';

/** A channel that plays back a list of polls and records what the worker sent. */
function fakeChannel(polls: Array<Partial<BridgePoll> | null>) {
  const published: Array<{ title: string; tools: string; imageUrl?: string }> = [];
  const completed: Array<{ callId: string; result: string; isError: boolean }> = [];
  const ended: string[] = [];
  let i = 0;
  const channel: BridgeChannel = {
    publishTask: async (task) => {
      published.push(task);
      return 'task-1';
    },
    poll: async () => {
      const p = polls[Math.min(i++, polls.length - 1)];
      if (p === null) return null;
      return {
        status: 'open',
        summary: null,
        createdAt: 0,
        lastSeenAt: null,
        agentName: 'Claude Code',
        agentError: null,
        calls: [],
        ...p,
      };
    },
    completeCall: async (callId, result, isError) => {
      completed.push({ callId, result, isError });
    },
    endTask: async (_taskId, status) => {
      ended.push(status);
    },
  };
  return { channel, published, completed, ended };
}

const echo: BridgeTool = {
  name: 'echo',
  description: 'Returns its input.',
  jsonSchema: { type: 'object' },
  run: async (args) => JSON.stringify(args),
};

const base = {
  systemPrompt: 'You build states.',
  userMessage: 'Build the sign-in page.',
  title: 'Build the states',
  tools: [echo],
  isCancelled: async () => false,
  logLabel: 'test',
  pollMs: 0,
  sleep: async () => undefined,
};

test('publishes the prompt and tools, runs each call and returns the summary', async () => {
  const { channel, published, completed } = fakeChannel([
    { calls: [{ callId: 'c1', name: 'echo', input: '{"a":1}' }] },
    { status: 'finished', summary: 'Built 2 states.' },
  ]);
  const turns: string[] = [];
  const result = await runTaskWithLocalAgent({
    ...base,
    channel,
    appendTurn: async (_role, content) => {
      turns.push(content);
    },
  });
  assert.equal(published.length, 1);
  assert.deepEqual(JSON.parse(published[0].tools), [
    { name: 'echo', description: 'Returns its input.', inputSchema: { type: 'object' } },
  ]);
  assert.deepEqual(completed, [{ callId: 'c1', result: '{"a":1}', isError: false }]);
  assert.deepEqual(result, { iterations: 1, cancelled: false, summary: 'Built 2 states.' });
  assert.ok(turns.includes('Built 2 states.'));
});

test('an unknown tool or bad input comes back to the agent as an error', async () => {
  const { channel, completed } = fakeChannel([
    {
      calls: [
        { callId: 'c1', name: 'nope', input: '{}' },
        { callId: 'c2', name: 'echo', input: 'not json' },
      ],
    },
    { status: 'finished' },
  ]);
  await runTaskWithLocalAgent({ ...base, channel });
  assert.equal(completed.length, 2);
  assert.ok(completed.every((c) => c.isError));
});

test('a cancelled run ends the task without failing', async () => {
  const { channel, ended } = fakeChannel([{}]);
  const result = await runTaskWithLocalAgent({ ...base, channel, isCancelled: async () => true });
  assert.equal(result.cancelled, true);
  assert.deepEqual(ended, ['cancelled']);
});

test('fails with the reason the desktop app reported when the agent stopped', async () => {
  const { channel, ended } = fakeChannel([{ agentError: 'Claude Code CLI executable was not found.' }]);
  await assert.rejects(
    runTaskWithLocalAgent({ ...base, channel }),
    (err: unknown) =>
      err instanceof LocalAgentStoppedError && err.message.includes('CLI executable was not found'),
  );
  assert.deepEqual(ended, ['cancelled']);
});

test('fails once the agent has been silent for too long', async () => {
  let clock = 0;
  const { channel } = fakeChannel([{ createdAt: 0, lastSeenAt: 0 }]);
  await assert.rejects(
    runTaskWithLocalAgent({
      ...base,
      channel,
      silenceLimitMs: 1_000,
      now: () => clock,
      sleep: async () => {
        clock += 600;
      },
    }),
    /stopped responding/,
  );
});

test('a queued user prompt reaches the agent with the next tool result', async () => {
  const { channel, completed } = fakeChannel([
    { calls: [{ callId: 'c1', name: 'echo', input: '{}' }] },
    { status: 'finished' },
  ]);
  await runTaskWithLocalAgent({ ...base, channel, drainQueued: async () => ['Make the button blue'] });
  assert.match(completed[0].result, /\[live intervention\]/);
  assert.match(completed[0].result, /Make the button blue/);
});

test('fails within a minute when no agent picks the task up', async () => {
  let clock = 1_000;
  const { channel, ended } = fakeChannel([{ createdAt: 1_000, lastSeenAt: 500 }]);
  await assert.rejects(
    runTaskWithLocalAgent({
      ...base,
      channel,
      now: () => clock,
      sleep: async () => {
        clock += 10_000;
      },
    }),
    (err: unknown) => err instanceof LocalAgentStoppedError && /within 1 minute/.test(err.message),
  );
  assert.ok(clock <= 1_000 + 70_000, `failed after ${clock - 1_000} ms`);
  assert.deepEqual(ended, ['cancelled']);
});

test('a picked journey queued behind a sibling\'s build does not fail for want of a pickup', async () => {
  // 1 agent session builds the picks one at a time. This build waits 5
  // minutes behind a sibling while the agent makes no call, then the agent
  // reads it.
  let clock = 1_000;
  const queued = Array.from({ length: 30 }, () => ({ createdAt: 1_000, lastSeenAt: 500, queuedBehind: true }));
  const { channel } = fakeChannel([
    ...queued,
    { createdAt: 1_000, lastSeenAt: 500 },
    { createdAt: 1_000, lastSeenAt: 302_000 },
    { status: 'finished', summary: 'Built 3 states.' },
  ]);
  const result = await runTaskWithLocalAgent({
    ...base,
    channel,
    now: () => clock,
    sleep: async () => {
      clock += 10_000;
    },
  });
  assert.equal(result.summary, 'Built 3 states.');

  // Once nothing is ahead of it, the usual limit applies again.
  clock = 1_000;
  const late = fakeChannel([
    ...queued,
    { createdAt: 1_000, lastSeenAt: 500 },
  ]);
  await assert.rejects(
    runTaskWithLocalAgent({
      ...base,
      channel: late.channel,
      now: () => clock,
      sleep: async () => {
        clock += 10_000;
      },
    }),
    (err: unknown) => err instanceof LocalAgentStoppedError && /within 1 minute/.test(err.message),
  );
  assert.ok(clock > 1_000 + 300_000 && clock <= 1_000 + 380_000, `failed after ${clock - 1_000} ms`);
});

test('an agent that has read the task gets the full silence limit', async () => {
  let clock = 1_000;
  const { channel } = fakeChannel([
    { createdAt: 1_000, lastSeenAt: 1_500 },
    { createdAt: 1_000, lastSeenAt: 1_500 },
  ]);
  await assert.rejects(
    runTaskWithLocalAgent({
      ...base,
      channel,
      now: () => clock,
      sleep: async () => {
        clock += 10_000;
      },
    }),
    /stopped responding/,
  );
  assert.ok(clock > 1_000 + 10 * 60_000);
});

test('tool schemas with $schema, $ref and $defs reach the agent through read_run_task', async () => {
  const schema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: { node: { $ref: '#/$defs/node' } },
    required: ['node'],
    $defs: { node: { type: 'object', properties: { children: { type: 'array', items: { $ref: '#/$defs/node' } } } } },
  };
  const { channel, published } = fakeChannel([{ status: 'finished', summary: 'Done.' }]);
  await runTaskWithLocalAgent({ ...base, channel, tools: [{ ...echo, name: 'commit_tree', jsonSchema: schema }] });
  assert.equal(typeof published[0].tools, 'string');

  // `_agentTask` returns this view from a Backend mutation, and the `rpc`
  // action returns the reply. Backend rejects both if a field name starts
  // with `$`. `backendToJson` applies the same check.
  const view = decideAgentTask({ status: 'building' }, {
    _id: 'task-1',
    title: published[0].title,
    instructions: 'You build states.',
    message: 'Build the sign-in page.',
    tools: published[0].tools,
  });
  assert.equal(view.state, 'task');
  if (view.state !== 'task') return;
  assert.doesNotThrow(() => backendToJson(view));

  const reply = agentTaskReply(view);
  assert.doesNotThrow(() => backendToJson(reply as unknown as Value));
  // Claude Code shows the model only the structured part of a result that
  // has one, so the reply must carry the whole task as text.
  assert.equal('structuredContent' in reply, false);
  const text = String(reply.content[0].text);
  assert.match(text, /### commit_tree/);
  assert.ok(text.includes(`Input schema: ${JSON.stringify(schema)}`));
});
