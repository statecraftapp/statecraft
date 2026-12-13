import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flattenPlugins, tsdownFailure } from '../adapters/tsdown';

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
