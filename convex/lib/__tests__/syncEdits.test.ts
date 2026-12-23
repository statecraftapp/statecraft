// What happens when a file and the app both changed.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import { frameOrder, getStates, getStickyNotes, getTransitions, restoreFrame, seedYDocFromProject, stampCode, trashFrame } from '../../yjsSchema';
import { restoreBatchFrames } from '../frameRestore';
import { sha256Hex } from '../folderRelay';
import { applySyncEdits, type SyncEdit } from '../syncEdits';

const by = { userId: 'priya', codeTimesFrom: 1000, now: 10_000 };

function project(): Y.Doc {
  const doc = new Y.Doc();
  seedYDocFromProject(doc, {
    id: 'p',
    slug: 'p',
    name: 'Checkout',
    goal: '',
    description: '',
    designSystemId: 'ds',
    version: 1,
    states: ['a', 'b', 'c'].map((id) => ({ id, name: id.toUpperCase(), nodes: [], code: `<p>${id}</p>` })),
    transitions: [{ id: 't', fromStateId: 'a', toStateId: 'b', label: 'Next' }],
    stickyNotes: [{ id: 'n', x: 1, y: 2, width: 3, height: 4, text: 'Hi', color: 'yellow' }],
  });
  return doc;
}
const frame = (doc: Y.Doc, id = 'a') => getStates(doc).toArray().find((m) => m.get('id') === id)!;
const code = (doc: Y.Doc, id = 'a') => String(frame(doc, id).get('code'));
const typeInApp = (doc: Y.Doc, text: string, at?: number) => {
  (frame(doc).get('code') as Y.Text).insert(0, text);
  if (at) stampCode(frame(doc), { at, userId: 'sam', source: 'app' });
};
const save = async (doc: Y.Doc, fileTime: number, text = 'FILE', base = '<p>a</p>') =>
  applySyncEdits(
    doc,
    [{ kind: 'code', frameId: 'a', baseHash: await sha256Hex(base), code: text, fileTime }],
    by,
  );

test('a file edit is applied when the app has not changed', async () => {
  const doc = project();
  assert.deepEqual(await save(doc, 2000), { statuses: ['applied'], replaced: [] });
  assert.equal(code(doc), 'FILE');
  assert.equal(frame(doc).get('codeChangedAt'), 2000);
  assert.equal(frame(doc).get('codeSource'), 'file');
});

test('the newer edit stays, and the other is returned whole', async () => {
  const newerFile = project();
  typeInApp(newerFile, 'APP', 3000);
  const file = await save(newerFile, 4000);
  assert.deepEqual(file.statuses, ['keptFile']);
  assert.equal(code(newerFile), 'FILE');
  assert.deepEqual(file.replaced, [
    { frameId: 'a', name: 'A', code: 'APP<p>a</p>', changedAt: 3000, changedBy: 'sam', source: 'app' },
  ]);

  for (const fileTime of [2000, 3000]) {
    const newerApp = project();
    typeInApp(newerApp, 'APP', 3000);
    const app = await save(newerApp, fileTime);
    assert.deepEqual(app.statuses, ['keptApp']);
    assert.equal(code(newerApp), 'APP<p>a</p>');
    assert.equal(app.replaced[0].code, 'FILE');
    assert.equal(app.replaced[0].changedBy, 'priya');
  }
});

test('a frame with no edit time was last changed before edit times began', async () => {
  const before = project();
  typeInApp(before, 'APP');
  assert.deepEqual((await save(before, 999)).statuses, ['keptApp']);
  const later = project();
  typeInApp(later, 'APP');
  assert.deepEqual((await save(later, 1001)).statuses, ['keptFile']);
});

test('a clock that is ahead does not win for ever', async () => {
  const doc = project();
  await save(doc, 999_999);
  assert.equal(frame(doc).get('codeChangedAt'), by.now);
});

test('the same content on both sides changes nothing', async () => {
  const doc = project();
  assert.deepEqual(await save(doc, 2000, '<p>a</p>', 'something older'), { statuses: ['same'], replaced: [] });
  assert.equal(frame(doc).get('codeChangedAt'), undefined);
});

