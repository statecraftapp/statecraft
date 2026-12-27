import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { vendorModulesPlugin } from './vite.vendor-modules'
import {
  devCspPlugin,
  dsAssetsProxy,
  esbuildExternalizeReactPlugin,
  formatBackendOrigins,
  injectImportmapPlugin,
  resolveDsAssetsTarget,
  rewriteReactToVendorPlugin,
  serveBuiltinBundlesPlugin,
} from './vite.shared'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  // Same-origin proxy for multi-asset (worker / code-split) DS bundles rendered
  // in EDITOR-origin frames (Play routes, ComponentsPanel previews via
  // `IframeStateFrame`). The browser won't spawn a cross-origin worker, so the
  // bundle is loaded origin-relative and proxied to the Backend `/api/ds-assets/`
  // route. The cross-origin canvas iframe has its own proxy in
  // `vite.canvas.config.ts`; the local stack's static server does the same
  // (scripts/local/lib/server.mjs).
  const dsAssetsTarget = resolveDsAssetsTarget(env)
  const backendOrigins = formatBackendOrigins(env, dsAssetsTarget)

  return {
    // Editor and canvas dev servers run side-by-side (`npm run dev` on :4200 +
    // `npm run dev:canvas` on :4201), and the editor page embeds the canvas as a
    // cross-origin iframe — so a single editor load makes BOTH servers optimize
    // deps at once. Vite's default cacheDir (`node_modules/.vite`) is shared, so
    // they clobber each other's pre-bundled deps: whoever optimizes last wins and
    // the other server then 504s ("Outdated Optimize Dep") on its own missing
    // deps. A normal browser silently reloads past that; the desktop WKWebView
    // (tray editor, editor.localhost:4200) can't, so it hangs on a white screen.
    // Isolating each config to its own cacheDir keeps the two optimize sets apart.
    cacheDir: 'node_modules/.vite/editor',
    plugins: [
      injectImportmapPlugin({
        name: 'statecraft:inject-host-peers-importmap',
        htmlFile: 'index.html',
      }),
      rewriteReactToVendorPlugin(),
      vendorModulesPlugin(),
      serveBuiltinBundlesPlugin(['builtin-bundles', 'canvas-shims']),
      devCspPlugin({
        name: 'statecraft:dev-csp',
        backendOrigins,
        mediaSrc: "'self'",
        // `frame-src` must allow the cross-origin canvas iframe
        // (canvas.localhost in dev). The canvas origin holds no secrets and
        // isolates the JS attack surface of user-supplied design-system bundles
        // — see the canvas-isolation ARCHITECTURE.md.
        frameSrc: "'self' http://canvas.localhost:* http://127.0.0.1:*",
        // `frame-ancestors 'none'` supersedes `X-Frame-Options: DENY`.
        frameAncestors: "'none'",
        formAction: "'self'",
        // Dev-only: Vite HMR uses `ws://127.0.0.1:4200`. Extend `connect-src`
        // so the live-reload connection survives the CSP.
        devConnectSrc: 'ws://localhost:* ws://127.0.0.1:* ws://editor.localhost:*',
        referrerPolicy: 'strict-origin-when-cross-origin',
      }),
      react(),
    ],
    optimizeDeps: {
      // Pre-bundle the code-editor stack at server start. `prismjs` language
      // components (prism-jsx / prism-yaml) are side-effect CJS modules that
      // register onto the global Prism; when Vite discovers one on demand mid-
      // session it can serve a half-optimized chunk with an empty MIME type
      // (CodePanel pulls prism-jsx into the editor boot path via the dock).
      // Listing them here makes the optimize pass deterministic.
      //
      // The `@tauri-apps/*` deps have the same failure mode with a sharper
      // edge: `desktopBridge.ts` reaches them ONLY through `await import()`, so
      // Vite discovers each entry lazily on first use. `@tauri-apps/api/core`
      // gets optimized when the desktop App-settings page mounts (`get_status`),
      // but `plugin-dialog` (folder picker) + `api/event` (OAuth relay) aren't
      // touched until a later click — and their first request lands mid-session
      // as a `504 (Outdated Optimize Dep)`. A normal browser silently reloads
      // past that; the tray's WKWebView surfaces it as `TypeError: Importing a
      // module script failed`, so "Change sync folder" throws before the native
      // dialog even opens (issue #221). Pre-bundling all three at server start
      // removes the mid-session re-optimize entirely.
      include: [
        'react-simple-code-editor',
        'prismjs',
        'prismjs/components/prism-jsx',
        'prismjs/components/prism-yaml',
        '@codemirror/state',
        '@codemirror/view',
        '@codemirror/language',
        '@codemirror/commands',
        '@codemirror/search',
        '@codemirror/autocomplete',
        '@codemirror/lang-javascript',
        '@codemirror/lang-vue',
        '@lezer/highlight',
        'prettier/standalone',
        'prettier/plugins/babel',
        'prettier/plugins/estree',
        'prettier/plugins/html',
        'yaml',
        '@tauri-apps/api/core',
        '@tauri-apps/api/event',
        '@tauri-apps/plugin-dialog',
      ],
      esbuildOptions: {
        plugins: [esbuildExternalizeReactPlugin],
      },
    },
    server: {
      host: '127.0.0.1',
      port: 4200,
      // Browsers resolve *.localhost to 127.0.0.1, but Vite 5's host check
      // rejects unknown Host headers. Allow editor.localhost so the subdomain
      // split between landing page and app works in dev.
      allowedHosts: ['localhost', 'editor.localhost', '.localhost'],
      proxy: dsAssetsProxy(dsAssetsTarget),
    },
  }
})
