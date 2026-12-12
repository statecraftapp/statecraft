import { build, type Plugin as EsbuildPlugin } from 'esbuild'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'
import { buildImportmapEntries } from './src/adapters/hostPeers'

// Pinned copies of React, ReactDOM, react-router-dom and wouter, served from
// the page's own origin under /vendor/. The editor and canvas pages load them
// without public CDNs, so a team server with no internet access still starts.
//
// Every file leaves the others as bare imports (`import … from "react"`). The
// page's importmap points each bare specifier at one of these files, so the
// app, these files and any design-system bundle built with
// `?external=react,react-dom` share one React instance.
//
// The files are built from node_modules at the versions below. The build
// fails if the installed version differs, so a dependency bump cannot change
// the served React without changing these pins.

export const VENDOR_PINS: Record<string, string> = {
  react: '18.3.1',
  'react-dom': '18.3.1',
  'react-router-dom': '7.18.7',
  wouter: '3.5.0',
}

/** Bare specifier to the URL path of its local copy. */
export const VENDOR_URLS: Record<string, string> = {
  react: '/vendor/react@18.3.1/index.js',
  'react/jsx-runtime': '/vendor/react@18.3.1/jsx-runtime.js',
  'react/jsx-dev-runtime': '/vendor/react@18.3.1/jsx-dev-runtime.js',
  'react-dom': '/vendor/react-dom@18.3.1/index.js',
  'react-dom/client': '/vendor/react-dom@18.3.1/client.js',
  'react-router-dom': '/vendor/react-router-dom@7.18.7/index.js',
  wouter: '/vendor/wouter@3.5.0/index.js',
  'wouter/memory-location': '/vendor/wouter@3.5.0/memory-location.js',
}

/**
 * The page importmap: the shared host peer set, with React, ReactDOM and the
 * routing libraries pointed at the local copies. The `react/` and
 * `react-dom/` prefix entries are dropped. A prefix to esm.sh would load a
 * second React for any subpath, so an unlisted subpath fails to resolve.
 */
export function pageImportmapEntries(): Record<string, string> {
  const entries = buildImportmapEntries('react')
  delete entries['react/']
  delete entries['react-dom/']
  return { ...entries, ...VENDOR_URLS }
}

/** The `<script type="importmap">` tag for `pageImportmapEntries()`. */
export function pageImportmapTag(indent = '      '): string {
  const json = JSON.stringify({ imports: pageImportmapEntries() }, null, 2)
  const body = json
    .split('\n')
    .map((line) => indent + line)
    .join('\n')
  return `<script type="importmap">\n${body}\n    </script>`
}

const root = path.dirname(fileURLToPath(import.meta.url))
const requireFromRoot = createRequire(path.join(root, 'package.json'))

function packageJson(name: string): { version: string; type?: string; module?: string } {
  return JSON.parse(fs.readFileSync(path.join(root, 'node_modules', name, 'package.json'), 'utf8'))
}

function checkPinnedVersions(): void {
  for (const [name, pinned] of Object.entries(VENDOR_PINS)) {
    const installed = packageJson(name).version
    if (installed !== pinned) {
      throw new Error(
        `vendor modules: ${name} ${installed} is installed, but /vendor/ pins ${pinned}. ` +
          'Update VENDOR_PINS and VENDOR_URLS in vite.vendor-modules.ts to match.',
      )
    }
  }
}

// React and ReactDOM ship as CommonJS. An ES module needs its export names
// listed, so read them from the production build.
function commonJsExportNames(specifier: string): string[] | null {
  const pkg = packageJson(specifier.split('/')[0])
  if (pkg.type === 'module' || pkg.module) return null
  const previous = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  try {
    const mod = requireFromRoot(specifier)
    return Object.keys(mod).filter((k) => k !== 'default' && k !== '__esModule')
  } finally {
    process.env.NODE_ENV = previous
  }
}

// React's production `jsx-dev-runtime` exports `jsxDEV` as undefined, and its
// development build needs development React internals. Vite's dev server
// compiles JSX to `jsxDEV`, so this file maps it onto the production
// `jsx` / `jsxs` from the shared copy. Elements then come from the one React
// instance in dev too.
const JSX_DEV_RUNTIME_SOURCE = `import { Fragment, jsx, jsxs } from 'react/jsx-runtime'
export { Fragment }
export function jsxDEV(type, props, key, isStaticChildren) {
  return isStaticChildren ? jsxs(type, props, key) : jsx(type, props, key)
}
`

function entrySource(specifier: string): string {
  if (specifier === 'react/jsx-dev-runtime') return JSX_DEV_RUNTIME_SOURCE
  const names = commonJsExportNames(specifier)
  if (names === null) return `export * from ${JSON.stringify(specifier)}\n`
  return [
    `import mod from ${JSON.stringify(specifier)}`,
    'export default mod',
    `export const { ${names.join(', ')} } = mod`,
    '',
  ].join('\n')
}

// Leaves every other vendored specifier as a bare import. A CommonJS
// `require("react")` inside a bundled package becomes an ES import through a
// small wrapper module, so no runtime `require` is needed.
function externalsPlugin(self: string): EsbuildPlugin {
  const others = Object.keys(VENDOR_URLS).filter((s) => s !== self)
  const filter = new RegExp(
    `^(${others.map((s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})$`,
  )
  return {
    name: 'statecraft-vendor-externals',
    setup(b) {
      b.onResolve({ filter }, (args) => {
        if (args.kind === 'require-call') {
          return { path: args.path, namespace: 'vendor-require' }
        }
        return { path: args.path, external: true }
      })
      b.onLoad({ filter: /.*/, namespace: 'vendor-require' }, (args) => {
        const spec = JSON.stringify(args.path)
        const hasDefault = commonJsExportNames(args.path) !== null
        return {
          contents: hasDefault
            ? `export * from ${spec}\nexport { default } from ${spec}\n`
            : `export * from ${spec}\n`,
          loader: 'js',
          resolveDir: root,
        }
      })
    },
  }
}

async function buildOne(specifier: string): Promise<string> {
  const result = await build({
    stdin: { contents: entrySource(specifier), resolveDir: root, loader: 'js' },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    minify: true,
    legalComments: 'eof',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [externalsPlugin(specifier)],
    logLevel: 'silent',
  })
  return result.outputFiles[0].text
}

let built: Promise<Map<string, string>> | null = null

/** URL path to file contents, built once per process. */
export function buildVendorModules(): Promise<Map<string, string>> {
  if (!built) {
    built = (async () => {
      checkPinnedVersions()
      const files = new Map<string, string>()
      for (const [specifier, url] of Object.entries(VENDOR_URLS)) {
        files.set(url, await buildOne(specifier))
      }
      return files
    })()
  }
  return built
}

/**
 * Serves the vendor files from the dev server and writes them into the build
 * output. Registered directly in `configureServer`, so it runs before Vite's
 * own transform and the files reach the browser unchanged.
 */
export function vendorModulesPlugin(): Plugin {
  return {
    name: 'statecraft:vendor-modules',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '').split('?')[0]
        if (!pathname.startsWith('/vendor/') || !Object.values(VENDOR_URLS).includes(pathname)) {
          next()
          return
        }
        buildVendorModules().then(
          (files) => {
            res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
            res.end(files.get(pathname))
          },
          (err: unknown) => next(err),
        )
      })
    },
    async generateBundle() {
      const files = await buildVendorModules()
      for (const [url, source] of files) {
        this.emitFile({ type: 'asset', fileName: url.slice(1), source })
      }
    },
  }
}
