// Y.Doc schema and initial seed encoder, shared by backend mutations and
// re-exported from `src/collab/yjsSchema.ts`. Lives under `backend/` because
// the backend tsconfig cannot import from `src/`; types below are declared
// locally as structural mirrors of `src/types/index.ts`.

import * as Y from 'yjs';

/**
 * Y.Doc shape:
 *   meta: Y.Map<id, slug, name, goal, description, designSystemId, version,
 *               frameBackground?, frameBorderColor?>
 *   (Legacy docs may still carry a `constraints` key in meta; frontend reads it as a fallback.)
 *   states: Y.Array<Y.Map<id, name, width?, height?, x?, y?, code: Y.Text,
 *           codeChangedAt?, codeChangedBy?, codeSource?, listPosition?,
 *           deletedAt?, deletedBy?, deletedBatch?>>
 *   transitions: Y.Array<Y.Map<id, fromStateId, toStateId, label>>
 *   snapshots: Y.Array<Y.Map<...>>  (immutable; data stored as plain JSON)
 *   comments: Y.Array<Y.Map<...>>
 *   stickyNotes: Y.Array<Y.Map<id, x, y, width, height, text, color, author?, showSignature?>>
 */

export const ORIGIN_LOCAL = 'local';
export const ORIGIN_REMOTE = 'remote';
export const ORIGIN_SEED = 'seed';

export interface State {
  id: string;
  name: string;
  nodes: unknown[]; // UINode[] in src/types; encoder doesn't read it
  code?: string;
  width?: number | 'auto';
  height?: number;
  x?: number;
  y?: number;
  // Z-stacking order for overlapping frames (higher = on top, default 0).
  order?: number;
  // Set by the PR-review render agent when this frame corresponds to a changed file.
  prChange?: { summary: string };
}

export interface Transition {
  id: string;
  fromStateId: string;
  toStateId: string;
  label: string;
  fromElementPid?: string;
}

export interface Snapshot {
  id: string;
  version: number;
  timestamp: number;
  name?: string;
  description?: string;
  source?: 'manual' | 'agent';
  agentPhase?: 'before' | 'after';
  // Content hash for dedupe/migration; absent on legacy snapshots.
  dataHash?: string;
  // Snapshot bodies are stored in `backend/projectSnapshots.ts`; only legacy snapshots keep this inline.
  data?: unknown;
}

export interface Comment {
  id: string;
  text: string;
  author: string;
  createdBy?: string;
  timestamp: number;
  targetType: 'project' | 'state' | 'element';
  stateId?: string;
  targetId?: string;
  resolved: boolean;
  snapshotId: string | null;
  parentId?: string;
  /** Component edits in view when written while previewing them. */
  previewComponents?: string[];
  /** From an imported project folder. */
  imported?: boolean;
}

export interface StickyNote {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  text: string;
  color: string;
  author?: string;
  showSignature?: boolean;
}

export interface Project {
  id: string;
  slug: string;
  name: string;
  goal: string;
  description: string;
  designSystemId: string;
  shareSlug?: string;
  states: State[];
  transitions: Transition[];
  version: number;
  snapshots?: Snapshot[];
  comments?: Comment[];
  stickyNotes?: StickyNote[];
  frameBackground?: string;
  frameBorderColor?: string;
  framework?: 'react' | 'vue';
}

export function getMeta(ydoc: Y.Doc): Y.Map<unknown> {
  return ydoc.getMap('meta');
}
/**
 * All frames including trashed ones. Use `orderedFrames` or `findFrame` for live
 * frames; `scripts/check-live-frame-guard.ts` requires an `includes-trash` reason
 * comment on direct calls.
 */
export function getStates(ydoc: Y.Doc): Y.Array<Y.Map<unknown>> {
  return ydoc.getArray('states');
}
export function getTransitions(ydoc: Y.Doc): Y.Array<Y.Map<unknown>> {
  return ydoc.getArray('transitions');
}
export function getSnapshots(ydoc: Y.Doc): Y.Array<Y.Map<unknown>> {
  return ydoc.getArray('snapshots');
}
export function getComments(ydoc: Y.Doc): Y.Array<Y.Map<unknown>> {
  return ydoc.getArray('comments');
}
export function getStickyNotes(ydoc: Y.Doc): Y.Array<Y.Map<unknown>> {
  return ydoc.getArray('stickyNotes');
}
// Legacy accessor kept only for migrating pre-unification canvasElements into `states`.
export function getCanvasElements(ydoc: Y.Doc): Y.Array<Y.Map<unknown>> {
  return ydoc.getArray('canvasElements');
}

