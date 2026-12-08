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
// `convex/yjsSchema.ts` so the server-side `projects:seedYjsFromBodyIfEmpty`
// mutation (called by the daemon for CLI-created projects, per
// plans/what-s-the-best-way-cryptic-cupcake.md Stage 4) can run them
// without the daemon having to round-trip to the browser for the seed.
// Frontend imports from the convex-side module here so callers across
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
  transitionMapFromPlain,
  snapshotMapFromPlain,
  stickyNoteMapFromPlain,
  commentMapFromPlain,
  seedYDocFromProject,
} from '../../convex/yjsSchema'

// Re-imported locally so the frontend-only helpers below (`yDocToProject`,
// the various `find*Index` walkers) can use them.
import {
  getMeta,
  getStates,
  getTransitions,
  getSnapshots,
  getComments,
  getStickyNotes,
} from '../../convex/yjsSchema'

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

export function yDocToProject(ydoc: Y.Doc): Project {
  const meta = getMeta(ydoc)
  const states: State[] = getStates(ydoc).map((m) => ({
    id: (m.get('id') as string) ?? '',
    name: (m.get('name') as string) ?? '',
    nodes: [],
    code: (m.get('code') as Y.Text | undefined)?.toString() ?? '',
    width: m.get('width') as State['width'],
    height: m.get('height') as State['height'],
    x: m.get('x') as number | undefined,
    y: m.get('y') as number | undefined,
    order: m.get('order') as number | undefined,
    prChange: m.get('prChange') as State['prChange'],
  }))
  const transitions: Transition[] = getTransitions(ydoc).map((m) => ({
    id: m.get('id') as string,
    fromStateId: m.get('fromStateId') as string,
    toStateId: m.get('toStateId') as string,
    label: m.get('label') as string,
    fromElementPid: m.get('fromElementPid') as string | undefined,
  }))
  const snapshots: Snapshot[] = getSnapshots(ydoc).map((m) => {
    // Externalized snapshots carry only metadata + a hash; the body is fetched
    // from Convex at restore time. Legacy snapshots still have inline `data`.
    const inlineData = m.get('data')
    return {
      id: m.get('id') as string,
      version: m.get('version') as number,
      timestamp: m.get('timestamp') as number,
      name: m.get('name') as string | undefined,
      description: m.get('description') as string | undefined,
      source: (m.get('source') as Snapshot['source']) ?? undefined,
      agentPhase: (m.get('agentPhase') as Snapshot['agentPhase']) ?? undefined,
      dataHash: (m.get('dataHash') as string | undefined) ?? undefined,
      data:
        inlineData !== undefined
          ? (JSON.parse(JSON.stringify(inlineData)) as Snapshot['data'])
          : undefined,
    }
  })
  const comments: Comment[] = getComments(ydoc).map((m) => ({
    id: m.get('id') as string,
    text: m.get('text') as string,
    author: m.get('author') as string,
    createdBy: m.get('createdBy') as string | undefined,
    timestamp: m.get('timestamp') as number,
    targetType: m.get('targetType') as Comment['targetType'],
    stateId: m.get('stateId') as string | undefined,
    targetId: m.get('targetId') as string | undefined,
    resolved: m.get('resolved') as boolean,
    snapshotId: (m.get('snapshotId') as string | null | undefined) ?? null,
    parentId: m.get('parentId') as string | undefined,
    previewComponents: m.get('previewComponents') as string[] | undefined,
  }))
  const stickyNotes: StickyNote[] = getStickyNotes(ydoc).map((m) => ({
    id: m.get('id') as string,
    x: m.get('x') as number,
    y: m.get('y') as number,
    width: m.get('width') as number,
    height: m.get('height') as number,
    text: (m.get('text') as string) ?? '',
    color: (m.get('color') as string) ?? 'yellow',
    author: m.get('author') as string | undefined,
    showSignature: m.get('showSignature') as boolean | undefined,
  }))
  return {
    id: (meta.get('id') as string) ?? '',
    slug: (meta.get('slug') as string) ?? '',
    name: (meta.get('name') as string) ?? '',
    goal: (meta.get('goal') as string) ?? '',
    // Read from `description`, falling back to the legacy `constraints` key
    // for live docs created before the rename. Once every project has had a
    // write since the rename, the fallback is dead weight and can go.
    description:
      (meta.get('description') as string | undefined) ??
      (meta.get('constraints') as string | undefined) ??
      '',
    designSystemId: (meta.get('designSystemId') as string) ?? '',
    version: (meta.get('version') as number) ?? 1,
    frameBackground: meta.get('frameBackground') as string | undefined,
    frameBorderColor: meta.get('frameBorderColor') as string | undefined,
    groupComponent: meta.get('groupComponent') as string | undefined,
    flexGroupComponent: meta.get('flexGroupComponent') as string | undefined,
    textComponent: meta.get('textComponent') as string | undefined,
    framework: (meta.get('framework') as 'react' | 'vue' | undefined) ?? 'react',
    states: dedupeById(states),
    transitions: dedupeById(transitions),
    snapshots,
    comments,
    stickyNotes: dedupeById(stickyNotes),
  }
}

export function findStateMap(
  ydoc: Y.Doc,
  stateId: string,
): Y.Map<unknown> | null {
  const states = getStates(ydoc)
  for (let i = 0; i < states.length; i++) {
    const m = states.get(i)
    if (m.get('id') === stateId) return m
  }
  return null
}

export function findStateIndex(ydoc: Y.Doc, stateId: string): number {
  const states = getStates(ydoc)
  for (let i = 0; i < states.length; i++) {
    if (states.get(i).get('id') === stateId) return i
  }
  return -1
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
