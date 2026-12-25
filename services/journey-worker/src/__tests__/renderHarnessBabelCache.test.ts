import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import babel from '@babel/standalone';
import { originalPositionFor } from '@jridgewell/trace-mapping';
import {
  clearBabelTransformCache,
  getBabelTransformCacheStats,
  renderDsComponents,
  transformModuleToCjs,
} from '../renderHarness';
import { toTraceMap } from '../moduleAttribution';

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  clearBabelTransformCache();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

test('transformModuleToCjs caches by (source, filename, inputSourceMap) in memory', () => {
  clearBabelTransformCache();
  let calls = 0;
  const countingTransform: typeof babel.transform = (code, opts) => {
    calls++;
    return babel.transform(code, opts);
  };

  const src = 'export const greeting = import.meta.url;\n';
  const first = transformModuleToCjs(src, '/virtual/a.js', undefined, {
    cacheDir: null,
    transformFn: countingTransform,
  });
  const second = transformModuleToCjs(src, '/virtual/a.js', undefined, {
    cacheDir: null,
    transformFn: countingTransform,
  });

  assert.equal(calls, 1);
  assert.equal(first.code, second.code);
  assert.match(first.code, /__scImportMeta/);
  assert.equal(getBabelTransformCacheStats().memoryHits, 1);
  assert.equal(getBabelTransformCacheStats().misses, 1);

  // Different filename must miss.
  transformModuleToCjs(src, '/virtual/b.js', undefined, {
    cacheDir: null,
    transformFn: countingTransform,
  });
  assert.equal(calls, 2);

  // Different source must miss.
  transformModuleToCjs('export const greeting = "hi";\n', '/virtual/a.js', undefined, {
    cacheDir: null,
    transformFn: countingTransform,
  });
  assert.equal(calls, 3);
});

test('transformModuleToCjs preserves composed source maps across memory and disk cache hits', () => {
  clearBabelTransformCache();
  const cacheDir = tempDir('sc-babel-cache-');

  const original = 'const store = undefined;\nexport const device = store.width;\n';
  const built = babel.transform(original, {
    presets: [['env', { targets: { node: '20' }, modules: false }]],
    filename: 'src/useDevice.ts',
    sourceMaps: true,
  });
  assert.ok(built.code && built.map);
  const inputMap = { ...built.map, sources: ['src/useDevice.ts'] };

  let calls = 0;
  const countingTransform: typeof babel.transform = (code, opts) => {
    calls++;
    return babel.transform(code, opts);
  };

  const miss = transformModuleToCjs(built.code, '/virtual/bundle.js', inputMap, {
    cacheDir,
    transformFn: countingTransform,
  });
  assert.equal(calls, 1);
  assert.ok(miss.map, 'composed source map should be returned on miss');

  // Clear in-memory cache so the next call must hit the on-disk cache.
  clearBabelTransformCache();
  const diskHit = transformModuleToCjs(built.code, '/virtual/bundle.js', inputMap, {
    cacheDir,
    transformFn: countingTransform,
  });
  assert.equal(calls, 1, 'disk cache hit should skip Babel completely');
  assert.equal(getBabelTransformCacheStats().diskHits, 1);
  assert.equal(diskHit.code, miss.code);
  assert.deepEqual(diskHit.map, JSON.parse(JSON.stringify(miss.map)));

  // Verify the cached composed map still maps back to the original TS file.
  const traceMap = toTraceMap(diskHit.map);
  assert.ok(traceMap);
  const lines = diskHit.code.split('\n');
  const lineIdx = lines.findIndex((l) => l.includes('store.width'));
  assert.ok(lineIdx >= 0);
  const colIdx = lines[lineIdx].indexOf('store.width');
  const pos = originalPositionFor(traceMap, { line: lineIdx + 1, column: colIdx });
  assert.equal(pos.source, 'src/useDevice.ts');
  assert.equal(pos.line, 2);

  // Changing inputSourceMap must invalidate the cache key.
  const alteredMap = { ...inputMap, sources: ['src/other.ts'] };
  const altered = transformModuleToCjs(built.code, '/virtual/bundle.js', alteredMap, {
    cacheDir,
    transformFn: countingTransform,
  });
  assert.equal(calls, 2);
  const alteredTrace = toTraceMap(altered.map);
  assert.ok(alteredTrace);
  const alteredPos = originalPositionFor(alteredTrace, { line: lineIdx + 1, column: colIdx });
  assert.equal(alteredPos.source, 'src/other.ts');
});

test('transformModuleToCjs swallows disk cache errors when cacheDir is unwritable', () => {
  clearBabelTransformCache();
  const dir = tempDir('sc-babel-unwritable-');
  // A regular file path cannot be created as a directory; disk cache must fail silently.
  const blockingFile = path.join(dir, 'not-a-dir');
  writeFileSync(blockingFile, 'occupied');

  const out = transformModuleToCjs('export const x = 1;\n', '/virtual/unwritable.js', undefined, {
    cacheDir: blockingFile,
  });
  assert.match(out.code, /exports\.x/);
});

test('loadBundleScopeFromText retry loop reuses cached Babel transforms', async () => {
  clearBabelTransformCache();
  const prevCacheEnv = process.env.STATECRAFT_BABEL_CACHE_DIR;
  process.env.STATECRAFT_BABEL_CACHE_DIR = '0';
  try {
    const dir = tempDir('sc-babel-retry-');
    writeFileSync(
      path.join(dir, 'chunk.js'),
      'export const label = "cached-chunk";\n',
    );
    const bundle = path.join(dir, 'bundle.js');
    // Sets two globals on globalThis and reads them bare, forcing 2 retries
    // (3 total loadBundleScopeOnce attempts) of the entry + chunk.
    writeFileSync(
      bundle,
      [
        'import { jsx } from "react/jsx-runtime";',
        'import { label } from "./chunk.js";',
        'if (typeof __CACHE_RETRY_A__ !== "boolean") globalThis.__CACHE_RETRY_A__ = true;',
        'if (typeof __CACHE_RETRY_B__ !== "boolean") globalThis.__CACHE_RETRY_B__ = false;',
        'const suffix = (__CACHE_RETRY_A__ && !__CACHE_RETRY_B__) ? "ok" : "bad";',
        'export const Probe = () => jsx("span", { children: label + ":" + suffix });',
        '',
      ].join('\n'),
    );

    const result = await renderDsComponents({
      framework: 'react',
      bundleJsPath: bundle,
      components: [{ name: 'Probe', snippet: '<Probe />' }],
    });
    assert.equal(result.ok, true, JSON.stringify(result.fatal ?? result.results));

    const stats = getBabelTransformCacheStats();
    // 1 entry + 1 chunk = 2 misses total; subsequent retry attempts hit memory cache.
    assert.equal(stats.misses, 2);
    assert.ok(stats.memoryHits >= 2, `expected >= 2 memory hits from retry loop, got ${stats.memoryHits}`);
  } finally {
    if (prevCacheEnv === undefined) delete process.env.STATECRAFT_BABEL_CACHE_DIR;
    else process.env.STATECRAFT_BABEL_CACHE_DIR = prevCacheEnv;
  }
});
