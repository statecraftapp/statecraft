// Vite library-mode build that produces the Node-runnable state-validator
// bundle the daemon ships and invokes.
//
// Output: `daemon/core/src/state_validator_embedded/state_validator.mjs` —
// a single self-contained ESM file that inlines `@babel/parser` and our
// validator code. Node built-ins stay external. The Rust crate reads this
// file via `include_str!`, writes it to a content-addressed temp path on
// first use, and invokes `node <path>`.
//
// Not wired into the default `npm run build`. Run explicitly via
// `npm run build:state-validator` whenever `scripts/validate-state.ts`
// changes. The Rust build reads the embedded file at compile time, so
// rebuild the daemon (`cargo build -p statecraft-core`) too.
//
// Differences from `vite.validator.config.ts`: no esm.sh loader hook (the
// state validator never fetches network modules — it's pure Babel parse).

import { defineConfig } from 'vite';
import path from 'node:path';

const __dirname = path.dirname(new URL(import.meta.url).pathname);

export default defineConfig({
  plugins: [],
  publicDir: false,
  resolve: {
    // Prevent accidental pickup of the app's aliases.
    alias: {},
    // This bundle is run by `node`, not a browser. With no `node` condition
    // Vite resolves every exports map through `browser`/`module`, and
    // @vue/compiler-dom's esm-bundler build hardcodes
    // `decodeEntities: decodeHtmlBrowser` — `document.createElement('div')` —
    // so any HTML entity in a Vue state threw `document is not defined` and
    // marked a healthy state FAIL (issue #270). The `node` branch resolves to
    // the CJS build, whose parser uses `entities`' real decoder. It also turns
    // off legacy `browser`-field mapping for the whole bundle, which is what
    // we want everywhere here.
    conditions: ['node'],
  },
  build: {
    outDir: path.resolve(__dirname, 'daemon/core/src/state_validator_embedded'),
    emptyOutDir: false,
    minify: false,
    target: 'node18',
    sourcemap: false,
    lib: {
      entry: path.resolve(__dirname, 'scripts/validate-state.ts'),
      formats: ['es'],
      fileName: () => 'state_validator.mjs',
    },
    rollupOptions: {
      external: [/^node:/],
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
