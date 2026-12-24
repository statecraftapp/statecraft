import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installFunctions } from '../lib/deployedFunctions.mjs';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-deployed-'));
  const calls = { push: 0, clean: 0 };
  const lines = [];
  let cleanFails = false;
  const start = (functionsHash) =>
    installFunctions({
      deployedFile: path.join(dir, 'deployed.json'),
      functionsHash,
      version: '1.0.0',
      push: async () => {
        calls.push++;
      },
      cleanBuildText: async () => {
        calls.clean++;
        if (cleanFails) throw new Error('backend not ready');
      },
      log: (line) => lines.push(line),
    });
  return { calls, lines, start, failClean: (v) => (cleanFails = v) };
}

test('a failed clean-up runs again on the next start, without installing the functions again', async () => {
  const t = setup();
  t.failClean(true);
  await t.start('h1');
  assert.deepEqual(t.calls, { push: 1, clean: 1 });
  assert.match(t.lines.join('\n'), /Could not clean stored build text: backend not ready/);
  t.failClean(false);
  await t.start('h1');
  assert.deepEqual(t.calls, { push: 1, clean: 2 });
  await t.start('h1');
  assert.deepEqual(t.calls, { push: 1, clean: 2 }, 'nothing runs once both steps worked');
});

test('new functions are installed and cleaned again', async () => {
  const t = setup();
  await t.start('h1');
  await t.start('h2');
  assert.deepEqual(t.calls, { push: 2, clean: 2 });
});
