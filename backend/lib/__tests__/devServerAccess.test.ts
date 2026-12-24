import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanDevServer, devServerNoticeFor, isRunningDevServer, orderDevServers, signedDevServerPath } from '../devServerAccess';

const server = (port: number, startedAtMs: number) => ({
  origin: `http://127.0.0.1:${port}`,
  entry: '/e.js',
  peers: [],
  preambles: [],
  startedAtMs,
});

test("a person's own servers come first, newest first, then the team server's", () => {
  const ordered = orderDevServers([server(1, 100), server(2, 300), server(3, 200)], server(9, 50));
  assert.deepEqual(
    ordered.map((s) => s.origin),
    ['http://127.0.0.1:2', 'http://127.0.0.1:3', 'http://127.0.0.1:1', 'http://127.0.0.1:9'],
  );
  assert.deepEqual(orderDevServers([], undefined), []);
});

test('failed dev server records are never given to the canvas', () => {
  const failed = {
    status: 'failed' as const,
    startedAtMs: 500,
    error: { title: 'The dev server did not start', detail: 'Port check failed' },
  };
  assert.equal(isRunningDevServer(failed), false);
  assert.equal(isRunningDevServer(server(1, 100)), true);
  const ordered = orderDevServers([failed, server(1, 100)], failed);
  assert.deepEqual(
    ordered.map((s) => s.origin),
    ['http://127.0.0.1:1'],
  );
});

test('devServerNoticeFor reports startup failures and warnings, and scrubs home paths', () => {
  const failedPersonal = {
    status: 'failed' as const,
    startedAtMs: 500,
    error: {
      title: 'The `vite:dts` plugin failed',
      detail: 'Could not read /Users/alice/app/tsconfig.json',
      suggestion: 'Add `vite:dts` to `build.pluginFilter.exclude` in statecraft.yaml.',
    },
    warnings: [
      {
        code: 'excluded_plugin_settings_unreadable',
        message: 'Could not read settings in /Users/alice/app/vite.config.ts',
      },
    ],
  };
  const notice = devServerNoticeFor([server(1, 100), failedPersonal], undefined, false);
  assert.ok(notice && notice.status === 'failed');
  assert.equal(notice.source, 'personal');
  assert.equal(notice.error.title, 'The `vite:dts` plugin failed');
  assert.equal(notice.error.detail, 'Could not read ~/app/tsconfig.json');
  assert.equal(notice.warnings[0].message, 'Could not read settings in ~/app/vite.config.ts');

  // When a newer personal run succeeds with no warnings, the earlier failure clears.
  assert.equal(devServerNoticeFor([failedPersonal, server(2, 600)], undefined, false), null);

  // Running server with warnings surfaces them, and hostingOn=false ignores team records.
  const teamWithWarning = {
    ...server(9, 700),
    status: 'running' as const,
    warnings: [{ code: 'repo_modified_by_dev_server', message: 'Wrote src/components.d.ts' }],
  };
  assert.equal(devServerNoticeFor([], teamWithWarning, false), null);
  const teamNotice = devServerNoticeFor([], teamWithWarning, true);
  assert.ok(teamNotice && teamNotice.status === 'running');
  assert.equal(teamNotice.source, 'team');
  assert.equal(teamNotice.warnings[0].code, 'repo_modified_by_dev_server');

  // cleanDevServer scrubs stored records before they hit the database and bounds sizes.
  const cleaned = cleanDevServer({
    ...failedPersonal,
    error: {
      ...failedPersonal.error,
      title: 'T'.repeat(400),
    },
  });
  assert.equal(cleaned.error.detail, 'Could not read ~/app/tsconfig.json');
  assert.equal(Array.from(cleaned.error.title).length, 300);

  // Across two machines, warnings on a running machine still surface when a second machine is running cleanly.
  const machineBRunningWithWarning = {
    ...server(3, 550),
    status: 'running' as const,
    warnings: [{ code: 'repo_modified_by_dev_server', message: 'Wrote packages/ui/index.d.ts' }],
  };
  const multiMachineNotice = devServerNoticeFor([machineBRunningWithWarning, server(2, 600)], undefined, false);
  assert.ok(multiMachineNotice && multiMachineNotice.status === 'running');
  assert.equal(multiMachineNotice.warnings[0].code, 'repo_modified_by_dev_server');
});

test('with hosting off, a team dev server an older Local stack left is ignored', () => {
  const ordered = orderDevServers([server(1, 100)], server(9, 50), false);
  assert.deepEqual(
    ordered.map((s) => s.origin),
    ['http://127.0.0.1:1'],
  );
  assert.deepEqual(orderDevServers([], server(9, 50), false), []);
});

test("a team server reached by a signed path is given without its loopback origin", () => {
  const [team] = orderDevServers([], { ...server(9, 1), basePath: '/dev/x/9/n.s/' });
  assert.equal(team.origin, '');
});

test('signed paths need the secret, and a new one is made each time', async () => {
  const before = process.env.DEV_SERVER_ACCESS_SECRET;
  try {
    delete process.env.DEV_SERVER_ACCESS_SECRET;
    assert.equal(await signedDevServerPath('k97ds', 5173), null);
    process.env.DEV_SERVER_ACCESS_SECRET = 'secret';
    const a = await signedDevServerPath('k97ds', 5173);
    const b = await signedDevServerPath('k97ds', 5173);
    assert.match(a!, /^\/dev\/k97ds\/5173\/[\w-]+\.[\w-]+\/$/);
    assert.notEqual(a, b);
  } finally {
    if (before === undefined) delete process.env.DEV_SERVER_ACCESS_SECRET;
    else process.env.DEV_SERVER_ACCESS_SECRET = before;
  }
});
