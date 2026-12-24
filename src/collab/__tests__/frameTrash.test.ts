import assert from 'node:assert/strict'
import test from 'node:test'
import * as Y from 'yjs'
import {
  findFrame,
  frameOrder,
  getStates,
  getTransitions,
  restoreFrame,
  setFrameOrder,
  stateMapFromPlain,
  transitionMapFromPlain,
  trashFrame,
  trashedFrames,
} from '../../../backend/yjsSchema'
import {
  addFramesTo,
  freeFrameId,
  listTrash,
  replaceFrames,
  watchFrameDeletes,
} from '../frameTrash'
import { ORIGIN_FROM_CANVAS, ORIGIN_LOCAL, yDocToProject } from '../yjsSchema'

const state = (id: string, code = `<p>${id}</p>`) => ({ id, name: id.toUpperCase(), nodes: [], code })
const transition = (id: string, from: string, to: string) => ({
  id, fromStateId: from, toStateId: to, label: id,
})

function setup() {
  const doc = new Y.Doc()
  for (const id of ['a', 'b', 'c']) getStates(doc).push([stateMapFromPlain(state(id))])
  getTransitions(doc).push([
    transitionMapFromPlain(transition('ab', 'a', 'b')),
    transitionMapFromPlain(transition('bc', 'b', 'c')),
  ])
  const undo = new Y.UndoManager([getStates(doc), getTransitions(doc)], {
    trackedOrigins: new Set([ORIGIN_LOCAL, ORIGIN_FROM_CANVAS]),
    captureTimeout: 0,
  })
  const del = (id: string, origin: unknown = ORIGIN_LOCAL) =>
    doc.transact(() => trashFrame(findFrame(doc, id)!, { at: Date.now() }), origin)
  const codeOf = (id: string) =>
    String(getStates(doc).toArray().find((m) => m.get('id') === id)!.get('code'))
  return { doc, undo, del, codeOf }
}
const seen = (doc: Y.Doc) => {
  const p = yDocToProject(doc)
  return [p.states.map((s) => s.id).join(''), p.transitions.map((t) => t.id).join(' ')]
}
const copyOf = (doc: Y.Doc) => {
  const copy = new Y.Doc()
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc))
  return copy
}

test('a deleted frame and its transitions hide, and Undo brings them back', () => {
  const { doc, undo, del } = setup()
  del('b')
  assert.deepEqual(seen(doc), ['ac', ''])
  undo.undo()
  assert.deepEqual(seen(doc), ['abc', 'ab bc'])
  undo.redo()
  assert.deepEqual(seen(doc), ['ac', ''])
})

test('an edit made elsewhere before the delete arrived is there after a restore', () => {
  const { doc, del, codeOf } = setup()
  const other = copyOf(doc)
  del('a')
  ;(findFrame(other, 'a')!.get('code') as Y.Text).insert(0, 'OFFLINE')
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(other))
  assert.deepEqual(seen(doc)[0], 'bc')
  doc.transact(() => restoreFrame(trashedFrames(doc)[0]), ORIGIN_LOCAL)
  assert.deepEqual(seen(doc)[0], 'abc')
  assert.equal(codeOf('a'), 'OFFLINE<p>a</p>')
})

test('a reorder keeps an edit made at the same time, and skips frames in Trash', () => {
  const { doc, del, codeOf } = setup()
  const other = copyOf(doc)
  del('b')
  doc.transact(() => setFrameOrder(doc, ['c', 'a']), ORIGIN_LOCAL)
  ;(findFrame(other, 'a')!.get('code') as Y.Text).insert(0, 'EDIT')
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(other))
  assert.deepEqual(frameOrder(doc), ['c', 'a'])
  assert.equal(codeOf('a'), 'EDIT<p>a</p>')
})

test('undoing an added frame puts it in Trash with later work', () => {
  const { doc, undo, codeOf } = setup()
  addFramesTo(doc, [state('new')])
  assert.equal(seen(doc)[0], 'abcnew')
  doc.transact(() => (findFrame(doc, 'new')!.get('code') as Y.Text).insert(0, 'FILE'), 'remote')
  undo.undo()
  assert.equal(seen(doc)[0], 'abc')
  assert.deepEqual(listTrash(doc).map((f) => f.id), ['new'])
  assert.equal(codeOf('new'), 'FILE<p>new</p>')
  undo.redo()
  assert.equal(seen(doc)[0], 'abcnew')
})

test('undo and redo do not bring back a frame that was deleted for good', () => {
  const { doc, undo, del } = setup()
  del('a')
  doc.transact(() => getStates(doc).delete(0, 1), 'remote')
  for (let i = 0; i < 3; i++) undo.undo()
  for (let i = 0; i < 3; i++) undo.redo()
  assert.equal(getStates(doc).length, 2)
  assert.deepEqual(listTrash(doc), [])
})

test('restoring a version moves newer frames to Trash and keeps the rest', () => {
  const { doc, undo, del, codeOf } = setup()
  del('c')
  const kept = findFrame(doc, 'a')
  doc.transact(
    () => replaceFrames(doc, [state('c', 'OLD C'), state('a', 'OLD A')], [transition('ca', 'c', 'a')]),
    ORIGIN_LOCAL,
  )
  // `ab` and `bc` join frame b, which is in Trash.
  assert.deepEqual(seen(doc), ['ca', 'ca'])
  assert.equal(findFrame(doc, 'a'), kept)
  assert.equal(codeOf('a'), 'OLD A')
  assert.equal(codeOf('c'), 'OLD C')
  assert.deepEqual(listTrash(doc).map((f) => f.id), ['b'])
  undo.undo()
  assert.equal(seen(doc)[0], 'ab')
  assert.equal(codeOf('a'), '<p>a</p>')
})

test('lists what waits for another frame in Trash', () => {
  const { doc, del } = setup()
  del('a')
  del('b')
  const joins = Object.fromEntries(listTrash(doc).map((f) => [f.id, f.joins]))
  assert.deepEqual(joins, { a: ['b'], b: ['a'] })
})

test('a new frame does not take the ID of one in Trash', () => {
  const { doc, del } = setup()
  del('a')
  assert.equal(freeFrameId(doc, 'a'), 'a-2')
  assert.equal(freeFrameId(doc, 'z'), 'z')
})

test('records who deleted a frame, and reports only deletes made here', () => {
  const { doc, undo, del } = setup()
  const told: string[][] = []
  watchFrameDeletes(doc, 'sam', (ids) => told.push(ids))
  del('a', 'remote')
  assert.equal(trashedFrames(doc)[0].get('deletedBy'), undefined)
  del('b', ORIGIN_FROM_CANVAS)
  assert.equal(listTrash(doc).find((f) => f.id === 'b')!.deletedBy, 'sam')
  undo.undo()
  undo.redo()
  assert.equal(listTrash(doc).find((f) => f.id === 'b')!.deletedBy, 'sam')
  assert.deepEqual(told, [['b']])
})
