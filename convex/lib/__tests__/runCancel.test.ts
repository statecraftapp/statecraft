import test from 'node:test';
import assert from 'node:assert/strict';
import { runWasCancelled } from '../runCancel';

test('a cancel reads the same whether a worker or the cancel mutation ended the run', () => {
  assert.equal(runWasCancelled({ status: 'idle', currentPhase: 'cancelled' }), true);
  assert.equal(runWasCancelled({ status: 'failed', currentPhase: 'cancelled' }), true);
});

test('a ready run, a failed run and a cancelled refinement are not cancelled', () => {
  assert.equal(runWasCancelled({ status: 'idle', currentPhase: 'inlined' }), false);
  assert.equal(runWasCancelled({ status: 'failed', currentPhase: 'inline_failed' }), false);
  assert.equal(runWasCancelled({ status: 'idle', currentPhase: 'refinement_cancelled' }), false);
  assert.equal(runWasCancelled({ status: 'cancel_requested', currentPhase: 'cancelled' }), false);
});
