import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BackendHttpClient } from '../browserClient.js';
import { anyApi } from '../server.js';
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

test('full 163-module Statecraft backend boots on node:sqlite, signs in local-user, creates workspace + project, and serves HTTP actions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-fullstack-boot-'));
  const apiPort = await freePort();

  const prevLocalSingle = process.env.LOCAL_SINGLE_USER;
  const prevLocalSecret = process.env.LOCAL_SIGNIN_SECRET;
  const prevAgentSecret = process.env.AGENT_KEY_ENC_SECRET;
  process.env.LOCAL_SINGLE_USER = '1';
  process.env.LOCAL_SIGNIN_SECRET = 'boot-test-local-secret';
  process.env.AGENT_KEY_ENC_SECRET = 'boot-test-enc-secret';

  const { startBackendServer } = await import('../../entry.js');
  const backend = await startBackendServer({
    dbPath: path.join(tmpDir, 'statecraft.sqlite3'),
    storageDir: path.join(tmpDir, 'storage'),
    port: apiPort,
    adminSecret: 'boot-admin-secret',
    backendOrigin: `http://127.0.0.1:${apiPort}`,
    version: 'test-1.0.0',
  });

  try {
    // 1. Health endpoint
    const verRes = await fetch(`http://127.0.0.1:${apiPort}/version`);
    assert.equal(verRes.status, 200);

    // 2. HTTP action served directly on unified single port
    const docsRes = await fetch(
      `http://127.0.0.1:${apiPort}/api/agent-docs/sync-root`,
    );
    assert.equal(docsRes.status, 200);
    const docsJson = (await docsRes.json()) as { content: string };
    assert.ok(docsJson.content.length > 50);

    // 3. Sign in as local single user
    const client = new BackendHttpClient(`http://127.0.0.1:${apiPort}`);
    const login = await client.action<any>(anyApi.auth.signIn, {
      provider: 'local-user',
      params: { secret: 'boot-test-local-secret' },
    });
    assert.ok(login.tokens?.token);
    client.setAuth(login.tokens.token);

    // 4. Ensure personal workspace + create a project + verify Yjs seeded
    const wsId = await client.mutation<any>(
      anyApi.workspaces.ensurePersonal,
      {},
    );
    assert.equal(typeof wsId, 'string');

    const dsRes = await client.mutation<any>(anyApi.designSystems.create, {
      workspaceId: wsId,
      name: 'Test DS',
      slug: 'test-ds',
      yaml: 'name: Test DS\nscope: {}\n',
    });
    const dsId = typeof dsRes === 'string' ? dsRes : (dsRes._id ?? dsRes.id ?? dsRes.designSystemId);

    const projRes = await client.mutation<any>(anyApi.projects.create, {
      workspaceId: wsId,
      name: 'Transfer Flow',
      goal: 'Send money cleanly',
      description: 'End-to-end transfer flow',
      designSystemId: dsId,
      body: JSON.stringify({ states: [], transitions: [] }),
    });
    const projId = typeof projRes === 'string' ? projRes : (projRes._id ?? projRes.id ?? projRes.projectId);
    assert.equal(typeof projId, 'string');

    const metas = (await client.query(
      anyApi.yjsUpdates.listIdsForProject,
      { projectId: projId, syncVersion: SYNC_VERSION },
    )) as unknown[];
    assert.equal(metas.length, 1);
  } finally {
    await backend.close();
    if (prevLocalSingle === undefined) delete process.env.LOCAL_SINGLE_USER;
    else process.env.LOCAL_SINGLE_USER = prevLocalSingle;
    if (prevLocalSecret === undefined) delete process.env.LOCAL_SIGNIN_SECRET;
    else process.env.LOCAL_SIGNIN_SECRET = prevLocalSecret;
    if (prevAgentSecret === undefined) delete process.env.AGENT_KEY_ENC_SECRET;
    else process.env.AGENT_KEY_ENC_SECRET = prevAgentSecret;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
