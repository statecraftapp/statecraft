import test from 'node:test';
import assert from 'node:assert/strict';
import type { LocalAgentRunSnapshot } from '../../../lib/desktopTypes';
import { derivePhases, deriveRunStatus } from '../localAgentRunStatus';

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
