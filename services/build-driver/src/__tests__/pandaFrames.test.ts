import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { cssImportSpecifier, resolvedConfigFrom, startPandaFrames } from '../pandaFrames';
import { DriverError } from '../types';

test('the css import comes from importMap, or else the generated folder', () => {
  assert.equal(cssImportSpecifier({ importMap: '@acme/styled' }, '/r'), '@acme/styled/css');
  assert.equal(cssImportSpecifier({ importMap: { css: '@acme/css' } }, '/r'), '@acme/css');
  assert.equal(cssImportSpecifier({ outdir: 'ss' }, '/r'), path.join('/r', 'ss', 'css'));
  assert.equal(cssImportSpecifier({}, '/r'), path.join('/r', 'styled-system', 'css'));
});

test("the resolved config is read from panda debug's output", () => {
  const out = '--- system-info.json ---\n{"a":1}\n--- config.json ---\n{\n  "outdir": "x"\n}\n--- other.json ---\n{}\n';
  assert.deepEqual(resolvedConfigFrom(out), { outdir: 'x' });
  assert.equal(resolvedConfigFrom('nothing'), null);
});

test('panda needs a config path', async () => {
  await assert.rejects(
    startPandaFrames({ tool: 'panda' }, '/nowhere', '/tmp', []),
    (e) => e instanceof DriverError && /classScanner\.config/.test(e.suggestion ?? ''),
  );
});
