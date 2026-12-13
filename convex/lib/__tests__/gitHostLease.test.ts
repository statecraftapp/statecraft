import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GIT_HOST_JOB_DEADLINE_MS,
  GIT_HOST_LEASE_MS,
  GIT_HOST_WAIT_MS,
  leaseExpired,
  noAnswerError,
} from '../gitHostLease';

test('the action waits long enough for a lease to run out and a second claim to finish', () => {
  assert.ok(GIT_HOST_LEASE_MS > GIT_HOST_JOB_DEADLINE_MS, 'a worker still running a job keeps it');
  assert.ok(GIT_HOST_WAIT_MS > GIT_HOST_LEASE_MS + GIT_HOST_JOB_DEADLINE_MS);
});

test('a claimed request can be claimed again once its lease runs out', () => {
  const now = 1_000_000;
  assert.equal(leaseExpired({ status: 'running', claimedAt: now - 1_000 }, now), false);
  assert.equal(leaseExpired({ status: 'running', claimedAt: now - GIT_HOST_LEASE_MS }, now), true);
  assert.equal(leaseExpired({ status: 'running' }, now), true, 'a running row with no claim time is free');
  assert.equal(leaseExpired({ status: 'queued' }, now), false);
  assert.equal(leaseExpired({ status: 'done', claimedAt: 0 }, now), false);
});

test('a request no worker picked up says the worker is not running', () => {
  for (const row of [null, { status: 'queued' as const }]) {
    const { hint, message } = noAnswerError(row);
    assert.equal(hint, 'worker-no-answer');
    assert.match(message, /Check the worker is running/);
  }
});

test('a request a worker picked up says it was still running', () => {
  const { hint, message } = noAnswerError({ status: 'running', claimedAt: 5 });
  assert.equal(hint, 'request-still-running');
  assert.doesNotMatch(message, /Check the worker is running/);
  assert.match(message, /git host/);
});
