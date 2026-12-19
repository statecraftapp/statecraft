import assert from 'node:assert/strict'
import test from 'node:test'
import { conflictText, versionText, type FrameVersion } from '../historyText'

const at = new Date(2026, 11, 19, 14, 5).getTime()
const version = (over: Partial<FrameVersion> = {}): FrameVersion => ({
  _id: 'v',
  frameId: 'a',
  name: 'Payment',
  changedAt: at,
  changedBy: 'Priya Shah',
  source: 'app',
  savedAt: at + 1,
  replacedBy: 'newer',
  ...over,
})

test('says who changed it, where and when', () => {
  const when = '19 December 2026 at 2:05pm'
  assert.equal(versionText(version(), false), `Changed in the app by Priya Shah, ${when}`)
  assert.equal(versionText(version({ source: 'file' }), false), `Changed in its file on Priya Shah's computer, ${when}`)
  assert.equal(versionText(version({ source: 'file' }), true), `Changed in its file, ${when}`)
  assert.equal(versionText(version({ changedAt: undefined, changedBy: null }), false), `Changed in the app. Replaced on ${when}`)
})

test('gives 1 notice for any number of frames, until it is dismissed', () => {
  assert.equal(conflictText([version({ replacedBy: 'restore' })], 0), null)
  const one = conflictText([version(), version({ savedAt: at + 5 })], 0)
  assert.equal(one?.title, '"Payment" was changed in the app and in its file.')
  assert.equal(one?.newest, at + 5)
  assert.equal(conflictText([version()], at + 1), null)
  const many = conflictText([version(), version({ frameId: 'b' })], 0)
  assert.equal(many?.title, '2 frames were changed in the app and in their files.')
})
