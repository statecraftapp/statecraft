import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { RUN_TIMEOUT_MS, RUN_WALL_LIMIT_MS, startTrackedRun } from '../runEnvelope.js';
import { runTaskWithLocalAgent, type BridgeChannel, type BridgePoll } from '../localAgentBridge.js';
import type { BackendClientWrapper } from '../backendClient.js';

const MINUTE = 60_000;

// Picked journeys from 1 survey share 1 coding agent, which builds them 1 at
// a time. A journey's run is claimed straight away, then waits behind its
// siblings. These tests run the envelope around the real bridge with fake
// timers, so an hour passes in a moment.

/** A worker client that records the runs it was asked to fail. */
function fakeClient() {
  const failed: Array<{ reason: string; phase?: string }> = [];
  const client = {
    failRun: async (_token: string, _runId: string, reason: string, opts?: { phase?: string }) => {
      failed.push({ reason, phase: opts?.phase });
    },
    releaseRunToken: async () => undefined,
  } as unknown as BackendClientWrapper;
  return { client, failed };
}

/** A channel whose task waits `queuedPolls` polls behind a sibling, then runs for `workPolls` polls. */
function queuedChannel(queuedPolls: number, workPolls: number): BridgeChannel {
  let i = 0;
  return {
    publishTask: async () => 'task-1',
    poll: async (): Promise<BridgePoll> => {
      i++;
      const base: BridgePoll = {
        status: 'open',
        summary: null,
        createdAt: 0,
        lastSeenAt: Date.now(),
        agentName: 'Claude Code',
        agentError: null,
        calls: [],
      };
      if (i <= queuedPolls) return { ...base, queuedBehind: true };
      if (i <= queuedPolls + workPolls) {
        return { ...base, calls: [{ callId: `c${i}`, name: 'echo', input: '{}' }] };
      }
      return { ...base, status: 'finished', summary: 'Built 3 states.' };
    },
    completeCall: async () => undefined,
    endTask: async () => undefined,
  };
}

/** Run the bridge inside the envelope. Each wait and each tool call takes 1 minute. */
async function runQueuedJourney(t: TestContext, queuedMinutes: number, workMinutes: number) {
  const { client, failed } = fakeClient();
  let finished = false;
  let summary: string | null = null;
  // The envelope cannot stop a processor that timed out. Stop this one, so it
  // does not run on into the next test.
  let ended = false;
  const pass = () => {
    if (ended) throw new Error('The run has ended.');
    t.mock.timers.tick(MINUTE);
  };
  await new Promise<void>((resolve) => {
    startTrackedRun(
      {
        client,
        serviceToken: 'worker',
        runToken: 'run',
        kind: 'journey',
        runId: 'run-1',
        onDone: () => {
          ended = true;
          resolve();
        },
      },
      async () => {
        const result = await runTaskWithLocalAgent({
          channel: queuedChannel(queuedMinutes, workMinutes),
          title: 'Build the states',
          systemPrompt: 'You build states.',
          userMessage: 'Build Checkout.',
          tools: [
            {
              name: 'echo',
              description: 'Echo.',
              jsonSchema: {},
              run: async () => {
                pass();
                return 'ok';
              },
            },
          ],
          isCancelled: async () => false,
          logLabel: 'test',
          sleep: async () => pass(),
        });
        summary = result.summary;
        finished = true;
      },
    );
  });
  return { failed, finished, summary };
}

test('time a journey spends queued behind a sibling does not count against its limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  // 70 minutes queued, then 30 minutes of work: 100 minutes in all, 30 of them working.
  const { failed, finished, summary } = await runQueuedJourney(t, 70, 30);
  assert.deepEqual(failed, []);
  assert.equal(finished, true);
  assert.equal(summary, 'Built 3 states.');
});

test('a journey that works for longer than its limit still times out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  // 20 minutes queued does not count, so 65 minutes of work is over the 60-minute limit.
  assert.equal(RUN_TIMEOUT_MS.journey, 60 * MINUTE);
  const { failed } = await runQueuedJourney(t, 20, 65);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].phase, 'timed_out');
  assert.match(failed[0].reason, /within 60 minutes/);
});

test('a journey queued for ever is stopped at the wall-clock limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  // Run tokens last 3 hours. The run must end before its token does.
  assert.ok(RUN_WALL_LIMIT_MS < 3 * 60 * MINUTE);
  const queuedMinutes = RUN_WALL_LIMIT_MS / MINUTE + 10;
  const { failed } = await runQueuedJourney(t, queuedMinutes, 0);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].phase, 'timed_out');
  assert.match(failed[0].reason, /waiting for the coding agent/);
});
