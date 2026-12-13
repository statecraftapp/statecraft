// Prints the srcdoc of a React frame and a Vue frame built from a sample
// design system, as JSON, for `scripts/check-no-cdn.mjs`.
//
// The sample uses every option that adds an address to a frame: a bundle,
// declared stylesheets, fonts, Tailwind and the host's own peers (no peers
// from the bundle). Run with `node --import tsx`.

import type { DesignSystemAdapter } from '../src/types/designSystem';

const SAMPLE_ORIGIN = 'http://127.0.0.1:5173';

// The frame builders read the page origin from `window`.
(globalThis as { window?: unknown }).window = { location: { origin: SAMPLE_ORIGIN } };

const { buildReactFrameSrcdoc } = await import('../src/components/frameHost/buildReactFrameSrcdoc');
const { buildVueFrameSrcdoc } = await import('../src/components/frameHost/buildVueFrameSrcdoc');

const shared = {
  id: 'sample',
  name: 'Sample',
  scope: {},
  components: [],
  typography: [],
  themeModes: ['light'],
  frameStylesheets: [`${SAMPLE_ORIGIN}/api/ds-assets/sample/hash/bundle.css`],
  frameFonts: [{ family: 'Inter', url: `${SAMPLE_ORIGIN}/fonts/inter.woff2` }],
  frameTailwind: { enabled: true },
} as unknown as DesignSystemAdapter;

const react = buildReactFrameSrcdoc({
  ...shared,
  framework: 'react',
  reactIframeLoad: {
    bundleJsUrl: `${SAMPLE_ORIGIN}/api/ds-assets/sample/hash/bundle.js`,
    scopeNames: ['Button'],
  },
} as DesignSystemAdapter);

const vue = buildVueFrameSrcdoc({
  ...shared,
  framework: 'vue',
  vueIframeLoad: {
    bundleJsUrl: `${SAMPLE_ORIGIN}/api/ds-assets/sample/hash/bundle.js`,
    scopeNames: ['Button'],
  },
} as DesignSystemAdapter);

process.stdout.write(JSON.stringify({ origin: SAMPLE_ORIGIN, frames: { react, vue } }));
