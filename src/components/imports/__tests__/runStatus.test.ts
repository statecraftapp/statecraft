import test from 'node:test';
import assert from 'node:assert/strict';
import { errorAfterFirstLine, failedBuildStatus } from '../runStatus';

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
      'Claude Code stopped: Claude Code was stopped by SIGKILL (signal 9) before it finished. Start the run again.',
    componentName: 'Chip',
    agentStopped: true,
  });
  assert.equal(
    status.text,
    'Claude Code stopped: Claude Code was stopped by SIGKILL (signal 9) before it finished. Edit Chip again to start a new run.',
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

test('a run whose frames all failed the render check says they did not render', () => {
  const status = failedBuildStatus({ frameCount: 4, lastError: 'The frames did not render.', componentName: 'Badge', renderFailed: true });
  assert.equal(status.lead, 'The frames did not render.');
  assert.equal(status.text, '4 frames were built, but each one failed the render check. Open the component to see the errors, or edit Badge again.');
  const none = failedBuildStatus({ frameCount: 0, lastError: undefined, componentName: 'Badge', renderFailed: true });
  assert.match(none.text ?? '', /^The frames were built, but each one failed the render check\./);
});

test('the detail under "Nothing was built." leaves out the reason the status already gives', () => {
  const lastError = 'Claude Code stopped: the task does not say what to build.\nstderr: exit 1\nmore';
  assert.equal(errorAfterFirstLine(lastError), 'stderr: exit 1\nmore');
  assert.equal(errorAfterFirstLine('One line only.'), undefined);
  assert.equal(errorAfterFirstLine(undefined), undefined);
});
