import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'
import fs from 'node:fs'
import { pageImportmapTag, VENDOR_URLS, vendorModulesPlugin } from './vite.vendor-modules'

// Vite config for the cross-origin canvas bundle. Builds `canvas.html` →
// `dist-canvas/`. Served by the local stack at `canvas.localhost:6311` and in dev
// at `canvas.localhost:4201` (add `127.0.0.1 canvas.localhost` to
// /etc/hosts).
//
// Kept deliberately minimal: no Backend client, no auth, no editor chrome.
// The canvas origin holds no secrets (see ARCHITECTURE.md). The React
// rewrite for hook sharing with dynamically-loaded DSes is duplicated from
// the editor's vite.config.ts rather than imported, to keep the two configs
// independently auditable. Both take the /vendor/ URLs and the page
// importmap from vite.vendor-modules.ts.

const REACT_URL_MAP = new Map<string, string>(Object.entries(VENDOR_URLS))

const REACT_MATCH = /^(react|react-dom)(\/.*)?$/
const ROUTING_MATCH = /^(react-router-dom|wouter)(\/.*)?$/

function rewriteReactToVendorPlugin(): Plugin {
  return {
    name: 'statecraft-canvas:rewrite-react-to-vendor',
    enforce: 'pre',
    resolveId(source) {
      const target = REACT_URL_MAP.get(source)
      if (target) return { id: target, external: true }
      return null
    },
  }
}

// Replaces the `<!--@host-peers-importmap-->` placeholder in canvas.html
// with the page importmap, the same one index.html gets.
function injectPageImportmapPlugin(): Plugin {
  const tag = pageImportmapTag()
  return {
    name: 'statecraft-canvas:inject-page-importmap',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!html.includes('<!--@host-peers-importmap-->')) {
          throw new Error(
            'canvas.html must contain `<!--@host-peers-importmap-->` so the importmap plugin knows where to inject the importmap.',
          )
        }
        return html.replace('<!--@host-peers-importmap-->', tag)
      },
    },
  }
}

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
        const path = qIndex === -1 ? url : url.slice(0, qIndex)
        const query = qIndex === -1 ? '' : url.slice(qIndex)
        if (path === '/' || path === '/index.html') {
          req.url = '/canvas.html' + query
        }
        next()
      })
    },
  }
}

// Canvas-origin CSP. Tighter than the editor's because this origin renders
// untrusted DS bundles. `frame-ancestors` restricts who can embed the
// canvas iframe — only the editor origin (prod + dev). `script-src`
// 'unsafe-eval' is required by react-live / Babel-standalone; the
// different-origin sandbox is the actual isolation boundary.
// `backendOrigins` is the configured backend (VITE_BACKEND_URL and
// VITE_BACKEND_SITE_URL), space-prefixed, so a self-hosted backend is allowed.
function cspPolicy(backendOrigins: string): string {
  return [
  "default-src 'self'",
  // `blob:` covers DS-bundle imports — the resolver streams the bundle
  // bytes once and `import()`s a blob URL backed by the same buffer, so a
  // second state-frame mount hits the in-realm module cache instead of
  // refetching. The remote URL never executes (we only fetch it).
  // The configured Backend origins (script-src/connect-src/worker-src):
  // a multi-asset (code-split / Web Worker) DS bundle has its entry + split
  // chunks `import()`ed from the `/api/ds-assets/` HTTP route, and spawns its
  // worker (a MODULE worker — classic workers can't load cross-origin) from the
  // same route. Without these the canvas blocks the chunk loads + the worker, so
  // the bundle never resolves and the component renders nothing. Mirrors the
  // editor's CSP in `vite.config.ts`; the two CSPs are independent and BOTH must
  // carry these for a worker DS to render.
  `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:${backendOrigins} https://esm.sh`,
  "style-src 'self' 'unsafe-inline' https:",
  "font-src 'self' data: https:",
  "img-src 'self' data: blob: https:",
  `connect-src 'self'${backendOrigins} https://esm.sh https://fonts.googleapis.com https://fonts.gstatic.com https://api.fontshare.com https://cdn.fontshare.com`,
  // The canvas spawns per-state srcdoc child iframes inside itself.
  "frame-src 'self'",
  // Who can embed *this* page as an iframe: the dev editor.
  "frame-ancestors http://localhost:* http://127.0.0.1:* http://editor.localhost:*",
  "form-action 'none'",
  "base-uri 'self'",
  `worker-src 'self' blob:${backendOrigins}`,
  "manifest-src 'self'",
  "object-src 'none'",
].join('; ')
}

