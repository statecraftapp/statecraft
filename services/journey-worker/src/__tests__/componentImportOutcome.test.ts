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
