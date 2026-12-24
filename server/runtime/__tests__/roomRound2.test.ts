// Round 2 adversarial regressions: binary Yjs rooms (R2-C1, R2-H1, R2-H2,
// R2-H3, R2-L5), action identity revocation (R2-L4), and engine edge cases
// (R2-M1, R2-M3, R2-M4, R2-L1, R2-L2, R2-L3). Room tests boot the real
// 163-module backend so the Backend functions they exercise are the real ones.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { v } from '../values.js';
import {
  actionGeneric,
  anyApi,
  defineSchema,
  defineTable,
  internalMutationGeneric,
  mutationGeneric,
  paginationOptsValidator,
  queryGeneric,
} from '../server.js';
import { StatecraftSqliteEngine } from '../sqliteEngine.js';
import { StatecraftHttpBackend } from '../httpServer.js';
import { BackendClient, BackendHttpClient } from '../browserClient.js';
import { YJS_WS_OP_SYNC_STEP_1, YJS_WS_OP_UPDATE } from '../ydocRooms.js';
import { appendYjsRow, deleteYjsMetasForProject } from '../../../backend/lib/yjsLog.js';
import { SYNC_VERSION } from '../../../backend/lib/syncVersion.js';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitFor(cond: () => boolean, label: string, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function toBuffer(u8: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return copy.buffer;
}

interface Booted {
  backend: Awaited<ReturnType<typeof import('../../entry.js').startBackendServer>>;
  url: string;
  token: string;
  client: BackendHttpClient;
  wsId: string;
  dsId: string;
  cleanup: () => Promise<void>;
}

async function boot(): Promise<Booted> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-r2-rooms-'));
  const port = await freePort();
  const prev = {
    LOCAL_SINGLE_USER: process.env.LOCAL_SINGLE_USER,
    LOCAL_SIGNIN_SECRET: process.env.LOCAL_SIGNIN_SECRET,
    AGENT_KEY_ENC_SECRET: process.env.AGENT_KEY_ENC_SECRET,
  };
  process.env.LOCAL_SINGLE_USER = '1';
  process.env.LOCAL_SIGNIN_SECRET = 'r2-local-secret';
  process.env.AGENT_KEY_ENC_SECRET = 'r2-enc-secret';

  const { startBackendServer } = await import('../../entry.js');
  const backend = await startBackendServer({
    dbPath: path.join(tmpDir, 'statecraft.sqlite3'),
    storageDir: path.join(tmpDir, 'storage'),
    port,
    adminSecret: 'r2-admin-secret',
    backendOrigin: `http://127.0.0.1:${port}`,
    version: 'r2-test',
  });
  const url = `http://127.0.0.1:${port}`;
  const client = new BackendHttpClient(url);
  const login = await client.action<any>(anyApi.auth.signIn, {
    provider: 'local-user',
    params: { secret: 'r2-local-secret' },
  });
  const token = login.tokens.token as string;
  client.setAuth(token);
  const wsId = await client.mutation<any>(anyApi.workspaces.ensurePersonal, {});
  const dsRes = await client.mutation<any>(anyApi.designSystems.create, {
    workspaceId: wsId,
    name: 'R2 DS',
    slug: 'r2-ds',
    yaml: 'name: R2 DS\nscope: {}\n',
  });
  const dsId = typeof dsRes === 'string' ? dsRes : (dsRes._id ?? dsRes.id ?? dsRes.designSystemId);

  // Test-only functions: simulate a framework rebase, membership removal and
  // project deletion exactly as server code does them.
  backend.engine.registerFunction(
    'r2test:rebase',
    internalMutationGeneric({
      args: { projectId: v.string(), bytes: v.bytes() },
      handler: async (ctx: any, { projectId, bytes }: any) => {
        await deleteYjsMetasForProject(ctx, projectId);
        await appendYjsRow(ctx, { projectId, clientId: 'rebase', bytes, kind: 'snapshot' });
      },
    }) as any,
  );
  backend.engine.registerFunction(
    'r2test:externalAppend',
    internalMutationGeneric({
      args: { projectId: v.string(), bytes: v.bytes() },
      handler: async (ctx: any, { projectId, bytes }: any) => {
        await appendYjsRow(ctx, { projectId, clientId: 'mcp-writer', bytes, kind: 'update' });
      },
    }) as any,
  );
  backend.engine.registerFunction(
    'r2test:removeMembers',
    internalMutationGeneric({
      args: { workspaceId: v.string() },
      handler: async (ctx: any, { workspaceId }: any) => {
        const rows = await ctx.db
          .query('workspaceMembers')
          .withIndex('by_workspace_user', (q: any) => q.eq('workspaceId', workspaceId))
          .collect();
        for (const r of rows) await ctx.db.delete(r._id);
      },
    }) as any,
  );
  backend.engine.registerFunction(
    'r2test:deleteProject',
    internalMutationGeneric({
      args: { projectId: v.string() },
      handler: async (ctx: any, { projectId }: any) => {
        await ctx.db.delete(projectId);
      },
    }) as any,
  );

  return {
    backend,
    url,
    token,
    client,
    wsId,
    dsId,
    cleanup: async () => {
      await backend.close();
      for (const [k, val] of Object.entries(prev)) {
        if (val === undefined) delete process.env[k];
        else process.env[k] = val;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

async function createProject(b: Booted, name: string): Promise<string> {
  const res = await b.client.mutation<any>(anyApi.projects.create, {
    workspaceId: b.wsId,
    name,
    goal: 'r2',
    description: 'r2',
    designSystemId: b.dsId,
    body: JSON.stringify({ states: [], transitions: [] }),
  });
  return typeof res === 'string' ? res : (res._id ?? res.id ?? res.projectId);
}

/** Read a project's content straight from the persisted SQLite log over HTTP. */
async function readPersistedStates(b: Booted, projectId: string): Promise<{
  states: unknown[];
  generation: string | null;
  rowCount: number;
}> {
  const metas = (await b.client.query(anyApi.yjsUpdates.listIdsForProject, {
    projectId,
    syncVersion: SYNC_VERSION,
  })) as Array<{ _id: string; _creationTime: number }>;
  const rows = metas.length
    ? ((await b.client.query(anyApi.yjsUpdates.getBytes, {
        ids: metas.map((m) => m._id),
        syncVersion: SYNC_VERSION,
      })) as Array<{ _id: string; bytes: ArrayBuffer }>)
    : [];
  const doc = new Y.Doc();
  const byId = new Map(rows.map((r) => [r._id, r.bytes]));
  for (const m of metas) {
    const bytes = byId.get(m._id);
    if (bytes) Y.applyUpdate(doc, new Uint8Array(bytes));
  }
  const states = doc.getArray('states').toArray();
  doc.destroy();
  return { states, generation: metas[0]?._id ?? null, rowCount: metas.length };
}

interface Peer {
  doc: Y.Doc;
  ws: WebSocket;
  controls: Array<Record<string, any>>;
  closeCode: Promise<number>;
  closed: () => boolean;
}

/** A room peer that behaves like the browser hook and the Rust client. */
async function connectPeer(
  b: Booted,
  projectId: string,
  opts: { generation?: string | null; doc?: Y.Doc } = {},
): Promise<Peer> {
  const doc = opts.doc ?? new Y.Doc();
  const ws = new WebSocket(`${b.url.replace('http://', 'ws://')}/api/yjs/${projectId}`);
  const controls: Array<Record<string, any>> = [];
  let isClosed = false;
  const closeCode = new Promise<number>((resolve) => {
    ws.once('close', (code) => {
      isClosed = true;
      resolve(code);
    });
  });
  await new Promise<void>((res, rej) => {
    ws.once('open', () => res());
    ws.once('error', rej);
  });
  ws.on('message', (raw, isBinary) => {
    if (!isBinary) {
      const msg = JSON.parse(raw.toString());
      controls.push(msg);
      if (msg.type === 'authAck') {
        const sv = Y.encodeStateVector(doc);
        const step1 = new Uint8Array(1 + sv.byteLength);
        step1[0] = YJS_WS_OP_SYNC_STEP_1;
        step1.set(sv, 1);
        ws.send(step1, { binary: true });
      }
      return;
    }
    const buf = Buffer.isBuffer(raw)
      ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
      : new Uint8Array(raw as ArrayBuffer);
    if (buf[0] === YJS_WS_OP_SYNC_STEP_1) {
      const diff = Y.encodeStateAsUpdate(doc, buf.subarray(1));
      if (diff.byteLength > 0) {
        const out = new Uint8Array(1 + diff.byteLength);
        out[0] = YJS_WS_OP_UPDATE;
        out.set(diff, 1);
        ws.send(out, { binary: true });
      }
    } else if (buf[0] === YJS_WS_OP_UPDATE) {
      Y.applyUpdate(doc, buf.subarray(1), 'remote');
    }
  });
  doc.on('update', (u: Uint8Array, origin: unknown) => {
    if (origin === 'remote') return;
    const out = new Uint8Array(1 + u.byteLength);
    out[0] = YJS_WS_OP_UPDATE;
    out.set(u, 1);
    if (ws.readyState === WebSocket.OPEN) ws.send(out, { binary: true });
  });
  ws.send(
    JSON.stringify({
      type: 'auth',
      syncVersion: SYNC_VERSION,
      token: b.token,
      clientId: 'r2-peer',
      ...(opts.generation !== undefined ? { generation: opts.generation } : {}),
    }),
  );
  await waitFor(
    () => controls.some((c) => ['authAck', 'authError', 'reset'].includes(c.type)) || isClosed,
    'room auth reply',
  );
  return { doc, ws, controls, closeCode, closed: () => isClosed };
}

test('R2-H2, R2-H3: self flushes read nothing back, SQLite readers see unflushed edits, external appends reach peers', async () => {
  const b = await boot();
  try {
    const projectId = await createProject(b, 'R2 Flush');
    const engine = b.backend.engine;
    const roomLogCalls: Array<{ since?: number; exclude?: string; rows: number }> = [];
    const origRunQuery = engine.runQuery.bind(engine);
    (engine as any).runQuery = async (ref: any, args: any, opts: any) => {
      const out = await origRunQuery(ref, args, opts);
      if (ref === 'yjsUpdates:readRoomLog') {
        roomLogCalls.push({
          since: args?.since,
          exclude: args?.excludeClientId,
          rows: (out as any).rows.length,
        });
      }
      return out;
    };

    const { generation } = await readPersistedStates(b, projectId);
    const peer = await connectPeer(b, projectId, { generation });
    assert.equal(peer.controls[0]?.type, 'authAck');
    const hydrationCalls = roomLogCalls.length;
    assert.equal(hydrationCalls, 1, 'hydration reads the log exactly once');

    // R2-H3: an edit still inside the flush window is visible to an HTTP reader.
    peer.doc.getArray('states').push(['unflushed-edit']);
    await waitFor(() => b.backend.ydocRooms.hasPendingEdits(projectId), 'edit reaches the room');
    const seen = await readPersistedStates(b, projectId);
    assert.ok(seen.states.includes('unflushed-edit'), 'reader saw the edit held in memory');

    // R2-H2: further edits are flushed without ever re-reading the project's
    // bytes; sync reads after hydration are incremental and skip own rows.
    for (let i = 0; i < 5; i++) {
      peer.doc.getArray('states').push([`edit-${i}`]);
      await new Promise((r) => setTimeout(r, 70));
    }
    await waitFor(() => !b.backend.ydocRooms.hasPendingEdits(projectId), 'flushes settle');
    await new Promise((r) => setTimeout(r, 30));
    const after = roomLogCalls.slice(hydrationCalls);
    assert.ok(after.length >= 1);
    for (const call of after) {
      assert.ok(typeof call.since === 'number' && call.since > 0, 'sync read is incremental');
      assert.ok(call.exclude?.startsWith('ydoc-room:'), 'sync read excludes own rows');
      assert.equal(call.rows, 0, 'no bytes read back for own flushes');
    }

    // External server-side append (mcpWrite, worker import) reaches the peer.
    const ext = new Y.Doc();
    Y.applyUpdate(ext, Y.encodeStateAsUpdate(peer.doc));
    const before = Y.encodeStateVector(ext);
    ext.getArray('states').push(['from-server-writer']);
    await b.backend.runMutation('r2test:externalAppend', {
      projectId,
      bytes: toBuffer(Y.encodeStateAsUpdate(ext, before)),
    });
    await waitFor(
      () => peer.doc.getArray('states').toArray().includes('from-server-writer'),
      'external append reaches the peer',
    );
    peer.ws.close();
  } finally {
    await b.cleanup();
  }
});

test('R2-C1: a rebase under an open room is never undone by connected, reconnecting, or HTTP clients', async () => {
  const b = await boot();
  try {
    const projectId = await createProject(b, 'R2 Rebase');
    const { generation: oldGeneration } = await readPersistedStates(b, projectId);
    const peer = await connectPeer(b, projectId, { generation: oldGeneration });
    assert.equal(peer.controls[0]?.type, 'authAck');
    peer.doc.getArray('states').push(['react-initial-1', 'react-initial-2']);
    await waitFor(() => !b.backend.ydocRooms.hasPendingEdits(projectId), 'initial flush');

    // An edit still unflushed when the rebase lands.
    peer.doc.getArray('states').push(['react-unflushed-3']);
    await waitFor(() => b.backend.ydocRooms.hasPendingEdits(projectId), 'unflushed edit queued');

    const seed = new Y.Doc();
    seed.getArray('states').push(['vue-clean-starter']);
    await b.backend.runMutation('r2test:rebase', {
      projectId,
      bytes: toBuffer(Y.encodeStateAsUpdate(seed)),
    });

    // The connected peer is told to rebuild and is disconnected.
    assert.equal(await peer.closeCode, 4000);
    assert.ok(peer.controls.some((c) => c.type === 'reset'));

    // A stale client reconnecting with its old doc and generation is refused.
    const again = await connectPeer(b, projectId, { generation: oldGeneration, doc: peer.doc });
    assert.ok(again.controls.some((c) => c.type === 'reset'));
    assert.equal(await again.closeCode, 4000);

    // The HTTP fallback path refuses appends from the old generation too.
    await assert.rejects(
      () =>
        b.client.mutation(anyApi.yjsUpdates.append, {
          projectId,
          clientId: 'stale-tab',
          bytes: toBuffer(Y.encodeStateAsUpdate(peer.doc)),
          generation: oldGeneration,
          syncVersion: SYNC_VERSION,
        }),
      /stale-generation/,
    );

    await new Promise((r) => setTimeout(r, 150));
    const persisted = await readPersistedStates(b, projectId);
    assert.deepEqual(persisted.states, ['vue-clean-starter']);
    assert.notEqual(persisted.generation, oldGeneration);

    // A client rebuilt from the new log syncs normally.
    const fresh = await connectPeer(b, projectId, { generation: persisted.generation });
    assert.equal(fresh.controls[0]?.type, 'authAck');
    await waitFor(
      () => fresh.doc.getArray('states').length === 1,
      'rebuilt peer receives the new log',
    );
    assert.deepEqual(fresh.doc.getArray('states').toArray(), ['vue-clean-starter']);
    fresh.ws.close();
  } finally {
    await b.cleanup();
  }
});

test('R2-H1, R2-L4: deleted projects and removed members lose room access live; revoked sessions stop acting mid-action', async () => {
  const b = await boot();
  try {
    const projectA = await createProject(b, 'R2 Access A');
    const projectB = await createProject(b, 'R2 Access B');
    const peerA = await connectPeer(b, projectA, {});
    const peerB = await connectPeer(b, projectB, {});
    assert.equal(peerA.controls[0]?.type, 'authAck');
    assert.equal(peerB.controls[0]?.type, 'authAck');

    // Project deleted: its peers are kicked.
    await b.backend.runMutation('r2test:deleteProject', { projectId: projectB });
    assert.equal(await peerB.closeCode, 4003);
    assert.ok(peerB.controls.some((c) => c.type === 'authError' && c.reason === 'project_deleted'));

    // Membership removed: the remaining peer is kicked and cannot rejoin.
    await b.backend.runMutation('r2test:removeMembers', { workspaceId: b.wsId });
    assert.equal(await peerA.closeCode, 4003);
    assert.ok(peerA.controls.some((c) => c.type === 'authError' && c.reason === 'forbidden'));
    const rejoin = await connectPeer(b, projectA, {});
    assert.ok(rejoin.controls.some((c) => c.type === 'authError' && c.reason === 'forbidden'));

    // R2-L4: an action that outlives its session stops seeing the identity.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    b.backend.engine.registerFunction(
      'r2test:identityAcrossGate',
      actionGeneric({
        args: {},
        handler: async (ctx: any) => {
          const before = (await ctx.auth.getUserIdentity())?.subject ?? null;
          await gate;
          const after = (await ctx.auth.getUserIdentity())?.subject ?? null;
          return { before, after };
        },
      }) as any,
    );
    const pending = b.client.action<any>('r2test:identityAcrossGate' as any, {});
    await new Promise((r) => setTimeout(r, 30));
    await b.client.action(anyApi.auth.signOut, {});
    release();
    const result = await pending;
    assert.equal(typeof result.before, 'string');
    assert.equal(result.after, null);
  } finally {
    await b.cleanup();
  }
});

test('R2-M1, R2-M4, R2-L1, R2-L2, R2-L3: sweep locking, cursor validation, full-value byte indexes, -0/+0 order, reserved keys', async () => {
  const schema = defineSchema(
    {
      presence: defineTable({ projectId: v.string(), lastSeen: v.number() }).index(
        'by_project',
        ['projectId'],
      ),
      files: defineTable({ label: v.string(), key: v.bytes(), payload: v.optional(v.bytes()) }).index(
        'by_key',
        ['key'],
      ),
      nums: defineTable({ label: v.string(), n: v.number() }).index('by_n', ['n']),
      loose: defineTable({ meta: v.any() }),
    },
    { schemaValidation: false },
  );
  const engine = new StatecraftSqliteEngine({
    schema,
    modules: {
      t: {
        seedPresence: mutationGeneric({
          args: { lastSeen: v.number() },
          handler: async (ctx, { lastSeen }) => ctx.db.insert('presence', { projectId: 'p', lastSeen }),
        }),
        countPresence: queryGeneric({
          args: {},
          handler: async (ctx) => (await ctx.db.query('presence').collect()).length,
        }),
        slowFail: mutationGeneric({
          args: {},
          handler: async (ctx) => {
            await ctx.db.insert('presence', { projectId: 'p', lastSeen: Date.now() });
            await new Promise((r) => setTimeout(r, 40));
            throw new Error('boom-rollback');
          },
        }),
        insertFile: mutationGeneric({
          args: { label: v.string(), key: v.bytes(), payload: v.optional(v.bytes()) },
          handler: async (ctx, args) => ctx.db.insert('files', args),
        }),
        filesByKey: queryGeneric({
          args: { op: v.string(), key: v.bytes() },
          handler: async (ctx, { op, key }) => {
            const rows = await ctx.db
              .query('files')
              .withIndex('by_key', (q: any) => (op === 'eq' ? q.eq('key', key) : q.gt('key', key)))
              .collect();
            return rows.map((r) => r.label);
          },
        }),
        filesOrdered: queryGeneric({
          args: {},
          handler: async (ctx) =>
            (await ctx.db.query('files').withIndex('by_key').collect()).map((r) => r.label),
        }),
        insertNum: mutationGeneric({
          args: { label: v.string(), n: v.number() },
          handler: async (ctx, args) => ctx.db.insert('nums', args),
        }),
        numsOrdered: queryGeneric({
          args: {},
          handler: async (ctx) =>
            (await ctx.db.query('nums').withIndex('by_n').collect()).map((r) => r.label),
        }),
        numsGtNegZero: queryGeneric({
          args: {},
          handler: async (ctx) =>
            (await ctx.db.query('nums').withIndex('by_n', (q) => q.gt('n', -0)).collect()).map(
              (r) => r.label,
            ),
        }),
        numsFilterEq: queryGeneric({
          args: { n: v.number() },
          handler: async (ctx, { n }) =>
            (await ctx.db
              .query('nums')
              .filter((q) => q.eq(q.field('n'), n))
              .collect()).map((r) => r.label),
        }),
        page: queryGeneric({
          args: { opts: paginationOptsValidator },
          handler: async (ctx, { opts }) => ctx.db.query('nums').withIndex('by_n').paginate(opts),
        }),
        insertLoose: mutationGeneric({
          args: { meta: v.any() },
          handler: async (ctx, { meta }) => ctx.db.insert('loose', { meta }),
        }),
      },
    },
  });
  try {
    // R2-M1: the sweep waits for an in-flight mutation instead of joining
    // (and being rolled back with) its transaction.
    await engine.runMutation('t:seedPresence', { lastSeen: Date.now() - 10 * 60_000 });
    const failing = engine.runMutation('t:slowFail', {}).catch((e: Error) => e.message);
    await new Promise((r) => setTimeout(r, 5));
    const swept = await engine.sweepExpiredEphemeralPresence();
    assert.equal(await failing, 'boom-rollback');
    assert.equal(swept, 1);
    assert.equal(await engine.runQuery('t:countPresence', {}), 0);

    // R2-L1: large byte values at an indexed path compare by full value.
    const big = (tail: number) => {
      const u8 = new Uint8Array(2048);
      u8.fill(7, 0, 64);
      u8[100] = tail;
      return u8.buffer;
    };
    const prefix64 = new Uint8Array(64).fill(7).buffer;
    await engine.runMutation('t:insertFile', { label: 'small64', key: prefix64 });
    await engine.runMutation('t:insertFile', { label: 'bigB', key: big(9) });
    await engine.runMutation('t:insertFile', {
      label: 'bigA',
      key: big(3),
      payload: new Uint8Array(4096).fill(1).buffer,
    });
    assert.deepEqual(await engine.runQuery('t:filesByKey', { op: 'eq', key: big(3) }), ['bigA']);
    assert.deepEqual(await engine.runQuery('t:filesByKey', { op: 'gt', key: big(3) }), ['bigB']);
    assert.deepEqual(await engine.runQuery('t:filesOrdered', {}), ['small64', 'bigA', 'bigB']);
    const sidecars = engine.readerDb
      .prepare(`SELECT COUNT(*) AS c FROM "_doc_blobs" WHERE tableName = 'files'`)
      .get() as { c: number };
    assert.equal(sidecars.c, 1, 'only the non-indexed payload moves to the sidecar');

    // R2-L2: IEEE-754 total order, -0 < +0, the same in indexes and filters.
    for (const [label, n] of [['neg', -1], ['nzero', -0], ['pzero', 0], ['pos', 1]] as const) {
      await engine.runMutation('t:insertNum', { label, n });
    }
    assert.deepEqual(await engine.runQuery('t:numsOrdered', {}), ['neg', 'nzero', 'pzero', 'pos']);
    assert.deepEqual(await engine.runQuery('t:numsGtNegZero', {}), ['pzero', 'pos']);
    assert.deepEqual(await engine.runQuery('t:numsFilterEq', { n: -0 }), ['nzero']);
    assert.deepEqual(await engine.runQuery('t:numsFilterEq', { n: 0 }), ['pzero']);

    // R2-M4: cursors are validated; legacy offset cursors restart once.
    await assert.rejects(
      () => engine.runQuery('t:page', { opts: { cursor: 'sc_ks:not-json!!', numItems: 2 } }),
      /InvalidCursor/,
    );
    await assert.rejects(
      () => engine.runQuery('t:page', { opts: { cursor: 'garbage', numItems: 2 } }),
      /InvalidCursor/,
    );
    const legacy = await engine.runQuery<any>('t:page', {
      opts: { cursor: 'sc_ofs:3', numItems: 2 },
    });
    assert.deepEqual(legacy.page.map((r: any) => r.label), ['neg', 'nzero']);

    // R2-L3: `$`-prefixed field names are rejected even without schema validation.
    await assert.rejects(
      () => engine.runMutation('t:insertLoose', { meta: { $bytes: 'aa', $blob: 77 } }),
      /reserved/,
    );
  } finally {
    await engine.close();
  }
});

test('R2-M3: storage deletes from actions and scheduler writes reach reactive subscribers', async () => {
  const schema = defineSchema({ notes: defineTable({ text: v.string() }) });
  const engine = new StatecraftSqliteEngine({
    schema,
    modules: {
      s: {
        store: actionGeneric({
          args: {},
          handler: async (ctx) => ctx.storage.store(new Blob(['hello'])),
        }),
        remove: actionGeneric({
          args: { id: v.id('_storage') },
          handler: async (ctx, { id }) => {
            await ctx.storage.delete(id);
          },
        }),
        url: queryGeneric({
          args: { id: v.id('_storage') },
          handler: async (ctx, { id }) => ctx.storage.getUrl(id),
        }),
        schedule: mutationGeneric({
          args: {},
          handler: async (ctx) => {
            await ctx.scheduler.runAfter(60_000, 's:noop' as any, {});
          },
        }),
        noop: mutationGeneric({ args: {}, handler: async () => null }),
        jobCount: queryGeneric({
          args: {},
          handler: async (ctx) => (await ctx.db.system.query('_scheduled_functions').collect()).length,
        }),
      },
    },
  });
  const backend = new StatecraftHttpBackend({ engine, verifyJwt: async () => null });
  const server = http.createServer();
  backend.attachToServer(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const client = new BackendClient(url, { webSocketConstructor: WebSocket as any });
  try {
    const id = await engine.runAction<string>('s:store', {});
    const urls: Array<string | null> = [];
    const unsubUrl = client.onUpdate('s:url' as any, { id } as any, (val: any) => urls.push(val));
    await waitFor(() => urls.length === 1, 'initial storage url');
    assert.equal(typeof urls[0], 'string');
    await engine.runAction('s:remove', { id });
    await waitFor(() => urls[urls.length - 1] === null, 'url becomes null after action delete');
    unsubUrl();

    const counts: number[] = [];
    const unsubJobs = client.onUpdate('s:jobCount' as any, {} as any, (val: any) => counts.push(val));
    await waitFor(() => counts.length === 1, 'initial job count');
    await engine.runMutation('s:schedule', {});
    await waitFor(() => counts[counts.length - 1] === counts[0]! + 1, 'job count updates live');
    unsubJobs();
  } finally {
    await client.close();
    backend.close();
    await new Promise<void>((r) => server.close(() => r()));
    await engine.close();
  }
});
