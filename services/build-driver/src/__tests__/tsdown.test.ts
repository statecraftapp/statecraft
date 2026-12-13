import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { flattenPlugins, hooksWarning, prepareTsdown, tsdownFailure } from '../adapters/tsdown';
import { takeWarnings } from '../failure';
import type { DriverInput } from '../types';

test('a tsdown build leaves out the config hooks with the copy step, and names them', async () => {
  // LibreChat: a `build:done` hook set the time on `dist/tokens.css`, which `copy` makes.
  const dir = mkdtempSync(path.join(tmpdir(), 'sc-tsdown-hooks-'));
  try {
    const input = {
      repoRoot: dir,
      configRoot: dir,
      scratch: path.join(dir, 'scratch'),
      framework: 'react',
      bundler: 'tsdown',
      entry: { source: 'export const a = 1;', language: 'ts' },
      styles: [],
      externals: [],
      fallbackExternals: [],
      defines: [],
      pluginExclude: [],
    } as DriverInput;
    takeWarnings();
    const user = { copy: [{ from: 'src/tokens.css', to: 'dist' }], hooks: { 'build:done': () => {} } };
    const prepared = await prepareTsdown(input, user);
    assert.equal(prepared.options.hooks, undefined);
    assert.equal(prepared.options.copy, undefined);
    // The folder has no React, so the driver also warns about that.
    const hooks = takeWarnings().filter((w) => w.code === 'tsdown_hooks_not_run');
    assert.equal(hooks.length, 1);
    assert.match(hooks[0].message, /`build:done`/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the hooks warning names a hooks function, and says nothing with no hooks', () => {
  assert.match(hooksWarning(() => {})?.message ?? '', /the `hooks` function/);
  assert.equal(hooksWarning(undefined), null);
  assert.equal(hooksWarning({}), null);
});

test('flattens nested plugin lists, promises and empty values', async () => {
  const a = { name: 'a' };
  const b = { name: 'b' };
  const c = { name: 'c' };
  const out = await flattenPlugins([a, null, false, [Promise.resolve(b), [undefined, Promise.resolve([c])]]]);
  assert.deepEqual(out.map((p) => p.name), ['a', 'b', 'c']);
  assert.deepEqual(await flattenPlugins(undefined), []);
});

test('a tsdown failure suggests leaving out a plugin only when the error names one from the config', () => {
  // LibreChat: a `build:done` hook failed, and no plugin was involved.
  const hook = tsdownFailure(new Error("ENOENT: no such file or directory, utime '/repo/packages/client/dist/tokens.css'"), ['postcss']);
  assert.equal(hook.title, 'tsdown build failed');
  assert.equal(hook.suggestion, undefined);
  const plugin = tsdownFailure({ message: 'Build failed', errors: [{ plugin: 'unplugin-icons', message: 'Icon not found' }] }, ['unplugin-icons']);
  assert.equal(plugin.title, 'The `unplugin-icons` plugin failed');
  assert.match(plugin.suggestion ?? '', /build\.pluginFilter\.exclude/);
  // tsdown's own plugins are not in the config, so they are not blamed.
  const own = tsdownFailure({ message: '[plugin rolldown:vite-resolve] Could not resolve "x"' }, ['unplugin-icons']);
  assert.equal(own.title, 'tsdown build failed');
  assert.equal(own.suggestion, undefined);
});
