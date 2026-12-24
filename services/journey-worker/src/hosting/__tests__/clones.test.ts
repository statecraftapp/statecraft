import assert from 'node:assert/strict';
import { promises as fs, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { latestClone, readyMarker, removeFailedClone, removeLeftoverClones, removeOtherClones } from '../repoUpdates';
import { runsHosting } from '../../config';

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

test('the hosting loop runs only on a team server worker that runs until stopped', () => {
  assert.equal(runsHosting({ exitAfterIdleMs: 0, localSingleUser: false }), true);
  assert.equal(runsHosting({ exitAfterIdleMs: 0, localSingleUser: true }), false);
  assert.equal(runsHosting({ exitAfterIdleMs: 5000, localSingleUser: false }), false);
});

test('a failed update deletes its clone, its marker and the temp clone, and keeps earlier clones', async (t) => {
  const root = await tempRoot(t);
  const earlier = await clone(root, 'ds1', 'earlier', 1000);
  const failed = await clone(root, 'ds1', 'failed', 2000);
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-hosted-temp-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  await removeFailedClone(root, 'ds1', failed, temp);
  assert.deepEqual((await fs.readdir(path.join(root, 'ds1'))).sort(), ['earlier', 'earlier.ready']);
  assert.equal(await latestClone(root, 'ds1'), earlier);
  await assert.rejects(fs.stat(temp));
});

test('a failed first update leaves no folder for the design system', async (t) => {
  const root = await tempRoot(t);
  const failed = await clone(root, 'ds1', 'failed');
  await removeFailedClone(root, 'ds1', failed);
  assert.deepEqual(await fs.readdir(root), []);
});

test('leftover clones are removed, and anything else in the folder stays', async (t) => {
  const root = await tempRoot(t);
  const uuid = '0b6f3c1e-2a4d-4c8e-9f10-1234567890ab';
  const dsId = 'k57abcdefghijklmnopqrstuvwxyz012';
  await clone(root, dsId, uuid, 1000);
  await clone(root, 'k57emptyfolderfromfailedupdat', uuid);
  // Not the loop's layout: a stray file, a non-UUID folder inside, a file at the top.
  await fs.mkdir(path.join(root, 'k57someoneelsesfolder000000000', 'notes'), { recursive: true });
  await fs.mkdir(path.join(root, 'My-Project'), { recursive: true });
  await fs.writeFile(path.join(root, 'k57afileatthetoplevel0000000'), 'x');
  const removed = await removeLeftoverClones(root);
  assert.equal(removed.length, 2);
  assert.deepEqual((await fs.readdir(root)).sort(), [
    'My-Project',
    'k57afileatthetoplevel0000000',
    'k57someoneelsesfolder000000000',
  ]);
  assert.deepEqual(await removeLeftoverClones(root), []);
});
