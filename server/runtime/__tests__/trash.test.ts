// Deleting, restoring and deleting for good, against a real server.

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
import { YJS_WS_OP_UPDATE } from '../ydocRooms.js';

const ENV = {
  LOCAL_SINGLE_USER: '1',
  LOCAL_SIGNIN_SECRET: 'trash-test-secret',
  AGENT_KEY_ENC_SECRET: 'trash-test-enc-secret',
};
const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-trash-'));

let backend: Awaited<ReturnType<typeof import('../../entry.js').startBackendServer>>;
let client: BackendHttpClient;
let port: number;
let token: string;
let workspaceId: string;
let designSystemId: string;

const idOf = (r: any): string => (typeof r === 'string' ? r : (r._id ?? r.id ?? r.projectId ?? r.designSystemId));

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
    adminSecret: 'trash-admin-secret',
    backendOrigin: `http://127.0.0.1:${port}`,
    version: 'test-1.0.0',
  });
  backend.engine.registerFunction(
    'trashtest:insert',
    internalMutationGeneric({
      args: { table: v.string(), row: v.any() },
      handler: async (ctx: any, { table, row }: any) => ctx.db.insert(table, row),
    }) as any,
  );
  backend.engine.registerFunction(
    'trashtest:patch',
    internalMutationGeneric({
      args: { id: v.string(), fields: v.any() },
      handler: async (ctx: any, { id, fields }: any) => ctx.db.patch(id, fields),
    }) as any,
  );
  backend.engine.registerFunction(
    'trashtest:rows',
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
  designSystemId = idOf(
    await client.mutation<any>(anyApi.designSystems.create, {
      workspaceId,
      name: 'DS',
      slug: 'ds',
      yaml: 'name: DS\nscope: {}\n',
    }),
  );
});

