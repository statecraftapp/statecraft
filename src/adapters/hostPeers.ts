/**
 * Single source of truth for the host's peer set.
 *
 * Seven consumers across the editor + daemon + worker need to agree on which
 * React/Vue ecosystem packages the host pins, how they're externalised by the
 * bundler, which are locked from per-DS overrides, and how the server-side
 * render harness should resolve them. Historically each consumer carried its
 * own hand-authored list, and the lists drifted (see issue #74). The last case
 * left the worker's `requireShim` unable to resolve `clsx` and friends, which
 * halted the DS-import render check.
 *
 * Each `PeerEntry` answers all four questions in one row. Consumers derive
 * what they need by filtering on the field that matters to them:
 *
 *   - host page importmap (`index.html`)     → entries where `importmapUrl !== null`
 *     (`pageImportmapEntries` in vite.vendor-modules.ts)
 *   - iframe srcdoc importmaps (React/Vue)   → entries where `importmapUrl !== null`
 *   - `/vendor/` files                       → every `importmapUrl` made by `vendorUrl`
 *     (`vendorFiles` in vite.vendor-modules.ts)
 *
 * Every peer loads from the page's own origin. Statecraft runs on the user's
 * machine or on a team server that may have no internet access, so a frame
 * must never depend on a public CDN. `vite.vendor-modules.ts` builds each
 * `/vendor/` file from `node_modules` at the version in its address, and
 * `scripts/check-no-cdn.mjs` fails if a CDN address appears in this file.
 *   - Vite externals (`computeBaseExternals`)→ entries where `externalSpec !== null`
 *   - daemon externals (`bundler.rs`)        → `liveBaselineExternals(framework)`
 *   - locked-peer guard (`yamlSchema.ts`)    → entries where `locked === true`
 *   - worker render harness                  → dispatch on `workerResolver`
 *
 * Mechanism 2 (per-DS peer pins) consumes the importmap entries as the base
 * layer: a design system's declared `peers:` are merged on top, with locked
 * specifiers refusing to be overridden (see `buildFrameImportmapEntries`).
 *
 * `importmapUrl` and `externalSpec` are independently nullable to model
 * pre-existing drifts honestly:
 *   - `scheduler`: locked (React internal), but absent from both importmaps and
 *     not externalised, because the browser hoists it via react's resolved URL.
 *   - `react-dom/client`: locked, with its URL carried by `react-dom`'s
 *     `subpathEntries` so flattening produces a single entry.
 *   - `next/*`: importmap entries point at hand-authored shims under
 *     `public/canvas-shims/`; the worker has a parallel shim set in
 *     `services/journey-worker/src/peerShims.ts` (`workerResolver: 'shim'`).
 *
 * The two externals consumers stopped taking the same answer in issue #280.
 * `externalSpec` was doing two jobs — keeping a module a singleton with the
 * frame (identity), and naming a default version for packages that merely
 * benefit from being shared. A `kind: live` design system is a real repo that
 * has already resolved a version, so it takes only the identity subset
 * (`liveBaselineExternals`); `kind: npm` has no repo to read from and keeps
 * the full set. See `liveBaselineExternals` below for the whole argument.
 *
 * A parity script (`scripts/check-peer-parity.ts`, added in PR 5) regex-
 * extracts the Rust lists and asserts each against its derivation here, so the
 * daemon never drifts from this file. Codegen was rejected: the lists change
 * maybe quarterly, and codegen adds toolchain complexity for very little
 * return.
 */

