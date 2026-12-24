// Version 2.0.1 and earlier must not read or write project content. These
// requests have the same shape as the ones those versions send.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { OLD_SYNC_CLIENT, SYNC_VERSION } from '../../../backend/lib/syncVersion.js';
import { BackendHttpClient } from '../browserClient.js';
import { anyApi } from '../server.js';

const ENV = {
  LOCAL_SINGLE_USER: '1',
  LOCAL_SIGNIN_SECRET: 'sync-version-test-secret',
  AGENT_KEY_ENC_SECRET: 'sync-version-test-enc-secret',
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

type Reply = { status: string; value?: any; errorData?: { hint?: string; message?: string } };

async function withProject(
  run: (t: {
    client: BackendHttpClient;
    projectId: string;
    call: (kind: string, fn: string, args: object, header?: string) => Promise<Reply>;
    room: (syncVersion?: number) => Promise<{ type: string; reason?: string }>;
  }) => Promise<void>,
): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-sync-version-'));
  const before = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  const { startBackendServer } = await import('../../entry.js');
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const backend = await startBackendServer({
    dbPath: path.join(tmpDir, 'statecraft.sqlite3'),
    storageDir: path.join(tmpDir, 'storage'),
    port,
    adminSecret: 'sync-version-admin-secret',
    backendOrigin: origin,
    version: 'test-1.0.0',
  });
  try {
    const client = new BackendHttpClient(origin);
    const login = await client.action<any>(anyApi.auth.signIn, {
      provider: 'local-user',
      params: { secret: ENV.LOCAL_SIGNIN_SECRET },
    });
    const token = login.tokens.token as string;
    client.setAuth(token);
    const workspaceId = await client.mutation<any>(anyApi.workspaces.ensurePersonal, {});
    const ds = await client.mutation<any>(anyApi.designSystems.create, {
      workspaceId,
      name: 'DS',
      slug: 'ds',
      yaml: 'name: DS\nscope: {}\n',
    });
    const project = await client.mutation<any>(anyApi.projects.create, {
      workspaceId,
      name: 'Checkout',
      goal: '',
      description: '',
      designSystemId: typeof ds === 'string' ? ds : (ds._id ?? ds.id ?? ds.designSystemId),
      body: JSON.stringify({ states: [], transitions: [] }),
    });
    const projectId =
      typeof project === 'string' ? project : (project._id ?? project.id ?? project.projectId);
    await run({
      client,
      projectId,
      call: async (kind, fn, args, header) => {
        const res = await fetch(`${origin}/api/${kind}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            ...(header ? { 'Backend-Client': header } : {}),
          },
          body: JSON.stringify({ path: fn, format: 'backend_encoded_json', args: [args] }),
        });
        return (await res.json()) as Reply;
      },
      room: (syncVersion) =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/api/yjs/${projectId}`);
          ws.on('error', reject);
          ws.on('open', () =>
            ws.send(JSON.stringify({ type: 'auth', token, clientId: 'c', reqId: 1, syncVersion })),
          );
          ws.on('message', (data, isBinary) => {
            if (isBinary) return;
            resolve(JSON.parse(data.toString()));
            ws.close();
          });
        }),
    });
  } finally {
    await backend.close();
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const update = () => {
  const doc = new Y.Doc();
  doc.getMap('meta').set('name', 'Edited');
  return { $bytes: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64') };
};

test('old sync is refused every call that reads or writes project content', async () => {
  await withProject(async ({ client, projectId, call, room }) => {
    const rows = async () =>
      (
        (await client.query(anyApi.yjsUpdates.listIdsForProject, {
          projectId,
          syncVersion: SYNC_VERSION,
        })) as { _id: string }[]
      ).map((r) => r._id);
    const before = await rows();
    assert.ok(before.length > 0);

    const calls: [string, string, object][] = [
      ['query', 'projects:listAllAccessible', {}],
      ['query', 'yjsUpdates:listIdsForProject', { projectId }],
      ['query', 'yjsUpdates:getBytes', { ids: before }],
      ['query', 'yjsUpdates:latestWatermarkForProject', { projectId }],
      ['mutation', 'yjsUpdates:append', { projectId, clientId: 'old', bytes: update() }],
      ['mutation', 'yjsUpdates:seedIfEmpty', { projectId, clientId: 'old', bytes: update() }],
    ];
    for (const [kind, fn, args] of calls) {
      const reply = await call(kind, fn, args, OLD_SYNC_CLIENT);
      assert.equal(reply.status, 'error', fn);
      assert.equal(reply.errorData?.hint, 'old-version', fn);
      assert.match(reply.errorData?.message ?? '', /^Update Statecraft on this computer\./, fn);
    }
    assert.deepEqual(await rows(), before, 'nothing was written');

    for (const version of [undefined, SYNC_VERSION - 1]) {
      const reply = await room(version);
      assert.equal(reply.type, 'authError');
      assert.equal(reply.reason, 'forbidden', 'the tab must not throw away unsent edits');
    }
    assert.equal((await room(SYNC_VERSION)).type, 'authAck');

    const current = await call(
      'query',
      'projects:listAllAccessible',
      { syncVersion: SYNC_VERSION },
      'rust-statecraft-3',
    );
    assert.equal(current.value.length, 1);
  });
});

test('a tab open since before the upgrade can still save its last edits', async () => {
  await withProject(async ({ projectId, call, client }) => {
    const args = { projectId, clientId: 'tab', bytes: update() };
    assert.equal((await call('mutation', 'yjsUpdates:append', args)).status, 'success');
    const metas = (await client.query(anyApi.yjsUpdates.listIdsForProject, {
      projectId,
      syncVersion: SYNC_VERSION,
    })) as { clientId: string }[];
    assert.equal(metas.at(-1)?.clientId, 'tab');
    // It can read nothing.
    const read = await call('query', 'yjsUpdates:listIdsForProject', { projectId });
    assert.equal(read.errorData?.hint, 'old-version');
  });
});

test('the person is told once, and not for an old browser tab', async () => {
  await withProject(async ({ client, call }) => {
    const notices = async () =>
      ((await client.query(anyApi.notifications.listRecent, {})) as any[]).filter(
        (n) => n.kind === 'oldSync',
      );
    await call('query', 'projects:listAllAccessible', {});
    assert.equal((await notices()).length, 0, 'a tab does not cause a notice');

    for (let i = 0; i < 5; i++) await call('query', 'projects:listAllAccessible', {}, OLD_SYNC_CLIENT);
    const [notice, ...rest] = await notices();
    assert.equal(rest.length, 0);
    assert.match(notice.title, /Syncing is paused on a computer/);

    // Dismissing it does not bring another one straight back.
    await client.mutation(anyApi.notifications.markRead, { id: notice._id });
    await call('query', 'projects:listAllAccessible', {}, OLD_SYNC_CLIENT);
    assert.equal((await notices()).length, 1);
  });
});

test('the server keeps 1 ID, and tells only a signed-in sync', async () => {
  await withProject(async ({ call }) => {
    const first = await call('query', 'sync:serverInfo', { syncVersion: SYNC_VERSION });
    const again = await call('query', 'sync:serverInfo', { syncVersion: SYNC_VERSION });
    assert.match(first.value.serverId, /^[0-9a-f-]{36}$/);
    assert.equal(again.value.serverId, first.value.serverId);
    const old = await call('query', 'sync:serverInfo', {});
    assert.equal(old.status, 'error');
  });
});

test('projects with the same name are numbered from 2', async () => {
  await withProject(async ({ client }) => {
    const workspaceId = await client.mutation<any>(anyApi.workspaces.ensurePersonal, {});
    const [ds] = await client.query<any>(anyApi.designSystems.listForWorkspace, { workspaceId });
    // `withProject` has already made the first one.
    for (let i = 0; i < 2; i++) {
      await client.mutation<any>(anyApi.projects.create, {
        workspaceId,
        name: 'Checkout',
        goal: '',
        description: '',
        designSystemId: ds._id,
        body: JSON.stringify({ states: [], transitions: [] }),
      });
    }
    const all = await client.query<any>(anyApi.projects.listAllAccessible, {
      syncVersion: SYNC_VERSION,
    });
    const slugs = all.map((p: { slug: string }) => p.slug).sort();
    assert.deepEqual(slugs, ['checkout', 'checkout-2', 'checkout-3']);
  });
});
