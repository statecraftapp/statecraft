import assert from 'node:assert/strict'
import test from 'node:test'
import {
  deletedText,
  restoreText,
  workspaceDeleteText,
  deletedFramesText,
  frameRestoredText,
} from '../trashText'

test('says what a restore did', () => {
  const text = (restored: number, gone: number, blocked: string[] = []) =>
    restoreText({ restored, gone, blocked }).text
  assert.equal(text(12, 0), '12 projects restored.')
  assert.equal(text(1, 0), '1 project restored.')
  assert.equal(text(11, 1), '11 of 12 projects restored. 1 was deleted for good.')
  assert.equal(text(0, 1), 'This project was deleted for good.')
  assert.equal(text(0, 3), 'These projects were deleted for good.')
  assert.equal(
    text(0, 0, ['Button']),
    '"Button" already has a pending edit. Revert or hand off that edit, then restore this one.',
  )
  assert.match(text(11, 0, ['Button']), /^11 of 12 projects restored\. "Button" already has/)
  assert.match(text(0, 0, ['Button', 'Card']), /"Button", "Card"/)
  assert.equal(text(0, 0), 'There is nothing to restore.')
})

test('says who deleted a project', () => {
  const p = {
    _id: 'p',
    name: 'Checkout',
    trashedAt: new Date(2026, 11, 19, 9).getTime(),
    trashedFrom: 'app' as const,
    trashedBy: 'Priya Shah',
  }
  assert.equal(deletedText(p, false), 'Priya Shah deleted "Checkout" on 19 December 2026.')
  assert.equal(deletedText(p, true), '"Checkout" was deleted on 19 December 2026.')
  assert.equal(
    deletedText({ ...p, trashedFrom: 'folder' }, false),
    "Its folder was deleted on Priya Shah's computer on 19 December 2026.",
  )
  assert.equal(deletedText({ ...p, trashedFrom: 'folder' }, true), 'Its folder was deleted on 19 December 2026.')
})

test('says what deleting a workspace removes', () => {
  const start = (live: number, trashed: number) => workspaceDeleteText(live, trashed).split('.')[0]
  assert.equal(start(12, 3), 'Deletes this workspace, its 12 projects and 3 projects in Trash')
  assert.equal(start(1, 0), 'Deletes this workspace and its 1 project')
  assert.equal(start(0, 1), 'Deletes this workspace and 1 project in Trash')
  assert.equal(start(0, 0), 'Deletes this workspace')
})

test('says which frames are in Trash and what a restore brings back', () => {
  assert.equal(deletedFramesText([]), null)
  assert.equal(deletedFramesText([{ name: 'Payment' }]), '"Payment" is in Trash.')
  assert.equal(deletedFramesText([{ name: 'A' }, { name: 'B' }]), '2 frames are in Trash.')

  const trash = [{ id: 'b', name: 'Basket' }, { id: 'c', name: 'Confirmation' }, { id: 'd', name: 'Done' }]
  const restored = (joins: string[]) => frameRestoredText({ name: 'Payment', joins }, trash)
  assert.equal(restored([]), '"Payment" has been restored.')
  assert.equal(
    restored(['c']),
    '"Payment" has been restored. 1 transition will return when you restore "Confirmation".',
  )
  assert.equal(
    restored(['b', 'c', 'c', 'd']),
    '"Payment" has been restored. 4 transitions will return when you restore "Basket", "Confirmation" and "Done".',
  )
})

test('says what an Undo of deleted files did', () => {
  const text = (r: object) => restoreText({ restored: 0, gone: 0, blocked: [], ...r }).text
  assert.equal(text({ frames: 1 }), '1 frame restored.')
  assert.equal(text({ restored: 2, frames: 8 }), '2 projects restored. 8 frames restored.')
  assert.equal(text({ frames: 7, framesGone: 1 }), '7 frames restored. 1 frame was deleted for good.')
  assert.equal(
    text({ frames: 1, stillInTrash: ['Checkout'] }),
    '1 frame restored. Its project, "Checkout", is still in Trash.',
  )
  assert.equal(restoreText({ restored: 1, gone: 0, blocked: [], frames: 2 }).ok, true)
})
