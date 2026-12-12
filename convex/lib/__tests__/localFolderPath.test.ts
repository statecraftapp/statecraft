import assert from 'node:assert/strict';
import test from 'node:test';
import { checkLocalPath, waitingForLocalFolder } from '../folderRelay';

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