/**
 * How the journey-worker's headless render harness obtains a module when a
 * bundle emits a bare import for this specifier. The harness wraps Node's
 * `require()` to dispatch on this field.
 *
 *   - `pinned-react`  Return the worker's passed-in React instance. Used only
 *                     for `react` itself; every other React-family module
 *                     (`react-dom`, `react-dom/client`, jsx-runtime) is
 *                     `worker-node`. The worker's `package.json` pins
 *                     matching versions so they share state.
 *   - `pinned-vue`    Return the worker's single Vue instance. Unlike the React
 *                     case this covers `vue`, `@vue/runtime-dom` and
 *                     `@vue/runtime-core` together, because `vue`'s dist build
 *                     inlines the other two, so resolving them separately out
 *                     of node_modules would hand the bundle a second runtime.
 *                     The consequence is worse than for React: Vue's vnode
 *                     markers (`Fragment`, `Text`, …) are plain `Symbol()`
 *                     rather than `Symbol.for()`, so vnodes made by one copy
 *                     are silently refused by the other. `@vue/shared` stays
 *                     `worker-node`; it is stateless utilities, safe to
 *                     duplicate.
 *   - `shim`          Load from `services/journey-worker/src/peerShims.ts`.
 *                     The real package can't run server-side (next/* needs
 *                     the `next dev`/`next build` runtime); the shim mirrors
 *                     the browser shims under `public/canvas-shims/`.
 *   - `worker-node`   Resolve via the worker's own `node_modules` (the
 *                     `require()` fallback). The parity script asserts every
 *                     such specifier appears as a runtime dependency in
 *                     `services/journey-worker/package.json`.
 */
export type WorkerResolver = 'pinned-react' | 'pinned-vue' | 'shim' | 'worker-node';

export type PeerEntry = {
  /** Bare import specifier, e.g. `"clsx"` or `"@radix-ui/react-slot"`. */
  specifier: string;
  /**
   * URL the browser importmap maps this specifier to, or `null` if the
   * specifier isn't in any importmap (e.g. `scheduler`, hoisted transitively).
   */
  importmapUrl: string | null;
  /**
   * Specifier string passed to the bundler's `external` list, or `null` if
   * this entry isn't externalised. Usually equals `specifier`; nullable to
   * model importmap-only entries like `@ant-design/colors` (browser-only
   * convenience, not externalised because no DS bundle declares it as a
   * direct dep).
   */
  externalSpec: string | null;
  /**
   * If true, a design system's `peers:` block cannot override this entry.
   * Locked specifiers are ones where two module instances would break the
   * runtime contract (React identity, router context, Next shims).
   */
  locked: boolean;
  /** See {@link WorkerResolver}. */
  workerResolver: WorkerResolver;
  /**
   * Extra importmap entries that share this specifier's identity but appear
   * as distinct keys in the importmap, such as `react-dom/client`.
   */
  subpathEntries?: Record<string, string>;
  /**
   * Prefixes a design system's `peers:` may not repoint, such as `react/`.
   * They are not importmap keys. A prefix entry would send every unlisted
   * subpath somewhere, and the only copies Statecraft has are the files
   * listed above, so an unlisted subpath fails to resolve instead.
   */
  lockedPrefixes?: string[];
};

/**
 * Address of a file Statecraft serves from the page's own origin.
 * `vite.vendor-modules.ts` builds it from `node_modules/<name>`, and fails
 * the build if the installed version is not `version`.
 *
 * Origin-relative. A frame builder makes it absolute, because a srcdoc frame
 * resolves importmap URLs against `about:srcdoc` in WebKit (issue #221).
 */
export function vendorUrl(name: string, version: string, file = 'index'): string {
  return `/vendor/${name}@${version}/${file}.js`;
}

const REACT_VERSION = '18.3.1';

/**
 * React-side peers. Keep the order of this array stable: the parity script
 * compares it set-wise against the daemon's Rust list, but human reviewers
 * compare it sequentially against `index.html`.
 */
