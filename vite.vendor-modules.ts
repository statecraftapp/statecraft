import { build, type Plugin as EsbuildPlugin } from 'esbuild'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'
import { buildImportmapEntries, HOST_PEERS } from './src/adapters/hostPeers'

// Pinned copies of every host peer (React, ReactDOM, the routing libraries,
// the CSS-in-JS runtimes, Vue and the rest of `src/adapters/hostPeers.ts`),
// served from the page's own origin under /vendor/. The editor, the canvas and
// every frame load them without public CDNs, so a team server with no
// internet access still works.
//
// Every file leaves the others as bare imports (`import … from "react"`). The
// importmap points each bare specifier at one of these files, so the app,
// these files and any design-system bundle share one React instance.
//
// `hostPeers.ts` names each file with `vendorUrl(name, version)`. The files
// are built from node_modules, and the build fails if the installed version
// differs from the one in the address, so a dependency bump cannot change a
// served copy without changing its address.

export interface VendorFile {
  /** Bare specifier the file stands for. */
  specifier: string
  /** npm package the file is built from. */
  name: string
  /** Version in the file's address. */
  version: string
}

const VENDOR_URL = /^\/vendor\/((?:@[^/@]+\/)?[^/@]+)@([^/]+)\/[^/]+\.js$/

/**
 * Every /vendor/ file the host peers name, by URL. Specifiers that share a URL
 * (`vue`, `@vue/runtime-core`, `@vue/runtime-dom`) share one file, built from
 * the first specifier listed.
 */
export function vendorFiles(): Map<string, VendorFile> {
  const files = new Map<string, VendorFile>()
  for (const framework of ['react', 'vue'] as const) {
    for (const [specifier, url] of Object.entries(buildImportmapEntries(framework))) {
      const m = VENDOR_URL.exec(url)
      if (!m || files.has(url)) continue
      files.set(url, { specifier, name: m[1], version: m[2] })
    }
  }
  return files
}

/** Bare specifier to /vendor/ URL, for every vendored specifier. */
function vendorSpecifierUrls(): Map<string, string> {
  const out = new Map<string, string>()
  for (const framework of ['react', 'vue'] as const) {
    for (const [specifier, url] of Object.entries(buildImportmapEntries(framework))) {
      if (VENDOR_URL.test(url)) out.set(specifier, url)
    }
  }
  return out
}

// The editor's own imports of React and the routers, rewritten to the local
// copies by `vite.config.ts` and `vite.canvas.config.ts`. The editor bundles
// every other package it uses.
const EDITOR_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-dom',
  'react-dom/client',
  'react-router-dom',
  'wouter',
  'wouter/memory-location',
]

/** Bare specifier to the URL path of its local copy, for the editor's own imports. */
export const VENDOR_URLS: Record<string, string> = Object.fromEntries(
  EDITOR_EXTERNALS.map((specifier) => {
    const url = vendorSpecifierUrls().get(specifier)
    if (!url) throw new Error(`vendor modules: no /vendor/ copy of ${specifier} in hostPeers.ts`)
    return [specifier, url]
  }),
)

// The module a file is built from, when it is not the specifier itself.
// Frames compile Vue templates in the browser, so `vue` is Vue's full build
// with the template compiler.
const VENDOR_SOURCES: Record<string, string> = {
  vue: 'vue/dist/vue.esm-browser.prod.js',
}

