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

test('a component edit whose coding agent stopped gives one next step: a new run', () => {
  const status = failedBuildStatus({
    frameCount: 0,
    lastError:
      'Component inline failed: Claude Code stopped: Claude Code was stopped by SIGKILL (signal 9) before it finished. Start the run again.',
    componentName: 'Chip',
    agentStopped: true,
  });
  assert.equal(
    status.text,
    'Component inline failed: Claude Code stopped: Claude Code was stopped by SIGKILL (signal 9) before it finished. Edit Chip again to start a new run.',
  );
  assert.equal(status.text?.match(/again/g)?.length, 1);
});

test('a reason that only says to start again is replaced by the general reason', () => {
  const status = failedBuildStatus({
    frameCount: 0,
    lastError: 'Start the run again from Statecraft.',
    componentName: 'Chip',
    agentStopped: true,
  });
  assert.equal(status.text, 'The run stopped before it built any frames. Edit Chip again to start a new run.');
});

test('a failed component edit with frames says how many were built', () => {
  const status = failedBuildStatus({ frameCount: 3, lastError: 'Render check failed.', componentName: 'Chip' });
  assert.equal(status.lead, 'Partly built.');
  assert.match(status.text ?? '', /^3 frames were built before the run stopped\./);
});
