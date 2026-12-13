import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldExitIdle } from '../idleExit';

const idle = { exitAfterIdleMs: 60_000, runsInFlight: 0, gitHostRequestsInFlight: 0, lastNonIdleAt: 0, now: 60_000 };

test('a worker with nothing in progress exits once the idle window has passed', () => {
  assert.equal(shouldExitIdle(idle), true);
  assert.equal(shouldExitIdle({ ...idle, now: 59_999 }), false);
});

test('a git host request in progress keeps the worker running', () => {
  // Someone saving a token waits for this answer.
  assert.equal(shouldExitIdle({ ...idle, gitHostRequestsInFlight: 1 }), false);
});

test('a run in progress keeps the worker running', () => {
  assert.equal(shouldExitIdle({ ...idle, runsInFlight: 1 }), false);
});

test('a worker with no idle limit never exits', () => {
  assert.equal(shouldExitIdle({ ...idle, exitAfterIdleMs: 0, now: 10 ** 12 }), false);
});
