// Restoring frames from 1 set of deletes, inside a project's document.
import type * as Y from 'yjs';
import { findFrame, restoreFrame, trashedFrames } from '../yjsSchema';

/**
 * Restore the frames in `frameIds` that are still in Trash from the set
 * `batchId`. A frame deleted again since then has another set, and stays.
 * The restore counts as a change to each frame's code at `changed.at`.
 * `gone` counts frames that are no longer in the document.
 */
export function restoreBatchFrames(
  doc: Y.Doc,
  frameIds: string[],
  batchId: string,
  changed: { at: number; userId?: string },
): { restored: number; gone: number } {
  const result = { restored: 0, gone: 0 };
  const trashed = trashedFrames(doc);
  for (const id of frameIds) {
    const frame = trashed.find((m) => m.get('id') === id);
    if (frame?.get('deletedBatch') === batchId) {
      restoreFrame(frame, changed);
      result.restored += 1;
    } else if (!frame && !findFrame(doc, id)) result.gone += 1;
  }
  return result;
}
