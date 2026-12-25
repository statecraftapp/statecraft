import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'
import { pageImportmapTag, VENDOR_URLS } from './vite.vendor-modules'

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url))

// The app's own `react`, `react-dom`, `react-router-dom` and `wouter` imports
// point at the pinned copies served from /vendor/ (see vite.vendor-modules.ts),
// the same URLs the importmap in index.html / canvas.html uses. Any custom
// design system imported via esm.sh at runtime uses `?external=react,react-dom`,
// so the browser resolves its bare imports through the importmap to the same
// files. That gives one React instance across the app and any
// dynamically-loaded package (Chakra, MUI, etc.). Without it, hook-based
// components break with "Invalid hook call".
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
export function rewriteReactToVendorPlugin(name = 'statecraft:rewrite-react-to-vendor'): Plugin {
  return {
    name,
    enforce: 'pre',
    resolveId(source) {
      const target = REACT_URL_MAP.get(source)
      if (target) return { id: target, external: true }
      return null
    },
  }
}

// Vite's dep pre-bundler runs esbuild BEFORE the plugin pipeline above.
// Without this, pre-bundled deps (e.g. server/auth) inline Vite's
// node_modules React into their bundle, creating a second React instance.
// We intercept esbuild's resolve for non-entry react imports to leave them
// bare — the browser then resolves via the importmap in index.html / canvas.html.
export const esbuildExternalizeReactPlugin = {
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

// Vite's SPA fallback returns `index.html` for any unknown path, including
// static public/ files requested with a query string (`?import` is appended
// to dynamic imports of ESM modules in dev mode). That sends HTML to the
// browser when it expects JS, breaking `source.kind: 'url'` loads of the
// prebuilt shadcn bundle. This middleware serves the listed `public/`
// subdirectories directly, ignoring query strings. Dev-only: the prod
// build copies public/ into dist/ (and dist-canvas/) where a static file
// server handles it.
export function servePublicSubdir(subdir: string) {
  return (
    req: { url?: string },
    res: import('http').ServerResponse,
    next: () => void,
  ) => {
    const root = path.resolve(ROOT_DIR, `public/${subdir}`)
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

export function serveBuiltinBundlesPlugin(
  subdirs: readonly string[],
  name = 'statecraft:serve-builtin-bundles',
): Plugin {
  return {
    name,
    configureServer(server) {
      for (const subdir of subdirs) {
        server.middlewares.use(`/${subdir}`, servePublicSubdir(subdir))
      }
    },
  }
}

// Injects the page's <script type="importmap"> at HTML transform time,
// derived from `src/adapters/hostPeers.ts` (issue #74's single source of
// truth) with React and the routing libraries pointed at /vendor/
// (`pageImportmapEntries` in vite.vendor-modules.ts). Replaces the
// `<!--@host-peers-importmap-->` placeholder so the iframe srcdoc builders
// and the host/canvas pages can't drift on peer pins. Fires for both
// `vite dev` (transformIndexHtml in middleware mode) and `vite build`
// (HTML transform during bundling).
export function injectImportmapPlugin(options: {
  name: string
  htmlFile: string
}): Plugin {
  const tag = pageImportmapTag()
  return {
    name: options.name,
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!html.includes('<!--@host-peers-importmap-->')) {
          throw new Error(
            `${options.htmlFile} must contain \`<!--@host-peers-importmap-->\` so the importmap plugin knows where to inject the importmap.`,
          )
        }
        return html.replace('<!--@host-peers-importmap-->', tag)
      },
    },
  }
}

export interface CspPolicyOptions {
  /** Space-prefixed configured backend origins (VITE_BACKEND_URL / VITE_BACKEND_SITE_URL). */
  backendOrigins: string
  /** Optional `media-src` directive value (e.g. `'self'` for editor; omitted on canvas). */
  mediaSrc?: string
  /** Extra space-separated origins appended to `connect-src` after `https://esm.sh`. */
  extraConnectSrc?: string
  /** Value for `frame-src`. */
  frameSrc: string
  /** Value for `frame-ancestors`. */
  frameAncestors: string
  /** Value for `form-action`. */
  formAction: string
}

