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

test('ownedCache puts the cache in the folder the daemon gives, outside the repo', () => {
  assert.deepEqual(ownedCache({ type: 'filesystem' }, '/repo/.statecraft-live-build/ui', '/home/.statecraft/live-builds/ui-1/bundler-cache'), {
    type: 'filesystem',
    cacheDirectory: '/home/.statecraft/live-builds/ui-1/bundler-cache',
  });
});
