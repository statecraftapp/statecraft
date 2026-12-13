// Frames must load every peer from the page's own origin, never from a public
// CDN. These tests cover the importmap each frame builder writes and the
// routers a React frame imports.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesignSystemAdapter } from '../../../types/designSystem';
import { buildReactFrameSrcdoc, frameRouters } from '../buildReactFrameSrcdoc';
import { buildVueFrameSrcdoc } from '../buildVueFrameSrcdoc';

const ORIGIN = 'http://canvas.localhost:6311';
const OWN = `${ORIGIN}/api/ds-assets/ds/hash/peers/`;

// The frame builders read the page origin from `window`.
(globalThis as unknown as { window: unknown }).window = { location: { origin: ORIGIN } };

function adapter(extra: Partial<DesignSystemAdapter>): DesignSystemAdapter {
  return {
    id: 'ds',
    name: 'Sample',
    scope: {},
    components: [],
    typography: [],
    themeModes: ['light'],
    ...extra,
  } as DesignSystemAdapter;
}

function importmapOf(srcdoc: string): Record<string, string> {
  const m = /<script type="importmap">([\s\S]*?)<\/script>/.exec(srcdoc);
  assert.ok(m, 'the frame has an importmap');
  return JSON.parse(m[1]).imports;
}

function configOf(srcdoc: string): { routers: { reactRouter: boolean; wouter: boolean } } {
  const m = /<script type="application\/json" data-sc-bundle="config">([\s\S]*?)<\/script>/.exec(srcdoc);
  assert.ok(m, 'the frame has a config block');
  return JSON.parse(m[1]);
}

function reactFrame(ownPeers?: Record<string, string>): string {
  return buildReactFrameSrcdoc(
    adapter({
      framework: 'react',
      reactIframeLoad: { bundleJsUrl: `${ORIGIN}/api/ds-assets/ds/hash/bundle.js`, scopeNames: ['Button'], ownPeers },
    }),
  );
}

test('a React frame loads every importmap entry from its own origin', () => {
  const srcdoc = reactFrame();
  const imports = importmapOf(srcdoc);
  for (const [specifier, url] of Object.entries(imports)) {
    assert.ok(url.startsWith(`${ORIGIN}/`), `${specifier} loads from ${url}`);
  }
  assert.equal(imports['react-router-dom'], `${ORIGIN}/vendor/react-router-dom@7.18.7/index.js`);
  assert.equal(imports.wouter, `${ORIGIN}/vendor/wouter@3.5.0/index.js`);
  assert.equal(imports['wouter/memory-location'], `${ORIGIN}/vendor/wouter@3.5.0/memory-location.js`);
  assert.equal(imports['@emotion/react'], `${ORIGIN}/vendor/@emotion/react@11.14.0/index.js`);
  assert.equal(imports['styled-components'], `${ORIGIN}/vendor/styled-components@5.3.11/index.js`);
  assert.doesNotMatch(srcdoc, /esm\.sh/);
});

test('a React frame has no prefix entries, so an unlisted React subpath cannot load a second copy', () => {
  const imports = importmapOf(reactFrame());
  assert.equal(imports['react/'], undefined);
  assert.equal(imports['react-dom/'], undefined);
  assert.equal(imports['react/jsx-runtime'], `${ORIGIN}/vendor/react@18.3.1/jsx-runtime.js`);
});

test('a bundle with no peers of its own gets both routers', () => {
  assert.deepEqual(configOf(reactFrame()).routers, { reactRouter: true, wouter: true });
});

test('a bundle that provides React but no router gets no router imports', () => {
  const srcdoc = reactFrame({
    react: `${OWN}react.js`,
    'react/jsx-runtime': `${OWN}react__jsx-runtime.js`,
    'react-dom': `${OWN}react-dom.js`,
    'react-dom/client': `${OWN}react-dom__client.js`,
  });
  assert.deepEqual(configOf(srcdoc).routers, { reactRouter: false, wouter: false });
  assert.equal(importmapOf(srcdoc).react, `${OWN}react.js`);
});

test('a bundle that provides react-router-dom gets only that router, from the bundle', () => {
  const srcdoc = reactFrame({
    react: `${OWN}react.js`,
    'react-dom': `${OWN}react-dom.js`,
    'react-router-dom': `${OWN}react-router-dom.js`,
  });
  assert.deepEqual(configOf(srcdoc).routers, { reactRouter: true, wouter: false });
  assert.equal(importmapOf(srcdoc)['react-router-dom'], `${OWN}react-router-dom.js`);
});

test('wouter needs both its entry and memory-location from the bundle', () => {
  assert.deepEqual(frameRouters({ react: 'r', wouter: 'w' }), { reactRouter: false, wouter: false });
  assert.deepEqual(frameRouters({ react: 'r', wouter: 'w', 'wouter/memory-location': 'm' }), {
    reactRouter: false,
    wouter: true,
  });
});

test('the React bootstrap imports a router only when the config names it', () => {
  const srcdoc = reactFrame();
  assert.match(srcdoc, /if \(routers\.reactRouter\) \{\s*try \{\s*MemoryRouter = \(await import\('react-router-dom'\)\)/);
  assert.match(srcdoc, /if \(routers\.wouter\) \{\s*try \{\s*WouterRouter = \(await import\('wouter'\)\)/);
});

function vueFrame(vueVersion?: string, ownPeers?: Record<string, string>): string {
  return buildVueFrameSrcdoc(
    adapter({
      framework: 'vue',
      vueIframeLoad: {
        bundleJsUrl: `${ORIGIN}/api/ds-assets/ds/hash/bundle.js`,
        scopeNames: ['Button'],
        vueVersion,
        ownPeers,
      },
    }),
  );
}

test('a Vue frame loads Vue from its own origin', () => {
  const srcdoc = vueFrame();
  const imports = importmapOf(srcdoc);
  assert.equal(imports.vue, `${ORIGIN}/vendor/vue@3.5.47/index.js`);
  assert.equal(imports['@vue/runtime-dom'], imports.vue);
  assert.equal(imports['@vue/shared'], `${ORIGIN}/vendor/@vue/shared@3.5.47/index.js`);
  assert.doesNotMatch(srcdoc, /esm\.sh/);
  assert.doesNotMatch(srcdoc, /<script type="application\/json" data-sc-missing-runtime>/);
});

test('a Vue version Statecraft has no copy of leaves Vue out and says why', () => {
  const srcdoc = vueFrame('3.4.0');
  const imports = importmapOf(srcdoc);
  assert.equal(imports.vue, undefined);
  assert.equal(imports['@vue/runtime-core'], undefined);
  assert.equal(imports['@vue/shared'], undefined);
  const m = /<script type="application\/json" data-sc-missing-runtime>([\s\S]*?)<\/script>/.exec(srcdoc);
  assert.ok(m, 'the frame carries the reason');
  assert.match(JSON.parse(m[1]), /Vue 3\.5\.47 only, but this design system sets vueVersion: 3\.4\.0/);
});

test('a bundle with its own Vue needs no copy of the version it sets', () => {
  const srcdoc = vueFrame('3.4.0', { vue: `${OWN}vue.js` });
  const imports = importmapOf(srcdoc);
  assert.equal(imports.vue, `${OWN}vue.js`);
  assert.equal(imports['@vue/runtime-dom'], `${OWN}vue.js`);
  assert.doesNotMatch(srcdoc, /<script type="application\/json" data-sc-missing-runtime>/);
});
