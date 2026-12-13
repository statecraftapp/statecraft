import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { withRealFolders, writeEntry } from '../entry';
import type { DriverInput } from '../types';

test('the entry imports repo files by relative path, so Vite scans their dependencies', (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'sc-entry-test-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const scratch = path.join(repo, '.statecraft-live-build', 'ui', 'serve');
  const input = {
    scratch,
    framework: 'react',
    entry: { path: path.join(repo, 'src', 'index.ts') },
    frame: { path: path.join(repo, 'src', 'Frame.tsx') },
  } as unknown as DriverInput;
  const { entryFile } = writeEntry(input, [path.join(repo, 'src', 'index.css'), '@fontsource/inter']);
  const text = readFileSync(entryFile, 'utf8');
  assert.match(text, /import "\.\.\/\.\.\/\.\.\/src\/index\.css";/);
  assert.match(text, /import "@fontsource\/inter";/);
  assert.match(text, /export \* from "\.\.\/\.\.\/\.\.\/src\/index\.ts";/);
  assert.match(text, /export \{ default as frameComponent \} from "\.\.\/\.\.\/\.\.\/src\/Frame\.tsx";/);
  assert.doesNotMatch(text, new RegExp(repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('a symlinked repo root gives the entry an import inside the repo', (t) => {
  // `--repo-root /tmp/app` on macOS, where `/tmp` links to `/private/tmp`. The
  // manifest's paths come resolved, the repo root and scratch did not.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sc-entry-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = path.join(dir, 'real');
  mkdirSync(path.join(real, 'src'), { recursive: true });
  writeFileSync(path.join(real, 'src', 'index.ts'), 'export const a = 1;\n');
  const link = path.join(dir, 'link');
  symlinkSync(real, link);
  const realRepo = realpathSync(real);
  const input = withRealFolders({
    repoRoot: link,
    configRoot: link,
    scratch: path.join(link, '.statecraft-live-build', 'ui'),
    framework: 'react',
    entry: { path: path.join(realRepo, 'src', 'index.ts') },
    styles: [path.join(link, 'src', 'index.css'), '@fontsource/inter'],
  } as unknown as DriverInput);
  assert.equal(input.repoRoot, realRepo);
  assert.equal(input.scratch, path.join(realRepo, '.statecraft-live-build', 'ui'));
  assert.deepEqual(input.styles, [path.join(realRepo, 'src', 'index.css'), '@fontsource/inter']);
  const text = readFileSync(writeEntry(input, input.styles).entryFile, 'utf8');
  assert.match(text, /export \* from "\.\.\/\.\.\/src\/index\.ts";/);
  assert.match(text, /import "\.\.\/\.\.\/src\/index\.css";/);
});

test('only the live entry accepts hot updates', (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'sc-entry-test-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const input = {
    scratch: path.join(repo, 'scratch'),
    framework: 'react',
    entry: { path: path.join(repo, 'src', 'index.ts') },
  } as unknown as DriverInput;
  const built = readFileSync(writeEntry(input, []).entryFile, 'utf8');
  assert.doesNotMatch(built, /import\.meta\.hot/);
  const live = readFileSync(writeEntry(input, [], { hot: true }).entryFile, 'utf8');
  assert.match(live, /import\.meta\.hot\.accept/);
  assert.match(live, /statecraft:entry-update/);
});

test('a webpack live entry passes every export to the frame after a hot update', (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'sc-entry-test-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const input = {
    scratch: path.join(repo, 'scratch'),
    framework: 'react',
    entry: { path: path.join(repo, 'src', 'index.ts') },
    frame: { source: 'export default ({ children }) => children;' },
  } as unknown as DriverInput;
  const live = readFileSync(writeEntry(input, [], { hot: 'webpack' }).entryFile, 'utf8');
  assert.match(live, /import\.meta\.webpackHot/);
  assert.doesNotMatch(live, /import\.meta\.hot\b/);
  assert.match(live, /import \* as __statecraftEntry from/);
  assert.match(live, /frameComponent: __statecraftFrameComponent/);
  assert.match(live, /__statecraftHotUpdate/);
  // A cached module compiled with hot updates on must still skip the block
  // once they are off, so the check reads the hot object, not the bare
  // expression webpack folds to `true`.
  assert.doesNotMatch(live, /if \(import\.meta\.webpackHot\)/);
  assert.match(live, /const __statecraftHot = import\.meta\.webpackHot;\nif \(__statecraftHot && typeof __statecraftHot\.accept === 'function'\)/);
});
