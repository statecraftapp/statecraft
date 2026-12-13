import test from 'node:test';
import assert from 'node:assert/strict';
import type { LocalAgentRunSnapshot } from '../../../lib/desktopTypes';
import { derivePhases, deriveRunStatus, errorTitleFor } from '../localAgentRunStatus';

function handoff(extra: Partial<LocalAgentRunSnapshot>): LocalAgentRunSnapshot {
  return {
    runId: 'r1',
    taskKind: 'handoff_code',
    clientId: 'claude-code',
    clientLabel: 'Claude Code',
    folder: '/Users/a/twenty-ui',
    repoName: 'twenty-ui',
    startedAtMs: 0,
    updatedAtMs: 0,
    state: 'cancelled',
    phase: 'publish',
    headline: 'You declined the changes. twenty-ui has not changed.',
    activities: [],
    ...extra,
  };
}

test('a declined handoff says so once, with no failed step', () => {
  const snap = handoff({ declined: true });
  assert.deepEqual(deriveRunStatus(snap, 'unused'), {
    tone: 'neutral',
    lead: 'Declined.',
    text: 'No files were changed.',
  });
  const phases = derivePhases(snap);
  assert.ok(phases.every((p) => p.state !== 'failed'), JSON.stringify(phases));
  assert.equal(phases[phases.length - 1].state, 'pending');
  assert.equal(phases[phases.length - 2].state, 'done');
});

test('a cancelled handoff still reads as cancelled', () => {
  const snap = handoff({ headline: 'Cancelled.' });
  const status = deriveRunStatus(snap, 'unused');
  assert.equal(status?.lead, 'Cancelled.');
  const phases = derivePhases(snap);
  assert.equal(phases[phases.length - 1].state, 'failed');
});

test('each import kind has its own error title', () => {
  assert.equal(errorTitleFor('design_system_import'), 'Could not complete design system import.');
  assert.equal(errorTitleFor(undefined), 'Could not complete design system import.');
  assert.equal(errorTitleFor('component_import'), 'Could not complete component import.');
  assert.equal(errorTitleFor('journey_import'), 'Could not complete journey import.');
});

test('a failed fetch shows the headline with no detail after it', () => {
  const snap = handoff({
    taskKind: 'design_system_import',
    repoUrl: 'git@github.com:acme/ui.git',
    state: 'failed',
    phase: 'fetch',
    headline: 'Could not fetch the repository.',
    detail: undefined,
  });
  assert.deepEqual(deriveRunStatus(snap, 'unused'), {
    tone: 'error',
    lead: 'Could not fetch the repository.',
    text: undefined,
  });
});
