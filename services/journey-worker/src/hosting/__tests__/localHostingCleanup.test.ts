import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getFunctionName } from '../../../../../server/runtime/server.js';
import { clearLocalHostingState } from '../repoUpdates';

test('a Local mode worker asks Backend to clear what an older stack left', async () => {
  const calls: Array<{ name: string; args: unknown }> = [];
  const raw = {
    mutation: async (ref: unknown, args: unknown) => {
      calls.push({ name: getFunctionName(ref as never), args });
      return { cleared: 2 };
    },
  } as unknown as Parameters<typeof clearLocalHostingState>[0];
  assert.equal(await clearLocalHostingState(raw, 'svc-token'), 2);
  assert.deepEqual(calls, [{ name: 'repoUpdates:clearHostingForLocalMode', args: { serviceToken: 'svc-token' } }]);
});

test('a server without the clean-up does not stop the worker', async () => {
  const raw = {
    mutation: async () => {
      throw new Error('Could not find public function for repoUpdates:clearHostingForLocalMode');
    },
  } as unknown as Parameters<typeof clearLocalHostingState>[0];
  assert.equal(await clearLocalHostingState(raw, 'svc-token'), 0);
});