export type CodeSource = 'app' | 'file' | 'agent';

/** Record who changed a frame's code, when and where. The newest change wins. */
export function stampCode(
  frame: Y.Map<unknown>,
  by: { at: number; userId?: string; source: CodeSource },
): void {
  frame.set('codeChangedAt', by.at);
  if (by.userId !== undefined) frame.set('codeChangedBy', by.userId);
  else frame.delete('codeChangedBy');
  frame.set('codeSource', by.source);
}

/**
 * A deleted frame stays in the document with `deletedAt`, so a restore brings
 * back the same frame, with any edit that arrived since.
 */
export function inTrash(frame: Y.Map<unknown>): boolean {
  return frame.get('deletedAt') !== undefined;
}

/** `batchId` is the set it was deleted in, when its file was deleted on disk. */
export function trashFrame(
  frame: Y.Map<unknown>,
  by: { at: number; userId?: string; batchId?: string },
): void {
  frame.set('deletedAt', by.at);
  if (by.userId !== undefined) frame.set('deletedBy', by.userId);
  else frame.delete('deletedBy');
  if (by.batchId !== undefined) frame.set('deletedBatch', by.batchId);
  else frame.delete('deletedBatch');
}

/**
 * Take a frame out of Trash. A restore by a person counts as a change to the
 * frame's code at that moment, so pass `changed` for one. A file saved under
 * the frame's name while it was in Trash is then older than the frame, and
 * goes to Frame history.
 */
export function restoreFrame(frame: Y.Map<unknown>, changed?: { at: number; userId?: string }): void {
  frame.delete('deletedAt');
  frame.delete('deletedBy');
  frame.delete('deletedBatch');
  if (changed) stampCode(frame, { ...changed, source: 'app' });
}

/** Skip malformed non-Map entries so they don't break saves. */
const maps = (list: Y.Array<Y.Map<unknown>>) => list.toArray().filter((m) => m instanceof Y.Map);

/**
 * Live frames in display order. Reordering updates `listPosition` in place
 * without moving the array entry, preserving concurrent edits.
 */
export function orderedFrames(ydoc: Y.Doc): Y.Map<unknown>[] {
  // includes-trash: the place in the array counts every frame.
  return maps(getStates(ydoc))
    .map((frame, at) => ({ frame, at, position: (frame.get('listPosition') as number) ?? at }))
    .filter(({ frame }) => !inTrash(frame))
    .sort((a, b) => a.position - b.position || a.at - b.at)
    .map(({ frame }) => frame);
}

/** Frames in Trash, the last deleted first. */
export function trashedFrames(ydoc: Y.Doc): Y.Map<unknown>[] {
  // includes-trash: these are the frames in Trash.
  return maps(getStates(ydoc))
    .filter(inTrash)
    .sort((a, b) => Number(b.get('deletedAt')) - Number(a.get('deletedAt')));
}

/** The live frame with this ID. */
export function findFrame(ydoc: Y.Doc, id: string): Y.Map<unknown> | null {
  // includes-trash: filtered here.
  return maps(getStates(ydoc)).find((m) => m.get('id') === id && !inTrash(m)) ?? null;
}

/** Transitions, without those that join a frame in Trash. They return with it. */
export function visibleTransitions(ydoc: Y.Doc): Y.Map<unknown>[] {
  const hidden = new Set(trashedFrames(ydoc).map((m) => m.get('id')));
  return maps(getTransitions(ydoc))
    .filter((t) => !hidden.has(t.get('fromStateId')) && !hidden.has(t.get('toStateId')));
}

export function frameOrder(ydoc: Y.Doc): string[] {
  return orderedFrames(ydoc).map((m) => String(m.get('id')));
}

/** `ids` must name every live frame. */
export function setFrameOrder(ydoc: Y.Doc, ids: string[]): void {
  for (const frame of orderedFrames(ydoc)) {
    const at = ids.indexOf(String(frame.get('id')));
    if (at >= 0 && frame.get('listPosition') !== at) frame.set('listPosition', at);
  }
}

export function stateMapFromPlain(state: State): Y.Map<unknown> {
  const map = new Y.Map<unknown>();
  map.set('id', state.id);
  map.set('name', state.name);
  if (state.width !== undefined) map.set('width', state.width);
  if (state.height !== undefined) map.set('height', state.height);
  if (state.x !== undefined) map.set('x', state.x);
  if (state.y !== undefined) map.set('y', state.y);
  if (state.order !== undefined) map.set('order', state.order);
  if (state.prChange !== undefined) map.set('prChange', state.prChange);
  const code = new Y.Text(state.code ?? '');
  map.set('code', code);
  return map;
}

