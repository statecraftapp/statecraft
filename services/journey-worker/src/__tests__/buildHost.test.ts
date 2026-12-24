// Builds run either directly, in Local mode, or through the build runner on a
// team server. These tests run the same commands both ways, then check what
// only the runner does: keep its own copy of the source tree.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { parseAccountRange } from '../buildHost/accounts';
import * as host from '../buildHost/index';
import { removeTree, resetTree, withBuildOwner } from '../buildHost/index';
import { runnerEnv, startRunner } from '../buildHost/runnerServer';
import { checkBundle as checkBundleTask, readBuildLogs as readBuildLogsTask } from '../buildTasks/index';

const forWorkspace =
  <A extends unknown[], R>(run: (...args: A) => R) =>
  (...args: A): R =>
    withBuildOwner('ws1', () => run(...args));
const openTree = forWorkspace(host.openTree);
const runBuild = forWorkspace(host.runBuild);
const startBuild = forWorkspace(host.startBuild);
const checkBundle = forWorkspace(checkBundleTask);
const readBuildLogs = forWorkspace(readBuildLogsTask);

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-bh-')));
const socketPath = path.join(tmp, 'r.sock');
const treesDir = path.join(tmp, 'trees');
let server: net.Server;

before(async () => {
  process.env.BACKEND_SERVICE_TOKEN = 'worker-secret-value';
  server = await startRunner({ socketPath, treesDir });
});
after(() => {
  delete process.env.STATECRAFT_BUILD_SOCKET;
  delete process.env.BACKEND_SERVICE_TOKEN;
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sh = (script: string, opts: Partial<Parameters<typeof runBuild>[0]> = {}) =>
  runBuild({ bin: 'sh', args: ['-c', script], cwd: tmp, timeoutMs: 20_000, ...opts });

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
function sourceTree(name: string): { root: string; write(rel: string, text: string): void } {
  const root = path.join(tmp, 'source', name);
  fs.mkdirSync(root, { recursive: true });
  return {
    root,
    write(rel, text) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    },
  };
}

for (const mode of ['directly', 'through the runner'] as const) {
  test(`commands ${mode}`, async (t) => {
    if (mode === 'directly') delete process.env.STATECRAFT_BUILD_SOCKET;
    else process.env.STATECRAFT_BUILD_SOCKET = socketPath;

    await t.test('output, exit code, input and extra values', async () => {
      const out = await sh('read line; echo "got $line $EXTRA"; echo err >&2; exit 3', {
        input: 'hello\n',
        env: { EXTRA: 'more' },
      });
      assert.deepEqual(out, { kind: 'ok', exitCode: 3, stdout: 'got hello more\n', stderr: 'err\n' });
    });

    await t.test('the worker token is not in the environment', async () => {
      const out = await sh('env');
      assert.equal(out.kind, 'ok');
      assert.doesNotMatch((out as { stdout: string }).stdout, /worker-secret-value/);
    });

    await t.test('a large output arrives whole', async () => {
      const out = await sh('head -c 3000000 /dev/zero | tr "\\0" x');
      assert.equal((out as { stdout: string }).stdout.length, 3_000_000);
    });

    await t.test('a missing program is reported', async () => {
      const out = await runBuild({ bin: 'sc-no-such-program', args: [], cwd: tmp, timeoutMs: 5000 });
      assert.equal(out.kind, 'spawn_failed');
      assert.match((out as { message: string }).message, /ENOENT/);
    });

    // A child in its own session is out of reach of the group signal, as the
    // CLI's package install is.
    const detachedChild = `const c=require('child_process').spawn('sleep',['60'],{detached:true,stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)`;

    await t.test('a timeout kills the command and what it started', async () => {
      const out = await runBuild({
        bin: process.execPath,
        args: ['-e', `process.on('SIGTERM',()=>{});${detachedChild}`],
        cwd: tmp,
        timeoutMs: 1000,
        graceMs: 200,
      });
      assert.equal(out.kind, 'timeout');
      const pid = Number((out as { stdout: string }).stdout.trim());
      assert.ok(pid > 0);
      await until(() => !alive(pid), 'the detached child to stop');
    });

    await t.test('a cancel stops the command', async () => {
      const abort = new AbortController();
      const proc = sh('echo up; sleep 60', { signal: abort.signal });
      setTimeout(() => abort.abort(), 200);
      assert.equal((await proc).kind, 'cancelled');
    });

    await t.test('a long-running command streams, and stops when its input closes', async () => {
      const proc = startBuild({ bin: 'sh', args: ['-c', 'echo ready; cat >/dev/null; echo bye'], cwd: tmp });
      let text = '';
      await new Promise<void>((resolve) => {
        proc.stdout.on('data', (c: Buffer) => {
          text += c.toString();
          if (text.includes('ready')) resolve();
        });
      });
      const closed = new Promise<unknown>((resolve) => proc.events.on('close', resolve));
      proc.endInput();
      assert.equal(await closed, 0);
      assert.equal(text, 'ready\nbye\n');
    });

    await t.test('a bundle is checked in a child process without the worker token', async () => {
      const bundle = path.join(tmp, 'bundle.js');
      fs.writeFileSync(
        bundle,
        `import { createElement } from 'react';
         const env = (0, eval)('typeof process === "undefined" ? "{}" : JSON.stringify(process.env)');
         export const Probe = () => { if (env.includes('worker-secret-value')) throw new Error('leaked'); return createElement('b', null, 'ok'); };
         export const Broken = () => { throw new Error('boom'); };
         console.log('statecraft-result-fake {"ok":true,"value":{}}');
         setInterval(() => {}, 1000);
         export const late = () => notDefinedAnywhere;`,
      );
      const { scan, render } = await checkBundle({
        bundleJsPath: bundle,
        framework: 'react',
        defineKeys: [],
        components: [
          { name: 'Probe', snippet: '<Probe />' },
          { name: 'Broken', snippet: '<Broken />' },
        ],
      });
      assert.deepEqual(scan?.free.map((f) => f.name), ['notDefinedAnywhere']);
      assert.deepEqual(render?.results.map((r) => [r.name, r.ok]), [['Probe', true], ['Broken', false]]);
      assert.match(render?.results[1].error?.message ?? '', /boom/);
    });
  });
}

test('the runner uses its own home and temp folders', () => {
  const env = runnerEnv({ HOME: '/home/worker', TMPDIR: '/tmp/worker', PATH: '/bin' }, { HOME: '/home/build' });
  assert.deepEqual(env, { HOME: '/home/build', PATH: '/bin' });
});

test('a command stops when the worker disconnects', async () => {
  process.env.STATECRAFT_BUILD_SOCKET = socketPath;
  const { connect } = await import('node:net');
  const { writeJson, readFrames, Frame } = await import('../buildHost/protocol');
  const socket = connect(socketPath);
  writeJson(socket, { op: 'spawn', owner: 'ws1', bin: 'sh', args: ['-c', 'echo $$; sleep 60'], cwd: tmp, env: { PATH: process.env.PATH! } });
  let pid = 0;
  for await (const { type, payload } of readFrames(socket)) {
    if (type !== Frame.STDOUT) continue;
    pid = Number(payload.toString());
    break;
  }
  socket.destroy();
  assert.ok(pid > 0);
  await until(() => !alive(pid), 'the command to stop');
});

test('a build on a team server must say which workspace it is for', async () => {
  process.env.STATECRAFT_BUILD_SOCKET = socketPath;
  const src = sourceTree('unowned');
  await assert.rejects(host.openTree(src.root), /which workspace/);
  assert.throws(() => host.startBuild({ bin: 'sh', args: [], cwd: tmp }), /which workspace/);
});

test('a runner that stops answering does not hold up a build', { timeout: 60_000 }, async () => {
  const net = await import('node:net');
  const silent = path.join(tmp, 'silent.sock');
  const sockets: net.Socket[] = [];
  const stuck = net.createServer((s) => void sockets.push(s.resume()));
  await new Promise<void>((r) => stuck.listen(silent, r));
  process.env.STATECRAFT_BUILD_SOCKET = silent;
  try {
    const out = await runBuild({ bin: 'sh', args: [], cwd: tmp, timeoutMs: 50, graceMs: 50 });
    assert.equal(out.kind, 'timeout');
  } finally {
    process.env.STATECRAFT_BUILD_SOCKET = socketPath;
    for (const s of sockets) s.destroy();
    stuck.close();
  }
});

test('build accounts are a range of ordinary accounts', () => {
  assert.deepEqual(parseAccountRange('20000-21999'), { first: 20000, last: 21999 });
  for (const bad of [undefined, '', '0-10', '500-2000', '3000-2000', '20000']) assert.equal(parseAccountRange(bad), null);
});

test('a source tree is copied, updated and removed', async () => {
  process.env.STATECRAFT_BUILD_SOCKET = socketPath;
  const src = sourceTree('repo');
  src.write('package.json', '{}');
  src.write('package-lock.json', 'one');
  src.write('src/a.ts', 'a');
  src.write('src/gone.ts', 'gone');
  src.write('empty.txt', '');
  src.write('run.sh', '#!/bin/sh\necho ran\n');
  fs.chmodSync(path.join(src.root, 'run.sh'), 0o755);
  fs.symlinkSync('src/a.ts', path.join(src.root, 'link'));

  const tree = await openTree(src.root);
  const at = (rel: string) => path.join(tree.root, rel);
  const has = (rel: string) => fs.existsSync(at(rel));
  assert.notEqual(tree.root, src.root);
  assert.ok(tree.root.startsWith(treesDir + path.sep));
  assert.equal(path.basename(tree.root), 'repo');
  assert.equal(tree.path(path.join(src.root, 'src/a.ts')), at('src/a.ts'));
  assert.throws(() => tree.path(path.join(tmp, 'other')), /is not inside/);
  assert.equal(tree.toSourceText(`at ${tree.root}/src/a.ts`), `at ${src.root}/src/a.ts`);
  assert.equal(fs.readFileSync(at('empty.txt'), 'utf8'), '');
  assert.equal(fs.readlinkSync(at('link')), 'src/a.ts');
  assert.equal(((await sh('./run.sh', { cwd: tree.root })) as { stdout: string }).stdout, 'ran\n');

  // What a build leaves stays for the next build of the same run.
  fs.mkdirSync(at('node_modules/dep'), { recursive: true });
  fs.writeFileSync(at('dist.js'), 'built');
  fs.writeFileSync(at('package.json'), '{"changed":"by a build"}');
  src.write('src/a.ts', 'a2');
  fs.rmSync(path.join(src.root, 'src/gone.ts'));
  await openTree(src.root);
  assert.equal(fs.readFileSync(at('src/a.ts'), 'utf8'), 'a2');
  assert.equal(has('src/gone.ts'), false);
  assert.equal(has('dist.js'), true);
  assert.equal(fs.readFileSync(at('package.json'), 'utf8'), '{"changed":"by a build"}');
  assert.equal(fs.existsSync(path.join(src.root, 'dist.js')), false);

  // A new run starts from the source, and keeps the installed packages.
  resetTree(src.root);
  await openTree(src.root);
  assert.equal(has('dist.js'), false);
  assert.equal(has('node_modules/dep'), true);
  assert.equal(fs.readFileSync(at('package.json'), 'utf8'), '{}');

  // A dev server started after a worker restart keeps the build's output.
  fs.writeFileSync(at('dist.js'), 'built');
  resetTree(src.root);
  await openTree(src.root, { keepBuilt: true });
  assert.equal(has('dist.js'), true);

  // A changed lockfile means the installed packages may be wrong.
  src.write('package-lock.json', 'two!');
  resetTree(src.root);
  await openTree(src.root);
  assert.equal(has('node_modules'), false);

  fs.mkdirSync(at('logs/slug'), { recursive: true });
  fs.writeFileSync(at('logs/slug/install.log'), 'install went wrong');
  assert.match(await readBuildLogs([at('logs'), at('missing')]), /install\.log ---\ninstall went wrong/);

  await removeTree(src.root);
  assert.equal(fs.existsSync(tree.root), false);
  assert.equal(fs.existsSync(src.root), true);
});

test('a link in the copy cannot make the runner write outside it', async () => {
  process.env.STATECRAFT_BUILD_SOCKET = socketPath;
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(outside);
  const src = sourceTree('links');
  src.write('dir/file.txt', 'one');
  const tree = await openTree(src.root);
  // A build replaces a source folder with a link.
  fs.rmSync(path.join(tree.root, 'dir'), { recursive: true });
  fs.symlinkSync(outside, path.join(tree.root, 'dir'));
  resetTree(src.root);
  src.write('dir/file.txt', 'two');
  await openTree(src.root);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.lstatSync(path.join(tree.root, 'dir')).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(tree.root, 'dir/file.txt'), 'utf8'), 'two');
});
