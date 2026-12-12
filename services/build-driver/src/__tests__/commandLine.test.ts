import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { binPath, bundlerCommand, commandLineWarning, readerOf, setCommandLine } from '../commandLine';

const own = fileURLToPath(new URL('../commandLine.ts', import.meta.url));

const root = '/repo';

test('each bundler gets the command Statecraft runs', () => {
  const input = { configRoot: '/repo', configFile: '/repo/rollup.config.mjs' };
  assert.deepEqual(bundlerCommand('webpack', false, input), ['webpack', '--mode', 'production']);
  assert.deepEqual(bundlerCommand('vite', true, input), ['vite', '--mode', 'development']);
  assert.deepEqual(bundlerCommand('rollup', true, input), ['rollup', '-c', 'rollup.config.mjs', '--watch']);
});

test('a read from a repo file names the file and line', () => {
  const stack = [
    'Error',
    `    at Object.get (${own}:10:5)`,
    '    at Object.<anonymous> (/repo/webpack.config.js:53:20)',
  ].join('\n');
  assert.deepEqual(readerOf(stack, root), { file: 'webpack.config.js', line: 53 });
});

test('a read from node_modules is left out', () => {
  const stack = ['Error', '    at x (/repo/node_modules/picocolors/picocolors.js:2:10)', '    at y (/repo/webpack.config.js:1:1)'].join('\n');
  assert.equal(readerOf(stack, root), null);
});

test("a read from Vite's bundled copy of the config names the config", () => {
  const stack = ['Error', '    at file:///repo/node_modules/.vite-temp/vite.config.ts.timestamp-1712-abc123.mjs:4:9'].join('\n');
  assert.deepEqual(readerOf(stack, root), { file: 'vite.config.ts', line: null });
});

test('the warning names the field', () => {
  const w = commandLineWarning([{ file: 'webpack.config.js', line: 53 }], 'webpack --mode production');
  assert.match(w!.message, /`webpack.config.js` line 53 reads the command line/);
  assert.match(w!.message, /build\.bundlerArgs/);
  assert.equal(commandLineWarning([], 'x'), null);
  const two = commandLineWarning([{ file: 'a.js', line: 7 }, { file: 'a.js', line: 5 }], 'webpack');
  assert.match(two!.message, /^`a.js` lines 5 and 7 reads the command line/);
});

test('process.argv holds the command and the extra arguments', () => {
  const saved = process.argv;
  try {
    const line = setCommandLine(['webpack', '--mode', 'production'], ['--env', 'a=b'], '/repo', '/repo');
    assert.deepEqual(process.argv.slice(2), ['--mode', 'production', '--env', 'a=b']);
    assert.equal(line.shown, 'webpack --mode production --env a=b');
    line.stop();
    assert.ok(Array.isArray(process.argv));
  } finally {
    process.argv = saved;
  }
});

test("the command file is the nearest one above the config, as a package manager finds it", () => {
  const ws = mkdtempSync(path.join(tmpdir(), 'sc-bin-'));
  try {
    const app = path.join(ws, 'apps', 'web');
    mkdirSync(path.join(ws, 'node_modules', '.bin'), { recursive: true });
    mkdirSync(app, { recursive: true });
    writeFileSync(path.join(ws, 'node_modules', '.bin', 'vite'), '');
    // Only the workspace root has it.
    assert.equal(binPath(app, 'vite'), path.join(ws, 'node_modules', '.bin', 'vite'));
    // The app's own comes first.
    mkdirSync(path.join(app, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(path.join(app, 'node_modules', '.bin', 'vite'), '');
    assert.equal(binPath(app, 'vite'), path.join(app, 'node_modules', '.bin', 'vite'));
    // None anywhere: the config folder's path, as before.
    assert.equal(binPath(app, 'rspack'), path.join(app, 'node_modules', '.bin', 'rspack'));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
