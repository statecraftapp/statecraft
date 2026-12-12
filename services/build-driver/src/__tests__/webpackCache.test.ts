import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ownedCache } from '../adapters/webpack';

test('a persistent bundler cache moves into the scratch folder', () => {
  assert.deepEqual(ownedCache({ type: 'persistent' }, '/s'), {
    type: 'persistent',
    storage: { type: 'filesystem', directory: '/s/bundler-cache' },
  });
  assert.deepEqual(ownedCache({ type: 'filesystem', name: 'app', cacheLocation: '/repo/node_modules/.cache/app' }, '/s'), {
    type: 'filesystem',
    name: 'app',
    cacheDirectory: '/s/bundler-cache',
  });
  assert.equal(ownedCache(true, '/s'), true);
  assert.deepEqual(ownedCache({ type: 'memory' }, '/s'), { type: 'memory' });
  assert.equal(ownedCache(undefined, '/s'), undefined);
});