const REACT_PEERS: PeerEntry[] = [
  // Every /vendor/ file leaves the other vendored packages as bare imports,
  // so react-dom and the bundle's components share the importmap's React.
  // `react/jsx-dev-runtime` is there for development builds, such as a
  // Vite dev server's.
  {
    specifier: 'react',
    importmapUrl: vendorUrl('react', REACT_VERSION),
    externalSpec: 'react',
    locked: true,
    workerResolver: 'pinned-react',
    subpathEntries: {
      'react/jsx-dev-runtime': vendorUrl('react', REACT_VERSION, 'jsx-dev-runtime'),
    },
    lockedPrefixes: ['react/'],
  },
  {
    specifier: 'react-dom',
    importmapUrl: vendorUrl('react-dom', REACT_VERSION),
    externalSpec: 'react-dom',
    locked: true,
    workerResolver: 'worker-node',
    subpathEntries: {
      'react-dom/client': vendorUrl('react-dom', REACT_VERSION, 'client'),
    },
    lockedPrefixes: ['react-dom/'],
  },
  // Tracked separately for the locked-peer guard and worker-resolver
  // bookkeeping; the actual importmap URL lives in `react-dom`'s
  // `subpathEntries` above so flattening produces a single entry.
  {
    specifier: 'react-dom/client',
    importmapUrl: null,
    externalSpec: null,
    locked: true,
    workerResolver: 'worker-node',
  },
  // Vite library mode emits bare imports for the automatic JSX runtime;
  // the daemon externalises it so the bundle stays slim. Unlocked as a row,
  // but a design system still cannot repoint it, because it falls under the
  // locked `react/` prefix.
  {
    specifier: 'react/jsx-runtime',
    importmapUrl: vendorUrl('react', REACT_VERSION, 'jsx-runtime'),
    externalSpec: 'react/jsx-runtime',
    locked: false,
    workerResolver: 'worker-node',
  },
  // React's internal task-scheduling package. Two copies would mean two
  // task queues and broken concurrent-mode behaviour, so it's locked. The
  // browser pulls it transitively via react's resolved URL; the daemon
  // doesn't list it as an external because no first-party DS bundle
  // declares it as a direct peer.
  {
    specifier: 'scheduler',
    importmapUrl: null,
    externalSpec: null,
    locked: true,
    workerResolver: 'worker-node',
  },
  {
    specifier: '@emotion/react',
    importmapUrl: vendorUrl('@emotion/react', '11.14.0'),
    externalSpec: '@emotion/react',
    locked: false,
    workerResolver: 'worker-node',
  },
  {
    specifier: '@emotion/styled',
    importmapUrl: vendorUrl('@emotion/styled', '11.14.0'),
    externalSpec: '@emotion/styled',
    locked: false,
    workerResolver: 'worker-node',
  },
  {
    specifier: '@emotion/cache',
    importmapUrl: vendorUrl('@emotion/cache', '11.14.0'),
    externalSpec: '@emotion/cache',
    locked: false,
    workerResolver: 'worker-node',
  },
  {
    specifier: '@ant-design/cssinjs',
    importmapUrl: vendorUrl('@ant-design/cssinjs', '1.21.1'),
    externalSpec: '@ant-design/cssinjs',
    locked: false,
    workerResolver: 'worker-node',
  },
  // Importmap-only conveniences. Useful for url-source bundles that pull these
  // in directly, but not part of the bundler's externals baseline (no DS YAML
  // has yet needed them as a declared peer).
  {
    specifier: '@ant-design/colors',
    importmapUrl: vendorUrl('@ant-design/colors', '6.0.0'),
    externalSpec: null,
    locked: false,
    workerResolver: 'worker-node',
  },
  {
    specifier: '@ant-design/fast-color',
    importmapUrl: vendorUrl('@ant-design/fast-color', '2.0.6'),
    externalSpec: null,
    locked: false,
    workerResolver: 'worker-node',
  },
  {
    specifier: '@rc-component/qrcode',
    importmapUrl: vendorUrl('@rc-component/qrcode', '1.0.0'),
    externalSpec: null,
    locked: false,
    workerResolver: 'worker-node',
  },
  {
    specifier: '@griffel/react',
    importmapUrl: vendorUrl('@griffel/react', '1.5.27'),
    externalSpec: '@griffel/react',
    locked: false,
    workerResolver: 'worker-node',
  },
  {
    specifier: 'class-variance-authority',
    importmapUrl: vendorUrl('class-variance-authority', '0.7.1'),
    externalSpec: 'class-variance-authority',
    locked: false,
    workerResolver: 'worker-node',
  },
  {
    specifier: 'clsx',
    importmapUrl: vendorUrl('clsx', '2.1.1'),
    externalSpec: 'clsx',
    locked: false,
    workerResolver: 'worker-node',
  },
  {
    specifier: 'tailwind-merge',
    importmapUrl: vendorUrl('tailwind-merge', '3.5.0'),
    externalSpec: 'tailwind-merge',
    locked: false,
    workerResolver: 'worker-node',
  },
  {
    specifier: '@radix-ui/react-slot',
    importmapUrl: vendorUrl('@radix-ui/react-slot', '1.2.4'),
    externalSpec: '@radix-ui/react-slot',
    locked: false,
    workerResolver: 'worker-node',
  },
  {
    specifier: 'styled-components',
    importmapUrl: vendorUrl('styled-components', '5.3.11'),
    externalSpec: 'styled-components',
    locked: false,
    workerResolver: 'worker-node',
  },
  {
    specifier: 'styletron-react',
    importmapUrl: vendorUrl('styletron-react', '6.1.1'),
    externalSpec: 'styletron-react',
    locked: false,
    workerResolver: 'worker-node',
  },
  {
    specifier: 'styletron-engine-atomic',
    importmapUrl: vendorUrl('styletron-engine-atomic', '1.5.0'),
    externalSpec: 'styletron-engine-atomic',
    locked: false,
    workerResolver: 'worker-node',
  },
  // Routing libraries, pinned so the canvas's `<CanvasRouterIsolation>`
  // wrapper and any DS bundle that imports these share one module
  // instance. Without the pin (and the matching daemon-side baseline
  // external), a bundled `<Link>` and the wrapper's `<MemoryRouter>` live
  // in two different NavigationContexts; `useContext` returns null and
  // the canvas crashes with `h.useContext(...) is null`.
  {
    specifier: 'react-router-dom',
    importmapUrl: vendorUrl('react-router-dom', '7.18.7'),
    externalSpec: 'react-router-dom',
    locked: true,
    workerResolver: 'worker-node',
  },
  {
    specifier: 'wouter',
    importmapUrl: vendorUrl('wouter', '3.5.0'),
    externalSpec: 'wouter',
    locked: true,
    workerResolver: 'worker-node',
  },
  {
    specifier: 'wouter/memory-location',
    importmapUrl: vendorUrl('wouter', '3.5.0', 'memory-location'),
    externalSpec: 'wouter/memory-location',
    locked: true,
    workerResolver: 'worker-node',
  },
  {
    specifier: '@tanstack/react-router',
    importmapUrl: vendorUrl('@tanstack/react-router', '1.168.21'),
    externalSpec: '@tanstack/react-router',
    locked: true,
    workerResolver: 'worker-node',
  },
  // Next.js framework primitives are inert shims. The browser canvas
  // serves them from `public/canvas-shims/`; the worker provides parallel
  // Node-side shims in `services/journey-worker/src/peerShims.ts` because
  // the real next packages are tightly coupled to the `next dev`/
  // `next build` runtime and do not function standalone.
  {
    specifier: 'next/link',
    importmapUrl: '/canvas-shims/next-link.js',
    externalSpec: 'next/link',
    locked: true,
    workerResolver: 'shim',
  },
  {
    specifier: 'next/navigation',
    importmapUrl: '/canvas-shims/next-navigation.js',
    externalSpec: 'next/navigation',
    locked: true,
    workerResolver: 'shim',
  },
  {
    specifier: 'next/router',
    importmapUrl: '/canvas-shims/next-router.js',
    externalSpec: 'next/router',
    locked: true,
    workerResolver: 'shim',
  },
];

