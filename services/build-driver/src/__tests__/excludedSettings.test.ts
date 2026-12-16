import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { configHookOnly, isExcluded, keptSettingsAdded, readExcludedSettings, settingPaths, settingsAdded } from '../excludedSettings';
import type { DriverInput } from '../types';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

test('a plugin name matches its own entry and its sub-plugins', () => {
  assert.equal(isExcluded(['react-router'], 'react-router'), true);
  assert.equal(isExcluded(['react-router'], 'react-router:hmr-runtime'), true);
  assert.equal(isExcluded(['react-router'], 'react-router-dom'), false);
  assert.equal(isExcluded(['react-router'], undefined), false);
});

test('lists keep new items once each, and values that cannot be copied are left out', () => {
  assert.deepEqual(settingsAdded(['react', 'react-dom', 'react', 'react-dom'], []), ['react', 'react-dom']);
  assert.deepEqual(settingsAdded(['module', 'browser', 'module'], ['module', 'browser']), undefined);
  assert.equal(settingsAdded(() => null, undefined), undefined);
  assert.equal(settingsAdded('automatic', 'automatic'), undefined);
  assert.deepEqual(settingPaths({ resolve: { dedupe: ['react'] }, esbuild: { jsx: 'automatic' } }), ['resolve.dedupe', 'esbuild.jsx']);
});

test('only JSX and package-copy settings are kept', () => {
  const withKept = { esbuild: { target: 'es2020' }, oxc: {}, resolve: { dedupe: [], conditions: ['module'] } };
  const withAll = {
    esbuild: { target: 'es2020', jsx: 'automatic', jsxDev: false, drop: ['console'] },
    oxc: { include: /\.ts$/, jsx: { runtime: 'automatic', development: false, refresh: true } },
    resolve: { dedupe: ['react'], conditions: ['module', 'app'], alias: [{ find: 'vue', replacement: '/stub.js' }] },
    define: { 'import.meta.env.LEGACY': '__VITE_IS_LEGACY__' },
    optimizeDeps: { include: ['react'] },
  };
  assert.deepEqual(keptSettingsAdded(withAll, withKept), {
    esbuild: { jsx: 'automatic' },
    oxc: { jsx: { runtime: 'automatic' } },
    resolve: { dedupe: ['react'], conditions: ['app'] },
  });
  assert.deepEqual(keptSettingsAdded({ oxc: { jsx: 'preserve' } }, { oxc: {} }), { oxc: { jsx: 'preserve' } });
});

test('a plugin copy keeps only its config hook', () => {
  const copy = configHookOnly({
    name: 'p',
    enforce: 'pre',
    apply: 'build',
    api: { version: 1 },
    config: () => ({}),
    configResolved: () => {},
    buildStart: { order: 'pre', handler: () => {} },
    transform: () => null,
  });
  assert.deepEqual(Object.keys(copy).sort(), ['api', 'apply', 'config', 'enforce', 'name']);
});

test("the settings an excluded plugin adds are read from the repo's own Vite, with only config hooks run", async () => {
  // Inside the repo, so `vite` resolves from its node_modules.
  const dir = mkdtempSync(path.join(repoRoot, 'node_modules', '.statecraft-test-'));
  try {
    writeFileSync(
      path.join(dir, 'vite.config.mjs'),
      [
        "import { writeFileSync } from 'node:fs';",
        'const framework = {',
        "  name: 'app-framework',",
        "  config: () => ({ esbuild: { jsx: 'automatic', drop: ['console'] }, resolve: { dedupe: ['react'] } }),",
        '  // Later hooks of an excluded plugin must not run: this one writes into the repo.',
        "  configResolved(c) { writeFileSync(c.root + '/written.txt', 'x'); },",
        '};',
        '// A plugin that edits the config in place instead of returning settings.',
        "const editor = { name: 'app-framework:edit', config(c) { (c.resolve ??= {}).conditions = ['app-framework']; } };",
        '// Placeholders the plugin fills in later, and a swap for a page global, are not kept.',
        "const later = { name: 'app-framework:later', config: () => ({ define: { 'import.meta.env.LEGACY': '__VITE_IS_LEGACY__' }, resolve: { alias: [{ find: 'vue', replacement: '/stub/vue.js' }] } }) };",
        "const other = { name: 'kept', config: () => ({ resolve: { dedupe: ['vue'] } }) };",
        'export default { plugins: [[framework, editor, later], other] };',
      ].join('\n'),
    );
    const input = { configRoot: dir, configFile: null, pluginExclude: ['app-framework'] } as unknown as DriverInput;
    const settings = await readExcludedSettings(input);
    assert.deepEqual(settings, {
      esbuild: { jsx: 'automatic' },
      resolve: { dedupe: ['react'], conditions: ['app-framework'] },
    });
    assert.equal(existsSync(path.join(dir, 'written.txt')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an excluded plugin whose config hook throws does not prevent reading other excluded settings', async () => {
  const dir = mkdtempSync(path.join(repoRoot, 'node_modules', '.statecraft-test-'));
  try {
    writeFileSync(
      path.join(dir, 'vite.config.mjs'),
      [
        "const broken = { name: 'sentry-upload', config() { throw new Error('SENTRY_AUTH_TOKEN missing'); } };",
        "const framework = { name: 'app-framework', config: () => ({ esbuild: { jsx: 'automatic' }, resolve: { dedupe: ['react'] } }) };",
        'export default { plugins: [broken, framework] };',
      ].join('\n'),
    );
    const input = {
      configRoot: dir,
      configFile: null,
      pluginExclude: ['sentry-upload', 'app-framework'],
    } as unknown as DriverInput;
    const settings = await readExcludedSettings(input);
    assert.deepEqual(settings, {
      esbuild: { jsx: 'automatic' },
      resolve: { dedupe: ['react'] },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
