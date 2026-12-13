import test from 'node:test';
import assert from 'node:assert/strict';
import type { LocalAgentRunSnapshot } from '../../../lib/desktopTypes';
import {
  buildCheckFailedNotice,
  buildCheckSkipNotice,
  derivePhases,
  deriveRunStatus,
  errorTitleFor,
} from '../localAgentRunStatus';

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

const PASSED = { passed: true, command: 'pnpm -r build', cwd: '/Users/a/twenty' };

test('a declined handoff says so once, with no failed step', () => {
  const snap = handoff({ declined: true, buildCheck: PASSED });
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

const NO_CHANGE_SKIP = { reason: 'the agent made no changes', cwd: '/Users/a/twenty-ui' };

test('a handoff where the agent changed nothing says so and does not show the code as applied', () => {
  const snap = handoff({
    state: 'failed',
    phase: 'manifest',
    noChanges: true,
    headline: 'No changes. The agent did not change any files.',
    detail: 'twenty-ui has not changed.',
    buildCheckSkipped: NO_CHANGE_SKIP,
  });
  assert.deepEqual(deriveRunStatus(snap, 'Check the changes in your editor or with git diff.'), {
    tone: 'neutral',
    lead: 'No changes. The agent did not change any files.',
    text: 'twenty-ui has not changed.',
  });
  const phases = derivePhases(snap);
  const state = (key: string) => phases.find((p) => p.key === key)?.state;
  assert.equal(state('survey'), 'done');
  assert.equal(state('manifest'), 'pending');
  assert.equal(state('check'), 'skipped');
  assert.equal(state('publish'), 'pending');
  assert.ok(phases.every((p) => p.state !== 'failed'), JSON.stringify(phases));
});

test('a no-change snapshot never reads as applied, whatever its state', () => {
  const snap = handoff({
    state: 'succeeded',
    phase: 'publish',
    noChanges: true,
    headline: 'No changes. The agent did not change any files.',
  });
  const status = deriveRunStatus(snap, 'Check the changes in your editor or with git diff.');
  assert.notEqual(status?.lead, 'Applied.');
  const phases = derivePhases(snap);
  assert.equal(phases.find((p) => p.key === 'manifest')?.state, 'pending');
  assert.equal(phases.find((p) => p.key === 'publish')?.state, 'pending');
});

test('a pull request with nothing to commit reads the same way', () => {
  const snap = handoff({
    state: 'failed',
    phase: 'publish',
    noChanges: true,
    headline: 'Claude Code made no changes, so nothing was committed.',
    detail: 'The branch `statecraft/checkout` has no new commits and was not pushed.',
    buildCheckSkipped: { reason: 'not run for pull requests', cwd: '/Users/a/twenty-ui' },
  });
  assert.equal(deriveRunStatus(snap, 'unused')?.tone, 'neutral');
  assert.equal(derivePhases(snap).find((p) => p.key === 'publish')?.state, 'pending');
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

const SKIP = { reason: 'no installed packages', command: 'pnpm -r build', cwd: '/Users/a/twenty' };

test('a handoff with no installed packages shows the build check as skipped, not done', () => {
  const snap = handoff({ state: 'succeeded', phase: 'publish', buildCheckSkipped: SKIP });
  const check = derivePhases(snap).find((p) => p.key === 'check');
  assert.deepEqual(check, {
    key: 'check',
    label: 'Verify build',
    state: 'skipped',
    sublabel: 'Skipped: no installed packages',
  });
  const notice = buildCheckSkipNotice(SKIP);
  assert.equal(notice.title, 'The build was not checked');
  assert.equal(notice.command, 'pnpm -r build');
  assert.match(notice.text, /did not run the build check: no installed packages\./);
  assert.match(notice.text, /Run the build command from statecraft.yaml in \/Users\/a\/twenty:$/);
});

test('a build check that could not be kept inside the copy asks the user to run it after approval', () => {
  const notice = buildCheckSkipNotice({
    reason: 'Statecraft cannot keep the build command from writing outside the copy on this system',
    command: 'pnpm build',
    cwd: '/home/a/ui',
    afterApproval: true,
  });
  assert.equal(notice.command, 'pnpm build');
  assert.match(notice.text, /After you approve the changes, run the build command from statecraft.yaml in \/home\/a\/ui:$/);
  const snap = handoff({
    state: 'succeeded',
    phase: 'publish',
    buildCheckSkipped: { reason: 'Statecraft cannot keep the build command from writing outside the copy on this system', command: 'pnpm build', cwd: '/home/a/ui', afterApproval: true },
  });
  assert.equal(derivePhases(snap).find((p) => p.key === 'check')?.state, 'skipped');
});

test('a skipped build check with no declared command names the folder', () => {
  const notice = buildCheckSkipNotice({ reason: 'no installed packages', cwd: '/Users/a/ui' });
  assert.equal(notice.command, undefined);
  assert.match(notice.text, /Run your build or typecheck in \/Users\/a\/ui\.$/);
});

test('a handoff whose build check passed shows it as done', () => {
  const snap = handoff({ state: 'succeeded', phase: 'publish', buildCheck: PASSED });
  assert.equal(derivePhases(snap).find((p) => p.key === 'check')?.state, 'done');
});

test('a handoff whose build check failed shows it as failed, with the output', () => {
  const failed = { passed: false, command: 'pnpm -r build', cwd: '/Users/a/vben', output: 'sh: vue-tsc: command not found' };
  const snap = handoff({ state: 'succeeded', phase: 'publish', buildCheck: failed });
  assert.deepEqual(derivePhases(snap).find((p) => p.key === 'check'), {
    key: 'check',
    label: 'Verify build',
    state: 'failed',
    sublabel: 'Failed',
  });
  const notice = buildCheckFailedNotice(failed);
  assert.equal(notice.title, 'The build check failed');
  assert.equal(notice.output, 'sh: vue-tsc: command not found');
  assert.match(notice.text, /`pnpm -r build` failed/);
});

test('a handoff with no build check result never shows it as done', () => {
  const snap = handoff({ state: 'succeeded', phase: 'publish' });
  const check = derivePhases(snap).find((p) => p.key === 'check');
  assert.equal(check?.state, 'skipped');
  assert.equal(check?.sublabel, 'Skipped: no result');
});
