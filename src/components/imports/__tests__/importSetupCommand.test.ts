import assert from 'node:assert/strict'
import test from 'node:test'
import { importSetupCommand } from '../importSetupCommand'
import type { SetupCommand } from '../../../lib/desktopTypes'

const INSTALL: SetupCommand = {
  command: 'pnpm install',
  cwd: '/Users/me/LibreChat/client',
  reason: 'The packages in this folder are not installed.',
  source: 'packageManager',
}

test('a failed import with an offered command shows it for its folder', () => {
  const shown = importSetupCommand({
    _id: 'k57runid0000000000',
    status: 'failed',
    lastErrorCommand: INSTALL,
    folderLocalPath: '/Users/me/LibreChat',
  })
  assert.deepEqual(shown, {
    command: INSTALL,
    target: { importRunId: 'k57runid0000000000', repoRoot: '/Users/me/LibreChat' },
  })
})

test('the command folder stands in when the run has no folder path', () => {
  const shown = importSetupCommand({ _id: 'r1', status: 'failed', lastErrorCommand: INSTALL })
  assert.deepEqual(shown?.target, { importRunId: 'r1', repoRoot: INSTALL.cwd })
})

test('nothing is shown without a command or while the run is not failed', () => {
  assert.equal(importSetupCommand({ _id: 'r1', status: 'failed' }), null)
  assert.equal(importSetupCommand({ _id: 'r1', status: 'publishing', lastErrorCommand: INSTALL }), null)
  assert.equal(importSetupCommand({ _id: 'r1', status: 'idle', lastErrorCommand: INSTALL }), null)
})
