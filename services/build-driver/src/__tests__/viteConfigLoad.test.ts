import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { loadViteConfig, type ViteModule } from '../adapters/vite';
import { DriverError, type DriverInput } from '../types';

const dir = mkdtempSync(path.join(tmpdir(), 'sc-vite-config-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('a Vite config that cannot load says so and shows the first error line', async () => {
  // A config package that a `postinstall` step should have built, as on Vben.
  const pkg = path.join(dir, 'node_modules', '@acme', 'vite-config');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@acme/vite-config', exports: { '.': { import: './dist/index.mjs' } } }));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(path.join(dir, 'vite.config.mts'), 'import config from "@acme/vite-config";\nexport default config;\n');
  const vite = (await import('vite')) as unknown as ViteModule;
  const input = { configRoot: dir } as DriverInput;
  await assert.rejects(loadViteConfig(vite, input), (err: unknown) => {
    assert.ok(err instanceof DriverError);
    assert.equal(err.title, 'Your Vite config could not load');
    assert.match(err.detail, /^Failed to resolve entry for package "@acme\/vite-config"/);
    assert.doesNotMatch(err.detail, /externalize-deps/);
    assert.doesNotMatch(err.suggestion ?? '', /pluginFilter/);
    return true;
  });
});
