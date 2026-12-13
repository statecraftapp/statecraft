import assert from 'node:assert/strict';
import test from 'node:test';
import { claimWaitMs, shouldLogClaimFailure } from '../gitHostRequests/processor';

test('the claim loop waits longer after each failed claim, up to 5 minutes', () => {
  // An older server has no gitHostRequests.claim, so every claim fails.
  assert.equal(claimWaitMs(0), 5_000);
  assert.equal(claimWaitMs(1), 5_000);
  assert.equal(claimWaitMs(2), 10_000);
  assert.equal(claimWaitMs(3), 20_000);
  assert.equal(claimWaitMs(7), 300_000);
  assert.equal(claimWaitMs(50), 300_000);
});

test('a run of failed claims is logged once, then every 10th', () => {
  const logged = Array.from({ length: 30 }, (_, i) => i + 1).filter(shouldLogClaimFailure);
  assert.deepEqual(logged, [1, 10, 20, 30]);
});