/**
 * Default in-iframe Vue 3 runtime version. The scratch SFC compiler
 * (`@vue/compiler-sfc`) must match this exact version, because Vue's compiler
 * and runtime are version-locked by design. Pinning the compiler to the runtime
 * version (rather than floating `^3.5.0` to the newest patch) stops the scratch
 * toolchain install ETARGETing on a freshly-published `vue` patch whose
 * lockstep `@vue/compiler-*` siblings have not propagated yet (#177).
 *
 * Single source of truth on the TS side. The Rust side mirrors it as
 * `DEFAULT_VUE_VERSION` in `daemon/core/src/importer/bundler.rs`; keep the two
 * in lockstep (same convention as `REACT_IDENTITY_EXTERNALS` /
 * `scripts/check-peer-parity.ts`). A per-design-system `vueVersion` (manifest
 * `--vue-version`) overrides this runtime URL and the scratch compiler pin
 * together.
 */
export const DEFAULT_VUE_VERSION = '3.5.47';

/**
 * Address of Statecraft's own Vue 3 runtime with the template compiler
 * (`vue/dist/vue.esm-browser.prod.js`) at `version`, or `null` when
 * Statecraft has no copy of that version. Only `DEFAULT_VUE_VERSION` ships.
 */
export function vueRuntimeUrl(version: string): string | null {
  return version === DEFAULT_VUE_VERSION ? vendorUrl('vue', version) : null;
}

