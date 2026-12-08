#!/usr/bin/env node
// Regenerates convex/_generated/ against a throwaway local backend, so
// codegen never needs a cloud deployment and never pushes to a shared one.
//
// Usage: node scripts/local/codegen.mjs
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { issueAdminKey } from './lib/adminKey.mjs';
import { ensureBackendBinary } from './lib/backendBinary.mjs';
import { waitForBackend } from './lib/convexApi.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const lock = JSON.parse(fs.readFileSync(path.join(here, 'backend.lock.json'), 'utf8'));
const exe = await ensureBackendBinary(path.join(os.homedir(), '.statecraft', 'local', 'bin'), lock, (m) =>
  process.stderr.write(`${m}\n`),
);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'statecraft-codegen-'));
const secret = randomBytes(32).toString('hex');
const port = await freePort();
const sitePort = await freePort();
const backend = spawn(
  exe,
  [
    '--interface', '127.0.0.1',
    '--port', String(port),
    '--site-proxy-port', String(sitePort),
    '--instance-name', 'statecraft-codegen',
    '--instance-secret', secret,
    '--local-storage', path.join(tmp, 'storage'),
    '--disable-beacon',
    path.join(tmp, 'db.sqlite3'),
  ],
  { cwd: tmp, stdio: 'ignore' },
);
try {
  const url = `http://127.0.0.1:${port}`;
  await waitForBackend(url);
  execFileSync('npx', ['convex', 'codegen', '--typecheck', 'disable'], {
    cwd: repo,
    stdio: 'inherit',
    env: {
      ...process.env,
      CONVEX_DEPLOYMENT: '',
      CONVEX_SELF_HOSTED_URL: url,
      CONVEX_SELF_HOSTED_ADMIN_KEY: issueAdminKey('statecraft-codegen', secret),
    },
  });
} finally {
  backend.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
}
