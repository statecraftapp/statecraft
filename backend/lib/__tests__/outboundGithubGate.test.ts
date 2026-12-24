import assert from 'node:assert/strict';
import test from 'node:test';
import { requiresGithubAccessAtCreate } from '../outboundRun';

test('only a run that writes needs GitHub access before it is queued', () => {
  assert.equal(requiresGithubAccessAtCreate({ writes: true }), true);
  assert.equal(requiresGithubAccessAtCreate({ writes: false }), false);
});
