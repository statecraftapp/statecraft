// A path from a repository's own config, such as `install.installCwd`, is
// joined to a folder Statecraft controls only when it stays inside it.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { localScratchDir } from '../localFolder';
import { resolveInside } from '../pathInside';

const dirs: string[] = [];
function folder(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'path-inside-')));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('a folder inside the root is joined, whether or not it exists yet', () => {
  const root = folder();
  mkdirSync(path.join(root, 'apps/web'), { recursive: true });
  assert.equal(resolveInside(root, 'apps/web'), path.join(root, 'apps/web'));
  assert.equal(resolveInside(root, 'apps/new/deeper'), path.join(root, 'apps/new/deeper'));
  assert.equal(resolveInside(root, 'apps/../apps/web'), path.join(root, 'apps/web'));
  assert.equal(resolveInside(root, '.'), root);
  assert.equal(resolveInside(root, ''), root);
});

test('.., an absolute path or a link that leads out is refused', () => {
  const root = folder();
  const outside = folder();
  symlinkSync(outside, path.join(root, 'linked'));
  for (const rel of ['..', '../other', outside, '/etc', 'C:\\Users', 'linked', 'linked/new/deeper']) {
    assert.equal(resolveInside(root, rel), null, rel);
  }
});

test('a link that stays inside the root is allowed', () => {
  const root = folder();
  mkdirSync(path.join(root, 'packages/ui'), { recursive: true });
  symlinkSync(path.join(root, 'packages/ui'), path.join(root, 'ui'));
  assert.equal(resolveInside(root, 'ui'), path.join(root, 'ui'));
});

test('the local build scratch never follows install.installCwd out of the folder', () => {
  const root = folder();
  const outside = folder();
  symlinkSync(outside, path.join(root, 'linked'));
  const atRoot = path.join(root, '.statecraft-live-build/_ds-import');
  assert.equal(localScratchDir(root, 'linked'), atRoot);
  assert.equal(localScratchDir(root, 'linked/web'), atRoot);
  assert.equal(localScratchDir(root, outside), atRoot);
});