/** Address of Statecraft's own `@vue/shared` at `version`, or `null`. */
export function vueSharedUrl(version: string): string | null {
  return version === DEFAULT_VUE_VERSION ? vendorUrl('@vue/shared', version) : null;
}

const DEFAULT_VUE_RUNTIME = vendorUrl('vue', DEFAULT_VUE_VERSION);

/**
 * Vue-side peers. CSS-in-JS for Vue is rare in the wild (Naive UI uses a plain
 * runtime, Element Plus uses scoped CSS), so peers are added lazily as users
 * hit them.
 *
 * Every entry with an `externalSpec` needs an `importmapUrl`. The two fields
 * are halves of one contract: `externalSpec` tells the bundler "don't inline
 * this, the host provides it", and `importmapUrl` is the host providing it.
 * Until 2026-09-01 the three `@vue/*` entries declared the first and not the
 * second, so a bundle that imported any of them built green, passed the render
 * check (the worker resolves them from its own node_modules) and then died on
 * the canvas with `Module name, '@vue/shared' does not resolve to a valid URL`,
 * leaving a blank frame with the DS bundle never loaded. vue-vben-admin is the
 * first design system to import one; `scripts/check-peer-parity.ts` now fails
 * the build if the pair is ever split again.
 */
const VUE_PEERS: PeerEntry[] = [
  {
    specifier: 'vue',
    importmapUrl: DEFAULT_VUE_RUNTIME,
    externalSpec: 'vue',
    locked: true,
    workerResolver: 'pinned-vue',
  },
  {
    // Stateless helpers (`isString`, `hasOwn`, …). A second copy is harmless
    // at runtime, which is why the worker resolves it from node_modules rather
    // than folding it into the pinned runtime.
    //
    // Locked anyway, and the reason is version lockstep rather than identity:
    // `buildVueImportmapJson` re-points all four Vue pins together from one
    // `vueVersion`, passing them as `alsoLocked`, so a design system has never
    // been able to override this one in practice. Saying so in the row is what
    // makes `liveBaselineExternals` keep it externalised (issue #280) — a
    // `@vue/shared` inlined at one version beside a `vue` pinned at another is
    // a mismatch nothing would report.
    specifier: '@vue/shared',
    importmapUrl: vendorUrl('@vue/shared', DEFAULT_VUE_VERSION),
    externalSpec: '@vue/shared',
    locked: true,
    workerResolver: 'worker-node',
  },
  {
    // Deliberately points at the same module as `vue`. `vue`'s dist build
    // inlines runtime-dom and runtime-core and re-exports their full surface,
    // and a second runtime copy does more than waste bytes: Vue's vnode markers
    // (`Fragment`, `Text`, …) are plain `Symbol()` rather than `Symbol.for()`,
    // so vnodes minted by one copy are silently refused by the other. Same
    // reasoning as the worker's `pinned-vue`. `buildVueImportmapJson`
    // re-points all three together when a DS pins its own `vueVersion`.
    //
    // Locked for that reason: this alias resolves to the `vue` runtime, so a
    // design system repointing it lands a second copy just as surely as
    // repointing `vue` itself would. It read `locked: false` until issue #276,
    // which was harmless only because no consumer honoured `locked` at all.
    specifier: '@vue/runtime-core',
    importmapUrl: DEFAULT_VUE_RUNTIME,
    externalSpec: '@vue/runtime-core',
    locked: true,
    workerResolver: 'pinned-vue',
  },
  {
    specifier: '@vue/runtime-dom',
    importmapUrl: DEFAULT_VUE_RUNTIME,
    externalSpec: '@vue/runtime-dom',
    locked: true,
    workerResolver: 'pinned-vue',
  },
];

