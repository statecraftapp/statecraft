import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLocalApi } from '../lib/localApi.mjs';

const ORIGIN = 'http://127.0.0.1:5999';
const SECRET = 'test-secret';

// Stands in for `statecraft`. `local manifest-slug` reads `slug:` from the
// file the way the Rust parser does for these simple cases. Every call is
// logged.
function fakeBin(logFile) {
  return `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[1] === 'manifest-slug') {
  const text = fs.readFileSync(args[args.indexOf('--manifest') + 1], 'utf8');
  const m = text.match(/^slug:\\s*(\\S+)\\s*$/m);
  console.log(JSON.stringify({ slug: m ? m[1] : null }));
  process.exit(0);
}
process.exit(2);
`;
}

async function call(port, body) {
  const res = await fetch(`http://127.0.0.1:${port}/local/machine/manifest-slug`, {
    method: 'POST',
    headers: { origin: ORIGIN, authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function setUp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-manifest-slug-')));
  const bin = path.join(dir, 'fake-statecraft');
  const logFile = path.join(dir, 'calls.log');
  fs.writeFileSync(logFile, '');
  fs.writeFileSync(bin, fakeBin(logFile), { mode: 0o755 });
  const api = createLocalApi({
    editorOrigin: ORIGIN,
    signInSecret: SECRET,
    convexUrl: 'http://127.0.0.1:1',
    bin,
    env: process.env,
    logsDir: dir,
    log: () => {},
  });
  const server = http.createServer((req, res) => {
    if (!api.handler(req, res)) {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await api.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const calls = () =>
    fs
      .readFileSync(logFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  return { port: server.address().port, dir, calls };
}

test('the slug comes from the manifest, not the folder name', async (t) => {
  const { port, dir, calls } = await setUp(t);
  const repo = path.join(dir, 'shadcn-ui');
  fs.mkdirSync(repo);
  const manifest = path.join(repo, 'statecraft.yaml');
  fs.writeFileSync(manifest, 'name: Vben\nslug: vben-shadcn-ui\n');
  const res = await call(port, { manifestPath: manifest });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json, { slug: 'vben-shadcn-ui' });
  assert.deepEqual(calls(), [['local', 'manifest-slug', '--manifest', manifest]]);
});

test('a manifest with no slug gives null', async (t) => {
  const { port, dir } = await setUp(t);
  const repo = path.join(dir, 'client');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'statecraft.yaml'), 'name: LibreChat\n');
  // A folder resolves to the statecraft.yaml inside it.
  const res = await call(port, { manifestPath: repo });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json, { slug: null });
});

test('paths that are not a manifest are refused before anything runs', async (t) => {
  const { port, dir, calls } = await setUp(t);
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'slug: x\n');
  for (const manifestPath of ['relative/statecraft.yaml', path.join(dir, 'notes.txt'), dir, 42]) {
    const res = await call(port, { manifestPath });
    assert.ok(res.status >= 400, `${manifestPath} gave ${res.status}`);
  }
  assert.ok(!calls().some((args) => args[1] === 'manifest-slug'), 'nothing ran');
});
