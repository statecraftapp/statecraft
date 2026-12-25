import * as Y from 'yjs'
import type {
  Comment,
  Project,
  Snapshot,
  State,
  StickyNote,
  Transition,
} from '../types'

// The y.doc schema accessors + the initial-seed encoder live in
// `backend/yjsSchema.ts` so the server-side `projects:seedYjsFromBodyIfEmpty`
// mutation (called by the daemon for CLI-created projects, per
// plans/what-s-the-best-way-cryptic-cupcake.md Stage 4) can run them
// without the daemon having to round-trip to the browser for the seed.
// Frontend imports from the backend-side module here so callers across
// `src/` don't change.

// Origin symbols for the editor ↔ canvas Y.Doc bridge. These are
// frontend-only and the server never sees them. They are markers on the local
// `doc.on('update', (_, origin) => …)` event so each side knows whether
// to echo a freshly-applied update back through the port (echo = loop).
// `ORIGIN_FROM_CANVAS` is set on the parent when applying bytes that
// arrived from the canvas iframe; `ORIGIN_FROM_PARENT` is its mirror on
// the canvas side. See plan / `useProjectYDoc.ts` for the full table.
export const ORIGIN_FROM_CANVAS = Symbol('statecraft:origin-from-canvas')
export const ORIGIN_FROM_PARENT = Symbol('statecraft:origin-from-parent')
export {
  ORIGIN_LOCAL,
  ORIGIN_REMOTE,
  ORIGIN_SEED,
  getMeta,
  getStates,
  getTransitions,
  getSnapshots,
  getComments,
  getStickyNotes,
  getCanvasElements,
  stateMapFromPlain,
  findFrame as findStateMap,
  frameOrder,
  orderedFrames,
  restoreFrame,
  setFrameOrder,
  trashFrame,
  trashedFrames,
  visibleTransitions,
  transitionMapFromPlain,
  snapshotMapFromPlain,
  stickyNoteMapFromPlain,
  commentMapFromPlain,
  seedYDocFromProject,
} from '../../backend/yjsSchema'

// Re-imported locally so the frontend-only helpers below (`yDocToProject`,
// the various `find*Index` walkers) can use them.
import {
  getMeta,
  orderedFrames,
  getTransitions,
  getSnapshots,
  getComments,
  getStickyNotes,
  visibleTransitions,
} from '../../backend/yjsSchema'

export function findStickyNoteIndex(ydoc: Y.Doc, noteId: string): number {
  const notes = getStickyNotes(ydoc)
  for (let i = 0; i < notes.length; i++) {
    if (notes.get(i).get('id') === noteId) return i
  }
  return -1
}

/**
 * Keep the first entry per id, drop the rest.
 *
 * Every id-keyed write in this module finds its target with a first-match scan
 * (`findStateIndex`, `findStateMap`, `findTransitionIndex`, …), so a document
 * holding the same id twice is not ambiguous about where edits go — they all
 * go to the first copy. What the duplicate does instead is render: `Canvas.tsx`
 * maps `states` to one frame each, so a doubled id mounts two frames at the
 * same position, and every per-state registry downstream (frame ref, drag
 * registry, srcdoc ledger, React runtime handle) is keyed by id, so only one of
 * the pair is reachable. The other sits on top, frozen on whatever it rendered
 * at boot, and the project looks like it has stopped accepting edits.
 *
 * Deduping here keeps the copy the writes already address, which is why this is
 * lossless rather than a coin flip. It is a tolerance guard, not a repair: the
 * duplicates stay in the document until they are removed from it.
 */
function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const item of items) {
    if (item.id && seen.has(item.id)) continue
    if (item.id) seen.add(item.id)
    out.push(item)
  }
  return out
}

const legacySnapshotDataCache = new WeakMap<
  Y.Map<unknown>,
  { raw: unknown; cloned: Snapshot['data'] }
>()

function readSnapshotInlineData(m: Y.Map<unknown>): Snapshot['data'] {
  const inlineData = m.get('data')
  if (inlineData === undefined) return undefined
  const cached = legacySnapshotDataCache.get(m)
  if (cached && cached.raw === inlineData) {
    return cached.cloned
  }
  const cloned = JSON.parse(JSON.stringify(inlineData)) as Snapshot['data']
  legacySnapshotDataCache.set(m, { raw: inlineData, cloned })
  return cloned
}

