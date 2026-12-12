import assert from 'node:assert/strict';
import { promises as fs, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { latestClone, readyMarker, removeOtherClones } from '../repoUpdates';

async function tempRoot(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-hosted-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function clone(root: string, ds: string, name: string, publishedAtS?: number): Promise<string> {
  const dir = path.join(root, ds, name);
  await fs.mkdir(dir, { recursive: true });
  if (publishedAtS !== undefined) {
    await fs.writeFile(readyMarker(dir), 'abc123');
    utimesSync(readyMarker(dir), publishedAtS, publishedAtS);
  }
  return dir;
}

test('the newest published clone is used, and an unfinished one is skipped', async (t) => {
  const root = await tempRoot(t);
  assert.equal(await latestClone(root, 'ds1'), null);
  await clone(root, 'ds1', 'old', 1000);
  const newest = await clone(root, 'ds1', 'new', 2000);
  await clone(root, 'ds1', 'unfinished');
  assert.equal(await latestClone(root, 'ds1'), newest);
});

test('removing other clones keeps the kept clone and its marker only', async (t) => {
  const root = await tempRoot(t);
  await clone(root, 'ds1', 'old', 1000);
  await clone(root, 'ds1', 'unfinished');
  const keep = await clone(root, 'ds1', 'new', 2000);
  const otherDs = await clone(root, 'ds2', 'x', 1000);
  await removeOtherClones(root, 'ds1', keep);
  assert.deepEqual((await fs.readdir(path.join(root, 'ds1'))).sort(), ['new', 'new.ready']);
  assert.ok(await fs.stat(otherDs));
});
