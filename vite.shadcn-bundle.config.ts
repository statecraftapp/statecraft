import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// Builds the static shadcn bundle the iframe loads via `source.kind: 'url'`.
// Output:
//   public/builtin-bundles/shadcn.js   — ESM, externals listed below
//   public/builtin-bundles/shadcn.css  — precompiled Tailwind + brand polish
//
// Run via `npm run build:shadcn-bundle`. The main `npm run build` chains it
// first so the artifacts are present before the production bundle ships.
//
// Externals are the contract every shadcn-style bundle in this project
// follows: React (singleton via importmap), plus the four shared runtime
// helpers we expose globally (CVA, Slot, clsx, tailwind-merge). Radix
// primitives + lucide-react are bundled inline so the artifact is
// self-contained — those don't need singleton matching.
export default defineConfig({
  plugins: [react()],
  // The bundle build emits *into* the main app's public/ folder so the
  // artifact is statically served by `vite dev` and copied into `dist/` by
  // the production build. Set publicDir to false for this config so Vite
  // doesn't try to also copy public/ into outDir (which would recurse).
  publicDir: false,
  build: {
    outDir: 'public/builtin-bundles',
    emptyOutDir: true,
    cssCodeSplit: false,
    // Sourcemaps are convenient in dev but expose full source of the shadcn
    // bundle to every user in prod (~2 MB `.map` served same-origin). Gate on
    // env so prod builds ship a clean artefact.
    sourcemap: process.env.NODE_ENV !== 'production',
    lib: {
      entry: path.resolve(__dirname, 'src/components/shadcn-ui/bundle-entry.tsx'),
      formats: ['es'],
      fileName: () => 'shadcn.js',
    },
    rollupOptions: {
      external: [
        'react',
        'react-dom',
        'react/jsx-runtime',
        'class-variance-authority',
        'clsx',
        'tailwind-merge',
        '@radix-ui/react-slot',
      ],
      output: {
        assetFileNames: (asset) =>
          asset.name && asset.name.endsWith('.css') ? 'shadcn.css' : 'assets/[name]-[hash][extname]',
      },
    },
  },
});
