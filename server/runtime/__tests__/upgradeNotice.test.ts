// The notice about version 1 projects, on the real backend.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BackendHttpClient } from '../browserClient.js';
import { anyApi } from '../server.js';

const ENV = {
  LOCAL_SINGLE_USER: '1',
  LOCAL_SIGNIN_SECRET: 'upgrade-notice-test-secret',
  AGENT_KEY_ENC_SECRET: 'upgrade-notice-test-enc-secret',
  STATECRAFT_HAS_V1_DATA: '1',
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

async function withBackend(
  hasV1Data: boolean,
  run: (user: BackendHttpClient, restart: () => Promise<unknown>) => Promise<void>,
): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-upgrade-'));
  const before = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  if (!hasV1Data) delete process.env.STATECRAFT_HAS_V1_DATA;
  const { startBackendServer } = await import('../../entry.js');
  const port = await freePort();
  const backend = await startBackendServer({
    dbPath: path.join(tmpDir, 'statecraft.sqlite3'),
    storageDir: path.join(tmpDir, 'storage'),
    port,
    adminSecret: 'upgrade-notice-admin-secret',
    backendOrigin: `http://127.0.0.1:${port}`,
    version: 'test-1.0.0',
  });
  try {
    const send = () => backend.runMutation('upgradeNotice:send', {});
    // The first start, before there is an account.
    await send();
    const user = new BackendHttpClient(`http://127.0.0.1:${port}`);
    const login = await user.action<any>(anyApi.auth.signIn, {
      provider: 'local-user',
      params: { secret: ENV.LOCAL_SIGNIN_SECRET },
    });
    user.setAuth(login.tokens.token);
    await user.mutation(anyApi.workspaces.ensurePersonal, {});
    await run(user, send);
  } finally {
    await backend.close();
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('someone with version 1 data is told once', async () => {
  await withBackend(true, async (user, restart) => {
    const list = () => user.query<any>(anyApi.notifications.listRecent, {});
    const [notice, ...rest] = await list();
    assert.equal(rest.length, 0);
    assert.equal(notice.kind, 'upgrade');
    assert.match(notice.body, /still saved as files in your sync folder/);
    await user.mutation(anyApi.notifications.markRead, { id: notice._id });
    await restart();
    assert.equal((await list()).length, 1);
    assert.equal(await user.query<any>(anyApi.notifications.unreadCount, {}), 0);
  });
});

test('a new install gets no notice', async () => {
  await withBackend(false, async (user, restart) => {
    await restart();
    assert.deepEqual(await user.query<any>(anyApi.notifications.listRecent, {}), []);
  });
});