/** The page importmap: every React host peer, all served from this origin. */
export function pageImportmapEntries(): Record<string, string> {
  return { ...buildImportmapEntries('react'), ...VENDOR_URLS }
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

function packageName(specifier: string): string {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

function packageJson(name: string): { version: string; type?: string; module?: string; exports?: unknown } | null {
  const file = path.join(root, 'node_modules', name, 'package.json')
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/**
 * Problems that stop the /vendor/ files being built: a package that is not
 * installed, or is installed at a version other than the one in its address.
 * Each names the package.
 */
export function vendorVersionProblems(files: Map<string, VendorFile> = vendorFiles()): string[] {
  const problems: string[] = []
  const seen = new Set<string>()
  for (const { name, version } of files.values()) {
    if (seen.has(name)) continue
    seen.add(name)
    const installed = packageJson(name)?.version
    if (installed === undefined) {
      problems.push(`${name} ${version} is not installed. Run npm install.`)
    } else if (installed !== version) {
      problems.push(
        `${name} ${installed} is installed, but /vendor/ pins ${version}. ` +
          'Update its vendorUrl in src/adapters/hostPeers.ts to match.',
      )
    }
  }
  return problems
}

function checkPinnedVersions(): void {
  const problems = vendorVersionProblems()
  if (problems.length > 0) {
    throw new Error(`vendor modules: no local copy can be built for every host peer.\n  ${problems.join('\n  ')}`)
  }
}

/** Whether a package `exports` value offers an `import` or `module` entry anywhere. */
function hasEsmCondition(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  return Object.entries(value).some(([k, v]) => k === 'import' || k === 'module' || hasEsmCondition(v))
}

// React and ReactDOM ship as CommonJS only. An ES module needs its export
// names listed, so read them from the production build. Returns `null` for a
// package that ships an ES module build.
function commonJsExportNames(specifier: string): string[] | null {
  const pkg = packageJson(packageName(specifier))
  if (!pkg || pkg.type === 'module' || pkg.module || hasEsmCondition(pkg.exports)) return null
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

/**
 * The entry module for one file. An ES module package passes its names on
 * with `export *`, which never carries `default`, so `withDefault` adds the
 * default export for packages that have one.
 */
function entrySource(specifier: string, withDefault: boolean): string {
  if (specifier === 'react/jsx-dev-runtime') return JSX_DEV_RUNTIME_SOURCE
  const source = JSON.stringify(VENDOR_SOURCES[specifier] ?? specifier)
  const names = commonJsExportNames(specifier)
  if (names === null) {
    return `export * from ${source}\n${withDefault ? `export { default } from ${source}\n` : ''}`
  }
  return [`import mod from ${source}`, 'export default mod', `export const { ${names.join(', ')} } = mod`, ''].join(
    '\n',
  )
}

// Leaves every other vendored specifier as a bare import. A CommonJS
// `require("react")` inside a bundled package becomes an ES import through a
// small wrapper module, so no runtime `require` is needed.
function externalsPlugin(selfUrl: string): EsbuildPlugin {
  const others = [...vendorSpecifierUrls()].filter(([, url]) => url !== selfUrl).map(([s]) => s)
  const filter = new RegExp(`^(${others.map((s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})$`)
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
          contents: hasDefault ? `export * from ${spec}\nexport { default } from ${spec}\n` : `export * from ${spec}\n`,
          loader: 'js',
          resolveDir: root,
        }
      })
    },
  }
}

async function buildEntry(specifier: string, url: string, withDefault: boolean): Promise<string> {
  const result = await build({
    stdin: { contents: entrySource(specifier, withDefault), resolveDir: root, loader: 'js' },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    minify: true,
    legalComments: 'eof',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [externalsPlugin(url)],
    logLevel: 'silent',
  })
  return result.outputFiles[0].text
}

// Whether a package has a default export is read from the build itself:
// esbuild refuses `export { default }` from a module that has none.
async function buildOne(specifier: string, url: string): Promise<string> {
  try {
    return await buildEntry(specifier, url, true)
  } catch (err) {
    const missingDefault = /No matching export in .* for import "default"/.test(String((err as Error).message))
    if (!missingDefault) throw err
    return buildEntry(specifier, url, false)
  }
}

let built: Promise<Map<string, string>> | null = null

/** URL path to file contents, built once per process. */
export function buildVendorModules(): Promise<Map<string, string>> {
  if (!built) {
    built = (async () => {
      checkPinnedVersions()
      const files = new Map<string, string>()
      for (const [url, { specifier }] of vendorFiles()) {
        files.set(url, await buildOne(specifier, url))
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
  const urls = new Set(vendorFiles().keys())
  return {
    name: 'statecraft:vendor-modules',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '').split('?')[0]
        if (!urls.has(pathname)) {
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

// Every specifier in HOST_PEERS with an importmap URL must have a local copy.
// A URL that is neither a /vendor/ file nor a file in public/ would load from
// somewhere else, so the build stops and names the peer.
for (const framework of ['react', 'vue'] as const) {
  for (const entry of HOST_PEERS[framework]) {
    const urls = [entry.importmapUrl, ...Object.values(entry.subpathEntries ?? {})]
    for (const url of urls) {
      if (url === null || VENDOR_URL.test(url) || url.startsWith('/canvas-shims/')) continue
      throw new Error(
        `vendor modules: ${entry.specifier} has no local copy (${url}). ` +
          'Give it a vendorUrl in src/adapters/hostPeers.ts, so frames do not load it from another site.',
      )
    }
  }
}
