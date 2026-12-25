import assert from 'node:assert/strict'
import test from 'node:test'
import * as Y from 'yjs'
import {
  commentMapFromPlain,
  findStateMap,
  getComments,
  getMeta,
  getSnapshots,
  getStates,
  getStickyNotes,
  getTransitions,
  snapshotMapFromPlain,
  stateMapFromPlain,
  stickyNoteMapFromPlain,
  transitionMapFromPlain,
  yDocToProject,
} from '../yjsSchema'
import type { Project, Snapshot } from '../../types'

function createSampleDoc(): Y.Doc {
  const doc = new Y.Doc()
  const meta = getMeta(doc)
  meta.set('id', 'proj-1')
  meta.set('slug', 'proj-1')
  meta.set('name', 'Test Project')
  meta.set('goal', 'Ship fast')
  meta.set('description', 'Keep it snappy')
  meta.set('designSystemId', 'ds-1')
  meta.set('version', 1)
  meta.set('framework', 'react')

  getStates(doc).push([
    stateMapFromPlain({
      id: 's1',
      name: 'State 1',
      nodes: [],
      code: '<div>One</div>',
      width: 400,
      height: 600,
      x: 0,
      y: 0,
      prChange: { summary: 'Changed button' },
    }),
    stateMapFromPlain({
      id: 's2',
      name: 'State 2',
      nodes: [],
      code: '<div>Two</div>',
      width: 400,
      height: 600,
      x: 500,
      y: 0,
    }),
  ])

  getTransitions(doc).push([
    transitionMapFromPlain({
      id: 't1',
      fromStateId: 's1',
      toStateId: 's2',
      label: 'Next',
      fromElementPid: 'el-1',
    }),
  ])

  const legacyData: Snapshot['data'] = {
    states: [{ id: 's1', name: 'State 1', nodes: [], code: '<div>Old</div>' }],
    transitions: [],
    goal: 'Old goal',
    description: 'Old desc',
  }
  getSnapshots(doc).push([
    snapshotMapFromPlain({
      id: 'snap-1',
      version: 1,
      timestamp: 1000,
      name: 'Initial',
      data: legacyData,
    }),
  ])

  getComments(doc).push([
    commentMapFromPlain({
      id: 'c1',
      text: 'Looks good',
      author: 'Alice',
      timestamp: 2000,
      targetType: 'state',
      stateId: 's1',
      resolved: false,
      snapshotId: null,
      previewComponents: ['Button', 'Card'],
    }),
  ])

  getStickyNotes(doc).push([
    stickyNoteMapFromPlain({
      id: 'n1',
      x: 10,
      y: 20,
      width: 200,
      height: 120,
      text: 'Note',
      color: 'yellow',
    }),
  ])

  return doc
}

test('yDocToProject(doc, prev) reuses prev project and all collection references when unchanged', () => {
  const doc = createSampleDoc()
  const p1: Project = yDocToProject(doc)
  const p2: Project = yDocToProject(doc, p1)

  assert.equal(p2, p1)
  assert.equal(p2.states, p1.states)
  assert.equal(p2.transitions, p1.transitions)
  assert.equal(p2.snapshots, p1.snapshots)
  assert.equal(p2.comments, p1.comments)
  assert.equal(p2.stickyNotes, p1.stickyNotes)
})

test('yDocToProject(doc, prev) only replaces edited state and preserves unchanged states & collections', () => {
  const doc = createSampleDoc()
  const p1 = yDocToProject(doc)

  // Edit only s1's code
  const s1Map = findStateMap(doc, 's1')!
  ;(s1Map.get('code') as Y.Text).insert(5, 'Updated ')

  const p2 = yDocToProject(doc, p1)

  assert.notEqual(p2, p1)
  assert.notEqual(p2.states, p1.states)
  assert.notEqual(p2.states[0], p1.states[0])
  assert.equal(p2.states[0].code, '<div>Updated One</div>')
  // Unchanged state keeps exact reference
  assert.equal(p2.states[1], p1.states[1])
  // Unchanged collections keep exact array references
  assert.equal(p2.transitions, p1.transitions)
  assert.equal(p2.snapshots, p1.snapshots)
  assert.equal(p2.comments, p1.comments)
  assert.equal(p2.stickyNotes, p1.stickyNotes)
})

test('yDocToProject(doc, prev) compares prChange.summary and previewComponents shallowly', () => {
  const doc = createSampleDoc()
  const p1 = yDocToProject(doc)

  // Replace prChange and previewComponents with fresh equal objects/arrays
  findStateMap(doc, 's1')!.set('prChange', { summary: 'Changed button' })
  getComments(doc).get(0).set('previewComponents', ['Button', 'Card'])

  const p2 = yDocToProject(doc, p1)
  assert.equal(p2, p1)
  assert.equal(p2.states[0], p1.states[0])
  assert.equal(p2.comments![0], p1.comments![0])

  // Now mutate prChange.summary and previewComponents
  findStateMap(doc, 's1')!.set('prChange', { summary: 'Different summary' })
  getComments(doc).get(0).set('previewComponents', ['Button', 'Modal'])

  const p3 = yDocToProject(doc, p2)
  assert.notEqual(p3, p2)
  assert.notEqual(p3.states[0], p2.states[0])
  assert.equal(p3.states[1], p2.states[1])
  assert.notEqual(p3.comments![0], p2.comments![0])
})

test('yDocToProject memoizes legacy snapshot inlineData cloning via WeakMap', () => {
  const doc = createSampleDoc()
  const origStringify = JSON.stringify
  let stringifyCalls = 0
  JSON.stringify = ((...args: unknown[]) => {
    stringifyCalls++
    return (origStringify as (...a: unknown[]) => string)(...args)
  }) as typeof JSON.stringify

  try {
    const p1 = yDocToProject(doc)
    assert.equal(stringifyCalls, 1)
    const snap1Data = p1.snapshots![0].data
    assert.ok(snap1Data)

    // Subsequent projections (with or without prev) should not re-clone inlineData
    const p2 = yDocToProject(doc, p1)
    const p3 = yDocToProject(doc)
    assert.equal(stringifyCalls, 1)
    assert.equal(p2.snapshots![0].data, snap1Data)
    assert.equal(p3.snapshots![0].data, snap1Data)
  } finally {
    JSON.stringify = origStringify
  }
})
