import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { ownScratchUrl } from '../serve';

// Temporary folders made by these tests. They are removed when the file's tests end.
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const root = realpathSync(tempDir('sc-root-'));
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
