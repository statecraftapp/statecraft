import assert from 'node:assert/strict';
import test from 'node:test';
import { connectedFolderSource } from '../connectedFolder';

const local = { localMode: true, codingAgent: true };
const github = { kind: 'github' as const };

test('a coding-agent component import in Local mode reads the connected folder', () => {
  assert.deepEqual(connectedFolderSource(github, 'vue-vben-admin', local), { kind: 'folder', label: 'vue-vben-admin' });
  assert.deepEqual(connectedFolderSource({ kind: 'git' }, 'client', local), { kind: 'folder', label: 'client' });
});

test('a design system whose source is already a folder keeps it', () => {
  assert.equal(connectedFolderSource({ kind: 'folder', label: 'client' }, 'packages-client', local), null);
});

test('a team server, a run with no coding agent or no connected folder uses the stored source', () => {
  assert.equal(connectedFolderSource(github, 'ui', { localMode: false, codingAgent: true }), null);
  assert.equal(connectedFolderSource(github, 'ui', { localMode: true, codingAgent: false }), null);
  assert.equal(connectedFolderSource(github, undefined, local), null);
  assert.equal(connectedFolderSource(github, '  ', local), null);
});
