// Worker-local mirror of the encoders in `backend/yjsSchema.ts`. We can't
// import from there directly: that module's `import * as Y from 'yjs'`
// resolves to the main app's node_modules, while this worker has its own
// yjs install. Mixing Y types from two yjs instances silently breaks the
// Doc's update event — pushing a YMap from instance A into a YArray on
// instance B doesn't fire `on('update')`, and the mutator's pendingUpdate
// stays null. Inlining keeps everything inside one instance.
//
// The shape MUST stay in sync with `backend/yjsSchema.ts`. The frontend
// reads from the same map keys via `yDocToProject`; any drift will surface
// as missing fields on the rendered canvas.

import * as Y from 'yjs';

export const ORIGIN_LOCAL = 'local';

export function getMeta(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap('meta');
}
/** Every frame, with those in Trash. See `getStates` in backend/yjsSchema.ts. */
export function getStates(doc: Y.Doc): Y.Array<Y.Map<unknown>> {
  return doc.getArray('states');
}
export function getTransitions(doc: Y.Doc): Y.Array<Y.Map<unknown>> {
  return doc.getArray('transitions');
}

export interface StateInput {
  id: string;
  name: string;
  code?: string;
  width?: number | 'auto';
  height?: number;
  // Canvas position + z-order. Set by the Figma importer to pin each frame at
  // its native coordinates; absent for journey-import (dagre seeds the layout).
  x?: number;
  y?: number;
  order?: number;
  // Set only by PR-review render children when this frame was built from a file
  // the PR changed. Presence == "changed in this PR"; `summary` is a one-line note.
  prChange?: { summary: string };
}

/** As `stampCode` in backend/yjsSchema.ts, for code that an agent run wrote. */
export function stampAgentCode(frame: Y.Map<unknown>): Y.Map<unknown> {
  frame.set('codeChangedAt', Date.now());
  frame.set('codeSource', 'agent');
  return frame;
}

/** As in backend/yjsSchema.ts. */
export function inTrash(frame: Y.Map<unknown>): boolean {
  return frame.get('deletedAt') !== undefined;
}

/** As `visibleTransitions` in backend/yjsSchema.ts. */
export function visibleTransitions(doc: Y.Doc): Y.Map<unknown>[] {
  // includes-trash: finds the frames in Trash.
  const hidden = new Set(getStates(doc).toArray().filter(inTrash).map((m) => m.get('id')));
  return getTransitions(doc)
    .toArray()
    .filter((t) => !hidden.has(t.get('fromStateId')) && !hidden.has(t.get('toStateId')));
}

/** As `orderedFrames` in backend/yjsSchema.ts. */
export function orderedFrames(doc: Y.Doc): Y.Map<unknown>[] {
  // includes-trash: the place in the array counts every frame.
  return getStates(doc)
    .toArray()
    .map((frame, at) => ({ frame, at, position: (frame.get('listPosition') as number) ?? at }))
    .filter(({ frame }) => !inTrash(frame))
    .sort((a, b) => a.position - b.position || a.at - b.at)
    .map(({ frame }) => frame);
}

export interface TransitionInput {
  id: string;
  fromStateId: string;
  toStateId: string;
  label: string;
  fromElementPid?: string;
}

export function stateMapFromPlain(s: StateInput): Y.Map<unknown> {
  const m = new Y.Map<unknown>();
  m.set('id', s.id);
  m.set('name', s.name);
  // Key order + set-conditions mirror backend/yjsSchema.ts:stateMapFromPlain
  // byte-for-byte — the canvas reader (yDocToProject) keys off these.
  if (s.width !== undefined) m.set('width', s.width);
  if (s.height !== undefined) m.set('height', s.height);
  if (s.x !== undefined) m.set('x', s.x);
  if (s.y !== undefined) m.set('y', s.y);
  if (s.order !== undefined) m.set('order', s.order);
  if (s.prChange !== undefined) m.set('prChange', s.prChange);
  const code = new Y.Text(s.code ?? '');
  m.set('code', code);
  return m;
}

export function transitionMapFromPlain(t: TransitionInput): Y.Map<unknown> {
  const m = new Y.Map<unknown>();
  m.set('id', t.id);
  m.set('fromStateId', t.fromStateId);
  m.set('toStateId', t.toStateId);
  m.set('label', t.label);
  if (t.fromElementPid !== undefined) m.set('fromElementPid', t.fromElementPid);
  return m;
}
