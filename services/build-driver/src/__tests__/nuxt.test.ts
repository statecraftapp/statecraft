import assert from 'node:assert/strict';
import test from 'node:test';
import { nuxtInstallSource, nuxtPrelude } from '../adapters/nuxt';

const options = {
  appId: 'nuxt-app',
  runtimeConfig: {
    apiSecret: 'server-only-value',
    public: { apiBase: '/api' },
    app: { baseURL: '/', buildAssetsDir: '/_nuxt/', cdnURL: '' },
  },
};

test('the prelude sets only the public runtime config and app settings', () => {
  const source = nuxtPrelude(options);
  assert.ok(!source.includes('server-only-value'));
  assert.match(source, /"apiBase":"\/api"/);
  assert.match(source, /"buildAssetsDir":"\/_nuxt\/"/);
  assert.match(source, /window\.__NUXT__ \?\?= \{ config, \["nuxt-app"\]: \{ config \} \};/);
});

test('the frame install creates a Nuxt app and leaves the config to the prelude', () => {
  const source = nuxtInstallSource(undefined, '/scratch');
  assert.ok(!source.includes('__NUXT__'));
  assert.match(source, /await applyPlugins\(nuxtApp, plugins\);/);
  assert.ok(!source.includes('userInstall'));
});

test('a frame install from the manifest runs after Nuxt is set up', () => {
  const source = nuxtInstallSource({ path: '/repo/src/install.ts' }, '/scratch');
  assert.match(source, /import userInstall from "\/repo\/src\/install\.ts";/);
  assert.ok(source.indexOf("callHook('app:created'") < source.indexOf('await userInstall(app);'));
});
