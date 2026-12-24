import { defineConfig, type Plugin } from 'vite';
import path from 'node:path';

// Builds react-live, the JSX compiler that runs inside every React state frame,
// as one ES module served from the canvas origin at
// `/canvas-runtime/react-live.mjs`.
//
// `react` stays a bare import, so a frame resolves it through its import map.
// That lets a frame run react-live on the design system's own React, and work
// without esm.sh.

const __dirname = path.dirname(new URL(import.meta.url).pathname);

// react-live calls Sucrase with only `transforms`, so frame JSX gets the old
// transform's development output, with `__self` and `__source` in the props.
// React 19 warns about those ("outdated JSX transform"). Sucrase's production
// output leaves them out. React 17 and later ignore them anyway.
const SUCRASE_PRODUCTION = '\0statecraft-sucrase-production';

export function sucraseProduction(): Plugin {
  return {
    name: 'statecraft:sucrase-production',
    enforce: 'pre',
    async resolveId(source, importer) {
      if (source === 'sucrase' && importer && /[\\/]react-live[\\/]/.test(importer)) return SUCRASE_PRODUCTION;
      return null;
    },
    load(id) {
      if (id !== SUCRASE_PRODUCTION) return null;
      return [
        "import { transform as sucraseTransform } from 'sucrase';",
        "export * from 'sucrase';",
        'export function transform(code, options) {',
        '  return sucraseTransform(code, { ...options, production: true });',
        '}',
      ].join('\n');
    },
  };
}

export default defineConfig({
  publicDir: false,
  plugins: [sucraseProduction()],
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    outDir: path.resolve(__dirname, 'public/canvas-runtime'),
    emptyOutDir: true,
    minify: true,
    sourcemap: false,
    lib: {
      entry: path.resolve(__dirname, 'node_modules/react-live/dist/index.mjs'),
      formats: ['es'],
      fileName: () => 'react-live.mjs',
    },
    rollupOptions: {
      external: ['react', 'react-dom', 'react/jsx-runtime', 'react-dom/client'],
    },
  },
});
