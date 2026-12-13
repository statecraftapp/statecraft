import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Doc, Id } from '../../_generated/dataModel';
import { LOCAL_MODE_UPDATE_STOPPED, localModeHostingCleanup, queueRepoUpdate, repoUpdatesEnabled } from '../repoUpdate';

const ds = 'ds1' as Id<'designSystems'>;
const user = 'user1' as Id<'users'>;
const otherUser = 'user2' as Id<'users'>;

type Row = Partial<Doc<'designSystems'>>;

/** A design system row and the patches made to it. `get` sees each patch. */
function fakeCtx(initial: Row = { repoSource: { kind: 'github', repo: 'acme/ui' } }) {
  let row: Row = { _id: ds, ...initial };
  const patches: Array<{ id: string; fields: Record<string, unknown> }> = [];
  const ctx = {
    db: {
      get: async () => row,
      patch: async (id: string, fields: Record<string, unknown>) => {
        patches.push({ id, fields });
        row = { ...row, ...fields };
      },
    },
  } as unknown as Parameters<typeof queueRepoUpdate>[0];
  return {
    ctx,
    patches,
    /** Change the row, as a mutation does before it queues an update. */
    edit: (fields: Row) => {
      row = { ...row, ...fields };
    },
    /** Mark the queued update as claimed by the worker. */
    claim: () => {
      row = { ...row, repoUpdate: { ...row.repoUpdate!, status: 'running', attemptId: 'a1' } };
    },
    /** Mark the update as finished. */
    finish: () => {
      row = { ...row, repoUpdate: { ...row.repoUpdate!, status: 'done' } };
    },
  };
}

test('repo updates are off in Local mode and on elsewhere', () => {
  assert.equal(repoUpdatesEnabled({ LOCAL_SINGLE_USER: '1' }), false);
  assert.equal(repoUpdatesEnabled({}), true);
});

test('a team server queues the update with what it will fetch', async () => {
  const { ctx, patches } = fakeCtx({ repoSource: { kind: 'github', repo: 'acme/ui', ref: 'main' } });
  assert.equal(await queueRepoUpdate(ctx, ds, user, {}), true);
  assert.equal(patches.length, 1);
  const update = patches[0].fields.repoUpdate as { status: string; target: unknown };
  assert.equal(update.status, 'queued');
  assert.deepEqual(update.target, { repo: 'github:acme/ui', branch: 'main', path: 'statecraft.yaml', commit: undefined });
});

test('Local mode queues nothing', async () => {
  const { ctx, patches } = fakeCtx();
  assert.equal(await queueRepoUpdate(ctx, ds, user, { LOCAL_SINGLE_USER: '1' }), false);
  assert.deepEqual(patches, []);
});

test('a second request for the same target is skipped while one is queued or running', async () => {
  const { ctx, patches, claim, edit } = fakeCtx();
  assert.equal(await queueRepoUpdate(ctx, ds, user, {}), true);
  // A publish then sets the path the row already used, and names the repo in other case.
  edit({ manifestPath: 'statecraft.yaml', repoSource: { kind: 'github', repo: 'Acme/UI' } });
  assert.equal(await queueRepoUpdate(ctx, ds, otherUser, {}), false);
  claim();
  assert.equal(await queueRepoUpdate(ctx, ds, otherUser, {}), false);
  assert.equal(patches.length, 1);
});

test('a request replaces a running one when the repo, branch, path or commit changed', async () => {
  const changes: Array<[string, Row, { commit?: string }]> = [
    ['repo', { repoSource: { kind: 'github', repo: 'acme/other' } }, {}],
    ['branch', { repoSource: { kind: 'github', repo: 'acme/ui', ref: 'next' } }, {}],
    ['path', { manifestPath: 'packages/ui/statecraft.yaml' }, {}],
    ['commit', {}, { commit: 'abc1234' }],
  ];
  for (const [what, fields, opts] of changes) {
    const { ctx, patches, claim, edit } = fakeCtx();
    await queueRepoUpdate(ctx, ds, user, {});
    claim();
    edit(fields);
    assert.equal(await queueRepoUpdate(ctx, ds, user, {}, opts), true, what);
    assert.equal(patches.length, 2, what);
    assert.equal((patches[1].fields.repoUpdate as { status: string }).status, 'queued', what);
  }
});

