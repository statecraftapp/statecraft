// A PR review waits for its render runs. Renders on a coding agent run 1 at a
// time, so the wait limit restarts each time a render ends.

import assert from 'node:assert/strict';
import test from 'node:test';
import { renderWaitLimit } from '../prReview/processRun.js';

const MINUTE = 60_000;

test('renders that end 1 after another do not use up the wait limit', () => {
  const limit = renderWaitLimit(0, 30 * MINUTE);
  assert.equal(limit.passed(0, 20 * MINUTE), false);
  assert.equal(limit.passed(1, 25 * MINUTE), false);
  assert.equal(limit.passed(1, 50 * MINUTE), false);
  assert.equal(limit.passed(2, 52 * MINUTE), false);
  // 3 renders over 75 minutes, none taking longer than 30.
  assert.equal(limit.passed(2, 75 * MINUTE), false);
});

test('the wait ends when no render has ended for longer than the limit', () => {
  const limit = renderWaitLimit(0, 30 * MINUTE);
  assert.equal(limit.passed(0, 30 * MINUTE), false);
  assert.equal(limit.passed(0, 30 * MINUTE + 1), true);

  const later = renderWaitLimit(0, 30 * MINUTE);
  assert.equal(later.passed(1, 10 * MINUTE), false);
  assert.equal(later.passed(1, 40 * MINUTE), false);
  assert.equal(later.passed(1, 40 * MINUTE + 1), true);
});
