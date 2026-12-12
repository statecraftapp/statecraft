import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ownScratchUrl } from '../serve';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'sc-root-')));
const scratch = path.join(root, '.statecraft-live-build', 'live');
mkdirSync(scratch, { recursive: true });

test("a scratch folder inside Vite's root maps to its /@fs/ path", () => {
  assert.deepEqual(ownScratchUrl(root, scratch, '/'), {
    plain: '/.statecraft-live-build/live/',
    fs: `/@fs${scratch}/`,
  });
  assert.equal(ownScratchUrl(root, scratch, '/app/')?.plain, '/app/.statecraft-live-build/live/');
});

test("a scratch folder outside Vite's root is left alone", () => {
  assert.equal(ownScratchUrl(path.join(root, 'apps', 'web'), scratch, '/'), null);
});
