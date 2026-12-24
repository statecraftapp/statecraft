import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BackendClientWrapper } from '../backendClient.js';
import { runMutatorSmoke, type SmokeMutator } from '../smokeMutator.js';

test('the mutator smoke script writes with the run token from the claim', async () => {
  const calls: Array<{ fn: string; token: string }> = [];
  const client = {
    async claimAny(token: string) {
      calls.push({ fn: 'claimAny', token });
      return { kind: 'journey', run: { _id: 'run1' }, runToken: 'run-token' };
    },
    async updateRun(token: string) {
      calls.push({ fn: 'updateRun', token });
    },
    async releaseRunToken(token: string) {
      calls.push({ fn: 'releaseRunToken', token });
    },
  } as unknown as BackendClientWrapper;

  const mutator: SmokeMutator = {
    init: async () => 'project1',
    appendState: async () => {},
    appendTransition: async () => {},
    destroy: () => {},
  };

  const ok = await runMutatorSmoke(client, 'worker-token', 'run1', (_c, token) => {
    calls.push({ fn: 'ProjectMutator', token });
    return mutator;
  });

  assert.equal(ok, true);
  assert.deepEqual(calls, [
    { fn: 'claimAny', token: 'worker-token' },
    { fn: 'ProjectMutator', token: 'run-token' },
    { fn: 'updateRun', token: 'run-token' },
    { fn: 'releaseRunToken', token: 'run-token' },
  ]);
});
