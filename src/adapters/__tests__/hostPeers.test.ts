// Every host peer must have a copy on the page's own origin, so frames work
// with no internet access.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  absoluteImportmapUrls,
  buildImportmapEntries,
  isLockedPeerSpecifier,
  lockedPeerKeys,
  vendorUrl,
  vueRuntimeUrl,
  vueSharedUrl,
  DEFAULT_VUE_VERSION,
} from '../hostPeers';

test('every importmap entry is a /vendor/ copy or a canvas shim', () => {
  for (const framework of ['react', 'vue'] as const) {
    for (const [specifier, url] of Object.entries(buildImportmapEntries(framework))) {
      assert.match(url, /^\/(vendor|canvas-shims)\//, `${framework}: ${specifier} loads from ${url}`);
    }
  }
});

test('vendorUrl names the package, version and file', () => {
  assert.equal(vendorUrl('@emotion/react', '11.14.0'), '/vendor/@emotion/react@11.14.0/index.js');
  assert.equal(vendorUrl('wouter', '3.5.0', 'memory-location'), '/vendor/wouter@3.5.0/memory-location.js');
});

test('React subpaths stay locked by prefix with no prefix entry in the importmap', () => {
  const { prefixes } = lockedPeerKeys();
  assert.ok(prefixes.includes('react/'));
  assert.ok(prefixes.includes('react-dom/'));
  assert.ok(isLockedPeerSpecifier('react/jsx-runtime'));
  assert.ok(isLockedPeerSpecifier('react/jsx-dev-runtime'));
  assert.ok(isLockedPeerSpecifier('react-dom/server'));
  const imports = buildImportmapEntries('react');
  assert.equal(imports['react/'], undefined);
  assert.equal(imports['react-dom/'], undefined);
});

test('Statecraft has a copy of the default Vue version only', () => {
  assert.equal(vueRuntimeUrl(DEFAULT_VUE_VERSION), `/vendor/vue@${DEFAULT_VUE_VERSION}/index.js`);
  assert.equal(vueSharedUrl(DEFAULT_VUE_VERSION), `/vendor/@vue/shared@${DEFAULT_VUE_VERSION}/index.js`);
  assert.equal(vueRuntimeUrl('3.4.0'), null);
  assert.equal(vueSharedUrl('3.4.0'), null);
});

test('absoluteImportmapUrls prefixes origin-relative URLs only', () => {
  assert.deepEqual(
    absoluteImportmapUrls(
      {
        react: '/vendor/react@18.3.1/index.js',
        own: 'http://canvas.localhost:6311/api/ds-assets/x/peers/react.js',
        proto: '//cdn.example/x.js',
      },
      'http://canvas.localhost:6311',
    ),
    {
      react: 'http://canvas.localhost:6311/vendor/react@18.3.1/index.js',
      own: 'http://canvas.localhost:6311/api/ds-assets/x/peers/react.js',
      proto: '//cdn.example/x.js',
    },
  );
});