test('a finished update does not block the next one', async () => {
  const { ctx, patches, finish } = fakeCtx();
  await queueRepoUpdate(ctx, ds, user, {});
  finish();
  assert.equal(await queueRepoUpdate(ctx, ds, user, {}), true);
  assert.equal(patches.length, 2);
});

test('git repos compare the host and the repo path', async () => {
  const { ctx, patches, claim, edit } = fakeCtx({
    repoSource: { kind: 'git', host: 'gitlab.example.com', repoPath: 'team/ui' },
  });
  await queueRepoUpdate(ctx, ds, user, {});
  claim();
  edit({ repoSource: { kind: 'git', host: 'GitLab.example.com', repoPath: 'team/ui' } });
  assert.equal(await queueRepoUpdate(ctx, ds, user, {}), false);
  edit({ repoSource: { kind: 'git', host: 'gitlab.example.com', repoPath: 'team/ui-next' } });
  assert.equal(await queueRepoUpdate(ctx, ds, user, {}), true);
  assert.equal(patches.length, 2);
});

test('a new git connection replaces an update that runs with the old credential', async () => {
  const source = { kind: 'git' as const, host: 'gitlab.example.com', repoPath: 'team/ui' };
  const { ctx, patches, claim, edit } = fakeCtx({ repoSource: source });
  // Connected with no credential, so the running attempt cannot read the repo.
  await queueRepoUpdate(ctx, ds, user, {});
  claim();
  // Saved again with a credential for the same host, path and branch.
  const connection = 'conn1' as Id<'gitConnections'>;
  edit({ repoSource: { ...source, connectionId: connection } });
  assert.equal(await queueRepoUpdate(ctx, ds, user, {}), true);
  const update = patches[1].fields.repoUpdate as { status: string; target: { connectionId?: string } };
  assert.equal(update.status, 'queued');
  assert.equal(update.target.connectionId, 'conn1');
  // The same connection again is the same target.
  claim();
  assert.equal(await queueRepoUpdate(ctx, ds, user, {}), false);
  // Another connection is a new target.
  edit({ repoSource: { ...source, connectionId: 'conn2' as Id<'gitConnections'> } });
  assert.equal(await queueRepoUpdate(ctx, ds, user, {}), true);
  assert.equal(patches.length, 3);
});

test('Local mode clears the dev server and unfinished updates an older stack left', () => {
  const devServer = { origin: 'http://127.0.0.1:5173', entry: '/e.js', peers: [], preambles: [], startedAtMs: 1 };
  for (const status of ['queued', 'running'] as const) {
    const patch = localModeHostingCleanup(
      { devServer, repoUpdate: { status, requestedAtMs: 1, requestedBy: user, attemptId: 'a1' } },
      500,
    );
    assert.ok(patch);
    assert.ok('devServer' in patch && patch.devServer === undefined, 'the dev server record is removed');
    assert.equal(patch.repoUpdate?.status, 'failed');
    assert.equal(patch.repoUpdate?.completedAtMs, 500);
    assert.equal(patch.repoUpdate?.error, LOCAL_MODE_UPDATE_STOPPED);
    assert.equal(patch.repoUpdate?.requestedBy, user);
  }
});

test('Local mode leaves finished updates and rows with no hosting state alone', () => {
  assert.equal(localModeHostingCleanup({}, 500), null);
  assert.equal(
    localModeHostingCleanup({ repoUpdate: { status: 'failed', requestedAtMs: 1, requestedBy: user, error: 'x' } }, 500),
    null,
  );
  const done = localModeHostingCleanup(
    {
      devServer: { origin: 'http://127.0.0.1:5173', entry: '/e.js', peers: [], preambles: [], startedAtMs: 1 },
      repoUpdate: { status: 'done', requestedAtMs: 1, requestedBy: user },
    },
    500,
  );
  assert.deepEqual(done, { devServer: undefined });
});
