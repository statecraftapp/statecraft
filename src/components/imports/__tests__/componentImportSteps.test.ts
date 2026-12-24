import assert from 'node:assert/strict';
import { test } from 'node:test';
import { componentImportStep } from '../componentImportSteps';
import { buildRunPhases } from '../../outbound/runStepper';

const phase = (name: string) => ({ kind: 'phase', content: JSON.stringify({ phase: name }) });

test('a run cancelled during the clone stops at Prepare', () => {
  const turns = [phase('worker_claimed'), phase('cancelled')];
  const step = componentImportStep('idle', 'cancelled', turns);
  assert.equal(step, 'prepare');
  const phases = buildRunPhases({
    order: ['prepare', 'locate', 'build', 'ready'],
    labels: {},
    currentKey: step,
    failed: true,
  });
  assert.deepEqual(
    phases.map((p) => p.state),
    ['failed', 'pending', 'pending', 'pending'],
    'no step after the clone is shown as done',
  );
});

test('a run cancelled while it looked for the component stops at that step', () => {
  const turns = [phase('worker_claimed'), phase('locating_component'), phase('cancelled')];
  assert.equal(componentImportStep('idle', 'cancelled', turns), 'locate');
});

test('a run cancelled after the component was found stops at Rebuild as frames', () => {
  const turns = [phase('worker_claimed'), phase('locating_component'), phase('component_located')];
  assert.equal(componentImportStep('failed', 'cancelled', turns), 'build');
});

test('a run that is still going follows its phase', () => {
  assert.equal(componentImportStep('building', 'cloning_repo', []), 'prepare');
  assert.equal(componentImportStep('building', 'locating_component', []), 'locate');
  assert.equal(componentImportStep('building', 'inlining', []), 'build');
  assert.equal(componentImportStep('queued', undefined, []), 'prepare');
});

test('a finished run is on Done', () => {
  assert.equal(componentImportStep('idle', 'complete', []), 'ready');
});

test('a run whose clone failed stops at Prepare, with no later step done', () => {
  const turns = [phase('worker_claimed'), phase('clone_failed')];
  const step = componentImportStep('failed', 'clone_failed', turns);
  assert.equal(step, 'prepare');
  const phases = buildRunPhases({
    order: ['prepare', 'locate', 'build', 'ready'],
    labels: {},
    currentKey: step,
    failed: true,
  });
  assert.deepEqual(
    phases.map((p) => p.state),
    ['failed', 'pending', 'pending', 'pending'],
  );
});

test('a run that did not find the component stops at Locate', () => {
  const turns = [phase('worker_claimed'), phase('locating_component'), phase('component_not_found')];
  assert.equal(componentImportStep('failed', 'component_not_found', turns), 'locate');
});

test('a run that failed while building frames stops at Rebuild as frames', () => {
  const turns = [
    phase('worker_claimed'),
    phase('locating_component'),
    phase('component_located'),
    phase('no_frame'),
  ];
  assert.equal(componentImportStep('failed', 'no_frame', turns), 'build');
});

test('a run that could not reach the folder stops at Prepare', () => {
  assert.equal(componentImportStep('failed', 'folder_connect_failed', []), 'prepare');
});

test('the step a cancelled run stopped at says Cancelled, not failed', () => {
  const turns = [phase('worker_claimed'), phase('cancelled')];
  const phases = buildRunPhases({
    order: ['prepare', 'locate', 'build', 'ready'],
    labels: {},
    currentKey: componentImportStep('idle', 'cancelled', turns),
    failed: false,
    cancelled: true,
  });
  assert.deepEqual(
    phases.map((p) => [p.state, p.sublabel]),
    [['skipped', 'Cancelled'], ['pending', undefined], ['pending', undefined], ['pending', undefined]],
  );
});
