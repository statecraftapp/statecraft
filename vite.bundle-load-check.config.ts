// Vite library-mode build that produces the Node-runnable bundle-load-check
// the daemon ships and invokes (issue #275).
//
// Output: `daemon/core/src/bundle_load_check_embedded/bundle_load_check.mjs` —
// a single self-contained ESM file inlining `@babel/parser`, `@babel/traverse`,
// the `globals` tables and `src/adapters/peerExports.json`. The Rust crate
// reads it via `include_str!`, writes it to a content-addressed temp path on
// first use, and invokes `node <path>`.
//
// Not wired into the default `npm run build`. Run explicitly via
// `npm run build:bundle-load-check` whenever
// `services/journey-worker/src/dsImport/freeIdentifiers.ts`,
// `services/journey-worker/scripts/bundleLoadCheck.ts` or `peerExports.json`
// changes — then commit the `.mjs` and rebuild the daemon
// (`cargo build -p statecraft-sync-core`), which reads it at compile time.
// `npm run check-embedded-bundles` fails if the committed file is stale.
//
// `root` is the worker package, not the repo, and that is load-bearing rather
// than tidy. Two of this bundle's dependencies exist ONLY there:
//
//   - `@babel/parser` / `@babel/traverse` are not installed at the repo root
//     at all, so a root-rooted build cannot resolve them.
//   - `globals` is `^16.5.0` in the worker and `^15.11.0` at the root, and
//     `realmGlobals.ts` reads `globals.es2026` with an `es2021` fallback. A
//     build that picked up the 15.x copy would resolve silently to the older
//     set and report `Float16Array` and `Iterator` as undefined names on every
//     design system — a check that fails good bundles, shipped quietly.
//     The aliases below make that unable to happen even if `root` moves, and
//     `check-realm-globals.ts` asserts the resolved set independently.
//
// Differences from `vite.state-validator.config.ts`: a different root (above),
// and `@babel/traverse` in the graph as well as the parser.

import { defineConfig } from 'vite';
import path from 'node:path';

const __dirname = path.dirname(new URL(import.meta.url).pathname);
const worker = path.resolve(__dirname, 'services/journey-worker');
const workerModules = path.join(worker, 'node_modules');

export default defineConfig({
  root: worker,
  plugins: [],
  publicDir: false,
  resolve: {
    // Prevent accidental pickup of the app's aliases, and pin the three
    // packages whose root copies differ from (or do not exist beside) the
    // worker's. See the header.
    alias: {
      globals: path.join(workerModules, 'globals'),
      '@babel/parser': path.join(workerModules, '@babel/parser'),
      '@babel/traverse': path.join(workerModules, '@babel/traverse'),
    },
    // This bundle is run by `node`, not a browser. Without the `node`
    // condition Vite resolves every exports map through `browser`/`module`,
    // and `@babel/traverse` is CommonJS with a `browser` field — the same trap
    // issue #270 hit with `@vue/compiler-dom`.
    conditions: ['node'],
  },
  build: {
    outDir: path.resolve(__dirname, 'daemon/core/src/bundle_load_check_embedded'),
    emptyOutDir: false,
    minify: false,
    target: 'node18',
    sourcemap: false,
    lib: {
      entry: path.join(worker, 'scripts/bundleLoadCheck.ts'),
      formats: ['es'],
      fileName: () => 'bundle_load_check.mjs',
    },
    rollupOptions: {
      external: [/^node:/],
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
