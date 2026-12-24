// Edits made in project files, sent to a real server.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { SYNC_VERSION } from '../../../backend/lib/syncVersion.js';
import { BackendHttpClient } from '../browserClient.js';
import { anyApi, internalQueryGeneric } from '../server.js';
import { v } from '../values.js';
import { YJS_WS_OP_UPDATE } from '../ydocRooms.js';

const ENV = {
  LOCAL_SINGLE_USER: '1',
  LOCAL_SIGNIN_SECRET: 'sync-edits-secret',
  AGENT_KEY_ENC_SECRET: 'sync-edits-enc-secret',
};
const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-sync-edits-'));
const hash = (code: string) => createHash('sha256').update(code).digest('hex');

let backend: Awaited<ReturnType<typeof import('../../entry.js').startBackendServer>>;
let client: BackendHttpClient;
let port: number;
let token: string;
let make: () => Promise<string>;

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
    adminSecret: 'sync-edits-admin-secret',
    backendOrigin: `http://127.0.0.1:${port}`,
    version: 'test-1.0.0',
  });
  backend.engine.registerFunction(
    'syncedits:versions',
    internalQueryGeneric({
      args: { projectId: v.string() },
      handler: async (ctx: any, { projectId }: any) =>
        (await ctx.db.query('frameVersions').collect()).filter((r: any) => r.projectId === projectId),
    }) as any,
  );
  client = new BackendHttpClient(`http://127.0.0.1:${port}`);
  const login = await client.action<any>(anyApi.auth.signIn, {
    provider: 'local-user',
    params: { secret: ENV.LOCAL_SIGNIN_SECRET },
  });
  token = login.tokens.token;
  client.setAuth(token);
  const workspaceId = await client.mutation<any>(anyApi.workspaces.ensurePersonal, {});
  const ds = await client.mutation<any>(anyApi.designSystems.create, {
    workspaceId,
    name: 'DS',
    slug: 'ds',
    yaml: 'name: DS\nscope: {}\n',
  });
  make = async () => {
    const p = await client.mutation<any>(anyApi.projects.create, {
      workspaceId,
      name: 'Checkout',
      goal: '',
      description: '',
      designSystemId: ds._id ?? ds,
      body: JSON.stringify({
        states: [{ id: 'a', name: 'Payment', nodes: [], code: '<p/>' }],
        transitions: [],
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

async function send(projectId: string, edits: object[], generation?: string, sentAt = Date.now()) {
  return client.mutation<any>(anyApi.sync.applyEdits, {
    projectId,
    syncVersion: SYNC_VERSION,
    generation: generation ?? (await log(projectId))[0]._id,
    sentAt,
    edits,
  });
}

async function stored(projectId: string): Promise<Y.Doc> {
  const ids = (await log(projectId)).map((r: any) => r._id);
  const rows = await client.query<any>(anyApi.yjsUpdates.getBytes, { ids, syncVersion: SYNC_VERSION });
  const doc = new Y.Doc();
  for (const row of rows) Y.applyUpdate(doc, new Uint8Array(row.bytes));
  return doc;
}
const codeOf = (doc: Y.Doc) => String((doc.getArray('states').get(0) as Y.Map<unknown>).get('code'));
const versions = (projectId: string) =>
  backend.engine.runQuery<any[]>('syncedits:versions', { projectId }, { allowInternal: true });
const edit = (code: string, base: string, fileTime = Date.now()) => ({
  kind: 'code',
  frameId: 'a',
  baseHash: hash(base),
  code,
  fileTime,
});

test('an applied edit reaches the log, and sending it again adds nothing', async () => {
  const id = await make();
  const first = await send(id, [edit('<b/>', '<p/>')]);
  assert.deepEqual(first.statuses, ['applied']);
  const doc = await stored(id);
  assert.equal(codeOf(doc), '<b/>');
  assert.deepEqual(new Uint8Array(first.stateVector), Y.encodeStateVector(doc));
  const rows = (await log(id)).length;
  assert.deepEqual((await send(id, [edit('<b/>', '<p/>')])).statuses, ['same']);
  assert.equal((await log(id)).length, rows);
});

test('an edit still in the live editor counts, and the older code is in the history once', async () => {
  const id = await make();
  const doc = await stored(id);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/yjs/${id}`);
  const ready = new Promise<void>((resolve) =>
    ws.on('message', (data: Buffer, bin) => {
      if (bin && data[0] === YJS_WS_OP_UPDATE) Y.applyUpdate(doc, data.subarray(1), 'remote');
      if (!bin && /"authAck"|"pong"/.test(data.toString())) resolve();
    }),
  );
  await new Promise((resolve) => ws.on('open', resolve));
  ws.send(JSON.stringify({ type: 'auth', token, clientId: 'c', reqId: 1, syncVersion: SYNC_VERSION }));
  await ready;
  doc.on('update', (u: Uint8Array, origin) => {
    if (origin !== 'remote') ws.send(Buffer.concat([Buffer.from([YJS_WS_OP_UPDATE]), Buffer.from(u)]));
  });
  const frame = doc.getArray('states').get(0) as Y.Map<unknown>;
  const typedAt = Date.now();
  doc.transact(() => {
    (frame.get('code') as Y.Text).insert(0, 'TYPED');
    frame.set('codeChangedAt', typedAt);
  });
  const pong = new Promise<void>((resolve) =>
    ws.on('message', (d: Buffer, bin) => !bin && /pong/.test(d.toString()) && resolve()),
  );
  ws.send(JSON.stringify({ type: 'ping' }));
  await pong;

  const older = edit('<old/>', '<p/>', typedAt - 60_000);
  assert.deepEqual((await send(id, [older])).statuses, ['keptApp']);
  assert.deepEqual((await send(id, [older])).statuses, ['keptApp']);
  assert.deepEqual((await versions(id)).map((r) => [r.code, r.source]), [['<old/>', 'file']]);

  assert.deepEqual((await send(id, [edit('<new/>', '<p/>', Date.now() + 1)])).statuses, ['keptFile']);
  assert.deepEqual((await versions(id)).map((r) => r.code), ['<old/>', 'TYPED<p/>']);
  const deadline = Date.now() + 3000;
  while (codeOf(doc) !== '<new/>' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.equal(codeOf(doc), '<new/>', 'the open editor gets the file edit');
  ws.close();
});

test('refuses old sync and files from before a reset, and accepts a project in Trash', async () => {
  const id = await make();
  await assert.rejects(
    client.mutation(anyApi.sync.applyEdits, { projectId: id, generation: null, sentAt: 0, edits: [] }),
  );
  const other = (await log(await make()))[0]._id;
  await assert.rejects(send(id, [edit('<b/>', '<p/>')], other), /stale-generation|CONFLICT|reset/i);
  await client.mutation(anyApi.projects.remove, { projectId: id });
  assert.deepEqual((await send(id, [edit('<b/>', '<p/>')])).statuses, ['applied']);
});

test('a person can read a replaced change and save the current one first', async () => {
  const id = await make();
  await send(id, [edit('<old/>', 'something else', 1000)]);
  const [listed] = await client.query<any>(anyApi.frames.listVersions, { projectId: id });
  assert.deepEqual([listed.name, listed.source, listed.replacedBy], ['Payment', 'file', 'newer']);
  assert.equal('code' in listed, false);
  const version = await client.query<any>(anyApi.frames.getVersion, { versionId: listed._id });
  assert.equal(version.code, '<old/>');

  for (let i = 0; i < 2; i++) {
    await client.mutation(anyApi.frames.saveVersion, { projectId: id, frameId: 'a' });
  }
  const saved = (await versions(id)).filter((r) => r.replacedBy === 'restore');
  assert.deepEqual(saved.map((r) => r.code), ['<p/>']);

  const stranger = new BackendHttpClient(`http://127.0.0.1:${port}`);
  assert.deepEqual(await stranger.query<any>(anyApi.frames.listVersions, { projectId: id }), []);
  assert.equal(await stranger.query<any>(anyApi.frames.getVersion, { versionId: listed._id }), null);
  await client.mutation(anyApi.projects.remove, { projectId: id });
  await client.mutation(anyApi.trash.deleteForever, { projectIds: [id] });
  assert.deepEqual(await versions(id), []);
});

test('compaction does not look like an older server', async () => {
  const id = await make();
  let code = '<p/>';
  let vector = new ArrayBuffer(0);
  for (let i = 0; i < 60; i++) {
    const next = `<p>${i}</p>`;
    vector = (await send(id, [edit(next, code)])).stateVector;
    code = next;
  }
  const rows = (await log(id)).length;
  await backend.engine.runMutation('yjsCompaction:compactProject', { projectId: id }, { allowInternal: true });
  assert.ok((await log(id)).length < rows);
  assert.deepEqual(Y.encodeStateVector(await stored(id)), new Uint8Array(vector));
});

test('the last change before the upgrade is known unless its row was merged', async () => {
  const { lastChangeBefore, COMPACTED } = await import('../../../backend/lib/yjsLog.js');
  const at = async (rows: { clientId: string; _creationTime: number }[]) => {
    const query = {
      withIndex: (_name: string, range: (q: unknown) => unknown) => {
        const q = { eq: () => q, lt: (_f: string, time: number) => void (rows = rows.filter((r) => r._creationTime < time)) };
        range(q);
        return query;
      },
      order: () => query,
      first: async () => rows.at(-1) ?? null,
    };
    return lastChangeBefore({ db: { query: () => query } } as never, 'p' as never, 100);
  };
  assert.equal(await at([{ clientId: COMPACTED, _creationTime: 10 }, { clientId: 'app', _creationTime: 60 }, { clientId: 'app', _creationTime: 140 }]), 60);
  assert.equal(await at([{ clientId: COMPACTED, _creationTime: 10 }, { clientId: 'app', _creationTime: 140 }]), 100);
  assert.equal(await at([]), 100);
});
