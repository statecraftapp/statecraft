import test from 'node:test';
import assert from 'node:assert/strict';
import type { Id } from '../../../../backend/_generated/dataModel.js';
import { cancelRequested, endCancelled, endIfCancelled, type CancelClient } from '../componentImport/cancel.js';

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

test('a cancel that lands during the render check ends the run as cancelled, not ready', async () => {
  const late = fakeClient('cancel_requested');
  assert.equal(await endIfCancelled(late.client, 't', runId, { next: 0 }), true);
  assert.deepEqual(late.updates, [{ status: 'idle', currentPhase: 'cancelled' }]);

  // With no cancel, nothing is written and the run goes on to end as ready.
  const building = fakeClient('building');
  assert.equal(await endIfCancelled(building.client, 't', runId, { next: 0 }), false);
  assert.deepEqual(building.updates, []);
  assert.deepEqual(building.turns, []);
});

test("a cancel writes the project's frame count before it ends the run", async () => {
  const { client, updates } = fakeClient('cancel_requested');
  const order: string[] = [];
  const counted = async () => {
    order.push(`count before ${updates.length} updates`);
  };
  assert.equal(await endIfCancelled(client, 't', runId, { next: 0 }, counted), true);
  assert.deepEqual(order, ['count before 0 updates']);
  assert.deepEqual(updates, [{ status: 'idle', currentPhase: 'cancelled' }]);
  // A failed count write does not stop the run ending as cancelled.
  const second = fakeClient('cancel_requested');
  await endCancelled(second.client, 't', runId, { next: 0 }, async () => {
    throw new Error('network');
  });
  assert.deepEqual(second.updates, [{ status: 'idle', currentPhase: 'cancelled' }]);
});
