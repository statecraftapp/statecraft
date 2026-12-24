import test from 'node:test';
import assert from 'node:assert/strict';
import { traceOutcome } from '../trace/outcome.js';

const before = JSON.stringify([{ id: 's1', name: 'Home', code: '<Page />' }]);
const after = JSON.stringify([
  { id: 's1', name: 'Home', code: '<Page />' },
  { id: 's2', name: 'Traced', code: '<Card />' },
]);

test('a trace that added a frame ends ready', () => {
  assert.deepEqual(traceOutcome({ cancelled: false, statesBefore: before, statesAfter: after }), {
    kind: 'idle',
    phase: 'agent_complete',
  });
});

test('a trace that changed nothing fails with the agent reason', () => {
  const outcome = traceOutcome({
    cancelled: false,
    statesBefore: before,
    statesAfter: before,
    agentSummary: 'No changes made: the task had no instructions.',
  });
  assert.equal(outcome.kind, 'failed');
  if (outcome.kind !== 'failed') return;
  assert.equal(outcome.phase, 'no_frame');
  assert.match(outcome.message, /did not build a frame/);
  assert.match(outcome.message, /the task had no instructions/);
  assert.match(outcome.message, /Start the trace again\.$/);
});

test('a trace into a new project with no frames fails', () => {
  assert.equal(traceOutcome({ cancelled: false, statesBefore: '[]', statesAfter: '[]' }).kind, 'failed');
});

test('a cancelled trace is not reported as a failure', () => {
  assert.deepEqual(traceOutcome({ cancelled: true, statesBefore: '[]', statesAfter: '[]' }), {
    kind: 'idle',
    phase: 'cancelled',
  });
});
