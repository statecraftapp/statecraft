// Vite library-mode build that produces the Node-runnable validator bundle
// the daemon ships and invokes.
//
// Output: `daemon/core/src/validator_embedded/validator.mjs` — a single
// self-contained ESM file that inlines `yaml`, `zod`, and our validator
// code. Node built-ins stay external (imported as `node:fs` etc). The Rust
// crate reads this file via `include_str!`, writes it to a temp path
// content-addressed by hash on first use, and invokes `node <path>`.
//
// Not wired into the default `npm run build`. Run explicitly via
// `npm run build:validator` whenever `src/adapters/yamlSchema.ts` or
// `src/adapters/validateForCli.ts` changes. The Rust build reads the
// embedded file at compile time, so you need to rebuild the daemon too.
//
// Why library mode instead of esbuild directly: esbuild would be ~3 MB of
// devDependency just for this; Vite (already a dep) has library-mode
// bundling built in and handles the TS + node-external layering for us.

import { defineConfig } from 'vite';
import path from 'node:path';

const __dirname = path.dirname(new URL(import.meta.url).pathname);

export default defineConfig({
  // The frontend's vite.config.ts rewrites bare `react`/`react-dom` specifiers
  // to esm.sh URLs via its own `resolveId` plugin. We don't want that here —
  // the validator never imports React. Ship a clean config without those
  // plugins so the bundler doesn't complain.
  plugins: [],
  // Disable the default `public/` copy — Vite would otherwise dump every
  // asset in `public/` into our output directory alongside validator.mjs,
  // which is not what we want for a library-mode build.
  publicDir: false,
  resolve: {
    // Prevent accidental pickup of the app's aliases.
    alias: {},
    // This bundle is run by `node`. Without a `node` condition Vite resolves
    // every exports map as if the output were a browser bundle, which is how
    // the sibling state-validator ended up shipping @vue/compiler-dom's
    // browser entity decoder and failing on `&amp;` (issue #270). Nothing here
    // has a browser branch today; this keeps it that way by construction
    // rather than by luck.
    conditions: ['node'],
  },
  build: {
    outDir: path.resolve(__dirname, 'daemon/core/src/validator_embedded'),
    emptyOutDir: false,
    minify: false,
    target: 'node18',
    sourcemap: false,
    lib: {
      entry: path.resolve(__dirname, 'scripts/validate-design-system.ts'),
      formats: ['es'],
      fileName: () => 'validator.mjs',
    },
    rollupOptions: {
      // Keep Node built-ins external. Everything else (yaml, zod, our code)
      // gets bundled into the single output file so the daemon can ship it
      // without a node_modules tree.
      external: [/^node:/],
      output: {
        // Inline everything into one chunk — the Rust side expects a single
        // file to embed.
        inlineDynamicImports: true,
      },
    },
  },
});
