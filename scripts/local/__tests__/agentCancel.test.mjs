import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLocalApi } from '../lib/localApi.mjs';

const ORIGIN = 'http://127.0.0.1:5999';
const SECRET = 'test-secret';

// Stands in for `statecraft local run-agent`. It starts a child, as a coding
// agent does, writes both PIDs to a file and reports a running snapshot. With
// FAKE_IGNORE_TERM set, both ignore SIGTERM, so only SIGKILL stops them.
function fakeAgentScript() {
  return `#!${process.execPath}
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const ignore = process.env.FAKE_IGNORE_TERM === '1';
const childCode = (ignore ? "process.on('SIGTERM', () => {});" : '') + 'setInterval(() => {}, 1000);';
const child = spawn(process.execPath, ['-e', childCode], { stdio: 'ignore' });
if (ignore) process.on('SIGTERM', () => {});
fs.writeFileSync(process.env.FAKE_PID_FILE, JSON.stringify({ agent: process.pid, child: child.pid }));
const runId = process.argv[process.argv.indexOf('--run-id') + 1];
console.log('snapshot ' + JSON.stringify({ runId, state: 'running', headline: 'Working.' }));
setInterval(() => {}, 1000);
`;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function post(port, route, body) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: { origin: ORIGIN, authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  return json;
}

async function setUp(t, extraEnv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-agent-cancel-'));
  const bin = path.join(dir, 'fake-statecraft');
  const pidFile = path.join(dir, 'pids.json');
  fs.writeFileSync(bin, fakeAgentScript(), { mode: 0o755 });
  const api = createLocalApi({
    editorOrigin: ORIGIN,
    signInSecret: SECRET,
    backendUrl: 'http://127.0.0.1:1',
    bin,
    env: { ...process.env, FAKE_PID_FILE: pidFile, ...extraEnv },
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
  const port = server.address().port;
  t.after(async () => {
    await api.close();
    await new Promise((r) => server.close(r));
    // Stop anything a failed assertion left running.
    if (fs.existsSync(pidFile)) {
      const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      for (const pid of [pids.agent, pids.child]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { api, port, pidFile };
}

async function startAndCancel(t, extraEnv = {}) {
  const { port, pidFile } = await setUp(t, extraEnv);
  const started = await post(port, '/local/machine/agent-import/start', {
    client: 'claude-code',
    task: { kind: 'editor_chat' },
  });
  assert.equal(started.state, 'running');
  const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(alive(pids.agent) && alive(pids.child));

  const { run } = await post(port, '/local/machine/agent-import/cancel', { runId: started.runId });
  assert.equal(run.state, 'cancelled');
  assert.equal(alive(pids.agent), false, 'the agent process is still running');
  assert.equal(alive(pids.child), false, "the agent's child is still running");
}

test('cancel stops the agent and the child it started', { skip: process.platform === 'win32' }, async (t) => {
  await startAndCancel(t);
});

test('cancel kills an agent and child that ignore SIGTERM', { skip: process.platform === 'win32' }, async (t) => {
  await startAndCancel(t, { FAKE_IGNORE_TERM: '1' });
});

test('stopping the stack stops running agents and their children', { skip: process.platform === 'win32' }, async (t) => {
  const { api, port, pidFile } = await setUp(t, {});
  await post(port, '/local/machine/agent-import/start', { client: 'claude-code', task: { kind: 'editor_chat' } });
  const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  await api.close();
  assert.equal(alive(pids.agent), false);
  assert.equal(alive(pids.child), false);
});

test('an import accepts an SSH address and says why a bad address is refused', { skip: process.platform === 'win32' }, async (t) => {
  const { port } = await setUp(t, {});
  const started = await post(port, '/local/machine/agent-import/start', {
    client: 'claude-code',
    task: { kind: 'design_system_import', repoUrl: 'git@github.com:twentyhq/twenty.git' },
  });
  assert.equal(started.state, 'running');
  await post(port, '/local/machine/agent-import/cancel', { runId: started.runId });

  for (const [repoUrl, why] of [
    ['https://github.com/acme', /repository path/],
    ['http://169.254.169.254/acme/ui', /metadata/],
    ['https://user:secret@github.com/acme/ui', /sign-in details/],
  ]) {
    const res = await fetch(`http://127.0.0.1:${port}/local/machine/agent-import/start`, {
      method: 'POST',
      headers: { origin: ORIGIN, authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ client: 'claude-code', task: { kind: 'design_system_import', repoUrl } }),
    });
    assert.equal(res.status, 400, repoUrl);
    assert.match((await res.json()).error, why, repoUrl);
  }
});
