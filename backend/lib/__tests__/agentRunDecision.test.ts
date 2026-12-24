import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideForAgent, feedbackSince } from '../agentRunDecision';

const ds = (status: string, currentPhase?: string) => ({ kind: 'dsImport' as const, status, currentPhase });

test('a design-system import waits while the user reviews it', () => {
  assert.equal(decideForAgent(ds('idle', 'awaiting_publish_confirmation'), []).decision, 'waiting');
});

test('pressing Publish tells the agent to publish', () => {
  assert.equal(decideForAgent(ds('publishing', 'publish_approved'), []).decision, 'publish');
});

test('a change request carries what the user wrote', () => {
  const d = decideForAgent(ds('analyzing', 'refinement_queued'), ['Leave out the Icon component']);
  assert.equal(d.decision, 'change');
  assert.deepEqual(d.decision === 'change' ? d.feedback : null, ['Leave out the Icon component']);
});

test('a change the agent has already picked up is not handed over twice', () => {
  assert.equal(decideForAgent(ds('analyzing', 'agent_refining'), ['x']).decision, 'waiting');
});

test('a cancelled or published import tells the agent to stop', () => {
  assert.equal(decideForAgent(ds('failed', 'cancelled'), []).decision, 'stop');
  assert.equal(decideForAgent(ds('done', 'published'), []).decision, 'stop');
  assert.equal(decideForAgent(null, []).decision, 'stop');
});

test('a failed publish waits, because the user can press Publish again', () => {
  assert.equal(decideForAgent(ds('failed', 'publish_failed'), []).decision, 'waiting');
});

test('a journey list returns the picked journeys with their run ids', () => {
  const run = {
    kind: 'journeyImport' as const,
    status: 'done',
    journeys: [
      { name: 'Checkout', summary: 'Pay for a basket', keyFiles: ['src/checkout.tsx'], picked: true, childRunId: 'run_a' },
      { name: 'Sign in', summary: 'Sign in with email', keyFiles: [], picked: false },
    ],
  };
  const d = decideForAgent(run, []);
  assert.equal(d.decision, 'build');
  assert.deepEqual(
    d.decision === 'build' ? d.journeys : null,
    [{ runId: 'run_a', name: 'Checkout', summary: 'Pay for a basket', keyFiles: ['src/checkout.tsx'] }],
  );
});

test('a journey list waits until the user picks', () => {
  assert.equal(decideForAgent({ kind: 'journeyImport', status: 'awaiting_pick', journeys: [] }, []).decision, 'waiting');
});

test('feedback is only what the user wrote after the last hand-off', () => {
  const marker = 'Waiting for you to review the import.';
  const turns = [
    { role: 'user', kind: 'message', content: 'old note' },
    { role: 'system', kind: 'phase', content: marker },
    { role: 'assistant', kind: 'message', content: 'Found 24 components.' },
    { role: 'user', kind: 'message', content: 'Rename the design system to Acme' },
  ];
  assert.deepEqual(feedbackSince(turns, marker), ['Rename the design system to Acme']);
  assert.deepEqual(feedbackSince(turns.slice(0, 1), marker), ['old note']);
});
