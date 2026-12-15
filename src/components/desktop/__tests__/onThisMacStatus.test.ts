import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LiveDsRow, SetupCommand } from '../../../lib/desktopTypes';
import { computeRowStatus } from '../onThisMacStatus';

const NOW = 1_000_000;

const anaInstall: SetupCommand = {
  command: 'pnpm install',
  cwd: '/Users/ana/code/app',
  reason: 'The packages in this folder are not installed.',
  source: 'packageManager',
};

const benInstall: SetupCommand = { ...anaInstall, cwd: '~/code/app' };

function row(overrides: Partial<LiveDsRow> = {}): LiveDsRow {
  return {
    designSystemId: 'ds1',
    workspaceId: 'ws1',
    workspaceSlug: 'team',
    workspaceName: 'Team',
    slug: 'ui',
    displayName: 'UI',
    category: 'liveOnThisMachine',
    sourceKind: 'live',
    framework: 'react',
    repoRoot: '/Users/ana/code/app',
    repoRootExists: true,
    entry: null,
    frameComponent: null,
    install: null,
    status: null,
    publishedBundle: null,
    foreignPublishObservedAt: null,
    buildPhase: null,
    yamlPath: '',
    statusMdPath: '',
    manifestPath: null,
    createdAt: null,
    updatedAt: 1,
    ...overrides,
  };
}

const anaRefused = {
  status: 'failed',
  startedAtMs: NOW - 10_000,
  completedAtMs: NOW - 9_000,
  phase: 'build',
  error: {
    title: '`statecraft.yaml` is not valid',
    detail: '`node.version` must be in quotes.',
  },
};

/** The shared status after Ben's daemon wrote its own failed build. */
const benFailedStatus = {
  ok: false,
  phase: 'resolver',
  errors: [
    {
      path: 'source',
      message: 'Packages are not installed',
      hintTitle: 'Packages are not installed',
      command: benInstall,
    },
  ],
  checkedAt: NOW - 1_000,
  source: 'daemon-watcher' as const,
};

test('a later publish from another computer does not turn this computer’s failure into "Live"', () => {
  const s = computeRowStatus(
    row({
      lastBuild: anaRefused,
      publishedBundle: { jsHash: 'h', publishedAt: NOW - 1_000, publishedBy: 'ben', publisherKind: 'desktop' },
    } as Partial<LiveDsRow>),
    NOW,
  );
  assert.equal(s.variant, 'failed');
  assert.equal(s.label, '`statecraft.yaml` is not valid');
  assert.equal(s.failure?.detail, '`node.version` must be in quotes.');
});

test('the setup command comes from this computer’s own build, not from another member’s status', () => {
  const s = computeRowStatus(row({ lastBuild: anaRefused, status: benFailedStatus }), NOW);
  assert.equal(s.label, '`statecraft.yaml` is not valid');
  assert.equal(s.command, undefined);

  const own = { ...anaRefused, error: { ...anaRefused.error, command: anaInstall } };
  assert.deepEqual(computeRowStatus(row({ lastBuild: own, status: benFailedStatus }), NOW).command, anaInstall);
});

test('another member’s failed build does not show as this computer’s, even before this computer has built', () => {
  const s = computeRowStatus(
    row({
      status: benFailedStatus,
      publishedBundle: { jsHash: 'h', publishedAt: NOW - 60_000, publishedBy: 'ben', publisherKind: 'desktop' },
    } as Partial<LiveDsRow>),
    NOW,
  );
  assert.equal(s.variant, 'live');
});

test('a health check failure of the published version shows, with its suggestion', () => {
  const s = computeRowStatus(
    row({
      lastBuild: { status: 'ok', startedAtMs: 1, completedAtMs: 2 },
      status: {
        ok: false,
        phase: 'render',
        errors: [{ path: 'source', message: 'Bundle did not load', hintSuggestion: 'Rebuild it.' }],
        checkedAt: 3,
        source: 'daemon-health',
      },
    } as Partial<LiveDsRow>),
    NOW,
  );
  assert.equal(s.variant, 'failed');
  assert.equal(s.label, 'Bundle did not load');
  assert.equal(s.suggestion, 'Rebuild it.');
});
