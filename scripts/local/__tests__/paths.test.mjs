import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { layout, workerDirEnv, workerDirs } from '../lib/paths.mjs';

test('each stack keeps its worker clone cache under its own data folder', () => {
  const local = layout('/Users/a/.statecraft/local');
  const server = layout('/srv/statecraft');
  assert.equal(workerDirEnv(local).STATECRAFT_CACHE_DIR, path.join('/Users/a/.statecraft/local', 'cache'));
  assert.equal(workerDirEnv(server).STATECRAFT_CACHE_DIR, path.join('/srv/statecraft', 'cache'));
  assert.notEqual(workerDirEnv(local).STATECRAFT_CACHE_DIR, workerDirEnv(server).STATECRAFT_CACHE_DIR);
});

test('the team server Docker image keeps the cache on its data volume', () => {
  const docker = layout('/data');
  assert.deepEqual(workerDirEnv(docker), { STATECRAFT_HOSTED_DIR: '/data/hosted', STATECRAFT_CACHE_DIR: '/data/cache' });
});

test('the worker is given every folder it writes to', () => {
  const p = layout('/data');
  assert.deepEqual(workerDirs(p), ['/data/hosted', '/data/cache']);
  for (const dir of Object.values(workerDirEnv(p))) assert.ok(workerDirs(p).includes(dir), dir);
});