after(async () => {
  await backend.close();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const internal = { allowInternal: true };
const rows = (table: string) => backend.engine.runQuery<any[]>('trashtest:rows', { table }, internal);
const insert = (table: string, row: object) =>
  backend.engine.runMutation<string>('trashtest:insert', { table, row }, internal);
const patch = (id: string, fields: object) =>
  backend.engine.runMutation('trashtest:patch', { id, fields }, internal);

const create = async (name: string): Promise<string> =>
  idOf(
    await client.mutation<any>(anyApi.projects.create, {
      workspaceId,
      name,
      goal: '',
      description: '',
      designSystemId,
      body: JSON.stringify({ states: [], transitions: [] }),
    }),
  );
const move = (projectIds: string[], batchId: string) =>
  client.mutation<any>(anyApi.trash.moveToTrash, { projectIds, from: 'app', batchId });
const undo = (batchId: string) => client.mutation<any>(anyApi.trash.undoBatch, { batchId });
const restore = (projectIds: string[]) =>
  client.mutation<any>(anyApi.trash.restore, { projectIds });
const deleteForever = (projectIds: string[]) =>
  client.mutation<any>(anyApi.trash.deleteForever, { projectIds });
const inTrash = async () =>
  (await client.query<any>(anyApi.trash.list, { workspaceId })).map((p: any) => p._id);
const live = async () =>
  (await client.query<any>(anyApi.projects.listForWorkspace, { workspaceId })).map((p: any) => p._id);

/** A connected editor. `closed` gives the reason the server sent. */
async function open(projectId: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/yjs/${projectId}`);
  const doc = new Y.Doc();
  let reason: string | undefined;
  const closed = new Promise<string | undefined>((resolve) => ws.on('close', () => resolve(reason)));
  const joined = new Promise<void>((resolve) => {
    ws.on('message', (data: Buffer, isBinary) => {
      if (isBinary) return;
      const msg = JSON.parse(data.toString());
      if (msg.type === 'authError') reason = msg.reason;
      if (msg.type === 'authAck' || msg.type === 'authError') resolve();
    });
  });
  doc.on('update', (update: Uint8Array) =>
    ws.send(Buffer.concat([Buffer.from([YJS_WS_OP_UPDATE]), Buffer.from(update)])),
  );
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });
  ws.send(JSON.stringify({ type: 'auth', token, clientId: 'c', reqId: 1, syncVersion: SYNC_VERSION }));
  await joined;
  return { ws, closed, edit: (key: string) => doc.getMap('test').set(key, true), doc };
}

async function storedDoc(projectId: string): Promise<Y.Doc> {
  const ids = (
    await client.query<any>(anyApi.yjsUpdates.listIdsForProject, { projectId, syncVersion: SYNC_VERSION })
  ).map((r: any) => r._id);
  const bodies = await client.query<any>(anyApi.yjsUpdates.getBytes, { ids, syncVersion: SYNC_VERSION });
  const doc = new Y.Doc();
  for (const b of bodies) Y.applyUpdate(doc, new Uint8Array(b.bytes));
  return doc;
}

test('a deleted project leaves every list, cannot be opened or edited, and comes back the same', async () => {
  const id = await create('Checkout');
  const project = await client.query<any>(anyApi.projects.get, { projectId: id });
  await client.mutation(anyApi.projects.remove, { projectId: id });

  assert.ok(!(await live()).includes(id));
  const synced = await client.query<any>(anyApi.projects.listAllAccessible, { syncVersion: SYNC_VERSION });
  assert.ok(!synced.some((p: any) => p._id === id));
  assert.equal(await client.query(anyApi.projects.get, { projectId: id }), null);
  const shared = () =>
    client.query<any>(anyApi.play.getProjectByShareSlug, { shareSlug: project.shareSlug });
  assert.equal(await shared(), null);
  await assert.rejects(client.mutation(anyApi.projects.update, { projectId: id, name: 'Changed' }));
  const context = await backend.engine.runQuery<any>(
    'mcpWrite:_projectContext',
    { projectId: id, userId: (await client.query<any>(anyApi.users.me, {}))._id, write: true },
    internal,
  );
  assert.deepEqual(context, {
    ok: false,
    error: 'This project is in Trash. The user can restore it in Statecraft.',
  });
  assert.equal((await client.query<any>(anyApi.trash.forProject, { projectId: id })).name, 'Checkout');

  // The name is kept for a restore.
  const second = await client.query<any>(anyApi.projects.get, { projectId: await create('Checkout') });
  assert.notEqual(second.slug, project.slug);

  assert.equal((await restore([id])).restored, 1);
  assert.deepEqual(await client.query(anyApi.projects.get, { projectId: id }), project);
  assert.equal(await client.query(anyApi.trash.forProject, { projectId: id }), null);
  assert.ok(await shared());
});

test('undo restores the set, and leaves an item that was restored and deleted again', async () => {
  const ids = await Promise.all(Array.from({ length: 12 }, (_, i) => create(`Set ${i}`)));
  assert.equal((await move(ids, 'set-of-12')).moved, 12);
  await restore([ids[0]]);
  await move([ids[0]], 'again');

  // The same request sent twice deletes nothing more.
  await restore([ids[1]]);
  await move(ids, 'set-of-12');
  assert.ok((await live()).includes(ids[1]));

  assert.deepEqual(await undo('set-of-12'), { restored: 10, gone: 0, blocked: [] });
  const trash = await inTrash();
  assert.ok(trash.includes(ids[0]));
  assert.deepEqual(ids.filter((id) => trash.includes(id)), [ids[0]]);
});

test('undo restores the others when a component has another pending edit', async () => {
  const component = { source: 'component-import', componentContext: { designSystemId, componentName: 'Button', componentSourcePath: 'src/Button.tsx' } };
  const [older, newer, other] = [await create('Button'), await create('Button'), await create('Other')];
  await patch(older, component);
  await move([older, other], 'with-component');
  await patch(newer, component);

  assert.deepEqual(await undo('with-component'), { restored: 1, gone: 0, blocked: ['Button'] });
  assert.ok((await inTrash()).includes(older));
  await client.mutation(anyApi.projects.remove, { projectId: newer });
  assert.equal((await restore([older])).restored, 1);
});

test('undo counts projects that were deleted for good', async () => {
  const id = await create('Gone');
  await move([id], 'gone');
  await deleteForever([id]);
  assert.deepEqual(await undo('gone'), { restored: 0, gone: 1, blocked: [] });
});

test('people outside the workspace cannot use its Trash', async () => {
  const id = await create('Private');
  await move([id], 'private');
  const stranger = await insert('users', { name: 'Stranger', email: 'stranger@example.com' });
  const as = { identity: { subject: `${stranger}|none`, tokenIdentifier: `t|${stranger}`, issuer: 't' } as any };
  assert.deepEqual(await backend.engine.runQuery('trash:list', { workspaceId }, as), []);
  assert.equal(await backend.engine.runQuery('trash:forProject', { projectId: id }, as), null);
  await assert.rejects(backend.engine.runMutation('trash:restore', { projectIds: [id] }, as));
  await assert.rejects(backend.engine.runMutation('trash:undoBatch', { batchId: 'private' }, as));
  await assert.rejects(backend.engine.runMutation('trash:deleteForever', { projectIds: [id] }, as));

  // A viewer can look, and cannot change anything.
  await insert('workspaceMembers', { workspaceId, userId: stranger, role: 'viewer' });
  assert.equal((await backend.engine.runQuery<any[]>('trash:list', { workspaceId }, as)).length > 0, true);
  await assert.rejects(backend.engine.runMutation('trash:restore', { projectIds: [id] }, as));
  await assert.rejects(backend.engine.runMutation('trash:deleteForever', { projectIds: [id] }, as));
});

test('deleting cancels work in progress on the project', async () => {
  const id = await create('Busy');
  const userId = (await client.query<any>(anyApi.users.me, {}))._id;
  const now = Date.now();
  const repoSource = { kind: 'github', repo: 'example/app' };
  const base = { workspaceId, userId, status: 'queued', createdAt: now, updatedAt: now, repoSource };
  const proposal = await insert('runs', {
    ...base,
    kind: 'proposal',
    sourceProjectId: id,
    exportUnit: { kind: 'project' },
    framework: 'react',
    queuedUserPrompts: [],
  });
  const preview = await insert('runs', {
    ...base,
    kind: 'previewBuild',
    designSystemId,
    coveredComponents: [{ projectId: id, componentName: 'Button' }],
  });
  await move([id], 'busy');
  const status = Object.fromEntries((await rows('runs')).map((r) => [r._id, r.status]));
  for (const run of [proposal, preview]) {
    assert.ok(!['queued', 'running'].includes(status[run]), `${run} is ${status[run]}`);
  }
});

test('edits that arrive while a project is being deleted are there after a restore', async () => {
  for (let round = 0; round < 5; round++) {
    const id = await create(`Live ${round}`);
    const editor = await open(id);
    let sent = 0;
    for (; sent < 20; sent++) editor.edit(`k${sent}`);
    // A pong means the server has read everything sent before it.
    const pong = new Promise<void>((resolve) => {
      editor.ws.on('message', (d: Buffer, bin) => {
        if (!bin && JSON.parse(d.toString()).type === 'pong') resolve();
      });
    });
    editor.ws.send(JSON.stringify({ type: 'ping' }));
    await pong;
    // Start a save at a different moment in each round.
    if (round % 2) await new Promise((r) => setTimeout(r, 45 + round * 2));
    await move([id], `live-${round}`);
    assert.equal(await editor.closed, 'project_in_trash');

    const refused = await open(id);
    assert.equal(await refused.closed, 'project_in_trash');

    await restore([id]);
    assert.equal((await storedDoc(id)).getMap('test').size, sent);
    const back = await open(id);
    assert.equal(back.ws.readyState, WebSocket.OPEN);
    back.ws.close();
  }
});

test('an open editor keeps working after an undo, even if a save failed in between', async () => {
  const id = await create('Undone');
  const editor = await open(id);
  const engine = backend.engine as any;
  const run = engine.runMutation;
  let failures = 0;
  engine.runMutation = function (name: string, ...rest: unknown[]) {
    if (name === 'yjsUpdates:persistRoomFlush') {
      failures++;
      return Promise.reject(new Error('disk full'));
    }
    return run.call(this, name, ...rest);
  };
  const until = async (done: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 10_000; !(await done()); ) {
      assert.ok(Date.now() < end, 'timed out');
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  try {
    editor.edit('before');
    await until(() => failures > 0);
    const seen = failures;
    await move([id], 'undone');
    await until(() => failures > seen);
    editor.edit('during');
    await undo('undone');
  } finally {
    engine.runMutation = run;
  }
  editor.edit('after');
  await until(async () => (await storedDoc(id)).getMap('test').size === 3);
  assert.equal(editor.ws.readyState, WebSocket.OPEN);
  editor.ws.close();
});

test('deleting for good refuses a live project, removes its rows and records its last edit', async () => {
  const id = await create('Finished');
  await assert.rejects(deleteForever([id]));
  const userId = (await client.query<any>(anyApi.users.me, {}))._id;
  const thread = { projectId: id, userId, createdAt: 1 };
  const threadId = await insert('editorAgentThreads', { ...thread, title: 'T', updatedAt: 1 });
  await insert('editorAgentMessages', { ...thread, threadId, role: 'user', blocks: '[]' });
  await insert('stateRenderStatus', {
    projectId: id,
    stateId: 's',
    reportedAt: 1,
    reportedBy: userId,
    clientVersion: 't',
  });

  const editor = await open(id);
  editor.edit('last');
  await new Promise((r) => setTimeout(r, 5));
  await move([id], 'finished');
  await deleteForever([id]);
  assert.ok(['project_in_trash', 'project_deleted'].includes((await editor.closed) ?? ''));

  const record = (await rows('deletedProjects')).find((r) => r.projectId === id);
  const vector = Y.decodeStateVector(new Uint8Array(record.stateVector));
  assert.ok(vector.get(editor.doc.clientID), 'the record includes the last edit');

  for (const table of [
    'yjsUpdates', 'yjsUpdateBodies', 'projectSnapshots', 'projectImages', 'presence',
    'stateRenderStatus', 'editorAgentThreads', 'editorAgentMessages',
  ]) {
    const deadline = Date.now() + 3000;
    let left: any[];
    do left = (await rows(table)).filter((r) => r.projectId === id);
    while (left.length && Date.now() < deadline && (await new Promise((r) => setTimeout(r, 20)), true));
    assert.equal(left.length, 0, `${table} has ${left.length} rows left`);
  }
});

test('sync learns what happened to a project only if it can open the workspace', async () => {
  const states = async (by: BackendHttpClient, projectIds: string[]) =>
    by.query<any>(anyApi.sync.projectStates, { projectIds, syncVersion: SYNC_VERSION });
  const [liveId, trashed, deleted] = [await create('A'), await create('B'), await create('C')];
  const vector = Y.encodeStateVector(await storedDoc(deleted));
  await move([trashed, deleted], 'states');
  await deleteForever([deleted]);
  const ids = [liveId, trashed, deleted, 'nonsense'];
  const found = await states(client, ids);
  assert.deepEqual(found.map((r: any) => [r.id, r.state]), [
    [liveId, 'live'], [trashed, 'trash'], [deleted, 'deleted'], ['nonsense', 'unknown'],
  ]);
  assert.deepEqual(new Uint8Array(found[2].stateVector), vector);
  await assert.rejects(client.query(anyApi.sync.projectStates, { projectIds: ids }));
  await assert.rejects(states(new BackendHttpClient(`http://127.0.0.1:${port}`), ids));

  const member = (await rows('workspaceMembers')).find((m) => m.workspaceId === workspaceId);
  const other = await insert('users', { name: 'Other' });
  await patch(member._id, { userId: other });
  try {
    assert.ok((await states(client, ids)).every((r: any) => r.state === 'unknown' && !r.stateVector));
  } finally {
    await patch(member._id, { userId: member.userId });
  }
});
