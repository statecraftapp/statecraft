// Y.Doc schema + initial seed encoder, importable from both the frontend
// (`src/collab/yjsSchema.ts` re-exports from here) and Backend mutations
// (the new `projects:seedYjsFromBodyIfEmpty` runs this server-side so
// CLI-created projects don't sit unmaterialised until the browser opens
// them; see plans/what-s-the-best-way-cryptic-cupcake.md, Stage 4).
//
// Lives under `backend/` rather than `src/` because Backend's tsconfig
// (`include: ./**/*`) can't reach upward; the frontend tsconfig
// includes both directories, so re-exporting from `src/collab/` is
// trivial.
//
// The Project / State / Transition / etc. types are declared locally
// rather than imported from `src/types/` (which would step out of the
// Backend tsconfig). Kept structurally identical so frontend calls
// flow through without casts. If the canonical `src/types/` shape
// drifts, the type checker on the frontend re-export will catch the
// mismatch.

import * as Y from 'yjs';

/**
 * Y.Doc shape:
 *   meta: Y.Map<id, slug, name, goal, description, designSystemId, version,
 *               frameBackground?, frameBorderColor?>
 *   (Live docs created before the rename may still carry a legacy
 *   `constraints` key in meta — frontend reads it as a fallback.)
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

// Local structural types — kept identical to `src/types/` so the
// re-export from src side is type-safe without casts. Encoder is
// structurally typed against these shapes.

// Structural mirror of src/types/index.ts. Encoder is structurally
// typed against these shapes so the frontend re-export passes its
// existing `Project` (from `src/types`) without casts. If src/types
// drifts, the frontend type-checker catches the mismatch via the
// re-export in src/collab/yjsSchema.ts.

export interface State {
  id: string;
  name: string;
  nodes: unknown[]; // UINode[] in src/types; encoder doesn't read it
  code?: string;
  width?: number | 'auto';
  height?: number;
  x?: number;
  y?: number;
  // Z-stacking order when frames overlap on the free canvas (higher = on top).
  // Absent => treated as 0. Carried over from the former CanvasElement model
  // when the two object kinds were unified into one frame.
  order?: number;
  // Set by the PR-review render agent when this frame was built from a file the
  // pull request changed. Presence == "changed in this PR"; `summary` is a
  // one-line note. Never set on manual / journey-import projects.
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
  // Content hash of the body, kept inline for dedupe/migration. Absent on
  // legacy snapshots taken before externalization.
  dataHash?: string;
  // Snapshot bodies are externalized to Backend storage; see
  // backend/projectSnapshots.ts. `undefined` on freshly-created snapshots
  // (restore fetches from Backend); legacy snapshots still carry it inline.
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
  /** Component edits in view when written, if written while previewing them
   *  (issue #164, decision 6). Mirror of `src/types/index.ts::Comment`. */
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
 * Every frame, with those in Trash. To read the frames that people see, use
 * `orderedFrames` or `findFrame`. `scripts/check-live-frame-guard.ts` fails on a
 * read through here that does not give a reason.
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
// Legacy accessor. Free-floating "canvas elements" were unified into `states`;
// this raw-array reader is kept only so the one-time fold migration can read +
// clear pre-unification drafts. No new code writes here.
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

/** An entry of another type is a fault in the document, and must not stop a save. */
const maps = (list: Y.Array<Y.Map<unknown>>) => list.toArray().filter((m) => m instanceof Y.Map);

/**
 * Live frames in the order that people see them. Moving a frame sets
 * `listPosition` and leaves the frame where it is in the array, so an edit made
 * at the same time is kept. A frame without one uses its place in the array.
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
  // Provenance (absent on legacy/manual snapshots — readers default to manual).
  if (s.source !== undefined) map.set('source', s.source);
  if (s.agentPhase !== undefined) map.set('agentPhase', s.agentPhase);
  // Content hash, for dedupe/migration without fetching the externalized body.
  if (s.dataHash !== undefined) map.set('dataHash', s.dataHash);
  // Snapshot bodies are externalized to Backend (`projectSnapshots` + `_storage`)
  // to keep the synced doc small. Only write `data` inline when a caller still
  // provides it (legacy seeds / the lazy migration's read path). The editor's
  // create path uploads the body and passes `data: undefined`.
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
  // Plain array, not a Y.Array: it is written once and never edited, so there
  // is nothing for two people to merge.
  if (c.previewComponents !== undefined) map.set('previewComponents', c.previewComponents);
  if (c.imported !== undefined) map.set('imported', c.imported);
  return map;
}

/**
 * Populate an empty Y.Doc from a Project object. Called when first opening a
 * project that has no yjsUpdates rows yet (seed migration from projects.body).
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
    // Authoring framework — immutable post-seed (no UI to change it). Stored
    // in the yjs meta map so yDocToProject can read it back without a
    // separate Backend round-trip on every projection.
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
