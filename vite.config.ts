import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import fs from 'node:fs'
import path from 'node:path'
import { pageImportmapTag, VENDOR_URLS, vendorModulesPlugin } from './vite.vendor-modules'

// The app's own `react`, `react-dom`, `react-router-dom` and `wouter` imports
// point at the pinned copies served from /vendor/ (see vite.vendor-modules.ts),
// the same URLs the importmap in index.html uses. Any custom design system
// imported via esm.sh at runtime uses `?external=react,react-dom`, so the
// browser resolves its bare imports through the importmap to the same files.
// That gives one React instance across the app and any dynamically-loaded
// package (Chakra, MUI, etc.). Without it, hook-based components break with
// "Invalid hook call".
//
// The routing libraries are included so the canvas's
// `<CanvasRouterIsolation>` wrapper (`src/canvas/routerIsolation.tsx`) and any
// design-system bundle that imports the same package share one module
// instance. The wrapper's `<MemoryRouter>` then provides a NavigationContext
// the bundle's `<Link>` can read. The editor does not otherwise depend on
// these packages.
const REACT_URL_MAP = new Map<string, string>(Object.entries(VENDOR_URLS))

const REACT_MATCH = /^(react|react-dom)(\/.*)?$/
const ROUTING_MATCH = /^(react-router-dom|wouter)(\/.*)?$/

// Intercepts at Vite's main resolveId so the source files' imports point at
// the /vendor/ URLs. Handles the source-file and prod-build paths.
function rewriteReactToVendorPlugin(): Plugin {
  return {
    name: 'statecraft:rewrite-react-to-vendor',
    enforce: 'pre',
    resolveId(source) {
      const target = REACT_URL_MAP.get(source)
      if (target) return { id: target, external: true }
      return null
    },
  }
}

// Vite's SPA fallback returns `index.html` for any unknown path, including
// static public/ files requested with a query string (`?import` is appended
// to dynamic imports of ESM modules in dev mode). That sends HTML to the
// browser when it expects JS, breaking `source.kind: 'url'` loads of the
// prebuilt shadcn bundle. This middleware serves the listed `public/`
// subdirectories directly, ignoring query strings. Dev-only: the prod
// build copies public/ into dist/ where a static file server handles it.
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
      ext === '.js' ? 'text/javascript; charset=utf-8'
      : ext === '.css' ? 'text/css; charset=utf-8'
      : ext === '.map' ? 'application/json; charset=utf-8'
      : 'application/octet-stream'
    res.setHeader('Content-Type', contentType)
    fs.createReadStream(filePath).pipe(res)
  }
}

function serveBuiltinBundlesPlugin(): Plugin {
  return {
    name: 'statecraft:serve-builtin-bundles',
    configureServer(server) {
      server.middlewares.use('/builtin-bundles', servePublicSubdir('builtin-bundles'))
      // `/canvas-shims/*` — Next.js framework primitive shims served at a
      // stable URL the iframe's importmap can point at. See
      // `public/canvas-shims/*.js` for the contents.
      server.middlewares.use('/canvas-shims', servePublicSubdir('canvas-shims'))
    },
  }
}

