import assert from 'node:assert/strict';
import test from 'node:test';
import { checkLocalPath, waitingForLocalFolder } from '../folderRelay';
import { pickedJourneyRun } from '../journeyPick';

test('a recorded folder path must be absolute and plain', () => {
  assert.equal(checkLocalPath('/Users/a/repo', 'run'), '/Users/a/repo');
  for (const bad of ['repo', '/Users/a/../b', '/Users/./a', '/a\0b', `/${'a'.repeat(5000)}`]) {
    assert.throws(() => checkLocalPath(bad, 'run'), Error, bad);
  }
});

test('in Local mode a folder run waits for its path before a worker claims it', () => {
  const folder = { repoSource: { kind: 'folder' } };
  assert.equal(waitingForLocalFolder(folder, true), true);
  assert.equal(waitingForLocalFolder({ ...folder, folderLocalPath: '/Users/a/repo' }, true), false);
  assert.equal(waitingForLocalFolder({ ...folder, folderRendezvous: {} }, true), false);
  assert.equal(waitingForLocalFolder({ repoSource: { kind: 'github' } }, true), false);
  // Team servers claim folder runs as before.
  assert.equal(waitingForLocalFolder(folder, false), false);
});

test('a journey picked from a Local mode folder survey reads the same folder', () => {
  const survey = {
    workspaceId: 'ws1',
    userId: 'u1',
    repoSource: { kind: 'folder' },
    folderLocalPath: '/Users/a/repo',
    designSystemId: 'ds1',
    framework: 'react',
  };
  const journey = { name: 'Checkout', summary: 'Pay for an order.' };
  // `markJourneysPicked` inserts this record for each pick.
  const child = pickedJourneyRun(survey, 'run1', journey, 1);
  assert.equal(child.folderLocalPath, '/Users/a/repo');
  assert.deepEqual(child.repoSource, { kind: 'folder' });
  // A worker can claim the child, so its build starts.
  assert.equal(waitingForLocalFolder(child, true), false);
  // A survey with no recorded path, such as a repository survey, copies nothing.
  const { folderLocalPath: _unused, ...repoSurvey } = { ...survey, repoSource: { kind: 'github' } };
  assert.equal('folderLocalPath' in pickedJourneyRun(repoSurvey, 'run1', journey, 1), false);
});