test('adding a frame twice makes 1 frame', async () => {
  const doc = project();
  const add: SyncEdit = { kind: 'addFrame', frameId: 'new', name: 'New', code: '<i/>', fileTime: 2000 };
  assert.deepEqual((await applySyncEdits(doc, [add], by)).statuses, ['applied']);
  assert.deepEqual((await applySyncEdits(doc, [add], by)).statuses, ['same']);
  assert.deepEqual(frameOrder(doc), ['a', 'b', 'c', 'new']);
});

test('a frame that the app does not have is not made from an edit', async () => {
  const edit: SyncEdit = { kind: 'code', frameId: 'gone', code: 'x', fileTime: 2000 };
  assert.deepEqual((await applySyncEdits(project(), [edit], by)).statuses, ['unknown']);
});

test('for names, notes and transitions, the app stays when both changed', async () => {
  const doc = project();
  frame(doc).set('name', 'App name');
  getStickyNotes(doc).get(0).set('text', 'App note');
  getTransitions(doc).get(0).set('label', 'App label');
  const note = { x: 1, y: 2, width: 3, height: 4, text: 'Hi', color: 'yellow' };
  const transition = { fromStateId: 'a', toStateId: 'b', label: 'Next' };
  const { statuses } = await applySyncEdits(
    doc,
    [
      { kind: 'frameField', frameId: 'a', field: 'name', base: 'A', value: 'File name' },
      { kind: 'frameField', frameId: 'b', field: 'name', base: 'B', value: 'File name' },
      { kind: 'note', id: 'n', base: note, value: { ...note, text: 'File note' } },
      { kind: 'note', id: 'n', base: note, value: null },
      { kind: 'transition', id: 't', base: transition, value: { ...transition, label: 'File' } },
      { kind: 'transition', id: 't2', base: null, value: { ...transition, label: 'Added' } },
      { kind: 'transition', id: 'gone', base: transition, value: { ...transition, label: 'x' } },
      { kind: 'projectField', field: 'goal', base: '', value: 'Buy shoes' },
    ],
    by,
  );
  assert.deepEqual(statuses, [
    'keptApp', 'applied', 'keptApp', 'keptApp', 'keptApp', 'applied', 'keptApp', 'applied',
  ]);
  assert.equal(frame(doc, 'b').get('name'), 'File name');
  assert.equal(getStickyNotes(doc).get(0).get('text'), 'App note');
  assert.deepEqual(getTransitions(doc).toArray().map((t) => t.get('label')), ['App label', 'Added']);
});

test('an entry removed from a file goes, unless the app changed it', async () => {
  const doc = project();
  const base = { fromStateId: 'a', toStateId: 'b', label: 'Next' };
  const remove: SyncEdit = { kind: 'transition', id: 't', base, value: null };
  assert.deepEqual((await applySyncEdits(doc, [remove, remove], by)).statuses, ['applied', 'same']);
  assert.equal(getTransitions(doc).length, 0);
});

test('reordering keeps an edit made to the same frame elsewhere', async () => {
  const doc = project();
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
  (frame(other, 'c').get('code') as Y.Text).insert(0, 'ELSEWHERE');
  const order: SyncEdit = { kind: 'order', base: ['a', 'b', 'c'], value: ['c', 'a', 'b'] };
  assert.deepEqual((await applySyncEdits(doc, [order, order], by)).statuses, ['applied', 'same']);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
  assert.deepEqual(frameOrder(doc), ['c', 'a', 'b']);
  assert.equal(code(doc, 'c'), 'ELSEWHERE<p>c</p>');
  // The app has changed the order since the file was written.
  const late: SyncEdit = { kind: 'order', base: ['a', 'b', 'c'], value: ['b', 'a', 'c'] };
  assert.deepEqual((await applySyncEdits(doc, [late], by)).statuses, ['keptApp']);
  // A frame that the file does not name keeps its place.
  const partial: SyncEdit = { kind: 'order', base: ['c', 'b'], value: ['b', 'c'] };
  assert.deepEqual((await applySyncEdits(doc, [partial], by)).statuses, ['applied']);
  assert.deepEqual(frameOrder(doc), ['b', 'a', 'c']);
  // A frame that the file added goes where the file puts it.
  const added: SyncEdit[] = [
    { kind: 'addFrame', frameId: 'new', name: 'New', code: '', fileTime: 2000 },
    { kind: 'order', base: ['b', 'a', 'c'], value: ['new', 'b', 'a', 'c'] },
  ];
  assert.deepEqual((await applySyncEdits(doc, added, by)).statuses, ['applied', 'applied']);
  assert.deepEqual(frameOrder(doc), ['new', 'b', 'a', 'c']);
});

