// Deleted frames, on a real server.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { SYNC_VERSION } from '../../../backend/lib/syncVersion.js';
import { BackendHttpClient } from '../browserClient.js';
import { anyApi, internalMutationGeneric, internalQueryGeneric } from '../server.js';
import { v } from '../values.js';
import { findFrame, getStates, orderedFrames, trashFrame } from '../../../backend/yjsSchema.js';
import { YJS_WS_OP_UPDATE } from '../ydocRooms.js';

const ENV = {
  LOCAL_SINGLE_USER: '1',
  LOCAL_SIGNIN_SECRET: 'frame-trash-secret',
  AGENT_KEY_ENC_SECRET: 'frame-trash-enc-secret',
};
const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-frame-trash-'));

let backend: Awaited<ReturnType<typeof import('../../entry.js').startBackendServer>>;
let client: BackendHttpClient;
let port: number;
let token: string;
let make: (name?: string) => Promise<string>;
let workspaceId: string;

before(async () => {
  Object.assign(process.env, ENV);
  port = await new Promise<number>((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address() as net.AddressInfo;
      srv.close(() => resolve(address.port));
    });
  });
  const { startBackendServer } = await import('../../entry.js');
  backend = await startBackendServer({
    dbPath: path.join(tmpDir, 'statecraft.sqlite3'),
    storageDir: path.join(tmpDir, 'storage'),
    port,
    adminSecret: 'frame-trash-admin-secret',
    backendOrigin: `http://127.0.0.1:${port}`,
    version: 'test-1.0.0',
  });
  backend.engine.registerFunction(
    'frametrash:rows',
    internalQueryGeneric({
      args: { projectId: v.string() },
      handler: async (ctx: any, { projectId }: any) =>
        ({
          versions: (await ctx.db.query('frameVersions').collect()).filter((r: any) => r.projectId === projectId),
          project: (await ctx.db.query('projects').collect()).find((r: any) => r._id === projectId),
        }),
    }) as any,
  );
  backend.engine.registerFunction(
    'frametrash:change',
    internalMutationGeneric({
      args: { table: v.string(), id: v.optional(v.string()), fields: v.any() },
      handler: async (ctx: any, { table, id, fields }: any) =>
        id ? ctx.db.patch(id, fields) : ctx.db.insert(table, fields),
    }) as any,
  );
  backend.engine.registerFunction(
    'frametrash:table',
    internalQueryGeneric({
      args: { table: v.string() },
      handler: async (ctx: any, { table }: any) => ctx.db.query(table).collect(),
    }) as any,
  );
  client = new BackendHttpClient(`http://127.0.0.1:${port}`);
  const login = await client.action<any>(anyApi.auth.signIn, {
    provider: 'local-user',
    params: { secret: ENV.LOCAL_SIGNIN_SECRET },
  });
  token = login.tokens.token;
  client.setAuth(token);
  workspaceId = await client.mutation<any>(anyApi.workspaces.ensurePersonal, {});
  const ds = await client.mutation<any>(anyApi.designSystems.create, {
    workspaceId,
    name: 'DS',
    slug: 'ds',
    yaml: 'name: DS\nscope: {}\n',
  });
  make = async (name = 'Checkout') => {
    const p = await client.mutation<any>(anyApi.projects.create, {
      workspaceId,
      name,
      goal: '',
      description: '',
      designSystemId: ds._id ?? ds,
      body: JSON.stringify({
        states: [
          { id: 'a', name: 'Payment', nodes: [], code: 'SECRET' },
          { id: 'b', name: 'Basket', nodes: [], code: 'SHOWN' },
        ],
        transitions: [{ id: 't', fromStateId: 'a', toStateId: 'b', label: 'Next' }],
      }),
    });
    return p._id ?? p;
  };
});

