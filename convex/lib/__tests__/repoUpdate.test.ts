import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Id } from '../../_generated/dataModel';
import { queueRepoUpdate, repoUpdatesEnabled } from '../repoUpdate';

const ds = 'ds1' as Id<'designSystems'>;
const user = 'user1' as Id<'users'>;

function fakeCtx() {
  const patches: Array<{ id: string; fields: Record<string, unknown> }> = [];
  const ctx = {
    db: {
      patch: async (id: string, fields: Record<string, unknown>) => {
        patches.push({ id, fields });
      },
    },
  } as unknown as Parameters<typeof queueRepoUpdate>[0];
  return { ctx, patches };
}

test('repo updates are off in Local mode and on elsewhere', () => {
  assert.equal(repoUpdatesEnabled({ LOCAL_SINGLE_USER: '1' }), false);
  assert.equal(repoUpdatesEnabled({}), true);
});

test('a team server queues the update', async () => {
  const { ctx, patches } = fakeCtx();
  assert.equal(await queueRepoUpdate(ctx, ds, user, {}), true);
  assert.equal(patches.length, 1);
  assert.equal((patches[0].fields.repoUpdate as { status: string }).status, 'queued');
});

test('Local mode queues nothing', async () => {
  const { ctx, patches } = fakeCtx();
  assert.equal(await queueRepoUpdate(ctx, ds, user, { LOCAL_SINGLE_USER: '1' }), false);
  assert.deepEqual(patches, []);
});