test('the newest edit stays when the clocks differ', async () => {
  const HOUR = 3_600_000;
  const now = 10 * HOUR;
  // The app edit is at 5:00 and the file edit 10 minutes before or after it.
  for (const clockBehind of [0, HOUR, -HOUR]) {
    for (const [minutes, kept] of [[10, 'keptFile'], [-10, 'keptApp']] as const) {
      const doc = project();
      typeInApp(doc, 'APP', 5 * HOUR);
      const fileTime = 5 * HOUR + minutes * 60_000 - clockBehind;
      const { statuses } = await applySyncEdits(
        doc,
        [{ kind: 'code', frameId: 'a', baseHash: await sha256Hex('<p>a</p>'), code: 'FILE', fileTime }],
        { userId: 'priya', codeTimesFrom: 0, now, clockBehind },
      );
      assert.deepEqual(statuses, [kept], `${clockBehind} ${minutes}`);
    }
  }
});

test('an app time in the future does not win for ever', async () => {
  const doc = project();
  typeInApp(doc, 'APP', by.now + 1);
  assert.deepEqual((await save(doc, 2000)).statuses, ['keptFile']);
});

// A file saved under a frame's name while the frame was in Trash, sent with no
// base, as sync sends it after a restore.
const saveWhileInTrash = (doc: Y.Doc, fileTime: number, text = 'FILE') =>
  applySyncEdits(doc, [{ kind: 'code', frameId: 'a', code: text, fileTime }], by);

test('a restored frame keeps its code, and a file saved while it was in Trash goes to history', async () => {
  const restores = {
    'Restore in the editor': (doc: Y.Doc) => restoreFrame(frame(doc), { at: 5000, userId: 'sam' }),
    'Undo of a delete on disk': (doc: Y.Doc) =>
      assert.deepEqual(restoreBatchFrames(doc, ['a', 'gone'], 'set-1', { at: 5000, userId: 'sam' }), {
        restored: 1,
        gone: 1,
      }),
  };
  for (const [how, restore] of Object.entries(restores)) {
    const doc = project();
    typeInApp(doc, 'APP', 2000);
    trashFrame(frame(doc), { at: 3000, batchId: 'set-1' });
    restore(doc);
    const result = await saveWhileInTrash(doc, 4000);
    assert.deepEqual(result.statuses, ['keptApp'], how);
    assert.equal(code(doc), 'APP<p>a</p>', how);
    assert.equal(result.replaced[0].code, 'FILE', how);
    assert.equal(result.replaced[0].source, 'file', how);
  }
});

test('a file edit made after a restore wins', async () => {
  const doc = project();
  typeInApp(doc, 'APP', 2000);
  trashFrame(frame(doc), { at: 3000, batchId: 'set-1' });
  restoreBatchFrames(doc, ['a'], 'set-1', { at: 5000, userId: 'sam' });
  const result = await saveWhileInTrash(doc, 6000);
  assert.deepEqual(result.statuses, ['keptFile']);
  assert.equal(code(doc), 'FILE');
  assert.equal(result.replaced[0].code, 'APP<p>a</p>');
  assert.equal(result.replaced[0].changedAt, 5000);
});

test('a frame deleted again since the set keeps its new delete', () => {
  const doc = project();
  trashFrame(frame(doc), { at: 3000, batchId: 'set-2' });
  assert.deepEqual(restoreBatchFrames(doc, ['a'], 'set-1', { at: 5000 }), { restored: 0, gone: 0 });
  assert.equal(frame(doc).get('deletedAt'), 3000);
});
