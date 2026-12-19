// Applies edits that were made in project files. An edit says what the file
// held when it last matched the app. If the app has not changed since, the edit
// is applied. If both changed, the newer code stays and the other is returned,
// for the frame's history.
import * as Y from 'yjs';
import { v, type Infer } from '../../server/runtime/values';
import {
  frameOrder,
  getMeta,
  getStates,
  getStickyNotes,
  getTransitions,
  ORIGIN_LOCAL,
  setFrameOrder,
  stampCode,
  stateMapFromPlain,
} from '../yjsSchema';
import { sha256Hex } from './folderRelay';
import { applyTextDiff } from './textDiff';

const fieldValue = v.union(v.string(), v.number(), v.null());
const entry = v.record(v.string(), v.union(v.string(), v.number(), v.boolean(), v.null()));

export const syncEdit = v.union(
  // `baseHash` is missing when the file has never matched the app.
  v.object({
    kind: v.literal('code'),
    frameId: v.string(),
    baseHash: v.optional(v.string()),
    code: v.string(),
    fileTime: v.number(),
  }),
  v.object({
    kind: v.literal('addFrame'),
    frameId: v.string(),
    name: v.string(),
    code: v.string(),
    width: v.optional(v.union(v.number(), v.literal('auto'))),
    height: v.optional(v.number()),
    fileTime: v.number(),
  }),
  v.object({
    kind: v.literal('frameField'),
    frameId: v.string(),
    field: v.union(v.literal('name'), v.literal('width'), v.literal('height')),
    base: fieldValue,
    value: fieldValue,
  }),
  v.object({ kind: v.literal('order'), base: v.array(v.string()), value: v.array(v.string()) }),
  v.object({
    kind: v.literal('projectField'),
    field: v.union(
      v.literal('name'),
      v.literal('goal'),
      v.literal('description'),
      v.literal('designSystemId'),
      v.literal('version'),
    ),
    base: fieldValue,
    value: fieldValue,
  }),
  // `base` is null for an entry that is new in the file, and `value` for one
  // that was removed from it.
  v.object({
    kind: v.union(v.literal('transition'), v.literal('note')),
    id: v.string(),
    base: v.union(entry, v.null()),
    value: v.union(entry, v.null()),
  }),
);
export type SyncEdit = Infer<typeof syncEdit>;

export const syncStatus = v.union(
  v.literal('applied'),
  v.literal('same'),
  // Both sides changed, and the app's value stays.
  v.literal('keptApp'),
  // Both sides changed, and the file's code stays.
  v.literal('keptFile'),
  // The document does not have this frame.
  v.literal('unknown'),
);
export type SyncStatus = Infer<typeof syncStatus>;

/** Code that lost to a newer change. */
export interface ReplacedCode {
  frameId: string;
  name: string;
  code: string;
  changedAt?: number;
  changedBy?: string;
  source: 'app' | 'file' | 'agent';
}

const ENTRY_FIELDS = {
  transition: ['fromStateId', 'toStateId', 'label', 'fromElementPid'],
  note: ['x', 'y', 'width', 'height', 'text', 'color'],
} as const;

function find(list: Y.Array<Y.Map<unknown>>, id: string): Y.Map<unknown> | undefined {
  return list.toArray().find((m) => m.get('id') === id);
}

function setOrDelete(map: Y.Map<unknown>, field: string, value: unknown): void {
  if (value === null || value === undefined) map.delete(field);
  else map.set(field, value);
}

/** Empty text and a missing field are written to files in the same way. */
const plain = (value: unknown) => (value === undefined || value === '' ? null : value);

function mergeField(
  map: Y.Map<unknown>,
  { field, base, value }: { field: string; base: unknown; value: unknown },
): SyncStatus {
  const now = plain(map.get(field));
  if (now === plain(value)) return 'same';
  if (now !== plain(base)) return 'keptApp';
  setOrDelete(map, field, value);
  return 'applied';
}

function mergeEntry(
  list: Y.Array<Y.Map<unknown>>,
  edit: Extract<SyncEdit, { kind: 'transition' | 'note' }>,
): SyncStatus {
  const fields = ENTRY_FIELDS[edit.kind];
  const same = (a: (field: string) => unknown, b: Record<string, unknown>) =>
    fields.every((f) => plain(a(f)) === plain(b[f]));
  const now = find(list, edit.id);
  if (!now) {
    if (edit.value === null) return 'same';
    // Removed in the app and changed in the file. The app's removal stays.
    if (edit.base !== null) return 'keptApp';
    const added = new Y.Map<unknown>();
    added.set('id', edit.id);
    for (const f of fields) {
      const value = edit.value[f];
      if (value !== undefined && value !== null) added.set(f, value);
    }
    list.push([added]);
    return 'applied';
  }
  const read = (f: string) => now.get(f);
  if (edit.value !== null && same(read, edit.value)) return 'same';
  if (edit.base === null || !same(read, edit.base)) return 'keptApp';
  if (edit.value === null) {
    list.delete(list.toArray().indexOf(now), 1);
    return 'applied';
  }
  for (const f of fields) {
    if (plain(now.get(f)) !== plain(edit.value[f])) setOrDelete(now, f, edit.value[f]);
  }
  return 'applied';
}