function shallowStringArrayEqual(a: string[] | undefined, b: string[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function prChangeEqual(a: State['prChange'], b: State['prChange']): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.summary === b.summary
}

function indexById<T extends { id: string }>(items: T[] | undefined): Map<string, T> | null {
  if (!items || items.length === 0) return null
  const map = new Map<string, T>()
  for (const item of items) {
    if (item.id && !map.has(item.id)) map.set(item.id, item)
  }
  return map
}

function findPrevItem<T extends { id: string }>(
  prevList: T[] | undefined,
  prevById: Map<string, T> | null,
  id: string,
  index: number,
): T | undefined {
  if (id && prevById) return prevById.get(id)
  return prevList?.[index]
}

function reconcileArray<T>(next: T[], prev: T[] | undefined): T[] {
  if (prev && prev.length === next.length) {
    let same = true
    for (let i = 0; i < next.length; i++) {
      if (prev[i] !== next[i]) {
        same = false
        break
      }
    }
    if (same) return prev
  }
  return next
}

export function yDocToProject(ydoc: Y.Doc, prev?: Project): Project {
  const meta = getMeta(ydoc)

  const prevStates = prev?.states
  const prevStatesById = indexById(prevStates)
  const rawStates: State[] = orderedFrames(ydoc).map((m, index) => {
    const id = (m.get('id') as string) ?? ''
    const name = (m.get('name') as string) ?? ''
    const code = (m.get('code') as Y.Text | undefined)?.toString() ?? ''
    const width = m.get('width') as State['width']
    const height = m.get('height') as State['height']
    const x = m.get('x') as number | undefined
    const y = m.get('y') as number | undefined
    const order = m.get('order') as number | undefined
    const prChange = m.get('prChange') as State['prChange']

    const prevItem = findPrevItem(prevStates, prevStatesById, id, index)
    if (
      prevItem &&
      prevItem.id === id &&
      prevItem.name === name &&
      prevItem.nodes.length === 0 &&
      prevItem.code === code &&
      prevItem.width === width &&
      prevItem.height === height &&
      prevItem.x === x &&
      prevItem.y === y &&
      prevItem.order === order &&
      prChangeEqual(prevItem.prChange, prChange)
    ) {
      return prevItem
    }
    return {
      id,
      name,
      nodes: [],
      code,
      width,
      height,
      x,
      y,
      order,
      prChange,
    }
  })
  const states = reconcileArray(dedupeById(rawStates), prevStates)

  const prevTransitions = prev?.transitions
  const prevTransitionsById = indexById(prevTransitions)
  const rawTransitions: Transition[] = visibleTransitions(ydoc).map((m, index) => {
    const id = m.get('id') as string
    const fromStateId = m.get('fromStateId') as string
    const toStateId = m.get('toStateId') as string
    const label = m.get('label') as string
    const fromElementPid = m.get('fromElementPid') as string | undefined

    const prevItem = findPrevItem(prevTransitions, prevTransitionsById, id, index)
    if (
      prevItem &&
      prevItem.id === id &&
      prevItem.fromStateId === fromStateId &&
      prevItem.toStateId === toStateId &&
      prevItem.label === label &&
      prevItem.fromElementPid === fromElementPid
    ) {
      return prevItem
    }
    return {
      id,
      fromStateId,
      toStateId,
      label,
      fromElementPid,
    }
  })
  const transitions = reconcileArray(dedupeById(rawTransitions), prevTransitions)

  const prevSnapshots = prev?.snapshots
  const prevSnapshotsById = indexById(prevSnapshots)
  const rawSnapshots: Snapshot[] = getSnapshots(ydoc).map((m, index) => {
    // Externalized snapshots carry only metadata + a hash; the body is fetched
    // from Backend at restore time. Legacy snapshots still have inline `data`.
    const id = m.get('id') as string
    const version = m.get('version') as number
    const timestamp = m.get('timestamp') as number
    const name = m.get('name') as string | undefined
    const description = m.get('description') as string | undefined
    const source = (m.get('source') as Snapshot['source']) ?? undefined
    const agentPhase = (m.get('agentPhase') as Snapshot['agentPhase']) ?? undefined
    const dataHash = (m.get('dataHash') as string | undefined) ?? undefined
    const data = readSnapshotInlineData(m)

    const prevItem = findPrevItem(prevSnapshots, prevSnapshotsById, id, index)
    if (
      prevItem &&
      prevItem.id === id &&
      prevItem.version === version &&
      prevItem.timestamp === timestamp &&
      prevItem.name === name &&
      prevItem.description === description &&
      prevItem.source === source &&
      prevItem.agentPhase === agentPhase &&
      prevItem.dataHash === dataHash &&
      prevItem.data === data
    ) {
      return prevItem
    }
    return {
      id,
      version,
      timestamp,
      name,
      description,
      source,
      agentPhase,
      dataHash,
      data,
    }
  })
  const snapshots = reconcileArray(rawSnapshots, prevSnapshots)

  const prevComments = prev?.comments
  const prevCommentsById = indexById(prevComments)
  const rawComments: Comment[] = getComments(ydoc).map((m, index) => {
    const id = m.get('id') as string
    const text = m.get('text') as string
    const author = m.get('author') as string
    const createdBy = m.get('createdBy') as string | undefined
    const timestamp = m.get('timestamp') as number
    const targetType = m.get('targetType') as Comment['targetType']
    const stateId = m.get('stateId') as string | undefined
    const targetId = m.get('targetId') as string | undefined
    const resolved = m.get('resolved') as boolean
    const snapshotId = (m.get('snapshotId') as string | null | undefined) ?? null
    const parentId = m.get('parentId') as string | undefined
    const previewComponents = m.get('previewComponents') as string[] | undefined
    const imported = m.get('imported') as boolean | undefined

    const prevItem = findPrevItem(prevComments, prevCommentsById, id, index)
    if (
      prevItem &&
      prevItem.id === id &&
      prevItem.text === text &&
      prevItem.author === author &&
      prevItem.createdBy === createdBy &&
      prevItem.timestamp === timestamp &&
      prevItem.targetType === targetType &&
      prevItem.stateId === stateId &&
      prevItem.targetId === targetId &&
      prevItem.resolved === resolved &&
      prevItem.snapshotId === snapshotId &&
      prevItem.parentId === parentId &&
      shallowStringArrayEqual(prevItem.previewComponents, previewComponents) &&
      prevItem.imported === imported
    ) {
      return prevItem
    }
    return {
      id,
      text,
      author,
      createdBy,
      timestamp,
      targetType,
      stateId,
      targetId,
      resolved,
      snapshotId,
      parentId,
      previewComponents,
      imported,
    }
  })
  const comments = reconcileArray(rawComments, prevComments)

  const prevStickyNotes = prev?.stickyNotes
  const prevStickyNotesById = indexById(prevStickyNotes)
  const rawStickyNotes: StickyNote[] = getStickyNotes(ydoc).map((m, index) => {
    const id = m.get('id') as string
    const x = m.get('x') as number
    const y = m.get('y') as number
    const width = m.get('width') as number
    const height = m.get('height') as number
    const text = (m.get('text') as string) ?? ''
    const color = (m.get('color') as string) ?? 'yellow'
    const author = m.get('author') as string | undefined
    const showSignature = m.get('showSignature') as boolean | undefined

    const prevItem = findPrevItem(prevStickyNotes, prevStickyNotesById, id, index)
    if (
      prevItem &&
      prevItem.id === id &&
      prevItem.x === x &&
      prevItem.y === y &&
      prevItem.width === width &&
      prevItem.height === height &&
      prevItem.text === text &&
      prevItem.color === color &&
      prevItem.author === author &&
      prevItem.showSignature === showSignature
    ) {
      return prevItem
    }
    return {
      id,
      x,
      y,
      width,
      height,
      text,
      color,
      author,
      showSignature,
    }
  })
  const stickyNotes = reconcileArray(dedupeById(rawStickyNotes), prevStickyNotes)

  const id = (meta.get('id') as string) ?? ''
  const slug = (meta.get('slug') as string) ?? ''
  const name = (meta.get('name') as string) ?? ''
  const goal = (meta.get('goal') as string) ?? ''
  // Read from `description`, falling back to the legacy `constraints` key
  // for live docs created before the rename. Once every project has had a
  // write since the rename, the fallback is dead weight and can go.
  const description =
    (meta.get('description') as string | undefined) ??
    (meta.get('constraints') as string | undefined) ??
    ''
  const designSystemId = (meta.get('designSystemId') as string) ?? ''
  const version = (meta.get('version') as number) ?? 1
  const frameBackground = meta.get('frameBackground') as string | undefined
  const frameBorderColor = meta.get('frameBorderColor') as string | undefined
  const groupComponent = meta.get('groupComponent') as string | undefined
  const flexGroupComponent = meta.get('flexGroupComponent') as string | undefined
  const textComponent = meta.get('textComponent') as string | undefined
  const framework = (meta.get('framework') as 'react' | 'vue' | undefined) ?? 'react'

  if (
    prev &&
    prev.id === id &&
    prev.slug === slug &&
    prev.name === name &&
    prev.goal === goal &&
    prev.description === description &&
    prev.designSystemId === designSystemId &&
    prev.version === version &&
    prev.frameBackground === frameBackground &&
    prev.frameBorderColor === frameBorderColor &&
    prev.groupComponent === groupComponent &&
    prev.flexGroupComponent === flexGroupComponent &&
    prev.textComponent === textComponent &&
    prev.framework === framework &&
    prev.states === states &&
    prev.transitions === transitions &&
    prev.snapshots === snapshots &&
    prev.comments === comments &&
    prev.stickyNotes === stickyNotes
  ) {
    return prev
  }

  return {
    id,
    slug,
    name,
    goal,
    description,
    designSystemId,
    version,
    frameBackground,
    frameBorderColor,
    groupComponent,
    flexGroupComponent,
    textComponent,
    framework,
    states,
    transitions,
    snapshots,
    comments,
    stickyNotes,
  }
}

export function findTransitionIndex(ydoc: Y.Doc, transitionId: string): number {
  const transitions = getTransitions(ydoc)
  for (let i = 0; i < transitions.length; i++) {
    if (transitions.get(i).get('id') === transitionId) return i
  }
  return -1
}

export function findSnapshotIndex(ydoc: Y.Doc, snapshotId: string): number {
  const snapshots = getSnapshots(ydoc)
  for (let i = 0; i < snapshots.length; i++) {
    if (snapshots.get(i).get('id') === snapshotId) return i
  }
  return -1
}

export function findCommentIndex(ydoc: Y.Doc, commentId: string): number {
  const comments = getComments(ydoc)
  for (let i = 0; i < comments.length; i++) {
    if (comments.get(i).get('id') === commentId) return i
  }
  return -1
}
