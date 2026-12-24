import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LocalFsSource,
  MAX_WALK_MATCHES,
  literalDirPrefix,
  manifestFolderIn,
  walkAndGlobBounded,
} from '../fileSource.js';
import { locateComponentSource } from '../componentImport/locate.js';

// A monorepo shaped like Twenty: an app with more source files than one
// listing collects, listed before the design system's package.
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'statecraft-monorepo-'));
after(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const repo = path.join(tmp, 'repo');
const appDir = path.join(repo, 'packages', 'app-front', 'src');
const uiDir = path.join(repo, 'packages', 'ui', 'src', 'Button');
await fs.mkdir(appDir, { recursive: true });
await fs.mkdir(uiDir, { recursive: true });
for (let i = 0; i < MAX_WALK_MATCHES + 50; i++) {
  await fs.writeFile(path.join(appDir, `Page${i}.tsx`), `export const Page${i} = () => null;\n`);
}
await fs.writeFile(path.join(uiDir, 'Button.tsx'), 'export const Button = () => <button />;\n');
await fs.writeFile(path.join(repo, 'packages', 'ui', 'statecraft.yaml'), 'build: {}\n');
await fs.mkdir(path.join(tmp, 'outside'));
await fs.symlink(path.join(tmp, 'outside'), path.join(repo, 'escape'));

test('the source is rooted at the folder that holds the manifest', async () => {
  assert.deepEqual(await manifestFolderIn(repo, 'packages/ui/statecraft.yaml'), {
    rel: 'packages/ui',
    abs: path.join(repo, 'packages', 'ui'),
  });
  assert.deepEqual(await manifestFolderIn(repo, 'statecraft.yaml'), { rel: '', abs: repo });
  assert.deepEqual(await manifestFolderIn(repo, null), { rel: '', abs: repo });
});

test('a manifest path cannot lead out of the clone', async () => {
  await assert.rejects(manifestFolderIn(repo, '../outside/statecraft.yaml'), /inside the repository/);
  await assert.rejects(manifestFolderIn(repo, '/etc/statecraft.yaml'), /inside the repository/);
  await assert.rejects(manifestFolderIn(repo, 'escape/statecraft.yaml'), /inside the repository/);
  await assert.rejects(manifestFolderIn(repo, 'packages/missing/statecraft.yaml'), /no folder/);
});

test('rooted at the manifest folder, the component is found', async () => {
  const { abs } = await manifestFolderIn(repo, 'packages/ui/statecraft.yaml');
  const located = await locateComponentSource(new LocalFsSource(abs), 'Button');
  assert.equal(located?.path, 'src/Button/Button.tsx');
});

test('a component is found by name even when a listing of every file is cut off', async () => {
  const located = await locateComponentSource(new LocalFsSource(repo), 'Button');
  assert.equal(located?.path, 'packages/ui/src/Button/Button.tsx');
});

test('a listing that reaches the limit says it was cut off, and a sub-folder listing goes deeper', async () => {
  const source = new LocalFsSource(repo);
  const all = await walkAndGlobBounded(repo, '**/*.tsx');
  assert.equal(all.truncated, true);
  assert.equal(all.paths.length, MAX_WALK_MATCHES);
  assert.match(await source.listFiles('**/*.tsx'), /stopped at 800/);
  assert.match(await source.listFiles('**/*.tsx'), /List a sub-folder/);

  const ui = await walkAndGlobBounded(repo, 'packages/ui/**/*.tsx');
  assert.deepEqual(ui, { paths: ['packages/ui/src/Button/Button.tsx'], truncated: false });
  const listed = await source.listFiles('packages/ui/**/*.tsx');
  assert.match(listed, /^Found 1 match\./);
  assert.doesNotMatch(listed, /sub-folder/);
});

test('a sub-folder listing cannot leave the root', async () => {
  assert.deepEqual(await walkAndGlobBounded(repo, '../outside/**'), { paths: [], truncated: false });
  await fs.writeFile(path.join(tmp, 'outside', 'secret.tsx'), 'x');
  assert.deepEqual(await walkAndGlobBounded(repo, 'escape/**'), { paths: [], truncated: false });
});

test('entrySource resolves kebab-case and default-aliased exports and skips npm package exports', async () => {
  const pkg = path.join(tmp, 'docmost-client');
  await fs.mkdir(path.join(pkg, 'src/components/ui'), { recursive: true });
  await fs.mkdir(path.join(pkg, 'src/components/common'), { recursive: true });
  await fs.writeFile(
    path.join(pkg, 'src/components/ui/status-pill.tsx'),
    'export function StatusPill() { return <span />; }\n',
  );
  await fs.writeFile(
    path.join(pkg, 'src/components/common/copy.tsx'),
    'export default function Copy() { return <button />; }\n',
  );
  await fs.writeFile(
    path.join(pkg, 'statecraft.yaml'),
    [
      'build:',
      '  framework: react',
      '  entrySource: |',
      "    export { StatusPill } from './src/components/ui/status-pill';",
      "    export { default as CopyTextButton } from '@/components/common/copy';",
      "    export { Button } from '@mantine/core';",
      'aliases:',
      '  - name: "@"',
      '    path: ./src',
      '',
    ].join('\n'),
  );
  const src = new LocalFsSource(pkg);
  const pill = await locateComponentSource(src, 'StatusPill');
  assert.equal(pill?.path, 'src/components/ui/status-pill.tsx');
  const copy = await locateComponentSource(src, 'CopyTextButton');
  assert.equal(copy?.path, 'src/components/common/copy.tsx');
  const npmBtn = await locateComponentSource(src, 'Button');
  assert.equal(npmBtn, null);
});

test('the walk starts at the folder a pattern names before its first wildcard', () => {
  assert.equal(literalDirPrefix('packages/ui/src/**/*.tsx'), 'packages/ui/src');
  assert.equal(literalDirPrefix('./src/*.ts'), 'src');
  assert.equal(literalDirPrefix('**/*.tsx'), '');
  assert.equal(literalDirPrefix('{a,b}/*.ts'), '');
  assert.equal(literalDirPrefix('package.json'), '');
});
