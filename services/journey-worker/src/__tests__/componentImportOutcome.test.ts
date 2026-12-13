import test from 'node:test';
import assert from 'node:assert/strict';
import { componentImportOutcome } from '../componentImport/outcome.js';

const empty = JSON.stringify([]);
const built = JSON.stringify([{ id: 's1', name: 'Default', code: '<Button>Save</Button>' }]);

test('a component import that built a frame ends ready to edit', () => {
  assert.deepEqual(
    componentImportOutcome({ cancelled: false, componentName: 'Button', statesBefore: empty, statesAfter: built }),
    { kind: 'idle', phase: 'inlined' },
  );
});

test('a component import that built no frame fails with "Nothing was built"', () => {
  const outcome = componentImportOutcome({
    cancelled: false,
    componentName: 'Button',
    statesBefore: empty,
    statesAfter: empty,
    agentSummary: 'The component needs a provider that the repo does not have.',
  });
  assert.equal(outcome.kind, 'failed');
  if (outcome.kind !== 'failed') return;
  assert.equal(outcome.phase, 'no_frame');
  assert.match(outcome.message, /^Nothing was built\./);
  assert.match(outcome.message, /Button has not changed/);
  assert.match(outcome.message, /The agent said: "The component needs a provider/);
});

test('a refinement that left the frames as they were also fails', () => {
  const outcome = componentImportOutcome({
    cancelled: false,
    componentName: 'Button',
    statesBefore: built,
    statesAfter: built,
  });
  assert.equal(outcome.kind, 'failed');
  if (outcome.kind !== 'failed') return;
  assert.doesNotMatch(outcome.message, /The agent said/);
});

test('a cancelled component import ends as cancelled even when nothing was built', () => {
  assert.deepEqual(
    componentImportOutcome({ cancelled: true, componentName: 'Button', statesBefore: empty, statesAfter: empty }),
    { kind: 'idle', phase: 'cancelled' },
  );
});

test('a component import whose frames all fail the render check is not ready to edit', () => {
  const outcome = componentImportOutcome({
    cancelled: false,
    componentName: 'ConfirmDialog',
    statesBefore: empty,
    statesAfter: built,
    render: { checked: 4, failed: 4, first: { name: 'Default', message: "Cannot read properties of null (reading 'useMemoCache')" } },
  });
  assert.equal(outcome.kind, 'failed');
  if (outcome.kind !== 'failed') return;
  assert.equal(outcome.phase, 'render_failed');
  assert.match(outcome.message, /^The frames did not render\. The render check failed on all 4 frames of ConfirmDialog\./);
  assert.match(outcome.message, /"Default" failed with: Cannot read properties of null/);
});

test('a component import with some frames that render is still ready to edit', () => {
  assert.deepEqual(
    componentImportOutcome({
      cancelled: false,
      componentName: 'Badge',
      statesBefore: empty,
      statesAfter: built,
      render: { checked: 4, failed: 3, first: { name: 'Blue', message: 'x' } },
    }),
    { kind: 'idle', phase: 'inlined' },
  );
  // A check that did not run, or was skipped, does not fail the run.
  for (const render of [null, { checked: 0, failed: 0 }]) {
    assert.deepEqual(
      componentImportOutcome({ cancelled: false, componentName: 'Badge', statesBefore: empty, statesAfter: built, render }),
      { kind: 'idle', phase: 'inlined' },
    );
  }
});
