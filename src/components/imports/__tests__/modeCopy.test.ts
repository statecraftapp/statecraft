import assert from 'node:assert/strict'
import test from 'node:test'
import {
  anthropicKeyGateLede,
  anthropicKeySectionHelp,
  connectRepoSubtitle,
  connectSourceDescriptions,
  firstUseFolderStep,
  folderFirst,
  folderSourceNote,
  notConnectedNote,
  platformKeyNote,
  repoUrlHint,
  serverImportMeta,
} from '../modeCopy'

const TEAM_WORDS = /\bteam\b|statecraft server|this server|the server|\beveryone\b|\bonly you\b/i

test('the API key card names the server on a team server only', () => {
  assert.match(anthropicKeyGateLede(false), /runs on this server/)
  assert.equal(
    anthropicKeyGateLede(true),
    'To import without a coding agent, Statecraft needs an Anthropic API key.',
  )
  assert.doesNotMatch(anthropicKeyGateLede(true), TEAM_WORDS)
})

test('the Integrations page names the server on a team server only', () => {
  assert.match(anthropicKeySectionHelp(false), /run on this server/)
  assert.match(anthropicKeySectionHelp(false), /statecraft mcp/)
  assert.match(platformKeyNote(false), /^This server already has/)
  for (const text of [anthropicKeySectionHelp(true), platformKeyNote(true)]) {
    assert.doesNotMatch(text, TEAM_WORDS)
    assert.doesNotMatch(text, /\bserver\b/i)
  }
})

test('the repository hint names this computer in Local mode', () => {
  assert.match(repoUrlHint(false), /this Statecraft server can reach/)
  assert.match(repoUrlHint(true), /this computer can reach/)
  assert.doesNotMatch(repoUrlHint(true), TEAM_WORDS)
})

test('a design system with no repository has no team wording in Local mode', () => {
  for (const kind of ['folder', undefined]) {
    assert.match(notConnectedNote(kind, false), /Your team sees new styles/)
    assert.doesNotMatch(notConnectedNote(kind, true), TEAM_WORDS)
  }
  assert.equal(
    notConnectedNote('folder', true),
    'This design system uses a folder on this computer. Pull requests need a repository.',
  )
})

test('the Connect menu and dialogs have no team wording in Local mode', () => {
  const local = connectSourceDescriptions(true, true)
  assert.doesNotMatch(local.repo, TEAM_WORDS)
  assert.doesNotMatch(local.folder, TEAM_WORDS)
  // Local mode already runs Statecraft locally, so the disabled folder option
  // says why the folder cannot be used.
  assert.equal(
    connectSourceDescriptions(true, false).folder,
    'This browser cannot reach folders on this computer. Open the desktop app to connect a folder',
  )
  assert.equal(connectSourceDescriptions(false, true).repo, 'Your team sees new styles straight away')
  assert.equal(connectSourceDescriptions(false, true).folder, 'Only you see new styles straight away')
  assert.match(connectSourceDescriptions(false, false).folder, /statecraft design-system connect --folder/)
  assert.doesNotMatch(connectRepoSubtitle(true), TEAM_WORDS)
  assert.match(connectRepoSubtitle(false), /your team sees new styles/)
  assert.equal(folderSourceNote(true), 'Pull requests need a repository.')
  assert.match(folderSourceNote(false), /Everyone else sees them/)
})

test('first use sends a folder import to the coding agent in Local mode', () => {
  assert.equal(firstUseFolderStep(true, true), 'agent')
  assert.equal(firstUseFolderStep(false, true), 'folder')
  assert.equal(firstUseFolderStep(false, false), 'download')
  assert.equal(firstUseFolderStep(true, false), 'download')
})

test('the import form puts the folder picker first for a folder or in Local mode', () => {
  assert.equal(folderFirst(false, 'folder'), true)
  assert.equal(folderFirst(true, undefined), true)
  assert.equal(folderFirst(true, 'github'), false)
  assert.equal(folderFirst(false, undefined), false)
  assert.equal(serverImportMeta(true), 'Needs an Anthropic API key')
  assert.equal(serverImportMeta(false), 'Runs on the server')
})