after(async () => {
  await backend.close();
  for (const [k, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[k];
    else process.env[k] = value;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const log = (projectId: string) =>
  client.query<any>(anyApi.yjsUpdates.listIdsForProject, { projectId, syncVersion: SYNC_VERSION });

const send = async (projectId: string, edits: object[]) =>
  client.mutation<any>(anyApi.sync.applyEdits, {
    projectId,
    syncVersion: SYNC_VERSION,
    generation: (await log(projectId))[0]._id,
    sentAt: Date.now(),
    edits,
  });

async function stored(projectId: string): Promise<Y.Doc> {
  const ids = (await log(projectId)).map((r: any) => r._id);
  const rows = await client.query<any>(anyApi.yjsUpdates.getBytes, { ids, syncVersion: SYNC_VERSION });
  const doc = new Y.Doc();
  for (const row of rows) Y.applyUpdate(doc, new Uint8Array(row.bytes));
  return doc;
}
const rows = (projectId: string) =>
  backend.engine.runQuery<any>('frametrash:rows', { projectId }, { allowInternal: true });
const bytesOf = (doc: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(doc)).toString('latin1');

/** An open editor tab. */
async function open(projectId: string) {
  const doc = await stored(projectId);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/yjs/${projectId}`);
  let heard: (() => void) | undefined;
  ws.on('message', (data: Buffer, bin) => {
    if (bin && data[0] === YJS_WS_OP_UPDATE) Y.applyUpdate(doc, data.subarray(1), 'remote');
    if (!bin && /"authAck"|"pong"/.test(data.toString())) heard?.();
  });
  const ask = (msg: object) => {
    const answer = new Promise<void>((resolve) => (heard = resolve));
    ws.send(JSON.stringify(msg));
    return answer;
  };
  await new Promise((resolve) => ws.on('open', resolve));
  await ask({ type: 'auth', token, clientId: 'c', reqId: 1, syncVersion: SYNC_VERSION });
  doc.on('update', (u: Uint8Array, origin) => {
    if (origin !== 'remote') ws.send(Buffer.concat([Buffer.from([YJS_WS_OP_UPDATE]), Buffer.from(u)]));
  });
  return { doc, ws, sent: () => ask({ type: 'ping' }) };
}

async function inTrash(projectId: string) {
  const tab = await open(projectId);
  trashFrame(findFrame(tab.doc, 'a')!, { at: Date.now(), userId: 'WHO-DELETED' });
  await tab.sent();
  return tab;
}
const until = async (done: () => boolean | Promise<boolean>, what: string) => {
  const deadline = Date.now() + 5000;
  while (!(await done())) {
    assert.ok(Date.now() < deadline, what);
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('a share link sends live frames and visible transitions only', async () => {
  const id = await make();
  const { shareSlug } = (await rows(id)).project;
  const shared = async () => {
    const bytes = await client.query<any>(anyApi.play.getSharedDoc, { shareSlug });
    const doc = new Y.Doc();
    Y.applyUpdate(doc, new Uint8Array(bytes));
    return { doc, text: Buffer.from(bytes).toString('latin1') };
  };
  const before = await shared();
  assert.ok(before.text.includes('SECRET'));
  assert.equal(before.doc.getArray('transitions').length, 1);
  assert.equal(before.text.includes(id), false);

  const tab = await inTrash(id);
  const after = await shared();
  assert.deepEqual(getStates(after.doc).map((m) => m.get('id')), ['b']);
  assert.equal(after.doc.getArray('transitions').length, 0);
  for (const hidden of ['SECRET', 'Payment', 'WHO-DELETED']) {
    assert.equal(after.text.includes(hidden), false, hidden);
  }
  assert.equal(await client.query<any>(anyApi.play.getSharedDoc, { shareSlug: 'none' }), null);
  tab.ws.close();
});

test('counts leave out frames in Trash, and an older file edit still reaches them', async () => {
  const id = await make();
  const tab = await inTrash(id);
  await until(async () => (await rows(id)).project.statesCount === 1, 'the list counts live frames');
  assert.equal((await rows(id)).project.transitionsCount, 0);
  const edit = { kind: 'code', frameId: 'a', code: 'FROM FILE', fileTime: Date.now() };
  assert.deepEqual((await send(id, [edit])).statuses, ['keptFile']);
  const doc = await stored(id);
  assert.equal(String(getStates(doc).get(0).get('code')), 'FROM FILE');
  assert.equal(findFrame(doc, 'a'), null);
  assert.deepEqual((await rows(id)).versions.map((v: any) => v.code), ['SECRET']);
  assert.equal((await rows(id)).project.statesCount, 1);
  tab.ws.close();
});

test('deleting for good removes the frame, its text and its history everywhere', async () => {
  const id = await make();
  const gone = (frameId: string) =>
    client.mutation<any>(anyApi.frames.deleteForever, { projectId: id, frameId });
  await assert.rejects(gone('a'), /not-in-trash|PRECONDITION/);
  const tab = await inTrash(id);
  const other = await open(id);
  const undo = new Y.UndoManager([getStates(tab.doc)], { trackedOrigins: new Set(['me']), captureTimeout: 0 });
  tab.doc.transact(() => getStates(tab.doc).get(0).set('name', 'Renamed'), 'me');
  await tab.sent();
  await send(id, [{ kind: 'code', frameId: 'a', code: 'SECRET TOO', fileTime: Date.now() }]);
  const first = (await log(id))[0]._id;
  const vector = Y.encodeStateVector(await stored(id));

  await gone('a');
  await gone('a');
  assert.equal((await log(id))[0]._id, first, 'the project does not look reset');
  const doc = await stored(id);
  assert.deepEqual(getStates(doc).map((m) => m.get('id')), ['b']);
  assert.equal(doc.getArray('transitions').length, 0);
  const stores = (await log(id)).map((r: any) => r._id);
  const raw = await client.query<any>(anyApi.yjsUpdates.getBytes, { ids: stores, syncVersion: SYNC_VERSION });
  for (const row of raw) {
    assert.equal(Buffer.from(row.bytes).toString('latin1').includes('SECRET'), false);
  }
  const now = Y.decodeStateVector(Y.encodeStateVector(doc));
  for (const [client, clock] of Y.decodeStateVector(vector)) {
    assert.ok((now.get(client) ?? 0) >= clock, 'sync does not see an older server');
  }
  assert.deepEqual((await rows(id)).versions, []);

  for (const t of [tab, other]) {
    await until(() => getStates(t.doc).length === 1, 'open tabs lose the frame');
  }
  undo.undo();
  undo.redo();
  await tab.sent();
  assert.equal(bytesOf(await stored(id)).includes('SECRET'), false);
  assert.equal(getStates(await stored(id)).length, 1);

  const stranger = new BackendHttpClient(`http://127.0.0.1:${port}`);
  await assert.rejects(stranger.mutation(anyApi.frames.deleteForever, { projectId: id, frameId: 'b' }));
  tab.ws.close();
  other.ws.close();
});

const internal = { allowInternal: true };
const table = (name: string) => backend.engine.runQuery<any[]>('frametrash:table', { table: name }, internal);
const change = (name: string, fields: object, id?: string) =>
  backend.engine.runMutation<string>('frametrash:change', { table: name, fields, ...(id ? { id } : {}) }, internal);
const deleteOnDisk = (batchId: string, projectIds: string[], frames: [string, string][] = []) =>
  client.mutation<any>(anyApi.sync.deleteItems, {
    batchId,
    workspaceId,
    projectIds,
    frames: frames.map(([projectId, frameId]) => ({ projectId, frameId })),
    syncVersion: SYNC_VERSION,
  });
const notices = () => client.query<any>(anyApi.trash.diskDeletes, { workspaceId });
const undo = (batchId: string) => client.mutation<any>(anyApi.trash.undoBatch, { batchId });
const liveFrames = async (projectId: string) =>
  orderedFrames(await stored(projectId)).map((m) => m.get('id'));
const trashed = async (projectId: string) =>
  (await table('projects')).find((p) => p._id === projectId).trashedAt !== undefined;

test('a set of deletes on disk is 1 change, 1 notice and 1 Undo', async () => {
  const [gone, other] = [await make('Orders'), await make('Basket')];
  const before = await notices();
  const first = await deleteOnDisk('disk-1', [gone], [[other, 'a'], [other, 'b']]);
  assert.equal(first.repeated, false);
  assert.deepEqual([first.projectIds, first.frames.length], [[gone], 2]);
  assert.deepEqual(
    new Uint8Array(first.stateVectors[0].stateVector),
    Y.encodeStateVector(await stored(other)),
  );
  assert.ok(await trashed(gone));
  assert.deepEqual(await liveFrames(other), []);
  assert.equal((await rows(other)).project.statesCount, 0);

  // The reply was lost, and more is missing now.
  const again = await deleteOnDisk('disk-1', [gone, other], [[other, 'a']]);
  assert.deepEqual([again.repeated, again.projectIds, again.frames.length], [true, [gone], 2]);
  assert.ok(!(await trashed(other)));

  const [notice, ...rest] = await notices();
  assert.equal(rest.length, before.length);
  assert.equal(notice.title, '1 project and 2 frames moved to Trash because their folders or files were deleted.');
  assert.equal(notice.href, `/w/${workspaceId}/trash`);

  const result = await undo('disk-1');
  assert.deepEqual([result.restored, result.frames, result.framesGone, result.stillInTrash], [1, 2, 0, []]);
  assert.ok(!(await trashed(gone)));
  assert.deepEqual(await liveFrames(other), ['a', 'b']);
  assert.equal((await notices()).length, before.length);
  // Sending it again after the Undo deletes nothing.
  assert.equal((await deleteOnDisk('disk-1', [gone], [[other, 'a']])).repeated, true);
  assert.ok(!(await trashed(gone)));
  assert.deepEqual(await liveFrames(other), ['a', 'b']);
});

test('a set leaves what was deleted before it, and Undo does too', async () => {
  const id = await make('Orders');
  await deleteOnDisk('disk-2a', [], [[id, 'a']]);
  const reply = await deleteOnDisk('disk-2b', [], [[id, 'a'], [id, 'b'], [id, 'never-here']]);
  assert.equal(reply.frames.length, 3, 'nothing is left to do for any of them');
  assert.equal((await notices())[0].title, '"Basket" in "Orders" moved to Trash because its file was deleted.');
  assert.equal((await notices())[0].href, `/w/${workspaceId}/p/${id}`);
  assert.deepEqual([(await undo('disk-2b')).frames, await liveFrames(id)], [1, ['b']]);

  await deleteOnDisk('disk-2c', [id]);
  const back = await undo('disk-2a');
  assert.deepEqual([back.frames, back.stillInTrash], [1, ['Orders']]);
  await client.mutation(anyApi.trash.deleteForever, { projectIds: [id] });
  assert.equal((await undo('disk-2a')).framesGone, 1);
});

test('a failed set changes nothing', async () => {
  const [a, b] = [await make(), await make()];
  // The second project's history cannot be read, so the call stops there.
  const row = (await table('yjsUpdateBodies')).find((u) => u.projectId === b);
  await change('yjsUpdateBodies', { bytes: new Uint8Array([9, 9, 9]).buffer }, row._id);
  await assert.rejects(deleteOnDisk('disk-3', [], [[a, 'a'], [b, 'a']]));
  assert.deepEqual(await liveFrames(a), ['a', 'b']);
  assert.ok(!(await table('trashBatches')).some((t) => t.batchId === 'disk-3'));
});

test('teammates are told who deleted the files, and a viewer deletes nothing', async () => {
  const member = (await table('workspaceMembers')).find((m) => m.workspaceId === workspaceId);
  const other = await change('users', { name: 'Sam Lee' });
  await change('workspaceMembers', { workspaceId, userId: other, role: 'viewer' });
  await change('users', { name: 'Priya Shah' }, member.userId);
  const id = await make('Orders');
  await deleteOnDisk('disk-4', [id]);
  const titles = (await table('notifications')).filter((n) => n.batchId === 'disk-4');
  assert.deepEqual(titles.map((n) => n.title).sort(), [
    `"Orders" moved to Trash because its folder was deleted.`,
    `"Orders" moved to Trash for everyone because its folder was deleted on Priya Shah's computer.`,
  ]);
  await undo('disk-4');

  await change('workspaceMembers', { role: 'viewer' }, member._id);
  try {
    const reply = await deleteOnDisk('disk-5', [id], [[id, 'a']]);
    assert.deepEqual([reply.repeated, reply.projectIds, reply.frames], [false, [], []]);
    assert.ok(!(await trashed(id)));
    await assert.rejects(undo('disk-4'));
  } finally {
    await change('workspaceMembers', { role: member.role }, member._id);
  }
});
