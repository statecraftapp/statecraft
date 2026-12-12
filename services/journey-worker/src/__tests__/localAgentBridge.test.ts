import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LocalAgentStoppedError,
  runTaskWithLocalAgent,
  type BridgeChannel,
  type BridgePoll,
  type BridgeTool,
} from '../localAgentBridge.js';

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
