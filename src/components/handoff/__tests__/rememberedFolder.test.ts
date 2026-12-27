import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  clearRememberedFolder,
  compactFolderPath,
  folderBasename,
  readRememberedFolder,
  saveRememberedFolder,
  type StorageLike,
} from '../rememberedFolder';

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe('rememberedFolder', () => {
  it('follows ds -> project -> workspace precedence', () => {
    const storage = makeMemoryStorage();
    saveRememberedFolder('/Users/dev/ws-repo', { workspaceId: 'ws1' }, storage);
    assert.equal(
      readRememberedFolder({ designSystemId: 'ds1', projectId: 'p1', workspaceId: 'ws1' }, storage),
      '/Users/dev/ws-repo',
    );

    saveRememberedFolder('/Users/dev/proj-repo', { projectId: 'p1' }, storage);
    assert.equal(
      readRememberedFolder({ designSystemId: 'ds1', projectId: 'p1', workspaceId: 'ws1' }, storage),
      '/Users/dev/proj-repo',
    );

    saveRememberedFolder('/Users/dev/ds-repo', { designSystemId: 'ds1' }, storage);
    assert.equal(
      readRememberedFolder({ designSystemId: 'ds1', projectId: 'p1', workspaceId: 'ws1' }, storage),
      '/Users/dev/ds-repo',
    );
  });

  it('clears all provided scopes', () => {
    const storage = makeMemoryStorage();
    const keys = { designSystemId: 'ds1', projectId: 'p1', workspaceId: 'ws1' };
    saveRememberedFolder('/Users/dev/acme-web', keys, storage);
    assert.equal(readRememberedFolder(keys, storage), '/Users/dev/acme-web');
    clearRememberedFolder(keys, storage);
    assert.equal(readRememberedFolder(keys, storage), null);
  });

  it('formats compact paths and basenames', () => {
    assert.equal(compactFolderPath('/Users/alice/code/acme-web'), '~/code/acme-web');
    assert.equal(compactFolderPath('/home/alice/code/acme-web'), '~/code/acme-web');
    assert.equal(compactFolderPath('/opt/acme-web'), '/opt/acme-web');
    assert.equal(folderBasename('/Users/alice/code/acme-web/'), 'acme-web');
    assert.equal(folderBasename('C:\\dev\\acme-web'), 'acme-web');
  });
});
