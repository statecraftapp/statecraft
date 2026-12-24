import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLocalApi } from '../lib/localApi.mjs';

const ORIGIN = 'http://127.0.0.1:5999';
const SECRET = 'test-secret';

// Stands in for `statecraft`, so these tests check the local API's own work:
// which file it passes to the CLI and that it returns the CLI's answer.
// Reading `slug:` is done in Rust and tested there (`manifest::read_slug`).
// `local manifest-slug` prints the answer in FAKE_SLUG_ANSWER. Every call is
// logged.
function fakeBin(logFile) {
  return `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[1] === 'manifest-slug') {
  console.log(process.env.FAKE_SLUG_ANSWER);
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

async function setUp(t, answer = { slug: null }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-manifest-slug-')));
  const bin = path.join(dir, 'fake-statecraft');
  const logFile = path.join(dir, 'calls.log');
  fs.writeFileSync(logFile, '');
  fs.writeFileSync(bin, fakeBin(logFile), { mode: 0o755 });
  const api = createLocalApi({
    editorOrigin: ORIGIN,
    signInSecret: SECRET,
    backendUrl: 'http://127.0.0.1:1',
    bin,
    env: { ...process.env, FAKE_SLUG_ANSWER: JSON.stringify(answer) },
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

test('the local API asks the CLI about the chosen manifest and returns its slug', async (t) => {
  const { port, dir, calls } = await setUp(t, { slug: 'vben-shadcn-ui' });
  const repo = path.join(dir, 'shadcn-ui');
  fs.mkdirSync(repo);
  const manifest = path.join(repo, 'statecraft.yaml');
  fs.writeFileSync(manifest, 'name: Vben\nslug: vben-shadcn-ui\n');
  const res = await call(port, { manifestPath: manifest });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json, { slug: 'vben-shadcn-ui' });
  assert.deepEqual(calls(), [['local', 'manifest-slug', '--manifest', manifest]]);
});

test('a folder resolves to the statecraft.yaml inside it, and a null slug is passed on', async (t) => {
  const { port, dir, calls } = await setUp(t, { slug: null });
  const repo = path.join(dir, 'client');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'statecraft.yaml'), 'name: LibreChat\n');
  const res = await call(port, { manifestPath: repo });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json, { slug: null });
  assert.deepEqual(calls(), [['local', 'manifest-slug', '--manifest', path.join(repo, 'statecraft.yaml')]]);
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