// Content Security Policy, enforced on every dev response so any forgotten
// host fails loud in the developer's console.
//
// Why these directives:
//   - `'unsafe-eval'` is mandatory: Babel-standalone in `astUtils.ts` and
//     react-live's `LivePreview` both rely on `new Function`. Removing it
//     means the editor can't render a single state. The AST identifier
//     ban in Phase 3 is the layered defense against the eval-realm escape.
//   - `'unsafe-inline'` on `script-src` covers the three hand-authored
//     inline scripts in `index.html` (the importmap, the `require()` shim
//     and the React preload module).
//   - `'unsafe-inline'` on `style-src` is required for every CSS-in-JS
//     runtime each design system ships with (Emotion / Ant Design
//     cssinjs / Griffel / styled-components / Styletron — all pump
//     `<style>` tags into the iframe head at render time).
//   - `frame-ancestors 'none'` supersedes `X-Frame-Options: DENY`.
//   - `img-src` is intentionally permissive (`https:`) — user JSX
//     constantly references `<img src="https://anything">`.
//
// Hosts allow-listed in `connect-src` / `script-src` (the two directives
// where loosening to `https:` would defeat the security goal — script-src
// gates RCE, connect-src gates exfil):
//   the configured Backend origins (WS sync, storage URLs for `kind: local`,
//     and the HTTP routes, including the `/api/ds-assets/` route that serves
//     code-split / Web-Worker design-system bundles; also in
//     `script-src`/`worker-src`)
//   `esm.sh` (design-system host peers and `kind: npm` imports)
// React, the routing libraries, fonts and the Tailwind script come from
// 'self'.
// `style-src`, `font-src`, `img-src` use the `https:` wildcard — CSS,
// fonts, and images can't reach JS state (auth tokens) and CSS-based
// network beacons would already pass through `img-src https:` regardless.
// `backendOrigins` is the configured backend (VITE_BACKEND_URL and
// VITE_BACKEND_SITE_URL), space-prefixed, so a self-hosted backend is allowed.
function cspPolicy(backendOrigins: string): string {
  return [
  "default-src 'self'",
  // The configured Backend origins here are load-bearing for `kind: local`
  // design systems: the resolver imports the daemon-published bundle via
  // `import(<storage url>)`, which CSP routes through `script-src` (not
  // `connect-src`).
  // Without it, Firefox + Chrome refuse to evaluate the module with
  // "Loading failed for the module" / "Refused to execute script", and the
  // resolver surfaces a generic "error loading dynamically imported
  // module". `connect-src` below already covers Backend; both directives
  // must list it for the bundle path to work end-to-end.
  // `blob:` covers DS-bundle imports — the resolver streams bytes once
  // and `import()`s a blob URL backed by the same buffer so a second
  // state-frame mount hits the in-realm module cache instead of
  // refetching. The remote URL never executes (we only fetch it).
  // The configured Backend origins also cover multi-asset (code-split /
  // Web Worker) design-system bundles: their entry + split chunks load via
  // `import()` of the `/api/ds-assets/<id>/<hash>/…` HTTP route on the
  // configured site URL. `worker-src` below also lists them for the module-worker script.
  `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:${backendOrigins} https://esm.sh`,
  // CSP enforces resource type per directive: `style-src https:` only allows
  // HTTPS stylesheets (link rel=stylesheet / @import / inline `style=""`),
  // not arbitrary HTTPS scripts. Same for fonts. Honest threat assessment:
  // CSS can fingerprint DOM via attribute selectors + `background: url(...)`,
  // but image URLs already go through `img-src https:`, auth tokens live in
  // localStorage (JS-only, not CSS-readable), and per-state iframes scope
  // CSS to the designer's own JSX (not editor chrome). Net new risk: nil.
  // Keeping `script-src` and `connect-src` host-allow-listed since those are
  // the actual exfil + RCE channels.
  "style-src 'self' 'unsafe-inline' https:",
  "font-src 'self' data: https:",
  "img-src 'self' data: blob: https:",
  "media-src 'self'",
  // The dev policy adds `ws://localhost:*` + `ws://127.0.0.1:*` below for
  // Vite HMR.
  `connect-src 'self'${backendOrigins} https://esm.sh`,
  // `frame-src` must allow the cross-origin canvas iframe
  // (canvas.localhost in dev). The
  // canvas origin holds no secrets and isolates the JS attack surface
  // of user-supplied design-system bundles — see the canvas-isolation
  // ARCHITECTURE.md.
  "frame-src 'self' http://canvas.localhost:* http://127.0.0.1:*",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'self'",
  // The configured Backend origins: a code-split DS bundle spawns its
  // worker as a module worker fetched from the `/api/ds-assets/` route (must be
  // a MODULE worker — browsers block classic workers loaded cross-origin).
  `worker-src 'self' blob:${backendOrigins}`,
  "manifest-src 'self'",
  "object-src 'none'",
].join('; ');
}

// Injects the host page's <script type="importmap"> at index.html
// transform time, derived from `src/adapters/hostPeers.ts` (issue #74's
// single source of truth) with React and the routing libraries pointed at
// /vendor/ (`pageImportmapEntries` in vite.vendor-modules.ts). Replaces the
// `<!--@host-peers-importmap-->`
// placeholder in index.html with the generated tag so the iframe srcdoc
// builders and the host page can't drift on peer pins. Fires for both
// `vite dev` (transformIndexHtml in middleware mode) and `vite build`
// (HTML transform during bundling).
function injectHostPeersImportmapPlugin(): Plugin {
  const tag = pageImportmapTag()
  return {
    name: 'statecraft:inject-host-peers-importmap',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!html.includes('<!--@host-peers-importmap-->')) {
          throw new Error(
            'index.html must contain `<!--@host-peers-importmap-->` so the host-peers Vite plugin knows where to inject the importmap.',
          )
        }
        return html.replace('<!--@host-peers-importmap-->', tag)
      },
    },
  }
}

function devCspPlugin(backendOrigins: string): Plugin {
  // Dev-only: Vite HMR uses `ws://127.0.0.1:4200`. Extend `connect-src` so
  // the live-reload connection survives the CSP.
  const devPolicy = cspPolicy(backendOrigins).replace(
    /connect-src ([^;]+)/,
    "connect-src $1 ws://localhost:* ws://127.0.0.1:* ws://editor.localhost:*",
  );
  return {
    name: 'statecraft:dev-csp',
    configureServer(server) {
      server.middlewares.use((_req, res, next) => {
        // `setHeader` doesn't override an existing CSP, so any other plugin
        // setting one earlier wins — there are none today, this is the
        // single source of truth in dev.
        res.setHeader('Content-Security-Policy', devPolicy);
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        next();
      });
    },
  };
}

// Vite's dep pre-bundler runs esbuild BEFORE the plugin pipeline above.
// Without this, pre-bundled deps (e.g. server/auth) inline Vite's
// node_modules React into their bundle, creating a second React instance.
// We intercept esbuild's resolve for non-entry react imports to leave them
// bare — the browser then resolves via the importmap in index.html.
const esbuildExternalizeReactPlugin = {
  name: 'statecraft-externalize-react',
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
  const dsAssetsTarget =
    env.VITE_BACKEND_SITE_URL ||
    (env.VITE_BACKEND_URL ? env.VITE_BACKEND_URL.replace('.backend.cloud', '.backend.site') : '')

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
    injectHostPeersImportmapPlugin(),
    rewriteReactToVendorPlugin(),
    vendorModulesPlugin(),
    serveBuiltinBundlesPlugin(),
    devCspPlugin(
      [env.VITE_BACKEND_URL, wsOf(env.VITE_BACKEND_URL), env.VITE_BACKEND_SITE_URL || dsAssetsTarget]
        .filter(Boolean)
        .map((o) => ` ${o}`)
        .join(''),
    ),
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
