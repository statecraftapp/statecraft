// A path from a repository's own config, such as `install.installCwd`, is
// joined to a folder Statecraft controls only when it stays inside it.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { LocalFsSource } from '../fileSource';
import { localScratchDir } from '../localFolder';
import { makeRepoReadTools } from '../outbound/repoTools';
import { readInside, removeInside, resolveInside, writeInside } from '../pathInside';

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

/** A repository whose links lead to a file outside it, to nothing, and into `.git`. */
function hostileRepo() {
  const root = folder();
  const outside = folder();
  writeFileSync(path.join(outside, 'secret'), 'worker only');
  mkdirSync(path.join(root, 'src'));
  mkdirSync(path.join(root, '.git'));
  writeFileSync(path.join(root, '.git/config'), '[core]');
  writeFileSync(path.join(root, 'src/real.ts'), 'real');
  symlinkSync(path.join(outside, 'secret'), path.join(root, 'src/Button.tsx'));
  symlinkSync(path.join(outside, 'made'), path.join(root, 'statecraft.yaml'));
  symlinkSync(outside, path.join(root, 'lib'));
  symlinkSync('../.git/config', path.join(root, 'src/settings.ts'));
  symlinkSync('real.ts', path.join(root, 'src/alias.ts'));
  symlinkSync('loop', path.join(root, 'loop'));
  return { root, outside };
}

test('a link to something that does not exist yet is followed before it is allowed', () => {
  const { root } = hostileRepo();
  assert.equal(resolveInside(root, 'statecraft.yaml'), null);
  assert.equal(resolveInside(root, 'loop'), null);
});

test('reads stay in the repository', async () => {
  const { root, outside } = hostileRepo();
  assert.equal(await readInside(root, 'src/real.ts'), 'real');
  assert.equal(await readInside(root, 'src/alias.ts'), 'real');
  for (const rel of ['src/Button.tsx', 'lib/secret', 'src/settings.ts', `../${path.basename(outside)}/secret`, 'loop']) {
    await assert.rejects(readInside(root, rel), Error, rel);
  }
});

test('agent read tools do not follow a link out of the repository', async () => {
  const { root } = hostileRepo();
  const source = new LocalFsSource(root);
  assert.equal(await source.readRaw('src/Button.tsx'), null);
  assert.equal(await source.exists('src/Button.tsx'), false);
  assert.match(await source.readFile('src/Button.tsx'), /leads outside/);
  assert.match(await source.readFile('src/real.ts'), /real/);
  const tool = makeRepoReadTools(root).readFile as unknown as { run: (a: object) => Promise<string> };
  assert.match(await tool.run({ path: 'lib/secret' }), /leads outside/);
});

test('writes and removals stay in the repository', async () => {
  const { root, outside } = hostileRepo();
  for (const rel of ['src/Button.tsx', 'statecraft.yaml', 'lib/new.ts', 'lib/deep/new.ts', 'src/settings.ts', 'src/alias.ts', '../x']) {
    await assert.rejects(writeInside(root, rel, 'changed'), Error, rel);
  }
  await assert.rejects(removeInside(root, 'lib/secret'));
  assert.equal(readFileSync(path.join(outside, 'secret'), 'utf8'), 'worker only');
  assert.deepEqual([existsSync(path.join(outside, 'made')), existsSync(path.join(outside, 'deep'))], [false, false]);
  assert.equal(readFileSync(path.join(root, '.git/config'), 'utf8'), '[core]');
  await writeInside(root, 'src/new/file.ts', 'new');
  await writeInside(root, 'src/real.ts', 'r');
  assert.equal(readFileSync(path.join(root, 'src/new/file.ts'), 'utf8'), 'new');
  assert.equal(readFileSync(path.join(root, 'src/real.ts'), 'utf8'), 'r');
  // Removing a link leaves what it points to.
  await removeInside(root, 'src/Button.tsx');
  assert.equal(existsSync(path.join(outside, 'secret')), true);
});
