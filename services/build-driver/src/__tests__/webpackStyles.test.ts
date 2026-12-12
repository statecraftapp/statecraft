import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { cacheWithoutHot, prepareConfig, type LoadedBundler } from '../adapters/webpack';
import type { DriverInput } from '../types';

class Stub {
  constructor(public options: unknown) {}
}
const webpack: LoadedBundler = {
  kind: 'webpack',
  version: '5.113.0',
  create: () => ({}),
  mod: { optimize: { LimitChunkCountPlugin: Stub } },
  DefinePlugin: Stub as any,
};

test('stylesheets the entry imports keep their side effects, even from a "sideEffects": false package', (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'sc-webpack-styles-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const input = {
    scratch: path.join(repo, 'scratch'),
    repoRoot: repo,
    configRoot: repo,
    framework: 'react',
    entry: { path: path.join(repo, 'src', 'index.ts') },
    styles: ['@acme/tokens/tokens.css'],
    externals: [],
    fallbackExternals: [],
    pluginExclude: [],
    defines: [],
  } as unknown as DriverInput;
  const { config, written } = prepareConfig(input, {}, webpack);
  const rule = config.module.rules.find((r: any) => r.sideEffects === true && r.issuer);
  assert.ok(rule, 'no side-effects rule for entry stylesheets');
  assert.equal(rule.issuer(written.entryFile), true);
  assert.equal(rule.issuer(path.join(repo, 'src', 'Button.tsx')), false);
  assert.ok(rule.test.test('/repo/node_modules/@acme/tokens/tokens.css'));
  assert.ok(!rule.test.test('/repo/src/Button.tsx'));
});

test('a watch without hot updates gets a persistent cache of its own', () => {
  assert.deepEqual(cacheWithoutHot({ type: 'filesystem', cacheDirectory: '/s', name: 'client' }), {
    type: 'filesystem',
    cacheDirectory: '/s',
    name: 'client-statecraft-no-hot',
  });
  assert.equal((cacheWithoutHot({ type: 'filesystem' }) as any).name, 'default-statecraft-no-hot');
  assert.equal((cacheWithoutHot({ type: 'persistent', version: '1' }) as any).version, '1-statecraft-no-hot');
  assert.equal(cacheWithoutHot(true), true);
  assert.deepEqual(cacheWithoutHot({ type: 'memory' }), { type: 'memory' });
});
