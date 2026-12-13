import test from 'node:test';
import assert from 'node:assert/strict';
import type { Id } from '../../../../convex/_generated/dataModel.js';
import { cancelRequested, endCancelled, type CancelClient } from '../componentImport/cancel.js';

const runId = 'run1' as Id<'runs'>;

function fakeClient(status: string | Error, updateError?: Error) {
  const updates: unknown[] = [];
  const turns: unknown[] = [];
  const client: CancelClient = {
    async getRunStatus() {
      if (status instanceof Error) throw status;
      return { status };
    },
    async updateRun(_t, _r, patch) {
      if (updateError) throw updateError;
      updates.push(patch);
    },
    async appendTurn(_t, _r, turn) {
      turns.push(turn);
    },
  };
  return { client, updates, turns };
}

test('a run whose status is cancel_requested counts as cancelled', async () => {
  assert.equal(await cancelRequested(fakeClient('cancel_requested').client, 't', runId), true);
});

test('a building run does not count as cancelled', async () => {
  assert.equal(await cancelRequested(fakeClient('building').client, 't', runId), false);
});

test('a failed status poll does not count as cancelled', async () => {
  assert.equal(await cancelRequested(fakeClient(new Error('network')).client, 't', runId), false);
});

test('ending a cancelled run sets idle and phase cancelled, with no error', async () => {
  const { client, updates, turns } = fakeClient('cancel_requested');
  const turnIndex = { next: 4 };
  await endCancelled(client, 't', runId, turnIndex);
  assert.deepEqual(updates, [{ status: 'idle', currentPhase: 'cancelled' }]);
  assert.equal(turns.length, 1);
  assert.equal(turnIndex.next, 5);
});

test('ending a run that is already terminal leaves it alone', async () => {
  const err = Object.assign(new Error('terminal'), { data: { hint: 'terminal-state' } });
  const { client, turns } = fakeClient('failed', err);
  await endCancelled(client, 't', runId, { next: 0 });
  assert.equal(turns.length, 0);
});
