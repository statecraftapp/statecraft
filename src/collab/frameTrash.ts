import * as Y from 'yjs'
import type { State, Transition } from '../types'
import { applyTextDiff } from './diffApply'
import {
  ORIGIN_FROM_CANVAS,
  ORIGIN_LOCAL,
  getStates,
  getTransitions,
  orderedFrames,
  restoreFrame,
  setFrameOrder,
  stateMapFromPlain,
  transitionMapFromPlain,
  trashFrame,
  trashedFrames,
  visibleTransitions,
} from './yjsSchema'

/** Adds a frame that is still in Trash. Undo does not track it. */
export const ORIGIN_ADD_FRAME = 'add-frame'
/** The same change, made on the canvas. */
export const ORIGIN_ADD_FRAME_FROM_CANVAS = Symbol('statecraft:add-frame-from-canvas')
const ORIGIN_DELETED_BY = 'deleted-by'

/**
 * Add frames in 2 changes: add them to Trash, then take them out. Undo reverses
 * only the second, so it moves them to Trash with any work done in them since.
 * `alongside` joins the second change.
 */
export function addFramesTo(doc: Y.Doc, states: State[], alongside?: () => void): void {
  const frames = states.map(stateMapFromPlain)
  doc.transact(() => {
    for (const frame of frames) {
      trashFrame(frame, { at: Date.now() })
      getStates(doc).push([frame])
    }
  }, ORIGIN_ADD_FRAME)
  doc.transact(() => {
    alongside?.()
    for (const frame of frames) restoreFrame(frame)
  }, ORIGIN_LOCAL)
}

/** An ID that no frame has, live or in Trash. */
export function freeFrameId(doc: Y.Doc, wanted: string): string {
  // includes-trash: a restore must not bring back a second frame with this ID.
  const taken = new Set(getStates(doc).map((m) => m.get('id')))
  let id = wanted
  for (let n = 2; taken.has(id); n++) id = `${wanted}-${n}`
  return id
}

export interface TrashedFrame {
  id: string
  name: string
  deletedAt: number
  deletedBy?: string
  /**
   * For each transition that joins this frame to another one in Trash, the ID
   * of the other frame. It returns when both are restored.
   */
  joins: string[]
}

/** The last deleted first. */
export function listTrash(doc: Y.Doc): TrashedFrame[] {
  const frames = trashedFrames(doc)
  if (frames.length === 0) return []
  const ids = new Set(frames.map((m) => String(m.get('id'))))
  const ends = getTransitions(doc).map((t) => [String(t.get('fromStateId')), String(t.get('toStateId'))])
  return frames.map((m) => {
    const id = String(m.get('id'))
    return {
      id,
      name: String(m.get('name') ?? ''),
      deletedAt: Number(m.get('deletedAt')),
      deletedBy: m.get('deletedBy') as string | undefined,
      joins: ends
        .filter(([from, to]) => from !== to && (from === id || to === id))
        .map(([from, to]) => (from === id ? to : from))
        .filter((other) => ids.has(other)),
    }
  })
}

/**
 * Make these the project's frames and transitions, as when a saved version is
 * restored. A frame with a known ID is updated. The others go to Trash.
 */
export function replaceFrames(doc: Y.Doc, states: State[], transitions: Transition[]): void {
  // includes-trash: the version may hold a frame that is in Trash now.
  const list = getStates(doc)
  const wanted = new Map(states.map((s) => [s.id, s]))
  for (const frame of orderedFrames(doc)) {
    if (!wanted.has(frame.get('id') as string)) trashFrame(frame, { at: Date.now() })
  }
  for (const state of wanted.values()) {
    const frame = list.toArray().find((m) => m.get('id') === state.id)
    if (!frame) {
      list.push([stateMapFromPlain(state)])
      continue
    }
    restoreFrame(frame)
    const code = frame.get('code')
    if (code instanceof Y.Text) applyTextDiff(code, state.code ?? '')
    else frame.set('code', new Y.Text(state.code ?? ''))
    for (const field of ['name', 'width', 'height', 'x', 'y', 'order', 'prChange'] as const) {
      if (state[field] === undefined) frame.delete(field)
      else if (frame.get(field) !== state[field]) frame.set(field, state[field])
    }
  }
  setFrameOrder(doc, [...wanted.keys()])

  // Transitions that join a frame in Trash stay, and return with it.
  const replaced = new Set([
    ...visibleTransitions(doc).map((t) => t.get('id')),
    ...transitions.map((t) => t.id),
  ])
  const all = getTransitions(doc)
  for (let i = all.length - 1; i >= 0; i--) {
    if (replaced.has(all.get(i).get('id'))) all.delete(i, 1)
  }
  for (const t of transitions) all.push([transitionMapFromPlain(t)])
}

/**
 * Records who deleted each frame, and calls `onDeleted` with the frames this
 * person deleted here. Returns a function that stops it.
 */
export function watchFrameDeletes(
  doc: Y.Doc,
  userId: string | undefined,
  onDeleted: (frameIds: string[]) => void,
): () => void {
  // includes-trash: looks for frames that go to Trash.
  const states = getStates(doc)
  const onChange = (events: Y.YEvent<Y.AbstractType<unknown>>[], tx: Y.Transaction) => {
    const edited = tx.origin === ORIGIN_LOCAL || tx.origin === ORIGIN_FROM_CANVAS
    if (!edited && !(tx.origin instanceof Y.UndoManager)) return
    const deleted = events
      .filter((e) => e.target instanceof Y.Map && e.target.parent === states && e.keys.has('deletedAt'))
      .map((e) => e.target as Y.Map<unknown>)
      .filter((frame) => frame.get('deletedAt') !== undefined)
    if (deleted.length === 0) return
    if (userId) {
      doc.transact(() => {
        for (const frame of deleted) frame.set('deletedBy', userId)
      }, ORIGIN_DELETED_BY)
    }
    if (edited) onDeleted(deleted.map((frame) => String(frame.get('id'))))
  }
  states.observeDeep(onChange)
  return () => states.unobserveDeep(onChange)
}