export const HOST_PEERS: { react: PeerEntry[]; vue: PeerEntry[] } = {
  react: REACT_PEERS,
  vue: VUE_PEERS,
};

/**
 * Flatten a framework's peer list into the `{ specifier: url }` shape an
 * importmap consumer needs. Each entry's `importmapUrl` (if non-null) and
 * every key in its `subpathEntries` become flat top-level entries.
 *
 * Used by the Vite plugin that injects index.html's importmap, and by
 * `buildFrameImportmapEntries` below, which both frame srcdoc builders go
 * through. Centralising the loop keeps these callers from disagreeing about
 * details such as whether to include subpath entries (they all should).
 */
export function buildImportmapEntries(
  framework: 'react' | 'vue',
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of HOST_PEERS[framework]) {
    if (entry.importmapUrl !== null) {
      out[entry.specifier] = entry.importmapUrl;
    }
    if (entry.subpathEntries) {
      for (const [key, url] of Object.entries(entry.subpathEntries)) {
        out[key] = url;
      }
    }
  }
  return out;
}

/**
 * Importmap keys a design system may never repoint, for the framework given.
 *
 * A locked `PeerEntry` contributes its own specifier, every key in its
 * `subpathEntries` and every one of its `lockedPrefixes`. The prefixes
 * (`react/`, `react-dom/`) have to be matched as prefixes:
 * `react/jsx-runtime` is carried as its own `PeerEntry` with `locked: false`
 * (it is tracked for the externals list), so an exact-match check would let a
 * design system repoint it and load a second React — the precise failure the
 * locked list exists to prevent.
 */
function lockedImportmapKeys(framework: 'react' | 'vue'): {
  exact: Set<string>;
  prefixes: string[];
} {
  const exact = new Set<string>();
  const prefixes: string[] = [];
  for (const entry of HOST_PEERS[framework]) {
    if (!entry.locked) continue;
    exact.add(entry.specifier);
    const own = entry.lockedPrefixes ?? [];
    for (const key of Object.keys(entry.subpathEntries ?? {})) {
      if (key.endsWith('/')) prefixes.push(key);
      else if (!own.some((p) => key.startsWith(p))) exact.add(key);
    }
    prefixes.push(...own);
  }
  return { exact, prefixes };
}

/**
 * Whether `specifier` names a host pin that must stay a singleton with the
 * host. Checked in two places that must agree: the YAML schema, which rejects
 * such a peer at validation time, and `buildFrameImportmapEntries` below,
 * which refuses to apply one that got through anyway.
 *
 * The union across both frameworks is deliberate. One `DesignSystemYaml`
 * schema serves React and Vue, and at validation time the framework is not
 * always settled — so a React design system cannot declare a peer named `vue`
 * either. Nothing legitimate wants to.
 */
