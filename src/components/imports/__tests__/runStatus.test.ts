import test from 'node:test';
import assert from 'node:assert/strict';
import { failedBuildStatus } from '../runStatus';

test('a failed component edit with no frames says it built nothing, and why', () => {
  const status = failedBuildStatus({
    frameCount: 0,
    lastError: 'Claude Code stopped: the task does not say what to build.\nMore detail.',
    componentName: 'Chip',
  });
  assert.equal(status.lead, 'Nothing was built.');
  assert.equal(
    status.text,
    'Claude Code stopped: the task does not say what to build. Fix the problem, then edit Chip again.',
  );
});

test('a failed component edit with frames says how many were built', () => {
  const status = failedBuildStatus({ frameCount: 3, lastError: 'Render check failed.', componentName: 'Chip' });
  assert.equal(status.lead, 'Partly built.');
  assert.match(status.text ?? '', /^3 frames were built before the run stopped\./);
});
