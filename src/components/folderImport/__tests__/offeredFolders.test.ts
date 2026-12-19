import assert from 'node:assert/strict'
import test from 'node:test'
import type { ProjectFolder } from '../../../lib/desktopTypes'
import { nameSome, offeredFolders } from '../offeredFolders'

function folder(name: string, extra: Partial<ProjectFolder> = {}): ProjectFolder {
  return {
    path: `/s/${name}`, folder: name, name, framework: 'react', frames: 1, lastChangedMs: 0,
    linkedServerId: null, linkedProjectId: null, isCopy: false, inUse: false, problem: null, ...extra,
  }
}

test('a folder is offered only when its project is not on this server', () => {
  const offered = offeredFolders(
    [
      folder('unknown'),
      folder('version-1', { linkedProjectId: 'old' }),
      folder('in-use', { linkedServerId: 'here', linkedProjectId: 'live' }),
      folder('not-linked-yet', { linkedProjectId: 'live' }),
      folder('copy', { linkedServerId: 'here', linkedProjectId: 'live', isCopy: true }),
      folder('gone', { linkedServerId: 'here', linkedProjectId: 'deleted' }),
      folder('sync-will-remove-it', { linkedServerId: 'here', linkedProjectId: 'deleted', inUse: true }),
      folder('of-a-deleted-workspace', { linkedServerId: 'here', linkedProjectId: 'unknown', inUse: true }),
      folder('other-server', { linkedServerId: 'there', linkedProjectId: 'deleted' }),
    ],
    { serverId: 'here', existing: ['live'], deleted: ['deleted'] },
  )
  assert.deepEqual(offered.map((f) => f.folder), ['unknown', 'version-1', 'copy', 'gone', 'of-a-deleted-workspace'])
})

test('a long list of files is cut short', () => {
  assert.equal(nameSome(['a', 'b'], 2), 'a, b')
  assert.equal(nameSome(['a', 'b', 'c'], 2), 'a, b and 1 more')
})