// Mirror of the editor's `serveBuiltinBundlesPlugin` (see vite.config.ts).
// The canvas dynamically imports `/builtin-bundles/shadcn.js` via the
// `kind: host` resolver path. In dev, Vite routes /public assets through
// its module pipeline when requested with `?import` (the suffix Vite
// auto-appends to dynamic imports), which returns HTML instead of JS and
// hard-errors when the file lives in /public. This middleware short-circuits
// to a raw file-stream response, ignoring query strings. Dev-only — prod
// copies `public/builtin-bundles/` into `dist-canvas/builtin-bundles/`
// where the static host serves it directly.
function servePublicSubdir(subdir: string) {
  return (
    req: { url?: string },
    res: import('http').ServerResponse,
    next: () => void,
  ) => {
    const root = path.resolve(__dirname, `public/${subdir}`)
    const reqUrl = req.url?.split('?')[0] ?? '/'
    const filePath = path.join(root, reqUrl)
    if (!filePath.startsWith(root) || !fs.existsSync(filePath)) {
      next()
      return
    }
    const ext = path.extname(filePath)
    const contentType =
      ext === '.js' || ext === '.mjs' ? 'text/javascript; charset=utf-8'
      : ext === '.css' ? 'text/css; charset=utf-8'
      : ext === '.map' ? 'application/json; charset=utf-8'
      : 'application/octet-stream'
    res.setHeader('Content-Type', contentType)
    fs.createReadStream(filePath).pipe(res)
  }
}

function serveBuiltinBundlesPlugin(): Plugin {
  return {
    name: 'statecraft-canvas:serve-builtin-bundles',
    configureServer(server) {
      server.middlewares.use('/builtin-bundles', servePublicSubdir('builtin-bundles'))
      // `/canvas-shims/*` — Next.js framework primitive shims served at a
      // stable URL the iframe's importmap can point at. Shipped verbatim
      // from `public/canvas-shims/*.js` so prod and dev resolve to the
      // same module instance the DS bundle imports.
      server.middlewares.use('/canvas-shims', servePublicSubdir('canvas-shims'))
      // `/canvas-runtime/react-live.mjs`: the JSX compiler every React frame
      // loads. Built by `npm run build:canvas-runtime`.
      server.middlewares.use('/canvas-runtime', servePublicSubdir('canvas-runtime'))
    },
  }
}

function devCspPlugin(backendOrigins: string): Plugin {
  const devPolicy = cspPolicy(backendOrigins).replace(
    /connect-src ([^;]+)/,
    "connect-src $1 ws://localhost:* ws://127.0.0.1:* ws://canvas.localhost:*",
  ).replace(
    // In prod the editor is https:// (already allowed by `https:`), so builtin
    // DS stylesheets served from the editor origin (e.g. /builtin-bundles/*.css)
    // load fine. In dev the editor is http://editor.localhost:4200, which the
    // base style-src `'self' 'unsafe-inline' https:` rejects — so allow the
    // local editor origins here, mirroring the connect-src ws:// special-case.
    /style-src ([^;]+)/,
    "style-src $1 http://editor.localhost:* http://localhost:* http://127.0.0.1:*",
  )
  return {
    name: 'statecraft-canvas:dev-csp',
    configureServer(server) {
      server.middlewares.use((_req, res, next) => {
        res.setHeader('Content-Security-Policy', devPolicy)
        res.setHeader('Referrer-Policy', 'no-referrer')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        next()
      })
    },
  }
}

const esbuildExternalizeReactPlugin = {
  name: 'statecraft-canvas-externalize-react',
  setup(build: {
    onResolve: (
      options: { filter: RegExp },
      callback: (args: {
        path: string
        kind: string
      }) => { path: string; external: true } | undefined,
    ) => void
  }) {
    build.onResolve({ filter: REACT_MATCH }, (args) => {
      if (args.kind === 'entry-point') return undefined
      return { path: args.path, external: true }
    })
    build.onResolve({ filter: ROUTING_MATCH }, (args) => {
      if (args.kind === 'entry-point') return undefined
      return { path: args.path, external: true }
    })
  },
}

// The WebSocket origin Backend sync uses for a given backend URL.
function wsOf(url: string | undefined): string {
  return url ? url.replace(/^http/, 'ws') : ''
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  // Multi-asset DS bundles (worker / code-split) must be served SAME-ORIGIN as
  // the canvas so the browser will spawn their Worker. In dev, proxy the
  // Backend `/api/ds-assets/` HTTP route through this origin (canvas.localhost)
  // → the Backend deployment's `.site` host. The local stack's static server does the
  // same (scripts/local/lib/server.mjs).
  const dsAssetsTarget =
    env.VITE_BACKEND_SITE_URL ||
    (env.VITE_BACKEND_URL ? env.VITE_BACKEND_URL.replace('.backend.cloud', '.backend.site') : '')

  return {
  // Isolated dep-optimize cache: the editor (:4200) and canvas (:4201) dev
  // servers run at the same time (the editor embeds the canvas iframe), and a
  // shared default cacheDir makes them clobber each other's pre-bundled deps —
  // producing "Outdated Optimize Dep" 504s that hang the desktop WKWebView on a
  // white screen. See the matching note in `vite.config.ts`.
  cacheDir: 'node_modules/.vite/canvas',
  plugins: [
    injectPageImportmapPlugin(),
    rewriteReactToVendorPlugin(),
    vendorModulesPlugin(),
    rewriteRootToCanvasHtml(),
    serveBuiltinBundlesPlugin(),
    devCspPlugin(
      [env.VITE_BACKEND_URL, wsOf(env.VITE_BACKEND_URL), env.VITE_BACKEND_SITE_URL || dsAssetsTarget]
        .filter(Boolean)
        .map((o) => ` ${o}`)
        .join(''),
    ),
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
    proxy: dsAssetsTarget
      ? {
          '/api/ds-assets': {
            target: dsAssetsTarget,
            changeOrigin: true,
          },
        }
      : undefined,
  },
  }
})
