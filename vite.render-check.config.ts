// Vite library-mode build that produces the Node-runnable render check the CLI
// ships and invokes (issue #285).
//
// Output: `daemon/core/src/render_check_embedded/render_check.mjs` — one
// self-contained ESM file inlining `renderHarness.ts` and everything it stands
// on: jsdom, React and `react-dom/server`, the Vue compiler and server
// renderer, `@babel/standalone`, and the identity peers a `kind: live` bundle
// emits bare imports for. The Rust crate reads it via `include_str!`, writes it
// to a content-addressed temp path on first use, and invokes `node <path>`.
//
// Not wired into the default `npm run build`. Run `npm run build:render-check`
// whenever `services/journey-worker/src/renderHarness.ts`, `vueRender.ts`,
// `embeddedPeers.ts` or `scripts/renderCheck.ts` changes — then commit the
// `.mjs` and rebuild the daemon, which reads it at compile time.
// `npm run check-render-check-inputs` fails if the committed file is stale.
// Deliberately not `check-embedded-bundles`, which byte-compares a rebuild:
// two builds of unchanged source here produce different bytes, so it is
// guarded on its inputs instead. See `scripts/embedded-render-check-hash.ts`.
//
// `root` is the worker package for the same reason
// `vite.bundle-load-check.config.ts` gives: this graph's dependencies are
// installed there and not at the repo root.
//
// Three things this config needs that the other three do not, each found by
// building it and running the result rather than by reading documentation.
//
// 1. `mainFields` without `browser`. Vite's library-mode default prefers a
//    package's legacy `browser` field, and jsdom's XHR path pulls a dependency
//    that has one. The browser build reads `window` at module scope, so the
//    bundle threw `window is not defined` on import — in a file whose entire
//    job is to supply a fake window. `resolve.conditions: ['node']` does not
//    reach this: conditions govern `exports` maps, `mainFields` governs the
//    legacy field, and jsdom's dependency uses the legacy one.
//
// 2. Node's builtins as externals, not just the `node:` prefix. jsdom and its
//    dependencies require bare `fs`, `path`, `http`, `zlib`, `net` and more.
//
// 3. The `require.resolve` strip below.
//
// Size: ~14 MB unminified. Unminified on purpose, matching the other three —
// a stack frame from inside this bundle is something a person reads when a
// design system will not render, and minifying it costs exactly that.

import { defineConfig } from 'vite';
import path from 'node:path';
import { builtinModules } from 'node:module';

const __dirname = path.dirname(new URL(import.meta.url).pathname);
const worker = path.resolve(__dirname, 'services/journey-worker');
const workerModules = path.join(worker, 'node_modules');

/**
 * jsdom's `XMLHttpRequest-impl.js` resolves its sync-worker file at module
 * scope:
 *
 *   const syncWorkerFile = require.resolve ? require.resolve("./xhr-sync-worker.js") : null;
 *
 * `require.resolve` survives the CJS→ESM conversion as a live call, so the
 * bundle threw `Cannot find module './xhr-sync-worker.js'` on import: the file
 * is a separate script jsdom spawns as a child process, and it is not in the
 * graph.
 *
 * Replacing the expression with `null` is what jsdom itself does when
 * `require.resolve` is absent, and it disables synchronous XHR only. Nothing
 * here reaches that: the harness renders server-side and deliberately withholds
 * `XMLHttpRequest` from the realm, because a render check must not reach the
 * network.
 */
const stripJsdomSyncWorker = {
  name: 'statecraft:strip-jsdom-sync-worker',
  transform(code: string, id: string) {
    if (!id.includes('XMLHttpRequest-impl')) return null;
    const needle = 'require.resolve ? require.resolve("./xhr-sync-worker.js") : null';
    if (!code.includes(needle)) return null;
    return { code: code.replace(needle, 'null'), map: null };
  },
};

export default defineConfig({
  root: worker,
  // Its own cache, not the shared `node_modules/.vite`. Two consecutive builds
  // of identical source differed by 47 KB while sharing it, which would make
  // `check-embedded-bundles` fail at random and teach everyone to ignore it.
  cacheDir: path.join(worker, 'node_modules/.vite-render-check'),
  plugins: [stripJsdomSyncWorker],
  // Dependency pre-bundling off. It is a dev-server optimisation with nothing
  // to contribute to a library build, and leaving it on made this bundle
  // non-deterministic: consecutive builds of identical source alternated
  // between two outputs differing only in rollup's deconflicting suffixes
  // (`decode$4` against `decode$5`), i.e. one module resolved two ways
  // depending on what discovery had cached.
  optimizeDeps: { noDiscovery: true, include: [] },
  publicDir: false,
  resolve: {
    // The source-map packages exist twice — once at the repo root and once in
    // the worker — and rollup deduplicated them differently between otherwise
    // identical builds, so consecutive builds of unchanged source produced
    // different bytes (they differed only in deconflicting suffixes:
    // `decode$4` against `decode$5`). That makes `check-embedded-bundles`
    // fail at random, which teaches everyone to ignore it. Pinning to the
    // worker's copy settles it by construction, and the worker's is the right
    // one: it is what `moduleAttribution.ts` resolves at runtime today.
    //
    // Same shape as the `globals` / `@babel/*` pins in
    // `vite.bundle-load-check.config.ts`, for the same underlying reason.
    alias: {
      '@jridgewell/trace-mapping': path.join(workerModules, '@jridgewell/trace-mapping'),
      '@jridgewell/sourcemap-codec': path.join(workerModules, '@jridgewell/sourcemap-codec'),
      '@jridgewell/resolve-uri': path.join(workerModules, '@jridgewell/resolve-uri'),
      '@jridgewell/gen-mapping': path.join(workerModules, '@jridgewell/gen-mapping'),
    },
    // See note 1 in the header. `browser` is deliberately absent.
    mainFields: ['module', 'jsnext:main', 'jsnext', 'main'],
    // This bundle is run by `node`, not a browser. Without the `node`
    // condition Vite resolves every exports map through `browser`/`module` —
    // the same trap issue #270 hit with `@vue/compiler-dom`.
    conditions: ['node'],
  },
  build: {
    outDir: path.resolve(__dirname, 'daemon/core/src/render_check_embedded'),
    emptyOutDir: false,
    minify: false,
    target: 'node18',
    sourcemap: false,
    lib: {
      entry: path.join(worker, 'scripts/renderCheck.ts'),
      formats: ['es'],
      fileName: () => 'render_check.mjs',
    },
    rollupOptions: {
      // See note 2 in the header.
      external: [
        /^node:/,
        ...builtinModules,
        ...builtinModules.map((m) => `node:${m}`),
      ],
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