export function lockedPeerKeys(): { exact: string[]; prefixes: string[] } {
  const exact = new Set<string>();
  const prefixes = new Set<string>();
  for (const framework of ['react', 'vue'] as const) {
    const keys = lockedImportmapKeys(framework);
    for (const k of keys.exact) exact.add(k);
    for (const p of keys.prefixes) prefixes.add(p);
  }
  return { exact: [...exact].sort(), prefixes: [...prefixes].sort() };
}

export function isLockedPeerSpecifier(specifier: string): boolean {
  const { exact, prefixes } = lockedPeerKeys();
  if (exact.includes(specifier)) return true;
  return prefixes.some((p) => specifier.startsWith(p));
}

/**
 * Specifiers a `kind: live` bundle must externalise, for the framework given.
 *
 * `externalSpec` answers two different questions, and issue #280 is the point
 * where they stopped having the same answer:
 *
 *   - **Identity.** The frame creates the React root, runs react-live's
 *     transpile/eval, and mounts the router provider. The bundle's components
 *     must come from the same React our root renders, and its `<Link>` must
 *     read the same router context our provider set. Two copies is a broken
 *     frame, not a version disagreement.
 *   - **A default.** Everything else — `styled-components`, Emotion, `clsx`,
 *     `tailwind-merge`, `class-variance-authority`, `@radix-ui/react-slot`,
 *     the styletron and Ant Design internals — is externalised for softer
 *     reasons: bundle size, and sharing one instance with `additionalModules`.
 *     Once externalised, *something* has to name a version, and that something
 *     is a URL hand-typed into this file. That is where staleness lives:
 *     `styled-components` was pinned to 5.3.11 in April 2026, and v6 had
 *     shipped in June 2023.
 *
 * A `kind: live` design system is a real repo on disk that has already
 * resolved a version, so it needs the first job and not the second. It gets
 * the identity set; everything else stays inlined at the version the repo
 * itself installs. `kind: npm` has no repo to read from, so `computeBaseExternals`
 * keeps the full `externalSpec` set and `peers:` remains the only lever there.
 *
 * The filter is deliberately NOT `entry.locked`. `react/jsx-runtime` is an
 * unlocked `PeerEntry` — it needs an `externalSpec` of its own — that resolves
 * in the browser through the locked `react/` prefix, so dropping it would
 * inline a second JSX runtime against the host's React. The question is
 * "does this specifier resolve to a locked importmap key", under the same
 * exact-then-prefix rule `buildFrameImportmapEntries` applies, not "is this
 * row flagged locked".
 *
 * Mirrored on the daemon side by `REACT_IDENTITY_EXTERNALS` /
 * `VUE_IDENTITY_EXTERNALS` in `daemon/core/src/importer/bundler.rs`, diffed
 * against this by `scripts/check-peer-parity.ts` check 1a.
 */
export function liveBaselineExternals(framework: 'react' | 'vue'): string[] {
  const { exact, prefixes } = lockedImportmapKeys(framework);
  const out: string[] = [];
  for (const entry of HOST_PEERS[framework]) {
    if (entry.externalSpec === null) continue;
    const spec = entry.externalSpec;
    if (exact.has(spec) || prefixes.some((p) => spec.startsWith(p))) {
      out.push(spec);
    }
  }
  return out;
}

/**
 * The complement: externalised for a `kind: npm` bundle but inlined for a
 * `kind: live` one. Read by nothing at build time — it exists so the daemon's
 * unresolved-import message can say *why* a package that used to resolve
 * stopped resolving, and so `check-peer-parity` can assert the two halves
 * together still cover every `externalSpec` (a peer added to this file cannot
 * land in neither list and silently lose its message).
 */
