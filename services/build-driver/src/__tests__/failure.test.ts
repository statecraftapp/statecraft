import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failingUserPlugin, failureResult, firstErrorLine, setUserPlugins, takeWarnings, warn } from '../failure';
import { DriverError } from '../types';

const ctx = { styles: [], withNote: (s: string | undefined) => s };

test('a failed build keeps the warnings found before it failed', () => {
  takeWarnings();
  warn({ code: 'own_runtime_missing', message: 'The repo has no React of its own.' });
  const result = failureResult(new DriverError('Vite is not installed', 'Could not find the `vite` package.'), ctx);
  assert.equal(result.ok, false);
  assert.deepEqual(result.warnings.map((w) => w.code), ['own_runtime_missing']);
  // The list is emptied, so the next result does not repeat them.
  assert.deepEqual(takeWarnings(), []);
});

test('a bundler error with no warnings sends an empty list', () => {
  takeWarnings();
  const result = failureResult(new Error('Unexpected token'), ctx);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.error.title, 'Build failed');
});

test('only a plugin from the user config is blamed once the adapter has listed them', () => {
  // Vben: a user plugin named `vite:archiver`, and Vite's own `vite:css`.
  setUserPlugins(['vite:archiver', 'vue']);
  assert.equal(failingUserPlugin({ plugin: 'vite:archiver' }), 'vite:archiver');
  assert.equal(failingUserPlugin({ plugin: 'vite:css' }), null);
  assert.equal(failingUserPlugin({ message: '[plugin externalize-deps] Failed to resolve entry' }), null);
  assert.equal(failingUserPlugin({ errors: [{ plugin: 'vue' }] }), 'vue');
  // The daemon names these plugins when the build wrote into the repo.
  assert.deepEqual(failureResult(new Error('x'), ctx).plugins, ['vite:archiver', 'vue']);
});

test('the first error line leaves out the heading, the position and the plugin tag', () => {
  // The error Vite 6 throws when a config imports a package with no built entry.
  const esbuild = {
    message:
      'Build failed with 1 error:\n../../../node_modules/vite/node_modules/esbuild/lib/main.js:1217:27: ERROR: [plugin: externalize-deps] Failed to resolve entry for package "@vben/vite-config". The package may have incorrect main/module/exports specified in its package.json.',
  };
  assert.equal(
    firstErrorLine(esbuild),
    'Failed to resolve entry for package "@vben/vite-config". The package may have incorrect main/module/exports specified in its package.json.',
  );
  assert.equal(firstErrorLine({ ...esbuild, errors: [{ text: 'Failed to resolve entry for package "@vben/vite-config".' }] }), 'Failed to resolve entry for package "@vben/vite-config".');
  // Rolldown names the plugin in the message.
  const rolldown = { message: 'Build failed with 1 error:\n\n[plugin externalize-deps] Failed to resolve entry for package "@vben/vite-config".\n    at x', errors: [] };
  assert.equal(firstErrorLine(rolldown), 'Failed to resolve entry for package "@vben/vite-config".');
});