function mergeOrder(doc: Y.Doc, base: string[], value: string[]): SyncStatus {
  const now = frameOrder(doc);
  const known = new Set(now);
  const inBoth = (ids: string[], other: Set<string>) => ids.filter((id) => other.has(id));
  const wanted = [...new Set(inBoth(value, known))];
  const listed = new Set(wanted);
  const before = inBoth(now, listed);
  if (before.join() === wanted.join()) return 'same';
  // Frames that the file added are not in `base`, and are no change by the app.
  const based = new Set(base);
  if (inBoth(before, based).join() !== inBoth(base, listed).join()) return 'keptApp';
  // Frames that the file does not name keep their places.
  const next = [...wanted];
  setFrameOrder(doc, now.map((id) => (listed.has(id) ? next.shift()! : id)));
  return 'applied';
}

async function mergeCode(
  frame: Y.Map<unknown>,
  edit: { frameId: string; baseHash?: string; code: string; fileTime: number },
  by: { userId: string; codeTimesFrom: number; now: number },
  replaced: ReplacedCode[],
): Promise<SyncStatus> {
  const text = frame.get('code');
  const now = text instanceof Y.Text ? text.toString() : '';
  if (now === edit.code) return 'same';
  const unchanged = edit.baseHash !== undefined && (await sha256Hex(now)) === edit.baseHash;
  const changedAt = frame.get('codeChangedAt') as number | undefined;
  // A time in the future came from a wrong clock, so it says nothing.
  const appTime = changedAt !== undefined && changedAt <= by.now ? changedAt : by.codeTimesFrom;
  const name = String(frame.get('name') ?? '');
  if (!unchanged && edit.fileTime <= appTime) {
    replaced.push({
      frameId: edit.frameId,
      name,
      code: edit.code,
      changedAt: edit.fileTime,
      changedBy: by.userId,
      source: 'file',
    });
    return 'keptApp';
  }
  if (!unchanged && now !== '') {
    replaced.push({
      frameId: edit.frameId,
      name,
      code: now,
      changedAt: frame.get('codeChangedAt') as number | undefined,
      changedBy: frame.get('codeChangedBy') as string | undefined,
      source: (frame.get('codeSource') as ReplacedCode['source'] | undefined) ?? 'app',
    });
  }
  if (text instanceof Y.Text) applyTextDiff(text, edit.code);
  else frame.set('code', new Y.Text(edit.code));
  stampCode(frame, { at: edit.fileTime, userId: by.userId, source: 'file' });
  return unchanged ? 'applied' : 'keptFile';
}

/** Apply `edits` to `doc` in order. Returns a status for each edit. */
export async function applySyncEdits(
  doc: Y.Doc,
  edits: SyncEdit[],
  /** `clockBehind` is how far the sender's clock is behind this server's. */
  by: { userId: string; codeTimesFrom: number; now: number; clockBehind?: number },
): Promise<{ statuses: SyncStatus[]; replaced: ReplacedCode[] }> {
  const statuses: SyncStatus[] = [];
  const replaced: ReplacedCode[] = [];
  // includes-trash: an edit made before the delete reaches the frame in Trash.
  const states = getStates(doc);
  for (const edit of edits) {
    if (edit.kind === 'code' || edit.kind === 'addFrame') {
      const fileTime = Math.min(edit.fileTime + (by.clockBehind ?? 0), by.now);
      const frame = find(states, edit.frameId);
      if (frame) {
        // An added frame that is already here means an earlier reply was lost.
        statuses.push(await mergeCode(frame, { ...edit, fileTime }, by, replaced));
      } else if (edit.kind === 'code') {
        statuses.push('unknown');
      } else {
        doc.transact(() => {
          const added = stateMapFromPlain({
            id: edit.frameId,
            name: edit.name,
            nodes: [],
            code: edit.code,
            width: edit.width,
            height: edit.height,
          });
          stampCode(added, { at: fileTime, userId: by.userId, source: 'file' });
          states.push([added]);
        }, ORIGIN_LOCAL);
        statuses.push('applied');
      }
      continue;
    }
    statuses.push(
      doc.transact((): SyncStatus => {
        switch (edit.kind) {
          case 'frameField': {
            const frame = find(states, edit.frameId);
            return frame ? mergeField(frame, edit) : 'unknown';
          }
          case 'order':
            return mergeOrder(doc, edit.base, edit.value);
          case 'projectField':
            return mergeField(getMeta(doc), edit);
          case 'transition':
            return mergeEntry(getTransitions(doc), edit);
          case 'note':
            return mergeEntry(getStickyNotes(doc), edit);
        }
      }, ORIGIN_LOCAL),
    );
  }
  return { statuses, replaced };
}