export function droppedLiveExternals(framework: 'react' | 'vue'): string[] {
  const identity = new Set(liveBaselineExternals(framework));
  return HOST_PEERS[framework]
    .map((e) => e.externalSpec)
    .filter((s): s is string => s !== null && !identity.has(s));
}

/** A design system's own pin, from the YAML `peers:` block. */
export type DeclaredPeer = { specifier: string; url: string };

/**
 * Build the importmap for a state frame: the host baseline, then the design
 * system's own `peers:` applied over it.
 *
 * **A locked host pin wins; a non-locked host pin loses to the design
 * system's own.** That is what `PeerEntry.locked` has always meant, and it is
 * the whole of the rule. Two copies of React or Vue in one frame is fatal —
 * vnodes minted by one runtime are silently refused by the other, and the
 * portal/ref bridge breaks — so those pins are not negotiable. A CSS-in-JS
 * runtime pinned at a version older than the library needs is merely a
 * preference of ours, and the design system's own build knows better.
 *
 * Both frame builders route through here so they cannot drift. Before issue
 * #276 they expressed host-wins two different ways (React filled only absent
 * keys, Vue spread peers underneath the baseline) and neither consulted
 * `locked` at all, so every host pin behaved as if it were locked. That made
 * `peers:` inert for exactly the packages it was added for — the comment on
 * the schema's `PeerZ` names "styled-components v6" as the motivating case.
 *
 * `alsoLocked` carries entries the frame injects that are not host peers but
 * are equally non-negotiable (React frames add `react-live`, the iframe's own
 * transpiler; Vue frames add the `vueVersion`-resolved runtime URLs).
 */
export function buildFrameImportmapEntries(
  framework: 'react' | 'vue',
  peers: ReadonlyArray<DeclaredPeer> | undefined,
  alsoLocked: Record<string, string> = {},
  ownPeers: Record<string, string> = {},
): Record<string, string> {
  const imports = buildImportmapEntries(framework);
  for (const [key, url] of Object.entries(alsoLocked)) imports[key] = url;

  for (const peer of peers ?? []) {
    if (isLockedPeerSpecifier(peer.specifier)) continue;
    if (peer.specifier in alsoLocked) continue;
    imports[peer.specifier] = peer.url;
  }
  return applyOwnPeers(imports, ownPeers);
}

/**
 * Make every origin-relative importmap URL (`/vendor/...`, `/canvas-shims/...`)
 * absolute on `origin`. A srcdoc frame resolves importmap URLs against
 * `about:srcdoc` in WebKit, where an origin-relative one does not resolve
 * (issue #221).
 */
export function absoluteImportmapUrls(
  imports: Record<string, string>,
  origin: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [specifier, url] of Object.entries(imports)) {
    out[specifier] = url.startsWith('/') && !url.startsWith('//') ? origin + url : url;
  }
  return out;
}

/**
 * Point the importmap at the packages a bundle provides itself.
 *
 * A bundle built with the design system's own bundler ships its own React
 * (see `bundlePeerUrls` in `backend/lib/bundlePeers.ts`). Those files replace
 * the host pins, locked ones included: the lock exists so a frame has exactly
 * one React, and the bundle's React is the one its components already use.
 *
 * A prefix key under a provided specifier, such as `react/`, goes too. Left
 * in place, any subpath the bundle does not provide would load a second
 * React. Host subpath files that stay, such as `react/jsx-dev-runtime`, import
 * `react` as a bare specifier, so they reach the bundle's React.
 */
export function applyOwnPeers(
  imports: Record<string, string>,
  ownPeers: Record<string, string>,
): Record<string, string> {
  if (Object.keys(ownPeers).length === 0) return imports;
  for (const [specifier, url] of Object.entries(ownPeers)) {
    imports[specifier] = url;
    delete imports[`${specifier}/`];
  }
  return imports;
}
