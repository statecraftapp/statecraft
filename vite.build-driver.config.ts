import { defineConfig } from 'vite';
import path from 'node:path';

// Builds the Node build driver the daemon embeds with `include_str!` and runs
// to build a design system with the user's own bundler. See
// `services/build-driver/src/index.ts` and
// `daemon/core/src/importer/native_build.rs`.

const __dirname = path.dirname(new URL(import.meta.url).pathname);

export default defineConfig({
  publicDir: false,
  build: {
    outDir: path.resolve(__dirname, 'daemon/core/src/build_driver_embedded'),
    emptyOutDir: false,
    minify: false,
    target: 'node20',
    sourcemap: false,
    lib: {
      entry: path.resolve(__dirname, 'services/build-driver/src/index.ts'),
      formats: ['es'],
      fileName: () => 'build_driver.mjs',
    },
    rollupOptions: {
      external: [/^node:/],
      output: { inlineDynamicImports: true },
    },
  },
});
