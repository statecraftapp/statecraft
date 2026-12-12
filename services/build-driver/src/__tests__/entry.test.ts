import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { writeEntry } from '../entry';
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