export function transitionMapFromPlain(t: Transition): Y.Map<unknown> {
  const map = new Y.Map<unknown>();
  map.set('id', t.id);
  map.set('fromStateId', t.fromStateId);
  map.set('toStateId', t.toStateId);
  map.set('label', t.label);
  if (t.fromElementPid !== undefined) map.set('fromElementPid', t.fromElementPid);
  return map;
}

export function snapshotMapFromPlain(s: Snapshot): Y.Map<unknown> {
  const map = new Y.Map<unknown>();
  map.set('id', s.id);
  map.set('version', s.version);
  map.set('timestamp', s.timestamp);
  if (s.name !== undefined) map.set('name', s.name);
  if (s.description !== undefined) map.set('description', s.description);
  if (s.source !== undefined) map.set('source', s.source);
  if (s.agentPhase !== undefined) map.set('agentPhase', s.agentPhase);
  if (s.dataHash !== undefined) map.set('dataHash', s.dataHash);
  // Only write `data` inline for legacy seeds/migration; new snapshots externalize the body.
  if (s.data !== undefined) map.set('data', JSON.parse(JSON.stringify(s.data)));
  return map;
}

export function stickyNoteMapFromPlain(n: StickyNote): Y.Map<unknown> {
  const map = new Y.Map<unknown>();
  map.set('id', n.id);
  map.set('x', n.x);
  map.set('y', n.y);
  map.set('width', n.width);
  map.set('height', n.height);
  map.set('text', n.text);
  map.set('color', n.color);
  if (n.author !== undefined) map.set('author', n.author);
  if (n.showSignature !== undefined) map.set('showSignature', n.showSignature);
  return map;
}

export function commentMapFromPlain(c: Comment): Y.Map<unknown> {
  const map = new Y.Map<unknown>();
  map.set('id', c.id);
  map.set('text', c.text);
  map.set('author', c.author);
  if (c.createdBy !== undefined) map.set('createdBy', c.createdBy);
  map.set('timestamp', c.timestamp);
  map.set('targetType', c.targetType);
  if (c.stateId !== undefined) map.set('stateId', c.stateId);
  if (c.targetId !== undefined) map.set('targetId', c.targetId);
  map.set('resolved', c.resolved);
  map.set('snapshotId', c.snapshotId);
  if (c.parentId !== undefined) map.set('parentId', c.parentId);
  // Plain array rather than Y.Array: written once and never edited.
  if (c.previewComponents !== undefined) map.set('previewComponents', c.previewComponents);
  if (c.imported !== undefined) map.set('imported', c.imported);
  return map;
}

/**
 * Populate an empty Y.Doc from a Project object (initial seed from projects.body).
 */
export function seedYDocFromProject(ydoc: Y.Doc, project: Project): void {
  ydoc.transact(() => {
    const meta = getMeta(ydoc);
    meta.set('id', project.id);
    meta.set('slug', project.slug);
    meta.set('name', project.name);
    meta.set('goal', project.goal ?? '');
    meta.set('description', project.description ?? '');
    meta.set('designSystemId', project.designSystemId);
    meta.set('version', project.version ?? 1);
    // Stored in meta so yDocToProject doesn't need a separate query.
    meta.set('framework', project.framework ?? 'react');
    if (project.frameBackground !== undefined) meta.set('frameBackground', project.frameBackground);
    if (project.frameBorderColor !== undefined) meta.set('frameBorderColor', project.frameBorderColor);

    // includes-trash: the document is new, so nothing is in Trash.
    const states = getStates(ydoc);
    for (const s of project.states) states.push([stateMapFromPlain(s)]);
    const transitions = getTransitions(ydoc);
    for (const t of project.transitions) transitions.push([transitionMapFromPlain(t)]);
    const snapshots = getSnapshots(ydoc);
    for (const s of project.snapshots ?? []) snapshots.push([snapshotMapFromPlain(s)]);
    const comments = getComments(ydoc);
    for (const c of project.comments ?? []) comments.push([commentMapFromPlain(c)]);
    const stickyNotes = getStickyNotes(ydoc);
    for (const n of project.stickyNotes ?? []) stickyNotes.push([stickyNoteMapFromPlain(n)]);
  }, ORIGIN_SEED);
}
