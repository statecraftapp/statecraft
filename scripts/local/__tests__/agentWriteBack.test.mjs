import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLocalApi } from '../lib/localApi.mjs';

const ORIGIN = 'http://127.0.0.1:5998';
const SECRET = 'test-secret';

// Stands in for `statecraft local run-agent` on a code handoff to a local
// folder. It reports a running snapshot, then lists its changes in
// `writeBack`, and records each line it reads on standard input.
function fakeAgentScript() {
  return `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const runId = process.argv[process.argv.indexOf('--run-id') + 1];
const say = (extra) =>
  console.log('snapshot ' + JSON.stringify({ runId, state: 'running', headline: 'Working.', ...extra }));
say({});
setTimeout(() => say({ writeBack: { files: [{ rel: 'src/New.tsx', newFile: true, conflict: false, bytes: 3 }] } }), 300);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(process.env.FAKE_STDIN_FILE, line + '\\n');
}).on('close', () => {
  fs.appendFileSync(process.env.FAKE_STDIN_FILE, 'closed\\n');
  process.exit(0);
});
`;
}

async function post(port, route, body) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: { origin: ORIGIN, authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function setUp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-agent-write-back-'));
  const bin = path.join(dir, 'fake-statecraft');
  const stdinFile = path.join(dir, 'stdin.txt');
  fs.writeFileSync(bin, fakeAgentScript(), { mode: 0o755 });
  const api = createLocalApi({
    editorOrigin: ORIGIN,
    signInSecret: SECRET,
    backendUrl: 'http://127.0.0.1:1',
    bin,
    env: { ...process.env, FAKE_STDIN_FILE: stdinFile },
    logsDir: dir,
    log: () => {},
    agentStopGraceMs: 500,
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
  return { port: server.address().port, stdinFile };
}

async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out');
}

test('the approval answer reaches run-agent only once it lists its changes', { skip: process.platform === 'win32' }, async (t) => {
  const { port, stdinFile } = await setUp(t);
  const started = await post(port, '/local/machine/agent-import/start', {
    client: 'claude-code',
    task: { kind: 'editor_chat' },
  });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const runId = started.json.runId;

  // Not waiting yet: refused, and nothing reaches run-agent.
  const early = await post(port, '/local/machine/agent-import/respond', { runId, decision: 'approve' });
  assert.equal(early.status, 409);

  const bad = await post(port, '/local/machine/agent-import/respond', { runId, decision: 'yes' });
  assert.equal(bad.status, 400);

  await waitFor(async () => {
    const { json } = await post(port, '/local/machine/agent-import/status', { runId });
    return json.run?.writeBack;
  });
  const ok = await post(port, '/local/machine/agent-import/respond', { runId, decision: 'decline' });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const lines = await waitFor(() => fs.existsSync(stdinFile) && fs.readFileSync(stdinFile, 'utf8'));
  assert.equal(lines.split('\n')[0], 'decline');
});
