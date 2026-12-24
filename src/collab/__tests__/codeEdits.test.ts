import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import * as Y from 'yjs'
import { getStates, restoreFrame, stateMapFromPlain, trashFrame } from '../../../backend/yjsSchema'
import { watchCodeEdits } from '../codeEdits'
import { ORIGIN_FROM_CANVAS, ORIGIN_LOCAL, ORIGIN_REMOTE } from '../yjsSchema'

function setup() {
  const doc = new Y.Doc()
  getStates(doc).push([stateMapFromPlain({ id: 'a', name: 'A', nodes: [], code: '<p/>' })])
  const undo = new Y.UndoManager([getStates(doc)], { trackedOrigins: new Set([ORIGIN_LOCAL]), captureTimeout: 0 })
  const stop = watchCodeEdits(doc, 'sam')
  const frame = () => getStates(doc).get(0)
  return {
    doc,
    undo,
    stop,
    frame,
    at: () => frame().get('codeChangedAt'),
    type: (text: string, origin: unknown = ORIGIN_LOCAL) =>
      doc.transact(() => (frame().get('code') as Y.Text).insert(0, text), origin),
  }
}

test('records edits to code, and nothing else', () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  try {
    const t = setup()
    t.doc.transact(() => t.frame().set('x', 5), ORIGIN_LOCAL)
    t.type('x', ORIGIN_REMOTE)
    t.type('x', 'backfill-pids')
    assert.equal(t.at(), undefined)
    t.type('x', ORIGIN_FROM_CANVAS)
    assert.equal(t.at(), 100_000)
    assert.equal(t.frame().get('codeChangedBy'), 'sam')
    assert.equal(t.frame().get('codeSource'), 'app')

    t.doc.transact(
      () => getStates(t.doc).push([stateMapFromPlain({ id: 'b', name: 'B', nodes: [], code: '' })]),
      ORIGIN_LOCAL,
    )
    assert.equal(getStates(t.doc).get(1).get('codeChangedAt'), 100_000)
    t.stop()
  } finally {
    mock.timers.reset()
  }
})

test('saves the time at most every 5 seconds, and again after the last change', () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  try {
    const t = setup()
    const saved = new Set<unknown>()
    t.doc.on('update', () => saved.add(t.at()))
    for (let i = 0; i < 40; i++) {
      t.type('x')
      mock.timers.tick(100)
    }
    assert.deepEqual([...saved], [100_000])
    mock.timers.tick(5_000)
    assert.equal(t.at(), 103_900)
    t.type('x')
    t.stop()
    assert.equal(t.at(), Date.now())
  } finally {
    mock.timers.reset()
  }
})

test('Undo counts as a new edit and does not undo the time', () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  try {
    const t = setup()
    t.type('x')
    mock.timers.tick(60_000)
    t.undo.undo()
    assert.equal(String(t.frame().get('code')), '<p/>')
    assert.equal(t.at(), 160_000)
    t.stop()
  } finally {
    mock.timers.reset()
  }
})

test('Restore and Undo of a delete count as a change to the code at that moment', () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  try {
    const t = setup()
    // Restore from Trash.
    t.doc.transact(() => trashFrame(t.frame(), { at: 100_000 }), ORIGIN_LOCAL)
    assert.equal(t.at(), undefined, 'a delete is not a change to the code')
    mock.timers.tick(60_000)
    t.doc.transact(() => restoreFrame(t.frame()), ORIGIN_LOCAL)
    assert.equal(t.at(), 160_000)
    assert.equal(t.frame().get('codeChangedBy'), 'sam')

    // Undo of a delete in the editor.
    mock.timers.tick(60_000)
    t.doc.transact(() => trashFrame(t.frame(), { at: Date.now() }), ORIGIN_LOCAL)
    mock.timers.tick(60_000)
    t.undo.undo()
    assert.equal(t.frame().get('deletedAt'), undefined)
    assert.equal(t.at(), 280_000)
    t.stop()
  } finally {
    mock.timers.reset()
  }
})
