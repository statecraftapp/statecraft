import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'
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

// Vite config for the cross-origin canvas bundle. Builds `canvas.html` →
// `dist-canvas/`. Served by the local stack at `canvas.localhost:6311` and in dev
// at `canvas.localhost:4201` (add `127.0.0.1 canvas.localhost` to
// /etc/hosts).
//
// Kept deliberately minimal: no Backend client, no auth, no editor chrome.
// The canvas origin holds no secrets (see ARCHITECTURE.md). Shared Vite
// plugins (React vendor rewrite, importmap injection, dev CSP, public asset
// middleware, and ds-assets proxy) live in `vite.shared.ts`, and both configs
// take the /vendor/ URLs and the page importmap from `vite.vendor-modules.ts`.

// Vite serves `index.html` for `/` by default, which would resolve to the
// editor's index.html (sitting at the project root alongside canvas.html).
// Rewrite `/` to `/canvas.html` so the dev server matches a build, where
// the canvas host serves the canvas bundle at `/`.
function rewriteRootToCanvasHtml(): Plugin {
  return {
    name: 'statecraft-canvas:root-to-canvas-html',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const url = req.url ?? '/'
        const qIndex = url.indexOf('?')
        const reqPath = qIndex === -1 ? url : url.slice(0, qIndex)
        const query = qIndex === -1 ? '' : url.slice(qIndex)
        if (reqPath === '/' || reqPath === '/index.html') {
          req.url = '/canvas.html' + query
        }
        next()
      })
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  // Multi-asset DS bundles (worker / code-split) must be served SAME-ORIGIN as
  // the canvas so the browser will spawn their Worker. In dev, proxy the
  // Backend `/api/ds-assets/` HTTP route through this origin (canvas.localhost)
  // → the Backend deployment's `.site` host. The local stack's static server does the
  // same (scripts/local/lib/server.mjs).
  const dsAssetsTarget = resolveDsAssetsTarget(env)
  const backendOrigins = formatBackendOrigins(env, dsAssetsTarget)

  return {
    // Isolated dep-optimize cache: the editor (:4200) and canvas (:4201) dev
    // servers run at the same time (the editor embeds the canvas iframe), and a
    // shared default cacheDir makes them clobber each other's pre-bundled deps —
    // producing "Outdated Optimize Dep" 504s that hang the desktop WKWebView on a
    // white screen. See the matching note in `vite.config.ts`.
    cacheDir: 'node_modules/.vite/canvas',
    plugins: [
      injectImportmapPlugin({
        name: 'statecraft-canvas:inject-page-importmap',
        htmlFile: 'canvas.html',
      }),
      rewriteReactToVendorPlugin('statecraft-canvas:rewrite-react-to-vendor'),
      vendorModulesPlugin(),
      rewriteRootToCanvasHtml(),
      serveBuiltinBundlesPlugin(
        ['builtin-bundles', 'canvas-shims', 'canvas-runtime'],
        'statecraft-canvas:serve-builtin-bundles',
      ),
      // Canvas-origin CSP. Tighter than the editor's because this origin renders
      // untrusted DS bundles. `frame-ancestors` restricts who can embed the
      // canvas iframe — only the editor origin (prod + dev).
      devCspPlugin({
        name: 'statecraft-canvas:dev-csp',
        backendOrigins,
        extraConnectSrc:
          'https://fonts.googleapis.com https://fonts.gstatic.com https://api.fontshare.com https://cdn.fontshare.com',
        // The canvas spawns per-state srcdoc child iframes inside itself.
        frameSrc: "'self'",
        // Who can embed *this* page as an iframe: the dev editor.
        frameAncestors: 'http://localhost:* http://127.0.0.1:* http://editor.localhost:*',
        formAction: "'none'",
        devConnectSrc: 'ws://localhost:* ws://127.0.0.1:* ws://canvas.localhost:*',
        // In prod the editor is https:// (already allowed by `https:`), so builtin
        // DS stylesheets served from the editor origin (e.g. /builtin-bundles/*.css)
        // load fine. In dev the editor is http://editor.localhost:4200, which the
        // base style-src `'self' 'unsafe-inline' https:` rejects — so allow the
        // local editor origins here, mirroring the connect-src ws:// special-case.
        devStyleSrc: 'http://editor.localhost:* http://localhost:* http://127.0.0.1:*',
        referrerPolicy: 'no-referrer',
      }),
      react(),
    ],
    // Re-route editor context paths to the canvas-side providers so
    // editor-authored components (CodeEditorToolbar, IframeStateFrame's
    // friends, etc.) compile against the same `useProject()` /
    // `useDesignSystem()` SHAPE but get the canvas implementations at
    // runtime. The canvas-side contexts deliberately mirror the editor's
    // `ProjectContextType` (see `src/store/projectContextValue.ts`).
    //
    // Without this alias the canvas bundle would either need a parallel
    // copy of every editor component that touches a context, or every
    // editor component would need to be refactored to not import contexts
    // directly. Both are worse than a path-level redirect.
    resolve: {
      alias: [
        {
          find: /^.*\/store\/ProjectContext$/,
          replacement: path.resolve(__dirname, 'src/canvas/contexts/CanvasProjectContext.tsx'),
        },
        {
          find: /^.*\/store\/DesignSystemContext$/,
          replacement: path.resolve(__dirname, 'src/canvas/contexts/CanvasDesignSystemContext.tsx'),
        },
      ],
    },
    optimizeDeps: {
      esbuildOptions: {
        plugins: [esbuildExternalizeReactPlugin],
      },
    },
    build: {
      outDir: path.resolve(__dirname, 'dist-canvas'),
      rollupOptions: {
        input: path.resolve(__dirname, 'canvas.html'),
      },
    },
    server: {
      host: '127.0.0.1',
      port: 4201,
      allowedHosts: ['localhost', 'canvas.localhost', '.localhost'],
      proxy: dsAssetsProxy(dsAssetsTarget),
    },
  }
})
