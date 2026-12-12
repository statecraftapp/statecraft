import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flattenPlugins } from '../adapters/tsdown';

test('flattens nested plugin lists, promises and empty values', async () => {
  const a = { name: 'a' };
  const b = { name: 'b' };
  const c = { name: 'c' };
  const out = await flattenPlugins([a, null, false, [Promise.resolve(b), [undefined, Promise.resolve([c])]]]);
  assert.deepEqual(out.map((p) => p.name), ['a', 'b', 'c']);
  assert.deepEqual(await flattenPlugins(undefined), []);
});