// Content Security Policy, enforced on every dev response so any forgotten
// host fails loud in the developer's console.
//
// Shared base directives (editor and canvas parameterize the differences):
//   - `'unsafe-eval'` is mandatory: Babel-standalone in `astUtils.ts` and
//     react-live's `LivePreview` both rely on `new Function`.
//   - `'unsafe-inline'` on `script-src` covers the hand-authored inline
//     scripts (the importmap, the `require()` shim, and the React preload).
//   - `'unsafe-inline'` on `style-src` is required for CSS-in-JS runtimes
//     (Emotion / Ant Design cssinjs / Griffel / styled-components / Styletron).
//   - `blob:` on `script-src` / `worker-src` covers DS-bundle imports and
//     module workers; configured Backend origins cover `kind: local` storage
//     URLs and `/api/ds-assets/` multi-asset bundles.
//   - `style-src`, `font-src`, `img-src` use `https:`; `script-src` and
//     `connect-src` stay host-allow-listed (RCE + exfil channels).
export function cspPolicy(options: CspPolicyOptions): string {
  const { backendOrigins } = options
  const extraConnect = options.extraConnectSrc ? ` ${options.extraConnectSrc}` : ''
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:${backendOrigins} https://esm.sh`,
    "style-src 'self' 'unsafe-inline' https:",
    "font-src 'self' data: https:",
    "img-src 'self' data: blob: https:",
    ...(options.mediaSrc ? [`media-src ${options.mediaSrc}`] : []),
    `connect-src 'self'${backendOrigins} https://esm.sh${extraConnect}`,
    `frame-src ${options.frameSrc}`,
    `frame-ancestors ${options.frameAncestors}`,
    `form-action ${options.formAction}`,
    "base-uri 'self'",
    `worker-src 'self' blob:${backendOrigins}`,
    "manifest-src 'self'",
    "object-src 'none'",
  ].join('; ')
}

export interface DevCspOptions extends CspPolicyOptions {
  name: string
  /** Extra dev-only `connect-src` origins (e.g. Vite HMR WebSocket URLs). */
  devConnectSrc: string
  /** Optional extra dev-only `style-src` origins. */
  devStyleSrc?: string
  /** Value for the `Referrer-Policy` response header. */
  referrerPolicy: string
}

export function devCspPlugin(options: DevCspOptions): Plugin {
  let devPolicy = cspPolicy(options).replace(
    /connect-src ([^;]+)/,
    `connect-src $1 ${options.devConnectSrc}`,
  )
  if (options.devStyleSrc) {
    devPolicy = devPolicy.replace(
      /style-src ([^;]+)/,
      `style-src $1 ${options.devStyleSrc}`,
    )
  }
  return {
    name: options.name,
    configureServer(server) {
      server.middlewares.use((_req, res, next) => {
        // `setHeader` doesn't override an existing CSP, so any other plugin
        // setting one earlier wins — there are none today, this is the
        // single source of truth in dev.
        res.setHeader('Content-Security-Policy', devPolicy)
        res.setHeader('Referrer-Policy', options.referrerPolicy)
        res.setHeader('X-Content-Type-Options', 'nosniff')
        next()
      })
    },
  }
}

// The WebSocket origin Backend sync uses for a given backend URL.
export function wsOf(url: string | undefined): string {
  return url ? url.replace(/^http/, 'ws') : ''
}

// Resolves the Backend `.site` target for the `/api/ds-assets/` same-origin proxy
// used by multi-asset (worker / code-split) DS bundles in dev.
export function resolveDsAssetsTarget(env: Record<string, string | undefined>): string {
  return (
    env.VITE_BACKEND_SITE_URL ||
    (env.VITE_BACKEND_URL ? env.VITE_BACKEND_URL.replace('.backend.cloud', '.backend.site') : '')
  )
}

// Formats configured Backend origins as a space-prefixed string for CSP directives.
export function formatBackendOrigins(
  env: Record<string, string | undefined>,
  dsAssetsTarget: string,
): string {
  return [env.VITE_BACKEND_URL, wsOf(env.VITE_BACKEND_URL), env.VITE_BACKEND_SITE_URL || dsAssetsTarget]
    .filter(Boolean)
    .map((o) => ` ${o}`)
    .join('')
}

export function dsAssetsProxy(dsAssetsTarget: string) {
  return dsAssetsTarget
    ? {
        '/api/ds-assets': {
          target: dsAssetsTarget,
          changeOrigin: true,
        },
      }
    : undefined
}
