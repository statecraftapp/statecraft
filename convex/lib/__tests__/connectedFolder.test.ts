import assert from 'node:assert/strict';
import test from 'node:test';
import { connectedFolderSource } from '../connectedFolder';

const local = { localMode: true, manifestHasRepo: false };

test('in Local mode a connected folder replaces a GitHub source from an earlier import', () => {
  const row = { repoSource: { kind: 'github' as const } };
  assert.deepEqual(connectedFolderSource(row, 'vue-vben-admin', local), { kind: 'folder', label: 'vue-vben-admin' });
});

test('a row already pointing at that folder is left alone', () => {
  const row = { repoSource: { kind: 'folder' as const, label: 'client' } };
  assert.equal(connectedFolderSource(row, 'client', local), null);
  assert.deepEqual(connectedFolderSource(row, 'packages-client', local), { kind: 'folder', label: 'packages-client' });
});

test('a team server, a manifest repo block or no folder keeps the stored source', () => {
  const row = { repoSource: { kind: 'github' as const } };
  assert.equal(connectedFolderSource(row, 'ui', { localMode: false, manifestHasRepo: false }), null);
  assert.equal(connectedFolderSource(row, 'ui', { localMode: true, manifestHasRepo: true }), null);
  assert.equal(connectedFolderSource({ ...row, repoSourceFromManifest: true }, 'ui', local), null);
  assert.equal(connectedFolderSource(row, undefined, local), null);
  assert.equal(connectedFolderSource(row, '  ', local), null);
});
