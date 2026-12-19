// What a share link sends: the frames and transitions that people see. The
// project's own document also holds deleted frames, comments and user IDs.
import * as Y from 'yjs';
import { getMeta, getStates, getTransitions, orderedFrames, visibleTransitions } from '../yjsSchema';

// The row ID and design system ID are for members only.
const PRIVATE_META = new Set(['id', 'designSystemId']);
const FRAME_FIELDS = ['id', 'name', 'width', 'height', 'x', 'y', 'order'];
const TRANSITION_FIELDS = ['id', 'fromStateId', 'toStateId', 'label', 'fromElementPid'];

function copy(from: Y.Map<unknown>, fields: string[]): Y.Map<unknown> {
  const to = new Y.Map<unknown>();
  for (const field of fields) {
    const value = from.get(field);
    if (value !== undefined) to.set(field, value);
  }
  return to;
}

export function encodeSharedDoc(doc: Y.Doc): ArrayBuffer {
  const shared = new Y.Doc();
  shared.transact(() => {
    for (const [key, value] of getMeta(doc).entries()) {
      if (!PRIVATE_META.has(key)) getMeta(shared).set(key, value);
    }
    for (const frame of orderedFrames(doc)) {
      const added = copy(frame, FRAME_FIELDS);
      added.set('code', new Y.Text(String(frame.get('code') ?? '')));
      getStates(shared).push([added]);
    }
    for (const t of visibleTransitions(doc)) {
      getTransitions(shared).push([copy(t, TRANSITION_FIELDS)]);
    }
  });
  const bytes = new Uint8Array(Y.encodeStateAsUpdate(shared)).buffer;
  shared.destroy();
  return bytes;
}
